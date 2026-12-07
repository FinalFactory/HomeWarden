# HomeWarden — Project Rules

Self-hosted dashboard that runs a Claude Agent SDK worker as a homelab admin, gated by deterministic rules, an independent tool-less checker model, and human approval. TypeScript: Fastify server (`src/server`), React + motion dashboard (`src/web`), shared protocol (`src/shared`).

## Commands

- `npm run typecheck`: server and web tsconfigs.
- `npm test`: vitest, `test/**/*.test.ts`.
- `npm run build`: server goes to `dist/server`, web to `dist/web`.
- Dev: `npm run dev:server` plus `npm run dev:web`.
- On Windows machines where npm lifecycle scripts can't find `node` through cmd: install with `npm install --ignore-scripts`, then run `node node_modules/esbuild/install.js`. Call tools directly, e.g. `node node_modules/typescript/bin/tsc -p tsconfig.server.json`.

## Security invariants (never weaken without an explicit decision)

- **Anthropic backend:** only `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`. Never add API-key or subscription-login paths. Never send the token to the browser or the logs.
- **Gating:** every tool call goes through `Gate` via both `canUseTool` and the `PreToolUse` hook. Keep `settingSources: []` and `permissionMode: "default"`.
- **Checker:** sees only owner messages plus the proposed action. It never sees worker context or tool output. It has no tools. Any error, refusal or parse failure becomes `ask` (fail closed).
- **Login:** passkeys only. Enrollment needs a one-time code. Store only hashes of tokens and codes. Cookies are `HttpOnly`, `SameSite=Strict`, and `Secure` on https.
- **Requests:** check the Origin on every non-GET request and on the WS upgrade. Keep the CSP strict, with no inline scripts.
- **Human approval:** needs a deliberate press-and-hold and times out to deny.

## Conventions

- Server imports use `.js` extensions (NodeNext).
- Protocol changes go in `src/shared/protocol.ts` and are validated with zod at the WS boundary.
- New policy rules need a test in `test/policy.test.ts`.
- Persisted files go through `JsonFile` (atomic write, mode 0600) in `HW_DATA_DIR`.

## Agent model tiers

The user's standing rule for every lead and worker spawned while working on this repo (Claude `Agent`, T3 `delegate_task`, Codex agents, workflows). This is about the coding agents, not the HomeWarden runtime worker/checker models.

- **Workers** (bounded tasks: edits, searches, tests): **Opus 5.5 (`claude-opus-5-5`) at `medium` effort**. Raise a worker to `high` only when it ran into problems at `medium`, and say so.
- **Leads** (plan and coordinate workers for one area): may use **Opus 5.5 (`claude-opus-5-5`) at `high` effort**.
- **Orchestrators** (the top-level thread that splits the work): usually **Neon (`gemini-4-neon`)**, **Opus (`claude-opus-5-5`)** or **Fable (`claude-fable-5-2`)**.
- Pass the model and effort explicitly when spawning. If a tool can't set them, say so instead of silently using another tier.
