import { runtimeConfig } from "./support/runtimeConfig.js";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { InquiryThreadService } from "../src/modules/inquiry/threadService.js";
import { JobDeferredError, type JobEnvelopeForHandler } from "../src/modules/jobs/handlerRegistry.js";
import { registerProjectResearchExecutionHandlers } from "../src/modules/projectResearch/executionRegistration.js";
import { ProjectResearchOrchestrator } from "../src/modules/projectResearch/orchestrator.js";
import { RESEARCH_PIPELINE_START_JOB, ResearchAcquisitionPipelineRunner } from "../src/modules/projectResearch/pipeline/researchAcquisitionPipelineJob.js";
import { ResearchAcquisitionService } from "../src/modules/projectResearch/pipeline/researchAcquisitionService.js";
import { RESEARCH_OPERATION_FAILURE_NOTIFY_JOB } from "../src/modules/projectResearch/pipeline/researchOperationFailureNotifyJob.js";
import { __setQuestionRefineInvokerForTests } from "../src/modules/projectResearch/questionRefineService.js";
import { syncBuiltinPrompts } from "../src/modules/prompts/builtins.js";
import { HttpError, type SpaceUserIdentity } from "../src/modules/routeUtils/common.js";
import { seedAgentWithVersion, seedServerHost, seedSpaceMember, seedSpaceOwnerProject, seedRoomManager } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { SCREENING_AUTO_CONTINUE_CORPUS_LIMIT } from "../src/modules/projectResearch/researchCheckpointPolicy.js";
import { offerEarlierHistoryExtension } from "../src/modules/projectResearch/researchHistoryExtendOffer.js";
import { ARXIV_HISTORY_FLOOR } from "../src/modules/sources/sourceBackfillStrategy.js";

// Files share a worker: an identity or invoker left in a module-level
// seam would leak into whichever file runs next.
afterAll(() => {
  __setQuestionRefineInvokerForTests(null);
});

