import { createDefaultProposalApplierRegistry } from "../src/composition/proposalAppliers.js";
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectMonitoringConfig } from '@rainver/protocol';
import { monitoringFixture } from './support/monitoringFixture.js';
import { seedSpaceMember } from './support/domainSeeds.js';
import { publicAddressGuard } from './support/outboundGuard.js';
import { PgProposalApplyService } from '../src/modules/proposals/applyService.js';
import { enqueueDueMonitoring } from '../src/modules/sources/monitoring/heartbeat.js';
import { consumeMonitoringBudgets, projectDailyLimits } from '../src/modules/projects/monitoring/budget.js';
import { MonitoringAdmissionError } from '../src/modules/projects/monitoringControl.js';
import { MonitoringTargetChoice } from '../src/modules/projects/monitoring/monitorings.js';
import { executeMonitoringOperation } from '../src/modules/projects/monitoring/worker.js';
import { SourcePostProcessingService } from '../src/modules/sources/postProcessing/service.js';
import { RunOrchestrationService } from '../src/modules/runs/orchestrationService.js';
import { __setArxivThrottleForTests } from '../src/modules/sources/connectors/arxivThrottle.js';
import { CliAgentToolTransport } from '../src/modules/runs/cliToolTransport.js';
import type { OperationToolResponse } from '../src/modules/systemActions/operations/agentResult.js';
import { registerProjectsSystemActionExecutors } from '../src/modules/projects/projectsSystemActionExecutors.js';
import type { SystemActionExecutor } from '../src/modules/systemActions/gateway.js';
import type { SystemActionId } from '@rainver/protocol';
import { linkProjectAgent, seedCalendarRun } from './support/calendarRun.js';
import { listMonitoringStatus } from '../src/modules/monitoringStatus/monitoringStatusTool.js';
import { takeGoalSchedulingOwnership } from '../src/modules/sources/goals/compatibility.js';
import { withDbTransaction } from '../src/modules/routeUtils/common.js';

// Several independent monitorings in one Project (ADR 0039 §3) on real PostgreSQL with a simulated arXiv Source and
// simulated model Runs: an explicit create makes another one (identical too), an edit changes only its target, an
// ambiguous request asks with candidates; each has its own schedule, pause, run now and responsible person, while the
// Project's daily limits stay one total and an item reaches the Project once across all of them.
const { db, space, owner, project, agent, channel, connection, identity, config, service, scope, accept, offerSource } = monitoringFixture(import.meta.filename);
const daily = (overrides: Partial<ProjectMonitoringConfig> = {}) => ({ ...scope(), schedule: { collection_time: '22:00', stop_time: '23:45', digest_time: '07:00', recent_window_candidates: 100 }, ...overrides });
const monitorings = async () => (await db.pool.query<{ id: string; active_version_id: string | null; paused: number }>(
  'SELECT id,active_version_id,paused FROM project_information_monitorings WHERE project_id=$1 ORDER BY created_at,id', [project])).rows;
const tasks = async () => (await db.pool.query<{ task_key: string; status: string; next_run_at: Date | null; user_id: string; metadata_json: Record<string, unknown> }>(
  "SELECT task_key,status,next_run_at,user_id,metadata_json FROM scheduler_tasks WHERE task_type='project_information_monitoring' ORDER BY created_at,id")).rows;
const collections = async () => (await db.pool.query<{ id: string; status: string; progress_json: Record<string, any> }>(
  "SELECT id,status,progress_json FROM project_operations WHERE project_id=$1 AND progress_json->>'purpose'='information_monitoring' ORDER BY created_at,id", [project])).rows;
const counts = async () => (await db.pool.query<{ proposals: number; versions: number; monitorings: number }>(
  `SELECT (SELECT count(*)::int FROM proposals WHERE project_id=$1) AS proposals,
          (SELECT count(*)::int FROM project_information_monitoring_versions WHERE project_id=$1) AS versions,
          (SELECT count(*)::int FROM project_information_monitorings WHERE project_id=$1) AS monitorings`, [project])).rows[0]!;

/** Drafts another monitoring on purpose and confirms it through the owner's real approval path. */
async function addAnother(cfg: ProjectMonitoringConfig | ReturnType<typeof daily>, key: string, by = identity) {
  const proposed = await service().propose(by, project, { config: cfg, expected_active_version_id: null, idempotency_key: key, create_new: true });
  const apply = new PgProposalApplyService(config(), createDefaultProposalApplierRegistry());
  for (const dep of proposed.dependencies ?? []) if (dep.status === 'pending') await apply.accept(String(dep.id), identity);
  await apply.accept(String(proposed.proposal!.id), identity);
  const monitoringId = proposed.monitoring_id!;
  const state = await service().state(identity, project, { monitoringId });
  return { monitoringId, version: state.active!, proposed };
}
async function heartbeat(at: Date) {
  vi.useFakeTimers({ toFake: ['Date'], now: at });
  try { await enqueueDueMonitoring(db.pool, config(), at); } finally { vi.useRealTimers(); }
}

