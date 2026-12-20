import {isTurnTaken} from '../rooms/messageQueue.js';
import {isConversationTurnInProgressError} from './conversationRuntimeSessionRepository.js';
import {classifyRoomRefusal} from '../rooms/classifyRefusal.js';
import {privateProject,transferPrivate,transferScope} from '../agents/privateTransfer.js';
import type {AssistantTransfer,AssistantPreview} from '@rainver/protocol';
import {assertParticipantInstruction} from "./participantAuthority.js";
import {lockPersonalReceiptSpace} from '../access/personalSpace.js';
import {personalAssistantSpace,lockPersonalAssistant} from '../agents/personalAssistant.js';
import {assertDirectInstructionActor} from '../systemActions/operations/actor.js';
import {SESSION_OPERATION_SCHEMAS,SESSION_QUERY_SCHEMAS,type OperationActor,type RegisteredSystemActionDefinition} from '@rainver/protocol';
import type {ServerConfig} from '../../config.js';
import {getDbPool} from '../../db/pool.js';
import type {Queryable} from '../routeUtils/common.js';
import type {OperationRegistration} from '../systemActions/operations/types.js';
import {hidden,markedRefusal,OperationError,OperationRefusal} from '../systemActions/operations/errors.js';
import {assertProjectWriter,assertProjectWriterForMutation,lockActiveProjectForMutation,ProjectArchivedMutationError} from '../projects/access.js';
import {sendPendingManagedWorkspaceArchive} from '../hosts/managedWorkspaceOperations.js';
import {HostDispatchRefusal} from '../agentGroups/hostDispatchErrors.js';
import {PgSessionRepository} from './repository.js';
import {ConversationInputError,ConversationInputService} from './conversationInputService.js';
import {ConversationExecutionContextError,ConversationExecutionContextService} from './executionContextService.js';
import {archiveDirectSession} from './deleteSession.js';
import {PgConversationExecutionContextRepository} from './executionContextRepository.js';

type Id=keyof typeof SESSION_OPERATION_SCHEMAS|keyof typeof SESSION_QUERY_SCHEMAS;
type Input=Record<string,unknown>&{session_id?:string;project_id?:string|null};
const person=(a:OperationActor)=>({spaceId:a.space_id,userId:a.on_behalf_of_user_id!});
const str=(v:unknown)=>typeof v==='string'&&v.length>0?v:null;

async function lockPlacement(db:Queryable,a:OperationActor,projectId:string|null|undefined){
 if(!projectId)return;
 await assertProjectWriter(db,a.space_id,projectId,a.on_behalf_of_user_id!,{allowArchived:true});
 try{await lockActiveProjectForMutation(db,a.space_id,projectId);}catch(e){if(e instanceof ProjectArchivedMutationError)throw new OperationError('operation_conflict',409,false,'sessions');throw e;}
 await assertProjectWriterForMutation(db,a.space_id,projectId,a.on_behalf_of_user_id!);
}

