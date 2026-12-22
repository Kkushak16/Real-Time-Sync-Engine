import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Test against the SDK's source, so no build is needed first.
export default defineConfig({
  resolve: { alias: { "@rtse/sdk": fileURLToPath(new URL("../sdk/src/index.ts", import.meta.url)) } },
  test: { testTimeout: 30_000, hookTimeout: 180_000 },
});
