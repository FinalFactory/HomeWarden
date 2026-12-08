#!/usr/bin/env bash
# Applies a reviewed HomeWarden update requested via the dashboard.
# Triggered by homewarden-update.path (systemd, as root). Never trusts URLs or branches
# from the request file: only fast-forwards /opt/homewarden to the exact reviewed SHA on origin.
set -euo pipefail
umask 022

APP_DIR=/opt/homewarden
DATA_DIR=/var/lib/homewarden
SVC_USER=homewarden
REQ_FILE="$DATA_DIR/update-request.json"
STATUS_FILE="$DATA_DIR/update-status.json"

[[ $EUID -eq 0 ]] || { echo "Run as root." >&2; exit 1; }
[[ -f "$REQ_FILE" ]] || exit 0

LOG_FILE=$(mktemp /tmp/homewarden-update.XXXXXX.log)
DIST_BACKUP=""
STARTED_AT=$(node -e 'process.stdout.write(String(Date.now()))')
TARGET_SHA=""
PREV_SHA=""
CHANGED_REPO=0
NPM_TOUCHED=0

cleanup() {
  rm -f "$LOG_FILE"
  [[ -n "$DIST_BACKUP" ]] && rm -rf "$DIST_BACKUP"
}
trap cleanup EXIT

write_status() {
  local phase="$1"
  local message="$2"
  local finished="${3:-0}"
  local tmp="$STATUS_FILE.tmp.$$"
  node -e '
    const fs = require("fs");
    const [phase, message, finished, targetSha, prevSha, startedAt, logFile, out] = process.argv.slice(1);
    let log = "";
    try {
      const raw = fs.readFileSync(logFile, "utf8");
      log = raw.length > 4000 ? raw.slice(-4000) : raw;
    } catch {}
    const payload = {
      phase,
      targetSha: targetSha || null,
      previousSha: prevSha || null,
      startedAt: Number(startedAt) || Date.now(),
      finishedAt: finished === "1" ? Date.now() : null,
      message,
      log,
    };
    fs.writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  ' "$phase" "$message" "$finished" "$TARGET_SHA" "$PREV_SHA" "$STARTED_AT" "$LOG_FILE" "$tmp"
  chown "$SVC_USER:$SVC_USER" "$tmp"
  chmod 0600 "$tmp"
  mv -f "$tmp" "$STATUS_FILE"
}

fail() {
  local msg="$1"
  echo "ERROR: $msg" >>"$LOG_FILE"
  if [[ "$CHANGED_REPO" -eq 1 && -n "$PREV_SHA" ]]; then
    echo "==> Rolling back to $PREV_SHA" >>"$LOG_FILE"
    git -C "$APP_DIR" reset --hard "$PREV_SHA" >>"$LOG_FILE" 2>&1 || true
    if [[ -n "$DIST_BACKUP" && -d "$DIST_BACKUP" ]]; then
      rm -rf "$APP_DIR/dist"
      cp -a "$DIST_BACKUP" "$APP_DIR/dist"
    fi
    if [[ "$NPM_TOUCHED" -eq 1 ]]; then
      (cd "$APP_DIR" && npm ci --omit=dev --no-audit --no-fund) >>"$LOG_FILE" 2>&1 || true
    fi
    chown -R root:root "$APP_DIR"
git config --system --replace-all safe.directory "$APP_DIR" "^${APP_DIR}$" || true
git config --system --replace-all safe.directory "$APP_DIR/.git" "^${APP_DIR}/\.git$" || true || true
    systemctl restart homewarden >>"$LOG_FILE" 2>&1 || true
    msg="$msg Rolled back to ${PREV_SHA:0:7}."
  fi
  write_status failed "$msg" 1
  exit 1
}

# Read and immediately remove the trigger file so systemd PathExists cannot loop.
REQ_JSON=$(cat "$REQ_FILE")
rm -f "$REQ_FILE"

