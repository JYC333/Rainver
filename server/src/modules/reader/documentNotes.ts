import { lockReaderWriteTarget, type NoteRef } from './writeAuthority.js';
import { resolveContentCreationContext } from "../access/creationContext.js";
import { ReaderDocumentNoteCreateSchema } from "@rainver/protocol";
import { randomUUID } from "node:crypto";
import { HttpError, withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { PgKnowledgeRepository } from "../knowledge/repository.js";
import { documentFileSql, documentKeys } from "../files/index.js";
import { readableFileVersion } from "./fileVersions.js";
import { assertDocumentReadable } from "./documentAccess.js";

interface Key { type: string; id: string }
/**
 * What a document's note may be bound to. A PDF and the text of a Source item
 * that shows it are one document: its file, with every item that shows or ever
 * showed it, and every retained version of their text. Nobody is told which
 * those are; a binding is the person's own.
 */
async function keysOf(db: Queryable, spaceId: string, type: string, id: string): Promise<Key[]> {
  const item = type === "source_item" ? id : type === "source_snapshot"
    ? (await db.query<{ id: string | null }>("SELECT source_item_id AS id FROM source_snapshots WHERE space_id = $1 AND id = $2", [spaceId, id])).rows[0]?.id : null;
  const file = type === "file_version" ? await documentKeys(db, spaceId, { version_id: id })
    : item ? await documentKeys(db, spaceId, { source_item_id: item }) : null;
  const items = file ? file.source_item_ids : item ? [item] : [];
  if (!file && !items.length) return [{ type, id }];
  const snapshots = (await db.query<{ id: string }>("SELECT id FROM source_snapshots WHERE space_id = $1 AND source_item_id = ANY($2::varchar[]) ORDER BY id", [spaceId, items])).rows;
  return [...(file ? [{ type: "file", id: file.file_id }] : []), ...items.map((each) => ({ type: "source_item", id: each })),
    ...snapshots.map((snapshot) => ({ type: "source_snapshot", id: snapshot.id }))];
}

/**
 * SQL: the one key of a document that `type` and `id` name, the same for all that
 * `keysOf` puts together: its file, else its Source item, else itself. Also of a
 * binding, whose type may be `file`.
 */
export const documentKeySql = (space: string, type: string, id: string): string => {
  const item = `(CASE ${type} WHEN 'source_item' THEN ${id} WHEN 'source_snapshot' THEN (SELECT snap.source_item_id FROM source_snapshots snap WHERE snap.space_id = ${space} AND snap.id = ${id}) END)`;
  return `COALESCE('file:' || CASE WHEN ${type} = 'file' THEN ${id} ELSE ${documentFileSql(space, { version: `(CASE WHEN ${type} = 'file_version' THEN ${id} END)`, item })} END,
    'source_item:' || ${item}, ${type} || ':' || ${id})`;
};

const BOUND = `FROM reader_document_notes bound JOIN unnest($3::varchar[], $4::varchar[]) AS key(type, id) ON key.type = bound.document_type AND key.id = bound.document_id
  WHERE bound.space_id = $1 AND bound.user_id = $2`;
const boundValues = (identity: SpaceUserIdentity, keys: readonly Key[]) => [identity.spaceId, identity.userId, keys.map((key) => key.type), keys.map((key) => key.id)];

/** An association, not a second note store. Always gated by both document and
 * canonical Note access. No article text/title or annotation is copied. */
export class ReaderDocumentNotes {
  constructor(private readonly db: Queryable) {}
  /** `logRead: false` where nothing may be written; the caller records the read of the Note then. */
  async get(identity: SpaceUserIdentity, documentType: string, documentId: string, options: { logRead?: boolean } = {}) {
    await assertDocumentReadable(this.db, identity, documentType, documentId);
    return this.noteOf(identity, await keysOf(this.db, identity.spaceId, documentType, documentId), options);
  }
  /** The Note that is bound to the document for the person. An identity for the locks of a write, not a permission. */
  async bound(identity: SpaceUserIdentity, documentType: string, documentId: string): Promise<NoteRef | null> {
    return this.bindingOf(identity, await keysOf(this.db, identity.spaceId, documentType, documentId));
  }
  /** Always the same one when several are bound: the file's, then the one bound first. It never falls through to another. */
  private async bindingOf(identity: SpaceUserIdentity, keys: readonly Key[]): Promise<NoteRef | null> {
    return (await this.db.query<NoteRef>(
      `SELECT bound.note_id, bound.note_space_id ${BOUND} ORDER BY bound.document_type = 'file' DESC, bound.created_at, bound.id LIMIT 1`, boundValues(identity, keys))).rows[0] ?? null;
  }
  private async noteOf(identity: SpaceUserIdentity, keys: readonly Key[], options: { logRead?: boolean } = {}) {
    const row = await this.bindingOf(identity, keys);
    if (!row) return { note: null };
    const note = await this.readNote(identity, row, options);
    if (!note) throw new HttpError(409, "Your document note is unavailable. Restore its access in Notes before continuing.");
    return { note: { id: String(note.id), space_id: row.note_space_id, status: String(note.status) } };
  }
  private readNote(identity: SpaceUserIdentity, bound: NoteRef, options: { logRead?: boolean } = {}) {
    return new PgKnowledgeRepository(this.db).getNote({ spaceId: bound.note_space_id, userId: identity.userId }, bound.note_id, options);
  }
  /** Whether this Note is bound to the document for the person, who can read it now. The caller asked the document's gate. */
  async names(identity: SpaceUserIdentity, documentType: string, documentId: string, note: NoteRef): Promise<boolean> {
    const keys = await keysOf(this.db, identity.spaceId, documentType, documentId);
    const bound = (await this.db.query(`SELECT 1 ${BOUND} AND bound.note_id = $5 AND bound.note_space_id = $6 LIMIT 1`,
      [...boundValues(identity, keys), note.note_id, note.note_space_id])).rows.length > 0;
    return bound && Boolean(await this.readNote(identity, note));
  }
  async create(identity: SpaceUserIdentity, documentType: string, documentId: string, body: unknown = {}) {
    const parsed = ReaderDocumentNoteCreateSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(422, "Invalid document note title");
    return withQueryableTransaction(this.db, async tx => {
      await lockReaderWriteTarget(tx,identity,{document_type:documentType,document_id:documentId});
      const keys = await keysOf(tx, identity.spaceId, documentType, documentId), lead = keys[0]!;
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(['reader-document-note', identity.spaceId, identity.userId, lead.type, lead.id])]);
      const existing = (await new ReaderDocumentNotes(tx).noteOf(identity, keys)).note, note = existing ?? await this.newNote(tx, identity, parsed.data.title);
      // Bound to the file and to the item it was opened from, so that it stays with either when they part. Another binding is left alone.
      const opened = documentType === "file_version"
        ? (await readableFileVersion(tx, identity, documentId)).uses.filter(({ use }) => use.kind === "source_item").map(({ use }) => ({ type: "source_item", id: use.id }))
        : [{ type: documentType, id: documentId }];
      const bindings = lead.type === "file" ? [lead, ...opened] : opened;
      for (const { type, id } of bindings) {
        await tx.query(`INSERT INTO reader_document_notes(id,space_id,user_id,document_type,document_id,note_id,note_space_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,now())
          ON CONFLICT (space_id,user_id,document_type,document_id) DO NOTHING`, [randomUUID(), identity.spaceId, identity.userId, type, id, note.id, note.space_id]);
      }
      return { note };
    });
  }
  /** Explicit user action; reuse the canonical Note writer, revision,
   * private Inbox placement, access gates and later Notes editor. */
  private async newNote(tx: Queryable, identity: SpaceUserIdentity, title: string | undefined) {
    const creation = await resolveContentCreationContext(tx, { userId: identity.userId, requestSpaceId: identity.spaceId });
    const note = await new PgKnowledgeRepository(tx).createNote({ spaceId: creation.spaceId, userId: identity.userId }, { title: title ?? 'Document notes', visibility: 'private', content_format: 'prosemirror_json', content_schema_version: 1,
      content_json: { type: 'doc', content: [{ type: 'paragraph' }] }, plain_text: '' });
    return { id: String(note.id), space_id: creation.spaceId, status: String(note.status) };
  }
}
