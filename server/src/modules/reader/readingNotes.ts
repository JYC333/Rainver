import {
  READING_NOTE_ANNOTATION_PAGE, READING_NOTE_LIST_TEXT, READING_NOTES_PAGE, ReaderTargetTypeSchema,
  type ReadingNoteAnnotation, type ReadingNoteAnnotationPage, type ReadingNoteDocumentPage, type ReaderOrigin,
} from "@rainver/protocol";
import { contentFullReadSql, contentReadSql } from "../access/contentAccessSql.js";
import type { ServerConfig } from "../../config.js";
import { newestVersionSql, openPlace, sealPlace, type ListPlace } from "../files/index.js";
import { dateIso, HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { annotationPath, documentKey, readableDocuments, type DocumentRef, type DocumentType, type ReadableDocument } from "./documentAccess.js";
import { documentKeySql } from "./documentNotes.js";
import { cutText } from "./fileAnnotations.js";

/*
 * What a person marked and the notes they wrote, gathered by document. It is a
 * read and stores nothing; the note itself is the document note
 * (`documentNotes.ts`).
 */

export type Query = Readonly<Record<string, string | string[] | undefined>>;
export const invalid = (message: string, code: string) => new HttpError(422, message, { detail: message, code });

/** The person's own annotations and those shared in a Project they read, in full, as the person alone. `$1` is the Space, `$2` the person. */
export const GATHERED = `ra.space_id = $1 AND ra.status = 'active'
  AND (ra.created_by_user_id = $2 OR (ra.project_id IS NOT NULL AND ra.visibility <> 'private'))
  AND ${contentFullReadSql("reader_annotation", "ra", "$2", { includeOversight: false })}`;
/** Made when it is asked for: the operations load this file while `files` is still loading. */
const keySql = () => documentKeySql("ra.space_id", "ra.document_type", "ra.document_id");

function limitOf(value: Query[string], page: { default: number; max: number }): number {
  if (value === undefined) return page.default;
  const limit = typeof value === "string" && /^\d{1,3}$/.test(value) ? Number(value) : 0;
  if (limit < 1 || limit > page.max) throw invalid(`limit is a number from 1 to ${page.max}`, "limit_invalid");
  return limit;
}

const badCursor = () => invalid("The list position is not valid", "cursor_invalid");
/** Where a list goes on that leaves out rows after it found them. Such a row may be the last one, so the place is sealed. */
export async function sealedPlace(config: ServerConfig, list: readonly string[], cursor: Query[string]): Promise<ListPlace | null> {
  if (cursor === undefined) return null;
  const place = typeof cursor === "string" && cursor.length <= 200 ? await openPlace(config, list, cursor) : null;
  if (!place) throw badCursor();
  return place;
}

/** The place in a list of which nothing is left out. */
const cursorOf = (value: readonly (string | number)[]) => Buffer.from(JSON.stringify(value)).toString("base64url");
function placeOf<T extends readonly unknown[]>(cursor: Query[string], valid: (value: unknown[]) => boolean): T | null {
  if (cursor === undefined) return null;
  let value: unknown;
  try { value = typeof cursor === "string" ? JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) : null; } catch { /* Refused below. */ }
  if (!Array.isArray(value) || !valid(value)) throw badCursor();
  return value as unknown as T;
}
export const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0");

/** Reads for the person who asks, one Space at a time. */
export class ReadingNotes {
  constructor(private readonly db: Queryable, private readonly config: ServerConfig) {}

