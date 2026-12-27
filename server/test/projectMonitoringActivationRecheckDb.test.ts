import { endProjectDataConsents } from "../src/composition/projectConsentRevocation.js";
import { createDefaultProposalApplierRegistry } from "../src/composition/proposalAppliers.js";
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectMonitoringConfig } from '@rainver/protocol';
import { monitoringFixture } from './support/monitoringFixture.js';
import { seedAgentWithVersion, seedSpaceMember } from './support/domainSeeds.js';
import { PgProposalApplyService } from '../src/modules/proposals/applyService.js';
import { PgProjectRepository } from '../src/modules/projects/repository.js';
import { enqueueDueMonitoring } from '../src/modules/sources/monitoring/heartbeat.js';

// ADR 0039 §1–2 on real PostgreSQL with a simulated arXiv Source (never fetched: collections are only admitted). A
// monitoring a writer W proposed on another member's Source runs as W, rechecked when the Project owner approves it:
// W's own access then — the owner's offer (its task cap, revocation, expiry, narrowing, W still a writer) or the
// owner's approval of W's request (W, the Source's generation, and the offer that approval was an exception to) — and
// never the approver's own management of the Source in W's place. Refused, the card stays pending and nothing runs.
const { db, space, owner, project, connection, identity, config, service, scope, offerSource } = monitoringFixture(import.meta.filename);
const writer = randomUUID(), other = randomUUID(), writerAgent = randomUUID();
const as = (userId: string) => ({ spaceId: space, userId });
// The fake clock is restored even when a test fails between faking and its own restore.
afterEach(() => { vi.useRealTimers(); });
const daily = (): ProjectMonitoringConfig => ({ ...scope(), agent_id: writerAgent,
  schedule: { collection_time: '22:00', stop_time: '23:45', digest_time: '07:00', recent_window_candidates: 100 } });
type Proposed = { proposal: { id: unknown } | null; monitoring_id?: string | null; dependencies?: { id: unknown; status?: unknown }[];
  resource_request?: { request_id: string; exceeded: string[] } };

async function members() {
  for (const user of [writer, other]) {
    await seedSpaceMember(db.pool, { space, user });
    await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())", [randomUUID(), space, project, user]);
  }
  await seedAgentWithVersion(db.pool, { agent: writerAgent, version: randomUUID(), space, owner: writer });
}
/** Hourly collections, so a later slot of the same day is a collection of its own. */
const hourly = (): ProjectMonitoringConfig => ({ ...scope(), agent_id: writerAgent,
  schedule: { digest_time: '07:00', recent_window_candidates: 100, collection: { kind: 'interval', every_minutes: 60 } } });
const propose = async (key: string, cfg: ProjectMonitoringConfig = daily()) =>
  await service().propose(as(writer), project, { config: cfg, expected_active_version_id: null, idempotency_key: key, create_new: true }) as Proposed;
const apply = () => new PgProposalApplyService(config(), createDefaultProposalApplierRegistry());
/** The history import the Project owner approves first, as the Proposals page does. */
async function approveHistory(proposalId: string) {
  const deps = (await db.pool.query<{ id: string }>(`SELECT id FROM proposals WHERE id=(SELECT payload_json->>'history_proposal_id' FROM proposals WHERE id=$1) AND status='pending'`, [proposalId])).rows;
  for (const dep of deps) await apply().accept(dep.id, identity);
}
/** The Project owner (who also manages the Source) approves the activation card. */
async function ownerActivates(proposalId: string) {
  await approveHistory(proposalId);
  return apply().accept(proposalId, identity);
}
const draftedFor = async (requestId: string) => (await db.pool.query<{ id: string; monitoring_id: string }>(`SELECT pr.id,v.monitoring_id FROM proposals pr JOIN project_information_monitoring_versions v ON v.proposal_id=pr.id
  WHERE pr.proposal_type='project_information_monitoring_activation' AND pr.payload_json->>'resource_request_id'=$1`, [requestId])).rows[0]!;
const scheduled = async (monitoringId: string) => (await db.pool.query<{ user_id: string; status: string; metadata_json: Record<string, unknown> }>(
  "SELECT user_id,status,metadata_json FROM scheduler_tasks WHERE task_type='project_information_monitoring' AND task_key=$1", [monitoringId])).rows[0] ?? null;
const installed = async (monitoringId: string) => (await db.pool.query<{ active_version_id: string | null }>('SELECT active_version_id FROM project_information_monitorings WHERE id=$1', [monitoringId])).rows[0]!.active_version_id;
const statusOf = async (proposalId: string) => (await db.pool.query<{ status: string }>('SELECT status FROM proposals WHERE id=$1', [proposalId])).rows[0]!.status;
const uses = async () => (await db.pool.query<{ subject_id: string; grant_id: string | null; request_proposal_id: string | null; status: string; responsible_user_id: string }>(
  "SELECT subject_id,grant_id,request_proposal_id,status,responsible_user_id FROM project_resource_grant_uses WHERE subject_kind='project_monitoring' ORDER BY created_at,id")).rows;
