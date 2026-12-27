import { randomUUID } from "node:crypto";
import { READING_EXCERPT_LIMIT, type ReaderOrigin, type ReadingExcerpt, type ReadingExcerptList } from "@rainver/protocol";
import { readingExcerptIds } from "../knowledge/noteBlockReferences.js";
import { NoteMutationConflict } from "../knowledge/noteControlErrors.js";
import { PgKnowledgeRepository } from "../knowledge/repository.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { OperationRefusal } from "../systemActions/operations/errors.js";
import { annotationPath, documentKey, mayShareOriginal, pagePath, readableDocuments, type DocumentRef, type ReadableDocument } from "./documentAccess.js";
import { ReaderDocumentNotes } from "./documentNotes.js";
import { originOf, type AgentMark } from "./origin.js";
import { worthProvingSql } from "./quoteProof.js";
import { holdsDocument, lockReaderWriteTarget, noteProjectHeld } from "./writeAuthority.js";

/*
 * References to annotations in Notes, and to answers about a document. The Note body holds an id
 * (`readingExcerpt`); the quote is here, with the document it is from. Whoever
 * reads the Note asks `list` for what the ids stand for, and only `visibleTo`
 * decides that. Nothing else in the server delivers a quote from this table.
 */

interface ExcerptRow extends DocumentRef {
  id: string;
  created_by_user_id: string | null;
  document_space_id: string;
  /** Null for an answer. */
  annotation_id: string | null;
  annotation_type: string;
  color: string | null;
  quote_text: string;
  page_index: number | null;
  page_label: string | null;
  source_title: string;
  question: string | null;
  cited_pages: number[] | null;
  origin: ReaderOrigin;
  shared: boolean;
  plain: boolean;
}
export interface ExcerptTarget { id: string; note_id: string }
interface AddedTo { note: { id: string; space_id: string } }

const COLUMNS = `id, created_by_user_id, document_space_id, document_type, document_id, annotation_id, annotation_type, color, quote_text, page_index, page_label,
  source_title, question, cited_pages, origin, shared, plain`;
const notFound = () => new HttpError(404, "Quote not found");
const notAllowed = () => new OperationRefusal(422, "reader", "Only somebody who may share the original can share its words", { code: "excerpt_sharing_not_allowed" });

/** Who sees a reference: whoever put it there, who can read the original now, and with *Share excerpt* every reader of the Note. */
const visibleTo = (userId: string, row: ExcerptRow, original: ReadableDocument | undefined): boolean =>
  row.created_by_user_id === userId || original !== undefined || row.shared;

export class ReaderNoteExcerpts {
  constructor(private readonly db: Queryable) {}

  /** What the references of one Note stand for, for this reader of it. One they may not see says nothing but that it is there. */
  async list(identity: SpaceUserIdentity, noteId: string): Promise<ReadingExcerptList> {
    const note = await new PgKnowledgeRepository(this.db).getNote(identity, noteId);
    // A summary of a Note has no body, and so no references.
    if (!note || !note.content_json) throw new HttpError(404, "Note not found");
    const current = readingExcerptIds(note.content_json);
    // Whoever put a reference there can bring it back; for others one that was taken out is gone.
    const rows = (await this.db.query<ExcerptRow>(
      `SELECT ${COLUMNS} FROM reader_note_excerpts WHERE note_id = $1 AND note_space_id = $2 AND (created_by_user_id = $3 OR id = ANY($4::varchar[])) ORDER BY created_at, id`,
      [noteId, identity.spaceId, identity.userId, [...current]])).rows;
    const originals = await this.originals(identity.userId, rows), sharing = new Map<string, boolean>();
    const items: ReadingExcerpt[] = [];
    for (const row of rows) {
      const key = originalKey(row), original = originals.get(key);
      if (!visibleTo(identity.userId, row, original)) { items.push({ id: row.id, hidden: true }); continue; }
      if (original && !sharing.has(key)) sharing.set(key, await mayShareOriginal(this.db, { spaceId: row.document_space_id, userId: identity.userId }, row));
      items.push({
        id: row.id, hidden: false, annotation_type: row.annotation_type, origin: row.origin, question: row.question,
        cited_pages: (row.cited_pages ?? []).map((page) => ({ page_index: page, open_path: original ? inSpace(row, pagePath(original, page)) : null })),
        color: row.color, quote_text: row.quote_text, page_index: row.page_index, page_label: row.page_label,
        source_title: row.source_title, shared: row.shared, plain: row.plain,
        open_path: original ? inSpace(row, row.annotation_id ? annotationPath(original, row.annotation_id) : original.open_path) : null,
        can_share: sharing.get(key) ?? false,
      });
    }
    return { items };
  }

