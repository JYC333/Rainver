import type { RunSettlementReason } from "@rainver/protocol";
import { isRunOutputCheck } from "../runs/verification/requiredOutputs.js";
import { artifactReadSql } from "../access/contentAccessSql.js";
import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { resolveServiceActorId } from "../../db/actorResolver.js";
import { appendProjectWorkEvent } from "./eventWriter.js";
import { enqueueTaskMerges } from "../hosts/taskMerges.js";

/**
 * What a finished Run means for the Task it was run for.
 *
 * Read the **latest** Run, not every Run the Task has had. One failed Run must
 * not keep the Task from reaching `done` after a later success. `cancelled` is
 * a person changing their mind, `degraded` publishes real output with a
 * warning, and `orphaned` is a crash the Supervisor is already recovering
 * from. None of those three is a failure. `waiting_for_review` is a hold for
 * a person. Do not leave that Task in `in_progress`.
 *
 * Settle only after a `run_finalizations` row exists, except `cancelled` (a
 * person's decision, nothing to evaluate). Finalization writes the evaluation
 * and lets the Supervisor decide retry-or-hold, and it is the one trigger
 * (`finalizationReconciler.ts`): every terminal Run of a Task is finalized —
 * by the job that ran it, the route that cancelled it, or the jobs worker's
 * sweep of the rest — and nothing calls settlement from a repository. Do not
 * settle at the terminal status write. That is before finalization.
 *
 * A `planning` Run and a `review` Run do not advance the work. Do not count
 * every `task_runs` row. A successful plan must not close its Task as done.
 */

/** `task_runs.role` values that do not advance the Task's own work. */
// `merge`: a conflict-resolution Run of a done Task's merge, which settles
// nothing about the Task.
const NON_EXECUTION_TASK_RUN_ROLES = ["planning", "review", "merge"] as const;

/** Statuses that mean this Run is no longer advancing on its own. */
const SETTLED_RUN_STATUSES = [
  "succeeded",
  "degraded",
  "failed",
  "cancelled",
  "waiting_for_review",
] as const;

/**
 * `orphaned` is deliberately absent. Crash recovery terminalises the orphaned
 * attempt and the Supervisor creates the next one, so the Run is still moving
 * and settling on it would be settling mid-recovery.
 */

interface LatestRunRow {
  task_id: string;
  project_id: string | null;
  task_status: string;
  required_outputs_json: unknown;
  run_id: string;
  run_status: string;
  requested_by_user_id: string | null;
  evaluation_id: string | null;
  recommendation: string | null;
}

export interface Outcome {
  flow: "done" | "waiting_for_review";
  reason: RunSettlementReason;
  missingOutputs: string[];
}

/** Declared required outputs, normalised to comparable artifact type tokens. */
export function declaredRequiredOutputs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const tokens: string[] = [];
  for (const entry of value) {
    const fields = entry && typeof entry === "object"
      ? entry as Record<string, unknown>
      : undefined;
    const raw = String(fields?.artifact_type ?? (isRunOutputCheck(entry)
      ? ""
      : typeof entry === "string" ? entry : fields?.type ?? fields?.name ?? ""));
    const token = raw.trim().toLowerCase();
    if (token) tokens.push(token);
  }
  return [...new Set(tokens)];
}

/**
 * Declared outputs with nothing attached, as `required_output:<token>` reasons.
 *
 * Shared with the Board and the flow-change gate so "why can this not close"
 * has one answer wherever it is asked.
 */
export async function missingRequiredOutputs(
  db: Queryable,
  spaceId: string,
  taskId: string,
  declared: readonly string[],
  /** Whose view decides whether an output is present. See `taskCompletionState`. */
  viewerUserId: string,
): Promise<string[]> {
  return presentOutputs(db, spaceId, taskId, declared, viewerUserId);
}

/**
 * The same question with no viewer, for the settlement worker only.
 *
 * Settlement decides what actually happened to the Task, on behalf of nobody,
 * so it has to see every output — including one private to the person who
 * produced it. Named rather than reached by omitting an argument, because the
 * unscoped read is a decision and a forgotten argument is a leak.
 */
