import {randomUUID} from 'node:crypto';
import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedSpaceOwnerProject,seedSpaceMember} from './support/domainSeeds.js';
import {waitForLockWaiter} from './support/lockWait.js';
import {buildModuleServer} from './support/moduleServer.js';
import {tasksModule} from '../src/modules/tasks/index.js';
import {systemActionsModule} from '../src/modules/systemActions/index.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {PgTaskRepository} from '../src/modules/tasks/repository.js';
import {loadConfig} from '../src/config.js';
const db=useTestDatabase(import.meta.filename);
let space:string,owner:string,project:string,taskId:string,boardId:string,columnId:string;
let app:ReturnType<typeof buildModuleServer>;
const identity=()=>({spaceId:space,userId:owner});
const formal=(changes:object,key=randomUUID())=>app.inject({method:'POST',url:`/api/v1/tasks/${taskId}/space-board-placement`,headers:{'idempotency-key':key},payload:{changes}});
const generic=(changes:object,key=randomUUID())=>app.inject({method:'POST',url:'/api/v1/actions/task.place_in_space_board',headers:{'idempotency-key':key},payload:{task_id:taskId,changes}});
const row=async()=> (await db.pool.query('SELECT title,project_id,board_id,column_id,status,updated_at FROM tasks WHERE id=$1',[taskId])).rows[0];
beforeEach(async()=>{
  await resetTables(db.pool,['spaces','users'],{cascade:true});
  space=randomUUID();owner=randomUUID();project=randomUUID();
  await seedSpaceOwnerProject(db.pool,{space,owner,project});
  const repository=new PgTaskRepository(db.pool);
  taskId=(await repository.createTask(identity(),{title:'Standalone',visibility:'private'})).id;
  boardId=(await repository.createBoard(identity(),{name:'Space board'})).id;
  columnId=(await db.pool.query("SELECT id FROM board_columns WHERE board_id=$1 AND status_key='in_progress'",[boardId])).rows[0]!.id;
  app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[tasksModule,systemActionsModule]);
  __setAuthIdentityForTests(identity());
});
afterEach(async()=>{__setAuthIdentityForTests(null);await app?.close();});
it.each([
  ['50%', '50% done', '500 widgets'],
  ['one_two', 'one_two', 'one-two'],
  ['path\\file', 'path\\file', 'pathfile'],
])('matches %s literally in Task titles and descriptions', async (query, literal, similar) => {
  const repository = new PgTaskRepository(db.pool);
  const byTitle = await repository.createTask(identity(), { title: literal, visibility: 'private' });
  const byDescription = await repository.createTask(identity(), { title: 'Description match', description: literal, visibility: 'private' });
  await repository.createTask(identity(), { title: similar, description: similar, visibility: 'private' });

  const response = await app.inject({ method: 'GET', url: '/api/v1/tasks?' + new URLSearchParams({ q: query }) });
  expect(response.statusCode).toBe(200);
  const { items, total } = response.json();
  expect(total).toBe(2);
  expect(items.map((item: { id: string }) => item.id).sort()).toEqual([byTitle.id, byDescription.id].sort());
});

