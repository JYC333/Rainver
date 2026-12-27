import { grantGenerationSql, itemGenerationSql } from "../access/contentGenerationSql.js";
import { noteAgentReadableIds } from "../access/noteAgentPrivacy.js";
import { pluginRoleRootGrants } from "../agentRoles/rolePointer.js";
import { readableProjectFolders } from "../projectFolders/releaseGate.js";
import { readableRoomConversationRoots } from "../rooms/releaseGate.js";
import { readableDirectSessionRoots } from "../sessions/releaseGate.js";
import { readableReaderDiscussionRoots } from "../reader/discussionReleaseGate.js";
import { taskReadHolds, type TaskHold } from "../tasks/releaseGate.js";
import { readableCalendarEventIds } from "../calendar/releaseGate.js";
import { pluginOfAgentRole } from "../plugins/agentRoleAdmission.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import type { ServerConfig } from "../../config.js";
import { domainRunLevel, type AgentRunRecord, type RunRecord } from "../runs/repository.js";
import { domainRunProviders } from "../runs/runAccessProjection.js";
import { holdMaterializedObjects, lineageSpaceObjects, objectSourceLineage, sourcedObjectKey, type ObjectSourceLineage, type ResolvedObjectSourceLineage, type SourcedObjectRef } from "../retrieval/objectLineageRead.js";
import { canAccessProject } from "../memory/projectAccess.js";
import { lockReaderProjectMembers, lockReaderRooms, readableProjectIds } from "../access/readerAuthority.js";
import {
  projectSourceItemLinkReadableClause, sourceItemFullContentReadClause, sourceItemReadableClause, sourceItemReaderBodyReadClause,
  sourceSnapshotFullReadClause,
} from "../sources/sourceItemAccess.js";
import { contentAccessLevelSql, contentReadSql, runReadSql } from "../access/contentAccessSql.js";
import { artifactReadLevel } from "../artifacts/repository.js";
import { researchInputGenerations, researchSourceHolds, type ResearchSourceHolds } from "../projectResearch/researchModelPins.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { guardTransactionCommit } from "../../db/tx.js";
import type { DeliveredSourceGate } from "../systemActions/personReadEntry.js";
import { lineagesRelease } from "../retrieval/lineageRelease.js";
import { postProcessingRuns } from "../runs/postProcessingWriters.js";
import { dailyBriefingOrigins } from "../sources/postProcessing/briefingOrigins.js";
import type { RetrievalEgressDestination } from "../retrieval/egress/egressPolicy.js";
import { readableInternalOrigins, type InternalOrigin } from "../sources/internalOriginAccess.js";
import { classifyRoutedRunDestination, classifyRunDestination, holdProviderRoutes, loadRunProvider, type RunDestinationProvider } from "../runtimeContext/runDestination.js";
import { providerProxyLeases, type ProviderProxyLeaseRegistry } from "../providers/proxy/lease.js";
import { providerNetworkBinding } from "../networkProfiles/repository.js";
import type { SourceRelease, WithheldReason } from "./personalAccountDelivery.js";
import {
  OWN_CONTENT_ROOT_TABLES, directContentRootGrants, internalOriginGenerations, isDirectContentRootType,
  lockInternalOrigins, lockOwnGated, originsGeneration,
} from "./directContentRoots.js";
import { relationRootGrants } from "./relationRoots.js";
import { readableTaskInquiryLinks, taskInquiryLinkKey, type TaskInquiryLink } from "../inquiry/taskLinkReleaseGate.js";
import { isRecord } from "../routeUtils/values.js";

/**
 * What one Space's released rows carried into a model context, beyond the
 * Space itself: the Source lineage of every row released (`objectSourceLineage`:
 * each connection by its grant generation, `source_connections.access_revision`,
 * and the Notes, normalized origins, Learning anchors and producing Runs on the
 * way), the roots actually delivered (the objects the released rows carry,
 * a Project's Source item link among them, a Source item or link with the gate
 * and body level it was delivered under) and each model destination it was
 * released to. A retained context is continued only while all of it is
 * released again to the same person and Agent and the destination now
 * (`sourceDependenciesHeld`), each connection still at the revision it was
 * released under, each root's current lineage released too and each
 * delivered root still passing the read gate it was delivered under, at its level.
 */
export interface SourceDependencies {
  connections: Record<string, number>;
  notes: string[];
  internalOrigins: InternalOrigin[];
  learningKnowledge: string[];
  modelOutputRuns: string[];
  /** The delivered objects whose content the rows carried, by canonical type. */
  roots: DeliveredRoot[];
  destinations: RetrievalEgressDestination[];
  /** Bare roots that predate Relations' and Academic's own gates and may have carried their bodies or names. */
  unpinnedRelationRoots?: DeliveredRoot[];
  /**
   * Roots of a record written before each Source item a formal materialization linked to a delivered object was pinned
   * through its own gate (before version 19): continued only while none of their current lineages walks such a link.
   */
  unpinnedMaterializationRoots?: DeliveredRoot[];
  /**
   * From version 21: each formal materialization link the lineage walk of a delivered root followed when that root was
   * released, recorded for that root (`MaterializedEdgePin`): a continuation judges each carried root's current walk
   * against the links pinned for it alone, never another root's.
   */
  materializedEdges?: MaterializedEdgePin[];
  /**
   * From version 24: each Task a delivered row was served through or gave the content of (`ReadPointer.gateLevel`), at
   * the level its read needed and the reader's grant generation then (`TaskGate`): a continuation judges each again
   * through the Task's own read gate (`taskReadHolds`), so a Task's grant revoked, re-granted or reduced below that
   * level stops it, while its Space and Projects stay readable.
   */
  taskGates?: TaskGate[];
  /**
   * From version 25: each Task–Inquiry Thread link a delivered row was (`SourceRelease`'s `link`), with the generation of
   * the reader's hold on its Thread then (`TaskInquiryLinkPin`): a continuation judges the whole link again as the
   * browser serves it (`readableTaskInquiryLinks`: still recorded, both ends live and read in full, the Project
   * readable) and the Thread at the same generation, so a link removed, a Thread revoked, demoted, re-granted or deleted
   * stops it. Its Task is pinned in full beside it (`taskGates`).
   */
  taskInquiryLinks?: TaskInquiryLinkPin[];
  /**
   * A record written before version 21, which may hold an Activity given through oversight with the fields it named:
   * continued only while no trusted receipt of such a read is among the Runs it was gathered from
   * (`legacyActivityReadsDelivered`). Kept through any later merge.
   */
  uncheckedOverseenActivity?: true;
}

/**
 * One formal materialization link (`materializedEdges`: the object, the Source item linked to it) that the lineage walk of
 * one delivered root (`root`, its `sourcedObjectKey`) followed when that root was released, with the level the row gave
 * the root at — the level at which the linked item was judged and pinned through its own gate (`MATERIALIZED_GATE`).
 */
export interface MaterializedEdgePin {
  root: string;
  object: string;
  item: string;
  level: "full" | "summary";
}

/**
 * A Task a delivered row was served through (a Plan's source Task, a Task's Runs and work history, a Task its events
 * name) or gave the content of (`tasks.get`, a Board's cards): the level the read needed it at — the pointer's
 * `gateLevel`, or for a Task whose content the row gave, the level the reader held then — and the generation of the
 * reader's own grant on it then (`TaskHold`).
 */
export interface TaskGate { id: string; level: "full" | "summary"; generation: string }

/**
 * A Task–Inquiry Thread link a delivered row was or carried (`taskInquiryLinks`): its Task and Thread, and its
 * generation then — the reader's full hold on that Thread through its own formal gate (`directContentRootGrants`) and
 * the link's own record (`task_entity_links` row), so a link removed and made again is a different one.
 */
export interface TaskInquiryLinkPin { task: string; thread: string; generation: string }

const linkPinKey = (pin: TaskInquiryLinkPin) => `task-inquiry-link|${pin.task}|${pin.thread}|${pin.generation}`;
const sortedLinkPins = (pins: Iterable<TaskInquiryLinkPin>) => [...new Map([...pins]
  .map(({ task, thread, generation }) => [linkPinKey({ task, thread, generation }), { task, thread, generation }])).entries()]
  .sort(([x], [y]) => x.localeCompare(y)).map(([, pin]) => pin);

/**
 * The links of these the reader reads whole now (`readableTaskInquiryLinks`), each with its generation — the reader's
 * full hold on its Thread through the Thread's own formal gate (`directContentRootGrants`) and the link's own record —
 * by `taskInquiryLinkKey`. With
 * `lock`, each Thread and the reader's grant rows on it are held `FOR SHARE` first, then the link rows, each judged in a
 * later statement — after the Tasks (`taskReadHolds`), so a Thread's access writer (which takes its object, then its
 * grants) and a link writer (its Project, its Thread's problem record, the Task, then the link) never wait for a reader
 * that waits for them.
 */
async function taskInquiryLinksHeld(
  db: Queryable, spaceId: string, userId: string, links: readonly TaskInquiryLink[], lock: boolean,
): Promise<Map<string, string>> {
  if (!links.length) return new Map();
  const threads = await directContentRootGrants(db, spaceId, userId, "space_object", sortedUnique(links.map(link => link.thread)), lock);
  const readable = await readableTaskInquiryLinks(db, spaceId, userId, links, { lock });
  // The link's own record, read after the lock above held it: removed and made again, it is another link.
  const records = new Map((await db.query<{ task: string; thread: string; ids: string }>(
    `SELECT link.task_id AS task, link.entity_id AS thread, string_agg(link.id, ',' ORDER BY link.id) AS ids
       FROM task_entity_links link
       JOIN jsonb_to_recordset($2::jsonb) AS wanted(task text, thread text) ON link.task_id=wanted.task AND link.entity_id=wanted.thread
      WHERE link.space_id=$1 AND link.entity_type='inquiry_thread'
      GROUP BY link.task_id, link.entity_id`,
    [spaceId, JSON.stringify(links.map(({ task, thread }) => ({ task, thread })))],
  )).rows.map(row => [taskInquiryLinkKey(row), row.ids]));
  const held = new Map<string, string>();
  for (const link of links) {
    const thread = threads.get(link.thread);
    const record = records.get(taskInquiryLinkKey(link));
    if (thread?.level === "full" && record && readable.has(taskInquiryLinkKey(link))) held.set(taskInquiryLinkKey(link), `${thread.generation}|link:${record}`);
  }
  return held;
}

const taskGateKey = (gate: TaskGate) => `task-gate|${gate.id}|${gate.level}|${gate.generation}`;
const sortedTaskGates = (gates: Iterable<TaskGate>) => [...new Map([...gates]
  .map(({ id, level, generation }) => [taskGateKey({ id, level, generation }), { id, level, generation }])).entries()]
  .sort(([x], [y]) => x.localeCompare(y)).map(([, gate]) => gate);
/** Whether the reader's hold on a Task now still serves a gate: readable at its level, under the same grant generation. */
const taskGateHolds = (gate: TaskGate, now: TaskHold | undefined) =>
  !!now && (now.level === "full" || gate.level === "summary") && now.generation === gate.generation;

/**
 * A delivered object. A Source item or a Project's Source item link also names
 * the gate it was delivered through and the level of the body it carried
 * (`DeliveredSourceGate`); a Source item recorded without them (cited by
 * another read, which carries no item body) is judged by its lineage alone.
 * A Run, Artifact or Source snapshot a row delivered through its own read
 * gate (`ReadPointer.ownGate`: a Run listed with its text, an Artifact or
 * snapshot that text was derived from), and a Note, Memory entry, evidence,
 * Activity or imported conversation a Proposal's text was copied from
 * (`content`, `directContentRootGrants`), names that gate (`OWN_GATES`), the
 * level it was served at and the reader's grant generation on it
 * (`ownRootGrants`); one another object's gate delivered (a Plan through its
 * source Task, an Artifact an Artifact page lists) is judged by its lineage alone.
 * A Source item delivered through its own read (`gate: "item"`) is pinned to
 * the reader's generation on it too.
 */
export interface DeliveredRoot extends SourcedObjectRef {
  gate?: DeliveredSourceGate["gate"] | OwnGate | typeof MATERIALIZED_GATE;
  level?: DeliveredSourceGate["level"];
  generation?: string;
  /**
   * The object a read's path named (`pathGated`): pinned at summary level through its own gate, but none of its
   * content was delivered, so its lineage is judged neither when it is released nor when it is continued.
   */
  path?: true;
  /**
   * An object a row gave by its id alone through its own gate at summary level (`ReadPointer.idOnly`, `ownGatedId`): its
   * own record is no internal origin of what was given (`givenLineage`), so a continuation judges the other Sources it
   * carries, not the record as if copied in full.
   */
  id_only?: true;
}

/** The roots whose delivery is judged by a Source item gate and body level. */
const GATED_ROOTS = new Set(["source_item", "project_source_item_link"]);
/**
 * An annotation's discussion thread and comment (`reader.annotations.threads`): bare roots pinned to the generation they
 * were given under (`readableReaderDiscussionRoots`), so an archive undone or a comment rewritten since stops the context.
 */
const DISCUSSION_ROOTS = new Set(["reader_comment_thread", "reader_comment"]);
/**
 * The gate of a Source item a delivered Space object carries because a formal materialization linked it there
 * (`source_item_references`: the item that created an academic paper and each one merged into it later): the item's own
 * read as the person alone (no oversight, `sourceItemReadableClause`), at the level its object was given at — in full,
 * its body served in full (`sourceItemFullContentReadClause`) — pinned to the reader's generation on it.
 */
const MATERIALIZED_GATE = "materialized";
/**
 * The gate of a Source item a row named through the item's own read as the person alone (`DeliveredSourceGate` `own`:
 * a Relations source link's item): the item read without oversight (`sourceItemReadableClause`), at the level the row
 * gave it at, and every internal origin its text was copied from (an Activity, a Run whose event was normalized, an
 * Artifact) read in full as the person alone (`readableInternalOrigins` without oversight) — pinned to the reader's
 * generation on the item and on each origin (`ownItemOrigins`), so an origin revoked and re-granted stops a continuation.
 */
const OWN_ITEM_GATE = "own";
/**
 * The gate of a Source item whose body a Reader document read gave (`DeliveredSourceGate` `reader`,
 * `reader.documents.get`): the Reader's own document gate as the person alone in full (`sourceItemReaderBodyReadClause`:
 * no oversight, and a consent-listed reader admitted whether subscribed or not, as the Reader admits them), otherwise
 * judged as `OWN_ITEM_GATE` is — every internal origin its text was copied from read in full as the person alone, pinned
 * to the reader's generation on the item by the admission that gate reads (`itemGenerationSql(…, "consent")`) and on
 * each origin, and to the excerpt's revision. Only that read names it, so no other read's item gate changes.
 */
const READER_ITEM_GATE = "reader";
/** The item gates read as the person alone, each with the internal origins its text was copied from. */
const personItemGate = (gate: unknown) => gate === OWN_ITEM_GATE || gate === READER_ITEM_GATE;
const GATES = new Set(["library", "item", OWN_ITEM_GATE, READER_ITEM_GATE, "project_link", MATERIALIZED_GATE]);
const LEVELS = new Set(["full", "summary"]);
const SOURCE_ITEM_ACCESS = contentResourceDefinition("source_item")!;
const RUN_ACCESS = contentResourceDefinition("run")!;
const ARTIFACT_ACCESS = contentResourceDefinition("artifact")!;
/**
 * The gate of an object delivered through its own read gate, by its type, pinned by level and grant generation:
 * a Run (`run`), an Artifact (`artifact`), a Source snapshot (`snapshot`), or a direct-provenance object read
 * through its own formal gate (`content`: `directContentRootGrants`).
 */
const OWN_GATES = {
  run: "run", artifact: "artifact", source_snapshot: "snapshot",
  // A plugin's Agent role, offered through a Project (`agentRoles/rolePointer.ts`): pinned to that offer.
  catalog_agent_role: "role",
  // An object relation given with what its writer recorded about the tie (`relationRootGrants`): pinned to its own read.
  object_relation: "relation",
  ...Object.fromEntries(Object.keys(OWN_CONTENT_ROOT_TABLES).map(type => [type, "content"])) as Record<keyof typeof OWN_CONTENT_ROOT_TABLES, "content">,
} as const;
type OwnGate = typeof OWN_GATES[keyof typeof OWN_GATES];
const ownGateOf = (type: string): OwnGate | undefined => (OWN_GATES as Record<string, OwnGate>)[type];
const isOwnGated = (root: DeliveredRoot) => !!root.gate && ownGateOf(root.resource_type) === root.gate;
/**
 * A Source item delivered through its own read or the Library's listing: pinned to the reader's generation on it — its
 * revision, grant and admission through its connection (`itemGenerationSql`) — as well as its level.
 */
const isItemGated = (root: DeliveredRoot) => root.resource_type === "source_item"
  && (root.gate === "item" || root.gate === "library" || personItemGate(root.gate) || root.gate === MATERIALIZED_GATE);

/** Per Space, the dependencies of what one release let through (`personalSourceRelease`, personal search). */
export type SourceDependencyCollector = Map<string, SourceDependencies>;

