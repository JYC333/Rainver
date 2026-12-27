import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SYSTEM_ACTION_REGISTRY } from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { publicAddressGuard } from "./support/outboundGuard.js";
import { sourcesModule } from "../src/modules/sources/routeModule.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { __setGmailOAuthGuardForTests } from "../src/modules/sources/gmail/gmailOAuthTransport.js";
import { __setGmailProfileGuardForTests } from "../src/modules/sources/gmail/gmailOAuthFlow.js";
import { __setGmailReadGuardForTests, admit, pageTransport } from "../src/modules/sources/gmail/gmailMailReads.js";
import { GMAIL_READ_TX_LIMITS } from "../src/modules/sources/gmail/gmailReadAuthority.js";
import { __setGmailReadControlForTests, gmailPageScope, withGmailReadTransaction, type GmailPageScope } from "../src/modules/sources/gmail/gmailReadDeadline.js";
import { listGmailReadAuditBounded } from "../src/modules/sources/gmail/gmailReadAudit.js";
import { stallableRelay } from "./support/operationFaultHarness.js";
import { __setGmailRefreshClockForTests } from "../src/modules/sources/gmail/gmailTokenRefresh.js";
import { Pool } from "pg";
import { assertGmailReadUrl, gmailMessageFullUrl } from "../src/modules/sources/gmail/gmailReadContract.js";
import { pruneContentAccessLogs } from "../src/modules/scheduler/backgroundServices.js";

// Real PostgreSQL, real routes, operation core, Sources broker and outbound guard; only Google is stubbed at
// globalThis.fetch with a small fake mailbox. Every Gmail GET the server sends is checked against the exact
// read allowlist, and no POST other than the OAuth token endpoint may occur.
//
// The mail is read through the shared read path every consented reader runs (`gmailMailReads.ts`): admission under
// the read authority, then one page transport whose every send reruns that check. The Agent, digest and delegated
// reads build on it end to end (`gmailAgentReadDb.test.ts`, `gmailApplicationUpdatesDb.test.ts`); here it is driven
// directly so its authority, deadline, cancellation and pool bounds are pinned without a Run.
const db = useTestDatabase(import.meta.filename);
const CLIENT_ID = "gmail-client.apps.googleusercontent.com";
const READONLY = "https://www.googleapis.com/auth/gmail.readonly";
const BODY_MARK = "BODY-MARKER-7f3c";
const SUBJECT_MARK = "SUBJECT-MARKER-91ab";
let config: ServerConfig, app: ReturnType<typeof buildModuleServer>;
let space: string, owner: string, peer: string, admin: string, project: string;

type Msg = { id: string; at: number };
type Hold = { match: (url: string) => boolean; reached: () => void; opened: Promise<void> };
const google = {
  calls: [] as { url: string; method: string; auth?: string }[],
  messages: new Map<string, Msg>(),
  holds: [] as Hold[],
  tokens: new Map<string, string>(),
  delayMs: 0,
};
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");
const full = (m: Msg) => ({
  id: m.id, threadId: "t", internalDate: String(m.at),
  payload: {
    mimeType: "text/plain",
    headers: [{ name: "Subject", value: `${SUBJECT_MARK} ${m.id}` }, { name: "From", value: "HR <hr@uni.example>" }, { name: "Content-Type", value: "text/plain; charset=utf-8" }],
    body: { data: b64(`${BODY_MARK} ${m.id}`) },
  },
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const idToken = (sub: string) => `e30.${Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url")}.sig`;
let nextSub = "1001";

async function stub(url: string, init?: RequestInit): Promise<Response> {
  const auth = ((init?.headers ?? {}) as Record<string, string>).authorization;
  const call = { url, method: String(init?.method ?? "GET"), auth };
  google.calls.push(call);
  const signal = init?.signal ?? undefined;
  const aborted = new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
  aborted.catch(() => {});
  for (const hold of google.holds.filter((h) => h.match(url))) { hold.reached(); await Promise.race([hold.opened, aborted]); }
  if (google.delayMs && url.includes("format=full")) await Promise.race([new Promise((resolve) => setTimeout(resolve, google.delayMs)), aborted]);
  if (url === "https://oauth2.googleapis.com/token") {
    const access = `ya29.access-${randomUUID()}`;
    google.tokens.set(access, nextSub);
    return json({ access_token: access, expires_in: 3599, token_type: "Bearer", scope: `openid ${READONLY}`, id_token: idToken(nextSub), refresh_token: `1//refresh-${randomUUID()}` });
  }
  expect(call.method).toBe("GET");
  expect(() => assertGmailReadUrl(url)).not.toThrow();
  const parsed = new URL(url);
  if (parsed.pathname.endsWith("/profile")) return json({ emailAddress: "owner@gmail.example" });
  const message = /\/messages\/([0-9a-f]+)$/.exec(parsed.pathname);
  if (message) {
    const m = google.messages.get(message[1]!);
    return m ? json(full(m)) : json({ error: { code: 404 } }, 404);
  }
  throw new Error("unexpected Gmail request");
}

beforeEach(async () => {
  await resetTables(db.pool, ["spaces", "users", "credentials", "source_request_quota_state"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); peer = randomUUID(); admin = randomUUID(); project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: peer });
  await seedSpaceMember(db.pool, { space, user: admin, role: "admin" });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, peer]);
  config = loadConfig({
    SERVER_DATABASE_URL: db.connectionUri,
    RAINVER_HOME: mkdtempSync(join(tmpdir(), "rainver-gmail-read-")),
    GMAIL_OAUTH_CLIENT_ID: CLIENT_ID,
    GMAIL_OAUTH_CLIENT_SECRET: "gmail-client-secret-fixture",
    GMAIL_OAUTH_REDIRECT_URI: "http://localhost:3000/api/v1/sources/gmail/oauth/callback",
  });
  app = buildModuleServer(config, [sourcesModule, systemActionsModule]);
  as(owner);
  __setGmailOAuthGuardForTests(publicAddressGuard);
  __setGmailProfileGuardForTests(publicAddressGuard);
  __setGmailReadGuardForTests(publicAddressGuard);
  google.calls = []; google.messages = new Map(); google.holds = []; google.tokens = new Map(); google.delayMs = 0; nextSub = "1001";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => stub(String(url), init));
});
afterEach(async () => {
  __setAuthIdentityForTests(null); __setGmailOAuthGuardForTests(null); __setGmailProfileGuardForTests(null); __setGmailReadGuardForTests(null);
  __setGmailReadControlForTests(null); __setGmailRefreshClockForTests(null);
  vi.restoreAllMocks();
  await app?.close();
});

