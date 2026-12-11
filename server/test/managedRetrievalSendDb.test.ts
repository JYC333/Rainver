import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { PoolClient } from "pg";
import type { ServerConfig } from "../src/config.js";
import { PgProjectRepository } from "../src/modules/projects/repository.js";
import { projectRetrievalRegistry } from "../src/modules/projects/retrievalAdapter.js";
import { syncBuiltinPrompts } from "../src/modules/prompts/builtins.js";
import { __setProviderCommandStoreForTests } from "../src/modules/providers/commands/store.js";
import { __setProviderHttpClientForTests } from "../src/modules/providers/invocation/invocation.js";
import { authorizeRetrievalSendContent } from "../src/modules/retrieval/sendAuthority.js";
import { readSpaceRetrievalSettings, updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { createManagedRetrievalReplyGuard } from "../src/modules/runs/managedRetrievalSendGuard.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { PgRunToolIdentityRepository } from "../src/modules/runs/runToolIdentityRepository.js";
import { withRunToolRequest } from "../src/modules/runs/runToolRequest.js";
import { sessionActor } from "../src/modules/systemActions/operations/actor.js";
import { operationRuntime } from "../src/modules/systemActions/operations/runtime.js";
import { seedCapturedReaderNote } from "./support/capturedReaderNote.js";
import { MATRIX_REWRITE, PROJECT_AUDIENCE_SHARE, REQUEUE_PROJECT_LOCK, requeueableEvidenceMatrix } from "./support/evidenceMatrixRequeue.js";
import { seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { waitForBlockedBy, waitForLockWaiter } from "./support/lockWait.js";
import { openAiChatResponse } from "./support/piAiHttp.js";
import { interceptProviderWindows, providerTaskTestConfig, seedTestModelProvider } from "./support/providerTaskFixture.js";
import { seedRelevantCorpusItem } from "./support/researchSeeds.js";
import { runTool } from "./support/runTool.js";
import { seedSourceConnection, setSourceConnectionPolicy } from "./support/sourceConnectionSeed.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.url);
const search = "project.summary.search";
const brief = "project.summary.brief";
const input = { query: "lattice", mode: "hybrid_rerank" };
const summary = "Synthetic lattice Project summary";
let space: string, owner: string, project: string, runId: string, launch: string, token: string, embeddingProvider: string;
let config: ServerConfig;
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "rainver-managed-retrieval-"));
  config = providerTaskTestConfig(db.connectionUri, home);
  space = randomUUID();
  owner = randomUUID();
  project = randomUUID();
  runId = randomUUID();
  launch = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedRun(db.pool, { id: runId, space, owner, agent: randomUUID(), version: randomUUID() });
  await db.pool.query(
    `UPDATE runs SET status='running', instructed_by_user_id=$2,
      permission_snapshot_json=$3::jsonb,
      runtime_profile_snapshot_json=runtime_profile_snapshot_json || $4::jsonb WHERE id=$1`,
    [runId, owner, JSON.stringify({ tool_grants: [search, brief].map(action_id => ({ action_id })) }),
      JSON.stringify({ runtime_config_json: { retrieval_tool_mode: "manual_tool_only", retrieval_tools: { domains: ["project"] } } })],
  );
  await db.pool.query(
    `INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,created_at,updated_at)
     VALUES ($1,$2,$3,1,'running',$4,now(),now())`,
    [randomUUID(), space, runId, launch],
  );
  token = await new PgRunToolIdentityRepository(db.pool).issue({ id: runId, space_id: space }, 60_000, null, launch);
  const repo = new PgProjectRepository(db.pool);
  const actor = { spaceId: space, userId: owner };
  await repo.upsertPublicSummary(actor, project, { summary_text: summary, topics: ["lattice"] });
  await repo.publishPublicSummary(actor, project, 1);
  await updateSpaceRetrievalSettings(db.pool, space, { rerank_enabled: true });
  await syncBuiltinPrompts(db.pool, config.catalogRoot, ["retrieval.synthesis"]);
  const chatProvider = await seedTestModelProvider(db.pool, { space, owner, config });
  embeddingProvider = chatProvider;
  const rerankProvider = await seedTestModelProvider(db.pool, { space, owner, config });
  await db.pool.query("UPDATE model_providers SET provider_type='zeroentropy', default_model='zerank-2' WHERE id=$1", [rerankProvider]);
  await db.pool.query("UPDATE model_provider_space_grants SET is_default=false WHERE provider_id=$1", [rerankProvider]);
  for (const [task, provider_id, model] of [
    ["retrieval_embedding", chatProvider, "test-embedding"],
    ["retrieval_rerank", rerankProvider, "zerank-2"],
    ["retrieval_synthesis", chatProvider, "test-synthesis"],
  ]) {
    await db.pool.query(
      `INSERT INTO provider_task_policies (id,space_id,task,chain_json,enabled,created_at,updated_at)
       VALUES ($1,$2,$3,$4::jsonb,true,now(),now())`,
      [randomUUID(), space, task, JSON.stringify([{ provider_id, model }])],
    );
  }
});

afterEach(async () => {
  __setProviderCommandStoreForTests(null);
  __setProviderHttpClientForTests(null);
  if (home) await rm(home, { recursive: true, force: true });
});

type Stage = "embedding" | "rerank" | "synthesis";

/**
 * `requests`, when given, records each physical request's stage and body as sent, for the test body to assert: the
 * check inside `fetch` below can only fail the request, which a Brief absorbs as an unsynthesized reply.
 */
function fakeProvider(
  beforeReply?: (stage: Stage, endpoint: URL) => Promise<unknown>,
  requests?: { stage: Stage; body: string }[],
): Stage[] {
  const sends: Stage[] = [];
  __setProviderHttpClientForTests({
    async fetch(url, init) {
      const endpoint = new URL(url);
      const path = endpoint.pathname;
      const stage = path.endsWith("/embeddings") ? "embedding"
        : path.endsWith("/models/rerank") ? "rerank" : "synthesis";
      sends.push(stage);
      requests?.push({ stage, body: String(init?.body) });
      await beforeReply?.(stage, endpoint);
      if (stage === "embedding") {
        const { dimensions } = JSON.parse(String(init?.body));
        return Response.json({ data: [{ embedding: Array.from({ length: dimensions }, (_, i) => Number(i === 0)) }] });
      }
      expect(String(init?.body)).toContain(summary);
      if (stage === "rerank") return Response.json({ results: [{ index: 0, relevance_score: 1 }] });
      expect(path).toBe("/v1/chat/completions");
      return openAiChatResponse({
        choices: [{ message: { content: JSON.stringify({ answer: "Synthesized lattice answer.", citations: [0] }) } }],
        model: "test-synthesis",
        usage: {},
      });
    },
  });
  return sends;
}

