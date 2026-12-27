import type { ContentVisibility } from "../access/contentAccessTypes.js";
import { optionalObject } from "../routeUtils/values.js";

interface ContextTaintInput {
  ownerUserId: string | null;
  visibility: ContentVisibility;
  /** The live delivery authorizer proved this is part of the Room's own turn. */
  roomTurnBaseline?: boolean;
  /**
   * The Project's work documents given to a Room turn, which the live gate proved everyone who reads the answer
   * reads. Not the turn's own words, so such a reply never leaves the Space on `room_reply_baseline_only`; nor
   * anything its readers lack, so what the turn says is still its conversation's (`isRoomTurnProjectContent`).
   */
  projectDocuments?: boolean;
  /**
   * This item only names the owner of a plugin read recorded in the same write (`pluginReads`), whose
   * provenance that entry carries. Any other item, including one whose writer does not say, is ordinary content.
   */
  pluginReadOwner?: true;
  /**
   * The turn's own instruction or standing framing (its message, run and Room instructions, the Agent's and
   * Project's instructions, Skills, the conversation's own history), attributed to the instructing person by
   * construction and held by everyone who reads the conversation. It is never a source fact of theirs
   * (`ordinary_source_owner_user_ids`). Only `TURN_FRAMING_SOURCE_TYPES` may set it; anything else counts.
   */
  turnFraming?: true;
}

/**
 * Context item sources that are the turn's own framing (`ContextTaintInput.turnFraming`). A current message that
 * carries attachments is not framing: its attachments are content of the person who attached them.
 */
export const TURN_FRAMING_SOURCE_TYPES: ReadonlySet<string> = new Set([
  "message", "run_request", "room_recipient_instruction", "room_routing_instruction", "run_instruction", "supervisor_retry",
  "run_group_agent_identity", "agent_version", "project_instruction_version", "project_brief_version", "project_work_docs",
  "role_system_skill", "system_data_pack", "skill_package_binding", "work_context_setup", "session", "semantic_checkpoint",
]);

interface RunContextTaintSummary {
  schema_version: 1;
  narrowest_visibility: ContentVisibility;
  input_owner_user_ids: string[];
  non_instructing_owner_user_ids: string[];
  /**
   * The non-instructing owners whose private or selected content reached the Run other than as a recorded
   * plugin read (artifacts, retrieved items, references): a subset of `non_instructing_owner_user_ids` kept
   * apart so a read's own provenance (`plugin_reads`) never stands in for that owner's other private content.
   * A summary written before this field cannot tell the two apart: it is read as all of its non-instructing
   * owners (`parseRunContextTaint`).
   */
  ordinary_owner_user_ids: string[];
  /**
   * Source fact: every owner of ordinary private or selected content that reached the Run (not a recorded plugin
   * read, not the turn's own framing), the instructing person included. Recorded whoever instructs, so a later Run
   * of the conversation weighs it against its own instructing person (`conversationInheritance`). Taken at its word
   * only beside `ordinary_source_owners_version`; absent or unmarked, `sourceOwnersOf` reads it conservatively.
   */
  ordinary_source_owner_user_ids?: string[];
  /** `ORDINARY_SOURCE_OWNERS_VERSION`: the source owners were classified with a message's delivered attachments. */
  ordinary_source_owners_version?: typeof ORDINARY_SOURCE_OWNERS_VERSION;
  personal_memory_grant_ids: string[];
  /** Absence on older summaries means the origin of their input visibility is unknown. */
  room_reply_baseline_only?: boolean;
  /**
   * Recorded only once the Run was given the Project's work documents: whether they and its own Room turn are all it
   * holds. Merge-only like the baseline: any later input makes it false.
   */
  room_turn_project_content_only?: boolean;
  /** Personal/sensitive plugin reads (ADR 0030). Merge-only: no writer removes an entry. */
  plugin_reads?: PluginReadTaint[];
}

export interface PluginReadTaint {
  plugin_id: string;
  data_class: "personal" | "sensitive";
  /**
   * Whose data was read: the data owner of a direct read, or the owner an
   * inherited read carried from its source. Never the person instructing a
   * later Run that merely inherited it. `null` means the owner is unknown and
   * is treated as somebody else's. Absent on entries written before the field
   * existed (`sensitiveConversationReads` resolves those conservatively).
   */
  owner_user_id?: string | null;
  /** Project consent verified at direct Gmail release. Inherited reads do not assert this provenance. */
  gmail_scope?: { project_id: string; grant_id: string };
}

interface Queryable {
  query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<{ rows: Row[] }>;
}

const VISIBILITY_RANK: Record<ContentVisibility, number> = {
  private: 0,
  selected_users: 1,
  space_shared: 2,
};

function narrowestVisibility(
  values: readonly ContentVisibility[],
): ContentVisibility {
  return values.reduce<ContentVisibility>(
    (narrowest, value) => VISIBILITY_RANK[value] < VISIBILITY_RANK[narrowest] ? value : narrowest,
    "space_shared",
  );
}

interface RunContextInputs {
  items: readonly ContextTaintInput[];
  instructingUserId: string | null;
  runVisibility: ContentVisibility;
  personalMemoryGrantIds?: readonly string[];
}

export function buildRunContextTaintSummary(input: RunContextInputs): RunContextTaintSummary {
  const owners = sortedUnique(input.items.flatMap((item) => item.ownerUserId ? [item.ownerUserId] : []));
  const tainting = (items: readonly ContextTaintInput[]) => sortedUnique(items.flatMap((item) =>
    item.visibility !== "space_shared" && item.ownerUserId && item.ownerUserId !== input.instructingUserId ? [item.ownerUserId] : []
  ));
  return {
    schema_version: 1,
    narrowest_visibility: narrowestVisibility([
      input.runVisibility,
      ...input.items.map((item) => item.visibility),
    ]),
    input_owner_user_ids: owners,
    non_instructing_owner_user_ids: tainting(input.items),
    ordinary_owner_user_ids: tainting(input.items.filter((item) => item.pluginReadOwner !== true)),
    ordinary_source_owner_user_ids: sortedUnique(input.items.flatMap((item) =>
      item.visibility !== "space_shared" && item.ownerUserId && item.pluginReadOwner !== true
        && (item.turnFraming !== true || item.ownerUserId !== input.instructingUserId) ? [item.ownerUserId] : [])),
    personal_memory_grant_ids: sortedUnique(input.personalMemoryGrantIds ?? []),
  };
}

/**
 * Marks `ordinary_source_owner_user_ids` classified as dispatch delivers a message: one carrying an input resource,
 * a claimed image or a file snapshot is its sender's content. An unmarked list was written while only input
 * resources counted, so its empty answer cannot prove the instructing person attached nothing.
 */
export const ORDINARY_SOURCE_OWNERS_VERSION = 2;

/**
 * The owners of ordinary private content a Run held (`ordinary_source_owner_user_ids`), instructing person included.
 * Only a marked list (`ORDINARY_SOURCE_OWNERS_VERSION`) is complete as written. Older summaries classified a message
 * that carried images or file snapshots as the turn's framing — the unmarked list and the Room baseline
 * (`room_reply_baseline_only`) alike — so their instructing person counts whenever the trusted history says they
 * attached such content in the Run's conversation (`instructingAttached`: message parts, which only purging the whole
 * conversation removes; `true` when the caller cannot tell). A summary written before the list existed cannot say
 * whether that person's other private content was there either: it counts them whenever they owned any input,
 * unless it proves the Run held only its own Room turn and they attached nothing.
 */