describe("researchAcquisitionPipelineDb", () => {
  const CATALOG_ROOT = resolve(process.cwd(), "..", "catalog");

  // Real-Postgres coverage for the background pipeline behind
  // `research.start_acquisition`:
  // bare accepted Thread -> a running Operation, with the FINER-assessment
  // gate and the Room continuation events. Only the live LLM (question
  // assessment) and live multi-provider search (query evaluation) are faked —
  // everything else runs against real Postgres exactly as production does.

  const SPACE = "31111111-1111-4111-8111-111111111111";
  const OWNER = "3aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const PROJECT = "35555555-5555-4555-8555-555555555555";
  const AGENT = "39999999-9999-4999-8999-999999999999";
  const AGENT_VERSION = "39999999-9999-4999-8999-999999999998";
  const PROVIDER = "39999999-9999-4999-8999-999999999997";
  const ROOM = "37777777-7777-4777-8777-777777777777";
  const SESSION = "38888888-8888-4888-8888-888888888888";
  const SERVER_HOST = "39999999-9999-4999-8999-999999999995";

  let config: ReturnType<typeof loadConfig> | undefined;

  const db = useTestDatabase(`${import.meta.filename}#researchAcquisitionPipelineDb`, { max: 5 });

  beforeAll(async () => {
    if (!db.available) return;
    registerProjectResearchExecutionHandlers();
    config = runtimeConfig(loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: "/tmp/rainver-research-acquisition-pipeline-test" }));
  });

  beforeEach(async () => {
    __setQuestionRefineInvokerForTests(null);
    if (!db.available) return;
    await resetTables(
      db.pool,
      ["messages", "sessions", "room_user_members", "rooms", "jobs", "project_research_reports", "project_research_checkpoints", "research_query_strategies", "project_research_context_versions", "project_research_question_assessment_sessions", "project_operations", "project_research_workflows", "artifacts", "project_members", "projects", "agent_runtime_profiles", "space_memberships", "hosts", "machines", "users", "spaces", "source_channels", "source_connections", "source_provider_connectors", "source_providers", "source_connectors"],
      { cascade: true },
    );
    const { now } = await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: OWNER, project: PROJECT });
    await seedAgentWithVersion(db.pool, { agent: AGENT, version: AGENT_VERSION, space: SPACE, owner: OWNER, seedDefaultRuntimeProfile: false, now });
    await seedServerHost(db.pool, {
      id: SERVER_HOST,
      now,
      installations: {
        opencode: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, options: null, health_check_protocol: "acp" }],
      },
    });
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
    await db.pool.query(
      `INSERT INTO agent_runtime_profiles (
         id, space_id, agent_id, execution_host_id, workspace_mode, runtime_installation,
         name, runtime_key, backend_mode, model_provider_id, model_name,
         runtime_config_json, runtime_policy_json, enabled, is_default, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, 'managed', 'managed:1.0.0', 'Default', 'opencode',
         'model_provider', $5, 'test-model', '{}'::jsonb, '{}'::jsonb, true, true, $6, $6
       )`,
      [randomUUID(), SPACE, AGENT, SERVER_HOST, PROVIDER, now],
    );
    await syncBuiltinPrompts(db.pool, CATALOG_ROOT);
    for (const providerKey of ["arxiv", "openalex"]) {
      const connectorId = randomUUID();
      const mappingId = randomUUID();
      await db.pool.query(
        `INSERT INTO source_connectors (id, connector_key, display_name, connector_type, ingestion_mode, status, capabilities_json, created_at, updated_at)
         VALUES ($1,$2,$2,'external_feed','pull','active','{}'::jsonb,$3,$3)`,
        [connectorId, `${providerKey}_api`, now],
      );
      await db.pool.query(
        `INSERT INTO source_providers (id, provider_key, display_name, provider_kind, category, status, capabilities_json, created_at, updated_at)
         VALUES ($1,$2,$2,'named','academic','active','{}'::jsonb,$3,$3)`,
        [connectorId, providerKey, now],
      );
      await db.pool.query(
        `INSERT INTO source_provider_connectors (id, provider_id, connector_id, status, priority, capabilities_json, created_at, updated_at)
         VALUES ($1,$2,$3,'active',0,'{}'::jsonb,$4,$4)`,
        [mappingId, connectorId, connectorId, now],
      );
    }
    await db.pool.query(
      `INSERT INTO rooms (id, space_id, project_id, created_by_user_id, title, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'Room','active',$5,$5)`,
      [ROOM, SPACE, PROJECT, OWNER, now],
    );
    await db.pool.query(
      `INSERT INTO sessions (id, space_id, room_id, project_id, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'active',$5,$5)`,
      [SESSION, SPACE, ROOM, PROJECT, now],
    );
    await db.pool.query(
      `INSERT INTO room_user_members (id, space_id, room_id, user_id, role, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'member','active',$5,$5)`,
      [randomUUID(), SPACE, ROOM, OWNER, now],
    );
    await seedRoomManager(db.pool, { space: SPACE, room: ROOM, agent: AGENT, now });
  });

  const identity: SpaceUserIdentity = { spaceId: SPACE, userId: OWNER };

  function passingAssessmentInvoker() {
    return async (input: { messages: Array<{ content: string }> }) => {
      const lastMessage = JSON.parse(input.messages[input.messages.length - 1]!.content) as { candidate_research_question: string };
      return {
        reply: "Assessed.",
        recommended_question: lastMessage.candidate_research_question,
        assessment: { answerable: true, finer: { feasible: 4, interesting: 4, novel: 3, ethical: 5, relevant: 5 }, issues: [] },
        suggested_questions: [lastMessage.candidate_research_question],
        sub_questions: [],
        scope: { in: [], out: [] },
        clarifying_questions: [],
      };
    };
  }

  /** What assessment does in production: it rewrites the question it plans
   *  queries from — here, translating it — while the Thread keeps its own
   *  statement. */
  function refiningAssessmentInvoker() {
    return async () => ({
      reply: "Assessed.",
      recommended_question: "How should agent memory systems be classified along axes such as short-term versus long-term?",
      assessment: { answerable: true, finer: { feasible: 4, interesting: 4, novel: 3, ethical: 5, relevant: 5 }, issues: [] },
      suggested_questions: ["How should agent memory systems be classified along axes such as short-term versus long-term?"],
      sub_questions: [],
      scope: { in: [], out: [] },
      clarifying_questions: [],
    });
  }

  function failingAssessmentInvoker() {
    return async (input: { messages: Array<{ content: string }> }) => {
      const lastMessage = JSON.parse(input.messages[input.messages.length - 1]!.content) as { candidate_research_question: string };
      return {
        reply: "Assessed.",
        recommended_question: lastMessage.candidate_research_question,
        assessment: { answerable: true, finer: { feasible: 1, interesting: 1, novel: 1, ethical: 1, relevant: 1 }, issues: ["Too broad to answer."] },
        suggested_questions: [lastMessage.candidate_research_question],
        sub_questions: [],
        scope: { in: [], out: [] },
        clarifying_questions: [],
      };
    };
  }

  const FAKE_QUERY_DEPENDENCIES = {
    intentPlanner: {
      plan: async () => ({
        schema_version: "research_semantic_query.v1" as const,
        core: [{ value: "agent memory", synonyms: [], weight: 1 }],
        expansions: [
          { value: "persistent memory", synonyms: [], weight: 0.7 },
          { value: "long-term context", synonyms: [], weight: 0.6 },
        ],
        qualifiers: [{ value: "evaluation", synonyms: [], weight: 0.8 }],
        exclusions: [],
        time_window: null,
      }),
    },
    previewGateway: {
      preview: async () => ({ providerHitCount: 50, accessibleHitCount: 50, candidates: [] }),
    },
  };

  function envelopeFor(job: { id: string; payload_json: Record<string, unknown> }): JobEnvelopeForHandler {
    return {
      job_id: job.id,
      space_id: SPACE,
      user_id: OWNER,
      job_type: RESEARCH_PIPELINE_START_JOB,
      attempts: 0,
      max_attempts: 3,
      worker_id: "test-worker",
      payload: job.payload_json,
    };
  }

  /** A job as queue admission enqueues it: bound to its Operation and preparation context. */
  async function makeJob(threadId: string, input: { originGroupId?: string } = {}): Promise<JobEnvelopeForHandler> {
    const admission = await new ResearchAcquisitionService(db.pool).startAcquisition(identity, PROJECT, {
      threadId, requestKey: randomUUID(), originRoomId: ROOM, originSessionId: SESSION, ...input,
    });
    const job = (await db.pool.query(`SELECT id,payload_json FROM jobs WHERE job_type=$1 AND payload_json->>'operation_id'=$2`, [RESEARCH_PIPELINE_START_JOB, admission.operation_id])).rows[0];
    return envelopeFor(job);
  }

  describe("ResearchAcquisitionPipelineRunner (real Postgres)", () => {
    // The Room-message assertion (one posted `research_pipeline_outcome` continuation) is covered
    // separately in researchAcquisitionContinuation.test.ts, which exercises
    // `registerResearchAcquisitionContinuation`'s handlers directly — full
    // Room message dispatch additionally requires a working conversation
    // backend (agent runtime profile + credential eligibility), a Room-module
    // prerequisite this fixture does not attempt to reproduce; `postOutcome`'s
    // try/catch swallowing that failure without disturbing the pipeline result
    // is exercised implicitly by every test below succeeding despite it.
    it("continues the exact Operation and originating Step admitted by the queue command",async()=>{
      if(!db.available)return;
      const thread=await new InquiryThreadService(db.pool).createThread(identity,PROJECT,{kind:"question",statement:"What drives reliability?"});
      const admission=await new ResearchAcquisitionService(db.pool).startAcquisition(identity,PROJECT,{threadId:String(thread.id),requestKey:"same-logical-call",originRoomId:null,originSessionId:null});
      expect(admission.operation_id).toBeTruthy();
      const before=(await db.pool.query(`SELECT research_step_id,research_call_json FROM project_operations WHERE id=$1`,[admission.operation_id])).rows[0];
      const job=(await db.pool.query(`SELECT id,payload_json FROM jobs WHERE job_type=$1 AND payload_json->>'operation_id'=$2`,[RESEARCH_PIPELINE_START_JOB,admission.operation_id])).rows[0];
      const runner=new ResearchAcquisitionPipelineRunner(db.pool,config!,{adaptiveQueryDependencies:FAKE_QUERY_DEPENDENCIES});
      const envelope=envelopeFor(job);
      expect(await runner.run(envelope)).toMatchObject({status:"started",operation_id:admission.operation_id});
      expect(await runner.run(envelope)).toMatchObject({status:"started",operation_id:admission.operation_id});
      const after=(await db.pool.query(`SELECT research_step_id,research_call_json FROM project_operations WHERE id=$1`,[admission.operation_id])).rows[0];
      expect(after).toEqual(before);
      expect((await db.pool.query(`SELECT count(*)::int AS n FROM project_operations WHERE project_id=$1`,[PROJECT])).rows[0].n).toBe(1);
    });
    it("reports an admitted acquisition as started when the worker stopped before saving its outcome",async()=>{
      if(!db.available)return;
      const thread=await new InquiryThreadService(db.pool).createThread(identity,PROJECT,{kind:"question",statement:"What stops imports?"});
      const admission=await new ResearchAcquisitionService(db.pool).startAcquisition(identity,PROJECT,{threadId:String(thread.id),requestKey:"crash-window",originRoomId:null,originSessionId:null});
      const job=(await db.pool.query(`SELECT id,payload_json FROM jobs WHERE job_type=$1 AND payload_json->>'operation_id'=$2`,[RESEARCH_PIPELINE_START_JOB,admission.operation_id])).rows[0];
      const runner=new ResearchAcquisitionPipelineRunner(db.pool,config!,{adaptiveQueryDependencies:FAKE_QUERY_DEPENDENCIES});
      const envelope=envelopeFor(job);
      expect(await runner.run(envelope)).toMatchObject({status:"started",operation_id:admission.operation_id});
      // Admission committed, but the durable outcome was never written.
      await db.pool.query(`UPDATE jobs SET payload_json=payload_json-'pipeline_outcome' WHERE id=$1`,[job.id]);
      expect(await runner.run(envelope)).toMatchObject({status:"started",operation_id:admission.operation_id});
      expect((await db.pool.query(`SELECT status FROM project_operations WHERE id=$1`,[admission.operation_id])).rows[0].status).toBe("active");
    });
    it("runs a bare accepted Thread through to a running Operation, Room-linked in progress_json", async () => {
      if (!db.available) return;
      __setQuestionRefineInvokerForTests(passingAssessmentInvoker());
      const thread = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, {
        kind: "question",
        statement: "How should agents remember across sessions?",
      });

      const runner = new ResearchAcquisitionPipelineRunner(db.pool, config!, { adaptiveQueryDependencies: FAKE_QUERY_DEPENDENCIES });
      const result = await runner.run(await makeJob(String(thread.id), { originGroupId: "group-1" }));
      expect(result).toMatchObject({ status: "started", thread_id: String(thread.id) });
      const operationId = (result as { operation_id: string }).operation_id;

      const operation = await db.pool.query<{ status: string; progress_json: Record<string, unknown> }>(
        `SELECT status, progress_json FROM project_operations WHERE id=$1 AND space_id=$2`,
        [operationId, SPACE],
      );
      expect(operation.rows[0]!.status).toBe("active");
      expect(operation.rows[0]!.progress_json).toMatchObject({ origin_room_id: ROOM, origin_session_id: SESSION, origin_group_id: "group-1" });

      // The acquisition is bounded before it runs, and says so. Do not walk
      // a source's whole history. Every document would go through an LLM
      // classification with no confirmation and nothing on screen. The walk
      // is newest-first and the budget is operation-wide, so the cap buys
      // the most recent N items.
      expect(operation.rows[0]!.progress_json).toMatchObject({
        history: { max_items: SCREENING_AUTO_CONTINUE_CORPUS_LIMIT },
      });
      expect(result).toMatchObject({ screening_cap: SCREENING_AUTO_CONTINUE_CORPUS_LIMIT });
    });

    it("starts when assessment rephrased the question, keeping the Thread's own statement authoritative", async () => {
      if (!db.available) return;
      // Assessment rewriting the question is the pipeline working, not drift.
      // Do not compare the strategy's text with the Thread's. That would
      // reject the pipeline's own output, so `research.start_acquisition`
      // could never start once a single word changed. Provenance decides — the
      // strategy came from an assessment of this Thread.
      __setQuestionRefineInvokerForTests(refiningAssessmentInvoker());
      const statement = "agent memory 应该按什么维度分类？";
      const thread = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, { kind: "question", statement });

      const runner = new ResearchAcquisitionPipelineRunner(db.pool, config!, { adaptiveQueryDependencies: FAKE_QUERY_DEPENDENCIES });
      const result = await runner.run(await makeJob(String(thread.id)));
      expect(result).toMatchObject({ status: "started", thread_id: String(thread.id) });

      const operation = await db.pool.query<{ status: string; progress_json: Record<string, unknown> }>(
        `SELECT status, progress_json FROM project_operations WHERE id=$1 AND space_id=$2`,
        [(result as { operation_id: string }).operation_id, SPACE],
      );
      expect(operation.rows[0]!.status).toBe("active");
      // The Question a person reads stays the Thread's own, not the rewrite.
      expect(JSON.stringify(operation.rows[0]!.progress_json)).toContain(statement);
    });

    it("treats FINER as optional Frame advice rather than a hard gate on an accepted problem",async()=>{
      if(!db.available)return;
      __setQuestionRefineInvokerForTests(failingAssessmentInvoker());
      const thread=await new InquiryThreadService(db.pool).createThread(identity,PROJECT,{kind:"question",statement:"What drives reliability?"});
      const runner=new ResearchAcquisitionPipelineRunner(db.pool,config!,{adaptiveQueryDependencies:FAKE_QUERY_DEPENDENCIES});
      const result=await runner.run(await makeJob(String(thread.id)));
      expect(result).toMatchObject({status:"started",thread_id:thread.id});
      const contexts=await db.pool.query(`SELECT assessment_json FROM project_research_context_versions WHERE project_id=$1`,[PROJECT]);
      expect(contexts.rows.some(r=>r.assessment_json.finer_evaluated===false)).toBe(true);
    });

    it("keeps its first outcome while a busy Room turn defers the report, instead of running the pipeline again", async () => {
      if (!db.available) return;
      __setQuestionRefineInvokerForTests(failingAssessmentInvoker());
      const thread = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, {
        kind: "question",
        statement: "Tell me everything about everything.",
      });
      const job = await makeJob(String(thread.id));
      await db.pool.query(`UPDATE jobs SET status='running',attempts=1 WHERE id=$1`, [job.job_id]);
      // An Agent's chat turn still holds the Room conversation.
      const turn = randomUUID();
      await db.pool.query(
        `INSERT INTO runs (id, space_id, agent_id, agent_version_id, session_id, run_type, trigger_origin, status, mode,
                           owner_user_id, visibility, created_at, updated_at, execution_kind, model_override_json)
         VALUES ($1,$2,$3,$4,$5,'agent','manual','queued','live',$6,'space_shared',now(),now(),'agent',
                 '{"chat_turn":{"schema_version":"chat_turn.v1"}}'::jsonb)`,
        [turn, SPACE, AGENT, AGENT_VERSION, SESSION, OWNER],
      );
      const runner = new ResearchAcquisitionPipelineRunner(db.pool, config!, { adaptiveQueryDependencies: FAKE_QUERY_DEPENDENCIES });
      await expect(runner.run(job)).rejects.toBeInstanceOf(JobDeferredError);

      // The worker runs the deferred job again from its stored payload.
      const stored = await db.pool.query<{ payload_json: Record<string, unknown> }>(`SELECT payload_json FROM jobs WHERE id=$1`, [job.job_id]);
      await expect(runner.run({ ...job, payload: stored.rows[0]!.payload_json })).rejects.toBeInstanceOf(JobDeferredError);

      const attempts = await db.pool.query(
        `SELECT id FROM project_operations WHERE space_id=$1 AND project_id=$2 AND kind='research'`,
        [SPACE, PROJECT],
      );
      expect(attempts.rows).toHaveLength(1);
    });

    // Advance-to-done idempotency: a second, identical invocation reuses the
    // already-materialized strategy (resolveStrategy's reuse query) and then
    // coalesces onto the same Operation via startInitialIntake's own
    // idempotency-key fingerprint match — not a 409 conflict. The 409/
    // "already active" stage_failed path this pipeline also handles is for a
    // *different* concurrent start on the same Thread (different strategy/
    // fingerprint), not a verbatim repeat.
    it("is idempotent: a second identical run coalesces onto the same Operation instead of duplicating it", async () => {
      if (!db.available) return;
      __setQuestionRefineInvokerForTests(passingAssessmentInvoker());
      const thread = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, {
        kind: "question",
        statement: "What drives agent reliability?",
      });
      const runner = new ResearchAcquisitionPipelineRunner(db.pool, config!, { adaptiveQueryDependencies: FAKE_QUERY_DEPENDENCIES });
      const job=await makeJob(String(thread.id));
      const first = await runner.run(job);
      expect(first).toMatchObject({ status: "started" });

      const second = await runner.run(job);
      expect(second).toMatchObject({ status: "started", operation_id: (first as { operation_id: string }).operation_id });

      const operations = await db.pool.query(`SELECT id FROM project_operations WHERE space_id=$1 AND project_id=$2 AND kind='research'`, [SPACE, PROJECT]);
      expect(operations.rows).toHaveLength(1);

      const strategies = await db.pool.query(`SELECT id FROM research_query_strategies WHERE space_id=$1 AND project_id=$2`, [SPACE, PROJECT]);
      expect(strategies.rows).toHaveLength(1);
    });

    // `failOperation` can run inside a `WorkflowExecutionService` SAVEPOINT that gets rolled back on
    // rethrow, so `notifyRoomOfOperationFailure` must enqueue its Room
    // notification through the same `Queryable` `failOperation` is already
    // using (sharing its commit/rollback fate) rather than posting the Room
    // message directly through an independent connection. This test exercises
    // `decideCheckpoint`'s "rejected" path — a real, public `failOperation`
    // call site — and asserts the state write and the notify-job enqueue
    // land together.
    it("failOperation enqueues the Room failure-notify job atomically with the operation's failed state (checkpoint rejected)", async () => {
      if (!db.available) return;
      __setQuestionRefineInvokerForTests(passingAssessmentInvoker());
      const thread = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, {
        kind: "question",
        statement: "Does checkpoint rejection notify the Room atomically?",
      });
      const runner = new ResearchAcquisitionPipelineRunner(db.pool, config!, { adaptiveQueryDependencies: FAKE_QUERY_DEPENDENCIES });
      const started = await runner.run(await makeJob(String(thread.id)));
      expect(started).toMatchObject({ status: "started" });
      const operationId = (started as { operation_id: string }).operation_id;

      const operationRow = await db.pool.query<{ progress_json: { workflow_id: string } }>(
        `SELECT progress_json FROM project_operations WHERE id=$1 AND space_id=$2`,
        [operationId, SPACE],
      );
      const workflowId = operationRow.rows[0]!.progress_json.workflow_id;
      const checkpointId = randomUUID();
      const now = new Date().toISOString();
      await db.pool.query(
        `INSERT INTO project_research_checkpoints (
           id, space_id, project_id, workflow_id, stage_key, checkpoint_type, status,
           machine_result_json, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,'screening','screening_gate','pending',$5::jsonb,$6,$6)`,
        [checkpointId, SPACE, PROJECT, workflowId, JSON.stringify({ operation_id: operationId }), now],
      );

      const orchestrator = new ProjectResearchOrchestrator(db.pool, config!);
      await orchestrator.decideCheckpoint(identity, PROJECT, workflowId, checkpointId, { decision: "rejected" });

      const operationAfter = await db.pool.query<{ status: string }>(
        `SELECT status FROM project_operations WHERE id=$1 AND space_id=$2`,
        [operationId, SPACE],
      );
      expect(operationAfter.rows[0]!.status).toBe("failed");

      const notifyJobs = await db.pool.query<{ payload_json: Record<string, unknown>; status: string }>(
        `SELECT payload_json, status FROM jobs WHERE space_id=$1 AND job_type=$2`,
        [SPACE, RESEARCH_OPERATION_FAILURE_NOTIFY_JOB],
      );
      expect(notifyJobs.rows).toHaveLength(1);
      expect(notifyJobs.rows[0]!.status).toBe("pending");
      expect(notifyJobs.rows[0]!.payload_json).toMatchObject({
        operation_id: operationId,
        room_id: ROOM,
        session_id: SESSION,
        reason: "Checkpoint rejected by user",
      });
    });
  });
});

