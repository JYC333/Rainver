import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { ActionApprovalGrantService } from "../src/modules/policy/actionApprovalGrantService.js";
import { loadActionRegistry } from "../src/modules/policy/actionRegistry.js";
import { AuthorizationRequestService } from "../src/modules/policy/authorizationRequestService.js";
import { enforce } from "../src/modules/policy/service.js";
import { registerAgentRunHandler } from "../src/modules/runs/agentRunHandler.js";
import { PgRunRepository, type AgentRunRecord, type RunRecord } from "../src/modules/runs/repository.js";
import { PgRouteDecisionRepository } from "../src/modules/routing/repository.js";
import { assembleRunInputEnvelope } from "../src/modules/runs/runInputEnvelope.js";
import { buildRunToolGrants } from "../src/modules/systemActions/runToolGrants.js";
import { SystemActionDispatcher } from "../src/modules/systemActions/systemActionDispatcher.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedServerRuntimeProfile } from "./support/domainSeeds.js";
import {seedSpaceMember} from './support/domainSeeds.js';
import {buildModuleServer} from './support/moduleServer.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {policyModule} from '../src/modules/policy/index.js';
import {systemActionsModule} from '../src/modules/systemActions/index.js';

describe("runToolGrantProvisioningDb", () => {
  afterEach(()=>__setAuthIdentityForTests(null));
  // The real creation path must persist the fail-closed intersection of Run
  // capabilities, immutable AgentVersion permissions, and the System Action
  // Registry. A FakeDb cannot prove which columns the INSERT actually writes.


  const SPACE = "space-1";
  const USER = "user-1";
  const AGENT = "agent-1";
  const SERVER_HOST = "server-host-1";
  let agentVersionId = "";

  const db = useTestDatabase(`${import.meta.filename}#runToolGrantProvisioningDb`, { max: 10 });

  beforeEach(async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    await resetTables(
      db.pool,
      ["runs", "agent_runtime_profiles", "agent_versions", "agents", "space_memberships", "hosts", "machines", "spaces", "users"],
      { cascade: true },
    );
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1, 'User', 'active', $2, $2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
      [USER, now],
    );
    await db.pool.query(
      `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at) VALUES ($1, 'Space', 'team', $2, $3, $3)`,
      [SPACE, USER, now],
    );
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,'owner','active',$4,$4)`,
      [randomUUID(), SPACE, USER, now],
    );
    await db.pool.query(
      `INSERT INTO agents (id, space_id, owner_user_id, name, status, current_version_id, created_at, updated_at, visibility)
       VALUES ($1,$2,$3,'Agent','active',NULL,$4,$4,'space_shared')`,
      [AGENT, SPACE, USER, now],
    );
    agentVersionId = randomUUID();
    // The AgentVersion declares a capability ceiling and an allowed tool, so a
    // missing grant cannot be blamed on an agent that was never allowed a tool.
    await db.pool.query(
      `INSERT INTO agent_versions (
       id,
       agent_id,
       space_id,
       version_label,
       system_prompt,
       context_policy_json,
       memory_policy_json,
       capabilities_json,
       tool_permissions_json,
       risk_level,
       created_at
     ) VALUES (
       $1,
       $2,
       $3,
       'v1',
       'You are a test agent.',
       '{}'::jsonb,
       '{}'::jsonb,
       $4::jsonb,
       $5::jsonb,
       'low',
       $6
     )`,
      [
        agentVersionId,
        AGENT,
        SPACE,
        JSON.stringify(["agent.delegate"]),
        JSON.stringify({ allowed_tools: ["agent.delegate"] }),
        now,
      ],
    );
    await db.pool.query(`UPDATE agents SET current_version_id = $2 WHERE id = $1`, [AGENT, agentVersionId]);
    await seedServerRuntimeProfile(db.pool, { agent: AGENT, space: SPACE, hostId: SERVER_HOST, now });
  });

  async function readSnapshot(runId: string): Promise<unknown> {
    const result = await db.pool.query<{ permission_snapshot_json: unknown }>(
      `SELECT permission_snapshot_json FROM runs WHERE id = $1`,
      [runId],
    );
    return result.rows[0]?.permission_snapshot_json ?? null;
  }

  async function createDeniedRunForAuthorization(userId=USER) {
    const repository = new PgRunRepository(db.pool);
    const created = await repository.createQueuedRun({
      execution_kind: "agent",
      agent_id: AGENT,
      space_id: SPACE,
      user_id: userId,
      mode: "live",
      run_type: "agent",
      trigger_origin: "manual",
      prompt: "Request a bounded authorization",
      capabilities_json: ["agent.delegate"],
    });
    const now = new Date().toISOString();
    await new PgRouteDecisionRepository(db.pool).routeRun(created);
    await repository.markRunRunning({ run_id: created.id, space_id: SPACE, started_at: now });
    const policyResult = await enforce(
      { databaseUrl: db.connectionUri },
      await loadActionRegistry(),
      {
        action: "project.source.bind",
        actor_type: "agent",
        actor_id: AGENT,
        space_id: SPACE,
        resource_space_id: SPACE,
        resource_type: "projects",
        resource_id: created.id,
        run_id: created.id,
        force_record: true,
        context: {
          action_id: "project.source.propose_bind",
          surface: "managed_run_system_action_gateway",
          has_action_approval_grant: false,
        },
        metadata_json: {
          surface: "managed_run_system_action_gateway",
          action_id: "project.source.propose_bind",
        },
      },
    );
    expect(policyResult).toMatchObject({
      status: "blocked",
      decision: {
        decision: "deny",
        policy_rule_id: "managed_system_action_grant_required",
      },
    });
    const policyDecisionRecordId = policyResult.policy_decision_record_id!;

    const service = new AuthorizationRequestService(db.pool, {
      databaseUrl: db.connectionUri,
    });
    return {repository, created, now, policyDecisionRecordId, service};
  }

  async function createPendingAuthorizationRequest() {
    const fixture = await createDeniedRunForAuthorization();
    const request = await fixture.service.createFromDeniedDecision({
      spaceId: SPACE, runId: fixture.created.id, agentId: AGENT,
      policyDecisionRecordId: fixture.policyDecisionRecordId,
      reason: "Request bounded owner authorization.",
    });
    return {...fixture, request};
  }

  async function readGrantAudits(requestId: string) {
    return (await db.pool.query(
      `SELECT id, decision, metadata_json FROM policy_decision_records
       WHERE space_id=$1 AND action='policy.action_grant.create'
         AND metadata_json->>'authorization_request_id'=$2`, [SPACE, requestId],
    )).rows;
  }

  async function expectPendingWithoutEffects(requestId: string) {
    expect((await db.pool.query(
      'SELECT status,resulting_action_grant_id,decided_by_user_id,decided_at FROM authorization_requests WHERE id=$1', [requestId],
    )).rows[0]).toEqual({status:'pending', resulting_action_grant_id:null, decided_by_user_id:null, decided_at:null});
    expect((await db.pool.query('SELECT id FROM action_approval_grants WHERE space_id=$1', [SPACE])).rows).toHaveLength(0);
    expect((await db.pool.query(
      "SELECT id FROM jobs WHERE job_type='authorization_request_reconcile' AND payload_json->>'authorization_request_id'=$1", [requestId],
    )).rows).toHaveLength(0);
  }

  describe("run tool grant provisioning", () => {
    it('shares keyed authorization decisions across real REST/core entries and reauthorizes replay',async()=>{
      const {request}=await createPendingAuthorizationRequest();
      const app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[policyModule,systemActionsModule]);
      __setAuthIdentityForTests({spaceId:SPACE,userId:USER});
      const url=`/api/v1/authorization-requests/${request.id}/approve`,key=randomUUID();
      try{
        expect((await app.inject({method:'POST',url,payload:{}})).statusCode).toBe(422);
        expect((await app.inject({method:'POST',url,payload:{approved_by_user:USER},headers:{'idempotency-key':randomUUID()}})).statusCode).toBe(422);
        const first=await app.inject({method:'POST',url,payload:{},headers:{'idempotency-key':key}});expect(first.statusCode,first.body).toBe(200);
        const replay=await app.inject({method:'POST',url:'/api/v1/actions/policy.authorization_request.approve',payload:{request_id:request.id},headers:{'idempotency-key':key}});
        expect(replay.json()).toEqual(first.json());
        expect((await db.pool.query('SELECT id FROM action_approval_grants WHERE space_id=$1',[SPACE])).rows).toHaveLength(1);
        expect((await db.pool.query("SELECT id FROM jobs WHERE job_type='authorization_request_reconcile' AND payload_json->>'authorization_request_id'=$1",[request.id])).rows).toHaveLength(1);
        await db.pool.query("UPDATE space_memberships SET role='member' WHERE space_id=$1 AND user_id=$2",[SPACE,USER]);
        expect((await app.inject({method:'POST',url,payload:{},headers:{'idempotency-key':key}})).statusCode).toBe(404);
      }finally{__setAuthIdentityForTests(null);await app.close();}
    });
    it('keeps requester authority separate from the approving owner, while retaining owner rejection after requester exit',async()=>{
      const requester=randomUUID();await seedSpaceMember(db.pool,{space:SPACE,user:requester});
      const fixture=await createDeniedRunForAuthorization(requester);
      const request=await fixture.service.createFromDeniedDecision({spaceId:SPACE,runId:fixture.created.id,agentId:AGENT,policyDecisionRecordId:fixture.policyDecisionRecordId,reason:'Bounded requester permission'});
      const authorityClient=await db.pool.connect();
      try{await authorityClient.query('BEGIN');await fixture.service.authorizeDecision(authorityClient,{spaceId:SPACE,userId:USER},request.id,'approved');await authorityClient.query('ROLLBACK');}finally{authorityClient.release();}
      await db.pool.query("UPDATE space_memberships SET status='left' WHERE space_id=$1 AND user_id=$2",[SPACE,requester]);
      await expect(fixture.service.decide({spaceId:SPACE,userId:USER},request.id,'approved')).rejects.toMatchObject({statusCode:403});
      await expectPendingWithoutEffects(request.id);
      expect(await fixture.service.decide({spaceId:SPACE,userId:USER},request.id,'rejected')).toMatchObject({status:'rejected',resulting_action_grant_id:null});
    });
    it('joins a raw owner transaction and rolls back the grant, request decision and required reconcile Job together',async()=>{
      const {request,service}=await createPendingAuthorizationRequest();const client=await db.pool.connect();
      try{
        await client.query('BEGIN');await service.decideInTransaction(client,{spaceId:SPACE,userId:USER},request.id,'approved');
        expect((await client.query('SELECT id FROM action_approval_grants WHERE space_id=$1',[SPACE])).rows).toHaveLength(1);
        await client.query('ROLLBACK');
      }finally{client.release();}
      await expectPendingWithoutEffects(request.id);
    });
    it('rolls back all authorization effects on mandatory operation audit failure and recovers with the original key',async()=>{
      const {request}=await createPendingAuthorizationRequest();
      const app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[policyModule,systemActionsModule]);
      __setAuthIdentityForTests({spaceId:SPACE,userId:USER});
      await db.pool.query(`CREATE FUNCTION refuse_authorization_operation_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS(SELECT 1 FROM action_approval_grants) THEN RAISE EXCEPTION 'injected authorization audit refusal'; END IF; RETURN NEW; END $$`);
      await db.pool.query('CREATE CONSTRAINT TRIGGER refuse_authorization_operation_audit AFTER INSERT ON policy_decision_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_authorization_operation_audit()');
      const url=`/api/v1/authorization-requests/${request.id}/approve`,key=randomUUID();
      try{
        const failed=await app.inject({method:'POST',url,payload:{},headers:{'idempotency-key':key}});expect(failed.statusCode,failed.body).toBeGreaterThanOrEqual(500);
        await expectPendingWithoutEffects(request.id);
        await db.pool.query('DROP TRIGGER refuse_authorization_operation_audit ON policy_decision_records');
        const recovered=await app.inject({method:'POST',url,payload:{},headers:{'idempotency-key':key}});expect(recovered.statusCode,recovered.body).toBe(200);
      }finally{
        await db.pool.query('DROP TRIGGER IF EXISTS refuse_authorization_operation_audit ON policy_decision_records');
        await db.pool.query('DROP FUNCTION refuse_authorization_operation_audit()');
        __setAuthIdentityForTests(null);await app.close();
      }
    });
    it("persists declared and permitted agent-tool grants when a run is created", async (ctx) => {
      if (!db.available || !db.pool) return ctx.skip();
      const repository = new PgRunRepository(db.pool);

      const created = await repository.createQueuedRun({
        execution_kind: "agent",
        agent_id: AGENT,
        space_id: SPACE,
        user_id: USER,
        mode: "live",
        run_type: "agent",
        trigger_origin: "manual",
        prompt: "Coordinate with the other room member",
        capabilities_json: ["agent.delegate"],
      });

      const snapshot = await readSnapshot(created.id);
      expect(snapshot).toEqual({
        tool_grants: [
          {
            action_id: "authorization.request",
            capability_id: null,
            approval_behavior: "none",
            side_effecting: true,
          },
          {
            action_id: "agent.delegate",
            capability_id: null,
            approval_behavior: "none",
            side_effecting: true,
          },
        ],
      });
    });

    it("projects durable grants into the CLI run input envelope", async (ctx) => {
      if (!db.available || !db.pool) return ctx.skip();
      const repository = new PgRunRepository(db.pool);

      const created = await repository.createQueuedRun({
        execution_kind: "agent",
        agent_id: AGENT,
        space_id: SPACE,
        user_id: USER,
        mode: "live",
        run_type: "agent",
        trigger_origin: "manual",
        prompt: "Coordinate with the other room member",
        capabilities_json: ["agent.delegate"],
      });

      const stored = await repository.getRun(SPACE, created.id);
      expect(stored).not.toBeNull();

      const envelope = assembleRunInputEnvelope(stored as RunRecord);
      expect(envelope.tool_grants).toEqual([
        {
          action_id: "authorization.request",
          capability_id: null,
          approval_behavior: "none",
          side_effecting: true,
        },
        {
          action_id: "agent.delegate",
          capability_id: null,
          approval_behavior: "none",
          side_effecting: true,
        },
      ]);
      expect(stored?.capabilities_json).toEqual(["agent.delegate"]);
    });

    it("does not grant undeclared, unpermitted, or unknown actions", async (ctx) => {
      if (!db.available || !db.pool) return ctx.skip();
      const repository = new PgRunRepository(db.pool);

      const created = await repository.createQueuedRun({
        execution_kind: "agent",
        agent_id: AGENT,
        space_id: SPACE,
        user_id: USER,
        mode: "live",
        run_type: "agent",
        trigger_origin: "manual",
        prompt: "Use only the explicitly authorized action",
        capabilities_json: [
          "agent.delegate",
          "retrieval.search",
          "unknown.action",
        ],
      });

      expect(await readSnapshot(created.id)).toEqual({
        tool_grants: [
          {
            action_id: "authorization.request",
            capability_id: null,
            approval_behavior: "none",
            side_effecting: true,
          },
          {
            action_id: "agent.delegate",
            capability_id: null,
            approval_behavior: "none",
            side_effecting: true,
          },
        ],
      });
    });

    it("records a failed action_completed Run event when a Run calls an ungranted tool", async (ctx) => {
      if (!db.available || !db.pool) return ctx.skip();
      // The refusal never reaches the gateway, so without its own event the
      // Run carries no evidence and `governedToolDegradation` cannot see it.
      const repository = new PgRunRepository(db.pool);
      // RunEvent.actor_id is a real FK: without the Agent's actor identity the
      // best-effort append would be dropped and prove nothing.
      await db.pool.query(
        `INSERT INTO actors (id, space_id, actor_type, agent_id, display_name, status, metadata_json, created_at, updated_at)
         VALUES ($1, $2, 'agent', $1, 'Agent', 'active', '{}'::jsonb, now(), now())
         ON CONFLICT DO NOTHING`,
        [AGENT, SPACE],
      );
      const created = await repository.createQueuedRun({
        execution_kind: "agent",
        agent_id: AGENT,
        space_id: SPACE,
        user_id: USER,
        mode: "live",
        run_type: "agent",
        trigger_origin: "manual",
        prompt: "Call a tool this Run was never granted",
        capabilities_json: [],
      });
      await new PgRouteDecisionRepository(db.pool).routeRun(created);
      await repository.markRunRunning({
        run_id: created.id,
        space_id: SPACE,
        started_at: new Date().toISOString(),
      });
      const stored = await repository.getRun(SPACE, created.id);

      const dispatcher = await SystemActionDispatcher.create(
        { ...loadConfig({}), databaseUrl: db.connectionUri },
        stored as AgentRunRecord,
      );
      const result = await dispatcher.dispatch({
        id: "call-ungranted-1",
        name: "project.source.propose_bind",
        arguments_json: "{}",
      });

      expect(result.modelResult).toMatchObject({
        ok: false,
        error_code: "system_action_not_granted",
      });
      const events = await db.pool.query<{
        event_type: string;
        status: string;
        error_code: string | null;
        metadata_json: Record<string, unknown>;
      }>(
        `SELECT event_type, status, error_code, metadata_json
           FROM run_events
          WHERE run_id = $1 AND space_id = $2
          ORDER BY event_index`,
        [created.id, SPACE],
      );
      const refusal = events.rows.find((row) => row.event_type === "action_completed");
      // Exactly the shape `RunOrchestrationService.governedToolDegradation`
      // reads back: a failed `action_completed` carrying the action id.
      expect(refusal).toMatchObject({
        status: "failed",
        error_code: "system_action_not_granted",
      });
      expect(refusal?.metadata_json).toMatchObject({
        action_id: "project.source.propose_bind",
        tool_call_id: "call-ungranted-1",
        ok: false,
      });
    });

    it.each(['deny', 'require_approval'] as const)(
      'retains the %s grant policy audit after refusing authorization approval', async decision => {
        const {service, request} = await createPendingAuthorizationRequest();
        // Change only the pure policy fixture; admission, audit and rollback use real PG.
        const definition = (await loadActionRegistry()).get('policy.action_grant.create')!;
        const previous = definition.default_decision;
        try {
          definition.default_decision = decision;
          await expect(service.decide({spaceId:SPACE, userId:USER}, request.id, 'approved'))
            .rejects.toMatchObject({statusCode:403});
        } finally {
          definition.default_decision = previous;
        }
        await expectPendingWithoutEffects(request.id);
        expect(await readGrantAudits(request.id)).toEqual([
          expect.objectContaining({decision, metadata_json:expect.objectContaining({
            authorization_request_id:request.id, operation_outcome:'failed',
          })}),
        ]);
      },
    );

    it.each(['grant', 'Job'] as const)(
      'rolls back a failed %s write and restores the original policy audit id', async target => {
        const {service, request, created} = await createPendingAuthorizationRequest();
        const table = target === 'grant' ? 'action_approval_grants' : 'jobs';
        const guard = target === 'grant' ? "NEW.action_id='project.source.propose_bind'" : "NEW.job_type='authorization_request_reconcile'";
        await db.pool.query(`CREATE FUNCTION reject_authorization_effect() RETURNS trigger LANGUAGE plpgsql AS $$
          DECLARE audit_id text;
          BEGIN
            IF ${guard} THEN
              SELECT id INTO STRICT audit_id FROM policy_decision_records
                WHERE action='policy.action_grant.create' AND metadata_json->>'authorization_request_id'='${request.id}';
              RAISE EXCEPTION 'injected authorization effect failure' USING DETAIL=audit_id;
            END IF;
            RETURN NEW;
          END $$`);
        await db.pool.query(`CREATE TRIGGER reject_authorization_effect BEFORE INSERT ON ${table}
          FOR EACH ROW EXECUTE FUNCTION reject_authorization_effect()`);
        let failure: unknown;
        try {
          await service.decide({spaceId:SPACE, userId:USER}, request.id, 'approved').catch(error => { failure=error; });
          expect(failure).toMatchObject({message:'injected authorization effect failure', detail:expect.any(String)});
          await expectPendingWithoutEffects(request.id);
          const audits = await readGrantAudits(request.id);
          expect(audits).toEqual([expect.objectContaining({
            id:(failure as {detail:string}).detail, decision:'allow',
            metadata_json:expect.objectContaining({authorization_request_id:request.id, run_id:created.id, operation_outcome:'failed'}),
          })]);
        } finally {
          await db.pool.query(`DROP TRIGGER reject_authorization_effect ON ${table}`);
          await db.pool.query('DROP FUNCTION reject_authorization_effect()');
        }
      },
    );

    it('fails closed when both transactional and recovery audit storage are unavailable', async()=>{
      const {service, request} = await createPendingAuthorizationRequest();
      await db.pool.query(`CREATE FUNCTION reject_authorization_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.action='policy.action_grant.create' THEN RAISE EXCEPTION 'audit unavailable'; END IF; RETURN NEW; END $$`);
      await db.pool.query(`CREATE TRIGGER reject_authorization_audit BEFORE INSERT ON policy_decision_records
        FOR EACH ROW EXECUTE FUNCTION reject_authorization_audit()`);
      try {
        await expect(service.decide({spaceId:SPACE, userId:USER}, request.id, 'approved'))
          .rejects.toMatchObject({statusCode:503});
        await expectPendingWithoutEffects(request.id);
        expect(await readGrantAudits(request.id)).toEqual([]);
      } finally {
        await db.pool.query('DROP TRIGGER reject_authorization_audit ON policy_decision_records');
        await db.pool.query('DROP FUNCTION reject_authorization_audit()');
      }
      // Restored storage admits one successful transaction, without a duplicate audit.
      await expect(service.decide({spaceId:SPACE, userId:USER}, request.id, 'approved'))
        .resolves.toMatchObject({status:'approved'});
      const audits = await readGrantAudits(request.id);
      expect(audits).toHaveLength(1);
      expect(audits[0].decision).toBe('allow');
      expect(audits[0].metadata_json.operation_outcome).toBeUndefined();
    });

    it("creates and approves a request bound to an audited same-Run denial", async (ctx) => {
      if (!db.available) return ctx.skip();
      const {repository, created, now, policyDecisionRecordId, service} = await createDeniedRunForAuthorization();
      const wrongActorDecision = await enforce(
        { databaseUrl: db.connectionUri },
        await loadActionRegistry(),
        {
          action: "project.source.bind",
          actor_type: "user",
          actor_id: USER,
          space_id: SPACE,
          resource_space_id: SPACE,
          resource_type: "projects",
          resource_id: created.id,
          run_id: created.id,
          force_record: true,
          context: {
            action_id: "project.source.propose_bind",
            surface: "managed_run_system_action_gateway",
            has_action_approval_grant: false,
          },
          metadata_json: {
            surface: "managed_run_system_action_gateway",
            action_id: "project.source.propose_bind",
          },
        },
      );
      await expect(service.createFromDeniedDecision({
        spaceId: SPACE,
        runId: created.id,
        agentId: AGENT,
        policyDecisionRecordId: wrongActorDecision.policy_decision_record_id!,
        reason: "This user-authored record must not authorize an Agent request.",
      })).rejects.toMatchObject({ statusCode: 403 });
      const request = await service.createFromDeniedDecision({
        spaceId: SPACE,
        runId: created.id,
        agentId: AGENT,
        policyDecisionRecordId,
        reason: "The requested Project source setup needs this bounded action.",
      });
      expect(request).toMatchObject({
        action_id: "project.source.propose_bind",
        status: "pending",
      });
      const pausedRun = await db.pool.query(
        `SELECT status, error_json FROM runs WHERE id = $1 AND space_id = $2`,
        [created.id, SPACE],
      );
      expect(pausedRun.rows[0]).toMatchObject({
        status: "waiting_for_review",
        error_json: {
          error_code: "authorization_request_pending",
          authorization_request_id: request.id,
        },
      });

      const approved = await service.decide(
        { spaceId: SPACE, userId: USER },
        request.id,
        "approved",
      );
      expect(approved.status).toBe("approved");
      expect(approved.resulting_action_grant_id).toBeTruthy();
      const grantAudits = await readGrantAudits(request.id);
      expect(grantAudits).toHaveLength(1);
      expect(grantAudits[0].decision).toBe('allow');
      expect(grantAudits[0].metadata_json.operation_outcome).toBeUndefined();
      await expect(service.decide({spaceId:SPACE, userId:USER}, request.id, 'approved'))
        .rejects.toMatchObject({statusCode:409});
      expect(await readGrantAudits(request.id)).toEqual(grantAudits);
      const grant = await db.pool.query(
        `SELECT action_id, target_run_id, project_id, resource_kind, resource_id,
                max_uses, status
           FROM action_approval_grants
          WHERE id = $1`,
        [approved.resulting_action_grant_id],
      );
      expect(grant.rows[0]).toMatchObject({
        action_id: "project.source.propose_bind",
        target_run_id: created.id,
        project_id: null,
        resource_kind: null,
        resource_id: null,
        max_uses: 1,
        status: "active",
      });
      const grantService = new ActionApprovalGrantService(db.pool);
      await expect(grantService.hasMatching({
        spaceId: SPACE,
        agentId: AGENT,
        actionId: "project.source.propose_bind",
        runId: created.id,
      })).resolves.toBe(true);
      await expect(grantService.hasMatching({
        spaceId: SPACE,
        agentId: AGENT,
        actionId: "project.source.propose_bind",
        runId: "another-run",
      })).resolves.toBe(false);
      const waitingRun = await db.pool.query(
        `SELECT status, error_json FROM runs WHERE id = $1 AND space_id = $2`,
        [created.id, SPACE],
      );
      expect(waitingRun.rows[0]).toMatchObject({ status: "waiting_for_review" });
      const reconcileJob = await db.pool.query<{
        id: string;
        payload_json: Record<string, unknown>;
        attempts: number;
        max_attempts: number;
      }>(
        `SELECT id, payload_json, attempts, max_attempts
           FROM jobs
          WHERE job_type = 'authorization_request_reconcile'
            AND payload_json->>'authorization_request_id' = $1`,
        [request.id],
      );
      expect(reconcileJob.rows).toHaveLength(1);
      const queue = new PgJobQueueRepository(db.pool, settleRunBehindJob);
      const predecessor = await queue.enqueue({job_type:"agent_run", space_id:SPACE, user_id:USER, agent_id:AGENT, payload:{run_id:created.id}});
      expect((await queue.claimNextAgentRun("old-worker"))?.id).toBe(predecessor.id);
      expect(await queue.startJob(predecessor.id, "old-worker")).toBe(true);
      await db.pool.query(
        `INSERT INTO run_execution_locks (run_id, locked_at, worker_id, job_id)
         VALUES ($1, $2, 'old-worker', $3)`,
        [created.id, now, predecessor.id],
      );
      const registry = new JobHandlerRegistry();
      registerAgentRunHandler(registry, loadConfig({
        SERVER_DATABASE_URL: db.connectionUri,
        SERVER_INTERNAL_TOKEN: "test-internal-token",
      }), settleRunBehindJob);
      const worker = new JobWorker(
        queue,
        registry,
        "test-worker",
        ["authorization_request_reconcile"],
      );
      await expect(worker.processOne()).resolves.toEqual({
        status: "deferred",
        job_id: reconcileJob.rows[0]!.id,
      });
      const deferred = await db.pool.query<{
        status: string;
        attempts: number;
        scheduled_at: Date;
      }>(
        "SELECT status, attempts, scheduled_at FROM jobs WHERE id = $1",
        [reconcileJob.rows[0]!.id],
      );
      expect(deferred.rows[0]).toMatchObject({ status: "pending", attempts: 0 });
      expect(deferred.rows[0]!.scheduled_at.getTime()).toBeGreaterThan(Date.now());
      await db.pool.query(`DELETE FROM run_execution_locks WHERE run_id = $1`, [created.id]);
      // Clearly in the past: the claim compares against a millisecond JS clock,
      // and a same-millisecond now() with microseconds would still be "later".
      await db.pool.query(
        "UPDATE jobs SET scheduled_at = now() - interval '1 second' WHERE id = $1",
        [reconcileJob.rows[0]!.id],
      );
      await expect(worker.processOne()).resolves.toMatchObject({
        status: "completed",
      });
      const resumedRun = await db.pool.query(
        `SELECT status, error_json FROM runs WHERE id = $1 AND space_id = $2`,
        [created.id, SPACE],
      );
      expect(resumedRun.rows[0]).toMatchObject({ status: "queued", error_json: null });
      expect(await queue.completeJob(predecessor.id, {}, "old-worker")).toBe(true);
      const successor = await queue.claimNextAgentRun("successor-worker");
      expect(successor?.payload_json.run_id).toBe(created.id);
      expect(successor?.id).not.toBe(predecessor.id);
      await db.pool.query(
        `DELETE FROM jobs
          WHERE job_type = 'agent_run'
            AND payload_json->>'run_id' = $1`,
        [created.id],
      );
      await registry.dispatch({
        job_id: reconcileJob.rows[0]!.id,
        space_id: SPACE,
        user_id: USER,
        job_type: "authorization_request_reconcile",
        attempts: 1,
        max_attempts: reconcileJob.rows[0]!.max_attempts,
        worker_id: "test-worker",
        payload: reconcileJob.rows[0]!.payload_json,
      });
      const recoveredAgentJob = await db.pool.query(
        `SELECT id
           FROM jobs
          WHERE job_type = 'agent_run'
            AND payload_json->>'run_id' = $1
            AND status IN ('pending', 'claimed', 'running')`,
        [created.id],
      );
      expect(recoveredAgentJob.rows).toHaveLength(1);

      const rejectedRun = await repository.createQueuedRun({
        execution_kind: "agent",
        agent_id: AGENT,
        space_id: SPACE,
        user_id: USER,
        mode: "live",
        run_type: "agent",
        trigger_origin: "manual",
        prompt: "Reject this bounded authorization",
        capabilities_json: ["agent.delegate"],
      });
      await new PgRouteDecisionRepository(db.pool).routeRun(rejectedRun);
      await repository.markRunRunning({ run_id: rejectedRun.id, space_id: SPACE, started_at: now });
      const rejectedPolicy = await enforce(
        { databaseUrl: db.connectionUri },
        await loadActionRegistry(),
        {
          action: "project.source.bind",
          actor_type: "agent",
          actor_id: AGENT,
          space_id: SPACE,
          resource_space_id: SPACE,
          resource_type: "projects",
          resource_id: rejectedRun.id,
          run_id: rejectedRun.id,
          force_record: true,
          context: {
            action_id: "project.source.propose_bind",
            surface: "managed_run_system_action_gateway",
            has_action_approval_grant: false,
          },
          metadata_json: {
            surface: "managed_run_system_action_gateway",
            action_id: "project.source.propose_bind",
          },
        },
      );
      const rejectedRequest = await service.createFromDeniedDecision({
        spaceId: SPACE,
        runId: rejectedRun.id,
        agentId: AGENT,
        policyDecisionRecordId: rejectedPolicy.policy_decision_record_id!,
        reason: "Request owner review before continuing.",
      });
      await service.decide(
        { spaceId: SPACE, userId: USER },
        rejectedRequest.id,
        "rejected",
      );
      const rejectedJob = await db.pool.query<{
        id: string;
        payload_json: Record<string, unknown>;
        attempts: number;
        max_attempts: number;
      }>(
        `SELECT id, payload_json, attempts, max_attempts
           FROM jobs
          WHERE job_type = 'authorization_request_reconcile'
            AND payload_json->>'authorization_request_id' = $1`,
        [rejectedRequest.id],
      );
      await registry.dispatch({
        job_id: rejectedJob.rows[0]!.id,
        space_id: SPACE,
        user_id: USER,
        job_type: "authorization_request_reconcile",
        attempts: 1,
        max_attempts: rejectedJob.rows[0]!.max_attempts,
        worker_id: "test-worker",
        payload: rejectedJob.rows[0]!.payload_json,
      });
      const cancelled = await db.pool.query(
        `SELECT status, error_json FROM runs WHERE id = $1 AND space_id = $2`,
        [rejectedRun.id, SPACE],
      );
      expect(cancelled.rows[0]).toMatchObject({
        status: "cancelled",
        error_json: {
          error_code: "run_cancelled",
          requested_by_user_id: USER,
        },
      });

    });
  });
});

describe("runToolGrants", () => {
  describe("buildRunToolGrants", () => {
    it("keeps a tool-free Run tool-free for network-isolated Docker CLI execution", async () => {
      await expect(buildRunToolGrants([], {})).resolves.toEqual([]);
    });

    it("returns the registry-backed intersection with action metadata", async () => {
      await expect(
        buildRunToolGrants(
          ["retrieval.search", "agent.delegate", "source.recipe.plan"],
          {
            allowed_tools: [
              "retrieval.search",
              "agent.delegate",
              "source.recipe.plan",
            ],
          },
        ),
      ).resolves.toEqual([
        {
          action_id: "authorization.request",
          capability_id: null,
          approval_behavior: "none",
          side_effecting: true,
        },
        {
          action_id: "retrieval.search",
          capability_id: null,
          approval_behavior: "none",
          side_effecting: false,
        },
        {
          action_id: "agent.delegate",
          capability_id: null,
          approval_behavior: "none",
          side_effecting: true,
        },
      ]);
    });

    it("fails closed for unknown, undeclared, and unpermitted actions", async () => {
      await expect(
        buildRunToolGrants(
          ["retrieval.search", "unknown.action"],
          { allowed_tools: ["agent.delegate", "unknown.action"] },
        ),
      ).resolves.toEqual([]);
    });

    it("fails closed for malformed or missing permission declarations", async () => {
      await expect(
        buildRunToolGrants(["agent.delegate"], null),
      ).resolves.toEqual([]);
      await expect(
        buildRunToolGrants(["agent.delegate"], { allowed_tools: "agent.delegate" }),
      ).resolves.toEqual([]);
    });
  });
});
