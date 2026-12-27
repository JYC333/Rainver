import {archiveRetiredWorkspaceThreads,retiredProfileThreadSql} from './workspaceProfileRetirement.js';
import {lockUnchangedIdleWorkspace,recordClosedCheckpointHistory} from './workspaceReconcileFence.js';
import {backfillWorkspaceLifecycle} from './workspaceLifecycle.js';
import {reconcileCheckpointObligations} from '../projectFolders/workspaceCheckpointRecovery.js';
import {sourceAbsentSql} from '../projectFolders/workspaceReleaseState.js';
import {probeWorkspaceProofs} from './workspaceProofWake.js';
import {closeEndedNativeWorkspaceRequests} from './workspaceNativeIntegration.js';
import {workspaceHostFailureIsTemporary,WORKSPACE_TEMPORARY_HOST_ERRORS} from '../projectFolders/workspacePolicy.js';
import {randomUUID} from 'node:crypto';
import type {Queryable} from '../routeUtils/common.js';
import {withQueryableTransaction} from '../routeUtils/common.js';
import {PgJobQueueRepository} from '../jobs/repository.js';
import {sharedHostConnectionRegistry,type HostConnectionRegistry} from './connectionRegistry.js';
import { enqueueWorkspaceCleanup, replaceableSourceCleanup, type WorkspaceCleanupResource } from "./workspaceCleanup.js";
import { refreshCleanupSummary } from "./workspaceCleanupSummary.js";
import {workspaceLocationFrame} from './workspaceLocation.js';
import {workspaceReference,type ExecutionWorkspaceRow} from '../projectFolders/executionWorkspaces.js';
import {canWriteProject} from '../projects/access.js';
import {assessWorkspaceRetention,classifyLocationRefs,hostReleasesRefs,reclaimedRetentionSql,recordRetention,RECLAIM_PROTOCOL} from './workspaceRetention.js';
import {CONFIRMED_REF_FAILURES,requiredRefLevel,HISTORY_CHECKPOINT_PROTOCOL} from './workspaceRefRelease.js';
import {reconcilePublishedWorkspaceChild,reconcileWorkspaceAdoption} from './workspaceAdoption.js';
import {settlePublishedSquashPredecessors} from './workspaceSquashSettlement.js';

