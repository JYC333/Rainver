import type { Queryable } from "../routeUtils/common.js";
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { artifactReadLevel } from "../artifacts/repository.js";
import {
  sourceDerivedArtifactReadableClause, sourceItemFullContentReadClause, sourceSnapshotFullReadClause,
} from "../sources/sourceItemAccess.js";
import { canonicalResourceType, type DeliveredSourceGate, type ReadPointer } from "../systemActions/personReadEntry.js";
import { PgRunRepository } from "./repository.js";
import { objectSourceLineage } from "../retrieval/objectSourceConnections.js";
import {
  DIRECT_CONTENT_ROOT_TABLES, directContentRootGrants, isDirectContentRootType, type DirectContentRootType,
} from "../agents/directContentRoots.js";
import { postProcessingArtifactWriters } from "./postProcessingWriters.js";
import { hasRunBody, RUN_MODEL_INPUTS, runDirectInputs, type RunDirectInputs, type RunModelInputs } from "./runModelProjection.js";

/**
 * Bounds of one Run's closure: the Runs it walks (the Run itself and every upstream Run its text was derived
 * from, at any depth), the longest upstream chain (its longest path, however short another path to a shared
 * upstream Run is), and the history one investigation may name (`materialProcessing/investigation.ts` refuses
 * more than 16; its settled analysis adds the original read, `documents.ts`). A closure past them cannot be
 * shown, so the Run's text stays on the card.
 */
const MAX_RUNS = 16;
const MAX_DEPTH = 8;
const MAX_HISTORY = 17;

const ARTIFACT_ACCESS = contentResourceDefinition("artifact")!;
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : null;
const sortedUnique = (values: Iterable<string>) => [...new Set(values)].sort();

interface Identity { spaceId: string; userId: string }

/** A post-processing Run's frozen inputs (`SourcePostProcessingRunInputs`, version 1), as the closure reads them. */
interface PostProcessingInputs {
  run: string;
  connection: string;
  items: string[];
  evidence: string[];
  extracted: Array<{ item: string; artifact: string; sha256: string }>;
  retrieval: Array<{ resource_type: string; id: string }>;
}

/** The frozen inputs of a post-processing Run's contract, or null when they are absent or not that writer's shape. */
function postProcessingFrozen(value: unknown): PostProcessingInputs | null {
  const frozen = record(value);
  if (!frozen || frozen.version !== 1) return null;
  const run = text(frozen.post_processing_run_id), connection = text(frozen.connection_id);
  const strings = (list: unknown) => Array.isArray(list) && list.every(entry => text(entry) !== null) ? list as string[] : null;
  const items = strings(frozen.items), evidence = strings(frozen.evidence);
  const extracted = Array.isArray(frozen.extracted_text) ? frozen.extracted_text.map(entry => {
    const value = record(entry), item = text(value?.item), artifact = text(value?.artifact), sha256 = text(value?.sha256);
    return item && artifact && sha256 ? { item, artifact, sha256 } : null;
  }) : null;
  const retrieval = Array.isArray(frozen.retrieval) ? frozen.retrieval.map(entry => {
    const value = record(entry), type = text(value?.resource_type), id = text(value?.id);
    return type && id ? { resource_type: type, id } : null;
  }) : null;
  if (!run || !connection || !items || !evidence || !extracted || !retrieval
    || extracted.some(entry => !entry) || retrieval.some(entry => !entry)) return null;
  return {
    run, connection, items, evidence,
    extracted: extracted as PostProcessingInputs["extracted"], retrieval: retrieval as PostProcessingInputs["retrieval"],
  };
}

/**
 * Reads shared by every row of one model read: each Run's own visible record (`getVisibleRun`: its Room, its
 * own read gate, its domain's gate and level), so a Run several rows were derived from is read once.
 */
class ClosureReader {
  private readonly runs = new Map<string, Promise<Record<string, unknown> | null>>();
  constructor(readonly db: Queryable, readonly identity: Identity) {}

  /** The upstream Run as its own page would show it to the reader, in full, or null. */
  visibleRun(id: string) {
    let found = this.runs.get(id);
    if (!found) {
      found = new PgRunRepository(this.db).getVisibleRun(this.identity.spaceId, this.identity.userId, id)
        .then(run => run && run.effective_access_level === "full" ? run as unknown as Record<string, unknown> : null);
      this.runs.set(id, found);
    }
    return found;
  }

