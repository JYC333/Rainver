import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import type {ApplyProposal} from '../src/modules/memory/memoryApplyRepository.js';
import {useTestDatabase} from './support/testDatabase.js';
import {seedMainlineRoomsForAllProjects,seedConversationMessages,seedServerHost,seedSpaceMember} from './support/domainSeeds.js';
import {claimJobForHandler} from './support/jobClaim.js';
import {resetTables} from './support/resetTables.js';
import {buildModuleServer} from './support/moduleServer.js';
import { runtimeContextModule } from "../src/modules/runtimeContext/routeModule.js";
import {policyModule} from '../src/modules/policy/index.js';
import {systemActionsModule} from '../src/modules/systemActions/index.js';
import {registerRuntimeContextPreviewJob} from '../src/modules/runtimeContext/previewRequests.js';
import {JobHandlerRegistry} from '../src/modules/jobs/handlerRegistry.js';
import {PgJobQueueRepository} from '../src/modules/jobs/repository.js';
import {previewSkillFiles} from '../src/modules/skills/skillImporter.js';
import {PgSkillsRepository,approveSkillImportInTransaction} from '../src/modules/skills/repository.js';
import {applySkillPackageBinding} from '../src/modules/skills/skillBindings.js';
import type {PoolClient} from 'pg';
import {MATRIX_REWRITE,PROJECT_AUDIENCE_SHARE,REQUEUE_PROJECT_LOCK,requeueableEvidenceMatrix} from './support/evidenceMatrixRequeue.js';
import {withTransaction} from '../src/db/tx.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {loadConfig} from '../src/config.js';
import {artifactsModule} from '../src/modules/artifacts/index.js';
import {contentAccessModule} from '../src/modules/contentAccess/index.js';
import {ContentAccessService} from '../src/modules/contentAccess/service.js';
import {InquiryThreadService} from '../src/modules/inquiry/threadService.js';
import {ResearchAcquisitionService} from '../src/modules/projectResearch/pipeline/researchAcquisitionService.js';
import {evidenceMatrixVersion,ProjectResearchArtifactService,researchContentSha256} from '../src/modules/projectResearch/artifactService.js';
import {releaseRuntimeContextPreview} from '../src/modules/runtimeContext/previewRequests.js';
import {PgInvocationDeliveryAuthorizer} from '../src/modules/runtimeContext/gateway.js';
import {ExecutionControlSnapshotSchema,RuntimeContextEnvelopeSchema} from '@rainver/protocol';
import {seedArxivSourceChain,seedRelevantCorpusItem} from './support/researchSeeds.js';
import {seedSourceConnection} from './support/sourceConnectionSeed.js';
import {waitForBlockedBy,waitForLockWaiter} from './support/lockWait.js';
import {seedRun} from './support/domainSeeds.js';
import {resolveAgentActorId} from '../src/db/actorResolver.js';
import {declareRunArtifact,applyRunArtifactDeclarations} from '../src/modules/projectWork/artifactDeclarations.js';
import { roomsModule } from "../src/modules/rooms/routeModule.js";
import {projectsModule} from '../src/modules/projects/index.js';
import {PgRunRepository} from '../src/modules/runs/repository.js';
import {PgRunSupervisor} from '../src/modules/runs/supervisor.js';
import {SUBSCRIPTION_QUOTA_EXHAUSTED} from '../src/modules/runs/retryPolicy.js';
import {seedCapturedReaderNote} from './support/capturedReaderNote.js';
import {PgProjectRepository} from '../src/modules/projects/repository.js';
import {projectRetrievalRegistry} from '../src/modules/projects/retrievalAdapter.js';
import {knowledgeRetrievalRegistry} from '../src/modules/knowledge/retrievalAdapter.js';
import {excerptAroundQuery} from '../src/modules/retrieval/normalize.js';
import {normalizeContextItem} from '../src/modules/runtimeContext/itemNormalizer.js';
import {RuntimeContextPlanner} from '../src/modules/runtimeContext/planner.js';
import {runtimeContextRetrievalRegistry} from '../src/modules/runtimeContext/productionAcquisition.js';
import {RetrievalProjectionService} from '../src/modules/retrieval/projectionService.js';
import {shareSpaceObjectWithProject} from '../src/modules/knowledge/spaceObjectProjectShares.js';
import {PgKnowledgeRepository} from '../src/modules/knowledge/repository.js';
import {writeProvenanceLinks} from '../src/modules/memory/memoryApplyProvenance.js';
import {applyClaimProposal} from './support/knowledgeFixtures.js';

const db=useTestDatabase(import.meta.filename,{max:8});
const config=()=>loadConfig({SERVER_DATABASE_URL:db.connectionUri,RAINVER_HOME:`/tmp/rainver-rc-preview-${process.pid}`});
let space:string,user:string,other:string,agent:string,version:string,project:string,session:string,message:string,run:string,artifact:string,skillPackage:string,app:ReturnType<typeof buildModuleServer>;
const q=(sql:string,params:unknown[]=[])=>db.pool.query(sql,params);

beforeEach(async()=>{
 await resetTables(db.pool,['hosts','machines'],{cascade:true});
 space=randomUUID();user=randomUUID();other=randomUUID();agent=randomUUID();version=randomUUID();project=randomUUID();session=randomUUID();message=randomUUID();run=randomUUID();artifact=randomUUID();
 const provider=randomUUID(),profile=randomUUID(),setup=randomUUID(),decision=randomUUID(),control=randomUUID();
 await q("INSERT INTO spaces(id,name,type,created_at,updated_at) VALUES($1,'S','team',now(),now())",[space]);
 await seedSpaceMember(db.pool,{space,user,role:'owner'});
 await seedSpaceMember(db.pool,{space,user:other,role:'member'});
 await q(`INSERT INTO agents(id,space_id,owner_user_id,name,status,agent_kind,visibility,access_level,created_at,updated_at) VALUES($1,$2,$3,'Agent','active','standard','private','full',now(),now())`,[agent,space,user]);
 await q(`INSERT INTO agent_versions(id,agent_id,space_id,version_label,system_prompt,context_policy_json,memory_policy_json,capabilities_json,tool_permissions_json,created_at) VALUES($1,$2,$3,'v1','Agent instruction.','{}','{}','[]','{}',now())`,[version,agent,space]);
 await q('UPDATE agents SET current_version_id=$2 WHERE id=$1',[agent,version]);
 await q(`INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'P','active',now(),now())`,[project,space,user]);
 await seedMainlineRoomsForAllProjects(db.pool);
 await q(`INSERT INTO artifacts(id,space_id,project_id,artifact_type,title,content,export_formats_json,visibility,access_level,owner_user_id,created_at,updated_at,metadata_json) VALUES($1,$2,$3,'evidence_matrix','Matrix','PRIVATE MATRIX BODY','[]','private','full',$4,now(),now(),'{"source_connection_ids":[]}')`,[artifact,space,project,user]);
 // A trusted-local provider keeps egress internal, as in the Delivery fixture.
 await q(`INSERT INTO model_providers(id,space_id,owner_user_id,name,provider_type,base_url,enabled,capabilities_json,config_json,created_at,updated_at) VALUES($1,$2,$3,'Local','ollama','http://localhost:11434',TRUE,'{}','{"deployment":"trusted_local"}',now(),now())`,[provider,space,user]);
 await q(`INSERT INTO model_provider_space_grants(id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at) VALUES($1,$2,$3,$4,$4,TRUE,FALSE,now(),now())`,[randomUUID(),provider,space,user]);
 const host=randomUUID();
 await seedServerHost(db.pool,{id:host,installations:{opencode:[{id:'managed:1.0.0',version:'1.0.0',logged_in:true,options:null,health_check_protocol:'acp'}]}});
 await q(`INSERT INTO agent_runtime_profiles(id,space_id,agent_id,execution_host_id,workspace_mode,runtime_installation,name,runtime_key,backend_mode,model_provider_id,model_name,runtime_config_json,runtime_policy_json,enabled,is_default,created_at,updated_at) VALUES($1,$2,$3,$5,'managed','managed:1.0.0','Default','opencode','model_provider',$4,'gpt-4o','{}','{}',true,true,now(),now())`,[profile,space,agent,provider,host]);
 await q(`INSERT INTO sessions(id,space_id,user_id,status,created_at,updated_at) VALUES($1,$2,$3,'active',now(),now())`,[session,space,user]);
 // A Skill package the person selected for this turn, bound to the Agent.
 const files=previewSkillFiles({files:[{path:'SKILL.md',content_base64:Buffer.from('---\nname: preview-skill\ndescription: Private skill body.\n---\nPRIVATE SKILL BODY\n').toString('base64')}]});
 const skills=new PgSkillsRepository(db.pool),identity={spaceId:space,userId:user};
 skillPackage=String((await skills.saveImportedSkill(identity,files)).id);
 await approveSkillImportInTransaction({db:db.pool,spaceId:space,userId:user,proposalId:randomUUID(),skillPackageId:skillPackage});
 const binding=await skills.createSkillBindingProposal(identity,skillPackage,{scope_type:'agent',scope_id:agent,enabled:true});
 await withTransaction(db.pool,async client=>{
  const row=(await client.query<ApplyProposal>('SELECT * FROM proposals WHERE id=$1',[binding.id])).rows[0]!;
  await applySkillPackageBinding({db:client,proposal:row,userId:user,config:config()});
  await client.query("UPDATE proposals SET status='accepted' WHERE id=$1",[binding.id]);
 });
 await q(`INSERT INTO policy_decision_records(id,space_id,actor_type,actor_id,action,resource_type,resource_id,decision,risk_level,policy_source,metadata_json,created_at) VALUES($1,$2,'user',$3,'work_context_setup.change','work_context_setup',$4,'allow','medium','test','{}',now())`,[decision,space,user,setup]);
 await q(`INSERT INTO work_context_setups(id,space_id,work_context_scope_id,scope_kind,version,user_id,project_id,project_folder_id,agent_id,runtime_ref_json,pinned_refs_json,excluded_refs_json,retrieval_preferences_json,continuity_preferences_json,project_brief_version_id,project_instruction_version_id,project_instruction_enabled,governing_policy_refs_json,setup_fingerprint,base_version,typed_diff_json,reason,policy_decision_record_id,created_by_user_id,created_at)
  VALUES($1,$2,$3,'direct_session',1,$4,$5,NULL,$6,NULL,'[]','[]','{"enabled":false}','{}',NULL,NULL,TRUE,'[]','preview-setup',NULL,'{}','test',$7,$4,now())`,[setup,space,session,user,project,agent,decision]);
 await q(`INSERT INTO runs(id,space_id,agent_id,agent_version_id,project_id,session_id,run_type,trigger_origin,status,mode,runtime_profile_id,runtime_profile_selection_source,runtime_key,model_provider_id,runtime_profile_snapshot_json,required_sandbox_level,instructed_by_user_id,owner_user_id,prompt,model_override_json,contract_snapshot_json,created_at,updated_at,execution_kind)
  VALUES($1,$2,$3,$4,$5,$6,'agent','manual','queued','live',$7,'default','opencode',$8,$9::jsonb,'none',$10,$10,'Use the matrix.',$11::jsonb,$12::jsonb,now(),now(),'agent')`,
  [run,space,agent,version,project,session,profile,provider,JSON.stringify({id:profile,runtime_key:'opencode',backend_mode:'model_provider',model_provider_id:provider,model_name:'gpt-4o',runtime_config_json:{},runtime_policy_json:{}}),user,
   JSON.stringify({chat_turn:{schema_version:'chat_turn.v1',session_id:session,user_id:user,user_message_id:message,agent_id:agent,agent_version_id:version,project_id:project}}),
   // The version its queue froze (`synthesisCoordinator.queue`): the body's digest and its named Source connections.
   JSON.stringify({workflow_input_json:{project_research:{evidence_matrix_artifact_id:artifact,operation_id:randomUUID(),evidence_matrix_sha256:researchContentSha256('PRIVATE MATRIX BODY'),evidence_matrix_source_connection_ids:[]}}})]);
 await seedConversationMessages(db.pool,{space,session,messages:[{id:message,role:'user',content:'',userId:user,runId:run,metadata:{}}]});
 await q(`INSERT INTO message_input_parts(id,space_id,session_id,message_id,position,kind,skill_package_id,display_name,media_type,byte_size,sha256) VALUES($1,$2,$3,$4,0,'skill',$5,'preview-skill','application/vnd.rainver.skill',0,$6)`,[randomUUID(),space,session,message,skillPackage,files.package_hash]);
 const snapshot={id:control,version:2,space_id:space,actor:{type:'user',user_id:user},project_id:project,project_folder_id:null,agent_id:agent,work_context_scope_id:session,work_context_setup_ref:{type:'work_context_setup',id:setup,version:'1'},project_brief_ref:null,project_instruction_ref:null,
  readable_scope:{space_id:space,allowed_source_types:[],unrestricted_source_categories:[],explicit_reference_types:[],explicit_reference_max:0,pinned_reference_types:[],pinned_reference_max:0,retrieval_enabled:false,retrieval_max_candidates:0,explicit_reference_sensitivity_ceiling:'normal',allowed_source_ids:[],excluded_source_ids:[],sensitivity_ceiling:'highly_restricted'},
  egress:{destination_type:'model_provider',destination_id:provider,sensitivity_ceiling:'highly_restricted',external_egress_allowed:true,allowed_provider_ids:[provider]},
  tool_grant_refs:[],credential_channel_ref:null,sandbox_profile_ref:null,approval_refs:[],
  persistence:{event_capture_allowed:true,checkpoint_allowed:true,memory_proposals_allowed:false,sealed_payload_retention_seconds:0},
  output_contract:{schema_ref:null,unstructured_output_allowed:true,max_output_tokens:1000},
  governing_policy_version_refs:[{type:'runtime_context_policy_version',id:'policy-v1',version:'1'}],policy_decision_refs:[],created_at:new Date().toISOString()};
 await q(`INSERT INTO execution_control_snapshots(id,space_id,run_id,snapshot_json,created_at) VALUES($1,$2,$3,$4::jsonb,now())`,[control,space,run,JSON.stringify(snapshot)]);
 app=buildModuleServer(config(),[runtimeContextModule,policyModule,systemActionsModule,artifactsModule,contentAccessModule]);
 __setAuthIdentityForTests({spaceId:space,userId:user});
});
afterEach(async()=>{__setAuthIdentityForTests(null);await app?.close();});

