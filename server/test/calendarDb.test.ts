import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { calendarEventSchema, calendarListSchema, type CalendarEvent } from "@rainver/protocol";
import { CliAgentToolTransport } from "../src/modules/runs/cliToolTransport.js";
import { persistRunContextTaint } from "../src/modules/runs/contextTaint.js";
import { PgRunToolIdentityRepository } from "../src/modules/runs/runToolIdentityRepository.js";
import { OperationToolResponse } from "../src/modules/systemActions/operations/agentResult.js";
import { runActor } from "../src/modules/systemActions/operations/actor.js";
import { operationRuntime } from "../src/modules/systemActions/operations/runtime.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { seedCalendarRun } from "./support/calendarRun.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { calendarModule } from "../src/modules/calendar/index.js";
import { CalendarService } from "../src/modules/calendar/service.js";
import { seedProjectMainlineRoom, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { runTool } from "./support/runTool.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.url);
const collection = "/api/v1/calendar/events";
let app: ReturnType<typeof buildModuleServer>;
let personal: string, household: string, owner: string, host: string, member: string, guest: string;
let householdProject: string;

const allDay = { kind: "all_day", start_date: "2026-03-29", end_date: "2026-03-30" } as const;
const timed = {
  kind: "timed", starts_at: "2026-03-28T23:30:00Z", ends_at: "2026-03-29T02:00:00+01:00",
  time_zone: "Europe/London",
} as const;

function actAs(spaceId: string, userId: string) {
  __setAuthIdentityForTests({ spaceId, userId });
}

function write(method: "POST" | "PATCH" | "DELETE", id: string | null, payload?: object, key = randomUUID()) {
  return app.inject({
    method, url: id ? `${collection}/${id}` : collection, payload, headers: { "idempotency-key": key },
  });
}

async function create(title: string, schedule: CalendarEvent["schedule"] = allDay) {
  const response = await write("POST", null, { title, schedule, description: "Calendar event" });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().data.event_id as string;
}

async function readRange(start: string, end: string, zone = "Europe/London", page = "") {
  const response = await app.inject(`${collection}?start_date=${start}&end_date=${end}&time_zone=${zone}${page}`);
  expect(response.statusCode, response.body).toBe(200);
  return calendarListSchema.parse(response.json());
}

beforeEach(async () => {
  if (!db.available) return;
  personal = randomUUID();
  household = randomUUID();
  owner = randomUUID();
  host = randomUUID();
  member = randomUUID();
  guest = randomUUID();
  householdProject = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space: personal, owner, project: randomUUID() });
  await seedSpaceOwnerProject(db.pool, { space: household, owner: host, project: householdProject, spaceType: "household" });
  await seedSpaceMember(db.pool, { space: household, user: member });
  await seedSpaceMember(db.pool, { space: household, user: guest, role: "guest" });
  app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [calendarModule, systemActionsModule]);
  actAs(personal, owner);
});

afterEach(async () => {
  __setAuthIdentityForTests(null);
  await app?.close();
});

it("continues past 200 tied starts when the first event is deleted between reads", async () => {
  const ids = Array.from({ length: 201 }, () => randomUUID()).sort();
  await db.pool.query(
    `INSERT INTO calendar_events (id, space_id, title, start_date, end_date)
     SELECT id, $1, 'Synthetic event', $2::date, $3::date FROM unnest($4::varchar[]) AS fixture(id)`,
    [personal, allDay.start_date, allDay.end_date, ids],
  );
  const read = (page: string) => readRange(allDay.start_date, allDay.end_date, "Europe/London", page);
  const first = await read("&limit=200&cursor=");
  expect(first.items.map(event => event.id)).toEqual(ids.slice(0, 200));
  expect(first.next_cursor).toEqual(expect.any(String));
  expect((await write("DELETE", ids[0]!)).statusCode).toBe(200);
  const second = await read(`&limit=200&cursor=${encodeURIComponent(first.next_cursor!)}`);
  expect(second.items.map(event => event.id)).toEqual(ids.slice(200));
  expect(second.next_cursor).toBeNull();
});

