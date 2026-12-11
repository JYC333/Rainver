import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedAgentWithVersion,seedSpaceOwnerProject,seedSpaceMember} from './support/domainSeeds.js';
import {applyClaimProposal,insertKnowledgeItem} from './support/knowledgeFixtures.js';
import {seedArxivSourceChain,seedRelevantCorpusItem} from './support/researchSeeds.js';
import {providerTaskTestConfig,seedTestModelProvider} from './support/providerTaskFixture.js';
import {openAiChatResponse} from './support/piAiHttp.js';
import {claimJobForHandler} from './support/jobClaim.js';
import {waitForBlockedBy,waitForLockWaiter} from './support/lockWait.js';
import {PgJobQueueRepository} from '../src/modules/jobs/repository.js';
import {executeSourceDispatch} from '../src/modules/sources/sourceDispatchExecution.js';
import {PgSourcesRepository} from '../src/modules/sources/repository.js';
import {PgSourcePostProcessingRepository,normalizeActions,normalizeInputConfig,normalizeTriggerConfig} from '../src/modules/sources/postProcessing/repository.js';
import {SourcePostProcessingService} from '../src/modules/sources/postProcessing/service.js';
import {RunOrchestrationService} from '../src/modules/runs/orchestrationService.js';
import type {SourceItemRow} from '../src/modules/sources/sourceRepositoryRows.js';
import {PgKnowledgeRepository} from '../src/modules/knowledge/repository.js';
import {authorizeRetrievalSendContent,createRetrievalSendAuthority} from '../src/modules/retrieval/sendAuthority.js';
import {withQueryableTransaction,type Queryable} from '../src/modules/routeUtils/common.js';
import {lockRetrievalReleaseBatch,lockRetrievalReleaseClosure,withheldPinnedReleaseRefs} from '../src/modules/retrieval/releaseClosure.js';
import {citedSourceLineages,objectSourceLineage} from '../src/modules/retrieval/objectSourceConnections.js';
import {knowledgeRetrievalRegistry} from '../src/modules/knowledge/retrievalAdapter.js';
import {projectRetrievalRegistry} from '../src/modules/projects/retrievalAdapter.js';
import {PgProjectRepository} from '../src/modules/projects/repository.js';
import {syncBuiltinPrompts} from '../src/modules/prompts/builtins.js';
import {registerProjectSummaryBriefJob} from '../src/modules/projects/summaryBriefOperation.js';
import {JobHandlerRegistry} from '../src/modules/jobs/handlerRegistry.js';
import {resolveProviderCommandStore} from '../src/modules/providers/commands/store.js';
import {completeProviderText,completeProviderEmbedding,completeProviderRerank,__setProviderHttpClientForTests} from '../src/modules/providers/invocation/invocation.js';
import {CONTENT_RETRIEVAL_JOB,PROJECT_SUMMARY_BRIEF_JOB} from '@rainver/protocol';
const db=useTestDatabase(import.meta.url,{max:6});
let space:string,user:string,project:string,item:string,connection:string,provider:string,sends:number;
const config=()=>providerTaskTestConfig(db.connectionUri,`/tmp/rainver-ask-send-${process.pid}`);
beforeEach(async()=>{
 await resetTables(db.pool,['model_provider_space_grants','model_providers','spaces','users','source_providers','source_connectors'],{cascade:true});
 space=randomUUID();user=randomUUID();project=randomUUID();item=randomUUID();connection=randomUUID();sends=0;
 await seedSpaceOwnerProject(db.pool,{space,owner:user,project,spaceType:'team'});
 await seedArxivSourceChain(db.pool,{space,owner:user,connector:randomUUID(),connection,channel:randomUUID(),now:new Date().toISOString()});
 const source=await seedRelevantCorpusItem(db.pool,{space,owner:user,project});
 await db.pool.query('UPDATE source_items SET connection_id=$2 WHERE id=$1',[source.sourceItemId,connection]);
 await insertKnowledgeItem(db.pool,{id:item,spaceId:space,title:'Fence payload',content:'Current canonical body',ownerUserId:user,createdByUserId:user,projectId:project});
 await db.pool.query("INSERT INTO provenance_links(id,space_id,target_type,target_id,source_type,source_id,created_at) VALUES($1,$2,'knowledge',$3,'source_item',$4,now())",[randomUUID(),space,item,source.sourceItemId]);
 provider=await seedTestModelProvider(db.pool,{space,owner:user,config:config()});
 __setProviderHttpClientForTests({fetch:async()=>{sends++;return openAiChatResponse({choices:[{message:{content:'answer'}}],model:'test-model',usage:{}});}});
});
afterEach(()=>{__setProviderHttpClientForTests(null);vi.restoreAllMocks();});
async function setup(){
 const authority=createRetrievalSendAuthority(db.pool,{spaceId:space,userId:user});
 const adapter=knowledgeRetrievalRegistry.adapterFor('knowledge_item')!;
 const candidate=await adapter.revalidate(db.pool,space,'knowledge_item',item,user);
 const canonical=await adapter.loadCanonical(db.pool,space,'knowledge_item',item);
 const guard=authority.forRegistry(knowledgeRetrievalRegistry)([{objectType:'knowledge_item',objectId:item,...candidate!,sourceConnectionIds:canonical!.sourceConnectionIds}]);
 const job=await new PgJobQueueRepository(db.pool).enqueue({space_id:space,user_id:user,job_type:CONTENT_RETRIEVAL_JOB,max_attempts:1,payload:{operation:'ask_space.think',user_id:user}});
 const envelope=await claimJobForHandler(db.pool,job.id);
 const send=(authorizeSend=guard)=>completeProviderText(resolveProviderCommandStore(config()),space,{provider_id:provider,system:'Answer only from the authorized context.',user:'payload',single_attempt:true,spend:{kind:'person',user_id:user},metering:{subject_user_id:user},egressPolicy:{externalEgressEnabled:true,authorizeSend}});
 return {authority,envelope,send};
}
it.each(['consent','audience','content','provenance'] as const)('checks current %s before the next physical send, including combined synthesis',async kind=>{
 const {authority,envelope,send}=await setup();
 await executeSourceDispatch(db.pool,envelope,async()=>{
  await send();expect(sends).toBe(1);
  if(kind==='consent')await db.pool.query("UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allow_external_model_egress}','false') WHERE id=$1",[connection]);
  if(kind==='audience'){const peer=randomUUID();await seedSpaceMember(db.pool,{space,user:peer});await db.pool.query("UPDATE space_objects SET owner_user_id=$2,created_by_user_id=$2,access_level='summary' WHERE id=$1",[item,peer]);}
  if(kind==='content')await db.pool.query("UPDATE knowledge_items SET content='changed',plain_text='changed' WHERE object_id=$1",[item]);
  if(kind==='provenance')await db.pool.query('DELETE FROM provenance_links WHERE target_id=$1',[item]);
  await expect(send(authority.combined())).rejects.toBeDefined();expect(sends).toBe(1);
  return {};
 });
});
it('rejects a stale claim before SDK fetch and preserves the unknown start fence',async()=>{
 const {envelope,send}=await setup();
 await expect(executeSourceDispatch(db.pool,envelope,async()=>{
  await db.pool.query('UPDATE jobs SET attempts=attempts+1 WHERE id=$1',[envelope.job_id]);
  await expect(send()).rejects.toBeDefined();return {};
 })).rejects.toBeDefined();
 expect(sends).toBe(0);
 expect((await db.pool.query('SELECT result_json FROM jobs WHERE id=$1',[envelope.job_id])).rows[0].result_json).toEqual({source_dispatch:'started'});
});
it('an unknown physical send is never automatically resent on another dispatch',async()=>{
 const {envelope,send}=await setup();__setProviderHttpClientForTests({fetch:async()=>{sends++;throw new TypeError('unknown network outcome');}});
 await expect(executeSourceDispatch(db.pool,envelope,async()=>{await send();return {};})).rejects.toBeDefined();
 await expect(executeSourceDispatch(db.pool,envelope,async()=>{await send();return {};})).rejects.toThrow('will not be repeated');
 expect(sends).toBe(1);
 expect((await db.pool.query('SELECT result_json FROM jobs WHERE id=$1',[envelope.job_id])).rows[0].result_json).toEqual({source_dispatch:'started',effect_started:true});
});
it('query-only auxiliary sends also recheck the current claim and active audience',async()=>{
 const {authority,envelope,send}=await setup();
 await expect(executeSourceDispatch(db.pool,envelope,async()=>{
  await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE space_id=$1 AND user_id=$2",[space,user]);
  await send(authority.query);return {};
 })).rejects.toBeDefined();expect(sends).toBe(0);
});

