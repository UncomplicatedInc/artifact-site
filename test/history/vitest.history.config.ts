import { defineConfig } from "vitest/config";

// Opt-in only: verifies test/fixtures/previous-release-passcode.ts against Git history.
// Not part of `npm test` (the default config includes only test/**/*.test.ts).
// Prerequisite: the previous-release commit must already be in the local object store (a full
// clone, or a fetch you run yourself). This check never fetches.
//   npx vitest run --config test/history/vitest.history.config.ts
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/history/**/*.history.ts"],
    fileParallelism: false,
    maxWorkers: 1,
  },
});
