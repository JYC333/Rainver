import type { FileDetail, FileEntry, FileMatch, FileTarget, FileUseLabel, FileUseRef } from "@rainver/protocol";
import { FILE_LIST_PAGE } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { assertProjectReadable } from "../access/projectAuthority.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { BEGUN_BY_PERSON_SQL } from "./admission.js";
import { assertTargetWritable } from "./ingests.js";
import { openPlace, sealPlace } from "./listCursor.js";
import { findFiles, type FileInUse } from "./locks.js";
import { mayManageTrashed, useNotFound } from "./placement.js";
import { authorizeFileUse, fileUseSites, type FileActor, type FileReader } from "./useSites.js";

/** Files looked at for one page of a list. A page of what the reader cannot open ends short instead of searching on. */
const LIST_SCAN = 1_000;
const LIST_STEP = 50;
/** Matches shown for one upload, and files looked at for them: the same content first, then the newest of the name. */
const MATCH_LIMIT = 10;
const MATCH_SCAN = 30;

export interface ReadableUse {
  use: FileUseRef;
  visibility: string;
  access_level: string;
  open_path: string;
}

export interface ReadableVersion {
  file_id: string;
  version_id: string;
  ordinal: number;
  is_latest: boolean;
  project_id: string | null;
  uses: ReadableUse[];
}

interface VersionPlace {
  file_id: string;
  version_id: string;
  ordinal: number;
  is_latest: boolean;
  project_id: string | null;
  uses: FileUseRef[];
}

/** The versions of files outside the recycle bin with the uses that show each, newest first. No access is decided. */
async function placesOf(db: Queryable, spaceId: string, by: { versionId: string } | { fileId: string }): Promise<VersionPlace[]> {
  return (await db.query<VersionPlace>(
    `SELECT v.file_id, v.id AS version_id, v.ordinal, f.project_id,
            NOT EXISTS (SELECT 1 FROM file_versions newer WHERE newer.file_id = v.file_id AND newer.ordinal > v.ordinal AND newer.purged_at IS NULL) AS is_latest,
            (SELECT jsonb_agg(jsonb_build_object('kind', u.use_kind, 'id', COALESCE(u.source_item_id, u.artifact_id, CASE WHEN u.use_kind = 'note_attachment' THEN u.id END)) ORDER BY u.use_kind DESC, u.created_at, u.id)
               FROM file_uses u WHERE u.file_id = f.id AND u.removed_at IS NULL AND u.first_ordinal <= v.ordinal) AS uses
       FROM file_versions v JOIN files f ON f.id = v.file_id AND f.trashed_at IS NULL
      WHERE v.space_id = $1 AND v.purged_at IS NULL AND ${"versionId" in by ? "v.id" : "v.file_id"} = $2
      ORDER BY v.ordinal DESC`, [spaceId, "versionId" in by ? by.versionId : by.fileId])).rows.map((row) => ({ ...row, uses: row.uses ?? [] }));
}

/**
 * One version and every use through which this person can read it in full now,
 * the Source item's first. Null when there is none, and for a version that is
 * purged, in the recycle bin, in another Space or unknown: the caller answers 404.
 */
export async function readVersion(db: Queryable, reader: FileReader, versionId: string): Promise<ReadableVersion | null> {
  const [place] = await placesOf(db, reader.spaceId, { versionId });
  if (!place) return null;
  const uses: ReadableUse[] = [];
  for (const use of place.uses) {
    const found = await authorizeFileUse(db, reader, use, versionId);
    if (found) uses.push({ use, ...found.grant });
  }
  return uses.length ? { ...place, uses } : null;
}

interface DescribedFile {
  /** The uses that show the newest version, a Source item's first. */
  uses: FileUseLabel[];
  /** The address of each version the reader can open, by its id: a Source item's before a Project document's. */
  paths: Map<string, string>;
  /** What each of those is called there. */
  titles: Map<string, string>;
}

/**
 * What this person finds of each file, by its id: `versionsOf` names the versions to look at. Each site is asked once.
 * With `shownTo` only places that are shared with that Project for good (`FileUseSite.sharedForGood`): any other would be
 * told to whoever joins the Project later.
 */
