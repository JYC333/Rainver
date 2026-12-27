import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTestDatabase } from './support/testDatabase.js';
import { resetTables } from './support/resetTables.js';
import { seedSpaceOwnerProject } from './support/domainSeeds.js';
import { seedAttentionRun, seedFailedTurns, seedReplies } from './support/agentAttentionSeeds.js';
import { waitForBlockedBy } from './support/lockWait.js';
import type { Queryable } from '../src/modules/routeUtils/common.js';
import { AgentAttentionPageSchema, AgentAttentionQuerySchema, AgentAttentionStreamFrameSchema, AgentWorkItemSchema, ATTENTION_CONVERSATIONS_HEADER, ATTENTION_OUTLINE_HEADER, type AgentWorkItem } from '@rainver/protocol';
import { buildModuleServer } from './support/moduleServer.js';
import { streamingModule } from '../src/modules/streaming/index.js';
import { agentAttentionModule } from '../src/modules/agentAttention/index.js';
import { loadConfig } from '../src/config.js';
import { __setAuthIdentityForTests } from '../src/modules/auth/identity.js';
import { acquireAttentionSnapshotCache } from '../src/modules/agentAttention/viewerProjections.js';
import { attentionBaseline, readAttentionPage, readAttentionSnapshot, readAttentionTurn } from '../src/modules/agentAttention/snapshot.js';
import { AgentAttentionRepository } from '../src/modules/agentAttention/repository.js';
import { attentionFrame } from '../src/modules/streaming/agentAttentionStream.js';
import { changeReadState, loadWorks, recordViews } from '../src/modules/agentAttention/readStateService.js';
afterEach(() => __setAuthIdentityForTests(null));
const db = useTestDatabase(import.meta.url);
const space = randomUUID(), user = randomUUID(), project = randomUUID();
beforeEach(async () => { if (!db.available) return; await resetTables(db.pool, ['spaces', 'users'], { cascade: true }); await seedSpaceOwnerProject(db.pool, { space, owner: user, project }) });
describe('global Agent Attention snapshot', () => {
  it('moves read standalone executions to history and keeps active and unread executions in Current', async () => {
    const settled = await seedAttentionRun(db.pool, { space, owner: user });
    const unread = await seedAttentionRun(db.pool, { space, owner: user });
    const active = await seedAttentionRun(db.pool, { space, owner: user, status: 'running' });
    const before = await readAttentionSnapshot(db.pool, user);
    const item = before.page.items.find(work => work.identity.source_id === settled)!;
    const state = item.read_states[0]!;
    await changeReadState(db.pool, user, { space_id: space, identity: item.identity, subject: state.subject,
      state_version: state.state_version, action: 'read' });
    const current = await readAttentionSnapshot(db.pool, user);
    expect(current.page.items.map(work => work.identity.source_id)).toEqual([unread, active]);
    expect(current.page.counts.idle).toBe(0);
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const list = await app.inject({ method: 'GET', url: '/api/v1/me/agent-attention' });
      expect(list.json().items.map((work: AgentWorkItem) => work.identity.source_id)).toEqual([unread, active]);
      const history = await app.inject({ method: 'GET', url: '/api/v1/me/agent-attention?view=history' });
      expect(history.json().items).toContainEqual(expect.objectContaining({ identity: item.identity, group: 'idle' }));
    } finally { await app.close() }
  });
  it('keeps simultaneous readers isolated by viewer and drops cached visibility on membership revocation', async () => {
    const run = await seedAttentionRun(db.pool, { space, owner: user });
    const baseline = await attentionBaseline(db.pool, user);
    const a = acquireAttentionSnapshotCache(db.pool, user), b = acquireAttentionSnapshotCache(db.pool, user);
    try {
      expect(a.cache).toBe(b.cache);
      const reads = await Promise.all([a,b].map(reader => readAttentionSnapshot(db.pool, user, baseline, reader.cache)));
      expect(reads.map(s => s.page.items[0]?.identity.source_id)).toEqual([run,run]);
      await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE user_id=$1", [user]);
      const next = await readAttentionSnapshot(db.pool, user, baseline, a.cache);
      expect(next.page.items).toEqual([]);
    } finally { a.release(); b.release(); }
  });
  it('keeps the projection for a reader who comes back, and has the database confirm it again before showing anything', async () => {
    const run = await seedAttentionRun(db.pool, { space, owner: user });
    const baseline = await attentionBaseline(db.pool, user);
    const open = async (check: (read: () => ReturnType<typeof readAttentionSnapshot>) => Promise<void>) => {
      const reader = acquireAttentionSnapshotCache(db.pool, user);
      try { await check(() => readAttentionSnapshot(db.pool, user, baseline, reader.cache)); } finally { reader.release(); }
      return reader.cache;
    };
    const first = await open(async read => { expect((await read()).page.items.map(item => item.identity.source_id)).toEqual([run]); });
    const kept = first.current;
    const builds = vi.spyOn(AgentAttentionRepository.prototype, 'facts');
    try {
      expect(await open(async read => { await read(); })).toBe(first);
      expect(first.current).toBe(kept);
      expect(builds).not.toHaveBeenCalled();
      // While nobody looks a Run moves, then access ends: whoever comes back reads neither the old state nor the old rows.
      await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [run]);
      await open(async read => { expect((await read()).page.items[0]).toMatchObject({ group: 'working' }); });
      expect(builds.mock.calls.map(([, , , options]) => options?.selectedRunIds)).toEqual([[run]]);
      await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE user_id=$1", [user]);
      await open(async read => {
        const { page, signals, unread_count } = await read();
        expect([page.items, page.conversations, signals.size, unread_count]).toEqual([[], [], 0, 0]);
      });
    } finally { builds.mockRestore(); }
  });

  it('keeps a projection restored from its durable summary as well, for exactly the state it was stored in', async () => {
    const run = await seedAttentionRun(db.pool, { space, owner: user });
    // A cache of its own, so that this state is stored whatever this process stored for the person a moment ago.
    const baseline = await attentionBaseline(db.pool, user), built = await readAttentionSnapshot(db.pool, user, baseline, {});
    const builds = vi.spyOn(AgentAttentionRepository.prototype, 'facts');
    // Projections are keyed by pool identity. Give each restart a fresh key while
    // running every transaction on the fixture and counting only this reader's queries.
    const restart = async (check: (server: { open: () => ReturnType<typeof readAttentionSnapshot>; pool: Queryable; summaries: () => number }) => Promise<void>) => {
      let reads = 0;
      const pool = {
        query: db.pool.query.bind(db.pool),
        async connect() {
          const client = await db.pool.connect();
          return {
            query(sql: string, params?: unknown[]) {
              if (sql.includes('FROM agent_attention_work_summaries')) reads++;
              return client.query(sql, params);
            },
            release: () => client.release(),
          };
        },
      };
      try {
        await check({ pool, summaries: () => reads, open: () => readAttentionSnapshot(pool, user, baseline) });
      } finally { builds.mockClear(); }
    };
    const shown = ({ page, version, unread_count }: typeof built) => ({ items: page.items, conversations: page.conversations, counts: page.counts, version, unread_count });
    try {
      // Hit, left, and back: read from the database once, and the works themselves never.
      await restart(async ({ open, summaries }) => {
        const first = await open();
        expect(shown(first)).toEqual(shown(built));
        expect(shown(await open())).toEqual(shown(first));
        expect(shown(await open())).toEqual(shown(first));
        expect([summaries(), builds.mock.calls.length]).toEqual([1, 0]);
      });
      // It has no history: that is read from the works, and what was read then serves both.
      await restart(async ({ open, pool }) => {
        const first = await open();
        const history = await readAttentionPage(pool, user, AgentAttentionQuerySchema.parse({ view: 'history' }));
        expect(history.items.map(item => item.identity.source_id)).toEqual([run]);
        expect(builds).toHaveBeenCalledTimes(1);
        expect(shown(await open())).toEqual(shown(first));
        expect(builds).toHaveBeenCalledTimes(1);
      });
      // Anything that changed while nobody looked is read, once; after that only the change is.
      await restart(async ({ open }) => {
        await open();
        await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [run]);
        expect((await open()).page.items[0]).toMatchObject({ group: 'working' });
        expect(builds.mock.calls.map(([, , , options]) => options?.selectedRunIds)).toEqual([undefined]);
        await db.pool.query("UPDATE runs SET status='succeeded' WHERE id=$1", [run]);
        expect((await open()).page.items[0]).toMatchObject({ group: 'recently_finished' });
        expect(builds.mock.calls.map(([, , , options]) => options?.selectedRunIds)).toEqual([undefined, [run]]);
      });
      // Another process stored a state this one has not seen: its summary is taken instead of all the works.
      const elsewhere = () => readAttentionSnapshot(db.pool, user, baseline, {});
      await elsewhere();
      await restart(async ({ open, summaries }) => {
        await open();
        await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [run]);
        await elsewhere();
        builds.mockClear();
        expect((await open()).page.items[0]).toMatchObject({ group: 'working' });
        expect([summaries(), builds.mock.calls.length]).toEqual([2, 0]);
      });
      // Access that ended while nobody looked shows nothing of it.
      await restart(async ({ open }) => {
        expect((await open()).page.items).toHaveLength(1);
        await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE user_id=$1", [user]);
        const { page, signals, unread_count } = await open();
        expect([page.items, page.conversations, signals.size, unread_count]).toEqual([[], [], 0, 0]);
      });
    } finally { builds.mockRestore(); }
  });

  it('checks an unchanged projection with one statement, and shares one read among connections waiting for the same turn', async () => {
    const run = await seedAttentionRun(db.pool, { space, owner: user, status: 'running' });
    const baseline = await attentionBaseline(db.pool, user);
    const reader = acquireAttentionSnapshotCache(db.pool, user);
    try {
      const first = await readAttentionSnapshot(db.pool, user, baseline, reader.cache);
      const direct = vi.spyOn(db.pool, 'query'), checkedOut = vi.spyOn(db.pool, 'connect');
      const quiet = await readAttentionSnapshot(db.pool, user, baseline, reader.cache);
      expect([quiet.version, quiet.page.items]).toEqual([first.version, first.page.items]);
      expect(direct).toHaveBeenCalledTimes(1);
      const [one, two] = await Promise.all([1, 1].map(turn => readAttentionTurn(db.pool, user, baseline, reader.cache, turn)));
      expect(one).toBe(two);
      // A connection that comes later in the same turn is answered from it; the next turn reads again.
      expect(await readAttentionTurn(db.pool, user, baseline, reader.cache, 1)).toBe(one);
      expect(direct).toHaveBeenCalledTimes(2);
      await db.pool.query("UPDATE runs SET status='succeeded',ended_at=now() WHERE id=$1", [run]);
      direct.mockClear(); checkedOut.mockClear();
      expect((await readAttentionTurn(db.pool, user, baseline, reader.cache, 2)).version).not.toBe(first.version);
      expect(checkedOut).toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); reader.release(); }
  });

  it('has who comes back to a kept projection judged again, never answered from a turn read before they left', async () => {
    const run = await seedAttentionRun(db.pool, { space, owner: user });
    const baseline = await attentionBaseline(db.pool, user);
    // The same turn number throughout: as far as the numbers go, each of these is still the turn read first.
    const turn = async () => {
      const reader = acquireAttentionSnapshotCache(db.pool, user);
      try { return { cache: reader.cache, answer: await readAttentionTurn(db.pool, user, baseline, reader.cache, 7) }; } finally { reader.release(); }
    };
    const left = await turn();
    expect(left.answer.page.items[0]).toMatchObject({ group: 'recently_finished' });
    await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [run]);
    const back = await turn();
    expect(back.cache).toBe(left.cache);
    expect(back.answer.page.items[0]).toMatchObject({ group: 'working' });
    await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE user_id=$1", [user]);
    const { answer } = await turn();
    expect([answer.page.items, answer.page.conversations, answer.signals.size, answer.unread_count]).toEqual([[], [], 0, 0]);
  });

  it('answers a reader that holds the current version without the page', async () => {
    await seedAttentionRun(db.pool, { space, owner: user, status: 'running' });
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    const read = async (known?: string) => AgentAttentionStreamFrameSchema.parse((await app.inject({ method: 'GET',
      url: `/api/v1/me/agent-attention/snapshot${known === undefined ? '' : `?known_version=${known}`}` })).json());
    try {
      const whole = await read();
      expect(whole.page?.items).toHaveLength(1);
      expect(await read(whole.version)).toEqual({ ...whole, page: null });
      // The version covers the statuses too, so a reader that also asks for them is spared the page as well.
      expect(await read(`${whole.version}&conversations=1`)).toEqual({ ...whole, page: null });
      expect((await read('another&conversations=1')).page?.conversations).toBeDefined();
      expect(whole.page).not.toHaveProperty('conversations');
      await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE user_id=$1", [user]);
      const revoked = await read(whole.version);
      expect(revoked.page?.items).toEqual([]); expect(revoked.version).not.toBe(whole.version);
    } finally { await app.close(); }
  });

  it('counts the complete personal collection beyond its window, preserves old active work and rechecks revoked membership', async () => {
    const id = await seedAttentionRun(db.pool, { space, owner: user, status: 'running', now: '2026-01-01T00:00:00Z' });
    await db.pool.query(`INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,created_at,updated_at,execution_kind,ended_at)
      SELECT gen_random_uuid(),space_id,agent_id,agent_version_id,run_type,trigger_origin,'succeeded',mode,runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,now(),now(),execution_kind,now()
      FROM runs CROSS JOIN generate_series(1,10000) WHERE id=$1`, [id]);
    await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,ended_at,created_at,updated_at)
      SELECT gen_random_uuid(),space_id,id,1,'succeeded',ended_at,created_at,updated_at FROM runs WHERE id<>$1`, [id]);
    const snapshot = await readAttentionSnapshot(db.pool, user);
    expect(snapshot.page.items).toHaveLength(50); expect(snapshot.page.counts.working).toBe(1); expect(snapshot.unread_count).toBe(10000);
    expect(snapshot.signals.size).toBeGreaterThanOrEqual(10000);
    await db.pool.query(`UPDATE space_memberships SET status='revoked' WHERE user_id=$1`, [user]);
    const removed = await readAttentionSnapshot(db.pool, user);
    expect(removed.page.items).toEqual([]); expect(removed.unread_count).toBe(0); expect(removed.signals.size).toBe(0);
  });
  it('says on every page of the personal list which state it shows and how many works of that are unread, as the stream does, and on no other list', async () => {
    for (let minutes = 0; minutes < 5; minutes++) await seedAttentionRun(db.pool, { space, owner: user, now: new Date(Date.now() - minutes * 60_000).toISOString() });
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    const get = async (query: string, ...asks: string[]) => AgentAttentionPageSchema.parse((await app.inject({ method: 'GET',
      url: `/api/v1/me/agent-attention?${query}`, headers: Object.fromEntries([ATTENTION_CONVERSATIONS_HEADER, ...asks].map(name => [name, '1'])) })).json());
    const told = async () => { const { version, unread_count } = await readAttentionSnapshot(db.pool, user); return { version, unread_count } };
    try {
      const before = await told(), first = await get('limit=2'), second = await get(`limit=2&cursor=${first.next_cursor}`);
      expect(before.unread_count).toBe(5);
      expect([first, second].map(page => page.items.length)).toEqual([2, 2]);
      for (const page of [first, second, await get('')]) expect(page).toMatchObject(before);
      // Somebody reads a work that only the second page lists: the first one lists what it did, of a state with one less.
      const [item] = second.items, [{ subject, state_version }] = item!.read_states as [AgentWorkItem['read_states'][number]];
      await changeReadState(db.pool, user, { space_id: space, identity: item!.identity, subject, state_version, action: 'read' });
      const after = await told(), again = await get('limit=2');
      expect([after.unread_count, after.version === before.version]).toEqual([4, false]);
      expect(again.items).toEqual(first.items);
      expect(again).toMatchObject(after);
      const others = [...await Promise.all(['scope=all_visible', 'view=history', 'group=recently_finished', `space_id=${space}`].map(query => get(query))), await get('', ATTENTION_OUTLINE_HEADER),
        AgentAttentionStreamFrameSchema.parse((await app.inject({ method: 'GET', url: '/api/v1/me/agent-attention/snapshot?conversations=1' })).json()).page!];
      for (const page of others) {
        expect(page).toHaveProperty('conversations');
        expect(page).not.toHaveProperty('version');
        expect(page).not.toHaveProperty('unread_count');
      }
    } finally { await app.close() }
  });
  it('keeps routine Following checks in history while bringing personal decisions into the current list', async () => {
    const collected = await seedAttentionRun(db.pool, { space, owner: user });
    const synthesis = await seedAttentionRun(db.pool, { space, owner: user });
    // First read can predate this fix: old stored unread must no longer nag.
    const before = await readAttentionSnapshot(db.pool, user);
    const old = before.page.items.find(item => item.identity.source_id === collected)!;
    await changeReadState(db.pool, user, { space_id: space, identity: old.identity, subject: old.read_states[0]!.subject, state_version: 0, action: 'unread' });
    await db.pool.query(`UPDATE runs SET trigger_origin='system',contract_snapshot_json=$2 WHERE id=$1`, [collected, { workflow_input_json: { source_goal: { purpose: 'collect', goal_id: randomUUID() } } }]);
    await db.pool.query(`UPDATE runs SET trigger_origin='job',contract_snapshot_json=$2 WHERE id=$1`, [synthesis, { workflow_input_json: { information_briefing: { scope_key: 'following:' + randomUUID() } } }]);
    const quiet = await readAttentionSnapshot(db.pool, user);
    expect(quiet.page.items).toHaveLength(0); expect(quiet.page.counts.idle).toBe(0);
    expect(quiet.unread_count).toBe(0); expect(quiet.signals.size).toBe(0);
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const current = await app.inject({ method: 'GET', url: '/api/v1/me/agent-attention' });
      expect(current.json().items).toHaveLength(0);
      const history = await app.inject({ method: 'GET', url: '/api/v1/me/agent-attention?view=history' });
      expect(history.json().items).toHaveLength(2);
      expect(history.json().items.every((item: AgentWorkItem) => !item.unread)).toBe(true);
      const detail = await app.inject({ method: 'GET', url: `/api/v1/me/agent-attention/item?space_id=${space}&kind=run&source_id=${collected}` });
      expect(detail.statusCode).toBe(200); expect(detail.json().runs[0].run_id).toBe(collected);
    } finally { await app.close() }
    await db.pool.query(`UPDATE runs SET status='failed' WHERE id=$1`, [collected]);
    const failed = await readAttentionSnapshot(db.pool, user);
    expect(failed.page.items).toHaveLength(0); expect(failed.unread_count).toBe(0);
    expect(failed.signals.size).toBe(0);
    await db.pool.query(`UPDATE runs SET status='waiting_for_review',error_json='{"supervisor_review":true}' WHERE id=$1`, [synthesis]);
    expect((await readAttentionSnapshot(db.pool, user)).page.counts.needs_you).toBe(1);
    await db.pool.query(`UPDATE runs SET trigger_origin='manual',status='succeeded',error_json=NULL WHERE id=$1`, [synthesis]);
    expect((await readAttentionSnapshot(db.pool, user)).page.items.map(item => item.identity.source_id)).toEqual([synthesis]);
  });

  it('recognizes domain background runs without dropping manual work or operation-scoped annotation', async () => {
    const annotation = { policy_context_json: { managed_execution: 'source_annotation' } };
    const cases = [
      { origin: 'job', contract: { workflow_input_json: { gmail_digest: { delivery_id: randomUUID() } } }, visible: false },
      { origin: 'system', contract: { policy_context_json: { managed_execution: 'gmail_digest' } }, visible: false },
      { origin: 'system', contract: { workflow_input_json: { phd_search: { revision: 1 } } }, visible: false },
      { origin: 'job', contract: { ...annotation, source: { kind: 'direct', id: `source_annotation:${space}` } }, visible: false },
      { origin: 'job', contract: { ...annotation, source: { kind: 'direct', id: randomUUID() } }, visible: true },
      { origin: 'manual', contract: { workflow_input_json: { phd_search: { revision: 1 } } }, visible: true },
      // Tidying Project documents is routine whoever started it: its result is the documents.
      { origin: 'system', contract: { policy_context_json: { managed_execution: 'project_work_docs' } }, visible: false },
      { origin: 'manual', contract: { policy_context_json: { managed_execution: 'project_work_docs' } }, visible: false },
    ];
    const expected: string[] = [];
    for (const { origin, contract, visible } of cases) {
      const run = await seedAttentionRun(db.pool, { space, owner: user });
      await db.pool.query('UPDATE runs SET trigger_origin=$2,contract_snapshot_json=$3 WHERE id=$1', [run, origin, contract]);
      if (visible) expected.push(run);
    }
    const current = await readAttentionSnapshot(db.pool, user);
    expect(current.page.items.map(item => item.identity.source_id).sort()).toEqual(expected.sort());
  });

  it('keeps a conversation at its own activity while scheduled Gmail turns and their children execute', async () => {
    const foreground = await seedAttentionRun(db.pool, { space, owner: user });
    const scheduled = await seedAttentionRun(db.pool, { space, owner: user, status: 'running' });
    const child = await seedAttentionRun(db.pool, { space, owner: user, status: 'queued' });
    const session = randomUUID();
    const { agent_id: agent } = (await db.pool.query('SELECT agent_id FROM runs WHERE id=$1', [foreground])).rows[0]!;
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,agent_id,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'active',now(),now())`, [session,space,user,agent]);
    await db.pool.query(`UPDATE runs SET session_id=$2,trigger_origin='manual' WHERE id=$1`, [foreground, session]);
    await seedReplies(db.pool, [foreground]);
    const initial = (await readAttentionSnapshot(db.pool, user)).page.items.find(item => item.identity.source_id === session)!;
    expect(initial.unread).toBe(true);
    await db.pool.query(`UPDATE runs SET session_id=$2,agent_id=$3,agent_version_id=(SELECT agent_version_id FROM runs WHERE id=$4),
      trigger_origin='automation',started_at=now()+interval '1 minute',
      contract_snapshot_json='{"workflow_input_json":{"gmail_digest":{"kind":"application"}}}' WHERE id=$1`,
    [scheduled, session, agent, foreground]);
    await db.pool.query(`UPDATE runs SET trigger_origin='job',parent_run_id=$2,root_run_id=$2 WHERE id=$1`, [child, scheduled]);
    await db.pool.query(`INSERT INTO messages(id,space_id,session_id,user_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
      VALUES($1,$2,$3,$4,'user','Scheduled Gmail check','{"gmail_digest":{"kind":"application"}}',1,'/',$5,now())`,
    [randomUUID(), space, session, user, scheduled]);
    const during = await readAttentionSnapshot(db.pool, user);
    expect(during.page.items).toHaveLength(1);
    expect(during.page.items[0]).toMatchObject({ identity: initial.identity, group: initial.group, last_activity_at: initial.last_activity_at });
    expect(during.page.counts.working).toBe(0);
    expect(during.page.counts.waiting).toBe(0);
    expect(during.page.items[0]!.unread).toBe(true);

    await db.pool.query(`UPDATE runs SET status='waiting_for_review',error_json='{"supervisor_review":true}' WHERE id=$1`, [scheduled]);
    const needsYou = await readAttentionSnapshot(db.pool, user);
    expect(needsYou.page.items[0]).toMatchObject({ identity: initial.identity, group: 'needs_you' });
    expect(needsYou.page.items[0]!.reasons).toContainEqual(expect.objectContaining({ kind: 'run_decision', run_id: scheduled }));
  });
  it('reads a silent user snapshot through the HTTP boundary without active Space authority', async () => {
    await seedAttentionRun(db.pool, { space, owner: user });
    __setAuthIdentityForTests({ spaceId: randomUUID(), userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const response = await app.inject({ method: 'GET', url: '/api/v1/me/agent-attention/snapshot' });
      expect(response.statusCode).toBe(200);
      const snapshot = AgentAttentionStreamFrameSchema.parse(response.json());
      expect(snapshot.notices).toEqual([]); expect(snapshot.page?.items[0]?.space_id).toBe(space);
      expect(snapshot.unread_count).toBe(1);
    } finally { await app.close() }
  });
  it('classifies message completion, failure, and personally assigned questions from canonical facts', async () => {
    const id = await seedAttentionRun(db.pool, { space, owner: user });
    const session = randomUUID(), message = randomUUID();
    const { agent_id: agent } = (await db.pool.query('SELECT agent_id FROM runs WHERE id=$1', [id])).rows[0]!;
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,agent_id,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'active',now(),now())`, [session,space,user,agent]);
    await db.pool.query(`UPDATE runs SET session_id=$2 WHERE id=$1`, [id,session]);
    await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
      VALUES($1,$2,$3,$4,'assistant','Visible result','{}',1,'/',$5,now())`, [message,space,session,agent,id]);
    await db.pool.query('UPDATE sessions SET head_message_id=$2 WHERE id=$1', [session,message]);
    expect([...((await readAttentionSnapshot(db.pool,user)).signals.values())].map(value=>value.notice.kind)).toEqual(['finished']);
    await db.pool.query(`UPDATE runs SET status='failed' WHERE id=$1`, [id]);
    expect([...((await readAttentionSnapshot(db.pool,user)).signals.values())].map(value=>value.notice.kind)).toEqual(['failed']);
    await db.pool.query(`UPDATE messages SET metadata_json='{"awaiting_answer":true}' WHERE id=$1`, [message]);
    expect([...((await readAttentionSnapshot(db.pool,user)).signals.values())].map(value=>value.notice.kind)).toEqual(['answer']);
  });

  it('does not announce a finished revision again when its question is answered outside Agent Work', async () => {
    const id = await seedAttentionRun(db.pool, { space, owner: user });
    const session = randomUUID(), question = randomUUID(), reply = randomUUID();
    const { agent_id: agent } = (await db.pool.query('SELECT agent_id FROM runs WHERE id=$1', [id])).rows[0]!;
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,agent_id,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'active',now(),now())`, [session,space,user,agent]);
    await db.pool.query('UPDATE runs SET session_id=$2 WHERE id=$1', [id,session]);
    await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
      VALUES($1,$2,$3,$4,'assistant','Which input should I use?','{"awaiting_answer":true}',1,'/',$5,now())`, [question,space,session,agent,id]);
    await db.pool.query('UPDATE sessions SET head_message_id=$2 WHERE id=$1', [session,question]);
    const before = await readAttentionSnapshot(db.pool,user);
    expect([...before.signals.values()]).toMatchObject([{ mine: true, notice: { kind: 'answer' } }]);
    const subject = before.page.items[0]!.read_states[0]!.subject;
    await db.pool.query(`INSERT INTO messages(id,space_id,session_id,user_id,role,content,parent_message_id,path_depth,branch_path,created_at)
      VALUES($1,$2,$3,$4,'user','Use the second input.',$5,2,'/',now())`, [reply,space,session,user,question]);
    await db.pool.query('UPDATE sessions SET head_message_id=$2 WHERE id=$1', [session,reply]);
    const undispatched = await readAttentionSnapshot(db.pool,user);
    expect(undispatched.page.items[0]!.reasons).toContainEqual(expect.objectContaining({
      kind: 'awaiting_answer', message_id: question,
    }));

    await db.pool.query(`INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
      runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,
      created_at,updated_at,execution_kind,session_id,model_override_json)
      SELECT $1,space_id,agent_id,agent_version_id,run_type,trigger_origin,'running',mode,
      runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,
      now(),now(),execution_kind,session_id,jsonb_build_object('chat_turn',jsonb_build_object('user_message_id',$2::text))
      FROM runs WHERE id=$3`, [randomUUID(),reply,id]);
    const after = await readAttentionSnapshot(db.pool,user);
    expect(after.page.items[0]!.reasons).not.toContainEqual(expect.objectContaining({ kind: 'awaiting_answer' }));
    // Answering is reading: the person's own reply reads the question it answers.
    expect(after.page.items[0]!.read_states).toContainEqual(expect.objectContaining({ subject, unread: false, read_at: null }));
    expect(attentionFrame(after,2,before)).toMatchObject({ type: 'attention.invalidation', notices: [] });
    expect([...after.signals.keys()]).toEqual([...before.signals.keys()]);
    expect((await db.pool.query('SELECT count(*)::int AS count FROM agent_attention_read_states WHERE user_id=$1', [user])).rows[0]!.count).toBe(0);
  });

  it('streams a current window and removes a revoked membership on the next bounded read', async () => {
    await seedAttentionRun(db.pool, { space, owner: user, status: 'running' });
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [streamingModule]);
    const controller = new AbortController(); let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const url = await app.listen({ host: '127.0.0.1', port: 0 });
      const response = await fetch(`${url}/api/v1/me/agent-attention/stream`, { signal: controller.signal });
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(response.headers.get('cache-control')).toContain('no-store');
      reader = response.body!.getReader();
      const decoder = new TextDecoder(); let pending = '';
      const nextFrame = async () => {
        while (!pending.includes('\n\n')) pending += decoder.decode((await reader!.read()).value, { stream: true });
        const boundary = pending.indexOf('\n\n'); const raw = pending.slice(0,boundary); pending = pending.slice(boundary+2);
        return AgentAttentionStreamFrameSchema.parse(JSON.parse(raw.split('data: ')[1]!));
      };
      const initial = await nextFrame(); expect(initial.type).toBe('attention.snapshot'); expect(initial.page?.items).toHaveLength(1); expect(initial.notices).toEqual([]);
      await db.pool.query(`UPDATE space_memberships SET status='revoked' WHERE user_id=$1`, [user]);
      const removed = await nextFrame(); expect(removed.type).toBe('attention.invalidation'); expect(removed.seq).toBe(2);
      expect(removed.page?.items).toEqual([]); expect(removed.unread_count).toBe(0);
    } finally { controller.abort(); await reader?.cancel().catch(() => {}); await app.close() }
  });

  it('drains a refresh already running in PostgreSQL before closing the stream on shutdown', async () => {
    await seedAttentionRun(db.pool, { space, owner: user, status: 'running' });
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [streamingModule]);
    const shutdownStarted = new Promise<void>(resolve => {
      app.addHook('preClose', async () => resolve());
    });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    let closing: Promise<unknown> | undefined;
    try {
      const url = await app.listen({ host: '127.0.0.1', port: 0 });
      const response = await fetch(`${url}/api/v1/me/agent-attention/stream`, { signal });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let firstFrame = '';
      while (!firstFrame.includes('\n\n')) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        firstFrame += decoder.decode(chunk.value, { stream: true });
      }
      expect(firstFrame).toContain('event: attention.snapshot');

      const lock = await db.pool.connect();
      try {
        const { pid } = (await lock.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!;
        await lock.query('BEGIN');
        await lock.query('LOCK TABLE runs IN ACCESS EXCLUSIVE MODE');
        // A relation lock alone leaves the stream's input vector unchanged. Commit a
        // visible Agent edit so the next poll must rebuild and reach the locked table.
        await db.pool.query("UPDATE agents SET name=name || ' changed' WHERE space_id=$1", [space]);
        await waitForBlockedBy(db.pool, pid);
        closing = app.close();
        await shutdownStarted;
      } finally {
        await lock.query('ROLLBACK').finally(() => lock.release());
      }
      expect((await reader.read()).done).toBe(true);
      await closing;
    } finally {
      controller.abort();
      await (closing ?? app.close());
    }
  });

  it('keeps personal decision reminders separate from merely visible review responsibility', async () => {
    const id = await seedAttentionRun(db.pool, { space, owner: user, status: 'waiting_for_review' });
    await db.pool.query(`UPDATE runs SET error_json='{"supervisor_review":true}' WHERE id=$1`, [id]);
    const mine = await readAttentionSnapshot(db.pool,user);
    expect([...mine.signals.values()].map(value => value.notice.kind)).toEqual(['decision']);
    const other = randomUUID();
    await db.pool.query(`INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at)
      VALUES($1,'Other','active',$2,'system',now(),now())`,[other,`${other}@test.invalid`]);
    await db.pool.query(`UPDATE runs SET instructed_by_user_id=$2 WHERE id=$1`, [id,other]);
    const visible = await readAttentionSnapshot(db.pool,user);
    expect(visible.page.items).toHaveLength(1); expect(visible.page.counts.needs_you).toBe(0);
    expect([...visible.signals.values()].map(value=>value.notice.kind)).toEqual([]);
  });
  it('detects a result beyond a collapsed work child window and removes it when its Run is hidden', async () => {
    const session = randomUUID();
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,title,status,created_at,updated_at)
      VALUES($1,$2,$3,'Dense work','active',now(),now())`,[session,space,user]);
    const ids = [];
    for (let index=0;index<101;index++) ids.push(await seedAttentionRun(db.pool,{space,owner:user}));
    await db.pool.query(`UPDATE runs SET session_id=$1 WHERE id=ANY($2::varchar[])`,[session,ids]);
    await seedReplies(db.pool,ids);
    const initial = await readAttentionSnapshot(db.pool,user);
    expect(initial.page.items).toHaveLength(1); expect(initial.page.items[0]!.runs).toHaveLength(100);
    expect(initial.page.items[0]!.visible_run_count).toBe(101); expect(initial.signals.size).toBe(101);
    const hidden = initial.page.items[0]!.runs[0]!.run_id;
    const other = randomUUID();
    await db.pool.query(`INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at)
      VALUES($1,'Other','active',$2,'system',now(),now())`,[other,`${other}@test.invalid`]);
    await db.pool.query(`UPDATE space_memberships SET role='member' WHERE user_id=$1`,[user]);
    await db.pool.query(`UPDATE runs SET owner_user_id=$2,visibility='private' WHERE id=$1`,[hidden,other]);
    const next = await readAttentionSnapshot(db.pool,user);
    expect(next.page.items[0]!.visible_run_count).toBe(100); expect(next.signals.size).toBe(100);
    expect(next.version).not.toBe(initial.version);
  });

  it('keeps a large HTTP SSE window connected through snapshot, heartbeat and invalidation', async () => {
    for (let index=0;index<51;index++) await seedAttentionRun(db.pool,{space,owner:user});
    __setAuthIdentityForTests({spaceId:space,userId:user});
    const app = buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[streamingModule]);
    const controller = new AbortController(); let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const url = await app.listen({host:'127.0.0.1',port:0});
      const response = await fetch(`${url}/api/v1/me/agent-attention/stream`,{signal:controller.signal});
      reader = response.body!.getReader();
      let pending=''; const decoder=new TextDecoder();
      const nextFrame=async()=>{
        while (!pending.includes('\n\n')) {
          const chunk=await reader!.read(); expect(chunk.done,'healthy pressured stream must stay open').toBe(false);
          pending+=decoder.decode(chunk.value,{stream:true});
        }
        const end=pending.indexOf('\n\n'), wire=pending.slice(0,end); pending=pending.slice(end+2);
        return {wire,frame:AgentAttentionStreamFrameSchema.parse(JSON.parse(wire.split('data: ')[1]!))};
      };
      const first=await nextFrame(); expect(first.frame.type).toBe('attention.snapshot');
      expect(first.frame.page?.items).toHaveLength(50); expect(Buffer.byteLength(first.wire)).toBeGreaterThan(70000);
      const heartbeat=await nextFrame(); expect(heartbeat.frame.type).toBe('attention.heartbeat');
      await seedAttentionRun(db.pool,{space,owner:user,status:'running'});
      const changed=await nextFrame(); expect(changed.frame.type).toBe('attention.invalidation'); expect(changed.frame.seq).toBe(3);
      expect(changed.frame.counts?.working).toBe(1); expect(changed.frame.page).toBeNull();
    } finally {controller.abort(); await reader?.cancel().catch(()=>{}); await app.close()}
  });

  it('sends two connections of one viewer the changed rows alone, and nothing once the membership is gone', async () => {
    const runs = [];
    for (let index=0;index<20;index++) runs.push(await seedAttentionRun(db.pool,{space,owner:user,status:'running'}));
    __setAuthIdentityForTests({spaceId:space,userId:user});
    const app = buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[streamingModule]);
    const controller = new AbortController();
    try {
      const url = await app.listen({host:'127.0.0.1',port:0});
      const open = async () => {
        const response = await fetch(`${url}/api/v1/me/agent-attention/stream`,{signal:controller.signal,headers:{'x-rainver-attention-changes':'1'}});
        const reader = response.body!.getReader(), decoder = new TextDecoder(); let pending = '';
        return async () => {
          while (!pending.includes('\n\n')) pending += decoder.decode((await reader.read()).value,{stream:true});
          const end = pending.indexOf('\n\n'), wire = pending.slice(0,end); pending = pending.slice(end+2);
          return {bytes:Buffer.byteLength(wire),frame:AgentAttentionStreamFrameSchema.parse(JSON.parse(wire.split('data: ')[1]!))};
        };
      };
      const streams = [await open(), await open()];
      const whole = await Promise.all(streams.map(next=>next()));
      for (const {frame} of whole) { expect(frame.page!.items).toHaveLength(20); expect(frame).not.toHaveProperty('order'); }
      await db.pool.query("UPDATE runs SET status='waiting_for_review' WHERE id=$1",[runs[7]]);
      for (const [index,{bytes,frame}] of (await Promise.all(streams.map(next=>next()))).entries()) {
        expect(frame).toMatchObject({type:'attention.invalidation',seq:2});
        expect(frame.page!.items.map(item=>item.identity.source_id)).toEqual([runs[7]]);
        expect(frame.order).toHaveLength(20); expect(bytes).toBeLessThan(whole[index]!.bytes/3);
      }
      await db.pool.query(`UPDATE space_memberships SET status='revoked' WHERE user_id=$1`,[user]);
      for (const {frame} of await Promise.all(streams.map(next=>next()))) expect(frame).toMatchObject({page:{items:[]},order:[],unread_count:0});
    } finally {controller.abort(); await app.close()}
  });

  const directSession = async (runIds: string[]) => {
    const session = randomUUID();
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,status,created_at,updated_at) VALUES($1,$2,$3,'active',now(),now())`, [session,space,user]);
    await db.pool.query(`UPDATE runs SET session_id=$1 WHERE id=ANY($2::varchar[])`, [session,runIds]);
    return session;
  };

  it('keeps every frame and child page within the wire caps and pages through every subject', async () => {
    // 120 Runs, each with its own result and pending proposal: 240 subjects, 120 reasons.
    const id = await seedAttentionRun(db.pool, { space, owner: user });
    const session = await directSession([id]);
    await db.pool.query(`INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,created_at,updated_at,execution_kind,ended_at,session_id)
      SELECT gen_random_uuid(),space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,created_at,updated_at,execution_kind,ended_at-g*interval '1 second',session_id
      FROM runs CROSS JOIN generate_series(1,119) g WHERE id=$1`, [id]);
    await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,ended_at,created_at,updated_at)
      SELECT gen_random_uuid(),space_id,id,1,status,ended_at,created_at,updated_at FROM runs WHERE session_id=$1 AND id<>$2`, [session,id]);
    const turns = (await db.pool.query<{ id: string }>('SELECT id FROM runs WHERE session_id=$1', [session])).rows.map(row => row.id);
    await seedFailedTurns(db.pool, { space, session, user, runs: turns });
    await db.pool.query(`INSERT INTO proposals(id,space_id,created_by_run_id,proposal_type,status,risk_level,urgency,title,payload_json,owner_user_id,created_at,updated_at)
      SELECT gen_random_uuid(),space_id,id,'memory_create','pending','low','normal','Review change','{}',owner_user_id,now(),now() FROM runs WHERE session_id=$1`, [session]);
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const response = await app.inject({ method: 'GET', url: '/api/v1/me/agent-attention/snapshot' });
      expect(response.statusCode, response.body).toBe(200);
      const frame = AgentAttentionStreamFrameSchema.parse(response.json());
      expect(frame.page!.items[0]!.visible_run_count).toBe(120);
      AgentAttentionStreamFrameSchema.parse(attentionFrame(await readAttentionSnapshot(db.pool, user), 1));
      const runs = new Set<string>(), subjects = new Set<string>(), reasons = new Set<string>();
      let cursor: string | null = '', pages = 0;
      while (cursor !== null) {
        const page = await app.inject({ method: 'GET', url: `/api/v1/me/agent-attention/item?space_id=${space}&kind=session&source_id=${session}${cursor ? `&runs_cursor=${cursor}` : ''}` });
        expect(page.statusCode, page.body).toBe(200);
        const item: AgentWorkItem = AgentWorkItemSchema.parse(page.json());
        for (const run of item.runs) runs.add(run.run_id);
        for (const reason of item.reasons) reasons.add(JSON.stringify(reason));
        for (const state of item.read_states) {
          subjects.add(JSON.stringify(state.subject));
          // A subject never arrives before its Run.
          if (state.subject.kind === 'run_result') expect(runs.has(state.subject.run_id)).toBe(true);
        }
        cursor = item.runs_next_cursor; pages++;
      }
      expect(pages).toBeGreaterThan(2);
      expect([runs.size, subjects.size, reasons.size]).toEqual([120, 240, 120]);
    } finally { await app.close() }
  });

  it('announces only genuinely new revisions when old work re-enters the personal window', async () => {
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const first = await seedAttentionRun(db.pool, { space, owner: user, now: old });
    const second = await seedAttentionRun(db.pool, { space, owner: user, now: old });
    const sessionA = await directSession([first]), sessionB = await directSession([second]);
    await seedReplies(db.pool, [first, second]);
    const before = await readAttentionSnapshot(db.pool, user);
    // Both ended and read (older than the enablement baseline) and expired from the window.
    expect(before.page.items).toEqual([]); expect(before.signals.size).toBe(2);
    const next = await seedAttentionRun(db.pool, { space, owner: user });
    await db.pool.query('UPDATE runs SET session_id=$2 WHERE id=$1', [next,sessionA]);
    await seedReplies(db.pool, [next]);
    const resumed = await readAttentionSnapshot(db.pool, user);
    expect(resumed.page.items.map(item => item.identity.source_id)).toEqual([sessionA]);
    const announced = attentionFrame(resumed, 2, before);
    expect(announced.notices).toEqual([expect.objectContaining({ kind: 'finished', work_key: resumed.page.items[0]!.work_key })]);
    // Manual unread from History restores reading state without manufacturing an event.
    const history = (await loadWorks(db.pool, user)).find(item => item.identity.source_id === sessionB)!;
    await changeReadState(db.pool, user, { identity: history.identity, space_id: space, subject: history.read_states[0]!.subject, state_version: 0, action: 'unread' });
    const unread = await readAttentionSnapshot(db.pool, user);
    expect(unread.page.items.map(item => item.identity.source_id).sort()).toEqual([sessionA, sessionB].sort());
    expect(attentionFrame(unread, 3, resumed)).toMatchObject({ type: 'attention.invalidation', notices: [] });
  });

  it('keeps an archived conversation\'s read reply read and silent', async () => {
    const id = await seedAttentionRun(db.pool, { space, owner: user });
    const session = await directSession([id]), message = randomUUID();
    const { agent_id: agent } = (await db.pool.query('SELECT agent_id FROM runs WHERE id=$1', [id])).rows[0]!;
    await db.pool.query(`UPDATE sessions SET agent_id=$2 WHERE id=$1`, [session,agent]);
    await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
      VALUES($1,$2,$3,$4,'assistant','Done.','{}',1,'/',$5,now())`, [message,space,session,agent,id]);
    await db.pool.query('UPDATE sessions SET head_message_id=$2 WHERE id=$1', [session,message]);
    expect((await readAttentionSnapshot(db.pool, user)).unread_count).toBe(1);
    expect((await recordViews(db.pool, user, { space_id: space, session_id: session, message_ids: [message] })).read_count).toBe(1);
    const read = await readAttentionSnapshot(db.pool, user);
    expect(read.unread_count).toBe(0);
    await db.pool.query(`UPDATE sessions SET status='archived' WHERE id=$1`, [session]);
    const archived = await readAttentionSnapshot(db.pool, user);
    // The reply falls back to a Run result under a `run` identity; it is the same, already-read reply.
    const [work] = await loadWorks(db.pool, user);
    expect(work).toMatchObject({ identity: { kind: 'run', source_id: id }, unread: false, read_states: [{ subject: { kind: 'run_result', run_id: id }, unread: false }] });
    expect(archived.unread_count).toBe(0); expect(archived.page.counts.recently_finished).toBe(0);
    expect(attentionFrame(archived, 2, read).notices).toEqual([]);
  });

});
