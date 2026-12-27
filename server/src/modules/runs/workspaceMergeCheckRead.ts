import type { WorkspaceMergeCheck } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import type { StoredMergeCheck } from "../projectFolders/workspaceMergeCheck.js";

export const MERGE_CHECK_RECORD = "merge_check";
const RECORD = MERGE_CHECK_RECORD;

/** The current record with whether something newer replaced what it describes. `c`, `w` in scope. */
export const mergeCheckSql=`CASE WHEN c.state='open' AND c.verification_json ? '${RECORD}' THEN jsonb_build_object('record',c.verification_json->'${RECORD}','outdated',
  c.verification_json->'${RECORD}'->>'source_commit' IS DISTINCT FROM c.source_commit OR c.verification_json->'${RECORD}'->>'base_commit' IS DISTINCT FROM c.base_commit
  OR c.verification_json->'${RECORD}'->>'target_ref' IS DISTINCT FROM w.target_ref
  OR EXISTS(SELECT 1 FROM task_merges landed WHERE landed.workspace_location_id=w.workspace_location_id AND landed.status='merged' AND landed.space_id=c.space_id AND landed.target_ref=w.target_ref
   AND landed.merged_commit IS DISTINCT FROM c.verification_json->'${RECORD}'->>'target_commit' AND landed.completed_at>(c.verification_json->'${RECORD}'->>'checked_at')::timestamptz)) END`;
export function mergeCheckView(raw:unknown):WorkspaceMergeCheck|null{
 const {record,outdated}=(raw??{}) as {record?:StoredMergeCheck;outdated?:boolean};
 if(!record)return null;
 const {base_commit:_,...view}=record;
 return outdated?{...view,state:'outdated',conflicted_files:[],more_files:false,stopped_commit:null,reason:null}:view;
}
export async function readMergeCheck(db:Queryable,changeId:string){
 const row=(await db.query<{raw:unknown;base_commit:string}>(`SELECT ${mergeCheckSql} AS raw,c.base_commit FROM workspace_change_sets c JOIN execution_workspaces w ON w.id=c.workspace_id WHERE c.id=$1`,[changeId])).rows[0];
 const check=mergeCheckView(row?.raw);
 return check?{check,base_commit:row!.base_commit}:null;
}
