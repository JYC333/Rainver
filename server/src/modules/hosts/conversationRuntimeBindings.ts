import { canSwitchRetainedSessionModel } from "../runs/retainedModelSwitch.js";
import { clearRetainedContext } from "../agents/personalModelSources.js";
import {randomUUID} from 'node:crypto';
import {withQueryableTransaction,HttpError,type Queryable} from '../routeUtils/common.js';
import {ConversationTurnInProgressError,PgConversationRuntimeSessionRepository} from '../sessions/conversationRuntimeSessionRepository.js';
import {PgConversationExecutionContextRepository} from '../sessions/executionContextRepository.js';
import {profileForConversationWorkspace,runtimeAvailability} from '../sessions/executionRuntimeAvailability.js';
export {profileForConversationWorkspace} from '../sessions/executionRuntimeAvailability.js';
import type {ResolvedConversationBackend} from '../sessions/conversationBackendRepository.js';
import {PgSessionRepository} from '../sessions/repository.js';
import {PgHostThreadRepository} from './threadRepository.js';
import type {ConversationBackendIdentity} from '@rainver/protocol';
import {conversationBackendState,sameBackend} from '../sessions/conversationBackendChange.js';

/**
 * Adopt an explicit edit of the bound Profile's CLI for future turns only. Reads
 * do not migrate; admission uses the same conversation lock as dispatch.
 *
 * Which account or Provider pays is frozen apart from that: an ordinary turn
 * never moves a conversation to another backend. `confirmed` is a person's
 * switch to the backend they were shown, and the only way there besides a new
 * conversation.
 */
