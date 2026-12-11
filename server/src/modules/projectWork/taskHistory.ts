import {HttpError,type Queryable,type SpaceUserIdentity} from '../routeUtils/common.js';
import {PgTaskRepository} from '../tasks/repository.js';
import {assertProjectReadable} from '../projects/access.js';
import {referenceReadableSql} from '../inquiry/problemReferences.js';
import {contentAccessLevelSql,runInheritedReadSql} from '../access/contentAccessSql.js';
import {contentResourceDefinition} from '../access/contentAccessRegistry.js';

const RUN_ACCESS=contentResourceDefinition('run')!;

/** Events per page, and the most a `limit` may ask for. */
export const TASK_HISTORY_PAGE=50;

/** The page size a history read asks for: 1 to 50 events, 50 when unset. */
export function taskHistoryLimit(value:string|undefined):number{
 if(value===undefined)return TASK_HISTORY_PAGE;
 if(!/^[1-9][0-9]?$/.test(value)||Number(value)>TASK_HISTORY_PAGE)throw new HttpError(422,'Invalid history page size');
 return Number(value);
}

/** The Task's events this reader sees: its Run's read gate and every reference the event names. */
const visible=(options:{includeOversight?:boolean}={})=>`e.space_id=$1 AND e.subject_type='task' AND e.subject_id=$2 AND ($4::bigint IS NULL OR e.seq<$4) AND ${runInheritedReadSql("e.data_json->>'run_id'",'e.space_id','$3',options)} AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(e.data_json->'reference_refs','[]'::jsonb)) history_ref WHERE NOT COALESCE(${referenceReadableSql('history_ref','$3','e.space_id','e.project_id',options)},false))`;
const VISIBLE=visible();
/**
 * Whether every Inquiry Thread a Task's event names — a `reference_refs` Thread, or the Thread a `task.entity_linked`
 * links — is linked to that Task now: such an event tells the Task–Inquiry link, so it is given to the model only as
 * that link is (`eventLinkedThreads`, `readableTaskInquiryLinks`). A `task.entity_linked` names its own link record by
 * its idempotency key (`linkTaskToProblem`) and needs that very record: an event of a link removed, or removed and made
 * again, is the history of a link that no longer is, and stays on the person's card.
 */
export const linkEventCurrentSql=(e:string)=>`NOT EXISTS(SELECT 1 FROM (
   SELECT link_ref->>'id' AS thread FROM jsonb_array_elements(COALESCE(${e}.data_json->'reference_refs','[]'::jsonb)) link_ref WHERE link_ref->>'type'='inquiry_thread'
   UNION ALL SELECT ${e}.data_json->>'entity_id' WHERE ${e}.data_json->>'entity_type'='inquiry_thread') named
  WHERE NOT EXISTS(SELECT 1 FROM task_entity_links l WHERE l.space_id=${e}.space_id AND l.task_id=${e}.subject_id AND l.entity_type='inquiry_thread'
   AND l.entity_id=named.thread AND (${e}.event_kind<>'task.entity_linked' OR ${e}.idempotency_key='task.entity_linked:'||l.id)))`;
/**
 * The events the personal Assistant's model may be given: as `VISIBLE`, its recording Run and each reference read by the
 * reader alone — one read only through the Space's oversight (a linked Thread's event, an overseen Run's) is the
 * browser's, never the model's — and each
 * Thread it names linked to the Task by a current link (`linkEventCurrentSql`), which the release judges whole.
 */
const MODEL_VISIBLE=`${visible({includeOversight:false})} AND ${linkEventCurrentSql('e')}`;

/**
 * The Inquiry Threads a Task's event names, each telling its link to the Task (`linkEventCurrentSql`): its
 * `reference_refs` Threads and the Thread a `task.entity_linked` links; null when one cannot be named.
 */
export function eventLinkedThreads(event:unknown):string[]|null{
 const data=(event as {data_json?:unknown}|null)?.data_json as Record<string,unknown>|null|undefined;
 const refs=data?.reference_refs;
 if(refs!==undefined&&refs!==null&&!Array.isArray(refs))return null;
 const named:unknown[]=[];
 for(const ref of (refs as unknown[]|null|undefined)??[])if((ref as {type?:unknown}|null)?.type==='inquiry_thread')named.push((ref as {id?:unknown}).id);
 if(data?.entity_type==='inquiry_thread')named.push(data.entity_id);
 if(!named.every(thread=>typeof thread==='string'&&thread))return null;
 return [...new Set(named as string[])];
}
/**
 * The link record (`task_entity_links` id) each of these link events of a Task records, by event id, while that very
 * record still links its Task to the Thread the event names (`linkTaskToProblem` keys the event by it). An event whose
 * record is gone, or that is no link event of an Inquiry Thread, is absent.
 */