  /** Whether every Source item is read on its own by the reader with its body served in full. */
  async itemsReadable(ids: readonly string[]) {
    const wanted = sortedUnique(ids);
    if (!wanted.length) return true;
    const { rows } = await this.db.query<{ id: string }>(
      `SELECT i.id FROM source_items i WHERE i.space_id=$1 AND i.id=ANY($2::varchar[]) AND i.deleted_at IS NULL
          AND ${sourceItemFullContentReadClause("i", "$3")}`, [this.identity.spaceId, wanted, this.identity.userId]);
    return rows.length === wanted.length;
  }

  /**
   * Whether every Artifact is read by the reader in full as its own detail page reads it (`artifactReadLevel`: its
   * content ACL, its producing Run's Room, its Source-derived context and origin level, its research and retrieval
   * release gates), by the reader's own ACL and level (no oversight).
   */
  async artifactsReadable(ids: readonly string[]) {
    const wanted = sortedUnique(ids);
    if (!wanted.length) return true;
    const { rows } = await this.db.query<{ id: string }>(
      `SELECT a.id FROM artifacts a WHERE a.space_id=$1 AND a.id=ANY($2::varchar[])
          AND ${contentReadSql("artifact", "a", "$3", { includeOversight: false })}
          AND ${contentAccessLevelSql({ definition: ARTIFACT_ACCESS, alias: "a", userExpr: "$3", includeOversight: false })}='full'
          AND ${sourceDerivedArtifactReadableClause("a", "$3", true)}`, [this.identity.spaceId, wanted, this.identity.userId]);
    if (rows.length !== wanted.length) return false;
    for (const id of wanted) if (await artifactReadLevel(this.db, this.identity, id) !== "full") return false;
    return true;
  }

  /**
   * Whether every snapshot is the reader's to read on its own in full (`sourceSnapshotFullReadClause`: its own
   * ACL and level, its connection's consent), of the Source item it is said to belong to, and — where the writer
   * froze them — still carrying the body Artifact and content hash it was given.
   */
  async snapshotsReadable(snapshots: RunDirectInputs["snapshots"]) {
    if (!snapshots.length) return true;
    const { rows } = await this.db.query<{ id: string; source_item_id: string; artifact_id: string | null; content_hash: string | null }>(
      `SELECT s.id, s.source_item_id, s.artifact_id, s.content_hash FROM source_snapshots s
        WHERE s.space_id=$1 AND s.id=ANY($2::varchar[]) AND ${sourceSnapshotFullReadClause("s", "$3")}`,
      [this.identity.spaceId, sortedUnique(snapshots.map(snapshot => snapshot.id)), this.identity.userId]);
    const found = new Map(rows.map(row => [row.id, row]));
    return snapshots.every(snapshot => {
      const row = found.get(snapshot.id);
      return !!row && row.source_item_id === snapshot.item
        && (snapshot.artifact === undefined || row.artifact_id === snapshot.artifact)
        && (snapshot.hash === undefined || row.content_hash === snapshot.hash);
    });
  }

  /**
   * Whether each Artifact rewritten in place is still the version the Run was given: its content's digest is the
   * one frozen, and an evidence matrix still names the Source connections it named; or, for a critique's Archive
   * (`appendedBy`), the formal critique settlement of this very Run appended its limitations to exactly that
   * version (`synthesisCoordinator.ts` records `critique_limitations`) and the content is that result.
   */
  async versionsHeld(versions: RunDirectInputs["versions"]) {
    if (!versions.length) return true;
    const { rows } = await this.db.query<{ id: string; sha256: string | null; connections: unknown; appended: unknown }>(
      `SELECT a.id, encode(sha256(convert_to(a.content, 'UTF8')), 'hex') AS sha256,
              a.metadata_json->'source_connection_ids' AS connections, a.metadata_json->'critique_limitations' AS appended
         FROM artifacts a WHERE a.space_id=$1 AND a.id=ANY($2::varchar[])`,
      [this.identity.spaceId, sortedUnique(versions.map(version => version.artifact))]);
    const found = new Map(rows.map(row => [row.id, row]));
    return versions.every(version => {
      const row = found.get(version.artifact);
      if (!row?.sha256) return false;
      if (version.connections) {
        const named = Array.isArray(row.connections) && row.connections.every(id => typeof id === "string") ? row.connections as string[] : null;
        if (!named || JSON.stringify(sortedUnique(named)) !== JSON.stringify(sortedUnique(version.connections))) return false;
      }
      if (row.sha256 === version.sha256) return true;
      const appended = record(row.appended);
      return !!version.appendedBy && appended?.run_id === version.appendedBy
        && appended.from_sha256 === version.sha256 && appended.to_sha256 === row.sha256;
    });
  }

