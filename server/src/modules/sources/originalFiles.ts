import type { FastifyReply, FastifyRequest } from "fastify";
import type { ServerConfig } from "../../config.js";
import {
  addOriginalUse, authorizeFileUse, fileUseSites, lockForWrite, openAuthorized, originalFileName, placeOriginals, serveCover, serveFile, serveOutside,
  type AuthorizedFileUse, type FileInUse, type FileReader, type DescribedVersion, type FileUseSite, type LockRef, type PlacedOriginal, type ShownVersion, type SiteReadGrant, type StoredOriginal,
  type ServeOptions,
} from "../files/index.js";
import { hasPdfHeader, PDF_TYPE } from "../files/contentTypes.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import type { OutsidePdf } from "./pdfOriginals.js";
import { itemFileWrites, itemsSharedForGood, newVersionItemReaders, uncoveredItemReaders } from "./itemFileUses.js";

/*
 * How `sources` answers for the files its items show. A version is one that a
 * raw capture's Artifact names, so whoever may read that capture may read it.
 */

interface CaptureOfVersion {
  item_id: string;
  version_id: string;
  snapshot_id: string;
  artifact_id: string;
  connection_id: string | null;
  item_connection_id: string | null;
  policies: { visibility: string; access_level: string }[];
}

/** The raw captures that hold one version of each item, newest first, with the stored policy of item, capture and Artifact. */
async function capturesOfVersions(db: Queryable, spaceId: string, shown: readonly { itemId: string; versionId: string }[]): Promise<CaptureOfVersion[]> {
  return (await db.query<CaptureOfVersion>(
    `SELECT i.id AS item_id, a.file_version_id AS version_id, s.id AS snapshot_id, a.id AS artifact_id, s.connection_id, i.connection_id AS item_connection_id,
            jsonb_build_array(
              jsonb_build_object('visibility', i.visibility, 'access_level', i.access_level),
              jsonb_build_object('visibility', s.visibility, 'access_level', s.access_level),
              jsonb_build_object('visibility', a.visibility, 'access_level', a.access_level)) AS policies
       FROM unnest($2::varchar[], $3::varchar[]) AS shown(item_id, version_id)
       JOIN source_snapshots s ON s.source_item_id = shown.item_id
       JOIN source_items i ON i.space_id = s.space_id AND i.id = s.source_item_id AND i.deleted_at IS NULL
       JOIN artifacts a ON a.space_id = s.space_id AND a.id = s.artifact_id AND a.file_version_id = shown.version_id
      WHERE s.space_id = $1 AND s.snapshot_type = 'raw'
      ORDER BY s.captured_at DESC, s.id DESC`,
    [spaceId, shown.map((each) => each.itemId), shown.map((each) => each.versionId)],
  )).rows;
}

const grantOf = (capture: CaptureOfVersion): SiteReadGrant => ({
  visibility: narrowest(capture.policies.map((policy) => policy.visibility), VISIBILITIES),
  access_level: narrowest(capture.policies.map((policy) => policy.access_level), ["summary", "full"]),
  open_path: `/library/items/${capture.item_id}?pdf=${capture.snapshot_id}`,
});

const VISIBILITIES = ["private", "selected_users", "space_shared"];
const narrowest = (values: string[], order: readonly string[]) => order.find((value) => values.includes(value)) ?? order[0]!;

async function readable(check: () => Promise<unknown>): Promise<boolean> {
  try {
    await check();
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.statusCode < 500) return false;
    throw error;
  }
}

/** Proof that both gates of one capture, its item's and its own, have just let this reader in. Only `admitToCapture` makes one. */
class CaptureAdmission {
  constructor(private readonly reader: Readonly<FileReader>, private readonly itemId: string, readonly snapshotId: string) {}

  covers(reader: FileReader, itemId: string): boolean {
    return itemId === this.itemId && reader.spaceId === this.reader.spaceId && reader.userId === this.reader.userId
      && reader.includeOversight === this.reader.includeOversight;
  }
}
export type { CaptureAdmission };