let currentUser = "";
function as(userId: string) { currentUser = userId; __setAuthIdentityForTests({ spaceId: space, userId }); }
/** Connects a Gmail account for the current person through the real OAuth routes; returns the connection id. */
async function connect(sub = "1001"): Promise<string> {
  nextSub = sub;
  const start = await app.inject({ method: "POST", url: "/api/v1/sources/gmail/oauth/start", payload: {} });
  const state = new URL(start.json().authorize_url).searchParams.get("state")!;
  const res = await app.inject({ method: "GET", url: `/api/v1/sources/gmail/oauth/callback?${new URLSearchParams({ state, code: `4/c-${randomUUID()}` })}` });
  expect(new URL(String(res.headers.location)).searchParams.get("gmail")).toBe("connected");
  const rows = (await db.pool.query(`SELECT id FROM gmail_connections WHERE google_subject=$1 ORDER BY created_at DESC LIMIT 1`, [sub])).rows;
  // Every remaining read is an Agent read on the owner's behalf: it needs the owner's opt-in on the connection.
  await db.pool.query(`UPDATE gmail_connections SET agent_read_enabled=true WHERE id=$1`, [rows[0].id]);
  google.calls = [];
  return rows[0].id;
}
const audits = async () => (await db.pool.query(`SELECT * FROM gmail_read_audit_events ORDER BY accessed_at, id`)).rows;
const gmailGets = (fragment: string) => google.calls.filter((c) => c.method === "GET" && c.url.includes(fragment));
function hold(match: (url: string) => boolean) {
  let reached!: () => void, open!: () => void;
  const reachedP = new Promise<void>((resolve) => { reached = resolve; });
  const opened = new Promise<void>((resolve) => { open = resolve; });
  google.holds.push({ match, reached, opened });
  return { reached: reachedP, open };
}
/** `count` messages one minute apart in the fake mailbox; returns their ids, oldest first. */
function seedMessages(seed: number, count: number): string[] {
  const base = Date.UTC(2026, 9, 1);
  return Array.from({ length: count }, (_, i) => {
    const m = { id: (0x19d0000000 + seed * 1000 + i).toString(16), at: base + i * 60_000 };
    google.messages.set(m.id, m);
    return m.id;
  });
}
/** One page of the shared read path for the current person: admission, then one authorized GET per message id. */
async function readPage(connectionId: string, ids: string[], options: { pool?: Pool; signal?: AbortSignal } = {}) {
  const scope = gmailPageScope(config, options.pool ?? db.pool, options.signal ?? new AbortController().signal);
  const snapshot = await admit(scope, { spaceId: space, ownerUserId: currentUser, connectionId }, async () => {});
  const transport = pageTransport(config, scope, snapshot);
  const pages = [];
  for (const id of ids) pages.push(await transport.get(gmailMessageFullUrl(id)));
  return pages;
}
const refusal = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error);
/** An owner-read audit row as a consented reader writes it in its release transaction. */
async function insertAudit(input: { ownerUserId: string; connectionId: string; operation: "agent_read" | "delegated_read"; actorUserId?: string }) {
  await db.pool.query(
    `INSERT INTO gmail_read_audit_events (id,space_id,owner_user_id,actor_user_id,gmail_connection_id,project_id,operation,item_count,truncated,
       request_id,run_id,agent_id,delegation_id,accessed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,2,false,'req',$8,$9,$10,clock_timestamp())`,
    [randomUUID(), space, input.ownerUserId, input.actorUserId ?? input.ownerUserId, input.connectionId, project, input.operation, randomUUID(), randomUUID(),
      input.operation === "delegated_read" ? randomUUID() : null]);
}

