import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { contentFullReadSql } from "../access/contentAccessSql.js";
import { artifactsWithFurtherGate } from "../access/artifactGateCandidates.js";
import { projectReaderFromSql, projectReaderPredicateSql } from "../access/projectAuthority.js";
import type { Queryable } from "../routeUtils/common.js";
import { sourceItemFullContentReadClause } from "../access/contentAccessSql.js";
import { sourceSnapshotFullReadClause } from "../access/sourceSnapshotReadSql.js";

/*
 * The one test of "shared with the Project already", which decides what an Agent may take for shared on its own:
 * `file.add`, `file.import`, `file.share.propose`, the files that a shared conversation is told of, and the address of a
 * Source item all ask here. Everybody who reads the Project reads the row in full now, each as that person alone, and who
 * joins later will too, because nothing but the Project decides. A further gate on one of these rows belongs here, or in
 * the declaration of its access.
 */

/** Rows a file or an address is read through. An `original` is the Artifact of a stored capture, read through its item, which the caller asks about with the capture. */
type RowKind = "artifact" | "original" | "source_item" | "source_snapshot";

const readsArtifact = (row: string, user: string) => `${contentFullReadSql("artifact", row, user, { includeOversight: false })}`;
const KINDS: Record<RowKind, { resource: string; undelivered?: string; reads: (row: string, user: string) => string }> = {
  artifact: { resource: "artifact", reads: readsArtifact },
  original: { resource: "artifact", reads: readsArtifact },
  source_item: { resource: "source_item", undelivered: "row.connection_id IS NULL AND row.deleted_at IS NULL", reads: sourceItemFullContentReadClause },
  source_snapshot: { resource: "source_snapshot", undelivered: "row.connection_id IS NULL", reads: sourceSnapshotFullReadClause },
};

/** Those of these rows that are shared with the Project for good. */
export async function sharedForGood(db: Queryable, spaceId: string, projectId: string, kind: RowKind, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const { resource, undelivered = "true", reads } = KINDS[kind], { tableName, projectColumn, accessProjectColumn, projectFolderColumn } = contentResourceDefinition(resource)!;
  const ofProject = [projectColumn, accessProjectColumn].flatMap((column) => column ? [`(row.${column} IS NULL OR row.${column} = $3)`] : []);
  // The columns alone do not say that the folder is one of this Project.
  if (projectFolderColumn) {
    ofProject.push(`(row.${projectFolderColumn} IS NULL OR EXISTS (SELECT 1 FROM project_folders folder
      WHERE folder.space_id = row.space_id AND folder.id = row.${projectFolderColumn} AND folder.project_id = $3))`);
  }
  const found = (await db.query<{ id: string }>(
    `SELECT row.id FROM ${tableName} row
      WHERE row.space_id = $1 AND row.id = ANY($2::varchar[]) AND row.visibility = 'space_shared' AND row.access_level = 'full' AND ${undelivered} AND ${ofProject.join(" AND ")}
        AND NOT EXISTS (SELECT 1 ${projectReaderFromSql("$1", "reader", "reader_member")} WHERE ${projectReaderPredicateSql("$1", "$3", "reader")} AND NOT (${reads("row", "reader.id")}))`,
    [spaceId, [...new Set(ids)], projectId])).rows.map((row) => row.id);
  const gated = resource === "artifact" ? await artifactsWithFurtherGate(db, spaceId, found, { asOriginals: kind === "original" }) : new Set();
  return new Set(found.filter((id) => !gated.has(id)));
}
