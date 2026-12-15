import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/__tests__/**/*.test.ts"],
    environment: "node",
    watch: false,
    // Pipeline and webhook tests boot PGlite. Same 5s default that failed
    // the api suite on a slow Woodpecker runner.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