export function sourceOwnersOf(taint: RunContextTaintSummary, instructingUserId: string | null, instructingAttached = true): string[] {
  const attached = instructingUserId && instructingAttached ? [instructingUserId] : [];
  // Every writer records the non-instructing ordinary owners in both fields; a summary whose source owners omit one
  // of them is not taken at its word.
  if (taint.ordinary_source_owner_user_ids) {
    const recorded = [...taint.ordinary_source_owner_user_ids, ...taint.ordinary_owner_user_ids];
    return sortedUnique(taint.ordinary_source_owners_version === ORDINARY_SOURCE_OWNERS_VERSION ? recorded : [...recorded, ...attached]);
  }
  const own = instructingUserId && taint.input_owner_user_ids.includes(instructingUserId)
    && (taint.room_reply_baseline_only !== true || instructingAttached);
  return sortedUnique([...taint.ordinary_owner_user_ids, ...(own ? [instructingUserId] : [])]);
}

/** Whether a Run's summary needs the trusted attachment history to read its source owners (`sourceOwnersOf`). */
function needsAttachmentHistory(taint: RunContextTaintSummary): boolean {
  return taint.ordinary_source_owners_version !== ORDINARY_SOURCE_OWNERS_VERSION;
}

/**
 * The trusted history behind an older summary: whoever sent a message in the conversation that carries an input
 * resource, an image or a file reference (any of them, claimed or not: a superset of what dispatch delivered).
 */
const ATTACHERS_SQL = `SELECT DISTINCT m.user_id FROM message_input_parts p
  JOIN messages m ON m.id=p.message_id AND m.space_id=p.space_id AND m.session_id=p.session_id
 WHERE p.space_id=$1 AND p.session_id=$2 AND p.kind IN ('input_resource','image','file_reference') AND m.user_id IS NOT NULL`;

async function conversationAttachers(db: Queryable, spaceId: string, sessionId: string | null): Promise<Set<string>> {
  if (!sessionId) return new Set();
  return new Set((await db.query<{ user_id: string }>(ATTACHERS_SQL, [spaceId, sessionId])).rows.map((row) => row.user_id));
}

/**
 * Whether the Run's context holds restricted data besides its sensitive reads, weighed against the person it acts for:
 * a personal Memory grant (whoever's), another person's private content, or a non-sensitive plugin read of anybody
 * else's data (an unknown owner is somebody else's). The one predicate every gate protecting another person's content
 * asks; a person's own reads never satisfy it.
 */
export function holdsRestrictedOrdinarySource(taint: RunContextTaintSummary | null, userId: string | null): boolean {
  return !!taint && (taint.personal_memory_grant_ids.length > 0 || taint.non_instructing_owner_user_ids.length > 0
    || !!taint.plugin_reads?.some((read) => read.data_class !== "sensitive" && (!userId || read.owner_user_id !== userId)));
}

export function outputVisibilityForTaint(input: {
  requestedVisibility: ContentVisibility;
  runVisibility: ContentVisibility;
  taint: RunContextTaintSummary | null;
}): ContentVisibility {
  if (input.taint?.non_instructing_owner_user_ids.length) return "selected_users";
  return narrowestVisibility([
    input.requestedVisibility,
    input.runVisibility,
    input.taint?.narrowest_visibility ?? "space_shared",
  ]);
}

/**
 * A stored summary, or `null` when it does not parse — callers that protect read `null` conservatively
 * (`protectiveRunContextTaint`). A base list present but malformed (`REQUIRED_OWNER_LIST_FIELDS`) is `null` too:
 * dropping a bad entry would read another person's content or a grant as absent. Only the two later lists degrade
 * conservatively instead (`ordinaryOwners`; an unusable `ordinary_source_owner_user_ids` is read as unrecorded).
 */
export function parseRunContextTaint(value: unknown): RunContextTaintSummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const visibility = row.narrowest_visibility;
  if (row.schema_version !== 1 || !isVisibility(visibility)) return null;
  if (REQUIRED_OWNER_LIST_FIELDS.some((field) => row[field] !== undefined && !wellFormedOwners(row[field]))) return null;
  const nonInstructing = stringArray(row.non_instructing_owner_user_ids);
  const sourceOwners = wellFormedOwners(row.ordinary_source_owner_user_ids) && wellFormedOwners(row.ordinary_owner_user_ids);
  return {
    schema_version: 1,
    narrowest_visibility: visibility,
    input_owner_user_ids: stringArray(row.input_owner_user_ids),
    non_instructing_owner_user_ids: nonInstructing,
    ordinary_owner_user_ids: ordinaryOwners(row.ordinary_owner_user_ids, nonInstructing),
    // Trusted only beside a well-formed `ordinary_owner_user_ids`, which every writer of it also records.
    ...(sourceOwners ? { ordinary_source_owner_user_ids: sortedUnique(row.ordinary_source_owner_user_ids as string[]) } : {}),
    ...(sourceOwners && row.ordinary_source_owners_version === ORDINARY_SOURCE_OWNERS_VERSION
      ? { ordinary_source_owners_version: ORDINARY_SOURCE_OWNERS_VERSION } : {}),
    personal_memory_grant_ids: stringArray(row.personal_memory_grant_ids),
    ...pluginReadsOf(row.plugin_reads),
    ...(row.room_reply_baseline_only === undefined ? {} : { room_reply_baseline_only: isRoomReplyBaseline(row) }),
    ...(row.room_turn_project_content_only === undefined ? {} : { room_turn_project_content_only: row.room_turn_project_content_only === true && isRoomTurnProjectContent(row) }),
  };
}

/** Requires positive provenance and a complete summary before a Room reply may leave the Space. */
export function isRoomReplyBaseline(value: unknown): boolean {
  return optionalObject(value)?.room_reply_baseline_only === true && unmixedRoomTurn(value);
}

/**
 * Whether all the Run held is already its conversation's: its own Room turn, and at most the Project work documents
 * everyone who reads that conversation reads. It decides who may read what the turn says inside the Project, never
 * whether a reply may leave the Space.
 */
export function isRoomTurnProjectContent(value: unknown): boolean {
  const row = optionalObject(value);
  return (row?.room_reply_baseline_only === true || row?.room_turn_project_content_only === true) && unmixedRoomTurn(value);
}

function unmixedRoomTurn(value: unknown): boolean {
  const row = optionalObject(value);
  return row !== null && row.schema_version === 1 && isVisibility(row.narrowest_visibility)
    && Array.isArray(row.input_owner_user_ids)
    && row.input_owner_user_ids.every((owner) => typeof owner === "string" && owner.length > 0)
    // Every owner list it carries must be well formed: a malformed one makes the summary incomplete (`sensitiveTaintEntries`).
    && OWNER_LIST_FIELDS.every((field) => row[field] === undefined || wellFormedOwners(row[field]))
    && emptyArray(row.non_instructing_owner_user_ids)
    && emptyArray(row.personal_memory_grant_ids)
    && (row.plugin_reads === undefined || emptyArray(row.plugin_reads));
}

