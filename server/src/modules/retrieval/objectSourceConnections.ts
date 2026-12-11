import { createHash } from "node:crypto";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { ProjectSummaryCitationVersionsSchema, type RetrievalObjectType } from "@rainver/protocol";
import { readableInternalOrigins, type InternalOrigin } from "../sources/internalOriginAccess.js";
import { resolveContentResourceType } from "../ontology/entities.js";
import { dailyBriefingOrigins } from "../sources/postProcessing/briefingOrigins.js";
import { annotationRecoveryOrigins } from "../sourceAnnotation/recoveryOrigins.js";
import { normalizeReaderText, quoteAtRange } from "../reader/annotationQuote.js";
import { parseStructuredReaderContent } from "../sources/contentParsing.js";
import {
  readableSourceConnectionIds,
  SOURCE_LINEAGE_PINNED_CONNECTIONS_KEY,
  SOURCE_LINEAGE_READER_ARTIFACT_KEY,
  noteCaptureReadableTargets,
} from "./sourcePolicy.js";

/** One managed object by its canonical content type (`space_object` for every ontology subtype). */
export interface SourcedObjectRef { resource_type: string; id: string }

export const sourcedObjectKey = (ref: SourcedObjectRef) => `${ref.resource_type}:${ref.id}`;

/**
 * An object's Source lineage: every connection whose content it carries, and
 * every Note on the way (a Note's own captured text keeps its Reader document
 * gate, `sourceLineageReadableTargets`).
 */
export type SummaryVersionDependency = {
  projectId: string;
  publicationId: string;
  draftVersion: number;
  storage: "publication" | "draft";
};

export function summaryVersionTable(storage: SummaryVersionDependency["storage"]) {
  return storage === "publication" ? "project_public_summary_publications" : "project_public_summaries";
}

export interface ObjectSourceLineage {
  connections: string[];
  notes: string[];
  /** Rows whose current Source ownership contributed to citation resolution. */
  sourceRows?: { items: string[]; snapshots: string[]; evidence: string[] };
  /**
   * Artifacts the walk visited, sorted: each one's canonical `metadata_json` (its own `source_connection_ids` among
   * them, which a formal Research Evidence Matrix rewrite replaces in place) named connections or further nodes.
   */
  artifacts?: string[];
  /** Knowledge Source objects whose `sources.metadata_json` named connections for this lineage, sorted. */
  sourceRecords?: string[];
  /** Claims whose `claim_sources` rows the walk followed (the Claim anchors of this lineage), sorted. */
  claims?: string[];
  /**
   * Each walked Claim's evidence edges exactly as the walk read them (`ClaimEdge`), by Claim id, sorted. A lineage
   * compared before and after its locks compares these too: a formal Claim update that only moves one cited Claim's
   * edge to a target another cited Claim already reaches leaves `claims`, Source rows and connections unchanged.
   * One entry per Claim, except in a citation list's union (`citedSourceLineages`) whose roots were resolved in
   * separate batches (separate statements) that read one Claim before and after such a writer: every distinct edge
   * set observed is kept, sorted, so the union never hides an earlier read and a locked re-read never matches it.
   */
  claimEdges?: ClaimEdges[];
  summaryVersions?: SummaryVersionDependency[];
  /** Live body permissions inherited by normalized copies; sorted by `sourcedObjectKey` in a citation list's union. */
  internalOrigins?: InternalOrigin[];
  /** Versioned Knowledge anchors whose body is carried by a Learning item. */
  learningKnowledge?: string[];
  /** Producing Runs whose retained model context can be carried by this body. */
  modelOutputRuns?: string[];
  /**
   * The Space objects whose formal Source materialization links (`source_item_references`) the walk followed
   * (`LineageOptions.materialized`): each carries the Source items that wrote or were merged into it.
   */
  materialized?: string[];
  /**
   * Each formal Source materialization link the walk followed (`LineageOptions.materialized`), as the object it
   * reached and the Source item linked to it, sorted: the items whose fields the walked objects carry, each to be
   * judged and pinned through its own gate by whoever releases the root (`personalSourceRelease`).
   */
  materializedEdges?: Array<{ object: string; item: string }>;
}

/**
 * One `claim_sources` row as the walk reads it: `[source_connection_id, source_object_id, source_ref_type,
 * source_ref_id]`. Row ids, timestamps, quotes and policy snapshots are not edges and never cause drift.
 */
export type ClaimEdge = [string | null, string | null, string | null, string | null];
export interface ClaimEdges { claim: string; edges: ClaimEdge[] }

/** Edges sorted and de-duplicated by their canonical tuple, independent of row order or ids. */
function canonicalClaimEdges(edges: readonly ClaimEdge[]): ClaimEdge[] {
  const byKey = new Map(edges.map(edge => [JSON.stringify(edge), edge]));
  return [...byKey.keys()].sort().map(key => byKey.get(key)!);
}

/** How one resolution walks. */
export interface LineageOptions {
  /**
   * Follow each Space object's formal Source materialization links (`source_item_references`: the item that created an
   * academic paper or document and every item merged into it later) as edges of the walk, within its bounds — the model
   * channel's lineage (`modelSourceLineage`). Other readers keep a Space object's own metadata alone.
   */
  materialized?: boolean;
  /** Reports an exhausted budget after any retry with smaller batches. */
  onBudgetExceeded?: () => void;
}

export interface ResolvedObjectSourceLineage extends ObjectSourceLineage {
  /** Canonical nodes visited by this root, including the root itself. */
  refs: SourcedObjectRef[];
}

/** The Artifacts among a walk's visited nodes, sorted (`ObjectSourceLineage.artifacts`). */
export function lineageArtifacts(refs: readonly SourcedObjectRef[]): string[] {
  return [...new Set(refs.filter(ref => ref.resource_type === "artifact").map(ref => ref.id))].sort();
}

export function lineageSourceRows(refs: readonly SourcedObjectRef[]): ObjectSourceLineage["sourceRows"] {
  const ids = (type: string) => [...new Set(refs.filter(ref => ref.resource_type === type).map(ref => ref.id))].sort();
  const items = ids("source_item"), snapshots = ids("source_snapshot"), evidence = ids("extracted_evidence");
  return items.length || snapshots.length || evidence.length ? { items, snapshots, evidence } : undefined;
}

/** Provenance `target_type` of the objects whose Source lineage `provenance_links` records. */
const LINEAGE_TARGET: Record<string, string> = { note: "note", knowledge_item: "knowledge", artifact: "artifact", memory: "memory" };

/** A stored type token's entry in a type map, never an inherited property (`constructor` is not a type). */
function ownType<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/**
 * Every provenance `source_type` (`ontology/entities.ts`, `PROVENANCE_SOURCE_TYPES`
 * and its sentinel) by the lineage node it leads to: a Source record, or an
 * object the target was derived from (a Knowledge item promoted from a Note,
 * a Memory entry drawn from an Artifact), whose own lineage the target
 * carries. `null` marks a domain-owned record that carries no Source content
 * (a proposal, a Run, a person's confirmation, an imported
 * conversation, outside material). A type missing here cannot be verified.
 */
export const PROVENANCE_EDGE: Readonly<Record<string, string | null>> = {
  source_item: "source_item", source_snapshot: "source_snapshot", extracted_evidence: "extracted_evidence",
  note: "space_object", artifact: "artifact", memory: "memory",
  activity: "activity_record", proposal: null, run: null, user_confirmation: null, imported_session: null, external_source: null,
};

/**
 * Types a pointer or citation may name that are domain-owned: their rows
 * carry no Source connection's content (a Project, a Task, a Run and its
 * evaluation and finalization, a Project's instruction version or Operation, an Inquiry step,
 * a person's settings, an imported conversation record, an attention item's
 * subject, an object kind of the Space's schema registry, a Task's Plan — whose
 * planning Run a model read names as content of its own — a network profile, and
 * the server's Provider vendor and preset catalogs). Any type neither
 * resolved below nor listed here cannot be verified, so an alias or an
 * unregistered type never passes as "no Source".
 */
const DOMAIN_OWNED_TYPES = new Set([
  "project", "task", "run", "run_evaluation", "run_finalization", "task_evaluation", "proposal", "activity", "agent", "room",
  "project_instruction_version", "project_operation", "board", "note_collection", "calendar_event", "session", "message",
  "inquiry_step", "inquiry_iteration", "inquiry_round_closeout", "inquiry_revision", "inquiry_work_event", "inquiry_candidate",
  "task_merge", "memory_session", "operational_alert", "account_settings", "space", "space_object_profile", "focus_area",
  "imported_session", "imported_session_record",
  "project_member", "user", "learning_objective", "extraction_profile", "project_source_binding", "source_provider", "project_source_item_link",
  "plan", "network_profile", "provider_vendor", "provider_preset", "source_recipe_primitive", "server_catalog", "catalog_agent_role",
  // The running server's job handler registry (`jobs.handlers`): names of this server's configuration, no Source content.
  "job_handler",
  // The server's own settings every member reads (`notifications.webhook_policy`): configuration, no Source content.
  "server_setting",
  // A Project Folder as `projects.folders` gives it to the model: its id, kind and status, no file or Source content.
  "project_folder",
  // An annotation's discussion thread and a comment in it as `reader.annotations.threads` gives them: what people wrote
  // about the annotation (its document, which the quote is of, is pinned and judged beside them), no Source content.
  "reader_comment_thread", "reader_comment",
  // A Room conversation as `rooms.conversations` gives it to the model: its own record (no title, nothing of its
  // messages) and who reads it, no Source content. A Room message as `rooms.conversation_messages` gives it: a text a
  // person wrote in the Room (`modelRoomMessageSql`) — never an Agent's reply, a copied reference or text a server writer
  // copied from a private source. Types of their own, never a generic `conversation` or `message` another record (a
  // Brief citation) may name.
  "room_conversation", "room_message",
]);

/** Claim evidence references (`CLAIM_SOURCE_REF_TYPES`) that name a record with its own lineage. */
const CLAIM_REF_LINEAGE_TYPES = new Set(["artifact", "extracted_evidence", "source_snapshot", "source_item"]);
/** Claim evidence references whose record carries no Source content of its own (its connection, if any, is on the row). */
const CLAIM_REF_DOMAIN_TYPES = new Set(["activity", "run_event", "external_pointer"]);

