import { createHash } from "node:crypto";
import type { OfflineNote } from "@rainver/protocol";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { sourceLineageReadableTargets } from "../retrieval/sourcePolicy.js";
import { canWriteProject } from "../projects/access.js";
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { canonical } from "../systemActions/operations/requestIdentity.js";
import { noteOrganizerState, type NoteOrganizerState } from "./noteOrganizerState.js";
import { NOTE_FROM, notePlacementsJoin } from "./knowledgeRepositoryRows.js";

export function stateHash(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function organization(
  id: string,
  visibility: string,
  detail: Record<string, unknown>,
  organizer: NoteOrganizerState,
  files: OfflineNote["files"],
) {
  const favorite = organizer.favorites?.[id] ?? false;
  const folders: OfflineNote["folders"] = {};
  for (const [folder, entries] of Object.entries(organizer.folders ?? {})) {
    if (entries[id]) folders[folder] = entries[id];
  }
  const metadata = createHash("sha256")
    .update(
      canonical([
        visibility,
        detail.primary_project_id,
        detail.title,
        detail.status,
        detail.placements,
        favorite,
        folders,
        files,
        ...(detail.display_mode ? [detail.display_mode] : []),
        ...(detail.metadata_revision || detail.type_revision ? [detail.metadata_revision, detail.type_revision] : []),
      ]),
    )
    .digest("hex");
  const bodyScope = createHash("sha256")
    .update(canonical([visibility, detail.primary_project_id, detail.status]))
    .digest("hex");
  return { favorite, folders, metadata, bodyScope };
}

// Complete inventory, including Trash. A missing state means an online writer
// advanced the version. Seed only on the individually authorized detail read.
export async function inventory(db: Queryable, person: SpaceUserIdentity) {
  const { spaceId, userId } = person;
  const rows = (
    await db.query<{
      id: string;
      primary_project_id: string | null;
      visibility: string;
      files: OfflineNote["files"];
      version: number;
      generation: string | null;
      hash: string;
    }>(
      `SELECT so.id,so.visibility,so.primary_project_id,so.title,n.status,n.version,n.display_mode,n.metadata_revision,
       COALESCE((SELECT ty.revision FROM note_types ty WHERE ty.space_id=n.space_id AND ty.id=n.note_type_id),0) AS type_revision,
       note_placements.items AS placements,b.generation,encode(sha256(b.state),'hex') AS hash,
       COALESCE((SELECT json_agg(json_build_object('id',r.operation,'filename',r.filename,
         'size',octet_length(r.attachment)) ORDER BY r.operation)
         FROM note_offline_receipts r WHERE r.note_id=so.id AND r.user_id=$2 AND r.space_id=$1
         AND r.filename IS NOT NULL),'[]'::json) AS files
     FROM ${NOTE_FROM} ${notePlacementsJoin("$2")}
     LEFT JOIN note_offline_bases b ON b.note_id=n.object_id AND b.version=n.version
     WHERE so.space_id=$1 AND so.owner_user_id=$2
       AND ${contentReadSql("space_object", "so", "$2", { includeOversight: false })}
       AND (${contentAccessLevelSql({
         definition: contentResourceDefinition("space_object")!,
         alias: "so",
         userExpr: "$2",
         includeOversight: false,
       })})='full'
     ORDER BY so.id`,
      [spaceId, userId],
    )
  ).rows;
  const allowed = await sourceLineageReadableTargets(
    db,
    spaceId,
    "note",
    rows.map((row) => row.id),
    { viewerUserId: userId },
  );
  const organizer = await noteOrganizerState(db, userId);
  const writable = new Map<string, boolean>();
  const items = [];
  for (const row of rows) {
    const { id, version, generation, primary_project_id: project } = row;
    if (!allowed.has(id)) continue;
    if (project) {
      if (!writable.has(project)) writable.set(project, await canWriteProject(db, spaceId, project, userId));
      if (!writable.get(project)) continue;
    }
    const { metadata, bodyScope } = organization(id, row.visibility, row, organizer, row.files);
    items.push({ id, base: generation ? { version, generation, metadata, bodyScope, stateHash: row.hash } : null });
  }
  return items;
}