  /** The originals that the person can read now, by `originalKey`. Each Space's own gate says no to who is not in it. */
  private async originals(userId: string, rows: readonly ExcerptRow[]): Promise<Map<string, ReadableDocument>> {
    const found = new Map<string, ReadableDocument>();
    for (const spaceId of new Set(rows.map((row) => row.document_space_id))) {
      const documents = await readableDocuments(this.db, { spaceId, userId }, rows.filter((row) => row.document_space_id === spaceId));
      for (const [key, document] of documents) found.set(`${spaceId}:${key}`, document);
    }
    return found;
  }

  /**
   * Puts a reference to the annotation at the end of the person's note of its document, which is created when there is
   * none. The caller holds the annotation and its document, both read in full. One that the note names already is left.
   */
  async add(identity: SpaceUserIdentity, annotationId: string, title?: string, agent?: AgentMark): Promise<AddedTo> {
    const annotation = (await this.db.query<DocumentRef & { annotation_type: string; color: string | null; quote_text: string; page_index: number | null; page_label: string | null }>(
      `SELECT document_type, document_id, annotation_type, color, quote_text, page_index, anchor_json #>> '{parts,0,page_label}' AS page_label
         FROM reader_annotations WHERE space_id = $1 AND id = $2 AND status = 'active'`, [identity.spaceId, annotationId])).rows[0];
    const original = annotation && (await readableDocuments(this.db, identity, [annotation])).get(documentKey(annotation));
    if (!original) throw new HttpError(404, "Annotation not found");
    return this.append(identity, original, { ...annotation, annotation_id: annotationId, question: null, cited_pages: null }, title, agent);
  }

  /** Puts an answer about the document there. The caller holds the document, read in full, and vouches for the Run that gave the answer. */
  async addAnswer(identity: SpaceUserIdentity, document: DocumentRef, answer: { question: string; text: string; pages: number[] }, agent: AgentMark, title?: string): Promise<AddedTo> {
    const original = (await readableDocuments(this.db, identity, [document])).get(documentKey(document));
    if (!original) throw new HttpError(404, "Document not found");
    return this.append(identity, original, {
      annotation_id: null, annotation_type: "answer", color: null, quote_text: answer.text, page_index: null, page_label: null, question: answer.question, cited_pages: answer.pages,
    }, title, agent);
  }