it('commits placement with contract edits once and shares formal/generic replay',async()=>{
  const key=randomUUID(),changes={board_id:boardId,column_id:columnId,title:'Edited together',max_runs:3,tags:['keep']};
  const one=await formal(changes,key);expect(one.statusCode,one.body).toBe(200);
  expect(one.json().data).toMatchObject({task_id:taskId,board_id:boardId,column_id:columnId,status:'in_progress'});
  expect(one.headers['cache-control']).toContain('no-store');
  const after=await row();
  expect((await generic(changes,key)).json()).toEqual(one.json());expect(await row()).toEqual(after);
  expect((await generic({...changes,title:'Changed'},key)).json().error.code).toBe('idempotency_key_reused');
  const next=await new PgTaskRepository(db.pool).createBoard(identity(),{name:'Next board'});
  expect((await formal({board_id:next.id})).json().data).toMatchObject({board_id:next.id,column_id:null,status:'in_progress'});
  expect((await formal({board_id:null,column_id:null})).json().data).toMatchObject({board_id:null,column_id:null});
});
it('closes raw PATCH placement and refuses Project/reparent/lifecycle bypass',async()=>{
  expect((await app.inject({method:'PATCH',url:`/api/v1/tasks/${taskId}`,payload:{board_id:boardId,title:'Bypass'}})).statusCode).toBe(422);
  for(const changes of [{board_id:boardId,project_id:project},{board_id:boardId,status:'done'},{board_id:boardId,deleted_at:new Date().toISOString()}])expect((await formal(changes)).statusCode).toBe(422);
  expect((await row()).title).toBe('Standalone');
  await db.pool.query('UPDATE tasks SET project_id=$2 WHERE id=$1',[taskId,project]);
  expect((await formal({board_id:boardId})).statusCode).toBe(404);
});
it('rechecks current read authority on replay and hides foreign or Project destinations',async()=>{
  const key=randomUUID(),changes={board_id:boardId};expect((await formal(changes,key)).statusCode).toBe(200);
  const stranger=randomUUID();await seedSpaceMember(db.pool,{space,user:stranger});
  __setAuthIdentityForTests({spaceId:space,userId:stranger});expect((await formal(changes,key)).statusCode).toBe(404);
  __setAuthIdentityForTests(identity());
  await db.pool.query('UPDATE boards SET project_id=$2 WHERE id=$1',[boardId,project]);
  expect((await formal(changes)).statusCode).toBe(404);
  expect((await formal({board_id:randomUUID()})).statusCode).toBe(404);
  await db.pool.query("UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2",[space,owner]);
  expect((await formal(changes,key)).statusCode).toBe(404);
});
it('does not turn a concurrent Task reparent into a Project write',async()=>{
  const client=await db.pool.connect();let pending:Promise<unknown>|undefined;
  try{
    await client.query('BEGIN');await client.query('UPDATE tasks SET project_id=$2 WHERE id=$1',[taskId,project]);
    pending=Promise.resolve(formal({board_id:boardId,title:'Unsafe reparent'}));
    await waitForLockWaiter(db.pool);await client.query('COMMIT');
    expect((await pending as {statusCode:number}).statusCode).toBe(404);
    expect(await row()).toMatchObject({title:'Standalone',project_id:project,board_id:null});
  }finally{await client.query('ROLLBACK');client.release();await pending;}
});
it('refuses a concurrent same-key placement, then replays the committed contract without another write',async()=>{
  const client=await db.pool.connect(),key=randomUUID(),changes={board_id:boardId,title:'Once'};
  let pending:ReturnType<typeof formal>|undefined;
  try{
    await client.query('BEGIN');await client.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[taskId]);
    pending=formal(changes,key);await waitForLockWaiter(db.pool);
    const busy=await generic(changes,key);expect(busy.statusCode,busy.body).toBe(409);expect(busy.json().error.code).toBe('idempotency_in_progress');
    await client.query('COMMIT');const first=await pending;expect(first.statusCode,first.body).toBe(200);
    const saved=await row();expect((await generic(changes,key)).json()).toEqual(first.json());expect(await row()).toEqual(saved);
  }finally{await client.query('ROLLBACK');client.release();await pending;}
});
it('keeps the stored completion gate even when a placement request also edits the contract',async()=>{
  await db.pool.query('UPDATE tasks SET required_outputs_json=$2::jsonb WHERE id=$1',[taskId,JSON.stringify(['report'])]);
  const before=await row();
  const done=(await db.pool.query("SELECT id FROM board_columns WHERE board_id=$1 AND status_key='done'",[boardId])).rows[0]!.id;
  const refused=await formal({column_id:done,required_outputs_json:[],title:'Premature'});
  expect(refused.statusCode,refused.body).toBe(422);expect(refused.json().error.metadata.code).toBe('completion_requirements_unmet');
  expect(await row()).toEqual(before);
  expect((await db.pool.query('SELECT required_outputs_json FROM tasks WHERE id=$1',[taskId])).rows[0]!.required_outputs_json).toEqual(['report']);
});
it('rolls back metadata, placement and receipt when required audit storage fails',async()=>{
  await db.pool.query("CREATE FUNCTION refuse_space_placement_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='task.column.move' THEN RAISE EXCEPTION 'audit unavailable'; END IF; RETURN NEW; END $$");
  await db.pool.query('CREATE TRIGGER refuse_space_placement_audit BEFORE INSERT ON policy_decision_records FOR EACH ROW EXECUTE FUNCTION refuse_space_placement_audit()');
  try{
    expect((await formal({board_id:boardId,title:'No partial'})).statusCode).toBe(503);
    expect(await row()).toMatchObject({title:'Standalone',board_id:null});
    expect((await db.pool.query('SELECT id FROM operation_idempotency WHERE space_id=$1',[space])).rows).toEqual([]);
  }finally{await db.pool.query('DROP TRIGGER refuse_space_placement_audit ON policy_decision_records');await db.pool.query('DROP FUNCTION refuse_space_placement_audit()');}
});
it('rolls back the writer if storing its success receipt fails',async()=>{
  const before=await row();
  await db.pool.query("CREATE FUNCTION refuse_space_placement_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.operation_id='task.place_in_space_board' AND NEW.state='succeeded' THEN RAISE EXCEPTION 'receipt unavailable'; END IF; RETURN NEW; END $$");
  await db.pool.query('CREATE TRIGGER refuse_space_placement_receipt BEFORE INSERT OR UPDATE ON operation_idempotency FOR EACH ROW EXECUTE FUNCTION refuse_space_placement_receipt()');
  try{
    expect((await formal({board_id:boardId,column_id:columnId,title:'No partial receipt'})).statusCode).toBe(500);
    expect(await row()).toEqual(before);
    expect((await db.pool.query('SELECT id FROM operation_idempotency WHERE space_id=$1',[space])).rows).toEqual([]);
  }finally{await db.pool.query('DROP TRIGGER refuse_space_placement_receipt ON operation_idempotency');await db.pool.query('DROP FUNCTION refuse_space_placement_receipt()');}
});

