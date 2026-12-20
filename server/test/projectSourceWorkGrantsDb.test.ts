import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectMonitoringConfig } from '@rainver/protocol';
import { monitoringFixture } from './support/monitoringFixture.js';
import { seedAgentWithVersion, seedSpaceMember } from './support/domainSeeds.js';
import { PgProposalApplyService } from '../src/modules/proposals/applyService.js';
import { enqueueDueMonitoring } from '../src/modules/sources/monitoring/heartbeat.js';

// ADR 0039 §2 for Project monitoring and processing rules on another member's Project Source, on real PostgreSQL with
// a simulated arXiv Source (never called: collections are only admitted). The Source's owner (here also the Project
// owner) offers it to the Project for chosen purposes; a writer it covers then creates, retimes, pauses, resumes and runs
// their own monitorings on it, and processing rules within the offered actions, without managing the connection and
// never as its owner. Beyond the offer — another purpose (a topic offer never widens), its task cap, an action, a
// person it does not name — nothing is set up and the owner is asked; their approval continues exactly that once. The
// Project owner's own approval of a monitoring's scope and budget still applies. Revoking stops the next run.
const { db, space, owner, project, channel, connection, identity, config, service, scope, offerSource } = monitoringFixture(import.meta.filename);
const writer = randomUUID(), other = randomUUID(), viewer = randomUUID(), writerAgent = randomUUID(), otherAgent = randomUUID();
const as = (userId: string) => ({ spaceId: space, userId });
// The fake clock is restored even when a test fails between faking and its own restore.
afterEach(() => { vi.useRealTimers(); });
const daily = (agentId: string): ProjectMonitoringConfig => ({ ...scope(), agent_id: agentId,
  schedule: { collection_time: '22:00', stop_time: '23:45', digest_time: '07:00', recent_window_candidates: 100 } });
const tasks = async () => Object.fromEntries((await db.pool.query<{ task_key: string; user_id: string; status: string; metadata_json: Record<string, unknown> }>(
  "SELECT task_key,user_id,status,metadata_json FROM scheduler_tasks WHERE task_type='project_information_monitoring'")).rows.map(row => [row.task_key, row]));
const uses = async () => (await db.pool.query<{ subject_kind: string; subject_id: string; responsible_user_id: string; status: string; end_reason: string | null; request_proposal_id: string | null; purpose: string }>(
  'SELECT subject_kind,subject_id,responsible_user_id,status,end_reason,request_proposal_id,purpose FROM project_resource_grant_uses ORDER BY created_at,id')).rows;
const monitoringCount = async () => (await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM project_information_monitorings WHERE project_id=$1', [project])).rows[0]!.n;
const requestCard = async (id: string) => (await db.pool.query('SELECT owner_user_id,visibility,status,payload_json FROM proposals WHERE id=$1', [id])).rows[0];

async function members() {
  for (const [user, role] of [[writer, 'member'], [other, 'member'], [viewer, 'viewer']] as const) {
    await seedSpaceMember(db.pool, { space, user });
    await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'active',now(),now())", [randomUUID(), space, project, user, role]);
  }
  await seedAgentWithVersion(db.pool, { agent: writerAgent, version: randomUUID(), space, owner: writer });
  await seedAgentWithVersion(db.pool, { agent: otherAgent, version: randomUUID(), space, owner: other });
  await db.pool.query("UPDATE source_connections SET access_level='full' WHERE id=$1", [connection]);
}
type Proposed = { proposal: { id: unknown } | null; monitoring_id?: string | null; dependencies?: { id: unknown; status?: unknown }[];
  resource_request?: { request_id: string; exceeded: string[] } };
/** A new monitoring proposed by `user` on the owner's Source. */
const propose = async (user: string, agentId: string, key: string) =>
  await service().propose(as(user), project, { config: daily(agentId), expected_active_version_id: null, idempotency_key: key, create_new: true }) as Proposed;