function disableExternalEgress() {
  return updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: false });
}

async function instructAsProjectViewer(): Promise<string> {
  const viewer = randomUUID();
  await seedSpaceMember(db.pool, { space, user: viewer });
  await db.pool.query(
    `INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`,
    [randomUUID(), space, project, viewer],
  );
  await db.pool.query("UPDATE runs SET project_id=$2, instructed_by_user_id=$3 WHERE id=$1", [runId, project, viewer]);
  return viewer;
}

async function trustLocalChatProvider() {
  await db.pool.query(
    `UPDATE model_providers SET base_url='http://127.0.0.1:11434/v1',
      config_json='{"deployment":"trusted_local"}'::jsonb WHERE id=$1`,
    [embeddingProvider],
  );
}

async function republishSummary(source?: { source_type: string; source_id: string }, text = summary) {
  const repo = new PgProjectRepository(db.pool);
  const actor = { spaceId: space, userId: owner };
  await repo.upsertPublicSummary(actor, project, {
    summary_text: text,
    topics: ["lattice"],
    ...(source && { source_refs: [source] }),
    expected_draft_version: 1,
  });
  await repo.publishPublicSummary(actor, project, 2);
}

async function citeSourceItem() {
  const connection = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: owner });
  const { sourceItemId } = await seedRelevantCorpusItem(db.pool, { space, project, owner });
  await db.pool.query("UPDATE source_items SET connection_id=$2 WHERE id=$1", [sourceItemId, connection]);
  await republishSummary({ source_type: "source_item", source_id: sourceItemId });
  return connection;
}

function withdrawExternalConsent(connection: string) {
  return setSourceConnectionPolicy(db.pool, connection, {
    spaceId: space, ownerUserId: owner, egress: "local_provider_allowed",
  });
}

it("sends all three stages for the live tool launch and returns the synthesized Brief", async () => {
  const sends = fakeProvider();
  const reply = await runTool(config, runId, token, brief, input);
  expect(reply.statusCode, reply.body).toBe(200);
  expect(sends).toEqual(["embedding", "rerank", "synthesis"]);
  expect(reply.json()).toMatchObject({
    ok: true, tool: brief, items: [{ object_id: project }],
    brief: { synthesized: true, answer: "Synthesized lattice answer." },
  });
});

it("refuses the first external embedding when Space egress closes after tool dispatch", async () => {
  const sends = fakeProvider();
  interceptProviderWindows(config, { afterTarget: disableExternalEgress });
  const reply = await runTool(config, runId, token, search, { ...input, mode: "hybrid" });
  expect(reply.statusCode, reply.body).toBe(200);
  expect((await readSpaceRetrievalSettings(db.pool, space)).externalEgressEnabled).toBe(false);
  expect(sends).toEqual([]);
  expect(reply.json()).toMatchObject({ ok: true, tool: search, items: [{ object_id: project }] });
});

it("refuses every later external request when Space egress closes during the admitted embedding", async () => {
  const sends = fakeProvider(async stage => {
    if (stage === "embedding") await disableExternalEgress();
  });
  const reply = await runTool(config, runId, token, brief, input);
  expect(reply.statusCode, reply.body).toBe(200);
  expect(sends).toEqual(["embedding"]);
  expect(reply.json()).toMatchObject({
    ok: true, tool: brief, items: [{ object_id: project }],
    brief: { synthesized: false, answer: null },
  });
});

it("allows a trusted direct local embedding for an active Project viewer after Space egress closes", async () => {
  await instructAsProjectViewer();
  await trustLocalChatProvider();
  const sends = fakeProvider(async (_stage, endpoint) => {
    expect(endpoint.origin).toBe("http://127.0.0.1:11434");
  });
  interceptProviderWindows(config, { afterTarget: disableExternalEgress });
  const reply = await runTool(config, runId, token, search, { ...input, mode: "hybrid" });
  expect(reply.statusCode, reply.body).toBe(200);
  expect(sends).toEqual(["embedding"]);
  expect(reply.json()).toMatchObject({ ok: true, tool: search, items: [{ object_id: project }] });
});

it.each([
  ["account is disabled", "UPDATE users SET status='disabled' WHERE id=$1"],
  ["Space membership is removed", "UPDATE space_memberships SET status='inactive' WHERE user_id=$1"],
  ["Project access is removed", "DELETE FROM project_members WHERE user_id=$1"],
])("refuses the first embedding when the instructing person's %s", async (_change, revoke) => {
  const viewer = await instructAsProjectViewer();
  const sends = fakeProvider();
  let changed = 0;
  interceptProviderWindows(config, {
    afterTarget: async () => { changed = (await db.pool.query(revoke, [viewer])).rowCount ?? 0; },
  });
  await runTool(config, runId, token, search, { ...input, mode: "hybrid" });
  expect(changed).toBe(1);
  expect(sends).toEqual([]);
});

const launchGone = { ok: false, error: "The retrieval tool's launch is no longer active." };

/** The statement of the backend blocked by `holder`, and whether it holds any
 * advisory lock. A Provider send admission takes the Space egress advisory
 * lock first; the reply guard takes none. */
async function blockedBy(holder: number): Promise<{ query: string; advisory: number }> {
  const { rows: [row] } = await db.pool.query<{ query: string; advisory: number }>(
    `SELECT a.query, (SELECT count(*)::int FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'advisory') AS advisory
       FROM pg_stat_activity a WHERE a.datname = current_database() AND $1::int = ANY(pg_blocking_pids(a.pid))`,
    [holder],
  );
  return row!;
}

it.each(["rerank", "synthesis"] as const)("lets %s finish in flight when cancellation commits, then refuses later sends and the reply", async inFlight => {
  let cancellationCommitted = false;
  const sends = fakeProvider(async stage => {
    if (stage !== inFlight) return;
    const cancelled = await new PgRunRepository(db.pool, config).markRunCancelling({
      space_id: space, run_id: runId, requested_at: new Date().toISOString(),
    });
    cancellationCommitted = cancelled?.status === "cancelling";
  });
  const reply = await runTool(config, runId, token, brief, input);
  expect(reply.statusCode, reply.body).toBe(200);
  expect(cancellationCommitted).toBe(true);
  expect(sends).toEqual(inFlight === "synthesis" ? ["embedding", "rerank", "synthesis"] : ["embedding", "rerank"]);
  // The in-flight Provider answer and the deterministic page stay server-side.
  expect(reply.json()).toEqual({ ...launchGone, tool: brief });
});

