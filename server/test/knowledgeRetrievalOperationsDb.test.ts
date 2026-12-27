import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedSpaceOwnerProject,seedSpaceMember} from './support/domainSeeds.js';
import {buildModuleServer} from './support/moduleServer.js';
import {knowledgeModule} from '../src/modules/knowledge/index.js';
import {memoryModule} from '../src/modules/memory/index.js';
import {jobsModule} from '../src/modules/jobs/index.js';
import {systemActionsModule} from '../src/modules/systemActions/index.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {loadConfig} from '../src/config.js';
import {buildJobHandlerRegistry} from '../src/composition/jobsWorker.js';
import {PgJobQueueRepository} from '../src/modules/jobs/repository.js';
import {JobWorker} from '../src/modules/jobs/worker.js';
import {insertKnowledgeItem} from './support/knowledgeFixtures.js';
// Knowledge retrieval feedback and reindex through their formal adapters.
const db=useTestDatabase(import.meta.filename);
let space:string,owner:string,project:string,member:string,app:ReturnType<typeof buildModuleServer>;
const post=(url:string,payload:object={},key=randomUUID())=>app.inject({method:'POST',url,payload,headers:{'idempotency-key':key}});
beforeEach(async()=>{
 await resetTables(db.pool,['spaces','users'],{cascade:true});space=randomUUID();owner=randomUUID();project=randomUUID();member=randomUUID();
 await seedSpaceOwnerProject(db.pool,{space,owner,project,spaceType:'team'});await seedSpaceMember(db.pool,{space,user:member});
 app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[knowledgeModule,memoryModule,jobsModule,systemActionsModule]);__setAuthIdentityForTests({spaceId:space,userId:owner});
});
afterEach(async()=>{__setAuthIdentityForTests(null);await app?.close();});
/** Asks for a rebuild and lets its Job run, as the worker does. */
const rebuild=async(domain:'knowledge'|'memory')=>{
 const res=await post(`/api/v1/${domain}/retrieval/reindex`);expect(res.statusCode,res.body).toBe(202);
 const receipt=res.json().data;expect(receipt).toEqual({id:receipt.job_id,space_id:space,job_id:expect.any(String),status:'pending'});
 const registry=buildJobHandlerRegistry(loadConfig({SERVER_DATABASE_URL:db.connectionUri}));
 expect(await new JobWorker(new PgJobQueueRepository(db.pool),registry,'test',[`${domain}_retrieval_reindex`]).processOne()).toEqual({status:'completed',job_id:receipt.job_id});
 return (await app.inject({method:'GET',url:`/api/v1/jobs/${receipt.job_id}`})).json();
};
it('hides reindex from a member; for an owner a background Job rebuilds the projection, then queues the backfill',async()=>{
 const item=randomUUID();await insertKnowledgeItem(db.pool,{id:item,spaceId:space,title:'Alpha',content:'Alpha body',ownerUserId:owner,createdByUserId:owner,visibility:'space_shared'});
 __setAuthIdentityForTests({spaceId:space,userId:member});
 expect((await post('/api/v1/knowledge/retrieval/reindex')).statusCode).toBe(404);
 expect((await db.pool.query("SELECT id FROM jobs WHERE space_id=$1",[space])).rows).toEqual([]);
 __setAuthIdentityForTests({spaceId:space,userId:owner});
 const key=randomUUID(),res=await post('/api/v1/knowledge/retrieval/reindex',{},key);expect(res.statusCode,res.body).toBe(202);
 expect((await db.pool.query("SELECT 1 FROM retrieval_objects WHERE space_id=$1",[space])).rows).toEqual([]);
 expect((await post('/api/v1/knowledge/retrieval/reindex',{},key)).json()).toEqual(res.json());
 // One that waits is reused by the next request.
 const job=await rebuild('knowledge');expect(job.id).toBe(res.json().data.job_id);
 expect(job).toMatchObject({status:'completed',result:{reindexed:{knowledge_item:1},embedding_backfill_job_id:expect.any(String)}});
 expect((await db.pool.query("SELECT object_id FROM retrieval_objects WHERE space_id=$1 AND object_id=$2",[space,item])).rows).toHaveLength(1);
 expect((await db.pool.query('SELECT job_type,user_id FROM jobs WHERE id=$1',[job.result.embedding_backfill_job_id])).rows).toEqual([{job_type:'retrieval_embedding_backfill',user_id:owner}]);
});
it('records feedback on a readable result, hides an unreadable one and refuses an invalid signal',async()=>{
 const readable=randomUUID(),hidden=randomUUID();
 await insertKnowledgeItem(db.pool,{id:readable,spaceId:space,title:'Shared',content:'Shared body',ownerUserId:owner,createdByUserId:owner,visibility:'space_shared'});
 await insertKnowledgeItem(db.pool,{id:hidden,spaceId:space,title:'Private',content:'Private body',ownerUserId:owner,createdByUserId:owner,visibility:'private'});
 await rebuild('knowledge');
 __setAuthIdentityForTests({spaceId:space,userId:member});
 const ok=await post('/api/v1/knowledge/retrieval/feedback',{query:'shared',object_type:'knowledge_item',object_id:readable,signal_type:'opened'});expect(ok.statusCode,ok.body).toBe(200);
 expect((await post('/api/v1/knowledge/retrieval/feedback',{query:'private',object_type:'knowledge_item',object_id:hidden,signal_type:'opened'})).statusCode).toBe(404);
 const bad=await post('/api/v1/knowledge/retrieval/feedback',{query:'alpha',object_type:'knowledge_item',object_id:readable,signal_type:'skipped'});expect(bad.statusCode).toBe(422);
 expect((await db.pool.query('SELECT object_id FROM retrieval_feedback_events WHERE space_id=$1',[space])).rows).toEqual([{object_id:readable}]);
});
it('reindexes Memory for an owner and records owner feedback with its read statistic; another member is hidden',async()=>{
 const {insertMemoryEntry}=await import('./support/memoryFixtures.js');
 const entry=randomUUID();await insertMemoryEntry(db.pool,space,{id:entry,owner_user_id:owner,subject_user_id:owner,created_by:owner,title:'Coffee',content:'Prefers oat milk'});
 __setAuthIdentityForTests({spaceId:space,userId:member});
 expect((await post('/api/v1/memory/retrieval/reindex')).statusCode).toBe(404);
 __setAuthIdentityForTests({spaceId:space,userId:owner});
 expect((await rebuild('memory')).result.reindexed).toEqual({memory_entry:1});
 const ok=await post('/api/v1/memory/retrieval/feedback',{query:'coffee',object_type:'memory_entry',object_id:entry,signal_type:'opened'});expect(ok.statusCode,ok.body).toBe(200);
 expect((await db.pool.query('SELECT access_count FROM memory_entries WHERE id=$1',[entry])).rows[0].access_count).toBeGreaterThan(0);
 expect((await post('/api/v1/memory/retrieval/feedback',{query:'coffee',object_type:'knowledge_item',object_id:entry,signal_type:'opened'})).statusCode).toBe(422);
 __setAuthIdentityForTests({spaceId:space,userId:member});
 expect((await post('/api/v1/memory/retrieval/feedback',{query:'coffee',object_type:'memory_entry',object_id:entry,signal_type:'opened'})).statusCode).toBe(404);
 expect((await db.pool.query("SELECT actor_user_id FROM retrieval_feedback_events WHERE object_id=$1",[entry])).rows).toEqual([{actor_user_id:owner}]);
});