export async function rebindConversationRuntime(db:Queryable,input:{spaceId:string;userId:string;sessionId:string;agentId:string;requestedProfileId?:string|null;confirmed?:ConversationBackendIdentity}){
 return withQueryableTransaction(db,async tx=>{
  await new PgConversationRuntimeSessionRepository(tx).lockConversation(input.spaceId,input.sessionId);
  const repository=new PgConversationExecutionContextRepository(tx),identity={spaceId:input.spaceId,userId:input.userId},{confirmed}=input;
  const unavailable=(message:string)=>{if(confirmed)throw new HttpError(409,message);};
  const existingContext=await repository.getContext(input.spaceId,input.sessionId);
  if(existingContext?.state!=='initialized')return unavailable('This Conversation has not started; its first turn already uses the Agent\'s current backend');
  const binding=await repository.getBinding(input.spaceId,input.sessionId,input.agentId);
  if(!binding||(input.requestedProfileId&&input.requestedProfileId!==binding.runtime_profile_id))return unavailable('The Agent runtime of this Conversation changed. Refresh and try again');
  await tx.query('SELECT id FROM agent_runtime_profiles WHERE id=$1 AND space_id=$2 AND agent_id=$3 FOR SHARE',[binding.runtime_profile_id,input.spaceId,input.agentId]);
  const profile=await repository.getRuntimeProfile(input.spaceId,input.agentId,binding.runtime_profile_id);
  const state=await conversationBackendState(tx,input);
  const threads=new PgHostThreadRepository(tx),own=await threads.getForConversationAgent(input.spaceId,input.sessionId,input.agentId);
  // Only a switch reaches the thread a person's direct chats with one Agent share.
  const thread=own??(confirmed?await threads.getForDirect(input.agentId,input.userId):null);
  if(!profile?.enabled||!state||!thread)return unavailable('This Conversation no longer has a runtime to switch; start a new Conversation');
  await tx.query('SELECT id FROM host_threads WHERE id=$1 FOR UPDATE',[thread.id]);
  const cliChanged=profile.runtime_key!==thread.runtime_key,copyChanged=cliChanged||profile.runtime_installation!==thread.runtime_installation;
  if(confirmed){
   if(!sameBackend(confirmed,state.current))throw new HttpError(409,'The Agent\'s backend changed after it was shown here. Refresh and confirm again');
   if(!state.changed)return;
   if(!state.provider_usable)throw new HttpError(409,'The Agent\'s current model Provider is not available to you in this Space');
   if(!own&&copyChanged)throw new HttpError(409,'The Agent\'s CLI changed as well; start a new Conversation to use it');
  }else{
   if(!copyChanged)return;
   if(cliChanged&&state.changed)
    throw new HttpError(409,'This Agent now uses another CLI with a different model backend. Switch its backend in this Conversation\'s model settings, or start a new Conversation');
  }
  const session=await repository.getVisibleSession(identity,input.sessionId,{forUpdate:true});
  if(!session||!await repository.canAgentParticipate(session,input.agentId,input.userId))throw new HttpError(403,'Conversation Agent is unavailable');
  const context=await repository.lockDraft(session);
  const pinnedProfile=profileForConversationWorkspace(profile,thread,context);
  if(!pinnedProfile)throw new HttpError(409,'Runtime changes must retain the Conversation Host and Primary Workspace');
  const host=(await repository.listHosts(input.userId)).find(h=>h.id===context.execution_host_id)??null;
  const location=context.primary_workspace_location_id?(await repository.listProjectLocations(input.spaceId,session.project_id)).find(l=>l.id===context.primary_workspace_location_id)??null:null;
  const availability=runtimeAvailability(confirmed||cliChanged?pinnedProfile:{...pinnedProfile,backend_mode:state.pinned.backend_mode},host,location,{allowStaleLocation:true});
  if(!availability.usable)throw new HttpError(409,availability.reason??'Selected runtime is unavailable');
  const active=await tx.query(`SELECT 1 FROM runs WHERE (host_task_thread_id=$1 OR ($2 AND space_id=$3 AND session_id=$4 AND agent_id=$5))
    AND status IN ('queued','running','cancelling','waiting_for_review','waiting_for_dependency') LIMIT 1`,[thread.id,!!confirmed,input.spaceId,input.sessionId,input.agentId]);
  if(thread.dispatch_lock_id||context.dispatch_lock_id||active.rowCount)throw new HttpError(409,'The current Run must settle before switching its runtime');
  let next=thread;
  if(copyChanged){
   if(!await threads.closeForRuntimeReplacement(thread.id))throw new HttpError(409,'The current Run must settle before switching its runtime');
   next=await threads.getOrCreateForConversationAgent({executionHostId:thread.execution_host_id!,workspaceMode:thread.workspace_mode,workspaceLocationId:thread.workspace_location_id,
    spaceId:input.spaceId,sessionId:input.sessionId,agentId:input.agentId,runtimeKey:profile.runtime_key,runtimeInstallation:profile.runtime_installation!,createdByUserId:input.userId});
   // Physical workspace identity survives the runtime session replacement.
   await tx.query('UPDATE host_threads SET execution_workspace_json=(SELECT execution_workspace_json FROM host_threads WHERE id=$2) WHERE id=$1',[next.id,thread.id]);
  }else if(own){
   // The vendor session belongs to the old backend's state directory and account.
   await threads.resetConversationAgent(thread.id);
  }else if(thread.last_session_id===input.sessionId)await threads.resetDirectAgent(input.agentId,input.userId);
  // Another copy of the same CLI keeps the frozen backend; another CLI cannot use it.
  if(confirmed||cliChanged||!state.changed)await repository.bindRuntime({...input,profileId:profile.id});
  if(cliChanged)await tx.query("UPDATE session_conversation_backends SET session_config_json='[]'::jsonb WHERE space_id=$1 AND session_id=$2 AND agent_id=$3",[input.spaceId,input.sessionId,input.agentId]);
  // The model was one of the old backend's. Other options, such as the approval mode, stay as the person set them.
  else if(confirmed)await tx.query(`UPDATE session_conversation_backends SET session_config_json=jsonb_path_query_array(session_config_json,'$[*] ? (@.category != "model" || @.category == null)')
    WHERE space_id=$1 AND session_id=$2 AND agent_id=$3 AND session_config_json IS NOT NULL`,[input.spaceId,input.sessionId,input.agentId]);
  const backendLabel=state.current.backend_mode==='model_provider'?'its model Provider':"the CLI's own account";
  await new PgSessionRepository(tx).addExecutionSystemEvent(input.spaceId,input.userId,input.sessionId,{
   event:'execution_agent_runtime_changed',eventKey:`execution_runtime_changed:${randomUUID()}`,
   content:`Agent ${profile.agent_name} switched to ${confirmed&&!copyChanged?backendLabel:`${profile.runtime_key} (${profile.runtime_installation})`}. A new CLI session will continue this Conversation; existing files and history are preserved.`,
   details:{agent_id:input.agentId,runtime_profile_id:profile.id,previous_thread_id:thread.id,host_thread_id:next.id,runtime_key:profile.runtime_key,runtime_installation:profile.runtime_installation,
    ...(confirmed?{backend_mode:state.current.backend_mode}:{})},
  });
 });
}

