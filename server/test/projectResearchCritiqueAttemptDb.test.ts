import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { interceptProviderWindows, performQueuedProviderTask, providerTaskTestConfig, seedTestModelProvider } from "./support/providerTaskFixture.js";
import { __setNetworkRetryDelayForTests, __setProviderHttpClientForTests } from "../src/modules/providers/invocation/invocation.js";
import { __setProviderCommandStoreForTests, resolveProviderCommandStore } from "../src/modules/providers/commands/store.js";
import { openAiChatResponse } from "./support/piAiHttp.js";
import { useTestDatabase } from "./support/testDatabase.js";
import {
  ARCHIVE_MARKER, ADMIN, CONNECTION, OPERATION, OWNER, PEER, PROVIDER, SPACE,
  makeProviderLocal as makeLocal, nameLocalOnlySource as nameLocal, queueCritiqueAs,
  seedCritiqueCandidate, seedCritiqueWorld, useTransportDefaultModel as transportDefault,
} from "./support/critiqueAttemptFixture.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { ProjectResearchOrchestrator } from "../src/modules/projectResearch/orchestrator.js";
import { registerProjectResearchExecutionHandlers } from "../src/modules/projectResearch/executionRegistration.js";
import { authorizeResearchCritiqueAttempt, authorizeResearchCritiqueSend } from "../src/modules/projectResearch/critiqueAttemptAuthority.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";

// A synthesis critique's queued request renders the report Archive into its instruction.
// These cases queue it through the formal `queueCritique`, perform it through the
// `provider_task_run` preparer and worker, and capture every provider request with a local
// fake HTTP client: nothing leaves the process. Each attempt must re-prove the frozen Archive
// version, its readers, its Sources and the actual destination before anything is sent.

let CONFIG: ServerConfig = loadConfig({});
const db = useTestDatabase(import.meta.filename);
let sent: string[] = [];
/** The URL and request model of each captured send, in order. */
let wire: Array<{ url: string; model: unknown }> = [];
let failNext = 0;
/** Per-send scripted reply; `null` answers with the passing critique. */
let reply: ((index: number) => Response | null) | null = null;

beforeAll(async () => {
  if (!db.available) return;
  CONFIG = providerTaskTestConfig(db.connectionUri, "/tmp/rainver-research-critique-attempt-test");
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
  wire = [];
  failNext = 0;
  reply = null;
  __setNetworkRetryDelayForTests(async () => {});
  __setProviderHttpClientForTests({
    fetch: async (url: unknown, init?: { body?: unknown }) => {
      sent.push(String(init?.body ?? ""));
      wire.push({ url: String(url), model: (JSON.parse(String(init?.body ?? "{}")) as { model?: unknown }).model });
      const scripted = reply?.(sent.length - 1);
      if (scripted) return scripted;
      if (failNext > 0) { failNext -= 1; return new Response("{}", { status: 500 }); }
      return openAiChatResponse({ choices: [{ message: { content: JSON.stringify({ verdict: "pass", issues: [] }) } }], model: "test-model", usage: {} });
    },
  });
});

const seedCandidate = () => seedCritiqueCandidate(db.pool);
const queueCritique = (userId = PEER) => queueCritiqueAs(db.pool, userId);
const perform = (runId: string, attempts = 1, maxAttempts = 1) =>
  performQueuedProviderTask(CONFIG, { spaceId: SPACE, userId: PEER, runId, attempts, maxAttempts });

async function runStatus(runId: string): Promise<string> {
  return (await db.pool.query<{ status: string }>(`SELECT status FROM runs WHERE id=$1`, [runId])).rows[0]!.status;
}

const nameLocalOnlySource = (archiveId: string) => nameLocal(db.pool, archiveId);
const makeProviderLocal = () => makeLocal(db.pool);
const interceptWindows = (hooks: Parameters<typeof interceptProviderWindows>[1]) => interceptProviderWindows(CONFIG, hooks);
const revokePeer = () => db.pool.query(`UPDATE project_members SET status='revoked' WHERE user_id=$1`, [PEER]);

