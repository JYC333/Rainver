import { indexNoteReferences, resolveNoteReferences, type NoteIndex } from './scopedNoteIndex.js'
import { createHash } from 'node:crypto'
import type { ServerConfig } from '../../config.js'
import { mergeReaderAuthority, parseReaderAuthority, pinReaderAuthority, readerAuthorityHeld, serializeReaderAuthority, type ReaderAuthority } from '../access/readerAuthority.js'
import { PgHostThreadRepository } from '../hosts/threadRepository.js'
import { withProviderRouteHold } from '../providers/routeHold.js'
import { conversationAgentParticipatesSql, roomAgentUseSql } from "../access/roomExecutionAccess.js";
import { HttpError, type Queryable } from '../routeUtils/common.js'
import { runToolRequest } from '../runs/runToolRequest.js'
import type { AgentRunRecord } from '../runs/repository.js'
import { OperationError } from '../systemActions/operations/errors.js'
import { lockNoteAudienceRows, noteAudience, noteSelector } from './conversationNotes.js'
import { liveNoteGrant } from './noteGrant.js'
import type { launchDestinationFor, SourceDependencies } from './personalSourceRelease.js'

type Run = Pick<AgentRunRecord,'id'|'space_id'|'session_id'>
type Recipient = Pick<AgentRunRecord,'id'|'space_id'|'session_id'|'project_id'|'agent_id'|'instructed_by_user_id'>
type Dependency = { sources: SourceDependencies; authority: Map<string,ReaderAuthority>; privateReaders: Set<string> }
type Release = Map<string, Dependency>
export type ScopedReleaseSink = (release: Release) => void
type Launch = Parameters<typeof launchDestinationFor>[2]

export const SCOPED_NOTE_WITHHELD = '[Earlier material withheld because its Note access could not be verified.]'

function parseDependency(value: unknown, parseSources: (raw:unknown)=>SourceDependencies|null): Dependency | null {
  if (!value || typeof value !== 'object') return null
  const {sources,authority,privateReaders} = value as {
    sources?:unknown; authority?: Record<string,unknown>; privateReaders?: unknown;
  }
  const parsed = parseSources(sources)
  if (!parsed || !authority || !Array.isArray(privateReaders) || !privateReaders.every(id=>typeof id==='string')) return null
  const readers = new Map<string,ReaderAuthority>()
  for (const [user,raw] of Object.entries(authority)) {
    const pin = parseReaderAuthority(raw)
    if (!pin) return null
    readers.set(user,pin)
  }
  return {sources:parsed,authority:readers,privateReaders:new Set(privateReaders)}
}

function mergeAuthority(left: Map<string,ReaderAuthority>, right: Map<string,ReaderAuthority>) {
  const merged = new Map(left)
  for (const [user,pin] of right) {
    const prior = merged.get(user)
    const held = prior ? mergeReaderAuthority(prior,pin) : pin
    if (!held) return null
    merged.set(user,held)
  }
  return merged
}

/** Keep attribution after retirement. Each run carries the exact read receipts
 * that reached it, so a child can return to its parent without making a cycle. */
export async function recordScopedNotes(db: Queryable, session: string, space: string, run: string) {
  await db.query(`UPDATE sessions SET metadata_json=jsonb_set(COALESCE(metadata_json,'{}'),
    '{scoped_note_runs}',COALESCE(metadata_json->'scoped_note_runs','{}') || jsonb_build_object($3::text,true))
    WHERE id=$1 AND space_id=$2 AND metadata_json->'scoped_note_runs'->$3::text IS DISTINCT FROM 'true'::jsonb`, [session,space,run])
}

/** A release that records provenance takes the write lock before any audience
 * check can share-lock the Session. Keep the lock through recheck and receipt. */
export async function lockScopedNoteSession(db: Queryable, run: Run, nowait = false) {
  if (!run.session_id) return
  await db.query(`SELECT id FROM sessions WHERE id=$1 AND space_id=$2 FOR UPDATE${nowait ? ' NOWAIT' : ''}`,
    [run.session_id,run.space_id])
}