async function op(user: string, name: string, input: Record<string, unknown>) {
  const { operationRuntime } = await import('../src/modules/systemActions/operations/runtime.js');
  const { sessionActor } = await import('../src/modules/systemActions/operations/actor.js');
  return (await operationRuntime(config())).execute(name, input, sessionActor(as(user)), randomUUID(), randomUUID());
}
const collections = async (monitoringId: string) => (await db.pool.query<{ n: number }>(
  "SELECT count(*)::int AS n FROM project_operations WHERE project_id=$1 AND progress_json->>'purpose'='information_monitoring' AND progress_json->>'monitoring_id'=$2", [project, monitoringId])).rows[0]!.n;
/** The monitoring's next scheduled collection comes due and the Sources heartbeat runs. */
async function nextCollection(monitoringId: string, hoursLater = 0) {
  const slot = new Date(Date.now() + hoursLater * 3_600_000 - 1000);
  await db.pool.query("UPDATE scheduler_tasks SET next_run_at=$1 WHERE task_key=$2", [slot.toISOString(), monitoringId]);
  await db.pool.query("UPDATE project_operations SET status='completed' WHERE project_id=$1 AND status='active'", [project]);
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(slot.getTime() + 500) });
  try { await enqueueDueMonitoring(db.pool, config(), new Date(slot.getTime() + 500)); } finally { vi.useRealTimers(); }
}