  /**
   * The one last annotated or written about first. The note is the one that `ReaderDocumentNotes` finds, when the person can
   * open it now; one they cannot open is not named, and starting to write says so. A document they can no longer open is left
   * out, so a page may end short and still go on.
   */
  async documents(identity: SpaceUserIdentity, query: Query): Promise<ReadingNoteDocumentPage> {
    const limit = limitOf(query.limit, READING_NOTES_PAGE);
    const list = ["reading-notes", identity.spaceId, identity.userId], after = await sealedPlace(this.config, list, query.cursor);
    const { rows } = await this.db.query<{
      key: string; at: string; document_type: DocumentType; document_id: string; count: number; last: string; note_id: string | null; note_space_id: string | null;
    }>(
      `WITH bound AS MATERIALIZED (
         SELECT b.document_type AS type, b.document_id AS id, b.note_id, b.note_space_id, b.created_at, b.id AS binding,
                ${documentKeySql("b.space_id", "b.document_type", "b.document_id")} AS key
           FROM reader_document_notes b WHERE b.space_id = $1 AND b.user_id = $2),
       noted AS MATERIALIZED (
         SELECT of.key, of.note_id, of.note_space_id, note.updated_at
           FROM (SELECT DISTINCT ON (key) key, note_id, note_space_id FROM bound ORDER BY key, type = 'file' DESC, created_at, binding) of
           JOIN space_objects note ON note.id = of.note_id AND note.space_id = of.note_space_id AND note.deleted_at IS NULL
          WHERE ${contentReadSql("space_object", "note", "$2")}),
       gathered AS MATERIALIZED (
         SELECT ra.document_type, ra.document_id, ra.created_at AS moment, 1 AS marked, ${keySql()} AS key FROM reader_annotations ra WHERE ${GATHERED}
         UNION ALL
         SELECT type, id, updated_at, 0, key FROM (
           SELECT CASE type WHEN 'file' THEN 'file_version' ELSE type END AS type, CASE type WHEN 'file' THEN ${newestVersionSql("bound.id")} ELSE id END AS id, noted.updated_at, key
             FROM bound JOIN noted USING (key)) written WHERE id IS NOT NULL),
       page AS (
         SELECT key, max(moment) AS at FROM gathered GROUP BY key
         ${after ? "HAVING (max(moment), key) < ($3::timestamp AT TIME ZONE 'UTC', $4)" : ""}
          ORDER BY at DESC, key DESC LIMIT ${limit + 1})
       SELECT key, (page.at AT TIME ZONE 'UTC')::text AS at, document_type, document_id, sum(marked)::int AS count, max(moment)::text AS last, noted.note_id, noted.note_space_id
         FROM page JOIN gathered USING (key) LEFT JOIN noted USING (key) GROUP BY key, page.at, document_type, document_id, noted.note_id, noted.note_space_id
        ORDER BY page.at DESC, key DESC, document_type, document_id`,
      [identity.spaceId, identity.userId, ...(after ? [after.at, after.id] : [])]);
    const keys = [...new Set(rows.map((row) => row.key))], shown = new Set(keys.slice(0, limit));
    const of = rows.filter((row) => shown.has(row.key));
    const readable = await readableDocuments(this.db, identity, of);
    const comments = await this.commentCounts(identity, [...readable.values()]);
    const last = of.at(-1);
    return {
      items: [...shown].flatMap((key) => {
        const documents = of.filter((row) => row.key === key && readable.has(documentKey(row)));
        if (!documents.length) return [];
        const marked = documents.filter((row) => row.count > 0), { note_id: note, note_space_id: noteSpace } = documents[0]!;
        const lead = leading((marked.length ? marked : documents).map((row) => readable.get(documentKey(row))!));
        return [{
          document_type: lead.document_type, document_id: lead.document_id, title: lead.title, open_path: lead.open_path, is_pdf: lead.document_type === "file_version",
          annotation_count: documents.reduce((sum, row) => sum + row.count, 0),
          comment_count: documents.reduce((sum, row) => sum + (comments.get(documentKey(row)) ?? 0), 0),
          last_activity_at: documents.map((row) => dateIso(row.last)!).reduce((a, b) => a > b ? a : b),
          note: note && noteSpace ? { id: note, space_id: noteSpace } : null,
        }];
      }),
      next_cursor: keys.length > limit && last ? await sealPlace(this.config, list, { at: last.at, id: last.key }) : null,
    };
  }

  private async commentCounts(identity: SpaceUserIdentity, documents: readonly DocumentRef[]): Promise<Map<string, number>> {
    if (!documents.length) return new Map();
    const { rows } = await this.db.query<DocumentRef & { count: number }>(
      `SELECT ra.document_type, ra.document_id, count(*)::int AS count
         FROM unnest($3::varchar[], $4::varchar[]) AS of(type, id)
         JOIN reader_annotations ra ON ra.space_id = $1 AND ra.document_type = of.type AND ra.document_id = of.id
         JOIN reader_comment_threads thread ON thread.space_id = ra.space_id AND thread.annotation_id = ra.id AND thread.status <> 'archived'
         JOIN reader_comments comment ON comment.space_id = ra.space_id AND comment.thread_id = thread.id AND comment.status = 'active'
        WHERE ${GATHERED} GROUP BY ra.document_type, ra.document_id`, [identity.spaceId, identity.userId, ...typesAndIds(documents)]);
    return new Map(rows.map((row) => [documentKey(row), row.count]));
  }

