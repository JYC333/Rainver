import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { PROJECT_DOCUMENT_MIME } from "@rainver/protocol";
import { contentFullReadSql, projectReadAccessSql } from "../access/contentAccessSql.js";
import { sharedForGood } from "../contentAccess/sharedForGood.js";
import { fileUseSites, type FileReader, type FileUseSite, type NewVersion, type SiteReadGrant } from "../files/index.js";
import { versionShownSql } from "../files/shownSql.js";
import { projectOwnerLevelSql, projectReaderFromSql, projectReaderPredicateSql } from "../projects/access.js";
import type { Queryable } from "../routeUtils/common.js";
import { artifactReadLevel, artifactsReadInFull, readInFull } from "./repository.js";
import { insertArtifactRow } from "./reviewArtifactWriter.js";

/** Whether `user` may read the document row `alias` in full, as that person alone. */
const readAloneSql = (alias: string, user: string) =>
  `(${contentFullReadSql("artifact", alias, user, { includeOversight: false })})`;

/** Types that the first bytes of a Word file can look like. */
const MAYBE_WORD = new Set(["application/zip", "application/octet-stream"]);

/** The type and short format name an Artifact records. Only a name tells a Word file from another ZIP; the type of what is served stays the bytes' own. */
export function documentType(version: Pick<NewVersion, "file_name" | "media_type">): { mime: string; format: string } {
  const extension = extname(version.file_name).toLowerCase();
  const mime = extension === ".docx" && MAYBE_WORD.has(version.media_type) ? PROJECT_DOCUMENT_MIME.docx : version.media_type;
  const known = Object.entries(PROJECT_DOCUMENT_MIME).find(([, type]) => type === mime)?.[0];
  return { mime, format: known ?? (/^\.([a-z0-9]{1,16})$/.exec(extension)?.[1] ?? "file") };
}

const documentPath = (artifactId: string, versionId: string) => `/artifacts/${artifactId}?version=${versionId}`;

const readDocument = async (db: Queryable, reader: FileReader, artifactId: string, versionId: string): Promise<SiteReadGrant & { title: string } | null> => {
  if (await artifactReadLevel(db, reader, artifactId, { includeOversight: reader.includeOversight }) !== "full") return null;
  const row = (await db.query<{ visibility: string; access_level: string; title: string }>(
    "SELECT visibility, access_level, title FROM artifacts WHERE id = $1 AND space_id = $2", [artifactId, reader.spaceId])).rows[0];
  return row ? { ...row, open_path: documentPath(artifactId, versionId) } : null;
};

