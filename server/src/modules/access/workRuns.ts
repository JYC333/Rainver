import type { ReadProjectGmailSubject } from "./workSubjects.js";
import { workConfigVersion } from './workRunRead.js';
/**
 * Runs of recurring work and what they proved (ADR 0040 stage 2, "first verification and history";
 * `db/schema/workRuns.ts`). Each kind's own domain calls `recordWorkRunStarted` where one run of an item really starts
 * and `recordWorkRunFinished` where it really ends, with the item's configuration version the run used, what actually
 * triggered it (`scheduled`, `manual`, `push`, `catch_up`, `event`) and the outcome that run itself recorded:
 *
 * - `wrote`: it wrote results (facts, items, artifacts it produced);
 * - `no_match`: it checked what it was given and found nothing to write — only when the run says so, never because
 *   nothing was recorded;
 * - `failed`: with its fixed code;
 * - `unverified`: it ended with no evidence either way.
 *
 * Nothing here is inferred from a policy decision, a proposal, or a run of an older version. Verification is read only
 * from runs of the item's current version (`workVerificationFrom`); a manual check proves only that check (its trigger
 * is shown), never the schedule or push.
 *
 * A failed run opens (or keeps) the item's failure state, timed from the first failure since its last success
 * (`work_failure_states`), and routes the fault (`routeWorkFailure`); a success clears it. Every write is idempotent per
 * `run_key`, and inside a caller's transaction runs under a savepoint so a recording fault never undoes the run's own
 * work. Whether a transaction is open is read from the connection, never declared by the caller or found out by sending a
 * savepoint that fails.
 */
import { randomUUID } from "node:crypto";
import type { MonitoringCategory, WorkRunTrigger } from "@rainver/protocol";
import { queryableState } from "../../db/transactionState.js";
import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";

export type WorkRunOutcome = "wrote" | "no_match" | "failed" | "unverified";

export interface WorkRunStart {
  spaceId: string; category: MonitoringCategory; itemId: string; configVersion: string; trigger: WorkRunTrigger; runKey: string; runId?: string | null;
}

export interface WorkRunFinish extends WorkRunStart { outcome: WorkRunOutcome; failureCode?: string | null }

/** The version of a finished run whose start was not recorded: never the current version. */
export const WORK_RUN_START_UNRECORDED = "start_unrecorded";

/** A persistent failure: open this long since the first failure after the item's last success. */
export const WORK_FAILURE_PERSISTENT_MS = 24 * 3_600_000;

/**
 * Runs one recording step whose fault never reaches the caller. Inside the caller's open transaction it runs behind a
 * savepoint, so a database error undoes only the step. On a pool or an idle client there is nothing to protect and no
 * savepoint may be sent: the step's own statements stand by themselves. In a transaction that already failed nothing can
 * be recorded. `queryableState` tells these apart without sending SQL.
 */
async function guarded<T>(db: Queryable, name: string, work: () => Promise<T>, fallback: T): Promise<T> {
  const state = queryableState(db);
  if (state === "aborted") return fallback;
  if (state !== "transaction") {
    try { return await work(); } catch { return fallback; }
  }
  // The caller's own failed statement can reach it just before the connection reports the transaction failed.
  try { await db.query(`SAVEPOINT ${name}`); } catch { return fallback; }
  try {
    const out = await work();
    await db.query(`RELEASE SAVEPOINT ${name}`);
    return out;
  } catch {
    await db.query(`ROLLBACK TO SAVEPOINT ${name}`);
    return fallback;
  }
}

/** A domain's recording hook, as one guarded step in the caller's transaction: whatever it reads or writes never fails its caller. */
export async function recordSafely(db: Queryable, work: () => Promise<void>): Promise<void> {
  await guarded(db, "work_run_hook", work, undefined);
}

/** One run started (idempotent per run key). */
export async function recordWorkRunStarted(db: Queryable, run: WorkRunStart): Promise<void> {
  await guarded(db, "work_run_started", async () => {
    await db.query(
      `INSERT INTO work_run_records (id,space_id,category,item_id,config_version,trigger_source,stage,run_key,run_id,started_at)
       VALUES ($1,$2,$3,$4,$5,$6,'started',$7,$8,clock_timestamp())
       ON CONFLICT (space_id,category,item_id,run_key) DO NOTHING`,
      [randomUUID(), run.spaceId, run.category, run.itemId, run.configVersion.slice(0, 128), run.trigger, run.runKey.slice(0, 200), run.runId ?? null]);
  }, undefined);
}