/** Bounded database reconciliation. It repairs intent delivery, never invents completion. */
export async function reconcileExecutionWorkspaces(db:Queryable,workspaceRoot:string,options:{hostId?:string;after?:string;hosts?:HostConnectionRegistry}={}){
 const hosts=options.hosts??sharedHostConnectionRegistry;
 const rows=(await db.query<ExecutionWorkspaceRow & {cleanup_json:Record<string,WorkspaceCleanupResource>;inventory_json:Record<string,unknown>;retention_json:Record<string,unknown>;responsible_user:string|null;host_owner:string|null;host_kind:string;idle:boolean;closed_owner:boolean;host_reclaim:number|null;materialization_epoch:number}>(`SELECT w.*,h.kind AS host_kind,h.owner_user_id AS host_owner,(h.capabilities_json->'execution_workspaces'->>'reclaim')::int AS host_reclaim,
  (SELECT COALESCE(r.instructed_by_user_id,r.owner_user_id) FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id WHERE b.workspace_id=w.id ORDER BY b.created_at DESC LIMIT 1) AS responsible_user,
  COALESCE(GREATEST((SELECT MAX(COALESCE(r.ended_at,r.created_at)) FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id WHERE b.workspace_id=w.id),(w.retention_json->>'content_changed_at')::timestamptz),w.created_at)<now()-interval '24 hours' AS idle,
  CASE WHEN w.owner_kind='delegation' THEN EXISTS(SELECT 1 FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id WHERE b.workspace_id=w.id) AND NOT EXISTS(SELECT 1 FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id WHERE b.workspace_id=w.id AND (b.checkpoint_state<>'saved' OR r.status NOT IN ('succeeded','failed','degraded','cancelled','orphaned')))
   ELSE EXISTS(SELECT 1 FROM sessions s WHERE s.id=w.session_id AND s.status IN ('closed','archived')) END AS closed_owner
  FROM execution_workspaces w JOIN hosts h ON h.id=w.execution_host_id
  WHERE ($1::varchar IS NULL OR w.execution_host_id=$1) AND ($2::varchar IS NULL OR w.id>$2)
   AND (w.state<>'retired' OR ((w.retention_json ? 'discard_intent' OR w.retention_json->>'reason'='discarded')
    AND EXISTS(SELECT 1 FROM host_threads t WHERE ${retiredProfileThreadSql})) OR (w.head_commit IS NULL AND w.cleanup_state='blocked')
    OR (w.cleanup_state='blocked' AND w.retention_json->>'state'='reclaimed' AND w.inventory_json->>'reconciliation_error'='workspace_reconciliation_failed')
    OR w.retention_json->>'proof_refused_reason'='unmerged_source' OR (COALESCE(w.retention_json->>'state','')<>'reclaimed' AND COALESCE((w.retention_json->>'assessed_at')::timestamptz,'-infinity')<now()-interval '1 hour') OR EXISTS(SELECT 1 FROM jsonb_each(w.cleanup_json) resource
    WHERE resource.value->>'state' IN ('pending','running','retry_wait')
     OR (resource.value->>'state'='blocked' AND resource.value->>'error' LIKE 'checkpoint_not_in_%')
     OR (resource.value->>'state'='blocked' AND resource.value->>'error' LIKE 'workspace_ignored_quota%' AND (resource.value->>'next_retry_at')::timestamptz<=now())
     OR (resource.value->>'state'='blocked' AND regexp_replace(COALESCE(resource.value->>'error',''),'^Error: ','')=ANY($3::text[]))
     -- Ref work blocked against an older Host protocol, now that the Host reports a newer one
     -- (whether it is the level that work needs is decided per resource below).
     OR (resource.value->>'state'='blocked' AND resource.value->>'kind' IN ('ref_pages','local_preimages','run_history')
      AND COALESCE((resource.value->>'blocked_host_level')::int,0)<GREATEST($4,COALESCE((h.capabilities_json->'execution_workspaces'->>'reclaim')::int,0))
      AND COALESCE((h.capabilities_json->'execution_workspaces'->>'reclaim')::int,0)>=$4))) ORDER BY w.id LIMIT 50`,[options.hostId??null,options.after??null,WORKSPACE_TEMPORARY_HOST_ERRORS,RECLAIM_PROTOCOL])).rows;
 let recovered=0;
 let proofProbeError:Error|null=null;
 try{await probeWorkspaceProofs(db,hosts,workspaceRoot,options.hostId);}
 catch(error){proofProbeError=error instanceof Error?error:new Error(String(error));}
 const failures:Array<{workspace_id:string;error:string}>=[];
 for(const w of rows){
  try{
  const user=w.responsible_user;
  if(!user||w.host_kind==='remote'&&w.host_owner!==user||!await canWriteProject(db,w.space_id,w.project_id,user))continue;
  await withQueryableTransaction(db,async tx=>{
   await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`workspace-reconcile:${w.id}`]);
   const idle=await lockUnchangedIdleWorkspace(tx,w);
   // Older releases could keep a refusal forever after the parent branch
   // disappeared. Remove only the obsolete proof wait, even when offline.
   if(idle&&w.retention_json.state==='reclaimed'&&w.retention_json.proof_refused_reason==='unmerged_source')
    await tx.query(`UPDATE execution_workspaces SET retention_json=${reclaimedRetentionSql}
     WHERE id=$1 AND retention_json->>'state'='reclaimed' AND retention_json->>'proof_refused_reason'='unmerged_source'`,[w.id]);
   if(idle&&w.state==='retired'&&(w.retention_json.discard_intent||w.retention_json.reason==='discarded'))
    recovered+=await archiveRetiredWorkspaceThreads(tx,w);
   await backfillWorkspaceLifecycle(tx,w.id);
   if(w.state!=='blocked')recovered+=(await reconcileCheckpointObligations(tx,w,user)).scheduled;
   if(w.state!=='retired'){
   await closeEndedNativeWorkspaceRequests(tx,w.id);
   const candidates=(await tx.query<{type:string;key:string;payload:Record<string,unknown>}>(`SELECT 'execution_workspace_complete' AS type,c.id AS key,jsonb_build_object('change_set_id',c.id) AS payload FROM workspace_change_sets c WHERE c.workspace_id=$1 AND c.state='ready'
    UNION ALL SELECT 'task_merge',m.id,jsonb_build_object('merge_id',m.id,'workspace_id',m.workspace_id) FROM task_merges m
     WHERE m.workspace_id=$1 AND m.status IN ('queued','rebasing','resolving','verifying','waiting_local_changes')
      AND (COALESCE(m.detail_json->>'native_integration','false')<>'true'
       OR (m.status IN ('resolving','verifying') AND m.detail_json->>'background_merge_run_id'=m.detail_json->>'reply_owner_run_id'))
    UNION ALL SELECT 'execution_workspace_native_integrate',c.id,jsonb_build_object('change_set_id',c.id,'request_id',c.verification_json->'native_request'->>'id') FROM workspace_change_sets c WHERE c.workspace_id=$1 AND c.state IN ('open','integrating') AND c.verification_json->'native_progress'->>'status'='pending'`,[w.id])).rows;
   for(const candidate of candidates){
    const active=(await tx.query(`SELECT 1 FROM jobs WHERE job_type=$1 AND status IN ('pending','claimed','running') AND payload_json @> $2::jsonb LIMIT 1`,[candidate.type,JSON.stringify(candidate.payload)])).rowCount;
    if(!active){await new PgJobQueueRepository(tx).enqueue({job_type:candidate.type,space_id:w.space_id,user_id:user,payload:candidate.payload});recovered++;}
   }
   }
   for(const [key,r] of Object.entries(w.cleanup_json??{})){
    // Restores act on the resource as it is now, never on this scan's copy: a
    // Job of the same operation may have advanced it (confirmed, re-claimed,
    // moved to a re-pin) since. Re-read under the row lock, re-check the pause
    // conditions and the Host's current level, and restore from that value.
    const quota=r.state==='blocked'&&r.error?.startsWith('workspace_ignored_quota')&&Boolean(r.next_retry_at)&&Date.parse(r.next_retry_at!)<=Date.now();
    const preservationUpgrade=r.state==='blocked'&&r.error==='workspace_preservation_host_upgrade_required';
    const lifecycleUpgrade=r.state==='blocked'&&r.error==='workspace_lifecycle_host_upgrade_required';
    const historyProof=r.kind==='ref_pages'&&['retry_wait','blocked'].includes(r.state)&&r.error?.startsWith('checkpoint_not_in_')&&(r.history_proof_level??0)<HISTORY_CHECKPOINT_PROTOCOL;
    const resumable=historyProof||lifecycleUpgrade||preservationUpgrade||quota||r.state==='blocked'&&r.kind==='ref_pages'&&r.error?.startsWith('checkpoint_not_in_')||oldProtocolRefWork(r)||r.state==='blocked'&&r.workspace.id===w.id&&r.workspace.generation===w.generation&&workspaceHostFailureIsTemporary(r.error?.replace(/^Error: /,''));
    if(resumable){
     const current=(await tx.query<{resource:WorkspaceCleanupResource|null;level:number|null;preserve:number|null;lifecycle:number|null}>(`SELECT w.cleanup_json->$2 AS resource,(h.capabilities_json->'execution_workspaces'->>'reclaim')::int AS level,(h.capabilities_json->'execution_workspaces'->>'preserve_source')::int AS preserve,(h.capabilities_json->'execution_workspaces'->>'lifecycle')::int AS lifecycle
      FROM execution_workspaces w JOIN hosts h ON h.id=w.execution_host_id WHERE w.id=$1 FOR UPDATE OF w`,[w.id,key])).rows[0];
     const latest=current?.resource;
     if(!latest||latest.operation_id!==r.operation_id)continue;
     // Ref work paused for (or exhausted against) a Host below the level its
     // next step needs resumes once the Host reports it. An unfenced deletion
     // is then settled first (never re-sent); a fenced one is re-sent unchanged.
     const upgraded=oldProtocolRefWork(latest)&&(current!.level??0)>=requiredRefLevel(latest);
     // Manifests exhausted by the old transport-failure accounting. Keep
     // capture/profile evidence; sent requests retain their journal identity.
     const transient=latest.state==='blocked'&&latest.workspace.id===w.id&&latest.workspace.generation===w.generation&&workspaceHostFailureIsTemporary(latest.error?.replace(/^Error: /,''));
     const pinProof=latest.state==='blocked'&&latest.kind==='ref_pages'&&latest.error?.startsWith('checkpoint_not_in_')&&(current!.level??0)>=RECLAIM_PROTOCOL;
     const historyReady=latest.kind==='ref_pages'&&['retry_wait','blocked'].includes(latest.state)&&latest.error?.startsWith('checkpoint_not_in_')&&(latest.history_proof_level??0)<HISTORY_CHECKPOINT_PROTOCOL&&(current!.level??0)>=HISTORY_CHECKPOINT_PROTOCOL;
     const quotaReady=quota&&latest.state==='blocked'&&latest.error?.startsWith('workspace_ignored_quota')&&Boolean(latest.next_retry_at)&&Date.parse(latest.next_retry_at!)<=Date.now();
     if(historyReady||upgraded||transient||pinProof||quotaReady||preservationUpgrade&&current?.preserve===1||lifecycleUpgrade&&current?.lifecycle===1){
      const {blocked_host_level:_b,required_host_level:_r,...rest}=latest;
      const restored={...rest,...(historyReady&&!latest.inflight?{history_proof_level:HISTORY_CHECKPOINT_PROTOCOL}:{}),state:'pending' as const,attempts:0,error:null,next_retry_at:null,operation_id:latest.cleanup_sent||!latest.kind&&latest.release_epoch!==undefined?latest.operation_id:randomUUID()};
      await tx.query("UPDATE execution_workspaces SET cleanup_json=jsonb_set(cleanup_json,ARRAY[$2],$3::jsonb,true) WHERE id=$1",[w.id,key,JSON.stringify(restored)]);
      await refreshCleanupSummary(tx,w.id);
      await new PgJobQueueRepository(tx).enqueue({job_type:'execution_workspace_cleanup',space_id:w.space_id,user_id:user,payload:{workspace_id:w.id,resource_key:key,operation_id:restored.operation_id}});recovered++;
      continue;
     }
     if(r.state==='blocked')continue;
    }
    if(!['pending','running','retry_wait'].includes(r.state))continue;
    const payload={workspace_id:w.id,resource_key:key,operation_id:r.operation_id};
    if(!(await tx.query(`SELECT 1 FROM jobs WHERE job_type='execution_workspace_cleanup' AND status IN ('pending','claimed','running') AND payload_json @> $1::jsonb LIMIT 1`,[JSON.stringify(payload)])).rowCount){
     await new PgJobQueueRepository(tx).enqueue({job_type:'execution_workspace_cleanup',space_id:w.space_id,user_id:user,payload,scheduled_at:r.next_retry_at?new Date(r.next_retry_at):undefined});recovered++;
    }
   }
  });
  if(!hosts.isOnline(w.execution_host_id))continue;
  try{recovered+=await settlePublishedSquashPredecessors(db,w,user,hosts,workspaceRoot);}catch{/* retried next pass */}
  const proofWaiting=(w.retention_json.state!=='reclaimed'&&w.retention_json.proof_refused_reason==='unmerged_source')||Object.values(w.cleanup_json??{}).some(r=>r.state==='retry_wait'&&r.error?.startsWith('checkpoint_not_in_'));
  if(await reconcilePublishedWorkspaceChild(db,w,user,hosts,workspaceRoot))recovered++;
  // Settled work already in the target (external merge/squash/rewrite) or with
  // nothing saved closes on exact evidence only. A failed or deferred Git read
  // is retried next pass; it never blocks this owner's cleanup.
  try{if(await reconcileWorkspaceAdoption(db,w,user,hosts,workspaceRoot))recovered++;}catch{/* retried next pass */}
  // A retired owner whose branch is kept still learns whether the branch was
  // removed outside Rainver (read-only inventory; no executable state is touched).
  if(w.state==='retired'&&!proofWaiting){
   const seen=await hosts.requestTaskBranch(w.execution_host_id,'execution_workspace_command',{workspace:await workspaceLocationFrame(db,w,workspaceReference(w),workspaceRoot),action:'inspect',operation_id:randomUUID(),retain_branch:true}).catch(()=>null);
   const observed=seen?.ok?seen.inventory:undefined;
   if(observed)await withQueryableTransaction(db,async tx=>{
    if(await recordClosedCheckpointHistory(tx,w,observed))return;
    if(await lockUnchangedIdleWorkspace(tx,w)){
     // A generic failure after reclaim needs a fresh absence report before
     // its alert can clear. Real resource failures still own their state.
     const saved=await tx.query(`UPDATE execution_workspaces SET inventory_json=$2::jsonb WHERE id=$1 AND (
      retention_json->>'state' IS DISTINCT FROM 'reclaimed' OR inventory_json->>'reconciliation_error' IS DISTINCT FROM 'workspace_reconciliation_failed'
      OR (${sourceAbsentSql('($2::jsonb)')} AND $2::jsonb->>'quarantined_whole'='0'
       AND ($2::jsonb->>'materialization_epoch' IS NULL OR $2::jsonb->>'materialization_epoch'=materialization_epoch::text)))`,[w.id,JSON.stringify(observed)]);
     if(saved.rowCount)await refreshCleanupSummary(tx,w.id);
    }
   });
  }
  // Retention: a proven-closed source (retired or not) is offered for release
  // after its grace. The cleanup Job re-assesses, observes the tip and lets the
  // Host prove it; offline Hosts simply wait for reconnect.
  // A missing reading of a ready workspace waits for this pass's own inspection.
  const missing=await offerRetention(db,w,user,w.state!=='retired');
  // A retired owner can deliver its already-recorded cleanup only. It never
  // refreshes executable state, creates checkpoints, or reopens a vendor session.
  if(w.state==='retired')continue;
  const active=(await db.query(`SELECT 1 FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id WHERE b.workspace_id=$1 AND (b.checkpoint_state<>'saved' OR r.status IN ('queued','running','cancelling','waiting_for_dependency','waiting_for_review')) LIMIT 1`,[w.id])).rowCount;
  if(active){if(missing)await offerRetention(db,w,user);continue;}
  const inspection=await hosts.requestTaskBranch(w.execution_host_id,'execution_workspace_command',{workspace:await workspaceLocationFrame(db,w,workspaceReference(w),workspaceRoot),action:'inspect',operation_id:randomUUID(),retain_branch:true});
  if(!inspection.ok||!inspection.inventory)continue;
  const inventory=inspection.inventory;
  await withQueryableTransaction(db,async tx=>{
   if(!await lockUnchangedIdleWorkspace(tx,w))return;
   await tx.query('UPDATE execution_workspaces SET inventory_json=$2::jsonb WHERE id=$1',[w.id,JSON.stringify(inventory)]);
   // Recompute from this inspection as well as recorded jobs: a resolved
   // quarantine must not leave a stale blocked summary behind.
   await refreshCleanupSummary(tx,w.id);
   if(w.inventory_json?.reconciliation_error){
    if(inventory.worktree||inventory.registration||inventory.run_record||inventory.merge_record){
     await tx.query("UPDATE execution_workspaces SET cleanup_state='pending' WHERE id=$1 AND cleanup_state='cleaned'",[w.id]);
    }
   }

   const owed=(await tx.query("SELECT 1 FROM workspace_change_sets WHERE workspace_id=$1 AND state IN ('open','ready','integrating','blocked') LIMIT 1",[w.id])).rowCount;
   if((w.idle||w.closed_owner&&!owed)&&inspection.commit&&(inventory.worktree||inventory.registration)&&!inventory.run_record&&!inventory.active){
    const current=(await tx.query<{cleanup_json:Record<string,WorkspaceCleanupResource>}>('SELECT cleanup_json FROM execution_workspaces WHERE id=$1',[w.id])).rows[0]?.cleanup_json?.[`source-g${w.generation}`];
    // Never replace a running request or an issued release (its epoch fences the Host), only an idle or finished one.
    if(replaceableSourceCleanup(current)&&(!current||current.state==='cleaned'||current.expected_commit!==inspection.commit))await enqueueWorkspaceCleanup(tx,w,{id:w.id,generation:w.generation},inspection.commit,true,user);
   }
   if(w.closed_owner&&!owed&&!inventory.active&&!inventory.worktree&&!inventory.registration&&!inventory.run_record&&inventory.quarantined_whole===0){
    // Task threads have no Agent profile. Retire their runtime binding too.
    await tx.query(`UPDATE host_threads SET status='closed',vendor_session_id=NULL,vendor_session_launch_id=NULL,updated_at=now()
     WHERE agent_id IS NULL AND execution_workspace_json->>'id'=$1 AND status<>'closed'`,[w.id]);
    // The branch is intentionally retained. Retiring the logical owner closes caches.
    await tx.query("UPDATE execution_workspaces SET state='retired',updated_at=now() WHERE id=$1",[w.id]);
    await archiveRetiredWorkspaceThreads(tx,w);
   }
  });
  if(missing){
   const current=(await db.query<Pick<typeof w,'cleanup_json'|'retention_json'>>('SELECT cleanup_json,retention_json FROM execution_workspaces WHERE id=$1',[w.id])).rows[0];
   if(current)await offerRetention(db,{...w,...current},user);
  }
  await scanLocationRefs(db,w,hosts,workspaceRoot);
  }catch(error){
   const message=error instanceof Error?error.message:String(error);
   const reason=/^execution_workspace_[a-z_]+$/.test(message)?message:'workspace_reconciliation_failed';
   failures.push({workspace_id:w.id,error:reason});
   // A retired/archived Location or one broken Host must not strand the scan
   // cursor or independent owners. Keep a durable, path-free attention reason.
   try{
    await withQueryableTransaction(db,async tx=>{
     if(!await lockUnchangedIdleWorkspace(tx,w))return;
     await tx.query(`UPDATE execution_workspaces SET cleanup_state='blocked',
      inventory_json=inventory_json||jsonb_build_object('reconciliation_error',$2::text,'reconciliation_failed_at',now()) WHERE id=$1`,[w.id,reason]);
     if(reason==='execution_workspace_host_upgrade_required'){
      // Missing execution capability parks this background observation; it is
      // not a decision on every closed batch. Real cleanup/checkpoint blocks stay.
      await refreshCleanupSummary(tx,w.id);
      await tx.query("UPDATE execution_workspaces SET cleanup_state='retry_wait' WHERE id=$1 AND cleanup_state IN ('cleaned','pending')",[w.id]);
     }
    });
   }catch{
    failures[failures.length-1]!.error='workspace_reconciliation_persistence_failed';
   }
  }
 }
 return {recovered,next:rows.length===50?rows.at(-1)!.id:undefined,failures,proofProbeError};
}

