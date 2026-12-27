import { decodeKeyset, encodeKeyset } from '../routeUtils/keyset.js';
import {checkpointRecoveryProjectionSql} from './workspaceCheckpointState.js';
import {preparedResolutionSql,workspaceContinuationActiveSql,workspaceMergeBlockerSql,workspaceVerificationPauseSql} from './workspaceIntegrationProgress.js';
import {mergeCheckSql,mergeCheckView} from './workspaceMergeCheck.js';
import {mergeProgressView} from './workspaceMergeProgress.js';
import {canWriteProject} from '../projects/access.js';
import {WorkspaceChangeViewSchema,WorkspaceRetentionSchema,type WorkspaceChangeView,type WorkspaceRetention} from '@rainver/protocol';
import {projectAttentionRegistry,type ProjectAttentionAdapter,type ProjectAttentionItem} from '../projects/attentionRegistry.js';
import {runBodyReadableSql} from '../runs/runBodyReadSql.js';
import {workspaceContributorsReadableSql} from './workspaceContributors.js';
import {HttpError,type Queryable} from '../routeUtils/common.js';
import {attentionSessionReadSql} from '../sessions/attentionRead.js';

type ChangeFilter={where:string;params:unknown[];limit?:number;cursor?:string|null;unfinished?:string;cleanupOriginWhere?:string};
export type VisibleWorkspaceChange={change:WorkspaceChangeView;run:{id:string;status:string;agent_id:string|null}};
export type VisibleWorkspaceChangePage={entries:VisibleWorkspaceChange[];next_cursor:string|null};
/** One batch as read for one reader: `can_manage` is theirs, everything else the columns below. */
type ChangeRow={run_status:string;run_agent_id:string|null;page_created:string;sequence:number;can_manage?:boolean;[key:string]:unknown};

/** Host ownership and an unwithheld body of every contributing Run, as SQL, so
 * hidden rows are dropped before LIMIT and never use up a reader's page. The
 * origin Run is always one of the contributors (`workspaceContributorCtes`), so
 * it is not judged a second time. The Run rule is some 15,000 characters:
 * write it once per statement. */
function visibleChangeSql(userExpr:string,change='c'){
 return `(h.kind<>'remote' OR h.owner_user_id=${userExpr}) AND ${workspaceContributorsReadableSql(change,userExpr)}`;
}

/** The ids to show from the batches in `scope` (`id`, `workspace_id`,
 * `space_id`, `unfinished_work`): each unfinished one the reader may see, and
 * for each workspace whose cleanup is blocked one anchor for the
 * generation-wide alert, its newest batch the reader may see.
 *
 * Both are the same question, "the first visible batch of these", asked of one
 * batch or of a workspace's batches newest first, so the rule stands here once
 * and an anchor stops at the first answer. Do not ask for the anchor per batch:
 * that repeats the contributor check for every pair of batches in the workspace. */
function shownChangesSql(scope:string,user:string,originWhere='true'){
 return `SELECT DISTINCT shown.id FROM (
   SELECT workspace_id,space_id,id AS only_id FROM ${scope} WHERE unfinished_work
   UNION ALL SELECT DISTINCT workspace_id,space_id,NULL::varchar FROM ${scope}) wanted
  JOIN execution_workspaces w ON w.id=wanted.workspace_id AND w.space_id=wanted.space_id AND (wanted.only_id IS NOT NULL OR w.cleanup_state='blocked')
  JOIN hosts h ON h.id=w.execution_host_id
  CROSS JOIN LATERAL (SELECT candidate.id FROM (
    SELECT id,space_id,sequence,originating_run_id FROM workspace_change_sets
    WHERE workspace_id=w.id AND space_id=w.space_id AND (wanted.only_id IS NULL OR id=wanted.only_id) ORDER BY sequence DESC,id DESC OFFSET 0) candidate
   JOIN runs cleanup_origin ON cleanup_origin.id=candidate.originating_run_id AND cleanup_origin.space_id=candidate.space_id
   WHERE (wanted.only_id IS NOT NULL OR (${originWhere})) AND ${visibleChangeSql(user,'candidate')}
   ORDER BY candidate.sequence DESC,candidate.id DESC LIMIT 1) shown`;
}

