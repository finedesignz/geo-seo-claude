import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/__tests__/**/*.test.ts"],
    environment: "node",
    watch: false,
    // Each case boots PGlite and applies migrations. That was 3.8–4.9s on a
    // fast Woodpecker runner (just under the 5s default) and 6–11s on a slower
    // one, which failed the suite. Assertions are unchanged.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
