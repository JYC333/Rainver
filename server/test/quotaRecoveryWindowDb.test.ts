import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedRun, seedServerHost, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { SUBSCRIPTION_QUOTA_EXHAUSTED } from "../src/modules/runs/retryPolicy.js";
import { holdInterruptedRun, releaseHeldRuns, type WaitingForQuota } from "../src/modules/rooms/quotaGate.js";
import { liveQuotaSource } from "../src/modules/rooms/subscriptionLogins.js";
import { prepareQuotaRecovery } from "../src/modules/rooms/quotaRecovery.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { PgRunSupervisor } from "../src/modules/runs/supervisor.js";
import type { RunRecord } from "../src/modules/runs/repository.js";

/**
 * The refused window of a shared subscription (`modules/rooms.md`, "Subscription
 * quota gate"): two conversations spend one login, and a refusal must not be
 * turned into a wait that outlives the limit that was actually refused.
 */
const db = useTestDatabase(import.meta.filename);
const SPACE = randomUUID(), USER = randomUUID(), PROJECT = randomUUID(), AGENT = randomUUID(), VERSION = randomUUID();
const HOST = randomUUID(), SEED_RUN = randomUUID(), TASK = randomUUID();

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "machines"], { cascade: true });
  await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: USER, project: PROJECT });
  await seedServerHost(db.pool, { id: HOST });
  await seedRun(db.pool, { id: SEED_RUN, space: SPACE, owner: USER, agent: AGENT, version: VERSION });
  await db.pool.query(`UPDATE agent_runtime_profiles SET runtime_key = 'claude_code', backend_mode = 'runtime_native',
    model_provider_id = NULL WHERE agent_id = $1`, [AGENT]);
  await db.pool.query(`UPDATE runs SET runtime_key = 'claude_code', model_provider_id = NULL,
    runtime_profile_snapshot_json = runtime_profile_snapshot_json || '{"runtime_key":"claude_code","backend_mode":"runtime_native","model_provider_id":null}'::jsonb
    WHERE id = $1`, [SEED_RUN]);
  await db.pool.query(`INSERT INTO tasks (id, space_id, project_id, title, status, owner_user_id, visibility, created_at, updated_at)
    VALUES ($1,$2,$3,'Continue work','in_progress',$4,'space_shared',now() - interval '1 day',now() - interval '1 day')`, [TASK, SPACE, PROJECT, USER]);
});

