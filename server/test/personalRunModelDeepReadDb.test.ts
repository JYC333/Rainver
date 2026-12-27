import { runtimeConfig } from "./support/runtimeConfig.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { PERSONAL_ACCOUNT_READ_ACTION, type PersonalAccountReadResult } from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { briefingWorld, SPACE, PROJECT, OWNER, AGENT, PROFILE, CONNECTION } from "./support/briefingFixture.js";
import { syncBuiltinPrompts } from "../src/modules/prompts/builtins.js";
import { startDeepReading } from "../src/modules/sources/deepReading/service.js";
import { agentReadingDocument, saveSourceReadingDocument } from "../src/modules/sources/materialProcessing/documents.js";
import { readAccount } from "../src/modules/systemActions/moduleReads.js";
import { entryDelivery } from "../src/modules/agents/personalAccountDelivery.js";
import { personalSourceRelease, type SourceDependencyCollector } from "../src/modules/agents/personalSourceRelease.js";
import { updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import type { AgentRunRecord } from "../src/modules/runs/repository.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import type { RetrievalEgressDestination } from "../src/modules/retrieval/egress/egressPolicy.js";
import { createPersonalAssistantSession } from "../src/modules/agents/personalAssistant.js";
import { providerProxyLeases } from "../src/modules/providers/proxy/lease.js";
import { PgRunToolIdentityRepository } from "../src/modules/runs/runToolIdentityRepository.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import { buildRunToolGrants } from "../src/modules/systemActions/runToolGrants.js";
import { dispatchToolAllowance } from "../src/modules/systemActions/scenarioToolAllowance.js";
import { operationRuntime } from "../src/modules/systemActions/operations/runtime.js";
import type { OperationActor } from "@rainver/protocol";
import { seedAgentWithVersion, seedRun } from "./support/domainSeeds.js";
import { interleaveLaunch } from "./support/launchInterleave.js";
import { runTool } from "./support/runTool.js";

// A Run listed for the Web personal Assistant's model carries the Run's own text, never what it was given: a
// formal deep read retains the Source's original in its contract snapshot, which the browser DTO keeps and the
// model's projection drops, and the Run's text is released only as the Source it read releases it, judged for
// the launch's actual destination. Real PostgreSQL, the formal deep-reading writer, synthetic destinations.
const db = useTestDatabase(import.meta.filename, { max: 6 });
const w = briefingWorld(db);
const identity = { spaceId: SPACE, userId: OWNER };
let root = "", itemId = "", originalId = "";
const config = () => runtimeConfig({ ...w.config(), rainverHome: root, artifactStorageRoot: join(root, "artifacts"), sandboxRoot: join(root, "sandbox") });

beforeEach(async () => {
  if (!db.available) return;
  root = await mkdtemp(join(tmpdir(), "run-model-deep-read-"));
  await w.seed();
  await syncBuiltinPrompts(db.pool, config().catalogRoot, ["reading.project_investigation"]);
  // A Source whose content its policy lets reach an external model provider, as its consent does.
  await db.pool.query(`UPDATE source_connections SET capture_policy='extract_text',
      policy_json=policy_json||'{"retention_policy":"full_text","schema_version":1,"source_egress_class":"external_provider_allowed"}'::jsonb,
      consent_json=$2::jsonb WHERE id=$1`, [CONNECTION, JSON.stringify({
    schema_version: 1, owner_user_id: OWNER, allowed_reader_user_ids: [OWNER], allowed_agent_ids: [], allow_space_admins: false,
    allow_local_provider_egress: true, allow_external_model_egress: true,
  })]);
  itemId = await w.material("Evidence material", { uri: "https://news.test/deep" });
  await db.pool.query("UPDATE source_items SET project_id=$2 WHERE id=$1", [itemId, PROJECT]);
  originalId = (await saveSourceReadingDocument(db.pool, { spaceId: SPACE, itemId, document: {
    ...agentReadingDocument({ kind: "article", format: "source_text", syntax: "plain", text: "Synthetic retained original wording.", sources: ["https://news.test/deep"] }, "https://news.test/deep"),
    extraction_method: "plain_text_v1",
  } })).snapshotId;
});

afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });

