#!/usr/bin/env bash
# Installs or updates HomeWarden on a Debian/Ubuntu LXC. Run as root from a checkout:
#   git clone https://github.com/FinalFactory/HomeWarden.git /opt/homewarden
#   /opt/homewarden/deploy/install.sh
set -euo pipefail
# The app tree must be readable by the service user whatever umask the caller has.
umask 022

APP_DIR=/opt/homewarden
DATA_DIR=/var/lib/homewarden
WORK_DIR=/srv/homewarden/workspace
ETC_DIR=/etc/homewarden
ENV_FILE=$ETC_DIR/homewarden.env
SVC_USER=homewarden

[[ $EUID -eq 0 ]] || { echo "Run as root." >&2; exit 1; }
SRC_DIR=$(cd "$(dirname "$0")/.." && pwd)

echo "==> Packages"
apt-get update -qq
apt-get install -y -qq ca-certificates curl git sudo openssh-client >/dev/null
if ! command -v node >/dev/null || [[ $(node -p 'process.versions.node.split(".")[0]') -lt 22 ]]; then
  echo "==> Installing Node.js 22 (NodeSource)"
  curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource_setup.sh
  bash /tmp/nodesource_setup.sh >/dev/null
  apt-get install -y -qq nodejs >/dev/null
  rm -f /tmp/nodesource_setup.sh
fi
node --version

echo "==> Service user and directories"
id "$SVC_USER" >/dev/null 2>&1 || useradd --system --home-dir /srv/homewarden --create-home --shell /bin/bash "$SVC_USER"
install -d -m 0700 -o "$SVC_USER" -g "$SVC_USER" "$DATA_DIR"
install -d -m 0750 -o "$SVC_USER" -g "$SVC_USER" "$WORK_DIR"
# Root only: the env file holds the gateway token. systemd reads it as root before it drops
# to the service user, so the agent (which runs as that user) never needs to read it.
install -d -m 0700 -o root -g root "$ETC_DIR"

echo "==> SSH client config for managed hosts (Settings -> Hosts)"
# HomeWarden keeps its own key, config and known_hosts in $DATA_DIR/ssh. This root-owned
# drop-in makes a plain "ssh <name>" use them, for the service user only.
install -d -m 0755 /etc/ssh/ssh_config.d
printf 'Match localuser %s\n  Include %s/ssh/config\n' "$SVC_USER" "$DATA_DIR" >/etc/ssh/ssh_config.d/homewarden.conf
chmod 0644 /etc/ssh/ssh_config.d/homewarden.conf
grep -qs '^Include /etc/ssh/ssh_config.d/' /etc/ssh/ssh_config ||
  echo "!! /etc/ssh/ssh_config does not include ssh_config.d; add: Include /etc/ssh/ssh_config.d/*.conf"

echo "==> Application (owned by root so the agent cannot modify it)"
if [[ "$SRC_DIR" != "$APP_DIR" ]]; then
  install -d -m 0755 "$APP_DIR"
  cp -a "$SRC_DIR"/. "$APP_DIR"/
fi
chown -R root:root "$APP_DIR"
# Allow the unprivileged homewarden service user to inspect the root-owned checkout for updates.
git config --system --replace-all safe.directory "$APP_DIR" "^${APP_DIR}$"
git config --system --replace-all safe.directory "$APP_DIR/.git" "^${APP_DIR}/\.git$"
cd "$APP_DIR"
npm ci --no-audit --no-fund
npm run build
npm prune --omit=dev --no-audit --no-fund

FRESH_INSTALL=0
if [[ ! -f "$ENV_FILE" ]]; then
  FRESH_INSTALL=1
  install -m 0600 -o root -g root "$APP_DIR/.env.example" "$ENV_FILE"
  sed -i "s|^HW_APP_DIR=.*|HW_APP_DIR=$APP_DIR|" "$ENV_FILE"
  echo "!! Created $ENV_FILE - configure it and run: systemctl restart homewarden"
fi

# Older installs made it group-readable for the service user; fix that on every run.
chown root:root "$ETC_DIR" "$ENV_FILE"
chmod 0700 "$ETC_DIR"
chmod 0600 "$ENV_FILE"

echo "==> CLI wrapper"
cat >/usr/local/bin/homewarden-cli <<'EOF'
#!/usr/bin/env bash
# homewarden-cli enroll | revoke-sessions | list
set -euo pipefail
exec sudo -u homewarden env HW_DATA_DIR=/var/lib/homewarden /usr/bin/node /opt/homewarden/dist/server/cli.js "$@"
EOF
chmod 0755 /usr/local/bin/homewarden-cli

echo "==> systemd"
install -m 0755 "$APP_DIR/deploy/homewarden-update.sh" /usr/local/bin/homewarden-update
install -m 0644 "$APP_DIR/deploy/homewarden.service" /etc/systemd/system/homewarden.service
install -m 0644 "$APP_DIR/deploy/homewarden-update.service" /etc/systemd/system/homewarden-update.service
install -m 0644 "$APP_DIR/deploy/homewarden-update.path" /etc/systemd/system/homewarden-update.path
systemctl daemon-reload
systemctl enable --now homewarden-update.path >/dev/null
systemctl enable homewarden >/dev/null
systemctl restart homewarden

if [[ "$FRESH_INSTALL" -eq 1 ]]; then
  cat <<EOF

HomeWarden installed.

Next steps:
  1. Configure $ENV_FILE (ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, HW_PUBLIC_ORIGIN, proxy settings).
  2. Put HTTPS in front of it: a reverse proxy such as Traefik or Caddy (see deploy/traefik.example.yml),
     or: tailscale serve --bg --https=443 http://127.0.0.1:8787
  3. Restart the service: systemctl restart homewarden
  4. Get the initial enrollment code: journalctl -u homewarden -n 30  (or: homewarden-cli enroll)
  5. Open HW_PUBLIC_ORIGIN in a browser with passkey support, choose "Add this device", and register a passkey.

Optional:
  - Add SSH hosts in the dashboard: Settings -> Hosts
  - Future updates in the dashboard: Settings -> Update (homewarden-update.path enabled)
  - Optional sudo for the agent: deploy/sudoers.example (read the README security notes first)
EOF
else
  cat <<EOF

HomeWarden updated and restarted.

  Service: systemctl status homewarden
  Logs:    journalctl -u homewarden -f
  CLI:     homewarden-cli enroll | revoke-sessions | list
  Updates: Settings -> Update (homewarden-update.path enabled)
EOF
fi