const REFS_SCAN_INTERVAL="interval '6 hours'";
/** Pages (of 500 refs) read per reconciliation pass; a longer scan resumes from its cursor next pass. */
const REFS_SCAN_PAGES_PER_PASS=10;
/** Enqueue (at most one) source cleanup for a reclaimable or grace-period owner.
 * Returns whether the branch reads as missing; `awaitInspection` leaves that reading
 * unrecorded, because it rests on an earlier inventory the caller is about to renew. */
async function offerRetention(db:Queryable,w:ExecutionWorkspaceRow & {cleanup_json:Record<string,WorkspaceCleanupResource>;retention_json?:Record<string,unknown>;host_reclaim?:number|null},user:string,awaitInspection=false):Promise<boolean>{
 if(!hostReleasesRefs(w.host_reclaim))return false;
 const stored=w.retention_json??{};
 if(stored.state==='reclaimed'||stored.state==='reclaiming')return false;
 const assessment=await assessWorkspaceRetention(db,w.id);
 if(awaitInspection&&assessment.state==='missing')return true;
 // Persist only a changed (or hour-old) assessment: retained owners stay visible
 // without a write every scan, and retired ones are re-checked hourly.
 const stale=typeof stored.assessed_at!=='string'||Date.parse(stored.assessed_at)<Date.now()-3600_000;
 if(stale||stored.state!==assessment.state||stored.reason!==assessment.reason)await recordRetention(db,w.id,{state:assessment.state,reason:assessment.reason,reclaim_after:assessment.reclaim_after});
 if(assessment.state!=='reclaimable'&&assessment.state!=='grace')return assessment.state==='missing';
 const current=w.cleanup_json?.[`source-g${w.generation}`];
 if(!replaceableSourceCleanup(current))return false;
 // When the release is due: now, or at the end of its grace.
 const due=assessment.state==='grace'&&assessment.reclaim_after?Date.parse(assessment.reclaim_after):Date.now();
 // A Job parked on an older timer (the 24-hour idle rule of a then-retained
 // source, or an expired hold) is replaced, which fences it by operation id.
 // One already due within a minute of the release is left alone.
 if(current&&current.state!=='cleaned'){
  const parked=current.next_retry_at?Date.parse(current.next_retry_at):(await db.query<{at:Date}>(`SELECT MIN(scheduled_at) AS at FROM jobs WHERE job_type='execution_workspace_cleanup' AND status='pending' AND payload_json @> $1::jsonb`,[JSON.stringify({workspace_id:w.id,operation_id:current.operation_id})])).rows[0]?.at?.getTime()??Date.now();
  if(parked<=due+60_000)return false;
 }
 const tip=w.head_commit??w.base_commit;
 if(!tip)return false;
 await enqueueWorkspaceCleanup(db,w,{id:w.id,generation:w.generation},tip,true,user,undefined,undefined,assessment.state==='grace'?new Date(due):'now');
 return false;
}

