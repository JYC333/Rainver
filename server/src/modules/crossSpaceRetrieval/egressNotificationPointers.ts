import type { ServerConfig } from "../../config.js";
import { listSpecs } from "../agentRoles/specs.js";
import { parsePluginRolePointerId } from "../agentRoles/rolePointer.js";
import { pluginOfAgentRole } from "../plugins/agentRoleAdmission.js";
import { contentDecisionFromDb } from "../access/contentAccessQuery.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import {
  contentAccessSql,
  projectReadAccessSql,
  roomConversationReadAccessSql,
  roomRunReadAccessSql,
  runInheritedReadSql,
} from "../access/contentAccessSql.js";
import { contentResourceTypeForRetrievalObject } from "../contentAccess/audit.js";
import { PERSONAL_ACCOUNT_READ_ACTION, type RetrievalObjectType } from "@rainver/protocol";
import { isSpaceOwnerOrAdmin } from "../access/roles.js";
import { projectFolderReadAccessSql } from "../projectFolders/access.js";
import { roomConversationReadableSql, roomMessageReadableSql } from "../rooms/releaseGate.js";
import { calendarEventReadableSql } from "../calendar/releaseGate.js";
import { listProviderPresets } from "../providers/presets/index.js";
import { listProviderVendors } from "../providers/vendors.js";
import { listSourceRecipePrimitives } from "../sources/sourceRecipes/primitiveRegistry.js";
import { listAgentRoles } from "../catalog/service.js";
import { readableSourceConnectionIds, sourceLineageReadableTargets } from "../retrieval/sourcePolicy.js";
import { evidenceProvenanceReadableClause, projectSourceItemLinkReadableClause, sourceItemReadableClause } from "../sources/sourceItemAccess.js";
import { evidenceNeedsOriginCheckSql, itemHasInternalOriginSql, unreadableOriginCopies } from "../sources/normalizedSourceReads.js";
import type { Queryable } from "../routeUtils/common.js";
import { DELIVERED_TASK_EVENTS } from "../runs/internalEventMetadata.js";
import { SETTINGS_KEYS } from "../settings/keys.js";
import { domainRunLevel, type RunRecord } from "../runs/repository.js";
import {
  readableTaskInquiryLinks, TASK_INQUIRY_LINK_BESIDE_READS, TASK_INQUIRY_LINK_CARRYING_READS, taskInquiryLinkKey, type TaskInquiryLink,
} from "../inquiry/taskLinkReleaseGate.js";

export interface EgressPointer { resource_type: string; id: string }

/**
 * Rows readable exactly when every object they belong to is: a row of one
 * Project by that Project, an Inquiry step or closeout by its Thread, an
 * evaluation by its Task or Run, a Run's finalization by its Run, a relation
 * by both objects it joins. A pointer names
 * the row by `idColumn` (a public summary is named by its Project).
 */
const PARENT_SCOPED: Readonly<Record<string, { table: string; idColumn: string; parents: ReadonlyArray<readonly [string, string]> }>> = {
  project_brief_version: { table: "project_brief_versions", idColumn: "id", parents: [["project", "project_id"]] },
  project_instruction_version: { table: "project_instruction_versions", idColumn: "id", parents: [["project", "project_id"]] },
  project_member: { table: "project_members", idColumn: "id", parents: [["project", "project_id"]] },
  project_operation: { table: "project_operations", idColumn: "id", parents: [["project", "project_id"]] },
  project_source_binding: { table: "project_source_bindings", idColumn: "id", parents: [["project", "project_id"]] },
  project_source_item_link: { table: "project_source_item_links", idColumn: "id", parents: [["project", "project_id"]] },
  project_public_summary: { table: "project_public_summaries", idColumn: "project_id", parents: [["project", "project_id"]] },
  learning_objective: { table: "learning_objectives", idColumn: "id", parents: [["project", "project_id"]] },
  learning_item: { table: "learning_items", idColumn: "id", parents: [["project", "project_id"]] },
  inquiry_step: { table: "inquiry_thread_steps", idColumn: "id", parents: [["project", "project_id"], ["space_object", "thread_id"]] },
  inquiry_round_closeout: { table: "inquiry_round_closeouts", idColumn: "id", parents: [["project", "project_id"], ["space_object", "thread_id"]] },
  inquiry_iteration: { table: "inquiry_iterations", idColumn: "id", parents: [["project", "project_id"], ["space_object", "thread_id"]] },
  inquiry_revision: { table: "inquiry_thread_revisions", idColumn: "id", parents: [["project", "project_id"], ["space_object", "thread_id"]] },
  inquiry_work_event: { table: "inquiry_thread_work_events", idColumn: "id", parents: [["project", "project_id"], ["space_object", "thread_id"]] },
  run_evaluation: { table: "run_evaluations", idColumn: "id", parents: [["run", "run_id"]] },
  run_finalization: { table: "run_finalizations", idColumn: "id", parents: [["run", "run_id"]] },
  source_channel: { table: "source_channels", idColumn: "id", parents: [["source_connection", "source_connection_id"]] },
  task_evaluation: { table: "task_evaluations", idColumn: "id", parents: [["task", "task_id"]] },
  // A Plan is read through its source Task (`plans/repository.ts`, `planSourceTaskReadSql`).
  plan: { table: "plans", idColumn: "id", parents: [["task", "source_task_id"]] },
  // A Note's links are keyed as relations too (`notes.links`, a Thread's Note links).
  object_relation: {
    table: `(SELECT id, space_id, from_object_id, to_object_id FROM object_relations
             UNION ALL SELECT id, space_id, from_object_id, to_object_id FROM note_links)`,
    idColumn: "id", parents: [["space_object", "from_object_id"], ["space_object", "to_object_id"]] },
};

/** The Room gate a Run's output inherits, by the column naming that Run. */
const RUN_COLUMN: Readonly<Record<string, string>> = { run: "id", proposal: "created_by_run_id", artifact: "run_id" };

/**
 * Pointers that only name who took part (a Room's members) or a catalog key
 * (a Source extraction profile). They say nothing by themselves, so a notice
 * shows them only beside a group the member may read whole: a member list of
 * a Room the recipient cannot see must neither announce that Room's activity
 * nor name its roster.
 */
const CONTEXT_ONLY = new Set(["user", "extraction_profile"]);
/**
 * The server settings a shared read attributes by a fixed id: the notification webhook policy
 * (`NOTIFICATION_WEBHOOK_POLICY_SETTING`, `notifications/personReads.ts`) and voice transcription, by its settings key
 * (`conversation_inputs.voice`, `sessions/personReads.ts`).
 */
const SERVER_SETTINGS: ReadonlySet<string> = new Set(["notification_webhook_policy", SETTINGS_KEYS.instanceVoiceTranscription]);

/**
 * The pointers of one released row as a notice keeps them: `root`, the row's
 * own object (its authorization root: the Room of a Room detail, the Project
 * of an overview), and `named`, everything else the row carries or names (the
 * Project a Room belongs to, its members and Agents, a Brief's citations). A
 * row is announced to a member only when they may read its root; what else it
 * holds is shown beside it as far as they may read each. Judging pointers one
 * by one would let a named Project announce the read of a Room the member
 * cannot see.
 */
export interface EgressGroup {
  root: EgressPointer[]; named: EgressPointer[];
  /**
   * The row is a Task–Inquiry Thread link (`PersonReadEntry.taskInquiryLink`): the group is shown, whole, only to a
   * member who reads that whole link as its browser reads do (`readableTaskInquiryLinks`), never redacted to the
   * pointers they may read one by one, which would tell them the link.
   */
  association?: EgressAssociation;
  /**
   * The row is a Reader body the personal Assistant's model was given (`reader.documents.get`, rooted in its Source item
   * and the body version shown): its Source item, Artifact and snapshot pointers are judged for each member by the gates
   * that read's release judges them by (`readerBodyRootsReadable`: the Reader's document gate, the version's own gates
   * with their whole Source context, as the member alone in full, no oversight) — when the notice is written, read back
   * and judged as told — never by those types' general notice gates below.
   */
  reader?: true;
}

/** The read whose groups are Reader bodies (`EgressGroup.reader`), by the root type its rows are grouped under. */
const READER_BODY_READ = "reader.documents.get", READER_BODY_ROOT = "reader_document";
/** The pointer types of a Reader body group judged by the Reader body gates (`readerBodyRootsReadable`). */
const READER_BODY_TYPES: ReadonlySet<string> = new Set(["source_item", "artifact", "source_snapshot"]);

