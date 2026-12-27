import type {ConversationBackendIdentity} from '@rainver/protocol';
import {rebindConversationRuntime} from '../hosts/conversationAccountBinding.js';
import {markContextReset} from '../sessions/accountChoice.js';
import {saveConversationContinuity} from '../rooms/conversationContinuity.js';
import type {CliAccountChoiceSave,ConversationAccountModel,IdleSummarySave,RuntimeSessionConfigSelection} from '@rainver/protocol';
import {explicitFreeOffer,retainExplicitFreeModel,switchConversationModelSource} from '../sessions/conversationModelSource.js';
import {isPersonActingDirectly} from '../systemActions/operations/personAdmission.js';
import {noteGrantForTurn,changeNoteGrant, type NoteGrant} from './noteGrant.js';
import {assertDirectInstructionActor} from '../systemActions/operations/actor.js';
import { PgConversationExecutionContextRepository } from "../sessions/executionContextRepository.js";
import { PgRoomRepository } from "../rooms/repository.js";
import {AGENT_OPERATION_SCHEMAS,type AgentInitialRuntime,type AgentSystemResources,type OperationActor,type RegisteredSystemActionDefinition} from '@rainver/protocol';
import type {ServerConfig} from '../../config.js';
import {HttpError,type Queryable} from '../routeUtils/common.js';
import type {OperationRegistration} from '../systemActions/operations/types.js';
import {OperationBusinessError,hidden,markedRefusal} from '../systemActions/operations/errors.js';
import {lockProjectAudience,assertProjectWriterForMutation} from '../projects/access.js';
import {isSpaceOwnerOrAdmin} from '../access/roles.js';
import {PgRunRepository,RunCreateValidationError} from '../runs/repository.js';
import {RunBudgetExceededError,RunBudgetSourceReferenceError} from '../runs/budgetEnforcement.js';
import {assertPersonStartedRunRequest,PERSON_STARTED_TRIGGER_ORIGIN} from '../runs/runRepositoryHelpers.js';
import {PgSessionRepository} from '../sessions/repository.js';
import {directChatMayReadSensitive} from '../runs/sensitiveRuntimeProfile.js';
import {PgConversationBackendRepository,ConversationBackendError} from '../sessions/conversationBackendRepository.js';
import {PgConversationRuntimeSessionRepository} from '../sessions/conversationRuntimeSessionRepository.js';
import {ConversationSessionConfigError,reconcileSavedSessionConfig,savableConfigOptions,savedModelRuntime,validateSessionConfig} from '../sessions/sessionConfig.js';
import {saveConversationAutoContinue,saveConversationModelSwitch} from '../sessions/conversationQuotaPolicy.js';
import {PgHostThreadRepository} from '../hosts/threadRepository.js';
import {PgAgentChatRepository,PgAgentRepository} from './repository.js';
import {AgentMutationError} from './agentMutationError.js';
import type {RuntimeProfileWriteExpectation} from './runtimeProfileAdmission.js';
import {canChangeAgent,canConfigureAgentResources} from './agentAccess.js';
import {applyAgentIdentityPatch,configPatch,hasConfigPatch,optionalArrayBody,optionalRecordBody,parseExecutionConstraints,verbatimBodyText} from './agentRouteInputs.js';
import {instantiateAgentRole} from '../agentRoles/instantiate.js';
import {pluginOfAgentRole} from '../plugins/agentRoleAdmission.js';
import {lockOperationPluginScope} from '../plugins/operationEnablement.js';
import { lockProjectPlacement } from '../projects/operationPlacement.js';

type Id=keyof typeof AGENT_OPERATION_SCHEMAS;
type Input=Record<string,unknown>&{agent_id?:string;project_id?:string|null;profile_id?:string;version_id?:string;session_id?:string;role_id?:string};
const person=(a:OperationActor)=>({spaceId:a.space_id,userId:a.on_behalf_of_user_id!});
const CREATED=new Set<Id>(['agent.create','agent.role.instantiate','agent.runtime_profile.create','agent.run.create']);
/** Personal/Project placement is the access owner's, as for the retained REST adapters. */
const PLACEMENT=new Set<Id>(['agent.create','agent.role.instantiate','agent.run.create']);
const DEFINITION_FIELDS=['name','description','role_instruction','status'];

