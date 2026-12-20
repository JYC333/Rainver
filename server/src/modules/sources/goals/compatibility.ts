import {lockSourceChannelReference} from '../sourceMonitorParent.js';
import {pauseTransfer,assertTransferUnchanged,transferRows,type TransferState} from './transferState.js';
import {syncChannelCollectionSchedule} from '../sourceConnectionScheduler.js';
import type {ServerConfig} from '../../../config.js';
import {HttpError,type Queryable,type Pool,type SpaceUserIdentity} from '../../routeUtils/common.js';
import {contentDecisionFromDb} from '../../access/contentAccessQuery.js';
import {requireGoal,requireLegacyGoalSource} from './access.js';
/**
 * Channel topics (`sourceConnectionScheduler.ts#isChannelTopic`) and a confirmed plan's takeover of a Channel.
 * A plan confirmed over a Channel stops that Channel's own schedule and its channel topic's tick under the Channel
 * lock (`takeGoalSchedulingOwnership`); a channel topic pauses/resumes through its Channel.
 */
export async function takeGoalSchedulingOwnership(db:Queryable,goalId:string,spaceId:string,channelId:string){
 const g=(await db.query<{legacy_channel_id:string;compatibility_json:Record<string,unknown>;project_id:string|null;active_version_id:string|null}>('SELECT * FROM source_goals WHERE id=$1 AND space_id=$2',[goalId,spaceId])).rows[0];if(!g)throw new HttpError(404,'Goal unavailable');

 if(g.project_id)await db.query('SELECT id FROM projects WHERE id=$1 AND space_id=$2 FOR UPDATE',[g.project_id,spaceId]);
 if(!await lockSourceChannelReference(db,spaceId,channelId,true))throw new HttpError(404,'Source unavailable');

 const previous=(g.compatibility_json?.transfers as Record<string,TransferState>|undefined)?.[channelId];
 // Several topics may follow one Channel (ADR 0039 §3): the first plan takes it over from its own schedule; a later
 // one joins that shared fetch unit with its own tick, cursor, limits and pause, and changes nothing of the others.
 const sharing=await hasGoalSchedulingOwner(db,spaceId,channelId,goalId);
 if(previous&&!sharing){if(g.compatibility_json?.scheduler_owner!=='goal'||!g.active_version_id)throw new HttpError(409,'source_goal_transfer_changed');const owned=await db.query(`SELECT 1 FROM source_goal_bindings WHERE goal_id=$1 AND space_id=$2 AND spec_json->>'source_channel_id'=$3`,[goalId,spaceId,channelId]);if(!owned.rows[0])throw new HttpError(409,'source_goal_transfer_changed');await assertTransferUnchanged(db,spaceId,channelId,g.project_id,previous);return;}
 if(sharing){
  // Its own snapshot only: the rows are the shared Channel's, and another topic's restoration may have moved them.
  if(previous&&(g.compatibility_json?.scheduler_owner!=='goal'||!g.active_version_id))throw new HttpError(409,'source_goal_transfer_changed');
  const current=await transferRows(db,spaceId,channelId,g.project_id);
  if(previous&&(await db.query<{same:boolean}>('SELECT $1::jsonb=$2::jsonb AS same',[current,previous.expected])).rows[0]?.same)return;
  const joined:TransferState={...(previous??{...current,at:new Date().toISOString(),joined:true}),expected:current};
  await db.query('UPDATE source_goals SET compatibility_json=$2 WHERE id=$1',[goalId,{...g.compatibility_json,scheduler_owner:'goal',transfers:{...((g.compatibility_json?.transfers??{}) as object),[channelId]:joined}}]);
  return;
 }
 const pending=await db.query(`SELECT 1 FROM extraction_jobs WHERE space_id=$1 AND metadata_json->>'source_channel_id'=$2 AND status IN ('pending','running') UNION ALL SELECT 1 FROM source_handler_runs WHERE space_id=$1 AND source_connection_id=(SELECT source_connection_id FROM source_channels WHERE id=$2) AND status IN ('queued','running') UNION ALL SELECT 1 FROM project_operations WHERE space_id=$1 AND project_id=$3 AND status='active' AND progress_json->>'purpose'='information_monitoring'`,[spaceId,channelId,g.project_id]);if(pending.rows.length)throw new HttpError(409,'Existing collection must finish before scheduler transfer');
 const transfer=await pauseTransfer(db,spaceId,channelId,g.project_id);
 // Each of the Project's monitorings of this Channel is paused as a whole, not only its task: its state reads paused,
 // and a resume, timing change or approval stays refused while the topic owns the Source (`assertMonitoringOwnsSource`).
 // Its monitorings of other Sources keep collecting (ADR 0039 §3).
 if(g.project_id)await db.query(`UPDATE project_information_monitorings m SET paused=1,updated_at=now() FROM project_information_monitoring_versions v WHERE m.project_id=$1 AND m.space_id=$2 AND v.id=m.active_version_id AND v.space_id=m.space_id AND v.config_json->>'source_channel_id'=$3 AND m.paused=0`,[g.project_id,spaceId,channelId]);
 // A channel topic of this Channel (another topic than the one confirming) stops collecting: the plan owns it now.
 await db.query(`UPDATE scheduler_tasks t SET status='paused',next_run_at=NULL,metadata_json=t.metadata_json||jsonb_build_object('superseded_by_goal_id',$3::text),updated_at=now()
   FROM source_goals c WHERE t.task_type='source_goal_tick' AND t.task_key=c.id AND c.space_id=$1 AND c.legacy_channel_id=$2 AND c.id<>$3 AND c.active_version_id IS NULL`,[spaceId,channelId,goalId]);
 await db.query('UPDATE source_goals SET compatibility_json=$2 WHERE id=$1',[goalId,{...g.compatibility_json,scheduler_owner:'goal',transfers:{...((g.compatibility_json?.transfers??{}) as object),[channelId]:transfer}}]);
}
export async function setLegacyGoalPaused(db:Queryable,identity:SpaceUserIdentity,goalId:string,paused:boolean,config:ServerConfig){
 const g=await requireGoal(db,identity,goalId,true);if(!g.legacy_channel_id || g.compatibility_json?.scheduler_owner!=='legacy')return false;
 if(g.project_id)await db.query('SELECT id FROM projects WHERE id=$1 AND space_id=$2 FOR UPDATE',[g.project_id,identity.spaceId]);
 if(!await lockSourceChannelReference(db,identity.spaceId,g.legacy_channel_id,true))throw new HttpError(404,'Source unavailable');
 await requireLegacyGoalSource(db,config,identity,g,true);
 const channel=(await db.query('SELECT * FROM source_channels WHERE id=$1 AND space_id=$2 FOR UPDATE',[g.legacy_channel_id,identity.spaceId])).rows[0];if(!channel)throw new HttpError(404,'Source unavailable');
 // A stale compatibility alias can be stopped/deleted without touching the
 // channel now owned by another Following. Resuming it must not double-schedule.
 if(await hasGoalSchedulingOwner(db,identity.spaceId,g.legacy_channel_id,g.id)){
  if(paused)return false;
  throw new HttpError(409,'source_goal_owns_schedule');
 }
 if(g.project_id){
  // Every monitoring of the Project on this Channel follows its channel topic, each through its own pause.
  const monitorings=(await db.query<{id:string}>(`SELECT m.active_version_id AS id FROM project_information_monitorings m JOIN project_information_monitoring_versions v ON v.id=m.active_version_id AND v.space_id=m.space_id WHERE m.project_id=$1 AND m.space_id=$2 AND v.config_json->>'source_channel_id'=$3 ORDER BY m.created_at,m.id`,[g.project_id,identity.spaceId,g.legacy_channel_id])).rows;
  if(monitorings.length){const {ProjectMonitoringService}=await import('../../projects/monitoring/service.js');for(const monitoring of monitorings)await new ProjectMonitoringService(db,config).setPaused(identity,g.project_id,monitoring.id,paused);}
 }
 await db.query('UPDATE source_channels SET status=$2 WHERE id=$1',[g.legacy_channel_id,paused?'paused':'active']);
 // Its collection timing is the topic's own tick, set from the Channel's rule (nothing due while paused or manual).
 await syncChannelCollectionSchedule(db,g.legacy_channel_id,{resume:!paused});
 return true;
}

