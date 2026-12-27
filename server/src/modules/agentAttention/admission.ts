import {ATTENTION_SCOPE_CHANGED,type AgentWorkIdentity} from '@rainver/protocol';
import {isOperationTransaction} from '../../db/operationTransaction.js';
import {lockActivePerson} from '../access/activePerson.js';
import {contentReadSql} from '../access/contentAccessSql.js';
import {lockDemotionReleaseClosure} from '../contentAccess/demotionReleaseClosure.js';
import {STOPPED_MERGE_STATUSES} from '../hosts/taskMergeStatuses.js';
import {HttpError,type Queryable} from '../routeUtils/common.js';
import { canonical } from "../systemActions/operations/requestIdentity.js";
import { AgentAttentionRepository, type ExtraSubject, type RunFact, type TaskFact, type WorkTarget } from "./repository.js";
import { subjectId } from "./subjectIdentity.js";

export interface AdmittedAttention {
  readonly userId: string;
  readonly spaceId: string;
  readonly identity: AgentWorkIdentity;
  readonly runs: RunFact[];
  readonly tasks: TaskFact[];
  readonly extras: ExtraSubject[];
}

/**
 * Reuse an already-locked admission within the same host-branded operation
 * transaction (`authorize` -> `execute`, or double `authorizeResult` on replay).
 * Each `operationTransaction` creates a fresh port for one transaction lifetime
 * and invalidates it on close, so cached entries never cross transactions.
 */
const admittedInOperationTx = new WeakMap<Queryable, Map<string, AdmittedAttention>>();

/** Something joined or left the locked spectrum meanwhile. Nothing was written; asking again admits the new one. */
const scopeChanged=()=>new HttpError(409,'Attention scope changed',{code:ATTENTION_SCOPE_CHANGED});

type ScopeKind='project'|'proposal'|'message'|'authorization'|'task'|'merge';
type LockScope={runs:string[]}&Record<ScopeKind,string[]>;

/**
 * The ids an admission locks, without loading any Run fact. Everything the
 * canonical reader can later turn into a subject of these Runs is included, so
 * the set may name a row that contributes nothing. It must never miss one:
 * `admitAttention` refuses facts outside it.
 */
async function lockScope(db:Queryable,repository:AgentAttentionRepository,userId:string,target:WorkTarget):Promise<LockScope>{
 const {space_id:spaceId,identity}=target;
 const runs=(await repository.targetRunIds(userId,target)).sort();
 const {rows}=runs.length?await db.query<{kind:ScopeKind;id:string}>(`WITH member AS MATERIALIZED (
   SELECT id,session_id,run_group_id,contract_snapshot_json->>'workspace_merge_change_set_id' IS NOT NULL AS merges
     FROM runs WHERE space_id=$2 AND id=ANY($3::varchar[])
  ), conversation AS (
   SELECT session_id AS id FROM member
   UNION SELECT g.session_id FROM member m JOIN agent_run_groups g ON g.space_id=$2 AND g.id=m.run_group_id
  ), task AS MATERIALIZED (
   SELECT t.id FROM tasks t WHERE t.space_id=$2 AND t.deleted_at IS NULL AND ${contentReadSql('task','t','$1')} AND t.id IN (
     SELECT link.task_id FROM task_runs link WHERE link.space_id=$2 AND link.run_id=ANY($3::varchar[])
     UNION SELECT p.source_task_id FROM plans p WHERE p.space_id=$2 AND p.root_run_id=ANY($3::varchar[])
     UNION SELECT p.source_task_id FROM plan_node_runs link
       JOIN plan_nodes n ON n.id=link.plan_node_id AND n.space_id=link.space_id
       JOIN plan_versions v ON v.id=n.plan_version_id AND v.space_id=n.space_id
       JOIN plans p ON p.id=v.plan_id AND p.space_id=v.space_id
       WHERE link.space_id=$2 AND link.run_id=ANY($3::varchar[]))
  )
  SELECT 'project' AS kind,s.project_id AS id FROM conversation c JOIN sessions s ON s.space_id=$2 AND s.id=c.id WHERE s.project_id IS NOT NULL
  UNION SELECT 'project',g.project_id FROM member m JOIN agent_run_groups g ON g.space_id=$2 AND g.id=m.run_group_id WHERE g.project_id IS NOT NULL
  UNION SELECT 'proposal',id FROM proposals WHERE space_id=$2 AND created_by_run_id=ANY($3::varchar[])
  UNION SELECT 'message',id FROM messages WHERE space_id=$2 AND run_id=ANY($3::varchar[]) AND role='assistant'
  UNION SELECT 'message',notice.id FROM member m JOIN messages notice ON notice.space_id=$2 AND notice.session_id=m.session_id
    WHERE m.merges AND notice.role='system' AND notice.metadata_json->>'execution_event'='workspace_integration'
      AND notice.metadata_json->'execution_details'->>'run_id'=m.id
  UNION SELECT 'authorization',id FROM authorization_requests WHERE space_id=$2 AND run_id=ANY($3::varchar[]) AND status='pending'
  UNION SELECT 'task',id FROM task
  UNION SELECT 'merge',m.id FROM task_merges m JOIN task ON task.id=m.task_id WHERE m.space_id=$2 AND m.status=ANY($4::text[])`,
  [userId,spaceId,runs,STOPPED_MERGE_STATUSES]):{rows:[]};
 const scope:LockScope={runs,project:[],proposal:[],message:[],authorization:[],task:[],merge:[]};
 for(const {kind,id} of rows)scope[kind].push(id);
 if(identity.kind==='task'&&!scope.task.includes(identity.source_id))scope.task.push(identity.source_id);
 for(const ids of Object.values(scope))ids.sort();
 return scope;
}