afterEach(() => {
  vi.restoreAllMocks();
  __setArxivThrottleForTests(null);
});

describe('Several independent monitorings in one Project', () => {
  it('creates another one on explicit request, also identical; edits only the named one; asks with candidates when several are unnamed', async () => {
    const first = await accept();
    const [a] = await monitorings();
    // Without create_new an identical request is the existing one (reused, nothing drafted).
    const before = await counts();
    const same = await service().propose(identity, project, { config: scope(), expected_active_version_id: first.id, idempotency_key: 'same-again' });
    expect(same).toMatchObject({ reused: 'active', monitoring_id: a!.id });
    expect(await counts()).toEqual(before);

    // An explicit create drafts another monitoring with the very same configuration, and a retry is the same draft.
    const draft = await service().propose(identity, project, { config: scope(), expected_active_version_id: null, idempotency_key: 'twin', create_new: true });
    expect(draft.monitoring_id).toBeTruthy();
    expect(draft.monitoring_id).not.toBe(a!.id);
    expect((draft.proposal as { status?: string }).status).toBe('pending');
    const retry = await service().propose(identity, project, { config: scope(), expected_active_version_id: null, idempotency_key: 'twin', create_new: true });
    expect({ proposal: retry.proposal!.id, monitoring: retry.monitoring_id }).toEqual({ proposal: draft.proposal!.id, monitoring: draft.monitoring_id });
    await expect(service().propose(identity, project, { config: { ...scope(), include: ['other'] }, expected_active_version_id: null, idempotency_key: 'twin', create_new: true }))
      .rejects.toMatchObject({ statusCode: 409 });
    const apply = new PgProposalApplyService(config(), createDefaultProposalApplierRegistry());
    for (const dep of draft.dependencies ?? []) if (dep.status === 'pending') await apply.accept(String(dep.id), identity);
    await apply.accept(String(draft.proposal!.id), identity);
    const b = draft.monitoring_id!;
    const twin = (await service().state(identity, project, { monitoringId: b })).active!;
    expect(twin.config_hash).toBe(first.config_hash);
    expect(twin.id).not.toBe(first.id);
    // The Source's synchronization is shared: the twin reuses the approved history import instead of a second one.
    expect(twin.backfill_plan_id).toBe(first.backfill_plan_id);
    expect(twin.rule_id).not.toBe(first.rule_id);

    // Several and none named: nothing drafted, the candidates come back (also for an unknown id and for both forms).
    const settled = await counts();
    const asked = await service().propose(identity, project, { config: { ...scope(), include: ['agents', 'tools'] }, expected_active_version_id: first.id, idempotency_key: 'which' })
      .then(() => null, (error: unknown) => error);
    expect(asked).toBeInstanceOf(MonitoringTargetChoice);
    expect((asked as MonitoringTargetChoice).choice).toMatchObject({ ok: false, error: 'monitoring_target_ambiguous',
      candidates: [{ id: a!.id, active_version_id: first.id, status: 'active' }, { id: b, active_version_id: twin.id }] });
    expect(JSON.stringify((asked as MonitoringTargetChoice).choice)).not.toContain('agents');
    for (const [input, code] of [[{ monitoring_id: randomUUID() }, 'monitoring_target_not_found'], [{ monitoring_id: a!.id, create_new: true }, 'monitoring_target_conflict']] as const) {
      const error = await service().propose(identity, project, { config: scope(), expected_active_version_id: null, idempotency_key: `bad-${code}`, ...input }).then(() => null, (e: unknown) => e);
      expect((error as MonitoringTargetChoice).choice.error).toBe(code);
    }
    expect(await counts()).toEqual(settled);

    // An edit names its target: only that monitoring changes, and its pending draft never supersedes the other's.
    const changeA = await service().propose(identity, project, { config: { ...scope(), include: ['agents', 'tools'] }, expected_active_version_id: first.id, idempotency_key: 'edit-a', monitoring_id: a!.id });
    const changeB = await service().propose(identity, project, { config: { ...scope(), exclude: ['spam'] }, expected_active_version_id: twin.id, idempotency_key: 'edit-b', monitoring_id: b });
    expect(changeA.monitoring_id).toBe(a!.id);
    expect(changeB.monitoring_id).toBe(b);
    const statuses = (await db.pool.query('SELECT id,status FROM proposals WHERE id=ANY($1::varchar[])', [[changeA.proposal!.id, changeB.proposal!.id]])).rows;
    expect(statuses.map(row => row.status)).toEqual(['pending', 'pending']);
    // A stale expected version of the named monitoring is a conflict (CAS per monitoring).
    await expect(service().propose(identity, project, { config: { ...scope(), include: ['x'] }, expected_active_version_id: first.id, idempotency_key: 'stale-b', monitoring_id: b }))
      .rejects.toMatchObject({ statusCode: 409 });
    const detailed = await service().details(identity, project, { expected_version_id: twin.id, recommendation_count: 2 });
    const [afterA, afterB] = await monitorings();
    expect(afterA!.active_version_id).toBe(first.id);
    expect('id' in detailed && detailed.id).toBe(afterB!.active_version_id);
    const list = (await service().state(identity, project)).monitorings;
    expect(list.map(entry => entry.id)).toEqual([a!.id, b]);
  });

  it('runs each on its own schedule: two due at one slot collect once each, also under concurrent sweeps; pause, resume and run now are independent', async () => {
    const first = await accept(daily());
    const [a] = await monitorings();
    const second = await addAnother(daily(), 'second');
    await service().setPaused(identity, project, second.version.id, false);
    expect((await tasks()).map(task => [task.task_key, task.status])).toEqual([[a!.id, 'active'], [second.monitoringId, 'active']]);

    const slot = new Date(Date.now() - 1000);
    await db.pool.query("UPDATE scheduler_tasks SET next_run_at=$1 WHERE task_type='project_information_monitoring'", [slot.toISOString()]);
    const at = new Date(slot.getTime() + 500);
    vi.useFakeTimers({ toFake: ['Date'], now: at });
    try { await Promise.all([enqueueDueMonitoring(db.pool, config(), at), enqueueDueMonitoring(db.pool, config(), at), enqueueDueMonitoring(db.pool, config(), at)]); }
    finally { vi.useRealTimers(); }
    let ops = await collections();
    expect(ops).toHaveLength(2);
    expect(new Set(ops.map(op => op.progress_json.monitoring_id))).toEqual(new Set([a!.id, second.monitoringId]));
    expect(new Set(ops.map(op => op.progress_json.slot))).toEqual(new Set([slot.toISOString()]));
    expect(new Set(ops.map(op => op.progress_json.idempotency.key)).size).toBe(2);
    // A repeated sweep of the same slot starts nothing more.
    await heartbeat(new Date(slot.getTime() + 700));
    expect(await collections()).toHaveLength(2);

    // Pausing one leaves the other on; the paused one cannot be run, the other can (its next slot does not move).
    await db.pool.query("UPDATE project_operations SET status='completed' WHERE project_id=$1", [project]);
    await service().setPaused(identity, project, first.id, true);
    const byKey = async () => Object.fromEntries((await tasks()).map(task => [task.task_key, task]));
    expect((await byKey())[a!.id]!.status).toBe('paused');
    expect((await byKey())[second.monitoringId]!.status).toBe('active');
    await expect(service().start(identity, project, { version_id: first.id, config_hash: first.config_hash, kind: 'check', idempotency_key: 'now-a' }))
      .rejects.toMatchObject({ statusCode: 409 });
    const nextB = (await byKey())[second.monitoringId]!.next_run_at;
    const now = await service().start(identity, project, { version_id: second.version.id, config_hash: second.version.config_hash, kind: 'check', idempotency_key: 'now-b' });
    ops = await collections();
    expect(ops.find(op => op.id === now.id)!.progress_json).toMatchObject({ monitoring_id: second.monitoringId, run_kind: 'check', slot: null });
    expect((await byKey())[second.monitoringId]!.next_run_at).toEqual(nextB);
    // Resuming one does not touch the other; its state and the status list read each separately.
    await service().setPaused(identity, project, first.id, false);
    expect(Object.values(await byKey()).map(task => task.status)).toEqual(['active', 'active']);
    const state = await service().state(identity, project, { monitoringId: second.monitoringId });
    expect(state).toMatchObject({ monitoring_id: second.monitoringId, paused: false, latest_run: { id: now.id } });
    expect(state.monitorings.map(entry => entry.status)).toEqual(['active', 'active']);
  });

  it('runs each monitoring on its responsible person\'s live Project write and Source authority: a writer without an offer only asks the owner, under an offer becomes responsible for the one they resume, and leaving blocks only theirs', async () => {
    await accept(daily());
    const [a] = await monitorings();
    const writer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: writer });
    await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())", [randomUUID(), space, project, writer]);
    const second = await addAnother(daily(), 'writer-second');
    const writerIdentity = { spaceId: space, userId: writer };
    // Its Source is the owner's: without an offer for Project monitoring the writer has no Source authority of their
    // own — the owner is asked and it stays paused.
    expect(await service().setPaused(writerIdentity, project, second.version.id, false)).toMatchObject({ state: 'requested', action: 'resume', exceeded: ['no_grant'] });
    expect(Object.fromEntries((await tasks()).map(task => [task.task_key, task.user_id]))[second.monitoringId]).not.toBe(writer);
    await offerSource();
    // Under the offer the writer's resume stands on their own authority: they become its responsible person; the first
    // stays the owner's.
    await service().setPaused(writerIdentity, project, second.version.id, false);
    const users = Object.fromEntries((await tasks()).map(task => [task.task_key, task.user_id]));
    expect(users).toEqual({ [a!.id]: owner, [second.monitoringId]: writer });

    // The writer leaves the Project: their write authority is gone (read live), so the next slot of their monitoring is
    // blocked while the owner's collects.
    await db.pool.query("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2", [project, writer]);
    const slot = new Date(Date.now() - 1000);
    await db.pool.query("UPDATE scheduler_tasks SET next_run_at=$1 WHERE task_type='project_information_monitoring'", [slot.toISOString()]);
    await heartbeat(new Date(slot.getTime() + 500));
    const ops = await collections();
    expect(ops.map(op => op.progress_json.monitoring_id)).toEqual([a!.id]);
    const blocked = (await tasks()).find(task => task.task_key === second.monitoringId)!;
    expect(blocked.metadata_json).toMatchObject({ blocked_reason: 'permission_changed' });
    expect(new Date(blocked.next_run_at!).toISOString()).toBe(slot.toISOString());
  });

  it('ADR 0040: a collection runs on its responsible person now, not on who started it; losing that basis mid-run stops its next dispatch', async () => {
    const first = await accept(scope());
    const [a] = await monitorings();
    const writer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: writer });
    await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())", [randomUUID(), space, project, writer]);
    await offerSource();
    const writerIdentity = { spaceId: space, userId: writer };
    // The writer turns it on and starts a collection; the owner then turns it on again and runs it from then on.
    await service().setPaused(writerIdentity, project, first.id, false);
    const run = await service().start(writerIdentity, project, { version_id: first.id, config_hash: first.config_hash, kind: 'check', idempotency_key: 'basis-handover' });
    expect((await db.pool.query('SELECT created_by_user_id FROM project_operations WHERE id=$1', [run.id])).rows[0]).toEqual({ created_by_user_id: writer });
    await service().setPaused(identity, project, first.id, false);
    expect((await tasks()).find(task => task.task_key === a!.id)!.user_id).toBe(owner);
    // The one who started it leaves: its dispatch continues on the owner's live authority, not the starter's.
    await db.pool.query("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2", [project, writer]);
    await consumeMonitoringBudgets(db.pool, space, run.id, { source_requests: 1 });
    // Responsibility moves back to the departed writer (as the schedule records it): the next dispatch is refused.
    await db.pool.query("UPDATE scheduler_tasks SET user_id=$1 WHERE task_type='project_information_monitoring' AND task_key=$2", [writer, a!.id]);
    await expect(consumeMonitoringBudgets(db.pool, space, run.id, { source_requests: 1 })).rejects.toMatchObject({ reason: 'permission_changed' });
    await db.pool.query("UPDATE scheduler_tasks SET user_id=$1 WHERE task_type='project_information_monitoring' AND task_key=$2", [owner, a!.id]);
    await consumeMonitoringBudgets(db.pool, space, run.id, { source_requests: 1 });
    // An archived Project dispatches nothing more.
    await db.pool.query("UPDATE projects SET status='archived' WHERE id=$1", [project]);
    await expect(consumeMonitoringBudgets(db.pool, space, run.id, { source_requests: 1 })).rejects.toBeInstanceOf(MonitoringAdmissionError);
    await db.pool.query("UPDATE projects SET status='active' WHERE id=$1", [project]);
  });

  it('ADR 0040: the seal rechecks the basis, so a Project archived while the models run takes no recommendation', async () => {
    const first = await accept();
    __setArxivThrottleForTests({ minIntervalMs: 0 });
    const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2601.00003v1</id><title>Reliable agents</title><summary>Agents improve reliability.</summary><published>2026-02-01T00:00:00Z</published><updated>2026-02-01T00:00:00Z</updated><author><name>A</name></author></entry></feed>`;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(atom, { status: 200, headers: { 'content-type': 'application/atom+xml' } }));
    vi.spyOn(RunOrchestrationService.prototype, 'executeRun').mockImplementation(async input => {
      const run = (await db.pool.query<{ prompt: string }>('SELECT prompt FROM runs WHERE id=$1 AND space_id=$2', [input.run_id, space])).rows[0]!;
      const items = (await db.pool.query<{ id: string }>('SELECT id FROM source_items WHERE space_id=$1 ORDER BY id', [space])).rows;
      const annotation = run.prompt === 'Classify incoming source material.'; console.log('PROMPT', annotation, items.length);
      const output = annotation
        ? { schema: 'source_annotation.result.v2', annotations: items.map(i => ({ source_item_id: i.id, domain_key: 'artificial_intelligence', depth: 'overview', genre: 'research', summary: 'Objective abstract summary.', topic_candidates: ['agents'], stance_target: null, stance_polarity: 'neutral', stance_confidence: 80 })) }
        : { schema: 'source_post_processing.result.v1', item_decisions: items.map(i => ({ source_item_id: i.id, relevance: 'relevant', confidence: 0.9, reason: 'Matches.', matched_context_refs: [] })) };
      await db.pool.query(`UPDATE runs r SET status='succeeded',output_json=$2::jsonb,runtime_profile_id=profile.id,runtime_profile_selection_source='default',runtime_key=profile.runtime_key,runtime_profile_snapshot_json=jsonb_build_object('id',profile.id,'runtime_key',profile.runtime_key,'backend_mode',profile.backend_mode,'runtime_config_json',profile.runtime_config_json,'runtime_policy_json',profile.runtime_policy_json) FROM agent_runtime_profiles profile WHERE r.id=$1 AND profile.agent_id=r.agent_id AND profile.space_id=r.space_id AND profile.is_default=true AND profile.enabled=true`,
        [input.run_id, JSON.stringify({ schema_version: 'run_output.v1', result: output })]);
      return { run_id: input.run_id, status: 'succeeded' as const };
    });
    // Right after the relevance rule records its decisions, the Project is archived: every dispatch is behind the
    // collection, only the seal is left.
    const judge = SourcePostProcessingService.prototype.runRuleForItems;
    vi.spyOn(SourcePostProcessingService.prototype, 'runRuleForItems').mockImplementation(async function (this: SourcePostProcessingService, ...args) {
      const result = await judge.apply(this, args);
      await db.pool.query("UPDATE projects SET status='archived' WHERE id=$1", [project]);
      return result;
    });
    const run = await service().start(identity, project, { version_id: first.id, config_hash: first.config_hash, kind: 'initial', idempotency_key: 'seal-basis' });
    await executeMonitoringOperation(db.pool, config(), space, run.id, publicAddressGuard);
    const sealed = (await collections()).find(op => op.id === run.id)!; console.log('SEALED', JSON.stringify(sealed.progress_json));
    expect(sealed.status).toBe('completed');
    expect(sealed.progress_json).toMatchObject({ reason: 'admission_blocked', recommendation_ids: [], recommendations: [] });
    // The relevance model did judge it relevant: only the seal's recheck kept it from the archived Project.
    expect((await db.pool.query("SELECT count(*)::int AS n FROM source_post_processing_item_decisions WHERE rule_id=$1 AND relevance='relevant'", [first.rule_id])).rows[0]).toEqual({ n: 1 });
    await db.pool.query("UPDATE projects SET status='active' WHERE id=$1", [project]);
  });

  it('ADR 0040: the center offers a monitoring\'s collection rule and its Source\'s legacy UTC scan label as stored, never a default', async () => {
    await accept(daily());
    const [a] = await monitorings();
    const { workItemAuthority } = await import('../src/modules/monitoringStatus/workItemAuthority.js');
    const seen = async (category: 'project_monitoring' | 'source_channel', id: string) => (await workItemAuthority(db.pool, { category, spaceId: space, id, personUserId: owner }))?.schedule ?? null;
    expect(await seen('project_monitoring', a!.id)).toMatchObject({ kind: 'calendar', times: ['22:00'], timezone: 'UTC' });
    await db.pool.query(`UPDATE source_channels SET fetch_frequency='weekly',schedule_rule_json='{"frequency":"weekly","weekday":3,"hour":6,"minute":30}'::jsonb WHERE id=$1`, [channel]);
    expect(await seen('source_channel', channel)).toEqual({ kind: 'calendar', times: ['06:30'], weekdays: [3], timezone: 'UTC' });
  });

  it('keeps the daily limits one total per Project and day, never multiplied by another monitoring', async () => {
    const first = await accept();
    const second = await addAnother(scope(), 'budget-second');
    await service().setPaused(identity, project, second.version.id, false);
    expect(await projectDailyLimits(db.pool, space, project)).toEqual(first.config.daily);
    const runA = await service().start(identity, project, { version_id: first.id, config_hash: first.config_hash, kind: 'check', idempotency_key: 'budget-a' });
    const runB = await service().start(identity, project, { version_id: second.version.id, config_hash: second.version.config_hash, kind: 'check', idempotency_key: 'budget-b' });
    // Both may run at once (one collection at a time per monitoring), but they draw on one allowance.
    await consumeMonitoringBudgets(db.pool, space, runA.id, { candidates: first.config.daily.candidates });
    await expect(consumeMonitoringBudgets(db.pool, space, runB.id, { candidates: 1 })).rejects.toBeInstanceOf(MonitoringAdmissionError);
    await consumeMonitoringBudgets(db.pool, space, runB.id, { source_requests: 1 });
    const ledger = (await db.pool.query("SELECT progress_json->'used' AS used FROM project_operations WHERE project_id=$1 AND progress_json->>'purpose'='information_monitoring_budget'", [project])).rows;
    expect(ledger).toEqual([{ used: { candidates: first.config.daily.candidates, source_requests: 1 } }]);
    // A monitoring approved with lower limits lowers the Project's total; none raises it.
    await service().details(identity, project, { expected_version_id: second.version.id, daily: { ...second.version.config.daily, source_requests: 1 } });
    expect((await projectDailyLimits(db.pool, space, project))!.source_requests).toBe(1);
    await expect(consumeMonitoringBudgets(db.pool, space, runA.id, { source_requests: 1 })).rejects.toBeInstanceOf(MonitoringAdmissionError);
  });

  it('fetches the shared Source once and recommends an item to the Project once across its monitorings', async () => {
    const first = await accept();
    const second = await addAnother(scope(), 'dedup-second');
    await service().setPaused(identity, project, second.version.id, false);
    __setArxivThrottleForTests({ minIntervalMs: 0 });
    const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2601.00001v1</id><title>Reliable agents</title><summary>Agents improve reliability.</summary><published>2026-02-01T00:00:00Z</published><updated>2026-02-01T00:00:00Z</updated><author><name>A</name></author></entry></feed>`;
    const http = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(atom, { status: 200, headers: { 'content-type': 'application/atom+xml' } }));
    vi.spyOn(RunOrchestrationService.prototype, 'executeRun').mockImplementation(async input => {
      const run = (await db.pool.query<{ prompt: string }>('SELECT prompt FROM runs WHERE id=$1 AND space_id=$2', [input.run_id, space])).rows[0]!;
      const items = (await db.pool.query<{ id: string }>('SELECT id FROM source_items WHERE space_id=$1 ORDER BY id', [space])).rows;
      const output = run.prompt === 'Classify incoming source material.'
        ? { schema: 'source_annotation.result.v2', annotations: items.map(i => ({ source_item_id: i.id, domain_key: 'artificial_intelligence', depth: 'overview', genre: 'research', summary: 'Objective abstract summary.', topic_candidates: ['agents'], stance_target: null, stance_polarity: 'neutral', stance_confidence: 80 })) }
        : { schema: 'source_post_processing.result.v1', item_decisions: items.map(i => ({ source_item_id: i.id, relevance: 'relevant', confidence: 0.9, reason: 'Matches.', matched_context_refs: [] })) };
      await db.pool.query(`UPDATE runs r SET status='succeeded',output_json=$2::jsonb,runtime_profile_id=profile.id,runtime_profile_selection_source='default',runtime_key=profile.runtime_key,runtime_profile_snapshot_json=jsonb_build_object('id',profile.id,'runtime_key',profile.runtime_key,'backend_mode',profile.backend_mode,'runtime_config_json',profile.runtime_config_json,'runtime_policy_json',profile.runtime_policy_json) FROM agent_runtime_profiles profile WHERE r.id=$1 AND profile.agent_id=r.agent_id AND profile.space_id=r.space_id AND profile.is_default=true AND profile.enabled=true`,
        [input.run_id, JSON.stringify({ schema_version: 'run_output.v1', result: output })]);
      return { run_id: input.run_id, status: 'succeeded' as const };
    });
    const runA = await service().start(identity, project, { version_id: first.id, config_hash: first.config_hash, kind: 'initial', idempotency_key: 'dedup-a' });
    await executeMonitoringOperation(db.pool, config(), space, runA.id, publicAddressGuard);
    const runB = await service().start(identity, project, { version_id: second.version.id, config_hash: second.version.config_hash, kind: 'initial', idempotency_key: 'dedup-b' });
    await executeMonitoringOperation(db.pool, config(), space, runB.id, publicAddressGuard);
    // One fetch of the shared history import; each monitoring judges the item with its own rule.
    expect(http).toHaveBeenCalledTimes(1);
    const ops = Object.fromEntries((await collections()).map(op => [op.progress_json.monitoring_id, op.progress_json]));
    const item = (await db.pool.query<{ id: string }>('SELECT id FROM source_items WHERE space_id=$1', [space])).rows;
    expect(item).toHaveLength(1);
    expect(ops[(await monitorings())[0]!.id]!.recommendation_ids).toEqual([item[0]!.id]);
    // The second monitoring finds it relevant too, but the Project already received it: not recommended again.
    expect(ops[second.monitoringId]!.recommendation_ids).toEqual([]);
    const decisions = (await db.pool.query("SELECT rule_id FROM source_post_processing_item_decisions WHERE source_item_id=$1 AND relevance='relevant' ORDER BY rule_id", [item[0]!.id])).rows;
    expect(decisions.map(row => row.rule_id).sort()).toEqual([first.rule_id, second.version.rule_id].sort());
  });

  it('collects one monitoring on Tokyo time and another on New York time, each retimed from the conversation in place and across a DST change, while the Project keeps one day, daily total and digest', async () => {
    await accept(daily());
    const [a] = await monitorings();
    const second = await addAnother(daily(), 'new-york');
    await service().setPaused(identity, project, second.version.id, false);
    const seeded = await seedCalendarRun(db.pool, { space, instructingUser: owner });
    await db.pool.query('UPDATE sessions SET project_id=$2 WHERE id=$1', [seeded.session_id, project]);
    await linkProjectAgent(db.pool, { space, project, agent: seeded.agent_id, user: seeded.instructed_by_user_id! });
    const run = (await db.pool.query('UPDATE runs SET project_id=$2 WHERE id=$1 RETURNING *', [seeded.id, project])).rows[0]!;
    const call = async (name: string, args: object) => await new CliAgentToolTransport(config()).call(run, { name, id: randomUUID(), arguments: args }) as OperationToolResponse;
    const data = (response: OperationToolResponse) => (response.body as { data: Record<string, any> }).data;
    // Each rule in its own zone is a new timing of an already scheduled monitoring: set at once, nothing drafted.
    for (const [id, timezone] of [[a!.id, 'Asia/Tokyo'], [second.monitoringId, 'America/New_York']] as const) {
      const moved = await call('schedule.update', { category: 'project_monitoring', id, schedule: { kind: 'calendar', times: ['09:00'], timezone } });
      expect(moved.httpStatus, JSON.stringify(moved.body)).toBe(200);
      expect(data(moved)).toMatchObject({ id, explanation: expect.stringMatching(/^Changed in place/), schedule_description: expect.stringContaining(`(${timezone})`) });
      expect(data(moved).confirmation).toBeUndefined();
    }
    expect((await db.pool.query("SELECT count(*)::int AS n FROM proposals WHERE project_id=$1 AND status='pending'", [project])).rows[0].n).toBe(0);
    const configs = await Promise.all([a!.id, second.monitoringId].map(async monitoringId => (await service().state(identity, project, { monitoringId })).active!.config));
    // The Project's day boundary and digest are untouched: both stay UTC, digest 07:00.
    expect(configs.map(cfg => [cfg.timezone, cfg.schedule?.digest_time, (cfg.schedule?.collection as { timezone?: string }).timezone]))
      .toEqual([['UTC', '07:00', 'Asia/Tokyo'], ['UTC', '07:00', 'America/New_York']]);
    const digests = (await db.pool.query("SELECT config_json FROM automations WHERE project_id=$1 AND config_json->>'target_type'='information_digest'", [project])).rows;
    expect(digests).toHaveLength(1);
    expect(digests[0].config_json).toMatchObject({ cron: '0 7 * * *', timezone: 'UTC' });
    // Another day zone for one of them is still refused: the Project's days and digest are counted in one zone.
    await expect(service().propose(identity, project, { config: { ...configs[1]!, timezone: 'America/New_York' }, monitoring_id: second.monitoringId,
      expected_active_version_id: (await service().state(identity, project, { monitoringId: second.monitoringId })).active!.id, idempotency_key: 'other-day' }))
      .rejects.toMatchObject({ statusCode: 422 });

    // The real heartbeat across New York's 2027 spring-forward (14 March): 09:00 EST is 14:00 UTC the day before,
    // 09:00 EDT is 13:00 UTC after it; Tokyo keeps 00:00 UTC. Both collections count toward the same UTC Project day.
    const byKey = async () => Object.fromEntries((await tasks()).map(task => [task.task_key, task]));
    await db.pool.query("UPDATE scheduler_tasks SET next_run_at=$2 WHERE task_type='project_information_monitoring' AND task_key=$1", [a!.id, '2027-03-13T00:00:00.000Z']);
    await db.pool.query("UPDATE scheduler_tasks SET next_run_at=$2 WHERE task_type='project_information_monitoring' AND task_key=$1", [second.monitoringId, '2027-03-13T14:00:00.000Z']);
    await heartbeat(new Date('2027-03-13T14:00:01.000Z'));
    let ops = await collections();
    expect(ops.map(op => [op.progress_json.monitoring_id, op.progress_json.slot, op.progress_json.local_date]))
      .toEqual(expect.arrayContaining([[a!.id, '2027-03-13T00:00:00.000Z', '2027-03-13'], [second.monitoringId, '2027-03-13T14:00:00.000Z', '2027-03-13']]));
    expect(ops).toHaveLength(2);
    let next = await byKey();
    expect(new Date(next[a!.id]!.next_run_at!).toISOString()).toBe('2027-03-14T00:00:00.000Z');
    expect(new Date(next[second.monitoringId]!.next_run_at!).toISOString()).toBe('2027-03-14T13:00:00.000Z');
    await db.pool.query("UPDATE project_operations SET status='completed' WHERE project_id=$1", [project]);
    await heartbeat(new Date('2027-03-14T13:00:01.000Z'));
    ops = await collections();
    expect(ops).toHaveLength(4);
    expect(ops.slice(2).map(op => [op.progress_json.monitoring_id, op.progress_json.slot, op.progress_json.local_date]))
      .toEqual(expect.arrayContaining([[a!.id, '2027-03-14T00:00:00.000Z', '2027-03-14'], [second.monitoringId, '2027-03-14T13:00:00.000Z', '2027-03-14']]));
    next = await byKey();
    expect(new Date(next[second.monitoringId]!.next_run_at!).toISOString()).toBe('2027-03-15T13:00:00.000Z');
    expect(new Date(next[a!.id]!.next_run_at!).toISOString()).toBe('2027-03-15T00:00:00.000Z');
  });

  it('answers the conversation per monitoring: the Agent is asked to choose, the status list and schedule control address each by its id', async () => {
    const first = await accept(daily());
    const [a] = await monitorings();
    const second = await addAnother(daily(), 'conversation-second');
    await service().setPaused(identity, project, second.version.id, false);
    const seeded = await seedCalendarRun(db.pool, { space, instructingUser: owner });
    await db.pool.query('UPDATE sessions SET project_id=$2 WHERE id=$1', [seeded.session_id, project]);
    await linkProjectAgent(db.pool, { space, project, agent: seeded.agent_id, user: seeded.instructed_by_user_id! });
    const run = (await db.pool.query('UPDATE runs SET project_id=$2 WHERE id=$1 RETURNING *', [seeded.id, project])).rows[0]!;
    const tools = new Map<SystemActionId, SystemActionExecutor>();
    registerProjectsSystemActionExecutors(tools, config(), run);
    const before = await counts();
    // The Agent names none of two: nothing drafted, it gets content-free candidates to ask the person with.
    const asked = await tools.get('project.monitoring.propose')!({ config: daily({ include: ['agents', 'tools'] }), expected_active_version_id: first.id, idempotency_key: 'agent-which' }, {} as never) as { modelResult: Record<string, any>; summary: Record<string, unknown> };
    expect(asked.summary).toMatchObject({ ok: false, error: 'monitoring_target_ambiguous' });
    expect(asked.modelResult.candidates.map((c: { id: string }) => c.id)).toEqual([a!.id, second.monitoringId]);
    expect(JSON.stringify(asked.modelResult)).not.toContain('reliable');
    expect(await counts()).toEqual(before);
    // Named, it drafts for that one only; the read lists both by id.
    const named = await tools.get('project.monitoring.propose')!({ config: daily({ include: ['agents', 'tools'] }), expected_active_version_id: second.version.id, idempotency_key: 'agent-named', monitoring_id: second.monitoringId }, {} as never) as { modelResult: Record<string, any> };
    expect(named.modelResult).toMatchObject({ ok: true, monitoring_id: second.monitoringId, proposal: { status: 'pending' } });
    const read = await tools.get('project.monitoring.read')!({}, {} as never) as { modelResult: { monitorings: { monitoring_id: string }[] } };
    expect(read.modelResult.monitorings.map(m => m.monitoring_id)).toEqual([a!.id, second.monitoringId]);

    const call = async (name: string, args: object) => await new CliAgentToolTransport(config()).call(run, { name, id: randomUUID(), arguments: args }) as OperationToolResponse;
    const list = await listMonitoringStatus(db.pool, config(), run.id, space, { categories: ['project_monitoring'] });
    const items = (list.modelResult as { items: { id: string; title: string; state: string }[] }).items;
    expect(items.map(item => [item.id, item.title]).sort((x, y) => x[1]!.localeCompare(y[1]!))).toEqual([[a!.id, 'Project information monitoring 1 of 2'], [second.monitoringId, 'Project information monitoring 2 of 2']]);
    // A Project id names no monitoring; a monitoring id pauses exactly that one.
    expect(await call('schedule.set_status', { category: 'project_monitoring', id: project, status: 'paused' }))
      .toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: 'schedule_target_not_found' } } } });
    const paused = await call('schedule.set_status', { category: 'project_monitoring', id: second.monitoringId, status: 'paused' });
    expect(paused.httpStatus, JSON.stringify(paused.body)).toBe(200);
    expect((await monitorings()).map(m => m.paused)).toEqual([0, 1]);
    expect(Object.fromEntries((await tasks()).map(task => [task.task_key, task.status]))).toEqual({ [a!.id]: 'active', [second.monitoringId]: 'paused' });
  });

  it('pauses every monitoring of a Source a Following topic takes over, and the topic snapshot holds each schedule', async () => {
    await accept(daily());
    const second = await addAnother(daily(), 'topic-second');
    await service().setPaused(identity, project, second.version.id, false);
    const goal = randomUUID();
    await db.pool.query(`INSERT INTO source_goals (id,space_id,owner_user_id,project_id,agent_id,runtime_profile_id,intent_json,budget_json,status,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,'{"intent":"Topic","includes":[],"excludes":[]}'::jsonb,'{}'::jsonb,'draft',now())`, [goal, space, owner, project, agent, randomUUID()]);
    await db.pool.query('INSERT INTO source_goal_bindings (id,space_id,goal_id,source_connection_id,spec_json) VALUES ($1,$2,$3,$4,$5::jsonb)', [randomUUID(), space, goal, connection, JSON.stringify({ source_connection_id: connection, source_channel_id: channel })]);
    // As activation does it: takeover, then the topic's active version.
    await withDbTransaction(db.pool, async tx => {
      await takeGoalSchedulingOwnership(tx, goal, space, channel);
      await tx.query("UPDATE source_goals SET active_version_id=$2,status='running' WHERE id=$1", [goal, randomUUID()]);
    });
    expect((await monitorings()).map(m => m.paused)).toEqual([1, 1]);
    expect((await tasks()).map(task => task.status)).toEqual(['paused', 'paused']);
    const snapshot = (await db.pool.query("SELECT compatibility_json->'transfers'->$2->'tasks' AS tasks FROM source_goals WHERE id=$1", [goal, channel])).rows[0].tasks as { task_key: string }[];
    expect(snapshot.map(task => task.task_key).sort()).toEqual((await monitorings()).map(m => m.id).sort());
    // Resuming either is refused while the topic owns the Source.
    await expect(service().setPaused(identity, project, second.version.id, false)).rejects.toMatchObject({ statusCode: 409 });
  });
});
