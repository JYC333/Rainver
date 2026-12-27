import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import pg from 'pg';
import {startRacing,waitForBlockedBy} from './support/lockWait.js';
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { runtimeConfig } from "./support/runtimeConfig.js";
import { openAiChatResponse } from "./support/piAiHttp.js";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { __setNetworkRetryDelayForTests,__setProviderHttpClientForTests } from "../src/modules/providers/invocation/invocation.js";
import { resolveProviderCommandStore } from "../src/modules/providers/commands/store.js";
import { dailyReportsModule } from "../src/modules/dailyReports/index.js";
import {seedArxivSourceChain} from './support/researchSeeds.js';
import {jobsModule} from '../src/modules/jobs/index.js';
import { runsModule } from "../src/modules/runs/routeModule.js";
import {systemActionsModule} from '../src/modules/systemActions/index.js';
import {requestDailyReport} from '../src/modules/dailyReports/runOperation.js';
import {registerDailyCaptureReportHandler} from '../src/modules/dailyReports/jobHandler.js';
import {JobHandlerRegistry} from '../src/modules/jobs/handlerRegistry.js';
import {PgJobQueueRepository} from '../src/modules/jobs/repository.js';
import {JobWorker} from '../src/modules/jobs/worker.js';
import {RUN_CANCELLATION_RECONCILE_JOB} from '../src/modules/jobs/agentRunGeneration.js';
import {registerAgentRunHandler} from '../src/modules/runs/agentRunHandler.js';
import {PgRunRepository} from '../src/modules/runs/repository.js';
import {RunRecoveryService} from '../src/modules/runs/recovery.js';
import {withQueryableTransaction} from '../src/modules/routeUtils/common.js';
import type {DailyReportResult} from '../src/modules/dailyReports/service.js';
import { PgDailyReportSettingsRepository } from "../src/modules/dailyReports/repository.js";
import { buildDailyReportJobPayload } from "../src/modules/dailyReports/scheduler.js";
import { localDateNow } from "../src/modules/scheduler/localDay.js";

const SPACE = "da11da11-0000-4000-8000-000000000001";
const OWNER = "da11da11-0000-4000-8000-000000000002";
const PROJECT = "da11da11-0000-4000-8000-000000000003";
const PROVIDER = "da11da11-0000-4000-8000-000000000004";

const db = useTestDatabase(import.meta.filename);
const config = () => loadConfig({
  ...process.env,
  SERVER_DATABASE_URL: db.connectionUri,
  RAINVER_HOME: "/tmp/rainver-daily-reports-test",
  SERVER_DEBUG: "false",
});

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["source_connectors", "source_providers", "activity_records", "artifacts", "proposals", "model_provider_space_grants", "model_providers", "runs", "agent_versions", "agents", "projects", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: OWNER, project: PROJECT });
});

afterEach(() => {
  __setProviderHttpClientForTests(null);
  __setNetworkRetryDelayForTests(null);
  __setAuthIdentityForTests(null);
});

async function request(localDate:string){return withQueryableTransaction(db.pool,tx=>requestDailyReport(tx,SPACE,OWNER,{local_date:localDate}));}
function worker(){const registry=new JobHandlerRegistry();registerDailyCaptureReportHandler(registry,config(), settleRunBehindJob);return new JobWorker(new PgJobQueueRepository(db.pool, settleRunBehindJob),registry,'daily-test-worker',['daily_capture_report']);}
// The handler's owned failure transaction fails its Job before rethrowing, so the
// worker's own failure update changes no row and reports `skipped`.
async function dailyJobStatuses(){return (await db.pool.query<{status:string}>("SELECT status FROM jobs WHERE job_type='daily_capture_report' ORDER BY created_at,id")).rows.map(row=>row.status);}
async function report(localDate:string):Promise<DailyReportResult>{
 const intent=await request(localDate);const processed=await worker().processOne();expect(processed).toMatchObject({status:'completed'});
 return (await new PgJobQueueRepository(db.pool, settleRunBehindJob).getJob(intent.job_id))!.result_json as unknown as DailyReportResult;
}

/** A default provider with a pool key, so the bounded report task reaches the scripted HTTP fake. */
async function seedProvider(): Promise<void> {
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO model_providers (id,space_id,owner_user_id,name,provider_type,base_url,default_model,enabled,capabilities_json,config_json,created_at,updated_at)
     VALUES ($1,$2,$3,'Test Provider','openai','https://example.invalid/v1','test-model',true,'{}'::jsonb,'{}'::jsonb,$4,$4)`,
    [PROVIDER, SPACE, OWNER, now],
  );
  await db.pool.query(
    `INSERT INTO model_provider_space_grants (id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$4,true,true,$5,$5)`,
    [randomUUID(), PROVIDER, SPACE, OWNER, now],
  );
  await resolveProviderCommandStore(config()).addPoolCredential(SPACE, OWNER, PROVIDER, { api_key: "test-daily-report-key" });
}

async function seedCapture(occurredAt: string): Promise<string> {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO activity_records
       (id, space_id, user_id, owner_user_id, activity_type, title, content,
        payload_json, status, visibility, occurred_at, created_at, updated_at)
     VALUES ($1, $2, $3, $3, 'user_capture', 'Captured thought', 'The body of the thought.',
             '{}'::jsonb, 'raw', 'private', $4, $4, $4)`,
    [id, SPACE, OWNER, occurredAt],
  );
  return id;
}

function scriptedReport(body: Record<string, unknown>): void {
  __setProviderHttpClientForTests({
    fetch: async () => openAiChatResponse({
      choices: [{ message: { content: JSON.stringify({ report_title: "Day", overview: "Overview", ...body }) } }],
      model: "test-model",
      usage: {},
    }),
  });
}

