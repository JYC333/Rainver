import { createHash, randomUUID } from "node:crypto";
import type { WorkDocAudience, WorkDocEntryDto, WorkDocEntryKind, WorkDocEntryStatus, WorkDocRestriction, WorkDocReviewReason, WorkDocSuggestionDto } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";

export interface WorkDocEntryRow {
  id: string;
  space_id: string;
  project_id: string;
  kind: WorkDocEntryKind;
  summary: string;
  detail: string | null;
  topic: string | null;
  source_kind: "conversation" | "backfill" | "shared";
  source_session_id: string | null;
  source_run_id: string | null;
  source_message_id: string | null;
  source_entry_id: string | null;
  source_occurred_at: string;
  audience: WorkDocAudience;
  owner_user_id: string | null;
  status: WorkDocEntryStatus;
  job_id: string | null;
  attempt_count: number;
  review_reason: WorkDocReviewReason | null;
  suggestion_json: { id?: string; note_id?: string | null; text?: string; reason?: string; section?: string; new_title?: string | null; group?: number | null; block_hashes?: Record<string, string>; entry_ids?: string[]; fingerprints?: Record<string, string>; lead_summary?: string;
    /** `unplaced.ts`: what is not settled, whether it matters to what follows, and when a person was asked about it. */
    kind?: string; collection_id?: string | null; affects_next?: boolean; asked_at?: string | null } | null;
  applied_note_id: string | null;
  decided_by_user_id: string | null;
  applied_version: number | null;
  created_at: string;
  updated_at: string;
  /** Why a private entry is not the Project's; null when it is, or when nobody recorded it. */
  restriction: WorkDocRestriction | null;
  /** Waiting for the organiser, not for a person (`INTERNAL_REVIEW_SQL`). */
  internal_review: boolean;
}

/**
 * What an earlier release left for a person and the organiser now settles itself: a refused title or group, a failed
 * job, an answer that named no text or document, an entry only called Task state, or a rewording of words a person had
 * changed. It reads as open, and the next organisation takes it again (`recoverInternalReviews`). Over the alias `e`.
 */
export const INTERNAL_REVIEW_SQL = `e.audience='project' AND e.status='needs_review' AND (
  e.review_reason IN ('naming','target_unavailable','consolidation_failed','suggestion')
  OR (e.review_reason='low_confidence' AND ((e.suggestion_json IS NULL AND e.attempt_count >= 2)
    OR e.suggestion_json->>'reason' IN ('整理结果没有给出要写入的内容。','整理结果没有指定文档。')
    OR e.suggestion_json->>'reason' LIKE '整理时认为这条只涉及任务状态%')))`;

export const ENTRY_COLUMNS = `e.id, e.space_id, e.project_id, e.kind, e.summary, e.detail, e.topic, e.source_kind, e.source_session_id,
  e.source_run_id, e.source_message_id, e.source_entry_id,
  to_char(e.source_occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS source_occurred_at,
  e.audience, e.owner_user_id, e.status, e.job_id, e.attempt_count, e.review_reason, e.suggestion_json,
  e.applied_note_id, e.applied_version, e.decided_by_user_id, e.restriction, (${INTERNAL_REVIEW_SQL}) AS internal_review, to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
  to_char(e.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at`;