/**
 * The stored form's version: a record without it (or with another) is never
 * resumed. Version 2 adds the delivered roots; a version 1 record cannot say
 * what was delivered, so it counts as withdrawn. Version 3 adds the gate and
 * level a Source item or link was delivered under: a version 2 record that
 * delivered one cannot say at what level, so it counts as withdrawn too; one
 * that delivered none is read as it is. Version 4 adds a Run delivered through
 * its own read gate with its level and grant generation: an earlier record that
 * delivered a Run cannot say whether its own gate admitted it, so it counts as
 * withdrawn; one that delivered none is read as it is. Version 5 names the
 * reader's grant on such a Run by its monotonic revision
 * (`content_access_grants.access_revision`, migration 0041) rather than its
 * millisecond `updated_at`, which a revocation and re-grant within one
 * millisecond could repeat: a version 4 record that delivered a Run counts as
 * withdrawn too. Version 6 pins each Artifact and Source snapshot a Run's text
 * was derived from to its own read gate, level and generation
 * (`artifacts`/`source_snapshots.access_revision`, migration 0042): an earlier
 * record that delivered a Run did not, so it counts as withdrawn. Version 7 is
 * the first written after a Proposal's text reached the model only with what it
 * was derived from attributed beside it (`proposalModelProjection.ts`): an
 * earlier record that delivered a Proposal may have carried its text under the
 * bare Proposal root alone, with nothing to judge it by, so it counts as
 * withdrawn too — a later read of the same Run does not fill it in. Version 8
 * pins each Note, Memory entry, evidence, Activity or imported conversation a
 * Proposal's text was copied from to its own formal gate, level and generation
 * (`content`, migration 0044), and a Source item delivered through its own read
 * to the reader's generation on it: a version 7 record that delivered a
 * Proposal with any such root recorded it bare (or an item without its
 * generation), so it counts as withdrawn too. Version 9 is the first written
 * after a Plan's words reached the model only with the planning Runs that wrote
 * them carried through their own read gates (`plans/personReads.ts`,
 * `runOutputModelInputs`): an earlier record that delivered a Plan carried its
 * planning Runs as bare roots judged by lineage alone, so it counts as
 * withdrawn too. (Evidence a Proposal's text was copied from is pinned, from
 * version 9, to the generation of each source it carries as well: a version 8
 * record's evidence generation no longer matches, so it is not continued.)
 * Version 10 is the first written after evidence read on its own
 * (`sources.evidence.get`/`list`) gave the model its text only through the
 * evidence's formal gate, pinned like a Proposal's (`evidenceModelProjection.ts`):
 * an earlier record holding a bare evidence root may have carried its text
 * judged by lineage alone — not by the reader's subscription, window or grant
 * that admitted it, nor the Runs whose output it is — so it counts as withdrawn
 * too. A version 10 record's bare evidence root carries the row's own record
 * alone, its text withheld. (From version 10 an evidence generation also names
 * a live subscription by its revision and a `selected_users` connection's grant:
 * an earlier pinned evidence root no longer matches, so it is not continued.)
 * Version 11 is the first written after evidence a Run wrote carried that Run
 * (`created_by_run_id`) as the output it is (`objectSourceLineage`), through the
 * Run's own whole read gate, and after a row whose text is withheld stopped naming
 * that Run and the Artifact beside it: an earlier record holding any evidence root
 * may have given such text without its writer's gate, or named a writer the reader
 * may not read, so it counts as withdrawn. Version 10 is also the first whose Plan
 * copy reduced to its own record no longer names its planning Run: an earlier
 * record holding a Plan root cannot prove it did not, so it counts as withdrawn.
 * (From version 11 an evidence generation also names each channel by its
 * revision: an earlier pinned evidence root no longer matches.)
 * Version 12 is the first written after a Source post-processing Run's text
 * carried what its instruction was rendered from (the inputs its writer froze:
 * the batch's items and evidence, the extracted text read, the connection and
 * the retrieval context's objects, `runModelClosure.ts`) and after evidence given
 * in full stopped carrying the observations later writers appended to its
 * metadata: an earlier record holding any Run root may have given such a Run's
 * text with none of those inputs, and one holding any evidence root may have
 * given another Run's observation, so it counts as withdrawn. It is also the
 * first that names a plugin's Agent role with the Project that offered it,
 * pinned to that offer (`gate: "role"`, `pluginRoleRootGrants`): an earlier
 * record holding a plugin Role by its key alone counts as withdrawn. (From
 * version 12 a Source item read on its own or listed by the Library is also
 * pinned to the reader's admission through its connection,
 * `sourceItemAdmissionSql`: an earlier pinned item generation no longer matches,
 * and an earlier Library item was not pinned, so neither is continued.)
 * Version 13 is the first written after an Artifact a Source post-processing Run
 * wrote (its digest or per-item summary) reached the model only with that Run read
 * through its own gate with its whole closure (`artifactModel`,
 * `runOutputModelInputs`), on every path the release judges (a row whose lineage
 * carries such a Run without it stays on the card), and after a Run's closure walked
 * the Runs whose output its retrieval context and handed-on Artifacts carry within
 * its own bounds: an earlier record holding an Artifact root whose producing Run it
 * names only among its model outputs (`model_output_runs`), never as a Run delivered
 * through its own gate, may have given such an Artifact's text with none of that
 * Run's inputs, so it counts as withdrawn. A record without an Artifact root, or
 * whose every model-output Run it also holds through that Run's own gate, is read as
 * it is.
 * Version 14 is the first written after a Source item the Library listed was
 * pinned to the Library's own admission (`sourceItemAdmissionSql(…, true)`: no
 * owner branch, a live subscription only with the Library enabled, each
 * subscription at its Library revision) rather than the item's own read, and after
 * a plugin's Agent role was pinned to its whole formal supply (`pluginRoleRootGrants`:
 * the run package and its dependencies' installs, the enablements at their
 * revision, the catalog, the Project and its binding): an earlier record holding a
 * Library-listed item or a plugin role cannot be judged by that gate, so it counts
 * as withdrawn; any other record is read as it is.
 * Version 15 is the first written after the personal Assistant's retrieval search gave a hit only as the release
 * gives a read's row (`personalLexicalSearch.ts`, `personalSourceRelease`): evidence with its text only through its
 * formal gate with each Run whose output it is read in full with that Run's closure (`evidenceModelInputs`), pinned
 * there (`gate: "content"`), and any hit whose lineage carries a post-processing Run only with that Run walked. An
 * earlier search recorded such evidence as a bare root beside its writing Run among model outputs alone, never through
 * the Run's own gate: a record before version 15 holding a bare evidence root beside any model-output Run cannot show
 * the text was withheld, so it counts as withdrawn. Records before version 13 are judged by what they prove alone: one
 * holding any evidence root (given in full with its writer's batch record, which could name items and evidence the
 * candidate prefilter never sent — possibly private to another reader), or any model-output Run beside a root that
 * may be drawn from its output (a Note, an Artifact or any other root than a Run and the Source items and snapshots a
 * Run's closure is made of: given without that Run's closure, which the release did not yet require), counts as
 * withdrawn. One record gathers a Run's reads, so the Run held through its own gate there may be a later read's: it
 * never shows that an earlier delivery drawn from it carried its closure, and nothing fills either in.
 * (Before version 15 a search also gave evidence written without any producing Run — formal manual evidence — under a
 * bare root with its text: a record before version 15 holding any bare evidence root counts as withdrawn.)
 * Version 16 is the first written after a Relations read gave what an owner recorded about a person or organization —
 * the object in full, its identities and notes, an affiliation's role, title and dates — only through each object's own
 * formal gate (`gate: "content"`, pinned to the level and generation the reader holds) and an affiliation through its
 * relation's own (`gate: "relation"`, `relationRootGrants`: active, both ends and the claim or object it was drawn from
 * read in full); after a retrieval search hit on a Source item was pinned to the item's own read at full level
 * (`gate: "item"`, the gate the search revalidates by) rather than recorded bare; and after a Library item's generation
 * stopped counting another channel's open window whose Library was off. An earlier record holding a Source item root
 * recorded bare (a search snippet cannot be told from a citation) or a Library item counts as withdrawn; one holding a
 * bare Space object or object relation root is continued only while none of them is a person, an organization or an
 * affiliation. Version 17 keeps that uncertainty on the specific bare roots that arrived in an older record.
 * Version 18 is the first written after an Academic read gave a paper's name, an author's name or the tie between a
 * paper and its author or a cited paper only through each object's own gate at summary level (`ownGatedSummary`: the
 * paper or person by its formal gate, the `authored_by` or `cites` relation by its own — active, both ends held), pinned
 * there to the reader's generation, rather than as bare roots judged by lineage alone. Academic reads first wrote
 * version 17 records: one that holds a bare paper, person, organization, affiliation, authorship or citation root
 * cannot show whether that delivery still passes its gate, so it counts as withdrawn (every bare Space object and
 * relation root of a version 17 record is kept as possibly unpinned, `unpinned_relation_roots`, and judged by
 * `legacyRelationRoots`, through any later merge). Earlier records are read as before.
 * Version 19 is the first written after a Space object given through its own gate carried, on the model channel, each
 * Source item a formal materialization linked to it (an academic paper's creating item and every item merged into it
 * later) through that item's own read as the person alone, at the level the object was given at and pinned to the
 * reader's generation on it (`gate: "materialized"`), and after the model channel's lineage walk followed those links
 * wherever it reached such an object (a relation drawn from a materialized paper, `LineageOptions.materialized`), within
 * its bounds. An earlier record cannot show that any item a delivery carried was read through its own gate, nor that its
 * connection was pinned when it was released (a version 17 record named none, a version 18 one only those of a paper it
 * delivered itself): every root it holds is kept (`unpinned_materialization_roots`, through any later merge) and the
 * context is continued only while none of their current lineages walks a materialization link.
 * Version 20 is the first written after every object a row carries — not only a Space object given through its own
 * gate — had each materialization link its lineage walk followed (`materializedEdges`: a paper a relation was drawn
 * from, any reached on the way) judged and pinned through the linked item's own gate at the level the row gave that
 * object at, and after a formal daily briefing Activity carried its channel's connection, the post-processing Runs it
 * counts and the Artifacts it names (`dailyBriefingOrigins`). Its stored form is unchanged, and a continuation judges
 * every record by the same rules (`materializationUnrecorded` on each carried root's current walk, a post-processing
 * Run added to a root's lineage since only when walked): a version 19 record that pinned only the items of objects it
 * delivered itself, or carried a briefing without its Runs, stops once its walk reaches an item or Run it did not pin.
 * Version 21 is the first that records, for each delivered root, the materialization links its own walk followed when it
 * was released and the level it was given at (`materialized_edges`, `MaterializedEdgePin`): a continuation accepts a
 * carried root's current link only as one pinned for that root, at its level or above — an item another root of the same
 * record pinned later (a paper read on its own after a relation drawn from it) vouches for nothing it did not carry. It is
 * also the first written after a formal daily briefing given in full carried each Artifact its writer names
 * (`artifact_ids`) through that Artifact's own gate at summary level, pinned to the reader's generation, and after the
 * Activity the model received only through oversight was reduced to an explicit minimum of fields (`OVERSEEN_FIELDS`,
 * from version 20; a version 20 record may merge an older one). An earlier record cannot show which root a pinned item was judged for: every root it holds is kept
 * (`unpinned_materialization_roots`, through any later merge) and continued only while none of their current lineages
 * walks a materialization link. An earlier record may also hold an Activity given through oversight with the fields it
 * named (its owner, its Run and Session, its aggregate key), which left no root: it is marked
 * (`unchecked_overseen_activity`, through any later merge) and continued — or its Runs' replies given back — only while
 * no trusted receipt of an Activity read delivered before that reduction (`personal_account_read` without
 * `ACTIVITY_PROJECTION`) is among the Runs it was gathered from (`legacyActivityReadsDelivered`).
 * Version 22 is the first whose bare root — an object with no gate of its own that a row gave at summary level
 * (`contentRead: false`: an affiliation, or its person or organization, given by name and kind with what its owner
 * recorded withheld) — keeps that level (`storedRoot`). Its lineage walk may follow a materialization link (a relation
 * drawn from a materialized paper), pinned for it at summary level: a continuation judges it at that level and stops once
 * the walk follows a link pinned for no root. An earlier record kept no level on a bare root, so it is judged as given in
 * full: a link pinned for it at summary level vouches for nothing, and the context stops once its walk follows one.
 * Version 23 is the first whose Relations read pins what a summary-level row gives — a person's or organization's name,
 * status and kind, an identity's or note's existence, an affiliation's tie and both its ends — through each object's
 * own gate at summary level (`ownGatedSummary`), pinned to the reader's generation there. An earlier record holds them
 * as bare roots judged by lineage alone: each bare Space object or relation of it is kept as possibly such a root
 * (`unpinned_relation_roots`, through any later merge) and continued only while none is a person, organization, paper
 * or a tie a Relations or Academic read gives (`legacyRelationRoots`).
 * Version 24 is the first that records each Task a delivered row was served through or gave the content of
 * (`task_gates`, `TaskGate`: a Plan's source Task and a Task's Runs at summary level, a Task's work history and the
 * Tasks its events name in full, a Task whose content a row gave at the level the reader held), with the reader's grant
 * generation, and judges each again on continuation. An earlier record named no Task a row was only served through (a
 * Plan's source Task, a Task's Run list) and kept no level for a Task it carried (a work history read in full was
 * continued at summary level): one holding a `task` or `plan` root counts as withdrawn, and a delivered receipt of a
 * read that serves its rows through a Task without naming it (`TASK_GATE_PROJECTION`) stops the context gathered from
 * its Run (`legacyProjectedReadsDelivered`).
 */
const VERSION = 26;
/**
 * The first version whose `room_message` roots are Room messages a person wrote, each pinned as given by the Room's
 * transcript read (`rooms.conversation_messages`) and judged again on every continuation by the Room's read gate and
 * the predicate of what the model may be given (`readableRoomConversationRoots`, `modelRoomMessageSql`) — whatever the
 * private build that wrote it gave of them, the root alone is what a continuation judges now. An earlier record holding
 * one was written by a private build that gave person-written message text unpinned: it never continues.
 */
const ROOM_MESSAGE_ROOTS_SINCE = 26;
/**
 * The first version that records each Task–Inquiry Thread link a delivered row was, with its Thread's generation
 * (`task_inquiry_links`). An earlier record of such a row pinned its Task alone and its Thread as a bare object: a
 * delivered receipt of a link read without `TASK_INQUIRY_LINK_PROJECTION` stops the context gathered from its Run
 * (`legacyProjectedReadsDelivered`).
 */
const TASK_INQUIRY_LINKED_SINCE = 25;
/**
 * How a read whose rows are or carry Task–Inquiry Thread links (`TASK_INQUIRY_LINK_CARRYING_READS`: the link reads and
 * a Task's work view) pins each link it gives, named on its personal account read receipt: the whole link with its
 * generation (`task_inquiry_links`: its Thread's and the link record's) and its Task in full, under the Task's own
 * read-policy revision. A delivered receipt of such a read without it, or with version 1 (a link pinned by its Thread
 * alone, a Task by its grant alone, a work view's links not pinned at all), was written before: a context or reply
 * gathered from its Run is never continued or given back (`legacyProjectedReadsDelivered`).
 */
export const TASK_INQUIRY_LINK_PROJECTION = 2;
/**
 * How a read whose row carries Task–Inquiry Thread links beside its Task (`TASK_INQUIRY_LINK_BESIDE_READS`: a Task's
 * work view and its history) gives the events naming a Thread, named on its receipt (`task_event_link_projection`):
 * each such event — a link event (`task.entity_linked`) or one referring to a Thread — only while its own link is
 * current and read whole, pinned and announced as that link (`eventLinkedThreads`, `linkEventCurrentSql`). A delivered
 * receipt of such a read without it was written when an event could give a link the Task's own reader did not read
 * whole (the Task at summary or through oversight), or a link since removed, unpinned; one of version 1 when an event's
 * recording Run was named by a bare pointer (its lineage alone, not the person's grant generation on it, so the Run's
 * access revoked alone did not stop a continuation) and the work view's Runs, evaluation, present outputs and
 * completion were the browser's, which the Space's oversight may widen. From 2 each event's Run is pinned through its
 * own gate (`ownGated`) and the work view is read again as the person alone (`tasks.work` `modelBody`); one of version
 * 2 pinned nothing a work view's evaluation, completion, output types or Runs rest on, so the evaluated Run's or an
 * output Artifact's access changed alone did not stop it. From 3 the work view pins the Run its evaluation is of in
 * full, the Artifact supplying each output type and each Run it lists at summary level, each through its own gate as
 * the person alone (`TaskWorkSupport`). A context or reply gathered from such a Run is never continued or given back
 * (`legacyProjectedReadsDelivered`).
 */
export const TASK_EVENT_LINK_PROJECTION = 3;
/**
 * How a Task's evaluation list (`tasks.evaluations`) gives each evaluation, named on its personal account read receipt
 * (`task_evaluation_projection`): from a Task the person reads in their own right, only while they read the Run it is of
 * in full through that Run's own gate as themselves (`ownGated`: no oversight, pinned to their grant generation there),
 * naming only the evidence Artifacts they read alone, each pinned through its own gate at summary level. A delivered
 * receipt of the list without it was written when an evaluation's Run was a bare pointer judged with the Space's
 * oversight and pinned to no grant generation (an evaluation of a Run held only at summary or through oversight could be
 * given, and that Run's access changed alone did not stop it); one of version 1 when the Task was judged after its
 * evaluations were read under the Space's oversight (a Task read only through oversight gave an empty page, with a
 * continuation past 2,000 of them, where one never readable is refused), and an evidence Artifact was kept by its own ACL
 * alone and pinned through a detail gate that judged its Source lineage, ACL and level with oversight (an evidence id
 * could be given that the person reads only through oversight, or withhold its whole evaluation). From 2 the Task is
 * judged as the person alone before any evaluation is read, and each evidence Artifact is kept and pinned by its whole
 * detail gate as the person alone (`artifactReadLevel` without oversight). A context or reply gathered from such a Run is
 * never continued or given back (`legacyProjectedReadsDelivered`) — an earlier receipt that gave no row too (an empty page
 * or one whose rows were all withheld, possibly with a continuation): there the page itself told the model the Task
 * existed, as one read only through oversight. Only its refusal, which said nothing, is exempt (`PROJECTED_READS` `zero`).
 */
export const TASK_EVALUATION_PROJECTION = 2;
/**
 * How a Task's work view (`tasks.work`) pins the Artifact supplying each present output type, named on its personal
 * account read receipt (`task_work_projection`): through that Artifact's whole detail gate as the person alone
 * (`artifactReadLevel` without oversight — its ACL and the level it serves, its Source-derived origin, every internal
 * origin of the Source lineage it carries), as the view counts it. A delivered receipt of the view without it (one of
 * `TASK_EVENT_LINK_PROJECTION` 3, of either build that wrote it) was written when an output Artifact was counted and
 * pinned through a gate that read its Source item, its lineage's internal origins or its own ACL under the Space's
 * oversight, so it proves no output was given by the person's own right: a source that was readable only through
 * oversight then and is the person's now passes the gate on continuation. A context or reply gathered from such a Run
 * is never continued or given back (`legacyProjectedReadsDelivered`).
 */
export const TASK_WORK_PROJECTION = 1;
/**
 * How a read that can give a Research output (an Artifact read, a Task's Artifacts, a Run's Artifacts, a Task's
 * evaluations' evidence or work view outputs: `RESEARCH_CARRYING_READS`) pins it, named on its personal account read
 * receipt (`research_input_projection`): through the output's own detail gate as the person alone (`artifactReadLevel`
 * without oversight, with the unsupervised Research gate over its calls' Threads, requesting Runs, inputs and Source
 * items), at a generation that names the generation of everything that gate reads (`researchInputGenerations`, folded
 * into the output's own by `artifactRootGrants`), with its Source lineage walking the calls' `input_refs`
 * (`researchInputLineageRefs`) — an evaluation's evidence and a work view's output named by id included (`citedArtifact`:
 * judged, and left out of the row, by the delivery's own release) — and what the gate reads named beside it for the
 * ledger and the notice alone (`researchArtifactInputPins`: no gate of its own, and no `task_artifacts` link the gate
 * does not read). A delivered receipt of such a read with an earlier projection or none was written when such a read
 * gave a Research output through the Space's oversight with nothing but its own pointer, or pinned its inputs through
 * gates other than the output's, or named one by id with no Source release, so a context whose Run was given one cannot
 * show it was given as it is now: its Run is not continued, nor its replies given back (`legacyResearchRuns`) — only
 * where that Run's own record pinned a Research output (or cannot be read); its other history is kept. A read that gives
 * a Run's text closure (`runs.get`, a Task's Runs, a Proposal's or Plan's writing Run) pins each Artifact it borrowed
 * — an Evidence Matrix a synthesis Run was given — through the same `artifactRootGrants`, so a record it wrote before
 * the output's generation named its inputs never matches it, and stops exactly where it pinned a Research output.
 */
export const RESEARCH_INPUT_PROJECTION = 2;
/** The reads whose rows can give or name a Research output Artifact, each of whose receipts names `RESEARCH_INPUT_PROJECTION`. */
export const RESEARCH_CARRYING_READS: ReadonlySet<string> = new Set([
  "artifacts.get", "artifacts.list", "runs.artifacts", "tasks.artifacts", "tasks.evaluations", "tasks.work",
]);
/** The first version that records the Tasks a delivered row was served through, with their levels (`task_gates`). */
const TASK_GATED_SINCE = 24;
/**
 * How a read whose rows are served through a Task pins that Task, named on its personal account read receipt: each such
 * Task recorded at the level the read needed (`task_gates`). A delivered receipt of such a read without it was written
 * when the Task was not recorded (`tasks.runs`, a Plan read) or recorded without its level (a work history): a context
 * or reply gathered from its Run is never continued or given back (`legacyProjectedReadsDelivered`).
 */
export const TASK_GATE_PROJECTION = 1;
/** The reads whose receipts name `TASK_GATE_PROJECTION`. */
export const TASK_GATED_READS: ReadonlySet<string> = new Set([
  "tasks.runs", "tasks.plan", "plans.list", "plans.get", "tasks.work", "tasks.work_history",
]);
/** The first version whose Relations read pins a summary-level row's objects through their own gates. */
const RELATIONS_SUMMARY_PINNED_SINCE = 23;
/** The first version whose delivered objects carry each Source item materialized into them through its own gate. */
const MATERIALIZED_PINNED_SINCE = 19;
/** The first version that records, per delivered root, the materialization links its own walk followed (`materialized_edges`). */
const MATERIALIZED_PER_ROOT_SINCE = 21;
/** The first version whose Activity given only through oversight carries an explicit minimum of fields (`OVERSEEN_FIELDS`). */
const OVERSEEN_ACTIVITY_REDUCED_SINCE = 21;
/** The first version whose bare root given at summary level (`contentRead: false`, no gate of its own) keeps that level. */
const BARE_SUMMARY_SINCE = 22;
/**
 * The projection of Activity rows a personal account read receipt names (`account_read` of `activity.list` / `.get`)
 * from version 21: an overseen record reduced to `OVERSEEN_FIELDS`, a briefing's Artifacts pinned through their own gates.
 * A receipt of a delivered Activity read without it was written before (`legacyActivityReadsDelivered`). From 3, a
 * Source annotation recovery notice is given only with every connection whose items it counts
 * (`annotationRecoveryOrigins`); an earlier delivered receipt whose Run was pinned such a notice — or a record that
 * cannot show it was not — gave it under a lineage without them, which its record cannot show
 * (`legacyActivityRecoveryRuns`).
 */
