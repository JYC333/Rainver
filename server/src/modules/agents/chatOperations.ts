import {AGENT_CHAT_OPERATION_SCHEMAS,type MessageOut,type ConversationInputPart,type OperationActor,type RegisteredSystemActionDefinition,type RuntimeSessionConfigSelection} from '@rainver/protocol';
import type {ServerConfig} from '../../config.js';
import type {Queryable} from '../routeUtils/common.js';
import type {OperationRegistration} from '../systemActions/operations/types.js';
import {OperationError,hidden,markedRefusal} from '../systemActions/operations/errors.js';
import {assertProjectWriter,assertProjectWriterForMutation,lockActiveProjectForMutation,ProjectArchivedMutationError} from '../projects/access.js';
import {PgSessionRepository} from '../sessions/repository.js';
import {ConversationBackendError,PgConversationBackendRepository,type ResolvedConversationBackend} from '../sessions/conversationBackendRepository.js';
import {ConversationTurnInProgressError,PgConversationRuntimeSessionRepository} from '../sessions/conversationRuntimeSessionRepository.js';
import {assertExplicitFreeSelection} from '../sessions/conversationModelSource.js';
import {ConversationSessionConfigError,pinnedSessionConfig,reconcileSavedSessionConfig,resolveSessionConfig,retainsBoundServiceModel,retryConversationSessionConfig,savedModelRuntime,sessionConfigRunOverride,type ResolvedSessionConfig} from '../sessions/sessionConfig.js';
import {ConversationInputCapabilityError,assertConversationInputCapabilities,assertConversationInputResourceTools} from '../sessions/conversationInputCapabilities.js';
import {ConversationInputError,ConversationInputService} from '../sessions/conversationInputService.js';
import {PgConversationExecutionContextRepository} from '../sessions/executionContextRepository.js';
import {directProjectConversationDefault,isDraftDirectConversation} from '../sessions/conversationDefaults.js';
import {assertSelectedSkillBindings,assertSelectedSkillsForRecipients} from '../skills/selectedSkills.js';
import {PgRunRepository,RunCreateValidationError} from '../runs/repository.js';
import type {RunGitSnapshot} from '../runs/contractSnapshot.js';
import {reconcileWechatPersonalRuntime} from '../hosts/conversationRuntimeBindings.js';
import {PgHostThreadRepository} from '../hosts/threadRepository.js';
import {directRestoreIdentity,newDirectRestoreIdentity,type DirectRestoreIdentity} from '../hosts/managedWorkspaceOperations.js';
import {PgJobQueueRepository} from '../jobs/repository.js';
import {isLocalCliRuntimeAdapter} from '../runtimeAdapters/index.js';
import {prepareHostConversationDispatch,recordHostDispatch} from '../agentGroups/service.js';
import {AgentGroupRefusal,HostDispatchRefusal} from '../agentGroups/hostDispatchErrors.js';
import {noteGrantForTurn} from './noteGrant.js';
import {conversationToolGrantInput} from '../systemActions/scenarioToolAllowance.js';
import {PgAgentChatRepository} from './repository.js';
import {PgProjectAgentRepository} from '../projects/projectAgents.js';
import {directChatMayReadSensitive} from '../runs/sensitiveRuntimeProfile.js';
import {COMPLETED_TURN_NOT_RETRIED} from '../runs/turnReadModel.js';

type Id=keyof typeof AGENT_CHAT_OPERATION_SCHEMAS;
type PreparedHostConversationDispatch=NonNullable<Awaited<ReturnType<typeof prepareHostConversationDispatch>>>;
type SendInput={agent_id:string;message:string;input_parts:ConversationInputPart[];session_id?:string|null;project_id?:string|null;restore_workspace:boolean;backend?:{runtime_profile_id:string};session_config?:RuntimeSessionConfigSelection[]};
type RetryInput={agent_id:string;run_id:string};
const person=(a:Pick<OperationActor,'space_id'|'on_behalf_of_user_id'>)=>({spaceId:a.space_id,userId:a.on_behalf_of_user_id!});

/** A deterministic refusal of this turn; status decides conflict versus invalid input. */
export class ChatTurnError extends Error {
 constructor(readonly statusCode:400|404|409|422|500,message:string,readonly code?:string){super(message);this.name='ChatTurnError';}
}

/**
 * The Run of one direct chat turn. Turn admission persists only canonical
 * user input and routing metadata; Runtime Context acquisition happens once
 * later in Run orchestration. A requested managed-workspace restore is frozen
 * here and performed by the Host dispatch before launch, never in this
 * transaction.
 */