export async function recordScopedRelease(db: Queryable, run: Run, ...releases: Release[]) {
  if (!run.session_id || !releases.some(release => release.size)) return
  const {mergeSourceDependencies,parseSourceDependencies,serializeSourceDependencies} = await import('./personalSourceRelease.js')
  const row = (await db.query<{idx:NoteIndex|null; held:unknown; marked:boolean}>(`
    SELECT metadata_json->'scoped_note_index' AS idx,
      COALESCE(metadata_json->'scoped_note_dependencies'->$3::text,'[]') AS held,
      metadata_json->'scoped_note_runs'->$3::text='true' AS marked
    FROM sessions WHERE id=$1 AND space_id=$2 FOR UPDATE`,[run.session_id,run.space_id,run.id])).rows[0]
  if (!row) throw new Error('Missing scoped Note Session')
  const index = row.idx ?? {entries:[], proofs:[]}
  const held = resolveNoteReferences(index,[row.held])
  if (!held) throw new Error('Invalid scoped Note references')
  const record = new Map(held.map(({receipt,proof})=>[receipt,proof]))
  if (record.size !== held.length) throw new Error('Ambiguous scoped Note receipt')
  // Fold in delivery order, including an earlier failed merge (stored null).
  for (const release of releases) for (const [id,entry] of release) {
    const value = record.get(id)
    const prior = parseDependency(value,parseSourceDependencies)
    const sources = prior ? mergeSourceDependencies(prior.sources,entry.sources) : entry.sources
    const authority = prior ? mergeAuthority(prior.authority,entry.authority) : entry.authority
    record.set(id, sources && authority && (value === undefined || prior) ? {
      sources:serializeSourceDependencies(sources),
      authority:Object.fromEntries([...authority].map(([user,pin])=>[user,serializeReaderAuthority(pin)])),
      privateReaders:[...new Set([...prior?.privateReaders ?? [],...entry.privateReaders])],
    } : null)
  }
  const ranges = indexNoteReferences(index,record)
  if (row.marked && JSON.stringify(ranges) === JSON.stringify(row.held)) return
  await db.query(`UPDATE sessions SET metadata_json=COALESCE(metadata_json,'{}') || jsonb_build_object(
    'scoped_note_runs',COALESCE(metadata_json->'scoped_note_runs','{}') || jsonb_build_object($3::text,true),
    'scoped_note_index',$4::jsonb,
    'scoped_note_dependencies',COALESCE(metadata_json->'scoped_note_dependencies','{}')
      || jsonb_build_object($3::text,$5::jsonb))
    WHERE id=$1 AND space_id=$2`,[run.session_id,run.space_id,run.id,JSON.stringify(index),JSON.stringify(ranges)])
}