/** The Project owner approves a drafted monitoring (its history import first), as the Proposals page does. */
async function ownerApproves(proposed: Proposed) {
  const apply = new PgProposalApplyService(config());
  for (const dep of proposed.dependencies ?? []) if (dep.status === 'pending') await apply.accept(String(dep.id), identity);
  await apply.accept(String(proposed.proposal!.id), identity);
}
async function op(user: string, name: string, input: Record<string, unknown>) {
  const { operationRuntime } = await import('../src/modules/systemActions/operations/runtime.js');
  const { sessionActor } = await import('../src/modules/systemActions/operations/actor.js');
  return (await operationRuntime(config())).execute(name, input, sessionActor(as(user)), randomUUID(), randomUUID());
}
const rule = (agentId: string, actions: Record<string, boolean>) => ({ name: 'Project triage', trigger_type: 'manual', agent_id: agentId, project_id: project,
  actions_json: { batch_digest: false, per_item_summary: false, extract_evidence: false, create_proposals: false, mark_items: false, ...actions } });
async function heartbeat(at: Date) {
  vi.useFakeTimers({ toFake: ['Date'], now: at });
  try { await enqueueDueMonitoring(db.pool, config(), at); } finally { vi.useRealTimers(); }
}

describe('Project monitoring and processing rules on another member\'s Project Source (ADR 0039 §2)', () => {
  it('lets a covered writer run their own monitorings on it within the offer, asks the owner beyond it, never widens a topic offer, and stops on revoking', async () => {
    if (!db.available) return;
    await members();

    // Not offered: nothing is drafted and no monitoring exists; the Source's owner is asked on a private card.
    const unoffered = await propose(writer, writerAgent, 'unoffered');
    expect(unoffered).toMatchObject({ proposal: null, resource_request: { exceeded: ['no_grant'] } });
    expect(await monitoringCount()).toBe(0);
    expect(await requestCard(unoffered.resource_request!.request_id)).toMatchObject({ owner_user_id: owner, visibility: 'private', status: 'pending',
      payload_json: { purpose: 'project_monitoring', requested_by_user_id: writer, operation: { kind: 'project_monitoring.propose', source_channel_id: channel } } });

    // Offered for Project topics only: the offer never covers a monitoring by itself.
    const topics = await offerSource({ purposes: ['project_topic'] });
    const topicOnly = await propose(writer, writerAgent, 'topic-only');
    expect(topicOnly).toMatchObject({ proposal: null, resource_request: { exceeded: ['purpose'] } });
    expect(await monitoringCount()).toBe(0);

    // The owner adds Project monitoring for the writer only, one task at most.
    const offer = await offerSource({ grant_id: topics.grant_id, expected_revision: topics.revision, purposes: ['project_topic', 'project_monitoring'],
      member_scope: 'selected', member_user_ids: [writer], max_tasks: 1 });
    expect(offer.grant_id).toBe(topics.grant_id);
    // A viewer cannot propose; a writer the offer does not name is asked about, not drafted.
    await expect(propose(viewer, writerAgent, 'viewer')).rejects.toMatchObject({ statusCode: 403 });
    expect(await propose(other, otherAgent, 'other')).toMatchObject({ proposal: null, resource_request: { exceeded: ['member'] } });

    // Within it: drafted for the Project owner's approval of scope and budget, then run as the writer, not the owner.
    const mine = await propose(writer, writerAgent, 'mine');
    expect(mine.proposal).toBeTruthy();
    expect(await monitoringCount()).toBe(1);
    await ownerApproves(mine);
    const first = mine.monitoring_id!;
    expect((await tasks())[first]).toMatchObject({ user_id: writer, status: 'active' });
    expect(await uses()).toEqual([expect.objectContaining({ subject_kind: 'project_monitoring', subject_id: first, responsible_user_id: writer, status: 'active', purpose: 'project_monitoring', request_proposal_id: null })]);
    const active = (await service().state(identity, project, { monitoringId: first })).active!;

    // Pausing hands nothing over (any writer); resuming makes the resumer the person it runs as, so only one the offer
    // covers resumes it at once — another writer's resume is asked of the owner and leaves it paused.
    await service().setPaused(as(other), project, active.id, true);
    expect(await service().setPaused(as(other), project, active.id, false)).toMatchObject({ state: 'requested', action: 'resume', exceeded: expect.arrayContaining(['member']) });
    expect((await db.pool.query('SELECT paused FROM project_information_monitorings WHERE id=$1', [first])).rows[0]).toEqual({ paused: 1 });
    await service().setPaused(as(writer), project, active.id, false);
    expect((await tasks())[first]).toMatchObject({ user_id: writer, status: 'active' });
    // Retimed in place within the approval by the writer; another writer outside the offer only asks the owner.
    const every = (minutes: number) => ({ digest_time: '07:00', recent_window_candidates: 100, collection: { kind: 'interval' as const, every_minutes: minutes } });
    await service().details(as(writer), project, { expected_version_id: active.id, schedule: every(90) });
    const retimed = (await service().state(identity, project, { monitoringId: first })).active!;
    expect(await service().details(as(other), project, { expected_version_id: retimed.id, schedule: every(30) }))
      .toMatchObject({ state: 'requested', action: 'retime', exceeded: expect.arrayContaining(['member']) });
    expect((await service().state(identity, project, { monitoringId: first })).active!.id).toBe(retimed.id);
    // Run now as the writer under the offer; the other writer may not read the Source through it.
    const started = await service().start(as(writer), project, { version_id: retimed.id, config_hash: retimed.config_hash, kind: 'check', idempotency_key: 'writer-now' });
    expect((await db.pool.query('SELECT created_by_user_id FROM project_operations WHERE id=$1', [started.id])).rows[0]).toEqual({ created_by_user_id: writer });
    await expect(service().start(as(other), project, { version_id: retimed.id, config_hash: retimed.config_hash, kind: 'check', idempotency_key: 'other-now' }))
      .rejects.toMatchObject({ statusCode: 403 });

    // Another monitoring of the same Source passes the offer's task cap: the owner is asked; approving it drafts exactly
    // that one as the writer's for the Project owner, whose approval then runs it as the writer.
    const second = await propose(writer, writerAgent, 'second');
    expect(second).toMatchObject({ proposal: null, resource_request: { exceeded: ['max_tasks'] } });
    const requestId = second.resource_request!.request_id;
    await new PgProposalApplyService(config()).accept(requestId, identity, { ownerCardDecision: true });
    const drafted = (await db.pool.query<{ id: string; monitoring_id: string }>(`SELECT pr.id,v.monitoring_id FROM proposals pr JOIN project_information_monitoring_versions v ON v.proposal_id=pr.id
      WHERE pr.project_id=$1 AND pr.proposal_type='project_information_monitoring_activation' AND pr.status='pending' AND pr.created_by_user_id=$2`, [project, writer])).rows;
    expect(drafted).toHaveLength(1);
    expect(drafted[0]!.monitoring_id).not.toBe(first);
    const deps = (await db.pool.query<{ id: string }>(`SELECT id FROM proposals WHERE id=(SELECT payload_json->>'history_proposal_id' FROM proposals WHERE id=$1) AND status='pending'`, [drafted[0]!.id])).rows;
    await ownerApproves({ proposal: { id: drafted[0]!.id }, dependencies: deps.map(dep => ({ id: dep.id, status: 'pending' })) });
    expect((await tasks())[drafted[0]!.monitoring_id]).toMatchObject({ user_id: writer });
    expect((await uses()).filter(use => use.status === 'active').map(use => [use.subject_id, use.request_proposal_id])).toEqual([[first, null], [drafted[0]!.monitoring_id, requestId]]);

    // Revoked: the next scheduled collection of the monitoring under the offer is refused as the writer's and reads
    // nothing; the owner's authority is never used in its place.
    const revoked = await op(owner, 'project.resource_grant.revoke', { project_id: project, grant_id: offer.grant_id });
    expect(revoked.http_status, JSON.stringify(revoked.body)).toBe(200);
    const before = (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM project_operations WHERE project_id=$1 AND progress_json->>'purpose'='information_monitoring' AND progress_json->>'monitoring_id'=$2", [project, first])).rows[0]!.n;
    const slot = new Date(Date.now() - 1000);
    await db.pool.query("UPDATE scheduler_tasks SET next_run_at=$1 WHERE task_key=$2", [slot.toISOString(), first]);
    await db.pool.query("UPDATE project_operations SET status='completed' WHERE project_id=$1", [project]);
    await heartbeat(new Date(slot.getTime() + 500));
    expect((await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM project_operations WHERE project_id=$1 AND progress_json->>'purpose'='information_monitoring' AND progress_json->>'monitoring_id'=$2", [project, first])).rows[0]!.n).toBe(before);
    expect((await tasks())[first]).toMatchObject({ user_id: writer, metadata_json: { blocked_reason: 'permission_changed' } });
    expect((await uses()).find(use => use.subject_id === first)).toMatchObject({ status: 'ended' });
    await expect(service().start(as(writer), project, { version_id: retimed.id, config_hash: retimed.config_hash, kind: 'check', idempotency_key: 'after-revoke' })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('lets a covered writer create processing rules on it only with the offered actions, asks the owner beyond them, and pauses them on revoking', async () => {
    if (!db.available) return;
    await members();
    const create = (user: string, agentId: string, actions: Record<string, boolean>) => op(user, 'source.processing.rule.create', { source_channel_id: channel, rule: rule(agentId, actions) });
    const body = (out: { body: unknown }) => (out.body as { data: Record<string, any> }).data;

    // Offered for Project monitoring only: a rule is another purpose, so the owner is asked and nothing is created.
    const monitoringOnly = await offerSource({ purposes: ['project_monitoring'] });
    const asked = await create(writer, writerAgent, { mark_items: true });
    expect(asked.http_status, JSON.stringify(asked.body)).toBe(201);
    expect(body(asked)).toMatchObject({ state: 'requested', exceeded: ['purpose'], source_channel_id: channel });
    expect((await db.pool.query('SELECT count(*)::int AS n FROM source_post_processing_rules WHERE source_channel_id=$1', [channel])).rows[0].n).toBe(0);

    // Offered for rules that only mark items, to the writer.
    const offer = await offerSource({ grant_id: monitoringOnly.grant_id, expected_revision: monitoringOnly.revision, purposes: ['project_monitoring', 'processing_rule'],
      member_scope: 'selected', member_user_ids: [writer], outputs: ['mark_items', 'project_recommendations'] });
    const made = await create(writer, writerAgent, { mark_items: true });
    expect(made.http_status, JSON.stringify(made.body)).toBe(201);
    const ruleId = body(made).id as string;
    expect(body(made)).toMatchObject({ project_id: project, created_by_user_id: writer, status: 'active' });
    expect(await uses()).toEqual([expect.objectContaining({ subject_kind: 'source_processing_rule', subject_id: ruleId, responsible_user_id: writer, purpose: 'processing_rule', status: 'active' })]);
    // A rule for no Project (or another one) is not the offer's work.
    expect([403, 404]).toContain((await op(writer, 'source.processing.rule.create', { source_channel_id: channel, rule: { ...rule(writerAgent, { mark_items: true }), project_id: undefined } })).http_status);
    expect((await db.pool.query('SELECT count(*)::int AS n FROM source_post_processing_rules WHERE source_channel_id=$1', [channel])).rows[0].n).toBe(1);
    // An action beyond the offer, or a writer it does not name: asked, not created.
    const digest = await create(writer, writerAgent, { batch_digest: true });
    expect(body(digest)).toMatchObject({ state: 'requested', exceeded: ['output'] });
    expect(body(await create(other, otherAgent, { mark_items: true }))).toMatchObject({ state: 'requested', exceeded: ['member'] });
    // A viewer of the Project is refused outright.
    expect((await create(viewer, writerAgent, { mark_items: true })).http_status).toBeGreaterThanOrEqual(403);
    // Changing it to an action beyond the offer asks the owner and changes nothing; within it the change applies.
    const widened = await op(writer, 'source.processing.rule.update', { source_channel_id: channel, rule_id: ruleId, changes: { actions_json: { mark_items: true, batch_digest: true } } });
    expect(widened.http_status, JSON.stringify(widened.body)).toBe(200);
    expect(body(widened)).toMatchObject({ state: 'requested', exceeded: ['output'] });
    expect((await db.pool.query('SELECT actions_json FROM source_post_processing_rules WHERE id=$1', [ruleId])).rows[0].actions_json).toMatchObject({ batch_digest: false });
    const renamed = await op(writer, 'source.processing.rule.update', { source_channel_id: channel, rule_id: ruleId, changes: { name: 'Project triage v2' } });
    expect(renamed.http_status, JSON.stringify(renamed.body)).toBe(200);
    // The writer reads their own rule's settings; another writer reads only its status.
    const { SourcePostProcessingService } = await import('../src/modules/sources/postProcessing/service.js');
    const listed = async (user: string) => (await new SourcePostProcessingService(db.pool, config()).listRules(as(user), channel)).find(r => r.id === ruleId);
    expect(await listed(writer)).toMatchObject({ name: 'Project triage v2', actions_json: expect.objectContaining({ mark_items: true }) });
    expect(await listed(other)).toMatchObject({ actions_json: null, input_config_json: null });

    // The owner approves the digest rule: created once, exactly as asked, as the writer's, on that approval.
    const requestId = body(digest).request_id as string;
    await new PgProposalApplyService(config()).accept(requestId, identity, { ownerCardDecision: true });
    const approved = (await db.pool.query<{ id: string; created_by_user_id: string; actions_json: Record<string, boolean> }>("SELECT id,created_by_user_id,actions_json FROM source_post_processing_rules WHERE source_channel_id=$1 AND id<>$2", [channel, ruleId])).rows;
    expect(approved).toEqual([expect.objectContaining({ created_by_user_id: writer, actions_json: expect.objectContaining({ batch_digest: true }) })]);
    expect((await uses()).find(use => use.subject_id === approved[0]!.id)).toMatchObject({ request_proposal_id: requestId, status: 'active' });

    // The writer dispatches a run of their rule under the offer; another writer it does not cover may not.
    const jobs = async () => (await db.pool.query("SELECT count(*)::int AS n FROM jobs WHERE job_type='source_post_processing_event' AND payload_json->>'rule_id'=$1", [ruleId])).rows[0].n as number;
    const dispatched = await op(writer, 'source.processing.rule.dispatch', { source_channel_id: channel, rule_id: ruleId, mode: 'run' });
    expect(dispatched.http_status, JSON.stringify(dispatched.body)).toBe(202);
    expect([403, 404]).toContain((await op(other, 'source.processing.rule.dispatch', { source_channel_id: channel, rule_id: ruleId, mode: 'run' })).http_status);
    expect(await jobs()).toBe(1);
    // Revoked: the rule under the offer is paused at once and its use ends; nothing more runs on the owner's Source.
    expect((await op(owner, 'project.resource_grant.revoke', { project_id: project, grant_id: offer.grant_id })).http_status).toBe(200);
    expect((await db.pool.query('SELECT status FROM source_post_processing_rules WHERE id=$1', [ruleId])).rows[0]).toEqual({ status: 'paused' });
    expect((await uses()).find(use => use.subject_id === ruleId)).toMatchObject({ status: 'ended' });
    const run = await op(writer, 'source.processing.rule.dispatch', { source_channel_id: channel, rule_id: ruleId, mode: 'run' });
    expect([403, 404]).toContain(run.http_status);
    expect(await jobs()).toBe(1);
  });
});
