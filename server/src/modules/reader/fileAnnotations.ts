import { randomUUID } from "node:crypto";
import { cutText } from "@rainver/reader-document";
import {
  READER_FILE_ANNOTATION_PAGE, READER_FILE_LIST_QUOTE,
  type PdfAnchor, type ReaderFileAnnotation, type ReaderFileAnnotationCreate, type ReaderFileAnnotationDetail, type ReaderFileAnnotationPage,
} from "@rainver/protocol";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";
import { readableVersions } from "../files/index.js";
import { dateIso, HttpError, withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { canShareAnnotations, holdFileVersion, readableFileVersion } from "./fileVersions.js";
import { checkedPdfAnchor } from "./pdfAnchor.js";
import { originOf, type AgentMark } from "./origin.js";
import { PgCommentRepository } from "./repository.js";
import { bookmarkCommentRefused } from "./writeAuthority.js";

export { cutText };

/** The person's level on an annotation, oversight included as the Space sets it: it opens other people's to a reader of the version. */
const levelSql = (alias: string, user: string) =>
  contentAccessLevelSql({ definition: contentResourceDefinition("reader_annotation")!, alias, userExpr: user });
/** Those of one version that the person may read in full. */
const fullSql = (alias: string, user: string) => `${alias}.status = 'active' AND ${contentReadSql("reader_annotation", alias, user)} AND ${levelSql(alias, user)} = 'full'`;

interface AnnotationRow {
  id: string;
  revision: number;
  annotation_type: ReaderFileAnnotation["annotation_type"];
  color: ReaderFileAnnotation["color"];
  label: string | null;
  parts: PdfAnchor["parts"];
  /** A little more than a list row shows, or all of it. */
  quote_text: string;
  visibility: string;
  origin: ReaderFileAnnotation["origin"];
  created_by_user_id: string;
  display_name: string;
  page_index: number;
  sort_offset: number;
  sort_top: number;
  created_at: unknown;
  updated_at: unknown;
}

const columns = (quote: string) => `ra.id, ra.revision, ra.annotation_type, ra.color, ra.label, ra.anchor_json->'parts' AS parts, ${quote} AS quote_text, ra.visibility, ra.origin,
  ra.created_by_user_id, author.display_name, ra.page_index, ra.sort_offset, ra.sort_top, ra.created_at, ra.updated_at`;

type Comments = Map<string, ReaderFileAnnotation["comments"]>;

async function commentsOf(db: Queryable, spaceId: string, ids: readonly string[]): Promise<Comments> {
  if (!ids.length) return new Map();
  return new Map((await db.query<{ annotation_id: string; count: string; open: boolean }>(
    `SELECT thread.annotation_id, count(*) AS count, bool_or(thread.status = 'open') AS open
       FROM reader_comment_threads thread JOIN reader_comments comment ON comment.thread_id = thread.id AND comment.space_id = thread.space_id AND comment.status = 'active'
      WHERE thread.space_id = $1 AND thread.annotation_id = ANY($2::varchar[]) AND thread.status <> 'archived'
      GROUP BY thread.annotation_id`, [spaceId, ids])).rows.map((row) => [row.annotation_id, { count: Number(row.count), open: row.open }]));
}

function listed(row: AnnotationRow, userId: string, comments: Comments): ReaderFileAnnotation {
  const quote = cutText(row.quote_text, READER_FILE_LIST_QUOTE);
  return {
    id: row.id, revision: row.revision, annotation_type: row.annotation_type, color: row.color, label: row.label,
    parts: row.parts.map(({ page_index, page_label, rects }) => ({ page_index, page_label, rects })),
    order: [row.sort_offset, row.sort_top],
    quote, quote_truncated: quote.length < row.quote_text.length,
    shared: row.visibility !== "private", is_mine: row.created_by_user_id === userId,
    author: { user_id: row.created_by_user_id, display_name: row.display_name }, origin: row.origin,
    comments: comments.get(row.id) ?? { count: 0, open: false },
    created_at: dateIso(row.created_at)!, updated_at: dateIso(row.updated_at)!,
  };
}

type Query = Readonly<Record<string, string | string[] | undefined>>;
interface PageRange { from: number; to: number }
type Place = [page: number, offset: number, top: number, id: string];

const invalid = (message: string, code: string) => new HttpError(422, message, { detail: message, code });
const LAST_PAGE = 100_000;

/** One-based and inclusive, as a person counts pages. */
function pagesOf(value: Query[string]): PageRange | null {
  if (value === undefined) return null;
  const match = typeof value === "string" ? /^(\d{1,6})-(\d{1,6})$/.exec(value) : null;
  const from = Number(match?.[1]), to = Number(match?.[2]);
  if (!match || from < 1 || from > to || to > LAST_PAGE) throw invalid("pages is <from>-<to>, counted from 1", "pages_invalid");
  return { from, to };
}

function limitOf(value: Query[string]): number {
  if (value === undefined) return READER_FILE_ANNOTATION_PAGE.default;
  const limit = typeof value === "string" && /^\d{1,3}$/.test(value) ? Number(value) : 0;
  if (limit < 1 || limit > READER_FILE_ANNOTATION_PAGE.max) throw invalid(`limit is a number from 1 to ${READER_FILE_ANNOTATION_PAGE.max}`, "limit_invalid");
  return limit;
}

const pagesKey = (pages: PageRange | null) => pages ? `${pages.from}-${pages.to}` : "";
const cursorOf = (pages: PageRange | null, row: AnnotationRow) =>
  Buffer.from(JSON.stringify([pagesKey(pages), row.page_index, row.sort_offset, row.sort_top, row.id])).toString("base64url");

/** The order key after which the next page begins; only with the same `pages`. */
function placeOf(cursor: Query[string], pages: PageRange | null): Place | null {
  if (cursor === undefined) return null;
  let value: unknown;
  // One that was sent twice is a list and none of the two.
  try { value = typeof cursor === "string" ? JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) : null; } catch { /* Refused below. */ }
  const [madeFor, page, offset, top, id] = Array.isArray(value) && value.length === 5 ? value as unknown[] : [];
  const whole = (each: unknown) => Number.isInteger(each) && (each as number) >= 0 && (each as number) <= 2_147_483_647;
  if (madeFor !== pagesKey(pages) || ![page, offset, top].every(whole) || typeof id !== "string" || !/^[\w-]{1,36}$/.test(id)) {
    throw invalid("The list position is not valid", "cursor_invalid");
  }
  return [page, offset, top, id] as Place;
}