it("reads date overlap across midnight and a spring DST transition with exclusive boundaries", async () => {
  const overnight = await create("Overnight", timed);
  const day = await create("All day");
  await create("At exclusive boundary", {
    ...timed, starts_at: "2026-03-29T23:00:00Z", ends_at: "2026-03-30T00:00:00Z",
  });
  await create("Ends at the start boundary", {
    ...timed, starts_at: "2026-03-28T22:00:00Z", ends_at: "2026-03-29T00:00:00Z",
  });
  const first = await readRange("2026-03-29", "2026-03-30", "Europe/London", "&limit=1");
  expect(first.items.map(event => event.id)).toEqual([overnight]);
  expect(first).not.toHaveProperty("next_cursor");
  expect(first.next_offset).toBe(1);
  const second = await readRange("2026-03-29", "2026-03-30", "Europe/London", "&limit=1&offset=1");
  expect(second.items.map(event => event.id)).toEqual([day]);
  expect(second.items[0]?.schedule).toEqual(allDay);
  expect(second.next_offset).toBeNull();
  expect((await readRange("2026-03-28", "2026-03-29")).items.map(event => event.id)).toContain(overnight);
  expect((await readRange("2026-03-29", "2026-03-30", "UTC")).items).toHaveLength(3);
  const fetched = calendarEventSchema.parse((await app.inject(`${collection}/${overnight}`)).json());
  expect(fetched.schedule).toEqual({
    ...timed, starts_at: "2026-03-28T23:30:00.000Z", ends_at: "2026-03-29T01:00:00.000Z",
  });
});

it("lists only overlapping all-day dates on Apia's skipped day", async () => {
  const zone = "Pacific/Apia";
  const skipped = await create("Skipped date", {
    kind: "all_day", start_date: "2011-12-30", end_date: "2011-12-31",
  });
  const crossing = await create("Crossing the date change", {
    kind: "timed", starts_at: "2011-12-30T09:30:00Z", ends_at: "2011-12-30T10:30:00Z", time_zone: zone,
  });
  expect((await readRange("2011-12-29", "2011-12-30", zone)).items.map(event => event.id)).toEqual([crossing]);
  expect((await readRange("2011-12-30", "2011-12-31", zone, "&cursor=")).items.map(event => event.id)).toEqual([skipped]);
  expect((await readRange("2011-12-31", "2012-01-01", zone)).items.map(event => event.id)).toEqual([crossing]);
});

it("uses the first Azores midnight as both the inclusive start and exclusive end", async () => {
  const zone = "Atlantic/Azores";
  const createTimed = (title: string, starts_at: string, ends_at: string) =>
    create(title, { kind: "timed", starts_at, ends_at, time_zone: zone });
  // October 25 starts at 00:00Z. At 01:00Z the clock goes back to 00:00 local.
  const preceding = await createTimed("Ends at first midnight", "2026-10-24T23:30:00Z", "2026-10-25T00:00:00Z");
  const spanning = await createTimed("Spans first midnight", "2026-10-24T23:45:00Z", "2026-10-25T00:15:00Z");
  const first = await createTimed("First midnight hour", "2026-10-25T00:00:00Z", "2026-10-25T00:30:00Z");
  const second = await createTimed("Second midnight hour", "2026-10-25T01:00:00Z", "2026-10-25T01:30:00Z");
  const following = await createTimed("Next local day", "2026-10-26T01:00:00Z", "2026-10-26T01:30:00Z");

  expect((await readRange("2026-10-24", "2026-10-25", zone)).items.map(event => event.id))
    .toEqual([preceding, spanning]);
  expect((await readRange("2026-10-25", "2026-10-26", zone)).items.map(event => event.id))
    .toEqual([spanning, first, second]);
  expect((await readRange("2026-10-26", "2026-10-27", zone)).items.map(event => event.id))
    .toEqual([following]);
});