/** Direct conversation sessions and their execution context, over the existing session services. */
export function sessionOperationRegistrations(definitions:ReadonlyMap<string,RegisteredSystemActionDefinition>,config:ServerConfig):OperationRegistration[]{
 return ([...Object.keys(SESSION_OPERATION_SCHEMAS),...Object.keys(SESSION_QUERY_SCHEMAS)] as Id[]).map(id=>({
  definition:definitions.get(id)!,
  ...(id==='conversation.execution.preflight'?{readKind:'metadata' as const}:{}),
  ...(id.startsWith('assistant.')?{admission:{kind:'person' as const},domainAuthorizationFirst:true}:{}),
  ...(id==='session.create'?{userContentCreation:true as const}:{}),
  successStatus:id==='session.create'||id==='session.message.add'?201:200,
  async resolve(_db,raw,a){const i=raw as Input;
   if(id.startsWith('assistant.'))return {authority:`assistant:${a.principal.id}`,targets:{},resourceType:'session',resourceId:null};
   if(id==='session.create')return {authority:`space:${a.space_id}`,targets:{project_id:i.project_id??null},resourceType:'session',resourceId:null};
   return {authority:`session:${i.session_id}`,targets:{session_id:i.session_id},resourceType:'session',resourceId:i.session_id!};
  },
  async authorize(db,raw,a){const i=raw as Input,p=person(a);
   if(id.startsWith('assistant.')){
    const home=await lockPersonalReceiptSpace(db,p.userId);
    if(a.principal.kind!=='user'||home!==await personalAssistantSpace(db,p.userId))throw hidden();
    const source=id==='assistant.thread.create'?str(i.source_id):i.session_id;
    if(source&&!await new PgSessionRepository(db).getWechatPersonalSession(home,p.userId,source))throw hidden();
    if(id==='assistant.thread.link'&&i.project_id)await privateProject(db,p.userId,i.project_id);
    return;
   }
   if(id==='conversation.execution.initialize')await assertDirectInstructionActor(db,a);
   if(a.principal.kind==='agent'){
    if(id==='conversation.execution.initialize')await assertParticipantInstruction(db,a,raw as Parameters<typeof assertParticipantInstruction>[2]);
    const run=(await db.query<{session_id:string|null}>(`SELECT session_id FROM runs WHERE id=$1 AND space_id=$2`,[a.run_id,a.space_id])).rows[0];
    if(!run?.session_id || run.session_id!==i.session_id || a.effective_origin!=='manual')throw hidden();
   }
   if(id==='session.create'){
    if(i.metadata&&(Object.hasOwn(i.metadata,'wechat_personal')||Object.hasOwn(i.metadata,'private_participant')))throw new OperationError('operation_invalid_input',422);
    await lockPlacement(db,a,i.project_id);return;
   }
   if(id==='conversation.execution.initialize'||id==='conversation.execution.attachment.mutate'||id==='conversation.execution.preflight'){
    // Room conversations are reached through their Room audience; direct ones are the person's own.
    if(!await new PgConversationExecutionContextRepository(db as never).getVisibleSession(p,i.session_id!,{excludeWechatPersonal:true}))throw hidden();return;
   }
   if(!await new PgSessionRepository(db as never).getSession(a.space_id,p.userId,i.session_id!))throw hidden();
  },
  async authorizeResult(db,raw,a){
   const out=raw as {space_id?:string;session_id?:string};
   if(id==='conversation.execution.preflight'||id==='session.delete')return;
   if(id.startsWith('assistant.')){
    const user=a.on_behalf_of_user_id!;
    const space=await lockPersonalReceiptSpace(db,user);
    if(!out.session_id||!await new PgSessionRepository(db).getWechatPersonalSession(space,user,out.session_id))throw hidden();
    if(id.startsWith('assistant.transfer.')){
     const result=raw as AssistantPreview;
     const current=await transferScope(db,user,space,result.target);
     if(current.admission!==result.admission)throw hidden();
     if(id==='assistant.transfer.preview'&&(current.revision!==result.revision||!(await db.query(
       "SELECT 1 FROM private_thread_state WHERE session_id=$1 AND preview_id=$2 AND expires_at>clock_timestamp()",
       [result.session_id,result.preview_id])).rowCount))throw hidden();
    }
    return;
   }
   if(out.space_id!==a.space_id)throw hidden();
   if(id==='session.create'||id==='session.message.add'||id==='session.reflect'){if(!await new PgSessionRepository(db as never).getSession(a.space_id,a.on_behalf_of_user_id!,out.session_id!))throw hidden();}
  },
  async execute(db,raw,a){
   const i=raw as Input,p=person(a),sessions=new PgSessionRepository(db as never),base={space_id:a.space_id,session_id:i.session_id!};
   switch(id){
    case 'assistant.thread.link':{
     await lockPersonalAssistant(db,p.userId);
     await db.query(`INSERT INTO private_thread_state(session_id,project_id) VALUES ($1,$2)
       ON CONFLICT(session_id) DO UPDATE SET project_id=excluded.project_id`,[i.session_id,i.project_id]);
     return {session_id:i.session_id};
    }
    case 'assistant.transfer.preview':
    case 'assistant.transfer.send':{
     await lockPersonalAssistant(db,p.userId);
     return transferPrivate(db,config,p.userId,await lockPersonalReceiptSpace(db,p.userId),raw as AssistantTransfer,
       id==='assistant.transfer.send'?i.preview_id as string:undefined);
    }
    case 'assistant.thread.create':{
     await lockPersonalAssistant(db,p.userId);
     const space=await lockPersonalReceiptSpace(db,p.userId);
     const created=await sessions.createSession(space,p.userId,{metadata:{wechat_personal:true,assistant_web_only:true}});
     if(i.source_id)await db.query("INSERT INTO private_thread_state(session_id,source_id) VALUES($1,$2)",[created.id,i.source_id]);
     return {session_id:created.id,created_at:created.created_at};
    }
    case 'session.create':{
     const created=await sessions.createSession(a.space_id,p.userId,{projectFolderId:i.project_id?str(i.project_folder_id):null,projectId:i.project_id??null,title:str(i.title),metadata:i.metadata&&typeof i.metadata==='object'?i.metadata as Record<string,unknown>:null});
     return {id:created.id,space_id:a.space_id,session_id:created.id};
    }
    case 'session.delete':{
     const closing=await archiveDirectSession(db,p,i.session_id!);
     if(!closing)throw hidden();
     return {...base,id:i.session_id!};
    }
    case 'session.message.add':{
     const b=raw as {content:string;input_parts:never[]};
     let message;
     if(b.input_parts.length>0){
      const inputs=new ConversationInputService(db as never,config);
      const prepared=await inputs.prepareMessageParts({spaceId:a.space_id,userId:p.userId,sessionId:i.session_id!,parts:b.input_parts});
      message=await sessions.addMessage(a.space_id,p.userId,i.session_id!,{role:'user',content:b.content});
      if(message)await inputs.attachMessageParts({spaceId:a.space_id,userId:p.userId,sessionId:i.session_id!,messageId:message.id,parts:prepared});
     }else message=await sessions.addMessage(a.space_id,p.userId,i.session_id!,{role:'user',content:b.content});
     if(!message)throw hidden();
     return {...base,id:message.id,message_id:message.id};
    }
    case 'session.reflect':{
     const out=await sessions.reflectSession(a.space_id,p.userId,i.session_id!);
     if(!out)throw hidden();
     return {...base,id:i.session_id!,proposals_created:out.proposals_created};
    }
    case 'conversation.execution.initialize':{
     const {session_id:_session,...request}=raw as Record<string,unknown>;
     await new ConversationExecutionContextService(db, config).initialize(p,i.session_id!,request as never);
     return {...base,id:i.session_id!};
    }
    case 'conversation.execution.attachment.mutate':{
     const {session_id:_session,...mutation}=raw as Record<string,unknown>;
     const out=await new ConversationExecutionContextService(db, config).mutateAttachment(p,i.session_id!,mutation as never);
     return {...base,id:out.attachment.id,attachment_id:out.attachment.id,effective_after_run_id:out.effective_after_run_id};
    }
    case 'conversation.execution.preflight':{
     const {session_id:_session,...request}=raw as Record<string,unknown>;
     return new ConversationExecutionContextService(db, config).preview(p,i.session_id!,request as never);
    }
   }
  },
  ...(id==='session.delete'?{async afterCommit(raw:unknown,a:OperationActor){
   // Host archive after commit; each thread's durable intent is retried on Host reconnect and by the recovery pass.
   const pool=getDbPool(config.databaseUrl!);
   const pending=await pool.query<{id:string;agent_id:string;execution_host_id:string}>(
    `SELECT id,agent_id,execution_host_id FROM host_threads
      WHERE container_kind='direct' AND container_user_id=$1 AND status='closed' AND pending_archive_at IS NOT NULL AND execution_host_id IS NOT NULL
        AND (space_id IS NULL OR space_id=$2)`,[a.on_behalf_of_user_id,a.space_id]);
   for(const thread of pending.rows){
    await sendPendingManagedWorkspaceArchive(pool,thread.id,{hostId:thread.execution_host_id,agentId:thread.agent_id,containerKind:'direct',containerId:a.on_behalf_of_user_id!}).catch(()=>undefined);
   }
   // A Project direct conversation is its own Conversation container: its threads archive under the Session.
   const sessionId=(raw as Input).session_id!;
   const conversation=await pool.query<{id:string;agent_id:string;execution_host_id:string}>(
    `SELECT thread.id,thread.agent_id,thread.execution_host_id FROM host_threads thread
      JOIN sessions s ON s.id=thread.session_id AND s.space_id=thread.space_id
      WHERE thread.container_kind='conversation' AND thread.session_id=$1 AND thread.space_id=$2 AND s.user_id=$3 AND s.room_id IS NULL
        AND thread.status='closed' AND thread.pending_archive_at IS NOT NULL AND thread.execution_host_id IS NOT NULL AND thread.agent_id IS NOT NULL
      ORDER BY thread.archive_generation NULLS FIRST`,[sessionId,a.space_id,a.on_behalf_of_user_id]);
   for(const thread of conversation.rows){
    await sendPendingManagedWorkspaceArchive(pool,thread.id,{hostId:thread.execution_host_id,agentId:thread.agent_id,containerKind:'conversation',containerId:sessionId}).catch(()=>undefined);
   }
  }}:{}),
  classifyError(e){
   if(id.startsWith('assistant.transfer.')){
    const refusal=classifyRoomRefusal(e);
    if(!refusal)return undefined;
    // Cached failures outlive Room standing. Never cache destination details
    // in a personal receipt, even when the ordinary Room can show them.
    const busy=isTurnTaken(e)||isConversationTurnInProgressError(e);
    const status=refusal.httpStatus===429?429:refusal.httpStatus===409?409:422;
    return new OperationRefusal(status,'sessions','Room transfer refused',{code:busy?'conversation_turn_in_progress':'transfer_refused'});
   }
   if(e instanceof ConversationInputError||e instanceof HostDispatchRefusal||(e instanceof ConversationExecutionContextError&&[409,422].includes(e.statusCode)))return markedRefusal(e,'sessions');
   return undefined;
  },
 }));
}
