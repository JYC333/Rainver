import { composeDatabaseReadPort } from "../src/composition/databaseReadAuthority.js";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { RUN_DETAILS_BATCH, type RunDetailsPage } from "@rainver/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { contentDecisionFromDb } from "../src/modules/access/contentAccessQuery.js";
import { roomRunReadAccessSql } from "../src/modules/access/contentAccessSql.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { __setRunsIdentityForTests } from "../src/modules/runs/routes.js";
import { readRunDetails, runDetailOf } from "../src/modules/runs/runDetails.js";
import { PgRunToolIdentityRepository } from "../src/modules/runs/runToolIdentityRepository.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { seedProjectMainlineRoom, seedRun, seedServerHost, seedSpaceMember } from "./support/domainSeeds.js";
import { useTestDatabase } from "./support/testDatabase.js";

// A page of Runs read at once (`GET /runs/details`) against each Run's own read (`GET /runs/:id`), on real PostgreSQL:
// every reader gets the same answer both ways, one Run's refusal or failure is its own, and the set costs the queries
// of one Run.

const SPACE = "11111111-1111-4111-8111-1111111111d1";
const OTHER_SPACE = "11111111-1111-4111-8111-1111111111d2";
const PROJECT = "22222222-2222-4222-8222-2222222222d1";
const OTHER_PROJECT = "22222222-2222-4222-8222-2222222222d2";
const FOLDER = "66666666-6666-4666-8666-6666666666d1";
const ROOM = "77777777-7777-4777-8777-7777777777d1";
const SESSION = "88888888-8888-4888-8888-8888888888d1";
const NARROW_SESSION = "88888888-8888-4888-8888-8888888888d2";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaad1";
const MEMBER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbd1";
const ADMIN = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
const PEER = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeed1";
const OUTSIDER = "cccccccc-cccc-4ccc-8ccc-ccccccccccd1";
const AGENT = "33333333-3333-4333-8333-3333333333d1";
const VERSION = "44444444-4444-4444-8444-4444444444d1";
const OTHER_AGENT = "33333333-3333-4333-8333-3333333333d2";
const OTHER_VERSION = "44444444-4444-4444-8444-4444444444d2";
const PROVIDER = "99999999-9999-4999-8999-9999999999d1";
const MACHINE = "ffffffff-ffff-4fff-8fff-fffffffffff1";
const HOST = "ffffffff-ffff-4fff-8fff-fffffffffff2";
const SERVER_HOST = "ffffffff-ffff-4fff-8fff-fffffffffff4";
const LOCATION = "ffffffff-ffff-4fff-8fff-fffffffffff3";
const SERVER_LOCATION = "ffffffff-ffff-4fff-8fff-fffffffffff5";
const SHARED_BATCH = "abababab-abab-4bab-8bab-abababababd1";
const WITHHELD_BATCH = "abababab-abab-4bab-8bab-abababababd2";
const HIDDEN_BATCH = "abababab-abab-4bab-8bab-abababababd3";
const TASK = "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdd1";
const PRIVATE_TASK = "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdd2";

const id = (suffix: string) => `55555555-5555-4555-8555-5555555555${suffix}`;
/** One Run for each rule that decides what a reader gets of it. */
const RUNS = {
  room: id("d1"), roomSecond: id("d2"), roomSummary: id("d3"), roomPrivate: id("d4"), narrowAudience: id("d5"),
  spaceSummary: id("e1"), grantedFull: id("e2"), grantedSummary: id("e3"), grantRevoked: id("e4"), spacePrivate: id("e5"),
  otherProject: id("e6"), ownerOnly: id("e7"), comparison: id("e8"), draftRefused: id("e9"),
  otherSpace: id("f1"),
} as const;
const MISSING = id("ff");
const ALL = [...Object.values(RUNS), MISSING];
type RunName = keyof typeof RUNS;

