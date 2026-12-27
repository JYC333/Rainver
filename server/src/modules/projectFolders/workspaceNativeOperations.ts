import {workspaceRecoveryDiagnostics} from './workspaceRecoveryDiagnostics.js';
import { workspaceActionApplicability, nativeAdmissionBlocker } from "./workspaceActionRules.js";
import { workspaceStateRefusal } from "./workspaceStateRefusal.js";
import {randomUUID} from 'node:crypto';
import {WorkspaceChangeCompleteInputSchema,WorkspaceChangeGetInputSchema,WorkspaceNativeProgressSchema,WorkspaceLifecycleSchema,type RegisteredSystemActionDefinition} from '@rainver/protocol';
import type {OperationActor} from '@rainver/protocol';
import type {Queryable} from '../routeUtils/common.js';
import {PgRunRepository} from '../runs/repository.js';
import type {ServerConfig} from '../../config.js';
import {dbPool} from '../routeUtils/common.js';
import {PgJobQueueRepository} from '../jobs/repository.js';
import type {OperationRegistration} from '../systemActions/operations/types.js';
import {OperationBusinessError} from '../systemActions/operations/errors.js';
import { authorizedWorkspaceChange } from "./workspaceChangeAuthority.js";
import {processNativeWorkspaceRequest} from '../hosts/workspaceNativeIntegration.js';
import {systemVerifies} from './workspaceAutomaticMerge.js';
import {readMergeCheck} from './workspaceMergeCheck.js';
import {admitPublicationPlan,isPlanSwitch,switchedPlanDetail} from './workspacePublicationPlan.js';
import {workspaceVerificationPauseSql} from './workspaceIntegrationProgress.js';

/** Reads exactly what `workspace.change.list` lists and `workspace.change.abandon` may close for
 * the caller (`retainedClosure`: its conversation tree, delegated at any depth), through the same
 * origin Run body, Host and Project gates; it never widens what the caller may write. */
export function workspaceChangeGetRegistration(definitions:ReadonlyMap<string,RegisteredSystemActionDefinition>):OperationRegistration{
 return {definition:definitions.get('workspace.change.get')!,readKind:'metadata',
  async resolve(db,raw,actor){const c=await authorizedWorkspaceChange(db,WorkspaceChangeGetInputSchema.parse(raw).change_set_id,actor,false,true,true,true);return {authority:`workspace:${c.workspace_id}`,targets:{workspace_id:c.workspace_id,change_set_id:c.id},resourceType:'project',resourceId:c.project_id};},
  async authorize(db,raw,actor){await authorizedWorkspaceChange(db,WorkspaceChangeGetInputSchema.parse(raw).change_set_id,actor,false,true,true,true);},
  async authorizeResult(db,raw,actor){await authorizedWorkspaceChange(db,(raw as {change_set_id:string}).change_set_id,actor,false,true,true,true);},
  async execute(db,raw,actor){
   const c=await authorizedWorkspaceChange(db,WorkspaceChangeGetInputSchema.parse(raw).change_set_id,actor,false,true,true,true);
   const row=(await db.query<{progress:unknown;integration_id:string|null;integration_revision:number|null;lifecycle:unknown;verification_pause:string|null}>(`SELECT c.verification_json->'native_progress' AS progress,m.id AS integration_id,m.revision AS integration_revision,m.detail_json->'lifecycle' AS lifecycle,${workspaceVerificationPauseSql} AS verification_pause FROM workspace_change_sets c LEFT JOIN task_merges m ON m.change_set_id=c.id AND m.space_id=c.space_id WHERE c.id=$1 AND c.space_id=$2`,[c.id,actor.space_id])).rows[0]!;
   const progress=WorkspaceNativeProgressSchema.safeParse(row.progress);
   const lifecycle=WorkspaceLifecycleSchema.safeParse(row.lifecycle);
   const origin=await new PgRunRepository(db).getVisibleRun(actor.space_id,actor.on_behalf_of_user_id!,c.originating_run_id);
   const target=(await db.query<{room_id:string|null;name:string;status:string|null;source_commit:string|null}>(`SELECT s.room_id,f.name,m.status,c.source_commit FROM workspace_change_sets c JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id JOIN workspace_locations wl ON wl.id=w.workspace_location_id AND wl.space_id=c.space_id JOIN project_folders f ON f.id=wl.project_folder_id AND f.space_id=c.space_id AND f.project_id=w.project_id LEFT JOIN sessions s ON s.id=$2 AND s.space_id=c.space_id LEFT JOIN task_merges m ON m.change_set_id=c.id AND m.space_id=c.space_id WHERE c.id=$1`,[c.id,origin?.session_id??null])).rows[0];
   return {diagnostics:await workspaceRecoveryDiagnostics(db,c.workspace_id,c.id),lifecycle:lifecycle.success?lifecycle.data:null,actions:await workspaceActionApplicability(db,c.id,actor),change_set_id:c.id,revision:c.revision,state:c.state,integration_id:row.integration_id,integration_revision:row.integration_revision,progress:progress.success?progress.data:null,
    ...(row.verification_pause?{verification_pause:row.verification_pause}:{}),
    // Delegated and cross-conversation cleanup access are inspection/closure
    // only: the retry hint follows the actual write authorizer.
    can_retry:['open','blocked'].includes(c.state)&&!['delegated','project_cleanup'].includes(c.access),integration_status:target?.status??null,conversation_id:origin?.session_id??null,room_id:target?.room_id??null,agent_id:origin?.agent_id??null,folder_name:target?.name??'',source_commit:target?.source_commit??null,merge_check:(await readMergeCheck(db,c.id))?.check??null};
  },
 };
}
/** Admission is one Operation Core transaction; required Host work is a durable Job.
 * afterCommit is only a rebuildable kick of that same intent, outside the transaction. */