/**
 * A Task–Inquiry Thread link one released row was (`EgressGroup.association`), with the link records (`task_entity_links`
 * ids) its two ends were linked by when it was released (`records`): the notice tells that link alone, so it is shown only
 * while one of them still links them. A link removed and made again is another link, whose rows a notice of the old one
 * never announced. A notice stores them from its first writing (`anchorAssociations`); one stored without them is
 * anchored when read back to the records that existed when it was written (`storedNoticeGroups`).
 */
export type EgressAssociation = TaskInquiryLink & { records?: string[] };

/**
 * A personal Assistant notice's mark (its metadata `link_groups`) that its writer named every Task–Inquiry link it
 * announced with its records — a link event's (`PersonReadEntry.linkOnlyRecords`) by its own record alone — and gave
 * a row that tells nothing but its link no group of its own. A notice without it was written by an earlier build, whose
 * groups are recovered from its receipt (`storedNoticeGroups`).
 */
export const NOTICE_LINK_GROUPS_KEY = "link_groups";
export const NOTICE_LINK_GROUPS = 1;
/**
 * A personal Assistant notice's mark (its metadata `reader_groups`) that its writer marked every Reader body group it
 * announced (`EgressGroup.reader`). A notice without it was written by an earlier build: its groups are Reader bodies
 * when its trusted receipt proves a Reader body read (`storedNoticeGroups`), and are otherwise taken as stored.
 */
export const NOTICE_READER_GROUPS_KEY = "reader_groups";
export const NOTICE_READER_GROUPS = 1;

const pointerKey = (pointer: EgressPointer) => `${pointer.resource_type}\u0000${pointer.id}`;
const bare = (pointer: EgressPointer): EgressPointer => ({ resource_type: pointer.resource_type, id: pointer.id });
/** A group's whole root, independent of order: a Reader body group's item and the body version it was given. */
const rootKeyOf = (group: EgressGroup) => [...new Set(group.root.map(pointerKey))].sort().join("\u0001");
const unique = (pointers: readonly EgressPointer[]) => [...new Map(pointers.map(pointer => [pointerKey(pointer), bare(pointer)])).values()];

/**
 * One released row's group, rooted in its pointers of `rootType` (the read's
 * own resource type) other than the objects its content was derived from
 * (`input`: an upstream Run a Run's text drew on, which stays beside the root
 * as far as each recipient may read it). A row without one is rooted in every
 * object whose content it carries, and one that carries none in all it names.
 */
export function egressGroup(
  pointers: ReadonlyArray<EgressPointer & { carriesContent?: false; input?: true }>, rootType?: string, association?: EgressAssociation,
): EgressGroup {
  const own = rootType ? pointers.filter(pointer => pointer.resource_type === rootType && !pointer.input) : [];
  const carried = pointers.filter(pointer => pointer.carriesContent !== false);
  const root = unique(own.length ? own : carried.length ? carried : pointers);
  const rooted = new Set(root.map(pointerKey));
  return {
    root, named: unique(pointers.filter(pointer => !rooted.has(pointerKey(pointer)))),
    ...(association && { association: associationOf(association) }),
    // A Reader body (`reader.documents.get`) of a Source item: judged by that read's own gates. A research Note section,
    // which the same read gives as its Note (`space_object`) alone, holds no pointer those gates judge: it is a group of
    // the general gates, as the notice an earlier build wrote of it is recovered (`recoveredReaderGroups`), so the one
    // tells the other and a general read of the Note in the same Run.
    ...(rootType === READER_BODY_ROOT && pointers.some(pointer => READER_BODY_TYPES.has(pointer.resource_type)) && { reader: true as const }),
  };
}

/** Each pointer a group of its own: a ledger of separately released objects (retrieval results, WeChat previews). */
export const singletonGroups = (pointers: readonly EgressPointer[]): EgressGroup[] =>
  unique(pointers).map(pointer => ({ root: [pointer], named: [] }));

/** Every pointer of the groups, each once, in group order. */
export const groupPointers = (groups: readonly EgressGroup[]): EgressPointer[] =>
  unique(groups.flatMap(group => [...group.root, ...group.named]));

const isPointer = (value: unknown): value is EgressPointer => !!value && typeof value === "object"
  && typeof (value as EgressPointer).resource_type === "string" && typeof (value as EgressPointer).id === "string";
const isAssociation = (value: unknown): value is EgressAssociation => !!value && typeof value === "object"
  && typeof (value as EgressAssociation).task === "string" && typeof (value as EgressAssociation).thread === "string"
  && ((value as EgressAssociation).records === undefined
    || (Array.isArray((value as EgressAssociation).records) && (value as EgressAssociation).records!.every(id => typeof id === "string" && !!id)));
const associationKey = (association: EgressAssociation) => taskInquiryLinkKey(association);
/** The association as a notice keeps it: its two ends and, when known, its link records, sorted. */
const associationOf = (association: EgressAssociation): EgressAssociation => ({
  task: association.task, thread: association.thread,
  ...(association.records && { records: [...new Set(association.records)].sort() }),
});

/**
 * The link records (`task_entity_links` ids) linking each pair now, or, with `at`, those that already linked it then —
 * the moment a notice was written — by `taskInquiryLinkKey`. A pair with none is absent.
 */
async function linkRecords(db: Queryable, spaceId: string, links: readonly TaskInquiryLink[], at?: string): Promise<Map<string, string[]>> {
  if (!links.length) return new Map();
  const { rows } = await db.query<{ task: string; thread: string; ids: string[] }>(
    `SELECT link.task_id AS task, link.entity_id AS thread, array_agg(link.id ORDER BY link.id) AS ids
       FROM task_entity_links link
       JOIN jsonb_to_recordset($2::jsonb) AS wanted(task text, thread text) ON link.task_id=wanted.task AND link.entity_id=wanted.thread
      WHERE link.space_id=$1 AND link.entity_type='inquiry_thread' AND ($3::timestamptz IS NULL OR link.created_at <= $3::timestamptz)
      GROUP BY link.task_id, link.entity_id`,
    [spaceId, JSON.stringify([...new Map(links.map(link => [taskInquiryLinkKey(link), { task: link.task, thread: link.thread }])).values()]), at ?? null],
  );
  return new Map(rows.map(row => [taskInquiryLinkKey(row), row.ids]));
}

/**
 * The groups with each association's link records (`EgressAssociation.records`) named: those linking its ends now, for a
 * notice written now (`notifyContentEgress`), or, with `at`, those that already linked them when an earlier notice
 * naming none was written. A group whose link had no record then is dropped: its notice cannot have told that link.
 */
export async function anchorAssociations(db: Queryable, spaceId: string, groups: readonly EgressGroup[], at?: string): Promise<EgressGroup[]> {
  const open = groups.flatMap(group => group.association && !group.association.records ? [group.association] : []);
  if (!open.length) return [...groups];
  const records = await linkRecords(db, spaceId, open, at);
  return groups.flatMap(group => {
    if (!group.association || group.association.records) return [group];
    const found = records.get(associationKey(group.association));
    return found?.length ? [{ ...group, association: associationOf({ ...group.association, records: found }) }] : [];
  });
}

/** Stored groups, or null when the value is not a list of groups (a notice written before groups were kept). */
export function parseEgressGroups(value: unknown): EgressGroup[] | null {
  if (!Array.isArray(value)) return null;
  const groups: EgressGroup[] = [];
  for (const entry of value) {
    const group = entry as Partial<EgressGroup> | null;
    if (!group || !Array.isArray(group.root) || !Array.isArray(group.named)
      || !group.root.every(isPointer) || !group.named.every(isPointer)
      || (group.association !== undefined && !isAssociation(group.association))
      || (group.reader !== undefined && group.reader !== true)) return null;
    const root = group.root.map(bare), named = group.named.map(bare);
    groups.push({
      root, named,
      ...(group.association && { association: associationOf(group.association) }),
      // A Reader body mark only on a group holding a pointer those gates judge: a research Note section an earlier
      // private build marked (its Note, `space_object`, alone) is a group of the general gates, as `egressGroup` writes
      // one now — so it tells, and is told by, a general read of the same Note in the same Run.
      ...(group.reader && [...root, ...named].some(pointer => READER_BODY_TYPES.has(pointer.resource_type)) && { reader: true as const }),
    });
  }
  return groups;
}

/**
 * The part of each group one Space member may see, judged as that member now
 * (their own reads; oversight is audit and lends no notice; a Source
 * connection by its Source policy within its Project; a Source item by its
 * connection and subscription gate; a Room conversation by its frozen
 * audience). A group whose root the member cannot read whole is left out
 * entirely, and a type this list does not know is not readable (ADR 0018
 * decision 3: no existence signal). Participants and catalog keys stay only
 * beside a group whose every other pointer is shown.
 */
