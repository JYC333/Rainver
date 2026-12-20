import type { Queryable } from '../routeUtils/common.js'
import { hidden, OperationError } from '../systemActions/operations/errors.js'
import { projectOwningCollection } from '../knowledge/noteProjectFolders.js'

export type NoteGrant = { mode: 'off' | 'read' | 'write'; folder_id: string | null; revision: number }

export const personalNoteAgent = `a.agent_kind='standard' AND a.visibility='private' AND a.access_project_id IS NULL AND a.project_id IS NULL AND a.owner_user_id IS NOT NULL AND (a.source_role_id IS NULL OR position('.' in a.source_role_id)=0) AND EXISTS (SELECT 1 FROM spaces s WHERE s.id=a.space_id AND s.type='personal' AND s.created_by_user_id=a.owner_user_id)`

export async function changeNoteGrant(db: Queryable, space: string, owner: string, agent: string, grant: NoteGrant) {
  if (grant.folder_id) {
    if (!(await db.query('SELECT id FROM note_collections WHERE space_id=$1 AND id=$2 FOR SHARE', [space, grant.folder_id])).rows.length
      || await projectOwningCollection(db, space, grant.folder_id)) throw hidden()
  }
  const changed = await db.query(`UPDATE agents a SET note_access=$4,note_folder_id=$5,note_grant_revision=note_grant_revision+1,updated_at=now()
    WHERE a.space_id=$1 AND a.owner_user_id=$2 AND a.id=$3 AND a.note_grant_revision=$6
      AND a.note_access IS NOT NULL AND ${personalNoteAgent} RETURNING id`,
    [space, owner, agent, grant.mode, grant.folder_id, grant.revision])
  if (!changed.rows.length) throw new OperationError('operation_conflict', 409)
}

/** Personal, direct and owner-only. Bind both the grant generation and the
 * Session to the manual Run. No invitation inherits its inviter's grant. */
export async function noteGrantForTurn(db: Queryable, space: string, user: string, agent: string) {
  return (await db.query<NoteGrant>(`SELECT note_access AS mode, note_folder_id AS folder_id, note_grant_revision AS revision
    FROM agents a WHERE a.space_id=$1 AND a.owner_user_id=$2 AND a.id=$3 AND a.status='active'
    AND a.note_access IS NOT NULL AND ${personalNoteAgent} FOR SHARE`, [space,user,agent])).rows[0]
}

export async function liveNoteGrant(db: Queryable, space: string, user: string, run: string, write: boolean, recheck = false) {
  const { isPersonalAssistantWebRun } = await import('./personalAssistant.js')
  const record = (await db.query<import('../runs/repository.js').RunRecord>(
    "SELECT * FROM runs WHERE id=$1 AND space_id=$2 AND instructed_by_user_id=$3 AND status='running' AND trigger_origin='manual' AND parent_run_id IS NULL FOR SHARE",
    [run,space,user])).rows[0]
  if (record && await isPersonalAssistantWebRun(db,record)) return {mode:'write',folder_id:null,revision:0} as const
  const row = (await db.query<NoteGrant>(`SELECT a.note_access AS mode,a.note_folder_id AS folder_id,a.note_grant_revision AS revision
    FROM runs r JOIN agents a ON a.id=r.agent_id AND a.space_id=r.space_id
    JOIN sessions s ON s.id=r.session_id AND s.space_id=r.space_id
    WHERE r.space_id=$1 AND r.instructed_by_user_id=$2 AND r.id=$3 AND a.owner_user_id=$2 AND s.user_id=$2
      AND s.status='active' AND (r.status='running' OR $4::boolean) AND a.status='active' AND r.visibility='private'
      AND r.trigger_origin='manual' AND r.parent_run_id IS NULL AND s.room_id IS NULL
      AND s.project_id IS NULL AND r.project_id IS NULL AND s.project_folder_id IS NULL
      AND r.model_override_json->>'note_grant_revision'=a.note_grant_revision::text
      AND ${personalNoteAgent} FOR SHARE OF a,r,s`,[space,user,run,recheck])).rows[0]
  if (!row || (row.mode !== 'write' && (write || row.mode !== 'read'))) throw hidden()
  if (row.folder_id && await projectOwningCollection(db,space,row.folder_id)) throw hidden()
  return row
}

export async function requirePrivateNote(db: Queryable, space: string, user: string, id: string, grant: NoteGrant) {
  if (!(await db.query(`SELECT o.id FROM space_objects o JOIN notes n ON n.object_id=o.id AND n.space_id=o.space_id
    WHERE o.space_id=$1 AND o.owner_user_id=$2 AND o.id=$3 AND o.visibility='private' AND o.primary_project_id IS NULL
      AND o.deleted_at IS NULL AND n.status='active' AND ($4::varchar IS NULL OR EXISTS
        (SELECT 1 FROM note_collection_items i WHERE i.note_id=o.id AND i.space_id=o.space_id AND i.collection_id=$4))
    FOR SHARE OF o,n`,[space,user,id,grant.folder_id])).rows.length) throw hidden()
}