/** Annotations on the pages of one version of a PDF. Every read and write passes that version's gate for the person alone first. */
export class PgFileAnnotationRepository {
  constructor(private readonly db: Queryable) {}

  async list(identity: SpaceUserIdentity, versionId: string, query: Query): Promise<ReaderFileAnnotationPage> {
    const version = await readableFileVersion(this.db, identity, versionId);
    const pages = pagesOf(query.pages), limit = limitOf(query.limit), after = placeOf(query.cursor, pages);
    const values: unknown[] = [identity.spaceId, versionId, identity.userId];
    const bind = (value: unknown) => `$${values.push(value)}`;
    // Parts are on consecutive pages, so what reaches into the range from before it starts on the page just before.
    const range = pages ? `AND ra.page_index BETWEEN ${bind(pages.from - 2)} AND ${bind(pages.to - 1)}
          AND (ra.page_index >= ${bind(pages.from - 1)} OR jsonb_array_length(ra.anchor_json->'parts') = 2)` : "";
    const behind = after ? `AND (ra.page_index, ra.sort_offset, ra.sort_top, ra.id) > (${bind(after[0])}::int, ${bind(after[1])}::int, ${bind(after[2])}::int, ${bind(after[3])}::varchar)` : "";
    const { rows } = await this.db.query<AnnotationRow>(
      `SELECT ${columns(`left(ra.quote_text, ${READER_FILE_LIST_QUOTE + 1})`)}
         FROM reader_annotations ra JOIN users author ON author.id = ra.created_by_user_id
        WHERE ra.space_id = $1 AND ra.file_version_id = $2 AND ${fullSql("ra", "$3")} ${range} ${behind}
        ORDER BY ra.page_index, ra.sort_offset, ra.sort_top, ra.id LIMIT ${limit + 1}`, values);
    const shown = rows.slice(0, limit), comments = await commentsOf(this.db, identity.spaceId, shown.map((row) => row.id));
    return {
      document: {
        file_id: version.file_id, version_id: version.version_id, ordinal: version.ordinal, is_latest: version.is_latest,
        open_path: version.uses[0]!.open_path, can_share: canShareAnnotations(version),
      },
      items: shown.map((row) => listed(row, identity.userId, comments)),
      next_cursor: rows.length > limit ? cursorOf(pages, shown.at(-1)!) : null,
      summary: after ? null : await this.summary(identity, version.file_id, versionId),
    };
  }