it("refuses rerank after the attempt is rebound during an already admitted search embedding", async () => {
  let rebound = false;
  const sends = fakeProvider(async stage => {
    if (stage !== "embedding") return;
    rebound = await new PgRunRepository(db.pool, config).bindAttemptLaunch({
      space_id: space, run_id: runId, launch_id: randomUUID(), expected_launch_id: launch,
    });
  });
  const reply = await runTool(config, runId, token, search, input);
  expect(reply.statusCode, reply.body).toBe(200);
  expect(rebound).toBe(true);
  expect(sends).toEqual(["embedding"]);
  expect(reply.json()).toEqual({ ...launchGone, tool: search });
});

it("refuses the first embedding if the tool identity is replaced after dispatch", async () => {
  const sends = fakeProvider();
  interceptProviderWindows(config, {
    afterTarget: () => new PgRunToolIdentityRepository(db.pool).issue({ id: runId, space_id: space }, 60_000),
  });
  const reply = await runTool(config, runId, token, search, input);
  expect(reply.statusCode, reply.body).toBe(200);
  expect(sends).toEqual([]);
  expect(reply.json()).toEqual({ ...launchGone, tool: search });
});

it.each([
  ["rebinds the attempt", (writer: PoolClient) => new PgRunRepository(writer, config).bindAttemptLaunch({
    space_id: space, run_id: runId, launch_id: randomUUID(), expected_launch_id: launch,
  })],
  ["commits cancellation", (writer: PoolClient) => new PgRunRepository(writer, config).markRunCancelling({
    space_id: space, run_id: runId, requested_at: new Date().toISOString(),
  })],
] as const)("withholds a Provider-free reply whose launch's writer %s while the reply waits", async (_writer, change) => {
  const sends = fakeProvider();
  const writer = await db.pool.connect();
  let settled = false;
  let pending: ReturnType<typeof runTool> | undefined;
  try {
    await writer.query("BEGIN");
    const { rows: [{ pid }] } = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    expect(await change(writer)).toBeTruthy();
    // A lexical Search has no embedding, rerank or synthesis stage: the only
    // launch check it reaches is the reply's.
    pending = runTool(config, runId, token, search, { ...input, mode: "lexical" }).finally(() => { settled = true; });
    await waitForBlockedBy(db.pool, pid, { settled: () => settled });
    expect(settled).toBe(false);
    const waiting = await blockedBy(pid);
    expect(waiting.advisory).toBe(0);
    expect(waiting.query).toMatch(/FROM (runs|run_attempts)\s+WHERE [\s\S]*FOR SHARE/);
    await writer.query("COMMIT");
    const reply = await pending;
    expect(reply.statusCode, reply.body).toBe(200);
    expect(reply.json()).toEqual({ ...launchGone, tool: search });
    expect(sends).toEqual([]);
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
    await pending;
  }
});

it.each(["republish", "revoke"] as const)("drops the old publication when %s commits during embedding", async change => {
  let changed = false;
  const sends = fakeProvider(async stage => {
    if (stage !== "embedding") return;
    if (change === "republish") await republishSummary();
    else await new PgProjectRepository(db.pool).revokePublicSummary({ spaceId: space, userId: owner }, project);
    changed = true;
  });
  const reply = await runTool(config, runId, token, brief, input);
  expect(changed).toBe(true);
  expect(sends).toEqual(["embedding"]);
  expect(reply.statusCode, reply.body).toBe(200);
  expect(reply.json()).toMatchObject({ ok: true, items: [], brief: { synthesized: false, answer: null } });
});

it.each(["rerank", "synthesis"] as const)("refuses a prepared %s payload after the same text is republished", async stage => {
  const sends = fakeProvider();
  let changed = false;
  interceptProviderWindows(config, {
    targetWhen: () => sends.length === (stage === "rerank" ? 1 : 2),
    afterTarget: async () => {
      await republishSummary();
      changed = true;
    },
  });
  const reply = await runTool(config, runId, token, brief, input);
  expect(changed).toBe(true);
  expect(sends).toEqual(stage === "rerank" ? ["embedding"] : ["embedding", "rerank"]);
  expect(reply.statusCode, reply.body).toBe(200);
  expect(reply.json()).toMatchObject({ ok: true, items: [], brief: { synthesized: false, answer: null } });
});

it("refuses a prepared synthesis payload when the summary body changes under the same publication", async () => {
  const sends = fakeProvider();
  let changed = false;
  interceptProviderWindows(config, {
    afterTarget: async () => {
      const result = await db.pool.query("UPDATE projects SET current_focus='New synthetic focus' WHERE id=$1", [project]);
      changed = result.rowCount === 1;
    },
  });
  const reply = await runTool(config, runId, token, brief, { ...input, mode: "lexical" });
  expect(changed).toBe(true);
  expect(sends).toEqual([]);
  expect(reply.statusCode, reply.body).toBe(200);
  expect(reply.json()).toMatchObject({ ok: true, items: [], brief: { synthesized: false, answer: null } });
});

it.each(["embedding", "rerank", "synthesis"] as const)("checks indirect Source consent when it is withdrawn around %s", async window => {
  const connection = await citeSourceItem();
  let withdrawn = false;
  const withdraw = async () => {
    await withdrawExternalConsent(connection);
    withdrawn = true;
  };
  const sends = fakeProvider(async stage => {
    if (window === "embedding" && stage === "embedding") await withdraw();
  });
  if (window !== "embedding") {
    interceptProviderWindows(config, {
      targetWhen: () => sends.length === (window === "rerank" ? 1 : 2),
      afterTarget: withdraw,
    });
  }
  const reply = await runTool(config, runId, token, brief, input);
  expect(withdrawn).toBe(true);
  expect(sends).toEqual(window === "synthesis" ? ["embedding", "rerank"] : ["embedding"]);
  expect(reply.statusCode, reply.body).toBe(200);
  expect(reply.json()).toMatchObject({
    ok: true, items: [{ object_id: project }], brief: { synthesized: false, answer: null },
  });
});

it("admits synthesis to a trusted direct local route with indirect Source consent for local only", async () => {
  const connection = await citeSourceItem();
  await withdrawExternalConsent(connection);
  await trustLocalChatProvider();
  await disableExternalEgress();
  const sends = fakeProvider(async (_stage, endpoint) => {
    expect(endpoint.origin).toBe("http://127.0.0.1:11434");
  });
  const reply = await runTool(config, runId, token, brief, { ...input, mode: "lexical" });
  expect(sends).toEqual(["synthesis"]);
  expect(reply.statusCode, reply.body).toBe(200);
  expect(reply.json()).toMatchObject({
    ok: true, items: [{ object_id: project }], brief: { synthesized: true, answer: "Synthesized lattice answer." },
  });
});