  /**
   * The history a material investigation read (each history item, its Reader Artifact and, when it read one, its
   * snapshot), or null when it cannot be shown whole. While the investigation is in progress, its extraction job
   * holds it (`investigation.refs`). Its formal settlement (`materialProcessing/items.ts`) writes that history to
   * the analysis it saves — the one Reader document of this item recording this Run and this job
   * (`reading_history_refs`, with the original read beside it for a Project analysis, `documents.ts`) — and then
   * clears the job's record: a settled job is shown only by that analysis. A failed or cancelled job (its
   * record cleared and no analysis saved), a job of another Run, or an analysis that is missing, not this one
   * Run's, or not one record cannot be shown.
   */
  async investigationHistory(runId: string, investigation: NonNullable<RunDirectInputs["investigation"]>) {
    const { rows: [job] } = await this.db.query<{ status: string; refs: unknown }>(
      `SELECT status, metadata_json->'investigation'->'refs' AS refs FROM extraction_jobs
        WHERE space_id=$1 AND id=$2 AND metadata_json->>'run_id'=$3 AND source_item_id=$4`,
      [this.identity.spaceId, investigation.job, runId, investigation.item]);
    if (!job) return null;
    let refs: unknown;
    if (job.status === "pending" || job.status === "running") refs = job.refs ?? [];
    else if (job.status === "succeeded") {
      const { rows } = await this.db.query<{ refs: unknown }>(
        `SELECT a.metadata_json->'reading_history_refs' AS refs FROM artifacts a
          WHERE a.space_id=$1 AND a.artifact_type='source_reader_document'
            AND a.metadata_json->>'agent_run_id'=$2 AND a.metadata_json->>'material_processing_id'=$3
            AND EXISTS (SELECT 1 FROM source_snapshots s WHERE s.space_id=a.space_id AND s.artifact_id=a.id AND s.source_item_id=$4)`,
        [this.identity.spaceId, runId, investigation.job, investigation.item]);
      if (rows.length !== 1 || rows[0]!.refs === null || rows[0]!.refs === undefined) return null;
      refs = rows[0]!.refs;
    } else return null;
    if (!Array.isArray(refs) || refs.length > MAX_HISTORY) return null;
    const history: Array<{ item: string; artifact: string; snapshot: string | null }> = [];
    for (const ref of refs) {
      const value = record(ref), item = text(value?.item_id), artifact = text(value?.artifact_id);
      const snapshot = value?.snapshot_id === undefined ? null : text(value.snapshot_id);
      if (!item || !artifact || (value?.snapshot_id !== undefined && !snapshot)) return null;
      history.push({ item, artifact, snapshot });
    }
    return history;
  }

  /**
   * What a Source post-processing Run's instruction was rendered from (`sources/postProcessing/service.ts`): the
   * inputs its writer froze in the Run's immutable contract (`source_post_processing_inputs_json`), shown to be that
   * writer's by the post-processing record that names this Run — its items and evidence within the batch the record
   * holds, its connection the one of the record's channel, each extracted text one of those items. `none` when the
   * Run is no post-processing Run (no record names it, its contract neither freezes inputs nor declares that managed
   * execution); null — its text stays on the card — when it is one whose inputs cannot be shown: a Run written before
   * its writer froze them, a frozen list that is malformed or not the record's, or a record missing or not one.
   */
  async postProcessingInputs(run: Record<string, unknown>): Promise<PostProcessingInputs | "none" | null> {
    const contract = record(run.contract_snapshot_json) ?? {};
    const declared = record(contract.policy_context_json)?.managed_execution === "source_post_processing";
    const frozen = contract.source_post_processing_inputs_json;
    const id = text(run.id);
    if (!id) return null;
    const { rows } = await this.db.query<{ id: string; items: unknown; evidence: unknown; connection: string | null }>(
      `SELECT p.id, p.input_item_ids_json AS items, p.input_evidence_ids_json AS evidence, c.source_connection_id AS connection
         FROM source_post_processing_runs p
         LEFT JOIN source_channels c ON c.space_id=p.space_id AND c.id=p.source_channel_id
        WHERE p.space_id=$1 AND p.agent_run_id=$2`, [this.identity.spaceId, id]);
    if (!rows.length && !declared && frozen === undefined) return "none";
    const inputs = postProcessingFrozen(frozen);
    if (rows.length !== 1 || !inputs) return null;
    const [row] = rows as [typeof rows[number]];
    const ids = (value: unknown) => Array.isArray(value) && value.every(entry => typeof entry === "string") ? new Set(value as string[]) : null;
    const batchItems = ids(row.items), batchEvidence = ids(row.evidence);
    if (!batchItems || !batchEvidence || inputs.run !== row.id || !row.connection || inputs.connection !== row.connection
      || !inputs.items.every(item => batchItems.has(item)) || !inputs.evidence.every(evidence => batchEvidence.has(evidence))
      || !inputs.extracted.every(entry => inputs.items.includes(entry.item))) return null;
    return inputs;
  }