const useTransportDefaultModel = (runId: string) => transportDefault(db.pool, runId);

describe("synthesis critique attempt authority (real Postgres, captured provider)", () => {
  it("sends the frozen Archive version to its queued provider", async () => {
    if (!db.available) return;
    await seedCandidate();
    const runId = await queueCritique();
    await perform(runId);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(ARCHIVE_MARKER);
    expect(await runStatus(runId)).toBe("succeeded");
  });

  it("refuses an Archive rewritten after the critique was queued", async () => {
    if (!db.available) return;
    const { archiveId } = await seedCandidate();
    const runId = await queueCritique();
    await db.pool.query(`UPDATE artifacts SET content=replace(content, 'cohort 7', 'cohort 8') WHERE id=$1`, [archiveId]);
    await perform(runId);
    expect(sent).toEqual([]);
    expect(await runStatus(runId)).not.toBe("succeeded");
  });

  it("refuses a critique whose contract froze no Archive version", async () => {
    if (!db.available) return;
    await seedCandidate();
    const runId = await queueCritique();
    await db.pool.query(`UPDATE runs SET contract_snapshot_json=contract_snapshot_json #- '{workflow_input_json,project_research,archive_sha256}' WHERE id=$1`, [runId]);
    await perform(runId);
    expect(sent).toEqual([]);
  });

  it.each([
    ["the requester left the Project", () => db.pool.query(`UPDATE project_members SET status='revoked' WHERE user_id=$1`, [PEER])],
    ["the requester left the Space", () => db.pool.query(`UPDATE space_memberships SET status='removed' WHERE user_id=$1`, [PEER])],
    ["the Archive became its owner's private Artifact", () => db.pool.query(`UPDATE artifacts SET visibility='private' WHERE artifact_type='research_report.archive.v1'`)],
    ["the Archive was detached from its report Run", () => db.pool.query(`UPDATE artifacts SET run_id=NULL WHERE artifact_type='research_report.archive.v1'`)],
  ])("refuses once %s", async (_label, revoke) => {
    if (!db.available) return;
    await seedCandidate();
    const runId = await queueCritique();
    await revoke();
    await perform(runId);
    expect(sent).toEqual([]);
    expect(await runStatus(runId)).not.toBe("succeeded");
  });

  it("sends a local-only Source's Archive to a trusted local provider", async () => {
    if (!db.available) return;
    const { archiveId } = await seedCandidate();
    await nameLocalOnlySource(archiveId);
    await makeProviderLocal();
    const runId = await queueCritique();
    await perform(runId);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(ARCHIVE_MARKER);
  });

  it("refuses a local-only Source's Archive to an external provider", async () => {
    if (!db.available) return;
    const { archiveId } = await seedCandidate();
    await nameLocalOnlySource(archiveId);
    const runId = await queueCritique();
    await perform(runId);
    expect(sent).toEqual([]);
    expect(await runStatus(runId)).not.toBe("succeeded");
  });

  it("refuses once the requester no longer reads the Archive's Source", async () => {
    if (!db.available) return;
    const { archiveId } = await seedCandidate();
    await nameLocalOnlySource(archiveId);
    await makeProviderLocal();
    const runId = await queueCritique();
    await db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allowed_reader_user_ids}','[]') WHERE id=$1`, [CONNECTION]);
    await perform(runId);
    expect(sent).toEqual([]);
  });

  it("refuses an external provider once the Space turns external egress off", async () => {
    if (!db.available) return;
    await seedCandidate();
    const runId = await queueCritique();
    const { updateSpaceRetrievalSettings } = await import("../src/modules/retrieval/settings.js");
    await updateSpaceRetrievalSettings(db.pool, SPACE, { external_egress_enabled: false }, { actorUserId: OWNER });
    await perform(runId);
    expect(sent).toEqual([]);
  });

  it("re-proves every retry: a failed first attempt is not a pass for the next one", async () => {
    if (!db.available) return;
    await seedCandidate();
    const runId = await queueCritique();
    failNext = 100;
    // A retryable failure throws, which is what gives the Job its next attempt.
    await expect(perform(runId, 1, 2)).rejects.toThrow();
    expect(sent.length).toBeGreaterThan(0);
    failNext = 0;
    expect(await runStatus(runId)).not.toBe("succeeded");
    await db.pool.query(`UPDATE project_members SET status='revoked' WHERE user_id=$1`, [PEER]);
    sent = [];
    await perform(runId, 2, 2);
    expect(sent).toEqual([]);
    expect(await runStatus(runId)).not.toBe("succeeded");
  });

  it("refuses an attempt reaching another provider or model than the one frozen", async () => {
    if (!db.available) return;
    await seedCandidate();
    const runId = await queueCritique();
    const run = (await db.pool.query(`SELECT id,space_id,project_id,instructed_by_user_id,contract_snapshot_json FROM runs WHERE id=$1`, [runId])).rows[0];
    await expect(withQueryableTransaction(db.pool, tx => authorizeResearchCritiqueAttempt(tx, run, { provider_id: randomUUID(), model: "test-model" })))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(withQueryableTransaction(db.pool, tx => authorizeResearchCritiqueAttempt(tx, run, { provider_id: PROVIDER, model: null })))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(withQueryableTransaction(db.pool, tx => authorizeResearchCritiqueAttempt(tx, run, { provider_id: PROVIDER, model: "test-model" })))
      .resolves.toBeUndefined();
  });
});

