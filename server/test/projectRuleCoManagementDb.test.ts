import { createDefaultProposalApplierRegistry } from "../src/composition/proposalAppliers.js";
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { monitoringFixture } from './support/monitoringFixture.js';
import { seedAgentWithVersion, seedProjectMainlineRoom, seedSpaceMember } from './support/domainSeeds.js';
import { SourcePostProcessingService } from '../src/modules/sources/postProcessing/service.js';
import { PgSourcePostProcessingRepository } from '../src/modules/sources/postProcessing/repository.js';
import { collectSourceProcessingRules } from '../src/modules/monitoringStatus/monitoringCollectors.js';
import { CliAgentToolTransport } from '../src/modules/runs/cliToolTransport.js';
import type { OperationToolResponse } from '../src/modules/systemActions/operations/agentResult.js';
import { PgProposalApplyService } from '../src/modules/proposals/applyService.js';
import { seedCalendarRun } from './support/calendarRun.js';

// ADR 0039 §1–2 for processing rules of a Project on its own Source, on real PostgreSQL (no model is called: every run
// here either is refused before reading anything or finds no new items). The Source's owner (also the Project owner)
// offers it for processing rules that only mark items, to writers A and B. A rule is the Project's work: a covered
// writer lists it in full and changes, resumes or runs it like its creator; whoever changes or resumes it becomes the
// person it runs for (its creator stays provenance), so its scheduled runs are theirs, under their own coverage. A run
// started by hand is for the person who started it and does not move its schedule. Narrowing or revoking the offer
// stops the queue for the person it runs for. A viewer, a writer the offer does not cover, a personal rule and another
// Project's rule stay apart.
const { db, space, owner, project, channel, connection, identity, config, offerSource } = monitoringFixture(import.meta.filename);
const a = randomUUID(), b = randomUUID(), c = randomUUID(), viewer = randomUUID();
const agentA = randomUUID(), agentB = randomUUID(), agentC = randomUUID();
const otherProject = randomUUID();
const as = (userId: string) => ({ spaceId: space, userId });
async function members() {
  for (const [user, role] of [[a, 'member'], [b, 'member'], [c, 'member'], [viewer, 'viewer']] as const) {
    await seedSpaceMember(db.pool, { space, user });
    await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'active',now(),now())", [randomUUID(), space, project, user, role]);
  }
  for (const [agent, user] of [[agentA, a], [agentB, b], [agentC, c]] as const) await seedAgentWithVersion(db.pool, { agent, version: randomUUID(), space, owner: user });
  // Each person's Agent is their own.
  await db.pool.query("UPDATE agents SET visibility='private' WHERE id=ANY($1::varchar[])", [[agentA, agentB, agentC]]);
}
async function op(user: string, name: string, input: Record<string, unknown>) {
  const { operationRuntime } = await import('../src/modules/systemActions/operations/runtime.js');
  const { sessionActor } = await import('../src/modules/systemActions/operations/actor.js');
  return (await operationRuntime(config())).execute(name, input, sessionActor(as(user)), randomUUID(), randomUUID());
}
const data = (out: { body: unknown }) => (out.body as { data: Record<string, any> }).data;
const hourly = { schedule: { kind: 'interval', every_minutes: 60 } };
const rules = () => new SourcePostProcessingService(db.pool, config());
const ruleRow = async (id: string) => (await db.pool.query<{ created_by_user_id: string; responsible_user_id: string; status: string; agent_id: string; name: string }>(
  'SELECT created_by_user_id,responsible_user_id,status,agent_id,name FROM source_post_processing_rules WHERE id=$1', [id])).rows[0]!;
const ruleUse = async (id: string) => (await db.pool.query<{ responsible_user_id: string; status: string; end_reason: string | null; outputs: string[] }>(
  "SELECT responsible_user_id,status,end_reason,outputs FROM project_resource_grant_uses WHERE subject_kind='source_processing_rule' AND subject_id=$1 ORDER BY created_at DESC,id LIMIT 1", [id])).rows[0];
const task = async (id: string) => (await db.pool.query<{ user_id: string; next_run_at: string | null }>(
  "SELECT user_id,next_run_at::text AS next_run_at FROM scheduler_tasks WHERE task_type='source_post_processing_rule' AND task_key=$1", [id])).rows[0];