it("keeps connections and the owner-read audit private to their owner, even from Project members and Space admins; no person reads mail directly", async () => {
  as(peer);
  const connectionId = await connect("2002");
  await insertAudit({ ownerUserId: peer, connectionId, operation: "agent_read" });
  // A member's read under the owner's delegation is in the owner's audit too, named as that kind.
  await insertAudit({ ownerUserId: peer, connectionId, operation: "delegated_read", actorUserId: admin });
  const own = await app.inject({ method: "GET", url: "/api/v1/sources/gmail/read-audit" });
  expect(own.statusCode, own.body).toBe(200);
  expect(own.headers["cache-control"]).toMatch(/private.*no-store|no-store.*private/);
  expect(own.json().events.map((e: { operation: string; connection_id: string; project_id: string }) => [e.operation, e.connection_id, e.project_id]).sort())
    .toEqual([["agent_read", connectionId, project], ["delegated_read", connectionId, project]]);
  for (const other of [owner, admin]) {
    as(other);
    expect((await app.inject({ method: "GET", url: "/api/v1/sources/gmail/connections" })).json().connections).toEqual([]);
    expect((await app.inject({ method: "GET", url: "/api/v1/sources/gmail/read-audit" })).json()).toEqual({ events: [] });
  }
  expect(google.calls).toEqual([]);
  // The only mail reads are the Agent's on-demand read (ADR 0032), a digest's own read (ADR 0033 B) and a
  // member's read under the owner's delegation (ADR 0035 §4): Agent-only, ungrantable, read-only queries.
  expect(SYSTEM_ACTION_REGISTRY.filter((d) => /gmail.*(search|read|selection)/.test(d.id)).map((d) => [d.id, [...d.visibility], d.allowed_actor_types, d.grantable, d.execution?.kind, d.side_effects]))
    .toEqual([["source.gmail.connection.set_agent_read", ["public_api"], ["user"], false, "command", "durable"], ["source.gmail.mail.read", ["agent_tool"], ["agent"], false, "query", "none"], ["source.gmail.digest.read", ["agent_tool"], ["agent"], false, "query", "none"],
      ["source.gmail.delegated.read", ["agent_tool"], ["agent"], false, "query", "none"]]);
});

const withdrawals: [string, (connectionId: string) => Promise<unknown>, number, string][] = [
  ["disconnect", (connectionId) => app.inject({ method: "POST", url: `/api/v1/sources/gmail/connections/${connectionId}/disconnect`, headers: { "idempotency-key": randomUUID() } }), 409, "gmail_connection_inactive"],
  ["Agent reads turned off", (connectionId) => app.inject({ method: "POST", url: "/api/v1/actions/source.gmail.connection.set_agent_read", headers: { "idempotency-key": randomUUID() }, payload: { connection_id: connectionId, enabled: false } }), 409, "gmail_agent_read_unavailable"],
  ["Space membership removed", () => db.pool.query(`UPDATE space_memberships SET status='removed' WHERE user_id=$1`, [peer]), 404, "gmail_not_found"],
  ["user disabled", () => db.pool.query(`UPDATE users SET status='disabled' WHERE id=$1`, [peer]), 404, "gmail_not_found"],
  ["connection generation changed", (connectionId) => db.pool.query(`UPDATE gmail_connections SET generation=generation+1 WHERE id=$1`, [connectionId]), 409, "gmail_connection_changed"],
];

it.each(withdrawals)("sends nothing more once authority is withdrawn between sends: %s", async (_name, withdraw, status, code) => {
  as(peer);
  const connectionId = await connect("4004");
  const [first, second] = seedMessages(30, 2);
  // Held at Google's answer to the first send: admission and that send were authorized; the next send is not.
  const held = hold((url) => url.includes(first!));
  const pending = refusal(readPage(connectionId, [first!, second!]));
  await held.reached;
  await withdraw(connectionId);
  held.open();
  expect(await pending).toMatchObject({ status, code });
  expect(gmailGets(second!)).toEqual([]);
  expect(await audits()).toEqual([]);
});