  /**
   * Whether a supplied workflow input is its formal writer's: a Plan's launch input, frozen on the Plan's own
   * root Run (`plans/repository.ts`) and handed unchanged to each node; a workflow execution's input
   * (`workflow_executions.input_json`, never a Project Research pass's, whose input is that domain's).
   */
  async suppliedByWriter(run: Record<string, unknown>, supplied: NonNullable<RunDirectInputs["supplied"]>) {
    const input = JSON.stringify(supplied.input);
    if (supplied.kind === "plan") {
      const root = text(run.root_run_id) ?? text(run.id);
      const { rows } = await this.db.query(
        `SELECT 1 FROM plans p JOIN runs root ON root.space_id=p.space_id AND root.id=$3
          WHERE p.space_id=$1 AND p.id=$2 AND root.parent_run_id IS NULL
            AND root.contract_snapshot_json->'source'->>'kind'='plan' AND root.contract_snapshot_json->'source'->>'id'=p.id
            AND root.contract_snapshot_json->'workflow_input_json'=$4::jsonb`, [this.identity.spaceId, supplied.id, root, input]);
      return rows.length > 0;
    }
    if (!supplied.execution) return false;
    const { rows } = await this.db.query(
      `SELECT 1 FROM workflow_executions e WHERE e.space_id=$1 AND e.id=$2 AND e.workflow_version_id=$3
          AND e.research_operation_id IS NULL AND e.input_json=$4::jsonb`,
      [this.identity.spaceId, supplied.execution, supplied.id, input]);
    return rows.length > 0;
  }
}

/** Whether the upstream graph from `root` has a cycle (each node's upstream Runs in `edges`). */
function cyclic(root: string, edges: ReadonlyMap<string, readonly string[]>): boolean {
  const state = new Map<string, "open" | "done">();
  const visit = (id: string): boolean => {
    if (state.get(id) === "done") return false;
    if (state.get(id) === "open") return true;
    state.set(id, "open");
    for (const next of edges.get(id) ?? []) if (visit(next)) return true;
    state.set(id, "done");
    return false;
  };
  return visit(root);
}

/** The longest upstream path from `root`, in hops, of an acyclic graph: a shared upstream Run counts at its farthest. */
function longestPath(root: string, edges: ReadonlyMap<string, readonly string[]>): number {
  const memo = new Map<string, number>();
  const walk = (id: string): number => {
    const known = memo.get(id);
    if (known !== undefined) return known;
    let longest = 0;
    for (const next of edges.get(id) ?? []) longest = Math.max(longest, walk(next) + 1);
    memo.set(id, longest);
    return longest;
  };
  return walk(root);
}

/**
 * The closure of one or more Runs' text for the reader, in one traversal under one budget: every object the text was
 * derived from, by the formal writer that froze each input (`runDirectInputs`), across every upstream Run at any
 * depth, each passing its own read gate for the reader now — an upstream Run as its own page shows it (Room, read
 * gate, domain gate) and in full, a Source item read on its own with its body in full, an Artifact as its own detail
 * page reads it in full (Room, Source origin, research and release gates), a snapshot read on its own in full (its
 * ACL and connection consent) of the item it is said to be of with the body it was frozen with, an Artifact rewritten
 * in place at the version the Run was given, an investigation's history as its job or its settled analysis recorded
 * it, a supplied input as its Plan or workflow execution holds it. A Run whose output an input carries — evidence a
 * Run wrote or normalized, an Activity a Run produced, an Artifact a Source post-processing Run wrote
 * (`postProcessingArtifactWriters`) — is an upstream Run of the node that read it, walked here with its own closure,
 * so a post-processing Run's retrieval context or an Artifact handed on never opens a second walk past these bounds.
 * Null — the text stays on the card — when any input is unknown or fails its gate, an upstream Run is missing, the
 * upstream graph has a cycle, or it is past `MAX_RUNS` (roots included) or a root's longest path past `MAX_DEPTH`.
 * The release then judges every object's Source lineage for the launch's destination and pins each Run, Artifact,
 * snapshot and Source item to the gate and level it passed here, a Run, Artifact or snapshot also to the reader's
 * grant generation on it (`personalSourceRelease`). The roots themselves are not among the pointers returned.
 */