it("withholds the Brief's old publication and model answer if the same text is republished during synthesis", async () => {
  let republished = false;
  const sends = fakeProvider(async stage => {
    if (stage !== "synthesis") return;
    await republishSummary();
    republished = true;
  });
  const reply = await runTool(config, runId, token, brief, { ...input, mode: "lexical" });
  expect(reply.statusCode, reply.body).toBe(200);
  expect(republished).toBe(true);
  expect(sends).toEqual(["synthesis"]);
  expect(reply.json()).toMatchObject({ ok: true, items: [], brief: { synthesized: false, answer: null } });
});

it("rechecks the current Agent's indirect Source permission before physical synthesis", async () => {
  const connection = await citeSourceItem();
  const sends = fakeProvider();
  let restricted = false;
  interceptProviderWindows(config, {
    afterTarget: async () => {
      await setSourceConnectionPolicy(db.pool, connection, {
        spaceId: space, ownerUserId: owner, consent: { allowed_agent_ids: [randomUUID()] },
      });
      restricted = true;
    },
  });
  const reply = await runTool(config, runId, token, brief, { ...input, mode: "lexical" });
  expect(restricted).toBe(true);
  expect(sends).toEqual([]);
  expect(reply.statusCode, reply.body).toBe(200);
  expect(reply.json()).toMatchObject({ ok: true, items: [], brief: { synthesized: false, answer: null } });
});

async function synthesizeWhileBlocked(
  lock: (writer: PoolClient) => Promise<unknown>,
  checkWriterCanProceed: (writer: PoolClient) => Promise<unknown>,
) {
  const sends = fakeProvider();
  const writer = await db.pool.connect();
  let settled = false;
  let pending: ReturnType<typeof runTool> | undefined;
  try {
    await writer.query("BEGIN");
    const { rows: [{ pid }] } = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await lock(writer);
    pending = runTool(config, runId, token, brief, { ...input, mode: "lexical" }).finally(() => { settled = true; });
    await waitForBlockedBy(db.pool, pid, { settled: () => settled });
    expect(settled).toBe(false);
    expect(sends).toEqual([]);
    await checkWriterCanProceed(writer);
    await writer.query("COMMIT");
    const reply = await pending;
    expect(reply.statusCode, reply.body).toBe(200);
    expect(sends).toEqual(["synthesis"]);
    expect(reply.json()).toMatchObject({ ok: true, brief: { synthesized: true } });
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
    await pending;
  }
}

it("acquires the Run Project and summary Projects in one sorted lock set", async () => {
  const actor = { spaceId: space, userId: owner };
  const repo = new PgProjectRepository(db.pool);
  const peerProject = String((await repo.create(actor, { name: "Synthetic peer Project" })).id);
  await repo.upsertPublicSummary(actor, peerProject, { summary_text: summary, topics: ["lattice"] });
  await repo.publishPublicSummary(actor, peerProject, 1);
  const [first, second] = [project, peerProject].sort();
  await db.pool.query("UPDATE runs SET project_id=$2 WHERE id=$1", [runId, second]);
  await synthesizeWhileBlocked(
    writer => writer.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [first]),
    writer => writer.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE NOWAIT", [second]),
  );
});

it("waits on a cited Reader Artifact's Room before taking either Run lock", async () => {
  const actor = { spaceId: space, userId: owner };
  const { note, artifactId } = await seedCapturedReaderNote(db.pool, { space, owner, project });
  const producerProject = String((await new PgProjectRepository(db.pool).create(actor, { name: "Reader producer" })).id);
  const room = (await db.pool.query<{ id: string }>(
    "SELECT id FROM rooms WHERE project_id=$1 AND space_id=$2 AND is_mainline", [producerProject, space],
  )).rows[0]!.id;
  const session = randomUUID(), producerRun = randomUUID();
  await db.pool.query(
    `INSERT INTO sessions (id,space_id,project_id,room_id,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'active',now(),now())`,
    [session, space, producerProject, room],
  );
  await seedRun(db.pool, { id: producerRun, space, owner, agent: randomUUID(), version: randomUUID() });
  await db.pool.query("UPDATE runs SET session_id=$2,project_id=$3 WHERE id=$1", [producerRun, session, producerProject]);
  await db.pool.query("UPDATE artifacts SET run_id=$2 WHERE id=$1", [artifactId, producerRun]);
  await republishSummary({ source_type: "note", source_id: note });
  await db.pool.query("UPDATE runs SET project_id=$2 WHERE id=$1", [runId, producerProject]);
  await synthesizeWhileBlocked(
    writer => writer.query("SELECT id FROM rooms WHERE id=$1 FOR UPDATE", [room]),
    writer => writer.query("SELECT id FROM runs WHERE id=ANY($1::varchar[]) ORDER BY id FOR UPDATE NOWAIT", [[runId, producerRun]]),
  );
});

async function publishPeerSummary(text = summary): Promise<string> {
  const actor = { spaceId: space, userId: owner };
  const repo = new PgProjectRepository(db.pool);
  const peer = String((await repo.create(actor, { name: "Synthetic peer Project" })).id);
  await repo.upsertPublicSummary(actor, peer, { summary_text: text, topics: ["lattice"] });
  await repo.publishPublicSummary(actor, peer, 1);
  return peer;
}

async function runArtifacts(): Promise<number> {
  return (await db.pool.query("SELECT 1 FROM artifacts WHERE run_id=$1", [runId])).rowCount ?? 0;
}

it("pins the returned publication before the launch rows, so a formal revoke waits for a reply blocked on a live identity", async () => {
  const actor = { spaceId: space, userId: owner };
  const writer = await db.pool.connect();
  let settled = false, revoked = false;
  let pending: ReturnType<typeof runTool> | undefined, revoke: Promise<void> | undefined;
  try {
    await writer.query("BEGIN");
    const { rows: [{ pid }] } = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    // The formal renewal keeps this launch valid; it holds the identity row
    // from the in-flight synthesis until after the reply has started waiting.
    const sends = fakeProvider(async stage => {
      if (stage === "synthesis") await new PgRunToolIdentityRepository(writer).renew(runId, token, 120_000);
    });
    pending = runTool(config, runId, token, brief, { ...input, mode: "lexical" }).finally(() => { settled = true; });
    await waitForBlockedBy(db.pool, pid, { settled: () => settled });
    expect(settled).toBe(false);
    expect(sends).toEqual(["synthesis"]);
    const waiting = await blockedBy(pid);
    expect(waiting.advisory).toBe(0);
    expect(waiting.query).toMatch(/FROM run_tool_identities/);
    revoke = new PgProjectRepository(db.pool).revokePublicSummary(actor, project).then(() => { revoked = true; });
    await waitForLockWaiter(db.pool, { waiters: 2, settled: () => revoked });
    expect(revoked).toBe(false);
    await writer.query("COMMIT");
    const reply = await pending;
    expect(reply.statusCode, reply.body).toBe(200);
    // Current when the reply committed; the revoke commits only afterwards.
    expect(reply.json()).toMatchObject({
      ok: true, tool: brief, items: [{ object_id: project }],
      brief: { synthesized: true, answer: "Synthesized lattice answer." },
    });
    await revoke;
    expect(revoked).toBe(true);
    expect(sends).toEqual(["synthesis"]);
    expect(await new PgRunToolIdentityRepository(db.pool).lockActiveLaunch(space, runId, launch)).not.toBeNull();
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
    await pending;
    await revoke;
  }
});

