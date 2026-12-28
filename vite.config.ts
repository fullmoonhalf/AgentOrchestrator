import { randomUUID } from "node:crypto";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
const buildId = randomUUID();
export default defineConfig({
  define: { __BUILD_ID__: JSON.stringify(buildId) },
  plugins: [react(), {
    name: "orchestrator-build-id",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "build-id.txt", source: buildId });
    },
  }],
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:8787" } },
  build: { outDir: "dist/web", emptyOutDir: true },
});
