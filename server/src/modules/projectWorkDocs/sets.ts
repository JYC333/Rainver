import { WorkDocGroupSchema, type WorkDocGroup } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { settingsGroups, type WorkDocSettingsRow } from "./settings.js";

/**
 * One set of work documents: the Project's main one (`id` null), or a directory
 * of its own beside it (`project_work_doc_collections`). Both have the same
 * structure and their own groups, so everything that places, numbers or lists
 * documents works on one set, never across them.
 */
export interface WorkDocSet {
  spaceId: string;
  projectId: string;
  id: string | null;
  /** Null for the main set. */
  name: string | null;
  goal: string | null;
  acceptance: string | null;
  folderId: string | null;
  groups: WorkDocGroup[];
}

export const mainSet = (settings: Pick<WorkDocSettingsRow, "space_id" | "project_id" | "folder_id" | "groups_json">): WorkDocSet =>
  ({ spaceId: settings.space_id, projectId: settings.project_id, id: null, name: null, goal: null, acceptance: null, folderId: settings.folder_id, groups: settingsGroups(settings) });

/** The directories of their own, oldest first. */
export async function listDirectories(db: Queryable, spaceId: string, projectId: string): Promise<WorkDocSet[]> {
  const rows = (await db.query<{ id: string; name: string; goal: string; acceptance: string; folder_id: string | null; groups_json: unknown }>(
    `SELECT id, name, goal, acceptance, folder_id, groups_json FROM project_work_doc_collections WHERE space_id=$1 AND project_id=$2 ORDER BY created_at, id`, [spaceId, projectId],
  )).rows;
  return rows.map(row => ({ spaceId, projectId, id: row.id, name: row.name, goal: row.goal, acceptance: row.acceptance, folderId: row.folder_id, groups: settingsGroups(row) }));
}

/** Every set of the Project, the main one first. */
export async function loadSets(db: Queryable, settings: Pick<WorkDocSettingsRow, "space_id" | "project_id" | "folder_id" | "groups_json">): Promise<WorkDocSet[]> {
  return [mainSet(settings), ...await listDirectories(db, settings.space_id, settings.project_id)];
}

/** Stores a set's groups. The caller holds the Project's setting row, which every writer of either takes first. */
export async function saveGroups(db: Queryable, set: WorkDocSet, groups: readonly WorkDocGroup[]): Promise<void> {
  const stored = JSON.stringify(WorkDocGroupSchema.array().parse(groups));
  if (set.id === null) await db.query(`UPDATE project_work_doc_settings SET groups_json=$3::jsonb, revision=revision+1, updated_at=now() WHERE space_id=$1 AND project_id=$2`, [set.spaceId, set.projectId, stored]);
  else await db.query(`UPDATE project_work_doc_collections SET groups_json=$4::jsonb, updated_at=now() WHERE space_id=$1 AND project_id=$2 AND id=$3`, [set.spaceId, set.projectId, set.id, stored]);
}

/** What the Project's current Brief says it is for; null while it has none. */
export async function projectGoal(db: Queryable, spaceId: string, projectId: string): Promise<string | null> {
  return (await db.query<{ goal: string | null }>(
    `SELECT b.goal FROM projects p JOIN project_brief_versions b ON b.id=p.active_brief_version_id AND b.project_id=p.id AND b.space_id=p.space_id WHERE p.space_id=$1 AND p.id=$2`, [spaceId, projectId],
  )).rows[0]?.goal?.trim() || null;
}
