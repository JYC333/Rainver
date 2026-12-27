import {randomUUID} from 'node:crypto';
import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedSpaceMember,seedSpaceOwnerProject} from './support/domainSeeds.js';
import {seedArxivSourceChain} from './support/researchSeeds.js';
import {buildModuleServer} from './support/moduleServer.js';
import { sourcesModule } from "../src/modules/sources/routeModule.js";
import {systemActionsModule} from '../src/modules/systemActions/index.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {PgProposalRepository,proposalTitleReleased} from '../src/modules/proposals/repository.js';
import {insertProposalRow} from '../src/modules/proposals/reviewPackets.js';
import {PgFrontendSupportService} from '../src/modules/frontendSupport/service.js';
import {ProjectPublicSummaryGenerator} from '../src/modules/projects/publicSummaryGenerator.js';
import {lockPublicSummaryProjects} from '../src/modules/projects/publicSummarySourceClosure.js';
import {projectsModule} from '../src/modules/projects/index.js';
import {PgProjectRepository} from '../src/modules/projects/repository.js';
import {projectRetrievalAdapter} from '../src/modules/projects/retrievalAdapter.js';
import {objectSourceLineage,sourcedObjectKey} from '../src/modules/retrieval/objectSourceConnections.js';
import {PgRunRepository} from '../src/modules/runs/repository.js';
import {withQueryableTransaction} from '../src/modules/routeUtils/common.js';
import {loadConfig} from '../src/config.js';
import {claimJobForHandler} from './support/jobClaim.js';
import {enqueueDueSourcePostProcessingRules} from '../src/modules/sources/postProcessing/scheduler.js';
import {PgSourcePostProcessingRepository,sourceProcessingRuleFingerprint,sourceRuleExecutionFingerprint} from '../src/modules/sources/postProcessing/repository.js';

const db=useTestDatabase(import.meta.filename,{max:6});
let space:string,owner:string,project:string,channel:string,connection:string,rule:string,item:string,decision:string,app:ReturnType<typeof buildModuleServer>;
const act=(action:string,key=randomUUID(),id=decision)=>app.inject({method:'POST',url:`/api/v1/sources/post-processing/decisions/${id}/actions`,payload:{action},headers:{'idempotency-key':key}});
const runOnce=(payload:object,key=randomUUID())=>app.inject({method:'POST',url:'/api/v1/sources/post-processing/run-once',payload,headers:{'idempotency-key':key}});
const rows=async(sql:string,params:unknown[]=[])=>(await db.pool.query(sql,params)).rows;

beforeEach(async()=>{
  await resetTables(db.pool,['spaces','users','source_providers','source_connectors'],{cascade:true});
  space=randomUUID();owner=randomUUID();project=randomUUID();connection=randomUUID();channel=randomUUID();item=randomUUID();decision=randomUUID();
  const {now}=await seedSpaceOwnerProject(db.pool,{space,owner,project});
  await seedArxivSourceChain(db.pool,{connector:randomUUID(),connection,channel,space,owner,now});
  app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[sourcesModule,systemActionsModule]);
  __setAuthIdentityForTests({spaceId:space,userId:owner});
  const made=await app.inject({method:'POST',url:`/api/v1/sources/channels/${channel}/post-processing/rules`,payload:{name:'Rule'},headers:{'idempotency-key':randomUUID()}});
  expect(made.statusCode,made.body).toBe(201);rule=made.json().data.id;
  await db.pool.query(`INSERT INTO source_items(id,space_id,owner_user_id,visibility,connection_id,item_type,title,excerpt,first_seen_at,last_seen_at,content_state,retention_policy,created_at,updated_at)
    VALUES($1,$2,$3,'space_shared',$4,'external_url','Candidate','Excerpt',now(),now(),'excerpt_saved','summary_only',now(),now())`,[item,space,owner,connection]);
  await db.pool.query(`INSERT INTO source_channel_item_links(id,space_id,source_channel_id,source_item_id,status,matched_at,created_at,updated_at) VALUES($1,$2,$3,$4,'active',now(),now(),now())`,[randomUUID(),space,channel,item]);
  const run=randomUUID(),agent=(await rows('SELECT agent_id FROM source_post_processing_rules WHERE id=$1',[rule]))[0].agent_id;
  await db.pool.query(`INSERT INTO source_post_processing_runs(id,space_id,source_channel_id,agent_id,rule_id,trigger_type,status,created_at) VALUES($1,$2,$3,$4,$5,'manual','succeeded',now())`,[run,space,channel,agent,rule]);
  await db.pool.query(`INSERT INTO source_post_processing_item_decisions(id,space_id,source_channel_id,run_id,rule_id,source_item_id,relevance,reason,review_status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,'relevant','Matches the goal','pending',now(),now())`,[decision,space,channel,run,rule,item]);
});
afterEach(async()=>{__setAuthIdentityForTests(null);await app?.close();});