export async function scopedVendorRuns(db: Queryable, space: string, thread: string, vendor: string) {
  // Expand the Session markers once per distinct Session. Extracting fields
  // from the toasted JSON once per historical Run dominated long resumes.
  return (await db.query<{id:string}>(`WITH candidates AS MATERIALIZED (
    SELECT r.id,r.session_id,r.started_at FROM runs r
    JOIN host_threads h ON h.id=r.host_task_thread_id AND h.space_id=r.space_id
    WHERE r.space_id=$1 AND h.id=$2 AND (
      r.model_override_json #>> '{host_thread,runtime_session_id}'=$3
      OR r.output_json #>> '{result,external_session_id}'=$3
      OR (h.vendor_session_id=$3 AND EXISTS (SELECT 1 FROM run_attempts a
        WHERE a.space_id=$1 AND a.run_id=r.id AND a.launch_id=h.vendor_session_launch_id)))
    ), markers AS MATERIALIZED (
      SELECT s.id,m.scoped_note_runs AS marked,m.scoped_note_context AS legacy,
        CASE WHEN m.scoped_note_runs IS NOT NULL AND EXISTS (
          SELECT 1 FROM candidates c JOIN run_events e ON e.run_id=c.id AND e.space_id=$1
          WHERE c.session_id=s.id AND e.metadata_json->>'action_id'='personal.account.read'
            AND e.metadata_json->'automatic_note_recall'='true'::jsonb)
          THEN ARRAY(SELECT jsonb_object_keys(s.metadata_json->'scoped_note_dependencies')) END AS copied
      FROM sessions s CROSS JOIN LATERAL jsonb_to_record(s.metadata_json)
        AS m(scoped_note_runs jsonb,scoped_note_context jsonb)
      WHERE s.space_id=$1 AND s.id IN (SELECT session_id FROM candidates)
    )
    SELECT r.id FROM candidates r JOIN markers s ON s.id=r.session_id
    WHERE ((s.marked ? r.id AND (
        s.copied IS NULL OR r.id=ANY(s.copied) OR NOT EXISTS (SELECT 1 FROM run_events old
          WHERE old.space_id=$1 AND old.run_id=r.id AND old.metadata_json->>'action_id'='personal.account.read'
            AND old.metadata_json->'automatic_note_recall'='true'::jsonb)
        OR EXISTS (SELECT 1 FROM run_events e WHERE e.space_id=$1 AND e.run_id=r.id
          AND e.metadata_json->>'action_id'='conversation.notes.read'))) OR
      CASE WHEN s.legacy='true' THEN EXISTS (SELECT 1 FROM run_events e
       WHERE e.space_id=$1 AND e.run_id=r.id AND e.metadata_json->>'action_id'='conversation.notes.read'
         AND e.event_type='action_completed' AND e.status='succeeded') ELSE false END)
    ORDER BY r.started_at DESC NULLS LAST,r.id`,[space,thread,vendor])).rows.map(row=>row.id)
}

export async function holdsScopedNotes(db: Queryable, space: string, thread: string, vendor: string) {
  return (await scopedVendorRuns(db,space,thread,vendor)).length > 0
}

export async function scopedRunHasNotes(db: Queryable, space: string, run: string) {
  return !!(await db.query(`SELECT 1 FROM runs r JOIN sessions s ON s.id=r.session_id AND s.space_id=r.space_id
    WHERE r.space_id=$1 AND r.id=$2 AND (s.metadata_json->'scoped_note_runs' ? r.id
      OR s.metadata_json->'scoped_note_context'='true')`,[space,run])).rows.length
}

type Input = {ids?: string[]; pins?: string[]; foreign?: boolean}
type Proof = {authority?: Record<string, unknown>; sources?: unknown}
type Receipt = {
  receipt: string; inputs: Input | null; proof: Proof | null;
  id: string; space_id: string; project_id: string | null; session_id: string | null; instructed_by_user_id: string | null;
}

/** Resolve exact inputs, including copies. A legacy marker without enough
 * evidence never promotes a reply into a clean one. */