it.each(["search", "brief"] as const)(
  "withholds from a %s reply a summary revoked while the reply waits for the Run, and any answer synthesized from it",
  async entry => {
    const actor = { spaceId: space, userId: owner };
    const peer = await publishPeerSummary();
    const tool = entry === "search" ? search : brief;
    const writer = await db.pool.connect();
    let settled = false;
    let pending: ReturnType<typeof runTool> | undefined;
    try {
      await writer.query("BEGIN");
      const { rows: [{ pid }] } = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const holdRun = () => writer.query("SELECT id FROM runs WHERE id=$1 FOR NO KEY UPDATE", [runId]);
      const sends = fakeProvider(async stage => {
        if (stage === "synthesis") await holdRun();
      });
      if (entry === "search") await holdRun();
      pending = runTool(config, runId, token, tool, { ...input, mode: "lexical" }).finally(() => { settled = true; });
      await waitForBlockedBy(db.pool, pid, { settled: () => settled });
      expect(settled).toBe(false);
      expect(sends).toEqual(entry === "brief" ? ["synthesis"] : []);
      const waiting = await blockedBy(pid);
      expect(waiting.advisory).toBe(0);
      expect(waiting.query).toMatch(/FROM runs\s+WHERE [\s\S]*FOR SHARE/);
      // The formal writer does not wait on the reply: the reply has not yet
      // reached the publication rows behind the Run.
      await new PgProjectRepository(db.pool).revokePublicSummary(actor, peer);
      await writer.query("COMMIT");
      const reply = await pending;
      expect(reply.statusCode, reply.body).toBe(200);
      const body = reply.json();
      expect(body).toMatchObject({ ok: true, tool, items: [{ object_id: project }] });
      expect(body.items).toHaveLength(1);
      if (entry === "brief") expect(body).toMatchObject({ brief: { synthesized: false, answer: null } });
      expect(JSON.stringify(body)).not.toContain(peer);
      expect(sends).toEqual(entry === "brief" ? ["synthesis"] : []);
      // The Run tool path persists no Brief artifact, so nothing withdrawn is kept.
      expect(await runArtifacts()).toBe(0);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
      await pending;
    }
  },
);

/** A manually saved URL the summary cites through `connection`, and a second
 * connection its owner subscribes to whose consent excludes the Run's Agent:
 * the formal `source.item.update` may rebind the cited item to it. */
async function citeRebindableItem() {
  const connection = await citeSourceItem();
  const item = (await db.pool.query<{ id: string }>("SELECT id FROM source_items WHERE connection_id=$1", [connection])).rows[0]!.id;
  await db.pool.query(
    `UPDATE source_items SET metadata_json='{"created_by":"manual_url"}'::jsonb, retention_policy='metadata_only' WHERE id=$1`, [item],
  );
  const denying = await seedSourceConnection(db.pool, {
    spaceId: space, ownerUserId: owner, consent: { allowed_agent_ids: [randomUUID()] },
  });
  const channel = randomUUID();
  await db.pool.query(
    `INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'Synthetic channel','feed','active','daily',now(),now())`, [channel, space, denying, owner],
  );
  await db.pool.query(
    `INSERT INTO source_channel_user_subscriptions (id,space_id,source_channel_id,user_id,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'subscribed',now(),now())`, [randomUUID(), space, channel, owner],
  );
  const rebind = async () => (await operationRuntime(config)).execute(
    "source.item.update", { source_item_id: item, connection_id: denying },
    sessionActor({ spaceId: space, userId: owner }), randomUUID(), randomUUID(),
  );
  const boundTo = async () => (await db.pool.query<{ connection_id: string | null }>(
    "SELECT connection_id FROM source_items WHERE id=$1", [item],
  )).rows[0]!.connection_id;
  return { connection, denying, rebind, boundTo };
}

/** The summary's one current publication, exactly as a reply ref names it. */
async function currentPublication(): Promise<{ publication_id: string; source_draft_version: number }> {
  const { rows } = await db.pool.query<{ id: string; source_draft_version: number }>(
    "SELECT id,source_draft_version FROM project_public_summary_publications WHERE project_id=$1", [project],
  );
  expect(rows).toHaveLength(1);
  return { publication_id: rows[0]!.id, source_draft_version: Number(rows[0]!.source_draft_version) };
}

/** Backend `pid`'s current blockers (`pg_blocking_pids`). */
async function blockersOf(pid: number): Promise<number[]> {
  return (await db.pool.query<{ blockers: number[] }>("SELECT pg_blocking_pids($1::int) AS blockers", [pid])).rows[0]!.blockers;
}

/** The one backend `holder` blocks, proven to wait on `holder` alone, with its statement. */
async function soleWaiterOn(holder: number): Promise<{ pid: number; query: string; advisory: number }> {
  const { rows } = await db.pool.query<{ pid: number; blockers: number[]; query: string; advisory: number }>(
    `SELECT a.pid, pg_blocking_pids(a.pid) AS blockers, a.query,
            (SELECT count(*)::int FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'advisory') AS advisory
       FROM pg_stat_activity a WHERE a.datname = current_database() AND $1::int = ANY(pg_blocking_pids(a.pid))`,
    [holder],
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]!.blockers).toEqual([holder]);
  return rows[0]!;
}

/** The formal rebind's first lock of the cited item (`PgSourceRepository`, `source.item.update`). */
const REBIND_ITEM_LOCK = "SELECT id FROM source_items WHERE space_id = $1 AND id = $2 FOR UPDATE";

/** The shared closure's own lock of the Run (`lockSourceRetrievalRelease`'s content phase): the first Run lock a
 * reply takes, before the launch check's. */
const CLOSURE_RUN_LOCK = "SELECT id FROM runs WHERE space_id=$1 AND id=$2 FOR SHARE";

/**
 * The managed reply guard for the summary's exact republished version. Its final recheck reads the summary's live
 * lineage (expected to resolve `connections`), then runs `during` with the reply's backend still holding the closure.
 */
