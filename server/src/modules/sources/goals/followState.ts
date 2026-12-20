import {canWriteProject} from '../../projects/access.js';
import {retryableNativeCollection} from './collectionRetry.js';
import { goalFollowFacts, type FollowFacts, type BindingRow } from './followFacts.js';
import type {SourceGoalExecutionProgress,SourceGoalFollowState} from '@rainver/protocol';
import type {Queryable} from '../../routeUtils/common.js';
import {goalSourceRow,goalSourceFingerprint,type GoalSourceRow,type GoalRow} from './access.js';
import {canRestoreGoalChannel} from './channelRestoration.js';
import {channelTopicFollowState} from './channelFollowState.js';
import {isChannelTopic} from '../sourceConnectionScheduler.js';
/** Errors that mean "an authorization or setup decision is needed", which must
 * never be shown as "no new items" or as an ordinary transient failure. */
const PERMISSION_ERRORS=new Set(['source_unavailable','source_authority_revoked','source_credential_decision_required','source_credential_policy_disabled','source_native_context_refused','source_search_path_confirmation_required','source_scope_changed','source_policy_disabled','source_permission_denied']);
/** A usage limit was reached: the owner raises it or waits; nobody's permission is missing. */
const BUDGET_ERRORS=new Set(['source_native_budget_exhausted','source_goal_exploration_budget_exhausted']);
/** Execution setup is incomplete or changed (Agent route, runtime safety): not a Source permission. */
const SETUP_ERRORS=new Set(['source_goal_execution_setup_required','source_native_safety_unavailable','source_native_route_changed']);
/** The Source's authorized state changed since the binding was confirmed (see reconfirm.ts). */
const CHANGED_ERRORS=new Set(['source_authority_revoked','source_scope_changed']);
type Attention='source_changed'|'access'|'budget'|'setup';
/** A failed check that ended before the binding was (re)confirmed is history, not its current state. */
const confirmedSince=(b:BindingRow,endedAt:string|Date|null)=>!!b.fixture_json?.confirmed_at&&!!endedAt&&Date.parse(b.fixture_json.confirmed_at)>new Date(endedAt).getTime();
type GoalWithFollow=GoalRow&{follow_json?:{last_error?:string|null}|null};
/** Read-only projection over canonical goal, binding, collection-audit, Run,
 * scheduler and membership rows. It is not a second state machine. */
/** `unavailable` are Source connections the viewer may no longer read; they
 * stay in the projection as needs_permission without exposing their content. */
