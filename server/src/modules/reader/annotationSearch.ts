import { READER_SEARCH, READING_NOTE_LIST_TEXT, type ReaderSearchPage } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { sealPlace } from "../files/index.js";
import { PgKnowledgeRepository } from "../knowledge/repository.js";
import { dateIso, escapeLikePattern, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { documentKey, readableDocuments } from "./documentAccess.js";
import { cutText } from "./fileAnnotations.js";
import { GATHERED, invalid, listedAnnotation, SAID, sealedPlace, text, type ListedRow, type Query } from "./readingNotes.js";

/*
 * Finds words in what a person marked and in the Notes they read, one Space at
 * a time. Titles and extracted text are found by the Library's own search.
 */

const COMMENTS = `FROM reader_comment_threads thread JOIN reader_comments comment ON comment.space_id = thread.space_id AND comment.thread_id = thread.id AND comment.status = 'active'
  WHERE thread.space_id = ra.space_id AND thread.annotation_id = ra.id AND thread.status <> 'archived' AND comment.body ILIKE $3`;

export async function searchReader(db: Queryable, config: ServerConfig, identity: SpaceUserIdentity, query: Query): Promise<ReaderSearchPage> {
  const words = typeof query.q === "string" ? query.q.trim() : "";
  if (words.length < READER_SEARCH.min || !text(words, READER_SEARCH.max)) throw invalid(`q is ${READER_SEARCH.min} to ${READER_SEARCH.max} characters`, "query_invalid");
  const project = query.project_id;
  if (project !== undefined && !text(project, 64)) throw invalid("project_id names a Project", "query_invalid");
  const list = ["reader-search", identity.spaceId, identity.userId, words, project ?? ""], after = await sealedPlace(config, list, query.cursor);
  const values: unknown[] = [identity.spaceId, identity.userId, `%${escapeLikePattern(words)}%`], slot = (value: unknown) => `$${values.push(value)}`;
  const { rows } = await db.query<ListedRow & { place: string; in_quote: boolean; matched_comment: string | null }>(
    `SELECT listed.*, author.display_name, said.count AS comment_count, said.first AS first_comment, said.first_origin
       FROM (SELECT ra.id, ra.space_id, ra.document_type, ra.document_id, ra.annotation_type, ra.color, ra.label, left(ra.quote_text, ${READING_NOTE_LIST_TEXT + 1}) AS quote_text, ra.page_index,
                    ra.anchor_json #>> '{parts,0,page_label}' AS page_label, ra.visibility, ra.origin, ra.created_by_user_id, ra.created_at, (ra.created_at AT TIME ZONE 'UTC')::text AS place,
                    COALESCE(ra.quote_text ILIKE $3 OR ra.label ILIKE $3, false) AS in_quote,
                    (SELECT left(comment.body, ${READING_NOTE_LIST_TEXT + 1}) ${COMMENTS} ORDER BY comment.created_at, comment.id LIMIT 1) AS matched_comment
               FROM reader_annotations ra
              WHERE ${GATHERED} AND (ra.quote_text ILIKE $3 OR ra.label ILIKE $3 OR EXISTS (SELECT 1 ${COMMENTS}))
                ${project ? `AND ra.project_id = ${slot(project)}` : ""}
                ${after ? `AND (ra.created_at, ra.id) < (${slot(after.at)}::timestamp AT TIME ZONE 'UTC', ${slot(after.id)})` : ""}
              ORDER BY ra.created_at DESC, ra.id DESC LIMIT ${READER_SEARCH.annotations + 1}) listed
       JOIN users author ON author.id = listed.created_by_user_id
       ${SAID}
      ORDER BY listed.created_at DESC, listed.id DESC`, values);
  const shown = rows.slice(0, READER_SEARCH.annotations), last = shown.at(-1), readable = await readableDocuments(db, identity, shown);
  // Notes say themselves who finds them. A quote they refer to is not in them; it is found above.
  const notes = after ? [] : (await new PgKnowledgeRepository(db).listNotes(identity, {
    projectId: typeof project === "string" ? project : null, collectionId: null, collectionIds: null, status: "active", limit: READER_SEARCH.notes + 1, offset: 0, q: words,
  })).items as { id: string; title: string; updated_at: unknown }[];
  return {
    annotations: shown.flatMap((row) => {
      const document = readable.get(documentKey(row));
      if (!document) return [];
      return [{ ...listedAnnotation(identity, row, document), document_title: document.title,
        matched_comment: row.in_quote || row.matched_comment === null ? null : cutText(row.matched_comment, READING_NOTE_LIST_TEXT) }];
    }),
    notes: notes.slice(0, READER_SEARCH.notes).map((note) => ({ id: note.id, title: note.title, updated_at: dateIso(note.updated_at)!, open_path: `/knowledge/notes/${encodeURIComponent(note.id)}` })),
    more_notes: notes.length > READER_SEARCH.notes,
    next_cursor: rows.length > READER_SEARCH.annotations && last ? await sealPlace(config, list, { at: last.place, id: last.id }) : null,
  };
}
