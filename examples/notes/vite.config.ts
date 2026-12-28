import { defineConfig } from "vite";
import wasm from "vite-plugin-wasm";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [wasm()],
  build: { target: "es2022" }, // top-level await is native in every current browser
  // Use the SDK source directly: no build step while developing.
  resolve: {
    alias: [
      { find: "@rtse/sdk", replacement: fileURLToPath(new URL("../../packages/sdk/src/index.ts", import.meta.url)) },
      // loro-crdt's "browser" build loads its 2.5 MB WASM with a synchronous XHR, which freezes the page
      // for ~0.5 s. The "bundler" build lets vite-plugin-wasm load it asynchronously (the dev server already uses it).
      { find: /^loro-crdt$/, replacement: "loro-crdt/bundler" },
    ],
  },
  optimizeDeps: { exclude: ["loro-crdt"] },
  server: { port: 5173, strictPort: true },
});
