# Project Mind — Index
> Always-loaded. Everything else is on-demand. Update TOC when files change.

## Current Focus
- [2026-11-27] v0.1.0 scaffold done; next: first install on Proxmox LXC, real gateway + passkey test from phone.

## Invariants
- Anthropic backend only via ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN; no API key, no subscription login.
- Every tool call passes Gate (canUseTool + PreToolUse hook); settingSources stays [].
- Checker is tool-less, sees only owner messages + action, fails closed to "ask".
- Passkey-only login; only hashes of session tokens / enrollment codes are stored.
- Agent must never touch HW_DATA_DIR, HW_APP_DIR or its CLAUDE_CONFIG_DIR.

## Table of Contents
- `gotchas.md` — 2 entries — Windows npm/cmd node PATH issue; why diff helpers are a separate module
