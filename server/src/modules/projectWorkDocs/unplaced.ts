import { randomUUID } from "node:crypto";
import type { Queryable } from "../routeUtils/common.js";
import { noteRecallTopicTerms } from "../agents/noteRecallTerms.js";
import { ENTRY_COLUMNS, publicContent, type WorkDocEntryRow } from "./entries.js";
import { entriesWithRevokedSource, entryFingerprint, narrowRevokedEntries, suggestionIntact, withdrawSuggestion } from "./jobAuthority.js";

/**
 * A record whose home, or whose claim against another, is not settled with
 * confidence. It alone waits, with its words, its source and the question; the
 * rest of the batch goes on. It is judged again beside new records that bear on
 * it, and a person who is working on that very thing is asked in passing, once,
 * when it matters to what comes next (`handoffContext.ts`). It makes no Task,
 * no notice and no count of things to attend to.
 */
export interface UnplacedPlace {
  collection_id: string | null; note_id: string | null; new_title: string | null; group: number | null; section: string | null;
  /** The text proposed and the question behind the doubt. */
  text: string; reason: string;
  /** Leaving it open would affect the work that follows. */
  affects_next: boolean;
}

/** How long a question put in a conversation counts as asked. */
export const ASKED_AGAIN_AFTER_DAYS = 14;
/** The most earlier records judged again in one organisation. */
const MAX_RECONSIDERED = 10;

const samePlace = (a: NonNullable<WorkDocEntryRow["suggestion_json"]>, b: UnplacedPlace) =>
  (a.collection_id ?? null) === b.collection_id && (a.note_id ?? null) === b.note_id && (a.new_title ?? null) === b.new_title && (a.section ?? null) === b.section;

