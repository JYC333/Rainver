import type {ServerConfig} from '../../../config.js';
import {HttpError,type Queryable} from '../../routeUtils/common.js';
import {PgSchedulerTaskStore,type SchedulerTaskRow} from '../../scheduler/taskStore.js';
import {PgSourcesRepository,SourceChannelScanInProgress} from '../repository.js';
import {CHANNEL_TOPIC_TICK,timestampIso,channelCollectsOnRule,channelScheduleRow,nextChannelCollection,syncChannelCollectionSchedule} from '../sourceConnectionScheduler.js';
import {requireLegacyGoalSource,type GoalRow} from './access.js';
import {goalSourcePreferenceSql} from './sourcePreferences.js';

/** Whether the channel topic's own Source (its Channel's connection) is excluded for it. */
export async function channelTopicSourceExcluded(db:Queryable,g:GoalRow){
 const row=(await db.query<{excluded:boolean}>(`SELECT ${goalSourcePreferenceSql('$1','ch.source_connection_id')}='excluded' AS excluded FROM source_channels ch WHERE ch.id=$2 AND ch.space_id=$3`,[g.id,g.legacy_channel_id,g.space_id])).rows[0];
 return row?.excluded===true;
}

export type ChannelTopicDispatch={status:'queued'|'in_progress'|'not_collecting'|'blocked'|'busy';job_id?:string;next_run_at?:string|null;reason?:string};

/**
 * The owner's authority to collect this Channel now, re-checked at every due slot exactly as a manual Check of the
 * topic does (`requireLegacyGoalSource(..., write=true)`): an active owner and Space membership, Project write, the
 * Source management policy, full content access, and the Source still the topic owner's, in its Project. A refusal
 * is a stable code; nothing it rejected is kept. Unexpected errors propagate.
 */
async function channelTopicAuthorityRefusal(tx:Queryable,config:ServerConfig,g:GoalRow):Promise<string|null>{
 await tx.query('SAVEPOINT channel_topic_authority');
 try{
  await requireLegacyGoalSource(tx,config,{spaceId:g.space_id,userId:g.owner_user_id},g,true);
  await tx.query('RELEASE SAVEPOINT channel_topic_authority');
  return null;
 }catch(error){
  const code=error instanceof Error&&error.message==='source_policy_refused'?'source_policy_refused'
   :error instanceof HttpError&&(error.responseBody as {error?:unknown}|undefined)?.error==='source_goal_source_inactive'?'source_goal_source_inactive'
   :error instanceof HttpError&&[403,404].includes(error.statusCode)?'source_authority_revoked':null;
  if(!code)throw error;
  await tx.query('ROLLBACK TO SAVEPOINT channel_topic_authority');
  await tx.query('RELEASE SAVEPOINT channel_topic_authority');
  return code;
 }
}

/**
 * The goal scheduler's due collection of a channel topic (`isChannelTopic`), called with the goal row locked. Takes the
 * Channel with NOWAIT (a Channel edit or scan holding it is retried on a later pass, never waited on, so goal → Channel
 * never deadlocks with Channel → topic tick), queues one scan through the shared scan admission, and moves the tick to
 * the Channel rule's next time from now, so missed slots collapse into this one collection. A scan of the Channel
 * already pending or running counts as this slot's collection; nothing is queued twice. Before queuing, the owner's
 * authority is verified as for a manual Check; a refusal queues nothing, records its code on the tick
 * (`blocked_reason`) and keeps the rule's next time, so the topic shows why and is re-checked at its next slot. Other
 * topics in the same scheduler pass are unaffected.
 */
export async function dispatchChannelTopic(tx:Queryable,config:ServerConfig,g:GoalRow,task:SchedulerTaskRow,now=new Date()):Promise<ChannelTopicDispatch>{
 const channelId=g.legacy_channel_id!;
 await tx.query('SAVEPOINT channel_topic_dispatch');
 const locked=await tx.query('SELECT id FROM source_channels WHERE id=$1 AND space_id=$2 FOR UPDATE NOWAIT',[channelId,g.space_id]).then(r=>r.rows.length>0,async(error:{code?:string})=>{
  if(error.code!=='55P03')throw error;
  await tx.query('ROLLBACK TO SAVEPOINT channel_topic_dispatch');
  return null;
 });
 if(locked===null)return {status:'busy'};
 const channel=locked?await channelScheduleRow(tx,channelId):null;
 if(!channel||!channelCollectsOnRule(channel)){
  // Paused, manual, archived, deleted or taken over by a plan since the tick was set: put the tick where the Channel says.
  await syncChannelCollectionSchedule(tx,channelId);
  await tx.query('RELEASE SAVEPOINT channel_topic_dispatch');
  return {status:'not_collecting'};
 }
 const next=nextChannelCollection(channel,now);
 let result:ChannelTopicDispatch;
 const refusal=await channelTopicAuthorityRefusal(tx,config,g);
 // The topic's owner excluded its own Source for it (sourcePreferences.ts): the slot queues nothing, as for a planned topic.
 const excluded=!refusal&&await channelTopicSourceExcluded(tx,g);
 if(refusal)result={status:'blocked',next_run_at:next,reason:refusal};
 else if(excluded)result={status:'blocked',next_run_at:next,reason:'source_goal_source_excluded'};
 // A connector its owner's repair disabled is not scanned on schedule (a scan now still may be asked for).
 else if(channel.repair_status==='disabled')result={status:'blocked',next_run_at:next,reason:'source_repair_disabled'};
 else try{
  const job=await new PgSourcesRepository(tx,config).scanChannel({spaceId:g.space_id,userId:g.owner_user_id},channelId,{createdBy:'source_goal_schedule',metadata:{source_goal_id:g.id,scheduled_for:new Date(String(task.next_run_at)).toISOString()}});
  result={status:'queued',job_id:job.id,next_run_at:next};
 }catch(error){
  if(error instanceof SourceChannelScanInProgress)result={status:'in_progress',next_run_at:next};
  else if(error instanceof HttpError&&[404,409,422].includes(error.statusCode)){
   // A Channel this connector cannot scan now (no active handler or recipe version, Source inactive): say so on the
   // tick and try again at its next time, as the retired scheduler left it uncollected.
   await tx.query('ROLLBACK TO SAVEPOINT channel_topic_dispatch');
   result={status:'blocked',next_run_at:next,reason:'source_channel_not_scannable'};
  }else throw error;
 }
 await tx.query('RELEASE SAVEPOINT channel_topic_dispatch');
 await new PgSchedulerTaskStore(tx).upsert({taskType:CHANNEL_TOPIC_TICK,taskKey:g.id,scopeType:'space',scopeId:g.space_id,spaceId:g.space_id,userId:g.owner_user_id,status:'active',nextRunAt:next,
  lastRunAt:timestampIso(task.next_run_at),
  metadataJson:{...task.metadata_json,source_channel_id:channelId,blocked_reason:result.reason??null}});
 return result;
}
