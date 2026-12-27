import { lineageConnectionIds } from "../retrieval/objectLineageRead.js";
import { holdAgentNotePrivacy, noteAgentContentSql, publicToAgentsNoteSql } from "../access/noteAgentPrivacy.js";
import { isDeepStrictEqual } from 'node:util'
import type { PersonalAccountReadRequest } from '@rainver/protocol'
import { contentAccessLevelSql, contentAccessSql, roomAudienceMemberSql, roomConversationAudienceSql } from '../access/contentAccessSql.js'
import { pinReaderAuthority, serializeReaderAuthority } from '../access/readerAuthority.js'
import type { SourceDependencyCollector } from './personalSourceRelease.js'
import { contentResourceDefinition } from '../access/contentAccessRegistry.js'
import { assertProjectReadable } from '../projects/access.js'
import { HttpError, type Queryable } from '../routeUtils/common.js'
import type { AgentRunRecord } from '../runs/repository.js'
import { liveNoteGrant, requirePrivateNote, type NoteGrant } from './noteGrant.js'
import type { Delivery } from './personalAccountDelivery.js'

const refuse = (): never => { throw new HttpError(403, 'Note unavailable for this conversation') }
type Selector = Extract<PersonalAccountReadRequest,{ kind: 'entry' }>
export function noteSelector(run: Pick<AgentRunRecord,'space_id'|'project_id'>, raw: unknown): Selector {
  const {read,note_id,q,block_id,text_offset,text_version,include_metadata} = raw as Record<string,unknown>
  if (!['notes.get','notes.list','notes.block_reference','notes.block_backlinks','notes.revisions','notes.links','notes.backlinks'].includes(String(read))) return refuse()
  if (read !== 'notes.list' && typeof note_id !== 'string') return refuse()
  const query: Record<string,string> = {}
  if (read === 'notes.list') {
    query.limit = '4'
    query.status = 'active'
    if (typeof q === 'string') query.q = q
    if (run.project_id) query.project_id = run.project_id
  } else if (read === 'notes.block_reference') {
    if (typeof block_id !== 'string') return refuse()
    query.block_id = block_id
    if (text_version) query.version = String(text_version)
  } else if (read === 'notes.get' && text_offset !== undefined) {
    query.text_offset = String(text_offset)
    query.text_limit = '4000'
    if (text_version) query.text_version = String(text_version)
  } else if (read === 'notes.revisions') {
    query.limit = '3'
    if (text_version) query.version = String(text_version)
  }
  if (read === 'notes.get' && include_metadata === true) query.include_metadata = 'true'
  return { kind: 'entry', read: read as Selector['read'], space_id: run.space_id,
    params: typeof note_id === 'string' ? { noteId: note_id } : {}, query }
}

// A viewer's classification controls are personal. Compare and release the
// same projection, leaving the document and its source metadata untouched.
function stripPersonalControls(value: unknown) {
  const row = (value as {result?: Record<string, unknown>}).result
  if (!row || typeof row !== 'object') return
  delete row.current_user_can_classify
  delete row.current_user_can_edit
  if (Array.isArray(row.items)) {
    for (const item of row.items) if (item && typeof item === 'object') {
      delete item.current_user_can_classify
      delete item.current_user_can_edit
    }
  }
}

/** Follow Room admission's Project → Room order before holding the Session.
 * The audience and its live grants are still rechecked under those locks. */
export async function lockNoteAudienceRows(db: Queryable, run: Pick<AgentRunRecord,'space_id'|'session_id'>, nowait = false) {
  if (!run.session_id) return
  const scope = (await db.query<{project_id:string|null;room_id:string|null}>(
    'SELECT project_id,room_id FROM sessions WHERE id=$1 AND space_id=$2',[run.session_id,run.space_id])).rows[0]
  if (!scope?.project_id) return
  const lock = nowait ? 'FOR SHARE NOWAIT' : 'FOR SHARE'
  await db.query(`SELECT id FROM projects WHERE id=$1 AND space_id=$2 ${lock}`,[scope.project_id,run.space_id])
  if (scope.room_id) await db.query(`SELECT id FROM rooms WHERE id=$1 AND space_id=$2 ${lock}`,[scope.room_id,run.space_id])
}