async function describeFiles(
  db: Queryable, reader: FileReader, files: readonly Pick<FileInUse, "id" | "newest" | "uses">[],
  versionsOf: (file: { id: string; newest: FileInUse["newest"] }) => readonly { id: string; ordinal: number }[],
  shownTo?: string,
): Promise<Map<string, DescribedFile>> {
  const found = new Map<string, DescribedFile>(files.map((file) => [file.id, { uses: [], paths: new Map(), titles: new Map() }]));
  for (const kind of ["source_item", "project_document"] as const) {
    const shown = files.flatMap((file) => file.uses.filter((use) => use.ref.kind === kind).flatMap((use) => versionsOf(file)
      .filter((version) => version.ordinal >= use.firstOrdinal)
      .map((version) => ({ file, endpointId: use.ref.id, versionId: version.id, ordinal: version.ordinal }))));
    const site = fileUseSites.find(kind);
    if (!site || !shown.length) continue;
    const granted = new Map((await site.describe(db, reader, shown)).map((each) => [`${each.endpointId}:${each.versionId}`, each]));
    const shared = shownTo && granted.size ? new Set(await site.sharedForGood(db, reader.spaceId, [...granted.values()], shownTo)) : null;
    if (shared) for (const key of granted.keys()) if (!shared.has(key)) granted.delete(key);
    const managed = new Set(granted.size ? await site.writes?.manageable(db, reader, [...new Set([...granted.values()].map((each) => each.endpointId))]) : []);
    for (const { file, endpointId, versionId } of shown) {
      const label = granted.get(`${endpointId}:${versionId}`), of = found.get(file.id)!, use: FileUseRef = { kind, id: endpointId };
      if (!label) continue;
      if (!of.paths.has(versionId)) { of.paths.set(versionId, label.open_path); of.titles.set(versionId, label.title); }
      if (versionId !== file.newest.id) continue;
      const { title, visibility, access_level, open_path } = label;
      of.uses.push({ use, title, visibility, access_level, open_path, can_manage: managed.has(endpointId) });
    }
  }
  return found;
}

/** The uses of each file that show its newest version to this person, by file id, a Source item's first. */
export async function describeUses(
  db: Queryable, reader: FileReader, files: readonly Pick<FileInUse, "id" | "newest" | "uses">[],
): Promise<Map<string, FileUseLabel[]>> {
  return new Map([...await describeFiles(db, reader, files, (file) => [file.newest])].map(([id, { uses }]) => [id, uses]));
}

/**
 * Whether the file is shared with this Project already: at one place that the person reads, everybody who reads the Project
 * can open its newest version, and who joins later will too.
 */
export async function isSharedWith(db: Queryable, actor: FileActor, file: FileInUse, projectId: string): Promise<boolean> {
  return !!(await describeFiles(db, { ...actor, includeOversight: false }, [file], ({ newest }) => [newest], projectId)).get(file.id)!.uses.length;
}

/** The versions of a file this person can read, newest first, each with the address that opens it: a Source item's before a Project document's. */
export async function readableVersions(db: Queryable, reader: FileReader, fileId: string): Promise<{ version_id: string; ordinal: number; open_path: string }[]> {
  const places = await placesOf(db, reader.spaceId, { fileId });
  const [file] = await findFiles(db, reader.spaceId, { versions: places.slice(0, 1).map((place) => place.version_id) });
  if (!file) return [];
  const { paths } = (await describeFiles(db, reader, [file], () => places.map(({ version_id: id, ordinal }) => ({ id, ordinal })))).get(fileId)!;
  return places.flatMap(({ version_id, ordinal }) => paths.has(version_id) ? [{ version_id, ordinal, open_path: paths.get(version_id)! }] : []);
}

export interface DescribedFileVersion {
  file_id: string;
  ordinal: number;
  is_latest: boolean;
  title: string;
  open_path: string;
}

