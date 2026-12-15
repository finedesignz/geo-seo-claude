import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/__tests__/**/*.test.ts"],
    environment: "node",
    watch: false,
    // PGlite boot sits next to Vitest's 5s default (harness smoke was 4.9s on
    // the last green Woodpecker run). A slower runner needs the extra room.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