/** Asks the gate of an item and of one of its captures; throws their refusal. The proof is for this request only. */
export async function admitToCapture(
  db: Queryable, { spaceId, userId, includeOversight }: FileReader, itemId: string, snapshotId: string,
): Promise<CaptureAdmission> {
  // A copy: whatever becomes of the caller's object, both gates and the proof are about the same person.
  const reader = { spaceId, userId, includeOversight };
  const { assertDocumentReadable } = await import("../reader/documentAccess.js"), options = { includeOversight };
  await assertDocumentReadable(db, reader, "source_item", itemId, options);
  await assertDocumentReadable(db, reader, "source_snapshot", snapshotId, options);
  return new CaptureAdmission(reader, itemId, snapshotId);
}

async function readItemVersion(
  db: Queryable, reader: FileReader, itemId: string, { versionId }: { versionId: string }, proof?: unknown,
): Promise<SiteReadGrant | null> {
  // The Reader uses `sources`, so its gate is loaded when it is asked.
  const { assertDocumentReadable } = await import("../reader/documentAccess.js");
  const passes = (type: "source_item" | "source_snapshot", id: string) =>
    readable(() => assertDocumentReadable(db, reader, type, id, { includeOversight: reader.includeOversight }));
  const captures = await capturesOfVersions(db, reader.spaceId, [{ itemId, versionId }]);
  const admitted = proof instanceof CaptureAdmission && proof.covers(reader, itemId) && captures.find((capture) => capture.snapshot_id === proof.snapshotId);
  if (admitted) return grantOf(admitted);
  if (!captures.length || !await passes("source_item", itemId)) return null;
  for (const capture of captures) {
    if (await passes("source_snapshot", capture.snapshot_id)) return grantOf(capture);
  }
  return null;
}

/** `readItemVersion` for many versions of many items, with their titles: the same gates, each asked once for all. */
async function describeItems(db: Queryable, reader: FileReader, shown: readonly ShownVersion[]): Promise<DescribedVersion[]> {
  const { readableArtifactCitationTitles, readableSnapshots, readableSourceItemsForDocument } = await import("../reader/documentAccess.js");
  const options = { includeOversight: reader.includeOversight }, described = new Map<string, DescribedVersion>();
  const items = new Map((await readableSourceItemsForDocument(db, reader, [...new Set(shown.map((each) => each.endpointId))], options)).map((item) => [item.id, item.title]));
  const captures = await capturesOfVersions(db, reader.spaceId,
    shown.filter((each) => items.has(each.endpointId)).map((each) => ({ itemId: each.endpointId, versionId: each.versionId })));
  if (!captures.length) return [];
  const snapshots = await readableSnapshots(db, reader, captures.map((capture) => capture.snapshot_id), options);
  const originals = await readableArtifactCitationTitles(db, reader, captures.map((capture) => capture.artifact_id), options);
  for (const capture of captures) {
    const key = `${capture.item_id}:${capture.version_id}`;
    if (described.has(key) || !snapshots.has(capture.snapshot_id)) continue;
    const released = originals.get(capture.artifact_id);
    if (released && await readable(async () => { if (await released() === undefined) throw new HttpError(404, "Not found"); })) {
      described.set(key, { endpointId: capture.item_id, versionId: capture.version_id, ...grantOf(capture), title: items.get(capture.item_id)! });
    }
  }
  return [...described.values()];
}

async function itemLockRefs(db: Queryable, itemId: string, versionId: string): Promise<LockRef[]> {
  const { rows: [item] } = await db.query<{ space_id: string }>("SELECT space_id FROM source_items WHERE id = $1", [itemId]);
  const refs: LockRef[] = [{ object_type: "source_item", object_id: itemId }];
  for (const capture of item ? await capturesOfVersions(db, item.space_id, [{ itemId, versionId }]) : []) {
    refs.push({ object_type: "source_snapshot", object_id: capture.snapshot_id }, { object_type: "artifact", object_id: capture.artifact_id });
    for (const id of [capture.connection_id, capture.item_connection_id]) if (id) refs.push({ object_type: "source_connection", object_id: id });
  }
  return refs;
}

