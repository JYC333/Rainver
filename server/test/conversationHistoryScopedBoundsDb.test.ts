import { composeDatabaseReadPort } from "../src/composition/databaseReadAuthority.js";
import { runtimeConfig } from "./support/runtimeConfig.js";
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { SystemActionId } from '@rainver/protocol'
import { loadConfig } from '../src/config.js'
import { withTransaction } from '../src/db/tx.js'
import { recallNote } from '../src/modules/agents/noteRecall.js'
import { personalHistoryWithheld } from '../src/modules/agents/personalModelSources.js'
import { scopedNoteInputs, scopedNoteRelease, scopedReleaseMemo } from '../src/modules/agents/scopedNoteContext.js'
import { launchDestinationFor, recordedLaunchRun } from '../src/modules/agents/personalSourceRelease.js'
import { PgKnowledgeRepository } from '../src/modules/knowledge/repository.js'
import { updateSpaceRetrievalSettings } from '../src/modules/retrieval/settings.js'
import type { Queryable } from '../src/modules/routeUtils/common.js'
import { PgRunRepository, type AgentRunRecord } from '../src/modules/runs/repository.js'
import { withRunToolRequest } from '../src/modules/runs/runToolRequest.js'
import { __setConversationHistoryLimitsForTests, HistoryBusy, registerConversationHistoryExecutors } from '../src/modules/sessions/conversationHistorySystemActionExecutors.js'
import { egressSettingsFence } from "../src/modules/agents/sourceSpaceEgress.js";
import { CliAgentToolTransport } from '../src/modules/runs/cliToolTransport.js'
import { dispatchRunTool } from '../src/modules/runs/runToolService.js'
import { PgSessionRepository } from '../src/modules/sessions/repository.js'
import type { SystemActionExecutor } from '../src/modules/systemActions/gateway.js'
import { seedRun, seedSpaceOwnerProject } from './support/domainSeeds.js'
import { waitForLockWaiter } from './support/lockWait.js'
import { buildRunToolGrants } from '../src/modules/systemActions/runToolGrants.js'
import { conversationToolGrantInput } from '../src/modules/systemActions/scenarioToolAllowance.js'
import { useTestDatabase } from './support/testDatabase.js'

/**
 * `conversation.search` / `conversation.read` over a conversation whose
 * earlier Runs read Notes: only the Runs a call could return are judged, a
 * receipt is judged once per request, revocation is seen by the next call,
 * and a call blocked anywhere — its conversation lock, the judgement of an
 * earlier Run or receipt, the source record it writes — ends at its deadline
 * with the retryable 503, rolled back, also through the real Run tool channel.
 */
const db = useTestDatabase(import.meta.filename)
afterEach(() => __setConversationHistoryLimitsForTests(null))