/** Those of these versions that this person can read, by id, as `readVersion` decides it; each kind of place is asked once for all. */
export async function describeVersions(db: Queryable, reader: FileReader, versionIds: readonly string[]): Promise<Map<string, DescribedFileVersion>> {
  if (!versionIds.length) return new Map();
  const { rows } = await db.query<{ id: string; file_id: string; ordinal: number }>(
    "SELECT id, file_id, ordinal FROM file_versions WHERE space_id = $1 AND id = ANY($2::varchar[]) AND purged_at IS NULL", [reader.spaceId, versionIds]);
  const files = await findFiles(db, reader.spaceId, { versions: rows.map((row) => row.id) });
  const described = await describeFiles(db, reader, files, (file) => rows.filter((row) => row.file_id === file.id));
  const newest = new Map(files.map((file) => [file.id, file.newest.id]));
  return new Map(rows.flatMap(({ id, file_id, ordinal }) => {
    const of = described.get(file_id), open_path = of?.paths.get(id);
    return open_path ? [[id, { file_id, ordinal, is_latest: newest.get(file_id) === id, title: of!.titles.get(id)!, open_path }] as const] : [];
  }));
}

interface VersionRow {
  file_id: string;
  version_id: string;
  ordinal: number;
  file_name: string;
  media_type: string | null;
  byte_size: string | null;
  created_by_user_id: string | null;
  created_at: string | Date;
  origin_kind: FileEntry["origin"]["kind"];
  origin_uri: string | null;
  origin_run_id: string | null;
}

/** All live versions of these files, newest first. Bytes nobody has verified yet have no type and size. */
const versionsOf = async (db: Queryable, fileIds: readonly string[]) => (await db.query<VersionRow>(
  `SELECT v.file_id, v.id AS version_id, v.ordinal, v.file_name, b.media_type, b.byte_size, v.created_by_user_id, v.created_at,
          v.origin_kind, v.origin_uri, v.origin_run_id
     FROM file_versions v JOIN file_blobs b ON b.id = v.blob_id
    WHERE v.file_id = ANY($1::varchar[]) AND v.purged_at IS NULL ORDER BY v.file_id, v.ordinal DESC`, [fileIds])).rows;

const describeVersion = (row: VersionRow) => ({
  file_name: row.file_name,
  media_type: row.media_type,
  byte_size: row.byte_size === null ? null : Number(row.byte_size),
  added_at: new Date(row.created_at).toISOString(),
  added_by_user_id: row.created_by_user_id,
  origin: { kind: row.origin_kind, url: row.origin_uri, run_id: row.origin_run_id },
});

/** An entry of a file with at least one readable use. Only versions the reader can open are counted. */
function entryOf(file: FileInUse, newest: VersionRow, { uses, paths }: DescribedFile): FileEntry {
  return {
    file_id: file.id, title: uses[0]!.title, ...describeVersion(newest), version_count: paths.size,
    uses, can_manage: uses.length === file.uses.length && uses.every((use) => use.can_manage),
  };
}

/** `describeFiles` for all of these versions. */
function describeAll(
  db: Queryable, reader: FileReader, files: readonly FileInUse[], versions: readonly VersionRow[], shownTo?: string,
): Promise<Map<string, DescribedFile>> {
  const byFile = new Map<string, { id: string; ordinal: number }[]>(files.map((file) => [file.id, []]));
  for (const { file_id, version_id: id, ordinal } of versions) byFile.get(file_id)?.push({ id, ordinal });
  return describeFiles(db, reader, files, (file) => byFile.get(file.id)!, shownTo);
}

/** Narrows a read to one conversation of an Agent. */
export interface ReadWithin {
  /** Only files that the Project holds; null: the person. */
  projectId: string | null;
  /** Leaves out what somebody who reads the Project cannot open, and the recycle bin. */
  shared: boolean;
}
const shownTo = (within?: ReadWithin): string | undefined => within?.shared ? within.projectId ?? undefined : undefined;

