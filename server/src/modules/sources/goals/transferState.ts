import {HttpError,type Queryable} from '../../routeUtils/common.js';
type Row=Record<string,unknown>;
/** `joined`: the Channel was already followed by another confirmed topic when this one was confirmed (nothing paused by it). */
export interface TransferState {at:string;channel:Row;tasks:Row[];backfills:Row[];expected:{channel:Row;tasks:Row[];backfills:Row[]};joined?:boolean}
async function channelRow(db:Queryable,space:string,id:string){return (await db.query<{snapshot:Row}>('SELECT to_jsonb(ch) snapshot FROM source_channels ch WHERE space_id=$1 AND id=$2 FOR UPDATE',[space,id])).rows[0]?.snapshot;}
async function rows(db:Queryable,sql:string,args:unknown[]){return (await db.query<{snapshot:Row}>(sql,args)).rows.map(r=>r.snapshot);}
export async function transferRows(db:Queryable,space:string,channel:string,project:string|null){
 const ch=await channelRow(db,space,channel);if(!ch)throw new HttpError(404,'Source unavailable');
 const tasks=await rows(db,`SELECT to_jsonb(t) snapshot FROM scheduler_tasks t WHERE space_id=$1 AND ((task_type='source_channel_scan' AND task_key=$2) OR (task_type='project_information_monitoring' AND task_key IN (SELECT m.id FROM project_information_monitorings m JOIN project_information_monitoring_versions v ON v.id=m.active_version_id AND v.space_id=m.space_id WHERE m.project_id=$3 AND m.space_id=$1 AND v.config_json->>'source_channel_id'=$2))) ORDER BY id FOR UPDATE`,[space,channel,project]);
 const backfills=await rows(db,`SELECT to_jsonb(p) snapshot FROM source_backfill_plans p WHERE space_id=$1 AND source_channel_id=$2 AND status IN ('approved','running','paused') ORDER BY id FOR UPDATE`,[space,channel]);
 return {channel:ch,tasks,backfills};
}
export async function pauseTransfer(db:Queryable,space:string,channel:string,project:string|null):Promise<TransferState>{
 const before=await transferRows(db,space,channel,project);
 // A retired per-Channel scan row is cursor state only (archived); it stays as it is.
 for(const t of before.tasks)await db.query("UPDATE scheduler_tasks SET status='paused',next_run_at=NULL WHERE id=$1 AND space_id=$2 AND status<>'archived'",[t.id,space]);
 for(const p of before.backfills)await db.query("UPDATE source_backfill_plans SET status='paused',next_eligible_at=NULL,updated_at=now() WHERE id=$1 AND space_id=$2",[p.id,space]);
 await db.query("UPDATE source_channels SET fetch_frequency='manual' WHERE id=$1 AND space_id=$2",[channel,space]);
 return {...before,at:new Date().toISOString(),expected:await transferRows(db,space,channel,project)};
}
export async function assertTransferUnchanged(db:Queryable,space:string,channel:string,project:string|null,transfer:TransferState){
 if(!transfer.expected)throw new HttpError(409,'source_goal_transfer_changed');
 const current=await transferRows(db,space,channel,project);
 // Compare jsonb, including every managed timestamp/cursor/rule and additions or
 // removals. Do not overwrite a later admin/operator/dispatcher change.
 const r=await db.query<{same:boolean}>('SELECT $1::jsonb=$2::jsonb AS same',[current,transfer.expected]);
 if(!r.rows[0]?.same)throw new HttpError(409,'source_goal_transfer_changed');
}