export const ACTIVITY_PROJECTION = 3;
/**
 * How a Relations source link read (`relations.source_links`) pins the Activity, Source item or evidence it names by
 * id, named on its personal account read receipt: each through its own gate at summary level, a Source item through
 * its own read as the person alone with its internal origins' generations (`OWN_ITEM_GATE`). A receipt of a delivered
 * source link read without it (or with an earlier one) was written when a target was named under no root, or pinned
 * without those: a context or reply gathered from its Run is never continued or given back
 * (`legacyProjectedReadsDelivered`).
 */
export const SOURCE_LINK_PROJECTION = 2;
/**
 * How a Project's Knowledge review summary (`knowledge.candidates.review_summary`) pins what its revalidation count
 * draws on, named on its personal account read receipt: each counted Knowledge item and the Note or Inquiry Thread its
 * results are attributed to, through their own gates at summary level. A receipt of a delivered summary without it was
 * written when the count was pinned to its Project alone or its items alone: a context or reply gathered from its Run
 * is never continued or given back (`legacyProjectedReadsDelivered`).
 */
export const REVIEW_SUMMARY_PROJECTION = 1;
/**
 * How the person's own reading position (`reader.documents.position`) reaches the model, named on its personal account
 * read receipt: only from their Personal Space (`personalSpaceOnly`), and never a Source snapshot's
 * (`readerPositionWithheld`). A receipt of a delivered position without it was written when a Team Space's position (or
 * the fact that there was none) was released into that Team's ledger and notice; one of version 1 before this version.
 * A delivered snapshot position of any version — version 1 pinned its body Artifact at summary level, version 2 also
 * that body read in full, neither every Source its body's history copies — is judged by its selector (`PROJECTED_READS`
 * `withheld`). A context or reply gathered from such a Run is never continued or given back
 * (`legacyProjectedReadsDelivered`); a delivered version 2 receipt of a Source item's or Note's position is judged by
 * the record it left.
 */
export const READER_POSITION_PROJECTION = 2;
/**
 * How the person's annotations of a Reader document (`reader.documents.annotations`) reach the model, named on its
 * personal account read receipt: each Source item annotation pinned with the body version its quote was taken on (its
 * extracted Artifact or snapshot fallback, through their own gates in full, and their Source closure), one with no
 * proven version withheld. A receipt of delivered annotations without it was written when a quote was pinned to its item
 * alone, whatever version it came from; one of version 1 when a quote's body version was recorded from the writer's
 * claim and the version's identity alone, never checked as the slice of that body actually parsed (an earlier or
 * mismatched quote could be attributed to another body). From 2 each version is a proof bound to its quote
 * (`annotationBodyVersionOf`). One of version 2 when that proof (`quote_slice_v1`) compared the quote with a `slice`
 * of the body, which truncates a fractional range and clips one past the text, and was taken as stored when read: a
 * quote could be given under a proof its range does not bear out. From 3 a new proof checks a whole integer range
 * (`quote_range_v2`) and an earlier one is judged again on the version it names (`provenAnnotationBodyVersions`). A
 * context or reply gathered from such a Run is never continued or given back (`legacyProjectedReadsDelivered`). A
 * research report's annotations, given or none, are judged by their selector (`PROJECTED_READS` `withheld`).
 */
export const READER_ANNOTATION_PROJECTION = 3;
/**
 * How a Reader document's text (`reader.documents.get`) reaches the model, named on its personal account read receipt:
 * one passage of whole characters at a time, each naming the version of the text it comes from (`text_version`, so a
 * passage after the first is refused once the text changed rather than joined to another text's), and pinned to the
 * excerpt's revision when the excerpt is the body shown (`rootItemGeneration`). A receipt of a delivered document
 * without it was written when a passage could stop before a character it could not split (an empty passage that never
 * moved on), passages of two texts could be joined, and an excerpt overwritten in place since — or changed and then
 * restored — still continued, which its record cannot show: a context or reply gathered from such a Run is never
 * continued or given back (`legacyProjectedReadsDelivered`).
 */
export const READER_BODY_PROJECTION = 1;
/**
 * How a read that gives a Note's body (`NOTE_BODY_READS`: `notes.get`, a block of it, its revisions) pins the Note, named
 * on its personal account read receipt (`note_body_projection`): through the Note's own formal gate as the person alone,
 * at the level it was given at and under the reader's grant generation there (`ownGated`, `givenOrSummary`). A delivered
 * receipt of such a read without it was written when the Note was a bare root — its id alone, which proves neither the
 * level its body was given at nor the grant it was given under, and which a continuation could judge only by whether the
 * person still reads the Note at any level — so a share narrowed to its summary, or revoked and granted again before the
 * context was next judged, left the body continued: a context or reply gathered from such a Run is never continued or
 * given back (`legacyProjectedReadsDelivered`). A receipt that gave no row changes nothing.
 */
export const NOTE_BODY_PROJECTION = 1;
/** The reads whose rows give a Note's body, each of whose receipts names `NOTE_BODY_PROJECTION`. */
export const NOTE_BODY_READS: ReadonlySet<string> = new Set(["notes.get", "notes.block_reference", "notes.revisions"]);
/**
 * How an annotation's discussion threads (`reader.annotations.threads`) reach the model, named on its personal account
 * read receipt (`reader_discussion_projection`): each thread given pinned as itself (`reader_comment_thread`) and each
 * comment it gives as itself (`reader_comment`) beside the annotation and its document, each at the generation it was
 * given under (`access_revision`, migration 0055), so archiving that thread alone, or that comment alone, through its
 * writer stops a context given it, and so does restoring it or rewriting the comment since, even with no check between
 * (`readableReaderDiscussionRoots`). A delivered receipt without it was written when only the annotation and its document
 * were pinned, so neither archive stopped a context; one of projection `1` pinned the thread and comments without their
 * generation, so an archive undone (or a comment rewritten) before the next check left the earlier text continued: a
 * context or reply gathered from such a Run is never continued or given back (`legacyProjectedReadsDelivered`).
 */
export const READER_DISCUSSION_PROJECTION = 2;
/**
 * How the model's summary of the person's notifications (`personal.account.read` kind `notifications`) pins what it
 * gives, named on its receipt: each Personal Space alert judged and pinned as the formal Activity read judges that
 * record (`personalAlertDelivery`), a Source annotation recovery notice with every connection whose items it counts
 * (`annotationRecoveryOrigins`). A receipt of a summary that delivered alerts without it was written when they were
 * released as the account's summary alone, or judged before such a notice carried its connections: a context or reply
 * gathered from its Run is never continued or given back (`legacyProjectedReadsDelivered`). One that delivered no alert,
 * or none at all, changes nothing.
 */
export const NOTIFICATIONS_PROJECTION = 1;
/** The first version whose Academic summary deliveries (a paper's or author's name, an authorship or citation tie) are pinned. */
const ACADEMIC_PINNED_SINCE = 18;
/** The first version that pins a Proposal's text, and the roots it was copied from, to their own gates. */
const PROPOSAL_ATTRIBUTED_SINCE = 7;
/** The first version that pins the objects a Proposal's text was copied from to their own formal gates. */
const DIRECT_PINNED_SINCE = 8;
/** The first version whose Plan copy reduced to its own record names no planning Run. */
const PLAN_REDUCED_SINCE = 10;
/** The first version whose evidence text carries the Run that wrote it, and whose reduced row names neither. */
const EVIDENCE_WRITER_SINCE = 11;
/** The first version whose post-processing Run text carries its frozen inputs and whose evidence omits later observations. */
const POST_PROCESSING_INPUTS_SINCE = 12;
/** The first version whose post-processing Artifact carries its writing Run through that Run's own gate with its closure. */
const ARTIFACT_WRITER_SINCE = 13;
/** The first version whose Library item is pinned to the Library's own admission and plugin role to its whole supply. */
const LIBRARY_ADMISSION_SINCE = 14;
/** The first version whose personal retrieval search gives evidence only through its formal gate with its writers' closure. */
const SEARCH_RELEASED_SINCE = 15;
/** The first version whose Relations content, search Source item hits and Library generations are pinned to their own gates. */
const OWN_READS_PINNED_SINCE = 16;
/** The roots a Run delivered through its own gate is made of (`runModelClosure`): never drawn from a Run's output. */
const RUN_CLOSURE_ROOTS: ReadonlySet<string> = new Set(["run", "source_item", "source_snapshot"]);
/** The first version that pins a delivered Run (and what its text was derived from) to its own gate and generation. */
const RUN_PINNED_SINCE = 6;
const DESTINATIONS: readonly RetrievalEgressDestination[] = ["external_provider", "local_provider", "internal_process"];

const sortedUnique = (values: Iterable<string>) => [...new Set(values)].sort();
const originKey = (origin: InternalOrigin) => JSON.stringify([origin.resource_type, origin.id, "runId" in origin ? origin.runId : null]);
/**
 * A root as stored: a gated Source type keeps its gate and level (a Source item read on its own also the generation
 * it was delivered under), an object delivered through its own gate that gate, level and grant generation, any
 * other type its type and id, with its level when the row gave it at summary level (from version 22).
 */
const storedRoot = (root: DeliveredRoot): DeliveredRoot => GATED_ROOTS.has(root.resource_type)
  ? {
      resource_type: root.resource_type, id: root.id, ...(root.gate && { gate: root.gate }), ...(root.level && { level: root.level }),
      ...(root.generation && isItemGated(root) && { generation: root.generation }),
    }
  : isOwnGated(root)
    ? {
        resource_type: root.resource_type, id: root.id, gate: root.gate, ...(root.level && { level: root.level }),
        ...(root.generation && { generation: root.generation }), ...(root.path && { path: true as const }),
        ...(root.id_only && { id_only: true as const }),
      }
    : {
        resource_type: root.resource_type, id: root.id, ...(root.level === "summary" && { level: "summary" as const }),
        // A discussion thread or comment keeps the generation it was given under (`readableReaderDiscussionRoots`).
        ...(root.generation && DISCUSSION_ROOTS.has(root.resource_type) && { generation: root.generation }),
      };
const rootKey = (root: DeliveredRoot) =>
  `${sourcedObjectKey(root)}|${root.gate ?? "*"}|${root.level ?? "*"}|${root.generation ?? "*"}${root.path ? "|path" : ""}${root.id_only ? "|id" : ""}`;
const sortedRoots = (roots: Iterable<DeliveredRoot>) => [...new Map([...roots]
  .map(root => [rootKey(storedRoot(root)), storedRoot(root)])).entries()]
  .sort(([x], [y]) => x.localeCompare(y)).map(([, root]) => root);

export const emptySourceDependencies = (): SourceDependencies =>
  ({ connections: {}, notes: [], internalOrigins: [], learningKnowledge: [], modelOutputRuns: [], roots: [], destinations: [] });

/**
 * Two records of one Space together, or null when a connection is held at two
 * revisions: content released under a grant since revoked and given again
 * cannot be judged by either, so the context holding both is never resumed.
 */
export function mergeSourceDependencies(a: SourceDependencies, b: SourceDependencies): SourceDependencies | null {
  const connections: Record<string, number> = { ...a.connections };
  for (const [id, revision] of Object.entries(b.connections)) {
    if (connections[id] !== undefined && connections[id] !== revision) return null;
    connections[id] = revision;
  }
  const origins = new Map([...a.internalOrigins, ...b.internalOrigins].map(origin => [originKey(origin), origin]));
  const unpinnedRelationRoots = sortedRoots([...a.unpinnedRelationRoots ?? [], ...b.unpinnedRelationRoots ?? []]);
  const unpinnedMaterializationRoots = sortedRoots([...a.unpinnedMaterializationRoots ?? [], ...b.unpinnedMaterializationRoots ?? []]);
  const materializedEdges = sortedEdges([...a.materializedEdges ?? [], ...b.materializedEdges ?? []]);
  const taskGates = sortedTaskGates([...a.taskGates ?? [], ...b.taskGates ?? []]);
  const taskInquiryLinks = sortedLinkPins([...a.taskInquiryLinks ?? [], ...b.taskInquiryLinks ?? []]);
  return {
    connections: Object.fromEntries(Object.entries(connections).sort(([x], [y]) => x.localeCompare(y))),
    notes: sortedUnique([...a.notes, ...b.notes]),
    internalOrigins: [...origins].sort(([x], [y]) => x.localeCompare(y)).map(([, origin]) => origin),
    learningKnowledge: sortedUnique([...a.learningKnowledge, ...b.learningKnowledge]),
    modelOutputRuns: sortedUnique([...a.modelOutputRuns, ...b.modelOutputRuns]),
    roots: sortedRoots([...a.roots, ...b.roots]),
    destinations: sortedUnique([...a.destinations, ...b.destinations]) as RetrievalEgressDestination[],
    ...(unpinnedRelationRoots.length && { unpinnedRelationRoots }),
    ...(unpinnedMaterializationRoots.length && { unpinnedMaterializationRoots }),
    ...(materializedEdges.length && { materializedEdges }),
    ...(taskGates.length && { taskGates }),
    ...(taskInquiryLinks.length && { taskInquiryLinks }),
    ...((a.uncheckedOverseenActivity || b.uncheckedOverseenActivity) && { uncheckedOverseenActivity: true as const }),
  };
}

const edgeKey = (edge: MaterializedEdgePin) => JSON.stringify([edge.root, edge.object, edge.item, edge.level]);
const sortedEdges = (edges: Iterable<MaterializedEdgePin>) => [...new Map([...edges]
  .map(({ root, object, item, level }) => [edgeKey({ root, object, item, level }), { root, object, item, level }])).entries()]
  .sort(([x], [y]) => x.localeCompare(y)).map(([, edge]) => edge);

/**
 * The dependencies of these released lineages, each connection at the
 * revision it holds in the releasing transaction (the release holds the
 * connections `FOR SHARE`, `releasedConnectionIds`, so it cannot change
 * before commit), with the `roots` actually delivered. A released connection
 * with no row cannot be pinned: it is recorded at a revision no row has.
 */
export async function pinSourceDependencies(
  db: Queryable, spaceId: string, lineages: readonly ObjectSourceLineage[], destination: RetrievalEgressDestination | null,
  roots: readonly DeliveredRoot[] = [], materializedEdges: readonly MaterializedEdgePin[] = [], taskGates: readonly TaskGate[] = [],
  taskInquiryLinks: readonly TaskInquiryLinkPin[] = [],
): Promise<SourceDependencies> {
  const ids = sortedUnique(lineages.flatMap(lineage => lineage.connections));
  const revisions = new Map(ids.length ? (await db.query<{ id: string; access_revision: number }>(
    "SELECT id, access_revision FROM source_connections WHERE space_id=$1 AND id=ANY($2::varchar[])", [spaceId, ids],
  )).rows.map(row => [row.id, Number(row.access_revision)]) : []);
  return mergeSourceDependencies(emptySourceDependencies(), {
    connections: Object.fromEntries(ids.map(id => [id, revisions.get(id) ?? -1])),
    notes: lineages.flatMap(lineage => lineage.notes),
    internalOrigins: lineages.flatMap(lineage => lineage.internalOrigins ?? []),
    learningKnowledge: lineages.flatMap(lineage => lineage.learningKnowledge ?? []),
    modelOutputRuns: lineages.flatMap(lineage => lineage.modelOutputRuns ?? []),
    roots: sortedRoots(roots),
    materializedEdges: sortedEdges(materializedEdges),
    taskGates: sortedTaskGates(taskGates),
    taskInquiryLinks: sortedLinkPins(taskInquiryLinks),
    // A root's lineage is judged again on continuation, so its destination is kept even with no connection now.
    destinations: (ids.length || roots.length) && destination ? [destination] : [],
  })!;
}

/** A delivered pointer as recorded: a Source item or link once per gate a row's read delivered it through (`sourceGates`). */
function deliveredRoots(
  pointer: SourcedObjectRef & { ownGate?: true; contentRead?: false; carriesContent?: false; idOnly?: true }, gates: readonly DeliveredSourceGate[],
): DeliveredRoot[] {
  const { resource_type, id } = pointer;
  // A Run, Artifact or snapshot delivered through its own read gate; its level and generation are pinned with the
  // delivery (`ownRootGrants`). One the row gave at summary level there (`ownGatedSummary`: its name and state, an edge
  // fact), or named as its read's path (`pathGated`), is pinned at that level, whatever level the reader holds.
  const own = pointer.ownGate ? ownGateOf(resource_type) : undefined;
  if (own) {
    return [{
      resource_type, id, gate: own, ...(pointer.contentRead === false && { level: "summary" as const }),
      ...(pointer.carriesContent === false && { path: true as const }),
      ...(pointer.idOnly && pointer.contentRead === false && pointer.carriesContent !== false && { id_only: true as const }),
    }];
  }
  // A bare object the row gave at summary level (an affiliation withheld by name and kind, `contentRead: false`) keeps
  // that level: the materialization links its walk followed were pinned at it (`materializationUnrecorded`).
  if (!GATED_ROOTS.has(resource_type)) return [{ resource_type, id, ...(pointer.contentRead === false && { level: "summary" as const }) }];
  const matched = gates.filter(gate => gate.resource_type === resource_type && gate.id === id);
  // One the read named no gate for (a citation) is judged by its lineage alone (`deliveredRootsUnreadable`).
  return matched.length ? matched.map(({ gate, level }) => ({ resource_type, id, gate, level })) : [{ resource_type, id }];
}

/** Adds one release's dependencies to a collector; a revision conflict marks the Space unverifiable (`null` entry kept as such). */
function collect(collector: SourceDependencyCollector, spaceId: string, pinned: SourceDependencies) {
  const earlier = collector.get(spaceId);
  const merged = earlier ? mergeSourceDependencies(earlier, pinned) : pinned;
  // Two revisions of one connection inside one release cannot happen under its locks; keep the stricter record.
  collector.set(spaceId, merged ?? { ...pinned, connections: Object.fromEntries(Object.keys(pinned.connections).map(id => [id, -1])) });
}

/** The stored form of a record. */
export function serializeSourceDependencies(dependencies: SourceDependencies): Record<string, unknown> {
  return {
    version: VERSION,
    connections: dependencies.connections,
    notes: dependencies.notes,
    internal_origins: dependencies.internalOrigins,
    learning_knowledge: dependencies.learningKnowledge,
    model_output_runs: dependencies.modelOutputRuns,
    roots: dependencies.roots,
    destinations: dependencies.destinations,
    ...(dependencies.unpinnedRelationRoots?.length && { unpinned_relation_roots: dependencies.unpinnedRelationRoots }),
    ...(dependencies.unpinnedMaterializationRoots?.length && { unpinned_materialization_roots: dependencies.unpinnedMaterializationRoots }),
    ...(dependencies.materializedEdges?.length && { materialized_edges: dependencies.materializedEdges }),
    ...(dependencies.taskGates?.length && { task_gates: dependencies.taskGates }),
    ...(dependencies.taskInquiryLinks?.length && { task_inquiry_links: dependencies.taskInquiryLinks }),
    ...(dependencies.uncheckedOverseenActivity && { unchecked_overseen_activity: true }),
  };
}

const stringList = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === "string") ? value as string[] : null;
const isRoot = (value: unknown): value is DeliveredRoot => isRecord(value)
  && typeof value.resource_type === "string" && typeof value.id === "string"
  && (ownGateOf(value.resource_type) && value.gate !== undefined
    // An object delivered through its own gate is recorded whole: its level and grant generation.
    ? value.gate === ownGateOf(value.resource_type) && LEVELS.has(value.level as string) && typeof value.generation === "string" && !!value.generation
    : (value.gate === undefined || (GATED_ROOTS.has(value.resource_type) && GATES.has(value.gate as string)))
      && (value.level === undefined || (GATED_ROOTS.has(value.resource_type) && LEVELS.has(value.level as string))
        // A bare object given at summary level (from version 22).
        || (!GATED_ROOTS.has(value.resource_type) && value.gate === undefined && value.level === "summary"))
      && (value.generation === undefined
        || (DISCUSSION_ROOTS.has(value.resource_type) && value.gate === undefined && value.level === undefined
          && typeof value.generation === "string" && !!value.generation)
        || (value.resource_type === "source_item"
          && (value.gate === "item" || value.gate === "library" || personItemGate(value.gate) || value.gate === MATERIALIZED_GATE)
          && typeof value.generation === "string" && !!value.generation)))
  // An item a delivered object carries is recorded with the generation it was given under.
  && ((value.gate !== MATERIALIZED_GATE && !personItemGate(value.gate))
    || (typeof value.generation === "string" && !!value.generation && LEVELS.has(value.level as string)))
  // A path root is a summary delivery through its own gate.
  && (value.path === undefined || (value.path === true && !!ownGateOf(value.resource_type) && value.gate === ownGateOf(value.resource_type) && value.level === "summary"))
  // So is an object given by its id alone (never a path root).
  && (value.id_only === undefined || (value.id_only === true && value.path === undefined
    && !!ownGateOf(value.resource_type) && value.gate === ownGateOf(value.resource_type) && value.level === "summary"))
  && Object.keys(value).every(key => ["resource_type", "id", "gate", "level", "generation", "path", "id_only"].includes(key));
