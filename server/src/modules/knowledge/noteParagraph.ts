import { scopedToolRelease } from '../agents/scopedNoteContext.js'
import type { ServerConfig } from '../../config.js'
import { noteInputRuns } from '../agents/personalModelSources.js'
import { isDeepStrictEqual } from 'node:util'
import type { Queryable } from '../routeUtils/common.js'
import { hidden, OperationError } from '../systemActions/operations/errors.js'
import { inheritNoteSourceLineage } from './noteSourceLineage.js'
import { withNoteWrites } from './noteWriter.js'

type Paragraph = { block_id?: string; before?: string; after?: string; position?: 'before' | 'after'; cite_note_id?: string }
type Block = { type: string; attrs?: { blockId?: string }; content?: { type: string; text?: string; marks?: unknown[] }[] }
type Doc = { type: string; content: Block[] }
function conflict(): never { throw new OperationError('operation_conflict', 409) }
function unique(doc: Doc, id: string) {
  const blocks = doc?.content?.filter(b => b.attrs?.blockId === id)
  if (blocks?.length !== 1) return conflict()
  return blocks[0]!
}
export async function requireNoteRead(db: Queryable, space: string, user: string, run: string, note: string, version?: number) {
  const read = await db.query(`SELECT 1 FROM run_events e WHERE e.space_id=$1 AND e.run_id=$2
    AND e.event_type='action_completed' AND e.status='succeeded'
    AND e.metadata_json->>'action_id' IN ('conversation.notes.read','personal.account.read')
    AND e.metadata_json->>'instructed_by_user_id'=$3
    AND e.metadata_json->'automatic_note_recall' IS DISTINCT FROM 'true'::jsonb
    AND e.metadata_json#>>'{account_read,space_id}'=$1
    AND e.metadata_json#>>'{account_read,params,noteId}'=$4
    AND e.metadata_json#>>'{account_read,read}'='notes.get'
    AND e.metadata_json#>>'{model_delivery,delivered}'='true'
    AND e.metadata_json#>>'{model_delivery,count}'='1'
    AND ($5::text IS NULL OR e.metadata_json->>'note_read_version'=$5::text)
    LIMIT 1`,[space,run,user,note,version ?? null])
  if (!read.rows.length) throw hidden()
}
function plain(b: Block) {
  if (b.type !== 'paragraph') return null
  const [node,...links] = b.content ?? []
  if (!node) return ''
  if (node.type !== 'text' || node.marks?.length || links.some(link =>
    link.type !== 'text' || link.text !== ' ↗' || link.marks?.length !== 1 ||
    (link.marks[0] as {type?:string})?.type !== 'link')) return null
  return node.text
}

/** Lock in the canonical order. A concurrent version is harmless only when
 * this exact stable block is unchanged, or already has the requested text. */
