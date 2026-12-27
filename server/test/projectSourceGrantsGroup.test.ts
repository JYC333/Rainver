import { createDefaultProposalApplierRegistry } from "../src/composition/proposalAppliers.js";
import { runtimeConfig } from "./support/runtimeConfig.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceGoalBindingSpec, ProjectMonitoringConfig } from "@rainver/protocol";
import { type ServerConfig } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import { SourceGoalService, type GoalExecutionPort } from "../src/modules/sources/goals/service.js";
import { runSourceGoalTick } from "../src/modules/sources/goals/worker.js";
import { SourceRecipeCreateService } from "../src/modules/sources/sourceRecipes/recipeCreateService.js";
import { SourceRecipeDryRunService } from "../src/modules/sources/sourceRecipes/recipeDryRunService.js";
import { seedCustomSourceWorld, upsertCustomSourceSpacePolicy } from "./support/customSourceWorld.js";
import { sourcePolicyEnvelope } from "./support/customSourceFixtures.js";
import { seedProjectMainlineRoom, seedRun, seedSpaceMember, seedAgentWithVersion } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { previewNow } from "./support/sourceGoalPreview.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { withTransaction } from "../src/db/tx.js";
import { monitoringFixture } from "./support/monitoringFixture.js";
import { PgProposalApplyService } from "../src/modules/proposals/applyService.js";
import { CliAgentToolTransport } from "../src/modules/runs/cliToolTransport.js";
import type { OperationToolResponse } from "../src/modules/systemActions/operations/agentResult.js";
import { linkProjectAgent, seedCalendarRun } from "./support/calendarRun.js";
import { enqueueDueMonitoring } from "../src/modules/sources/monitoring/heartbeat.js";