export async function visibleEgressGroups(
  db: Queryable, spaceId: string, userId: string, groups: readonly EgressGroup[], catalogs: NoticeCatalogs = {},
): Promise<EgressGroup[]> {
  // A Reader body group's Source item, Artifact and snapshot are judged by that read's gates alone (`EgressGroup.reader`).
  const readerJudged = (group: EgressGroup, pointer: EgressPointer) => !!group.reader && READER_BODY_TYPES.has(pointer.resource_type);
  const byType = new Map<string, Set<string>>();
  const readerPointers: EgressPointer[] = [];
  for (const group of groups) {
    for (const pointer of [...group.root, ...group.named]) {
      if (readerJudged(group, pointer)) readerPointers.push(pointer);
      else byType.set(pointer.resource_type, (byType.get(pointer.resource_type) ?? new Set()).add(pointer.id));
    }
  }
  const visible = new Set<string>();
  for (const [type, ids] of byType) {
    for (const id of await readableIds(db, spaceId, userId, type, [...ids], catalogs)) visible.add(pointerKey({ resource_type: type, id }));
  }
  const readerVisible = new Set<string>();
  if (readerPointers.length) {
    // Loaded only for a Reader body group: the Assistant's release module is not one this module's readers otherwise need.
    const { readerBodyRootsReadable } = await import("../agents/personalSourceRelease.js");
    const held = await readerBodyRootsReadable(db, spaceId, userId, unique(readerPointers));
    for (const pointer of readerPointers) if (held.has(`${pointer.resource_type}:${pointer.id}`)) readerVisible.add(pointerKey(pointer));
  }
  let judged: EgressGroup | undefined;
  const readable = (pointer: EgressPointer) =>
    judged && readerJudged(judged, pointer) ? readerVisible.has(pointerKey(pointer)) : visible.has(pointerKey(pointer));
  const associations = groups.flatMap(group => group.association ? [group.association] : []);
  // Judged as the member reads the whole link now (`readableTaskInquiryLinks`), the same judgement a link given to the
  // personal Assistant's model is released and continued by.
  const links = associations.length ? await readableTaskInquiryLinks(db, spaceId, userId, associations) : new Set<string>();
  // The link records linking each pair now: a group's link is the one it was released as only while one of its own
  // records (`EgressAssociation.records`) still links them — removed and made again, the pair is another link.
  const current = associations.length ? await linkRecords(db, spaceId, associations) : new Map<string, string[]>();
  const live = (association: EgressAssociation) => !!association.records?.some(id => current.get(associationKey(association))?.includes(id));
  const shown: EgressGroup[] = [];
  for (const group of groups) {
    judged = group;
    // A Task–Inquiry link is shown whole to a member who reads the whole link, while it is the link it was released as,
    // or not at all. One naming no record of its link (`anchorAssociations`) is not shown.
    if (group.association && (!links.has(associationKey(group.association)) || !live(group.association))) continue;
    // A root of participants or catalog keys alone says nothing by itself.
    if (!group.root.some(pointer => !CONTEXT_ONLY.has(pointer.resource_type)) || !group.root.every(readable)) continue;
    // A Room message (a notice an earlier private build wrote, rooted in its conversation) stands for its whole group:
    // one off the visible transcript since (a branch switched back) or out of the member's reach drops the group.
    if (![...group.root, ...group.named].every(pointer => pointer.resource_type !== "room_message" || readable(pointer))) continue;
    const substantive = group.named.filter(pointer => !CONTEXT_ONLY.has(pointer.resource_type));
    const whole = substantive.every(readable);
    shown.push({
      root: group.root, named: group.named.filter(pointer => readable(pointer) && (whole || !CONTEXT_ONLY.has(pointer.resource_type))),
      // The link stays named on the stored group, so every later reading judges it again.
      ...(group.association && { association: group.association }),
      // So does a Reader body's mark: every later reading judges it by that read's gates again.
      ...(group.reader && { reader: true as const }),
    });
  }
  return shown;
}

/**
 * The pointers of a notice written before groups were kept, one Space member
 * may see. Each pointer of a notice of separately released objects is its own
 * group. A Web personal Assistant notice flattened the rows it announced, so
 * which Room a named Project stood beside is lost: it is shown only to a
 * member who may read every pointer its whole ledger record holds.
 */
export async function visibleLegacyEgressPointers(
  db: Queryable, spaceId: string, userId: string, metadata: Record<string, unknown>, pointers: readonly EgressPointer[],
  catalogs: NoticeCatalogs = {},
): Promise<EgressPointer[]> {
  if (metadata.destination === "assistant_model") {
    const recordId = typeof metadata.egress_record_id === "string" ? metadata.egress_record_id : null;
    const ledger = recordId ? (await db.query<{ pointers: unknown }>(
      "SELECT source_pointers_json AS pointers FROM content_egress_records WHERE id=$1 AND source_space_id=$2", [recordId, spaceId],
    )).rows[0]?.pointers : null;
    if (!Array.isArray(ledger) || !ledger.every(isPointer)) return [];
    const all = singletonGroups(ledger.filter(pointer => !CONTEXT_ONLY.has(pointer.resource_type)));
    if ((await visibleEgressGroups(db, spaceId, userId, all, catalogs)).length !== all.length) return [];
  }
  return groupPointers(await visibleEgressGroups(db, spaceId, userId, singletonGroups(pointers.filter(pointer => !CONTEXT_ONLY.has(pointer.resource_type))), catalogs));
}

/**
 * The pointers of one stored content egress notice its recipient may see
 * now: its groups as `visibleEgressGroups` judges them, one written before
 * groups were kept by `visibleLegacyEgressPointers`, and nothing for groups
 * that cannot be read (never its flat pointers). What the notice listing
 * shows, and all an earlier notice counts as having told (`notifyContentEgress`).
 */
export async function visibleNoticePointers(
  db: Queryable, spaceId: string, userId: string, metadata: Record<string, unknown>, catalogs: NoticeCatalogs = {},
  /** When the notice was written (its row's `created_at`): a link it names without its records is anchored to it. */
  noticeAt?: string,
): Promise<EgressPointer[]> {
  if (metadata.source_pointer_groups !== undefined) return groupPointers(await visibleNoticeGroups(db, spaceId, userId, metadata, catalogs, noticeAt));
  // A stored notice may name a plugin's Agent role by its key alone: judged by the reads that released it.
  catalogs = { ...catalogs, bareRoleSources: await bareRoleSources(db, spaceId, metadata) };
  const pointers = metadata.source_pointers;
  if (!Array.isArray(pointers)) return [];
  // A flattened notice keeps no row or receipt: one naming a Task beside an Inquiry Thread may have announced their link
  // (a link read predates grouped notices), which nothing it kept can prove or judge whole. It shows nothing — nor does
  // one naming either end alone, when its ledger's Run may have made a read that gives such links.
  if (metadata.destination === "assistant_model") {
    const flat = [pointers.filter(isPointer)];
    if (await possibleTaskInquiryLinks(db, spaceId, flat).then(found => found[0])) return [];
    if (await linkEndsNamed(db, spaceId, flat).then(found => found[0]) && await linkReadsPossible(db, spaceId, metadata)) return [];
  }
  return visibleLegacyEgressPointers(db, spaceId, userId, metadata, pointers.filter(isPointer), catalogs);
}

/**
 * The groups of a stored notice that keeps them (`source_pointer_groups`) its recipient may see now, as
 * `visibleNoticePointers` shows them: none when they are not groups.
 */
async function visibleNoticeGroups(
  db: Queryable, spaceId: string, userId: string, metadata: Record<string, unknown>, catalogs: NoticeCatalogs, noticeAt?: string,
): Promise<EgressGroup[]> {
  const groups = await storedNoticeGroups(db, spaceId, metadata, noticeAt);
  if (!groups) return [];
  // A stored notice may name a plugin's Agent role by its key alone: judged by the reads that released it.
  return visibleEgressGroups(db, spaceId, userId, groups, { ...catalogs, bareRoleSources: await bareRoleSources(db, spaceId, metadata) });
}