describe("researchAcquisitionServiceDb", () => {
  // Real-Postgres coverage for the synchronous half of `research.start_acquisition`.
  // Thread validation, the
  // "already starting" idempotency guard, and the enqueued job payload shape.
  // The pipeline itself (assessment -> evaluate -> activate -> startInitialIntake)
  // is covered in researchAcquisitionPipelineDb.test.ts.

  const SPACE = "21111111-1111-4111-8111-111111111111";
  const OWNER = "2aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const PROJECT = "25555555-5555-4555-8555-555555555555";


  const db = useTestDatabase(`${import.meta.filename}#researchAcquisitionServiceDb`);

  beforeEach(async () => {
    if (!db.available) return;
    await resetTables(
      db.pool,
      ["proposals", "jobs", "project_members", "projects", "space_memberships", "users", "spaces"],
      { cascade: true },
    );
    await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: OWNER, project: PROJECT });
  });

  const identity: SpaceUserIdentity = { spaceId: SPACE, userId: OWNER };

  describe("ResearchAcquisitionService (real Postgres)", () => {
    it("rejects a thread id that is not an active Question Thread", async () => {
      if (!db.available) return;
      await expect(
        new ResearchAcquisitionService(db.pool).startAcquisition(identity, PROJECT, {
          threadId: randomUUID(),
          originRoomId: null,
          originSessionId: null,
        }),
      ).rejects.toMatchObject({ statusCode: 404 } satisfies Partial<HttpError>);
    });

    it("starts nothing for a Project viewer, or for a writer on a Thread they cannot read", async () => {
      if (!db.available) return;
      const VIEWER = "2bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const WRITER = "2ccccccc-cccc-4ccc-8ccc-cccccccccccc";
      for (const [user, role] of [[VIEWER, "viewer"], [WRITER, "member"]] as const) {
        await seedSpaceMember(db.pool, { space: SPACE, user });
        await db.pool.query(
          `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'active', now(), now())`,
          [randomUUID(), SPACE, PROJECT, user, role],
        );
      }
      const thread = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, {
        kind: "question",
        statement: "What does the owner keep to themselves?",
      });
      const service = new ResearchAcquisitionService(db.pool);
      const start = (userId: string) => service.startAcquisition({ spaceId: SPACE, userId }, PROJECT, {
        threadId: String(thread.id), originRoomId: null, originSessionId: null,
      });

      await expect(start(VIEWER)).rejects.toMatchObject({ statusCode: 403 } satisfies Partial<HttpError>);

      await db.pool.query(`UPDATE space_objects SET visibility = 'private' WHERE id = $1 AND space_id = $2`, [String(thread.id), SPACE]);
      await expect(start(WRITER)).rejects.toMatchObject({ statusCode: 404 } satisfies Partial<HttpError>);

      const jobs = await db.pool.query(`SELECT id FROM jobs WHERE space_id=$1 AND job_type=$2`, [SPACE, RESEARCH_PIPELINE_START_JOB]);
      expect(jobs.rows).toHaveLength(0);
      // The owner, who can read it, still starts it.
      await expect(start(OWNER)).resolves.toMatchObject({ status: "queued", thread_id: String(thread.id) });
    });

    it("enqueues a research_pipeline_start job carrying the Thread and Room origin", async () => {
      if (!db.available) return;
      const thread = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, {
        kind: "question",
        statement: "How should agents remember?",
      });
      const result = await new ResearchAcquisitionService(db.pool).startAcquisition(identity, PROJECT, {
        threadId: String(thread.id),
        intentNote: "test kickoff",
        originRoomId: "room-1",
        originSessionId: "session-1",
        originGroupId: "group-1",
      });
      expect(result).toMatchObject({ status: "queued", thread_id: String(thread.id) });

      const jobs = await db.pool.query<{ payload_json: Record<string, unknown>; status: string }>(
        `SELECT payload_json, status FROM jobs WHERE space_id=$1 AND job_type=$2`,
        [SPACE, RESEARCH_PIPELINE_START_JOB],
      );
      expect(jobs.rows).toHaveLength(1);
      expect(jobs.rows[0]!.status).toBe("pending");
      expect(jobs.rows[0]!.payload_json).toMatchObject({
        thread_id: String(thread.id),
        project_id: PROJECT,
        intent_note: "test kickoff",
        origin_room_id: "room-1",
        origin_session_id: "session-1",
        // An Agent's turn started it: its result is charged to that turn's container.
        origin_group_id: "group-1",
      });
    });

    it("no-ops with already_starting when a pipeline job for the Thread is already pending", async () => {
      if (!db.available) return;
      const thread = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, {
        kind: "question",
        statement: "What drives agent reliability?",
      });
      const service = new ResearchAcquisitionService(db.pool);
      const first = await service.startAcquisition(identity, PROJECT, {
        threadId: String(thread.id),
        originRoomId: null,
        originSessionId: null,
      });
      expect(first.status).toBe("queued");

      const second = await service.startAcquisition(identity, PROJECT, {
        threadId: String(thread.id),
        originRoomId: null,
        originSessionId: null,
      });
      expect(second).toMatchObject({ status: "already_starting", thread_id: String(thread.id),operation_id:first.operation_id });

      const jobs = await db.pool.query(`SELECT id FROM jobs WHERE space_id=$1 AND job_type=$2`, [SPACE, RESEARCH_PIPELINE_START_JOB]);
      expect(jobs.rows).toHaveLength(1);
    });

    // Do not enqueue without an advisory lock on the "already starting" check.
    // Two concurrent calls would both observe no active job and both enqueue
    // one, duplicating a real LLM-assessment or live-search pipeline run.
    it("serializes concurrent calls for the same Thread so only one job is enqueued", async () => {
      if (!db.available) return;
      const thread = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, {
        kind: "question",
        statement: "Does concurrent start_acquisition enqueue exactly one job?",
      });
      const service = new ResearchAcquisitionService(db.pool);
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          service.startAcquisition(identity, PROJECT, { threadId: String(thread.id), originRoomId: null, originSessionId: null }),
        ),
      );
      expect(results.filter((result) => result.status === "queued")).toHaveLength(1);
      expect(results.filter((result) => result.status === "already_starting")).toHaveLength(4);

      const jobs = await db.pool.query(`SELECT id FROM jobs WHERE space_id=$1 AND job_type=$2`, [SPACE, RESEARCH_PIPELINE_START_JOB]);
      expect(jobs.rows).toHaveLength(1);
    });
  });

  describe("earlier-history extension offer (real Postgres)", () => {
    // The other half of the bounded acquisition: the pass reads the newest N
    // matches and stops, and the history it left is offered once, as a decision
    // a person makes when it can be acted on, rather than run by default.
    const WORKFLOW_ID = "7bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const bounded = {
      history: { from: "2024-06-01T00:00:00.000Z", max_items: 200 },
      coverage_ranges: [{ from: "2024-06-01T00:00:00.000Z", to: "2026-08-27T00:00:00.000Z", operation_id: "op-1", status: "completed" }],
    };
    const offer = (progress: Record<string, unknown>) => offerEarlierHistoryExtension(db.pool!, {
      spaceId: SPACE, projectId: PROJECT, workflowId: WORKFLOW_ID, userId: OWNER, operationProgress: progress,
    });

    it("offers the history the bounded pass did not read, once", async () => {
      if (!db.available) return;
      const proposalId = await offer(bounded);
      expect(proposalId).not.toBeNull();

      const row = await db.pool.query<{ title: string; summary: string; status: string; payload_json: Record<string, unknown> }>(
        `SELECT title, summary, status, payload_json FROM proposals WHERE id=$1`,
        [proposalId],
      );
      expect(row.rows[0]).toMatchObject({ status: "pending" });
      expect(row.rows[0]!.title).toContain("2024-06-01");
      expect(row.rows[0]!.summary).toContain("200 most recent");
      expect(row.rows[0]!.payload_json).toMatchObject({
        workflow_id: WORKFLOW_ID, from: ARXIV_HISTORY_FLOOR, to: "2024-06-01T00:00:00.000Z", max_items: 200,
      });

      // A second finished pass must not ask the same question again.
      expect(await offer(bounded)).toBeNull();
      expect((await db.pool.query(`SELECT id FROM proposals WHERE proposal_type='research_history_extend'`)).rows).toHaveLength(1);
    });

    it("says nothing when there is no earlier history to read", async () => {
      if (!db.available) return;
      // Coverage already at the floor: the pass read everything there was.
      expect(await offer({
        history: { from: ARXIV_HISTORY_FLOOR, max_items: 200 },
        coverage_ranges: [{ from: ARXIV_HISTORY_FLOOR, to: "2026-08-27T00:00:00.000Z", operation_id: "op-1", status: "completed" }],
      })).toBeNull();
      // And nothing to say about a pass that recorded no coverage at all.
      expect(await offer({})).toBeNull();
      expect((await db.pool.query(`SELECT id FROM proposals WHERE proposal_type='research_history_extend'`)).rows).toHaveLength(0);
    });
  });
});