async function runClosure(reader: ClosureReader, roots: ReadonlyArray<Record<string, unknown>>): Promise<RunModelInputs | null> {
  const nodes = new Map<string, Record<string, unknown>>();
  for (const root of roots) {
    const id = text(root.id);
    if (!id) return null;
    nodes.set(id, root);
  }
  const rootIds = [...nodes.keys()];
  if (!rootIds.length || rootIds.length > MAX_RUNS) return null;
  const edges = new Map<string, string[]>();
  const items: string[] = [], artifacts: string[] = [], connections: string[] = [], evidence: string[] = [];
  const snapshots: RunDirectInputs["snapshots"] = [];
  const versions: RunDirectInputs["versions"] = [];
  const quoted: RunModelInputs = { pointers: [], gates: [] };
  const batches: NonNullable<RunModelInputs["batches"]> = {};
  let frontier = [...rootIds];
  for (let depth = 0; frontier.length; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      const run = nodes.get(id)!;
      const direct = runDirectInputs(run);
      if (!direct) return null;
      if (direct.supplied && !(await reader.suppliedByWriter(run, direct.supplied))) return null;
      const given = [...direct.artifacts];
      if (direct.investigation) {
        const history = await reader.investigationHistory(id, direct.investigation);
        if (!history) return null;
        for (const ref of history) {
          items.push(ref.item);
          artifacts.push(ref.artifact);
          given.push(ref.artifact);
          // A history snapshot carries the Reader Artifact the investigation recorded with it.
          if (ref.snapshot) snapshots.push({ id: ref.snapshot, item: ref.item, artifact: ref.artifact });
        }
      }
      // A post-processing Run's text is rendered from the inputs its writer froze: the batch's items and evidence
      // (with the Runs whose output that evidence carries, each judged as an upstream Run), the extracted text at the
      // version read, the connection and the retrieval context's objects, each through its own gate in full.
      const processed = await reader.postProcessingInputs(run);
      if (!processed) return null;
      const upstreamRuns = [...direct.runs];
      if (processed !== "none") {
        if (rootIds.includes(id)) batches[id] = { items: sortedUnique(processed.items), evidence: sortedUnique(processed.evidence) };
        items.push(...processed.items);
        connections.push(processed.connection);
        for (const entry of processed.extracted) {
          artifacts.push(entry.artifact);
          given.push(entry.artifact);
          versions.push({ artifact: entry.artifact, sha256: entry.sha256 });
        }
        if (processed.evidence.length) {
          const producers = await evidenceProducingRuns(reader.db, reader.identity, processed.evidence);
          if (!producers) return null;
          evidence.push(...processed.evidence);
          upstreamRuns.push(...producers);
        }
        // The retrieval context's objects through their own formal gates in full, as a Proposal's provenance is
        // (`provenanceParts`): a type with no such gate (a Project summary) cannot be shown. The Runs whose output
        // they carry join this walk as this Run's upstream Runs.
        if (processed.retrieval.length) {
          const parts = await provenanceParts(reader, processed.retrieval);
          if (!parts) return null;
          quoted.pointers.push(...parts.pointers);
          quoted.gates.push(...parts.gates);
          upstreamRuns.push(...parts.producers);
        }
      }
      items.push(...direct.items);
      artifacts.push(...direct.artifacts);
      connections.push(...direct.connections);
      snapshots.push(...direct.snapshots);
      versions.push(...direct.versions);
      // An Artifact a Source post-processing Run wrote is that Run's output: the Run joins the walk.
      for (const writer of (await postProcessingArtifactWriters(reader.db, reader.identity.spaceId, given)).values()) {
        if (writer !== id) upstreamRuns.push(writer);
      }
      edges.set(id, sortedUnique(upstreamRuns));
      for (const upstream of sortedUnique(upstreamRuns)) {
        if (nodes.has(upstream) || next.includes(upstream)) continue;
        if (depth + 1 > MAX_DEPTH || nodes.size + next.length + 1 > MAX_RUNS) return null;
        next.push(upstream);
      }
    }
    for (const id of next) {
      const run = await reader.visibleRun(id);
      if (!run) return null;
      nodes.set(id, run);
    }
    frontier = next;
  }
  if (rootIds.some(rootId => cyclic(rootId, edges) || longestPath(rootId, edges) > MAX_DEPTH)) return null;
  if (!(await reader.itemsReadable(items)) || !(await reader.snapshotsReadable(snapshots))
    || !(await reader.artifactsReadable(artifacts)) || !(await reader.versionsHeld(versions))) return null;
  const at = (type: string, ids: Iterable<string>, own = false): ReadPointer[] =>
    sortedUnique(ids).map(id => ({ resource_type: canonicalResourceType(type), id, ...(own && { ownGate: true as const }) }));
  const upstream = [...nodes.keys()].filter(id => !rootIds.includes(id)).sort();
  return {
    pointers: [
      ...upstream.map(id => ({ resource_type: "run", id, ownGate: true as const, input: true as const })),
      // Each borrowed Artifact and snapshot through its own read gate: the release pins it to the level and
      // generation the reader holds on it, and a continuation judges it again by them (`personalSourceRelease`).
      ...at("artifact", artifacts, true), ...at("source_item", items),
      ...at("source_snapshot", snapshots.map(snapshot => snapshot.id), true), ...at("source_connection", connections),
      // Evidence through its own formal gate, pinned to the reader's level and generation on it, as a Proposal's.
      ...sortedUnique(evidence).map(id => ({ resource_type: "extracted_evidence", id, ownGate: true as const, input: true as const })),
      ...quoted.pointers,
    ],
    gates: [
      ...sortedUnique(items).map((id): DeliveredSourceGate => ({ resource_type: "source_item", id, gate: "item", level: "full" })),
      ...quoted.gates,
    ],
    ...(Object.keys(batches).length && { batches }),
  };
}

