import { defineConfig } from "vitest/config";

/**
 * Needs a working Docker, and fails without one: nothing in these files is ever skipped. They are
 * named `*.itest.ts` so that the plain `test` script, which has to work offline, leaves them out.
 */
export default defineConfig({
  test: {
    include: ["src/integration/**/*.itest.ts"],
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 600_000,
    reporters: ["verbose", "json"],
    outputFile: { json: "test-results/ls012-integration.json" },
  },
});