async function prepareChatRun(db:Queryable,config:ServerConfig,input:{
 agentId:string;agentVersionId:string;spaceId:string;userId:string;sessionId:string;message:string;currentMessage:MessageOut;
 hasInputResources:boolean;projectId?:string|null;visibility:'private'|'space_shared';backend:ResolvedConversationBackend;
 sessionConfig:ResolvedSessionConfig;hostDispatch?:PreparedHostConversationDispatch|null;retryOfRunId?:string|null;
 restoreManagedWorkspace?:{include_workspace:boolean}|null;
 /** A retry's: the original turn's restore operation, repeated rather than asked again. */
 restoreIdentity?:DirectRestoreIdentity|null;
 /** A turn the server starts in the person's own conversation on their standing setup (`queueUnattendedPrivateTurn`). */
 unattended?:UnattendedTurn|null;
 /** The Project's own Assistant on an unattended turn (`queuePrivateProjectTurn` admitted it); never a person's own turn. */
 projectAssistant?:boolean;
 personalAlternatives?:string[];wechatReply?:boolean;privateParticipant?:boolean;
}):Promise<string>{
 if(input.projectAssistant&&!input.unattended)throw new ChatTurnError(409,'The Project\'s Assistant runs here only on a standing setup');
 // The restore is one Host operation from this turn on, ordered after every archive intent already committed.
 const restore=input.restoreManagedWorkspace?{...input.restoreManagedWorkspace,...(input.restoreIdentity??await newDirectRestoreIdentity(db))}:null;
 const lightweight=isLocalCliRuntimeAdapter(input.backend.runtime_key)&&!input.projectId;
 const unattended=input.unattended??null;
 const noteGrant=!unattended&&!input.projectId&&!input.personalAlternatives&&input.visibility==='private'
   ?await noteGrantForTurn(db,input.spaceId,input.userId,input.agentId):undefined;
 const created=await new PgRunRepository(db,config).createQueuedRun({
  execution_kind:'agent',agent_id:input.agentId,space_id:input.spaceId,user_id:input.userId,mode:'live',run_type:'agent',trigger_origin:unattended?'automation':'manual',
  runtime_profile_id:input.backend.runtime_profile_id,runtime_profile_selection_source:'explicit',session_id:input.sessionId,
  project_folder_id:input.hostDispatch?.project_folder_id??null,workspace_location_id:input.hostDispatch?.host_thread.workspace_location_id??null,
  host_task_thread_id:input.hostDispatch?.host_thread.id??null,project_id:input.projectId??null,visibility:input.visibility,
  ...((input.projectAssistant&&input.unattended)||input.personalAlternatives?{allow_system_assistant:true}:{}),
  contract_snapshot:{
   ...(input.projectId&&input.hostDispatch?.host_thread.workspace_location_id?{execution_workspace_version:1 as const}:{}),
   source:{kind:'direct',id:input.sessionId},project_id:input.projectId??null,git_snapshot:input.hostDispatch?.git_snapshot??unavailableGitSnapshot(),
   ...(unattended?{workflow_input_json:unattended.workflowInput,policy_context_json:unattended.policy,max_attempts:1,max_duration_seconds:unattended.maxDurationSeconds,risk_level:'low' as const}:{}),
  },
  // The same allowance a Room message or a delegation gets in this Project; an unattended turn gets only its own tools.
  ...(unattended?{capabilities_json:[...unattended.tools],scenario_tool_allowance:[...unattended.tools]}
   :conversationToolGrantInput({noteAccess:noteGrant?.mode,privateParticipant:input.privateParticipant,project_id:input.projectId??null,has_input_resources:input.hasInputResources,personalAssistant:!!input.personalAlternatives&&!input.wechatReply,direct_chat:!input.wechatReply})),
  prompt:input.message,
  ...(unattended?{instruction:unattended.instruction}:{}),
  model_override_json:{
   ...(noteGrant && {note_grant_revision:noteGrant.revision}),
   conversation_backend:{schema_version:'conversation_backend.v1',...publicConversationBackend(input.backend)},
   ...(lightweight?{execution_mode:'conversation_lightweight.v1'}:{}),
   ...sessionConfigRunOverride(input.sessionConfig),
   ...(input.personalAlternatives?{...(input.wechatReply?{wechat_reply:true}:{}),wechat_personal_reply:true,wechat_model_alternatives:input.personalAlternatives}:{}),
   chat_turn:{
    schema_version:'chat_turn.v1',
    // What this turn was asked, apart from the assembled prompt that also carries this Agent's persona.
    assigned_task:input.message,session_id:input.sessionId,user_id:input.userId,user_message_id:input.currentMessage.id,
    agent_id:input.agentId,agent_version_id:input.agentVersionId,project_id:input.projectId??null,
    ...(input.retryOfRunId?{retry_of_run_id:input.retryOfRunId}:{}),
    ...(restore?{restore_managed_workspace:restore}:{}),
   },
   ...(input.hostDispatch?{
    workspace:input.hostDispatch.workspace,
    host_thread:{schema_version:'host_thread.v1',thread_id:input.hostDispatch.host_thread.id,
     runtime_session_id:input.hostDispatch.host_resume_attempted?input.hostDispatch.host_thread.vendor_session_id:null,fresh:input.hostDispatch.host_prompt_fresh},
   }:{}),
  },
 });
 return created.id;
}

/**
 * What makes a server-started turn different from the person's own: its Run is
 * `automation`-origin (ADR 0030's scheduled scenario), owner-only, carries only
 * the listed tools and its product's frozen work input, and spends under the
 * managed setup authorization the person gave when they set it up.
 */
export interface UnattendedTurn {
 tools:readonly string[];
 /** What the Agent is asked to do, apart from the message shown in the conversation. */
 instruction:string;
 workflowInput:Record<string,unknown>;
 policy:Record<string,unknown>;
 maxDurationSeconds:number;
 /** Session options the owner confirmed for this standing setup: applied strictly, or the turn is refused (`pinnedSessionConfig`). */
 pinnedSessionConfig?:readonly RuntimeSessionConfigSelection[];
}

/**
 * A turn the server starts in the person's own private conversation of a
 * Project, on a standing setup they confirmed there (a scheduled Gmail digest):
 * the same admission as their own message — their Agent and its bound backend,
 * the conversation's own Host container, one turn at a time — with a
 * server-composed message in their name and an owner-only Run.
 * `projectAdmission` says which Agents the Project admits for it:
 * - `conversation`: exactly as the person's own message there — their own Agent,
 *   on the Project's list or already used in this conversation (a summary on its
 *   conversation's Agent, drafted and accepted under that same rule);
 * - `project_now`: an Agent chosen on its card among the Project's (an application
 *   automation, ADR 0036) — on the Project's list now (an earlier turn in this
 *   conversation keeps nothing admitted), or the Project's own Assistant, which only
 *   this entry admits.
 * Joins the caller's transaction; refusals are `ChatTurnError` and the
 * conversation's busy turn is `ConversationTurnInProgressError`.
 */
