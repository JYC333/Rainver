import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { ProjectWorkUpdate } from "@rainver/protocol";
import { resolveUserActorId } from "../src/db/actorResolver.js";
import { registeredWorkEventKinds } from "../src/modules/projectWork/eventKinds.js";
import { getProjectUpdates, UPDATE_KINDS } from "../src/modules/projectWork/updatesReadModel.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import { seedAgentWithVersion, seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { projectUpdatesInOneStatement, type OneStatementUpdate } from "./support/projectUpdatesOneStatement.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * The feed asks what an event says and who may read it separately. Its pages
 * must be the ones a single statement would give (`projectUpdatesInOneStatement`),
 * for readers who see all, some and little of it, and after access is taken away.
 */
const db = useTestDatabase(import.meta.filename);
let space: string, project: string, otherProject: string, owner: string, member: string, outsider: string, actor: string, room: string;
/** What events may be about and refer to, by name. */
let ids: Record<string, string>;

const insert = async (table: string, row: Record<string, unknown>) => {
  const columns = Object.keys(row);
  await db.pool.query(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(",")})`, Object.values(row));
  return row;
};
const now = "2026-12-01T08:00:00.000Z", stamps = { created_at: now, updated_at: now };
const task = (id: string, row: Record<string, unknown> = {}) => insert("tasks", { id, space_id: space, project_id: project, title: `Task ${id.slice(0, 8)}`, status: "in_progress",
  owner_user_id: owner, created_by_user_id: owner, visibility: "space_shared", ...stamps, ...row });
const object = (id: string, type: string, row: Record<string, unknown> = {}) => insert("space_objects", { id, space_id: space, object_type: type, title: `Object ${id.slice(0, 8)}`,
  owner_user_id: owner, created_by_user_id: owner, primary_project_id: project, visibility: "space_shared", ...stamps, ...row });
const thread = async (id: string, row: Record<string, unknown> = {}) => {
  await object(id, "inquiry_thread", row);
  await insert("inquiry_threads", { object_id: id, space_id: space, project_id: project, kind: "question", statement: `Question ${id.slice(0, 8)}` });
};
const artifact = (id: string, row: Record<string, unknown> = {}) => insert("artifacts", { id, space_id: space, project_id: project, artifact_type: "report", title: "Result", export_formats_json: "[]",
  owner_user_id: owner, visibility: "space_shared", ...stamps, ...row });
const memory = (id: string, user: string) => insert("memory_entries", { id, space_id: space, scope_type: "user", memory_type: "semantic", content: "x", status: "active", owner_user_id: user, subject_user_id: user,
  title: `Memory ${id.slice(0, 8)}`, visibility: "private", confidence: 1, importance: 0.5, version: 1, access_count: 0, ...stamps });
const notice = (id: string, user: string, payload: unknown = { alert_kind: "phd_opportunity_update", batch_id: randomUUID() }) => insert("activity_records", { id, space_id: space, project_id: project, user_id: user, owner_user_id: user,
  activity_type: "operational_alert", source_trust: "internal_system", title: `Notice ${id.slice(0, 8)}`, content: "", payload_json: JSON.stringify(payload), visibility: "private", occurred_at: now, ...stamps });
const grant = (type: string, id: string, user: string, level = "full") => insert("content_access_grants", { id: randomUUID(), space_id: space, resource_type: type, resource_id: id, grantee_user_id: user,
  access_level: level, granted_by_user_id: owner, ...stamps });

let written = 0;
async function event(kind: string, subject: string | null, data: Record<string, unknown> = {}, occurredAt?: string): Promise<string> {
  const id = randomUUID(), type = registeredWorkEventKinds().find(item => item.kind === kind)!.subjects[0]!;
  // Several to the same moment, and moments apart by less than a JS Date can tell.
  const moment = Math.floor(written++ / 3);
  await insert("project_work_events", { id, space_id: space, project_id: project, event_kind: kind, subject_type: type, subject_id: subject ?? project, actor_id: actor,
    occurred_at: occurredAt ?? `2026-12-01 08:00:${String(Math.floor(moment / 1000) % 60).padStart(2, "0")}.${String(moment % 1000).padStart(6, "0")}+00`, data_json: JSON.stringify(data), created_at: now });
  return id;
}

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  written = 0;
  [space, project, otherProject, owner, member, outsider, room] = Array.from({ length: 7 }, () => randomUUID()) as [string, string, string, string, string, string, string];
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "household" });
  for (const user of [member, outsider]) {
    await seedSpaceMember(db.pool, { space, user });
    await insert("project_members", { id: randomUUID(), space_id: space, project_id: project, user_id: user, role: "member", status: "active", ...stamps });
  }
  await insert("projects", { id: otherProject, space_id: space, owner_user_id: owner, name: "Other", status: "active", ...stamps });
  actor = await resolveUserActorId(db.pool, space, owner);
  await insert("rooms", { id: room, space_id: space, project_id: project, created_by_user_id: owner, title: "Room", status: "active", is_mainline: false, ...stamps });
  for (const user of [owner, member]) await insert("room_user_members", { id: randomUUID(), space_id: space, room_id: room, user_id: user, role: user === owner ? "owner" : "member", status: "active", ...stamps });
  const session = randomUUID();
  await insert("sessions", { id: session, space_id: space, project_id: project, room_id: room, status: "active", ...stamps });

  ids = Object.fromEntries(["task", "taskPrivate", "taskGranted", "taskSummary", "taskDeleted", "taskElsewhere", "note", "notePrivate", "noteSummary", "noteElsewhere", "noteNowhere",
    "thread", "threadPrivate", "threadSummary", "threadGranted", "artifact", "artifactPrivate", "artifactOfTask", "artifactOfPrivateTask", "artifactLoose", "artifactOfRun", "artifactResearch", "artifactResearchHidden",
    "memoryOwner", "memoryMember", "noticeOwner", "noticeMember", "noticeOther", "run", "runPrivate", "runRoom", "gone"].map(name => [name, randomUUID()]));
  const agent = randomUUID(), version = randomUUID();
  await seedAgentWithVersion(db.pool, { agent, version, space, owner });
  for (const run of ["run", "runPrivate", "runRoom"]) await seedRun(db.pool, { id: ids[run]!, space, owner, agent, version, existingAgent: true });
  await db.pool.query("UPDATE runs SET project_id=$1", [project]);
  await db.pool.query("UPDATE runs SET visibility='private' WHERE id=$1", [ids.runPrivate]);
  await db.pool.query("UPDATE runs SET session_id=$2 WHERE id=$1", [ids.runRoom, session]);
  await task(ids.task!); await task(ids.taskPrivate!, { visibility: "private" }); await task(ids.taskGranted!, { visibility: "selected_users" }); await task(ids.taskSummary!, { access_level: "summary" });
  await task(ids.taskDeleted!, { deleted_at: now }); await task(ids.taskElsewhere!, { project_id: otherProject });
  await object(ids.note!, "note"); await object(ids.notePrivate!, "note", { visibility: "private" }); await object(ids.noteSummary!, "note", { access_level: "summary" });
  await object(ids.noteElsewhere!, "note", { primary_project_id: otherProject }); await object(ids.noteNowhere!, "note", { primary_project_id: null });
  await thread(ids.thread!); await thread(ids.threadPrivate!, { visibility: "private" }); await thread(ids.threadSummary!, { access_level: "summary" }); await thread(ids.threadGranted!, { visibility: "selected_users" });
  await artifact(ids.artifact!); await artifact(ids.artifactPrivate!, { visibility: "private" }); await artifact(ids.artifactOfRun!, { run_id: ids.runRoom });
  for (const [name, of] of [["artifactOfTask", "task"], ["artifactOfPrivateTask", "taskPrivate"], ["artifactLoose", null]] as const) {
    await artifact(ids[name]!, { project_id: null });
    if (of) await insert("task_artifacts", { id: randomUUID(), space_id: space, task_id: ids[of], artifact_id: ids[name], role: "output", created_at: now });
  }
  // What a research call produced is read only by who reads the call: here through its Thread.
  for (const [name, asking] of [["artifactResearch", "thread"], ["artifactResearchHidden", "threadPrivate"]] as const) {
    await artifact(ids[name]!);
    const operation = randomUUID(), step = randomUUID();
    await insert("inquiry_thread_steps", { id: step, space_id: space, project_id: project, thread_id: ids[asking], kind: "invoke_research", status: "done", slot: "background", method_version: "problem_solving.v1",
      method_stage: "act", work_kind: "invoke_research", round_number: 1, origin: "system", created_at: now, started_at: now, completed_at: now, target_ref_kind: "research_operation", target_ref_id: operation });
    await insert("project_operations", { id: operation, research_step_id: step, research_call_key: operation, space_id: space, project_id: project, kind: "research", title: "Research", status: "completed", created_by_user_id: owner,
      progress_json: JSON.stringify({ artifact_ids: [ids[name]] }), research_call_json: JSON.stringify({ schema_version: "research_call.v1", operation_id: operation, step_id: step, thread_id: ids[asking], scope: {} }), ...stamps });
  }
  await grant("task", ids.taskGranted!, member); await grant("space_object", ids.threadGranted!, member);
  await memory(ids.memoryOwner!, owner); await memory(ids.memoryMember!, member);
  await notice(ids.noticeOwner!, owner); await notice(ids.noticeMember!, member); await notice(ids.noticeOther!, member, { alert_kind: "phd_application_reminder" });
});

const REFERENCES: Record<string, string[]> = {
  note: ["note", "notePrivate", "noteSummary", "noteElsewhere", "noteNowhere", "gone", "thread"],
  inquiry_thread: ["thread", "threadPrivate", "threadSummary", "threadGranted", "note"],
  task: ["task", "taskPrivate", "taskGranted", "taskSummary", "taskDeleted", "taskElsewhere"],
  artifact: ["artifact", "artifactPrivate", "artifactOfTask", "artifactOfPrivateTask", "artifactLoose", "artifactOfRun", "artifactResearch", "artifactResearchHidden", "gone"],
};

/** Every kind about every subject it may have, with every Run, every reference, reversals, rounds and batches. */
async function story(): Promise<void> {
  const subjects: Record<string, string[]> = {
    task: ["task", "taskPrivate", "taskGranted", "taskSummary", "taskDeleted", "gone"], inquiry_thread: ["thread", "threadPrivate", "threadSummary", "threadGranted", "gone"],
    memory_entry: ["memoryOwner", "memoryMember", "gone"], activity: ["noticeOwner", "noticeMember", "noticeOther"], project: [""],
  };
  const runs = [null, "run", "runPrivate", "runRoom", "gone"];
  const kinds = registeredWorkEventKinds();
  const told: string[] = [];
  let turn = 0;
  for (const kind of kinds) for (const subject of subjects[kind.subjects[0]!] ?? []) {
    const run = runs[turn++ % runs.length];
    told.push(await event(kind.kind, ids[subject] ?? null, { summary: `${kind.kind} ${turn}` }));
    if (run) await event(kind.kind, ids[subject] ?? null, { run_id: ids[run], batch_key: `batch-${turn % 4}` });
  }
  for (const [type, names] of Object.entries(REFERENCES)) for (const name of names) {
    await event("project.reported", null, { summary: `${type} ${name}`, reference_refs: [{ type, id: ids[name] }] });
    await event("task.reported", ids.task!, { summary: `${type} ${name} and a Task`, reference_refs: [{ type: "task", id: ids.task }, { type, id: ids[name] }] });
  }
  for (const refs of [[], [{ type: "project", id: project }], ["text"], [{ type: "task" }]]) await event("project.reported", null, { summary: "odd references", reference_refs: refs });
  // Rounds: the close-out and its conclusion read alike, only one of them, or neither.
  for (const subject of ["thread", "threadSummary", "threadGranted"]) for (const closing of runs) for (const concluding of runs) {
    const closeout = randomUUID();
    const concluded = await event("thread.concluded", ids[subject]!, { closeout_id: closeout, change_summary: "What it came to", ...concluding ? { run_id: ids[concluding] } : {} });
    const closed = await event("thread.round_closed", ids[subject]!, { closeout_id: closeout, ...closing ? { run_id: ids[closing] } : {} });
    if (closing === "run") await event("thread.round_closeout_reverted", ids[subject]!, { undo_of_event_id: closed });
    if (concluding === "run") await event("thread.concluded", ids[subject]!, { undo_of_event_id: concluded });
  }
  for (const id of told.filter((_, index) => index % 5 === 0)) await event("project.reported", null, { summary: "put back", undo_of_event_id: id });
}

/** One update, or one member of a fold, reduced to what the statement says of it. */
const of = (update: Omit<ProjectWorkUpdate, "members">) => ({ id: update.id, kind: update.event_kind, subject: update.subject?.id ?? null, title: update.subject?.title ?? null, undone: update.undone_by_event_id });
const expected = (row: OneStatementUpdate) => {
  const subject = { subject: row.task_id ?? row.thread_id ?? row.memory_id ?? row.notice_id, title: row.task_title ?? row.thread_statement ?? row.memory_title ?? (row.notice_id ? "" : null) };
  const own = { id: row.id, kind: row.event_kind, ...subject, undone: row.undone_by_event_id };
  return row.iteration_event_id ? [own, { id: row.iteration_event_id, kind: "thread.concluded", ...subject, undone: row.iteration_undone_by }] : [own];
};

/** Both readings page after page, each from its own cursor. Returns every id shown. */
async function samePages(user: string, pageSize: number): Promise<string[]> {
  const identity = { spaceId: space, userId: user }, seen: string[] = [];
  let cursor: string | null = null, after: OneStatementUpdate | null = null;
  for (let page = 0; page < 1000; page++) {
    const rows = await projectUpdatesInOneStatement(db.pool, identity, project, UPDATE_KINDS, after, pageSize + 1);
    const feed = await getProjectUpdates(db.pool, identity, project, cursor, pageSize);
    const shown = rows.slice(0, pageSize), last = shown.at(-1);
    const told = feed.items.flatMap(item => item.members ?? [item]).map(of);
    expect(told).toEqual(shown.flatMap(expected));
    expect(feed.next_cursor).toBe(rows.length > pageSize ? `${last!.cursor_at}|${last!.seq}` : null);
    seen.push(...told.map(item => item.id));
    if (!feed.next_cursor) return seen;
    cursor = feed.next_cursor;
    after = last!;
  }
  throw new Error("The pages never ended");
}

describe("the Project's updates, page by page", () => {
  it("are the pages one statement gives, for each reader and page size", async (ctx) => {
    if (!db.available) return ctx.skip();
    await story();
    const all: Record<string, string[]> = {};
    for (const user of [owner, member, outsider]) {
      all[user] = await samePages(user, 30);
      expect(new Set(all[user]).size).toBe(all[user]!.length);
    }
    expect(await samePages(member, 11)).toEqual(all[member]);
    expect(all[owner]!.length).toBeGreaterThan(all[member]!.length);
    expect(all[member]!.length).toBeGreaterThan(all[outsider]!.length);
    expect(all[outsider]!.length).toBeGreaterThan(60);
    // A research output is told apart from other Artifacts, not merely withheld.
    const saying = async (user: string) => {
      const found = await db.pool.query<{ summary: string }>("SELECT data_json->>'summary' AS summary FROM project_work_events WHERE id = ANY ($1)", [all[user]]);
      return ["artifactResearch", "artifactResearchHidden"].map(name => found.rows.some(row => row.summary === `artifact ${name}`));
    };
    expect(await saying(member)).toEqual([true, false]);
  }, 60_000);

  it("follow access as it is taken away", async (ctx) => {
    if (!db.available) return ctx.skip();
    await story();
    let before = await samePages(member, 30);
    for (const [change, values] of [
      ["UPDATE content_access_grants SET revoked_at=now() WHERE grantee_user_id=$1", [member]],
      ["UPDATE room_user_members SET status='removed' WHERE user_id=$1", [member]],
      ["UPDATE runs SET visibility='private' WHERE id=$1", [ids.run]],
      ["UPDATE artifacts SET visibility='private' WHERE id=$1", [ids.artifact]],
      ["UPDATE space_objects SET visibility='private' WHERE id=$1", [ids.note]],
      ["UPDATE space_objects SET access_level='summary' WHERE id=$1", [ids.thread]],
      ["UPDATE tasks SET deleted_at=now() WHERE id=$1", [ids.task]],
      ["UPDATE memory_entries SET deleted_at=now() WHERE id=$1", [ids.memoryMember]],
    ] as const) {
      expect((await db.pool.query(change, [...values])).rowCount).toBeGreaterThan(0);
      const left = await samePages(member, 30);
      expect(left.length, change).toBeLessThan(before.length);
      before = left;
    }
    await db.pool.query("DELETE FROM project_members WHERE user_id=$1", [member]);
    await expect(getProjectUpdates(db.pool, { spaceId: space, userId: member }, project, null)).rejects.toMatchObject({ statusCode: 404 });
  }, 60_000);

  it("fill a page past what its reader may not see, and go on from where a long run of it was left", async (ctx) => {
    if (!db.available) return ctx.skip();
    const first = await event("project.reported", null, { summary: "the oldest" }, "2026-11-01T08:00:00Z");
    // More than one page passes over, all at one moment.
    await db.pool.query(`INSERT INTO project_work_events (id,space_id,project_id,event_kind,subject_type,subject_id,actor_id,occurred_at,data_json,created_at)
      SELECT gen_random_uuid()::varchar,$1,$2,'task.reported','task',$3,$4,'2026-11-02T08:00:00.000001Z','{}'::jsonb,now() FROM generate_series(1,2500)`, [space, project, ids.taskPrivate, actor]);
    const newest = await event("project.reported", null, { summary: "the newest" }, "2026-11-03T08:00:00Z");
    const identity = { spaceId: space, userId: member };
    const start = await getProjectUpdates(db.pool, identity, project, null);
    expect(start.items.map(item => item.id)).toEqual([newest]);
    expect(start.next_cursor).toMatch(/^2026-11-02 08:00:00\.000001\+00\|\d+$/);
    const rest = await getProjectUpdates(db.pool, identity, project, start.next_cursor);
    expect(rest.items.map(item => item.id)).toEqual([first]);
    expect(rest.next_cursor).toBeNull();
    // Nothing of it is lost to the one who may see it.
    let cursor: string | null = null, count = 0;
    do {
      const page = await getProjectUpdates(db.pool, { spaceId: space, userId: owner }, project, cursor);
      count += page.items.length;
      cursor = page.next_cursor;
    } while (cursor);
    expect(count).toBe(2502);
  }, 60_000);

  it("ask who may read an event in the snapshot that found it", async (ctx) => {
    if (!db.available) return ctx.skip();
    await event("task.reported", ids.taskGranted!, { summary: "while it was shared" });
    // Access goes away between the two questions: the page is still wholly from before, and the next is wholly from after.
    let statements = 0;
    const pool = new Proxy(db.pool, { get: (target, name) => name === "connect" ? async () => {
      const client = await target.connect(), query = client.query.bind(client) as unknown as Queryable["query"];
      return new Proxy(client, { get: (inner, key) => key === "query" ? async (sql: string, values?: unknown[]) => {
        const result = await query(sql, values as never);
        if (sql.includes("cursor_at") && !statements++) await db.pool.query("UPDATE content_access_grants SET revoked_at=now() WHERE resource_id=$1", [ids.taskGranted]);
        return result;
      } : typeof Reflect.get(inner, key) === "function" ? (Reflect.get(inner, key) as (...args: unknown[]) => unknown).bind(inner) : Reflect.get(inner, key) });
    } : typeof Reflect.get(target, name) === "function" ? (Reflect.get(target, name) as (...args: unknown[]) => unknown).bind(target) : Reflect.get(target, name) });
    const identity = { spaceId: space, userId: member };
    expect((await getProjectUpdates(pool, identity, project, null)).items.map(item => item.summary)).toEqual(["while it was shared"]);
    expect(statements).toBeGreaterThan(0);
    expect((await getProjectUpdates(db.pool, identity, project, null)).items).toEqual([]);
  });

  it("ask in short statements, whatever a page refers to", async (ctx) => {
    if (!db.available) return ctx.skip();
    const statements: string[] = [];
    const reading = { query: (sql: string, values?: unknown[]) => { statements.push(sql); return db.pool.query(sql, values as never); } } as unknown as Queryable;
    const longest = async () => { statements.length = 0; await getProjectUpdates(reading, { spaceId: space, userId: owner }, project, null); return Math.max(...statements.map(sql => sql.length)); };
    await event("project.reported", null, { summary: "alone" });
    expect(await longest()).toBeLessThan(5_000);
    await event("project.reported", null, { reference_refs: [{ type: "note", id: ids.note }] });
    expect(await longest()).toBeLessThan(5_000);
    expect(statements.some(sql => sql.includes("FROM space_objects ref_object"))).toBe(true);
  });
});