const turn=()=>({work_context_scope_id:session,expected_setup_version:1,current_message_ref:{type:'message',id:message},invocation_purpose:'preview'});
async function producePreview(){
 const admitted=await app.inject({method:'POST',url:'/api/v1/runtime-context/preview',payload:turn(),headers:{'idempotency-key':randomUUID()}});
 expect(admitted.statusCode,admitted.body).toBe(202);
 const id=admitted.json().data.job_id as string,registry=new JobHandlerRegistry();
 registerRuntimeContextPreviewJob(registry,config());
 const result=await registry.dispatch(await claimJobForHandler(db.pool,id));
 await new PgJobQueueRepository(db.pool).completeJob(id,result,'test');
 return id;
}
const read=async(job:string)=>{const res=await app.inject({method:'GET',url:`/api/v1/runtime-context/preview-requests/${job}`});expect(res.statusCode,res.body).toBe(200);return res.json() as {status:string;result:{items:Array<{source_ref:{type:string};payload:Record<string,unknown>}>;source_trace:unknown[]}|null;withheld:number};};
const withheld={status:'completed',result:null,withheld:1};
const gone=(r:{status:string;result:unknown;withheld:number})=>({status:r.status,result:r.result,withheld:r.withheld});

async function capturedReaderPreview(beforePlan?:(note:string)=>Promise<void>){
 const identity={spaceId:space,userId:user};
 const {note,artifactId,snapshotId}=await seedCapturedReaderNote(db.pool,{space,project,owner:user});
 await beforePlan?.(note);
 const producerProject=String((await new PgProjectRepository(db.pool).create(identity,{name:'Reader producer'})).id);
 const producerRoom=String((await q('SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline',[space,producerProject])).rows[0].id);
 const producerSession=randomUUID(),producerRun=randomUUID();
 await q(`INSERT INTO sessions(id,space_id,project_id,room_id,status,created_at,updated_at)
  VALUES ($1,$2,$3,$4,'active',now(),now())`,[producerSession,space,producerProject,producerRoom]);
 await seedRun(db.pool,{id:producerRun,space,owner:user,agent:randomUUID(),version:randomUUID()});
 await q('UPDATE runs SET session_id=$2,project_id=$3 WHERE id=$1',[producerRun,producerSession,producerProject]);
 // Current Reader originals are Run-less. Exercise the shared Artifact gate
 // with a retained original that has a producing Run in another Room.
 await q('UPDATE artifacts SET run_id=$2 WHERE id=$1',[artifactId,producerRun]);
 const adapter=knowledgeRetrievalRegistry.adapterFor('note')!;
 const canonical=await adapter.loadCanonical(db.pool,space,'note',note);
 const readable=await adapter.revalidate(db.pool,space,'note',note,user);
 expect(readable?.text).toContain('Captured lattice excerpt');
 const job=await producePreview();
 const envelope=RuntimeContextEnvelopeSchema.parse(await storedPreview(job));
 const contextItem=normalizeContextItem({
  sourceRef:{type:'note',id:note},acquisition:'retrieval',selection:'ranked',rank:1,
  semanticRole:'reference_data',trust:'derived',sensitivity:'normal',visibility:'private',ownerUserId:user,spaceId:space,egressEligible:true,
  text:[readable!.title,excerptAroundQuery(readable!.text!,envelope.turn_request.retrieval_intent??'')].join('\n'),
  revalidation:{status:'live',checked_at:new Date().toISOString(),source_updated_at:canonical!.updatedAt,source_connection_ids:canonical!.sourceConnectionIds},
 });
 const candidate=new RuntimeContextPlanner().plan({
  executionControlSnapshotId:envelope.execution_control_snapshot_id,setupRef:envelope.setup_ref,
  turn:envelope.turn_request,model:'gpt-4o',directItems:envelope.items,retrievalItems:[contextItem],
 });
 expect(candidate.items.some(item=>item.source_ref.id===note)).toBe(true);
 return {identity,note,artifactId,snapshotId,producerProject,producerRoom,producerRun,candidate};
}

async function readerSummaryItem({identity,note,candidate}:Awaited<ReturnType<typeof capturedReaderPreview>>){
  const type='project_public_summary';
  const projects=new PgProjectRepository(db.pool);
  await projects.upsertPublicSummary(identity,project,{
   summary_text:'Summary with Reader context',source_refs:[{source_type:'note',source_id:note}],
  });
  const publication=await projects.publishPublicSummary(identity,project,1);
  const adapter=projectRetrievalRegistry.adapterFor(type)!;
  const authority=await adapter.loadCanonical(db.pool,space,type,project);
  const readable=await adapter.revalidate(db.pool,space,type,project,user);
  expect(authority).not.toBeNull();
  expect(readable?.text).toContain('Summary with Reader context');
  return normalizeContextItem({
   sourceRef:{type,id:project},acquisition:'retrieval',selection:'ranked',rank:1,semanticRole:'reference_data',
   trust:'derived',sensitivity:'normal',visibility:'private',ownerUserId:user,spaceId:space,egressEligible:true,
   text:[readable!.title,excerptAroundQuery(readable!.text!,candidate.turn_request.retrieval_intent??'')].join('\n'),
   revalidation:{status:'live',checked_at:new Date().toISOString(),source_updated_at:authority!.updatedAt,
    source_connection_ids:authority!.sourceConnectionIds,publication_id:publication.id,source_draft_version:1},
  });
}

/** The Delivery gate over `envelope`, in its own transaction or in `on`'s open one. */
async function deliverReaderContext(envelope:ReturnType<RuntimeContextPlanner['plan']>,on?:PoolClient){
 const control=ExecutionControlSnapshotSchema.parse(
  (await q('SELECT snapshot_json FROM execution_control_snapshots WHERE id=$1',[envelope.execution_control_snapshot_id])).rows[0].snapshot_json,
 );
 const provider=String((await q('SELECT model_provider_id FROM runs WHERE id=$1',[run])).rows[0].model_provider_id);
 const authorize=(client:PoolClient)=>new PgInvocationDeliveryAuthorizer(config()).authorize(client,{
  spaceId:space,invocationId:run,envelope,control,runtimeKey:'opencode',providerId:provider,model:'gpt-4o',
  usageSourceId:`test:reader:${run}`,viewerUserId:user,
 },control);
 return on?authorize(on):withTransaction(db.pool,authorize);
}

/** The ranked Note envelope for an isolated Room recipient: the Agent's
 * retained Project differs from the Room's, so only the Room Project's content
 * may be released. */
async function isolatedNotePreview({note,producerProject,candidate}:Awaited<ReturnType<typeof capturedReaderPreview>>){
 const setup=candidate.setup_ref!.id;
 const room=String((await q('SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline',[space,project])).rows[0].id);
 const member=randomUUID(),scope=randomUUID();
 await q('UPDATE sessions SET user_id=NULL,agent_id=NULL,room_id=$2,project_id=$3 WHERE id=$1',[session,room,project]);
 await q('UPDATE agents SET access_project_id=$2 WHERE id=$1',[agent,producerProject]);
 await q(`INSERT INTO room_agent_members(id,space_id,room_id,agent_id,role,status,created_at,updated_at)
  VALUES($1,$2,$3,$4,'member','active',now(),now())`,[member,space,room,agent]);
 await q(`INSERT INTO room_agent_access_grants(id,space_id,room_id,agent_id,grantee_user_id,granted_by_user_id,created_at)
  VALUES($1,$2,$3,$4,$5,$5,now())`,[randomUUID(),space,room,agent,user]);
 await q(`INSERT INTO room_conversation_recipients(id,space_id,session_id,room_agent_member_id,created_at)
  VALUES($1,$2,$3,$4,now())`,[scope,space,session,member]);
 await q("UPDATE work_context_setups SET work_context_scope_id=$2,scope_kind='room_recipient' WHERE id=$1",[setup,scope]);
 await q("UPDATE execution_control_snapshots SET snapshot_json=jsonb_set(snapshot_json,'{work_context_scope_id}',to_jsonb($2::text)) WHERE id=$1",[candidate.execution_control_snapshot_id,scope]);
 const isolated=new RuntimeContextPlanner().plan({
  executionControlSnapshotId:candidate.execution_control_snapshot_id,setupRef:candidate.setup_ref,
  turn:{...candidate.turn_request,work_context_scope_id:scope},model:'gpt-4o',
  directItems:candidate.items.filter(item=>item.source_ref.type==='message'),
  retrievalItems:candidate.items.filter(item=>item.source_ref.id===note),
 });
 return isolated;
}