/**
 * One run finished (idempotent per run key: a second finish changes nothing). A run that was never recorded as started
 * is recorded whole. Then the item's failure state: opened or kept by a failure, cleared by `wrote` or `no_match`.
 */
export async function recordWorkRunFinished(db: Queryable, run: WorkRunFinish, readProjectGmailSubject?: ReadProjectGmailSubject): Promise<{ recorded: boolean }> {
  const failureCode = run.outcome === "failed" ? (run.failureCode || "work_run_failed").slice(0, 128) : null;
  const recorded = await guarded(db, "work_run_finished", async () => {
    const updated = await db.query<{ started_at: Date }>(
      `UPDATE work_run_records SET stage='finished',outcome=$5,failure_code=$6,finished_at=clock_timestamp(),run_id=COALESCE(run_id,$7)
        WHERE space_id=$1 AND category=$2 AND item_id=$3 AND run_key=$4 AND stage='started' RETURNING started_at`,
      [run.spaceId, run.category, run.itemId, run.runKey.slice(0, 200), run.outcome, failureCode, run.runId ?? null]);
    if (updated.rows[0]) return { startedAt: updated.rows[0].started_at as Date | null };
    const inserted = await db.query<{ started_at: Date }>(
      `INSERT INTO work_run_records (id,space_id,category,item_id,config_version,trigger_source,stage,outcome,failure_code,run_key,run_id,started_at,finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,'finished',$7,$8,$9,$10,clock_timestamp(),clock_timestamp())
       ON CONFLICT (space_id,category,item_id,run_key) DO NOTHING RETURNING started_at`,
      [randomUUID(), run.spaceId, run.category, run.itemId, run.configVersion.slice(0, 128), run.trigger, run.outcome, failureCode, run.runKey.slice(0, 200), run.runId ?? null]);
    // Recorded whole now: when it really started is unknown, so it clears no failure (below).
    return inserted.rows[0] ? { startedAt: null as Date | null } : null;
  }, null as { startedAt: Date | null } | null);
  if (!recorded) return { recorded: false };
  if (run.outcome === "failed") await recordWorkFailure(db, { spaceId: run.spaceId, category: run.category, itemId: run.itemId, code: failureCode!, sourceRunId: run.runId ?? null }, readProjectGmailSubject);
  // A success clears only a failure it postdates: a run that started before the latest failure (a stale round finishing
  // late) says nothing about it, and one whose start was never recorded proves nothing about any failure (its finish time
  // would let a late success clear a newer failure).
  else if (run.outcome !== "unverified" && recorded.startedAt) await clearWorkFailure(db, run.spaceId, run.category, run.itemId, { startedAt: recorded.startedAt });
  return { recorded: true };
}

/**
 * An item's fault outside a run (a wait on its resource or credential, a refused fire): opens or keeps its failure state,
 * timed from the first failure since its last success, and routes it. Persistent once open `WORK_FAILURE_PERSISTENT_MS`:
 * then the Project's lead hears of it once (`escalated_at`), whatever alerts anyone closed meanwhile.
 */