it("checks current and target Project readership before updating a rule or replaying the receipt", async () => {
  const other = randomUUID();
  await seedSpaceMember(db.pool, { space, user: other, role: "member" });
  await db.pool.query("UPDATE spaces SET type = 'team' WHERE id = $1", [space]);
  await db.pool.query("UPDATE projects SET owner_user_id = $2 WHERE id = $1", [project, other]);
  const endpoint = `/api/v1/sources/channels/${channel}/post-processing/rules`;
  const patch = (payload: object, key = randomUUID()) => app.inject({
    method: "PATCH", url: `${endpoint}/${rule}`, payload, headers: { "idempotency-key": key },
  });
  expect((await patch({ project_id: project })).statusCode).toBe(404);

  await db.pool.query(
    `UPDATE source_post_processing_rules
        SET project_id = $2, input_config_json = '{"summary_goal":"Project criteria"}'::jsonb,
            cursor_json = '{"id":"previous-item","created_at":"2026-07-01T00:00:00.000Z"}'::jsonb
      WHERE id = $1`,
    [rule, project],
  );
  expect((await app.inject({ url: endpoint })).json()).toEqual([]);
  expect((await patch({ name: "Refused" })).statusCode).toBe(404);
  expect((await rows("SELECT name FROM source_post_processing_rules WHERE id = $1", [rule]))[0].name).toBe("Rule");

  await db.pool.query(
    `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'member', 'active', now(), now())`,
    [randomUUID(), space, project, owner],
  );
  const key = randomUUID();
  const updated = await patch({ name: "Allowed" }, key);
  expect(updated.statusCode, updated.body).toBe(200);
  expect(updated.json().data).toMatchObject({ input_config_json: { summary_goal: "Project criteria" }, cursor_json: { id: "previous-item" } });
  expect((await patch({ name: "Allowed" }, key)).json()).toEqual(updated.json());
  await db.pool.query("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2", [project, owner]);
  expect((await app.inject({ url: endpoint })).json()).toEqual([]);
  const replay = await patch({ name: "Allowed" }, key);
  expect(replay.statusCode).toBe(404);
  expect(replay.json()).not.toHaveProperty("data");
});

it("settles a queued schedule without creating a run after the rule becomes manual", async () => {
  const endpoint = `/api/v1/sources/channels/${channel}/post-processing/rules/${rule}`;
  const patch = (payload: object) => app.inject({
    method: "PATCH", url: endpoint, payload, headers: { "idempotency-key": randomUUID() },
  });
  const scheduled = await patch({ trigger_type: "schedule", trigger_config_json: { cron: "0 9 * * *", timezone: "UTC" } });
  expect(scheduled.statusCode, scheduled.body).toBe(200);
  await db.pool.query("UPDATE scheduler_tasks SET next_run_at = now() - interval '1 minute' WHERE task_key = $1", [rule]);
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  expect(await enqueueDueSourcePostProcessingRules(config)).toBe(1);
  const [queued] = await rows("SELECT id FROM jobs WHERE job_type = 'source_post_processing_event' AND payload_json->>'rule_id' = $1", [rule]);
  expect((await patch({ trigger_type: "manual" })).statusCode).toBe(200);
  const { JobHandlerRegistry } = await import("../src/modules/jobs/handlerRegistry.js");
  const { registerSourcePostProcessingHandler } = await import("../src/modules/sources/postProcessing/job.js");
  const registry = new JobHandlerRegistry();
  registerSourcePostProcessingHandler(registry, config);
  const before = await rows("SELECT id FROM source_post_processing_runs WHERE rule_id = $1", [rule]);
  expect(await registry.dispatch(await claimJobForHandler(db.pool, queued.id))).toMatchObject({
    status: "skipped", source_post_processing_run_id: null,
  });
  expect(await rows("SELECT id FROM source_post_processing_runs WHERE rule_id = $1", [rule])).toEqual(before);
});

