import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "vitest/config";
import { endFirstWhenOutOfMemory, workerBudget } from "../tools/vitest/workerBudget.mjs";

// Every worker drives the one shared PostgreSQL container, and many files fork
// jobs-worker processes of their own. Past ~16 workers the host is
// oversubscribed: per-file time more than doubles, the full run gets slower,
// and Postgres runs out of lock slots. A worker holds the server's module graph
// (about 600 MB whatever the heap limit) and its databases.
const maxWorkers = workerBudget({ workerMb: 800, cap: 16 });
endFirstWhenOutOfMemory();

// Files that `vi.mock()` a module must run in their own worker: without
// isolation a mock stays registered for every file that follows in that
// worker. Everything else shares one module graph per worker. Do not isolate
// the files that do not mock. Module evaluation across the suite would
// dominate the run.
function listTestFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return listTestFiles(path);
    return entry.name.endsWith(".test.ts") ? [path] : [];
  });
}
const testFiles = listTestFiles("test");
// Reviewed runtime imports require no integration setup.
// Unreviewed files conservatively retain integration setup.
export const pureFiles = [
  "test/agentGuides.test.ts", "test/composeConfig.test.ts", "test/config.test.ts", "test/testHygiene.test.ts",
  "test/boundaries.test.ts", "test/importRing.test.ts", "test/frontendProxy.test.ts", "test/webReleaseStream.test.ts",
  "test/projectReadingQualityFixture.test.ts",
  "test/noteMarkdownFormat.test.ts", "test/noteMarkdownUpload.test.ts",
  // Briefing excerpt rendering uses only protocol constants and pure formatting.
  "test/informationBriefingPrompt.test.ts",
  // Information Center alert urgency and quiet hours: pure rules over the protocol schema.
  "test/informationAlertRules.test.ts",
  // The Reader passage for the personal Assistant's model: string arithmetic only.
  "test/readerPassage.test.ts",
  // Imports only the type of the Sources broker route; no runtime dependency.
  // Gmail text normalization: Node Buffer/TextDecoder and the Sources stripHtml helper only.
  "test/gmailMessageText.test.ts",
  "test/gmailReadContract.test.ts",
  // Gmail sync allowlist and monitor matching: pure rules plus the protocol's zod schema.
  "test/gmailSyncContract.test.ts",
  // Gmail check pace and push evidence: clock and quota arithmetic; its query helper is not called.
  "test/gmailSyncPace.test.ts",
  // Shell-only archive fixtures provide their own fake docker executable.
  "test/backupHardeningOps.test.ts",
  // The frontend image hook operates on a temporary asset store.
  "test/frontendAssetRetention.test.ts",
  // The machine-wide lock of load tests: node:child_process and temporary files only.
  "test/machineTurn.test.ts",
  // The shared schedule slot engine: protocol zod schema, cron-parser and Intl only.
  "test/scheduleSpec.test.ts", "test/schedule.test.ts",
  // Which titles count as written by the person: string rules only.
  "test/writtenTitle.test.ts",
];
/**
 * Load tests: they keep the CPU, the database and the pool busy on purpose, and
 * judge what the server does then. They run after every other project, one at a
 * time, and are part of every unfiltered run (`pnpm test`, `verify`, CI).
 */
export const loadFiles = ["test/mixedLoadDb.test.ts"];
const mockingFiles = testFiles.filter((file) => readFileSync(file, "utf8").includes("vi.mock("));

// Plain Node environment — the gateway has no DOM or framework UI; tests exercise
// config parsing, server-owned routes, and the proxy against a mock upstream.
/** What each test file runs, for choosing the tests of a change (tools/vitest/executedTests.mjs). */
const recording = process.env.TEST_EXECUTION_RECORD ? ["./test/support/executionRecord.ts"] : [];
const loadIntegration = { globalSetup: ["./test/setupIntegration.ts"], setupFiles: ["./test/support/sqlCapture.ts"] };
const integration = { ...loadIntegration, setupFiles: [...loadIntegration.setupFiles, "./test/support/planReuse.ts"] };

export default defineConfig({
  test: {
    environment: "node",
    maxWorkers,
    setupFiles: recording,
    projects: [
      ...([false, true] as const).flatMap((isolate) => {
        const files = testFiles.filter((file) => mockingFiles.includes(file) === isolate);
        return [
          { extends: true as const, test: { name: isolate ? "pure-isolated" : "pure", include: files.filter((file) => pureFiles.includes(file)), isolate } },
          { extends: true as const, test: {
            name: isolate ? "isolated" : "shared",
            include: files.filter((file) => !pureFiles.includes(file) && !loadFiles.includes(file)), isolate,
            ...integration,
          } },
        ];
      }),
      { extends: true as const, test: { name: "load", include: loadFiles, isolate: false, maxWorkers: 1, sequence: { groupOrder: 1 }, ...loadIntegration } },
    ],
    // Elapsed runtime is advisory; CI or the operator cancels stuck runs.
    testTimeout: 0,
    hookTimeout: 0,
    // Per-package cache path: the default resolves to the workspace-root
    // node_modules, which the other packages' runs would share and race on.
    experimental: {
      fsModuleCache: true,
      fsModuleCachePath: "node_modules/.vitest-cache",
      // Keep slow imports visible without turning machine load into failure.
      importDurations: { print: "on-warn", failOnDanger: false, thresholds: { warn: 8_000, danger: 25_000 } },
    },
    reporters: ["default", ["../tools/vitest/budgetReporter.mjs", { budgetPath: "test/perf-budget.json" }]],
  },
});
