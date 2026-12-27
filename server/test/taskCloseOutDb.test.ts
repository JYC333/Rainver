import {randomUUID} from 'node:crypto';
import {beforeEach,describe,expect,it} from 'vitest';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedRun,seedSpaceMember,seedSpaceOwnerProject} from './support/domainSeeds.js';
import { loadRuntimeConfig as loadConfig } from './support/runtimeConfig.js';
import {PgTaskRepository} from '../src/modules/tasks/repository.js';
import {readProjectAgentTasks} from '../src/modules/tasks/agentTaskRead.js';
import {PgRunRepository} from '../src/modules/runs/repository.js';
import {CliAgentToolTransport} from '../src/modules/runs/cliToolTransport.js';
import {runSettlement} from '../src/composition/runSettlement.js';
import {persistRunContextTaint} from '../src/modules/runs/contextTaint.js';
import {registerProjectWorkRunFinalizationReconciler} from '../src/modules/projectWork/finalizationReconciler.js';
import {getProjectBoard} from '../src/modules/projectWork/boardReadModel.js';

/** The Board closes with the work an Agent reported finished in a conversation turn, and with nothing less. */
const db=useTestDatabase(import.meta.filename);
const TOOLS=['task.list','task.create','task.create_batch','task.report','task.complete','task.request_review','task.set_status'];
let space:string,owner:string,member:string,project:string,agentId:string,version:string,task:string;
let config:ReturnType<typeof loadConfig>;

async function turn(options:{user?:string;agent?:string;version?:string;trigger?:string;parent?:string;cause?:string;delegation?:string;tools?:string[]}={}){
  const id=randomUUID(),user=options.user??owner,agent=options.agent??agentId;
  await seedRun(db.pool,{id,space,owner:user,agent,version:options.version??version,existingAgent:true});
  await db.pool.query(`UPDATE runs SET project_id=$2,instructed_by_user_id=$3,status='running',trigger_origin=$4,parent_run_id=$5,cause_run_id=$6,delegation_id=$7,permission_snapshot_json=$8::jsonb WHERE id=$1`,
    [id,project,user,options.trigger??'manual',options.parent??null,options.cause??null,options.delegation??null,JSON.stringify({tool_grants:(options.tools??TOOLS).map(action_id=>({action_id}))})]);
  return id;
}
const load=async(id:string)=>(await new PgRunRepository(db.pool).getRun(space,id))!;
const call=async(run:string,name:string,body:object):Promise<any>=>new CliAgentToolTransport(config).call(await load(run) as any,{id:randomUUID(),name,arguments:body as any});
const reportDone=(run:string,id=task)=>call(run,'task.report',{task_id:id,summary:'The note is written.',outcome:'done'});
const status=async(id=task)=>(await db.pool.query('SELECT status FROM tasks WHERE id=$1',[id])).rows[0].status;
const events=async(id=task)=>(await db.pool.query('SELECT id,event_kind,causation_id,data_json FROM project_work_events WHERE subject_id=$1 ORDER BY occurred_at,created_at',[id])).rows;
/** What finalization does with a Run that ended this way. */
async function finish(run:string,ended='succeeded'){
  await db.pool.query('UPDATE runs SET status=$2,ended_at=now() WHERE id=$1',[run,ended]);
  const record=await load(run);
  const step=runSettlement(config,db.pool).reconcilers(record).find(s=>s.key==='project_work')!;
  await step.settle(record);
}
const createTask=async(values:Record<string,unknown>={})=>(await new PgTaskRepository(db.pool).createTask({spaceId:space,userId:owner},
  {project_id:project,title:'Write the note',status:'in_progress',visibility:'space_shared',...values} as any)).id;

