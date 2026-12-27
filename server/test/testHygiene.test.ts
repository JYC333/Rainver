import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import vitestConfig, { loadFiles, pureFiles } from "../vitest.config.js";

/**
 * Patterns that scale with the size of the system and must not come back.
 *
 * Each rule below is a cost that scales with the size of the system rather
 * than with the test: truncating cascades across the whole schema, building
 * the whole server to test one module's routes, re-running migrations on a
 * cloned database, waiting on real time. A test using one of them looks fine
 * on the day it is written and gets slower with every table and module added.
 * Exemptions are listed here, by file, so adding one is a visible decision.
 */

const testDir = import.meta.dirname;
// `*.suite.ts` holds the body of a suite split across entry files
// (support/testPartition.ts); its tests are held to the same rules.
const files = readdirSync(testDir).filter((name) => (name.endsWith(".test.ts") || name.endsWith(".suite.ts")) && name !== "testHygiene.test.ts");
const source = new Map(files.map((name) => [name, readFileSync(join(testDir, name), "utf8")]));

function offenders(matches: (name: string, text: string) => boolean, exempt: readonly string[] = []): string[] {
  const stale = exempt.filter((name) => !source.has(name));
  expect(stale, "Stale test hygiene exemptions").toEqual([]);
  return files.filter((name) => !exempt.includes(name) && matches(name, source.get(name)!)).sort();
}

