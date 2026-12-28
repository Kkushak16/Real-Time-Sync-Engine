import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  build: { target: "es2022" }, // top-level await is native in every current browser
  // Use the SDK source directly: no build step while developing. Its crdt.wasm is picked up as an asset.
  resolve: { alias: { "@rtse/sdk": fileURLToPath(new URL("../../packages/sdk/src/index.ts", import.meta.url)) } },
  server: { port: 5173, strictPort: true },
});