it("keeps keyed writes scoped and checks current household standing even on receipt replay", async () => {
  const personalEvent = await create("Private calendar event");
  actAs(household, member);
  const key = randomUUID();
  const payload = { title: "Household event", schedule: timed, description: "Shared" };
  const created = await write("POST", null, payload, key);
  expect(created.statusCode, created.body).toBe(201);
  const id = created.json().data.event_id as string;
  expect((await write("POST", null, payload, key)).json().data).toEqual(created.json().data);
  expect((await app.inject(`${collection}/${personalEvent}`)).statusCode).toBe(404);
  expect((await write("PATCH", personalEvent, { title: "Wrong Space" })).statusCode).toBe(404);
  expect((await write("DELETE", personalEvent)).statusCode).toBe(404);
  expect((await readRange("2026-03-29", "2026-03-30")).items.map(event => event.id)).toEqual([id]);

  actAs(household, guest);
  expect((await app.inject(`${collection}/${id}`)).statusCode).toBe(200);
  expect((await write("POST", null, payload)).statusCode).toBe(404);
  expect((await write("PATCH", id, { title: "Guest edit" })).statusCode).toBe(404);

  await db.pool.query("UPDATE space_memberships SET role = 'guest' WHERE space_id = $1 AND user_id = $2", [household, member]);
  actAs(household, member);
  expect((await write("POST", null, payload, key)).statusCode).toBe(404);
  await db.pool.query("UPDATE space_memberships SET status = 'inactive' WHERE space_id = $1 AND user_id = $2", [household, member]);
  expect((await app.inject(`${collection}/${id}`)).statusCode).toBe(404);

  actAs(household, host);
  const updated = await write("PATCH", id, { description: null, schedule: allDay });
  expect(updated.statusCode, updated.body).toBe(200);
  const event = await new CalendarService(db.pool).get({ spaceId: household, userId: host }, id);
  expect(event).toMatchObject({ title: payload.title, description: null, schedule: allDay, created_by_user_id: member });
  const deleteKey = randomUUID();
  const removed = await write("DELETE", id, undefined, deleteKey);
  expect(removed.statusCode, removed.body).toBe(200);
  expect((await write("DELETE", id, undefined, deleteKey)).json().data).toEqual(removed.json().data);
  expect((await app.inject(`${collection}/${id}`)).statusCode).toBe(404);
});

it("replays create and update receipts after deletion while the member retains write access", async () => {
  actAs(household, member);
  const createKey = randomUUID();
  const createPayload = { title: "Household event", schedule: allDay };
  const created = await write("POST", null, createPayload, createKey);
  expect(created.statusCode, created.body).toBe(201);
  const id = created.json().data.event_id as string;
  const updateKey = randomUUID();
  const updatePayload = { title: "Updated household event" };
  const updated = await write("PATCH", id, updatePayload, updateKey);
  expect(updated.statusCode, updated.body).toBe(200);

  actAs(household, host);
  const removed = await write("DELETE", id);
  expect(removed.statusCode, removed.body).toBe(200);

  actAs(household, member);
  for (const [method, target, payload, key, original] of [
    ["POST", null, createPayload, createKey, created],
    ["PATCH", id, updatePayload, updateKey, updated],
  ] as const) {
    const replay = await write(method, target, payload, key);
    expect(replay.statusCode, replay.body).toBe(original.statusCode);
    expect(replay.json()).toEqual(original.json());

    const reused = await write(method, target, { ...payload, title: "Different event title" }, key);
    expect(reused.statusCode, reused.body).toBe(422);
    expect(reused.json().error.code).toBe("idempotency_key_reused");
  }
  expect((await write("PATCH", id, updatePayload)).statusCode).toBe(404);
  expect((await readRange("2026-03-29", "2026-03-30")).items).toEqual([]);

  await db.pool.query("UPDATE space_memberships SET role = 'guest' WHERE space_id = $1 AND user_id = $2", [household, member]);
  expect((await write("POST", null, createPayload, createKey)).statusCode).toBe(404);
  expect((await write("PATCH", id, updatePayload, updateKey)).statusCode).toBe(404);
});

it("rejects unauthenticated requests, missing write keys and invalid date ranges", async () => {
  const missingKey = await app.inject({ method: "POST", url: collection, payload: { title: "Event", schedule: allDay } });
  expect(missingKey.statusCode).toBe(422);
  const invalidRange = await app.inject(`${collection}?start_date=2026-02-30&end_date=2026-03-03&time_zone=UTC`);
  expect(invalidRange.statusCode).toBe(422);
  __setAuthIdentityForTests(null);
  expect((await app.inject(collection)).statusCode).toBe(401);
  expect((await write("POST", null, { title: "Event", schedule: allDay })).statusCode).toBe(401);
});

