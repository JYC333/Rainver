import { decodeKeyset, encodeKeyset } from '../routeUtils/keyset.js';
import {checkpointRecoveryProjectionSql} from './workspaceCheckpointState.js';
import {workspaceContinuationActiveSql,workspaceMergeBlockerSql,workspaceVerificationPauseSql} from './workspaceIntegrationProgress.js';
import {canWriteProject} from '../projects/access.js';
import {WorkspaceChangeViewSchema,WorkspaceRetentionSchema,type WorkspaceChangeView,type WorkspaceRetention} from '@rainver/protocol';
import {projectAttentionRegistry,type ProjectAttentionAdapter,type ProjectAttentionItem} from '../projects/attentionRegistry.js';
import type {RunRecord} from '../runs/repository.js';
import {runBodyReadableSql} from '../runs/runBodyReadSql.js';
import {workspaceContributorsReadableSql} from './workspaceContributors.js';
import {HttpError,type Queryable} from '../routeUtils/common.js';
import {attentionSessionReadSql} from '../sessions/attentionRead.js';

type ChangeFilter={where:string;params:unknown[];limit?:number;cursor?:string|null;unfinished?:string;cleanupOriginWhere?:string};
export type VisibleWorkspaceChange={change:WorkspaceChangeView;run:{id:string;status:string;agent_id:string|null}};
export type VisibleWorkspaceChangePage={entries:VisibleWorkspaceChange[];next_cursor:string|null};

/** Host ownership, the origin Run's unwithheld body and every contributing
 * Run's (workspaceContributors), as SQL, so hidden rows are dropped before
 * LIMIT and never use up a reader's page. */
export function visibleChangeSql(userExpr:string,change='c',origin='origin'){
 return `(h.kind<>'remote' OR h.owner_user_id=${userExpr}) AND ${runBodyReadableSql(origin,userExpr)} AND ${workspaceContributorsReadableSql(change,userExpr)}`;
}

/** One visible entry anchors a generation-wide alert, before keyset paging. */
function workspaceCleanupAttentionSql(user:string,originWhere='true'){
 return `w.cleanup_state='blocked' AND c.id=(SELECT cleanup_change.id FROM workspace_change_sets cleanup_change
  JOIN runs cleanup_origin ON cleanup_origin.id=cleanup_change.originating_run_id AND cleanup_origin.space_id=cleanup_change.space_id
  WHERE cleanup_change.workspace_id=w.id AND cleanup_change.space_id=w.space_id AND (${originWhere})
   AND ${visibleChangeSql(user,'cleanup_change','cleanup_origin')}
  ORDER BY cleanup_change.sequence DESC,cleanup_change.id DESC LIMIT 1)`;
}

/** The one reader behind every workspace progress surface: exact SQL scope from
 * the caller, then Host ownership, origin Run visibility and content
 * withholding in the same query, then keyset paging. No command or writable
 * checkout path. `$1` is the Space; the caller's params follow it. */
