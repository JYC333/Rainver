import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setAdmissionLimitsForTests } from "../src/db/admission.js";
import { runMixedLoad, starved } from "./support/mixedLoad.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename, { max: 16, wholeMachine: true });
/** `MIXED_LOAD_SECONDS=60` measures; without it each scenario runs until every kind of work took place. */
const seconds = Number(process.env.MIXED_LOAD_SECONDS ?? 0);
const measured = seconds > 0;
const size = measured
  ? { warmupMs: 5_000, measureMs: seconds * 1_000, historyPerUser: 360, listedConversations: 80 }
  : { warmupMs: 1_000, measureMs: 5_000, extendMs: 60_000, historyPerUser: 40, listedConversations: 4 };

/**
 * `MIXED_LOAD_ADMISSION=off` measures the same checkout with the pool alone, first come, first served;
 * a JSON object such as `{"callbacks":8}` measures other limits.
 */
const admission = process.env.MIXED_LOAD_ADMISSION;
beforeEach(() => { if (admission) __setAdmissionLimitsForTests(admission === "off" ? "off" : JSON.parse(admission) as object); });
afterEach(() => __setAdmissionLimitsForTests(null));
const empty = () => resetTables(db.pool, ["spaces", "users", "hosts", "machines", "jobs"], { cascade: true });
beforeEach(async () => { if (db.available) await empty(); });

describe("background and user load together (real PG, HTTP, Host socket, Job lanes)", () => {
  it.for(["mixed", "saturated"] as const)("%s", { timeout: 180_000 }, async scenario => {
    // Every assertion below holds either way; only a measurement is worthless beside other work.
    if (!db.alone) {
      const beside = "NOT ISOLATED: other database tests kept running on this machine";
      if (measured) throw new Error(`${beside}; these figures would describe them too. Run again when they have ended.`);
      console.warn(`WARNING: mixedLoadDb ${scenario} ${beside}. A failure here may be theirs: repeat it with \`pnpm run test:load\`.`);
    }
    for (let attempt = 1; ; attempt += 1) {
      const report = await runMixedLoad(db, { scenario, ...size });
      if (measured || process.env.MIXED_LOAD_REPORT) console.log(`MIXED_LOAD ${JSON.stringify(report)}`);
      expect(report.correctness).toEqual({
        duplicate_messages: 0, missing_messages: 0, replay_mismatches: 0, foreign_successes: 0,
        unasked_run_failures: [], stopped_but_not_cancelled: [], unfinished_runs: 0,
        host_disconnects: 0, dropped_frames: 0, unanswered_tools: 0, lost_tool_writes: [], lost_uploads: 0, lost_chunks: 0, stream_drops: [],
      });
      // Nothing above means much unless every kind of work took place and took effect.
      const { effective, background, actions } = report;
      for (const [what, count] of Object.entries({ ...effective, runs: background.runs, tool_calls: background.tool_calls, uploads: background.uploads })) expect(count, what).toBeGreaterThan(0);
      for (const action of ["send", "send_replay", "stop", "withdraw", "list", "attention", "messages", "read", "foreign"] as const) expect(actions[action]?.count ?? 0, action).toBeGreaterThan(0);
      expect(effective.remote_tasks).toBeGreaterThanOrEqual(3);
      expect(background.upload_failures).toBe(0);
      expect(Object.keys(background.tool_statuses).filter(kind => !/ 20[01]$/.test(kind))).toEqual([]);
      // Only "try again" is an answer a loaded server may give, and with admission on it stays rare.
      expect(Object.keys(report.failures).filter(kind => !/^\w+ 503 /.test(kind))).toEqual([]);
      expect(report.transactions.longest_idle_ms).toBeLessThan(5_000);
      if (admission || report.unavailable_rate < 0.01) return;
      // The one figure that depends on the machine. Everything above held, also in a starved run.
      const cause = starved(report) ? `the machine was short of CPU (${report.cpu_per_second} of a core, load ${report.machine_load})` : "the server had the CPU it needed";
      if (attempt === 2 || !starved(report)) expect.fail(`${report.unavailable_rate * 100}% of requests were told to try again (limit 1%); ${cause}`);
      console.warn(`WARNING: mixedLoadDb ${scenario} is repeated once: ${cause}`);
      await empty();
    }
  });
});