describe("test hygiene", () => {
  it("assigns every test file to exactly one project with matching mock isolation", () => {
    const expected = readdirSync(testDir, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory() && entry.name.endsWith(".test.ts"))
      .map((entry) => join("test", relative(testDir, join(entry.parentPath, entry.name))))
      .sort();
    const onDisk = new Set(expected);
    expect(pureFiles.filter((file) => !onDisk.has(file))).toEqual([]);
    const assigned: string[] = [];
    for (const project of vitestConfig.test?.projects ?? []) {
      if (typeof project !== "object" || !("test" in project) || !project.test?.include) {
        throw new Error("Expected a Vitest project with an explicit test file list");
      }
      const { name, include, isolate } = project.test;
      assigned.push(...include);
      const mismatches = include.filter((file) =>
        /vi\.mock\(/.test(readFileSync(join(testDir, "..", file), "utf8")) !== isolate
      );
      expect(mismatches, typeof name === "string" ? name : name?.label).toEqual([]);
    }
    expect(assigned.sort()).toEqual(expected);
  });

  it("runs load tests last, alone, and in every unfiltered run", () => {
    const projects = (vitestConfig.test?.projects ?? []).flatMap((project) => typeof project === "object" && "test" in project && project.test ? [project.test] : []);
    const load = projects.filter((project) => project.name === "load");
    expect(load).toHaveLength(1);
    expect(load[0]).toMatchObject({ include: loadFiles, maxWorkers: 1, sequence: { groupOrder: 1 } });
    for (const project of projects) if (project !== load[0]) expect(project.sequence?.groupOrder ?? 0, String(project.name)).toBe(0);
    // A file that asks for the whole machine is a load test, and the reverse.
    expect(offenders((_, text) => /wholeMachine: true/.test(text))).toEqual(loadFiles.map((file) => file.replace("test/", "")));
    // `test` and `verify` leave nothing out; what `test:functional` leaves out is exactly what `test:load` runs.
    const { scripts } = JSON.parse(readFileSync(join(testDir, "../package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(scripts.test).toBe("vitest run");
    expect(scripts.verify).toMatch(/vitest run$/);
    expect(scripts["test:functional"]).toBe("vitest run --project '!load'");
    expect(scripts["test:load"]).toMatch(/vitest run --project load$/);
  });

  it("keeps vi.mock out of split suites, whose entry files vitest.config cannot see it in", () => {
    expect(offenders((name, text) => name.endsWith(".suite.ts") && text.includes("vi.mock("))).toEqual([]);
  });

  it("uses resetTables for fixture cleanup and reserves TRUNCATE for tests of the statement itself, run on a database or searched for in source text", () => {
    expect(offenders((_, text) => /\bTRUNCATE\b(?![^\n]*\/\/)/.test(text.replace(/\/\/[^\n]*/g, "")), [
      // Asserts the TRUNCATE *privilege* a runtime role must not hold (ADR 0031); it clears no rows.
      "runtimeRolesDb.test.ts",
      // Verify invalidation when an operator truncates a table, without using it for fixture cleanup.
      "agentAttentionInvalidationDb.test.ts",
      "roomConversationAudienceDb.test.ts",
      // Empties one table beside resetTables: a vector index drops its deleted vectors for certain only with a new file.
      "retrievalVectorArmDb.test.ts",
      // Searches the source for statements that write the tables of files, this one among them; it runs none.
      "boundaries.test.ts",
    ])).toEqual([]);
  });

  it("builds only the module under test, not the whole server", () => {
    expect(offenders((_, text) => /from "\.\.\/src\/server"/.test(text), [
      // The gateway and the registry as a whole are what these test.
      "gateway.test.ts",
      "health.test.ts",
      "registryOwnership.test.ts",
      // automations' onReady checks every module's automation-target handler is registered.
      "automationsAutonomyEnableDb.test.ts",
    ])).toEqual([]);
  });

  it("does not migrate a database cloned from the migrated template", () => {
    expect(offenders(
      (_, text) => /\bmigrate\(/.test(text) && !/empty:\s*true/.test(text),
      ["migrator.test.ts"],
    )).toEqual([]);
  });

  it("declares its database with useTestDatabase, never its own container or pool", () => {
    expect(offenders((_, text) => /\bgetTestPostgres\(/.test(text))).toEqual([]);
    expect(offenders((_, text) => /\bnew Pool\(/.test(text), [
      // Pools that cannot connect, to prove a failed lock connection gives its slot back.
      "advisoryLockDb.test.ts",
      // Deliberately small pools, to prove the code under test survives saturation.
      "coreVersionIntegrityDb.test.ts",
      // One-client main/control pools prove Gmail read cancellation never releases a client early.
      "gmailMailReadDb.test.ts",
      "runSupervisorDb.test.ts",
      // Genuinely separate connections, to prove concurrent appends to one
      // conversation cannot both claim the same position on its path.
      "sessionsIntegration.test.ts",
    ])).toEqual([]);
  });

  it("does not mock the global pool module in new files", () => {
    // Mocking src/db/pool.js reaches a module-level seam instead of injecting a
    // Queryable, and a file that does it cannot share a module graph with any
    // other. The list below is the existing debt; it must only shrink.
    expect(offenders((_, text) => /vi\.mock\("\.\.\/src\/db\/pool\.js"/.test(text), [
      "agentsCrudRoutes.test.ts", "automationsProjectDb.test.ts",
      "claimSourcesSourcePolicy.test.ts", "contextOpsRoutes.test.ts",
      "jobsSchedulers.test.ts",
      "objectProfileRegistry.test.ts", "publicationsRoutes.test.ts",
    ])).toEqual([]);
  });

  it("imports a module's barrel only for its ServerModule object", () => {
    // A barrel re-exports the module's routes, jobs, and services together, so
    // importing one service through it loads the whole module. Deep paths keep
    // a file's import graph the size of what it tests; the barrel is for the
    // `xModule` object that buildModuleServer needs.
    // A file that vi.mock()s a barrel must import through that same barrel,
    // or the mock would not be what it calls.
    const barrelImport = /^import\s+\{([^}]*)\}\s+from\s+"(\.\.\/src\/modules\/[a-zA-Z_]+\/index\.js)";/gm;
    expect(offenders((_, text) => [...text.matchAll(barrelImport)].some((m) =>
      !text.includes(`vi.mock("${m[2]}"`)
        && m[1].split(",").map((n) => n.trim().replace(/^type\s+/, "")).filter(Boolean).some((n) => !/Module$/.test(n)),
    ))).toEqual([]);
  });

  it("adds small tests to the family's group file instead of opening a new one", () => {
    // Every file pays the module graph once; a two-test file pays it for two
    // tests. Families that already have a *Group file take new small tests
    // there. The list below is the existing debt; it must only shrink.
    const groups = files.filter((name) => /Group\.test\.ts$/.test(name));
    const family = (name: string) => name.replace(/\.test\.ts$/, "").replace(/([a-z0-9])([A-Z].*)$/, "$1");
    expect(offenders((name, text) => {
      const tests = (text.match(/^\s*(?:it|test)(?:\.each\([^)]*\))?\(/gm) ?? []).length;
      return tests > 0 && tests < 3 && !/Group\.test\.ts$/.test(name) && groups.some((g) => g.startsWith(family(name)));
    }, [
      "claimSourcesSourcePolicy.test.ts", "contentAccessEquivalence.test.ts",
      "projectBriefConversationProjection.test.ts", "projectCorpusGraph.test.ts",
      "projectExecutionModeAdapters.test.ts", "projectResearchExecutionProfileDb.test.ts",
      "projectResearchInitialIntakeCoordinator.test.ts", "projectResearchQuestionRefineRoutesDb.test.ts", "projectResearchReconcileNudge.test.ts",
      "projectResearchRetryService.test.ts", "projectResearchUsageDb.test.ts", "retrievalDiagnosticsPacket.test.ts",
      "retrievalExplainArtifacts.test.ts", "retrievalReindexIsolationDb.test.ts", "retrievalRelationalIntent.test.ts",
      "retrievalSourcePolicy.test.ts", "runWorkflowServiceDb.test.ts", "sourceRetrievalAccess.test.ts",
      "sourceServiceBoundaries.test.ts", "usageOversight.test.ts",
    ])).toEqual([]);
  });

  // Files in the "shared" vitest project run one after another in the same
  // worker, so anything left in module-level state leaks into the next file.
  it("resets every src test seam it sets", () => {
    expect(offenders((_, text) => {
      const seams = new Set([...text.matchAll(/(__set[A-Za-z]+ForTests)\(/g)].map((m) => m[1]));
      const hasAfter = /^\s*after(Each|All)\(/m.test(text);
      return [...seams].some((seam) => !hasAfter || !new RegExp(`${seam}\\((null|undefined|\\{\\})\\)`).test(text));
    })).toEqual([]);
  });

  it("restores real timers in an afterEach when it fakes them", () => {
    expect(offenders((_, text) => /useFakeTimers/.test(text) && !/afterEach\([^]*?useRealTimers/.test(text))).toEqual([]);
  });

  it("does not add files to the isolated project (vi.mock)", () => {
    // Each of these costs a full module-graph evaluation; move a file off
    // the list by replacing vi.mock with a src test seam or a real fake.
    expect(offenders((_, text) => text.includes("vi.mock("), [
      "agentsCrudRoutes.test.ts",
      "automationsProjectDb.test.ts",
      "claimSourcesSourcePolicy.test.ts",
      "contextOpsReviewCycle.test.ts",
      "contextOpsRoutes.test.ts",
      "jobsSchedulers.test.ts",
      "objectProfileRegistry.test.ts",
      "publicationsRoutes.test.ts",
      "retrievalReranker.test.ts",
      "systemActionDispatcher.test.ts",
      "systemActionRegistry.test.ts",
    ])).toEqual([]);
  });

  it("does not wait on real time for more than 100ms", () => {
    // Guards that reject on a timeout are fine; resolving after a sleep is not.
    const sleep = /setTimeout\(\s*(?:\(\)\s*=>\s*)?(?:resolve|r|res|done)\b[^,)]*,\s*(\d[\d_]*)\s*\)/g;
    expect(offenders((_, text) => {
      for (const match of text.matchAll(sleep)) {
        if (Number(match[1].replaceAll("_", "")) > 100) return true;
      }
      return false;
    }, [
      // Real HTTP backpressure needs multiple production flush intervals while the client is paused.
      "turnStreamAccess.test.ts",
    ])).toEqual([]);
  });
});