/** What each reader gets of each Run; a Run not listed is not theirs to see. */
const EXPECTED: Record<string, { space: string; levels: Partial<Record<RunName, "full" | "summary">> }> = {
  [OWNER]: { space: SPACE, levels: {
    room: "full", roomSecond: "full", roomSummary: "full", roomPrivate: "full", narrowAudience: "full", spaceSummary: "full",
    grantedFull: "full", grantedSummary: "full", grantRevoked: "full", spacePrivate: "full", otherProject: "full", ownerOnly: "full",
    // Never its body, not even to its owner: only the comparison's publication releases it.
    comparison: "summary",
  } },
  // In the Project and on the Room's roster.
  [MEMBER]: { space: SPACE, levels: { room: "full", roomSecond: "full", roomSummary: "summary", spaceSummary: "summary", grantedFull: "full", grantedSummary: "summary", comparison: "summary" } },
  // Oversight reads Space content in full, but neither a Room it is not in nor an owner-only Run.
  [ADMIN]: { space: SPACE, levels: { spaceSummary: "full", grantedFull: "full", grantedSummary: "full", grantRevoked: "full", spacePrivate: "full", comparison: "summary" } },
  // In the Space alone.
  [PEER]: { space: SPACE, levels: { spaceSummary: "summary", comparison: "summary" } },
  [OUTSIDER]: { space: OTHER_SPACE, levels: { otherSpace: "full" } },
};

const db = useTestDatabase(import.meta.filename, { max: 4 });
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
let app: FastifyInstance;

/** A valid safe snapshot of one attempt; `readable: false` stores one no reader can be shown. */
async function snapshot(runId: string, attempt: number, readable = true) {
  const control = randomUUID(), delivery = randomUUID(), snapshotId = randomUUID();
  await q("INSERT INTO execution_control_snapshots(id,space_id,run_id,snapshot_json,created_at) VALUES($1,$2,$3,'{}'::jsonb,now())", [control, SPACE, runId]);
  await q(`INSERT INTO invocation_deliveries(id,space_id,invocation_id,attempt,execution_control_snapshot_id,runtime_key,renderer_version,delivery_metadata_json,created_at)
    VALUES($1,$2,$3,$4,$5,'opencode','test.v1','{}'::jsonb,now())`, [delivery, SPACE, runId, attempt, control]);
  const safe = {
    id: snapshotId, invocation_id: runId, delivery_id: delivery, attempt, space_id: SPACE, actor: { type: "user", user_id: OWNER },
    project_id: null, project_folder_id: null, agent_id: null, work_context_scope_id: null, runtime_session_binding_ref: null,
    control_ref: { type: "execution_control_snapshot", id: control }, setup_ref: null,
    governing_policy_version_refs: [{ type: "runtime_context_policy", id: "policy-1", version: "1" }],
    audit_refs: { delivery_id: delivery, invocation_snapshot_id: snapshotId, execution_control_snapshot_id: control, usage_source_id: `usage-${delivery}` },
    source_refs: [], included_item_hashes: [], dropped_items: [],
    budget: {
      model: "model-1", model_catalog_version: "catalog-v1", tokenizer_version: "tokenizer-v1", total_window_tokens: 100, reserved_output_tokens: 20,
      provider_overhead_tokens: 5, planned_prompt_tokens: 10, allocations: { current_input: 10 },
      decisions: [{ item_id: "item-1", decision: "included", reason: "required", planned_tokens: 10 }], overflow_blockers: [],
    },
    renderer_version: "test.v1", planned_tokens: 10, actual_tokens: null, delivered_at: null, acknowledgement: null, checkpoint_cursor: 0,
    capture_status: "complete", error_code: null, created_at: "2026-08-08T00:00:00.000Z",
  };
  await q(`INSERT INTO invocation_snapshots(id,space_id,invocation_id,delivery_id,attempt,safe_snapshot_json,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6::jsonb,'accepted',now(),now())`, [snapshotId, SPACE, runId, delivery, attempt, JSON.stringify(readable ? safe : { unreadable: "SECRET STORED TEXT" })]);
  return snapshotId;
}

