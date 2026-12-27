import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliAgentToolTransport } from "../src/modules/runs/cliToolTransport.js";
import { OperationToolResponse } from "../src/modules/systemActions/operations/agentResult.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { PgAutomationRepository } from "../src/modules/automations/repository.js";
import { registerAutomationOwnedTargetHandlers } from "../src/modules/automations/targetHandlers.js";
import { workflowBindable } from "../src/modules/monitoringStatus/scheduleTargetAutomation.js";
import { linkProjectAgent, seedCalendarRun } from "./support/calendarRun.js";
import { seedProjectMainlineRoom, seedServerRuntimeProfile, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
let space: string, owner: string, project: string, otherProject: string, host: string;
const config = () => loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
const transport = () => new CliAgentToolTransport(config());
type Run = Awaited<ReturnType<typeof seedCalendarRun>>;
const call = async (run: Run, name: string, args: object, id: string = randomUUID()) =>
  await transport().call(run, { name, id, arguments: args }) as OperationToolResponse;
const data = (response: OperationToolResponse) => (response.body as { data: Record<string, any> }).data;
const WORKFLOW = {
  schema_version: "workflow_definition.v1", description: "Review.", input_schema_json: { type: "object" }, output_artifact_types: [],
  nodes: [{ id: "step_one", title: "Step one", depends_on: [], capability_id: "research.search", prompt_asset_key: null, agent_id: null, runtime_profile_id: null,
    verification_recipe_refs: [], approval_checkpoint: { required: false, proposal_type: null },
    contract_json: { risk_level: "low", max_attempts: 1, required_outputs_json: [{ type: "output_schema", schema: { type: "object" } }] },
    metadata_json: { runtime_delegation_allowed: false } }],
  metadata_json: { budget_cap: 1, primary_objective: "Review.", scope_json: { inputs: ["query"] } },
};

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "machines", "source_providers", "source_connectors"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); project = randomUUID(); otherProject = randomUUID(); host = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project });
  await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Other','active',now(),now())`, [otherProject, space, owner]);
  await db.pool.query(`INSERT INTO project_folders(id,space_id,project_id,created_by_user_id,name,status,kind,is_primary,protected,system_managed,created_at,updated_at)
    VALUES($1,$2,$3,$4,'Code','active','code',true,false,false,now(),now())`, [randomUUID(), space, project, owner]);
});
afterEach(() => registerAutomationOwnedTargetHandlers());

async function privateRun(user = owner, inProject = true): Promise<Run> {
  const seeded = await seedCalendarRun(db.pool, { space, instructingUser: user });
  await seedServerRuntimeProfile(db.pool, { space, agent: seeded.agent_id!, hostId: host });
  if (!inProject) return seeded;
  await db.pool.query("UPDATE sessions SET project_id=$2 WHERE id=$1", [seeded.session_id, project]);
  await linkProjectAgent(db.pool, { space, project, agent: seeded.agent_id, user: seeded.instructed_by_user_id! });
  return (await db.pool.query<Run>("UPDATE runs SET project_id=$2 WHERE id=$1 RETURNING *", [seeded.id, project])).rows[0]!;
}
async function roomRun(): Promise<Run> {
  const roomId = (await db.pool.query<{ id: string }>("SELECT id FROM rooms WHERE project_id=$1 AND is_mainline", [project])).rows[0]?.id
    ?? (await seedProjectMainlineRoom(db.pool, { space, project, owner })).roomId;
  const room = await seedCalendarRun(db.pool, { space, instructingUser: owner, room: { id: roomId, project } });
  await seedServerRuntimeProfile(db.pool, { space, agent: room.agent_id!, hostId: host });
  return room;
}

/** A Workflow template owned by `scope`, its approved version stored and pinned in that same scope. */
async function workflow(key: string, name: string, scope: { type: "system" } | { type: "user" | "project"; id: string }): Promise<string> {
  const asset = randomUUID(), version = randomUUID();
  const system = scope.type === "system";
  await db.pool.query(`INSERT INTO evolvable_assets (id,space_id,asset_type,asset_key,display_name,description,owner_scope_type,owner_scope_id,status,metadata_json,created_at,updated_at)
    VALUES ($1,$2,'workflow_template',$3,$4::varchar,$4::text,$5,$6,'active','{}'::jsonb,now(),now())`, [asset, system ? null : space, key, name, scope.type, system ? null : scope.id]);
  await db.pool.query(`INSERT INTO evolvable_asset_versions (id,asset_id,space_id,scope_type,scope_id,version,status,source,content_hash,content_json,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,1,'approved','built_in',$6,$7::jsonb,now(),now())`,
    [version, asset, system ? null : space, scope.type, system ? null : scope.id, key, JSON.stringify({ ...WORKFLOW, workflow_id: key, name })]);
  if (system) await db.pool.query(`UPDATE evolvable_assets SET current_system_version_id=$2 WHERE id=$1`, [asset, version]);
  // A scoped version is reached through its scope's pin, as the asset page pins it.
  else await db.pool.query(`INSERT INTO evolvable_asset_pins (id,space_id,asset_id,scope_type,scope_id,version_id,status,pinned_by_user_id,reason,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,'active',$7,'test',now(),now())`, [randomUUID(), space, asset, scope.type, scope.id, version, owner]);
  return version;
}