/** Retrieval object types a Brief or Explain report may cite, as content types. */
const RETRIEVAL_REF_CONTENT_TYPE = {
  knowledge_item: "space_object", note: "space_object", source: "space_object", claim: "space_object", inquiry_thread: "space_object",
  memory_entry: "memory", source_item: "source_item", extracted_evidence: "extracted_evidence",
  // A Project's published public summary carries the connections its `source_refs` name (`projects/retrievalAdapter.ts`).
  project_public_summary: "project_public_summary",
} satisfies Record<RetrievalObjectType, string>;

export function retrievalLineageRef(ref: { object_type: RetrievalObjectType; object_id: string }): SourcedObjectRef {
  return { resource_type: RETRIEVAL_REF_CONTENT_TYPE[ref.object_type], id: ref.object_id };
}
/** Retrieval-derived Artifacts whose body is closed over `retrievalContributingRefs`. */
const RETRIEVAL_REF_ARTIFACT_TYPES = new Set(["retrieval_brief", "retrieval_explain_report"]);

/**
 * Bounds of one resolution, so a long or adversarial chain (a claim citing a
 * claim citing …) costs a bounded number of batched queries. Anything beyond
 * them is unresolved, and an object that reaches it cannot be verified.
 */
const MAX_LINEAGE_DEPTH = 12;
const MAX_LINEAGE_NODES = 2000;
/**
 * Roots resolved per batch, each batch within its own bounds: a large set of
 * roots (a body search's candidates) costs batches, and one root's chain is
 * still bounded, but the number of roots never makes every root unverifiable.
 * A batch whose roots together reach past the node bound is split and
 * resolved again, so only a root whose own lineage is past it stays
 * unverifiable — never its neighbours in the batch.
 */
const MAX_LINEAGE_ROOTS = 250;

/** One object's own contribution: the connections it carries directly and the objects it derives from. */
type LineageNode = {
  direct: string[]; deps: SourcedObjectRef[]; note?: true; learningKnowledge?: string; internalOrigin?: InternalOrigin; artifactOrigin?: string;
  modelOutputRun?: string | null; outputRuns?: string[]; summaryVersion?: SummaryVersionDependency;
  /** The Source items a formal materialization linked to this Space object, walked as its edges. */
  materialized?: string[];
  /** A Source object whose connections were read from its `sources` row. */
  sourceRecord?: true;
  /** A Claim whose edges were read from its `claim_sources` rows, in canonical order. */
  claim?: true; claimEdges?: ClaimEdge[];
} | null;

/**
 * The Source lineage of each object, by one rule for every reader — the
 * person's browser route and card (`readableObjectLineage`), the model
 * channel (`personalSourceRelease`) and the retrieval projection of a claim:
 *
 * - a connection is itself; a Source item, snapshot or extracted evidence
 *   carries the connection that delivered it and everything it was taken
 *   from (a snapshot's item; evidence's item, origin item, snapshot,
 *   Artifact and cited ontology object); evidence a Run wrote is also that
 *   Run's output (`modelOutputRuns`);
 * - a Note, Knowledge item or Memory entry carries its provenance lineage;
 *   a Source object its metadata — and, on the model channel alone
 *   (`LineageOptions.materialized`), every Source item a formal
 *   materialization linked to it, wherever the walk reaches it, each link
 *   recorded (`materializedEdges`);
 * - an Activity record carries the Run that produced it (`source_run_id`) and,
 *   a formal daily briefing, what its writer recorded it from
 *   (`dailyBriefingOrigins`: its channel's connection, the post-processing
 *   Runs it counts, the Artifacts it names), and a Source annotation recovery
 *   notice every connection whose items it counts
 *   (`annotationRecoveryOrigins`), or cannot be verified;
 * - an Artifact carries its provenance lineage, the Source items whose raw
 *   or Reader document it is, the snapshots stored in it, the Sources its
 *   canonical metadata names (`source_connection_id(s)`, `deep_read` original and following,
 *   `reading_history_refs`, as `sourceDerivedArtifactContextReadableClause`
 *   reads them), and a Brief's or Explain report's contributing refs;
 * - a claim carries every evidence row's connection, cited object and typed
 *   reference, whichever of them the row has, so evidence a reader cannot
 *   see never hides where the claim's text came from;
 * - a relation (`object_relation`) carries the claim or object it was drawn
 *   from, which its `evidence_summary` restates; a Note link carries none.
 *
 * Any other object (a Task, a Run, a Project) is domain-owned and carries
 * none. `null` when the object or anything it derives from cannot be found
 * or checked — a broken link, a malformed lineage record, a retrieval-derived
 * Artifact without a closed ref list, or a chain past the bounds — so its
 * Source cannot be verified and nothing of it may be released. A cycle adds
 * nothing new and resolves to the union of what it reaches.
 */
export async function objectSourceLineage(
  db: Queryable, spaceId: string, refs: readonly SourcedObjectRef[], options: LineageOptions = {},
): Promise<Map<string, ResolvedObjectSourceLineage | null>> {
  const roots = uniqueRefs(refs);
  const out = new Map<string, ResolvedObjectSourceLineage | null>();
  for (let start = 0; start < roots.length; start += MAX_LINEAGE_ROOTS) {
    for (const [key, found] of await resolveBatch(db, spaceId, roots.slice(start, start + MAX_LINEAGE_ROOTS), options)) out.set(key, found);
  }
  return out;
}

async function resolveBatch(
  db: Queryable, spaceId: string, roots: readonly SourcedObjectRef[], options: LineageOptions,
): Promise<Map<string, ResolvedObjectSourceLineage | null>> {
  const { lineage, overflowed, budgetExceeded } = await resolveLineage(db, spaceId, roots, options);
  if (!overflowed || roots.length === 1) {
    if (budgetExceeded) options.onBudgetExceeded?.();
    return lineage;
  }
  const half = Math.ceil(roots.length / 2);
  return new Map([
    ...await resolveBatch(db, spaceId, roots.slice(0, half), options),
    ...await resolveBatch(db, spaceId, roots.slice(half), options),
  ]);
}

async function resolveLineage(
  db: Queryable, spaceId: string, refs: readonly SourcedObjectRef[], options: LineageOptions,
): Promise<{ lineage: Map<string, ResolvedObjectSourceLineage | null>; overflowed: boolean; budgetExceeded: boolean }> {
  const nodes = new Map<string, LineageNode>();
  let frontier = uniqueRefs(refs);
  let overflowed = false;
  let budgetExceeded = false;
  for (let depth = 0; frontier.length; depth++) {
    const tooMany = nodes.size + frontier.length > MAX_LINEAGE_NODES;
    if (depth >= MAX_LINEAGE_DEPTH || tooMany) {
      budgetExceeded = true;
      overflowed = tooMany;
      for (const ref of frontier) nodes.set(sourcedObjectKey(ref), null);
      break;
    }
    const resolved = await resolveNodes(db, spaceId, frontier, options);
    for (const [key, node] of resolved) nodes.set(key, node);
    frontier = uniqueRefs([...resolved.values()].flatMap(node => node?.deps ?? []))
      .filter(ref => !nodes.has(sourcedObjectKey(ref)));
  }

  const out = new Map<string, ResolvedObjectSourceLineage | null>();
  for (const ref of uniqueRefs(refs)) {
    const connections = new Set<string>(), notes = new Set<string>(), seen = new Set<string>();
    const stack = [ref];
    const reached: SourcedObjectRef[] = [];
    const learningKnowledge = new Set<string>();
    const modelOutputRuns = new Set<string>();
    const materialized = new Set<string>();
    const sourceRecords = new Set<string>();
    const claims = new Set<string>();
    const claimEdges = new Map<string, ClaimEdge[]>();
    const edges = new Map<string, { object: string; item: string }>();
    const internalOrigins = new Map<string, InternalOrigin>();
    const summaryVersions = new Map<string, SummaryVersionDependency>();
    let verifiable = true;
    while (stack.length) {
      const current = stack.pop()!;
      const key = sourcedObjectKey(current);
      if (seen.has(key)) continue;
      seen.add(key);
      reached.push(current);
      const node = nodes.get(key);
      if (!node) { verifiable = false; break; }
      if (node.summaryVersion) summaryVersions.set(key, node.summaryVersion);
      for (const id of node.direct) connections.add(id);
      if (node.internalOrigin) internalOrigins.set(sourcedObjectKey(node.internalOrigin), node.internalOrigin);
      if (node.artifactOrigin) internalOrigins.set(`artifact:${node.artifactOrigin}`, { resource_type: "artifact", id: node.artifactOrigin });
      if (node.modelOutputRun) modelOutputRuns.add(node.modelOutputRun);
      for (const run of node.outputRuns ?? []) modelOutputRuns.add(run);
      if (node.learningKnowledge) learningKnowledge.add(node.learningKnowledge);
      if (node.note) notes.add(key.slice("space_object:".length));
      if (node.sourceRecord) sourceRecords.add(current.id);
      if (node.claim) {
        claims.add(current.id);
        claimEdges.set(current.id, node.claimEdges ?? []);
      }
      if (node.materialized) {
        materialized.add(current.id);
        for (const item of node.materialized) edges.set(`${current.id}\u0000${item}`, { object: current.id, item });
      }
      stack.push(...node.deps);
    }
    out.set(sourcedObjectKey(ref), verifiable ? {
      connections: [...connections].sort(), notes: [...notes].sort(), refs: reached,
      ...(summaryVersions.size ? { summaryVersions: [...summaryVersions.values()] } : {}),
      ...(internalOrigins.size ? { internalOrigins: [...internalOrigins.values()] } : {}),
      ...(learningKnowledge.size ? { learningKnowledge: [...learningKnowledge].sort() } : {}),
      ...(modelOutputRuns.size ? { modelOutputRuns: [...modelOutputRuns].sort() } : {}),
      ...(materialized.size ? { materialized: [...materialized].sort() } : {}),
      ...(sourceRecords.size ? { sourceRecords: [...sourceRecords].sort() } : {}),
      ...(claims.size ? { claims: [...claims].sort(), claimEdges: sortedClaimEdges(claimEdges) } : {}),
      ...(edges.size ? { materializedEdges: [...edges].sort(([x], [y]) => x.localeCompare(y)).map(([, edge]) => edge) } : {}),
    } : null);
  }
  return { lineage: out, overflowed, budgetExceeded };
}