/**
 * Bounded, rate-limited Location inventory of refs/rainver/: refs no known
 * workspace, integration or recorded commit can claim are reported, never
 * deleted. The handling entry is documented in the Hosts guide.
 */
async function scanLocationRefs(db:Queryable,w:ExecutionWorkspaceRow & {host_reclaim?:number|null},hosts:HostConnectionRegistry,workspaceRoot:string){
 if(!w.host_reclaim)return;
 const recent=(await db.query(`SELECT 1 FROM execution_workspaces WHERE workspace_location_id=$1 AND (retention_json->>'refs_scanned_at')::timestamptz>now()-${REFS_SCAN_INTERVAL} LIMIT 1`,[w.workspace_location_id])).rowCount;
 if(recent)return;
 // A scan in progress continues from its cursor on every pass; it is only
 // reported complete (refs_scanned_at, counts) after its last page.
 const progress=(await db.query<{after:string|null;count:number;sample:string[]}>(`SELECT retention_json->'refs_scan'->>'after' AS after,COALESCE((retention_json->'refs_scan'->>'count')::int,0) AS count,COALESCE(retention_json->'refs_scan'->'sample','[]'::jsonb) AS sample
  FROM execution_workspaces WHERE workspace_location_id=$1 AND retention_json ? 'refs_scan' ORDER BY id LIMIT 1`,[w.workspace_location_id])).rows[0];
 const frame=await workspaceLocationFrame(db,w,workspaceReference(w),workspaceRoot);
 let after=progress?.after??undefined,count=progress?.count??0,sample=[...(progress?.sample??[])];
 for(let page=0;page<REFS_SCAN_PAGES_PER_PASS;page++){
  const listed=await hosts.requestTaskBranch(w.execution_host_id,'execution_workspace_command',{workspace:frame,action:'list_refs',operation_id:randomUUID(),retain_branch:true,...(after?{list_after:after}:{})});
  if(!listed.ok||!listed.refs)return;
  const unclaimed=await classifyLocationRefs(db,w.execution_host_id,listed.refs);
  count+=unclaimed.length;sample=[...sample,...unclaimed.map(u=>u.ref)].slice(0,5);
  if(listed.refs_next){after=listed.refs_next;continue;}
  await db.query(`UPDATE execution_workspaces SET retention_json=(retention_json-'refs_scan')||jsonb_build_object('refs_scanned_at',now(),'unclaimed_refs',$2::int,'unclaimed_sample',$3::jsonb,'refs_scan_truncated',false) WHERE workspace_location_id=$1`,
   [w.workspace_location_id,count,JSON.stringify(sample)]);
  return;
 }
 await db.query(`UPDATE execution_workspaces SET retention_json=retention_json||jsonb_build_object('refs_scan',jsonb_build_object('after',$2::text,'count',$3::int,'sample',$4::jsonb)) WHERE workspace_location_id=$1`,
  [w.workspace_location_id,after,count,JSON.stringify(sample)]);
}

/** Delayed/paged ref work waiting for, or blocked by, a Host below the level its next step needs. */
function oldProtocolRefWork(r:WorkspaceCleanupResource){
 if(r.kind!=='ref_pages'&&r.kind!=='local_preimages'&&r.kind!=='run_history')return false;
 if(r.state==='retry_wait'&&r.error==='host_upgrade_required')return true;
 return r.state==='blocked'&&!CONFIRMED_REF_FAILURES.has(r.error??'')&&(r.blocked_host_level??0)<requiredRefLevel(r);
}