/**
 * A stored notice's groups as they are judged for its recipient, or null when they are not groups. A group written
 * before a notice named the Task–Inquiry Thread link it announced (`EgressGroup.association`) has it recovered from the
 * notice's trusted receipt (`noticeReceiptRead`): a receipt of a link read gives each of its groups the link its read and
 * root name — the Task its path names and the Thread it roots in, or the Thread its path names and the Task it roots in
 * — so the group is shown only to a member who reads that whole link now, and a group whose link cannot be named is
 * dropped. A receipt of a Task's work view or history (`TASK_INQUIRY_LINK_BESIDE_READS`, whose row names the Threads
 * its Task is linked to, or an event naming the Thread of the link it records) gives each
 * Thread its group names beside its one Task root its own link group, judged whole, and the row's own group keeps no
 * Thread; with no single Task root, the group keeps no Inquiry Thread. A history's event naming a Thread may have been
 * a link event alone (`task.entity_linked`), which tells nothing but its link and is announced now only as that link
 * (`PersonReadEntry.linkOnly`); the stored group cannot tell it from another event, so of a history's receipt such a
 * group keeps only its link groups — and a group naming no Thread, which may be such an event's own group with its
 * Thread filtered out, is kept only when the receipt's page could hold no link event. A notice marked as written now
 * (`NOTICE_LINK_GROUPS`) is taken as stored. A receipt of any other read leaves its groups as they are. A notice whose receipt cannot be established (none was linked, or it does not prove a delivery of this
 * Space) was written by a writer that filtered each group to what its recipient read before storing it, so a group of
 * a link read may keep one end alone: it keeps its groups only when the ledger's Run made no read of this Space that
 * gives such links (`linkReadsPossible`), and otherwise drops each group naming a Task or an Inquiry Thread, keeping
 * the others.
 *
 * Each link a group names without its records (`EgressAssociation.records`: every notice written before they were kept,
 * and every link recovered from a receipt) is anchored to the records that already linked its ends when the notice was
 * written (`noticeAt`, its row's `created_at`; `anchorAssociations`): a link removed and made again since is another
 * link, which the notice never told. Without `noticeAt` such a group is dropped.
 */
export async function storedNoticeGroups(
  db: Queryable, spaceId: string, metadata: Record<string, unknown>, noticeAt?: string,
): Promise<EgressGroup[] | null> {
  const parsed = parseEgressGroups(metadata.source_pointer_groups);
  if (!parsed) return null;
  // Written as notices are now (`NOTICE_LINK_GROUPS`): every link it told is named, with its records.
  const linked = metadata[NOTICE_LINK_GROUPS_KEY] === NOTICE_LINK_GROUPS ? parsed : await recoveredNoticeGroups(db, spaceId, metadata, parsed);
  // Written as notices are now (`NOTICE_READER_GROUPS`): every Reader body group it told is marked.
  const groups = metadata[NOTICE_READER_GROUPS_KEY] === NOTICE_READER_GROUPS ? linked : await recoveredReaderGroups(db, spaceId, metadata, linked);
  return noticeAt ? anchorAssociations(db, spaceId, groups, noticeAt) : groups.filter(group => !group.association || group.association.records);
}

/**
 * The groups of a notice an earlier build wrote without marking its Reader body groups (`NOTICE_READER_GROUPS`): when
 * its trusted receipt (`noticeReceiptRead`) proves the Reader body read it announced (`reader.documents.get`, one read per
 * notice), every group of it is that read's and is judged by its gates (`EgressGroup.reader`); otherwise — no Source
 * item, Artifact or snapshot named, or no such receipt — its groups are taken as stored.
 */
async function recoveredReaderGroups(
  db: Queryable, spaceId: string, metadata: Record<string, unknown>, groups: EgressGroup[],
): Promise<EgressGroup[]> {
  if (groups.some(group => group.reader)
    || !groups.some(group => [...group.root, ...group.named].some(pointer => READER_BODY_TYPES.has(pointer.resource_type)))) return groups;
  if ((await noticeReceiptRead(db, spaceId, metadata))?.read !== READER_BODY_READ) return groups;
  return groups.map(group => ({ ...group, reader: true as const }));
}

/** `storedNoticeGroups` before the links it names are anchored: each recovered from the notice's receipt as it proves. */
async function recoveredNoticeGroups(
  db: Queryable, spaceId: string, metadata: Record<string, unknown>, groups: EgressGroup[],
): Promise<EgressGroup[]> {
  if (!groups.length) return groups;
  const read = await noticeReceiptRead(db, spaceId, metadata);
  // A link group an earlier build wrote names every record linking its ends then, whatever link its row told: of a
  // history's receipt it is narrowed to the one link its page could have told (`historyLinkGroups`); of a receipt that
  // cannot be established, which link it told cannot be shown, so it is not shown or counted as told at all.
  if (!read) groups = groups.filter(group => !group.association);
  const unnamed = groups.flatMap((group, index) => group.association ? [] : [index]);
  if (read && !TASK_INQUIRY_LINK_CARRYING_READS.has(read.read)) return groups;
  if (!unnamed.length && read?.read !== "tasks.work_history") return groups;
  if (!read) {
    const lists = unnamed.map(index => [...groups[index]!.root, ...groups[index]!.named]);
    const possible = await possibleTaskInquiryLinks(db, spaceId, lists);
    // One end alone, from a writer that filtered the other out for this recipient: kept only when no read of the
    // ledger's Run could have given a link.
    const ends = await linkEndsNamed(db, spaceId, lists);
    const oneEnd = ends.some(Boolean) && await linkReadsPossible(db, spaceId, metadata);
    const dropped = new Set(unnamed.filter((_, at) => possible[at] || (oneEnd && ends[at])));
    return groups.filter((_, index) => !dropped.has(index));
  }
  if (TASK_INQUIRY_LINK_BESIDE_READS.has(read.read)) {
    const threads = await inquiryThreadIds(db, spaceId, unnamed.flatMap(index => groups[index]!.named));
    // A history's group naming no Thread may be a link event's own group all the same: an earlier build gave such an
    // event a group of its Task (and its Run) beside its link group, and filtered the Thread out of it for a member who
    // does not read it, so the stored group cannot be told from another event's. It is kept only when the page its
    // receipt read could hold no link event (`historyPageLinkEvents`: as its receipt's own events prove, or for an
    // earlier receipt none recorded below the page's position).
    const history = read.read === "tasks.work_history";
    const param = (value: unknown) => typeof value === "string" ? value.trim() : "";
    const page = history
      ? await historyPageLinkEvents(db, spaceId, param(read.params.taskId), param(read.query.before_seq) || null, read.events)
      : null;
    const ordinary = !page?.possible;
    const recovered: EgressGroup[] = [];
    for (const group of groups) {
      if (group.association) { recovered.push(group); continue; }
      const linked = group.named.filter(pointer => pointer.resource_type === "space_object" && threads.has(pointer.id));
      const tasks = [...new Set(group.root.filter(pointer => pointer.resource_type === "task").map(pointer => pointer.id))];
      // A history's event naming a Thread may have been a link event alone: only its link groups are kept.
      if (ordinary && !(history && linked.length)) {
        recovered.push({ root: group.root, named: group.named.filter(pointer => !linked.includes(pointer)) });
      }
      if (tasks.length !== 1) continue;
      // Each link group names its Thread and what else its row named but other Threads, whose links it does not tell.
      const rest = group.named.filter(pointer => !linked.includes(pointer));
      for (const thread of linked) {
        recovered.push({ root: [{ resource_type: "task", id: tasks[0]! }], named: [thread, ...rest], association: { task: tasks[0]!, thread: thread.id } });
      }
    }
    return page ? historyLinkGroups(param(read.params.taskId), page.records, recovered) : recovered;
  }
  const param = (name: string) => typeof read.params[name] === "string" ? (read.params[name] as string).trim() : "";
  const only = (pointers: readonly EgressPointer[], type: string) => {
    const found = [...new Set(pointers.filter(pointer => pointer.resource_type === type).map(pointer => pointer.id))];
    return found.length === 1 ? found[0]! : "";
  };
  const recovered: EgressGroup[] = [];
  for (const group of groups) {
    if (group.association) { recovered.push(group); continue; }
    const association = read.read === "tasks.inquiry_threads"
      ? { task: param("taskId"), thread: only(group.root, "space_object") }
      : { task: only(group.root, "task"), thread: param("threadId") };
    if (association.task && association.thread) recovered.push({ ...group, association });
  }
  return recovered;
}

/**
 * The link groups of an earlier build's notice of a Task's history (`tasks.work_history`), each bound to the one link
 * record it told: a group's link, stored with every record linking its ends when it was written or recovered with none,
 * is the link of the one link event its receipt's page gave for those ends (`historyPageLinkEvents`: the events its
 * receipt names) — among the records it stored, when it stored some. A group whose page gave no such event (one telling
 * the link by another event's reference), several (two roles of the same ends, or a link removed and made again) or
 * one naming no record, or whose receipt names no events (an earlier receipt: `events` null), cannot show which link it
 * told: it is not shown, and an earlier notice holding it tells no later group of the record. A group of another Task
 * than the page's is dropped too. Groups bound to no link are kept as they are.
 */