function sortedClaimEdges(byClaim: ReadonlyMap<string, ClaimEdge[]>): ClaimEdges[] {
  return [...byClaim.keys()].sort().map(claim => ({ claim, edges: byClaim.get(claim)! }));
}

/** Every distinct canonical edge set observed for each Claim, by Claim id then edge set, sorted. */
function observedClaimEdges(byClaim: ReadonlyMap<string, ReadonlyMap<string, ClaimEdge[]>>): ClaimEdges[] {
  return [...byClaim.keys()].sort().flatMap(claim => {
    const observed = byClaim.get(claim)!;
    return [...observed.keys()].sort().map(key => ({ claim, edges: observed.get(key)! }));
  });
}

/**
 * The Space objects a resolved lineage visited (its roots included): the objects whose formal materialization links
 * (`source_item_references`) a model-channel walk followed, or would follow once a merge links a first item.
 */
export function lineageSpaceObjects(lineages: Iterable<ObjectSourceLineage | null | undefined>): string[] {
  return [...new Set([...lineages].flatMap(lineage => (lineage as ResolvedObjectSourceLineage | null | undefined)?.refs ?? [])
    .filter(ref => ref.resource_type === "space_object").map(ref => ref.id))].sort();
}

/**
 * Holds `FOR SHARE`, each in id order, the rows a formal merge updates before it links a later Source item to an
 * existing Space object: an academic paper's row (`academic/paperMaterializer.ts`: the item `FOR UPDATE`, the identity
 * locks, this row, then the link), then a materialized document's Source record (`sources/documentMaterializer.ts`: the
 * item `FOR UPDATE`, the document's lock, this row, then the link). A model-channel release or continuation holding
 * them after the Source items it judges sees a merge committed first (under REPEATABLE READ one committed after its
 * snapshot fails this lock with 40001 and the read runs again), and a merge arriving later waits for its commit. An
 * object with neither row (a Note) takes no lock: no merge links an item to it.
 */
export async function holdMaterializedObjects(db: Queryable, spaceId: string, objectIds: readonly string[]): Promise<void> {
  if (!objectIds.length) return;
  const ids = [...new Set(objectIds)].sort();
  await db.query("SELECT object_id FROM academic_papers WHERE space_id=$1 AND object_id=ANY($2::varchar[]) ORDER BY object_id FOR SHARE", [spaceId, ids]);
  await db.query("SELECT object_id FROM sources WHERE space_id=$1 AND object_id=ANY($2::varchar[]) ORDER BY object_id FOR SHARE", [spaceId, ids]);
}

/** The Source items a formal materialization linked to each of these Space objects (`source_item_references`), by object. */
export async function materializedItems(db: Queryable, spaceId: string, objectIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!objectIds.length) return out;
  const { rows } = await db.query<{ object_id: string; item_id: string }>(
    `SELECT reference_object_id AS object_id, source_item_id AS item_id FROM source_item_references
      WHERE space_id=$1 AND reference_object_id=ANY($2::varchar[]) ORDER BY reference_object_id, source_item_id`,
    [spaceId, [...new Set(objectIds)].sort()]);
  for (const row of rows) out.set(row.object_id, [...out.get(row.object_id) ?? [], row.item_id]);
  return out;
}

/** The Source connections whose content each object carries ({@link objectSourceLineage}). */
export async function objectSourceConnections(
  db: Queryable, spaceId: string, refs: readonly SourcedObjectRef[],
): Promise<Map<string, string[] | null>> {
  const lineage = await objectSourceLineage(db, spaceId, refs);
  return new Map([...lineage].map(([key, found]) => [key, found ? found.connections : null]));
}

/**
 * The Source connections of every object's whole lineage together, sorted —
 * what an egress, audience or inheritance gate answers to for text drawn
 * from `refs` (a Note drawn from an Artifact carries the Artifact's Sources,
 * and a Note derived from it carries them too). An object whose lineage
 * cannot be verified is refused (403), never treated as Source-free.
 */
export async function lineageConnectionIds(
  db: Queryable, spaceId: string, refs: readonly SourcedObjectRef[],
): Promise<string[]> {
  const out = new Set<string>();
  for (const found of (await objectSourceConnections(db, spaceId, refs)).values()) {
    if (!found) throw new HttpError(403, "The Source lineage of this material cannot be verified");
    for (const id of found) out.add(id);
  }
  return [...out].sort();
}

/**
 * Per id of one content type (`space_object`, `memory`, `artifact`): its whole
 * lineage's connections, or `null` when it cannot be verified — a caller that
 * filters rows by Source policy drops such a row as restricted.
 */
export async function lineageConnectionsById(
  db: Queryable, spaceId: string, resourceType: string, ids: readonly string[],
): Promise<Map<string, string[] | null>> {
  const found = await objectSourceConnections(db, spaceId, ids.map(id => ({ resource_type: resourceType, id })));
  return new Map(ids.map(id => [id, found.get(`${resourceType}:${id}`) ?? null]));
}

/**
 * The keys of `refs` whose whole Source lineage the person reads now: every
 * connection by its consent (`readableSourceConnectionIds`: live, and the
 * person its owner, a named reader or an admitted admin) and every Note on
 * the way by its own lineage gate. An object whose lineage cannot be
 * verified is not readable. Browser routes and cards share this with the
 * model channel's lineage, so the two never disagree about where a row's
 * text came from.
 */
export async function readableObjectLineage(
  db: Queryable, identity: SpaceUserIdentity, refs: readonly SourcedObjectRef[],
  /** `includeOversight: false`: each internal origin judged as the person alone (`readableInternalOrigins`). */
  options: { includeOversight?: boolean } = {},
): Promise<Set<string>> {
  if (!refs.length) return new Set();
  const lineage = [...await objectSourceLineage(db, identity.spaceId, refs)];
  const readable = await readableLineages(db, identity, lineage.map(([, value]) => value), options);
  return new Set(lineage.filter((_, index) => readable[index]).map(([key]) => key));
}

/**
 * Whether the person reads each lineage already resolved ({@link
 * readableObjectLineage}'s rule), in order; a `null` lineage is not readable.
 */
export async function readableLineages(
  db: Queryable, identity: SpaceUserIdentity, lineages: readonly (ObjectSourceLineage | null)[], options: { includeOversight?: boolean } = {},
): Promise<boolean[]> {
  const found = lineages.filter((value): value is ObjectSourceLineage => !!value);
  const context = { viewerUserId: identity.userId };
  const connections = await readableSourceConnectionIds(db, identity.spaceId, [...new Set(found.flatMap(value => value.connections))], context);
  const notes = await noteCaptureReadableTargets(db, identity.spaceId, "note", [...new Set(found.flatMap(value => value.notes))], context);
  const origins = await readableInternalOrigins(db, identity, found.flatMap(value => value.internalOrigins ?? []), options);
  return lineages.map(value => !!value
    && (value.internalOrigins ?? []).every(ref => origins.has(sourcedObjectKey(ref)))
    && value.connections.every(id => connections.has(id)) && value.notes.every(id => notes.has(id)));
}

/**
 * The Source lineage of a citation list as one row records it (a published
 * Project summary version's `source_refs`, read in the same statement as the
 * text it backs): every connection a citation names and the whole lineage of
 * every object it cites — a Note, Memory entry or Artifact with everything
 * they were derived from. In order; `null` for a list that is not one, a
 * malformed citation, or a cited object whose lineage cannot be verified.
 * Readers, model release and an Artifact's binding judge the version they
 * actually carry by this, never the Project's current publication.
 */
export async function citedSourceLineages(
  db: Queryable, spaceId: string, sourceRefsLists: readonly unknown[],
): Promise<(ObjectSourceLineage | null)[]> {
  const cited = sourceRefsLists.map(publicSummaryCitations);
  const lineage = await objectSourceLineage(db, spaceId, cited.flatMap(citations => citations?.map(citation => citation.ref) ?? []));
  return cited.map(citations => {
    if (!citations) return null;
    const connections = new Set<string>(), notes = new Set<string>();
    const internalOrigins = new Map<string, InternalOrigin>();
    const modelOutputRuns = new Set<string>();
    const sourceRecords = new Set<string>();
    const claims = new Set<string>();
    // Roots past one batch are read by separate statements: one Claim may be read with different edges by each, and
    // last-write-wins would keep only the later read while the union still carries what the earlier one reached.
    const claimEdges = new Map<string, Map<string, ClaimEdge[]>>();
    const summaryVersions = new Map<string, SummaryVersionDependency>();
    const refs: SourcedObjectRef[] = [];
    for (const citation of citations) {
      if (citation.connection) connections.add(citation.connection);
      const found = lineage.get(sourcedObjectKey(citation.ref));
      if (!found) return null;
      refs.push(...found.refs);
      for (const id of found.connections) connections.add(id);
      for (const id of found.notes) notes.add(id);
      for (const id of found.modelOutputRuns ?? []) modelOutputRuns.add(id);
      for (const id of found.sourceRecords ?? []) sourceRecords.add(id);
      for (const id of found.claims ?? []) claims.add(id);
      for (const { claim, edges } of found.claimEdges ?? []) {
        const observed = claimEdges.get(claim) ?? new Map<string, ClaimEdge[]>();
        claimEdges.set(claim, observed.set(JSON.stringify(edges), edges));
      }
      for (const ref of found.internalOrigins ?? []) internalOrigins.set(sourcedObjectKey(ref), ref);
      for (const version of found.summaryVersions ?? []) {
        summaryVersions.set(`${version.projectId}:${version.publicationId}:${version.draftVersion}:${version.storage}`, version);
      }
    }
    const sourceRows = lineageSourceRows(refs);
    const artifacts = lineageArtifacts(refs);
    return { connections: [...connections].sort(), notes: [...notes].sort(),
      ...(sourceRows ? { sourceRows } : {}),
      ...(artifacts.length ? { artifacts } : {}),
      ...(sourceRecords.size ? { sourceRecords: [...sourceRecords].sort() } : {}),
      ...(claims.size ? { claims: [...claims].sort(), claimEdges: observedClaimEdges(claimEdges) } : {}),
      ...(summaryVersions.size ? { summaryVersions: [...summaryVersions.keys()].sort().map(key => summaryVersions.get(key)!) } : {}),
      // By key, not first reach: an edge moved within the same union only reorders the citations' walks.
      ...(internalOrigins.size ? { internalOrigins: [...internalOrigins.keys()].sort().map(key => internalOrigins.get(key)!) } : {}),
      ...(modelOutputRuns.size ? { modelOutputRuns: [...modelOutputRuns].sort() } : {}) };
  });
}