describe('Approving a monitoring rechecks its proposer\'s own access to another member\'s Source (ADR 0039 §1–2)', () => {
  it('installs only as many of a writer\'s monitorings as the offer\'s task cap allows, never on the approver\'s access', async () => {
    if (!db.available) return;
    await members();
    await offerSource({ member_scope: 'selected', member_user_ids: [writer], max_tasks: 1 });
    // Both are within the offer when proposed: no task is taken until one is set up.
    const first = await propose('first');
    const second = await propose('second');
    expect(first.proposal && second.proposal).toBeTruthy();
    await ownerActivates(String(first.proposal!.id));
    expect(await scheduled(first.monitoring_id!)).toMatchObject({ user_id: writer, status: 'active' });
    // The second would pass the cap: refused for the writer, and the owner's own management of the Source does not
    // install it in their place. The card stays pending; nothing is scheduled.
    await expect(apply().accept(String(second.proposal!.id), identity)).rejects.toMatchObject({ statusCode: 409, responseBody: { code: 'source_grant_required', exceeded: ['max_tasks'] } });
    expect(await statusOf(String(second.proposal!.id))).toBe('pending');
    expect(await installed(second.monitoring_id!)).toBeNull();
    expect(await scheduled(second.monitoring_id!)).toBeNull();
    expect((await uses()).filter(use => use.status === 'active').map(use => use.subject_id)).toEqual([first.monitoring_id]);
  });

  it.each([
    ['revoked', async () => { const grant = await offerSource(); return grant; }, async (grant: { grant_id: string }) => {
      expect((await op(owner, 'project.resource_grant.revoke', { project_id: project, grant_id: grant.grant_id })).http_status).toBe(200);
    }],
    ['expired', async () => offerSource(), async () => {
      await db.pool.query("UPDATE project_resource_grants SET expires_at=now()-interval '1 second' WHERE resource_id=$1", [connection]);
    }],
    ['narrowed to another member', async () => offerSource(), async (grant: { grant_id: string; revision: number }) => {
      await offerSource({ grant_id: grant.grant_id, expected_revision: grant.revision, member_scope: 'selected', member_user_ids: [other] });
    }],
    ['left by the proposer', async () => offerSource(), async () => {
      await new PgProjectRepository(db.pool).removeMember(identity, project, writer, endProjectDataConsents);
    }],
  ])('leaves a monitoring proposed within the offer pending when the offer is %s before approval', async (_case, offer, change) => {
    if (!db.available) return;
    await members();
    const grant = await offer();
    const proposed = await propose('within');
    expect(proposed.proposal).toBeTruthy();
    await approveHistory(String(proposed.proposal!.id));
    await change(grant);
    // The Project owner manages the Source themselves; approving still never runs it on their access.
    await expect(apply().accept(String(proposed.proposal!.id), identity)).rejects.toMatchObject({ statusCode: 409 });
    expect(await statusOf(String(proposed.proposal!.id))).toBe('pending');
    expect(await installed(proposed.monitoring_id!)).toBeNull();
    expect(await scheduled(proposed.monitoring_id!)).toBeNull();
    expect((await uses()).filter(use => use.status === 'active')).toEqual([]);
  });

  it('lets an approved request tied to an offer lapse with that offer before activation, keep through narrowing, and stop the next run once revoked', async () => {
    if (!db.available) return;
    await members();
    const offer = await offerSource({ member_scope: 'selected', member_user_ids: [writer], max_tasks: 1 });
    const used = await propose('used');
    await ownerActivates(String(used.proposal!.id));

    // Beyond the cap: asked, and approved by the Source owner as an exception to this offer.
    const asked = await propose('asked');
    expect(asked).toMatchObject({ proposal: null, resource_request: { exceeded: ['max_tasks'] } });
    const lapsing = asked.resource_request!.request_id;
    await apply().accept(lapsing, identity, { ownerCardDecision: true });
    const lapsingDraft = await draftedFor(lapsing);
    await approveHistory(lapsingDraft.id);
    // Revoked before the Project owner approves the drafted monitoring: the approval lapsed with it.
    expect((await op(owner, 'project.resource_grant.revoke', { project_id: project, grant_id: offer.grant_id })).http_status).toBe(200);
    await expect(apply().accept(lapsingDraft.id, identity)).rejects.toMatchObject({ statusCode: 409, responseBody: { code: 'source_request_changed', reason: 'grant_ended' } });
    expect(await installed(lapsingDraft.monitoring_id)).toBeNull();
    expect(await scheduled(lapsingDraft.monitoring_id)).toBeNull();
    // A new offer does not revive it: the approval was an exception to the one that ended.
    const renewed = await offerSource({ member_scope: 'selected', member_user_ids: [writer], max_tasks: 1 });
    await expect(apply().accept(lapsingDraft.id, identity)).rejects.toMatchObject({ statusCode: 409, responseBody: { code: 'source_request_changed' } });

    // Another request on the renewed offer (its one task taken), approved and then activated: its use stands on it.
    const holder = await propose('holder');
    await ownerActivates(String(holder.proposal!.id));
    const kept = await propose('kept', hourly());
    const keptRequest = kept.resource_request!.request_id;
    await apply().accept(keptRequest, identity, { ownerCardDecision: true });
    const keptDraft = await draftedFor(keptRequest);
    // Narrowing the offer meanwhile (the writer no longer named) leaves the owner's approval of this one task as approved.
    await offerSource({ grant_id: renewed.grant_id, expected_revision: renewed.revision, member_scope: 'selected', member_user_ids: [other], max_tasks: 1 });
    await ownerActivates(keptDraft.id);
    expect(await scheduled(keptDraft.monitoring_id)).toMatchObject({ user_id: writer, status: 'active' });
    expect((await uses()).find(use => use.subject_id === keptDraft.monitoring_id)).toMatchObject({ grant_id: renewed.grant_id, request_proposal_id: keptRequest, status: 'active', responsible_user_id: writer });
    await nextCollection(keptDraft.monitoring_id);
    const ran = await collections(keptDraft.monitoring_id);
    expect(ran).toBe(1);

    // Revoked once it runs: the next scheduled collection is refused and reads nothing.
    expect((await op(owner, 'project.resource_grant.revoke', { project_id: project, grant_id: renewed.grant_id })).http_status).toBe(200);
    await nextCollection(keptDraft.monitoring_id, 1);
    expect(await collections(keptDraft.monitoring_id)).toBe(ran);
    expect(await scheduled(keptDraft.monitoring_id)).toMatchObject({ metadata_json: { blocked_reason: 'permission_changed' } });
    expect((await uses()).find(use => use.subject_id === keptDraft.monitoring_id)).toMatchObject({ status: 'ended' });
  });

  it('keeps an approval given with no offer on its own, but rechecks its requester and the Source\'s generation', async () => {
    if (!db.available) return;
    await members();
    const asked = await propose('independent');
    expect(asked.resource_request?.exceeded).toEqual(['no_grant']);
    const request = asked.resource_request!.request_id;
    await apply().accept(request, identity, { ownerCardDecision: true });
    const draft = await draftedFor(request);
    await approveHistory(draft.id);
    // An offer made and revoked meanwhile is not the one it was approved on (there was none): it still stands.
    const unrelated = await offerSource();
    expect((await op(owner, 'project.resource_grant.revoke', { project_id: project, grant_id: unrelated.grant_id })).http_status).toBe(200);
    // The Source changed since (another generation): refused until it is what was approved.
    await db.pool.query('UPDATE source_connections SET access_revision=access_revision+1 WHERE id=$1', [connection]);
    await expect(apply().accept(draft.id, identity)).rejects.toMatchObject({ statusCode: 409, responseBody: { code: 'source_request_changed' } });
    await db.pool.query('UPDATE source_connections SET access_revision=access_revision-1 WHERE id=$1', [connection]);
    await apply().accept(draft.id, identity);
    expect(await scheduled(draft.monitoring_id)).toMatchObject({ user_id: writer, status: 'active' });
    expect((await uses()).find(use => use.subject_id === draft.monitoring_id)).toMatchObject({ grant_id: null, request_proposal_id: request, status: 'active' });
  });
});