function historyLinkGroups(
  taskId: string, events: ReadonlyMap<string, ReadonlyArray<string | null>> | null, groups: readonly EgressGroup[],
): EgressGroup[] {
  return groups.flatMap(group => {
    if (!group.association) return [group];
    if (!events || group.association.task !== taskId) return [];
    const stored = group.association.records;
    const candidates = [...new Set(events.get(group.association.thread) ?? [])];
    if (candidates.length !== 1 || candidates[0] === null || (stored && !stored.includes(candidates[0]!))) return [];
    return [{ ...group, association: associationOf({ task: group.association.task, thread: group.association.thread, records: [candidates[0]!] }) }];
  });
}

/**
 * A notice's trusted receipt as `noticeReceiptRead` proves it: the read it delivered and, of a Task history's receipt
 * written since it kept them (`DELIVERED_TASK_EVENTS`), the work events its model page actually gave — null for an
 * earlier receipt, which kept neither them nor its page's snapshot.
 */
interface NoticeReceipt { read: string; params: Record<string, unknown>; query: Record<string, unknown>; events: string[] | null }

/**
 * The read of a notice's trusted receipt: the successful personal account read event its writer linked
 * (`receipt_event_id`), of the ledger record's own Run (`egress_record_id`), that delivered rows of this Space — the same
 * proof a bare plugin Role's source is taken from (`bareRoleSources`). Null when the notice names none or it proves
 * no such delivery.
 */
async function noticeReceiptRead(
  db: Queryable, spaceId: string, metadata: Record<string, unknown>,
): Promise<NoticeReceipt | null> {
  const recordId = typeof metadata.egress_record_id === "string" ? metadata.egress_record_id : null;
  const receiptId = typeof metadata.receipt_event_id === "string" ? metadata.receipt_event_id : null;
  if (!recordId || !receiptId) return null;
  const { rows: [receipt] } = await db.query<{ read: unknown; delivery: unknown; status: string; ok: unknown; events: unknown }>(
    `SELECT e.metadata_json->'account_read' AS read, e.metadata_json->'model_delivery' AS delivery, e.status,
            e.metadata_json->'ok' AS ok, e.metadata_json->'${DELIVERED_TASK_EVENTS}' AS events
       FROM content_egress_records r
       JOIN run_events e ON e.space_id=r.target_personal_space_id AND e.run_id=r.target_run_id
      WHERE r.id=$1 AND r.source_space_id=$2 AND e.metadata_json->>'action_id'=$3
        AND e.event_type='action_completed' AND e.id=$4`, [recordId, spaceId, PERSONAL_ACCOUNT_READ_ACTION, receiptId]);
  const entry = receipt?.read && typeof receipt.read === "object" ? receipt.read as Record<string, unknown> : null;
  const delivery = receipt?.delivery && typeof receipt.delivery === "object" ? receipt.delivery as Record<string, unknown> : null;
  if (!receipt || receipt.status !== "succeeded" || receipt.ok !== true || delivery?.delivered !== true
    || typeof delivery.count !== "number" || delivery.count <= 0
    || entry?.kind !== "entry" || entry.space_id !== spaceId || typeof entry.read !== "string") return null;
  const record = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : {};
  const events = Array.isArray(receipt.events) && receipt.events.every(id => typeof id === "string" && id) ? receipt.events as string[] : null;
  return { read: entry.read, params: record(entry.params), query: record(entry.query), events };
}

/**
 * The link events of an Inquiry Thread (`task.entity_linked`) a Task's history page could have given, as its receipt
 * proves: `possible` whether it could hold any, and `records` the link record each such event names
 * (`task.entity_linked:<record>`, the key `linkTaskToProblem` writes), by Thread — `null` for an event naming none —
 * or `records: null` when which link the page told cannot be shown.
 *
 * A receipt that keeps the events its page gave (`NoticeReceipt.events`) proves both exactly: the link events among
 * them, read back by id, whatever was written beside the page before or after its delivery or within the same
 * millisecond. One of them no longer found (its Project deleted since) proves nothing. An earlier receipt kept neither
 * the events nor its page's snapshot, and the time of its writing is no proof of what its page held: the page could hold
 * a link event whenever one is recorded below its position (`before_seq`; from the newest when none) now — events are
 * never rewritten, so one that exists now and was not then only adds to the doubt — and which link a group of it told
 * is never shown. A Task or position that is not a history's could hold one, unshown.
 */
async function historyPageLinkEvents(
  db: Queryable, spaceId: string, taskId: string, before: string | null, events: readonly string[] | null,
): Promise<{ possible: boolean; records: Map<string, Array<string | null>> | null }> {
  const unshown = { possible: true, records: null };
  if (!taskId || (before !== null && !/^[1-9][0-9]{0,17}$/.test(before))) return unshown;
  const linkEvent = "e.event_kind='task.entity_linked' AND e.data_json->>'entity_type'='inquiry_thread'";
  if (!events) {
    const { rowCount } = await db.query(
      `SELECT 1 FROM project_work_events e WHERE e.space_id=$1 AND e.subject_type='task' AND e.subject_id=$2 AND ${linkEvent}
          AND ($3::bigint IS NULL OR e.seq<$3) LIMIT 1`, [spaceId, taskId, before]);
    return { possible: rowCount !== 0, records: null };
  }
  const wanted = [...new Set(events)];
  if (!wanted.length) return { possible: false, records: new Map() };
  const { rows } = await db.query<{ id: string; thread: string | null; record: string | null }>(
    `SELECT e.id, CASE WHEN ${linkEvent} THEN e.data_json->>'entity_id' END AS thread,
            CASE WHEN e.idempotency_key LIKE 'task.entity_linked:%' THEN NULLIF(substr(e.idempotency_key, 20), '') END AS record
       FROM project_work_events e WHERE e.space_id=$1 AND e.subject_type='task' AND e.subject_id=$2 AND e.id=ANY($3::varchar[])`,
    [spaceId, taskId, wanted]);
  if (rows.length !== wanted.length) return unshown;
  const records = new Map<string, Array<string | null>>();
  for (const row of rows) if (row.thread) records.set(row.thread, [...records.get(row.thread) ?? [], row.record]);
  return { possible: records.size > 0, records };
}

/** Which of these pointers' ids are Inquiry Threads of this Space. */
async function inquiryThreadIds(db: Queryable, spaceId: string, pointers: readonly EgressPointer[]): Promise<Set<string>> {
  const ids = [...new Set(pointers.filter(pointer => pointer.resource_type === "space_object").map(pointer => pointer.id))];
  if (!ids.length) return new Set();
  return new Set((await db.query<{ id: string }>(
    "SELECT object_id AS id FROM inquiry_threads WHERE space_id=$1 AND object_id=ANY($2::varchar[])", [spaceId, ids],
  )).rows.map(row => row.id));
}

/** For each pointer list, whether it names a Task or an Inquiry Thread of this Space: one end of a possible link. */
async function linkEndsNamed(db: Queryable, spaceId: string, lists: ReadonlyArray<readonly EgressPointer[]>): Promise<boolean[]> {
  const threads = await inquiryThreadIds(db, spaceId, lists.flat());
  return lists.map(pointers => pointers.some(pointer => pointer.resource_type === "task"
    || (pointer.resource_type === "space_object" && threads.has(pointer.id))));
}

/**
 * Whether the notice's ledger record (`egress_record_id`) may hold a Task–Inquiry link: false only when its Run's
 * trusted receipts — the successful personal account read events of that Run, written by the formal read in the
 * transaction that released its rows — prove that no read of this Space it made could give one (none of
 * `TASK_INQUIRY_LINK_CARRYING_READS` delivered rows of it). A notice naming no ledger record, or one not found, may.
 */