const possiblyUnpinnedRelation = (root: DeliveredRoot) =>
  !root.gate && (root.resource_type === "space_object" || root.resource_type === "object_relation");

const isOrigin = (value: unknown): value is InternalOrigin => isRecord(value) && typeof value.id === "string"
  && (value.resource_type === "artifact" || value.resource_type === "activity_record"
    || (value.resource_type === "run_event" && typeof value.runId === "string"));

/**
 * A stored record as written by {@link serializeSourceDependencies}, or null
 * when it is not one: a marker no grant can match, a record of another
 * version, or none at all (rows released before Source dependencies were
 * kept). Such a context is never resumed; nothing fills it in after the fact.
 */
export function parseSourceDependencies(value: unknown): SourceDependencies | null {
  if (!isRecord(value) || ![VERSION, 25, 24, 23, 22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2].includes(value.version as number) || !isRecord(value.connections)) return null;
  const connections = value.connections as Record<string, unknown>;
  if (!Object.values(connections).every(revision => Number.isInteger(revision))) return null;
  const notes = stringList(value.notes), learning = stringList(value.learning_knowledge), runs = stringList(value.model_output_runs);
  const destinations = stringList(value.destinations);
  const origins = Array.isArray(value.internal_origins) && value.internal_origins.every(isOrigin) ? value.internal_origins : null;
  const roots = Array.isArray(value.roots) && value.roots.every(isRoot) ? value.roots as DeliveredRoot[] : null;
  if (!notes || !learning || !runs || !origins || !roots || !destinations
    || !destinations.every(destination => DESTINATIONS.includes(destination as RetrievalEgressDestination))) return null;
  // Before version 24 no Task a row was only served through was recorded (a Plan's source Task, a Task's Run list), nor
  // the level a carried Task was read at (a work history needs it in full): a record holding a Task or Plan cannot be
  // judged. From it, each carried Task is recorded with its gate too, and each gate is well formed.
  const taskGatesValue = value.task_gates;
  let taskGates: TaskGate[] = [];
  if ((value.version as number) < TASK_GATED_SINCE) {
    if (taskGatesValue !== undefined || roots.some(root => root.resource_type === "task" || root.resource_type === "plan")) return null;
  } else if (taskGatesValue !== undefined) {
    if (!Array.isArray(taskGatesValue) || !taskGatesValue.length || !taskGatesValue.every(gate => isRecord(gate)
      && typeof gate.id === "string" && !!gate.id && LEVELS.has(gate.level as string)
      && typeof gate.generation === "string" && !!gate.generation
      && Object.keys(gate).every(key => ["id", "level", "generation"].includes(key)))) return null;
    taskGates = sortedTaskGates(taskGatesValue as TaskGate[]);
  }
  const gatedTasks = new Set(taskGates.map(gate => gate.id));
  // From version 25, each link a row was, its Task pinned in full beside it.
  const linksValue = value.task_inquiry_links;
  let taskInquiryLinks: TaskInquiryLinkPin[] = [];
  if (linksValue !== undefined) {
    if ((value.version as number) < TASK_INQUIRY_LINKED_SINCE || !Array.isArray(linksValue) || !linksValue.length
      || !linksValue.every(pin => isRecord(pin) && typeof pin.task === "string" && !!pin.task && typeof pin.thread === "string"
        && !!pin.thread && typeof pin.generation === "string" && !!pin.generation
        && Object.keys(pin).every(key => ["task", "thread", "generation"].includes(key)))) return null;
    taskInquiryLinks = sortedLinkPins(linksValue as TaskInquiryLinkPin[]);
    if (taskInquiryLinks.some(pin => !taskGates.some(gate => gate.id === pin.task && gate.level === "full"))) return null;
  }
  if (roots.some(root => root.resource_type === "task" && !gatedTasks.has(root.id))) return null;
  // Before version 22 a bare root kept no level: one given at summary level is judged as given in full, so a link its
  // walk followed pinned at summary level vouches for nothing (`materializationUnrecorded`). None may name one.
  if ((value.version as number) < BARE_SUMMARY_SINCE
    && roots.some(root => !GATED_ROOTS.has(root.resource_type) && !root.gate && root.level !== undefined)) return null;
  // A Task result's linked Artifact was once given by id and role under a bare root at summary level, judged by its
  // lineage alone — never by its own ACL and generation, so a revocation and re-grant since cannot be told. No read
  // writes such a root any more (it is pinned through the Artifact's own gate, `ownGatedSummary`): one never continues.
  if (roots.some(root => root.resource_type === "artifact" && !root.gate && root.level === "summary")) return null;
  // A Room conversation was once given with its title (an automatic title may be drawn from content the model is not
  // given), and a Room message with its text, whose origin could not be proven (a long paste is merged into it); a build
  // before they were kept apart also recorded a Room conversation as a bare `conversation`. No read writes these any
  // more — a conversation is given as its own record at summary level, a message as its own root (from
  // `ROOM_MESSAGE_ROOTS_SINCE`): an earlier one never continues.
  if (roots.some(root => root.resource_type === "conversation" || (root.resource_type === "room_conversation" && root.level !== "summary")
    || (root.resource_type === "room_message" && ((value.version as number) < ROOM_MESSAGE_ROOTS_SINCE || root.level !== undefined)))) return null;
  // Version 2 named no gate or level: a Source item or link it delivered cannot be judged at its level.
  if (value.version === 2 && roots.some(root => GATED_ROOTS.has(root.resource_type) || root.gate || root.level)) return null;
  // Before version 4 a delivered Run was not pinned to the gate that admitted it, before version 5 not to a
  // generation that cannot repeat, before version 6 the Artifacts and snapshots its text was derived from not to
  // theirs: it cannot be judged.
  if ((value.version as number) < RUN_PINNED_SINCE && roots.some(root => root.resource_type === "run" || root.generation)) return null;
  // Before version 7 a delivered Proposal's text may have been released under its bare root alone; before version 8
  // the objects it was copied from were recorded bare (or a Source item without its generation): it cannot be judged.
  const proposed = roots.some(root => root.resource_type === "proposal");
  if (proposed && (value.version as number) < PROPOSAL_ATTRIBUTED_SINCE) return null;
  if (proposed && (value.version as number) < DIRECT_PINNED_SINCE
    && roots.some(root => isDirectContentRootType(root.resource_type) || root.resource_type === "source_item")) return null;
  // Before version 9 a delivered Plan's planning Runs were bare roots, judged by lineage alone; before version 10 a
  // Plan reduced to its own record still named its planning Run, which the reader may not read: it cannot be judged.
  if ((value.version as number) < PLAN_REDUCED_SINCE && roots.some(root => root.resource_type === "plan")) return null;
  // Before version 10 a bare evidence root may have carried the evidence's text, judged by lineage alone; before
  // version 11 evidence text did not carry the Run that wrote it, and a reduced row still named that Run and its
  // Artifact: it cannot be judged.
  if ((value.version as number) < EVIDENCE_WRITER_SINCE && roots.some(root => root.resource_type === "extracted_evidence")) return null;
  // Before version 12 a Run's text may have been given without the inputs a post-processing writer rendered into it,
  // and evidence with another Run's appended observation: it cannot be judged.
  // Before version 12 a plugin's Agent role was recorded by its key alone, not the Project that offered it.
  if ((value.version as number) < POST_PROCESSING_INPUTS_SINCE
    && roots.some(root => root.resource_type === "run" || root.resource_type === "extracted_evidence"
      || (root.resource_type === "catalog_agent_role" && !!pluginOfAgentRole(root.id))
      // and a Source item the Library listed was not pinned to a generation.
      || (root.resource_type === "source_item" && root.gate === "library"))) return null;
  // Before version 13 a post-processing Run's output (an Artifact it wrote, a Note or other root drawn from it) was given
  // without that Run's closure, and evidence in full with its writer's whole batch record (items and evidence the
  // prefilter never sent): a record holding any evidence root, or a model-output Run beside a root that may be drawn
  // from it, cannot be judged — the Run held through its own gate there may be a later read's of the same Run.
  if ((value.version as number) < ARTIFACT_WRITER_SINCE && (roots.some(root => root.resource_type === "extracted_evidence")
    || (runs.length && roots.some(root => !RUN_CLOSURE_ROOTS.has(root.resource_type))))) return null;
  // Before version 15 the personal retrieval search gave evidence's text under a bare root — its writing Run among model
  // outputs alone, or no producing Run at all (formal manual evidence): a bare evidence root cannot show its text was
  // withheld.
  if ((value.version as number) < SEARCH_RELEASED_SINCE
    && roots.some(root => root.resource_type === "extracted_evidence" && !root.gate)) return null;
  // Before version 14 a Library item was pinned to the item's own read (its connection's owner admitted, a live
  // subscription without the Library enabled counted) and a plugin role to its install and binding alone.
  if ((value.version as number) < LIBRARY_ADMISSION_SINCE
    && roots.some(root => (root.resource_type === "source_item" && root.gate === "library")
      || (root.resource_type === "catalog_agent_role" && !!pluginOfAgentRole(root.id)))) return null;
  // Before version 16 a search hit on a Source item was recorded bare with its snippet given (a citation cannot be told
  // from it), and a Library item's generation could name another channel's open window whose Library was off — closed
  // since, it would match again: neither can be judged.
  const ownReadsUnpinned = (value.version as number) < OWN_READS_PINNED_SINCE;
  if (ownReadsUnpinned && roots.some(root => root.resource_type === "source_item" && (!root.gate || root.gate === "library"))) return null;
  // The v16 boolean does not identify which roots predate the new gate. Preserve its conservative meaning
  // for the roots already in that record. Future merges share only the specific flagged roots.
  const marker = value.unpinned_relation_roots;
  const bare = roots.filter(possiblyUnpinnedRelation);
  // A version 17 record — the only one an Academic read wrote before its summary deliveries were pinned — may hold the
  // paper, person and tie it gave by name as bare roots: any bare Space object or relation of it may be one of them.
  const academicUnpinned = value.version === ACADEMIC_PINNED_SINCE - 1;
  let unpinnedRelationRoots = ownReadsUnpinned || (value.version === 16 && marker === true) || academicUnpinned ? bare : [];
  if ((value.version as number) >= 17 && marker !== undefined) {
    const candidates = new Set(bare.map(rootKey));
    if (!Array.isArray(marker) || !marker.every(root => isRoot(root) && candidates.has(rootKey(root)))) return null;
    if ((value.version as number) >= ACADEMIC_PINNED_SINCE) unpinnedRelationRoots = sortedRoots(marker);
  }
  // Before version 23 a Relations read gave a summary-level row's objects under bare roots: any bare Space object or
  // relation of it may be one of them (a superset of any marker it kept).
  if ((value.version as number) < RELATIONS_SUMMARY_PINNED_SINCE) unpinnedRelationRoots = sortedRoots(bare);
  // Before version 19 no Source item materialized into a delivered object was pinned through its own gate, and a
  // relation's lineage did not walk to the items of the paper it was drawn from; before version 21 the items pinned were
  // not recorded with the root whose walk they were judged for: each root it carried is kept as such.
  const materializationMarker = value.unpinned_materialization_roots;
  const perRoot = (value.version as number) >= MATERIALIZED_PER_ROOT_SINCE;
  let unpinnedMaterializationRoots = perRoot ? [] : sortedRoots(roots.filter(root => !root.path));
  if (materializationMarker !== undefined) {
    const candidates = new Set(roots.map(rootKey));
    if ((value.version as number) < MATERIALIZED_PINNED_SINCE || !Array.isArray(materializationMarker)
      || !materializationMarker.every(root => isRoot(root) && candidates.has(rootKey(root)))) return null;
    if (perRoot) unpinnedMaterializationRoots = sortedRoots(materializationMarker);
  }
  // Each link pinned for a root names a root the record carries and an item it pinned through that item's own gate at
  // the link's level or above; only a version 21 record keeps them.
  const edges = value.materialized_edges;
  let materializedEdges: MaterializedEdgePin[] = [];
  if (edges !== undefined) {
    const carriedKeys = new Set(roots.filter(root => !root.path).map(root => sourcedObjectKey(root)));
    const pinnedAt = materializedPins(roots);
    if (!perRoot || !Array.isArray(edges) || !edges.every(edge => isRecord(edge)
      && typeof edge.root === "string" && carriedKeys.has(edge.root)
      && typeof edge.object === "string" && !!edge.object && typeof edge.item === "string" && !!edge.item
      && LEVELS.has(edge.level as string) && levelCovers(pinnedAt.get(edge.item), edge.level as "full" | "summary")
      && Object.keys(edge).every(key => ["root", "object", "item", "level"].includes(key)))) return null;
    materializedEdges = sortedEdges(edges as MaterializedEdgePin[]);
  }
  // Before version 21 an Activity given only through oversight may have carried the fields it named under no root.
  const overseenMarker = value.unchecked_overseen_activity;
  if (overseenMarker !== undefined && (overseenMarker !== true || (value.version as number) < OVERSEEN_ACTIVITY_REDUCED_SINCE)) return null;
  const uncheckedOverseenActivity = overseenMarker === true || (value.version as number) < OVERSEEN_ACTIVITY_REDUCED_SINCE;
  return {
    connections: connections as Record<string, number>, notes, internalOrigins: origins, learningKnowledge: learning,
    modelOutputRuns: runs, roots, destinations: destinations as RetrievalEgressDestination[],
    ...(unpinnedRelationRoots.length && { unpinnedRelationRoots }),
    ...(unpinnedMaterializationRoots.length && { unpinnedMaterializationRoots }),
    ...(materializedEdges.length && { materializedEdges }),
    ...(taskGates.length && { taskGates }),
    ...(taskInquiryLinks.length && { taskInquiryLinks }),
    ...(uncheckedOverseenActivity && { uncheckedOverseenActivity: true as const }),
  };
}

/** Each Source item a record pinned through its own gate as a delivered object's (`MATERIALIZED_GATE`), at its highest level. */
function materializedPins(roots: readonly DeliveredRoot[]): Map<string, "full" | "summary"> {
  const pinned = new Map<string, "full" | "summary">();
  for (const root of roots) {
    if (root.resource_type !== "source_item" || root.gate !== MATERIALIZED_GATE) continue;
    if (pinned.get(root.id) !== "full") pinned.set(root.id, root.level === "full" ? "full" : "summary");
  }
  return pinned;
}

/** Whether a pin at `held` covers a delivery at `wanted`: one in full covers either level. */
const levelCovers = (held: "full" | "summary" | undefined, wanted: "full" | "summary") => !!held && (held === "full" || wanted === "summary");

/**
 * Whether everything a retained context holds of one Space's Sources may
 * still reach this person, Agent and destination, and if so the record it is
 * held under from now on; null when it may not. The same release as when it
 * was first given (`lineagesRelease`, which holds the connections `FOR SHARE`
 * until the caller's transaction ends, so a withdrawal commits before the
 * answer or after the caller), and every connection still at the revision it
 * was released under. Each delivered root is judged again as it stands now:
 * the read gate and body level it was delivered under (`deliveredRootsUnreadable`:
 * a Project's Source item link as the Project's list shows it, a Source item by
 * the Library's subscription listing or its own read — an archived channel, a
 * subscription that no longer admits it or a body now served only at summary
 * level ends a full delivery), and its current canonical lineage
 * (`currentRootLineages`, every Artifact on the way held `FOR SHARE` so a
 * reverse edge written meanwhile is seen or waits; a Source added to it since
 * must be released too, a root no longer resolvable is not). `destination` is
 * the destination of the launch about to resume the context; without one (a
 * turn being queued, whose Run does not exist yet) each destination the
 * content was released to is judged. A context with connections and no
 * destination that can be judged is not continued. With `lock` (the default)
 * the rows those gates read are held `FOR SHARE` until the caller commits.
 *
 * The returned record is `held` with what this judgement found and released:
 * each connection a root's current lineage carries, at the revision it holds
 * now, and the destination judged. The caller that continues the context or
 * gives it back records that, in the same transaction, for the receiving Run
 * and the retained context, so a Source attached since and released now is
 * pinned at the generation it was released under (a later withdrawal and
 * re-grant stops the next continuation).
 */
export async function sourceDependenciesHeld(
  db: Queryable, spaceId: string, held: SourceDependencies,
  recipient: {
    viewerUserId: string; agentId: string | null; destination?: () => Promise<RetrievalEgressDestination | null>;
    /** The running server's configuration, by which a plugin Role's offer is judged again (`pluginRoleRootGrants`). */
    config?: ServerConfig;
  },
  options: { lock?: boolean } = {},
): Promise<SourceDependencies | null> {
  const lock = options.lock ?? true;
  // A record that may hold Relations content under bare roots (before version 16) is continued only without any.
  if (held.unpinnedRelationRoots?.length && await legacyRelationRoots(db, spaceId, held.unpinnedRelationRoots)) return null;
  const lineage: ObjectSourceLineage = {
    connections: Object.keys(held.connections).sort(), notes: held.notes, internalOrigins: held.internalOrigins,
    learningKnowledge: held.learningKnowledge, modelOutputRuns: held.modelOutputRuns,
  };
  // The delivered roots' own gates first (items before the Artifacts their edges name, as a Source writer takes them).
  if ((await deliveredRootsUnreadable(db, spaceId, recipient.viewerUserId, held.roots, lock, recipient.config, held.taskGates ?? [],
    held.taskInquiryLinks ?? [])).size) return null;
  // A path root delivered none of its content: its gate is judged above, its lineage is not.
  const carried = held.roots.filter(root => !root.path);
  const found = carried.length ? await currentRootLineages(db, spaceId, carried, lock) : new Map<string, ResolvedObjectSourceLineage | null>();
  if (!found) return null;
  // A record that predates the pinning of materialized Source items is continued only while none of its roots' lineages
  // walks a materialization link now; a delivered object's linked items are each one it recorded through its own gate.
  if (held.unpinnedMaterializationRoots?.some(root => !!found.get(sourcedObjectKey(root))?.materialized?.length)) return null;
  if (materializationUnrecorded(carried, found, held.materializedEdges ?? [])) return null;
  // A formal daily briefing given in full names each Artifact its writer recorded: every one it names now must be one the
  // record pinned through that Artifact's own gate (judged above) — a rewrite of the same day naming another stops it.
  if (await briefingArtifactsUnpinned(db, spaceId, held.roots)) return null;
  // The own-gated Artifacts judged again under the lock that holds their body: the first judgement held them only
  // `FOR KEY SHARE`, which an in-place body or version-proof write does not wait for.
  if (lock && (await ownArtifactsChanged(db, spaceId, recipient.viewerUserId, held.roots)).size) return null;
  // Each judged at the level it was given at: an Activity given at summary level is no internal origin of itself.
  const current = carried.map(root => givenLineage(root, found.get(sourcedObjectKey(root))));
  if (current.some(value => !value)) return null;
  // A Source post-processing Run whose output a root's current lineage carries — one a formal daily briefing names
  // since it was delivered — is given only with that Run walked through its own gate (`personalSourceRelease`): one the
  // record neither carried then nor holds through that gate stops the context.
  const walked = new Set(held.roots.filter(root => root.resource_type === "run" && root.gate === "run").map(root => root.id));
  const recorded = new Set(held.modelOutputRuns);
  const added = sortedUnique(current.flatMap(value => value!.modelOutputRuns ?? [])).filter(run => !recorded.has(run) && !walked.has(run));
  if (added.length && (await postProcessingRuns(db, spaceId, added)).size) return null;
  const lineages = [lineage, ...current as ObjectSourceLineage[]];
  const sourced = lineages.some(value => value.connections.length > 0);
  const destinations: Array<RetrievalEgressDestination | null> = !sourced ? ["internal_process"]
    : recipient.destination ? [await recipient.destination()] : held.destinations;
  if (!destinations.length) return null;
  for (const destination of destinations) {
    if (!destination) return null;
    const verdicts = await lineagesRelease(db, spaceId, lineages, { viewerUserId: recipient.viewerUserId, agentId: recipient.agentId, destination });
    if (verdicts.some(verdict => verdict !== null)) return null;
  }
  // Every connection judged (held ones and any a root's current lineage carries), at the revision it has
  // under the release's share lock: the held ones must still be where they were released.
  const now = await pinSourceDependencies(db, spaceId, lineages, null);
  if (Object.entries(held.connections).some(([id, revision]) => revision < 0 || now.connections[id] !== revision)) return null;
  const judged = sourced ? destinations as RetrievalEgressDestination[] : [];
  return mergeSourceDependencies(held, { ...now, roots: [], destinations: sortedUnique(judged) as RetrievalEgressDestination[] });
}

