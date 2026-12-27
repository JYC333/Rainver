import type { WorkDocSuggestionDto } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { blockIdOf, isBlockAsHashed, pmToMarkdown, type WorkDocRow } from "./documents.js";
import type { WorkDocEntryRow } from "./entries.js";

/**
 * What a review item asks a person: the question, the text proposed, where it
 * would go (an existing document, or the title a new one would get) and — for a
 * change of existing words — the exact blocks and their content it was based on.
 */
export interface WorkDocSuggestion {
  note_id: string | null; text: string; reason: string; section?: string | null; new_title?: string | null; group?: number | null; block_hashes?: Record<string, string>;
}

interface StoredSuggestion extends WorkDocSuggestion { id?: string; entry_ids?: string[]; fingerprints?: Record<string, string> }

/**
 * What confirming would do and where: the document (or new title and its stage), the section, and the passage
 * replaced, if any, as it read then. Another of these is another question: a passage someone changed since keeps
 * its block ids, and what a person saw before the change must not come to stand for what it says now.
 */
const placeOf = (suggestion: WorkDocSuggestion): string => JSON.stringify([
  suggestion.note_id ?? null, suggestion.new_title ?? null, suggestion.note_id ? null : suggestion.group ?? null, suggestion.section ?? null, Object.entries(suggestion.block_hashes ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
]);
const sameText = (a: string | undefined, b: string) => (a ?? "").replace(/\s+/gu, " ").trim() === b.replace(/\s+/gu, " ").trim();

/**
 * The entries still waiting on the same suggestion as this one, itself
 * included, locked: one decision settles them all, so the text is written once.
 * A suggestion stored before it had an id is the same one when it names the
 * same entries with the same words for the same place.
 */
export async function lockSharedSuggestion(db: Queryable, spaceId: string, projectId: string, entry: Pick<WorkDocEntryRow, "id" | "suggestion_json">): Promise<string[]> {
  const own = entry.suggestion_json as StoredSuggestion | null;
  const named = Array.isArray(own?.entry_ids) ? own!.entry_ids.filter(id => id !== entry.id) : [];
  if (!own || !named.length) return [entry.id];
  const rows = (await db.query<{ id: string; suggestion_json: StoredSuggestion | null }>(
    `SELECT id, suggestion_json FROM project_work_doc_entries WHERE space_id=$1 AND project_id=$2 AND id=ANY($3::varchar[]) AND status IN ('needs_review','unplaced') ORDER BY id FOR UPDATE`,
    [spaceId, projectId, named],
  )).rows;
  return [entry.id, ...rows.filter(row => own.id ? row.suggestion_json?.id === own.id
    : row.suggestion_json !== null && placeOf(row.suggestion_json) === placeOf(own) && sameText(row.suggestion_json.text, own.text)).map(row => row.id)];
}

/**
 * What one reader sees of a suggestion's place: only a document among those
 * they read in full (`docs`), and the passage it would replace as it stands
 * now, while it is still the one the suggestion was made against.
 */
export function reviewView(suggestion: NonNullable<WorkDocEntryRow["suggestion_json"]>, docs: readonly WorkDocRow[]): Pick<WorkDocSuggestionDto, "target" | "current"> {
  const section = suggestion.section ?? null;
  if (!suggestion.note_id) return { target: suggestion.new_title ? { note_id: null, title: suggestion.new_title, section, is_new: true, group_number: suggestion.group ?? null } : null, current: null };
  const doc = docs.find(item => item.note_id === suggestion.note_id && item.status === "active");
  if (!doc) return { target: null, current: null };
  const expected = suggestion.block_hashes ?? {};
  const blocks = ((doc.content_json.content as Array<Record<string, unknown>> | undefined) ?? []).filter(block => isBlockAsHashed(block, expected[blockIdOf(block) ?? ""]));
  const same = blocks.length > 0 && blocks.length === Object.keys(expected).length;
  return { target: { note_id: doc.note_id, title: doc.title, section, is_new: false, group_number: doc.group_number }, current: same ? pmToMarkdown({ type: "doc", content: blocks }, () => null) : null };
}