export async function hasGoalSchedulingOwner(db:Queryable,spaceId:string,channelId:string,exceptGoalId?:string){
 const owner=await db.query(`SELECT 1 FROM source_goal_bindings b JOIN source_goals g ON g.id=b.goal_id AND g.space_id=b.space_id WHERE g.space_id=$1 AND b.spec_json->>'source_channel_id'=$2 AND g.active_version_id IS NOT NULL AND g.status<>'deleted' AND ($3::varchar IS NULL OR g.id<>$3)`,[spaceId,channelId,exceptGoalId??null]);return owner.rows.length>0;
}
export class SourceGoalSchedulingConflict extends HttpError {}
export async function assertLegacySourceOwner(db:Queryable,spaceId:string,channelId:string,exceptGoalId?:string){
 if(await hasGoalSchedulingOwner(db,spaceId,channelId,exceptGoalId))throw new SourceGoalSchedulingConflict(409,'source_goal_owns_schedule');
}

/** Read projection of a topic's Channel and its collection timing (its own tick, or the Project monitoring task). */
export async function legacyGoalView(db:Queryable,g:{id:string;space_id:string;legacy_channel_id?:string|null;project_id:string|null;compatibility_json?:Record<string,unknown>|null}){
 if(!g.legacy_channel_id)return null;
 const c=(await db.query<{id:string;source_connection_id:string;name:string;channel_name:string;status:string}>(`SELECT ch.id,sc.id AS source_connection_id,sc.name,ch.name AS channel_name,ch.status FROM source_channels ch JOIN source_connections sc ON sc.id=ch.source_connection_id AND sc.space_id=ch.space_id WHERE ch.id=$1 AND ch.space_id=$2 AND sc.deleted_at IS NULL`,[g.legacy_channel_id,g.space_id])).rows[0];
 if(!c)return null;
 const task=(await db.query(`SELECT * FROM scheduler_tasks WHERE space_id=$1 AND ((task_type='source_goal_tick' AND task_key=$4) OR (task_type='project_information_monitoring' AND task_key IN (SELECT m.id FROM project_information_monitorings m JOIN project_information_monitoring_versions v ON v.id=m.active_version_id AND v.space_id=m.space_id WHERE m.project_id=$3 AND m.space_id=$1 AND v.config_json->>'source_channel_id'=$2))) ORDER BY CASE WHEN task_type='project_information_monitoring' THEN 0 ELSE 1 END,next_run_at NULLS LAST,id LIMIT 1`,[g.space_id,g.legacy_channel_id,g.project_id,g.id])).rows[0];
 return {...c,scheduler_owner:String(g.compatibility_json?.scheduler_owner??'legacy'),schedule:task?{status:task.status,next_run_at:task.next_run_at,last_run_at:task.last_run_at}:null};
}

