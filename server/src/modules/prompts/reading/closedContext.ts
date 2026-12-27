import type {Pool,Queryable,SpaceUserIdentity} from '../../routeUtils/common.js';
import {WorkContextService} from '../../runtimeContext/workContextService.js';
export async function closeReadingContext(db:Queryable,identity:SpaceUserIdentity,runId:string,agentId:string,profileId:string,projectId:string|null=null){
 await new WorkContextService(db as Pool).create(identity,{work_context_scope_id:runId,scope_kind:'root_task',project_id:projectId,project_folder_id:null,agent_id:agentId,runtime_ref:{type:'runtime_profile',id:profileId},pinned_refs:[],excluded_refs:[],retrieval_preferences:{enabled:false},continuity_preferences:{},base_version:null,reason:'Reading investigation: only the frozen authorized request and explicitly fetched evidence'});
}
