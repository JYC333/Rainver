import { composeDatabaseReadPort } from "../src/composition/databaseReadAuthority.js";
import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import { interceptProviderWindows, performQueuedProviderTask, performQueuedProviderTaskJob, providerTaskTestConfig, seedTestModelProvider } from "./support/providerTaskFixture.js";
import { failBoundedProviderTaskRunUnderClaim } from "../src/modules/runs/boundedProviderTaskRun.js";
import { __setNetworkRetryDelayForTests, __setProviderHttpClientForTests } from "../src/modules/providers/invocation/invocation.js";
import {
  __setProviderCommandStoreForTests, lockGrantedProviderInfo, providerCommandStoreIn, resolveProviderCommandStore, type ProviderCommandStore,
} from "../src/modules/providers/commands/store.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import { openAiChatResponse } from "./support/piAiHttp.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { rollBackAndRelease } from "./support/lockWait.js";
import {
  ARCHIVE_MARKER, CONNECTION, OWNER, PEER, PROVIDER, SPACE,
  makeProviderLocal, nameLocalOnlySource, queueCritiqueAs, seedCritiqueCandidate, seedCritiqueWorld,
} from "./support/critiqueAttemptFixture.js";
import { type ServerConfig } from "../src/config.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { registerProjectResearchExecutionHandlers } from "../src/modules/projectResearch/executionRegistration.js";
import { admitResearchCritiqueSend } from "../src/modules/projectResearch/critiqueAttemptAuthority.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobEffectLeaseLost } from "../src/modules/jobs/effectAuthority.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { networkProfileRepositoryIn } from "../src/modules/networkProfiles/repository.js";
import { operationRuntime } from "../src/modules/systemActions/operations/runtime.js";
import { loadRunProvider } from "../src/modules/runtimeContext/runDestination.js";
import type { OperationActor } from "@rainver/protocol";

// A synthesis critique's every physical send is admitted once, in one transaction, by its final
// send admission: the Archive/Project/Source/target gate, the Run still running and the worker's
// current Job claim. Everything here is local: the captured client, or loopback HTTP servers (the
// provider, the redirect target, a CONNECT proxy) on 127.0.0.1. Nothing leaves the machine.

let CONFIG: ServerConfig = loadConfig({});
const db = useTestDatabase(import.meta.filename);
let sent: string[] = [];
/** Per-send scripted behaviour of the captured client; may write before answering. */
let onSend: ((index: number) => Promise<Response | null>) | null = null;
const passing = () => openAiChatResponse({ choices: [{ message: { content: JSON.stringify({ verdict: "pass", issues: [] }) } }], model: "test-model", usage: {} });

beforeAll(async () => {
  if (!db.available) return;
  CONFIG = providerTaskTestConfig(db.connectionUri, "/tmp/rainver-research-critique-admission-test");
  registerProjectResearchExecutionHandlers();
});

afterEach(() => {
  __setProviderHttpClientForTests(null);
  __setProviderCommandStoreForTests(null);
  __setNetworkRetryDelayForTests(null);
});

beforeEach(async () => {
  if (!db.available) return;
  await seedCritiqueWorld(db.pool, CONFIG);
  sent = [];
  onSend = null;
  __setNetworkRetryDelayForTests(async () => {});
  __setProviderHttpClientForTests({
    fetch: async (_url: unknown, init?: { body?: unknown }) => {
      sent.push(String(init?.body ?? ""));
      return (await onSend?.(sent.length - 1)) ?? passing();
    },
  });
});

/** One attempt of the Run's `provider_task_run` Job, with the production default budget of three (`jobs/repository.ts`). */
const perform = (runId: string, attempts = 1, maxAttempts = 3) =>
  performQueuedProviderTask(CONFIG, { spaceId: SPACE, userId: PEER, runId, attempts, maxAttempts });

async function queued(): Promise<string> {
  await seedCritiqueCandidate(db.pool);
  return queueCritiqueAs(db.pool, PEER);
}

async function runOutcome(runId: string): Promise<{ status: string; code: string | null }> {
  return (await db.pool.query<{ status: string; code: string | null }>(
    `SELECT status, error_json->>'error_code' AS code FROM runs WHERE id=$1`, [runId],
  )).rows[0]!;
}

/** The `provider_task_run` Job row the test worker holds for this Run (`performQueuedProviderTask`). */
async function workerJob(runId: string): Promise<string> {
  return (await db.pool.query<{ id: string }>(
    `SELECT id FROM jobs WHERE claimed_by='test-worker' AND payload_json->>'run_id'=$1`, [runId],
  )).rows[0]!.id;
}

