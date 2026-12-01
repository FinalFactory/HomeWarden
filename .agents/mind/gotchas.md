# Gotchas

- [2026-11-27] On the dev Windows PC, npm lifecycle scripts run via cmd.exe and cmd can't find `node` → esbuild postinstall fails. Use `npm install --ignore-scripts` then `node node_modules/esbuild/install.js`; run tsc/vite/vitest via `node node_modules/...`.
- [2026-11-27] `buildRows` lives in `src/web/components/diffRows.ts` (no React) so vitest can import it in a node environment.
- [2026-11-28] Running `install.sh` under a restrictive umask (077) made `/opt/homewarden` root-only and the service died with "Cannot find module dist/server/index.js". `install.sh` now sets `umask 022` itself.
- [2026-11-28] The Agent SDK in `permissionMode: "default"` runs read-only shell commands (e.g. `ls`) **without calling `canUseTool`** (verified live on the test install). Only a PreToolUse hook returning `permissionDecision: "ask"` forces the canUseTool round trip; `Gate.preToolUse` does that for every non-allow verdict.

## Archive