export async function writeParagraph(db: Queryable, space: string, note: string, run: string,
  version: number, change: Paragraph) {
  const row = (await db.query<{base: Doc; current: Doc; version: number; plain_text:string|null}>(`
    SELECT rev.content_json AS base,n.content_json AS current,n.version,n.plain_text
    FROM space_objects o JOIN notes n ON n.object_id=o.id AND n.space_id=o.space_id
    JOIN note_revisions rev ON rev.note_id=n.object_id AND rev.space_id=n.space_id
    WHERE o.space_id=$1 AND o.id=$2 AND rev.version=$3 AND n.status='active' FOR UPDATE OF o,n`,
    [space,note,version])).rows[0]
  const insert = !!change.position
  const text = change.after ?? change.before
  if (!row || !text?.trim() || /[\r\n]/.test(text) || (insert && !change.after)) return conflict()
  // Legacy empty Notes can have no paragraph to anchor. Initialize only
  // the exact empty version, never a plain-text or unsupported document.
  if (!change.block_id) {
    if (row.version !== version || insert || change.before || row.plain_text ||
        !isDeepStrictEqual(row.base,row.current) || ![{}, {type:'doc'}, {type:'doc',content:[]}]
          .some(empty=>isDeepStrictEqual(row.current,empty))) return conflict()
    const blank: Block = {type:'paragraph'}
    row.base = row.current = {type:'doc',content:[blank]}
  }
  const old = change.block_id ? unique(row.base,change.block_id) : row.base.content[0]!
  const block = change.block_id ? unique(row.current,change.block_id) : row.current.content[0]!
  if (insert ? old.type !== 'paragraph' || (change.before !== undefined && plain(old) !== change.before)
    : change.before === undefined || plain(old) !== change.before) return conflict()
  const href = change.cite_note_id && `/spaces/${encodeURIComponent(space)}/knowledge/notes/${encodeURIComponent(change.cite_note_id)}`
  const content: NonNullable<Block['content']> = [{type:'text',text}]
  if (!insert) content.push(...(old.content?.slice(1) ?? []))
  const linked = (b: Block) => b.content?.some(node => node.marks?.some(mark =>
    (mark as {attrs?:{href?:string}})?.attrs?.href === href))
  if (href && !linked({type:'paragraph',content})) {
    content.push({type:'text', text:' ↗', marks:[{type:'link',attrs:{href}}]})
  }
  const blocks = [...row.current.content]
  const index = blocks.indexOf(block) + (change.position === 'after' ? 1 : 0)
  const unchanged = { id: note, space_id: space, version: row.version }
  if (insert) {
    if (!isDeepStrictEqual(old,block)) return conflict()
    const neighbor = change.position === 'after' ? 1 : -1
    const adjacent = blocks[blocks.indexOf(block) + neighbor]
    if (adjacent?.type === 'paragraph' && isDeepStrictEqual(adjacent.content,content)) return unchanged
    const baseNeighbor = row.base.content[row.base.content.indexOf(old) + neighbor]
    if (!isDeepStrictEqual(baseNeighbor,adjacent)) return conflict()
  } else if (isDeepStrictEqual(block,{...old,content})) return unchanged
  if (!isDeepStrictEqual(old,block) || blocks.some(b =>
    (insert || b !== block) && (plain(b) === text || (href && linked(b))))) return conflict()
  blocks.splice(index,insert ? 0 : 1,insert ? {type:'paragraph',content} : {...block,content})
  const doc = {...row.current,content:blocks}
  const markdown = content.map(node=>node.text).join('')
  const result = await withNoteWrites(db, scope => scope.write({
    spaceId: space, noteId: note, expectVersion: row.version, source: 'ai_adhoc', runId: run,
    ...(change.cite_note_id && { refs: [change.cite_note_id] }),
    content: { kind: 'doc', doc }, diff: { block_id:change.block_id, base_version:version, ops:[
      insert ? {op:'insert',index,markdown} : {op:'replace',index,count:1,markdown},
    ] },
  }))
  if (result.outcome !== 'written') return conflict()
  return { id: note, space_id: space, version: result.note.version }
}

/** Runs can use any of the Notes they saw, including search results. Check
 * the actual destination audience and carry the frozen and live lineage in
 * the same transaction as the revision. Refusal rolls the whole edit back. */
export async function inheritConversationNotes(db: Queryable, spaceId: string, userId: string, run: string, noteId: string, config?: ServerConfig) {
  const record = (await db.query<{id:string;space_id:string;session_id:string|null;model_override_json:unknown}>(
    'SELECT id,space_id,session_id,model_override_json FROM runs WHERE space_id=$1 AND id=$2',[spaceId,run])).rows[0]
  if (!record) throw hidden()
  const {runs,scoped} = await noteInputRuns(db,record)
  if (!scoped) throw hidden()
  const release = scoped.receipts.length ? await scopedToolRelease(db,record,[run],config) : new Map()
  if (!release) throw hidden()
  const { rows } = await db.query<{inputs: {foreign?: boolean;ids?:string[];pins?:string[]}}>(`
    SELECT metadata_json->'note_inputs' AS inputs FROM run_events
    WHERE space_id=$1 AND run_id=ANY($2::varchar[]) AND event_type='action_completed' AND status='succeeded'
      AND metadata_json->>'action_id'='personal.account.read'
      AND metadata_json ? 'note_inputs'`,[spaceId,runs])
  if (!rows.length && !scoped.receipts.length) return
  const ids = new Set<string>(), pins = new Set<string>()
  for (const {sources} of release.values()) for (const pin of Object.keys(sources.connections)) pins.add(pin)
  for (const {inputs} of [...rows,...scoped.receipts]) {
    if (!inputs?.ids || !inputs.pins || inputs.foreign) throw hidden()
    for (const id of inputs.ids) ids.add(id)
    for (const pin of inputs.pins) pins.add(pin)
  }
  const {assertResearchNoteSourceAudience} = await import('../projectResearch/providerSourceAccess.js')
  await assertResearchNoteSourceAudience(db,{spaceId,userId},noteId,[],[...ids],[...pins])
  await inheritNoteSourceLineage(db,{spaceId,noteId,fromNoteIds:[...ids],pinConnectionIds:[...pins],includeTarget:true})
}