/** One conversation on the shared login, refused at a given moment. */
async function refusedConversation(input: {
  refusedAt: string; errorMessage: string; resetsAt?: string | null; legacyAttempt?: boolean;
}): Promise<{ session: string; run: string }> {
  const session = randomUUID(), thread = randomUUID(), run = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id, space_id, user_id, agent_id, project_id, status, created_at, updated_at)
    VALUES ($1,$2,$3,$4,$5,'active',now(),now())`, [session, SPACE, USER, AGENT, PROJECT]);
  await db.pool.query(`INSERT INTO host_threads (id, space_id, execution_host_id, workspace_mode, session_id, agent_id,
    container_kind, runtime_key, runtime_installation, dispatch_lock_id, created_by_user_id, created_at, updated_at)
    VALUES ($1,$2,$3,'managed',$4,$5,'conversation','claude_code','managed:1.0.0',$6,$7,now(),now())`,
  [thread, SPACE, HOST, session, AGENT, run, USER]);
  await db.pool.query(
    `INSERT INTO runs (id, space_id, agent_id, agent_version_id, runtime_profile_id, runtime_profile_snapshot_json,
      runtime_profile_selection_source, run_type, trigger_origin, status, mode, runtime_key, owner_user_id, execution_kind,
      host_task_thread_id, session_id, error_json, error_message, ended_at, created_at, updated_at)
     SELECT $1, space_id, agent_id, agent_version_id, runtime_profile_id, runtime_profile_snapshot_json,
      runtime_profile_selection_source, run_type, trigger_origin, 'failed', mode, runtime_key, owner_user_id, execution_kind,
      $3, $4, $5::jsonb, $6, $7::timestamptz, $7::timestamptz, $7::timestamptz
     FROM runs WHERE id = $2`,
    [run, SEED_RUN, thread, session, JSON.stringify({ error_code: SUBSCRIPTION_QUOTA_EXHAUSTED }), input.errorMessage, input.refusedAt]);
  // The attempt holds the refusal, the way a failed attempt does. An older
  // record holds only its code and end: what the CLI said is on the Run alone.
  await db.pool.query(
    `INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, error_code, error_json, started_at, ended_at, created_at, updated_at)
     VALUES ($1,$2,$3,1,'failed',$4,$5::jsonb,$6::timestamptz,$6::timestamptz,$6::timestamptz,$6::timestamptz)`,
    [randomUUID(), SPACE, run, SUBSCRIPTION_QUOTA_EXHAUSTED, input.legacyAttempt ? null : JSON.stringify({
      error_code: SUBSCRIPTION_QUOTA_EXHAUSTED, error_text: input.errorMessage,
      runtime_failure: { category: "quota", message: input.errorMessage, occurred_at: input.refusedAt,
        resets_at: input.resetsAt ?? null },
    }), input.refusedAt]);
  return { session, run };
}

/** The login's last reading: a week that is not exhausted, resetting in four days. */
async function cacheReading(input: { sessionPct: number; weekPct: number; sessionResets: string; weekResets: string; checkedAt: string }): Promise<void> {
  await db.pool.query(
    `INSERT INTO host_runtime_usage (host_id, runtime_key, installation, quota_json, checked_at)
     VALUES ($1,'claude_code','managed:1.0.0',$2::jsonb,$3)`,
    [HOST, JSON.stringify({
      available: true, session_pct: input.sessionPct, session_resets: input.sessionResets,
      week_pct: input.weekPct, week_resets: input.weekResets, error: null,
    }), input.checkedAt]);
}

/** Park the Run as its own refusal would park it, at the moment of that refusal. */
async function park(runId: string, now: Date): Promise<WaitingForQuota> {
  const repository = new PgRunRepository(db.pool);
  await db.pool.query(`UPDATE runs SET status = 'queued', ended_at = NULL,
    contract_snapshot_json = $2::jsonb WHERE id = $1`,
    [runId, JSON.stringify({ source: { kind: "task", id: TASK }, max_attempts: 2 })]);
  const marker = await prepareQuotaRecovery(db.pool, (await repository.getRun(SPACE, runId)) as RunRecord, 2, now);
  expect(marker).not.toBeNull();
  await holdInterruptedRun(db.pool, SPACE, runId, marker!);
  return marker!;
}

/**
 * The production path: the Supervisor refuses, requeues the Run — whose own
 * error now says only that a retry was scheduled — and parks it for recovery.
 */
async function superviseRefusal(runId: string): Promise<WaitingForQuota> {
  await db.pool.query(`UPDATE runs SET contract_snapshot_json = $2::jsonb WHERE id = $1`,
    [runId, JSON.stringify({ source: { kind: "task", id: TASK }, max_attempts: 2 })]);
  const run = (await new PgRunRepository(db.pool).getRun(SPACE, runId)) as RunRecord;
  expect(await new PgRunSupervisor(db.pool).supervise({
    run, attempt_number: 1,
    evaluation: { outcome_status: "failed", failure_reason_code: SUBSCRIPTION_QUOTA_EXHAUSTED },
  })).toMatchObject({ decision: "retry_same_route" });
  return await markerOf(runId);
}

async function markerOf(runId: string): Promise<WaitingForQuota> {
  return (await db.pool.query(`SELECT output_json->'waiting_for_quota' AS marker FROM runs WHERE id = $1`, [runId]))
    .rows[0]!.marker;
}

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const inHours = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();
const inDays = (days: number) => inHours(days * 24);

/** A later reading of the login, as a probe or a finished Run records it. */
async function updateReading(quota: Record<string, unknown>, checkedAt: Date): Promise<void> {
  await db.pool.query(`UPDATE host_runtime_usage SET quota_json = quota_json || $2::jsonb, checked_at = $3 WHERE host_id = $1`,
    [HOST, JSON.stringify(quota), checkedAt.toISOString()]);
}

/** Make a Run another turn of the given conversation. */
async function joinConversation(runId: string, session: string): Promise<void> {
  await db.pool.query(`UPDATE runs SET session_id = $2, model_override_json = COALESCE(model_override_json, '{}'::jsonb)
    || '{"chat_turn":{"schema_version":"chat_turn.v1"}}'::jsonb WHERE id = $1`, [runId, session]);
}

/** The turn is over; a cancelled one needs no reply to publish first. */
async function finish(runId: string): Promise<void> {
  await db.pool.query(`UPDATE jobs SET status = 'completed' WHERE payload_json->>'run_id' = $1`, [runId]);
  await db.pool.query(`UPDATE runs SET status = 'cancelled', ended_at = now() WHERE id = $1`, [runId]);
}

async function jobsOf(runId: string): Promise<unknown[]> {
  return (await db.pool.query(`SELECT id FROM jobs WHERE job_type = 'agent_run' AND payload_json->>'run_id' = $1`, [runId])).rows;
}

describe("a refused subscription window", () => {
  it("releases both conversations on one login when the refused window resets, and never waits out an unexhausted week", async ctx => {
    if (!db.available) return ctx.skip();
    const reset = Math.floor((Date.now() + 3600_000) / 1000);
    const weekReset = new Date(Date.now() + 4 * 86400_000).toISOString();
    await cacheReading({
      sessionPct: 40, weekPct: 60, sessionResets: new Date(reset * 1000).toISOString(), weekResets: weekReset,
      checkedAt: new Date(Date.now() - 6000_000).toISOString(),
    });
    // Two conversations spend one login and are refused before the same reset.
    const firstAt = new Date(Date.now() - 3000_000);
    const secondAt = new Date(Date.now() - 1000_000);
    const first = await refusedConversation({ refusedAt: firstAt.toISOString(), errorMessage: `Claude AI usage limit reached|${reset}` });
    const second = await refusedConversation({ refusedAt: secondAt.toISOString(), errorMessage: `Claude AI usage limit reached|${reset}` });
    // Each conversation was parked at the moment of its own refusal.
    const heldFirst = await park(first.run, firstAt);
    const heldSecond = await park(second.run, secondAt);
    expect(heldFirst.resets_at).toBe(new Date(reset * 1000).toISOString());
    expect(heldSecond.resets_at).toBe(new Date(reset * 1000).toISOString());

    // The short window has reset: both conversations run again in one pass,
    // neither behind the other. The week at 60 % is not exhausted and must
    // not hold them for four days.
    const now = new Date(reset * 1000 + 1000);
    expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now })).toBe(2);
    for (const { run } of [first, second]) {
      expect(await jobsOf(run)).toHaveLength(1);
      expect(await markerOf(run)).toBeNull();
    }
  });

  it("does not inherit an unexhausted window's reset when the refusal names none", async ctx => {
    if (!db.available) return ctx.skip();
    const weekReset = new Date(Date.now() + 4 * 86400_000).toISOString();
    await cacheReading({
      sessionPct: 40, weekPct: 60, sessionResets: weekReset, weekResets: weekReset,
      checkedAt: new Date(Date.now() - 600_000).toISOString(),
    });
    const conversation = await refusedConversation({
      refusedAt: new Date(Date.now() - 60_000).toISOString(),
      errorMessage: "You've hit your session limit",
    });
    const held = await park(conversation.run, new Date());
    // The refusal named no reset, and the reading's week is not exhausted:
    // the wait is for fresh information, not for a day-old number.
    expect(held.resets_at).toBeNull();
    expect(held.recovery?.next_check_at).not.toBe(weekReset);
    // Four days later the account has still not been read as usable: an
    // expired low reading must not start the Run.
    expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now: new Date(Date.now() + 4 * 86400_000) })).toBe(0);
    expect(await jobsOf(conversation.run)).toHaveLength(0);
  });

  it("re-judges a stored wait when a newer reading arrives, even when its check time is far out", async ctx => {
    if (!db.available) return ctx.skip();
    const reset = Math.floor((Date.now() + 3600_000) / 1000);
    await cacheReading({
      sessionPct: 40, weekPct: 60, sessionResets: new Date(reset * 1000).toISOString(),
      weekResets: new Date(Date.now() + 4 * 86400_000).toISOString(),
      checkedAt: new Date(Date.now() - 600_000).toISOString(),
    });
    const conversation = await refusedConversation({
      refusedAt: new Date(Date.now() - 3000_000).toISOString(),
      errorMessage: `Claude AI usage limit reached|${reset}`,
    });
    const held = await park(conversation.run, new Date());
    // A wait stored with a check time far beyond what its evidence supports.
    const far = new Date(Date.now() + 4 * 86400_000).toISOString();
    await db.pool.query(`UPDATE runs SET output_json = jsonb_set(output_json, '{waiting_for_quota,recovery,next_check_at}', $2::jsonb)
      WHERE id = $1`, [conversation.run, JSON.stringify(far)]);
    expect((await markerOf(conversation.run)).recovery?.next_check_at).toBe(far);

    // No newer reading: the wait keeps its own check time and is not probed.
    expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null) })).toBe(0);
    expect(await jobsOf(conversation.run)).toHaveLength(0);

    // A usable reading arrives: the wait is judged again. The reset the
    // refusal named still holds the account, so the Run waits for it — but
    // the far-flung check time is gone.
    await db.pool.query(`UPDATE host_runtime_usage SET quota_json = jsonb_set(quota_json, '{session_pct}', '0'::jsonb),
      checked_at = $2 WHERE host_id = $1`, [HOST, new Date().toISOString()]);
    expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now: new Date() })).toBe(0);
    expect(await jobsOf(conversation.run)).toHaveLength(0);
    const rejudged = await markerOf(conversation.run);
    expect(rejudged.recovery?.next_check_at).not.toBe(far);
    expect(rejudged.resets_at).toBe(held.resets_at);
    // At the reset the refusal named, the Run resumes.
    const atReset = new Date(Date.parse(held.resets_at!) + 1000);
    expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now: atReset })).toBe(1);
    expect(await jobsOf(conversation.run)).toHaveLength(1);
    expect(held.recovery?.auto_continue).toBe(true);
  });

  it("recovers both conversations at the refusal's own reset after the Supervisor requeued them", async ctx => {
    if (!db.available) return ctx.skip();
    const reset = Math.floor((Date.now() + 3600_000) / 1000);
    const resetIso = new Date(reset * 1000).toISOString();
    const weekReset = new Date(Date.now() + 4 * 86400_000).toISOString();
    // The account cannot be read again (the refresh is unavailable): the
    // cached reading is a week at 60 % that resets in four days.
    await cacheReading({
      sessionPct: 40, weekPct: 60, sessionResets: resetIso, weekResets: weekReset,
      checkedAt: new Date(Date.now() - 600_000).toISOString(),
    });
    const message = `Claude AI usage limit reached|${reset}`;
    const first = await refusedConversation({ refusedAt: new Date(Date.now() - 3000_000).toISOString(), errorMessage: message, resetsAt: resetIso });
    const second = await refusedConversation({ refusedAt: new Date(Date.now() - 1000_000).toISOString(), errorMessage: message, resetsAt: resetIso });
    const heldFirst = await superviseRefusal(first.run);
    const heldSecond = await superviseRefusal(second.run);
    // The requeued Run holds no refusal of its own any more.
    expect((await db.pool.query(`SELECT error_json FROM runs WHERE id = $1`, [first.run])).rows[0]!.error_json)
      .toMatchObject({ error_code: "supervisor_retry_scheduled" });
    // The attempt that was refused still does.
    expect((await db.pool.query(`SELECT error_json FROM run_attempts WHERE run_id = $1 AND attempt_number = 1`, [first.run])).rows[0]!.error_json)
      .toMatchObject({ runtime_failure: { category: "quota", resets_at: resetIso } });
    // Both conversations wait for the reset the refusal named, and keep it
    // apart from the window's own reset.
    expect(heldFirst.resets_at).toBe(resetIso);
    expect(heldSecond.resets_at).toBe(resetIso);
    expect(heldFirst.recovery?.refusal_resets_at).toBe(resetIso);

    // At that reset both conversations run again — not five hours later, and
    // not four days later either.
    const now = new Date(reset * 1000 + 1000);
    expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now })).toBe(2);
    expect(await jobsOf(first.run)).toHaveLength(1);
    expect(await jobsOf(second.run)).toHaveLength(1);
  });

  it("keeps a refused account waiting for the reset it named, whatever another window says later", async ctx => {
    if (!db.available) return ctx.skip();
    const reset = Math.floor((Date.now() + 3600_000) / 1000);
    const resetIso = new Date(reset * 1000).toISOString();
    const weekReset = new Date(Date.now() + 4 * 86400_000).toISOString();
    await cacheReading({
      sessionPct: 40, weekPct: 60, sessionResets: resetIso, weekResets: weekReset,
      checkedAt: new Date(Date.now() - 600_000).toISOString(),
    });
    const conversation = await refusedConversation({
      refusedAt: new Date(Date.now() - 60_000).toISOString(),
      errorMessage: `Claude AI usage limit reached|${reset}`, resetsAt: resetIso,
    });
    const held = await superviseRefusal(conversation.run);
    expect(held.recovery?.refusal_resets_at).toBe(resetIso);
    // The account is read again and the week reads 60 %: the window that was
    // refused is still refused, and the Run waits for the time the CLI named.
    await db.pool.query(`UPDATE host_runtime_usage SET checked_at = $2 WHERE host_id = $1`, [HOST, new Date().toISOString()]);
    const before = new Date(reset * 1000 - 1000);
    expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now: before })).toBe(0);
    expect(await jobsOf(conversation.run)).toHaveLength(0);
    // The blocked re-judgement did not write the week's four-day reset back:
    // that window is not exhausted, and it does not hold this Run.
    expect((await markerOf(conversation.run)).resets_at).toBe(resetIso);
    // At the named reset the Run resumes.
    const now = new Date(reset * 1000 + 1000);
    expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now })).toBe(1);
    expect(await jobsOf(conversation.run)).toHaveLength(1);
  });

  it("does not re-judge and rewrite a wait every minute while the account has not been read again", async ctx => {
    if (!db.available) return ctx.skip();
    const reset = Math.floor((Date.now() + 3600_000) / 1000);
    await cacheReading({
      sessionPct: 40, weekPct: 60, sessionResets: new Date(reset * 1000).toISOString(),
      weekResets: new Date(Date.now() + 4 * 86400_000).toISOString(),
      checkedAt: new Date(Date.now() - 600_000).toISOString(),
    });
    const conversation = await refusedConversation({
      refusedAt: new Date(Date.now() - 60_000).toISOString(),
      errorMessage: `Claude AI usage limit reached|${reset}`,
    });
    const held = await superviseRefusal(conversation.run);
    expect(held.recovery?.refusal_resets_at).toBe(new Date(reset * 1000).toISOString());
    // The account is read again: the wait is judged against that reading and
    // its far-flung check time is corrected.
    await db.pool.query(`UPDATE host_runtime_usage SET checked_at = $2 WHERE host_id = $1`, [HOST, new Date().toISOString()]);
    expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now: new Date() })).toBe(0);
    const judged = await markerOf(conversation.run);
    expect(judged.recovery?.evaluated_at).toBeTruthy();
    // The same reading is not judged again on the next pass: the marker is
    // left exactly as it was.
    const next = new Date(Date.parse(judged.recovery!.next_check_at) - 1000);
    expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now: next })).toBe(0);
    expect(await markerOf(conversation.run)).toMatchObject({ recovery: { evaluated_at: judged.recovery?.evaluated_at, next_check_at: judged.recovery?.next_check_at } });
    expect(await jobsOf(conversation.run)).toHaveLength(0);
  });

  it("keeps both legacy refusals' own reset through the requeue and the release", async ctx => {
    if (!db.available) return ctx.skip();
    const reset = Math.floor((Date.now() + 3600_000) / 1000), resetIso = new Date(reset * 1000).toISOString();
    await cacheReading({ sessionPct: 40, weekPct: 60, sessionResets: resetIso, weekResets: inDays(4), checkedAt: ago(600) });
    const refuse = (seconds: number) => refusedConversation({
      refusedAt: ago(seconds), errorMessage: `Claude AI usage limit reached|${reset}`, legacyAttempt: true });
    const first = await refuse(300), second = await refuse(60);
    for (const { run } of [first, second]) {
      const held = await superviseRefusal(run);
      expect(held).toMatchObject({ window: "session", resets_at: resetIso, recovery: { refusal_resets_at: resetIso, next_check_at: resetIso } });
      expect((await db.pool.query(`SELECT error_json FROM run_attempts WHERE run_id = $1 AND attempt_number = 1`, [run])).rows[0]!.error_json)
        .toMatchObject({ runtime_failure: { message: `Claude AI usage limit reached|${reset}` } });
    }
    // The Host cannot be asked: the live source falls back to the record.
    const source = liveQuotaSource(db.pool, { probeDeadlineMs: 50 });
    expect(await releaseHeldRuns(db.pool, { source, now: new Date(reset * 1000 - 1000) })).toBe(0);
    const now = new Date(reset * 1000 + 1000);
    expect(await releaseHeldRuns(db.pool, { source, now })).toBe(2);
    expect(await jobsOf(first.run)).toHaveLength(1);
    expect(await jobsOf(second.run)).toHaveLength(1);
  });

  it("dates an attempt the Supervisor backfills by when the Run ended", async ctx => {
    if (!db.available) return ctx.skip();
    const endedAt = ago(60);
    const { run } = await refusedConversation({ refusedAt: endedAt, errorMessage: "You've hit your session limit" });
    await db.pool.query(`DELETE FROM run_attempts WHERE run_id = $1`, [run]);
    await db.pool.query(`UPDATE runs SET started_at = $2 WHERE id = $1`, [run, ago(7200)]);
    await superviseRefusal(run);
    const attempt = (await db.pool.query(`SELECT started_at, ended_at, error_code FROM run_attempts WHERE run_id = $1 AND attempt_number = 1`, [run])).rows[0]!;
    expect(attempt.ended_at.toISOString()).toBe(endedAt);
    expect(attempt.started_at.getTime()).toBeLessThan(attempt.ended_at.getTime());
    expect(attempt.error_code).toBe(SUBSCRIPTION_QUOTA_EXHAUSTED);
  });

  describe("queued behind its own conversation's turn", () => {
    /** Two turns of one conversation past their reset: the first runs, the second is queued behind it. */
    async function queued() {
      const reset = Math.floor((Date.now() + 3600_000) / 1000), resetIso = new Date(reset * 1000).toISOString();
      await cacheReading({ sessionPct: 40, weekPct: 60, sessionResets: resetIso, weekResets: inDays(4), checkedAt: ago(600) });
      const refuse = (seconds: number) => refusedConversation({ refusedAt: ago(seconds), errorMessage: `Claude AI usage limit reached|${reset}` });
      const first = await refuse(300), second = await refuse(60);
      await superviseRefusal(first.run);
      await superviseRefusal(second.run);
      await joinConversation(first.run, second.session);
      const now = new Date(reset * 1000 + 1000);
      expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now })).toBe(1);
      // Looked at again shortly, not at a check time the exhausted window left behind.
      expect((await markerOf(second.run)).recovery).toMatchObject({ turn_busy: true, next_check_at: new Date(now.getTime() + 60_000).toISOString() });
      return { first: first.run, second: second.run, now, next: new Date(now.getTime() + 60_000) };
    }
    /** The record decides here: a queued wait never asks the Host. */
    const noHost = { read: vi.fn(async () => { throw new Error("A queued wait must not read through the Host"); }) };

    it("holds when the account filled up meanwhile, and resumes at that window's reset", async ctx => {
      if (!db.available) return ctx.skip();
      const { first, second, now, next } = await queued();
      const weekReset = inDays(4);
      await updateReading({ week_pct: 100 }, now);
      await finish(first);
      expect(await releaseHeldRuns(db.pool, { source: noHost, now: next })).toBe(0);
      expect(await jobsOf(second)).toHaveLength(0);
      expect(await markerOf(second)).toMatchObject({ window: "week", recovery: { turn_busy: false } });
      expect(Math.abs(Date.parse((await markerOf(second)).resets_at!) - Date.parse(weekReset))).toBeLessThan(60_000);
      expect(noHost.read).not.toHaveBeenCalled();
      const atReset = new Date(Date.parse((await markerOf(second)).resets_at!) + 1000);
      expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now: atReset })).toBe(1);
    });

    it("holds at a reserve line drawn meanwhile", async ctx => {
      if (!db.available) return ctx.skip();
      const { first, second, next } = await queued();
      await db.pool.query(`INSERT INTO settings (id, scope_type, scope_id, settings_key, settings_json, created_at, updated_at)
        VALUES ($1,'space',$2,'subscription_quota','{"warn_pct":50,"reserve_pct":55}',now(),now())`, [randomUUID(), SPACE]);
      await finish(first);
      expect(await releaseHeldRuns(db.pool, { source: noHost, now: next })).toBe(0);
      expect((await markerOf(second)).recovery?.turn_busy).toBe(false);
    });

    it("holds when the Run ahead was refused, until the reset that refusal named", async ctx => {
      if (!db.available) return ctx.skip();
      const { first, second, now, next } = await queued();
      const later = new Date(now.getTime() + 2 * 3600_000).toISOString();
      await db.pool.query(`UPDATE jobs SET status = 'completed' WHERE payload_json->>'run_id' = $1`, [first]);
      await db.pool.query(`UPDATE runs SET output_json = '{}'::jsonb, status = 'failed' WHERE id = $1`, [first]);
      await db.pool.query(`UPDATE run_attempts SET status = 'failed', ended_at = $2, error_code = $3, error_json = $4::jsonb
        WHERE run_id = $1 AND attempt_number = 2`, [first, now.toISOString(), SUBSCRIPTION_QUOTA_EXHAUSTED,
        JSON.stringify({ runtime_failure: { category: "quota", message: "limit", resets_at: later } })]);
      expect(await releaseHeldRuns(db.pool, { source: noHost, now: next })).toBe(0);
      expect(await markerOf(second)).toMatchObject({ resets_at: later, recovery: { turn_busy: false, refusal_resets_at: later, next_check_at: later } });
      expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now: new Date(Date.parse(later) + 1000) })).toBe(1);
    });

    it("lets a switched model past the refused reset, but not past a full account", async ctx => {
      if (!db.available) return ctx.skip();
      const { first, second, now, next } = await queued();
      // The refusal's own reset is still ahead: it is the model that was switched away from.
      await db.pool.query(`UPDATE runs SET output_json = jsonb_set(output_json, '{waiting_for_quota,recovery}',
        output_json->'waiting_for_quota'->'recovery' || $2::jsonb) WHERE id = $1`,
      [second, JSON.stringify({ switched_model: "sonnet", refusal_resets_at: new Date(now.getTime() + 3600_000).toISOString() })]);
      await finish(first);
      await updateReading({ week_pct: 100 }, now);
      expect(await releaseHeldRuns(db.pool, { source: noHost, now: next })).toBe(0);
      expect((await markerOf(second)).recovery?.turn_busy).toBe(false);
      await updateReading({ week_pct: 60 }, next);
      expect(await releaseHeldRuns(db.pool, { source: noHost, now: new Date(next.getTime() + 60_000) })).toBe(1);
    });
  });

  describe("a wait whose refusal named no reset", () => {
    /** Parked with a check time days out, the way an older version stored it. */
    async function strandedWait() {
      await cacheReading({ sessionPct: 40, weekPct: 60, sessionResets: inHours(2), weekResets: inDays(4), checkedAt: ago(600) });
      const { run } = await refusedConversation({ refusedAt: ago(300), errorMessage: "You've hit your session limit" });
      await superviseRefusal(run);
      await db.pool.query(`UPDATE runs SET output_json = jsonb_set(jsonb_set(output_json, '{waiting_for_quota,resets_at}', $2::jsonb),
        '{waiting_for_quota,recovery,next_check_at}', $2::jsonb) WHERE id = $1`, [run, JSON.stringify(inDays(4))]);
      return run;
    }
    const soon = () => new Date(Date.now() + 5000);

    it("wakes on a newer usable reading without asking the Host, and keeps that wake while its conversation is mid-turn", async ctx => {
      if (!db.available) return ctx.skip();
      const run = await strandedWait();
      const other = await refusedConversation({ refusedAt: ago(400), errorMessage: "limit" });
      await joinConversation(other.run, (await db.pool.query(`SELECT session_id FROM runs WHERE id = $1`, [run])).rows[0]!.session_id);
      await db.pool.query(`UPDATE runs SET status = 'running' WHERE id = $1`, [other.run]);
      const source = { read: vi.fn(async () => { throw new Error("not due"); }) };
      expect(await releaseHeldRuns(db.pool, { source, now: soon() })).toBe(0);
      expect((await markerOf(run)).recovery?.evaluated_at).toBeUndefined();
      await updateReading({ session_pct: 5 }, soon());
      expect(await releaseHeldRuns(db.pool, { source, now: soon() })).toBe(0);
      expect((await markerOf(run)).recovery?.turn_busy).toBe(true);
      await finish(other.run);
      // Nothing new was read: the free turn alone resumes it.
      expect(await releaseHeldRuns(db.pool, { source, now: soon() })).toBe(1);
      expect(source.read).not.toHaveBeenCalled();
    });

    it("is not released by another window's newer clock, only once the whole account was measured", async ctx => {
      if (!db.available) return ctx.skip();
      const run = await strandedWait();
      // A finished Run measured the week and moved the row's clock.
      await updateReading({ window_checked_at: { five_hour: ago(600), session: ago(600), seven_day: soon().toISOString(), week: soon().toISOString() } }, soon());
      expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now: soon() })).toBe(0);
      expect(await jobsOf(run)).toHaveLength(0);
      const all = new Date(Date.now() + 10_000);
      await updateReading({ window_checked_at: { session: all.toISOString(), week: all.toISOString() } }, all);
      expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now: all })).toBe(1);
    });

    it("replaces a stored far reset with the full window's earlier one", async ctx => {
      if (!db.available) return ctx.skip();
      const run = await strandedWait();
      const reset = inHours(1);
      await updateReading({ session_pct: 100, session_resets: reset }, soon());
      expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now: soon() })).toBe(0);
      expect(await markerOf(run)).toMatchObject({ window: "session", resets_at: reset, recovery: { next_check_at: reset } });
      expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now: new Date(Date.parse(reset) + 1000) })).toBe(1);
    });
  });

  it("marks a wait counted from another unnamed refusal as an estimate", async ctx => {
    if (!db.available) return ctx.skip();
    const first = await refusedConversation({ refusedAt: ago(300), errorMessage: "You've hit your session limit" });
    const held = await superviseRefusal(first.run);
    expect(held.resets_at).toBeNull();
    const at = new Date(Date.parse(held.recovery!.next_check_at) - 1000).toISOString();
    await refusedConversation({ refusedAt: at, errorMessage: "You've hit your session limit" });
    expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now: new Date(Date.parse(held.recovery!.next_check_at) + 1000) })).toBe(0);
    expect(await markerOf(first.run)).toMatchObject({
      resets_at: new Date(Date.parse(at) + 5 * 3600_000).toISOString(), recovery: { resets_estimated: true } });
  });
});