  private async append(
    identity: SpaceUserIdentity, original: ReadableDocument,
    of: Pick<ExcerptRow, "annotation_id" | "annotation_type" | "color" | "quote_text" | "page_index" | "page_label" | "question" | "cited_pages">, title: string | undefined, agent: AgentMark | undefined,
  ): Promise<AddedTo> {
    const { note } = await new ReaderDocumentNotes(this.db).create(identity, original.document_type, original.document_id, title ? { title } : {});
    const writer = { spaceId: note.space_id, userId: identity.userId }, notes = new PgKnowledgeRepository(this.db);
    const held = await held409(notes.holdNoteBody(writer, note.id, noteProjectHeld(this.db, note.id))), named = [...readingExcerptIds(held.doc)];
    // What was taken out of the body takes no room; its row stays for whoever brings it back.
    const counted = (await this.db.query<{ total: number; there: boolean }>(
      `SELECT count(*)::int AS total, COALESCE(bool_or(annotation_id = $3), false) AS there
         FROM reader_note_excerpts WHERE note_id = $1 AND note_space_id = $2 AND id = ANY($4::varchar[])`, [note.id, note.space_id, of.annotation_id, named])).rows[0]!;
    if (counted.there) return { note };
    if (counted.total >= READING_EXCERPT_LIMIT) throw new OperationRefusal(422, "reader", "The note has no room for another quote", { code: "excerpt_limit" });
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO reader_note_excerpts (id, note_id, note_space_id, created_by_user_id, document_space_id, document_type, document_id, annotation_id, annotation_type, color,
                                         quote_text, page_index, page_label, source_title, question, cited_pages, origin, origin_run_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, now(), now())`,
      [id, note.id, note.space_id, identity.userId, identity.spaceId, original.document_type, original.document_id, of.annotation_id, of.annotation_type, of.color,
        of.quote_text, of.page_index, of.page_label, original.title, of.question, of.cited_pages, ...originOf(agent)]);
    await notes.appendReadingExcerpt(writer, note.id, held, id, agent && { runId: note.space_id === identity.spaceId ? agent.runId : null });
    return { note };
  }

  /** The Note of a reference. An identity, not a permission. */
  async target(spaceId: string, excerptId: string): Promise<ExcerptTarget | null> {
    return (await this.db.query<ExcerptTarget>("SELECT id, note_id FROM reader_note_excerpts WHERE id = $1 AND note_space_id = $2", [excerptId, spaceId])).rows[0] ?? null;
  }

  /**
   * Holds a reference for a change: the Note's Project, the original, when the person may share it, then the Note, which they
   * must be able to write, then the row. What they may not see they do not find. Whoever may not share the original goes on
   * without it, so that they can still take back what they shared; `mayShare` then says no more than that.
   */
  async hold(identity: SpaceUserIdentity, target: ExcerptTarget): Promise<void> {
    const row = await this.row(target), withOriginal = row !== null && await this.sharable(identity.userId, row);
    if (withOriginal) {
      await lockReaderWriteTarget(this.db, { spaceId: row.document_space_id, userId: identity.userId }, { document_type: row.document_type, document_id: row.document_id },
        undefined, { note_id: target.note_id, note_space_id: identity.spaceId });
    }
    await held409(new PgKnowledgeRepository(this.db).authorizeNoteControl(identity, target.note_id, withOriginal ? noteProjectHeld(this.db, target.note_id) : undefined));
    const held = await this.row(target, "FOR UPDATE");
    if (!held || !visibleTo(identity.userId, held, (await this.originals(identity.userId, [held])).get(originalKey(held)))) throw notFound();
  }

  /** The caller holds the reference. */
  async share(identity: SpaceUserIdentity, target: ExcerptTarget, shared: boolean): Promise<void> {
    const row = await this.row(target);
    if (!row) throw notFound();
    if (shared && !await this.mayShare(identity.userId, row)) throw notAllowed();
    if (row.shared !== shared) await this.db.query("UPDATE reader_note_excerpts SET shared = $2, updated_at = now() WHERE id = $1", [row.id, shared]);
  }

  /** The caller holds the reference. `text`: the editor may write the words into the body. `marked`: they stay here. */
  async convert(identity: SpaceUserIdentity, target: ExcerptTarget): Promise<"text" | "marked"> {
    const row = await this.row(target);
    if (!row) throw notFound();
    if (await this.mayShare(identity.userId, row)) return "text";
    if (!row.plain) await this.db.query("UPDATE reader_note_excerpts SET plain = true, updated_at = now() WHERE id = $1", [row.id]);
    return "marked";
  }

  private async row(target: ExcerptTarget, lock: "" | "FOR UPDATE" = ""): Promise<ExcerptRow | null> {
    return (await this.db.query<ExcerptRow>(`SELECT ${COLUMNS} FROM reader_note_excerpts WHERE id = $1 AND note_id = $2 ${lock}`, [target.id, target.note_id])).rows[0] ?? null;
  }
  /** Whether the person may share the original while the write lasts. Who came to that right only after `hold` asked does not have it held, and tries again. */
  private async mayShare(userId: string, row: ExcerptRow): Promise<boolean> {
    if (!await this.sharable(userId, row)) return false;
    if (!holdsDocument(this.db, row.document_space_id, row.document_type, row.document_id)) {
      throw new HttpError(409, "Access to the original changed meanwhile; try again", { code: "operation_conflict" });
    }
    return true;
  }
  private sharable(userId: string, row: ExcerptRow): Promise<boolean> {
    return mayShareOriginal(this.db, { spaceId: row.document_space_id, userId }, row);
  }
}

export interface ExcerptQuote { id: string; annotation_id: string; quote_text: string; page_index: number | null; page_label: string | null; source_title: string }

/**
 * The references of a Note to annotations of this Space whose original the person reads now, for a model that reads for
 * them. The door to the model decides about each (`agentReading.ts`). The caller asked the Note's gate.
 */
export async function readingExcerptQuotes(db: Queryable, identity: SpaceUserIdentity, noteId: string, spaceId: string): Promise<ExcerptQuote[]> {
  const { rows } = await db.query<ExcerptRow & { annotation_id: string }>(
    `SELECT ${COLUMNS} FROM reader_note_excerpts WHERE note_id = $1 AND document_space_id = $2 AND document_type = 'file_version' AND annotation_id IS NOT NULL ORDER BY created_at, id`, [noteId, spaceId]);
  const readable = await readableDocuments(db, { spaceId, userId: identity.userId }, rows);
  return rows.filter((row) => visibleTo(identity.userId, row, readable.get(documentKey(row))) && readable.has(documentKey(row)))
    .map(({ id, annotation_id, quote_text, page_index, page_label, source_title }) => ({ id, annotation_id, quote_text, page_index, page_label, source_title }));
}

/** The annotations a Note refers to that are worth an attempt to prove: on documents the person reads now, because the quotes of others are left out whatever they say. */
export async function provableExcerptAnnotations(db: Queryable, identity: SpaceUserIdentity, noteId: string): Promise<{ annotation_id: string; version_id: string }[]> {
  const { rows } = await db.query<{ annotation_id: string; version_id: string }>(
    `SELECT DISTINCT ra.id AS annotation_id, ra.file_version_id AS version_id FROM reader_note_excerpts excerpt JOIN reader_annotations ra ON ra.id = excerpt.annotation_id AND ra.space_id = $2
      WHERE excerpt.note_id = $1 AND excerpt.document_space_id = $2 AND ra.file_version_id IS NOT NULL AND ra.status = 'active' AND ${worthProvingSql("ra")}`, [noteId, identity.spaceId]);
  if (!rows.length) return rows;
  const readable = new Set([...(await readableDocuments(db, identity, rows.map((each) => ({ document_type: "file_version", document_id: each.version_id })))).values()].map((each) => each.document_id));
  return rows.filter((each) => readable.has(each.version_id));
}

const inSpace = (row: ExcerptRow, path: string | null) => path && `/spaces/${encodeURIComponent(row.document_space_id)}${path}`;
const originalKey = (row: DocumentRef & { document_space_id: string }) => `${row.document_space_id}:${documentKey(row)}`;

/** A Note that changed while it was waited for. */
export async function held409<T>(work: Promise<T>): Promise<T> {
  try { return await work; }
  catch (error) { if (error instanceof NoteMutationConflict) throw new HttpError(409, "The note changed meanwhile; try again"); throw error; }
}