export async function missingRequiredOutputsForSettlement(
  db: Queryable,
  spaceId: string,
  taskId: string,
  declared: readonly string[],
): Promise<string[]> {
  return presentOutputs(db, spaceId, taskId, declared, null);
}

async function presentOutputs(
  db: Queryable,
  spaceId: string,
  taskId: string,
  declared: readonly string[],
  viewerUserId: string | null,
): Promise<string[]> {
  if (declared.length === 0) return [];
  const readSql = viewerUserId ? `AND ${artifactReadSql("$3")}` : "";
  const present = await db.query<{ artifact_type: string }>(
    `SELECT DISTINCT lower(a.artifact_type) AS artifact_type
       FROM task_artifacts ta
       JOIN artifacts a ON a.id = ta.artifact_id AND a.space_id = ta.space_id
      WHERE ta.space_id = $1 AND ta.task_id = $2 AND ta.role = 'output'
        ${readSql}`,
    viewerUserId ? [spaceId, taskId, viewerUserId] : [spaceId, taskId],
  );
  const have = new Set(present.rows.map((row) => row.artifact_type));
  return declared.filter((token) => !have.has(token));
}

/**
 * The settlement decision table, kept pure so every branch is testable
 * without staging a Run.
 */
export function outcomeForRun(
  runStatus: string,
  recommendation: string | null,
  hasEvaluation: boolean,
  missingOutputs: readonly string[],
): Outcome {
  if (runStatus === "failed") {
    return { flow: "waiting_for_review", reason: "run_failed", missingOutputs: [] };
  }
  if (runStatus === "cancelled") {
    return { flow: "waiting_for_review", reason: "run_cancelled", missingOutputs: [] };
  }
  if (runStatus === "waiting_for_review") {
    return { flow: "waiting_for_review", reason: "supervisor_review", missingOutputs: [] };
  }

  // succeeded or degraded: there is a result, so the Task is being judged.
  if (!hasEvaluation) {
    return {
      flow: "waiting_for_review",
      reason: "evaluation_missing",
      missingOutputs: [],
    };
  }
  if (recommendation !== "accept") {
    return {
      flow: "waiting_for_review",
      reason: "evaluation_not_accepted",
      missingOutputs: [],
    };
  }
  if (missingOutputs.length > 0) {
    return {
      flow: "waiting_for_review",
      reason: "required_outputs_missing",
      missingOutputs: [...missingOutputs],
    };
  }
  return { flow: "done", reason: "accepted", missingOutputs: [] };
}

/**
 * Settle every Task linked to this Run, if nothing else is still running for
 * them.
 *
 * Project locks precede Task locks, as in dispatch admission. The Task
 * lock serializes the settlement decision with new execution Run links.
 */
export async function settleTasksForRun(
  db: Queryable,
  spaceId: string,
  runId: string,
): Promise<readonly string[]> {
  // One transaction: a Task's Board status and its work events
  // and its merge move together or not at all.
  return withQueryableTransaction(db, (tx) => settleTasksForRunIn(tx, spaceId, runId));
}

