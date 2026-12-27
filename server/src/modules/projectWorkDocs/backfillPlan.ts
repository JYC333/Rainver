import type { WorkDocBackfillDto, WorkDocBackfillReason, WorkDocBackfillStatus } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import type { ExecutionIdentity } from "./executionIdentity.js";
import { MAX_CHECKS, PASSING_PROBLEMS, RULES_CHANGED, checkDelay, setAlarm } from "./recovery.js";

/**
 * One person's authorised backfill as it goes: the range, the frozen executor
 * and how far it got (`project_work_doc_backfills`). A batch is an ordinary
 * background job; its end moves this row in the same transaction, only while
 * the row still names that job (`current_job_id`), so nothing is counted twice
 * or skipped. Every writer holds the Project's setting row (`FOR UPDATE`).
 */

/** What one batch reads at most: pieces of messages, and characters. A longer message is read piece by piece. */
export const BACKFILL_MAX_MESSAGES = 80;
export const BACKFILL_MAX_CHARS = 30_000;

/** How far a backfill got: the message by its full-precision time and id, and in a partly read one the next character. */
export interface BackfillCursor { at: string; message_id: string; offset: number | null; hash: string | null }

export interface BackfillRow {
  id: string; space_id: string; project_id: string; requested_by_user_id: string; scope: "project" | "own"; range_from: string; range_to: string;
  status: WorkDocBackfillStatus; reason: WorkDocBackfillReason | null; error_code: string | null; route_hash: string; credential_hash: string;
  cursor_at: string | null; cursor_message_id: string | null; cursor_offset: number | null; cursor_hash: string | null;
  messages_total: number; messages_done: number; chars_left: number; batches_done: number; entries_found: number; skipped_sessions_json: string[]; only_sessions_json: string[] | null;
  root_run_id: string | null; current_job_id: string | null; failures: number; checks: number; next_attempt_at: string | null; created_at: string; finished_at: string | null;
}

