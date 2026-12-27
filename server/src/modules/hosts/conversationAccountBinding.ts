import {randomUUID} from 'node:crypto';
import {withQueryableTransaction,HttpError,type Queryable} from '../routeUtils/common.js';
import {PgConversationRuntimeSessionRepository} from '../sessions/conversationRuntimeSessionRepository.js';
import {PgConversationExecutionContextRepository} from '../sessions/executionContextRepository.js';
import {profileForConversationWorkspace,runtimeAvailability} from '../sessions/executionRuntimeAvailability.js';
import {addExecutionSystemEvent} from '../sessions/executionSystemEvent.js';
import {installationName} from './capabilities.js';
import {PgHostThreadRepository,type HostThread} from './threadRepository.js';
import {cacheIsWarm,conversationModel,decideAccount,loadAccountStates,namedAccountModel,promptCacheTtl} from './accountSelection.js';
import {accountRef,chosenInstallation,contextResetAt,effectiveAccountChoice,installationOfAccount,type ConversationAgent} from '../sessions/accountChoice.js';
import {latestConversationSummary} from '../agentGroups/conversationSummaryRead.js';
import type {CliAutoAccountChoice,ConversationBackendIdentity} from '@rainver/protocol';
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
export async function rebindConversationRuntime(db:Queryable,input:{spaceId:string;userId:string;sessionId:string;agentId:string;requestedProfileId?:string|null;confirmed?:ConversationBackendIdentity;
 /** A turn is about to start: automatic account choice may move the conversation now, and only now. */
 turn?:true;
 /** The model asked for this turn alone, by id or name. */
 model?:string}){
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
  const cliChanged=profile.runtime_key!==thread.runtime_key;
  const target={spaceId:input.spaceId,sessionId:input.sessionId,agentId:input.agentId};
  const {choice}=own?await effectiveAccountChoice(tx,{...target,hostId:thread.execution_host_id!,runtimeKey:thread.runtime_key}):{choice:null};
  let installation=chosenInstallation(profile,thread,choice)!;
  const automatic=input.turn&&!confirmed&&!cliChanged&&choice?.mode==='auto'&&state.pinned.backend_mode==='runtime_native'
   ?await automaticInstallation(tx,{...target,thread,installation,choice,model:input.model}):null;
  if(automatic)installation=automatic.installation;
  const copyChanged=cliChanged||installation!==thread.runtime_installation;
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
  const pinnedProfile=profileForConversationWorkspace({...profile,runtime_installation:installation},thread,context);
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
   next=await openAccountThread(tx,threads,{...target,thread,runtimeKey:profile.runtime_key,installation,userId:input.userId,reopen:!confirmed&&!cliChanged});
   // Physical workspace identity survives the runtime session replacement.
   await tx.query('UPDATE host_threads SET execution_workspace_json=(SELECT execution_workspace_json FROM host_threads WHERE id=$2) WHERE id=$1',[next.id,thread.id]);
  }else if(own){
   // The vendor session belongs to the old backend's state directory and account.
   await threads.resetConversationAgent(thread.id);
  }else if(thread.last_session_id===input.sessionId)await threads.resetDirectAgent(input.agentId,input.userId);
  // Another copy of the same CLI keeps the frozen backend; another CLI cannot use it.
  if(confirmed||cliChanged||!state.changed)await repository.bindRuntime({...input,profileId:profile.id});
  if(cliChanged)await tx.query("UPDATE session_conversation_backends SET session_config_json='[]'::jsonb,clone_config_json=NULL WHERE space_id=$1 AND session_id=$2 AND agent_id=$3",[input.spaceId,input.sessionId,input.agentId]);
  // The model was one of the old backend's. Other options, such as the approval mode, stay as the person set them.
  else if(confirmed)await tx.query(`UPDATE session_conversation_backends SET session_config_json=jsonb_path_query_array(session_config_json,'$[*] ? (@.category != "model" || @.category == null)'),clone_config_json=NULL
    WHERE space_id=$1 AND session_id=$2 AND agent_id=$3`,[input.spaceId,input.sessionId,input.agentId]);
  // Nothing has been said on the earlier account, or the person asked for a change every turn: there is nothing to announce.
  if(automatic&&(!thread.last_run_id||choice?.mode==='auto'&&choice.strategy==='rotate'))return;
  const backendLabel=state.current.backend_mode==='model_provider'?'its model Provider':"the CLI's own account";
  await addExecutionSystemEvent(tx,input.spaceId,input.userId,input.sessionId,{
   event:'execution_agent_runtime_changed',eventKey:`execution_runtime_changed:${randomUUID()}`,
   content:`Agent ${profile.agent_name} switched to ${confirmed&&!copyChanged?backendLabel:`${profile.runtime_key} (${installationName(host?.capabilities_json,profile.runtime_key,installation)})`}. ${next.vendor_session_id?'Its earlier CLI session there will continue this Conversation':'A new CLI session will continue this Conversation'}; existing files and history are preserved.`,
   details:{agent_id:input.agentId,runtime_profile_id:profile.id,previous_thread_id:thread.id,host_thread_id:next.id,runtime_key:profile.runtime_key,runtime_installation:installation,...(automatic?{automatic_account:true}:{}),
    ...(confirmed?{backend_mode:state.current.backend_mode}:{})},
  });
 });
}