async function scene() {
  const space = randomUUID(), owner = randomUUID(), agent = randomUUID(), version = randomUUID()
  await seedSpaceOwnerProject(db.pool, { space, owner, project: randomUUID(), spaceType: 'personal' })
  await db.pool.query('UPDATE spaces SET created_by_user_id=$1 WHERE id=$2', [owner, space])
  const home = mkdtempSync(join(tmpdir(), 'history-bounds-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const config = runtimeConfig({ ...loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), rainverHome: home })
  await updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: true })
  const session = (await new PgSessionRepository(db.pool).createSession(space, owner, { title: 'Private chat' }))!
  const repo = new PgKnowledgeRepository(db.pool), person = { spaceId: space, userId: owner }
  const note = await repo.createNote(person, { title: 'Example plan', visibility: 'private', plain_text: 'Example kitchen budget' })
  const allowed = conversationToolGrantInput({ direct_chat: true, privateParticipant: true, noteAccess: 'read' }).capabilities_json
  const grants = JSON.stringify({ scenario_tool_allowance: allowed, tool_grants: await buildRunToolGrants(allowed, { allowed_tools: allowed }) })
  let first = true
  /** A running Run of the private Agent in this chat, with its current launch. */
  const run = async () => {
    const id = randomUUID(), launch = randomUUID()
    await seedRun(db.pool, { id, space, owner, agent, version, existingAgent: !first })
    if (first) {
      first = false
      await db.pool.query("UPDATE agents SET visibility='private', note_access='read', note_grant_revision=0 WHERE id=$1", [agent])
    }
    await db.pool.query(`UPDATE runs SET status='running', visibility='private', session_id=$1, instructed_by_user_id=$2,
      model_override_json='{"note_grant_revision":0}', permission_snapshot_json=$4 WHERE id=$3`, [session.id, owner, id, grants])
    await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,created_at,updated_at)
      VALUES ($1,$2,$3,1,'running',$4,now(),now())`, [randomUUID(), space, id, launch])
    return { id, launch, record: (await new PgRunRepository(db.pool).getRun(space, id)) as AgentRunRecord }
  }
  /** A Run that read the Note (a delivered receipt) and replied `content`, then finished. */
  const reader = async (content: string) => {
    const r = await run()
    const recalled = await withTransaction(db.pool, tx => recallNote(tx, { ...r.record, model_override_json: {
      ...r.record.model_override_json as object, chat_turn: { assigned_task: 'What about Example?' } } } as AgentRunRecord,
    config, { launchId: r.launch, providerId: r.record.model_provider_id }, () => true))
    expect(recalled).toContain(String(note.id))
    await new PgSessionRepository(db.pool).addAssistantMessageForRun(space, owner, session.id, r.id, { content })
    await db.pool.query("UPDATE runs SET status='succeeded' WHERE id=$1", [r.id])
    await db.pool.query("UPDATE run_attempts SET status='succeeded' WHERE run_id=$1", [r.id])
    return r
  }
  const executor = (r: { record: AgentRunRecord }, action: 'conversation.search' | 'conversation.read') => {
    const executors = new Map<SystemActionId, SystemActionExecutor>()
    registerConversationHistoryExecutors(executors, config, r.record as never)
    return executors.get(action as SystemActionId)!
  }
  const search = (r: { id: string; launch: string; record: AgentRunRecord }, query: string) =>
    withRunToolRequest({ launchId: r.launch, startedAt: Date.now() },
      () => executor(r, 'conversation.search')({ query, max_results: 10 }, {} as never)) as Promise<{
      modelResult: { hits: Array<{ id: string; excerpt: string }>; truncated: boolean } }>
  const meta = async () => (await db.pool.query('SELECT metadata_json FROM sessions WHERE id=$1', [session.id])).rows[0]!.metadata_json
  return { space, owner, agent, session, config, note, run, reader, search, meta }
}

/** Counts the statements a judgement issues through `db`. */
function counting(db: Queryable) {
  const counter = { n: 0, query: ((sql: string, params?: readonly unknown[]) => { counter.n++; return db.query(sql, params) }) as Queryable['query'] }
  return composeDatabaseReadPort(counter)
}

it('judges only the scoped Runs a search can return, and sees a revoked Note grant on the next call', async (ctx) => {
  if (!db.available) return ctx.skip()
  const s = await scene()
  const kept = await s.reader('Kitchen answer drawn from the Note')
  const other = await s.reader('Unrelated reply about the garden')
  const recipient = await s.run()

  const found = await s.search(recipient, 'Kitchen')
  expect(found.modelResult.hits.map(hit => hit.excerpt)).toEqual(['Kitchen answer drawn from the Note'])
  // The released reply's receipt is carried by the recipient; the Run whose records could not match is not.
  const inputs = await scopedNoteInputs(db.pool,recipient.record,[recipient.id])
  expect(inputs?.receipts.map(item=>item.id)).toEqual([kept.id])

  // The filter with a candidate set judges that Run only; the other stays withheld without a judgement.
  const filter = await withTransaction(db.pool, async tx => personalHistoryWithheld(tx, { spaceId: s.space, sessionId: s.session.id }, {
    lock: true, candidates: new Set([kept.id]),
    recipient: { runId: recipient.id, agentId: s.agent, config: s.config,
      destination: launchDestinationFor(tx, (await recordedLaunchRun(tx, s.space, recipient.id, { lock: true }))!,
        { launchId: recipient.launch, providerId: recipient.record.model_provider_id }, { lock: true }) },
  }))
  expect(filter?.runs.has(other.id)).toBe(true)
  expect([...filter?.scopedReleases?.keys() ?? []]).toEqual([kept.id])

  // Revocation committed between two calls is seen by the second: nothing drawn on the Note is returned.
  await db.pool.query("UPDATE agents SET note_access=NULL WHERE id=$1", [s.agent])
  const after = await s.search(recipient, 'Kitchen')
  expect(after.modelResult.hits).toEqual([])
})

it('retains receipts from each returned reply when recording a batch', async ctx => {
  if (!db.available) return ctx.skip()
  const s = await scene()
  await s.reader('Kitchen answer one')
  await s.reader('Kitchen answer two')
  const recipient = await s.run()
  const found = await s.search(recipient, 'Kitchen')
  expect(found.modelResult.hits).toHaveLength(2)
  expect((await scopedNoteInputs(db.pool,recipient.record,[recipient.id]))?.copied.size).toBe(2)
  expect((await withTransaction(db.pool, tx => scopedNoteRelease(tx,recipient.record,[recipient.id])))?.size).toBe(2)
})

it('judges a receipt once per request when several producers cite it', async (ctx) => {
  if (!db.available) return ctx.skip()
  const s = await scene()
  const producer = await s.reader('Kitchen answer drawn from the Note')
  const recipient = await s.run()
  await withTransaction(db.pool, async tx => {
    const options = { config: s.config, lock: true }
    const target = { id: recipient.id, space_id: s.space, session_id: s.session.id }
    const cold = counting(tx)
    const fresh = await scopedNoteRelease(cold, target, [producer.id], options)
    const memo = scopedReleaseMemo()
    const first = counting(tx)
    expect(await scopedNoteRelease(first, target, [producer.id], { ...options, memo })).toEqual(fresh)
    const repeat = counting(tx)
    expect(await scopedNoteRelease(repeat, target, [producer.id], { ...options, memo })).toEqual(fresh)
    expect(fresh?.size).toBe(1)
    // The repeat reads only the producer's inputs; the recipient gate and the receipt are not judged again.
    expect(repeat.n).toBeLessThan(first.n)
    expect(repeat.n).toBeLessThanOrEqual(3)
  })
})

it('ends a history call blocked on its conversation lock with a bounded refusal, committing nothing', async (ctx) => {
  if (!db.available) return ctx.skip()
  const s = await scene()
  await s.reader('Kitchen answer drawn from the Note')
  const recipient = await s.run()
  __setConversationHistoryLimitsForTests({ lockTimeoutMs: 300 })
  const before = await s.meta()
  const holder = await db.pool.connect()
  try {
    await holder.query('BEGIN')
    await holder.query('SELECT id FROM sessions WHERE id=$1 FOR UPDATE', [s.session.id])
    const started = Date.now()
    await expect(s.search(recipient, 'Kitchen')).rejects.toMatchObject({ statusCode: 503 })
    expect(Date.now() - started).toBeLessThan(5_000)
    await holder.query('COMMIT')
  } finally {
    holder.release()
  }
  expect(await s.meta()).toEqual(before)
  // A call that waits less than its bound still answers once the lock is free.
  __setConversationHistoryLimitsForTests({ lockTimeoutMs: 10_000 })
  const holder2 = await db.pool.connect()
  try {
    await holder2.query('BEGIN')
    await holder2.query('SELECT id FROM sessions WHERE id=$1 FOR UPDATE', [s.session.id])
    let settled = false
    const searching = s.search(recipient, 'Kitchen').then(() => 'ok', (error: { statusCode?: number }) => error.statusCode)
      .finally(() => { settled = true })
    await waitForLockWaiter(db.pool, { settled: () => settled })
    expect(settled).toBe(false)
    await holder2.query('COMMIT')
    expect(await searching).toBe('ok')
  } finally {
    holder2.release()
  }
  const found = await s.search(recipient, 'Kitchen')
  expect(found.modelResult.hits).toHaveLength(1)
})

/** The backend of this file's database currently in `statement`, waiting on `wait` (a lock or a sleep). */
async function waitingIn(statement: string, wait: 'Lock' | 'PgSleep', settled: () => boolean) {
  await vi.waitUntil(async () => settled() || (await db.pool.query(`SELECT 1 FROM pg_stat_activity
    WHERE datname=current_database() AND pid<>pg_backend_pid() AND (wait_event_type=$1 OR wait_event=$1) AND position($2 in query)>0`,
  [wait, statement])).rows.length > 0, { timeout: 10_000, interval: 20 })
  expect(settled()).toBe(false)
}

/**
 * Holds `hold` open, starts a search with long per-statement bounds and a short deadline, keeps the call waiting
 * at its first lock (the Session) for most of that deadline, and checks that it is then stopped in `statement` and
 * still ends at the deadline, not a full bound after that statement started: a retryable 503, nothing committed.
 */
async function boundedAt(s: Awaited<ReturnType<typeof scene>>, recipient: Awaited<ReturnType<Awaited<ReturnType<typeof scene>>['run']>>,
  query: string, hold: (client: import('pg').PoolClient) => Promise<void>, statement: string, wait: 'Lock' | 'PgSleep') {
  const deadline = 2_500, early = 1_500
  __setConversationHistoryLimitsForTests({ lockTimeoutMs: 60_000, statementTimeoutMs: 60_000, deadlineMs: deadline })
  const before = await s.meta()
  const holder = await db.pool.connect(), first = await db.pool.connect()
  try {
    await holder.query('BEGIN')
    await hold(holder)
    await first.query('BEGIN')
    await first.query('SELECT id FROM sessions WHERE id=$1 FOR UPDATE', [s.session.id])
    const started = Date.now()
    let settled = false
    const searching = s.search(recipient, query).then(() => null, (error: unknown) => error).finally(() => { settled = true })
    await waitingIn('FOR UPDATE', 'Lock', () => settled)
    await new Promise(resolve => setTimeout(resolve, early - (Date.now() - started)))
    await first.query('COMMIT')
    await waitingIn(statement, wait, () => settled)
    const error = await searching
    expect(error).toBeInstanceOf(HistoryBusy)
    expect(error).toMatchObject({ httpStatus: 503, retryable: true, code: 'operation_temporarily_unavailable' })
    // The deadline ended the call: neither the 60 s bounds nor a deadline-long bound restarted by the late statement.
    expect(Date.now() - started).toBeLessThan(deadline + 700)
    await holder.query('ROLLBACK')
  } finally {
    first.release()
    holder.release()
  }
  expect(await s.meta()).toEqual(before)
  // Nothing of the call is left waiting or holding rows.
  expect((await db.pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
    AND position($1 in query)>0 AND state<>'idle'`, [statement])).rows).toEqual([])
  __setConversationHistoryLimitsForTests(null)
}