export async function scopedNoteInputs(db: Queryable, run: Run, producers: readonly string[]) {
  const {rows} = await db.query<{idx:NoteIndex|null; producers:Array<{id:string;marked:boolean;refs:unknown}>}>(`
    SELECT m.scoped_note_index AS idx, (
      SELECT jsonb_agg(jsonb_build_object('id',r.id,'refs',COALESCE(m.scoped_note_dependencies->r.id,'[]'),
        'marked', (m.scoped_note_runs ? r.id AND (
          m.scoped_note_dependencies ? r.id OR
          NOT EXISTS (SELECT 1 FROM run_events e WHERE e.space_id=$1 AND e.run_id=r.id
            AND e.metadata_json->>'action_id'='personal.account.read' AND e.metadata_json->'automatic_note_recall'='true') OR
          EXISTS (SELECT 1 FROM run_events e WHERE e.space_id=$1 AND e.run_id=r.id
            AND e.metadata_json->>'action_id'='conversation.notes.read')))
          OR m.scoped_note_context='true'))
      FROM runs r WHERE r.space_id=$1 AND r.id=ANY($2::varchar[])
        AND r.session_id IS NOT DISTINCT FROM $3::varchar
    ) AS producers
    FROM (SELECT 1) singleton LEFT JOIN sessions s ON s.id=$3 AND s.space_id=$1
    LEFT JOIN LATERAL jsonb_to_record(s.metadata_json) AS m(scoped_note_runs jsonb,
      scoped_note_context jsonb,scoped_note_dependencies jsonb,scoped_note_index jsonb) ON true`,
    [run.space_id,producers,run.session_id])
  const session = rows[0]
  if (!session || (session.producers?.length ?? 0) !== new Set(producers).size) return null
  const marked = new Set<string>(), direct = new Set<string>()
  const references: unknown[] = []
  for (const {id,marked:hasNotes,refs} of session.producers ?? []) {
    if (!Array.isArray(refs) || (!hasNotes && refs.length)) return null
    if (!hasNotes) continue
    marked.add(id)
    if (!refs.length) direct.add(id)
    else references.push(refs)
  }
  const resolved = resolveNoteReferences(session.idx,references)
  if (!resolved) return null
  const {mergeSourceDependencies,parseSourceDependencies} = await import('./personalSourceRelease.js')
  const copied = new Map<string,Dependency>()
  for (const row of resolved) {
    const found = parseDependency(row.proof,parseSourceDependencies), prior = copied.get(row.receipt)
    if (!found) return null
    const sources = prior ? mergeSourceDependencies(prior.sources,found.sources) : found.sources
    const authority = prior ? mergeAuthority(prior.authority,found.authority) : found.authority
    if (!sources || !authority) return null
    copied.set(row.receipt,{sources,authority,privateReaders:new Set([...prior?.privateReaders ?? [],...found.privateReaders])})
  }
  if (!marked.size) return { receipts: [] as Receipt[], copied }
  const receipts = (await db.query<Receipt>(`SELECT e.id AS receipt,r.id,r.space_id,r.session_id,r.project_id,r.instructed_by_user_id,
      e.metadata_json->'note_inputs' AS inputs,e.metadata_json->'scoped_note_proof' AS proof
    FROM run_events e JOIN runs r ON r.id=e.run_id AND r.space_id=e.space_id
    WHERE e.space_id=$1 AND r.session_id=$4 AND e.event_type='action_completed' AND e.status='succeeded'
      AND e.metadata_json->>'action_id'='conversation.notes.read'
      AND e.metadata_json #>> '{model_delivery,delivered}'='true'
      AND COALESCE((e.metadata_json #>> '{model_delivery,count}')::int,0)>0
      AND (e.run_id=ANY($2::varchar[]) OR e.id=ANY($3::varchar[])) ORDER BY e.id`,
    [run.space_id,[...marked],[...copied.keys()],run.session_id])).rows
  const verified = new Set(receipts.map(row=>row.receipt))
  for (const row of receipts) direct.delete(row.id)
  if (direct.size || [...copied.keys()].some(id=>!verified.has(id))) return null
  return { receipts, copied }
}

/** One request's verdicts, reused by every producer it judges in the same
 * transaction: the recipient's gate (route, Source egress, current audience
 * and reader pins, Room execution) and each receipt with the copy it carries.
 * Its rows stay locked by that transaction, so a revocation committed later
 * waits for it; a new request judges again from scratch. */
export type ScopedReleaseMemo = {
  gate?: Promise<RecipientGate | null>;
  receipts: Map<string, Promise<Dependency | null>>;
}

export function scopedReleaseMemo(): ScopedReleaseMemo {
  return { receipts: new Map() }
}

type RecipientGate = {
  to: Recipient; user: string; space: string;
  actual: NonNullable<Awaited<ReturnType<ReturnType<typeof launchDestinationFor>>>>;
  audience: Awaited<ReturnType<typeof noteAudience>>;
  current: Map<string,ReaderAuthority>
  checkedReaders: Set<string>
  checkedNotes: Set<string>
  checkedGrants: Set<string>
  checkedSources: Map<string,SourceDependencies>;
}

function refusedAccess(error: unknown) {
  return (error instanceof HttpError || error instanceof OperationError) && [403,404].includes(error.statusCode)
}