/** Work on the shared Host, so who may see it is decided by its Runs alone. */
async function batch(change: string, runIds: string[], state: string, generation: number) {
  const workspace = randomUUID();
  await q(`INSERT INTO execution_workspaces(id,space_id,project_id,workspace_location_id,execution_host_id,owner_kind,session_id,generation,state,target_ref)
    VALUES($1,$2,$3,$4,$5,'conversation',$6,$7,'ready','refs/heads/dev')`, [workspace, SPACE, PROJECT, SERVER_LOCATION, SERVER_HOST, SESSION, generation]);
  await q(`INSERT INTO workspace_change_sets(id,workspace_id,space_id,generation,sequence,state,originating_run_id,root_run_id,source_commit)
    VALUES($1,$2,$3,$4,1,$5,$6,$6,$7)`, [change, workspace, SPACE, generation, state, runIds[0], "b".repeat(40)]);
  for (const runId of runIds) await q("INSERT INTO execution_workspace_runs(run_id,workspace_id,space_id,change_set_id,checkpoint_state) VALUES($1,$2,$3,$4,'saved')", [runId, workspace, SPACE, change]);
}

beforeAll(async () => {
  if (!db.available) return;
  const now = new Date().toISOString();
  await q("INSERT INTO spaces(id,name,type,oversight_mode,created_at,updated_at) VALUES($1,'Team','team','full',$3,$3),($2,'Other','team','none',$3,$3)", [SPACE, OTHER_SPACE, now]);
  for (const [user, role] of [[OWNER, "owner"], [MEMBER, "member"], [ADMIN, "admin"], [PEER, "member"]] as const) await seedSpaceMember(db.pool, { space: SPACE, user, role, now });
  await seedSpaceMember(db.pool, { space: OTHER_SPACE, user: OUTSIDER, role: "owner", now });
  for (const [project, name] of [[PROJECT, "Research"], [OTHER_PROJECT, "Elsewhere"]] as const) {
    await q("INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,$4,'active',$5,$5)", [project, SPACE, OWNER, name, now]);
    await seedProjectMainlineRoom(db.pool, { space: SPACE, project, owner: OWNER, title: name, now });
  }
  for (const user of [MEMBER, ADMIN]) {
    await q("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',$5,$5)", [randomUUID(), SPACE, PROJECT, user, now]);
  }
  await q("INSERT INTO project_folders(id,space_id,project_id,name,kind,status,protected,system_managed,created_at,updated_at) VALUES($1,$2,$3,'repo','code','active',false,false,$4,$4)", [FOLDER, SPACE, PROJECT, now]);
  await q("INSERT INTO machines(id,owner_user_id,display_name,device_kind,created_at,updated_at) VALUES($1,$2,'Laptop','desktop',$3,$3)", [MACHINE, OWNER, now]);
  await q(`INSERT INTO hosts(id,owner_user_id,machine_id,name,kind,environment_kind,status,capabilities_json,created_at,updated_at)
    VALUES($1,$2,$3,'Laptop','remote','linux_native','online','{}'::jsonb,$4,$4)`, [HOST, OWNER, MACHINE, now]);
  await seedServerHost(db.pool, { id: SERVER_HOST, now });
  await q(`INSERT INTO workspace_locations(id,space_id,project_folder_id,execution_host_id,execution_host_kind,display_path,execution_ready,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,'remote','/repo',true,'active',$7,$7),($5,$2,$3,$6,'server','/shared',true,'stale',$7,$7)`, [LOCATION, SPACE, FOLDER, HOST, SERVER_LOCATION, SERVER_HOST, now]);
  await q("INSERT INTO rooms(id,space_id,project_id,created_by_user_id,title,status,created_at,updated_at,is_mainline) VALUES($1,$2,$3,$4,'Limited','active',$5,$5,false)", [ROOM, SPACE, PROJECT, OWNER, now]);
  await q("INSERT INTO room_user_members(id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES($1,$3,$4,$5,'owner','active',$7,$7),($2,$3,$4,$6,'member','active',$7,$7)",
    [randomUUID(), randomUUID(), SPACE, ROOM, OWNER, MEMBER, now]);
  for (const session of [SESSION, NARROW_SESSION]) await q("INSERT INTO sessions(id,space_id,project_id,room_id,title,status,created_at,updated_at) VALUES($1,$2,$3,$4,'Work','active',$5,$5)", [session, SPACE, PROJECT, ROOM, now]);
  // One conversation of the Room frozen to an audience without MEMBER.
  await q("INSERT INTO room_conversation_audiences(session_id,space_id,room_id,project_id,frozen_by_invitation_id,created_at) VALUES($1,$2,$3,$4,NULL,$5)", [NARROW_SESSION, SPACE, ROOM, PROJECT, now]);
  await q("INSERT INTO room_conversation_audience_members(space_id,session_id,user_id,created_at) VALUES($1,$2,$3,$4)", [SPACE, NARROW_SESSION, OWNER, now]);
  await q(`INSERT INTO model_providers(id,space_id,owner_user_id,name,provider_type,base_url,default_model,enabled,capabilities_json,config_json,created_at,updated_at)
    VALUES($1,$2,$3,'Test Provider','openai','https://example.invalid/v1','test-model',true,'{}'::jsonb,'{}'::jsonb,$4,$4)`, [PROVIDER, SPACE, OWNER, now]);
  await q("INSERT INTO model_provider_space_grants(id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at) VALUES($1,$2,$3,$4,$4,true,true,$5,$5)", [randomUUID(), PROVIDER, SPACE, OWNER, now]);

  let seeded = false;
  for (const runId of Object.values(RUNS)) {
    if (runId === RUNS.otherSpace) { await seedRun(db.pool, { id: runId, space: OTHER_SPACE, owner: OUTSIDER, agent: OTHER_AGENT, version: OTHER_VERSION, now }); continue; }
    await seedRun(db.pool, { id: runId, space: SPACE, owner: OWNER, agent: AGENT, version: VERSION, now, existingAgent: seeded });
    seeded = true;
  }
  const isolated = { execution_workspace_version: 1 };
  const set = (name: RunName, values: Record<string, unknown>) => q(
    `UPDATE runs SET ${Object.keys(values).map((column, index) => `${column}=$${index + 2}`).join(",")} WHERE id=$1`,
    [RUNS[name], ...Object.values(values).map(value => value !== null && typeof value === "object" ? JSON.stringify(value) : value)]);
  const inRoom = { session_id: SESSION, project_id: PROJECT, project_folder_id: FOLDER, workspace_location_id: LOCATION, contract_snapshot_json: isolated };
  for (const name of ["room", "roomSecond"] as const) {
    await set(name, { ...inRoom, runtime_key: "codex_cli", model_provider_id: PROVIDER, output_json: { summary: `Body of ${name}` }, error_message: `Trouble in ${name}` });
  }
  await set("roomSummary", { ...inRoom, access_level: "summary", output_json: { summary: "SECRET BODY" }, error_message: "SECRET ERROR", contract_snapshot_json: { ...isolated, workflow_input_json: { secret: "SECRET INPUT" } } });
  await set("roomPrivate", { ...inRoom, visibility: "private" });
  await set("narrowAudience", { ...inRoom, session_id: NARROW_SESSION });
  await set("spaceSummary", { access_level: "summary", output_json: { summary: "SECRET BODY" } });
  for (const name of ["grantedFull", "grantedSummary", "grantRevoked"] as const) await set(name, { visibility: "selected_users", access_level: "summary" });
  await set("spacePrivate", { visibility: "private" });
  await set("otherProject", { project_id: OTHER_PROJECT });
  await set("ownerOnly", { permission_snapshot_json: { sensitive_conversation: true } });
  await set("comparison", { contract_snapshot_json: { workflow_input_json: { project_research: { stage_key: "monitor_compare" } } }, output_json: { summary: "SECRET BODY" } });
  // A plugin Note draft without its frozen inputs: its domain refuses it to everyone.
  await set("draftRefused", { capability_id: "plugin_note_draft" });
  for (const [name, level, revoked] of [["grantedFull", "full", null], ["grantedSummary", "summary", null], ["grantRevoked", "full", now]] as const) {
    await q(`INSERT INTO content_access_grants(id,space_id,resource_type,resource_id,grantee_user_id,access_level,granted_by_user_id,created_at,updated_at,revoked_at)
      VALUES($1,$2,'run',$3,$4,$5,$6,$7,$7,$8)`, [randomUUID(), SPACE, RUNS[name], MEMBER, level, OWNER, now, revoked]);
  }

  // What a Run's detail carries besides its row.
  await snapshot(RUNS.room, 2);
  await snapshot(RUNS.room, 1);
  await snapshot(RUNS.roomSecond, 1);
  for (const [task, visibility] of [[TASK, "space_shared"], [PRIVATE_TASK, "private"]] as const) {
    await q("INSERT INTO tasks(id,space_id,title,status,owner_user_id,visibility,access_level,created_by_user_id,created_at,updated_at) VALUES($1,$2,$3,'ready',$4,$5,'full',$4,$6,$6)",
      [task, SPACE, visibility === "private" ? "SECRET TASK" : "Write the report", OWNER, visibility, now]);
    for (const runId of [RUNS.room, RUNS.roomSecond]) await q("INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) VALUES($1,$2,$3,$4,'primary',$5)", [randomUUID(), SPACE, task, runId, now]);
  }
  const identities = new PgRunToolIdentityRepository(db.pool);
  await identities.issue({ id: RUNS.room, space_id: SPACE }, 60_000, "a".repeat(64));
  await identities.issue({ id: RUNS.roomSummary, space_id: SPACE }, 60_000, "c".repeat(64));
  await batch(SHARED_BATCH, [RUNS.room, RUNS.roomSecond], "open", 1);
  await batch(WITHHELD_BATCH, [RUNS.roomSecond, RUNS.roomSummary], "integrated", 2);
  await batch(HIDDEN_BATCH, [RUNS.roomPrivate, RUNS.roomSecond], "open", 3);
  app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [runsModule]);
});
afterEach(() => { __setRunsIdentityForTests(null); });
afterAll(async () => { await app?.close(); });