/**
 * A summary without a well-formed `ordinary_owner_user_ids` (written before it existed, or malformed) cannot
 * tell a read's owner from that owner's other private content, so every non-instructing owner counts as ordinary.
 */
function ordinaryOwners(value: unknown, nonInstructing: readonly string[]): string[] {
  return wellFormedOwners(value) ? sortedUnique(value) : [...nonInstructing];
}

function wellFormedOwners(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((owner) => typeof owner === "string" && owner.length > 0);
}

function emptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

/**
 * The current Run's taint as its protections read it (Memory, the audience of
 * its outputs, and the merge when taint is persisted). `jsonType` is
 * `jsonb_typeof(context_taint_json)`: only SQL NULL — no row, or a Run whose
 * taint was never written — is the legal untainted state. Any other value
 * that does not parse (JSON null, an array, a string, a wrong schema or
 * visibility) is never read as "no taint": it becomes a Project-bound read of
 * unknown owner at the narrowest visibility, the same answer the conversation
 * aggregate gives it (`sensitiveConversationReads` marks it incomplete).
 */
export function protectiveRunContextTaint(value: unknown, jsonType: string | null | undefined): RunContextTaintSummary | null {
  if (jsonType === null || jsonType === undefined) return null;
  return parseRunContextTaint(value) ?? {
    schema_version: 1,
    narrowest_visibility: "private",
    input_owner_user_ids: [],
    non_instructing_owner_user_ids: [],
    ordinary_owner_user_ids: [],
    ordinary_source_owner_user_ids: [],
    personal_memory_grant_ids: [],
    plugin_reads: [{ plugin_id: UNRESOLVED_SENSITIVE_READ.pluginId, data_class: "sensitive", owner_user_id: null }],
  };
}

/**
 * Reads one Run's taint for its protections (`protectiveRunContextTaint`). `forUpdate` locks the Run row
 * for a taint writer. `forShare` holds it for a check that must stay true until commit: every taint writer
 * (`persistRunContextTaint`) takes the row `FOR UPDATE`, so none can add a read meanwhile. A check inside an
 * operation transaction uses `forShare` — the core's actor pin (`assertCurrentActor`) already holds the Run
 * `FOR SHARE`, and taking it `FOR UPDATE` there would upgrade that lock, which deadlocks against a second
 * call of the same Run or a release gate waiting for the row.
 */
export async function readRunContextTaint(
  db: Queryable, spaceId: string, runId: string, options: { forUpdate?: boolean; forShare?: boolean } = {},
): Promise<RunContextTaintSummary | null> {
  const row = (await db.query<{ taint: unknown; taint_type: string | null }>(
    `SELECT context_taint_json AS taint, jsonb_typeof(context_taint_json) AS taint_type
       FROM runs WHERE id=$1 AND space_id=$2${options.forUpdate ? " FOR UPDATE" : options.forShare ? " FOR SHARE" : ""}`,
    [runId, spaceId],
  )).rows[0];
  return protectiveRunContextTaint(row?.taint, row?.taint_type);
}

/**
 * Malformed read metadata is never read as "no reads": a non-list or an
 * invalid entry counts as a Project-bound read of unknown owner, so
 * Memory stays refused and its history is not published.
 */
function pluginReadsOf(value: unknown): { plugin_reads?: PluginReadTaint[] } {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return {};
  const entries: unknown[] = Array.isArray(value) ? value : [value];
  const reads = entries.map((entry): PluginReadTaint => validPluginReadEntry(entry) ? entry
    : { plugin_id: UNRESOLVED_SENSITIVE_READ.pluginId, data_class: "sensitive", owner_user_id: null });
  return { plugin_reads: mergePluginReads(reads) };
}

/** Sensitive provenance for Memory and output visibility protections. */
export function hasSensitivePluginRead(taint: RunContextTaintSummary | null): boolean {
  return !!taint?.plugin_reads?.some((read) => read.data_class === "sensitive");
}

/**
 * True once the Run read — or inherited from its conversation — a Project-bound core read (ADR 0033 §6,
 * Gmail; ids from `projectBoundConsentIds`): what it writes must not leave that read's Project.
 */
export function hasProjectBoundRead(taint: RunContextTaintSummary | null, projectBoundIds: readonly string[]): boolean {
  return !!taint?.plugin_reads?.some((read) => read.data_class === "sensitive" && projectBoundIds.includes(read.plugin_id));
}

function mergePluginReads(values: readonly PluginReadTaint[]): PluginReadTaint[] {
  const seen = new Map<string, PluginReadTaint>();
  for (const value of values) {
    if (!value || typeof value.plugin_id !== "string" || (value.data_class !== "personal" && value.data_class !== "sensitive")) continue;
    const owner = value.owner_user_id === undefined ? undefined : typeof value.owner_user_id === "string" ? value.owner_user_id : null;
    const scope = value.gmail_scope;
    const key = JSON.stringify([value.plugin_id, value.data_class, owner === undefined, owner,
      scope?.project_id, scope?.grant_id]);
    seen.set(key, {
      plugin_id: value.plugin_id, data_class: value.data_class, ...(owner === undefined ? {} : { owner_user_id: owner }),
      ...(scope ? { gmail_scope: scope } : {}),
    });
  }
  return [...seen.values()].sort((a, b) => a.plugin_id.localeCompare(b.plugin_id) || a.data_class.localeCompare(b.data_class)
    || String(a.owner_user_id ?? "").localeCompare(String(b.owner_user_id ?? "")));
}

interface TaintUpdate extends RunContextInputs {
  pluginReads?: readonly PluginReadTaint[];
}

function mergedRunContextTaint(
  input: TaintUpdate,
  previous: RunContextTaintSummary | null,
  previousAttached: boolean,
): RunContextTaintSummary {
  const current = buildRunContextTaintSummary(input);
  const summary: RunContextTaintSummary = {
    schema_version: 1,
    narrowest_visibility: narrowestVisibility([
      current.narrowest_visibility,
      previous?.narrowest_visibility ?? "space_shared",
    ]),
    input_owner_user_ids: sortedUnique([
      ...(previous?.input_owner_user_ids ?? []),
      ...current.input_owner_user_ids,
    ]),
    non_instructing_owner_user_ids: sortedUnique([
      ...(previous?.non_instructing_owner_user_ids ?? []),
      ...current.non_instructing_owner_user_ids,
    ]),
    ordinary_owner_user_ids: sortedUnique([
      ...(previous?.ordinary_owner_user_ids ?? []),
      ...current.ordinary_owner_user_ids,
    ]),
    ordinary_source_owner_user_ids: sortedUnique([
      ...(previous ? sourceOwnersOf(previous, input.instructingUserId, previousAttached) : []),
      ...current.ordinary_source_owner_user_ids!,
    ]),
    ordinary_source_owners_version: ORDINARY_SOURCE_OWNERS_VERSION,
    room_reply_baseline_only: input.items.length > 0
      && (previous === null || previous.room_reply_baseline_only === true)
      && input.items.every((item) => item.roomTurnBaseline === true)
      && !current.non_instructing_owner_user_ids.length
      && !current.personal_memory_grant_ids.length
      && !input.pluginReads?.length,
    personal_memory_grant_ids: sortedUnique([
      ...(previous?.personal_memory_grant_ids ?? []),
      ...current.personal_memory_grant_ids,
    ]),
  };
  if (previous?.room_turn_project_content_only !== undefined || input.items.some((item) => item.projectDocuments === true)) {
    summary.room_turn_project_content_only = input.items.length > 0
      && (previous === null || previous.room_reply_baseline_only === true || previous.room_turn_project_content_only === true)
      && input.items.every((item) => item.roomTurnBaseline === true || item.projectDocuments === true)
      && !current.non_instructing_owner_user_ids.length
      && !current.personal_memory_grant_ids.length
      && !input.pluginReads?.length;
  }
  const pluginReads = mergePluginReads([...(previous?.plugin_reads ?? []), ...(input.pluginReads ?? [])]);
  if (pluginReads.length) summary.plugin_reads = pluginReads;
  return summary;
}