/** Resolve only an existing owner-visible mapping; mounting a deep link writes nothing. */
export async function findLegacyGoal(db:Pool,config:ServerConfig,identity:SpaceUserIdentity,channelId:string){
 const c=(await db.query('SELECT sc.id,sc.owner_user_id FROM source_connections sc JOIN source_channels ch ON ch.source_connection_id=sc.id AND ch.space_id=sc.space_id WHERE ch.id=$1 AND sc.space_id=$2 AND sc.deleted_at IS NULL',[channelId,identity.spaceId])).rows[0];
 if(!c||c.owner_user_id!==identity.userId)throw new HttpError(404,'Source unavailable');
 if(await contentDecisionFromDb(db,identity,'source_connection',String(c.id),{includeOversight:false})!=='full')throw new HttpError(404,'Source unavailable');
 const found=(await db.query(`SELECT g.id,g.status FROM source_goals g WHERE g.space_id=$1 AND g.owner_user_id=$3 AND (g.legacy_channel_id=$2 OR (g.active_version_id IS NOT NULL AND g.status<>'deleted' AND EXISTS(SELECT 1 FROM source_goal_bindings b WHERE b.goal_id=g.id AND b.space_id=g.space_id AND b.spec_json->>'source_channel_id'=$2))) ORDER BY (g.active_version_id IS NOT NULL AND g.status<>'deleted') DESC LIMIT 1`,[identity.spaceId,channelId,identity.userId])).rows[0];
 if(!found)return {goal_id:null};if(found.status==='deleted')throw new HttpError(409,'source_goal_stopped');
 const g=await requireGoal(db,identity,String(found.id));await requireLegacyGoalSource(db,config,identity,g);return {goal_id:g.id};
}
