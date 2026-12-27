import {conversationPolicy} from './conversationMerge.js';
import type {Queryable} from '../routeUtils/common.js';
import {withQueryableTransaction} from '../routeUtils/common.js';
import {JobDeferredError} from '../jobs/handlerRegistry.js';
import {PgJobQueueRepository} from '../jobs/repository.js';
import {wakeJobWorkers} from '../jobs/wakeSignal.js';
import type {WorkspaceIntegrationRow} from '../hosts/workspaceIntegrations.js';
import { enqueueWorkspaceCleanup, type WorkspaceCleanupResource } from "../hosts/workspaceCleanup.js";
import { refreshCleanupSummary } from "../hosts/workspaceCleanupSummary.js";
import type {WorkspaceVerificationCheck} from '../runs/verification/engine.js';
import type {ExecutionWorkspaceRow} from './executionWorkspaces.js';
import {RECEIPT,RECEIPT_MAX_AGE_MS,type VerificationReceipt} from './workspaceAutomaticMerge.js';

/**
 * Checks run between a conversation's save and the person's click on Merge
 * (hosts.md, "Checks before the click"). The Job builds the same integration
 * candidate a click would, runs the declared commands in it and keeps what the
 * engine saw pass. It never publishes, changes the batch's state or revision,
 * or starts an Agent. The click takes the candidate over together with its
 * receipt; the merge then checks everything it always checks.
 */
export const PREVERIFICATION_JOB='execution_workspace_preverify';
const RECORD='preverification',ADOPTED='preverified_attempt',NOT_APPLICABLE='earlier_result_unusable';

export interface Preverification {
 attempt_id:string;user_id:string;source_commit:string;base_commit:string;target_ref:string;generation:number;materialization_epoch:number;started_at:string;
 /**
  * `settled`: every command that ran there passed, so a merge may continue in it. `running` outside the Job's lock
  * means it died; `failed`: a check, the seal or the Host did not succeed; `unclear`: a command may still be running.
  */
 state:'running'|'settled'|'failed'|'unclear';
 receipt?:VerificationReceipt;
}
export const preverificationLock=(changeId:string)=>`workspace-preverification:${changeId}`;

/** A Run saved new content into an open batch. Runs in the checkpoint's transaction; the Job decides everything else. */
export async function enqueuePreverification(tx:Queryable,changeId:string,runId:string){
 const c=(await tx.query<{space_id:string;user_id:string;workspace_location_id:string;target_ref:string}>(`SELECT c.space_id,w.workspace_location_id,w.target_ref,r.instructed_by_user_id AS user_id FROM workspace_change_sets c
  JOIN execution_workspaces w ON w.id=c.workspace_id JOIN hosts h ON h.id=w.execution_host_id JOIN runs r ON r.id=$2 AND r.space_id=c.space_id
  WHERE c.id=$1 AND c.state='open' AND c.base_commit IS NOT NULL AND c.source_commit<>c.base_commit AND r.instructed_by_user_id IS NOT NULL
   AND w.owner_kind='conversation' AND w.parent_workspace_id IS NULL AND w.target_ref IS NOT NULL
   AND (h.capabilities_json->>'controlled_workspace_rebase')::boolean`,[changeId,runId])).rows[0];
 if(!c||await conversationPolicy(tx,c))return;
 // One waiting Job reads whatever is saved when it starts. A running one keeps its own version, so it does not count.
 const waiting=await tx.query("UPDATE jobs SET scheduled_at=now(),user_id=$3,updated_at=now() WHERE space_id=$1 AND job_type=$4 AND status='pending' AND payload_json->>'change_set_id'=$2",[c.space_id,changeId,c.user_id,PREVERIFICATION_JOB]);
 if(waiting.rowCount)wakeJobWorkers(PREVERIFICATION_JOB);
 else await new PgJobQueueRepository(tx).enqueue({job_type:PREVERIFICATION_JOB,space_id:c.space_id,user_id:c.user_id,payload:{change_set_id:changeId}});
}