export async function queueUnattendedPrivateTurn(db:Queryable,config:ServerConfig,input:{
 spaceId:string;userId:string;sessionId:string;agentId:string;message:string;messageMetadata:Record<string,unknown>;turn:UnattendedTurn;
 projectAdmission:'conversation'|'project_now';
}):Promise<{run_id:string;user_message_id:string}>{
 const queued=await queuePrivateProjectTurn(db,config,input);
 return {run_id:queued.run_id,user_message_id:queued.user_message_id};
}

async function queuePrivateProjectTurn(db:Queryable,config:ServerConfig,input:{
 spaceId:string;userId:string;sessionId:string;agentId:string;message:string;messageMetadata:Record<string,unknown>;turn:UnattendedTurn;
 projectAdmission:'conversation'|'project_now';
}):Promise<{run_id:string;user_message_id:string;session_id:string}>{
 const sessions=new PgSessionRepository(db as never),backends=new PgConversationBackendRepository(db as never, config);
 await new PgConversationRuntimeSessionRepository(db as never).lockConversation(input.spaceId,input.sessionId);
 const session=await sessions.getSession(input.spaceId,input.userId,input.sessionId);
 if(!session||session.notebook_chat||!session.project_id||session.room_id)throw new ChatTurnError(409,'This is no longer your private conversation of a Project');
 // The person's own Agents as in their chat, or — for an Agent chosen among the Project's — this Project's own
 // Assistant (ADR 0036), which only this server-started turn admits: the person's direct chat stays closed to it.
 const chats=new PgAgentChatRepository(db);
 const projectNow=input.projectAdmission==='project_now';
 const standard=await chats.getAgentForChat(input.spaceId,input.userId,input.agentId);
 const agent=standard??(projectNow?await chats.getProjectAssistantForUnattendedTurn(input.spaceId,input.agentId,session.project_id):null);
 if(!agent?.current_version_id)throw new ChatTurnError(409,'The Agent of this conversation is not available');
 if(projectNow){
  // Admitted by the Project now, not by the conversation's earlier turns: an Agent removed from the Project's
  // list keeps no automation running in it (the link is held FOR SHARE, so a removal waits for this turn).
  if(!await new PgProjectAgentRepository(db).projectUsesAgent({spaceId:input.spaceId,projectId:session.project_id,agentId:agent.id,lock:true}))
   throw new ChatTurnError(409,'This Agent is no longer on the Project\'s Agent list');
 }else await assertProjectAdmission(db,{spaceId:input.spaceId,projectId:session.project_id,agentId:agent.id,sessionId:session.id});
 const backend=await backends.resolveBinding({space_id:input.spaceId,user_id:input.userId,session_id:session.id,agent_id:agent.id,requested:null});
 const container=await directContainer(db,session,input.userId);
 const saved=await resolveSessionConfig(undefined,async()=>backends.sessionConfig(input.spaceId,session.id,agent.id),backend.session_config_options??[],savedModelRuntime(backend),retainsBoundServiceModel(backend));
 const sessionConfig=input.turn.pinnedSessionConfig?pinnedSessionConfig(saved,input.turn.pinnedSessionConfig):saved;
 await assertExplicitFreeSelection(db,{spaceId:input.spaceId,sessionId:session.id,agentId:agent.id},sessionConfig.selections);
 const hostDispatch=backend.execution_host_id?await prepareHostConversationDispatch({db,backend,container,sessionId:session.id,spaceId:input.spaceId,projectId:session.project_id,agentId:agent.id,userId:input.userId}):null;
 if(hostDispatch)await ensureDirectHostGitContext(db,{spaceId:input.spaceId,userId:input.userId,session:{id:session.id,space_id:session.space_id,project_id:session.project_id??null,room_id:session.room_id??null,project_folder_id:session.project_folder_id??null},backend,hostDispatch});
 await new PgConversationRuntimeSessionRepository(db as never).claimTurn({space_id:input.spaceId,session_id:session.id,user_id:input.userId});
 const userMessage=await sessions.addMessage(input.spaceId,input.userId,session.id,{role:'user',content:input.message,metadata:input.messageMetadata});
 if(!userMessage)throw new ChatTurnError(409,'This is no longer your private conversation of a Project');
 const runId=await prepareChatRun(db,config,{agentId:agent.id,agentVersionId:agent.current_version_id,spaceId:input.spaceId,userId:input.userId,sessionId:session.id,message:input.message,currentMessage:userMessage,
  hasInputResources:false,projectId:session.project_id,visibility:'private',backend,sessionConfig,hostDispatch,restoreManagedWorkspace:null,unattended:input.turn,
  projectAssistant:!standard});
 if(!await sessions.attachRunToUserMessage({space_id:input.spaceId,user_id:input.userId,session_id:session.id,message_id:userMessage.id,run_id:runId}))throw new ChatTurnError(500,'The turn could not retain its Run recovery reference');
 if(hostDispatch)await recordHostDispatch(new PgHostThreadRepository(db),hostDispatch.host_thread,{lastRunId:runId,sessionId:session.id,dispatchLockId:hostDispatch.dispatch_lock_id});
 await enqueueTurn(db,{run_id:runId,space_id:input.spaceId,user_id:input.userId,agent_id:agent.id});
 return {run_id:runId,user_message_id:userMessage.id,session_id:session.id};
}