describe("synthesis critique send authority: the actual target at each physical send", () => {
  it("judges and sends one target: the resolved endpoint and the frozen model", async () => {
    if (!db.available) return;
    await seedCandidate();
    const runId = await queueCritique();
    await perform(runId);
    expect(wire).toEqual([{ url: "https://example.invalid/v1/chat/completions", model: "test-model" }]);
    expect(await runStatus(runId)).toBe("succeeded");
  });

  it("sends a local-only Source's Archive to the trusted local endpoint it judged", async () => {
    if (!db.available) return;
    const { archiveId } = await seedCandidate();
    await nameLocalOnlySource(archiveId);
    await makeProviderLocal();
    const runId = await queueCritique();
    await perform(runId);
    expect(wire).toEqual([{ url: "http://127.0.0.1:11434/v1/chat/completions", model: "test-model" }]);
  });

  it("judges the transport's default model when neither the Run nor the Provider names one", async () => {
    if (!db.available) return;
    await seedCandidate();
    const runId = await queueCritique();
    await useTransportDefaultModel(runId);
    await perform(runId);
    expect(wire).toEqual([{ url: "https://example.invalid/v1/chat/completions", model: "gpt-4o-mini" }]);
    expect(await runStatus(runId)).toBe("succeeded");
  });

  it.each([
    ["the external target's Provider is redeclared a trusted local deployment", true, () => makeProviderLocal()],
    ["the Provider's base URL moves to another host", false,
      () => db.pool.query(`UPDATE model_providers SET base_url='https://other.invalid/v1' WHERE id=$1`, [PROVIDER])],
  ])("refuses when, after the call resolved its target, %s", async (_label, localOnly, replace) => {
    if (!db.available) return;
    const { archiveId } = await seedCandidate();
    if (localOnly) await nameLocalOnlySource(archiveId);
    const runId = await queueCritique();
    interceptWindows({ afterTarget: replace });
    await perform(runId);
    expect(wire).toEqual([]);
    expect(await runStatus(runId)).not.toBe("succeeded");
  });

  it("refuses when the Provider's default model changes after the call resolved its target", async () => {
    if (!db.available) return;
    await seedCandidate();
    const runId = await queueCritique();
    await useTransportDefaultModel(runId);
    interceptWindows({ afterTarget: () => db.pool.query(`UPDATE model_providers SET default_model='other-model' WHERE id=$1`, [PROVIDER]) });
    await perform(runId);
    expect(wire).toEqual([]);
  });

  it.each([
    ["the requester leaves the Project", false, () => revokePeer()],
    ["the Archive is rewritten", false,
      () => db.pool.query(`UPDATE artifacts SET content=replace(content, 'cohort 7', 'cohort 8') WHERE artifact_type='research_report.archive.v1'`)],
    ["the Space turns external egress off", false, async () => {
      const { updateSpaceRetrievalSettings } = await import("../src/modules/retrieval/settings.js");
      await updateSpaceRetrievalSettings(db.pool, SPACE, { external_egress_enabled: false }, { actorUserId: OWNER });
    }],
    ["the Source owner stops admitting the requester", true,
      () => db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allowed_reader_user_ids}','[]') WHERE id=$1`, [CONNECTION])],
  ])("sends nothing once %s after the attempt was authorized and before its fetch", async (_label, localOnly, revoke) => {
    if (!db.available) return;
    const { archiveId } = await seedCandidate();
    if (localOnly) { await nameLocalOnlySource(archiveId); await makeProviderLocal(); }
    const runId = await queueCritique();
    interceptWindows({ afterAttemptCommit: (attempt) => attempt === 1 ? revoke() : Promise.resolve() });
    await perform(runId);
    expect(sent).toHaveLength(0);
    expect(await runStatus(runId)).not.toBe("succeeded");
  });

  const invalidCritique = () => openAiChatResponse({ choices: [{ message: { content: JSON.stringify({ unexpected: true }) } }], model: "test-model", usage: {} });
  const paths: Array<[string, () => Promise<void>]> = [
    ["a same-key retry", async () => { reply = (i) => i === 0 ? new Response("{}", { status: 500 }) : null; }],
    ["the next key of the pool", async () => {
      await resolveProviderCommandStore(CONFIG).addPoolCredential(SPACE, OWNER, PROVIDER, { api_key: "second-test-key" });
      reply = (i) => i === 0 ? new Response("{}", { status: 401 }) : null;
    }],
    ["the structured-output correction", async () => { reply = (i) => i === 0 ? invalidCritique() : null; }],
  ];
  it.each(paths)("unrevoked, %s reaches a second send carrying the Archive", async (_label, script) => {
    if (!db.available) return;
    await seedCandidate();
    const runId = await queueCritique();
    await script();
    await perform(runId);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain(ARCHIVE_MARKER);
    expect(await runStatus(runId)).toBe("succeeded");
  });

  it.each(paths)("re-proves %s at its own send: revoked after its attempt was authorized, it is not sent", async (_label, script) => {
    if (!db.available) return;
    await seedCandidate();
    const runId = await queueCritique();
    await script();
    interceptWindows({ afterAttemptCommit: (attempt) => attempt === 2 ? revokePeer() : Promise.resolve() });
    await perform(runId);
    expect(sent).toHaveLength(1);
    expect(await runStatus(runId)).not.toBe("succeeded");
  });

  it("accepts only the target the current configuration gives: endpoint origin, model and provider", async () => {
    if (!db.available) return;
    await seedCandidate();
    const runId = await queueCritique();
    const run = (await db.pool.query(`SELECT id,space_id,project_id,instructed_by_user_id,contract_snapshot_json FROM runs WHERE id=$1`, [runId])).rows[0];
    const target = {
      provider_id: PROVIDER, home_space_id: SPACE, provider_type: "openai", base_url: "https://example.invalid/v1",
      deployment: "cloud" as "cloud" | "trusted_local", network_profile_id: null, model: "test-model",
      network_profile_digest: null as string | null, endpoint: "https://example.invalid/v1/chat/completions",
      route: "direct" as "direct" | "proxy",
    };
    const send = (overrides: Partial<typeof target>) =>
      withQueryableTransaction(db.pool, tx => authorizeResearchCritiqueSend(tx, run, { ...target, ...overrides }));
    await expect(send({})).resolves.toBeUndefined();
    await expect(send({ model: "gpt-4o-mini" })).rejects.toMatchObject({ statusCode: 409 });
    await expect(send({ endpoint: "https://elsewhere.invalid/v1/chat/completions" })).rejects.toMatchObject({ statusCode: 409 });
    await expect(send({ base_url: "https://elsewhere.invalid/v1" })).rejects.toMatchObject({ statusCode: 409 });
    await expect(send({ deployment: "trusted_local" })).rejects.toMatchObject({ statusCode: 409 });
    // A route the transport would not take to this endpoint under the profile held now.
    await expect(send({ route: "proxy" })).rejects.toMatchObject({ statusCode: 409 });
    await expect(send({ provider_id: randomUUID() })).rejects.toMatchObject({ statusCode: 403 });
  });

  it("never sends a fallback Provider the critique was not queued for", async () => {
    if (!db.available) return;
    await seedCandidate();
    const fallback = await seedTestModelProvider(db.pool, { space: SPACE, owner: OWNER, config: CONFIG });
    await db.pool.query(`UPDATE model_providers SET base_url='https://fallback.invalid/v1' WHERE id=$1`, [fallback]);
    await db.pool.query(`UPDATE model_providers SET config_json=jsonb_build_object('fallback_provider_ids', jsonb_build_array($2::text)) WHERE id=$1`, [PROVIDER, fallback]);
    const runId = await queueCritique();
    failNext = 100;
    await perform(runId);
    expect(wire.length).toBeGreaterThan(0);
    expect(wire.every((send) => send.url.startsWith("https://example.invalid/"))).toBe(true);
    expect(await runStatus(runId)).not.toBe("succeeded");
  });
});