/**
 * The account automatic choice gives the turn about to start; null when the
 * conversation stays. Work still under way keeps its account: an automatic
 * move is never worth refusing a message for.
 */
async function automaticInstallation(tx:Queryable,input:ConversationAgent&{thread:HostThread;installation:string;choice:CliAutoAccountChoice;model?:string}):Promise<{installation:string}|null>{
 const {thread,choice}=input;
 if(thread.dispatch_lock_id||!thread.execution_host_id)return null;
 const active=await tx.query(`SELECT 1 FROM runs WHERE host_task_thread_id=$1
   AND status IN ('queued','running','cancelling','waiting_for_review','waiting_for_dependency') LIMIT 1`,[thread.id]);
 if(active.rowCount)return null;
 const capabilities=(await tx.query<{capabilities_json:unknown}>('SELECT capabilities_json FROM hosts WHERE id=$1',[thread.execution_host_id])).rows[0]?.capabilities_json;
 const now=new Date();
 const runtimeDefault=input.model?.trim().toLowerCase()==='default';
 const asked=input.model===undefined||runtimeDefault?null:namedAccountModel(capabilities,thread.runtime_key,input.installation,choice.accounts,input.model);
 const accounts=await loadAccountStates(tx,{target:input,hostId:thread.execution_host_id,runtimeKey:thread.runtime_key,installation:input.installation,capabilities,now,
  ...asked?{model:asked,chosen:asked}:{...await conversationModel(tx,input,capabilities,thread.runtime_key,input.installation),
   // Every account can run its own default, whatever the conversation has saved.
   ...runtimeDefault?{chosen:null}:{}}});
 const current=accountRef(input.installation);
 const lastRun=accounts.find(account=>account.ref===current)?.last_used_at??null;
 const warm=Boolean(thread.vendor_session_id)&&cacheIsWarm(lastRun,await promptCacheTtl(tx,thread.runtime_key,thread.execution_host_id),now);
 const next=decideAccount({choice,accounts,current,warm});
 return next===current?null:{installation:installationOfAccount(input.installation,next)};
}

/**
 * The thread a conversation continues on after leaving another: the session it
 * left on that account, or a new one. A left session whose cache has cooled
 * is not worth buying again when a later summary can open a new one.
 */
export async function openAccountThread(tx:Queryable,threads:PgHostThreadRepository,input:ConversationAgent&{thread:HostThread;runtimeKey:string;installation:string;userId:string;reopen:boolean}):Promise<HostThread>{
 const {thread}=input,hostId=thread.execution_host_id!;
 if(input.reopen){
  const since=await contextResetAt(tx,input);
  const summary=await latestConversationSummary(tx,input,since);
  const left=(await tx.query<{ended_at:Date|null}>(`SELECT max(COALESCE(run.ended_at,run.updated_at)) AS ended_at FROM host_threads t JOIN runs run ON run.id=t.last_run_id
    WHERE t.space_id=$1 AND t.session_id=$2 AND t.agent_id=$3 AND t.runtime_key=$4 AND t.runtime_installation=$5 AND t.delegation_id IS NULL AND t.status='closed'`,
   [input.spaceId,input.sessionId,input.agentId,input.runtimeKey,input.installation])).rows[0]?.ended_at??null;
  const superseded=summary&&left&&Date.parse(summary.created_at)>left.getTime()&&!cacheIsWarm(left,await promptCacheTtl(tx,input.runtimeKey,hostId),new Date());
  const reopened=superseded?null:await threads.reopenForAccount({...input,hostId,since});
  if(reopened)return reopened;
 }
 return threads.getOrCreateForConversationAgent({executionHostId:hostId,workspaceMode:thread.workspace_mode,workspaceLocationId:thread.workspace_location_id,
  spaceId:input.spaceId,sessionId:input.sessionId,agentId:input.agentId,runtimeKey:input.runtimeKey,runtimeInstallation:input.installation,createdByUserId:input.userId});
}