it("stores no mail, token or Google content in Jobs, operation results, policy records, Source items or access logs; the audit follows the access-log retention", async () => {
  const connectionId = await connect();
  const [id] = seedMessages(50, 1);
  const [page] = await readPage(connectionId, [id!]);
  expect(JSON.stringify(page)).toContain(SUBJECT_MARK);
  const dump: Record<string, unknown[]> = {};
  for (const table of ["operation_idempotency", "policy_decision_records", "jobs", "job_events", "source_items", "content_access_logs",
    "gmail_read_audit_events", "gmail_connections", "source_request_quota_state"]) {
    dump[table] = (await db.pool.query(`SELECT * FROM ${table}`)).rows;
  }
  const text = JSON.stringify(dump);
  for (const secret of [BODY_MARK, SUBJECT_MARK, "ya29.", "hr@uni.example"]) expect(text).not.toContain(secret);
  expect(dump.jobs).toEqual([]);
  expect(dump.source_items).toEqual([]);
  // The reader's release writes the audit row; it follows the content-access-log retention.
  await insertAudit({ ownerUserId: owner, connectionId, operation: "agent_read" });
  await db.pool.query(`UPDATE gmail_read_audit_events SET accessed_at=now()-interval '400 days'`);
  expect(await pruneContentAccessLogs(config, 90)).toBe(1);
  expect(await audits()).toEqual([]);
});

it("scopes Google ids by connection: one owner's two accounts send each read with their own token for the same id", async () => {
  const a = await connect("6006");
  const b = await connect("7007");
  const [id] = seedMessages(60, 1);
  for (const [connectionId, sub] of [[a, "6006"], [b, "7007"]] as const) {
    google.calls = [];
    expect(await readPage(connectionId, [id!])).toEqual([expect.objectContaining({ kind: "ok" })]);
    const tokens = new Set(google.calls.map((c) => google.tokens.get(c.auth!.replace("Bearer ", ""))));
    expect([...tokens]).toEqual([sub]);
  }
});

// Lock observation is exact under a fully loaded shared PostgreSQL: only an ungranted advisory lock in this
// test's database, on this test's owner key (pg_locks splits the bigint key into classid/objid, objsubid=1), whose
// backend is blocked by this test's blocker. Other files' waiters (other databases, keys or blockers) never match,
// so no test can observe them or select their backend as a cancellation victim.
const ownerLock = () => `gmail-owner:${owner}`;
type OwnerLockBlocker = { pid: number; end: () => Promise<void> };
async function holdOwnerLock(): Promise<OwnerLockBlocker> {
  const blocker = await db.pool.connect();
  await blocker.query("BEGIN");
  await blocker.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [ownerLock()]);
  const pid = (await blocker.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
  let ended = false;
  return { pid, end: async () => { if (ended) return; ended = true; await blocker.query("ROLLBACK").catch(() => {}); blocker.release(); } };
}
const ADVISORY_KEY_WAITERS = `SELECT l.pid, a.application_name FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
  WHERE l.locktype='advisory' AND NOT l.granted AND l.objsubid=1
    AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND a.datname=current_database()
    AND l.classid::bigint=((hashtextextended($1,0) >> 32) & 4294967295) AND l.objid::bigint=(hashtextextended($1,0) & 4294967295)
    AND $2::int = ANY(pg_blocking_pids(l.pid))
  ORDER BY l.pid`;
const advisoryKeyWaiters = async (key: string, blockerPid: number) =>
  (await db.pool.query<{ pid: number; application_name: string }>(ADVISORY_KEY_WAITERS, [key, blockerPid])).rows;
const ownerLockWaiters = (blocker: OwnerLockBlocker) => advisoryKeyWaiters(ownerLock(), blocker.pid);
/** Waits for exactly one waiter on the owner key behind `blocker` and returns its backend pid. */
async function waitForLockWaiter(blocker: OwnerLockBlocker, applicationName?: string): Promise<number> {
  let pid = 0;
  await vi.waitFor(async () => {
    const rows = await ownerLockWaiters(blocker);
    expect(rows).toHaveLength(1);
    if (applicationName) expect(rows[0]!.application_name).toBe(applicationName);
    pid = rows[0]!.pid;
  }, { timeout: 3000, interval: 20 });
  return pid;
}
/** A one-client pool whose backend is tagged, so a selected victim pid is proven to be this pool's backend. */
function taggedPool() {
  const tag = `gmail-target-${randomUUID().slice(0, 8)}`;
  const url = new URL(db.connectionUri); url.searchParams.set("application_name", tag);
  return { tag, pool: new Pool({ connectionString: url.toString(), max: 1 }) };
}