export async function readVisibleWorkspaceChanges(db:Queryable,spaceId:string,userId:string,filter:ChangeFilter):Promise<VisibleWorkspaceChangePage>{
 const limit=Math.min(Math.max(filter.limit??50,1),100);
 const params:unknown[]=[spaceId,...filter.params,userId];
 const user=`$${params.length}`;
 const unfinished=filter.unfinished?`COALESCE((${filter.unfinished}),false)`:null;
 const pending=unfinished?` AND (${unfinished} OR (${workspaceCleanupAttentionSql(user,filter.cleanupOriginWhere)}))`:'';
 let keyset='';
 if(filter.cursor){
  const [created,workspaceId,sequence,changeId]=decodeKeyset(filter.cursor,4);
  if(!/^\d{1,9}$/.test(sequence!))throw new HttpError(422,'Invalid cursor');
  params.push(created,workspaceId,Number(sequence),changeId);
  const n=params.length;
  keyset=` AND (w.created_at,w.id,c.sequence,c.id)<($${n-3}::timestamptz,$${n-2}::varchar,$${n-1}::int,$${n}::varchar)`;
 }
 // Fence the cheap scope before recursive contributor checks. Otherwise
 // PostgreSQL can authorize every batch in the Space before joining its workspace.
 const scoped=unfinished?`WITH scoped_changes AS MATERIALIZED (
  SELECT c.* FROM workspace_change_sets c
  JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id
  JOIN runs origin ON origin.id=c.originating_run_id AND origin.space_id=c.space_id
  LEFT JOIN task_merges m ON m.change_set_id=c.id
  WHERE c.space_id=$1 AND (${filter.where}) AND (${unfinished} OR w.cleanup_state='blocked')${keyset}
 )`:'';
 const rows=(await db.query<{run_status:string;run_agent_id:string|null;page_created:string;sequence:number;[key:string]:unknown}>(`${scoped} SELECT c.id AS change_set_id,c.originating_run_id,c.revision,c.state,c.summary,c.sequence,w.created_at::text AS page_created,
  origin.status AS run_status,origin.agent_id AS run_agent_id,
  w.id AS workspace_id,w.generation,w.workspace_location_id,w.parent_workspace_id,w.target_ref,c.base_commit,c.source_commit,
  w.inventory_json AS inventory,w.state AS workspace_state,w.baseline_mode,w.cleanup_state,w.cleanup_json,w.retention_json,w.project_id,m.id AS integration_id,m.revision AS integration_revision,m.status AS integration_status,m.attempt_id,
  m.onto_commit,m.task_commit AS candidate_commit,m.merged_commit,m.detail_json->'lifecycle' AS lifecycle,
  CASE WHEN m.id IS NOT NULL OR c.state IN ('ready','integrating','blocked')
   THEN to_char(COALESCE(m.completed_at,GREATEST(m.updated_at,c.updated_at)) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END AS integration_at,
  CASE WHEN m.resolution_run_id IS NOT NULL AND EXISTS(SELECT 1 FROM runs repair WHERE repair.id=m.resolution_run_id AND repair.space_id=c.space_id AND ${runBodyReadableSql('repair',user)})
   THEN m.resolution_run_id ELSE NULL END AS resolution_run_id,
  CASE WHEN EXISTS(SELECT 1 FROM execution_workspace_runs blocked WHERE blocked.change_set_id=c.id AND blocked.checkpoint_state='blocked')
   THEN COALESCE(m.detail_json,'{}'::jsonb)||c.verification_json||'{"checkpoint_blocked":true}'::jsonb ELSE COALESCE(m.detail_json,c.verification_json) END-'checkpoint_recovery'
   ||${checkpointRecoveryProjectionSql('c')}||CASE WHEN ${workspaceContinuationActiveSql} THEN '{"continuation_active":true}'::jsonb ELSE '{}'::jsonb END
   ||jsonb_strip_nulls(jsonb_build_object('verification_pause',${workspaceVerificationPauseSql})) AS integration_detail,
  CASE WHEN c.state<>'integrated' THEN NULL WHEN w.parent_workspace_id IS NULL THEN 'target'
   WHEN EXISTS(SELECT 1 FROM workspace_change_sets adopter WHERE adopter.workspace_id=w.parent_workspace_id AND adopter.space_id=c.space_id
    AND jsonb_typeof(adopter.verification_json->'adopted_child_change_ids')='array' AND (adopter.verification_json->'adopted_child_change_ids') ? c.id) THEN 'parent'
   ELSE 'parent_unverified' END AS landing,
  COALESCE((h.capabilities_json->>'native_workspace_integration')::boolean,false) AS native_integration,
  ${workspaceMergeBlockerSql} AS merge_blocker,
  to_json(c.updated_at)#>>'{}' AS change_updated_at,${unfinished?`NOT ${unfinished}`:'false'} AS cleanup_only
  FROM ${unfinished?'scoped_changes':'workspace_change_sets'} c
  JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id JOIN hosts h ON h.id=w.execution_host_id
  JOIN runs origin ON origin.id=c.originating_run_id AND origin.space_id=c.space_id
  LEFT JOIN task_merges m ON m.change_set_id=c.id
  WHERE ${unfinished?'':`c.space_id=$1 AND (${filter.where})${keyset} AND `}${visibleChangeSql(user)}${pending}
  ORDER BY w.created_at DESC,w.id DESC,c.sequence DESC,c.id DESC LIMIT ${limit+1}`,params)).rows;
 const writable=new Map<string,boolean>();
 const entries:VisibleWorkspaceChange[]=[];
 for(const row of rows.slice(0,limit)){
  const {run_status,run_agent_id,page_created:_,sequence:__,originating_run_id,cleanup_json,project_id,retention_json,change_updated_at,...publicView}=row;
  // Attempt instructions and their history can originate in a more private Run
  // than the frozen source. Keep them in durable evidence, not shared progress.
  if(publicView.integration_detail&&typeof publicView.integration_detail==='object'){
   const {agent_repair:_,human_resolution:__,previous_detail:___,submitted_commit:____,abandon_reason:_____,verification_request:______,agent_verification_basic:_______,verification_setup_runs:________,completed_repair_runs:_________,reply_owner_run_id:__________,inline_phase_state:___________,verification_diagnostics:____________,native_request:_____________,native_submission:______________,native_publication_handoff:_______________,...progress}=publicView.integration_detail as Record<string,unknown>;
   delete progress.background_merge_run_id;
   delete progress.native_target_retry_run_id;
   publicView.integration_detail=progress;
  }
  const project=String(project_id);
  if(!writable.has(project))writable.set(project,await canWriteProject(db,spaceId,project,userId));
  const resources=Object.values((cleanup_json??{}) as Record<string,{state?:string;error?:string}>);
  const reconciliationError=(publicView.inventory as Record<string,unknown>|null)?.reconciliation_error;
  const cleanup_retryable=resources.some(r=>r.state==='blocked')||typeof reconciliationError==='string'&&reconciliationError!=='workspace_checkpoint_blocked';
  const cleanup_errors=resources.filter(r=>r.state!=='cleaned').map(r=>r.error).filter((e):e is string=>typeof e==='string').slice(0,5);
  if((publicView.inventory as Record<string,unknown>|null)?.checkpoint_reconciliation_failed_at||(publicView.inventory as Record<string,unknown>|null)?.reconciliation_error==='workspace_checkpoint_blocked')cleanup_errors.unshift('workspace_checkpoint_blocked');
  const retention=currentRetention(retentionView(retention_json).retention,publicView.state==='open'?String(change_updated_at):null);
  entries.push({change:WorkspaceChangeViewSchema.parse({...publicView,cleanup_errors,cleanup_retryable,...(retention?{retention}:{}),can_manage:writable.get(project)}),run:{id:String(originating_run_id),status:run_status,agent_id:run_agent_id}});
 }
 const last=rows.length>limit?rows[limit-1]:undefined;
 return {entries,next_cursor:last?encodeKeyset([last.page_created,String(last.workspace_id),String(last.sequence),String(last.change_set_id)]):null};
}