/**
 * Whether a formal daily briefing the record delivered in full (`activity`, its own gate at full level) now names an
 * Artifact (`dailyBriefingOrigins`) the record does not hold through that Artifact's own gate.
 */
async function briefingArtifactsUnpinned(db: Queryable, spaceId: string, roots: readonly DeliveredRoot[]): Promise<boolean> {
  const briefings = sortedUnique(roots.filter(root => root.resource_type === "activity" && isOwnGated(root) && root.level === "full").map(root => root.id));
  if (!briefings.length) return false;
  const pinned = new Set(roots.filter(root => root.resource_type === "artifact" && isOwnGated(root)).map(root => root.id));
  return [...(await dailyBriefingOrigins(db, spaceId, briefings)).values()]
    .some(origin => !origin || origin.artifactIds.some(id => !pinned.has(id)));
}

/**
 * Whether a flagged bare root is a person, an organization or an affiliation that a Relations read could have
 * given with its body (before version 16) or at summary level without pinning it (before version 23), or a paper,
 * authorship or citation an Academic read gave without pinning it (before version 18). The root's type is stable, so
 * this check takes no lock.
 */
async function legacyRelationRoots(db: Queryable, spaceId: string, roots: readonly DeliveredRoot[]): Promise<boolean> {
  const ids = (type: string) => sortedUnique(roots.filter(root => root.resource_type === type).map(root => root.id));
  const objects = ids("space_object"), relations = ids("object_relation");
  if (!objects.length && !relations.length) return false;
  return (await db.query(
    `SELECT 1 FROM space_objects so WHERE so.space_id=$1 AND so.id=ANY($2::varchar[])
        AND (so.object_type IN ('person','organization')
          OR EXISTS (SELECT 1 FROM academic_papers ap WHERE ap.space_id=so.space_id AND ap.object_id=so.id))
     UNION ALL
     SELECT 1 FROM object_relations WHERE space_id=$1 AND id=ANY($3::varchar[]) AND link_type IN ('affiliated_with','authored_by','cites')
     LIMIT 1`, [spaceId, objects, relations])).rows.length > 0;
}

/**
 * The current lineage of `roots`. With `lock`, every Artifact on the way is
 * held `FOR SHARE` and the lineage resolved again, until it names no Artifact
 * not yet held: a writer of a reverse edge into a held Artifact (a Source
 * item naming it as its summary, a snapshot, provenance, a research origin —
 * `artifacts.lineage_revision`, migration 0039) then commits before this
 * resolution or waits for the caller's commit. Under REPEATABLE READ such a
 * write committed after the snapshot fails the lock with 40001 and the read
 * runs again. Null when the lineage still grew after four rounds.
 */
/**
 * `objectSourceLineage` for the model channel. A Run a row carries the text of
 * (its prompt, instruction or output, a Plan its planning Run wrote, a work
 * event it recorded) is the Run's model output: the row is released only as
 * the Run's other output is (`modelOutputRuns`, `releasableModelOutputRuns`) —
 * never a context-tainted Run's text, a personal Assistant Run's only once it
 * settled with attributable inputs — and otherwise stays on the person's card
 * (`source_not_released`). Other readers keep treating a Run as domain-owned;
 * a row that only names a Run (`namedOnly`) lends it nothing. A Space object a
 * formal Source materialization wrote from Source items (an academic paper,
 * `academic/paperMaterializer.ts`: the item that created it and every later item
 * merged into it) carries each item it links (`source_item_references`) with its
 * lineage here — the fields those items filled are released only as their
 * connections are — beside what its own metadata names; other readers keep its
 * metadata alone. A linked item that cannot be resolved withholds it.
 */
export async function modelSourceLineage(
  db: Queryable, spaceId: string, refs: readonly SourcedObjectRef[],
): Promise<Map<string, ResolvedObjectSourceLineage | null>> {
  const found = await objectSourceLineage(db, spaceId, refs, { materialized: true });
  for (const id of sortedUnique(refs.filter(ref => ref.resource_type === "run").map(ref => ref.id))) {
    const key = sourcedObjectKey({ resource_type: "run", id });
    const lineage = found.get(key);
    if (lineage) found.set(key, { ...lineage, modelOutputRuns: sortedUnique([...lineage.modelOutputRuns ?? [], id]) });
  }
  // An Activity (its B11 type, which other readers keep as domain-owned) carries its formal record's lineage here:
  // the Run that produced it (`activity_record`: `source_run_id` as a model output, the record as an internal
  // origin), so its text is released only as that Run's output is. A record that cannot be resolved withholds it.
  const activities = sortedUnique(refs.filter(ref => ref.resource_type === "activity").map(ref => ref.id));
  if (activities.length) {
    const formal = await objectSourceLineage(db, spaceId, activities.map(id => ({ resource_type: "activity_record", id })), { materialized: true });
    for (const id of activities) {
      const key = sourcedObjectKey({ resource_type: "activity", id });
      const own = found.get(key), record = formal.get(sourcedObjectKey({ resource_type: "activity_record", id }));
      const materialized = sortedUnique([...own?.materialized ?? [], ...record?.materialized ?? []]);
      const edges = [...new Map([...own?.materializedEdges ?? [], ...record?.materializedEdges ?? []]
        .map(edge => [`${edge.object}\u0000${edge.item}`, edge])).entries()].sort(([x], [y]) => x.localeCompare(y)).map(([, edge]) => edge);
      found.set(key, own && record ? {
        ...own,
        connections: sortedUnique([...own.connections, ...record.connections]),
        notes: sortedUnique([...own.notes, ...record.notes]),
        refs: [...own.refs, ...record.refs],
        internalOrigins: [...own.internalOrigins ?? [], ...record.internalOrigins ?? []],
        learningKnowledge: sortedUnique([...own.learningKnowledge ?? [], ...record.learningKnowledge ?? []]),
        modelOutputRuns: sortedUnique([...own.modelOutputRuns ?? [], ...record.modelOutputRuns ?? []]),
        ...(materialized.length && { materialized }),
        ...(edges.length && { materializedEdges: edges }),
      } : null);
    }
  }
  return found;
}

type GivenObject = SourcedObjectRef & { contentRead?: false; ownGate?: true; idOnly?: true; gate?: string; level?: string; id_only?: true };
/**
 * The lineage an object is judged by as a row gave it. An Activity given by its id alone through its own gate at
 * summary level (`ownGatedId`: no name, state or text of it) is held there at summary level, pinned to the reader's
 * generation, and is no copy of its own record: that record is no internal origin of what the row gave
 * (`modelSourceLineage` names it one, read in full, for an Activity's text or name — a summary-level `activity.list` row
 * still needs it). The other Sources it carries — its producing Run's output, the connections and Notes it was drawn
 * from, any other origin — are still judged by their own gates.
 */
function givenLineage<T extends ObjectSourceLineage>(object: GivenObject, lineage: T | null | undefined): T | null {
  if (!lineage || !activityIdOnly(object)) return lineage ?? null;
  return { ...lineage, internalOrigins: (lineage.internalOrigins ?? []).filter(origin => !(origin.resource_type === "activity_record" && origin.id === object.id)) };
}
/** An Activity given by its id alone through its own gate at summary level: a pointer (`ownGatedId`) or a root recorded so. */
const activityIdOnly = (object: GivenObject) => object.resource_type === "activity" && (object.gate !== undefined
  ? object.gate === ownGateOf("activity") && object.level === "summary" && object.id_only === true
  : !!object.ownGate && object.contentRead === false && object.idOnly === true);
/** The key a pointer's release verdict is kept under: an Activity given by its id alone is judged apart from one given otherwise. */
const givenKey = (pointer: GivenObject) => `${sourcedObjectKey(pointer)}${activityIdOnly(pointer) ? "|id" : ""}`;

/**
 * The level at which a row gave a pointer's content: summary for one given at summary level through its own gate
 * (`ownGatedSummary`) or a Source item or link every gate of the row delivered at summary level, full otherwise.
 */
function pointerLevel(pointer: SourcedObjectRef & { contentRead?: false }, gates: readonly DeliveredSourceGate[]): "full" | "summary" {
  if (pointer.contentRead === false) return "summary";
  const matched = gates.filter(gate => gate.resource_type === pointer.resource_type && gate.id === pointer.id);
  return matched.length && matched.every(gate => gate.level === "summary") ? "summary" : "full";
}

/**
 * The Source item roots a row's delivery adds for the formal materialization links its content walked: for each object
 * the row carries, every link its lineage walk followed (`materializedEdges`: the object's own, a paper a relation was
 * drawn from, any reached on the way within the walk's bounds), the linked item through its own gate at the level the
 * row gave that object at (`MATERIALIZED_GATE`). A read's path object carries no content and adds none.
 */
function materializedRoots(carried: ReadonlyArray<{ lineage: ObjectSourceLineage | null | undefined; level: "full" | "summary" }>): DeliveredRoot[] {
  return carried.flatMap(({ lineage, level }) => (lineage?.materializedEdges ?? [])
    .map((edge): DeliveredRoot => ({ resource_type: "source_item", id: edge.item, gate: MATERIALIZED_GATE, level })));
}

/**
 * Whether a root's current lineage walks a formal materialization link (`materializedEdges`) the record did not pin for
 * that root (`MaterializedEdgePin`: the same object and item, at the level the root was delivered at or above): one merged
 * since (on the same connection or another) into an object the root carries or reaches, or one only another root of the
 * record pinned — an item pinned when a paper was read on its own vouches nothing for a relation drawn from it that was
 * delivered without it. The caller resolved `found` holding the objects' merge rows (`holdMaterializedObjects`,
 * `currentRootLineages`), so a merge commits before this answer or after the caller.
 */
function materializationUnrecorded(
  carried: readonly DeliveredRoot[], found: ReadonlyMap<string, ResolvedObjectSourceLineage | null>, pins: readonly MaterializedEdgePin[],
): boolean {
  const pinned = new Map<string, "full" | "summary">();
  for (const pin of pins) {
    const key = JSON.stringify([pin.root, pin.object, pin.item]);
    if (pinned.get(key) !== "full") pinned.set(key, pin.level);
  }
  return carried.some(root => {
    const key = sourcedObjectKey(root);
    return (found.get(key)?.materializedEdges ?? [])
      .some(edge => !levelCovers(pinned.get(JSON.stringify([key, edge.object, edge.item])), root.level ?? "full"));
  });
}

async function currentRootLineages(
  db: Queryable, spaceId: string, roots: readonly SourcedObjectRef[], lock: boolean,
): Promise<Map<string, ResolvedObjectSourceLineage | null> | null> {
  let found = await modelSourceLineage(db, spaceId, roots);
  if (!lock) return found;
  const held = new Set<string>(), papers = new Set<string>();
  // A delivered Artifact root is held with its lineage's first round, whether or not its lineage names it.
  const rootArtifacts = roots.filter(root => root.resource_type === "artifact").map(root => root.id);
  for (let round = 0; round < 4; round++) {
    // Each Space object on the way first: its paper row and Source record, which a formal merge updates before it links
    // a Source item to it (`holdMaterializedObjects`), so a merge committed meanwhile is seen in the next round or waits
    // for the caller.
    const objects = lineageSpaceObjects(found.values()).filter(id => !papers.has(id));
    const fresh = sortedUnique([...lineageArtifacts(found.values()), ...rootArtifacts]).filter(id => !held.has(id));
    if (!fresh.length && !objects.length) return found;
    await holdMaterializedObjects(db, spaceId, objects);
    objects.forEach(id => papers.add(id));
    await lockLineageArtifacts(db, spaceId, fresh);
    fresh.forEach(id => held.add(id));
    found = await modelSourceLineage(db, spaceId, roots);
  }
  return null;
}

/** Every Artifact a resolved lineage walked through, its roots included. */
function lineageArtifacts(lineages: Iterable<ObjectSourceLineage | null | undefined>): string[] {
  return sortedUnique([...lineages].flatMap(lineage => (lineage as ResolvedObjectSourceLineage | null | undefined)?.refs ?? [])
    .filter(ref => ref.resource_type === "artifact").map(ref => ref.id));
}

/**
 * Holds `FOR SHARE`, in one id-ordered statement and before any Source connection the caller locks, the
 * Projects a formal Source writer takes before those connections: each Source item link's Project (a Project
 * before its binding, `updateProjectSourceBinding`) and each connection's own Project (`lockMonitorParent`:
 * the Project, then the connection, then its channels). A monitor change then commits before the release or
 * waits for its commit, rather than deadlocking with the reader's later Project pin (`pinReaderAuthority`).
 * Under REPEATABLE READ a connection moved to another Project after the snapshot fails its own lock with 40001.
 */
async function lockSourceProjects(
  db: Queryable, spaceId: string, links: readonly string[], connections: readonly string[], items: readonly string[] = [],
  projects: readonly string[] = [],
) {
  if (!links.length && !connections.length && !items.length && !projects.length) return;
  await db.query(
    `SELECT p.id FROM projects p WHERE p.space_id=$1
        AND (p.id=ANY($5::varchar[])
          OR p.id IN (SELECT project_id FROM project_source_item_links WHERE space_id=$1 AND id=ANY($2::varchar[]))
          OR p.id IN (SELECT c.project_id FROM source_connections c WHERE c.space_id=$1 AND c.project_id IS NOT NULL
            AND (c.id=ANY($3::varchar[])
              OR c.id IN (SELECT i.connection_id FROM source_items i WHERE i.space_id=$1 AND (i.id=ANY($4::varchar[])
                OR i.id IN (SELECT source_item_id FROM project_source_item_links WHERE space_id=$1 AND id=ANY($2::varchar[])))))))
      ORDER BY p.id FOR SHARE`, [spaceId, [...links], [...connections], [...items], [...projects]]);
}

