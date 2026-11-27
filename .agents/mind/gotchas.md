# Gotchas

- [2026-11-27] On the dev Windows PC, npm lifecycle scripts run via cmd.exe and cmd can't find `node` → esbuild postinstall fails. Use `npm install --ignore-scripts` then `node node_modules/esbuild/install.js`; run tsc/vite/vitest via `node node_modules/...`.
- [2026-11-27] `buildRows` lives in `src/web/components/diffRows.ts` (no React) so vitest can import it in a node environment.

## Archive
