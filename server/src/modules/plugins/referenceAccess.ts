import type { OperationActor } from "@rainver/protocol";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import type { ContentAccessDecision } from "../access/contentAccessTypes.js";
import { sourceLineageReadable } from "../retrieval/sourcePolicy.js";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { contentAclProjects } from "../runtimeContext/retrievalProjects.js";
import { UNKNOWN_AUDIENCE } from "./runAudience.js";

export type PluginReference = { type: "task" | "artifact" | "space_object"; id: string };

/**
 * The closure a resolved reference must satisfy for the actor's current
 * readers: the canonical content gate answers `full` for every reader
 * (oversight excluded: copying into a shared Run output is publication), and
 * an Agent's Run never reaches another Project's content. Shared by the port
 * at execution and by the release recheck. Returns owner/visibility for taint.
 */
export async function readPluginReference<Type extends PluginReference["type"]>(
  db: Queryable,
  actor: OperationActor,
  ref: { type: Type; id: string },
  readers: readonly string[],
  decide: (db: Queryable, identity: SpaceUserIdentity, type: Type, id: string, options: { includeOversight: false }) => Promise<ContentAccessDecision>,
  run: { project_id: string | null; agent_id: string | null } | null,
  boundProject?: string,
): Promise<{ ownerUserId: string | null; visibility: 'private' | 'selected_users' | 'space_shared' } | null> {
  if (!readers.length || readers.includes(UNKNOWN_AUDIENCE)) return null;
  for (const userId of readers) if (await decide(db, {spaceId: actor.space_id, userId}, ref.type, ref.id, {includeOversight: false}) !== 'full') return null;
  // A Note's text answers to its Source lineage too (inherited lineage included): every
  // reader, and the Agent reading for them, must still be admitted by each Source.
  if (ref.type === 'space_object') {
    const agentId = actor.principal.kind === 'agent' ? actor.agent_id ?? null : null;
    for (const userId of readers) if (!await sourceLineageReadable(db, actor.space_id, 'note', [ref.id], {viewerUserId: userId, agentId})) return null;
  }
  // A Project-bound operation references only its bound Project's own objects, for a person too.
  // A space object (a Note through the `notes.read` port) may also belong to no Project at all —
  // a reusable personal Note — but its whole Project closure (owner Project and every Project it
  // is shared with) must stay inside the bound Project.
  if (boundProject !== undefined) {
    if (ref.type === 'space_object') {
      if ((await contentAclProjects(db, actor.space_id, ref.type, ref.id)).some(p => p !== boundProject)) return null;
    } else {
      const table = ref.type === 'task' ? 'tasks' : 'artifacts';
      const own = (await db.query<{project_id: string | null}>(`SELECT project_id FROM ${table} WHERE id=$1 AND space_id=$2`, [ref.id, actor.space_id])).rows[0]?.project_id ?? null;
      if (own !== boundProject) return null;
    }
  }
  if (actor.principal.kind === 'agent') {
    const agent = (await db.query<{access_project_id: string | null}>('SELECT access_project_id FROM agents WHERE id=$1 AND space_id=$2', [actor.agent_id, actor.space_id])).rows[0];
    const bound = run?.project_id ?? agent?.access_project_id ?? null;
    if (agent?.access_project_id && run?.project_id && agent.access_project_id !== run.project_id) return null;
    const table = {task: 'tasks', artifact: 'artifacts', space_object: 'space_objects'}[ref.type];
    const own = ref.type === 'space_object' ? null : (await db.query<{project_id: string | null}>(`SELECT project_id FROM ${table} WHERE id=$1 AND space_id=$2`, [ref.id, actor.space_id])).rows[0]?.project_id ?? null;
    const projects = new Set([...await contentAclProjects(db, actor.space_id, ref.type, ref.id), ...(own ? [own] : [])]);
    if (bound ? [...projects].some(p => p !== bound) : projects.size > 0) return null;
  }
  const definition = contentResourceDefinition(ref.type)!;
  const row = (await db.query<{owner: string | null; visibility: string}>(`SELECT ${definition.ownerColumn} AS owner, visibility FROM ${definition.tableName} WHERE id=$1 AND space_id=$2`, [ref.id, actor.space_id])).rows[0];
  if (!row) return null;
  const visibility = row.visibility === 'space_shared' || row.visibility === 'selected_users' ? row.visibility : 'private';
  return {ownerUserId: row.owner, visibility};
}