export async function markUnplaced(db: Queryable, spaceId: string, projectId: string, entries: readonly WorkDocEntryRow[], place: UnplacedPlace): Promise<void> {
  // The same text for the same place is the same question: one answer settles all of them, and its text is written once.
  const same = (await db.query<WorkDocEntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.project_id=$2 AND e.audience='project' AND e.status IN ('unplaced','claimed') AND e.suggestion_json->>'kind'='unplaced' AND e.suggestion_json->>'text'=$3 AND NOT e.id=ANY($4::varchar[]) FOR UPDATE`,
    [spaceId, projectId, place.text, entries.map(entry => entry.id)],
  )).rows.filter(entry => samePlace(entry.suggestion_json!, place));
  const all = [...same, ...entries];
  // What was asked stays asked while the question is the same.
  const asked = all.map(entry => entry.suggestion_json).find(earlier => earlier?.asked_at && (earlier.reason === place.reason || same.some(entry => entry.suggestion_json === earlier)))?.asked_at ?? null;
  const suggestion = {
    ...place, kind: "unplaced", id: same[0]?.suggestion_json?.id ?? randomUUID(), entry_ids: all.map(entry => entry.id), asked_at: asked,
    fingerprints: Object.fromEntries(all.map(entry => [entry.id, entryFingerprint(entry)])),
  };
  if (same.length) await db.query(`UPDATE project_work_doc_entries SET suggestion_json=$3::jsonb WHERE space_id=$1 AND id=ANY($2::varchar[])`, [spaceId, same.map(entry => entry.id), JSON.stringify(suggestion)]);
  await db.query(
    `UPDATE project_work_doc_entries SET status='unplaced', job_id=NULL, review_reason='low_confidence', suggestion_json=$3::jsonb, retry_after=NULL, updated_at=now()
      WHERE space_id=$1 AND project_id=$4 AND id=ANY($2::varchar[]) AND status='claimed'`,
    [spaceId, entries.map(entry => entry.id), JSON.stringify(suggestion), projectId],
  );
}

const words = (value: string | null | undefined) => (value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/gu, "");

/** Whether what one record says bears on another: the same topic, or enough of the same terms. */
export function bearsOn(a: Pick<WorkDocEntryRow, "summary" | "topic" | "detail" | "source_kind">, b: Pick<WorkDocEntryRow, "summary" | "topic" | "detail" | "source_kind">): boolean {
  const topics = [publicContent(a).topic, publicContent(b).topic].map(words);
  if (topics[0] && topics[0] === topics[1]) return true;
  const said = words([b.summary, publicContent(b).topic, publicContent(b).detail].filter(Boolean).join(" "));
  const terms = noteRecallTopicTerms([publicContent(a).topic, a.summary].filter(Boolean).join(" ")).filter(term => said.includes(words(term)));
  // One long or identifying name is enough; ordinary short words take two.
  return terms.length >= 2 || terms.some(term => /[a-z0-9]{5,}/u.test(term) || [...term].length >= 4);
}

/**
 * The unplaced records these new ones bear on, locked, each last judged before
 * one of them was recorded. One whose source no longer admits the Project goes
 * back to its owner instead, and the question it shared with others goes with
 * it: its text and reason were written from all of them.
 */
export async function relatedUnplaced(db: Queryable, spaceId: string, projectId: string, fresh: readonly WorkDocEntryRow[]): Promise<WorkDocEntryRow[]> {
  if (!fresh.length) return [];
  const waiting = (await db.query<WorkDocEntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.project_id=$2 AND e.audience='project' AND e.status='unplaced'
      ORDER BY e.updated_at DESC, e.id LIMIT 200 FOR UPDATE SKIP LOCKED`, [spaceId, projectId],
  )).rows.filter(entry => fresh.some(item => Date.parse(item.created_at) >= Date.parse(entry.updated_at) && bearsOn(item, entry))).slice(0, MAX_RECONSIDERED);
  // Records that share one question are judged together.
  const questions = [...new Set(waiting.map(entry => entry.suggestion_json?.id).filter((id): id is string => Boolean(id)))], taken = new Set(waiting.map(entry => entry.id));
  if (questions.length) waiting.push(...(await db.query<WorkDocEntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.project_id=$2 AND e.audience='project' AND e.status='unplaced' AND e.suggestion_json->>'id'=ANY($3::text[]) ORDER BY e.id FOR UPDATE SKIP LOCKED`,
    [spaceId, projectId, questions],
  )).rows.filter(entry => !taken.has(entry.id)));
  const revoked = await entriesWithRevokedSource(db, spaceId, projectId, waiting);
  await narrowRevokedEntries(db, spaceId, [...revoked]);
  const left = waiting.filter(entry => !revoked.has(entry.id));
  for (const entry of left) if (entry.suggestion_json && !await suggestionIntact(db, spaceId, projectId, entry.suggestion_json)) {
    await withdrawSuggestion(db, spaceId, projectId, entry);
    const withdrawn = entry.suggestion_json.id;
    for (const item of left) if (item.suggestion_json?.id === withdrawn) item.suggestion_json = null;
  }
  return left;
}

/** Every record that shares a question put to a person now counts as asked; what is judged of it stays as it was. */
export async function markAsked(db: Queryable, spaceId: string, projectId: string, ids: readonly string[]): Promise<void> {
  if (ids.length) await db.query(
    `UPDATE project_work_doc_entries SET suggestion_json=suggestion_json || jsonb_build_object('asked_at', to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      WHERE space_id=$1 AND project_id=$2 AND status='unplaced' AND suggestion_json->>'id' IN (SELECT suggestion_json->>'id' FROM project_work_doc_entries WHERE space_id=$1 AND project_id=$2 AND id=ANY($3::varchar[]))`,
    [spaceId, projectId, [...ids]]);
}

/** Records given to an organisation that ended without judging them wait where they were. */
export async function returnUnplaced(db: Queryable, spaceId: string, ids: readonly string[]): Promise<void> {
  if (ids.length) await db.query(`UPDATE project_work_doc_entries SET status='unplaced', review_reason='low_confidence', job_id=NULL, updated_at=now() WHERE space_id=$1 AND id=ANY($2::varchar[]) AND status='claimed'`, [spaceId, [...ids]]);
}

export const wasUnplaced = (entry: Pick<WorkDocEntryRow, "suggestion_json">): boolean => entry.suggestion_json?.kind === "unplaced";