const at = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${column}`;
const COLUMNS = `id, space_id, project_id, requested_by_user_id, scope, ${at("range_from")}, ${at("range_to")}, status, reason, error_code, route_hash, credential_hash,
  ${at("cursor_at")}, cursor_message_id, cursor_offset, cursor_hash, messages_total, messages_done, chars_left, batches_done, entries_found, skipped_sessions_json, only_sessions_json,
  root_run_id, current_job_id, failures, checks, ${at("next_attempt_at")}, ${at("created_at")}, ${at("finished_at")}`;

export const isOpenBackfill = (row: Pick<BackfillRow, "status">) => row.status === "active" || row.status === "waiting";
export const frozenIdentity = (row: Pick<BackfillRow, "route_hash" | "credential_hash">): ExecutionIdentity => ({ route: row.route_hash, credential: row.credential_hash });

export async function readBackfill(db: Queryable, spaceId: string, id: string, options: { lock?: boolean } = {}): Promise<BackfillRow | null> {
  return (await db.query<BackfillRow>(`SELECT ${COLUMNS} FROM project_work_doc_backfills WHERE space_id=$1 AND id=$2${options.lock ? " FOR UPDATE" : ""}`, [spaceId, id])).rows[0] ?? null;
}

/** The Project's unfinished backfills, the earliest asked for first. */
export async function openBackfills(db: Queryable, spaceId: string, projectId: string, options: { userId?: string } = {}): Promise<BackfillRow[]> {
  return (await db.query<BackfillRow>(
    `SELECT ${COLUMNS} FROM project_work_doc_backfills WHERE space_id=$1 AND project_id=$2 AND status IN ('active','waiting') AND ($3::varchar IS NULL OR requested_by_user_id=$3)
      ORDER BY project_work_doc_backfills.created_at, id FOR UPDATE`, [spaceId, projectId, options.userId ?? null],
  )).rows;
}

export async function backfillsOf(db: Queryable, spaceId: string, projectId: string, userId: string, limit = 5): Promise<BackfillRow[]> {
  return (await db.query<BackfillRow>(
    `SELECT ${COLUMNS} FROM project_work_doc_backfills WHERE space_id=$1 AND project_id=$2 AND requested_by_user_id=$3
      ORDER BY (status IN ('active','waiting')) DESC, project_work_doc_backfills.created_at DESC, id DESC LIMIT $4`, [spaceId, projectId, userId, limit],
  )).rows;
}

type Patch = Partial<Pick<BackfillRow, "status" | "reason" | "error_code" | "route_hash" | "credential_hash" | "cursor_at" | "cursor_message_id" | "cursor_offset" | "cursor_hash" | "messages_total" | "messages_done"
  | "chars_left" | "batches_done" | "entries_found" | "root_run_id" | "current_job_id" | "failures" | "checks" | "next_attempt_at" | "finished_at">> & { skipped_sessions_json?: string[] };

export async function patchBackfill(db: Queryable, row: Pick<BackfillRow, "id" | "space_id">, patch: Patch): Promise<void> {
  const fields = Object.entries(patch).filter(([, value]) => value !== undefined);
  await db.query(`UPDATE project_work_doc_backfills SET ${fields.map(([name], index) => `${name}=$${index + 3}`).join(", ")}, updated_at=now() WHERE space_id=$1 AND id=$2`,
    [row.space_id, row.id, ...fields.map(([name, value]) => name === "skipped_sessions_json" ? JSON.stringify(value) : value)]);
}

/** Ends it where it is; what it found stays, and the person may resume it. */
export const stopBackfill = (db: Queryable, row: BackfillRow, reason: WorkDocBackfillReason, errorCode?: string | null) =>
  patchBackfill(db, row, { status: "stopped", reason, error_code: errorCode, next_attempt_at: null });

/** It goes on by itself at `delayMs` from now. */
export async function delayBackfill(db: Queryable, row: BackfillRow, reason: WorkDocBackfillReason | null, delayMs: number, patch: Patch = {}): Promise<void> {
  const next = new Date(Date.now() + delayMs);
  await patchBackfill(db, row, { status: "waiting", reason, next_attempt_at: next.toISOString(), ...patch });
  await setAlarm(db, { spaceId: row.space_id, userId: row.requested_by_user_id, at: next, payload: { backfill_id: row.id } });
}

/** The frozen executor cannot be used now: looked at again later when that can pass by itself, stopped otherwise. */
export async function awaitExecutor(db: Queryable, row: BackfillRow, problem: WorkDocBackfillReason, patch: Patch = {}): Promise<void> {
  if (!PASSING_PROBLEMS.has(problem) || row.checks >= MAX_CHECKS) return stopBackfill(db, row, problem);
  await delayBackfill(db, row, problem, checkDelay(row.checks), { ...patch, checks: row.checks + 1 });
}

/** Failures of one batch in a row that are tried again by themselves, later each time; the next one stops the backfill. */
export const BATCH_RETRY_DELAYS_MS = [10, 60, 360].map(minutes => minutes * 60_000);

/**
 * A batch ended without a result: the place reached stays, so nothing of it is
 * skipped. A stop somebody asked for ends the backfill; one that never reached
 * its Agent waits for it; a failure is tried again a few times.
 */
export async function batchEnded(db: Queryable, spaceId: string, backfillId: string, jobId: string, errorCode: string | null): Promise<void> {
  const row = await readBackfill(db, spaceId, backfillId, { lock: true });
  if (row?.current_job_id !== jobId) return;
  await patchBackfill(db, row, { current_job_id: null });
  if (!isOpenBackfill(row)) return;
  if (errorCode === "run_cancelled") return patchBackfill(db, row, { status: "cancelled", reason: "run_cancelled", next_attempt_at: null, finished_at: new Date().toISOString() });
  if (errorCode === "work_docs_disabled") return patchBackfill(db, row, { status: "waiting", reason: "disabled", next_attempt_at: null });
  if (errorCode && PASSING_PROBLEMS.has(errorCode)) return awaitExecutor(db, row, errorCode as WorkDocBackfillReason);
  if (errorCode === RULES_CHANGED) return delayBackfill(db, row, "batch_failed", BATCH_RETRY_DELAYS_MS[0]!, { error_code: errorCode });
  const delay = BATCH_RETRY_DELAYS_MS[row.failures];
  if (delay === undefined) return stopBackfill(db, row, "batch_failed", errorCode);
  await delayBackfill(db, row, "batch_failed", delay, { failures: row.failures + 1, error_code: errorCode });
}

/** A batch's entries are stored: the place moves behind it, in the same transaction. */
export async function batchStored(db: Queryable, spaceId: string, backfillId: string, jobId: string, batch: { cursor: BackfillCursor; messages: number; chars: number; last: boolean; inserted: number }): Promise<void> {
  const row = await readBackfill(db, spaceId, backfillId, { lock: true });
  if (row?.current_job_id !== jobId) return;
  await patchBackfill(db, row, {
    cursor_at: batch.cursor.at, cursor_message_id: batch.cursor.message_id, cursor_offset: batch.cursor.offset, cursor_hash: batch.cursor.hash,
    messages_done: row.messages_done + batch.messages, chars_left: batch.last ? 0 : Math.max(0, row.chars_left - batch.chars), batches_done: row.batches_done + 1, entries_found: row.entries_found + batch.inserted,
    current_job_id: null, failures: 0, checks: 0,
    ...(batch.last ? { status: "completed" as const, reason: null, error_code: null, next_attempt_at: null, finished_at: new Date().toISOString() } : isOpenBackfill(row) ? { status: "active" as const, reason: null, error_code: null } : {}),
  });
}

const millis = (value: string) => value.replace(/(\.\d{3})\d*Z$/, "$1Z");

export function backfillDto(row: BackfillRow): WorkDocBackfillDto {
  const left = row.messages_total - row.messages_done;
  return {
    id: row.id, scope: row.scope, range_from: millis(row.range_from), range_to: millis(row.range_to), status: row.status, reason: row.reason, error_code: row.error_code,
    messages_total: row.messages_total, messages_done: row.messages_done, batches_done: row.batches_done,
    batches_left: row.status === "completed" ? 0 : Math.max(1, Math.ceil(left / BACKFILL_MAX_MESSAGES), Math.ceil(row.chars_left / BACKFILL_MAX_CHARS)),
    entries_found: row.entries_found, skipped_conversations: row.skipped_sessions_json.length, reached_at: row.cursor_at && millis(row.cursor_at), current_job_id: row.current_job_id,
    next_attempt_at: row.next_attempt_at && millis(row.next_attempt_at),
    can_cancel: isOpenBackfill(row), can_resume: row.status === "stopped" || row.status === "cancelled" || (row.status === "waiting" && row.reason !== "disabled"),
    created_at: millis(row.created_at), finished_at: row.finished_at && millis(row.finished_at),
  };
}
