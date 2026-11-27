import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev: run `npm run dev:server` (port 8787) and `npm run dev:web` (port 5173), and set
// HW_PUBLIC_ORIGIN=http://localhost:5173 so passkeys and origin checks match the dev URL.
export default defineConfig({
  root: "src/web",
  plugins: [react()],
  build: {
    outDir: "../../dist/web",
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:8787" },
      "/ws": { target: "ws://127.0.0.1:8787", ws: true },
    },
  },
});