const sourceItemFiles: FileUseSite = {
  kind: "source_item",
  /** The extraction job that waits for the download goes on, with the file or with why there is none. */
  async ingestSettled(tx, { spaceId, userId, intent }) {
    await new PgJobQueueRepository(tx).enqueue({
      job_type: "source_extraction", space_id: spaceId, user_id: userId, payload: { extraction_job_id: intent.extraction_job_id },
    });
  },
  authorizeRead: readItemVersion,
  readLockRefs: itemLockRefs,
  describe: describeItems,
  uncoveredReaders: uncoveredItemReaders,
  sharedForGood: itemsSharedForGood,
  newVersionReaders: newVersionItemReaders,
  writes: itemFileWrites,
};

/** Called from every init path that opens an item's file, and by the helper below; safe to repeat. */
export function registerSourceItemFiles(): void {
  fileUseSites.register("sources", sourceItemFiles);
}

/**
 * A saved PDF this person was just admitted to. `outside` only for an original from before files that could not join them
 * (migration 0049 says which): it is no stored file, so nothing but its old path leads to it.
 */
export type OpenedPdf = { authorized: AuthorizedFileUse } | { outside: OutsidePdf };

/** Shows an opened PDF in place; what its bytes show to be something else is a download, or with `viewOnly` 404. `beforeBytes` runs once its content is found and before any of it leaves. */
export async function sendPdf(
  reply: FastifyReply, request: FastifyRequest, config: ServerConfig, opened: OpenedPdf,
  options: Pick<ServeOptions, "beforeBytes" | "viewOnly"> = {},
): Promise<FastifyReply> {
  reply.header("cache-control", "private, no-store");
  if ("authorized" in opened) return serveFile(reply, request, config, opened.authorized, { ...options, pdfInline: true });
  const { size, etag, read } = opened.outside;
  return serveOutside(reply, request, { etag, fileName: "document.pdf", mediaType: PDF_TYPE, size, stored: size, read }, { ...options, pdfInline: true });
}

/** The cover of a PDF this person was just admitted to. An original that is no stored file has none. */
export async function sendCover(reply: FastifyReply, config: ServerConfig, opened: OpenedPdf): Promise<FastifyReply> {
  reply.header("cache-control", "private, no-store");
  if (!("authorized" in opened)) throw new HttpError(404, "There is no cover");
  return serveCover(reply, config, opened.authorized);
}

/** Above it a PDF's text is not extracted: the parser needs the whole file in memory. The PDF itself stays readable. */
export const PDF_TEXT_MAX_BYTES = 100 * 1024 * 1024;

export type PdfForText = { state: "ok"; bytes: Buffer } | { state: "missing" } | { state: "damaged" } | { state: "too_large" };

/** The whole PDF of an authorized version, for its text. */
export async function readPdfForText(config: ServerConfig, db: Queryable, authorized: AuthorizedFileUse): Promise<PdfForText> {
  let file: Awaited<ReturnType<typeof openAuthorized>>;
  try {
    file = await openAuthorized(config, db, authorized);
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 410) return { state: "missing" };
    if (error instanceof HttpError && error.statusCode === 422) return { state: "damaged" };
    throw error;
  }
  if (file.byteSize > PDF_TEXT_MAX_BYTES) return { state: "too_large" };
  if (file.byteSize === 0) return { state: "damaged" };
  const chunks: Buffer[] = [];
  for await (const chunk of await file.read(0, file.byteSize - 1) as AsyncIterable<Buffer>) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  return hasPdfHeader(bytes) ? { state: "ok", bytes } : { state: "damaged" };
}

/** This person's use of one version an item shows, or null. With an `admission` to a capture of that version, the gates are not asked again. */
export async function authorizeSourceItemFile(
  db: Queryable, reader: FileReader, itemId: string, versionId: string, admission?: CaptureAdmission,
): Promise<AuthorizedFileUse | null> {
  registerSourceItemFiles();
  return (await authorizeFileUse(db, reader, { kind: "source_item", id: itemId }, versionId, admission))?.authorized ?? null;
}