export async function publicSummaryCitationBudgetExceeded(db: Queryable, spaceId: string, refs: unknown): Promise<boolean> {
  const citations = publicSummaryCitations(refs);
  if (!citations) return false;
  let exceeded = false;
  await objectSourceLineage(db, spaceId, citations.map(citation => citation.ref), {
    onBudgetExceeded: () => { exceeded = true; },
  });
  return exceeded;
}

function uniqueRefs(refs: readonly SourcedObjectRef[]): SourcedObjectRef[] {
  return [...new Map(refs.filter(ref => !!ref.id).map(ref => [sourcedObjectKey(ref), ref])).values()];
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? value : null;
const present = (value: unknown) => value !== undefined && value !== null;

/**
 * The proof a Source item annotation's quote was checked on its body (`reader_annotations.body_version_json.proof`):
 * the quote is that body's normalized text at the anchor's range, a whole integer range inside the text
 * (`quoteAtRange`). Taken as stored.
 */
export const ANNOTATION_BODY_PROOF = "quote_range_v2" as const;
/**
 * An earlier build's proof: the quote compared with `slice` of the body at the anchor's range, which truncates a
 * fractional position and clips an end past the text, so a proof could be written for a range that is not the quote's.
 * Never taken as stored: judged again on the version it names (`provenAnnotationBodyVersions`).
 */
export const LEGACY_ANNOTATION_BODY_PROOF = "quote_slice_v1" as const;
const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * The proof stored for a Source item annotation whose quote was checked on the body the Reader actually showed its
 * writer: that body parsed, of the version named (its extracted Artifact, or the extracted snapshot the Reader fell back
 * on, both null for the item's excerpt), and the quote the slice of its normalized text at the anchor's range — a whole
 * range inside the text, whitespace runs compared collapsed as the Reader's selection sends them (`quoteAtRange`).
 * Bound to that quote by its hash, so a later quote never inherits it.
 */
export function annotationBodyProof(version: { artifact_id: string | null; snapshot_id: string | null }, quote: string) {
  return { artifact_id: version.artifact_id, snapshot_id: version.snapshot_id, proof: ANNOTATION_BODY_PROOF, quote_sha256: sha256Hex(quote) };
}

type AnnotationBodyVersion = { artifact_id: string | null; snapshot_id: string | null };

/** A stored proof of `proof` for `quote`, read as its version; null when it is another proof, of another quote, or malformed. */
function storedBodyVersion(value: unknown, quote: unknown, proof: string): AnnotationBodyVersion | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof quote !== "string" || !quote) return null;
  const record = value as Record<string, unknown>;
  if (record.proof !== proof || record.quote_sha256 !== sha256Hex(quote)) return null;
  const id = (field: unknown) => field === null ? null : typeof field === "string" && field ? field : undefined;
  const artifact = id(record.artifact_id);
  const snapshot = id(record.snapshot_id);
  if (artifact === undefined || snapshot === undefined || (snapshot && !artifact)) return null;
  return { artifact_id: artifact, snapshot_id: snapshot };
}

/**
 * A Reader annotation's proven body version as stored (`reader_annotations.body_version_json`) with the current proof
 * (`ANNOTATION_BODY_PROOF`): the extracted Artifact and the snapshot its quote was taken on (both null: the item's
 * excerpt). Null when none was proven for `quote` — no record, a record written before quotes were checked on the body
 * (no `proof`), an earlier build's proof (`LEGACY_ANNOTATION_BODY_PROOF`, judged only by `provenAnnotationBodyVersions`),
 * a proof of another quote — or the record is malformed (a snapshot without its Artifact, an id that is not one).
 */
export function annotationBodyVersionOf(value: unknown, quote: unknown): AnnotationBodyVersion | null {
  return storedBodyVersion(value, quote, ANNOTATION_BODY_PROOF);
}

/** A Source item annotation as `provenAnnotationBodyVersions` judges it: its own row. */
export interface AnnotationProofRow { id: string; document_id: string; quote_text: string | null; anchor_json: unknown; body_version_json: unknown }

/**
 * The proven body version of each Source item annotation (`annotationBodyVersionOf`), by id. An earlier build's proof
 * (`LEGACY_ANNOTATION_BODY_PROOF`) is judged again on the version it names, as the current check judges a new quote: the
 * quote must be the normalized text of that version's body at the annotation's anchor range (`quoteAtRange`: whole
 * integers inside the text, in UTF-16 code units as the range records them) — a body that can be proven to be the one it was checked on: the extracted Artifact the
 * proof names, stored inline as a structured Reader document (an extracted version is written once), and, for a snapshot
 * fallback, that snapshot of the annotation's own item with exactly that Artifact. The item's excerpt names no version
 * and changes in place, and a file-backed body is never read here, so such a proof proves nothing: its annotation is
 * kept for the person's card alone and withheld from the model, as one with no proof is. Null for every annotation
 * whose quote no version proves.
 */
export async function provenAnnotationBodyVersions(
  db: Queryable, spaceId: string, rows: readonly AnnotationProofRow[],
): Promise<Map<string, AnnotationBodyVersion | null>> {
  const proven = new Map<string, AnnotationBodyVersion | null>();
  const legacy: Array<{ row: AnnotationProofRow; version: AnnotationBodyVersion & { artifact_id: string } }> = [];
  for (const row of rows) {
    proven.set(row.id, annotationBodyVersionOf(row.body_version_json, row.quote_text));
    const earlier = proven.get(row.id) ? null : storedBodyVersion(row.body_version_json, row.quote_text, LEGACY_ANNOTATION_BODY_PROOF);
    if (earlier?.artifact_id) legacy.push({ row, version: { ...earlier, artifact_id: earlier.artifact_id } });
  }
  if (!legacy.length) return proven;
  const artifactIds = [...new Set(legacy.map(({ version }) => version.artifact_id))].sort();
  const snapshotIds = [...new Set(legacy.flatMap(({ version }) => version.snapshot_id ? [version.snapshot_id] : []))].sort();
  const bodies = new Map((await db.query<{ id: string; content: string | null; mime_type: string | null }>(
    "SELECT id, content, mime_type FROM artifacts WHERE space_id=$1 AND id=ANY($2::varchar[])", [spaceId, artifactIds],
  )).rows.map(row => [row.id, row]));
  const snapshots = new Map(snapshotIds.length ? (await db.query<{ id: string; source_item_id: string | null; artifact_id: string | null }>(
    "SELECT id, source_item_id, artifact_id FROM source_snapshots WHERE space_id=$1 AND id=ANY($2::varchar[])", [spaceId, snapshotIds],
  )).rows.map(row => [row.id, row]) : []);
  const texts = new Map<string, string | null>();
  const textOf = (artifactId: string) => {
    if (!texts.has(artifactId)) {
      const body = bodies.get(artifactId);
      const structured = body?.content && body.mime_type === "application/json" ? parseStructuredReaderContent(body.content) : null;
      texts.set(artifactId, structured ? normalizeReaderText(structured.plain_text) : null);
    }
    return texts.get(artifactId)!;
  };
  for (const { row, version } of legacy) {
    if (version.snapshot_id) {
      const snapshot = snapshots.get(version.snapshot_id);
      if (snapshot?.source_item_id !== row.document_id || snapshot.artifact_id !== version.artifact_id) continue;
    }
    const range = record(record(row.anchor_json)?.text_range);
    const text = textOf(version.artifact_id);
    // The range in the unit every writer records (`utf16`, as `quoteAtRange` reads it): a range of another or no unit
    // names other offsets and proves nothing.
    if (range?.unit === "utf16" && text !== null && quoteAtRange(text, { start: range.start, end: range.end }, row.quote_text!)) proven.set(row.id, version);
  }
  return proven;
}

/**
 * Interpret the stored origin pair. The SourceItem FK also identifies the
 * origin on older Evidence rows labelled source_item with no object id.
 * Manual evidence and a Reader's own observation keep their existing ACL.
 */
function sourceOrigin(
  { source_object_type: type, source_object_id: id }: { source_object_type: string | null; source_object_id: string | null },
  itemId?: string | null,
  normalized = false,
): { deps: SourcedObjectRef[]; artifactOrigin?: string } | null {
  if (normalized && type !== "artifact" && type !== "activity_record" && type !== "run_event") return null;
  if ((type === null || type === "manual") && id === null) return { deps: [] };
  if (type === "source_item") {
    const origin = id ?? itemId;
    return text(origin) ? { deps: [{ resource_type: "source_item", id: origin! }] } : null;
  }
  if (!type || !text(id)) return null;
  if (type === "reader_annotation") return { deps: [] };
  if (type === "artifact") return { deps: [{ resource_type: "artifact", id: id! }], artifactOrigin: id! };
  if (type === "activity_record" || type === "run_event") return { deps: [{ resource_type: type, id: id! }] };
  return resolveContentResourceType(type) === "space_object" ? { deps: [{ resource_type: "space_object", id: id! }] } : null;
}

