import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "../src/config.js";
import { loadRuntimeConfig } from "./support/runtimeConfig.js";
import { sharedHostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import { RuntimeContextPolicyRepository } from "../src/modules/policy/runtimeContextPolicyRepository.js";
import { projectRetrievalRegistry } from "../src/modules/projects/retrievalAdapter.js";
import { RetrievalProjectionService } from "../src/modules/retrieval/projectionService.js";
import { RetrievalSearchService } from "../src/modules/retrieval/searchService.js";
import { RunOrchestrationService } from "../src/modules/runs/orchestrationService.js";
import {
  normalizeActions,
  normalizeInputConfig,
  normalizeTriggerConfig,
  PgSourcePostProcessingRepository,
} from "../src/modules/sources/postProcessing/repository.js";
import { SourcePostProcessingService } from "../src/modules/sources/postProcessing/service.js";
import { PgSourcesRepository } from "../src/modules/sources/repository.js";
import { withQueryableTransaction, type Queryable } from "../src/modules/routeUtils/common.js";
import { ensureDefaultRuntimeProfile, seedAgentWithVersion, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { occurrences } from "./support/promptProvenance.js";
import { resetTables } from "./support/resetTables.js";
import { seedSourceConnection, setSourceConnectionPolicy } from "./support/sourceConnectionSeed.js";
import { SyntheticAcpHost } from "./support/syntheticAcpHost.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { insertMemoryEntry } from "./support/memoryFixtures.js";
import { writeProvenanceLinks } from "../src/modules/memory/memoryApplyProvenance.js";
import { objectSourceConnections } from "../src/modules/retrieval/objectSourceConnections.js";
import { PgProjectRepository } from "../src/modules/projects/repository.js";
import { PgInvocationDeliveryAuthorizer } from "../src/modules/runtimeContext/gateway.js";
import { waitForBlockedBy } from "./support/lockWait.js";

/**
 * Source post-processing driven through production — `runRuleForItems`
 * renders the batch instruction, records the Agent Run and executes it
 * through Run orchestration and Runtime Context Gateway Delivery to a
 * synthetic ACP Host — asserting what the Host was actually sent about the
 * rule's Project public summary, and what the post-processing run recorded.
 * A summary reaches the prompt only while every Source connection its
 * publication cites is released to the person, the Agent and its model; the
 * Gateway rechecks the bound version and connections before sending.
 */
const db = useTestDatabase(import.meta.filename, { max: 4 });
const DIGEST = JSON.stringify({ schema: "source_post_processing.result.v1", digest_markdown: "Synthetic digest." });
let home: string;
let config: ServerConfig;
let host: SyntheticAcpHost | undefined;
/** The unspied method, so a test may run its rule more than once. */
const originalExecuteRun = RunOrchestrationService.prototype.executeRun;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "rainver-post-processing-summary-"));
});
beforeEach(async () => {
  // One built-in Host per instance (uq_hosts_single_server).
  await resetTables(db.pool, ["spaces", "users", "hosts", "machines", "jobs"], { cascade: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  host?.disconnect();
  host = undefined;
});
afterAll(async () => {
  if (home) await rm(home, { recursive: true, force: true });
});

/**
 * A Space with its owner, a Project, and an Agent running opencode on the
 * built-in Host (a connected synthetic ACP Host); a Source channel the rule
 * reads with one item; and a second Source connection the Project's public
 * summary cites, with `summaryConsent` as its consent.
 */
async function world(summaryConsent: Record<string, unknown> = {}) {
  const space = randomUUID();
  const owner = randomUUID();
  const project = randomUUID();
  const agent = randomUUID();
  const hostId = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, projectName: "Aurora" });
  await db.pool.query(
    `INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at)
     VALUES ($1, NULL, 'Summary machine', 'server', now(), now())`,
    [hostId],
  );
  await db.pool.query(
    `INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status,
       capabilities_json, last_heartbeat_at, created_at, updated_at)
     VALUES ($1, NULL, $1, 'Summary host', 'server', 'server', 'online', $2::jsonb, now(), now(), now())`,
    [hostId, JSON.stringify({ execution_workspaces: { version: 2 }, runtimes: [], versions: {}, installations: { opencode: [{
      id: "managed:1.0.0", version: "1.0.0", logged_in: true, health_check_protocol: "acp",
      options: { config_options: [], prompt_capabilities: { image: false, embedded_context: false, resource_link: true } },
    }] } })],
  );
  await seedAgentWithVersion(db.pool, { space, owner, agent, version: randomUUID(), systemPrompt: "Digest the Source batch.", seedDefaultRuntimeProfile: false });
  await ensureDefaultRuntimeProfile(db.pool, {
    agent, space, runtimeKey: "opencode", executionHostId: hostId, runtimeInstallation: "managed:1.0.0", workspaceMode: "managed",
  });
  await new RuntimeContextPolicyRepository(db.pool).write({ spaceId: space, userId: owner }, "space", space, {
    base_version_id: null, policy: { constraints: {}, preferences: {} }, reason: "Synthetic post-processing policy",
  });
  config = loadRuntimeConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "internal-token", RAINVER_HOME: home });
  host = new SyntheticAcpHost(sharedHostConnectionRegistry, hostId, () => ({ text: DIGEST })).connect();

  // The rule's own Source: open to every Agent, so the batch itself may always be sent.
  const feed = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: owner, name: "Telescope feed" });
  const channel = randomUUID();
  await db.pool.query(
    `INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'Telescope channel','feed','active','manual',now(),now())`,
    [channel, space, feed, owner],
  );
  const item = randomUUID();
  await db.pool.query(
    `INSERT INTO source_items (id,space_id,owner_user_id,visibility,connection_id,item_type,title,source_uri,canonical_uri,reading_initial_hash,
       source_domain,occurred_at,first_seen_at,last_seen_at,content_state,retention_policy,excerpt,metadata_json,created_at,updated_at)
     VALUES ($1,$2,$3,'space_shared',$4,'feed_entry','Mirror coating results',$5,$5,'h0','feed.test',now(),now(),now(),
       'excerpt_saved','summary_only','A new mirror coating was measured.','{}'::jsonb,now(),now())`,
    [item, space, owner, feed, `https://feed.test/${item}`],
  );
  await db.pool.query(
    `INSERT INTO source_channel_item_links (id,space_id,source_channel_id,source_item_id,status,matched_at,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'active',now(),now(),now())`,
    [randomUUID(), space, channel, item],
  );
  // The Source the Project's public summary cites.
  const cited = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: owner, consent: summaryConsent, name: "Embargoed notes" });

  /** Publishes (or republishes, keeping the publication id) a Project's public summary, as the publish flow upserts it. */
  const publish = async (projectId: string, text: string, version: number, connections: readonly string[] = [cited],
    refs: unknown[] = connections.map((id) => ({ source_type: "source_connection", source_id: id }))) => {
    await db.pool.query(
      `INSERT INTO project_public_summary_publications (id, space_id, project_id, summary_text, topics_json, highlights_json,
         source_refs_json, redaction_version, source_draft_version, published_by_user_id, published_at)
       VALUES ($1,$2,$3,$4,'[]'::jsonb,'[]'::jsonb,$5::jsonb,'v1',$6,$7,clock_timestamp())
       ON CONFLICT (project_id) DO UPDATE SET summary_text=EXCLUDED.summary_text, source_refs_json=EXCLUDED.source_refs_json,
         source_draft_version=EXCLUDED.source_draft_version, published_at=EXCLUDED.published_at`,
      [randomUUID(), space, projectId, text, JSON.stringify(refs), version, owner],
    );
    return (await db.pool.query<{ id: string }>("SELECT id FROM project_public_summary_publications WHERE project_id=$1", [projectId])).rows[0]!.id;
  };

  const rule = (await new PgSourcePostProcessingRepository(db.pool).createRule({
    spaceId: space, sourceChannelId: channel, agentId: agent, projectId: project, name: "Summary rule",
    triggerType: "manual", triggerConfig: normalizeTriggerConfig({}, "manual"),
    inputConfig: normalizeInputConfig({ retrieval_context: { enabled: true, domains: ["project"], mode: "lexical", query: "aurora telescope" } }),
    actions: normalizeActions({ batch_digest: true }),
    createdByUserId: owner,
  })).id;

  /** Runs the rule over the item through production, to the synthetic Host. */
  const run = async () => {
    // Execution is real (Gateway Delivery, ACP prompt). After it, the reply
    // text is copied into `result.output_text`, where post-processing reads
    // a reply: the ACP adapter records it only as the envelope's `summary`,
    // so without this the batch would fail as `empty_agent_output` after the
    // prompt under test was already sent.
    const execute = originalExecuteRun;
    vi.spyOn(RunOrchestrationService.prototype, "executeRun").mockImplementation(async function (this: RunOrchestrationService, ...args) {
      const result = await execute.apply(this, args);
      await db.pool.query(
        `UPDATE runs SET output_json = jsonb_set(output_json, '{result,output_text}', to_jsonb(output_json->>'summary'))
          WHERE id=$1 AND status='succeeded' AND output_json->>'summary' IS NOT NULL`,
        [args[0].run_id],
      );
      return result;
    });
    const out = await new SourcePostProcessingService(db.pool, config).runRuleForItems({ spaceId: space, ruleId: rule, itemIds: [item] });
    expect(out).not.toBeNull();
    const row = (await db.pool.query<{ status: string; agent_run_id: string; retrieval_context_json: Record<string, any>; error_json: unknown }>(
      "SELECT status, agent_run_id, retrieval_context_json, error_json FROM source_post_processing_runs WHERE id=$1", [out!.id],
    )).rows[0]!;
    const agentRun = (await db.pool.query<{ status: string; error: string }>("SELECT status, concat_ws(' ', error_message, error_json::text) AS error FROM runs WHERE id=$1", [row.agent_run_id])).rows[0]!;
    const prompts = host!.promptsFor(row.agent_run_id);
    const text = prompts.flatMap((prompt) => prompt.prompt.flatMap((block) => block.type === "text" ? [String(block.text)] : [])).join("\n");
    const artifacts = (await db.pool.query<{ metadata_json: Record<string, any> }>(
      "SELECT metadata_json FROM artifacts WHERE run_id=$1", [row.agent_run_id],
    )).rows;
    return { post: row, agentRun, prompts, text, recorded: JSON.stringify(row.retrieval_context_json), artifacts };
  };
  return { space, owner, project, agent, cited, publish, run };
}

