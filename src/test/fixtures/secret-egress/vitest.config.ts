import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["src/test/fixtures/secret-egress/flows.case.ts"],
    pool: "threads",
    maxWorkers: 1,
    disableConsoleIntercept: true,
    testTimeout: 30000,
  },
});