/** Resolves one batch of objects, one query per type. */
async function resolveNodes(
  db: Queryable, spaceId: string, refs: readonly SourcedObjectRef[], options: LineageOptions = {},
): Promise<Map<string, LineageNode>> {
  const out = new Map<string, LineageNode>();
  const ids = (type: string) => [...new Set(refs.filter(ref => ref.resource_type === type).map(ref => ref.id))].sort();
  const put = (type: string, id: string, node: LineageNode) => out.set(`${type}:${id}`, node && {
    ...node, direct: [...new Set(node.direct.filter(Boolean))],
  });
  const rowsOf = async <Row extends { id: string }>(type: string, sql: string) => {
    const wanted = ids(type);
    if (!wanted.length) return { wanted, found: new Map<string, Row>() };
    const rows = (await db.query<Row>(sql, [spaceId, wanted])).rows;
    return { wanted, found: new Map(rows.map(row => [row.id, row])) };
  };

  for (const id of ids("source_connection")) put("source_connection", id, { direct: [id], deps: [] });

  // A Reader annotation quotes its document: its lineage is that document's — a research Note's, or a Source item's and
  // that of the body version its quote was taken on (`body_version_json`: the extracted Artifact, with its provenance and
  // reading history, and the snapshot the Reader fell back to). A Source item annotation with no proven version, and an
  // annotation of any other document (a Source snapshot, a research report), cannot be verified.
  const annotations = await rowsOf<AnnotationProofRow & { document_type: string }>("reader_annotation",
    "SELECT id, document_type, document_id, quote_text, anchor_json, body_version_json FROM reader_annotations WHERE space_id=$1 AND id=ANY($2::varchar[])");
  const annotationVersions = await provenAnnotationBodyVersions(db, spaceId, [...annotations.found.values()].filter(row => row.document_type === "source_item"));
  for (const id of annotations.wanted) {
    const row = annotations.found.get(id);
    if (row?.document_type === "research_notebook") {
      put("reader_annotation", id, { direct: [], deps: [{ resource_type: "space_object", id: row.document_id }] });
      continue;
    }
    const version = row?.document_type === "source_item" ? annotationVersions.get(row.id) ?? null : null;
    put("reader_annotation", id, row && version ? { direct: [], deps: [
      { resource_type: "source_item", id: row.document_id },
      ...version.artifact_id ? [{ resource_type: "artifact", id: version.artifact_id }] : [],
      ...version.snapshot_id ? [{ resource_type: "source_snapshot", id: version.snapshot_id }] : [],
    ] } : null);
  }

  // A Source item, snapshot or evidence keeps its lineage after it is deleted: what was copied from it stays copied.
  const items = await rowsOf<{
    id: string; connection_id: string | null; source_object_type: string | null; source_object_id: string | null; normalized: boolean;
  }>("source_item", `SELECT id,connection_id,source_object_type,source_object_id,metadata_json->>'capture_method'='internal' AS normalized
    FROM source_items WHERE space_id=$1 AND id=ANY($2::varchar[])`);
  for (const id of items.wanted) {
    const row = items.found.get(id);
    const origin = row && sourceOrigin(row, null, row.normalized);
    put("source_item", id, row && origin ? {
      ...origin, direct: row.connection_id ? [row.connection_id] : [],
    } : null);
  }

  const activities = await rowsOf<{ id: string; source_run_id: string | null }>("activity_record",
    "SELECT id,source_run_id FROM activity_records WHERE space_id=$1 AND id=ANY($2::varchar[])");
  // A formal daily briefing restates its channel's connection, the post-processing Runs whose decisions it counts and
  // the Artifacts it points at, none of which `source_run_id` names (`dailyBriefingOrigins`); one that cannot be
  // attributed cannot be verified.
  const briefings = await dailyBriefingOrigins(db, spaceId, [...activities.found.keys()]);
  // A Source annotation recovery notice counts one person's items of the connections its writer names, and says why
  // they wait: it carries every one of them (`annotationRecoveryOrigins`); one its writer's record does not attribute
  // whole — an item with no connection among those counted, a connection gone — cannot be verified.
  const recoveries = await annotationRecoveryOrigins(db, spaceId, [...activities.found.keys()]);
  for (const id of activities.wanted) {
    const row = activities.found.get(id);
    const briefing = briefings.get(id);
    const recovery = recoveries.get(id);
    put("activity_record", id, row && briefing !== null && recovery !== null ? {
      direct: [...briefing ? [briefing.connectionId] : [], ...recovery?.connectionIds ?? []],
      deps: (briefing?.artifactIds ?? []).map(artifact => ({ resource_type: "artifact", id: artifact })),
      modelOutputRun: row.source_run_id, internalOrigin: { resource_type: "activity_record", id },
      ...(briefing?.agentRunIds.length ? { outputRuns: briefing.agentRunIds } : {}),
    } : null);
  }

  const events = await rowsOf<{ id: string; run_id: string; artifact_id: string | null; has_context_taint: boolean }>("run_event",
    `SELECT e.id,e.run_id,e.artifact_id,r.has_context_taint FROM run_events e
       JOIN runs r ON r.space_id=e.space_id AND r.id=e.run_id WHERE e.space_id=$1 AND e.id=ANY($2::varchar[])`);
  for (const id of events.wanted) {
    const event = events.found.get(id);
    // A tainted Run's event text has no closed per-event list of inputs.
    put("run_event", id, event && !event.has_context_taint ? {
      direct: [], modelOutputRun: event.run_id, internalOrigin: { resource_type: "run_event", id, runId: event.run_id },
      deps: event.artifact_id ? [{ resource_type: "artifact", id: event.artifact_id }] : [],
      ...(event.artifact_id ? { artifactOrigin: event.artifact_id } : {}),
    } : null);
  }

  const snapshots = await rowsOf<{ id: string; connection_id: string | null; source_item_id: string | null }>("source_snapshot",
    "SELECT id, connection_id, source_item_id FROM source_snapshots WHERE space_id=$1 AND id=ANY($2::varchar[])");
  for (const id of snapshots.wanted) {
    const row = snapshots.found.get(id);
    put("source_snapshot", id, row ? {
      direct: row.connection_id ? [row.connection_id] : [],
      deps: row.source_item_id ? [{ resource_type: "source_item", id: row.source_item_id }] : [],
    } : null);
  }

  const evidence = await rowsOf<{
    id: string; source_item_id: string | null; origin_source_item_id: string | null; source_snapshot_id: string | null;
    source_object_type: string | null; source_object_id: string | null; artifact_id: string | null; extraction_method: string;
    created_by_run_id: string | null;
  }>("extracted_evidence",
    `SELECT id, source_item_id, origin_source_item_id, source_snapshot_id, source_object_type, source_object_id, artifact_id, extraction_method,
            created_by_run_id
       FROM extracted_evidence WHERE space_id=$1 AND id=ANY($2::varchar[])`);
  for (const id of evidence.wanted) {
    const row = evidence.found.get(id);
    const origin = row && sourceOrigin(row, row.source_item_id ?? row.origin_source_item_id, row.extraction_method === "internal_normalization");
    if (!row || !origin) { put("extracted_evidence", id, null); continue; }
    const deps = [...origin.deps];
    for (const item of [row.source_item_id, row.origin_source_item_id]) if (item) deps.push({ resource_type: "source_item", id: item });
    if (row.source_snapshot_id) deps.push({ resource_type: "source_snapshot", id: row.source_snapshot_id });
    if (row.artifact_id) deps.push({ resource_type: "artifact", id: row.artifact_id });
    // Evidence a Run wrote (`created_by_run_id`: Source post-processing's `extract_evidence`, with or without an
    // Artifact beside it) is that Run's output: its text carries what the Run read, as an Artifact's does.
    put("extracted_evidence", id, { ...origin, direct: [], deps, modelOutputRun: row.created_by_run_id });
  }

  const artifacts = await rowsOf<{ id: string; artifact_type: string; metadata_json: unknown; run_id: string | null }>("artifact",
    "SELECT id, artifact_type, metadata_json, run_id FROM artifacts WHERE space_id=$1 AND id=ANY($2::varchar[])");
  if (artifacts.wanted.length) {
    const lineage = await provenanceLineage(db, spaceId, LINEAGE_TARGET.artifact!, artifacts.wanted);
    // The Source items whose raw or Reader document the Artifact is, or whose summary it is (`summary_artifact_id`).
    const copiedFrom = groupBy((await db.query<{ artifact_id: string; item_id: string }>(
      `SELECT wanted.id AS artifact_id, i.id AS item_id
         FROM unnest($2::varchar[]) AS wanted(id)
         JOIN source_items i ON i.space_id=$1 AND wanted.id IN (i.raw_artifact_id, i.extracted_artifact_id, i.summary_artifact_id)`,
      [spaceId, artifacts.wanted],
    )).rows, row => row.artifact_id);
    const stored = groupBy((await db.query<{ artifact_id: string; id: string }>(
      "SELECT artifact_id, id FROM source_snapshots WHERE space_id=$1 AND artifact_id=ANY($2::varchar[])", [spaceId, artifacts.wanted],
    )).rows, row => row.artifact_id);
    const research = await researchOriginLineage(db, spaceId, artifacts.wanted);
    const release = { ...await import("./artifactRelease.js"), contextReportReferences: (await import("./contextReports.js")).contextReportReferences };
    for (const id of artifacts.wanted) {
      const row = artifacts.found.get(id);
      const meta = row ? artifactMetadataLineage(row, release) : null;
      const provenance = lineage.get(id);
      const origin = research.get(id);
      if (!meta || !provenance || origin === null) { put("artifact", id, null); continue; }
      put("artifact", id, {
        modelOutputRun: row!.run_id,
        direct: [...provenance.direct, ...meta.direct, ...origin?.direct ?? []],
        deps: [
          ...provenance.deps,
          ...(copiedFrom.get(id) ?? []).map(link => ({ resource_type: "source_item", id: link.item_id })),
          ...(stored.get(id) ?? []).map(link => ({ resource_type: "source_snapshot", id: link.id })),
          ...meta.deps,
          ...origin?.deps ?? [],
        ],
      });
    }
  }

  // The legacy memory_entries.source_id has no source type (direct writes store a Run id).
  // Only typed provenance can establish an edge to an Activity.
  const memories = await rowsOf<{ id: string }>("memory", "SELECT id FROM memory_entries WHERE space_id=$1 AND id=ANY($2::varchar[])");
  if (memories.wanted.length) {
    const lineage = await provenanceLineage(db, spaceId, LINEAGE_TARGET.memory!, memories.wanted.filter(id => memories.found.has(id)));
    for (const id of memories.wanted) put("memory", id, memories.found.has(id) ? lineage.get(id) ?? null : null);
  }

  for (const type of ["project_brief_version", SUMMARY_BRIEF]) {
    const briefs = await rowsOf<{ id: string; source_refs_json: unknown; summary_citation_bindings_json: unknown }>(type,
      `SELECT id, source_refs_json, summary_citation_bindings_json
         FROM project_brief_versions WHERE space_id=$1 AND id=ANY($2::varchar[])`);
    for (const id of briefs.wanted) {
      const row = briefs.found.get(id);
      const cited = row
        ? projectBriefCitations(row.source_refs_json, row.summary_citation_bindings_json, type === SUMMARY_BRIEF)
        : null;
      put(type, id, cited && {
        direct: cited.flatMap(citation => citation.connection ? [citation.connection] : []),
        deps: cited.map(citation => citation.ref),
      });
    }
  }

  // A Project's published public summary, by its current publication: the
  // connections its citations name and everything the objects it cites (a
  // Memory, an Artifact) carry, read like a Brief's citations. A Project with
  // no publication, or a malformed citation, cannot be verified.
  const summaries = await rowsOf<{ id: string; source_refs_json: unknown }>("project_public_summary",
    "SELECT project_id AS id, source_refs_json FROM project_public_summary_publications WHERE space_id=$1 AND project_id=ANY($2::varchar[])");
  for (const id of summaries.wanted) {
    const row = summaries.found.get(id);
    const cited = row ? publicSummaryCitations(row.source_refs_json) : null;
    put("project_public_summary", id, cited && {
      direct: cited.flatMap(citation => citation.connection ? [citation.connection] : []),
      deps: cited.map(citation => citation.ref),
    });
  }

  // One version of a Project's public summary, named by the publication and
  // draft version an Artifact's binding recorded (`projectSummaryBindings`,
  // a binding written before its citations were): its citations as that
  // version recorded them — the publication while it still is that version,
  // or the draft while it still is (publishing copies the draft at that
  // version; every draft save advances it). A version neither still holds
  // cannot be recovered, and never borrows the current version's citations.
  const versions = [SUMMARY_VERSION, SUMMARY_PUBLICATION].flatMap(type =>
    ids(type).map(id => ({ type, id, ...parseSummaryVersion(id) })));
  if (versions.length) {
    const projects = [...new Set(versions.flatMap(version => version.projectId ? [version.projectId] : []))];
    const published = new Map((await db.query<{ project_id: string; id: string; source_draft_version: number; source_refs_json: unknown; active: boolean }>(
      `SELECT pub.project_id, pub.id, pub.source_draft_version, pub.source_refs_json,
              p.status='active' AND p.deleted_at IS NULL AS active
         FROM project_public_summary_publications pub
         JOIN projects p ON p.space_id=pub.space_id AND p.id=pub.project_id
        WHERE pub.space_id=$1 AND pub.project_id=ANY($2::varchar[])`, [spaceId, projects],
    )).rows.map(row => [row.project_id, row]));
    const legacyProjects = [...new Set(versions.flatMap(version =>
      version.type === SUMMARY_VERSION && version.projectId ? [version.projectId] : []))];
    const drafts = new Map((legacyProjects.length ? (await db.query<{ project_id: string; draft_version: number; source_refs_json: unknown }>(
      `SELECT project_id, draft_version, source_refs_json FROM project_public_summaries
        WHERE space_id=$1 AND project_id=ANY($2::varchar[])`, [spaceId, legacyProjects],
    )).rows : []).map(row => [row.project_id, row]));
    for (const version of versions) {
      const publication = version.projectId ? published.get(version.projectId) : undefined;
      const draft = version.type === SUMMARY_VERSION && version.projectId ? drafts.get(version.projectId) : undefined;
      const matchingPublication = publication && publication.id === version.publicationId
        && Number(publication.source_draft_version) === version.draftVersion
        && (version.type === SUMMARY_VERSION || publication.active) ? publication : undefined;
      const matchingDraft = !matchingPublication && draft && Number(draft.draft_version) === version.draftVersion ? draft : undefined;
      const refs = (matchingPublication ?? matchingDraft)?.source_refs_json;
      const cited = refs === undefined ? null : publicSummaryCitations(refs);
      put(version.type, version.id, cited && version.projectId && version.publicationId && version.draftVersion !== null ? {
        direct: cited.flatMap(citation => citation.connection ? [citation.connection] : []),
        deps: cited.map(citation => citation.ref),
        summaryVersion: { projectId: version.projectId, publicationId: version.publicationId,
          draftVersion: version.draftVersion, storage: matchingPublication ? "publication" : "draft" },
      } : null);
    }
  }

  // A Note link is keyed as an `object_relation` too; it is drawn from no claim or object.
  const relations = await rowsOf<{ id: string; source_claim_id: string | null; source_object_id: string | null }>("object_relation",
    `SELECT id, source_claim_id, source_object_id FROM object_relations WHERE space_id=$1 AND id=ANY($2::varchar[])
     UNION ALL SELECT id, NULL, NULL FROM note_links WHERE space_id=$1 AND id=ANY($2::varchar[])`);
  for (const id of relations.wanted) {
    const row = relations.found.get(id);
    put("object_relation", id, row ? {
      direct: [],
      deps: [row.source_claim_id, row.source_object_id].filter((value): value is string => !!value)
        .map(value => ({ resource_type: "space_object", id: value })),
    } : null);
  }

  const learning = await rowsOf<{ id: string; knowledge_item_id: string }>("learning_item",
    `SELECT li.id,li.knowledge_item_id FROM learning_items li
       JOIN knowledge_items ki ON ki.space_id=li.space_id AND ki.object_id=li.knowledge_item_id
        AND ki.version=li.knowledge_item_version
      WHERE li.space_id=$1 AND li.id=ANY($2::varchar[])`);
  for (const id of learning.wanted) {
    const pinned = learning.found.get(id);
    put("learning_item", id, pinned ? {
      direct: [], learningKnowledge: pinned.knowledge_item_id,
      deps: [{ resource_type: "space_object", id: pinned.knowledge_item_id }],
    } : null);
  }

  const objects = await rowsOf<{ id: string; object_type: string; source_row: string | null; metadata_json: unknown }>("space_object",
    `SELECT so.id, so.object_type, s.object_id AS source_row, s.metadata_json
       FROM space_objects so LEFT JOIN sources s ON s.object_id=so.id AND s.space_id=so.space_id
      WHERE so.space_id=$1 AND so.id=ANY($2::varchar[])`);
  const ofType = (type: string) => objects.wanted.filter(id => objects.found.get(id)?.object_type === type);
  for (const [objectType, target] of Object.entries(LINEAGE_TARGET)) {
    if (objectType === "artifact" || objectType === "memory") continue;
    const wanted = ofType(objectType);
    if (!wanted.length) continue;
    const lineage = await provenanceLineage(db, spaceId, target, wanted);
    for (const id of wanted) {
      const node = lineage.get(id) ?? null;
      put("space_object", id, node && { ...node, ...(objectType === "note" ? { note: true as const } : {}) });
    }
  }
  // A Source object carries the connections its metadata names; a Source without its row or with a malformed record cannot be verified.
  for (const id of ofType("source")) {
    const row = objects.found.get(id)!;
    const node = row.source_row ? sourceMetadataConnections(row.metadata_json) : null;
    put("space_object", id, node && { ...node, sourceRecord: true });
  }
  const claims = ofType("claim");
  if (claims.length) {
    const evidenceRows = groupBy((await db.query<{
      claim_id: string; source_connection_id: string | null; source_object_id: string | null; source_ref_type: string | null; source_ref_id: string | null;
    }>(
      `SELECT claim_id, source_connection_id, source_object_id, source_ref_type, source_ref_id
         FROM claim_sources WHERE space_id=$1 AND claim_id=ANY($2::varchar[])`, [spaceId, claims],
    )).rows, row => row.claim_id);
    for (const id of claims) {
      // Walked in canonical edge order, so neither the edge record nor the nodes it reaches depend on row order.
      const claimEdges = canonicalClaimEdges((evidenceRows.get(id) ?? []).map(row =>
        [row.source_connection_id, row.source_object_id, row.source_ref_type, row.source_ref_id]));
      const node: NonNullable<LineageNode> = { direct: [], deps: [], claim: true, claimEdges };
      let verifiable = true;
      for (const [connection, object, refType, refId] of claimEdges) {
        if (connection) node.direct.push(connection);
        if (object) node.deps.push({ resource_type: "space_object", id: object });
        if (!refType && !refId) continue;
        if (!refType || !refId) verifiable = false;
        else if (CLAIM_REF_LINEAGE_TYPES.has(refType)) node.deps.push({ resource_type: refType, id: refId });
        else if (!CLAIM_REF_DOMAIN_TYPES.has(refType)) verifiable = false;
      }
      put("space_object", id, verifiable ? node : null);
    }
  }
  for (const id of objects.wanted) if (!out.has(`space_object:${id}`)) put("space_object", id, objects.found.has(id) ? { direct: [], deps: [] } : null);
  // On the model channel, a Space object a formal Source materialization wrote carries every Source item linked to it,
  // each walked with its own lineage within this resolution's bounds: the fields those items filled are released only
  // as their connections are. An object that cannot be verified stays so.
  if (options.materialized && objects.wanted.length) {
    for (const [id, items] of await materializedItems(db, spaceId, objects.wanted)) {
      const node = out.get(`space_object:${id}`);
      if (node) out.set(`space_object:${id}`, { ...node, materialized: items, deps: [...node.deps, ...items.map(item => ({ resource_type: "source_item", id: item }))] });
    }
  }

  if (ids(SUMMARY_PROPOSAL).length) {
    const { isSourceDecisionProposalSql } = await import("./proposalReportRelease.js");
    const copied = await rowsOf<{ id: string }>(SUMMARY_PROPOSAL,
      `SELECT p.id FROM proposals p WHERE p.space_id=$1 AND p.id=ANY($2::varchar[]) AND ${isSourceDecisionProposalSql("p")}`);
    for (const id of copied.wanted) {
      put(SUMMARY_PROPOSAL, id, copied.found.has(id) ? null : { direct: [], deps: [] });
    }
  }

  // Every other type is domain-owned when it is declared so; an unknown type cannot be verified.
  for (const ref of refs) {
    if (!out.has(sourcedObjectKey(ref))) out.set(sourcedObjectKey(ref), DOMAIN_OWNED_TYPES.has(ref.resource_type) ? { direct: [], deps: [] } : null);
  }
  return out;
}