/** A Project document answers for its file with the gate of its own detail page. */
const projectDocumentFiles: FileUseSite = {
  kind: "project_document",
  async authorizeRead(db, reader, artifactId, { versionId }, proof) {
    const found = readInFull(proof, reader, artifactId) ?? await readDocument(db, reader, artifactId, versionId);
    return found && { visibility: found.visibility, access_level: found.access_level, open_path: documentPath(artifactId, versionId) };
  },
  readLockRefs: async (_db, artifactId) => [{ object_type: "artifact", object_id: artifactId }],
  async describe(db, reader, shown) {
    const rows = new Map((await artifactsReadInFull(db, reader, [...new Set(shown.map((each) => each.endpointId))], { includeOversight: reader.includeOversight }))
      .map((row) => [row.id, row]));
    return shown.flatMap(({ endpointId, versionId }) => {
      const row = rows.get(endpointId);
      return row ? [{ endpointId, versionId, title: row.title, visibility: row.visibility, access_level: row.access_level, open_path: documentPath(endpointId, versionId) }] : [];
    });
  },
  async uncoveredReaders(db, spaceId, artifactId, versionId, projectId) {
    return (await db.query<{ id: string }>(
      `SELECT reader.id ${projectReaderFromSql("$1", "reader", "reader_member")}
        WHERE ${projectReaderPredicateSql("$1", "$4", "reader")} AND NOT EXISTS (
          SELECT 1 FROM artifacts document WHERE document.space_id = $1 AND document.id = $2
             AND ${versionShownSql("project_document", "document.id", "$3")} AND ${readAloneSql("document", "reader.id")})
        ORDER BY reader.id`, [spaceId, artifactId, versionId, projectId])).rows.map((row) => row.id);
  },
  async sharedForGood(db, spaceId, shown, projectId) {
    if (!shown.length) return [];
    const { rows } = await db.query<{ id: string; version_id: string }>(
      `SELECT document.id, shown.version_id FROM unnest($2::varchar[], $3::varchar[]) AS shown(artifact_id, version_id)
         JOIN artifacts document ON document.space_id = $1 AND document.id = shown.artifact_id AND document.project_id = $4
        WHERE ${versionShownSql("project_document", "document.id", "shown.version_id")}`,
      [spaceId, shown.map((each) => each.endpointId), shown.map((each) => each.versionId), projectId]);
    const shared = await sharedForGood(db, spaceId, projectId, "artifact", rows.map((row) => row.id));
    return rows.flatMap((row) => shared.has(row.id) ? [`${row.id}:${row.version_id}`] : []);
  },
  /** The document itself moves on to a new version, so whoever reads it now will read that. */
  newVersionReaders: async (db, spaceId, artifactIds) => (await db.query<{ user_id: string }>(
    `SELECT member.user_id FROM space_memberships member
      WHERE member.space_id = $1 AND member.status = 'active' AND EXISTS (
        SELECT 1 FROM artifacts document WHERE document.space_id = $1 AND document.id = ANY($2::varchar[])
           AND ${readAloneSql("document", "member.user_id")})`, [spaceId, artifactIds])).rows.map((row) => row.user_id),
  writes: {
    /** Whoever added it while they read the Project, or a Project owner who can read it; a removed one is judged as if it were there. */
    manageable: async (db, actor, artifactIds) => (await db.query<{ id: string }>(
      `SELECT document.id
         FROM (SELECT (jsonb_populate_record(stored, '{"file_version_id": null}')).* FROM artifacts stored
                WHERE stored.space_id = $1 AND stored.id = ANY($2::varchar[]) AND stored.artifact_type = 'project_document') document
        WHERE ${projectReadAccessSql("document.space_id", "document.project_id", "$3")}
          AND (document.owner_user_id = $3 OR (${projectOwnerLevelSql("document.space_id", "document.project_id", "$3")} AND ${readAloneSql("document", "$3")}))`,
      [actor.spaceId, artifactIds, actor.userId])).rows.map((row) => row.id),
    isOwn: async (db, actor, artifactId) => (await db.query(
      "SELECT 1 FROM artifacts WHERE space_id = $1 AND id = $2 AND owner_user_id = $3", [actor.spaceId, artifactId, actor.userId])).rows.length > 0,
    async attach(tx, actor, target, version) {
      const id = randomUUID(), { mime, format } = documentType(version);
      await insertArtifactRow(tx, {
        id, spaceId: actor.spaceId, projectId: target.project_id, ownerUserId: actor.userId, visibility: "private",
        artifactType: "project_document", title: (version.title ?? version.file_name).slice(0, 512), content: null,
        fileVersionId: version.version_id, mimeType: mime, canonicalFormat: format,
        metadata: { size_bytes: version.byte_size },
      });
      return { endpointId: id };
    },
    async versionAdded(tx, actor, artifactId, version) {
      const { mime, format } = documentType(version);
      await tx.query(
        `UPDATE artifacts SET file_version_id = $3, mime_type = $4, export_formats_json = $5::jsonb, canonical_format = $6,
                metadata_json = COALESCE(metadata_json::jsonb, '{}'::jsonb) || jsonb_build_object('size_bytes', $7::bigint), updated_at = now()
          WHERE space_id = $1 AND id = $2`,
        [actor.spaceId, artifactId, version.version_id, mime, JSON.stringify([mime]), format, version.byte_size]);
    },
    // Its gate asks for an active use (`contentScopeSql`), so there is nothing to change on the Artifact itself.
    detach: async () => undefined,
    restore: async () => undefined,
  },
};

/** Called from every init path that opens a Project document; safe to repeat. */
export function registerProjectDocumentFiles(): void {
  fileUseSites.register("artifacts", projectDocumentFiles);
}