const dispatchJobs = async (id: string) => (await db.pool.query<{ user_id: string }>(
  "SELECT user_id FROM jobs WHERE job_type='source_post_processing_event' AND payload_json->>'rule_id'=$1 ORDER BY created_at", [id])).rows.map(row => row.user_id);
/** The rule's next scheduled run, as the queue fires it. */
async function fire(id: string) {
  const row = await new PgSourcePostProcessingRepository(db.pool).getRule(space, id);
  return rules().fireScheduledRule(row!);
}
const update = (user: string, ruleId: string, changes: Record<string, unknown>) => op(user, 'source.processing.rule.update', { source_channel_id: channel, rule_id: ruleId, changes });

describe('A Project\'s processing rules on its own Source are managed by its covered writers (ADR 0039 §1–2)', () => {
  it('hands a rule to whoever changes or resumes it, runs it by hand for the real person, and stops its queue once narrowed or revoked', async () => {
    if (!db.available) return;
    await members();
    const offer = await offerSource({ purposes: ['processing_rule'], member_scope: 'selected', member_user_ids: [a, b], outputs: ['mark_items'] });

    // A creates it: A is its creator and the person it runs for.
    const made = await op(a, 'source.processing.rule.create', { source_channel_id: channel, rule: { name: 'Triage', trigger_type: 'schedule', trigger_config_json: hourly,
      agent_id: agentA, project_id: project, actions_json: { batch_digest: false, per_item_summary: false, extract_evidence: false, create_proposals: false, mark_items: true } } });
    expect(made.http_status, JSON.stringify(made.body)).toBe(201);
    const id = data(made).id as string;
    expect(await ruleRow(id)).toMatchObject({ created_by_user_id: a, responsible_user_id: a });
    expect(await task(id)).toMatchObject({ user_id: a });

    // B lists it in full (it is the Project's work and B may manage it); C, a writer the offer does not cover, and the
    // viewer read it by status only.
    const listed = async (user: string) => (await rules().listRules(as(user), channel)).find(rule => rule.id === id);
    expect(await listed(b)).toMatchObject({ name: 'Triage', actions_json: expect.objectContaining({ mark_items: true }), responsible_user_id: a });
    expect(await listed(c)).toMatchObject({ actions_json: null, input_config_json: null });
    expect(await listed(viewer)).toMatchObject({ actions_json: null });

    // B changes it, naming their own Agent: B is responsible from now on, on their own coverage; A stays its creator.
    const renamed = await update(b, id, { name: 'Triage (B)', agent_id: agentB });
    expect(renamed.http_status, JSON.stringify(renamed.body)).toBe(200);
    expect(await ruleRow(id)).toMatchObject({ created_by_user_id: a, responsible_user_id: b, agent_id: agentB });
    expect(await ruleUse(id)).toMatchObject({ responsible_user_id: b, status: 'active', outputs: ['mark_items'] });
    expect(await task(id)).toMatchObject({ user_id: b });
    // Its scheduled run is B's now: it reads nothing new here and is recorded as B's.
    const scheduledRun = await fire(id);
    expect(scheduledRun).toMatchObject({ triggered_by_user_id: b, status: 'skipped' });

    // A change keeping an Agent the person cannot use is refused with the reason; nothing changes.
    const keepsAgent = await update(a, id, { name: 'Triage (A)' });
    expect(keepsAgent.http_status).toBe(409);
    expect(await ruleRow(id)).toMatchObject({ responsible_user_id: b, name: 'Triage (B)' });
    // C may pause it (a pause hands nothing over) but not turn it back on: C is outside the offer, so the Source's owner
    // is asked and it stays paused, still B's.
    expect((await update(c, id, { status: 'paused' })).http_status).toBe(200);
    expect(await ruleRow(id)).toMatchObject({ status: 'paused', responsible_user_id: b });
    const cResumes = await update(c, id, { status: 'active', agent_id: agentC });
    expect(cResumes.http_status, JSON.stringify(cResumes.body)).toBe(200);
    expect(data(cResumes)).toMatchObject({ state: 'requested', exceeded: ['member'] });
    expect(await ruleRow(id)).toMatchObject({ status: 'paused', responsible_user_id: b });
    // A turns it back on with their own Agent and takes it over again.
    expect((await update(a, id, { status: 'active', agent_id: agentA })).http_status).toBe(200);
    expect(await ruleRow(id)).toMatchObject({ status: 'active', responsible_user_id: a, created_by_user_id: a });
    expect(await ruleUse(id)).toMatchObject({ responsible_user_id: a, status: 'active' });

    // B runs it now: refused while A's Agent is A's alone; once A shares it, it runs for B (who started it), keeping its
    // schedule and the person it runs for.
    expect((await op(b, 'source.processing.rule.dispatch', { source_channel_id: channel, rule_id: id, mode: 'run' })).http_status).toBe(409);
    await db.pool.query("UPDATE agents SET visibility='space_shared' WHERE id=$1", [agentA]);
    const slot = (await task(id))!.next_run_at;
    const now = await op(b, 'source.processing.rule.dispatch', { source_channel_id: channel, rule_id: id, mode: 'run' });
    expect(now.http_status, JSON.stringify(now.body)).toBe(202);
    expect(await dispatchJobs(id)).toEqual([b]);
    expect((await task(id))!.next_run_at).toBe(slot);
    expect(await ruleRow(id)).toMatchObject({ responsible_user_id: a });
    // Neither C nor the viewer may run it.
    expect([403, 404]).toContain((await op(c, 'source.processing.rule.dispatch', { source_channel_id: channel, rule_id: id, mode: 'run' })).http_status);
    expect([403, 404]).toContain((await op(viewer, 'source.processing.rule.dispatch', { source_channel_id: channel, rule_id: id, mode: 'run' })).http_status);
    expect((await update(viewer, id, { status: 'paused' })).http_status).toBeGreaterThanOrEqual(403);

    // Narrowed to B only: A, whom it runs for, is no longer covered — the rule is paused at once and its use ends.
    const narrowed = await offerSource({ grant_id: offer.grant_id, expected_revision: offer.revision, purposes: ['processing_rule'], member_scope: 'selected', member_user_ids: [b], outputs: ['mark_items'] });
    expect(await ruleRow(id)).toMatchObject({ status: 'paused' });
    expect(await ruleUse(id)).toMatchObject({ status: 'ended', end_reason: 'grant_scope_narrowed' });
    expect(await fire(id)).toBeNull();
    // Had it been held at that moment (so not paused), its next scheduled run is still refused for A and pauses it.
    await db.pool.query("UPDATE source_post_processing_rules SET status='active' WHERE id=$1", [id]);
    expect(await fire(id)).toMatchObject({ status: 'skipped', triggered_by_user_id: a });
    expect(await ruleRow(id)).toMatchObject({ status: 'paused' });

    // B, still covered, takes it over by resuming it with their Agent; revoking then stops it for B the same way.
    expect((await update(b, id, { status: 'active', agent_id: agentB })).http_status).toBe(200);
    expect(await ruleRow(id)).toMatchObject({ status: 'active', responsible_user_id: b });
    expect((await op(owner, 'project.resource_grant.revoke', { project_id: project, grant_id: narrowed.grant_id })).http_status).toBe(200);
    expect(await ruleRow(id)).toMatchObject({ status: 'paused' });
    await db.pool.query("UPDATE source_post_processing_rules SET status='active' WHERE id=$1", [id]);
    const refused = await fire(id);
    expect(refused).toMatchObject({ status: 'skipped', triggered_by_user_id: b });
    expect(String(refused!.summary)).toMatch(/no longer covers|no longer manages/);
    expect(await ruleRow(id)).toMatchObject({ status: 'paused' });
    expect([403, 404, 409]).toContain((await op(b, 'source.processing.rule.dispatch', { source_channel_id: channel, rule_id: id, mode: 'run' })).http_status);
  });

  it('lists a Project\'s rules where its readers talk together, never a personal or another Project\'s rule or any settings', async () => {
    if (!db.available) return;
    await members();
    await offerSource({ purposes: ['processing_rule'], member_scope: 'future', outputs: ['mark_items'] });
    const made = await op(a, 'source.processing.rule.create', { source_channel_id: channel, rule: { name: 'Project triage', trigger_type: 'manual', agent_id: agentA, project_id: project,
      actions_json: { batch_digest: false, per_item_summary: false, extract_evidence: false, create_proposals: false, mark_items: true } } });
    expect(made.http_status, JSON.stringify(made.body)).toBe(201);
    const projectRule = data(made).id as string;
    // The Source owner's personal rule, and one of theirs for another Project they own.
    const personal = await rules().createRule({ spaceId: space, userId: owner }, channel, { name: 'Owner personal', trigger_type: 'manual', actions_json: { batch_digest: true } });
    await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Elsewhere','active',now(),now())`, [otherProject, space, owner]);
    await seedProjectMainlineRoom(db.pool, { space, project: otherProject, owner, title: 'Elsewhere', now: new Date().toISOString() });
    const elsewhere = randomUUID();
    await db.pool.query(`INSERT INTO source_post_processing_rules (id,space_id,source_channel_id,agent_id,project_id,name,status,trigger_type,created_by_user_id,responsible_user_id,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,'Elsewhere rule','active','manual',$6,$6,now(),now())`, [elsewhere, space, channel, (await ruleRow(projectRule)).agent_id, otherProject, owner]);
    expect('id' in personal).toBe(true);

    const shared = await collectSourceProcessingRules({ db: db.pool, config: config(), runId: null, turn: { person: b, spaceId: space, projectId: project, audience: 'project_shared' } });
    expect(shared.items.map(item => item.id)).toEqual([projectRule]);
    expect(shared.items[0]).toMatchObject({ title: 'Project triage', owner: 'other', state: 'active' });
    expect(JSON.stringify(shared.items[0])).not.toMatch(/mark_items|actions_json|input_config/);
    // The owner's own conversation still has their personal entry; another reader's does not show it.
    const ownersOwn = await collectSourceProcessingRules({ db: db.pool, config: config(), runId: null, turn: { person: owner, spaceId: space, projectId: null, audience: 'private' } });
    expect(ownersOwn.items.map(item => item.id).sort()).toEqual([projectRule, (personal as { id: string }).id, elsewhere].sort());
    const bsOwn = await collectSourceProcessingRules({ db: db.pool, config: config(), runId: null, turn: { person: b, spaceId: space, projectId: null, audience: 'private' } });
    expect(bsOwn.items.map(item => item.id)).toEqual([projectRule]);
    // B's list of the Source shows the Project rule in full, the owner's personal rule by status only.
    const listed = await rules().listRules(as(b), channel);
    expect(listed.find(rule => rule.id === (personal as { id: string }).id)).toMatchObject({ actions_json: null, input_config_json: null, trigger_config_json: null });
    expect(listed.find(rule => rule.id === projectRule)).toMatchObject({ actions_json: expect.objectContaining({ mark_items: true }) });
    void connection;
  });
});