describe("project topics on an offered Source", () => {
  // ADR 0039 §2 for a non-Gmail resource, on real PostgreSQL with real custom RSS Sources and a stub Source executor (no
  // network): a member offers their Project Source to the Project's other writers for Project topics, with a scope. Within
  // it a writer follows several topics of their own on it (their Agent, budget, schedule) without asking again; every
  // collection is admitted against the offer again and takes one of its daily runs only when it actually reads the Source;
  // outside it the follow asks the Source's owner, whose approval continues that same follow once; a narrowed scope,
  // revoking, expiry and leaving stop it. The owner is never acted as, and nothing of theirs beyond the binding is used.
  const db = useTestDatabase(import.meta.filename);
  let config: ServerConfig, root: string, space: string, owner: string, writer: string, other: string, viewer: string, project: string;
  const item = (id: string) => ({ external_id: id, title: `Robotics ${id}`, source_uri: `https://fixture.test/${id}`, published_at: "2026-10-26T00:00:00Z", snapshots: [], evidence: [] });
  const executions: string[] = [];
  const executor: GoalExecutionPort = { async execute(identity, goal, spec, cursor) {
    executions.push(`${identity.userId}:${goal.id}:${spec.source_connection_id}`);
    return { output: { contract_version: "custom_source.handler_output.v1", items: [item(`${spec.reason}-${executions.length}`)] }, fixture: { responses: [] }, source_kind: spec.reason,
      cursor: { ...cursor, watermark: "2026-10-26T00:00:00Z" }, filesRoot: root,
      envelope: sourcePolicyEnvelope({ allowed_network_origins: ["https://fixture.test"], retention_policy: "metadata_only", capture_policy: "reference_only" }), cleanup: async () => {} };
  } };

  beforeEach(async () => {
    if (!db.available) return;
    await resetTables(db.pool, ["source_request_quota_state", "spaces", "users", "machines", "source_provider_connectors", "source_providers", "source_connectors"], { cascade: true });
    space = randomUUID(); owner = randomUUID(); writer = randomUUID(); other = randomUUID(); viewer = randomUUID(); project = randomUUID();
    executions.length = 0;
    await seedCustomSourceWorld(db.pool, { spaceId: space, userId: owner });
    await db.pool.query("INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Research','active',now(),now())", [project, space, owner]);
    await seedProjectMainlineRoom(db.pool, { space, project, owner });
    for (const [user, role] of [[writer, "member"], [other, "member"], [viewer, "viewer"]] as const) {
      await seedSpaceMember(db.pool, { space, user });
      await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'active',now(),now())", [randomUUID(), space, project, user, role]);
    }
    root = await mkdtemp(join(tmpdir(), "project-source-grants-"));
    config = runtimeConfig({ ...loadConfig({}), databaseUrl: db.connectionUri, rainverHome: root, artifactStorageRoot: join(root, "artifacts") });
    await upsertCustomSourceSpacePolicy(db.pool, space, { default_capture_policy: "reference_only", default_retention_policy: "metadata_only" });
  });
  afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  const identity = (userId: string) => ({ spaceId: space, userId });
  const service = () => new SourceGoalService(db.pool, config, executor);

  /** A Source of the Project owned by `user`, shared with the Space at full access (what an offer requires). */
  async function projectSource(user: string, name: string): Promise<SourceGoalBindingSpec> {
    const creator = new SourceRecipeCreateService(db.pool, config), dry = new SourceRecipeDryRunService(db.pool, config);
    const made = await creator.createSource(identity(user), { name, endpoint_url: `https://fixture.test/${name}`, fetch_frequency: "manual", source_type: "rss",
      capture_policy: "reference_only", retention_policy: "metadata_only", project_id: project, visibility: "space_shared" });
    await dry.dryRunRecipeVersion(identity(user), made.connection.id, { recipe_version_id: made.recipe_version.id,
      fixture_content: `<rss><channel><item><title>Robotics ${name}</title><guid>${name}</guid><link>https://fixture.test/${name}</link><pubDate>Mon, 26 Oct 2026 00:00:00 GMT</pubDate></item></channel></rss>` });
    await creator.activateRecipe(identity(user), made.connection.id, { recipe_version_id: made.recipe_version.id });
    await db.pool.query("UPDATE source_connections SET project_id=$2,visibility='space_shared',access_level='full' WHERE id=$1", [made.connection.id, project]);
    return { source_connection_id: made.connection.id, source_channel_id: made.connection.source_channel_id, reason: name, supports_history: true, implementation: { kind: "connector" } };
  }

  /** Another collection of the same Source (one followed topic owns a collection's schedule at a time). */
  async function addChannel(spec: SourceGoalBindingSpec, name: string): Promise<SourceGoalBindingSpec> {
    const cols = (await db.pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='source_channels' AND column_name NOT IN ('id','name','query_fingerprint')`)).rows.map((r) => `"${r.column_name}"`);
    const id = randomUUID();
    await db.pool.query(`INSERT INTO source_channels (id,name,query_fingerprint,${cols.join(",")}) SELECT $1,$3,$3,${cols.join(",")} FROM source_channels WHERE id=$2`, [id, spec.source_channel_id, name]);
    return { ...spec, source_channel_id: id, reason: name };
  }

  /** A Project topic of `user`, on their own Agent, planned (by its bound planning Run) to collect from `specs`. */
  async function topic(user: string, specs: SourceGoalBindingSpec[]): Promise<{ goal: string; version: string }> {
    const agent = `agent-${randomUUID().slice(0, 8)}`, run = randomUUID();
    await seedRun(db.pool, { id: run, space, owner: user, agent, version: `${agent}-v` });
    const profile = (await db.pool.query<{ id: string }>("SELECT id FROM agent_runtime_profiles WHERE agent_id=$1", [agent])).rows[0]!.id;
    const goal = (await service().create(identity(user), { intent: "Follow robotics research", includes: ["robotics"], agent_id: agent, runtime_profile_id: profile, project_id: project })).id as string;
    await db.pool.query("UPDATE runs SET instructed_by_user_id=$2,project_id=$4,contract_snapshot_json=$3 WHERE id=$1", [run, user, { workflow_input_json: { source_goal: { goal_id: goal, purpose: "explore" } } }, project]);
    const version = (await service().writeVersion(identity(user), { goal_id: goal, expected_revision: 0, plan: { title: "Robotics", summary: "Research coverage", sources: specs, limitations: [] } }, run)).id;
    return { goal, version };
  }

  async function op(user: string, name: string, input: Record<string, unknown>) {
    const { operationRuntime } = await import("../src/modules/systemActions/operations/runtime.js");
    const { sessionActor } = await import("../src/modules/systemActions/operations/actor.js");
    return (await operationRuntime(config)).execute(name, input, sessionActor({ spaceId: space, userId: user }), randomUUID(), randomUUID());
  }
  async function ok(user: string, name: string, input: Record<string, unknown>) {
    const out = await op(user, name, input);
    expect(out.http_status, JSON.stringify(out.body)).toBe(200);
    return (out.body as { data: Record<string, any> }).data;
  }
  const follow = (user: string, t: { goal: string; version: string }) => ok(user, "source.goal.follow", { goal_id: t.goal, version_id: t.version, idempotency_key: `follow-${t.goal}`, interval_seconds: 3600 });

  /** The resource owner decides their card on the proposals route, as the Proposals page does. */
  async function decide(user: string, proposalId: string, decision: "accept" | "reject") {
    const { buildModuleServer } = await import("./support/moduleServer.js");
    const { systemActionsModule } = await import("../src/modules/systemActions/index.js");
    const { proposalsModule } = await import("../src/modules/proposals/index.js");
    const { policyModule } = await import("../src/modules/policy/index.js");
    const { __setAuthIdentityForTests } = await import("../src/modules/auth/identity.js");
    const app = buildModuleServer(config, [systemActionsModule, proposalsModule, policyModule]);
    try {
      __setAuthIdentityForTests({ spaceId: space, userId: user });
      return await app.inject({ method: "POST", url: `/api/v1/proposals/${proposalId}/${decision}`, headers: { "idempotency-key": randomUUID() }, payload: {} });
    } finally {
      __setAuthIdentityForTests(null);
      await app.close();
    }
  }

  const goalRow = async (id: string) => (await db.pool.query(`SELECT status,active_version_id,follow_json FROM source_goals WHERE id=$1`, [id])).rows[0];
  const bindings = async (id: string) => (await db.pool.query(`SELECT status,fixture_json->>'collection_error' AS error FROM source_goal_bindings WHERE goal_id=$1`, [id])).rows;
  const uses = async (grantId: string) => (await db.pool.query(`SELECT subject_id,responsible_user_id,owner_user_id,status,end_reason,request_proposal_id FROM project_resource_grant_uses WHERE grant_id=$1 ORDER BY created_at`, [grantId])).rows;
  const counted = async (grantId: string) => (await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM project_resource_grant_events WHERE grant_id=$1 AND event='run_admitted'`, [grantId])).rows[0]!.n;
  /** Makes the topic's next collection due now and runs it as the scheduler's job would. */
  async function collect(goal: string) {
    await db.pool.query(`UPDATE source_goal_bindings SET retry_at=NULL,lease_token=NULL,lease_until=NULL WHERE goal_id=$1`, [goal]);
    return runSourceGoalTick(db.pool, config, goal, space, executor) as Promise<{ status?: string; results?: { status: string; error?: string }[] }>;
  }

  describe("a Project Source offered to the Project (ADR 0039 §2)", () => {
    it("lets a covered writer follow several topics on it, admits every collection against the offer, asks its owner beyond it, and stops on narrowing, revoking, expiry and leaving", async () => {
      const source = await projectSource(owner, "feed");

      // Nobody offered it: the writer may plan it, but following asks its owner and binds nothing.
      const early = await topic(writer, [source]);
      const asked = await follow(writer, early);
      expect(asked).toMatchObject({ activated: false, source_requests: [expect.objectContaining({ exceeded: ["no_grant"] })] });
      expect(await bindings(early.goal)).toEqual([]);
      expect((await goalRow(early.goal)).follow_json.last_error).toBe("source_grant_requested");
      // The request is the owner's own private card; the writer reads only its state, the other writer nothing.
      const card = (await db.pool.query(`SELECT owner_user_id,visibility,proposal_type,summary FROM proposals WHERE id=$1`, [asked.source_requests[0].request_id])).rows[0];
      expect(card).toMatchObject({ owner_user_id: owner, visibility: "private", proposal_type: "project_resource_request" });
      expect(card.summary).toContain("Project topic");
      expect((await ok(writer, "project.resource_grant.list", { project_id: project })).requests).toEqual([expect.objectContaining({ to_me: false, status: "pending", goal_id: early.goal })]);
      expect((await ok(other, "project.resource_grant.list", { project_id: project })).requests).toEqual([]);
      expect(await decide(owner, asked.source_requests[0].request_id, "reject")).toMatchObject({ statusCode: 200 });
      expect(await bindings(early.goal)).toEqual([]);

      // Only the Source's owner offers it; a writer naming it is refused as an unknown resource.
      expect((await op(writer, "project.resource_grant.save", { project_id: project, resource_kind: "source_connection", resource_id: source.source_connection_id, purposes: ["project_topic"] })).http_status).toBe(404);
      const [ch2, ch3, ch4, ch5] = [await addChannel(source, "feed-2"), await addChannel(source, "feed-3"), await addChannel(source, "feed-4"), await addChannel(source, "feed-5")];
      const saved = await ok(owner, "project.resource_grant.save", { project_id: project, resource_kind: "source_connection", resource_id: source.source_connection_id,
        purposes: ["project_topic"], member_scope: "selected", member_user_ids: [writer], read_scope: { source_channel_ids: [source.source_channel_id, ch2.source_channel_id, ch4.source_channel_id, ch5.source_channel_id] }, max_tasks: 2, max_runs_per_day: 1 });
      const grantId = saved.grant.grant_id as string;
      expect(saved.grant).toMatchObject({ mine: true, resource_kind: "source_connection", member_user_ids: [writer], max_tasks: 2 });
      // The owner's form reads whom it can name: the Project's other writers now (never a viewer or the owner), and its collections.
      const ownView = await ok(owner, "project.resource_grant.list", { project_id: project, include_options: true });
      expect(ownView.writers.map((w: { user_id: string }) => w.user_id).sort()).toEqual([writer, other].sort());
      expect(ownView.options).toEqual([expect.objectContaining({ resource_id: source.source_connection_id, granted_grant_id: grantId, channels: expect.arrayContaining([expect.objectContaining({ id: ch5.source_channel_id })]) })]);
      expect((await ok(writer, "project.resource_grant.list", { project_id: project, include_options: true })).writers).not.toContainEqual(expect.objectContaining({ user_id: writer }));
      const peerView = await ok(writer, "project.resource_grant.list", { project_id: project });
      expect(peerView.writers).toEqual([]);
      expect(peerView.grants).toEqual([expect.objectContaining({ grant_id: grantId, mine: false, can_use: true, tasks_in_use: 0 })]);
      expect((await ok(other, "project.resource_grant.list", { project_id: project })).grants[0]).toMatchObject({ can_use: false, unavailable_reason: "member" });

      // Within the offer: two independent topics of the writer on it, each followed at once with its own use.
      const first = await topic(writer, [source]), second = await topic(writer, [ch2]);
      // A preview reads it within the offer too, and its read takes one of the offer's daily runs: once the cap is reached
      // a further preview reads nothing (no bypass of the owner's limit by previewing).
      executions.length = 0;
      expect(await previewNow(service(), identity(writer), first.goal, first.version, new AbortController().signal)).toMatchObject({ complete: true });
      expect(await counted(grantId)).toBe(1);
      expect((await db.pool.query(`SELECT code,actor_user_id,use_id FROM project_resource_grant_events WHERE grant_id=$1 AND event='run_admitted'`, [grantId])).rows).toEqual([{ code: "preview", actor_user_id: writer, use_id: null }]);
      const capped0 = await previewNow(service(), identity(writer), first.goal, first.version, new AbortController().signal);
      expect(capped0.contributions).toEqual([expect.objectContaining({ status: "failed" })]);
      expect(executions).toHaveLength(1);
      expect(await counted(grantId)).toBe(1);
      // The rest of this scenario starts from an unused day (as a day later, when the window frees it again).
      await db.pool.query(`DELETE FROM project_resource_grant_events WHERE grant_id=$1 AND event IN ('run_admitted','run_refused')`, [grantId]);
      expect(await follow(writer, first)).toMatchObject({ activated: true });
      expect(await follow(writer, second)).toMatchObject({ activated: true });
      expect((await uses(grantId)).map((u) => [u.subject_id, u.responsible_user_id, u.owner_user_id, u.status]))
        .toEqual([[first.goal, writer, owner, "active"], [second.goal, writer, owner, "active"]]);
      // The topic is listed with its Source available (not as access it lost).
      const listed = await service().list(identity(writer), project, { withUnavailable: true });
      expect(listed.goals.find((g: { id: string }) => g.id === first.goal)).toMatchObject({ unavailable_source_ids: [] });

      // A third reads a collection the offer does not cover, beyond its task cap too; the other writer is not covered at
      // all: both are asked of the owner.
      const third = await topic(writer, [ch3]);
      const capped = await follow(writer, third);
      expect(capped).toMatchObject({ activated: false, source_requests: [expect.objectContaining({ exceeded: ["read_scope", "max_tasks"] })] });
      const outsider = await topic(other, [ch3]);
      const notCovered = await follow(other, outsider);
      expect(notCovered.source_requests[0].exceeded).toEqual(["member", "read_scope", "max_tasks"]);
      // A viewer sets up no topic in the Project at all.
      expect((await op(viewer, "source.goal.create", { intent: "Follow robotics research", includes: [], agent_id: "x", runtime_profile_id: "x", project_id: project })).http_status).toBeGreaterThanOrEqual(400);

      // Every collection is admitted against the offer; the daily cap is taken only by a collection that reads the Source.
      executions.length = 0;
      expect((await collect(first.goal)).results).toEqual([expect.objectContaining({ status: "succeeded" })]);
      // It collected as the topic's owner (the writer), never as the Source's owner.
      expect(executions).toEqual([`${writer}:${first.goal}:${source.source_connection_id}`]);
      expect(await counted(grantId)).toBe(1);
      // A paused topic collects nothing and counts nothing.
      await db.pool.query(`UPDATE source_goals SET status='paused' WHERE id=$1`, [second.goal]);
      expect(await collect(second.goal)).toMatchObject({ status: "stopped" });
      expect(await counted(grantId)).toBe(1);
      await db.pool.query(`UPDATE source_goals SET status='running' WHERE id=$1`, [second.goal]);
      // The cap reached: the second topic waits (a cooldown until the window frees a run), reading nothing.
      expect((await collect(second.goal)).results).toEqual([expect.objectContaining({ status: "failed", error: "source_grant_daily_limit" })]);
      expect(await bindings(second.goal)).toEqual([expect.objectContaining({ status: "cooldown" })]);
      expect(executions).toHaveLength(1);
      expect(await counted(grantId)).toBe(1);
      // An Agent-search binding waits the same way: the cap defers it, never pauses it as its other refusals do.
      const kind = async (k: string) => db.pool.query(`UPDATE source_goal_bindings SET spec_json=jsonb_set(spec_json,'{implementation,kind}',to_jsonb($2::text)) WHERE goal_id=$1`, [second.goal, k]);
      await kind("agent_search");
      expect((await collect(second.goal)).results).toEqual([expect.objectContaining({ status: "failed", error: "source_grant_daily_limit" })]);
      expect(await bindings(second.goal)).toEqual([expect.objectContaining({ status: "cooldown" })]);
      await kind("connector");
      expect(executions).toHaveLength(1);

      // Two collections under one offer at once never both take its last run.
      await db.pool.query(`UPDATE project_resource_grants SET max_runs_per_day=2 WHERE id=$1`, [grantId]);
      const { reserveGrantedGoalCollection } = await import("../src/modules/sources/goals/grantedSources.js");
      const goals = [first, second].map((t) => ({ id: t.goal, space_id: space, owner_user_id: writer, project_id: project }));
      const race = await Promise.allSettled(goals.map((g) => reserveGrantedGoalCollection(db.pool, g, source.source_connection_id)));
      expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(await counted(grantId)).toBe(2);

      // The owner approves the capped request: it continues the writer's same follow once (activated as the writer).
      const approvalId = capped.source_requests[0].request_id;
      const bindingAudits = async () => (await db.pool.query(
        "SELECT metadata_json->>'operation_outcome' AS outcome FROM policy_decision_records WHERE action='source.goal.manage' AND resource_id=$1 AND actor_id=$2 AND decision='allow'",
        [third.goal, writer],
      )).rows;
      const beforeAudits = await bindingAudits();
      await db.pool.query(`ALTER TABLE policy_decision_records ADD CONSTRAINT refuse_binding_audit
        CHECK (action <> 'source.goal.manage' OR resource_id <> '${third.goal}' OR actor_id <> '${writer}') NOT VALID`);
      try {
        expect((await decide(owner, approvalId, "accept")).statusCode).toBeGreaterThanOrEqual(400);
        expect(await bindings(third.goal)).toEqual([]);
        expect((await db.pool.query("SELECT id FROM project_resource_grant_uses WHERE request_proposal_id=$1", [approvalId])).rows).toEqual([]);
        expect((await db.pool.query("SELECT status FROM proposals WHERE id=$1", [approvalId])).rows[0].status).toBe("pending");
        expect(await bindingAudits()).toEqual(beforeAudits);
      } finally {
        await db.pool.query("ALTER TABLE policy_decision_records DROP CONSTRAINT refuse_binding_audit");
      }
      const approved = await decide(owner, approvalId, "accept");
      expect(approved.statusCode, approved.body).toBe(200);
      expect(await goalRow(third.goal)).toMatchObject({ status: "running", active_version_id: third.version });
      expect((await bindingAudits()).filter(row => row.outcome === null)).toHaveLength(beforeAudits.filter(row => row.outcome === null).length + 1);
      const thirdUse = (await db.pool.query(`SELECT responsible_user_id,owner_user_id,request_proposal_id,status FROM project_resource_grant_uses WHERE subject_id=$1`, [third.goal])).rows;
      expect(thirdUse).toEqual([{ responsible_user_id: writer, owner_user_id: owner, request_proposal_id: capped.source_requests[0].request_id, status: "active" }]);
      // A replay sets up nothing twice; someone else cannot decide the owner's card.
      expect((await decide(owner, capped.source_requests[0].request_id, "accept")).statusCode).not.toBe(500);
      expect((await db.pool.query(`SELECT count(*)::int AS n FROM project_resource_grant_uses WHERE subject_id=$1`, [third.goal])).rows[0].n).toBe(1);
      expect((await decide(writer, notCovered.source_requests[0].request_id, "accept")).statusCode).toBe(404);
      // Declined: nothing is bound.
      expect((await decide(owner, notCovered.source_requests[0].request_id, "reject")).statusCode).toBe(200);
      expect(await bindings(outsider.goal)).toEqual([]);
      expect((await ok(other, "project.resource_grant.list", { project_id: project })).requests).toEqual([expect.objectContaining({ status: "declined", to_me: false })]);

      // The owner narrows the offer to the other writer: the writer's topics set up within it stop now (their bindings
      // pause), the one the owner approved by itself stays.
      const narrowed = await ok(owner, "project.resource_grant.save", { project_id: project, resource_kind: "source_connection", resource_id: source.source_connection_id,
        grant_id: grantId, expected_revision: saved.grant.revision, purposes: ["project_topic"], member_scope: "selected", member_user_ids: [other] });
      expect(narrowed.created).toBe(false);
      expect((await uses(grantId)).map((u) => [u.subject_id, u.status, u.end_reason])).toEqual([
        [first.goal, "ended", "grant_scope_narrowed"], [second.goal, "ended", "grant_scope_narrowed"], [third.goal, "active", null]]);
      expect(await bindings(first.goal)).toEqual([{ status: "paused", error: "source_grant_ended" }]);
      executions.length = 0;
      expect((await collect(first.goal)).results).toEqual([]);
      expect(executions).toEqual([]);
      // Confirming the stopped topic again is never answered as already following: it asks the Source's owner (the
      // writer is outside the narrowed offer) and binds nothing until they approve; their approval resumes it.
      const again = await ok(writer, "source.goal.follow", { goal_id: first.goal, version_id: first.version, idempotency_key: "again", interval_seconds: 3600 });
      expect(again).toMatchObject({ activated: false, source_requests: [expect.objectContaining({ exceeded: ["member"] })] });
      expect((await goalRow(first.goal)).follow_json.last_error).toBe("source_grant_requested");
      expect(await bindings(first.goal)).toEqual([{ status: "paused", error: "source_grant_ended" }]);
      expect((await db.pool.query(`SELECT count(*)::int AS n FROM project_resource_grant_uses WHERE subject_id=$1 AND status='active'`, [first.goal])).rows[0].n).toBe(0);
      // The same confirmation retried asks nothing twice.
      expect((await ok(writer, "source.goal.follow", { goal_id: first.goal, version_id: first.version, idempotency_key: "again", interval_seconds: 3600 })).activated).toBe(false);
      expect((await db.pool.query(`SELECT count(*)::int AS n FROM proposals WHERE proposal_type='project_resource_request' AND status='pending' AND payload_json->'operation'->>'goal_id'=$1`, [first.goal])).rows[0].n).toBe(1);
      // A paused topic in that state asks the same way instead of being told to resume.
      await db.pool.query(`UPDATE source_goals SET status='paused' WHERE id=$1`, [second.goal]);
      const pausedAgain = await ok(writer, "source.goal.follow", { goal_id: second.goal, version_id: second.version, idempotency_key: "again-2", interval_seconds: 3600 });
      expect(pausedAgain.source_requests).toHaveLength(1);
      expect((await decide(owner, again.source_requests[0].request_id, "accept")).statusCode).toBe(200);
      expect(await bindings(first.goal)).toEqual([{ status: "active", error: null }]);
      expect(await goalRow(first.goal)).toMatchObject({ status: "running", active_version_id: first.version });
      expect((await decide(owner, pausedAgain.source_requests[0].request_id, "reject")).statusCode).toBe(200);
      expect(await bindings(second.goal)).toEqual([{ status: "paused", error: "source_grant_ended" }]);

      // Revoking ends every task under it at once, the approved one too; nothing more is collected.
      const revoked = await ok(owner, "project.resource_grant.revoke", { project_id: project, grant_id: grantId });
      expect(revoked).toMatchObject({ status: "revoked", tasks_ended: 2 });
      expect(await bindings(third.goal)).toEqual([{ status: "paused", error: "source_grant_ended" }]);
      expect(await bindings(first.goal)).toEqual([{ status: "paused", error: "source_grant_ended" }]);
      expect((await collect(third.goal)).results).toEqual([]);
      expect(executions).toEqual([]);

      // An offer for current and future writers: a writer who joins later is covered; leaving the Project stops their topic
      // at once; an expired offer admits no further collection.
      const latecomer = randomUUID();
      const future = await ok(owner, "project.resource_grant.save", { project_id: project, resource_kind: "source_connection", resource_id: source.source_connection_id,
        purposes: ["project_topic"], member_scope: "future", expires_at: new Date(Date.now() + 86_400_000).toISOString() });
      await seedSpaceMember(db.pool, { space, user: latecomer });
      await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())", [randomUUID(), space, project, latecomer]);
      const late = await topic(latecomer, [ch4]);
      expect(await follow(latecomer, late)).toMatchObject({ activated: true });
      const leaving = await topic(writer, [ch5]);
      expect(await follow(writer, leaving)).toMatchObject({ activated: true });
      const { endProjectDataConsents } = await import("../src/composition/projectConsentRevocation.js");
      await withTransaction(db.pool, async (tx) => {
        await endProjectDataConsents(tx, { spaceId: space, projectId: project, userId: writer, endedByUserId: owner });
        await tx.query(`DELETE FROM project_members WHERE space_id=$1 AND project_id=$2 AND user_id=$3`, [space, project, writer]);
      });
      expect((await db.pool.query(`SELECT status,end_reason FROM project_resource_grant_uses WHERE subject_id=$1 AND grant_id=$2`, [leaving.goal, future.grant.grant_id])).rows[0])
        .toEqual({ status: "ended", end_reason: "member_left_project" });
      expect(await bindings(leaving.goal)).toEqual([{ status: "paused", error: "source_grant_ended" }]);
      // The latecomer's topic collects until the offer expires; then it is refused at its next collection.
      expect((await collect(late.goal)).results).toEqual([expect.objectContaining({ status: "succeeded" })]);
      await db.pool.query(`UPDATE project_resource_grants SET expires_at=now()-interval '1 second' WHERE id=$1`, [future.grant.grant_id]);
      executions.length = 0;
      expect((await collect(late.goal)).results).toEqual([expect.objectContaining({ status: "failed" })]);
      expect(executions).toEqual([]);
      expect(await bindings(late.goal)).toEqual([{ status: "paused", error: "source_grant_ended" }]);

      // The audit names who did what, codes only.
      const events = (await db.pool.query(`SELECT DISTINCT event FROM project_resource_grant_events WHERE project_id=$1`, [project])).rows.map((r) => r.event).sort();
      expect(events).toEqual(expect.arrayContaining(["granted", "updated", "revoked", "task_created", "task_ended", "run_admitted", "run_refused", "request_created", "request_approved"]));

      // Another Project's topic cannot bind this Project's Source at all.
      const elsewhere = randomUUID();
      await db.pool.query("INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Other','active',now(),now())", [elsewhere, space, latecomer]);
      expect((await op(latecomer, "project.resource_grant.list", { project_id: elsewhere })).http_status).toBe(200);
      expect((await ok(latecomer, "project.resource_grant.list", { project_id: elsewhere })).grants).toEqual([]);
    });
    it("limits an offer to Tasks its owner reads, shows each reader only the Tasks they read, and never widens it by dropping a Task its owner cannot see", async () => {
      const source = await projectSource(owner, "feed");
      const task = async (title: string, visibility: string, taskOwner: string) => {
        const id = randomUUID();
        await db.pool.query(`INSERT INTO tasks(id,space_id,project_id,title,status,visibility,created_by_user_id,owner_user_id,created_at,updated_at) VALUES($1,$2,$3,$4,'inbox',$5,$6,$6,now(),now())`,
          [id, space, project, title, visibility, taskOwner]);
        return id;
      };
      const shared = await task("Shared task", "space_shared", owner), ownersOwn = await task("Owner private", "private", owner), writersOwn = await task("Writer private", "private", writer);
      // The owner's form lists the Tasks they read, never another person's private one.
      const form = await ok(owner, "project.resource_grant.list", { project_id: project, include_options: true });
      expect(form.tasks.map((t: { task_id: string }) => t.task_id).sort()).toEqual([shared, ownersOwn].sort());
      expect(JSON.stringify(form)).not.toContain("Writer private");
      // Naming a Task the owner cannot read is refused like one that is not there.
      const refused = await op(owner, "project.resource_grant.save", { project_id: project, resource_kind: "source_connection", resource_id: source.source_connection_id, purposes: ["project_topic"], task_ids: [writersOwn] });
      expect(refused.http_status).toBe(422);
      const saved = await ok(owner, "project.resource_grant.save", { project_id: project, resource_kind: "source_connection", resource_id: source.source_connection_id, purposes: ["project_topic"], task_ids: [shared, ownersOwn] });
      expect(saved.grant).toMatchObject({ task_ids: [shared, ownersOwn].sort(), hidden_task_count: 0 });
      // The writer reads the offer with only the Task they read; the other is counted, not named.
      const seen = (await ok(writer, "project.resource_grant.list", { project_id: project })).grants[0];
      expect(seen).toMatchObject({ task_ids: [shared], hidden_task_count: 1 });
      expect(JSON.stringify(seen)).not.toContain(ownersOwn);
      // A Task the owner no longer reads stays named when they change the offer, even when they clear the Tasks they see.
      await db.pool.query(`UPDATE tasks SET visibility='private',owner_user_id=$2,access_revision=access_revision+1 WHERE id=$1`, [shared, writer]);
      const changed = await ok(owner, "project.resource_grant.save", { project_id: project, resource_kind: "source_connection", resource_id: source.source_connection_id, purposes: ["project_topic"],
        grant_id: saved.grant.grant_id, expected_revision: saved.grant.revision, task_ids: null });
      expect(changed.grant).toMatchObject({ task_ids: [], hidden_task_count: 1 });
      expect((await db.pool.query(`SELECT task_ids FROM project_resource_grants WHERE id=$1`, [saved.grant.grant_id])).rows[0].task_ids).toEqual([shared]);
    });
  });
});