async function recipientGate(db: Queryable, run: Run, options: Parameters<typeof scopedNoteRelease>[3] = {}): Promise<RecipientGate | null> {
  const to = (await db.query<Recipient>(`SELECT id,space_id,session_id,project_id,agent_id,instructed_by_user_id FROM runs
    WHERE id=$1 AND space_id=$2 AND session_id=$3 AND EXISTS (
      SELECT 1 FROM agents a WHERE a.space_id=runs.space_id AND a.id=runs.agent_id AND a.status='active'
    )`,[run.id,run.space_id,run.session_id])).rows[0]
  if (!to?.instructed_by_user_id) return null
  const user = to.instructed_by_user_id, space = to.space_id
  const {launchDestinationFor,recordedLaunchRun,runDestinationFor} = await import('./personalSourceRelease.js')
  const recorded = await recordedLaunchRun(db,space,to.id,{lock:options.lock})
  if (!recorded || (options.launch && recorded.model_provider_id !== options.launch.providerId)) return null
  const destination = options.destination ?? (options.launch
    ? launchDestinationFor(db,recorded,options.launch,{lock:options.lock,guardCommit:options.lock})
    : runDestinationFor(db,recorded,{lock:options.lock}))
  const {sourceVerdict} = await import('./sourceSpaceEgress.js')
  if ((await sourceVerdict(db,user,space,space,options.lock ?? true)).verdict) return null
  const actual = await destination(space)
  if (!actual) return null
  try {
    const selector = options.writeNoteId
      ? noteSelector(to,{read:'notes.get',note_id:options.writeNoteId})
      : noteSelector(to,{read:'notes.list'})
    const audience = await noteAudience(db,to,user,selector,true)
    const current = new Map<string,ReaderAuthority>()
    for (const reader of [...audience.audience].sort()) {
      const pin = await pinReaderAuthority(db,space,reader,[],{projectId:to.project_id,roomId:audience.roomId})
      if (!pin.space || (to.project_id && !pin.projects[to.project_id]) || (audience.roomId && !pin.rooms[audience.roomId])) return null
      current.set(reader,pin)
    }
    // The current Room/Project and reader rows are pinned above. This
    // checks execution authority as an additional gate to Note and Source access.
    if (audience.roomId && !(await db.query(`SELECT 1 FROM agents a
      WHERE a.space_id=$1 AND a.id=$2 AND ${roomAgentUseSql('a','$3','$4')}
        AND ${conversationAgentParticipatesSql('a.space_id','$5','a.id')}`,
      [space,to.agent_id,user,audience.roomId,to.session_id])).rows.length) return null
    return {to,user,space,actual,audience,current,checkedReaders:new Set(),checkedNotes:new Set(),
      checkedGrants:new Set(),checkedSources:new Map()}
  } catch (error) {
    if (refusedAccess(error)) return null
    throw error
  }
}

function copyKey(copy: Dependency | undefined, serialize: (sources: SourceDependencies)=>unknown) {
  return copy ? JSON.stringify([serialize(copy.sources),
    [...copy.authority].sort(([a],[b])=>a.localeCompare(b)).map(([user,pin])=>[user,serializeReaderAuthority(pin)]),
    [...copy.privateReaders].sort()]) : ''
}

