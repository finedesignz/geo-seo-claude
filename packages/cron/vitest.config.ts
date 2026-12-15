import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/__tests__/**/*.test.ts"],
    environment: "node",
    watch: false,
    // cron.test.ts boots PGlite per case (~4s on a fast runner).
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