function unavailableGitSnapshot():RunGitSnapshot{
 return {source:'unavailable',workspace_location_id:null,branch:null,commit_sha:null,dirty:null,execution_ready:false,observed_at:new Date().toISOString()};
}
export function publicConversationBackend(backend:ResolvedConversationBackend):{runtime_profile_id:string;runtime_key:string}{
 return {runtime_profile_id:backend.runtime_profile_id,runtime_key:backend.runtime_key};
}

async function ensureDirectHostGitContext(db:Queryable,input:{spaceId:string;userId:string;session:{id:string;space_id:string;project_id:string|null;room_id:string|null;project_folder_id:string|null};backend:ResolvedConversationBackend;hostDispatch:PreparedHostConversationDispatch}){
 const repository=new PgConversationExecutionContextRepository(db as never);
 const context=await repository.lockDraft(input.session);
 const primaryMode=input.backend.workspace_mode==='location'?'location':'managed';
 const locationId=input.hostDispatch.host_thread.workspace_location_id;
 const projectFolderId=input.hostDispatch.project_folder_id;
 if(context.state==='initialized'){
  if(context.execution_host_id!==input.hostDispatch.host_thread.execution_host_id||context.primary_workspace_mode!==primaryMode
   ||context.primary_project_folder_id!==projectFolderId||context.primary_workspace_location_id!==locationId)
   throw new ChatTurnError(409,'The direct conversation execution context is pinned to a different Host workspace');
  return;
 }
 await repository.initialize({spaceId:input.spaceId,sessionId:input.session.id,hostId:input.hostDispatch.host_thread.execution_host_id!,primaryMode,projectFolderId,locationId,userId:input.userId,
  git:{branch:input.hostDispatch.git_snapshot.branch,commitSha:input.hostDispatch.git_snapshot.commit_sha,dirty:input.hostDispatch.git_snapshot.dirty,executionReady:input.hostDispatch.git_snapshot.execution_ready,observedAt:input.hostDispatch.git_snapshot.observed_at}});
}

async function enqueueTurn(db:Queryable,input:{run_id:string;space_id:string;user_id:string;agent_id:string}){
 await new PgJobQueueRepository(db).enqueue({job_type:'agent_run',space_id:input.space_id,user_id:input.user_id,agent_id:input.agent_id,payload:{run_id:input.run_id,agent_id:input.agent_id}});
}
function capabilityRefusal(error:unknown,prefix:string):never{
 if(error instanceof ConversationInputCapabilityError)throw new ChatTurnError(error.statusCode===409?409:422,`${prefix}${error.message}`);
 throw error;
}
async function lockPlacement(db:Queryable,a:OperationActor,projectId:string|null|undefined){
 if(!projectId)return;
 await assertProjectWriter(db,a.space_id,projectId,a.on_behalf_of_user_id!,{allowArchived:true});
 try{await lockActiveProjectForMutation(db,a.space_id,projectId);}catch(e){if(e instanceof ProjectArchivedMutationError)throw new OperationError('operation_conflict',409,false,'agents');throw e;}
 await assertProjectWriterForMutation(db,a.space_id,projectId,a.on_behalf_of_user_id!);
}
/**
 * The Host container of a direct conversation. Outside a Project it is the
 * person's own (Agent × person, shared by their direct chats with that Agent,
 * which is what restore addresses, and reset unless the chat has its own). Placed in a Project it is the
 * Session's own Conversation container: thread, managed cwd, runtime profile
 * and archive keys are never the person's general direct ones, so the same
 * Agent used directly in two Projects shares no host state with either the
 * other Project or the person's non-Project chats. A non-Project chat that
 * may read sensitive data (ADR 0032: Gmail offered here, or an earlier Run of
 * it pinned a sensitive tool) gets its Session's own container too, decided
 * here before the Run and its context exist.
 */
/**
 * A Project direct turn's Run is shared with the Space as before, except in a
 * private conversation that may read sensitive data (ADR 0033: Gmail offered
 * there, or an earlier Run pinned a sensitive tool): that Run is the owner's
 * alone, so the tool can be admitted and nothing it reads reaches another reader.
 * A conversation that a withdrawn private Gmail check card created (its Runs
 * carry `owner_only_conversation`) stays owner-only for every later turn.
 */
async function directTurnVisibility(db:Queryable,input:{spaceId:string;userId:string;sessionId:string;projectId:string|null}):Promise<'private'|'space_shared'>{
 if(!input.projectId)return 'private';
 if((await db.query(`SELECT 1 FROM runs WHERE session_id=$1 AND space_id=$2 AND owner_user_id=$3
    AND model_override_json->>'owner_only_conversation'='true' LIMIT 1`,[input.sessionId,input.spaceId,input.userId])).rows.length)return 'private';
 return await directChatMayReadSensitive(db,{spaceId:input.spaceId,userId:input.userId,sessionId:input.sessionId})?'private':'space_shared';
}
async function directContainer(db:Queryable,session:{id:string;space_id:string;project_id?:string|null},userId:string,privateChat=false){
 if(session.project_id)return {kind:'conversation' as const,conversation_id:session.id,direct:true as const};
 if(await directChatMayReadSensitive(db,{spaceId:session.space_id,userId,sessionId:session.id}))
  return {kind:'conversation' as const,conversation_id:session.id,direct:true as const,sensitive:true as const};
 if(privateChat)return {kind:'conversation' as const,conversation_id:session.id,direct:true as const,privateChat:true as const};
 return {kind:'direct' as const,user_id:userId};
}
/**
 * Project admission of one Agent into one direct conversation. Its first turn
 * there needs the Agent on the Project's list — whether the Session was just
 * created by this turn or created empty beforehand. A Session in which this
 * Agent already has a turn is a conversation that was admitted, and it keeps
 * going: removing the link stops new conversations, not existing ones.
 */
