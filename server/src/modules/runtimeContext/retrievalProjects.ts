import type { RetrievalObjectType } from "@rainver/protocol";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import type { Queryable } from "../routeUtils/common.js";

/** Current ownership, retained access, active shares and folder scope for each requested row. */
async function contentProjectsById(db: Queryable, spaceId: string, type: string, ids: string[]) {
  const result = new Map<string, string[]>();
  const definition = contentResourceDefinition(type);
  if (!definition || !ids.length) return result;
  const own = definition.projectColumn ? `r.${definition.projectColumn}` : "NULL::varchar";
  const retained = definition.accessProjectColumn ? `r.${definition.accessProjectColumn}` : "NULL::varchar";
  const folder = definition.projectFolderColumn;
  const share = definition.projectShare;
  const { rows } = await db.query<{ id: string; projects: string[] }>(
    `SELECT r.id, array_remove(ARRAY[${own}, ${retained}, ${folder ? "folder.project_id" : "NULL::varchar"}], NULL)
       ${share ? `|| ARRAY(SELECT s.${share.projectColumn} FROM ${share.tableName} s
         WHERE ${own} IS NOT NULL AND s.space_id=r.space_id AND s.${share.resourceColumn}=r.id AND s.${share.revokedColumn} IS NULL)` : ""} AS projects
     FROM ${definition.tableName} r
     ${folder ? `LEFT JOIN project_folders folder ON folder.space_id=r.space_id AND folder.id=r.${folder}` : ""}
     WHERE r.space_id=$1 AND r.id=ANY($2::varchar[])`, [spaceId, ids]);
  for (const row of rows) result.set(row.id, row.projects);
  return result;
}

export async function contentAclProjects(db: Queryable, spaceId: string, resourceType: string, resourceId: string): Promise<string[]> {
  return (await contentProjectsById(db, spaceId, resourceType, [resourceId])).get(resourceId) ?? [];
}

const contentTypes: Partial<Record<RetrievalObjectType, string>> = {
  knowledge_item: "space_object", note: "space_object", source: "space_object", claim: "space_object",
  memory_entry: "memory", source_item: "source_item", extracted_evidence: "extracted_evidence",
};
export interface RetrievalProjectRef { objectType: RetrievalObjectType; objectId: string }

/** Ranked items retain separate project sets even when several depend on the same evidence origin. */
export async function retrievalProjectsByItem(db: Queryable, spaceId: string, items: readonly RetrievalProjectRef[]) {
  const projects = new Map<string, string[]>();
  const dependencies = new Map<string, Map<string, Set<string>>>();
  const inquiries = new Set<string>();
  const evidence = new Set<string>();
  function depend(key: string, type: string, id: string | null) {
    if (!id) return;
    let byId = dependencies.get(type);
    if (!byId) dependencies.set(type, byId = new Map());
    let readers = byId.get(id);
    if (!readers) byId.set(id, readers = new Set());
    readers.add(key);
  }
  for (const { objectType, objectId } of items) {
    const key = `${objectType}:${objectId}`;
    if (projects.has(key)) continue;
    projects.set(key, objectType === "project_public_summary" ? [objectId] : []);
    const contentType = contentTypes[objectType];
    if (contentType) depend(key, contentType, objectId);
    if (objectType === "inquiry_thread") inquiries.add(objectId);
    if (objectType === "extracted_evidence") evidence.add(objectId);
  }
  if (inquiries.size) {
    const { rows } = await db.query<{ object_id: string; project_id: string | null }>(
      "SELECT object_id,project_id FROM inquiry_threads WHERE space_id=$1 AND object_id=ANY($2::varchar[])", [spaceId,[...inquiries]]);
    for (const row of rows) if (row.project_id) projects.get(`inquiry_thread:${row.object_id}`)!.push(row.project_id);
  }
  if (evidence.size) {
    const { rows } = await db.query<{ id: string; item_id: string | null; snapshot_id: string | null; object_id: string | null }>(
      `SELECT id,COALESCE(source_item_id,origin_source_item_id) AS item_id,source_snapshot_id AS snapshot_id,source_object_id AS object_id
         FROM extracted_evidence WHERE space_id=$1 AND id=ANY($2::varchar[])`, [spaceId,[...evidence]]);
    for (const row of rows) {
      const key = `extracted_evidence:${row.id}`;
      depend(key, "source_item", row.item_id);
      depend(key, "source_snapshot", row.snapshot_id);
      depend(key, "space_object", row.object_id);
    }
  }
  for (const [type, byId] of dependencies) {
    const byResource = await contentProjectsById(db, spaceId, type, [...byId.keys()]);
    for (const [id, owners] of byResource) {
      for (const key of byId.get(id)!) projects.get(key)!.push(...owners);
    }
  }
  return projects;
}