it.each(["personal", "household"] as const)("creates a %s event through the Run action and reads it beside a page event", async (scope) => {
  const space = scope === "personal" ? personal : household;
  const userId = scope === "personal" ? owner : member;
  const run = await seedCalendarRun(db.pool, {
    space, instructingUser: userId, agentOwner: scope === "personal" ? owner : host,
  });
  const transport = new CliAgentToolTransport(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
  const action = "calendar.event.create";
  expect((await transport.list(run)).filter(tool => tool.name.startsWith("calendar.")).map(tool => tool.name))
    .toEqual([action]);

  actAs(space, userId);
  const pageId = await create("Page-created event");
  const key = randomUUID();
  async function call(arguments_: object, id = key) {
    return await transport.call(run, { name: action, id, arguments: arguments_ }) as OperationToolResponse;
  }
  const input = { title: "Agent-created event", schedule: allDay, calendar_scope: scope };
  const created = await call(input);
  expect(created).toMatchObject({
    httpStatus: 201, body: { replayed: false, data: { event_id: expect.any(String), space_id: space } },
  });
  const { event_id } = created.body.data as { event_id: string };
  expect(await call(input)).toMatchObject({
    httpStatus: 201, body: { replayed: true, data: created.body.data },
  });
  expect(await call({ ...input, title: "Conflicting retry" })).toMatchObject({
    httpStatus: 422, body: { error: { code: "idempotency_key_reused" } },
  });
  const otherScope = scope === "personal" ? "household" : "personal";
  expect((await call({ ...input, calendar_scope: otherScope }, randomUUID())).httpStatus).toBe(404);
  expect((await call({ ...input, space_id: scope === "personal" ? household : personal }, randomUUID())).httpStatus).toBe(422);
  expect((await call({ ...input, user_id: host }, randomUUID())).httpStatus).toBe(422);
  expect((await call({ title: input.title, schedule: allDay }, randomUUID())).httpStatus).toBe(404);
  if (scope === "household") actAs(household, guest);
  const { items } = await readRange("2026-03-29", "2026-03-30");
  expect(items).toHaveLength(2);
  expect(items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: pageId, created_by_user_id: userId }),
    expect.objectContaining({ id: event_id, created_by_user_id: userId }),
  ]));
  actAs(scope === "personal" ? household : personal, scope === "personal" ? member : owner);
  expect((await app.inject(`${collection}/${event_id}`)).statusCode).toBe(404);

  if (scope === "household") {
    await db.pool.query("UPDATE space_memberships SET role='guest' WHERE space_id=$1 AND user_id=$2", [space, userId]);
    expect((await call(input, randomUUID())).httpStatus).toBe(404);
    expect((await call(input)).httpStatus).toBe(404);
  }
  await db.pool.query("UPDATE space_memberships SET status='inactive' WHERE space_id=$1 AND user_id=$2", [space, userId]);
  expect((await call(input)).httpStatus).toBe(404);
});