const weekly = { kind: "calendar", times: ["07:30"], weekdays: [1], timezone: "Europe/Berlin" };

describe("schedule control permissions", () => {
  it("binds only Workflows this conversation may name: never another Project's or person's, by key, name or suggestion", async () => {
    await workflow("workflow.shared", "Shared review", { type: "system" });
    await workflow("workflow.here", "Project review", { type: "project", id: project });
    await workflow("workflow.elsewhere", "Elsewhere review", { type: "project", id: otherProject });
    await workflow("workflow.mine", "My review", { type: "user", id: owner });
    const room = await roomRun();

    for (const named of ["workflow.elsewhere", "Elsewhere review", "workflow.mine", "My review"]) {
      const refused = await call(room, "schedule.create_automation", { name: "x", workflow: { asset_key: named }, schedule: weekly });
      expect(refused, named).toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_workflow_not_found" } } } });
      const text = JSON.stringify(refused.body);
      for (const leak of ["elsewhere", "Elsewhere", "workflow.mine", "My review"]) expect(text).not.toContain(leak);
      expect(text).toContain("Project review (key workflow.here)");
      expect(text).toContain("Shared review (key workflow.shared)");
    }
    const bound = await call(room, "schedule.create_automation", { name: "Project review", workflow: { asset_key: "project review" }, schedule: weekly });
    expect(bound.httpStatus, JSON.stringify(bound.body)).toBe(201);
    expect((await new PgAutomationRepository(db.pool).get(space, data(bound).id))!.config_json).toMatchObject({ workflow_asset_key: "workflow.here" });
    expect((await db.pool.query("SELECT count(*)::int AS n FROM automations")).rows[0].n).toBe(1);
  });

  it("pins the person's own Workflow for a personal Automation only where they alone read", async () => {
    const mine = await workflow("workflow.mine", "My review", { type: "user", id: owner });
    const run = await privateRun();
    // Bound to the Project, the person's own Workflow is not offered: Project writers share that Automation.
    expect(await call(run, "schedule.create_automation", { name: "x", workflow: { asset_key: "My review" }, schedule: weekly }))
      .toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_workflow_not_found" } } } });
    // Personal: the person's own Workflow is named and its user-pinned version resolves (the old resolution refused
    // user-scoped versions). This Agent's runtime reads files, so a folderless personal Automation then stops at the
    // runtime preflight, the same as on the Automations page.
    const personal = await call(run, "schedule.create_automation", { name: "Mine", workflow: { asset_key: "My review" }, schedule: weekly, in_project: false });
    expect(personal).toMatchObject({ httpStatus: 422, body: { error: { message: expect.stringMatching(/^Preflight failed: project_folder_id is required/) } } });
    const { resolveEvolvableAssetVersion } = await import("../src/modules/evolution/assetResolutionService.js");
    const base = { spaceId: space, userId: owner, assetKey: "workflow.mine", assetType: "workflow_template", explicitVersionId: mine };
    await expect(resolveEvolvableAssetVersion(db.pool, base)).rejects.toThrow(/visible to this resolution scope/);
    expect(await resolveEvolvableAssetVersion(db.pool, { ...base, userPinWhereAllowed: true })).toMatchObject({ versionId: mine });
    // Another person never resolves it, and a Space Workflow without user overrides is resolved as before, not refused.
    await expect(resolveEvolvableAssetVersion(db.pool, { ...base, userId: randomUUID(), userPinWhereAllowed: true })).rejects.toThrow();
    const shared = await workflow("workflow.shared", "Shared review", { type: "system" });
    expect(await resolveEvolvableAssetVersion(db.pool, { spaceId: space, userId: owner, assetKey: "workflow.shared", assetType: "workflow_template", userPinWhereAllowed: true }))
      .toMatchObject({ versionId: shared });
  });

  it("keeps the Space's Automation policy for members and says what they can do instead", async () => {
    const member = randomUUID();
    await seedSpaceMember(db.pool, { space, user: member });
    await db.pool.query(`INSERT INTO project_memberships (id,space_id,project_id,user_id,role,status,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'editor','active',now(),now())`, [randomUUID(), space, project, member]).catch(() => undefined);
    await workflow("workflow.shared", "Shared review", { type: "system" });
    const run = await privateRun(member, false);
    const viaWorkflow = await call(run, "schedule.create_automation", { name: "x", workflow: { asset_key: "Shared review" }, schedule: weekly, in_project: false });
    expect(viaWorkflow).toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_automation_admin_only" }, message: expect.stringMatching(/owner or an admin/) } } });
    const personal = await call(run, "schedule.create_automation", { name: "x", prompt: "Check.", schedule: weekly, in_project: false });
    expect(personal).toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_automation_admin_only" }, message: expect.stringMatching(/bound to a Project they write/) } } });
    expect((await db.pool.query("SELECT count(*)::int AS n FROM automations")).rows[0].n).toBe(0);
    // An existing personal Automation of theirs is answered the same way, before the policy's generic denial.
    const own = (await new PgAutomationRepository(db.pool).create({ spaceId: space, ownerUserId: member, agentId: run.agent_id!, name: "Mine",
      triggerType: "manual", configJson: { target_type: "agent_run", prompt: "x" }, preflightSnapshot: {} })).id;
    expect(await call(run, "schedule.update", { category: "automation", id: own, schedule: weekly }))
      .toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_automation_admin_only" } } } });
  });
});