/** A file this person can open somewhere, or bring back. Anything else is not found. */
export async function getFile(db: Queryable, actor: FileActor, fileId: string, within?: ReadWithin): Promise<FileDetail> {
  const reader: FileReader = { ...actor, includeOversight: false };
  const row = (await db.query<{ version_id: string; trashed_at: string | Date | null; purge_after: string | Date | null }>(
    `SELECT v.id AS version_id, f.trashed_at, f.purge_after FROM files f JOIN file_versions v ON v.file_id = f.id AND v.purged_at IS NULL
      WHERE f.id = $1 AND f.space_id = $2 ORDER BY v.ordinal DESC LIMIT 1`, [fileId, actor.spaceId])).rows[0];
  if (!row) throw useNotFound();
  const [file] = await findFiles(db, actor.spaceId, row.trashed_at ? { trashed: [fileId] } : { versions: [row.version_id] });
  if (!file || within && (within.projectId === null ? file.holderUserId !== actor.userId : file.projectId !== within.projectId)) throw useNotFound();
  const versions = await versionsOf(db, [fileId]);
  if (row.trashed_at) {
    if (within?.shared || !await mayManageTrashed(db, actor, file.uses.map((use) => use.ref))) throw useNotFound();
    const from = Math.min(...file.uses.map((use) => use.firstOrdinal)), shown = versions.filter((version) => version.ordinal >= from);
    return {
      file_id: fileId, title: versions[0]!.file_name, ...describeVersion(versions[0]!), version_count: shown.length, uses: [], can_manage: true,
      versions: shown.map((version) => ({ version_id: version.version_id, ordinal: version.ordinal, ...describeVersion(version), open_path: null })),
      trashed_at: new Date(row.trashed_at).toISOString(), purge_after: new Date(row.purge_after!).toISOString(), can_restore: true,
    };
  }
  const described = (await describeAll(db, reader, [file], versions, shownTo(within))).get(fileId)!;
  if (!described.uses.length) throw useNotFound();
  return {
    ...entryOf(file, versions[0]!, described),
    versions: versions.filter((version) => described.paths.has(version.version_id))
      .map((version) => ({ version_id: version.version_id, ordinal: version.ordinal, ...describeVersion(version), open_path: described.paths.get(version.version_id)! })),
    trashed_at: null, purge_after: null, can_restore: false,
  };
}

export interface ListInput {
  scope: "mine" | { project_id: string };
  media?: string;
  q?: string;
  cursor?: string;
}

/** The person's own files in this Space, or a Project's, newest first: only those they can open. */
export async function listFiles(
  db: Queryable, config: ServerConfig, actor: FileActor, input: ListInput, within?: ReadWithin,
): Promise<{ files: FileEntry[]; next_cursor: string | null }> {
  const reader: FileReader = { ...actor, includeOversight: false }, project = input.scope === "mine" ? null : input.scope.project_id;
  if (project) await assertProjectReadable(db, actor.spaceId, project, actor.userId);
  const list = [actor.spaceId, actor.userId, project ? "project" : "mine", project ?? "", shownTo(within) ?? "", input.media ?? "", input.q ?? ""];
  const after = input.cursor === undefined ? null : await openPlace(config, list, input.cursor);
  if (input.cursor !== undefined && !after) throw new HttpError(422, "The list position is not valid", { code: "file_list_cursor" });
  let at = after?.at ?? null, id = after?.id ?? null;
  const found: FileEntry[] = [], wanted = input.q?.toLowerCase();
  for (let looked = 0; looked < LIST_SCAN; looked += LIST_STEP) {
    const rows = (await db.query<{ id: string; at: string; version_id: string }>(
      `SELECT f.id, f.created_at::text AS at, v.id AS version_id
         FROM files f
         JOIN LATERAL (SELECT id, blob_id FROM file_versions WHERE file_id = f.id AND purged_at IS NULL ORDER BY ordinal DESC LIMIT 1) v ON true
         JOIN file_blobs b ON b.id = v.blob_id
        WHERE f.space_id = $1 AND ${project ? "f.project_id" : "f.holder_user_id"} = $2 AND f.trashed_at IS NULL
          AND ($3::text IS NULL OR b.media_type = $3 OR split_part(b.media_type, '/', 1) = $3)
          AND ($4::timestamptz IS NULL OR (f.created_at, f.id) < ($4::timestamptz, $5::varchar))
        ORDER BY f.created_at DESC, f.id DESC LIMIT ${LIST_STEP}`,
      [actor.spaceId, project ?? actor.userId, input.media ?? null, at, id])).rows;
    const files = new Map((await findFiles(db, actor.spaceId, { versions: rows.map((row) => row.version_id) })).map((file) => [file.id, file]));
    const versions = await versionsOf(db, [...files.keys()]), newest = new Map(versions.map((version) => [version.version_id, version]));
    const described = await describeAll(db, reader, [...files.values()], versions, shownTo(within));
    for (const row of rows) {
      ({ at, id } = row);
      const file = files.get(row.id), shown = described.get(row.id);
      if (!file || !shown?.uses.length) continue;
      const entry = entryOf(file, newest.get(row.version_id)!, shown);
      if (wanted && ![entry.file_name, ...entry.uses.map((use) => use.title)].some((name) => name.toLowerCase().includes(wanted))) continue;
      found.push(entry);
      if (found.length === FILE_LIST_PAGE) break;
    }
    if (found.length === FILE_LIST_PAGE) break;
    if (rows.length < LIST_STEP) return { files: found, next_cursor: null };
  }
  return { files: found, next_cursor: await sealPlace(config, list, { at: at!, id: id! }) };
}