export async function readPreverification(db:Queryable,changeId:string):Promise<Preverification|null>{
 return (await db.query<{record:Preverification|null}>(`SELECT verification_json->'${RECORD}' AS record FROM workspace_change_sets WHERE id=$1`,[changeId])).rows[0]?.record??null;
}
/** Bookkeeping of one attempt. The batch's revision and times stay as the person sees them. */
export async function writePreverification(db:Queryable,changeId:string,record:Preverification){
 await db.query(`UPDATE workspace_change_sets SET verification_json=jsonb_set(verification_json,'{${RECORD}}',$2::jsonb,true) WHERE id=$1`,[changeId,JSON.stringify(record)]);
}
export async function patchPreverification(db:Queryable,changeId:string,attemptId:string,patch:Partial<Preverification>){
 return Boolean((await db.query(`UPDATE workspace_change_sets SET verification_json=jsonb_set(verification_json,'{${RECORD}}',(verification_json->'${RECORD}')||$3::jsonb)
  WHERE id=$1 AND verification_json->'${RECORD}'->>'attempt_id'=$2`,[changeId,attemptId,JSON.stringify(patch)])).rowCount);
}
export const preverificationIsFresh=(record:Preverification)=>{const age=Date.now()-Date.parse(record.started_at);return age>=0&&age<RECEIPT_MAX_AGE_MS;};

type Owner=ExecutionWorkspaceRow&{materialization_epoch:number;cleanup_json:Record<string,WorkspaceCleanupResource>};
export const lockedPreverificationOwner=async(tx:Queryable,changeId:string)=>(await tx.query<Owner>(`SELECT w.* FROM execution_workspaces w
 WHERE w.id=(SELECT workspace_id FROM workspace_change_sets WHERE id=$1) FOR UPDATE`,[changeId])).rows[0];
/** Its cleanup still waits, so nothing has touched the candidate and nobody else has taken it. */
export const preverifiedCandidateHeld=(owner:Owner|undefined,attemptId:string)=>{
 const resource=owner?.cleanup_json[attemptId];
 return Boolean(resource?.preverification&&resource.state==='pending'&&!resource.cleanup_sent);
};

/** What removing a candidate must prove: the exact commit once its files are known to match it, else whatever is there is captured first. */
export type PreverifiedRemoval={candidate_commit:string}|{capture_as:NonNullable<WorkspaceCleanupResource['capture']>['author']};
/** Durable intent to remove a candidate, recorded before the Host builds it and brought forward once it is of no use. */
export async function schedulePreverifiedCleanup(tx:Queryable,owner:Owner,record:Preverification,removal:PreverifiedRemoval,at?:Date){
 await enqueueWorkspaceCleanup(tx,owner,{id:owner.id,generation:record.generation,integration_id:record.attempt_id,materialization_epoch:record.materialization_epoch},
  'candidate_commit' in removal?removal.candidate_commit:record.source_commit,false,record.user_id,undefined,
  'capture_as' in removal?{source_commit:record.source_commit,base_commit:record.base_commit,target_ref:record.target_ref,author:removal.capture_as}:undefined,at);
 await tx.query("UPDATE execution_workspaces SET cleanup_json=jsonb_set(cleanup_json,ARRAY[$2,'preverification'],'true'::jsonb,true) WHERE id=$1",[owner.id,record.attempt_id]);
}
/**
 * The batch is closed, or a newer save replaces what was checked. Without the
 * Job's lock a `running` attempt is left alone, because a command may be using
 * its worktree: the Job stops after that command and removes it, and the
 * cleanup recorded at its start covers a Job that died.
 */
export async function retirePreverification(db:Queryable,changeId:string,lockHeld=false){
 await withQueryableTransaction(db,async tx=>{
  const owner=await lockedPreverificationOwner(tx,changeId),record=await readPreverification(tx,changeId);
  if(!record||!owner||record.state==='running'&&!lockHeld||!preverifiedCandidateHeld(owner,record.attempt_id))return;
  const {capture,expected_commit}=owner.cleanup_json[record.attempt_id]!;
  await schedulePreverifiedCleanup(tx,owner,record,capture?{capture_as:capture.author}:{candidate_commit:expected_commit});
 });
}

