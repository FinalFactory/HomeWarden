<div align="center">

<img src="./src/web/public/favicon.svg" alt="HomeWarden" width="112">

# HomeWarden

**A Claude agent as your homelab admin, with a guard that checks every action before it runs.**

Self-hosted web dashboard: chat with an agent that can use your shell, SSH hosts and the web,<br>
watch every file it changes as a live diff, and approve what matters with a press-and-hold.

[![CI](https://img.shields.io/github/actions/workflow/status/FinalFactory/HomeWarden/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/FinalFactory/HomeWarden/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-64748B?style=flat-square)](LICENSE)
[![Ko-fi](https://img.shields.io/badge/Support-Ko--fi-FF5E5B?style=flat-square&logo=ko-fi&logoColor=white)](https://ko-fi.com/finalfactory)

[Features](#features) · [How it works](#how-it-works) · [Security model](#security-model) · [Install](#install-on-a-proxmox-lxc-debian-1213) · [Chats](#chats) · [Settings](#settings) · [Troubleshooting](#troubleshooting) · [Development](#development)

<br>

<img src="./docs/screenshots/dashboard.png" alt="HomeWarden dashboard: the chat on the left, a live diff of the file the agent edited in the middle, and the checker on the right with a Home Assistant restart waiting for approval" width="100%">

<sub>Chat · live documents · checker. The restart waits for you: the checker saw that you asked for the automation, not for a restart.<br>All screenshots come from the built-in demo with sample data (`npm run demo`).</sub>

</div>

## Features

- **Three panels, one screen**: the chat, a live diff of every file the agent touches, and the checker with every decision and its reason. On a phone they become tabs, with a badge and a toast when the agent waits for you.
- **Three gates before anything runs**: fixed rules, then a separate checker model that only sees your messages and the proposed action, then you. Approving takes a press-and-hold, and an unanswered request is denied when its timer runs out.
- **Secrets without exposure**: you give an API key or password through a dedicated card. The agent writes it into the right file but never sees the value, and HomeWarden hides it from tool output.
- **Your hosts over SSH**: Proxmox hosts and LXCs, Linux servers, Unraid, Home Assistant OS and other devices, each with ready-made setup steps and a pinned host key.
- **Host notes**: the agent writes down what it learns about each host (which services and guests run there, their paths, how to update them), so it doesn't have to search again next time. You read and edit the notes in *Settings → Hosts*. The agent checks a note before relying on it.
- **Several chats side by side**, each with its own agent session, history and cost.
- **Reviewed in-app updates**: check for new commits with changelog and file stats, run a separate tool-less AI security audit on the exact incoming diff before installing, and apply with a press-and-hold (automatic rollback on build failure).
- **Passkey-only login**, enrollment codes for new devices, and an audit log of every decision.

<table>
  <tr>
    <td width="50%"><img src="./docs/screenshots/secret-request.png" alt="The agent asks for a restic password: a card with the name filled in and a field for the value"></td>
    <td width="50%"><img src="./docs/screenshots/hosts.png" alt="Settings, Hosts: four machines with their type, login and state, two of them with a note"></td>
  </tr>
  <tr>
    <td><sub><b>The agent asks for a secret.</b> The name is set; you only paste the value. It goes into <code>/etc/restic/env</code> on pve1, and the agent never reads it.</sub></td>
    <td><sub><b>Hosts.</b> Each machine gets setup steps for its type, and its host key is pinned before the agent may connect.</sub></td>
  </tr>
  <tr>
    <td><img src="./docs/screenshots/host-note.png" alt="The docker1 host with its note: Paperless, Immich and Vaultwarden with their compose files and update steps"></td>
    <td align="center"><img src="./docs/screenshots/login.png" alt="Passkey sign-in screen"></td>
  </tr>
  <tr>
    <td><sub><b>Host notes.</b> After updating Immich, the agent added the version and the update steps to docker1's note. You can edit it by hand.</sub></td>
    <td><sub><b>Passkeys only.</b> No passwords; new devices join with a one-time code.</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="./docs/screenshots/phone-approval.png" alt="Phone layout: the checker tab with an action waiting for approval" width="300"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub><b>On a phone.</b> Approve or deny from anywhere; the countdown denies automatically.</sub></td>
  </tr>
</table>

**You need:** a Proxmox LXC or any Debian 12/13 machine (Node 22 is installed for you), an Anthropic-compatible endpoint reachable through `ANTHROPIC_BASE_URL` with a bearer token (`ANTHROPIC_AUTH_TOKEN`, for example your own LLM gateway), HTTPS in front of the dashboard (a reverse proxy or `tailscale serve`), and a phone or computer with passkey support.

> [!WARNING]
> HomeWarden gives an AI agent a shell on your machines. The rules, the checker and your approval reduce the risk; they don't remove it. Read [Known limitations](#known-limitations-read-before-giving-it-sudo) before you give it sudo or root on other hosts.

## How it works

- **Worker**: the [Claude Agent SDK](https://docs.claude.com/en/docs/agent-sdk/overview) (`claude_code` preset) runs in `HW_WORKSPACE_DIR`. It can use Bash, file tools, WebSearch and WebFetch.
- **Every tool call is gated** by `canUseTool` plus a `PreToolUse` hook. The hook hard-denies what the rules forbid and turns everything else the rules don't allow outright into a permission request, so calls the SDK would auto-allow (read-only shell commands, for example) still reach the checker:
  1. **Rules** (`src/server/agent/policy.ts`), deterministic:
     - Hard-deny: secret files (keys, `.env` and `*.env`, `secrets.yaml`, any `…/environ`), HomeWarden's own directories (including `/etc/homewarden`), `rm -rf /`, environment dumps, `curl | sh`, and so on. Paths are normalized first, and every path and glob field counts.
     - Always ask: reboot, firewall, `pct/qm destroy|stop`, force-push, recursive delete, and writes that run code later without another review: shell startup files and other dotfiles in the service user's home, `~/.ssh`, `.git/hooks` and `.git/config`, `/etc/ssh`, cron, systemd units.
     - Skip review: read-only lookups (`Read`, `Glob`, `Grep`, …), except under `/proc`, searches whose root contains HomeWarden's directories, and searches for the Anthropic credential names. They're still written to the audit log.
  2. **Checker** (`src/server/agent/checker.ts`): a separate model call with **no tools**. It only sees *your* messages in the chat that proposed the action, plus the action itself. Permission you give in one chat doesn't carry over to another. It never sees what the worker read, so prompt injection from web pages or files can't talk it into anything. It returns `allow`, `deny` or `ask`.
  3. **You**: `ask` actions show up in the checker panel. Approving needs a deliberate press-and-hold. Unanswered requests are denied after `HW_APPROVAL_TIMEOUT_MIN`.
- **The checker fails closed.** Errors, refusals and unreadable output all become "ask a human".
- **Live documents**:
  - Edits made through file tools are snapshotted before and after.
  - Edits made by shell commands are picked up by a recursive file watcher on the workspace.
  - `git HEAD` provides the baseline for files seen for the first time.
- **Isolation**:
  - `settingSources: []`: no `settings.json` or `CLAUDE.md` from disk can grant extra permissions.
  - The agent has its own `CLAUDE_CONFIG_DIR`, so no subscription login is used. The rules keep it out of that directory.
- **Secrets**: API keys and passwords go through a key button (or the agent's request card), not the chat. The agent writes them into files without ever seeing them. See [Chats](#chats).
- **Memory**: the agent's auto-memory lives in `HW_WORKSPACE_DIR/.agent-memory/` rather than in its config directory. All chats share it, every write goes through the gate, and changes show up in Live documents. It is loaded into each new session's prompt, so review what ends up there. Background consolidation ("auto-dream") is off.
- **Host notes**: one Markdown note per SSH host in `HW_DATA_DIR/host-notes.json`, which the agent reaches only through two tools: `read_host_note` (one host's note, or an overview with the headings of all notes) and `write_host_note` (replaces a whole note, up to 8,000 characters). Both are allowed by rule: they touch no file, host or command. Each write is audited and shows up in Live documents as `host-notes/<host>.md`. A write names the revision it started from, so the agent can't overwrite your edit (or another chat's) without reading it first. When a note changes outside a chat, the chat is told with its next message. The agent is told to treat notes as hints, verify what it relies on, and keep secrets out of them. A note is not your permission for anything: the checker still goes only by your chat messages.

## Security model

| Layer | What it does |
| --- | --- |
| Network | Plain HTTP on `HW_HOST:HW_PORT`, always behind a TLS reverse proxy: either `tailscale serve` on loopback, or an internal reverse proxy such as Traefik with a real certificate. `X-Forwarded-For` is trusted only from `HW_TRUSTED_PROXY`. Optional allowlist on `Tailscale-User-Login` (only meaningful behind `tailscale serve`). |
| Login | **Passkeys only** (WebAuthn, user verification required, discoverable credentials). No passwords. |
| Enrollment | First device: a one-time code printed to the service log. More devices: a code generated in *Security* or with `homewarden-cli enroll`. Codes are 125-bit, single use, expire after 10–30 minutes, and are stored as hashes only. |
| Sessions | Random 256-bit token in an `HttpOnly; Secure; SameSite=Strict` cookie. Only its SHA-256 is stored. 12 h idle timeout and 7 day absolute limit (configurable). You can list and revoke sessions; removing a passkey ends its sessions. |
| Requests | Origin check on every state-changing request and on the WebSocket upgrade. Strict CSP, HSTS, `frame-ancestors 'none'`, `no-referrer`, `no-store`. Auth routes are limited to 10 requests per minute. |
| Secrets | The env file (`/etc/homewarden/homewarden.env`) is `0600 root:root`, and the unit hides `/etc/homewarden` from the service with `InaccessiblePaths`; systemd reads it before dropping privileges. The token is then deleted from `process.env`, passed only to the agent subprocess, and never goes to the browser or the logs. |
| Updates | `/opt/homewarden` stays `root:root`. Update checks fetch into a private mirror, a tool-less AI reviewer audits the exact incoming diff (failing closed on errors or truncation), and a narrow root systemd helper (`homewarden-update.path`) only fast-forwards to the exact reviewed 40-char commit SHA from `origin`, rolling back on failure. |
| Audit | Logins, enrollments, revocations, update actions and every gated decision, including rule-allowed lookups, go to `HW_DATA_DIR/audit.log` (JSONL). |

### How self-updates are secured

Because HomeWarden can reach your homelab over SSH and a shell, an unverified auto-updater would turn a compromised GitHub account or npm package into instant root access across your machines. In-app updates (*Settings → Update*) are built around five boundaries:

1. **The app stays root-owned and never auto-updates.** Checks run only when you ask, using a private bare git mirror in `HW_DATA_DIR/update-mirror.git` without touching `/opt/homewarden`. The `homewarden` service user and the AI agent have no write access to HomeWarden's own code.
2. **Independent AI security review before install.** Before installing, a separate **tool-less** reviewer model inspects the exact `git diff` between your running commit and the target commit. Commit messages and diffs are XML-escaped as untrusted data (so comments can't talk the reviewer into saying "clean"), and source, `deploy/` and `package.json` diffs are placed ahead of `package-lock.json` so lockfile noise can't crowd out code. It looks specifically for backdoors, credential exfiltration, weakened gates/auth/systemd hardening, suspicious dependencies or install scripts, and prompt injection. Any error, refusal or truncated diff fails closed and is never marked *Clean*.
3. **Pinned to the exact reviewed commit (no TOCTOU).** You cannot install an unreviewed commit, and installing pins the exact 40-character commit SHA you just reviewed rather than pulling whatever happens to be on `main` later. Starting an update requires a deliberate press-and-hold (plus an explicit risk checkbox if the review flagged *Suspicious*).
4. **Narrow root helper with automatic rollback.** Applying an update hands only `{ targetSha, expectedCurrentSha }` to `homewarden-update.path` / `homewarden-update.service`, which runs `/usr/local/bin/homewarden-update` as `root` in its own systemd cgroup. The helper ignores any URL or branch from the request, fetches strictly from `/opt/homewarden`'s root-owned `origin`, verifies the SHA is a fast-forward on `origin/<branch>`, refuses a dirty checkout, backs up `dist/`, rebuilds, and automatically rolls back to the previous commit and restarts HomeWarden if `npm ci`, `npm run build`, or the post-update health check fails.
5. **Agent lock-out and audit trail.** `policy.ts` hard-denies `HW_DATA_DIR`, `/opt/homewarden`, and `homewarden-update`. Every check, review verdict, and install trigger is logged to `HW_DATA_DIR/audit.log`. If you prefer never running a root helper, skip or disable `homewarden-update.path` and copy the SHA-pinned root command shown in the UI instead.

### Known limitations (read before giving it sudo)

- The Anthropic token is in the agent subprocess's environment, so shell commands it starts can inherit it. The rules block the obvious reads (`printenv`, `$ANTHROPIC_…`, any `/environ` path), but a determined agent could still find a way, e.g. a script that reads its own environment. Use a gateway token you can rotate and that has a spend limit.
- `ANTHROPIC_BASE_URL` over plain `http://` sends that token in clear text. Keep the gateway on a network segment you trust, or use `https://`.
- The agent runs as the same Unix user as the server, so the operating system does not keep it out of `HW_DATA_DIR` (sessions, passkeys, settings, the SSH key); only the rules and the checker do. Bash rules can be talked around more easily than file permissions, so the checker and your approval matter here too.
- Bash rules are regexes, which makes them best-effort. The checker and your approval are the real safety net.
- With `sudo NOPASSWD: ALL`, the agent can technically read anything on the LXC, including the env file and HomeWarden's data directory. Prefer the narrow sudoers list in `deploy/sudoers.example`. Keep HomeWarden in its own LXC.
- Every managed host trusts HomeWarden's SSH key with the login you chose. A `root` login or passwordless sudo there means the agent, once an action passes the gate, has root on that machine too. Use a separate user without sudo for hosts the agent should only inspect.
- With `tailscale serve`, the trusted proxy is loopback, which the agent can also reach. It could forge `X-Forwarded-For` (rate-limit identity) and `Tailscale-User-Login` on requests it makes itself. It still needs a passkey to log in.
- Sealed secret files are protected by the rules and the checker, not by file permissions: the agent runs as the same user that wrote them. The rules deny the file by name and ask before anything reaches its folder (searches, `cd`, globs), but a shell command can still find it in ways regexes can't see. A held value is hidden from tool results while HomeWarden holds it (one hour), not from the error text of a failed tool call, and not once it was transformed (base64, split). Rotate a secret the agent may have seen.
- In-app updates rely on an AI diff review as a second pair of eyes, not a formal proof — a subtle or obfuscated backdoor (especially inside transitive npm dependencies) can still slip past an automated review, so inspect sensitive or *Caution*/*Suspicious* updates yourself. Because the agent shares the `homewarden` Unix user, bypassing `policy.ts` to write `HW_DATA_DIR/update-request.json` could at most trigger a fast-forward to a commit already on your root-owned `origin/<branch>` (never arbitrary code or another repo); disable `homewarden-update.path` if you want updates strictly manual.
- One owner. Several chats, but it isn't designed to be multi-user.

## Install on a Proxmox LXC (Debian 12/13)

```bash
# inside the LXC, as root
git clone https://github.com/FinalFactory/HomeWarden.git /opt/homewarden
/opt/homewarden/deploy/install.sh

nano /etc/homewarden/homewarden.env     # ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, HW_PUBLIC_ORIGIN, proxy settings
systemctl restart homewarden
journalctl -u homewarden -n 30           # shows the first enrollment code
```

Put HTTPS in front of it with one of these:

- **Internal reverse proxy (Traefik, Caddy, …)** with a real certificate for an internal name, e.g. `https://homewarden.example.lan`. Set `HW_HOST` to the LXC's address, `HW_TRUSTED_PROXY` to the proxy's IP, and allow port 8787 only from the proxy. Strip any incoming `Tailscale-User-Login` header at the proxy and leave `HW_TAILSCALE_ALLOWED_LOGINS` empty. Remote access then works through a Tailscale/Headscale subnet router plus your internal DNS. Example Traefik route: `deploy/traefik.example.yml`.
- **`tailscale serve`** (Tailscale SaaS only; Headscale cannot issue `ts.net` certificates): `tailscale serve --bg --https=443 http://127.0.0.1:8787` and keep the loopback defaults.

Then:

1. Open `HW_PUBLIC_ORIGIN` in a browser with passkey support (desktop or mobile).
2. Choose **Add this device** and enter the code.
3. Create the passkey.

`HW_PUBLIC_ORIGIN` must be exactly the URL you open, because passkeys are bound to that hostname. Changing it later means enrolling every device again.

Update: open *Settings → Update* in the dashboard (checks `origin`, shows the changelog, runs a tool-less AI security review on the diff, and installs the reviewed commit via `homewarden-update.path`), or manually as root: `cd /opt/homewarden && git pull && deploy/install.sh`.

Admin CLI on the LXC: `homewarden-cli enroll | revoke-sessions | list`. From the Proxmox host, use the full path, because `pct exec` runs with a minimal `PATH` that lacks `/usr/local/bin`: `pct exec <id> -- /usr/local/bin/homewarden-cli enroll`.

Give the agent its working repos in `/srv/homewarden/workspace`, for example a clone of your Home Assistant config repo. A git-backed workflow keeps every change reviewable and revertable.

## Chats

Run several chats side by side, e.g. a long task in one and a quick fix in another.

- **New** (chat header) starts another chat; the current one keeps running. The title next to it switches between chats. A badge there flags other chats that wait for your approval (amber) or have new replies.
- Each chat has its own agent session, history, status and cost. Approvals and live documents stay in one shared list; each approval names its chat, and tapping the name opens it.
- Each chat is a separate agent process. At most `HW_MAX_ACTIVE_CHATS` (default 3) stay loaded. The least recently used idle chat, or one idle for `HW_CHAT_IDLE_MIN`, is closed and picks up its context again from the saved transcript on its next message, also after a restart.
- All chats share the workspace. The agent is told to check `git status` and to commit only its own files, but two chats editing the same repo at once can still get in each other's way.
- **Questions**: when the agent asks multiple-choice questions (its `AskUserQuestion` tool), they appear as a card in the chat. Pick an option or write your own under *Other*, then send, or *Skip*. A normal chat message sent while the card is open counts as the answer. Questions go straight to you, not to the checker. Unanswered cards close after `HW_APPROVAL_TIMEOUT_MIN`. The options you pick count as your messages for the checker, the same as text you type.
- **Secrets** (API keys, tokens, passwords): never paste them into the chat. Use the **key button** next to the chat box, or answer the agent's request card when it asks (its `request_secret` tool). Give a name like `HA_TOKEN` and paste the value; it goes over the WebSocket once and stays only in the server's memory, for one hour, for that chat. It is never saved, logged, shown again or sent to the checker. The agent learns the name only and writes the value with `place_secret`: either a whole file, an appended line, or a file in which it wrote `{{secret:HA_TOKEN}}` where the value belongs. Every placement waits for your approval and goes to a local path or to `host:/path` over SSH. HomeWarden refuses to place into files git tracks, creates new files with mode `0600`, and then **seals** the file: the rules deny the agent any further access until you unseal it in *Settings → Secrets*. If a tool result contains a held value, HomeWarden replaces it before the model sees it (the card counts these). A tool call that contains the value is blocked, and you are told to rotate the secret. *Forget now* on the card drops the value early. Limits: a sealed file is guarded by the same rules and checker as everything else, not by file permissions, and a value that is transformed (base64, split) is not recognized.
- Rename or delete chats from the switcher. Deleting stops its agent, denies its pending approvals and removes its transcript.

## Settings

Open the gear icon in the top bar (or click a model chip).

- **Models**: model and effort (`low` … `max`) for the chat agent and the checker. The model list comes from your gateway. Changes are saved in `HW_DATA_DIR/settings.json` and apply right away: the chat agent switches mid-conversation, the checker uses them from its next review. The `HW_*_MODEL` / `HW_*_EFFORT` env values are only the defaults.
- **Secrets**: files that received a secret and are sealed against the agent. *Unseal* lets the agent read and change such a file again, including the secret in it.
- **Update**: checks your configured git `origin` without modifying `/opt/homewarden`, shows the commit changelog and changed files, and runs a separate tool-less reviewer model on the exact incoming diff to flag backdoors, credential leaks, weakened gates or supply-chain tampering. Once reviewed, press-and-hold **Hold to install** hands the exact commit SHA to a root systemd helper (`homewarden-update.path` / `homewarden-update.service`, installed by `deploy/install.sh`) that fast-forwards, rebuilds (rolling back automatically on failure) and restarts HomeWarden.
- **Hosts**: the machines the agent may reach over SSH. HomeWarden creates its own ed25519 key in `HW_DATA_DIR/ssh` on first start.
  1. **Add host**: pick the type, then a short name (the agent runs `ssh <name>`), the address, the login user, and a description the agent reads. The type decides the setup steps and tells the agent what kind of machine it is:
     - **Linux server or VM** / **Proxmox VE host**: one command for a root shell. It installs OpenSSH if missing (apt or apk), installs the key (idempotent), optionally creates a non-root user with passwordless sudo, and prints the host key fingerprint.
     - **Proxmox LXC**: needs the container ID. You get the same command as a `pct exec <id> -- …` variant to paste on the Proxmox host, plus the plain one for a shell inside the container.
     - **Unraid**: always logs in as `root` (other Unraid accounts have no shell). First turn on SSH under *Settings → Management Access*, then paste the command into the web terminal. Unraid runs from RAM, so the command stores the key on the flash drive (`/boot/config/ssh/root`, which `/root/.ssh` links to since 6.9). On older versions it warns that the key is lost on reboot. The agent is told about the RAM root filesystem and never to mix `/mnt/user` and `/mnt/diskN` paths. The Linux command refuses to run on Unraid.
     - **Home Assistant OS**: SSH comes from an add-on, so there is no command. The steps show the add-on configuration with the key filled in: for *Advanced SSH & Web Terminal* (user `hassio` by default) and for the official *Terminal & SSH* (always `root`), and where to set the port. The agent lands in the add-on's container with the `ha` CLI and `/config`, not on the host OS. If you paste the Linux command into the HA terminal anyway, it stops without changing anything.
     - **Other device** (NAS, router, …): a one-liner that appends the key to `~/.ssh/authorized_keys`, plus the key itself to paste into a web UI.
  2. **Follow the steps** shown for that type.
  3. **Check host**: HomeWarden scans the host key. Compare it with the fingerprint from the setup (types without a script show a command to print it), press **Matches: trust and connect**, and it pins the key and runs a test login.

  4. **Notes** (at the bottom of a host's page): what the agent learned about the machine, as Markdown. *Edit* to correct or add something; the agent reads your version the next time it needs the host. If the agent saved the note while you were editing, you get both versions to merge. The host list tags hosts that have a note.

  The agent gets the list of ready hosts in its prompt, and a running conversation is told when the list changes. Host keys are pinned (`StrictHostKeyChecking yes`), and the rules send any command that turns host key checking off to you. `install.sh` adds `/etc/ssh/ssh_config.d/homewarden.conf`, which makes the service user's `ssh` use HomeWarden's config. Every SSH command still goes through the gate like any other shell command.

## Troubleshooting

<details>
<summary><strong>The passkey prompt fails or says the site is not allowed</strong></summary>

- `HW_PUBLIC_ORIGIN` must be exactly the URL in the address bar (scheme, host and port). Passkeys are bound to that host name.
- Passkeys need HTTPS (or `http://localhost`). Check the reverse proxy or `tailscale serve`.
- After changing `HW_PUBLIC_ORIGIN`, enroll every device again: `homewarden-cli enroll`.

</details>

<details>
<summary><strong>The dashboard loads, but stays on "Reconnecting..."</strong></summary>

- The WebSocket upgrade must pass the proxy, and its `Origin` header must equal `HW_PUBLIC_ORIGIN`.
- Behind Traefik or Caddy, check that `HW_HOST` is the LXC's address and port 8787 is reachable from the proxy.
- Look at `journalctl -u homewarden -f` while you reload.

</details>

<details>
<summary><strong>The agent never answers, or every check says "ask"</strong></summary>

- The checker fails closed: if the gateway is unreachable or the model name is wrong, every action waits for you. Check `ANTHROPIC_BASE_URL` and pick models again in *Settings → Models*.
- "Not sent: … chats are busy": raise `HW_MAX_ACTIVE_CHATS` or stop a running chat.

</details>

<details>
<summary><strong>Check host fails</strong></summary>

- The setup command must have run as root on the host, and the host must accept SSH from the LXC.
- A changed host key is never accepted silently: edit the host, check it again and compare the fingerprint.
- Home Assistant OS: the SSH add-on must be running and its port must match the host entry.

</details>

## Development

Requires Node ≥ 22.12.

```bash
npm install
git config core.hooksPath scripts/hooks   # secret scan before each commit (gitleaks, or Docker)
cp .env.example .env   # set HW_PUBLIC_ORIGIN=http://localhost:5173, HW_DATA_DIR=./data, HW_WORKSPACE_DIR=./data/workspace
npm run dev:server     # API + WebSocket on :8787
npm run dev:web        # Vite on :5173 (proxies /api and /ws)
npm run typecheck && npm test
npm run build && npm start
```

### Demo

To click through the dashboard without a gateway, passkeys or hosts:

```bash
npm install && npm run build
npm run demo                  # http://127.0.0.1:8790, signed in, sample chats, diffs and checks
npm run demo -- --signed-out  # the passkey login screen
```

The demo serves the real dashboard with made-up data (`scripts/demo/server.ts`). No agent runs, nothing is saved, and it listens on loopback only. Approvals, secret cards, host notes and new messages react, so you can try the flow. The screenshots above come from it: with the demo running, `npm run screenshots` retakes them with headless Chrome (set `CHROME` if it isn't found; `npm run screenshots -- login` with the demo started `--signed-out`).

## Layout

```
src/server/        Fastify server
  auth/            passkeys, sessions, enrollment codes, routes
  agent/           worker (Agent SDK), gate, policy, checker, live-doc tracker, secret vault
  hub.ts           state + broadcast to dashboards
src/shared/        protocol types shared by server and web
src/web/           React dashboard (motion animations)
deploy/            install.sh, systemd units (app + root update helper), sudoers example, Traefik example
scripts/           git hooks, publishing helper, demo server and screenshots
docs/screenshots/  README images (taken from the demo)
test/              vitest unit tests
```

Security problems: please report them privately, see [SECURITY.md](SECURITY.md).

---

<div align="center">

[Claude Agent SDK](https://docs.claude.com/en/docs/agent-sdk/overview) · [Report an issue](https://github.com/FinalFactory/HomeWarden/issues) · [Security policy](SECURITY.md) · [MIT License](LICENSE) · [Support on Ko-fi](https://ko-fi.com/finalfactory)

</div>