describe("synthesis critique actor: the formal coordinator queues it only as a reader of the Project and its Archive", () => {
  const critiqueRuns = async () => (await db.pool.query<{ instructed_by_user_id: string }>(
    `SELECT instructed_by_user_id FROM runs WHERE contract_snapshot_json->'workflow_input_json'->'project_research'->>'stage_key'='synthesis_critique'`,
  )).rows;
  const reconcile = () => new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

  it("passes over a Space admin who does not read the Project and queues the Project owner", async () => {
    if (!db.available) return;
    await seedSpaceMember(db.pool, { space: SPACE, user: ADMIN, role: "admin" });
    await seedCandidate();
    await reconcile();
    expect(await critiqueRuns()).toEqual([{ instructed_by_user_id: OWNER }]);
    const runId = (await db.pool.query<{ id: string }>(
      `SELECT id FROM runs WHERE contract_snapshot_json->'workflow_input_json'->'project_research'->>'stage_key'='synthesis_critique'`,
    )).rows[0]!.id;
    await perform(runId);
    expect(sent).toHaveLength(1);
    expect(await runStatus(runId)).toBe("succeeded");
  });

  it("queues no critique when no project writer candidate reads its report Archive", async () => {
    if (!db.available) return;
    await seedSpaceMember(db.pool, { space: SPACE, user: ADMIN, role: "admin" });
    const { archiveId } = await seedCandidate();
    // The Archive becomes a Project member's private Artifact: neither the Project owner nor the admin reads it.
    await db.pool.query(`UPDATE artifacts SET visibility='private', owner_user_id=$2 WHERE id=$1`, [archiveId, PEER]);
    await reconcile();
    expect(await critiqueRuns()).toEqual([]);
    const operation = (await db.pool.query<{ status: string }>(`SELECT status FROM project_operations WHERE id=$1`, [OPERATION])).rows[0];
    expect(operation?.status).toBe("failed");
    expect(sent).toEqual([]);
  });
});
