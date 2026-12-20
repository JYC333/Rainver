import {HttpError,withQueryableTransaction,type Queryable} from '../routeUtils/common.js';
import type {ServerConfig} from '../../config.js';
import type {RunRecord} from '../runs/runRepositoryTypes.js';
import {enforce} from '../policy/service.js';
import {loadActionRegistry} from '../policy/actionRegistry.js';
import {resolveAgentActorId} from '../../db/actorResolver.js';
import {contentAccessLevelSql,contentReadSql} from '../access/contentAccessSql.js';
import {contentResourceDefinition} from '../access/contentAccessRegistry.js';
import {lockActiveProjectForMutation} from '../projects/access.js';
import {assertCurrentActor,assertOperationGrant,runActor} from '../systemActions/operations/actor.js';
import {OperationError} from '../systemActions/operations/errors.js';
import {completeTask} from './taskActions.js';
import {appendProjectWorkEvent} from './eventWriter.js';
import {CompletionRequirementsUnmet} from './taskWriteEvents.js';

/** Open work nobody is holding: `waiting_for_review` and `blocked` are a person's to release. */
export const CLOSABLE_TASK_STATUSES:ReadonlySet<string>=new Set(['inbox','ready','in_progress']);

/**
 * Closing a Task its Agent already reported finished.
 *
 * A Task dispatched as an execution Run is settled by `settlement.ts`. Work done inside a conversation has no
 * execution Run, so nothing but the Agent's own `task.complete` used to close it, and a turn that ended after
 * `task.report outcome=done` left the card open for good. This step performs that missing close, once, through the
 * same `completeTask` and the same policy action the tool uses.
 *
 * The explicit `done` report is the only evidence it accepts. A successful Run, a progress report, a similar title
 * or a delegated worker's own report closes nothing:
 *
 * - the Run succeeded, is a person's direct turn (or the coordinator's continuation of one), and was granted
 *   `task.complete`; the person, the Agent and the person's write access are checked again now;
 * - the Task's latest report, from anyone, is this turn's `done`, and nobody moved, reassigned or edited the Task
 *   since;
 * - the Task is still open work: not waiting for a person, blocked or closed, and with no execution Run, delegated
 *   worker or sub-task still unfinished.
 *
 * A missing declared output is written back as a `stuck` report, so the card says why it stayed open. Everything else
 * that stays open is visible in `task.list` as `reported_done`.
 */
export async function closeReportedTasks(db:Queryable,run:RunRecord,config:Pick<ServerConfig,'databaseUrl'>):Promise<readonly string[]>{
  if(run.status!=='succeeded'||run.mode==='dry_run'||!run.agent_id||!run.project_id||run.delegation_id
    ||(run.trigger_origin!=='manual'&&run.trigger_origin!=='continuation'))return [];
  const closed:string[]=[];
  for(const task of await candidates(db,run)){
    try{
      if(await withQueryableTransaction(db,tx=>closeOne(tx,run,task.id,config)))closed.push(task.id);
    }catch(error){
      // The person, Agent, Project or Task no longer allows the close. The report stands and the card stays open
      // with it; a transient database failure is thrown so finalization retries.
      if(!(error instanceof HttpError||error instanceof OperationError))throw error;
      process.stderr.write(`[project-work] task ${task.id} stays open after run ${run.id}: ${error instanceof Error?error.name:'refused'}\n`);
    }
  }
  return closed;
}

/**
 * `$2` is the finished Run. `turn` is that Run and, for a continuation, the coordinator's own successful Runs it continues:
 * a delegated child on the way is walked through but never counts as the reporter.
 */
const CANDIDATES_SQL=`WITH RECURSIVE lineage AS (
    SELECT r.id,r.status,r.agent_id,r.trigger_origin,r.delegation_id,r.cause_run_id,r.parent_run_id,0 AS depth
      FROM runs r WHERE r.space_id=$1 AND r.id=$2
    UNION ALL
    SELECT n.id,n.status,n.agent_id,n.trigger_origin,n.delegation_id,n.cause_run_id,n.parent_run_id,l.depth+1
      FROM lineage l JOIN runs n ON n.space_id=$1
       AND n.id=CASE WHEN l.trigger_origin='continuation' THEN l.cause_run_id WHEN l.delegation_id IS NOT NULL THEN l.parent_run_id END
     WHERE l.depth<32
  ), turn AS (
    SELECT id FROM lineage WHERE delegation_id IS NULL AND agent_id=$3 AND status='succeeded'
  ), latest AS (
    SELECT DISTINCT ON (e.subject_id) e.subject_id AS task_id,e.id AS event_id,e.correlation_id AS run_id,
           e.data_json->>'outcome' AS outcome,e.data_json->>'summary' AS summary,e.occurred_at
      FROM project_work_events e
     WHERE e.space_id=$1 AND e.subject_type='task' AND e.event_kind='task.reported'
       -- A blocker's wording and a collected file are notes about the Task, not accounts of its state.
       AND e.data_json->>'change' IS NULL AND NOT e.data_json ? 'artifact_path'
       AND e.subject_id IN (SELECT reported.subject_id FROM project_work_events reported
         WHERE reported.space_id=$1 AND reported.subject_type='task' AND reported.event_kind='task.reported'
           AND reported.correlation_id IN (SELECT id FROM turn))
     ORDER BY e.subject_id,e.occurred_at DESC,e.created_at DESC
  )
  SELECT t.id,latest.event_id,latest.summary
    FROM latest JOIN tasks t ON t.id=latest.task_id AND t.space_id=$1
   WHERE latest.outcome='done' AND latest.run_id IN (SELECT id FROM turn)
     AND t.deleted_at IS NULL AND t.project_id=$4 AND t.status=ANY($5::text[])
     AND NOT EXISTS (SELECT 1 FROM project_work_events later WHERE later.space_id=$1 AND later.subject_type='task' AND later.subject_id=t.id
       AND later.event_kind IN ('task.flow_changed','task.run_settled','task.responsibility_changed','task.content_changed')
       AND later.occurred_at>latest.occurred_at)
     AND NOT EXISTS (SELECT 1 FROM task_runs tr JOIN runs r ON r.id=tr.run_id AND r.space_id=tr.space_id
       WHERE tr.space_id=$1 AND tr.task_id=t.id
         AND (tr.run_id IN (SELECT id FROM turn) OR r.status NOT IN ('succeeded','degraded','failed','cancelled')))
     AND NOT EXISTS (SELECT 1 FROM run_delegations d LEFT JOIN runs child ON child.id=d.child_run_id AND child.space_id=d.space_id
       WHERE d.space_id=$1 AND d.parent_run_id IN (SELECT id FROM turn)
         AND COALESCE(child.status NOT IN ('succeeded','degraded','failed','cancelled'),d.completed_at IS NULL))
     AND NOT EXISTS (SELECT 1 FROM tasks sub WHERE sub.space_id=$1 AND sub.parent_task_id=t.id AND sub.deleted_at IS NULL
       AND sub.status NOT IN ('done','cancelled'))`;