/**
 * What is already where these uploads go: files of that holder, readable for
 * this person now, whose newest version holds the same bytes or has the same
 * name. Nothing is said of any other file, nor that content was stored before.
 */
export async function uploadMatches(
  db: Queryable, actor: FileActor, input: { upload_ids: readonly string[]; target: FileTarget },
): Promise<{ uploads: { upload_id: string; matches: FileMatch[] }[] }> {
  await assertTargetWritable(db, actor, input.target);
  const { rows } = await db.query<{ upload_id: string; version_id: string; same_content: boolean }>(
    `WITH held AS MATERIALIZED (
       SELECT f.id, f.created_at, v.id AS version_id, lower(v.file_name) AS file_name, CASE WHEN b.verified_at IS NOT NULL THEN b.sha256 END AS sha256
         FROM files f
         JOIN LATERAL (SELECT id, blob_id, file_name FROM file_versions WHERE file_id = f.id AND purged_at IS NULL ORDER BY ordinal DESC LIMIT 1) v ON true
         JOIN file_blobs b ON b.id = v.blob_id
        WHERE f.space_id = $2 AND f.trashed_at IS NULL AND ${input.target.project_id === null ? "f.holder_user_id" : "f.project_id"} = $4)
     SELECT upload.id AS upload_id, found.version_id, found.same_content
       FROM file_ingests upload
       CROSS JOIN LATERAL (
         SELECT held.id, held.created_at, held.version_id, COALESCE(held.sha256 = upload.sha256, false) AS same_content
           FROM held WHERE held.sha256 = upload.sha256 OR held.file_name = lower(upload.file_name)
          ORDER BY same_content DESC, held.created_at DESC, held.id LIMIT ${MATCH_SCAN}) found
      WHERE upload.id = ANY($1::varchar[]) AND upload.space_id = $2 AND upload.user_id = $3 AND ${BEGUN_BY_PERSON_SQL} AND upload.kind <> 'copy'
        AND upload.state IN ('receiving', 'verifying', 'received') AND upload.expires_at > now()
      ORDER BY upload.id, found.same_content DESC, found.created_at DESC, found.id`,
    [input.upload_ids, actor.spaceId, actor.userId, input.target.project_id ?? actor.userId]);
  const files = await findFiles(db, actor.spaceId, { versions: [...new Set(rows.map((row) => row.version_id))] });
  const labels = await describeUses(db, { ...actor, includeOversight: false }, files), byVersion = new Map(files.map((file) => [file.newest.id, file]));
  return {
    uploads: input.upload_ids.map((upload_id) => ({
      upload_id,
      matches: rows.filter((row) => row.upload_id === upload_id).flatMap((row) => {
        const file = byVersion.get(row.version_id), uses = (file && labels.get(file.id)) ?? [], [label] = uses;
        return file && label ? [{
          relation: row.same_content ? "same_content" as const : "same_name" as const, use: label.use, title: label.title, uses,
          can_version: uses.length === file.uses.length && uses.every((use) => use.can_manage),
        }] : [];
      }).slice(0, MATCH_LIMIT),
    })),
  };
}
