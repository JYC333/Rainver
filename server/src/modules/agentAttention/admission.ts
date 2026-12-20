import type {AgentWorkIdentity} from '@rainver/protocol';
import {isOperationTransaction} from '../../db/operationTransaction.js';
import {lockActivePerson} from '../access/activePerson.js';
import {lockDemotionReleaseClosure} from '../contentAccess/demotionReleaseClosure.js';
import {HttpError,type Queryable} from '../routeUtils/common.js';
import {canonical} from '../systemActions/operations/repository.js';
import {AgentAttentionRepository,type ExtraSubject,type RunFact,type TaskFact,type WorkTarget} from './repository.js';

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

/** Discover the complete connected spectrum before taking any domain lock.
 * The canonical projector still decides visibility; discovery grants no reach. */
export async function admitAttention(db:Queryable,userId:string,spaceId:string,identity:AgentWorkIdentity):Promise<AdmittedAttention>{
 const cacheKey = `${userId}:${spaceId}:${identity.kind}:${identity.source_id}`;
 const inOpTx = isOperationTransaction(db);
 if (inOpTx) {
  const cached = admittedInOperationTx.get(db)?.get(cacheKey);
  if (cached) return cached;
 }
 const target:WorkTarget={space_id:spaceId,identity};
 const repository = new AgentAttentionRepository(db);
 const discover=async()=>{
  const runs=await repository.targetRunIds(userId,target);
  const scopeRows=runs.length?(await db.query<{project_id:string|null}>(`SELECT s.project_id FROM runs r JOIN sessions s ON s.space_id=r.space_id AND s.id=r.session_id WHERE r.space_id=$1 AND r.id=ANY($2::varchar[])
   UNION SELECT g.project_id FROM runs r JOIN agent_run_groups g ON g.space_id=r.space_id AND g.id=r.run_group_id WHERE r.space_id=$1 AND r.id=ANY($2::varchar[])
   UNION SELECT s.project_id FROM runs r JOIN agent_run_groups g ON g.space_id=r.space_id AND g.id=r.run_group_id JOIN sessions s ON s.space_id=g.space_id AND s.id=g.session_id WHERE r.space_id=$1 AND r.id=ANY($2::varchar[])`,[spaceId,runs])).rows:[];
  const projects=[...new Set(scopeRows.flatMap(r=>r.project_id?[r.project_id]:[]))].sort();
  const proposals=runs.length?(await db.query<{id:string}>('SELECT id FROM proposals WHERE space_id=$1 AND created_by_run_id=ANY($2::varchar[]) ORDER BY id',[spaceId,runs])).rows.map(r=>r.id):[];
  const facts=await repository.facts(userId,target,"read_state",{selectedRunIds:runs,includeReads:false});
  const tasks=[...new Set([...(identity.kind==='task'?[identity.source_id]:[]),...facts.tasks.map(t=>t.id)])].sort();
  const messages=facts.runs.flatMap(r=>r.message_id?[r.message_id]:[]).sort();
  const authorizations=facts.runs.flatMap(r=>r.authorization_request_id?[r.authorization_request_id]:[]).sort();
  const merges=facts.extras.flatMap(e=>e.subject.kind==='task_merge'?[e.subject.merge_id]:[]).sort();
  const revisions={
   runs:facts.runs.map(r=>({id:r.id,attempt:r.attempt_id,message:r.message_id,revision:r.message_revision})),
   tasks:facts.tasks.map(t=>({id:t.id,updated_at:t.updated_at})),
   extras:facts.extras.map(e=>e.subject),
  };
  return {
   snapshot:{runs:[...runs].sort(),projects,proposals,tasks,messages,authorizations,merges,revisions},
   facts,
  };
 };
 const before=await discover();
 const root=before.snapshot.runs[0]??before.snapshot.tasks[0];
 if(root)await lockDemotionReleaseClosure(db,{spaceId,userId},{
  resource:{type:before.snapshot.runs.length?'run':'task',id:root},runIds:before.snapshot.runs,artifactIds:[],proposalIds:before.snapshot.proposals,taskIds:before.snapshot.tasks,additionalProjectIds:before.snapshot.projects,
 });
 else await lockActivePerson(db,spaceId,userId);
 for(const [table,ids] of [['messages',before.snapshot.messages],['authorization_requests',before.snapshot.authorizations],['task_merges',before.snapshot.merges]] as const){
  if(ids.length)await db.query(`SELECT id FROM ${table} WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE`,[spaceId,ids]);
 }
 const after=await discover();
 if(canonical(before.snapshot)!==canonical(after.snapshot))throw new HttpError(409,'Attention scope changed');
 const admitted:AdmittedAttention={
  userId,
  spaceId,
  identity,
  runs:after.facts.runs,
  tasks:after.facts.tasks,
  extras:after.facts.extras,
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