async function countRows(table: string, where = ""): Promise<number> {
  const result = await db.pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM ${table} WHERE space_id=$1 ${where}`, [SPACE],
  );
  return Number(result.rows[0]?.count ?? "0");
}

describe("daily capture report Run ownership", () => {
  it("records an empty report intent without creating an Agent or calling a provider", async () => {
    if (!db.available) return;
    const first = await report("2026-09-10");
    expect(first).toMatchObject({ status: "skipped", capture_count: 0 });

    expect(await countRows("agents")).toBe(0);
    expect(await countRows("runs")).toBe(1);

    const second = await report("2026-09-11");
    expect(second.run_id).toBeTruthy();
    expect((await db.pool.query('SELECT status FROM runs')).rows).toEqual([{status:'cancelled'},{status:'cancelled'}]);
  });
});

describe("daily capture report persistence", () => {
  it("pays the provider once and keeps one report when a second generation starts while the first is at the provider", async () => {
    if (!db.available) return;
    await seedProvider();
    await seedCapture("2026-09-12T10:00:00.000Z");
    // A second admitted request joins the existing durable day intent while I/O runs.
    let overlapped: Promise<unknown> | null = null;
    let providerCalls = 0;
    __setProviderHttpClientForTests({
      fetch: async () => {
        providerCalls += 1;
        if (!overlapped) {
          overlapped = request("2026-09-12");
          await overlapped;
        }
        return openAiChatResponse({
          choices: [{ message: { content: JSON.stringify({ report_title: "Day", overview: "Overview" }) } }],
          model: "test-model",
          usage: {},
        });
      },
    });

    const first = await report("2026-09-12");
    const second = await overlapped!;
    expect(first).toMatchObject({ status: "succeeded" });
    expect(providerCalls).toBe(1);
    expect(await countRows("artifacts", "AND artifact_type='daily_capture_report'")).toBe(1);
    expect(second).toMatchObject({run_id:first.run_id,status:'running'});
    expect((await db.pool.query("SELECT id FROM jobs WHERE job_type='daily_capture_report'")).rows).toHaveLength(1);
  });

  it("fills the daily proposal cap from the qualifying candidates, not from the first few", async () => {
    if (!db.available) return;
    await seedProvider();
    const capture = await seedCapture("2026-09-13T10:00:00.000Z");
    const settings = new PgDailyReportSettingsRepository(db.pool);
    await settings.update(SPACE, OWNER, {
      create_memory_proposals: true,
      create_experience_proposals: false,
      max_memory_proposals_per_day: 1,
      memory_confidence_threshold: 0.7,
    });
    const low = (title: string) => ({ title, content: title, memory_type: "preference", confidence: 0.5, source_activity_ids: [capture] });
    scriptedReport({
      memory_candidates: [
        low("Too uncertain"),
        low("Also too uncertain"),
        { title: "Mixed sources", content: "Mixed sources", memory_type: "preference", confidence: 0.99, source_activity_ids: [capture, randomUUID()] },
        { title: "Confident", content: "Confident", memory_type: "preference", confidence: 0.95, source_activity_ids: [capture] },
        { title: "Over the cap", content: "Over", memory_type: "preference", confidence: 0.9, source_activity_ids: [capture] },
      ],
    });

    const result = await report("2026-09-13");
    expect(result).toMatchObject({ status: "succeeded" });
    expect(result.memory_proposal_ids).toHaveLength(1);
    const proposals = await db.pool.query<{ title: string }>(
      `SELECT title FROM proposals WHERE space_id=$1 AND proposal_type='memory_create'`, [SPACE],
    );
    expect(proposals.rows.map((row) => row.title)).toEqual(["Confident"]);
  });
});

describe("daily capture report routes", () => {
  it("refuses a report list limit that is not a positive integer", async () => {
    if (!db.available) return;
    __setAuthIdentityForTests({ spaceId: SPACE, userId: OWNER });
    const app = buildModuleServer(config(), [dailyReportsModule]);
    try {
      for (const limit of ["abc", "-1", "1.5", "0"]) {
        const response = await app.inject({ method: "GET", url: `/api/v1/daily-capture-report/reports?limit=${limit}` });
        expect(response.statusCode, limit).toBe(422);
      }
      const ok = await app.inject({ method: "GET", url: "/api/v1/daily-capture-report/reports?limit=5" });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe("daily capture report days", () => {
  it("reports only a complete day, defaulting to the last one in the configured timezone", async () => {
    if (!db.available) return;
    await new PgDailyReportSettingsRepository(db.pool).update(SPACE, OWNER, { timezone: "Asia/Shanghai" });
    __setAuthIdentityForTests({ spaceId: SPACE, userId: OWNER });
    const app = buildModuleServer(config(), [dailyReportsModule]);
    try {
      const today = localDateNow("Asia/Shanghai");
      const early = await app.inject({ method: "POST", url: "/api/v1/daily-capture-report/run", payload: { local_date: today },headers:{"idempotency-key":randomUUID()} });
      expect(early.statusCode).toBe(422);
      expect(early.json().error.code).toBe("operation_invalid_input");
      // No captures on the default day: the run settles to "skipped" for the last complete day.
      const defaulted = await app.inject({ method: "POST", url: "/api/v1/daily-capture-report/run", payload: {},headers:{"idempotency-key":randomUUID()} });
      expect(defaulted.statusCode,defaulted.body).toBe(202);
      expect(defaulted.json().data).toMatchObject({ status: "queued" });
    } finally {
      await app.close();
    }
  });

  it("schedules the report on the slot's previous local day", () => {
    const setting = { id: "s", space_id: SPACE, user_id: OWNER, timezone: "Asia/Shanghai" } as Parameters<typeof buildDailyReportJobPayload>[0];
    // 09:00 in Shanghai on 2026-09-11 is 01:00 UTC.
    expect(buildDailyReportJobPayload(setting, "2026-09-11T01:00:00.000Z")).toMatchObject({ local_date: "2026-09-10", timezone: "Asia/Shanghai" });
  });
});

describe("daily capture report schedule", () => {
  it("keeps the schedule cursor when a report finishes", async () => {
    if (!db.available) return;
    const settings = new PgDailyReportSettingsRepository(db.pool);
    await settings.getOrCreate(SPACE, OWNER);
    // Enabled while a report that began with the schedule off was running.
    const enabled = await settings.update(SPACE, OWNER, { enabled: true, local_time: "09:00", timezone: "UTC" });
    expect(enabled.next_run_at).not.toBeNull();

    await settings.recordReportCompleted(SPACE, OWNER, "2026-09-10", "2026-09-10T12:00:00.000Z");

    const after = await settings.get(SPACE, OWNER);
    expect(after).toMatchObject({ next_run_at: enabled.next_run_at, last_report_date: "2026-09-10" });
  });

  it.each([
    // Midnight never happens on 2026-09-06 in Santiago (00:00 → 01:00) or on 2026-03-08 in Havana.
    ["America/Santiago", "00:00", "2026-09-05T04:00:00.000Z", ["2026-09-04", "2026-09-05", "2026-09-06", "2026-09-07"]],
    ["America/Havana", "00:00", "2026-03-07T05:00:00.000Z", ["2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09"]],
    // A wall time inside the New York gap fires once, after the jump; the repeated hour fires once.
    ["America/New_York", "02:30", "2026-03-07T07:30:00.000Z", ["2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09"]],
    ["America/New_York", "01:30", "2026-10-31T05:30:00.000Z", ["2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02"]],
  ])("advances %s %s slots across a DST jump, reporting each local day once", async (timezone, localTime, firstSlot, days) => {
    if (!db.available) return;
    const settings = new PgDailyReportSettingsRepository(db.pool);
    await settings.getOrCreate(SPACE, OWNER);
    const setting = await settings.update(SPACE, OWNER, { enabled: true, local_time: localTime, timezone });
    const reported: string[] = [];
    let slot = firstSlot;
    for (let index = 0; index < days.length; index += 1) {
      reported.push(String(buildDailyReportJobPayload(setting, slot)!.local_date));
      await settings.advanceNextRun(setting, slot);
      const next = (await settings.get(SPACE, OWNER))!.next_run_at!;
      // Each advance moves the cursor forward; a slot that maps back onto itself would fire forever.
      expect(Date.parse(next), `${timezone} after ${slot}`).toBeGreaterThan(Date.parse(slot));
      slot = next;
    }
    expect(reported).toEqual(days);
  });
});

async function withReportApp(work:(app:ReturnType<typeof buildModuleServer>)=>Promise<void>){
 __setAuthIdentityForTests({spaceId:SPACE,userId:OWNER});const app=buildModuleServer(config(),[dailyReportsModule,jobsModule]);
 try{await work(app);}finally{await app.close();}
}
const runUrl='/api/v1/daily-capture-report/run';
it('commits the formal keyed Run/Job intent once, executes once, and rechecks withdrawn replay authority',async()=>{
 await seedProvider();await seedCapture('2026-09-12T10:00:00Z');scriptedReport({});
 await withReportApp(async app=>{
  const key=randomUUID(),send=()=>app.inject({method:'POST',url:runUrl,payload:{local_date:'2026-09-12'},headers:{'idempotency-key':key}});
  const first=await send();expect(first.statusCode,first.body).toBe(202);expect((await send()).json()).toEqual(first.json());
  expect(await countRows('runs')).toBe(1);expect(await countRows('jobs')).toBe(1);
  expect(await worker().processOne()).toMatchObject({status:'completed'});
  const run=first.json().data.run_id;
  expect((await db.pool.query('SELECT status,visibility FROM runs WHERE id=$1',[run])).rows[0]).toMatchObject({status:'succeeded',visibility:'private'});
  expect((await db.pool.query('SELECT visibility FROM artifacts WHERE run_id=$1',[run])).rows).toEqual([{visibility:'private'}]);
  expect((await send()).json()).toEqual(first.json());expect(await countRows('jobs')).toBe(1);
  await db.pool.query("UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2",[SPACE,OWNER]);
  expect((await send()).statusCode).toBe(404);
 });
});
it('rolls back Run, Job, settings and receipt together when admission audit fails at commit',async()=>{
 await db.pool.query("CREATE FUNCTION refuse_daily_admission() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$");
 await db.pool.query('CREATE CONSTRAINT TRIGGER refuse_daily_admission AFTER INSERT ON policy_decision_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_daily_admission()');
 try{await withReportApp(async app=>{
  const response=await app.inject({method:'POST',url:runUrl,payload:{local_date:'2026-09-12'},headers:{'idempotency-key':randomUUID()}});expect(response.statusCode,response.body).toBe(503);
  for(const table of ['runs','jobs'])expect(await countRows(table)).toBe(0);
  for(const table of ['settings','operation_idempotency'])expect((await db.pool.query(`SELECT id FROM ${table}`)).rows).toHaveLength(0);
 });}finally{await db.pool.query('DROP TRIGGER refuse_daily_admission ON policy_decision_records');await db.pool.query('DROP FUNCTION refuse_daily_admission()');}
});
for(const mutation of ['membership','claim','attempt','input'] as const)it(`refuses provider-derived daily results after ${mutation} changes during I/O`,async()=>{
 await seedProvider();const capture=await seedCapture('2026-09-12T10:00:00Z');const intent=await request('2026-09-12');
 const replacementSnapshot=randomUUID();let attemptChanged:{provider_task_snapshot_id:string}[]|undefined;
 __setProviderHttpClientForTests({fetch:async()=>{
  if(mutation==='membership')await db.pool.query("UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2",[SPACE,OWNER]);
  if(mutation==='claim')await db.pool.query("UPDATE jobs SET attempts=attempts+1,claimed_by='replacement' WHERE space_id=$1 AND job_type='daily_capture_report'",[SPACE]);
  // A different non-null reference keeps ck_runs_execution_shape satisfied, so the change commits.
  if(mutation==='attempt')attemptChanged=(await db.pool.query<{provider_task_snapshot_id:string}>("UPDATE runs SET provider_task_snapshot_id=$2 WHERE space_id=$1 AND status='running' RETURNING provider_task_snapshot_id",[SPACE,replacementSnapshot])).rows;
  if(mutation==='input')await db.pool.query("UPDATE activity_records SET content='Changed after send' WHERE id=$1",[capture]);
  return openAiChatResponse({choices:[{message:{content:JSON.stringify({report_title:'Day',overview:'Must not persist',memory_candidates:[{title:'Never',content:'Never',memory_type:'semantic',confidence:1,source_activity_ids:[capture]}]})}}],model:'test-model',usage:{}});
 }});
 const outcome=await worker().processOne();
 if(mutation==='attempt'){
  expect(attemptChanged).toEqual([{provider_task_snapshot_id:replacementSnapshot}]);
  // The handler refuses to settle an attempt it no longer owns (not a database error);
  // the still-current claim lets the worker's generic failure end Job and Run.
  expect(outcome).toMatchObject({status:'failed',error:'Daily report failure no longer owns its attempt'});
  expect((await db.pool.query('SELECT status,provider_task_snapshot_id FROM runs WHERE id=$1',[intent.run_id])).rows).toEqual([{status:'failed',provider_task_snapshot_id:replacementSnapshot}]);
 }else expect(outcome).toMatchObject({status:'skipped'});
 // A replacement claimant keeps its running Job; otherwise the owned failure settled it.
 expect(await dailyJobStatuses()).toEqual([mutation==='claim'?'running':'failed']);
 expect(await countRows('artifacts')).toBe(0);expect(await countRows('proposals')).toBe(0);expect(await countRows('memory_entries')).toBe(0);
 expect((await db.pool.query("SELECT id FROM runs WHERE space_id=$1 AND status='succeeded'",[SPACE])).rows).toHaveLength(0);
});
it('rolls provider results, proposals, Run terminal and Job settlement back on late execution audit failure',async()=>{
 await seedProvider();await seedCapture('2026-09-12T10:00:00Z');await request('2026-09-12');
 __setProviderHttpClientForTests({fetch:async()=>{
  await db.pool.query("CREATE FUNCTION refuse_daily_result() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS(SELECT 1 FROM artifacts WHERE artifact_type='daily_capture_report') THEN RAISE EXCEPTION 'late daily audit unavailable'; END IF; RETURN NEW; END $$");
  await db.pool.query('CREATE CONSTRAINT TRIGGER refuse_daily_result AFTER INSERT ON policy_decision_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_daily_result()');
  return openAiChatResponse({choices:[{message:{content:JSON.stringify({report_title:'Day',overview:'Must roll back'})}}],model:'test-model',usage:{}});
 }});
 try{
  expect(await worker().processOne()).toMatchObject({status:'skipped'});
  expect(await countRows('artifacts')).toBe(0);expect(await countRows('proposals')).toBe(0);
  expect((await db.pool.query("SELECT status FROM jobs WHERE job_type='daily_capture_report'")).rows).toEqual([{status:'failed'}]);
  expect((await db.pool.query('SELECT status FROM runs')).rows).toEqual([{status:'failed'}]);
 }finally{await db.pool.query('DROP TRIGGER IF EXISTS refuse_daily_result ON policy_decision_records');await db.pool.query('DROP FUNCTION IF EXISTS refuse_daily_result()');}
});
it('does not send a report after external egress is withdrawn and never blindly repeats an unknown intent',async()=>{
 await seedProvider();await seedCapture('2026-09-12T10:00:00Z');const intent=await request('2026-09-12');
 const {updateSpaceRetrievalSettings}=await import('../src/modules/retrieval/settings.js');
 await updateSpaceRetrievalSettings(db.pool,SPACE,{external_egress_enabled:false});
 let calls=0;__setProviderHttpClientForTests({fetch:async()=>{calls++;return openAiChatResponse({choices:[],model:'test-model',usage:{}});}});
 expect(await worker().processOne()).toMatchObject({status:'failed'});expect(calls).toBe(0);
 // Even if a queue operator reclaims a claim, an existing started intent cannot send twice.
 await db.pool.query("UPDATE jobs SET status='pending',claimed_by=NULL,attempts=0 WHERE id=$1",[intent.job_id]);
 expect(await worker().processOne()).toMatchObject({status:'skipped'});expect(await dailyJobStatuses()).toEqual(['failed']);expect(calls).toBe(0);expect(await countRows('artifacts')).toBe(0);
});
for(const stage of ['before_send','before_result'] as const)it(`rechecks Source consent ${stage} and withholds frozen text from generic Job views`,async()=>{
 const source=randomUUID();await seedArxivSourceChain(db.pool,{space:SPACE,owner:OWNER,connector:randomUUID(),connection:source,channel:randomUUID(),now:new Date().toISOString()});
 await db.pool.query("UPDATE source_connections SET policy_json=policy_json||'{\"allowed_import_targets\":[\"source_artifact\",\"memory_proposal\",\"knowledge\"]}'::jsonb WHERE id=$1",[source]);
 await seedProvider();const capture=await seedCapture('2026-09-12T10:00:00Z');
 await db.pool.query('UPDATE activity_records SET payload_json=$2::jsonb WHERE id=$1',[capture,JSON.stringify({source_connection_id:source})]);
 const intent=await request('2026-09-12');
 await withReportApp(async app=>{
  const view=await app.inject({method:'GET',url:`/api/v1/jobs/${intent.job_id}`});expect(view.statusCode,view.body).toBe(200);expect(view.json()).toMatchObject({payload:null,result:null,error:null});expect(view.body).not.toContain('The body of the thought');
 });
 const withdraw=()=>db.pool.query("UPDATE source_connections SET policy_json=policy_json||'{\"derived_write_policy\":\"disabled\"}'::jsonb WHERE id=$1",[source]);
 let calls=0;
 __setProviderHttpClientForTests({fetch:async()=>{calls++;await withdraw();return openAiChatResponse({choices:[{message:{content:JSON.stringify({report_title:'Day',overview:'No authority'})}}],model:'test-model',usage:{}});}});
 if(stage==='before_send')await withdraw();
 expect(await worker().processOne()).toMatchObject({status:'skipped'});expect(await dailyJobStatuses()).toEqual(['failed']);expect(calls).toBe(stage==='before_send'?0:1);
 expect(await countRows('artifacts')).toBe(0);expect(await countRows('proposals')).toBe(0);
});
it('ends the queued Run on canonical Job cancellation and refuses dispatch without a versioned intent',async()=>{
 const intent=await request('2026-09-12');
 await withReportApp(async app=>{
  const response=await app.inject({method:'POST',url:`/api/v1/jobs/${intent.job_id}/cancel`,payload:{},headers:{'idempotency-key':randomUUID()}});expect(response.statusCode,response.body).toBe(200);
 });
 expect((await db.pool.query('SELECT status FROM runs WHERE id=$1',[intent.run_id])).rows).toEqual([{status:'cancelled'}]);
 await new PgJobQueueRepository(db.pool, settleRunBehindJob).enqueue({job_type:'daily_capture_report',space_id:SPACE,user_id:OWNER,payload:{space_id:SPACE,user_id:OWNER,local_date:'2026-09-12'},max_attempts:1});
 expect(await worker().processOne()).toMatchObject({status:'failed'});expect(await countRows('runs')).toBe(1);expect(await countRows('artifacts')).toBe(0);
});
it('refuses a reclaimed unknown start even while its Run is still queued',async()=>{
 await seedProvider();await seedCapture('2026-09-12T10:00:00Z');const intent=await request('2026-09-12');
 await db.pool.query("UPDATE jobs SET result_json='{\"source_dispatch\":\"started\",\"effect_started\":true}'::jsonb WHERE id=$1",[intent.job_id]);
 let calls=0;__setProviderHttpClientForTests({fetch:async()=>{calls++;return openAiChatResponse({choices:[],model:'test-model',usage:{}});}});
 expect(await worker().processOne()).toMatchObject({status:'skipped'});expect(await dailyJobStatuses()).toEqual(['failed']);expect(calls).toBe(0);expect(await countRows('artifacts')).toBe(0);
});
// An earlier claim's bare start marker proves nothing about its send: a later
// claim refused at its gate never started it, so it cannot mark retry safe.
it.each(['start_marker','authority'] as const)('a reclaimed bare start refused at the %s gate keeps a new key from resending',async gate=>{
 await seedProvider();await seedCapture('2026-09-12T10:00:00Z');const intent=await request('2026-09-12');
 await db.pool.query("UPDATE jobs SET result_json='{\"source_dispatch\":\"started\"}'::jsonb WHERE id=$1",[intent.job_id]);
 if(gate==='authority')await db.pool.query("UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2",[SPACE,OWNER]);
 let calls=0;__setProviderHttpClientForTests({fetch:async()=>{calls++;return openAiChatResponse({choices:[{message:{content:JSON.stringify({report_title:'Day',overview:'Never'})}}],model:'test-model',usage:{}});}});
 expect(await worker().processOne()).toMatchObject({status:'skipped'});expect(await dailyJobStatuses()).toEqual(['failed']);
 expect((await new PgJobQueueRepository(db.pool, settleRunBehindJob).getJob(intent.job_id))?.result_json).toEqual({source_dispatch:'started'});
 if(gate==='authority')await db.pool.query("UPDATE space_memberships SET status='active' WHERE space_id=$1 AND user_id=$2",[SPACE,OWNER]);
 await withReportApp(async app=>{
  const response=await app.inject({method:'POST',url:runUrl,payload:{local_date:'2026-09-12'},headers:{'idempotency-key':randomUUID()}});
  expect(response.statusCode,response.body).toBe(409);expect(response.body).toContain('daily_report_outcome_unknown');
 });
 expect(await worker().processOne()).toEqual({status:'idle'});
 expect(calls).toBe(0);expect(await countRows('runs')).toBe(1);expect(await countRows('jobs')).toBe(1);expect(await countRows('artifacts')).toBe(0);
});
it('rejects impossible calendar dates and undeclared execution fields before creating work',async()=>{
 await withReportApp(async app=>{
  for(const payload of [{local_date:'2026-02-31'},{run_id:'forged'},{attempts:2}]){
   const response=await app.inject({method:'POST',url:runUrl,payload,headers:{'idempotency-key':randomUUID()}});expect(response.statusCode,response.body).toBe(422);
  }
  expect(await countRows('runs')).toBe(0);expect(await countRows('jobs')).toBe(0);
 });
});
it('uses one canonical scheduled admission and refuses its disabled setting before spend',async()=>{
 const repo=new PgDailyReportSettingsRepository(db.pool);await repo.update(SPACE,OWNER,{enabled:true});
 await db.pool.query("UPDATE scheduler_tasks SET next_run_at=now()-interval '1 minute' WHERE space_id=$1 AND task_type='daily_capture_report'",[SPACE]);
 const {scanDailyReportsAndEnqueue}=await import('../src/modules/dailyReports/scheduler.js');
 expect(await scanDailyReportsAndEnqueue(config())).toBe(1);expect(await scanDailyReportsAndEnqueue(config())).toBe(0);
 expect(await countRows('runs')).toBe(1);expect(await countRows('jobs')).toBe(1);
 await repo.update(SPACE,OWNER,{enabled:false});
 expect(await worker().processOne()).toMatchObject({status:'skipped'});expect(await dailyJobStatuses()).toEqual(['failed']);expect(await countRows('artifacts')).toBe(0);
});

it('does not send again after a provider connection failure with an unknown outcome',async()=>{
 await seedProvider();await seedCapture('2026-09-12T10:00:00Z');await request('2026-09-12');
 __setNetworkRetryDelayForTests(async()=>undefined);
 let calls=0;__setProviderHttpClientForTests({fetch:async()=>{calls++;throw new TypeError('connection reset after dispatch');}});
 expect(await worker().processOne()).toMatchObject({status:'skipped'});expect(await dailyJobStatuses()).toEqual(['failed']);expect(calls).toBe(1);
 expect(await countRows('artifacts')).toBe(0);
 expect((await db.pool.query('SELECT status FROM runs')).rows).toEqual([{status:'failed'}]);
});

it('review regression: conflicts on active flags, reuses claimed work, and returns the completed business result',async()=>{
 const first=await request('2026-09-12');
 await expect(withQueryableTransaction(db.pool,tx=>requestDailyReport(tx,SPACE,OWNER,{local_date:'2026-09-12',create_memory_proposals:true}))).rejects.toMatchObject({statusCode:409});
 const queue=new PgJobQueueRepository(db.pool, settleRunBehindJob);const claimed=await queue.claimNext('review-claim',['daily_capture_report']);expect(claimed?.id).toBe(first.job_id);
 expect((await request('2026-09-12')).job_id).toBe(first.job_id);
 await db.pool.query("UPDATE jobs SET status='pending',claimed_by=NULL,attempts=0 WHERE id=$1",[first.job_id]);
 expect((await worker().processOne()).status).toBe('completed');
 const again=await request('2026-09-12');expect(again).toMatchObject({job_id:first.job_id,status:'completed',result:{status:'skipped'}});
 expect(await countRows('runs')).toBe(1);
});
it.each(['failed','cancelled'])('review regression: fresh Run after proven pre-send %s, with fresh settings and flags',async status=>{
 const first=await request('2026-09-12');
 await db.pool.query('UPDATE jobs SET status=$2 WHERE id=$1',[first.job_id,status]);
 await db.pool.query("UPDATE runs SET status=$2 WHERE id=$1",[first.run_id,status]);
 await new PgDailyReportSettingsRepository(db.pool).update(SPACE,OWNER,{create_memory_proposals:true});
 const next=await withQueryableTransaction(db.pool,tx=>requestDailyReport(tx,SPACE,OWNER,{local_date:'2026-09-12',create_memory_proposals:false}));
 expect(next.job_id).not.toBe(first.job_id);expect(next.run_id).not.toBe(first.run_id);
 expect((await new PgJobQueueRepository(db.pool, settleRunBehindJob).getJob(next.job_id))?.payload_json.snapshot).toMatchObject({input:{create_memory_proposals:false},setting:{create_memory_proposals:true}});
});
it('review regression: owner-proven failure before send can rerun; unknown and admitted sends cannot',async()=>{
 await seedCapture('2026-09-12T10:00:00Z');const first=await request('2026-09-12');
 // No provider: the real owner ends the invocation before its send gate.
 expect((await worker().processOne()).status).toBe('skipped');expect(await dailyJobStatuses()).toEqual(['failed']);
 expect((await new PgJobQueueRepository(db.pool, settleRunBehindJob).getJob(first.job_id))?.result_json).toMatchObject({daily_report_retry_safe:true});
 const second=await request('2026-09-12');expect(second.job_id).not.toBe(first.job_id);
 for(const marker of [{source_dispatch:'started'},{daily_report_send_admitted:true},{effect_started:true}]){
  await db.pool.query("UPDATE jobs SET status='failed',result_json=$2::jsonb WHERE id=$1",[second.job_id,JSON.stringify(marker)]);
  await expect(request('2026-09-12')).rejects.toMatchObject({statusCode:409});
 }
 expect(await countRows('runs')).toBe(2);
});
it.each(['consent','retention','changed_manual'])('review regression: %s refusal advances its schedule slot and the next day still runs',async kind=>{
 const repo=new PgDailyReportSettingsRepository(db.pool);await repo.update(SPACE,OWNER,{enabled:true});
 const capture=await seedCapture('2026-09-12T10:00:00Z');
 let stale:{job_id:string;run_id:string}|undefined;
 if(kind==='changed_manual'){
  stale=await request('2026-09-12');await db.pool.query("UPDATE activity_records SET content='changed',updated_at=now() WHERE id=$1",[capture]);
 }else{
  const source={connectionId:randomUUID()};await seedArxivSourceChain(db.pool,{connector:randomUUID(),connection:source.connectionId,channel:randomUUID(),space:SPACE,owner:OWNER,now:new Date().toISOString()});
  await db.pool.query('UPDATE activity_records SET payload_json=$2::jsonb WHERE id=$1',[capture,JSON.stringify({source_connection_ids:[source.connectionId]})]);
  if(kind==='retention')await db.pool.query("UPDATE source_connections SET policy_json=policy_json||'{\"derived_write_policy\":\"disabled\"}'::jsonb WHERE id=$1",[source.connectionId]);
  else await db.pool.query("UPDATE source_connections SET consent_json='{}'::jsonb WHERE id=$1",[source.connectionId]);
 }
 await db.pool.query("UPDATE scheduler_tasks SET next_run_at='2026-09-13T06:00:00Z' WHERE user_id=$1 AND task_type='daily_capture_report'",[OWNER]);
 const {scanDailyReportsAndEnqueue}=await import('../src/modules/dailyReports/scheduler.js');
 expect(await scanDailyReportsAndEnqueue(config())).toBe(0);
 const task=(await db.pool.query('SELECT next_run_at::text,state_json FROM scheduler_tasks WHERE user_id=$1',[OWNER])).rows[0];
 expect(task.next_run_at).toContain('2026-09-14');expect(task.state_json.last_slot_outcome.status).toBe('refused');
 expect(await scanDailyReportsAndEnqueue(config())).toBe(1);
 if(stale){
  // The stale manual snapshot is refused at its execution gate; its own Job and Run both end failed.
  expect((await worker().processOne()).status).toBe('skipped');
  expect((await db.pool.query('SELECT status FROM jobs WHERE id=$1',[stale.job_id])).rows).toEqual([{status:'failed'}]);
  expect((await db.pool.query('SELECT status FROM runs WHERE id=$1',[stale.run_id])).rows).toEqual([{status:'failed'}]);
 }
 expect((await worker().processOne()).status).toBe('completed');
});
it.each([{ enabled: false }, { local_time: '23:32' }, { timezone: 'Asia/Tokyo' }])(
  'leaves the new daily report schedule intact after a stale scan (%j)',
  async change => {
    const repo = new PgDailyReportSettingsRepository(db.pool);
    await repo.update(SPACE, OWNER, { enabled: true, timezone: 'UTC', local_time: '06:00' });
    await db.pool.query("UPDATE scheduler_tasks SET next_run_at='2026-09-13T06:00:00Z' WHERE user_id=$1 AND task_type='daily_capture_report'", [OWNER]);
    const listDue = PgDailyReportSettingsRepository.prototype.listDue;
    const scan = vi.spyOn(PgDailyReportSettingsRepository.prototype, 'listDue').mockImplementationOnce(async function (this: PgDailyReportSettingsRepository, now) {
      const rows = await listDue.call(this, now);
      await repo.update(SPACE, OWNER, change);
      return rows;
    });
    try {
      const { scanDailyReportsAndEnqueue } = await import('../src/modules/dailyReports/scheduler.js');
      expect(await scanDailyReportsAndEnqueue(config())).toBe(0);
      expect(await countRows('jobs')).toBe(0);
      expect(await countRows('runs')).toBe(0);
      const live = await repo.get(SPACE, OWNER);
      expect(live).toMatchObject(change);
      if (live?.enabled) expect(Date.parse(live.next_run_at ?? '')).toBeGreaterThan(Date.now());
      else expect(live?.next_run_at).toBeNull();
    } finally {
      scan.mockRestore();
    }
  },
);

it('review recovery: scheduler infrastructure failure keeps the same slot for a later retry',async()=>{
 const repo=new PgDailyReportSettingsRepository(db.pool);await repo.update(SPACE,OWNER,{enabled:true});
 await db.pool.query("UPDATE scheduler_tasks SET next_run_at='2026-09-13T06:00:00Z' WHERE space_id=$1 AND task_type='daily_capture_report'",[SPACE]);
 await db.pool.query("CREATE FUNCTION refuse_schedule_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$");
 await db.pool.query('CREATE CONSTRAINT TRIGGER refuse_schedule_audit AFTER INSERT ON policy_decision_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_schedule_audit()');
 const {scanDailyReportsAndEnqueue}=await import('../src/modules/dailyReports/scheduler.js');
 try{
  expect(await scanDailyReportsAndEnqueue(config())).toBe(0);expect(await countRows('jobs')).toBe(0);expect(await countRows('runs')).toBe(0);
  expect((await db.pool.query('SELECT next_run_at::text,state_json FROM scheduler_tasks WHERE user_id=$1',[OWNER])).rows[0]).toMatchObject({next_run_at:'2026-09-13 06:00:00+00',state_json:{}});
 }finally{await db.pool.query('DROP TRIGGER refuse_schedule_audit ON policy_decision_records');await db.pool.query('DROP FUNCTION refuse_schedule_audit()');}
 expect(await scanDailyReportsAndEnqueue(config())).toBe(1);
});
it('review recovery: failed automation cannot pin old settings or captures on a fresh manual request',async()=>{
 const repo=new PgDailyReportSettingsRepository(db.pool);await repo.update(SPACE,OWNER,{enabled:true});
 const capture=await seedCapture('2026-09-12T10:00:00Z');
 const first=await withQueryableTransaction(db.pool,tx=>requestDailyReport(tx,SPACE,OWNER,{local_date:'2026-09-12'},'automation'));
 expect((await worker().processOne()).status).toBe('skipped');expect(await dailyJobStatuses()).toEqual(['failed']);
 await repo.update(SPACE,OWNER,{enabled:false});await db.pool.query("UPDATE activity_records SET content='Fresh capture',updated_at=now() WHERE id=$1",[capture]);
 const next=await request('2026-09-12');expect(next.job_id).not.toBe(first.job_id);
 expect((await new PgJobQueueRepository(db.pool, settleRunBehindJob).getJob(next.job_id))?.payload_json.snapshot).toMatchObject({triggerOrigin:'manual',setting:{enabled:false},captures:[{content:'Fresh capture'}]});
});

it('review regression: a Job cancelled during its send gets no failure settlement or failure event from its old worker',async()=>{
 await seedProvider();await seedCapture('2026-09-12T10:00:00Z');const intent=await request('2026-09-12');
 const queue=new PgJobQueueRepository(db.pool, settleRunBehindJob);let calls=0,cancelled:boolean|undefined;
 // The canonical queue cancellation takes the running Job and its Run while the send is in flight; the send then fails.
 __setProviderHttpClientForTests({fetch:async()=>{calls++;cancelled=await queue.cancelJob(intent.job_id,null);return openAiChatResponse({choices:[],model:'test-model',usage:{}});}});
 expect(await worker().processOne()).toEqual({status:'skipped',job_id:intent.job_id});expect({calls,cancelled}).toEqual({calls:1,cancelled:true});
 // The canceller owns the terminal state: the owned failure path refuses, so it neither fails the Job nor marks a retry safe.
 const job=await queue.getJob(intent.job_id);
 expect(job).toMatchObject({status:'cancelled',error:'Source dispatch cancelled after irreversible start; outcome unknown'});
 expect(job?.result_json).toEqual({source_dispatch:'started',daily_report_send_admitted:true,effect_started:true});
 // Batch-73 worker contract: a failure update that changes no row writes no failure event.
 expect((await queue.getEvents(intent.job_id)).map(event=>[event.event_type,event.message])).toEqual([['status_change','Job started by server worker']]);
 expect((await db.pool.query('SELECT status FROM runs WHERE id=$1',[intent.run_id])).rows).toEqual([{status:'cancelled'}]);
 expect(await countRows('artifacts')).toBe(0);expect(await countRows('proposals')).toBe(0);
});
it.each(['gate','settlement','catch'] as const)('canonical cancelJob cannot deadlock daily %s',async stage=>{
 const intent=await request('2026-09-12');
 if(stage==='catch')await new PgDailyReportSettingsRepository(db.pool).update(SPACE,OWNER,{timezone:'Europe/London'});
 let reach!:(pid:number)=>void,release!:()=>void;
 const reached=new Promise<number>(resolve=>{reach=resolve;}),resume=new Promise<void>(resolve=>{release=resolve;});
 const deadlocks:string[]=[];
 let seen=0,held=false;
 const original=pg.Client.prototype.query;
 // Delay only the result of an executed real PG Run lock. Cancellation still
 // executes the real repository, terminal owner, Job UPDATE and Run writer.
 type Query=(this:pg.Client,...args:unknown[])=>Promise<{rows:Record<string,unknown>[]} >;
 const spy=vi.spyOn(pg.Client.prototype,'query').mockImplementation(function(this:pg.Client,...args:unknown[]){
  const sql=typeof args[0]==='string'?args[0]:'';
  const result=(original as unknown as Query).apply(this,args);
  if(args.some(arg=>typeof arg==='function'))return result;
  return result.then(async value=>{
   const gate=sql.startsWith('SELECT status,owner_user_id,execution_kind,provider_task_control_id');
   const failure=sql.startsWith('SELECT provider_task_snapshot_id FROM runs');
   if(!held&&((stage==='catch'&&failure)||(stage!=='catch'&&gate&&++seen===(stage==='gate'?1:2)))){
    held=true;
    const pid=await (original as unknown as Query).call(this,'SELECT pg_backend_pid() AS pid');
    reach(pid.rows[0]!.pid as number);await resume;
   }
   return value;
  },error=>{if((error as {code?:string}).code==='40P01')deadlocks.push('40P01');throw error;});
 } as typeof original);
 let running:ReturnType<JobWorker['processOne']>|undefined,cancelling:Promise<boolean>|undefined;
 try{
  running=worker().processOne();
  await vi.waitUntil(()=>held,{timeout:10_000,interval:20});
  const pid=await reached;
  cancelling=new PgJobQueueRepository(db.pool, settleRunBehindJob).cancelJob(intent.job_id,null);
  // The worker holds the Run; cancellation's lockBackingRun waits on it.
  // Release only after PostgreSQL proves the wait against this exact backend.
  await waitForBlockedBy(db.pool,pid);release();
  await Promise.all([running,cancelling]);
  expect(deadlocks).toEqual([]);
  const job=await new PgJobQueueRepository(db.pool, settleRunBehindJob).getJob(intent.job_id);
  expect(stage==='gate'?['completed','cancelled']:[stage==='catch'?'failed':'completed']).toContain(job?.status);
  expect((await db.pool.query('SELECT status FROM runs WHERE id=$1',[intent.run_id])).rows[0]!.status).toBe(stage==='catch'?'failed':'cancelled');
  expect(await countRows('artifacts')).toBe(0);
 }finally{release();await Promise.allSettled([running,cancelling]);spy.mockRestore();}
});
// The reverse contention point: cancelJob already holds the Run (lockBackingRun)
// when the worker's gate or failure cleanup reaches its domain rows. Job claim
// -> Run there closed a cycle with cancel's Job UPDATE (40P01).
it.each(['gate','catch'] as const)('a canceller holding the daily Run wins the %s without deadlock and the old worker settles nothing',async stage=>{
 await seedProvider();await seedCapture('2026-09-12T10:00:00Z');const intent=await request('2026-09-12');
 if(stage==='catch')await new PgDailyReportSettingsRepository(db.pool).update(SPACE,OWNER,{timezone:'Europe/London'});
 let calls=0;__setProviderHttpClientForTests({fetch:async()=>{calls++;return openAiChatResponse({choices:[],model:'test-model',usage:{}});}});
 const pause=()=>{let open!:()=>void;const opened=new Promise<void>(resolve=>{open=resolve;});return {pid:undefined as number|undefined,opened,open};};
 const workerPause=pause(),cancelPause=pause();
 const deadlocks:string[]=[];
 const original=pg.Client.prototype.query;
 type Query=(this:pg.Client,...args:unknown[])=>Promise<{rows:Record<string,unknown>[]} >;
 // The worker pauses before any Job/Run lock (gate: inside its authority closure;
 // catch: at its terminal-owner admission). The canceller pauses holding the Run.
 const workerSql=stage==='gate'?'SELECT id FROM settings WHERE id=$1 FOR SHARE':'SELECT p.id,p.space_id FROM proposals p';
 const spy=vi.spyOn(pg.Client.prototype,'query').mockImplementation(function(this:pg.Client,...args:unknown[]){
  const sql=typeof args[0]==='string'?args[0]:'';
  const result=(original as unknown as Query).apply(this,args);
  if(args.some(arg=>typeof arg==='function'))return result;
  return result.then(async value=>{
   const target=workerPause.pid===undefined&&sql.startsWith(workerSql)?workerPause:cancelPause.pid===undefined&&sql.startsWith('SELECT run.id FROM jobs JOIN runs run')?cancelPause:null;
   if(target){target.pid=(await (original as unknown as Query).call(this,'SELECT pg_backend_pid() AS pid')).rows[0]!.pid as number;await target.opened;}
   return value;
  },error=>{if((error as {code?:string}).code==='40P01')deadlocks.push('40P01');throw error;});
 } as typeof original);
 const queue=new PgJobQueueRepository(db.pool, settleRunBehindJob);
 let running:ReturnType<JobWorker['processOne']>|undefined,cancelling:Promise<boolean>|undefined;
 try{
  running=worker().processOne();
  await vi.waitUntil(()=>workerPause.pid!==undefined,{timeout:10_000,interval:20});
  cancelling=queue.cancelJob(intent.job_id,null);
  await vi.waitUntil(()=>cancelPause.pid!==undefined,{timeout:10_000,interval:20});
  // The worker now reaches its Run lock and is proven blocked by the canceller.
  workerPause.open();
  await waitForBlockedBy(db.pool,cancelPause.pid!);
  cancelPause.open();
  const [processed,cancelled]=await Promise.all([running,cancelling]);
  expect(deadlocks).toEqual([]);
  expect({processed,cancelled,calls}).toEqual({processed:{status:'skipped',job_id:intent.job_id},cancelled:true,calls:0});
  const job=await queue.getJob(intent.job_id);
  expect(job?.status).toBe('cancelled');
  // No dispatch start, no failure-owned retry marker, no failure event from the old worker.
  expect(job?.result_json??{}).not.toHaveProperty('source_dispatch');
  expect(job?.result_json??{}).not.toHaveProperty('daily_report_retry_safe');
  expect((await queue.getEvents(intent.job_id)).map(event=>[event.event_type,event.message])).toEqual([['status_change','Job started by server worker']]);
  expect((await db.pool.query('SELECT status FROM runs WHERE id=$1',[intent.run_id])).rows).toEqual([{status:'cancelled'}]);
  expect(await countRows('artifacts')).toBe(0);expect(await countRows('proposals')).toBe(0);
  // Terminal: neither a repeated cancel nor a new claim reaches it.
  expect(await queue.cancelJob(intent.job_id,null)).toBe(false);
  expect(await worker().processOne()).toEqual({status:'idle'});
 }finally{workerPause.open();cancelPause.open();await Promise.allSettled([running,cancelling]);spy.mockRestore();}
});
// Review regression: the formal run.stop commits `cancelling`, then settles the
// Run after commit. A worker reaching the daily gate in that window holds a valid
// Job claim; its failure cleanup must leave the Run to the stop's reconcile owner.
it('a daily worker in the formal run.stop window fails its Job but leaves the cancelling Run to its canceller',async()=>{
 await seedProvider();await seedCapture('2026-09-12T10:00:00Z');const intent=await request('2026-09-12');
 let calls=0;__setProviderHttpClientForTests({fetch:async()=>{calls++;return openAiChatResponse({choices:[],model:'test-model',usage:{}});}});
 __setAuthIdentityForTests({spaceId:SPACE,userId:OWNER});
 const app=buildModuleServer(config(),[systemActionsModule,runsModule]);
 let stage:'before'|'marked'|'committed'|'paused'='before',open!:()=>void;const opened=new Promise<void>(resolve=>{open=resolve;});
 const original=pg.Client.prototype.query;
 type Query=(this:pg.Client,...args:unknown[])=>Promise<unknown>;
 // The stop's `cancelling` write commits with its intent. After that COMMIT,
 // cancelRun's terminal owner first discovers linked proposals (no row lock
 // yet): hold it there so the committed `cancelling` window stays open.
 const spy=vi.spyOn(pg.Client.prototype,'query').mockImplementation(function(this:pg.Client,...args:unknown[]){
  const sql=typeof args[0]==='string'?args[0]:'';
  if(!args.some(arg=>typeof arg==='function')){
   if(stage==='before'&&sql.includes("SET status = 'cancelling'"))stage='marked';
   else if(stage==='marked'&&sql==='COMMIT')stage='committed';
   else if(stage==='committed'&&sql.startsWith('SELECT p.id,p.space_id FROM proposals p')){
    stage='paused';return opened.then(()=>(original as unknown as Query).apply(this,args));
   }
  }
  return (original as unknown as Query).apply(this,args);
 } as typeof original);
 const queue=new PgJobQueueRepository(db.pool, settleRunBehindJob);
 let stopping:Promise<{statusCode:number;body:string;json():any}>|undefined;
 try{
  await app.ready();
  const stop=app.inject({method:'POST',url:'/api/v1/actions/run.stop',headers:{'idempotency-key':randomUUID()},payload:{run_id:intent.run_id}});stopping=stop;
  await vi.waitUntil(()=>stage==='paused',{timeout:10_000,interval:20});
  expect((await db.pool.query('SELECT status FROM runs WHERE id=$1',[intent.run_id])).rows).toEqual([{status:'cancelling'}]);
  // The worker's gate refuses `cancelling`; its owned failure path still holds the claim.
  expect(await worker().processOne()).toEqual({status:'skipped',job_id:intent.job_id});
  expect((await db.pool.query('SELECT status FROM runs WHERE id=$1',[intent.run_id])).rows).toEqual([{status:'cancelling'}]);
  const job=await queue.getJob(intent.job_id);
  expect(job?.status).toBe('failed');
  // Refused before its own start marker: nothing started, so nothing is marked.
  expect(job?.result_json??{}).toEqual({});
  open();
  const stopped=await stop;expect(stopped.statusCode,stopped.body).toBe(200);
  expect(stopped.json().data).toMatchObject({run_id:intent.run_id,status:'cancelling'});
  const run=(await db.pool.query<{status:string;error_json:{error_code?:string}}>('SELECT status,error_json FROM runs WHERE id=$1',[intent.run_id])).rows[0];
  expect({status:run?.status,code:run?.error_json.error_code}).toEqual({status:'cancelled',code:'run_cancelled'});
  expect(calls).toBe(0);expect(await countRows('artifacts')).toBe(0);expect(await countRows('proposals')).toBe(0);
 }finally{open();await stopping?.catch(()=>undefined);spy.mockRestore();await app.close();}
});
// Review regression: after a formal run.stop commits `cancelling` for a never-started
// daily Run, its post-commit settle can be lost, the domain Job can end while the
// canceller owns the Run, and the canceller can then exhaust. Recovery must give the
// stop a canceller again; a started ProviderTask Run (send outcome unknown) is not swept.
it('recovery re-ensures the canceller of a never-started daily Run after its reconcile Job exhausts',async()=>{
 await seedProvider();await seedCapture('2026-09-13T10:00:00Z');const intent=await request('2026-09-13');
 let calls=0;__setProviderHttpClientForTests({fetch:async()=>{calls++;return openAiChatResponse({choices:[],model:'test-model',usage:{}});}});
 __setAuthIdentityForTests({spaceId:SPACE,userId:OWNER});
 const app=buildModuleServer(config(),[systemActionsModule,runsModule]);
 let stage:'before'|'marked'|'committed'|'lost'='before';
 const original=pg.Client.prototype.query;
 type Query=(this:pg.Client,...args:unknown[])=>Promise<unknown>;
 // Lose the stop's post-commit settle at its first read, as a request process ending there would.
 const spy=vi.spyOn(pg.Client.prototype,'query').mockImplementation(function(this:pg.Client,...args:unknown[]){
  const sql=typeof args[0]==='string'?args[0]:'';
  if(!args.some(arg=>typeof arg==='function')){
   if(stage==='before'&&sql.includes("SET status = 'cancelling'"))stage='marked';
   else if(stage==='marked'&&sql==='COMMIT')stage='committed';
   else if(stage==='committed'&&sql.startsWith('SELECT p.id,p.space_id FROM proposals p')){stage='lost';return Promise.reject(new Error('stop settle lost'));}
  }
  return (original as unknown as Query).apply(this,args);
 } as typeof original);
 const queue=new PgJobQueueRepository(db.pool, settleRunBehindJob),runs=new PgRunRepository(db.pool);
 const reconcileJobs=async()=>(await db.pool.query<{status:string}>('SELECT status FROM jobs WHERE job_type=$1 AND payload_json->>\'run_id\'=$2 ORDER BY created_at,id',[RUN_CANCELLATION_RECONCILE_JOB,intent.run_id])).rows.map(row=>row.status);
 const runStatus=async(id:string)=>(await db.pool.query<{status:string}>('SELECT status FROM runs WHERE id=$1',[id])).rows[0]?.status;
 try{
  await app.ready();
  const stopped=await app.inject({method:'POST',url:'/api/v1/actions/run.stop',headers:{'idempotency-key':randomUUID()},payload:{run_id:intent.run_id}});
  expect(stopped.statusCode,stopped.body).toBe(200);expect(stage).toBe('lost');
  spy.mockRestore();
  expect(await runStatus(intent.run_id)).toBe('cancelling');expect(await reconcileJobs()).toEqual(['pending']);
  // The domain Job ends under the active canceller, leaving it the Run.
  expect(await worker().processOne()).toEqual({status:'skipped',job_id:intent.job_id});
  expect((await queue.getJob(intent.job_id))?.status).toBe('failed');
  // The canceller's last attempt is lost mid-run; canonical reclaim exhausts it.
  await db.pool.query(`UPDATE jobs SET status='running',claimed_by='lost-canceller',claimed_at=now()-interval '1 hour',started_at=now()-interval '1 hour',
    attempts=max_attempts,heartbeat_at=now()-interval '1 hour',updated_at=now()-interval '1 hour' WHERE job_type=$1`,[RUN_CANCELLATION_RECONCILE_JOB]);
  expect((await queue.reclaimStuckJobs(600)).exhausted_jobs.map(job=>job.job_type)).toEqual([RUN_CANCELLATION_RECONCILE_JOB]);
  expect(await reconcileJobs()).toEqual(['failed']);
  expect(await runStatus(intent.run_id)).toBe('cancelling');expect(await runs.cancellationOwnsRun(SPACE,intent.run_id)).toBe(false);
  // A started ProviderTask Run whose stop lost its canceller is outside this sweep.
  await seedCapture('2026-09-14T10:00:00Z');const started=await request('2026-09-14');
  expect(await runs.startQueuedProviderTaskRun({run_id:started.run_id,space_id:SPACE,provider_id:PROVIDER,control_id:randomUUID(),delivery_id:randomUUID(),invocation_snapshot_id:randomUUID()})).toBe(true);
  expect(await runs.markRunCancelling({run_id:started.run_id,space_id:SPACE,requested_at:new Date().toISOString()})).toBeTruthy();
  const recoveryConfig=runtimeConfig(config());
  const recovery=new RunRecoveryService(recoveryConfig,runs);
  await recovery.recover();await recovery.recover();
  expect(await reconcileJobs()).toEqual(['failed','pending']);
  expect((await db.pool.query('SELECT 1 FROM jobs WHERE job_type=$1 AND payload_json->>\'run_id\'=$2',[RUN_CANCELLATION_RECONCILE_JOB,started.run_id])).rows).toEqual([]);
  expect(await runs.cancellationOwnsRun(SPACE,intent.run_id)).toBe(true);
  const registry=new JobHandlerRegistry();registerAgentRunHandler(registry,recoveryConfig, settleRunBehindJob);
  const canceller=new JobWorker(queue,registry,'daily-cancel-worker',[RUN_CANCELLATION_RECONCILE_JOB]);
  expect(await canceller.processOne()).toMatchObject({status:'completed'});
  const run=(await db.pool.query<{status:string;error_json:{error_code?:string}}>('SELECT status,error_json FROM runs WHERE id=$1',[intent.run_id])).rows[0];
  expect({status:run?.status,code:run?.error_json.error_code}).toEqual({status:'cancelled',code:'run_cancelled'});
  expect(await reconcileJobs()).toEqual(['failed','completed']);
  // Nothing replays the report: its Job stays failed, no provider send, no outputs.
  expect(await dailyJobStatuses()).toEqual(['failed','pending']);
  expect(calls).toBe(0);expect(await countRows('artifacts')).toBe(0);expect(await countRows('proposals')).toBe(0);
  expect(await runStatus(started.run_id)).toBe('cancelling');
 }finally{spy.mockRestore();await app.close();}
});
// Review follow-up: a formal run.stop lands while a started daily Run's one send is in
// flight, its post-commit settle is lost, the daily Job ends under the canceller, and
// the canceller exhausts. The cancellation sweep leaves a started ProviderTask Run; the
// existing stale-preparation step settles it once started_at passes its horizon. The
// resend gate reads only the Job's effect markers, so nothing repeats the provider I/O.
it('a stopped daily Run that already sent is closed by stale preparation after its canceller exhausts and is never resent',async()=>{
 await seedProvider();await seedCapture('2026-09-15T10:00:00Z');const intent=await request('2026-09-15');
 __setAuthIdentityForTests({spaceId:SPACE,userId:OWNER});
 const app=buildModuleServer(config(),[systemActionsModule,runsModule]);
 let stage:'before'|'marked'|'committed'|'lost'='before';
 const original=pg.Client.prototype.query;
 type Query=(this:pg.Client,...args:unknown[])=>Promise<unknown>;
 // Lose the stop's post-commit settle at its first read, as a request process ending there would.
 const spy=vi.spyOn(pg.Client.prototype,'query').mockImplementation(function(this:pg.Client,...args:unknown[]){
  const sql=typeof args[0]==='string'?args[0]:'';
  if(!args.some(arg=>typeof arg==='function')){
   if(stage==='before'&&sql.includes("SET status = 'cancelling'"))stage='marked';
   else if(stage==='marked'&&sql==='COMMIT')stage='committed';
   else if(stage==='committed'&&sql.startsWith('SELECT p.id,p.space_id FROM proposals p')){stage='lost';return Promise.reject(new Error('stop settle lost'));}
  }
  return (original as unknown as Query).apply(this,args);
 } as typeof original);
 // The fake transport holds the one send open; the stop is a separate request from
 // the test's own context (not the worker's Job effect context) and commits first.
 let calls=0,answer!:()=>void;const answered=new Promise<void>(resolve=>{answer=resolve;});
 __setProviderHttpClientForTests({fetch:async()=>{
  calls++;await answered;
  return openAiChatResponse({choices:[{message:{content:JSON.stringify({report_title:'Day',overview:'Must not persist'})}}],model:'test-model',usage:{}});
 }});
 const queue=new PgJobQueueRepository(db.pool, settleRunBehindJob),runs=new PgRunRepository(db.pool);
 const reconcileJobs=async()=>(await db.pool.query<{status:string}>('SELECT status FROM jobs WHERE job_type=$1 AND payload_json->>\'run_id\'=$2 ORDER BY created_at,id',[RUN_CANCELLATION_RECONCILE_JOB,intent.run_id])).rows.map(row=>row.status);
 const runRow=async()=>(await db.pool.query<{status:string;started_at:Date|null;ended_at:Date|null;provider_task_delivery_id:string|null;error_json:{error_code?:string}}>('SELECT status,started_at,ended_at,provider_task_delivery_id,error_json FROM runs WHERE id=$1',[intent.run_id])).rows[0]!;
 const sent={source_dispatch:'started',daily_report_send_admitted:true,effect_started:true};
 let processing:ReturnType<typeof startRacing<Awaited<ReturnType<JobWorker['processOne']>>>>|undefined;
 try{
  await app.ready();
  processing=startRacing(worker().processOne());
  await vi.waitUntil(()=>calls>0,{timeout:10_000,interval:20});
  const stopped=await app.inject({method:'POST',url:'/api/v1/actions/run.stop',headers:{'idempotency-key':randomUUID()},payload:{run_id:intent.run_id}});
  expect(stopped.statusCode,stopped.body).toBe(200);expect(stage).toBe('lost');
  spy.mockRestore();
  answer();await processing.outcome;
  expect(calls).toBe(1);
  // The send happened; its settlement met the committed stop, so the Job failed with
  // its send markers and no retry-safe mark, and left the owned Run to its canceller.
  const job=await queue.getJob(intent.job_id);
  expect(job?.status).toBe('failed');expect(job?.result_json).toEqual(sent);
  let run=await runRow();
  expect({status:run.status,started:run.started_at!==null,delivery:run.provider_task_delivery_id!==null}).toEqual({status:'cancelling',started:true,delivery:true});
  expect(await reconcileJobs()).toEqual(['pending']);expect(await runs.cancellationOwnsRun(SPACE,intent.run_id)).toBe(true);
  // The canceller's last attempt is lost mid-run; canonical reclaim exhausts it.
  await db.pool.query(`UPDATE jobs SET status='running',claimed_by='lost-canceller',claimed_at=now()-interval '1 hour',started_at=now()-interval '1 hour',
    attempts=max_attempts,heartbeat_at=now()-interval '1 hour',updated_at=now()-interval '1 hour' WHERE job_type=$1`,[RUN_CANCELLATION_RECONCILE_JOB]);
  expect((await queue.reclaimStuckJobs(600)).exhausted_jobs.map(row=>row.job_type)).toEqual([RUN_CANCELLATION_RECONCILE_JOB]);
  expect(await runs.cancellationOwnsRun(SPACE,intent.run_id)).toBe(false);
  // Inside the stale horizon nothing settles it and no canceller is re-ensured.
  const recovery=new RunRecoveryService(runtimeConfig(config()),runs);
  await recovery.recover();
  expect((await runRow()).status).toBe('cancelling');expect(await reconcileJobs()).toEqual(['failed']);
  // Past the horizon, stale preparation (no Host launch recorded) settles the stop.
  await db.pool.query("UPDATE runs SET started_at=started_at-interval '2 hours' WHERE id=$1",[intent.run_id]);
  await recovery.recover();
  run=await runRow();
  expect({status:run.status,code:run.error_json.error_code,ended:run.ended_at!==null}).toEqual({status:'cancelled',code:'cancelled',ended:true});
  expect(await reconcileJobs()).toEqual(['failed']);
  await recovery.recover();expect((await runRow()).status).toBe('cancelled');
  // The Job and its markers are untouched; a fresh request for the day is refused
  // as outcome-unknown, so no new Job, Run or provider call appears.
  expect(await queue.getJob(intent.job_id)).toMatchObject({status:'failed',result_json:sent});
  await expect(request('2026-09-15')).rejects.toMatchObject({statusCode:409,responseBody:{code:'daily_report_outcome_unknown',status:'failed'}});
  expect(await dailyJobStatuses()).toEqual(['failed']);expect(await worker().processOne()).toEqual({status:'idle'});
  expect((await db.pool.query("SELECT count(*)::int AS n FROM runs WHERE space_id=$1 AND execution_kind='provider_task'",[SPACE])).rows[0].n).toBe(1);
  expect(calls).toBe(1);expect(await countRows('artifacts')).toBe(0);expect(await countRows('proposals')).toBe(0);
 }finally{spy.mockRestore();answer();await processing?.done;await app.close();}
});