async function replyHolding(connections: string[], during: (pid: number) => Promise<void>): Promise<ReadonlySet<string>> {
  const publication = await currentPublication();
  expect(publication.source_draft_version).toBe(2);
  const run = (await new PgRunRepository(db.pool, config).getRun(space, runId))!;
  const adapter = projectRetrievalRegistry.adapterFor("project_public_summary")!;
  // The guard binds the launch of the tool request it is created in.
  return withRunToolRequest({ launchId: launch, startedAt: Date.now() }, () => createManagedRetrievalReplyGuard(db.pool, run)(
    [{ registry: projectRetrievalRegistry, refs: [{ object_type: "project_public_summary", object_id: project, ...publication }] }],
    async (tx) => {
      const read = await adapter.revalidate(tx, space, "project_public_summary", project, owner);
      expect(read?.summaryPublication).toEqual(publication);
      expect(read?.sourceConnectionIds).toEqual(connections);
      const { rows: [{ pid }] } = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await during(pid);
      return new Set<string>();
    },
  ));
}

it("holds a formal rebind of a cited item until the reply that read its old connection commits", async () => {
  const { connection, denying, rebind, boundTo } = await citeRebindableItem();
  let settled = false;
  let rebinding: ReturnType<typeof rebind> | undefined;
  // The reply's final read resolves the cited item's current connection;
  // a rebind committing after it would leave the reply judged by the old one.
  const withheld = await replyHolding([connection], async (pid) => {
    rebinding = rebind().finally(() => { settled = true; });
    await waitForBlockedBy(db.pool, pid, { settled: () => settled });
    expect(settled).toBe(false);
    expect(await blockersOf(pid)).toEqual([]);
    expect((await soleWaiterOn(pid)).query).toBe(REBIND_ITEM_LOCK);
  });
  expect([...withheld]).toEqual([]);
  expect((await rebinding!).http_status).toBe(200);
  expect(await boundTo()).toBe(denying);
});

/**
 * A Brief whose reply blocks on its live identity (a formal renewal holds the row from the in-flight synthesis) while
 * `write` starts: the chain is renewal ← reply ← `write`, each blocked by the one before alone, and the reply's
 * waiting statement is the identity lock. Returns the reply and the write once the renewal commits.
 */
async function briefReplyAheadOf<T>(write: () => Promise<T>, writeQuery: string | RegExp) {
  const writer = await db.pool.connect();
  let settled = false, written = false;
  let pending: ReturnType<typeof runTool> | undefined, writing: Promise<T> | undefined;
  try {
    await writer.query("BEGIN");
    const { rows: [{ pid }] } = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const sends = fakeProvider(async stage => {
      if (stage === "synthesis") await new PgRunToolIdentityRepository(writer).renew(runId, token, 120_000);
    });
    pending = runTool(config, runId, token, brief, { ...input, mode: "lexical" }).finally(() => { settled = true; });
    await waitForBlockedBy(db.pool, pid, { settled: () => settled });
    expect(settled).toBe(false);
    expect(await blockersOf(pid)).toEqual([]);
    const reply = await soleWaiterOn(pid);
    expect(reply.advisory).toBe(0);
    expect(reply.query).toMatch(/FROM run_tool_identities/);
    // The reply already holds the cited row: the formal writer queues behind the reply itself.
    writing = write().finally(() => { written = true; });
    await waitForBlockedBy(db.pool, reply.pid, { settled: () => written });
    expect(written).toBe(false);
    const queued = await soleWaiterOn(reply.pid);
    if (typeof writeQuery === "string") expect(queued.query).toBe(writeQuery);
    else expect(queued.query).toMatch(writeQuery);
    expect(await blockersOf(reply.pid)).toEqual([pid]);
    await writer.query("COMMIT");
    const response = await pending;
    expect(sends).toEqual(["synthesis"]);
    return { response, written: await writing };
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
    await pending;
    await writing;
  }
}

it("lets a Brief reply blocked on its live identity commit before a formal rebind of its cited item", async () => {
  const { connection, denying, rebind, boundTo } = await citeRebindableItem();
  const { response, written } = await briefReplyAheadOf(async () => {
    const result = await rebind();
    return { result, boundAtCommit: await boundTo() };
  }, REBIND_ITEM_LOCK);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({
    ok: true, tool: brief, items: [{ object_id: project }],
    brief: { synthesized: true, answer: "Synthesized lattice answer." },
  });
  expect(written.result.http_status).toBe(200);
  expect(written.boundAtCommit).toBe(denying);
  expect(connection).not.toBe(denying);
});

/**
 * A Brief whose reply blocks on the shared closure's exact Run lock (a writer holds the Run from the in-flight
 * synthesis) while `write` commits without waiting on the reply. The page keeps only `peer`.
 */
async function briefReplyBehindRun(write: () => Promise<void>, peer: string) {
  const writer = await db.pool.connect();
  let settled = false;
  let pending: ReturnType<typeof runTool> | undefined;
  try {
    await writer.query("BEGIN");
    const { rows: [{ pid }] } = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const sends = fakeProvider(async stage => {
      if (stage === "synthesis") await writer.query("SELECT id FROM runs WHERE id=$1 FOR NO KEY UPDATE", [runId]);
    });
    pending = runTool(config, runId, token, brief, { ...input, mode: "lexical" }).finally(() => { settled = true; });
    await waitForBlockedBy(db.pool, pid, { settled: () => settled });
    expect(settled).toBe(false);
    expect(await blockersOf(pid)).toEqual([]);
    const waiting = await soleWaiterOn(pid);
    expect(waiting.advisory).toBe(0);
    expect(waiting.query).toBe(CLOSURE_RUN_LOCK);
    // The reply waits for the Run before the ownership rows: the formal writer commits first.
    await write();
    await writer.query("COMMIT");
    const reply = await pending;
    expect(reply.statusCode, reply.body).toBe(200);
    const body = reply.json();
    expect(body).toMatchObject({ ok: true, tool: brief, items: [{ object_id: peer }], brief: { synthesized: false, answer: null } });
    expect(body.items).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain(project);
    expect(sends).toEqual(["synthesis"]);
    expect(await runArtifacts()).toBe(0);
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
    await pending;
  }
}

it("withholds a summary whose cited item is formally rebound while the reply waits for the Run, keeping the rest of the page", async () => {
  const { denying, rebind, boundTo } = await citeRebindableItem();
  const peer = await publishPeerSummary();
  await briefReplyBehindRun(async () => {
    expect((await rebind()).http_status).toBe(200);
    expect(await boundTo()).toBe(denying);
  }, peer);
});

/**
 * Another Project's Research Evidence Matrix, written for a failed synthesis Operation and cited by the summary. Its
 * `metadata_json.source_connection_ids` names the corpus's Source connections, and the lineage walk reads them as the
 * Artifact's own connections. The corpus item then moves to a connection whose consent excludes the Run's Agent, which
 * the matrix names once rewritten in place: by the formal synthesis requeue (`requeue`: research Project `FOR UPDATE`
 * → Operation row → matrix row) or by the row-level `ensureEvidenceMatrix` fixture alone (`rewrite`: no Project lock,
 * so it proves the reply's `artifacts` row lock or its locked recheck, never the formal writer's order).
 */
