import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedAgentWithVersion, seedMainlineRoomsForAllProjects, seedServerHost, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { seedTestModelProvider } from "./support/providerTaskFixture.js";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { agentsModule } from "../src/modules/agents/index.js";
import { agentRolesModule } from "../src/modules/agentRoles/index.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";

// The Agent detail Overview's server contract: the work guide is stored and
// read back verbatim, the default-model quick switch refuses a stale target,
// and a Project's managed Assistant is readable by its Project's readers while
// only its configurer may change its Runtime Profiles.
const db = useTestDatabase(import.meta.filename, { max: 6 });
let team: string, owner: string, reader: string, outsider: string, project: string;
let app: ReturnType<typeof buildModuleServer>;
const as = (spaceId: string, userId: string) => __setAuthIdentityForTests({ spaceId, userId });
const send = (method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
  app.inject({ method, url, ...(payload ? { payload, headers: { "idempotency-key": randomUUID() } } : {}) });
const rows = async (sql: string, params: unknown[] = []) => (await db.pool.query(sql, params)).rows;

beforeEach(async () => {
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  team = randomUUID(); owner = randomUUID(); reader = randomUUID(); outsider = randomUUID(); project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space: team, owner, project, spaceType: "team", spaceName: "Team" });
  await db.pool.query("UPDATE spaces SET created_by_user_id=$2 WHERE id=$1", [team, owner]);
  await seedSpaceMember(db.pool, { space: team, user: reader });
  await seedSpaceMember(db.pool, { space: team, user: outsider });
  await db.pool.query(
    "INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'viewer','active',now(),now())",
    [randomUUID(), team, project, reader],
  );
  app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentsModule, agentRolesModule, systemActionsModule]);
  as(team, owner);
});
afterEach(async () => { __setAuthIdentityForTests(null); await app.close(); });