it('ends at its deadline while judging an earlier reply of the personal Assistant (byRun)', async (ctx) => {
  if (!db.available) return ctx.skip()
  const s = await scene()
  const producer = await s.run()
  await new PgSessionRepository(db.pool).addAssistantMessageForRun(s.space, s.owner, s.session.id, producer.id, { content: 'Garden answer' })
  await db.pool.query("UPDATE runs SET status='succeeded' WHERE id=$1", [producer.id])
  await db.pool.query(`UPDATE sessions SET metadata_json = COALESCE(metadata_json, '{}'::jsonb) || jsonb_build_object('wechat_personal', true,
    'personal_model_context_runs', jsonb_build_object($2::text, jsonb_build_array($3::text))) WHERE id=$1`, [s.session.id, producer.id, s.space])
  const recipient = await s.run()
  // The Personal Space's egress fence, taken while that reply's Spaces are judged.
  await boundedAt(s, recipient, 'Garden', holder => holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [egressSettingsFence(s.space)]).then(() => {}),
    'pg_advisory_xact_lock_shared', 'Lock')
})

it('ends at its deadline while judging a receipt of an earlier Run, and while writing its source record', async (ctx) => {
  if (!db.available) return ctx.skip()
  const s = await scene()
  await s.reader('Kitchen answer drawn from the Note')
  const recipient = await s.run()
  // The receipt's Note, guarded while that receipt is judged.
  await boundedAt(s, recipient, 'Kitchen', holder => holder.query('SELECT id FROM space_objects WHERE id=$1 FOR UPDATE', [String(s.note.id)]).then(() => {}),
    'FOR SHARE OF o,n', 'Lock')
  // The record of what the given-back reply carries, the call's last write.
  await db.pool.query(`CREATE FUNCTION slow_history_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(60); RETURN NEW; END $$`)
  await db.pool.query(`CREATE TRIGGER slow_history_write BEFORE UPDATE ON sessions FOR EACH ROW
    WHEN (OLD.id = '${s.session.id}') EXECUTE FUNCTION slow_history_write()`)
  try {
    await boundedAt(s, recipient, 'Kitchen', async () => {}, 'UPDATE sessions', 'PgSleep')
  } finally {
    await db.pool.query('DROP TRIGGER slow_history_write ON sessions; DROP FUNCTION slow_history_write()')
  }
  // Once nothing holds it up, the same call answers.
  expect((await s.search(recipient, 'Kitchen')).modelResult.hits).toHaveLength(1)
})