async function assertProjectAdmission(db:Queryable,input:{spaceId:string;projectId:string|null|undefined;agentId:string;sessionId:string|null}){
 if(!input.projectId)return;
 if(input.sessionId&&(await db.query('SELECT 1 FROM runs WHERE space_id=$1 AND session_id=$2 AND agent_id=$3 LIMIT 1',[input.spaceId,input.sessionId,input.agentId])).rows.length>0)return;
 if(!await new PgProjectAgentRepository(db).projectUsesAgent({spaceId:input.spaceId,projectId:input.projectId,agentId:input.agentId,lock:true}))
  throw new ChatTurnError(409,'Add this Agent to the Project before using it in the Project');
}
async function chatAgent(db:Queryable,a:Pick<OperationActor,'space_id'|'on_behalf_of_user_id'>,agentId:string){
 const agent=await new PgAgentChatRepository(db).getAgentForChat(a.space_id,a.on_behalf_of_user_id!,agentId);
 if(!agent)throw hidden();
 return agent;
}

export async function queuePersonalAssistantTurn(db:Queryable,config:ServerConfig,input:{
 spaceId:string;userId:string;sessionId:string;agentId:string;message:string;runtimeProfileId:string;
 sessionConfig:RuntimeSessionConfigSelection[];alternatives:string[];providerId:string|null;model:string;requestId?:string;wechat?:boolean;inputParts?:ConversationInputPart[];inputFingerprint?:string;
}){
 const agent=await new PgAgentChatRepository(db).getPersonalAssistantForChat(input.spaceId,input.userId,input.agentId);
 if(!agent)throw new ChatTurnError(404,'The personal Assistant is unavailable');
 return sendTurn(db,config,{space_id:input.spaceId,on_behalf_of_user_id:input.userId},{
  agent_id:input.agentId,session_id:input.sessionId,message:input.message,input_parts:input.inputParts??[],restore_workspace:false,
  backend:{runtime_profile_id:input.runtimeProfileId},session_config:input.sessionConfig,
 },{agent,alternatives:input.alternatives,providerId:input.providerId,model:input.model,requestId:input.requestId,inputFingerprint:input.inputFingerprint,wechat:input.wechat});
}

export async function queuePrivateParticipant(db:Queryable,config:ServerConfig,input:{
 spaceId:string;userId:string;agentId:string;sessionId:string;profileId:string;hostId:string;text:string;
}){
 return sendTurn(db,config,{space_id:input.spaceId,on_behalf_of_user_id:input.userId},{
  agent_id:input.agentId,session_id:input.sessionId,message:input.text,input_parts:[],restore_workspace:false,
  backend:{runtime_profile_id:input.profileId},
 },undefined,input.hostId);
}