const cancelWorkerJob = async (runId: string) => new PgJobQueueRepository(db.pool, settleRunBehindJob).cancelJob(await workerJob(runId), null);
/** Another worker now holds the Job (as a reclaim and new claim leave it). */
const reclaimWorkerJob = async (runId: string) => db.pool.query(
  `UPDATE jobs SET claimed_by='other-worker', attempts=attempts+1 WHERE id=$1`, [await workerJob(runId)],
);
const revokePeer = () => db.pool.query(`UPDATE project_members SET status='revoked' WHERE user_id=$1`, [PEER]);

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function grantNetworkProfile(input: { mode: "direct" | "http_proxy"; proxyUrl: string | null; noProxy: string | null }): Promise<string> {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
     VALUES ($1,$2,'Test profile',$3,$4,$5,true,now(),now())`,
    [id, SPACE, input.mode, input.proxyUrl, input.noProxy],
  );
  await db.pool.query(`UPDATE model_provider_space_grants SET network_profile_id=$1 WHERE provider_id=$2`, [id, PROVIDER]);
  return id;
}

describe("a guarded critique send never follows a redirect (loopback servers, real transport)", () => {
  let servers: Server[] = [];
  let providerHits: string[] = [], foreignHits: string[] = [], proxied = 0;
  let providerUrl = "", foreignUrl = "";

  beforeEach(async () => {
    if (!db.available) return;
    // The real transport: no captured client.
    __setProviderHttpClientForTests(null);
    providerHits = []; foreignHits = []; proxied = 0;
    const foreign = createServer((req, res) => {
      let body = ""; req.on("data", (c) => { body += c; }); req.on("end", () => { foreignHits.push(body); res.end("{}"); });
    });
    foreignUrl = await listen(foreign);
    const provider = createServer((req, res) => {
      let body = ""; req.on("data", (c) => { body += c; });
      req.on("end", () => {
        providerHits.push(body);
        res.writeHead(307, { location: `${foreignUrl}/v1/chat/completions` });
        res.end();
      });
    });
    providerUrl = await listen(provider);
    servers = [foreign, provider];
    // A trusted local Provider is the only admitted destination; the Space's external egress is
    // off, so the redirect target is never one this send was authorized for.
    await makeProviderLocal(db.pool, `${providerUrl}/v1`);
    const { updateSpaceRetrievalSettings } = await import("../src/modules/retrieval/settings.js");
    await updateSpaceRetrievalSettings(db.pool, SPACE, { external_egress_enabled: false }, { actorUserId: OWNER });
  });

  afterEach(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    servers = [];
  });

  async function expectRedirectRefused(): Promise<void> {
    const runId = await queueCritiqueAs(db.pool, PEER);
    // The first of three attempts: the refused redirect fails the Run now; no Job retry sends again.
    await expect(perform(runId)).resolves.toMatchObject({ run_id: runId, status: "failed", error_code: "provider_redirect_refused" });
    expect(providerHits).toHaveLength(1);
    expect(providerHits[0]).toContain(ARCHIVE_MARKER);
    expect(foreignHits).toEqual([]);
    expect(await runOutcome(runId)).toEqual({ status: "failed", code: "provider_redirect_refused" });
  }

  it("on the default transport: only the admitted endpoint receives the Archive", async () => {
    if (!db.available) return;
    await seedCritiqueCandidate(db.pool);
    await expectRedirectRefused();
  });

  it("through a network profile's proxy without a bypass: the loopback Provider is not a local route, nothing reaches the proxy", async () => {
    if (!db.available) return;
    let reached = 0;
    const proxy = createServer((_req, res) => { reached += 1; res.end(); });
    proxy.on("connect", (_req, socket) => { reached += 1; socket.destroy(); });
    servers.push(proxy);
    await grantNetworkProfile({ mode: "http_proxy", proxyUrl: await listen(proxy), noProxy: null });
    await seedCritiqueCandidate(db.pool);
    const runId = await queueCritiqueAs(db.pool, PEER);
    // The proxy would connect to the target itself: an external destination, which this Space refuses.
    await expect(perform(runId)).resolves.toMatchObject({ status: "failed", error_code: "provider_send_refused" });
    expect(reached).toBe(0);
    expect(providerHits).toEqual([]);
    expect(foreignHits).toEqual([]);
    expect(await runOutcome(runId)).toEqual({ status: "failed", code: "provider_send_refused" });
  });

  it("through a network profile's proxy, admitted as external: the proxy carries the admitted send and nothing else", async () => {
    if (!db.available) return;
    const { updateSpaceRetrievalSettings } = await import("../src/modules/retrieval/settings.js");
    await updateSpaceRetrievalSettings(db.pool, SPACE, { external_egress_enabled: true }, { actorUserId: OWNER });
    const proxy = createServer((req, res) => {
      // Absolute-form forwarding, in case the dispatcher does not tunnel plain HTTP.
      proxied += 1;
      const upstream = httpRequest(req.url!, { method: req.method, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers); answer.pipe(res);
      });
      req.pipe(upstream);
    });
    proxy.on("connect", (req, socket, head) => {
      proxied += 1;
      const [host, port] = String(req.url).split(":");
      const upstream = netConnect(Number(port), host, () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head); upstream.pipe(socket); socket.pipe(upstream);
      });
      upstream.on("error", () => socket.destroy());
    });
    servers.push(proxy);
    await grantNetworkProfile({ mode: "http_proxy", proxyUrl: await listen(proxy), noProxy: null });
    await seedCritiqueCandidate(db.pool);
    await expectRedirectRefused();
    expect(proxied).toBe(1);
  });

  it("through a network profile's proxy bypass", async () => {
    if (!db.available) return;
    await grantNetworkProfile({ mode: "http_proxy", proxyUrl: "http://127.0.0.1:9", noProxy: "127.0.0.1" });
    await seedCritiqueCandidate(db.pool);
    await expectRedirectRefused();
  });
});

describe("a proxied route is an external destination, by the transport's own NO_PROXY decision (synthetic CONNECT proxy)", () => {
  let servers: Server[] = [];
  let providerHits: string[] = [], elsewhereHits: string[] = [], proxied = 0;
  let proxyUrl = "", archiveId = "";

  /** A loopback server answering every request with the passing critique. */
  async function answering(hits: string[]): Promise<string> {
    const reply = passing();
    const body = await reply.text(), headers = Object.fromEntries(reply.headers.entries());
    const server = createServer((req, res) => {
      let text = ""; req.on("data", (c) => { text += c; });
      req.on("end", () => { hits.push(text); res.writeHead(200, headers); res.end(body); });
    });
    servers.push(server);
    return listen(server);
  }

  beforeEach(async () => {
    if (!db.available) return;
    __setProviderHttpClientForTests(null);
    providerHits = []; elsewhereHits = []; proxied = 0;
    const providerUrl = await answering(providerHits);
    // Wherever the proxy's own network takes the request: here, another loopback server.
    const elsewhere = new URL(await answering(elsewhereHits));
    const proxy = createServer((req, res) => {
      proxied += 1;
      const target = new URL(req.url!);
      const upstream = httpRequest({ host: elsewhere.hostname, port: elsewhere.port, path: target.pathname, method: req.method, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers); answer.pipe(res);
      });
      req.pipe(upstream);
    });
    proxy.on("connect", (_req, socket, head) => {
      // The proxy, not the requested authority, decides where the tunnel goes.
      proxied += 1;
      const upstream = netConnect(Number(elsewhere.port), elsewhere.hostname, () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head); upstream.pipe(socket); socket.pipe(upstream);
      });
      upstream.on("error", () => socket.destroy());
    });
    servers.push(proxy);
    proxyUrl = await listen(proxy);
    await makeProviderLocal(db.pool, `${providerUrl}/v1`);
    ({ archiveId } = await seedCritiqueCandidate(db.pool));
    // The Archive's Source admits only a trusted local model; the Space itself admits external egress.
    await nameLocalOnlySource(db.pool, archiveId);
    const { updateSpaceRetrievalSettings } = await import("../src/modules/retrieval/settings.js");
    await updateSpaceRetrievalSettings(db.pool, SPACE, { external_egress_enabled: true }, { actorUserId: OWNER });
  });

  afterEach(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    servers = [];
  });

  it("refuses a local-only Archive over a proxy the Provider's address is not exempted from: nothing reaches any server", async () => {
    if (!db.available) return;
    await grantNetworkProfile({ mode: "http_proxy", proxyUrl, noProxy: "localhost,.internal" });
    const runId = await queueCritiqueAs(db.pool, PEER);
    await expect(perform(runId)).resolves.toMatchObject({ status: "failed", error_code: "provider_send_refused" });
    expect([proxied, providerHits.length, elsewhereHits.length]).toEqual([0, 0, 0]);
    expect(await runOutcome(runId)).toEqual({ status: "failed", code: "provider_send_refused" });
  });

  it("sends a local-only Archive over the NO_PROXY bypass, the route the transport actually takes: directly to the Provider", async () => {
    if (!db.available) return;
    await grantNetworkProfile({ mode: "http_proxy", proxyUrl, noProxy: "localhost,127.0.0.1" });
    const runId = await queueCritiqueAs(db.pool, PEER);
    await perform(runId);
    expect(proxied).toBe(0);
    expect(providerHits).toHaveLength(1);
    expect(providerHits[0]).toContain(ARCHIVE_MARKER);
    expect(elsewhereHits).toEqual([]);
    expect((await runOutcome(runId)).status).toBe("succeeded");
  });

  it("admits a proxied send only as external: the proxy, not the loopback URL, decides where the Archive goes", async () => {
    if (!db.available) return;
    await db.pool.query(`UPDATE source_connections SET policy_json=jsonb_set(policy_json,'{source_egress_class}','"external_provider_allowed"'),
      consent_json=consent_json || '{"allow_external_model_egress":true}'::jsonb WHERE id=$1`, [CONNECTION]);
    await grantNetworkProfile({ mode: "http_proxy", proxyUrl, noProxy: null });
    const runId = await queueCritiqueAs(db.pool, PEER);
    await perform(runId);
    expect(proxied).toBe(1);
    expect(providerHits).toEqual([]);
    expect(elsewhereHits).toHaveLength(1);
    expect(elsewhereHits[0]).toContain(ARCHIVE_MARKER);
  });
});

describe("a refused critique send keeps its stable code: no network retry, no fallback, no key marked", () => {
  it("refused at its send, it is checked once, sends nothing and fails the Run as provider_send_refused", async () => {
    if (!db.available) return;
    const fallback = await seedTestModelProvider(db.pool, { space: SPACE, owner: OWNER, config: CONFIG });
    await db.pool.query(`UPDATE model_providers SET config_json=jsonb_build_object('fallback_provider_ids', jsonb_build_array($2::text)) WHERE id=$1`, [PROVIDER, fallback]);
    // Only the send's own admission sees this change (the attempt gate does not compare the
    // resolved target), so any retry would start another attempt and be recorded below.
    await grantNetworkProfile({ mode: "http_proxy", proxyUrl: "http://127.0.0.1:9", noProxy: "*" });
    const runId = await queued();
    interceptProviderWindows(CONFIG, { afterTarget: () => db.pool.query(`UPDATE network_profiles SET proxy_url='http://127.0.0.2:9'`) });
    await perform(runId);
    expect(sent).toEqual([]);
    expect(await runOutcome(runId)).toEqual({ status: "failed", code: "provider_send_refused" });
    // One attempt, on the queued Provider only: no same-key or network retry, no next Provider.
    const deliveries = (await db.pool.query<{ provider_id: string }>(`SELECT provider_id FROM provider_task_deliveries`)).rows;
    expect(deliveries).toEqual([{ provider_id: PROVIDER }]);
    const keys = (await db.pool.query<{ failures: number; failure_class: string | null }>(
      `SELECT failure_count::int AS failures, last_failure_class AS failure_class FROM model_provider_credentials WHERE provider_id=$1`, [PROVIDER],
    )).rows;
    expect(keys.length).toBeGreaterThan(0);
    expect(keys).toEqual(keys.map(() => ({ failures: 0, failure_class: null })));
  });
});

describe("the final send admission holds the Job claim and the Run's sendable state", () => {
  it.each([
    ["the Job is cancelled", (runId: string) => cancelWorkerJob(runId), "cancelled"],
    ["another worker reclaimed the Job", (runId: string) => reclaimWorkerJob(runId), "running"],
    // The canceller ends a cancelling ProviderTask Run; an exhausted Job may fail it first.
    ["the Run is being cancelled", (runId: string) => new PgRunRepository(db.pool).markRunCancelling({ run_id: runId, space_id: SPACE, requested_at: new Date().toISOString() }), null],
  ])("sends nothing once %s after the attempt started and before its admission", async (_label, revoke, status) => {
    if (!db.available) return;
    const runId = await queued();
    interceptProviderWindows(CONFIG, { afterAttemptCommit: (attempt) => attempt === 1 ? revoke(runId) : Promise.resolve() });
    // A worker that lost its claim settles nothing; its attempt reports a retryable failure.
    await perform(runId).catch(() => undefined);
    expect(sent).toEqual([]);
    // This worker wrote no success and no refusal: the cancel, the reclaim's owner or the canceller settles the Run.
    const outcome = await runOutcome(runId);
    expect(outcome.status).not.toBe("succeeded");
    expect(outcome.code).not.toBe("provider_send_refused");
    if (status) expect(outcome.status).toBe(status);
  });

  it.each([
    ["a cancel", (runId: string) => cancelWorkerJob(runId)],
    ["a reclaim", (runId: string) => reclaimWorkerJob(runId)],
    ["a revocation", () => revokePeer()],
  ])("after its admission committed, %s does not retract the admitted send; the retry's admission refuses", async (_label, revoke) => {
    if (!db.available) return;
    const runId = await queued();
    // The captured fetch is the moment after the admission commit: the writer is not blocked by it.
    onSend = async (index) => {
      if (index === 0) { await revoke(runId); return new Response("{}", { status: 500 }); }
      return null;
    };
    await perform(runId).catch(() => undefined);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(ARCHIVE_MARKER);
    expect((await runOutcome(runId)).status).not.toBe("succeeded");
  });

  it("two transactions: a cancel arriving during an open admission waits for its commit, then the next admission refuses", async () => {
    if (!db.available) return;
    const { run, job } = await runningCritique();
    const admission = await db.pool.connect();
    try {
      await admission.query("BEGIN");
      await admitResearchCritiqueSend(admission, run, job, target);
      let cancelled: boolean | null = null;
      const cancel = new PgJobQueueRepository(db.pool, settleRunBehindJob).cancelJob(job.job_id, null).then((done) => { cancelled = done; });
      await untilBlocked();
      expect(cancelled).toBeNull();
      await admission.query("COMMIT");
      await cancel;
      expect(cancelled).toBe(true);
    } finally {
      admission.release();
    }
    const next = db.pool.connect();
    const client = await next;
    try {
      await client.query("BEGIN");
      await expect(admitResearchCritiqueSend(client, run, job, target)).rejects.toMatchObject({ code: "run_not_sendable" });
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("two transactions: a reclaim that commits first makes the admission refuse with the lost claim", async () => {
    if (!db.available) return;
    const { run, job } = await runningCritique();
    await db.pool.query(`UPDATE jobs SET claimed_by='other-worker', attempts=2 WHERE id=$1`, [job.job_id]);
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await expect(admitResearchCritiqueSend(client, run, job, target)).rejects.toBeInstanceOf(JobEffectLeaseLost);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("two transactions: the formal Provider delete writer and the gate's Provider/grant lock do not wait on each other", async () => {
    if (!db.available) return;
    const writer = await db.pool.connect(), reader = await db.pool.connect();
    let releaseGrantWrite!: () => void;
    const grantWriteHeld = new Promise<void>((resolve) => { releaseGrantWrite = resolve; });
    let providerWritten!: () => void;
    const providerWrite = new Promise<void>((resolve) => { providerWritten = resolve; });
    // The formal writer, paused between its Provider write and its grant write.
    const paused = composeDatabaseReadPort({
      query: async (text: string, params?: unknown[]) => {
        if (/UPDATE model_provider_space_grants/.test(text)) { providerWritten(); await grantWriteHeld; }
        return writer.query(text, params);
      },
    } as unknown as PoolClient);
    try {
      await writer.query("BEGIN");
      await reader.query("BEGIN");
      const deleted = providerCommandStoreIn(CONFIG, paused).deleteProvider(SPACE, OWNER, PROVIDER);
      await Promise.race([providerWrite, deleted]);
      const locked = lockGrantedProviderInfo(reader, SPACE, PROVIDER);
      await untilBlocked();
      releaseGrantWrite();
      await deleted;
      await writer.query("COMMIT");
      // The gate waited for the writer as a whole and sees the Provider withdrawn.
      expect(await locked).toBeNull();
      await reader.query("COMMIT");
    } finally {
      releaseGrantWrite();
      await writer.query("ROLLBACK").catch(() => undefined);
      await reader.query("ROLLBACK").catch(() => undefined);
      writer.release(); reader.release();
    }
  });

  it("two transactions: the formal Provider delete writer and the Run destination's locked Provider read (loadRunProvider) do not wait on each other", async () => {
    if (!db.available) return;
    const writer = await db.pool.connect(), reader = await db.pool.connect();
    let releaseGrantWrite!: () => void;
    const grantWriteHeld = new Promise<void>((resolve) => { releaseGrantWrite = resolve; });
    let providerWritten!: () => void;
    const providerWrite = new Promise<void>((resolve) => { providerWritten = resolve; });
    // The formal writer, paused between its Provider write and its grant write.
    const paused = composeDatabaseReadPort({
      query: async (text: string, params?: unknown[]) => {
        if (/UPDATE model_provider_space_grants/.test(text)) { providerWritten(); await grantWriteHeld; }
        return writer.query(text, params);
      },
    } as unknown as PoolClient);
    try {
      await writer.query("BEGIN");
      await reader.query("BEGIN");
      const deleted = providerCommandStoreIn(CONFIG, paused).deleteProvider(SPACE, OWNER, PROVIDER);
      await Promise.race([providerWrite, deleted]);
      // Its Provider row, then its grant, by separate statements: a join's `FOR SHARE OF` could take the grant first.
      const locked = loadRunProvider(reader, SPACE, PROVIDER, { lock: true });
      await untilBlocked();
      releaseGrantWrite();
      await deleted;
      await writer.query("COMMIT");
      // The read waited for the writer as a whole and sees the Provider withdrawn.
      expect(await locked).toBeNull();
      await reader.query("COMMIT");
    } finally {
      releaseGrantWrite();
      await writer.query("ROLLBACK").catch(() => undefined);
      await reader.query("ROLLBACK").catch(() => undefined);
      writer.release(); reader.release();
    }
  });
});

describe("the Job retries only what a retry can change: refusals fail at once, ownership exits and undecided gates keep their cause", () => {
  /**
   * The production store whose critique attempt gate fails once, at its first statement, with `fault`:
   * the error a gate throws when the database or the Job claim fails it, not when it refuses.
   */
  function failAttemptGateOnce(fault: unknown): void {
    const real = resolveProviderCommandStore(CONFIG);
    let thrown = false;
    const faulty = (db: Queryable): Queryable => composeDatabaseReadPort({
      query: (async (text: string, params?: unknown[]) => {
        if (!thrown && /pg_advisory_xact_lock_shared/.test(text)) { thrown = true; throw fault; }
        return db.query(text, params);
      }) as Queryable["query"],
    });
    __setProviderCommandStoreForTests(new Proxy(real, {
      get(target, prop) {
        if (prop === "beginProviderTaskAttempt") {
          return (input: Parameters<NonNullable<ProviderCommandStore["beginProviderTaskAttempt"]>>[0]) => target.beginProviderTaskAttempt!({
            ...input, ...(input.on_started ? { on_started: (db: Queryable, refs: Parameters<NonNullable<typeof input.on_started>>[1]) => input.on_started!(faulty(db), refs) } : {}),
          });
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }));
  }

  it("an attempt gate's refusal fails the Run on the first of three attempts and sends nothing", async () => {
    if (!db.available) return;
    const runId = await queued();
    await revokePeer();
    await expect(perform(runId)).resolves.toMatchObject({ run_id: runId, status: "failed", error_code: "provider_send_refused" });
    expect(sent).toEqual([]);
    expect(await runOutcome(runId)).toEqual({ status: "failed", code: "provider_send_refused" });
  });

  it("a database error in the attempt gate is no refusal: the attempt rolls back, the Job retries, the next attempt sends", async () => {
    if (!db.available) return;
    const runId = await queued();
    const { DatabaseError } = await import("pg");
    const deadlock = Object.assign(new DatabaseError("deadlock detected", 0, "error"), { code: "40P01" });
    failAttemptGateOnce(deadlock);
    await expect(perform(runId)).rejects.toThrow("deadlock detected");
    expect(sent).toEqual([]);
    // Nothing was decided: the Run is still queued, with no refusal recorded.
    expect(await runOutcome(runId)).toEqual({ status: "queued", code: null });
    await perform(runId, 2);
    expect(sent).toHaveLength(1);
    expect((await runOutcome(runId)).status).toBe("succeeded");
  });

  it("a lost Job claim at the attempt gate keeps its meaning: nothing is settled by this worker", async () => {
    if (!db.available) return;
    const runId = await queued();
    failAttemptGateOnce(new JobEffectLeaseLost("Daily report has already attempted its provider call; outcome may be unknown"));
    await expect(perform(runId, 3)).rejects.toBeInstanceOf(JobEffectLeaseLost);
    expect(sent).toEqual([]);
    expect(await runOutcome(runId)).toEqual({ status: "queued", code: null });
  });

  it("the last of three attempts finding the Run being cancelled leaves it to its canceller: no job_exhausted over the cancellation", async () => {
    if (!db.available) return;
    const runId = await queued();
    interceptProviderWindows(CONFIG, {
      afterAttemptCommit: (attempt) => attempt === 1
        ? new PgRunRepository(db.pool).markRunCancelling({ run_id: runId, space_id: SPACE, requested_at: new Date().toISOString() })
        : Promise.resolve(),
    });
    await expect(perform(runId, 3)).resolves.toMatchObject({ run_id: runId, status: "cancelling", error_code: "run_not_sendable", skipped: true });
    expect(sent).toEqual([]);
    // The cancel's own request code stays; no worker failure is written over it.
    expect(await runOutcome(runId)).toEqual({ status: "cancelling", code: "run_cancel_requested" });
  });

  it("a database error in the attempt gate is retried by the production worker on the same Job row, which then sends once", async () => {
    if (!db.available) return;
    const runId = await queued();
    const { DatabaseError } = await import("pg");
    failAttemptGateOnce(Object.assign(new DatabaseError("deadlock detected", 0, "error"), { code: "40P01" }));
    const worker = `test-worker-${randomUUID()}`;
    const first = await performQueuedProviderTaskJob(db.pool, CONFIG, runId, worker);
    expect(first).toMatchObject({ status: "failed" });
    expect(sent).toEqual([]);
    const job = (await db.pool.query<{ id: string; status: string; attempts: number; dispatch: string | null; effect: string | null }>(
      `SELECT id,status,attempts,result_json->>'source_dispatch' AS dispatch,result_json->>'effect_started' AS effect
         FROM jobs WHERE job_type='provider_task_run' AND payload_json->>'run_id'=$1`, [runId],
    )).rows;
    // The same Job row went back to the queue for its next attempt: no start fence, no effect, nothing decided.
    expect(job).toEqual([{ id: expect.any(String), status: "pending", attempts: 1, dispatch: null, effect: null }]);
    expect(await runOutcome(runId)).toEqual({ status: "queued", code: null });
    // Due (past the worker's clock): the retry is that row, claimed again by the production worker.
    await db.pool.query("UPDATE jobs SET scheduled_at=now() - interval '1 minute' WHERE id=$1", [job[0]!.id]);
    await performQueuedProviderTaskJob(db.pool, CONFIG, runId, worker);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM jobs WHERE job_type='provider_task_run' AND payload_json->>'run_id'=$1", [runId])).rows[0]).toEqual({ n: 1 });
    expect(sent).toHaveLength(1);
    expect((await runOutcome(runId)).status).toBe("succeeded");
  });
});

describe("a worker's failure terminal takes Run then Job (the canceller's order) and never fails a cancelling Run", () => {
  async function claimed(runId: string) {
    const job = {
      job_id: randomUUID(), space_id: SPACE, user_id: PEER, job_type: "provider_task_run", attempts: 3, max_attempts: 3,
      worker_id: "test-worker", payload: { run_id: runId },
    };
    await db.pool.query(
      `INSERT INTO jobs (id,space_id,user_id,job_type,status,priority,payload_json,attempts,max_attempts,claimed_by,claimed_at,started_at,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'running',0,$5::jsonb,3,3,'test-worker',now(),now(),now(),now())`,
      [job.job_id, SPACE, PEER, job.job_type, JSON.stringify(job.payload)],
    );
    return job;
  }

  it("waits behind a queue cancel holding the Run, then finds its claim gone: no deadlock, the cancel stands", async () => {
    if (!db.available) return;
    const runId = await queued();
    const job = await claimed(runId);
    const canceller = await db.pool.connect();
    try {
      await canceller.query("BEGIN");
      await canceller.query("SET LOCAL lock_timeout = '5s'");
      // `cancelJob`: the backing Run first (`lockBackingRun`) ...
      await canceller.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE", [runId]);
      const failing = failBoundedProviderTaskRunUnderClaim(db.pool, SPACE, runId, { code: "job_exhausted", message: "exhausted" }, job)
        .then(() => null, (error: unknown) => error);
      await untilBlocked();
      // ... then the Job row. A failure that had locked the Job first would deadlock here.
      await canceller.query("UPDATE jobs SET status='cancelled', completed_at=now(), updated_at=now() WHERE id=$1", [job.job_id]);
      await canceller.query(
        "UPDATE runs SET status='cancelled', ended_at=now(), error_json=jsonb_build_object('error_code','run_cancelled') WHERE id=$1", [runId]);
      await canceller.query("COMMIT");
      expect(await failing).toBeInstanceOf(JobEffectLeaseLost);
      expect(await runOutcome(runId)).toEqual({ status: "cancelled", code: "run_cancelled" });
    } finally {
      await canceller.query("ROLLBACK").catch(() => undefined);
      canceller.release();
    }
  });

  it("with its claim intact, leaves a Run cancelled meanwhile to its canceller instead of writing failed", async () => {
    if (!db.available) return;
    const runId = await queued();
    const job = await claimed(runId);
    await new PgRunRepository(db.pool).markRunCancelling({ run_id: runId, space_id: SPACE, requested_at: new Date().toISOString() });
    await failBoundedProviderTaskRunUnderClaim(db.pool, SPACE, runId, { code: "job_exhausted", message: "exhausted" }, job);
    expect(await runOutcome(runId)).toEqual({ status: "cancelling", code: "run_cancel_requested" });
  });

  it("with its claim intact, fails a Run still in flight", async () => {
    if (!db.available) return;
    const runId = await queued();
    await failBoundedProviderTaskRunUnderClaim(db.pool, SPACE, runId, { code: "job_exhausted", message: "exhausted" }, await claimed(runId));
    expect(await runOutcome(runId)).toEqual({ status: "failed", code: "job_exhausted" });
  });
});

describe("the send gate re-compares the same-id network profile the call resolved", () => {
  it("sends through an unchanged profile", async () => {
    if (!db.available) return;
    await grantNetworkProfile({ mode: "http_proxy", proxyUrl: "http://127.0.0.1:9", noProxy: "*" });
    const runId = await queued();
    await perform(runId);
    expect(sent).toHaveLength(1);
    expect((await runOutcome(runId)).status).toBe("succeeded");
  });

  it.each([
    ["its proxy address changes", "UPDATE network_profiles SET proxy_url='http://127.0.0.2:9'"],
    ["its bypass list changes", "UPDATE network_profiles SET no_proxy=NULL"],
    ["it is disabled", "UPDATE network_profiles SET enabled=false"],
    ["it switches to direct", "UPDATE network_profiles SET mode='direct', proxy_url=NULL"],
  ])("refuses when, after the call resolved its target, %s", async (_label, change) => {
    if (!db.available) return;
    await grantNetworkProfile({ mode: "http_proxy", proxyUrl: "http://127.0.0.1:9", noProxy: "*" });
    const runId = await queued();
    interceptProviderWindows(CONFIG, { afterTarget: () => db.pool.query(change) });
    await perform(runId);
    expect(sent).toEqual([]);
    expect(await runOutcome(runId)).toEqual({ status: "failed", code: "provider_send_refused" });
  });

  it("two transactions: the formal profile writer waits for an open admission that holds the profile", async () => {
    if (!db.available) return;
    const profileId = await grantNetworkProfile({ mode: "http_proxy", proxyUrl: "http://127.0.0.1:9", noProxy: "*" });
    const { run, job } = await runningCritique();
    const admission = await db.pool.connect(), writer = await db.pool.connect();
    try {
      await admission.query("BEGIN");
      const digest = (await import("../src/modules/networkProfiles/index.js")).networkProfileDigest({
        id: profileId, mode: "http_proxy", proxy_url: "http://127.0.0.1:9", no_proxy: "*", enabled: true,
      });
      await admitResearchCritiqueSend(admission, run, job, { ...target, network_profile_id: profileId, network_profile_digest: digest });
      await writer.query("BEGIN");
      let written = false;
      const update = networkProfileRepositoryIn(writer).update(SPACE, profileId, { proxy_url: "http://127.0.0.2:9" }).then(() => { written = true; });
      await untilBlocked();
      expect(written).toBe(false);
      await admission.query("COMMIT");
      await update;
      await writer.query("COMMIT");
      expect(written).toBe(true);
    } finally {
      await admission.query("ROLLBACK").catch(() => undefined);
      await writer.query("ROLLBACK").catch(() => undefined);
      admission.release(); writer.release();
    }
  });
});

describe("the formal network profile delete and an open send admission take Provider, grant and profile in one order", () => {
  it("two transactions: a delete arriving between the admission's grant and profile locks waits for its commit, and the next admission refuses", async () => {
    if (!db.available) return;
    const profileId = await grantNetworkProfile({ mode: "http_proxy", proxyUrl: "http://127.0.0.1:9", noProxy: "*" });
    const { run, job } = await runningCritique();
    const { networkProfileDigest } = await import("../src/modules/networkProfiles/index.js");
    const resolved = { ...target, network_profile_id: profileId, network_profile_digest: networkProfileDigest({ id: profileId, mode: "http_proxy", proxy_url: "http://127.0.0.1:9", no_proxy: "*", enabled: true }) };
    const admission = await db.pool.connect(), writer = await db.pool.connect();
    let releaseProfileLock!: () => void;
    const profileLockHeld = new Promise<void>((resolve) => { releaseProfileLock = resolve; });
    let grantLocked!: () => void;
    const grantLock = new Promise<void>((resolve) => { grantLocked = resolve; });
    // The admission, paused after its Provider and grant locks, right before it locks the profile.
    const paused = composeDatabaseReadPort({
      query: async (text: string, params?: unknown[]) => {
        // The grant query also mentions network_profiles in a subquery.
        if (/^\s*FROM network_profiles\s*$/m.test(text)) { grantLocked(); await profileLockHeld; }
        return admission.query(text, params);
      },
    } as unknown as PoolClient);
    try {
      await admission.query("BEGIN");
      const admitted = admitResearchCritiqueSend(paused, run, job, resolved);
      await Promise.race([grantLock, admitted]);
      await writer.query("BEGIN");
      let deleted = false;
      // Its foreign keys null the grant's profile: it waits on the grant the admission holds, never
      // holding the profile the admission is about to lock.
      const deleting = networkProfileRepositoryIn(writer).delete(SPACE, profileId).then(() => { deleted = true; });
      await untilBlocked();
      expect(deleted).toBe(false);
      releaseProfileLock();
      await admitted;
      await admission.query("COMMIT");
      await deleting;
      await writer.query("COMMIT");
      expect(deleted).toBe(true);
    } finally {
      releaseProfileLock();
      await admission.query("ROLLBACK").catch(() => undefined);
      await writer.query("ROLLBACK").catch(() => undefined);
      admission.release(); writer.release();
    }
    expect((await db.pool.query(`SELECT network_profile_id FROM model_provider_space_grants WHERE provider_id=$1`, [PROVIDER])).rows).toEqual([{ network_profile_id: null }]);
    const next = await db.pool.connect();
    try {
      await next.query("BEGIN");
      await expect(admitResearchCritiqueSend(next, run, job, resolved)).rejects.toMatchObject({ statusCode: 409 });
      await next.query("ROLLBACK");
    } finally {
      next.release();
    }
  });

  it("two transactions: an admission arriving while a delete holds the profile waits for it, then refuses", async () => {
    if (!db.available) return;
    const profileId = await grantNetworkProfile({ mode: "http_proxy", proxyUrl: "http://127.0.0.1:9", noProxy: "*" });
    const { run, job } = await runningCritique();
    const { networkProfileDigest } = await import("../src/modules/networkProfiles/index.js");
    const resolved = { ...target, network_profile_id: profileId, network_profile_digest: networkProfileDigest({ id: profileId, mode: "http_proxy", proxy_url: "http://127.0.0.1:9", no_proxy: "*", enabled: true }) };
    const admission = await db.pool.connect(), writer = await db.pool.connect();
    try {
      await writer.query("BEGIN");
      await networkProfileRepositoryIn(writer).delete(SPACE, profileId);
      await admission.query("BEGIN");
      let settled = false;
      const admitted = admitResearchCritiqueSend(admission, run, job, resolved).finally(() => { settled = true; });
      admitted.catch(() => undefined);
      await untilBlocked();
      expect(settled).toBe(false);
      await writer.query("COMMIT");
      await expect(admitted).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      await admission.query("ROLLBACK").catch(() => undefined);
      await writer.query("ROLLBACK").catch(() => undefined);
      admission.release(); writer.release();
    }
  });
});

describe("the formal profile delete and an attach to a grant share one serialization; a send beside them never cycles", () => {
  it("attach → delete → send interleaved: an attach after the delete's scan waits, is refused once the profile is gone, and the send commits", async () => {
    if (!db.available) return;
    // The profile exists but no grant names it yet; the critique's send uses the direct route.
    const profileId = randomUUID();
    await db.pool.query(
      `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
       VALUES ($1,$2,'Late profile','http_proxy','http://127.0.0.1:9','*',true,now(),now())`, [profileId, SPACE]);
    const { run, job } = await runningCritique();
    // The test pool holds three connections; the admission takes its own, so the pool can still watch the locks.
    const { Client } = await import("pg");
    const admission = composeDatabaseReadPort(new Client({ connectionString: db.connectionUri }));
    await admission.connect();
    const deleter = await db.pool.connect(), attacher = await db.pool.connect();
    let releaseDelete!: () => void;
    const deleteHeld = new Promise<void>((resolve) => { releaseDelete = resolve; });
    let scanned!: () => void;
    const scanDone = new Promise<void>((resolve) => { scanned = resolve; });
    // The delete, paused after its scan of the rows naming the profile, right before the DELETE.
    const paused = composeDatabaseReadPort({
      query: async (text: string, params?: unknown[]) => {
        if (/DELETE FROM network_profiles/.test(text)) { scanned(); await deleteHeld; }
        return deleter.query(text, params);
      },
    } as unknown as PoolClient);
    try {
      await deleter.query("BEGIN");
      await deleter.query("SET LOCAL lock_timeout = '10s'");
      const deleting = networkProfileRepositoryIn(paused).delete(SPACE, profileId);
      await Promise.race([scanDone, deleting]);
      // The formal grant writer attaches the profile to the critique's grant: it waits for the delete,
      // instead of committing a reference the delete's scan did not lock.
      await attacher.query("BEGIN");
      let attachSettled = false;
      const attaching = providerCommandStoreIn(CONFIG, attacher).grantProviderToSpace(SPACE, OWNER, PROVIDER, { space_id: SPACE, network_profile_id: profileId })
        .finally(() => { attachSettled = true; });
      attaching.catch(() => undefined);
      await untilBlocked();
      expect(attachSettled).toBe(false);
      // The send's final admission meanwhile takes the Provider, its grant (no profile) and commits:
      // nothing it locks is held by the delete or the waiting attach.
      await admission.query("BEGIN");
      await admitResearchCritiqueSend(admission, run, job, target);
      await admission.query("COMMIT");
      releaseDelete();
      await deleting;
      await deleter.query("COMMIT");
      await expect(attaching).rejects.toThrow(/NetworkProfile .* not found/);
      await attacher.query("ROLLBACK");
    } finally {
      releaseDelete();
      for (const client of [deleter, attacher]) {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
      await admission.query("ROLLBACK").catch(() => undefined);
      await admission.end();
    }
    expect((await db.pool.query(`SELECT network_profile_id FROM model_provider_space_grants WHERE provider_id=$1`, [PROVIDER])).rows)
      .toEqual([{ network_profile_id: null }]);
    expect((await db.pool.query(`SELECT id FROM network_profiles WHERE id=$1`, [profileId])).rows).toEqual([]);
  });

  it("an attach committed before the delete is found by its scan: the delete waits behind a send holding that grant, then nulls it", async () => {
    if (!db.available) return;
    const profileId = randomUUID();
    await db.pool.query(
      `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
       VALUES ($1,$2,'Attached profile','http_proxy','http://127.0.0.1:9','*',true,now(),now())`, [profileId, SPACE]);
    const { run, job } = await runningCritique();
    await resolveProviderCommandStore(CONFIG).grantProviderToSpace(SPACE, OWNER, PROVIDER, { space_id: SPACE, network_profile_id: profileId });
    const { networkProfileDigest } = await import("../src/modules/networkProfiles/index.js");
    const resolved = { ...target, network_profile_id: profileId, network_profile_digest: networkProfileDigest({ id: profileId, mode: "http_proxy", proxy_url: "http://127.0.0.1:9", no_proxy: "*", enabled: true }) };
    const admission = await db.pool.connect(), writer = await db.pool.connect();
    try {
      await admission.query("BEGIN");
      await admitResearchCritiqueSend(admission, run, job, resolved);
      await writer.query("BEGIN");
      await writer.query("SET LOCAL lock_timeout = '10s'");
      let deleted = false;
      const deleting = networkProfileRepositoryIn(writer).delete(SPACE, profileId).then(() => { deleted = true; });
      await untilBlocked();
      expect(deleted).toBe(false);
      await admission.query("COMMIT");
      await deleting;
      await writer.query("COMMIT");
    } finally {
      await admission.query("ROLLBACK").catch(() => undefined);
      await writer.query("ROLLBACK").catch(() => undefined);
      admission.release(); writer.release();
    }
    expect((await db.pool.query(`SELECT network_profile_id FROM model_provider_space_grants WHERE provider_id=$1`, [PROVIDER])).rows)
      .toEqual([{ network_profile_id: null }]);
  });
});

describe("the formal Provider writers and the profile delete take the Provider, then the profile's reference key", () => {
  const actor = {
    principal: { kind: "user", id: OWNER }, on_behalf_of_user_id: OWNER, agent_id: null, run_id: null, origin: "manual",
    effective_origin: "manual", root_run_id: null, continuation_hops: 0, surface: "web", space_id: SPACE,
  } as unknown as OperationActor;
  /** The operation entry itself (admission, `operation.authorize`, execute, audit), on its own pool. */
  const operation = async (id: string, input: Record<string, unknown>) =>
    (await operationRuntime(CONFIG)).execute(id, input, actor, randomUUID(), randomUUID());
  const profile = async (name: string) => {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
       VALUES ($1,$2,$3,'http_proxy','http://127.0.0.1:9','*',true,now(),now())`, [id, SPACE, name]);
    return id;
  };
  /** The Provider (as its create writes it) and its grant both naming the profile. */
  const named = async (profileId: string) => {
    await db.pool.query("UPDATE model_providers SET network_profile_id=$2 WHERE id=$1", [PROVIDER, profileId]);
    await db.pool.query("UPDATE model_provider_space_grants SET network_profile_id=$2 WHERE provider_id=$1", [PROVIDER, profileId]);
  };
  const references = async () => ({
    provider: (await db.pool.query("SELECT network_profile_id FROM model_providers WHERE id=$1", [PROVIDER])).rows[0].network_profile_id,
    grant: (await db.pool.query("SELECT network_profile_id FROM model_provider_space_grants WHERE provider_id=$1 AND space_id=$2", [PROVIDER, SPACE])).rows[0].network_profile_id,
  });
  /** The formal profile delete on its own transaction, paused right after its first (or `after`-th) lock statement. */
  async function deleteHeldAfterFirstLock(profileId: string, after = 1) {
    const deleter = await db.pool.connect();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const firstLock = new Promise<void>((resolve) => { locked = resolve; });
    let statements = 0;
    const paused = composeDatabaseReadPort({
      query: async (text: string, params?: unknown[]) => {
        const result = await deleter.query(text, params);
        if (++statements === after) { locked(); await held; }
        return result;
      },
    } as unknown as PoolClient);
    await deleter.query("BEGIN");
    await deleter.query("SET LOCAL lock_timeout = '10s'");
    const deleting = networkProfileRepositoryIn(paused).delete(SPACE, profileId);
    deleting.catch(() => undefined);
    await Promise.race([firstLock, deleting]);
    return {
      release, deleting,
      async commit() { release(); await deleting; await deleter.query("COMMIT"); },
      async end() { release(); await deleter.query("ROLLBACK").catch(() => undefined); deleter.release(); },
    };
  }

  it("two transactions: provider.update keeping the profile its Provider and grant name waits for that profile's delete, then is refused; neither aborts", async () => {
    if (!db.available) return;
    const kept = await profile("Kept profile");
    await named(kept);
    const deletion = await deleteHeldAfterFirstLock(kept);
    try {
      // The delete holds the Provider naming the profile; the update's admission waits on that row before it
      // takes the profile's key (in the other order the two would each hold what the other waits for).
      const updating = operation("provider.update", { provider_id: PROVIDER, name: "Renamed", network_profile_id: kept });
      await untilBlocked();
      await deletion.commit();
      const response = await updating;
      expect(response.http_status, JSON.stringify(response)).toBe(422);
      expect(JSON.stringify(response)).toContain(`NetworkProfile '${kept}' not found`);
    } finally {
      await deletion.end();
    }
    expect(await references()).toEqual({ provider: null, grant: null });
    expect((await db.pool.query("SELECT name FROM model_providers WHERE id=$1", [PROVIDER])).rows[0].name).toBe("Test Provider");
  });

  it("two transactions: provider.grant.set switching from the profile being deleted to another waits, then attaches the other", async () => {
    if (!db.available) return;
    const leaving = await profile("Leaving profile"), next = await profile("Next profile");
    await named(leaving);
    const deletion = await deleteHeldAfterFirstLock(leaving);
    try {
      const switching = operation("provider.grant.set", { provider_id: PROVIDER, space_id: SPACE, network_profile_id: next });
      await untilBlocked();
      await deletion.commit();
      const response = await switching;
      expect(response.http_status, JSON.stringify(response)).toBe(200);
    } finally {
      await deletion.end();
    }
    expect(await references()).toEqual({ provider: null, grant: next });
    expect((await db.pool.query("SELECT id FROM network_profiles WHERE id=$1", [leaving])).rows).toEqual([]);
  });

  it("two transactions: provider.update making its Provider the default takes the profile's key before it clears another grant that names the profile", async () => {
    if (!db.available) return;
    const shared = await profile("Shared profile");
    // Another Provider's grant is this Space's default and names the profile; ours names nothing and is not the default.
    const other = randomUUID();
    await db.pool.query(
      `INSERT INTO model_providers (id,space_id,owner_user_id,name,provider_type,base_url,default_model,enabled,capabilities_json,config_json,created_at,updated_at)
       VALUES ($1,$2,$3,'Other Provider','openai','https://example.invalid/v1','test-model',true,'{}'::jsonb,'{}'::jsonb,now(),now())`, [other, SPACE, OWNER]);
    await db.pool.query("UPDATE model_provider_space_grants SET is_default=false WHERE provider_id=$1", [PROVIDER]);
    await db.pool.query(
      `INSERT INTO model_provider_space_grants (id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,network_profile_id,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$4,true,true,$5,now(),now())`, [randomUUID(), other, SPACE, OWNER, shared]);
    // The delete holds the profile's key (its Provider scan found none), before its grant scan.
    const deletion = await deleteHeldAfterFirstLock(shared, 2);
    try {
      const updating = operation("provider.update", { provider_id: PROVIDER, is_default: true, network_profile_id: shared });
      await untilBlocked();
      await deletion.commit();
      const response = await updating;
      expect(response.http_status, JSON.stringify(response)).toBe(422);
    } finally {
      await deletion.end();
    }
    expect((await db.pool.query("SELECT network_profile_id, is_default FROM model_provider_space_grants WHERE provider_id=$1", [other])).rows)
      .toEqual([{ network_profile_id: null, is_default: true }]);
  });

  it("two transactions: a delete arriving while provider.update holds the Provider and the profile's key waits for its commit, then nulls the reference", async () => {
    if (!db.available) return;
    const kept = await profile("Attached profile");
    await named(kept);
    // A row lock on the grant pauses the update after its admission (Provider, then the profile's key), at its grant write.
    const blocker = await db.pool.connect();
    let deleter: PoolClient | null = null;
    let updating: ReturnType<typeof operation> | null = null, deleting: Promise<void> | null = null;
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM model_provider_space_grants WHERE provider_id=$1 FOR UPDATE", [PROVIDER]);
      const blockerPid = await backendPid(blocker);
      let updateOutcome: string | null = null;
      updating = operation("provider.update", { provider_id: PROVIDER, name: "Renamed", network_profile_id: kept });
      updating.then((response) => { updateOutcome = `provider.update returned ${JSON.stringify(response)}`; },
        (error: unknown) => { updateOutcome = `provider.update threw ${String(error)}`; });
      // The update, alone, waits on the grant holder.
      const updaterPid = await untilBlockedOnlyBy(blockerPid, null, () => updateOutcome);
      const client = deleter = await db.pool.connect();
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '10s'");
      const deleterPid = await backendPid(client);
      let deleteOutcome: string | null = null;
      deleting = networkProfileRepositoryIn(client).delete(SPACE, kept);
      deleting.then(() => { deleteOutcome = "the profile delete finished"; },
        (error: unknown) => { deleteOutcome = `the profile delete threw ${String(error)}`; });
      // The delete waits on the update's admission, and the update still on the grant holder: delete → update → holder.
      await untilBlockedOnlyBy(updaterPid, deleterPid, () => deleteOutcome ?? updateOutcome);
      expect(await blockersOf(updaterPid)).toEqual([blockerPid]);
      // It waits at its first lock, the Providers naming the profile, not at the profile's reference key the update
      // also holds (taken in that order, the chain of backends would be the same).
      expect(await waitingStatementOf(deleterPid)).toMatch(/^Lock: SELECT id FROM model_providers WHERE network_profile_id = \$1 ORDER BY id FOR NO KEY UPDATE$/);
      expect({ deleteOutcome, updateOutcome }).toEqual({ deleteOutcome: null, updateOutcome: null });
      await blocker.query("COMMIT");
      const response = await updating;
      expect(response.http_status, JSON.stringify(response)).toBe(200);
      await deleting;
      await client.query("COMMIT");
    } finally {
      // Free the blocker first, then let the update and the delete end before the deleter's transaction does, so no
      // statement of the delete runs after its ROLLBACK. A connection whose ROLLBACK fails is destroyed, not returned.
      await rollBackAndRelease(blocker);
      await Promise.allSettled([updating, deleting]);
      if (deleter) await rollBackAndRelease(deleter);
    }
    expect(await references()).toEqual({ provider: null, grant: null });
    expect((await db.pool.query("SELECT name FROM model_providers WHERE id=$1", [PROVIDER])).rows[0].name).toBe("Renamed");
  });

  it("two transactions: provider.update and provider.grant.set making the same Provider the default queue on its row at admission, neither aborting", async () => {
    if (!db.available) return;
    await db.pool.query("UPDATE model_provider_space_grants SET is_default=false WHERE provider_id=$1", [PROVIDER]);
    // Another transaction holds the Space's default switch, so each formal entry reaches it while the other is admitted.
    const holder = await db.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`model-provider-default:${SPACE}`]);
      // The update is admitted (the Provider for write, its profiles) and waits for the Space's switch; the grant set
      // then waits on the Provider at its own admission. With a share at admission, the grant set would hold the
      // Provider while waiting for the switch the update holds while it waits to write the Provider: a deadlock.
      const updating = operation("provider.update", { provider_id: PROVIDER, is_default: true, name: "Renamed default" });
      await untilBlocked();
      const granting = operation("provider.grant.set", { provider_id: PROVIDER, space_id: SPACE, is_default: true });
      await untilBlocked(2);
      await holder.query("COMMIT");
      const responses = await Promise.all([updating, granting]);
      for (const response of responses) expect(response.http_status, JSON.stringify(response)).toBe(200);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
    expect((await db.pool.query("SELECT provider_id FROM model_provider_space_grants WHERE space_id=$1 AND is_default", [SPACE])).rows)
      .toEqual([{ provider_id: PROVIDER }]);
    expect((await db.pool.query("SELECT name FROM model_providers WHERE id=$1", [PROVIDER])).rows[0].name).toBe("Renamed default");
  });

  it("two transactions: default switches of one Space — grant set, update and create — run one after another, leaving one default and neither aborting", async () => {
    if (!db.available) return;
    // PROVIDER's grant is the Space's default; two other Providers of the owner, each with a grant that is not.
    const provider = async (name: string) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO model_providers (id,space_id,owner_user_id,name,provider_type,base_url,default_model,enabled,capabilities_json,config_json,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'openai','https://example.invalid/v1','test-model',true,'{}'::jsonb,'{}'::jsonb,now(),now())`, [id, SPACE, OWNER, name]);
      await db.pool.query(
        `INSERT INTO model_provider_space_grants (id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$4,true,false,now(),now())`, [randomUUID(), id, SPACE, OWNER]);
      return id;
    };
    const granted = await provider("Granted default"), updated = await provider("Updated default");
    // A grant set making one the default, on its own transaction, holds its switch uncommitted.
    const holder = await db.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SET LOCAL lock_timeout = '10s'");
      await providerCommandStoreIn(CONFIG, holder).grantProviderToSpace(SPACE, OWNER, granted, { space_id: SPACE, is_default: true });
      // Meanwhile the formal update and create each make another Provider the default: both wait for the switch
      // before them (with only row locks each would wait on the old default's row, skip it once cleared, and miss
      // the default the other committed).
      const updating = operation("provider.update", { provider_id: updated, is_default: true });
      const creating = operation("provider.create", {
        name: "Created default", provider_type: "openai", base_url: "https://example.invalid/v1", default_model: "test-model", api_key: "test-created-key", is_default: true,
      });
      await untilBlocked();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await holder.query("COMMIT");
      const responses = await Promise.all([updating, creating]);
      for (const response of responses) expect(response.http_status, JSON.stringify(response)).toBeLessThan(300);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
    const defaults = (await db.pool.query<{ provider_id: string }>(
      "SELECT provider_id FROM model_provider_space_grants WHERE space_id=$1 AND is_default", [SPACE])).rows;
    expect(defaults).toHaveLength(1);
    // The held switch committed first; the last of the two that waited for it is the default.
    expect([granted, PROVIDER]).not.toContain(defaults[0]!.provider_id);
  });
});

/** A critique Run its attempt started (`running`) and the `provider_task_run` Job the test worker holds for it. */
async function runningCritique() {
  const runId = await queued();
  // A first attempt that the provider answers 500 leaves the Run running for the Job's retry.
  onSend = async () => new Response("{}", { status: 500 });
  await expect(perform(runId, 1, 2)).rejects.toThrow();
  onSend = null;
  expect((await runOutcome(runId)).status).toBe("running");
  const job = {
    job_id: randomUUID(), space_id: SPACE, user_id: PEER, job_type: "provider_task_run", attempts: 1, max_attempts: 1,
    worker_id: "test-worker", payload: { run_id: runId },
  };
  await db.pool.query(
    `INSERT INTO jobs (id,space_id,user_id,job_type,status,priority,payload_json,attempts,max_attempts,claimed_by,claimed_at,started_at,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'running',0,$5::jsonb,1,1,'test-worker',now(),now(),now(),now())`,
    [job.job_id, SPACE, PEER, job.job_type, JSON.stringify(job.payload)],
  );
  const run = (await db.pool.query(`SELECT id,space_id,project_id,instructed_by_user_id,contract_snapshot_json FROM runs WHERE id=$1`, [runId])).rows[0];
  return { run, job };
}
const target = {
  provider_id: PROVIDER, home_space_id: SPACE, provider_type: "openai", base_url: "https://example.invalid/v1",
  deployment: "cloud" as const, network_profile_id: null as string | null, network_profile_digest: null as string | null, model: "test-model",
  endpoint: "https://example.invalid/v1/chat/completions", route: "direct" as const,
};
async function untilBlocked(waiters = 1): Promise<void> {
  const blocked = async () => Number((await db.pool.query<{ n: string }>(`SELECT count(DISTINCT pid) AS n FROM pg_locks WHERE NOT granted`)).rows[0]!.n);
  for (let i = 0; i < 100 && await blocked() < waiters; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(await blocked()).toBeGreaterThanOrEqual(waiters);
}
const backendPid = async (client: PoolClient) => (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
/** `pid`'s wait and current statement (`<wait_event_type>: <query>`), or null once it is no longer a backend of this file's database. */
async function waitingStatementOf(pid: number): Promise<string | null> {
  const rows = (await db.pool.query<{ waiting: string }>(
    "SELECT coalesce(wait_event_type, '-') || ': ' || query AS waiting FROM pg_stat_activity WHERE datname = current_database() AND pid = $1::int", [pid])).rows;
  return rows[0]?.waiting ?? null;
}
/** `pid`'s blockers (`pg_blocking_pids`), or null once it is no longer a backend of this file's database. */
async function blockersOf(pid: number): Promise<number[] | null> {
  const rows = (await db.pool.query<{ blockers: number[] }>(
    "SELECT pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE datname = current_database() AND pid = $1::int", [pid])).rows;
  return rows[0]?.blockers ?? null;
}
/**
 * Waits until `waiterPid` — or, when null, the one backend of this file's database that `holderPid` blocks — is
 * blocked by `holderPid` and nothing else, and returns its pid. Fails naming the racing call that settled first
 * (`settled` describes it), or what it last observed, instead of timing out bare.
 */
async function untilBlockedOnlyBy(holderPid: number, waiterPid: number | null, settled: () => string | null): Promise<number> {
  let seen: unknown = [];
  for (let i = 0; i < 500; i += 1) {
    const early = settled();
    if (early) throw new Error(`${early} before it waited only on backend ${holderPid}; last seen ${JSON.stringify(seen)}`);
    const rows = (await db.pool.query<{ pid: number; blockers: number[]; wait: string | null }>(
      `SELECT pid, pg_blocking_pids(pid) AS blockers, wait_event_type || ':' || wait_event AS wait
         FROM pg_stat_activity
        WHERE datname = current_database()
          AND (($2::int IS NULL AND $1::int = ANY(pg_blocking_pids(pid))) OR pid = $2::int)`,
      [holderPid, waiterPid])).rows;
    seen = rows;
    if (waiterPid === null && rows.length > 1) throw new Error(`backend ${holderPid} blocks more than one backend: ${JSON.stringify(rows)}`);
    const [row] = rows;
    if (row && row.blockers.length === 1 && row.blockers[0] === holderPid) return row.pid;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no backend was blocked only by backend ${holderPid} within 10s; last seen ${JSON.stringify(seen)}`);
}
