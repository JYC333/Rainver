import { defineConfig } from "vitest/config";
import { endFirstWhenOutOfMemory, workerBudget } from "../../tools/vitest/workerBudget.mjs";

endFirstWhenOutOfMemory();

export default defineConfig({
  test: {
    maxWorkers: workerBudget({ workerMb: 400 }),
    // Every test file runs in a process of its own with an empty home: never this machine's daemon or logins.
    pool: "forks",
    // Git's isolation first: it settles the temporary directory that the homes are made in.
    globalSetup: ["./test/support/isolateGit.ts", "./test/support/testHomes.ts"],
    setupFiles: ["./test/support/isolatedMachine.ts"],
    // Runtime warns; CI or the operator cancels stuck runs.
    testTimeout: 0,
    hookTimeout: 0,
    reporters: ["default", "../../tools/vitest/budgetReporter.mjs"],
  },
});