/** Case, width and spacing do not distinguish two entries; digits and punctuation do ("1.5" is not "15"). */
function normalizeWords(value: string | null | undefined): string {
  return (value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

/** The scope a repetition is judged in: who may see it, and what it is about. */
function entryScope(input: { audience: WorkDocAudience; ownerUserId: string | null; kind: string; topic?: string | null }) {
  return { owner: input.audience === "private" ? input.ownerUserId : null, topic: normalizeWords(input.topic) || null };
}

/** Same audience and owner, same kind and topic, and the same summary and detail: the same entry. */
export function entryDedupeKey(input: { projectId: string; audience: WorkDocAudience; ownerUserId: string | null; kind: string; summary: string; detail?: string | null; topic?: string | null }): string {
  const scope = entryScope(input);
  return createHash("sha256").update(JSON.stringify([input.projectId, input.audience, scope.owner, input.kind, scope.topic, normalizeWords(input.summary), normalizeWords(input.detail)])).digest("hex");
}

export interface NewEntry {
  kind: WorkDocEntryKind;
  summary: string;
  detail?: string | null;
  topic?: string | null;
  sourceKind: "conversation" | "backfill" | "shared";
  sourceSessionId?: string | null;
  sourceRunId?: string | null;
  sourceMessageId?: string | null;
  sourceEntryId?: string | null;
  sourceOccurredAt: string;
  audience: WorkDocAudience;
  ownerUserId: string | null;
  capturedByRunId?: string | null;
  capturedByAgentId?: string | null;
  /** Why it is private (`admission.ts`), and what its turn held of anybody's own. */
  restriction?: WorkDocRestriction | null;
  heldSources?: readonly unknown[];
}

/** Rows of one scope read per page while looking for the entry next to a moment. */
const DEDUPE_PAGE = 200;

/**
 * The dedupe key of the live entry of one scope (audience, owner, kind and
 * normalised topic) said last at or before this entry (`before`), or first at
 * or after it (`after`); null when there is none. Read page by page until it is
 * found, so one that stands behind many entries of other topics is still
 * found: no window is cut off.
 */
async function neighbourKey(db: Queryable, spaceId: string, projectId: string, entry: NewEntry, scope: { owner: string | null; topic: string | null }, side: "before" | "after"): Promise<string | null> {
  const [compare, direction] = side === "before" ? ["<", "DESC"] : [">", "ASC"];
  let cursor: { said_at: string; created_at: string; id: string } | null = null;
  for (;;) {
    const page: Array<{ id: string; said_at: string; created_at: string; dedupe_key: string; topic: string | null }> = (await db.query<{ id: string; said_at: string; created_at: string; dedupe_key: string; topic: string | null }>(
      `SELECT id, source_occurred_at::text AS said_at, created_at::text AS created_at, dedupe_key, topic FROM project_work_doc_entries
        WHERE space_id=$1 AND project_id=$2 AND audience=$3 AND ($4::varchar IS NULL OR owner_user_id=$4) AND kind=$5 AND status <> 'discarded'
          AND source_occurred_at ${compare}= $6::timestamptz
          AND ($7::timestamptz IS NULL OR (source_occurred_at, created_at, id) ${compare} ($7::timestamptz, $8::timestamptz, $9::varchar))
        ORDER BY source_occurred_at ${direction}, created_at ${direction}, id ${direction} LIMIT $10`,
      [spaceId, projectId, entry.audience, scope.owner, entry.kind, entry.sourceOccurredAt, cursor?.said_at ?? null, cursor?.created_at ?? null, cursor?.id ?? null, DEDUPE_PAGE],
    )).rows;
    const found = page.find(row => (normalizeWords(row.topic) || null) === scope.topic);
    if (found) return found.dedupe_key;
    if (page.length < DEDUPE_PAGE) return null;
    cursor = page[page.length - 1]!;
  }
}

/**
 * Whether an entry only repeats what is already recorded. Judged by when things
 * were said, not by when they were stored, so what a backfill finds later never
 * stands between two live records nor hides one:
 * - it says what the entry before it said;
 * - a backfilled one also when the next entry says the same (the live record of
 *   that turn, made a moment after the message), or when the same message
 *   already gave the same entry (a range read again).
 */
async function repeats(db: Queryable, spaceId: string, projectId: string, entry: NewEntry, key: string): Promise<boolean> {
  const scope = entryScope(entry);
  if (await neighbourKey(db, spaceId, projectId, entry, scope, "before") === key) return true;
  if (entry.sourceKind !== "backfill") return false;
  if (await neighbourKey(db, spaceId, projectId, entry, scope, "after") === key) return true;
  return (await db.query(
    `SELECT 1 FROM project_work_doc_entries WHERE space_id=$1 AND project_id=$2 AND source_message_id=$3 AND dedupe_key=$4 AND status <> 'discarded' LIMIT 1`,
    [spaceId, projectId, entry.sourceMessageId ?? null, key],
  )).rows.length > 0;
}

/**
 * Inserts entries; a repetition is dropped, never written twice. An entry
 * repeats only the entry next to it in its scope (audience, owner, kind and
 * topic; `repeats`): once something else of that scope was said in between —
 * the decision was changed — the same words are a new entry again (it was
 * changed back).
 * Callers hold the Project's setting row, which serializes every writer.
 */
export async function insertEntries(db: Queryable, spaceId: string, projectId: string, entries: readonly NewEntry[]): Promise<{ inserted: string[]; duplicates: number }> {
  const inserted: string[] = [];
  let duplicates = 0;
  for (const entry of entries) {
    const key = entryDedupeKey({ projectId, audience: entry.audience, ownerUserId: entry.ownerUserId, kind: entry.kind, summary: entry.summary, detail: entry.detail, topic: entry.topic });
    if (await repeats(db, spaceId, projectId, entry, key)) { duplicates++; continue; }
    const id = randomUUID();
    await db.query(
      `INSERT INTO project_work_doc_entries (id, space_id, project_id, kind, summary, detail, topic, source_kind, source_session_id, source_run_id,
         source_message_id, source_entry_id, source_occurred_at, audience, owner_user_id, captured_by_run_id, captured_by_agent_id, status,
         dedupe_key, created_at, updated_at, restriction, held_sources_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'pending',$18,clock_timestamp(),clock_timestamp(),$19,$20::jsonb)`,
      [id, spaceId, projectId, entry.kind, entry.summary, entry.detail ?? null, entry.topic ?? null, entry.sourceKind,
        entry.sourceSessionId ?? null, entry.sourceRunId ?? null, entry.sourceMessageId ?? null, entry.sourceEntryId ?? null,
        entry.sourceOccurredAt, entry.audience, entry.ownerUserId, entry.capturedByRunId ?? null, entry.capturedByAgentId ?? null, key, entry.restriction ?? null, JSON.stringify(entry.heldSources ?? [])],
    );
    inserted.push(id);
  }
  return { inserted, duplicates };
}

/**
 * The entries a person may see: the Project's own entries (they read the
 * Project, which is the caller's check) and their own private ones. Another
 * person's private entry is never listed, not even its existence.
 */
export async function entriesVisibleTo(db: Queryable, spaceId: string, projectId: string, userId: string, limit = 150): Promise<WorkDocEntryRow[]> {
  const result = await db.query<WorkDocEntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e
      WHERE e.space_id=$1 AND e.project_id=$2 AND (e.status <> 'discarded' OR e.review_reason='task_state')
        AND (e.audience='project' OR e.owner_user_id=$3)
      ORDER BY (e.status IN ('needs_review','unplaced','pending','claimed')) DESC, e.created_at DESC
      LIMIT $4`,
    [spaceId, projectId, userId, limit],
  );
  return result.rows;
}

export async function lockEntry(db: Queryable, spaceId: string, projectId: string, entryId: string): Promise<WorkDocEntryRow | null> {
  return (await db.query<WorkDocEntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.project_id=$2 AND e.id=$3 FOR UPDATE`,
    [spaceId, projectId, entryId],
  )).rows[0] ?? null;
}