it('answers a busy history call as a retryable 503 on the Run tool channel, with its refusal audited', async (ctx) => {
  if (!db.available) return ctx.skip()
  const s = await scene()
  await s.reader('Kitchen answer drawn from the Note')
  const recipient = await s.run()
  __setConversationHistoryLimitsForTests({ lockTimeoutMs: 300 })
  const holder = await db.pool.connect()
  const call = (key: string) => dispatchRunTool({ run: recipient.record, transport: new CliAgentToolTransport(s.config), launchId: recipient.launch, startedAt: Date.now() },
    { kind: 'call', actionId: 'conversation.search', idempotencyKey: key, arguments: () => ({ query: 'Kitchen', max_results: 10 }) })
  try {
    await holder.query('BEGIN')
    await holder.query('SELECT id FROM sessions WHERE id=$1 FOR UPDATE', [s.session.id])
    const reply = await call('busy-call')
    expect(reply.status).toBe(503)
    expect(reply.body).toMatchObject({ ok: false, tool: 'conversation.search', error_code: 'operation_temporarily_unavailable',
      http_status: 503, retryable: true })
    // The refusal names no record, Run or Source.
    expect(JSON.stringify(reply.body)).not.toMatch(/Kitchen|Example/)
    await holder.query('COMMIT')
  } finally {
    holder.release()
  }
  // Audited as a failed call with the fixed code, which Run degradation does not count as a refusal.
  const events = (await db.pool.query(`SELECT status,error_code,metadata_json->>'action_id' AS action_id FROM run_events
    WHERE run_id=$1 AND event_type='action_completed' ORDER BY created_at`, [recipient.id])).rows
  expect(events).toEqual([{ status: 'failed', error_code: 'operation_temporarily_unavailable', action_id: 'conversation.search' }])
  // The retry answers.
  const retry = await call('retry-call')
  expect(retry.status).toBe(200)
  expect((retry.body as { hits: unknown[] }).hits).toHaveLength(1)
})