/** The one reader behind every workspace progress surface: exact SQL scope from
 * the caller, then Host ownership, origin Run visibility and content
 * withholding in the same query, then keyset paging. No command or writable
 * checkout path. `$1` is the Space; the caller's params follow it. */
export async function readVisibleWorkspaceChanges(db:Queryable,spaceId:string,userId:string,filter:ChangeFilter):Promise<VisibleWorkspaceChangePage>{
 const {rows,next_cursor}=await readChangePage(db,spaceId,userId,filter);
 return {entries:rows.map(visibleChange),next_cursor};
}

async function readChangePage(db:Queryable,spaceId:string,userId:string,filter:ChangeFilter):Promise<{rows:ChangeRow[];next_cursor:string|null}>{
 const limit=Math.min(Math.max(filter.limit??50,1),100);
 const params:unknown[]=[spaceId,...filter.params,userId];
 const user=`$${params.length}`;
 const unfinished=filter.unfinished?`COALESCE((${filter.unfinished}),false)`:null;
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
  SELECT c.*,${unfinished} AS unfinished_work FROM workspace_change_sets c
  JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id
  JOIN runs origin ON origin.id=c.originating_run_id AND origin.space_id=c.space_id
  LEFT JOIN task_merges m ON m.change_set_id=c.id
  WHERE c.space_id=$1 AND (${filter.where}) AND (${unfinished} OR w.cleanup_state='blocked')${keyset}
 ), shown_changes AS MATERIALIZED (${shownChangesSql('scoped_changes',user,filter.cleanupOriginWhere)}
 )`:'';
 const rows=(await db.query<ChangeRow>(`${scoped} SELECT c.id AS change_set_id,c.originating_run_id,c.revision,c.state,c.summary,c.sequence,w.created_at::text AS page_created,
  origin.status AS run_status,origin.agent_id AS run_agent_id,
  w.id AS workspace_id,w.generation,w.workspace_location_id,w.parent_workspace_id,w.target_ref,c.base_commit,c.source_commit,
  CASE WHEN w.retention_json ? 'quarantine_request' THEN COALESCE(w.inventory_json,'{}'::jsonb)
   || jsonb_build_object('quarantine_operation',(w.retention_json->'quarantine_request')-ARRAY['change','operation_id','tip','epoch','revision']::text[]) ELSE w.inventory_json END AS inventory,w.state AS workspace_state,w.baseline_mode,w.cleanup_state,w.cleanup_json,w.retention_json,w.project_id,m.id AS integration_id,m.revision AS integration_revision,m.status AS integration_status,m.attempt_id,
  m.onto_commit,m.task_commit AS candidate_commit,m.merged_commit,m.detail_json->'lifecycle' AS lifecycle,
  CASE WHEN m.id IS NOT NULL OR c.state IN ('ready','integrating','blocked')
   THEN to_char(COALESCE(m.completed_at,GREATEST(m.updated_at,c.updated_at)) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END AS integration_at,
  m.resolution_run_id,
  CASE WHEN EXISTS(SELECT 1 FROM execution_workspace_runs blocked WHERE blocked.change_set_id=c.id AND blocked.checkpoint_state='blocked')
   THEN COALESCE(m.detail_json,'{}'::jsonb)||c.verification_json||'{"checkpoint_blocked":true}'::jsonb ELSE COALESCE(m.detail_json,c.verification_json) END-'checkpoint_recovery'
   ||${checkpointRecoveryProjectionSql('c')}||CASE WHEN ${workspaceContinuationActiveSql} THEN '{"continuation_active":true}'::jsonb ELSE '{}'::jsonb END
   ||jsonb_strip_nulls(jsonb_build_object('verification_pause',${workspaceVerificationPauseSql})) AS integration_detail,
  CASE WHEN c.state<>'integrated' THEN NULL WHEN w.parent_workspace_id IS NULL THEN 'target'
   WHEN EXISTS(SELECT 1 FROM workspace_change_sets adopter WHERE adopter.workspace_id=w.parent_workspace_id AND adopter.space_id=c.space_id
    AND jsonb_typeof(adopter.verification_json->'adopted_child_change_ids')='array' AND (adopter.verification_json->'adopted_child_change_ids') ? c.id) THEN 'parent'
   ELSE 'parent_unverified' END AS landing,
  COALESCE((h.capabilities_json->>'native_workspace_integration')::boolean,false) AS native_integration,
  (SELECT CASE WHEN cfg->>'location_id'=ml.id AND 'refs/heads/'||(cfg->>'target_branch')=w.target_ref
   THEN jsonb_build_object('default_mode',cfg->>'default_mode','affected',jsonb_array_length(cfg->'affected_commands')>0,
    'full',jsonb_array_length(cfg->'full_commands')>0,'after_merge',(cfg->>'after_merge')::boolean AND ec.conversation_merge_json->>'user_id'=${user})
   WHEN ml.status='active' AND mf.status='active' AND mf.kind='code' AND w.target_ref LIKE 'refs/heads/%'
    AND h.capabilities_json->>'controlled_workspace_rebase'='true' AND h.capabilities_json->>'native_workspace_rebase'='true'
    AND (m.id IS NULL OR m.detail_json->>'background_merge_auto'='true'
     OR c.state='blocked' AND m.detail_json->'publication_plan'->>'strategy'='rebase' AND ${preparedResolutionSql})
   THEN jsonb_build_object('default_mode','inherit','affected',false,'full',false,'after_merge',false) END
   FROM workspace_locations ml JOIN project_folders mf ON mf.id=ml.project_folder_id AND mf.space_id=ml.space_id
   LEFT JOIN project_folder_execution_configs ec ON ec.project_folder_id=ml.project_folder_id AND ec.space_id=ml.space_id
   CROSS JOIN LATERAL (SELECT ec.conversation_merge_json->'config' AS cfg) settings
   WHERE ml.id=w.workspace_location_id AND ml.space_id=w.space_id AND w.owner_kind='conversation' AND w.parent_workspace_id IS NULL) AS merge_options,
  ${workspaceMergeBlockerSql} AS merge_blocker,${mergeCheckSql} AS merge_check,
  to_char(COALESCE(m.completed_at,m.updated_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS merge_ended_at,to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS merge_read_at,
  to_json(c.updated_at)#>>'{}' AS change_updated_at,${unfinished?'NOT c.unfinished_work':'false'} AS cleanup_only
  FROM ${unfinished?'scoped_changes':'workspace_change_sets'} c
  JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id JOIN hosts h ON h.id=w.execution_host_id
  JOIN runs origin ON origin.id=c.originating_run_id AND origin.space_id=c.space_id
  LEFT JOIN task_merges m ON m.change_set_id=c.id
  WHERE ${unfinished?'c.id IN (SELECT id FROM shown_changes)':`c.space_id=$1 AND (${filter.where})${keyset} AND ${visibleChangeSql(user)}`}
  ORDER BY w.created_at DESC,w.id DESC,c.sequence DESC,c.id DESC LIMIT ${limit+1}`,params)).rows;
 const writable=new Map<string,boolean>(),page=rows.slice(0,limit);
 await withholdUnreadableRepairs(db,spaceId,userId,page);
 for(const row of page){
  const project=String(row.project_id);
  if(!writable.has(project))writable.set(project,await canWriteProject(db,spaceId,project,userId));
  row.can_manage=writable.get(project);
 }
 const last=rows.length>limit?rows[limit-1]:undefined;
 return {rows:page,next_cursor:last?encodeKeyset([last.page_created,String(last.workspace_id),String(last.sequence),String(last.change_set_id)]):null};
}

/** A repair Run is not a contributor of the batch it repairs: a row names it
 * only to a reader of that Run. Few rows have one, so it is asked apart. */
async function withholdUnreadableRepairs(db:Queryable,spaceId:string,userId:string,page:ChangeRow[]):Promise<void>{
 const repairs=[...new Set(page.flatMap(row=>row.resolution_run_id?[String(row.resolution_run_id)]:[]))];
 if(!repairs.length)return;
 const readable=new Set((await db.query<{id:string}>(`SELECT repair.id FROM runs repair WHERE repair.space_id=$1 AND repair.id=ANY($3::varchar[]) AND ${runBodyReadableSql('repair','$2')}`,
  [spaceId,userId,repairs])).rows.map(run=>run.id));
 for(const row of page)if(!readable.has(String(row.resolution_run_id)))row.resolution_run_id=null;
}

/** What one row says to its reader. */
function visibleChange(row:ChangeRow):VisibleWorkspaceChange{
 const {run_status,run_agent_id,page_created:_,sequence:__,originating_run_id,cleanup_json,project_id:___,retention_json,change_updated_at,merge_ended_at,merge_read_at,...publicView}=row;
 const merge_progress=mergeProgressView(publicView.integration_detail,{state:publicView.state,attempt_id:publicView.attempt_id,ended_at:merge_ended_at,as_of:merge_read_at});
 // Attempt instructions and their history can originate in a more private Run
 // than the frozen source. Keep them in durable evidence, not shared progress.
 if(publicView.integration_detail&&typeof publicView.integration_detail==='object'){
  const {agent_repair:_,human_resolution:__,previous_detail:___,submitted_commit:____,abandon_reason:_____,verification_request:______,agent_verification_basic:_______,verification_setup_runs:________,completed_repair_runs:_________,reply_owner_run_id:__________,inline_phase_state:___________,verification_diagnostics:____________,native_request:_____________,native_submission:______________,native_publication_handoff:_______________,...progress}=publicView.integration_detail as Record<string,unknown>;
  delete progress.conversation_checks;
  delete progress.regression;
  delete progress.background_merge_run_id;
  delete progress.background_merge_auto;
  delete progress.background_merge_taken_over;
  delete progress.automatic_merge_stop;
  delete progress.background_merge_cost_left;
  delete progress.verification_receipt;
  delete progress.preverification;
  delete progress.merge_check;
  delete progress.merge_steps;
  delete progress.preverified_attempt;
  delete progress.native_target_retry_run_id;
  publicView.integration_detail=progress;
 }
 const resources=Object.values((cleanup_json??{}) as Record<string,{state?:string;error?:string}>);
 const reconciliationError=(publicView.inventory as Record<string,unknown>|null)?.reconciliation_error;
 const cleanup_retryable=resources.some(r=>r.state==='blocked')||typeof reconciliationError==='string'&&reconciliationError!=='workspace_checkpoint_blocked';
 const cleanup_errors=resources.filter(r=>r.state!=='cleaned').map(r=>r.error).filter((e):e is string=>typeof e==='string').slice(0,5);
 if((publicView.inventory as Record<string,unknown>|null)?.checkpoint_reconciliation_failed_at||(publicView.inventory as Record<string,unknown>|null)?.reconciliation_error==='workspace_checkpoint_blocked')cleanup_errors.unshift('workspace_checkpoint_blocked');
 const retention=currentRetention(retentionView(retention_json).retention,publicView.state==='open'?String(change_updated_at):null);
 return {change:WorkspaceChangeViewSchema.parse({...publicView,merge_check:mergeCheckView(publicView.merge_check),merge_progress,cleanup_errors,cleanup_retryable,...(retention?{retention}:{})}),run:{id:String(originating_run_id),status:run_status,agent_id:run_agent_id}};
}

/** Every page, for callers that need the complete visible set of a narrow
 * scope (one Run's bindings, explicit ids). Bounded; never silently partial. */
export async function readAllVisibleWorkspaceChanges(db:Queryable,spaceId:string,userId:string,filter:Omit<ChangeFilter,'cursor'|'limit'>):Promise<VisibleWorkspaceChange[]>{
 return (await readAllChangeRows(db,spaceId,userId,filter)).map(visibleChange);
}
async function readAllChangeRows(db:Queryable,spaceId:string,userId:string,filter:Omit<ChangeFilter,'cursor'|'limit'>,pages=20):Promise<ChangeRow[]>{
 const all:ChangeRow[]=[];let cursor:string|null=null;
 for(let page=0;page<pages;page+=1){
  const result:Awaited<ReturnType<typeof readChangePage>>=await readChangePage(db,spaceId,userId,{...filter,limit:100,cursor});
  all.push(...result.rows);cursor=result.next_cursor;
  if(!cursor)return all;
 }
 throw new Error('Workspace change scope exceeds the complete-read bound');
}

/** Exactly the batches each Run is bound to. Retained or pending work of other
 * turns in the same conversation is read through the conversation reader, so
 * one batch is not repeated under every later Run of the session. The Runs'
 * batches are read together, a shared one once; the answer says what one Run
 * is bound to, so a batch that cannot be shown fails for its own Runs only. */
export async function workspaceChangesForRuns(db:Queryable,spaceId:string,runIds:readonly string[],userId:string):Promise<(runId:string)=>WorkspaceChangeView[]>{
 const bound=new Map<string,Set<string>>();
 if(runIds.length)for(const {run_id,change_set_id} of (await db.query<{run_id:string;change_set_id:string}>(
  'SELECT run_id,change_set_id FROM execution_workspace_runs WHERE space_id=$1 AND run_id=ANY($2::varchar[])',[spaceId,runIds])).rows)
  bound.set(run_id,(bound.get(run_id)??new Set()).add(change_set_id));
 if(!bound.size)return ()=>[];
 const rows=await readAllChangeRows(db,spaceId,userId,{where:'c.id=ANY($2::varchar[])',params:[[...new Set([...bound.values()].flatMap(ids=>[...ids]))]]},20*bound.size);
 return runId=>rows.filter(row=>bound.get(runId)?.has(String(row.change_set_id))).map(row=>visibleChange(row).change);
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
  // Only what may be shown is authorized: blocked batches and one cleanup
  // anchor per workspace, never every batch of a workspace with a long history.
  const rows=(await db.query<{id:string;originating_run_id:string;state:string;folder_name:string|null;host_name:string;session_title:string|null;generation:number}>(`
    WITH scoped AS MATERIALIZED (
      SELECT c.id,c.space_id,c.workspace_id,c.state='blocked' AS unfinished_work
      FROM workspace_change_sets c
      JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id
      WHERE c.space_id=$1 AND w.project_id=$2 AND (c.state='blocked' OR w.cleanup_state='blocked')
    )
    SELECT c.id,c.originating_run_id,c.state,
           f.name AS folder_name,h.name AS host_name,s.title AS session_title,w.generation
      FROM (${shownChangesSql('scoped','$3')}) visible
      JOIN workspace_change_sets c ON c.id=visible.id
      JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id
      JOIN runs origin ON origin.id=c.originating_run_id AND origin.space_id=c.space_id
      JOIN hosts h ON h.id=w.execution_host_id
      LEFT JOIN workspace_locations l ON l.id=w.workspace_location_id AND l.space_id=c.space_id
      LEFT JOIN project_folders f ON f.id=l.project_folder_id AND f.space_id=c.space_id AND f.project_id=$2
      LEFT JOIN sessions s ON s.id=origin.session_id AND s.space_id=c.space_id
    ORDER BY c.updated_at DESC,c.id DESC
    LIMIT 100`,[identity.spaceId,projectId,identity.userId])).rows;
  return rows.map((row):ProjectAttentionItem=>{
   const href=`/runs/${row.originating_run_id}`;
   const summary = [row.folder_name, row.host_name, row.session_title, `Workspace #${row.generation}`].filter(Boolean).join(" · ");
   return {id:`workspace:${row.id}`,attention_class:'gate',project_id:projectId,area_kind:'workspaces',source_type:'run',source_id:row.originating_run_id,severity:'normal',title:row.state==='blocked'?'Workspace integration needs a decision':'Workspace cleanup needs attention',summary,reason:row.state==='blocked'?'workspace_integration_blocked':'workspace_cleanup_blocked',due_at:null,blocking_refs:[row.id],action_descriptors:[{label:'Open run',href}],href};
  });
 },
};
export function registerWorkspaceAttention(){projectAttentionRegistry.replace(workspaceAttentionAdapter);}