type Candidate={id:string;event_id:string;summary:string|null};
async function candidates(db:Queryable,run:RunRecord,taskId?:string):Promise<Candidate[]>{
  return (await db.query<Candidate>(`${CANDIDATES_SQL} ${taskId?'AND t.id=$6':''} ORDER BY t.id`,
    [run.space_id,run.id,run.agent_id,run.project_id,[...CLOSABLE_TASK_STATUSES],...(taskId?[taskId]:[])])).rows;
}

async function closeOne(db:Queryable,run:RunRecord,taskId:string,config:Pick<ServerConfig,'databaseUrl'>):Promise<boolean>{
  const actor=await runActor(db,run);
  if(actor.effective_origin!=='manual')return false;
  // Project → person → Run → Task, the order of the same Run's own commands.
  await lockActiveProjectForMutation(db,run.space_id,run.project_id!);
  await assertCurrentActor(db,actor,true,true);
  await assertOperationGrant(db,actor,'task.complete');
  const person=actor.on_behalf_of_user_id!;
  const visible=(await db.query(`SELECT t.id FROM tasks t WHERE t.id=$1 AND t.space_id=$2 AND ${contentReadSql('task','t','$3')}
    AND ${contentAccessLevelSql({definition:contentResourceDefinition('task')!,alias:'t',userExpr:'$3'})}='full' FOR UPDATE OF t`,
    [taskId,run.space_id,person])).rows[0];
  // Read again under the Task lock: a report, a move or a new Run since the scan takes it out.
  const task=visible?(await candidates(db,run,taskId))[0]:undefined;
  if(!task)return false;
  const actorId=await resolveAgentActorId(db,run.space_id,run.agent_id!);
  const key=`closeout:${taskId}:${task.event_id}`;
  const stuck=(summary:string,data:Record<string,unknown>)=>appendProjectWorkEvent(db,{spaceId:run.space_id,projectId:run.project_id!,
    eventKind:'task.reported',subjectType:'task',subjectId:taskId,actorId,correlationId:run.id,runId:run.id,causationId:task.event_id,
    idempotencyKey:`task.reported:${key}`,data:{summary,outcome:'stuck',...data}});
  const policy=await enforce({databaseUrl:config.databaseUrl,auditTransaction:db},await loadActionRegistry(),{action:'task.complete',force_record:true,
    actor_type:'agent',actor_id:run.agent_id!,space_id:run.space_id,resource_space_id:run.space_id,resource_type:'task',resource_id:taskId,run_id:run.id,
    context:{action_id:'task.complete',trigger_origin:actor.effective_origin,instructed_by_user_id:person,via_run_close_out:true},
    metadata_json:{via_run_close_out:true}});
  if(policy.status==='error')throw new Error('Task close-out audit unavailable');
  if(policy.status!=='allow'){
    await stuck('Reported finished, but a policy did not allow closing it automatically. A person can close it on the Board.',{code:'policy_denied'});
    return false;
  }
  try{
    await completeTask(db,{spaceId:run.space_id,actorId,agentId:run.agent_id!,runId:run.id,instructedByUserId:person,projectId:run.project_id!,idempotencyKey:key},
      {task_id:taskId,summary:(task.summary??'Reported finished').slice(0,2000),reported_event_id:task.event_id});
    return true;
  }catch(error){
    if(!(error instanceof CompletionRequirementsUnmet))throw error;
    const outputs=error.unacknowledged.map(reason=>reason.replace(/^required_output:/,'')).join(', ');
    await stuck(`Reported finished, but it stays open because these required outputs are missing: ${outputs}. Attach them, or close the Task on the Board.`,
      {code:'completion_requirements_unmet',missing:error.unacknowledged});
    return false;
  }
}
