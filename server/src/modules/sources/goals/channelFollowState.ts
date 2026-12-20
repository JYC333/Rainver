import type {SourceGoalFollowState} from '@rainver/protocol';
import type {ChannelCollectionFacts,FollowFacts} from './followFacts.js';

/** A due slot refused because the topic owner may no longer collect this Source (`channelTopics.ts`). */
const AUTHORITY_REFUSALS=new Set(['source_authority_revoked','source_policy_refused']);
const iso=(value:string|null|undefined)=>value?new Date(value).toISOString():null;

/**
 * Follow state of a channel topic (`isChannelTopic`), projected from its Channel's own scans and links rather than
 * goal collection audits, which it has none of. Read-only, like `goalFollowState`:
 *
 * - paused (its Channel paused, or the topic held paused: `blocked_reason` is the hold's reason) → `stopped`;
 * - the last due slot refused for authority → `waiting_for_permission`; refused otherwise, or the Source inactive →
 *   `blocked` (checked again at its next slot);
 * - a scan pending/running → `checking` (`first_collection` before any success);
 * - otherwise `scheduled`, with the latest finished scan as `failed`, `new_items` (items it linked to the Channel that the
 *   viewer reads) or `no_new`, and the tick's next time.
 *
 * No judgment is made up: every member is `unjudged`, `unknown_freshness` (`membership.ts`).
 */
export function channelTopicFollowState(g:{status:string},facts:FollowFacts,channel:ChannelCollectionFacts):SourceGoalFollowState{
 const intent=g.status==='deleted'?'deleted':g.status==='paused'?'paused':'following';
 const {counts,schedule}=facts;
 const lastSuccess=iso(channel.last_success_at);
 // A refusal a later successful scan (a manual Check passing the same gates) has superseded is history.
 const refused=channel.blocked_reason&&!(lastSuccess&&channel.blocked_at&&Date.parse(lastSuccess)>Date.parse(channel.blocked_at))?channel.blocked_reason:null;
 const permission=!!refused&&AUTHORITY_REFUSALS.has(refused);
 const inactive=channel.connection_deleted||channel.connection_status!=='active'||channel.channel_status==='archived';
 const latest=channel.latest;
 const health:SourceGoalFollowState['health']=permission?'needs_permission':refused||inactive?'failing':!latest?'unknown':latest.status==='failed'?'failing':'ok';
 const inFlight=channel.queued+channel.running;
 const everSucceeded=!!lastSuccess||counts.total>0;
 const due=schedule?.status==='active'&&!!schedule.next_run_at;
 const blocked_reason=intent==='paused'?channel.hold_reason:refused??(inactive?'source_goal_source_inactive':null);
 // Excluded for this topic by its owner: not collected and not a failure, as for a planned topic's excluded Source.
 if(channel.excluded&&intent==='following'){
  return {intent,collector:'channel',collections:{queued:channel.queued,running:channel.running},pending_adjustment:false,phase:'stopped',blocked_reason:'source_goal_source_excluded',health:'unknown',
   sources:[{binding_id:channel.channel_id,source_connection_id:channel.source_connection_id,status:channel.channel_status,health:'stopped',error:'source_goal_source_excluded',failures:0,last_success_at:lastSuccess,retry_at:null,retryable:false,attention:null,resolvable_by:null}],
   results:channelResults(counts,latest,lastSuccess,null)};
 }
 const phase:SourceGoalFollowState['phase']=intent!=='following'?'stopped':permission?'waiting_for_permission':refused||inactive?'blocked'
  :inFlight>0?(everSucceeded?'checking':'first_collection'):!everSucceeded&&due?'first_collection':'scheduled';
 // Its one Source is the Channel itself (`binding_id` is the Channel's id: a channel topic has no goal binding).
 const source:SourceGoalFollowState['sources'][number]={binding_id:channel.channel_id,source_connection_id:channel.source_connection_id,status:channel.channel_status,
  health:intent==='paused'?'stopped':permission?'needs_permission':health==='unknown'?(inFlight>0?'collecting':'ok'):health==='failing'?'failing':inFlight>0?'collecting':'ok',
  error:refused??(inactive?'source_goal_source_inactive':latest?.status==='failed'?latest.error:null),failures:latest?.status==='failed'?1:0,
  last_success_at:lastSuccess,retry_at:null,retryable:false,attention:permission?'access':null,resolvable_by:permission?'you':null};
 return {intent,collector:'channel',collections:{queued:channel.queued,running:channel.running},pending_adjustment:false,phase,blocked_reason,health,sources:[source],
  results:channelResults(counts,latest,lastSuccess,intent==='following'&&due?iso(schedule!.next_run_at):null)};
}
function channelResults(counts:FollowFacts['counts'],latest:ChannelCollectionFacts['latest'],lastSuccess:string|null,next:string|null):SourceGoalFollowState['results']{
 return {items_total:counts.total,important_total:counts.important,unjudged_total:counts.unjudged,not_selected_total:counts.not_selected,judgment_failed_total:counts.judgment_failed,
  baseline_total:counts.baseline,new_publication_total:counts.new_publication,evidenced_change_total:counts.evidenced_change,unknown_freshness_total:counts.unknown_freshness,changes_total:counts.changes,
  last_outcome:!latest?'never':latest.status==='failed'?'failed':latest.created>0?'new_items':'no_new',
  last_new_items:latest?latest.created:null,last_new_changes:latest?0:null,last_checked_at:iso(latest?.ended_at),last_success_at:lastSuccess,
  next_check_at:next};
}