export function nativeWorkspaceRegistration(definitions:ReadonlyMap<string,RegisteredSystemActionDefinition>,config:ServerConfig):Pick<OperationRegistration,'execute'|'afterCommit'>&{retry:OperationRegistration['execute']}{
 async function admit(db:Queryable,raw:unknown,actor:OperationActor,actionId:string){
   const input=WorkspaceChangeCompleteInputSchema.parse(raw),c=await authorizedWorkspaceChange(db,input.change_set_id,actor,true,true);
   if(!actor.run_id)throw new OperationBusinessError('operation_invalid_input',422,'workspaces');
   const action=input.action??'prepare';
   if(c.revision!==input.expected_revision)throw workspaceStateRefusal('revision_moved');
   const old=(await db.query<{progress:{status?:string}|null;request:{run_id?:string;saved_replay_id?:string}|null}>("SELECT verification_json->'native_progress' AS progress,verification_json->'native_request' AS request FROM workspace_change_sets WHERE id=$1",[c.id])).rows[0];
   const blocker=nativeAdmissionBlocker(c.state,['pending','waiting_for_target'].includes(old?.progress?.status??''));
   if(blocker)throw workspaceStateRefusal(blocker);
   if(action==='publish'&&!input.verification)throw new OperationBusinessError('operation_invalid_input',422,'workspaces');
   const previous=(await db.query<{detail_json:Record<string,unknown>;status:string}>('SELECT detail_json,status FROM task_merges WHERE change_set_id=$1 FOR UPDATE',[c.id])).rows[0];
   if(previous?.status==='queued'&&previous.detail_json.background_merge_run_id
    &&!previous.detail_json.native_publication_handoff&&previous.detail_json.background_merge_run_id!==actor.run_id)
    throw workspaceStateRefusal('integration_active');
   if(action==='publish'&&systemVerifies(previous?.detail_json)&&previous?.detail_json.background_merge_run_id===actor.run_id)throw workspaceStateRefusal('integration_system_verifies');
   if(input.commit&&previous)throw new OperationBusinessError('operation_conflict',409,'workspaces');
   const publication=await admitPublicationPlan(db,c,input.publication,previous,actor);
   // A refused chain switched to rebase or squash: the integration's frozen plan changes with it.
   const switched=isPlanSwitch(previous,publication);
   const privateCheckpoint=action==='checkpoint'&&!previous;
   const id=randomUUID(),progress={request_id:id,action,status:'pending',commit:null,onto_commit:null,conflicted_files:[],error:null};
   // An earlier build prepared some batches in a journal of their own; their
   // publication and lost-receipt inspection must keep using that journal.
   const savedReplay=action==='publish'&&old?.request?.run_id===actor.run_id?old.request.saved_replay_id:undefined;
   await db.query(`UPDATE workspace_change_sets SET state=$5::varchar,revision=revision+1,summary=$2,completion_basis=$3,verification_json=(verification_json-'slot_recovery')||$4::jsonb,updated_at=now() WHERE id=$1`,[c.id,input.summary,privateCheckpoint?null:actor.run_id,JSON.stringify({native_request:{id,action,saved_replay_id:savedReplay,action_id:actionId,run_id:actor.run_id,user_id:actor.on_behalf_of_user_id,verification:input.verification??null,submitted_commit:input.commit??null,...(publication?{publication}:{})},native_progress:progress}),privateCheckpoint?'open':'integrating']);
   if(previous)await db.query("UPDATE task_merges SET status='verifying',resolution_run_id=NULL,detail_json=(CASE WHEN $3::boolean THEN detail_json-'publication' ELSE detail_json END-CASE WHEN detail_json->>'background_merge_run_id'=$4 THEN '' ELSE 'merge_steps' END)||$2::jsonb WHERE change_set_id=$1",[c.id,JSON.stringify({native_integration:true,reply_owner_run_id:actor.run_id,...(switched?switchedPlanDetail(previous.detail_json,publication!,{user_id:actor.on_behalf_of_user_id!,run_id:actor.run_id}):{})}),switched,actor.run_id]);
   await new PgJobQueueRepository(db).enqueue({job_type:'execution_workspace_native_integrate',space_id:actor.space_id,user_id:actor.on_behalf_of_user_id,payload:{change_set_id:c.id,request_id:id}});
   return {change_set_id:c.id,revision:c.revision+1,state:privateCheckpoint?'open':'integrating',integration_id:null,progress};
  }
 return {
  execute:(db,raw,actor)=>admit(db,raw,actor,'workspace.change.complete'),
  retry:(db,raw,actor)=>admit(db,raw,actor,'workspace.integration.retry'),
  async afterCommit(output,actor){const receipt=output as {change_set_id:string;progress?:{request_id:string}};if(receipt.progress)await processNativeWorkspaceRequest(dbPool(config),config,receipt.change_set_id,actor.space_id,receipt.progress.request_id);},
 };
}