/**
 * The source a Project audience may see. A shared entry stands on the words its
 * owner confirmed: its private conversation, message and time stay on the
 * server (`source_entry_id`), and its time is when it was shared.
 */
export function publicSource(row: Pick<WorkDocEntryRow, "source_kind" | "source_session_id" | "source_message_id" | "source_occurred_at" | "created_at">): { kind: "conversation" | "backfill" | "shared"; session_id: string | null; message_id: string | null; occurred_at: string } {
  if (row.source_kind === "shared") return { kind: "shared", session_id: null, message_id: null, occurred_at: row.created_at };
  return { kind: row.source_kind === "backfill" ? "backfill" : "conversation", session_id: row.source_session_id, message_id: row.source_message_id, occurred_at: row.source_occurred_at };
}

/** What an entry may say to a Project audience: a shared entry is only its confirmed text (no private topic or detail). */
export function publicContent(row: Pick<WorkDocEntryRow, "source_kind" | "topic" | "detail">): { topic: string | null; detail: string | null } {
  return row.source_kind === "shared" ? { topic: null, detail: null } : { topic: row.topic, detail: row.detail };
}

/**
 * `narrowed`: its source no longer admits the Project, so it reads as its
 * owner's private, open entry (never as a review item nobody can act on).
 * `suggestion`: null when its model text may no longer be shown; otherwise what
 * the reader may see of the place it names (`reviewView`).
 */
export function entryDto(row: WorkDocEntryRow, shareable: boolean | null, options: { narrowed?: boolean; restriction?: WorkDocRestriction | null; suggestion?: Pick<WorkDocSuggestionDto, "target" | "current"> | null } = {}): WorkDocEntryDto {
  // `narrowed`: what `narrowRevokedEntries` makes it — the owner's private entry, open again, with no review item.
  const open = row.internal_review || (options.narrowed && (row.status === "pending" || row.status === "claimed" || row.status === "needs_review" || row.status === "unplaced"));
  const stored = row.suggestion_json;
  const suggestion = !open && !options.narrowed && options.suggestion && stored && typeof stored.text === "string"
    ? { note_id: stored.note_id ?? null, text: stored.text, reason: stored.reason ?? "", replaces: Object.keys(stored.block_hashes ?? {}).length, entry_ids: stored.entry_ids ?? [row.id], ...options.suggestion }
    : null;
  return {
    id: row.id, kind: row.kind, summary: row.summary, ...publicContent(row), audience: options.narrowed ? "private" : row.audience,
    status: open ? "pending" : row.status, review_reason: open ? null : row.review_reason, suggestion,
    source: publicSource(row),
    restriction: options.narrowed || row.audience === "private" ? options.restriction ?? row.restriction : null,
    applied_note_id: row.applied_note_id, applied_version: row.applied_version, created_at: row.created_at,
    shareable,
  };
}

export const KIND_LABELS: Record<WorkDocEntryKind, string> = {
  decision: "决定", rationale: "依据", rejected: "否决", open_question: "待定", continuation: "接续",
  research: "调研", design: "设计", conclusion: "结论", rule: "规则", material: "素材", process: "过程", insight: "认知", lesson: "教训",
};