describe("schedule request card refusals", () => {
  it("answers the owner's card with the chosen item's own refusal, never a server error, and hides another's item", async () => {
    const { asRefusal } = await import("../src/modules/monitoringStatus/scheduleRequests.js");
    const { DailyReportRefusal } = await import("../src/modules/dailyReports/authority.js");
    const { HttpError } = await import("../src/modules/routeUtils/common.js");
    const { OperationRefusal, hidden } = await import("../src/modules/systemActions/operations/errors.js");
    const body = (error: unknown) => (error as InstanceType<typeof OperationRefusal>).body("r").error;
    const unknown = body(asRefusal(new HttpError(404, "Automation not found: secret title"), true));
    expect(unknown).toMatchObject({ code: "operation_conflict", metadata: { code: "schedule_target_not_found" } });
    expect(unknown.message).not.toContain("secret");
    expect(body(asRefusal(hidden(), true))).toMatchObject({ metadata: { code: "schedule_target_not_found" } });
    expect(body(asRefusal(new HttpError(403, "Only the owner can configure this Automation"), true)))
      .toMatchObject({ metadata: { code: "schedule_not_permitted" }, message: "Only the owner can configure this Automation" });
    expect(body(asRefusal(new DailyReportRefusal(409, "Daily report outcome is unknown; automatic resend is unsafe", { code: "daily_report_outcome_unknown" }), true)))
      .toMatchObject({ code: "operation_conflict", metadata: { code: "daily_report_outcome_unknown" } });
    expect(body(asRefusal(new DailyReportRefusal(422, "Only a complete day can be reported"), true))).toMatchObject({ code: "operation_invalid_input" });
    // Outside the card (the Agent's own tools) nothing is reworded: hidden stays hidden.
    const plain = hidden();
    expect(asRefusal(plain)).toBe(plain);
    expect(asRefusal(new HttpError(404, "x"))).toBeInstanceOf(HttpError);
  });
});

describe("workflowBindable", () => {
  const where = { audience: "private" as const, person: "me", projectId: null, agentId: "agent" };
  it("offers the Space's and system's everywhere, a Project's only to that Project, personal and Agent ones only in private", () => {
    expect(workflowBindable({ owner_scope_type: "system", owner_scope_id: null }, { ...where, audience: "project_shared", projectId: "p" })).toBe(true);
    expect(workflowBindable({ owner_scope_type: "project", owner_scope_id: "p" }, { ...where, projectId: "p" })).toBe(true);
    expect(workflowBindable({ owner_scope_type: "project", owner_scope_id: "q" }, { ...where, projectId: "p" })).toBe(false);
    expect(workflowBindable({ owner_scope_type: "project", owner_scope_id: "p" }, where)).toBe(false);
    expect(workflowBindable({ owner_scope_type: "user", owner_scope_id: "me" }, where)).toBe(true);
    expect(workflowBindable({ owner_scope_type: "user", owner_scope_id: "me" }, { ...where, projectId: "p" })).toBe(false);
    expect(workflowBindable({ owner_scope_type: "user", owner_scope_id: "me" }, { ...where, audience: "project_shared" })).toBe(false);
    expect(workflowBindable({ owner_scope_type: "agent", owner_scope_id: "agent" }, where)).toBe(true);
    expect(workflowBindable({ owner_scope_type: "agent", owner_scope_id: "agent" }, { ...where, audience: "project_shared" })).toBe(false);
  });
});