export async function noteAudience(db: Queryable, run: Pick<AgentRunRecord, 'id' | 'space_id' | 'project_id' | 'session_id'>, user: string, input: PersonalAccountReadRequest, recheck = false, automatic = false) {
  if (!run.session_id || input.kind !== 'entry' || input.space_id !== run.space_id) return refuse()
  const space = run.space_id, project = run.project_id
  const selectedNote = input.params?.noteId;
  let grant: NoteGrant | undefined
  let audience = [user]
  let roomId: string | null = null
  if (!project) {
    grant = await liveNoteGrant(db,space,user,run.id,false,recheck)
    if (grant.folder_id && input.read === 'notes.list') input.query = {...input.query,collection_id:grant.folder_id}
  } else {
    const session = (await db.query<{room_id:string|null;user_id:string}>(`SELECT room_id,user_id FROM sessions
      WHERE space_id=$1 AND id=$2 AND project_id=$3 AND status='active' FOR SHARE`, [space,run.session_id,project])).rows[0]
    if (!session) return refuse()
    await assertProjectReadable(db,space,project,user)
    if (session.room_id) {
      roomId = session.room_id
      audience = (await db.query<{id:string}>(`SELECT u.id FROM rooms room JOIN users u ON ${roomAudienceMemberSql('room','u')}
        WHERE room.space_id=$1 AND room.id=$2 AND room.project_id=$3 AND room.status='active'
          AND ${roomConversationAudienceSql('room.space_id','$4::varchar','u.id')} ORDER BY u.id`,
        [space,session.room_id,project,run.session_id])).rows.map(row=>row.id)
      if (!audience.includes(user)) return refuse()
    } else if (session.user_id !== user) return refuse()
  }
  async function guardMany(ids: readonly string[]) {
    const wanted = [...new Set(ids)].sort()
    if (grant) {
      for (const id of wanted) {
        await requirePrivateNote(db,space,user,id,grant);
        const explicit = !automatic && selectedNote === id;
        if (!await holdAgentNotePrivacy(db,space,id,explicit ? run.id : null)) return refuse();
      }
      return
    }
    const locked = await db.query(`SELECT o.id FROM space_objects o JOIN notes n ON n.object_id=o.id AND n.space_id=o.space_id
      WHERE o.id=ANY($1::varchar[]) AND o.space_id=$2 AND o.primary_project_id=$3 AND o.visibility='space_shared'
        AND o.deleted_at IS NULL AND n.status='active' AND ${publicToAgentsNoteSql('o.space_id','o.id')} ORDER BY o.id FOR SHARE OF o,n`,[wanted,space,project])
    if (locked.rows.length !== wanted.length) return refuse()
    for (const id of wanted) if (!await holdAgentNotePrivacy(db,space,id,null)) return refuse()
    const definition = contentResourceDefinition('space_object')!
    const access = {definition,alias:'o',userExpr:'$3',includeOversight:false}
    for (const userId of audience) {
      const readable = await db.query(`SELECT o.id FROM space_objects o
        WHERE o.space_id=$1 AND o.id=ANY($2::varchar[]) AND ${definition.activePredicate?.('o') ?? 'true'}
          AND ${contentAccessSql(access)} AND ${contentAccessLevelSql(access)}='full'`,[space,wanted,userId])
      if (readable.rows.length !== wanted.length) return refuse()
    }
  }
  const guard = (id: string) => guardMany([id])
  if (input.params?.noteId) await guard(input.params.noteId)
  async function candidates(ids: string[]) {
    const rows = await db.query<{id:string}>(`SELECT root.id FROM space_objects root WHERE root.space_id=$1 AND root.id=ANY($2::varchar[])
      AND root.object_type='note'
      AND ${automatic ? publicToAgentsNoteSql("root.space_id", "root.id") : noteAgentContentSql("root.space_id", "root.id")}
      AND primary_project_id IS NOT DISTINCT FROM $3::varchar AND deleted_at IS NULL
      AND (CASE WHEN $3::varchar IS NULL THEN owner_user_id=$4 AND visibility='private' ELSE visibility='space_shared' END)`,
      [space,ids,project,user])
    return new Set(rows.rows.map(row=>row.id))
  }
  return { roomId, audience, folderId:grant?.folder_id ?? null, guard, guardMany, candidates, verify: async (delivery: Delivery, reread: (reader: string)=>Promise<Delivery>) => {
    if (!delivery.delivered) return
    if (project) stripPersonalControls(delivery.result)
    for (const [source, pointers] of delivery.sources) {
      if (source !== space) return refuse()
      for (const pointer of pointers) {
        if (pointer.resource_type === 'space_object' || pointer.resource_type === 'note') await guard(pointer.id)
        else if (!['run','object_relation'].includes(pointer.resource_type)) return refuse()
      }
    }
    for (const reader of audience) if (reader !== user) {
      const other = await reread(reader)
      if (other.delivered) stripPersonalControls(other.result)
      if (!other.delivered || !isDeepStrictEqual(delivery.result,other.result)) return refuse()
    }
  }}
}

/** Only server-derived roots and the connections in force at model release.
 * A read from another Space cannot be laundered into a local Note. */
export async function conversationNoteInputs(db: Queryable, space: string, delivery: Delivery) {
  if (!delivery.delivered || !delivery.count) return {}
  if ([...delivery.sources.keys()].some(id => id !== space)) return {note_inputs: {foreign:true}}
  const ids = [...new Set((delivery.sources.get(space) ?? []).filter(p =>
    p.resource_type === 'space_object' || p.resource_type === 'note').map(p => p.id))]
  if (!ids.length) return {}
  const pins = await lineageConnectionIds(db, space, ids.map(id => ({resource_type:'space_object', id})))
  return {note_inputs: {ids, pins}}
}

/** Store the generation and exact sources judged at this release, without storing the passage. */
export async function scopedNoteProof(db: Queryable, run: Pick<AgentRunRecord,'space_id'|'project_id'>,
  scope: Awaited<ReturnType<typeof noteAudience>>, sources: SourceDependencyCollector) {
  const source = sources.get(run.space_id)
  if (!source) return null
  const authority: Record<string,unknown> = {}
  for (const user of [...scope.audience].sort()) {
    const pinned = await pinReaderAuthority(db,run.space_id,user,[],{projectId:run.project_id,roomId:scope.roomId})
    if (!pinned.space || (run.project_id && !pinned.projects[run.project_id]) || (scope.roomId && !pinned.rooms[scope.roomId])) return null
    authority[user] = serializeReaderAuthority(pinned)
  }
  const {serializeSourceDependencies} = await import('./personalSourceRelease.js')
  return { authority, sources:serializeSourceDependencies(source) }
}