function groupBy<Row>(rows: readonly Row[], key: (row: Row) => string): Map<string, Row[]> {
  const out = new Map<string, Row[]>();
  for (const row of rows) out.set(key(row), [...out.get(key(row)) ?? [], row]);
  return out;
}

/** A list of ids at a metadata key: `[]` when absent, `null` when present but not a list of ids. */
function idList(value: unknown): string[] | null {
  if (!present(value)) return [];
  return Array.isArray(value) && value.every(entry => !!text(entry)) ? value as string[] : null;
}

/**
 * The lineage each target's `provenance_links` record: every entry is an
 * edge to the record or object it was derived from (`PROVENANCE_EDGE`), its
 * pinned connections (`source_connection_ids`) are carried as they were
 * pinned, and a Note's captured Reader document (`reader_artifact_id`) is
 * the Artifact it was copied from. An entry of an unknown type, without a
 * source id, or with a malformed pin or Reader reference cannot be verified;
 * an edge to a record that no longer exists resolves as that record does
 * (unverifiable), never as "no Source".
 */
async function provenanceLineage(
  db: Queryable, spaceId: string, targetType: string, targetIds: readonly string[],
): Promise<Map<string, { direct: string[]; deps: SourcedObjectRef[] } | null>> {
  const out = new Map<string, { direct: string[]; deps: SourcedObjectRef[] } | null>(targetIds.map(id => [id, { direct: [], deps: [] }]));
  if (!targetIds.length) return out;
  const rows = (await db.query<{ target_id: string; source_type: string; source_id: string | null; evidence_json: unknown }>(
    `SELECT target_id, source_type, source_id, evidence_json FROM provenance_links
      WHERE space_id=$1 AND target_type=$2 AND target_id=ANY($3::varchar[])`,
    [spaceId, targetType, [...targetIds]],
  )).rows;
  for (const row of rows) {
    const node = out.get(row.target_id);
    if (!node) continue;
    const edge = ownType(PROVENANCE_EDGE, row.source_type);
    const evidence = present(row.evidence_json) ? record(row.evidence_json) : {};
    const pinned = evidence ? idList(evidence[SOURCE_LINEAGE_PINNED_CONNECTIONS_KEY]) : null;
    const reader = evidence?.[SOURCE_LINEAGE_READER_ARTIFACT_KEY];
    if (edge === undefined || !text(row.source_id) || !evidence || !pinned || (present(reader) && !text(reader))) {
      out.set(row.target_id, null);
      continue;
    }
    if (edge) node.deps.push({ resource_type: edge, id: row.source_id! });
    node.direct.push(...pinned);
    if (present(reader)) node.deps.push({ resource_type: "artifact", id: reader as string });
  }
  return out;
}