// The same take-over from the Project's shared conversation (schedule.update / schedule.set_status), ADR 0039 §1–2. A
// rule A set up with A's private Agent: covered writer B retimes or resumes it there and it runs for B with an Agent B
// may use — the one B names (this conversation's Agent), else, A's being private, the system Source processing Agent,
// which the reply says. A pause hands nothing over; run now never borrows A's Agent. Uncovered writer C's change goes to
// the Source owner frozen at the rule with its Agent choice; approved, it applies once as C, rechecked (a changed rule or
// an Agent C can no longer use applies nothing). A's Agent is never used for B or C, named, or accepted when named.
describe('Taking a Project rule over from its shared conversation (ADR 0039 §1–2)', () => {
  const marks = { batch_digest: false, per_item_summary: false, extract_evidence: false, create_proposals: false, mark_items: true };
  const daily = { kind: 'calendar', times: ['09:30'], timezone: 'UTC' };
  async function roomTurn(user: string) {
    const roomId = (await db.pool.query<{ id: string }>('SELECT id FROM rooms WHERE project_id=$1 AND is_mainline', [project])).rows[0]?.id
      ?? (await seedProjectMainlineRoom(db.pool, { space, project, owner })).roomId;
    await db.pool.query("INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now()) ON CONFLICT DO NOTHING", [randomUUID(), space, roomId, user]);
    const run = await seedCalendarRun(db.pool, { space, instructingUser: user, room: { id: roomId, project } });
    // The conversation's Agent is the person's own and private.
    await db.pool.query("UPDATE agents SET visibility='private' WHERE id=$1", [run.agent_id]);
    return run;
  }
  const say = async (run: Awaited<ReturnType<typeof roomTurn>>, name: string, args: object) =>
    await new CliAgentToolTransport(config()).call(run, { name, id: randomUUID(), arguments: args }) as OperationToolResponse;
  const code = (out: OperationToolResponse) => (out.body as { error?: { metadata?: { code?: string } } }).error?.metadata?.code;
  const told = (out: OperationToolResponse) => (out.body as { data: Record<string, any> }).data;
  const systemAgent = async () => (await db.pool.query<{ id: string }>("SELECT id FROM agents WHERE space_id=$1 AND agent_kind='system_source_post_processor' AND status='active'", [space])).rows[0]?.id;
  const ruleOf = async (id: string) => (await db.pool.query<{ responsible_user_id: string; status: string; agent_id: string; trigger_config_json: Record<string, any> }>(
    'SELECT responsible_user_id,status,agent_id,trigger_config_json FROM source_post_processing_rules WHERE id=$1', [id])).rows[0]!;
  const card = async (id: string) => (await db.pool.query<{ status: string; owner_user_id: string; summary: string; payload_json: Record<string, any> }>(
    'SELECT status,owner_user_id,summary,payload_json FROM proposals WHERE id=$1', [id])).rows[0]!;
  const ownerApproves = (requestId: string) => new PgProposalApplyService(config(), createDefaultProposalApplierRegistry()).accept(requestId, identity, { ownerCardDecision: true });
  async function asRule() {
    await members();
    await offerSource({ purposes: ['processing_rule'], member_scope: 'selected', member_user_ids: [a, b], outputs: ['mark_items'] });
    const made = await op(a, 'source.processing.rule.create', { source_channel_id: channel, rule: { name: 'Triage', trigger_type: 'schedule', trigger_config_json: hourly, agent_id: agentA, project_id: project, actions_json: marks } });
    expect(made.http_status, JSON.stringify(made.body)).toBe(201);
    return data(made).id as string;
  }

  it('lets a covered writer retime and resume a rule whose Agent is another member\'s, with an Agent they may use, and never borrows or names that Agent', async () => {
    if (!db.available) return;
    const id = await asRule();
    const bTurn = await roomTurn(b);
    const target = { category: 'source_processing_rule', id };

    // Run now would run A's private Agent for B: refused with the way on, nothing queued.
    const runNow = await say(bTurn, 'schedule.run_now', target);
    expect(runNow.httpStatus).toBe(409);
    expect(code(runNow)).toBe('schedule_agent_unusable');
    expect(await dispatchJobs(id)).toEqual([]);
    // Naming A's Agent is refused exactly as an id that does not exist; the reply never names it.
    const namedA = await say(bTurn, 'schedule.update', { ...target, schedule: daily, agent_id: agentA });
    const namedNothing = await say(bTurn, 'schedule.update', { ...target, schedule: daily, agent_id: randomUUID() });
    expect([namedA.httpStatus, code(namedA)]).toEqual([409, 'schedule_agent_unusable']);
    const refusal = (out: OperationToolResponse) => { const e = (out.body as { error: { message: string; metadata: unknown } }).error; return [e.message, e.metadata]; };
    expect(refusal(namedA)).toEqual(refusal(namedNothing));
    expect(JSON.stringify(namedA.body)).not.toContain(agentA);
    expect(await ruleOf(id)).toMatchObject({ responsible_user_id: a, agent_id: agentA });
    // Only a processing rule takes an Agent.
    const otherKind = await say(bTurn, 'schedule.set_status', { category: 'automation', id: randomUUID(), status: 'active', agent_id: bTurn.agent_id });
    expect([otherKind.httpStatus, code(otherKind)]).toEqual([422, 'schedule_invalid']);

    // A pause hands nothing over and takes no Agent: still A's, with A's Agent.
    const pauseNaming = await say(bTurn, 'schedule.set_status', { ...target, status: 'paused', agent_id: bTurn.agent_id });
    expect([pauseNaming.httpStatus, code(pauseNaming)]).toEqual([422, 'schedule_invalid']);
    const paused = await say(bTurn, 'schedule.set_status', { ...target, status: 'paused' });
    expect(paused.httpStatus, JSON.stringify(paused.body)).toBe(200);
    expect(await ruleOf(id)).toMatchObject({ status: 'paused', responsible_user_id: a, agent_id: agentA });
    const pausedAgain = await say(bTurn, 'schedule.set_status', { ...target, status: 'paused', agent_id: bTurn.agent_id });
    expect(code(pausedAgain)).toBe('schedule_invalid');

    // B resumes it without naming one: A's Agent is not B's to use, so the system Source processing Agent takes over and
    // the reply says so; it runs for B now.
    const resumed = await say(bTurn, 'schedule.set_status', { ...target, status: 'active' });
    expect(resumed.httpStatus, JSON.stringify(resumed.body)).toBe(200);
    expect(told(resumed)).toMatchObject({ status: 'active', explanation: expect.stringMatching(/^Resumed.*runs for this person.*system Source processing Agent runs it/) });
    expect(JSON.stringify(resumed.body)).not.toContain(agentA);
    expect(await ruleOf(id)).toMatchObject({ status: 'active', responsible_user_id: b, agent_id: await systemAgent() });
    expect(await ruleUse(id)).toMatchObject({ responsible_user_id: b, status: 'active' });
    expect(await task(id)).toMatchObject({ user_id: b });

    // B retimes it naming this conversation's Agent (B's own): changed in place, with that Agent, still B's.
    const retimed = await say(bTurn, 'schedule.update', { ...target, schedule: daily, agent_id: bTurn.agent_id });
    expect(retimed.httpStatus, JSON.stringify(retimed.body)).toBe(200);
    expect(told(retimed).explanation).toMatch(/Rule changed in place.*Agent this person chose/);
    expect(await ruleOf(id)).toMatchObject({ status: 'active', responsible_user_id: b, agent_id: bTurn.agent_id, trigger_config_json: { schedule: daily } });
    // Now B may run it now: for B, with B's Agent; its schedule and the person it runs for stay.
    const slot = (await task(id))!.next_run_at;
    const now = await say(bTurn, 'schedule.run_now', target);
    expect(now.httpStatus, JSON.stringify(now.body)).toBe(200);
    expect(await dispatchJobs(id)).toEqual([b]);
    expect((await task(id))!.next_run_at).toBe(slot);

    // A, who may not use B's private Agent, retimes it back: A's own usable Agent is not implied — the system one runs it.
    const aTurn = await roomTurn(a);
    const aRetimes = await say(aTurn, 'schedule.update', { ...target, schedule: { kind: 'interval', every_minutes: 120 } });
    expect(aRetimes.httpStatus, JSON.stringify(aRetimes.body)).toBe(200);
    expect(await ruleOf(id)).toMatchObject({ responsible_user_id: a, agent_id: await systemAgent() });
    // A "resume" of the active rule naming A's own Agent takes it over with it.
    const aTakes = await say(aTurn, 'schedule.set_status', { ...target, status: 'active', agent_id: agentA });
    expect(told(aTakes).explanation).toMatch(/^Taken over/);
    expect(await ruleOf(id)).toMatchObject({ responsible_user_id: a, agent_id: agentA });

    // A viewer reading this conversation changes nothing.
    const viewerTurn = await roomTurn(viewer);
    const byViewer = await say(viewerTurn, 'schedule.set_status', { ...target, status: 'paused' });
    expect(byViewer.httpStatus).toBeGreaterThanOrEqual(403);
    expect(await ruleOf(id)).toMatchObject({ status: 'active', responsible_user_id: a, agent_id: agentA });
    // The Source owner's personal rule is not addressable here at all.
    const personal = await rules().createRule(as(owner), channel, { name: 'Mine', trigger_type: 'schedule', trigger_config_json: hourly, actions_json: { batch_digest: true } });
    const hidden = await say(bTurn, 'schedule.update', { category: 'source_processing_rule', id: (personal as { id: string }).id, schedule: daily, agent_id: bTurn.agent_id });
    expect([hidden.httpStatus, code(hidden)]).toEqual([409, 'schedule_target_not_found']);
  });

  it('sends an uncovered writer\'s take-over to the Source owner frozen with its Agent choice, and applies it once as them, rechecked', async () => {
    if (!db.available) return;
    const id = await asRule();
    const cTurn = await roomTurn(c);
    const target = { category: 'source_processing_rule', id };

    // C retimes it: beyond the offer nothing changes; the owner's card carries the change with the system Agent (A's is
    // not C's to use), and the reply says it waits.
    const asked = await say(cTurn, 'schedule.update', { ...target, schedule: daily });
    expect(asked.httpStatus, JSON.stringify(asked.body)).toBe(200);
    expect(told(asked)).toMatchObject({ owner_request: { status: 'pending' }, explanation: expect.stringMatching(/^Waiting for the Source owner.*Once approved: Its Agent is not one this person may use/) });
    const first = told(asked).owner_request.request_id as string;
    expect(await ruleOf(id)).toMatchObject({ responsible_user_id: a, agent_id: agentA, trigger_config_json: hourly });
    const frozen = await card(first);
    expect(frozen).toMatchObject({ status: 'pending', owner_user_id: owner, payload_json: { operation: { kind: 'source_processing_rule.update', rule_id: id, changes: { agent_id: null, trigger_config_json: { schedule: daily } } } } });
    expect(frozen.summary).toMatch(/with the system Source processing Agent/);
    expect(JSON.stringify(frozen)).not.toContain(agentA);
    // Naming A's Agent asks nobody.
    const before = (await db.pool.query("SELECT count(*)::int AS n FROM proposals WHERE proposal_type='project_resource_request'")).rows[0].n;
    expect(code(await say(cTurn, 'schedule.update', { ...target, schedule: daily, agent_id: agentA }))).toBe('schedule_agent_unusable');
    expect((await db.pool.query("SELECT count(*)::int AS n FROM proposals WHERE proposal_type='project_resource_request'")).rows[0].n).toBe(before);

    // The rule changes before the owner answers: the frozen change applies nothing and the card stays.
    expect((await update(a, id, { trigger_config_json: { schedule: { kind: 'interval', every_minutes: 30 } } })).http_status).toBe(200);
    await expect(ownerApproves(first)).rejects.toMatchObject({ statusCode: 409, responseBody: { code: 'source_rule_changed' } });
    expect(await card(first)).toMatchObject({ status: 'pending' });
    expect(await ruleOf(id)).toMatchObject({ responsible_user_id: a, agent_id: agentA, trigger_config_json: { schedule: { every_minutes: 30 } } });

    // Asked again naming C's own Agent; C's Agent is retired before approval: rechecked for C, nothing applies.
    const named = told(await say(cTurn, 'schedule.update', { ...target, schedule: daily, agent_id: agentC }));
    expect(named.explanation).toMatch(/Once approved: It runs with the Agent this person chose/);
    expect((await card(named.owner_request.request_id)).payload_json.operation.changes).toMatchObject({ agent_id: agentC });
    await db.pool.query("UPDATE agents SET status='archived' WHERE id=$1", [agentC]);
    await expect(ownerApproves(named.owner_request.request_id)).rejects.toBeTruthy();
    expect(await ruleOf(id)).toMatchObject({ responsible_user_id: a, agent_id: agentA, trigger_config_json: { schedule: { every_minutes: 30 } } });

    // Asked once more as the rule is now, with the system Agent, and approved: applied once, as C, by that Agent.
    const third = told(await say(cTurn, 'schedule.update', { ...target, schedule: daily }));
    await ownerApproves(third.owner_request.request_id);
    expect(await ruleOf(id)).toMatchObject({ responsible_user_id: c, agent_id: await systemAgent(), trigger_config_json: { schedule: daily } });
    expect(await ruleUse(id)).toMatchObject({ responsible_user_id: c, status: 'active' });
    expect(await task(id)).toMatchObject({ user_id: c });
  });
});
