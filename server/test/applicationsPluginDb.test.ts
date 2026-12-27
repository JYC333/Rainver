import {calendarModule} from '../src/modules/calendar/index.js';
import {READER_MAX_NODES} from "@rainver/reader-document";
import {persistRunContextTaint} from '../src/modules/runs/contextTaint.js';
import {outboundGuard} from '../src/modules/sources/outboundUrlSafety.js';
import {SourceExtractionWorker} from '../src/modules/sources/extractionWorker.js';
import {publicAddressGuard} from './support/outboundGuard.js';
import {OperationalAlertService} from '../src/modules/notifications/operationalAlerts.js';
import {seedPhdSearchRuntime} from './support/phdSearchRuntime.js';
import {PgRouteDecisionRepository} from '../src/modules/routing/repository.js';
import {activityModule} from '../src/modules/activity/index.js';
import { runTool as callRunTool } from "./support/runTool.js";
import {randomUUID} from 'node:crypto';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {BROWSER_PAGE_READ,type RainverPlugin} from '@rainver/protocol';
import {BUILT_IN_PLUGINS} from '../src/modules/plugins/builtInPlugins.js';
import { createPluginHost } from "../src/composition/pluginHost.js";
import type { PluginHost } from "../src/modules/plugins/host/index.js";
import {migrateOperationPlugin} from '../src/modules/plugins/operationMigrations.js';
import {pluginServiceFor} from '../src/modules/plugins/service.js';
import {getOfficialPlugin} from '../src/modules/plugins/registry.js';
import {withTransaction} from '../src/db/tx.js';
import { loadRuntimeConfig as loadConfig } from './support/runtimeConfig.js';
import {useTestDatabase} from './support/testDatabase.js';
import {seedAgentWithVersion, seedRun, seedSpaceOwnerProject} from './support/domainSeeds.js';
import {seedTestModelProvider} from './support/providerTaskFixture.js';
import {PgProjectAgentRepository} from '../src/modules/projects/projectAgents.js';
import {getProjectUpdates} from '../src/modules/projectWork/updatesReadModel.js';
import {ProjectOverviewService} from '../src/modules/projects/overviewService.js';
import {registerAutomationsProjectIntegration} from '../src/modules/automations/projectIntegration.js';
import {contentDecisionFromDb} from '../src/modules/access/contentAccessQuery.js';
import {buildModuleServer} from './support/moduleServer.js';
import {systemActionsModule} from '../src/modules/systemActions/index.js';
import { runsModule } from "../src/modules/runs/routeModule.js";
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {listMonitoringStatus} from '../src/modules/monitoringStatus/monitoringStatusTool.js';
import {CliAgentToolTransport} from '../src/modules/runs/cliToolTransport.js';
import {PgRunToolIdentityRepository} from '../src/modules/runs/runToolIdentityRepository.js';
import {PgRunRepository, type AgentRunRecord} from '../src/modules/runs/repository.js';
import {PgJobQueueRepository} from '../src/modules/jobs/repository.js';
import {sessionActor} from '../src/modules/systemActions/operations/actor.js';
import {operationalAlertTargets} from '../src/modules/notifications/operationalAlertTarget.js';
import {requestOfficialCheck,scanPhdSearchSchedules} from '../src/modules/plugins/phdSearchSchedule.js';
import {scanPhdApplicationReminders} from '../src/modules/plugins/phdApplicationReminders.js';
import type {OperationToolResponse} from '../src/modules/systemActions/operations/agentResult.js';
import {pruneOperationRequests} from '../src/modules/systemActions/operations/retention.js';
import {registerTasksProjectIntegration} from '../src/modules/tasks/projectIntegration.js';
import {PgTaskRepository} from '../src/modules/tasks/repository.js';
import {lockSourceRetrievalReleaseBatch, sourceRetrievalReleaseProjects} from '../src/modules/sources/retrievalReleaseLocks.js';
import {loadProjectChatActionPreviews} from '../src/modules/agents/projectChatActionPreviews.js';
import {pluginRoleAgentRefusal} from '../src/modules/plugins/agentRoleAdmission.js';
import {ConversationExecutionContextService} from '../src/modules/sessions/executionContextService.js';
import {RoomService} from '../src/modules/rooms/service.js';
import {RoomRosterService} from '../src/modules/rooms/rosterService.js';
import {pluginToolPins} from '../src/modules/plugins/dataAccess.js';

async function enableWechatForProject(db: { query: typeof import('pg').Pool.prototype.query }, spaceId: string, projectId: string, userId: string) {
  // Queue admission only. Connector transport and encrypted binding are covered
  // by projectNotificationsDb.test.ts.
  await db.query(`INSERT INTO personal_notification_connectors (user_id, channel, generation, secret_ref, ready)
    VALUES ($1, 'wechat', $2, 'test-binding', true)`, [userId, randomUUID()]);
  await db.query(`INSERT INTO project_notification_preferences (project_id, space_id, user_id, wechat_enabled)
    VALUES ($1, $2, $3, true)`, [projectId, spaceId, userId]);
}

/**
 * The bundled application management package (`plugins/official/phd_application`,
 * PhD first track) as shipped: the compiled artifact admitted by the package
 * loader, installed by the offline installer, reached through the real P1 HTTP
 * and Agent tool entries on real PostgreSQL.
 */
const db = useTestDatabase(import.meta.filename);
const pid = 'phd_application';
const opId = (name: string) => name.startsWith('task.') || name.startsWith('knowledge.') || name.startsWith('project.reading.') ? name : `plugin.${pid}.${name}`;
const plugin = BUILT_IN_PLUGINS.find(p => p.id === pid) as RainverPlugin;
let host: PluginHost, space: string, owner: string, writer: string, viewer: string, projectA: string, projectB: string, config: ReturnType<typeof loadConfig>, app: ReturnType<typeof buildModuleServer>;

beforeAll(async () => {
  if (!db.available) return;
  expect(plugin?.operationManifest, 'build the official plugins first (server/scripts/build-official-plugins.mjs)').toBeTruthy();
  await migrateOperationPlugin(db.pool, plugin);
});
async function addPerson(user: string, projectRole: 'member' | 'viewer' | null) {
  await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source) VALUES ($1,'Person','active',now(),now(),lower(gen_random_uuid()::text||'@test.invalid'),'system')`, [user]);
  await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'member','active',now(),now())`, [randomUUID(), space, user]);
  if (projectRole) await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,'active',now(),now())`, [randomUUID(), space, projectA, user, projectRole]);
}
beforeEach(async () => {
  if (!db.available) return;
  space = randomUUID(); owner = randomUUID(); writer = randomUUID(); viewer = randomUUID(); projectA = randomUUID(); projectB = randomUUID();
  await seedSpaceOwnerProject(db.pool, {space, owner, project: projectA, spaceType: 'team'});
  await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Second','active',now(),now())`, [projectB, space, owner]);
  await addPerson(writer, 'member');
  await addPerson(viewer, 'viewer');
  config = loadConfig({SERVER_DATABASE_URL: db.connectionUri});
  app = buildModuleServer(config, [systemActionsModule, runsModule, activityModule, calendarModule]);
  host = createPluginHost([plugin]);
  host.activate(app, config);
  await app.ready();
  await withTransaction(db.pool, tx => pluginServiceFor(config).enablePlugin(tx, pid, space, owner, {}));
  as(owner);
});
afterEach(async () => { __setAuthIdentityForTests(null); await app?.close(); });
const as = (user: string) => __setAuthIdentityForTests({spaceId: space, userId: user});
const action = (id: string, payload: Record<string, unknown>, key: string = randomUUID()) => app.inject({method: 'POST', url: `/api/v1/actions/${id}`, headers: {'idempotency-key': key}, payload});
const query = (id: string, input: Record<string, unknown>) => app.inject({method: 'GET', url: `/api/v1/queries/${id}?input=${encodeURIComponent(JSON.stringify(input))}`});
const command = (name: string, input: Record<string, unknown>, project = projectA) => action(opId(name), {project_id: project, ...input});
const read = (name: string, input: Record<string, unknown> = {}, project = projectA) => query(opId(name), {project_id: project, ...input});
const ok = async <T = any>(response: Promise<{statusCode: number; body: string; json(): any}>): Promise<T> => {
  const r = await response;
  expect(r.statusCode, r.body).toBe(200);
  return r.json().data as T;
};
const bind = (project: string) => ok(action('official_plugin.project_binding.bind', {plugin_id: pid, project_id: project}));
const future = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const rows = async (table: string) => (await db.pool.query(`SELECT * FROM plugin_phd_application.${table} WHERE space_id=$1 ORDER BY created_at,id`, [space])).rows;
async function agentRun(user: string, project: string | null, tools: string[], session: string | null = null, existing?: {id: string; version_id: string}) {
  const runId = randomUUID();
  await seedRun(db.pool, {id: runId, space, owner: user, agent: existing?.id ?? randomUUID(), version: existing?.version_id ?? randomUUID(), existingAgent: !!existing});
  const grants = tools.map(t => ({action_id: opId(t), approval_behavior: 'none' as const, side_effecting: true}));
  await db.pool.query(`UPDATE runs SET status='running',trigger_origin='manual',instructed_by_user_id=$2,owner_user_id=$2,visibility='private',project_id=$3,permission_snapshot_json=$4::jsonb,session_id=$5 WHERE id=$1`,
    [runId, user, project, JSON.stringify({tool_grants: grants, plugin_tool_pins: pluginToolPins(config, grants)}), session]);
  await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,created_at,updated_at) VALUES ($1,$2,$3,1,'running',now(),now())`, [randomUUID(), space, runId]);
  return runId;
}
const agentCall = async (runId: string, name: string, args: Record<string, unknown>) => {
  const run = (await db.pool.query<AgentRunRecord>('SELECT * FROM runs WHERE id=$1', [runId])).rows[0]!;
  return (await new CliAgentToolTransport(config, {actionEventSink: async () => {}}).call(run, {id: randomUUID(), name: opId(name), arguments: args})) as OperationToolResponse;
};
async function readOriginal(runId: string, item: string, snapshot: string, limit?: number) {
  const run = (await db.pool.query<AgentRunRecord>('SELECT * FROM runs WHERE id=$1', [runId])).rows[0]!;
  return await new CliAgentToolTransport(config).call(run, {
    id: randomUUID(), name: 'project.reading.read', arguments: {item_id: item, snapshot_id: snapshot, limit},
  }) as {ok: boolean; original_evidence?: {ref: string; url: string; captured_at: string}};
}

async function publicReadFixture(runId: string, requested: string, destination: string, text: string) {
  const identity = new PgRunToolIdentityRepository(db.pool);
  const launch = randomUUID();
  await db.pool.query("UPDATE run_attempts SET launch_id=$2 WHERE run_id=$1 AND status='running'", [runId, launch]);
  const token = await identity.issue({id: runId, space_id: space}, 60_000, null, launch);
  const call = (name: string, args: object) => callRunTool(config, runId, token, name, args);
  const pin = vi.spyOn(outboundGuard, 'pin').mockImplementation(publicAddressGuard.pin);
  const fetch = vi.spyOn(globalThis, 'fetch');
  try {
    const tools = await callRunTool(config, runId, token);
    expect(tools.json().tools).toEqual(expect.arrayContaining([expect.objectContaining({name: 'project.reading.read_public'})]));
    for (const unsafe of ['http://127.0.0.1/private', destination + '&access_token=secret', destination + '&x-api-key=hidden', destination + '&client_api_key=hidden', destination + '&rlkey=hidden']) {
      const refused = await call('project.reading.read_public', {url: unsafe});
      expect(refused.json()).toMatchObject({ok: false});
    }
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(new Response(null, {status: 302, headers: {location: 'https://example.edu/private?sig=secret'}}));
    expect((await call('project.reading.read_public', {url: requested})).json()).toMatchObject({ok: false});
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockClear()
      .mockResolvedValueOnce(new Response(null, {status: 302, headers: {location: destination}}))
      .mockResolvedValueOnce(new Response(text, {headers: {'content-type': 'text/html'}}));
    const response = await call('project.reading.read_public', {url: requested});
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ok: true, original_evidence: {url: destination}});
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([requested, destination]);
    await expectPublicReceipt(runId, response.json());
    return {ref: response.json().original_evidence.ref as string, call, original: response.json()};
  } finally {
    fetch.mockRestore();
    pin.mockRestore();
  }
}

async function expectPublicReceipt(runId: string, original: {
  text: string; requested_url: string; original_evidence: {ref: string; url: string; captured_at: string};
}) {
  const {ref, url, captured_at} = original.original_evidence;
  const events = await db.pool.query(`SELECT metadata_json->'public_original_read' AS receipt FROM run_events
    WHERE run_id=$1 AND event_type='action_completed' AND status='succeeded'
      AND metadata_json->>'action_id'='project.reading.read_public'
      AND metadata_json #>> '{public_original_read,id}'=$2`, [runId, ref]);
  expect(events.rows).toEqual([{receipt: expect.objectContaining({
    id: ref, url, captured_at, requested_url: original.requested_url, text: original.text,
  })}]);
}

async function capturePage(project: string, source: string, text: string, at?: string,
  options: {item?: string; response?: Response} = {}) {
  const item = options.item ?? randomUUID();
  if (!options.item) await db.pool.query(`INSERT INTO source_items
    (id,space_id,project_id,owner_user_id,created_by_user_id,visibility,item_type,title,source_uri,content_state,
     retention_policy,first_seen_at,last_seen_at,created_at,updated_at)
    VALUES($1,$2,$3,$4,$4,'space_shared','external_url','Official page',$5,'metadata_only','full_text',now(),now(),now(),now())`,
  [item, space, project, owner, `${source}/fixture/${item}`]);
  const job = randomUUID();
  await db.pool.query(`INSERT INTO extraction_jobs(id,space_id,source_item_id,job_type,status,metadata_json,created_at)
    VALUES($1,$2,$3,'extract_text','pending','{}',now())`, [job, space, item]);
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, {status: 302, headers: {location: source}}))
    .mockResolvedValueOnce(options.response ?? new Response(text, {headers: {'content-type': 'text/plain'}}));
  try {
    const result = await new SourceExtractionWorker(db.pool, config, publicAddressGuard).runPendingJob(job, space);
    if (options.response && !options.response.ok) {
      expect(result.status).toBe('failed');
      return {item, snapshot: ''};
    }
    expect(result.status).toBe('succeeded');
  } finally { fetch.mockRestore(); }
  const {rows: [row]} = await db.pool.query<{id: string}>(
    "SELECT id FROM source_snapshots WHERE space_id=$1 AND metadata_json->>'job_id'=$2 AND snapshot_type='extracted'", [space, job]);
  expect(row).toBeDefined();
  if (at) await db.pool.query('UPDATE source_snapshots SET captured_at=$2 WHERE id=$1', [row!.id, at]);
  return {item, snapshot: row!.id};
}

type EvidenceFixture = {
  verification?: {
    checked_at: string;
    status?: {state: string; evidence: {excerpt: string}};
    eligibility?: {excerpt: string};
    funding?: {excerpt: string};
    deadline?: {evidence: {excerpt: string}};
    conflicts: {excerpt: string}[];
  };
};
async function proveSearch(run: string, project: string, source: string, results: unknown[]) {
  const byTime = new Map<string, Set<string>>();
  const parsed = results as EvidenceFixture[];
  for (const {verification: v} of parsed) {
    if (!v) continue;
    const excerpts = byTime.get(v.checked_at) ?? new Set();
    for (const quote of [v.status?.evidence, v.eligibility, v.funding, v.deadline?.evidence, ...v.conflicts]) {
      if (quote) excerpts.add(quote.excerpt);
    }
    byTime.set(v.checked_at, excerpts);
  }
  if (!byTime.size) byTime.set(new Date(Date.now() - 1000).toISOString(), new Set(['Official programme page']));
  const refs = new Map<string, string>();
  for (const [at, excerpts] of byTime) {
    const {item, snapshot} = await capturePage(project, source, [...excerpts].join('\n'), at);
    const read = await readOriginal(run, item, snapshot);
    expect(read).toMatchObject({ok: true, original_evidence: {url: source}});
    refs.set(at, read.original_evidence!.ref);
  }
  const evidenced = parsed.map(candidate => {
    const v = candidate.verification;
    if (!v) return candidate;
    const evidence_ref = refs.get(v.checked_at)!;
    const quote = <T extends object>(value: T) => ({...value, evidence_ref});
    return {...candidate, verification: {...v,
      ...(v.status ? {status: {...v.status, evidence: quote(v.status.evidence)}} : {}),
      ...(v.eligibility ? {eligibility: quote(v.eligibility)} : {}),
      ...(v.funding ? {funding: quote(v.funding)} : {}),
      ...(v.deadline ? {deadline: {...v.deadline, evidence: quote(v.deadline.evidence)}} : {}),
      conflicts: v.conflicts.map(quote),
    }};
  });
  return {source_evidence_refs: [...refs.values()], results: evidenced};
}
async function saveEvidence(source: string, results: unknown[]) {
  const run = await agentRun(owner, projectA, ['opportunity_search.save', 'project.reading.read']);
  const evidence = await proveSearch(run, projectA, source, results);
  const response = await agentCall(run, 'opportunity_search.save', {criteria: ['Systems'], sources: [source], coverage_gaps: [], ...evidence});
  expect(response.httpStatus, JSON.stringify(response.body)).toBe(200);
  return response.body.data as {created: number; existing: number; batch_id: string; outcome: string};
}