it('refuses the original Project publication at physical send after identical text is republished',async()=>{
 const identity={spaceId:space,userId:user},repo=new PgProjectRepository(db.pool);
 const body={summary_text:'Versioned lattice summary',topics:['lattice']};
 await repo.upsertPublicSummary(identity,project,body);
 await repo.publishPublicSummary(identity,project,1);
 const adapter=projectRetrievalRegistry.adapterFor('project_public_summary')!;
 const first=await adapter.revalidate(db.pool,space,'project_public_summary',project,user);
 expect(first?.summaryPublication?.source_draft_version).toBe(1);
 const {envelope,send}=await setup();
 const authority=createRetrievalSendAuthority(db.pool,identity);
 const guard=authority.forRegistry(projectRetrievalRegistry)([{objectType:'project_public_summary',objectId:project,...first!}]);
 await executeSourceDispatch(db.pool,envelope,async()=>{
  await send(guard);
  await repo.upsertPublicSummary(identity,project,{...body,expected_draft_version:1});
  await repo.publishPublicSummary(identity,project,2);
  const next=await adapter.revalidate(db.pool,space,'project_public_summary',project,user);
  expect(next).toMatchObject({...first,summaryPublication:{publication_id:first?.summaryPublication?.publication_id,source_draft_version:2}});
  await expect(send(guard)).rejects.toBeDefined();
  await expect(send(authority.combined())).rejects.toBeDefined();
  expect(sends).toBe(1);
  return {};
 });
});

/** Subscribe the person to the fixture connection, as Source policy reads require. */
async function subscribe(){
 const channel=(await db.pool.query<{id:string}>('SELECT id FROM source_channels WHERE source_connection_id=$1',[connection])).rows[0]!.id;
 await db.pool.query(
  `INSERT INTO source_channel_user_subscriptions (id,space_id,source_channel_id,user_id,status,created_at,updated_at)
   VALUES ($1,$2,$3,$4,'subscribed',now(),now())`,
  [randomUUID(),space,channel,user],
 );
}

/** Publish a Project summary citing `sourceRefs`, then claim a Project Brief Job that synthesizes over it. */
async function claimSummaryBrief(sourceRefs:unknown[]){
 const identity={spaceId:space,userId:user};
 const projects=new PgProjectRepository(db.pool);
 await projects.upsertPublicSummary(identity,project,{summary_text:'Lattice Project summary',topics:['lattice'],source_refs:sourceRefs});
 await projects.publishPublicSummary(identity,project,1);
 await syncBuiltinPrompts(db.pool,config().catalogRoot,['retrieval.synthesis']);
 await db.pool.query(
  `INSERT INTO provider_task_policies (id,space_id,task,chain_json,enabled,created_at,updated_at)
   VALUES ($1,$2,'retrieval_synthesis',$3::jsonb,true,now(),now())`,
  [randomUUID(),space,JSON.stringify([{provider_id:provider,model:'gpt-test-model'}])],
 );
 __setProviderHttpClientForTests({fetch:async()=>{
  sends++;
  return openAiChatResponse({
   choices:[{message:{content:JSON.stringify({answer:'Synthesized lattice answer.',citations:[0]})}}],
   model:'gpt-test-model',usage:{},
  });
 }});
 const queue=new PgJobQueueRepository(db.pool);
 const job=await queue.enqueue({
  space_id:space,user_id:user,job_type:PROJECT_SUMMARY_BRIEF_JOB,max_attempts:1,
  payload:{request:{query:'lattice',mode:'lexical'}},
 });
 const envelope=await claimJobForHandler(db.pool,job.id);
 const handlers=new JobHandlerRegistry();
 registerProjectSummaryBriefJob(handlers,config());
 const runBrief=handlers.get(PROJECT_SUMMARY_BRIEF_JOB)!;
 return {queue,job,run:()=>runBrief(envelope)};
}

/** Hold `write` uncommitted on its own connection, start the Brief, and prove
 * the physical send admission waits on that writer before `whileBlocked` runs. */
