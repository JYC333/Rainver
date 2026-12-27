import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { __setAdmissionLimitsForTests, admissionCounts, MAIN_POOL_ADMISSION, runAsWork, type WorkClass } from "../src/db/admission.js";
import { sampleConnections } from "../src/db/connectionMonitor.js";
import { closeDbPool, getDbPool } from "../src/db/pool.js";
import { isTransientDatabaseError } from "../src/db/postgresErrors.js";
import { authModule } from "../src/modules/auth/index.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { runJobWorkerPool } from "../src/modules/jobs/workerPool.js";
import { wakeJobWorkers } from "../src/modules/jobs/wakeSignal.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { signedInSession } from "./support/adminSession.js";
import { seedRun, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { rollBackAndRelease, waitForLockWaiter } from "./support/lockWait.js";
import { holdMainPool } from "./support/mainPool.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename, { max: 4 });
const SIZE = 20;
const { criticalReserve, jobs: JOBS, callbacks: CALLBACKS, perUnit: PER_UNIT } = MAIN_POOL_ADMISSION;
/** What separate units can hold; the last connection of each limit is for one that already holds a client. */
const ORDINARY_UNITS = SIZE - criticalReserve - 1, JOB_UNITS = JOBS - 1, CALLBACK_UNITS = CALLBACKS - 1;
const mainPool = () => getDbPool(db.connectionUri);
const counts = () => admissionCounts(mainPool())!;
const NOTHING = { held: 0, waiting: 0 };
const EMPTY = { critical: NOTHING, ordinary: NOTHING, job: NOTHING, callback: NOTHING };
/** `count` separate units, each holding one connection. */
const hold = (workClass: WorkClass, count: number) => Promise.all(Array.from({ length: count }, () => runAsWork(workClass, () => mainPool().connect())));

let holder: PoolClient;
beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "jobs"], { cascade: true });
  await db.pool.query("CREATE TABLE IF NOT EXISTS admission_probe(id int PRIMARY KEY, n int NOT NULL)");
  await db.pool.query("INSERT INTO admission_probe VALUES (1,0) ON CONFLICT (id) DO UPDATE SET n=0");
});
afterEach(async () => {
  __setAdmissionLimitsForTests(null);
  if (db.available) await closeDbPool(db.connectionUri);
});

/** Another writer holds the row that `update` needs. */
async function lockRow() { holder = await db.pool.connect(); await holder.query("BEGIN"); await holder.query("SELECT 1 FROM admission_probe WHERE id=1 FOR UPDATE"); }
const update = () => mainPool().query("UPDATE admission_probe SET n=n+1 WHERE id=1");