it("selects only this test's lock waiter: a decoy on another key is never observed, and the blocker filter matches no other backend", async () => {
  const blocker = await holdOwnerLock();
  const otherKey = `gmail-decoy-${randomUUID()}`;
  // Decoys use their own pool: the file pool (max 3) also serves the blocker and the observation queries.
  const decoys = new Pool({ connectionString: db.connectionUri, max: 3 });
  const decoyHolder = await decoys.connect();
  const decoyWaiters = [await decoys.connect(), await decoys.connect()];
  const target = taggedPool();
  const waits: Promise<unknown>[] = [];
  try {
    await decoyHolder.query("BEGIN");
    await decoyHolder.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [otherKey]);
    // Decoy 1 waits on another key in this database; decoy 2 is an idle backend, never a waiter.
    waits.push(decoyWaiters[0]!.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [otherKey]).catch(() => null));
    await vi.waitFor(async () => expect(await advisoryKeyWaiters(otherKey, (await decoyHolder.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid)).toHaveLength(1), { timeout: 3000, interval: 20 });
    expect(await ownerLockWaiters(blocker)).toEqual([]);
    const client = await target.pool.connect();
    const targetPid = (await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
    waits.push(client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [ownerLock()]).catch(() => null).finally(() => client.release()));
    expect(await waitForLockWaiter(blocker, target.tag)).toBe(targetPid);
    // The blocker filter: with an unrelated backend's pid (not a blocker of any waiter) the target is not returned.
    const foreignPid = (await decoyWaiters[1]!.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
    expect(await advisoryKeyWaiters(ownerLock(), foreignPid)).toEqual([]);
  } finally {
    await blocker.end();
    await decoyHolder.query("ROLLBACK").catch(() => {});
    decoyHolder.release();
    await Promise.all(waits);
    for (const c of decoyWaiters) c.release();
    await decoys.end();
    await target.pool.end();
  }
});

it("bounds read-authority lock waits and releases the connection when the caller cancels", async () => {
  const connectionId = await connect();
  const [id] = seedMessages(84, 1);
  const blocker = await holdOwnerLock();
  try {
    const started = Date.now();
    expect(await refusal(readPage(connectionId, [id!]))).toMatchObject({ status: 503, code: "gmail_authority_busy" });
    expect(Date.now() - started).toBeLessThan(GMAIL_READ_TX_LIMITS.lockTimeoutMs + 3000);
    // Cancellation while waiting on the lock: the statement is cancelled, rolled back, and nothing keeps waiting.
    const controller = new AbortController();
    const pending = refusal(readPage(connectionId, [id!], { signal: controller.signal }));
    await waitForLockWaiter(blocker);
    controller.abort();
    expect(await pending).toMatchObject({ status: 499, code: "gmail_cancelled" });
    expect(await ownerLockWaiters(blocker)).toEqual([]);
  } finally {
    await blocker.end();
  }
  expect(gmailGets("format=")).toEqual([]);
  expect(await readPage(connectionId, [id!])).toEqual([expect.objectContaining({ kind: "ok" })]);
});

// ── One page deadline, bounded acquisition and awaited cancellation (gmailReadDeadline.ts) ──────────────────────

const settled = <T>(promise: Promise<T>) => { const state = { done: false }; promise.then(() => { state.done = true; }, () => { state.done = true; }); return state; };
/** A control "pool" whose cancel requests wait for `open()` (or fail/hang), forwarding to a real pool. */
function gatedControl(mode: "gate" | "fail" | "hang") {
  const real = new Pool({ connectionString: db.connectionUri, max: 1 });
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const calls: unknown[] = [];
  const state = { settled: 0 };
  const pool = { query: async (...args: unknown[]) => {
    calls.push(args);
    if (mode === "fail") throw new Error("control unavailable");
    if (mode === "hang") return new Promise(() => {});
    await gate;
    try { return await (real.query as (...a: unknown[]) => Promise<unknown>)(...args); } finally { state.settled += 1; }
  } } as unknown as Pool;
  return { pool, open, calls, get settled() { return state.settled; }, end: () => real.end() };
}

it("holds the target client out of the pool until the cancel request has answered: the reused backend's next transaction is not cancelled", async () => {
  const main = new Pool({ connectionString: db.connectionUri, max: 1 });
  const control = gatedControl("gate");
  const blocker = await holdOwnerLock();
  try {
    const abort = new AbortController();
    const scope: GmailPageScope = { pool: main, control: control.pool, signal: abort.signal, deadlineAt: Date.now() + 60_000 };
    const target = withGmailReadTransaction(scope, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [ownerLock()]);
      return (await tx.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
    }).then(() => null, (error: unknown) => error);
    const targetState = settled(target);
    await waitForLockWaiter(blocker);
    abort.abort();
    // The lock is released: the target's statement finishes, but its cancel request is still unanswered.
    await blocker.end();
    const next = main.connect();
    const nextState = settled(next);
    // The cancel request is issued and held unanswered; give a wrong early release a window to show.
    await vi.waitFor(() => expect(control.calls).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(control.calls).toHaveLength(1);
    expect(targetState.done).toBe(false);
    expect(nextState.done).toBe(false);
    expect(main.idleCount).toBe(0);
    // The waiting transaction starts on the same backend only after the cancel answered; a late signal cannot reach it.
    const reused = next.then(async (client) => {
      try {
        await client.query("BEGIN");
        await client.query(`SELECT pg_sleep(0.4)`);
        await client.query("COMMIT");
        return "ok";
      } finally { client.release(); }
    });
    control.open();
    expect(await target).toMatchObject({ status: 499, code: "gmail_cancelled" });
    expect(await reused).toBe("ok");
    expect(main.totalCount).toBe(1);
  } finally {
    await blocker.end();
    await main.end(); await control.end();
  }
});