/**
 * The model path's step before a Run row is judged (`PersonReadEntry.modelBody`): records on each browser Run row
 * carrying the Run's text the closure of what it was derived from (`RUN_MODEL_INPUTS`), or null when it cannot be
 * shown, so `runModelPointers` attributes it and `runModelRow` withholds the text otherwise. A row whose text is not
 * carried needs none. The browser route never runs this; its body is unchanged.
 */
export async function annotateRunModelInputs(db: Queryable, identity: Identity, runs: ReadonlyArray<unknown>): Promise<void> {
  const reader = new ClosureReader(db, identity);
  // One after another: the read may run on one transaction's connection.
  for (const value of runs) {
    const run = record(value);
    if (!run || !hasRunBody(run)) continue;
    run[RUN_MODEL_INPUTS] = await runClosure(reader, [run]);
  }
}

/** {@link runOutputModelInputs} on a reader shared with the caller's walk. */
async function runOutputInputs(reader: ClosureReader, runIds: readonly string[]): Promise<RunModelInputs | null> {
  const ids = sortedUnique(runIds);
  if (!ids.length) return { pointers: [], gates: [] };
  const roots: Array<Record<string, unknown>> = [];
  for (const id of ids) {
    const run = await reader.visibleRun(id);
    if (!run) return null;
    roots.push(run);
  }
  const closure = await runClosure(reader, roots);
  if (!closure) return null;
  return {
    pointers: [...ids.map((id): ReadPointer => ({ resource_type: "run", id, ownGate: true, input: true })), ...closure.pointers],
    gates: closure.gates,
    ...(closure.batches && { batches: closure.batches }),
  };
}

/**
 * The closure of text one or more Runs wrote into another object (a Proposal a Run created, the Run its payload
 * names, an Artifact a Source post-processing Run wrote): each Run read as its own page shows it in full
 * (`getVisibleRun`), carried through its own read gate as an input of the row (never its root), with every input
 * those Runs' text was derived from (`runClosure`, one walk under one budget for all of them). The copy is then
 * released only as each Run's text itself would be. Null — the copy stays on the card — when any Run is not the
 * reader's to read in full or the closure cannot be shown.
 */
export async function runOutputModelInputs(db: Queryable, identity: Identity, runIds: readonly string[]): Promise<RunModelInputs | null> {
  return runOutputInputs(new ClosureReader(db, identity), runIds);
}

/**
 * The objects a writer named as the direct provenance of its text, each through its own formal read gate in full
 * (`directProvenanceModelInputs`), and the Runs whose output they carry (`producers`), not yet walked: the caller
 * walks them within its own closure (`runClosure`) or as one closure of their own.
 */