export async function recordWorkFailure(db: Queryable, input: { spaceId: string; category: MonitoringCategory; itemId: string; code: string; sourceRunId?: string | null }, readProjectGmailSubject?: ReadProjectGmailSubject): Promise<void> {
  const code = input.code.slice(0, 128);
  // One transaction per item change, serialized by the item's lock (`lockWorkFailureItem`) also when no row exists yet (a
  // first failure has nothing to lock), so two failures, or a failure and a clearing success, apply one after the other
  // with their alert archive and routing. A new code is a new failure: timed from itself, not yet escalated, and the
  // alerts of the code it replaces are archived.
  await inItemTransaction(db, async (tx) => {
    const state = await guarded(tx, "work_failure_state", async () => {
      await lockWorkFailureItem(tx, input.spaceId, input.category, input.itemId);
      const previous = (await tx.query<{ code: string }>(`SELECT code FROM work_failure_states WHERE space_id=$1 AND category=$2 AND item_id=$3`,
        [input.spaceId, input.category, input.itemId])).rows[0]?.code ?? null;
      const row = (await tx.query<{ first_failed_at: Date; escalated_at: Date | null }>(
        `INSERT INTO work_failure_states (space_id,category,item_id,code,first_failed_at,last_failed_at)
         VALUES ($1,$2,$3,$4,clock_timestamp(),clock_timestamp())
         ON CONFLICT (space_id,category,item_id) DO UPDATE SET code=EXCLUDED.code,last_failed_at=EXCLUDED.last_failed_at,
           first_failed_at=CASE WHEN work_failure_states.code=EXCLUDED.code THEN work_failure_states.first_failed_at ELSE EXCLUDED.first_failed_at END,
           escalated_at=CASE WHEN work_failure_states.code=EXCLUDED.code THEN work_failure_states.escalated_at ELSE NULL END
         RETURNING first_failed_at,escalated_at`, [input.spaceId, input.category, input.itemId, code])).rows[0];
      return row ? { ...row, previous } : null;
    }, null);
    if (state?.previous && state.previous !== code) await archiveWorkFailureAlerts(tx, { spaceId: input.spaceId, category: input.category, itemId: input.itemId, exceptCode: code });
    const persistent = !!state && Date.now() - new Date(state.first_failed_at).getTime() >= WORK_FAILURE_PERSISTENT_MS;
    // The escalation is claimed before it is sent, so two failures at once escalate once.
    const escalate = persistent && !state?.escalated_at && await claimEscalation(tx, input.spaceId, input.category, input.itemId);
    const { routeWorkFailure } = await import("./workFailureRouting.js");
    await routeWorkFailure(tx, { category: input.category, spaceId: input.spaceId, id: input.itemId, code, persistent: escalate, sourceRunId: input.sourceRunId ?? null }, readProjectGmailSubject);
  });
}

/** The item's failure lock: held to the end of the transaction, taken by every failure and every clearing of the item. */
async function lockWorkFailureItem(db: Queryable, spaceId: string, category: string, itemId: string): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [`work_failure:${spaceId}:${category}:${itemId}`]);
}

/**
 * Runs `work` in one transaction: the caller's when it has one, or one opened here on a pool or an idle client — never
 * autocommit statements, so the item's lock covers the state change, its alert archive and its routing together. A
 * recording fault is swallowed (it never fails the caller's run).
 */
