import {preparedResolutionSql} from './workspaceIntegrationProgress.js';
import {conversationPlanReader} from './conversationMerge.js';
import {createHash} from 'node:crypto';
import type {Queryable} from '../routeUtils/common.js';
import type {HostConnectionRegistry} from '../hosts/connectionRegistry.js';
import type {WorkspaceIntegrationRow} from '../hosts/workspaceIntegrations.js';
import type {RunRecord} from '../runs/repository.js';
import {PgVerificationRepository} from '../runs/verification/repository.js';
import {declaresWorkspaceCommand,workspaceVerificationPlan,type WorkspaceVerificationReuse} from '../runs/verification/engine.js';
import {completedWorkspaceRun,type ExecutionWorkspaceRow} from './executionWorkspaces.js';
import {workspaceVerificationFolder} from './workspaceVerificationFolder.js';
import {hostLocationGit} from './workspaceCommitSubmission.js';
import {frozenPublicationDetail,type PublicationPlan} from './workspacePublicationPlan.js';
import {WORKSPACE_INTEGRATION_LIMITS as limits} from './workspacePolicy.js';

/**
 * A person's background merge that the integration Job carries out itself
 * (hosts.md, "Automatic background merge"): the Host replays the batch into an
 * isolated candidate, the Folder's declared commands verify it, and it is
 * published. No model Run exists until something needs one; then the original
 * conversation Agent takes the attempt over and this flag goes away.
 */
const FLAG='background_merge_auto';
export const RECEIPT='verification_receipt';
export const automaticMerge=(detail:Record<string,unknown>|null|undefined)=>detail?.[FLAG]===true;

/** An automatic attempt records its own chain at each prepare; an earlier one is never published by it. */
export function automaticMergeDetail(detail:Record<string,unknown>|null|undefined):Record<string,unknown>{
 const {publication:_,...frozen}=frozenPublicationDetail(detail);
 return {...frozen,[FLAG]:true,...(detail?.[RECEIPT]?{[RECEIPT]:detail[RECEIPT]}:{})};
}

/**
 * Set on an attempt an Agent received for a conflict: it resolves and prepares
 * the batch, then ends; the Job verifies and publishes what it prepared. An
 * attempt handed over for its checks lacks it, because only the Agent's own
 * workspace can hold what those checks need.
 */
export const SYSTEM_VERIFIES='system_verifies';
const HANDOFFS='background_merge_handoffs',COST_LEFT='background_merge_cost_left';
/** Set once an Agent that was to verify by itself ran out of time and the Job took its completed preparation over. */
export const TAKEN_OVER='background_merge_taken_over';
export const systemVerifies=(detail:Record<string,unknown>|null|undefined)=>detail?.[SYSTEM_VERIFIES]===true;
/** How often this click gave an Agent a conflict, whether its work was taken over and what its Runs may still cost; kept until the click settles. */
export const mergeAllowance=(detail:Record<string,unknown>)=>Object.fromEntries([HANDOFFS,COST_LEFT,TAKEN_OVER,...(detail[TAKEN_OVER]?['background_merge_retries']:[])].filter(key=>detail[key]!==undefined).map(key=>[key,detail[key]]));
export const mergeCostLeft=(detail:Record<string,unknown>)=>typeof detail[COST_LEFT]==='number'?detail[COST_LEFT]:undefined;
/** A conflict goes back to the Job after its resolution only so often; then the Agent finishes the merge itself. */
export function conflictHandoff(detail:Record<string,unknown>):Record<string,unknown>{
 const handoffs=Number(detail[HANDOFFS]??0);
 return handoffs<limits.conflictHandoffs?{[SYSTEM_VERIFIES]:true,[HANDOFFS]:handoffs+1}:{};
}

/**
 * Whether the batch is exactly what the Agent's last completed preparation
 * replayed onto the target: the whole chain is recorded, batch and integration
 * name it, and the Run's workspace was saved at its tip, so no conflict is
 * open and nothing was edited afterwards. It says what to verify, never that
 * anything was verified.
 */
export async function preparedResolution(db:Queryable,m:WorkspaceIntegrationRow):Promise<boolean>{
 return Boolean((await db.query(`SELECT 1 FROM task_merges m JOIN workspace_change_sets c ON c.id=m.change_set_id AND c.space_id=m.space_id
  WHERE m.id=$1 AND m.attempt_id=$2 AND ${preparedResolutionSql}`,[m.id,m.attempt_id])).rowCount);
}