it("binds a legacy research recovery job to its operation's Project before selecting inputs", async () => {
  const operation = randomUUID();
  await db.pool.query(
    `INSERT INTO project_operations (id, space_id, project_id, kind, title, status, created_by_user_id, progress_json, version, created_at, updated_at)
     VALUES ($1, $2, $3, 'research', 'Recovery', 'active', $4, '{}'::jsonb, 1, now(), now())`,
    [operation, space, project, owner],
  );
  const { PgJobQueueRepository } = await import("../src/modules/jobs/repository.js");
  const { JobHandlerRegistry } = await import("../src/modules/jobs/handlerRegistry.js");
  const { registerSourcePostProcessingHandler } = await import("../src/modules/sources/postProcessing/job.js");
  const registry = new JobHandlerRegistry();
  registerSourcePostProcessingHandler(registry, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
  const recover = async () => {
    const job = await new PgJobQueueRepository(db.pool).enqueue({
      space_id: space, user_id: owner, job_type: "source_post_processing_event",
      payload: { phase: "research_recovery", recovery_for_operation_id: operation, rule_id: rule, source_channel_id: channel, source_item_ids: [item] },
    });
    return registry.dispatch(await claimJobForHandler(db.pool, job.id));
  };
  const collect = vi.spyOn(PgSourcePostProcessingRepository.prototype, "collectInputBatch")
    .mockResolvedValue({ items: [], evidence: [], cursorBefore: null, cursorAfter: null });
  try {
    await expect(recover()).resolves.toMatchObject({ status: "skipped", source_post_processing_run_id: null });
    expect(collect).not.toHaveBeenCalled();
    await db.pool.query("UPDATE source_post_processing_rules SET project_id = $2 WHERE id = $1", [rule, project]);
    await expect(recover()).resolves.toMatchObject({ status: "skipped", source_post_processing_run_id: null });
    expect(collect).toHaveBeenCalledOnce();
  } finally {
    collect.mockRestore();
  }
});

it("rejects manual deep analysis when the rule changes between dispatch admission and execution", async () => {
  const repo = new PgSourcePostProcessingRepository(db.pool);
  await db.pool.query("UPDATE source_post_processing_rules SET input_config_json=$2 WHERE id=$1", [
    rule, JSON.stringify({deep_analysis:{enabled:true}}),
  ]);
  const stored = (await repo.getRule(space, rule))!;
  const fingerprint = sourceProcessingRuleFingerprint(stored);
  const { SourcePostProcessingService } = await import("../src/modules/sources/postProcessing/service.js");
  const service = new SourcePostProcessingService(db.pool, loadConfig({SERVER_DATABASE_URL:db.connectionUri}));
  const getRule = vi.spyOn(PgSourcePostProcessingRepository.prototype, "getRule").mockImplementationOnce(async () => {
    await db.pool.query("UPDATE source_post_processing_rules SET input_config_json=input_config_json||'{\"summary_goal\":\"New configuration\"}'::jsonb WHERE id=$1",[rule]);
    return stored;
  });
  const collect = vi.spyOn(PgSourcePostProcessingRepository.prototype, "collectInputBatch").mockResolvedValue({
    items:[],evidence:[],cursorBefore:null,cursorAfter:null,
  });
  try {
    await expect(service.executeDecisionDispatch({spaceId:space,userId:owner}, decision, "deep_analysis", fingerprint, randomUUID()))
      .resolves.toMatchObject({status:"skipped",source_post_processing_run_id:null});
    expect(getRule).toHaveBeenCalledTimes(2);
    expect(collect).not.toHaveBeenCalled();
    expect(await rows("SELECT review_status FROM source_post_processing_item_decisions WHERE id=$1",[decision]))
      .toEqual([{review_status:"pending"}]);
  } finally {
    getRule.mockRestore();
    collect.mockRestore();
  }
});

it.each(["pinned rename","pinned configuration","legacy before read","legacy between reads"] as const)(
"handles stale and reused manual deep-analysis jobs (%s)",async scenario=>{
  const legacy=scenario.startsWith("legacy");
  const rename="UPDATE source_post_processing_rules SET name='Auto Research: Renamed' WHERE id=$1";
  await db.pool.query("UPDATE source_post_processing_rules SET project_id=$2,input_config_json=$3 WHERE id=$1",[
    rule,project,JSON.stringify({deep_analysis:{enabled:true}}),
  ]);
  const repo=new PgSourcePostProcessingRepository(db.pool);
  const before=(await repo.getRule(space,rule))!;
  const queued=await act("deep_analysis");
  expect(queued.statusCode,queued.body).toBe(200);
  const receipt=queued.json().data;
  expect(receipt).toMatchObject({id:decision,review_status:"rerun"});
  const [jobId]=receipt.job_ids;
  expect((await act("deep_analysis")).json().data.job_ids).toEqual([jobId]);
  const [job]=await rows("SELECT payload_json FROM jobs WHERE id=$1",[jobId]);
  expect(job.payload_json).toMatchObject({
    expected_config_sha256:sourceProcessingRuleFingerprint(before),
    expected_rule_fingerprint:sourceRuleExecutionFingerprint(before),
  });
  if(legacy)await db.pool.query("UPDATE jobs SET payload_json=payload_json-'expected_rule_fingerprint' WHERE id=$1",[jobId]);
  if(scenario==="pinned configuration"){
    await db.pool.query("UPDATE source_post_processing_rules SET input_config_json=input_config_json||$2::jsonb WHERE id=$1",[rule,JSON.stringify({summary_goal:"Changed"})]);
  } else if(scenario!=="legacy between reads"){
    await db.pool.query(rename,[rule]);
    const changed=(await repo.getRule(space,rule))!;
    expect(sourceProcessingRuleFingerprint(changed)).toBe(sourceProcessingRuleFingerprint(before));
    expect(sourceRuleExecutionFingerprint(changed)).not.toBe(sourceRuleExecutionFingerprint(before));
  }
  if(!legacy){
    const resubmitted=await act("deep_analysis");
    expect(resubmitted.statusCode,resubmitted.body).toBe(409);
    expect(resubmitted.json().error.metadata).toMatchObject({code:"source_processing_pending_rule_changed"});
    expect(await rows("SELECT id FROM jobs WHERE payload_json->>'phase'='manual_decision'")).toEqual([{id:jobId}]);
  }
  const getRule=scenario==="legacy between reads"
    ? vi.spyOn(PgSourcePostProcessingRepository.prototype,"getRule").mockImplementationOnce(async () => {
        await db.pool.query(rename,[rule]);
        return before;
      })
    : undefined;
  const {JobHandlerRegistry}=await import("../src/modules/jobs/handlerRegistry.js");
  const {registerSourcePostProcessingHandler}=await import("../src/modules/sources/postProcessing/job.js");
  const registry=new JobHandlerRegistry();
  registerSourcePostProcessingHandler(registry,loadConfig({SERVER_DATABASE_URL:db.connectionUri}));
  const collect=vi.spyOn(PgSourcePostProcessingRepository.prototype,"collectInputBatch").mockResolvedValue({
    items:[],evidence:[],cursorBefore:null,cursorAfter:null,
  });
  try {
    const result=await registry.dispatch(await claimJobForHandler(db.pool,jobId));
    expect(result).toMatchObject({status:"skipped",source_post_processing_run_id:null,decision_id:decision});
    expect(collect).toHaveBeenCalledTimes(scenario==="legacy before read"?1:0);
    expect(await rows("SELECT result_json FROM jobs WHERE id=$1",[jobId])).toEqual([{result_json:result}]);
    expect(await rows("SELECT review_status FROM source_post_processing_item_decisions WHERE id=$1",[decision])).toEqual([{review_status:"rerun"}]);
    expect(await rows("SELECT id FROM source_post_processing_runs")).toHaveLength(1);
  } finally {
    getRule?.mockRestore();
    collect.mockRestore();
  }
});

it('reviews and creates evidence in the core transaction, routes each action to its own policy, and replays',async()=>{
  const key=randomUUID(),selected=await act('select',key);
  expect(selected.statusCode,selected.body).toBe(200);
  expect(selected.json().data).toEqual({id:decision,space_id:space,review_status:'accepted'});
  expect((await act('select',key)).json()).toEqual(selected.json());
  const evidence=await act('extract_evidence');expect(evidence.statusCode,evidence.body).toBe(200);
  expect(await rows("SELECT title FROM extracted_evidence WHERE source_item_id=$1",[item])).toEqual([{title:'Candidate'}]);
  // One audited decision per invocation (the replay included), under the policy each action always had.
  expect(await rows("SELECT action FROM policy_decision_records WHERE space_id=$1 AND action IN ('source.item_update','source.item_create') ORDER BY created_at",[space])).toEqual([{action:'source.item_update'},{action:'source.item_update'},{action:'source.item_create'}]);
  expect((await act('nonsense')).statusCode).toBe(422);
  expect((await app.inject({method:'POST',url:`/api/v1/sources/post-processing/decisions/${decision}/actions`,payload:{action:'select',decision_id:decision},headers:{'idempotency-key':randomUUID()}})).statusCode).toBe(422);
  // A decision the caller cannot reach is hidden and unchanged.
  expect((await act('dismiss',randomUUID(),randomUUID())).statusCode).toBe(404);
});

it("withholds copied Source decision content everywhere after Source Item access changes",async()=>{
  const reader=randomUUID();
  await seedSpaceMember(db.pool,{space,user:reader,role:"member"});
  await db.pool.query("UPDATE source_connections SET visibility='space_shared' WHERE id=$1",[connection]);
  await db.pool.query(`INSERT INTO source_channel_user_subscriptions
    (id,space_id,source_channel_id,user_id,status,library_enabled,digest_enabled,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'subscribed',true,true,now(),now())`,[randomUUID(),space,channel,reader]);
  const created=await act("create_proposal");
  expect(created.statusCode,created.body).toBe(200);
  const id=created.json().data.proposal_id;
  // Existing legacy generated rows could be shared independently of their Source.
  await db.pool.query("UPDATE proposals SET visibility='space_shared' WHERE id=$1",[id]);
  const manual=await insertProposalRow(db.pool,{
    spaceId:space,proposalType:"knowledge_create",title:"Manual proposal",rationale:"Manually written",
    createdByUserId:owner,visibility:"space_shared",
    payload:{proposed_content:"Manual content",source_refs:[{type:"source_item",id:item}]},
  });
  const proposals=new PgProposalRepository(db.pool);
  const frontend=new PgFrontendSupportService(db.pool);
  const identity={spaceId:space,userId:reader};
  const copiedTitle="Review source candidate: Candidate";
  const readTitles=async()=>{
    const home=await frontend.homeSummary(identity,{pending_preview_limit:"10"});
    const pending=await frontend.mePending(reader,{});
    return [home.pending_proposals.items.find(row=>row.id===id)?.title,pending.find(row=>row.id===id)?.title];
  };

  expect(await proposals.getVisible(space,reader,id)).toMatchObject({proposed_title:copiedTitle,proposed_content:expect.stringContaining("Excerpt")});
  expect(await readTitles()).toEqual([copiedTitle,copiedTitle]);
  await db.pool.query("UPDATE source_items SET access_level='summary' WHERE id=$1",[item]);
  const withheld={id,proposed_title:"Knowledge create",proposed_content:"",title_parts:null,provenance_entries:null};
  expect(await proposals.getVisible(space,reader,id)).toMatchObject(withheld);
  expect((await proposals.listVisible(space,reader,{status:"pending",limit:10,offset:0})).items)
    .toEqual(expect.arrayContaining([expect.objectContaining(withheld)]));
  expect(await proposalTitleReleased(db.pool,identity,id)).toBe(false);
  expect(await readTitles()).toEqual(["Knowledge create","Knowledge create"]);
  expect(await proposals.getVisible(space,owner,id)).toMatchObject({proposed_title:copiedTitle});
  expect(await proposals.getVisible(space,reader,manual.id)).toMatchObject({proposed_title:"Manual proposal",proposed_content:"Manual content"});

  // The surviving decision identifier still marks this as a generated copy.
  await db.pool.query("UPDATE proposals SET payload_json=payload_json#-'{metadata,generated_by}' WHERE id=$1",[id]);
  expect(await proposals.getVisible(space,reader,id)).toMatchObject(withheld);
  expect(await readTitles()).toEqual(["Knowledge create","Knowledge create"]);

  await db.pool.query("UPDATE source_items SET access_level='full' WHERE id=$1",[item]);
  await db.pool.query("UPDATE source_connections SET status='archived' WHERE id=$1",[connection]);
  expect(await proposals.getVisible(space,reader,id)).toMatchObject(withheld);
  expect(await proposals.getVisible(space,owner,id)).toMatchObject(withheld);

  await db.pool.query("UPDATE source_connections SET status='active' WHERE id=$1",[connection]);
  await db.pool.query("UPDATE proposals SET payload_json=payload_json-'source_refs' WHERE id=$1",[id]);
  expect(await proposals.getVisible(space,owner,id)).toMatchObject(withheld);
});

it("omits copied Source titles from public-summary prompts and refuses older frozen drafts containing them",async()=>{
  const created=await act("create_proposal");
  expect(created.statusCode,created.body).toBe(200);
  const copied=created.json().data.proposal_id;
  await db.pool.query("UPDATE proposals SET project_id=$2,payload_json=payload_json#-'{metadata,generated_by}' WHERE id=$1",[copied,project]);
  const manual=await insertProposalRow(db.pool,{
    spaceId:space,projectId:project,proposalType:"knowledge_create",title:"Manual draft context",rationale:null,
    createdByUserId:owner,visibility:"space_shared",
    payload:{proposed_content:"Manual content",source_refs:[{type:"source_item",id:item}]},
  });
  const identity={spaceId:space,userId:owner};
  const copiedRef={source_type:"proposal",source_id:copied};
  const manualRef={source_type:"proposal",source_id:manual.id};
  expect(await new PgProposalRepository(db.pool).getVisible(space,owner,copied)).toMatchObject({proposed_title:"Review source candidate: Candidate"});
  const draft=await new ProjectPublicSummaryGenerator(db.pool).prepareDraft(identity,project,{providerId:"fixture"});
  expect(draft.prompt.user).toContain("Manual draft context");
  expect(draft.prompt.user).not.toContain("Review source candidate: Candidate");
  expect(draft.allowedSourceRefs).not.toEqual(expect.arrayContaining([expect.objectContaining(copiedRef)]));
  const revalidate=(refs: typeof draft.allowedSourceRefs)=>withQueryableTransaction(db.pool,async tx=>{
    const admitted=await lockPublicSummaryProjects(tx,space,project,refs);
    await new ProjectPublicSummaryGenerator(tx).assertFrozenSourcesReadable(identity,project,refs,undefined,admitted);
  });
  await expect(revalidate([manualRef])).resolves.toBeUndefined();
  await db.pool.query("UPDATE source_connections SET status='archived' WHERE id=$1",[connection]);
  await expect(revalidate([manualRef,copiedRef])).rejects.toMatchObject({statusCode:403});
});

it.each(["directly","through nested Briefs"] as const)("withholds legacy published summaries citing copied Source reviews %s",async(path)=>{
  const created=await act("create_proposal");
  expect(created.statusCode,created.body).toBe(200);
  const copied=created.json().data.proposal_id;
  await db.pool.query("UPDATE proposals SET payload_json=payload_json#-'{metadata,generated_by}' WHERE id=$1",[copied]);
  const manual=await insertProposalRow(db.pool,{
    spaceId:space,projectId:project,proposalType:"knowledge_create",title:"Manual proposal",rationale:null,
    createdByUserId:owner,visibility:"space_shared",
    payload:{source_refs:[{type:"source_item",id:item}]},
  });
  const publication=randomUUID();
  const proposalRef={resource_type:"proposal",id:copied};
  let citation=proposalRef;
  if(path==="through nested Briefs"){
    const outer=randomUUID(),inner=randomUUID();
    const brief={resource_type:"project_brief_version",id:outer};
    await db.pool.query(
      `INSERT INTO project_brief_versions(id,space_id,project_id,version,goal,project_status,source_refs_json,status,created_at)
        VALUES($1,$2,$3,'outer-fixture','Outer Brief','active',$5::jsonb,'published',now()),
              ($4,$2,$3,'inner-fixture','Inner Brief','active',$6::jsonb,'published',now())`,
      [outer,space,project,inner,JSON.stringify([{source_type:"\t",type:"project_brief_version",id:inner}]),
        JSON.stringify([{type:"proposal",source_id:"\u00a0\ufeff",id:copied},{type:"project_brief_version",id:outer}])],
    );
    expect((await objectSourceLineage(db.pool,space,[brief])).get(sourcedObjectKey(brief)))
      .toMatchObject({connections:[],notes:[]});
    citation=brief;
  }
  const copiedRef={source_type:citation.resource_type,source_id:citation.id};
  const leaked="Historical summary citing a copied review";
  // Model a snapshot published before the current publish gate.
  await db.pool.query(
    `INSERT INTO project_public_summary_publications
      (id,space_id,project_id,summary_text,source_refs_json,redaction_version,source_draft_version,published_by_user_id,published_at)
      VALUES($1,$2,$3,$4,$5::jsonb,'project_public_summary.v1',1,$6,now())`,
    [publication,space,project,leaked,JSON.stringify([copiedRef]),owner],
  );
  const binding={project_id:project,publication_id:publication,source_draft_version:1,source_connection_ids:[]};
  const artifactRefs=[];
  for(const stored of [binding,{...binding,cited_refs:[citation]}]){
    const artifact=randomUUID();
    await db.pool.query(
      `INSERT INTO artifacts(id,space_id,owner_user_id,artifact_type,title,visibility,metadata_json,export_formats_json,created_at,updated_at)
        VALUES($1,$2,$3,'evidence_matrix','Historical output','private',$4::jsonb,'[]'::jsonb,now(),now())`,
      [artifact,space,owner,JSON.stringify({
        retrieval_context_refs:[`project:project_public_summary:${project}`],project_summary_bindings:[stored],
      })],
    );
    artifactRefs.push({resource_type:"artifact",id:artifact});
  }
  const repo=new PgProjectRepository(db.pool);
  const identity={spaceId:space,userId:owner};
  const summaryRef={resource_type:"project_public_summary",id:project};
  const withheld={summary_text:"",topics:[],highlights:[],source_refs:[],content_withheld:true};
  expect(await repo.getPublicSummary(identity,project)).toMatchObject(withheld);
  expect(await repo.listPublicSummaries(identity,{limit:10,offset:0})).toMatchObject({items:[withheld]});
  expect(await projectRetrievalAdapter.loadCanonical(db.pool,space,"project_public_summary",project)).toBeNull();
  expect(await projectRetrievalAdapter.revalidate(db.pool,space,"project_public_summary",project,owner)).toBeNull();
  const lineage=await objectSourceLineage(db.pool,space,[summaryRef,proposalRef,...artifactRefs]);
  for(const ref of [summaryRef,...artifactRefs])expect(lineage.get(sourcedObjectKey(ref))).toBeNull();
  expect(lineage.get(sourcedObjectKey(proposalRef))).toMatchObject({connections:[],notes:[]});

  const cleanText="Overview citing a handwritten proposal";
  await repo.upsertPublicSummary(identity,project,{
    summary_text:cleanText,source_refs:[{source_type:"proposal",source_id:manual.id}],
  });
  await repo.upsertPublicSummary(identity,project,{summary_text:cleanText});
  await repo.publishPublicSummary(identity,project,2);
  expect(await repo.getPublicSummary(identity,project)).toMatchObject({summary_text:cleanText});
  expect(await projectRetrievalAdapter.revalidate(db.pool,space,"project_public_summary",project,owner)).not.toBeNull();
  const retained=await objectSourceLineage(db.pool,space,artifactRefs);
  for(const ref of artifactRefs)expect(retained.get(sourcedObjectKey(ref))).toBeNull();

  const changed=await repo.upsertPublicSummary(identity,project,{summary_text:leaked,source_refs:[copiedRef]});
  await expect(repo.upsertPublicSummary(identity,project,{summary_text:leaked,source_refs:[]}))
    .rejects.toMatchObject({statusCode:409,responseBody:{code:"project_public_summary_source_review_provenance_required"}});
  await expect(repo.publishPublicSummary(identity,project,Number(changed.draft_version)))
    .rejects.toMatchObject({statusCode:409,responseBody:{code:"project_public_summary_source_review_withheld"}});
  expect(await repo.getPublicSummary(identity,project)).toMatchObject({summary_text:cleanText});
});

it.each(["citation","frozen Run"] as const)("protects the %s of a copied Source decision proposal across draft edits",async(source)=>{
  const created=await act("create_proposal");
  expect(created.statusCode,created.body).toBe(200);
  const copied=created.json().data.proposal_id;
  await db.pool.query("UPDATE proposals SET payload_json=payload_json#-'{metadata,generated_by}' WHERE id=$1",[copied]);
  const copiedRef={source_type:"proposal",source_id:copied};
  const manual=await insertProposalRow(db.pool,{
    spaceId:space,projectId:project,proposalType:"knowledge_create",title:"Manual proposal",rationale:null,
    createdByUserId:owner,visibility:"space_shared",
    payload:{proposed_content:"Manual content",source_refs:[{type:"source_item",id:item}]},
  });
  const manualRef={source_type:"proposal",source_id:manual.id};
  const summaryRun=(allowedSourceRefs:typeof manualRef[])=>new PgRunRepository(db.pool).createQueuedProviderTaskRun({
    space_id:space,user_id:owner,project_id:project,trigger_origin:"manual",run_type:"agent",
    visibility:"private",task:"project_public_summary",capability_id:"project_public_summary_draft",
    prompt:"Generate a public summary draft",
    contract_snapshot:{
      source:{kind:"direct",id:project},
      workflow_input_json:{public_summary_draft:{allowedSourceRefs}},
    },
  });
  const repo=new PgProjectRepository(db.pool);
  const identity={spaceId:space,userId:owner};
  const save=(body:Record<string,unknown>)=>repo.upsertPublicSummary(identity,project,body);
  await app.close();
  app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[projectsModule,systemActionsModule]);
  const summaryUrl=`/api/v1/projects/${project}/public-summary`;
  const publish=(draft_version:unknown)=>app.inject({
    method:"POST",url:`${summaryUrl}/publish`,
    payload:{draft_version},headers:{"idempotency-key":randomUUID()},
  });
  const initial=await save({summary_text:"Previously approved summary",source_refs:[manualRef]});
  const first=await publish(initial.draft_version);
  expect(first.statusCode,first.body).toBe(200);

  const provenance=source==="citation"
    ? {source_refs:[copiedRef],generated_by_run_id:null}
    : {source_refs:[manualRef],generated_by_run_id:(await summaryRun([copiedRef,manualRef])).id};
  const original="Draft with copied Source content";
  const saved=await save({summary_text:original,...provenance});
  const edit=(payload:object)=>app.inject({
    method:"PUT",url:summaryUrl,payload,headers:{"idempotency-key":randomUUID()},
  });
  const editedText=original+".";
  const edited=await edit({summary_text:editedText,topics:["Updated topic"],highlights:[],expected_draft_version:saved.draft_version});
  expect(edited.statusCode,edited.body).toBe(200);
  const cleanRun=await summaryRun([manualRef]);
  for(const payload of [
    {summary_text:original,source_refs:[],generated_by_run_id:null},
    {summary_text:editedText+" revised",source_refs:[manualRef],generated_by_run_id:cleanRun.id},
  ]){
    const stripped=await edit({...payload,expected_draft_version:Number(saved.draft_version)+1});
    expect(stripped.statusCode,stripped.body).toBe(409);
    expect(stripped.json()).toMatchObject({
      error:{code:"operation_conflict",metadata:{code:"project_public_summary_source_review_provenance_required"}},
    });
  }
  const currentVersion=Number(saved.draft_version)+1;
  expect((await repo.getPublicSummaryEditorState(identity,project)).draft).toMatchObject({
    ...provenance,summary_text:editedText,topics:["Updated topic"],draft_version:currentVersion,
  });
  expect((await publish(saved.draft_version)).json().error.metadata.code).toBe("project_public_summary_draft_changed");
  const refused=await publish(currentVersion);
  expect(refused.statusCode,refused.body).toBe(409);
  expect(refused.json().error.metadata.code).toBe("project_public_summary_source_review_withheld");
  expect(await rows("SELECT summary_text FROM project_public_summary_publications WHERE project_id=$1",[project]))
    .toEqual([{summary_text:"Previously approved summary"}]);

  const cleanText="Regenerated summary";
  const replacement=await new ProjectPublicSummaryGenerator(db.pool).applyDraft(identity,project,{
    text:JSON.stringify({summary_text:cleanText,topics:[],highlights:[],source_refs:[manualRef]}),
    providerId:"fixture",model:"fixture",
  },{allowedSourceRefs:[manualRef],sourceCounts:{proposal:1}},cleanRun.id);
  const published=await publish(replacement.draft_version);
  expect(published.statusCode,published.body).toBe(200);
  expect(await rows("SELECT summary_text FROM project_public_summary_publications WHERE project_id=$1",[project]))
    .toEqual([{summary_text:cleanText}]);
});

