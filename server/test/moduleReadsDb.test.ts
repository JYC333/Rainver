import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PERSONAL_ACCOUNT_READ_ACTION } from "@rainver/protocol";
import { loadConfig } from "../src/config.js";
import { agentsModule } from "../src/modules/agents/index.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { OperationalAlertService } from "../src/modules/notifications/operationalAlerts.js";
import { PgRunToolIdentityRepository } from "../src/modules/runs/runToolIdentityRepository.js";
import { buildRunToolGrants } from "../src/modules/systemActions/runToolGrants.js";
import { dispatchToolAllowance } from "../src/modules/systemActions/scenarioToolAllowance.js";
import { PgTaskRepository } from "../src/modules/tasks/repository.js";
import { seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { resetTables } from "./support/resetTables.js";
import { runTool } from "./support/runTool.js";
import { useTestDatabase } from "./support/testDatabase.js";

// Module-owned reads have two callers with different audiences: a Project
// Run's Agent (task.list) and the signed-in person's own browser (account
// reads). These tests hold each result to its audience on real PostgreSQL.
const db = useTestDatabase(import.meta.filename);
const SPACE = randomUUID(), OWNER = randomUUID(), MEMBER = randomUUID();
const PROJECT = randomUUID(), OTHER_PROJECT = randomUUID();
let config: ReturnType<typeof loadConfig>;

beforeEach(async () => {
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: OWNER, project: PROJECT, spaceType: "household", projectName: "Shared reads" });
  await seedSpaceMember(db.pool, { space: SPACE, user: MEMBER });
  await db.pool.query(
    `INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at)
     VALUES ($1,$2,$3,'Elsewhere','active',now(),now())`, [OTHER_PROJECT, SPACE, OWNER],
  );
  for (const project of [PROJECT, OTHER_PROJECT]) {
    await db.pool.query(
      `INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), SPACE, project, MEMBER],
    );
  }
});

afterEach(() => __setAuthIdentityForTests(null));

/** A running Project Run instructed by `person`, holding the dispatch grants plus `extra`. */
async function projectRun(person: string, extra: string[] = []) {
  const id = randomUUID();
  const allowance = [...dispatchToolAllowance(), ...extra];
  const grants = await buildRunToolGrants(allowance, { allowed_tools: allowance });
  await seedRun(db.pool, { id, space: SPACE, owner: person, agent: randomUUID(), version: randomUUID() });
  await db.pool.query(
    `UPDATE runs SET status='running',project_id=$2,instructed_by_user_id=$3,permission_snapshot_json=$4::jsonb WHERE id=$1`,
    [id, PROJECT, person, JSON.stringify({ tool_grants: grants, scenario_tool_allowance: allowance })],
  );
  // A live attempt bound to the caller's launch, as a real Agent turn has.
  const launch = randomUUID();
  await db.pool.query(
    `INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,created_at,updated_at)
     VALUES ($1,$2,$3,1,'running',$4,now(),now())`, [randomUUID(), SPACE, id, launch],
  );
  const token = await new PgRunToolIdentityRepository(db.pool).issue({ id, space_id: SPACE }, 60_000, null, launch);
  return { id, call: (action?: string, args?: object) => runTool(config, id, token, action, args) };
}

const createTask = (owner: string, input: { project_id: string; title: string; visibility: string }) =>
  new PgTaskRepository(db.pool).createTask({ spaceId: SPACE, userId: owner }, { status: "ready", ...input });

describe("module reads (real Postgres)", () => {
  it("gives a Project Agent task.list under the instructing person's access and no account read", async () => {
    const shared = await createTask(OWNER, { project_id: PROJECT, title: "Shared work", visibility: "space_shared" });
    const done = await createTask(OWNER, { project_id: PROJECT, title: "Shared done", visibility: "space_shared" });
    await db.pool.query("UPDATE tasks SET status='done' WHERE id=$1", [done.id]);
    await createTask(OWNER, { project_id: PROJECT, title: "Owner private", visibility: "private" });
    await createTask(OWNER, { project_id: OTHER_PROJECT, title: "Other project", visibility: "space_shared" });
    const run = await projectRun(MEMBER);

    const names = (await run.call()).json().tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain("task.list");
    expect(names).not.toContain(PERSONAL_ACCOUNT_READ_ACTION);

    const listed = await run.call("task.list", {});
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toMatchObject({ ok: true, tool: "task.list" });
    expect(listed.json().tasks.map((task: { title: string }) => task.title).sort()).toEqual(["Shared done", "Shared work"]);
    // The Agent-facing row is a wire contract: later actions copy `task_id` from it.
    expect(listed.json().tasks.find((task: { task_id: string }) => task.task_id === shared.id)).toEqual({
      task_id: shared.id, title: "Shared work", status: "ready", column_key: expect.any(String), priority: expect.anything(),
      due_at: null, due_date_only: false, start_after: null, blocked_reason: null,
    });
    expect((await run.call("task.list", { status: "done" })).json().tasks.map((task: { title: string }) => task.title))
      .toEqual(["Shared done"]);

    // Losing Project membership narrows the same read to nothing; it is not a new error.
    await db.pool.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [PROJECT, MEMBER]);
    expect((await run.call("task.list", {})).json()).toEqual({ ok: true, tool: "task.list", tasks: [] });

    const refused = await run.call(PERSONAL_ACCOUNT_READ_ACTION, { kind: "projects", status: "all" });
    expect(refused.json()).toMatchObject({ ok: false, error_code: "system_action_not_granted" });
    expect(refused.body).not.toMatch(/Shared reads|Elsewhere/);
  });

  it("refuses an account read to a Project Run even when the Run holds the grant", async () => {
    const run = await projectRun(OWNER, [PERSONAL_ACCOUNT_READ_ACTION]);
    expect((await run.call()).json().tools.map((tool: { name: string }) => tool.name)).toContain(PERSONAL_ACCOUNT_READ_ACTION);

    for (const input of [{ kind: "projects", status: "all" }, { kind: "spaces" }, { kind: "tasks" }, { kind: "notifications" }, { kind: "settings" }]) {
      const refused = await run.call(PERSONAL_ACCOUNT_READ_ACTION, input);
      expect(refused.json(), refused.body).toMatchObject({ ok: false });
      expect(refused.body).not.toMatch(/Shared reads|Elsewhere|Main/);
    }
    expect((await db.pool.query(
      "SELECT 1 FROM run_events WHERE run_id=$1 AND metadata_json ? 'account_read'", [run.id],
    )).rowCount).toBe(0);
  });

  it("answers the browser's quick reads as the signed-in person only", async () => {
    const home = async (user: string) => {
      const id = randomUUID();
      await db.pool.query("INSERT INTO spaces (id,name,type,created_by_user_id,created_at,updated_at) VALUES ($1,'Personal','personal',$2,now(),now())", [id, user]);
      await db.pool.query("INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'owner','active',now(),now())", [randomUUID(), id, user]);
    };
    await home(OWNER);
    await home(MEMBER);
    await createTask(OWNER, { project_id: PROJECT, title: "Shared work", visibility: "space_shared" });
    await db.pool.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [OTHER_PROJECT, MEMBER]);
    await new OperationalAlertService(db.pool).emit({
      kind: "gmail_monitor_matches", title: "Owner notice", message: "Owner-only alert body",
      userId: OWNER, projectId: PROJECT, spaceId: SPACE, dedupeKey: randomUUID(),
    });
    const app = buildModuleServer(config, [agentsModule]);
    const read = (payload: object) => app.inject({ method: "POST", url: "/api/v1/me/assistant/reads", payload });
    try {
      __setAuthIdentityForTests({ spaceId: SPACE, userId: OWNER });
      const tasks = await read({ kind: "tasks", query: "" });
      expect(tasks.statusCode, tasks.body).toBe(200);
      expect(tasks.headers["cache-control"]).toContain("no-store");
      // The response keeps its original shape: items only, no selector echoed.
      expect(tasks.json()).toEqual({ items: expect.arrayContaining([
        { title: "Shared reads", space: "Main", text: "Shared work" },
        { title: "Elsewhere", space: "Main", text: "" },
      ]) });
      expect((await read({ kind: "tasks", query: "Elsewhere" })).json()).toEqual({ items: [{ title: "Elsewhere", space: "Main", text: "" }] });
      expect((await read({ kind: "notifications" })).json()).toEqual({
        items: [{ title: "Owner notice", space: "Main", text: expect.stringContaining("Owner-only alert body") }],
      });
      expect((await read({ kind: "settings" })).statusCode).toBe(422);
      expect((await read({ kind: "tasks" })).statusCode).toBe(422);

      __setAuthIdentityForTests({ spaceId: SPACE, userId: MEMBER });
      expect((await read({ kind: "tasks", query: "" })).json()).toEqual({ items: [{ title: "Shared reads", space: "Main", text: "Shared work" }] });
      expect((await read({ kind: "notifications" })).json()).toEqual({ items: [] });
    } finally {
      await app.close();
    }
  });
});
