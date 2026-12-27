import { runtimeConfig } from "./support/runtimeConfig.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersonalAccountReadResult } from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { briefingWorld, SPACE, PROJECT, OWNER, MEMBER, AGENT, PROFILE, CONNECTION, CONNECTOR, CHANNEL } from "./support/briefingFixture.js";
import { SourceChannelService } from "../src/modules/sources/channels/sourceChannelService.js";
import { syncBuiltinPrompts } from "../src/modules/prompts/builtins.js";
import { startDeepReading } from "../src/modules/sources/deepReading/service.js";
import { agentReadingDocument, saveSourceReadingDocument } from "../src/modules/sources/materialProcessing/documents.js";
import { readAccount } from "../src/modules/systemActions/moduleReads.js";
import { entryDelivery } from "../src/modules/agents/personalAccountDelivery.js";
import {
  parseSourceDependencies, personalSourceRelease, serializeSourceDependencies, sourceDependenciesHeld, type SourceDependencyCollector,
} from "../src/modules/agents/personalSourceRelease.js";
import { PgPlanRepository } from "../src/modules/plans/repository.js";
import { updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import { egressGroup, visibleEgressGroups } from "../src/modules/crossSpaceRetrieval/egressNotificationPointers.js";
import { ContentAccessService } from "../src/modules/contentAccess/service.js";
import { ContentDemotionService } from "../src/modules/contentAccess/demotion.js";
import { readDeliverableTaskHistory, type HistoryEvent } from "../src/modules/projectWork/taskHistory.js";
import { resolveUserActorId } from "../src/db/actorResolver.js";
import { PgRunRepository, type AgentRunRecord } from "../src/modules/runs/repository.js";
import { CliAgentToolTransport } from "../src/modules/runs/cliToolTransport.js";
import { MaterialItemProcessingService } from "../src/modules/sources/materialProcessing/items.js";
import { reindexSourceItemAndEvidenceForRetrieval } from "../src/modules/sources/retrievalIndexing.js";
import {
  evidenceMatrixVersion, ProjectResearchArtifactService, researchContentSha256,
} from "../src/modules/projectResearch/artifactService.js";
import type { RetrievalEgressDestination } from "../src/modules/retrieval/egress/egressPolicy.js";
import { appendCritiqueToArchive } from "../src/modules/projectResearch/pipeline/synthesisCoordinator.js";
import { waitForBlockedBy } from "./support/lockWait.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import { PgActivityConsolidationRepository } from "../src/modules/activity/consolidationRepository.js";
import { PgActivityRepository } from "../src/modules/activity/repository.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { revokeSpaceObjectProjectShare, shareSpaceObjectWithProject } from "../src/modules/knowledge/spaceObjectProjectShares.js";
import { operationRuntime } from "../src/modules/systemActions/operations/runtime.js";
import type { OperationActor } from "@rainver/protocol";
import { PgImportedSessionRepository } from "../src/modules/importedSessions/repository.js";
import { ProposalApplierRegistry } from "../src/modules/proposals/applierRegistry.js";
import { registerImportedHistoryProposalAppliers } from "../src/modules/importedSessions/extractionApplier.js";
import { SourcePostProcessingService } from "../src/modules/sources/postProcessing/service.js";
import {
  normalizeActions, normalizeInputConfig, normalizeTriggerConfig, PgSourcePostProcessingRepository,
} from "../src/modules/sources/postProcessing/repository.js";
import { RunOrchestrationService } from "../src/modules/runs/orchestrationService.js";
import { retainReaderBody } from "./support/readingMaterial.js";

// What a Run's text reaching the Web personal Assistant's model was derived from, at any depth: each input by the
// formal writer that froze it, every upstream Run judged as a Run of its own (its whole read gate, in full, pinned
// to the reader's grant generation), every Source item through its own gate in full, and the whole closure
// withheld when it cannot be shown. Real PostgreSQL, the formal deep-reading writer for the Source-reading root,
// Runs of the formal node-binding and Project Research contract shapes, synthetic destinations.
const db = useTestDatabase(import.meta.filename, { max: 6 });
const w = briefingWorld(db);
const identity = { spaceId: SPACE, userId: OWNER };
let root = "", itemId = "", deepRun = "";
const config = () => runtimeConfig({ ...w.config(), rainverHome: root, artifactStorageRoot: join(root, "artifacts"), sandboxRoot: join(root, "sandbox") });
type Entry = Extract<PersonalAccountReadResult, { kind: "entry" }>;

/** A Run of the given contract, otherwise as the formal deep read's row; settled with `text` as its output. */
async function run(contract: Record<string, unknown>, text: string, patch: Record<string, unknown> = {}) {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO runs SELECT (jsonb_populate_record(NULL::runs, to_jsonb(r) || $2::jsonb)).* FROM runs r WHERE r.id=$1`,
    [deepRun, JSON.stringify({ id, contract_snapshot_json: contract, output_json: { text }, status: "succeeded", access_revision: 0, ...patch })]);
  return id;
}
/** A node Run handed each upstream Run's output (`nodeInputResolver.ts`'s binding shape). */
const node = (upstream: string[], text: string, patch: Record<string, unknown> = {}) => run({
  source: { kind: "plan", id: "plan-1" }, project_id: PROJECT,
  upstream_inputs_json: { values: {}, bindings: upstream.map((id, index) => ({
    name: `in${index}`, from_node: `n${index}`, source: "output", source_run_id: id, value: "Upstream output", artifact_id: null, truncated: false, missing_reason: null,
  })) },
}, text, patch);

const read = (userId: string, request: Omit<Entry, "kind" | "space_id" | "result"> & { read: Entry["read"] }) =>
  readAccount(db.pool, { userId, config: config() }, { kind: "entry", space_id: SPACE, ...request } as never) as Promise<Entry>;
async function deliver(userId: string, result: Entry, destination: RetrievalEgressDestination = "external_provider") {
  const collected: SourceDependencyCollector = new Map();
  const release = personalSourceRelease(db.pool, { agent_id: AGENT, space_id: SPACE } as AgentRunRecord, userId, collected, async () => destination);
  // As the launch does: with the server's configuration, which a list paged over releasable rows reads again with.
  const delivery = await entryDelivery(db.pool, userId, result, async spaces => new Map(spaces.map(space => [space, null])), release, config());
  return { delivery, collected, text: JSON.stringify(delivery) };
}
const detail = async (userId: string, runId: string) => deliver(userId, await read(userId, { read: "runs.get", params: { runId } }));
const held = (userId: string, collected: SourceDependencyCollector) =>
  sourceDependenciesHeld(db.pool, SPACE, collected.get(SPACE)!, { viewerUserId: userId, agentId: AGENT, destination: async () => "external_provider" });
/** The Source consents to local processing only, or again to an external model too. */
const localOnly = (only: boolean) => db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allow_external_model_egress}',$2::jsonb),
    policy_json=jsonb_set(policy_json,'{source_egress_class}',$3::jsonb) WHERE id=$1`,
  [CONNECTION, JSON.stringify(!only), JSON.stringify(only ? "local_provider_allowed" : "external_provider_allowed")]);
/** An Artifact of the Project with the given body and policy. */
async function artifact(content: string, patch: Record<string, unknown> = {}) {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO artifacts (id,space_id,project_id,artifact_type,title,content,export_formats_json,owner_user_id,visibility,access_level,created_at,updated_at)
     VALUES ($1,$2,$3,'document','Borrowed document',$4,'[]',$5,'space_shared','full',now(),now())`, [id, SPACE, PROJECT, content, OWNER]);
  for (const [column, value] of Object.entries(patch)) await db.pool.query(`UPDATE artifacts SET ${column}=$2 WHERE id=$1`, [id, value]);
  return id;
}

beforeEach(async () => {
  if (!db.available) return;
  root = await mkdtemp(join(tmpdir(), "run-model-closure-"));
  await w.seed();
  await syncBuiltinPrompts(db.pool, config().catalogRoot, ["reading.project_investigation"]);
  await db.pool.query(`UPDATE source_connections SET capture_policy='extract_text',
      policy_json=policy_json||'{"retention_policy":"full_text","schema_version":1,"source_egress_class":"external_provider_allowed"}'::jsonb,
      consent_json=$2::jsonb WHERE id=$1`, [CONNECTION, JSON.stringify({
    schema_version: 1, owner_user_id: OWNER, allowed_reader_user_ids: [OWNER], allowed_agent_ids: [], allow_space_admins: false,
    allow_local_provider_egress: true, allow_external_model_egress: true,
  })]);
  await updateSpaceRetrievalSettings(db.pool, SPACE, { external_egress_enabled: true });
  itemId = await w.material("Evidence material", { uri: "https://news.test/closure" });
  await db.pool.query("UPDATE source_items SET project_id=$2 WHERE id=$1", [itemId, PROJECT]);
  await saveSourceReadingDocument(db.pool, { spaceId: SPACE, itemId, document: {
    ...agentReadingDocument({ kind: "article", format: "source_text", syntax: "plain", text: "Synthetic retained original wording.", sources: ["https://news.test/closure"] }, "https://news.test/closure"),
    extraction_method: "plain_text_v1",
  } });
  deepRun = (await startDeepReading(db.pool, config(), identity, PROJECT, itemId, { agent_id: AGENT, runtime_profile_id: PROFILE }) as { run_id: string }).run_id;
  await db.pool.query(`UPDATE runs r SET status='running', started_at=now(), runtime_profile_id=p.id, runtime_key=p.runtime_key,
      runtime_profile_snapshot_json=to_jsonb(p) FROM agent_runtime_profiles p WHERE r.id=$1 AND p.id=r.requested_runtime_profile_id`, [deepRun]);
  await db.pool.query("UPDATE runs SET status='succeeded', output_json=$2::jsonb WHERE id=$1", [deepRun, JSON.stringify({ text: "Deep analysis" })]);
});

afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });

describe("a Run's text given to the personal Assistant's model with what it was derived from (real Postgres)", () => {
  it("follows upstream Runs at any depth: the Source read two hops up is judged, pinned and attributed, and the read Run alone roots its notice", async () => {
    const middle = await node([deepRun], "Middle synthesis");
    const top = await node([middle], "Top conclusion");
    const external = await detail(OWNER, top);
    expect(external.delivery).toMatchObject({ delivered: true, count: 1 });
    expect(external.text).toContain("Top conclusion");
    for (const hidden of ["Upstream output", "Middle synthesis", "Deep analysis", "Synthetic retained original wording"]) expect(external.text).not.toContain(hidden);
    const sources = external.delivery.delivered ? external.delivery.sources.get(SPACE)! : [];
    expect(sources).toEqual(expect.arrayContaining([
      { resource_type: "run", id: top, ownGate: true },
      { resource_type: "run", id: middle, ownGate: true, input: true }, { resource_type: "run", id: deepRun, ownGate: true, input: true },
      { resource_type: "source_item", id: itemId },
    ]));
    // Every Run on the way is pinned to the reader's level and grant generation, the item to its own gate in full.
    const recorded = external.collected.get(SPACE)!;
    expect(Object.keys(recorded.connections)).toContain(CONNECTION);
    for (const id of [top, middle, deepRun]) expect(recorded.roots).toContainEqual({ resource_type: "run", id, gate: "run", level: "full", generation: expect.any(String) });
    expect(recorded.roots).toContainEqual({ resource_type: "source_item", id: itemId, gate: "item", level: "full", generation: expect.any(String) });
    expect(recorded.modelOutputRuns).toEqual(expect.arrayContaining([top, middle, deepRun]));
    // The notice is rooted in the Run read; the upstream Runs stand beside it.
    const group = egressGroup(sources, "run");
    expect(group.root).toEqual([{ resource_type: "run", id: top }]);
    expect(group.named).toEqual(expect.arrayContaining([{ resource_type: "run", id: middle }, { resource_type: "run", id: deepRun }]));
    expect(await held(OWNER, external.collected)).not.toBeNull();

    // The Source two hops up consents to local processing only: an external model receives nothing of the top text.
    await db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allow_external_model_egress}','false'),
        policy_json=jsonb_set(policy_json,'{source_egress_class}','"local_provider_allowed"') WHERE id=$1`, [CONNECTION]);
    const refused = await deliver(OWNER, await read(OWNER, { read: "runs.list", query: { limit: "50" } }));
    expect(refused.text).not.toContain("Top conclusion");
    expect(refused.text).not.toContain("Middle synthesis");
    expect(await held(OWNER, external.collected)).toBeNull();
  });

  it("withholds the text when the upstream closure cannot be shown: a missing or not fully read Run, a cycle, a chain past its bound, an unattributed value", async () => {
    const check = async (id: string, why: string) => {
      const page = await detail(OWNER, id);
      expect(page.delivery, why).toMatchObject({ delivered: true, count: 1, result: { result: { id, output_json: null, body_withheld: true } } });
      expect(page.delivery.delivered && page.delivery.sources.get(SPACE), why).toEqual([{ resource_type: "run", id, carriesContent: false }]);
      // A Run the row only names lends the record nothing.
      expect(page.collected.get(SPACE)?.roots ?? [], why).toEqual([]);
      return page;
    };
    // An upstream Run that does not exist in this Space.
    expect((await check(await node([randomUUID()], "Orphan text"), "missing")).text).not.toContain("Orphan text");
    // An upstream Run the reader holds only at summary level (another's Run shared at summary): its output is not theirs to see.
    const summary = await node([], "Restricted output", { owner_user_id: MEMBER, visibility: "space_shared", access_level: "summary" });
    expect((await check(await node([summary], "Over summary"), "summary upstream")).text).not.toContain("Over summary");
    // An upstream Run of another's that the reader cannot read at all.
    const hidden = await node([], "Private output", { owner_user_id: MEMBER, visibility: "private" });
    await check(await node([hidden], "Over private"), "private upstream");
    // A cycle two hops up.
    const a = randomUUID();
    const b = await node([a], "Cycle b");
    await db.pool.query(
      `INSERT INTO runs SELECT (jsonb_populate_record(NULL::runs, to_jsonb(r) || $2::jsonb)).* FROM runs r WHERE r.id=$1`,
      [b, JSON.stringify({ id: a, contract_snapshot_json: { source: { kind: "plan", id: "plan-1" }, upstream_inputs_json: { bindings: [{ name: "x", source_run_id: b, artifact_id: null, value: "B" }] } } })]);
    await check(await node([a], "Over a cycle"), "cycle");
    // A chain one past its bound (eight upstream hops are walked); one within it is released.
    let chain = deepRun;
    for (let hop = 0; hop < 8; hop++) chain = await node([chain], `Hop ${hop}`);
    expect((await detail(OWNER, chain)).delivery).toMatchObject({ delivered: true, result: { result: { output_json: { text: "Hop 7" } } } });
    await check(await node([chain], "Too deep"), "depth");
    // The longest path counts, not the shortest: an upstream Run also named directly is still nine hops away
    // through the chain; a diamond of shared upstream Runs within the bound is released.
    await check(await node([chain, deepRun], "Too deep beside a short path"), "shared upstream depth");
    const seven = (await db.pool.query<{ c: { upstream_inputs_json: { bindings: Array<{ source_run_id: string }> } } }>(
      "SELECT contract_snapshot_json AS c FROM runs WHERE id=$1", [chain])).rows[0]!.c.upstream_inputs_json.bindings[0]!.source_run_id;
    const left = await node([deepRun], "Left"), right = await node([left, deepRun], "Right");
    expect((await detail(OWNER, await node([seven, deepRun, left, right], "Within the bound"))).text).toContain("Within the bound");
    // A value an upstream node produced with no Run or Artifact (an action's output) two hops up.
    const action = await run({ source: { kind: "plan", id: "plan-1" }, upstream_inputs_json: { bindings: [{ name: "a", source_run_id: null, artifact_id: null, value: "Action output" }] } }, "Action consumer");
    await check(await node([action], "Over an action"), "unattributed value");
  });

  it("identifies Project Research inputs at the version their writer froze: a rewritten matrix, an Archive changed or withdrawn, a legacy contract and a refusing destination keep the text on the card", async () => {
    // The Project corpus over the Source material, triaged relevant: the formal matrix writer names its connection.
    expect((await db.pool.query(`UPDATE project_corpus_items SET triage_status='relevant', relevance='relevant', confidence=0.9
      WHERE project_id=$1 AND source_item_id=$2 AND source_connection_id=$3`, [PROJECT, itemId, CONNECTION])).rowCount).toBe(1);
    const ensure = () => new ProjectResearchArtifactService(db.pool).ensureEvidenceMatrix({
      spaceId: SPACE, projectId: PROJECT, workflowId: "research-workflow", operationId: "op-1", ownerUserId: OWNER });
    const matrix = await ensure();
    const research = (input: Record<string, unknown>, text: string, patch: Record<string, unknown> = {}) =>
      run({ source: { kind: "workflow", id: "research-workflow" }, project_id: PROJECT, workflow_input_json: { project_research: { workflow_id: "research-workflow", operation_id: "op-1", ...input } } }, text, patch);
    // What `synthesisCoordinator.queue` freezes on the synthesis Run (`evidenceMatrixVersion`).
    const synthesis = async () => {
      const version = await evidenceMatrixVersion(db.pool, SPACE, PROJECT, matrix);
      return { stage_key: "synthesis", evidence_matrix_artifact_id: matrix, evidence_matrix_sha256: version.sha256, evidence_matrix_source_connection_ids: version.sourceConnectionIds };
    };
    expect((await synthesis()).evidence_matrix_source_connection_ids).toEqual([CONNECTION]);
    const report = await research(await synthesis(), "Report body");
    // The report Archive and what `queueCritique` freezes of it on the critique Run.
    const body = JSON.stringify({ summary: "Archived report" });
    const archive = await artifact(body, { run_id: report, artifact_type: "research_report.archive.v1" });
    const critique = await research({ stage_key: "synthesis_critique", report_run_id: report, archive_artifact_id: archive, archive_sha256: researchContentSha256(body) }, "Critique body");
    const page = await detail(OWNER, critique);
    expect(page.delivery).toMatchObject({ delivered: true, count: 1, result: { result: { output_json: { text: "Critique body" } } } });
    expect(page.delivery.delivered && page.delivery.sources.get(SPACE)).toEqual(expect.arrayContaining([
      { resource_type: "run", id: critique, ownGate: true }, { resource_type: "run", id: report, ownGate: true, input: true },
      { resource_type: "artifact", id: matrix, ownGate: true }, { resource_type: "artifact", id: archive, ownGate: true },
    ]));
    // The matrix carries the corpus's Source by its own lineage, pinned at the connection's revision.
    expect(Object.keys(page.collected.get(SPACE)!.connections)).toContain(CONNECTION);
    const roots = page.collected.get(SPACE)!.roots;
    for (const id of [matrix, archive]) expect(roots).toContainEqual({ resource_type: "artifact", id, gate: "artifact", level: "full", generation: expect.any(String) });
    expect(await held(OWNER, page.collected)).not.toBeNull();

    // The matrix's Source consents to local processing only: an external model receives the critique's own record
    // without its text, a local one its text.
    await localOnly(true);
    const external = await detail(OWNER, critique);
    expect(external.delivery).toMatchObject({ delivered: true, count: 1, result: { result: { id: critique, status: "succeeded", output_json: null, body_withheld: true } } });
    expect(external.delivery.delivered && external.delivery.sources.get(SPACE)).toEqual([{ resource_type: "run", id: critique, carriesContent: false }]);
    expect(external.collected.get(SPACE)?.roots ?? []).toEqual([]);
    const local = await deliver(OWNER, await read(OWNER, { read: "runs.get", params: { runId: critique } }), "local_provider");
    expect(local.text).toContain("Critique body");
    await localOnly(false);

    // The Archive body written in place by anything but the critique's own settlement: the critique read another version.
    await db.pool.query("UPDATE artifacts SET content=$2 WHERE id=$1", [archive, JSON.stringify({ summary: "Rewritten report" })]);
    expect((await detail(OWNER, critique)).text).not.toContain("Critique body");
    expect(await held(OWNER, page.collected)).toBeNull();
    await db.pool.query("UPDATE artifacts SET content=$2 WHERE id=$1", [archive, body]);
    const restored = await detail(OWNER, critique);
    expect(restored.text).toContain("Critique body");

    // The formal matrix writer rewrites the matrix in place for a later synthesis: the report and the critique over
    // it read another version, and what was delivered of them is not continued; a synthesis queued now is released.
    await ensure();
    expect(await held(OWNER, restored.collected)).toBeNull();
    expect((await detail(OWNER, report)).text).not.toContain("Report body");
    expect((await detail(OWNER, critique)).text).not.toContain("Critique body");
    expect((await detail(OWNER, await research(await synthesis(), "Fresh report"))).text).toContain("Fresh report");

    // A contract written before the versions were frozen, and the stages whose inputs are not identified: on the card.
    for (const [input, text] of [
      [{ stage_key: "synthesis", evidence_matrix_artifact_id: matrix }, "Legacy report"],
      [{ stage_key: "synthesis_critique", report_run_id: report }, "Legacy critique"],
      [{ stage_key: "synthesis_revision", evidence_matrix_artifact_id: matrix }, "Revised report"],
      [{ stage_key: "monitor_compare", source_item_ids: [itemId] }, "Comparison"],
      [{ run_kind: "pass", reason: "start", event: { kind: "start" } }, "Pass output"],
    ] as const) {
      expect((await detail(OWNER, await research(input, text))).text, text).not.toContain(text);
    }
    // A workflow Run whose input is not its execution's (no formal execution) is a domain's, not supplied.
    const loose = await run({ source: { kind: "workflow", id: "wv-1" }, workflow_input_json: { goal: "Summarize" }, route_hints_json: { workflow_execution_id: randomUUID() } }, "Loose workflow");
    expect((await detail(OWNER, loose)).text).not.toContain("Loose workflow");
  });

  it("continues a retained research context only at the version it was given, judged under the lock that holds the body: a formal matrix or Archive write waiting for the release or committed while it waits, the critique's own append, a version-proof write and an unrelated update", async () => {
    expect((await db.pool.query(`UPDATE project_corpus_items SET triage_status='relevant', relevance='relevant', confidence=0.9
      WHERE project_id=$1 AND source_item_id=$2 AND source_connection_id=$3`, [PROJECT, itemId, CONNECTION])).rowCount).toBe(1);
    /** The formal matrix writer (`synthesisCoordinator.queue` rewrites the matrix in place), on the connection given. */
    const ensure = (on: Queryable = db.pool) => new ProjectResearchArtifactService(on).ensureEvidenceMatrix({
      spaceId: SPACE, projectId: PROJECT, workflowId: "research-workflow", operationId: "op-1", ownerUserId: OWNER });
    const matrix = await ensure();
    const research = (input: Record<string, unknown>, text: string) =>
      run({ source: { kind: "workflow", id: "research-workflow" }, project_id: PROJECT, workflow_input_json: { project_research: { workflow_id: "research-workflow", operation_id: "op-1", ...input } } }, text);
    /** A report over the matrix as it is now, its Archive and a critique of it, each frozen as its formal queue freezes it, then delivered. */
    const chain = async (label: string) => {
      const version = await evidenceMatrixVersion(db.pool, SPACE, PROJECT, matrix);
      const report = await research({ stage_key: "synthesis", evidence_matrix_artifact_id: matrix, evidence_matrix_sha256: version.sha256, evidence_matrix_source_connection_ids: version.sourceConnectionIds }, `${label} report`);
      const body = JSON.stringify({ summary: `${label} archived report` });
      const archive = await artifact(body, { run_id: report, artifact_type: "research_report.archive.v1" });
      const critique = await research({ stage_key: "synthesis_critique", report_run_id: report, archive_artifact_id: archive, archive_sha256: researchContentSha256(body) }, `${label} critique`);
      const page = await detail(OWNER, critique);
      expect(page.text).toContain(`${label} critique`);
      expect(await held(OWNER, page.collected)).not.toBeNull();
      return { archive, critique, page };
    };
    /** A READ COMMITTED transaction on its own connection, as a launch bind or a queued turn runs the continuation. */
    const begin = async () => {
      const client = await db.pool.connect();
      await client.query("BEGIN");
      const pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      let open = true;
      const end = async (sql: "COMMIT" | "ROLLBACK") => {
        if (!open) return;
        open = false;
        try { await client.query(sql); } finally { client.release(); }
      };
      return { client, pid, end };
    };
    const heldOn = (client: Queryable, collected: SourceDependencyCollector) =>
      sourceDependenciesHeld(client, SPACE, collected.get(SPACE)!, { viewerUserId: OWNER, agentId: AGENT, destination: async () => "external_provider" });
    /**
     * The writer's statement executed, uncommitted, before the continuation starts; the continuation runs until it
     * waits on the writer's row lock (it judged the Artifact under `FOR KEY SHARE`, which the write does not block),
     * then the writer commits: what the continuation answers after waiting.
     */
    const windowed = async (collected: SourceDependencyCollector, write: (client: Queryable) => Promise<unknown>) => {
      const writer = await begin(), reader = await begin();
      try {
        await write(writer.client);
        let settled = false;
        const judged = heldOn(reader.client, collected).finally(() => { settled = true; });
        await waitForBlockedBy(db.pool, writer.pid, { settled: () => settled });
        expect(settled).toBe(false);
        await writer.end("COMMIT");
        return await judged;
      } finally {
        await writer.end("ROLLBACK");
        await reader.end("ROLLBACK");
      }
    };

    const first = await chain("First");
    // An unrelated write of both Artifacts (their title, another metadata key): continued.
    await db.pool.query(`UPDATE artifacts SET title='Renamed', metadata_json=COALESCE(metadata_json,'{}'::jsonb)||'{"note":"unrelated"}'::jsonb
      WHERE id=ANY($1::varchar[])`, [[matrix, first.archive]]);
    expect(await held(OWNER, first.page.collected)).not.toBeNull();
    // The critique's own formal append to the Archive version it read: continued, and still read fresh.
    await appendCritiqueToArchive(db.pool, { spaceId: SPACE, archiveArtifactId: first.archive, critiqueRunId: first.critique,
      content: JSON.stringify({ summary: "First archived report", limitations: ["Appended"] }) });
    const appended = (await db.pool.query("SELECT metadata_json->'critique_limitations' AS l, access_revision AS r FROM artifacts WHERE id=$1", [first.archive])).rows[0];
    expect(appended.l).toMatchObject({ run_id: first.critique, from_revision: appended.r - 1, to_revision: appended.r });
    expect(await held(OWNER, first.page.collected)).not.toBeNull();
    expect((await detail(OWNER, first.critique)).text).toContain("First critique");
    // The append's record rewritten alone (metadata only): neither continued nor read fresh. Restored, it is read
    // fresh again under the new revision, and the earlier delivery stays stopped.
    await db.pool.query(`UPDATE artifacts SET metadata_json=jsonb_set(metadata_json,'{critique_limitations,run_id}','"another-run"') WHERE id=$1`, [first.archive]);
    expect(await held(OWNER, first.page.collected)).toBeNull();
    expect((await detail(OWNER, first.critique)).text).not.toContain("First critique");
    await db.pool.query(`UPDATE artifacts SET metadata_json=jsonb_set(metadata_json,'{critique_limitations,run_id}',to_jsonb($2::text)) WHERE id=$1`, [first.archive, first.critique]);
    expect(await held(OWNER, first.page.collected)).toBeNull();
    const again = await detail(OWNER, first.critique);
    expect(again.text).toContain("First critique");
    expect(await held(OWNER, again.collected)).not.toBeNull();
    // The matrix's named Source connections rewritten alone (metadata only): not the version the report was given,
    // so neither continued nor read fresh. Restored, read fresh again; the earlier delivery stays stopped.
    await db.pool.query(`UPDATE artifacts SET metadata_json=jsonb_set(metadata_json,'{source_connection_ids}','[]') WHERE id=$1`, [matrix]);
    expect(await held(OWNER, again.collected)).toBeNull();
    expect((await detail(OWNER, first.critique)).text).not.toContain("First critique");
    await db.pool.query(`UPDATE artifacts SET metadata_json=jsonb_set(metadata_json,'{source_connection_ids}',$2::jsonb) WHERE id=$1`, [matrix, JSON.stringify([CONNECTION])]);
    expect(await held(OWNER, again.collected)).toBeNull();
    const third = await detail(OWNER, first.critique);
    expect(third.text).toContain("First critique");

    // Release first: the continuation holds the matrix until it commits; the formal matrix writer waits for it.
    const release = await begin();
    try {
      expect(await heldOn(release.client, third.collected)).not.toBeNull();
      let settled = false;
      const writer = ensure().finally(() => { settled = true; });
      await waitForBlockedBy(db.pool, release.pid, { settled: () => settled });
      expect(settled).toBe(false);
      await release.end("COMMIT");
      await writer;
    } finally { await release.end("ROLLBACK"); }
    expect(await held(OWNER, third.collected)).toBeNull();

    // Writer first, committing while the continuation waits on it: judged again under the lock it waited for.
    const second = await chain("Second");
    expect(await windowed(second.page.collected, client => ensure(client))).toBeNull();
    const fourth = await chain("Fourth");
    expect(await windowed(fourth.page.collected, client => client.query("UPDATE artifacts SET content=$2 WHERE id=$1",
      [fourth.archive, JSON.stringify({ summary: "Rewritten" })]))).toBeNull();
    // The critique's own formal append committed in that window: continued past it.
    const fifth = await chain("Fifth");
    expect(await windowed(fifth.page.collected, client => appendCritiqueToArchive(client, { spaceId: SPACE, archiveArtifactId: fifth.archive,
      critiqueRunId: fifth.critique, content: JSON.stringify({ summary: "Fifth", limitations: ["Appended"] }) }))).not.toBeNull();
  });

  it("judges a borrowed Artifact by its own whole gate and pins it: its producing Run's Room, a demotion, a revocation and re-grant stop it; an unrelated grant does not", async () => {
    // A Run in a Room the member is not in produced the Artifact a node was handed; both are shared with the Space.
    const room = randomUUID(), session = randomUUID();
    await db.pool.query(`INSERT INTO rooms (id,space_id,project_id,created_by_user_id,title,status,created_at,updated_at,is_mainline)
      VALUES ($1,$2,$3,$4,'Side room','active',now(),now(),false)`, [room, SPACE, PROJECT, OWNER]);
    await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at)
      VALUES (gen_random_uuid(),$1,$2,$3,'owner','active',now(),now())`, [SPACE, room, OWNER]);
    await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,agent_id,room_id,project_id,status,created_at,updated_at)
      VALUES ($1,$2,NULL,NULL,$3,$4,'active',now(),now())`, [session, SPACE, room, PROJECT]);
    const producer = await node([], "Producer output", { visibility: "space_shared", session_id: session });
    const borrowed = await artifact("Borrowed body", { run_id: producer });
    const consumer = await run({ source: { kind: "plan", id: "plan-1" }, project_id: PROJECT,
      upstream_inputs_json: { bindings: [{ name: "doc", from_node: "n0", source: "artifact", source_run_id: null, artifact_id: borrowed, value: null }] } },
    "Consumer text", { visibility: "space_shared" });
    // The member reads the consumer, but not the Artifact's Room: its text stays on the card.
    expect((await detail(MEMBER, consumer)).delivery).toMatchObject({ delivered: true, result: { result: { id: consumer, body_withheld: true } } });
    expect((await detail(OWNER, consumer)).text).toContain("Consumer text");
    await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at)
      VALUES (gen_random_uuid(),$1,$2,$3,'member','active',now(),now())`, [SPACE, room, MEMBER]);
    const first = await detail(MEMBER, consumer);
    expect(first.text).toContain("Consumer text");
    expect(first.collected.get(SPACE)!.roots).toContainEqual({ resource_type: "artifact", id: borrowed, gate: "artifact", level: "full", generation: expect.any(String) });
    expect(await held(MEMBER, first.collected)).not.toBeNull();
    // An unrelated Artifact's policy rewritten by the formal writer, and another reader's grant: nothing changes.
    const service = new ContentAccessService(db.pool);
    // The formal writer, with the owner's exposure disclosure where it narrows the audience.
    const update = async (id: string, visibility: "space_shared" | "selected_users", access_level: "full" | "summary", grants: Array<{ user_id: string; access_level: "full" | "summary" }>) => {
      const current = (await db.pool.query("SELECT visibility FROM artifacts WHERE id=$1", [id])).rows[0].visibility;
      const disclosure = current === "space_shared" && visibility !== "space_shared"
        ? (await new ContentDemotionService(db.pool).disclose(identity, "artifact", id, visibility)).confirmation_id : undefined;
      await service.updatePolicy(identity, "artifact", id, { visibility, access_level, project_id: PROJECT, grants, ...(disclosure && { demotion_confirmation_id: disclosure }) });
    };
    const other = await artifact("Other body", { visibility: "private" });
    await update(other, "selected_users", "full", [{ user_id: MEMBER, access_level: "full" }]);
    expect(await held(MEMBER, first.collected)).not.toBeNull();
    // Leaving the Room stops the continuation; coming back does not bring an earlier delivery back past its gate.
    await db.pool.query("UPDATE room_user_members SET status='removed' WHERE room_id=$1 AND user_id=$2", [room, MEMBER]);
    expect(await held(MEMBER, first.collected)).toBeNull();
    await db.pool.query("UPDATE room_user_members SET status='active' WHERE room_id=$1 AND user_id=$2", [room, MEMBER]);
    // Demoted to summary for the Space by the formal writer: withheld now, and what was delivered is not continued.
    await update(borrowed, "space_shared", "summary", []);
    expect((await detail(MEMBER, consumer)).delivery).toMatchObject({ delivered: true, result: { result: { id: consumer, body_withheld: true } } });
    expect(await held(MEMBER, first.collected)).toBeNull();
    // Shared with the member alone, in full: delivered again under the new generation.
    await update(borrowed, "selected_users", "full", [{ user_id: MEMBER, access_level: "full" }]);
    const second = await detail(MEMBER, consumer);
    expect(second.text).toContain("Consumer text");
    expect(await held(MEMBER, second.collected)).not.toBeNull();
    // The member's grant revoked and given again within one millisecond: the earlier delivery is not continued.
    await db.pool.query("UPDATE content_access_grants SET revoked_at=now(), revoked_by_user_id=$2 WHERE resource_type='artifact' AND resource_id=$1", [borrowed, OWNER]);
    await db.pool.query("UPDATE content_access_grants SET revoked_at=NULL, revoked_by_user_id=NULL WHERE resource_type='artifact' AND resource_id=$1", [borrowed]);
    expect(await held(MEMBER, second.collected)).toBeNull();
    expect(await held(MEMBER, (await detail(MEMBER, consumer)).collected)).not.toBeNull();
  });

  it("serializes a snapshot delivered on its own gate with the formal Source item rebind, in either order", async () => {
    const OTHER_CONN = randomUUID(), OTHER_CHAN = randomUUID();
    await w.addSource(OTHER_CONN, OTHER_CHAN, "Other feed", { allow_external_model_egress: true, allow_local_provider_egress: true });
    await db.pool.query(`UPDATE source_connections SET capture_policy='extract_text',
        policy_json=policy_json||'{"retention_policy":"full_text","schema_version":1,"source_egress_class":"external_provider_allowed"}'::jsonb WHERE id=$1`, [OTHER_CONN]);
    // `updateItem` rebinds only a manually saved URL item.
    await db.pool.query(`UPDATE source_items SET item_type='external_url', metadata_json=metadata_json||'{"created_by":"manual_url"}'::jsonb WHERE id=$1`, [itemId]);
    const { PgSourcesRepository } = await import("../src/modules/sources/repository.js");
    const rebind = (on: Queryable, to: string) => new PgSourcesRepository(on, config()).updateItem(identity, itemId, { connection_id: to });
    /** What a read citing only the retained snapshot (an investigation's history ref) delivered: the snapshot root alone. */
    const snapshotOnly = async () => {
      const all = (await detail(OWNER, deepRun)).collected.get(SPACE)!;
      const only = { ...all, roots: all.roots.filter(root => root.resource_type === "source_snapshot") };
      expect(only.roots).toHaveLength(1);
      return only;
    };
    const begin = async () => {
      const client = await db.pool.connect();
      await client.query("BEGIN");
      const pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      let open = true;
      return { client, pid, end: async (sql: "COMMIT" | "ROLLBACK") => {
        if (!open) return;
        open = false;
        try { await client.query(sql); } finally { client.release(); }
      } };
    };
    const judge = (on: Queryable, collected: Awaited<ReturnType<typeof snapshotOnly>>) =>
      sourceDependenciesHeld(on, SPACE, collected, { viewerUserId: OWNER, agentId: AGENT, destination: async () => "external_provider" });

    // The release first: the rebind waits for it, and what it released is not continued past the rebind.
    let delivered = await snapshotOnly();
    const reader = await begin();
    let settled = false;
    try {
      expect(await judge(reader.client, delivered)).not.toBeNull();
      const moved = rebind(db.pool, OTHER_CONN).finally(() => { settled = true; });
      await waitForBlockedBy(db.pool, reader.pid, { settled: () => settled });
      expect(settled).toBe(false);
      await reader.end("COMMIT");
      await moved;
    } finally {
      await reader.end("ROLLBACK");
    }
    expect(await held(OWNER, new Map([[SPACE, delivered]]))).toBeNull();

    // Bound back and delivered again; now the rebind first, uncommitted: the release waits for it and then refuses
    // the version it delivered.
    await rebind(db.pool, CONNECTION);
    delivered = await snapshotOnly();
    const writer = await begin();
    try {
      await rebind(writer.client, OTHER_CONN);
      settled = false;
      const judged = judge(db.pool, delivered).finally(() => { settled = true; });
      await waitForBlockedBy(db.pool, writer.pid, { settled: () => settled });
      expect(settled).toBe(false);
      await writer.end("COMMIT");
      expect(await judged).toBeNull();
    } finally {
      await writer.end("ROLLBACK");
    }
  });

  it("pins a deep read's retained original to the snapshot's own gate and generation: a change of its policy stops the continuation, another snapshot's does not", async () => {
    const page = await detail(OWNER, deepRun);
    expect(page.text).toContain("Deep analysis");
    const contract = (await db.pool.query("SELECT contract_snapshot_json AS c FROM runs WHERE id=$1", [deepRun])).rows[0].c;
    const original = contract.workflow_input_json.deep_read.original as { snapshot_id: string; artifact_id: string };
    const roots = page.collected.get(SPACE)!.roots;
    expect(roots).toContainEqual({ resource_type: "source_snapshot", id: original.snapshot_id, gate: "snapshot", level: "full", generation: expect.any(String) });
    expect(roots).toContainEqual({ resource_type: "artifact", id: original.artifact_id, gate: "artifact", level: "full", generation: expect.any(String) });
    expect(await held(OWNER, page.collected)).not.toBeNull();
    // Another snapshot of the item changes its policy: unrelated.
    const another = await saveSourceReadingDocument(db.pool, { spaceId: SPACE, itemId, document: {
      ...agentReadingDocument({ kind: "article", format: "source_text", syntax: "plain", text: "A later retained version.", sources: ["https://news.test/closure"] }, "https://news.test/closure"),
      extraction_method: "plain_text_v1" } });
    await db.pool.query("UPDATE source_snapshots SET access_level='summary' WHERE id=$1", [another.snapshotId]);
    expect(await held(OWNER, page.collected)).not.toBeNull();
    // The original's own policy narrowed and restored: its revision moved on, so the delivery is not continued.
    await db.pool.query("UPDATE source_snapshots SET access_level='summary' WHERE id=$1", [original.snapshot_id]);
    await db.pool.query("UPDATE source_snapshots SET access_level='full' WHERE id=$1", [original.snapshot_id]);
    expect(await held(OWNER, page.collected)).toBeNull();
    expect(await held(OWNER, (await detail(OWNER, deepRun)).collected)).not.toBeNull();
  });

  it("recovers a settled investigation's history from the analysis its formal settlement saved, and withholds the text when that record or its history cannot be shown", async () => {
    // A retained history material the investigation can find and read.
    const historyItem = await w.material("Quokkaledger retention history", { uri: "https://news.test/history" });
    await db.pool.query("UPDATE source_items SET project_id=$2 WHERE id=$1", [historyItem, PROJECT]);
    await saveSourceReadingDocument(db.pool, { spaceId: SPACE, itemId: historyItem, document: {
      ...agentReadingDocument({ kind: "article", format: "source_text", syntax: "plain", text: "Quokkaledger retention history body.", sources: ["https://news.test/history"] }, "https://news.test/history"),
      extraction_method: "plain_text_v1" } });
    await reindexSourceItemAndEvidenceForRetrieval(db.pool, { spaceId: SPACE, itemId: historyItem, trigger: "material_processing" });
    const job = (await db.pool.query("SELECT contract_snapshot_json AS c FROM runs WHERE id=$1", [deepRun])).rows[0].c.workflow_input_json.material_processing.id as string;
    // The deep read investigates through its own tools: it searches, reads the history and checks its report.
    await db.pool.query(`UPDATE runs SET status='running', started_at=now(), output_json=NULL, permission_snapshot_json=$2 WHERE id=$1`,
      [deepRun, { tool_grants: [{ action_id: "source.material.submit" }, { action_id: "source.material.investigate" }] }]);
    const live = (await new PgRunRepository(db.pool).getRun(SPACE, deepRun))!;
    const tools = new CliAgentToolTransport(config()), url = "https://news.test/closure";
    const found = await tools.call(live as never, { id: "search", name: "source.material.investigate", arguments: { operation: "search", query: "Quokkaledger" } });
    expect(JSON.stringify(found)).toContain(historyItem);
    expect(await tools.call(live as never, { id: "read", name: "source.material.investigate", arguments: { operation: "read", item_id: historyItem } })).toMatchObject({ ok: true });
    const draft = `Finding Q: retries need idempotency. The mechanism repeats requests. Durability remains unknown. An alternative is a durable queue. Quokkaledger history agrees. ${url}`;
    const checked = await tools.call(live as never, { id: "check", name: "source.material.investigate", arguments: { operation: "check", draft,
      questions: [{ question: "What does retry guarantee?", finding: "Finding Q: retries need idempotency.", explanation: "The mechanism repeats requests.",
        limitations: "Durability remains unknown.", alternative: "An alternative is a durable queue.", evidence_urls: [url] }],
      historical_comparison: "Quokkaledger history agrees.", remaining_gaps: ["Durability"], stop_reason: "Need a controlled experiment." } });
    expect(JSON.stringify(checked)).toContain('"ready":true');
    await db.pool.query("UPDATE runs SET output_json=$2::jsonb WHERE id=$1", [deepRun, JSON.stringify({ text: "Investigated analysis" })]);
    // In progress: the history is the job's.
    const during = await detail(OWNER, deepRun);
    expect(during.text).toContain("Investigated analysis");
    expect(during.delivery.delivered && during.delivery.sources.get(SPACE)).toContainEqual({ resource_type: "source_item", id: historyItem });
    // Submitted and settled by the formal settlement, which saves the analysis and clears the job's record.
    expect(await tools.call(live as never, { id: "submit", name: "source.material.submit", arguments: { processing_id: job, status: "succeeded",
      items: [{ url, title: "Evidence", summary: null, observed_at: new Date().toISOString(), content: { kind: "article", format: "agent_summary", syntax: "plain", text: draft, sources: [url] } }],
      failure: null, coverage: { truncated: false, exhaustive: false, limitations: [] } } })).toMatchObject({ ok: true });
    await db.pool.query("UPDATE runs SET status='succeeded' WHERE id=$1", [deepRun]);
    await new MaterialItemProcessingService(db.pool, config()).reconcileTerminal(deepRun);
    const settled = (await db.pool.query("SELECT status, metadata_json FROM extraction_jobs WHERE id=$1", [job])).rows[0];
    expect(settled.status).toBe("succeeded");
    expect(settled.metadata_json.investigation).toBeUndefined();
    const analysis = (await db.pool.query(`SELECT a.id, a.metadata_json->'reading_history_refs' AS refs FROM source_snapshots s JOIN artifacts a ON a.id=s.artifact_id
      WHERE s.origin_run_id=$1 AND s.reading_role='analysis'`, [deepRun])).rows[0];
    const historyRef = (analysis.refs as Array<{ item_id: string; artifact_id: string; snapshot_id?: string }>).find(ref => ref.item_id === historyItem)!;
    const page = await detail(OWNER, deepRun);
    expect(page.delivery).toMatchObject({ delivered: true, count: 1, result: { result: { output_json: { text: "Investigated analysis" } } } });
    expect(page.delivery.delivered && page.delivery.sources.get(SPACE)).toEqual(expect.arrayContaining([
      { resource_type: "source_item", id: itemId }, { resource_type: "source_item", id: historyItem },
      { resource_type: "artifact", id: historyRef.artifact_id, ownGate: true },
      ...(historyRef.snapshot_id ? [{ resource_type: "source_snapshot", id: historyRef.snapshot_id, ownGate: true }] : []),
    ]));
    expect(page.collected.get(SPACE)!.roots).toContainEqual({ resource_type: "source_item", id: historyItem, gate: "item", level: "full", generation: expect.any(String) });
    expect(await held(OWNER, page.collected)).not.toBeNull();
    // The history Source now consents to local processing only: an external model receives the Run's record alone.
    await localOnly(true);
    expect((await detail(OWNER, deepRun)).text).not.toContain("Investigated analysis");
    expect(await held(OWNER, page.collected)).toBeNull();
    await localOnly(false);
    // The analysis no longer records this Run: its history cannot be shown, so the text stays on the card.
    await db.pool.query(`UPDATE artifacts SET metadata_json=jsonb_set(metadata_json,'{agent_run_id}','"another-run"') WHERE id=$1`, [analysis.id]);
    expect((await detail(OWNER, deepRun)).text).not.toContain("Investigated analysis");
    await db.pool.query(`UPDATE artifacts SET metadata_json=jsonb_set(metadata_json,'{agent_run_id}',to_jsonb($2::text)) WHERE id=$1`, [analysis.id, deepRun]);
    expect((await detail(OWNER, deepRun)).text).toContain("Investigated analysis");
    // A job that failed keeps no record of what was read: nothing shows its history.
    await db.pool.query("UPDATE extraction_jobs SET status='failed' WHERE id=$1", [job]);
    expect((await detail(OWNER, deepRun)).text).not.toContain("Investigated analysis");
  });

  it("pins an upstream Run to the reader's grant revision: a revocation and re-grant within one millisecond, and the formal policy update, stop the continuation; the update waits for a pinning release", async () => {
    // The reader is another member: the upstream Run is shared with them by a grant, the read Run with the Space.
    const upstream = await node([], "Granted upstream", { visibility: "selected_users" });
    await db.pool.query(`INSERT INTO content_access_grants (id,space_id,resource_type,resource_id,grantee_user_id,granted_by_user_id,access_level,created_at,updated_at)
      VALUES (gen_random_uuid(),$1,'run',$2,$3,$4,'full','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [SPACE, upstream, MEMBER, OWNER]);
    const top = await node([upstream], "Shared conclusion", { visibility: "space_shared" });
    const first = await detail(MEMBER, top);
    expect(first.delivery).toMatchObject({ delivered: true, count: 1, result: { result: { output_json: { text: "Shared conclusion" } } } });
    expect(await held(MEMBER, first.collected)).not.toBeNull();
    // A revocation and a re-grant written within the same millisecond, the policy columns unchanged: the row's
    // `updated_at` and id come back as they were, its revision does not.
    await db.pool.query("UPDATE content_access_grants SET revoked_at='2026-01-01T00:00:00.000Z', revoked_by_user_id=$2 WHERE resource_id=$1", [upstream, OWNER]);
    await db.pool.query("UPDATE content_access_grants SET revoked_at=NULL, revoked_by_user_id=NULL WHERE resource_id=$1", [upstream]);
    expect((await db.pool.query("SELECT updated_at::text AS at FROM content_access_grants WHERE resource_id=$1", [upstream])).rows[0].at).toContain("2026-01-01");
    expect(await held(MEMBER, first.collected)).toBeNull();
    // Delivered again under the new revision, then the formal policy writer rewrites the grant unchanged.
    const second = await detail(MEMBER, top);
    expect(await held(MEMBER, second.collected)).not.toBeNull();
    const service = new ContentAccessService(db.pool);
    const policy = { visibility: "selected_users" as const, access_level: "full" as const, project_id: PROJECT, grants: [{ user_id: MEMBER, access_level: "full" as const }] };
    // A release pinning the upstream Run holds it and the grant until it commits: the formal update waits for it.
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      expect(await sourceDependenciesHeld(client, SPACE, second.collected.get(SPACE)!, { viewerUserId: MEMBER, agentId: AGENT, destination: async () => "external_provider" })).not.toBeNull();
      let updated = false;
      const update = service.updatePolicy({ spaceId: SPACE, userId: OWNER }, "run", upstream, policy).then(() => { updated = true; });
      // The update is seen waiting on a lock the release holds, not merely slow.
      const waiting = async () => (await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`)).rows[0]!.n;
      for (let tries = 0; tries < 200 && await waiting() === 0; tries++) await new Promise(resolve => setTimeout(resolve, 10));
      expect(await waiting()).toBeGreaterThan(0);
      expect(updated).toBe(false);
      await client.query("COMMIT");
      await update;
      expect(updated).toBe(true);
    } finally {
      client.release();
    }
    expect(await held(MEMBER, second.collected)).toBeNull();
    // Revoked outright: the browser still lists the read Run, whose text is now withheld; a member's notice of the
    // earlier read keeps its root and names only what they may read now.
    await db.pool.query("UPDATE content_access_grants SET revoked_at=now(), revoked_by_user_id=$2 WHERE resource_id=$1", [upstream, OWNER]);
    const third = await detail(MEMBER, top);
    expect(third.delivery).toMatchObject({ delivered: true, result: { result: { id: top, body_withheld: true } } });
    const sources = second.delivery.delivered ? second.delivery.sources.get(SPACE)! : [];
    expect(await visibleEgressGroups(db.pool, SPACE, MEMBER, [egressGroup(sources, "run")])).toEqual([{ root: [{ resource_type: "run", id: top }], named: [] }]);
    expect(await visibleEgressGroups(db.pool, SPACE, OWNER, [egressGroup(sources, "run")])).toEqual([
      { root: [{ resource_type: "run", id: top }], named: [{ resource_type: "run", id: upstream }] },
    ]);
  });

  it("gives a Run's status with its error text only as the Run's text is given: its closure judged on the Run's contract", async () => {
    const partial = await node([deepRun], "Partial output", { status: "failed", error_message: "Stopped after reading the material" });
    const status = await read(OWNER, { read: "runs.status", params: { runId: partial } });
    expect(status).toMatchObject({ result: { id: partial, status: "failed", error_message: "Stopped after reading the material" } });
    expect(JSON.stringify(status)).not.toContain("contract_snapshot_json");
    const page = await deliver(OWNER, status);
    expect(page.delivery).toMatchObject({ delivered: true, count: 1, result: { result: { id: partial, status: "failed", error_message: "Stopped after reading the material" } } });
    expect(page.delivery.delivered && page.delivery.sources.get(SPACE)).toEqual(expect.arrayContaining([
      { resource_type: "run", id: partial, ownGate: true }, { resource_type: "run", id: deepRun, ownGate: true, input: true },
      { resource_type: "source_item", id: itemId },
    ]));
    for (const hidden of ["Partial output", "model_inputs", "Upstream output"]) expect(page.text).not.toContain(hidden);
    // Over an upstream Run that cannot be shown, the status keeps the Run's state and withholds its error text.
    const orphan = await node([randomUUID()], "Orphan output", { status: "failed", error_message: "Orphan failure" });
    const withheld = await deliver(OWNER, await read(OWNER, { read: "runs.status", params: { runId: orphan } }));
    expect(withheld.delivery).toMatchObject({ delivered: true, result: { result: { id: orphan, status: "failed", error_message: null, body_withheld: true } } });
    expect(withheld.text).not.toContain("Orphan failure");
    // Over an Artifact of the Source, its closure shown, but the Source consents to local processing only: an
    // external model still receives the Run's own state, naming the Run alone and pinning nothing; a local one
    // receives its error text.
    const sourced = await artifact("Sourced body", { metadata_json: JSON.stringify({ source_connection_ids: [CONNECTION] }) });
    const failed = await run({ source: { kind: "plan", id: "plan-1" }, project_id: PROJECT,
      upstream_inputs_json: { bindings: [{ name: "doc", from_node: "n0", source: "artifact", source_run_id: null, artifact_id: sourced, value: null }] } },
    "Sourced output", { status: "failed", error_message: "Stopped after reading the material" });
    expect((await deliver(OWNER, await read(OWNER, { read: "runs.status", params: { runId: failed } }))).text).toContain("Stopped after reading the material");
    await localOnly(true);
    const refused = await deliver(OWNER, await read(OWNER, { read: "runs.status", params: { runId: failed } }));
    expect(refused.delivery).toMatchObject({ delivered: true, count: 1, result: { result: { id: failed, status: "failed", error_message: null, body_withheld: true } } });
    expect(refused.delivery.delivered && refused.delivery.sources.get(SPACE)).toEqual([{ resource_type: "run", id: failed, carriesContent: false }]);
    expect(refused.collected.get(SPACE)?.roots ?? []).toEqual([]);
    expect(refused.text).not.toContain("Stopped after reading the material");
    const local = await deliver(OWNER, await read(OWNER, { read: "runs.status", params: { runId: failed } }), "local_provider");
    expect(local.delivery).toMatchObject({ delivered: true, result: { result: { error_message: "Stopped after reading the material" } } });
  });

  it("gives a Run's attempts and retry decisions as their own record only: never an attempt's error or a decision's reason", async () => {
    const failed = await node([deepRun], "Attempted output", { status: "failed", error_message: "Attempt failure text" });
    const attempt = randomUUID(), decision = randomUUID();
    await db.pool.query(
      `INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,started_at,ended_at,exit_code,error_code,error_json,created_at,updated_at)
       VALUES ($1,$2,$3,1,'failed',now(),now(),2,'tool_failed',$4::jsonb,now(),now())`,
      [attempt, SPACE, failed, JSON.stringify({ message: "Attempt failure text" })]);
    await db.pool.query(
      `INSERT INTO run_supervisor_decisions (id,space_id,run_id,attempt_id,decision,reason_code,next_attempt_number,total_estimated_cost_usd,max_cost_usd,metadata_json,created_at)
       VALUES ($1,$2,$3,$4,'budget_exceeded','run_budget_exceeded',NULL,1.5,1,$5::jsonb,now())`,
      [decision, SPACE, failed, attempt, JSON.stringify({ note: "Decision metadata text" })]);
    const page = await read(OWNER, { read: "runs.attempts", params: { runId: failed } });
    // The person's page keeps each attempt's error and each decision's reason and metadata.
    expect(page).toMatchObject({ result: {
      attempts: [{ id: attempt, error_code: "tool_failed", error_json: { message: "Attempt failure text" } }],
      supervisor_decisions: [{ id: decision, reason_code: "run_budget_exceeded", metadata_json: { note: "Decision metadata text" } }],
    } });
    const delivered = await deliver(OWNER, page);
    expect(delivered.delivery).toMatchObject({ delivered: true, result: { result: {
      attempts: [{ id: attempt, run_id: failed, attempt_number: 1, status: "failed", exit_code: 2 }],
      supervisor_decisions: [{ id: decision, attempt_id: attempt, decision: "budget_exceeded", total_estimated_cost_usd: 1.5, max_cost_usd: 1 }],
    } } });
    // The row names the Run alone: none of its text, its inputs or its Source, and nothing pinned.
    expect(delivered.delivery.delivered && delivered.delivery.sources.get(SPACE)).toEqual([{ resource_type: "run", id: failed, carriesContent: false }]);
    expect(delivered.collected.get(SPACE)?.roots ?? []).toEqual([]);
    for (const hidden of ["Attempt failure text", "tool_failed", "run_budget_exceeded", "Decision metadata text", "Attempted output"]) {
      expect(delivered.text).not.toContain(hidden);
    }
    // A Run the reader cannot see, or none at all, is not found: the page's own gate.
    const hidden = await node([], "Private output", { owner_user_id: OWNER, visibility: "private" });
    expect(await read(MEMBER, { read: "runs.attempts", params: { runId: hidden } })).toMatchObject({ error: { status: 404 } });
    expect(await read(OWNER, { read: "runs.attempts", params: { runId: hidden } })).toMatchObject({ result: { attempts: [] } });
    expect(await read(MEMBER, { read: "runs.attempts", params: { runId: randomUUID() } })).toMatchObject({ error: { status: 404 } });
  });

  it("gives a Run's verification results as their own record only: never a result's summary, evidence or details", async () => {
    const verified = await node([deepRun], "Verified output", { status: "succeeded" });
    const result = randomUUID();
    await db.pool.query(
      `INSERT INTO verification_results (id,space_id,run_id,attempt_number,verifier_type,verifier_version,status,summary,evidence_refs_json,details_json,started_at,completed_at,created_at)
       VALUES ($1,$2,$3,1,'required_outputs','verification_engine.v1','failed','Verifier summary text',$4::jsonb,$5::jsonb,now(),now(),now())`,
      [result, SPACE, verified, JSON.stringify([{ quote: "Verifier evidence text" }]), JSON.stringify({ missing: "Verifier detail text" })]);
    const page = await read(OWNER, { read: "runs.verifications", params: { runId: verified } });
    // The person's page keeps each result's findings.
    expect(page).toMatchObject({ result: [{ id: result, summary: "Verifier summary text", details_json: { missing: "Verifier detail text" } }] });
    const delivered = await deliver(OWNER, page);
    expect(delivered.delivery).toMatchObject({ delivered: true, result: { result: [
      { id: result, run_id: verified, attempt_number: 1, verifier_type: "required_outputs", verifier_version: "verification_engine.v1", status: "failed" },
    ] } });
    // The row names the Run alone: none of its text, its inputs or its Source, and nothing pinned.
    expect(delivered.delivery.delivered && delivered.delivery.sources.get(SPACE)).toEqual([{ resource_type: "run", id: verified, carriesContent: false }]);
    expect(delivered.collected.get(SPACE)?.roots ?? []).toEqual([]);
    for (const hidden of ["Verifier summary text", "Verifier evidence text", "Verifier detail text", "Verified output"]) {
      expect(delivered.text).not.toContain(hidden);
    }
    // A Run the reader cannot see, or none at all, is not found: the page's own gate.
    const hidden = await node([], "Private output", { owner_user_id: OWNER, visibility: "private" });
    expect(await read(MEMBER, { read: "runs.verifications", params: { runId: hidden } })).toMatchObject({ error: { status: 404 } });
    expect(await read(OWNER, { read: "runs.verifications", params: { runId: hidden } })).toMatchObject({ result: [] });
    expect(await read(MEMBER, { read: "runs.verifications", params: { runId: randomUUID() } })).toMatchObject({ error: { status: 404 } });
  });

  it("gives a Run's evaluations and finalizations, and its latest of each, as their own records only: never evidence, rule trace, notes, skipped reasons, error or metadata", async () => {
    const judged = await node([deepRun], "Judged output", { status: "succeeded" });
    const evaluation = randomUUID(), finalization = randomUUID();
    await db.pool.query(
      `INSERT INTO run_evaluations (id,space_id,run_id,evaluator_type,evaluator_version,outcome_status,failure_layer,failure_reason_code,trajectory_status,evidence_json,rule_trace_json,notes,evaluated_at)
       VALUES ($1,$2,$3,'deterministic_harness','v1','failed','validation','validation_failed','incomplete',$4::jsonb,$5::jsonb,'Evaluator note text',now())`,
      [evaluation, SPACE, judged, JSON.stringify({ quote: "Evaluator evidence text" }), JSON.stringify([{ rule: "Evaluator trace text" }])]);
    await db.pool.query(
      `INSERT INTO run_finalizations (id,space_id,run_id,attempt_number,finalizer_version,status,run_evaluation_id,outcome_status,failure_layer,failure_reason_code,trajectory_status,skipped_reasons_json,error_json,metadata_json,finalized_at,created_at,settlement_json)
       VALUES ($1,$2,$3,1,'post_run_finalization.v1','completed',$4,'failed','validation','validation_failed','incomplete',$5::jsonb,$6::jsonb,$7::jsonb,now(),now(),$8::jsonb)`,
      [finalization, SPACE, judged, evaluation, JSON.stringify(["Finalizer skipped text"]), JSON.stringify({ message: "Finalizer error text" }),
        JSON.stringify({ note: "Finalizer metadata text" }), JSON.stringify({ last_failure: { key: "task_settlement", message: "Settlement failure text" } })]);
    // A second evaluation and finalization carry a diagnostic an adapter reported as its error code, not a stable code.
    const DIAGNOSTIC = "adapter crashed reading /srv/private/notes.md";
    const diagnosed = randomUUID(), diagnosedFinalization = randomUUID();
    await db.pool.query(
      `INSERT INTO run_evaluations (id,space_id,run_id,evaluator_type,evaluator_version,outcome_status,failure_layer,failure_reason_code,trajectory_status,evaluated_at)
       VALUES ($1,$2,$3,'deterministic_harness','v1','failed','unknown',$4,'incomplete',now() - interval '1 minute')`,
      [diagnosed, SPACE, judged, DIAGNOSTIC]);
    await db.pool.query(
      `INSERT INTO run_finalizations (id,space_id,run_id,attempt_number,finalizer_version,status,outcome_status,failure_layer,failure_reason_code,trajectory_status,finalized_at,created_at)
       VALUES ($1,$2,$3,2,'post_run_finalization.v1','completed','failed','unknown',$4,'incomplete',now(),now())`,
      [diagnosedFinalization, SPACE, judged, DIAGNOSTIC]);
    const evaluations = await read(OWNER, { read: "runs.evaluations", params: { runId: judged } });
    const finalizations = await read(OWNER, { read: "runs.finalizations", params: { runId: judged } });
    // The person's page keeps the reported code as stored.
    for (const page of [evaluations, finalizations]) {
      expect((page as { result: Array<{ failure_reason_code: string }> }).result.map(row => row.failure_reason_code)).toContain(DIAGNOSTIC);
    }
    // The person's page keeps the evaluator's evidence and the finalizer's error.
    expect(evaluations).toMatchObject({ result: expect.arrayContaining([expect.objectContaining({ id: evaluation, notes: "Evaluator note text", evidence_json: { quote: "Evaluator evidence text" } })]) });
    expect(finalizations).toMatchObject({ result: expect.arrayContaining([expect.objectContaining({ id: finalization, error_json: { message: "Finalizer error text" } })]) });
    const evaluated = await deliver(OWNER, evaluations), finalized = await deliver(OWNER, finalizations);
    // The model receives a stable code as it is, and any other reported code as the generic `unknown`.
    const modelRows = (delivered: typeof evaluated) => (delivered.delivery as { result: { result: Array<Record<string, unknown>> } }).result.result;
    expect(evaluated.delivery).toMatchObject({ delivered: true });
    expect(modelRows(evaluated).find(row => row.id === evaluation)).toMatchObject({
      id: evaluation, run_id: judged, evaluator_type: "deterministic_harness", evaluator_version: "v1", outcome_status: "failed",
      failure_layer: "validation", failure_reason_code: "validation_failed", trajectory_status: "incomplete",
    });
    expect(modelRows(evaluated).find(row => row.id === diagnosed)).toMatchObject({ failure_layer: "unknown", failure_reason_code: "unknown" });
    expect(finalized.delivery).toMatchObject({ delivered: true });
    expect(modelRows(finalized).find(row => row.id === finalization)).toMatchObject({
      id: finalization, run_id: judged, attempt_number: 1, status: "completed", run_evaluation_id: evaluation, outcome_status: "failed",
      failure_reason_code: "validation_failed", settlement: { status: "pending", reason_code: "settlement_pending:task_settlement" },
    });
    expect(modelRows(finalized).find(row => row.id === diagnosedFinalization)).toMatchObject({ failure_reason_code: "unknown" });
    // Each row names the Run alone: none of its text, its inputs or its Source, and nothing pinned.
    for (const delivered of [evaluated, finalized]) {
      const sources = delivered.delivery.delivered ? delivered.delivery.sources.get(SPACE) ?? [] : [];
      expect(sources).toEqual([0, 1].map(() => ({ resource_type: "run", id: judged, carriesContent: false })));
      expect(delivered.collected.get(SPACE)?.roots ?? []).toEqual([]);
      for (const hidden of ["Evaluator note text", "Evaluator evidence text", "Evaluator trace text", "Finalizer skipped text",
        "Finalizer error text", "Finalizer metadata text", "Settlement failure text", "Judged output", DIAGNOSTIC, "/srv/private"]) {
        expect(delivered.text).not.toContain(hidden);
      }
    }
    // The singular reads give the latest of each, the page's whole row and the same model copy: the latest finalization's
    // diagnostic reaches the model as `unknown`.
    const latestEvaluation = await read(OWNER, { read: "runs.evaluation", params: { runId: judged } });
    const latestFinalization = await read(OWNER, { read: "runs.finalization", params: { runId: judged } });
    expect(latestEvaluation).toMatchObject({ result: { id: evaluation, notes: "Evaluator note text" } });
    expect(latestFinalization).toMatchObject({ result: { id: diagnosedFinalization, failure_reason_code: DIAGNOSTIC } });
    const latestEvaluated = await deliver(OWNER, latestEvaluation), latestFinalized = await deliver(OWNER, latestFinalization);
    expect(latestEvaluated.delivery).toMatchObject({ delivered: true, result: { result: { id: evaluation, failure_reason_code: "validation_failed" } } });
    expect(latestFinalized.delivery).toMatchObject({ delivered: true, result: { result: { id: diagnosedFinalization, failure_reason_code: "unknown" } } });
    // Each is attributed to the record it gives — the evaluation or finalization, its root — and names the Run its path
    // reads it through by reference alone: no lineage of the Run's output, never counted as read.
    for (const [delivered, own] of [
      [latestEvaluated, { resource_type: "run_evaluation", id: evaluation }],
      [latestFinalized, { resource_type: "run_finalization", id: diagnosedFinalization }],
    ] as const) {
      const sources = delivered.delivery.delivered ? delivered.delivery.sources.get(SPACE) ?? [] : [];
      expect(sources).toEqual([own, { resource_type: "run", id: judged, carriesContent: false, contentRead: false, ownGate: true }]);
      // The record is a bare root (domain-owned); the Run is pinned through its own gate at summary level as its path.
      expect(delivered.collected.get(SPACE)?.roots ?? []).toEqual(expect.arrayContaining([
        own, { resource_type: "run", id: judged, gate: "run", level: "summary", generation: expect.any(String), path: true },
      ]));
      expect(delivered.collected.get(SPACE)?.roots ?? []).toHaveLength(2);
      for (const hidden of ["Evaluator note text", "Evaluator evidence text", "Evaluator trace text", "Judged output", DIAGNOSTIC, "/srv/private"]) {
        expect(delivered.text).not.toContain(hidden);
      }
    }
    // A Run the reader cannot see, or none at all, is not found: the page's own gate.
    const hidden = await node([], "Private output", { owner_user_id: OWNER, visibility: "private" });
    for (const name of ["runs.evaluations", "runs.finalizations"] as const) {
      expect(await read(MEMBER, { read: name, params: { runId: hidden } })).toMatchObject({ error: { status: 404 } });
      expect(await read(OWNER, { read: name, params: { runId: hidden } })).toMatchObject({ result: [] });
      expect(await read(MEMBER, { read: name, params: { runId: randomUUID() } })).toMatchObject({ error: { status: 404 } });
    }
    for (const name of ["runs.evaluation", "runs.finalization"] as const) {
      expect(await read(MEMBER, { read: name, params: { runId: hidden } })).toMatchObject({ error: { status: 404, detail: "Run not found in this space" } });
      // A visible Run with none is not found either, as the page says.
      expect(await read(OWNER, { read: name, params: { runId: hidden } })).toMatchObject({ error: { status: 404, detail: expect.stringMatching(/^No (evaluation|finalization) found/) } });
    }
  });

  it("gives a Run's route decision as the route it took only: never its reason, hints, other candidates, rejections or traces", async () => {
    const routed = await node([deepRun], "Routed output", { status: "succeeded" });
    const decision = randomUUID(), profile = randomUUID(), other = randomUUID();
    await db.pool.query(
      `INSERT INTO route_decisions (id,space_id,run_id,attempt_number,status,selected_runtime_profile_id,selected_runtime_key,selected_model_provider_id,
         reason,hints_json,candidates_json,rejected_json,fallback_chain_json,score_trace_json,created_at)
       VALUES ($1,$2,$3,1,'selected',$4,'claude_code',NULL,'Selected Private Lab Profile using deterministic policy scoring.',$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,now())`,
      [decision, SPACE, routed, profile, JSON.stringify({ sources: ["contract"], preferred_runtime_keys: ["route-hint-text"] }),
        JSON.stringify([{ runtime_profile_id: other, score: 0.4, score_trace: ["Other candidate trace"] }]),
        JSON.stringify([{ runtime_profile_id: other, reason: "Rejected: Host lab-gpu-7 offline" }]),
        JSON.stringify([profile, other]), JSON.stringify([{ runtime_profile_id: other, score_trace: ["Score trace text"] }])]);
    const page = await read(OWNER, { read: "runs.route_decision", params: { runId: routed } });
    // The person's page keeps the decision as recorded.
    expect(page).toMatchObject({ result: { id: decision, reason: "Selected Private Lab Profile using deterministic policy scoring.", rejected_json: [{ runtime_profile_id: other }] } });
    const delivered = await deliver(OWNER, page);
    expect(delivered.delivery).toMatchObject({ delivered: true, result: { result: {
      id: decision, run_id: routed, attempt_number: 1, status: "selected", selected_runtime_profile_id: profile,
      selected_runtime_key: "claude_code", selected_model_provider_id: null,
    } } });
    expect(delivered.delivery.delivered && delivered.delivery.sources.get(SPACE)).toEqual([{ resource_type: "run", id: routed, carriesContent: false }]);
    expect(delivered.collected.get(SPACE)?.roots ?? []).toEqual([]);
    for (const hidden of ["Private Lab Profile", "route-hint-text", "Other candidate trace", "lab-gpu-7", "Score trace text", other, "Routed output"]) {
      expect(delivered.text).not.toContain(hidden);
    }
    // A Run the reader cannot see, one never routed, or none at all, is not found: the page's own gate.
    const hidden = await node([], "Private output", { owner_user_id: OWNER, visibility: "private" });
    expect(await read(MEMBER, { read: "runs.route_decision", params: { runId: hidden } })).toMatchObject({ error: { status: 404 } });
    expect(await read(OWNER, { read: "runs.route_decision", params: { runId: hidden } })).toMatchObject({ error: { status: 404 } });
    expect(await read(MEMBER, { read: "runs.route_decision", params: { runId: randomUUID() } })).toMatchObject({ error: { status: 404 } });
  });

  it("gives an Agent's Runs, the Agents Runs page and its Run detail to the model exactly as runs.list and runs.get give a Run", async () => {
    const top = await node([deepRun], "Top conclusion", { visibility: "space_shared" });
    const rows = (delivered: Awaited<ReturnType<typeof deliver>>) => {
      const result = delivered.delivery.delivered ? (delivered.delivery.result as { result: unknown }).result : null;
      return Array.isArray(result) ? (result as Array<Record<string, unknown>>).map(row => [row.id, row.status, row.output_json ?? null]) : result;
    };
    const sources = (delivered: Awaited<ReturnType<typeof deliver>>) =>
      delivered.delivery.delivered ? [...(delivered.delivery.sources.get(SPACE) ?? [])].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : null;
    const lists = async () => ({
      runs: await deliver(OWNER, await read(OWNER, { read: "runs.list", query: { agent_id: AGENT, limit: "50" } })),
      agent: await deliver(OWNER, await read(OWNER, { read: "agents.agent_runs", params: { agentId: AGENT }, query: { limit: "50" } })),
      page: await deliver(OWNER, await read(OWNER, { read: "agents.runs.list", query: { agent_id: AGENT, limit: "50" } })),
    });
    const external = await lists();
    expect(external.runs.text).toContain("Top conclusion");
    for (const shared of [external.agent, external.page]) {
      expect(rows(shared)).toEqual(rows(external.runs));
      expect(sources(shared)).toEqual(sources(external.runs));
      // Never the Run's contract, instruction or the upstream values it was handed.
      for (const hidden of ["plan-1", "Upstream output", "Synthetic retained original wording"]) expect(shared.text).not.toContain(hidden);
    }
    const single = await deliver(OWNER, await read(OWNER, { read: "agents.runs.get", params: { runId: top } }));
    const own = await detail(OWNER, top);
    expect(single.delivery).toMatchObject({ delivered: true, count: 1, result: { result: { id: top, output_json: { text: "Top conclusion" } } } });
    expect(sources(single)).toEqual(sources(own));
    // The Source two hops up consents to local processing only: none of the shared reads gives an external model the text.
    await localOnly(true);
    const refused = await lists();
    for (const shared of [refused.runs, refused.agent, refused.page]) expect(shared.text).not.toContain("Top conclusion");
    expect(rows(refused.agent)).toEqual(rows(refused.runs));
    const withheld = await deliver(OWNER, await read(OWNER, { read: "agents.runs.get", params: { runId: top } }));
    expect(withheld.text).not.toContain("Top conclusion");
    // The same withheld row, less the work Skill hash only `runs.get` adds.
    const { work_skill: _skill, ...ownWithheld } = rows(await detail(OWNER, top)) as Record<string, unknown>;
    expect(rows(withheld)).toEqual(ownWithheld);
    // An Agent or Run the reader cannot open is not found, as on the page.
    const hidden = await node([], "Private output", { owner_user_id: OWNER, visibility: "private" });
    expect(await read(MEMBER, { read: "agents.runs.get", params: { runId: hidden } })).toMatchObject({ error: { status: 404 } });
    expect(await read(OWNER, { read: "agents.agent_runs", params: { agentId: randomUUID() } })).toMatchObject({ error: { status: 404 } });
  });

  it("gives a proposal's text to the model only as the Run that wrote it is released, otherwise its reviewed metadata", async () => {
    // The writing Run was handed an Artifact that names the Source it was drawn from.
    const borrowed = await artifact("Borrowed body", { metadata_json: JSON.stringify({ source_connection_id: CONNECTION }) });
    const top = await run({ source: { kind: "plan", id: "plan-1" }, project_id: PROJECT,
      upstream_inputs_json: { bindings: [{ name: "doc", from_node: "n0", source: "artifact", source_run_id: null, artifact_id: borrowed, value: null }] } },
    "Top conclusion", { visibility: "space_shared" });
    const proposal = randomUUID(), own = randomUUID();
    const insert = (id: string, title: string, payload: Record<string, unknown>, runId: string | null) => db.pool.query(
      `INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,rationale,created_by_user_id,owner_user_id,visibility,created_by_run_id,created_at,updated_at)
       VALUES ($1,$2,$3,'task_create','pending','low','normal',$4,$5::jsonb,'Derived rationale',$6,$6,'space_shared',$7,now(),now())`,
      [id, SPACE, PROJECT, title, JSON.stringify(payload), OWNER, runId]);
    await insert(proposal, "Follow up the finding", { proposed_content: "Derived finding body" }, top);
    // A person's own proposal: no Run, report, citation or provenance says where its text came from.
    await insert(own, "Unattributed title", { proposed_content: "Unattributed body" }, null);
    const page = await read(OWNER, { read: "runs.proposals", params: { runId: top } });
    // The person's card is the browser DTO, unchanged.
    expect(page).toMatchObject({ result: { items: [{ id: proposal, created_by_run_id: top, proposed_title: "Follow up the finding", proposed_content: "Derived finding body" }] } });
    expect(JSON.stringify(page)).not.toContain("model_inputs");

    // Released with the Run that wrote it and every input that Run's own text was derived from.
    const external = await deliver(OWNER, page);
    expect(external.delivery).toMatchObject({ delivered: true, count: 1, withheld: 0 });
    for (const shown of ["Follow up the finding", "Derived finding body", "Derived rationale"]) expect(external.text).toContain(shown);
    for (const hidden of ["Top conclusion", "Borrowed body", "model_inputs", "body_withheld"]) expect(external.text).not.toContain(hidden);
    const sources = external.delivery.delivered ? external.delivery.sources.get(SPACE)! : [];
    expect(sources).toEqual(expect.arrayContaining([
      { resource_type: "proposal", id: proposal }, { resource_type: "run", id: top, carriesContent: false },
      { resource_type: "run", id: top, ownGate: true, input: true }, { resource_type: "artifact", id: borrowed, ownGate: true },
    ]));
    // Audit: the notice is rooted in the proposal read, the Run and Artifact beside it; the Source, the Run and the
    // Artifact are pinned to the reader's own gates.
    expect(egressGroup(sources, "proposal").root).toEqual([{ resource_type: "proposal", id: proposal }]);
    const recorded = external.collected.get(SPACE)!;
    expect(Object.keys(recorded.connections)).toContain(CONNECTION);
    expect(recorded.roots).toContainEqual({ resource_type: "run", id: top, gate: "run", level: "full", generation: expect.any(String) });
    expect(recorded.roots).toContainEqual({ resource_type: "artifact", id: borrowed, gate: "artifact", level: "full", generation: expect.any(String) });
    expect(await held(OWNER, external.collected)).not.toBeNull();

    // The Source the writing Run read consents to local processing only: an external model receives the proposal's
    // reviewed metadata alone, a local one its text; the earlier external release is no longer held.
    await localOnly(true);
    const again = await read(OWNER, { read: "runs.proposals", params: { runId: top } });
    const refused = await deliver(OWNER, again);
    expect(refused.delivery).toMatchObject({ delivered: true, count: 1, withheld: 0 });
    for (const hidden of ["Follow up the finding", "Derived finding body", "Derived rationale", borrowed]) expect(refused.text).not.toContain(hidden);
    const metadata = refused.delivery.delivered ? (refused.delivery.result as { result: { items: Array<Record<string, unknown>> } }).result : { items: [] };
    expect(metadata.items).toEqual([expect.objectContaining({ id: proposal, proposal_type: "task_create", status: "pending", created_by_run_id: top, body_withheld: true })]);
    expect(Object.keys(metadata.items[0]!)).not.toEqual(expect.arrayContaining(["proposed_title", "proposed_content", "rationale", "provenance_entries"]));
    expect(refused.delivery.delivered && refused.delivery.sources.get(SPACE)).toEqual([
      { resource_type: "proposal", id: proposal }, { resource_type: "run", id: top, carriesContent: false },
    ]);
    expect((await deliver(OWNER, again, "local_provider")).text).toContain("Derived finding body");
    expect(await held(OWNER, external.collected)).toBeNull();

    // The older reads of the same DTO judge it the same way; a proposal with no recorded origin is metadata alone.
    await localOnly(false);
    const detailed = await deliver(OWNER, await read(OWNER, { read: "proposals.get", params: { proposalId: proposal } }));
    expect(detailed.text).toContain("Derived finding body");
    const browserOwn = await read(OWNER, { read: "proposals.get", params: { proposalId: own } });
    expect(browserOwn).toMatchObject({ result: { proposed_title: "Unattributed title", proposed_content: "Unattributed body" } });
    const listed = await deliver(OWNER, await read(OWNER, { read: "proposals.list", query: { status: "all", project_id: PROJECT } }));
    expect(listed.delivery).toMatchObject({ delivered: true, count: 2, withheld: 0 });
    for (const hidden of ["Unattributed title", "Unattributed body"]) expect(listed.text).not.toContain(hidden);
    expect(listed.text).toContain("Derived finding body");
    for (const unattributed of [await deliver(OWNER, browserOwn), await deliver(OWNER, browserOwn, "local_provider")]) {
      expect(unattributed.delivery).toMatchObject({ delivered: true, count: 1 });
      expect(unattributed.text).toContain('"body_withheld":true');
      for (const hidden of ["Unattributed title", "Unattributed body", "Derived rationale"]) expect(unattributed.text).not.toContain(hidden);
    }
    // A Run the reader cannot see is not found, whatever it created.
    const hidden = await node([], "Private output", { owner_user_id: OWNER, visibility: "private" });
    expect(await read(MEMBER, { read: "runs.proposals", params: { runId: hidden } })).toMatchObject({ error: { status: 404 } });
  });

  it("attributes an Activity consolidation Proposal's text to the Activity and the Run that produced it: its full read gate, its inputs' Sources and destination, its taint", async () => {
    // The producing Run was handed an Artifact that names the Source it was drawn from.
    const borrowed = await artifact("Borrowed body", { metadata_json: JSON.stringify({ source_connection_id: CONNECTION }) });
    const producer = await run({ source: { kind: "plan", id: "plan-1" }, project_id: PROJECT,
      upstream_inputs_json: { bindings: [{ name: "doc", from_node: "n0", source: "artifact", source_run_id: null, artifact_id: borrowed, value: null }] } },
    "Producer conclusion", { visibility: "space_shared" });
    const activity = randomUUID();
    await db.pool.query(
      `INSERT INTO activity_records (id,space_id,user_id,owner_user_id,activity_type,title,content,payload_json,status,visibility,source_run_id,occurred_at,created_at,updated_at)
       VALUES ($1,$2,$3,$3,'run_event','Run reported activity','Activity body the Run wrote','{}'::jsonb,'raw','private',$4,now(),now(),now())`,
      [activity, SPACE, OWNER, producer]);
    // The formal consolidation writer turns the Activity into a Memory Proposal carrying its title and body.
    const batch = await new PgActivityConsolidationRepository(db.pool).runPending({ spaceId: SPACE, actingUserId: OWNER, batchLimit: 10, activityIds: [activity] });
    const [proposal] = batch.proposals_created as string[];
    expect(proposal).toBeTruthy();
    const get = async (destination: RetrievalEgressDestination = "external_provider") =>
      deliver(OWNER, await read(OWNER, { read: "proposals.get", params: { proposalId: proposal } }), destination);
    // The browser shows the Activity as its provenance, unchanged.
    expect(JSON.stringify(await read(OWNER, { read: "proposals.get", params: { proposalId: proposal } }))).toContain("Activity body the Run wrote");

    // Released with the Activity (its B11 type kept for the audit) and the producing Run with that Run's inputs.
    const shown = await get();
    expect(shown.text).toContain("Activity body the Run wrote");
    const sources = shown.delivery.delivered ? shown.delivery.sources.get(SPACE)! : [];
    expect(sources).toEqual(expect.arrayContaining([
      { resource_type: "proposal", id: proposal }, { resource_type: "activity", id: activity, ownGate: true, input: true },
      { resource_type: "run", id: producer, ownGate: true, input: true }, { resource_type: "artifact", id: borrowed, ownGate: true },
    ]));
    expect(egressGroup(sources, "proposal").root).toEqual([{ resource_type: "proposal", id: proposal }]);
    expect(Object.keys(shown.collected.get(SPACE)!.connections)).toContain(CONNECTION);
    expect(shown.collected.get(SPACE)!.roots).toContainEqual({ resource_type: "run", id: producer, gate: "run", level: "full", generation: expect.any(String) });
    expect(shown.collected.get(SPACE)!.modelOutputRuns).toContain(producer);

    // The Source the producing Run read consents to local processing only: an external model gets the Proposal's
    // reviewed metadata alone, a local one its text, and the earlier external release is no longer held.
    await localOnly(true);
    const refused = await get();
    expect(refused.text).toContain('"body_withheld":true');
    expect(refused.text).not.toContain("Activity body the Run wrote");
    expect((await get("local_provider")).text).toContain("Activity body the Run wrote");
    expect(await held(OWNER, shown.collected)).toBeNull();
    await localOnly(false);

    // The producing Run's context tainted since: whoever reads the Activity in full, its text stays on the card.
    await db.pool.query("UPDATE runs SET has_context_taint=true WHERE id=$1", [producer]);
    const tainted = await get();
    expect(tainted.text).toContain('"body_withheld":true');
    expect(tainted.text).not.toContain("Activity body the Run wrote");
    await db.pool.query("UPDATE runs SET has_context_taint=false WHERE id=$1", [producer]);
    // The producing Run no longer the reader's in full (another owner's private Run): metadata alone.
    await db.pool.query("UPDATE runs SET owner_user_id=$2, visibility='private' WHERE id=$1", [producer, MEMBER]);
    expect((await get()).text).not.toContain("Activity body the Run wrote");
  });

  it("pins a Proposal's text copied from an imported conversation, a Memory entry or a Source item to each object's own formal gate and generation; a nested Proposal is metadata alone", async () => {
    // An imported conversation shared with the Space, as the import reconciler writes it.
    const machine = randomUUID(), host = randomUUID(), folder = randomUUID(), location = randomUUID();
    await db.pool.query("INSERT INTO machines (id,owner_user_id,display_name,device_kind,created_at,updated_at) VALUES ($1,$2,'Laptop','laptop',now(),now())", [machine, OWNER]);
    await db.pool.query(`INSERT INTO hosts (id,owner_user_id,machine_id,name,kind,environment_kind,status,created_at,updated_at)
      VALUES ($1,$2,$3,'laptop','remote','linux_native','online',now(),now())`, [host, OWNER, machine]);
    await db.pool.query(`INSERT INTO project_folders (id,space_id,project_id,created_by_user_id,name,status,kind,is_primary,protected,system_managed,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'repo','active','code',false,false,false,now(),now())`, [folder, SPACE, PROJECT, OWNER]);
    await db.pool.query(`INSERT INTO workspace_locations (id,space_id,project_folder_id,execution_host_id,execution_host_kind,display_path,execution_ready,status,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'remote','/home/me/project',true,'active',now(),now())`, [location, SPACE, folder, host]);
    const sessions = new PgImportedSessionRepository(db.pool);
    const session = (await sessions.reconcile({
      spaceId: SPACE, projectId: PROJECT, projectFolderId: folder, workspaceLocationId: location, executionHostId: host, ownerUserId: OWNER,
      runtimeKey: "claude_code", installation: "own", visibility: "space_shared",
      session: { session_id: "sess-shared", cwd: "/home/me/project", title: "shared", updated_at: "2026-08-20T10:00:00.000Z" },
      loadState: "complete", error: null,
      records: [{ record_key: "m1", kind: "user_message", sequence: 0, occurred_at: null, text: "We ship with pnpm", tool_name: null, tool_status: null,
        tool_input: null, tool_output: null, raw_json: null, truncated: false }],
    })).session.id;
    // The formal packet applier writes the child Memory Proposal carrying the extracted text and the conversation as its provenance.
    const packet = randomUUID();
    await db.pool.query(
      `INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,rationale,created_by_user_id,owner_user_id,visibility,created_at,updated_at)
       VALUES ($1,$2,$3,'imported_history_memory_packet','pending','low','normal','Imported history',$4::jsonb,'Packet',$5,$5,'space_shared',now(),now())`,
      [packet, SPACE, PROJECT, JSON.stringify({ operation: "imported_history_memory_packet", project_id: PROJECT, checkpoint_id: null,
        candidates: [{ text: "Imported fact: the project ships with pnpm", source_record_ids: [], source_session_ids: [session] }] }), OWNER]);
    const registry = new ProposalApplierRegistry();
    registerImportedHistoryProposalAppliers(registry);
    const applied = await registry.apply({ db: db.pool, proposal: (await db.pool.query("SELECT * FROM proposals WHERE id=$1", [packet])).rows[0], userId: OWNER } as never);
    const [child] = (applied.result as { generated_child_proposal_ids: string[] }).generated_child_proposal_ids;
    const get = async (id: string, userId = MEMBER) => deliver(userId, await read(userId, { read: "proposals.get", params: { proposalId: id } }));
    const shown = async (id: string, text: string, userId = MEMBER) => {
      const result = await get(id, userId);
      expect(result.text, text).toContain(text);
      return result;
    };
    const withheld = async (id: string, text: string, userId = MEMBER) => {
      const result = await get(id, userId);
      expect(result.text).toContain('"body_withheld":true');
      expect(result.text).not.toContain(text);
    };
    const IMPORTED = "Imported fact: the project ships with pnpm";

    // A member who reads the shared conversation in full is given the text, the conversation pinned on its own gate.
    const first = await shown(child!, IMPORTED);
    expect(first.collected.get(SPACE)!.roots).toContainEqual({ resource_type: "imported_session", id: session, gate: "content", level: "full", generation: expect.any(String) });
    expect(await held(MEMBER, first.collected)).not.toBeNull();
    // The owner keeps the conversation private (`setVisibility`, an ordinary update): while a continuation holds the
    // conversation the write waits for it (a share, not a key share), and the next continuation sees it.
    const holder = await db.pool.connect();
    try {
      await holder.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      expect(await sourceDependenciesHeld(holder, SPACE, first.collected.get(SPACE)!, { viewerUserId: MEMBER, agentId: AGENT, destination: async () => "external_provider" })).not.toBeNull();
      const pid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      let done = false;
      const writing = sessions.setVisibility(SPACE, session, "private").then(() => { done = true; });
      await waitForBlockedBy(db.pool, pid, { settled: () => done });
      expect(done).toBe(false);
      await holder.query("COMMIT");
      await writing;
      holder.release();
    } catch (error) {
      holder.release(true);
      throw error;
    }
    expect(await held(MEMBER, first.collected)).toBeNull();
    await withheld(child!, IMPORTED);
    // Shared again: the earlier release stays withdrawn (its generation moved on); a fresh one is given and held.
    await sessions.setVisibility(SPACE, session, "space_shared");
    expect(await held(MEMBER, first.collected)).toBeNull();
    const again = await shown(child!, IMPORTED);
    expect(await held(MEMBER, again.collected)).not.toBeNull();
    // Deleted: nothing continues, nothing is given.
    await sessions.deleteSessions(SPACE, [session]);
    expect(await held(MEMBER, again.collected)).toBeNull();
    await withheld(child!, IMPORTED);

    // A Proposal drawn from a shared Project Memory entry: raised to highly restricted (kept to its owner), its policy
    // changed, or the member's
    // grant revoked and given again, and the earlier release is not continued.
    const memory = randomUUID();
    await db.pool.query(
      `INSERT INTO memory_entries (id,space_id,scope_type,memory_type,content,status,created_at,updated_at,owner_user_id,sensitivity_level,access_level,
                                   namespace,title,visibility,confidence,importance,version,access_count,project_id)
       VALUES ($1,$2,'project','project','Memory body','active',now(),now(),$3,'normal','full',$4,'Memory','space_shared',1,0.5,1,0,$5)`,
      [memory, SPACE, OWNER, `project.${PROJECT}`, PROJECT]);
    const insert = async (title: string, payload: Record<string, unknown>) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,rationale,created_by_user_id,owner_user_id,visibility,created_at,updated_at)
         VALUES ($1,$2,$3,'task_create','pending','low','normal',$4,$5::jsonb,'Copied rationale',$6,$6,'space_shared',now(),now())`,
        [id, SPACE, PROJECT, title, JSON.stringify(payload), OWNER]);
      return id;
    };
    const fromMemory = await insert("Copied from a memory", { provenance_entries: [{ source_type: "memory", source_id: memory }] });
    const fromMemoryRelease = await shown(fromMemory, "Copied from a memory");
    expect(fromMemoryRelease.collected.get(SPACE)!.roots).toContainEqual({ resource_type: "memory", id: memory, gate: "content", level: "full", generation: expect.any(String) });
    expect(await held(MEMBER, fromMemoryRelease.collected)).not.toBeNull();
    await db.pool.query("UPDATE memory_entries SET sensitivity_level='highly_restricted', visibility='private' WHERE id=$1", [memory]);
    expect(await held(MEMBER, fromMemoryRelease.collected)).toBeNull();
    await withheld(fromMemory, "Copied from a memory");
    await db.pool.query("UPDATE memory_entries SET sensitivity_level='normal', visibility='space_shared' WHERE id=$1", [memory]);
    expect(await held(MEMBER, fromMemoryRelease.collected)).toBeNull();
    // The owner's own Memory entry shared with the member in full through the formal policy writer (which writes a new
    // version); that grant revoked and given again, then the policy changed again (another version): none continues.
    const service = new ContentAccessService(db.pool);
    const own = randomUUID();
    await db.pool.query(
      `INSERT INTO memory_entries (id,space_id,scope_type,memory_type,content,status,created_at,updated_at,owner_user_id,subject_user_id,sensitivity_level,
                                   access_level,namespace,title,visibility,confidence,importance,version,access_count,root_memory_id)
       VALUES ($1,$2,'user','preference','Own memory body','active',now(),now(),$3,$3,'normal','full','user.default','Own','private',1,0.5,1,0,$1)`,
      [own, SPACE, OWNER]);
    const shared = (await service.updatePolicy(identity, "memory", own, { visibility: "selected_users", access_level: "full", project_id: null,
      grants: [{ user_id: MEMBER, access_level: "full" }] })).resource_id;
    const fromOwn = await insert("Copied from an own memory", { provenance_entries: [{ source_type: "memory", source_id: shared }] });
    const granted = await shown(fromOwn, "Copied from an own memory");
    expect(await held(MEMBER, granted.collected)).not.toBeNull();
    await db.pool.query("UPDATE content_access_grants SET revoked_at=now(), revoked_by_user_id=$2 WHERE resource_type='memory' AND resource_id=$1", [shared, OWNER]);
    expect(await held(MEMBER, granted.collected)).toBeNull();
    await withheld(fromOwn, "Copied from an own memory");
    await db.pool.query("UPDATE content_access_grants SET revoked_at=NULL, revoked_by_user_id=NULL WHERE resource_type='memory' AND resource_id=$1", [shared]);
    expect(await held(MEMBER, granted.collected)).toBeNull();
    const regranted = await shown(fromOwn, "Copied from an own memory");
    expect(await held(MEMBER, regranted.collected)).not.toBeNull();
    await service.updatePolicy(identity, "memory", shared, { visibility: "selected_users", access_level: "full", project_id: null,
      grants: [{ user_id: MEMBER, access_level: "summary" }] });
    expect(await held(MEMBER, regranted.collected)).toBeNull();
    await withheld(fromOwn, "Copied from an own memory");

    // A Source item read on its own is pinned to the reader's generation: narrowed and restored, not continued.
    const fromItem = await insert("Copied from an item", { provenance_entries: [{ source_type: "source_item", source_id: itemId }] });
    const itemRelease = await shown(fromItem, "Copied from an item", OWNER);
    expect(itemRelease.collected.get(SPACE)!.roots).toContainEqual({ resource_type: "source_item", id: itemId, gate: "item", level: "full", generation: expect.any(String) });
    expect(await held(OWNER, itemRelease.collected)).not.toBeNull();
    await db.pool.query("UPDATE source_items SET visibility='private' WHERE id=$1", [itemId]);
    await db.pool.query("UPDATE source_items SET visibility='space_shared' WHERE id=$1", [itemId]);
    expect(await held(OWNER, itemRelease.collected)).toBeNull();
    expect(await held(OWNER, (await shown(fromItem, "Copied from an item", OWNER)).collected)).not.toBeNull();

    // A Proposal copied from another Proposal: that Proposal's own origins are not closed here, so even its owner,
    // who reads both in full, is given the reviewed metadata alone.
    const nested = await insert("Copied from a proposal", { provenance_entries: [{ source_type: "proposal", source_id: fromItem }] });
    await withheld(nested, "Copied from a proposal", OWNER);
  });

  it("gives a Proposal's text copied from evidence only as the evidence's formal detail serves it, pinned to each source it carries; a writer of the evidence, its sources or an imported conversation waits for a release holding them", async () => {
    // A Source item and its retained snapshot, outside any connection and shared with the Space, and evidence extracted from both.
    const item = randomUUID(), snapshot = randomUUID(), evidence = randomUUID();
    await db.pool.query(
      `INSERT INTO source_items (id,space_id,owner_user_id,visibility,item_type,title,first_seen_at,last_seen_at,content_state,retention_policy,excerpt,created_at,updated_at)
       VALUES ($1,$2,$3,'space_shared','feed_entry','Loose item',now(),now(),'excerpt_saved','summary_only','Loose excerpt',now(),now())`, [item, SPACE, OWNER]);
    await db.pool.query(
      `INSERT INTO source_snapshots (id,space_id,owner_user_id,visibility,access_level,source_item_id,snapshot_type,capture_method,trust_level,captured_at,created_at,updated_at)
       VALUES ($1,$2,$3,'space_shared','full',$4,'extracted','manual','normal',now(),now(),now())`, [snapshot, SPACE, OWNER, item]);
    await db.pool.query(
      `INSERT INTO extracted_evidence (id,space_id,owner_user_id,visibility,source_item_id,source_snapshot_id,evidence_type,title,content_excerpt,trust_level,extraction_method,status,created_at,updated_at)
       VALUES ($1,$2,$3,'space_shared',$4,$5,'excerpt','Loose evidence','Evidence excerpt','normal','manual','active',now(),now())`, [evidence, SPACE, OWNER, item, snapshot]);
    const proposal = randomUUID();
    await db.pool.query(
      `INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,rationale,created_by_user_id,owner_user_id,visibility,created_at,updated_at)
       VALUES ($1,$2,$3,'task_create','pending','low','normal','Copied from evidence',$4::jsonb,'Copied rationale',$5,$5,'space_shared',now(),now())`,
      [proposal, SPACE, PROJECT, JSON.stringify({ provenance_entries: [{ source_type: "extracted_evidence", source_id: evidence }] }), OWNER]);
    const get = async () => deliver(MEMBER, await read(MEMBER, { read: "proposals.get", params: { proposalId: proposal } }));
    const shown = async () => {
      const result = await get();
      expect(result.text).toContain("Copied from evidence");
      expect(result.collected.get(SPACE)!.roots).toContainEqual({ resource_type: "extracted_evidence", id: evidence, gate: "content", level: "full", generation: expect.any(String) });
      expect(await held(MEMBER, result.collected)).not.toBeNull();
      return result;
    };
    const withheld = async () => {
      const result = await get();
      expect(result.text).toContain('"body_withheld":true');
      expect(result.text).not.toContain("Copied from evidence");
    };

    // The member reads the evidence and every source of it in full: the text is given and held.
    let release = await shown();
    // The evidence row stays full while its snapshot is demoted to summary for the Space: the detail serves the
    // evidence at summary, so the copy stays on the card and the earlier release is not continued; restored, the
    // earlier release is still not continued (the snapshot's generation moved on), a fresh one is.
    await db.pool.query("UPDATE source_snapshots SET access_level='summary' WHERE id=$1", [snapshot]);
    expect(await held(MEMBER, release.collected)).toBeNull();
    await withheld();
    await db.pool.query("UPDATE source_snapshots SET access_level='full' WHERE id=$1", [snapshot]);
    expect(await held(MEMBER, release.collected)).toBeNull();
    release = await shown();
    // The same for the Source item it was extracted from, narrowed and restored.
    await db.pool.query("UPDATE source_items SET access_level='summary' WHERE id=$1", [item]);
    await withheld();
    await db.pool.query("UPDATE source_items SET access_level='full' WHERE id=$1", [item]);
    expect(await held(MEMBER, release.collected)).toBeNull();
    release = await shown();

    // A continuation holding the evidence and its sources: each formal or ordinary writer of the evidence row, of
    // the snapshot and of the item waits for it (a share, not a key share), and is seen by the next continuation.
    const holding = async (write: () => Promise<unknown>) => {
      const client = await db.pool.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        expect(await sourceDependenciesHeld(client, SPACE, release.collected.get(SPACE)!, { viewerUserId: MEMBER, agentId: AGENT, destination: async () => "external_provider" })).not.toBeNull();
        const pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        let done = false;
        const writing = write().then(() => { done = true; });
        await waitForBlockedBy(db.pool, pid, { settled: () => done });
        expect(done).toBe(false);
        await client.query("COMMIT");
        await writing;
        client.release();
      } catch (error) {
        client.release(true);
        throw error;
      }
      expect(await held(MEMBER, release.collected)).toBeNull();
    };
    await holding(() => db.pool.query("UPDATE extracted_evidence SET visibility='private' WHERE id=$1", [evidence]));
    await withheld();
    await db.pool.query("UPDATE extracted_evidence SET visibility='space_shared' WHERE id=$1", [evidence]);
    release = await shown();
    await holding(() => db.pool.query("UPDATE source_snapshots SET visibility='private' WHERE id=$1", [snapshot]));
    await db.pool.query("UPDATE source_snapshots SET visibility='space_shared' WHERE id=$1", [snapshot]);
    release = await shown();
    await holding(() => db.pool.query("UPDATE source_items SET visibility='private' WHERE id=$1", [item]));
    await withheld();
  });

  it("holds a Proposal copied from evidence to the internal origin and Project share its text carries: a formal archive waits for a release holding them, and a revoke and re-grant is not continued", async () => {
    const proposalFrom = async (evidence: string, title: string) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,rationale,created_by_user_id,owner_user_id,visibility,created_at,updated_at)
         VALUES ($1,$2,$3,'task_create','pending','low','normal',$4,$5::jsonb,'Copied rationale',$6,$6,'space_shared',now(),now())`,
        [id, SPACE, PROJECT, title, JSON.stringify({ provenance_entries: [{ source_type: "extracted_evidence", source_id: evidence }] }), OWNER]);
      const get = async () => deliver(MEMBER, await read(MEMBER, { read: "proposals.get", params: { proposalId: id } }));
      return {
        shown: async () => {
          const result = await get();
          expect(result.text).toContain(title);
          expect(result.collected.get(SPACE)!.roots).toContainEqual(expect.objectContaining({ resource_type: "extracted_evidence", id: evidence, level: "full" }));
          expect(await held(MEMBER, result.collected)).not.toBeNull();
          return result;
        },
        withheld: async () => {
          const result = await get();
          expect(result.text).toContain('"body_withheld":true');
          expect(result.text).not.toContain(title);
        },
      };
    };
    /** `write` arriving while a continuation holds `release` (REPEATABLE READ, as the release runs): it waits, then commits. */
    const holding = async (release: { collected: SourceDependencyCollector }, write: () => Promise<unknown>) => {
      const client = await db.pool.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        expect(await sourceDependenciesHeld(client, SPACE, release.collected.get(SPACE)!, { viewerUserId: MEMBER, agentId: AGENT, destination: async () => "external_provider" })).not.toBeNull();
        const pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        let done = false;
        const writing = write().then(() => { done = true; });
        await waitForBlockedBy(db.pool, pid, { settled: () => done });
        expect(done).toBe(false);
        await client.query("COMMIT");
        await writing;
        client.release();
      } catch (error) {
        client.release(true);
        throw error;
      }
    };

    // Evidence normalized from an Activity the member reads: its text is held to that Activity.
    const activity = randomUUID(), fromActivity = randomUUID();
    await db.pool.query(
      `INSERT INTO activity_records (id,space_id,user_id,owner_user_id,activity_type,title,content,payload_json,status,visibility,occurred_at,created_at,updated_at)
       VALUES ($1,$2,$3,$3,'user_capture','Captured thought','Captured body','{}'::jsonb,'processed','space_shared',now(),now(),now())`, [activity, SPACE, OWNER]);
    await db.pool.query(
      `INSERT INTO extracted_evidence (id,space_id,owner_user_id,visibility,source_object_type,source_object_id,evidence_type,title,content_excerpt,trust_level,extraction_method,status,created_at,updated_at)
       VALUES ($1,$2,$3,'space_shared','activity_record',$4,'excerpt','Normalized evidence','Normalized excerpt','normal','internal_normalization','active',now(),now())`,
      [fromActivity, SPACE, OWNER, activity]);
    const normalized = await proposalFrom(fromActivity, "Copied from normalized evidence");
    let release = await normalized.shown();
    // The formal archive (`activity.archive`, its owner's operation) arriving while a continuation holds the release
    // waits for it; once committed, the next continuation finds the origin withdrawn and the copy stays on the card.
    const actor = {
      principal: { kind: "user", id: OWNER }, on_behalf_of_user_id: OWNER, agent_id: null, run_id: null, origin: "manual",
      effective_origin: "manual", root_run_id: null, continuation_hops: 0, surface: "web", space_id: SPACE,
    } as unknown as OperationActor;
    const archive = async () => {
      const outcome = await (await operationRuntime(config())).execute("activity.archive", { activity_id: activity }, actor, randomUUID(), randomUUID());
      expect(outcome.http_status, JSON.stringify(outcome)).toBe(200);
    };
    await holding(release, archive);
    expect(await held(MEMBER, release.collected)).toBeNull();
    await normalized.withheld();
    // Brought back: a fresh release is given, the one from before the archive is not continued (the Activity's
    // generation moved on with the archive, migration 0045).
    await db.pool.query("UPDATE activity_records SET status='processed' WHERE id=$1", [activity]);
    expect(await held(MEMBER, release.collected)).toBeNull();
    release = await normalized.shown();
    // The other order: the archive's transaction holds the Activity first; a release then waits for its commit and
    // finds the origin withdrawn.
    const archiver = await db.pool.connect();
    try {
      await archiver.query("BEGIN");
      await new PgActivityRepository(archiver).setStatus({ spaceId: SPACE, userId: OWNER }, activity, "archived");
      const pid = (await archiver.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      let done = false;
      const continuing = held(MEMBER, release.collected).then(value => { done = true; return value; });
      await waitForBlockedBy(db.pool, pid, { settled: () => done });
      expect(done).toBe(false);
      await archiver.query("COMMIT");
      expect(await continuing).toBeNull();
    } finally {
      await archiver.query("ROLLBACK").catch(() => undefined);
      archiver.release();
    }
    await normalized.withheld();

    // Evidence extracted from a Note of another Project, shared into the member's Project: held to that share.
    const other = randomUUID(), note = randomUUID(), fromNote = randomUUID();
    await db.pool.query("INSERT INTO projects (id,space_id,owner_user_id,name,status,settings_json,created_at,updated_at) VALUES ($1,$2,$3,'Other','active','{}',now(),now())", [other, SPACE, OWNER]);
    await db.pool.query(
      `INSERT INTO space_objects (id,space_id,object_type,title,visibility,owner_user_id,primary_project_id,created_at,updated_at)
       VALUES ($1,$2,'note','Other project note','space_shared',$3,$4,now(),now())`, [note, SPACE, OWNER, other]);
    await db.pool.query(
      `INSERT INTO extracted_evidence (id,space_id,owner_user_id,visibility,source_object_type,source_object_id,evidence_type,title,content_excerpt,trust_level,extraction_method,status,created_at,updated_at)
       VALUES ($1,$2,$3,'space_shared','note',$4,'excerpt','Note evidence','Note excerpt','normal','manual','active',now(),now())`, [fromNote, SPACE, OWNER, note]);
    const fromShared = await proposalFrom(fromNote, "Copied from note evidence");
    const share = { spaceId: SPACE, objectId: note, projectId: PROJECT, ownerProjectId: other, userId: OWNER };
    // Not shared yet: the member does not read the Note, so the copy stays on the card.
    await fromShared.withheld();
    await shareSpaceObjectWithProject(db.pool, share);
    let shared = await fromShared.shown();
    // The formal revoke waits for a continuation holding the share; committed, the release is not continued.
    await holding(shared, () => withQueryableTransaction(db.pool, tx => revokeSpaceObjectProjectShare(tx, share)));
    expect(await held(MEMBER, shared.collected)).toBeNull();
    await fromShared.withheld();
    // Shared again on the same row: the earlier release is not continued (the share's generation moved on), a fresh one is.
    await shareSpaceObjectWithProject(db.pool, share);
    expect(await held(MEMBER, shared.collected)).toBeNull();
    shared = await fromShared.shown();
    expect(await held(MEMBER, shared.collected)).not.toBeNull();
  });

  it("gives a Proposal copied from evidence normalized from a Run's Activity only as that producing Run's own output is given; evidence from a Source keeps its path", async () => {
    // A Run that produced an Activity (its output), kept private by its owner; evidence normalized from that Activity,
    // which the member reads by its own gate, and a Proposal copied from it.
    const producer = await node([], "Producer output", { run_type: "agent", instructed_by_user_id: OWNER, visibility: "private" });
    const activity = randomUUID(), evidence = randomUUID(), proposal = randomUUID();
    await db.pool.query(
      `INSERT INTO activity_records (id,space_id,user_id,owner_user_id,activity_type,title,content,payload_json,status,visibility,source_run_id,occurred_at,created_at,updated_at)
       VALUES ($1,$2,$3,$3,'user_capture','Produced activity','Produced body','{}'::jsonb,'processed','space_shared',$4,now(),now(),now())`, [activity, SPACE, OWNER, producer]);
    await db.pool.query(
      `INSERT INTO extracted_evidence (id,space_id,owner_user_id,visibility,source_object_type,source_object_id,evidence_type,title,content_excerpt,trust_level,extraction_method,status,created_at,updated_at)
       VALUES ($1,$2,$3,'space_shared','activity_record',$4,'excerpt','Produced evidence','Produced excerpt','normal','internal_normalization','active',now(),now())`,
      [evidence, SPACE, OWNER, activity]);
    await db.pool.query(
      `INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,rationale,created_by_user_id,owner_user_id,visibility,created_at,updated_at)
       VALUES ($1,$2,$3,'task_create','pending','low','normal','Copied from produced evidence',$4::jsonb,'Copied rationale',$5,$5,'space_shared',now(),now())`,
      [proposal, SPACE, PROJECT, JSON.stringify({ provenance_entries: [{ source_type: "extracted_evidence", source_id: evidence }] }), OWNER]);
    const get = async () => deliver(MEMBER, await read(MEMBER, { read: "proposals.get", params: { proposalId: proposal } }));
    // The member reads the evidence and its Activity, not the Run that produced it: metadata alone.
    const reduced = await get();
    expect(reduced.text).toContain('"body_withheld":true');
    expect(reduced.text).not.toContain("Copied from produced evidence");
    // The producing Run shared with the Space: the copy is given, carried with that Run as an input.
    await db.pool.query("UPDATE runs SET visibility='space_shared' WHERE id=$1", [producer]);
    const given = await get();
    expect(given.text).toContain("Copied from produced evidence");
    expect(given.collected.get(SPACE)!.roots).toContainEqual(expect.objectContaining({ resource_type: "run", id: producer, level: "full" }));
    expect(await held(MEMBER, given.collected)).not.toBeNull();
    // Kept private again: the earlier release is not continued.
    await db.pool.query("UPDATE runs SET visibility='private' WHERE id=$1", [producer]);
    expect(await held(MEMBER, given.collected)).toBeNull();
    expect((await get()).text).toContain('"body_withheld":true');
  });

  it("holds a Proposal copied from subscribed Source evidence to the subscription that admits it: the formal unsubscribe waits for a holding release or is seen by it, a resubscription is not the old generation, and a delivery its window covers stays given", async () => {
    // A Source the member subscribed to a day ago (the subscription row and its open window, as the formal subscribe
    // writes them), an item delivered before that (readable through the live subscription alone) and one inside it.
    const connection = randomUUID(), channel = randomUUID();
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    await db.pool.query(
      `INSERT INTO source_connections (id,space_id,provider_connector_id,owner_user_id,name,status,visibility,capture_policy,trust_level,consent_json,policy_json,config_json,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'Subscribed feed','active','space_shared','reference_only','normal',$5::jsonb,'{"schema_version":1,"source_egress_class":"external_provider_allowed"}','{}',$6,$6)`,
      // Its consent names the member as a reader of what it releases to a model; which items they receive is still
      // their subscription's (the item gate).
      [connection, SPACE, CONNECTOR, OWNER, JSON.stringify({ schema_version: 1, owner_user_id: OWNER, allow_external_model_egress: true, allow_local_provider_egress: true, allowed_reader_user_ids: [MEMBER] }), hoursAgo(96)]);
    await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'Subscribed channel','feed','active','daily',$5,$5)`, [channel, SPACE, connection, OWNER, hoursAgo(96)]);
    await db.pool.query(`INSERT INTO source_channel_user_subscriptions (id,space_id,source_channel_id,user_id,status,library_enabled,digest_enabled,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'subscribed',true,true,$5,$5)`, [randomUUID(), SPACE, channel, MEMBER, hoursAgo(24)]);
    await db.pool.query(`INSERT INTO source_channel_subscription_windows (id,space_id,source_channel_id,user_id,subscribed_at) VALUES ($1,$2,$3,$4,$5)`,
      [randomUUID(), SPACE, channel, MEMBER, hoursAgo(24)]);
    const copied = async (title: string, firstSeen: string) => {
      const item = randomUUID(), evidence = randomUUID(), proposal = randomUUID();
      await db.pool.query(
        `INSERT INTO source_items (id,space_id,owner_user_id,visibility,connection_id,item_type,title,first_seen_at,last_seen_at,content_state,retention_policy,excerpt,created_at,updated_at)
         VALUES ($1,$2,$3,'space_shared',$4,'feed_entry',$5,$6,$6,'excerpt_saved','summary_only','Feed excerpt',$6,$6)`, [item, SPACE, OWNER, connection, `${title} item`, firstSeen]);
      await db.pool.query(
        `INSERT INTO extracted_evidence (id,space_id,owner_user_id,visibility,source_item_id,evidence_type,title,content_excerpt,trust_level,extraction_method,status,created_at,updated_at)
         VALUES ($1,$2,$3,'space_shared',$4,'excerpt','Feed evidence','Feed evidence excerpt','normal','manual','active',now(),now())`, [evidence, SPACE, OWNER, item]);
      await db.pool.query(
        `INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,rationale,created_by_user_id,owner_user_id,visibility,created_at,updated_at)
         VALUES ($1,$2,$3,'task_create','pending','low','normal',$4,$5::jsonb,'Copied rationale',$6,$6,'space_shared',now(),now())`,
        [proposal, SPACE, PROJECT, title, JSON.stringify({ provenance_entries: [{ source_type: "extracted_evidence", source_id: evidence }] }), OWNER]);
      const get = async () => deliver(MEMBER, await read(MEMBER, { read: "proposals.get", params: { proposalId: proposal } }));
      return {
        shown: async () => {
          const result = await get();
          expect(result.text).toContain(title);
          expect(result.collected.get(SPACE)!.roots).toContainEqual(expect.objectContaining({ resource_type: "extracted_evidence", id: evidence, level: "full" }));
          expect(await held(MEMBER, result.collected)).not.toBeNull();
          return result;
        },
        withheld: async () => {
          const result = await get();
          expect(result.text).toContain('"body_withheld":true');
          expect(result.text).not.toContain(title);
        },
      };
    };
    const older = await copied("Copied from an earlier delivery", hoursAgo(48));
    const newer = await copied("Copied from a subscribed delivery", hoursAgo(1));
    /** The formal subscription writer (`source.channel.set_subscription`'s service), on `db` (a transaction's client, or the pool). */
    const subscription = (status: "subscribed" | "muted", on: Queryable = db.pool) =>
      new SourceChannelService(on, config()).setSubscription({ spaceId: SPACE, userId: MEMBER } as never, channel, status);

    let early = await older.shown();
    let windowed = await newer.shown();
    // The formal unsubscribe arriving while a continuation holds the earlier delivery's release waits for it; once
    // committed, the next continuation finds the subscription gone and the copy stays on the card. The delivery inside
    // the subscription window keeps its historical eligibility: its release continues and it is given afresh.
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      expect(await sourceDependenciesHeld(client, SPACE, early.collected.get(SPACE)!, { viewerUserId: MEMBER, agentId: AGENT, destination: async () => "external_provider" })).not.toBeNull();
      const pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      let done = false;
      const leaving = subscription("muted").then(() => { done = true; });
      await waitForBlockedBy(db.pool, pid, { settled: () => done });
      expect(done, "the unsubscribe waits for the holding release").toBe(false);
      await client.query("COMMIT");
      await leaving;
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
    expect(await held(MEMBER, early.collected)).toBeNull();
    await older.withheld();
    expect(await held(MEMBER, windowed.collected)).not.toBeNull();
    await newer.shown();

    // Subscribed again: the earlier delivery is readable again, but the release given before is not continued — the
    // subscription that admits it now is a new generation, never the one it was given under. A fresh one is given; the
    // windowed delivery's release still continues.
    await subscription("subscribed");
    expect(await held(MEMBER, early.collected)).toBeNull();
    early = await older.shown();
    expect(await held(MEMBER, windowed.collected)).not.toBeNull();

    // The other order: the unsubscribe's transaction holds the subscription first; a continuation then waits for its
    // commit and finds the subscription gone.
    const leaver = await db.pool.connect();
    try {
      await leaver.query("BEGIN");
      await subscription("muted", leaver);
      const pid = (await leaver.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      let done = false;
      const continuing = held(MEMBER, early.collected).then(value => { done = true; return value; });
      await waitForBlockedBy(db.pool, pid, { settled: () => done });
      expect(done, "the continuation waits for the unsubscribe").toBe(false);
      await leaver.query("COMMIT");
      expect(await continuing).toBeNull();
    } finally {
      await leaver.query("ROLLBACK").catch(() => undefined);
      leaver.release();
    }
    await older.withheld();
    expect(await held(MEMBER, windowed.collected)).not.toBeNull();
    await newer.shown();
  });

  it("gives evidence read on its own exactly as a Proposal borrowing it: through its formal gate, pinned to the subscription, window or grant that admits it and to the Runs whose output it is, on both channels", async () => {
    // A Source the member subscribed to a day ago, as in the Proposal case above: an item delivered before that
    // (readable through the live subscription alone) and one inside the subscription window.
    const connection = randomUUID(), channel = randomUUID(), other = randomUUID();
    await seedSpaceMember(db.pool, { space: SPACE, user: other });
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    await db.pool.query(
      `INSERT INTO source_connections (id,space_id,provider_connector_id,owner_user_id,name,status,visibility,capture_policy,trust_level,consent_json,policy_json,config_json,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'Two-channel feed','active','space_shared','reference_only','normal',$5::jsonb,'{"schema_version":1,"source_egress_class":"external_provider_allowed"}','{}',$6,$6)`,
      [connection, SPACE, CONNECTOR, OWNER, JSON.stringify({ schema_version: 1, owner_user_id: OWNER, allow_external_model_egress: true, allow_local_provider_egress: true, allowed_reader_user_ids: [MEMBER] }), hoursAgo(96)]);
    await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,query_fingerprint,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'Two-channel channel','feed','active','daily','two-channel',$5,$5)`, [channel, SPACE, connection, OWNER, hoursAgo(96)]);
    await db.pool.query(`INSERT INTO source_channel_user_subscriptions (id,space_id,source_channel_id,user_id,status,library_enabled,digest_enabled,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'subscribed',true,true,$5,$5)`, [randomUUID(), SPACE, channel, MEMBER, hoursAgo(24)]);
    await db.pool.query(`INSERT INTO source_channel_subscription_windows (id,space_id,source_channel_id,user_id,subscribed_at) VALUES ($1,$2,$3,$4,$5)`,
      [randomUUID(), SPACE, channel, MEMBER, hoursAgo(24)]);
    /** Evidence of one delivery, a Proposal copied from it, and the three ways its text reaches the model. */
    const delivered = async (title: string, firstSeen: string) => {
      const item = randomUUID(), evidence = randomUUID(), proposal = randomUUID(), excerpt = `${title} excerpt`;
      await db.pool.query(
        `INSERT INTO source_items (id,space_id,owner_user_id,visibility,connection_id,item_type,title,first_seen_at,last_seen_at,content_state,retention_policy,excerpt,created_at,updated_at)
         VALUES ($1,$2,$3,'space_shared',$4,'feed_entry',$5,$6,$6,'excerpt_saved','summary_only','Feed excerpt',$6,$6)`, [item, SPACE, OWNER, connection, `${title} item`, firstSeen]);
      await db.pool.query(
        `INSERT INTO extracted_evidence (id,space_id,owner_user_id,visibility,source_item_id,evidence_type,title,content_excerpt,trust_level,extraction_method,status,created_at,updated_at)
         VALUES ($1,$2,$3,'space_shared',$4,'excerpt',$5,$6,'normal','manual','active',now(),now())`, [evidence, SPACE, OWNER, item, `${title} evidence`, excerpt]);
      await db.pool.query(
        `INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,rationale,created_by_user_id,owner_user_id,visibility,created_at,updated_at)
         VALUES ($1,$2,$3,'task_create','pending','low','normal',$4,$5::jsonb,'Copied rationale',$6,$6,'space_shared',now(),now())`,
        [proposal, SPACE, PROJECT, `Copied: ${title}`, JSON.stringify({ provenance_entries: [{ source_type: "extracted_evidence", source_id: evidence }] }), OWNER]);
      // The Source item it was extracted from, read on its own (`sources.items.get`): the same admission, by the same
      // rule (`sourceItemAdmissionSql`), as the evidence.
      const channels = {
        get: async () => deliver(MEMBER, await read(MEMBER, { read: "sources.evidence.get", params: { evidenceId: evidence } })),
        list: async () => deliver(MEMBER, await read(MEMBER, { read: "sources.evidence.list", query: { source_item_id: item } })),
        proposal: async () => deliver(MEMBER, await read(MEMBER, { read: "proposals.get", params: { proposalId: proposal } })),
        item: async () => deliver(MEMBER, await read(MEMBER, { read: "sources.items.get", params: { itemId: item } })),
      };
      const words = { get: excerpt, list: excerpt, proposal: `Copied: ${title}`, item: `${title} item` };
      const pinnedItem = { resource_type: "source_item", id: item, gate: "item", level: "full", generation: expect.any(String) };
      const pinnedEvidence = { resource_type: "extracted_evidence", id: evidence, gate: "content", level: "full", generation: expect.any(String) };
      return {
        evidence, item,
        /** Given on every channel, each pinned to the evidence's formal gate and held. */
        shown: async () => {
          const out: Record<string, Awaited<ReturnType<typeof deliver>>> = {};
          for (const [name, get] of Object.entries(channels)) {
            const result = await get();
            expect(result.text, name).toContain(words[name as keyof typeof words]);
            expect(result.collected.get(SPACE)!.roots, name).toContainEqual(name === "item" ? pinnedItem : pinnedEvidence);
            expect(result.collected.get(SPACE)!.roots, name).not.toContainEqual({ resource_type: "extracted_evidence", id: evidence });
            expect(await held(MEMBER, result.collected), name).not.toBeNull();
            out[name] = result;
          }
          return out;
        },
        /** Given on no channel: the evidence is not the reader's (the direct reads find nothing, the Proposal keeps its metadata). */
        withheld: async () => {
          for (const [name, get] of Object.entries(channels)) {
            const result = await get();
            expect(result.text, name).not.toContain(words[name as keyof typeof words]);
          }
          expect((await channels.proposal()).text).toContain('"body_withheld":true');
        },
      };
    };
    /** Whether every channel's earlier release is continued. */
    const continued = async (releases: Record<string, { collected: SourceDependencyCollector }>) =>
      Object.fromEntries(await Promise.all(Object.entries(releases).map(async ([name, release]) => [name, await held(MEMBER, release.collected) !== null])));
    const all = (value: boolean) => ({ get: value, list: value, proposal: value, item: value });
    const older = await delivered("Earlier delivery", hoursAgo(48));
    const newer = await delivered("Windowed delivery", hoursAgo(1));
    const subscription = (status: "subscribed" | "muted") =>
      new SourceChannelService(db.pool, config()).setSubscription({ spaceId: SPACE, userId: MEMBER } as never, channel, status);

    // The browser keeps its Evidence page: the detail's body is the public DTO, with no model annotation.
    const browser = await read(MEMBER, { read: "sources.evidence.get", params: { evidenceId: older.evidence } });
    expect((browser as { result?: unknown }).result).toMatchObject({ id: older.evidence, content_excerpt: "Earlier delivery excerpt", effective_access_level: "full" });
    expect((browser as { result?: unknown }).result).not.toHaveProperty("model_inputs");

    let early = await older.shown();
    let windowed = await newer.shown();
    // Unsubscribed by the formal writer: the live-only delivery is withdrawn on every channel and no earlier release
    // continues; the delivery its window covers keeps its historical eligibility on every channel.
    await subscription("muted");
    expect(await continued(early)).toEqual(all(false));
    await older.withheld();
    expect(await continued(windowed)).toEqual(all(true));
    await newer.shown();

    // Unsubscribed and subscribed again within one millisecond by the formal writer (`updated_at` the same instant
    // both times): the subscription's revision still moves on, so a release given before is never continued.
    // One fixed instant after every delivery, so the windows it opens cover neither item.
    const instant = new Date(Math.floor(Date.now() / 1000) * 1000 + 3_600_000);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(instant);
      await subscription("subscribed");
      early = await older.shown();
      await subscription("muted");
      await subscription("subscribed");
      expect((await db.pool.query("SELECT updated_at FROM source_channel_user_subscriptions WHERE source_channel_id=$1 AND user_id=$2", [channel, MEMBER])).rows[0].updated_at)
        .toEqual(instant);
    } finally {
      vi.useRealTimers();
    }
    expect(await continued(early)).toEqual(all(false));
    early = await older.shown();
    expect(await continued(windowed)).toEqual(all(true));

    // The channel archived and brought back by the formal `source.channel.update` while its connection stays active:
    // its id, the subscription and the window are as they were, but neither delivery was readable in between, so no
    // earlier release continues on any channel — the window's nor the live subscription's, the evidence's nor the
    // item read on its own or listed by the Library; fresh ones are given. Paused and resumed (the gates admit through
    // a paused channel alike), the releases continue.
    const library = async () => {
      const result = await deliver(MEMBER, await read(MEMBER, { read: "sources.items.list", query: { connection_id: connection } }));
      expect(result.text).toContain("Windowed delivery item");
      expect(result.collected.get(SPACE)!.roots).toContainEqual(
        { resource_type: "source_item", id: newer.item, gate: "library", level: "full", generation: expect.any(String) });
      return result;
    };
    let listed = await library();
    const owner = {
      principal: { kind: "user", id: OWNER }, on_behalf_of_user_id: OWNER, agent_id: null, run_id: null, origin: "manual",
      effective_origin: "manual", root_run_id: null, continuation_hops: 0, surface: "web", space_id: SPACE,
    } as unknown as OperationActor;
    const channelStatus = async (status: "archived" | "paused" | "active") => {
      const outcome = await (await operationRuntime(config())).execute("source.channel.update", { source_channel_id: channel, changes: { status } }, owner, randomUUID(), randomUUID());
      expect(outcome.http_status, JSON.stringify(outcome)).toBe(200);
    };
    await channelStatus("archived");
    await older.withheld();
    await newer.withheld();
    await channelStatus("active");
    expect(await continued(early)).toEqual(all(false));
    expect(await continued(windowed)).toEqual(all(false));
    expect(await held(MEMBER, listed.collected)).toBeNull();
    early = await older.shown();
    windowed = await newer.shown();
    listed = await library();
    await channelStatus("paused");
    await channelStatus("active");
    expect(await continued(early)).toEqual(all(true));
    expect(await continued(windowed)).toEqual(all(true));
    expect(await held(MEMBER, listed.collected)).not.toBeNull();

    // The connection opened to selected readers through the formal policy writer, the member among them: given and held.
    const acl = new ContentAccessService(db.pool);
    const policy = async (grants: string[], demoting = false) => acl.updatePolicy(identity, "source_connection", connection, {
      visibility: "selected_users", access_level: "full", project_id: null, grants: grants.map(user_id => ({ user_id, access_level: "full" })),
      ...(demoting && { demotion_confirmation_id: (await new ContentDemotionService(db.pool).disclose(identity, "source_connection", connection, "selected_users")).confirmation_id }),
    });
    await policy([MEMBER, other], true);
    early = await older.shown();
    const historic = await newer.shown();
    // The member removed, then added back, by the same writer — the connection's visibility, level and Project
    // unchanged: no earlier release continues on any channel, for either delivery; fresh ones are given.
    await policy([other]);
    await older.withheld();
    await newer.withheld();
    await policy([MEMBER, other]);
    expect(await continued(early)).toEqual(all(false));
    expect(await continued(historic)).toEqual(all(false));
    await older.shown();
    await newer.shown();

    // A retained record written before evidence read on its own was pinned (version 9) holding a bare evidence root
    // cannot say what admitted it, nor one written before evidence carried the Run that wrote it (version 10, pinned
    // or bare): neither is continued. The same roots at the current version are read as they are.
    const stored = serializeSourceDependencies(early.get.collected.get(SPACE)!);
    expect(parseSourceDependencies(stored)).not.toBeNull();
    const bare = { ...stored, version: 9, roots: [{ resource_type: "extracted_evidence", id: older.evidence }] };
    expect(parseSourceDependencies(bare)).toBeNull();
    expect(parseSourceDependencies({ ...bare, version: 10 })).toBeNull();
    expect(parseSourceDependencies({ ...stored, version: 10 })).toBeNull();
    // Version 11 evidence may have carried another Run's appended observation (`evidence_observations`): withdrawn too;
    // version 12 evidence given in full its writer's whole batch record (ids the prefilter never sent): withdrawn too.
    expect(parseSourceDependencies({ ...bare, version: 11 })).toBeNull();
    expect(parseSourceDependencies({ ...bare, version: 12 })).toBeNull();
    // Before version 15 the personal search gave a bare evidence root its text — beside a model-output Run held only by
    // lineage, or with no producing Run at all (formal manual evidence): withdrawn either way. From version 15 a bare
    // evidence root carries the row's own record alone.
    expect(parseSourceDependencies({ ...bare, version: 13, model_output_runs: [] })).toBeNull();
    expect(parseSourceDependencies({ ...bare, version: 14, model_output_runs: [] })).toBeNull();
    expect(parseSourceDependencies({ ...bare, version: 15, model_output_runs: [] })).not.toBeNull();
    expect(parseSourceDependencies({ ...bare, version: 14, model_output_runs: [randomUUID()] })).toBeNull();
    expect(parseSourceDependencies({ ...bare, version: 15, model_output_runs: [randomUUID()] })).not.toBeNull();
  });

  it("gives evidence normalized from a Run's Activity on its own detail only as that producing Run's output is given, like a Proposal borrowing it; a summary-level row gives its own record alone", async () => {
    const producer = await node([], "Producer output", { run_type: "agent", instructed_by_user_id: OWNER, visibility: "private" });
    const activity = randomUUID(), evidence = randomUUID();
    await db.pool.query(
      `INSERT INTO activity_records (id,space_id,user_id,owner_user_id,activity_type,title,content,payload_json,status,visibility,source_run_id,occurred_at,created_at,updated_at)
       VALUES ($1,$2,$3,$3,'user_capture','Produced activity','Produced body','{}'::jsonb,'processed','space_shared',$4,now(),now(),now())`, [activity, SPACE, OWNER, producer]);
    await db.pool.query(
      `INSERT INTO extracted_evidence (id,space_id,owner_user_id,visibility,source_object_type,source_object_id,evidence_type,title,content_excerpt,trust_level,extraction_method,status,created_at,updated_at)
       VALUES ($1,$2,$3,'space_shared','activity_record',$4,'excerpt','Produced evidence title','Produced evidence excerpt','normal','internal_normalization','active',now(),now())`,
      [evidence, SPACE, OWNER, activity]);
    const get = async () => deliver(MEMBER, await read(MEMBER, { read: "sources.evidence.get", params: { evidenceId: evidence } }));
    const list = async () => deliver(MEMBER, await read(MEMBER, { read: "sources.evidence.list", query: { evidence_type: "excerpt" } }));
    // The member reads the evidence and its Activity, not the Run that produced it: the row's own record, no text.
    for (const reduced of [await get(), await list()]) {
      expect(reduced.delivery).toMatchObject({ delivered: true });
      expect(reduced.text).toContain(evidence);
      expect(reduced.text).toContain('"text_withheld":true');
      for (const words of ["Produced evidence title", "Produced evidence excerpt"]) expect(reduced.text).not.toContain(words);
      expect(reduced.collected.get(SPACE)?.roots ?? []).not.toContainEqual(expect.objectContaining({ resource_type: "run", id: producer }));
    }
    // The producing Run shared with the Space: the text is given, carried with that Run through its own gate.
    await db.pool.query("UPDATE runs SET visibility='space_shared' WHERE id=$1", [producer]);
    const given = await get();
    expect(given.text).toContain("Produced evidence excerpt");
    expect(given.collected.get(SPACE)!.roots).toEqual(expect.arrayContaining([
      { resource_type: "extracted_evidence", id: evidence, gate: "content", level: "full", generation: expect.any(String) },
      expect.objectContaining({ resource_type: "run", id: producer, gate: "run", level: "full" }),
    ]));
    expect(await held(MEMBER, given.collected)).not.toBeNull();
    // Kept private again: the earlier release is not continued, and the detail gives the row's own record.
    await db.pool.query("UPDATE runs SET visibility='private' WHERE id=$1", [producer]);
    expect(await held(MEMBER, given.collected)).toBeNull();
    expect((await get()).text).toContain('"text_withheld":true');

    // A row the browser serves at summary level (the evidence shared at summary): its titles stay on the card; the
    // model receives its own record, never audited as read.
    await db.pool.query("UPDATE runs SET visibility='space_shared' WHERE id=$1", [producer]);
    await db.pool.query("UPDATE extracted_evidence SET access_level='summary' WHERE id=$1", [evidence]);
    const browser = await read(MEMBER, { read: "sources.evidence.get", params: { evidenceId: evidence } });
    expect((browser as { result?: unknown }).result).toMatchObject({ title: "Produced evidence title", content_excerpt: null, effective_access_level: "summary" });
    const summary = await get();
    expect(summary.delivery).toMatchObject({ delivered: true });
    expect(summary.text).toContain('"text_withheld":true');
    expect(summary.text).not.toContain("Produced evidence title");
    // Its own record given at summary level: the root keeps that level (from version 22).
    expect(summary.collected.get(SPACE)!.roots).toContainEqual({ resource_type: "extracted_evidence", id: evidence, level: "summary" });
  });

  it("carries the Run that wrote evidence through post-processing's extract_evidence (no Artifact) on every channel, through its whole read gate; withheld, the copy names neither that Run nor an Artifact, nor free-text record values", async () => {
    // A Source the member reads through a live subscription and its window, as a post-processing rule's channel.
    const connection = randomUUID(), channel = randomUUID(), item = randomUUID();
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    await db.pool.query(
      `INSERT INTO source_connections (id,space_id,provider_connector_id,owner_user_id,name,status,visibility,capture_policy,trust_level,consent_json,policy_json,config_json,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'Processed feed','active','space_shared','reference_only','normal',$5::jsonb,'{"schema_version":1,"source_egress_class":"external_provider_allowed"}','{}',$6,$6)`,
      [connection, SPACE, CONNECTOR, OWNER, JSON.stringify({ schema_version: 1, owner_user_id: OWNER, allow_external_model_egress: true, allow_local_provider_egress: true, allowed_reader_user_ids: [MEMBER] }), hoursAgo(96)]);
    await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'Processed channel','feed','active','daily',$5,$5)`, [channel, SPACE, connection, OWNER, hoursAgo(96)]);
    await db.pool.query(`INSERT INTO source_channel_user_subscriptions (id,space_id,source_channel_id,user_id,status,library_enabled,digest_enabled,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'subscribed',true,true,$5,$5)`, [randomUUID(), SPACE, channel, MEMBER, hoursAgo(24)]);
    await db.pool.query(`INSERT INTO source_channel_subscription_windows (id,space_id,source_channel_id,user_id,subscribed_at) VALUES ($1,$2,$3,$4,$5)`,
      [randomUUID(), SPACE, channel, MEMBER, hoursAgo(24)]);
    await db.pool.query(
      `INSERT INTO source_items (id,space_id,owner_user_id,visibility,connection_id,item_type,title,first_seen_at,last_seen_at,content_state,retention_policy,excerpt,created_at,updated_at)
       VALUES ($1,$2,$3,'space_shared',$4,'feed_entry','Processed item',$5,$5,'excerpt_saved','summary_only','Feed excerpt',$5,$5)`, [item, SPACE, OWNER, connection, hoursAgo(1)]);
    // The post-processing Run of the owner's rule, kept private: its prompt held what the rule read.
    const writer = await node([], "Post-processing output", { run_type: "agent", instructed_by_user_id: OWNER, visibility: "private" });
    /** The formal writer's step after the Run settles (`materializeOutputs`), with only the given actions on. */
    const materialize = async (actions: Record<string, boolean>, title: string) => {
      const [conn] = (await db.pool.query("SELECT * FROM source_connections WHERE id=$1", [connection])).rows;
      const items = (await db.pool.query("SELECT * FROM source_items WHERE id=$1", [item])).rows;
      const agentRun = await new PgRunRepository(db.pool).getRun(SPACE, writer);
      const service = new SourcePostProcessingService(db.pool, config()) as unknown as { materializeOutputs(input: unknown): Promise<{ artifactIds: string[] }> };
      const out = await service.materializeOutputs({
        sourceChannelId: channel, connection: conn, rule: null, postProcessingRunId: randomUUID(), agentRun, actorUserId: OWNER, triggerType: "manual",
        items, evidence: [], actions: normalizeActions(actions), inputConfig: normalizeInputConfig({}), cursorBefore: null, cursorAfter: null,
        retrievalContext: { enabled: false, query: null, domains: [], pinned: [], items: [] },
        result: { digest_markdown: `${title} digest`, item_summaries: [], item_decisions: [], proposal_markdown: null,
          evidence_candidates: [{ source_item_id: item, title, content_excerpt: `${title} excerpt`, confidence: 0.6, matched_context_refs: [] }] },
        evidenceCardPromptHash: null,
      });
      const [row] = (await db.pool.query<{ id: string; artifact_id: string | null; created_by_run_id: string }>(
        "SELECT id, artifact_id, created_by_run_id FROM extracted_evidence WHERE title=$1", [title])).rows;
      return { ...row!, artifacts: out.artifactIds };
    };
    const extracted = await materialize({ batch_digest: false, extract_evidence: true }, "Extracted alone");
    expect(extracted).toMatchObject({ artifact_id: null, created_by_run_id: writer, artifacts: [] });
    const proposal = randomUUID();
    await db.pool.query(
      `INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,rationale,created_by_user_id,owner_user_id,visibility,created_at,updated_at)
       VALUES ($1,$2,$3,'task_create','pending','low','normal','Copied: extracted',$4::jsonb,'Copied rationale',$5,$5,'space_shared',now(),now())`,
      [proposal, SPACE, PROJECT, JSON.stringify({ provenance_entries: [{ source_type: "extracted_evidence", source_id: extracted.id }] }), OWNER]);
    const channels = {
      get: async () => deliver(MEMBER, await read(MEMBER, { read: "sources.evidence.get", params: { evidenceId: extracted.id } })),
      list: async () => deliver(MEMBER, await read(MEMBER, { read: "sources.evidence.list", query: { source_item_id: item } })),
      proposal: async () => deliver(MEMBER, await read(MEMBER, { read: "proposals.get", params: { proposalId: proposal } })),
    };
    const words = { get: "Extracted alone excerpt", list: "Extracted alone excerpt", proposal: "Copied: extracted" };
    const withheld = async () => {
      for (const [name, get] of Object.entries(channels)) {
        const result = await get();
        expect(result.text, name).not.toContain(words[name as keyof typeof words]);
        // Neither the writing Run nor its id is given, nor attributed or audited beside the row.
        expect(result.text, name).not.toContain(writer);
        expect(result.collected.get(SPACE)?.roots ?? [], name).not.toContainEqual(expect.objectContaining({ resource_type: "run", id: writer }));
      }
      expect((await channels.get()).text).toContain('"text_withheld":true');
    };
    // The member reads the evidence and its Source item, not the Run that wrote it: the text stays on the card on every
    // channel (the evidence's own formal gate alone, its lineage alone, would have given it).
    await withheld();
    // The Run shared with the Space: given on every channel, the Run carried through its own gate beside the evidence.
    await db.pool.query("UPDATE runs SET visibility='space_shared' WHERE id=$1", [writer]);
    const given: Record<string, Awaited<ReturnType<typeof deliver>>> = {};
    for (const [name, get] of Object.entries(channels)) {
      const result = await get();
      expect(result.text, name).toContain(words[name as keyof typeof words]);
      expect(result.collected.get(SPACE)!.roots, name).toEqual(expect.arrayContaining([
        { resource_type: "extracted_evidence", id: extracted.id, gate: "content", level: "full", generation: expect.any(String) },
        expect.objectContaining({ resource_type: "run", id: writer, gate: "run", level: "full" }),
      ]));
      expect(await held(MEMBER, result.collected), name).not.toBeNull();
      given[name] = result;
    }
    // Kept private again: no earlier release continues, and every channel withholds the text again.
    await db.pool.query("UPDATE runs SET visibility='private' WHERE id=$1", [writer]);
    for (const [name, result] of Object.entries(given)) expect(await held(MEMBER, result.collected), name).toBeNull();
    await withheld();

    // Written beside the Run's digest Artifact (`artifactIds[0]`): withheld, the model's copy names no Artifact and no
    // Run — the pointers the ledger, notice and audits take are those of the copy — and keeps only the record's own
    // stable values; the browser keeps its whole row.
    const digested = await materialize({ batch_digest: true, extract_evidence: true }, "Beside a digest");
    expect(digested.artifact_id).toBe(digested.artifacts[0]);
    const browser = await read(MEMBER, { read: "sources.evidence.get", params: { evidenceId: digested.id } });
    expect((browser as { result?: unknown }).result).toMatchObject({ artifact_id: digested.artifact_id, created_by_run_id: writer });
    const reduced = await deliver(MEMBER, browser);
    expect(reduced.text).toContain('"text_withheld":true');
    for (const id of [digested.artifact_id!, writer]) expect(reduced.text).not.toContain(id);
    expect(reduced.delivery.delivered).toBe(true);
    const pointers = reduced.delivery.delivered ? [...reduced.delivery.sources.values()].flat() : [];
    expect(pointers).not.toContainEqual(expect.objectContaining({ id: digested.artifact_id }));
    expect(pointers).not.toContainEqual(expect.objectContaining({ id: writer }));
    expect(pointers).toContainEqual(expect.objectContaining({ resource_type: "extracted_evidence", id: digested.id, contentRead: false }));
    expect(pointers).toContainEqual(expect.objectContaining({ resource_type: "source_item", id: item, contentRead: false }));

    // Evidence the formal `source.evidence.create` wrote with a free-text `extraction_method`: withheld (summary level),
    // the model's copy keeps only values the server itself writes; the browser keeps it.
    const actor = {
      principal: { kind: "user", id: OWNER }, on_behalf_of_user_id: OWNER, agent_id: null, run_id: null, origin: "manual",
      effective_origin: "manual", root_run_id: null, continuation_hops: 0, surface: "web", space_id: SPACE,
    } as unknown as OperationActor;
    const created = await (await operationRuntime(config())).execute("source.evidence.create", {
      title: "Formal evidence", source_item_id: item, content_excerpt: "Formal excerpt",
      extraction_method: "Private method note",
    }, actor, randomUUID(), randomUUID());
    expect(created.http_status, JSON.stringify(created)).toBe(201);
    const formal = (created.body as { data: { id: string } }).data.id;
    await db.pool.query("UPDATE extracted_evidence SET access_level='summary' WHERE id=$1", [formal]);
    const card = await read(MEMBER, { read: "sources.evidence.get", params: { evidenceId: formal } });
    expect((card as { result?: unknown }).result).toMatchObject({ extraction_method: "Private method note", title: "Formal evidence" });
    const model = await deliver(MEMBER, card);
    expect(model.text).toContain('"text_withheld":true');
    expect(model.text).toContain('"extraction_method":null');
    for (const words of ["Private method note", "Formal evidence"]) expect(model.text).not.toContain(words);
    expect(model.text).toContain('"evidence_type":"excerpt"');
  });

  it("freezes what the formal post-processing writer rendered into its Run — the batch's items and evidence, the extracted text read — and gives its text and the evidence it wrote only with each read in full; a Run without that record, a mixed batch, a rewritten extracted text or an unattributable retrieval object keeps it on the card", async () => {
    const repo = new PgSourcePostProcessingRepository(db.pool);
    // The rule's Source consents to the member as a reader, as the owner's.
    await db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allowed_reader_user_ids}',$2::jsonb) WHERE id=$1`,
      [CONNECTION, JSON.stringify([OWNER, MEMBER])]);
    // Two items of the rule's channel the member reads, one only its owner reads.
    const clean = await w.material("Clean paper"), second = await w.material("Second paper"), hidden = await w.material("Owner-only paper");
    await db.pool.query("UPDATE source_items SET visibility='private' WHERE id=$1", [hidden]);
    // The clean item's extracted text, readable by the member, that the rule reads beside its excerpt.
    const extracted = await retainReaderBody(db.pool, { space: SPACE, owner: OWNER, item: clean, text: "Clean extracted wording" });
    await db.pool.query("UPDATE artifacts SET visibility='space_shared' WHERE id=$1", [extracted]);
    const rule = await repo.createRule({
      spaceId: SPACE, sourceChannelId: CHANNEL, agentId: AGENT, projectId: null, name: "Extract evidence", triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig({ content_source: "prefer_extracted_text_for_candidates", include_evidence: true }),
      actions: normalizeActions({ batch_digest: false, extract_evidence: true }), createdByUserId: OWNER,
    });
    // The model: one evidence candidate per item its instruction carries, the same excerpt each time.
    const model = vi.spyOn(RunOrchestrationService.prototype, "executeRun").mockImplementation(async input => {
      const { rows: [row] } = await db.pool.query<{ instruction: string }>("SELECT instruction FROM runs WHERE id=$1", [input.run_id]);
      const items = [clean, second, hidden].filter(id => row!.instruction.includes(id));
      const output = {
        digest_markdown: "", item_summaries: [], proposal_markdown: "",
        item_decisions: items.map(id => ({ source_item_id: id, relevance: "relevant", confidence: 0.9, reason: "Match.", matched_context_refs: [] })),
        evidence_candidates: items.map(id => ({ source_item_id: id, title: `Evidence ${id}`, content_excerpt: `Excerpt ${id}`, confidence: 0.8, matched_context_refs: [] })),
      };
      await db.pool.query(`UPDATE runs r SET status='succeeded', started_at=now(), output_json=$2::jsonb, runtime_profile_id=p.id,
          runtime_profile_selection_source='default', runtime_key=p.runtime_key, runtime_profile_snapshot_json=to_jsonb(p)
          FROM agent_runtime_profiles p WHERE r.id=$1 AND p.agent_id=r.agent_id AND p.is_default=true AND p.enabled=true`,
        [input.run_id, JSON.stringify({ schema_version: "run_output.v1", result: { output_text: JSON.stringify(output) } })]);
      return { run_id: input.run_id, status: "succeeded" } as never;
    });
    /** One formal post-processing pass over `items`; its Run shared with the Space (the member reads the Run itself). */
    const pass = async (items: string[]) => {
      const out = await new SourcePostProcessingService(db.pool, config()).runRuleForItems({ spaceId: SPACE, ruleId: rule.id, itemIds: items });
      expect(out?.status, JSON.stringify(out)).toBe("succeeded");
      const { rows: [post] } = await db.pool.query<{ agent_run_id: string }>("SELECT agent_run_id FROM source_post_processing_runs WHERE id=$1", [out!.id]);
      await db.pool.query("UPDATE runs SET visibility='space_shared' WHERE id=$1", [post!.agent_run_id]);
      return post!.agent_run_id;
    };
    const evidenceOf = async (item: string) => (await db.pool.query<{ id: string; created_by_run_id: string }>(
      "SELECT id, created_by_run_id FROM extracted_evidence WHERE source_item_id=$1", [item])).rows[0]!;
    const runText = (runId: string) => detail(MEMBER, runId);
    const evidenceText = async (item: string) =>
      deliver(MEMBER, await read(MEMBER, { read: "sources.evidence.get", params: { evidenceId: (await evidenceOf(item)).id } }));
    try {
      // A clean batch: the writer froze exactly what it rendered — the item, its extracted text at the version read,
      // the connection — and the member, reading each in full, is given the Run's text and the evidence it wrote.
      const writer = await pass([clean]);
      const { rows: [contract] } = await db.pool.query<{ frozen: Record<string, unknown> }>(
        "SELECT contract_snapshot_json->'source_post_processing_inputs_json' AS frozen FROM runs WHERE id=$1", [writer]);
      expect(contract!.frozen).toMatchObject({
        version: 1, connection_id: CONNECTION, items: [clean], evidence: [], retrieval: [],
        extracted_text: [{ item: clean, artifact: extracted, sha256: expect.any(String) }],
      });
      const given = await runText(writer);
      expect(given.text).toContain(`Excerpt ${clean}`);
      expect(given.collected.get(SPACE)!.roots).toEqual(expect.arrayContaining([
        { resource_type: "source_item", id: clean, gate: "item", level: "full", generation: expect.any(String) },
        expect.objectContaining({ resource_type: "artifact", id: extracted, gate: "artifact", level: "full" }),
      ]));
      expect(await held(MEMBER, given.collected)).not.toBeNull();
      const evidence = await evidenceText(clean);
      expect(evidence.text).toContain(`Excerpt ${clean}`);
      expect(evidence.collected.get(SPACE)!.roots).toContainEqual(expect.objectContaining({ resource_type: "run", id: writer, gate: "run" }));

      // The extracted text rewritten in place after the Run read it: the version it was given is gone, so neither the
      // earlier release continues nor is the text given again, on the Run or the evidence it wrote.
      await db.pool.query("UPDATE artifacts SET content=replace(content, 'Clean extracted wording', 'Changed wording') WHERE id=$1", [extracted]);
      expect(await held(MEMBER, given.collected)).toBeNull();
      expect((await runText(writer)).text).toContain('"body_withheld":true');
      expect((await evidenceText(clean)).text).toContain('"text_withheld":true');

      // A mixed batch with an item only its owner reads: the member reads the Run and one of its items, but the text
      // was rendered from both, so it stays on the card — the Run's and the readable item's evidence alike.
      const mixed = await pass([second, hidden]);
      expect((await db.pool.query("SELECT contract_snapshot_json->'source_post_processing_inputs_json'->'items' AS items FROM runs WHERE id=$1", [mixed])).rows[0].items)
        .toEqual(expect.arrayContaining([second, hidden]));
      const mixedRun = await runText(mixed);
      expect(mixedRun.text).toContain('"body_withheld":true');
      expect(mixedRun.text).not.toContain(`Excerpt ${second}`);
      expect((await evidenceOf(second)).created_by_run_id).toBe(mixed);
      expect((await evidenceText(second)).text).toContain('"text_withheld":true');
      expect((await evidenceText(second)).text).not.toContain(`Excerpt ${second}`);

      // The batch's existing evidence is an input too (`include_evidence`): a later pass over the second item alone
      // carries the mixed Run's evidence, so its text is not given either.
      const following = await pass([second]);
      expect((await db.pool.query("SELECT contract_snapshot_json->'source_post_processing_inputs_json'->'evidence' AS evidence FROM runs WHERE id=$1", [following])).rows[0].evidence)
        .toEqual([(await evidenceOf(second)).id]);
      expect((await runText(following)).text).toContain('"body_withheld":true');

      // The extracted text back at the version the first Run read: that Run's text is given again (a fresh release).
      await db.pool.query("UPDATE artifacts SET content=replace(content, 'Changed wording', 'Clean extracted wording') WHERE id=$1", [extracted]);
      expect((await runText(writer)).text).toContain(`Excerpt ${clean}`);
      // A later clean pass carries the first Run's evidence of the item as an input and the first Run with it: given.
      const freezeless = await pass([clean]);
      expect((await db.pool.query("SELECT contract_snapshot_json->'source_post_processing_inputs_json'->'evidence' AS evidence FROM runs WHERE id=$1", [freezeless])).rows[0].evidence)
        .toEqual([(await evidenceOf(clean)).id]);
      expect((await runText(freezeless)).text).toContain(`Excerpt ${clean}`);
      // Evidence in its retrieval context carries the Run that wrote it: walked in the same closure, under the same
      // bound (eight upstream hops from the Run read) — a writer at the end of an eight-Run chain is given, one Run
      // deeper is not.
      const retrieval = await db.pool.query<{ r: unknown }>(
        "SELECT contract_snapshot_json->'source_post_processing_inputs_json'->'retrieval' AS r FROM runs WHERE id=$1", [freezeless]);
      const retrievedFrom = async (producer: string) => {
        const id = randomUUID();
        await db.pool.query(`INSERT INTO extracted_evidence (id,space_id,owner_user_id,visibility,source_item_id,evidence_type,title,content_excerpt,
            trust_level,extraction_method,status,created_by_run_id,created_at,updated_at)
          VALUES ($1,$2,$3,'space_shared',$4,'excerpt','Retrieved','Retrieved excerpt','normal','manual','active',$5,now(),now())`, [id, SPACE, OWNER, clean, producer]);
        await db.pool.query(`UPDATE runs SET contract_snapshot_json=jsonb_set(contract_snapshot_json, '{source_post_processing_inputs_json,retrieval}',
            $2::jsonb) WHERE id=$1`, [freezeless, JSON.stringify([{ resource_type: "extracted_evidence", id }])]);
        return (await runText(freezeless)).text;
      };
      const shared = { visibility: "space_shared" };
      let chain = await node([], "Retrieval base", shared);
      for (let hop = 0; hop < 7; hop++) chain = await node([chain], `Retrieval hop ${hop}`, shared);
      expect(await retrievedFrom(chain)).toContain(`Excerpt ${clean}`);
      expect(await retrievedFrom(await node([chain], "Retrieval too deep", shared))).toContain('"body_withheld":true');
      await db.pool.query(`UPDATE runs SET contract_snapshot_json=jsonb_set(contract_snapshot_json, '{source_post_processing_inputs_json,retrieval}',
          $2::jsonb) WHERE id=$1`, [freezeless, JSON.stringify(retrieval.rows[0]!.r)]);
      await db.pool.query("DELETE FROM extracted_evidence WHERE source_item_id=$1 AND title='Retrieved'", [clean]);
      // The same Run naming a retrieval object with no formal gate (a Project's public summary), or with its frozen
      // record removed (a Run written before its writer froze it): neither can be shown.
      await db.pool.query(`UPDATE runs SET contract_snapshot_json=jsonb_set(contract_snapshot_json, '{source_post_processing_inputs_json,retrieval}',
          $2::jsonb) WHERE id=$1`, [freezeless, JSON.stringify([{ resource_type: "project_public_summary", id: PROJECT }])]);
      expect((await runText(freezeless)).text).toContain('"body_withheld":true');
      await db.pool.query("UPDATE runs SET contract_snapshot_json=contract_snapshot_json - 'source_post_processing_inputs_json' WHERE id=$1", [freezeless]);
      expect((await runText(freezeless)).text).toContain('"body_withheld":true');

      // Deduplicated: the same item and excerpt written again by a private Run appends that Run's observation to the
      // evidence the first Run wrote. The browser keeps it; the model's copy, given under the first writer, does not
      // carry it — neither the private Run nor its metadata.
      const first = await evidenceOf(clean);
      expect(first.created_by_run_id).toBe(writer);
      const again = await pass([clean]);
      await db.pool.query("UPDATE runs SET visibility='private' WHERE id=$1", [again]);
      expect((await evidenceOf(clean)).id).toBe(first.id);
      const browser = await read(MEMBER, { read: "sources.evidence.get", params: { evidenceId: first.id } });
      expect(JSON.stringify(browser)).toContain(again);
      const deduped = await deliver(MEMBER, browser);
      expect(deduped.text).toContain(`Excerpt ${clean}`);
      expect(deduped.text).not.toContain(again);
      expect(deduped.text).not.toContain("evidence_observations");
    } finally {
      model.mockRestore();
    }
  });

  it("gives an Artifact a post-processing Run wrote only with that Run read in full with its whole closure — the extracted text read, at the version read — on its detail, list and Run pages; a stored context holding the Artifact with its writer only among model outputs is withdrawn; the batch record names only what the prefiltered prompt was given", async () => {
    const repo = new PgSourcePostProcessingRepository(db.pool);
    await db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allowed_reader_user_ids}',$2::jsonb) WHERE id=$1`,
      [CONNECTION, JSON.stringify([OWNER, MEMBER])]);
    // One item the member reads with its extracted text, one only its owner reads, both in the rule's batch.
    const clean = await w.material("Quillfern digest paper"), hidden = await w.material("Owner-only appendix");
    await db.pool.query("UPDATE source_items SET visibility='private' WHERE id=$1", [hidden]);
    const extracted = await retainReaderBody(db.pool, { space: SPACE, owner: OWNER, item: clean, text: "Quillfern extracted wording" });
    await db.pool.query("UPDATE artifacts SET visibility='space_shared' WHERE id=$1", [extracted]);
    // The candidate prefilter sends the model only the item matching the goal; the other gets a synthetic decision.
    const rule = await repo.createRule({
      spaceId: SPACE, sourceChannelId: CHANNEL, agentId: AGENT, projectId: null, name: "Digest", triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig({
        content_source: "prefer_extracted_text_for_candidates", summary_goal: "Quillfern",
        relevance_profile: { enabled: true, objective: "Quillfern" }, candidate_prefilter: { enabled: true, max_candidates: 1 },
      }),
      actions: normalizeActions({ batch_digest: true, extract_evidence: true }), createdByUserId: OWNER,
    });
    const model = vi.spyOn(RunOrchestrationService.prototype, "executeRun").mockImplementation(async input => {
      const { rows: [row] } = await db.pool.query<{ instruction: string }>("SELECT instruction FROM runs WHERE id=$1", [input.run_id]);
      const items = [clean, hidden].filter(id => row!.instruction.includes(id));
      const output = {
        digest_markdown: `Quillfern digest of ${items.length} item(s)`, item_summaries: [], proposal_markdown: "",
        item_decisions: items.map(id => ({ source_item_id: id, relevance: "relevant", confidence: 0.9, reason: "Match.", matched_context_refs: [] })),
        evidence_candidates: items.map(id => ({ source_item_id: id, title: `Digest evidence ${id}`, content_excerpt: `Digest excerpt ${id}`, confidence: 0.8, matched_context_refs: [] })),
      };
      await db.pool.query(`UPDATE runs r SET status='succeeded', started_at=now(), output_json=$2::jsonb, runtime_profile_id=p.id,
          runtime_profile_selection_source='default', runtime_key=p.runtime_key, runtime_profile_snapshot_json=to_jsonb(p)
          FROM agent_runtime_profiles p WHERE r.id=$1 AND p.agent_id=r.agent_id AND p.is_default=true AND p.enabled=true`,
        [input.run_id, JSON.stringify({ schema_version: "run_output.v1", result: { output_text: JSON.stringify(output) } })]);
      return { run_id: input.run_id, status: "succeeded" } as never;
    });
    try {
      const out = await new SourcePostProcessingService(db.pool, config()).runRuleForItems({ spaceId: SPACE, ruleId: rule.id, itemIds: [clean, hidden] });
      expect(out?.status, JSON.stringify(out)).toBe("succeeded");
      const { rows: [post] } = await db.pool.query<{ agent_run_id: string; items: string[] }>(
        "SELECT agent_run_id, input_item_ids_json AS items FROM source_post_processing_runs WHERE id=$1", [out!.id]);
      const writer = post!.agent_run_id;
      await db.pool.query("UPDATE runs SET visibility='space_shared' WHERE id=$1", [writer]);
      // The post-processing record keeps the whole batch; the Run froze, and its outputs record, the prompt alone.
      expect(post!.items).toEqual(expect.arrayContaining([clean, hidden]));
      expect((await db.pool.query("SELECT contract_snapshot_json->'source_post_processing_inputs_json'->'items' AS items FROM runs WHERE id=$1", [writer])).rows[0].items)
        .toEqual([clean]);
      const { rows: [digest] } = await db.pool.query<{ id: string; metadata_json: Record<string, unknown> }>(
        "SELECT id, metadata_json FROM artifacts WHERE run_id=$1 AND artifact_type='summary'", [writer]);
      expect(digest!.metadata_json.input_item_ids).toEqual([clean]);
      // The digest shared with the Space: the member reads it, its item and its Run in the browser.
      await db.pool.query("UPDATE artifacts SET visibility='space_shared' WHERE id=$1", [digest!.id]);
      const { rows: [evidence] } = await db.pool.query<{ id: string; metadata_json: Record<string, unknown> }>(
        "SELECT id, metadata_json FROM extracted_evidence WHERE created_by_run_id=$1", [writer]);
      expect(evidence!.metadata_json.input_item_ids).toEqual([clean]);

      const detailOf = async (userId = MEMBER) => deliver(userId, await read(userId, { read: "artifacts.get", params: { artifactId: digest!.id } }));
      const runPage = async () => deliver(MEMBER, await read(MEMBER, { read: "runs.artifacts", params: { runId: writer } }));
      const listed = async () => deliver(MEMBER, await read(MEMBER, { read: "artifacts.list", query: { run_id: writer } }));
      // The member reads the Run, its item and the extracted text it read: the digest is given on every page, carried
      // with the Run through its own gate and the extracted text at the version read.
      const given = await detailOf();
      expect(given.text).toContain("Quillfern digest of 1 item(s)");
      expect(given.collected.get(SPACE)!.roots).toEqual(expect.arrayContaining([
        expect.objectContaining({ resource_type: "run", id: writer, gate: "run", level: "full" }),
        expect.objectContaining({ resource_type: "artifact", id: extracted, gate: "artifact", level: "full" }),
        { resource_type: "source_item", id: clean, gate: "item", level: "full", generation: expect.any(String) },
      ]));
      expect(await held(MEMBER, given.collected)).not.toBeNull();
      for (const page of [await runPage(), await listed()]) {
        expect(page.delivery).toMatchObject({ delivered: true, count: 1, withheld: 0 });
        expect(page.collected.get(SPACE)!.roots).toContainEqual(expect.objectContaining({ resource_type: "run", id: writer, gate: "run" }));
      }

      // The extracted text the Run read made private to its owner: the member still reads the digest, its item and
      // the Run in the browser, but the digest was rendered from that text, so it stays on the card on every page,
      // and the earlier release is not continued.
      await db.pool.query("UPDATE artifacts SET visibility='private' WHERE id=$1", [extracted]);
      const browser = await read(MEMBER, { read: "artifacts.get", params: { artifactId: digest!.id } });
      expect((browser as { result?: { content?: string } }).result?.content).toBe("Quillfern digest of 1 item(s)");
      expect(await held(MEMBER, given.collected)).toBeNull();
      const withheld = await detailOf();
      expect(withheld.delivery).toMatchObject({ delivered: false, reason: "source_not_released" });
      for (const page of [await runPage(), await listed()]) {
        expect(page.delivery).toMatchObject({ delivered: true, count: 0, withheld: 1 });
        expect(page.text).not.toContain(digest!.id);
      }
      // The release refuses the digest's own pointer whenever its writer is not carried through its own gate.
      const release = personalSourceRelease(db.pool, { agent_id: AGENT, space_id: SPACE } as AgentRunRecord, OWNER, undefined, async () => "external_provider");
      expect(await release([
        { space: SPACE, pointers: [{ resource_type: "artifact", id: digest!.id }] },
        { space: SPACE, pointers: [{ resource_type: "artifact", id: digest!.id }, { resource_type: "run", id: writer, ownGate: true, input: true }] },
        { space: SPACE, pointers: [{ resource_type: "artifact", id: digest!.id, contentRead: false }] },
      ])).toEqual(["source_not_released", null, null]);

      // Back to the version read, then rewritten in place: given again, then withheld again.
      await db.pool.query("UPDATE artifacts SET visibility='space_shared' WHERE id=$1", [extracted]);
      expect((await detailOf()).text).toContain("Quillfern digest of 1 item(s)");
      await db.pool.query("UPDATE artifacts SET content=content || ' revised' WHERE id=$1", [extracted]);
      expect((await detailOf()).delivery).toMatchObject({ delivered: false, reason: "source_not_released" });
      await db.pool.query("UPDATE artifacts SET content=replace(content, ' revised', '') WHERE id=$1", [extracted]);

      // A batch record written before the prompt batch was recorded (the whole batch, the owner-only item included):
      // the owner's browser keeps it; the model's copy of the digest and of the evidence names only what the Run was given.
      const wholeBatch = JSON.stringify([clean, hidden]);
      await db.pool.query("UPDATE artifacts SET metadata_json=jsonb_set(metadata_json,'{input_item_ids}',$2::jsonb) WHERE id=$1", [digest!.id, wholeBatch]);
      await db.pool.query("UPDATE extracted_evidence SET metadata_json=jsonb_set(metadata_json,'{input_item_ids}',$2::jsonb) WHERE id=$1", [evidence!.id, wholeBatch]);
      const ownerArtifact = await read(OWNER, { read: "artifacts.get", params: { artifactId: digest!.id } });
      expect(JSON.stringify(ownerArtifact)).toContain(hidden);
      const ownerEvidence = await read(OWNER, { read: "sources.evidence.get", params: { evidenceId: evidence!.id } });
      expect(JSON.stringify(ownerEvidence)).toContain(hidden);
      for (const result of [await deliver(OWNER, ownerArtifact), await deliver(OWNER, ownerEvidence)]) {
        expect(result.delivery).toMatchObject({ delivered: true, count: 1 });
        expect(result.text).toContain(clean);
        expect(result.text).not.toContain(hidden);
        expect(result.text).toContain(`"input_item_ids":["${clean}"]`);
      }

      // A context stored before version 13 holding the digest with its writer only among model outputs is withdrawn
      // at queue, bind and history alike; held through the writer's own gate, or with no Artifact root, it is read.
      const stored = serializeSourceDependencies(given.collected.get(SPACE)!);
      expect(stored.version).toBe(26);
      const bare = { ...stored, version: 12, model_output_runs: [writer], roots: [{ resource_type: "artifact", id: digest!.id }] };
      expect(parseSourceDependencies(bare)).toBeNull();
      expect(parseSourceDependencies({ ...bare, version: 13 })).not.toBeNull();
      const writerRoot = (stored.roots as Array<{ resource_type: string; id: string }>).find(root => root.resource_type === "run" && root.id === writer)!;
      // Before version 13 the digest given in full beside its writer still carried that writer's whole batch record.
      expect(parseSourceDependencies({ ...bare, roots: [...bare.roots, writerRoot] })).toBeNull();
      expect(parseSourceDependencies({ ...bare, version: 13, roots: [...bare.roots, writerRoot] })).not.toBeNull();
      expect(parseSourceDependencies({ ...bare, roots: [writerRoot] })).not.toBeNull();
    } finally {
      model.mockRestore();
    }
  });

  it("gives a formal daily briefing Activity, as its writer records it, only as its channel's connection, the post-processing Runs whose decisions it counts and the Artifacts it names are released — each Run walked through its own gate with its closure; each Artifact it names pinned through its own gate at summary level; a Run the briefing counts since, an Artifact withdrawn on its own or a rewrite naming another, a Source withdrawn or an older record holding the briefing without its Runs stops a continued context; one that cannot be attributed stays on the card", async () => {
    const repo = new PgSourcePostProcessingRepository(db.pool);
    const item = await w.material("Hollowmere bulletin");
    const rule = await repo.createRule({
      spaceId: SPACE, sourceChannelId: CHANNEL, agentId: AGENT, projectId: null, name: "Daily briefing", triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig({ timezone: "UTC", relevance_profile: { enabled: true, objective: "Hollowmere" } }),
      actions: normalizeActions({ batch_digest: true, mark_items: true }), createdByUserId: OWNER,
    });
    const model = vi.spyOn(RunOrchestrationService.prototype, "executeRun").mockImplementation(async input => {
      const output = {
        digest_markdown: "Hollowmere digest", item_summaries: [], proposal_markdown: "", evidence_candidates: [],
        item_decisions: [{ source_item_id: item, relevance: "relevant", confidence: 0.9, reason: "Match.", matched_context_refs: [] }],
      };
      await db.pool.query(`UPDATE runs r SET status='succeeded', started_at=now(), output_json=$2::jsonb, runtime_profile_id=p.id,
          runtime_profile_selection_source='default', runtime_key=p.runtime_key, runtime_profile_snapshot_json=to_jsonb(p)
          FROM agent_runtime_profiles p WHERE r.id=$1 AND p.agent_id=r.agent_id AND p.is_default=true AND p.enabled=true`,
        [input.run_id, JSON.stringify({ schema_version: "run_output.v1", result: { output_text: JSON.stringify(output) } })]);
      return { run_id: input.run_id, status: "succeeded" } as never;
    });
    try {
      /** One post-processing round of the rule, finished by its formal writer: the briefing Activity is written with it. */
      const round = async () => {
        const out = await new SourcePostProcessingService(db.pool, config()).runRuleForItems({ spaceId: SPACE, ruleId: rule.id, itemIds: [item] });
        expect(out?.status, JSON.stringify(out)).toBe("succeeded");
        return (await db.pool.query<{ agent_run_id: string }>("SELECT agent_run_id FROM source_post_processing_runs WHERE id=$1", [out!.id])).rows[0]!.agent_run_id;
      };
      const firstWriter = await round();
      const { rows: briefings } = await db.pool.query<{ id: string; source_run_id: string | null; title: string; payload_json: Record<string, unknown> }>(
        "SELECT id, source_run_id, title, payload_json FROM activity_records WHERE space_id=$1 AND aggregate_key LIKE 'source:briefing:%'", [SPACE]);
      expect(briefings).toHaveLength(1);
      const briefing = briefings[0]!;
      // The writer names the connection, counts and Runs in its title and payload, never in `source_run_id`.
      expect(briefing).toMatchObject({ source_run_id: null, payload_json: { source_channel_id: CHANNEL, run_count: 1 } });
      expect(briefing.title).toContain("1 relevant");
      const get = async () => deliver(OWNER, await read(OWNER, { read: "activity.get", params: { activityId: briefing.id } }));

      // Given with its writing Run through that Run's own gate and the Run's closure, the connection pinned.
      const given = await get();
      expect(given.delivery).toMatchObject({ delivered: true, count: 1 });
      expect(given.text).toContain(briefing.title);
      const record = given.collected.get(SPACE)!;
      expect(Object.keys(record.connections)).toEqual([CONNECTION]);
      expect(record.modelOutputRuns).toContain(firstWriter);
      expect(record.roots).toEqual(expect.arrayContaining([
        expect.objectContaining({ resource_type: "activity", id: briefing.id, gate: "content", level: "full" }),
        expect.objectContaining({ resource_type: "run", id: firstWriter, gate: "run", level: "full" }),
      ]));
      expect(given.text).not.toContain("model_briefing_inputs");
      expect(await held(OWNER, given.collected)).not.toBeNull();
      // Given in full, it names each Artifact its writer listed (the day's digest) through that Artifact's own gate at
      // summary level — its id and kind, none of its body — pinned to the reader's generation there.
      const named = briefing.payload_json.artifact_ids as string[];
      expect(named).toHaveLength(1);
      const artifactPin = (id: string) => expect.objectContaining({ resource_type: "artifact", id, gate: "artifact", level: "summary", generation: expect.any(String) });
      expect(record.roots).toEqual(expect.arrayContaining(named.map(artifactPin)));
      expect(given.text).toContain(named[0]);

      // The digest withdrawn from the reader on its own (now another member's private Artifact), while the briefing and
      // the Run that wrote both stay the reader's: the context stops and a new read keeps the briefing on the card.
      // Restored, the withdrawn delivery does not resume (a new generation); a new read is given again.
      const [digest] = named as [string];
      const { rows: [policy] } = await db.pool.query<{ owner_user_id: string; visibility: string }>("SELECT owner_user_id, visibility FROM artifacts WHERE id=$1", [digest]);
      await db.pool.query("UPDATE artifacts SET owner_user_id=$2, visibility='private' WHERE id=$1", [digest, MEMBER]);
      expect(await held(OWNER, given.collected)).toBeNull();
      expect((await detail(OWNER, firstWriter)).delivery).toMatchObject({ delivered: true, count: 1 });
      const withdrawn = await get();
      // Judged row by row before the delivery is collected: the briefing alone stays on the card.
      expect(withdrawn.delivery).toMatchObject({ delivered: false, reason: "source_not_released" });
      expect(withdrawn.text).not.toContain(digest);
      expect(JSON.stringify(await read(OWNER, { read: "activity.get", params: { activityId: briefing.id } }))).toContain(digest);
      // A page mixing an ordinary Activity the reader holds with that briefing: the ordinary one is still given, the
      // briefing withheld on its own rather than the whole page left on the card.
      const ordinary = randomUUID();
      await db.pool.query(
        `INSERT INTO activity_records (id,space_id,user_id,owner_user_id,activity_type,title,content,payload_json,status,visibility,occurred_at,created_at,updated_at)
         VALUES ($1,$2,$3,$3,'user_capture','Mixed page capture','Mixed page body','{}'::jsonb,'processed','space_shared',now(),now(),now())`, [ordinary, SPACE, OWNER]);
      const page = await read(OWNER, { read: "activity.list", query: { limit: "100" } });
      // The browser's page holds both.
      for (const id of [ordinary, briefing.id]) expect(JSON.stringify(page)).toContain(id);
      const mixed = await deliver(OWNER, page);
      expect(mixed.delivery).toMatchObject({ delivered: true, withheldReason: "source_not_released" });
      expect(mixed.text).toContain("Mixed page capture");
      expect(mixed.text).not.toContain(digest);
      expect(mixed.text).not.toContain(briefing.title);
      expect(mixed.collected.get(SPACE)!.roots).toEqual(expect.arrayContaining([
        expect.objectContaining({ resource_type: "activity", id: ordinary, gate: "content", level: "full" }),
      ]));
      expect(mixed.collected.get(SPACE)!.roots).not.toContainEqual(expect.objectContaining({ resource_type: "activity", id: briefing.id }));
      await db.pool.query("DELETE FROM activity_records WHERE id=$1", [ordinary]);
      await db.pool.query("UPDATE artifacts SET owner_user_id=$2, visibility=$3 WHERE id=$1", [digest, policy!.owner_user_id, policy!.visibility]);
      expect(await held(OWNER, given.collected)).toBeNull();
      const regiven = await get();
      expect(regiven.delivery).toMatchObject({ delivered: true, count: 1 });
      expect(await held(OWNER, regiven.collected)).not.toBeNull();
      // The release refuses the briefing's own pointer unless its Run is carried through its own gate.
      const release = personalSourceRelease(db.pool, { agent_id: AGENT, space_id: SPACE } as AgentRunRecord, OWNER, undefined, async () => "external_provider");
      expect(await release([
        { space: SPACE, pointers: [{ resource_type: "activity", id: briefing.id, ownGate: true }] },
        { space: SPACE, pointers: [{ resource_type: "activity", id: briefing.id, ownGate: true }, { resource_type: "run", id: firstWriter, ownGate: true, input: true }] },
      ])).toEqual(["source_not_released", null]);

      // A record that held the briefing without its Run (as a version 19 release did): not continued.
      const stored = serializeSourceDependencies(record);
      const withoutRun = parseSourceDependencies({
        ...stored, version: 19, connections: {}, model_output_runs: [],
        roots: (stored.roots as Array<{ resource_type: string }>).filter(root => root.resource_type === "activity"),
      })!;
      expect(withoutRun).not.toBeNull();
      expect(await sourceDependenciesHeld(db.pool, SPACE, withoutRun, { viewerUserId: OWNER, agentId: AGENT, destination: async () => "external_provider" })).toBeNull();

      // The connection kept to local processing: the briefing's counts stay on the card for an external model, and the
      // context holding it stops. The browser keeps its record.
      await localOnly(true);
      expect(await held(OWNER, given.collected)).toBeNull();
      expect((await get()).delivery).toMatchObject({ delivered: false, reason: "source_not_released" });
      expect(JSON.stringify(await read(OWNER, { read: "activity.get", params: { activityId: briefing.id } }))).toContain(briefing.title);
      // Consented again, the withdrawn release does not resume (a new revision); a new read is given.
      await localOnly(false);
      expect(await held(OWNER, given.collected)).toBeNull();
      const restored = await get();
      expect(restored.delivery).toMatchObject({ delivered: true, count: 1 });
      expect(await held(OWNER, restored.collected)).not.toBeNull();

      // A second round the same day: the same briefing now counts a Run the delivery never walked, so the context stops;
      // read again, it is given with both Runs.
      const secondWriter = await round();
      expect((await db.pool.query("SELECT payload_json->'run_count' AS n FROM activity_records WHERE id=$1", [briefing.id])).rows[0].n).toBe(2);
      expect(await held(OWNER, restored.collected)).toBeNull();
      const again = await get();
      expect(again.delivery).toMatchObject({ delivered: true, count: 1 });
      const rewritten = (await db.pool.query<{ ids: string[] }>("SELECT payload_json->'artifact_ids' AS ids FROM activity_records WHERE id=$1", [briefing.id])).rows[0]!.ids;
      expect(rewritten).toHaveLength(2);
      expect(again.collected.get(SPACE)!.roots).toEqual(expect.arrayContaining([
        expect.objectContaining({ resource_type: "run", id: firstWriter, gate: "run" }),
        expect.objectContaining({ resource_type: "run", id: secondWriter, gate: "run" }),
        ...rewritten.map(artifactPin),
      ]));
      expect(await held(OWNER, again.collected)).not.toBeNull();
      // The briefing rewritten to name an Artifact the delivery never pinned — readable, no new Run — stops the context too.
      const unnamed = await artifact("Unnamed digest");
      await db.pool.query("UPDATE activity_records SET payload_json=jsonb_set(payload_json,'{artifact_ids}',$2::jsonb) WHERE id=$1",
        [briefing.id, JSON.stringify([...rewritten, unnamed])]);
      expect(await held(OWNER, again.collected)).toBeNull();
      await db.pool.query("UPDATE activity_records SET payload_json=jsonb_set(payload_json,'{artifact_ids}',$2::jsonb) WHERE id=$1",
        [briefing.id, JSON.stringify(rewritten)]);
      expect(await held(OWNER, again.collected)).not.toBeNull();
      // A Run it counts tainted: its output is not releasable, so the briefing stays on the card and the context stops.
      await db.pool.query("UPDATE runs SET has_context_taint=true WHERE id=$1", [secondWriter]);
      expect(await held(OWNER, again.collected)).toBeNull();
      expect((await get()).delivery).toMatchObject({ delivered: false, reason: "source_not_released" });
      await db.pool.query("UPDATE runs SET has_context_taint=false WHERE id=$1", [secondWriter]);

      // A briefing whose payload no longer names its channel cannot be attributed: never given, though the browser keeps it.
      await db.pool.query("UPDATE activity_records SET payload_json=payload_json - 'source_channel_id' WHERE id=$1", [briefing.id]);
      expect((await get()).delivery).toMatchObject({ delivered: false, reason: "unverifiable_source" });
      expect(JSON.stringify(await read(OWNER, { read: "activity.get", params: { activityId: briefing.id } }))).toContain("2 relevant");
    } finally {
      model.mockRestore();
    }
  });

  it("walks a Proposal's direct provenance's producing Runs, its signing Run and their upstream Runs as one closure under one budget: sixteen Runs together are given, seventeen are not, though either branch alone is within it", async () => {
    const shared = { visibility: "space_shared" };
    /** A chain of `length` Runs, each handed the previous one's output; the last one returned. */
    const chain = async (length: number, label: string) => {
      let last = await node([], `${label} 0`, shared);
      for (let hop = 1; hop < length; hop++) last = await node([last], `${label} ${hop}`, shared);
      return last;
    };
    /** Evidence of the item written by `producer`, read by the owner in full. */
    const evidenceBy = async (producer: string) => {
      const id = randomUUID();
      await db.pool.query(`INSERT INTO extracted_evidence (id,space_id,owner_user_id,visibility,source_item_id,evidence_type,title,content_excerpt,
          trust_level,extraction_method,status,created_by_run_id,created_at,updated_at)
        VALUES ($1,$2,$3,'space_shared',$4,'excerpt','Budgeted','Budgeted excerpt','normal','manual','active',$5,now(),now())`, [id, SPACE, OWNER, itemId, producer]);
      return id;
    };
    /** A Proposal signed by `signer`, its provenance the given evidence; read through `proposals.get` and delivered. */
    const proposal = async (signer: string, evidence: string | null, title: string) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,rationale,created_by_user_id,created_by_run_id,owner_user_id,visibility,created_at,updated_at)
         VALUES ($1,$2,$3,'task_create','pending','low','normal',$4,$5::jsonb,'Budget rationale',$6,$7,$6,'space_shared',now(),now())`,
        [id, SPACE, PROJECT, title, JSON.stringify(evidence ? { provenance_entries: [{ source_type: "extracted_evidence", source_id: evidence }] } : {}), OWNER, signer]);
      return (await deliver(OWNER, await read(OWNER, { read: "proposals.get", params: { proposalId: id } }))).text;
    };
    const provenance = await evidenceBy(await chain(8, "Provenance"));
    // Each branch alone: eight provenance Runs, nine signing Runs (eight hops deep) — both within the bounds.
    expect(await proposal(await chain(9, "Signed alone"), null, "Signing branch alone")).toContain("Signing branch alone");
    expect(await proposal(await chain(1, "Signed short"), provenance, "Provenance branch alone")).toContain("Provenance branch alone");
    // Together: eight and eight are sixteen Runs, given; eight and nine are seventeen, past the bound.
    expect(await proposal(await chain(8, "Signed eight"), provenance, "Sixteen together")).toContain("Sixteen together");
    const past = await proposal(await chain(9, "Signed nine"), provenance, "Seventeen together");
    expect(past).not.toContain("Seventeen together");
    expect(past).toContain('"body_withheld":true');
  });

  it("names in a post-processing output's batch record only the prompt its writing Run froze — never an upstream Run's input its closure carries — through the real candidate prefilter over items and evidence, while the audit carries that dependency and the browser keeps the whole batch", async () => {
    const repo = new PgSourcePostProcessingRepository(db.pool);
    await db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allowed_reader_user_ids}',$2::jsonb) WHERE id=$1`,
      [CONNECTION, JSON.stringify([OWNER, MEMBER])]);
    // Two items the member reads: one matching the goal, one the prefilter leaves out of the later prompt.
    const clean = await w.material("Quillfern batch paper"), other = await w.material("Unrelated appendix");
    const rule = (name: string, inputConfig: Record<string, unknown>) => repo.createRule({
      spaceId: SPACE, sourceChannelId: CHANNEL, agentId: AGENT, projectId: null, name, triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"), inputConfig: normalizeInputConfig(inputConfig),
      actions: normalizeActions({ batch_digest: false, extract_evidence: true }), createdByUserId: OWNER,
    });
    const model = vi.spyOn(RunOrchestrationService.prototype, "executeRun").mockImplementation(async input => {
      const { rows: [row] } = await db.pool.query<{ instruction: string }>("SELECT instruction FROM runs WHERE id=$1", [input.run_id]);
      const items = [clean, other].filter(id => row!.instruction.includes(id));
      const output = {
        digest_markdown: "", item_summaries: [], proposal_markdown: "",
        item_decisions: items.map(id => ({ source_item_id: id, relevance: "relevant", confidence: 0.9, reason: "Match.", matched_context_refs: [] })),
        // Each pass writes its own excerpt, so a later pass's evidence is its own row (not an observation of the first).
        evidence_candidates: items.map(id => ({ source_item_id: id, title: `Batch evidence ${input.run_id}`, content_excerpt: `Batch excerpt ${id} by ${input.run_id}`, confidence: 0.8, matched_context_refs: [] })),
      };
      await db.pool.query(`UPDATE runs r SET status='succeeded', started_at=now(), output_json=$2::jsonb, runtime_profile_id=p.id,
          runtime_profile_selection_source='default', runtime_key=p.runtime_key, runtime_profile_snapshot_json=to_jsonb(p)
          FROM agent_runtime_profiles p WHERE r.id=$1 AND p.agent_id=r.agent_id AND p.is_default=true AND p.enabled=true`,
        [input.run_id, JSON.stringify({ schema_version: "run_output.v1", result: { output_text: JSON.stringify(output) } })]);
      return { run_id: input.run_id, status: "succeeded" } as never;
    });
    const pass = async (ruleId: string, items: string[]) => {
      const out = await new SourcePostProcessingService(db.pool, config()).runRuleForItems({ spaceId: SPACE, ruleId, itemIds: items });
      expect(out?.status, JSON.stringify(out)).toBe("succeeded");
      const { rows: [post] } = await db.pool.query<{ agent_run_id: string }>("SELECT agent_run_id FROM source_post_processing_runs WHERE id=$1", [out!.id]);
      await db.pool.query("UPDATE runs SET visibility='space_shared' WHERE id=$1", [post!.agent_run_id]);
      return post!.agent_run_id;
    };
    const frozen = async (run: string) => (await db.pool.query<{ f: { items: string[]; evidence: string[] } }>(
      "SELECT contract_snapshot_json->'source_post_processing_inputs_json' AS f FROM runs WHERE id=$1", [run])).rows[0]!.f;
    try {
      // The first pass reads both items, unfiltered: its evidence of the matching item carries both as that Run's input.
      const upstream = await pass((await rule("Read all", {})).id, [clean, other]);
      expect((await frozen(upstream)).items).toEqual(expect.arrayContaining([clean, other]));
      const { rows: [upstreamEvidence] } = await db.pool.query<{ id: string }>(
        "SELECT id FROM extracted_evidence WHERE created_by_run_id=$1 AND source_item_id=$2", [upstream, clean]);
      // The second pass, through the real candidate prefilter, sends the model only the matching item and its evidence.
      const prefiltered = await rule("Prefiltered", {
        summary_goal: "Quillfern", include_evidence: true,
        relevance_profile: { enabled: true, objective: "Quillfern" }, candidate_prefilter: { enabled: true, max_candidates: 1 },
      });
      const writer = await pass(prefiltered.id, [clean, other]);
      expect(await frozen(writer)).toMatchObject({ items: [clean], evidence: [upstreamEvidence!.id] });
      const { rows: [written] } = await db.pool.query<{ id: string; metadata_json: Record<string, unknown> }>(
        "SELECT id, metadata_json FROM extracted_evidence WHERE created_by_run_id=$1", [writer]);
      expect(written!.metadata_json).toMatchObject({ input_item_ids: [clean], input_evidence_ids: [upstreamEvidence!.id] });
      // A batch record written before the prompt was recorded: the whole batch, the prefiltered item and the other
      // item's evidence included. The other item is the upstream Run's input — in the closure, read in full — yet never
      // in this Run's prompt.
      const { rows: [otherEvidence] } = await db.pool.query<{ id: string }>(
        "SELECT id FROM extracted_evidence WHERE created_by_run_id=$1 AND source_item_id=$2", [upstream, other]);
      await db.pool.query(`UPDATE extracted_evidence SET metadata_json=metadata_json || $2::jsonb WHERE id=$1`, [written!.id,
        JSON.stringify({ input_item_ids: [clean, other], input_evidence_ids: [upstreamEvidence!.id, otherEvidence!.id] })]);
      const browser = await read(MEMBER, { read: "sources.evidence.get", params: { evidenceId: written!.id } });
      expect((browser as { result?: { metadata_json?: unknown } }).result?.metadata_json).toMatchObject({
        input_item_ids: [clean, other], input_evidence_ids: [upstreamEvidence!.id, otherEvidence!.id],
      });
      const model = await deliver(MEMBER, browser);
      expect(model.delivery).toMatchObject({ delivered: true, count: 1 });
      const copy = (model.delivery as { result: { result: { metadata_json: Record<string, unknown> } } }).result.result;
      expect(copy.metadata_json).toMatchObject({ input_item_ids: [clean], input_evidence_ids: [upstreamEvidence!.id] });
      // The audit carries what the text was derived from: the other item reached it through the upstream Run's closure.
      const pointers = model.delivery.delivered ? [...model.delivery.sources.values()].flat() : [];
      expect(pointers).toContainEqual(expect.objectContaining({ resource_type: "source_item", id: other }));
      expect(pointers).toContainEqual(expect.objectContaining({ resource_type: "run", id: upstream }));
      expect(pointers).not.toContainEqual(expect.objectContaining({ id: otherEvidence!.id }));
    } finally {
      model.mockRestore();
    }
  });

  it("gives a Plan's words only as the planning Runs that wrote them are given, through their whole read gates and the Sources they read; the browser keeps its Plan", async () => {
    const plans = new PgPlanRepository(db.pool, config());
    /** A source Task shared with the Space and the Plan its planning Run `planner` writes through the formal create. */
    const planned = async (planner: string, name: string) => {
      const task = await w.task(`${name} task`);
      await db.pool.query("INSERT INTO task_runs (id,space_id,task_id,run_id,role,created_at) VALUES ($1,$2,$3,$4,'planning',now())", [randomUUID(), SPACE, task, planner]);
      const plan = (await plans.createPlanFromAgent(identity, {
        sourceTaskId: task, planId: null, planningRunId: planner, planningToolCallId: `plan-${randomUUID()}`, agentId: AGENT, budgetCap: 100,
        definitionJson: {
          schema_version: "workflow_definition.v1", workflow_id: `plan-${randomUUID()}`, name, description: `${name} description`,
          input_schema_json: {}, output_artifact_types: [], metadata_json: { primary_objective: "Complete the source task." },
          nodes: [{ id: "work", title: `${name} node`, depends_on: [], capability_id: "task-work", verification_recipe_refs: ["output-check"],
            contract_json: { risk_level: "low", max_runs: 1, max_attempts: 1 }, metadata_json: { runtime_delegation_allowed: false } }],
        },
      }) as { id: string }).id;
      // A node's execution record: the text a node Run's verification left on it.
      await db.pool.query("UPDATE plan_nodes SET blocked_reason='Synthetic verification summary' WHERE plan_version_id=(SELECT current_plan_version_id FROM plans WHERE id=$1)", [plan]);
      const detail = async (userId: string) => deliver(userId, await read(userId, { read: "tasks.plan", params: { taskId: task } }));
      const byId = async (userId: string) => deliver(userId, await read(userId, { read: "plans.get", params: { planId: plan } }));
      const listed = async (userId: string) => {
        const result = await deliver(userId, await read(userId, { read: "plans.list" }));
        // The model's page of the list (`modelOffsetPage`): its rows are `items`, never the browser's bare array.
        const row = JSON.stringify((result.delivery as { result?: { result?: { items?: unknown[] } } }).result?.result?.items?.find(value => (value as { id?: string }).id === plan));
        return { ...result, text: row };
      };
      return {
        planner,
        shown: async (userId: string) => {
          const result = await detail(userId);
          expect(result.text, "the Plan's words").toContain(name);
          expect(result.text).toContain(`${name} node`);
          expect(result.text, "a node's execution record").not.toContain("Synthetic verification summary");
          expect(result.text).not.toContain("origin_planning_run_id");
          expect(result.collected.get(SPACE)!.roots).toContainEqual({ resource_type: "run", id: planner, gate: "run", level: "full", generation: expect.any(String) });
          expect(await held(userId, result.collected)).not.toBeNull();
          for (const other of [await byId(userId), await listed(userId)]) expect(other.text).toContain(name);
          return result;
        },
        withheld: async (userId: string) => {
          const results = [await detail(userId), await byId(userId), await listed(userId)];
          for (const result of results) {
            expect(result.delivery).toMatchObject({ delivered: true });
            expect(result.text).toContain(plan);
            expect(result.text).toContain('"text_withheld":true');
            for (const words of [name, `${name} node`, "Synthetic verification summary", planner]) expect(result.text).not.toContain(words);
          }
          return results;
        },
        // The browser's Plan is unchanged for each reader: its words, the node's record and no attribution field.
        browser: async (userId: string) => {
          const body = JSON.stringify(((await read(userId, { read: "tasks.plan", params: { taskId: task } })) as { result: unknown }).result);
          expect(body).toContain(name);
          expect(body).toContain("Synthetic verification summary");
        },
      };
    };

    // A member who reads the planning Run in full is given the Plan's words.
    const shared = await planned(await node([], "Planning output", { run_type: "planning", instructed_by_user_id: OWNER, visibility: "space_shared" }), "Shared plan");
    const first = await shared.shown(MEMBER);
    await shared.browser(MEMBER);
    // The planning Run kept private by its owner: the member is given the Plan's own record, its owner its words.
    await db.pool.query("UPDATE runs SET visibility='private' WHERE id=$1", [shared.planner]);
    expect(await held(MEMBER, first.collected)).toBeNull();
    const [reduced] = await shared.withheld(MEMBER);
    // A record of version 9 holding a Plan root may have given a reduced copy naming its private planning Run, and one
    // before version 24 did not record the source Task the Plan was served through: neither is continued. The reduced
    // copy recorded now names none, records its Task gate and is read as it is.
    const record = serializeSourceDependencies(reduced!.collected.get(SPACE)!);
    expect(record.roots).toContainEqual(expect.objectContaining({ resource_type: "plan" }));
    expect(parseSourceDependencies(record)).not.toBeNull();
    expect(parseSourceDependencies({ ...record, version: 24 })).not.toBeNull();
    for (const version of [23, 10, 9]) expect(parseSourceDependencies({ ...record, version })).toBeNull();
    await shared.browser(MEMBER);
    await shared.shown(OWNER);
    // Shared at summary level only: still its own record for the member.
    await db.pool.query("UPDATE runs SET visibility='space_shared', access_level='summary' WHERE id=$1", [shared.planner]);
    await shared.withheld(MEMBER);
    // Shared with the member alone by a grant: given; the grant revoked, its own record; given again, the earlier
    // release is not continued (its generation moved on) and a fresh one is.
    await db.pool.query("UPDATE runs SET visibility='selected_users', access_level='full' WHERE id=$1", [shared.planner]);
    await db.pool.query(`INSERT INTO content_access_grants (id,space_id,resource_type,resource_id,grantee_user_id,granted_by_user_id,access_level,created_at,updated_at)
      VALUES (gen_random_uuid(),$1,'run',$2,$3,$4,'full',now(),now())`, [SPACE, shared.planner, MEMBER, OWNER]);
    const granted = await shared.shown(MEMBER);
    await db.pool.query("UPDATE content_access_grants SET revoked_at=now(), revoked_by_user_id=$2 WHERE resource_type='run' AND resource_id=$1", [shared.planner, OWNER]);
    await shared.withheld(MEMBER);
    await db.pool.query("UPDATE content_access_grants SET revoked_at=NULL, revoked_by_user_id=NULL WHERE resource_type='run' AND resource_id=$1", [shared.planner]);
    expect(await held(MEMBER, granted.collected)).toBeNull();
    await shared.shown(MEMBER);

    // A planning Run that read a Source upstream (the deep read): given while that Source consents to this external
    // model, its own record once it consents to local processing only, given again when it consents again.
    const sourced = await planned(await node([deepRun], "Sourced planning output", { run_type: "planning", instructed_by_user_id: OWNER, visibility: "space_shared" }), "Sourced plan");
    const before = await sourced.shown(OWNER);
    await localOnly(true);
    expect(await held(OWNER, before.collected)).toBeNull();
    await sourced.withheld(OWNER);
    await localOnly(false);
    const restored = await sourced.shown(OWNER);
    // The member cannot read that upstream Source: the Plan's own record.
    await sourced.withheld(MEMBER);

    // A retained record written before Plans carried their planning Runs (version 8) that delivered a Plan is not
    // continued; the same record at the current version is.
    const stored = serializeSourceDependencies(restored.collected.get(SPACE)!);
    expect(parseSourceDependencies(stored)).not.toBeNull();
    expect(parseSourceDependencies({ ...stored, version: 8 })).toBeNull();
  });

  it("gives a revised Plan's current version only under that version's own planning Run, by an explicit version projection; a current version with no recorded planning Run is the Plan's own record", async () => {
    const plans = new PgPlanRepository(db.pool, config());
    const task = await w.task("Revised plan task");
    const version = (name: string, nodeTitle: string) => ({
      schema_version: "workflow_definition.v1", workflow_id: `plan-${randomUUID()}`, name, description: `${name} description`,
      input_schema_json: {}, output_artifact_types: [], metadata_json: { primary_objective: "Complete the source task." },
      nodes: [{ id: "work", title: nodeTitle, depends_on: [], capability_id: "task-work", verification_recipe_refs: ["output-check"],
        contract_json: { risk_level: "low", max_runs: 1, max_attempts: 1 }, metadata_json: { runtime_delegation_allowed: false } }],
    });
    const write = async (planner: string, planId: string | null, definitionJson: ReturnType<typeof version>) => {
      await db.pool.query("INSERT INTO task_runs (id,space_id,task_id,run_id,role,created_at) VALUES ($1,$2,$3,$4,'planning',now())", [randomUUID(), SPACE, task, planner]);
      return (await plans.createPlanFromAgent(identity, {
        sourceTaskId: task, planId, planningRunId: planner, planningToolCallId: `plan-${randomUUID()}`, agentId: AGENT, budgetCap: 100,
        plannerMetadata: { planner_note: "Synthetic planner metadata" }, definitionJson,
      }) as { id: string }).id;
    };
    // The first version by a Run the member reads; the revision by a Run its owner keeps private.
    const first = await node([], "First planning output", { run_type: "planning", instructed_by_user_id: OWNER, visibility: "space_shared" });
    const plan = await write(first, null, version("Revised plan", "First version node"));
    const second = await node([], "Second planning output", { run_type: "planning", instructed_by_user_id: OWNER, visibility: "private" });
    await write(second, plan, version("Revised plan", "Second version node"));
    expect((await db.pool.query("SELECT count(*)::int AS n FROM plan_versions WHERE plan_id=$1", [plan])).rows[0].n).toBe(2);
    const details = async (userId: string) => [
      await deliver(userId, await read(userId, { read: "tasks.plan", params: { taskId: task } })),
      await deliver(userId, await read(userId, { read: "plans.get", params: { planId: plan } })),
    ];
    const modelVersion = (result: { delivery: unknown }) => (result.delivery as { result: { result: { current_version: Record<string, unknown> } } }).result.result.current_version;

    // The owner reads both planning Runs: the current version as its planner wrote it, and nothing the server added.
    for (const result of await details(OWNER)) {
      expect(result.text).toContain("Second version node");
      expect(result.text).not.toContain("First version node");
      expect(result.collected.get(SPACE)!.roots).toEqual(expect.arrayContaining([
        expect.objectContaining({ resource_type: "run", id: first }), expect.objectContaining({ resource_type: "run", id: second })]));
      const current = modelVersion(result);
      expect(current).toMatchObject({ version: 2, planning_run_id: second, budget_json: { cap: 100 } });
      expect(Object.keys(current.budget_json as object)).toEqual(["cap"]);
      expect(Object.keys(current.definition_json as object).sort()).toEqual(["definition", "graphVersion"]);
      for (const hidden of ["Synthetic planner metadata", "planner_metadata", "ownership", "resolution", "planning_tool_call_id"]) expect(result.text).not.toContain(hidden);
    }
    // The member reads the first planning Run only: the current version is not theirs to be given, so the Plan's own record.
    for (const result of await details(MEMBER)) {
      expect(result.text).toContain('"text_withheld":true');
      for (const words of ["Revised plan", "Second version node", "First version node"]) expect(result.text).not.toContain(words);
    }
    // The revision's Run shared too: the member is given the current version.
    await db.pool.query("UPDATE runs SET visibility='space_shared' WHERE id=$1", [second]);
    for (const result of await details(MEMBER)) expect(result.text).toContain("Second version node");

    // A current version whose planning Run was not recorded: its nodes, budget and definition are never released under
    // the first version's Run, even to the owner who reads every Run — the Plan's own record. The browser keeps its Plan.
    await db.pool.query("UPDATE plan_versions SET planning_run_id=NULL WHERE id=(SELECT current_plan_version_id FROM plans WHERE id=$1)", [plan]);
    for (const userId of [OWNER, MEMBER]) {
      for (const result of await details(userId)) {
        expect(result.text).toContain('"text_withheld":true');
        for (const words of ["Revised plan", "Second version node", "Synthetic planner metadata"]) expect(result.text).not.toContain(words);
      }
    }
    const browser = (await read(OWNER, { read: "plans.get", params: { planId: plan } })) as { result: { current_version: Record<string, unknown>; name: string } };
    expect(browser.result.name).toBe("Revised plan");
    expect(JSON.stringify(browser.result.current_version)).toContain("Second version node");
    expect(browser.result.current_version.budget_json).toMatchObject({ cap: 100, sources: expect.any(Array), ownership: expect.any(Array) });
    expect(browser.result.current_version.definition_json).toMatchObject({ planner_metadata: { planner_note: "Synthetic planner metadata" } });
  });

  it("gives the model only the budget cap a Plan's planner declared, never the effective limit it inherited; the browser keeps the whole budget", async () => {
    const plans = new PgPlanRepository(db.pool, config());
    // A Space Run budget the planner did not write: every Plan here inherits its limit.
    const setting = randomUUID();
    await db.pool.query(`INSERT INTO settings (id,scope_type,scope_id,settings_key,settings_json,created_at,updated_at)
      VALUES ($1,'space',$2,'runs.budget.space',$3::jsonb,now(),now())`, [setting, SPACE, JSON.stringify({ max_cost: 40 })]);
    try {
      const write = async (name: string, budgetCap: number | undefined) => {
        const task = await w.task(`${name} task`);
        const planner = await node([], `${name} planning output`, { run_type: "planning", instructed_by_user_id: OWNER, visibility: "space_shared" });
        await db.pool.query("INSERT INTO task_runs (id,space_id,task_id,run_id,role,created_at) VALUES ($1,$2,$3,$4,'planning',now())", [randomUUID(), SPACE, task, planner]);
        const plan = (await plans.createPlanFromAgent(identity, {
          sourceTaskId: task, planId: null, planningRunId: planner, planningToolCallId: `plan-${randomUUID()}`, agentId: AGENT, budgetCap,
          definitionJson: {
            schema_version: "workflow_definition.v1", workflow_id: `plan-${randomUUID()}`, name, description: `${name} description`,
            input_schema_json: {}, output_artifact_types: [], metadata_json: { primary_objective: "Complete the source task." },
            nodes: [{ id: "work", title: `${name} node`, depends_on: [], capability_id: "task-work", verification_recipe_refs: ["output-check"],
              contract_json: { risk_level: "low", max_runs: 1, max_attempts: 1 }, metadata_json: { runtime_delegation_allowed: false } }],
          },
        }) as { id: string }).id;
        return { task, plan };
      };
      const caps = async ({ task, plan }: { task: string; plan: string }) => {
        const model: unknown[] = [];
        const requests: Array<{ read: "tasks.plan" | "plans.get"; params: Record<string, string> }> = [
          { read: "tasks.plan", params: { taskId: task } }, { read: "plans.get", params: { planId: plan } }];
        for (const request of requests) {
          const result = await deliver(OWNER, await read(OWNER, request));
          expect(result.text).not.toContain('"text_withheld":true');
          model.push((result.delivery as { result: { result: { current_version: { budget_json: unknown } } } }).result.result.current_version.budget_json);
        }
        const browser = (await read(OWNER, { read: "plans.get", params: { planId: plan } })) as { result: { current_version: { budget_json: Record<string, unknown> } } };
        return { model, browser: browser.result.current_version.budget_json };
      };
      // Declared above the inherited limit: the model is given the planner's own 100, never the effective 40.
      const above = await caps(await write("Generous plan", 100));
      expect(above.model).toEqual([{ cap: 100 }, { cap: 100 }]);
      expect(above.browser).toMatchObject({ cap: 40, sources: expect.any(Array), effective: expect.objectContaining({ max_cost: 40 }) });
      // Declared below it: the planner's own value.
      expect((await caps(await write("Frugal plan", 25))).model).toEqual([{ cap: 25 }, { cap: 25 }]);
      // Declared none: no cap is given, though the browser shows the inherited 40.
      const none = await caps(await write("Open plan", undefined));
      expect(none.model).toEqual([{ cap: null }, { cap: null }]);
      expect(none.browser).toMatchObject({ cap: 40 });
      expect(JSON.stringify(none.model)).not.toContain("40");
    } finally {
      await db.pool.query("DELETE FROM settings WHERE id=$1", [setting]);
    }
  });

  it("gives a Task's Proposal links as a mixed page: an attributed link with its text, a reduced one as metadata naming its writing Run only", async () => {
    const shared = await run({ source: { kind: "plan", id: "plan-1" }, project_id: PROJECT }, "Shared writer output", { visibility: "space_shared" });
    const hidden = await run({ source: { kind: "plan", id: "plan-1" }, project_id: PROJECT }, "Hidden writer output", { visibility: "private" });
    const document = await artifact("Linked document");
    const insert = async (title: string, writer: string) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,rationale,created_by_user_id,owner_user_id,visibility,created_by_run_id,created_at,updated_at)
         VALUES ($1,$2,$3,'task_create','pending','low','normal',$4,$5::jsonb,'Linked rationale',$6,$6,'space_shared',$7,now(),now())`,
        [id, SPACE, PROJECT, title, JSON.stringify({ provenance_entries: [{ source_type: "artifact", source_id: document }] }), OWNER, writer]);
      return id;
    };
    const attributed = await insert("Attributed link", shared);
    // Its writing Run is the owner's private Run: the member cannot read its output, so the link's text cannot be shown.
    const reduced = await insert("Reduced link", hidden);
    const task = await w.task("Linked work");
    for (const proposal of [attributed, reduced]) {
      await db.pool.query("INSERT INTO task_proposals (id,space_id,task_id,proposal_id,role,created_at) VALUES ($1,$2,$3,$4,'main_change',now())",
        [randomUUID(), SPACE, task, proposal]);
    }
    const links = await read(MEMBER, { read: "tasks.proposals", params: { taskId: task } });
    for (const title of ["Attributed link", "Reduced link"]) expect(JSON.stringify(links), "the browser rows are unchanged").toContain(title);
    const { delivery, text, collected } = await deliver(MEMBER, links);
    // Both rows come back: the attributed one with its text, the reduced one with its reviewed metadata alone.
    expect(delivery).toMatchObject({ delivered: true, count: 2, withheld: 0 });
    expect(text).toContain("Attributed link");
    expect(text).not.toContain("Reduced link");
    expect(text).toContain(reduced);
    expect(text).toContain('"body_withheld":true');
    // The read is audited as it was given: the attributed link's writing Run and document as carried inputs, the
    // reduced link's writing Run as a name alone, never as content the member received.
    const sources = delivery.delivered ? delivery.sources.get(SPACE)! : [];
    expect(sources).toContainEqual({ resource_type: "run", id: shared, ownGate: true, input: true });
    expect(sources).toContainEqual({ resource_type: "artifact", id: document, ownGate: true, input: true });
    expect(sources).toContainEqual({ resource_type: "run", id: hidden, carriesContent: false, contentRead: false });
    expect(sources.filter(source => source.id === hidden).every(source => source.carriesContent === false)).toBe(true);
    expect(collected.get(SPACE)!.roots.map(root => root.id)).not.toContain(hidden);
  });

  it("attributes a proposal's direct and legacy provenance only through each object's own full read gate, not its connection's consent", async () => {
    const writer = await run({ source: { kind: "plan", id: "plan-1" }, project_id: PROJECT }, "Writer output", { visibility: "space_shared" });
    const document = await artifact("Provenance document");
    const insert = async (title: string, payload: Record<string, unknown>) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO proposals (id,space_id,project_id,proposal_type,status,risk_level,urgency,title,payload_json,rationale,created_by_user_id,owner_user_id,visibility,created_by_run_id,created_at,updated_at)
         VALUES ($1,$2,$3,'task_create','pending','low','normal',$4,$5::jsonb,'Provenance rationale',$6,$6,'space_shared',$7,now(),now())`,
        [id, SPACE, PROJECT, title, JSON.stringify(payload), OWNER, writer]);
      return id;
    };
    const fromDocument = await insert("Drawn from a document", { provenance_entries: [{ source_type: "artifact", source_id: document }] });
    const fromItem = await insert("Drawn from an item", { provenance_entries: [{ source_type: "source_item", source_id: itemId }] });
    // Legacy origin fields the browser DTO turns into provenance; neither object can be read (one never existed).
    const fromMemory = await insert("Drawn from a memory", { derived_from_memory_id: randomUUID(), source_activity_id: randomUUID() });
    const get = async (id: string) => deliver(OWNER, await read(OWNER, { read: "proposals.get", params: { proposalId: id } }));
    const withheld = (result: { text: string }, title: string) => {
      expect(result.text).toContain('"body_withheld":true');
      expect(result.text).not.toContain(title);
    };

    // Each object read in full through its own gate: the text is given, the object carried as an input on that gate.
    const shown = await get(fromDocument);
    expect(shown.text).toContain("Drawn from a document");
    expect(shown.delivery.delivered && shown.delivery.sources.get(SPACE)).toContainEqual({ resource_type: "artifact", id: document, ownGate: true, input: true });
    expect(shown.collected.get(SPACE)!.roots).toContainEqual({ resource_type: "artifact", id: document, gate: "artifact", level: "full", generation: expect.any(String) });
    const item = await get(fromItem);
    expect(item.text).toContain("Drawn from an item");
    expect(item.collected.get(SPACE)!.roots).toContainEqual(expect.objectContaining({ resource_type: "source_item", id: itemId, gate: "item", level: "full" }));
    // The browser shows the legacy fields as provenance; the model gets the reviewed metadata alone.
    const browser = await read(OWNER, { read: "proposals.get", params: { proposalId: fromMemory } });
    expect(JSON.stringify(browser)).toContain("Drawn from a memory");
    expect(((browser as { result: unknown }).result as { provenance_entries?: Array<{ source_type: string }> }).provenance_entries?.map(entry => entry.source_type).sort()).toEqual(["activity", "memory"]);
    withheld(await get(fromMemory), "Drawn from a memory");

    // As a member who reads the Proposal, its writing Run and the Artifact in full: the text is given.
    const memberGet = async () => deliver(MEMBER, await read(MEMBER, { read: "proposals.get", params: { proposalId: fromDocument } }));
    expect((await memberGet()).text).toContain("Drawn from a document");
    // Through the formal policy writer, nothing about any Source connection changing: demoted to summary for the
    // Space, the member gets the metadata alone; re-granted in full to the member, the text again; that grant
    // revoked, the metadata alone.
    const service = new ContentAccessService(db.pool);
    const update = async (visibility: "space_shared" | "selected_users", access_level: "full" | "summary", grants: Array<{ user_id: string; access_level: "full" | "summary" }>) => {
      const current = (await db.pool.query("SELECT visibility FROM artifacts WHERE id=$1", [document])).rows[0].visibility;
      const disclosure = current === "space_shared" && visibility !== "space_shared"
        ? (await new ContentDemotionService(db.pool).disclose(identity, "artifact", document, visibility)).confirmation_id : undefined;
      await service.updatePolicy(identity, "artifact", document, { visibility, access_level, project_id: PROJECT, grants, ...(disclosure && { demotion_confirmation_id: disclosure }) });
    };
    await update("space_shared", "summary", []);
    withheld(await memberGet(), "Drawn from a document");
    await update("selected_users", "full", [{ user_id: MEMBER, access_level: "full" }]);
    expect((await memberGet()).text).toContain("Drawn from a document");
    await db.pool.query("UPDATE content_access_grants SET revoked_at=now(), revoked_by_user_id=$2 WHERE resource_type='artifact' AND resource_id=$1", [document, OWNER]);
    withheld(await memberGet(), "Drawn from a document");
    // The owner still reads it in full throughout.
    expect((await get(fromDocument)).text).toContain("Drawn from a document");

    // A Task's Proposal links carry the same title: the same projection, the browser row unchanged.
    const task = await w.task("Linked work");
    for (const proposal of [fromDocument, fromMemory]) {
      await db.pool.query("INSERT INTO task_proposals (id,space_id,task_id,proposal_id,role,created_at) VALUES ($1,$2,$3,$4,'main_change',now())",
        [randomUUID(), SPACE, task, proposal]);
    }
    const links = await read(OWNER, { read: "tasks.proposals", params: { taskId: task } });
    for (const title of ["Drawn from a document", "Drawn from a memory"]) expect(JSON.stringify(links)).toContain(title);
    expect(JSON.stringify(links)).not.toContain("model_inputs");
    const linked = await deliver(OWNER, links);
    expect(linked.delivery).toMatchObject({ delivered: true, count: 2, withheld: 0 });
    expect(linked.text).toContain("Drawn from a document");
    expect(linked.text).not.toContain("Drawn from a memory");
    expect(linked.text).not.toContain("model_inputs");

    // A row whose origins turn out unverifiable at the release keeps its reviewed metadata, and the page its other rows.
    const page = await read(OWNER, { read: "proposals.list", query: { status: "all", project_id: PROJECT } });
    const collected: SourceDependencyCollector = new Map();
    const real = personalSourceRelease(db.pool, { agent_id: AGENT, space_id: SPACE } as AgentRunRecord, OWNER, collected, async () => "external_provider");
    const unverifiableFor = (id: string): typeof real => async (rows, options) => {
      const verdicts = await real(rows, options);
      return rows.map((row, index) => row.pointers.some(pointer => pointer.id === id) ? "unverifiable_source" : verdicts[index]!);
    };
    const mixed = await entryDelivery(db.pool, OWNER, page, async spaces => new Map(spaces.map(space => [space, null])), unverifiableFor(document));
    expect(mixed).toMatchObject({ delivered: true, count: 3, withheld: 0 });
    const mixedText = JSON.stringify(mixed);
    expect(mixedText).toContain("Drawn from an item");
    expect(mixedText).not.toContain("Drawn from a document");
    expect(mixedText).toContain(fromDocument);
    // A read without such a reduction keeps the general rule: an unverifiable row withholds the whole result.
    const runPage = await read(OWNER, { read: "runs.get", params: { runId: writer } });
    expect(await entryDelivery(db.pool, OWNER, runPage, async spaces => new Map(spaces.map(space => [space, null])), unverifiableFor(writer)))
      .toEqual({ delivered: false, reason: "unverifiable_source" });
  });

  it("names a Run in a notice, as its root or beside another, only while its own page would show it: its domain gate too", async () => {
    const top = await node([deepRun], "Top over a reading", { visibility: "space_shared" });
    const groups = [{ root: [{ resource_type: "run", id: deepRun }], named: [] }, { root: [{ resource_type: "run", id: top }], named: [{ resource_type: "run", id: deepRun }] }];
    expect(await visibleEgressGroups(db.pool, SPACE, OWNER, groups)).toEqual(groups);
    // The reading's Source stops allowing retained analysis: the reading Run's domain gate refuses its page.
    await db.pool.query("UPDATE source_connections SET capture_policy='reference_only' WHERE id=$1", [CONNECTION]);
    expect(await new PgRunRepository(db.pool).getVisibleRun(SPACE, OWNER, deepRun)).toBeNull();
    expect(await visibleEgressGroups(db.pool, SPACE, OWNER, groups)).toEqual([{ root: [{ resource_type: "run", id: top }], named: [] }]);
  });

  it("keeps a Run's linked Tasks on the person's card: the same Space and Project, the Task's own grant revoked", async () => {
    const task = await w.task("Restricted linked task");
    await db.pool.query("UPDATE tasks SET visibility='selected_users', owner_user_id=$2 WHERE id=$1", [task, OWNER]);
    await db.pool.query(`INSERT INTO content_access_grants (id,space_id,resource_type,resource_id,grantee_user_id,granted_by_user_id,access_level,created_at,updated_at)
      VALUES (gen_random_uuid(),$1,'task',$2,$3,$4,'full',now(),now())`, [SPACE, task, MEMBER, OWNER]);
    const shared = await node([], "Shared run text", { visibility: "space_shared" });
    await db.pool.query("INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) VALUES(gen_random_uuid(),$1,$2,$3,'primary',now())", [SPACE, task, shared]);
    const browser = await read(MEMBER, { read: "runs.get", params: { runId: shared } });
    expect(browser).toMatchObject({ result: { linked_tasks: [{ id: task, title: "Restricted linked task" }] } });
    const page = await deliver(MEMBER, browser);
    expect(page.delivery).toMatchObject({ delivered: true, count: 1 });
    for (const hidden of ["Restricted linked task", task, "linked_tasks"]) expect(page.text).not.toContain(hidden);
    expect(page.collected.get(SPACE)!.roots.some(rootOf => rootOf.resource_type === "task")).toBe(false);
    // Only the Task's grant is revoked; the reader keeps the Space, the Project and the Run: the card no longer
    // shows the Task, and the model's continuation never depended on it.
    await db.pool.query("UPDATE content_access_grants SET revoked_at=now(), revoked_by_user_id=$2 WHERE resource_id=$1", [task, OWNER]);
    expect(await read(MEMBER, { read: "runs.get", params: { runId: shared } })).toMatchObject({ result: { linked_tasks: [] } });
    expect(await held(MEMBER, page.collected)).not.toBeNull();
  });

  it("ends the model's history page at its scan bound without naming any examined event it may not receive", async () => {
    const task = await w.task("Long history");
    const actor = await resolveUserActorId(db.pool, SPACE, OWNER);
    const events = async (label: string, count: number) => db.pool.query(
      `INSERT INTO project_work_events (id,space_id,project_id,event_kind,subject_type,subject_id,actor_id,occurred_at,data_json,created_at)
       SELECT gen_random_uuid(),$1,$2,'task.reported','task',$3,$4,now(),jsonb_build_object('summary',$5::text||' '||g,'outcome','progress'),now()
         FROM generate_series(1,$6::int) g ORDER BY g`, [SPACE, PROJECT, task, actor, label, count]);
    const page = (limit: number, before?: string) => readDeliverableTaskHistory(db.pool, identity, task, before, limit,
      async (batch: readonly HistoryEvent[]) => batch.map(event => String(event.data_json.summary).startsWith("ok")));
    const hiddenSeqs = async () => new Set((await db.pool.query<{ seq: string }>(
      "SELECT seq::text FROM project_work_events WHERE subject_id=$1 AND data_json->>'summary' LIKE 'hidden%'", [task])).rows.map(row => row.seq));
    // Exactly at the bound: 1020 withheld events and nothing older — an empty page, no cursor.
    await events("hidden", 1020);
    expect((await page(5)).page).toEqual({ items: [], next_cursor: null });
    // Past the bound with an older deliverable event: the page ends at the bound; no cursor names a withheld event.
    await db.pool.query("DELETE FROM project_work_events WHERE subject_id=$1", [task]);
    await events("ok old", 1);
    await events("hidden", 1100);
    await events("ok new", 1);
    const bounded = (await page(2)).page;
    expect(bounded.items.map(event => event.data_json.summary)).toEqual(["ok new 1"]);
    expect(bounded.next_cursor).toBeNull();
    // A full page whose successor lies past the bound: no cursor either — only a found successor offers one.
    await db.pool.query("DELETE FROM project_work_events WHERE subject_id=$1 AND data_json->>'summary' LIKE 'ok new%'", [task]);
    await events("ok new", 2);
    const full = (await page(2)).page;
    expect(full.items).toHaveLength(2);
    expect(full.next_cursor).toBeNull();
    const withSuccessor = (await page(1)).page;
    expect(withSuccessor.items.map(event => event.data_json.summary)).toEqual(["ok new 2"]);
    expect(withSuccessor.next_cursor).toBe(withSuccessor.items[0]!.seq);
    // A withheld tail only: the delivered events, no cursor; never a withheld event's seq anywhere.
    const hidden = await hiddenSeqs();
    for (const result of [bounded, full, withSuccessor]) {
      expect(result.next_cursor === null || !hidden.has(result.next_cursor)).toBe(true);
      for (const event of result.items) expect(hidden.has(event.seq)).toBe(false);
    }
    // Within the bound, an older deliverable event is still reached past the withheld ones before it.
    await db.pool.query("DELETE FROM project_work_events WHERE subject_id=$1", [task]);
    await events("ok old", 1);
    await events("hidden", 1000);
    await events("ok new", 1);
    expect((await page(2)).page.items.map(event => event.data_json.summary)).toEqual(["ok new 1", "ok old 1"]);
  });
});
