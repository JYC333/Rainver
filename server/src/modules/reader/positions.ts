import { lockReaderWriteTarget } from "./writeAuthority.js";
import { randomUUID } from "node:crypto";
import { ReaderAppearanceSchema, ReaderPositionWriteSchema, type ReaderAppearance, type ReaderPosition, type ReaderPositionMark, type ReaderPositionResult } from "@rainver/protocol";
import { VERSIONS_SHOWN_LIMIT, versionsShown } from "../files/index.js";
import { HttpError, withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { ScopedSettingsStore, defineScopedSetting } from "../settings/scopedSettings.js";
import { PgReaderRepository, ReaderPreparationStale, readerFilesOutsideTransaction, type ReaderFilePreparation } from "./repository.js";
import { assertTextDocumentReadable } from "./documentAccess.js";
import type { ServerConfig } from "../../config.js";

/** A row's place is a mark in a text, or a point on a page of a PDF. */
export interface PositionRow<Place = ReaderPositionMark> {
  /** Null for a version of a PDF, which never changes. */
  content_hash: string | null;
  structure_hash: string | null;
  current_json: Place;
  current_progress: number;
  current_client_at: string;
  furthest_json: Place | null;
  furthest_progress: number;
  reset_client_at: string | null;
  updated_at: string;
  revision: number;
}

const COLUMNS = `content_hash, structure_hash, current_json, current_progress, current_client_at::text AS current_client_at,
  furthest_json, furthest_progress, reset_client_at::text AS reset_client_at, updated_at::text AS updated_at, revision`;
const SELECT = `SELECT ${COLUMNS} FROM reader_positions WHERE space_id=$1 AND user_id=$2 AND document_type=$3 AND document_id=$4`;
/** Space, person, document type and id. */
export type PositionKey = [string, string, string, string];

function out(row: PositionRow | undefined): ReaderPosition | null {
  if (!row) return null;
  return {
    content_hash: row.content_hash!, structure_hash: row.structure_hash!,
    current: row.current_json, furthest: row.furthest_json,
    current_client_at: new Date(row.current_client_at).toISOString(), updated_at: new Date(row.updated_at).toISOString(),
    revision: row.revision,
  };
}

/** The report's time, unless it would freeze the position for every later report: a clock far in the future. */
export function reportedAt(clientAt: string): string {
  const at = new Date(clientAt).toISOString();
  if (Date.parse(at) > Date.now() + 5 * 60_000) throw new HttpError(422, "Reading position time is in the future");
  return at;
}

/**
 * Applies one report to the person's row, under its lock; the caller passed the document's gate and holds the document.
 * `changed`: the report changed anything; `current`: it became the current place.
 */
export async function savePosition<Place extends { progress: number }>(
  tx: Queryable, key: PositionKey, input: { current: Place; dwelled: boolean; reset_furthest: boolean }, at: string,
  version: { content: string; structure: string } | null,
): Promise<{ row: PositionRow<Place>; changed: boolean; current: boolean }> {
  const content = version?.content ?? null, structure = version?.structure ?? null;
  const furthest = input.dwelled || input.reset_furthest ? input.current : null;
  const inserted = await tx.query<PositionRow<Place>>(
    `INSERT INTO reader_positions(id, space_id, user_id, document_type, document_id, content_hash, structure_hash, current_json, current_progress,
       current_client_at, furthest_json, furthest_progress, reset_client_at, revision, created_at, updated_at)
     VALUES($5,$1,$2,$3,$4,$6,$7,$8::jsonb,$9,$10,$11::jsonb,$12,$13,1,now(),now())
     ON CONFLICT (space_id, user_id, document_type, document_id) DO NOTHING
     RETURNING ${COLUMNS}`,
    [...key, randomUUID(), content, structure, JSON.stringify(input.current), input.current.progress, at,
      furthest ? JSON.stringify(furthest) : null, furthest?.progress ?? 0, input.reset_furthest ? at : null],
  );
  if (inserted.rows[0]) return { row: inserted.rows[0], changed: true, current: true };
  // The row exists (possibly created a moment ago by a concurrent first report): apply this one to it, under its lock.
  const existing = (await tx.query<PositionRow<Place>>(`${SELECT} FOR UPDATE`, key)).rows[0]!;

  let next = { ...existing };
  let changed = false, current = false;
  if (existing.content_hash !== content || existing.structure_hash !== structure) {
    // The stored position belongs to an earlier version: the current version starts its own progress.
    next = { ...next, content_hash: content, structure_hash: structure, current_json: input.current,
      current_progress: input.current.progress, current_client_at: at, furthest_json: furthest, furthest_progress: furthest?.progress ?? 0,
      reset_client_at: input.reset_furthest ? at : null };
    changed = current = true;
  } else {
    if (Date.parse(at) > Date.parse(existing.current_client_at)) {
      next = { ...next, current_json: input.current, current_progress: input.current.progress, current_client_at: at };
      changed = current = true;
    }
    const afterReset = !next.reset_client_at || Date.parse(at) >= Date.parse(next.reset_client_at);
    if (input.reset_furthest && afterReset) {
      next = { ...next, furthest_json: input.current, furthest_progress: input.current.progress, reset_client_at: at };
      changed = true;
    } else if (input.dwelled && afterReset && input.current.progress > next.furthest_progress) {
      next = { ...next, furthest_json: input.current, furthest_progress: input.current.progress };
      changed = true;
    }
  }
  if (!changed) return { row: existing, changed, current };
  const updated = await tx.query<PositionRow<Place>>(
    `UPDATE reader_positions SET content_hash=$5, structure_hash=$6, current_json=$7::jsonb, current_progress=$8, current_client_at=$9,
       furthest_json=$10::jsonb, furthest_progress=$11, reset_client_at=$12, revision=revision+1, updated_at=now()
     WHERE space_id=$1 AND user_id=$2 AND document_type=$3 AND document_id=$4 RETURNING ${COLUMNS}`,
    [...key, next.content_hash, next.structure_hash, JSON.stringify(next.current_json), next.current_progress, next.current_client_at,
      next.furthest_json ? JSON.stringify(next.furthest_json) : null, next.furthest_progress, next.reset_client_at],
  );
  return { row: updated.rows[0]!, changed, current };
}

/**
 * How far this person is in each of these Source items, by item id: the place they were at last, in the item's text
 * or in a version of the PDF it shows. The items may be of several Spaces; the caller asked their gates, and the
 * numbers are the person's own.
 */
export async function readingProgress(
  db: Queryable, userId: string, items: readonly { space_id: string; source_item_id: string }[],
): Promise<Map<string, { current: number; furthest: number }>> {
  const documents = items.map((item) => ({ ...item, type: "source_item", id: item.source_item_id }));
  for (let from = 0; from < items.length; from += VERSIONS_SHOWN_LIMIT) {
    for (const shown of await versionsShown(db, items.slice(from, from + VERSIONS_SHOWN_LIMIT))) {
      documents.push(...shown.version_ids.map((id) => ({ space_id: shown.space_id, source_item_id: shown.source_item_id, type: "file_version", id })));
    }
  }
  if (!documents.length) return new Map();
  const { rows } = await db.query<{ item_id: string; current_progress: number; furthest_progress: number }>(
    `SELECT DISTINCT ON (item_id) item_id, position.current_progress, position.furthest_progress
       FROM unnest($2::varchar[], $3::varchar[], $4::varchar[], $5::varchar[]) AS document(space_id, item_id, type, id)
       JOIN reader_positions position ON position.space_id = document.space_id AND position.user_id = $1
        AND position.document_type = document.type AND position.document_id = document.id
      ORDER BY item_id, position.updated_at DESC, position.id`,
    [userId, documents.map((each) => each.space_id), documents.map((each) => each.source_item_id), documents.map((each) => each.type), documents.map((each) => each.id)]);
  return new Map(rows.map((row) => [row.item_id, { current: row.current_progress, furthest: row.furthest_progress }]));
}

/**
 * A person's private reading position in a Reader document (see
 * `ReaderPositionWriteSchema` for the ordering rules). Every read and write
 * first passes the document's own Reader gate, so a person who can no longer
 * read the document can neither see nor move their position in it. Nothing
 * here touches read status, reading origin or topic confirmations.
 */
export class ReaderPositionStore {
  /** `config` is needed only to write (the current document version is read through the Reader resolver). */
  constructor(private readonly db: Queryable, private readonly config?: ServerConfig) {}

  async get(identity: SpaceUserIdentity, documentType: string, documentId: string): Promise<ReaderPosition | null> {
    await assertTextDocumentReadable(this.db, identity, documentType, documentId);
    return out((await this.db.query<PositionRow>(SELECT, [identity.spaceId, identity.userId, documentType, documentId])).rows[0]);
  }

  async write(identity: SpaceUserIdentity, documentType: string, documentId: string, body: unknown, prepared?: ReaderFilePreparation): Promise<ReaderPositionResult> {
    const parsed = ReaderPositionWriteSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(422, parsed.error.issues[0]?.message ?? "Invalid reading position");
    const input = parsed.data;
    const at = reportedAt(input.client_at);
    const config = this.config;
    if (!config) throw new Error("ReaderPositionStore.write needs the server config");
    const files = await readerFilesOutsideTransaction(this.db, config, identity, documentType, documentId, prepared);
    return withQueryableTransaction(this.db, async tx => {
      await assertTextDocumentReadable(tx, identity, documentType, documentId);
      // Lock order: the document's own row (shared), then the position row.
      // Every writer of a document's content updates that row, so while this
      // transaction holds it the version cannot change, and a write that
      // committed before it is seen by the read below.
      await lockReaderWriteTarget(tx,identity,{document_type:documentType,document_id:documentId});
      // The version the document has now, read the way the Reader reads it but without recording an open.
      const key: PositionKey = [identity.spaceId, identity.userId, documentType, documentId];
      const stored = async () => out((await tx.query<PositionRow>(`${SELECT} FOR UPDATE`, key)).rows[0]);
      // The body a sealed preparation never captured was written after it was
      // prepared: the report cannot be measured on the version the document
      // has now, so it changes nothing (current access and lock already held).
      const document = await new PgReaderRepository(tx, config,files).getDocument(identity, documentType, documentId, { recordOpen: false })
        .catch((error: unknown) => { if (error instanceof ReaderPreparationStale) return "stale" as const; throw error; });
      if (document === "stale") return { position: await stored(), accepted: false, reason: "stale_document" };
      if (!document) throw new HttpError(404, "Document not found");
      const onCurrentVersion = document.content_hash === input.content_hash && document.structure_hash === input.structure_hash;
      // A report measured on a version the document no longer has (an old tab) changes nothing, however late its time.
      if (!onCurrentVersion) return { position: await stored(), accepted: false, reason: "stale_document" };
      const saved = await savePosition(tx, key, input, at, { content: input.content_hash, structure: input.structure_hash });
      return { position: out(saved.row), accepted: saved.changed };
    });
  }

  /** Progress (current, furthest) for Reading list rows, never failing the list. */
  async progressForSourceItems(identity: SpaceUserIdentity, itemIds: string[]): Promise<Map<string, { current: number; furthest: number }>> {
    return readingProgress(this.db, identity.userId, itemIds.map((id) => ({ space_id: identity.spaceId, source_item_id: id })));
  }
}

const appearance = defineScopedSetting({
  key: "reader.appearance",
  scopeType: "user",
  defaults: ReaderAppearanceSchema.parse({}),
  parse: (value: unknown) => ReaderAppearanceSchema.catch(ReaderAppearanceSchema.parse({})).parse(value),
});

/** Reader appearance in the person's own user settings (no Space, Project or document in it). */
export class ReaderAppearanceSettings {
  constructor(private readonly db: Queryable) {}
  get(identity: SpaceUserIdentity): Promise<ReaderAppearance> {
    return this.forUser(identity.userId);
  }
  /** The same read by the person alone (the personal Assistant's `reader_appearance` account selector). */
  async forUser(userId: string): Promise<ReaderAppearance> {
    return (await new ScopedSettingsStore(this.db).get(appearance, userId)).value;
  }
  async set(identity: SpaceUserIdentity, body: unknown): Promise<ReaderAppearance> {
    const parsed = ReaderAppearanceSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(422, parsed.error.issues[0]?.message ?? "Invalid Reader appearance");
    return (await new ScopedSettingsStore(this.db).upsert(appearance, identity.userId, parsed.data, { updatedByUserId: identity.userId })).value;
  }
}
