// RED6 only: runs test/fixtures/red6-startup-probe.ts as a separate process, so application startup
// is observed apart from the test that drives it. Deliberately without test/setup.ts, which would
// replace the passcode keys the parent supplies. Not matched by the main suite's include pattern.
import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  test: {
    environment: "node",
    include: ["test/fixtures/red6-startup-probe.ts"],
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 120_000,
  },
  resolve: {
    alias: { "@": fileURLToPath(new URL("../../src", import.meta.url)) },
  },
});
