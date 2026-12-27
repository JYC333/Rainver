import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliAgentToolTransport } from "../src/modules/runs/cliToolTransport.js";
import { OperationToolResponse } from "../src/modules/systemActions/operations/agentResult.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { PgAutomationRepository } from "../src/modules/automations/repository.js";
import { registerAutomationOwnedTargetHandlers } from "../src/modules/automations/targetHandlers.js";
import { linkProjectAgent, seedCalendarRun } from "./support/calendarRun.js";
import { seedServerRuntimeProfile, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { operationRuntime } from "../src/modules/systemActions/operations/runtime.js";
import { sessionActor } from "../src/modules/systemActions/operations/actor.js";

// ADR 0040 stage 2, schedule control: an Agent's schedule command locks the item's Project before the operation core
// pins the person and the Run, then the work decision's role locks, then the domain's rows (Project → person → Run →
// roles → domain, `projects/access.ts`). A Project archive, a member's removal or an Agent's removal holding the Project
// therefore never deadlocks with it: the command waits before it holds the Run or the Automation, and then decides on
// what committed. The decision is person ∩ calling Agent for every change and creation (the stop-loss pause included);
// the Agent a new Project Automation runs with is checked separately.

const db = useTestDatabase(import.meta.filename);
let space: string, owner: string, editor: string, project: string, host: string;
const config = () => loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
type Run = Awaited<ReturnType<typeof seedCalendarRun>>;
const call = async (run: Run, name: string, args: object, id: string = randomUUID()) =>
  await new CliAgentToolTransport(config()).call(run, { name, id, arguments: args }) as OperationToolResponse;
const code = (response: OperationToolResponse) => (response.body as { error?: { metadata?: { code?: string } } }).error?.metadata?.code;
const weekly = { kind: "calendar", times: ["07:30"], weekdays: [1], timezone: "Europe/Berlin" };

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "machines", "source_providers", "source_connectors"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); editor = randomUUID(); project = randomUUID(); host = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project });
  await seedSpaceMember(db.pool, { space, user: editor });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`,
    [randomUUID(), space, project, editor]);
  await db.pool.query(`INSERT INTO project_folders(id,space_id,project_id,created_by_user_id,name,status,kind,is_primary,protected,system_managed,created_at,updated_at)
    VALUES($1,$2,$3,$4,'Code','active','code',true,false,false,now(),now())`, [randomUUID(), space, project, owner]);
});
afterEach(() => registerAutomationOwnedTargetHandlers());

/** The person's own private conversation in the Project, its Agent one of the Project's unless `admitted` is false. */
async function projectRun(user: string, admitted = true): Promise<Run> {
  const seeded = await seedCalendarRun(db.pool, { space, instructingUser: user });
  await seedServerRuntimeProfile(db.pool, { space, agent: seeded.agent_id!, hostId: host });
  await db.pool.query("UPDATE sessions SET project_id=$2 WHERE id=$1", [seeded.session_id, project]);
  if (admitted) await linkProjectAgent(db.pool, { space, project, agent: seeded.agent_id, user });
  return (await db.pool.query<Run>("UPDATE runs SET project_id=$2 WHERE id=$1 RETURNING *", [seeded.id, project])).rows[0]!;
}

async function projectAutomation(agentId: string): Promise<string> {
  return (await new PgAutomationRepository(db.pool).create({ spaceId: space, ownerUserId: owner, agentId, projectId: project, name: "Weekly review",
    triggerType: "manual", configJson: { target_type: "agent_run", prompt: "Review." }, preflightSnapshot: {} })).id;
}

const stored = async (id: string) => (await db.pool.query<{ status: string; trigger_type: string; config_json: Record<string, unknown> }>(
  "SELECT status,trigger_type,config_json FROM automations WHERE id=$1", [id])).rows[0]!;

/** Until another backend waits on a lock (the command blocked behind the holder). */
async function waitsOnLock(holderPid: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const waiting = await db.pool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND pid<>$1 AND datname=current_database()`, [holderPid]);
    if (waiting.rows.length) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("the command never waited on the Project");
}