describe("Source post-processing Project summary release", () => {
  async function sourceOwnershipWorld() {
    const w = await world();
    const identity = { spaceId: w.space, userId: w.owner };
    const item = randomUUID();
    const snapshot = randomUUID();
    await db.pool.query(
      `INSERT INTO source_items (id,space_id,owner_user_id,visibility,connection_id,item_type,title,
         source_uri,canonical_uri,first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at)
       VALUES ($1,$2,$3,'private',$4,'external_url','Cited URL','https://example.test/cited',
         'https://example.test/cited',now(),now(),'metadata_only','metadata_only','{"created_by":"manual_url"}',now(),now())`,
      [item, w.space, w.owner, w.cited],
    );
    await db.pool.query(
      `INSERT INTO source_snapshots (id,space_id,owner_user_id,connection_id,source_item_id,snapshot_type,capture_method,trust_level,captured_at,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,'metadata','manual','normal',now(),now(),now())`,
      [snapshot, w.space, w.owner, w.cited, item],
    );
    const summary = "Aurora's cited URL supports the telescope mirror study";
    await w.publish(w.project, summary, 1, [], [{ source_type: "source_snapshot", source_id: snapshot }]);
    const detach = (writer: Queryable) =>
      new PgSourcesRepository(writer, config).updateItem(identity, item, { connection_id: null });
    return { ...w, summary, detach, snapshot };
  }

  it("waits for an in-flight Source detach and withholds a changed summary instruction", async () => {
    const w = await sourceOwnershipWorld();
    const writer = await db.pool.connect();
    let finished = false;
    let delivery: ReturnType<typeof w.run> | undefined;
    try {
      await writer.query("BEGIN");
      const pid = Number((await writer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await w.detach(writer);
      delivery = w.run().finally(() => { finished = true; });
      await waitForBlockedBy(db.pool, pid, { settled: () => finished });
      expect(finished, "Delivery must wait on the cited item's ownership writer").toBe(false);
      await writer.query("COMMIT");
      const result = await delivery;
      expect(result.post.retrieval_context_json.project_summary_bindings).toEqual([
        expect.objectContaining({ source_connection_ids: [w.cited] }),
      ]);
      expect(result.prompts).toEqual([]);
      expect(result.agentRun).toMatchObject({ status: "failed", error: expect.stringContaining("Project summary changed after planning") });
    } finally {
      await writer.query("ROLLBACK").catch(() => {});
      writer.release();
      await delivery;
    }
  });

  async function citedProjectWorld() {
    const w = await world();
    const identity = { spaceId: w.space, userId: w.owner };
    const repo = new PgProjectRepository(db.pool);
    const cited = String((await repo.create(identity, { name: "Cited summary Project" })).id);
    const citedPublication = await w.publish(cited, "Original summary citation", 1, []);
    const summary = "Aurora calibrates the embargoed telescope mirror";
    await w.publish(w.project, summary, 1, [], [
      { source_type: "project_public_summary", source_id: cited, publication_id: citedPublication, source_draft_version: 1 },
    ]);
    return { ...w, identity, citedProject: cited, summary, repo };
  }

  it("waits for a cited Project's archive before delivering the post-processing instruction", async () => {
    const w = await citedProjectWorld();
    const writer = await db.pool.connect();
    let finished = false;
    let delivery: ReturnType<typeof w.run> | undefined;
    try {
      await writer.query("BEGIN");
      const pid = Number((await writer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await new PgProjectRepository(writer).archive(w.identity, w.citedProject);
      delivery = w.run().finally(() => { finished = true; });
      await waitForBlockedBy(db.pool, pid, { settled: () => finished });
      expect(finished, "instruction Delivery must wait on its cited Project's archive").toBe(false);
      await writer.query("COMMIT");
      const { post, agentRun, prompts } = await delivery;
      expect(post.retrieval_context_json.project_summary_bindings).toEqual([
        expect.objectContaining({ project_id: w.project, source_draft_version: 1 }),
      ]);
      expect(agentRun.status).toBe("failed");
      expect(agentRun.error).toMatch(/Project summary changed after planning/);
      expect(prompts).toEqual([]);
    } finally {
      await writer.query("ROLLBACK").catch(() => {});
      writer.release();
      await delivery;
    }
  });

  it.each(["publication", "Source ownership"])("keeps cited %s locked until a post-processing instruction carried by the Run request commits", async change => {
    const fixture = change === "publication" ? await citedProjectWorld() : await sourceOwnershipWorld();
    const mutate = async () => {
      if ("detach" in fixture) await withQueryableTransaction(db.pool, fixture.detach);
      else await fixture.repo.revokePublicSummary(fixture.identity, fixture.citedProject);
    };
    const link = PgSourcePostProcessingRepository.prototype.updateRunAgentRunId;
    vi.spyOn(PgSourcePostProcessingRepository.prototype, "updateRunAgentRunId").mockImplementation(async function (this: PgSourcePostProcessingRepository, ...args) {
      await link.apply(this, args);
      // A Run with only an instruction carries it in the direct request item.
      await db.pool.query("UPDATE runs SET prompt=NULL WHERE space_id=$1 AND id=$2", [args[0], args[2]]);
    });
    const authorized = Promise.withResolvers<number>();
    const resume = Promise.withResolvers<void>();
    const authorize = PgInvocationDeliveryAuthorizer.prototype.authorize;
    vi.spyOn(PgInvocationDeliveryAuthorizer.prototype, "authorize").mockImplementation(async function (this: PgInvocationDeliveryAuthorizer, ...args) {
      const result = await authorize.apply(this, args);
      const pid = (await args[0].query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      authorized.resolve(pid);
      await resume.promise;
      return result;
    });
    const delivery = fixture.run();
    let revocation: Promise<number> | undefined;
    try {
      const deliveryPid = await Promise.race([
        authorized.promise, delivery.then(() => { throw new Error("Run finished without authorizing Delivery"); }),
      ]);
      let revoked = false;
      revocation = mutate().then(async () => {
        const row = (await db.pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM invocation_deliveries WHERE space_id=$1", [fixture.space],
        )).rows[0]!;
        return row.n;
      }).finally(() => { revoked = true; });
      await waitForBlockedBy(db.pool, deliveryPid, { settled: () => revoked });
      expect(revoked, "the source writer must wait for the authorized Delivery to commit").toBe(false);
      resume.resolve();
      expect(await revocation).toBe(1);
      expect(occurrences((await delivery).text, fixture.summary)).toBe(1);
    } finally {
      resume.resolve();
      await Promise.allSettled([delivery, revocation]);
    }
  });

  it("sends a released Project summary once and binds the delivered publication", async () => {
    const w = await world();
    const summary = "Aurora calibrates the embargoed telescope mirror";
    const publication = await w.publish(w.project, summary, 1);
    const { post, agentRun, prompts, text, artifacts } = await w.run();
    expect(post.status, JSON.stringify(post.error_json)).toBe("succeeded");
    expect(agentRun.status).toBe("succeeded");
    expect(prompts).toHaveLength(1);
    expect(occurrences(text, summary)).toBe(1);
    const binding = { project_id: w.project, publication_id: publication, source_draft_version: 1, source_connection_ids: [w.cited] };
    expect(post.retrieval_context_json.project_summary_bindings).toEqual([expect.objectContaining(binding)]);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]!.metadata_json.project_summary_bindings).toEqual([expect.objectContaining(binding)]);
  });

  it("withholds a summary whose cited Source is locked to another Agent, and runs on without it", async () => {
    const w = await world({ allowed_agent_ids: [randomUUID()] });
    const summary = "Aurora calibrates the embargoed telescope mirror";
    await w.publish(w.project, summary, 1);
    const { post, agentRun, prompts, text, recorded, artifacts } = await w.run();
    // Independent context continues: the batch is still processed and delivered.
    expect(post.status, JSON.stringify(post.error_json)).toBe("succeeded");
    expect(agentRun.status).toBe("succeeded");
    expect(prompts).toHaveLength(1);
    expect(text).toContain("Mirror coating results");
    // Neither sent, nor recorded with the run, nor bound into the Artifact's lineage.
    expect(occurrences(text, summary)).toBe(0);
    expect(occurrences(recorded, summary)).toBe(0);
    expect(post.retrieval_context_json.pinned).toEqual([]);
    expect(post.retrieval_context_json.project_summary_bindings).toBeUndefined();
    expect(artifacts[0]!.metadata_json.project_summary_bindings).toEqual([]);
  });

  it.each([
    { kind: "its cited Source is withdrawn from the Agent", change: "withdraw" },
    { kind: "the Project republishes its summary", change: "republish" },
  ] as const)("refuses delivery when, after planning, $kind", async ({ change }) => {
    const w = await world();
    const summary = "Aurora calibrates the embargoed telescope mirror";
    const publication = await w.publish(w.project, summary, 1);
    // Between rendering the instruction (and linking the Agent Run) and Gateway Delivery.
    const link = PgSourcePostProcessingRepository.prototype.updateRunAgentRunId;
    vi.spyOn(PgSourcePostProcessingRepository.prototype, "updateRunAgentRunId").mockImplementation(async function (this: PgSourcePostProcessingRepository, ...args) {
      await link.apply(this, args);
      if (change === "withdraw") {
        await setSourceConnectionPolicy(db.pool, w.cited, { spaceId: w.space, ownerUserId: w.owner, consent: { allowed_agent_ids: [randomUUID()] } });
      } else {
        await w.publish(w.project, "Aurora replaced its summary", 2);
      }
    });
    const { post, agentRun, prompts } = await w.run();
    // Planned and recorded with the version it was rendered from...
    expect(post.retrieval_context_json.project_summary_bindings).toEqual([expect.objectContaining({
      project_id: w.project, publication_id: publication, source_draft_version: 1, source_connection_ids: [w.cited],
    })]);
    // ...but never sent: the Run fails before any prompt reaches the Host.
    expect(prompts).toEqual([]);
    expect(agentRun.status).toBe("failed");
    expect(agentRun.error).toMatch(change === "withdraw"
      ? /Project summary source policy is no longer authorized/
      : /Project summary changed after planning/);
    expect(post.status).toBe("failed");
  });

  /**
   * Objects a summary may cite that carry a Source only indirectly: an
   * Artifact naming the connection in its metadata, a Note drawn from that
   * Artifact, and a Memory entry drawn from it.
   */
  async function indirectCitation(w: Awaited<ReturnType<typeof world>>, kind: "artifact" | "note" | "memory", connection: string) {
    const artifact = randomUUID();
    await db.pool.query(
      `INSERT INTO artifacts(id,space_id,owner_user_id,artifact_type,title,visibility,metadata_json,export_formats_json,created_at,updated_at)
       VALUES($1,$2,$3,'evidence_matrix','Evidence Matrix','private',$4::jsonb,'[]'::jsonb,now(),now())`,
      [artifact, w.space, w.owner, JSON.stringify({ source_connection_ids: [connection] })],
    );
    if (kind === "artifact") return { source_type: "artifact", source_id: artifact, ref: { resource_type: "artifact", id: artifact } };
    const id = randomUUID();
    if (kind === "note") {
      await db.pool.query(
        `INSERT INTO space_objects(id,space_id,object_type,title,visibility,owner_user_id,created_at,updated_at)
         VALUES($1,$2,'note','Drawn from the matrix','private',$3,now(),now())`, [id, w.space, w.owner]);
    } else {
      await insertMemoryEntry(db.pool, w.space, { id, owner_user_id: w.owner, content: "Drawn from the matrix" });
    }
    await writeProvenanceLinks(db.pool, {
      spaceId: w.space, targetType: kind, targetId: id,
      entries: [{ source_type: "artifact", source_id: artifact, evidence_json: {} }],
    });
    return { source_type: kind, source_id: id, ref: { resource_type: kind === "note" ? "space_object" : "memory", id } };
  }

  it.each(["note", "memory", "artifact"] as const)(
    "binds the whole lineage a summary carries through a cited %s, and withholds it when locked or unknown",
    async (kind) => {
      const w = await world();
      const summary = "Aurora calibrates the embargoed telescope mirror";
      // Locked two hops away: the summary is neither sent nor bound.
      const locked = await seedSourceConnection(db.pool, { spaceId: w.space, ownerUserId: w.owner, consent: { allowed_agent_ids: [randomUUID()] } });
      const lockedCitation = await indirectCitation(w, kind, locked);
      await w.publish(w.project, summary, 1, [], [{ source_type: lockedCitation.source_type, source_id: lockedCitation.source_id }]);
      const withheld = await w.run();
      expect(withheld.post.status, JSON.stringify(withheld.post.error_json)).toBe("succeeded");
      expect(withheld.prompts).toHaveLength(1);
      expect(occurrences(withheld.text, summary)).toBe(0);
      expect(occurrences(withheld.recorded, summary)).toBe(0);
      expect(withheld.post.retrieval_context_json.project_summary_bindings).toBeUndefined();

      // A citation whose lineage cannot be verified is withheld the same way.
      await w.publish(w.project, summary, 2, [], [{ source_type: kind === "artifact" ? "artifact" : kind, source_id: randomUUID() }]);
      const unknown = await w.run();
      expect(occurrences(unknown.text, summary)).toBe(0);
      expect(unknown.post.retrieval_context_json.project_summary_bindings).toBeUndefined();

      // Released two hops away: sent once, bound with the indirect connection and the cited object.
      const open = await seedSourceConnection(db.pool, { spaceId: w.space, ownerUserId: w.owner });
      const openCitation = await indirectCitation(w, kind, open);
      const publication = await w.publish(w.project, summary, 3, [], [{ source_type: openCitation.source_type, source_id: openCitation.source_id }]);
      const sent = await w.run();
      expect(sent.post.status, JSON.stringify(sent.post.error_json)).toBe("succeeded");
      expect(occurrences(sent.text, summary)).toBe(1);
      const binding = {
        project_id: w.project, publication_id: publication, source_draft_version: 3,
        source_connection_ids: [open], source_note_ids: kind === "note" ? [openCitation.source_id] : [], cited_refs: [openCitation.ref],
      };
      expect(sent.post.retrieval_context_json.project_summary_bindings).toEqual([expect.objectContaining(binding)]);
      // The Artifact the run wrote carries that lineage, so its readers are gated by the indirect Source.
      const written = (await db.pool.query<{ id: string }>("SELECT id FROM artifacts WHERE run_id=$1", [sent.post.agent_run_id])).rows[0]!.id;
      expect((await objectSourceConnections(db.pool, w.space, [{ resource_type: "artifact", id: written }])).get(`artifact:${written}`))
        .toEqual(expect.arrayContaining([open]));
    },
  );

  it("refuses delivery when a cited object's lineage reaches a withheld Source after planning", async () => {
    const w = await world();
    const summary = "Aurora calibrates the embargoed telescope mirror";
    const open = await seedSourceConnection(db.pool, { spaceId: w.space, ownerUserId: w.owner });
    const citation = await indirectCitation(w, "note", open);
    await w.publish(w.project, summary, 1, [], [{ source_type: citation.source_type, source_id: citation.source_id }]);
    // Between planning and Delivery the cited Note is drawn from a locked Source too: the
    // binding recorded only the open one, and Delivery reads the version's citations again.
    const locked = await seedSourceConnection(db.pool, { spaceId: w.space, ownerUserId: w.owner, consent: { allowed_agent_ids: [randomUUID()] } });
    const lockedArtifact = (await indirectCitation(w, "artifact", locked)).source_id;
    const link = PgSourcePostProcessingRepository.prototype.updateRunAgentRunId;
    vi.spyOn(PgSourcePostProcessingRepository.prototype, "updateRunAgentRunId").mockImplementation(async function (this: PgSourcePostProcessingRepository, ...args) {
      await link.apply(this, args);
      await writeProvenanceLinks(db.pool, {
        spaceId: w.space, targetType: "note", targetId: citation.source_id,
        entries: [{ source_type: "artifact", source_id: lockedArtifact, evidence_json: {} }],
      });
    });
    const { post, agentRun, prompts } = await w.run();
    expect(post.retrieval_context_json.project_summary_bindings).toEqual([expect.objectContaining({ source_connection_ids: [open] })]);
    expect(prompts).toEqual([]);
    expect(agentRun.status).toBe("failed");
    expect(agentRun.error).toMatch(/Project summary source policy is no longer authorized/);
  });

  it("attributes pinned and searched summaries to the version actually delivered across a republish", async () => {
    const w = await world();
    const sibling = randomUUID();
    await db.pool.query(
      `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
       VALUES ($1,$2,$3,'Aurora sibling','active',now(),now())`,
      [sibling, w.space, w.owner],
    );
    const projection = new RetrievalProjectionService(db.pool, projectRetrievalRegistry);
    // Both Projects are indexed at version 1. The rule's own (pinned) Project
    // republishes before the run; the sibling only after search has returned
    // its version-1 text, before that result is bound.
    await w.publish(w.project, "aurora telescope pinned PINNED-V1", 1);
    const siblingPublication = await w.publish(sibling, "aurora telescope sibling SEARCHED-V1", 1);
    await projection.reindex(w.space, "project_public_summary", w.project);
    await projection.reindex(w.space, "project_public_summary", sibling);
    const pinnedPublication = await w.publish(w.project, "aurora telescope pinned PINNED-V2", 2);
    // The planning search returns both Projects at version 1 (the Gateway's own later searches are passed through).
    const search = RetrievalSearchService.prototype.search;
    let searchedAtV1: string[] | null = null;
    vi.spyOn(RetrievalSearchService.prototype, "search").mockImplementation(async function (this: RetrievalSearchService, ...args) {
      const response = await search.apply(this, args);
      if (!searchedAtV1 && response.items.some((item) => item.object_id === sibling)) {
        searchedAtV1 = response.items.map((item) => item.snippet ?? "");
        await w.publish(sibling, "aurora telescope sibling SEARCHED-V2", 2);
      }
      return response;
    });

    const { post, prompts, text, artifacts } = await w.run();
    expect(searchedAtV1!.join("\n")).toContain("SEARCHED-V1");
    expect(post.status, JSON.stringify(post.error_json)).toBe("succeeded");
    expect(prompts).toHaveLength(1);
    const context = post.retrieval_context_json;
    expect(context.errors, JSON.stringify(context.errors)).toBeUndefined();
    // The pinned Project's own search hit is not repeated; the sibling is the one searched result.
    expect(context.pinned.map((item: { object_id: string }) => item.object_id)).toEqual([w.project]);
    expect(context.items.map((item: { object_id: string }) => item.object_id)).toEqual([sibling]);
    // Each delivered once, as the version it is bound to; no earlier version's text.
    expect(occurrences(text, "PINNED-V2")).toBe(1);
    expect(occurrences(text, "SEARCHED-V2")).toBe(1);
    expect(occurrences(text, "PINNED-V1")).toBe(0);
    expect(occurrences(text, "SEARCHED-V1")).toBe(0);
    const bindings = [
      expect.objectContaining({ project_id: w.project, publication_id: pinnedPublication, source_draft_version: 2, source_connection_ids: [w.cited] }),
      expect.objectContaining({ project_id: sibling, publication_id: siblingPublication, source_draft_version: 2, source_connection_ids: [w.cited] }),
    ];
    expect(context.project_summary_bindings).toEqual(bindings);
    expect(artifacts[0]!.metadata_json.project_summary_bindings).toEqual(bindings);
  });
});
