import { EvolutionBundleDecisionReceiptSchema } from "@rainver/protocol";
import { randomUUID } from "node:crypto";
import { withQueryableTransaction, HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { withBundleDecisionOwner } from "../systemActions/operations/proposalTransitions.js";
import { withPolicyAuditRecovery } from "../policy/auditWriter.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import type { EvolutionBundleDecision, ProposalDecisionPort } from "./bundleRepository.js";
import { sha256Json } from "./hash.js";
import { EVOLUTION_BUNDLE_DECISION_JOB, type BundleDecisionRow, type FrozenBundleMember } from "./bundleDecisionTypes.js";

const active = ['pending', 'applying', 'compensating', 'compensation_failed'];

export async function decisionReceipt(db: Queryable, space: string, bundle: string, id: string | null = null) {
  const row = (await db.query<BundleDecisionRow>('SELECT * FROM evolution_bundle_decisions WHERE space_id=$1 AND bundle_id=$2 AND ($3::text IS NULL OR id=$3) ORDER BY created_at DESC,id DESC LIMIT 1', [space, bundle, id])).rows[0];
  return row ? EvolutionBundleDecisionReceiptSchema.parse({
    id: row.id,
    status: row.status,
    job_id: row.job_id,
    error: row.error ? 'bundle_decision_' + (row.status === 'compensation_failed' ? 'compensation_failed' : 'failed') : null,
    member_ids: row.frozen_json.map(m => m.proposalId)
  }) : null;
}

export async function assertNoActiveBundleDecision(db: Queryable, space: string, bundle: string) {
  if ((await db.query('SELECT id FROM evolution_bundle_decisions WHERE space_id=$1 AND bundle_id=$2 AND status=ANY($3::text[])', [space, bundle, active])).rows.length) throw new HttpError(409, 'Evolution bundle has a durable decision in progress');
}

async function frozenMembers(db: Queryable, identity: SpaceUserIdentity, bundle: string, decisions: EvolutionBundleDecision[]): Promise<FrozenBundleMember[]> {
  const unique = new Map(decisions.map(d => [d.proposalId, d]));
  if (!unique.size) throw new HttpError(422, 'decisions must not be empty');
  const rows = (await db.query<{
    id: string;
    payload_json: Record<string, unknown>;
    proposal_type: string;
  }>(`SELECT p.id,p.payload_json,p.proposal_type FROM evolution_bundle_members m JOIN proposals p ON p.id=m.proposal_id AND p.space_id=$1 WHERE m.bundle_id=$2 AND m.proposal_id=ANY($3::varchar[]) ORDER BY m.position`, [identity.spaceId, bundle, [...unique.keys()]])).rows;
  if (rows.length !== unique.size) throw new HttpError(404, 'Evolution bundle member not found');
  return rows.map(p => {
    const d = unique.get(p.id)!;
    if (!['approve', 'reject'].includes(d.decision)) throw new HttpError(422, 'Invalid decision');
    return {
      proposalId: p.id,
      decision: d.decision,
      note: d.note ?? null,
      payload: p.payload_json,
      payloadHash: sha256Json(p.payload_json),
      proposalType: p.proposal_type
    };
  });
}

export async function preflight(client: Queryable, identity: SpaceUserIdentity, frozen: FrozenBundleMember[], service: ProposalDecisionPort) {
  if (!service.prepareBundleDecisionInTransaction) throw new HttpError(503, 'Canonical bundle preparation unavailable');
  const proposals = new Map<string, Awaited<ReturnType<NonNullable<ProposalDecisionPort['prepareBundleDecisionInTransaction']>>>>();
  for (const m of frozen) {
    const p = await service.prepareBundleDecisionInTransaction(client, m.proposalId, identity, m.decision);
    if (sha256Json(p.payload_json) !== m.payloadHash || p.proposal_type !== m.proposalType) throw new HttpError(409, 'Frozen bundle payload changed');
    proposals.set(m.proposalId, p);
  }
  return proposals;
}

export async function queueBundleDecision(pool: Queryable, identity: SpaceUserIdentity, bundle: string, decisions: EvolutionBundleDecision[], service: ProposalDecisionPort, databaseUrl: string | undefined, readBundle: () => Promise<Record<string, unknown> | null>) {
  if (!databaseUrl) throw new HttpError(503, 'Bundle decisions require configured audit recovery');
  if (!(await readBundle())) throw new HttpError(404, 'Evolution bundle not found');
  const previous = (await pool.query<BundleDecisionRow>('SELECT * FROM evolution_bundle_decisions WHERE space_id=$1 AND bundle_id=$2 AND user_id=$3 ORDER BY created_at DESC', [identity.spaceId, bundle, identity.userId])).rows;
  const request = decisions.map(d => [d.proposalId, d.decision, d.note ?? null]).sort();
  const replay = previous.find(row => sha256Json(row.frozen_json.map(d => [d.proposalId, d.decision, d.note]).sort()) === sha256Json(request));
  if (replay) {
    // A failed, fully compensated attempt may be explicitly submitted again.
    // Keep its frozen approval/intent identity; only an exhausted/stopped backing
    // Job is replaced. Concurrent/lost-response replays see the same live Job.
    if (replay.status === 'failed') await resumeFailedDecision(pool, identity, replay, service,databaseUrl);
    return {
      ...(await readBundle())!,
      decision: await decisionReceipt(pool, identity.spaceId, bundle, replay.id)
    };
  }
  let intentId: string | undefined;
  const frozen = await frozenMembers(pool, identity, bundle, decisions),
    fingerprint = sha256Json({
      user: identity.userId,
      frozen
    });
  await withPolicyAuditRecovery(databaseUrl, () => withQueryableTransaction(pool, async db => {
    await withBundleDecisionOwner(db, identity.spaceId, frozen.map(m => m.proposalId), async () => {
      await lockBundleDecision(db, bundle);
      // Replay consults retained intent before pending-state validation, not approvals.
      const old = (await db.query<BundleDecisionRow>('SELECT * FROM evolution_bundle_decisions WHERE space_id=$1 AND bundle_id=$2 AND fingerprint=$3', [identity.spaceId, bundle, fingerprint])).rows[0];
      if (old) {
        intentId = old.id;
        return;
      }
      await assertNoActiveBundleDecision(db, identity.spaceId, bundle);
      const current = await frozenMembers(db, identity, bundle, decisions);
      if (sha256Json(current) !== sha256Json(frozen)) throw new HttpError(409, 'Frozen bundle membership changed');
      await preflight(db, identity, frozen, service);
      const effects: BundleDecisionRow['effects_json'] = {};
      for (const m of frozen.filter(m => m.decision === 'approve' && m.proposalType === 'code_patch')) {
        if (!service.prepareBundlePatchInTransaction) throw new HttpError(503, 'Canonical patch preparation unavailable');
        const plan = await service.prepareBundlePatchInTransaction(db, m.proposalId, identity);
        effects[m.proposalId] = {
          root: plan.root,
          protectedFolder: plan.folder.protected,
          folderId: plan.folderId,
          operations: plan.operations,
          before: []
        };
      }
      const id = randomUUID();
      intentId = id;
      await db.query("INSERT INTO evolution_bundle_decisions(id,space_id,bundle_id,user_id,fingerprint,status,frozen_json,effects_json,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'pending',$6::jsonb,$7::jsonb,now(),now())", [id, identity.spaceId, bundle, identity.userId, fingerprint, JSON.stringify(frozen), JSON.stringify(effects)]);
      const job = await new PgJobQueueRepository(db).enqueue({
        job_type: EVOLUTION_BUNDLE_DECISION_JOB,
        space_id: identity.spaceId,
        user_id: identity.userId,
        payload: {
          decision_id: id
        },
        max_attempts: 5
      });
      await db.query('UPDATE evolution_bundle_decisions SET job_id=$2 WHERE id=$1', [id, job.id]);
    }, identity.userId);
  }));
  return {
    ...(await readBundle())!,
    decision: await decisionReceipt(pool, identity.spaceId, bundle, intentId ?? null)
  };
}

async function resumeFailedDecision(pool: Queryable, identity: SpaceUserIdentity, retained: BundleDecisionRow, service: ProposalDecisionPort,databaseUrl:string) {
  await withPolicyAuditRecovery(databaseUrl, () => withQueryableTransaction(pool, async db => {
    await withBundleDecisionOwner(db, identity.spaceId, retained.frozen_json.map(m => m.proposalId), async () => {
      await lockBundleDecision(db, retained.bundle_id);
      const row = (await db.query<BundleDecisionRow>("SELECT * FROM evolution_bundle_decisions WHERE id=$1 AND space_id=$2 AND user_id=$3 FOR UPDATE", [retained.id, identity.spaceId, identity.userId])).rows[0];
      if (!row || row.status !== 'failed') return;
      const job = (await db.query<{
        status: string;
      }>("SELECT status FROM jobs WHERE id=$1", [row.job_id])).rows[0];
      if (job && !['failed', 'cancelled', 'completed'].includes(job.status)) return;
      await assertNoActiveBundleDecision(db, identity.spaceId, row.bundle_id);
      await preflight(db, identity, row.frozen_json, service);
      for (const effect of Object.values(row.effects_json)) {
        effect.compensated = false;
        delete effect.receipt;
      }
      const next = await new PgJobQueueRepository(db).enqueue({
        job_type: EVOLUTION_BUNDLE_DECISION_JOB,
        space_id: identity.spaceId,
        user_id: identity.userId,
        payload: {
          decision_id: row.id
        },
        max_attempts: 5
      });
      await db.query("UPDATE evolution_bundle_decisions SET status='pending',job_id=$2,effects_json=$3::jsonb,result_json=NULL,error=NULL,updated_at=now() WHERE id=$1", [row.id, next.id, JSON.stringify(row.effects_json)]);
    }, identity.userId);
  }));
}

export async function lockBundleDecision(db:Queryable,bundleId:string){
 // Domain serialization follows complete key admission; never a session lock
 // spanning per-member transactions. Disjoint decisions retain row-lock waiting.
 await db.query('SELECT id FROM evolution_bundles WHERE id=$1 FOR UPDATE',[bundleId]);
}