/** Every page, for callers that need the complete visible set of a narrow
 * scope (one Run's bindings, explicit ids). Bounded; never silently partial. */
export async function readAllVisibleWorkspaceChanges(db:Queryable,spaceId:string,userId:string,filter:Omit<ChangeFilter,'cursor'|'limit'>):Promise<VisibleWorkspaceChange[]>{
 const all:VisibleWorkspaceChange[]=[];let cursor:string|null=null;
 for(let page=0;page<20;page+=1){
  const result:VisibleWorkspaceChangePage=await readVisibleWorkspaceChanges(db,spaceId,userId,{...filter,limit:100,cursor});
  all.push(...result.entries);cursor=result.next_cursor;
  if(!cursor)return all;
 }
 throw new Error('Workspace change scope exceeds the complete-read bound');
}

/** Exactly the batches this Run is bound to. Retained or pending work of other
 * turns in the same conversation is read through the conversation reader, so
 * one batch is not repeated under every later Run of the session. */
export async function workspaceChangesForRun(db:Queryable,run:Pick<RunRecord,'id'|'space_id'>,userId:string){
 return (await readAllVisibleWorkspaceChanges(db,run.space_id,userId,{where:'EXISTS(SELECT 1 FROM execution_workspace_runs b WHERE b.change_set_id=c.id AND b.run_id=$2 AND b.space_id=$1)',params:[run.id]})).map(entry=>entry.change);
}

