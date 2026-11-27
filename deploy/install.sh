#!/usr/bin/env bash
# Installs or updates HomeWarden on a Debian/Ubuntu LXC. Run as root from a checkout:
#   git clone https://git.finalfactory.de/FinalFactory/HomeWarden.git /opt/homewarden
#   /opt/homewarden/deploy/install.sh
set -euo pipefail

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
apt-get install -y -qq ca-certificates curl git sudo >/dev/null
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
install -d -m 0750 -o root -g "$SVC_USER" "$ETC_DIR"

echo "==> Application (owned by root so the agent cannot modify it)"
if [[ "$SRC_DIR" != "$APP_DIR" ]]; then
  install -d -m 0755 "$APP_DIR"
  cp -a "$SRC_DIR"/. "$APP_DIR"/
fi
chown -R root:root "$APP_DIR"
cd "$APP_DIR"
npm ci --no-audit --no-fund
npm run build
npm prune --omit=dev --no-audit --no-fund

if [[ ! -f "$ENV_FILE" ]]; then
  install -m 0640 -o root -g "$SVC_USER" "$APP_DIR/.env.example" "$ENV_FILE"
  sed -i "s|^HW_APP_DIR=.*|HW_APP_DIR=$APP_DIR|" "$ENV_FILE"
  echo "!! Created $ENV_FILE - edit ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN and HW_PUBLIC_ORIGIN, then:"
  echo "   systemctl restart homewarden"
fi

echo "==> CLI wrapper"
cat >/usr/local/bin/homewarden-cli <<'EOF'
#!/usr/bin/env bash
# homewarden-cli enroll | revoke-sessions | list
set -euo pipefail
exec sudo -u homewarden env HW_DATA_DIR=/var/lib/homewarden /usr/bin/node /opt/homewarden/dist/server/cli.js "$@"
EOF
chmod 0755 /usr/local/bin/homewarden-cli

echo "==> systemd"
install -m 0644 "$APP_DIR/deploy/homewarden.service" /etc/systemd/system/homewarden.service
systemctl daemon-reload
systemctl enable homewarden >/dev/null
systemctl restart homewarden

cat <<EOF

Done. Next steps:
  1. Edit $ENV_FILE (Anthropic gateway URL + token, HW_PUBLIC_ORIGIN).
  2. Expose over Tailscale HTTPS:   tailscale serve --bg --https=443 http://127.0.0.1:8787
  3. systemctl restart homewarden
  4. Get the first enrollment code: journalctl -u homewarden -n 30   (or: homewarden-cli enroll)
  5. Open HW_PUBLIC_ORIGIN on your phone, choose "Add this device", enter the code.
Optional sudo for the agent: see deploy/sudoers.example (read the README security notes first).
EOF