PARSED=$(node -e '
  const raw = JSON.parse(process.argv[1]);
  const shaRe = /^[0-9a-f]{40}$/;
  if (!raw || typeof raw.targetSha !== "string" || !shaRe.test(raw.targetSha)) process.exit(2);
  const exp = typeof raw.expectedCurrentSha === "string" && shaRe.test(raw.expectedCurrentSha) ? raw.expectedCurrentSha : "";
  process.stdout.write(raw.targetSha + "\n" + exp);
' "$REQ_JSON" 2>>"$LOG_FILE") || fail "Invalid update request file."

TARGET_SHA=$(printf '%s\n' "$PARSED" | sed -n '1p')
EXPECTED_PREV=$(printf '%s\n' "$PARSED" | sed -n '2p')

cd "$APP_DIR" || fail "App directory $APP_DIR not found."
PREV_SHA=$(git rev-parse HEAD 2>>"$LOG_FILE") || fail "Not a git checkout."
BRANCH=$(git rev-parse --abbrev-ref HEAD 2>>"$LOG_FILE") || fail "Could not determine current branch."
[[ "$BRANCH" != "HEAD" ]] || fail "Checkout is on a detached HEAD."

if [[ -n "$EXPECTED_PREV" && "$PREV_SHA" != "$EXPECTED_PREV" ]]; then
  fail "Checkout moved from ${EXPECTED_PREV:0:7} to ${PREV_SHA:0:7}; check for updates again."
fi

if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  fail "App directory has uncommitted local changes; refusing to overwrite."
fi

write_status fetching "Fetching origin/$BRANCH..."
GIT_TERMINAL_PROMPT=0 git fetch --no-tags origin "$BRANCH" >>"$LOG_FILE" 2>&1 || fail "Failed to fetch origin/$BRANCH."

git merge-base --is-ancestor "$PREV_SHA" "$TARGET_SHA" >>"$LOG_FILE" 2>&1 || fail "Target commit is not a fast-forward from ${PREV_SHA:0:7}."
git merge-base --is-ancestor "$TARGET_SHA" "refs/remotes/origin/$BRANCH" >>"$LOG_FILE" 2>&1 || fail "Target commit is not on origin/$BRANCH."

if [[ -d "$APP_DIR/dist" ]]; then
  DIST_BACKUP=$(mktemp -d /tmp/homewarden-dist.XXXXXX)
  cp -a "$APP_DIR/dist/." "$DIST_BACKUP/"
fi

CHANGED_REPO=1
git merge --ff-only "$TARGET_SHA" >>"$LOG_FILE" 2>&1 || fail "git merge --ff-only failed."

write_status installing "Installing dependencies..."
NPM_TOUCHED=1
npm ci --no-audit --no-fund >>"$LOG_FILE" 2>&1 || fail "npm ci failed."

write_status building "Building server and dashboard..."
npm run build >>"$LOG_FILE" 2>&1 || fail "npm run build failed."
npm prune --omit=dev --no-audit --no-fund >>"$LOG_FILE" 2>&1 || fail "npm prune failed."

chown -R root:root "$APP_DIR"
git config --system --replace-all safe.directory "$APP_DIR" "^${APP_DIR}$" || true
git config --system --replace-all safe.directory "$APP_DIR/.git" "^${APP_DIR}/\.git$" || true

# Keep unit files and this helper up to date when they change in an update.
install -m 0644 "$APP_DIR/deploy/homewarden.service" /etc/systemd/system/homewarden.service
if [[ -f "$APP_DIR/deploy/homewarden-update.sh" ]]; then
  install -m 0755 "$APP_DIR/deploy/homewarden-update.sh" /usr/local/bin/homewarden-update
fi
if [[ -f "$APP_DIR/deploy/homewarden-update.service" ]]; then
  install -m 0644 "$APP_DIR/deploy/homewarden-update.service" /etc/systemd/system/homewarden-update.service
fi
if [[ -f "$APP_DIR/deploy/homewarden-update.path" ]]; then
  install -m 0644 "$APP_DIR/deploy/homewarden-update.path" /etc/systemd/system/homewarden-update.path
fi
systemctl daemon-reload >>"$LOG_FILE" 2>&1 || true

write_status restarting "Restarting HomeWarden..."
systemctl restart homewarden >>"$LOG_FILE" 2>&1 || fail "systemctl restart homewarden failed."

sleep 2
if ! systemctl is-active --quiet homewarden; then
  fail "HomeWarden failed to start after update."
fi

write_status done "Updated to ${TARGET_SHA:0:7}." 1