/**
 * Reconcile the execution thread for an admitted, claimed WeChat personal turn.
 * Keep the Session and its messages on the control plane. Never carry a
 * vendor session or managed workspace between Hosts.
 */
export async function reconcileWechatPersonalRuntime(db: Queryable, input: {
  spaceId: string; sessionId: string; agentId: string;
  backend: ResolvedConversationBackend;
  backendChanged: boolean;
  requestedModel: string;
}) {
  const { spaceId, sessionId, agentId, backend } = input;
  if (!backend.execution_host_id || backend.workspace_mode !== 'managed' || backend.workspace_location_id) {
    throw new HttpError(409, 'WeChat personal chat requires a managed Host backend');
  }
  const threads = new PgHostThreadRepository(db);
  const thread = await threads.getForConversationAgent(spaceId, sessionId, agentId);
  if (thread && (input.backendChanged || thread.execution_host_id !== backend.execution_host_id
    || thread.runtime_key !== backend.runtime_key || thread.runtime_installation !== backend.runtime_installation
    || thread.workspace_mode !== backend.workspace_mode || thread.workspace_location_id !== backend.workspace_location_id)) {
    if (!await threads.closeForRuntimeReplacement(thread.id)) throw new ConversationTurnInProgressError();
    // The new session starts with nothing retained: the received list starts empty with it.
    await clearRetainedContext(db, sessionId);
  } else if (thread?.runtime_key === "opencode" && thread.vendor_session_id && thread.last_run_id) {
    const last = (await db.query<{ model: string | null; unavailable: boolean }>(
      `SELECT COALESCE(model_override_json->>'wechat_reply_model_evidence', (
          SELECT option->>'value' FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(model_override_json->'acp_session_config')='array'
              THEN model_override_json->'acp_session_config' ELSE '[]'::jsonb END
          ) option WHERE option->>'category'='model' LIMIT 1
        )) AS model,
        error_json->>'error_text' = 'OpenCode ACP did not advertise the selected WeChat reply model' AS unavailable
        FROM runs WHERE id=$1 AND space_id=$2 AND model_override_json->'wechat_personal_reply'='true'::jsonb`,
      [thread.last_run_id, spaceId],
    )).rows[0];
    if (last?.unavailable || (last?.model && last.model !== input.requestedModel
      && !await canSwitchRetainedSessionModel(db, thread.id, thread.vendor_session_id))) {
      // This turn already owns the conversation claim. Retire only its settled
      // vendor session; fresh dispatch loads history from the Rainver Session.
      if (thread.dispatch_lock_id || !await threads.resetConversationAgent(thread.id, thread.vendor_session_id)) {
        throw new ConversationTurnInProgressError();
      }
      await clearRetainedContext(db, sessionId);
    }
  }
  await new PgConversationExecutionContextRepository(db).moveWechatPersonalManagedHost(spaceId, sessionId, backend.execution_host_id);
}