/** A restricted Room child whose only input is its own instruction.
 * Generate the exact stored shape through the same merge as a delivery.
 * Compare the raw JSON in SQL so malformed or extra fields fail closed. */
export function delegatedFramingSummary(userId: string): RunContextTaintSummary {
  return mergedRunContextTaint({
    instructingUserId: userId, runVisibility: "selected_users",
    items: [{ ownerUserId: userId, visibility: "private", turnFraming: true }],
  }, null, false);
}

export async function persistRunContextTaint(
  db: Queryable,
  input: TaintUpdate & { runId: string; spaceId: string },
): Promise<RunContextTaintSummary> {
  // A malformed stored summary merges as its conservative reading, so rewriting it never drops protection.
  const previous = await readRunContextTaint(db, input.spaceId, input.runId, { forUpdate: true });
  // An older summary's source owners are read against the trusted attachment history, then recorded as current.
  const previousAttached = !!previous && needsAttachmentHistory(previous) && !!input.instructingUserId
    && (await conversationAttachers(db, input.spaceId, (await db.query<{ session_id: string | null }>(
      "SELECT session_id FROM runs WHERE id=$1 AND space_id=$2", [input.runId, input.spaceId])).rows[0]?.session_id ?? null))
      .has(input.instructingUserId);
  const summary = mergedRunContextTaint(input, previous, previousAttached);
  const hasTaint = summary.narrowest_visibility !== "space_shared"
    || summary.non_instructing_owner_user_ids.length > 0
    || summary.personal_memory_grant_ids.length > 0
    || Boolean(summary.plugin_reads?.length);
  await db.query(
    `UPDATE runs
        SET has_context_taint = $1,
            context_taint_json = $2::jsonb,
            updated_at = $3
      WHERE id = $4 AND space_id = $5`,
    [hasTaint, JSON.stringify(summary), new Date().toISOString(), input.runId, input.spaceId],
  );
  return summary;
}

function isVisibility(value: unknown): value is ContentVisibility {
  return value === "private" || value === "selected_users" || value === "space_shared";
}