async function settleTasksForRunIn(
  db: Queryable,
  spaceId: string,
  runId: string,
): Promise<readonly string[]> {
  const observed = await db.query<{ id: string; project_id: string | null }>(
    `SELECT t.id, t.project_id FROM tasks t
      WHERE t.space_id = $1 AND t.deleted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM task_runs tr
          JOIN runs r ON r.id = tr.run_id AND r.space_id = tr.space_id
          WHERE tr.space_id = t.space_id AND tr.task_id = t.id AND tr.run_id = $2
            AND tr.role <> ALL ($3::text[]) AND r.mode <> 'dry_run'
        )`,
    [spaceId, runId, NON_EXECUTION_TASK_RUN_ROLES],
  );
  if (observed.rows.length === 0) return [];

  const projectByTask = new Map(observed.rows.map((task) => [task.id, task.project_id]));
  const projectIds = [...new Set(observed.rows.flatMap(({ project_id }) => project_id ? [project_id] : []))];
  if (projectIds.length > 0) {
    // The event FK takes KEY SHARE on Project. Take that lock before any
    // Task lock so it cannot deadlock with a Project writer admitting a Run.
    // In-flight work can still settle after its Project is archived.
    await db.query(
      `SELECT id FROM projects WHERE space_id = $1 AND id = ANY($2::varchar[])
        ORDER BY id FOR KEY SHARE`,
      [spaceId, projectIds],
    );
  }

  const locked = await db.query<{ id: string; project_id: string | null }>(
    `SELECT id, project_id FROM tasks
      WHERE space_id = $1 AND id = ANY($2::varchar[]) AND deleted_at IS NULL
      ORDER BY id FOR UPDATE`,
    [spaceId, [...projectByTask.keys()]],
  );
  if (locked.rows.some((task) => task.project_id !== projectByTask.get(task.id))) {
    // Retry through finalization so the new Project is locked in order.
    throw Object.assign(new Error("Task Project changed during Run settlement"), { code: "40001" });
  }
  if (locked.rows.length === 0) return [];

  // Read the Run set in a separate statement. At READ COMMITTED, a statement
  // waiting for a row lock retains its original snapshot for other tables.

  const candidates = await db.query<LatestRunRow>(
    `WITH settleable AS (
       -- Every execution Run of the Task has stopped advancing. A Run still
       -- queued, running, or recovering from a crash means the Task is not
       -- finished being worked on, whatever this particular Run did.
       SELECT l.task_id
         FROM unnest($2::varchar[]) AS l(task_id)
        WHERE NOT EXISTS (
          SELECT 1
            FROM task_runs tr
            JOIN runs r ON r.id = tr.run_id AND r.space_id = tr.space_id
           WHERE tr.task_id = l.task_id AND tr.space_id = $1
             AND tr.role <> ALL ($4::text[])
             AND r.mode <> 'dry_run'
             AND r.status <> ALL ($3::text[])
        )
     ), latest AS (
       SELECT DISTINCT ON (tr.task_id)
              tr.task_id, r.id AS run_id, r.status AS run_status, r.created_at AS run_created_at
         FROM settleable s
         JOIN task_runs tr ON tr.task_id = s.task_id AND tr.space_id = $1
         JOIN runs r ON r.id = tr.run_id AND r.space_id = tr.space_id
        WHERE tr.role <> ALL ($4::text[]) AND r.mode <> 'dry_run'
        ORDER BY tr.task_id, r.created_at DESC, r.id DESC
     ), decided AS (
       -- The latest Run has been finalized: its evaluation exists and the
       -- Supervisor has had its say. A policy pause is also
       -- waiting_for_review but is not finalized, and correctly stays out:
       -- the same attempt resumes after approval, so the work is still moving.
       SELECT latest.*
         FROM latest
        WHERE latest.run_status = 'cancelled'
           OR EXISTS (
             SELECT 1 FROM run_finalizations f
              WHERE f.space_id = $1 AND f.run_id = latest.run_id
           )
     )
     SELECT t.id AS task_id,
            t.project_id,
            t.status AS task_status,
            t.required_outputs_json,
            latest.run_id,
            latest.run_status,
            (SELECT COALESCE(r.instructed_by_user_id, r.owner_user_id) FROM runs r WHERE r.id = latest.run_id) AS requested_by_user_id,
            ev.id AS evaluation_id,
            ev.recommendation
       FROM decided AS latest
       JOIN tasks t ON t.id = latest.task_id AND t.space_id = $1
       LEFT JOIN LATERAL (
         SELECT e.id, e.recommendation
           FROM task_evaluations e
          WHERE e.space_id = $1 AND e.task_id = latest.task_id
            AND e.run_id = latest.run_id
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT 1
       ) ev ON true
      WHERE t.deleted_at IS NULL
        -- blocked is a person's deliberate hold and is never written by a
        -- Run; it is not erased by one either.
        AND t.status NOT IN ('done', 'cancelled', 'blocked')
        -- A Task parked on a decision stays parked for the Run that was in
        -- flight when it was parked: an Agent that handed a decision back
        -- must not watch settlement close the Task under it. A Run started
        -- *after* the hold is the person's answer, and its result counts —
        -- otherwise a retry from waiting_for_review is discarded and the Task
        -- waits forever. The guard is causal, not by status.
        -- A Task outside a Project has no stream to anchor that on, so for it
        -- the hold stays a hold, as it always did.
        AND (t.status <> 'waiting_for_review'
             OR (t.project_id IS NOT NULL AND latest.run_created_at > COALESCE((
               SELECT max(e.occurred_at)
                 FROM project_work_events e
                WHERE e.space_id = $1 AND e.subject_type = 'task' AND e.subject_id = t.id
                  AND e.event_kind = 'task.flow_changed'
                  AND e.data_json->>'to' = 'waiting_for_review'
             ), '-infinity'::timestamptz)))`,
    [spaceId, locked.rows.map(({ id }) => id), SETTLED_RUN_STATUSES, NON_EXECUTION_TASK_RUN_ROLES],
  );

  if (candidates.rows.length === 0) return [];
  const actorId = await resolveServiceActorId(db, spaceId, "project_work_settlement");
  const settled: string[] = [];

  for (const row of candidates.rows) {
    const declared = declaredRequiredOutputs(row.required_outputs_json);
    const missing = await missingRequiredOutputsForSettlement(db, spaceId, row.task_id, declared);
    const outcome = outcomeForRun(
      row.run_status,
      row.recommendation,
      row.evaluation_id !== null,
      missing,
    );

    // The row was locked before the candidate query, so its status is the one the
    // guards above saw. The event is written only once the row has moved:
    // an event for a change that did not happen would still commit.
    const updated = await db.query<{ id: string }>(
      `UPDATE tasks
          SET status = $3::varchar,
              completed_at = CASE WHEN $3::varchar = 'done' THEN COALESCE(completed_at, now()) ELSE completed_at END,
              updated_at = now()
        WHERE id = $2 AND space_id = $1
          AND status NOT IN ('done', 'cancelled', 'blocked')
        RETURNING id`,
      [spaceId, row.task_id, outcome.flow],
    );
    if (updated.rows.length === 0) continue;
    settled.push(row.task_id);

    const settlementEvent = row.project_id
      ? await appendProjectWorkEvent(db, {
          spaceId,
          projectId: row.project_id,
          eventKind: "task.run_settled",
          subjectType: "task",
          subjectId: row.task_id,
          actorId,
          correlationId: row.run_id,
          runId: row.run_id,
          // The same Run can settle the same Task more than once with different
          // facts — held for a missing output, then closed once it is attached.
          // A key without the outcome would swallow the second settlement and
          // leave the status changed with no event saying so.
          idempotencyKey: `task.run_settled:${row.task_id}:${row.run_id}:${outcome.reason}`,
          data: {
            run_status: row.run_status,
            from_flow: row.task_status,
            to_flow: outcome.flow,
            reason: outcome.reason,
            task_evaluation_id: row.evaluation_id,
            missing_required_outputs: outcome.missingOutputs,
          },
        })
      : null;


    if (outcome.flow === "done") {
      // Done by any path lands its branch (ADR 0016 §11).
      await enqueueTaskMerges(db, {
        spaceId,
        taskId: row.task_id,
        // Per close, not per Run: a Task reopened and closed again on the same
        // Run merges again.
        basis: `accepted:${row.run_id}:${new Date().toISOString()}`,
        requestedByUserId: row.requested_by_user_id,
      });
    }

    if (!row.project_id) continue;

    if (outcome.flow === "done") {
      // Acceptance is its own durable fact, separate from the evaluation that
      // recommended it: an evaluation is an opinion about a result, acceptance
      // is the decision to stop. Recording only the first loses who decided,
      // and recording only the second loses what they decided on.
      await appendProjectWorkEvent(db, {
        spaceId,
        projectId: row.project_id,
        eventKind: "task.accepted",
        subjectType: "task",
        subjectId: row.task_id,
        actorId,
        correlationId: row.run_id,
          runId: row.run_id,
        causationId: settlementEvent?.id ?? null,
        idempotencyKey: `task.accepted:${row.task_id}:${row.run_id}`,
        data: {
          decided_by: "automatic",
          basis: "evaluation_accepted_and_required_outputs_present",
          task_evaluation_id: row.evaluation_id,
          required_outputs: declared,
        },
      });
    }


  }

  return settled;
}
