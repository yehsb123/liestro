import { defineConfig } from "vitest/config";

/**
 * Starts real bubblewrap workers and fails where that is not possible: nothing in these files is
 * ever skipped. They are named `*.itest.ts` so that the plain `test` script, which has to work
 * anywhere, leaves them out. There is no setup file here, so the test doubles stay off.
 */
export default defineConfig({
  test: {
    include: ["src/integration/**/*.itest.ts"],
    // a worker ends with the process that started it, so that has to be a process and not a thread
    pool: "forks",
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    reporters: ["verbose", "json"],
    outputFile: { json: "test-results/bwrap-integration.json" },
  },
});