/** A Room conversation in Project A that every listed person reads. */
async function sharedRoom(users: string[]) {
  const room = randomUUID(), session = randomUUID();
  await db.pool.query(`INSERT INTO rooms (id,space_id,project_id,created_by_user_id,title,status,created_at,updated_at,is_mainline) VALUES ($1,$2,$3,$4,'Pair','active',now(),now(),false)`, [room, space, projectA, users[0]]);
  for (const user of users) await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, room, user]);
  await db.pool.query(`INSERT INTO sessions (id,space_id,room_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, room, projectA]);
  return session;
}
const reason = (r: {json(): any}) => r.json().error?.metadata?.reason;
const proposalStatus = async (id: string) => (await db.pool.query<{status: string}>('SELECT status FROM proposals WHERE id=$1', [id])).rows[0]?.status;
const phd = {institution: 'ETH Zurich', program: 'PhD in Computer Science', department: 'Systems Group', intake: 'Fall 2027', source: {label: 'Department call', url: 'https://example.edu/phd'}};

describe('PhD Application package (PhD track)', () => {
  it('freezes a search, claims one scheduled slot, and saves its results once under live authority', async () => {
    const project = await action('project.create', {name: 'Recurring PhD search', setup: 'phd_application'});
    expect(project.statusCode, project.body).toBe(201);
    const projectId = project.json().data.id as string;
    const source = 'https://example.edu/systems?jobId=SYS1';
    const search = {project_id: projectId, criteria: ['Distributed systems'], sources: [source], coverage_gaps: [], results: []};
    const batch = await ok(action(opId('opportunity_search.save'), search));
    const input = {project_id: projectId, schedule: {batch_id: batch.batch_id, frequency: 'daily', timezone: 'Europe/London'}};
    const configure = () => ok(action(opId('opportunity_schedule.configure'), input));
    const invalid = await action(opId('opportunity_schedule.configure'), {
      ...input, schedule: {...input.schedule, timezone: 'Invalid/Zone'},
    });
    expect(reason(invalid)).toBe('invalid_timezone');
    expect(reason(await action(opId('opportunity_schedule.configure'), input))).toBe('opportunity_search_runtime_unavailable');
    const {rows: [assistant]} = await db.pool.query<{id: string}>(
      "SELECT id FROM agents WHERE space_id=$1 AND source_role_id='phd_application.assistant'", [space]);
    const profile = await seedPhdSearchRuntime(db.pool, space, assistant!.id);
    const configured = await configure();
    expect(configured).toMatchObject({criteria: search.criteria, batch_id: batch.batch_id, frequency: 'daily', timezone: 'Europe/London'});
    expect(await configure()).toEqual(configured);
    const fire = new Date(configured.next_run_at as string);
    await Promise.all([scanPhdSearchSchedules(config, fire), scanPhdSearchSchedules(config, fire)]);
    const scheduled = (await db.pool.query<AgentRunRecord>("SELECT * FROM runs WHERE project_id=$1 AND trigger_origin='automation'", [projectId])).rows;
    expect(scheduled).toHaveLength(1);
    const [run] = scheduled;
    expect(await new PgRunRepository(db.pool, config).checkRunExecutionAuthorization(run!)).toEqual({allowed: true});
    expect((await db.pool.query("SELECT id FROM jobs WHERE job_type='agent_run' AND payload_json->>'run_id'=$1", [run!.id])).rows).toHaveLength(1);
    // Route through the production selector. The model tool calls below use
    // synthetic observations, without starting a vendor runtime or network search.
    const routed = await new PgRouteDecisionRepository(db.pool).routeRun(run!);
    expect(routed.runtime_profile_id).toBe(profile);
    expect(routed.runtime_profile_snapshot_json).toMatchObject({backend_mode: 'runtime_native'});
    expect((await new PgRunRepository(db.pool, config).claimRunExecution({run_id: run!.id, space_id: space,
      started_at: new Date().toISOString()})).outcome).toBe('started');
    const busySlot = new Date((await configure()).next_run_at);
    const failedAdmission = vi.spyOn(PgProjectAgentRepository.prototype, 'projectUsesAgent')
      .mockRejectedValueOnce(new Error('Temporary Project Agent lookup failure'));
    try {
      await expect(scanPhdSearchSchedules(config, busySlot)).rejects.toThrow('PhD search scheduling failed');
    } finally {
      failedAdmission.mockRestore();
    }
    expect(await ok(read('opportunity_schedule.get', {}, projectId))).toMatchObject({
      outcome: 'queued', next_run_at: busySlot.toISOString(),
    });
    const altered = await agentCall(run!.id, 'opportunity_search.save', {...search, criteria: ['Changed']});
    expect(altered.httpStatus, JSON.stringify(altered.body)).toBe(422);
    const quote = {url: source, excerpt: 'Official announcement'};
    const candidate = {institution: 'Example University', title: 'Fully funded Systems PhD', reference: 'SYS1', round: 'Fall 2028',
      source, fit: 'strong', fit_reason: 'Systems', verification: {checked_at: new Date().toISOString(), status: {state: 'open', evidence: quote},
        eligibility: quote, funding: quote, deadline: {kind: 'rolling', evidence: quote}, conflicts: []}};
    expect(await rows('opportunities')).toEqual([]);
    expect((await db.pool.query('SELECT id FROM source_items WHERE project_id=$1', [projectId])).rows).toEqual([]);
    const entry = 'https://jobs.example.edu/redirect?job=SYS1';
    const {ref} = await publicReadFixture(run!.id, entry, source, '<main><h1>Official announcement</h1></main>');
    const official = {...quote, evidence_ref: ref};
    const submission = {...search, sources: [entry], results: [{...candidate, verification: {
      ...candidate.verification, status: {state: 'open', evidence: official}, eligibility: official, funding: official,
      deadline: {kind: 'rolling', evidence: official},
    }}]};
    await enableWechatForProject(db.pool, space, projectId, owner);
    const saved = await agentCall(run!.id, 'opportunity_search.save', submission);
    expect(saved.httpStatus, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).toMatchObject({data: {outcome: 'completed'}});
    expect((await agentCall(run!.id, 'opportunity_search.save', submission)).httpStatus).toBe(409);
    expect(await ok(read('opportunity_schedule.get', {}, projectId))).toMatchObject({outcome: 'saved'});
    await db.pool.query(`UPDATE scheduler_tasks SET state_json=state_json-'last_success'
      WHERE task_type='phd_opportunity_search' AND metadata_json->>'project_id'=$1`, [projectId]);
    expect(await ok(read('opportunity_schedule.get', {}, projectId))).toMatchObject({
      last_success: {at: expect.any(String), new_count: null, coverage_gaps: 0},
    });
    expect((await db.pool.query("SELECT user_id,title FROM activity_records WHERE project_id=$1 AND payload_json->>'alert_kind'='phd_opportunity_update'", [projectId])).rows)
      .toEqual([{user_id: owner, title: 'New PhD opportunities (1)'}]);
    expect((await db.pool.query('SELECT user_id FROM project_notification_deliveries WHERE project_id=$1', [projectId])).rows)
      .toEqual([{user_id: owner}]);
    const inbox = await app.inject({method: 'GET', url: `/api/v1/activity?project_id=${projectId}`});
    expect(inbox.json()).toEqual(expect.arrayContaining([expect.objectContaining({
      title: 'New PhD opportunities (1)',
      target_path: expect.stringMatching(/opportunities\?batch=[a-z0-9-]+$/),
    })]));

    const updates = await getProjectUpdates(db.pool, {spaceId: space, userId: owner}, projectId, null, undefined, config);
    expect(updates.items).toEqual(expect.arrayContaining([expect.objectContaining({
      event_kind: 'opportunity.matched', summary: 'New PhD opportunities (1)', undo: null,
      target_path: expect.stringMatching(/opportunities\?batch=[a-z0-9-]+$/),
    })]));
    await db.pool.query(`INSERT INTO project_members
      (id,space_id,project_id,user_id,role,status,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, projectId, viewer]);
    const viewerUpdates = await getProjectUpdates(db.pool, {spaceId: space, userId: viewer}, projectId, null);
    expect(viewerUpdates.items.some(item => item.event_kind === 'opportunity.matched')).toBe(false);
    registerAutomationsProjectIntegration();
    const overview = await ProjectOverviewService.fromConfig(config).getOverview(
      {spaceId: space, userId: owner}, projectId, 'personal',
    );
    expect(JSON.stringify(overview)).not.toContain('New PhD opportunities (1)');

    const busyCheck = new Date(+busySlot + 60_000);
    await Promise.all([scanPhdSearchSchedules(config, busyCheck), scanPhdSearchSchedules(config, busyCheck)]);
    const advanced = await configure();
    expect(advanced.outcome).toBe('saved');
    expect(Date.parse(advanced.next_run_at)).toBeGreaterThan(busySlot.getTime());
    await scanPhdSearchSchedules(config, new Date(busySlot.valueOf() + 60_000));
    expect((await db.pool.query("SELECT id FROM runs WHERE project_id=$1 AND trigger_origin='automation'", [projectId])).rows).toHaveLength(1);
    const delayedSlot = new Date(advanced.next_run_at);
    const endedAfterSlot = new Date(delayedSlot.valueOf() + 60_000);
    await db.pool.query("UPDATE runs SET status='succeeded', ended_at=$2 WHERE id=$1", [run!.id, endedAfterSlot]);
    await scanPhdSearchSchedules(config, endedAfterSlot);
    expect((await db.pool.query("SELECT id FROM runs WHERE project_id=$1 AND trigger_origin='automation'", [projectId])).rows).toHaveLength(1);
    const enqueueSlot = new Date((await configure()).next_run_at);
    const realEnqueue = PgJobQueueRepository.prototype.enqueue;
    const fault = vi.spyOn(PgJobQueueRepository.prototype, 'enqueue').mockImplementationOnce(async function (this: PgJobQueueRepository, input) {
      await realEnqueue.call(this, input);
      throw new Error('Injected enqueue failure');
    });
    try {
      await expect(scanPhdSearchSchedules(config, enqueueSlot)).rejects.toThrow('PhD search scheduling failed');
    } finally {
      fault.mockRestore();
    }
    expect((await db.pool.query("SELECT id FROM runs WHERE project_id=$1 AND trigger_origin='automation'", [projectId])).rows).toHaveLength(1);
    expect(await ok(read('opportunity_schedule.get', {}, projectId))).toMatchObject({outcome: 'failed'});
    const afterFailure = new Date((await configure()).next_run_at);
    expect(+afterFailure).toBeGreaterThan(+enqueueSlot);
    await scanPhdSearchSchedules(config, afterFailure);
    const newer = (await db.pool.query<AgentRunRecord>("SELECT * FROM runs WHERE project_id=$1 AND trigger_origin='automation' AND id<>$2", [projectId, run!.id])).rows[0]!;
    await ok(action('official_plugin.project_binding.unbind', {plugin_id: pid, project_id: projectId}));
    expect(await new PgRunRepository(db.pool, config).checkRunExecutionAuthorization(newer)).toMatchObject({allowed: false});
    expect((await new PgRunRepository(db.pool, config).claimRunExecution({run_id: newer.id, space_id: space,
      started_at: new Date().toISOString()})).outcome).toBe('authorization_rejected');
    await bind(projectId);
    await db.pool.query("UPDATE runs SET status='failed', ended_at=now() WHERE id=$1", [newer.id]);
    expect(await ok(read('opportunity_schedule.get', {}, projectId))).toMatchObject({outcome: 'queued'});
    await scanPhdSearchSchedules(config, new Date(afterFailure.getTime() + 1000));
    expect(await ok(read('opportunity_schedule.get', {}, projectId))).toMatchObject({
      outcome: 'failed', failure_reason: 'round_ended_without_batch',
    });
    expect((await ok(read('opportunity_search.list', {}, projectId))).items).toHaveLength(2);
    await ok(action(opId('opportunity_schedule.configure'), {project_id: projectId, schedule: null}));
    expect(await new PgRunRepository(db.pool, config).checkRunExecutionAuthorization(newer)).toMatchObject({allowed: false});
    expect(await ok(read('opportunity_schedule.get', {}, projectId))).toMatchObject({status: 'paused', next_run_at: null});
    const resumed = await configure();
    await db.pool.query('UPDATE agent_runtime_profiles SET enabled=false,is_default=false WHERE id=$1', [profile]);
    await scanPhdSearchSchedules(config, new Date(resumed.next_run_at));
    expect(await ok(read('opportunity_schedule.get', {}, projectId))).toMatchObject({
      status: 'paused', next_run_at: null, outcome: 'unavailable',
    });
  });

  it('starts a confirmed exploratory scope without a batch and updates the same schedule under live authority', async () => {
    const project = await action('project.create', {name: 'Managed PhD search', setup: 'phd_application'});
    expect(project.statusCode, project.body).toBe(201);
    const projectId = project.json().data.id as string;
    const schedule = (name: string, input: Record<string, unknown>, key?: string) =>
      action(opId(`opportunity_schedule.${name}`), {project_id: projectId, ...input}, key);
    const get = () => ok(read('opportunity_schedule.get', {}, projectId));
    const {rows: [assistant]} = await db.pool.query<{id: string}>(
      "SELECT id FROM agents WHERE space_id=$1 AND source_role_id='phd_application.assistant'", [space]);
    // A previous case may already have installed the default runtime on the test Server Host.
    await db.pool.query("UPDATE agent_runtime_profiles SET runtime_installation='managed:pending' WHERE agent_id=$1 AND execution_host_id IS NOT NULL", [assistant!.id]);
    expect(await ok(read('opportunity_schedule.readiness', {}, projectId))).toBe('runtime_unavailable');
    await seedPhdSearchRuntime(db.pool, space, assistant!.id);
    expect(await ok(read('opportunity_schedule.readiness', {}, projectId))).toBe('ready');
    const preset = await ok(read('opportunity_schedule.preset', {}, projectId));
    expect(preset.sources[0]).toBe('https://www.ukri.org/');
    expect(preset.sources).toContain('https://euraxess.ec.europa.eu/jobs/search');
    expect((await ok(read('opportunity_search.list', {}, projectId))).items).toEqual([]);
    const selection = {expected_revision: null, scope_kind: 'exploratory', criteria: ['Explore systems', 'Explore security'],
      source_preset: preset.id, frequency: 'weekly', timezone: 'Europe/London'};
    const draft = await ok(read('opportunity_schedule.draft', {criteria: selection.criteria, scope_kind: selection.scope_kind}, projectId));
    const review = new URL(draft.href, 'https://rainver.example');
    expect(JSON.parse(review.searchParams.get('search_plan')!)).toEqual({criteria: selection.criteria, scope_kind: selection.scope_kind});
    const planningRun = await agentRun(owner, projectId, ['opportunity_schedule.draft']);
    expect((await agentCall(planningRun, 'opportunity_schedule.draft', {project_id: projectId,
      criteria: selection.criteria, scope_kind: selection.scope_kind})).httpStatus).toBe(200);
    expect(await get()).toBeNull();
    const key = randomUUID();
    const confirmed = await ok(schedule('confirm', selection, key));
    expect(confirmed).toMatchObject({batch_id: null, status: 'active', scope_kind: 'exploratory', immediate_pending: true});
    expect(await ok(schedule('confirm', selection, key))).toEqual(confirmed);
    expect(reason(await schedule('confirm', selection))).toBe('opportunity_search_schedule_changed');
    const tick = (at: string) => scanPhdSearchSchedules(config, new Date(at));
    const runs = async () => (await db.pool.query<AgentRunRecord>(
      "SELECT * FROM runs WHERE project_id=$1 AND trigger_origin='automation' ORDER BY created_at,id", [projectId])).rows;
    const enqueue = vi.spyOn(PgJobQueueRepository.prototype, 'enqueue').mockRejectedValueOnce(new Error('Temporary queue failure'));
    try {
      await expect(tick(confirmed.next_run_at)).rejects.toThrow('PhD search scheduling failed');
    } finally {
      enqueue.mockRestore();
    }
    expect(await runs()).toHaveLength(0);
    const retry = await get();
    expect(retry).toMatchObject({immediate_pending: true, outcome: 'failed', failure_reason: 'enqueue_failed'});
    expect(Date.parse(retry.next_run_at)).toBeGreaterThan(Date.parse(confirmed.next_run_at));
    await Promise.all([tick(retry.next_run_at), tick(retry.next_run_at)]);
    const [first] = await runs();
    expect(await runs()).toHaveLength(1);
    const repository = new PgRunRepository(db.pool, config);
    await new PgRouteDecisionRepository(db.pool).routeRun(first);
    expect((await repository.claimRunExecution({run_id: first.id, space_id: space, started_at: new Date().toISOString()})).outcome).toBe('started');
    const search = {project_id: projectId, criteria: selection.criteria, scope_kind: 'specific', sources: ['https://example.edu/systems'], coverage_gaps: [], results: []};
    expect((await agentCall(first.id, 'opportunity_search.save', {...search, ...await proveSearch(first.id, projectId, search.sources[0]!, [])})).httpStatus).toBe(200);
    expect(await get()).toMatchObject({last_success: {new_count: 0, coverage_gaps: 0}, consecutive_failures: 0});
    const rowId = async () => (await db.pool.query<{id: string}>(
      "SELECT id FROM scheduler_tasks WHERE task_type='phd_opportunity_search' AND space_id=$1", [space])).rows[0]?.id;
    const scheduleId = await rowId();

    const changed = await ok(schedule('confirm', {...selection, expected_revision: confirmed.revision,
      scope_kind: 'specific', criteria: ['Distributed systems']}));
    expect(await rowId()).toBe(scheduleId);
    expect(await repository.checkRunExecutionAuthorization(first)).toMatchObject({allowed: false, error_code: 'phd_search_revoked'});
    expect((await agentCall(first.id, 'opportunity_search.save', search)).httpStatus).toBeGreaterThanOrEqual(400);
    await tick(changed.next_run_at);
    expect(await runs()).toHaveLength(1);
    expect(await get()).toMatchObject({immediate_pending: true});
    await db.pool.query("UPDATE runs SET status='succeeded',ended_at=now() WHERE id=$1", [first.id]);
    await tick((await get()).next_run_at);
    const [, second] = await runs();
    expect(await runs()).toHaveLength(2);

    // A changed role cannot turn a scheduled Run into an ordinary Room Run.
    await db.pool.query('UPDATE agents SET source_role_id=NULL,source_role_version_id=NULL WHERE id=$1', [assistant!.id]);
    expect(await repository.checkRunExecutionAuthorization(second)).toMatchObject({allowed: false, error_code: 'phd_search_revoked'});
    await db.pool.query("UPDATE agents SET source_role_id='phd_application.assistant',source_role_version_id='fixture' WHERE id=$1", [assistant!.id]);
    const paused = await ok(schedule('control', {action: 'pause', expected_revision: changed.revision}));
    expect(paused).toMatchObject({status: 'paused', next_run_at: null});
    expect(reason(await schedule('control', {action: 'run_now', expected_revision: paused.revision}))).toBe('opportunity_search_paused');
    const resumed = await ok(schedule('control', {action: 'resume', expected_revision: paused.revision}));
    expect(await repository.checkRunExecutionAuthorization(second)).toMatchObject({allowed: false, error_code: 'phd_search_revoked'});
    expect(reason(await schedule('control', {action: 'run_now', expected_revision: resumed.revision}))).toBe('opportunity_search_busy');
    await db.pool.query("UPDATE runs SET status='failed',ended_at=now() WHERE id=$1", [second.id]);
    expect(await get()).toMatchObject({outcome: null, last_success: {new_count: 0, coverage_gaps: 0}});
    const immediate = await ok(schedule('control', {action: 'run_now', expected_revision: resumed.revision}));
    expect(reason(await schedule('control', {action: 'run_now', expected_revision: resumed.revision}))).toBe('opportunity_search_schedule_changed');
    await Promise.all([tick(immediate.next_run_at), tick(immediate.next_run_at)]);
    expect(await runs()).toHaveLength(3);
    const {items: [savedBatch]} = await ok(read('opportunity_search.list', {}, projectId));
    expect(savedBatch).toMatchObject({criteria: selection.criteria, scope_kind: 'exploratory'});
    expect(await ok(read('opportunity_search.get', {batch_id: savedBatch.id}, projectId)))
      .toMatchObject({scope_kind: 'exploratory'});
    expect(reason(await schedule('configure', {schedule: {
      batch_id: savedBatch.id, frequency: 'daily', timezone: 'UTC',
    }}))).toBe('opportunity_search_schedule_changed');
    expect(reason(await schedule('configure', {schedule: null}))).toBe('opportunity_search_schedule_changed');
    expect(await get()).toMatchObject({revision: immediate.revision, status: 'active', batch_id: null, outcome: 'queued'});

    const third = (await runs())[2]!;
    await new PgRouteDecisionRepository(db.pool).routeRun(third);
    expect((await repository.claimRunExecution({run_id: third.id, space_id: space, started_at: new Date().toISOString()})).outcome).toBe('started');
    const replacementInput = {...selection, expected_revision: immediate.revision, criteria: [...selection.criteria].reverse()};
    const replacementKey = randomUUID();
    const replacement = await ok(schedule('confirm', replacementInput, replacementKey));
    expect(replacement.criteria).toEqual([...selection.criteria].reverse());
    expect(replacement.revision).not.toBe(immediate.revision);
    await tick(replacement.next_run_at);
    const firstWait = await get();
    expect(firstWait).toMatchObject({immediate_pending: true, failure_reason: null});
    expect(await ok(schedule('confirm', replacementInput, replacementKey))).toEqual(replacement);
    expect(await ok(schedule('confirm', {...replacementInput, expected_revision: replacement.revision}))).toEqual(firstWait);
    const oldLimit = new Date(Date.parse(replacement.next_run_at) + 10 * 60_000).toISOString();
    const amendedInput = {...replacementInput, expected_revision: replacement.revision, timezone: 'UTC'};
    const amended = await ok(schedule('confirm', amendedInput));
    expect(amended.revision).not.toBe(replacement.revision);
    expect(reason(await schedule('confirm', amendedInput))).toBe('opportunity_search_schedule_changed');
    await Promise.all([tick(oldLimit), tick(oldLimit)]);
    const renewedWait = await get();
    expect(renewedWait).toMatchObject({revision: amended.revision, status: 'active', immediate_pending: true, failure_reason: null});
    expect(renewedWait.next_run_at).toBe(new Date(Date.parse(oldLimit) + 60_000).toISOString());
    const waitLimit = Date.parse(oldLimit) + 10 * 60_000;
    await tick(new Date(waitLimit - 1).toISOString());
    expect(await runs()).toHaveLength(3);
    expect(await get()).toMatchObject({status: 'active', next_run_at: new Date(waitLimit).toISOString()});
    await Promise.all([tick(new Date(waitLimit).toISOString()), tick(new Date(waitLimit).toISOString())]);
    const stalled = await get();
    expect(stalled).toMatchObject({status: 'paused', outcome: 'failed', failure_reason: 'previous_round_stalled',
      immediate_pending: false, consecutive_failures: 1, auto_paused: true, next_run_at: null});
    expect(await runs()).toHaveLength(3);
    expect(await rowId()).toBe(scheduleId);
    expect(reason(await schedule('control', {action: 'resume', expected_revision: stalled.revision})))
      .toBe('opportunity_search_previous_round_stalled');
    expect(reason(await schedule('confirm', {...amendedInput, expected_revision: stalled.revision, frequency: 'daily'})))
      .toBe('opportunity_search_previous_round_stalled');
    expect(await get()).toEqual(stalled);
    expect((await agentCall(third.id, 'opportunity_search.save', {...search, criteria: ['Distributed systems']})).httpStatus).toBeGreaterThanOrEqual(400);
    expect((await db.pool.query("SELECT id FROM activity_records WHERE project_id=$1 AND payload_json->>'search_schedule'='true'", [projectId])).rows)
      .toHaveLength(1);
    expect((await db.pool.query('SELECT id FROM project_notification_deliveries WHERE project_id=$1', [projectId])).rows).toEqual([]);
    const stopped = await ok(action('run.stop', {run_id: third.id}));
    expect(stopped).toMatchObject({run_id: third.id, status: 'cancelling'});
    expect(await repository.getRun(space, third.id)).toMatchObject({status: 'cancelled', ended_at: expect.anything()});
    const recovered = await ok(schedule('control', {action: 'resume', expected_revision: stalled.revision}));
    expect(recovered).toMatchObject({status: 'active', failure_reason: null, consecutive_failures: 0, immediate_pending: true});
    await Promise.all([tick(recovered.next_run_at), tick(recovered.next_run_at)]);
    expect(await runs()).toHaveLength(4);
    expect(await get()).toMatchObject({revision: recovered.revision, outcome: 'queued', immediate_pending: false});
    expect((await ok(read('opportunity_search.list', {}, projectId))).items).toHaveLength(1);
    await ok(schedule('control', {action: 'pause', expected_revision: recovered.revision}));
  });

  it('runs first and manual discovery despite failed checks and stops fetching after authority loss',async()=>{
    await bind(projectA);
    const assistant=randomUUID();
    await seedAgentWithVersion(db.pool,{space,owner,agent:assistant,version:randomUUID()});
    await db.pool.query("UPDATE agents SET source_role_id='phd_application.assistant',source_role_version_id='fixture' WHERE id=$1",[assistant]);
    await new PgProjectAgentRepository(db.pool).upsertActive({spaceId:space,projectId:projectA,agentId:assistant,userId:owner});
    await seedPhdSearchRuntime(db.pool,space,assistant);
    const plan=await ok(command('opportunity_schedule.confirm',{expected_revision:null,criteria:['Systems'],scope_kind:'specific',
      source_preset:'uk_then_europe',frequency:'weekly',timezone:'UTC',watch_urls:['https://example.edu/official']}));
    const pin=vi.spyOn(outboundGuard,'pin').mockImplementation(publicAddressGuard.pin);
    const fetch=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(new Response(null,{status:403}))
      .mockRejectedValue(new DOMException('Timeout','TimeoutError'));
    try {
      await scanPhdSearchSchedules(config,new Date(plan.next_run_at));
      const finish=()=>db.pool.query("UPDATE runs SET status='failed',ended_at=now() WHERE project_id=$1 AND trigger_origin='automation' AND ended_at IS NULL",[projectA]);
      expect((await finish()).rowCount).toBe(1);
      const manual=await ok(command('opportunity_schedule.control',{action:'run_now',expected_revision:plan.revision}));
      const {application_id} = await ok(command('application.create', {...phd, checklist: 'empty'}));
      await requestOfficialCheck(db.pool, sessionActor({spaceId: space, userId: owner}), projectA, application_id, null);
      await scanPhdSearchSchedules(config,new Date(manual.next_run_at));
      expect((await finish()).rowCount).toBe(1);
      await db.pool.query("UPDATE agents SET source_role_id=NULL,source_role_version_id=NULL WHERE id=$1",[assistant]);
      await scanPhdSearchSchedules(config,new Date(Date.parse(manual.next_run_at)+30*60000));
      const lost = await ok(read('opportunity_schedule.get'));
      expect(lost).toMatchObject({status:'paused',failure_reason:'authority_lost'});
      expect(fetch).toHaveBeenCalledTimes(2);
      await db.pool.query("UPDATE agents SET source_role_id='phd_application.assistant',source_role_version_id='fixture' WHERE id=$1", [assistant]);
      const replacement = await ok(command('opportunity_schedule.confirm', {expected_revision: lost.revision, criteria: ['New scope'],
        scope_kind: 'specific', source_preset: 'uk_then_europe', frequency: 'weekly', timezone: 'UTC', watch_urls: plan.watch_urls}));
      await scanPhdSearchSchedules(config, new Date(replacement.next_run_at));
      const live = (await db.pool.query("SELECT state_json FROM scheduler_tasks WHERE task_type='phd_opportunity_search' AND space_id=$1", [space])).rows[0];
      expect(live.state_json.outcome).toBe('queued');
      expect(live.state_json.investigations).toBeUndefined();
      await ok(command('opportunity_schedule.control', {action: 'pause', expected_revision: replacement.revision}));
    } finally {fetch.mockRestore();pin.mockRestore();}
  });

  it('keeps discovery independent of unchanged and unavailable official pages', async () => {
    await bind(projectA);
    const assistant = randomUUID();
    await seedAgentWithVersion(db.pool,{space,owner,agent:assistant,version:randomUUID()});
    await db.pool.query("UPDATE agents SET source_role_id='phd_application.assistant',source_role_version_id='fixture' WHERE id=$1",[assistant]);
    await new PgProjectAgentRepository(db.pool).upsertActive({spaceId:space,projectId:projectA,agentId:assistant,userId:owner});
    await seedPhdSearchRuntime(db.pool,space,assistant);
    const url = 'https://example.edu/apply';
    const input = {expected_revision:null,criteria:['Systems'],scope_kind:'specific',source_preset:'uk_then_europe',
      frequency:'daily',timezone:'America/New_York'};
    expect(reason(await command('opportunity_schedule.confirm',{...input,watch_urls:[url+'?token=private']}))).toBe('invalid_public_page');
    const plan = await ok(command('opportunity_schedule.confirm',{...input,watch_urls:[url]}));
    expect(plan.watch_urls).toEqual([url]);
    const {application_id} = await ok(command('application.create',{...phd,checklist:'empty'}));
    await requestOfficialCheck(db.pool,sessionActor({spaceId:space,userId:owner}),projectA,application_id,application_id);
    const page = (text:string) => new Response('<main><h1>'+text+'</h1></main>',{headers:{'content-type':'text/html'}});
    const scan = async (now:Date,response:Response) => {
      const pin = vi.spyOn(outboundGuard,'pin').mockImplementation(publicAddressGuard.pin);
      const fetch = vi.spyOn(globalThis,'fetch').mockResolvedValue(response);
      try { await scanPhdSearchSchedules(config,now); }
      finally {
        const calls = fetch.mock.calls.map(([address])=>address);
        fetch.mockRestore();
        pin.mockRestore();
        expect(calls).toEqual([url]);
      }
    };
    const slot = async () => new Date((await ok(read('opportunity_schedule.get'))).next_run_at);
    const count = async () => (await db.pool.query("SELECT id FROM runs WHERE project_id=$1 AND trigger_origin='automation'",[projectA])).rowCount;
    try {
      await scan(new Date(plan.next_run_at),page('Applications open'));
      expect(await count()).toBe(1);
      const queued = async () => (await db.pool.query<AgentRunRecord>("SELECT * FROM runs WHERE project_id=$1 AND trigger_origin='automation' AND ended_at IS NULL",[projectA])).rows[0]!;
      const crashed = await queued();
      await requestOfficialCheck(db.pool,sessionActor({spaceId:space,userId:owner}),projectA,application_id,null);
      await db.pool.query("UPDATE runs SET status='failed',ended_at=now() WHERE id=$1",[crashed.id]);
      const reconcile = new Date(Date.now()+1000);
      await scan(reconcile,page('Applications open'));
      expect((await slot()).getTime()).toBe(reconcile.getTime()+300000);
      await scan(await slot(),page('Applications open'));
      const run = await queued();
      expect(JSON.stringify(run)).not.toContain('found no page changes');
      await new PgRouteDecisionRepository(db.pool).routeRun(run);
      expect((await new PgRunRepository(db.pool,config).claimRunExecution({run_id:run.id,space_id:space,started_at:plan.next_run_at})).outcome).toBe('started');
      const {ref} = await publicReadFixture(run.id,url,url+'?round=2027','<main><h1>Applications open</h1></main>');
      const result = await agentCall(run.id,'opportunity_search.save',{project_id:projectA,criteria:input.criteria,
        sources:[url],coverage_gaps:[],results:[],source_evidence_refs:[ref]});
      expect(result.body).toMatchObject({data:{outcome:'completed'}});
      const linked = (await db.pool.query("SELECT * FROM activity_records WHERE project_id=$1 AND payload_json->>'related_application_id'=$2",[projectA,application_id])).rows;
      expect(linked).toHaveLength(2);
      expect(linked.find(row=>row.payload_json.item_id).payload_json.item_id).toBe(application_id);
      const targets = await operationalAlertTargets(db.pool,config,{spaceId:space,userId:owner},linked);
      expect(targets.get(linked[0])).toContain('opportunities?batch='+linked[0].payload_json.batch_id);
      await db.pool.query("UPDATE runs SET status='succeeded',ended_at=now() WHERE id=$1",[run.id]);
      await scan(await slot(),page('Applications open'));
      expect(await count()).toBe(3);
      const finish = () => db.pool.query("UPDATE runs SET status='failed',ended_at=now() WHERE project_id=$1 AND ended_at IS NULL",[projectA]);
      await finish();
      const retry = await slot();
      await scan(retry,new Response(null,{status:503}));
      expect(await count()).toBe(4);
      const upcoming = await slot();
      expect(upcoming.getTime()).toBeGreaterThan(retry.getTime());
      await finish();
      await scan(new Date(retry.getTime()+5*60000),new Response(null,{status:403}));
      await scan(new Date(retry.getTime()+30*60000),new Response(''));
      expect(await slot()).toEqual(upcoming);
      expect(await count()).toBe(4);
      expect((await db.pool.query("SELECT id FROM activity_records WHERE project_id=$1 AND title='Official page check incomplete'",[projectA])).rows).toHaveLength(1);
      await scan(upcoming,page('New funding deadline'));
      expect(await count()).toBe(5);
    } finally {
      await ok(command('opportunity_schedule.control',{action:'pause',expected_revision:plan.revision}));
    }
  });

  async function setupInvestigationMonitor() {
    await bind(projectA);
    const agent = randomUUID();
    await seedAgentWithVersion(db.pool,{space,owner,agent,version:randomUUID()});
    await db.pool.query("UPDATE agents SET source_role_id='phd_application.assistant',source_role_version_id='fixture' WHERE id=$1",[agent]);
    await new PgProjectAgentRepository(db.pool).upsertActive({spaceId:space,projectId:projectA,agentId:agent,userId:owner});
    await seedPhdSearchRuntime(db.pool,space,agent);
    return agent;
  }

  it.each(['active', 'paused'])('requeues only private targets under the edited %s monitor', async status => {
    const agent = await setupInvestigationMonitor();
    const actor = sessionActor({spaceId: space, userId: owner});
    const {application_id: application} = await ok(command('application.create', {...phd, checklist: 'empty'}));
    const request = (item: string | null) => requestOfficialCheck(db.pool, actor, projectA, application, item);
    const oldUrl = 'https://example.edu/old';
    const newUrl = 'https://example.edu/new';
    const selection = {criteria: ['Old scope'], scope_kind: 'specific', source_preset: 'uk_then_europe',
      frequency: 'weekly', timezone: 'UTC', watch_urls: [oldUrl]};
    const plan = await ok(command('opportunity_schedule.confirm', {...selection, expected_revision: null}));
    const scan = (at: string) => scanPhdSearchSchedules(config, new Date(at));
    const runs = async () => (await db.pool.query<AgentRunRecord>('SELECT * FROM runs WHERE agent_id=$1 ORDER BY created_at,id', [agent])).rows;
    const task = async () => (await db.pool.query(
      "SELECT metadata_json,state_json FROM scheduler_tasks WHERE task_type='phd_opportunity_search' AND space_id=$1", [space])).rows[0];
    const pin = vi.spyOn(outboundGuard, 'pin').mockImplementation(publicAddressGuard.pin);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response('<main>Admissions open</main>', {headers: {'content-type': 'text/html'}}));
    try {
      await request(null);
      await request(application);
      await scan(plan.next_run_at);
      const first = (await runs())[0]!;
      const repository = new PgRunRepository(db.pool, config);
      await new PgRouteDecisionRepository(db.pool).routeRun(first);
      expect((await repository.claimRunExecution({run_id: first.id, space_id: space, started_at: plan.next_run_at})).outcome).toBe('started');
      await request(null);
      const {item_id: item} = await ok(command('item.create', {application_id: application, kind: 'supplement',
        label: 'Transcript', due_on: future(2), evidence: 'Admissions'}));
      await request(item);
      const current = status === 'paused'
        ? await ok(command('opportunity_schedule.control', {action: 'pause', expected_revision: plan.revision})) : plan;
      const changed = await ok(command('opportunity_schedule.confirm', {...selection, expected_revision: current.revision,
        criteria: ['New scope'], watch_urls: [newUrl]}));
      expect(changed).toMatchObject({status: 'active', immediate_pending: true});
      expect(changed.revision).not.toBe(current.revision);
      expect(await repository.checkRunExecutionAuthorization(first)).toMatchObject({allowed: false, error_code: 'phd_search_revoked'});
      expect((await agentCall(first.id, 'opportunity_search.save', {project_id: projectA, criteria: selection.criteria,
        sources: [], coverage_gaps: [], results: []})).httpStatus).toBeGreaterThanOrEqual(400);
      expect((await task()).state_json).toEqual({run_id: first.id});
      await scan(changed.next_run_at);
      expect(await runs()).toHaveLength(1);
      expect(fetch).toHaveBeenCalledTimes(1);
      await db.pool.query("UPDATE runs SET status='cancelled',ended_at=now() WHERE id=$1", [first.id]);
      await scan((await ok(read('opportunity_schedule.get'))).next_run_at);
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([oldUrl, newUrl]);
      const rounds = await runs();
      expect(rounds).toHaveLength(2);
      const instruction = rounds[1]!.instruction;
      expect(instruction).toContain('New scope');
      expect(instruction).toContain(newUrl);
      expect(instruction).not.toContain('Old scope');
      expect(instruction).not.toContain(oldUrl);
      expect(instruction).not.toContain(application);
      expect(instruction).not.toContain(item);
      const live = await task();
      expect(live.metadata_json.investigations).toBeUndefined();
      expect(live.state_json.investigations).toHaveLength(3);
      expect(live.state_json.investigations).toEqual(expect.arrayContaining([
        {application, item: null}, {application, item: application}, {application, item},
      ]));
      await ok(command('opportunity_schedule.control', {action: 'pause', expected_revision: changed.revision}));
    } finally { fetch.mockRestore(); pin.mockRestore(); }
  });

  it('cancels pending checks privately when all pages are removed and never restores them on re-adding pages', async () => {
    await setupInvestigationMonitor();
    const input = {criteria: ['Systems'], scope_kind: 'specific', source_preset: 'uk_then_europe', frequency: 'weekly', timezone: 'UTC'};
    const monitor = {...input, watch_urls: ['https://example.edu/doctoral']};
    const plan = await ok(command('opportunity_schedule.confirm', {...monitor, expected_revision: null}));
    const {application_id} = await ok(command('application.create', {...phd, checklist: 'empty'}));
    await requestOfficialCheck(db.pool, sessionActor({spaceId: space, userId: owner}), projectA, application_id, null);
    const removed = await ok(command('opportunity_schedule.confirm', {...input, expected_revision: plan.revision}));
    expect(removed.watch_urls).toBeUndefined();
    const notices = (await db.pool.query("SELECT visibility,user_id,payload_json FROM activity_records WHERE project_id=$1 AND title='Pending application checks cancelled'", [projectA])).rows;
    expect(notices).toEqual([{visibility: 'private', user_id: owner, payload_json: expect.objectContaining({search_schedule: true})}]);
    expect(JSON.stringify(notices)).not.toContain(application_id);
    const replacement = await ok(command('opportunity_schedule.confirm', {...monitor, expected_revision: removed.revision}));
    const row = (await db.pool.query("SELECT metadata_json,state_json FROM scheduler_tasks WHERE task_type='phd_opportunity_search' AND space_id=$1", [space])).rows[0];
    expect(JSON.stringify(row)).not.toContain(application_id);
    await ok(command('opportunity_schedule.control', {action: 'pause', expected_revision: replacement.revision}));
  });

  it('warns once while blocked, bounds investigation retries and resumes the retained work', async () => {
    const agent = await setupInvestigationMonitor();
    const {application_id} = await ok(command('application.create',{...phd,checklist:'empty'}));
    const plan = await ok(command('opportunity_schedule.confirm',{expected_revision:null,criteria:['Systems'],scope_kind:'specific',
      source_preset:'uk_then_europe',frequency:'weekly',timezone:'UTC',watch_urls:['https://example.edu/doctoral']}));
    await requestOfficialCheck(db.pool,sessionActor({spaceId:space,userId:owner}),projectA,application_id,null);
    const pin = vi.spyOn(outboundGuard,'pin').mockImplementation(publicAddressGuard.pin);
    const fetch = vi.spyOn(globalThis,'fetch').mockImplementation(async()=>new Response('<main>Doctoral admissions open</main>',{headers:{'content-type':'text/html'}}));
    const get = () => ok(read('opportunity_schedule.get'));
    const scan = (at:number) => scanPhdSearchSchedules(config,new Date(at));
    const notices = async (title:string) => (await db.pool.query('SELECT id FROM activity_records WHERE project_id=$1 AND title=$2',[projectA,title])).rows;
    try {
      let at = Date.parse(plan.next_run_at);
      for (const minutes of [5,25,0]) {
        await Promise.all([scan(at),scan(at)]);
        if (minutes===5) {
          await scan(at+11*60000);
          await scan(at+12*60000);
          expect(await notices('Application verification delayed')).toHaveLength(1);
          expect(await get()).toMatchObject({status:'active',outcome:'queued'});
          const paused = await ok(command('opportunity_schedule.control',{action:'pause',expected_revision:(await get()).revision}));
          const resumed = await ok(command('opportunity_schedule.control',{action:'resume',expected_revision:paused.revision}));
          expect(resumed.immediate_pending).toBe(true);
          await scan(at+12*60000);
          expect((await db.pool.query("SELECT id FROM runs WHERE agent_id=$1 AND ended_at IS NULL",[agent])).rows).toHaveLength(1);
          await db.pool.query("UPDATE runs SET status='cancelled',ended_at=now() WHERE agent_id=$1 AND ended_at IS NULL",[agent]);
          at+=14*60000;
          await Promise.all([scan(at),scan(at)]);
          const live = (await db.pool.query("SELECT state_json FROM scheduler_tasks WHERE task_type='phd_opportunity_search' AND user_id=$1",[owner])).rows[0];
          expect(live.state_json.investigations).toEqual([{application:application_id,item:null}]);
        }
        const failed = await db.pool.query("UPDATE runs SET status='failed',ended_at=$2 WHERE agent_id=$1 AND ended_at IS NULL",[agent,new Date(at+1000)]);
        expect(failed.rowCount).toBe(1);
        at+=2000;
        await Promise.all([scan(at),scan(at)]);
        const current = await get();
        if (!minutes) {
          expect(current).toMatchObject({status:'paused',auto_paused:true,consecutive_failures:3});
          expect(await notices('PhD opportunity search paused')).toHaveLength(1);
          const resumed=await ok(command('opportunity_schedule.control',{action:'resume',expected_revision:current.revision}));
          expect(resumed.immediate_pending).toBe(true);
          await scan(Date.parse(resumed.next_run_at));
          const live = (await db.pool.query("SELECT state_json FROM scheduler_tasks WHERE task_type='phd_opportunity_search' AND user_id=$1",[owner])).rows[0];
          expect(live.state_json.investigations).toEqual([{application:application_id,item:null}]);
          // This file shares a database. Leave no active monitor to consume a
          // slot in the later global scheduler pagination test.
          await ok(command('opportunity_schedule.control',{action:'pause',expected_revision:resumed.revision}));
          break;
        }
        at+=minutes*60000;
        expect(Date.parse(current.next_run_at)).toBe(at);
        await scan(at-1);
        expect((await get()).outcome).toBe('failed');
      }
    } finally {fetch.mockRestore();pin.mockRestore();}
  });

  it('does not promote a first limited batch after resume or the next enqueue', async () => {
    await bind(projectA);
    const assistant = randomUUID();
    await seedAgentWithVersion(db.pool, {space, owner, agent: assistant, version: randomUUID()});
    await db.pool.query("UPDATE agents SET source_role_id='phd_application.assistant',source_role_version_id='fixture' WHERE id=$1", [assistant]);
    await new PgProjectAgentRepository(db.pool).upsertActive({spaceId: space, projectId: projectA, agentId: assistant, userId: owner});
    await seedPhdSearchRuntime(db.pool, space, assistant);
    const criteria = ['Systems'];
    const state = await ok(command('opportunity_schedule.confirm', {expected_revision: null, criteria, scope_kind: 'specific',
      source_preset: 'uk_then_europe', frequency: 'weekly', timezone: 'UTC'}));
    await scanPhdSearchSchedules(config, new Date(state.next_run_at));
    const repository = new PgRunRepository(db.pool, config);
    const run = (await db.pool.query<AgentRunRecord>("SELECT * FROM runs WHERE project_id=$1 AND trigger_origin='automation'", [projectA])).rows[0]!;
    await new PgRouteDecisionRepository(db.pool).routeRun(run);
    expect((await repository.claimRunExecution({run_id: run.id, space_id: space, started_at: state.next_run_at})).outcome).toBe('started');
    const limited = await agentCall(run.id, 'opportunity_search.save', {
      project_id: projectA, criteria, sources: [], coverage_gaps: [], results: [],
    });
    expect(limited.body).toMatchObject({data: {outcome: 'search_limited'}});
    await db.pool.query("UPDATE runs SET status='succeeded',ended_at=now() WHERE id=$1", [run.id]);
    const get = () => ok(read('opportunity_schedule.get'));
    expect(await get()).toMatchObject({last_success: null, failure_reason: 'search_limited'});
    const paused = await ok(command('opportunity_schedule.control', {action: 'pause', expected_revision: state.revision}));
    const resumed = await ok(command('opportunity_schedule.control', {action: 'resume', expected_revision: paused.revision}));
    expect(resumed).toMatchObject({last_success: null});
    await scanPhdSearchSchedules(config, new Date(resumed.next_run_at));
    expect(await get()).toMatchObject({last_success: null, outcome: 'queued'});
    expect((await rows('opportunity_searches'))).toMatchObject([{evidence: {outcome: 'search_limited'}}]);
    await ok(command('opportunity_schedule.control', {action: 'pause', expected_revision: resumed.revision}));
  });

  it('bounds consecutive failed rounds, retains coverage, and privately links recovery without WeChat', async () => {
    // This Project predates the dedicated PhD setup. Bind its plugin and
    // attach the existing companion just as setup on an ordinary Project does.
    const projectId = projectA;
    const assistant = randomUUID();
    await bind(projectId);
    await seedAgentWithVersion(db.pool, {space, owner, agent: assistant, version: randomUUID()});
    await db.pool.query("UPDATE agents SET source_role_id='phd_application.assistant',source_role_version_id='fixture' WHERE id=$1", [assistant]);
    await new PgProjectAgentRepository(db.pool).upsertActive({spaceId: space, projectId, agentId: assistant, userId: owner});
    await seedPhdSearchRuntime(db.pool, space, assistant);
    const get = () => ok(read('opportunity_schedule.get', {}, projectId));
    const control = (actionName: string, expected_revision: string) => ok(action(opId('opportunity_schedule.control'),
      {project_id: projectId, action: actionName, expected_revision}));
    await enableWechatForProject(db.pool, space, projectId, owner);
    const criteria = ['Funded systems PhDs'];
    let state = await ok(action(opId('opportunity_schedule.confirm'), {
      project_id: projectId, expected_revision: null, criteria, scope_kind: 'specific',
      source_preset: 'uk_then_europe', frequency: 'weekly', timezone: 'UTC',
    }));
    const repository = new PgRunRepository(db.pool, config);
    for (let index = 0; index <= 3; index++) {
      const at = new Date(state.next_run_at);
      await scanPhdSearchSchedules(config, at);
      const {rows: [run]} = await db.pool.query<AgentRunRecord>(
        "SELECT * FROM runs WHERE project_id=$1 AND ended_at IS NULL AND trigger_origin='automation'", [projectId]);
      if (index === 0) {
        await new PgRouteDecisionRepository(db.pool).routeRun(run);
        expect((await repository.claimRunExecution({run_id: run.id, space_id: space, started_at: at.toISOString()})).outcome).toBe('started');
        const result = await agentCall(run.id, 'opportunity_search.save', {
          project_id: projectId, criteria, sources: ['https://example.edu/systems'],
          coverage_gaps: ['A second department could not be reached'], ...await proveSearch(run.id, projectId, 'https://example.edu/systems', []),
        });
        expect(result.httpStatus).toBe(200);
      } else if (index === 1) {
        await new PgRouteDecisionRepository(db.pool).routeRun(run);
        expect((await repository.claimRunExecution({run_id: run.id, space_id: space, started_at: at.toISOString()})).outcome).toBe('started');
        const input = {project_id: projectId, criteria, sources: [], coverage_gaps: [], results: []};
        const limited = await agentCall(run.id, 'opportunity_search.save', input);
        expect(limited.httpStatus, JSON.stringify(limited.body)).toBe(200);
        expect(limited.body).toMatchObject({data: {outcome: 'search_limited'}});
        expect((await agentCall(run.id, 'opportunity_search.save', input)).httpStatus).toBe(409);
        expect(await get()).toMatchObject({
          outcome: 'failed', failure_reason: 'search_limited', consecutive_failures: 1,
          last_success: {new_count: 0, coverage_gaps: 1},
        });
      }
      await db.pool.query("UPDATE runs SET status=$2,ended_at=$3 WHERE id=$1",
        [run.id, index === 0 ? 'succeeded' : 'failed', new Date(+at + 1000)]);
      if (index > 1) expect(await get()).toMatchObject({
        outcome: 'queued', failure_reason: null, consecutive_failures: index - 1,
      });
      await Promise.all([scanPhdSearchSchedules(config, new Date(+at + 2000)), scanPhdSearchSchedules(config, new Date(+at + 2000))]);
      state = await get();
      expect(state).toMatchObject({consecutive_failures: index, last_success: {new_count: 0, coverage_gaps: 1},
        auto_paused: index === 3, status: index === 3 ? 'paused' : 'active'});
    }
    expect(state.next_run_at).toBeNull();
    const notices = await app.inject({method: 'GET', url: `/api/v1/activity?project_id=${projectId}`});
    expect(notices.json().filter((item: {title: string}) => item.title === 'PhD opportunity search paused'))
      .toEqual([expect.objectContaining({target_path: `/projects/${projectId}/plugins/phd_application/opportunities`})]);
    expect((await db.pool.query('SELECT id FROM project_notification_deliveries WHERE project_id=$1', [projectId])).rows).toEqual([]);
    const resumed = await control('resume', state.revision);
    expect(resumed).toMatchObject({status: 'active', auto_paused: false, consecutive_failures: 0});
    await control('pause', resumed.revision);
  });

  it('defers recoverable pre-enqueue failures without starving later due schedules', async () => {
    const agent = randomUUID();
    await seedAgentWithVersion(db.pool, {space, owner, agent, version: randomUUID()});
    await db.pool.query("UPDATE agents SET source_role_id='phd_application.assistant',source_role_version_id='fixture' WHERE id=$1", [agent]);
    await seedPhdSearchRuntime(db.pool, space, agent);
    const fire = new Date('2030-01-03T10:00:00Z');
    const projects: string[] = [];
    for (let i = 0; i < 25; i++) {
      const projectId = randomUUID();
      projects.push(projectId);
      await db.pool.query(`INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at)
        VALUES ($1,$2,$3,$4,'active',now(),now())`, [projectId, space, owner, `Scheduled project ${i}`]);
      await bind(projectId);
      await new PgProjectAgentRepository(db.pool).upsertActive({spaceId: space, projectId, agentId: agent, userId: owner});
      const batch = await ok(command('opportunity_search.save', {
        criteria: ['Systems'], sources: ['https://example.edu/phd'], coverage_gaps: [], results: [],
      }, projectId));
      await ok(command('opportunity_schedule.configure', {
        schedule: {batch_id: batch.batch_id, frequency: 'daily', timezone: 'UTC'},
      }, projectId));
      await db.pool.query(`UPDATE scheduler_tasks SET next_run_at=$2
        WHERE task_type='phd_opportunity_search' AND metadata_json->>'project_id'=$1`,
      [projectId, new Date(+fire - (25 - i) * 60_000)]);
    }
    const listCandidates = PgRouteDecisionRepository.prototype.listCandidates;
    const fault = vi.spyOn(PgRouteDecisionRepository.prototype, 'listCandidates').mockImplementation(async function (
      this: PgRouteDecisionRepository, ...args: Parameters<typeof listCandidates>
    ) {
      await listCandidates.apply(this, args);
      throw new Error('Temporary routing lookup failure');
    });
    try {
      await expect(scanPhdSearchSchedules(config, fire)).rejects.toMatchObject({
        errors: Array.from({length: 20}, () => expect.objectContaining({message: 'Temporary routing lookup failure'})),
      });
    } finally {
      fault.mockRestore();
    }
    const queuedProjects = async () => (await db.pool.query<{project_id: string}>(`
      SELECT project_id FROM runs WHERE space_id=$1 AND trigger_origin='automation' ORDER BY project_id`, [space]))
      .rows.map(row => row.project_id);
    expect(await queuedProjects()).toEqual([]);
    await Promise.all([scanPhdSearchSchedules(config, fire), scanPhdSearchSchedules(config, fire)]);
    expect(await queuedProjects()).toEqual(projects.slice(20).sort());
    await Promise.all([scanPhdSearchSchedules(config, new Date(+fire + 60_000)),
      scanPhdSearchSchedules(config, new Date(+fire + 60_000))]);
    expect(await queuedProjects()).toEqual([...projects].sort());
    const {rows: [remaining]} = await db.pool.query(`SELECT count(*)::int AS count FROM scheduler_tasks
      WHERE space_id=$1 AND task_type='phd_opportunity_search' AND metadata_json ? 'retry_after'`, [space]);
    expect(remaining!.count).toBe(0);

    // An old slot that was busy does not consume a later elapsed slot after downtime.
    const project = projects[0]!;
    await db.pool.query(`UPDATE runs SET status='failed',ended_at='2030-01-04T09:05:00Z'
      WHERE project_id=$1 AND trigger_origin='automation'`, [project]);
    const recovery = new Date('2030-01-06T10:00:00Z');
    // All 25 schedules are due and a single scan handles at most 20.
    await scanPhdSearchSchedules(config, recovery);
    await scanPhdSearchSchedules(config, recovery);
    expect(await queuedProjects()).toEqual([...projects, project].sort());
  });

  it('refuses oversight-only Agents and rechecks the native backend at routing', async () => {
    await bind(projectA);
    const agent = randomUUID();
    await seedAgentWithVersion(db.pool, {space, owner: writer, agent, version: randomUUID()});
    await db.pool.query("UPDATE agents SET source_role_id='phd_application.assistant',source_role_version_id='fixture',visibility='private' WHERE id=$1", [agent]);
    await db.pool.query("UPDATE spaces SET oversight_mode='full' WHERE id=$1", [space]);
    await new PgProjectAgentRepository(db.pool).upsertActive({spaceId: space, projectId: projectA, agentId: agent, userId: writer});
    const profile = await seedPhdSearchRuntime(db.pool, space, agent);
    const batch = await ok(command('opportunity_search.save', {
      criteria: ['Systems'], sources: ['https://example.edu/phd'], coverage_gaps: [], results: [],
    }));
    const schedule = {schedule: {batch_id: batch.batch_id, frequency: 'daily', timezone: 'UTC'}};
    expect(await contentDecisionFromDb(db.pool, {spaceId: space, userId: owner}, 'agent', agent)).not.toBe('deny');
    expect(reason(await command('opportunity_schedule.configure', schedule))).toBe('opportunity_search_agent_unavailable');
    await db.pool.query("UPDATE agents SET visibility='space_shared' WHERE id=$1", [agent]);
    const configured = await ok(command('opportunity_schedule.configure', schedule));
    await scanPhdSearchSchedules(config, new Date(configured.next_run_at));
    const {rows: [run]} = await db.pool.query<AgentRunRecord>("SELECT * FROM runs WHERE project_id=$1 AND trigger_origin='automation'", [projectA]);
    const provider = await seedTestModelProvider(db.pool, {space, owner});
    await db.pool.query(`UPDATE agent_runtime_profiles
      SET backend_mode='model_provider', model_provider_id=$2, model_name='test-model' WHERE id=$1`, [profile, provider]);
    const router = new PgRouteDecisionRepository(db.pool);
    expect(await router.listCandidates(space, agent, owner)).toEqual(expect.arrayContaining([
      expect.objectContaining({runtime_profile_id: profile, backend_mode: 'model_provider', host_bound: true}),
    ]));
    await expect(router.routeRun(run!)).rejects.toMatchObject({code: 'route_no_candidate'});
    expect((await db.pool.query('SELECT model_provider_id FROM runs WHERE id=$1', [run!.id])).rows)
      .toEqual([{model_provider_id: null}]);
  });

  it('snoozes only one of two urgent items for one reader without changing project preferences',async()=>{
    await bind(projectA);
    const due_on=future(1);
    const {application_id}=await ok(command('application.create',{...phd,checklist:'empty'}));
    const add = (label:string)=>ok(command('item.create',{application_id,kind:'supplement',label,due_on,evidence:'Admissions'}));
    const a=await add('Transcript'), b=await add('Writing sample');
    const preference = (snooze_hours:number)=>ok(command('reminder.update',{item_id:a.item_id,snooze_hours}));
    await ok(command('reminder.update',{enabled:true,zone:'Europe/London',snooze_hours:0}));
    expect(await preference(24)).toMatchObject({enabled:true,zone:'Europe/London',item_snoozes:{[a.item_id]:expect.any(String)}});
    const tick=()=>scanPhdApplicationReminders(config,new Date());
    const tasks=async()=> (await db.pool.query("SELECT source_task_id FROM activity_records WHERE project_id=$1 AND user_id=$2 AND title='Project task due'",[projectA,owner])).rows.map(r=>r.source_task_id);
    await tick();
    expect(await tasks()).toEqual([b.task_id]);
    as(viewer);
    expect((await ok(read('reminder.get'))).item_snoozes).toEqual({});
    as(owner);
    await preference(0);
    await tick();
    await tick();
    expect((await tasks()).sort()).toEqual([a.task_id,b.task_id].sort());
  });

  it('uses local daily and Monday slots, respects personal mute and snooze, and stops after completion', async () => {
    await bind(projectA);
    const {application_id,task_ids:[task_id]} = await ok(command('application.create', {...phd,create_tasks:true,
      items:[{kind:'application',due_on:'2099-01-05'}]}));
    await ok(command('application.create',{...phd,program:'Later programme',create_tasks:true,
      items:[{kind:'application',due_on:'2099-02-01'}]}));
    const set = (enabled:boolean,snooze_hours=0) => ok(command('reminder.update',{enabled,snooze_hours,zone:'America/New_York'}));
    as(viewer);
    await set(false);
    as(writer);
    expect((await set(true,24)).snooze_until).toBeTruthy();
    as(owner);
    expect(await ok(read('reminder.get'))).toMatchObject({enabled:true,zone:'UTC'});
    await set(true);
    const tick = (at:string) => scanPhdApplicationReminders(config,new Date(at+'Z'));
    const titles = async (user:string) => (await db.pool.query('SELECT title FROM activity_records WHERE project_id=$1 AND user_id=$2',[projectA,user])).rows.map(r=>r.title);
    await tick('2099-01-04T13:59');
    expect(await titles(owner)).not.toContain('Daily application summary');
    await tick('2099-01-04T14:00');
    await tick('2099-01-04T14:01');
    expect((await titles(owner)).filter(t=>t==='Daily application summary')).toHaveLength(1);
    await tick('2099-01-05T18:00');
    expect(await titles(owner)).toEqual(expect.arrayContaining(['Weekly application review','Application still due']));
    const weekly = await db.pool.query(`SELECT content,payload_json->>'application_id' AS target FROM activity_records
      WHERE user_id=$1 AND project_id=$2 AND title='Weekly application review'`,[owner,projectA]);
    expect(weekly.rows).toEqual([{target:application_id,content:expect.stringContaining('1 overdue or due within 7 days')}]);
    expect(weekly.rows[0].content).toContain('Check the portal');
    expect(await titles(viewer)).not.toContain('Shared application due');
    await tick('2099-01-06T05:00');
    expect((await titles(owner)).filter(t=>t==='Application still due')).toHaveLength(1);
    await tick('2099-01-06T18:00');
    await tick('2099-01-07T18:00');
    await tick('2099-01-08T18:00');
    expect((await titles(owner)).filter(t=>t==='Application still due')).toHaveLength(3);
    await ok(action('task.set_status',{task_id,status:'done'}));
    await tick('2099-01-09T18:00');
    expect((await titles(owner)).filter(t=>t==='Application still due')).toHaveLength(3);
  });

  it('deduplicates deadline, interview and Task reminders and queues WeChat only for an opted-in recipient', async () => {
    await bind(projectA);
    const due = new Date().toISOString().slice(0, 10);
    const tick = new Date(due + 'T00:00:00Z');
    const dueAt = new Date(tick.getTime() - 60_000).toISOString();
    await ok(command('application.create', {...phd, create_tasks: true, items: [{kind: 'application', due_on: due}]}));
    const {application_id: interview} = await ok(command('application.create', {
      ...phd, program: 'Interview example', items: [{kind: 'interview', due_on: due}],
    }));
    const task = await action('task.create', {project_id: projectA, title: 'Due on the Board', due_at: dueAt});
    expect(task.statusCode, task.body).toBe(201);
    const taskId = task.json().data.task_id;
    await ok(action('task.update', {task_id: taskId, assigned_user_id: writer}));
    await enableWechatForProject(db.pool, space, projectA, owner);
    await scanPhdApplicationReminders(config, tick);
    await scanPhdApplicationReminders(config, tick);
    expect((await db.pool.query('SELECT user_id FROM project_notification_deliveries WHERE project_id=$1', [projectA])).rows)
      .toEqual(Array.from({length: 2}, () => ({user_id: owner})));
    const reminders = async () => (await db.pool.query("SELECT user_id,title FROM activity_records WHERE project_id=$1 AND payload_json->>'alert_kind'='phd_application_reminder' ORDER BY title,user_id=$2 DESC", [projectA, owner])).rows;
    const shared = (await reminders()).filter((r:{title:string})=>r.title==='Shared application due');
    expect(shared.map((r:{user_id:string})=>r.user_id).sort()).toEqual([writer,writer,viewer,viewer].sort());
    expect((await reminders()).filter((r:{title:string})=>r.title!=='Shared application due')).toEqual([
      {user_id: owner, title: 'PhD interview coming up'},
      {user_id: owner, title: 'Project task due'},
      {user_id: writer, title: 'Project task due'},
    ]);
    const taskNotices = await db.pool.query(
      "SELECT user_id, content FROM activity_records WHERE project_id=$1 AND title='Project task due' ORDER BY user_id=$2 DESC",
      [projectA, owner],
    );
    expect(taskNotices.rows).toEqual([
      {user_id: owner, content: expect.stringContaining(due)},
      {user_id: writer, content: `Due on the Board · ${dueAt}`},
    ]);
    const inbox = await app.inject({method: 'GET', url: `/api/v1/activity?project_id=${projectA}`});
    expect(inbox.statusCode, inbox.body).toBe(200);
    expect(inbox.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({title: 'PhD interview coming up', target_path: expect.stringMatching(/board\?record=/)}),
      expect.objectContaining({title: 'Project task due', target_path: expect.stringMatching(/\/tasks\//)}),
    ]));
    const alerts = new OperationalAlertService(db.pool);
    const outreach = async (title: string, status: 'ready' | 'withdrawn') => {
      const source = 'https://example.edu/phd';
      const {batch_id} = await ok(command('opportunity_search.save', {
        criteria: ['Systems'], sources: [source], coverage_gaps: [],
        results: [{institution: phd.institution, title, reference: title, round: '2027', source, fit: 'possible', fit_reason: 'Systems'}],
      }));
      const batch = await ok(read('opportunity_search.get', {batch_id}));
      const {application_id} = await ok(command('opportunity.prepare_outreach', {
        batch_id, opportunity_id: batch.results[0].id, batch_result_index: 0,
      }));
      const {rows: [linked]} = await db.pool.query<{outreach_task_id: string}>(`
        UPDATE plugin_phd_application.applications SET status=$2 WHERE id=$1 RETURNING outreach_task_id`,
      [application_id, status]);
      const id = linked!.outreach_task_id;
      await db.pool.query('UPDATE tasks SET due_at=$2 WHERE id=$1', [id, dueAt]);
      return id;
    };
    const readyTask = await outreach('Open outreach', 'ready');
    const withdrawnTask = await outreach('Withdrawn outreach', 'withdrawn');
    await scanPhdApplicationReminders(config, tick);
    expect((await db.pool.query('SELECT source_task_id FROM activity_records WHERE source_task_id=ANY($1::text[])',
      [[readyTask, withdrawnTask]])).rows).toEqual([{source_task_id: readyTask}]);
    await ok(action('task.update', {task_id: withdrawnTask, assigned_user_id: owner}));
    await scanPhdApplicationReminders(config, tick);
    expect((await db.pool.query('SELECT user_id FROM activity_records WHERE source_task_id=$1', [withdrawnTask])).rows)
      .toEqual([]);

    // More notices than pool connections still resolve under the request's own scope.
    for (let i = 0; i < 30; i++) {
      await alerts.emit({spaceId: space, projectId: projectA, userId: owner, kind: 'phd_application_reminder',
        dedupeKey: randomUUID(), title: `Interview follow-up ${i}`, message: 'Private reminder', payload: {application_id: interview}});
    }
    const batchInbox = (await app.inject({method: 'GET', url: `/api/v1/activity?project_id=${projectA}&limit=200`})).json();
    const followUps = batchInbox.filter((item: {title: string}) => item.title.startsWith('Interview follow-up'));
    expect(followUps).toHaveLength(30);
    expect(followUps.every((item: {target_path: string}) =>
      item.target_path === `/projects/${projectA}/plugins/phd_application/board?record=${interview}`)).toBe(true);
    registerAutomationsProjectIntegration();
    // Include the two overdue outreach Tasks regardless of which modules a previous file loaded.
    registerTasksProjectIntegration();
    const identity = {spaceId: space, userId: owner};
    const {batch_id: batchId} = await ok(command('opportunity_search.save', {
      criteria: ['Systems'], sources: ['https://example.edu/phd'], coverage_gaps: [], results: [],
    }));
    const notices = [
      {kind: 'gmail_monitor_matches', title: 'Private Gmail matches', message: 'Private Gmail summary'},
      {kind: 'phd_opportunity_update', title: 'Private PhD search update', message: 'Private search summary', payload: {batch_id: batchId}},
    ] as const;
    for (const notice of notices) {
      await alerts.emit({...notice, spaceId: space, projectId: projectA, userId: owner, dedupeKey: randomUUID()});
    }
    await alerts.emit({spaceId: space, projectId: projectA, kind: 'automation_fire_failed',
      dedupeKey: randomUUID(), title: 'Shared automation alert', message: 'Shared status'});

    const boardPath = `/projects/${projectA}/plugins/phd_application/board?record=${interview}`;
    const batchPath = `/projects/${projectA}/plugins/phd_application/opportunities?batch=${batchId}`;
    const ownerInbox = (await app.inject({method: 'GET', url: `/api/v1/activity?project_id=${projectA}&limit=200`})).json();
    expect(ownerInbox).toEqual(expect.arrayContaining([
      expect.objectContaining({title: notices[0].title, content: notices[0].message}),
      expect.objectContaining({title: notices[1].title, target_path: batchPath}),
    ]));
    const pulse = await ProjectOverviewService.fromConfig(config).getOverview(identity, projectA, "personal");
    expect(pulse.attention).toEqual(expect.arrayContaining([
      expect.objectContaining({title: notices[0].title, summary: notices[0].message}),
      expect.objectContaining({href: boardPath}),
    ]));
    expect(pulse.attention).not.toEqual(expect.arrayContaining([expect.objectContaining({title: notices[1].title})]));
    await withTransaction(db.pool, async client => {
      const roomOverview = await new ProjectOverviewService(client, config).getOverview(identity, projectA, "shared");
      expect(roomOverview.attention).toHaveLength(3);
      expect(roomOverview.attention).toEqual(expect.arrayContaining([
        expect.objectContaining({source_type: 'operational_alert', title: 'Shared automation alert'}),
        ...[readyTask, withdrawnTask].map(source_id => expect.objectContaining({source_type: 'task', source_id, reason: 'overdue'})),
      ]));
    });
    const taskPath = `/projects/${projectA}/tasks/${taskId}`;
    await alerts.emit({spaceId: space, projectId: projectA, userId: writer, kind: 'phd_application_reminder',
      dedupeKey: randomUUID(), title: 'Task pointer', message: 'Task reminder', sourceTaskId: taskId});
    const urlOnlyAlerts = [['Task URL', `/spaces/${space}${taskPath}`], ['Application URL', `/spaces/${space}${boardPath}`],
      ['Search URL', `/spaces/${space}${batchPath}`], ['Foreign link', '//example.invalid/evil'],
      ['Wrong Project', `/spaces/${space}/projects/${projectB}/tasks/${taskId}`]];
    for (const [title, href] of urlOnlyAlerts) {
      await alerts.emit({spaceId: space, projectId: projectA, userId: writer, kind: 'phd_application_reminder',
        dedupeKey: randomUUID(), title, message: title, payload: {href}});
    }
    const activity = async () => (await app.inject({method: 'GET', url: '/api/v1/activity'})).json();
    as(writer);
    expect(await activity()).toEqual(expect.arrayContaining([
      expect.objectContaining({title: 'Task pointer', target_path: taskPath}),
      ...urlOnlyAlerts.map(([title]) => expect.objectContaining({title, target_path: null})),
    ]));
    const writerTitles = (await activity()).map((item: {title: string}) => item.title);
    for (const title of ['PhD interview coming up', ...notices.map(notice => notice.title)]) {
      expect(writerTitles).not.toContain(title);
    }
    await db.pool.query("UPDATE project_members SET status='revoked' WHERE space_id=$1 AND project_id=$2 AND user_id=$3", [space, projectA, writer]);
    await db.pool.query('UPDATE tasks SET due_at=$2 WHERE id=$1', [taskId, new Date(tick.getTime() + 60_000)]);
    expect((await activity()).find((item: {title: string}) => item.title === 'Task pointer')?.target_path ?? null).toBeNull();
    as(owner);
    await scanPhdApplicationReminders(config, new Date(tick.getTime() + 120_000));
    expect((await reminders()).filter(value => value.user_id === writer && value.title === 'Project task due')).toHaveLength(1);
  });

  it('reminds a private application’s assignee using Task facts and keeps unlinked references in the window', async () => {
    await bind(projectA);
    const due = future(2);
    const {application_id, task_ids: [task_id]} = await ok(command('application.create', {...phd,
      program: 'Private programme under embargo', create_tasks: true, items: [{kind: 'application', due_on: due}],
    }));
    await db.pool.query('UPDATE plugin_phd_application.applications SET project_shared=false WHERE id=$1', [application_id]);
    await ok(action('task.update', {task_id, assigned_user_id: writer, title: 'Check portal'}));
    const references = await ok(command('application.create', {...phd,
      program: 'Follow up references', items: [{kind: 'references', due_on: due}],
    }));
    const old = await ok(command('application.create', {...phd, program: 'Historical references',
      items: [{kind: 'references', due_on: future(-20)}],
    }));
    const tick = new Date(due+'T00:00:00Z');
    await scanPhdApplicationReminders(config, tick);
    await scanPhdApplicationReminders(config, tick);
    const {rows: notices} = await db.pool.query(`SELECT user_id,content,source_task_id,payload_json->>'application_id' AS app
      FROM activity_records WHERE project_id=$1 AND payload_json->>'alert_kind'='phd_application_reminder' AND title<>'Shared application due' ORDER BY source_task_id NULLS LAST`, [projectA]);
    expect(notices).toEqual([
      {user_id: writer, content: 'Check portal · '+due, source_task_id: task_id, app: null},
      {user_id: owner, content: 'Follow up references · '+due, source_task_id: null, app: references.application_id},
    ]);
    expect(notices).not.toEqual(expect.arrayContaining([expect.objectContaining({app: old.application_id})]));
    as(writer);
    const inaccessible = await read('application.get', {application_id});
    expect(inaccessible.statusCode).toBe(422);
    expect(reason(inaccessible)).toBe('application_not_found');
  });

  it('ships as a disabled-by-default Project-level package; contacts are personal, applications normal', async () => {
    const descriptor = getOfficialPlugin(pid, config)!;
    expect(descriptor).toMatchObject({project_binding: 'required', default_enabled: false, scope: 'space'});
    const classes = Object.fromEntries(plugin.operationManifest!.operations.map(o => [o.id.split('.').slice(2).join('.'), `${o.data_class}/${o.side_effects}`]));
    expect(classes).toMatchObject({'application.create': 'non_sensitive/durable', 'application.propose_status': 'non_sensitive/proposal', 'contact.list': 'personal/none', 'contact.log_event': 'personal/durable'});
    expect(plugin.operationManifest!.core_ports).toEqual(['tasks.create', 'tasks.edit', 'references.resolve', 'notes.read', 'notes.draft']);
    // Every entry is closed until an owner-level person binds the Project.
    expect((await command('application.create', phd)).statusCode).toBe(404);
  });

  it('provisions the plugin, role and draft in the same idempotent Project creation', async () => {
    const key = randomUUID(), input = {name: 'Doctoral search', setup: 'phd_application'};
    const first = await action('project.create', input, key);
    expect(first.statusCode, first.body).toBe(201);
    const id = first.json().data.id as string;
    expect((await action('project.create', input, key)).json()).toEqual(first.json());
    expect((await db.pool.query(`SELECT binding.status, agent.source_role_id, roster.role, session.title
      FROM official_plugin_project_bindings binding
      JOIN rooms room ON room.project_id=binding.project_id AND room.is_mainline
      JOIN room_agent_members roster ON roster.room_id=room.id
      JOIN agents agent ON agent.id=roster.agent_id
      JOIN sessions session ON session.room_id=room.id AND session.metadata_json->>'execution_setup_started'='true'
      WHERE binding.project_id=$1 AND binding.plugin_id=$2 AND agent.access_project_id=$1`, [id, pid])).rows)
      .toEqual([{status: 'bound', source_role_id: 'phd_application.assistant', role: 'member', title: 'PhD Application'}]);
    const mainline = await db.pool.query(`SELECT room.id, room.conversation_defaults_json, agent.agent_kind
      FROM rooms room JOIN room_agent_members member ON member.room_id=room.id AND member.role='manager'
      JOIN agents agent ON agent.id=member.agent_id WHERE room.project_id=$1 AND room.is_mainline`, [id]);
    expect(mainline.rows).toMatchObject([{agent_kind: 'system_assistant', conversation_defaults_json: [{participating: false}]}]);
    const beforeRollback = await db.pool.query(`SELECT
      (SELECT count(*) FROM rooms WHERE space_id=$1) AS rooms,
      (SELECT count(*) FROM agents WHERE space_id=$1) AS agents`, [space]);
    expect(await ok(read('opportunity.list', {}, id))).toEqual({items: []});

    const roster = await db.pool.query(`SELECT a.id, a.agent_kind, a.current_version_id AS version_id, s.id AS session_id
      FROM room_agent_members m JOIN agents a ON a.id=m.agent_id JOIN sessions s ON s.room_id=m.room_id
      WHERE m.room_id=$1`, [mainline.rows[0].id]);
    const specialist = roster.rows.find(agent => agent.agent_kind === 'standard');
    const manager = roster.rows.find(agent => agent.agent_kind === 'system_assistant');
    const admission = (agent_id: string) => pluginRoleAgentRefusal(db.pool, config, {
      space_id: space, instructed_by_user_id: owner, project_id: id, session_id: specialist.session_id, agent_id,
    });
    expect(await admission(specialist.id)).toBeNull();
    const run = await agentRun(owner, id, ['opportunity_search.save'], specialist.session_id, specialist);
    const saved = await agentCall(run, 'opportunity_search.save', {
      criteria: ['Distributed systems'], sources: ['https://example.edu/phd'], coverage_gaps: ['No open calls'], results: [],
    });
    expect(saved.httpStatus, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).toMatchObject({data: {created: 0, existing: 0}});
    await ok(action('official_plugin.project_binding.unbind', {plugin_id: pid, project_id: id}));
    expect(await admission(specialist.id)).toMatchObject({error_code: 'plugin_agent_project_unbound'});
    expect(await admission(manager.id)).toBeNull();
    await bind(id);
    await withTransaction(db.pool, tx => pluginServiceFor(config).disablePlugin(tx, pid, space, owner));
    expect(await admission(specialist.id)).toMatchObject({error_code: 'plugin_agent_plugin_disabled'});
    expect(await admission(manager.id)).toBeNull();
    const disabledInput = {...input, name: 'Doctoral search by a Space member'};
    as(writer);
    const refused = await action('project.create', disabledInput);
    expect(refused.statusCode, refused.body).toBe(409);
    expect((await db.pool.query('SELECT id FROM projects WHERE space_id=$1 AND name=$2', [space, disabledInput.name])).rows).toEqual([]);
    as(owner);
    await withTransaction(db.pool, tx => pluginServiceFor(config).enablePlugin(tx, pid, space, owner, {}));
    expect(await admission(specialist.id)).toBeNull();

    await db.pool.query(`CREATE FUNCTION fail_phd_draft() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic draft failure'; END $$`);
    await db.pool.query('CREATE TRIGGER fail_phd_draft BEFORE INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION fail_phd_draft()');
    const retryKey = randomUUID(), retryInput = {...input, name: 'Rollback doctoral search'};
    try {
      expect((await action('project.create', retryInput, retryKey)).statusCode).toBe(500);
      expect((await db.pool.query('SELECT id FROM projects WHERE space_id=$1 AND name=$2', [space, retryInput.name])).rows).toEqual([]);
      expect((await db.pool.query('SELECT id FROM official_plugin_project_bindings WHERE space_id=$1', [space])).rows).toHaveLength(1);
      expect((await db.pool.query(`SELECT
        (SELECT count(*) FROM rooms WHERE space_id=$1) AS rooms,
        (SELECT count(*) FROM agents WHERE space_id=$1) AS agents`, [space])).rows).toEqual(beforeRollback.rows);
    } finally {
      await db.pool.query('DROP TRIGGER fail_phd_draft ON sessions');
      await db.pool.query('DROP FUNCTION fail_phd_draft()');
    }
    expect((await action('project.create', retryInput, retryKey)).statusCode).toBe(201);
    await new RoomRosterService(db.pool).removeAgent({spaceId: space, userId: owner}, mainline.rows[0].id, specialist.id);
    expect((await db.pool.query(`SELECT role FROM room_agent_members WHERE room_id=$1 AND status='active'`, [mainline.rows[0].id])).rows)
      .toEqual([{role: 'manager'}]);
    await ok(action('project.update', {project_id: id, settings_json: {overview_template: null, other: 'kept'}}));
    const ordinary = await action('project.create', {name: 'Ordinary Project', settings_json: {overview_template: pid, other: 'initial'}});
    expect(ordinary.statusCode).toBe(201);
    const ordinaryId = ordinary.json().data.id;
    await ok(action('project.update', {project_id: ordinaryId, settings_json: {overview_template: pid, other: 'updated'}}));
    const projectSettings = async (projectId: string) => (await db.pool.query('SELECT settings_json FROM projects WHERE id=$1', [projectId])).rows[0].settings_json;
    expect(await projectSettings(id)).toEqual({overview_template: pid, other: 'kept'});
    expect(await projectSettings(ordinaryId)).toEqual({other: 'updated'});
    expect((await db.pool.query('SELECT id FROM official_plugin_project_bindings WHERE project_id=$1', [ordinary.json().data.id])).rows).toEqual([]);
    expect((await db.pool.query('SELECT id FROM sessions WHERE project_id=$1', [ordinary.json().data.id])).rows).toEqual([]);
    as(writer);
    const recovered = await action('project.create', disabledInput);
    expect(recovered.statusCode, recovered.body).toBe(201);
  });

  it('saves search evidence once and deduplicates across writers within a recruitment round', async () => {
    await bind(projectA);
    await bind(projectB);
    const source = 'https://example.edu/doctoral/position-17', evidence = {url: source, excerpt: 'Rolling admission until the role is filled'};
    const result = {institution: 'Example University', title: 'PhD in Systems', reference: 'Position 17', round: '2027 intake',
      source, fit: 'strong', fit_reason: 'Distributed systems',
      verification: {checked_at: new Date(Date.now() - 60_000).toISOString(),
        status: {state: 'open', evidence}, eligibility: {...evidence, excerpt: 'Masters in engineering'},
        funding: {...evidence, excerpt: 'Full studentship'}, deadline: {kind: 'rolling', evidence}, conflicts: []}};
    const {verification: _verification, ...candidate} = result;
    const duplicate = {...candidate, institution: '  EXAMPLE UNIVERSITY', reference: 'position   17'};
    const input = {project_id: projectA, criteria: ['Distributed systems'], sources: [source], coverage_gaps: [], results: [duplicate, result]};
    const key = randomUUID();
    const first = await ok(action(opId('opportunity_search.save'), input, key));
    expect(first).toMatchObject({created: 1, existing: 0, href: expect.stringContaining('/opportunities?batch=')});
    expect(await ok(action(opId('opportunity_search.save'), input, key))).toEqual(first);

    as(writer);
    const second = await ok(command('opportunity_search.save', {...input, results: [duplicate, {...result, round: '2028 intake'}]}));
    expect(second).toMatchObject({created: 1, existing: 1});
    const opportunities = await ok(read('opportunity.list'));
    expect(opportunities.items.find((item: {round: string}) => item.round === result.round)).not.toHaveProperty('verification');

    as(viewer);
    expect((await ok(read('opportunity.list'))).items).toHaveLength(2);
    expect((await ok(read('opportunity_search.list'))).items).toHaveLength(2);
    const snapshot = await ok(read('opportunity_search.get', {batch_id: first.batch_id}));
    expect(snapshot).toMatchObject({criteria: input.criteria, sources: input.sources, outcome: 'search_limited', results: [{title: result.title}, {title: duplicate.title}]});
    expect(snapshot.results[0].id).toBe(snapshot.results[1].id);
    expect((await command('opportunity_search.save', input)).statusCode).toBe(404);

    as(owner);
    expect((await ok(read('opportunity.list', {}, projectB))).items).toEqual([]);
    expect((await read('opportunity_search.get', {batch_id: first.batch_id}, projectB)).statusCode).toBe(422);

    const session = await sharedRoom([owner, writer, viewer]);
    const run = await agentRun(writer, projectA, ['opportunity_search.save', 'opportunity.list'], session);
    const lead = {...candidate, reference: 'Position 18'};
    const fromAgent = await agentCall(run, 'opportunity_search.save', {
      criteria: input.criteria, sources: input.sources, coverage_gaps: [], results: [lead],
    });
    expect(fromAgent.httpStatus, JSON.stringify(fromAgent.body)).toBe(200);
    expect(fromAgent.body).toMatchObject({data: {created: 1, existing: 0}});
    const ranked = await agentCall(run, 'opportunity.list', {});
    expect(ranked.httpStatus, JSON.stringify(ranked.body)).toBe(200);
    const rankedItems = (ranked.body.data as {items: {reference: string}[]}).items;
    expect(rankedItems.map(item => item.reference.toLowerCase().replace(/\s+/g, ' ')))
      .toEqual(['position 18', 'position 17', 'position 17']);
  });

  it('reads and saves public-original evidence in a zero-Sources Run, keeps doing so after the owner\'s browser read, and refuses once content of somebody else is present', async () => {
    const created = await action('project.create', {name: 'Manual PhD search', setup: 'phd_application'});
    expect(created.statusCode, created.body).toBe(201);
    const project = created.json().data.id as string;
    const {rows: [assistant]} = await db.pool.query<{id: string; room_id: string; session_id: string; manager_id: string}>(`
      SELECT a.id, r.id AS room_id, s.id AS session_id, manager.agent_id AS manager_id
      FROM agents a JOIN room_agent_members m ON m.agent_id=a.id
      JOIN rooms r ON r.id=m.room_id JOIN sessions s ON s.room_id=r.id
      JOIN room_agent_members manager ON manager.room_id=r.id AND manager.role='manager' AND manager.status='active'
      WHERE r.project_id=$1 AND a.source_role_id='phd_application.assistant'`, [project]);
    const profile = await seedPhdSearchRuntime(db.pool, space, assistant!.id);
    const managerProfile = await seedPhdSearchRuntime(db.pool, space, assistant!.manager_id);
    const {rows: [runtime]} = await db.pool.query<{execution_host_id: string}>(
      'SELECT execution_host_id FROM agent_runtime_profiles WHERE id=$1', [profile]);
    await new ConversationExecutionContextService(db.pool).initialize({spaceId: space, userId: owner}, assistant!.session_id, {
      selection: {execution_host_id: runtime!.execution_host_id, primary: {kind: 'managed'}},
      participant_agent_ids: [assistant!.manager_id, assistant!.id],
      runtime: {agent_id: assistant!.manager_id, runtime_profile_id: managerProfile, runtime_key: 'opencode', runtime_installation: 'managed:1.0.0'},
      additional_runtimes: [{agent_id: assistant!.id, runtime_profile_id: profile, runtime_key: 'opencode', runtime_installation: 'managed:1.0.0'}],
    });
    const content = 'Read the official vacancy for this search.';
    const sent = await new RoomService(config, db.pool).sendMessage({spaceId: space, userId: owner}, assistant!.room_id, assistant!.session_id, {
      content, routing_mode: 'direct', recipient_segments: [{recipient_agent_ids: [assistant!.id], content}],
      backends: [{agent_id: assistant!.id, runtime_profile_id: profile}],
    });
    expect(sent.run_ids).toHaveLength(1);
    const [run] = sent.run_ids as [string];
    const runs = new PgRunRepository(db.pool, config);
    await new PgRouteDecisionRepository(db.pool).routeRun((await runs.getAgentRun(space, run))!);
    expect((await runs.claimRunExecution({run_id: run, space_id: space, started_at: new Date().toISOString()})).outcome).toBe('started');
    const source = 'https://example.edu/vacancy?jobId=12';
    const entry = 'https://jobs.example.edu/apply?job=12';
    const prefix = 'Applications for this vacancy have closed. [REDACTED_SECRET] ';
    const secret = 'sk-syntheticfixture0123456789';
    const padding = 'x'.repeat(11999 - prefix.length);
    const body = `<main><p>Applications for this vacancy have closed. ${secret} ${padding}😀 confirmed.</p></main>`;
    const {ref, call, original} = await publicReadFixture(run, entry, source, body);
    expect(original.text).toBe(prefix + padding);
    expect(original).toMatchObject({next_offset: 11999, truncated: true});
    expect(JSON.stringify(original)).not.toContain(secret);

    const pin = vi.spyOn(outboundGuard, 'pin').mockImplementation(publicAddressGuard.pin);
    const page = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body, {headers: {'content-type': 'text/html'}}));
    try {
      const continuation = (await call('project.reading.read_public', {url: source, offset: original.next_offset})).json();
      expect(continuation).toMatchObject({ok: true, text: '😀 confirmed.', next_offset: null, truncated: false});
      await expectPublicReceipt(run, continuation);
      const unaligned = (await call('project.reading.read_public', {url: source, offset: 12000})).json();
      expect(unaligned).toMatchObject({ok: true, text: ' confirmed.'});
      await expectPublicReceipt(run, unaligned);
      page.mockResolvedValueOnce(new Response('x\n\n'.repeat(READER_MAX_NODES / 2) + 'tail', {headers: {'content-type': 'text/plain'}}));
      const oversized = (await call('project.reading.read_public', {url: source})).json();
      expect(oversized).toMatchObject({ok: false, error: 'Fetched source exceeds Reader document node limit'});
      expect(oversized).not.toHaveProperty('original_evidence');
      expect(oversized).not.toHaveProperty('text');
      await db.pool.query(`ALTER TABLE run_events ADD CONSTRAINT fixture_refuse_public_receipt
        CHECK (NOT metadata_json ? 'public_original_read') NOT VALID`);
      try {
        const failed = (await call('project.reading.read_public', {url: source})).json();
        expect(failed).toMatchObject({ok: false, error: 'The public original receipt could not be recorded'});
        expect(failed).not.toHaveProperty('original_evidence');
        expect(failed).not.toHaveProperty('text');
      } finally {
        await db.pool.query('ALTER TABLE run_events DROP CONSTRAINT fixture_refuse_public_receipt');
      }
    } finally {
      page.mockRestore();
      pin.mockRestore();
    }
    const save = (input: object) => call(opId('opportunity_search.save'),
      {project_id: project, criteria: ['Systems'], sources: [], coverage_gaps: [], results: [], ...input});
    const candidate = {institution: 'Example University', title: 'Systems PhD', reference: 'SYS12', round: '2027',
      source, fit: 'possible', fit_reason: 'Systems', verification: {checked_at: new Date().toISOString(),
        status: {state: 'closed', evidence: {url: source, excerpt: 'Applications for this vacancy have closed.', evidence_ref: ref}},
        conflicts: []}};
    const response = await save({results: [candidate]});
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({data: {outcome: 'completed'}});
    const batch = await ok(read('opportunity_search.get', {batch_id: response.json().data.batch_id}, project));
    expect(batch).toMatchObject({checked_sources: [{url: source, requested_urls: [entry], evidence_ref: ref}], results: [{verification: {status: candidate.verification.status}}]});
    expect((await db.pool.query('SELECT id FROM source_items WHERE project_id=$1', [project])).rows).toEqual([]);
    const copied = await agentRun(owner, project, ['opportunity_search.save']);
    expect((await agentCall(copied, 'opportunity_search.save', {
      criteria: ['Systems'], sources: [entry], coverage_gaps: [], results: [], source_evidence_refs: [ref],
    })).body).toMatchObject({data: {outcome: 'search_limited'}});
    await withTransaction(db.pool, tx => persistRunContextTaint(tx, {
      runId: run, spaceId: space, instructingUserId: owner, runVisibility: 'selected_users',
      items: [{ownerUserId: owner, visibility: 'private'}],
      pluginReads: [{plugin_id: BROWSER_PAGE_READ, owner_user_id: owner, data_class: 'sensitive'}],
    }));
    const afterOwnRead = await save({results: [{...candidate, reference: 'SYS13'}]});
    expect(afterOwnRead.statusCode, afterOwnRead.body).toBe(200);
    await withTransaction(db.pool, tx => persistRunContextTaint(tx, {
      runId: run, spaceId: space, instructingUserId: owner, runVisibility: 'private',
      items: [{ownerUserId: writer, visibility: 'private'}],
    }));
    const outbound = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected outbound request with another person\'s content'));
    try {
      expect((await call('project.reading.read_public', {url: source})).json()).toMatchObject({ok: false});
      expect(outbound).not.toHaveBeenCalled();
    } finally {
      outbound.mockRestore();
    }
    await withTransaction(db.pool, tx => persistRunContextTaint(tx, {
      runId: run, spaceId: space, instructingUserId: owner, runVisibility: 'private', items: [],
      pluginReads: [{plugin_id: 'core:gmail', owner_user_id: owner, data_class: 'sensitive'}],
    }));
    // A stale explicit grant on an ordinary Agent still authorizes no outbound request.
    const staleGrant = await agentRun(owner, project, ['project.reading.read_public']);
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected outbound request'));
    try {
      expect((await call('project.reading.read_public', {url: source})).json()).toMatchObject({ok: false});
      expect(await agentCall(staleGrant, 'project.reading.read_public', {url: source})).toMatchObject({ok: false});
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it('only admits the current Run’s delivered public original and distinguishes coverage outcomes', async () => {
    await bind(projectA);
    await bind(projectB);
    const source = 'https://example.edu/evidence';
    const excerpts = ['Applications are open', 'Masters required', 'Tuition and stipend', 'Open until filled'];
    const page = await capturePage(projectA, source, excerpts.join('\n'));
    const tools = ['opportunity_search.save', 'project.reading.read'];
    const run = await agentRun(owner, projectA, tools);
    const noNetwork = await agentCall(run, 'opportunity_search.save', {criteria: ['Systems'], sources: [], coverage_gaps: [], results: []});
    expect(noNetwork.body).toMatchObject({data: {outcome: 'search_limited', created: 0}});
    const launch = randomUUID();
    await db.pool.query('UPDATE run_attempts SET launch_id=$2 WHERE run_id=$1', [run, launch]);
    const identity = new PgRunToolIdentityRepository(db.pool);
    const token = await identity.issue({id: run, space_id: space}, 60_000, null, launch);
    const readPage = async () => {
      const response = await callRunTool(config, run, token, 'project.reading.read', {item_id: page.item, snapshot_id: page.snapshot});
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    const first = (await readPage()).original_evidence!;
    expect(first).toMatchObject({url: source, captured_at: expect.any(String)});
    const quote = (index: number, ref = first.ref) => ({url: source, excerpt: excerpts[index], evidence_ref: ref});
    const candidate = {institution: 'Example University', title: 'Systems PhD', reference: 'SYSTEMS', round: '2027',
      source: 'https://invented.example/title', fit: 'strong', fit_reason: 'Distributed systems',
      verification: {checked_at: '2099-01-01T00:00:00Z', status: {state: 'open', evidence: quote(0)},
        eligibility: quote(1), funding: quote(2), deadline: {kind: 'rolling', evidence: quote(3)}, conflicts: []}};
    const save = async (runId: string, refs: string[], results: unknown[] = [], sources = [source]) => {
      const result = await agentCall(runId, 'opportunity_search.save', {
        criteria: ['Systems'], sources, coverage_gaps: [], source_evidence_refs: refs, results,
      });
      expect(result.httpStatus, JSON.stringify(result.body)).toBe(200);
      const data = result.body.data as {batch_id: string; outcome: string};
      return {outcome: data.outcome, batch: await ok(read('opportunity_search.get', {batch_id: data.batch_id}))};
    };

    const zero = await callRunTool(config, run, token, opId('opportunity_search.save'), {
      criteria: ['Systems'], sources: [source], coverage_gaps: [], source_evidence_refs: [first.ref], results: [],
    });
    expect(zero.statusCode, zero.body).toBe(200);
    expect(zero.json()).toMatchObject({data: {outcome: 'completed'}});
    expect(await ok(read('opportunity_search.get', {batch_id: zero.json().data.batch_id}))).toMatchObject({
      results: [], checked_sources: [{url: source, evidence_ref: first.ref}],
    });
    const full = await save(run, [first.ref], [candidate]);
    const [saved] = full.batch.results;
    expect(full.outcome).toBe('completed');
    expect(saved).toMatchObject({source, verification: {checked_at: first.captured_at}});
    expect(saved.verification).toMatchObject({
      status: {state: 'open', evidence: quote(0)}, eligibility: quote(1),
      funding: quote(2), deadline: {kind: 'rolling', evidence: quote(3)},
    });

    const partialRead = (await readOriginal(run, page.item, page.snapshot, excerpts[0]!.length)).original_evidence!;
    const partial = await save(run, [partialRead.ref], [{...candidate, verification: {
      ...candidate.verification, status: {state: 'open', evidence: quote(0, partialRead.ref)},
      eligibility: quote(1, partialRead.ref), funding: {...quote(2), excerpt: 'Fabricated stipend'},
      deadline: {kind: 'rolling', evidence: {...quote(3), url: 'https://other.example/evidence'}},
    }}], [source, 'https://other.example/evidence']);
    expect(partial.outcome).toBe('coverage_incomplete');
    expect(partial.batch.results[0].verification).toEqual({checked_at: first.captured_at, status: {state: 'open', evidence: quote(0, partialRead.ref)}, conflicts: []});

    const otherRun = await agentRun(owner, projectA, tools);
    const copied = await save(otherRun, [first.ref], [candidate]);
    expect(copied.outcome).toBe('search_limited');
    expect(copied.batch.results[0]).not.toHaveProperty('verification');
    const otherProject = await agentRun(owner, projectB, tools);
    expect(await readOriginal(otherProject, page.item, page.snapshot)).not.toHaveProperty('original_evidence');
    const wrongProject = await agentCall(run, 'opportunity_search.save', {
      project_id: projectB, criteria: ['Systems'], sources: [source], coverage_gaps: [], source_evidence_refs: [first.ref], results: [candidate],
    });
    expect(wrongProject.httpStatus).toBe(404);

    await db.pool.query("UPDATE source_items SET access_level='summary' WHERE id=$1", [page.item]);
    const summaryRun = await agentRun(viewer, projectA, ['project.reading.read']);
    expect(await readOriginal(summaryRun, page.item, page.snapshot)).not.toHaveProperty('original_evidence');
    expect((await save(run, [first.ref], [candidate])).outcome).toBe('search_limited');
    await db.pool.query("UPDATE source_items SET access_level='full' WHERE id=$1", [page.item]);
    expect((await save(run, [first.ref], [candidate])).outcome).toBe('completed');

    const {agentReadingDocument, saveSourceReadingDocument} = await import('../src/modules/sources/materialProcessing/documents.js');
    const analysis = await saveSourceReadingDocument(db.pool, {spaceId: space, itemId: page.item, agentProvided: true,
      document: agentReadingDocument({kind: 'article', format: 'agent_summary', syntax: 'plain', text: excerpts.join(' '), sources: [source]}, source)});
    expect(await readOriginal(run, page.item, analysis.snapshotId)).toMatchObject({ok: true});
    expect((await readOriginal(run, page.item, analysis.snapshotId)).original_evidence).toBeUndefined();

    await capturePage(projectA, source, '', undefined, {item: page.item, response: new Response('Not found', {status: 404})});
    expect((await save(run, [first.ref], [candidate])).outcome).toBe('search_limited');
    const replacement = await capturePage(projectA, source, excerpts.join('\n'), undefined, {item: page.item});
    expect((await readPage()).original_evidence).toBeUndefined();
    const fresh = (await readOriginal(run, replacement.item, replacement.snapshot)).original_evidence!;
    expect(fresh).toBeDefined();
    expect((await save(run, [first.ref], [candidate])).outcome).toBe('search_limited');
    await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,created_at,updated_at)
      VALUES($1,$2,$3,2,'running',now(),now())`, [randomUUID(), space, run]);
    expect((await save(run, [fresh.ref])).outcome).toBe('search_limited');
    expect((await ok(read('opportunity.list'))).items[0]).toMatchObject(saved);
  });

  it('keeps pre-reference batches readable as historical evidence', async () => {
    await bind(projectA);
    const source = 'https://example.edu/legacy';
    const quote = {url: source, excerpt: 'Historical statement'};
    const now = new Date().toISOString();
    const result = {id: randomUUID(), institution: 'Example University', reference: 'LEGACY', round: '2027', title: 'Legacy programme',
      source, fit: 'strong', fit_reason: 'Systems', created_at: now, updated_at: now,
      verification: {checked_at: now, status: {state: 'open', evidence: quote}, eligibility: quote,
        funding: quote, deadline: {kind: 'rolling', evidence: quote}, conflicts: []}};
    const batchId = randomUUID();
    await db.pool.query(`INSERT INTO plugin_phd_application.opportunity_searches(space_id,user_id,project_id,id,evidence)
      VALUES($1,$2,$3,$4,$5)`, [space, owner, projectA, batchId, JSON.stringify({
      criteria: ['Legacy criteria'], sources: [source], coverage_gaps: [], results: [result],
    })]);
    const batch = await ok(read('opportunity_search.get', {batch_id: batchId}));
    expect(batch.results).toEqual([result]);
    expect(batch).not.toHaveProperty('outcome');
    expect(batch.results[0].verification.status.evidence).not.toHaveProperty('evidence_ref');
  });

  it('serializes overlapping batches and keeps independent observation times for retained facts', async () => {
    await bind(projectA);
    const source = 'https://example.edu/program';
    const evidence = {url: source, excerpt: 'Funded and accepting applications'};
    const time = Date.now() - 60_000;
    const checked_at = new Date(time).toISOString();
    const lead = {institution: 'Example University', title: 'Original lead', reference: 'R1', round: '2027', source, fit: 'strong', fit_reason: 'Systems'};
    const complete = {...lead, title: 'Confirmed call', verification: {checked_at, status: {state: 'open', evidence}, eligibility: evidence, funding: evidence, deadline: {kind: 'rolling', evidence}, conflicts: []}};
    const partial = {...lead, verification: {checked_at: new Date(time + 1000).toISOString(), funding: evidence, conflicts: []}};
    const save = (results: unknown[]) => saveEvidence(source, results);
    const second = {...lead, reference: 'R2'};
    const firstRun = await agentRun(owner, projectA, ['opportunity_search.save', 'project.reading.read']);
    const secondRun = await agentRun(owner, projectA, ['opportunity_search.save', 'project.reading.read']);
    const firstEvidence = await proveSearch(firstRun, projectA, source, [lead, second]);
    const secondEvidence = await proveSearch(secondRun, projectA, source, [second, complete]);
    const concurrent = await Promise.all([[firstRun, firstEvidence], [secondRun, secondEvidence]].map(async ([run, evidence]) => {
      const response = await agentCall(run as string, 'opportunity_search.save', {
        criteria: ['Systems'], sources: [source], coverage_gaps: [], ...evidence as typeof firstEvidence,
      });
      expect(response.httpStatus, JSON.stringify(response.body)).toBe(200);
      return response.body.data as {created: number};
    }));
    expect(concurrent.reduce((sum, item) => sum + item.created, 0)).toBe(2);
    const saved = (await ok(read('opportunity.list'))).items;
    expect(saved[0]).toMatchObject(complete);
    const equal = {...complete, title: 'Unsubstantiated rewrite'};
    const replay = await save([partial, equal, {...second, title: 'Another lead'}]);
    expect(replay).toMatchObject({created: 0, existing: 2});
    expect((await ok(read('opportunity.list'))).items.find((item: {reference: string}) => item.reference === 'R1')).toMatchObject({
      title: complete.title,
      evidence_times: {status: checked_at, eligibility: checked_at, deadline: checked_at},
      verification: {...complete.verification, checked_at: partial.verification.checked_at},
    });
    const status = {state: 'closed', evidence: {...evidence, excerpt: 'This call has been withdrawn'}};
    const closure = {...lead, verification: {checked_at: partial.verification.checked_at, status, conflicts: []}};
    const closed = await save([closure]);
    await save([{...lead, fit_reason: 'Official page inaccessible'}]);
    expect((await ok(read('opportunity.list'))).items.find((item: {reference: string}) => item.reference === 'R1')).toMatchObject({
      ...complete, evidence_times: {eligibility: checked_at, deadline: checked_at},
      verification: {...complete.verification, checked_at: partial.verification.checked_at, status},
    });
    expect((await ok(read('opportunity_search.get', {batch_id: closed.batch_id}))).results[0]).toMatchObject({...closure, fit: 'possible'});
    const freshRound = [complete, closure].map(item => ({...item, round: '2028'}));
    await save(freshRound);
    expect((await ok(read('opportunity.list'))).items.find((item: {round: string}) => item.round === '2028')).toMatchObject({
      verification: {...complete.verification, checked_at: partial.verification.checked_at, status},
    });
  });

  it('ranks expired opportunities with conflicts after live results before taking the first 100', async () => {
    await bind(projectA);
    const source = 'https://example.edu/program';
    const evidence = {url: source, excerpt: 'Application deadline'};
    const deadline = '2020-02-01T00:00:00Z';
    const base = {institution: 'Example University', title: 'Systems PhD', round: '2020', source, fit: 'strong', fit_reason: 'Systems'};
    const expired = Array.from({length: 100}, (_, index) => ({
      ...base,
      reference: `expired-${index}`,
      verification: {
        checked_at: '2020-01-02T00:00:00Z',
        deadline: {kind: 'fixed', at: deadline, evidence},
        conflicts: [{url: source, excerpt: 'An alternative deadline was reported'}],
      },
    }));
    const save = (results: unknown[]) => saveEvidence(source, results);
    for (const candidate of expired) await db.pool.query(`INSERT INTO plugin_phd_application.opportunities
      (space_id,user_id,project_id,id,identity,evidence) VALUES($1,$2,$3,$4,$5,$6)`,
    [space, owner, projectA, randomUUID(), candidate.reference, JSON.stringify(candidate)]);
    expect(await save([
      {...base, reference: 'live-partial', fit: 'possible', verification: {
        checked_at: new Date().toISOString(), funding: evidence, conflicts: [],
      }},
      {...base, reference: 'live-lead'},
    ])).toMatchObject({created: 2, existing: 0});

    const historic = [
      {reference: 'older-full', verification: {checked_at: new Date().toISOString(), status: {state: 'open', evidence},
        eligibility: evidence, funding: evidence, deadline: {kind: 'rolling', evidence}, conflicts: []}},
      {reference: 'older-partial', verification: {checked_at: new Date().toISOString(), funding: evidence, conflicts: []}},
    ];
    for (const candidate of historic) await db.pool.query(`INSERT INTO plugin_phd_application.opportunities
      (space_id,user_id,project_id,id,identity,evidence) VALUES($1,$2,$3,$4,$5,$6)`,
    [space, owner, projectA, randomUUID(), candidate.reference, JSON.stringify({...base, ...candidate})]);
    const {items} = await ok(read('opportunity.list'));
    expect(items).toHaveLength(100);
    expect(items.slice(0, 4)).toMatchObject([
      {reference: 'older-full'}, {reference: 'older-partial'}, {reference: 'live-partial'}, {reference: 'live-lead'},
    ]);
    for (const item of items.slice(4)) {
      expect(item).toMatchObject({
        reference: expect.stringMatching(/^expired-/),
        verification: {deadline: {at: deadline}, conflicts: [expect.objectContaining({url: source})]},
      });
    }
    expect(await ok(read('opportunity.list'))).toEqual({items});
  });

  it('records a manual date when a followed official deadline becomes rolling', async () => {
    await bind(projectA);
    const source = 'https://example.edu/phd';
    const evidence = {url: source, excerpt: 'Applications open'};
    const save = (seconds: number, deadline: unknown) => saveEvidence(source, [{
      institution: 'Example University', title: 'Programme', reference: 'SYS2', round: '2027',
      source, fit: 'strong', fit_reason: 'Systems', verification: {
        checked_at: new Date(Date.now()-seconds*1000).toISOString(), status: {state: 'open', evidence},
        eligibility: evidence, funding: evidence, deadline, conflicts: [],
      },
    }]);
    const {batch_id} = await save(20, {kind: 'fixed', at: '2099-01-01T11:00:00Z', evidence});
    const opportunity_id = (await ok(read('opportunity_search.get', {batch_id}))).results[0].id;
    const {application_id} = await ok(command('opportunity.prepare_outreach', {batch_id, opportunity_id, batch_result_index: 0}));
    const portal = async () => (await ok(read('application.get', {application_id}))).items.find((i: {kind: string}) => i.kind === 'application');
    const item = await portal();
    await ok(command('item.update', {application_id, item_id: item.id, expected_revision: item.revision, transition: 'follow_official_date'}));
    await saveEvidence(source,[{institution:'Example University',title:'Programme',reference:'SYS2',round:'2027',source,
      fit:'strong',fit_reason:'Systems',verification:{checked_at:new Date(Date.now()-15000).toISOString(),
        deadline:{kind:'fixed',at:'2098-12-20T12:00:00Z',evidence},conflicts:[evidence]}}]);
    await scanPhdApplicationReminders(config,new Date('2098-12-15T00:00:00Z'));
    expect((await db.pool.query("SELECT content FROM activity_records WHERE user_id=$1 AND title='Verify conflicting official dates'",[owner])).rows)
      .toEqual([{content:expect.stringContaining('2098-12-20')}]);
    await save(10, {kind: 'rolling', evidence});
    await ok(command('item.create', {application_id, kind: 'application', due_on: '2099-02-01'}));
    expect(await portal()).toMatchObject({id: item.id, due_on: '2099-02-01', source_kind: 'manual'});
  });

  it('checks current status under the conversion lock and keeps prior batches inspectable', async () => {
    await bind(projectA);
    const source = 'https://example.edu/phd';
    const evidence = {url: source, excerpt: 'Applications open'};
    const time = Date.now() - 60_000;
    const at = (seconds: number) => new Date(time + seconds * 1000).toISOString();
    const candidate = {
      institution: 'Example University', title: 'Original programme name', reference: 'SYS2', round: '2027',
      source, fit: 'strong', fit_reason: 'Systems',
    };
    const observed = (seconds: number, status: string, excerpt = evidence.excerpt) => ({
      checked_at: at(seconds), status: {state: status, evidence: {...evidence, excerpt}}, conflicts: [],
    });
    const save = (result: unknown) => saveEvidence(source, [result]);
    const original = await save({...candidate, verification: observed(0, 'open')});
    const readBatch = (batch_id: string) => ok(read('opportunity_search.get', {batch_id}));
    const opportunity_id = (await readBatch(original.batch_id)).results[0].id;
    const input = {opportunity_id, batch_id: original.batch_id, batch_result_index: 0};
    const closed = await save({...candidate, verification: observed(2, 'closed', 'This call was withdrawn')});
    await save({...candidate, verification: observed(1, 'open')});
    await save({...candidate, verification: {...observed(3, 'open'), conflicts: [evidence]}});
    const disputed = {...candidate, verification: {...observed(4, 'open'), eligibility: evidence}};
    const disputeRun = await agentRun(owner, projectA, ['opportunity_search.save', 'project.reading.read']);
    const proof = await proveSearch(disputeRun, projectA, source, [disputed]);
    const checked = (proof.results[0] as typeof disputed).verification;
    const unverifiable = await agentCall(disputeRun, 'opportunity_search.save', {
      criteria: ['Systems'], sources: [source], coverage_gaps: [], ...proof,
      results: [{...disputed, verification: {...checked, conflicts: [{url: source, excerpt: 'Fabricated contrary statement'}]}}],
    });
    expect(unverifiable.body).toMatchObject({data: {outcome: 'coverage_incomplete'}});
    expect((await ok(read('opportunity.list'))).items[0]).toMatchObject({
      unconfirmed_conflict: true, verification: {status: {state: 'closed'}, conflicts: [evidence]},
    });
    await save({...candidate, verification: {checked_at: at(5), funding: evidence, conflicts: []}});
    expect((await readBatch(original.batch_id)).results[0]).toMatchObject({
      verification: observed(0, 'open'), current_preparation_block: 'closed',
    });
    expect(reason(await command('opportunity.prepare_outreach', input))).toBe('opportunity_closed');
    expect(await rows('applications')).toHaveLength(0);

    await save({...candidate, fit: 'ineligible', fit_reason: 'Restricted citizenship', verification: {
      checked_at: at(6), eligibility: {...evidence, excerpt: 'Restricted citizenship'}, conflicts: [],
    }});
    await save({...candidate, verification: observed(4, 'open')});
    expect(reason(await command('opportunity.prepare_outreach', input))).toBe('opportunity_ineligible');
    expect((await readBatch(closed.batch_id)).results[0]).toMatchObject({current_preparation_block: 'ineligible'});

    const firstDeadline = {kind: 'fixed', at: '2099-01-01T11:00:00Z', evidence};
    const current = {...candidate, title: 'Updated programme name', verification: {
      ...observed(7, 'open'), eligibility: evidence, funding: evidence, deadline: firstDeadline,
    }};
    await save(current);
    expect((await readBatch(closed.batch_id)).results[0]).toMatchObject({
      verification: observed(2, 'closed', 'This call was withdrawn'), current_preparation_block: null,
    });
    const {application_id} = await ok(command('opportunity.prepare_outreach', input));
    const {rows: [task]} = await db.pool.query<{id: string}>('SELECT id FROM tasks WHERE space_id=$1 AND project_id=$2', [space, projectA]);
    const userDueAt = '2099-01-02T09:00:00.000Z';
    await ok(action('task.update', {task_id: task!.id, due_at: userDueAt}));
    expect((await ok(read('application.summary'))).upcoming).toMatchObject([{application_id, official_at: new Date(firstDeadline.at).toISOString()}, {application_id, kind: 'supervisor_contact', official_at: userDueAt}]);
    await ok(command('application.update_status', {application_id, status: 'planning'}));
    as(viewer);
    const muted = async (snooze_hours:number) => ok(command('reminder.update',{enabled:true,zone:'UTC',snooze_hours}));
    await muted(24);
    as(owner);
    const revisedDeadline = {...firstDeadline, at: '2099-01-05T12:00:00Z', evidence: {...evidence, excerpt: 'Deadline extended'}};
    await save({...current, verification: {checked_at: at(8), deadline: revisedDeadline, conflicts: []}});
    await save({...current, verification: {checked_at: at(8), deadline: revisedDeadline, conflicts: []}});
    await save({...candidate});
    const notices = async () => (await db.pool.query<{user_id: string; title: string; content: string}>(
      "SELECT user_id,title,content FROM activity_records WHERE project_id=$1 AND payload_json->>'alert_kind'='phd_opportunity_update' AND user_id=$2 ORDER BY occurred_at", [projectA,owner])).rows;
    const countDeferred = async () => (await db.pool.query("SELECT id FROM activity_records WHERE project_id=$1 AND user_id=$2 AND title='Official PhD deadline changed'",[projectA,viewer])).rowCount;
    expect(await countDeferred()).toBe(0);
    as(viewer);
    await muted(0);
    as(owner);
    await scanPhdApplicationReminders(config,new Date('2098-12-31T12:00:00Z'));
    await scanPhdApplicationReminders(config,new Date('2098-12-31T12:10:00Z'));
    expect(await countDeferred()).toBe(1);
    expect((await db.pool.query("SELECT user_id FROM activity_records WHERE project_id=$1 AND title='Official PhD deadline changed'",[projectA])).rows.map(r=>r.user_id).sort())
      .toEqual([owner,writer,viewer].sort());
    expect(await notices()).toEqual([{user_id: owner, title: 'Official PhD deadline changed',
      content: expect.stringContaining(`${firstDeadline.at} → ${revisedDeadline.at}. Official source: ${source}`)}]);
    await scanPhdApplicationReminders(config, new Date('2098-12-31T12:00:00Z'));
    expect((await db.pool.query("SELECT id FROM activity_records WHERE project_id=$1 AND payload_json->>'alert_kind'='phd_application_reminder' AND title NOT IN ('Daily application summary','Weekly application review')", [projectA])).rows).toHaveLength(0);
    await scanPhdApplicationReminders(config, new Date('2099-01-05T00:00:00Z'));
    expect((await db.pool.query("SELECT content FROM activity_records WHERE project_id=$1 AND payload_json->>'alert_kind'='phd_application_reminder' AND title='PhD application deadline coming up' AND user_id=$2", [projectA,owner])).rows)
      .toEqual([{content: expect.stringContaining(revisedDeadline.at.replace('Z', '.000Z'))}]);
    const preserved = (await db.pool.query<{due_at: Date}>('SELECT due_at FROM tasks WHERE id=$1', [task!.id])).rows[0];
    expect(preserved?.due_at.toISOString()).toBe(userDueAt);
    expect((await ok(read('application.summary'))).upcoming).toMatchObject([{application_id, kind: 'supervisor_contact', official_at: userDueAt}, {application_id, official_at: new Date(revisedDeadline.at).toISOString()}]);
    expect((await ok(read('application.list'))).items).toMatchObject([{id: application_id, next_deadline: {official_at: userDueAt}}]);
    expect(await ok(read('application.get', {application_id}))).toMatchObject({
      outreach: {
        opportunity: current,
        current_opportunity: {evidence_times: {status: at(7)}, verification: {deadline: revisedDeadline}},
      },
    });
    const primary = (await ok(read('application.get', {application_id}))).items.find((item: {kind: string}) => item.kind === 'application');
    await ok(command('item.update', {application_id, item_id: primary.id, expected_revision: primary.revision, link_task: true}));
    const linked = async () => (await ok(read('application.get', {application_id}))).items.find((item: {id: string}) => item.id === primary.id);
    const portal = (await linked()).task_id;
    const taskTime = async () => (await db.pool.query('SELECT due_at FROM tasks WHERE id=$1', [portal])).rows[0]?.due_at?.toISOString();
    expect(await taskTime()).toBe('2099-01-05T12:00:00.000Z');
    // A legacy link with no Task date keeps the verified date in the detail and projections.
    await ok(action('task.update', {task_id: portal, due_at: null}));
    expect(await linked()).toMatchObject({official_at: '2099-01-05T12:00:00.000Z', due_on: '2099-01-05'});
    await ok(command('item.update', {application_id, item_id: primary.id, expected_revision: (await linked()).revision, transition: 'sync_official_date'}));
    await save({...current, verification: {...observed(8.5, 'open'), deadline: {...revisedDeadline, at: '2099-01-06T23:59:00-05:00'}}});
    expect(await linked()).toMatchObject({official_at: '2099-01-07T04:59:00.000Z', due_on: '2099-01-06', official_task_changed: true});
    expect(await taskTime()).toBe('2099-01-05T12:00:00.000Z');
    await ok(action('task.update', {task_id: portal, due_at: '2099-01-08'}));
    expect(await linked()).toMatchObject({due_on: '2099-01-08', source_kind: 'manual', available_official_at: '2099-01-07T04:59:00.000Z'});
    const editPortal = async (patch: Record<string, unknown>) => ok(command('item.update',
      {application_id, item_id: primary.id, expected_revision: (await linked()).revision, ...patch}));
    await editPortal({due_on: null});
    expect(await linked()).toMatchObject({due_on: null, source_kind: 'manual'});
    expect(await taskTime()).toBeUndefined();
    await editPortal({transition: 'follow_official_date'});
    expect(await linked()).toMatchObject({due_on: '2099-01-06', source_kind: 'official'});
    expect(await taskTime()).toBe('2099-01-07T04:59:00.000Z');
    await ok(command('application.update_status', {application_id, status: 'ready'}));
    const pausePortal = (snooze_hours:number)=>ok(command('reminder.update',{item_id:primary.id,snooze_hours}));
    await pausePortal(24);
    await save({...current, verification: observed(9, 'closed', 'Programme closed again')});
    expect(await notices()).toHaveLength(2);
    await pausePortal(0);
    await scanPhdApplicationReminders(config,new Date('2099-01-05T13:00:00Z'));
    await scanPhdApplicationReminders(config,new Date('2099-01-05T13:10:00Z'));
    expect((await notices()).map(notice => notice.title)).toEqual(['Official PhD deadline changed', 'Official PhD deadline changed', 'PhD opportunity closed or withdrawn']);
    expect(await ok(command('opportunity.prepare_outreach', input))).toEqual({application_id, created: false});
    expect((await ok(read('application.summary'))).upcoming).toMatchObject([{kind: 'supervisor_contact', official_at: userDueAt}]);
    expect(await ok(read('application.get', {application_id}))).toMatchObject({
      application: {program: current.title},
      outreach: {opportunity: current, current_opportunity: {
        evidence_times: {deadline: at(8.5)},
        verification: {...observed(9, 'closed', 'Programme closed again'), deadline: {...revisedDeadline, at: '2099-01-06T23:59:00-05:00'}},
      }},
    });
    await ok(command('application.update_status', {application_id, status: 'rejected'}));
    await save({...current, verification: {...observed(10, 'open'), deadline: firstDeadline}});
    await save({...current, verification: observed(11, 'closed', 'Closed again')});
    expect(await notices()).toHaveLength(3);
    await ok(command('application.update_status', {application_id, status: 'ready'}));
    const ready = await ok(read('application.get', {application_id}));
    await ok(command('application.update', {application_id, revision: ready.application.revision, archived: true}));
    await save({...current, verification: {...observed(12, 'open'), deadline: revisedDeadline}});
    await save({...current, verification: observed(13, 'closed', 'Closed after archiving')});
    expect(await notices()).toHaveLength(3);
  });

  it('converts one saved opportunity into one shared application, undated Core Task and draft material', async () => {
    await bind(projectA);
    await bind(projectB);
    const source = 'https://example.edu/phd';
    const candidate = {
      institution: 'Example University', title: 'PhD in systems', reference: 'SYS1', round: '2027', source,
      fit: 'strong', fit_reason: 'Systems', verification: {
        checked_at: new Date(Date.now() - 1000).toISOString(),
        status: {state: 'open', evidence: {url: source, excerpt: 'Applications open'}}, conflicts: [],
      },
    };
    const saved = await saveEvidence(source, [candidate]);
    const original = (await ok(read('opportunity_search.get', {batch_id: saved.batch_id}))).results[0];
    const input = {opportunity_id: original.id, batch_id: saved.batch_id, batch_result_index: 0};
    expect((await command('opportunity.prepare_outreach', input, projectB)).statusCode).toBe(422);
    as(viewer);
    expect((await command('opportunity.prepare_outreach', input)).statusCode).toBe(404);
    as(writer);
    expect((await command('opportunity.prepare_outreach', {...input, batch_id: randomUUID()})).statusCode).toBe(422);
    expect((await command('opportunity.prepare_outreach', {...input, batch_result_index: 1})).statusCode).toBe(422);
    const [first, second] = await Promise.all([
      ok(command('opportunity.prepare_outreach', input)),
      ok(command('opportunity.prepare_outreach', {opportunity_id: original.id})),
    ]);
    expect([first.created, second.created].sort()).toEqual([false, true]);
    expect(first.application_id).toBe(second.application_id);
    const application_id = first.application_id as string;
    const taskRows = (await db.pool.query('SELECT id, status, due_at FROM tasks WHERE space_id=$1 AND project_id=$2', [space, projectA])).rows;
    expect(taskRows).toEqual([{id: expect.any(String), status: expect.any(String), due_at: null}]);
    const task = taskRows[0];
    as(viewer);
    const detail = await ok(read('application.get', {application_id}));
    expect(detail).toMatchObject({
      application: {status: 'preparing', source: {url: source}},
      outreach: {opportunity: original, task: {id: task.id, status: task.status}},
      materials: [{kind: 'outreach_email', status: 'todo'}],
    });
    expect((await ok(read('opportunity.list'))).items[0]).toMatchObject({application_id});
    expect((await ok(read('opportunity.list', {unstarted_only: true}))).items).toEqual([]);
    expect((await ok(read('opportunity_search.get', {batch_id: saved.batch_id}))).results[0]).toEqual({...original, application_id});
    expect((await command('application.update_status', {application_id, status: 'interview'})).statusCode).toBe(404);
    as(writer);
    await ok(action('task.set_status', {task_id: task.id, status: 'done'}));
    expect((await ok(read('application.get', {application_id})))).toMatchObject({
      application: {status: 'preparing'}, outreach: {task: {id: task.id, status: 'done'}},
    });
    as(owner);
    await ok(command('application.update_status', {application_id, status: 'interview'}));
    expect(await ok(command('opportunity.prepare_outreach', input))).toEqual({application_id, created: false});
    expect((await ok(read('application.get', {application_id}))).application.status).toBe('interview');
    expect(await rows('applications')).toHaveLength(1);
  });

  it('keeps a supplementary request through portal receipt, waiting, confirmation, renewal and core calendar and task changes', async () => {
    await db.pool.query("UPDATE spaces SET type='household' WHERE id=$1", [space]);
    await bind(projectA);
    await bind(projectB);
    const {application_id, task_ids: [portal]} = await ok(command('application.create', {
      ...phd, create_tasks: true, items: [{kind: 'application', due_on: future(4)}],
    }));
    const payload = {application_id, kind: 'supplement', label: 'Certified transcript', due_on: future(3), evidence: 'Admissions requested a certified transcript'};
    const first = await ok(command('item.create', payload));
    const replay = await ok(command('item.create', payload));
    expect(first).toMatchObject({created: true, task_id: expect.any(String)});
    expect(replay).toMatchObject({item_id: first.item_id, task_id: first.task_id, created: false});
    const {item_id, task_id} = first;
    const readItem = async () => (await ok(read('application.get', {application_id}))).items.find((item: {id: string}) => item.id === item_id);
    const patch = async (input: Record<string, unknown>) => command('item.update', {
      application_id, item_id, expected_revision: (await readItem()).revision, evidence: 'Checked against the admissions correspondence', ...input,
    });
    await ok(command('application.record_submission', {application_id, evidence: 'Verified portal receipt'}));
    expect(reason(await command('application.update_status', {application_id, status: 'preparing'}))).toBe('submission_progress_locked');
    expect((await db.pool.query('SELECT status FROM tasks WHERE id=$1', [portal])).rows).toEqual([{status: 'done'}]);
    expect(await readItem()).toMatchObject({state: 'action', due_on: future(3), task_id});
    expect((await ok(read('application.summary'))).upcoming.map((item: {kind: string}) => item.kind)).toEqual(['supplement']);
    const agenda = () => app.inject({method: 'GET',
      url: `/api/v1/calendar/application-tasks?start_date=${future(1)}&end_date=${future(10)}&time_zone=UTC`});
    let calendar = await agenda();
    expect(calendar.statusCode, calendar.body).toBe(200);
    expect(calendar.json().items).toMatchObject([{id: task_id, due_at: future(3) + 'T00:00:00.000Z'}]);
    await ok(action('task.update', {task_id, due_at: future(5)}));
    expect(await readItem()).toMatchObject({due_on: future(5)});
    expect((await agenda()).json().items).toMatchObject([{id: task_id, due_at: future(5) + 'T00:00:00.000Z'}]);
    const stale = (await readItem()).revision;
    await ok(patch({transition: 'sent'}));
    expect(await readItem()).toMatchObject({state: 'waiting'});
    expect((await agenda()).json().items).toEqual([]);
    expect((await patch({expected_revision: stale, transition: 'confirmed'})).statusCode).toBe(409);
    await ok(action('task.set_status', {task_id, status: 'ready'}));
    expect(await readItem()).toMatchObject({state: 'action'});
    expect((await agenda()).json().items).toMatchObject([{id: task_id}]);
    await ok(patch({transition: 'confirmed'}));
    expect(await readItem()).toMatchObject({state: 'done'});
    await ok(action('task.set_status', {task_id, status: 'ready'}));
    expect(await readItem()).toMatchObject({state: 'action'});
    expect((await ok(read('application.summary', {include_overview: true}))).overview.records[0].items)
      .toContainEqual(expect.objectContaining({id: item_id, state: 'action'}));
    await scanPhdApplicationReminders(config, new Date(future(5)+'T00:00:00Z'));
    expect((await db.pool.query('SELECT id FROM activity_records WHERE source_task_id=$1', [task_id])).rowCount).toBe(1);
    expect((await ok(read('application.get', {application_id}))).history).toEqual(expect.arrayContaining([
      expect.objectContaining({changes: expect.arrayContaining([{area: 'deadline', field: 'state', before: 'waiting', after: 'done'}])}),
    ]));
    await ok(patch({transition: 'reopen', due_on: future(6)}));
    expect(await readItem()).toMatchObject({state: 'action', task_id, due_on: future(6)});
    await ok(action('task.set_status', {task_id, status: 'cancelled'}));
    expect(await readItem()).toMatchObject({state: 'cancelled'});
    expect((await agenda()).json().items).toEqual([]);
    await ok(action('task.set_status', {task_id, status: 'ready'}));
    expect(await readItem()).toMatchObject({state: 'action'});
    const other = await command('item.update', {application_id, item_id, expected_revision: stale, transition: 'cancel', evidence: 'Wrong Project'}, projectB);
    expect(other.statusCode).toBeGreaterThanOrEqual(400);
    as(viewer);
    expect((await patch({transition: 'cancel'})).statusCode).toBeGreaterThanOrEqual(400);
    expect((await db.pool.query('SELECT count(*)::int AS n FROM tasks WHERE project_id=$1', [projectA])).rows).toEqual([{n: 2}]);
  });

  it('reopens the same requested work, deduplicates current names and dates, and repairs deleted Task links', async () => {
    await db.pool.query("UPDATE spaces SET type='household' WHERE id=$1", [space]);
    await bind(projectA);
    const {application_id} = await ok(command('application.create', {...phd, checklist: 'empty'}));
    const add = (label: string, due_on: string) => command('item.create', {
      application_id, kind: 'supplement', label, due_on, evidence: 'Requested by admissions',
    });
    const {item_id, task_id} = await ok(add('Transcript', future(3)));
    const detail = () => ok(read('application.get', {application_id}));
    const item = async () => (await detail()).items.find((row: {id:string}) => row.id === item_id);
    const patch = async (input: Record<string, unknown>) => command('item.update', {
      application_id, item_id, expected_revision: (await item()).revision, ...input,
    });
    await ok(patch({transition: 'cancel'}));
    expect(reason(await add('Transcript', future(3)))).toBe('item_reopen_required');
    expect(reason(await add('Transcript', future(4)))).toBe('item_reopen_required');
    expect((await detail()).history[0]).toMatchObject({operation: 'item.update',
      changes: expect.arrayContaining([{area: 'deadline', field: 'state', before: 'action', after: 'cancelled'}])});
    await ok(patch({transition: 'reopen', label: 'Certified transcript', due_on: future(4)}));
    await ok(action('task.update', {task_id, due_at: future(5)}));
    expect(await ok(add(' Certified   Transcript ', future(5)))).toMatchObject({item_id, task_id, created: false});
    expect(reason(await add('Certified transcript', future(4)))).toBe('item_date_conflict');

    await ok(action('task.delete', {task_id}));
    expect(await item()).toMatchObject({due_on: future(4), state: 'action', task_id: null, task_unavailable: true});
    const calendar = await app.inject({method: 'GET', url:
      `/api/v1/calendar/application-tasks?start_date=${future(1)}&end_date=${future(7)}&time_zone=UTC`});
    expect(calendar.json().items).toContainEqual(expect.objectContaining({id: item_id, application_id, due_at: future(4)+'T00:00:00.000Z'}));
    await scanPhdApplicationReminders(config, new Date(future(4)+'T00:00:00Z'));
    // The owner gets the fallback item reminder. Each shared reader gets one shared alert.
    const delivered = await db.pool.query("SELECT user_id FROM activity_records WHERE payload_json->>'application_id'=$1",[application_id]);
    expect(delivered.rows.map(row=>row.user_id).sort()).toEqual([owner,writer,viewer].sort());
    await ok(patch({link_task: true}));
    const rebuilt = await item();
    expect(rebuilt).toMatchObject({id: item_id, due_on: future(4), task_id: expect.any(String)});
    expect(rebuilt.task_id).not.toBe(task_id);
  });

  it('keeps a reopened portal actionable through later progress, once per calendar and reminder', async () => {
    await db.pool.query("UPDATE spaces SET type='household' WHERE id=$1", [space]);
    await bind(projectA);
    const {application_id, task_ids: [task_id]} = await ok(command('application.create', {...phd, create_tasks: true,
      items: [{kind: 'application', due_on: future(3)}]}));
    const item = async () => (await ok(read('application.get', {application_id}))).items[0];
    await ok(action('task.set_status', {task_id, status: 'done'}));
    await ok(command('application.update_status', {application_id, status: 'under_review'}));
    await ok(action('task.set_status', {task_id, status: 'ready'}));
    await ok(command('application.update_status', {application_id, status: 'rejected'}));
    expect((await db.pool.query('SELECT status FROM tasks WHERE id=$1', [task_id])).rows[0].status).toBe('cancelled');
    await ok(command('application.update_status', {application_id, status: 'interview'}));
    const current = await item();
    expect(current).toMatchObject({state: 'done', task_open: true});
    expect(current.settlement_pending).toBeUndefined();
    expect(current.can_reopen).toBeUndefined();
    for (const transition of ['settle_task','reopen']) {
      expect(reason(await command('item.update', {application_id, item_id: current.id,
        expected_revision: current.revision, transition}))).toBe('item_transition_invalid');
    }
    const agenda = await app.inject({method: 'GET',
      url: `/api/v1/calendar/application-tasks?start_date=${future(1)}&end_date=${future(5)}&time_zone=UTC`});
    expect(agenda.json().items).toMatchObject([{id: task_id}]);
    for (let i=0; i<2; i++) await scanPhdApplicationReminders(config, new Date(future(3)+'T00:00:00Z'));
    expect((await db.pool.query('SELECT id FROM activity_records WHERE source_task_id=$1', [task_id])).rowCount).toBe(1);
  });

  it('confirms a sent supplement after Task deletion without sending it again', async () => {
    await bind(projectA);
    const {application_id} = await ok(command('application.create', phd));
    const {item_id, task_id, revision} = await ok(command('item.create', {
      application_id, kind: 'supplement', label: 'Transcript', evidence: 'Registrar request',
    }));
    const patch = (transition: string, expected_revision: number) => command('item.update', {
      application_id, item_id, transition, expected_revision, evidence: 'Registrar receipt',
    });
    const sent = await ok(patch('sent', revision));
    await ok(action('task.delete', {task_id}));
    as(viewer);
    expect((await patch('confirmed', sent.revision)).statusCode).toBeGreaterThanOrEqual(400);
    as(owner);
    await ok(patch('confirmed', sent.revision));
    expect((await db.pool.query('SELECT state,task_id,prior_task_id FROM plugin_phd_application.application_items WHERE id=$1', [item_id])).rows)
      .toEqual([{state: 'done', task_id: null, prior_task_id: task_id}]);
  });

  it('clears a mistaken inferred submission before the real review',async()=>{
    await bind(projectA);
    const {application_id,task_ids:[portal]} = await ok(command('application.create',{...phd,create_tasks:true,
      items:[{kind:'application',due_on:future(4)}]}));
    const progress = (status:string)=>ok(command('application.update_status',{application_id,status}));
    await progress('under_review');
    await progress('preparing');
    await ok(action('task.set_status',{task_id:portal,status:'ready'}));
    await progress('under_review');
    expect((await db.pool.query('SELECT status FROM tasks WHERE id=$1',[portal])).rows[0].status).toBe('done');
  });

  it('keeps independent requests after acceptance and only restores Tasks cancelled by rejected progress', async () => {
    await bind(projectA);
    const {application_id, task_ids: [portal]} = await ok(command('application.create', {...phd, create_tasks: true,
      items: [{kind: 'application', due_on: future(3)}]}));
    const independent = (kind: string, label: string) => ok(command('item.create', {
      application_id, kind, label, due_on: future(4), evidence: 'Independent requirement',
    }));
    const {task_id: supplement} = await independent('supplement', 'Final transcript');
    const {task_id: funding} = await independent('funding', 'Separate fellowship');
    await ok(action('task.set_status', {task_id: funding, status: 'cancelled'}));
    const progress = (status: string) => ok(command('application.update_status', {application_id, status}));
    const status = async (id: string) => (await db.pool.query('SELECT status FROM tasks WHERE id=$1', [id])).rows[0]?.status;
    await progress('rejected');
    expect(await status(supplement)).toBe('cancelled');
    await progress('preparing');
    expect(await status(supplement)).toBe('inbox');
    expect(await status(funding)).toBe('cancelled');
    await ok(action('task.set_status', {task_id: funding, status: 'ready'}));
    await progress('offer');
    const {task_id: reply} = await independent('offer_reply', 'Respond by deadline');
    const proposal = await command('application.propose_status', {application_id, status: 'accepted'});
    await ok(action('proposal.accept', {proposal_id: proposal.json().proposal_id}));
    expect(await status(portal)).toBe('done');
    expect(await status(reply)).toBe('done');
    expect(await status(supplement)).toBe('inbox');
    expect(await status(funding)).toBe('ready');
  });

  it('a person runs an application end to end: deadlines as Board Tasks, checklist, references, progress and an approved decision', async () => {
    await bind(projectA);
    const created = await ok(command('application.create', {...phd, items: [{kind: 'funding', due_on: future(40)}, {kind: 'application', due_on: future(20)}], create_tasks: true}));
    expect(created.task_ids).toHaveLength(2);
    const tasks = (await db.pool.query(`SELECT id,title,project_id,due_at FROM tasks WHERE id=ANY($1::varchar[]) ORDER BY due_at`, [created.task_ids])).rows;
    expect(tasks.map(t => t.project_id)).toEqual([projectA, projectA]);
    expect(tasks[0].title).toBe('Submit application — ETH Zurich, PhD in Computer Science');
    // The PhD track's checklist.
    const listed = await ok(read('application.list'));
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({status: 'planning', track: 'phd', deadline_count: 2, materials: {done: 0, total: 7}, next_deadline: {kind: 'application', due_on: future(20)}, source: phd.source});
    let detail = await ok(read('application.get', {application_id: created.application_id}));
    expect(detail.materials.map((m: {kind: string}) => m.kind)).toEqual(['cv', 'statement', 'research_proposal', 'transcript', 'reference', 'writing_sample', 'language_test']);
    // Edits need the current revision; a stale one is a translated conflict, not an overwrite.
    const updated = await ok(command('application.update', {application_id: created.application_id, revision: 1, notes: 'Ask about funding'}));
    const stale = await command('application.update', {application_id: created.application_id, revision: 1, notes: 'Overwrite'});
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({code: 'operation_conflict', metadata: {reason: 'revision_conflict'}});
    // A material references a core object; its title comes through the core read gate.
    const cv = detail.materials[0];
    await ok(command('material.update', {material_id: cv.id, status: 'ready', reference: {type: 'task', id: tasks[0].id}}));
    detail = await ok(read('application.get', {application_id: created.application_id}));
    expect(detail.application).toMatchObject({notes: 'Ask about funding', revision: updated.revision + 1});
    expect(detail.materials[0]).toMatchObject({status: 'ready', reference: {type: 'task', id: tasks[0].id, title: tasks[0].title, available: true}});
    // Removing a deadline keeps its Board Task.
    await ok(command('item.update', {application_id: created.application_id, item_id: detail.items[1].id,
      expected_revision: detail.items[1].revision, transition: 'cancel'}));
    expect((await db.pool.query('SELECT count(*)::int AS n FROM tasks WHERE id=$1', [tasks[1].id])).rows[0].n).toBe(1);
    // Reversible progress is direct; a consequential decision waits for approval.
    await ok(command('application.update_status', {application_id: created.application_id, status: 'ready'}));
    expect((await command('application.update_status', {application_id: created.application_id, status: 'submitted'})).statusCode).toBe(422);
    const proposed = await command('application.propose_status', {application_id: created.application_id, status: 'submitted', result_note: 'Portal confirmation 123'});
    expect(proposed.statusCode, proposed.body).toBe(202);
    const proposalId = proposed.json().proposal_id as string;
    expect((await ok(read('application.list'))).items[0].status).toBe('ready');
    await ok(action('proposal.accept', {proposal_id: proposalId}));
    expect((await ok(read('application.list'))).items[0]).toMatchObject({status: 'submitted', result_note: 'Portal confirmation 123'});
    const summary = await ok(read('application.summary'));
    expect(summary).toMatchObject({total: 1, open: 1, by_status: {submitted: 1}, materials: {done: 1, total: 7}});
    expect(summary.upcoming).toEqual([]);
    expect((await db.pool.query('SELECT status FROM tasks WHERE id=$1', [tasks[0].id])).rows).toEqual([{status: 'done'}]);
    // A recorded final decision is not overwritten by a direct progress edit.
    const accept = await command('application.propose_status', {application_id: created.application_id, status: 'accepted'});
    await ok(action('proposal.accept', {proposal_id: accept.json().proposal_id}));
    const reverted = await command('application.update_status', {application_id: created.application_id, status: 'preparing'});
    expect(reverted.json().error).toMatchObject({code: 'operation_conflict', metadata: {reason: 'status_decided'}});
  });

  it('projects elapsed deadlines and required materials while keeping private applications out of a member Overview', async () => {
    await bind(projectA);
    const {application_id} = await ok(command('application.create', {
      ...phd, items: [{kind: 'application', due_on: future(-2)}, {kind: 'references', due_on: future(3)}], create_tasks: true,
    }));
    const privateRecord = await ok(command('application.create', {...phd, program: 'Private programme'}));
    await db.pool.query('UPDATE plugin_phd_application.applications SET project_shared=false WHERE id=$1', [privateRecord.application_id]);
    const overview = () => ok(read('application.summary', {include_overview: true}));
    expect((await overview()).overview.records).toHaveLength(2);
    as(viewer);
    const result = await overview();
    expect(result.upcoming.map((d: {kind: string}) => d.kind)).toEqual(['references']);
    expect(result.overview.records).toMatchObject([{
      id: application_id, status: 'planning', pending_materials: 4,
      items: [
        {kind: 'application', due_on: future(-2), task_id: expect.any(String)},
        {kind: 'references', due_on: future(3), task_id: expect.any(String)},
      ],
    }]);
    expect((await ok(read('application.summary'))).overview).toBeUndefined();

    // A linked Task's closed state comes through the Core reference gate, so the Overview can
    // settle a deadline whose Task the Board omits (cancelled) instead of reviving it.
    as(owner);
    const [submit, references] = result.overview.records[0].items as {id: string; task_id: string}[];
    await ok(action('task.set_status', {task_id: submit.task_id, status: 'done'}));
    await ok(action('task.set_status', {task_id: references.task_id, status: 'cancelled'}));
    const closedState = async () => (await overview()).overview.records.find((r: {id: string}) => r.id === application_id).items;
    expect(await closedState()).toMatchObject([
      {id: submit.id, task_id: submit.task_id, state: 'done'},
      {id: references.id, task_id: references.task_id, state: 'cancelled'},
    ]);
    await ok(action('task.set_status', {task_id: submit.task_id, status: 'ready'}));
    expect((await closedState())[0]).toMatchObject({state: 'action'});
    // A Task the reader cannot reach through the reference gate releases neither its id nor its state.
    const other = await action('task.create', {project_id: projectB, title: 'Other Project task'});
    expect(other.statusCode, other.body).toBe(201);
    const elsewhere = other.json().data.task_id as string;
    await ok(action('task.set_status', {task_id: elsewhere, status: 'cancelled'}));
    await db.pool.query('UPDATE plugin_phd_application.application_items SET task_id=$1 WHERE id=$2', [elsewhere, references.id]);
    const unreachable = (await closedState())[1];
    expect(unreachable).toMatchObject({id: references.id, task_id: null});
    expect(unreachable).toMatchObject({state: 'action', due_on: future(3), task_unavailable: true});
  });

  it('records application changes once and reads them under live Project and record permissions', async () => {
    await bind(projectA);
    const {application_id} = await ok(command('application.create', {...phd, checklist: 'empty'}));
    const detail = () => ok(read('application.get', {application_id}));
    const statusInput = {project_id: projectA, application_id, status: 'ready'};
    const key = randomUUID();
    await ok(action(opId('application.update_status'), statusInput, key));
    await ok(action(opId('application.update_status'), statusInput, key));
    await ok(command('application.update_status', {application_id, status: 'ready'}));
    expect((await detail()).history).toEqual([
      expect.objectContaining({source: 'user', actor_id: owner, changes: [{area: 'application', field: 'status', before: 'planning', after: 'ready'}]}),
      expect.objectContaining({operation: 'application.create'}),
    ]);

    as(writer);
    await ok(command('item.create', {application_id, kind: 'interview', due_on: future(10), label: 'private deadline text'}));
    await ok(command('contact.create', {application_ids: [application_id], name: 'Reference', role: 'referee', email: 'private@example.test'}));
    as(owner);
    const pending = await command('application.propose_status', {application_id, status: 'submitted', result_note: ' private portal receipt '});
    expect(pending.statusCode).toBe(202);
    expect((await detail()).history.every((entry: {source: string}) => entry.source !== 'proposal')).toBe(true);
    await ok(action('proposal.accept', {proposal_id: pending.json().proposal_id}));
    as(viewer);
    const history = (await detail()).history;
    expect(history).toEqual(expect.arrayContaining([
      expect.objectContaining({source: 'proposal', actor_id: owner, changes: expect.arrayContaining([
        {area: 'application', field: 'status', before: 'ready', after: 'submitted'},
      ])}),
      expect.objectContaining({actor_id: writer, changes: expect.arrayContaining([
        {area: 'deadline', field: 'added', before: null, after: future(10)},
      ])}),
      expect.objectContaining({changes: [{area: 'contact', field: 'added', before: null, after: 'referee'}]}),
    ]));
    expect(JSON.stringify(history)).not.toMatch(/private@example|private portal receipt|private deadline text/);
    expect((await ok(read('application.summary'))).recent_changes).toEqual(history);

    // Model a legacy private record and a later share. Earlier private writes stay private.
    await db.pool.query('UPDATE plugin_phd_application.applications SET project_shared=false WHERE space_id=$1 AND id=$2', [space, application_id]);
    expect((await read('application.get', {application_id})).statusCode).toBe(422);
    expect((await ok(read('application.summary'))).recent_changes).toEqual([]);
    as(owner);
    await ok(command('item.create', {application_id, kind: 'other', due_on: future(30)}));
    expect((await detail()).history).toHaveLength(history.length + 1);
    await ok(command('application.share', {application_ids: [application_id]}));
    as(viewer);
    expect((await detail()).history).toEqual(history);

    // A contact linked to both a private and shared application remains private on both.
    as(owner);
    const personal = await ok(command('application.create', {...phd, program: 'Private test application', checklist: 'empty'}));
    await db.pool.query('UPDATE plugin_phd_application.applications SET project_shared=false WHERE space_id=$1 AND id=$2', [space, personal.application_id]);
    const contact = await ok(command('contact.create', {
      application_ids: [application_id, personal.application_id], name: 'Private referee', role: 'referee',
    }));
    await ok(command('contact.update', {contact_id: contact.contact_id, role: 'supervisor'}));
    expect((await detail()).history[0]).toMatchObject({changes: [{area: 'contact', field: 'role', before: 'referee', after: 'supervisor'}]});
    as(viewer);
    expect((await detail()).history).toEqual(history);
  });

  it('rolls back the application mutation if history cannot be appended', async () => {
    await bind(projectA);
    const {application_id} = await ok(command('application.create', {...phd, checklist: 'empty'}));
    await db.pool.query(`ALTER TABLE plugin_phd_application.application_history
      ADD CONSTRAINT test_history_failure CHECK (operation <> 'application.update_status') NOT VALID`);
    try {
      const result = await command('application.update_status', {application_id, status: 'ready'});
      expect(result.statusCode).toBe(500);
      const detail = await ok(read('application.get', {application_id}));
      expect(detail.application).toMatchObject({status: 'planning', revision: 1});
      expect(detail.history).toHaveLength(1);
    } finally {
      await db.pool.query('ALTER TABLE plugin_phd_application.application_history DROP CONSTRAINT test_history_failure');
    }
  });

  it('refuses script links, other Projects and archived records', async () => {
    await bind(projectA);
    expect((await command('application.create', {...phd, source: {url: 'javascript:alert(1)'}})).statusCode).toBe(422);
    expect((await command('application.create', phd, projectB)).statusCode).toBe(404);
    const {application_id} = await ok(command('application.create', {...phd, checklist: 'empty'}));
    expect((await ok(read('application.get', {application_id}))).materials).toEqual([]);
    const {material_id} = await ok(command('material.add', {application_id, kind: 'cv'}));
    await ok(command('application.update', {application_id, revision: 2, archived: true}));
    expect((await ok(read('application.list'))).items).toEqual([]);
    expect((await ok(read('application.list', {include_archived: true}))).items[0]).toMatchObject({archived: true});
    for (const refused of [await command('material.add', {application_id, kind: 'cv'}), await command('material.update', {material_id, status: 'ready'}), await command('material.remove', {material_id})]) {
      expect(refused.json().error).toMatchObject({code: 'operation_conflict', metadata: {reason: 'application_archived'}});
    }
    // Its details are read-only too, also when combined with a restore; restoring alone is allowed.
    for (const edit of [{notes: 'Edited while archived'}, {institution: 'Elsewhere'}, {source: null}, {archived: false, program: 'Changed'}]) {
      const refused = await command('application.update', {application_id, revision: 3, ...edit});
      expect(refused.json().error, JSON.stringify(edit)).toMatchObject({code: 'operation_conflict', metadata: {reason: 'application_archived'}});
    }
    expect((await rows('applications'))[0]).toMatchObject({institution: phd.institution, program: phd.program, notes: null, source_url: phd.source.url, revision: 3});
    expect((await rows('applications'))[0].archived_at).not.toBeNull();
    await ok(command('application.update', {application_id, revision: 3, archived: false}));
    await ok(command('application.update', {application_id, revision: 4, notes: 'Edited after restoring'}));
    await ok(command('material.add', {application_id, kind: 'portfolio', label: 'Code samples', required: false}));
  });

  it('Project writers can maintain another member’s shared application and its child records', async () => {
    await bind(projectA);
    const mine = await ok(command('application.create', phd));
    const privateRecord = await ok(command('application.create', {...phd, program: 'Private legacy record'}));
    await db.pool.query('UPDATE plugin_phd_application.applications SET project_shared=false WHERE id=$1', [privateRecord.application_id]);
    const contact = await ok(command('contact.create', {name: 'Project supervisor', role: 'supervisor', application_ids: [mine.application_id]}));
    as(writer);
    const theirs = await ok(command('application.create', {...phd, institution: 'EPFL'}));
    expect((await ok(read('application.list'))).items).toEqual(expect.arrayContaining([
      expect.objectContaining({id: mine.application_id, owned_by_caller: false}),
      expect.objectContaining({id: theirs.application_id, owned_by_caller: true}),
    ]));
    const application_id = mine.application_id as string;
    await ok(command('application.update', {application_id, revision: mine.revision, notes: 'Team notes'}));
    await ok(command('application.update_status', {application_id, status: 'preparing'}));
    await ok(command('application.record_submission', {application_id, evidence: 'Verified submission'}));
    const funding = await ok(command('application.create', {track: 'funding', institution: 'Funder', program: 'Scholarship', submission: 'separate', applies_to: [application_id]}));
    const link = {funding_id: funding.application_id, application_id};
    await ok(command('funding.unlink', link));
    await ok(command('funding.link', link));
    const interview = await ok(command('item.create', {application_id, kind: 'interview', due_on: future(6)}));
    const moved = await ok(command('item.update', {application_id, item_id: interview.item_id, expected_revision: interview.revision, due_on: future(8)}));
    const {material_id} = await ok(command('material.add', {application_id, kind: 'cv'}));
    await ok(command('material.update', {material_id, status: 'ready'}));
    await ok(command('contact.update', {contact_id: contact.contact_id, application_ids: [application_id, theirs.application_id], affiliation: 'Shared lab'}));
    await ok(command('contact.log_event', {contact_id: contact.contact_id, occurred_on: future(0), channel: 'meeting', direction: 'outbound', response: 'positive', summary: 'Team met the supervisor'}));
    expect((await ok(read('application.get', {application_id}))).funding).toEqual([expect.objectContaining({id: funding.application_id})]);
    expect((await ok(read('contact.list', {application_id: theirs.application_id}))).items).toMatchObject([{id: contact.contact_id, affiliation: 'Shared lab'}]);
    await ok(command('item.update', {application_id, item_id: moved.item_id, expected_revision: moved.revision, transition: 'cancel'}));
    await ok(command('material.remove', {material_id}));
    const foreign = await command('application.update_status', {application_id: privateRecord.application_id, status: 'preparing'});
    expect(foreign.json().error).toMatchObject({metadata: {reason: 'application_not_found'}});
    as(viewer);
    expect((await ok(read('application.list'))).items).toHaveLength(3);
    expect((await ok(read('application.get', {application_id: mine.application_id}))).application).toMatchObject({id: mine.application_id, owned_by_caller: false});
    expect((await command('application.create', phd)).statusCode).toBe(404);
    expect((await command('item.create', {application_id, kind: 'interview', due_on: future(9)})).statusCode).toBe(404);
    expect((await command('contact.update', {contact_id: contact.contact_id, name: 'Denied'})).statusCode).toBe(404);
    expect((await read('application.list', {}, projectB)).statusCode).toBe(404);
    expect((await db.pool.query(`SELECT owner_user_id,viewer_user_id FROM content_access_logs WHERE space_id=$1 AND resource_type='plugin_phd_application' AND resource_id=$2`,
      [space, mine.application_id])).rows).toEqual(expect.arrayContaining([
        {owner_user_id: owner, viewer_user_id: writer}, {owner_user_id: owner, viewer_user_id: viewer},
      ]));
  });

  it('contacts and events use Project authority while historical private contacts stay private', async () => {
    await bind(projectA);
    const {application_id} = await ok(command('application.create', phd));
    const {contact_id} = await ok(command('contact.create', {application_ids: [application_id], name: 'Prof. Ada Example', role: 'supervisor', email: 'ada@example.edu', affiliation: 'Systems Group'}));
    await ok(command('contact.log_event', {contact_id, occurred_on: future(-3), channel: 'email', direction: 'outbound', summary: 'Sent CV and research interests', response: 'awaiting', next_step: 'Follow up in two weeks'}));
    await ok(command('contact.log_event', {contact_id, occurred_on: future(-1), channel: 'email', direction: 'inbound', summary: 'Invited to a call', response: 'positive'}));
    const contacts = await ok(read('contact.list', {application_id}));
    expect(contacts.items).toEqual([expect.objectContaining({id: contact_id, name: 'Prof. Ada Example', events: 2, last_event: {occurred_on: future(-1), channel: 'email', direction: 'inbound', response: 'positive', next_step: null}})]);
    expect((await ok(read('contact.list_events', {contact_id}))).items.map((e: {summary: string}) => e.summary)).toEqual(['Invited to a call', 'Sent CV and research interests']);
    expect((await command('contact.create', {name: 'Bad', role: 'referee', email: 'not-an-email'})).statusCode).toBe(422);
    const legacy = await ok(command('contact.create', {name: 'Legacy private referee', role: 'referee'}));
    await db.pool.query('UPDATE plugin_phd_application.application_contacts SET project_shared=false WHERE id=$1', [legacy.contact_id]);
    const run = await agentRun(owner, projectA, ['contact.list', 'contact.log_event', 'application.list']);
    const listed = await agentCall(run, 'contact.list', {project_id: projectA});
    expect(listed.httpStatus, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.data).toMatchObject({items: [{id: contact_id}]});
    expect(JSON.stringify(listed.body)).not.toContain('Legacy private referee');
    const logged = await agentCall(run, 'contact.log_event', {project_id: projectA, contact_id, occurred_on: future(0), channel: 'email', direction: 'outbound', summary: 'Followed up', response: 'awaiting'});
    expect(logged.httpStatus, JSON.stringify(logged.body)).toBe(200);
    expect(logged.body.data).toEqual({event_id: expect.any(String)});
    expect(await rows('application_contact_events')).toHaveLength(3);
    expect((await agentCall(run, 'application.list', {project_id: projectA})).httpStatus).toBe(200);

    const input = {project_id: projectA, name: 'Another Supervisor', role: 'supervisor'};
    const writerRun = await agentRun(writer, projectA, ['application.create', 'contact.create']);
    expect((await agentCall(writerRun, 'application.create', {project_id: projectA, ...phd})).httpStatus).toBe(200);
    expect((await agentCall(writerRun, 'contact.create', input)).httpStatus).toBe(200);
    const viewerRun = await agentRun(viewer, projectA, ['application.create', 'contact.create']);
    expect((await agentCall(viewerRun, 'application.create', {project_id: projectA, ...phd})).httpStatus).toBe(404);
    expect((await agentCall(viewerRun, 'contact.create', input)).httpStatus).toBe(404);
    expect(await rows('application_contacts')).toEqual([
      expect.objectContaining({user_id: owner, project_id: projectA, id: contact_id}),
      expect.objectContaining({user_id: owner, project_id: projectA, id: legacy.contact_id}),
      expect.objectContaining({user_id: writer, project_id: projectA, name: input.name}),
    ]);
  });

  it('a shared Agent Run reads shared applications and a person can share selected legacy rows', async () => {
    await bind(projectA);
    const {application_id} = await ok(command('application.create', {...phd, notes: 'Legacy funding plan', items: [{kind: 'application', due_on: future(9)}]}));
    const other = await ok(command('application.create', {...phd, institution: 'Another legacy application'}));
    await db.pool.query(`UPDATE plugin_phd_application.applications SET project_shared=false WHERE space_id=$1 AND id=ANY($2::text[])`,
      [space, [application_id, other.application_id]]);
    as(writer);
    const theirs = await ok(command('application.create', {...phd, institution: 'EPFL'}));
    expect((await command('application.share', {application_ids: [application_id]})).statusCode).toBe(422);
    as(owner);
    const tools = ['application.list', 'application.get', 'application.summary'];
    const solo = await agentRun(owner, projectA, tools);
    expect((await agentCall(solo, 'application.get', {project_id: projectA, application_id})).httpStatus).toBe(200);
    const room = await agentRun(owner, projectA, tools, await sharedRoom([owner, writer]));
    const publicError = (r: OperationToolResponse) => { const {request_id: _r, ...error} = (r.body as {error: Record<string, unknown>}).error; return {status: r.httpStatus, error}; };
    const get = (id: string) => agentCall(room, 'application.get', {project_id: projectA, application_id: id});
    const hidden = publicError(await get(randomUUID()));
    expect(hidden.status).toBe(404);
    expect(publicError(await get(application_id))).toEqual(hidden);
    const listed = await agentCall(room, 'application.list', {project_id: projectA});
    expect(listed.body).toMatchObject({data: {items: [expect.objectContaining({id: theirs.application_id})]}});

    await ok(command('application.share', {application_ids: [application_id]}));
    const detail = await get(application_id);
    expect(detail.httpStatus, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body).toMatchObject({data: {application: {id: application_id, notes: 'Legacy funding plan'}, items: [{due_on: future(9)}]}});
    expect(publicError(await get(other.application_id))).toEqual(hidden);
    expect((await agentCall(room, 'application.summary', {project_id: projectA})).body).toMatchObject({data: {total: 2}});
    expect((await db.pool.query(`SELECT viewer_user_id,owner_user_id FROM content_access_logs WHERE space_id=$1 AND run_id=$2 AND resource_id=$3 AND resource_type='plugin_phd_application'`,
      [space, room, application_id])).rows).toContainEqual({viewer_user_id: writer, owner_user_id: owner});
  });

  it('an older decision Proposal cannot overwrite a newer approved one: it is frozen to the revision it was proposed for', async () => {
    await bind(projectA);
    const {application_id} = await ok(command('application.create', phd));
    const older = await command('application.propose_status', {application_id, status: 'submitted'});
    const newer = await command('application.propose_status', {application_id, status: 'withdrawn'});
    expect([older.statusCode, newer.statusCode]).toEqual([202, 202]);
    await ok(action('proposal.accept', {proposal_id: newer.json().proposal_id}));
    expect((await ok(read('application.list'))).items[0].status).toBe('withdrawn');
    // Approving the older draft now applies nothing: its frozen revision no longer matches, so the
    // canonical accept decides it as superseded (committed), and the newer decision stands.
    const olderId = older.json().proposal_id as string, key = randomUUID();
    const stale = await action('proposal.accept', {proposal_id: olderId}, key);
    expect(stale.statusCode, stale.body).toBe(200);
    expect(stale.json().data).toMatchObject({proposal: {id: olderId, status: 'superseded'}, result_type: 'operation_failure', result: {error: {code: 'operation_approval_superseded'}}});
    expect(await proposalStatus(olderId)).toBe('superseded');
    const linkedState = async (id: string) => (await db.pool.query<{state: string}>('SELECT state FROM operation_idempotency WHERE proposal_id=$1', [id])).rows[0]?.state;
    expect(await linkedState(olderId)).toBe('superseded');
    // A retry of the same accept replays its receipt; a new accept finds nothing left to decide,
    // and nothing is applied either way.
    const replay = await action('proposal.accept', {proposal_id: olderId}, key);
    expect([replay.statusCode, replay.json().data]).toEqual([200, stale.json().data]);
    expect((await action('proposal.accept', {proposal_id: olderId})).statusCode).toBe(404);
    expect((await action('proposal.reject', {proposal_id: olderId})).statusCode).not.toBe(200);
    expect((await ok(read('application.list'))).items[0]).toMatchObject({status: 'withdrawn'});
    expect(await proposalStatus(newer.json().proposal_id)).toBe('accepted');
    // Any edit after proposing (here the facts) also supersedes it; a fresh Proposal applies.
    const pending = await command('application.propose_status', {application_id, status: 'accepted'});
    const current = (await ok(read('application.get', {application_id}))).application.revision;
    await ok(command('application.update', {application_id, revision: current, notes: 'Changed after proposing'}));
    const afterEdit = await action('proposal.accept', {proposal_id: pending.json().proposal_id});
    expect(afterEdit.json().data).toMatchObject({proposal: {status: 'superseded'}, result_type: 'operation_failure'});
    expect(await linkedState(pending.json().proposal_id)).toBe('superseded');
    expect((await ok(read('application.list'))).items[0].status).toBe('withdrawn');
    const fresh = await command('application.propose_status', {application_id, status: 'accepted'});
    await ok(action('proposal.accept', {proposal_id: fresh.json().proposal_id}));
    expect((await ok(read('application.list'))).items[0].status).toBe('accepted');
  });

  it('the first accept of an expired decision Proposal commits its request as expired and applies nothing', async () => {
    await bind(projectA);
    const {application_id} = await ok(command('application.create', phd));
    const proposed = await command('application.propose_status', {application_id, status: 'submitted'});
    expect(proposed.statusCode, proposed.body).toBe(202);
    const id = proposed.json().proposal_id as string, key = randomUUID();
    await db.pool.query(`UPDATE proposals SET expires_at=now()-interval '1 second' WHERE id=$1`, [id]);
    const linkedState = async () => (await db.pool.query<{state: string}>('SELECT state FROM operation_idempotency WHERE proposal_id=$1', [id])).rows[0]?.state;
    // No cleanup has run: the API accept itself is the first to see the expiry, and its write commits.
    expect(await linkedState()).toBe('pending_approval');
    const expired = await action('proposal.accept', {proposal_id: id}, key);
    expect(expired.statusCode, expired.body).toBe(200);
    expect(expired.json().data).toMatchObject({proposal: {id, status: 'pending', expired: true}, result_type: 'operation_failure', result: {error: {code: 'operation_approval_expired'}}});
    expect(await linkedState()).toBe('expired');
    expect(await proposalStatus(id)).toBe('pending');
    // The same key replays the receipt; a new accept has nothing left to decide.
    const replay = await action('proposal.accept', {proposal_id: id}, key);
    expect([replay.statusCode, replay.json().data]).toEqual([200, expired.json().data]);
    expect((await action('proposal.accept', {proposal_id: id})).statusCode).toBe(404);
    expect(await linkedState()).toBe('expired');
    expect((await ok(read('application.list'))).items[0].status).not.toBe('submitted');
    // An unexpired decision Proposal still applies normally.
    const fresh = await command('application.propose_status', {application_id, status: 'submitted'});
    await ok(action('proposal.accept', {proposal_id: fresh.json().proposal_id}));
    expect((await ok(read('application.list'))).items[0].status).toBe('submitted');
  });

  it('after retention prunes an expired decision request, a new accept or reject cannot decide it; unlinked Proposals still decide', async () => {
    await bind(projectA);
    const {application_id} = await ok(command('application.create', phd));
    const propose = async () => { const r = await command('application.propose_status', {application_id, status: 'submitted'}); expect(r.statusCode, r.body).toBe(202); return r.json().proposal_id as string; };
    const linkedRows = async (id: string) => (await db.pool.query('SELECT 1 FROM operation_idempotency WHERE proposal_id=$1', [id])).rowCount;
    const age = (id: string) => db.pool.query(`UPDATE operation_idempotency SET terminal_at=now()-interval '8 days' WHERE proposal_id=$1`, [id]);
    // One was first accepted after expiry (its receipt kept); the other expired untouched and only cleanup saw it.
    const accepted = await propose(), untouched = await propose(), key = randomUUID();
    await db.pool.query(`UPDATE proposals SET expires_at=now()-interval '1 second' WHERE id = ANY($1)`, [[accepted, untouched]]);
    expect((await action('proposal.accept', {proposal_id: accepted}, key)).json().data).toMatchObject({result_type: 'operation_failure', result: {error: {code: 'operation_approval_expired'}}});
    await pruneOperationRequests(db.pool);
    expect((await db.pool.query<{state: string}>('SELECT state FROM operation_idempotency WHERE proposal_id=$1', [untouched])).rows[0]?.state).toBe('expired');
    await age(accepted); await age(untouched);
    await pruneOperationRequests(db.pool);
    for (const id of [accepted, untouched]) {
      expect(await linkedRows(id)).toBe(0);
      expect((await db.pool.query('SELECT operation_request_linked FROM proposals WHERE id=$1', [id])).rows[0]).toEqual({operation_request_linked: true});
      // The frozen revision and requester are gone: no new key reaches the applier or rejects it.
      const accept = await action('proposal.accept', {proposal_id: id});
      expect(accept.statusCode, accept.body).toBe(404);
      const reject = await action('proposal.reject', {proposal_id: id});
      expect(reject.statusCode, reject.body).toBe(404);
      expect(await proposalStatus(id)).toBe('pending');
    }
    // The kept receipt of the first accept is refused too, since its result gate cannot be rechecked.
    expect((await action('proposal.accept', {proposal_id: accepted}, key)).statusCode).toBe(410);
    expect((await ok(read('application.list'))).items[0].status).not.toBe('submitted');
    // An unlinked (legacy) Proposal has no marker and decides normally.
    const legacy = randomUUID();
    await db.pool.query(`INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,created_at,updated_at,created_by_user_id,owner_user_id)
      VALUES ($1,$2,$3,'follow_up_task','pending','low','normal','Legacy',$4::jsonb,now(),now(),$5,$5)`, [legacy, space, projectA, JSON.stringify({task: {title: 'Legacy follow-up'}}), owner]);
    const rejected = await action('proposal.reject', {proposal_id: legacy});
    expect(rejected.statusCode, rejected.body).toBe(200);
    expect(await proposalStatus(legacy)).toBe('rejected');
    // A fresh decision Proposal still applies.
    await ok(action('proposal.accept', {proposal_id: await propose()}));
    expect((await ok(read('application.list'))).items[0].status).toBe('submitted');
  });

  it('in the Room, a superseded or expired decision Proposal is never reported or shown as applied, and nothing continues', async () => {
    await bind(projectA);
    const {application_id} = await ok(command('application.create', phd));
    const session = await sharedRoom([owner]);
    const run = await agentRun(owner, projectA, ['application.propose_status'], session);
    await db.pool.query(`UPDATE runs SET permission_snapshot_json=jsonb_set(permission_snapshot_json,'{tool_grants}',permission_snapshot_json->'tool_grants' || '[{"action_id":"proposal.decide"},{"action_id":"proposal.list_pending"}]'::jsonb) WHERE id=$1`, [run]);
    // The Run tool service validates this Run's own token.
    const token = await new PgRunToolIdentityRepository(db.pool).issue({id: run, space_id: space}, 60_000);
    const tool = (name: string, args: Record<string, unknown>) => callRunTool(config, run, token, name, args);
    const propose = async (status: string) => {
      const r = await agentCall(run, 'application.propose_status', {project_id: projectA, application_id, status});
      expect(r.httpStatus, JSON.stringify(r.body)).toBe(202);
      return (r.body as {proposal_id: string}).proposal_id;
    };
    const older = await propose('submitted'), newer = await propose('withdrawn'), stale = await propose('accepted');
    await ok(action('proposal.accept', {proposal_id: newer}));
    await db.pool.query(`UPDATE proposals SET expires_at=now()-interval '1 second' WHERE id=$1`, [stale]);
    // An expired Proposal is neither listed as awaiting a decision nor decided.
    const listed = await tool('proposal.list_pending', {});
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().proposals.map((p: {proposal_id: string}) => p.proposal_id)).toEqual([older]);
    // A refused Room decision is an HTTP 200 receipt with `ok: false`, never an HTTP error status.
    const refusal = (error: string) => ({ok: false, tool: 'proposal.decide', error_code: 'system_action_failed', error});
    const decide = (proposal_id: string, decision: 'accept' | 'reject') => tool('proposal.decide', {proposal_id, decision});
    for (const decision of ['accept', 'reject'] as const) {
      const expired = await decide(stale, decision);
      expect([expired.statusCode, expired.json()]).toEqual([200, refusal('That proposal has expired; nothing was decided or applied. Ask the person whether to propose it again.')]);
      expect(await proposalStatus(stale)).toBe('pending');
    }
    // An unlinked (legacy) expired Proposal of this conversation: the Room and both HTTP decisions
    // refuse it alike, and it stays pending.
    const legacy = randomUUID();
    await db.pool.query(`INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,created_at,updated_at,created_by_user_id,owner_user_id,created_by_run_id,expires_at)
      VALUES ($1,$2,$3,'follow_up_task','pending','low','normal','Legacy',$4::jsonb,now(),now(),$5,$5,$6,now()-interval '1 second')`, [legacy, space, projectA, JSON.stringify({task: {title: 'Legacy follow-up'}}), owner, run]);
    for (const decision of ['accept', 'reject'] as const) {
      const room = await decide(legacy, decision);
      expect([room.statusCode, room.json()]).toEqual([200, refusal('That proposal has expired; nothing was decided or applied. Ask the person whether to propose it again.')]);
      const http = await action(`proposal.${decision}`, {proposal_id: legacy});
      expect([http.statusCode, http.json().error?.code], http.body).toEqual([409, 'operation_approval_expired']);
    }
    expect(await proposalStatus(legacy)).toBe('pending');
    // The older draft's frozen revision no longer holds: the decision commits as superseded, which
    // the Agent must report as not applied, with no continuation.
    const superseded = await decide(older, 'accept');
    expect([superseded.statusCode, superseded.json()]).toEqual([200, refusal('Not applied: the request changed after this proposal was made, so it was closed as superseded. Read the current state before proposing again.')]);
    expect(await proposalStatus(older)).toBe('superseded');
    expect((await ok(read('application.list'))).items[0].status).toBe('withdrawn');
    // The Room card projection offers neither for a decision.
    const cards = await loadProjectChatActionPreviews(db.pool, space, run);
    expect(Object.fromEntries(cards.map(c => [c.proposal_id, c.status]))).toMatchObject({[older]: 'failed', [newer]: 'auto_applied', [stale]: 'failed'});
  });

  it('a material reference is saved only for a readable object of this Project, and is rechecked when read', async () => {
    await bind(projectA);
    const {application_id} = await ok(command('application.create', phd));
    const material = (await ok(read('application.get', {application_id}))).materials[0].id as string;
    const taskIn = async (project: string, title: string) => { const r = await action('task.create', {project_id: project, title}); expect(r.statusCode, r.body).toBe(201); return r.json().data.task_id as string; };
    const here = await taskIn(projectA, 'Draft SoP'), elsewhere = await taskIn(projectB, 'Other Project plan');
    // Missing, another Project's (which the person reads) and another person's private object are refused at save.
    as(writer);
    const theirs = await taskIn(projectA, 'Writer private task');
    await db.pool.query(`UPDATE tasks SET visibility='private',owner_user_id=$2 WHERE id=$1`, [theirs, writer]);
    as(owner);
    for (const id of [randomUUID(), elsewhere, theirs]) {
      const refused = await command('material.update', {material_id: material, reference: {type: 'task', id}});
      expect(refused.statusCode, refused.body).toBe(422);
      expect(reason(refused)).toBe('reference_unavailable');
    }
    expect((await rows('application_materials')).find(m => m.id === material)).toMatchObject({ref_type: null, ref_id: null});
    // The Agent entry checks the same at save.
    const run = await agentRun(owner, projectA, ['material.update']);
    const fromAgent = await agentCall(run, 'material.update', {project_id: projectA, material_id: material, reference: {type: 'task', id: elsewhere}});
    expect(fromAgent.httpStatus).toBe(422);
    await ok(command('material.update', {material_id: material, reference: {type: 'task', id: here}}));
    expect((await ok(read('application.get', {application_id}))).materials[0].reference).toEqual({type: 'task', id: here, title: 'Draft SoP', available: true});
    // Moved to another Project after saving: the person's own read no longer resolves it there.
    await db.pool.query('UPDATE tasks SET project_id=$2 WHERE id=$1', [here, projectB]);
    expect((await ok(read('application.get', {application_id}))).materials[0].reference).toEqual({type: 'task', id: here, title: null, available: false});
  });

  it('a reference save waits for a concurrent change to the object and decides on its committed state', async () => {
    await bind(projectA);
    const {application_id} = await ok(command('application.create', phd));
    const material = (await ok(read('application.get', {application_id}))).materials[0].id as string;
    const created = await action('task.create', {project_id: projectA, title: 'Draft SoP'});
    expect(created.statusCode, created.body).toBe(201);
    const task = created.json().data.task_id as string;
    // Readable in this Project when the save starts; made another person's private object by a
    // writer that commits only after the save is waiting on the object's row.
    const writerTx = await db.pool.connect();
    try {
      await writerTx.query('BEGIN');
      await writerTx.query(`UPDATE tasks SET visibility='private',owner_user_id=$2 WHERE id=$1`, [task, writer]);
      const saving = command('material.update', {material_id: material, reference: {type: 'task', id: task}});
      await expect.poll(async () => (await db.pool.query<{n: number}>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()`)).rows[0]!.n, {timeout: 10_000}).toBeGreaterThan(0);
      await writerTx.query('COMMIT');
      const refused = await saving;
      expect(refused.statusCode, refused.body).toBe(422);
      expect(reason(refused)).toBe('reference_unavailable');
    } finally {
      await writerTx.query('ROLLBACK').catch(() => {});
      writerTx.release();
    }
    expect((await rows('application_materials')).find(m => m.id === material)).toMatchObject({ref_type: null, ref_id: null});
  });

  it('a reference to another Project is refused before that Project is locked, so crossed saves never wait on each other', async () => {
    await bind(projectA); await bind(projectB);
    const setup = async (project: string) => {
      const {application_id} = await ok(command('application.create', phd, project));
      const material = (await ok(read('application.get', {application_id}, project))).materials[0].id as string;
      const created = await action('task.create', {project_id: project, title: `Plan ${project}`});
      expect(created.statusCode, created.body).toBe(201);
      return {material, task: created.json().data.task_id as string};
    };
    const a = await setup(projectA), b = await setup(projectB);
    // Another transaction holds Project B as a writer would: a save in A referencing B's Task is
    // refused without ever waiting on B.
    const holder = await db.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [projectB]);
      const outcome = await Promise.race([
        command('material.update', {material_id: a.material, reference: {type: 'task', id: b.task}}, projectA),
        new Promise<'waited'>(resolve => setTimeout(() => resolve('waited'), 5_000)),
      ]);
      expect(outcome).not.toBe('waited');
      const refused = outcome as Awaited<ReturnType<typeof command>>;
      expect(refused.statusCode, refused.body).toBe(422);
      expect(reason(refused)).toBe('reference_unavailable');
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
    }
    // Crossed saves (A references B's Task while B references A's) both refuse, with no lock cycle.
    const crossed = await Promise.all([
      command('material.update', {material_id: a.material, reference: {type: 'task', id: b.task}}, projectA),
      command('material.update', {material_id: b.material, reference: {type: 'task', id: a.task}}, projectB),
    ]);
    for (const refused of crossed) {
      expect(refused.statusCode, refused.body).toBe(422);
      expect(reason(refused)).toBe('reference_unavailable');
    }
    // Each Project's own Task still saves.
    await ok(command('material.update', {material_id: a.material, reference: {type: 'task', id: a.task}}, projectA));
    await ok(command('material.update', {material_id: b.material, reference: {type: 'task', id: b.task}}, projectB));
    expect((await rows('application_materials')).filter(m => [a.material, b.material].includes(m.id)).map(m => m.ref_id).sort()).toEqual([a.task, b.task].sort());
  });

  it('an unplaced Task moved into another Project while a save starts is refused without waiting on that Project', async () => {
    await bind(projectA); await bind(projectB);
    const {application_id} = await ok(command('application.create', phd));
    const material = (await ok(read('application.get', {application_id}))).materials[0].id as string;
    const unplaced = async () => (await new PgTaskRepository(db.pool).createTask({spaceId: space, userId: owner}, {title: 'Unplaced plan', status: 'ready', visibility: 'space_shared'})).id;
    const waitingOnLock = () => expect.poll(async () => (await db.pool.query<{n: number}>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()`)).rows[0]!.n, {timeout: 10_000}).toBeGreaterThan(0);
    const race = <T,>(work: Promise<T>) => Promise.race([work, new Promise<'waited'>(resolve => setTimeout(() => resolve('waited'), 5_000))]);
    // The release primitive: a caller discovered the Task unplaced, then the ordinary task.update
    // (which locks only B) moved it. The release's own discovery sees B and refuses before any lock,
    // even while another writer holds B.
    const moved = await unplaced();
    expect(await sourceRetrievalReleaseProjects(db.pool, space, [{object_type: 'task', object_id: moved}], [projectA])).toEqual([projectA]);
    const move = await action('task.update', {task_id: moved, project_id: projectB});
    expect(move.statusCode, move.body).toBe(200);
    const holdB = await db.pool.connect();
    try {
      await holdB.query('BEGIN');
      await holdB.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [projectB]);
      const confined = await race(withTransaction(db.pool, tx => lockSourceRetrievalReleaseBatch(tx, [{spaceId: space, userId: owner, refs: [{object_type: 'task', object_id: moved}], additionalProjects: [projectA], confineProjects: [projectA]}])).then(() => 'locked', (error: {statusCode?: number}) => error.statusCode));
      expect(confined).toBe(409);
    } finally {
      await holdB.query('ROLLBACK').catch(() => {});
      holdB.release();
    }
    // The real entry: the save waits behind Project A; meanwhile task.update moves the unplaced Task
    // into B and another writer then holds B. The save, released, refuses without waiting on B.
    const task = await unplaced();
    const holdA = await db.pool.connect(), holder = await db.pool.connect();
    try {
      await holdA.query('BEGIN');
      await holdA.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [projectA]);
      const saving = command('material.update', {material_id: material, reference: {type: 'task', id: task}});
      await waitingOnLock();
      const moving = await action('task.update', {task_id: task, project_id: projectB});
      expect(moving.statusCode, moving.body).toBe(200);
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [projectB]);
      await holdA.query('COMMIT');
      const outcome = await race(saving);
      expect(outcome).not.toBe('waited');
      const refused = outcome as Awaited<ReturnType<typeof command>>;
      expect(refused.statusCode, refused.body).toBe(422);
      expect(reason(refused)).toBe('reference_unavailable');
    } finally {
      await holdA.query('ROLLBACK').catch(() => {});
      await holder.query('ROLLBACK').catch(() => {});
      holdA.release(); holder.release();
    }
    expect((await rows('application_materials')).find(m => m.id === material)).toMatchObject({ref_type: null, ref_id: null});
  });

  it('records attendance only for the current elapsed interview and clears it when rescheduled', async () => {
    await bind(projectA);
    const {application_id} = await ok(command('application.create', {...phd, items: [
      {kind: 'interview', due_on: future(-2)}, {kind: 'application', due_on: future(-1)},
    ]}));
    const get = () => ok(read('application.get', {application_id}));
    const find = async (kind: string) => (await get()).items.find((i: {kind: string}) => i.kind === kind);
    const interview = await find('interview');
    const submission = await find('application');
    const confirm = (item: {id: string; revision: number}, due_on: string) => command('item.confirm_attendance', {
      application_id, item_id: item.id, expected_revision: item.revision, due_on,
    });
    expect(reason(await confirm(submission, submission.due_on))).toBe('attendance_date_changed');
    as(viewer);
    expect((await confirm(interview, interview.due_on)).statusCode).toBeGreaterThanOrEqual(400);
    as(owner);
    await ok(confirm(interview, interview.due_on));
    expect(reason(await confirm(interview, interview.due_on))).toBe('revision_conflict');
    const meeting = () => find('interview');
    await ok(confirm(await meeting(), interview.due_on));
    expect(await meeting()).toMatchObject({attended: true});
    const patch = async (data: Record<string, unknown>) => ok(command('item.update', {
      application_id, item_id: interview.id, expected_revision: (await meeting()).revision, ...data,
    }));
    await patch({label: 'Completed interview', due_on: interview.due_on});
    expect(await meeting()).toMatchObject({attended: true});
    await patch({transition: 'reopen'});
    expect(await meeting()).toMatchObject({state: 'event', attended: false, due_on: interview.due_on});
    await ok(confirm(await meeting(), interview.due_on));
    await patch({due_on: future(5)});
    expect((await meeting()).attended).toBe(false);
    expect(reason(await confirm(await meeting(), interview.due_on))).toBe('attendance_date_changed');
    expect(reason(await confirm(await meeting(), future(5)))).toBe('attendance_date_changed');
  });

  it('moves an item and its linked Board Task together', async () => {
    await bind(projectA);
    const {application_id, task_ids} = await ok(command('application.create', {...phd, items: [{kind: 'application', due_on: future(20)}], create_tasks: true}));
    const deadline = (await ok(read('application.get', {application_id}))).items[0];
    const before = (await db.pool.query('SELECT title,due_at FROM tasks WHERE id=$1', [task_ids[0]])).rows[0];
    await ok(command('item.update', {application_id, item_id: deadline.id, expected_revision: deadline.revision, label: 'Portal submission', due_on: future(25)}));
    expect((await ok(read('application.get', {application_id}))).items).toMatchObject([{id: deadline.id, kind: 'application', label: 'Portal submission', due_on: future(25), task_id: task_ids[0]}]);
    expect((await db.pool.query('SELECT title,due_at FROM tasks WHERE id=$1', [task_ids[0]])).rows[0]).toEqual({...before, due_at: new Date(future(25) + 'T00:00:00Z')});
    expect(reason(await command('item.update', {application_id, item_id: randomUUID(), expected_revision: 1, label: 'x'}))).toBe('item_unavailable');
    const run = await agentRun(owner, projectA, ['item.update']);
    const refused = await agentCall(run, 'item.update', {application_id, item_id: deadline.id, expected_revision: deadline.revision + 1, due_on: future(26)});
    expect(refused).toMatchObject({httpStatus: 409, body: {error: {
      retryable: false, message: expect.stringContaining('Project writer'), metadata: {reason: 'item_task_date_person_required'},
    }}});
    expect((await ok(read('application.get', {application_id}))).items[0].due_on).toBe(future(25));
  });

  it('merges duplicate contacts into the chosen card while preserving history and unique application links', async () => {
    await bind(projectA);
    await bind(projectB);
    const first = (await ok(command('application.create', {institution: 'First university', program: 'PhD'}))).application_id;
    const second = (await ok(command('application.create', {institution: 'Second university', program: 'PhD'}))).application_id;
    const target = (await ok(command('contact.create', {name: 'Prof. Ada', role: 'supervisor', application_ids: [first], note: 'Target note'}))).contact_id;
    const privateCard = (await ok(command('contact.create', {name: 'Private Ada', role: 'supervisor'}))).contact_id;
    await db.pool.query('UPDATE plugin_phd_application.application_contacts SET project_shared=false WHERE id=$1', [privateCard]);
    const otherProject = (await ok(command('contact.create', {name: 'Other Ada', role: 'supervisor'}, projectB))).contact_id;
    as(writer);
    const source = (await ok(command('contact.create', {
      name: 'Duplicate Ada', role: 'other', email: 'ada@example.edu', application_ids: [first, second], note: 'Source note',
    }))).contact_id;
    const event = {occurred_on: future(0), channel: 'email', direction: 'inbound', response: 'positive'};
    const original = await ok(command('contact.log_event', {contact_id: target, ...event, summary: 'Original reply'}));
    const moved = await ok(command('contact.log_event', {contact_id: source, ...event, summary: 'Duplicate card reply'}));
    const merge = (destination: string) => command('contact.merge', {contact_id: source, target_contact_id: destination});
    as(viewer);
    expect((await merge(target)).statusCode).toBe(404);
    as(owner);
    expect((await merge(otherProject)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await merge(privateCard)).statusCode).toBe(409);
    expect((await merge(source)).statusCode).toBeGreaterThanOrEqual(400);
    as(writer);
    expect((await command('contact.delete', {contact_id: source})).statusCode).toBe(409);
    expect(await ok(merge(target))).toEqual({contact_id: target});
    const list = await ok(read('contact.list'));
    expect(list.items).toEqual([expect.objectContaining({
      id: target, name: 'Prof. Ada', role: 'supervisor', email: 'ada@example.edu', note: 'Target note\n\nSource note', events: 2,
      application_ids: expect.arrayContaining([first, second]),
    })]);
    expect(list.items[0].application_ids).toHaveLength(2);
    expect((await ok(read('contact.list_events', {contact_id: target}))).items).toEqual(expect.arrayContaining([
      expect.objectContaining({id: original.event_id, summary: 'Original reply'}),
      expect.objectContaining({id: moved.event_id, summary: 'Duplicate card reply'}),
    ]));
  });

  it('deletes only unused contacts and preserves records when deletion is refused', async () => {
    await bind(projectA);
    const create = async (name: string, application_ids?: string[]) =>
      (await ok(command('contact.create', {name, role: 'other', application_ids}))).contact_id;
    const empty = await create('Unused');
    const withHistory = await create('Has history');
    const app = (await ok(command('application.create', {institution: 'Example', program: 'PhD'}))).application_id;
    const withLink = await create('Has link', [app]);
    await ok(command('contact.log_event', {contact_id: withHistory, occurred_on: future(0), channel: 'email',
      direction: 'inbound', response: 'positive', summary: 'Keep this'}));
    const remove = (contact_id: string) => command('contact.delete', {contact_id});
    as(viewer);
    expect((await remove(empty)).statusCode).toBe(404);
    as(writer);
    expect((await remove(withHistory)).statusCode).toBe(409);
    expect((await remove(withLink)).statusCode).toBe(409);
    expect(await ok(remove(empty))).toEqual({contact_id: empty});
    expect((await ok(read('contact.list'))).items.map((card: {id: string}) => card.id)).toEqual([withHistory, withLink]);
  });

  it('Project-level contacts and relinking; a contact of only archived applications is read-only until linked elsewhere or made Project-level', async () => {
    await bind(projectA);
    const first = (await ok(command('application.create', phd))).application_id as string;
    const second = (await ok(command('application.create', {...phd, institution: 'EPFL'}))).application_id as string;
    const bound = (await ok(command('contact.create', {application_ids: [first], name: 'Prof. Ada', role: 'supervisor', note: 'Met at NeurIPS'}))).contact_id as string;
    const general = (await ok(command('contact.create', {name: 'Funding office', role: 'admissions'}))).contact_id as string;
    expect((await ok(read('contact.list'))).items.map((c: {id: string; application_ids: string[]}) => [c.id, c.application_ids]).sort()).toEqual([[bound, [first]], [general, []]].sort());
    expect((await ok(read('contact.list', {application_id: first}))).items.map((c: {id: string}) => c.id)).toEqual([bound]);
    // Link a Project-level contact to an application and edit fields.
    await ok(command('contact.update', {contact_id: general, application_ids: [second], affiliation: 'EPFL', note: 'Scholarship questions'}));
    expect((await ok(read('contact.list', {application_id: second}))).items[0]).toMatchObject({id: general, affiliation: 'EPFL', note: 'Scholarship questions'});
    // Archive the first application: its contacts are read-only, a new one cannot join it.
    await ok(command('application.update', {application_id: first, revision: 1, archived: true}));
    for (const refused of [
      await command('contact.create', {application_ids: [first], name: 'Late', role: 'referee'}),
      await command('contact.update', {contact_id: bound, name: 'Prof. Ada Lovelace'}),
      await command('contact.update', {contact_id: bound, application_ids: [first], note: 'x'}),
      await command('contact.log_event', {contact_id: bound, occurred_on: future(0), channel: 'email', direction: 'outbound', summary: 'Hello', response: 'awaiting'}),
      await command('contact.update', {contact_id: general, application_ids: [second, first]}),
    ]) expect(reason(refused), refused.body).toBe('application_archived');
    expect(await rows('application_contact_events')).toEqual([]);
    // Moving it off the archived application (to Project level) is allowed; then it is writable again.
    await ok(command('contact.update', {contact_id: bound, application_ids: [], name: 'Prof. Ada Lovelace'}));
    await ok(command('contact.log_event', {contact_id: bound, occurred_on: future(0), channel: 'email', direction: 'outbound', summary: 'Hello', response: 'awaiting'}));
    expect((await ok(read('contact.list'))).items.find((c: {id: string}) => c.id === bound)).toMatchObject({application_ids: [], name: 'Prof. Ada Lovelace', events: 1});
  });

  it('the UI entry and an Agent in the Project Room produce identical records, each with one policy decision and audit', async () => {
    await bind(projectA);
    await bind(projectB);
    const input = {...phd, items: [{kind: 'application', due_on: future(30)}], create_tasks: true};
    const fromUi = await ok(command('application.create', input));
    const run = await agentRun(owner, projectA, ['application.create', 'item.create', 'application.list']);
    const fromAgent = await agentCall(run, 'application.create', {project_id: projectA, ...input});
    expect(fromAgent.httpStatus, JSON.stringify(fromAgent.body)).toBe(200);
    const agentData = (fromAgent.body as {data: {application_id: string; task_ids: string[]}}).data;
    const shape = (r: Record<string, unknown>) => { const {id: _id, created_at: _c, updated_at: _u, date_changed_at: _d, application_id: _a, task_id: _t, ...rest} = r; return rest; };
    const [ui, agent] = [fromUi.application_id, agentData.application_id].map(id => db.pool.query(`SELECT * FROM plugin_phd_application.applications WHERE id=$1`, [id]));
    expect(shape((await agent).rows[0])).toEqual(shape((await ui).rows[0]));
    const byApp = async (table: string, id: string) => (await db.pool.query(`SELECT * FROM plugin_phd_application.${table} WHERE application_id=$1 ORDER BY kind,label`, [id])).rows.map(shape);
    for (const table of ['application_items', 'application_materials']) expect(await byApp(table, agentData.application_id)).toEqual(await byApp(table, fromUi.application_id));
    // Both created their Board Task through the same core port, in the same Project.
    const tasks = (await db.pool.query(`SELECT title,project_id,due_at FROM tasks WHERE id=ANY($1::varchar[]) ORDER BY id`, [[...fromUi.task_ids, ...agentData.task_ids]])).rows;
    expect(tasks).toHaveLength(2);
    expect(tasks[0]).toEqual(tasks[1]);
    const decisions = (await db.pool.query(`SELECT actor_type,decision,run_id FROM policy_decision_records WHERE space_id=$1 AND action=$2 ORDER BY actor_type`, [space, opId('application.create')])).rows;
    expect(decisions).toEqual([{actor_type: 'agent', decision: 'allow', run_id: run}, {actor_type: 'user', decision: 'allow', run_id: null}]);
    // The Agent reaches only its Run's Project, even one the person bound and reads.
    expect((await agentCall(run, 'application.list', {project_id: projectB})).httpStatus).toBe(404);
  });

  it('allows a verified owner Gmail read to feed a shared application and explains blocked progress and contact writes', async () => {
    await bind(projectA);
    await bind(projectB);
    const [credential, connection, grant] = [randomUUID(), randomUUID(), randomUUID()];
    await db.pool.query("INSERT INTO credentials(id,space_id,owner_user_id,name,credential_type,secret_ref,scopes_json,created_at,updated_at) VALUES($1,$2,$3,'Gmail','gmail_oauth','enc:test','[]',now(),now())", [credential, space, owner]);
    await db.pool.query(`INSERT INTO gmail_connections(id,space_id,owner_user_id,google_subject,mailbox_email,credential_id,status,generation,granted_scopes,connected_at,agent_read_enabled,created_at,updated_at)
      VALUES($1,$2,$3,'test-sub','me@example.test',$4,'active',1,'[]',now(),true,now(),now())`, [connection, space, owner, credential]);
    await db.pool.query(`INSERT INTO plugin_data_grants(id,space_id,plugin_id,toolset,data_class,scope,data_owner_user_id,granted_by_user_id,plugin_version,authority_hash,expanded_json,status,project_id,connection_id,connection_generation,purpose,created_at,updated_at)
      VALUES($1,$2,'core:gmail','read','sensitive','project',$3,$3,'1','test','[]','active',$4,$5,1,'on_demand_read',now(),now())`, [grant, space, owner, projectA, connection]);
    const session = await sharedRoom([owner, writer, viewer]);
    const run = await agentRun(owner, projectA, ['application.create', 'application.update_status', 'application.record_submission', 'application.propose_status', 'contact.create', 'contact.log_event', 'item.create', 'material.link_note', 'material.add_source', 'library.add', 'library.update', 'task.create', 'task.update', 'task.create_batch', 'knowledge.note.create'], session);
    const gmailRead = {plugin_id: 'core:gmail', data_class: 'sensitive', owner_user_id: owner, gmail_scope: {project_id: projectA, grant_id: grant}};
    const setReads = (reads: unknown[], runId = run) => db.pool.query("UPDATE runs SET context_taint_json=$2::jsonb WHERE id=$1",
      [runId, JSON.stringify({schema_version: 1, narrowest_visibility: 'private', plugin_reads: reads})]);
    const input = {...phd, project_id: projectA};
    await setReads([gmailRead]);
    expect((await agentCall(run, 'application.create', {...input, project_id: projectB})).httpStatus).toBe(404);
    // Reads of somebody else's mail, or without a verifiable source, are recorded; they never stop this Project's work.
    await setReads([{...gmailRead, owner_user_id: writer}, {...gmailRead, gmail_scope: undefined}]);
    const result = await agentCall(run, 'application.create', {...input, create_tasks: true, items: [{kind: 'application', due_on: future(7)}]});
    expect(result.httpStatus, JSON.stringify(result.body)).toBe(200);
    expect(await rows('applications')).toEqual([expect.objectContaining({user_id: owner, project_id: projectA, project_shared: true})]);
    expect((await agentCall(run, 'task.create', {project_id: projectB, title: 'Different Project'})).httpStatus).toBe(404);
    const task = await agentCall(run, 'task.create', {project_id: projectA, title: 'Follow up on application'});
    expect(task.httpStatus, JSON.stringify(task.body)).toBe(201);
    const taskId = (task.body.data as {task_id: string}).task_id;
    expect((await agentCall(run, 'task.update', {task_id: taskId, title: 'Follow up next week'})).httpStatus).toBe(200);
    const batch = await agentCall(run, 'task.create_batch', {
      request_summary: 'Record both follow-ups', tasks: [{title: 'Request transcript'}, {title: 'Check funding'}],
    });
    expect(batch).toMatchObject({ok: true, created_count: 2});
    const application_id = (result.body.data as {application_id: string}).application_id;
    const owned = {project_id: projectA, application_id};
    const contact = {project_id: projectA, application_ids: [application_id], name: 'Example Supervisor', role: 'supervisor'};
    const createdContact = await agentCall(run, 'contact.create', contact);
    expect(createdContact.httpStatus, JSON.stringify(createdContact.body)).toBe(200);
    const contact_id = (createdContact.body.data as {contact_id: string}).contact_id;
    const correspondence = {project_id: projectA, contact_id, occurred_on: future(0), channel: 'email', direction: 'outbound', response: 'awaiting', summary: 'Sent research interests'};
    expect((await agentCall(run, 'contact.log_event', correspondence)).httpStatus).toBe(200);
    const submission = await agentCall(run, 'application.record_submission', {...owned, evidence: 'Verified portal receipt'});
    expect(submission.httpStatus, JSON.stringify(submission.body)).toBe(200);
    expect((await agentCall(run, 'application.update_status', {...owned, status: 'interview'})).httpStatus).toBe(200);
    expect(await agentCall(run, 'application.record_submission', {...owned, evidence: 'Verified portal receipt'})).toMatchObject({
      httpStatus: 409, body: {error: {metadata: {reason: 'status_decided', code: 'status_decided'}}},
      summary: {error_message: expect.stringContaining('preserve it')},
    });
    const deadline = {...owned, kind: 'interview', due_on: future(3)};
    const added = await agentCall(run, 'item.create', {...deadline, create_task: true});
    expect(added.httpStatus, JSON.stringify(added.body)).toBe(200);
    expect(added.body.data).toMatchObject({task_id: null});
    const note = await agentCall(run, 'knowledge.note.create', {title: 'Application notes'});
    expect(note.httpStatus, JSON.stringify(note.body)).toBe(201);
    const note_id = (note.body.data as {id: string}).id;
    const detail = await ok(read('application.get', {application_id}));
    const material_id = detail.materials[0].id as string;
    expect(detail.application.status).toBe('interview');
    expect(detail.items).toContainEqual(expect.objectContaining({kind: 'interview', due_on: future(3)}));
    expect(detail.history).toEqual([]);
    expect((await ok(read('application.summary'))).recent_changes).toEqual([]);
    const linkedNote = await agentCall(run, 'material.link_note', {project_id: projectA, material_id, note_id});
    expect(linkedNote.httpStatus, JSON.stringify(linkedNote.body)).toBe(200);
    expect((await agentCall(run, 'material.add_source', {project_id: projectA, material_id, note_id})).httpStatus).toBe(200);
    as(viewer);
    const visibleHistory = (await ok(read('application.get', {application_id}))).history;
    expect(visibleHistory).toEqual([]);
    expect((await ok(read('application.summary'))).recent_changes).toEqual([]);
    as(owner);
    const library = await agentCall(run, 'library.add', {project_id: projectA, note_id, kind: 'cv'});
    expect(library.httpStatus, JSON.stringify(library.body)).toBe(200);
    expect((await agentCall(run, 'library.update', {project_id: projectA, item_id: (library.body.data as {item_id: string}).item_id, label: 'Team CV'})).httpStatus).toBe(200);
    const manual = await ok(command('application.update_status', {...owned, status: 'offer'}));
    expect(manual.status).toBe('offer');
    const afterManual = await ok(read('application.get', {application_id}));
    expect(afterManual.history).toEqual([expect.objectContaining({operation: 'application.update_status',
      changes: [{area: 'application', field: 'status', before: null, after: 'offer'},
        {area: 'deadline', field: 'settled', before: null, after: true}, {area: 'deadline', field: 'added', before: null, after: 'offer_reply'}]})]);
    const decision = await agentCall(run, 'application.propose_status', {...owned, status: 'accepted'});
    expect(decision).toMatchObject({httpStatus: 202, body: {status: 'pending_approval'}});
    const proposal = (await db.pool.query(`SELECT id,payload_json FROM proposals WHERE created_by_run_id=$1
      AND proposal_type='plugin.phd_application.application.decide'`, [run])).rows[0];
    expect(proposal?.payload_json).toMatchObject({suppress_application_history: true});
    await ok(action('proposal.accept', {proposal_id: proposal.id}));
    const approved = await ok(read('application.get', {application_id}));
    expect(approved.application.status).toBe('accepted');
    expect(approved.history).toEqual(afterManual.history);

    const peer = await agentRun(writer, projectA, ['application.update_status', 'application.record_submission', 'contact.log_event'], session);
    await setReads([gmailRead], peer);
    // Another editor whose conversation holds the owner's mail keeps their own write authority.
    expect((await agentCall(peer, 'contact.log_event', {...correspondence, summary: 'Peer follow-up'})).httpStatus).toBe(200);
    const foreignProject = await agentCall(peer, 'application.update_status', {...owned, status: 'rejected', project_id: projectB});
    expect(foreignProject).toMatchObject({httpStatus: 404, body: {error: {code: 'operation_not_found', metadata: {}}}});
    // Ending the mailbox's Agent reads stops further reads, not the writes of a conversation that already read.
    await db.pool.query("UPDATE gmail_connections SET agent_read_enabled=false WHERE id=$1", [connection]);
    expect((await agentCall(run, 'contact.log_event', {...correspondence, summary: 'Owner follow-up'})).httpStatus).toBe(200);
    expect(await rows('application_contact_events')).toHaveLength(3);
    expect((await agentCall(run, 'application.create', {...input, program: 'After revocation'})).httpStatus).toBe(200);
    expect(await rows('applications')).toHaveLength(2);
    expect((await agentCall(run, 'knowledge.note.create', {title: 'After revocation'})).httpStatus).toBe(201);
    expect((await agentCall(run, 'task.update', {task_id: taskId, title: 'After revocation'})).httpStatus).toBe(200);
  });

  it('disable and unbind stop every entry, keep plugin data and leave core objects useful', async () => {
    await bind(projectA);
    const {application_id, task_ids} = await ok(command('application.create', {...phd, items: [{kind: 'application', due_on: future(10)}], create_tasks: true}));
    await ok(command('contact.create', {application_ids: [application_id], name: 'Referee', role: 'referee'}));
    expect((await db.pool.query(`SELECT 1 FROM plugin_phd_application.application_contact_links WHERE space_id=$1`, [space])).rows).toHaveLength(1);
    await withTransaction(db.pool, tx => pluginServiceFor(config).disablePlugin(tx, pid, space, owner));
    expect((await read('application.list')).statusCode).toBe(404);
    expect((await read('contact.list')).statusCode).toBe(404);
    expect((await command('application.create', phd)).statusCode).toBe(404);
    expect(await rows('applications')).toHaveLength(1);
    expect(await rows('application_contacts')).toHaveLength(1);
    expect((await db.pool.query('SELECT count(*)::int AS n FROM tasks WHERE id=ANY($1::varchar[])', [task_ids])).rows[0].n).toBe(1);
    await withTransaction(db.pool, tx => pluginServiceFor(config).enablePlugin(tx, pid, space, owner, {}));
    expect((await ok(read('application.list'))).items).toHaveLength(1);
    await ok(action('official_plugin.project_binding.unbind', {plugin_id: pid, project_id: projectA}));
    expect((await read('application.summary')).statusCode).toBe(404);
    expect(await rows('applications')).toHaveLength(1);
    await bind(projectA);
    expect((await ok(read('application.summary'))).total).toBe(1);
  });
});

describe('PhD opportunity search under schedule control', () => {
  it('keeps several independent searches per person and Project, identical ones too, each run, paused, saved and controlled by its own id (ADR 0039 §3)', async () => {
    const project = await action('project.create', {name: 'Several PhD searches', setup: 'phd_application'});
    expect(project.statusCode, project.body).toBe(201);
    const projectId = project.json().data.id as string;
    const {rows: [assistant]} = await db.pool.query<{id: string}>("SELECT id FROM agents WHERE space_id=$1 AND source_role_id='phd_application.assistant'", [space]);
    await seedPhdSearchRuntime(db.pool, space, assistant!.id);
    const preset = await ok(read('opportunity_schedule.preset', {}, projectId));
    const schedule = (name: string, input: Record<string, unknown>, key?: string) =>
      action(opId(`opportunity_schedule.${name}`), {project_id: projectId, ...input}, key);
    const selection = {expected_revision: null, scope_kind: 'exploratory', criteria: ['Explore systems'],
      source_preset: preset.id, frequency: 'weekly', timezone: 'Europe/London'};
    const first = await ok(schedule('confirm', selection));
    // An identical second search is a new one only when asked for; a plain re-confirmation still needs the revision.
    expect(reason(await schedule('confirm', selection))).toBe('opportunity_search_schedule_changed');
    const key = randomUUID();
    const second = await ok(schedule('confirm', {...selection, create_new: true, timezone: 'Asia/Tokyo'}, key));
    expect(second.search_id).not.toBe(first.search_id);
    expect(second).toMatchObject({status: 'active', criteria: selection.criteria, timezone: 'Asia/Tokyo', immediate_pending: true});
    expect(await ok(schedule('confirm', {...selection, create_new: true, timezone: 'Asia/Tokyo'}, key))).toEqual(second);
    expect((await ok(read('opportunity_schedule.list', {}, projectId))).items.map((v: {search_id: string}) => v.search_id))
      .toEqual([first.search_id, second.search_id]);
    expect(reason(await schedule('confirm', {...selection, create_new: true, search_id: first.search_id}))).toBe('opportunity_search_target_invalid');

    // Without an id the person must choose; the refusal names both searches.
    const ambiguous = await read('opportunity_schedule.get', {}, projectId);
    expect(ambiguous.statusCode).toBe(409);
    expect(ambiguous.json().error.metadata).toMatchObject({reason: 'opportunity_search_ambiguous',
      candidates: [{search_id: first.search_id}, {search_id: second.search_id}]});
    expect(reason(await schedule('control', {action: 'pause', expected_revision: first.revision}))).toBe('opportunity_search_ambiguous');
    expect(await ok(read('opportunity_schedule.get', {search_id: second.search_id}, projectId))).toEqual(second);
    expect((await read('opportunity_schedule.get', {search_id: randomUUID()}, projectId)).statusCode).toBe(404);
    // Another Project's search id is not this Project's.
    expect((await read('opportunity_schedule.get', {search_id: first.search_id}, projectA)).statusCode).not.toBe(200);

    // Each due search queues its own Run, which names it.
    const runs = async () => (await db.pool.query<AgentRunRecord & {search_key: string}>(`SELECT *, contract_snapshot_json #>> '{workflow_input_json,phd_search,search_key}' AS search_key
      FROM runs WHERE project_id=$1 AND trigger_origin='automation' ORDER BY created_at,id`, [projectId])).rows;
    await Promise.all([scanPhdSearchSchedules(config, new Date()), scanPhdSearchSchedules(config, new Date())]);
    const queued = await runs();
    expect(queued).toHaveLength(2);
    expect(new Set(queued.map(run => run.search_key)).size).toBe(2);
    const keyOf = async (searchId: string) => (await db.pool.query<{task_key: string}>('SELECT task_key FROM scheduler_tasks WHERE id=$1', [searchId])).rows[0]!.task_key;
    const firstKey = await keyOf(first.search_id);
    const runOf = (k: string) => queued.find(run => run.search_key === k)!;
    const aRun = runOf(firstKey), bRun = runOf(await keyOf(second.search_id));

    // Pausing one by its id leaves the other running; only the paused one's Run loses its authority.
    const aNow = await ok(read('opportunity_schedule.get', {search_id: first.search_id}, projectId));
    const paused = await ok(schedule('control', {search_id: first.search_id, action: 'pause', expected_revision: aNow.revision}));
    expect(paused).toMatchObject({search_id: first.search_id, status: 'paused'});
    expect(await ok(read('opportunity_schedule.get', {search_id: second.search_id}, projectId))).toMatchObject({status: 'active', outcome: 'queued'});
    const repository = new PgRunRepository(db.pool, config);
    expect(await repository.checkRunExecutionAuthorization(aRun)).toMatchObject({allowed: false, error_code: 'phd_search_revoked'});
    expect(await repository.checkRunExecutionAuthorization(bRun)).toEqual({allowed: true});
    // A search Run that names no search is never read as the person's first one.
    const keyPath = '{workflow_input_json,phd_search,search_key}';
    await db.pool.query(`UPDATE runs SET contract_snapshot_json=contract_snapshot_json #- '${keyPath}' WHERE id=$1`, [bRun.id]);
    expect((await repository.checkRunExecutionAuthorization(bRun)).allowed).toBe(false);
    await db.pool.query(`UPDATE runs SET contract_snapshot_json=jsonb_set(contract_snapshot_json,'${keyPath}',to_jsonb($2::text)) WHERE id=$1`, [bRun.id, bRun.search_key]);

    // The second search's Run saves under it; the same opportunity found again by the first search is not duplicated.
    const source = 'https://example.edu/systems-phd';
    const candidate = {institution: 'Example University', title: 'Systems PhD', reference: 'SYS-9', round: '2028 intake',
      source, fit: 'strong', fit_reason: 'Systems'};
    const save = async (runId: string) => {
      await new PgRouteDecisionRepository(db.pool).routeRun((await db.pool.query<AgentRunRecord>('SELECT * FROM runs WHERE id=$1', [runId])).rows[0]!);
      expect((await repository.claimRunExecution({run_id: runId, space_id: space, started_at: new Date().toISOString()})).outcome).toBe('started');
      const input = {project_id: projectId, criteria: selection.criteria, scope_kind: 'exploratory', sources: [source], coverage_gaps: [], results: [candidate]};
      const saved = await agentCall(runId, 'opportunity_search.save', {...input, ...await proveSearch(runId, projectId, source, [candidate])});
      expect(saved.httpStatus, JSON.stringify(saved.body)).toBe(200);
      return (saved.body as {data: {created: number; existing: number}}).data;
    };
    expect(await save(bRun.id)).toMatchObject({created: 1, existing: 0});
    expect((await ok(read('opportunity_schedule.get', {search_id: second.search_id}, projectId))).last_success).toMatchObject({new_count: 1});
    expect(await ok(read('opportunity_schedule.get', {search_id: first.search_id}, projectId))).toMatchObject({status: 'paused', last_success: null});

    await db.pool.query("UPDATE runs SET status='failed',ended_at=now() WHERE id=$1", [aRun.id]);
    const resumed = await ok(schedule('control', {search_id: first.search_id, action: 'resume', expected_revision: paused.revision}));
    const now = await ok(schedule('control', {search_id: first.search_id, action: 'run_now', expected_revision: resumed.revision}));
    await scanPhdSearchSchedules(config, new Date(now.next_run_at));
    const aNext = (await runs()).find(run => run.search_key === firstKey && run.id !== aRun.id)!;
    expect(aNext).toBeTruthy();
    expect(await save(aNext.id)).toMatchObject({created: 0, existing: 1});
    expect((await ok(read('opportunity.list', {}, projectId))).items).toHaveLength(1);

    // The status list shows each search by its own id, and schedule control addresses one of them by that id.
    const session = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, owner, projectId]);
    const chat = await agentRun(owner, projectId, [], session);
    const grants = ['monitoring.status.list', 'schedule.update', 'schedule.set_status', 'schedule.run_now'].map(action_id => ({action_id, approval_behavior: 'none', side_effecting: true}));
    await db.pool.query(`UPDATE runs SET permission_snapshot_json=jsonb_set(permission_snapshot_json,'{tool_grants}',(permission_snapshot_json->'tool_grants')||$2::jsonb) WHERE id=$1`, [chat, JSON.stringify(grants)]);
    const status = (await listMonitoringStatus(db.pool, config, chat, space, {categories: ['phd_opportunity_search']} as never)).modelResult as any;
    expect(status.items.filter((i: {project_name: string | null}) => i.project_name === 'Several PhD searches').map((i: {id: string}) => i.id).sort())
      .toEqual([first.search_id, second.search_id].sort());
    const call = async (name: string, args: Record<string, unknown>) => {
      const run = (await db.pool.query<AgentRunRecord>('SELECT * FROM runs WHERE id=$1', [chat])).rows[0]!;
      return await new CliAgentToolTransport(config, {actionEventSink: async () => {}}).call(run, {id: randomUUID(), name, arguments: args}) as OperationToolResponse;
    };
    // A Project id is no search id: refused, never resolved to one of its searches.
    const ambiguousControl = await call('schedule.set_status', {category: 'phd_opportunity_search', id: projectId, status: 'paused'});
    expect(ambiguousControl.httpStatus).toBe(409);
    const byId = await call('schedule.update', {category: 'phd_opportunity_search', id: second.search_id,
      schedule: {kind: 'calendar', times: ['07:00'], timezone: 'Asia/Tokyo'}});
    expect(byId.httpStatus, JSON.stringify(byId.body)).toBe(200);
    expect((byId.body as {data: Record<string, unknown>}).data).toMatchObject({id: second.search_id, title: 'Recurring PhD opportunity search: Explore systems'});
    expect((await ok(read('opportunity_schedule.get', {search_id: second.search_id}, projectId))).schedule).toMatchObject({kind: 'calendar', times: ['07:00']});
    expect((await ok(read('opportunity_schedule.get', {search_id: first.search_id}, projectId))).schedule).toBeUndefined();
    const pausedById = await call('schedule.set_status', {category: 'phd_opportunity_search', id: first.search_id, status: 'paused'});
    expect(pausedById.httpStatus, JSON.stringify(pausedById.body)).toBe(200);
    expect(await ok(read('opportunity_schedule.get', {search_id: second.search_id}, projectId))).toMatchObject({status: 'active'});
  });

  it('takes any rule (also one with an end or a single later round), runs once without moving its slot, pauses, resumes and is scanned on the new rule', async () => {
    const project = await action('project.create', {name: 'Scheduled PhD search', setup: 'phd_application'});
    expect(project.statusCode, project.body).toBe(201);
    const projectId = project.json().data.id as string;
    const {rows: [assistant]} = await db.pool.query<{id: string}>("SELECT id FROM agents WHERE space_id=$1 AND source_role_id='phd_application.assistant'", [space]);
    await seedPhdSearchRuntime(db.pool, space, assistant!.id);
    const preset = await ok(read('opportunity_schedule.preset', {}, projectId));
    const confirmed = await ok(action(opId('opportunity_schedule.confirm'), {project_id: projectId, expected_revision: null, scope_kind: 'exploratory',
      criteria: ['Explore systems'], source_preset: preset.id, frequency: 'weekly', timezone: 'Europe/London'}));
    expect(confirmed).toMatchObject({status: 'active', immediate_pending: true});
    const session = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, owner, projectId]);
    const chat = await agentRun(owner, projectId, [], session);
    const scheduleGrants = ['monitoring.status.list', 'schedule.update', 'schedule.set_status', 'schedule.run_now'].map(action_id => ({action_id, approval_behavior: 'none', side_effecting: true}));
    await db.pool.query(`UPDATE runs SET permission_snapshot_json=jsonb_set(permission_snapshot_json,'{tool_grants}',(permission_snapshot_json->'tool_grants')||$2::jsonb) WHERE id=$1`, [chat, JSON.stringify(scheduleGrants)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const run = (await db.pool.query<AgentRunRecord>('SELECT * FROM runs WHERE id=$1', [chat])).rows[0]!;
      return await new CliAgentToolTransport(config, {actionEventSink: async () => {}}).call(run, {id: randomUUID(), name, arguments: args}) as OperationToolResponse;
    };
    const data = (response: OperationToolResponse) => (response.body as {data: Record<string, any>}).data;
    const get = () => ok(read('opportunity_schedule.get', {}, projectId));

    // Twice a day on weekdays in Tokyo: the confirmed immediate first round keeps its time.
    const rule = {kind: 'calendar', times: ['08:30', '20:00'], weekdays: [1, 2, 3, 4, 5], timezone: 'Asia/Tokyo'};
    const changed = await call('schedule.update', {category: 'phd_opportunity_search', id: confirmed.search_id, schedule: rule});
    expect(changed.httpStatus, JSON.stringify(changed.body)).toBe(200);
    expect(data(changed)).toMatchObject({status: 'active', schedule_description: 'on weekdays at 08:30, 20:00 (Asia/Tokyo)'});
    const slots = data(changed).upcoming as string[];
    expect(new Set(slots.map(s => s.slice(11, 16)))).toEqual(new Set(['23:30', '11:00']));
    const stored = await get();
    expect(stored).toMatchObject({schedule: rule, timezone: 'Asia/Tokyo', criteria: ['Explore systems'], immediate_pending: true, next_run_at: confirmed.next_run_at});

    // The scan runs the due round and then waits for the new rule's next slot.
    const runs = async () => (await db.pool.query<{id: string}>("SELECT id FROM runs WHERE project_id=$1 AND trigger_origin='automation' ORDER BY created_at,id", [projectId])).rows;
    await scanPhdSearchSchedules(config, new Date(stored.next_run_at));
    expect(await runs()).toHaveLength(1);
    const afterRound = await get();
    expect(afterRound).toMatchObject({immediate_pending: false, outcome: 'queued'});
    expect(slots).toContain(afterRound.next_run_at);

    // Run once now: one extra round; the rule's next slot is unchanged.
    expect((await call('schedule.run_now', {category: 'phd_opportunity_search', id: confirmed.search_id})).body).toMatchObject({error: {metadata: {code: 'opportunity_search_busy'}}});
    await db.pool.query("UPDATE runs SET status='failed',ended_at=now() WHERE id=$1", [(await runs())[0]!.id]);
    const once = await call('schedule.run_now', {category: 'phd_opportunity_search', id: confirmed.search_id});
    expect(once.httpStatus, JSON.stringify(once.body)).toBe(200);
    expect(data(once)).toMatchObject({run_request: {status: 'requested'}, next_run_at: afterRound.next_run_at});
    await scanPhdSearchSchedules(config, new Date());
    expect(await runs()).toHaveLength(2);
    expect((await get()).next_run_at).toBe(afterRound.next_run_at);

    // Pause and resume through the search's own controls; resume returns to the rule.
    await db.pool.query("UPDATE runs SET status='failed',ended_at=now() WHERE project_id=$1 AND ended_at IS NULL AND trigger_origin='automation'", [projectId]);
    expect(data(await call('schedule.set_status', {category: 'phd_opportunity_search', id: confirmed.search_id, status: 'paused'})))
      .toMatchObject({status: 'paused', next_run_at: null, upcoming: []});
    const resumed = data(await call('schedule.set_status', {category: 'phd_opportunity_search', id: confirmed.search_id, status: 'active'}));
    expect(resumed).toMatchObject({status: 'active', next_run_at: afterRound.next_run_at});
    expect(await get()).toMatchObject({schedule: rule, status: 'active'});

    // The Opportunities page keeps the rule when it re-confirms the same cadence fields.
    const current = await get();
    await ok(action(opId('opportunity_schedule.confirm'), {project_id: projectId, expected_revision: current.revision, scope_kind: 'exploratory',
      criteria: ['Explore systems', 'Explore security'], source_preset: preset.id, frequency: 'weekly', timezone: 'Asia/Tokyo'}));
    expect(await get()).toMatchObject({schedule: rule, criteria: ['Explore systems', 'Explore security']});

    // Without the package enabled for the person, nothing changes and the reason is relayed.
    const {rows: [install]} = await db.pool.query<{lifecycle_state: string}>(`SELECT lifecycle_state FROM plugin_installs WHERE plugin_id=$1`, [pid]);
    await db.pool.query(`UPDATE plugin_installs SET lifecycle_state='upgrading' WHERE plugin_id=$1`, [pid]);
    const refused = await call('schedule.set_status', {category: 'phd_opportunity_search', id: confirmed.search_id, status: 'paused'});
    expect(refused).toMatchObject({httpStatus: 409, body: {error: {metadata: {code: 'phd_application_not_enabled'}}}});
    await db.pool.query(`UPDATE plugin_installs SET lifecycle_state=$2 WHERE plugin_id=$1`, [pid, install!.lifecycle_state]);
    expect((await get()).status).toBe('active');

    // A rule with an end (or one round at a later time): its last round still runs, then nothing is due — never a failing
    // scan — and the Opportunities page's cadence applies again when the person re-confirms there. (First the round the
    // re-confirmation above asked for at once.)
    await scanPhdSearchSchedules(config, new Date());
    expect((await get()).immediate_pending).toBe(false);
    await db.pool.query("UPDATE runs SET status='failed',ended_at=now() WHERE project_id=$1 AND ended_at IS NULL AND trigger_origin='automation'", [projectId]);
    const at = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3_600_000).toISOString();
    const single = await call('schedule.update', {category: 'phd_opportunity_search', id: confirmed.search_id, schedule: {kind: 'once', at}});
    expect(single.httpStatus, JSON.stringify(single.body)).toBe(200);
    expect(data(single)).toMatchObject({status: 'active', next_run_at: at, upcoming: [at]});
    const before = (await runs()).length;
    await scanPhdSearchSchedules(config, new Date(Date.parse(at) + 1000));
    expect(await runs()).toHaveLength(before + 1);
    expect(await get()).toMatchObject({status: 'active', next_run_at: null, schedule: {kind: 'once', at}, outcome: 'queued'});
    // That last round fails: with no slot left it is still reconciled (never left queued), and nothing more is due.
    await db.pool.query("UPDATE runs SET status='failed',ended_at=now() WHERE project_id=$1 AND ended_at IS NULL AND trigger_origin='automation'", [projectId]);
    await scanPhdSearchSchedules(config, new Date(Date.parse(at) + 2 * 86_400_000));
    expect(await runs()).toHaveLength(before + 1);
    expect(await get()).toMatchObject({status: 'active', next_run_at: null, outcome: 'failed', failure_reason: 'round_ended_without_batch'});
    const ended = await get();
    await ok(action(opId('opportunity_schedule.confirm'), {project_id: projectId, expected_revision: ended.revision, scope_kind: 'exploratory',
      criteria: ['Explore systems'], source_preset: preset.id, frequency: 'weekly', timezone: 'Asia/Tokyo'}));
    expect((await get()).schedule).toBeUndefined();

    // Reminders follow item due dates: no rule to change or run; pause and resume are the person's own preference,
    // written by the package's person-only reminder command, which this direct turn reaches only through schedule control.
    expect(await call('schedule.update', {category: 'phd_reminders', id: projectId, schedule: rule}))
      .toMatchObject({httpStatus: 422, body: {error: {message: expect.stringContaining("own due date")}}});
    expect((await call('schedule.run_now', {category: 'phd_reminders', id: projectId})).httpStatus).toBe(422);
    const reminders = () => ok(read('reminder.get', {}, projectId));
    expect(await reminders()).toMatchObject({enabled: true});
    const paused = await call('schedule.set_status', {category: 'phd_reminders', id: projectId, status: 'paused'});
    expect(paused.httpStatus, JSON.stringify(paused.body)).toBe(200);
    expect(data(paused)).toMatchObject({category: 'phd_reminders', status: 'paused'});
    expect(await reminders()).toMatchObject({enabled: false, zone: 'UTC'});
    const status = (await listMonitoringStatus(db.pool, config, chat, space, {categories: ['phd_reminders']} as never)).modelResult as any;
    expect(status.items).toEqual([expect.objectContaining({id: projectId, state: 'off'})]);
    expect(data(await call('schedule.set_status', {category: 'phd_reminders', id: projectId, status: 'active'}))).toMatchObject({status: 'active'});
    expect(await reminders()).toMatchObject({enabled: true, snooze_until: null});
    // The Agent itself still cannot call the person-only command.
    expect((await call('plugin.phd_application.reminder.update', {project_id: projectId, enabled: false, zone: 'UTC', snooze_hours: 0})).httpStatus).not.toBe(200);
    expect(await reminders()).toMatchObject({enabled: true});
  });
});
