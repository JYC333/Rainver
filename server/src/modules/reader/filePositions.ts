import { ReaderFilePositionWriteSchema, type PdfPlace, type ReaderFilePosition } from "@rainver/protocol";
import { readableVersions } from "../files/index.js";
import { dateIso, HttpError, withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { holdFileVersion, readableFileVersion } from "./fileVersions.js";
import { reportedAt, savePosition, type PositionRow } from "./positions.js";

/** A person's own place in one version of a PDF, behind that version's gate, by the rules of every reading position. */
export class ReaderFilePositionStore {
  constructor(private readonly db: Queryable) {}

  async get(identity: SpaceUserIdentity, versionId: string): Promise<ReaderFilePosition> {
    const version = await readableFileVersion(this.db, identity, versionId);
    const places = async (ids: readonly string[]) => new Map((await this.db.query<Pick<PositionRow<PdfPlace>, "current_json" | "furthest_json" | "revision"> & { document_id: string; updated_at: unknown }>(
      `SELECT document_id, current_json, furthest_json, updated_at, revision FROM reader_positions
        WHERE space_id = $1 AND user_id = $2 AND document_type = 'file_version' AND document_id = ANY($3::varchar[])`,
      [identity.spaceId, identity.userId, ids])).rows.map((row) => [row.document_id, row]));
    const own = (await places([versionId])).get(versionId);
    if (own) return { position: { current: own.current_json, furthest: own.furthest_json, updated_at: dateIso(own.updated_at)!, revision: own.revision }, earlier: null };
    // Newest first already.
    const earlier = version.ordinal > 1 ? (await readableVersions(this.db, { ...identity, includeOversight: false }, version.file_id))
      .filter((each) => each.ordinal < version.ordinal).map((each) => each.version_id) : [];
    const before = earlier.length ? await places(earlier) : null, last = earlier.find((id) => before!.has(id));
    return { position: null, earlier: last ? { version_id: last, page_index: before!.get(last)!.current_json.page_index } : null };
  }

  /** True when the report became the current place. An older one is no error; it may still raise the furthest place. */
  async write(identity: SpaceUserIdentity, versionId: string, body: unknown): Promise<boolean> {
    const parsed = ReaderFilePositionWriteSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(422, parsed.error.issues[0]?.message ?? "Invalid reading position");
    const at = reportedAt(parsed.data.client_at);
    return withQueryableTransaction(this.db, async (tx) => {
      await holdFileVersion(tx, identity, versionId);
      return (await savePosition(tx, [identity.spaceId, identity.userId, "file_version", versionId], parsed.data, at, null)).current;
    });
  }
}