it("destroys the target client when the cancel request fails or times out, and returns without waiting for the lock timeout", async () => {
  for (const mode of ["fail", "hang"] as const) {
    const { tag, pool: main } = taggedPool();
    const control = gatedControl(mode);
    const blocker = await holdOwnerLock();
    try {
      const abort = new AbortController();
      const scope: GmailPageScope = { pool: main, control: control.pool, signal: abort.signal, deadlineAt: Date.now() + 60_000 };
      const target = withGmailReadTransaction(scope, (tx) => tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [ownerLock()]))
        .then(() => null, (error: unknown) => error);
      const victim = await waitForLockWaiter(blocker, tag);
      const started = Date.now();
      abort.abort();
      expect(await target).toMatchObject({ status: 499, code: "gmail_cancelled" });
      const limit = mode === "fail" ? 1000 : GMAIL_READ_TX_LIMITS.cancelRequestMs + 1000;
      expect(Date.now() - started).toBeLessThan(limit);
      expect(main.totalCount).toBe(0);
      // The destroyed backend ends no later than its own lock timeout; it never returns to a pool.
      await blocker.end();
      await vi.waitFor(async () => {
        // pid and tag together: a recycled pid of another backend under load is not this victim.
        expect((await db.pool.query(`SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND application_name=$2`, [victim, tag])).rows).toEqual([]);
      }, { timeout: GMAIL_READ_TX_LIMITS.lockTimeoutMs + 2000, interval: 50 });
    } finally {
      await blocker.end();
      await main.end(); await control.end();
    }
  }
});