it("refuses calendar writes from background, closed-session, ungranted and guest Runs", async () => {
  const run = await seedCalendarRun(db.pool, { space: household, instructingUser: member });
  const guestRun = await seedCalendarRun(db.pool, { space: household, instructingUser: guest, agentOwner: host });
  const transport = new CliAgentToolTransport(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
  const call = (record: typeof run, name = "calendar.event.create") => transport.call(record, {
    name, id: randomUUID(), arguments: { title: "Must not create", schedule: allDay, calendar_scope: "household" },
  });
  expect(await call(guestRun)).toMatchObject({ httpStatus: 404 });
  for (const name of ["calendar.event.update", "calendar.event.delete", "calendar.event.list"]) {
    expect(await call(run, name)).toMatchObject({ httpStatus: 403 });
  }
  const automated = (await db.pool.query<typeof run>(
    "UPDATE runs SET trigger_origin='automation' WHERE id=$1 RETURNING *", [run.id],
  )).rows[0]!;
  expect(await call(automated)).toMatchObject({ httpStatus: 404 });
  await db.pool.query("UPDATE runs SET trigger_origin='manual' WHERE id=$1", [run.id]);
  await db.pool.query("UPDATE sessions SET status='archived' WHERE id=$1", [run.session_id]);
  expect(await call(run)).toMatchObject({ httpStatus: 404 });
  await db.pool.query("UPDATE sessions SET status='active' WHERE id=$1", [run.session_id]);
  await db.pool.query("UPDATE runs SET model_override_json='{}'::jsonb WHERE id=$1", [run.id]);
  expect(await call(run)).toMatchObject({ httpStatus: 404 });
  await db.pool.query("UPDATE runs SET permission_snapshot_json='{}'::jsonb WHERE id=$1", [run.id]);
  expect(await call(run)).toMatchObject({ httpStatus: 403, body: { error: { code: "operation_not_granted" } } });
  actAs(household, member);
  expect((await readRange("2026-03-29", "2026-03-30")).items).toEqual([]);
});

const agentCreate = "calendar.event.create";
const householdInput = { title: "Agent event", schedule: allDay, calendar_scope: "household" };

it("refuses a delegated or continued Run and a current message from another person", async () => {
  const parent = await seedCalendarRun(db.pool, { space: household, instructingUser: member });
  const child = await seedCalendarRun(db.pool, { space: household, instructingUser: member });
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  const token = await new PgRunToolIdentityRepository(db.pool).issue(child, 60_000, "fixture");
  const key = randomUUID();
  const call = (id = key) => runTool(config, child.id, token, agentCreate, householdInput, id);
  expect((await call()).statusCode).toBe(201);

  await db.pool.query("UPDATE messages SET user_id=$2 WHERE session_id=$1 AND role='user'", [child.session_id, host]);
  expect((await call()).statusCode).toBe(404);
  await db.pool.query("UPDATE messages SET user_id=$2 WHERE session_id=$1 AND role='user'", [child.session_id, member]);

  await db.pool.query("UPDATE runs SET trigger_origin='continuation', cause_run_id=$2 WHERE id=$1", [child.id, parent.id]);
  expect((await call()).statusCode).toBe(404);
  expect((await call(randomUUID())).statusCode).toBe(404);

  const group = randomUUID();
  await db.pool.query(
    `INSERT INTO agent_run_groups (id,space_id,root_run_id,manager_user_id,title,goal,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'Fixture group','Calendar checks','active',now(),now())`,
    [group, household, parent.id, member],
  );
  const delegation = randomUUID();
  await db.pool.query(
    `INSERT INTO run_delegations (id,space_id,group_id,parent_run_id,child_run_id,requesting_agent_id,target_agent_id,
       status,instruction,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'running','Create an event',now(),now())`,
    [delegation, household, group, parent.id, child.id, parent.agent_id, child.agent_id],
  );
  await db.pool.query(
    "UPDATE runs SET trigger_origin='delegation', cause_run_id=NULL, parent_run_id=$2, delegation_id=$3 WHERE id=$1",
    [child.id, parent.id, delegation],
  );
  expect((await call()).statusCode).toBe(404);
  expect((await call(randomUUID())).statusCode).toBe(404);

  actAs(household, member);
  expect((await readRange(allDay.start_date, allDay.end_date)).items).toHaveLength(1);
});

it("refuses calendar creation in a Team Space even with a direct Run grant", async () => {
  const space = randomUUID();
  const user = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner: user, project: randomUUID(), spaceType: "team" });
  const run = await seedCalendarRun(db.pool, { space, instructingUser: user });
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  const token = await new PgRunToolIdentityRepository(db.pool).issue(run, 60_000, "fixture");
  const refused = await runTool(config, run.id, token, agentCreate, householdInput);
  expect(refused.statusCode, refused.body).toBe(404);
  expect((await db.pool.query("SELECT id FROM calendar_events WHERE space_id=$1", [space])).rows).toEqual([]);
});

it("issues separate receipts for two Runs using the same Agent, person and key", async () => {
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  const identities = new PgRunToolIdentityRepository(db.pool);
  const first = await seedCalendarRun(db.pool, { space: household, instructingUser: member });
  const second = await seedCalendarRun(db.pool, { space: household, instructingUser: member, existingRun: first });
  const firstToken = await identities.issue(first, 60_000, "fixture");
  const secondToken = await identities.issue(second, 60_000, "fixture");
  const key = randomUUID();

  const created = await runTool(config, first.id, firstToken, agentCreate, householdInput, key);
  expect(created.statusCode, created.body).toBe(201);
  const receipt = created.json();
  const audit = await db.pool.query(
    "SELECT action, decision, actor_type, actor_id, resource_id, run_id, space_id FROM policy_decision_records WHERE id=$1",
    [receipt.policy_decision_record_id],
  );
  expect(audit.rows).toEqual([{
    action: "calendar.event.write", decision: "allow", actor_type: "agent",
    actor_id: first.agent_id, resource_id: household, run_id: first.id, space_id: household,
  }]);
  const events = (await db.pool.query("SELECT event_type, metadata_json, summary FROM run_events WHERE run_id=$1", [first.id])).rows;
  expect(events.map(row => row.event_type)).toEqual(expect.arrayContaining(["action_invoked", "action_completed"]));
  expect(JSON.stringify(events)).not.toContain(householdInput.title);

  expect((await runTool(config, first.id, firstToken, agentCreate, householdInput, key)).json())
    .toMatchObject({ replayed: true, data: receipt.data });
  expect((await runTool(config, second.id, firstToken, agentCreate, householdInput, key)).statusCode).toBe(401);
  await db.pool.query("UPDATE sessions SET status='archived' WHERE id=$1", [first.session_id]);
  expect((await runTool(config, first.id, firstToken, agentCreate, householdInput, key)).statusCode).toBe(404);

  const independent = await runTool(config, second.id, secondToken, agentCreate, householdInput, key);
  expect(independent.statusCode, independent.body).toBe(201);
  expect(independent.json().replayed).toBe(false);
  expect(independent.json().data.event_id).not.toBe(receipt.data.event_id);
  await db.pool.query("UPDATE runs SET status='succeeded' WHERE id=$1", [second.id]);
  expect((await runTool(config, second.id, secondToken, agentCreate, householdInput, key)).statusCode).toBe(403);
  actAs(household, member);
  expect((await readRange(allDay.start_date, allDay.end_date)).items).toHaveLength(2);
});