export async function linkEventRecords(db:Queryable,spaceId:string,taskId:string,eventIds:readonly string[]):Promise<Map<string,string>>{
 if(!eventIds.length)return new Map();
 return new Map((await db.query<{event:string;record:string}>(`SELECT e.id AS event,l.id AS record FROM project_work_events e
   JOIN task_entity_links l ON l.space_id=e.space_id AND l.task_id=e.subject_id AND l.entity_type='inquiry_thread'
    AND l.entity_id=e.data_json->>'entity_id' AND e.idempotency_key='task.entity_linked:'||l.id
   WHERE e.space_id=$1 AND e.subject_type='task' AND e.subject_id=$2 AND e.id=ANY($3::varchar[])
     AND e.event_kind='task.entity_linked' AND e.data_json->>'entity_type'='inquiry_thread'`,
  [spaceId,taskId,[...new Set(eventIds)]])).rows.map(row=>[row.event,row.record]));
}

const COLUMNS=`e.id,e.seq::text AS seq,e.event_kind,e.actor_id,e.occurred_at,e.data_json`;

export type HistoryEvent={id:string;seq:string;event_kind:string;actor_id:string|null;occurred_at:string;data_json:Record<string,unknown>};

async function authorizedHistory(db:Queryable,identity:SpaceUserIdentity,taskId:string,before?:string){
 if(before!==undefined&&!/^[1-9][0-9]{0,17}$/.test(before))throw new HttpError(422,'Invalid history cursor');
 const task=await new PgTaskRepository(db).findReadableTask(identity,taskId);
 if(!task?.project_id)throw new HttpError(404,'Project Task not found');
 await assertProjectReadable(db,identity.spaceId,task.project_id,identity.userId);
 const full=await db.query(`SELECT t.id FROM tasks t WHERE t.id=$1 AND t.space_id=$2 AND ${referenceReadableSql("jsonb_build_object('type','task','id',t.id)",'$3','t.space_id','t.project_id')}`,[taskId,identity.spaceId,identity.userId]);
 if(!full.rowCount)throw new HttpError(404,'Task not found');
 return [identity.spaceId,taskId,identity.userId,before??null] as const;
}

/**
 * Which of these events of a Task the model may be given by their stored records (`MODEL_VISIBLE`'s rule): its recording
 * Run read by the reader alone — the work view's own read admits one read only through the Space's oversight, which is
 * the browser's, never the model's, as for the history — and in full, the level its release pins that Run at (the event
 * carries the Run's own words, `eventRun`), so a Run held at summary leaves its event out of the work view rather than
 * withholding the view whole; every reference read by the reader alone, every Thread it names linked by a current link.
 * By id.
 */
export async function modelReadableEventIds(db:Queryable,identity:SpaceUserIdentity,taskId:string,eventIds:readonly string[]):Promise<Set<string>>{
 if(!eventIds.length)return new Set();
 return new Set((await db.query<{id:string}>(`SELECT e.id FROM project_work_events e
   WHERE e.space_id=$1 AND e.subject_type='task' AND e.subject_id=$2 AND e.id=ANY($4::varchar[])
     AND ${runInheritedReadSql("e.data_json->>'run_id'",'e.space_id','$3',{includeOversight:false})}
     AND (e.data_json->>'run_id' IS NULL OR EXISTS(SELECT 1 FROM runs event_run WHERE event_run.id=e.data_json->>'run_id'
       AND event_run.space_id=e.space_id AND ${contentAccessLevelSql({definition:RUN_ACCESS,alias:'event_run',userExpr:'$3',includeOversight:false})}='full'))
     AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(e.data_json->'reference_refs','[]'::jsonb)) history_ref
       WHERE NOT COALESCE(${referenceReadableSql('history_ref','$3','e.space_id','e.project_id',{includeOversight:false})},false))
     AND ${linkEventCurrentSql('e')}`,
  [identity.spaceId,taskId,identity.userId,[...new Set(eventIds)]])).rows.map(row=>row.id));
}