/** A Source object's connections from its metadata, or `null` when the record or its connection fields are malformed. */
function sourceMetadataConnections(value: unknown): { direct: string[]; deps: SourcedObjectRef[] } | null {
  if (!present(value)) return { direct: [], deps: [] };
  const metadata = record(value);
  if (!metadata) return null;
  const single = metadata.source_connection_id;
  const many = idList(metadata.source_connection_ids);
  if ((present(single) && !text(single)) || !many) return null;
  return { direct: [...(present(single) ? [single as string] : []), ...many], deps: [] };
}

/**
 * A lineage-internal reference to one version of a Project's public summary
 * (`projectId:publicationId:draftVersion`), resolved by `resolveNodes`.
 */
const SUMMARY_VERSION = "project_public_summary_version";
const SUMMARY_PUBLICATION = "project_public_summary_publication";
const UNBOUND_SUMMARY = "project_public_summary_unbound";

// Public summaries cannot carry copied Source review text, even when a particular reader may open the Proposal.
const SUMMARY_PROPOSAL = "project_public_summary_proposal";
const SUMMARY_BRIEF = "project_public_summary_brief";
const INTERNAL_SUMMARY_CITATION_TYPES = new Set([
  SUMMARY_PUBLICATION, SUMMARY_VERSION, UNBOUND_SUMMARY, SUMMARY_PROPOSAL, SUMMARY_BRIEF,
]);

function publicSummaryCitationRef(ref: SourcedObjectRef): SourcedObjectRef {
  if (ref.resource_type === "proposal") return { resource_type: SUMMARY_PROPOSAL, id: ref.id };
  if (ref.resource_type === "project_brief_version") return { resource_type: SUMMARY_BRIEF, id: ref.id };
  if (ref.resource_type === "project_public_summary") return { resource_type: UNBOUND_SUMMARY, id: ref.id };
  return ref;
}

export function publicSummaryCitations(value: unknown): BriefCitation[] | null {
  const citations = briefCitations(value);
  if (!citations || !Array.isArray(value)) return null;
  return citations.map((citation, index) => {
    const ref = citation.ref;
    const entry = record(value[index]);
    const publicationId = text(entry?.publication_id);
    const version = entry?.source_draft_version;
    if (ref.resource_type === "project_public_summary" && publicationId && typeof version === "number"
      && Number.isSafeInteger(version) && version > 0 && !ref.id.includes(":") && !publicationId.includes(":")) {
      return { ...citation, ref: summaryPublicationRef(ref.id, publicationId, version) };
    }
    return { ...citation, ref: publicSummaryCitationRef(ref) };
  });
}

/** Brief bindings come from the dedicated server column. Historical author JSON is only a citation. */
export function projectBriefCitations(value: unknown, bindingsJson: unknown = [], forPublicSummary = false): BriefCitation[] | null {
  const citations = briefCitations(value);
  const bindings = ProjectSummaryCitationVersionsSchema.safeParse(bindingsJson);
  if (!citations || !bindings.success) return null;
  const byProject = new Map(bindings.data.map(binding => [binding.project_id, binding]));
  return citations.map(citation => {
    const ref = citation.ref;
    if (ref.resource_type === "project_public_summary") {
      const binding = byProject.get(ref.id);
      return { ...citation, ref: binding
        ? summaryPublicationRef(ref.id, binding.publication_id, binding.source_draft_version)
        : publicSummaryCitationRef(ref) };
    }
    return forPublicSummary ? { ...citation, ref: publicSummaryCitationRef(ref) } : citation;
  });
}

function summaryPublicationRef(projectId: string, publicationId: string, version: number): SourcedObjectRef {
  return { resource_type: SUMMARY_PUBLICATION, id: `${projectId}:${publicationId}:${version}` };
}

function parseSummaryVersion(id: string): { projectId: string | null; publicationId: string | null; draftVersion: number | null } {
  const [projectId, publicationId, version, ...rest] = id.split(":");
  const draftVersion = Number(version);
  return rest.length || !projectId || !publicationId || !Number.isSafeInteger(draftVersion) || draftVersion < 1
    ? { projectId: null, publicationId: null, draftVersion: null }
    : { projectId, publicationId, draftVersion };
}

/**
 * The Project summaries a Source post-processing Artifact was written with
 * (`project_summary_bindings`: each Project's publication version and that
 * version's lineage then), by Project id: the connections the binding
 * recorded, and, read again now, the Notes on the way and the objects the
 * version cites. A binding written before its cited objects were recorded
 * (no `cited_refs`) carries the citations of the version it names
 * (`publication_id`, `source_draft_version`) as far as they can still be
 * recovered (`SUMMARY_VERSION`), never the Project's current publication: a
 * later version that dropped a citation must not release text the bound
 * version wrote from it. A binding with no publication carried no summary.
 * Absent is none; `null` when the list or an entry is malformed.
 */
