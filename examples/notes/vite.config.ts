import { defineConfig } from "vite";
import wasm from "vite-plugin-wasm";
import topLevelAwait from "vite-plugin-top-level-await";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [wasm(), topLevelAwait()],
  // Use the SDK source directly: no build step while developing.
  resolve: { alias: { "@rtse/sdk": fileURLToPath(new URL("../../packages/sdk/src/index.ts", import.meta.url)) } },
  optimizeDeps: { exclude: ["loro-crdt"] },
  server: { port: 5173, strictPort: true },
});