it('rerun is a single-attempt worker intent, reused while pending; the worker refuses a changed rule without repeating',async()=>{
  const first=await act('rerun_item');expect(first.statusCode,first.body).toBe(200);
  const receipt=first.json().data;expect(receipt).toMatchObject({id:decision,review_status:'rerun'});expect(receipt.job_ids).toHaveLength(1);
  expect((await act('rerun_item')).json().data.job_ids).toEqual(receipt.job_ids);
  const [job]=await rows("SELECT * FROM jobs WHERE id=$1",[receipt.job_ids[0]]);
  expect(job).toMatchObject({job_type:'source_post_processing_event',max_attempts:1,user_id:owner});
  expect(job.payload_json).toMatchObject({phase:'manual_decision',mode:'rerun_item',decision_id:decision,rule_id:rule});
  expect(await rows("SELECT id FROM source_post_processing_runs")).toHaveLength(1);
  // The rule's configuration changes after admission: the worker refuses before any Agent work.
  await db.pool.query(`UPDATE source_post_processing_rules SET input_config_json='{"max_items":3}'::jsonb WHERE id=$1`,[rule]);
  const {JobHandlerRegistry}=await import('../src/modules/jobs/handlerRegistry.js');const {registerSourcePostProcessingHandler}=await import('../src/modules/sources/postProcessing/job.js');
  const registry=new JobHandlerRegistry();registerSourcePostProcessingHandler(registry,loadConfig({SERVER_DATABASE_URL:db.connectionUri}));
  const envelope=await claimJobForHandler(db.pool,job.id);
  await expect(registry.dispatch(envelope)).rejects.toThrow('Source processing rule changed after dispatch');
  await expect(registry.dispatch(envelope)).rejects.toThrow('outcome unavailable');
  expect(await rows("SELECT id FROM source_post_processing_runs")).toHaveLength(1);
});