it("cancels through the control pool while the main pool is exhausted, and the queued request's transaction on the reused backend survives", async () => {
  const connectionId = await connect();
  const [id] = seedMessages(90, 1);
  const main = new Pool({ connectionString: db.connectionUri, max: 1 });
  const blocker = await holdOwnerLock();
  try {
    const abort = new AbortController();
    const pending = refusal(readPage(connectionId, [id!], { pool: main, signal: abort.signal }));
    await waitForLockWaiter(blocker);
    // The main pool is full (one client, held by the waiting admission) and another request is queued.
    const queued = main.connect();
    const started = Date.now();
    abort.abort();
    expect(await pending).toMatchObject({ status: 499, code: "gmail_cancelled" });
    expect(Date.now() - started).toBeLessThan(GMAIL_READ_TX_LIMITS.lockTimeoutMs - 1000);
    const client = await queued;
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_sleep(0.4)`);
      await client.query("COMMIT");
    } finally { client.release(); }
  } finally {
    await blocker.end();
    await main.end();
  }
  expect(gmailGets("format=")).toEqual([]);
});

it("gives up pool acquisition on abort and returns a client that arrives later to the pool unused", async () => {
  const connectionId = await connect();
  const [id] = seedMessages(91, 1);
  const main = new Pool({ connectionString: db.connectionUri, max: 1 });
  const occupant = await main.connect();
  try {
    const abort = new AbortController();
    const pending = refusal(readPage(connectionId, [id!], { pool: main, signal: abort.signal }));
    await vi.waitFor(() => expect(main.waitingCount).toBe(1), { timeout: 2000, interval: 10 });
    const started = Date.now();
    abort.abort();
    expect(await pending).toMatchObject({ status: 499, code: "gmail_cancelled" });
    expect(Date.now() - started).toBeLessThan(500);
    occupant.release();
    await vi.waitFor(() => { expect(main.waitingCount).toBe(0); expect(main.idleCount).toBe(1); }, { timeout: 2000, interval: 10 });
    const after = await main.query<{ state: string }>(`SELECT 'ok' AS state`);
    expect(after.rows[0]!.state).toBe("ok");
  } finally {
    await main.end();
  }
  expect(google.calls).toEqual([]);
});

it("applies one page deadline across all sends: each send is far under 15 s, the page still ends at its deadline", async () => {
  const connectionId = await connect();
  const ids = seedMessages(93, 20);
  __setGmailReadControlForTests({ pageDeadlineMs: 1500 });
  google.delayMs = 300;
  const started = Date.now();
  expect(await refusal(readPage(connectionId, ids))).toMatchObject({ status: 504, code: "gmail_upstream_timeout" });
  expect(Date.now() - started).toBeLessThan(2500);
  expect(gmailGets("format=full").length).toBeGreaterThan(1);
  expect(gmailGets("format=full").length).toBeLessThan(20);
});

it("bounds token refresh by the page deadline: a stalled refresh POST ends the page at the deadline", async () => {
  const connectionId = await connect();
  const [id] = seedMessages(94, 1);
  // Two hours later the stored access token has expired: the first send must refresh it.
  __setGmailRefreshClockForTests(() => Date.now() + 2 * 3_600_000);
  hold((url) => url === "https://oauth2.googleapis.com/token");
  __setGmailReadControlForTests({ pageDeadlineMs: 800 });
  const started = Date.now();
  expect(await refusal(readPage(connectionId, [id!]))).toMatchObject({ status: 504, code: "gmail_upstream_timeout" });
  expect(Date.now() - started).toBeLessThan(2000);
  expect(google.calls.filter((c) => c.url === "https://oauth2.googleapis.com/token")).toHaveLength(1);
  expect(gmailGets("format=")).toEqual([]);
});

// ── Unresponsive wire, bounded cleanup and bounded list endpoints (Phase 3 third review) ──────────────────────

/** A pool through a silent-able relay; the `stallAt`-th query of a client stalls the wire before it is sent. */
async function relayPool(stallAt: number) {
  const relay = await stallableRelay(db.connectionUri);
  const tag = `gmail-stall-${randomUUID().slice(0, 8)}`;
  const url = new URL(relay.url); url.searchParams.set("application_name", tag);
  const real = new Pool({ connectionString: url.toString(), max: 1 });
  real.on("error", () => {});
  const pool = { connect: async () => {
    const client = await real.connect();
    client.on("error", () => {});
    const query = client.query.bind(client) as (...a: unknown[]) => unknown;
    let n = 0;
    (client as unknown as { query: unknown }).query = (...args: unknown[]) => { n += 1; if (n === stallAt) relay.stall(); return query(...args); };
    return client;
  } } as unknown as Pool;
  const backends = async () => (await db.pool.query(`SELECT pid FROM pg_stat_activity WHERE application_name=$1`, [tag])).rows;
  return { pool, real, relay, backends, end: async () => { await relay.close(); await real.end().catch(() => {}); } };
}
const deadlineScope = (pool: Pool, ms: number, control: Pool = db.pool): GmailPageScope =>
  ({ pool, control, signal: AbortSignal.timeout(ms), deadlineAt: Date.now() + ms });

it("ends at the page deadline when BEGIN or the marker query gets no answer, and destroys the client instead of pooling it", async () => {
  for (const stallAt of [1, 2]) {
    const wire = await relayPool(stallAt);
    try {
      const started = Date.now();
      const error = await withGmailReadTransaction(deadlineScope(wire.pool, 600), async () => "unreachable").then(() => null, (e: unknown) => e);
      expect(error).toMatchObject({ status: 504, code: "gmail_upstream_timeout" });
      expect(Date.now() - started).toBeLessThan(1200);
      expect(wire.real.totalCount).toBe(0);
      // The destroyed client closed its socket; the backend (idle, or idle in the BEGUN transaction) is gone in PostgreSQL.
      await vi.waitFor(async () => expect(await wire.backends()).toEqual([]), { timeout: 3000, interval: 50 });
    } finally { await wire.end(); }
  }
});

it("bounds a ROLLBACK that gets no answer by the page deadline: the client is destroyed and the transaction's lock released", async () => {
  const wire = await relayPool(4);
  const key = `gmail-rollback-${randomUUID()}`;
  try {
    const started = Date.now();
    // Query 3 takes the lock; query 4 is the ROLLBACK after the work fails, sent into a silent wire.
    const error = await withGmailReadTransaction(deadlineScope(wire.pool, 800), async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [key]);
      throw new Error("work failed");
    }).then(() => null, (e: unknown) => e);
    expect(String(error)).toContain("work failed");
    expect(Date.now() - started).toBeGreaterThanOrEqual(700);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(wire.real.totalCount).toBe(0);
    await vi.waitFor(async () => {
      expect(await wire.backends()).toEqual([]);
      expect((await db.pool.query(`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objsubid=1 AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND classid::bigint=((hashtextextended($1,0) >> 32) & 4294967295) AND objid::bigint=(hashtextextended($1,0) & 4294967295)`, [key])).rows).toEqual([]);
    }, { timeout: 3000, interval: 50 });
  } finally { await wire.end(); }
});

it("bounds cleanup after an abort when the wire is silent: cancel answered, but the ROLLBACK never is", async () => {
  const wire = await relayPool(4);
  const blocker = await holdOwnerLock();
  try {
    const abort = new AbortController();
    const scope: GmailPageScope = { pool: wire.pool, control: db.pool, signal: abort.signal, deadlineAt: Date.now() + 60_000 };
    const target = withGmailReadTransaction(scope, (tx) => tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [ownerLock()]))
      .then(() => null, (e: unknown) => e);
    await waitForLockWaiter(blocker);
    // The lock wait is query 3; the wire goes silent with the ROLLBACK (query 4), after the cancel has landed.
    const started = Date.now();
    abort.abort();
    expect(await target).toMatchObject({ status: 499, code: "gmail_cancelled" });
    expect(Date.now() - started).toBeLessThan(GMAIL_READ_TX_LIMITS.cleanupMs + 800);
    expect(wire.real.totalCount).toBe(0);
    await vi.waitFor(async () => expect(await wire.backends()).toEqual([]), { timeout: 3000, interval: 50 });
  } finally {
    await blocker.end();
    await wire.end();
  }
});

it("lets a cancel request answered only after its timeout land without reaching the transaction that runs next", async () => {
  const { tag, pool: main } = taggedPool();
  const control = gatedControl("gate");
  const blocker = await holdOwnerLock();
  try {
    const abort = new AbortController();
    const scope: GmailPageScope = { pool: main, control: control.pool, signal: abort.signal, deadlineAt: Date.now() + 60_000 };
    const target = withGmailReadTransaction(scope, (tx) => tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [ownerLock()]))
      .then(() => null, (e: unknown) => e);
    const victim = await waitForLockWaiter(blocker, tag);
    abort.abort();
    // The request is still unanswered at its timeout: the client is destroyed, not pooled.
    expect(await target).toMatchObject({ status: 499, code: "gmail_cancelled" });
    expect(main.totalCount).toBe(0);
    const next = await main.connect();
    try {
      await next.query("BEGIN");
      const pid = (await next.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
      expect(pid).not.toBe(victim);
      const running = next.query(`SELECT pg_sleep(0.5)`);
      // The late request now actually reaches PostgreSQL, keyed by the destroyed backend's pid + backend_start.
      control.open();
      await vi.waitFor(() => expect(control.settled).toBe(1), { timeout: 2000, interval: 20 });
      await running;
      await next.query("COMMIT");
    } finally { next.release(); }
  } finally {
    await blocker.end();
    await main.end(); await control.end();
  }
});

it("bounds the read-audit list: a table lock is 503 after lock_timeout, an abort 499, the page deadline 504; owner-only rows", async () => {
  const connectionId = await connect();
  await insertAudit({ ownerUserId: owner, connectionId, operation: "agent_read" });
  const auditList = () => app.inject({ method: "GET", url: "/api/v1/sources/gmail/read-audit" });
  const before = (await auditList()).json();
  expect(before.events).toHaveLength(1);
  const ungranted = async () => (await db.pool.query(`SELECT 1 FROM pg_locks WHERE locktype='relation' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`)).rows;
  const locker = await db.pool.connect();
  try {
    await locker.query("BEGIN");
    await locker.query(`LOCK TABLE gmail_read_audit_events IN ACCESS EXCLUSIVE MODE`);
    let started = Date.now();
    const busy = await auditList();
    expect(busy.statusCode, busy.body).toBe(503);
    expect(busy.json().error.code).toBe("gmail_authority_busy");
    expect(Date.now() - started).toBeLessThan(GMAIL_READ_TX_LIMITS.lockTimeoutMs + 1500);
    expect(await ungranted()).toEqual([]);
    const abort = new AbortController();
    const pending = refusal(listGmailReadAuditBounded(gmailPageScope(config, db.pool, abort.signal), { spaceId: space, userId: owner }));
    await vi.waitFor(async () => expect((await ungranted()).length).toBeGreaterThan(0), { timeout: 2000, interval: 20 });
    abort.abort();
    expect(await pending).toMatchObject({ status: 499, code: "gmail_cancelled" });
    expect(await ungranted()).toEqual([]);
    __setGmailReadControlForTests({ pageDeadlineMs: 700 });
    started = Date.now();
    const timedOut = await auditList();
    expect(timedOut.statusCode, timedOut.body).toBe(504);
    expect(Date.now() - started).toBeLessThan(1500);
  } finally { await locker.query("ROLLBACK"); locker.release(); }
  __setGmailReadControlForTests({ pageDeadlineMs: null });
  expect((await auditList()).json()).toEqual(before);
  as(peer);
  expect((await auditList()).json().events).toEqual([]);
});

it("keeps the refusal class when quota admission's bounded transaction fails: 503, not a wrapped 502", async () => {
  const connectionId = await connect();
  const [id] = seedMessages(96, 1);
  const locker = await db.pool.connect();
  try {
    await locker.query("BEGIN");
    await locker.query(`LOCK TABLE source_request_quota_state IN ACCESS EXCLUSIVE MODE`);
    expect(await refusal(readPage(connectionId, [id!]))).toMatchObject({ status: 503, code: "gmail_authority_busy" });
  } finally { await locker.query("ROLLBACK"); locker.release(); }
  expect(google.calls).toEqual([]);
  expect(await readPage(connectionId, [id!])).toEqual([expect.objectContaining({ kind: "ok" })]);
});
