# HomeWarden

A self-hosted web dashboard to run a Claude agent as your homelab admin, with a second
independent agent that checks every action before it runs.

```
┌──────────────┬────────────────────────┬──────────────────┐
│  Chat        │  Live documents        │  Checker         │
│  (worker)    │  animated diffs of     │  rules → checker │
│  tools +     │  every file the agent  │  → you           │
│  internet    │  changes               │  allow/deny/ask  │
└──────────────┴────────────────────────┴──────────────────┘
```

On a phone, the three panels become tabs, with a badge and an approval toast when the agent waits for you.

## How it works

- **Worker**: the [Claude Agent SDK](https://docs.claude.com/en/docs/agent-sdk/overview) (`claude_code` preset) runs in `HW_WORKSPACE_DIR`. It can use Bash, file tools, WebSearch and WebFetch.
- **Every tool call is gated** by `canUseTool` plus a `PreToolUse` hook, so tools the SDK would auto-allow are still checked:
  1. **Rules** (`src/server/agent/policy.ts`), deterministic:
     - Hard-deny: secret files, HomeWarden's own directories, `rm -rf /`, environment dumps, `curl | sh`, and so on.
     - Always ask: reboot, firewall, `pct/qm destroy|stop`, force-push, recursive delete, and so on.
     - Skip review: read-only lookups.
  2. **Checker** (`src/server/agent/checker.ts`): a separate model call with **no tools**. It only sees *your* chat messages plus the proposed action. It never sees what the worker read, so prompt injection from web pages or files can't talk it into anything. It returns `allow`, `deny` or `ask`.
  3. **You**: `ask` actions show up in the checker panel. Approving needs a deliberate press-and-hold. Unanswered requests are denied after `HW_APPROVAL_TIMEOUT_MIN`.
- **The checker fails closed.** Errors, refusals and unreadable output all become "ask a human".
- **Live documents**:
  - Edits made through file tools are snapshotted before and after.
  - Edits made by shell commands are picked up by a recursive file watcher on the workspace.
  - `git HEAD` provides the baseline for files seen for the first time.
- **Isolation**:
  - `settingSources: []`: no `settings.json` or `CLAUDE.md` from disk can grant extra permissions.
  - The agent has its own `CLAUDE_CONFIG_DIR`, so no subscription login is used.

## Security model

| Layer | What it does |
| --- | --- |
| Network | Binds to `127.0.0.1` only. Reached through `tailscale serve` (HTTPS with a valid cert, tailnet only). Optional allowlist on `Tailscale-User-Login`. |
| Login | **Passkeys only** (WebAuthn, user verification required, discoverable credentials). No passwords. |
| Enrollment | First device: a one-time code printed to the service log. More devices: a code generated in *Security* or with `homewarden-cli enroll`. Codes are 125-bit, single use, expire after 10–30 minutes, and are stored as hashes only. |
| Sessions | Random 256-bit token in an `HttpOnly; Secure; SameSite=Strict` cookie. Only its SHA-256 is stored. 12 h idle timeout and 7 day absolute limit (configurable). You can list and revoke sessions; removing a passkey ends its sessions. |
| Requests | Origin check on every state-changing request and on the WebSocket upgrade. Strict CSP, HSTS, `frame-ancestors 'none'`, `no-referrer`, `no-store`. Auth routes are limited to 10 requests per minute. |
| Secrets | The Anthropic token is read from the env file and then deleted from `process.env`. It is passed only to the agent subprocess. It never goes to the browser or the logs. |
| Audit | Logins, enrollments, revocations and every gated decision go to `HW_DATA_DIR/audit.log` (JSONL). |

### Known limitations (read before giving it sudo)

- The Anthropic token is in the agent subprocess's environment, so shell commands it starts can inherit it. The rules block the obvious reads (`printenv`, `$ANTHROPIC_…`, `/proc/*/environ`). A determined agent could still find a way. Use a gateway token you can rotate and that has a spend limit.
- Bash rules are regexes, which makes them best-effort. The checker and your approval are the real safety net.
- With `sudo NOPASSWD: ALL`, the agent can technically read anything on the LXC, including the env file and HomeWarden's data directory. Prefer the narrow sudoers list in `deploy/sudoers.example`. Keep HomeWarden in its own LXC.
- One owner, one agent session. It isn't designed to be multi-user.

## Install on a Proxmox LXC (Debian 12/13)

```bash
# inside the LXC, as root (Tailscale already installed and logged in)
git clone https://git.finalfactory.de/FinalFactory/HomeWarden.git /opt/homewarden
/opt/homewarden/deploy/install.sh

nano /etc/homewarden/homewarden.env     # ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, HW_PUBLIC_ORIGIN
tailscale serve --bg --https=443 http://127.0.0.1:8787
systemctl restart homewarden
journalctl -u homewarden -n 30           # shows the first enrollment code
```

Then:

1. Open `https://<lxc-name>.<tailnet>.ts.net` on your phone.
2. Choose **Add this device** and enter the code.
3. Create the passkey.

`HW_PUBLIC_ORIGIN` must be exactly the URL you open, because passkeys are bound to that hostname.

Update: `cd /opt/homewarden && git pull && deploy/install.sh`.

Admin CLI on the LXC: `homewarden-cli enroll | revoke-sessions | list`.

Give the agent its working repos in `/srv/homewarden/workspace`, for example a clone of your Home Assistant config repo. A git-backed workflow keeps every change reviewable and revertable.

## Development

Requires Node ≥ 22.12.

```bash
npm install
cp .env.example .env   # set HW_PUBLIC_ORIGIN=http://localhost:5173, HW_DATA_DIR=./data, HW_WORKSPACE_DIR=./data/workspace
npm run dev:server     # API + WebSocket on :8787
npm run dev:web        # Vite on :5173 (proxies /api and /ws)
npm run typecheck && npm test
npm run build && npm start
```

## Layout

```
src/server/        Fastify server
  auth/            passkeys, sessions, enrollment codes, routes
  agent/           worker (Agent SDK), gate, policy, checker, live-doc tracker
  hub.ts           state + broadcast to dashboards
src/shared/        protocol types shared by server and web
src/web/           React dashboard (motion animations)
deploy/            install.sh, systemd unit, sudoers example
test/              vitest unit tests
```