it("shares the person receipt between the calendar gateway and generic action route", async () => {
  const key = randomUUID();
  const payload = { title: "Created through either route", schedule: allDay };
  const created = await write("POST", null, payload, key);
  expect(created.statusCode, created.body).toBe(201);
  const replay = await app.inject({
    method: "POST", url: `/api/v1/actions/${agentCreate}`, payload, headers: { "idempotency-key": key },
  });
  expect(replay.statusCode, replay.body).toBe(201);
  expect(replay.json()).toEqual(created.json());
  expect((await readRange(allDay.start_date, allDay.end_date)).items).toHaveLength(1);
});

it("rechecks Room status, membership and Agent roster for writes and replays", async () => {
  const room = (await db.pool.query<{id: string}>(
    "SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2", [household, householdProject],
  )).rows[0]!.id;
  const run = await seedCalendarRun(db.pool, {
    space: household, instructingUser: host, agentOwner: member, room: { id: room, project: householdProject },
  });
  const retainedProject = randomUUID();
  await db.pool.query(
    `INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at)
     VALUES ($1,$2,$3,'Agent home','active',now(),now())`, [retainedProject, household, member],
  );
  await seedProjectMainlineRoom(db.pool, { space: household, project: retainedProject, owner: member });
  await db.pool.query(
    `INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), household, householdProject, member],
  );
  await db.pool.query(
    `INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), household, room, member],
  );
  const grant = randomUUID();
  await db.pool.query("UPDATE agents SET visibility='private', access_project_id=$2 WHERE id=$1", [run.agent_id, retainedProject]);
  await db.pool.query(
    `INSERT INTO room_agent_access_grants (id,space_id,room_id,agent_id,grantee_user_id,granted_by_user_id,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,now())`, [grant, household, room, run.agent_id, host, member],
  );
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  const token = await new PgRunToolIdentityRepository(db.pool).issue(run, 60_000, "fixture");
  const key = randomUUID();
  const call = (id = key) => runTool(config, run.id, token, agentCreate, householdInput, id);
  const created = await call();
  expect(created.statusCode, created.body).toBe(201);
  expect((await call()).json()).toMatchObject({ replayed: true, data: created.json().data });

  for (const [table, predicate, values, withdrawn] of [
    ["rooms", "id=$2", [room], "archived"],
    ["room_user_members", "room_id=$2 AND user_id=$3", [room, host], "removed"],
    ["room_user_members", "room_id=$2 AND user_id=$3", [room, member], "removed"],
    ["room_agent_members", "room_id=$2 AND agent_id=$3", [room, run.agent_id], "removed"],
  ] as const) {
    await db.pool.query(`UPDATE ${table} SET status=$1 WHERE ${predicate}`, [withdrawn, ...values]);
    expect((await call()).statusCode).toBe(404);
    expect((await call(randomUUID())).statusCode).toBe(404);
    await db.pool.query(`UPDATE ${table} SET status=$1 WHERE ${predicate}`, ["active", ...values]);
  }
  await db.pool.query("UPDATE room_agent_access_grants SET revoked_at=now() WHERE id=$1", [grant]);
  expect((await call()).statusCode).toBe(404);
  expect((await call(randomUUID())).statusCode).toBe(404);
  actAs(household, host);
  expect((await readRange(allDay.start_date, allDay.end_date)).items).toHaveLength(1);
});