/** READ COMMITTED facts can see a row committed after the scope was confirmed. */
function outsideScope(scope:LockScope,facts:{runs:RunFact[];tasks:TaskFact[];extras:ExtraSubject[]}){
 const locked=new Set(Object.entries(scope).flatMap(([kind,ids])=>ids.map(id=>`${kind}:${id}`)));
 return [
  ...facts.runs.flatMap(r=>[`runs:${r.id}`,...(r.message_id?[`message:${r.message_id}`]:[]),...(r.authorization_request_id?[`authorization:${r.authorization_request_id}`]:[])]),
  ...facts.tasks.map(t=>`task:${t.id}`),
  ...facts.extras.map(e=>e.subject.kind==='task_merge'?`merge:${e.subject.merge_id}`:`${e.subject.kind}:${subjectId(e.subject)}`),
 ].some(key=>!locked.has(key));
}

/**
 * Discover the ids of the complete connected spectrum, lock them, confirm the
 * same spectrum under the locks, and only then read its facts, once. The
 * canonical projector still decides visibility; discovery grants no reach.
 */
export async function admitAttention(db:Queryable,userId:string,spaceId:string,identity:AgentWorkIdentity):Promise<AdmittedAttention>{
 const cacheKey = `${userId}:${spaceId}:${identity.kind}:${identity.source_id}`;
 const inOpTx = isOperationTransaction(db);
 if (inOpTx) {
  const cached = admittedInOperationTx.get(db)?.get(cacheKey);
  if (cached) return cached;
 }
 const target:WorkTarget={space_id:spaceId,identity};
 const repository = new AgentAttentionRepository(db);
 const before=await lockScope(db,repository,userId,target);
 const root=before.runs[0]??before.task[0];
 if(root)await lockDemotionReleaseClosure(db,{spaceId,userId},{
  resource:{type:before.runs.length?'run':'task',id:root},runIds:before.runs,artifactIds:[],proposalIds:before.proposal,taskIds:before.task,additionalProjectIds:before.project,
 });
 else await lockActivePerson(db,spaceId,userId);
 for(const [table,ids] of [['messages',before.message],['authorization_requests',before.authorization],['task_merges',before.merge]] as const){
  if(ids.length)await db.query(`SELECT id FROM ${table} WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE`,[spaceId,ids]);
 }
 const after=await lockScope(db,repository,userId,target);
 if(canonical(before)!==canonical(after))throw scopeChanged();
 const facts=await repository.facts(userId,target,"read_state",{selectedRunIds:after.runs,includeReads:false});
 if(outsideScope(after,facts))throw scopeChanged();
 const admitted:AdmittedAttention={
  userId,
  spaceId,
  identity,
  runs:facts.runs,
  tasks:facts.tasks,
  extras:facts.extras,
 };
 if (inOpTx) {
  let entries = admittedInOperationTx.get(db);
  if (!entries) {
   entries = new Map();
   admittedInOperationTx.set(db, entries);
  }
  entries.set(cacheKey, admitted);
 }
 return admitted;
}
