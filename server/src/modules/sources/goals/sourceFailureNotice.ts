import type {Queryable} from '../../routeUtils/common.js';

/**
 * The one private notice per follow and Source when a Source stops collecting for it (`following_source_failed`).
 *
 * - Emitted only when the binding is really stopped (`paused`): a temporary back-off or a `repair_required` binding
 *   whose automatic repair is still to run is not a stop and is not reported as one.
 * - Names the stable code only, never Source content, and resurfaces only when the code changes.
 * - Cleared when that Source collects again for the follow, or the follow is resumed, so the same failure coming back
 *   later notifies again instead of being swallowed by the old notice.
 * - Every path that stops a binding notifies through here (`notifyStoppedBindings` takes the rows an UPDATE … RETURNING
 *   stopped): collection failure, repair exhausted or not queued, a repair Run ending with no candidate, a candidate
 *   that timed out, failed validation or whose publication was refused, and revoked authority found by calibration.
 * - Only to the topic's owner while they are still an active member of its Space and the topic is not deleted; the
 *   notice stays bound to the topic's Project, so it is read only while they still read that Project.
 */
const key=(goalId:string,connectionId:string)=>`following-source:${goalId}:${connectionId}`;
export async function notifySourceStopped(db:Queryable,g:{id:string;space_id:string;owner_user_id:string;project_id:string|null},connectionId:string,code:string){
 const allowed=(await db.query(`SELECT 1 FROM source_goals sg JOIN space_memberships m ON m.space_id=sg.space_id AND m.user_id=sg.owner_user_id AND m.status='active'
   WHERE sg.id=$1 AND sg.space_id=$2 AND sg.owner_user_id=$3 AND sg.status<>'deleted'`,[g.id,g.space_id,g.owner_user_id]).catch(()=>({rows:[]}))).rows.length>0;
 if(!allowed)return;
 const {OperationalAlertService}=await import('../../notifications/index.js');
 const alerts=new OperationalAlertService(db);
 // A live notice resurfaces only when the code changed; one retired by a recovery (or none yet) is announced afresh.
 const live=(await alerts.liveDedupeKeys(g.space_id,key(g.id,connectionId)).catch(():string[]=>[])).includes(key(g.id,connectionId));
 await alerts.emit({
  kind:'following_source_failed',spaceId:g.space_id,userId:g.owner_user_id,projectId:g.project_id,
  title:'A Source stopped collecting for your Following',message:`Open the topic to see why (${code}) and fix or exclude the Source.`,
  dedupeKey:key(g.id,connectionId),resurface:live?'changed':'always',
  payload:{pointer_type:'following_source_failed',goal_id:g.id,project_id:g.project_id,source_connection_id:connectionId,error:code},
 }).catch(()=>undefined);
}
export async function clearSourceStopped(db:Queryable,spaceId:string,goalId:string,connectionId?:string){
 const {OperationalAlertService}=await import('../../notifications/index.js');
 const alerts=new OperationalAlertService(db);
 const keys=connectionId?[key(goalId,connectionId)]:await alerts.liveDedupeKeys(spaceId,`following-source:${goalId}:`);
 for(const k of keys)await alerts.clear(spaceId,k).catch(()=>undefined);
}

/** Notifies each binding a stopping UPDATE … RETURNING source_connection_id[,error] reported, with its own code or `fallback`. */
export async function notifyStoppedBindings(db:Queryable,g:{id:string;space_id:string;owner_user_id:string;project_id:string|null},rows:{source_connection_id:string;error?:string|null}[],fallback:string){
 for(const r of rows)await notifySourceStopped(db,g,r.source_connection_id,r.error&&/^source_[a-z_]+$/.test(r.error)?r.error:fallback);
}