it("waits for a concurrent session archive and checks the committed state before replay", async () => {
  const run = await seedCalendarRun(db.pool, { space: household, instructingUser: member });
  const runtime = await operationRuntime(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
  const actor = await runActor(db.pool, run);
  const key = randomUUID();
  const execute = () => runtime.execute(agentCreate, householdInput, actor, randomUUID(), key);
  expect((await execute()).http_status).toBe(201);

  const writer = await db.pool.connect();
  let replay: ReturnType<typeof execute> | undefined;
  try {
    await writer.query("BEGIN");
    await writer.query("UPDATE sessions SET status='archived' WHERE id=$1", [run.session_id]);
    const { pid } = (await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!;
    replay = execute();
    await expect.poll(async () => {
      const result = await db.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",
        [pid],
      );
      return result.rowCount;
    }).toBe(1);
    await writer.query("COMMIT");
    const refused = await replay;
    expect(refused.http_status).toBe(404);
    expect(refused.body).not.toHaveProperty("data");
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
    await replay;
  }
});

it("rechecks direct conversation binding and Agent content access", async () => {
  const run = await seedCalendarRun(db.pool, { space: household, instructingUser: member, agentOwner: host });
  const replacement = await seedCalendarRun(db.pool, { space: household, instructingUser: member });
  const transport = new CliAgentToolTransport(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
  const key = randomUUID();
  const call = (id = key) => transport.call(run, { id, name: agentCreate, arguments: householdInput });
  expect(await call()).toMatchObject({ httpStatus: 201 });

  await db.pool.query("UPDATE sessions SET agent_id=$2 WHERE id=$1", [run.session_id, replacement.agent_id]);
  expect(await call()).toMatchObject({ httpStatus: 404 });
  expect(await call(randomUUID())).toMatchObject({ httpStatus: 404 });
  await db.pool.query("UPDATE sessions SET agent_id=$2 WHERE id=$1", [run.session_id, run.agent_id]);

  await db.pool.query("UPDATE agents SET visibility='private' WHERE id=$1", [run.agent_id]);
  expect(await call()).toMatchObject({ httpStatus: 404 });
  expect(await call(randomUUID())).toMatchObject({ httpStatus: 404 });
});

it("creates a Household event after the person's own sensitive reads enter the Run", async () => {
  const run = await seedCalendarRun(db.pool, { space: household, instructingUser: member });
  const runtime = await operationRuntime(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
  await persistRunContextTaint(db.pool, { runId: run.id, spaceId: household, instructingUserId: member, runVisibility: "private",
    items: [{ ownerUserId: member, visibility: "private", pluginReadOwner: true }],
    pluginReads: [{ plugin_id: "core:browser_page", data_class: "sensitive", owner_user_id: member }] });
  const created = await runtime.execute(agentCreate, householdInput, await runActor(db.pool, run), randomUUID(), randomUUID());
  expect(created.http_status, JSON.stringify(created.body)).toBe(201);
});

it.each(["another owner's context", "personal Memory grant"] as const)(
  "refuses Household writes and receipt replays after %s enters the Run",
  async source => {
    const run = await seedCalendarRun(db.pool, { space: household, instructingUser: member });
    const runtime = await operationRuntime(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
    const actor = await runActor(db.pool, run);
    const key = randomUUID();
    const execute = (id = key) => runtime.execute(agentCreate, householdInput, actor, randomUUID(), id);
    const created = await execute();
    expect(created.http_status, JSON.stringify(created.body)).toBe(201);
    await persistRunContextTaint(db.pool, {
      runId: run.id, spaceId: household, instructingUserId: member, runVisibility: "private",
      items: source !== "personal Memory grant" ? [{ ownerUserId: host, visibility: "private" }] : [],
      personalMemoryGrantIds: source === "personal Memory grant" ? [randomUUID()] : [],
      pluginReads: [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: member }],
    });

    for (const id of [key, randomUUID()]) {
      const refused = await execute(id);
      expect(refused.http_status, JSON.stringify(refused.body)).toBe(404);
      expect(refused.body).not.toHaveProperty("data");
    }
    actAs(household, member);
    expect((await readRange(allDay.start_date, allDay.end_date)).items).toHaveLength(1);
  },
);