it('names a Project\'s Boards only to those who read the Project, in the list, its total and its pages',async()=>{
  const member=randomUUID(),open=randomUUID(),folder=randomUUID();
  await db.pool.query("UPDATE spaces SET type='team' WHERE id=$1",[space]);
  await seedSpaceMember(db.pool,{space,user:member});
  await db.pool.query(`INSERT INTO projects SELECT * FROM jsonb_populate_record(NULL::projects,(SELECT to_jsonb(p) FROM projects p WHERE p.id=$1)||jsonb_build_object('id',$2::text,'name','Open'))`,[project,open]);
  await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'viewer','active',now(),now())",[randomUUID(),space,open,member]);
  await db.pool.query("INSERT INTO project_folders(id,space_id,project_id,name,kind,status,protected,system_managed,created_at,updated_at) VALUES($1,$2,$3,'Closed folder','code','active',false,false,now(),now())",[folder,space,project]);
  const repository=new PgTaskRepository(db.pool);
  const board=async(name:string,body:object)=>(await repository.createBoard(identity(),{name,...body})).id;
  const closed=await board('Closed plan',{project_id:project});
  await board('Closed folder plan',{project_folder_id:folder});
  const readable=await board('Open plan',{project_id:open});
  const seen=async(query='')=>{
    const names:string[]=[];
    for(let offset=0;;offset++){
      const response=await app.inject({method:'GET',url:`/api/v1/boards?limit=1&offset=${offset}${query}`});
      expect(response.statusCode,response.body).toBe(200);
      const page=response.json();
      if(!page.items.length)return {names:names.sort(),total:page.total};
      names.push(page.items[0].name);
    }
  };
  expect(await seen()).toEqual({names:['Closed folder plan','Closed plan','Open plan','Space board'],total:4});
  __setAuthIdentityForTests({spaceId:space,userId:member});
  expect(await seen()).toEqual({names:['Open plan','Space board'],total:2});
  expect(await seen(`&project_id=${project}`)).toEqual({names:[],total:0});
  expect(await seen(`&project_id=${open}`)).toEqual({names:['Open plan'],total:1});
  const status=async(path:string)=>(await app.inject({method:'GET',url:`/api/v1/boards/${path}`})).statusCode;
  expect([await status(closed),await status(`${closed}/tasks`),await status(readable),await status(boardId)]).toEqual([404,404,200,200]);
  // Leaving the Project takes its Board away with it.
  await db.pool.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[open,member]);
  expect(await seen()).toEqual({names:['Space board'],total:1});
});

it('answers a Board whole as it was judged when it moves to a closed Project while it is read',async()=>{
  const member=randomUUID();
  await db.pool.query("UPDATE spaces SET type='team' WHERE id=$1",[space]);
  await seedSpaceMember(db.pool,{space,user:member});
  __setAuthIdentityForTests({spaceId:space,userId:member});
  const read=()=>app.inject({method:'GET',url:`/api/v1/boards/${boardId}`});
  const before=(await read()).json();
  expect(before).toMatchObject({name:'Space board',project_id:null});
  // Between the judgement and the content, the Board goes to a Project the member cannot read and is renamed there.
  const repository=PgTaskRepository.prototype as unknown as {getBoardFrom:(...args:unknown[])=>Promise<unknown>};
  const content=repository.getBoardFrom;
  const spy=vi.spyOn(repository,'getBoardFrom').mockImplementationOnce(async function(this:unknown,...args){
    await db.pool.query("UPDATE boards SET project_id=$2,name='Closed plan' WHERE id=$1",[boardId,project]);
    await db.pool.query("UPDATE board_columns SET name='Closed column' WHERE board_id=$1",[boardId]);
    return content.apply(this,args);
  });
  try{
    const during=await read();
    expect(during.statusCode,during.body).toBe(200);
    expect(during.json()).toEqual(before);
    expect(spy).toHaveBeenCalledTimes(1);
  }finally{spy.mockRestore();}
  expect((await read()).statusCode).toBe(404);
  __setAuthIdentityForTests(identity());
  expect((await read()).json()).toMatchObject({name:'Closed plan',project_id:project});
});