export async function goalFollowState(db:Queryable,g:GoalWithFollow,explore:SourceGoalExecutionProgress|null,unavailable:ReadonlySet<string>=new Set(),viewerId=g.owner_user_id, page?:{facts:FollowFacts|undefined;sources:ReadonlyMap<string,GoalSourceRow>;canWrite?:boolean}):Promise<SourceGoalFollowState>{
 const following=!!g.follow_json||g.status==='running'||!!g.active_version_id;
 const intent=g.status==='deleted'?'deleted':g.status==='paused'?'paused':following?'following':'unconfirmed';
 const facts=page?page.facts:(await goalFollowFacts(db,g.space_id,[{id:g.id,unavailable:[...unavailable]}],viewerId)).get(g.id);
 if(!facts)throw new Error("Goal follow state unavailable");
 // A channel topic's collections are its Channel's scans, not goal collection audits.
 if(isChannelTopic(g)&&facts.channel)return channelTopicFollowState(g,facts,facts.channel);
 const {bindings,counts,flight,schedule}=facts;
 const latest=new Map(facts.latest.map(row=>[row.binding_id,row]));
 const owner=viewerId===g.owner_user_id?'you' as const:'topic_owner' as const;
 /** What a stopped source waits for and who can resolve it; same projection for the list and the detail. */
 const attentionOf=(b:BindingRow,error:string|null,current:GoalSourceRow|undefined):{attention:Attention|null;resolvable_by:'you'|'topic_owner'|'source_owner'|null}=>{
  if(!error)return {attention:null,resolvable_by:null};
  if(unavailable.has(b.source_connection_id))return {attention:'access',resolvable_by:'source_owner'};
  if(error==='source_goal_source_inactive'){const restore=canRestoreGoalChannel(g,b,current);return {attention:restore?'source_changed':'access',resolvable_by:restore?owner:'source_owner'};}
  if(BUDGET_ERRORS.has(error))return {attention:'budget',resolvable_by:owner};
  if(SETUP_ERRORS.has(error))return {attention:'setup',resolvable_by:owner};
  if(CHANGED_ERRORS.has(error)&&b.status==='paused'){
   // Source changed (still the topic owner's Source, in its Project): the topic owner confirms the new state.
   // Otherwise its owner or access changed, which this topic cannot resolve.
   const row=current;
   if(canRestoreGoalChannel(g,b,row))return {attention:'source_changed',resolvable_by:owner};
   // Only an active Source and channel can be confirmed (the confirmation runs activation's gates); archived or paused is access.
   // A Source changed back to its confirmed state stays confirmable too: the binding is still paused and only the owner resumes it.
   if(row&&row.status==='active'&&row.channel_status==='active'&&row.owner_user_id===g.owner_user_id&&row.project_id===g.project_id)return {attention:'source_changed',resolvable_by:owner};
   return {attention:'access',resolvable_by:'source_owner'};
  }
  if(PERMISSION_ERRORS.has(error))return {attention:'access',resolvable_by:owner};
  return {attention:null,resolvable_by:null};
 };
 const mayRetry=viewerId===g.owner_user_id&&g.status==='running'&&(!g.project_id||(page?.canWrite??await canWriteProject(db,g.space_id,g.project_id,viewerId)));
 const sources=await Promise.all(bindings.map(async b=>{
  const last=latest.get(b.id);
  const current=unavailable.has(b.source_connection_id)?undefined:page?page.sources.get(b.spec_json.source_channel_id):await goalSourceRow(db,g.space_id,b.spec_json);
  const recorded=b.fixture_json?.collection_error??b.fixture_json?.repair_block_reason??(last&&last.status!=='succeeded'&&last.status!=='insufficient'&&!confirmedSince(b,last.ended_at)?last.error:null)??null;
  const inactive=current&&(current.status!=='active'||current.channel_status!=='active');
  const error=unavailable.has(b.source_connection_id)?'source_unavailable':inactive&&(!recorded||!CHANGED_ERRORS.has(recorded))?'source_goal_source_inactive':recorded;
  // Excluded for this follow by its owner or Agent (sourcePreferences.ts): not collected, not a failure.
  if((b as {excluded?:boolean}).excluded)return {retryable:false,binding_id:b.id,source_connection_id:b.source_connection_id,status:b.status,health:'stopped' as const,error:'source_goal_source_excluded',failures:b.failures,last_success_at:b.last_success_at?new Date(b.last_success_at).toISOString():null,retry_at:null,attention:null,resolvable_by:null} as SourceGoalFollowState['sources'][number];
  const {attention,resolvable_by}=attentionOf(b,error,current);
  const health=attention==='source_changed'||attention==='access'?'needs_permission':b.status==='collecting'?'collecting':b.status==='active'?'ok':b.status==='cooldown'?'backoff':['repair_required','repairing'].includes(b.status)?'failing':b.status==='paused'?(error?'failing':'stopped'):'failing';
  return {retryable:mayRetry&&!attention&&!!current&&b.fixture_json?.authority_sha256===goalSourceFingerprint(current)&&retryableNativeCollection(b),binding_id:b.id,source_connection_id:b.source_connection_id,status:b.status,health,error,failures:b.failures,last_success_at:b.last_success_at?new Date(b.last_success_at).toISOString():null,retry_at:b.retry_at?new Date(b.retry_at).toISOString():null,attention,resolvable_by} as SourceGoalFollowState['sources'][number];}));
 const counted=sources.filter(s=>s.error!=='source_goal_source_excluded');
 const health:SourceGoalFollowState['health']=!counted.length?'unknown':counted.some(s=>s.health==='needs_permission')?'needs_permission':counted.every(s=>['ok','collecting'].includes(s.health))?'ok':counted.some(s=>['ok','collecting'].includes(s.health))?'partial':'failing';
 const bindingIds = new Set(bindings.map(binding => binding.id));
 const checks = [...latest.values()].filter(check => bindingIds.has(check.binding_id));
 const inFlight=flight.queued+flight.running;
 let created = 0;
 let changed = 0;
 let failed = 0;
 let latestAt: number | null = null;
 for (const check of checks) {
  created += check.created;
  changed += check.changed ?? 0;
  if (check.status === 'failed' || check.status === 'interrupted') failed += 1;
  const checkedAt = check.ended_at ? new Date(check.ended_at).getTime() : 0;
  if (latestAt === null || checkedAt > latestAt) latestAt = checkedAt;
 }
 const last_outcome:SourceGoalFollowState['results']['last_outcome']=!checks.length?'never':created+changed>0?(failed?'partial':'new_items'):failed===checks.length?'failed':failed?'partial':'no_new';
 let lastSuccess: string | null = null;
 for (const {last_success_at: succeededAt} of sources) {
  if (succeededAt && (lastSuccess === null || succeededAt > lastSuccess)) lastSuccess = succeededAt;
 }
 const everSucceeded = lastSuccess !== null;
 const preparing=intent==='following'&&!g.active_version_id;
 // A usage limit or incomplete setup that no healthy source offsets blocks the topic, before or after its first check.
 const decisionBlocked=sources.some(s=>s.attention==='budget'||s.attention==='setup')&&!sources.some(s=>['ok','collecting'].includes(s.health));
 const blocked_reason=preparing?(g.follow_json?.last_error??(explore&&['failed','cancelled'].includes(explore.phase)?'source_goal_preparation_failed':explore?.phase==='needs_information'?'source_goal_needs_information':null)):health==='needs_permission'?sources.find(s=>s.health==='needs_permission')?.error??null:health==='failing'||decisionBlocked?sources.find(s=>s.attention==='budget'||s.attention==='setup')?.error??null:null;
 const phase:SourceGoalFollowState['phase']=intent==='deleted'||intent==='paused'?'stopped':intent==='unconfirmed'?'none'
  :preparing?(explore?.phase==='waiting_for_approval'?'waiting_for_permission':blocked_reason?'blocked':'preparing')
  :health==='needs_permission'?'waiting_for_permission':decisionBlocked?'blocked':inFlight>0?(everSucceeded?'checking':'first_collection'):!everSucceeded&&schedule?.status==='active'?'first_collection':health==='failing'?'blocked':'scheduled';
 return {intent,collections:{queued:flight.queued,running:flight.running},pending_adjustment:!!g.active_version_id&&!!g.current_version_id&&g.current_version_id!==g.active_version_id,phase,blocked_reason,health,sources,
  results:{items_total:counts.total,important_total:counts.important,unjudged_total:counts.unjudged,not_selected_total:counts.not_selected,judgment_failed_total:counts.judgment_failed,baseline_total:counts.baseline,new_publication_total:counts.new_publication,evidenced_change_total:counts.evidenced_change,unknown_freshness_total:counts.unknown_freshness,changes_total:counts.changes,last_outcome,last_new_items:checks.length?created:null,last_new_changes:checks.length?changed:null,last_checked_at:latestAt===null?null:new Date(latestAt).toISOString(),last_success_at:lastSuccess,next_check_at:schedule?.status==='active'&&schedule.next_run_at?new Date(schedule.next_run_at).toISOString():null}};
}