/** Unfinished work of one conversation: its own workspace generations and the
 * delegated child workspaces forked from them. The caller authorizes the
 * conversation; each row is still filtered through its origin Run. `$2` is
 * the conversation and `$3` the Project; `scope` may narrow further. */
const CONVERSATION_UNFINISHED=`c.state IN ('open','ready','integrating','blocked') OR m.detail_json->'lifecycle'->>'phase' IN ('awaiting_release','cleanup','blocked')`;
const CONVERSATION_SCOPE=`w.project_id=$3 AND (
   (w.owner_kind='conversation' AND w.session_id=$2)
   OR (w.owner_kind='delegation' AND EXISTS(SELECT 1 FROM execution_workspaces parent WHERE parent.id=w.parent_workspace_id AND parent.space_id=w.space_id AND parent.owner_kind='conversation' AND parent.session_id=$2)))`;
export async function workspaceChangesForConversation(db:Queryable,input:{spaceId:string;sessionId:string;projectId:string},userId:string,page:{cursor?:string|null;limit?:number;scope?:{where:string;params:unknown[]}}={}){
 return readVisibleWorkspaceChanges(db,input.spaceId,userId,{where:page.scope?`${CONVERSATION_SCOPE} AND (${page.scope.where})`:CONVERSATION_SCOPE,
  unfinished:CONVERSATION_UNFINISHED,params:[input.sessionId,input.projectId,...(page.scope?.params??[])],cursor:page.cursor,limit:page.limit});
}

/** Conversation pending work for a reader who can see the conversation itself. */
export async function conversationWorkspaceChangesForViewer(db:Queryable,spaceId:string,sessionId:string,userId:string,page:{cursor?:string|null;limit?:number}={}):Promise<VisibleWorkspaceChangePage|null>{
 const session=(await db.query<{project_id:string|null}>(`SELECT s.project_id FROM sessions s WHERE s.id=$1 AND s.space_id=$2 AND ${attentionSessionReadSql('s','$3')}`,[sessionId,spaceId,userId])).rows[0];
 if(!session)return null;
 if(!session.project_id)return {entries:[],next_cursor:null};
 return workspaceChangesForConversation(db,{spaceId,sessionId,projectId:session.project_id},userId,page);
}
/** Stable reason codes and times only: no ref names, paths or commit lists. */
/**
 * A missing-branch reading describes the work saved before it was taken. Open
 * work recorded after that assessment (`assessed_at`) — a newer batch, or the
 * same batch saved again by a later Run — is not described by it: the reading
 * is stale for that work and is not shown with it, so the work reads as the
 * saved/unsaved batch it is. A reading with no newer open work, or without an
 * assessment time, still stands, so a real missing branch is never hidden.
 */