/** Where an item's original goes: read before its bytes are stored, and held to when it is placed. */
export interface ItemFilePlace {
  itemId: string;
  projectId: string | null;
  /** Holds the file when no Project does. */
  holderUserId: string;
  /** Who pays: the person who asked, else the connection's owner, else the item's owner. */
  payerUserId: string | null;
  requestedByUserId: string | null;
  fileName: string;
}

export async function itemFilePlace(db: Queryable, spaceId: string, itemId: string, requestedBy: string | null = null): Promise<ItemFilePlace> {
  const row = (await db.query<{ title: string | null; project_id: string | null; holder: string; payer: string | null }>(
    `SELECT i.title, i.project_id, COALESCE($3::varchar, c.owner_user_id, i.owner_user_id) AS payer,
            COALESCE(i.owner_user_id, i.created_by_user_id, c.owner_user_id,
              (SELECT m.user_id FROM space_memberships m WHERE m.space_id = i.space_id AND m.role = 'owner' ORDER BY m.created_at, m.id LIMIT 1),
              (SELECT p.created_by_user_id FROM spaces p WHERE p.id = i.space_id)) AS holder
       FROM source_items i LEFT JOIN source_connections c ON c.space_id = i.space_id AND c.id = i.connection_id
      WHERE i.space_id = $1 AND i.id = $2 AND i.deleted_at IS NULL`,
    [spaceId, itemId, requestedBy],
  )).rows[0];
  if (!row) throw new HttpError(404, "Source item not found");
  return {
    itemId, projectId: row.project_id, holderUserId: row.holder, payerUserId: row.payer, requestedByUserId: requestedBy,
    fileName: originalFileName(row.title ?? "", ".pdf"),
  };
}

/** Locks the items, their Projects, the payer's account and the files the items show now. An item that moved meanwhile is a conflict. */
export async function lockItemFiles(tx: Queryable, spaceId: string, places: readonly ItemFilePlace[]): Promise<Map<string, FileInUse>> {
  const payers = [...new Set(places.map((place) => place.payerUserId))];
  if (payers.length > 1) throw new Error("Originals placed together are paid by one person");
  const files = await lockForWrite(tx, {
    spaceId, userId: null, projects: places.flatMap((place) => place.projectId ?? []), chargedUserId: payers[0] ?? null,
    uses: places.map((place) => ({ kind: "source_item", id: place.itemId })), changesEndpoints: true,
  }, null);
  for (const place of places) {
    const now = await itemFilePlace(tx, spaceId, place.itemId, place.requestedByUserId);
    if (now.projectId !== place.projectId) throw new HttpError(409, "The source item moved while its original was being saved");
  }
  return new Map(files.flatMap((file) => file.uses.map((use) => [use.ref.id, file] as const)));
}

/** Makes each stored PDF its item's newest version, under `lockItemFiles`. */
export async function placeItemPdfs(
  tx: Queryable, spaceId: string, files: ReadonlyMap<string, FileInUse>,
  originals: readonly { place: ItemFilePlace; original: StoredOriginal; originUri: string | null; keepSame?: boolean }[],
): Promise<PlacedOriginal[]> {
  const placed = await placeOriginals(tx, originals.map(({ place, original, originUri, keepSame }) => ({
    spaceId, original, fileName: place.fileName, endpointId: place.itemId, file: files.get(place.itemId) ?? null,
    holder: place.projectId ? { projectId: place.projectId } : { userId: place.holderUserId },
    chargedUserId: place.payerUserId, createdByUserId: place.requestedByUserId, originKind: "link", originUri, keepSame,
  })));
  for (const [index, each] of placed.entries()) {
    const { place } = originals[index]!;
    await addOriginalUse(tx, spaceId, each, { kind: "source_item", id: place.itemId }, place.requestedByUserId);
  }
  return placed;
}