describe("a deep read Run given to the personal Assistant's model (real Postgres)", () => {
  it("drops the retained original and releases the Run's text only as the Source it read releases it to the launch's destination, attributed to that Source", async () => {
    await updateSpaceRetrievalSettings(db.pool, SPACE, { external_egress_enabled: true });
    const started = await startDeepReading(db.pool, config(), identity, PROJECT, itemId, { agent_id: AGENT, runtime_profile_id: PROFILE }) as { run_id: string };
    const runId = started.run_id;
    // The formal writer retained the original in the Run's contract (`deep_read.original`).
    const contract = (await db.pool.query("SELECT contract_snapshot_json AS c FROM runs WHERE id=$1", [runId])).rows[0].c;
    expect(contract.workflow_input_json.deep_read.original).toMatchObject({ snapshot_id: originalId, plain_text: expect.stringContaining("Synthetic retained original wording") });
    await db.pool.query(`UPDATE runs r SET status='running', started_at=now(), runtime_profile_id=p.id, runtime_key=p.runtime_key,
        runtime_profile_snapshot_json=to_jsonb(p) FROM agent_runtime_profiles p WHERE r.id=$1 AND p.id=r.requested_runtime_profile_id`, [runId]);
    await db.pool.query("UPDATE runs SET status='succeeded', output_json=$2::jsonb WHERE id=$1", [runId, JSON.stringify({ text: "Synthetic deep reading analysis" })]);

    // The browser's Runs page keeps its DTO, the contract with the original included.
    const read = await readAccount(db.pool, { userId: OWNER, config: config() }, { kind: "entry", read: "runs.list", space_id: SPACE, query: { limit: "50" } });
    expect(JSON.stringify(read)).toContain("Synthetic retained original wording");
    expect(JSON.stringify(read)).toContain("Synthetic deep reading analysis");

    const deliver = async (destination: RetrievalEgressDestination) => {
      const collected: SourceDependencyCollector = new Map();
      const release = personalSourceRelease(db.pool, { agent_id: AGENT, space_id: SPACE } as AgentRunRecord, OWNER, collected, async () => destination);
      const delivery = await entryDelivery(db.pool, OWNER, read as Extract<PersonalAccountReadResult, { kind: "entry" }>, async spaces => new Map(spaces.map(space => [space, null])), release, config());
      return { delivery, collected, text: JSON.stringify(delivery) };
    };
    const external = await deliver("external_provider");
    expect(external.delivery).toMatchObject({ delivered: true, count: 1 });
    expect(external.text).toContain("Synthetic deep reading analysis");
    for (const hidden of ["Synthetic retained original wording", "contract_snapshot_json", "workflow_input_json"]) expect(external.text).not.toContain(hidden);
    // Attributed to the Run and the Source item, retained original (its snapshot and body Artifact, each through
    // its own gate) and connection its text was derived from.
    const sources = external.delivery.delivered ? external.delivery.sources.get(SPACE) : [];
    const originalArtifact = (await db.pool.query("SELECT artifact_id FROM source_snapshots WHERE id=$1", [originalId])).rows[0].artifact_id as string;
    expect(sources).toEqual(expect.arrayContaining([
      { resource_type: "run", id: runId, ownGate: true }, { resource_type: "source_item", id: itemId },
      { resource_type: "source_snapshot", id: originalId, ownGate: true }, { resource_type: "artifact", id: originalArtifact, ownGate: true },
    ]));
    const recorded = external.collected.get(SPACE)!;
    expect(Object.keys(recorded.connections)).toContain(CONNECTION);
    // The item through its own read gate, in full; the Run, snapshot and Artifact through their own, at their level
    // and grant generation.
    expect(recorded.roots).toEqual(expect.arrayContaining([
      { resource_type: "source_item", id: itemId, gate: "item", level: "full", generation: expect.any(String) },
      { resource_type: "run", id: runId, gate: "run", level: "full", generation: expect.any(String) },
      { resource_type: "source_snapshot", id: originalId, gate: "snapshot", level: "full", generation: expect.any(String) },
      { resource_type: "artifact", id: originalArtifact, gate: "artifact", level: "full", generation: expect.any(String) },
    ]));

    // The Run's own page (`runs.get`): the browser keeps its DTO with the readable Tasks the Run worked on; the
    // model receives the same projection without them — a Task title is the Task's content, judged by a gate the
    // model channel does not pin — so neither the model, its ledger nor its notices carry or name the Task.
    const taskId = await w.task("Synthetic linked task");
    await db.pool.query("INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) VALUES(gen_random_uuid(),$1,$2,$3,'primary',now())", [SPACE, taskId, runId]);
    const detail = await readAccount(db.pool, { userId: OWNER, config: config() }, { kind: "entry", read: "runs.get", space_id: SPACE, params: { runId } });
    expect(JSON.stringify(detail)).toContain("Synthetic retained original wording");
    expect(detail).toMatchObject({ result: { id: runId, linked_tasks: [{ id: taskId, title: "Synthetic linked task" }], invocation_snapshots: [], workspace_changes: [] } });
    const page = await entryDelivery(db.pool, OWNER, detail as Extract<PersonalAccountReadResult, { kind: "entry" }>,
      async spaces => new Map(spaces.map(space => [space, null])),
      personalSourceRelease(db.pool, { agent_id: AGENT, space_id: SPACE } as AgentRunRecord, OWNER, new Map(), async () => "external_provider"));
    const pageText = JSON.stringify(page);
    expect(page).toMatchObject({ delivered: true, count: 1 });
    expect(pageText).toContain("Synthetic deep reading analysis");
    for (const hidden of ["Synthetic retained original wording", "contract_snapshot_json", "invocation_snapshots", "workspace_changes",
      "Synthetic linked task", "linked_tasks", taskId]) expect(pageText).not.toContain(hidden);
    expect(page.delivered ? page.sources.get(SPACE) : []).toEqual(expect.arrayContaining([
      { resource_type: "run", id: runId, ownGate: true }, { resource_type: "source_snapshot", id: originalId, ownGate: true },
    ]));
    expect((page.delivered ? page.sources.get(SPACE) : [])!.some(pointer => pointer.resource_type === "task")).toBe(false);
    const missing = await readAccount(db.pool, { userId: OWNER, config: config() }, { kind: "entry", read: "runs.get", space_id: SPACE, params: { runId: "00000000-0000-4000-8000-000000000000" } });
    expect(missing).toMatchObject({ error: { status: 404 } });

    // The Source consents to local processing only: an external model receives nothing of the Run's text, a local one does.
    await db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allow_external_model_egress}','false'),
        policy_json=jsonb_set(policy_json,'{source_egress_class}','"local_provider_allowed"') WHERE id=$1`, [CONNECTION]);
    const withheld = await deliver("external_provider");
    // The model's page is read again over the rows it may receive (`releasablePage`): the Run, which its page no longer
    // lists (below), is not given; the row the earlier read showed is counted withheld for the card alone.
    expect(withheld.delivery).toMatchObject({ delivered: true, count: 0, withheld: 1, result: { result: { items: [], limit: 50, offset: 0 } } });
    expect(withheld.text).not.toContain("Synthetic deep reading analysis");
    expect(withheld.collected.size).toBe(0);
    // The reading Run's own domain gate (`readingRunReadable`) now refuses it — its launch read the Source for an
    // external runtime — so its page lists it no more: the model's page, read again over the rows it may receive
    // (`releasablePage`), gives nothing of it even to a local model, and the row the earlier read showed stays on the card.
    const reread = await readAccount(db.pool, { userId: OWNER, config: config() }, { kind: "entry", read: "runs.list", space_id: SPACE, query: { limit: "50" } });
    expect(JSON.stringify(reread)).not.toContain(runId);
    const local = await deliver("local_provider");
    expect(local.delivery).toMatchObject({ delivered: true, count: 0, withheld: 1, result: { result: { items: [], limit: 50, offset: 0 } } });
    expect(local.text).not.toContain("Synthetic deep reading analysis");
    expect(local.collected.size).toBe(0);
  });

  it("holds the upstream reading Run's Provider, its grant and network route in the release's final locks, the receiving Assistant on another Provider: a revocation or route change committed after the release's snapshot fails it with 40001 and the read run again gives the Run without its text; one arriving later waits for its commit", async () => {
    // Two trusted local Providers: the deep read Run's own (`upstream`, routed through a profile that bypasses its proxy
    // for the endpoint) and the receiving Assistant's (`assistant`). The Source consents to local models alone.
    const upstream = randomUUID(), assistant = randomUUID(), profile = randomUUID();
    for (const provider of [upstream, assistant]) {
      await db.pool.query(
        `INSERT INTO model_providers (id,space_id,owner_user_id,name,provider_type,base_url,default_model,enabled,capabilities_json,config_json,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'openai','http://127.0.0.1:11434/v1','llama3',true,'{}'::jsonb,$5::jsonb,now(),now())`,
        [provider, SPACE, OWNER, `Local ${provider.slice(0, 4)}`, JSON.stringify({ deployment: "trusted_local", openai_compatible_base_url: "http://127.0.0.1:11434/v1" })]);
      await db.pool.query(
        `INSERT INTO model_provider_space_grants (id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$4,true,false,now(),now())`, [randomUUID(), provider, SPACE, OWNER]);
    }
    await db.pool.query(
      `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
       VALUES ($1,$2,'Synthetic proxy','http_proxy','http://proxy.synthetic.test:3128','127.0.0.1',true,now(),now())`, [profile, SPACE]);
    await db.pool.query("UPDATE model_provider_space_grants SET network_profile_id=$2 WHERE provider_id=$1", [upstream, profile]);
    const started = await startDeepReading(db.pool, config(), identity, PROJECT, itemId, { agent_id: AGENT, runtime_profile_id: PROFILE }) as { run_id: string };
    const runId = started.run_id;
    const binding = (provider: string) => JSON.stringify({ backend_mode: "model_provider", model_provider_id: provider, model_name: "llama3" });
    await db.pool.query(`UPDATE runs SET status='succeeded', started_at=now(), runtime_profile_id=requested_runtime_profile_id,
        runtime_profile_selection_source='explicit', runtime_key='opencode', model_provider_id=$2,
        runtime_profile_snapshot_json=$3::jsonb, output_json=$4::jsonb WHERE id=$1`,
      [runId, upstream, binding(upstream), JSON.stringify({ text: "Synthetic routed deep reading analysis" })]);
    await db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allow_external_model_egress}','false'),
        policy_json=jsonb_set(policy_json,'{source_egress_class}','"local_provider_allowed"') WHERE id=$1`, [CONNECTION]);

    const read = await readAccount(db.pool, { userId: OWNER, config: config() }, { kind: "entry", read: "runs.get", space_id: SPACE, params: { runId } });
    expect(read).toMatchObject({ result: { id: runId } });
    // The Assistant's launch, bound to its own Provider: its destination is judged (and held) by the release's default.
    const receiving = { agent_id: AGENT, space_id: SPACE, model_provider_id: assistant, runtime_key: "opencode",
      runtime_profile_snapshot_json: JSON.parse(binding(assistant)) } as unknown as AgentRunRecord;
    const deliver = async (tx: Queryable) => {
      const delivery = await entryDelivery(tx, OWNER, read as Extract<PersonalAccountReadResult, { kind: "entry" }>,
        async spaces => new Map(spaces.map(space => [space, null])), personalSourceRelease(tx, receiving, OWNER, new Map()), config());
      return { delivery, text: JSON.stringify(delivery) };
    };
    const given = await deliver(db.pool);
    expect(given.delivery).toMatchObject({ delivered: true, count: 1 });
    expect(given.text).toContain("Synthetic routed deep reading analysis");

    const grant = (enabled: boolean) => db.pool.query("UPDATE model_provider_space_grants SET enabled=$3 WHERE provider_id=$1 AND space_id=$2", [upstream, SPACE, enabled]);
    const route = (bypass: boolean) => db.pool.query("UPDATE network_profiles SET no_proxy=$2 WHERE id=$1", [profile, bypass ? "127.0.0.1" : ""]);
    const holder = await db.pool.connect(), other = await db.pool.connect();
    try {
      // A release in progress holds the upstream Provider, its grant and its profile: a revocation, a Provider change or a
      // route change arriving later waits for its commit (here past the lock timeout), whichever Provider the Assistant uses.
      await holder.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      expect((await deliver(holder)).delivery).toMatchObject({ delivered: true, count: 1 });
      await other.query("SET lock_timeout = '300ms'");
      for (const [statement, values] of [
        ["UPDATE model_provider_space_grants SET enabled=false WHERE provider_id=$1 AND space_id=$2", [upstream, SPACE]],
        ["UPDATE model_providers SET enabled=false WHERE id=$1", [upstream]],
        ["UPDATE network_profiles SET no_proxy='' WHERE id=$1", [profile]],
      ] as const) {
        await expect(other.query(statement, [...values]), statement).rejects.toMatchObject({ code: "55P03" });
      }
      await holder.query("ROLLBACK");

      // Committed after the release's snapshot: its lock fails with 40001, and the read run again gives the Run without its text.
      for (const [label, change, restore] of [["grant", () => grant(false), () => grant(true)], ["route", () => route(false), () => route(true)]] as const) {
        await holder.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await holder.query("SELECT 1");
        await change();
        await expect(deliver(holder), label).rejects.toMatchObject({ code: "40001" });
        await holder.query("ROLLBACK");
        // The Run's own gate (its domain gate included) refuses it now: the page names the Run without its text.
        const again = await deliver(db.pool);
        expect(again.text, label).not.toContain("Synthetic routed deep reading analysis");
        expect(again.delivery.delivered && again.delivery.sources.get(SPACE), label).toEqual([{ resource_type: "run", id: runId, carriesContent: false }]);
        await restore();
        expect((await deliver(db.pool)).delivery).toMatchObject({ delivered: true, count: 1 });
      }
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      other.release();
    }
  });
  it("holds the receiving launch's Provider and every upstream reading Run's Provider in one phased order across Spaces, from the formal account read beside the formal profile delete: no grant or profile is held while a Provider row is awaited, the delete and the read both complete, and the final grants and actual network profile stay held to the release's commit", async () => {
    // The personal Assistant's launch in OWNER's Personal Space on Provider A, whose grant there names profile P; it
    // reads (formal `personal_account_read`) the Team Space's deep read Run, bound to Provider B, whose own row names P.
    // A sorts before B. The formal delete of P takes B's row, then P's key, then A's grant: a release holding A's grant
    // while it waits for B's row would wait on a delete waiting for that grant.
    const home = randomUUID(), profile = randomUUID();
    const [providerA, providerB] = (await db.pool.query<{ id: string }>("SELECT id FROM unnest($1::varchar[]) id ORDER BY id",
      [[randomUUID(), randomUUID()]])).rows.map(row => row.id) as [string, string];
    await db.pool.query("INSERT INTO spaces (id,name,type,created_by_user_id,created_at,updated_at) VALUES ($1,'Home','personal',$2,now(),now())", [home, OWNER]);
    await db.pool.query("INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'owner','active',now(),now())", [randomUUID(), home, OWNER]);
    for (const space of [home, SPACE]) await updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: true });
    await db.pool.query(
      `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
       VALUES ($1,$2,'Synthetic proxy','http_proxy','http://proxy.synthetic.test:3128','',true,now(),now())`, [profile, home]);
    for (const [provider, named] of [[providerA, null], [providerB, profile]] as const) {
      await db.pool.query(
        `INSERT INTO model_providers (id,space_id,owner_user_id,name,provider_type,base_url,default_model,enabled,network_profile_id,capabilities_json,config_json,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'openai','https://api.synthetic.test/v1','gpt-synthetic',true,$5,'{}'::jsonb,'{}'::jsonb,now(),now())`,
        [provider, home, OWNER, `Provider ${provider.slice(0, 4)}`, named]);
    }
    const grantOf = async (provider: string, space: string, named: string | null) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO model_provider_space_grants (id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,network_profile_id,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$4,true,false,$5,now(),now())`, [id, provider, space, OWNER, named]);
      return id;
    };
    const grantA = await grantOf(providerA, home, profile), grantB = await grantOf(providerB, SPACE, null);

    // The upstream: a formal deep read in the Team Space, its Run bound to B.
    const started = await startDeepReading(db.pool, config(), identity, PROJECT, itemId, { agent_id: AGENT, runtime_profile_id: PROFILE }) as { run_id: string };
    const upstream = started.run_id;
    await db.pool.query(`UPDATE runs SET status='succeeded', started_at=now(), runtime_profile_id=requested_runtime_profile_id,
        runtime_profile_selection_source='explicit', runtime_key='opencode', model_provider_id=$2,
        runtime_profile_snapshot_json=$3::jsonb, output_json=$4::jsonb WHERE id=$1`,
      [upstream, providerB, JSON.stringify({ backend_mode: "model_provider", model_provider_id: providerB, model_name: "gpt-synthetic" }),
        JSON.stringify({ text: "Synthetic cross-Space deep reading analysis" })]);

    // The receiving launch: a running personal Assistant turn bound to A, its turn disclosing the Team Space, with the
    // proxy lease minted for exactly this launch.
    const assistant = randomUUID(), version = randomUUID(), run = randomUUID(), launch = randomUUID();
    await seedAgentWithVersion(db.pool, { agent: assistant, version, space: home, owner: OWNER });
    await db.pool.query("UPDATE agents SET agent_kind='system_assistant',project_id=NULL WHERE id=$1", [assistant]);
    await seedRun(db.pool, { id: run, space: home, owner: OWNER, agent: assistant, version, existingAgent: true });
    const session = await createPersonalAssistantSession(db.pool, home, OWNER);
    const allowance = [...dispatchToolAllowance(), PERSONAL_ACCOUNT_READ_ACTION];
    await db.pool.query(
      `UPDATE runs SET status='running',project_id=NULL,session_id=$2,instructed_by_user_id=$3,owner_user_id=$3,visibility='private',
              trigger_origin='manual',parent_run_id=NULL,model_provider_id=$5,model_override_json='{"wechat_personal_reply":true}'::jsonb,
              permission_snapshot_json=$4::jsonb WHERE id=$1`,
      [run, session.id, OWNER, JSON.stringify({ tool_grants: await buildRunToolGrants(allowance, { allowed_tools: allowance }), scenario_tool_allowance: allowance }), providerA]);
    await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,created_at,updated_at)
        VALUES ($1,$2,$3,1,'running',$4,now(),now())`, [randomUUID(), home, run, launch]);
    const turn = await new PgSessionRepository(db.pool).addWechatPersonalMessage(home, OWNER, session.id, "turn");
    await db.pool.query("UPDATE messages SET run_id=$2, metadata_json=COALESCE(metadata_json,'{}'::jsonb) || jsonb_build_object('personal_model_sources',$3::jsonb) WHERE id=$1",
      [turn!.id, run, JSON.stringify([{ space_id: SPACE, notifies_members: false }])]);
    const token = await new PgRunToolIdentityRepository(db.pool).issue({ id: run, space_id: home }, 60_000, null, launch);
    const { runtime_key } = (await db.pool.query<{ runtime_key: string }>("SELECT runtime_key FROM runs WHERE id=$1", [run])).rows[0]!;
    const lease = providerProxyLeases.create({ space_id: home, run_id: run, provider_id: providerA } as never, {
      run_id: run, space_id: home, provider_id: providerA, launch_id: launch, local_destination: false, runtime_key,
      upstream_base_url: "https://api.synthetic.test/v1", model: null, ttl_ms: 120_000,
    });
    onTestFinished(() => providerProxyLeases.revoke(lease.id));
    const read = async () => {
      const response = await runTool(config(), run, token, PERSONAL_ACCOUNT_READ_ACTION, { kind: "entry", read: "runs.get", space_id: SPACE, params: { runId: upstream } });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    const given = await read();
    expect(given, JSON.stringify(given)).toMatchObject({ delivered: true });
    expect(JSON.stringify(given)).toContain("Synthetic cross-Space deep reading analysis");

    const blockedBy = (pid: number, waiters: number) => vi.waitUntil(async () => (await db.pool.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))", [pid])).rows[0].n >= waiters,
    { timeout: 10_000, interval: 20 });
    const blocker = await db.pool.connect(), probe = await db.pool.connect();
    const blockerPid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    try {
      // 1. A release waiting for B's Provider row (held by another writer) already holds A's — the Provider phase, in
      // id order — and no grant or profile yet: A's grant and P are free to take.
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM model_providers WHERE id=$1 FOR UPDATE", [providerB]);
      const waiting = read();
      await blockedBy(blockerPid, 1);
      await probe.query("BEGIN");
      await expect(probe.query("SELECT 1 FROM model_providers WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [providerA])).rejects.toMatchObject({ code: "55P03" });
      await probe.query("ROLLBACK");
      for (const [label, statement, values] of [
        ["A's grant", "SELECT 1 FROM model_provider_space_grants WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [grantA]],
        ["profile P", "SELECT 1 FROM network_profiles WHERE id=$1 FOR UPDATE NOWAIT", [profile]],
      ] as const) {
        await probe.query("BEGIN");
        expect((await probe.query(statement, [...values])).rows, label).toHaveLength(1);
        await probe.query("ROLLBACK");
      }
      await blocker.query("ROLLBACK");
      expect(await waiting).toMatchObject({ delivered: true });

      // 2. The formal profile delete waits for B's row, then the read arrives behind it. Once both have waited past the
      // deadlock check, B's row is let go: the delete takes it, P's key and A's grant (the read holds A's row alone),
      // deletes P and commits; the read, whose snapshot predates it, runs again and gives the Run on the route now.
      const { rows: [{ deadlock_timeout }] } = await db.pool.query<{ deadlock_timeout: string }>(
        "SELECT setting::int AS deadlock_timeout FROM pg_settings WHERE name='deadlock_timeout'");
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM model_providers WHERE id=$1 FOR UPDATE", [providerB]);
      const actor = {
        principal: { kind: "user", id: OWNER }, on_behalf_of_user_id: OWNER, agent_id: null, run_id: null, origin: "manual",
        effective_origin: "manual", root_run_id: null, continuation_hops: 0, surface: "web", space_id: home,
      } as unknown as OperationActor;
      // Every statement of the read's attempts (and the delete's, on the same server pool) is watched: the read may run
      // again on a fresh snapshot (40001), never as a deadlock's victim (40P01).
      const watched = await interleaveLaunch(config(), db.pool, /^$/, async () => undefined, async () => {
        const deleting = (await operationRuntime(config())).execute("network_profile.delete", { profile_id: profile }, actor, randomUUID(), randomUUID());
        await blockedBy(blockerPid, 1);
        const reading = read();
        // Queued behind the delete on B's row (its tuple lock is the delete's while that waits for the holder).
        await vi.waitUntil(async () => (await db.pool.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0].n >= 2,
        { timeout: 10_000, interval: 20 });
        await new Promise(resolve => setTimeout(resolve, Number(deadlock_timeout) + 300));
        await blocker.query("ROLLBACK");
        return { deleted: await deleting, after: await reading };
      });
      expect(watched.failures).not.toContain("40P01");
      const { deleted, after } = watched.result;
      expect(deleted.http_status, JSON.stringify(deleted)).toBeLessThan(300);
      expect((await db.pool.query("SELECT 1 FROM network_profiles WHERE id=$1", [profile])).rows).toEqual([]);
      expect((await db.pool.query("SELECT network_profile_id FROM model_providers WHERE id=$1", [providerB])).rows[0].network_profile_id).toBeNull();
      expect((await db.pool.query("SELECT network_profile_id FROM model_provider_space_grants WHERE id=$1", [grantA])).rows[0].network_profile_id).toBeNull();
      expect(after, JSON.stringify(after)).toMatchObject({ delivered: true });
      expect(JSON.stringify(after)).toContain("Synthetic cross-Space deep reading analysis");
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined);
      await probe.query("ROLLBACK").catch(() => undefined);
      blocker.release();
      probe.release();
    }

    // 3. Held to the release's commit: the launch's final grant and the network profile its grant names now, and the
    // upstream Provider with its grant in the Team Space — a change arriving while the read is open (here, at its audit
    // write) waits for it.
    const routed = randomUUID();
    await db.pool.query(
      `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
       VALUES ($1,$2,'Synthetic route','http_proxy','http://proxy.synthetic.test:3128','',true,now(),now())`, [routed, home]);
    await db.pool.query("UPDATE model_provider_space_grants SET network_profile_id=$2 WHERE id=$1", [grantA, routed]);
    const held: string[] = [];
    const pinned = await interleaveLaunch(config(), db.pool, /INSERT INTO content_access_logs/, async other => {
      const writer = await other.connect();
      try {
        await writer.query("SET lock_timeout = '300ms'");
        for (const [label, statement, values] of [
          ["the launch's grant", "UPDATE model_provider_space_grants SET enabled=false WHERE id=$1", [grantA]],
          ["the launch's network profile", "UPDATE network_profiles SET no_proxy='*' WHERE id=$1", [routed]],
          ["the upstream Provider", "UPDATE model_providers SET enabled=false WHERE id=$1", [providerB]],
          ["the upstream grant", "UPDATE model_provider_space_grants SET enabled=false WHERE id=$1", [grantB]],
        ] as const) {
          await writer.query(statement, [...values]).catch((error: { code?: string }) => { if (error.code === "55P03") held.push(label); else throw error; });
        }
      } finally {
        writer.release();
      }
    }, read);
    expect(pinned).toMatchObject({ fired: 1, begins: 1, result: { delivered: true } });
    expect(JSON.stringify(pinned.result)).toContain("Synthetic cross-Space deep reading analysis");
    expect(held).toEqual(["the launch's grant", "the launch's network profile", "the upstream Provider", "the upstream grant"]);
  });
});
