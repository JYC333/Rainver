import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { ProjectMovingTasksResponseSchema, ProjectTasksAheadResponseSchema, type ProjectBoardCard } from "@rainver/protocol";
import { getProjectBoard, getProjectMovingCards, getProjectTasksAhead } from "../src/modules/projectWork/boardReadModel.js";
import { ProjectAttentionService } from "../src/modules/projects/attentionService.js";
import { registerTasksProjectIntegration } from "../src/modules/tasks/projectIntegration.js";
import { seedAgentWithVersion, seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * The front page once read the whole Board and picked from it. What it reads
 * now must say the same of every Task it shows: here the Board is read beside
 * it, and the page's own picking is done on both.
 */
const db = useTestDatabase(import.meta.filename);
let space: string, project: string, owner: string, member: string, agent: string, version: string;
const TODAY = "2026-12-24", LAST = "2026-12-30";

const insert = async (table: string, row: Record<string, unknown>) => {
  const columns = Object.keys(row);
  await db.pool.query(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(",")})`, Object.values(row));
};
let written = 0;
async function task(title: string, row: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID(), at = new Date(Date.UTC(2026, 11, 1, 0, 0, written++)).toISOString();
  await insert("tasks", { id, space_id: space, project_id: project, title, status: "in_progress", owner_user_id: owner, created_by_user_id: owner, visibility: "space_shared", created_at: at, updated_at: at, ...row });
  return id;
}
async function run(of: string, row: Record<string, unknown> = {}): Promise<void> {
  const id = randomUUID();
  await seedRun(db.pool, { id, space, owner, agent, version, existingAgent: true });
  const set = { project_id: project, status: "running", ...row };
  await db.pool.query(`UPDATE runs SET ${Object.keys(set).map((name, index) => `${name}=$${index + 2}`).join(",")} WHERE id=$1`, [id, ...Object.values(set)]);
  await insert("task_runs", { id: randomUUID(), space_id: space, task_id: of, run_id: id, role: "primary", created_at: new Date().toISOString() });
}
const date = (day: string) => ({ due_at: `${day}T00:00:00Z`, due_date_only: true });

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  [space, project, owner, member, agent, version] = Array.from({ length: 6 }, () => randomUUID()) as [string, string, string, string, string, string];
  written = 0;
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "household" });
  await seedSpaceMember(db.pool, { space, user: member });
  await insert("project_members", { id: randomUUID(), space_id: space, project_id: project, user_id: member, role: "member", status: "active", created_at: new Date(), updated_at: new Date() });
  await seedAgentWithVersion(db.pool, { agent, version, space, owner });
  registerTasksProjectIntegration();
});

/** The moments the days ahead begin and end at in a zone this far from UTC. */
const daysIn = (offset: string) => ({ first_day: TODAY, last_day: LAST, starts_at: new Date(`${TODAY}T00:00:00${offset}`).toISOString(), ends_at: new Date(`2026-12-31T00:00:00${offset}`).toISOString() });
const dayIn = (offset: string) => (card: { due_at: string | null; due_date_only?: boolean }) => {
  if (!card.due_at) return null;
  if (card.due_date_only) return card.due_at.slice(0, 10);
  const [, sign, hours, minutes] = offset.match(/([+-])(\d\d):(\d\d)/)!;
  return new Date(Date.parse(card.due_at) + (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) * 60_000).toISOString().slice(0, 10);
};
type Card = Pick<ProjectBoardCard, "id" | "title" | "status" | "due_at" | "due_date_only" | "updated_at" | "responsible" | "active_run_count">;
/** What the page picks out of the cards it has (ProjectPulse). */
function picked(cards: Card[], user: string, listed: ReadonlySet<string>, offset: string) {
  const day = dayIn(offset), ahead = (card: Card) => { const due = day(card); return due !== null && due >= TODAY && due <= LAST; };
  const mine = (card: Card) => card.responsible.kind === "user" && card.responsible.id === user, open = (card: Card) => !["done", "cancelled"].includes(card.status);
  return {
    today: cards.filter(card => mine(card) && open(card) && day(card) === TODAY),
    ahead: cards.filter(card => open(card) && ahead(card)),
    own: cards.filter(card => card.status === "in_progress" && mine(card) && card.active_run_count === 0 && !ahead(card) && !listed.has(card.id))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 2),
  };
}
const glance = ({ id, title, status, due_at, due_date_only, updated_at, responsible, active_run_count }: Card): Card => ({ id, title, status, due_at, due_date_only, updated_at, responsible, active_run_count });

describe("what a Project's front page reads of its Tasks", () => {
  it("says what the Board says, for each reader and time zone", async (ctx) => {
    if (!db.available) return ctx.skip();
    const statuses = ["inbox", "ready", "in_progress", "waiting_for_review", "blocked", "done", "cancelled"];
    const dues: Record<string, unknown>[] = [{}, date("2026-12-23"), date(TODAY), date(LAST), date("2026-12-31"),
      // Either side of midnight, at the first day and the last, in the zones below.
      ...["2026-12-23T09:59:59Z", "2026-12-23T10:00:00Z", "2026-12-24T04:59:59.999Z", "2026-12-24T05:00:00Z", "2026-12-24T23:30:00Z", "2026-12-30T09:59:00Z", "2026-12-30T10:00:00Z", "2026-12-31T04:59:59Z", "2026-12-31T05:00:00Z"].map(due_at => ({ due_at }))];
    const holders: Record<string, unknown>[] = [{ assigned_user_id: owner }, { assigned_user_id: member }, { assigned_agent_id: agent }, { assigned_user_id: member, claimed_by_agent_id: agent }];
    let turn = 0;
    for (const status of statuses) for (const due of dues) {
      const id = await task(`${status} ${JSON.stringify(due)}`, { status, ...due, ...holders[turn % holders.length], ...(turn % 5 === 0 ? { visibility: "private" } : {}) });
      if (turn % 3 === 0) await run(id, turn % 6 === 0 ? { visibility: "private" } : {});
      if (turn % 7 === 0) await run(id, { status: "succeeded" });
      turn++;
    }
    await task("deleted", { ...date(TODAY), deleted_at: new Date() });
    let compared = 0;
    for (const user of [owner, member]) for (const offset of ["+14:00", "+00:00", "-05:00"]) {
      const identity = { spaceId: space, userId: user };
      const board = await getProjectBoard(db.pool, identity, project), ahead = await getProjectTasksAhead(db.pool, identity, project, daysIn(offset));
      const attention = (await new ProjectAttentionService(db.pool).listAttentionItems(identity, project)).slice(0, 20) as { source_type: string; source_id: string; due_at: unknown; due_date_only: boolean; active_run_count: number }[];
      const tasks = attention.filter(item => item.source_type === "task"), listed = new Set(tasks.map(item => item.source_id));
      const now = picked(ahead.cards, user, listed, offset), before = picked(board.cards.map(glance), user, listed, offset);
      expect(now).toEqual(before);
      expect(before.today.length && before.ahead.length && before.own.length).toBeTruthy();
      // An item that needs attention carries its Task's date and Runs itself.
      expect(tasks.map(item => ({ id: item.source_id, due: item.due_at ? new Date(item.due_at as string).toISOString() : null, date: item.due_date_only, runs: item.active_run_count })))
        .toEqual(tasks.map(item => { const card = board.cards.find(candidate => candidate.id === item.source_id)!; return { id: card.id, due: card.due_at, date: card.due_date_only, runs: card.active_run_count }; }));
      expect(tasks.some(item => item.active_run_count > 0)).toBe(true);
      for (const card of (await getProjectMovingCards(db.pool, identity, project)).cards) {
        const same = board.cards.find(candidate => candidate.id === card.id)!;
        expect(card).toMatchObject({ due_at: same.due_at, due_date_only: same.due_date_only, active_run_count: same.active_run_count });
      }
      expect(ProjectTasksAheadResponseSchema.parse(ahead)).toEqual(ahead);
      compared += before.ahead.length;
    }
    expect(compared).toBeGreaterThan(30);
    const moving = await getProjectMovingCards(db.pool, { spaceId: space, userId: owner }, project);
    expect(ProjectMovingTasksResponseSchema.parse(moving)).toEqual(moving);
  });

  it("does not grow with the Board, and still finds two to go on with behind those that need attention", async (ctx) => {
    if (!db.available) return ctx.skip();
    const [first, second] = [await task("go on with this", { assigned_user_id: owner }), await task("and this", { assigned_user_id: owner })];
    // Newer, overdue: in progress and the reader's, but the page lists them above.
    for (let index = 0; index < 20; index++) await task(`late ${index}`, { assigned_user_id: owner, ...date("2026-12-01") });
    await db.pool.query(`INSERT INTO tasks (id,space_id,project_id,title,status,owner_user_id,created_by_user_id,visibility,created_at,updated_at)
      SELECT gen_random_uuid()::varchar,$1,$2,'Another',(ARRAY['ready','done','inbox'])[1+n%3],$3,$3,'space_shared',now(),now() FROM generate_series(1,1000) n`, [space, project, owner]);
    const { cards } = await getProjectTasksAhead(db.pool, { spaceId: space, userId: owner }, project, daysIn("+00:00"));
    expect(cards).toHaveLength(22);
    expect(cards.slice(-2).map(card => card.id)).toEqual([second, first]);
  });

  it("lists the hundred due soonest, the reader's own first in a day, and says there are more", async (ctx) => {
    if (!db.available) return ctx.skip();
    await db.pool.query(`INSERT INTO tasks (id,space_id,project_id,title,status,owner_user_id,created_by_user_id,visibility,assigned_user_id,due_at,due_date_only,created_at,updated_at)
      SELECT gen_random_uuid()::varchar,$1,$2,n::text,'ready',$3,$3,'space_shared',$4,CASE WHEN n%2=0 THEN $5::timestamptz + interval '9 hours' ELSE $5::timestamptz END,n%2=1,now(),now() + n * interval '1 second'
        FROM generate_series(1,100) n`, [space, project, owner, member, `${LAST}T00:00:00Z`]);
    const identity = { spaceId: space, userId: owner }, read = () => getProjectTasksAhead(db.pool, identity, project, daysIn("+00:00"));
    expect(await read()).toMatchObject({ more_ahead: false, cards: { length: 100 } });
    const going = await task("in progress, no date", { assigned_user_id: owner });
    const today = await task("today", { ...date(TODAY), status: "ready", assigned_user_id: member });
    const mine = await task("mine on the last day", { ...date(LAST), status: "ready", assigned_user_id: owner });
    const ahead = await read();
    expect(ahead.more_ahead).toBe(true);
    expect(ahead.cards).toHaveLength(101);
    expect(ahead.cards.map(card => card.id)).toEqual(expect.arrayContaining([going, today, mine]));
    expect(ahead.cards.map(card => card.title)).not.toContain("1");
    expect(ProjectTasksAheadResponseSchema.parse(ahead)).toEqual(ahead);
  });

  it("asks for a range it can read, and for the Project", async (ctx) => {
    if (!db.available) return ctx.skip();
    const identity = { spaceId: space, userId: owner }, days = daysIn("+00:00");
    for (const wrong of [{}, { ...days, first_day: "today" }, { ...days, last_day: "2026-12-01" }, { ...days, ends_at: days.starts_at }, { ...days, ends_at: "2027-12-31T00:00:00Z" }]) {
      await expect(getProjectTasksAhead(db.pool, identity, project, wrong)).rejects.toMatchObject({ statusCode: 422 });
    }
    const range = (last_day: string, ends_at: string) => getProjectTasksAhead(db.pool, identity, project, { ...days, last_day, ends_at });
    await expect(range("2027-01-23", "2027-01-24T01:00:00Z")).resolves.toMatchObject({ more_ahead: false });
    for (const [day, end] of [["2027-01-24", "2027-01-24T00:00:00Z"], ["2027-01-23", "2027-01-24T01:00:01Z"]] as const) await expect(range(day, end)).rejects.toMatchObject({ statusCode: 422, message: expect.stringContaining("at most 31 days") });
    await expect(getProjectTasksAhead(db.pool, { spaceId: space, userId: randomUUID() }, project, days)).rejects.toMatchObject({ statusCode: 404 });
  });
});
