import {enqueueRegression} from '../hosts/workspaceRegression.js';
import type {WorkspaceMergeCheck} from '@rainver/protocol';
import type {Queryable} from '../routeUtils/common.js';
import {PgJobQueueRepository} from '../jobs/repository.js';
import {wakeJobWorkers} from '../jobs/wakeSignal.js';

/**
 * Whether an open batch's saved commits still replay onto their target
 * (hosts.md, "Conflict check while developing"). Asked at every saved point,
 * when a turn starts and after a publication to the same target, so the
 * developing Agent learns of a conflict while it still works on the code. The
 * record is advice: it changes no state or revision, starts no Agent, and the
 * merge prepares and verifies again whatever it says.
 */
export const MERGE_CHECK_JOB='execution_workspace_merge_check';
const FILES=50,OTHER_BATCHES=20;

/** The stored record; `outdated` is never stored, it is read off newer facts. */
export type StoredMergeCheck=Omit<WorkspaceMergeCheck,'state'>&{state:Exclude<WorkspaceMergeCheck['state'],'outdated'>;base_commit:string};
type Subject=Pick<StoredMergeCheck,'source_commit'|'base_commit'|'target_ref'>;
const blank={target_commit:null,checked_at:null,conflicted_files:[],more_files:false,stopped_commit:null,reason:null};
export const mergeCheckRecord=(subject:Subject,result:Partial<StoredMergeCheck>&Pick<StoredMergeCheck,'state'>):StoredMergeCheck=>({...blank,...subject,...result});
export const boundedConflicts=(files:readonly string[])=>({conflicted_files:files.slice(0,FILES),more_files:files.length>FILES});

/** Root conversation batches with saved work that is not being merged. `c`, `w`, `h` in scope. */
export const mergeCheckApplicableSql=`c.state='open' AND c.base_commit IS NOT NULL AND c.source_commit IS NOT NULL AND c.source_commit<>c.base_commit AND c.generation=w.generation
 AND w.owner_kind='conversation' AND w.parent_workspace_id IS NULL AND w.target_ref IS NOT NULL AND w.state NOT IN ('blocked','retired') AND h.status<>'revoked'`;

/** Only while the batch and its basis are still the ones that were checked. */
export async function writeMergeCheck(db:Queryable,changeId:string,record:StoredMergeCheck){
 return Boolean((await db.query(`UPDATE workspace_change_sets c SET verification_json=jsonb_set(c.verification_json,'{${RECORD}}',$2::jsonb,true) FROM execution_workspaces w
  WHERE c.id=$1 AND w.id=c.workspace_id AND c.state='open' AND c.source_commit=$3 AND c.base_commit=$4 AND w.target_ref=$5`,
 [changeId,JSON.stringify(record),record.source_commit,record.base_commit,record.target_ref])).rowCount);
}

async function enqueue(tx:Queryable,spaceId:string,userId:string,changeId:string){
 // One waiting Job reads whatever is saved when it starts; a running one keeps the version it read.
 const waiting=await tx.query("UPDATE jobs SET scheduled_at=now(),user_id=$3,updated_at=now() WHERE space_id=$1 AND job_type=$4 AND status='pending' AND payload_json->>'change_set_id'=$2",[spaceId,changeId,userId,MERGE_CHECK_JOB]);
 if(waiting.rowCount)wakeJobWorkers(MERGE_CHECK_JOB);
 else await new PgJobQueueRepository(tx).enqueue({job_type:MERGE_CHECK_JOB,space_id:spaceId,user_id:userId,payload:{change_set_id:changeId}});
}

/** In the transaction that saved the work or started the turn, on behalf of that Run's person. */
export async function enqueueMergeCheck(tx:Queryable,changeId:string,runId:string){
 const c=(await tx.query<Subject&{space_id:string;user_id:string;capable:boolean|null}>(`SELECT c.space_id,c.source_commit,c.base_commit,w.target_ref,r.instructed_by_user_id AS user_id,(h.capabilities_json->>'workspace_merge_preview')::boolean AS capable
  FROM workspace_change_sets c JOIN execution_workspaces w ON w.id=c.workspace_id JOIN hosts h ON h.id=w.execution_host_id JOIN runs r ON r.id=$2 AND r.space_id=c.space_id
  WHERE c.id=$1 AND r.instructed_by_user_id IS NOT NULL AND ${mergeCheckApplicableSql}`,[changeId,runId])).rows[0];
 if(!c)return;
 const subject={source_commit:c.source_commit,base_commit:c.base_commit,target_ref:c.target_ref};
 if(!c.capable){await writeMergeCheck(tx,changeId,mergeCheckRecord(subject,{state:'unavailable',reason:'host_update_required'}));return;}
 await writeMergeCheck(tx,changeId,mergeCheckRecord(subject,{state:'checking'}));
 await enqueue(tx,c.space_id,c.user_id,changeId);
}

/**
 * A publication moved this target: the newest other open batches aimed at it
 * are checked again. Only Jobs are written here, never another batch's row
 * inside the publishing transaction; readers already see the older result as
 * `outdated` (`mergeCheckSql`). Further batches are checked at their next turn.
 */
export async function enqueueMergeChecksAfterPublication(tx:Queryable,integrationId:string){
 await enqueueRegression(tx,integrationId);
 const others=(await tx.query<{id:string;space_id:string;user_id:string}>(`SELECT c.id,c.space_id,r.instructed_by_user_id AS user_id FROM task_merges m
  JOIN execution_workspaces w ON w.space_id=m.space_id AND w.workspace_location_id=m.workspace_location_id AND w.target_ref=m.target_ref JOIN hosts h ON h.id=w.execution_host_id
  JOIN workspace_change_sets c ON c.workspace_id=w.id AND c.space_id=w.space_id JOIN runs r ON r.id=c.originating_run_id AND r.space_id=c.space_id
  WHERE m.id=$1 AND m.status='merged' AND c.id<>m.change_set_id AND r.instructed_by_user_id IS NOT NULL AND (h.capabilities_json->>'workspace_merge_preview')::boolean AND ${mergeCheckApplicableSql}
  ORDER BY c.updated_at DESC,c.id LIMIT ${OTHER_BATCHES}`,[integrationId])).rows;
 for(const c of others)await enqueue(tx,c.space_id,c.user_id,c.id);
}

import { MERGE_CHECK_RECORD as RECORD } from "../runs/workspaceMergeCheckRead.js";
export { mergeCheckSql, mergeCheckView, readMergeCheck } from "../runs/workspaceMergeCheckRead.js";