function stringArray(value: unknown): string[] {
  return sortedUnique(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : []);
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

/** One sensitive read a conversation holds: which source and whose data (`null`: unknown, so somebody else's). */
export interface SensitiveConversationRead {
  pluginId: string;
  ownerUserId: string | null;
  /** Verified by the original Gmail release. Only carried within its conversation. */
  gmailScope?: PluginReadTaint["gmail_scope"];
}

/**
 * What a conversation holds, and whether that answer is complete. `complete`
 * is false when the reads could not all be determined — more distinct reads
 * than a reference can carry, malformed read metadata, a reference chain
 * longer than the bound, or an old record that cannot be verified. Callers
 * then refuse what they would only allow on a complete answer (copying it on,
 * Memory, sharing), and a new Run inherits an unknown-owner Gmail read. It
 * never refuses the person's other work.
 */
export interface SensitiveConversationReads { reads: SensitiveConversationRead[]; complete: boolean }

/** At most this many distinct reads are carried (the provenance bound); one more makes the answer incomplete. */
export const SENSITIVE_READS_LIMIT = 100;
/**
 * Marks a recorded `sensitive_reads` list (a reference's provenance, shared
 * Gmail text) written with every read and its real owner. A list without it
 * predates that and is not taken at its word: a conversation reference is
 * checked against its source, anything else cannot be verified.
 */
export const SENSITIVE_READS_VERSION = 2;
/** Conversations followed through old references before the answer is incomplete. */
const LEGACY_REFERENCE_HOPS_LIMIT = 50;
/** What an incomplete answer is inherited as: a Project-bound read of unknown owner. */
export const UNRESOLVED_SENSITIVE_READ: SensitiveConversationRead = Object.freeze({ pluginId: "core:gmail", ownerUserId: null });

const readOwnerKey = (read: SensitiveConversationRead) => `${read.pluginId}\u0000${read.ownerUserId ?? "\u0001"}`;
const readKey = (read: SensitiveConversationRead) =>
  `${readOwnerKey(read)}\u0000${read.gmailScope?.project_id ?? ""}\u0000${read.gmailScope?.grant_id ?? ""}`;

/**
 * Sensitive reads earlier Runs of this conversation made (merge-only Run taint,
 * ADR 0030). Their results and the replies built on them are in the
 * conversation's history and the CLI's resumed session, so a later Run of the
 * same conversation is treated as having read them too. Whether a read also
 * requires an isolated launch is the caller's separate decision: a
 * Project-bound core read (ADR 0033 §6, Gmail) is inherited as taint but keeps
 * the conversation's own runtime.
 *
 * A Room reference copied out of such a conversation carries its reads in its
 * provenance (`metadata_json.reference.sensitive_reads`, written by
 * `rooms/threadReferences.ts`), and so does the owner's shared Gmail text
 * (`metadata_json.sensitive_reads`, `gmailSummaryShare.ts`), so the
 * conversation it lands in holds that data too and is answered the same way:
 * its later Runs inherit the reads and reflection makes no Memory of it.
 *
 * Owners are kept, never reassigned: a read names whose data it is, and a Run
 * that inherited it records that same owner (`owner_user_id`), not the person
 * instructing it (`runSensitiveReads` for entries written before that field).
 * Every Run and message of the conversation is aggregated, however long it
 * is. Only a recorded list marked `sensitive_reads_version: 2` is taken as
 * written. An older conversation reference (no list, or a list without the
 * mark) is checked against its source conversation, transitively, and every
 * entry its old list names must be found there with the same owner; older
 * shared text cannot be checked, and malformed metadata of any kind is never
 * read as "no reads": each makes the answer incomplete.
 *
 * `until`: only what the conversation held by then — its Runs started and messages written no later. What a copied
 * reference carries is always answered whole.
 */
export async function sensitiveConversationReads(db: Queryable, spaceId: string, sessionId: string, options: { until?: string | null } = {}): Promise<SensitiveConversationReads> {
  const state = { root: sessionId, until: options.until ?? null, complete: true, held: new Map<string, Map<string, SensitiveConversationRead>>(), answeredBy: new Set<string>() };
  const reads = await collectConversationReads(db, spaceId, sessionId, state);
  if (reads.size > SENSITIVE_READS_LIMIT || !await stillAnswerable(db, spaceId, state.answeredBy)) state.complete = false;
  return { reads: [...reads.values()].slice(0, SENSITIVE_READS_LIMIT), complete: state.complete };
}

/** One conversation's reads with those of the sources its old references are checked against (memoized; a cycle sees what is collected so far). */
async function collectConversationReads(
  db: Queryable, spaceId: string, sessionId: string,
  state: { root: string; until: string | null; complete: boolean; held: Map<string, Map<string, SensitiveConversationRead>>; answeredBy: Set<string> },
): Promise<Map<string, SensitiveConversationRead>> {
  const known = state.held.get(sessionId);
  if (known) return known;
  if (state.held.size >= LEGACY_REFERENCE_HOPS_LIMIT) { state.complete = false; return new Map(); }
  const held = new Map<string, SensitiveConversationRead>();
  state.held.set(sessionId, held);
  const own = await conversationOwnReads(db, spaceId, sessionId, state.answeredBy, sessionId === state.root ? state.until : null);
  if (!own.complete) state.complete = false;
  for (const read of own.reads) held.set(readKey(read), read);
  for (const legacy of own.legacyReferences) {
    const source = legacy.sourceExists ? await collectConversationReads(db, spaceId, legacy.sourceId, state) : null;
    if (!source) state.complete = false;
    const sourceOwners = new Set<string>();
    for (const { pluginId, ownerUserId } of source?.values() ?? []) {
      const read = { pluginId, ownerUserId };
      sourceOwners.add(readOwnerKey(read));
      held.set(readKey(read), read);
    }
    // What an old copy says it carried must still be found at its source with the same owner.
    for (const read of legacy.recorded) {
      if (sourceOwners.has(readOwnerKey(read))) continue;
      state.complete = false;
      const unknown = { pluginId: read.pluginId, ownerUserId: null };
      held.set(readKey(unknown), unknown);
    }
  }
  return held;
}

/**
 * The sources an old reference can still be answered by: conversations that exist and were not purged. A purge keeps
 * a tombstone when Runs still reference it (`rooms/conversationTrash.ts`) but deletes its message parts and clears
 * its messages' metadata, so its attachment history and the copies it held are gone: it answers like a gone source.
 * Each source found answerable is added to `answeredBy`, which the aggregate checks again once it has read them all
 * (`stillAnswerable`).
 */
async function answerableSources(db: Queryable, spaceId: string, sourceIds: readonly string[], answeredBy: Set<string>): Promise<Set<string>> {
  const found = new Set((await db.query<{ id: string }>(
    `SELECT id FROM sessions WHERE space_id=$1 AND id = ANY($2::varchar[]) AND purged_at IS NULL`, [spaceId, [...new Set(sourceIds)]],
  )).rows.map((row) => row.id));
  for (const id of found) answeredBy.add(id);
  return found;
}

/**
 * Whether every source an aggregate answered with is still unpurged once all the evidence read from it is in — a
 * check after the reads, never a lock. A purge is one transaction that stamps `purged_at` before it removes anything
 * (`rooms/conversationTrash.ts`), and every statement here starts after the last one ended. A purge committed before
 * this check is seen here, wherever between the source's state and its evidence it landed, and the answer is
 * incomplete; one committed after it committed after every read too, so all of them saw the whole history. A source
 * is never locked, so its own turns, restore, deletion and purge never wait on a reader, whichever transaction (the
 * caller's or none) the reads run in.
 */
async function stillAnswerable(db: Queryable, spaceId: string, sourceIds: ReadonlySet<string>): Promise<boolean> {
  if (!sourceIds.size) return true;
  const ids = [...sourceIds];
  return (await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM sessions WHERE space_id=$1 AND id = ANY($2::varchar[]) AND purged_at IS NULL`, [spaceId, ids],
  )).rows[0]?.n === ids.length;
}

interface LegacyReference { sourceId: string; sourceExists: boolean; recorded: SensitiveConversationRead[] }

/** One conversation's reads (Runs, shared text, references) and its old references to check against their source. */
async function conversationOwnReads(db: Queryable, spaceId: string, sessionId: string, answeredBy: Set<string>, until: string | null): Promise<{ reads: SensitiveConversationRead[]; complete: boolean; legacyReferences: LegacyReference[] }> {
  const fromRuns = runReadsFromRows((await db.query<RunReadsRow>(
    `${RUN_READS_SELECT} WHERE r.space_id=$1 AND r.session_id=$2 AND r.context_taint_json IS NOT NULL AND ($3::timestamptz IS NULL OR r.created_at<=$3)`, [spaceId, sessionId, until],
  )).rows);
  let complete = fromRuns.complete;
  const reads = [...fromRuns.reads];
  // `has_*` keep a field's presence: an explicit JSON null arrives as null too, and is malformed, not absent.
  const records = (await db.query<{ is_reference: boolean; record_type: string | null; kind: unknown; source_id: unknown; has_version: boolean | null; version: unknown; has_reads: boolean | null; reads: unknown }>(
    `SELECT x.is_reference, jsonb_typeof(x.record) AS record_type, x.record->'kind' AS kind, x.record->'source_id' AS source_id,
            CASE WHEN jsonb_typeof(x.record)='object' THEN x.record ? 'sensitive_reads_version' END AS has_version,
            x.record->'sensitive_reads_version' AS version,
            CASE WHEN jsonb_typeof(x.record)='object' THEN x.record ? 'sensitive_reads' END AS has_reads,
            x.record->'sensitive_reads' AS reads
       FROM (SELECT m.role='system' AND m.metadata_json->>'room_display'='reference' AS is_reference,
                    CASE WHEN m.role='system' AND m.metadata_json->>'room_display'='reference' THEN m.metadata_json->'reference' ELSE m.metadata_json END AS record
               FROM messages m
              WHERE m.space_id=$1 AND m.session_id=$2
                AND ($3::timestamptz IS NULL OR m.created_at<=$3)
                AND ((m.role='system' AND m.metadata_json->>'room_display'='reference') OR m.metadata_json->>'shared_from'='private_gmail_summary')) x`,
    [spaceId, sessionId, until],
  )).rows;
  const legacy: { sourceId: string; recorded: SensitiveConversationRead[] }[] = [];
  for (const row of records) {
    if (row.record_type !== "object") { complete = false; continue; }
    if (row.has_version) {
      const recorded = row.version === SENSITIVE_READS_VERSION ? parseRecordedSensitiveReads(row.reads) : null;
      if (!recorded) complete = false;
      reads.push(...recorded ?? []);
      continue;
    }
    const recorded = row.has_reads ? parseRecordedSensitiveReads(row.reads) : [];
    if (!recorded) complete = false;
    if (row.is_reference && (row.kind === "thread" || row.kind === "messages") && typeof row.source_id === "string" && row.source_id) {
      legacy.push({ sourceId: row.source_id, recorded: recorded ?? [] });
      continue;
    }
    // Nothing to check it against: an old shared excerpt (whose source Run may have held others' reads),
    // or an old non-conversation copy claiming reads. Its reads, if any, are kept with an unknown owner.
    if (row.is_reference && !row.has_reads && (row.kind !== "thread" && row.kind !== "messages")) continue;
    complete = false;
    const named = recorded?.length ? recorded : [UNRESOLVED_SENSITIVE_READ];
    reads.push(...named.map((read) => ({ pluginId: read.pluginId, ownerUserId: null })));
  }
  const existing = legacy.length ? await answerableSources(db, spaceId, legacy.map((item) => item.sourceId), answeredBy) : new Set<string>();
  return { reads, complete, legacyReferences: legacy.map((item) => ({ ...item, sourceExists: existing.has(item.sourceId) })) };
}

/** A recorded `sensitive_reads` list as reads, or `null` when any part of it is malformed (never read as empty). */
export function parseRecordedSensitiveReads(value: unknown): SensitiveConversationRead[] | null {
  if (!Array.isArray(value) || value.length > SENSITIVE_READS_LIMIT) return null;
  const reads: SensitiveConversationRead[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const { plugin_id: pluginId, owner_user_id: owner } = entry as Record<string, unknown>;
    if (typeof pluginId !== "string" || !pluginId) return null;
    if (owner !== null && (typeof owner !== "string" || !owner)) return null;
    reads.push({ pluginId, ownerUserId: owner });
  }
  return reads;
}

interface RunReadsRow { taint: unknown; taint_type: string | null; proven_owner: string | null }

/**
 * A Run's taint plus who, if anyone, provably owns an entry written before
 * entries recorded owners: the Run's instructing person, only when every
 * sensitive read the Run itself logged was of their data and nothing in its
 * conversation (an earlier Run's reads or malformed taint, a reference, shared
 * text) existed for it to inherit when it was created. Otherwise such an entry stays unknown.
 * An earlier Run is set aside only when its taint is provably a valid record of no reads; a missing
 * or JSON-null field makes that test SQL NULL, never true (`IS NOT TRUE`), so the earlier Run counts.
 */
const RUN_READS_SELECT = `SELECT r.context_taint_json AS taint, jsonb_typeof(r.context_taint_json) AS taint_type,
  CASE WHEN EXISTS (SELECT 1 FROM agent_data_read_logs l WHERE l.space_id=r.space_id AND l.run_id=r.id AND l.data_class='sensitive'
                      AND l.owner_user_id=COALESCE(r.instructed_by_user_id, r.owner_user_id))
        AND NOT EXISTS (SELECT 1 FROM agent_data_read_logs l WHERE l.space_id=r.space_id AND l.run_id=r.id AND l.data_class='sensitive'
                      AND l.owner_user_id<>COALESCE(r.instructed_by_user_id, r.owner_user_id))
        AND NOT EXISTS (SELECT 1 FROM runs p WHERE p.space_id=r.space_id AND p.session_id=r.session_id AND p.id<>r.id
                      AND p.created_at<=r.created_at AND p.context_taint_json IS NOT NULL
                      AND (jsonb_typeof(p.context_taint_json)='object' AND p.context_taint_json->'schema_version'='1'::jsonb
                           AND p.context_taint_json->>'narrowest_visibility' IN ('private','selected_users','space_shared')
                           AND NOT p.context_taint_json ? 'plugin_reads') IS NOT TRUE)
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.space_id=r.space_id AND m.session_id=r.session_id AND m.created_at<=r.created_at
                      AND ((m.role='system' AND m.metadata_json->>'room_display'='reference') OR m.metadata_json->>'shared_from'='private_gmail_summary'))
       THEN COALESCE(r.instructed_by_user_id, r.owner_user_id) END AS proven_owner
  FROM runs r`;

function runReadsFromRows(rows: readonly RunReadsRow[]): SensitiveConversationReads {
  let complete = true;
  const reads: SensitiveConversationRead[] = [];
  for (const row of rows) {
    const entries = sensitiveTaintEntries(row.taint, row.taint_type);
    if (!entries) { complete = false; continue; }
    for (const entry of entries) reads.push({
      pluginId: entry.plugin_id,
      ownerUserId: entry.owner_user_id === undefined ? row.proven_owner : entry.owner_user_id,
      ...(entry.gmail_scope ? { gmailScope: entry.gmail_scope } : {}),
    });
  }
  return { reads, complete };
}

/**
 * The sensitive reads one Run holds, with their owners, by the same rule as a
 * conversation's Runs: what a reply of that Run may carry. Incomplete when its
 * taint is malformed. Used where one Run's output is passed on (shared Gmail text).
 */
export async function runSensitiveReads(db: Queryable, spaceId: string, runId: string): Promise<SensitiveConversationReads> {
  return runReadsFromRows((await db.query<RunReadsRow>(`${RUN_READS_SELECT} WHERE r.space_id=$1 AND r.id=$2`, [spaceId, runId])).rows);
}

/**
 * A Run taint's sensitive entries (owner `undefined`: written before owners were recorded), or `null` when
 * malformed. Only SQL NULL (`jsonType` null) is no taint, as in `protectiveRunContextTaint`; JSON null is malformed.
 */
function sensitiveTaintEntries(value: unknown, jsonType: string | null): PluginReadTaint[] | null {
  if (jsonType === null) return [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.schema_version !== 1 || !isVisibility(row.narrowest_visibility)) return null;
  // An owner list present but malformed cannot be read as "nobody": the conversation's answer is then incomplete.
  if (OWNER_LIST_FIELDS.some((field) => row[field] !== undefined && !wellFormedOwners(row[field]))) return null;
  if (row.plugin_reads === undefined) return [];
  if (!Array.isArray(row.plugin_reads)) return null;
  const out: PluginReadTaint[] = [];
  for (const entry of row.plugin_reads) {
    if (!validPluginReadEntry(entry)) return null;
    if (entry.data_class === "sensitive") out.push(entry);
  }
  return out;
}

/** The lists every summary has carried since its first schema: malformed, the summary does not parse. */
const REQUIRED_OWNER_LIST_FIELDS = ["input_owner_user_ids", "non_instructing_owner_user_ids", "personal_memory_grant_ids"] as const;
const OWNER_LIST_FIELDS = [...REQUIRED_OWNER_LIST_FIELDS, "ordinary_owner_user_ids", "ordinary_source_owner_user_ids"] as const;

function validPluginReadEntry(value: unknown): value is PluginReadTaint {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  const scope = entry.gmail_scope as Partial<PluginReadTaint["gmail_scope"] & object> | undefined;
  if (scope !== undefined && (!scope || typeof scope.project_id !== "string" || !scope.project_id ||
    typeof scope.grant_id !== "string" || !scope.grant_id)) return false;
  return typeof entry.plugin_id === "string" && entry.plugin_id.length > 0
    && (entry.data_class === "personal" || entry.data_class === "sensitive")
    && (entry.owner_user_id === undefined || entry.owner_user_id === null || (typeof entry.owner_user_id === "string" && entry.owner_user_id.length > 0));
}

/**
 * The source facts a conversation holds besides its sensitive reads, whoever brought them in: the owners of ordinary
 * private or selected content (`sourceOwnersOf`, so the instructing person's own content counts and a summary written
 * before that field is read conservatively), the personal Memory grants delivered, and the non-sensitive plugin reads
 * (`data_class: "personal"`, any plugin) with their owners (`null`: unknown, so somebody else's).
 */
export interface ConversationSourceFacts {
  ordinaryOwnerUserIds: string[];
  personalMemoryGrantIds: string[];
  personalReads: PluginReadTaint[];
}

/**
 * Marks the `source_facts` a copy records (a Room reference's provenance, shared Gmail text's metadata): the source
 * conversation's facts when it was copied, complete. A copy without it predates that: an old conversation reference
 * is checked against its source, as its reads are, and old shared text counts its sender. A copy marked `1` was
 * recorded from unmarked Run summaries taken at their word (`ORDINARY_SOURCE_OWNERS_VERSION`): its record still
 * counts, and it is answered as an unmarked copy besides.
 */
export const SOURCE_FACTS_VERSION = 2;
const SOURCE_FACTS_VERSION_UNMARKED_OWNERS = 1;

/** The `source_facts` record a copy carries: what the conversation it lands in then holds (`conversationSourceFacts`). */
export interface RecordedSourceFacts {
  ordinary_source_owner_user_ids: string[];
  personal_memory_grant_ids: string[];
  personal_reads: { plugin_id: string; owner_user_id: string | null }[];
}

export function recordedSourceFacts(facts: ConversationSourceFacts): RecordedSourceFacts {
  return {
    ordinary_source_owner_user_ids: [...facts.ordinaryOwnerUserIds],
    personal_memory_grant_ids: [...facts.personalMemoryGrantIds],
    personal_reads: facts.personalReads.map((read) => ({ plugin_id: read.plugin_id, owner_user_id: read.owner_user_id ?? null })),
  };
}

/** A recorded `source_facts` record, or `null` when any part of it is malformed or beyond the bound (never read as none). */
export function parseRecordedSourceFacts(value: unknown): ConversationSourceFacts | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const owners = row.ordinary_source_owner_user_ids, grants = row.personal_memory_grant_ids, reads = row.personal_reads;
  if (!wellFormedOwners(owners) || !wellFormedOwners(grants) || !Array.isArray(reads)) return null;
  if (owners.length > SENSITIVE_READS_LIMIT || grants.length > SENSITIVE_READS_LIMIT || reads.length > SENSITIVE_READS_LIMIT) return null;
  const personal: PluginReadTaint[] = [];
  for (const entry of reads) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const { plugin_id: pluginId, owner_user_id: owner } = entry as Record<string, unknown>;
    if (typeof pluginId !== "string" || !pluginId) return null;
    if (owner !== null && (typeof owner !== "string" || !owner)) return null;
    personal.push({ plugin_id: pluginId, data_class: "personal", owner_user_id: owner });
  }
  return { ordinaryOwnerUserIds: sortedUnique(owners), personalMemoryGrantIds: sortedUnique(grants), personalReads: mergePluginReads(personal) };
}

/** One Run's source facts as its later Runs inherit them. */
function runSourceFacts(taint: RunContextTaintSummary, instructingUserId: string | null, instructingAttached: boolean): ConversationSourceFacts {
  return {
    ordinaryOwnerUserIds: sourceOwnersOf(taint, instructingUserId, instructingAttached),
    personalMemoryGrantIds: taint.personal_memory_grant_ids,
    // Entries written before owners were recorded are inherited with an unknown owner: somebody else's.
    personalReads: (taint.plugin_reads ?? []).filter((read) => read.data_class !== "sensitive")
      .map((read) => ({ plugin_id: read.plugin_id, data_class: read.data_class, owner_user_id: read.owner_user_id ?? null })),
  };
}

/**
 * What a conversation holds besides its sensitive reads, and whether that answer is complete: every Run's facts, and
 * those every copy that landed in it recorded — a Room reference out of another conversation and shared Gmail text
 * (`source_facts`, `SOURCE_FACTS_VERSION`), so the history keeps its source's facts across conversations as within
 * one. An old conversation reference without them is answered by its source conversation, transitively; shared text
 * from before them counts its sender's private content. Incomplete when a Run summary or a recorded record is
 * malformed, a source is gone or the chain too long, or a list is beyond the bound: a copy is then refused
 * (`rooms/threadReferences.ts`, `gmailSummaryShare.ts`) and a joining Run inherits an unknown-owner read
 * (`conversationInheritance`). This holds on its own, also where the reads aggregate stops at a recorded copy and
 * never visits the conversation this one follows.
 */
export async function conversationSourceFacts(db: Queryable, spaceId: string, sessionId: string, options: { until?: string | null } = {}): Promise<ConversationSourceFacts & { complete: boolean }> {
  const state = { root: sessionId, until: options.until ?? null, complete: true, held: new Map<string, FactsAccumulator>(), answeredBy: new Set<string>() };
  const held = await collectConversationFacts(db, spaceId, sessionId, state);
  const facts: ConversationSourceFacts = {
    ordinaryOwnerUserIds: sortedUnique(held.owners), personalMemoryGrantIds: sortedUnique(held.grants), personalReads: mergePluginReads(held.personal),
  };
  const bounded = facts.ordinaryOwnerUserIds.length <= SENSITIVE_READS_LIMIT && facts.personalMemoryGrantIds.length <= SENSITIVE_READS_LIMIT
    && facts.personalReads.length <= SENSITIVE_READS_LIMIT;
  return { ...facts, complete: state.complete && bounded && await stillAnswerable(db, spaceId, state.answeredBy) };
}

interface FactsAccumulator { owners: string[]; grants: string[]; personal: PluginReadTaint[] }

function addFacts(into: FactsAccumulator, facts: ConversationSourceFacts | FactsAccumulator): void {
  const from = "owners" in facts ? facts : { owners: facts.ordinaryOwnerUserIds, grants: facts.personalMemoryGrantIds, personal: facts.personalReads };
  into.owners.push(...from.owners);
  into.grants.push(...from.grants);
  into.personal.push(...from.personal);
}

/** One conversation's facts with those of the sources its old references are answered by (memoized; a cycle sees what is collected so far). */
async function collectConversationFacts(
  db: Queryable, spaceId: string, sessionId: string, state: { root: string; until: string | null; complete: boolean; held: Map<string, FactsAccumulator>; answeredBy: Set<string> },
): Promise<FactsAccumulator> {
  const known = state.held.get(sessionId);
  if (known) return known;
  if (state.held.size >= LEGACY_REFERENCE_HOPS_LIMIT) { state.complete = false; return { owners: [], grants: [], personal: [] }; }
  const held: FactsAccumulator = { owners: [], grants: [], personal: [] };
  state.held.set(sessionId, held);
  const until = sessionId === state.root ? state.until : null;
  const runs = (await db.query<{ taint: unknown; taint_type: string | null; instructing_user_id: string | null }>(
    `SELECT context_taint_json AS taint, jsonb_typeof(context_taint_json) AS taint_type,
            COALESCE(instructed_by_user_id, owner_user_id) AS instructing_user_id
       FROM runs WHERE space_id=$1 AND session_id=$2 AND context_taint_json IS NOT NULL AND ($3::timestamptz IS NULL OR created_at<=$3)`, [spaceId, sessionId, until],
  )).rows;
  const parsed = runs.map((row) => ({ row, taint: parseRunContextTaint(row.taint) }));
  const attachers = parsed.some(({ taint }) => taint && needsAttachmentHistory(taint))
    ? await conversationAttachers(db, spaceId, sessionId) : new Set<string>();
  for (const { row, taint } of parsed) {
    // A summary that is malformed anywhere (its reads, an owner list, the whole value) is never read as "nothing":
    // the answer is incomplete, by the same test the reads aggregate applies (`sensitiveTaintEntries`).
    if (!taint || !sensitiveTaintEntries(row.taint, row.taint_type)) { state.complete = false; continue; }
    addFacts(held, runSourceFacts(taint, row.instructing_user_id, !!row.instructing_user_id && attachers.has(row.instructing_user_id)));
  }
  // `has_*` keep a field's presence: an explicit JSON null arrives as null too, and is malformed, not absent.
  const copies = (await db.query<{ is_reference: boolean; sender: string | null; record_type: string | null; kind: unknown; source_id: unknown; has_version: boolean | null; version: unknown; facts: unknown }>(
    `SELECT x.is_reference, x.sender, jsonb_typeof(x.record) AS record_type, x.record->'kind' AS kind, x.record->'source_id' AS source_id,
            CASE WHEN jsonb_typeof(x.record)='object' THEN x.record ? 'source_facts_version' END AS has_version,
            x.record->'source_facts_version' AS version, x.record->'source_facts' AS facts
       FROM (SELECT m.role='system' AND m.metadata_json->>'room_display'='reference' AS is_reference, m.user_id AS sender,
                    CASE WHEN m.role='system' AND m.metadata_json->>'room_display'='reference' THEN m.metadata_json->'reference' ELSE m.metadata_json END AS record
               FROM messages m
              WHERE m.space_id=$1 AND m.session_id=$2
                AND ($3::timestamptz IS NULL OR m.created_at<=$3)
                AND ((m.role='system' AND m.metadata_json->>'room_display'='reference') OR m.metadata_json->>'shared_from'='private_gmail_summary')) x`,
    [spaceId, sessionId, until],
  )).rows;
  const legacy: string[] = [];
  for (const row of copies) {
    if (row.record_type !== "object") { state.complete = false; continue; }
    if (row.has_version) {
      const known = row.version === SOURCE_FACTS_VERSION || row.version === SOURCE_FACTS_VERSION_UNMARKED_OWNERS;
      const recorded = known ? parseRecordedSourceFacts(row.facts) : null;
      if (recorded) addFacts(held, recorded); else state.complete = false;
      // A current record is complete; one recorded from unmarked summaries is also answered as an unmarked copy below.
      if (!recorded || row.version === SOURCE_FACTS_VERSION) continue;
    }
    if (row.is_reference && (row.kind === "thread" || row.kind === "messages")) {
      if (typeof row.source_id === "string" && row.source_id) legacy.push(row.source_id); else state.complete = false;
      continue;
    }
    // Shared Gmail text from before its facts were recorded: the sender's private conversation is its source.
    if (!row.is_reference) {
      if (row.sender) held.owners.push(row.sender); else state.complete = false;
    }
    // Any other reference (an imported session, a briefing highlight) copies no Run's history: its own rules govern it.
  }
  if (legacy.length) {
    const existing = await answerableSources(db, spaceId, legacy, state.answeredBy);
    for (const sourceId of new Set(legacy)) {
      if (!existing.has(sourceId)) { state.complete = false; continue; }
      addFacts(held, await collectConversationFacts(db, spaceId, sourceId, state));
    }
  }
  return held;
}

/**
 * What a Run that joins a conversation inherits from it: the conversation's history and the CLI's resumed session
 * still hold what its earlier Runs held and what copies brought into it, so the Run starts with the same source
 * facts, recorded whoever instructed the turn that brought them in. `reads` are the sensitive reads with their
 * provenance (`inheritedReads`), with an unknown-owner read when either answer is incomplete; the rest come from
 * `conversationSourceFacts` and are kept apart from the reads, so a read's coverage never stands in for them. Whether
 * a fact restricts the joining Run is decided against that Run's own instructing person, when it is recorded
 * (`persistConversationInheritance`) and wherever its taint is checked.
 */
export interface ConversationInheritance extends ConversationSourceFacts {
  reads: SensitiveConversationRead[];
}

export const NO_CONVERSATION_INHERITANCE: ConversationInheritance = Object.freeze({
  reads: [], ordinaryOwnerUserIds: [], personalMemoryGrantIds: [], personalReads: [],
}) as ConversationInheritance;

/**
 * The one read of what a Run joining this conversation inherits; every entry that places a Run in a conversation uses
 * it. Each aggregate checks its own sources after its reads (`stillAnswerable`), so a purge between them leaves the
 * one that saw it incomplete, and the joining Run inherits an unknown-owner read.
 */
export async function conversationInheritance(db: Queryable, spaceId: string, sessionId: string): Promise<ConversationInheritance> {
  const found = await sensitiveConversationReads(db, spaceId, sessionId);
  const { complete, ...facts } = await conversationSourceFacts(db, spaceId, sessionId);
  return { reads: inheritedReads({ reads: found.reads, complete: found.complete && complete }), ...facts };
}

/**
 * Records a conversation's inheritance on a Run that joined it (merge-only): each read with its real owner and
 * verified Gmail scope, each personal plugin read and personal Memory grant as it was recorded, and each ordinary
 * owner as ordinary private content. Every fact is kept as the source recorded it; the joining Run's instructing
 * person is weighed only here: their own ordinary content is no restriction on their own Run, so it is not recorded
 * (a Room turn of theirs keeps its reply baseline), while a grant or a read keeps its own provenance whoever
 * instructs. A read names its owner (`pluginReadOwner`, so another person's counts as non-instructing wherever
 * that is checked, never as their ordinary content), and a read or grant narrows the Run's visibility to private,
 * as the delivery that brought it in did.
 */
export async function persistConversationInheritance(db: Queryable, input: {
  runId: string; spaceId: string; instructingUserId: string | null; runVisibility: ContentVisibility; inherited: ConversationInheritance;
}): Promise<void> {
  const { reads, personalReads, personalMemoryGrantIds } = input.inherited;
  const ordinary = input.inherited.ordinaryOwnerUserIds.filter((owner) => owner !== input.instructingUserId);
  if (!reads.length && !ordinary.length && !personalReads.length && !personalMemoryGrantIds.length) return;
  const readOwners = [...new Set([...reads.map((read) => read.ownerUserId), ...personalReads.map((read) => read.owner_user_id ?? null)])];
  await persistRunContextTaint(db, {
    runId: input.runId, spaceId: input.spaceId, instructingUserId: input.instructingUserId, runVisibility: input.runVisibility,
    items: [
      ...readOwners.map((ownerUserId) => ({ ownerUserId, visibility: "private" as const, pluginReadOwner: true as const })),
      ...(personalMemoryGrantIds.length ? [{ ownerUserId: null, visibility: "private" as const, pluginReadOwner: true as const }] : []),
      ...ordinary.map((ownerUserId) => ({ ownerUserId, visibility: "private" as const })),
    ],
    personalMemoryGrantIds,
    pluginReads: [
      ...reads.map((read) => ({
        plugin_id: read.pluginId, data_class: "sensitive" as const, owner_user_id: read.ownerUserId,
        ...(read.gmailScope ? { gmail_scope: read.gmailScope } : {}),
      })),
      ...personalReads,
    ],
  });
}

/** The reads a new Run of a conversation inherits: what it holds, plus an unknown-owner read when that is incomplete. */
export function inheritedReads(found: SensitiveConversationReads): SensitiveConversationRead[] {
  return found.complete ? found.reads : [...found.reads, UNRESOLVED_SENSITIVE_READ];
}