async function briefBlockedBy(brief:Awaited<ReturnType<typeof claimSummaryBrief>>,write:(writer:PoolClient)=>Promise<void>,whileBlocked:(writer:PoolClient)=>Promise<void>=async()=>{}){
 const writer=await db.pool.connect();
 let pending:ReturnType<typeof brief.run>|undefined;
 let settled=false;
 try{
  await writer.query('BEGIN');
  const pid=(await writer.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await write(writer);
  pending=brief.run().finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  expect(settled,'the physical send must wait on the Source writer').toBe(false);
  expect(sends).toBe(0);
  expect((await brief.queue.getJob(brief.job.id))?.result_json).toEqual({source_dispatch:'started'});
  await whileBlocked(writer);
  await writer.query('COMMIT');
  const result=await pending;
  const completed=await brief.queue.getJob(brief.job.id);
  expect(completed?.status).toBe('completed');
  expect(completed?.result_json).toEqual(result);
  return result;
 }finally{
  await writer.query('ROLLBACK');
  writer.release();
  await pending?.catch(()=>undefined);
 }
}

it('waits for the cited snapshot ownership writer before admitting Project Brief synthesis',async()=>{
 const identity={spaceId:space,userId:user};
 const snapshot=randomUUID();
 await subscribe();
 const source=await new PgSourcesRepository(db.pool,config()).createManualUrl(identity,{
  url:'https://example.invalid/lattice',connection_id:connection,
 });
 await db.pool.query(
  `INSERT INTO source_snapshots (id,space_id,owner_user_id,connection_id,source_item_id,
    snapshot_type,capture_method,trust_level,captured_at,created_at,updated_at)
   VALUES ($1,$2,$3,$4,$5,'metadata','manual','normal',now(),now(),now())`,
  [snapshot,space,user,connection,source.id],
 );
 const brief=await claimSummaryBrief([{source_type:'source_snapshot',source_id:snapshot}]);
 const result=await briefBlockedBy(brief,async writer=>{
  const sources=new PgSourcesRepository(writer,config());
  await sources.requireItemControl(identity,source.id,{lock:true,full:true});
  await sources.updateItem(identity,source.id,{connection_id:null});
 });
 expect(sends).toBe(0);
 expect(result).toMatchObject({items:[],brief:{synthesized:false,answer:null}});
});

it('waits for the cited Knowledge Source writer before admitting Project Brief synthesis',async()=>{
 const identity={spaceId:space,userId:user};
 await subscribe();
 // No Project: the Source root and its `sources` row are the only shared rows.
 const record=await new PgKnowledgeRepository(db.pool).createSource(identity,{
  source_type:'webpage',title:'Lattice reference',visibility:'space_shared',metadata:{source_connection_id:connection},
 }) as {id:string};
 const brief=await claimSummaryBrief([{source_type:'source',source_id:record.id}]);
 const result=await briefBlockedBy(brief,async writer=>{
  // The formal writer locks the root, then the `sources` row, and unbinds the connection.
  await new PgKnowledgeRepository(writer).updateSource(identity,record.id,{metadata:{}});
 });
 expect(sends).toBe(0);
 expect(result).toMatchObject({items:[],brief:{synthesized:false,answer:null}});
});

/** A Claim whose one evidence row names the fixture connection, created by the formal applier. */
async function formalClaim(sources:unknown[]=[{source_connection_id:connection}]){
 return withQueryableTransaction(db.pool,tx=>applyClaimProposal(db.pool,tx,config(),{spaceId:space,userId:user,proposalType:'claim_create',payload:{
  operation:'claim_create',claim_kind:'fact',claim_text:'The lattice holds',subject_text:'Lattice',sources,
 }}));
}
/** The formal Claim update that replaces the Claim's evidence: the same
 * connection, now reached through the fixture Knowledge item and its Source
 * item, so only the walked chain changes, never the consented connection set. */
const rebindClaim=(writer:Parameters<typeof applyClaimProposal>[1],claim:string)=>applyClaimProposal(db.pool,writer,config(),{spaceId:space,userId:user,proposalType:'claim_update',payload:{
 operation:'claim_update',target_claim_id:claim,sources:[{source_object_id:item}],
}});
const claimEdges=async(claim:string)=>(await db.pool.query<{source_object_id:string|null;source_connection_id:string|null}>(
 'SELECT source_object_id,source_connection_id FROM claim_sources WHERE claim_id=$1 ORDER BY id',[claim])).rows;

it('waits for the formal Claim update that rebinds a cited Claim before admitting Project Brief synthesis, then refuses the old chain',async()=>{
 await subscribe();
 const claim=await formalClaim();
 const brief=await claimSummaryBrief([{source_type:'claim',source_id:claim}]);
 // The writer has taken the Claim root, `claims` row and replaced `claim_sources`, uncommitted.
 const result=await briefBlockedBy(brief,async writer=>{await rebindClaim(writer,claim);});
 // The send admitted under the old chain is refused (lineage changed under
 // lock). The reply keeps its own release gate: the rebound chain still reaches
 // only the consented connection, so the summary is listed, unsynthesized.
 expect(sends).toBe(0);
 expect(result).toMatchObject({items:[{object_id:project,source_draft_version:1}],brief:{synthesized:false,answer:null}});
 expect(await claimEdges(claim)).toEqual([{source_object_id:item,source_connection_id:null}]);
});

it('refuses the old contribution when the formal Claim update only moves one cited Claim\'s edge between targets another cited Claim already reaches',async()=>{
 await subscribe();
 // A names the connection directly; B names it and the Knowledge item (whose
 // Source item the same connection delivered). Moving A to the item leaves the
 // summary's Claims, Source rows and connection union exactly as they were:
 // only A's actual edge changed.
 const a=await formalClaim();
 const b=await formalClaim([{source_connection_id:connection},{source_object_id:item}]);
 const brief=await claimSummaryBrief([{source_type:'claim',source_id:a},{source_type:'claim',source_id:b}]);
 const result=await briefBlockedBy(brief,async writer=>{await rebindClaim(writer,a);});
 expect(sends).toBe(0);
 expect(result).toMatchObject({items:[{object_id:project,source_draft_version:1}],brief:{synthesized:false,answer:null}});
 expect(await claimEdges(a)).toEqual([{source_object_id:item,source_connection_id:null}]);
});

it('holds the formal Claim update until a physical send admission that walked the cited Claim commits',async()=>{
 await subscribe();
 const claim=await formalClaim();
 const identity={spaceId:space,userId:user},projects=new PgProjectRepository(db.pool);
 await projects.upsertPublicSummary(identity,project,{summary_text:'Lattice Project summary',topics:['lattice'],source_refs:[{source_type:'claim',source_id:claim}]});
 await projects.publishPublicSummary(identity,project,1);
 const adapter=projectRetrievalRegistry.adapterFor('project_public_summary')!;
 const candidate=await adapter.revalidate(db.pool,space,'project_public_summary',project,user);
 const canonical=await adapter.loadCanonical(db.pool,space,'project_public_summary',project);
 expect(canonical?.sourceConnectionIds).toEqual([connection]);
 const admission=await db.pool.connect();
 let writing:Promise<unknown>|undefined;
 try{
  await admission.query('BEGIN');
  const pid=(await admission.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  // Every consent check of the admission has passed; only its commit remains.
  await authorizeRetrievalSendContent(admission,identity,[{registry:projectRetrievalRegistry,candidate:{
   objectType:'project_public_summary',objectId:project,...candidate!,sourceConnectionIds:canonical!.sourceConnectionIds,
  }}],'external_provider');
  let done=false;
  writing=withQueryableTransaction(db.pool,tx=>rebindClaim(tx,claim)).finally(()=>{done=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>done});
  expect(done,'the Claim writer must wait for the admission that walked its edges').toBe(false);
  expect(await claimEdges(claim)).toEqual([{source_object_id:null,source_connection_id:connection}]);
  await admission.query('COMMIT');
  await writing;
  expect(await claimEdges(claim)).toEqual([{source_object_id:item,source_connection_id:null}]);
 }finally{
  await admission.query('ROLLBACK').catch(()=>undefined);
  admission.release();
  await writing?.catch(()=>undefined);
 }
});

/** `client` as a Queryable that, once, right after the first statement
 * matching `matches` returns, commits `write` on its own connection: a writer
 * landing between two reads of one discovery, before any closure lock. */
function writeAfterFirst(client:PoolClient,matches:(sql:string,params:readonly unknown[])=>boolean,write:()=>Promise<unknown>){
 const state={written:false};
 const queryable={async query(sql:string,params:readonly unknown[]=[]){
  const result=await client.query(sql,[...params]);
  if(!state.written&&matches(sql,params)){state.written=true;await write();}
  return result;
 }} as unknown as Queryable;
 return {queryable,state};
}
/** The lineage walk's batched read of Claim edges (`resolveNodes`) that includes `claim`. */
const walkedEdgesOf=(claim:string)=>(sql:string,params:readonly unknown[])=>
 sql.includes('FROM claim_sources WHERE space_id=$1 AND claim_id=ANY(')&&(params[1] as string[]).includes(claim);
/** The author route's limit on one summary's citations (`publicSourceRefs`). */
const SUMMARY_CITATION_WRITE_LIMIT=50;
/** Publish the Project summary through the formal writer; a list past the
 * author route's 50 citations (one past a 250-root lineage batch) is set on the
 * stored rows directly after publication. */
async function publishCitations(sourceRefs:unknown[]){
 const identity={spaceId:space,userId:user},projects=new PgProjectRepository(db.pool);
 const formal=sourceRefs.length<=SUMMARY_CITATION_WRITE_LIMIT;
 await projects.upsertPublicSummary(identity,project,{summary_text:'Lattice Project summary',topics:['lattice'],...(formal?{source_refs:sourceRefs}:{})});
 await projects.publishPublicSummary(identity,project,1);
 if(!formal)for(const table of ['project_public_summaries','project_public_summary_publications'])
  await db.pool.query(`UPDATE ${table} SET source_refs_json=$2::jsonb WHERE project_id=$1`,[project,JSON.stringify(sourceRefs)]);
 const adapter=projectRetrievalRegistry.adapterFor('project_public_summary')!;
 const candidate=await adapter.revalidate(db.pool,space,'project_public_summary',project,user);
 const canonical=await adapter.loadCanonical(db.pool,space,'project_public_summary',project);
 expect(canonical?.sourceConnectionIds).toEqual([connection]);
 return {
  ref:{object_type:'project_public_summary' as const,object_id:project,publication_id:candidate!.summaryPublication!.publication_id,source_draft_version:candidate!.summaryPublication!.source_draft_version},
  payload:[{registry:projectRetrievalRegistry,candidate:{objectType:'project_public_summary' as const,objectId:project,...candidate!,sourceConnectionIds:canonical!.sourceConnectionIds}}],
 };
}
/** Run `body` on its own transaction, always rolled back. */
async function onAdmission<T>(body:(client:PoolClient)=>Promise<T>):Promise<T>{
 const client=await db.pool.connect();
 try{await client.query('BEGIN');return await body(client);}
 finally{await client.query('ROLLBACK').catch(()=>undefined);client.release();}
}

it('refuses a physical send whose citation batches read one Claim before and after the formal update moved its edge',async()=>{
 await subscribe();
 const identity={spaceId:space,userId:user};
 // A names the connection; B cites A. A sits in the first lineage batch with
 // 249 domain-owned citations, B alone in the second, which reads A again.
 // The formal update moves A to the Knowledge item between the two batches:
 // the union (Claims A and B, the item's Source row, the one connection) is the
 // locked re-read's exactly, and only A's two observed edge sets differ.
 const a=await formalClaim();
 const b=await formalClaim([{source_object_id:a}]);
 const fillers=Array.from({length:249},(_,i)=>({source_type:'task',source_id:`filler-${i}`}));
 const {payload}=await publishCitations([{source_type:'claim',source_id:a},...fillers,{source_type:'claim',source_id:b}]);
 // Without a writer the same two-batch summary is admitted.
 await onAdmission(tx=>authorizeRetrievalSendContent(tx,identity,payload,'external_provider'));
 const raced=await onAdmission(async tx=>{
  const {queryable,state}=writeAfterFirst(tx,walkedEdgesOf(a),()=>withQueryableTransaction(db.pool,writer=>rebindClaim(writer,a)));
  const result=await authorizeRetrievalSendContent(queryable,identity,payload,'external_provider').then(()=>null,(error:unknown)=>error);
  expect(state.written).toBe(true);
  return result;
 });
 expect(raced).toMatchObject({statusCode:409,message:'Retrieval lineage changed; read again'});
 expect(await claimEdges(a)).toEqual([{source_object_id:item,source_connection_id:null}]);
 // Read consistently, the moved edge reaches only the consented connection.
 await onAdmission(tx=>authorizeRetrievalSendContent(tx,identity,payload,'external_provider'));
});

it('a report or read-only release closure ignores a cited Claim\'s edge moved within the same union; the physical send still refuses it',async()=>{
 await subscribe();
 const identity={spaceId:space,userId:user};
 const a=await formalClaim();
 const b=await formalClaim([{source_connection_id:connection},{source_object_id:item}]);
 const {ref,payload}=await publishCitations([{source_type:'claim',source_id:a},{source_type:'claim',source_id:b}]);
 const groups=[{registry:projectRetrievalRegistry,refs:[ref]}];
 const moveA=()=>withQueryableTransaction(db.pool,writer=>rebindClaim(writer,a));
 // Not a physical send: the closure compares the summary's Claims, Source rows
 // and connections, all unchanged, and the current read rules still decide.
 const withheld=await onAdmission(async tx=>{
  const {queryable,state}=writeAfterFirst(tx,walkedEdgesOf(a),moveA);
  await lockRetrievalReleaseClosure(queryable,space,user,groups);
  expect(state.written).toBe(true);
  return withheldPinnedReleaseRefs(tx,identity,groups,null,{canonical:true});
 });
 expect(withheld).toBe(0);
 expect(await claimEdges(a)).toEqual([{source_object_id:item,source_connection_id:null}]);
 // The physical send compares A's edges after its locks and refuses the move back.
 const raced=await onAdmission(async tx=>{
  const {queryable,state}=writeAfterFirst(tx,walkedEdgesOf(a),()=>withQueryableTransaction(db.pool,writer=>applyClaimProposal(db.pool,writer,config(),{
   spaceId:space,userId:user,proposalType:'claim_update',payload:{operation:'claim_update',target_claim_id:a,sources:[{source_connection_id:connection}]},
  })));
  const result=await authorizeRetrievalSendContent(queryable,identity,payload,'external_provider').then(()=>null,(error:unknown)=>error);
  expect(state.written).toBe(true);
  return result;
 });
 expect(raced).toMatchObject({statusCode:409,message:'Retrieval lineage changed; read again'});
 expect(await claimEdges(a)).toEqual([{source_object_id:null,source_connection_id:connection}]);
 // Pinning the ownership rows (the managed tool reply's closure) is decided
 // apart from comparing edges: it locks the Claims but compares their set only.
 const pinned=await onAdmission(async tx=>{
  const {queryable,state}=writeAfterFirst(tx,walkedEdgesOf(a),moveA);
  await lockRetrievalReleaseBatch(queryable,[{space,user,groups,pinSourceOwnership:true}]);
  expect(state.written).toBe(true);
  return withheldPinnedReleaseRefs(tx,identity,groups,null,{canonical:true});
 });
 expect(pinned).toBe(0);
 expect(await claimEdges(a)).toEqual([{source_object_id:item,source_connection_id:null}]);
});

/** Evidence normalized from an Activity the person owns, one per Activity: each carries its Activity as an internal origin. */
async function evidenceFromActivities(count:number){
 const out:{activity:string;evidence:string}[]=[];
 for(let i=0;i<count;i++){
  const activity=randomUUID(),evidence=randomUUID();
  await db.pool.query(
   `INSERT INTO activity_records (id,space_id,user_id,owner_user_id,activity_type,title,content,payload_json,status,visibility,occurred_at,created_at,updated_at)
    VALUES ($1,$2,$3,$3,'user_capture','Lattice capture','Lattice capture body','{}'::jsonb,'processed','space_shared',now(),now(),now())`,[activity,space,user]);
  await db.pool.query(
   `INSERT INTO extracted_evidence (id,space_id,owner_user_id,visibility,source_object_type,source_object_id,evidence_type,title,content_excerpt,trust_level,extraction_method,status,created_at,updated_at)
    VALUES ($1,$2,$3,'space_shared','activity_record',$4,'excerpt','Lattice evidence','Lattice excerpt','normal','internal_normalization','active',now(),now())`,[evidence,space,user,activity]);
  out.push({activity,evidence});
 }
 return out;
}
const evidenceEdge=(evidence:string)=>({source_connection_id:connection,source_ref_type:'extracted_evidence',source_ref_id:evidence});
const moveClaim=(claim:string,sources:unknown[])=>withQueryableTransaction(db.pool,writer=>applyClaimProposal(db.pool,writer,config(),{
 spaceId:space,userId:user,proposalType:'claim_update',payload:{operation:'claim_update',target_claim_id:claim,sources},
}));
/** The citations' internal origins in the order their own lineages first reach them. */
async function firstSeenOrigins(claims:string[]){
 const refs=claims.map(id=>({resource_type:'space_object',id}));
 const lineage=await objectSourceLineage(db.pool,space,refs);
 return [...new Set(refs.flatMap(ref=>(lineage.get(`space_object:${ref.id}`)?.internalOrigins??[]).map(origin=>`${origin.resource_type}:${origin.id}`)))];
}

it('a report or read-only release closure ignores a moved edge that only reorders the summary\'s internal origins; the physical send still refuses it',async()=>{
 await subscribe();
 const identity={spaceId:space,userId:user};
 // A cites Evidence X; B cites X and Y, each normalized from its own Activity.
 // The formal update moving A to Y keeps the Claims, Evidence rows, connection
 // and both Activities; only the order the citations first reach the
 // Activities changes (X's, then Y's → Y's, then X's).
 const [x,y]=await evidenceFromActivities(2) as [{activity:string;evidence:string},{activity:string;evidence:string}];
 const a=await formalClaim([evidenceEdge(x.evidence)]);
 const b=await formalClaim([evidenceEdge(x.evidence),evidenceEdge(y.evidence)]);
 const citations=[{source_type:'claim',source_id:a},{source_type:'claim',source_id:b}];
 const {ref,payload}=await publishCitations(citations);
 const groups=[{registry:projectRetrievalRegistry,refs:[ref]}];
 const union=async()=>(await citedSourceLineages(db.pool,space,[citations]))[0]!;
 const before=await union();
 const firstSeen=await firstSeenOrigins([a,b]);
 expect(firstSeen).toEqual([`activity_record:${x.activity}`,`activity_record:${y.activity}`]);
 const withheld=await onAdmission(async tx=>{
  const {queryable,state}=writeAfterFirst(tx,walkedEdgesOf(a),()=>moveClaim(a,[evidenceEdge(y.evidence)]));
  await lockRetrievalReleaseClosure(queryable,space,user,groups);
  expect(state.written).toBe(true);
  return withheldPinnedReleaseRefs(tx,identity,groups,null,{canonical:true});
 });
 expect(withheld).toBe(0);
 // The fixture is not vacuous: the first-seen order did reverse, and the
 // union's internal origins are the same set, in the same canonical order.
 expect(await firstSeenOrigins([a,b])).toEqual([...firstSeen].reverse());
 const after=await union();
 expect(after.internalOrigins).toEqual(before.internalOrigins);
 expect(after.internalOrigins?.map(origin=>`${origin.resource_type}:${origin.id}`)).toEqual([...firstSeen].sort());
 // The physical send compares A's edges after its locks and refuses the move back.
 const raced=await onAdmission(async tx=>{
  const {queryable,state}=writeAfterFirst(tx,walkedEdgesOf(a),()=>moveClaim(a,[evidenceEdge(x.evidence)]));
  const result=await authorizeRetrievalSendContent(queryable,identity,payload,'external_provider').then(()=>null,(error:unknown)=>error);
  expect(state.written).toBe(true);
  return result;
 });
 expect(raced).toMatchObject({statusCode:409,message:'Retrieval lineage changed; read again'});
 // Read consistently, the summary is admitted again.
 await onAdmission(tx=>authorizeRetrievalSendContent(tx,identity,payload,'external_provider'));
});

/** A Space-shared Artifact that names the fixture connection in its own metadata, as a research write-up does. */
async function connectionArtifact(){
 const id=randomUUID();
 await db.pool.query(
  `INSERT INTO artifacts (id,space_id,project_id,artifact_type,title,content,export_formats_json,metadata_json,visibility,access_level,owner_user_id,created_at,updated_at)
   VALUES ($1,$2,$3,'note','Lattice write-up','Lattice write-up','[]'::jsonb,$4::jsonb,'space_shared','full',$5,now(),now())`,
  [id,space,project,JSON.stringify({source_connection_ids:[connection]}),user]);
 return id;
}
const artifactEdge=(artifact:string)=>({source_connection_id:connection,source_ref_type:'artifact',source_ref_id:artifact});

it('a report or read-only release closure ignores a cited Claim\'s evidence moved to another Artifact naming the same connection; the pinning closures still refuse it',async()=>{
 await subscribe();
 const identity={spaceId:space,userId:user};
 // The formal update moving the Claim from Artifact X to Artifact Y keeps the
 // publication, the Claim, its connection and every Source row: only the set
 // of Artifacts the walk read metadata from changes.
 const x=await connectionArtifact(),y=await connectionArtifact();
 const claim=await formalClaim([artifactEdge(x)]);
 const citations=[{source_type:'claim',source_id:claim}];
 const {ref,payload}=await publishCitations(citations);
 const groups=[{registry:projectRetrievalRegistry,refs:[ref]}];
 const union=async()=>(await citedSourceLineages(db.pool,space,[citations]))[0]!;
 const unpinned=({artifacts:_artifacts,claimEdges:_edges,...rest}:Awaited<ReturnType<typeof union>>)=>rest;
 const before=await union();
 expect(before.artifacts).toEqual([x]);
 const withheld=await onAdmission(async tx=>{
  const {queryable,state}=writeAfterFirst(tx,walkedEdgesOf(claim),()=>moveClaim(claim,[artifactEdge(y)]));
  await lockRetrievalReleaseClosure(queryable,space,user,groups);
  expect(state.written).toBe(true);
  return withheldPinnedReleaseRefs(tx,identity,groups,null,{canonical:true});
 });
 expect(withheld).toBe(0);
 // Not vacuous: the walked Artifact set did change, and nothing else a
 // report or read-only closure compares did.
 const after=await union();
 expect(after.artifacts).toEqual([y]);
 expect(unpinned(after)).toEqual(unpinned(before));
 // A closure that opted into the ownership pins (the managed tool reply's)
 // compares the walked Artifacts with their owners and refuses the move back.
 const pinned=await onAdmission(async tx=>{
  const {queryable,state}=writeAfterFirst(tx,walkedEdgesOf(claim),()=>moveClaim(claim,[artifactEdge(x)]));
  const result=await lockRetrievalReleaseBatch(queryable,[{space,user,groups,pinSourceOwnership:true}]).then(()=>null,(error:unknown)=>error);
  expect(state.written).toBe(true);
  return result;
 });
 expect(pinned).toMatchObject({statusCode:409,message:'Retrieval lineage changed; read again'});
 expect((await union()).artifacts).toEqual([x]);
 // So does the physical send.
 const raced=await onAdmission(async tx=>{
  const {queryable,state}=writeAfterFirst(tx,walkedEdgesOf(claim),()=>moveClaim(claim,[artifactEdge(y)]));
  const result=await authorizeRetrievalSendContent(queryable,identity,payload,'external_provider').then(()=>null,(error:unknown)=>error);
  expect(state.written).toBe(true);
  return result;
 });
 expect(raced).toMatchObject({statusCode:409,message:'Retrieval lineage changed; read again'});
 // Read consistently, the summary is admitted again.
 await onAdmission(tx=>authorizeRetrievalSendContent(tx,identity,payload,'external_provider'));
});

it('resolves a formally written summary within the 50-citation limit whose lineage together passes the 2,000-node bound by splitting the batch, and refuses a physical send whose sub-batches read a shared Claim before and after its edge moved',async()=>{
 await subscribe();
 const identity={spaceId:space,userId:user};
 // Two citations, far below both the author route's 50 and one 250-root batch.
 // Each Claim reaches 1,100 Source items: one Claim's lineage stays within the
 // node bound, the two together pass it, so the batch must split and resolve
 // each root alone (the publish budget check refuses the summary otherwise).
 // Both also cite Claim C, which names the connection, and A cites the
 // Knowledge item: the overflowed attempt stops before C, and each successful
 // sub-batch reads C's edges on its own.
 const c=await formalClaim();
 const claims:string[]=[];
 for(const sources of [[{source_object_id:c},{source_object_id:item}],[{source_object_id:c}]]){
  const claim=await formalClaim(sources);
  await db.pool.query(
   `WITH items AS (
      INSERT INTO source_items (id,space_id,owner_user_id,visibility,connection_id,item_type,title,excerpt,first_seen_at,last_seen_at,content_state,retention_policy,created_at,updated_at)
      SELECT gen_random_uuid()::text,$1,$2,'space_shared',$4,'external_url','Lattice item '||n,'Lattice excerpt',now(),now(),'excerpt_saved','summary_only',now(),now()
        FROM generate_series(1,1100) n RETURNING id)
    INSERT INTO claim_sources (id,space_id,claim_id,source_connection_id,source_ref_type,source_ref_id,evidence_role,created_by_user_id,created_at)
    SELECT gen_random_uuid()::text,$1,$3,$4,'source_item',id,'supports',$2,now() FROM items`,[space,user,claim,connection]);
  claims.push(claim);
 }
 const [a,b]=claims as [string,string];
 const citations=claims.map(id=>({source_type:'claim',source_id:id}));
 const {ref,payload}=await publishCitations(citations);
 const edgeReads:string[][]=[];
 const recording={query:(sql:string,params:unknown[]=[])=>{
  if(sql.includes('FROM claim_sources WHERE space_id=$1 AND claim_id=ANY('))edgeReads.push([...params[1] as string[]].sort());
  return db.pool.query(sql,params);
 }} as unknown as Queryable;
 const [lineage]=await citedSourceLineages(recording,space,[citations]);
 // Read together first, overflowed before C, then each root again on its own, each reaching C.
 expect(edgeReads).toEqual([[a,b].sort(),[a],[c],[b],[c]]);
 expect(lineage).toMatchObject({connections:[connection],claims:[a,b,c].sort()});
 expect(lineage?.sourceRows?.items).toHaveLength(2201);
 const groups=[{registry:projectRetrievalRegistry,refs:[ref]}];
 expect(await onAdmission(async tx=>{
  await lockRetrievalReleaseClosure(tx,space,user,groups);
  return withheldPinnedReleaseRefs(tx,identity,groups,null,{canonical:true});
 })).toBe(0);
 // Without a writer the split summary is admitted for the physical send.
 await onAdmission(tx=>authorizeRetrievalSendContent(tx,identity,payload,'external_provider'));
 // The formal update moves C to the Knowledge item A already reaches, between
 // the first and second sub-batch's reads of C: the union (Claims, Source rows,
 // connection) is the locked re-read's exactly, and only C's two observed edge
 // sets differ.
 const raced=await onAdmission(async tx=>{
  const {queryable,state}=writeAfterFirst(tx,walkedEdgesOf(c),()=>withQueryableTransaction(db.pool,writer=>rebindClaim(writer,c)));
  const result=await authorizeRetrievalSendContent(queryable,identity,payload,'external_provider').then(()=>null,(error:unknown)=>error);
  expect(state.written).toBe(true);
  return result;
 });
 expect(raced).toMatchObject({statusCode:409,message:'Retrieval lineage changed; read again'});
 expect(await claimEdges(c)).toEqual([{source_object_id:item,source_connection_id:null}]);
 // Read consistently, the moved edge reaches only the consented connection.
 await onAdmission(tx=>authorizeRetrievalSendContent(tx,identity,payload,'external_provider'));
});

it('a formal Claim update rewriting the same evidence objects in another order is not lineage drift for the Claim itself',async()=>{
 await subscribe();
 const objects=[item];
 for(let i=0;i<4;i++){
  const id=randomUUID();
  await insertKnowledgeItem(db.pool,{id,spaceId:space,title:`Lattice note ${i}`,content:'Lattice body',ownerUserId:user,createdByUserId:user,projectId:project});
  objects.push(id);
 }
 const claim=await formalClaim(objects.map(id=>({source_object_id:id})));
 const groups=[{registry:knowledgeRetrievalRegistry,refs:[{object_type:'claim' as const,object_id:claim}]}];
 // Delete and insert the same edges, reversed: new row ids, same evidence.
 const rewrite=()=>withQueryableTransaction(db.pool,writer=>applyClaimProposal(db.pool,writer,config(),{spaceId:space,userId:user,proposalType:'claim_update',payload:{
  operation:'claim_update',target_claim_id:claim,sources:[...objects].reverse().map(id=>({source_object_id:id})),
 }}));
 const ownEdges=(sql:string,params:readonly unknown[])=>sql.includes('FROM claim_sources WHERE space_id=$1 AND claim_id=$2')&&params[1]===claim;
 for(const send of [false,true]){
  const before=(await db.pool.query<{id:string}>('SELECT id FROM claim_sources WHERE claim_id=$1 ORDER BY id',[claim])).rows;
  await onAdmission(async tx=>{
   const {queryable,state}=writeAfterFirst(tx,ownEdges,rewrite);
   await lockRetrievalReleaseBatch(queryable,[{space,user,groups,...(send?{pinSourceOwnership:true as const,compareClaimEdges:true as const}:{})}]);
   expect(state.written).toBe(true);
  });
  const after=(await db.pool.query<{id:string;source_object_id:string}>('SELECT id,source_object_id FROM claim_sources WHERE claim_id=$1 ORDER BY id',[claim])).rows;
  expect(after.map(row=>row.id)).not.toEqual(before.map(row=>row.id));
  expect(after.map(row=>row.source_object_id).sort()).toEqual([...objects].sort());
 }
});

it('pins cited Evidence after its item, so a post-processing Evidence refresh cannot deadlock Project Brief admission',async()=>{
 const identity={spaceId:space,userId:user};
 await subscribe();
 const source=await new PgSourcesRepository(db.pool,config()).createManualUrl(identity,{
  url:'https://example.invalid/lattice',connection_id:connection,
 });
 const item=(await db.pool.query<SourceItemRow>('SELECT * FROM source_items WHERE id=$1',[source.id])).rows[0]!;
 const observation={spaceId:space,item,artifactId:null,title:'Lattice evidence',content:'Lattice evidence body',
  createdByUserId:user,createdByAgentId:null,createdByRunId:null,metadata:{action:'extract_evidence'}};
 const evidence=await new PgSourcePostProcessingRepository(db.pool).insertEvidence(observation);
 const brief=await claimSummaryBrief([{source_type:'extracted_evidence',source_id:evidence}]);
 // Post-processing applies a batch as: lock the items, write summaries, then
 // upsert their Evidence (an existing row is updated in place).
 const result=await briefBlockedBy(brief,
  writer=>new PgSourcePostProcessingRepository(writer).lockBatchContentStates(space,[item.id]).then(()=>undefined),
  async writer=>{expect(await new PgSourcePostProcessingRepository(writer).insertEvidence(observation)).toBe(evidence);},
 );
 expect(sends).toBe(1);
 expect(result).toMatchObject({
  items:[{object_id:project,source_draft_version:1}],
  brief:{synthesized:true,answer:'Synthesized lattice answer.'},
 });
});

it('an extract_evidence-only post-processing batch refreshing two cited Evidence rows in reverse id order cannot deadlock Project Brief admission',async()=>{
 const identity={spaceId:space,userId:user};
 await subscribe();
 const channel=(await db.pool.query<{id:string}>('SELECT id FROM source_channels WHERE source_connection_id=$1',[connection])).rows[0]!.id;
 const posts=new PgSourcePostProcessingRepository(db.pool);
 const cited:{item:string;evidence:string}[]=[];
 for(const name of ['a','b']){
  const source=await new PgSourcesRepository(db.pool,config()).createManualUrl(identity,{url:`https://example.invalid/lattice-${name}`,connection_id:connection});
  await db.pool.query(`INSERT INTO source_channel_item_links (id,space_id,source_channel_id,source_item_id,status,matched_at,created_at,updated_at)
   VALUES ($1,$2,$3,$4,'active',now(),now(),now())`,[randomUUID(),space,channel,source.id]);
  const row=(await db.pool.query<SourceItemRow>('SELECT * FROM source_items WHERE id=$1',[source.id])).rows[0]!;
  const evidence=await posts.insertEvidence({spaceId:space,item:row,artifactId:null,title:`Lattice evidence ${name}`,content:`Lattice evidence body ${source.id}`,
   createdByUserId:user,createdByAgentId:null,createdByRunId:null,metadata:{action:'extract_evidence'}});
  cited.push({item:source.id,evidence});
 }
 // Admission pins Evidence in id order; the batch refreshes them highest id first.
 const [low,high]=cited.sort((x,y)=>x.evidence.localeCompare(y.evidence)) as [typeof cited[0],typeof cited[0]];
 const brief=await claimSummaryBrief([{source_type:'extracted_evidence',source_id:low.evidence},{source_type:'extracted_evidence',source_id:high.evidence}]);
 const agent=randomUUID();
 await seedAgentWithVersion(db.pool,{space,owner:user,agent,version:randomUUID(),systemPrompt:'Extract citable evidence.'});
 const rule=await posts.createRule({
  spaceId:space,sourceChannelId:channel,agentId:agent,projectId:null,name:'Extract evidence only',triggerType:'manual',
  triggerConfig:normalizeTriggerConfig(null,'manual'),inputConfig:normalizeInputConfig({}),
  actions:normalizeActions({batch_digest:false,extract_evidence:true}),createdByUserId:user,
 });
 // The model observes the same two excerpts again, the higher Evidence id first.
 vi.spyOn(RunOrchestrationService.prototype,'executeRun').mockImplementation(async input=>{
  const output={digest_markdown:'',item_summaries:[],proposal_markdown:'',
   item_decisions:[high,low].map(c=>({source_item_id:c.item,relevance:'relevant',confidence:0.9,reason:'Match.',matched_context_refs:[]})),
   evidence_candidates:[high,low].map(c=>({source_item_id:c.item,title:'Lattice evidence',content_excerpt:`Lattice evidence body ${c.item}`,confidence:0.8,matched_context_refs:[]}))};
  await db.pool.query(`UPDATE runs r SET status='succeeded',started_at=now(),output_json=$2::jsonb,runtime_profile_id=p.id,
    runtime_profile_selection_source='default',runtime_key=p.runtime_key,runtime_profile_snapshot_json=to_jsonb(p)
    FROM agent_runtime_profiles p WHERE r.id=$1 AND p.agent_id=r.agent_id AND p.is_default=true AND p.enabled=true`,
   [input.run_id,JSON.stringify({schema_version:'run_output.v1',result:{output_text:JSON.stringify(output)}})]);
  return {run_id:input.run_id,status:'succeeded'} as never;
 });
 // A reader holds the lower Evidence row, so the batch stops between its two refreshes.
 const reader=await db.pool.connect();
 let processing:Promise<unknown>|undefined,admitting:Promise<unknown>|undefined;
 try{
  await reader.query('BEGIN');
  await reader.query('SELECT id FROM extracted_evidence WHERE id=$1 FOR SHARE',[low.evidence]);
  const readerPid=(await reader.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  let processed=false,admitted=false;
  processing=new SourcePostProcessingService(db.pool,config()).runRuleForItems({spaceId:space,ruleId:rule.id,itemIds:[low.item,high.item]}).finally(()=>{processed=true;});
  await waitForBlockedBy(db.pool,readerPid,{settled:()=>processed});
  expect(processed,'the batch must stop at the lower Evidence row').toBe(false);
  admitting=brief.run().finally(()=>{admitted=true;});
  await waitForLockWaiter(db.pool,{waiters:2,settled:()=>admitted});
  expect(admitted,'Project Brief admission must wait on the batch').toBe(false);
  await reader.query('ROLLBACK');
  const [post,result]=await Promise.all([processing,admitting]);
  expect(post).toMatchObject({status:'succeeded'});
  expect(sends).toBe(1);
  expect(result).toMatchObject({items:[{object_id:project,source_draft_version:1}],brief:{synthesized:true}});
 }finally{
  await reader.query('ROLLBACK').catch(()=>undefined);
  reader.release();
  await Promise.allSettled([processing,admitting]);
 }
 const observations=await db.pool.query<{n:number}>(`SELECT jsonb_array_length(metadata_json->'evidence_observations')::int AS n FROM extracted_evidence WHERE id=ANY($1::varchar[]) ORDER BY id`,[[low.evidence,high.evidence]]);
 expect(observations.rows.map(r=>r.n)).toEqual([2,2]);
});

it.each([true,false])('settles the guarded Project Brief using its configured first model, provider succeeds: %s',async success=>{
 const identity={spaceId:space,userId:user},repo=new PgProjectRepository(db.pool);
 await syncBuiltinPrompts(db.pool,config().catalogRoot,['retrieval.synthesis']);
 await repo.upsertPublicSummary(identity,project,{summary_text:'Lattice Project summary',topics:['lattice']});
 await repo.publishPublicSummary(identity,project,1);
 const primary=await seedTestModelProvider(db.pool,{space,owner:user,config:config()});
 await db.pool.query("UPDATE model_providers SET base_url='https://policy.example.invalid/v1' WHERE id=$1",[primary]);
 await db.pool.query(`INSERT INTO provider_task_policies (id,space_id,task,chain_json,enabled,created_at,updated_at)
  VALUES ($1,$2,'retrieval_synthesis',$3::jsonb,true,now(),now())`,[randomUUID(),space,JSON.stringify([
   {provider_id:primary,model:'gpt-policy-model'},{provider_id:provider,model:'gpt-fallback-model'},
  ])]);
 const sendsTo:Array<{url:string;model:string}>=[];
 __setProviderHttpClientForTests({fetch:async(url,init)=>{
  const sent=JSON.parse(String(init?.body));
  sendsTo.push({url,model:sent.model});
  if(!success)return new Response('{}',{status:503});
  return openAiChatResponse({choices:[{message:{content:JSON.stringify({answer:'The selected model answered.',citations:[0]})}}],model:sent.model,usage:{}});
 }});
 const queue=new PgJobQueueRepository(db.pool);
 const job=await queue.enqueue({space_id:space,user_id:user,job_type:PROJECT_SUMMARY_BRIEF_JOB,max_attempts:1,payload:{request:{query:'lattice',mode:'lexical',persist_artifact:true}}});
 const envelope=await claimJobForHandler(db.pool,job.id);
 const handlers=new JobHandlerRegistry();
 registerProjectSummaryBriefJob(handlers,config());
 const result=await handlers.get(PROJECT_SUMMARY_BRIEF_JOB)!(envelope);
 expect(sendsTo).toEqual([{url:'https://policy.example.invalid/v1/chat/completions',model:'gpt-policy-model'}]);
 expect(result).toMatchObject({brief:{synthesized:success,answer:success?'The selected model answered.':null}});
 expect(result).toMatchObject({items:[{object_id:project,publication_id:expect.any(String),source_draft_version:1}],artifact_id:expect.any(String)});
 expect(await queue.getJob(job.id)).toMatchObject({status:'completed',result_json:result});
});

it.each(['embedding','native rerank'] as const)('checks current consent at every physical %s send',async kind=>{
 const {authority,envelope}=await setup();
 if(kind==='native rerank')await db.pool.query("UPDATE model_providers SET provider_type='zeroentropy',default_model='zerank-2' WHERE id=$1",[provider]);
 __setProviderHttpClientForTests({fetch:async()=>{sends++;return new Response(JSON.stringify(kind==='embedding'?{data:[{embedding:[1,0]}],model:'test-model',usage:{}}:{results:[{index:0,relevance_score:1}]}),{status:200,headers:{'content-type':'application/json'}});}});
 const common={provider_id:provider,single_attempt:true as const,spend:{kind:'person' as const,user_id:user},metering:{subject_user_id:user},egressPolicy:{externalEgressEnabled:true,authorizeSend:authority.combined()}};
 const send=()=>kind==='embedding'?completeProviderEmbedding(resolveProviderCommandStore(config()),space,{...common,inputs:['payload'],dimensions:2}):completeProviderRerank(resolveProviderCommandStore(config()),space,{...common,query:'payload',documents:['body']});
 await executeSourceDispatch(db.pool,envelope,async()=>{
  await send();expect(sends).toBe(1);
  await db.pool.query("UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allow_external_model_egress}','false') WHERE id=$1",[connection]);
  await expect(send()).rejects.toBeDefined();expect(sends).toBe(1);return {};
 });
});