async function sendTurn(db:Queryable,config:ServerConfig,a:Pick<OperationActor,'space_id'|'on_behalf_of_user_id'>,req:SendInput,
 personal?:{agent:NonNullable<Awaited<ReturnType<PgAgentChatRepository['getAgentForChat']>>>;alternatives:string[];providerId:string|null;model:string;requestId?:string;inputFingerprint?:string;wechat?:boolean},participantHost?:string){
 const p=person(a),agent=personal?.agent??await chatAgent(db,a,req.agent_id);
 if(!agent.current_version_id)throw new ChatTurnError(400,`Agent '${req.agent_id}' has no current version`);
 const sessions=new PgSessionRepository(db as never),backends=new PgConversationBackendRepository(db as never, config);
 // Independent use in Project context starts only with an Agent on that Project's list. The link
 // carries no Room membership, so this conversation sees Project state, never a Room's history.
 if(!req.session_id)await assertProjectAdmission(db,{spaceId:a.space_id,projectId:req.project_id,agentId:agent.id,sessionId:null});
 const session=personal
  ?await sessions.getWechatPersonalSession(a.space_id,p.userId,req.session_id??undefined)
  :participantHost && req.session_id ? await sessions.privateParticipantSession(a.space_id,p.userId,req.session_id)
  :req.session_id
   ?await sessions.getSession(a.space_id,p.userId,req.session_id)
   :await sessions.createSession(a.space_id,p.userId,{title:`${agent.name||'Assistant'} chat`,projectId:req.project_id});
 if(!session){
  if(personal)throw new ChatTurnError(404,'The personal assistant conversation is unavailable');
  throw hidden();
 }
 if((session.project_id??null)!==(req.project_id??null))throw new ChatTurnError(409,'session belongs to a different Project context');
 // An existing Session, possibly created empty: its first turn with this Agent is admitted here.
 if(session.notebook_chat)throw new ChatTurnError(409,'Open this conversation in Project Notes');
 if(req.session_id)await assertProjectAdmission(db,{spaceId:a.space_id,projectId:session.project_id,agentId:agent.id,sessionId:session.id});
 // A Project conversation's container is its own Session, so there is no earlier one to bring back.
 if(req.restore_workspace&&session.project_id)throw new ChatTurnError(422,'A Project conversation has its own workspace; there is no earlier managed workspace to restore');
 const privateNotes=!personal&&!session.project_id&&await noteGrantForTurn(db,a.space_id,p.userId,agent.id);
 const container=personal?{kind:'conversation' as const,conversation_id:session.id,direct:true as const,wechatPersonal:true as const}
  :await directContainer(db,session,p.userId,!!participantHost||!!privateNotes&&privateNotes.mode!=='off');
 // Neither is there for a conversation that may read private data: the shared one is never brought into it.
 if(req.restore_workspace&&container.kind==='conversation')throw new ChatTurnError(422,'This conversation has its own workspace; there is no earlier managed workspace to restore');
 const bindingInput={space_id:a.space_id,user_id:p.userId,session_id:session.id,agent_id:agent.id};
 const turnClaims=new PgConversationRuntimeSessionRepository(db);
 if(!personal&&req.session_id&&!session.room_id)await turnClaims.lockConversation(a.space_id,session.id);
 const projectDraft=!personal&&!!session.project_id&&(!req.session_id||await isDraftDirectConversation(db,session));
 const projectId=session.project_id;
 const defaults=projectDraft&&projectId
  ?await directProjectConversationDefault(db,a.space_id,projectId,agent.id,profileId=>
   req.backend&&req.backend.runtime_profile_id!==profileId ? Promise.resolve([])
    : backends.listOptions(a.space_id,p.userId,agent.id,projectId,undefined,profileId))
  :null;
 const backend=await (async()=>{
  if(!personal)return backends.resolveBinding({...bindingInput,requested:req.backend??defaults?.option??null});
  if(!req.backend)
   throw new ChatTurnError(409,'This is no longer the personal assistant conversation');
  await turnClaims.claimTurn(bindingInput);
  const {previous,backend}=await backends.selectWechatPersonalBinding({...bindingInput,requested:req.backend});
  if(backend.model_provider_id!==personal.providerId
    ||(personal.providerId&&(backend.runtime_key!=='opencode'||backend.model_name!==personal.model)))
   throw new ChatTurnError(409,'The selected personal assistant provider or model is unavailable');
  await reconcileWechatPersonalRuntime(db,{
   spaceId:a.space_id,sessionId:session.id,agentId:agent.id,backend,requestedModel:personal.model,
   backendChanged:!!previous&&(previous.runtime_profile_id!==backend.runtime_profile_id
    ||previous.model_provider_id!==backend.model_provider_id),
  });
  return backend;
 })();
 if(participantHost&&(backend.execution_host_id!==participantHost||backend.workspace_mode!=='managed'))
  throw new ChatTurnError(409,'Participant runtime no longer matches this conversation');
 // Explicit requests validate against the picker; saved Claude models are checked against the live session.
 const sessionConfig=await resolveSessionConfig(req.session_config,
  async()=>defaults?.session_config??backends.sessionConfig(a.space_id,session.id,agent.id),
  backend.session_config_options??[],savedModelRuntime(backend),retainsBoundServiceModel(backend));
 await assertExplicitFreeSelection(db,{spaceId:a.space_id,sessionId:session.id,agentId:agent.id},sessionConfig.selections);
 if(((!req.session_id||projectDraft)&&req.session_config)||defaults)await backends.saveSessionConfig(a.space_id,session.id,agent.id,sessionConfig.selections);
 try{assertConversationInputCapabilities(req.input_parts,backend.prompt_capabilities);assertConversationInputResourceTools(req.input_parts,backend.runtime_key);}
 catch(error){capabilityRefusal(error,`Agent '${agent.name}' cannot accept this conversation input: `);}
 const hostDispatch=backend.execution_host_id?await prepareHostConversationDispatch({db,backend,container,sessionId:session.id,spaceId:a.space_id,projectId:req.project_id??null,agentId:agent.id,userId:p.userId}):null;
 if(hostDispatch)await ensureDirectHostGitContext(db,{spaceId:a.space_id,userId:p.userId,session:{id:session.id,space_id:session.space_id,project_id:session.project_id??null,room_id:session.room_id??null,project_folder_id:session.project_folder_id??null},backend,hostDispatch});
 if(!personal)await turnClaims.claimTurn(bindingInput);
 const inputs=new ConversationInputService(db as never,config);
 let prepared;
 if(req.input_parts.length>0){
  // Admission verifies each selected package once; preparation reuses that result.
  const verifiedSkills=await assertSelectedSkillsForRecipients(db as never,{space_id:a.space_id,project_id:session.project_id??null,user_id:p.userId,session_id:session.id},[agent.id],req.input_parts);
  prepared=await inputs.prepareMessageParts({spaceId:a.space_id,userId:p.userId,sessionId:session.id,parts:req.input_parts,verifiedSkills});
 }
 const userMessage=personal
  ?await sessions.addWechatPersonalMessage(a.space_id,p.userId,session.id,req.message,personal.requestId,personal.inputFingerprint)
  :participantHost ? await sessions.addPrivateParticipantInput(a.space_id,p.userId,session.id,req.message)
  :await sessions.addMessage(a.space_id,p.userId,session.id,{role:'user',content:req.message});
 if(!userMessage){
  if(personal)throw new ChatTurnError(409,'The personal assistant conversation is unavailable');
  throw hidden();
 }
 if(prepared)await inputs.attachMessageParts({spaceId:a.space_id,userId:p.userId,sessionId:session.id,messageId:userMessage.id,parts:prepared});
 const runId=await prepareChatRun(db,config,{agentId:agent.id,agentVersionId:agent.current_version_id,spaceId:a.space_id,userId:p.userId,sessionId:session.id,message:req.message,currentMessage:userMessage,
  hasInputResources:prepared?.some(part=>part.kind==='input_resource')===true,projectId:req.project_id,visibility:await directTurnVisibility(db,{spaceId:a.space_id,userId:p.userId,sessionId:session.id,projectId:req.project_id??null}),backend,sessionConfig,hostDispatch,
  // Only a managed container had a cwd to archive, which is the same condition its archive used.
  privateParticipant:!!participantHost,personalAlternatives:personal?.alternatives,wechatReply:personal?.wechat,restoreManagedWorkspace:req.restore_workspace&&hostDispatch?{include_workspace:hostDispatch.workspace.kind==='managed'}:null});
 if(!await sessions.attachRunToUserMessage({space_id:a.space_id,user_id:p.userId,session_id:session.id,message_id:userMessage.id,run_id:runId}))throw new ChatTurnError(500,'The chat turn could not retain its Run recovery reference');
 if(hostDispatch)await recordHostDispatch(new PgHostThreadRepository(db),hostDispatch.host_thread,{lastRunId:runId,sessionId:session.id,dispatchLockId:hostDispatch.dispatch_lock_id});
 await enqueueTurn(db,{run_id:runId,space_id:a.space_id,user_id:p.userId,agent_id:agent.id});
 return {schema_version:'chat_turn_accepted.v1' as const,space_id:a.space_id,session_id:session.id,run_id:runId,user_message_id:userMessage.id,status:'queued' as const,
  event_stream_url:`/api/v1/runs/${encodeURIComponent(runId)}/turn/stream`,backend:publicConversationBackend(backend)};
}