class ResetContextConflict extends OperationBusinessError {constructor(){super('operation_conflict',409,'agents');}}

/** Agent row first, then the caller's change authority under that lock. */
async function lockAgent(db:Queryable,a:OperationActor,agentId:string){
 const row=(await db.query<{id:string;agent_kind:string;project_id:string|null;status:string}>('SELECT id,agent_kind,project_id,status FROM agents WHERE space_id=$1 AND id=$2 FOR UPDATE',[a.space_id,agentId])).rows[0];
 if(!row)throw hidden();
 return row;
}
async function assertVisibleAgent(db:Queryable,a:OperationActor,agentId:string){
 if(!await new PgAgentRepository(db).getVisible(a.space_id,a.on_behalf_of_user_id!,agentId))throw hidden();
}

/** Human Agent definition, Runtime Profile and direct-conversation commands over the existing Agent writers. */
export function agentOperationRegistrations(definitions:ReadonlyMap<string,RegisteredSystemActionDefinition>,config:ServerConfig):OperationRegistration[]{
 return (Object.keys(AGENT_OPERATION_SCHEMAS) as Id[]).map(id=>({
  definition:definitions.get(id)!,
  successStatus:CREATED.has(id)?201:200,
  ...(PLACEMENT.has(id)?{userContentCreation:true as const}:{}),
  async resolve(_db,raw,a){const i=raw as Input;
   switch(id){
    case 'agent.create':case 'agent.role.instantiate':return {authority:`space:${a.space_id}`,targets:{project_id:i.project_id??null,role_id:i.role_id??null},resourceType:'agent',resourceId:null};
    case 'agent.runtime_default.set':return {authority:`space:${a.space_id}`,targets:{space_id:a.space_id},resourceType:'space',resourceId:a.space_id};
    case 'agent.assistant_settings.update':return {authority:`space:${a.space_id}`,targets:{project_id:i.project_id??null},resourceType:i.project_id?'project':'space',resourceId:i.project_id??a.space_id};
    default:return {authority:`agent:${i.agent_id}`,targets:{agent_id:i.agent_id,profile_id:i.profile_id??null,version_id:i.version_id??null,session_id:i.session_id??null,...(id==='agent.run.create'?{project_id:i.project_id??null}:{})},resourceType:'agent',resourceId:i.agent_id!};
   }
  },
  async authorize(db,raw,a){const i=raw as Input,p=person(a),repo=new PgAgentRepository(db);
   switch(id){
    case 'agent.create':await lockProjectPlacement(db,a,i.project_id,'agents');return;
    case 'agent.role.instantiate':{
     // A plugin's Role takes bind's order: the plugin scope (shared), then the Project, then its
     // binding (`findSpec`), and is re-read after them, so a disable or unbind either commits
     // first and the Role is gone, or waits until this Agent exists.
     const plugin=pluginOfAgentRole(typeof i.role_id==='string'?i.role_id:null);
     if(plugin&&i.project_id)await lockOperationPluginScope(db,plugin,a.space_id,p.userId,config);
     await lockProjectPlacement(db,a,i.project_id,'agents');return;
    }
    case 'agent.runtime_default.set':{
     const role=(await db.query<{role:string}>("SELECT role FROM space_memberships WHERE space_id=$1 AND user_id=$2 AND status='active' FOR SHARE",[a.space_id,p.userId])).rows[0]?.role;
     if(!isSpaceOwnerOrAdmin(role))throw hidden();return;
    }
    case 'agent.assistant_settings.update':{
     const target={spaceId:a.space_id,projectId:i.project_id??null};
     if(target.projectId)await db.query('SELECT id FROM projects WHERE id=$1 AND space_id=$2 FOR SHARE',[target.projectId,a.space_id]);
     await repo.assertAssistantSettingsReadable(p,target);
     if(!await repo.canConfigureAssistantSettings(p,target))throw hidden();return;
    }
    case 'agent.runtime_profile.create':case 'agent.runtime_profile.update':case 'agent.runtime_profile.ensure_host':
     await lockAgent(db,a,i.agent_id!);
     if(!await repo.canWriteRuntimeProfiles(a.space_id,p.userId,i.agent_id!,{allowDisabled:id==='agent.runtime_profile.update'}))throw hidden();
     return;
    case 'agent.update':
     await lockAgent(db,a,i.agent_id!);await assertVisibleAgent(db,a,i.agent_id!);
     if(i.note_grant && (!isPersonActingDirectly(a) || Object.keys(i).some(key=>!['agent_id','note_grant'].includes(key))))throw hidden();
     if((DEFINITION_FIELDS.some(k=>Object.hasOwn(i,k))||hasConfigPatch(i))&&!await canChangeAgent(db,p,i.agent_id!))throw hidden();return;
    case 'agent.config.update':
     await lockAgent(db,a,i.agent_id!);
     if(i.system_resources!==undefined){
      if(!await canConfigureAgentResources(db,p,i.agent_id!))throw hidden();
      if(!i.expected_current_version_id||Object.keys(i).some(k=>!['agent_id','expected_current_version_id','system_resources'].includes(k)))
       throw new AgentMutationError(422,'Resource edits require a current AgentVersion and only the resource field');
      return;
     }
     if(!await canChangeAgent(db,p,i.agent_id!))throw hidden();return;
    case 'agent.version.restore':
     await lockAgent(db,a,i.agent_id!);if(!await canChangeAgent(db,p,i.agent_id!))throw hidden();return;
    case 'agent.run.create':
     await lockProjectPlacement(db,a,i.project_id,'agents');await assertVisibleAgent(db,a,i.agent_id!);return;
    case 'agent.chat.reset_context':
     if(!await new PgAgentChatRepository(db).getAgentForChat(a.space_id,p.userId,i.agent_id!))throw hidden();
     if(i.session_id){
      // Serialize with this conversation's turns, then check it is still the person's own.
      await new PgConversationRuntimeSessionRepository(db).lockConversation(a.space_id,String(i.session_id));
      if(!await new PgSessionRepository(db).getSession(a.space_id,p.userId,String(i.session_id)))throw hidden();
     }
     return;
    case 'conversation.session_config.save':{
     await assertDirectInstructionActor(db,a);
     if(a.principal.kind==='agent'){
      if(i.allow_quota_auto_continue!==undefined)throw hidden();
      // Which account or Provider pays is the person's own confirmation.
      if(i.adopt_backend!==undefined||i.model_source!==undefined||i.account_choice!==undefined||i.account_model!==undefined||i.idle_summary!==undefined)throw hidden();
      const run=(await db.query<{session_id:string|null}>(`SELECT session_id FROM runs WHERE id=$1 AND space_id=$2`,[a.run_id,a.space_id])).rows[0];
      if(!run?.session_id || run.session_id!==i.session_id || a.effective_origin!=='manual')throw hidden();
     }
     const session=await new PgSessionRepository(db).getConversationForBackendSelection(a.space_id,p.userId,String(i.session_id));
     if(!session)throw hidden();
     if(session.room_id){
      if(!session.project_id)throw hidden();
      await lockProjectAudience(db,a.space_id,session.project_id);
      if(!await new PgRoomRepository(db).getVisibleRoom(a.space_id,p.userId,session.room_id,true))throw hidden();
      await assertProjectWriterForMutation(db,a.space_id,session.project_id,p.userId);
      if(!await new PgConversationExecutionContextRepository(db).canAgentParticipate({id:session.id,space_id:a.space_id,room_id:session.room_id,project_id:session.project_id,project_folder_id:session.project_folder_id??null},i.agent_id!,p.userId))throw hidden();
      if(!(await db.query("SELECT 1 FROM room_agent_members WHERE space_id=$1 AND room_id=$2 AND agent_id=$3 AND status='active' FOR SHARE",[a.space_id,session.room_id,i.agent_id])).rows[0])throw hidden();
     }else if(session.agent_id&&session.agent_id!==i.agent_id)throw hidden();
     await new PgConversationRuntimeSessionRepository(db).lockConversation(a.space_id,session.id);
     if(a.principal.kind==='agent'){
      const selection=raw as {runtime_profile_id:string;session_config:never[]};
      const backends=new PgConversationBackendRepository(db, config);
      const backend=await backends.resolveBinding({
       space_id:a.space_id,user_id:p.userId,session_id:session.id,agent_id:i.agent_id!,
       requested:{runtime_profile_id:selection.runtime_profile_id}
      });
      const existing=await backends.sessionConfig(a.space_id,session.id,i.agent_id!);
      validateSessionConfig(selection.session_config,savableConfigOptions(backend),{existing,nativeRuntimeKey:savedModelRuntime(backend)});
     }
     return;
    }
   }
  },
  async authorizeResult(db,raw,a){const out=raw as {space_id:string;agent_id?:string;id:string};
   if(out.space_id!==a.space_id)throw hidden();
   if(id==='agent.runtime_default.set'||id==='agent.assistant_settings.update')return;
   if(id==='agent.runtime_profile.create'||id==='agent.runtime_profile.update'||id==='agent.runtime_profile.ensure_host'){if(!await new PgAgentRepository(db).canReadRuntimeProfiles(a.space_id,a.on_behalf_of_user_id!,out.agent_id!))throw hidden();return;}
   if(id==='agent.run.create'){if(!await new PgRunRepository(db,config).getVisibleRun(a.space_id,a.on_behalf_of_user_id!,out.id))throw hidden();return;}
   if(id==='agent.chat.reset_context'||id==='conversation.session_config.save')return;
   if(id==='agent.config.update'){
    if(!await new PgAgentRepository(db).getDetailVisible(a.space_id,a.on_behalf_of_user_id!,out.agent_id!))throw hidden();
    return;
   }
   await assertVisibleAgent(db,a,out.agent_id!);
  },
  async execute(db,raw,a){const i={...raw as Input},p=person(a),repo=new PgAgentRepository(db),agentId=i.agent_id!;
   const receipt=(agent:{id:string})=>({id:agent.id,space_id:a.space_id,agent_id:agent.id});
   switch(id){
    case 'agent.create':{
     const constraints=parseExecutionConstraints(i.execution_constraints);
     return receipt(await repo.create({spaceId:a.space_id,projectId:i.project_id??null,userId:p.userId,
      name:requiredText(i.name,'name'),description:nullableText(i.description),visibility:i.project_id?'space_shared':'private',
      roleInstruction:nullableText(i.role_instruction),systemPrompt:verbatimBodyText(i,'system_prompt'),riskLevel:constraints.risk_level,maxRunTimeSeconds:constraints.max_run_time_seconds,
      contextPolicyJson:optionalRecordBody(i,'context_policy_json'),memoryPolicyJson:optionalRecordBody(i,'memory_policy_json'),capabilitiesJson:optionalArrayBody(i,'capabilities_json'),toolPermissionsJson:optionalRecordBody(i,'tool_permissions_json'),
      toolPolicyJson:optionalRecordBody(i,'tool_policy_json'),outputPolicyJson:optionalRecordBody(i,'output_policy_json'),scheduleConfigJson:optionalRecordBody(i,'schedule_config_json'),outputSchemaJson:optionalRecordBody(i,'output_schema_json'),
      runtime:(i.runtime as AgentInitialRuntime|undefined)??null,expectedDefaultRuntime:(i.expected_default_runtime as AgentInitialRuntime|undefined)??null}));
    }
    case 'agent.role.instantiate':return receipt(await instantiateAgentRole(db,config,{spaceId:a.space_id,userId:p.userId,projectId:i.project_id??null,visibility:i.project_id?'space_shared':'private'},String(i.role_id),i));
    case 'agent.update':{
     if(i.note_grant){
      await changeNoteGrant(db,a.space_id,p.userId,agentId,i.note_grant as NoteGrant);
      return receipt({id:agentId});
     }
     const {agent_id:_agent,...body}=i;
     // Parse the whole body before the first write: identity and config land in two statements.
     const parsedConfig=hasConfigPatch(body)?configPatch(body,p.userId):null;
     await applyAgentIdentityPatch(repo,a.space_id,p.userId,agentId,body);
     const updated=parsedConfig?await repo.updateConfig(a.space_id,agentId,parsedConfig):null;
     return updated?.current_version_id?{...receipt({id:agentId}),created_version_id:updated.current_version_id}:receipt({id:agentId});
    }
    // A definition write's receipt names the version its own transaction made current.
    case 'agent.config.update':{
     const {agent_id:_agent,expected_current_version_id:expected,system_resources:resources,...body}=i;
     const updated=await repo.updateConfig(a.space_id,agentId,{
      ...configPatch(body,p.userId),...(typeof expected==='string'?{expectedCurrentVersionId:expected}:{}),
      ...(resources!==undefined?{systemResources:resources as AgentSystemResources}:{}),
     });
     return {...receipt({id:agentId}),created_version_id:createdVersion(updated)};
    }
    case 'agent.version.restore':{const updated=await repo.restoreVersion(a.space_id,agentId,i.version_id!,p.userId);return {...receipt({id:agentId}),version_id:i.version_id!,created_version_id:createdVersion(updated)};}
    case 'agent.runtime_default.set':{
     const b=raw as {runtime_key:string;backend_mode:'runtime_native'|'model_provider';model_provider_id?:string|null;model_name?:string|null;runtime_config_json?:Record<string,unknown>|null};
     await repo.setSpaceAgentRuntimeDefault(a.space_id,{runtimeKey:b.runtime_key,backendMode:b.backend_mode,modelProviderId:b.model_provider_id,modelName:b.model_name,runtimeConfigJson:b.runtime_config_json});
     return {id:a.space_id,space_id:a.space_id};
    }
    case 'agent.assistant_settings.update':{
     const {project_id,...patch}=i,target={spaceId:a.space_id,projectId:project_id??null};
     await repo.updateAssistantSettings(target,patch,{actorUserId:p.userId});
     return {id:target.projectId??a.space_id,space_id:a.space_id,project_id:target.projectId};
    }
    case 'agent.runtime_profile.create':{
     assertNoProfileCredential(i);
     const w=i as Record<string,never>&{name:string;runtime_key:string};
     const profile=await repo.createRuntimeProfile(a.space_id,agentId,{name:w.name,runtimeKey:w.runtime_key,backendMode:i.backend_mode as never,modelProviderId:(i.model_provider_id as string|null|undefined)??null,modelName:(i.model_name as string|null|undefined)??null,
      executionHostId:(i.execution_host_id as string|null|undefined)??null,workspaceLocationId:(i.workspace_location_id as string|null|undefined)??null,workspaceMode:(i.workspace_mode as 'location'|'managed'|null|undefined)??null,runtimeInstallation:(i.runtime_installation as string|null|undefined)??null,
      runtimeConfigJson:i.runtime_config_json as Record<string,unknown>|null|undefined,runtimePolicyJson:i.runtime_policy_json as Record<string,unknown>|null|undefined,enabled:i.enabled as boolean|undefined,isDefault:i.is_default as boolean|undefined,actorUserId:p.userId});
     return {id:profile.id,space_id:a.space_id,agent_id:agentId,profile_id:profile.id};
    }
    case 'agent.runtime_profile.update':{
     assertNoProfileCredential(i);
     const profile=await repo.updateRuntimeProfile(a.space_id,agentId,i.profile_id!,{...runtimeProfilePatchFields(i),expected:runtimeProfileExpectation(i.expected),actorUserId:p.userId});
     return {id:profile.id,space_id:a.space_id,agent_id:agentId,profile_id:profile.id};
    }
    case 'agent.runtime_profile.ensure_host':{
     const profile=await repo.ensureHostRuntimeProfile({spaceId:a.space_id,agentId,actorUserId:p.userId,executionHostId:String(i.execution_host_id),workspaceLocationId:(i.workspace_location_id as string|null|undefined)??null,workspaceMode:i.workspace_mode as 'location'|'managed',runtimeKey:String(i.runtime_key),runtimeInstallation:String(i.runtime_installation)});
     return {id:profile.id,space_id:a.space_id,agent_id:agentId,profile_id:profile.id};
    }
    case 'conversation.session_config.save':{
     const b=raw as {adopt_backend?:ConversationBackendIdentity;model_source?:{source:'native_free'|'service';model:string;provider_id?:string};session_id:string;runtime_profile_id:string;session_config:never[];allow_quota_model_switch?:boolean;allow_quota_auto_continue?:boolean;account_choice?:CliAccountChoiceSave;account_model?:ConversationAccountModel;idle_summary?:IdleSummarySave;clone_config?:RuntimeSessionConfigSelection[]|null};
     const receipt={id:b.session_id,space_id:a.space_id,agent_id:agentId,session_id:b.session_id};
     if(b.allow_quota_auto_continue!==undefined){
      await saveConversationAutoContinue(db,a.space_id,b.session_id,p.userId,b.allow_quota_auto_continue);
      return receipt;
     }
     if(b.account_choice||b.idle_summary){
      await saveConversationContinuity(db,{spaceId:a.space_id,sessionId:b.session_id,agentId},p.userId,b);
      return receipt;
     }
     if(b.account_model){
      // Together or not at all: the model is checked on the account the conversation has just moved to.
      await saveConversationContinuity(db,{spaceId:a.space_id,sessionId:b.session_id,agentId},p.userId,{account_choice:{choice:{mode:'fixed',account:b.account_model.account}}});
      const backends=new PgConversationBackendRepository(db,config);
      const backend=await backends.resolveBinding({space_id:a.space_id,user_id:p.userId,session_id:b.session_id,agent_id:agentId,requested:null});
      const options=backend.session_config_options??[],model=options.find(option=>option.category==='model'&&option.type==='select');
      if(!model)throw new AgentMutationError(422,'This account does not list its models now. Refresh and choose again');
      const [chosen]=validateSessionConfig([{id:model.id,type:model.type,category:model.category,value:b.account_model.model}],options);
      const kept=reconcileSavedSessionConfig(await backends.sessionConfig(a.space_id,b.session_id,agentId),options).selections.filter(item=>item.category!=='model');
      await backends.saveSessionConfig(a.space_id,b.session_id,agentId,[...kept,chosen!]);
      return receipt;
     }
     if(b.clone_config!==undefined){
      const backends=new PgConversationBackendRepository(db,config);
      if(b.clone_config){
       const backend=await backends.resolveBinding({space_id:a.space_id,user_id:p.userId,session_id:b.session_id,agent_id:agentId,requested:null,usePinnedRuntime:true,forNextTurn:true});
       validateSessionConfig(b.clone_config,backend.session_config_options??[]);
      }
      await backends.saveCloneConfig(a.space_id,b.session_id,agentId,b.clone_config);
      return receipt;
     }
     if(b.adopt_backend){
      await rebindConversationRuntime(db,{spaceId:a.space_id,userId:p.userId,sessionId:b.session_id,agentId,requestedProfileId:b.runtime_profile_id,confirmed:b.adopt_backend});
      return receipt;
     }
     if(b.model_source){
      await switchConversationModelSource(db,config,{spaceId:a.space_id,userId:p.userId,sessionId:b.session_id,agentId,profileId:b.runtime_profile_id,source:b.model_source.source,model:b.model_source.model,providerId:b.model_source.provider_id});
      return receipt;
     }
     const backends=new PgConversationBackendRepository(db, config);
     const backend=await backends.resolveBinding({space_id:a.space_id,user_id:p.userId,session_id:b.session_id,agent_id:agentId,requested:{runtime_profile_id:b.runtime_profile_id}});
     if(backend.provider_access==='denied')throw new ConversationBackendError('You cannot change this conversation\'s model settings while its model service is not available to you. Switch to another service in Conversation settings, or ask for access.',409);
     const existing=await backends.sessionConfig(a.space_id,b.session_id,agentId);
     const validated=validateSessionConfig(b.session_config,savableConfigOptions(backend),{existing,nativeRuntimeKey:savedModelRuntime(backend)});
     const offer=await explicitFreeOffer(db,{spaceId:a.space_id,sessionId:b.session_id,agentId});
     const selections=offer?retainExplicitFreeModel(validated,existing,offer.models):validated;
     await backends.saveSessionConfig(a.space_id,b.session_id,agentId,selections);
     if(b.allow_quota_model_switch!==undefined){
      if(b.allow_quota_model_switch&&!savableConfigOptions(backend).some(option=>option.category==='model'&&option.type==='select'&&option.options.length>1))throw new AgentMutationError(422,'This CLI does not advertise alternative models');
      await saveConversationModelSwitch(db,a.space_id,b.session_id,agentId,p.userId,b.runtime_profile_id,backend.runtime_key,b.allow_quota_model_switch);
     }
     return receipt;
    }
    case 'agent.run.create':{
     const {agent_id:_agent,...body}=i;
     assertPersonStartedRunRequest(body);
     const str=(v:unknown)=>typeof v==='string'?v:null;
     const run=await new PgRunRepository(db,config).createQueuedRunWithBudgetAdmission({execution_kind:'agent',agent_id:agentId,space_id:a.space_id,user_id:p.userId,
      mode:str(body.mode)??'live',run_type:str(body.run_type)??'agent',trigger_origin:PERSON_STARTED_TRIGGER_ORIGIN,session_id:str(body.session_id),
      project_folder_id:i.project_id?str(body.project_folder_id):null,project_id:i.project_id??null,prompt:str(body.prompt),instruction:str(body.instruction),scheduled_at:str(body.scheduled_at),
      parent_run_id:str(body.parent_run_id),runtime_profile_id:str(body.runtime_profile_id),capability_id:str(body.capability_id),capabilities_json:optionalArrayBody(body,'capabilities_json'),
      workflow_version_id:null,visibility:i.project_id?'space_shared':'private'});
     return {id:run.id,space_id:a.space_id,agent_id:agentId,run_id:run.id};
    }
    case 'agent.chat.reset_context':{
     // The container this conversation's turns use, decided as admission decides it: a Project conversation,
     // or a non-Project one that may read private data (ADR 0032), has its Session's own thread; only that one
     // is reset, never the person's general direct one. Any other non-Project chat uses the person's direct one.
     const sessionId=i.session_id?String(i.session_id):null;
     const session=sessionId?await new PgSessionRepository(db).getSession(a.space_id,p.userId,sessionId):null;
     if(sessionId&&!session)throw hidden();
     const grant=session&&!session.project_id?await noteGrantForTurn(db,a.space_id,p.userId,agentId):undefined;
     if(session&&(session.project_id||(grant&&grant.mode!=='off')||await directChatMayReadSensitive(db,{spaceId:a.space_id,userId:p.userId,sessionId:session.id}))){
      const threads=new PgHostThreadRepository(db);
      const thread=await threads.lockDirectConversationAgent(a.space_id,session.id,agentId,p.userId);
      if(!thread)throw hidden();
      if(thread.host_owner_user_id&&thread.host_owner_user_id!==p.userId)throw hidden();
      if(thread.dispatch_lock_id)throw new ResetContextConflict();
      const updated=await threads.resetConversationAgent(thread.id);
      if(!updated)throw hidden();
      await markContextReset(db,{spaceId:a.space_id,sessionId:session.id,agentId});
      return {id:updated.id,space_id:a.space_id,agent_id:agentId,session_reset:true as const,thread_id:updated.id,workspace_mode:updated.workspace_mode};
     }
     const thread=(await db.query<{id:string;dispatch_lock_id:string|null;host_owner_user_id:string|null}>(
      `SELECT thread.id,thread.dispatch_lock_id,host.owner_user_id AS host_owner_user_id FROM host_threads thread LEFT JOIN hosts host ON host.id=thread.execution_host_id
        WHERE thread.agent_id=$1 AND thread.container_kind='direct' AND thread.container_user_id=$2 AND thread.status IN ('active','session_reset') LIMIT 1 FOR UPDATE OF thread`,[agentId,p.userId])).rows[0];
     if(!thread)throw hidden();
     if(thread.host_owner_user_id&&thread.host_owner_user_id!==p.userId)throw hidden();
     // A dispatch in flight owns the thread; the person retries once it finishes.
     if(thread.dispatch_lock_id)throw new ResetContextConflict();
     const updated=await new PgHostThreadRepository(db).resetDirectAgent(agentId,p.userId);
     if(!updated)throw hidden();
     return {id:updated.id,space_id:a.space_id,agent_id:agentId,session_reset:true as const,thread_id:updated.id,workspace_mode:updated.workspace_mode};
    }
   }
  },
  classifyError(e){
   if(e instanceof AgentMutationError||e instanceof ConversationSessionConfigError||e instanceof RunCreateValidationError||e instanceof ConversationBackendError||(e instanceof HttpError&&e.statusCode<500)||e instanceof RunBudgetExceededError||e instanceof RunBudgetSourceReferenceError)
    return markedRefusal(e as Error&{statusCode:number},'agents');
   return undefined;
  },
 }));
}