beforeEach(async()=>{
  await resetTables(db.pool,['spaces','users'],{cascade:true});
  [space,owner,member,project,agentId,version]=Array.from({length:6},()=>randomUUID()) as [string,string,string,string,string,string];
  await seedSpaceOwnerProject(db.pool,{space,owner,project,spaceType:'team'});
  await seedSpaceMember(db.pool,{space,user:member});
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`,[randomUUID(),space,project,member]);
  // The seed creates the Agent with its first Run.
  await seedRun(db.pool,{id:randomUUID(),space,owner,agent:agentId,version});
  config=loadConfig({SERVER_DATABASE_URL:db.connectionUri});
  registerProjectWorkRunFinalizationReconciler(config);
  task=await createTask();
});

describe('a Task reported finished in a conversation turn',()=>{
  it('closes once when the turn succeeds, in the Done column, with the report as its cause and the same audit as task.complete',async()=>{
    const run=await turn(),reported=await reportDone(run);
    expect(reported.body.data).toMatchObject({task_status:'in_progress',close_out:'when_this_turn_succeeds'});
    expect(await status()).toBe('in_progress');
    expect(await readProjectAgentTasks(db.pool,{spaceId:space,userId:owner,projectId:project},{})).toEqual([expect.objectContaining({task_id:task,reported_done:true})]);
    await finish(run);
    expect(await status()).toBe('done');
    const board=await getProjectBoard(db.pool,{spaceId:space,userId:owner},project);
    const card=board.cards.find(c=>c.id===task)! as any;
    expect((board.columns as any[]).find(c=>c.key===card.column_key||c.id===card.column_key)).toMatchObject({key:'done',label:'Done'});
    const before=await events();
    expect(before.at(-1)).toMatchObject({event_kind:'task.flow_changed',causation_id:reported.body.data.event_id,data_json:{from:'in_progress',to:'done',via:'agent',run_id:run}});
    expect(before.filter(e=>e.event_kind==='task.reported')).toHaveLength(1);
    expect((await db.pool.query("SELECT decision FROM policy_decision_records WHERE run_id=$1 AND action='task.complete'",[run])).rows).toEqual([{decision:'allow'}]);
    await finish(run);
    expect(await events()).toEqual(before);
    expect((await readProjectAgentTasks(db.pool,{spaceId:space,userId:owner,projectId:project},{}))[0]).not.toHaveProperty('reported_done');
  });

  it('carries an inherited browser read from list to create, report and close',async()=>{
    const run=await turn();
    await persistRunContextTaint(db.pool,{runId:run,spaceId:space,instructingUserId:owner,runVisibility:'private',
      items:[{ownerUserId:owner,visibility:'private',pluginReadOwner:true}],pluginReads:[{plugin_id:'core:browser_page',data_class:'sensitive',owner_user_id:owner}]});
    const listed=await call(run,'task.list',{});
    expect(JSON.stringify(listed)).toContain(task);
    const created=await call(run,'task.create',{title:'Compare the two plans'});
    expect(created.httpStatus,JSON.stringify(created.body)).toBe(201);
    const id=created.body.data.task_id as string;
    const batch=await call(run,'task.create_batch',{request_summary:'Two follow-ups',tasks:[{title:'First'},{title:'Second'}]});
    expect(batch).toMatchObject({ok:true,created_count:2});
    expect((await call(run,'task.complete',{task_id:task,summary:'Closed in the turn'})).httpStatus).toBe(200);
    expect((await reportDone(run,id)).httpStatus).toBe(200);
    await finish(run);
    expect([await status(),await status(id)]).toEqual(['done','done']);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM tasks WHERE project_id=$1 AND status<>'done'",[project])).rows[0].n).toBe(2);
  });

  it('stays open with the reason written on it when a declared output is missing, and says so once',async()=>{
    await db.pool.query(`UPDATE tasks SET required_outputs_json='["report"]' WHERE id=$1`,[task]);
    const run=await turn();
    await reportDone(run);await finish(run);await finish(run);
    expect(await status()).toBe('in_progress');
    const notes=(await events()).filter(e=>e.event_kind==='task.reported');
    expect(notes).toHaveLength(2);
    expect(notes[1]!.data_json).toMatchObject({outcome:'stuck',code:'completion_requirements_unmet',missing:['required_output:report'],summary:expect.stringContaining('report')});
  });

  it.each(['failed','cancelled','degraded','waiting_for_review'])('stays open when the turn ends %s',async ended=>{
    const run=await turn();await reportDone(run);await finish(run,ended);
    expect(await status()).toBe('in_progress');
  });

  it('is not closed by a successful turn that reported progress, got stuck, or said nothing',async()=>{
    for(const outcome of ['progress','stuck',null]){
      const run=await turn();
      if(outcome)await call(run,'task.report',{task_id:task,summary:'Half of it',outcome});
      await finish(run);
      expect(await status(),String(outcome)).toBe('in_progress');
    }
  });

  it('leaves a Task a person holds, moved or took over after the report',async()=>{
    for(const hold of ['waiting_for_review','blocked']){
      const held=await createTask({title:hold}),run=await turn();
      await reportDone(run,held);
      await db.pool.query('UPDATE tasks SET status=$2 WHERE id=$1',[held,hold]);
      await finish(run);
      expect(await status(held)).toBe(hold);
    }
    const run=await turn();await reportDone(run);
    await new PgTaskRepository(db.pool).updateTask({spaceId:space,userId:owner},task,{status:'ready'});
    await finish(run);
    expect(await status()).toBe('ready');
  });

  it('leaves a Task whose own execution, sub-task or delegated work is unfinished',async()=>{
    const child=await createTask({title:'Sub-task'});
    await db.pool.query('UPDATE tasks SET parent_task_id=$2 WHERE id=$1',[child,task]);
    const first=await turn();await reportDone(first);await finish(first);
    expect(await status()).toBe('in_progress');
    await db.pool.query("UPDATE tasks SET status='done' WHERE id=$1",[child]);
    const executing=await turn();
    await db.pool.query("INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) VALUES($1,$2,$3,$4,'primary',now())",[randomUUID(),space,task,executing]);
    const second=await turn();await reportDone(second);await finish(second);
    expect(await status()).toBe('in_progress');
  });

  it('is not closed by a delegated or unattended Run, whose report says who closes it',async()=>{
    const parent=await turn();
    for(const options of [{trigger:'delegation',parent},{trigger:'automation'}]){
      const run=await turn(options),reported=await reportDone(run);
      expect(reported.httpStatus,JSON.stringify(reported.body)).toBe(200);
      expect(reported.body.data.close_out).toBe('left_to_coordinator_or_person');
      await finish(run);
      expect(await status()).toBe('in_progress');
    }
  });

  it('lets the coordinator\'s continuation close what its earlier turn reported, and no other Agent\'s',async()=>{
    const child=await createTask({title:'Sub-task'});
    await db.pool.query('UPDATE tasks SET parent_task_id=$2 WHERE id=$1',[child,task]);
    const first=await turn();await reportDone(first);await finish(first);
    expect(await status()).toBe('in_progress');
    await db.pool.query("UPDATE tasks SET status='done' WHERE id=$1",[child]);
    const other=randomUUID(),otherVersion=randomUUID();await seedRun(db.pool,{id:randomUUID(),space,owner,agent:other,version:otherVersion});
    await finish(await turn({agent:other,version:otherVersion}));
    expect(await status()).toBe('in_progress');
    // A failed turn's claim is not carried forward either.
    await db.pool.query("UPDATE runs SET status='failed' WHERE id=$1",[first]);
    await finish(await turn({trigger:'continuation',cause:first}));
    expect(await status()).toBe('in_progress');
    await db.pool.query("UPDATE runs SET status='succeeded' WHERE id=$1",[first]);
    await finish(await turn({trigger:'continuation',cause:first}));
    expect(await status()).toBe('done');
  });

  it('stays open when the person lost write access, or the Run was never granted task.complete',async()=>{
    const ungranted=await turn({tools:['task.report']});await reportDone(ungranted);await finish(ungranted);
    expect(await status()).toBe('in_progress');
    const run=await turn({user:member});
    expect((await reportDone(run)).httpStatus).toBe(200);
    await db.pool.query("UPDATE project_members SET role='viewer' WHERE user_id=$1",[member]);
    await finish(run);
    expect(await status()).toBe('in_progress');
  });

  it('never reaches a private Task of somebody else, or leaves a trace of it',async()=>{
    const run=await turn({user:member}),hidden=await createTask({title:'Private',visibility:'private'});
    const refused=await reportDone(run,hidden);
    expect(refused).toMatchObject({httpStatus:404,body:{error:{code:'operation_not_found'}}});
    await finish(run);
    expect(await status(hidden)).toBe('in_progress');
    expect((await events(hidden)).filter(e=>e.event_kind==='task.reported')).toEqual([]);
  });
});