  private async summary(identity: SpaceUserIdentity, fileId: string, versionId: string): Promise<ReaderFileAnnotationPage["summary"]> {
    const versions = await readableVersions(this.db, { ...identity, includeOversight: false }, fileId);
    const counts = new Map((await this.db.query<{ version_id: string; readable: string; withheld: string }>(
      `SELECT ra.file_version_id AS version_id, count(*) FILTER (WHERE ${levelSql("ra", "$3")} = 'full') AS readable,
              count(*) FILTER (WHERE ${levelSql("ra", "$3")} <> 'full') AS withheld
         FROM reader_annotations ra
        WHERE ra.space_id = $1 AND ra.file_version_id = ANY($2::varchar[]) AND ra.status = 'active' AND ${contentReadSql("reader_annotation", "ra", "$3")}
        GROUP BY ra.file_version_id`,
      [identity.spaceId, [...new Set([versionId, ...versions.map((version) => version.version_id)])], identity.userId])).rows
      .map((row) => [row.version_id, { readable: Number(row.readable), withheld: Number(row.withheld) }]));
    return {
      total: counts.get(versionId)?.readable ?? 0,
      withheld_count: counts.get(versionId)?.withheld ?? 0,
      other_versions: versions.flatMap((version) => {
        const count = counts.get(version.version_id)?.readable ?? 0;
        return version.version_id !== versionId && count ? [{ ...version, count }] : [];
      }),
    };
  }

  async get(identity: SpaceUserIdentity, versionId: string, annotationId: string): Promise<ReaderFileAnnotationDetail> {
    await readableFileVersion(this.db, identity, versionId);
    const row = (await this.db.query<AnnotationRow & { anchor: PdfAnchor }>(
      `SELECT ${columns("ra.quote_text")}, ra.anchor_json AS anchor
         FROM reader_annotations ra JOIN users author ON author.id = ra.created_by_user_id
        WHERE ra.space_id = $1 AND ra.file_version_id = $2 AND ra.id = $4 AND ${fullSql("ra", "$3")}`,
      [identity.spaceId, versionId, identity.userId, annotationId])).rows[0];
    if (!row) throw new HttpError(404, "Annotation not found");
    return { ...listed(row, identity.userId, await commentsOf(this.db, identity.spaceId, [row.id])), anchor: row.anchor, quote_text: row.quote_text };
  }

  /**
   * Private, in the Project of the file. A bookmark the person has on that page already is given back as it is. `agent`: the
   * Run that wrote it for the person, and `verified` when the server took the place from the PDF itself.
   */
  async create(identity: SpaceUserIdentity, input: ReaderFileAnnotationCreate, by: { agent?: AgentMark; verified?: boolean } = {}): Promise<{ id: string }> {
    return withQueryableTransaction(this.db, async (tx) => {
      const version = await holdFileVersion(tx, identity, input.document_id);
      if (input.comment && input.annotation_type === "bookmark") throw bookmarkCommentRefused();
      const { anchor, quoteText, order } = checkedPdfAnchor(input.annotation_type, input.anchor);
      const id = randomUUID(), owner = [identity.spaceId, input.document_id, identity.userId, order.page_index];
      const written = await tx.query(
        `INSERT INTO reader_annotations (id, space_id, project_id, document_type, document_id, annotation_type, quote_text, anchor_json, color, label, visibility,
                                         access_level, status, anchor_state, created_by_user_id, owner_user_id, page_index, sort_offset, sort_top, created_at, updated_at, origin, origin_run_id)
         VALUES ($5, $1, $6, 'file_version', $2, $7, $8, $9::jsonb, $10, $11, 'private', 'full', 'active', $14, $3, $3, $4, $12, $13, now(), now(), $15, $16)
         ON CONFLICT (file_version_id, created_by_user_id, page_index) WHERE annotation_type = 'bookmark' AND status = 'active' AND file_version_id IS NOT NULL DO NOTHING`,
        [...owner, id, version.project_id, input.annotation_type, quoteText, JSON.stringify(anchor), input.color ?? "yellow", input.label?.trim() || null,
          order.sort_offset, order.sort_top, by.verified ? "verified" : "unverified", ...originOf(by.agent)]);
      if (!written.rowCount) {
        const existing = (await tx.query<{ id: string }>(
          `SELECT id FROM reader_annotations
            WHERE space_id = $1 AND file_version_id = $2 AND created_by_user_id = $3 AND page_index = $4 AND annotation_type = 'bookmark' AND status = 'active'`, owner)).rows[0];
        if (!existing) throw new HttpError(409, "The bookmark changed meanwhile; try again");
        return existing;
      }
      if (input.comment) await new PgCommentRepository(tx).createComment(identity, id, input.comment, by.agent);
      return { id };
    });
  }
}