async function receiptRelease(db: Queryable, gate: RecipientGate, entry: Receipt, copy: Dependency | undefined,
  policy: typeof import('./personalSourceRelease.js'), options: Parameters<typeof scopedNoteRelease>[3] = {}): Promise<Dependency | null> {
  const {to,user,space,actual,audience,current} = gate
  const {parseSourceDependencies,sourceDependenciesHeld,serializeSourceDependencies} = policy
  try {
    const {proof} = entry
    if (!proof?.authority || !entry.instructed_by_user_id
      || entry.project_id !== to.project_id) return null
    async function checkGrant(owner: string, id: string) {
      const key = JSON.stringify([owner,id])
      if (gate.checkedGrants.has(key)) return
      await liveNoteGrant(db,space,owner,id,false,true)
      gate.checkedGrants.add(key)
    }
    if (!entry.project_id) await checkGrant(entry.instructed_by_user_id,entry.id)
    const origin = new Map<string,ReaderAuthority>()
    for (const [reader,pin] of Object.entries(proof.authority)) {
      const authority = parseReaderAuthority(pin)
      if (!authority) return null
      origin.set(reader,authority)
    }
    if (!origin.has(entry.instructed_by_user_id)) return null
    const previous = copy ? mergeAuthority(origin,copy.authority) : origin
    if (!previous) return null
    for (const [reader,pin] of previous) {
      const key = JSON.stringify([reader,serializeReaderAuthority(pin)])
      if (gate.checkedReaders.has(key)) continue
      if (!await readerAuthorityHeld(db,space,reader,pin,options.lock ?? true)) return null
      gate.checkedReaders.add(key)
    }
    const authority = mergeAuthority(previous,current)
    if (!authority) return null
    const privateReaders = new Set(copy?.privateReaders)
    if (!entry.project_id) {
      for (const id of privateReaders) await checkGrant(user,id)
      privateReaders.add(to.id)
    }
    const sources = copy?.sources ?? parseSourceDependencies(proof.sources)
    if (!sources) return null
    // A gate belongs to one recipient, audience, route and judgement. The
    // full dependency includes grant generations and the original revisions.
    const key = JSON.stringify(serializeSourceDependencies(sources))
    const prior = gate.checkedSources.get(key)
    if (prior) return {sources:prior,authority,privateReaders}
    let combined = sources
    for (const viewerUserId of audience.audience) {
      const held = await sourceDependenciesHeld(db,space,combined,{
        viewerUserId,agentId:to.agent_id,config:options.config,destination:async()=>actual,
      },{lock:options.lock})
      if (!held) return null
      combined = held
    }
    gate.checkedSources.set(key,combined)
    return {sources:combined,authority,privateReaders}
  } catch (error) {
    if (refusedAccess(error)) return null
    throw error
  }
}

export async function scopedNoteRelease(db: Queryable, run: Run, producers: readonly string[], options: {
  config?: ServerConfig; launch?: Launch; lock?: boolean;
  /** Only for rechecking an explicit edit of this Note within the live Run. */
  writeNoteId?: string;
  destination?: ReturnType<typeof launchDestinationFor>;
  /** Same-request reuse; only for one recipient, one transaction and the same options. */
  memo?: ScopedReleaseMemo;
} = {}): Promise<Release | null> {
  if (!producers.length) return new Map()
  const input = await scopedNoteInputs(db,run,producers)
  if (!input) return null
  if (!input.receipts.length) return new Map()
  const policy = await import('./personalSourceRelease.js')
  return withProviderRouteHold(db,async()=>{
    const memo = options.memo
    const gate = await (memo ? (memo.gate ??= recipientGate(db,run,options)) : recipientGate(db,run,options))
    if (!gate) return null
    // Lock the union in ID order, once, but keep the original attribution
    // and pins of every receipt. A denied batch releases nothing.
    const missing = new Set<string>()
    for (const {inputs} of input.receipts) {
      if (!Array.isArray(inputs?.ids) || !inputs.ids.length || inputs.foreign) return null
      for (const id of inputs.ids) {
        if (typeof id !== 'string' || !id) return null
        if (!gate.checkedNotes.has(id)) missing.add(id)
      }
    }
    if (missing.size) {
      try {
        await gate.audience.guardMany([...missing])
      } catch (error) {
        if (refusedAccess(error)) return null
        throw error
      }
      for (const id of missing) gate.checkedNotes.add(id)
    }
    const released: Release = new Map()
    for (const entry of input.receipts) {
      const copy = input.copied.get(entry.receipt)
      const key = memo ? `${entry.receipt}\0${copyKey(copy,policy.serializeSourceDependencies)}` : entry.receipt
      let pending = memo?.receipts.get(key)
      if (!pending) {
        pending = receiptRelease(db,gate,entry,copy,policy,options)
        memo?.receipts.set(key,pending)
      }
      const dependency = await pending
      if (!dependency) return null
      released.set(entry.receipt,dependency)
    }
    return released
  })
}

/** Re-entry and queued turns use the actual Host thread. Launch bind repeats
 * the decision with its actual lease before any context is sent. */