async function provenanceParts(
  reader: ClosureReader, refs: ReadonlyArray<{ resource_type: string; id: string }>,
): Promise<(RunModelInputs & { producers: string[] }) | null> {
  const { db, identity } = reader;
  const of = (type: string) => sortedUnique(refs.filter(ref => ref.resource_type === type).map(ref => ref.id));
  const items = of("source_item"), artifacts = of("artifact"), snapshotIds = of("source_snapshot");
  if (!(await reader.itemsReadable(items)) || !(await reader.artifactsReadable(artifacts))) return null;
  // A snapshot is read as one of the Source item it belongs to.
  const snapshots = snapshotIds.length ? (await db.query<{ id: string; source_item_id: string }>(
    "SELECT id, source_item_id FROM source_snapshots WHERE space_id=$1 AND id=ANY($2::varchar[])", [identity.spaceId, snapshotIds],
  )).rows.map(row => ({ id: row.id, item: row.source_item_id })) : [];
  if (snapshots.length !== snapshotIds.length || !(await reader.snapshotsReadable(snapshots))) return null;
  const pointers: ReadPointer[] = [
    ...items.map(id => ({ resource_type: "source_item", id, input: true as const })),
    ...artifacts.map(id => ({ resource_type: "artifact", id, ownGate: true as const, input: true as const })),
    ...snapshotIds.map(id => ({ resource_type: "source_snapshot", id, ownGate: true as const, input: true as const })),
  ];
  const gates = items.map((id): DeliveredSourceGate => ({ resource_type: "source_item", id, gate: "item", level: "full" }));
  const others = refs.filter(ref => !["source_item", "artifact", "source_snapshot"].includes(ref.resource_type));
  // A Note, Memory entry, evidence, Activity or imported conversation, each through its own formal gate in full
  // (`directContentRootGrants`: its B11 decision as the person alone and its level, a Memory entry's own read), carried
  // on that gate so the release pins it to the reader's generation and a continuation judges it again by the same
  // gate. A nested Proposal — whose own text's origins this does not close — and any type with no such gate (a
  // person's confirmation, outside material) cannot be attributed: the text stays on the card.
  if (!others.every(ref => isDirectContentRootType(canonicalResourceType(ref.resource_type)))) return null;
  for (const type of Object.keys(DIRECT_CONTENT_ROOT_TABLES) as DirectContentRootType[]) {
    const ids = sortedUnique(others.filter(ref => canonicalResourceType(ref.resource_type) === type).map(ref => ref.id));
    // Evidence passes the same gate below, with the Runs whose output it carries (`evidenceProducingRuns`).
    if (!ids.length || type === "extracted_evidence") continue;
    const held = await directContentRootGrants(db, identity.spaceId, identity.userId, type, ids, false);
    if (!ids.every(id => held.get(id)?.level === "full")) return null;
    pointers.push(...ids.map(id => ({ resource_type: type, id, ownGate: true as const, input: true as const })));
  }
  // An Activity's text is its writer's: when a Run produced it (`source_run_id`, as the Activity's formal lineage
  // `activity_record` reads it), the copy is that Run's output too — the Run read by the reader in full with every
  // input of its own text, released only as the Run's text itself would be. The Activity pointer keeps its B11 type
  // for the audit.
  const producers: string[] = [];
  const activities = sortedUnique(others.filter(ref => ref.resource_type === "activity").map(ref => ref.id));
  if (activities.length) {
    const { rows } = await db.query<{ id: string; source_run_id: string | null }>(
      "SELECT id, source_run_id FROM activity_records WHERE space_id=$1 AND id=ANY($2::varchar[])", [identity.spaceId, activities]);
    if (rows.length !== activities.length) return null;
    producers.push(...rows.flatMap(row => row.source_run_id ? [row.source_run_id] : []));
  }
  // Evidence through its formal gate in full, with the Runs whose output it carries — the same judgement its own
  // reads give it (`sources.evidence.get`/`list`, `evidenceModelInputs`).
  const evidence = sortedUnique(others.filter(ref => canonicalResourceType(ref.resource_type) === "extracted_evidence").map(ref => ref.id));
  if (evidence.length) {
    const produced = await evidenceProducingRuns(db, identity, evidence);
    if (!produced) return null;
    pointers.push(...evidence.map(id => ({ resource_type: "extracted_evidence", id, ownGate: true as const, input: true as const })));
    producers.push(...produced);
  }
  // An Artifact a Source post-processing Run wrote is that Run's output (`postProcessingArtifactWriters`).
  producers.push(...(await postProcessingArtifactWriters(db, identity.spaceId, artifacts)).values());
  return { pointers, gates, producers: sortedUnique(producers) };
}