async function inItemTransaction(db: Queryable, work: (tx: Queryable) => Promise<void>): Promise<void> {
  const state = queryableState(db);
  if (state === "aborted") return;
  // Joined under a savepoint: never a COMMIT, nor a failure, of the caller's work.
  if (state === "transaction") return guarded(db, "work_failure_item", () => work(db), undefined);
  try {
    if (state === "pool") { await withQueryableTransaction(db, work); return; }
    await db.query("BEGIN");
    try {
      await work(db);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } catch { /* recorded best effort: a fault here never fails the run */ }
}

async function claimEscalation(db: Queryable, spaceId: string, category: string, itemId: string): Promise<boolean> {
  return guarded(db, "work_failure_escalated", async () => (await db.query(
    `UPDATE work_failure_states SET escalated_at=clock_timestamp() WHERE space_id=$1 AND category=$2 AND item_id=$3 AND escalated_at IS NULL RETURNING 1`,
    [spaceId, category, itemId])).rows.length > 0, false);
}

/**
 * The existing scheduler's backstop (`scheduler/backgroundServices.ts`): a failure open a day reaches its Project's lead
 * even when nothing tried again (a rule waiting on its resource, a paused schedule) — once. Each due item is escalated in
 * one transaction under the item's own lock (`lockWorkFailureItem`, the order every failure and clearing takes: the lock,
 * then the row), re-reading its state there: a success that cleared it, or a newer code, wins and nothing stale is sent;
 * the claim and its routing commit together. An item another transaction holds is left to the next sweep (never waited
 * on), so two sweeps at once escalate it once and none deadlocks.
 */
export async function escalatePersistentWorkFailures(db: Queryable, limit = 50, readProjectGmailSubject?: ReadProjectGmailSubject): Promise<number> {
  const due = (await db.query<{ space_id: string; category: MonitoringCategory; item_id: string }>(
    `SELECT space_id,category,item_id FROM work_failure_states
      WHERE escalated_at IS NULL AND first_failed_at<=clock_timestamp()-$1*interval '1 millisecond'
      ORDER BY first_failed_at LIMIT $2`, [WORK_FAILURE_PERSISTENT_MS, limit])).rows;
  const { routeWorkFailure } = await import("./workFailureRouting.js");
  let escalated = 0;
  for (const item of due) {
    await inItemTransaction(db, async (tx) => {
      const locked = (await tx.query<{ ok: boolean }>(`SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS ok`,
        [`work_failure:${item.space_id}:${item.category}:${item.item_id}`])).rows[0]?.ok;
      if (!locked) return;
      const claimed = (await tx.query<{ code: string }>(
        `UPDATE work_failure_states SET escalated_at=clock_timestamp()
          WHERE space_id=$1 AND category=$2 AND item_id=$3 AND escalated_at IS NULL AND first_failed_at<=clock_timestamp()-$4*interval '1 millisecond'
          RETURNING code`, [item.space_id, item.category, item.item_id, WORK_FAILURE_PERSISTENT_MS])).rows[0];
      if (!claimed) return;
      await routeWorkFailure(tx, { category: item.category, spaceId: item.space_id, id: item.item_id, code: claimed.code, persistent: true }, readProjectGmailSubject);
      escalated += 1;
    });
  }
  return escalated;
}

/** Retires the item's open `work_failure` alerts (all, or those of codes other than `exceptCode`): they stay as history. */
async function archiveWorkFailureAlerts(db: Queryable, input: { spaceId: string; category: string; itemId: string; exceptCode?: string }): Promise<void> {
  await guarded(db, "work_failure_archive", async () => {
    await db.query(`UPDATE activity_records SET status='archived',discarded_at=clock_timestamp(),updated_at=clock_timestamp()
      WHERE space_id=$1 AND activity_type='operational_alert' AND status<>'archived' AND payload_json->>'alert_kind'='work_failure'
        AND payload_json->>'work_category'=$2 AND payload_json->>'work_id'=$3 AND ($4::text IS NULL OR payload_json->>'code' IS DISTINCT FROM $4)`,
    [input.spaceId, input.category, input.itemId, input.exceptCode ?? null]);
  }, undefined);
}

/**
 * The item works again: its failure state ends, so a later failure is timed from itself, and its alerts are archived. With
 * `startedAt`, only a failure that run postdates (none since it started).
 */
export async function clearWorkFailure(db: Queryable, spaceId: string, category: MonitoringCategory, itemId: string, options: { startedAt?: Date | null } = {}): Promise<void> {
  // Under the item's lock, with its archive: a failure recorded meanwhile is either cleared with its alert (it came first)
  // or kept with its alert (it came after) — never a kept failure whose fresh alert this archived.
  await inItemTransaction(db, async (tx) => {
    const cleared = await guarded(tx, "work_failure_clear", async () => {
      await lockWorkFailureItem(tx, spaceId, category, itemId);
      return (await tx.query(
        `DELETE FROM work_failure_states WHERE space_id=$1 AND category=$2 AND item_id=$3 AND ($4::timestamptz IS NULL OR last_failed_at<=$4::timestamptz) RETURNING 1`,
        [spaceId, category, itemId, options.startedAt ?? null])).rows.length > 0;
    }, false);
    if (cleared) await archiveWorkFailureAlerts(tx, { spaceId, category, itemId });
  });
}

/**
 * The domains' entry points: the item's configuration version is read here as the run starts, so a run records the
 * version it actually ran (a change after it started does not make its result count for the new version).
 */
export async function workRunStarted(db: Queryable, input: { spaceId: string; category: MonitoringCategory; itemId: string; trigger: WorkRunTrigger; runKey: string; runId?: string | null }): Promise<void> {
  const version = await guarded(db, "work_run_version", () => workConfigVersion(db, input.category, input.spaceId, input.itemId), null);
  if (version === null) return;
  await recordWorkRunStarted(db, { ...input, configVersion: version });
}

export async function workRunFinished(db: Queryable, input: { spaceId: string; category: MonitoringCategory; itemId: string; trigger: WorkRunTrigger; runKey: string; runId?: string | null;
  outcome: WorkRunOutcome; failureCode?: string | null }, readProjectGmailSubject?: ReadProjectGmailSubject): Promise<void> {
  // A run whose start was never recorded (older than its record, or a start that failed to record) has no version it is
  // known to have run: the version now may be one changed while it ran, so it never counts for the current version.
  await recordWorkRunFinished(db, { ...input, configVersion: WORK_RUN_START_UNRECORDED }, readProjectGmailSubject);
}