/** Read-only, bounded access to the entire retained Task stream, including retired stages. */
export async function readTaskHistory(db:Queryable,identity:SpaceUserIdentity,taskId:string,before?:string,limit=TASK_HISTORY_PAGE){
 const params=await authorizedHistory(db,identity,taskId,before);
 const rows=await db.query<HistoryEvent>(`SELECT ${COLUMNS} FROM project_work_events e WHERE ${VISIBLE} ORDER BY e.seq DESC LIMIT $5`,[...params,limit+1]);
 return {items:rows.rows.slice(0,limit),next_cursor:rows.rows.length>limit?String(rows.rows[limit-1]!.seq):null};
}

/** Events judged per batch by a deliverable history read, and the most one page examines (`readDeliverableTaskHistory`). */
const DELIVERABLE_BATCH=TASK_HISTORY_PAGE+1,DELIVERABLE_SCAN=20*DELIVERABLE_BATCH;

/**
 * The same history for a reader that may receive only some of its events (the personal Assistant's model).
 * Events are read newest first from `before` in batches, and `deliverable` judges each batch's actual events —
 * the very rows the page returns, with every pointer the final release judges (the recording Run and the
 * references an event names) — so a candidate is admitted exactly when its final projection is. The page holds
 * the newest `limit` admitted events; its cursor is the last of them, offered only when another admitted event
 * is older, so a withheld event neither costs the reader the older ones nor says by a cursor that events it may
 * not receive exist. The scan is bounded (`DELIVERABLE_SCAN` events per page): one that reaches its bound before
 * the page's successor is found ends the page there without a cursor — the bound is the model's page boundary.
 * A cursor therefore always names a delivered event whose deliverable successor this scan found, never an
 * examined event the model may not receive; deliverable events past a longer withheld run stay on the person's
 * card, which pages the browser's own history.
 * `skipped` counts the events of the browser's own page for this request (its newest `limit` from `before`, what
 * the person's card shows) that the model's page leaves out — never events past it — and `withheld` names those of them
 * `deliverable` judged and refused, whose own refusal says why. `reason` says why, for the person's receipt alone, when
 * some of them were never examined (`MODEL_VISIBLE`: seen only through the Space's oversight, or naming a link no longer
 * current). An event past the browser's page that the scan judged on the model's behalf never gives the reason: the
 * person's card does not show it. Refuses as `readTaskHistory`.
 */
export async function readDeliverableTaskHistory(db:Queryable,identity:SpaceUserIdentity,taskId:string,before:string|undefined,limit:number,
 deliverable:(events:readonly HistoryEvent[])=>Promise<readonly boolean[]>){
 const params=await authorizedHistory(db,identity,taskId,before);
 const shown=(await db.query<{id:string}>(`SELECT e.id FROM project_work_events e WHERE ${VISIBLE} ORDER BY e.seq DESC LIMIT $5`,[...params,limit])).rows.map(row=>row.id);
 const items:HistoryEvent[]=[];
 const examined=new Map<string,HistoryEvent>();
 let position=params[3],scanned=0,next_cursor:string|null=null;
 for(;;){
  const batch=(await db.query<HistoryEvent>(`SELECT ${COLUMNS} FROM project_work_events e WHERE ${MODEL_VISIBLE} ORDER BY e.seq DESC LIMIT $5`,
   [params[0],params[1],params[2],position,DELIVERABLE_BATCH])).rows;
  if(!batch.length)break;
  for(const event of batch)examined.set(event.id,event);
  const admitted=await deliverable(batch);
  const successor=batch.findIndex((event,index)=>{
   if(admitted[index]!==true)return false;
   if(items.length<limit){items.push(event);return false;}
   return true;
  });
  if(successor>=0){next_cursor=String(items[limit-1]!.seq);break;}
  scanned+=batch.length;position=String(batch[batch.length-1]!.seq);
  if(batch.length<DELIVERABLE_BATCH)break;
  // The bound ends the page: no cursor at an examined event (its seq is one the model may not receive).
  if(scanned>=DELIVERABLE_SCAN)break;
 }
 const delivered=new Set(items.map(event=>event.id));
 // A shown event the scan never examined is not one the model's history may hold (`MODEL_VISIBLE`): every shown event
 // it may hold is newer than any it gives, so the scan reached it.
 const left=shown.filter(id=>!delivered.has(id));
 const unexamined=left.some(id=>!examined.has(id));
 return {page:{items,next_cursor},skipped:left.length,withheld:left.flatMap(id=>examined.has(id)?[examined.get(id)!]:[]),
  ...(unexamined&&{reason:'oversight_or_removed_link' as const})};
}
