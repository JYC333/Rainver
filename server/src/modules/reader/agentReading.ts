import type { AgentAnnotation, ReaderOrigin } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { recordAgentDataRead } from "../contentAccess/agentReads.js";
import { readableVersions, sealPlace } from "../files/index.js";
import { dateIso, dbPool, HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { OperationReleaseRefusal, OperationUnkeptRefusal } from "../systemActions/operations/errors.js";
import { cutText } from "./fileAnnotations.js";
import { readableFileVersion } from "./fileVersions.js";
import { readingExcerptQuotes, type ExcerptQuote } from "./noteExcerpts.js";
import { proveAnnotations, worthProvingSql } from "./quoteProof.js";
import { GATHERED, sealedPlace } from "./readingNotes.js";

/*
 * The one door by which annotations of a PDF reach a model. Every read here
 * answers for the person alone and gives only what the server proved to be in
 * the PDF. `releaseAnnotations` asks all of it again, holds the annotations and
 * records them, in the transaction before the answer leaves; the setting of
 * the Space is asked there by the caller (`AgentTurns.release`).
 */

const PAGE = 50, QUOTE = 2_000, COMMENT = 1_000, COMMENTS = 10;
/** Characters of quotes and comments in one answer, which ends early rather than flood a model's context. */
const ANSWER = 60_000;

/** `shared`: only what everybody in the Project reads, because others read the conversation. */
export interface ReadsFor { shared: boolean }
const within = ({ shared }: ReadsFor) => shared ? "AND ra.visibility = 'space_shared'" : "";

interface Row {
  id: string; annotation_type: string; quote_text: string; label: string | null; color: string | null; page_index: number; page_label: string | null;
  visibility: string; origin: ReaderOrigin; created_by_user_id: string; display_name: string; anchor_state: string; provable: boolean; sort_offset: number; sort_top: number; created_at: unknown;
}
/** An answer may end at an annotation that it leaves out, of which a model is told nothing, so the place is sealed. */
const listOf = (identity: SpaceUserIdentity, versionId: string, { shared }: ReadsFor) => ["agent-annotations", identity.spaceId, identity.userId, versionId, String(shared)];

/** The newest version of the file that the person reads. Its annotations are asked for; those of older versions stay in the app. */
export async function newestReadable(db: Queryable, identity: SpaceUserIdentity, fileId: string): Promise<string> {
  const [newest] = await readableVersions(db, { ...identity, includeOversight: false }, fileId);
  if (!newest) throw new HttpError(404, "Document not found");
  return newest.version_id;
}

/** What one answer looks at, proven or not, in the order of the pages. */
async function lookedAt(db: Queryable, config: ServerConfig, identity: SpaceUserIdentity, versionId: string, cursor: string | undefined, reads: ReadsFor): Promise<Row[]> {
  const after = await sealedPlace(config, listOf(identity, versionId, reads), cursor);
  return (await db.query<Row>(
    `SELECT ra.id, ra.annotation_type, left(ra.quote_text, ${QUOTE + 1}) AS quote_text, ra.label, ra.color, ra.page_index, ra.anchor_json #>> '{parts,0,page_label}' AS page_label, ra.visibility,
            ra.origin, ra.created_by_user_id, author.display_name, ra.anchor_state, ${worthProvingSql("ra")} AS provable, ra.sort_offset, ra.sort_top, ra.created_at
       FROM reader_annotations ra JOIN users author ON author.id = ra.created_by_user_id
      WHERE ${GATHERED} AND ra.file_version_id = $3 ${within(reads)}
        ${after ? "AND (ra.page_index, ra.sort_offset, ra.sort_top, ra.id) > ($4::int, $5::int, $6::int, $7::varchar)" : ""}
      ORDER BY ra.page_index, ra.sort_offset, ra.sort_top, ra.id LIMIT ${PAGE + 1}`,
    [identity.spaceId, identity.userId, versionId, ...(after ? [...after.at.split(",").map(Number), after.id] : [])])).rows;
}

/** Proves what this answer would look at. It reads the PDF, so it runs outside of any transaction. */
export async function proveForModel(config: ServerConfig, identity: SpaceUserIdentity, versionId: string, cursor: string | undefined, reads: ReadsFor): Promise<void> {
  const db = dbPool(config);
  await readableFileVersion(db, identity, versionId);
  const rows = (await lookedAt(db, config, identity, versionId, cursor, reads)).slice(0, PAGE);
  await proveAnnotations(db, config, identity.spaceId, versionId, rows.filter((row) => row.provable).map((row) => row.id));
}

/** `unproven`: how many of those looked at are left out, and nothing else of them. `provable`: whether an attempt to prove some is still to be made. */
export async function annotationsForModel(
  db: Queryable, config: ServerConfig, identity: SpaceUserIdentity, versionId: string, cursor: string | undefined, reads: ReadsFor,
): Promise<{ annotations: AgentAnnotation[]; unproven: number; provable: boolean; next_cursor: string | null }> {
  await readableFileVersion(db, identity, versionId);
  const rows = await lookedAt(db, config, identity, versionId, cursor, reads), page = rows.slice(0, PAGE);
  const said = await commentsOf(db, identity.spaceId, page.filter((row) => row.anchor_state === "verified").map((row) => row.id));
  const annotations: AgentAnnotation[] = [];
  let unproven = 0, room = ANSWER, last: Row | undefined;
  for (const row of page) {
    const quote = cutText(row.quote_text, QUOTE), comments = said.get(row.id) ?? { items: [], count: 0 };
    const size = quote.length + (row.label?.length ?? 0) + comments.items.reduce((sum, comment) => sum + comment.text.length, 0);
    if (row.anchor_state === "verified" && annotations.length && size > room) break;
    last = row;
    if (row.anchor_state !== "verified") { unproven += 1; continue; }
    room -= size;
    annotations.push({
      annotation_id: row.id, kind: row.annotation_type, page: row.page_index + 1, page_label: row.page_label, quote, quote_truncated: quote.length < row.quote_text.length,
      label: row.label, color: row.color, shared: row.visibility !== "private", author: row.created_by_user_id === identity.userId ? "me" : row.display_name, origin: row.origin,
      comments: comments.items.map(({ user_id: by, name, ...comment }) => ({ ...comment, author: by === identity.userId ? "me" : name })), comment_count: comments.count,
      created_at: dateIso(row.created_at)!,
    });
  }
  return {
    annotations, unproven, provable: page.some((row) => row.provable),
    next_cursor: last && (last !== page.at(-1) || rows.length > PAGE) ? await sealPlace(config, listOf(identity, versionId, reads), { at: [last.page_index, last.sort_offset, last.sort_top].join(","), id: last.id }) : null,
  };
}

interface Said { text: string; user_id: string; name: string; origin: ReaderOrigin; created_at: string }

/** The first comments of each annotation. */
async function commentsOf(db: Queryable, spaceId: string, ids: readonly string[]): Promise<Map<string, { items: Said[]; count: number }>> {
  const found = new Map<string, { items: Said[]; count: number }>();
  if (!ids.length) return found;
  const { rows } = await db.query<Omit<Said, "created_at"> & { annotation_id: string; created_at: unknown; count: number }>(
    `SELECT * FROM (
       SELECT thread.annotation_id, left(comment.body, ${COMMENT}) AS text, comment.created_by_user_id AS user_id, author.display_name AS name, comment.origin, comment.created_at, comment.id,
              row_number() OVER (PARTITION BY thread.annotation_id ORDER BY comment.created_at, comment.id) AS nth, (count(*) OVER (PARTITION BY thread.annotation_id))::int AS count
         FROM reader_comment_threads thread JOIN reader_comments comment ON comment.space_id = thread.space_id AND comment.thread_id = thread.id AND comment.status = 'active'
         JOIN users author ON author.id = comment.created_by_user_id
        WHERE thread.space_id = $1 AND thread.annotation_id = ANY($2::varchar[]) AND thread.status <> 'archived') said
      WHERE nth <= ${COMMENTS} ORDER BY annotation_id, nth`, [spaceId, ids]);
  for (const row of rows) {
    const of = found.get(row.annotation_id) ?? { items: [], count: row.count };
    of.items.push({ text: cutText(row.text, COMMENT), user_id: row.user_id, name: row.name, origin: row.origin, created_at: dateIso(row.created_at)! });
    found.set(row.annotation_id, of);
  }
  return found;
}

/** What the references of a Note stand for, for a model that reads for this person: by reference, only those it may have. */
export async function quotesForModel(db: Queryable, identity: SpaceUserIdentity, noteId: string): Promise<Map<string, ExcerptQuote>> {
  const quotes = await readingExcerptQuotes(db, identity, noteId, identity.spaceId);
  const { rows } = await db.query<{ id: string; quote_text: string }>(
    `SELECT ra.id, ra.quote_text FROM reader_annotations ra
      WHERE ${GATHERED} AND ra.file_version_id IS NOT NULL AND ra.anchor_state = 'verified' AND ra.id = ANY($3::varchar[])`,
    [identity.spaceId, identity.userId, quotes.map((quote) => quote.annotation_id)]);
  const proven = new Map(rows.map((row) => [row.id, row.quote_text]));
  return new Map(quotes.filter((quote) => proven.get(quote.annotation_id) === quote.quote_text).map((quote) => [quote.id, quote]));
}

/** Whose Run the annotations go to, and for whom. */
export interface ModelReader { identity: SpaceUserIdentity; runId: string; agentId: string | null; operation: string; personal: boolean }

const changed = () => new OperationReleaseRefusal(new OperationUnkeptRefusal(409, "reader", "Something about these annotations changed meanwhile. Read them again.", "reader_annotations_changed"));

/**
 * The last question before annotations leave for the model. It holds them as they are until the record of the release is
 * written: a narrowing holds them alone, so it either counts this Run or comes first and is seen here.
 */
export async function releaseAnnotations(audit: Queryable, reader: ModelReader, annotationIds: readonly string[], reads: ReadsFor): Promise<void> {
  const { identity } = reader, ids = [...new Set(annotationIds)].sort();
  if (!ids.length) return;
  const { rows } = await audit.query<{ version_id: string }>(
    `SELECT ra.file_version_id AS version_id FROM reader_annotations ra
      WHERE ${GATHERED} AND ra.id = ANY($3::varchar[]) AND ra.file_version_id IS NOT NULL AND ra.anchor_state = 'verified' ${within(reads)} ORDER BY ra.id FOR SHARE OF ra`,
    [identity.spaceId, identity.userId, ids]);
  if (rows.length !== ids.length) throw changed();
  for (const versionId of new Set(rows.map((row) => row.version_id))) {
    await readableFileVersion(audit, identity, versionId).catch((error: unknown) => { throw error instanceof HttpError && error.statusCode === 404 ? changed() : error; });
  }
  await recordAgentDataRead(audit, {
    spaceId: identity.spaceId, ownerUserId: identity.userId, runId: reader.runId, agentId: reader.agentId, actionId: reader.operation, resourceType: "reader_annotation", resourceIds: ids,
    dataClass: reader.personal ? "personal" : "non_sensitive", grantId: null,
  });
}