describe("Agent detail Overview (real PostgreSQL)", () => {
  it("stores and rereads the work guide exactly as written and clears it only when asked", async () => {
    const agent = randomUUID();
    await seedAgentWithVersion(db.pool, { agent, version: randomUUID(), space: team, owner });
    const guide = "    indented first line\n\n- keep this list\n\t tabbed\n\n\n";
    const saved = await send("POST", `/api/v1/agents/${agent}/config`, { system_prompt: guide });
    expect(saved.statusCode, saved.body).toBe(200);
    const reread = await send("GET", `/api/v1/agents/${agent}`);
    expect(reread.statusCode, reread.body).toBe(200);
    expect(reread.json().system_prompt).toBe(guide);
    expect(reread.json()).not.toHaveProperty("system_prompt_withheld");
    expect(await rows("SELECT av.system_prompt FROM agents a JOIN agent_versions av ON av.id=a.current_version_id WHERE a.id=$1", [agent]))
      .toEqual([{ system_prompt: guide }]);
    // Names keep their trimming: only the free-text guide is verbatim.
    expect((await send("POST", `/api/v1/agents/${agent}/config`, { name: "  Renamed  " })).statusCode).toBe(200);
    expect((await send("GET", `/api/v1/agents/${agent}`)).json()).toMatchObject({ name: "Renamed", system_prompt: guide });

    // A whitespace-only guide and an explicit null both clear it.
    expect((await send("POST", `/api/v1/agents/${agent}/config`, { system_prompt: " \n\t " })).statusCode).toBe(200);
    expect((await send("GET", `/api/v1/agents/${agent}`)).json().system_prompt).toBeNull();
    expect((await send("POST", `/api/v1/agents/${agent}/config`, { system_prompt: "x" })).statusCode).toBe(200);
    expect((await send("POST", `/api/v1/agents/${agent}/config`, { system_prompt: null })).statusCode).toBe(200);
    expect((await send("GET", `/api/v1/agents/${agent}`)).json().system_prompt).toBeNull();
  });

  it("creates an Agent, plain or from a Role, with the guide exactly as written", async () => {
    const guide = "  indented opening\n\n1. step\n\n";
    const current = async (agentId: string) => (await send("GET", `/api/v1/agents/${agentId}`)).json().system_prompt;
    const plain = await send("POST", "/api/v1/agents", { name: "  Plain  ", system_prompt: guide, project_id: project });
    expect(plain.statusCode, plain.body).toBe(201);
    expect(await current(plain.json().data.agent_id)).toBe(guide);
    const fromRole = await send("POST", "/api/v1/agent-roles/research_reader/agents", { name: "Reader", system_prompt: guide, project_id: project });
    expect(fromRole.statusCode, fromRole.body).toBe(201);
    expect(await current(fromRole.json().data.agent_id)).toBe(guide);
    // A blank guide is no guide.
    const blank = await send("POST", "/api/v1/agents", { name: "Blank", system_prompt: " \n ", project_id: project });
    expect(await current(blank.json().data.agent_id)).toBeNull();
  });

  it("refuses a quick switch whose Profile stopped being the default or changed binding, writing nothing", async () => {
    const agent = randomUUID();
    await seedAgentWithVersion(db.pool, { agent, version: randomUUID(), space: team, owner });
    const url = `/api/v1/agents/${agent}/runtime-profiles`;
    const [first] = await rows("SELECT id FROM agent_runtime_profiles WHERE agent_id=$1 AND is_default", [agent]);
    const second = await send("POST", url, { name: "Second", runtime_key: "opencode" });
    expect(second.statusCode, second.body).toBe(201);
    const secondId = second.json().data.profile_id as string;

    // Matching expectations write normally.
    const ok = await send("PATCH", `${url}/${first.id}`, { name: "Main", expected: { is_default: true, backend_mode: "runtime_native", model_provider_id: null } });
    expect(ok.statusCode, ok.body).toBe(200);

    // Another tab makes Second the default; the stale page still targets First.
    expect((await send("PATCH", `${url}/${secondId}`, { is_default: true })).statusCode).toBe(200);
    const before = await rows("SELECT id,name,model_name,is_default,updated_at FROM agent_runtime_profiles WHERE agent_id=$1 ORDER BY id", [agent]);
    const stale = await send("PATCH", `${url}/${first.id}`, { name: "Stale", expected: { is_default: true } });
    expect(stale.statusCode, stale.body).toBe(409);
    // A Provider binding or backend that changed since the catalog was read is also refused.
    const provider = await send("PATCH", `${url}/${secondId}`, { name: "Stale", expected: { is_default: true, model_provider_id: randomUUID() } });
    expect(provider.statusCode, provider.body).toBe(409);
    const backend = await send("PATCH", `${url}/${secondId}`, { name: "Stale", expected: { backend_mode: "model_provider" } });
    expect(backend.statusCode, backend.body).toBe(409);
    expect(await rows("SELECT id,name,model_name,is_default,updated_at FROM agent_runtime_profiles WHERE agent_id=$1 ORDER BY id", [agent]))
      .toEqual(before);
    // Unknown expectation keys are invalid input, not silently ignored.
    expect((await send("PATCH", `${url}/${secondId}`, { name: "X", expected: { model: "m" } })).statusCode).toBe(422);
  });

  it("refuses a Tools or Schedule edit built on a version that is no longer current, on the locked Agent row", async () => {
    const agent = randomUUID(), v1 = randomUUID();
    await seedAgentWithVersion(db.pool, { agent, version: v1, space: team, owner });
    const url = `/api/v1/agents/${agent}/config`;
    // Another writer appends v2 with a schedule; this page still edits tools from v1.
    expect((await send("POST", url, { schedule_config_json: { mode: "daily" }, expected_current_version_id: v1 })).statusCode).toBe(200);
    const [{ current_version_id: v2 }] = await rows("SELECT current_version_id FROM agents WHERE id=$1", [agent]);
    expect(v2).not.toBe(v1);
    const before = await rows("SELECT id FROM agent_versions WHERE agent_id=$1 ORDER BY id", [agent]);
    const stale = await send("POST", url, { tool_policy_json: { rebuilt: "from v1" }, expected_current_version_id: v1 });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().message ?? stale.body).toMatch(/changed since it was read/i);
    expect(stale.body).toContain("agent_write_basis_changed");
    // Nothing was appended and the newer schedule is intact.
    expect(await rows("SELECT id FROM agent_versions WHERE agent_id=$1 ORDER BY id", [agent])).toEqual(before);
    expect(await rows("SELECT a.current_version_id, av.schedule_config_json FROM agents a JOIN agent_versions av ON av.id=a.current_version_id WHERE a.id=$1", [agent]))
      .toEqual([{ current_version_id: v2, schedule_config_json: { mode: "daily" } }]);
    // Built on the version actually current, the same edit goes through and keeps the schedule.
    const fresh = await send("POST", url, { tool_policy_json: { rebuilt: "from v2" }, expected_current_version_id: v2 });
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(await rows("SELECT av.tool_policy_json, av.schedule_config_json FROM agents a JOIN agent_versions av ON av.id=a.current_version_id WHERE a.id=$1", [agent]))
      .toEqual([{ tool_policy_json: expect.objectContaining({ rebuilt: "from v2" }), schedule_config_json: { mode: "daily" } }]);
    // Without a basis the edit keeps its earlier behavior; a malformed basis is invalid input.
    expect((await send("POST", url, { system_prompt: "Guide" })).statusCode).toBe(200);
    expect((await send("POST", url, { system_prompt: "Guide", expected_current_version_id: "" })).statusCode).toBe(422);
  });

  it("refuses a quick switch chosen against a model someone else replaced meanwhile, on the locked row", async () => {
    const agent = randomUUID();
    await seedAgentWithVersion(db.pool, { agent, version: randomUUID(), space: team, owner });
    const provider = await seedTestModelProvider(db.pool, { space: team, owner });
    const [profile] = await rows("SELECT id FROM agent_runtime_profiles WHERE agent_id=$1 AND is_default", [agent]);
    // Put the default Profile on model-a on the Server Runtime directly, as a prior save would.
    const host = randomUUID();
    await seedServerHost(db.pool, { id: host, installations: { opencode: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, options: null, health_check_protocol: "acp" }] } });
    await db.pool.query(
      `UPDATE agent_runtime_profiles SET runtime_key='opencode', execution_host_id=$3, runtime_installation='managed:1.0.0', workspace_mode='managed',
         workspace_location_id=NULL, backend_mode='model_provider', model_provider_id=$2, model_name='model-a' WHERE id=$1`,
      [profile.id, provider, host],
    );
    const url = `/api/v1/agents/${agent}/runtime-profiles/${profile.id}`;
    const basis = (model: string | null) => ({ is_default: true, backend_mode: "model_provider", model_provider_id: provider, model_name: model });

    // Two pages both saw model-a. The first replaces it with model-b (another writer).
    await db.pool.query("UPDATE agent_runtime_profiles SET model_name='model-b' WHERE id=$1", [profile.id]);
    const before = await rows("SELECT model_name,updated_at FROM agent_runtime_profiles WHERE id=$1", [profile.id]);
    // The second, still showing model-a, is refused and writes nothing.
    const stale = await send("PATCH", url, { model_name: "model-c", expected: basis("model-a") });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().message ?? stale.body).toMatch(/model changed/i);
    expect(await rows("SELECT model_name,updated_at FROM agent_runtime_profiles WHERE id=$1", [profile.id])).toEqual(before);
    // A Profile with no model set is expected as null, not as an empty string.
    expect((await send("PATCH", url, { model_name: "model-c", expected: basis(null) })).statusCode).toBe(409);
    // Chosen against the model actually there, the same switch goes through.
    const fresh = await send("PATCH", url, { model_name: "model-c", expected: basis("model-b") });
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(await rows("SELECT model_name FROM agent_runtime_profiles WHERE id=$1", [profile.id])).toEqual([{ model_name: "model-c" }]);
  });

  it("refuses a whole-form Profile edit read before another save, for each field it submits, and keeps that save", async () => {
    const agent = randomUUID();
    await seedAgentWithVersion(db.pool, { agent, version: randomUUID(), space: team, owner });
    const provider = await seedTestModelProvider(db.pool, { space: team, owner });
    const [{ id: profileId }] = await rows("SELECT id FROM agent_runtime_profiles WHERE agent_id=$1 AND is_default", [agent]);
    const host = randomUUID();
    await seedServerHost(db.pool, { id: host, installations: { opencode: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, options: null, health_check_protocol: "acp" }] } });
    await db.pool.query(
      `UPDATE agent_runtime_profiles SET name='Main', runtime_key='opencode', execution_host_id=$3, runtime_installation='managed:1.0.0', workspace_mode='managed',
         workspace_location_id=NULL, backend_mode='model_provider', model_provider_id=$2, model_name='model-a', runtime_config_json='{"kept":"stored"}' WHERE id=$1`,
      [profileId, provider, host],
    );
    const url = `/api/v1/agents/${agent}/runtime-profiles`;
    const read = async () => ((await send("GET", url)).json() as Array<Record<string, any>>).find(row => row.id === profileId)!;
    // What the advanced form submits for one Profile read: every field, with that read as its basis.
    const form = (p: Record<string, any>, change: Record<string, unknown>) => {
      const basis = {
        name: p.name, runtime_key: p.runtime_key, backend_mode: p.backend_mode, execution_host_id: p.execution_host_id,
        workspace_location_id: p.workspace_location_id, workspace_mode: p.workspace_mode, runtime_installation: p.runtime_installation,
        model_provider_id: p.model?.provider_id ?? null, model_name: p.model?.model ?? null, enabled: p.enabled, is_default: p.is_default,
      };
      return { ...basis, ...change, expected: basis };
    };

    // Two pages read the same Profile. Page A saves a new model first.
    const snapshot = await read();
    const a = await send("PATCH", `${url}/${profileId}`, form(snapshot, { model_name: "model-b" }));
    expect(a.statusCode, a.body).toBe(200);
    const saved = await rows("SELECT * FROM agent_runtime_profiles WHERE id=$1", [profileId]);
    // Page B changed only the name, but would resubmit model-a: refused, and A's model is kept.
    const b = await send("PATCH", `${url}/${profileId}`, form(snapshot, { name: "Renamed" }));
    expect(b.statusCode, b.body).toBe(409);
    // A moved basis carries its stable code, so the page can say "changed elsewhere" and reread.
    expect(b.body).toContain("agent_write_basis_changed");
    expect(await rows("SELECT * FROM agent_runtime_profiles WHERE id=$1", [profileId])).toEqual(saved);
    expect(saved[0]).toMatchObject({ name: "Main", model_name: "model-b", runtime_config_json: { kept: "stored" } });

    // Each other submitted field changed elsewhere is refused the same way, writing nothing.
    const fresh = await read();
    const elsewhere: Array<[string, string, unknown[]]> = [
      ["name", "name='Theirs'", []],
      ["runtime_installation", "runtime_installation='managed:2.0.0'", []],
      ["runtime_key", "runtime_key='claude_code'", []],
      ["backend_mode", "backend_mode='runtime_native', model_provider_id=NULL, model_name=NULL", []],
    ];
    for (const [field, assignment, params] of elsewhere) {
      const original = await rows("SELECT * FROM agent_runtime_profiles WHERE id=$1", [profileId]);
      await db.pool.query(`UPDATE agent_runtime_profiles SET ${assignment} WHERE id=$1`, [profileId, ...params]);
      const changed = await rows("SELECT * FROM agent_runtime_profiles WHERE id=$1", [profileId]);
      const stale = await send("PATCH", `${url}/${profileId}`, form(fresh, { name: "Renamed" }));
      expect(stale.statusCode, `${field}: ${stale.body}`).toBe(409);
      expect(await rows("SELECT * FROM agent_runtime_profiles WHERE id=$1", [profileId]), field).toEqual(changed);
      await db.pool.query(
        `UPDATE agent_runtime_profiles SET name=$2, runtime_installation=$3, runtime_key=$4, execution_host_id=$5, workspace_mode=$6, backend_mode=$7, model_provider_id=$8, model_name=$9, updated_at=$10 WHERE id=$1`,
        [profileId, original[0].name, original[0].runtime_installation, original[0].runtime_key, original[0].execution_host_id, original[0].workspace_mode, original[0].backend_mode, original[0].model_provider_id, original[0].model_name, original[0].updated_at],
      );
    }
    // The execution target as read is checked too (one Server Host here: a read of another target stands in for a move).
    for (const [field, value] of [["execution_host_id", randomUUID()], ["workspace_location_id", randomUUID()], ["workspace_mode", "location"]] as const) {
      const before = await rows("SELECT * FROM agent_runtime_profiles WHERE id=$1", [profileId]);
      const body = form(fresh, { name: "Renamed" });
      const stale = await send("PATCH", `${url}/${profileId}`, { ...body, expected: { ...body.expected, [field]: value } });
      expect(stale.statusCode, `${field}: ${stale.body}`).toBe(409);
      expect(await rows("SELECT * FROM agent_runtime_profiles WHERE id=$1", [profileId]), field).toEqual(before);
    }
    // The enabled flag is part of the basis too (a non-default Profile can be turned off elsewhere).
    const second = await send("POST", url, { name: "Second", runtime_key: "opencode" });
    expect(second.statusCode, second.body).toBe(201);
    const secondId = second.json().data.profile_id as string;
    const secondRead = ((await send("GET", url)).json() as Array<Record<string, any>>).find(row => row.id === secondId)!;
    await db.pool.query("UPDATE agent_runtime_profiles SET enabled=false WHERE id=$1", [secondId]);
    const offElsewhere = await send("PATCH", `${url}/${secondId}`, form(secondRead, { name: "Renamed" }));
    expect(offElsewhere.statusCode, offElsewhere.body).toBe(409);
    expect(await rows("SELECT name, enabled FROM agent_runtime_profiles WHERE id=$1", [secondId])).toEqual([{ name: "Second", enabled: false }]);

    // Unsetting the only default on a current basis is a business rule, not a change made
    // elsewhere: still a 409 that writes nothing, but without the moved-basis code.
    const rule = await send("PATCH", `${url}/${profileId}`, form(await read(), { is_default: false }));
    expect(rule.statusCode, rule.body).toBe(409);
    expect(rule.body).toMatch(/Choose another enabled default/);
    expect(rule.body).not.toContain("agent_write_basis_changed");
    expect(await rows("SELECT is_default FROM agent_runtime_profiles WHERE id=$1", [profileId])).toEqual([{ is_default: true }]);

    // Built on what is actually stored now, the same edit goes through and keeps the stored option bag.
    const ok = await send("PATCH", `${url}/${profileId}`, form(await read(), { name: "Renamed" }));
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await rows("SELECT name, model_name, runtime_config_json FROM agent_runtime_profiles WHERE id=$1", [profileId]))
      .toEqual([{ name: "Renamed", model_name: "model-b", runtime_config_json: { kept: "stored" } }]);
  });

  it("opens a Project Assistant's detail to its Project's readers and leaves Profile writes with the Project owner", async () => {
    const assistant = randomUUID();
    await seedAgentWithVersion(db.pool, { agent: assistant, version: randomUUID(), space: team, owner, name: "Research Assistant", systemPrompt: "Seeded guide" });
    await db.pool.query("UPDATE agents SET agent_kind='system_assistant', owner_user_id=NULL, project_id=$2 WHERE id=$1", [assistant, project]);
    const detail = `/api/v1/agents/${assistant}`;

    // The generic Agent list still keeps the Assistant out.
    expect(((await send("GET", "/api/v1/agents")).json() as Array<{ id: string }>).map(row => row.id)).not.toContain(assistant);

    const asOwner = await send("GET", detail);
    expect(asOwner.statusCode, asOwner.body).toBe(200);
    expect(asOwner.json()).toMatchObject({ id: assistant, agent_kind: "system_assistant", can_manage: false, can_configure_runtime: true });
    expect((await send("GET", `${detail}/runs`)).statusCode).toBe(200);
    expect((await send("GET", `${detail}/proposals`)).statusCode).toBe(200);
    // Its version reads follow the same boundary and the same guide projection as the detail read.
    const ownerVersions = await send("GET", `${detail}/versions`);
    expect(ownerVersions.statusCode, ownerVersions.body).toBe(200);
    const [currentVersion] = ownerVersions.json() as Array<{ id: string; system_prompt: string | null }>;
    expect(currentVersion.system_prompt).toBe(asOwner.json().system_prompt);
    expect((await send("GET", `${detail}/current-version`)).json()).toMatchObject({ id: currentVersion.id });
    expect((await send("GET", `${detail}/versions/${currentVersion.id}`)).statusCode).toBe(200);

    as(team, reader);
    const asReader = await send("GET", detail);
    expect(asReader.statusCode, asReader.body).toBe(200);
    expect(asReader.json()).toMatchObject({ id: assistant, can_manage: false, can_configure_runtime: false });
    const readerVersions = await send("GET", `${detail}/versions`);
    expect(readerVersions.statusCode, readerVersions.body).toBe(200);
    expect((readerVersions.json() as Array<{ system_prompt: string | null }>)[0].system_prompt).toBe(asReader.json().system_prompt);
    // When the detail read withholds the guide, every version read withholds it too.
    await db.pool.query("UPDATE agents SET access_level='summary' WHERE id=$1", [assistant]);
    expect((await send("GET", detail)).json()).toMatchObject({ system_prompt: null, system_prompt_withheld: true });
    expect((await send("GET", `${detail}/versions`)).json()).toEqual([expect.objectContaining({ id: currentVersion.id, system_prompt: null })]);
    expect((await send("GET", `${detail}/current-version`)).json()).toMatchObject({ system_prompt: null });
    expect((await send("GET", `${detail}/versions/${currentVersion.id}`)).json()).toMatchObject({ system_prompt: null });
    await db.pool.query("UPDATE agents SET access_level='full' WHERE id=$1", [assistant]);
    const [profile] = await rows("SELECT id,name FROM agent_runtime_profiles WHERE agent_id=$1 AND is_default", [assistant]);
    expect((await send("PATCH", `${detail}/runtime-profiles/${profile.id}`, { name: "Reader edit" })).statusCode).toBe(404);
    expect(await rows("SELECT name FROM agent_runtime_profiles WHERE id=$1", [profile.id])).toEqual([{ name: profile.name }]);

    // A Space member who cannot read the Project gets the same 404 as an unknown id.
    as(team, outsider);
    expect((await send("GET", detail)).statusCode).toBe(404);
    expect((await send("GET", `${detail}/runs`)).statusCode).toBe(404);
    expect((await send("GET", `${detail}/versions`)).statusCode).toBe(404);
    expect((await send("GET", `${detail}/current-version`)).statusCode).toBe(404);
    // Another Space never sees it.
    const other = randomUUID();
    await seedSpaceOwnerProject(db.pool, { space: other, owner: randomUUID(), project: randomUUID(), spaceType: "team" });
    // The reader already exists; a member of the other Space still cannot read this one.
    await db.pool.query(
      "INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'member','active',now(),now())",
      [randomUUID(), other, reader],
    );
    as(other, reader);
    expect((await send("GET", detail)).statusCode).toBe(404);

    // An archived Assistant is not reopened through this read.
    as(team, owner);
    await db.pool.query("UPDATE agents SET status='disabled' WHERE id=$1", [assistant]);
    expect((await send("GET", detail)).statusCode).toBe(404);
  });

  it("keeps each Project Assistant's preferences in its own Project, apart from the Space's and each other's", async () => {
    const second = randomUUID();
    await db.pool.query(
      "INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'Second','active',now(),now())",
      [second, team, owner],
    );
    await seedMainlineRoomsForAllProjects(db.pool);
    const settings = (projectId: string | null) => `/api/v1/agents/default-assistant/settings${projectId ? `?project_id=${projectId}` : ""}`;
    const write = await send("PATCH", settings(project), { response_style: "direct", verbosity: "detailed" });
    expect(write.statusCode, write.body).toBe(200);
    expect(write.json().data).toMatchObject({ project_id: project });
    expect((await send("PATCH", settings(second), { response_style: "formal" })).statusCode).toBe(200);

    expect((await send("GET", settings(project))).json()).toMatchObject({ project_id: project, response_style: "direct", verbosity: "detailed", can_configure: true });
    expect((await send("GET", settings(second))).json()).toMatchObject({ project_id: second, response_style: "formal", can_configure: true });
    expect((await send("GET", settings(second))).json().verbosity).not.toBe("detailed");
    const space = (await send("GET", settings(null))).json();
    expect(space.project_id ?? null).toBeNull();
    expect(space.response_style).not.toBe("direct");
    expect(space.response_style).not.toBe("formal");

    // A Project reader sees that Project's preferences but cannot change them.
    as(team, reader);
    expect((await send("GET", settings(project))).json()).toMatchObject({ response_style: "direct", can_configure: false });
    expect((await send("PATCH", settings(project), { response_style: "friendly" })).statusCode).toBe(404);
    as(team, owner);
    expect((await send("GET", settings(project))).json().response_style).toBe("direct");
  });

  it("marks a guide withheld only when the viewer's access hides it", async () => {
    const agent = randomUUID();
    await seedAgentWithVersion(db.pool, { agent, version: randomUUID(), space: team, owner, systemPrompt: "Owner-only guide" });
    await db.pool.query("UPDATE agents SET access_level='summary' WHERE id=$1", [agent]);
    as(team, reader);
    const viewed = await send("GET", `/api/v1/agents/${agent}`);
    expect(viewed.statusCode, viewed.body).toBe(200);
    expect(viewed.json()).toMatchObject({ system_prompt: null, system_prompt_withheld: true, can_manage: false, can_configure_runtime: false });
    as(team, owner);
    expect((await send("GET", `/api/v1/agents/${agent}`)).json()).toMatchObject({ system_prompt: "Owner-only guide", can_manage: true, can_configure_runtime: true });
  });

  // What the detail page's write lanes rely on: each committed definition write's
  // receipt names the version its own transaction created, which the version
  // list contains (a later read may already show another write's version as
  // current), and a viewer whose access was withdrawn is refused (403 or 404,
  // both a withdrawal to the page) by every read of the page.
  it("names a new current version after each definition write, and refuses every detail read once access is withdrawn", async () => {
    const agent = randomUUID();
    const first = randomUUID();
    await seedAgentWithVersion(db.pool, { agent, version: first, space: team, owner, systemPrompt: "Guide" });
    const detail = `/api/v1/agents/${agent}`;
    expect((await send("GET", detail)).json()).toMatchObject({ current_version_id: first });
    const saved = await send("POST", `${detail}/config`, { name: "Renamed" });
    expect(saved.statusCode, saved.body).toBe(200);
    const after = (await send("GET", detail)).json() as { current_version_id: string };
    expect(after.current_version_id).not.toBe(first);
    expect(receiptOf(saved.json())).toMatchObject({ agent_id: agent, created_version_id: after.current_version_id });
    const versions = (await send("GET", `${detail}/versions`)).json() as Array<{ id: string }>;
    expect(versions.map(version => version.id)).toEqual(expect.arrayContaining([after.current_version_id, first]));
    const restored = await send("POST", `${detail}/versions/${first}/restore`, {});
    expect(restored.statusCode, restored.body).toBe(200);
    const afterRestore = (await send("GET", detail)).json() as { current_version_id: string };
    expect([first, after.current_version_id]).not.toContain(afterRestore.current_version_id);
    // `version_id` is the restored source; `created_version_id` the version the restore appended.
    expect(receiptOf(restored.json())).toMatchObject({ version_id: first, created_version_id: afterRestore.current_version_id });
    // An identity-and-config update through agent.update names its version too; a status-only one has none.
    const updated = await send("PATCH", detail, { schedule_config_json: { mode: "daily" } });
    expect(updated.statusCode, updated.body).toBe(200);
    const afterUpdate = (await send("GET", detail)).json() as { current_version_id: string };
    expect(afterUpdate.current_version_id).not.toBe(afterRestore.current_version_id);
    expect(receiptOf(updated.json())).toMatchObject({ created_version_id: afterUpdate.current_version_id });
    const stopped = await send("PATCH", detail, { status: "disabled" });
    expect(stopped.statusCode, stopped.body).toBe(200);
    expect(receiptOf(stopped.json())).not.toHaveProperty("created_version_id");
    expect((await send("PATCH", detail, { status: "active" })).statusCode).toBe(200);

    as(team, reader);
    for (const path of ["", "/versions", "/runtime-profiles", "/runs", "/proposals?status=pending"]) {
      expect((await send("GET", `${detail}${path}`)).statusCode, path).toBe(200);
    }
    as(team, owner);
    await db.pool.query("UPDATE agents SET visibility='private' WHERE id=$1", [agent]);
    as(team, reader);
    for (const path of ["", "/versions", "/runtime-profiles", "/runs", "/proposals?status=pending"]) {
      expect((await send("GET", `${detail}${path}`)).statusCode, path).toBe(404);
    }
  });

  it("replays a definition receipt stored before receipts named their version, under its original key", async () => {
    const agent = randomUUID();
    const first = randomUUID();
    await seedAgentWithVersion(db.pool, { agent, version: first, space: team, owner, systemPrompt: "Guide" });
    const keyed = (url: string, payload: object, key: string) =>
      app.inject({ method: "POST", url, payload, headers: { "idempotency-key": key } });
    for (const [id, payload] of [
      ["agent.config.update", { agent_id: agent, name: "Renamed" }],
      ["agent.version.restore", { agent_id: agent, version_id: first }],
    ] as const) {
      const key = randomUUID();
      const sent = await keyed(`/api/v1/actions/${id}`, payload, key);
      expect(sent.statusCode, sent.body).toBe(200);
      // A new transaction always names the version it created.
      const created = receiptOf(sent.json()).created_version_id;
      expect(typeof created, id).toBe("string");
      // The same success as an earlier release stored it: no `created_version_id`.
      const legacy = await db.pool.query(
        "UPDATE operation_idempotency SET result_json=result_json #- '{data,created_version_id}' WHERE operation_id=$1 AND idempotency_key=$2 AND state='succeeded'",
        [id, key],
      );
      expect(legacy.rowCount, id).toBe(1);
      const replayed = await keyed(`/api/v1/actions/${id}`, payload, key);
      expect(replayed.statusCode, replayed.body).toBe(200);
      const receipt = receiptOf(replayed.json());
      expect(receipt, id).toMatchObject({ agent_id: agent });
      expect(receipt, id).not.toHaveProperty("created_version_id");
      // Replaying wrote nothing: the version it created is still current.
      expect(((await send("GET", `/api/v1/agents/${agent}`)).json() as { current_version_id: string }).current_version_id, id).toBe(created);
    }
  });
});

/** A command's receipt, whether the route answers with it or with its outcome envelope. */
function receiptOf(body: unknown): Record<string, unknown> {
  const outcome = body as { status?: unknown; data?: Record<string, unknown> };
  return outcome.status === "succeeded" && outcome.data ? outcome.data : body as Record<string, unknown>;
}