const get = (viewer: string, space: string, url: string) => {
  __setRunsIdentityForTests({ spaceId: space, userId: viewer });
  return app.inject({ method: "GET", url });
};
const detailsUrl = (runIds: readonly string[]) => `/api/v1/runs/details?${runIds.map(runId => `run_id=${runId}`).join("&")}`;
async function details(viewer: string, space: string, runIds: readonly string[]) {
  const response = await get(viewer, space, detailsUrl(runIds));
  expect(response.statusCode, response.body).toBe(200);
  return (response.json() as RunDetailsPage<Record<string, unknown>>).items;
}
const answers = (items: Awaited<ReturnType<typeof details>>) => Object.fromEntries(items.map(item => [item.run_id, "run" in item ? item.run : item.error]));

describe("a page of Runs read at once (real Postgres)", () => {
  it.each(Object.entries(EXPECTED))("answers each Run as its own read does for reader %s", async (viewer, { space, levels }) => {
    const items = await details(viewer, space, ALL);
    expect(items.map(item => item.run_id)).toEqual(ALL);
    const found = answers(items);
    for (const [name, runId] of [...Object.entries(RUNS), ["missing", MISSING]] as Array<[RunName | "missing", string]>) {
      const single = await get(viewer, space, `/api/v1/runs/${runId}`);
      const level = name === "missing" ? undefined : levels[name];
      // The reader's level, then the whole answer against the Run's own.
      expect(single.statusCode, name).toBe(level ? 200 : 404);
      if (level) expect(found[runId], name).toMatchObject({ id: runId, effective_access_level: level });
      expect(found[runId], name).toEqual(level ? single.json() : { status: 404, detail: single.json().detail });

      // The rule the one read replaced, asked as it was: the Run's Room, then its content decision, one query each.
      const { rows: [room] } = await q(`SELECT ${roomRunReadAccessSql("$2", "$1", "$3")} AS allowed`, [space, runId, viewer]);
      const decision = room!.allowed ? await contentDecisionFromDb(db.pool, { spaceId: space, userId: viewer }, "run", runId) : "deny";
      if (name !== "comparison" && name !== "draftRefused") expect(level ?? "deny", name).toBe(decision);
    }
  });

  it("keeps what each Run carries with that Run, as far as this reader sees it", async () => {
    const own = answers(await details(OWNER, SPACE, ALL)), member = answers(await details(MEMBER, SPACE, ALL));
    const ids = (value: unknown, key: string) => (value as Array<Record<string, unknown>>).map(entry => entry[key]);
    expect(ids((own[RUNS.room] as Record<string, unknown>).invocation_snapshots, "attempt")).toEqual([1, 2]);
    expect(ids((own[RUNS.roomSecond] as Record<string, unknown>).invocation_snapshots, "attempt")).toEqual([1]);
    expect(own[RUNS.room]).toMatchObject({
      work_skill: { content_hash: "a".repeat(64) }, linked_tasks: expect.arrayContaining([{ id: TASK, title: "Write the report" }, { id: PRIVATE_TASK, title: "SECRET TASK" }]),
      output_json: { summary: "Body of room" },
    });
    expect(own[RUNS.roomSecond]).toMatchObject({ work_skill: null, output_json: { summary: "Body of roomSecond" } });
    // A batch two Runs are bound to is under both, and nothing else of one is under the other.
    const batches = (run: unknown) => new Set(ids((run as Record<string, unknown>).workspace_changes, "change_set_id"));
    expect(batches(own[RUNS.room])).toEqual(new Set([SHARED_BATCH]));
    expect(batches(own[RUNS.roomSecond])).toEqual(new Set([SHARED_BATCH, WITHHELD_BATCH, HIDDEN_BATCH]));
    // The member reads this Run in full, but not the Run one batch came from, nor the body of one that added to the other.
    expect(batches(member[RUNS.roomSecond])).toEqual(new Set([SHARED_BATCH]));
    // A summary reader gets neither the body nor its workspace, and still the hash of code-owned Skill text.
    expect(member[RUNS.roomSummary]).toMatchObject({ output_json: null, error_message: null, workspace_changes: [], work_skill: { content_hash: "c".repeat(64) } });
    expect(member[RUNS.room]).toMatchObject({ linked_tasks: [{ id: TASK, title: "Write the report" }] });
    expect(JSON.stringify(member)).not.toContain("SECRET");
  });

  it("does not tell a Run that is not there from one this reader may not see", async () => {
    const refused = await details(PEER, SPACE, [RUNS.room, RUNS.spacePrivate, RUNS.otherSpace, RUNS.draftRefused, MISSING, "not-an-id"]);
    expect(new Set(refused.map(item => JSON.stringify("error" in item ? item.error : item)))).toEqual(new Set([JSON.stringify({ status: 404, detail: "Run not found in this space" })]));
  });

  it("answers the next read by the access that holds then", async () => {
    const removed = [RUNS.room, RUNS.roomSecond, RUNS.roomSummary];
    await q("UPDATE room_user_members SET status='removed' WHERE room_id=$1 AND user_id=$2", [ROOM, MEMBER]);
    try {
      const after = answers(await details(MEMBER, SPACE, [...removed, RUNS.grantedFull]));
      for (const runId of removed) expect(after[runId]).toEqual({ status: 404, detail: "Run not found in this space" });
      expect(after[RUNS.grantedFull]).toMatchObject({ effective_access_level: "full" });
    } finally {
      await q("UPDATE room_user_members SET status='active' WHERE room_id=$1 AND user_id=$2", [ROOM, MEMBER]);
    }
    expect(answers(await details(MEMBER, SPACE, [RUNS.room]))[RUNS.room]).toMatchObject({ effective_access_level: "full" });
  });

  it("lets one Run that cannot be read fail alone, without its stored text", async () => {
    await snapshot(RUNS.spacePrivate, 1, false);
    try {
      expect((await get(OWNER, SPACE, `/api/v1/runs/${RUNS.spacePrivate}`)).statusCode).toBe(500);
      const response = await get(OWNER, SPACE, detailsUrl([RUNS.room, RUNS.spacePrivate, RUNS.roomSecond]));
      expect(response.statusCode).toBe(200);
      expect(answers(response.json().items)).toEqual({
        [RUNS.room]: expect.objectContaining({ id: RUNS.room }),
        [RUNS.spacePrivate]: { status: 500, detail: "This Run could not be read; the server log has the details." },
        [RUNS.roomSecond]: expect.objectContaining({ id: RUNS.roomSecond }),
      });
      expect(response.body).not.toContain("SECRET STORED TEXT");
    } finally {
      await q("DELETE FROM invocation_snapshots WHERE invocation_id=$1", [RUNS.spacePrivate]);
    }
  });

  it("does not call a Run refused, or fail the others, when its own domain's gate could not be asked", async () => {
    // A reading Run: its gate reads its Project again, and only that query fails.
    await q("UPDATE runs SET contract_snapshot_json=$2,instructed_by_user_id=$3 WHERE id=$1", [RUNS.otherProject, JSON.stringify({ workflow_input_json: { reading_method: { project_id: OTHER_PROJECT } } }), OWNER]);
    try {
      const unreachable: Queryable = { query: async (sql: string, params?: readonly unknown[]) => {
        if (params?.includes(OTHER_PROJECT)) throw new Error("connection lost");
        return await db.pool.query(sql, params as unknown[]) as never;
      } };
      const reads = await readRunDetails({ db: composeDatabaseReadPort(unreachable), config: loadConfig({}) }, { spaceId: SPACE, userId: OWNER }, [RUNS.room, RUNS.otherProject, RUNS.roomSecond]);
      expect(() => runDetailOf(reads, RUNS.otherProject)).toThrow("connection lost");
      for (const runId of [RUNS.room, RUNS.roomSecond]) expect(runDetailOf(reads, runId)).toMatchObject({ id: runId });
    } finally {
      await q("UPDATE runs SET contract_snapshot_json='{}'::jsonb WHERE id=$1", [RUNS.otherProject]);
    }
  });

  it("answers each Run once, in the order asked, and only a bounded set", async () => {
    const asked = [RUNS.roomSecond, MISSING, RUNS.room, RUNS.roomSecond];
    expect((await details(OWNER, SPACE, asked)).map(item => item.run_id)).toEqual([RUNS.roomSecond, MISSING, RUNS.room]);
    const many = (count: number) => Array.from({ length: count }, () => randomUUID());
    expect(await details(OWNER, SPACE, many(RUN_DETAILS_BATCH))).toHaveLength(RUN_DETAILS_BATCH);
    for (const url of [detailsUrl(many(RUN_DETAILS_BATCH + 1)), "/api/v1/runs/details", "/api/v1/runs/details?run_id=", `${detailsUrl([RUNS.room])}&space_id=${SPACE}`]) {
      expect((await get(OWNER, SPACE, url)).statusCode, url.slice(0, 80)).toBe(422);
    }
  });

  it("costs the queries of one Run, one at a time, however many Runs it reads", async () => {
    const measure = async (runIds: readonly string[]) => {
      let running = 0, atOnce = 0;
      const statements: string[] = [];
      const counted: Queryable = { query: async (sql: string, params?: readonly unknown[]) => {
        statements.push(sql);
        atOnce = Math.max(atOnce, ++running);
        try { return await db.pool.query(sql, params as unknown[]) as never; } finally { running -= 1; }
      } };
      const read = await readRunDetails({ db: composeDatabaseReadPort(counted), config: loadConfig({}) }, { spaceId: SPACE, userId: OWNER }, runIds);
      return { read: read.size, statements, atOnce };
    };
    // `room` carries everything a detail can: a Provider, a remote Location, snapshots, Tasks, a Skill and a batch.
    const one = await measure([RUNS.room]);
    const page = await measure(ALL);
    expect(one).toMatchObject({ read: 1, atOnce: 1 });
    expect(page).toMatchObject({ read: Object.keys(EXPECTED[OWNER]!.levels).length, atOnce: 1 });
    expect(page.statements).toEqual(one.statements);
    expect(one.statements.length).toBeLessThanOrEqual(10);
  });
});
