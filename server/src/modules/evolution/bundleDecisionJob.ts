import {applyPreparedCodePatchEffect,compensateCodePatchEffect} from '../projectFolders/codePatchEffects.js';
import {JobEffectLeaseLost} from '../jobs/effectAuthority.js';
import type { Pool } from '../../db/pool.js';
import { getDbPool } from '../../db/pool.js';
import type { ServerConfig } from '../../config.js';
import { withQueryableTransaction, HttpError, type Queryable } from "../routeUtils/common.js";
import { withBundleDecisionOwner } from '../systemActions/operations/proposalTransitions.js';
import { withPolicyAuditRecovery } from '../policy/auditWriter.js';
import { tryWithDedicatedSessionAdvisoryLock } from '../../db/advisoryLock.js';
import { tryWithJobAdvisoryLock } from '../jobs/jobLock.js';
import { PgJobQueueRepository } from '../jobs/repository.js';
import { JobDeferredError, type JobHandlerRegistry } from '../jobs/handlerRegistry.js';
import { PgProposalApplyService } from '../proposals/applyService.js';
import { prepareCodePatchPlan } from '../projectFolders/codePatch.js';
import { withCodePatchEffectReceipts, type CodePatchEffectReceipt } from '../projectFolders/codePatchEffectContext.js';
import { EvolutionBundleRepository } from "./bundleRepository.js";
import { lockBundleDecision } from "./bundleDecisionQueue.js";
import { sha256Json } from './hash.js';
import { EVOLUTION_BUNDLE_DECISION_JOB, type BundleDecisionRow } from "./bundleDecisionTypes.js";
import { preflight } from "./bundleDecisionQueue.js";
async function load(pool: Pool, id: string, space: string) {
  const row = (await pool.query<BundleDecisionRow>('SELECT * FROM evolution_bundle_decisions WHERE id=$1 AND space_id=$2', [id, space])).rows[0];
  if (!row) throw new HttpError(404, 'Bundle decision not found');
  return row;
}
async function saveEffects(pool: Pool, row: BundleDecisionRow) {
  await pool.query('UPDATE evolution_bundle_decisions SET effects_json=$2::jsonb,updated_at=now() WHERE id=$1', [row.id, JSON.stringify(row.effects_json)]);
}

