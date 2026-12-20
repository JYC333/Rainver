import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectMonitoringConfig } from '@rainver/protocol';
import { monitoringFixture } from './support/monitoringFixture.js';
import { seedAgentWithVersion, seedSpaceMember } from './support/domainSeeds.js';
import { PgProposalApplyService } from '../src/modules/proposals/applyService.js';
import { CliAgentToolTransport } from '../src/modules/runs/cliToolTransport.js';
import type { OperationToolResponse } from '../src/modules/systemActions/operations/agentResult.js';
import { seedCalendarRun } from './support/calendarRun.js';

// ADR 0039 §2 on real PostgreSQL with a simulated arXiv Source (nothing is fetched or run by a model). A Project writer
// changing existing work on another member's Project Source beyond that owner's offer — retiming a monitoring in place,
// resuming one, changing or resuming a processing rule (widening its actions included) — changes nothing: the owner is
// asked on a private card frozen at the target, the operation and its version. Approved, exactly that applies once, as
// the requester, rechecked then; declined, expired or the target changed meanwhile, nothing applies. A viewer asks nothing.
const { db, space, owner, project, channel, identity, config, service, scope, offerSource } = monitoringFixture(import.meta.filename);
const writer = randomUUID(), other = randomUUID(), third = randomUUID(), viewer = randomUUID(), otherAgent = randomUUID(), writerAgent = randomUUID();
const as = (userId: string) => ({ spaceId: space, userId });
// The session identity seam is cleared even when a request fails before `decline` clears it.
afterEach(async () => { (await import('../src/modules/auth/identity.js')).__setAuthIdentityForTests(null); });
async function members() {
  for (const [user, role] of [[writer, 'member'], [other, 'member'], [third, 'member'], [viewer, 'viewer']] as const) {
    await seedSpaceMember(db.pool, { space, user });
    await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'active',now(),now())", [randomUUID(), space, project, user, role]);
  }
  await seedAgentWithVersion(db.pool, { agent: otherAgent, version: randomUUID(), space, owner: other });
  await seedAgentWithVersion(db.pool, { agent: writerAgent, version: randomUUID(), space, owner: writer });
}
async function op(user: string, name: string, input: Record<string, unknown>) {
  const { operationRuntime } = await import('../src/modules/systemActions/operations/runtime.js');
  const { sessionActor } = await import('../src/modules/systemActions/operations/actor.js');
  return (await operationRuntime(config())).execute(name, input, sessionActor(as(user)), randomUUID(), randomUUID());
}
const data = (out: { body: unknown }) => (out.body as { data: Record<string, any> }).data;
const apply = () => new PgProposalApplyService(config());
const ownerApproves = (requestId: string) => apply().accept(requestId, identity, { ownerCardDecision: true });
/** The Source owner declines their card on the proposals route, as the Proposals page does. */
async function decline(proposalId: string) {
  const { buildModuleServer } = await import('./support/moduleServer.js');
  const { systemActionsModule } = await import('../src/modules/systemActions/index.js');
  const { proposalsModule } = await import('../src/modules/proposals/index.js');
  const { policyModule } = await import('../src/modules/policy/index.js');
  const { __setAuthIdentityForTests } = await import('../src/modules/auth/identity.js');
  const app = buildModuleServer(config(), [systemActionsModule, proposalsModule, policyModule]);
  try {
    __setAuthIdentityForTests({ spaceId: space, userId: owner });
    const out = await app.inject({ method: 'POST', url: `/api/v1/proposals/${proposalId}/reject`, headers: { 'idempotency-key': randomUUID() }, payload: {} });
    expect(out.statusCode, out.body).toBe(200);
  } finally {
    __setAuthIdentityForTests(null);
    await app.close();
  }
}
const statusOf = async (id: string) => (await db.pool.query<{ status: string }>('SELECT status FROM proposals WHERE id=$1', [id])).rows[0]!.status;
const requests = async () => (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM proposals WHERE proposal_type='project_resource_request'")).rows[0]!.n;
const every = (minutes: number) => ({ digest_time: '07:00', recent_window_candidates: 100, collection: { kind: 'interval' as const, every_minutes: minutes } });
const hourly = (): ProjectMonitoringConfig => ({ ...scope(), schedule: every(60) });

/** The owner's own hourly monitoring on their Source, confirmed and running (as them). */
async function ownersMonitoring() {
  const proposed = await service().propose(identity, project, { config: hourly(), expected_active_version_id: null, idempotency_key: 'owner-hourly' });
  for (const dep of proposed.dependencies ?? []) await apply().accept(String(dep.id), identity);
  await apply().accept(String(proposed.proposal!.id), identity);
  const draft = (await service().state(identity, project)).draft!;
  await service().setPaused(identity, project, draft.id, false);
  const state = await service().state(identity, project);
  return { monitoringId: state.monitoring_id!, active: state.active! };
}
const monitoring = async (id: string) => (await db.pool.query<{ paused: number; active_version_id: string }>('SELECT paused,active_version_id FROM project_information_monitorings WHERE id=$1', [id])).rows[0]!;
const collectsAs = async (id: string) => (await db.pool.query<{ user_id: string }>("SELECT user_id FROM scheduler_tasks WHERE task_type='project_information_monitoring' AND task_key=$1", [id])).rows[0]?.user_id;
const everyOf = async (id: string) => ((await service().state(identity, project, { monitoringId: id })).active!.config.schedule!.collection as { every_minutes: number }).every_minutes;
const versions = async (id: string) => (await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM project_information_monitoring_versions WHERE monitoring_id=$1', [id])).rows[0]!.n;
const useOf = async (kind: string, id: string) => (await db.pool.query<{ responsible_user_id: string; request_proposal_id: string | null; status: string; outputs: string[] }>(
  "SELECT responsible_user_id,request_proposal_id,status,outputs FROM project_resource_grant_uses WHERE subject_kind=$1 AND subject_id=$2 AND status='active'", [kind, id])).rows;

describe('Changing existing work on another member\'s Project Source beyond their offer asks them (ADR 0039 §2)', () => {
  it('asks the Source owner to retime or resume a monitoring, applies an approval once as the requester, and nothing on a change, decline or expiry', async () => {
    if (!db.available) return;
    await members();
    // The owner offers their Source for Project monitoring to the writer only.
    await offerSource({ member_scope: 'selected', member_user_ids: [writer] });
    const { monitoringId, active } = await ownersMonitoring();
    expect(await collectsAs(monitoringId)).toBe(owner);

    // The other writer retimes it directly: nothing changes; the owner is asked, frozen at this version.
    const retime = (user: string, version: string, minutes: number) => op(user, 'project.monitoring.details.update', { project_id: project, expected_version_id: version, schedule: every(minutes) });
    const asked = await retime(other, active.id, 30);
    expect(asked.http_status, JSON.stringify(asked.body)).toBe(200);
    expect(data(asked)).toMatchObject({ state: 'requested', exceeded: ['member'], id: active.id });
    const stale = data(asked).request_id as string;
    expect(await monitoring(monitoringId)).toMatchObject({ active_version_id: active.id, paused: 0 });
    expect(await everyOf(monitoringId)).toBe(60);
    expect(await collectsAs(monitoringId)).toBe(owner);
    // The requester sees it waiting; nobody else does.
    expect((await service().state(as(other), project, { monitoringId })).owner_request).toEqual({ request_id: stale, action: 'retime' });
    expect((await service().state(as(writer), project, { monitoringId })).owner_request).toBeNull();
    // The same ask while it waits is the same request.
    expect(data(await retime(other, active.id, 30)).request_id).toBe(stale);
    // A viewer is refused and asks nothing.
    const before = await requests();
    expect((await retime(viewer, active.id, 30)).http_status).toBeGreaterThanOrEqual(403);
    expect((await op(viewer, 'project.monitoring.state.update', { project_id: project, expected_version_id: active.id, paused: true })).http_status).toBeGreaterThanOrEqual(403);
    expect(await requests()).toBe(before);

    // The covered writer retimes it first: the approval of the request frozen at the earlier version applies nothing
    // and the card stays for the owner to decline.
    expect((await retime(writer, active.id, 120)).http_status).toBe(200);
    expect(await collectsAs(monitoringId)).toBe(writer);
    await expect(ownerApproves(stale)).rejects.toMatchObject({ statusCode: 409 });
    expect(await statusOf(stale)).toBe('pending');
    expect(await everyOf(monitoringId)).toBe(120);
    expect(await collectsAs(monitoringId)).toBe(writer);
    await decline(stale);

    // Asked again at the version now, and approved: exactly that timing applies, once, as the requester.
    const v2 = (await monitoring(monitoringId)).active_version_id;
    const fresh = data(await retime(other, v2, 30));
    expect(fresh).toMatchObject({ state: 'requested' });
    expect(fresh.request_id).not.toBe(stale);
    await ownerApproves(fresh.request_id);
    expect(await statusOf(fresh.request_id)).toBe('accepted');
    expect(await everyOf(monitoringId)).toBe(30);
    expect(await versions(monitoringId)).toBe(3);
    expect(await collectsAs(monitoringId)).toBe(other);
    expect(await useOf('project_monitoring', monitoringId)).toEqual([expect.objectContaining({ responsible_user_id: other, request_proposal_id: fresh.request_id })]);
    // Deciding it again applies nothing more.
    await ownerApproves(fresh.request_id).catch(() => null);
    expect(await versions(monitoringId)).toBe(3);
    expect((await service().state(as(other), project, { monitoringId })).owner_request).toBeNull();

    // Paused by anyone; a third writer's resume is asked of the owner and it stays paused.
    const v3 = (await monitoring(monitoringId)).active_version_id;
    expect((await op(third, 'project.monitoring.state.update', { project_id: project, expected_version_id: v3, paused: true })).http_status).toBe(200);
    const resume = (user = third) => op(user, 'project.monitoring.state.update', { project_id: project, expected_version_id: v3, paused: false });
    const declined = data(await resume());
    expect(declined).toMatchObject({ state: 'requested', exceeded: ['member'] });
    expect(await monitoring(monitoringId)).toMatchObject({ paused: 1 });
    expect((await service().state(as(third), project, { monitoringId })).owner_request).toMatchObject({ action: 'resume' });
    // Declined: nothing happens; asking again is a new request.
    await decline(declined.request_id);
    expect(await monitoring(monitoringId)).toMatchObject({ paused: 1 });
    const expiring = data(await resume());
    expect(expiring.request_id).not.toBe(declined.request_id);
    // Expired unanswered: it can no longer be approved, and nothing happens.
    await db.pool.query("UPDATE proposals SET expires_at=now()-interval '1 second' WHERE id=$1", [expiring.request_id]);
    await expect(ownerApproves(expiring.request_id)).rejects.toMatchObject({ statusCode: 409 });
    expect(await monitoring(monitoringId)).toMatchObject({ paused: 1 });
    // Resumed meanwhile by someone covered, a later approval of the resume applies nothing.
    const late = data(await resume());
    expect((await resume(writer)).http_status).toBe(200);
    expect(await collectsAs(monitoringId)).toBe(writer);
    await expect(ownerApproves(late.request_id)).rejects.toMatchObject({ statusCode: 409 });
    expect(await collectsAs(monitoringId)).toBe(writer);
    await decline(late.request_id);
    // Paused again and approved: it resumes once, as the requester.
    expect((await op(third, 'project.monitoring.state.update', { project_id: project, expected_version_id: v3, paused: true })).http_status).toBe(200);
    const approved = data(await resume());
    await ownerApproves(approved.request_id);
    expect(await monitoring(monitoringId)).toMatchObject({ paused: 0, active_version_id: v3 });
    expect(await collectsAs(monitoringId)).toBe(third);
  });

  it('asks the Source owner to widen or take over a processing rule, applies exactly that change once as the requester, and nothing once the rule changed', async () => {
    if (!db.available) return;
    await members();
    await offerSource({ purposes: ['processing_rule'], member_scope: 'selected', member_user_ids: [writer], outputs: ['mark_items'] });
    const marks = { batch_digest: false, per_item_summary: false, extract_evidence: false, create_proposals: false, mark_items: true };
    const made = await op(writer, 'source.processing.rule.create', { source_channel_id: channel, rule: { name: 'Triage', trigger_type: 'manual', agent_id: writerAgent, project_id: project, actions_json: marks } });
    expect(made.http_status, JSON.stringify(made.body)).toBe(201);
    const ruleId = data(made).id as string;
    const update = (user: string, changes: Record<string, unknown>) => op(user, 'source.processing.rule.update', { source_channel_id: channel, rule_id: ruleId, changes });
    const rule = async () => (await db.pool.query<{ status: string; responsible_user_id: string; agent_id: string; actions_json: Record<string, boolean>; trigger_type: string }>(
      'SELECT status,responsible_user_id,agent_id,actions_json,trigger_type FROM source_post_processing_rules WHERE id=$1', [ruleId])).rows[0]!;

    // The covered writer widens its actions beyond the offer: nothing changes, the owner is asked.
    const widen = await update(writer, { actions_json: { ...marks, batch_digest: true } });
    expect(widen.http_status, JSON.stringify(widen.body)).toBe(200);
    expect(data(widen)).toMatchObject({ state: 'requested', exceeded: ['output'], source_channel_id: channel });
    expect((await rule()).actions_json).toMatchObject({ batch_digest: false });
    expect(await useOf('source_processing_rule', ruleId)).toEqual([expect.objectContaining({ responsible_user_id: writer, outputs: ['mark_items'], request_proposal_id: null })]);
    // A viewer asks nothing.
    const before = await requests();
    expect((await update(viewer, { actions_json: { ...marks, batch_digest: true } })).http_status).toBeGreaterThanOrEqual(403);
    expect(await requests()).toBe(before);

    // Approved: exactly that change applies once, as the writer, on the approval's own use.
    await ownerApproves(data(widen).request_id);
    expect(await rule()).toMatchObject({ actions_json: expect.objectContaining({ batch_digest: true, mark_items: true }), responsible_user_id: writer });
    expect(await useOf('source_processing_rule', ruleId)).toEqual([expect.objectContaining({ responsible_user_id: writer, request_proposal_id: data(widen).request_id, outputs: ['batch_digest', 'mark_items'] })]);
    await ownerApproves(data(widen).request_id).catch(() => null);
    expect(await useOf('source_processing_rule', ruleId)).toHaveLength(1);

    // The other writer (not covered) pauses it, then resumes it with their Agent: asked; it stays paused and the writer's.
    expect((await update(other, { status: 'paused' })).http_status).toBe(200);
    const takeOver = data(await update(other, { status: 'active', agent_id: otherAgent }));
    expect(takeOver).toMatchObject({ state: 'requested', exceeded: expect.arrayContaining(['member']) });
    expect(await rule()).toMatchObject({ status: 'paused', responsible_user_id: writer });
    // The rule changes before the owner answers: the frozen change applies nothing, and the card stays.
    expect((await update(writer, { trigger_type: 'items_materialized' })).http_status).toBe(200);
    await expect(ownerApproves(takeOver.request_id)).rejects.toMatchObject({ statusCode: 409, responseBody: { code: 'source_rule_changed' } });
    expect(await statusOf(takeOver.request_id)).toBe('pending');
    expect(await rule()).toMatchObject({ status: 'paused', responsible_user_id: writer, trigger_type: 'items_materialized' });
    // In the Project's conversation the same resume says it is waiting for the owner, never that it resumed.
    const seeded = await seedCalendarRun(db.pool, { space, instructingUser: third });
    await db.pool.query('UPDATE sessions SET project_id=$2 WHERE id=$1', [seeded.session_id, project]);
    const thirdTurn = (await db.pool.query('UPDATE runs SET project_id=$2 WHERE id=$1 RETURNING *', [seeded.id, project])).rows[0];
    const told = await new CliAgentToolTransport(config()).call(thirdTurn, { name: 'schedule.set_status', id: randomUUID(), arguments: { category: 'source_processing_rule', id: ruleId, status: 'active' } }) as OperationToolResponse;
    expect(told.httpStatus, JSON.stringify(told.body)).toBe(200);
    expect(data(told as never)).toMatchObject({ status: 'paused', owner_request: { status: 'pending' }, explanation: expect.stringMatching(/^Waiting for the Source owner: nothing changed yet/) });
    expect(await rule()).toMatchObject({ status: 'paused', responsible_user_id: writer });
    // Asked again at the rule as it is now and approved: it resumes as the other writer, with their Agent.
    const again = data(await update(other, { status: 'active', agent_id: otherAgent }));
    expect(again.request_id).not.toBe(takeOver.request_id);
    await ownerApproves(again.request_id);
    expect(await rule()).toMatchObject({ status: 'active', responsible_user_id: other, agent_id: otherAgent });
    expect(await useOf('source_processing_rule', ruleId)).toEqual([expect.objectContaining({ responsible_user_id: other, request_proposal_id: again.request_id })]);
  });
});