/** The version a definition write's own transaction made current (read inside that transaction). */
function createdVersion(agent:{current_version_id:string|null}):string{if(!agent.current_version_id)throw new Error('Definition write produced no current version');return agent.current_version_id;}
function requiredText(value:unknown,key:string):string{const text=nullableText(value);if(!text)throw new AgentMutationError(422,`${key} is required`);return text;}
function nullableText(value:unknown):string|null{if(value===null||value===undefined)return null;if(typeof value!=='string')throw new AgentMutationError(422,'Expected a string or null');const t=value.trim();return t||null;}
/** Package-install egress and CLI credentials are never Runtime Profile authority. */
function assertNoProfileCredential(body:Record<string,unknown>){
 const config=(body.runtime_config_json&&typeof body.runtime_config_json==='object'?body.runtime_config_json:{}) as Record<string,unknown>;
 if(Object.hasOwn(config,'egress_install'))throw new AgentMutationError(422,'Package-install egress is granted per Run by the dispatcher, not on an Agent runtime profile');
 if(Object.hasOwn(config,'credential_profile_id'))throw new AgentMutationError(422,'Rainver brokers no CLI credential: a CLI Agent names an execution host and an installation on it');
}
const PATCH_FIELDS={name:'name',runtime_key:'runtimeKey',backend_mode:'backendMode',model_provider_id:'modelProviderId',model_name:'modelName',execution_host_id:'executionHostId',workspace_location_id:'workspaceLocationId',workspace_mode:'workspaceMode',runtime_installation:'runtimeInstallation',runtime_config_json:'runtimeConfigJson',runtime_policy_json:'runtimePolicyJson',enabled:'enabled',is_default:'isDefault'} as const;
function runtimeProfileExpectation(value:unknown):RuntimeProfileWriteExpectation|undefined{
 if(!value||typeof value!=='object')return undefined;const e=value as Record<string,unknown>,out:RuntimeProfileWriteExpectation={};
 if(Object.hasOwn(e,'is_default'))out.isDefault=e.is_default as boolean;
 if(Object.hasOwn(e,'backend_mode'))out.backendMode=e.backend_mode as RuntimeProfileWriteExpectation['backendMode'];
 if(Object.hasOwn(e,'model_provider_id'))out.modelProviderId=(e.model_provider_id as string|null)??null;
 if(Object.hasOwn(e,'model_name'))out.modelName=(e.model_name as string|null)??null;
 if(Object.hasOwn(e,'name'))out.name=e.name as string;
 if(Object.hasOwn(e,'runtime_key'))out.runtimeKey=e.runtime_key as string;
 if(Object.hasOwn(e,'execution_host_id'))out.executionHostId=(e.execution_host_id as string|null)??null;
 if(Object.hasOwn(e,'workspace_location_id'))out.workspaceLocationId=(e.workspace_location_id as string|null)??null;
 if(Object.hasOwn(e,'workspace_mode'))out.workspaceMode=(e.workspace_mode as RuntimeProfileWriteExpectation['workspaceMode'])??null;
 if(Object.hasOwn(e,'runtime_installation'))out.runtimeInstallation=(e.runtime_installation as string|null)??null;
 if(Object.hasOwn(e,'enabled'))out.enabled=e.enabled as boolean;
 return out;
}
/** Only the keys the body actually carries: an absent key is not a cleared one. */
function runtimeProfilePatchFields(body:Record<string,unknown>){
 const fields:Record<string,unknown>={};
 for(const [key,field] of Object.entries(PATCH_FIELDS))if(Object.hasOwn(body,key))fields[field]=body[key];
 return fields as Partial<Parameters<PgAgentRepository['updateRuntimeProfile']>[3]>;
}