/** Existing Job worker owns external execution. No DB transaction spans IO. */
export async function executeBundleDecision(config: ServerConfig, id: string, space: string, lease?: {
  jobId: string;
  workerId: string;
  userId: string | null;
  attempts: number;
}) {
  if (!config.databaseUrl) throw new Error('Bundle decisions require database');
  const pool = getDbPool(config.databaseUrl);
  const gate = await tryWithJobAdvisoryLock(pool, `evolution-decision-worker:${id}`, async () => {
    const row = await load(pool, id, space);
    if (lease && (lease.jobId !== row.job_id || lease.userId !== row.user_id)) throw new HttpError(409, 'Stale decision Job');
    const assertLease = async (db: Queryable = pool, lock = false) => {
      if (!lease) return;
      const job = (await db.query("SELECT id FROM jobs WHERE id=$1 AND claimed_by=$2 AND attempts=$3 AND status='running'" + (lock ? ' FOR SHARE' : ''), [lease.jobId, lease.workerId, lease.attempts])).rows[0];
      if (!job) throw new JobEffectLeaseLost('Decision Job no longer owns execution');
    };
    if (row.status === 'succeeded') return row.result_json;
    // Immutable success receipts can replay. Refuse stale delivery before
    // compensation or the failure handler can mutate intent/files.
    await assertLease();
    if (row.status === 'failed' && !lease) throw new Error(row.error ?? 'Bundle decision failed');
    const identity = {
        spaceId: row.space_id,
        userId: row.user_id
      },
      service = PgProposalApplyService.fromConfig(config);
    if (row.status === 'compensating' || row.status === 'compensation_failed') {
      await compensate(pool, row, assertLease);
      return {
        decision_id: id,
        status: 'failed'
      };
    }
    try {
      // Authority and frozen inputs are checked before any external write.
      await assertLease();
      // Only a real queue claim may retry a compensated failed attempt. The
      // existing Job attempt cap owns retry; frozen approval/receipt identity stays.
      if (row.status === 'failed') for (const effect of Object.values(row.effects_json)) {
        effect.compensated = false;
        delete effect.receipt;
      }
      const plans = await withPolicyAuditRecovery(config.databaseUrl, () => withQueryableTransaction(pool, async db => {
        const plans = new Map<string, Awaited<ReturnType<typeof prepareCodePatchPlan>>>();
        await withBundleDecisionOwner(db, row.space_id, row.frozen_json.map(m => m.proposalId), async () => {
          await lockBundleDecision(db, row.bundle_id);
          await assertLease(db, true);
          await preflight(db, identity, row.frozen_json, service);
          for (const m of row.frozen_json.filter(m => m.decision === 'approve' && m.proposalType === 'code_patch')) {
            plans.set(m.proposalId, await service.prepareBundlePatchInTransaction(db, m.proposalId, identity));
          }
          await db.query("UPDATE evolution_bundle_decisions SET status='applying',effects_json=$2::jsonb,error=NULL,updated_at=now() WHERE id=$1", [id, JSON.stringify(row.effects_json)]);
        }, row.user_id);
        return plans;
      }));
      for (const [proposalId, plan] of plans) {
        const locked = await tryWithJobAdvisoryLock(pool, `code-patch-folder:${plan.folderId}`, async () => {
          let effect = row.effects_json[proposalId];
          if (effect && (effect.root !== plan.root || effect.protectedFolder !== plan.folder.protected || sha256Json(effect.operations) !== sha256Json(plan.operations))) throw new HttpError(409, 'Code patch target changed');
          if (!effect) {
            effect = {
              root: plan.root,
              protectedFolder: plan.folder.protected,
              folderId: plan.folderId,
              operations: plan.operations,
              before: []
            };
            row.effects_json[proposalId] = effect;
          }
          await applyPreparedCodePatchEffect(effect,sha256Json(plan.payload),()=>saveEffects(pool,row),()=>assertLease());
        });
        if (!locked.acquired) throw new JobDeferredError('Code patch Folder is busy', 1000);
      }
      const receipts = new Map<string, CodePatchEffectReceipt>();
      for (const [proposalId, effect] of Object.entries(row.effects_json)) {
        if (!effect.receipt) throw new Error('Missing external effect receipt');
        receipts.set(proposalId, effect.receipt);
      }
      const repository = new EvolutionBundleRepository(pool);
      await withCodePatchEffectReceipts(receipts, () => repository.decideAtomic(identity, row.bundle_id, row.frozen_json, service, async client => {
        await assertLease(client, true);
        // Must still match at commit; the canonical appliers performed live authority.
        for (const m of row.frozen_json) {
          const p = (await client.query<{
            payload_json: Record<string, unknown>;
          }>('SELECT payload_json FROM proposals WHERE id=$1 AND space_id=$2', [m.proposalId, space])).rows[0];
          // Accepted appliers may add result fields; the pre-apply frozen check is
          // inside the canonical preparation immediately before each decision.
          if (!p) throw new HttpError(409, 'Bundle member disappeared');
        }
        await client.query("UPDATE evolution_bundle_decisions SET status='succeeded',result_json=$2::jsonb,error=NULL,updated_at=now() WHERE id=$1", [id, JSON.stringify({
          decision_id: id,
          bundle_id: row.bundle_id,
          member_ids: row.frozen_json.map(m => m.proposalId),
          status: 'succeeded'
        })]);
      }, row.frozen_json));
      return (await load(pool, id, space)).result_json;
    } catch (error) {
      if (error instanceof JobDeferredError || error instanceof JobEffectLeaseLost) throw error;
      const committed = await load(pool, id, space);
      if (committed.status === 'succeeded') return committed.result_json;
      await assertLease();
      row.error = error instanceof Error ? error.message : String(error);
      await pool.query("UPDATE evolution_bundle_decisions SET status='compensating',error=$2,updated_at=now() WHERE id=$1", [id, row.error]);
      await compensate(pool, row, assertLease);
      throw error;
    }
  });
  if (!gate.acquired) throw new JobDeferredError('Evolution decision worker is busy', 1000);
  return gate.value;
}
async function compensate(pool: Pool, row: BundleDecisionRow, assertLease?: () => Promise<void>) {
  try {
    for (const effect of Object.values(row.effects_json).reverse()) {
      if (effect.compensated || !effect.before.length) continue;
      const lock = await tryWithJobAdvisoryLock(pool, `code-patch-folder:${effect.folderId}`, async () => {
        await compensateCodePatchEffect(effect,()=>saveEffects(pool,row),assertLease);
      });
      if (!lock.acquired) throw new JobDeferredError('Code patch compensation is busy', 1000);
    }
    await pool.query("UPDATE evolution_bundle_decisions SET status='failed',updated_at=now() WHERE id=$1", [row.id]);
  } catch (error) {
    // A deferred cleanup is still owed: the decision stays `compensating` and its Job resumes it.
    if (error instanceof JobDeferredError || error instanceof JobEffectLeaseLost) throw error;
    await pool.query("UPDATE evolution_bundle_decisions SET status='compensation_failed',error=$2,updated_at=now() WHERE id=$1", [row.id, error instanceof Error ? error.message : String(error)]);
    throw error;
  }
}
export function registerBundleDecisionHandler(registry: JobHandlerRegistry, config: ServerConfig) {
  registry.register(EVOLUTION_BUNDLE_DECISION_JOB, job => {
    if (typeof job.payload.decision_id !== 'string') throw new Error('decision_id required');
    return executeBundleDecision(config, job.payload.decision_id, job.space_id, {
      jobId: job.job_id,
      workerId: job.worker_id,
      userId: job.user_id,
      attempts: job.attempts
    }).catch(error => {
      if (error instanceof JobDeferredError) throw error;
      throw new Error('bundle_decision_failed');
    });
  });
}

