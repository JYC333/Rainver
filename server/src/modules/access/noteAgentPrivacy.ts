import { AsyncLocalStorage } from "node:async_hooks";
import type { Queryable } from "../routeUtils/common.js";

type AgentRead = { explicitNote?: { spaceId: string; id: string; runId: string } };
const reads = new AsyncLocalStorage<AgentRead>();

export function asNoteAgentReader<T>(read: AgentRead, run: () => T): T {
  return reads.run(read, run);
}
export function isNoteAgentRead(): boolean {
  return reads.getStore() !== undefined;
}

export function publicToAgentsNoteSql(space: string, note: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM notes privacy_note JOIN note_types privacy_type
      ON privacy_type.id=privacy_note.note_type_id AND privacy_type.space_id=privacy_note.space_id
    WHERE privacy_note.object_id=${note} AND privacy_note.space_id=${space} AND privacy_type.agent_private
  )`;
}

function literal(value: string): string {
  // Identifiers are native Rainver identifiers and never freeform SQL text.
  if (!/^[a-zA-Z0-9_-]{1,36}$/.test(value)) return "NULL";
  return `'${value}'`;
}

function grantSql(space: string, note: string, run: string, write = false): string {
  return `EXISTS (
    SELECT 1 FROM private_note_agent_grants g
      JOIN space_objects o ON o.id=g.note_id AND o.space_id=g.space_id
      JOIN runs r ON r.id=${run} AND r.agent_id=g.agent_id AND r.instructed_by_user_id=g.owner_id
      JOIN agents a ON a.id=r.agent_id AND a.space_id=r.space_id
      JOIN sessions s ON s.id=r.session_id AND s.space_id=r.space_id
    WHERE g.space_id=${space} AND g.note_id=${note} AND o.owner_user_id=g.owner_id
      AND r.space_id=g.space_id AND r.status='running' AND r.visibility='private'
      AND r.project_id IS NULL AND r.parent_run_id IS NULL AND r.trigger_origin='manual'
      AND (s.agent_id IS NULL OR s.agent_id=r.agent_id) AND s.user_id=g.owner_id AND s.status='active' AND s.room_id IS NULL
      AND s.project_id IS NULL AND s.project_folder_id IS NULL
      AND (s.metadata_json->'wechat_personal' IS DISTINCT FROM 'true'::jsonb
        OR s.metadata_json->'assistant_web_only' = 'true'::jsonb)
      AND r.model_override_json->'wechat_reply' IS DISTINCT FROM 'true'::jsonb
      AND NOT EXISTS (SELECT 1 FROM runs shared_run
        WHERE shared_run.space_id=s.space_id AND shared_run.session_id=s.id
          AND (shared_run.agent_id IS DISTINCT FROM a.id OR shared_run.instructed_by_user_id IS DISTINCT FROM g.owner_id))
      AND a.owner_user_id=g.owner_id AND a.status='active' AND a.visibility='private'
      AND a.agent_kind='standard' AND a.access_project_id IS NULL AND a.project_id IS NULL
      ${write ? "AND g.can_write" : ""}
  )`;
}

/** Used by content ACLs inside an Agent tool call. An explicit direct request
 * grants just its addressed Note, never links, ancestors, or search hits. */
export function noteAgentContentSql(space: string, note: string): string {
  const explicit = reads.getStore()?.explicitNote;
  const ordinary = publicToAgentsNoteSql(space, note);
  return explicit ? `(${ordinary} OR (${space}=${literal(explicit.spaceId)} AND
    ${note}=${literal(explicit.id)} AND ${grantSql(space, note, literal(explicit.runId))}))` : ordinary;
}

export async function noteAgentReadableIds(db: Queryable, space: string, ids: readonly string[], explicit = false, lockTypes = false) {
  if (!ids.length) return new Set<string>();
  if (lockTypes) await db.query(`SELECT ty.id FROM note_types ty WHERE ty.space_id=$1
    AND ty.id IN (SELECT n.note_type_id FROM notes n WHERE n.space_id=$1 AND n.object_id=ANY($2::varchar[]))
    ORDER BY ty.id FOR SHARE`, [space, ids]);
  const { rows } = await db.query<{ id: string }>(`SELECT candidate.id FROM unnest($2::varchar[]) AS candidate(id)
    WHERE ${explicit ? noteAgentContentSql("$1", "candidate.id") : publicToAgentsNoteSql("$1", "candidate.id")}`, [space, ids]);
  return new Set(rows.map(row => row.id));
}

export async function holdAgentNotePrivacy(db: Queryable, space: string, id: string, run: string | null, write = false) {
  // Caller holds the Note root. Type edits serialize with this read while
  // type changes on the Note itself serialize with the root.
  const type = (await db.query<{ agent_private: boolean }>(`SELECT ty.agent_private
    FROM notes n JOIN note_types ty ON ty.id=n.note_type_id AND ty.space_id=n.space_id
    WHERE n.space_id=$1 AND n.object_id=$2 FOR SHARE OF ty`, [space, id])).rows[0];
  if (!type?.agent_private) return true;
  if (!run) return false;
  return Boolean((await db.query(`SELECT 1 WHERE ${grantSql("$1", "$2", "$3", write)}`, [space, id, run])).rows.length);
}

/** Hold the root and its type until an ordinary Agent-facing derivative is committed. */
export async function holdPublicAgentNote(db: Queryable, space: string, note: string): Promise<boolean> {
  const root = await db.query(`SELECT 1 FROM space_objects WHERE space_id=$1 AND id=$2
    AND object_type='note' AND deleted_at IS NULL FOR SHARE`, [space, note]);
  return root.rows.length > 0 && await holdAgentNotePrivacy(db, space, note, null);
}
