// @ts-check
import node from "@astrojs/node";
import react from "@astrojs/react";
import tailwindcss from "@tailwindcss/vite";
import { execSync } from "node:child_process";
import { defineConfig } from "astro/config";

// Build marker shown in diagnostics (the Vercel build used to set it).
let COMMIT = "";
try {
  COMMIT = execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
} catch {
  /* not a git checkout */
}

// Where the Rust API listens. In production nginx sends /api straight to it;
// this proxy only serves `astro dev`.
const BACKEND = process.env.BACKEND_URL ?? "http://127.0.0.1:8788";

export default defineConfig({
  // Every page shows the signed-in user's data, so everything renders on demand.
  output: "server",
  adapter: node({ mode: "standalone" }),
  integrations: [react()],
  server: { host: "127.0.0.1", port: 4322 },
  // Hovering a link fetches its page, so the click that follows is instant.
  prefetch: { prefetchAll: true, defaultStrategy: "hover" },
  devToolbar: { enabled: false },
  vite: {
    plugins: [tailwindcss()],
    define: { "process.env.NEXT_PUBLIC_COMMIT": COMMIT ? JSON.stringify(COMMIT) : "undefined" },
    server: { proxy: { "/api": { target: BACKEND, changeOrigin: false } } },
  },
});