export async function refreshScopedResume(db: Queryable, run: Run & Pick<AgentRunRecord,'runtime_key'>, thread: string, vendor: string, config: ServerConfig) {
  const producers = await scopedVendorRuns(db,run.space_id,thread,vendor)
  if (!producers.length) return false
  await lockNoteAudienceRows(db,run)
  // A stale queued resume may retire the thread. Take its write lock before
  // the Session recheck, matching the order in dispatch and launch bind.
  await db.query('SELECT id FROM host_threads WHERE id=$1 AND space_id=$2 FOR NO KEY UPDATE',[thread,run.space_id])
  return refreshLockedScopedResume(db,run,thread,vendor,config)
}

/** Caller holds the audience and thread locks. A Room claim also holds
 * the Session and queued Run, so it needs no unlocked preliminary scan. */
export async function refreshLockedScopedResume(db: Queryable, run: Run & Pick<AgentRunRecord,'runtime_key'>, thread: string, vendor: string, config?: ServerConfig) {
  const producers = await scopedVendorRuns(db,run.space_id,thread,vendor)
  if (!producers.length) return false
  // A newly queued Run has not been routed yet. Use the route of the actual
  // vendor context for its early check. The launch binds and checks its own.
  const {recordedLaunchRun,runDestinationFor} = await import('./personalSourceRelease.js')
  const previous = run.runtime_key ? null : await recordedLaunchRun(db,run.space_id,producers[0]!,{lock:true})
  const destination = previous ? runDestinationFor(db,previous,{lock:true}) : undefined
  if (await scopedNoteRelease(db,run,producers,{config,destination})) return false
  const changed = await db.query(`UPDATE runs SET model_override_json=jsonb_set(model_override_json,
    '{host_thread}', ((model_override_json->'host_thread') - 'runtime_session_launch'::text)
      || '{"runtime_session_id":null,"fresh":true}'::jsonb)
    WHERE space_id=$1 AND id=$2 AND host_task_thread_id=$3 AND status='queued'
      AND model_override_json #>> '{host_thread,runtime_session_id}'=$4 RETURNING id`,[run.space_id,run.id,thread,vendor])
  if (!changed.rows.length) return false
  await new PgHostThreadRepository(db).excludeVendorSession(thread,vendor)
  return true
}

/** A staged prompt carries only a reference. Other readers of the saved
 * prompt or the internal conversation message never receive its source text. */
const fragment = /\[rainver-note-context:([a-f0-9]{64})\]/g

export async function stageScopedPrompt(db: Queryable, space: string, producer: string, text: string) {
  if (!text || !await scopedRunHasNotes(db,space,producer)) return text
  const key = createHash('sha256').update(producer).update('\0').update(text).digest('hex')
  await db.query(`UPDATE sessions s SET metadata_json=jsonb_set(COALESCE(s.metadata_json,'{}'),'{scoped_note_fragments}',
    COALESCE(s.metadata_json->'scoped_note_fragments','{}') || jsonb_build_object($3::text,
      jsonb_build_object('producer',$2::text,'text',$4::text)))
    FROM runs r WHERE r.space_id=$1 AND r.id=$2 AND s.id=r.session_id AND s.space_id=r.space_id`,
    [space,producer,key,text])
  return `[rainver-note-context:${key}]`
}

export function hasScopedPrompt(text: string) {
  return text.includes('[rainver-note-context:')
}

export async function releaseScopedPrompt(db: Queryable, run: Run, text: string, options: Parameters<typeof scopedNoteRelease>[3],
  judged = new Map<string, Release | null>(), visited = new Set<string>()): Promise<string> {
  const ids = new Set([...text.matchAll(fragment)].map(match=>match[1]!))
  if (!ids.size) return text
  if (!visited.size) {
    await lockNoteAudienceRows(db,run)
    await lockScopedNoteSession(db,run)
  }
  const {rows} = await db.query<{id:string;producer:string;text:string}>(`SELECT parts.key AS id,
      parts.value->>'producer' AS producer, parts.value->>'text' AS text
    FROM sessions s CROSS JOIN LATERAL jsonb_each(s.metadata_json->'scoped_note_fragments') parts
    WHERE s.id=$1 AND s.space_id=$2 AND parts.key=ANY($3::text[])`,[run.session_id,run.space_id,[...ids]])
  const released = new Map<string,string>()
  for (const row of rows) {
    if (visited.has(row.id)) continue
    if (!judged.has(row.producer)) {
      const release = await scopedNoteRelease(db,run,[row.producer],options)
      judged.set(row.producer,release)
      if (release && row.producer !== run.id) await recordScopedRelease(db,run,release)
    }
    const proof = judged.get(row.producer)
    if (!proof) continue
    released.set(row.id,await releaseScopedPrompt(db,run,row.text,options,judged,new Set([...visited,row.id])))
  }
  return text.replace(fragment,(_match,id:string)=>released.get(id) ?? SCOPED_NOTE_WITHHELD)
}