describe("recurring work on an offered Source", () => {
  const fixture = monitoringFixture(import.meta.filename);

  describe("within the offer", () => {
    // ADR 0039 §2 for Project monitoring and processing rules on another member's Project Source, on real PostgreSQL with
    // a simulated arXiv Source (never called: collections are only admitted). The Source's owner (here also the Project
    // owner) offers it to the Project for chosen purposes; a writer it covers then creates, retimes, pauses, resumes and runs
    // their own monitorings on it, and processing rules within the offered actions, without managing the connection and
    // never as its owner. Beyond the offer — another purpose (a topic offer never widens), its task cap, an action, a
    // person it does not name — nothing is set up and the owner is asked; their approval continues exactly that once. The
    // Project owner's own approval of a monitoring's scope and budget still applies. Revoking stops the next run.
    const { db, space, owner, project, channel, connection, identity, config, service, scope, offerSource } = fixture;
    const writer = randomUUID(), other = randomUUID(), viewer = randomUUID(), writerAgent = randomUUID(), otherAgent = randomUUID();
    const as = (userId: string) => ({ spaceId: space, userId });
    // The fake clock is restored even when a test fails between faking and its own restore.
    afterEach(() => { vi.useRealTimers(); });
    const daily = (agentId: string): ProjectMonitoringConfig => ({ ...scope(), agent_id: agentId,
      schedule: { collection_time: '22:00', stop_time: '23:45', digest_time: '07:00', recent_window_candidates: 100 } });
    const tasks = async () => Object.fromEntries((await db.pool.query<{ task_key: string; user_id: string; status: string; metadata_json: Record<string, unknown> }>(
      "SELECT task_key,user_id,status,metadata_json FROM scheduler_tasks WHERE task_type='project_information_monitoring'")).rows.map(row => [row.task_key, row]));
    const uses = async () => (await db.pool.query<{ subject_kind: string; subject_id: string; responsible_user_id: string; status: string; end_reason: string | null; request_proposal_id: string | null; purpose: string }>(
      'SELECT subject_kind,subject_id,responsible_user_id,status,end_reason,request_proposal_id,purpose FROM project_resource_grant_uses ORDER BY created_at,id')).rows;
    const monitoringCount = async () => (await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM project_information_monitorings WHERE project_id=$1', [project])).rows[0]!.n;
    const requestCard = async (id: string) => (await db.pool.query('SELECT owner_user_id,visibility,status,payload_json FROM proposals WHERE id=$1', [id])).rows[0];

    async function members() {
      for (const [user, role] of [[writer, 'member'], [other, 'member'], [viewer, 'viewer']] as const) {
        await seedSpaceMember(db.pool, { space, user });
        await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'active',now(),now())", [randomUUID(), space, project, user, role]);
      }
      await seedAgentWithVersion(db.pool, { agent: writerAgent, version: randomUUID(), space, owner: writer });
      await seedAgentWithVersion(db.pool, { agent: otherAgent, version: randomUUID(), space, owner: other });
      await db.pool.query("UPDATE source_connections SET access_level='full' WHERE id=$1", [connection]);
    }
    type Proposed = { proposal: { id: unknown } | null; monitoring_id?: string | null; dependencies?: { id: unknown; status?: unknown }[];
      resource_request?: { request_id: string; exceeded: string[] } };
    /** A new monitoring proposed by `user` on the owner's Source. */
    const propose = async (user: string, agentId: string, key: string) =>
      await service().propose(as(user), project, { config: daily(agentId), expected_active_version_id: null, idempotency_key: key, create_new: true }) as Proposed;
    /** The Project owner approves a drafted monitoring (its history import first), as the Proposals page does. */
    async function ownerApproves(proposed: Proposed) {
      const apply = new PgProposalApplyService(config(), createDefaultProposalApplierRegistry());
      for (const dep of proposed.dependencies ?? []) if (dep.status === 'pending') await apply.accept(String(dep.id), identity);
      await apply.accept(String(proposed.proposal!.id), identity);
    }
    async function op(user: string, name: string, input: Record<string, unknown>) {
      const { operationRuntime } = await import('../src/modules/systemActions/operations/runtime.js');
      const { sessionActor } = await import('../src/modules/systemActions/operations/actor.js');
      return (await operationRuntime(config())).execute(name, input, sessionActor(as(user)), randomUUID(), randomUUID());
    }
    const rule = (agentId: string, actions: Record<string, boolean>) => ({ name: 'Project triage', trigger_type: 'manual', agent_id: agentId, project_id: project,
      actions_json: { batch_digest: false, per_item_summary: false, extract_evidence: false, create_proposals: false, mark_items: false, ...actions } });
    async function heartbeat(at: Date) {
      vi.useFakeTimers({ toFake: ['Date'], now: at });
      try { await enqueueDueMonitoring(db.pool, config(), at); } finally { vi.useRealTimers(); }
    }

    describe('Project monitoring and processing rules on another member\'s Project Source (ADR 0039 §2)', () => {
      it('lets a covered writer run their own monitorings on it within the offer, asks the owner beyond it, never widens a topic offer, and stops on revoking', async () => {
        if (!db.available) return;
        await members();

        // Not offered: nothing is drafted and no monitoring exists; the Source's owner is asked on a private card.
        const unoffered = await propose(writer, writerAgent, 'unoffered');
        expect(unoffered).toMatchObject({ proposal: null, resource_request: { exceeded: ['no_grant'] } });
        expect(await monitoringCount()).toBe(0);
        expect(await requestCard(unoffered.resource_request!.request_id)).toMatchObject({ owner_user_id: owner, visibility: 'private', status: 'pending',
          payload_json: { purpose: 'project_monitoring', requested_by_user_id: writer, operation: { kind: 'project_monitoring.propose', source_channel_id: channel } } });

        // Offered for Project topics only: the offer never covers a monitoring by itself.
        const topics = await offerSource({ purposes: ['project_topic'] });
        const topicOnly = await propose(writer, writerAgent, 'topic-only');
        expect(topicOnly).toMatchObject({ proposal: null, resource_request: { exceeded: ['purpose'] } });
        expect(await monitoringCount()).toBe(0);

        // The owner adds Project monitoring for the writer only, one task at most.
        const offer = await offerSource({ grant_id: topics.grant_id, expected_revision: topics.revision, purposes: ['project_topic', 'project_monitoring'],
          member_scope: 'selected', member_user_ids: [writer], max_tasks: 1 });
        expect(offer.grant_id).toBe(topics.grant_id);
        // A viewer cannot propose; a writer the offer does not name is asked about, not drafted.
        await expect(propose(viewer, writerAgent, 'viewer')).rejects.toMatchObject({ statusCode: 403 });
        expect(await propose(other, otherAgent, 'other')).toMatchObject({ proposal: null, resource_request: { exceeded: ['member'] } });

        // Within it: drafted for the Project owner's approval of scope and budget, then run as the writer, not the owner.
        const mine = await propose(writer, writerAgent, 'mine');
        expect(mine.proposal).toBeTruthy();
        expect(await monitoringCount()).toBe(1);
        await ownerApproves(mine);
        const first = mine.monitoring_id!;
        expect((await tasks())[first]).toMatchObject({ user_id: writer, status: 'active' });
        expect(await uses()).toEqual([expect.objectContaining({ subject_kind: 'project_monitoring', subject_id: first, responsible_user_id: writer, status: 'active', purpose: 'project_monitoring', request_proposal_id: null })]);
        const active = (await service().state(identity, project, { monitoringId: first })).active!;

        // Pausing hands nothing over (any writer); resuming makes the resumer the person it runs as, so only one the offer
        // covers resumes it at once — another writer's resume is asked of the owner and leaves it paused.
        await service().setPaused(as(other), project, active.id, true);
        expect(await service().setPaused(as(other), project, active.id, false)).toMatchObject({ state: 'requested', action: 'resume', exceeded: expect.arrayContaining(['member']) });
        expect((await db.pool.query('SELECT paused FROM project_information_monitorings WHERE id=$1', [first])).rows[0]).toEqual({ paused: 1 });
        await service().setPaused(as(writer), project, active.id, false);
        expect((await tasks())[first]).toMatchObject({ user_id: writer, status: 'active' });
        // Retimed in place within the approval by the writer; another writer outside the offer only asks the owner.
        const every = (minutes: number) => ({ digest_time: '07:00', recent_window_candidates: 100, collection: { kind: 'interval' as const, every_minutes: minutes } });
        await service().details(as(writer), project, { expected_version_id: active.id, schedule: every(90) });
        const retimed = (await service().state(identity, project, { monitoringId: first })).active!;
        expect(await service().details(as(other), project, { expected_version_id: retimed.id, schedule: every(30) }))
          .toMatchObject({ state: 'requested', action: 'retime', exceeded: expect.arrayContaining(['member']) });
        expect((await service().state(identity, project, { monitoringId: first })).active!.id).toBe(retimed.id);
        // Run now as the writer under the offer; the other writer may not read the Source through it.
        const started = await service().start(as(writer), project, { version_id: retimed.id, config_hash: retimed.config_hash, kind: 'check', idempotency_key: 'writer-now' });
        expect((await db.pool.query('SELECT created_by_user_id FROM project_operations WHERE id=$1', [started.id])).rows[0]).toEqual({ created_by_user_id: writer });
        await expect(service().start(as(other), project, { version_id: retimed.id, config_hash: retimed.config_hash, kind: 'check', idempotency_key: 'other-now' }))
          .rejects.toMatchObject({ statusCode: 403 });

        // Another monitoring of the same Source passes the offer's task cap: the owner is asked; approving it drafts exactly
        // that one as the writer's for the Project owner, whose approval then runs it as the writer.
        const second = await propose(writer, writerAgent, 'second');
        expect(second).toMatchObject({ proposal: null, resource_request: { exceeded: ['max_tasks'] } });
        const requestId = second.resource_request!.request_id;
        await new PgProposalApplyService(config(), createDefaultProposalApplierRegistry()).accept(requestId, identity, { ownerCardDecision: true });
        const drafted = (await db.pool.query<{ id: string; monitoring_id: string }>(`SELECT pr.id,v.monitoring_id FROM proposals pr JOIN project_information_monitoring_versions v ON v.proposal_id=pr.id
          WHERE pr.project_id=$1 AND pr.proposal_type='project_information_monitoring_activation' AND pr.status='pending' AND pr.created_by_user_id=$2`, [project, writer])).rows;
        expect(drafted).toHaveLength(1);
        expect(drafted[0]!.monitoring_id).not.toBe(first);
        const deps = (await db.pool.query<{ id: string }>(`SELECT id FROM proposals WHERE id=(SELECT payload_json->>'history_proposal_id' FROM proposals WHERE id=$1) AND status='pending'`, [drafted[0]!.id])).rows;
        await ownerApproves({ proposal: { id: drafted[0]!.id }, dependencies: deps.map(dep => ({ id: dep.id, status: 'pending' })) });
        expect((await tasks())[drafted[0]!.monitoring_id]).toMatchObject({ user_id: writer });
        expect((await uses()).filter(use => use.status === 'active').map(use => [use.subject_id, use.request_proposal_id])).toEqual([[first, null], [drafted[0]!.monitoring_id, requestId]]);

        // Revoked: the next scheduled collection of the monitoring under the offer is refused as the writer's and reads
        // nothing; the owner's authority is never used in its place.
        const revoked = await op(owner, 'project.resource_grant.revoke', { project_id: project, grant_id: offer.grant_id });
        expect(revoked.http_status, JSON.stringify(revoked.body)).toBe(200);
        const before = (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM project_operations WHERE project_id=$1 AND progress_json->>'purpose'='information_monitoring' AND progress_json->>'monitoring_id'=$2", [project, first])).rows[0]!.n;
        const slot = new Date(Date.now() - 1000);
        await db.pool.query("UPDATE scheduler_tasks SET next_run_at=$1 WHERE task_key=$2", [slot.toISOString(), first]);
        await db.pool.query("UPDATE project_operations SET status='completed' WHERE project_id=$1", [project]);
        await heartbeat(new Date(slot.getTime() + 500));
        expect((await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM project_operations WHERE project_id=$1 AND progress_json->>'purpose'='information_monitoring' AND progress_json->>'monitoring_id'=$2", [project, first])).rows[0]!.n).toBe(before);
        expect((await tasks())[first]).toMatchObject({ user_id: writer, metadata_json: { blocked_reason: 'permission_changed' } });
        expect((await uses()).find(use => use.subject_id === first)).toMatchObject({ status: 'ended' });
        await expect(service().start(as(writer), project, { version_id: retimed.id, config_hash: retimed.config_hash, kind: 'check', idempotency_key: 'after-revoke' })).rejects.toMatchObject({ statusCode: 403 });
      });

      it('lets a covered writer create processing rules on it only with the offered actions, asks the owner beyond them, and pauses them on revoking', async () => {
        if (!db.available) return;
        await members();
        const create = (user: string, agentId: string, actions: Record<string, boolean>) => op(user, 'source.processing.rule.create', { source_channel_id: channel, rule: rule(agentId, actions) });
        const body = (out: { body: unknown }) => (out.body as { data: Record<string, any> }).data;

        // Offered for Project monitoring only: a rule is another purpose, so the owner is asked and nothing is created.
        const monitoringOnly = await offerSource({ purposes: ['project_monitoring'] });
        const asked = await create(writer, writerAgent, { mark_items: true });
        expect(asked.http_status, JSON.stringify(asked.body)).toBe(201);
        expect(body(asked)).toMatchObject({ state: 'requested', exceeded: ['purpose'], source_channel_id: channel });
        expect((await db.pool.query('SELECT count(*)::int AS n FROM source_post_processing_rules WHERE source_channel_id=$1', [channel])).rows[0].n).toBe(0);

        // Offered for rules that only mark items, to the writer.
        const offer = await offerSource({ grant_id: monitoringOnly.grant_id, expected_revision: monitoringOnly.revision, purposes: ['project_monitoring', 'processing_rule'],
          member_scope: 'selected', member_user_ids: [writer], outputs: ['mark_items', 'project_recommendations'] });
        const made = await create(writer, writerAgent, { mark_items: true });
        expect(made.http_status, JSON.stringify(made.body)).toBe(201);
        const ruleId = body(made).id as string;
        expect(body(made)).toMatchObject({ project_id: project, created_by_user_id: writer, status: 'active' });
        expect(await uses()).toEqual([expect.objectContaining({ subject_kind: 'source_processing_rule', subject_id: ruleId, responsible_user_id: writer, purpose: 'processing_rule', status: 'active' })]);
        // A rule for no Project (or another one) is not the offer's work.
        expect([403, 404]).toContain((await op(writer, 'source.processing.rule.create', { source_channel_id: channel, rule: { ...rule(writerAgent, { mark_items: true }), project_id: undefined } })).http_status);
        expect((await db.pool.query('SELECT count(*)::int AS n FROM source_post_processing_rules WHERE source_channel_id=$1', [channel])).rows[0].n).toBe(1);
        // An action beyond the offer, or a writer it does not name: asked, not created.
        const digest = await create(writer, writerAgent, { batch_digest: true });
        expect(body(digest)).toMatchObject({ state: 'requested', exceeded: ['output'] });
        expect(body(await create(other, otherAgent, { mark_items: true }))).toMatchObject({ state: 'requested', exceeded: ['member'] });
        // A viewer of the Project is refused outright.
        expect((await create(viewer, writerAgent, { mark_items: true })).http_status).toBeGreaterThanOrEqual(403);
        // Changing it to an action beyond the offer asks the owner and changes nothing; within it the change applies.
        const widened = await op(writer, 'source.processing.rule.update', { source_channel_id: channel, rule_id: ruleId, changes: { actions_json: { mark_items: true, batch_digest: true } } });
        expect(widened.http_status, JSON.stringify(widened.body)).toBe(200);
        expect(body(widened)).toMatchObject({ state: 'requested', exceeded: ['output'] });
        expect((await db.pool.query('SELECT actions_json FROM source_post_processing_rules WHERE id=$1', [ruleId])).rows[0].actions_json).toMatchObject({ batch_digest: false });
        const renamed = await op(writer, 'source.processing.rule.update', { source_channel_id: channel, rule_id: ruleId, changes: { name: 'Project triage v2' } });
        expect(renamed.http_status, JSON.stringify(renamed.body)).toBe(200);
        // The writer reads their own rule's settings; another writer reads only its status.
        const { SourcePostProcessingService } = await import('../src/modules/sources/postProcessing/service.js');
        const listed = async (user: string) => (await new SourcePostProcessingService(db.pool, config()).listRules(as(user), channel)).find(r => r.id === ruleId);
        expect(await listed(writer)).toMatchObject({ name: 'Project triage v2', actions_json: expect.objectContaining({ mark_items: true }) });
        expect(await listed(other)).toMatchObject({ actions_json: null, input_config_json: null });

        // The owner approves the digest rule: created once, exactly as asked, as the writer's, on that approval.
        const requestId = body(digest).request_id as string;
        await new PgProposalApplyService(config(), createDefaultProposalApplierRegistry()).accept(requestId, identity, { ownerCardDecision: true });
        const approved = (await db.pool.query<{ id: string; created_by_user_id: string; actions_json: Record<string, boolean> }>("SELECT id,created_by_user_id,actions_json FROM source_post_processing_rules WHERE source_channel_id=$1 AND id<>$2", [channel, ruleId])).rows;
        expect(approved).toEqual([expect.objectContaining({ created_by_user_id: writer, actions_json: expect.objectContaining({ batch_digest: true }) })]);
        expect((await uses()).find(use => use.subject_id === approved[0]!.id)).toMatchObject({ request_proposal_id: requestId, status: 'active' });

        // The writer dispatches a run of their rule under the offer; another writer it does not cover may not.
        const jobs = async () => (await db.pool.query("SELECT count(*)::int AS n FROM jobs WHERE job_type='source_post_processing_event' AND payload_json->>'rule_id'=$1", [ruleId])).rows[0].n as number;
        const dispatched = await op(writer, 'source.processing.rule.dispatch', { source_channel_id: channel, rule_id: ruleId, mode: 'run' });
        expect(dispatched.http_status, JSON.stringify(dispatched.body)).toBe(202);
        expect([403, 404]).toContain((await op(other, 'source.processing.rule.dispatch', { source_channel_id: channel, rule_id: ruleId, mode: 'run' })).http_status);
        expect(await jobs()).toBe(1);
        // Revoked: the rule under the offer is paused at once and its use ends; nothing more runs on the owner's Source.
        expect((await op(owner, 'project.resource_grant.revoke', { project_id: project, grant_id: offer.grant_id })).http_status).toBe(200);
        expect((await db.pool.query('SELECT status FROM source_post_processing_rules WHERE id=$1', [ruleId])).rows[0]).toEqual({ status: 'paused' });
        expect((await uses()).find(use => use.subject_id === ruleId)).toMatchObject({ status: 'ended' });
        const run = await op(writer, 'source.processing.rule.dispatch', { source_channel_id: channel, rule_id: ruleId, mode: 'run' });
        expect([403, 404]).toContain(run.http_status);
        expect(await jobs()).toBe(1);
      });
    });
  });

  describe("changes beyond the offer", () => {
    // ADR 0039 §2 on real PostgreSQL with a simulated arXiv Source (nothing is fetched or run by a model). A Project writer
    // changing existing work on another member's Project Source beyond that owner's offer — retiming a monitoring in place,
    // resuming one, changing or resuming a processing rule (widening its actions included) — changes nothing: the owner is
    // asked on a private card frozen at the target, the operation and its version. Approved, exactly that applies once, as
    // the requester, rechecked then; declined, expired or the target changed meanwhile, nothing applies. A viewer asks nothing.
    const { db, space, owner, project, channel, identity, config, service, scope, offerSource } = fixture;
    const writer = randomUUID(), other = randomUUID(), third = randomUUID(), viewer = randomUUID(), otherAgent = randomUUID(), writerAgent = randomUUID();
    const as = (userId: string) => ({ spaceId: space, userId });
    // The session identity seam is cleared even when a request fails before `decline` clears it.
    afterEach(async () => { (await import('../src/modules/auth/identity.js')).__setAuthIdentityForTests(null); });
    async function members() {
      for (const [user, role] of [[writer, 'member'], [other, 'member'], [third, 'member'], [viewer, 'viewer']] as const) {
        await seedSpaceMember(db.pool, { space, user });
        await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'active',now(),now())", [randomUUID(), space, project, user, role]);
      }
      await seedAgentWithVersion(db.pool, { agent: otherAgent, version: randomUUID(), space, owner: other });
      await seedAgentWithVersion(db.pool, { agent: writerAgent, version: randomUUID(), space, owner: writer });
    }
    async function op(user: string, name: string, input: Record<string, unknown>) {
      const { operationRuntime } = await import('../src/modules/systemActions/operations/runtime.js');
      const { sessionActor } = await import('../src/modules/systemActions/operations/actor.js');
      return (await operationRuntime(config())).execute(name, input, sessionActor(as(user)), randomUUID(), randomUUID());
    }
    const data = (out: { body: unknown }) => (out.body as { data: Record<string, any> }).data;
    const apply = () => new PgProposalApplyService(config(), createDefaultProposalApplierRegistry());
    const ownerApproves = (requestId: string) => apply().accept(requestId, identity, { ownerCardDecision: true });
    /** The Source owner declines their card on the proposals route, as the Proposals page does. */
    async function decline(proposalId: string) {
      const { buildModuleServer } = await import('./support/moduleServer.js');
      const { systemActionsModule } = await import('../src/modules/systemActions/index.js');
      const { proposalsModule } = await import('../src/modules/proposals/index.js');
      const { policyModule } = await import('../src/modules/policy/index.js');
      const { __setAuthIdentityForTests } = await import('../src/modules/auth/identity.js');
      const app = buildModuleServer(config(), [systemActionsModule, proposalsModule, policyModule]);
      try {
        __setAuthIdentityForTests({ spaceId: space, userId: owner });
        const out = await app.inject({ method: 'POST', url: `/api/v1/proposals/${proposalId}/reject`, headers: { 'idempotency-key': randomUUID() }, payload: {} });
        expect(out.statusCode, out.body).toBe(200);
      } finally {
        __setAuthIdentityForTests(null);
        await app.close();
      }
    }
    const statusOf = async (id: string) => (await db.pool.query<{ status: string }>('SELECT status FROM proposals WHERE id=$1', [id])).rows[0]!.status;
    const requests = async () => (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM proposals WHERE proposal_type='project_resource_request'")).rows[0]!.n;
    const every = (minutes: number) => ({ digest_time: '07:00', recent_window_candidates: 100, collection: { kind: 'interval' as const, every_minutes: minutes } });
    const hourly = (): ProjectMonitoringConfig => ({ ...scope(), schedule: every(60) });

    /** The owner's own hourly monitoring on their Source, confirmed and running (as them). */
    async function ownersMonitoring() {
      const proposed = await service().propose(identity, project, { config: hourly(), expected_active_version_id: null, idempotency_key: 'owner-hourly' });
      for (const dep of proposed.dependencies ?? []) await apply().accept(String(dep.id), identity);
      await apply().accept(String(proposed.proposal!.id), identity);
      const draft = (await service().state(identity, project)).draft!;
      await service().setPaused(identity, project, draft.id, false);
      const state = await service().state(identity, project);
      return { monitoringId: state.monitoring_id!, active: state.active! };
    }
    const monitoring = async (id: string) => (await db.pool.query<{ paused: number; active_version_id: string }>('SELECT paused,active_version_id FROM project_information_monitorings WHERE id=$1', [id])).rows[0]!;
    const collectsAs = async (id: string) => (await db.pool.query<{ user_id: string }>("SELECT user_id FROM scheduler_tasks WHERE task_type='project_information_monitoring' AND task_key=$1", [id])).rows[0]?.user_id;
    const everyOf = async (id: string) => ((await service().state(identity, project, { monitoringId: id })).active!.config.schedule!.collection as { every_minutes: number }).every_minutes;
    const versions = async (id: string) => (await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM project_information_monitoring_versions WHERE monitoring_id=$1', [id])).rows[0]!.n;
    const useOf = async (kind: string, id: string) => (await db.pool.query<{ responsible_user_id: string; request_proposal_id: string | null; status: string; outputs: string[] }>(
      "SELECT responsible_user_id,request_proposal_id,status,outputs FROM project_resource_grant_uses WHERE subject_kind=$1 AND subject_id=$2 AND status='active'", [kind, id])).rows;

    describe('Changing existing work on another member\'s Project Source beyond their offer asks them (ADR 0039 §2)', () => {
      it('asks the Source owner to retime or resume a monitoring, applies an approval once as the requester, and nothing on a change, decline or expiry', async () => {
        if (!db.available) return;
        await members();
        // The owner offers their Source for Project monitoring to the writer only.
        await offerSource({ member_scope: 'selected', member_user_ids: [writer] });
        const { monitoringId, active } = await ownersMonitoring();
        expect(await collectsAs(monitoringId)).toBe(owner);

        // The other writer retimes it directly: nothing changes; the owner is asked, frozen at this version.
        const retime = (user: string, version: string, minutes: number) => op(user, 'project.monitoring.details.update', { project_id: project, expected_version_id: version, schedule: every(minutes) });
        const asked = await retime(other, active.id, 30);
        expect(asked.http_status, JSON.stringify(asked.body)).toBe(200);
        expect(data(asked)).toMatchObject({ state: 'requested', exceeded: ['member'], id: active.id });
        const stale = data(asked).request_id as string;
        expect(await monitoring(monitoringId)).toMatchObject({ active_version_id: active.id, paused: 0 });
        expect(await everyOf(monitoringId)).toBe(60);
        expect(await collectsAs(monitoringId)).toBe(owner);
        // The requester sees it waiting; nobody else does.
        expect((await service().state(as(other), project, { monitoringId })).owner_request).toEqual({ request_id: stale, action: 'retime' });
        expect((await service().state(as(writer), project, { monitoringId })).owner_request).toBeNull();
        // The same ask while it waits is the same request.
        expect(data(await retime(other, active.id, 30)).request_id).toBe(stale);
        // A viewer is refused and asks nothing.
        const before = await requests();
        expect((await retime(viewer, active.id, 30)).http_status).toBeGreaterThanOrEqual(403);
        expect((await op(viewer, 'project.monitoring.state.update', { project_id: project, expected_version_id: active.id, paused: true })).http_status).toBeGreaterThanOrEqual(403);
        expect(await requests()).toBe(before);

        // The covered writer retimes it first: the approval of the request frozen at the earlier version applies nothing
        // and the card stays for the owner to decline.
        expect((await retime(writer, active.id, 120)).http_status).toBe(200);
        expect(await collectsAs(monitoringId)).toBe(writer);
        await expect(ownerApproves(stale)).rejects.toMatchObject({ statusCode: 409 });
        expect(await statusOf(stale)).toBe('pending');
        expect(await everyOf(monitoringId)).toBe(120);
        expect(await collectsAs(monitoringId)).toBe(writer);
        await decline(stale);

        // Asked again at the version now, and approved: exactly that timing applies, once, as the requester.
        const v2 = (await monitoring(monitoringId)).active_version_id;
        const fresh = data(await retime(other, v2, 30));
        expect(fresh).toMatchObject({ state: 'requested' });
        expect(fresh.request_id).not.toBe(stale);
        await ownerApproves(fresh.request_id);
        expect(await statusOf(fresh.request_id)).toBe('accepted');
        expect(await everyOf(monitoringId)).toBe(30);
        expect(await versions(monitoringId)).toBe(3);
        expect(await collectsAs(monitoringId)).toBe(other);
        expect(await useOf('project_monitoring', monitoringId)).toEqual([expect.objectContaining({ responsible_user_id: other, request_proposal_id: fresh.request_id })]);
        // Deciding it again applies nothing more.
        await ownerApproves(fresh.request_id).catch(() => null);
        expect(await versions(monitoringId)).toBe(3);
        expect((await service().state(as(other), project, { monitoringId })).owner_request).toBeNull();

        // Paused by anyone; a third writer's resume is asked of the owner and it stays paused.
        const v3 = (await monitoring(monitoringId)).active_version_id;
        expect((await op(third, 'project.monitoring.state.update', { project_id: project, expected_version_id: v3, paused: true })).http_status).toBe(200);
        const resume = (user = third) => op(user, 'project.monitoring.state.update', { project_id: project, expected_version_id: v3, paused: false });
        const declined = data(await resume());
        expect(declined).toMatchObject({ state: 'requested', exceeded: ['member'] });
        expect(await monitoring(monitoringId)).toMatchObject({ paused: 1 });
        expect((await service().state(as(third), project, { monitoringId })).owner_request).toMatchObject({ action: 'resume' });
        // Declined: nothing happens; asking again is a new request.
        await decline(declined.request_id);
        expect(await monitoring(monitoringId)).toMatchObject({ paused: 1 });
        const expiring = data(await resume());
        expect(expiring.request_id).not.toBe(declined.request_id);
        // Expired unanswered: it can no longer be approved, and nothing happens.
        await db.pool.query("UPDATE proposals SET expires_at=now()-interval '1 second' WHERE id=$1", [expiring.request_id]);
        await expect(ownerApproves(expiring.request_id)).rejects.toMatchObject({ statusCode: 409 });
        expect(await monitoring(monitoringId)).toMatchObject({ paused: 1 });
        // Resumed meanwhile by someone covered, a later approval of the resume applies nothing.
        const late = data(await resume());
        expect((await resume(writer)).http_status).toBe(200);
        expect(await collectsAs(monitoringId)).toBe(writer);
        await expect(ownerApproves(late.request_id)).rejects.toMatchObject({ statusCode: 409 });
        expect(await collectsAs(monitoringId)).toBe(writer);
        await decline(late.request_id);
        // Paused again and approved: it resumes once, as the requester.
        expect((await op(third, 'project.monitoring.state.update', { project_id: project, expected_version_id: v3, paused: true })).http_status).toBe(200);
        const approved = data(await resume());
        await ownerApproves(approved.request_id);
        expect(await monitoring(monitoringId)).toMatchObject({ paused: 0, active_version_id: v3 });
        expect(await collectsAs(monitoringId)).toBe(third);
      });

      it('asks the Source owner to widen or take over a processing rule, applies exactly that change once as the requester, and nothing once the rule changed', async () => {
        if (!db.available) return;
        await members();
        await offerSource({ purposes: ['processing_rule'], member_scope: 'selected', member_user_ids: [writer], outputs: ['mark_items'] });
        const marks = { batch_digest: false, per_item_summary: false, extract_evidence: false, create_proposals: false, mark_items: true };
        const made = await op(writer, 'source.processing.rule.create', { source_channel_id: channel, rule: { name: 'Triage', trigger_type: 'manual', agent_id: writerAgent, project_id: project, actions_json: marks } });
        expect(made.http_status, JSON.stringify(made.body)).toBe(201);
        const ruleId = data(made).id as string;
        const update = (user: string, changes: Record<string, unknown>) => op(user, 'source.processing.rule.update', { source_channel_id: channel, rule_id: ruleId, changes });
        const rule = async () => (await db.pool.query<{ status: string; responsible_user_id: string; agent_id: string; actions_json: Record<string, boolean>; trigger_type: string }>(
          'SELECT status,responsible_user_id,agent_id,actions_json,trigger_type FROM source_post_processing_rules WHERE id=$1', [ruleId])).rows[0]!;

        // The covered writer widens its actions beyond the offer: nothing changes, the owner is asked.
        const widen = await update(writer, { actions_json: { ...marks, batch_digest: true } });
        expect(widen.http_status, JSON.stringify(widen.body)).toBe(200);
        expect(data(widen)).toMatchObject({ state: 'requested', exceeded: ['output'], source_channel_id: channel });
        expect((await rule()).actions_json).toMatchObject({ batch_digest: false });
        expect(await useOf('source_processing_rule', ruleId)).toEqual([expect.objectContaining({ responsible_user_id: writer, outputs: ['mark_items'], request_proposal_id: null })]);
        // A viewer asks nothing.
        const before = await requests();
        expect((await update(viewer, { actions_json: { ...marks, batch_digest: true } })).http_status).toBeGreaterThanOrEqual(403);
        expect(await requests()).toBe(before);

        // Approved: exactly that change applies once, as the writer, on the approval's own use.
        await ownerApproves(data(widen).request_id);
        expect(await rule()).toMatchObject({ actions_json: expect.objectContaining({ batch_digest: true, mark_items: true }), responsible_user_id: writer });
        expect(await useOf('source_processing_rule', ruleId)).toEqual([expect.objectContaining({ responsible_user_id: writer, request_proposal_id: data(widen).request_id, outputs: ['batch_digest', 'mark_items'] })]);
        await ownerApproves(data(widen).request_id).catch(() => null);
        expect(await useOf('source_processing_rule', ruleId)).toHaveLength(1);

        // The other writer (not covered) pauses it, then resumes it with their Agent: asked; it stays paused and the writer's.
        expect((await update(other, { status: 'paused' })).http_status).toBe(200);
        const takeOver = data(await update(other, { status: 'active', agent_id: otherAgent }));
        expect(takeOver).toMatchObject({ state: 'requested', exceeded: expect.arrayContaining(['member']) });
        expect(await rule()).toMatchObject({ status: 'paused', responsible_user_id: writer });
        // The rule changes before the owner answers: the frozen change applies nothing, and the card stays.
        expect((await update(writer, { trigger_type: 'items_materialized' })).http_status).toBe(200);
        await expect(ownerApproves(takeOver.request_id)).rejects.toMatchObject({ statusCode: 409, responseBody: { code: 'source_rule_changed' } });
        expect(await statusOf(takeOver.request_id)).toBe('pending');
        expect(await rule()).toMatchObject({ status: 'paused', responsible_user_id: writer, trigger_type: 'items_materialized' });
        // In the Project's conversation the same resume says it is waiting for the owner, never that it resumed.
        const seeded = await seedCalendarRun(db.pool, { space, instructingUser: third });
        await db.pool.query('UPDATE sessions SET project_id=$2 WHERE id=$1', [seeded.session_id, project]);
        await linkProjectAgent(db.pool, { space, project, agent: seeded.agent_id, user: seeded.instructed_by_user_id! });
        const thirdTurn = (await db.pool.query('UPDATE runs SET project_id=$2 WHERE id=$1 RETURNING *', [seeded.id, project])).rows[0];
        const told = await new CliAgentToolTransport(config()).call(thirdTurn, { name: 'schedule.set_status', id: randomUUID(), arguments: { category: 'source_processing_rule', id: ruleId, status: 'active' } }) as OperationToolResponse;
        expect(told.httpStatus, JSON.stringify(told.body)).toBe(200);
        expect(data(told as never)).toMatchObject({ status: 'paused', owner_request: { status: 'pending' }, explanation: expect.stringMatching(/^Waiting for the Source owner: nothing changed yet/) });
        expect(await rule()).toMatchObject({ status: 'paused', responsible_user_id: writer });
        // Asked again at the rule as it is now and approved: it resumes as the other writer, with their Agent.
        const again = data(await update(other, { status: 'active', agent_id: otherAgent }));
        expect(again.request_id).not.toBe(takeOver.request_id);
        await ownerApproves(again.request_id);
        expect(await rule()).toMatchObject({ status: 'active', responsible_user_id: other, agent_id: otherAgent });
        expect(await useOf('source_processing_rule', ruleId)).toEqual([expect.objectContaining({ responsible_user_id: other, request_proposal_id: again.request_id })]);
      });
    });
  });
});
