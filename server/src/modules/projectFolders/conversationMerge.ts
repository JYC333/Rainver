import {ConversationMergeConfigSchema,type ConversationMergeMode} from '@rainver/protocol';
import type {Queryable} from '../routeUtils/common.js';
import {PgVerificationRepository,type VerificationPlanReader} from '../runs/verification/repository.js';

type Target={space_id:string;workspace_location_id:string;target_ref:string|null};

/** Only an explicit human selection can declare Git checks for one merge.
 * Passive readers (including preverification) never create a declaration. */
export async function conversationPolicy(db:Queryable,target:Target,quickRequester?:string){
 // Resolve the saved policy and the version of an optional one-time choice in the same snapshot.
 const row=(await db.query<{config:unknown;user_id:string|null;version:string;folder_id:string}>(`
   SELECT f.id AS folder_id,policy->'config' AS config,policy->>'user_id' AS user_id,
    CASE WHEN policy IS NOT NULL THEN md5(policy::text)
     ELSE 'once:'||md5(jsonb_build_array(f.id,l.id,l.execution_host_id,$3::text,to_jsonb(c))::text) END AS version
   FROM workspace_locations l JOIN project_folders f ON f.id=l.project_folder_id AND f.space_id=l.space_id
   LEFT JOIN project_folder_execution_configs c ON c.project_folder_id=f.id AND c.space_id=f.space_id
   CROSS JOIN LATERAL (SELECT CASE WHEN c.conversation_merge_json->'config'->>'location_id'=l.id
    AND 'refs/heads/'||(c.conversation_merge_json->'config'->>'target_branch')=$3 THEN c.conversation_merge_json END AS policy) chosen
   WHERE l.space_id=$1 AND l.id=$2 AND (policy IS NOT NULL OR
    ($4::boolean AND l.status='active' AND f.status='active' AND f.kind='code'))`,
  [target.space_id,target.workspace_location_id,target.target_ref,Boolean(quickRequester)])).rows[0];
 if(!row)return null;
 if(row.user_id)return {...row,user_id:row.user_id,config:ConversationMergeConfigSchema.parse(row.config)};
 if(!quickRequester||!target.target_ref?.startsWith('refs/heads/'))return null;
 return {...row,user_id:quickRequester,config:{location_id:target.workspace_location_id,
  target_branch:target.target_ref.slice('refs/heads/'.length),default_mode:'quick' as const,
  affected_commands:[],full_commands:[],after_merge:false}};
}

export function modeCommands(policy:NonNullable<Awaited<ReturnType<typeof conversationPolicy>>>,mode:ConversationMergeMode){
 return mode==='quick'?[]:mode==='affected'?policy.config.affected_commands:policy.config.full_commands;
}

/** A different policy requires another click. Leave Task and legacy verification entirely alone. */
export async function conversationPlanReader(db:Queryable,m:Target&{requested_by_user_id:string;detail_json:Record<string,unknown>},folderId:string|null):Promise<VerificationPlanReader|null>{
 const reader=new PgVerificationRepository(db);
 const selected=m.detail_json.conversation_checks as {mode:ConversationMergeMode;version:string}|undefined;
 if(!selected)return reader;
 const policy=await conversationPolicy(db,m,selected.mode==='quick'?m.requested_by_user_id:undefined);
 if(!policy||policy.version!==selected.version||policy.folder_id!==folderId)return null;
 return {async getPlan(run){
  // Keep explicit Run checks, named recipes and forbidden paths. Only replace inherited defaults.
  const plan=await reader.getPlan(run,{include_folder_defaults:false});
  return {...plan,merge_commands:['git diff --check HEAD~1 HEAD --',...modeCommands(policy,selected.mode)]};
 }};
}

export const mergeTargetLock=(target:Target)=>`workspace-merge-target:${target.workspace_location_id}:${target.target_ref}`;