/**
 * The most tokens the launch can add to `text` by expanding its staged references, before any of them may be released.
 * Only stored lengths leave the database: `estimateModelTokens` charges at most one token a character, and a withheld
 * reference becomes a notice shorter than the reference itself.
 */
export async function stagedPromptReserve(db: Queryable, run: Pick<Run,'space_id'|'session_id'>, text: string): Promise<number> {
  const markers = (value: string) => [...value.matchAll(fragment)].map(match=>match[1]!)
  const parts = new Map<string,{size:number; nested:string[]}>()
  for (let wanted = [...new Set(markers(text))]; wanted.length;) {
    const {rows} = await db.query<{id:string;size:number;nested:string[]}>(`SELECT parts.key AS id,
        length(parts.value->>'text')::int AS size,
        ARRAY(SELECT found[1] FROM regexp_matches(parts.value->>'text','\\[rainver-note-context:([a-f0-9]{64})\\]','g') found) AS nested
      FROM sessions s CROSS JOIN LATERAL jsonb_each(s.metadata_json->'scoped_note_fragments') parts
      WHERE s.id=$1 AND s.space_id=$2 AND parts.key=ANY($3::text[])`,[run.session_id,run.space_id,wanted])
    for (const id of wanted) parts.set(id,{size:0,nested:[]})
    for (const row of rows) parts.set(row.id,row)
    wanted = [...new Set(rows.flatMap(row=>row.nested))].filter(id=>!parts.has(id))
  }
  // A reference is the hash of its own text, so none can contain itself.
  const costs = new Map<string,number>()
  const cost = (id: string): number => {
    const known = costs.get(id)
    if (known !== undefined) return known
    costs.set(id,0)
    const {size,nested} = parts.get(id)!
    const total = nested.reduce((sum,child)=>sum+cost(child),size)
    costs.set(id,total)
    return total
  }
  return markers(text).reduce((sum,id)=>sum+cost(id),0)
}

/** The calling tool token must still name the active attempt. The ready
 * subset of a parked wait can be delivered by its next launch instead. */
export async function scopedToolRelease(db: Queryable, run: Run, producers: readonly string[], config?: ServerConfig,
  options: {record?: boolean; writeNoteId?: string} = {}) {
  const caller = runToolRequest()
  if (!caller?.launchId || caller.signal?.aborted) return null
  if (options.record) {
    await lockNoteAudienceRows(db,run)
    await lockScopedNoteSession(db,run)
  }
  const live = (await db.query<{model_provider_id:string|null}>(`SELECT r.model_provider_id FROM runs r
    JOIN run_attempts a ON a.space_id=r.space_id AND a.run_id=r.id
    WHERE r.space_id=$1 AND r.id=$2 AND r.status='running' AND a.status='running'
      AND a.launch_id=$3 AND a.cancel_requested_at IS NULL AND a.attempt_number=(
        SELECT MAX(x.attempt_number) FROM run_attempts x WHERE x.space_id=r.space_id AND x.run_id=r.id)
    FOR SHARE OF r,a`,[run.space_id,run.id,caller.launchId])).rows[0]
  if (!live) return null
  const released = await scopedNoteRelease(db,run,producers,{
    config,lock:true,launch:{ launchId:caller.launchId,providerId:live.model_provider_id },writeNoteId:options.writeNoteId,
  })
  caller.signal?.throwIfAborted()
  if (released && options.record) await recordScopedRelease(db,run,released)
  return released
}