async function citeEvidenceMatrix(text = summary) {
  const actor = { spaceId: space, userId: owner };
  const research = String((await new PgProjectRepository(db.pool).create(actor, { name: "Synthetic research Project" })).id);
  const connection = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: owner });
  const denying = await seedSourceConnection(db.pool, {
    spaceId: space, ownerUserId: owner, consent: { allowed_agent_ids: [randomUUID()] },
  });
  const { corpusItemId } = await seedRelevantCorpusItem(db.pool, { space, project: research, owner });
  const moveCorpus = (to: string) => db.pool.query("UPDATE project_corpus_items SET source_connection_id=$2 WHERE id=$1", [corpusItemId, to]);
  const { write, requeue } = await requeueableEvidenceMatrix(db.pool, { space, owner, project: research, catalogRoot: config.catalogRoot });
  await moveCorpus(connection);
  const artifact = await write();
  await republishSummary({ source_type: "artifact", source_id: artifact }, text);
  await moveCorpus(denying);
  const named = async () => (await db.pool.query<{ ids: unknown }>(
    "SELECT metadata_json->'source_connection_ids' AS ids FROM artifacts WHERE id=$1", [artifact],
  )).rows[0]!.ids;
  expect(await named()).toEqual([connection]);
  return {
    research, artifact, connection, denying, named,
    rewrite: async () => (await write()) === artifact,
    requeue: async (on?: PoolClient) => (await requeue(on)) === artifact,
  };
}


it("holds the formal in-place synthesis requeue of another Project's cited Evidence Matrix at that Project until the reply that read the matrix's connections commits", async () => {
  const { connection, denying, requeue, named } = await citeEvidenceMatrix();
  let settled = false;
  let requeueing: Promise<boolean> | undefined;
  // The reply holds the research Project's share from its Project phase: the requeue's first lock waits, before the
  // Operation row and the matrix row.
  const withheld = await replyHolding([connection], async (pid) => {
    requeueing = requeue().finally(() => { settled = true; });
    await waitForBlockedBy(db.pool, pid, { settled: () => settled });
    expect(settled).toBe(false);
    expect(await blockersOf(pid)).toEqual([]);
    expect((await soleWaiterOn(pid)).query).toMatch(REQUEUE_PROJECT_LOCK);
    expect(await named()).toEqual([connection]);
  });
  expect([...withheld]).toEqual([]);
  expect(await requeueing!).toBe(true);
  expect(await named()).toEqual([denying]);
});

it("holds a row-level rewrite of a cited Evidence Matrix, without the Project lock, on the reply's `artifacts` row share until it commits", async () => {
  // Row-level fixture: `ensureEvidenceMatrix` alone, which no formal caller runs before its Project `FOR UPDATE`.
  const { connection, denying, rewrite, named } = await citeEvidenceMatrix();
  let settled = false;
  let rewriting: Promise<boolean> | undefined;
  const withheld = await replyHolding([connection], async (pid) => {
    rewriting = rewrite().finally(() => { settled = true; });
    await waitForBlockedBy(db.pool, pid, { settled: () => settled });
    expect(settled).toBe(false);
    expect(await blockersOf(pid)).toEqual([]);
    expect((await soleWaiterOn(pid)).query).toMatch(MATRIX_REWRITE);
    expect(await named()).toEqual([connection]);
  });
  expect([...withheld]).toEqual([]);
  expect(await rewriting!).toBe(true);
  expect(await named()).toEqual([denying]);
});

it.each([
  ["the formal synthesis requeue", "requeue", REQUEUE_PROJECT_LOCK],
  ["a row-level matrix rewrite without the Project lock", "rewrite", MATRIX_REWRITE],
] as const)("lets a Brief reply blocked on its live identity commit before %s of another Project's cited Evidence Matrix", async (_label, writer, waits) => {
  const fixture = await citeEvidenceMatrix();
  const { response, written } = await briefReplyAheadOf(async () => {
    const rewritten = await fixture[writer]();
    return { rewritten, namedAtCommit: await fixture.named() };
  }, waits);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({
    ok: true, tool: brief, items: [{ object_id: project }],
    brief: { synthesized: true, answer: "Synthesized lattice answer." },
  });
  expect(written).toEqual({ rewritten: true, namedAtCommit: [fixture.denying] });
  expect(fixture.connection).not.toBe(fixture.denying);
});

it("finds by its locked recheck a row-level Evidence Matrix rewrite committed while the reply waits for the Run, keeping the rest of the page", async () => {
  // Row-level fixture only: the reply already holds the research Project's share while it waits for the Run, so the
  // formal requeue would wait for the reply there (the cases above) and could not commit at this point.
  const { denying, rewrite, named } = await citeEvidenceMatrix();
  const peer = await publishPeerSummary();
  await briefReplyBehindRun(async () => {
    expect(await rewrite()).toBe(true);
    expect(await named()).toEqual([denying]);
  }, peer);
});

it.each([
  ["the formal synthesis requeue", "requeue", REQUEUE_PROJECT_LOCK],
  ["a row-level matrix rewrite without the Project lock", "rewrite", MATRIX_REWRITE],
] as const)("holds %s of a cited Evidence Matrix behind physical send admission until the admission commits", async (_label, writer, waits) => {
  const fixture = await citeEvidenceMatrix();
  const run = (await new PgRunRepository(db.pool, config).getRun(space, runId))!;
  const current = (await projectRetrievalRegistry.adapterFor("project_public_summary")!
    .revalidate(db.pool, space, "project_public_summary", project, owner))!;
  expect(current.sourceConnectionIds).toEqual([fixture.connection]);
  expect(current.summaryPublication).toEqual(await currentPublication());
  let settled = false;
  let rewriting: Promise<boolean> | undefined;
  await withQueryableTransaction(db.pool, async (tx) => {
    await authorizeRetrievalSendContent(tx, { spaceId: space, userId: owner }, [{
      registry: projectRetrievalRegistry,
      candidate: {
        objectType: "project_public_summary", objectId: project, title: current.title, text: current.text,
        sourceConnectionIds: current.sourceConnectionIds, summaryPublication: current.summaryPublication,
      },
    }], "external_provider", { agentId: run.agent_id });
    const { rows: [{ pid }] } = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    rewriting = fixture[writer]().finally(() => { settled = true; });
    await waitForBlockedBy(db.pool, pid, { settled: () => settled });
    expect(settled).toBe(false);
    expect((await soleWaiterOn(pid)).query).toMatch(waits);
  });
  expect(await rewriting!).toBe(true);
  expect(await fixture.named()).toEqual([fixture.denying]);
});