async function retryTurn(db:Queryable,config:ServerConfig,a:OperationActor,req:RetryInput){
 const p=person(a),agent=await chatAgent(db,a,req.agent_id),runs=new PgRunRepository(db,config),sessions=new PgSessionRepository(db as never);
 const original=await runs.getVisibleRun(a.space_id,p.userId,req.run_id);
 if(!original||original.agent_id!==agent.id||!original.session_id||original.run_group_id)throw hidden();
 // Only a Run whose execution failed runs again. A `succeeded` or `degraded` Run carried its instruction
 // out, and what it did stays done, so it never executes twice — also when publishing its reply failed and
 // the turn reads `failed` (`chat_completed` failed). The person sends a new message instead.
 if(original.status==='succeeded'||original.status==='degraded')throw new ChatTurnError(409,COMPLETED_TURN_NOT_RETRIED);
 if(original.status!=='failed')throw new ChatTurnError(409,'Only a failed conversation turn can be retried');
 const originalModel=record(original.model_override_json),originalTurn=record(originalModel?.chat_turn);
 // One retry per failed Run, decided under the conversation lock `authorize` holds: a Run a retry already
 // replaced is settled history, whether that retry is still running, succeeded, or failed in turn (the
 // newest failure is then the one to retry). The same key still replays its receipt in the operation core.
 if((await db.query(`SELECT 1 FROM runs WHERE space_id=$1 AND session_id=$2 AND model_override_json->'chat_turn'->>'retry_of_run_id'=$3 LIMIT 1`,[a.space_id,original.session_id,original.id])).rows.length)
  throw new ChatTurnError(409,'This failed Run has already been replaced by a retry');
 const messageId=typeof originalTurn?.user_message_id==='string'?originalTurn.user_message_id:null;
 if(!messageId)throw new ChatTurnError(409,'The failed Run has no persisted user message to retry');
 const message=await sessions.messageById(a.space_id,p.userId,original.session_id,messageId);
 if(!message||message.role!=='user')throw new ChatTurnError(409,'The persisted input for this Run is no longer available');
 const session=await sessions.getSession(a.space_id,p.userId,original.session_id);
 if(!session||session.notebook_chat||(session.project_id??null)!==(original.project_id??null))throw new ChatTurnError(409,'Retry context needs review before this turn can run again');
 const runtimeProfileId=typeof record(originalModel?.conversation_backend)?.runtime_profile_id==='string'?String(record(originalModel?.conversation_backend)!.runtime_profile_id):null;
 if(!runtimeProfileId)throw new ChatTurnError(409,'Retry context needs review: the original backend is missing');
 let backend:ResolvedConversationBackend;
 const backends=new PgConversationBackendRepository(db, config);
 try{backend=await backends.resolveBinding({space_id:a.space_id,user_id:p.userId,session_id:session.id,agent_id:agent.id,requested:{runtime_profile_id:runtimeProfileId}});}
 catch(error){if(error instanceof ConversationBackendError)throw new ChatTurnError(409,`Retry context needs review: ${error.message}`);throw error;}
 const originalSelections=Array.isArray(originalModel?.acp_session_config)
  ? originalModel.acp_session_config.filter((option):option is RuntimeSessionConfigSelection=>Boolean(option&&typeof option==='object')):[];
  const selections=await retryConversationSessionConfig(original,originalSelections,()=>backends.sessionConfig(a.space_id,session.id,agent.id));
 const stored=await backends.sessionConfig(a.space_id,session.id,agent.id);
 const storedModel=stored.find(item=>item.category==='model')?.value;
 const retryModel=selections.find(item=>item.category==='model')?.value;
 // Keep the model this conversation still has. A leftover from the previous backend is not that choice.
 const retainBoundModel=retainsBoundServiceModel(backend)&&storedModel!==undefined&&storedModel===retryModel;
 const sessionConfig:ResolvedSessionConfig={...reconcileSavedSessionConfig(selections,backend.session_config_options??[],savedModelRuntime(backend),retainBoundModel),source:'saved'};
 await assertExplicitFreeSelection(db,{spaceId:a.space_id,sessionId:session.id,agentId:agent.id},sessionConfig.selections);
 try{
  assertConversationInputCapabilities(message.input_parts??[],backend.prompt_capabilities);
  assertConversationInputResourceTools(message.input_parts??[],backend.runtime_key);
  await assertSelectedSkillBindings(db as never,{space_id:a.space_id,project_id:session.project_id??null,agent_id:agent.id,user_id:p.userId,session_id:session.id},message.input_parts??[]);
 }catch(error){capabilityRefusal(error,'Retry context needs review: ');}
 const retryGrant=!session.project_id && await noteGrantForTurn(db,a.space_id,p.userId,agent.id);
 if((retryGrant ? retryGrant.revision : undefined)!==originalModel?.note_grant_revision)
   throw new ChatTurnError(409,'Note access changed. Start a new turn.');
 const container=await directContainer(db,session,p.userId,!!retryGrant&&retryGrant.mode!=='off');
 const hostDispatch=backend.execution_host_id?await prepareHostConversationDispatch({db,backend,container,sessionId:session.id,spaceId:a.space_id,projectId:session.project_id??null,agentId:agent.id,userId:p.userId}):null;
 if((original.workspace_location_id??null)!==(hostDispatch?.host_thread.workspace_location_id??null)
  ||(original.host_task_thread_id??null)!==(hostDispatch?.host_thread.id??null)
  ||(original.project_folder_id??null)!==(hostDispatch?.project_folder_id??null))
  throw new ChatTurnError(409,'Retry context needs review: the original Host workspace is no longer pinned');
 await new PgConversationRuntimeSessionRepository(db as never).claimTurn({space_id:a.space_id,session_id:session.id,user_id:p.userId});
 const restore=record(originalTurn?.restore_managed_workspace);
 const runId=await prepareChatRun(db,config,{agentId:agent.id,agentVersionId:original.agent_version_id,spaceId:a.space_id,userId:p.userId,sessionId:session.id,message:message.content,currentMessage:message,
  hasInputResources:message.input_parts?.some(part=>part.kind==='input_resource')===true,projectId:session.project_id,visibility:'private',backend,sessionConfig,hostDispatch,retryOfRunId:original.id,
  // A failed turn that asked for its workspace back keeps asking, as the same Host operation.
  restoreManagedWorkspace:restore&&hostDispatch&&container.kind==='direct'?{include_workspace:restore.include_workspace===true}:null,restoreIdentity:directRestoreIdentity(restore)});
 if(!await sessions.appendRetryRunToUserMessage({space_id:a.space_id,user_id:p.userId,session_id:session.id,message_id:message.id,run_id:runId}))throw new ChatTurnError(500,'The retry could not retain its linked user message');
 if(hostDispatch)await recordHostDispatch(new PgHostThreadRepository(db),hostDispatch.host_thread,{lastRunId:runId,sessionId:session.id,dispatchLockId:hostDispatch.dispatch_lock_id});
 await enqueueTurn(db,{run_id:runId,space_id:a.space_id,user_id:p.userId,agent_id:agent.id});
 return {schema_version:'conversation_retry.v1' as const,space_id:a.space_id,session_id:session.id,run_id:runId,run_ids:[runId],retry_of_run_id:original.id,user_message_id:message.id,status:'queued' as const,
  event_stream_url:`/api/v1/runs/${encodeURIComponent(runId)}/turn/stream`};
}
function record(value:unknown):Record<string,unknown>|null{return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;}