/** Stops an Agent cannot resolve either: the person, or a quieter target or configuration, has to act. */
const PERSON_STOPS=new Set(['workspace_egress_review_required','integration_waiting_local_changes','integration_target_keeps_moving','integration_verification_keeps_changing','integration_candidate_unidentified','integration_verification_interrupted']);
export const automaticMergeNeedsAgent=(error:unknown)=>!PERSON_STOPS.has(String(error));

/** Each repository supplies its own Folder recipe. A primary Folder's
 * contract-specific file checks must not run in an attachment repository. */
export async function workspaceVerificationRun(db:Queryable,w:ExecutionWorkspaceRow,origin:RunRecord):Promise<RunRecord|null>{
 const folder=await workspaceVerificationFolder(db,w,origin);
 if(!folder)return null;
 return folder.project_folder_id===origin.project_folder_id?origin:{...origin,project_folder_id:folder.project_folder_id,
  contract_snapshot_json:{source:{kind:'direct',id:null},project_id:w.project_id,project_folder_id:folder.project_folder_id}};
}

/** Whether the checks that passed are still exactly what the Folder and contract declare. */
export async function verifiedPlanStands(db:Queryable,w:ExecutionWorkspaceRow,origin:RunRecord,plan:string|undefined,m:WorkspaceIntegrationRow):Promise<boolean>{
 const run=plan?await workspaceVerificationRun(db,w,origin):null;
 const reader=run&&await conversationPlanReader(db,m,run.project_folder_id);
 return Boolean(run&&reader&&await workspaceVerificationPlan(reader,run)===plan);
}

/** Whether the Folder and contract declare a command by which the Job can judge a merged tree. */
export async function declaresMergeCommand(db:Queryable,w:ExecutionWorkspaceRow,changeId:string,/** An Agent's Run, not the click, completes the batch at the moment. */ agentHolds=false):Promise<boolean>{
 const origin=await completedWorkspaceRun(db,changeId,w.space_id,agentHolds);
 const run=origin&&await workspaceVerificationRun(db,w,origin);
 return Boolean(run&&await declaresWorkspaceCommand(new PgVerificationRepository(db),run));
}

/** Whether the Job can finish this click alone. A batch an Agent already took
 * over stays with an Agent, whose worktree may hold an unfinished resolution,
 * unless that Agent completed the preparation the Job was to verify. */
export async function automaticMergeAdmitted(db:Queryable,w:ExecutionWorkspaceRow,changeId:string,plan:PublicationPlan|null,old:(WorkspaceIntegrationRow & {prepared:boolean})|undefined,configured=false):Promise<boolean>{
 if(plan?.strategy!=='rebase'||old&&!automaticMerge(old.detail_json)&&!((configured||systemVerifies(old.detail_json))&&old.prepared))return false;
 const capable=(await db.query<{ok:boolean|null}>("SELECT (capabilities_json->>'controlled_workspace_rebase')::boolean AS ok FROM hosts WHERE id=$1",[w.execution_host_id])).rows[0]?.ok;
 if(!capable)return false;
 return configured||await declaresMergeCommand(db,w,changeId);
}

export const RECEIPT_MAX_AGE_MS=30*60_000;
export interface VerificationReceipt {
 subject:string;attempt_id:string;passed:string[];at:string;
 /** What the attempt's candidate was built on; the Host rebuilds it clean for another target commit. */
 onto_commit?:string|null;
 /** Started after `passed` without a recorded pass: it may have written to the worktree. */
 started?:string;
 /** The Host runs `started` once under an identity: asking for it again tells how it ended. */
 answerable?:true;
}
function storedReceipt(detail:Record<string,unknown>):VerificationReceipt|null{
 const r=detail[RECEIPT] as Partial<VerificationReceipt>|undefined;
 return r&&typeof r.subject==='string'&&typeof r.attempt_id==='string'&&typeof r.at==='string'&&Array.isArray(r.passed)&&r.passed.every(p=>typeof p==='string')?r as VerificationReceipt:null;
}

/**
 * Whether these commands may run in the attempt's own candidate worktree. It
 * holds whatever its commands left behind, also in ignored files no seal sees,
 * and only the same commands in the same order would leave that again: every
 * command that ran there must have passed and be a leading part of the current
 * list. Commands appended since then may follow; a removed or replaced one
 * needs a clean candidate, and so does a result that no longer counts. A
 * command that started without a recorded pass is never repeated in place: it
 * failed or its end is unknown, and its own leftovers could let it pass. Only
 * when the Host keeps its result under an identity may it be asked for again,
 * as long as it is still the next command: that answer is not a second run.
 */