/**
 * The click takes over the candidate of exactly the batch it authorizes. In
 * the click's transaction the pending cleanup is withdrawn under the workspace
 * lock, so either the merge owns the candidate or its removal already began
 * and the merge builds its own. Whether the results count is decided later.
 */
export async function adoptPreverification(db:Queryable,change:{id:string;generation:number;source_commit:string|null;base_commit:string|null},userId:string):Promise<string|null>{
 const owner=await lockedPreverificationOwner(db,change.id),record=await readPreverification(db,change.id);
 if(!owner||!record||!['running','settled'].includes(record.state)||!preverificationIsFresh(record)||record.user_id!==userId||record.generation!==change.generation
  ||record.source_commit!==change.source_commit||record.base_commit!==change.base_commit||record.target_ref!==owner.target_ref
  ||record.materialization_epoch!==owner.materialization_epoch||!preverifiedCandidateHeld(owner,record.attempt_id))return null;
 await db.query('UPDATE execution_workspaces SET cleanup_json=cleanup_json-$2::text WHERE id=$1',[owner.id,record.attempt_id]);
 await refreshCleanupSummary(db,owner.id);
 return record.attempt_id;
}
export const adoptedPreverification=(m:Pick<WorkspaceIntegrationRow,'attempt_id'|'detail_json'>)=>m.detail_json[ADOPTED]===m.attempt_id;

/**
 * Before the merge touches an adopted candidate: wait until the command that
 * was running at the click has answered, then take the recorded results. The
 * Job stops after that command. False unless every command that ran there
 * passed: a failed one may have left files that let it pass next time, and one
 * without an answer could still be writing, unless the Host can still answer.
 */
export async function settleAdoptedPreverification(client:Queryable,m:WorkspaceIntegrationRow):Promise<boolean>{
 const key=preverificationLock(m.change_set_id);
 if(!(await client.query<{ok:boolean}>('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS ok',[key])).rows[0]?.ok)throw new JobDeferredError('integration_preverification_finishing',1000);
 await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[key]);
 const record=await readPreverification(client,m.change_set_id);
 // The Job died during a command whose result the Host keeps: the merge asks for that result.
 const answerable=record?.state==='running'&&record.receipt?.started!==undefined&&record.receipt.answerable===true;
 if(record?.attempt_id!==m.attempt_id||record.state!=='settled'&&!answerable)return false;
 // Settled: a command recorded as started was stopped before it reached the Host.
 const {started:_,answerable:__,...settled}=record.receipt??{},receipt=answerable?record.receipt:settled;
 const detail=record.receipt?{[RECEIPT]:receipt}:{};
 Object.assign(m.detail_json,detail);
 await client.query('UPDATE task_merges SET detail_json=detail_json||$2::jsonb WHERE id=$1 AND attempt_id=$3',[m.id,JSON.stringify(detail),m.attempt_id]);
 return true;
}
/** What an automatic merge keeps when it leaves a candidate its current checks cannot run in. */
export function withoutVerifiedCandidate(detail:Record<string,unknown>,attemptId:string):Record<string,unknown>{
 const {[ADOPTED]:_,[RECEIPT]:__,publication:___,verification_waits:____,...rest}=detail;
 return {...rest,previous_attempt:attemptId,[NOT_APPLICABLE]:true};
}

/** Why a merge ran the commands it ran, for the person reading the result. */
export function verificationCoverage(checks:readonly WorkspaceVerificationCheck[],detail:Record<string,unknown>){
 const commands=checks.filter(check=>['command','test','lint','typecheck'].includes(check.verifier_type)),reused=commands.filter(check=>check.reused).length;
 // Declared commands name no inputs, so an unrelated change is not assumed to leave a result valid.
 const reason=reused===commands.length?'earlier_results_apply':reused?'remaining_commands_run'
  :detail[NOT_APPLICABLE]||detail[ADOPTED]?'earlier_results_do_not_apply':'no_earlier_results';
 return {commands:commands.length,reused,reason};
}
