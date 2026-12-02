# Project Mind — Index
> Always-loaded. Everything else is on-demand. Update TOC when files change.

## Current Focus
- [2026-12-02] Host notes built and unit-tested. Not yet tried: the real server's note routes and editor by hand, the agent using the tools live on the test install.
- [2026-12-01] Public GitHub release: FinalFactory/HomeWarden, MIT, Ko-fi link, published only via `scripts/publish-github.sh --push` (strips `private/`). gitleaks pre-commit hook (`git config core.hooksPath scripts/hooks`) and CI secret scan. GitHub: secret scanning + push protection, Dependabot, private vuln reporting, ruleset blocks deleting/force-pushing main.
- [2026-12-01] Secrets in chat: live-verified on the test install (place_secret through canUseTool, 0600 + sealed, Bash output redacted). Not yet tried: remote `host:/path` placement, the browser flow by hand.
- [2026-11-28] Live on the owner's test install (details in `private/deployment.md`). Next: owner adds first hosts; verify setup script on Debian/Alpine, HAOS add-on and Unraid flows on real hosts.
- [2026-11-28] Verify multiple chats on the test install: resume after idle close/restart, memory with 3 loaded agent processes.

## Invariants
- Anthropic backend only via ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN; no API key, no subscription login.
- Every tool call passes Gate (canUseTool + PreToolUse hook, which turns every non-allow verdict into "ask"); settingSources stays [].
- Checker is tool-less, sees only the owner messages of the proposing chat (typed text + answers picked on question cards, never the question text) + action, fails closed to "ask".
- Passkey-only login; only hashes of session tokens / enrollment codes are stored.
- Agent must never touch HW_DATA_DIR, HW_APP_DIR, its CLAUDE_CONFIG_DIR or /etc/homewarden.
- The owner's network layout, hostnames, IPs and URLs live only in `.agents/mind/private/` (never published). Code, tests and docs use generic examples (`pve1`, `192.168.1.x`, `example.lan`).
- Secret values never leave server memory: not in chat items, audit, state.json, docs, checker input or tool output the model sees. Placing one always needs owner approval.
- GitHub gets only what `scripts/publish-github.sh` publishes; never add a `github` remote or a Gitea push mirror for this repo.

## Table of Contents
- `architecture.md` — 13 entries — runtime settings, SSH host management, host types, multiple chats, agent memory location, agent questions, pre-GitHub security hardening, public release, secrets in chat, secret hardening, demo server + screenshots, dependency policy, host notes
- `gotchas.md` — 5 entries — Windows npm PATH; diffRows module; install umask; SDK skips canUseTool for read-only Bash; GitHub token owner
- `private/deployment.md` — 7 entries — never published: the owner's install, TLS/proxy, remote access, gateway, network gotchas, SSH rate limit
- `private/publish-denylist.txt` — strings the publish script refuses to push