/** Recovery is one bounded cleanup handoff on the existing worker sweep.
 * Cancelled/exhausted/missing Jobs never leave an active effect intent orphaned.
 * A failed cleanup remains explicit for operator repair; no unbounded requeue. */
export async function recoverBundleDecisionJobs(config: ServerConfig) {
  if (!config.databaseUrl) return;
  const pool = getDbPool(config.databaseUrl);
  const candidates = (await pool.query<BundleDecisionRow>(`SELECT d.* FROM evolution_bundle_decisions d
 LEFT JOIN jobs j ON j.id=d.job_id WHERE d.status IN ('pending','applying','compensating')
 AND (j.id IS NULL OR j.status IN ('failed','cancelled','completed')) ORDER BY d.id`)).rows;
  for (const candidate of candidates) {
    await tryWithDedicatedSessionAdvisoryLock(pool, `evolution-decision-worker:${candidate.id}`, () => withQueryableTransaction(pool, async db => {
      const row = (await db.query<BundleDecisionRow>(`SELECT d.* FROM evolution_bundle_decisions d LEFT JOIN jobs j ON j.id=d.job_id
     WHERE d.id=$1 AND d.status IN ('pending','applying','compensating') AND (j.id IS NULL OR j.status IN ('failed','cancelled','completed')) FOR UPDATE OF d SKIP LOCKED`, [candidate.id])).rows[0];
      if (!row) return;
      const needsCleanup = Object.values(row.effects_json).some(effect => effect.before.length && !effect.compensated);
      if (!needsCleanup) {
        await db.query("UPDATE evolution_bundle_decisions SET status='failed',error=COALESCE(error,'Decision Job stopped'),updated_at=now() WHERE id=$1", [row.id]);
        return;
      }
      if (row.result_json?.cleanup_requested === true) {
        await db.query("UPDATE evolution_bundle_decisions SET status='compensation_failed',error='Cleanup Job stopped; operator repair required',updated_at=now() WHERE id=$1", [row.id]);
        return;
      }
      const job = await new PgJobQueueRepository(db).enqueue({
        job_type: EVOLUTION_BUNDLE_DECISION_JOB,
        space_id: row.space_id,
        user_id: row.user_id,
        payload: {
          decision_id: row.id
        },
        max_attempts: 3
      });
      await db.query("UPDATE evolution_bundle_decisions SET status='compensating',job_id=$2,result_json='{\"cleanup_requested\":true}'::jsonb,updated_at=now() WHERE id=$1", [row.id, job.id]);
    }));
  }
}