/**
 * Holds the Project as an archive, a role removal or an Agent removal does, lets the command start and wait, then takes
 * the Run and the Automation `FOR UPDATE` within a short lock timeout (a command holding either would make this a
 * deadlock or a timeout), applies `change` and commits.
 */
async function raceWithProjectHolder(run: Run, automation: string, command: () => Promise<OperationToolResponse>, change: (q: (sql: string, params: unknown[]) => Promise<unknown>) => Promise<unknown>) {
  const holder = await db.pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM projects WHERE id=$1 FOR UPDATE", [project]);
    const pid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    const pending = command();
    await waitsOnLock(pid);
    await holder.query("SET LOCAL lock_timeout = '3s'");
    await holder.query("SELECT 1 FROM runs WHERE id=$1 FOR UPDATE", [run.id]);
    await holder.query("SELECT 1 FROM automations WHERE id=$1 FOR UPDATE", [automation]);
    await change((sql, params) => holder.query(sql, params));
    await holder.query("COMMIT");
    return await pending;
  } catch (error) {
    await holder.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    holder.release();
  }
}

describe("schedule control lock order and person ∩ Agent", () => {
  it("waits for a Project archive before holding the Run or the Automation, then refuses on the archived Project", async () => {
    const run = await projectRun(editor);
    const automation = await projectAutomation(run.agent_id!);
    const result = await raceWithProjectHolder(run, automation, () => call(run, "schedule.update", { category: "automation", id: automation, schedule: weekly }),
      (q) => q("UPDATE projects SET deleted_at=now() WHERE id=$1", [project]));
    expect(result.httpStatus, JSON.stringify(result.body)).toBe(409);
    expect(await stored(automation)).toMatchObject({ trigger_type: "manual" });
  });

  it("waits for a member's removal, then refuses the person who no longer edits the Project", async () => {
    const run = await projectRun(editor);
    const automation = await projectAutomation(run.agent_id!);
    const result = await raceWithProjectHolder(run, automation, () => call(run, "schedule.set_status", { category: "automation", id: automation, status: "paused" }),
      (q) => q("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2", [project, editor]));
    expect(result.httpStatus, JSON.stringify(result.body)).toBe(409);
    expect(await stored(automation)).toMatchObject({ status: "active" });
  });

  it("waits for the calling Agent's removal from the Project, then refuses it", async () => {
    const run = await projectRun(editor);
    const automation = await projectAutomation(run.agent_id!);
    const result = await raceWithProjectHolder(run, automation, () => call(run, "schedule.update", { category: "automation", id: automation, schedule: weekly }),
      (q) => q("UPDATE project_agent_links SET status='removed',removed_at=now() WHERE project_id=$1 AND agent_id=$2", [project, run.agent_id]));
    expect([result.httpStatus, code(result)], JSON.stringify(result.body)).toEqual([409, "work_agent_not_admitted"]);
    expect(await stored(automation)).toMatchObject({ trigger_type: "manual" });
  });

  it("a change that commits first is seen whole by the archive that waited for it", async () => {
    const run = await projectRun(editor);
    const automation = await projectAutomation(run.agent_id!);
    const [changed] = await Promise.all([
      call(run, "schedule.update", { category: "automation", id: automation, schedule: weekly }),
      (async () => {
        const archiver = await db.pool.connect();
        try {
          await archiver.query("BEGIN");
          await archiver.query("SET LOCAL lock_timeout = '10s'");
          await archiver.query("SELECT 1 FROM projects WHERE id=$1 FOR UPDATE", [project]);
          await archiver.query("SELECT 1 FROM automations WHERE id=$1 FOR UPDATE", [automation]);
          await archiver.query("ROLLBACK");
        } finally { archiver.release(); }
      })(),
    ]);
    // Either order completes without a deadlock; the change itself is decided on what it saw.
    expect([200, 409]).toContain(changed.httpStatus);
  });

  /** Holds `projectId` as an archive does; once the command waits, takes `then` within a short lock timeout and commits. */
  async function holdProject(projectId: string, command: () => Promise<{ httpStatus?: number; http_status?: number }>, then: (q: (sql: string, params: unknown[]) => Promise<unknown>) => Promise<unknown>) {
    const holder = await db.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM projects WHERE id=$1 FOR UPDATE", [projectId]);
      const pid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      const pending = command();
      await waitsOnLock(pid);
      await holder.query("SET LOCAL lock_timeout = '3s'");
      await then((sql, params) => holder.query(sql, params));
      await holder.query("COMMIT");
      return await pending;
    } catch (error) {
      await holder.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { holder.release(); }
  }
  const secondProject = async () => {
    const other = randomUUID();
    await db.pool.query(`INSERT INTO projects SELECT (jsonb_populate_record(NULL::projects, to_jsonb(p) || jsonb_build_object('id',$2::text,'name','Other '||$2::text))).* FROM projects p WHERE id=$1`, [project, other]);
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, other, editor]);
    return other;
  };

  it("from one Project's conversation on another Project's item, locks the conversation's Project too, before the Run", async () => {
    const run = await projectRun(editor);
    const other = await secondProject();
    const automation = (await new PgAutomationRepository(db.pool).create({ spaceId: space, ownerUserId: owner, agentId: run.agent_id!, projectId: other, name: "Other",
      triggerType: "manual", configJson: { target_type: "agent_run", prompt: "Review." }, preflightSnapshot: {} })).id;
    // The Run is not held while the conversation's Project is: the holder takes it at once, nothing deadlocks.
    const result = await holdProject(project, () => call(run, "schedule.set_status", { category: "automation", id: automation, status: "paused" }),
      (q) => q("SELECT 1 FROM runs WHERE id=$1 FOR UPDATE", [run.id]));
    expect([200, 409]).toContain(result.httpStatus);
  });

  it("a reader who does not write still takes the Project before the Run, then is refused", async () => {
    const run = await projectRun(editor);
    const automation = await projectAutomation(run.agent_id!);
    await db.pool.query("UPDATE project_members SET role='viewer' WHERE user_id=$1", [editor]);
    const result = await holdProject(project, () => call(run, "schedule.set_status", { category: "automation", id: automation, status: "paused" }),
      (q) => q("SELECT 1 FROM runs WHERE id=$1 FOR UPDATE", [run.id]));
    expect(result.httpStatus, JSON.stringify(result)).toBe(409);
    expect(JSON.stringify((result as { body?: unknown }).body)).not.toMatch(/temporarily_unavailable|retryable":true/);
    expect(await stored(automation)).toMatchObject({ status: "active" });
  });

  it("a reader's creation takes the Run's Project before the Run, waits for an archive, then is refused with nothing created", async () => {
    const run = await projectRun(editor);
    await db.pool.query("UPDATE project_members SET role='viewer' WHERE user_id=$1", [editor]);
    const before = Number((await db.pool.query("SELECT count(*) FROM automations WHERE project_id=$1", [project])).rows[0].count);
    // The holder archives the Project and then takes the Run: had the creation pinned the Run first, this would deadlock.
    const result = await holdProject(project, () => call(run, "schedule.create_automation", { name: "Weekly", prompt: "Check.", schedule: weekly }),
      async (q) => {
        await q("UPDATE projects SET status='archived' WHERE id=$1", [project]);
        await q("SELECT 1 FROM runs WHERE id=$1 FOR UPDATE", [run.id]);
      });
    expect(result.httpStatus, JSON.stringify(result)).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify((result as { body?: unknown }).body)).not.toMatch(/temporarily_unavailable|retryable":true|deadlock/);
    expect(Number((await db.pool.query("SELECT count(*) FROM automations WHERE project_id=$1", [project])).rows[0].count)).toBe(before);
  });

  it("the person's automation center takes the item's Project before the person", async () => {
    const automation = await projectAutomation((await projectRun(editor)).agent_id!);
    const center = async () => (await operationRuntime(config())).execute("work.center.control", { category: "automation", id: automation, operation: "pause" },
      sessionActor({ spaceId: space, userId: editor }), randomUUID(), randomUUID());
    // A member removal holds the Project, then the person's membership: the center never holds the person first.
    const result = await holdProject(project, center, async (q) => {
      await q("SELECT 1 FROM space_memberships WHERE space_id=$1 AND user_id=$2 FOR UPDATE", [space, editor]);
      await q("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2", [project, editor]);
    });
    // Refused on what committed (the person no longer edits it), not aborted as a deadlock victim.
    expect(result.http_status, JSON.stringify(result)).toBe(409);
    expect(JSON.stringify((result as { body?: unknown }).body)).not.toMatch(/temporarily_unavailable|retryable":true/);
    expect(await stored(automation)).toMatchObject({ status: "active" });
  });

  it("keeps the Space admin's stop-loss pause, but only with an Agent of the Project", async () => {
    const outsider = await projectRun(owner, false);
    const automation = await projectAutomation((await projectRun(editor)).agent_id!);
    await db.pool.query("UPDATE automations SET manager_user_ids=$2 WHERE id=$1", [automation, [editor]]);
    // The Space owner manages it anyway (owner level); with an Agent outside the Project neither a pause nor a change.
    expect(code(await call(outsider, "schedule.set_status", { category: "automation", id: automation, status: "paused" }))).toBe("work_agent_not_admitted");
    expect(code(await call(outsider, "schedule.update", { category: "automation", id: automation, schedule: weekly }))).toBe("work_agent_not_admitted");
    expect(await stored(automation)).toMatchObject({ status: "active", trigger_type: "manual" });
    // With one of the Project's Agents the stop-loss pause still works.
    await linkProjectAgent(db.pool, { space, project, agent: outsider.agent_id, user: owner });
    const paused = await call(outsider, "schedule.set_status", { category: "automation", id: automation, status: "paused" });
    expect(paused.httpStatus, JSON.stringify(paused.body)).toBe(200);
    expect(await stored(automation)).toMatchObject({ status: "paused" });
  });

  it("creates a Project Automation only as person ∩ calling Agent, and only to run with one of the Project's Agents", async () => {
    const run = await projectRun(editor);
    const stranger = await projectRun(editor, false);
    // A runner outside the Project, named by an admitted calling Agent: refused, nothing created.
    const runnerOutside = await call(run, "schedule.create_automation", { name: "x", prompt: "Check.", schedule: weekly, agent_id: stranger.agent_id });
    expect([runnerOutside.httpStatus, code(runnerOutside)], JSON.stringify(runnerOutside.body)).toEqual([409, "work_execution_agent_not_admitted"]);
    // A calling Agent outside the Project, naming an admitted runner: refused as well.
    const callerOutside = await call(stranger, "schedule.create_automation", { name: "x", prompt: "Check.", schedule: weekly, agent_id: run.agent_id });
    expect([callerOutside.httpStatus, code(callerOutside)], JSON.stringify(callerOutside.body)).toEqual([409, "work_agent_not_admitted"]);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM automations")).rows[0].n).toBe(0);
    // A read-only member is refused by the domain first, as before.
    await db.pool.query("UPDATE project_members SET role='viewer' WHERE user_id=$1", [editor]);
    expect((await call(run, "schedule.create_automation", { name: "x", prompt: "Check.", schedule: weekly })).httpStatus).toBe(409);
    await db.pool.query("UPDATE project_members SET role='member' WHERE user_id=$1", [editor]);
    const created = await call(run, "schedule.create_automation", { name: "Weekly", prompt: "Check.", schedule: weekly });
    expect(created.httpStatus, JSON.stringify(created.body)).toBe(201);
  });
});
