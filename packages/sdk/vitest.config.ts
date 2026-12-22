import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 20_000, // relay.test.ts builds and spawns the Go relay
    hookTimeout: 180_000,
  },
});