export function candidateFitsCommands(m:Pick<WorkspaceIntegrationRow,'attempt_id'|'onto_commit'|'detail_json'>,commands:readonly string[],reuse:WorkspaceVerificationReuse|undefined):boolean{
 const receipt=storedReceipt(m.detail_json);
 if(receipt?.attempt_id!==m.attempt_id||receipt.onto_commit!==undefined&&receipt.onto_commit!==m.onto_commit)return true;
 const prefix=Boolean(reuse?.same_worktree)&&receipt.passed.every((command,i)=>commands[i]===command);
 if(receipt.started)return prefix&&receipt.answerable===true&&Boolean(reuse?.command_id)&&commands[receipt.passed.length]===receipt.started;
 return !receipt.passed.length||prefix;
}

/** A command started here and nobody recorded how it ended. */
export const candidateWasInterrupted=(m:Pick<WorkspaceIntegrationRow,'attempt_id'|'detail_json'>)=>{const receipt=storedReceipt(m.detail_json);return receipt?.attempt_id===m.attempt_id&&receipt.started!==undefined;};

/** What a receipt's subject is read from. A preverification has these facts before any integration exists. */
export type VerifiedCandidate=Pick<WorkspaceIntegrationRow,'id'|'space_id'|'generation'|'attempt_id'|'source_commit'|'base_commit'|'target_ref'|'onto_commit'|'task_commit'|'requested_by_user_id'|'detail_json'>;

/**
 * Reuse of this integration's own engine results. Only commands the server ran
 * are ever recorded; an Agent's attestation is not. The subject names everything
 * the result depended on: requester, workspace generation, batch, target commit,
 * exact candidate tree, mounted attachments and the Host build. The commands
 * themselves are matched by the engine. Without a readable tree or Host there is
 * no subject and nothing could be recorded: undefined, and the caller must not
 * run any command in the candidate.
 */
export async function automaticVerificationReuse(db:Queryable,hosts:HostConnectionRegistry,m:VerifiedCandidate,w:ExecutionWorkspaceRow,originRunId:string,attached:unknown,workspaceRoot?:string,
 store=(receipt:VerificationReceipt)=>db.query('UPDATE task_merges SET detail_json=detail_json||$2::jsonb WHERE id=$1 AND attempt_id=$3',[m.id,JSON.stringify({[RECEIPT]:receipt}),m.attempt_id]) as Promise<unknown>):Promise<WorkspaceVerificationReuse|undefined>{
 const git=await hostLocationGit(db,w,originRunId,hosts,workspaceRoot,m.requested_by_user_id);
 const tree=(await git(['rev-parse',`${m.task_commit}^{tree}`]))?.trim();
 if(!tree||!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree))return undefined;
 const host=(await db.query<{environment:unknown;answerable:boolean|null}>(`SELECT (capabilities_json->>'verification_command_receipts')='1' AS answerable,jsonb_build_array(id,kind,environment_kind,platform,arch,daemon_version,capabilities_json->'versions') AS environment FROM hosts WHERE id=$1`,[w.execution_host_id])).rows[0];
 if(!host)return undefined;
 const subject=createHash('sha256').update(JSON.stringify(['workspace_verification_receipt.v1',m.requested_by_user_id,m.space_id,w.id,m.generation,m.source_commit,m.base_commit,m.target_ref,m.onto_commit,tree,attached,host.environment])).digest('hex');
 const prior=storedReceipt(m.detail_json),age=prior?Date.now()-Date.parse(prior.at):NaN;
 const usable=prior?.subject===subject&&age>=0&&age<RECEIPT_MAX_AGE_MS;
 // The age is the oldest result's: extending a receipt does not renew it, running the first command again does.
 let at=usable?prior.at:null;
 const save=async(receipt:Pick<VerificationReceipt,'passed'|'started'|'answerable'>)=>{
  const next:VerificationReceipt={subject,attempt_id:m.attempt_id,onto_commit:m.onto_commit,at:at!,...receipt};
  m.detail_json[RECEIPT]=next;
  await store(next);
 };
 return {
  passed:usable?prior.passed:[],same_worktree:usable&&prior.attempt_id===m.attempt_id,
  begin:async(passed,started)=>{at??=new Date().toISOString();await save({passed,started,...(host.answerable?{answerable:true}:{})});},
  record:async passed=>{
   if(passed.length===1||!at)at=new Date().toISOString();
   await save({passed});
  },
  ...(host.answerable?{command_id:(position:number,command:string)=>`verify:${createHash('sha256').update(JSON.stringify([m.attempt_id,subject,position,command])).digest('hex')}`}:{}),
 };
}