/** Holds these Artifacts `FOR SHARE` in id order: a reverse-edge writer advancing their `lineage_revision` waits. */
async function lockLineageArtifacts(db: Queryable, spaceId: string, ids: readonly string[]) {
  if (ids.length) await db.query("SELECT id FROM artifacts WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, [...ids]]);
}

/**
 * The delivered roots that no longer pass the read gate, at the body level,
 * they were delivered under (by `rootKey`). A Project's Source item link
 * (`project_link`) as the Project's item list shows it
 * (`projectSourceItemLinkReadableClause`: link and binding active, the item
 * live and readable, delivered to Project members by its binding or admitted
 * by connection and subscription; and the Project itself read), the item it
 * carries with it; a Source item listed by the Library (`library`: a live
 * subscription with the Library enabled, or a delivered window) or read on
 * its own (`item`: also its connection's owner). A full delivery also needs
 * the item's body still served in full; a summary delivery only the gate. A
 * link recorded without a gate is judged by the Project list's. A Source item
 * another read only cites (a Brief's citation: no gate or level recorded, no
 * item body delivered) is judged, like every other root, by its lineage alone,
 * as the citing read's own gate judged it. With `lock`, the
 * links, bindings, Projects and the reader's Project membership, items and
 * the reader's grants on them, the channels of their connections and the
 * reader's subscriptions and delivered windows are held `FOR SHARE`, so a
 * change to any of them commits before this answer or after the caller (a
 * REPEATABLE READ caller whose snapshot predates it fails with 40001).
 */
async function deliveredRootsUnreadable(
  db: Queryable, spaceId: string, userId: string, roots: readonly DeliveredRoot[], lock: boolean, config?: ServerConfig,
  taskGates: readonly TaskGate[] = [],
  /** Each Task–Inquiry Thread link a row was (`taskInquiryLinks`): still read whole, its Thread at the same generation. */
  taskInquiryLinks: readonly TaskInquiryLinkPin[] = [],
): Promise<Set<string>> {
  // The Source rows a Research output delivered through its own gate rests on — the items its calls read, its channels'
  // connections and what its reports cite (`researchSourceHolds`) — held with the delivered Source roots in their
  // writers' order, before the Artifact is judged below (`artifactRootGrants`, its Research generation): a revocation of
  // one committed after the snapshot fails the read with 40001, one arriving later waits for the caller.
  const research = lock ? await researchSourceHolds(db, spaceId, roots.filter(root => isOwnGated(root) && root.resource_type === "artifact").map(root => root.id))
    : undefined;
  const failed = await sourceRootsUnreadable(db, spaceId, userId, roots, lock, research);
  // A Project Folder through the Folder read gate the Project page lists it by, its Project then the Folder held
  // (`readableProjectFolders`): one unregistered since it was read is neither given nor kept. A Folder has no Source
  // lineage, so this gate alone judges it.
  const folders = roots.filter(root => root.resource_type === "project_folder");
  if (folders.length) {
    const readable = await readableProjectFolders(db, spaceId, userId, folders.map(root => root.id), lock);
    for (const root of folders) if (!readable.has(root.id)) failed.add(rootKey(root));
  }
  // A Room conversation and a message a person wrote in one, through the read gates the Room's own reads apply
  // (`readableRoomConversationRoots`: an active conversation of an active Room, the reader on its roster, in its
  // Project and inside its audience; the message still on the visible transcript and still one the model may be given,
  // `modelRoomMessageSql`), each Room, then conversation, then message held: one archived, deleted, frozen away or taken
  // off the transcript since it was read is neither given nor kept. Neither has Source lineage (a conversation's own
  // record, a person's own text in the Room), so this gate alone judges them; the Room and Project grant
  // generations stay pinned by the Team reader authority. After the Folders (Project → Folder), before any Run
  // (Room → Run, the order "Continue anyway" takes).
  const conversations = roots.filter(root => root.resource_type === "room_conversation");
  const roomMessages = roots.filter(root => root.resource_type === "room_message");
  if (conversations.length || roomMessages.length) {
    const readable = await readableRoomConversationRoots(db, spaceId, userId,
      { conversations: conversations.map(root => root.id), messages: roomMessages.map(root => root.id) }, lock);
    for (const root of conversations) if (!readable.conversations.has(root.id)) failed.add(rootKey(root));
    for (const root of roomMessages) if (!readable.messages.has(root.id)) failed.add(rootKey(root));
  }
  // A direct chat and a message of one (`sessions.list` / `sessions.get` / `sessions.messages`), through the gate those
  // reads apply (`readableDirectSessionRoots`: the person's own active chat outside any Room, in a Project they read; the
  // message still on its visible transcript), the chat then its messages held: one archived, deleted or moved out of
  // reach, or a message that left the visible branch since it was read, is neither given nor kept. They carry no Source
  // lineage of their own, so this gate alone judges them; a record written before it existed names the same bare roots
  // and is judged the same way. Beside the Room conversations (a chat's writers take its row before its messages).
  const chats = roots.filter(root => root.resource_type === "session" && !root.gate);
  const chatMessages = roots.filter(root => root.resource_type === "message" && !root.gate);
  if (chats.length || chatMessages.length) {
    const readable = await readableDirectSessionRoots(db, spaceId, userId,
      { sessions: chats.map(root => root.id), messages: chatMessages.map(root => root.id) }, lock);
    for (const root of chats) if (!readable.sessions.has(root.id)) failed.add(rootKey(root));
    for (const root of chatMessages) if (!readable.messages.has(root.id)) failed.add(rootKey(root));
  }
  // After the Source rows (whose writers never take a Run) and before any Artifact on the lineage (a Run's
  // settlement writes its Artifacts while it holds the Run): each Run, then snapshot, then Artifact delivered
  // through its own gate, still read by the reader in full, at the generation it was delivered under: a Run whose
  // text a row carried, an upstream Run, Artifact or snapshot that text was derived from. Only an object read in
  // full carries its content, so nothing less is delivered.
  const owned = roots.filter(isOwnGated);
  // A Space object (a Note, a Knowledge item, a claim…) a row carried as a bare root — given through its read's own
  // gate, or recorded before that read pinned it through the object's (an earlier `notes.get`) — is judged by the same
  // formal gate as the person alone (`directContentRootGrants`, in the one batch of Space objects `ownRootGrants` locks):
  // one the person no longer reads at all (a share revoked, made private, deleted) is neither given nor kept, whatever
  // level or generation it was given at, since a bare root pinned neither.
  const bareObjects = roots.filter(root => root.resource_type === "space_object" && !root.gate);
  if (owned.length || bareObjects.length) {
    const now = await ownRootGrants(db, spaceId, userId, owned, lock, config, bareObjects.map(root => root.id));
    for (const root of owned) if (!rootGrantHolds(root, now.get(sourcedObjectKey(root)))) failed.add(rootKey(root));
    for (const root of bareObjects) if (!now.has(sourcedObjectKey(root))) failed.add(rootKey(root));
  }
  const noteRoots = roots.filter(root => root.resource_type === "space_object" || root.resource_type === "note");
  const allowedNotes = await noteAgentReadableIds(db, spaceId, noteRoots.map(root => root.id), true, lock);
  for (const root of noteRoots) if (!allowedNotes.has(root.id)) failed.add(rootKey(root));
  // A discussion thread and a comment of one an annotation's discussion read gave (`reader.annotations.threads`), after
  // the annotations they are on (held above, as their writers take the annotation first): the thread still not archived
  // and the comment still active in it, each at the generation it was given under (`readableReaderDiscussionRoots`; one
  // recorded without a generation proves none). Archiving that thread alone, or that comment alone — or restoring it,
  // or rewriting the comment, since it was given — stops a context given it, though the annotation and its document stay
  // readable; they carry no Source lineage of their own (the annotation's document is pinned beside them), so this gate
  // alone judges them.
  const threads = roots.filter(root => root.resource_type === "reader_comment_thread" && !root.gate);
  const comments = roots.filter(root => root.resource_type === "reader_comment" && !root.gate);
  if (threads.length || comments.length) {
    const readable = await readableReaderDiscussionRoots(db, spaceId,
      { threads: threads.map(root => root.id), comments: comments.map(root => root.id) }, lock);
    for (const root of threads) if (!root.generation || readable.threads.get(root.id) !== root.generation) failed.add(rootKey(root));
    for (const root of comments) if (!root.generation || readable.comments.get(root.id) !== root.generation) failed.add(rootKey(root));
  }
  // A Task through the Task read gate its browser reads apply (`taskReadHolds`: live, and the content ACL — its
  // Project, visibility and the reader's own grant), held first and judged in a later statement: one whose grant was
  // revoked, made private or deleted since it was read is neither given nor kept, though the Space and its Projects
  // stay readable (its lineage is judged after, as for every root). Each Task a row was served through or gave the
  // content of (`taskGates`) must still be read at the level it was recorded at, under the same grant generation (`by
  // `taskGateKey`). Last: a Run's settlement holds the Run before it updates its Task.
  const tasks = roots.filter(root => root.resource_type === "task");
  if (tasks.length || taskGates.length) {
    const held = await taskReadHolds(db, spaceId, userId, [...tasks.map(root => root.id), ...taskGates.map(gate => gate.id)], lock);
    for (const root of tasks) if (!held.has(root.id)) failed.add(rootKey(root));
    for (const gate of taskGates) if (!taskGateHolds(gate, held.get(gate.id))) failed.add(taskGateKey(gate));
  }
  // Each Task–Inquiry Thread link a row was, after its Task: the whole link still read as the browser serves it — recorded,
  // the Thread live and read in full at the generation it was given under (`taskInquiryLinksHeld`). A link removed, a
  // Thread deleted, demoted, revoked or re-granted since stops the context, though both ends may stay readable alone.
  if (taskInquiryLinks.length) {
    const held = await taskInquiryLinksHeld(db, spaceId, userId, taskInquiryLinks, lock);
    for (const pin of taskInquiryLinks) if (held.get(taskInquiryLinkKey(pin)) !== pin.generation) failed.add(linkPinKey(pin));
  }
  // A calendar event through the calendar's own read gate (`readableCalendarEventIds`): one deleted since, or in a
  // calendar the reader no longer reads, is neither given nor kept.
  const events = roots.filter(root => root.resource_type === "calendar_event");
  if (events.length) {
    const readable = await readableCalendarEventIds(db, spaceId, userId, events.map(root => root.id), lock);
    for (const root of events) if (!readable.has(root.id)) failed.add(rootKey(root));
  }
  return failed;
}

/**
 * Of the objects a Reader body read gives (`reader.documents.get`: the Source item, and the body version shown — its
 * Artifact and the snapshot it fell back to), those `userId` reads in full now through the very gates that read's release
 * and continuation judge (`personalSourceRelease`), as the person alone without oversight: the item through the Reader's
 * document gate (`READER_ITEM_GATE`, every internal origin its text was copied from with it), the Artifact through its
 * own gate with its whole Source context (`artifactRootGrants`: its detail's read level — a Source-derived body's
 * reading history, deep-read and analysis context and its origin's level — and a Research output's inputs), the
 * snapshot through its own full read with its connection's consent (`snapshotRootGrants`). Unlocked and unpinned: what a
 * content egress notice of such a read is shown to a member by, when it is written, read back and judged as told
 * (`visibleEgressGroups`). By `sourcedObjectKey`; other types are not judged here.
 */
export async function readerBodyRootsReadable(
  db: Queryable, spaceId: string, userId: string, pointers: readonly SourcedObjectRef[],
): Promise<Set<string>> {
  const of = (type: string) => sortedUnique(pointers.filter(pointer => pointer.resource_type === type).map(pointer => pointer.id));
  const readable = new Set<string>();
  const items: DeliveredRoot[] = of("source_item").map(id => ({ resource_type: "source_item", id, gate: READER_ITEM_GATE, level: "full" }));
  if (items.length) {
    const failed = await sourceRootsUnreadable(db, spaceId, userId, items, false);
    for (const item of items) if (!failed.has(rootKey(item))) readable.add(sourcedObjectKey(item));
  }
  const versions: SourcedObjectRef[] = [
    ...of("artifact").map(id => ({ resource_type: "artifact", id })), ...of("source_snapshot").map(id => ({ resource_type: "source_snapshot", id })),
  ];
  if (versions.length) {
    const held = await ownRootGrants(db, spaceId, userId, versions, false);
    for (const version of versions) if (held.get(sourcedObjectKey(version))?.level === "full") readable.add(sourcedObjectKey(version));
  }
  return readable;
}

/**
 * The delivered own-gated Artifact roots whose hold changed, judged again without taking a lock: for a caller that
 * holds them `FOR SHARE` already (`currentRootLineages`, `lockLineageArtifacts`), so no body, version-proof or
 * policy write can commit between this judgement and the caller's commit.
 */
async function ownArtifactsChanged(
  db: Queryable, spaceId: string, userId: string, roots: readonly DeliveredRoot[],
): Promise<Set<string>> {
  const artifacts = roots.filter(root => isOwnGated(root) && root.resource_type === "artifact");
  const changed = new Set<string>();
  if (!artifacts.length) return changed;
  const now = await artifactRootGrants(db, spaceId, userId, artifacts.map(root => root.id), false);
  for (const root of artifacts) if (!rootGrantHolds(root, now.get(root.id))) changed.add(rootKey(root));
  return changed;
}

/**
 * Whether the reader still holds an object as it was delivered: at its level (in full, or for a summary delivery at
 * any level its gate still serves), at the generation it was delivered under or — for an Artifact whose only change
 * since is the formal critique settlement's append to the version it was delivered at (`appendedFrom`) — at the
 * generation that append was made from.
 */
function rootGrantHolds(root: SourcedObjectRef & { level?: DeliveredRoot["level"]; generation?: string }, current: OwnGrant | undefined): boolean {
  return !!current && (current.level === "full" || root.level === "summary")
    && (current.generation === root.generation || (!!current.appendedFrom && current.appendedFrom === root.generation));
}

type OwnGrant = { level: "full" | "summary"; generation: string; appendedFrom?: string };

/** Whether the reader's current hold on an object serves the level a row gives it at, before any generation is pinned. */
const ownGrantServes = (root: DeliveredRoot, current: OwnGrant | undefined) =>
  !!current && (current.level === "full" || root.level === "summary");

/**
 * The reader's current hold on the objects a row delivered through their own read gate, by `sourcedObjectKey`:
 * Runs (`runRootGrants`), then Source snapshots (`snapshotRootGrants`), then Artifacts (`artifactRootGrants`) —
 * with `lock`, in that order, each type's rows and the reader's grant rows on them in id order.
 */
async function ownRootGrants(
  db: Queryable, spaceId: string, userId: string, roots: readonly SourcedObjectRef[], lock: boolean, config?: ServerConfig,
  /** Space objects judged by their own gate beside the roots (bare roots, `deliveredRootsUnreadable`), in the same batch. */
  bareObjects: readonly string[] = [],
): Promise<Map<string, OwnGrant>> {
  const ids = (type: string) => roots.filter(root => root.resource_type === type).map(root => root.id);
  const held = new Map<string, OwnGrant>();
  // A plugin Role through the Project that offered it first, by the offer's own judgement (the server's configuration):
  // its plugin and binding writers take no other root.
  const roles = ids("catalog_agent_role");
  if (roles.length) {
    for (const [id, grant] of await pluginRoleRootGrants(db, spaceId, userId, roles, lock, config)) held.set(sourcedObjectKey({ resource_type: "catalog_agent_role", id }), grant);
  }
  // Discover relation endpoints and sources before locking Space objects. The incoming Note link writer
  // locks both of its roots by ID, so taking a source in a second batch can deadlock with it.
  const { objects, relations } = await relationRootGrants(db, spaceId, userId, ids("object_relation"), lock, [...ids("space_object"), ...bareObjects]);
  for (const [id, grant] of objects) held.set(sourcedObjectKey({ resource_type: "space_object", id }), grant);
  for (const [id, grant] of relations) held.set(sourcedObjectKey({ resource_type: "object_relation", id }), grant);
  // The remaining direct-provenance objects (and Reader annotations) precede Runs, snapshots and Artifacts.
  for (const type of Object.keys(OWN_CONTENT_ROOT_TABLES) as Array<keyof typeof OWN_CONTENT_ROOT_TABLES>) {
    if (type === "space_object") continue;
    const wanted = ids(type);
    if (!wanted.length) continue;
    for (const [id, grant] of await directContentRootGrants(db, spaceId, userId, type, wanted, lock)) held.set(sourcedObjectKey({ resource_type: type, id }), grant);
  }
  for (const [type, grants] of [
    ["run", runRootGrants], ["source_snapshot", snapshotRootGrants], ["artifact", artifactRootGrants],
  ] as const) {
    const wanted = ids(type);
    if (!wanted.length) continue;
    for (const [id, grant] of await grants(db, spaceId, userId, wanted, lock)) held.set(sourcedObjectKey({ resource_type: type, id }), grant);
  }
  return held;
}

/**
 * The generation a Source item root is pinned to by the gate it was delivered through: the Library's or its own read's,
 * and for a read as the person alone (`OWN_ITEM_GATE`, or the Reader's `READER_ITEM_GATE` by the admission its document
 * gate reads) that of each internal origin its text was copied from too.
 * A full delivery through its own read (a Reader body, `reader.documents.get`) is pinned to its excerpt's revision as
 * well (`source_items.excerpt_revision`, migration 0053): the excerpt is overwritten in place, so any change of it since
 * — restored or not — means the text given may no longer be the item's.
 */
const rootItemGeneration = (root: DeliveredRoot, item: ItemGeneration, origins?: { generation: string }) =>
  root.gate === "library" ? item.libraryGeneration
    : personItemGate(root.gate)
      ? `${root.gate === READER_ITEM_GATE ? item.readerGeneration : item.generation}|${origins?.generation ?? "origins:?"}${root.level === "full" ? `|excerpt:${item.excerptRevision}` : ""}`
      : item.generation;
/** A Source item's generations as `rootItemGeneration` reads them (`itemGenerationColumnsSql`). */
type ItemGeneration = { generation: string; libraryGeneration: string; readerGeneration: string; excerptRevision: number };
const itemGenerationColumnsSql = (alias: string) =>
  `${itemGenerationSql(alias)} AS generation, ${itemGenerationSql(alias, "library")} AS library_generation,
   ${itemGenerationSql(alias, "consent")} AS reader_generation, ${alias}.excerpt_revision`;

/**
 * For Source items named through their own read as the person alone (`OWN_ITEM_GATE`), by id: whether every internal
 * origin the item's text was copied from (its lineage's `internalOrigins`: an Activity, a Run whose event was
 * normalized, an Artifact) is read in full as the person alone (`readableInternalOrigins` without oversight), and the
 * generation of those origins (`internalOriginGenerations`: each one's `access_revision` and the reader's grant on it).
 * An item whose lineage cannot be resolved is not held. With `lock`, the origins and the reader's grants on them are
 * held `FOR SHARE` after the items (`lockInternalOrigins`, the evidence gate's order), so an origin's withdrawal
 * commits before this answer or waits for the caller.
 */
async function ownItemOrigins(
  db: Queryable, spaceId: string, userId: string, ids: readonly string[], lock: boolean,
): Promise<Map<string, { held: boolean; generation: string }>> {
  const wanted = sortedUnique(ids);
  if (!wanted.length) return new Map();
  const resolve = () => ownItemLineage(db, spaceId, wanted);
  let lineage = await resolve();
  if (lock) {
    await lockInternalOrigins(db, spaceId, userId, lineage);
    // An item whose origins changed between the walk and the lock is judged by what the lock holds now.
    lineage = await resolve();
  }
  const generations = await internalOriginGenerations(db, spaceId, userId, lineage);
  const readable = await readableInternalOrigins(db, { spaceId, userId }, [...lineage.values()].flatMap(value => value?.internalOrigins ?? []), { includeOversight: false });
  return new Map(wanted.map(id => {
    const value = lineage.get(id);
    return [id, {
      held: !!value && (value.internalOrigins ?? []).every(origin => readable.has(sourcedObjectKey(origin))),
      generation: `origins:${originsGeneration(value, generations)}`,
    }];
  }));
}

/** The Source items, snapshots and connections resolved lineages visit, each sorted. */
function lineageSources(lineage: ReadonlyMap<string, ResolvedObjectSourceLineage | null>) {
  const values = [...lineage.values()];
  const refs = (type: string) => sortedUnique(values.flatMap(value => value?.refs.filter(ref => ref.resource_type === type).map(ref => ref.id) ?? []));
  return {
    items: refs("source_item"), snapshots: refs("source_snapshot"),
    connections: sortedUnique([...refs("source_connection"), ...values.flatMap(value => value?.connections ?? [])]),
  };
}

/** Each Source item's resolved lineage (`objectSourceLineage`), by id; null when it cannot be resolved. */
async function ownItemLineage(db: Queryable, spaceId: string, ids: readonly string[]) {
  const found = await objectSourceLineage(db, spaceId, ids.map(id => ({ resource_type: "source_item", id })));
  return new Map(ids.map(id => [id, found.get(sourcedObjectKey({ resource_type: "source_item", id })) ?? null]));
}

/** A grant generation: the object's own `access_revision` and the reader's active grant row on it with its revision. */
const generationSql = (alias: string, type: string) => `${alias}.access_revision::text || '|' || ${grantGenerationSql(alias, type)}`;

/**
 * The generation an Artifact had just before the formal critique settlement appended its limitations, when that
 * append is the Artifact's last change (`synthesisCoordinator.ts`, `critique_limitations`): the append advanced
 * `access_revision` by exactly one from `from_revision` (migration 0043 also advances it on any write of the record
 * itself), its result is the current body, and it was made by a critique Run whose contract froze this Archive at
 * the version the append was made to. Null otherwise — any later change of the body, policy or record.
 */
const appendedFromSql = (alias: string) => {
  const appended = `${alias}.metadata_json->'critique_limitations'`;
  const research = `critique.contract_snapshot_json->'workflow_input_json'->'project_research'`;
  return `CASE WHEN jsonb_typeof(${appended}->'from_revision')='number' AND jsonb_typeof(${appended}->'to_revision')='number'
      AND ${appended}->>'to_revision'=${alias}.access_revision::text
      AND ${appended}->>'from_revision'=(${alias}.access_revision - 1)::text
      AND ${appended}->>'to_sha256'=encode(sha256(convert_to(${alias}.content, 'UTF8')), 'hex')
      AND EXISTS (SELECT 1 FROM runs critique WHERE critique.space_id=${alias}.space_id AND critique.id=${appended}->>'run_id'
        AND ${research}->>'stage_key'='synthesis_critique' AND ${research}->>'archive_artifact_id'=${alias}.id
        AND ${research}->>'archive_sha256'=${appended}->>'from_sha256')
    THEN (${alias}.access_revision - 1)::text || '|' || ${grantGenerationSql(alias, "artifact")} END`;
};

/**
 * The reader's current hold on Artifacts a Run's text was derived from: each one the reader still reads as its own
 * detail page shows it (`artifactReadLevel`: its content ACL, producing Run's Room, Source-derived context and
 * origin level — that origin read as the person alone too — research and retrieval release gates) and by their own ACL
 * (no oversight), the level its body is
 * served at, and its generation — `artifacts.access_revision` (advanced by any change of its Space, Project,
 * owner, visibility, access level, producing Run or body, migration 0042) with the reader's own active grant row
 * and its revision. With `lock`, the Artifacts and the reader's grants are held as `runRootGrants` holds a Run's,
 * in the formal writer's order (`content.access.update` takes the Artifact `FOR UPDATE`, then its grants); an
 * in-place body write takes no conflicting lock and advances the revision, so a later continuation stops. The
 * Room and origin gates read their own rows unlocked: they are judged again at every continuation. A Research output's
 * generation also names that of everything its unsupervised Research gate reads (`researchInputGenerations`: its calls'
 * Threads, requesting Runs, inputs and the Tasks a Project-less input is read through, its Source items and channels'
 * connections, as the person holds each), read unlocked as those gates are: one revoked and granted again — with no read
 * in between — gives another generation, so a delivery of the output pinned before (its own read, a Task's evaluation
 * evidence or output, a Run text closure that borrowed it) stops, while a receipt pinned before this generation named
 * them never matches it.
 */
async function artifactRootGrants(
  db: Queryable, spaceId: string, userId: string, ids: readonly string[], lock: boolean,
): Promise<Map<string, OwnGrant>> {
  const wanted = sortedUnique(ids);
  if (lock) await lockOwnGated(db, "artifacts", "artifact", spaceId, wanted, userId);
  const { rows } = await db.query<{ id: string; level: string; generation: string; appended_from: string | null }>(
    `SELECT a.id, ${contentAccessLevelSql({ definition: ARTIFACT_ACCESS, alias: "a", userExpr: "$3", includeOversight: false })} AS level,
            ${generationSql("a", "artifact")} AS generation, ${appendedFromSql("a")} AS appended_from
       FROM artifacts a WHERE a.space_id=$1 AND a.id=ANY($2::varchar[])
        AND ${contentReadSql("artifact", "a", "$3", { includeOversight: false })} ORDER BY a.id`,
    [spaceId, wanted, userId]);
  const held = new Map<string, OwnGrant>();
  // A Research output's gate reads its calls' Threads, Runs, inputs and Source items too: their generation is its own.
  const research = await researchInputGenerations(db, spaceId, userId, rows.map(row => row.id));
  for (const row of rows) {
    const detail = await artifactReadLevel(db, { spaceId, userId }, row.id, { includeOversight: false });
    const inputs = research.has(row.id) ? `|${research.get(row.id)}` : "";
    if (detail !== "deny") held.set(row.id, {
      level: detail === "full" && row.level === "full" ? "full" : "summary", generation: `${row.generation}${inputs}`,
      ...(row.appended_from && { appendedFrom: `${row.appended_from}${inputs}` }),
    });
  }
  return held;
}

/**
 * The reader's current hold on Source snapshots a Run's text was derived from: each one the reader still reads on
 * its own in full (`sourceSnapshotFullReadClause`: its ACL and level, its connection live and consenting) and its
 * generation — `source_snapshots.access_revision` (advanced by any change of its Space, Project, owner,
 * visibility, access level, item, connection, body Artifact or hash, migration 0042) with the reader's own active
 * grant row and its revision. With `lock`, held as `artifactRootGrants` holds an Artifact's. A snapshot no longer
 * read in full is not held: only a full one carries its body.
 */
async function snapshotRootGrants(
  db: Queryable, spaceId: string, userId: string, ids: readonly string[], lock: boolean,
): Promise<Map<string, OwnGrant>> {
  const wanted = sortedUnique(ids);
  if (lock) await lockOwnGated(db, "source_snapshots", "source_snapshot", spaceId, wanted, userId);
  const { rows } = await db.query<{ id: string; generation: string }>(
    `SELECT s.id, ${generationSql("s", "source_snapshot")} AS generation
       FROM source_snapshots s WHERE s.space_id=$1 AND s.id=ANY($2::varchar[]) AND ${sourceSnapshotFullReadClause("s", "$3")}
      ORDER BY s.id`, [spaceId, wanted, userId]);
  return new Map(rows.map(row => [row.id, { level: "full" as const, generation: row.generation }]));
}

/**
 * The reader's current hold on Runs a row delivered through their own read gate: for each Run the reader still
 * reads in their own right as its own page shows it — never through the Space's oversight, which is audit and no route
 * to copy a Run out (its level and read both judged with `includeOversight: false`, as `artifactRootGrants` judges an
 * Artifact) — (`runReadSql`: its ACL and its Room; then its domain's gate and level,
 * `domainRunLevel`: a reading method, theme or Note draft Run's dependencies, a comparison Run never in full),
 * the level its text is served at and its grant generation — `runs.access_revision` (advanced by any change of the
 * Run's Space, Project, owner, visibility or access level, migration 0040) with the reader's own active grant row
 * and its `access_revision` (migration 0041: drawn from one sequence on insert and on every update, so a
 * revocation, a re-grant — the formal upsert keeps the row's id — and every `content.access.update` rewrite give
 * a value no earlier state of any grant had, within one millisecond too). With `lock`, the Runs are held
 * `FOR KEY SHARE`, then the reader's grant rows on them `FOR SHARE`, each in id order: the formal writer's order
 * (`content.access.update` takes the Run `FOR UPDATE`, then revokes and upserts its grants; Run creation and
 * grant inheritance write grant rows of a Run no reader holds yet, or wait on the reader's share of the row), so
 * such a change commits before this answer or waits for the caller's commit, and one committed after a
 * REPEATABLE READ caller's snapshot fails the lock with 40001. A Run's own status, output or event writes take
 * no conflicting lock and pass. The domain gates read their own rows unlocked — they are judged again at every
 * continuation — except where a reading Run's model call went: with `lock`, its ModelProviders (`domainRunProviders`),
 * their grants and network profiles are held next (`holdProviderRoutes`), so the gate judges them as they commit.
 */
async function runRootGrants(
  db: Queryable, spaceId: string, userId: string, ids: readonly string[], lock: boolean,
): Promise<Map<string, { level: "full" | "summary"; generation: string }>> {
  const wanted = sortedUnique(ids);
  if (!wanted.length) return new Map();
  if (lock) {
    await db.query("SELECT id FROM runs WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR KEY SHARE", [spaceId, wanted]);
    await db.query(
      `SELECT id FROM content_access_grants WHERE space_id=$1 AND resource_type='run' AND resource_id=ANY($2::varchar[])
          AND grantee_user_id=$3 ORDER BY id FOR SHARE`, [spaceId, wanted, userId]);
  }
  const { rows } = await db.query<RunRecord & { access_level_now: string; generation: string }>(
    `SELECT r.*, ${contentAccessLevelSql({ definition: RUN_ACCESS, alias: "r", userExpr: "$3", includeOversight: false })} AS access_level_now,
            r.access_revision::text || '|' || COALESCE((SELECT g.id || '@' || g.access_revision::text FROM content_access_grants g
              WHERE g.space_id=r.space_id AND g.resource_type='run' AND g.resource_id=r.id AND g.grantee_user_id=$3
                AND g.revoked_at IS NULL ORDER BY g.id LIMIT 1), '-') AS generation
       FROM runs r WHERE r.space_id=$1 AND r.id=ANY($2::varchar[]) AND ${runReadSql("$3", "r", { includeOversight: false })} ORDER BY r.id`,
    [spaceId, wanted, userId]);
  // A reading Run's domain gate judges where its own model call went: its Provider, grant and network route, held
  // after the Runs and grants (`holdProviderRoutes`), so a revocation or route change committed since the snapshot fails
  // the release with 40001 and one arriving later waits — whichever Provider the receiving Run uses.
  if (lock) await holdProviderRoutes(db, spaceId, rows.flatMap(domainRunProviders));
  const held = new Map<string, { level: "full" | "summary"; generation: string }>();
  for (const row of rows) {
    const level = await domainRunLevel(db, row, userId, row.access_level_now === "full" ? "full" : "summary");
    if (level) held.set(row.id, { level: level === "full" ? "full" : "summary", generation: row.generation });
  }
  return held;
}

/**
 * `deliveredRootsUnreadable` for the Source item and link roots. `research`: Source items and connections a delivered
 * Research output rests on (`researchSourceHolds`), held with lock in the same statements, the reader's grants on them
 * too — judged by that output's own gate, not here.
 */
async function sourceRootsUnreadable(
  db: Queryable, spaceId: string, userId: string, roots: readonly DeliveredRoot[], lock: boolean,
  research: ResearchSourceHolds = { items: [], snapshots: [], connections: [], evidence: [] },
): Promise<Set<string>> {
  const of = (type: string) => roots.filter(root => root.resource_type === type);
  // A Source item another read only cites (no gate recorded) is judged by its lineage, as that read's own gate was.
  const gated = roots.filter(root => root.resource_type !== "source_item" || root.gate);
  const links = sortedUnique(of("project_source_item_link").map(root => root.id));
  const items = sortedUnique(of("source_item").filter(root => root.gate).map(root => root.id));
  const failed = new Set<string>();
  // A snapshot delivered through its own gate is held only `FOR KEY SHARE` (`snapshotRootGrants`), which the formal
  // Source item rebind (`PgSourcesRepository.updateItem`: the item, then its snapshots, to another connection) does
  // not wait for. Its item is held here with the gated items, in the rebind's own order (item before snapshot), so a
  // rebind commits before this answer (and advances the snapshot's revision) or after the caller.
  const snapshots = sortedUnique(of("source_snapshot").filter(isOwnGated).map(root => root.id));
  const snapshotItems = lock && snapshots.length ? (await db.query<{ source_item_id: string }>(
    "SELECT DISTINCT source_item_id FROM source_snapshots WHERE space_id=$1 AND id=ANY($2::varchar[]) AND source_item_id IS NOT NULL",
    [spaceId, snapshots])).rows.map(row => row.source_item_id) : [];
  // An item read as the person alone (`OWN_ITEM_GATE`, `READER_ITEM_GATE`): the Source items and snapshots its lineage visits — among them
  // those a Source-derived Artifact it was copied from copies, whose gate that Artifact's body is judged by as the person
  // alone (`normalizedArtifactBodyReadable`) — held with these items in the Source writers' order (items, then snapshots,
  // then the connections), before its internal origins (`ownItemOrigins`), as the evidence gate holds its carried sources.
  const ownItems = sortedUnique(of("source_item").filter(root => personItemGate(root.gate)).map(root => root.id));
  const underlying = lock && ownItems.length ? lineageSources(await ownItemLineage(db, spaceId, ownItems)) : { items: [], snapshots: [], connections: [] };
  const held = sortedUnique([...items, ...snapshotItems, ...underlying.items, ...lock ? research.items : []]);
  const heldSnapshots = sortedUnique([...underlying.snapshots, ...lock ? research.snapshots : []]);
  const heldConnections = sortedUnique([...underlying.connections, ...lock ? research.connections : []]);
  if (!links.length && !held.length && !heldConnections.length && !(lock && research.evidence.length)) return failed;
  if (lock) {
    // The formal writers' order: a Project before its bindings and links (`updateProjectSourceBinding`), a
    // connection before its channels (`lockMonitorParent`, `lockSourceChannelReference`).
    // Every Project a formal writer takes before these links, items' connections and channels, first.
    await lockSourceProjects(db, spaceId, links, heldConnections, held);
    if (links.length) {
      await db.query(
        `SELECT l.id FROM project_source_item_links l
           JOIN project_source_bindings b ON b.space_id=l.space_id AND b.id=l.project_source_binding_id
          WHERE l.space_id=$1 AND l.id=ANY($2::varchar[]) ORDER BY l.id FOR SHARE OF l,b`, [spaceId, links]);
      await db.query(
        `SELECT m.id FROM project_members m WHERE m.space_id=$1 AND m.user_id=$3
            AND m.project_id IN (SELECT project_id FROM project_source_item_links WHERE space_id=$1 AND id=ANY($2::varchar[]))
          ORDER BY m.id FOR SHARE`, [spaceId, links, userId]);
    }
    const itemsOf = `(i.id=ANY($2::varchar[])
          OR i.id IN (SELECT source_item_id FROM project_source_item_links WHERE space_id=$1 AND id=ANY($3::varchar[])))`;
    await db.query(`SELECT i.id FROM source_items i WHERE i.space_id=$1 AND ${itemsOf} ORDER BY i.id FOR SHARE`, [spaceId, held, links]);
    if (heldSnapshots.length) {
      await db.query("SELECT id FROM source_snapshots WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, heldSnapshots]);
    }
    // The reader's grants on the items and snapshots, after them (`content.access.update` takes the object, then its grants).
    await db.query(
      `SELECT g.id FROM content_access_grants g WHERE g.space_id=$1 AND g.grantee_user_id=$4
          AND ((g.resource_type='source_item' AND g.resource_id IN (SELECT i.id FROM source_items i WHERE i.space_id=$1 AND ${itemsOf}))
            OR (g.resource_type='source_snapshot' AND g.resource_id=ANY($5::varchar[])))
        ORDER BY g.id FOR SHARE`, [spaceId, held, links, userId, heldSnapshots]);
    // A snapshot's connection (its consent) with the items' connections.
    const connectionsOf = `(c.id IN (SELECT i.connection_id FROM source_items i WHERE i.space_id=$1 AND ${itemsOf}) OR c.id=ANY($4::varchar[]))`;
    await db.query(
      `SELECT c.id FROM source_connections c WHERE c.space_id=$1 AND ${connectionsOf} ORDER BY c.id FOR SHARE`,
      [spaceId, held, links, heldConnections]);
    await db.query(
      `SELECT ch.id FROM source_channels ch
        WHERE ch.space_id=$1 AND ch.source_connection_id IN (SELECT c.id FROM source_connections c WHERE c.space_id=$1 AND ${connectionsOf})
        ORDER BY ch.id FOR SHARE`, [spaceId, held, links, heldConnections]);
    await db.query(
      `SELECT s.id FROM source_channel_user_subscriptions s WHERE s.space_id=$1 AND s.user_id=$2 ORDER BY s.id FOR SHARE`, [spaceId, userId]);
    await db.query(
      `SELECT w.id FROM source_channel_subscription_windows w WHERE w.space_id=$1 AND w.user_id=$2 ORDER BY w.id FOR SHARE`, [spaceId, userId]);
    // The reader's grants on a Research output's connections (`research`) only now, after the connection rows: the
    // formal policy writer (`ContentAccessService.updatePolicy`) takes a connection `FOR UPDATE` and then rewrites its
    // grants, so a grant held before its connection would wait on that writer while it waits on this share (40P01).
    // The order `lockEvidenceCarriedSources` takes too.
    if (research.connections.length) {
      await db.query(
        `SELECT id FROM content_access_grants WHERE space_id=$1 AND resource_type='source_connection' AND resource_id=ANY($2::varchar[])
            AND grantee_user_id=$3 ORDER BY id FOR SHARE`, [spaceId, [...research.connections], userId]);
    }
    // The evidence rows a Research output's reports cite, after every Source their text was derived from, then the
    // reader's grants on them (`directContentRootGrants`' order for an evidence root).
    if (research.evidence.length) await lockOwnGated(db, "extracted_evidence", "extracted_evidence", spaceId, research.evidence, userId, "SHARE");
  }
  if (!links.length && !items.length) return failed;
  const level = `${contentAccessLevelSql({ definition: SOURCE_ITEM_ACCESS, alias: "i", userExpr: "$3" })}`;
  const linked = new Map<string, { item: string; full: boolean }>();
  if (links.length) {
    const { rows } = await db.query<{ id: string; project_id: string; source_item_id: string; level: string }>(
      `SELECT l.id, l.project_id, l.source_item_id, ${level} AS level FROM project_source_item_links l
         JOIN source_items i ON i.space_id=l.space_id AND i.id=l.source_item_id
        WHERE l.space_id=$1 AND l.id=ANY($2::varchar[]) AND ${projectSourceItemLinkReadableClause("l", "$3")}`,
      [spaceId, links, userId]);
    const projects = new Map<string, boolean>();
    for (const project of sortedUnique(rows.map(row => row.project_id))) projects.set(project, await canAccessProject(db, spaceId, project, userId));
    for (const row of rows) if (projects.get(row.project_id)) linked.set(row.id, { item: row.source_item_id, full: row.level === "full" });
  }
  const read = new Map<string, {
    library: boolean; item: boolean; full: boolean; own: boolean; ownFull: boolean; reader: boolean;
  } & ItemGeneration>();
  if (items.length) {
    const { rows } = await db.query<{
      id: string; library: boolean; item: boolean; level: string; own: boolean; own_full: boolean; reader: boolean; generation: string;
      library_generation: string; reader_generation: string; excerpt_revision: number;
    }>(
      `SELECT i.id, ${sourceItemReadableClause("i", "$3", true)} AS library, ${sourceItemReadableClause("i", "$3", false)} AS item,
              ${level} AS level, ${sourceItemReadableClause("i", "$3", false, { includeOversight: false })} AS own,
              ${sourceItemFullContentReadClause("i", "$3")} AS own_full, ${sourceItemReaderBodyReadClause("i", "$3")} AS reader,
              ${itemGenerationColumnsSql("i")}
         FROM source_items i WHERE i.space_id=$1 AND i.id=ANY($2::varchar[]) AND i.deleted_at IS NULL`,
      [spaceId, items, userId]);
    for (const row of rows) {
      read.set(row.id, {
        library: row.library, item: row.item, full: row.level === "full", own: row.own, ownFull: row.own_full, reader: row.reader,
        generation: row.generation, libraryGeneration: row.library_generation, readerGeneration: row.reader_generation,
        excerptRevision: row.excerpt_revision,
      });
    }
  }
  // An item named through a read as the person alone (its own, or the Reader's): its internal origins, held after the
  // items' gates.
  const origins = await ownItemOrigins(db, spaceId, userId,
    of("source_item").filter(root => personItemGate(root.gate)).map(root => root.id), lock);
  // A full delivery needs the body still served in full; a summary one, or an item another read only cites, the gate alone.
  const full = (root: DeliveredRoot, served: boolean) => root.level !== "full" || served;
  for (const root of gated) {
    if (root.resource_type === "project_source_item_link") {
      const link = linked.get(root.id);
      if (!link || !full(root, link.full)) failed.add(rootKey(root));
    } else if (root.resource_type === "source_item") {
      const item = read.get(root.id);
      // An item a Project's list delivered is judged by a delivered link that still carries it.
      const ok = root.gate === "project_link"
        ? of("project_source_item_link").some(link => link.gate !== "library" && link.gate !== "item"
          && linked.get(link.id)?.item === root.id && full(root, linked.get(link.id)!.full))
        // An item a delivered object carries (`MATERIALIZED_GATE`): its own read as the person alone, at that level, at
        // the generation it was given under.
        : root.gate === MATERIALIZED_GATE
          ? !!item && item.own && full(root, item.ownFull) && (!root.generation || root.generation === item.generation)
        // An item named through its own read as the person alone (`OWN_ITEM_GATE`), or whose body the Reader gave
        // (`READER_ITEM_GATE`: the Reader's document gate in full as the person alone): that read, every internal origin
        // its text was copied from read in full as the person alone, at the generation of the item and of each origin.
        : personItemGate(root.gate)
          ? !!item && (root.gate === READER_ITEM_GATE ? item.reader : item.own && full(root, item.ownFull)) && !!origins.get(root.id)?.held
            && (!root.generation || root.generation === rootItemGeneration(root, item, origins.get(root.id)))
        : !!item && full(root, item.full) && (root.gate === "library" ? item.library : item.item)
          // A Source item read on its own or listed by the Library, pinned to a generation, holds only at the
          // generation of the gate it was delivered through.
          && (!root.generation || root.generation === rootItemGeneration(root, item));
      if (!ok) failed.add(rootKey(root));
    }
  }
  return failed;
}

/**
 * The destination a Run's model call takes for content of `spaceId`, with its
 * ModelProvider grant read (and, with `lock`, held `FOR SHARE`) in its own
 * Space; null when the Run's grant is gone.
 */
export function runDestinationFor(db: Queryable, run: Pick<AgentRunRecord, "space_id" | "model_provider_id" | "runtime_key"> & { model_override_json?: unknown; runtime_profile_snapshot_json?: unknown }, options: { lock?: boolean } = {}) {
  let provider: Promise<RunDestinationProvider | null> | undefined;
  return async (spaceId: string): Promise<RetrievalEgressDestination | null> => {
    // The Run must hold the grant in its own Space. Trusted-local status,
    // in turn, is judged relative to the Space the content comes from.
    provider ??= run.model_provider_id
      ? loadRunProvider(db, run.space_id, run.model_provider_id, options)
      : Promise.resolve(null);
    const binding = await provider;
    // Judged on the route its sends take (`classifyRoutedRunDestination`): a proxied local Provider is external.
    return run.model_provider_id && !binding ? null : classifyRoutedRunDestination(db, run, binding, spaceId, options);
  };
}

/** The Run columns a launch's destination is judged from: the Run's row as its executor recorded the binding. */
export type LaunchDestinationRun = Pick<AgentRunRecord, "id" | "space_id" | "runtime_key"> & {
  model_override_json?: unknown; runtime_profile_snapshot_json?: unknown;
};

/**
 * The destination one launch's model call takes for content of `spaceId`,
 * from what that launch actually holds rather than from the editable Provider
 * row alone. A launch bound to a ModelProvider (`providerId`, the binding its
 * executor resolved, never the router's prediction) must hold the proxy lease
 * minted for exactly this launch, on that Provider and runtime: the lease
 * fixed its upstream and model when it was issued, so a lease judged external
 * stays external though the Provider is since edited to look local, and a lease
 * judged local holds only while the profile the grant names is the one it was
 * minted on, unchanged, and still reaches the upstream directly
 * (`providerNetworkBinding`; a proxied route is external). Its grant
 * must also still be live in the Run's Space now (read, with `lock`, `FOR
 * SHARE`), and the stricter of the lease's class and the live one counts. A
 * launch with no binding holds no lease and goes to its runtime's own login.
 * Null (nothing released) when the lease is missing, another launch's or
 * Provider's, or the grant is gone.
 */
export function launchDestinationFor(
  db: Queryable, run: LaunchDestinationRun,
  launch: { launchId: string; providerId: string | null; leases?: ProviderProxyLeaseRegistry },
  options: { lock?: boolean; guardCommit?: boolean } = {},
) {
  const leases = launch.leases ?? providerProxyLeases;
  const subject = { ...run, model_provider_id: launch.providerId };
  let provider: Promise<{ binding: RunDestinationProvider; network: Awaited<ReturnType<typeof providerNetworkBinding>> } | null> | undefined;
  let guarded = false;
  return async (spaceId: string): Promise<RetrievalEgressDestination | null> => {
    const lease = leases.launchDestination(run.space_id, run.id, launch.launchId);
    if (!launch.providerId) return lease ? null : classifyRunDestination(subject, null, spaceId);
    if (!lease || lease.providerId !== launch.providerId || lease.runtimeKey !== run.runtime_key) return null;
    // A lease lives in memory: it can expire or be revoked after this judgement. With `guardCommit` the
    // caller's transaction commits only while the very lease judged is still this launch's (as managed search).
    if (options.guardCommit && !guarded) {
      guarded = true;
      guardTransactionCommit(db, () => {
        if (leases.launchDestination(run.space_id, run.id, launch.launchId)?.id !== lease.id) {
          throw new HttpError(409, "The launch's model destination changed before its content was released; try again.");
        }
      });
    }
    provider ??= loadRunProvider(db, run.space_id, launch.providerId, options).then(async binding => binding && {
      binding,
      // After the Provider and grant (held with `lock`), the profile: the send gates' order.
      network: await providerNetworkBinding(db, run.space_id, launch.providerId!, lease.upstreamBaseUrl, options),
    });
    const current = await provider;
    if (!current) return null;
    if (!lease.local) return "external_provider";
    // A local lease vouches only for the route it was judged on: its profile still the one the grant names,
    // with the same values, and still reaching the upstream directly. Rerouted since, it releases nothing.
    if (!localLeaseRouteHolds(lease, current.network)) return null;
    return classifyRunDestination(subject, current.binding, spaceId);
  };
}

/**
 * Whether a lease judged local still holds on the Provider's network binding now (`providerNetworkBinding`
 * read for the lease's upstream): the profile the grant names is the one it was minted on, with the same
 * values, and reaches the upstream directly. The judgement a launch's release, its lexical search and the
 * Provider proxy share.
 */
export function localLeaseRouteHolds(
  lease: { networkProfileId: string | null; networkProfileDigest: string | null },
  network: Awaited<ReturnType<typeof providerNetworkBinding>>,
): boolean {
  return network.route === "direct" && network.profileId === lease.networkProfileId && network.digest === lease.networkProfileDigest;
}

/**
 * The provider binding a running Run's executor recorded on its row
 * (`runs.model_provider_id`, written before the launch is bound), held
 * `FOR SHARE` with `lock`. Null when the Run is gone.
 */
export async function recordedLaunchRun(db: Queryable, spaceId: string, runId: string, options: { lock?: boolean } = {}) {
  return (await db.query<LaunchDestinationRun & { model_provider_id: string | null; agent_id: string }>(
    `SELECT id,space_id,agent_id,runtime_key,model_provider_id,model_override_json,runtime_profile_snapshot_json
       FROM runs WHERE space_id=$1 AND id=$2${options.lock ? " FOR SHARE" : ""}`, [spaceId, runId],
  )).rows[0] ?? null;
}

/**
 * The Source policy half of the Web personal Assistant's model channel
 * (`SOURCE_CONNECTOR_CONSENT.md`, Read and Egress Gate Shape). A released
 * row carries content of every Source connection its objects carry
 * (`objectSourceLineage`: a claim's evidence, cited objects and typed
 * references, a relation's source claim or object, a Note's lineage, an
 * Artifact's Source items, snapshots and canonical metadata lineage, a
 * Source item's connection). Each such connection must still be
 * live, let the person and this Run's Agent read it (`allowed_agent_ids`),
 * and consent to this Run's actual model destination under its Space's egress
 * setting (`retrievalEgressAllowed`), and every Note on the way must keep
 * its own gate for the person and this Agent (`sourceLineageReadableTargets`:
 * its captured Reader document still readable), or the row stays on the
 * person's card.
 * The connections are held `FOR SHARE` until the release commits, so a
 * withdrawal commits before this read or after it. An object whose Source
 * cannot be resolved withholds the result (`unverifiable_source`).
 * Rows delivered (`collect`) are judged once more in the same snapshot: the
 * read gate and body level of each Source item or link they deliver
 * (`deliveredRootsUnreadable`, its rows held `FOR SHARE`) and every Artifact on
 * their lineage held `FOR SHARE` (a reverse edge written since the snapshot
 * fails the read with 40001; one written later waits). With `collected`, the
 * lineage of every delivered row is added to it by Space
 * (`pinSourceDependencies`), each Source item or link with the gate and level
 * it was delivered under, for the retained context to be judged by.
 * `destinationFor` is the launch's own destination (`launchDestinationFor`).
 */
export function personalSourceRelease(
  tx: Queryable, run: AgentRunRecord, userId: string, collected?: SourceDependencyCollector,
  destinationFor: (spaceId: string) => Promise<RetrievalEgressDestination | null> = runDestinationFor(tx, run, { lock: true }),
  config?: ServerConfig,
): SourceRelease {
  // One resolution per object for the whole read: a candidate judged first and delivered later is not walked twice.
  const resolved = new Map<string, ObjectSourceLineage | null>();
  return async (rows, options = {}) => {
    const bySpace = new Map<string, number[]>();
    rows.forEach((row, index) => bySpace.set(row.space, [...bySpace.get(row.space) ?? [], index]));
    const verdicts: Array<WithheldReason | null> = rows.map(() => null);
    for (const [space, indexes] of [...bySpace].sort(([a], [b]) => a.localeCompare(b))) {
      // An object a row only names lends it no Source lineage.
      const carrying = (index: number) => rows[index]!.pointers.filter(pointer => pointer.carriesContent !== false);
      const refs = indexes.flatMap(carrying);
      const key = (ref: SourcedObjectRef) => `${space}|${sourcedObjectKey(ref)}`;
      const missing = refs.filter(ref => !resolved.has(key(ref)));
      if (missing.length) {
        const found = await modelSourceLineage(tx, space, missing);
        for (const ref of missing) resolved.set(key(ref), found.get(sourcedObjectKey(ref)) ?? null);
      }
      const keys = refs.map(givenKey);
      let destination: RetrievalEgressDestination | null = null;
      // The Projects a formal Source writer takes before these connections — a link's Project and each
      // connection's own — before the connections the release holds until the read commits, candidates judged
      // without `collect` included (`lockSourceProjects`; `deliveredRootsUnreadable` takes the same order). In a Space
      // other than the Run's own, whose reader authority the read pins after this release (`pinReaderAuthority`), every
      // Project the reader reads too, in the same statement, then their membership rows: a Project writer that goes on
      // to write a Source row this release holds (the Project triage writer merging a document into its `sources`
      // record, `holdMaterializedObjects`) either commits first or waits, never holding the Project the read would
      // wait for while it waits for that row.
      const readerProjects = space !== run.space_id ? await readableProjectIds(tx, space, userId) : [];
      await lockSourceProjects(tx, space,
        sortedUnique(refs.filter(ref => ref.resource_type === "project_source_item_link").map(ref => ref.id)),
        sortedUnique(refs.flatMap(ref => resolved.get(key(ref))?.connections ?? [])), [], readerProjects);
      await lockReaderProjectMembers(tx, space, userId, readerProjects);
      // Then the Rooms the reader reads in them, before any Run this release holds (a Room Run an item was normalized
      // from, `lockInternalOrigins`): Project → Room → Run, the order "Continue anyway" takes before its held Runs.
      await lockReaderRooms(tx, space, userId, readerProjects);
      const judged = await lineagesRelease(tx, space, refs.map(ref => givenLineage(ref, resolved.get(key(ref)))), {
        viewerUserId: userId,
        agentId: run.agent_id,
        destination: async () => (destination = await destinationFor(space)),
      });
      const released = new Map(keys.map((key, index) => [key, judged[index]!]));
      // A Source post-processing Run's output — its text, an Artifact it wrote — is rendered from the inputs its writer
      // froze, which the output's own lineage does not all carry (the extracted text read, the reader's read of each):
      // a row giving content whose lineage carries such a Run must carry that Run through its own gate with its closure
      // (`runOutputModelInputs`, an own-gated `run` pointer beside it), on every path, else it stays on the card.
      const given = (index: number) => carrying(index).filter(pointer => pointer.contentRead !== false);
      const closed = await postProcessingRuns(tx, space,
        indexes.flatMap(index => given(index).flatMap(pointer => resolved.get(key(pointer))?.modelOutputRuns ?? [])));
      for (const index of indexes) {
        const carried = carrying(index).map(pointer => released.get(givenKey(pointer)));
        verdicts[index] = carried.includes("unverifiable_source") ? "unverifiable_source"
          : carried.includes("source_not_released") ? "source_not_released" : null;
        if (verdicts[index] !== null || !closed.size) continue;
        const walked = new Set(rows[index]!.pointers.filter(pointer => pointer.resource_type === "run" && pointer.ownGate).map(pointer => pointer.id));
        if (given(index).some(pointer => (resolved.get(key(pointer))?.modelOutputRuns ?? []).some(run => closed.has(run) && !walked.has(run)))) {
          verdicts[index] = "source_not_released";
        }
      }
      // Every formal materialization link the lineage walk of an object a row carries followed — the object's own items,
      // those of a paper a relation was drawn from, any reached on the way — adds its Source item: a row one of whose
      // items the reader may not read through that item's own gate, as the person alone at the level the row gave the
      // object at, stays on the card. Delivered, the item is pinned there and held (below).
      const pinned = (index: number) => rows[index]!.pointers.filter(pointer => pointer.carriesContent !== false || pointer.ownGate);
      const contributed = (index: number) => materializedRoots(carrying(index)
        .map(pointer => ({ lineage: resolved.get(key(pointer)), level: pointerLevel(pointer, rows[index]!.gates ?? []) })));
      const rowRoots = (index: number) => [
        ...pinned(index).flatMap(pointer => deliveredRoots(pointer, rows[index]!.gates ?? [])), ...contributed(index)];
      // A Source item the row names through a read as the person alone (`OWN_ITEM_GATE`, `READER_ITEM_GATE`) is judged the same way,
      // with the internal origins its text was copied from: one held only through oversight keeps the row on the card.
      const ownItems = (index: number) => pinned(index).flatMap(pointer => deliveredRoots(pointer, rows[index]!.gates ?? []))
        .filter(root => root.resource_type === "source_item" && personItemGate(root.gate));
      const pending = indexes.filter(index => verdicts[index] === null);
      const contributions = pending.map(index => [...contributed(index), ...ownItems(index)]);
      if (contributions.some(roots => roots.length)) {
        const unreadableItems = await sourceRootsUnreadable(tx, space, userId, contributions.flat(), false);
        pending.forEach((index, at) => {
          if (contributions[at]!.some(root => unreadableItems.has(rootKey(root)))) verdicts[index] = "source_not_released";
        });
      }
      // Each object a candidate row gives through its own read gate (a Run with its text, an Artifact a formal daily
      // briefing names at summary level), judged row by row as the person alone now: one the reader may not read on its
      // own keeps that row on the card, so the rest of the page is still given. The delivery's collection below judges
      // them again under its locks and pins their generations; a change committed in between fails it whole.
      // Each Task a row was served through or gives the content of (`ReadPointer.gateLevel`), at the level its read
      // needed: a Task the reader no longer reads there keeps that row on the card (`taskGatesOf`).
      const taskPointers = (index: number) => rows[index]!.pointers.filter(pointer => pointer.resource_type === "task"
        && (pointer.gateLevel !== undefined || pointer.carriesContent !== false));
      const taskHolds = async (screened: readonly number[], lock: boolean) => {
        const ids = sortedUnique(screened.flatMap(index => taskPointers(index).map(pointer => pointer.id)));
        return ids.length ? taskReadHolds(tx, space, userId, ids, lock) : new Map<string, TaskHold>();
      };
      // A row's gates as its read needed them, or null when one is not held: a Task the row was served through at
      // `gateLevel`, or whose content it gives (at the level the reader holds, a summary pointer at summary level).
      const taskGatesOf = (index: number, held: ReadonlyMap<string, TaskHold>): TaskGate[] | null => {
        const gates: TaskGate[] = [];
        for (const pointer of taskPointers(index)) {
          const hold = held.get(pointer.id);
          const given = pointer.carriesContent !== false && pointer.contentRead !== false;
          const level = pointer.gateLevel === "full" ? "full" : given ? hold?.level : "summary";
          if (!hold || !level || (level === "full" && hold.level !== "full")) return null;
          gates.push({ id: pointer.id, level, generation: hold.generation });
        }
        return gates;
      };
      if (!options.collect) {
        const gated = indexes.filter(index => verdicts[index] === null);
        const held = await taskHolds(gated, false);
        for (const index of gated) if (!taskGatesOf(index, held)) verdicts[index] = "source_not_released";
        // A Task–Inquiry Thread link row, or a row carrying such links: only while the reader reads each whole link now
        // (`taskInquiryLinksHeld`).
        const linked = gated.filter(index => verdicts[index] === null && rows[index]!.links?.length);
        const links = linked.length ? await taskInquiryLinksHeld(tx, space, userId, linked.flatMap(index => rows[index]!.links!), false) : new Map<string, string>();
        for (const index of linked) if (rows[index]!.links!.some(link => !links.has(taskInquiryLinkKey(link)))) verdicts[index] = "source_not_released";
      }
      if (!options.collect) {
        const screened = indexes.filter(index => verdicts[index] === null);
        const ownOf = (index: number) => pinned(index).flatMap(pointer => deliveredRoots(pointer, [])).filter(isOwnGated);
        const owned = screened.flatMap(ownOf);
        if (owned.length) {
          const held = await ownRootGrants(tx, space, userId, owned, false, config);
          for (const index of screened) {
            if (ownOf(index).some(root => !ownGrantServes(root, held.get(sourcedObjectKey(root))))) verdicts[index] = "source_not_released";
          }
        }
      }
      // Only what is delivered is recorded: candidates judged for a page, its probe row and a result
      // withheld afterwards (too large, unverifiable) are judged without `collect`.
      if (!options.collect) continue;
      const delivered = indexes.filter(index => verdicts[index] === null);
      if (!delivered.length) continue;
      // Each row's roots with the gate and level its read delivered them under; a Run, Artifact or snapshot
      // delivered through its own read gate with the level and grant generation the reader holds on it now, in
      // this snapshot.
      // A path object (`pathGated`) carries none of its content but is pinned through its own gate like the rest. Each
      // materialization link a carried object's lineage walked adds its Source item, at the level the object was given at.
      const rootsOf = new Map(delivered.map(index => [index, rowRoots(index)]));
      const ownRoots = [...rootsOf.values()].flat().filter(isOwnGated);
      const ownGrants = ownRoots.length ? await ownRootGrants(tx, space, userId, ownRoots, false, config) : new Map<string, OwnGrant>();
      const stamp = (root: DeliveredRoot): DeliveredRoot => {
        const grant = ownGrants.get(sourcedObjectKey(root));
        // A summary delivery keeps its level: what it gave is judged again at that level.
        return grant ? { ...root, level: root.level ?? grant.level, generation: grant.generation } : root;
      };
      for (const [index, roots] of rootsOf) rootsOf.set(index, roots.map(root => isOwnGated(root) ? stamp(root) : root));
      // A discussion thread or comment given, at its generation in this snapshot — the one its text was read in: judged
      // again under its lock below, so a change committed in between fails the row.
      const discussion = [...rootsOf.values()].flat().filter(root => DISCUSSION_ROOTS.has(root.resource_type) && !root.gate);
      if (discussion.length) {
        const now = await readableReaderDiscussionRoots(tx, space, {
          threads: discussion.filter(root => root.resource_type === "reader_comment_thread").map(root => root.id),
          comments: discussion.filter(root => root.resource_type === "reader_comment").map(root => root.id),
        }, false);
        const generationOf = (root: DeliveredRoot) =>
          (root.resource_type === "reader_comment_thread" ? now.threads : now.comments).get(root.id);
        for (const [index, roots] of rootsOf) rootsOf.set(index, roots.map(root => DISCUSSION_ROOTS.has(root.resource_type) && !root.gate
          && generationOf(root) ? { ...root, generation: generationOf(root)! } : root));
      }
      // A Source item read on its own (or carried by a delivered object), with the reader's generation on it now.
      const itemIds = sortedUnique([...rootsOf.values()].flat().filter(isItemGated).map(root => root.id));
      const itemGenerations = itemIds.length ? new Map((await tx.query<{
        id: string; generation: string; library_generation: string; reader_generation: string; excerpt_revision: number;
      }>(
        `SELECT i.id, ${itemGenerationColumnsSql("i")} FROM source_items i WHERE i.space_id=$1 AND i.id=ANY($2::varchar[])`,
        [space, itemIds, userId])).rows.map(row => [row.id, {
          generation: row.generation, libraryGeneration: row.library_generation, readerGeneration: row.reader_generation, excerptRevision: row.excerpt_revision,
        }]))
        : new Map<string, ItemGeneration>();
      // One named through its own read as the person alone, with the generation of each internal origin it was copied from.
      const ownOrigins = await ownItemOrigins(tx, space, userId,
        [...rootsOf.values()].flat().filter(root => root.resource_type === "source_item" && personItemGate(root.gate)).map(root => root.id), false);
      for (const [index, roots] of rootsOf) rootsOf.set(index, roots.map(root =>
        isItemGated(root) && itemGenerations.has(root.id)
          ? { ...root, generation: rootItemGeneration(root, itemGenerations.get(root.id)!, ownOrigins.get(root.id)) } : root));
      // The delivered roots' read gates and every Artifact on their lineage, held `FOR SHARE` in this
      // snapshot: an archive, unsubscribe, level change or reverse edge committed since fails the read with
      // 40001 (it runs again), one committing later waits for this release. A root whose gate the read passed
      // and this check does not cannot be attributed: the row is not released.
      // Each row's Task gates at the levels its read needed, with the reader's grant generation in this snapshot; judged
      // again under their locks below (a change committed in between fails the row). A row one of whose Tasks is not
      // held so stays on the card.
      const taskNow = await taskHolds(delivered, false);
      const gatesOf = new Map(delivered.map(index => [index, taskGatesOf(index, taskNow)]));
      const unreadable = await deliveredRootsUnreadable(tx, space, userId, [...rootsOf.values()].flat(), true, config,
        sortedTaskGates([...gatesOf.values()].flatMap(gates => gates ?? [])));
      // After the Source items and Space objects judged above, the paper row and Source record of every Space object on
      // the delivered rows' lineage (a root among them), which a formal merge updates before it links a Source item: a
      // merge committed since the snapshot fails the read with 40001 (it runs again and sees the item), one committing
      // later waits for this release.
      await holdMaterializedObjects(tx, space,
        lineageSpaceObjects(delivered.flatMap(index => carrying(index).map(pointer => resolved.get(key(pointer))))));
      const ownArtifacts = ownRoots.filter(root => root.resource_type === "artifact").map(root => root.id);
      await lockLineageArtifacts(tx, space, sortedUnique([
        ...lineageArtifacts(delivered.flatMap(index => carrying(index).map(pointer => resolved.get(key(pointer))))), ...ownArtifacts]));
      // The own-gated Artifacts judged again under that share lock, which their body and version-proof writers wait
      // for (the judgement above held them only `FOR KEY SHARE`): a write committed in between is seen here.
      for (const changed of await ownArtifactsChanged(tx, space, userId, [...rootsOf.values()].flat())) unreadable.add(changed);
      // Each link a delivered row is or carries, after its Task, under the same locks, with its generation to pin.
      const linked = delivered.filter(index => rows[index]!.links?.length);
      const linkGenerations = linked.length
        ? await taskInquiryLinksHeld(tx, space, userId, linked.flatMap(index => rows[index]!.links!), true) : new Map<string, string>();
      const linkPinOf = (index: number): TaskInquiryLinkPin[] | null => {
        const pins: TaskInquiryLinkPin[] = [];
        for (const link of rows[index]!.links ?? []) {
          const generation = linkGenerations.get(taskInquiryLinkKey(link));
          if (!generation) return null;
          pins.push({ task: link.task, thread: link.thread, generation });
        }
        return pins;
      };
      for (const index of delivered) {
        const gates = gatesOf.get(index);
        if (!gates || rootsOf.get(index)!.some(root => unreadable.has(rootKey(root))) || gates.some(gate => unreadable.has(taskGateKey(gate)))
          || linkPinOf(index) === null) {
          verdicts[index] = "source_not_released";
        }
      }
      const kept = delivered.filter(index => verdicts[index] === null);
      if (collected && kept.length) {
        // Each materialization link a kept row's carried object walked, pinned for that object at the level the row gave
        // it at: what a continuation judges that root's current walk by (`materializationUnrecorded`).
        const edges = kept.flatMap(index => carrying(index).flatMap(pointer => {
          const level = pointerLevel(pointer, rows[index]!.gates ?? []);
          return (resolved.get(key(pointer))?.materializedEdges ?? [])
            .map((edge): MaterializedEdgePin => ({ root: sourcedObjectKey(pointer), object: edge.object, item: edge.item, level }));
        }));
        collect(collected, space, await pinSourceDependencies(tx, space, kept.flatMap(index => carrying(index).map(pointer => givenLineage(pointer, resolved.get(key(pointer)))!)),
          destination ?? await destinationFor(space), kept.flatMap(index => rootsOf.get(index)!), edges,
          kept.flatMap(index => gatesOf.get(index)!), kept.flatMap(index => linkPinOf(index) ?? [])));
      }
    }
    return verdicts;
  };
}
