import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  build: { target: "es2022" }, // top-level await is native in every current browser
  // Use the SDK source directly: no build step while developing. Its crdt.wasm is picked up as an asset.
  resolve: {
    alias: [
      { find: /^@rtse\/sdk$/, replacement: fileURLToPath(new URL("../../packages/sdk/src/index.ts", import.meta.url)) },
      { find: /^@rtse\/sdk\/preconnect$/, replacement: fileURLToPath(new URL("../../packages/sdk/src/preconnect.ts", import.meta.url)) },
    ],
  },
  server: { port: 5173, strictPort: true },
});