function projectSummaryBindings(value: unknown): Map<string, { direct: string[]; deps: SourcedObjectRef[] }> | null {
  const out = new Map<string, { direct: string[]; deps: SourcedObjectRef[] }>();
  if (!present(value)) return out;
  if (!Array.isArray(value)) return null;
  for (const entry of value) {
    const binding = record(entry);
    const connections = idList(binding?.source_connection_ids);
    const notes = idList(binding?.source_note_ids);
    if (!binding || !text(binding.project_id) || !connections || !present(binding.source_connection_ids) || !notes) return null;
    const projectId = binding.project_id as string;
    const deps: SourcedObjectRef[] = notes.map(id => ({ resource_type: "space_object", id }));
    if (!present(binding.cited_refs)) {
      if (binding.publication_id === null) { out.set(projectId, { direct: connections, deps }); continue; }
      const version = binding.source_draft_version;
      if (!text(binding.publication_id) || (binding.publication_id as string).includes(":")
        || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return null;
      deps.push({ resource_type: SUMMARY_VERSION, id: `${projectId}:${binding.publication_id}:${version}` });
    } else {
      if (!Array.isArray(binding.cited_refs)) return null;
      for (const cited of binding.cited_refs) {
        const ref = record(cited);
        if (!ref || !text(ref.resource_type) || !text(ref.id)) return null;
        deps.push(publicSummaryCitationRef({ resource_type: ref.resource_type as string, id: ref.id as string }));
      }
    }
    out.set(projectId, { direct: connections, deps });
  }
  return out;
}

/** One citation of a Brief version: the object it names (by canonical type) and the connection it came through. */
export interface BriefCitation { ref: SourcedObjectRef; connection: string | null }

/**
 * A Brief version's `source_refs`, each naming one object by type and id
 * (`source_type`/`source_id`, or `type`/`id` as an import records it) and
 * optionally the Source connection it came through. `null` when the list is
 * not a list, or a citation names no object or a malformed connection: such
 * a Brief cannot be attributed. The Brief's lineage, its person reads and
 * its model pointers all read citations through this one function.
 */
export function briefCitations(value: unknown): BriefCitation[] | null {
  if (!Array.isArray(value)) return null;
  const out: BriefCitation[] = [];
  for (const entry of value) {
    const ref = record(entry);
    if (!ref) return null;
    const type = text(ref.source_type) ?? text(ref.type);
    const id = text(ref.source_id) ?? text(ref.id);
    const connection = ref.source_connection_id;
    // These nodes are manufactured by trusted lineage readers, not supplied as citations.
    if (!type || !id || INTERNAL_SUMMARY_CITATION_TYPES.has(type) || (present(connection) && !text(connection))) return null;
    out.push({ ref: { resource_type: resolveContentResourceType(type) ?? type, id }, connection: present(connection) ? connection as string : null });
  }
  return out;
}

/**
 * The Sources a research report Artifact was produced from: the research
 * Operation that produced it (`researchArtifactOriginSql`: its report,
 * synthesis or execution Run, or its recorded Artifacts) names the Source
 * items it read (`progress_json.source_item_ids`) and the channels it was
 * scoped to (`research_call_json.scope.source_channel_ids`,
 * `progress_json.channel_ids`), each carrying its connection; and every
 * Source item and evidence row its persisted reports cite
 * (`researchReportSources`, as the Research result egress reads them — an
 * evidence row walked with its own lineage, so a citation naming only an
 * `evidence_id` carries the Source of its item or snapshot). `undefined`
 * for an Artifact no research Operation produced; `null` when a list is
 * malformed or a channel is gone.
 */
async function researchOriginLineage(
  db: Queryable, spaceId: string, artifactIds: readonly string[],
): Promise<Map<string, { direct: string[]; deps: SourcedObjectRef[] } | null>> {
  const { researchArtifactOriginSql } = await import("../projectResearch/researchArtifactAccess.js");
  const { researchInputLineageRefs } = await import("../projectResearch/researchInputLineage.js");
  const { researchReportSources } = await import("../projectResearch/researchReportSources.js");
  const rows = (await db.query<{ artifact_id: string; operation_id: string; item_ids: unknown; scope_channels: unknown; channels: unknown; call: unknown }>(
    `SELECT a.id AS artifact_id, op.id AS operation_id, op.progress_json->'source_item_ids' AS item_ids,
            op.research_call_json->'scope'->'source_channel_ids' AS scope_channels, op.progress_json->'channel_ids' AS channels,
            op.research_call_json AS call
       FROM artifacts a
       JOIN project_operations op ON op.research_call_json IS NOT NULL AND ${researchArtifactOriginSql("a", "op")}
      WHERE a.space_id=$1 AND a.id=ANY($2::varchar[])`,
    [spaceId, [...artifactIds]],
  )).rows;
  const out = new Map<string, { direct: string[]; deps: SourcedObjectRef[] } | null>();
  const channelsOf = new Map<string, string[]>();
  const tasksOf = new Map<string, string[]>();
  const cited = await researchReportSources(db, spaceId, rows.map(row => row.operation_id));
  for (const row of rows) {
    const items = idList(row.item_ids), scoped = idList(row.scope_channels), channels = idList(row.channels);
    const inputs = researchInputLineageRefs(row.call);
    if (out.get(row.artifact_id) === null) continue;
    if (!items || !scoped || !channels || !inputs) { out.set(row.artifact_id, null); continue; }
    const node = out.get(row.artifact_id) ?? { direct: [], deps: [] };
    node.deps.push(...items.map(id => ({ resource_type: "source_item", id })));
    // What its persisted reports cite: each Source item, and each evidence row with its own lineage (its item, origin
    // item, snapshot and Artifact).
    const reported = cited.get(row.operation_id);
    node.deps.push(...(reported?.items ?? []).map(id => ({ resource_type: "source_item", id })),
      ...(reported?.evidence ?? []).map(id => ({ resource_type: "extracted_evidence", id })));
    // The call's inputs, as the Research result egress reads them (`researchInputLineageRefs`): each input Note, Thread
    // and Artifact walked with its own lineage (an input Artifact's own research inputs too), each input Task's
    // provenance Sources below.
    node.deps.push(...inputs.lineage);
    if (inputs.tasks.length) tasksOf.set(row.artifact_id, [...tasksOf.get(row.artifact_id) ?? [], ...inputs.tasks]);
    channelsOf.set(row.artifact_id, [...channelsOf.get(row.artifact_id) ?? [], ...scoped, ...channels]);
    out.set(row.artifact_id, node);
  }
  const channelIds = [...new Set([...channelsOf.values()].flat())];
  const connections = channelIds.length ? new Map((await db.query<{ id: string; source_connection_id: string }>(
    "SELECT id, source_connection_id FROM source_channels WHERE space_id=$1 AND id=ANY($2::varchar[])", [spaceId, channelIds],
  )).rows.map(row => [row.id, row.source_connection_id])) : new Map<string, string>();
  for (const [artifactId, channels] of channelsOf) {
    const node = out.get(artifactId);
    if (!node) continue;
    if (channels.some(id => !connections.has(id))) { out.set(artifactId, null); continue; }
    node.direct.push(...channels.map(id => connections.get(id)!));
  }
  const taskIds = [...new Set([...tasksOf.values()].flat())];
  if (taskIds.length) {
    const { loadSourceConnectionIdsForTargets } = await import("./sourcePolicy.js");
    const taskSources = await loadSourceConnectionIdsForTargets(db, spaceId, "task", taskIds);
    for (const [artifactId, tasks] of tasksOf) {
      const node = out.get(artifactId);
      if (node) node.direct.push(...tasks.flatMap(task => [...taskSources.get(task) ?? []]));
    }
  }
  return out;
}

type ArtifactRelease = Pick<typeof import("./artifactRelease.js"), "retrievalContributingRefs" | "releaseGatedArtifactType" | "contextReportLineageRefs">
  & Pick<typeof import("./contextReports.js"), "contextReportReferences">;

/**
 * The Sources an Artifact's canonical metadata names (its own
 * `source_connection_id(s)` among them), or `null` when a
 * lineage record is malformed or the Artifact is release-gated without a
 * closed ref list here (an Ask Space session, a cross-Space summary): its
 * origin cannot be verified. A Source post-processing
 * summary names the item it summarizes (`source_item_id`), every item and
 * evidence row of its batch (`input_item_ids`, `input_evidence_ids`) and the
 * retrieval context it was written with (`retrieval_context_refs`); a
 * Project summary in that context carries the connections of the version the
 * writer bound (`project_summary_bindings`), or, unbound, its current one.
 * A stored context report (a maintenance report, a claim candidate packet)
 * carries every object its body names, as its own release closure rechecks
 * them (`contextReportLineageRefs`); one that closure cannot check is
 * unverifiable here too.
 */
function artifactMetadataLineage(
  row: { id: string; artifact_type: string; metadata_json: unknown }, release: ArtifactRelease,
): { direct: string[]; deps: SourcedObjectRef[] } | null {
  if (present(row.metadata_json) && !record(row.metadata_json)) return null;
  const metadata = record(row.metadata_json) ?? {};
  const direct: string[] = [], deps: SourcedObjectRef[] = [];
  // The Sources the Artifact names itself (an Evidence Matrix, a research
  // write-up): `source_connection_id` and `source_connection_ids`.
  const named = sourceMetadataConnections(metadata);
  if (!named) return null;
  direct.push(...named.direct);
  if (present(metadata.deep_read)) {
    const deep = record(metadata.deep_read);
    if (!deep) return null;
    if (present(deep.following)) {
      const following = record(deep.following);
      if (!following || !text(following.connection_id)) return null;
      direct.push(following.connection_id as string);
    }
    if (present(deep.original)) {
      const original = record(deep.original);
      if (!original || !text(original.snapshot_id)) return null;
      deps.push({ resource_type: "source_snapshot", id: original.snapshot_id as string });
    }
  }
  if (present(metadata.reading_history_refs)) {
    if (!Array.isArray(metadata.reading_history_refs)) return null;
    for (const entry of metadata.reading_history_refs) {
      const ref = record(entry);
      if (!ref || !text(ref.item_id)) return null;
      deps.push({ resource_type: "source_item", id: ref.item_id as string });
      for (const [key, type] of [["snapshot_id", "source_snapshot"], ["artifact_id", "artifact"]] as const) {
        if (!present(ref[key])) continue;
        if (!text(ref[key])) return null;
        deps.push({ resource_type: type, id: ref[key] as string });
      }
    }
  }
  if (present(metadata.source_item_id)) {
    if (!text(metadata.source_item_id)) return null;
    deps.push({ resource_type: "source_item", id: metadata.source_item_id as string });
  }
  for (const [key, type] of [["input_item_ids", "source_item"], ["input_evidence_ids", "extracted_evidence"]] as const) {
    const listed = idList(metadata[key]);
    if (!listed) return null;
    deps.push(...listed.map(id => ({ resource_type: type, id })));
  }
  const context = idList(metadata.retrieval_context_refs);
  const bindings = projectSummaryBindings(metadata.project_summary_bindings);
  if (!context || !bindings) return null;
  for (const key of context) {
    const [, objectType, ...rest] = key.split(":");
    const id = rest.join(":");
    const type = objectType ? ownType(RETRIEVAL_REF_CONTENT_TYPE, objectType) : undefined;
    if (!id || !type) return null;
    if (type === "project_public_summary") {
      // A later publication cannot establish what an unbound Artifact used.
      const bound = bindings.get(id);
      if (!bound) return null;
      direct.push(...bound.direct);
      deps.push(...bound.deps);
    } else deps.push({ resource_type: type, id });
  }
  if (RETRIEVAL_REF_ARTIFACT_TYPES.has(row.artifact_type)) {
    const { refs, malformed } = release.retrievalContributingRefs(metadata);
    if (malformed) return null;
    for (const ref of refs) {
      const type = ownType(RETRIEVAL_REF_CONTENT_TYPE, ref.object_type);
      if (!type) return null;
      if (type === "project_public_summary") {
        if (ref.publication_id === undefined || ref.source_draft_version === undefined) return null;
        deps.push({ resource_type: SUMMARY_PUBLICATION, id: `${ref.object_id}:${ref.publication_id}:${ref.source_draft_version}` });
        continue;
      }
      deps.push({ resource_type: type, id: ref.object_id });
    }
  } else if (release.releaseGatedArtifactType(row.artifact_type)) {
    const named = release.contextReportLineageRefs(row, release.contextReportReferences);
    if (!named) return null;
    deps.push(...named);
  }
  return { direct, deps };
}