  /** Those of the one document that is named by any of its versions or texts: the pages first, then the texts, each in its own order. */
  async annotations(identity: SpaceUserIdentity, query: Query): Promise<ReadingNoteAnnotationPage> {
    const limit = limitOf(query.limit, READING_NOTE_ANNOTATION_PAGE), type = ReaderTargetTypeSchema.safeParse(query.document_type), id = query.document_id;
    if (!type.success || !text(id, 64)) throw invalid("document_type and document_id name a document", "document_invalid");
    const whole = (each: unknown) => Number.isInteger(each) && Math.abs(each as number) <= 2_147_483_647;
    const after = placeOf<[number, number, number, number, string]>(query.cursor, (value) => value.length === 5 && value.slice(0, 4).every(whole) && text(value[4], 36));
    // Which others are the same document is told only to who can read the one that is named.
    if (!(await readableDocuments(this.db, identity, [{ document_type: type.data, document_id: id }])).size) return { items: [], next_cursor: null };
    const { rows: documents } = await this.db.query<DocumentRef>(
      `SELECT DISTINCT ra.document_type, ra.document_id FROM reader_annotations ra
        WHERE ${GATHERED} AND ${keySql()} = (SELECT ${documentKeySql("$1", "of.type", "of.id")} FROM (VALUES ($3::text, $4::text)) AS of(type, id))`,
      [identity.spaceId, identity.userId, type.data, id]);
    const readable = await readableDocuments(this.db, identity, documents);
    if (!readable.size) return { items: [], next_cursor: null };
    const { rows } = await this.db.query<ListedRow & { in_text: number; at: number; line: number; top: number }>(
      `SELECT listed.*, author.display_name, said.count AS comment_count, said.first AS first_comment, said.first_origin
         FROM (SELECT ra.id, ra.space_id, ra.document_type, ra.document_id, ra.annotation_type, ra.color, ra.label, left(ra.quote_text, ${READING_NOTE_LIST_TEXT + 1}) AS quote_text, ra.page_index,
                      ra.anchor_json #>> '{parts,0,page_label}' AS page_label, ra.visibility, ra.origin, ra.created_by_user_id, ra.created_at,
                      (ra.page_index IS NULL)::int AS in_text, COALESCE(ra.page_index, ${TEXT_START}, 0) AS at, COALESCE(ra.sort_offset, 0) AS line, COALESCE(ra.sort_top, 0) AS top
                 FROM unnest($3::varchar[], $4::varchar[]) AS of(type, id)
                 JOIN reader_annotations ra ON ra.document_type = of.type AND ra.document_id = of.id
                WHERE ${GATHERED}) listed
         JOIN users author ON author.id = listed.created_by_user_id
         ${SAID}
        ${after ? "WHERE (in_text, at, line, top, listed.id) > ($5::int, $6::int, $7::int, $8::int, $9::varchar)" : ""}
        ORDER BY in_text, at, line, top, listed.id LIMIT ${limit + 1}`,
      [identity.spaceId, identity.userId, ...typesAndIds([...readable.values()]), ...(after ?? [])]);
    const shown = rows.slice(0, limit), last = shown.at(-1);
    return {
      items: shown.map((row) => listedAnnotation(identity, row, readable.get(documentKey(row))!)),
      next_cursor: rows.length > limit && last ? cursorOf([last.in_text, last.at, last.line, last.top, last.id]) : null,
    };
  }
}

/** The comments of `listed`, for a list. */
export const SAID = `LEFT JOIN LATERAL (
           SELECT count(*)::int AS count, (array_agg(left(comment.body, ${READING_NOTE_LIST_TEXT + 1}) ORDER BY comment.created_at, comment.id))[1] AS first,
                (array_agg(comment.origin ORDER BY comment.created_at, comment.id))[1] AS first_origin
             FROM reader_comment_threads thread JOIN reader_comments comment ON comment.space_id = thread.space_id AND comment.thread_id = thread.id AND comment.status = 'active'
            WHERE thread.space_id = listed.space_id AND thread.annotation_id = listed.id AND thread.status <> 'archived') said ON true`;

export interface ListedRow extends DocumentRef {
  id: string; annotation_type: string; color: string | null; label: string | null; quote_text: string; page_index: number | null; page_label: string | null;
  visibility: string; created_by_user_id: string; display_name: string; created_at: unknown; comment_count: number; first_comment: string | null;
  origin: ReaderOrigin; first_origin: ReaderOrigin | null;
}

/** An annotation in a list, on a document that the person can read. */
export function listedAnnotation(identity: SpaceUserIdentity, row: ListedRow, document: ReadableDocument): ReadingNoteAnnotation {
  const quote = cutText(row.quote_text, READING_NOTE_LIST_TEXT);
  return {
    id: row.id, document_type: row.document_type, document_id: row.document_id, annotation_type: row.annotation_type, color: row.color, label: row.label,
    quote, quote_truncated: quote.length < row.quote_text.length, page_index: row.page_index, page_label: row.page_label,
    earlier_version: document.version && !document.version.is_latest ? document.version.ordinal : null,
    shared: row.visibility !== "private", is_mine: row.created_by_user_id === identity.userId, author_name: row.display_name, origin: row.origin,
    comments: { count: row.comment_count, first: row.first_comment === null ? null : cutText(row.first_comment, READING_NOTE_LIST_TEXT), first_origin: row.first_origin },
    open_path: annotationPath(document, row.id), created_at: dateIso(row.created_at)!,
  };
}

/** Where a quote begins in a text; an anchor of an older shape has no such number. */
const TEXT_START = "CASE WHEN jsonb_typeof(ra.anchor_json #> '{text_range,start}') = 'number' THEN greatest(0, least(2147483647, (ra.anchor_json #>> '{text_range,start}')::numeric))::int END";

const typesAndIds = (documents: readonly DocumentRef[]) => [documents.map((each) => each.document_type), documents.map((each) => each.document_id)];

/** What a document is called and opens as: its newest readable version, else its text as it is now. */
const leading = (documents: readonly ReadableDocument[]): ReadableDocument => documents.reduce((best, each) => rank(each) > rank(best) ? each : best);
const rank = (document: ReadableDocument) => document.version ? 1 + document.version.ordinal : document.document_type === "source_item" ? 1 : 0;