export function currentRetention(retention:WorkspaceRetention|undefined,openWorkAt:string|null):WorkspaceRetention|undefined{
 if(retention?.state!=='missing'||!openWorkAt||!retention.assessed_at)return retention;
 return Date.parse(openWorkAt)>Date.parse(retention.assessed_at)?undefined:retention;
}
export function retentionView(raw:unknown):{retention?:WorkspaceRetention}{
 if(!raw||typeof raw!=='object'||!('state' in raw))return {};
 const r=raw as Record<string,unknown>,text=(v:unknown)=>typeof v==='string'?v:null,count=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:0;
 const parsed=WorkspaceRetentionSchema.safeParse({state:r.state,reason:typeof r.reason==='string'?r.reason.slice(0,64):'unknown',reclaim_after:text(r.reclaim_after),hold_until:text(r.hold_until),reclaimed_at:text(r.reclaimed_at),assessed_at:text(r.assessed_at),...(typeof r.preserved_commit==='string'?{preserved_commit:r.preserved_commit}:{}),...(typeof r.recovery_ref==='string'?{recovery_ref:r.recovery_ref}:{}),retained_refs:count(r.retained_refs),unclaimed_refs:count(r.unclaimed_refs)});
 return parsed.success?{retention:parsed.data}:{};
}
const workspaceAttentionAdapter:ProjectAttentionAdapter={
 areaKind:'workspaces',
 async listAttentionItems(db,identity,projectId){
  // Authorize each candidate once. Finding the newest visible cleanup anchor
  // separately for each batch repeats the expensive contributor check.
  const rows=(await db.query<{id:string;originating_run_id:string;state:string;folder_name:string|null;host_name:string;session_title:string|null;generation:number}>(`
    WITH candidates AS MATERIALIZED (
      SELECT c.id,c.space_id,c.workspace_id,c.originating_run_id,c.state,c.sequence,c.updated_at,
             w.cleanup_state,w.execution_host_id,w.workspace_location_id,w.generation
      FROM workspace_change_sets c
      JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id
      WHERE c.space_id=$1 AND w.project_id=$2 AND (c.state='blocked' OR w.cleanup_state='blocked')
    ), visible AS MATERIALIZED (
      SELECT c.id,c.originating_run_id,c.state,c.workspace_id,c.sequence,c.updated_at,c.cleanup_state,
             f.name AS folder_name,h.name AS host_name,s.title AS session_title,c.generation
      FROM candidates c
      JOIN runs origin ON origin.id=c.originating_run_id AND origin.space_id=c.space_id
      JOIN hosts h ON h.id=c.execution_host_id
      LEFT JOIN workspace_locations l ON l.id=c.workspace_location_id AND l.space_id=c.space_id
      LEFT JOIN project_folders f ON f.id=l.project_folder_id AND f.space_id=c.space_id AND f.project_id=$2
      LEFT JOIN sessions s ON s.id=origin.session_id AND s.space_id=c.space_id
      WHERE ${visibleChangeSql('$3')}
    ), cleanup_anchors AS (
      SELECT DISTINCT ON (workspace_id) id FROM visible
      WHERE cleanup_state='blocked'
      ORDER BY workspace_id,sequence DESC,id DESC
    )
    SELECT v.id,v.originating_run_id,v.state,v.folder_name,v.host_name,v.session_title,v.generation FROM visible v
    LEFT JOIN cleanup_anchors a USING (id)
    WHERE v.state='blocked' OR a.id IS NOT NULL
    ORDER BY v.updated_at DESC,v.id DESC
    LIMIT 100`,[identity.spaceId,projectId,identity.userId])).rows;
  return rows.map((row):ProjectAttentionItem=>{
   const href=`/runs/${row.originating_run_id}`;
   const summary = [row.folder_name, row.host_name, row.session_title, `Workspace #${row.generation}`].filter(Boolean).join(" · ");
   return {id:`workspace:${row.id}`,attention_class:'gate',project_id:projectId,area_kind:'workspaces',source_type:'run',source_id:row.originating_run_id,severity:'normal',title:row.state==='blocked'?'Workspace integration needs a decision':'Workspace cleanup needs attention',summary,reason:row.state==='blocked'?'workspace_integration_blocked':'workspace_cleanup_blocked',due_at:null,blocking_refs:[row.id],action_descriptors:[{label:'Open run',href}],href};
  });
 },
};
export function registerWorkspaceAttention(){projectAttentionRegistry.replace(workspaceAttentionAdapter);}