async function linkReadsPossible(db: Queryable, spaceId: string, metadata: Record<string, unknown>): Promise<boolean> {
  const recordId = typeof metadata.egress_record_id === "string" ? metadata.egress_record_id : null;
  if (!recordId) return true;
  const { rows: [ledger] } = await db.query<{ possible: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM run_events e
        WHERE e.space_id=r.target_personal_space_id AND e.run_id=r.target_run_id AND e.event_type='action_completed'
          AND e.metadata_json->>'action_id'=$3 AND e.metadata_json->'account_read'->>'space_id'=$2
          AND e.metadata_json->'account_read'->>'read'=ANY($4::text[])
          AND e.metadata_json->'model_delivery'->>'delivered'='true'
          AND COALESCE(e.metadata_json->'model_delivery'->>'count', '1') <> '0') AS possible
       FROM content_egress_records r WHERE r.id=$1 AND r.source_space_id=$2`,
    [recordId, spaceId, PERSONAL_ACCOUNT_READ_ACTION, [...TASK_INQUIRY_LINK_CARRYING_READS]]);
  return !ledger || ledger.possible;
}

/** For each pointer list, whether it names a Task beside an Inquiry Thread of this Space: a possible Task–Inquiry link. */
async function possibleTaskInquiryLinks(db: Queryable, spaceId: string, lists: ReadonlyArray<readonly EgressPointer[]>): Promise<boolean[]> {
  const candidates = lists.map(pointers => pointers.some(pointer => pointer.resource_type === "task")
    ? pointers.filter(pointer => pointer.resource_type === "space_object").map(pointer => pointer.id) : []);
  const ids = [...new Set(candidates.flat())];
  if (!ids.length) return lists.map(() => false);
  const threads = new Set((await db.query<{ id: string }>(
    "SELECT object_id AS id FROM inquiry_threads WHERE space_id=$1 AND object_id=ANY($2::varchar[])", [spaceId, ids],
  )).rows.map(row => row.id));
  return candidates.map(found => found.some(id => threads.has(id)));
}

/**
 * A bare plugin Role needs the successful account-read receipt linked by the notice's writer. The receipt must
 * belong to the ledger's Run and deliver rows of this Space. The catalog read admits every member, while a Role read
 * requires the Project that offered it and, for a single-Role selector, the key it names. Older notices without a
 * receipt link cannot establish which delivery produced the Role.
 */
interface BareRoleSources { catalog: boolean; projects: string[]; key: string | null }

async function bareRoleSources(db: Queryable, spaceId: string, metadata: Record<string, unknown>): Promise<BareRoleSources> {
  const none: BareRoleSources = { catalog: false, projects: [], key: null };
  const entry = await noticeReceiptRead(db, spaceId, metadata);
  if (!entry) return none;
  if (entry.read === "catalog.agent_roles") return { ...none, catalog: true };
  if (!entry.read.startsWith("agent_roles.")) return none;
  const project = typeof entry.query.project_id === "string" ? entry.query.project_id.trim() : "";
  // A Role read with no Project offered no plugin Role.
  if (!project) return none;
  // A single Role's read delivered only the Role it named; the list, any Role the Project offered.
  const key = entry.read === "agent_roles.list" ? null : typeof entry.params.roleId === "string" ? entry.params.roleId : "";
  return { catalog: false, projects: [project], key };
}

/** The member's active role in the Space, or null when they are not an active member. */
async function activeRole(db: Queryable, spaceId: string, userId: string): Promise<string | null> {
  return (await db.query<{ role: string }>(
    "SELECT role FROM space_memberships WHERE space_id=$1 AND user_id=$2 AND status='active' LIMIT 1", [spaceId, userId],
  )).rows[0]?.role ?? null;
}

/**
 * The running server's on-disk catalogs a pointer may name (`config.catalogRoot`, as `catalog.agent_roles` reads it):
 * the notice is written and listed against the same catalog the read served. Without it a catalog role is not shown.
 */
export interface NoticeCatalogs {
  catalogRoot?: string;
  /**
   * The running server's configuration, for a plugin's Agent role named with the Project that offered it
   * (`agentRoles/rolePointer.ts`): shown only to a member that Project offers it to now (`listSpecs`). Without it
   * such a Role is not shown.
   */
  config?: ServerConfig;
  /**
   * For a stored notice (`visibleNoticePointers`), where a plugin Role it names by its key alone came from
   * (`bareRoleSources`). Absent while a notice is written: a key alone is then the server catalog's listing, since an
   * Agent role read names a plugin Role with its Project.
   */
  bareRoleSources?: BareRoleSources;
}

/**
 * Those of `ids` (Source items or evidence) whose text, where it was copied from an internal origin (an Activity, a
 * Run's event, an Artifact: `itemHasInternalOriginSql`, `evidenceNeedsOriginCheckSql`), the reader reads at every such
 * origin as the person alone — the origin gate of the item's and evidence's own detail route (`unreadableOriginCopies`)
 * without oversight. A notice and its read-back name such a copy only while its origins are read so.
 */
async function originCopiesReadable(
  db: Queryable, spaceId: string, userId: string, type: "source_item" | "extracted_evidence", ids: string[],
): Promise<string[]> {
  if (!ids.length) return ids;
  const copied = type === "source_item"
    ? `SELECT x.id FROM source_items x WHERE x.space_id=$1 AND x.id=ANY($2::varchar[]) AND ${itemHasInternalOriginSql("x")}`
    : `SELECT x.id FROM extracted_evidence x WHERE x.space_id=$1 AND x.id=ANY($2::varchar[]) AND ${evidenceNeedsOriginCheckSql("x")}`;
  const checked = (await db.query<{ id: string }>(copied, [spaceId, ids])).rows.map(row => row.id);
  const unreadable = new Set(await unreadableOriginCopies(db, { spaceId, userId }, type, checked, { includeOversight: false }));
  return ids.filter(id => !unreadable.has(id));
}

/** These Space objects less the Notes whose Source lineage does not admit this reader (`sourceLineageReadableTargets`). */
async function lineageReadableNotes(db: Queryable, spaceId: string, userId: string, ids: string[]): Promise<string[]> {
  if (!ids.length) return ids;
  const notes = (await db.query<{ id: string }>(
    "SELECT id FROM space_objects WHERE space_id=$1 AND id=ANY($2::varchar[]) AND object_type='note'", [spaceId, ids],
  )).rows.map(row => row.id);
  if (!notes.length) return ids;
  const shown = await sourceLineageReadableTargets(db, spaceId, "note", notes, { viewerUserId: userId });
  const gated = new Set(notes);
  return ids.filter(id => !gated.has(id) || shown.has(id));
}

async function readableIds(
  db: Queryable, spaceId: string, userId: string, type: string, ids: string[], catalogs: NoticeCatalogs,
): Promise<string[]> {
  const select = async (sql: string) => (await db.query<{ id: string }>(sql, [spaceId, ids, userId])).rows.map(row => row.id);
  if (type === "space") return ids.filter(id => id === spaceId);
  // A catalog key, shown only beside a readable pointer (`CONTEXT_ONLY`).
  if (type === "extraction_profile") return ids;
  // Focus Areas are the Space's own vocabulary: every member reads them.
  if (type === "focus_area") return select(`SELECT id FROM focus_areas WHERE space_id=$1 AND id=ANY($2::varchar[]) AND $3::varchar IS NOT NULL`);
  // The server's Provider setup catalogs: what `providers.vendors` / `providers.presets` serve every member, by an id
  // the catalog still holds.
  if (type === "provider_vendor" || type === "provider_preset") {
    const catalog = new Set<string>((type === "provider_vendor" ? listProviderVendors() : listProviderPresets()).map(row => row.id));
    return (await activeRole(db, spaceId, userId)) === null ? [] : ids.filter(id => catalog.has(id));
  }
  // The running server's job handler registry: what `jobs.handlers` serves every member, by a name the server's
  // configuration still registers (`registeredJobHandlers`). Without that configuration none is shown.
  if (type === "job_handler") {
    if (!catalogs.config || (await activeRole(db, spaceId, userId)) === null) return [];
    const { registeredJobHandlers } = await import("../jobs/handlerCatalog.js");
    const registry = new Set(await registeredJobHandlers(catalogs.config));
    return ids.filter(id => registry.has(id));
  }
  // The server's own settings every member reads (`notifications.webhook_policy`, `conversation_inputs.voice`), by the one fixed id each has.
  if (type === "server_setting") return (await activeRole(db, spaceId, userId)) === null ? [] : ids.filter(id => SERVER_SETTINGS.has(id));
  // The server's Source recipe step registry: what `sources.recipe_primitives` serves every member.
  if (type === "source_recipe_primitive") {
    const registry = new Set<string>(listSourceRecipePrimitives().map(row => row.name));
    return (await activeRole(db, spaceId, userId)) === null ? [] : ids.filter(id => registry.has(id));
  }
  // The server's on-disk catalog: what `catalog.summary` and `catalog.agent_roles` serve every member, the summary by
  // its one fixed id, an Agent role by a key the catalog still holds.
  if (type === "server_catalog") return (await activeRole(db, spaceId, userId)) === null ? [] : ids.filter(id => id === "summary");
  if (type === "catalog_agent_role") {
    if (!catalogs.catalogRoot || (await activeRole(db, spaceId, userId)) === null) return [];
    const roles = new Set((await listAgentRoles(catalogs.catalogRoot)).items.map(role => role.key));
    const shown: string[] = [];
    for (const id of ids) {
      // A plugin's Role read through a Project: by the Role offer that Project makes the member now — read and
      // active, the plugin enabled and bound there — with the same catalog (`listSpecs`), never by its key alone.
      const plugin = parsePluginRolePointerId(id);
      if (!plugin) {
        if (!roles.has(id)) continue;
        // A plugin's Role by its key alone in a stored notice: shown only by the source its own delivery proves. An
        // Agent role read through a Project (an earlier notice kept no Project beside the key) is judged by that
        // Project's offer now; one the server catalog's listing delivered stays a catalog key; one whose source cannot
        // be shown is not shown.
        const sources = catalogs.bareRoleSources;
        if (pluginOfAgentRole(id) && sources) {
          if (sources.key !== null && sources.key !== id) continue;
          if (sources.projects.length) {
            const config = catalogs.config;
            if (!config || config.catalogRoot !== catalogs.catalogRoot) continue;
            let offered = true;
            for (const projectId of sources.projects) {
              if (!(await listSpecs(config, { db, spaceId, userId, projectId })).some(role => role.key === id)) { offered = false; break; }
            }
            if (!offered) continue;
          } else if (!sources.catalog) continue;
        }
        shown.push(id);
        continue;
      }
      const config = catalogs.config;
      if (!config || config.catalogRoot !== catalogs.catalogRoot) continue;
      const offered = await listSpecs(config, { db, spaceId, userId, projectId: plugin.projectId });
      if (offered.some(role => role.key === plugin.key)) shown.push(id);
    }
    return shown;
  }
  // A network profile is read on the settings page's gate (`network_profiles.get`): the Space's owner or an admin,
  // while the profile exists.
  if (type === "network_profile") {
    if (!isSpaceOwnerOrAdmin(await activeRole(db, spaceId, userId))) return [];
    return select(`SELECT id FROM network_profiles WHERE space_id=$1 AND id=ANY($2::varchar[]) AND $3::varchar IS NOT NULL`);
  }
  if (type === "user") {
    return select(`SELECT user_id AS id FROM space_memberships
                    WHERE space_id=$1 AND user_id=ANY($2::varchar[]) AND status='active' AND $3::varchar IS NOT NULL`);
  }
  if (type === "project") {
    return select(`SELECT project.id FROM projects project
                    WHERE project.space_id=$1 AND project.id=ANY($2::varchar[])
                      AND ${projectReadAccessSql("project.space_id", "project.id", "$3")}`);
  }
  // A Project Folder is read through its own gate (`projectFolderReadAccessSql`), as the Project page lists it — never
  // by its Project's gate alone, so a Folder that gate one day restricts is not announced to every Project reader.
  if (type === "project_folder") {
    return select(`SELECT folder.id FROM project_folders folder
                    WHERE folder.space_id=$1 AND folder.id=ANY($2::varchar[])
                      AND ${projectFolderReadAccessSql({ spaceExpr: "folder.space_id", projectFolderExpr: "folder.id", userExpr: "$3" })}`);
  }
  if (type === "room") {
    return select(`SELECT room.id FROM rooms room
                    WHERE room.space_id=$1 AND room.id=ANY($2::varchar[]) AND room.status='active'
                      AND ${roomConversationReadAccessSql("room.space_id", "room.id", "$3")}`);
  }
  // A calendar event is read as the calendar's own reads show it (`calendarEventReadableSql`): the whole calendar of a
  // Household the member belongs to, or of a Personal Space they own; an event deleted since is not shown.
  if (type === "calendar_event") {
    return select(`SELECT event.id FROM calendar_events event
                    WHERE event.space_id=$1 AND event.id=ANY($2::varchar[])
                      AND ${calendarEventReadableSql("event", "$3")}`);
  }
  const scoped = PARENT_SCOPED[type];
  if (scoped) {
    const rows = (await db.query<Record<string, string | null>>(
      `SELECT DISTINCT ${[scoped.idColumn, ...scoped.parents.map(([, column]) => column)].map(column => `scoped.${column}`).join(",")}
         FROM ${scoped.table} scoped WHERE scoped.space_id=$1 AND scoped.${scoped.idColumn}=ANY($2::varchar[])`,
      [spaceId, ids],
    )).rows;
    // A row is shown only when every row the pointer names passes every parent gate.
    const allowed = new Map<string, boolean>();
    for (const [parentType, column] of scoped.parents) {
      const parentIds = [...new Set(rows.map(row => row[column]).filter((id): id is string => !!id))];
      const readable = new Set(parentIds.length ? await readableIds(db, spaceId, userId, parentType, parentIds, catalogs) : []);
      for (const row of rows) {
        const id = row[scoped.idColumn]!;
        const parent = row[column];
        allowed.set(id, allowed.get(id) !== false && !!parent && readable.has(parent));
      }
    }
    // Evaluations a Run produced are readable only while that Run is.
    if (type === "task_evaluation") {
      const runGated = await select(`SELECT evaluation.id FROM task_evaluations evaluation
                    WHERE evaluation.space_id=$1 AND evaluation.id=ANY($2::varchar[])
                      AND ${runInheritedReadSql("evaluation.run_id", "evaluation.space_id", "$3", { includeOversight: false })}`);
      for (const id of allowed.keys()) if (!runGated.includes(id)) allowed.set(id, false);
    }
    // A Project's Source item link is read as the Project's item list shows it: its link and binding
    // active, its item readable, and delivered to Project members or admitted by connection and subscription.
    if (type === "project_source_item_link") {
      const linkGated = await select(`SELECT link.id FROM project_source_item_links link
                    WHERE link.space_id=$1 AND link.id=ANY($2::varchar[])
                      AND ${projectSourceItemLinkReadableClause("link", "$3", { includeOversight: false })}`);
      for (const id of allowed.keys()) if (!linkGated.includes(id)) allowed.set(id, false);
    }
    return [...allowed].filter(([, ok]) => ok).map(([id]) => id);
  }
  // A Source connection is read by its Source policy (owner, readers, admins when allowed), and within its Project.
  if (type === "source_connection") {
    const allowed = await readableSourceConnectionIds(db, spaceId, ids, { viewerUserId: userId });
    return select(`SELECT connection.id FROM source_connections connection
                    WHERE connection.space_id=$1 AND connection.id=ANY($2::varchar[]) AND connection.deleted_at IS NULL
                      AND (connection.project_id IS NULL
                        OR ${projectReadAccessSql("connection.space_id", "connection.project_id", "$3")})`)
      .then(rows => rows.filter(id => allowed.has(id)));
  }
  // A Source item is read through its connection and the reader's subscription, as its own routes read it.
  if (type === "source_item") {
    return originCopiesReadable(db, spaceId, userId, "source_item", await select(`SELECT item.id FROM source_items item
                    WHERE item.space_id=$1 AND item.id=ANY($2::varchar[])
                      AND ${contentResourceDefinition("source_item")?.activePredicate?.("item") ?? "true"}
                      AND ${sourceItemReadableClause("item", "$3", false, { includeOversight: false })}`));
  }
  // A conversation (a WeChat lookup's history) is read as its Room reads it, within its frozen audience;
  // one outside a Room only by the person whose conversation it is.
  if (type === "conversation") {
    return select(`SELECT conversation.id FROM sessions conversation
                    WHERE conversation.space_id=$1 AND conversation.id=ANY($2::varchar[]) AND conversation.status='active'
                      AND CASE WHEN conversation.room_id IS NULL THEN conversation.user_id=$3
                        ELSE ${roomConversationReadableSql("conversation", "$3")} END`);
  }
  // A Room conversation (`rooms.conversations`, the root of a transcript row) as the Room's own reads show it to the member.
  if (type === "room_conversation") {
    return select(`SELECT conversation.id FROM sessions conversation
                    WHERE conversation.space_id=$1 AND conversation.id=ANY($2::varchar[])
                      AND ${roomConversationReadableSql("conversation", "$3")}`);
  }
  // A person's Room message, named only by a notice an earlier private build wrote (no read gives one to the model now),
  // as its conversation's transcript shows it to the member; its group is shown only while it is (`visibleEgressGroups`).
  if (type === "room_message") {
    return select(`SELECT message.id FROM messages message
                     JOIN sessions conversation ON conversation.id=message.session_id AND conversation.space_id=message.space_id
                    WHERE message.space_id=$1 AND message.id=ANY($2::varchar[])
                      AND ${roomMessageReadableSql("message", "conversation", "$3")}`);
  }
  // Personal retrieval names its objects by retrieval type (a Note); their read gate is the B11 type's.
  const contentType = contentResourceDefinition(type)
    ? type
    : contentResourceTypeForRetrievalObject(type as RetrievalObjectType);
  const definition = contentType ? contentResourceDefinition(contentType) : null;
  if (!definition) return [];
  const alias = "notice_resource";
  const runColumn = RUN_COLUMN[definition.resourceType];
  const readable = await select(`SELECT ${alias}.id FROM ${definition.tableName} ${alias}
                    WHERE ${alias}.space_id=$1 AND ${alias}.id=ANY($2::varchar[])
                      AND ${definition.activePredicate?.(alias) ?? "true"}
                      AND ${contentAccessSql({ definition, alias, userExpr: "$3", includeOversight: false })}
                      ${runColumn ? `AND ${roomRunReadAccessSql(`${alias}.${runColumn}`, `${alias}.space_id`, "$3")}` : ""}
                      ${definition.resourceType === "extracted_evidence"
                        // Evidence is read only through the Source item, snapshot and Space object its text was derived
                        // from, as its own routes and a Relations source link list it (no oversight).
                        ? `AND ${evidenceProvenanceReadableClause(alias, "$3", false, { includeOversight: false })}` : ""}`);
  // Evidence copied from an internal origin is read, as its detail route reads it, only while that origin is (no oversight).
  if (definition.resourceType === "extracted_evidence") return originCopiesReadable(db, spaceId, userId, "extracted_evidence", readable);
  // A Note is read, as its detail reads it (`getNoteRow`), only while its whole Source lineage admits the reader.
  if (definition.resourceType === "space_object") return lineageReadableNotes(db, spaceId, userId, readable);
  // A Run is read as its own page reads it (`getVisibleRun`): past its ACL and Room, its domain's gate (a reading
  // method, theme or Note draft Run's dependencies). A notice — at generation and when read back — names a Run,
  // as its root or beside another, only while that page would show it.
  if (definition.resourceType === "run") {
    if (!readable.length) return readable;
    const runs = (await db.query<RunRecord>("SELECT * FROM runs WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id", [spaceId, readable])).rows;
    const shown: string[] = [];
    for (const run of runs) if (await domainRunLevel(db, run, userId, "summary") !== null) shown.push(run.id);
    return shown;
  }
  if (definition.resourceType !== "artifact") return readable;
  // An Artifact's research and retrieval-release gates are the decision's own.
  const decided: string[] = [];
  for (const id of readable) {
    if (await contentDecisionFromDb(db, { spaceId, userId }, "artifact", id, { includeOversight: false }) !== "deny") decided.push(id);
  }
  return decided;
}

const pointerKeysOf = (group: EgressGroup) => [...group.root, ...group.named].map(pointerKey);

/** Every pointer a stored notice holds. Judged for its recipient (`visibleNoticePointers`) it shows some of these, never another. */
function storedPointerKeys(metadata: Record<string, unknown>): Set<string> {
  if (metadata.source_pointer_groups !== undefined) return new Set((parseEgressGroups(metadata.source_pointer_groups) ?? []).flatMap(pointerKeysOf));
  return new Set(Array.isArray(metadata.source_pointers) ? metadata.source_pointers.filter(isPointer).map(pointerKey) : []);
}

/**
 * Announces a content egress to each active member of the source Space with
 * only the groups that member may see (`visibleEgressGroups`), judged before
 * anything is left out as already told: a later release of the same ledger
 * record (`dedupeRecordId`) leaves out a group only when the member's earlier
 * notices of the record (`visibleNoticeGroups`, judged now) still show what it
 * holds under the same gates — a group of general gates by what earlier such
 * groups show, a Task–Inquiry link by an earlier group of its link record, a
 * Reader body (`EgressGroup.reader`) by an earlier Reader body group of the same
 * whole root (its item and the very body version shown) — and otherwise
 * announces the group whole, its root included. A group under one kind of gate
 * never tells one under another: either may be withdrawn while the other still
 * shows. A member who may see none of them gets nothing. `pointerMetadata`
 * carries no pointers of its own.
 *
 * An earlier notice is judged only when what it holds could tell a group not yet told: judging costs several
 * statements, and a Run that pages through a list has one notice for each page it read.
 */
export async function notifyContentEgress(
  db: Queryable,
  spaceId: string,
  pointerMetadata: Record<string, unknown>,
  groups: readonly EgressGroup[],
  options: { dedupeRecordId?: string } & NoticeCatalogs = {},
): Promise<void> {
  const catalogs: NoticeCatalogs = { catalogRoot: options.catalogRoot, config: options.config };
  // Each link the groups announce, named by the records that link its ends now: the notice tells that link alone.
  groups = await anchorAssociations(db, spaceId, groups);
  const members = await db.query<{ user_id: string }>(
    `SELECT user_id FROM space_memberships WHERE space_id=$1 AND status='active' ORDER BY user_id`,
    [spaceId],
  );
  for (const { user_id: userId } of members.rows) {
    let shown = await visibleEgressGroups(db, spaceId, userId, groups, catalogs);
    if (shown.length && options.dedupeRecordId) {
      // What earlier notices of the record still show: the pointers of their groups bound to no link, and each link
      // group shown — a link told only while one of its records links its ends, so it covers another group's pointers
      // only for as long as that group is the link it told.
      // A group bound to no link is told by what earlier groups bound to none still show — never by a link group, which
      // a removed link withdraws. A link group is told when, for each of its records, an earlier group shown by that
      // record shows all it holds: whenever the new group would be shown, so is one of those. Another record linking
      // the same ends (a link removed and made again, or the same ends in another role) tells nothing of it. A Reader
      // body group is told only by an earlier Reader body group of its whole root that shows all it holds, and tells
      // only such a group: whenever either is shown under its own gates, so is the other.
      const told = new Set<string>();
      const toldLinks: Array<{ records: Set<string>; pointers: Set<string> }> = [];
      // Each Reader body group shown, by its whole root: judged by the Reader body gates, it tells only a Reader body
      // group of the same item and body version — never one of general gates, nor they it.
      const toldReader: Array<{ root: string; pointers: Set<string> }> = [];
      const isTold = (group: EgressGroup): boolean => {
        const pointers = pointerKeysOf(group);
        if (group.reader) {
          const root = rootKeyOf(group);
          return toldReader.some(earlier => earlier.root === root && pointers.every(pointer => earlier.pointers.has(pointer)));
        }
        if (!group.association) return pointers.every(pointer => told.has(pointer));
        return (group.association.records ?? []).every(record => toldLinks.some(link => link.records.has(record)
          && pointers.every(pointer => link.pointers.has(pointer))));
      };
      const earlier = await db.query<{ metadata: Record<string, unknown> | null; at: string }>(
        `SELECT pointer_metadata_json AS metadata, created_at::text AS at FROM space_member_notifications
          WHERE space_id=$1 AND recipient_user_id=$2 AND event_type='content_egress'
            AND pointer_metadata_json->>'egress_record_id'=$3`,
        [spaceId, userId, options.dedupeRecordId],
      );
      const notices = earlier.rows.map(row => ({ metadata: row.metadata ?? {}, at: row.at, holds: storedPointerKeys(row.metadata ?? {}) }));
      // The groups that may yet prove told: those of which earlier notices hold every pointer, shown now or not.
      let open = shown.filter(group => pointerKeysOf(group).every(pointer => notices.some(notice => notice.holds.has(pointer))));
      // Only what an earlier notice still shows counts as told: a group of it withdrawn since (a Room
      // the member left) told nothing that a new group may be left out for.
      for (const { metadata, at, holds } of notices) {
        open = open.filter(group => !isTold(group));
        if (!open.length) break;
        // A link or a Reader body is told by one group that holds all of it, any other group by several together.
        if (!open.some(group => group.association || group.reader
          ? pointerKeysOf(group).every(pointer => holds.has(pointer)) : pointerKeysOf(group).some(pointer => holds.has(pointer)))) continue;
        if (metadata.source_pointer_groups === undefined) {
          for (const pointer of await visibleNoticePointers(db, spaceId, userId, metadata, catalogs, at)) told.add(pointerKey(pointer));
          continue;
        }
        for (const group of await visibleNoticeGroups(db, spaceId, userId, metadata, catalogs, at)) {
          const pointers = pointerKeysOf(group);
          if (group.association) toldLinks.push({ records: new Set(group.association.records), pointers: new Set(pointers) });
          else if (group.reader) toldReader.push({ root: rootKeyOf(group), pointers: new Set(pointers) });
          else for (const pointer of pointers) told.add(pointer);
        }
      }
      shown = shown.filter(group => !isTold(group));
    }
    if (!shown.length) continue;
    await db.query(
      `INSERT INTO space_member_notifications
         (id, space_id, recipient_user_id, event_type, pointer_metadata_json, created_at)
       VALUES (gen_random_uuid()::text, $1, $2, 'content_egress', $3::jsonb, now())`,
      [spaceId, userId, JSON.stringify({ ...pointerMetadata, source_pointers: groupPointers(shown), source_pointer_groups: shown })],
    );
  }
}