it('one-off run admits inputs, freezes the resolved Agent into a Job intent, and caches an invalid request',async()=>{
  const key=randomUUID(),queued=await runOnce({source_item_ids:[item]},key);
  expect(queued.statusCode,queued.body).toBe(202);
  const receipt=queued.json().data;expect(receipt).toMatchObject({space_id:space,status:'pending'});expect(receipt.id).toBe(receipt.job_id);
  const [job]=await rows("SELECT payload_json FROM jobs WHERE id=$1",[receipt.job_id]);
  const agent=(await rows('SELECT agent_id FROM source_post_processing_rules WHERE id=$1',[rule]))[0].agent_id;
  expect(job.payload_json).toMatchObject({phase:'manual_run_once',user_id:owner,request:{source_item_ids:[item],source_channel_id:channel,agent_id:agent,project_id:null}});
  expect((await runOnce({source_item_ids:[item]},key)).json()).toEqual(queued.json());
  expect(await rows("SELECT id FROM source_post_processing_runs")).toHaveLength(1);
  expect((await runOnce({})).statusCode).toBe(422);
  const badKey=randomUUID(),bad=await runOnce({source_item_ids:[randomUUID()]},badKey);
  expect(bad.statusCode).toBe(422);expect(bad.json().error.message).toBe('One-off source post-processing requires inputs from exactly one source');
  expect((await runOnce({source_item_ids:[randomUUID()]},badKey)).statusCode).toBe(422);
  expect(await rows("SELECT id FROM jobs WHERE payload_json->>'phase'='manual_run_once'")).toHaveLength(1);
});