describe("main pool admission (real Postgres)", () => {
  it("keeps every other class served while one is stuck behind a row lock, then finishes all of its work", async () => {
    await lockRow();
    const callbacks = Array.from({ length: 24 }, () => runAsWork("callback", update));
    const jobs = Array.from({ length: 12 }, () => runAsWork("job", update));
    try {
      await waitForLockWaiter(db.pool, { waiters: CALLBACK_UNITS + JOB_UNITS });
      expect(counts()).toMatchObject({ callback: { held: CALLBACK_UNITS, waiting: 24 - CALLBACK_UNITS }, job: { held: JOB_UNITS, waiting: 12 - JOB_UNITS } });
      for (const workClass of ["critical", "ordinary"] as const) await runAsWork(workClass, () => mainPool().query("SELECT 1"));
      await mainPool().query("SELECT 1");
      const { pools } = await sampleConnections(db.connectionUri);
      expect(pools.find(pool => pool.pool === "main")).toMatchObject({ waiting: 36 - CALLBACK_UNITS - JOB_UNITS, admission: { callback: { waiting: 24 - CALLBACK_UNITS }, ordinary: NOTHING } });
    } finally { await rollBackAndRelease(holder); }
    await Promise.all([...callbacks, ...jobs]);
    expect((await db.pool.query("SELECT n FROM admission_probe")).rows).toEqual([{ n: 36 }]);
    expect(counts()).toEqual(EMPTY);
  });

  it("does not let stuck callbacks keep a Job lane from its Job", async () => {
    const space = randomUUID(), owner = randomUUID();
    await seedSpaceOwnerProject(db.pool, { space, owner, project: randomUUID() });
    const queue = new PgJobQueueRepository(mainPool()), handlers = new JobHandlerRegistry();
    let seen: unknown;
    handlers.register("admission_probe", async () => {
      const client = await mainPool().connect();
      try { seen = counts().job.held; } finally { client.release(); }
      return {};
    });
    await lockRow();
    const callbacks = Array.from({ length: 12 }, () => runAsWork("callback", update));
    await waitForLockWaiter(db.pool, { waiters: CALLBACK_UNITS });
    let stopped = false;
    const lanes = runJobWorkerPool([new JobWorker(queue, handlers, "admission:0", ["admission_probe"])], { stopped: () => stopped, pollIntervalMs: 10, postWakeRecheckMs: 1 });
    try {
      await queue.enqueue({ space_id: space, user_id: owner, job_type: "admission_probe", payload: {} });
      await vi.waitFor(async () => expect((await db.pool.query("SELECT status FROM jobs")).rows).toEqual([{ status: "completed" }]), { timeout: 5_000 });
      expect(seen).toBeGreaterThanOrEqual(1);
    } finally {
      stopped = true; wakeJobWorkers(); await lanes;
      await rollBackAndRelease(holder);
      await Promise.all(callbacks);
    }
  });

  it.for([["callback", { callbacks: 2 }], ["ordinary", { criticalReserve: SIZE - 2 }]] as const)("finishes started %s units before later ones begin", async ([workClass, limits]) => {
    __setAdmissionLimitsForTests(limits);
    const order: string[] = [];
    const steps = (name: string) => runAsWork(workClass, async () => { for (let step = 0; step < 3; step++) { await mainPool().query("SELECT 1"); order.push(name); } });
    await Promise.all([steps("first"), steps("second"), steps("third")]);
    // The very first release happens before its owner can ask again, so one later unit may slip in between.
    expect(order.lastIndexOf("first")).toBeLessThan(order.lastIndexOf("second"));
    expect(order.lastIndexOf("second")).toBeLessThan(order.lastIndexOf("third"));
    expect(order.indexOf("third")).toBeGreaterThan(order.indexOf("second"));
  });

  it.for([["ordinary", "an event stream", { criticalReserve: SIZE - 2 }], ["job", "a Job that runs for minutes", { jobs: 2 }], ["callback", "a slow callback", { callbacks: 2 }]] as const)(
    "does not let %s work open for long, as %s is, overtake what already waits", async ([workClass, , limits]) => {
      __setAdmissionLimitsForTests({ ...limits, waitMs: 1_000 });
      const order: string[] = [];
      const step = (name: string) => mainPool().query("SELECT 1").then(() => order.push(name));
      let proceed!: () => void;
      const woken = new Promise<void>(done => { proceed = done; });
      const long = runAsWork(workClass, async () => { await woken; await step("long"); });
      // It has now been open for longer than a request may wait.
      const now = performance.now.bind(performance);
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + 1_050);
      try {
        const [held] = await hold(workClass, 1);
        const later = runAsWork(workClass, () => step("later"));
        proceed();
        await vi.waitFor(() => expect(counts()[workClass].waiting).toBe(2));
        held!.release();
        await Promise.all([long, later]);
      } finally { clock.mockRestore(); }
      expect(order).toEqual(["later", "long"]);
    });

  it.for([["ordinary", ORDINARY_UNITS], ["job", JOB_UNITS], ["callback", CALLBACK_UNITS]] as const)(
    "lets %s units that all hold a client and all need another finish, within their limit", async ([workClass, units]) => {
      let together = 0, all!: () => void, most = 0;
      const everyoneHolds = new Promise<void>(done => { all = done; });
      await Promise.all(Array.from({ length: units }, () => runAsWork(workClass, async () => {
        const first = await mainPool().connect();
        try {
          if (++together === units) all();
          await everyoneHolds;
          await mainPool().query("SELECT 1").then(() => { most = Math.max(most, counts()[workClass].held); });
        } finally { first.release(); }
      })));
      expect(most).toBeLessThanOrEqual(units + 1);
      expect(counts()).toEqual(EMPTY);
    });

  it("bounds what one unit takes at once, and keeps connections for ordinary work however callbacks and Jobs nest and fan out", async () => {
    await lockRow();
    const fanOut = (workClass: WorkClass) => runAsWork(workClass, async () => {
      const client = await mainPool().connect();
      try { await Promise.all(Array.from({ length: 10 }, update)); } finally { client.release(); }
    });
    const wide = runAsWork("ordinary", () => Promise.all(Array.from({ length: 10 }, update)));
    const background = [...Array.from({ length: 5 }, () => fanOut("callback")), ...Array.from({ length: 5 }, () => fanOut("job"))];
    try {
      // One slot of each limit takes a second connection, and the wide request stops at its own bound.
      await vi.waitFor(() => expect(counts()).toMatchObject({ ordinary: { held: PER_UNIT, waiting: 10 - PER_UNIT }, callback: { held: CALLBACKS }, job: { held: JOBS } }));
      for (let i = 0; i < 3; i++) await runAsWork("ordinary", () => mainPool().query("SELECT 1"));
      expect(counts()).toMatchObject({ callback: { held: CALLBACKS }, job: { held: JOBS } });
    } finally { await rollBackAndRelease(holder); }
    await Promise.all([wide, ...background]);
    expect((await db.pool.query("SELECT n FROM admission_probe")).rows).toEqual([{ n: 110 }]);
    expect(counts()).toEqual(EMPTY);
  });

  it("refuses ordinary work past its share as a passing fault, still serves critical work, and leaks no slot", async () => {
    __setAdmissionLimitsForTests({ waitMs: 50 });
    const held = await hold("ordinary", ORDINARY_UNITS);
    const refused = await mainPool().query("SELECT 1").catch((error: unknown) => error);
    expect(isTransientDatabaseError(refused)).toBe(true);
    const critical = await hold("critical", criticalReserve + 1);
    expect(counts()).toMatchObject({ ordinary: { held: ORDINARY_UNITS, waiting: 0 }, critical: { held: SIZE - ORDINARY_UNITS } });
    // Nothing beyond the pool itself: critical work waits for a connection too.
    expect(isTransientDatabaseError(await runAsWork("critical", () => mainPool().query("SELECT 1")).catch((error: unknown) => error))).toBe(true);
    for (const client of [...held, ...critical]) client.release();
    expect(counts()).toEqual(EMPTY);
  });

  it("leaves a test that fills the pool room for exactly one connection, whoever takes it", async () => {
    __setAdmissionLimitsForTests({ waitMs: 50, backgroundWaitMs: 50 });
    const held = await holdMainPool(mainPool(), { roomFor: 1 });
    const second = async () => {
      const first = await mainPool().connect();
      try { return await mainPool().query("SELECT 1").then(() => "served", isTransientDatabaseError); } finally { first.release(); }
    };
    try {
      for (const workClass of ["critical", "ordinary", "job", "callback"] as const) expect(await runAsWork(workClass, second), workClass).toBe(true);
      expect(await second()).toBe(true);
    } finally { held.release(); }
    expect(counts()).toEqual(EMPTY);
  });

  it("returns the slot after a failed query, a destroyed client and a failed connect, and refuses waiters when the pool ends", async () => {
    const pool = mainPool();
    await expect(pool.query("SELECT * FROM no_such_table")).rejects.toThrow("no_such_table");
    const client = await pool.connect();
    client.release(true);
    expect(() => client.release()).toThrow();
    expect(counts()).toEqual(EMPTY);
    await new Promise<void>((done, fail) => pool.connect((error, called, release) => { if (error || !called) return fail(error); release(); done(); }));
    expect(counts()).toEqual(EMPTY);

    const unreachable = db.connectionUri.replace(/\/[^/?]+(\?|$)/, "/no_such_database$1");
    await expect(getDbPool(unreachable).query("SELECT 1")).rejects.toThrow();
    expect(admissionCounts(getDbPool(unreachable))).toEqual(EMPTY);
    await closeDbPool(unreachable);

    const held = await hold("ordinary", ORDINARY_UNITS);
    const waiting = pool.query("SELECT 1").catch((error: Error) => error.message);
    const ended = closeDbPool(db.connectionUri);
    expect(await waiting).toMatch(/after calling end/);
    for (const item of held) item.release();
    await ended;
  });

  it.for([
    ["its own route", (run: string) => ({ method: "PATCH" as const, url: `/api/v1/runs/${run}/stop`, payload: { reason: "Enough" } })],
    ["the actions entry", (run: string) => ({ method: "POST" as const, url: "/api/v1/actions/run.stop", payload: { run_id: run, reason: "Enough" } })],
  ] as const)("carries a stop through %s from its sign-in check to its last write while ordinary requests are refused, for the Run's owner only", async ([, request]) => {
    const space = randomUUID(), owner = randomUUID(), run = randomUUID(), otherSpace = randomUUID(), outsider = randomUUID();
    await seedSpaceOwnerProject(db.pool, { space, owner, project: randomUUID() });
    await seedSpaceOwnerProject(db.pool, { space: otherSpace, owner: outsider, project: randomUUID() });
    await seedRun(db.pool, { id: run, space, owner, agent: randomUUID(), version: randomUUID() });
    await db.pool.query("UPDATE runs SET status='queued' WHERE id=$1", [run]);
    const signedIn = await signedInSession(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), owner);
    const other = await signedInSession(db.pool, signedIn.config, outsider);
    const app = buildModuleServer(signedIn.config, [authModule, runsModule, systemActionsModule]);
    const headers = (cookie: string, inSpace: string) => ({ cookie, origin: signedIn.config.frontendUrl, "x-rainver-space-id": inSpace });
    const send = (cookie: string, inSpace: string, what: { method: "GET" | "PATCH" | "POST"; url: string; payload?: object }) =>
      app.inject({ ...what, headers: { ...headers(cookie, inSpace), ...(what.method === "GET" ? {} : { "idempotency-key": randomUUID() }) } });
    const stop = (cookie: string, inSpace: string) => send(cookie, inSpace, request(run));
    // Started before the pool fills, so only admission is under test.
    expect((await app.inject({ method: "GET", url: `/api/v1/runs/${run}`, headers: headers(signedIn.cookie, space) })).statusCode).toBe(200);
    __setAdmissionLimitsForTests({ waitMs: 200 });
    const held = await hold("ordinary", ORDINARY_UNITS);
    try {
      // "Try again", on a plain read and on another operation of the same entry: the entry itself gives no priority.
      expect((await send(signedIn.cookie, space, { method: "GET", url: `/api/v1/runs/${run}` })).statusCode).toBe(503);
      expect((await send(signedIn.cookie, space, { method: "POST", url: "/api/v1/actions/run.resume", payload: { run_id: run } })).statusCode).toBe(503);
      expect((await stop(other.cookie, space)).statusCode).toBeGreaterThanOrEqual(400);
      expect((await stop(other.cookie, otherSpace)).statusCode).toBe(404);
      expect((await db.pool.query("SELECT ended_at FROM runs WHERE id=$1", [run])).rows).toEqual([{ ended_at: null }]);
      const stopped = await stop(signedIn.cookie, space);
      expect(stopped.statusCode, stopped.body).toBe(200);
      expect((await db.pool.query("SELECT status FROM runs WHERE id=$1", [run])).rows).toEqual([{ status: "cancelled" }]);
      expect(counts()).toMatchObject({ critical: NOTHING, ordinary: { held: ORDINARY_UNITS, waiting: 0 } });
    } finally {
      for (const client of held) client.release();
      await app.close();
    }
  });
});