it.each(['note','project_public_summary'] as const)('pins the Reader snapshot during independent Delivery of a ranked %s',async type=>{
 const fixture=await capturedReaderPreview();
 const {note,snapshotId,candidate}=fixture;
 let envelope={...candidate,items:candidate.items.filter(item=>item.source_ref.id===note)};
 if(type==='project_public_summary'){
  envelope=new RuntimeContextPlanner().plan({
   executionControlSnapshotId:candidate.execution_control_snapshot_id,setupRef:candidate.setup_ref,
   turn:candidate.turn_request,model:'gpt-4o',
   directItems:candidate.items.filter(item=>item.source_ref.type==='message'),retrievalItems:[await readerSummaryItem(fixture)],
  });
 }
 const deliver=()=>deliverReaderContext(envelope);
 await expect(deliver()).resolves.toBeDefined();
 const writer=await db.pool.connect();
 let releasing:ReturnType<typeof deliver>|undefined;
 try{
  await writer.query('BEGIN');
  const pid=(await writer.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await writer.query('SELECT id FROM source_snapshots WHERE id=$1 FOR UPDATE',[snapshotId]);
  let settled=false;
  releasing=deliver().finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  await writer.query('COMMIT');
  await expect(releasing).resolves.toBeDefined();
 }finally{await writer.query('ROLLBACK').catch(()=>{});writer.release();await releasing?.catch(()=>{});}
});

it('pins a captured Reader Artifact Room before the preview locks its own Run',async()=>{
 const {identity,artifactId,producerRoom,producerRun,candidate}=await capturedReaderPreview();
 const preview=()=>releaseRuntimeContextPreview(db.pool,identity,candidate,config());
 expect((await preview()).withheld).toBe(0);
 const writer=await db.pool.connect();
 let result:ReturnType<typeof preview>|undefined;
 try{
  await writer.query('BEGIN');
  const pid=(await writer.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await writer.query('SELECT id FROM rooms WHERE id=$1 FOR UPDATE',[producerRoom]);
  let settled=false;
  result=preview().finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  // The preview has reached the producer Room but has yet to lock its Run.
  await writer.query('SELECT id FROM runs WHERE id=$1 FOR UPDATE NOWAIT',[run]);
  await writer.query('COMMIT');
  expect((await result).withheld).toBe(0);
 }finally{await writer.query('ROLLBACK').catch(()=>{});writer.release();await result?.catch(()=>{});}

 await q('UPDATE artifacts SET run_id=NULL WHERE id=$1',[artifactId]);
 const setupWriter=await db.pool.connect();
 let drifted:ReturnType<typeof preview>|undefined;
 try{
  await setupWriter.query('BEGIN');
  const pid=(await setupWriter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await setupWriter.query('SELECT id FROM work_context_setups WHERE work_context_scope_id=$1 FOR UPDATE',[session]);
  let settled=false;
  drifted=preview().finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  await q('UPDATE artifacts SET run_id=$2 WHERE id=$1',[artifactId,producerRun]);
  await setupWriter.query('COMMIT');
  expect(await drifted).toEqual({result:null,withheld:1});
 }finally{await setupWriter.query('ROLLBACK').catch(()=>{});setupWriter.release();await drifted?.catch(()=>{});}
 expect((await preview()).withheld).toBe(0);
});

it('keeps the isolated preview content in its Room Project even when a different Project is already locked for Reader authority',async()=>{
 const fixture=await capturedReaderPreview();
 const {identity,note,artifactId,producerProject,candidate}=fixture;
 await q('UPDATE artifacts SET project_id=$2 WHERE id=$1',[artifactId,producerProject]);
 const setup=candidate.setup_ref!.id;
 const isolated=await isolatedNotePreview(fixture);
 const preview=()=>releaseRuntimeContextPreview(db.pool,identity,isolated,config());
 expect((await preview()).withheld).toBe(0);
 const summary=new RuntimeContextPlanner().plan({
  executionControlSnapshotId:isolated.execution_control_snapshot_id,setupRef:isolated.setup_ref,
  turn:isolated.turn_request,model:'gpt-4o',
  directItems:isolated.items.filter(item=>item.source_ref.type==='message'),retrievalItems:[await readerSummaryItem(fixture)],
 });
 await expect(deliverReaderContext(summary)).resolves.toBeDefined();
 const writer=await db.pool.connect();
 let result:ReturnType<typeof preview>|undefined;
 try{
  await writer.query('BEGIN');
  const pid=(await writer.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await writer.query('SELECT id FROM work_context_setups WHERE id=$1 FOR UPDATE',[setup]);
  let settled=false;
  result=preview().finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  // Restrict the interleave to the content share, with both Project locks
  // already held by preview and the Note root owned by the sharing writer.
  await writer.query('SELECT id FROM space_objects WHERE id=$1 FOR UPDATE',[note]);
  await shareSpaceObjectWithProject(writer,{spaceId:space,objectId:note,projectId:producerProject,ownerProjectId:project,userId:user});
  await writer.query('COMMIT');
  expect(await result).toEqual({result:null,withheld:1});
 }finally{await writer.query('ROLLBACK').catch(()=>{});writer.release();await result?.catch(()=>{});}
 await expect(deliverReaderContext(summary)).rejects.toMatchObject({
  statusCode:409,message:"Isolated Room execution cannot receive another Project's context",
 });
});

/** A ranked Note whose only path to a Knowledge Source is its own provenance:
 * the Source names its connection in its `sources` row. */
async function knowledgeSourceNotePreview(sourceProject?:string){
 let record='';
 const connection=await seedSourceConnection(db.pool,{spaceId:space,ownerUserId:user});
 const fixture=await capturedReaderPreview(async note=>{
  record=String((await new PgKnowledgeRepository(db.pool).createSource({spaceId:space,userId:user},{
   source_type:'webpage',title:'Lattice reference',visibility:'space_shared',metadata:{source_connection_id:connection},
   ...(sourceProject?{project_id:sourceProject}:{}),
  })).id);
  await writeProvenanceLinks(db.pool,{spaceId:space,targetType:'note',targetId:note,
   entries:[{source_type:'note',source_id:record,evidence_json:{source_connection_ids:[]}}]});
 });
 expect(fixture.candidate.items.find(item=>item.source_ref.id===fixture.note)?.revalidation.source_connection_ids).toContain(connection);
 return {...fixture,record};
}

it("pins a ranked Note's Knowledge Source in the preview's own release closure: the formal Source writer is waited for, then the preview is withheld",async()=>{
 const {identity,record,candidate}=await knowledgeSourceNotePreview();
 const preview=()=>releaseRuntimeContextPreview(db.pool,identity,candidate,config());
 expect((await preview()).withheld).toBe(0);
 // A connection only its other owner may read.
 const denied=await seedSourceConnection(db.pool,{spaceId:space,ownerUserId:other});
 const writer=await db.pool.connect();
 let result:ReturnType<typeof preview>|undefined;
 try{
  await writer.query('BEGIN');
  const pid=(await writer.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await new PgKnowledgeRepository(writer).updateSource(identity,record,{metadata:{source_connection_id:denied}});
  let settled=false;
  result=preview().finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  expect(settled).toBe(false);
  await writer.query('COMMIT');
  expect(await result).toEqual({result:null,withheld:1});
 }finally{await writer.query('ROLLBACK').catch(()=>{});writer.release();await result?.catch(()=>{});}
 // Stable: the rebound Source is no longer readable for this person.
 expect(await preview()).toEqual({result:null,withheld:1});
});

it("takes a ranked Note's Knowledge Source Project before the Run as a lock dependency only, never as isolated Room content",async()=>{
 const sourceProject=String((await new PgProjectRepository(db.pool).create({spaceId:space,userId:user},{name:'Knowledge Source home'})).id);
 const fixture=await knowledgeSourceNotePreview(sourceProject);
 const isolated=await isolatedNotePreview(fixture);
 const preview=()=>releaseRuntimeContextPreview(db.pool,fixture.identity,isolated,config());
 expect(await preview()).toMatchObject({withheld:0,result:{items:expect.arrayContaining([expect.objectContaining({source_ref:expect.objectContaining({type:'note',id:fixture.note})})])}});
 const writer=await db.pool.connect();
 let result:ReturnType<typeof preview>|undefined;
 try{
  await writer.query('BEGIN');
  const pid=(await writer.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await writer.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[sourceProject]);
  let settled=false;
  result=preview().finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  expect(settled).toBe(false);
  // The preview waits on the Source's Project and has yet to lock its Run.
  await writer.query('SELECT id FROM runs WHERE id=$1 FOR UPDATE NOWAIT',[run]);
  await writer.query('COMMIT');
  expect((await result)?.withheld).toBe(0);
 }finally{await writer.query('ROLLBACK').catch(()=>{});writer.release();await result?.catch(()=>{});}
});

it("takes a ranked Note's own Claim with a ranked summary's Claim in one sorted root lock, so the formal Claim applier is never deadlocked",async()=>{
 const identity={spaceId:space,userId:user};
 const connection=await seedSourceConnection(db.pool,{spaceId:space,ownerUserId:user});
 const claimInput=(writer:Parameters<typeof applyClaimProposal>[1],proposalType:'claim_create'|'claim_update',payload:Record<string,unknown>)=>
  applyClaimProposal(db.pool,writer,config(),{spaceId:space,userId:user,proposalType,payload});
 const created:string[]=[];
 for(const text of ['The lattice cools first','The lattice heats last'])created.push(await withTransaction(db.pool,tx=>claimInput(tx,'claim_create',{
  operation:'claim_create',claim_kind:'fact',claim_text:text,subject_text:'Lattice',sources:[{source_connection_id:connection}],
 })));
 // Claim A, cited only by the ranked Note, sorts before Claim B, cited only
 // by the ranked Project summary.
 const [claimA,claimB]=created.sort() as [string,string];
 const fixture=await capturedReaderPreview(async note=>{
  await writeProvenanceLinks(db.pool,{spaceId:space,targetType:'note',targetId:note,
   entries:[{source_type:'note',source_id:claimA,evidence_json:{source_connection_ids:[]}}]});
 });
 const projects=new PgProjectRepository(db.pool);
 await projects.upsertPublicSummary(identity,project,{summary_text:'Summary citing the lattice heat claim',source_refs:[{source_type:'claim',source_id:claimB}]});
 const publication=await projects.publishPublicSummary(identity,project,1);
 const adapter=projectRetrievalRegistry.adapterFor('project_public_summary')!;
 const authority=await adapter.loadCanonical(db.pool,space,'project_public_summary',project);
 const readable=await adapter.revalidate(db.pool,space,'project_public_summary',project,user);
 const summary=normalizeContextItem({
  sourceRef:{type:'project_public_summary',id:project},acquisition:'retrieval',selection:'ranked',rank:2,semanticRole:'reference_data',
  trust:'derived',sensitivity:'normal',visibility:'private',ownerUserId:user,spaceId:space,egressEligible:true,
  text:[readable!.title,excerptAroundQuery(readable!.text!,fixture.candidate.turn_request.retrieval_intent??'')].join('\n'),
  revalidation:{status:'live',checked_at:new Date().toISOString(),source_updated_at:authority!.updatedAt,
   source_connection_ids:authority!.sourceConnectionIds,publication_id:publication.id,source_draft_version:1},
 });
 const {candidate,note}=fixture;
 const mixed=new RuntimeContextPlanner().plan({
  executionControlSnapshotId:candidate.execution_control_snapshot_id,setupRef:candidate.setup_ref,turn:candidate.turn_request,model:'gpt-4o',
  directItems:candidate.items.filter(item=>item.acquisition!=='retrieval'),
  retrievalItems:[...candidate.items.filter(item=>item.source_ref.id===note),summary],
 });
 expect(mixed.items.filter(item=>item.acquisition==='retrieval').map(item=>item.source_ref.type).sort()).toEqual(['note','project_public_summary']);
 const preview=()=>releaseRuntimeContextPreview(db.pool,identity,mixed,config());
 expect((await preview()).withheld).toBe(0);
 // Hold the preview right after its root locks (on B's `claims` row), then
 // queue the formal `claim_update` making A B's evidence: it takes A, then B,
 // `FOR UPDATE`. The preview must already hold A with B, never B alone while
 // its release closure later waits for A.
 const holder=await db.pool.connect(),writer=await db.pool.connect();
 let previewing:Promise<PromiseSettledResult<{withheld:number}>[]>|undefined,writing:Promise<PromiseSettledResult<unknown>[]>|undefined;
 try{
  await holder.query('BEGIN');
  const holderPid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await holder.query('SELECT object_id FROM claims WHERE space_id=$1 AND object_id=$2 FOR UPDATE',[space,claimB]);
  let settled=false;
  previewing=Promise.allSettled([preview().finally(()=>{settled=true;})]);
  await waitForBlockedBy(db.pool,holderPid,{settled:()=>settled});
  expect(settled).toBe(false);
  await writer.query('BEGIN');
  const writerPid=(await writer.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  writing=Promise.allSettled([claimInput(writer,'claim_update',{operation:'claim_update',target_claim_id:claimB,sources:[{source_object_id:claimA}]})]);
  await vi.waitUntil(async()=>(await q('SELECT cardinality(pg_blocking_pids($1::int))>0 AS blocked',[writerPid])).rows[0].blocked,{timeout:10_000,interval:20});
  await holder.query('ROLLBACK');
  // Neither side is a deadlock victim: the preview releases, then the writer applies.
  const [released]=await previewing,[written]=await writing;
  expect(released!.status,released!.status==='rejected'?String(released!.reason):'').toBe('fulfilled');
  expect((released as PromiseFulfilledResult<{withheld:number}>).value.withheld).toBe(0);
  expect(written!.status,written!.status==='rejected'?String(written!.reason):'').toBe('fulfilled');
  await writer.query('COMMIT');
 }finally{
  await holder.query('ROLLBACK').catch(()=>{});holder.release();
  await writer.query('ROLLBACK').catch(()=>{});writer.release();
  await previewing;await writing;
 }
 expect((await q('SELECT source_object_id FROM claim_sources WHERE space_id=$1 AND claim_id=$2',[space,claimB])).rows).toEqual([{source_object_id:claimA}]);
});

it.each([
 ['preview','source_item'],['delivery','source_item'],['preview','extracted_evidence'],['delivery','extracted_evidence'],['preview','note'],['delivery','note'],
] as const)("%s takes a ranked %s's Source item before a ranked Knowledge Source's row, so the formal document merge of that item into the Source is never deadlocked",async(mode,ranked)=>{
 const fixture=await capturedReaderPreview();
 const {identity,note,snapshotId,candidate}=fixture;
 // Source item I: the captured Note's own item, so the ranked Note's walked lineage reaches it.
 const item=String((await q('SELECT source_item_id FROM source_snapshots WHERE id=$1',[snapshotId])).rows[0].source_item_id);
 const uri=`https://docs.test/${randomUUID()}`;
 await q('UPDATE source_items SET canonical_uri=$2 WHERE id=$1',[item,uri]);
 // Knowledge Source S: the Project's document of the same address, materialized from another member's item.
 const first=randomUUID();
 await q(`INSERT INTO source_items (id,space_id,owner_user_id,visibility,item_type,title,canonical_uri,excerpt,first_seen_at,last_seen_at,content_state,retention_policy,created_at,updated_at)
  VALUES ($1,$2,$3,'space_shared','document','Lattice document',$4,'Lattice document excerpt',now(),now(),'excerpt_saved','summary_only',now(),now())`,[first,space,other,uri]);
 const {materializeDocumentFromSourceItem}=await import('../src/modules/sources/documentMaterializer.js');
 const created=await materializeDocumentFromSourceItem(db.pool,{spaceId:space,sourceItemId:first,projectId:project});
 expect(created).toMatchObject({created:true});
 const document=created!.objectId;
 // Evidence E of I's snapshot: its per-item gate locks E before I, so the
 // plan must already hold I, the snapshot and E in item → snapshot → evidence order.
 const evidence=randomUUID();
 await q(`INSERT INTO extracted_evidence (id,space_id,owner_user_id,visibility,source_object_type,source_item_id,source_snapshot_id,evidence_type,title,content_excerpt,extraction_method,trust_level,confidence,status,metadata_json,created_at,updated_at)
  VALUES ($1,$2,$3,'space_shared','source_item',$4,$5,'excerpt','Lattice evidence','Lattice evidence excerpt','manual','normal',0.5,'candidate','{}'::jsonb,now(),now())`,[evidence,space,user,item,snapshotId]);
 // All are search hits: a preview releases only projected targets.
 const projection=new RetrievalProjectionService(db.pool,runtimeContextRetrievalRegistry);
 await projection.reindex(space,'source',document);
 await projection.reindex(space,'source_item',item);
 await projection.reindex(space,'extracted_evidence',evidence);
 const rankedItem=async(type:'source_item'|'extracted_evidence'|'source',id:string,rank:number)=>{
  const adapter=runtimeContextRetrievalRegistry.adapterFor(type)!;
  const authority=await adapter.loadCanonical(db.pool,space,type,id);
  const readable=await adapter.revalidate(db.pool,space,type,id,user);
  expect(readable).not.toBeNull();
  return normalizeContextItem({
   sourceRef:{type,id},acquisition:'retrieval',selection:'ranked',rank,semanticRole:'reference_data',
   trust:'derived',sensitivity:'normal',visibility:'private',ownerUserId:user,spaceId:space,egressEligible:true,
   text:[readable!.title,readable!.text?excerptAroundQuery(readable!.text,candidate.turn_request.retrieval_intent??''):null].filter(Boolean).join('\n'),
   revalidation:{status:'live',checked_at:new Date().toISOString(),source_updated_at:authority!.updatedAt,source_connection_ids:authority!.sourceConnectionIds},
  });
 };
 const envelope=new RuntimeContextPlanner().plan({
  executionControlSnapshotId:candidate.execution_control_snapshot_id,setupRef:candidate.setup_ref,turn:candidate.turn_request,model:'gpt-4o',
  directItems:candidate.items.filter(item=>item.acquisition!=='retrieval'),
  retrievalItems:[await rankedItem('source',document,1),
   ranked==='note'?candidate.items.find(item=>item.source_ref.id===note)!:await rankedItem(ranked,ranked==='source_item'?item:evidence,2)],
 });
 const rankedIds=envelope.items.filter(item=>item.acquisition==='retrieval').map(item=>item.id);
 expect(envelope.items.filter(item=>item.acquisition==='retrieval').map(item=>item.source_ref.type).sort()).toEqual([ranked,'source'].sort());
 // Delivery gates only what the window accepted: neither ranked candidate may be
 // blocked, or the order below would pass without the reader taking either.
 if(mode==='delivery'){
  const decisions=new Map(envelope.window_plan.decisions.map(decision=>[decision.item_id,decision.decision]));
  expect(rankedIds).toHaveLength(2);
  for(const id of rankedIds){expect(decisions.get(id)).toEqual(expect.any(String));expect(decisions.get(id)).not.toBe('blocked');}
 }
 const read=mode==='preview'
  ?async()=>{const released=await releaseRuntimeContextPreview(db.pool,identity,envelope,config());expect(released.withheld).toBe(0);return released;}
  :()=>deliverReaderContext(envelope);
 await read();
 // The merge of I into S, as the formal writer runs it: I `FOR UPDATE`, the
 // document's lock, then S's `sources` row. Held at the document's lock (I
 // already taken), it lets the reader run up against I; then it updates S.
 // The reader must hold I before S's row, never S's row while waiting for I.
 const holder=await db.pool.connect(),writer=await db.pool.connect();
 let reading:Promise<PromiseSettledResult<unknown>[]>|undefined,merging:Promise<PromiseSettledResult<unknown>[]>|undefined;
 try{
  await holder.query('BEGIN');
  const holderPid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`document:${space}:${project}:${uri}`]);
  await writer.query('BEGIN');
  const writerPid=(await writer.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  let merged=false;
  merging=Promise.allSettled([materializeDocumentFromSourceItem(writer,{spaceId:space,sourceItemId:item,projectId:project}).finally(()=>{merged=true;})]);
  await waitForBlockedBy(db.pool,holderPid,{settled:()=>merged});
  expect(merged).toBe(false);
  let settled=false;
  reading=Promise.allSettled([read().finally(()=>{settled=true;})]);
  await waitForBlockedBy(db.pool,writerPid,{settled:()=>settled});
  expect(settled).toBe(false);
  await holder.query('ROLLBACK');
  const [merge]=await merging;
  expect(merge!.status,merge!.status==='rejected'?String(merge!.reason):'').toBe('fulfilled');
  expect((merge as PromiseFulfilledResult<unknown>).value).toEqual({objectId:document,created:false});
  await writer.query('COMMIT');
  // Neither side is a deadlock victim: the merge commits, then the reader completes over it.
  const [result]=await reading;
  expect(result!.status,result!.status==='rejected'?String(result!.reason):'').toBe('fulfilled');
 }finally{
  await holder.query('ROLLBACK').catch(()=>{});holder.release();
  await writer.query('ROLLBACK').catch(()=>{});writer.release();
  await reading;await merging;
 }
 expect((await q('SELECT reference_object_id FROM source_item_references WHERE space_id=$1 AND source_item_id=$2',[space,item])).rows).toEqual([{reference_object_id:document}]);
});

it('releases a completed preview only while every source it carries is still current, and withholds body, structure and provenance otherwise',async()=>{
 const job=await producePreview(),released=await read(job);
 expect(released.withheld).toBe(0);
 const types=released.result!.items.map(item=>item.source_ref.type);
 // The producer's non-retrieval sources reach the reader, not just Setup and retrieval refs.
 expect(types).toEqual(expect.arrayContaining(['message','agent_version','project_research_evidence_matrix','skill_package_binding']));
 expect(JSON.stringify(released.result)).toContain('PRIVATE MATRIX BODY');
 const withdrawals:Array<[string,string,string]>=[
  // [what changes, withdraw, restore]
  ['Artifact read',`UPDATE artifacts SET owner_user_id='${other}' WHERE id='${artifact}'`,`UPDATE artifacts SET owner_user_id='${user}' WHERE id='${artifact}'`],
  ['Artifact body',`UPDATE artifacts SET content='EDITED' WHERE id='${artifact}'`,`UPDATE artifacts SET content='PRIVATE MATRIX BODY' WHERE id='${artifact}'`],
  ['Skill binding',`UPDATE skill_bindings SET enabled=false WHERE skill_package_id='${skillPackage}'`,`UPDATE skill_bindings SET enabled=true WHERE skill_package_id='${skillPackage}'`],
  ['AgentVersion instruction',`UPDATE agent_versions SET system_prompt='Changed.' WHERE id='${version}'`,`UPDATE agent_versions SET system_prompt='Agent instruction.' WHERE id='${version}'`],
  ['Agent',`UPDATE agents SET status='archived' WHERE id='${agent}'`,`UPDATE agents SET status='active' WHERE id='${agent}'`],
  ['Project',`UPDATE projects SET deleted_at=now() WHERE id='${project}'`,`UPDATE projects SET deleted_at=NULL WHERE id='${project}'`],
  ['Session',`UPDATE sessions SET status='archived' WHERE id='${session}'`,`UPDATE sessions SET status='active' WHERE id='${session}'`],
  ['Message',`UPDATE messages SET content='Edited.' WHERE id='${message}'`,`UPDATE messages SET content='' WHERE id='${message}'`],
 ];
 for(const [label,withdraw,restore] of withdrawals){
  await q(withdraw);
  expect(gone(await read(job)),label).toEqual(withheld);
  await q(restore);
  expect((await read(job)).withheld,`${label} restored`).toBe(0);
 }
 // A newer Setup version withholds it too; another person never sees the request.
 __setAuthIdentityForTests({spaceId:space,userId:other});
 expect((await app.inject({method:'GET',url:`/api/v1/runtime-context/preview-requests/${job}`})).statusCode).toBe(404);
 __setAuthIdentityForTests({spaceId:space,userId:user});
 await q(`INSERT INTO work_context_setups(id,space_id,work_context_scope_id,scope_kind,version,user_id,project_id,project_folder_id,agent_id,runtime_ref_json,pinned_refs_json,excluded_refs_json,retrieval_preferences_json,continuity_preferences_json,project_brief_version_id,project_instruction_version_id,project_instruction_enabled,governing_policy_refs_json,setup_fingerprint,base_version,typed_diff_json,reason,policy_decision_record_id,created_by_user_id,created_at)
  SELECT $1,space_id,work_context_scope_id,scope_kind,2,user_id,project_id,project_folder_id,agent_id,runtime_ref_json,pinned_refs_json,excluded_refs_json,retrieval_preferences_json,continuity_preferences_json,project_brief_version_id,project_instruction_version_id,project_instruction_enabled,governing_policy_refs_json,'preview-setup-2',1,typed_diff_json,reason,policy_decision_record_id,created_by_user_id,now() FROM work_context_setups WHERE work_context_scope_id=$2 AND version=1`,[randomUUID(),session]);
 expect(gone(await read(job))).toEqual(withheld);
});

it('keeps a pending request empty, and stores no body when a source is withdrawn before the Job runs',async()=>{
 const admitted=await app.inject({method:'POST',url:'/api/v1/runtime-context/preview',payload:turn(),headers:{'idempotency-key':randomUUID()}});
 expect(admitted.statusCode,admitted.body).toBe(202);
 const id=admitted.json().data.job_id as string;
 expect(await read(id)).toEqual({job_id:id,status:'pending',result:null,withheld:0});
 await q(`UPDATE skill_bindings SET enabled=false WHERE skill_package_id=$1`,[skillPackage]);
 const registry=new JobHandlerRegistry();registerRuntimeContextPreviewJob(registry,config());
 await expect(registry.dispatch(await claimJobForHandler(db.pool,id))).rejects.toThrow();
 expect(JSON.stringify((await q('SELECT result_json FROM jobs WHERE id=$1',[id])).rows[0].result_json)).not.toContain('PRIVATE');
});

/**
 * A real Research Operation's Evidence Matrix M that read Input Artifact A
 * (`input_refs`). A belongs to `other` and is shared with the viewer through
 * the content-policy writer. Admission (`startAcquisition`) and the Matrix
 * (`ensureEvidenceMatrix`) are the real producers; the synthesis binding of
 * M to its Operation and the call's `input_refs` edge are written as the
 * synthesis stage and the Problem call admission store them.
 */
async function researchMatrix(){
 const third=randomUUID();await seedSpaceMember(db.pool,{space,user:third,role:'member'});
 const me={spaceId:space,userId:user};
 const thread=String((await new InquiryThreadService(db.pool).createThread(me,project,{kind:'question',statement:'Matrix question'})).id);
 const operation=(await new ResearchAcquisitionService(db.pool).startAcquisition(me,project,{threadId:thread,requestKey:'matrix',originRunId:null,originRoomId:null,originSessionId:null})).operation_id!;
 const workflow=String((await q(`SELECT research_call_json->>'workflow_id' AS id FROM project_operations WHERE id=$1`,[operation])).rows[0].id);
 const input=randomUUID();
 await q(`INSERT INTO artifacts(id,space_id,project_id,artifact_type,title,content,export_formats_json,visibility,access_level,owner_user_id,created_at,updated_at) VALUES($1,$2,$3,'document','Input','INPUT BODY','[]','private','full',$4,now(),now())`,[input,space,project,other]);
 await new ContentAccessService(db.pool).updatePolicy({spaceId:space,userId:other},'artifact',input,{visibility:'selected_users',access_level:'full',project_id:project,grants:[{user_id:user,access_level:'full'}]});
 const matrix=await new ProjectResearchArtifactService(db.pool).ensureEvidenceMatrix({spaceId:space,projectId:project,workflowId:workflow,operationId:operation,ownerUserId:user});
 await q(`UPDATE project_operations SET progress_json=progress_json||jsonb_build_object('artifact_ids',jsonb_build_array($2::text)),research_call_json=jsonb_set(research_call_json,'{input_refs}',$3::jsonb) WHERE id=$1`,[operation,matrix,JSON.stringify([{type:'artifact',id:input}])]);
 await freezeMatrix(matrix,operation);
 const body=String((await q('SELECT content FROM artifacts WHERE id=$1',[matrix])).rows[0].content);
 return {matrix,input,operation,third,body};
}
/** The synthesis Run's contract as its formal queue freezes it: the matrix version it is given now. */
async function freezeMatrix(matrix:string,operation:string){
 const version=await evidenceMatrixVersion(db.pool,space,project,matrix);
 await q(`UPDATE runs SET contract_snapshot_json=$2::jsonb WHERE id=$1`,[run,JSON.stringify({workflow_input_json:{project_research:{evidence_matrix_artifact_id:matrix,operation_id:operation,evidence_matrix_sha256:version.sha256,evidence_matrix_source_connection_ids:version.sourceConnectionIds}}})]);
}
const as=(id:string)=>__setAuthIdentityForTests({spaceId:space,userId:id});
/** The real content-policy command (PUT, operation core), as A's owner. */
async function shareInput(input:string,grantee:string){
 as(other);
 const res=await app.inject({method:'PUT',url:`/api/v1/content-access/artifact/${input}`,headers:{'idempotency-key':randomUUID()},payload:{visibility:'selected_users',access_level:'full',project_id:project,grants:[{user_id:grantee,access_level:'full'}]}});
 as(user);
 expect(res.statusCode,res.body).toBe(200);
}
/** The ordinary Artifact detail reader (REST), for the same person. */
const detailBody=async(id:string)=>{const res=await app.inject({method:'GET',url:`/api/v1/artifacts/${id}`});return res.statusCode===200?(res.json() as {content:string|null}).content:null;};
/** The shared Delivery consumer of the same Matrix item, in a rolled-back transaction. */
async function deliverMatrix(envelope:unknown){
 const parsed=RuntimeContextEnvelopeSchema.parse(envelope);
 const control=ExecutionControlSnapshotSchema.parse((await q('SELECT snapshot_json FROM execution_control_snapshots WHERE id=$1',[parsed.execution_control_snapshot_id])).rows[0].snapshot_json);
 const provider=String((await q('SELECT model_provider_id FROM runs WHERE id=$1',[run])).rows[0].model_provider_id);
 const only={...parsed,items:parsed.items.filter(item=>item.source_ref.type==='project_research_evidence_matrix')};
 const client=await db.pool.connect();
 try{
  await client.query('BEGIN');
  await new PgInvocationDeliveryAuthorizer().authorize(client,{spaceId:space,invocationId:run,envelope:only,control,runtimeKey:'opencode',providerId:provider,model:null,usageSourceId:`test:${run}`,viewerUserId:user},control);
  return 'delivered';
 }catch(error){return (error as {statusCode?:number}).statusCode??'error';}
 finally{await client.query('ROLLBACK');client.release();}
}

it('withholds a research Matrix preview exactly when the Artifact reader withholds the Matrix for a withdrawn input Artifact or Source, and releases it again on restore',async()=>{
 const m=await researchMatrix();
 const connection=randomUUID(),channel=randomUUID();
 await seedArxivSourceChain(db.pool,{space,owner:user,connection,connector:randomUUID(),channel,now:new Date().toISOString()});
 const material=await seedRelevantCorpusItem(db.pool,{space,project,owner:user});
 await q(`UPDATE source_items SET connection_id=$2 WHERE id=$1`,[material.sourceItemId,connection]);
 await q(`UPDATE project_operations SET progress_json=progress_json||jsonb_build_object('channel_ids',jsonb_build_array($2::text),'source_item_ids',jsonb_build_array($3::text)) WHERE id=$1`,[m.operation,channel,material.sourceItemId]);
 const job=await producePreview(),released=await read(job);
 expect(released.withheld).toBe(0);
 expect(released.result!.items.find(item=>item.source_ref.type==='project_research_evidence_matrix')).toBeTruthy();
 expect(JSON.stringify(released.result)).toContain(JSON.stringify(m.body).slice(1,40));
 expect(await detailBody(m.matrix)).toBe(m.body);
 const stored=(await q('SELECT result_json FROM jobs WHERE id=$1',[job])).rows[0].result_json.value;
 expect(await deliverMatrix(stored)).toBe('delivered');
 const cases:Array<[string,()=>Promise<void>,()=>Promise<void>]>=[
  ['input Artifact read',()=>shareInput(m.input,m.third),()=>shareInput(m.input,user)],
  ['Source connection',async()=>{await q(`UPDATE source_connections SET status='archived' WHERE id=$1`,[connection]);},async()=>{await q(`UPDATE source_connections SET status='active' WHERE id=$1`,[connection]);}],
 ];
 for(const [label,withdraw,restore] of cases){
  await withdraw();
  // The Matrix's own row, ACL and Project are unchanged; its producing call's dependency is not.
  expect((await q('SELECT content,owner_user_id,project_id FROM artifacts WHERE id=$1',[m.matrix])).rows[0]).toEqual({content:m.body,owner_user_id:user,project_id:project});
  expect(await detailBody(m.matrix),label).toBeNull();
  expect(gone(await read(job)),label).toEqual(withheld);
  expect(await deliverMatrix(stored),label).not.toBe('delivered');
  await restore();
  expect(await detailBody(m.matrix),`${label} restored`).toBe(m.body);
  expect((await read(job)).withheld,`${label} restored`).toBe(0);
  expect(await deliverMatrix(stored),`${label} restored`).toBe('delivered');
 }
 // A Job planned while the input is withdrawn stores no body.
 await shareInput(m.input,m.third);
 const admitted=await app.inject({method:'POST',url:'/api/v1/runtime-context/preview',payload:turn(),headers:{'idempotency-key':randomUUID()}});
 const id=admitted.json().data.job_id as string,registry=new JobHandlerRegistry();registerRuntimeContextPreviewJob(registry,config());
 await expect(registry.dispatch(await claimJobForHandler(db.pool,id))).rejects.toThrow();
 expect(JSON.stringify((await q('SELECT result_json FROM jobs WHERE id=$1',[id])).rows[0].result_json)).not.toContain('evidence_matrix.v1');
});

it('plans and delivers only the Matrix version the Run was queued with: a formal rewrite between queue and planning or planning and Delivery, a metadata-only change, a legacy contract and a refusing destination are refused; the writer waits for a held Delivery',async()=>{
 const m=await researchMatrix();
 const workflow=String((await q(`SELECT research_call_json->>'workflow_id' AS id FROM project_operations WHERE id=$1`,[m.operation])).rows[0].id);
 /** The formal matrix writer (`synthesisCoordinator.queue` rewrites the matrix in place), on the connection given. */
 const rewrite=(on:typeof db.pool|import('pg').PoolClient=db.pool)=>new ProjectResearchArtifactService(on).ensureEvidenceMatrix({spaceId:space,projectId:project,workflowId:workflow,operationId:m.operation,ownerUserId:user});
 /** Planning the Run's context now (the preview job's production acquisition): the stored envelope, or refused. */
 const plan=async()=>{
  const admitted=await app.inject({method:'POST',url:'/api/v1/runtime-context/preview',payload:turn(),headers:{'idempotency-key':randomUUID()}});
  const id=admitted.json().data.job_id as string,registry=new JobHandlerRegistry();registerRuntimeContextPreviewJob(registry,config());
  try{const result=await registry.dispatch(await claimJobForHandler(db.pool,id));await new PgJobQueueRepository(db.pool).completeJob(id,result,'test');return await storedPreview(id);}
  catch(error){expect(JSON.stringify((await q('SELECT result_json FROM jobs WHERE id=$1',[id])).rows[0].result_json)).not.toContain('evidence_matrix.v1');return null;}
 };
 // Unchanged since the queue froze it: planned and delivered.
 const planned=await plan();
 expect(planned).not.toBeNull();
 expect(await deliverMatrix(planned)).toBe('delivered');
 // Planned at A, rewritten to B by the formal writer before Delivery: the planned A is not delivered as the
 // version the Run was given, and the Run planned again now is refused rather than given B.
 await rewrite();
 expect(await deliverMatrix(planned)).toBe(409);
 expect(await plan()).toBeNull();
 // A Run queued now freezes B: planned and delivered.
 await freezeMatrix(m.matrix,m.operation);
 const current=await plan();
 expect(current).not.toBeNull();
 expect(await deliverMatrix(current)).toBe('delivered');
 // Delivery first: it holds the matrix until it commits, and the formal writer waits for it.
 {
  const parsed=RuntimeContextEnvelopeSchema.parse(current);
  const control=ExecutionControlSnapshotSchema.parse((await q('SELECT snapshot_json FROM execution_control_snapshots WHERE id=$1',[parsed.execution_control_snapshot_id])).rows[0].snapshot_json);
  const provider=String((await q('SELECT model_provider_id FROM runs WHERE id=$1',[run])).rows[0].model_provider_id);
  const only={...parsed,items:parsed.items.filter(item=>item.source_ref.type==='project_research_evidence_matrix')};
  const delivery=await db.pool.connect();
  try{
   await delivery.query('BEGIN');
   const pid=(await delivery.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
   await new PgInvocationDeliveryAuthorizer().authorize(delivery,{spaceId:space,invocationId:run,envelope:only,control,runtimeKey:'opencode',providerId:provider,model:null,usageSourceId:`test:${run}`,viewerUserId:user},control);
   let settled=false;
   const writer=rewrite().finally(()=>{settled=true;});
   await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
   expect(settled).toBe(false);
   await delivery.query('COMMIT');
   await writer;
  }finally{delivery.release();}
  expect(await deliverMatrix(current)).toBe(409);
 }
 // A metadata-only change of the Source connections the matrix names is another version; restored, it is the frozen one.
 await freezeMatrix(m.matrix,m.operation);
 const named=await plan();
 expect(await deliverMatrix(named)).toBe('delivered');
 const connections=(await q(`SELECT metadata_json->'source_connection_ids' AS c FROM artifacts WHERE id=$1`,[m.matrix])).rows[0].c;
 await q(`UPDATE artifacts SET metadata_json=jsonb_set(metadata_json,'{source_connection_ids}',$2::jsonb) WHERE id=$1`,[m.matrix,JSON.stringify([...connections,randomUUID()])]);
 expect(await deliverMatrix(named)).toBe(409);
 await q(`UPDATE artifacts SET metadata_json=jsonb_set(metadata_json,'{source_connection_ids}',$2::jsonb) WHERE id=$1`,[m.matrix,JSON.stringify(connections)]);
 expect(await deliverMatrix(named)).toBe('delivered');
 // A matrix naming a Source that no longer admits this Run's recipient — its Agent — though the person still reads
 // the matrix: the frozen version is not delivered (`releasedConnectionIds`: the person, the Run's Agent and the
 // Delivery's actual destination, here an external model; withdrawing the external consent also withholds the
 // matrix from the person's own reader, so that cannot tell the two gates apart).
 const connection=await seedSourceConnection(db.pool,{spaceId:space,ownerUserId:user,egress:'external_provider_allowed'});
 await q(`UPDATE artifacts SET metadata_json=jsonb_set(metadata_json,'{source_connection_ids}',$2::jsonb) WHERE id=$1`,[m.matrix,JSON.stringify([...connections,connection])]);
 await freezeMatrix(m.matrix,m.operation);
 const sourced=await plan();
 expect(await deliverMatrix(sourced)).toBe('delivered');
 const consent=(allow:boolean)=>q(`UPDATE source_connections SET consent_json=consent_json||$2::jsonb WHERE id=$1`,[connection,JSON.stringify({allowed_agent_ids:allow?[]:[randomUUID()]})]);
 await consent(false);
 expect(await detailBody(m.matrix)).toBe(String((await q('SELECT content FROM artifacts WHERE id=$1',[m.matrix])).rows[0].content));
 expect(await deliverMatrix(sourced)).toBe(409);
 await consent(true);
 expect(await deliverMatrix(sourced)).toBe('delivered');
 // A contract written before the version was frozen cannot say which version it was given: neither planned nor delivered.
 await q(`UPDATE runs SET contract_snapshot_json=$2::jsonb WHERE id=$1`,[run,JSON.stringify({workflow_input_json:{project_research:{evidence_matrix_artifact_id:m.matrix,operation_id:m.operation}}})]);
 expect(await deliverMatrix(sourced)).toBe(409);
 expect(await plan()).toBeNull();
});

it('orders the input Artifact policy writer against a held Matrix preview release, in both orders',async()=>{
 const m=await researchMatrix();
 const job=await producePreview();
 const stored=(await q('SELECT result_json FROM jobs WHERE id=$1',[job])).rows[0].result_json.value;
 // Release first: the decision holds the input Artifact's closure until it commits.
 const reader=await db.pool.connect();
 try{
  await reader.query('BEGIN');
  const pid=(await reader.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  expect((await releaseRuntimeContextPreview(reader,{spaceId:space,userId:user},stored,config())).withheld).toBe(0);
  let settled=false;
  as(other);
  const writer=app.inject({method:'PUT',url:`/api/v1/content-access/artifact/${m.input}`,headers:{'idempotency-key':randomUUID()},payload:{visibility:'selected_users',access_level:'full',project_id:project,grants:[{user_id:m.third,access_level:'full'}]}}).finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  expect(settled).toBe(false);
  await reader.query('COMMIT');
  expect((await writer).statusCode).toBe(200);
  as(user);
 }finally{reader.release();}
 expect(gone(await read(job))).toEqual(withheld);
 // Writer first: the release waits for the uncommitted revocation and withholds.
 await shareInput(m.input,user);
 expect((await read(job)).withheld).toBe(0);
 const writer=await db.pool.connect();
 try{
  await writer.query('BEGIN');
  const pid=(await writer.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await new ContentAccessService(writer).updatePolicy({spaceId:space,userId:other},'artifact',m.input,{visibility:'selected_users',access_level:'full',project_id:project,grants:[{user_id:m.third,access_level:'full'}]});
  let settled=false;
  const release=releaseRuntimeContextPreview(db.pool,{spaceId:space,userId:user},stored,config()).finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  expect(settled).toBe(false);
  await writer.query('COMMIT');
  expect(await release).toEqual({result:null,withheld:1});
 }finally{writer.release();}
});

/**
 * The Task-ownership branch of the research reference gate
 * (`referenceReadableSql`): Matrix M's call reads input Artifact A, which has
 * no Project and is readable to the call's Project only through Task T that
 * owns it. A is written as the host upload writes a Run's output (no Project,
 * because its Run has none) and linked to T by the real declaration applier
 * (`declareRunArtifact` then `applyRunArtifactDeclarations`). T belongs to
 * `other`, who shares it with this person through the content-policy writer;
 * T sits in Folder F.
 */
async function taskOwnedMatrix(){
 const third=randomUUID();await seedSpaceMember(db.pool,{space,user:third,role:'member'});
 const me={spaceId:space,userId:user};
 const thread=String((await new InquiryThreadService(db.pool).createThread(me,project,{kind:'question',statement:'Task-owned input'})).id);
 const operation=(await new ResearchAcquisitionService(db.pool).startAcquisition(me,project,{threadId:thread,requestKey:'task-owned',originRunId:null,originRoomId:null,originSessionId:null})).operation_id!;
 const workflow=String((await q(`SELECT research_call_json->>'workflow_id' AS id FROM project_operations WHERE id=$1`,[operation])).rows[0].id);
 const folder=randomUUID(),task=randomUUID(),producer=randomUUID(),input=randomUUID();
 await q(`INSERT INTO project_folders(id,space_id,project_id,name,kind,status,protected,system_managed,created_at,updated_at) VALUES($1,$2,$3,'work','docs','active',false,false,now(),now())`,[folder,space,project]);
 await q(`INSERT INTO tasks(id,space_id,project_id,project_folder_id,title,status,created_by_user_id,owner_user_id,visibility,created_at,updated_at) VALUES($1,$2,$3,$4,'Owning Task','in_progress',$5,$5,'private',now(),now())`,[task,space,project,folder,other]);
 await new ContentAccessService(db.pool).updatePolicy({spaceId:space,userId:other},'task',task,{visibility:'selected_users',access_level:'full',project_id:project,grants:[{user_id:user,access_level:'full'}]});
 await seedRun(db.pool,{id:producer,space,owner:other,agent:randomUUID(),version:randomUUID()});
 expect((await q('SELECT project_id FROM runs WHERE id=$1',[producer])).rows[0].project_id).toBeNull();
 const producerAgent=await resolveAgentActorId(db.pool,space,String((await q('SELECT agent_id FROM runs WHERE id=$1',[producer])).rows[0].agent_id));
 const declare=(taskId:string)=>declareRunArtifact(db.pool,{spaceId:space,actorId:producerAgent,agentId:producerAgent,runId:producer,instructedByUserId:other,projectId:project,idempotencyKey:randomUUID()},{id:taskId,project_id:project},{path:'out/input.md',artifact_type:'document'});
 await declare(task);
 await q(`INSERT INTO artifacts(id,space_id,run_id,artifact_type,title,content,mime_type,exportable,export_formats_json,preview,created_at,updated_at,metadata_json,visibility,owner_user_id,trust_level,project_id,project_folder_id)
  VALUES($1,$2,$3,'remote_output','out/input.md','TASK INPUT BODY','text/markdown',true,'["text/plain"]',false,now(),now(),'{}','space_shared',$4,'unknown',NULL,NULL)`,[input,space,producer,other]);
 await applyRunArtifactDeclarations(db.pool,{id:producer,space_id:space},[{artifact_id:input,name:'out/input.md'}]);
 expect((await q('SELECT task_id FROM task_artifacts WHERE artifact_id=$1',[input])).rows).toEqual([{task_id:task}]);
 const matrix=await new ProjectResearchArtifactService(db.pool).ensureEvidenceMatrix({spaceId:space,projectId:project,workflowId:workflow,operationId:operation,ownerUserId:user});
 await q(`UPDATE project_operations SET progress_json=progress_json||jsonb_build_object('artifact_ids',jsonb_build_array($2::text)),research_call_json=jsonb_set(research_call_json,'{input_refs}',$3::jsonb) WHERE id=$1`,[operation,matrix,JSON.stringify([{type:'artifact',id:input}])]);
 await freezeMatrix(matrix,operation);
 const body=String((await q('SELECT content FROM artifacts WHERE id=$1',[matrix])).rows[0].content);
 /** A second Task of the Project, readable to this person, that the producer's output is declared for. */
 const secondTask=async()=>{const id=randomUUID();await q(`INSERT INTO tasks(id,space_id,project_id,title,status,created_by_user_id,owner_user_id,visibility,created_at,updated_at) VALUES($1,$2,$3,'Second Task','in_progress',$4,$4,'space_shared',now(),now())`,[id,space,project,user]);return id;};
 const link=async(taskId:string)=>{await declare(taskId);await applyRunArtifactDeclarations(db.pool,{id:producer,space_id:space},[{artifact_id:input,name:'out/input.md'}]);};
 return {matrix,input,operation,task,folder,third,body,secondTask,link};
}
/** The real content-policy command (PUT, operation core) on T, as T's owner. */
async function shareTask(task:string,grantee:string){
 as(other);
 const res=await app.inject({method:'PUT',url:`/api/v1/content-access/task/${task}`,headers:{'idempotency-key':randomUUID()},payload:{visibility:'selected_users',access_level:'full',project_id:project,grants:[{user_id:grantee,access_level:'full'}]}});
 as(user);
 expect(res.statusCode,res.body).toBe(200);
}
const storedPreview=async(job:string)=>(await q('SELECT result_json FROM jobs WHERE id=$1',[job])).rows[0].result_json.value;

it('withholds a Matrix whose Project-less input passes only through its owning Task when that Task is withdrawn, exactly as the Artifact reader does, and releases it on restore',async()=>{
 const m=await taskOwnedMatrix();
 const job=await producePreview(),stored=await storedPreview(job);
 expect((await read(job)).withheld).toBe(0);
 expect(await detailBody(m.matrix)).toBe(m.body);
 expect(await deliverMatrix(stored)).toBe('delivered');
 // T's owner hands T to someone else: A's own row, ACL and link are unchanged.
 await shareTask(m.task,m.third);
 expect((await q('SELECT project_id,visibility FROM artifacts WHERE id=$1',[m.input])).rows[0]).toEqual({project_id:null,visibility:'space_shared'});
 expect(await detailBody(m.matrix)).toBeNull();
 expect(gone(await read(job))).toEqual(withheld);
 expect(await deliverMatrix(stored)).not.toBe('delivered');
 await shareTask(m.task,user);
 expect(await detailBody(m.matrix)).toBe(m.body);
 expect((await read(job)).withheld).toBe(0);
 expect(await deliverMatrix(stored)).toBe('delivered');
});

it('orders the owning Task policy writer against a held Matrix preview release and Delivery, in both orders',async()=>{
 const m=await taskOwnedMatrix();
 const job=await producePreview(),stored=await storedPreview(job);
 // Release first: the decision holds T, its grants and its link until it commits.
 const reader=await db.pool.connect();
 try{
  await reader.query('BEGIN');
  const pid=(await reader.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  expect((await releaseRuntimeContextPreview(reader,{spaceId:space,userId:user},stored,config())).withheld).toBe(0);
  let settled=false;
  as(other);
  const writer=app.inject({method:'PUT',url:`/api/v1/content-access/task/${m.task}`,headers:{'idempotency-key':randomUUID()},payload:{visibility:'selected_users',access_level:'full',project_id:project,grants:[{user_id:m.third,access_level:'full'}]}}).finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  expect(settled,'the Task policy writer waits for the release to commit').toBe(false);
  await reader.query('COMMIT');
  expect((await writer).statusCode).toBe(200);
  as(user);
 }finally{reader.release();}
 // After the revocation the ordinary detail reader and the envelope agree.
 expect(await detailBody(m.matrix)).toBeNull();
 expect(gone(await read(job))).toEqual(withheld);
 // Writer first: the release and Delivery wait for the uncommitted revocation and withhold.
 await shareTask(m.task,user);
 expect((await read(job)).withheld).toBe(0);
 for(const consumer of ['preview','delivery'] as const){
  const writer=await db.pool.connect();
  try{
   await writer.query('BEGIN');
   const pid=(await writer.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
   await new ContentAccessService(writer).updatePolicy({spaceId:space,userId:other},'task',m.task,{visibility:'selected_users',access_level:'full',project_id:project,grants:[{user_id:m.third,access_level:'full'}]});
   let settled=false;
   const decision=(consumer==='preview'?releaseRuntimeContextPreview(db.pool,{spaceId:space,userId:user},stored,config()):deliverMatrix(stored)).finally(()=>{settled=true;});
   await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
   expect(settled,consumer).toBe(false);
   await writer.query('COMMIT');
   if(consumer==='preview')expect(await decision).toEqual({result:null,withheld:1});
   else expect(await decision).not.toBe('delivered');
  }finally{writer.release();}
  await shareTask(m.task,user);
 }
 expect(await deliverMatrix(stored)).toBe('delivered');
});

it('refuses a Matrix release whose Task-ownership closure changed while it waited for its locks, and releases the unchanged state on the next read',async()=>{
 const m=await taskOwnedMatrix();
 const job=await producePreview(),stored=await storedPreview(job);
 const second=await m.secondTask();
 const other2=randomUUID();
 await q(`INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'P2','active',now(),now())`,[other2,space,user]);
 const changes:Array<[string,()=>Promise<void>]>=[
  // The real declaration applier links A to a second Task of the Project.
  ['link added',()=>m.link(second)],
  // No product writer moves a Task across Projects; the row changes directly.
  ['owning Task moved to another Project',async()=>{await q('UPDATE tasks SET project_id=$2 WHERE id=$1',[second,other2]);}],
 ];
 for(const [label,change] of changes){
  // A Folder writer holds T's Folder, which the release takes after discovering its closure.
  const holder=await db.pool.connect();
  try{
   await holder.query('BEGIN');
   const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
   await holder.query('SELECT id FROM project_folders WHERE id=$1 FOR UPDATE',[m.folder]);
   let settled=false;
   const release=releaseRuntimeContextPreview(db.pool,{spaceId:space,userId:user},stored,config()).finally(()=>{settled=true;});
   await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
   expect(settled,label).toBe(false);
   await change();
   await holder.query('COMMIT');
   expect(await release,label).toEqual({result:null,withheld:1});
  }finally{holder.release();}
  // The Matrix is still releasable through T: only the in-flight decision was refused.
  expect(await detailBody(m.matrix),label).toBe(m.body);
  expect((await read(job)).withheld,label).toBe(0);
 }
});

/**
 * "Continue anyway" on the Room conversation of a Run held for quota
 * recovery, against that Run's Matrix release: the research call that
 * produced M was requested by this Run, so M's release closure reads the
 * Run's Room. The writer takes the Room, then every held Run of the
 * conversation FOR UPDATE; the release must take the Room before the Run.
 */
it('a Matrix Delivery of a Run held for quota recovery and "Continue anyway" on its Room conversation both complete',async()=>{
 const m=await researchMatrix();
 const job=await producePreview(),envelope=RuntimeContextEnvelopeSchema.parse(await storedPreview(job));
 const only={...envelope,items:envelope.items.filter(item=>item.source_ref.type==='project_research_evidence_matrix')};
 expect(only.items).toHaveLength(1);
 const room=(await q('SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline',[space,project])).rows[0].id as string;
 // The Run's conversation, with its turn's message, is the Project mainline Room's.
 const roomSession=session,thread=randomUUID(),task=randomUUID();
 // The server host the fixture registered.
 const host=String((await q('SELECT id FROM hosts LIMIT 1')).rows[0].id);
 await q("UPDATE sessions SET room_id=$2,project_id=$3,user_id=NULL,title='Room talk' WHERE id=$1",[roomSession,room,project]);
 await q("INSERT INTO tasks(id,space_id,project_id,title,status,owner_user_id,visibility,created_at,updated_at) VALUES($1,$2,$3,'Continue work','in_progress',$4,'space_shared',now(),now())",[task,space,project,user]);
 await q(`INSERT INTO host_threads(id,space_id,execution_host_id,workspace_mode,session_id,agent_id,container_kind,runtime_key,runtime_installation,dispatch_lock_id,created_by_user_id,created_at,updated_at)
  VALUES($1,$2,$3,'managed',$4,$5,'conversation','claude_code','managed:1.0.0',$6,$7,now(),now())`,[thread,space,host,roomSession,agent,run,user]);
 await q("UPDATE agent_runtime_profiles SET runtime_key='claude_code',backend_mode='runtime_native',model_provider_id=NULL,model_name=NULL WHERE agent_id=$1",[agent]);
 // The Run requested the research that produced M, from its Room conversation.
 await q(`UPDATE project_operations SET research_call_json=jsonb_set(research_call_json,'{requested_by_run_id}',to_jsonb($2::text)) WHERE id=$1`,[m.operation,run]);
 // An accepted Invocation Snapshot of the Run's attempt, kept across the requeue.
 const delivery=randomUUID(),control=envelope.execution_control_snapshot_id;
 await q("INSERT INTO invocation_deliveries(id,space_id,invocation_id,attempt,execution_control_snapshot_id,runtime_key,renderer_version,delivery_metadata_json,created_at) VALUES($1,$2,$3,1,$4,'claude_code','test.v1','{}'::jsonb,now())",[delivery,space,run,control]);
 await q("INSERT INTO invocation_snapshots(id,space_id,invocation_id,delivery_id,attempt,safe_snapshot_json,status,created_at,updated_at) VALUES($1,$2,$3,$4,1,'{}'::jsonb,'accepted',now(),now())",[randomUUID(),space,run,delivery]);
 // The attempt is refused by the subscription quota; the real supervisor requeues the same Run and holds it for recovery.
 const reset=Math.floor((Date.now()+3600_000)/1000);
 await q(`UPDATE runs SET status='failed',runtime_key='claude_code',model_provider_id=NULL,session_id=$2,host_task_thread_id=$3,
   runtime_profile_snapshot_json=runtime_profile_snapshot_json||'{"runtime_key":"claude_code","backend_mode":"runtime_native","model_provider_id":null}'::jsonb,
   contract_snapshot_json=contract_snapshot_json||$4::jsonb,error_json=$5::jsonb,error_message=$6,started_at=now(),ended_at=now() WHERE id=$1`,
  [run,roomSession,thread,JSON.stringify({source:{kind:'task',id:task},max_attempts:2}),JSON.stringify({error_code:SUBSCRIPTION_QUOTA_EXHAUSTED}),`Claude AI usage limit reached|${reset}`]);
 await q("INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,error_code,started_at,ended_at,created_at,updated_at) VALUES($1,$2,$3,1,'failed',$4,now(),now(),now(),now())",[randomUUID(),space,run,SUBSCRIPTION_QUOTA_EXHAUSTED]);
 await new PgRunSupervisor(db.pool).supervise({run:(await new PgRunRepository(db.pool).getRun(space,run))!,attempt_number:1,evaluation:{outcome_status:'failed',failure_reason_code:SUBSCRIPTION_QUOTA_EXHAUSTED}});
 // The Run's execution authority now names its CLI egress, as a native attempt's does.
 await q(`UPDATE execution_control_snapshots SET snapshot_json=jsonb_set(snapshot_json,'{egress}',$2::jsonb) WHERE id=$1`,[control,JSON.stringify({destination_type:'local_cli',destination_id:'claude_code',sensitivity_ceiling:'highly_restricted',external_egress_allowed:true,allowed_provider_ids:[]})]);
 const state=async()=>({
  run:(await q("SELECT status,output_json->'waiting_for_quota' AS marker FROM runs WHERE id=$1",[run])).rows[0],
  snapshots:Number((await q("SELECT count(*) AS n FROM invocation_snapshots WHERE invocation_id=$1 AND status='accepted'",[run])).rows[0].n),
  jobs:Number((await q("SELECT count(*) AS n FROM jobs WHERE job_type='agent_run' AND payload_json->>'run_id'=$1",[run])).rows[0].n),
  claim:(await q('SELECT dispatch_lock_id FROM host_threads WHERE id=$1',[thread])).rows[0].dispatch_lock_id,
 });
 const held=await state();
 expect(held.run).toMatchObject({status:'queued',marker:{recovery:{auto_continue:true}}});
 expect(held.snapshots).toBe(1);
 // The shared Delivery gate (`authorizeEnvelope`, also the preview release's), carrying the Matrix item.
 const decide=async()=>{
  const control2=ExecutionControlSnapshotSchema.parse((await q('SELECT snapshot_json FROM execution_control_snapshots WHERE id=$1',[control])).rows[0].snapshot_json);
  return withTransaction(db.pool,async client=>{
   await new PgInvocationDeliveryAuthorizer().authorize(client,{spaceId:space,invocationId:run,envelope:only,control:control2,runtimeKey:'claude_code',providerId:null,model:null,usageSourceId:`test:${run}`,viewerUserId:user},control2);
   return 'released';
  });
 };
 // The gate releases M for the held Run while nothing contends.
 expect(await decide()).toBe('released');
 const rooms=buildModuleServer(config(),[roomsModule]);
 const holder=await db.pool.connect();
 try{
  await holder.query('BEGIN');
  const pid=Number((await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
  // A Run status writer holds the Run: the release has taken the Room (and,
  // before it, every Project) and waits here, at the Run.
  await holder.query('SELECT id FROM runs WHERE id=$1 FOR NO KEY UPDATE',[run]);
  let decided=false;const deciding=decide().finally(()=>{decided=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>decided});
  expect(decided,'the release waits on the Run').toBe(false);
  let continued=false;
  const continuing=rooms.inject({method:'POST',url:`/api/v1/rooms/${room}/conversations/${roomSession}/quota/continue`,payload:{},headers:{'idempotency-key':randomUUID()}}).finally(()=>{continued=true;});
  await waitForLockWaiter(db.pool,{waiters:2,settled:()=>continued});
  expect(continued,'Continue anyway waits behind the release, on the Room').toBe(false);
  await holder.query('COMMIT');
  const [decision,continuation]=await Promise.allSettled([deciding,continuing]);
  expect(decision.status,decision.status==='rejected'?String((decision.reason as Error).message):'').toBe('fulfilled');
  expect((decision as PromiseFulfilledResult<string>).value).toBe('released');
  expect(continuation.status).toBe('fulfilled');
  const response=(continuation as PromiseFulfilledResult<{statusCode:number;body:string}>).value;
  expect(response.statusCode,response.body).toBe(200);
  // A recovery hold stays with its own scheduler: marker, snapshot, Job and Host claim unchanged.
  expect(await state()).toEqual(held);
 }finally{await holder.query('ROLLBACK').catch(()=>{});holder.release();await rooms.close();}
});

/**
 * Project archive (the real `project.archive` operation) against the shared
 * gate on the same workflow Run. Archive takes the Project FOR UPDATE, then
 * pauses its automations, cancels its workflow executions, Jobs and Runs;
 * the Run has no execution lock, so `markRunTerminal` takes it FOR UPDATE.
 * The gate must take the Project before the Run. Both orders are staged
 * with a third transaction that holds a row only one side needs next:
 * archive first — the workflow execution row (archive waits on it holding
 * the Project, before any Run); gate first — the Setup row (the gate waits
 * on it after its Run). No sleep: each step waits on PostgreSQL lock waits.
 */
async function workflowRun(){
 const automation=randomUUID(),execution=randomUUID(),asset=randomUUID(),workflowVersion=randomUUID();
 await q(`INSERT INTO evolvable_assets(id,space_id,asset_type,asset_key,display_name,description,owner_scope_type,status,metadata_json,created_at,updated_at)
  VALUES($1,NULL,'workflow_template',$2,'Archive workflow','Archive workflow','system','active','{}'::jsonb,now(),now())`,[asset,`workflow.archive-${asset}`]);
 await q(`INSERT INTO evolvable_asset_versions(id,asset_id,space_id,scope_type,version,status,source,content_hash,content_json,created_at,updated_at)
  VALUES($1,$2,NULL,'system',1,'approved','built_in','archive-test','{}'::jsonb,now(),now())`,[workflowVersion,asset]);
 await q(`INSERT INTO automations(id,space_id,owner_user_id,agent_id,project_id,name,trigger_type,status,preflight_snapshot_json,config_json,created_at,updated_at)
  VALUES($1,$2,$3,$4,$5,'Workflow','manual','active','{}','{"target_type":"workflow"}',now(),now())`,[automation,space,user,agent,project]);
 // The rows `WorkflowExecutionService.start` writes: a running execution whose coordinator is this Run.
 await q(`INSERT INTO workflow_executions(id,space_id,automation_id,workflow_version_id,root_run_id,status,trigger_type,definition_json,responsible_user_id,created_at,started_at,updated_at)
  VALUES($1,$2,$3,$4,$5,'running','manual','{}',$6,now(),now(),now())`,[execution,space,automation,workflowVersion,run,user]);
 await q("UPDATE runs SET run_type='workflow',status='waiting_for_dependency' WHERE id=$1",[run]);
 const job=await new PgJobQueueRepository(db.pool).enqueue({job_type:'agent_run',space_id:space,user_id:user,agent_id:agent,payload:{run_id:run,agent_id:agent}});
 expect((await q('SELECT count(*)::int AS n FROM run_execution_locks WHERE run_id=$1',[run])).rows[0].n).toBe(0);
 return {automation,execution,job:job.id};
}
for(const consumer of ['delivery','preview'] as const)for(const first of ['archive','gate'] as const){
 it(`Project archive and the ${consumer} gate on its workflow Run both complete, ${first} first`,async()=>{
  const job=await producePreview(),stored=RuntimeContextEnvelopeSchema.parse(await storedPreview(job));
  const wf=await workflowRun();
  const projects=buildModuleServer(config(),[projectsModule,policyModule,systemActionsModule]);
  const gate=async()=>{
   if(consumer==='preview')return (await releaseRuntimeContextPreview(db.pool,{spaceId:space,userId:user},stored,config())).withheld===0?'released':'withheld';
   const control=ExecutionControlSnapshotSchema.parse((await q('SELECT snapshot_json FROM execution_control_snapshots WHERE id=$1',[stored.execution_control_snapshot_id])).rows[0].snapshot_json);
   const provider=String((await q('SELECT model_provider_id FROM runs WHERE id=$1',[run])).rows[0].model_provider_id);
   const only={...stored,items:stored.items.filter(item=>item.source_ref.type==='project_research_evidence_matrix')};
   return withTransaction(db.pool,async client=>{
    await new PgInvocationDeliveryAuthorizer().authorize(client,{spaceId:space,invocationId:run,envelope:only,control,runtimeKey:'opencode',providerId:provider,model:null,usageSourceId:`test:${run}`,viewerUserId:user},control);
    return 'released';
   });
  };
  const holder=await db.pool.connect();
  try{
   await holder.query('BEGIN');
   const pid=Number((await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
   let archived=false,gated=false;
   const archive=()=>projects.inject({method:'POST',url:`/api/v1/projects/${project}/archive`,payload:{},headers:{'idempotency-key':randomUUID()}}).finally(()=>{archived=true;});
   const gating=()=>gate().finally(()=>{gated=true;});
   let archiving:ReturnType<typeof archive>,deciding:ReturnType<typeof gating>;
   if(first==='archive'){
    await holder.query('SELECT id FROM workflow_executions WHERE id=$1 FOR UPDATE',[wf.execution]);
    archiving=archive();
    await waitForBlockedBy(db.pool,pid,{settled:()=>archived});
    expect(archived,'archive holds the Project and waits on the execution').toBe(false);
    deciding=gating();
   }else{
    await holder.query('SELECT id FROM work_context_setups WHERE work_context_scope_id=$1 FOR UPDATE',[session]);
    deciding=gating();
    await waitForBlockedBy(db.pool,pid,{settled:()=>gated});
    expect(gated,'the gate waits on the Setup').toBe(false);
    archiving=archive();
   }
   await waitForLockWaiter(db.pool,{waiters:2,settled:()=>archived||gated});
   expect(archived||gated,'both wait').toBe(false);
   await holder.query('COMMIT');
   const [decision,archival]=await Promise.allSettled([deciding,archiving]);
   expect(decision.status,decision.status==='rejected'?String((decision.reason as Error).message):'').toBe('fulfilled');
   expect(archival.status).toBe('fulfilled');
   const response=(archival as PromiseFulfilledResult<{statusCode:number;body:string}>).value;
   expect(response.statusCode,response.body).toBe(200);
   // Archive's own semantics hold: the Project, automation, execution, Job and Run.
   expect((await q('SELECT status FROM projects WHERE id=$1',[project])).rows[0].status).toBe('archived');
   expect((await q('SELECT status FROM automations WHERE id=$1',[wf.automation])).rows[0].status).toBe('paused');
   expect((await q('SELECT status FROM workflow_executions WHERE id=$1',[wf.execution])).rows[0].status).toBe('cancelled');
   expect((await q('SELECT status FROM jobs WHERE id=$1',[wf.job])).rows[0].status).toBe('cancelled');
   expect((await q("SELECT status,error_json->>'error_code' AS code FROM runs WHERE id=$1",[run])).rows[0]).toMatchObject({status:'cancelled',code:'project_archived'});
  }finally{await holder.query('ROLLBACK').catch(()=>{});holder.release();await projects.close();}
 });
}

/**
 * The preview release of a workflow Work Context: its readable check takes
 * the execution and its root Run. Archive first, held after its Project at
 * the automation row (the next row it updates); the release must wait at the
 * Project, not hold the execution and Run while archive waits on them.
 */
it('Project archive and the preview release of its workflow Work Context both complete, archive first',async()=>{
 const job=await producePreview(),stored=RuntimeContextEnvelopeSchema.parse(await storedPreview(job));
 const wf=await workflowRun();
 const setup=randomUUID();
 await q(`INSERT INTO work_context_setups(id,space_id,work_context_scope_id,scope_kind,version,user_id,project_id,project_folder_id,agent_id,runtime_ref_json,pinned_refs_json,excluded_refs_json,retrieval_preferences_json,continuity_preferences_json,project_brief_version_id,project_instruction_version_id,project_instruction_enabled,governing_policy_refs_json,setup_fingerprint,base_version,typed_diff_json,reason,policy_decision_record_id,created_by_user_id,created_at)
  SELECT $1,space_id,$2,'workflow_execution',1,user_id,project_id,project_folder_id,agent_id,runtime_ref_json,pinned_refs_json,excluded_refs_json,retrieval_preferences_json,continuity_preferences_json,project_brief_version_id,project_instruction_version_id,project_instruction_enabled,governing_policy_refs_json,'workflow-setup',NULL,typed_diff_json,reason,policy_decision_record_id,created_by_user_id,now() FROM work_context_setups WHERE work_context_scope_id=$3 AND version=1`,[setup,wf.execution,session]);
 const setupRef={type:'work_context_setup',id:setup,version:'1'};
 await q(`UPDATE execution_control_snapshots SET snapshot_json=snapshot_json||jsonb_build_object('work_context_scope_id',$2::text,'work_context_setup_ref',$3::jsonb) WHERE id=$1`,[stored.execution_control_snapshot_id,wf.execution,JSON.stringify(setupRef)]);
 const envelope={...stored,turn_request:{...stored.turn_request,work_context_scope_id:wf.execution},setup_ref:{...stored.setup_ref!,...setupRef}};
 const release=()=>releaseRuntimeContextPreview(db.pool,{spaceId:space,userId:user},envelope,config());
 expect((await release()).withheld,'released while nothing contends').toBe(0);
 const projects=buildModuleServer(config(),[projectsModule,policyModule,systemActionsModule]);
 const holder=await db.pool.connect();
 try{
  await holder.query('BEGIN');
  const pid=Number((await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
  await holder.query('SELECT id FROM automations WHERE id=$1 FOR UPDATE',[wf.automation]);
  let archived=false,released=false;
  const archiving=projects.inject({method:'POST',url:`/api/v1/projects/${project}/archive`,payload:{},headers:{'idempotency-key':randomUUID()}}).finally(()=>{archived=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>archived});
  expect(archived,'archive holds the Project and waits on the automation').toBe(false);
  const releasing=release().finally(()=>{released=true;});
  await waitForLockWaiter(db.pool,{waiters:2,settled:()=>released});
  expect(released,'the release waits').toBe(false);
  await holder.query('COMMIT');
  const [decision,archival]=await Promise.allSettled([releasing,archiving]);
  expect(decision.status,decision.status==='rejected'?String((decision.reason as Error).message):'').toBe('fulfilled');
  const response=(archival as PromiseFulfilledResult<{statusCode:number;body:string}>).value;
  expect(archival.status).toBe('fulfilled');
  expect(response.statusCode,response.body).toBe(200);
  expect((await q('SELECT status FROM workflow_executions WHERE id=$1',[wf.execution])).rows[0].status).toBe('cancelled');
  expect((await q("SELECT status,error_json->>'error_code' AS code FROM runs WHERE id=$1",[run])).rows[0]).toMatchObject({status:'cancelled',code:'project_archived'});
  expect((await q('SELECT status FROM jobs WHERE id=$1',[wf.job])).rows[0].status).toBe('cancelled');
 }finally{await holder.query('ROLLBACK').catch(()=>{});holder.release();await projects.close();}
});

/**
 * A Project the gate reaches after its Run must be one it took before the
 * Run. The Agent's content row moves into another Project (written directly)
 * while the release waits after its Run, at the Setup row: the Agent's
 * content check then reads a Project outside the held set and refuses (409,
 * withheld) instead of locking it late; the next read takes it first and
 * releases.
 */
it('refuses a Project reached after the Run that the gate did not take before it, and releases on the next read',async()=>{
 const job=await producePreview(),stored=await storedPreview(job);
 const moved=randomUUID();
 await q(`INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'Q','active',now(),now())`,[moved,space,user]);
 const holder=await db.pool.connect();
 try{
  await holder.query('BEGIN');
  const pid=Number((await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
  await holder.query('SELECT id FROM work_context_setups WHERE work_context_scope_id=$1 FOR UPDATE',[session]);
  let settled=false;
  const releasing=releaseRuntimeContextPreview(db.pool,{spaceId:space,userId:user},stored,config()).finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  expect(settled,'the release waits after its Run').toBe(false);
  await q('UPDATE agents SET project_id=$2 WHERE id=$1',[agent,moved]);
  await holder.query('COMMIT');
  expect(await releasing).toEqual({result:null,withheld:1});
 }finally{await holder.query('ROLLBACK').catch(()=>{});holder.release();}
 expect((await releaseRuntimeContextPreview(db.pool,{spaceId:space,userId:user},stored,config())).withheld).toBe(0);
});

/**
 * Another Project's Research Evidence Matrix, written for a failed synthesis
 * Operation and cited by this Project's ranked summary (and, `withNote`, the
 * captured Reader Note too, which gives a Delivery its Note group). The lineage
 * walk reads the matrix's own `metadata_json.source_connection_ids` as its
 * connections. The corpus item then moves to a connection only `other` reads,
 * which the matrix names once rewritten in place: by the formal synthesis
 * requeue (`requeue`, research Project → Operation → matrix row) or by the
 * row-level `ensureEvidenceMatrix` fixture alone (`rewrite`, no Project lock).
 */
async function citedMatrixEnvelope(withNote:boolean){
 const fixture=await capturedReaderPreview();
 const {identity,note,candidate}=fixture;
 const research=String((await new PgProjectRepository(db.pool).create(identity,{name:'Synthetic research Project'})).id);
 const connection=await seedSourceConnection(db.pool,{spaceId:space,ownerUserId:user});
 const denied=await seedSourceConnection(db.pool,{spaceId:space,ownerUserId:other});
 const {corpusItemId}=await seedRelevantCorpusItem(db.pool,{space,project:research,owner:user});
 const moveCorpus=(to:string)=>q('UPDATE project_corpus_items SET source_connection_id=$2 WHERE id=$1',[corpusItemId,to]);
 const runtimeProfileId=String((await q('SELECT runtime_profile_id FROM runs WHERE id=$1',[run])).rows[0].runtime_profile_id);
 const {write:rewrite,requeue}=await requeueableEvidenceMatrix(db.pool,{space,owner:user,project:research,catalogRoot:config().catalogRoot,runtimeProfileId});
 await moveCorpus(connection);
 const matrix=await rewrite();
 await moveCorpus(denied);
 const named=async()=>(await q("SELECT metadata_json->'source_connection_ids' AS ids FROM artifacts WHERE id=$1",[matrix])).rows[0].ids;
 const projects=new PgProjectRepository(db.pool);
 await projects.upsertPublicSummary(identity,project,{
  summary_text:'Summary citing the research matrix',
  source_refs:[{source_type:'artifact',source_id:matrix},...(withNote?[{source_type:'note',source_id:note}]:[])],
 });
 const publication=await projects.publishPublicSummary(identity,project,1);
 const adapter=projectRetrievalRegistry.adapterFor('project_public_summary')!;
 const authority=await adapter.loadCanonical(db.pool,space,'project_public_summary',project);
 const readable=await adapter.revalidate(db.pool,space,'project_public_summary',project,user);
 expect(readable?.sourceConnectionIds).toContain(connection);
 const summary=normalizeContextItem({
  sourceRef:{type:'project_public_summary',id:project},acquisition:'retrieval',selection:'ranked',rank:1,semanticRole:'reference_data',
  trust:'derived',sensitivity:'normal',visibility:'private',ownerUserId:user,spaceId:space,egressEligible:true,
  text:[readable!.title,excerptAroundQuery(readable!.text!,candidate.turn_request.retrieval_intent??'')].join('\n'),
  revalidation:{status:'live',checked_at:new Date().toISOString(),source_updated_at:authority!.updatedAt,
   source_connection_ids:authority!.sourceConnectionIds,publication_id:publication.id,source_draft_version:1},
 });
 const envelope=new RuntimeContextPlanner().plan({
  executionControlSnapshotId:candidate.execution_control_snapshot_id,setupRef:candidate.setup_ref,turn:candidate.turn_request,model:'gpt-4o',
  directItems:candidate.items.filter(item=>item.source_ref.type==='message'),retrievalItems:[summary],
 });
 expect(envelope.items.filter(item=>item.acquisition==='retrieval').map(item=>item.source_ref.type)).toEqual(['project_public_summary']);
 expect(await named()).toEqual([connection]);
 return {fixture,identity,research,matrix,connection,denied,rewrite,requeue,named,envelope};
}

/** The one backend `holder` blocks, with its statement. */
async function soleWaiterOn(holder:number){
 const {rows}=await q(`SELECT a.pid,pg_blocking_pids(a.pid) AS blockers,a.query FROM pg_stat_activity a
  WHERE a.datname=current_database() AND $1::int=ANY(pg_blocking_pids(a.pid))`,[holder]);
 expect(rows).toHaveLength(1);
 expect(rows[0].blockers).toEqual([holder]);
 return rows[0] as {pid:number;query:string};
}

const MODES=[['delivery',false],['delivery',true],['preview',false]] as const;
/** A fresh read of a summary whose planned Source connections, carried in its envelope, are no longer its current ones. */
const PLANNED_SOURCE_POLICY_CHANGED='Invocation Delivery retrieval source policy lineage changed after planning';
/** The 409 a stored preview's authorizer (`authorizePreviewRelease`) refused with, beneath its public result. */
async function previewRefusal(identity:{spaceId:string;userId:string},envelope:ReturnType<RuntimeContextPlanner['plan']>,on?:PoolClient){
 const authorize=PgInvocationDeliveryAuthorizer.prototype.authorizePreviewRelease;
 let reason:string|undefined;
 const spy=vi.spyOn(PgInvocationDeliveryAuthorizer.prototype,'authorizePreviewRelease').mockImplementation(function(this:PgInvocationDeliveryAuthorizer,...args){
  return authorize.apply(this,args).catch((error:{statusCode?:number;message?:string})=>{if(error.statusCode===409)reason=error.message;throw error;});
 } as typeof authorize);
 try{
  const released=await releaseRuntimeContextPreview(on??db.pool,identity,envelope,config());
  if(!released.withheld)return 'delivered';
  // The public result never names the reason.
  expect(released).toEqual({result:null,withheld:1});
  return reason??'withheld';
 }finally{spy.mockRestore();}
}
/** The Delivery gate or stored preview release over `envelope`, in its own
 * transaction or in `on`'s open one: `'delivered'`, or the 409 it was refused
 * with (a preview's from its authorizer, its public result withheld). */
const readerOf=(mode:'delivery'|'preview',identity:{spaceId:string;userId:string},envelope:ReturnType<RuntimeContextPlanner['plan']>)=>mode==='delivery'
 ?(on?:PoolClient)=>deliverReaderContext(envelope,on).then(()=>'delivered',(error:{statusCode?:number;message?:string})=>{if(error.statusCode===409)return error.message;throw error;})
 :(on?:PoolClient)=>previewRefusal(identity,envelope,on);

/**
 * Holds `read` open in its own transaction while `write` starts on another
 * connection, and returns the write's waiting statement, proven to wait on
 * the reader alone, before the reader commits.
 */
async function writeBehindReader(read:(on:PoolClient)=>Promise<unknown>,write:()=>Promise<string>){
 const reader=await db.pool.connect();
 let writing:Promise<string>|undefined,waited='';
 try{
  await reader.query('BEGIN');
  const pid=(await reader.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  expect(await read(reader)).toBe('delivered');
  let settled=false;
  writing=write().finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  expect(settled,'the writer waits for the reader').toBe(false);
  waited=(await soleWaiterOn(pid)).query;
  await reader.query('COMMIT');
 }finally{await reader.query('ROLLBACK').catch(()=>{});reader.release();await writing?.catch(()=>{});}
 return {waited,written:await writing!};
}

it.each(MODES)(
 "%s (Note group: %s) holds the formal in-place synthesis requeue at the research Project until it commits, then refuses the rewritten summary",
 async(mode,withNote)=>{
 const {identity,research,matrix,connection,denied,requeue,named,envelope}=await citedMatrixEnvelope(withNote);
 const read=readerOf(mode,identity,envelope);
 expect(await read()).toBe('delivered');
 // The reader holds the research Project's share from its Project phase: the
 // requeue's first lock, before its Operation row and the matrix row, waits.
 const runs=async()=>Number((await q("SELECT count(*) FROM runs WHERE project_id=$1 AND capability_id='research.brief_synthesize'",[research])).rows[0].count);
 const {waited,written}=await writeBehindReader(read,async()=>{const rewritten=await requeue();expect(await runs()).toBe(1);return rewritten;});
 expect(waited).toMatch(REQUEUE_PROJECT_LOCK);
 expect(written).toBe(matrix);
 expect(await named()).toEqual([denied]);
 expect(connection).not.toBe(denied);
 // Stable: the rewritten matrix names a connection this person cannot read.
 expect(await read()).toBe(PLANNED_SOURCE_POLICY_CHANGED);
});

it.each(MODES)(
 "%s (Note group: %s) holds a row-level matrix rewrite without the Project lock on its own `artifacts` row share, then refuses the rewritten summary",
 async(mode,withNote)=>{
 // Row-level fixture: `ensureEvidenceMatrix` alone, which no formal caller
 // runs before its Project `FOR UPDATE` (the case above). It proves the
 // reader's `artifacts` row share, not the formal writer's order.
 const {identity,matrix,connection,denied,rewrite,named,envelope}=await citedMatrixEnvelope(withNote);
 const read=readerOf(mode,identity,envelope);
 expect(await read()).toBe('delivered');
 const {waited,written}=await writeBehindReader(read,async()=>{const rewritten=await rewrite();expect(await named()).toEqual([denied]);return rewritten;});
 expect(waited).toMatch(MATRIX_REWRITE);
 expect(written).toBe(matrix);
 expect(await named()).toEqual([denied]);
 expect(connection).not.toBe(denied);
 expect(await read()).toBe(PLANNED_SOURCE_POLICY_CHANGED);
});

it.each(MODES)(
 "%s (Note group: %s) waits in its Project phase behind a formal synthesis requeue holding the research Project, then rediscovers the rewrite it committed",
 async(mode,withNote)=>{
 const {identity,matrix,denied,requeue,named,envelope}=await citedMatrixEnvelope(withNote);
 const read=readerOf(mode,identity,envelope);
 expect(await read()).toBe('delivered');
 // The formal requeue holds the research Project `FOR UPDATE`, the Operation
 // row and the rewritten matrix row, uncommitted, before the reader starts.
 const writer=await db.pool.connect();
 let reading:Promise<unknown>|undefined;
 try{
  await writer.query('BEGIN');
  const pid=(await writer.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  expect(await requeue(writer)).toBe(matrix);
  let settled=false;
  reading=read().finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  expect(settled,'the reader waits in its Project phase').toBe(false);
  // It waits on its Project phase's audience share (`lockProjectAudience`),
  // which its plan takes before the Run, so the Run is not yet locked either.
  expect((await soleWaiterOn(pid)).query).toMatch(PROJECT_AUDIENCE_SHARE);
  await writer.query('SELECT id FROM runs WHERE id=$1 FOR UPDATE NOWAIT',[run]);
  await writer.query('COMMIT');
 }finally{await writer.query('ROLLBACK').catch(()=>{});writer.release();await reading?.catch(()=>{});}
 expect(await named()).toEqual([denied]);
 // Its planned lineage named the earlier connection: drift found under the
 // held locks, by the summary comparison rather than a later policy check.
 expect(await reading).toBe('Invocation Delivery Project summary changed after planning');
});

it.each(MODES.flatMap(([mode,withNote])=>(['NULL','the held Room Project'] as const).map(owner=>[mode,withNote,owner] as const)))(
 "%s (Note group: %s) compares the cited matrix's owner, held, with its pre-Run snapshot: moved to %s while it waited for the Run",
 async(mode,withNote,owner)=>{
 // Synthetic row update. No product writer changes `artifacts.project_id`:
 // the matrix writers update content and metadata in place under their
 // `project_id` filter, and the FK's `ON DELETE SET NULL` needs a hard Project
 // delete no server path issues. This proves only the locked comparison.
 const {identity,research,matrix,envelope}=await citedMatrixEnvelope(withNote);
 const read=readerOf(mode,identity,envelope);
 expect(await read()).toBe('delivered');
 const moved=owner==='NULL'?null:project;
 const writer=await db.pool.connect();
 let reading:Promise<unknown>|undefined;
 try{
  await writer.query('BEGIN');
  const pid=(await writer.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await writer.query('SELECT id FROM runs WHERE id=$1 FOR UPDATE',[run]);
  let settled=false;
  reading=read().finally(()=>{settled=true;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});
  expect(settled,'the reader waits for the Run').toBe(false);
  // Its ownership snapshot is taken and its Projects (the matrix owner's and
  // the one it moves to) are held: it waits only at the Run.
  expect((await soleWaiterOn(pid)).query).toMatch(/\bFOR SHARE OF run\s*$/);
  for(const held of [research,project]){
   await writer.query('SAVEPOINT probe');
   await expect(writer.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE NOWAIT',[held])).rejects.toMatchObject({code:'55P03'});
   await writer.query('ROLLBACK TO SAVEPOINT probe');
  }
  // The edges stay: the lineage still names the same matrix and connections.
  await writer.query('UPDATE artifacts SET project_id=$2 WHERE id=$1',[matrix,moved]);
  await writer.query('COMMIT');
 }finally{await writer.query('ROLLBACK').catch(()=>{});writer.release();await reading?.catch(()=>{});}
 expect((await q('SELECT project_id FROM artifacts WHERE id=$1',[matrix])).rows[0].project_id).toBe(moved);
 expect(await reading).toBe('Cited Artifact ownership changed; read again');
});

it("keeps a cited Evidence Matrix's owning Project out of an isolated Room's content Projects",async()=>{
 // The Note group runs the isolated content check over the cited Note.
 const {fixture,identity,research,envelope}=await citedMatrixEnvelope(true);
 // The Agent's retained Project is the research Project itself: only the Room Project's content may be released.
 const isolated=await isolatedNotePreview(fixture);
 await q('UPDATE agents SET access_project_id=$2 WHERE id=$1',[agent,research]);
 const scoped=new RuntimeContextPlanner().plan({
  executionControlSnapshotId:isolated.execution_control_snapshot_id,setupRef:isolated.setup_ref,turn:isolated.turn_request,model:'gpt-4o',
  directItems:isolated.items.filter(item=>item.source_ref.type==='message'),
  retrievalItems:envelope.items.filter(item=>item.acquisition==='retrieval'),
 });
 expect(scoped.items.filter(item=>item.acquisition==='retrieval').map(item=>item.source_ref.type)).toEqual(['project_public_summary']);
 await expect(deliverReaderContext(scoped)).resolves.toBeDefined();
 expect((await releaseRuntimeContextPreview(db.pool,identity,scoped,config())).withheld).toBe(0);
});