/**
 * The objects a writer named as the direct provenance of text it wrote into another object (a Proposal's
 * provenance entries and legacy origin fields, as the browser resolves them), each read by the reader in full
 * through its own formal read gate, the same a Run's borrowed inputs pass (`runClosure`): a Source item by its own
 * read in full (`gate: "item"`, pinned to the reader's generation on it), an Artifact as its detail page reads it
 * and a Source snapshot on its own, and a Note, Memory entry, evidence, Activity or imported conversation through
 * its own formal gate (`directContentRootGrants`) — each `ownGate`, pinned by level and generation, and judged again
 * by the same gate whenever the context is queued, bound or given history. Each is carried as an input of the row,
 * never its root, with the closure of every Run whose output one of them carries (one walk, `runOutputInputs`).
 * Null — the text stays on the card — when any is missing, not the reader's in full, a nested Proposal, of a type
 * with no such gate, or carries a Run whose closure cannot be shown.
 */
export async function directProvenanceModelInputs(
  db: Queryable, identity: Identity, refs: ReadonlyArray<{ resource_type: string; id: string }>,
): Promise<RunModelInputs | null> {
  return provenanceAndRunsModelInputs(db, identity, refs, []);
}

/**
 * The closure of text one writer built from both direct provenance objects (`directProvenanceModelInputs`) and Runs'
 * output (`runOutputModelInputs`: a Proposal's signing Run, the Run its payload names, the post-processing Run that
 * wrote a report it repeats): the provenance objects through their own gates, and every Run — those named and those
 * whose output a provenance object carries — as roots of one walk under one budget (`runClosure`), so two branches
 * each within the bounds never pass together past them. Null — the text stays on the card — when any part cannot be
 * shown.
 */
export async function provenanceAndRunsModelInputs(
  db: Queryable, identity: Identity, refs: ReadonlyArray<{ resource_type: string; id: string }>, runIds: readonly string[],
): Promise<RunModelInputs | null> {
  const reader = new ClosureReader(db, identity);
  const parts = await provenanceParts(reader, refs);
  if (!parts) return null;
  const produced = await runOutputInputs(reader, [...runIds, ...parts.producers]);
  if (!produced) return null;
  return { pointers: [...parts.pointers, ...produced.pointers], gates: [...parts.gates, ...produced.gates] };
}

/**
 * Extracted evidence read by the reader in full through its formal detail gate (`directContentRootGrants`: its B11
 * decision as the person alone, its level, every source its text was derived from read in full and its copies'
 * origins readable), and the Runs whose output its text carries: evidence normalized from an internal origin (an
 * Activity a Run produced, a Run's event) carries that Run's output too (its lineage's `modelOutputRuns`) — its formal
 * gate proves the origin readable, not the producing Run's own read gate (its Room, its Project) nor the inputs its
 * text was derived from, so each such Run is to be read in full with its whole closure (`runOutputModelInputs`).
 * Null when any evidence is not the reader's in full or its lineage cannot be resolved. One judgement for every path
 * that gives evidence text to the model: a Proposal that borrowed it (`directProvenanceModelInputs`) and its own reads.
 */
async function evidenceProducingRuns(db: Queryable, identity: Identity, ids: readonly string[]): Promise<string[] | null> {
  const wanted = sortedUnique(ids);
  if (!wanted.length) return [];
  const held = await directContentRootGrants(db, identity.spaceId, identity.userId, "extracted_evidence", wanted, false);
  if (!wanted.every(id => held.get(id)?.level === "full")) return null;
  const lineage = await objectSourceLineage(db, identity.spaceId, wanted.map(id => ({ resource_type: "extracted_evidence", id })));
  const producers: string[] = [];
  for (const id of wanted) {
    const found = lineage.get(`extracted_evidence:${id}`);
    if (!found) return null;
    producers.push(...found.modelOutputRuns ?? []);
  }
  return sortedUnique(producers);
}

/**
 * What one evidence row's text, read on its own (`sources.evidence.get`/`list`), carries besides the evidence itself:
 * the closure of each Run whose output it is (`evidenceProducingRuns`, then `runOutputModelInputs`), each an input
 * through its own read gate — the judgement a Proposal borrowing that evidence passes. Null — its text stays on the
 * card — when the evidence is not the reader's in full through its formal gate or any such Run's closure cannot be
 * shown. The evidence itself is then delivered through its own gate (`ownGate`), pinned to the reader's level and
 * generation on it, and judged again by that gate whenever the context continues.
 */
export async function evidenceModelInputs(db: Queryable, identity: Identity, id: string): Promise<RunModelInputs | null> {
  const producers = await evidenceProducingRuns(db, identity, [id]);
  if (!producers) return null;
  return producers.length ? runOutputModelInputs(db, identity, producers) : { pointers: [], gates: [] };
}