it("holds a Brief's synthesis send admission in its Project phase behind the formal synthesis requeue holding a cited Evidence Matrix's Project, then sends nothing and withholds the summary it rewrote, keeping the rest of the page", async () => {
  const { denying, requeue, named } = await citeEvidenceMatrix();
  const peer = await publishPeerSummary();
  const sends = fakeProvider();
  // The formal requeue holds the research Project `FOR UPDATE`, the Operation row and the rewritten matrix row,
  // uncommitted, before the Brief starts. The first lock its lexical Brief reaches is the synthesis send admission's,
  // not the reply's (the cases below).
  const writer = await db.pool.connect();
  let settled = false;
  let pending: ReturnType<typeof runTool> | undefined;
  try {
    await writer.query("BEGIN");
    const { rows: [{ pid }] } = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    expect(await requeue(writer)).toBe(true);
    pending = runTool(config, runId, token, brief, { ...input, mode: "lexical" }).finally(() => { settled = true; });
    await waitForBlockedBy(db.pool, pid, { settled: () => settled });
    expect(settled).toBe(false);
    expect(sends).toEqual([]);
    // The admission's Project phase audience share, after the Space egress advisory lock only an admission takes and
    // before either Run lock and the matrix row: the Run is free.
    const waiting = await soleWaiterOn(pid);
    expect(waiting.advisory).toBe(1);
    expect(waiting.query).toMatch(PROJECT_AUDIENCE_SHARE);
    await writer.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE NOWAIT", [runId]);
    await writer.query("COMMIT");
    const reply = await pending;
    expect(reply.statusCode, reply.body).toBe(200);
    const body = reply.json();
    expect(body).toMatchObject({ ok: true, tool: brief, items: [{ object_id: peer }], brief: { synthesized: false, answer: null } });
    expect(body.items).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain(project);
    expect(sends).toEqual([]);
    expect(await named()).toEqual([denying]);
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
    await pending;
  }
});

/**
 * `citeEvidenceMatrix` on a page with a peer summary, each summary text carrying its own marker, so a recorded request
 * or a reply shows exactly which of the two it holds.
 */
async function markedEvidenceMatrixPage() {
  const cited = `${summary} cited-${randomUUID()}`;
  const fixture = await citeEvidenceMatrix(cited);
  const peerText = `${summary} peer-${randomUUID()}`;
  const peer = await publishPeerSummary(peerText);
  return { ...fixture, cited, peer, peerText };
}

it("accepts the synthesized answer for a lexical Brief over a cited Evidence Matrix's summary and its peer when nothing requeues", async () => {
  // The control for the requeue below: the same fixture, provider response and entry, only no writer.
  const { connection, cited, peer, peerText, named } = await markedEvidenceMatrixPage();
  const requests: { stage: Stage; body: string }[] = [];
  const sends = fakeProvider(undefined, requests);
  const reply = await runTool(config, runId, token, brief, { ...input, mode: "lexical" });
  expect(reply.statusCode, reply.body).toBe(200);
  expect(sends).toEqual(["synthesis"]);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.body).toContain(cited);
  expect(requests[0]!.body).toContain(peerText);
  const body = reply.json();
  expect(body).toMatchObject({ ok: true, tool: brief, brief: { synthesized: true, answer: "Synthesized lattice answer." } });
  expect(body.items.map((item: { object_id: string }) => item.object_id).sort()).toEqual([project, peer].sort());
  expect(await named()).toEqual([connection]);
});

it.each(["search", "brief"] as const)(
  "waits in its reply closure's Project phase behind the formal synthesis requeue holding a cited Evidence Matrix's Project, then withholds from a %s reply the summary it rewrote, keeping the rest of the page",
  async entry => {
    const { connection, denying, requeue, named, cited, peer, peerText } = await markedEvidenceMatrixPage();
    const tool = entry === "search" ? search : brief;
    const writer = await db.pool.connect();
    const requests: { stage: Stage; body: string }[] = [];
    let settled = false;
    let requeued: boolean | undefined;
    let pending: ReturnType<typeof runTool> | undefined;
    try {
      await writer.query("BEGIN");
      const { rows: [{ pid }] } = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      // The formal requeue holds the research Project `FOR UPDATE`, the Operation row and the rewritten matrix row,
      // uncommitted, before the reply's closure starts. A lexical Search has no Provider stage at all; the Brief's
      // synthesis admission has committed and its request is parked in flight while the requeue takes its locks.
      const sends = fakeProvider(async stage => {
        if (stage === "synthesis") requeued = await requeue(writer);
      }, requests);
      if (entry === "search") requeued = await requeue(writer);
      pending = runTool(config, runId, token, tool, { ...input, mode: "lexical" }).finally(() => { settled = true; });
      await waitForBlockedBy(db.pool, pid, { settled: () => settled });
      expect(settled).toBe(false);
      expect(requeued).toBe(true);
      expect(sends).toEqual(entry === "brief" ? ["synthesis"] : []);
      // The synthesis request actually sent, before the requeue, carried the summary it is about to withdraw.
      expect(requests).toHaveLength(entry === "brief" ? 1 : 0);
      if (entry === "brief") {
        expect(requests[0]!.body).toContain(cited);
        expect(requests[0]!.body).toContain(peerText);
      }
      expect(await blockersOf(pid)).toEqual([]);
      // The reply guard's Project phase audience share: no Space egress advisory lock, and before either Run lock and
      // the matrix row, so the Run is free.
      const waiting = await soleWaiterOn(pid);
      expect(waiting.advisory).toBe(0);
      expect(waiting.query).toMatch(PROJECT_AUDIENCE_SHARE);
      await writer.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE NOWAIT", [runId]);
      expect(await named()).toEqual([connection]);
      await writer.query("COMMIT");
      const reply = await pending;
      expect(reply.statusCode, reply.body).toBe(200);
      const body = reply.json();
      // The control above accepts this same provider response: here the answer drawn from the withdrawn summary is
      // withheld while the peer on the same page stays.
      expect(body).toMatchObject({ ok: true, tool, items: [{ object_id: peer }] });
      expect(body.items).toHaveLength(1);
      if (entry === "brief") expect(body).toMatchObject({ brief: { synthesized: false, answer: null } });
      expect(JSON.stringify(body)).not.toContain(project);
      expect(JSON.stringify(body)).not.toContain(cited);
      expect(sends).toEqual(entry === "brief" ? ["synthesis"] : []);
      expect(requests).toHaveLength(entry === "brief" ? 1 : 0);
      expect(await named()).toEqual([denying]);
      expect(await runArtifacts()).toBe(0);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
      await pending;
    }
  },
);