/** Direct-conversation turn and retry commands. Host and provider work stay in the Run's Job. */
export function agentChatRegistrations(definitions:ReadonlyMap<string,RegisteredSystemActionDefinition>,config:ServerConfig):OperationRegistration[]{
 return (Object.keys(AGENT_CHAT_OPERATION_SCHEMAS) as Id[]).map(id=>({
  definition:definitions.get(id)!,
  successStatus:202,
  ...(id==='agent.chat.send'?{userContentCreation:true as const}:{}),
  async resolve(db,raw,a){
   if(id==='agent.chat.send'){const i=raw as SendInput;
    // The conversation is the audience; a first turn is scoped to the person's direct thread with the Agent.
    return {authority:i.session_id?`session:${i.session_id}`:`agent:${i.agent_id}:direct:${a.on_behalf_of_user_id}`,targets:{agent_id:i.agent_id,session_id:i.session_id??null,project_id:i.project_id??null},resourceType:'agent',resourceId:i.agent_id};
   }
   const i=raw as RetryInput,run=(await db.query<{session_id:string|null}>('SELECT session_id FROM runs WHERE id=$1 AND space_id=$2',[i.run_id,a.space_id])).rows[0];
   if(!run?.session_id)throw hidden();
   return {authority:`session:${run.session_id}`,targets:{agent_id:i.agent_id,run_id:i.run_id,session_id:run.session_id},resourceType:'run',resourceId:i.run_id};
  },
  async authorize(db,raw,a,scope){
   await chatAgent(db,a,(raw as {agent_id:string}).agent_id);
   if(id==='agent.chat.send')await lockPlacement(db,a,(raw as SendInput).project_id);
   const session=(scope.targets as {session_id:string|null}).session_id;
   if(session){
    // Serialize with this conversation's other turns, resets and deletion before checking it is still the person's.
    await new PgConversationRuntimeSessionRepository(db as never).lockConversation(a.space_id,session);
    if(!await new PgSessionRepository(db as never).getSession(a.space_id,a.on_behalf_of_user_id!,session))throw hidden();
   }
  },
  async authorizeResult(db,raw,a){
   const out=raw as {space_id:string;session_id:string;run_id:string};
   if(out.space_id!==a.space_id)throw hidden();
   if(!await new PgSessionRepository(db as never).getSession(a.space_id,a.on_behalf_of_user_id!,out.session_id))throw hidden();
   if(!await new PgRunRepository(db,config).getVisibleRun(a.space_id,a.on_behalf_of_user_id!,out.run_id))throw hidden();
  },
  execute:(db,raw,a)=>id==='agent.chat.send'?sendTurn(db,config,a,raw as SendInput):retryTurn(db,config,a,raw as RetryInput),
  classifyError(e){
   if(e instanceof ChatTurnError||e instanceof HostDispatchRefusal||e instanceof AgentGroupRefusal||e instanceof ConversationBackendError||e instanceof ConversationTurnInProgressError||e instanceof RunCreateValidationError||e instanceof ConversationInputError||e instanceof ConversationSessionConfigError)
    return markedRefusal(e as Error&{statusCode:number},'agents');
   return undefined;
  },
 }));
}
