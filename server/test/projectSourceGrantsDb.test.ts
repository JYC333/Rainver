import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SourceGoalBindingSpec } from "@rainver/protocol";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { SourceGoalService, type GoalExecutionPort } from "../src/modules/sources/goals/service.js";
import { runSourceGoalTick } from "../src/modules/sources/goals/worker.js";
import { SourceRecipeCreateService } from "../src/modules/sources/sourceRecipes/recipeCreateService.js";
import { SourceRecipeDryRunService } from "../src/modules/sources/sourceRecipes/recipeDryRunService.js";
import { seedCustomSourceWorld, upsertCustomSourceSpacePolicy } from "./support/customSourceWorld.js";
import { sourcePolicyEnvelope } from "./support/customSourceFixtures.js";
import { seedProjectMainlineRoom, seedRun, seedSpaceMember } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { previewNow } from "./support/sourceGoalPreview.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { withTransaction } from "../src/db/tx.js";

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
  config = { ...loadConfig({}), databaseUrl: db.connectionUri, rainverHome: root, artifactStorageRoot: join(root, "artifacts") };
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
    const approved = await decide(owner, capped.source_requests[0].request_id, "accept");
    expect(approved.statusCode, approved.body).toBe(200);
    expect(await goalRow(third.goal)).toMatchObject({ status: "running", active_version_id: third.version });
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
    const { endProjectDataConsents } = await import("../src/modules/plugins/dataGrantRepository.js");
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
