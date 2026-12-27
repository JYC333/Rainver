import {
  BY_RUN, LEGACY, RECEIVED, RUN_SOURCES, UNATTRIBUTED, byRun, legacyUnattributedUnmarked, personalReply, runSources, sessionRuns,
} from "./modelOutputRelease.js";
import {
  AUTHORITY, CURRENT_VERSION, RETAINED_HEAD, RETAINED_RUNS, SOURCES, UNVERIFIABLE_AUTHORITY, VERIFIED, VERSION,
  changeContext, clearRetainedContext, cleared, idList, legacyAttribution, malformedByRun, malformedReceived, markCurrent, type Meta,
} from "./retainedModelContext.js";
export { clearRetainedContext } from "./retainedModelContext.js";
export {
  ACCOUNT_SCAN_PROJECTION, ACCOUNT_SCAN_PROJECTION_KEY, ACCOUNT_SCAN_READS, NOTES_SEARCH_PROJECTION, NOTES_SEARCH_PROJECTION_KEY,
  NOTES_SEARCH_WITHHOLDING, NOTES_SEARCH_WITHHOLDING_KEY, PERSONAL_CONTEXT_MARKED_SQL, ROW_HINT_PROJECTION,
  ROW_HINT_PROJECTION_KEY, ROW_PASSAGE_READS,
} from "./modelOutputRelease.js";
import { researchArtifactOriginSql } from "../access/researchArtifactOriginSql.js";
import { TASK_INQUIRY_LINK_BESIDE_READS, TASK_INQUIRY_LINK_CARRYING_READS } from "../inquiry/taskLinkReleaseGate.js";
import type { ServerConfig } from "../../config.js";
import { PERSONAL_ACCOUNT_READ_ACTION, ROOM_CONVERSATION_PROJECTION, ROOM_MESSAGE_PROJECTION, type PersonalAssistantModelSource } from "@rainver/protocol";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { readSpaceRetrievalSettings } from "../retrieval/settings.js";
import { type ScopedReleaseSink, lockScopedNoteSession, recordScopedRelease, scopedNoteInputs, scopedNoteRelease, scopedReleaseMemo, scopedVendorRuns } from "./scopedNoteContext.js";
import { lockNoteAudienceRows } from "./conversationNotes.js";
import { PgHostThreadRepository } from "../hosts/threadRepository.js";
import { ConversationTurnInProgressError } from "../sessions/conversationRuntimeSessionRepository.js";
import type { LaunchResumeGuard } from "../runs/repository.js";
import { outputRef } from "../hosts/runOutputDelivery.js";
import { mergeReaderAuthority, parseReaderAuthority, readerAuthorityHeld, serializeReaderAuthority, type ReaderAuthority } from "../access/readerAuthority.js";
import type { RetrievalEgressDestination } from "../retrieval/egress/egressPolicy.js";
import type { ProviderProxyLeaseRegistry } from "../providers/proxy/lease.js";
import { ProviderRouteChangedError, withProviderRouteHold } from "../providers/routeHold.js";
import {
  emptySourceDependencies, launchDestinationFor, mergeSourceDependencies, parseSourceDependencies, runDestinationFor, serializeSourceDependencies,
  ACTIVITY_PROJECTION, NOTE_BODY_PROJECTION, NOTE_BODY_READS, NOTIFICATIONS_PROJECTION, READER_ANNOTATION_PROJECTION, READER_BODY_PROJECTION, READER_DISCUSSION_PROJECTION, READER_POSITION_PROJECTION, REVIEW_SUMMARY_PROJECTION, SOURCE_LINK_PROJECTION, RESEARCH_CARRYING_READS, RESEARCH_INPUT_PROJECTION, TASK_EVALUATION_PROJECTION, TASK_EVENT_LINK_PROJECTION, TASK_GATE_PROJECTION, TASK_GATED_READS, TASK_INQUIRY_LINK_PROJECTION, TASK_WORK_PROJECTION, sourceDependenciesHeld,
  type DeliveredRoot, type SourceDependencies,
} from "./personalSourceRelease.js";
import { WITHHELD_READER_DOCUMENTS } from "../reader/modelReadPolicy.js";
import { recoveryNoticesOrUnknown } from "../sourceAnnotation/recoveryOrigins.js";
import { isRecord, stringArray } from "../routeUtils/values.js";
import { lockSource, sourceVerdict } from "./sourceSpaceEgress.js";
export { egressSettingsFence } from "./sourceSpaceEgress.js";

/**
 * The Spaces whose rows the personal Assistant may give its model now, as the
 * composer shows them (ADR 0013 decision 15, 2026-12-06 amendment): every
 * Space the person is an active member of — Personal, Team or Household — whose
 * own model egress setting is on. Informational only: a turn is never refused
 * for what the composer showed, and each row is judged live when it is read
 * (`sourceVerdict`). A non-Personal Space also says whether its members are
 * notified (pointer metadata only, by that Space's live setting).
 */
export async function personalModelSources(
  db: Queryable, userId: string, personalSpaceId: string, options: { lock?: boolean } = {},
): Promise<PersonalAssistantModelSource[]> {
  // One global order (by id) for every lock taker, so two transactions never wait on each other.
  const { rows } = await db.query<{ id: string; name: string; type: string; egress_notifications_enabled: boolean }>(
    `SELECT s.id,s.name,s.type,s.egress_notifications_enabled FROM space_memberships m JOIN spaces s ON s.id=m.space_id
      WHERE m.user_id=$1 AND m.status='active'
      ORDER BY s.id`, [userId],
  );
  const sources: PersonalAssistantModelSource[] = [];
  for (const row of rows) {
    // Locked, the row is read again: what was committed before the lock is what is shown.
    const current = options.lock ? await lockSource(db, userId, row.id) : row;
    if (!current) continue;
    if (!(await readSpaceRetrievalSettings(db, row.id)).externalEgressEnabled) continue;
    sources.push(row.id === personalSpaceId
      ? { space_id: row.id, space_name: row.name, kind: "personal", notifies_members: false }
      : { space_id: row.id, space_name: row.name, kind: current.type === "household" ? "household" : "team", notifies_members: current.egress_notifications_enabled });
  }
  // The Personal Space first, as the composer lists it.
  return sources.sort((a, b) => Number(b.kind === "personal") - Number(a.kind === "personal"));
}

/** In place of a reply whose source rows may no longer reach the model; the person still sees the reply. */
export const PERSONAL_HISTORY_WITHHELD_TEXT = "[An earlier reply is left out here: it was written from content of a Space that this turn may not share with the model.]";

/**
 * The Session key mapping each Run to the Runs whose model content reached its model besides its own: the Runs the
 * vendor session it resumed held (`RETAINED_RUNS`, at its bind) and the Runs whose replies were given back to it as
 * history (`recordHistoryRelease`). A reply is judged by its Run's closure under this record (`runLineage`); a Run
 * recorded without one (before it was kept) or malformed stands for every Run the Session records. History outlives
 * the vendor session, so a retirement never clears it.
 */
const RUN_LINEAGE = "personal_model_context_run_lineage";
const RETAINED_NODE = "retained:";

const union = (...lists: readonly string[][]) => [...new Set(lists.flat())].sort();
/**
 * One Run's record extended by these Spaces. A record present in a form this
 * module never writes withholds that Run's replies (`personalHistoryWithheld`);
 * it is kept as it is, never folded into a clean list.
 */
function extendRun(runs: Record<string, unknown>, runId: string, spaceIds: readonly string[]): Record<string, unknown> {
  if (runs[runId] !== undefined && !idList(runs[runId])) return runs;
  const sources = union(stringArray(runs[runId]), [...spaceIds]);
  return sources.length ? { ...runs, [runId]: sources } : runs;
}

/**
 * The roots one Run's own record pinned in a Space (`RUN_SOURCES`), never the Session's merged record: `null` for a Run
 * recorded without a valid entry there (none, another form, unverifiable), whose roots cannot be told.
 */
const runRootsIn = (recorded: Record<string, unknown>, spaceId: string) => (runId: string): readonly DeliveredRoot[] | null => {
  const entry = recorded[runId];
  return parseSourceDependencies(isRecord(entry) ? entry[spaceId] : undefined)?.roots ?? null;
};

/**
 * One Run's Source dependencies extended by these, per Space. A Space whose
 * earlier entry is not one this module writes, or whose merge holds one
 * connection at two revisions, becomes unverifiable: that Run's replies stay
 * out of history.
 */
function extendRunSources(
  all: Record<string, unknown>, runId: string, sources: ReadonlyMap<string, SourceDependencies | null>,
): Record<string, unknown> {
  if (!sources.size) return all;
  const entry = isRecord(all[runId]) ? { ...all[runId] as Record<string, unknown> } : all[runId] === undefined ? {} : null;
  // An entry in another form names no Space's dependencies: kept as it is, it keeps the Run's replies out.
  if (!entry) return all;
  for (const [spaceId, pinned] of [...sources].sort(([a], [b]) => a.localeCompare(b))) {
    const earlier = entry[spaceId];
    const current = earlier === undefined ? emptySourceDependencies() : parseSourceDependencies(earlier);
    const merged = current && pinned && mergeSourceDependencies(current, pinned);
    entry[spaceId] = merged ? serializeSourceDependencies(merged) : UNVERIFIABLE_AUTHORITY;
  }
  return { ...all, [runId]: entry };
}

/**
 * The Runs a stored list or record names, every Run the Session records (`sessionRuns`) standing in for one kept
 * before it was or in another form: what such a Run inherited cannot be told apart.
 */
const lineageEntries = (meta: Meta) => isRecord(meta[RUN_LINEAGE]) ? meta[RUN_LINEAGE] as Record<string, unknown> : null;

/**
 * Every Run whose model content may have reached these Runs' models: each of them and, transitively, what each
 * inherited (`RUN_LINEAGE`, through its shared retained nodes). A Run or node with no valid lineage entry stands for
 * every Run the Session records.
 */
function runLineage(meta: Meta, runIds: readonly string[]): string[] {
  const entries = lineageEntries(meta);
  const seen = new Set<string>();
  const pending = [...runIds];
  while (pending.length) {
    const runId = pending.pop()!;
    if (seen.has(runId)) continue;
    seen.add(runId);
    const entry = entries?.[runId];
    if (!idList(entry)) return union([...seen].filter(id => !id.startsWith(RETAINED_NODE)), sessionRuns(meta));
    pending.push(...entry as string[]);
  }
  return [...seen].filter(id => !id.startsWith(RETAINED_NODE)).sort();
}

/**
 * The Session's lineage record read once for many replies (`historyWithheld`): which of them a set of Runs reaches
 * through `runLineage`'s closure, judged for every Run together by one pass over the inverted record, so each check
 * costs the record's Runs and edges rather than a closure per reply. Every id the record names (`ids`) is what a
 * batched receipt query reads.
 */
function lineageGraph(meta: Meta) {
  const entries = lineageEntries(meta);
  const recorded = sessionRuns(meta);
  const inverted = new Map<string, string[]>();
  const named = new Set<string>(recorded);
  for (const [id, entry] of Object.entries(entries ?? {})) {
    named.add(id);
    if (!idList(entry)) continue;
    for (const inherited of entry as string[]) {
      named.add(inherited);
      const heirs = inverted.get(inherited);
      if (heirs) heirs.push(id);
      else inverted.set(inherited, [id]);
    }
  }
  const valid = (id: string) => idList(entries?.[id]);
  const reaching = new Map<string, { found: Set<string>; recordedHit: boolean }>();
  return {
    /** Every Run id the record names, retained nodes excluded. */
    ids: [...named].filter(id => !id.startsWith(RETAINED_NODE)).sort(),
    /** Whether `runId`'s lineage holds one of `targets` — through an id with no valid entry, any Run the Session records. */
    reaches(runId: string, targets: ReadonlySet<string>, key: string): boolean {
      if (!targets.size) return false;
      let judged = reaching.get(key);
      if (!judged) {
        // Each id from which a target is reached, walking the record backwards from the targets; when the Session
        // records a target, also from every id whose entry is missing or malformed (it stands for the whole Session).
        const recordedHit = recorded.some(id => targets.has(id));
        const start = [...targets, ...(recordedHit ? [...named].filter(id => !valid(id)) : [])];
        const found = new Set<string>();
        while (start.length) {
          const id = start.pop()!;
          if (found.has(id)) continue;
          found.add(id);
          start.push(...(inverted.get(id) ?? []));
        }
        judged = { found, recordedHit };
        reaching.set(key, judged);
      }
      return judged.found.has(runId) || (!valid(runId) && judged.recordedHit);
    },
  };
}

/**
 * The Runs whose model content the vendor session holding the retained list carries (`RETAINED_RUNS`). Kept before
 * it was, or malformed, every Run the Session records while the list holds anything; none once it is empty.
 */
function retainedRuns(meta: Meta): string[] {
  const stored = meta[RETAINED_RUNS];
  if (stored !== undefined && idList(stored)) return stringArray(stored);
  return stringArray(meta[RECEIVED]).length || malformedReceived(meta) || meta[UNATTRIBUTED] === true ? sessionRuns(meta) : [];
}

/** The Runs a retained node stands for: those it names and, through each node it names, theirs; null if a node is not found. */
function nodeRuns(entries: Record<string, unknown>, node: string): Set<string> | null {
  const runs = new Set<string>();
  const seen = new Set<string>();
  const pending = [node];
  while (pending.length) {
    const id = pending.pop()!;
    if (!id.startsWith(RETAINED_NODE)) { runs.add(id); continue; }
    if (seen.has(id)) continue;
    seen.add(id);
    const entry = entries[id];
    if (!idList(entry)) return null;
    pending.push(...stringArray(entry));
  }
  return runs;
}

/**
 * The retained list's current node, when it stands for exactly the Runs the list (`list`) holds; else null (empty,
 * kept before nodes were, or changed without it — an earlier server version empties and extends the list but keeps
 * the head it does not know, which then names Runs no longer retained and misses those added since).
 */
function retainedHead(meta: Meta, entries: Record<string, unknown>, list: readonly string[]): string | null {
  const head = meta[RETAINED_HEAD];
  if (typeof head !== "string" || !head.startsWith(RETAINED_NODE)) return null;
  const runs = nodeRuns(entries, head);
  return runs && runs.size === new Set(list).size && list.every(id => runs.has(id)) ? head : null;
}

/**
 * One Run's lineage extended by `inherited` and, with `retained`, by everything the retained list holds now (its
 * current node: `RETAINED_HEAD`); the retained list by it and what it inherited, as a new node naming the previous one
 * and only what was added. A Run the Session already records with no lineage entry (recorded before it was kept, or
 * malformed) is first given every Run the Session records: what it inherited then cannot be told apart.
 */
function extendLineage(meta: Meta, runId: string, inherited: readonly string[], retained = false): Meta {
  const entries = { ...(lineageEntries(meta) ?? {}) };
  const earlier = entries[runId];
  const known = earlier !== undefined && idList(earlier) ? stringArray(earlier)
    : earlier !== undefined || sessionRuns(meta).includes(runId) ? sessionRuns(meta) : [];
  const before = retainedRuns(meta);
  let head = retainedHead(meta, entries, before);
  // A list kept before nodes were (or whose node no longer stands for it) is taken whole, once, as its first node.
  const node = (members: string[]) => {
    let index = Object.keys(entries).filter(id => id.startsWith(RETAINED_NODE)).length;
    while (entries[`${RETAINED_NODE}${index}`] !== undefined) index += 1;
    entries[`${RETAINED_NODE}${index}`] = members;
    return `${RETAINED_NODE}${index}`;
  };
  if (!head && before.length && retained) head = node(before);
  const direct = [...inherited, ...(retained && head ? [head] : [])];
  entries[runId] = union(known, direct).filter(id => id !== runId);
  const after = union(before, [runId], [...inherited]);
  const had = new Set(before);
  const added = after.filter(id => !had.has(id));
  if (added.length) head = node(union(head ? [head] : before, added));
  const next: Meta = { ...meta, [RUN_LINEAGE]: entries, [RETAINED_RUNS]: after };
  if (head) next[RETAINED_HEAD] = head;
  else delete next[RETAINED_HEAD];
  return next;
}

/** `contextState`, with earlier-build unmarked receipts counted as unattributed (`legacyUnattributedUnmarked`). */
async function sessionContextState(db: Queryable, meta: Meta | undefined, session: { sessionId: string; spaceId: string }): Promise<ContextState> {
  const state = contextState(meta);
  return state.unattributed || !await legacyUnattributedUnmarked(db, meta, session) ? state : { ...state, unattributed: true };
}

/**
 * The per-person lock every transaction that judges or changes the personal
 * Assistant's model-context state takes first: queueing a turn, a launch's
 * bind and its refusal, an account read, a search release, a history read.
 * They are serialized per person, so the row locks each takes after it
 * (Session, thread, source Spaces, attempt) never wait on one another in
 * opposite orders.
 */
export async function lockPersonalAssistant(db: Queryable, userId: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [personalAssistantLockKey(userId)]);
}

/** The advisory key of {@link lockPersonalAssistant}, for a caller that holds it as a session lock before its snapshot. */
export function personalAssistantLockKey(userId: string): string {
  return `personal-assistant:${userId}`;
}

/**
 * Records, in the releasing transaction, that rows of these Spaces entered
 * this Run's model context: the Session's retained list (rechecked before a
 * resume) and the Run's own list (rechecked before its reply is replayed as
 * history). Also marks the Session as having received account content, so
 * WeChat no longer continues it. A Run whose launch was bound before the
 * current attribution version also continues the retained list unrecorded:
 * its entry takes that list too.
 */
export async function recordModelContextSources(
  db: Queryable, target: { sessionId: string; runId: string }, spaceIds: readonly string[],
  authority: ReadonlyMap<string, ReaderAuthority> = new Map(),
  sources: ReadonlyMap<string, SourceDependencies | null> = new Map(),
  /** Runs whose replies reached this Run's model as history (`recordHistoryRelease`): its lineage takes them. */
  inheritedRuns: readonly string[] = [],
) {
  await changeContext(db, target.sessionId, meta => {
    const inherited = meta[VERSION] === CURRENT_VERSION ? [] : stringArray(meta[RECEIVED]);
    // This Run's lineage: what history gave it and, continuing a list kept before the current version, every Run the
    // vendor session holding it carries. Taken before `markCurrent`, which may rewrite the per-Run record.
    const lineage = extendLineage(meta, target.runId, inheritedRuns, inherited.length > 0);
    const next = markCurrent({ ...meta, [RUN_LINEAGE]: lineage[RUN_LINEAGE], [RETAINED_RUNS]: lineage[RETAINED_RUNS] });
    if (lineage[RETAINED_HEAD] === undefined) delete next[RETAINED_HEAD];
    else next[RETAINED_HEAD] = lineage[RETAINED_HEAD];
    const held = isRecord(next[AUTHORITY]) ? { ...next[AUTHORITY] as Record<string, unknown> } : {};
    // Rows of a Space the retained context already holds were released under the authority recorded
    // then. One recorded without it (before it was kept), in an earlier form, malformed, or under a grant
    // since revoked and given again cannot be judged by this read's: it stays unverifiable until the
    // vendor session holding those rows is retired (`cleared`). Only a valid one, under the same grants, grows.
    const retained = new Set(stringArray(next[RECEIVED]));
    for (const [spaceId, pinned] of authority) {
      const earlier = held[spaceId];
      if (earlier === undefined) {
        held[spaceId] = retained.has(spaceId) ? UNVERIFIABLE_AUTHORITY : serializeReaderAuthority(pinned);
        continue;
      }
      const current = parseReaderAuthority(earlier);
      const merged = current && mergeReaderAuthority(current, pinned);
      if (!current) continue;
      held[spaceId] = merged ? serializeReaderAuthority(merged) : UNVERIFIABLE_AUTHORITY;
    }
    // The same for each Space's Source dependencies, the Personal Space included: a Space entering the
    // retained context with none recorded is recorded with this read's (none, when it released no Source
    // content); one retained before they were kept stays unverifiable, never filled in by a later read.
    const sourced = isRecord(next[SOURCES]) ? { ...next[SOURCES] as Record<string, unknown> } : {};
    for (const spaceId of union([...spaceIds], [...sources.keys()])) {
      const pinned = sources.has(spaceId) ? sources.get(spaceId)! : emptySourceDependencies();
      const earlier = sourced[spaceId];
      // A release whose own dependencies cannot be stated (`null`) leaves the Space unverifiable.
      if (!pinned) { sourced[spaceId] = UNVERIFIABLE_AUTHORITY; continue; }
      if (earlier === undefined) {
        sourced[spaceId] = retained.has(spaceId) ? UNVERIFIABLE_AUTHORITY : serializeSourceDependencies(pinned);
        continue;
      }
      const current = parseSourceDependencies(earlier);
      if (!current) continue;
      const merged = mergeSourceDependencies(current, pinned);
      sourced[spaceId] = merged ? serializeSourceDependencies(merged) : UNVERIFIABLE_AUTHORITY;
    }
    // This Run's own record: what this read gave it, and an unverifiable entry for each Space it continued
    // from a retained list kept before the current version (`inherited`), whose dependencies nobody recorded.
    const forRun = new Map<string, SourceDependencies | null>(
      union([...spaceIds], [...sources.keys()]).map(spaceId => [spaceId, sources.has(spaceId) ? sources.get(spaceId)! : emptySourceDependencies()]));
    for (const spaceId of inherited) forRun.set(spaceId, null);
    return {
      ...next,
      [RECEIVED]: union(stringArray(next[RECEIVED]), [...spaceIds, ...sources.keys()]),
      [BY_RUN]: extendRun(byRun(next), target.runId, [...spaceIds, ...sources.keys(), ...inherited]),
      [RUN_SOURCES]: extendRunSources(runSources(next), target.runId, forRun),
      ...(Object.keys(held).length && { [AUTHORITY]: held }),
      ...(Object.keys(sourced).length && { [SOURCES]: sourced }),
      personal_web_retrieval: true,
    };
  });
}

/**
 * In the launch's bind transaction, once its attempt is bound — so a stop, a
 * cancellation or a newer launch committed first leaves nothing recorded —
 * and only when the frame is still to leave: what this Run's model is given.
 *
 * - A resumed vendor session holds the retained list verbatim: its Spaces
 *   become this Run's sources, even when the Run reads nothing, so a reply
 *   that only restates earlier rows is rechecked like the reply that first
 *   read them (ADR 0013 decision 18: Run granularity, conservative).
 * - A fresh session is given only the history `personalHistoryWithheld` lets
 *   through, none of it drawn on account content: nothing is attributed to the
 *   Run. When its thread holds no vendor session, nothing holds the retained
 *   list either, and it starts empty with this session.
 *
 * Either way the Session is stamped with the current attribution version
 * before this Run can reply, and in a `LEGACY` Session this launch is recorded
 * as verified: what it writes is judged by its Run's record from now on.
 */
export async function adoptLaunchContext(
  db: Queryable, run: PersonalRun, launch: { launchId: string; resumed: boolean; retainedSession: boolean },
) {
  if (!personalReply(run) || !run.session_id) return;
  await changeContext(db, run.session_id, meta => {
    const marked = markCurrent(meta);
    const next = marked[LEGACY] === true ? { ...marked, [VERIFIED]: union(stringArray(marked[VERIFIED]), [launch.launchId]) } : marked;
    if (!launch.resumed) return launch.retainedSession ? next : cleared(next);
    const retained = stringArray(next[RECEIVED]);
    if (!retained.length) return next;
    // The resumed vendor session carries what its Runs' models held: this Run's lineage takes them.
    const lineage = extendLineage(next, run.id, [], true);
    // The resumed vendor session holds what the retained list's Spaces released, with their Sources: this
    // Run's record takes them, a Space retained without a valid record as unverifiable.
    const held = isRecord(next[SOURCES]) ? next[SOURCES] as Record<string, unknown> : {};
    const inherited = new Map(retained.map(spaceId => [spaceId, parseSourceDependencies(held[spaceId])]));
    return {
      ...lineage,
      [BY_RUN]: extendRun(byRun(next), run.id, retained),
      [RUN_SOURCES]: extendRunSources(runSources(next), run.id, inherited),
    };
  });
}

/** In a launch's bind, before its thread row: the personal Assistant's lock (`lockPersonalAssistant`). */
export async function lockPersonalLaunch(db: Queryable, run: PersonalRun) {
  if (personalReply(run) && run.session_id && run.instructed_by_user_id) await lockPersonalAssistant(db, run.instructed_by_user_id);
}

/**
 * What a launch's bind judges and records in its own transaction
 * (`bindAttemptLaunchAfterResumeCheck`): a resume is judged again under the
 * thread's lock (`refusal`); a personal Assistant Run takes its per-person
 * lock first and, once bound, records what its model context is given
 * (`adoptLaunchContext`). An in-process stop (`stopped`) seen before the
 * bind, or before its commit, leaves nothing bound and nothing recorded.
 */
export function launchBindGuard<R>(run: PersonalRun, input: {
  threadId: string | null; refusal?: (db: Queryable, continued: ContinuationSink) => Promise<R | null>; stopped: () => boolean;
  /**
   * The refusal when the resume judgement could not settle: a Provider route it judged kept changing while it was
   * judged (`ProviderRouteChangedError`), in every transaction the bind judged it in. Nothing is continued, and since
   * nothing was judged stale the caller keeps the session and its retained context for a retry (the adapter's
   * `route_unsettled`); a judgement that did settle on stale sources is refused by `refusal` as usual.
   */
  unsettled?: R;
}): LaunchResumeGuard<R> {
  const personal = personalReply(run) && !!run.session_id;
  const resumed = !!input.refusal;
  // What this bind's resume judgement released, recorded only by `bound`.
  let continued: ReadonlyMap<string, SourceDependencies> | null = null;
  const refusal = input.refusal;
  return {
    thread_id: refusal || personal ? input.threadId : null,
    stopped: input.stopped,
    ...(refusal ? { refusal: (db: Queryable) => { continued = null; return refusal(db, refreshed => { continued = refreshed; }); } } : {}),
    // A route that changed while judged rolls the bind back to be judged again in a new transaction (`unsettled`).
    ...(refusal && input.unsettled !== undefined
      ? { unsettled: (error: unknown) => error instanceof ProviderRouteChangedError ? input.unsettled : undefined } : {}),
    ...(personal ? {
      prelock: (db: Queryable) => lockPersonalLaunch(db, run),
      bound: async (db: Queryable, launchId: string) => {
        // The resumed context's Sources as judged under the Session's row lock, now that this launch is bound.
        if (continued) await recordContinuedSources(db, run.session_id!, continued);
        // Under the thread's share lock: whether a vendor session other than this launch's may still be resumed.
        const retainedSession = resumed || !input.threadId || (await db.query(
          "SELECT 1 FROM host_threads WHERE id=$1 AND vendor_session_id IS NOT NULL", [input.threadId])).rows.length > 0;
        await adoptLaunchContext(db, run, { launchId, resumed, retainedSession });
      },
    } : {}),
  };
}

type ContextState = {
  received: string[]; unattributed: boolean; authority: Record<string, unknown>; sources: Record<string, unknown>;
  /** Each Run's own Source record (`RUN_SOURCES`), by Run. */
  runSources: Record<string, unknown>;
  /**
   * The Runs a retained context may have been gathered from: those the vendor session holding it carries
   * (`RETAINED_RUNS`) with their lineage, never a Run whose vendor session was retired before it.
   */
  runs: string[];
};

function contextState(meta: Meta | undefined): ContextState {
  const stored = meta?.[RECEIVED];
  // A list that is not an array was never recorded (`markCurrent`); a malformed list or per-Run record
  // holds rows of no known Space, whatever the other markers say.
  const legacy = meta?.personal_web_retrieval === true && !Array.isArray(stored);
  return {
    received: stringArray(stored).sort(),
    unattributed: legacy || meta?.[UNATTRIBUTED] === true || malformedReceived(meta) || malformedByRun(meta),
    authority: isRecord(meta?.[AUTHORITY]) ? meta![AUTHORITY] as Record<string, unknown> : {},
    sources: isRecord(meta?.[SOURCES]) ? meta![SOURCES] as Record<string, unknown> : {},
    runSources: meta ? runSources(meta) : {},
    runs: meta ? runLineage(meta, retainedRuns(meta)) : [],
  };
}

/**
 * Whether a trusted receipt of an Activity read delivered rows from `sourceSpaceId` to the model of one of these Runs
 * before an Activity held only through oversight was reduced to an explicit minimum (version 21): the formal account
 * read's own completion event (`personal_account_read`, written in the transaction that released the rows, by the person
 * it names), an `activity.list` or `activity.get` selector of that Space with rows delivered, and no
 * `activity_projection` — which every later receipt of such a read carries. Such a read may have given the model an
 * overseen record's title, owner, Run, Session or aggregate key under no root, so a record that cannot rule it out
 * (`uncheckedOverseenActivity`) is not continued.
 */
export async function legacyActivityReadsDelivered(
  db: Queryable, personalSpaceId: string, userId: string, runIds: readonly string[], sourceSpaceId: string,
): Promise<boolean> {
  return (await legacyActivityReadRuns(db, personalSpaceId, userId, runIds, sourceSpaceId, true)).size > 0;
}

/** Which of these Runs have such a receipt (`legacyActivityReadsDelivered`), in one query; `first` stops at one. */
async function legacyActivityReadRuns(
  db: Queryable, personalSpaceId: string, userId: string, runIds: readonly string[], sourceSpaceId: string, first = false,
): Promise<Set<string>> {
  if (!runIds.length) return new Set();
  return new Set((await db.query<{ run_id: string }>(
    `SELECT DISTINCT e.run_id FROM run_events e
      WHERE e.space_id=$1 AND e.run_id=ANY($2::varchar[]) AND e.event_type='action_completed' AND e.status='succeeded'
        AND e.metadata_json->>'action_id'=$3 AND e.metadata_json->>'instructed_by_user_id'=$4
        AND e.metadata_json->'account_read'->>'read' IN ('activity.list','activity.get')
        AND COALESCE(e.metadata_json->'account_read'->>'space_id', $5)=$5
        AND e.metadata_json->'model_delivery'->>'delivered'='true'
        AND COALESCE(e.metadata_json->'model_delivery'->>'count', '1') <> '0'
        AND NOT (e.metadata_json ? 'activity_projection')
      ${first ? "LIMIT 1" : ""}`, [personalSpaceId, [...runIds], PERSONAL_ACCOUNT_READ_ACTION, userId, sourceSpaceId],
  )).rows.map(row => row.run_id));
}

/** The canonical root types an Activity record is pinned under (`pointerAt("activity", …)`). */
const ACTIVITY_ROOTS = new Set(["activity", "activity_record"]);

/**
 * Which of these Runs were given a Source annotation recovery notice by an Activity read before it carried every
 * connection whose items the notice counts (`ACTIVITY_PROJECTION` 3): a trusted receipt of an `activity.list` or
 * `activity.get` selector of `sourceSpaceId` (the formal account read's own completion event, by the person it names)
 * that delivered rows under an earlier projection or none, whose Run's pinned Activity roots of that Space (`rootsOf`)
 * hold such a notice or an id no longer an Activity there (`recoveryNoticesOrUnknown`), or cannot be read at all
 * (`null`). Its writer fills a notice's attribution in on the same record without changing its access revision, so a
 * connection withdrawn and granted again since cannot be told from the record of a read that never pinned it: such a
 * context is not continued, nor its replies given back. A receipt that delivered no row (an empty page, a refusal), or
 * whose Run was pinned only other Activities, changes nothing.
 */
async function legacyActivityRecoveryRuns(
  db: Queryable, personalSpaceId: string, userId: string, runIds: readonly string[], sourceSpaceId: string,
  rootsOf: (runId: string) => readonly DeliveredRoot[] | null,
): Promise<Set<string>> {
  if (!runIds.length) return new Set();
  const receipted = (await db.query<{ run_id: string }>(
    `SELECT DISTINCT e.run_id FROM run_events e
      WHERE e.space_id=$1 AND e.run_id=ANY($2::varchar[]) AND e.event_type='action_completed' AND e.status='succeeded'
        AND e.metadata_json->>'action_id'=$3 AND e.metadata_json->>'instructed_by_user_id'=$4
        AND e.metadata_json->'account_read'->>'read' IN ('activity.list','activity.get')
        AND COALESCE(e.metadata_json->'account_read'->>'space_id', $5)=$5
        AND e.metadata_json->'model_delivery'->>'delivered'='true'
        AND COALESCE(e.metadata_json->'model_delivery'->>'count', '1') <> '0'
        AND COALESCE(e.metadata_json->'activity_projection', 'null'::jsonb) IS DISTINCT FROM to_jsonb($6::int)`,
    [personalSpaceId, [...runIds], PERSONAL_ACCOUNT_READ_ACTION, userId, sourceSpaceId, ACTIVITY_PROJECTION],
  )).rows.map(row => row.run_id);
  const legacy = new Set<string>();
  const pinned = new Map<string, string[]>();
  for (const runId of receipted) {
    const roots = rootsOf(runId);
    if (!roots) legacy.add(runId);
    else pinned.set(runId, roots.filter(root => ACTIVITY_ROOTS.has(root.resource_type)).map(root => root.id));
  }
  const notices = await recoveryNoticesOrUnknown(db, sourceSpaceId, [...pinned.values()].flat());
  for (const [runId, ids] of pinned) if (ids.some(id => notices.has(id))) legacy.add(runId);
  return legacy;
}

/**
 * Which of these Runs were given a Research output by a read that can give one before it pinned it as it does now
 * (`RESEARCH_INPUT_PROJECTION`): a trusted receipt of such a read (`RESEARCH_CARRYING_READS`) of `sourceSpaceId` — the
 * formal account read's own completion event, by the person it names — that delivered, without the current projection,
 * whose Run's own record there (`rootsOf`) pinned an Artifact a research call produced, or cannot be read at all (`null`).
 * Such a Run may have been given the output through the Space's oversight, and pinned nothing of what it rested on, so a
 * context gathered from it is not continued, nor its replies given back. A Run whose receipts pinned only other
 * Artifacts, or whose receipts are current, keeps its history.
 */
async function legacyResearchRuns(
  db: Queryable, personalSpaceId: string, userId: string, runIds: readonly string[], sourceSpaceId: string,
  rootsOf: (runId: string) => readonly DeliveredRoot[] | null,
): Promise<Set<string>> {
  if (!runIds.length) return new Set();
  const receipted = (await db.query<{ run_id: string }>(
    `SELECT DISTINCT e.run_id FROM run_events e
      WHERE e.space_id=$1 AND e.run_id=ANY($2::varchar[]) AND e.event_type='action_completed' AND e.status='succeeded'
        AND e.metadata_json->>'action_id'=$3 AND e.metadata_json->>'instructed_by_user_id'=$4
        AND e.metadata_json->'account_read'->>'read'=ANY($6::text[])
        AND COALESCE(e.metadata_json->'account_read'->>'space_id', $5)=$5
        AND e.metadata_json->'model_delivery'->>'delivered'='true'
        AND COALESCE(e.metadata_json->'research_input_projection', 'null'::jsonb) IS DISTINCT FROM to_jsonb($7::int)`,
    [personalSpaceId, [...runIds], PERSONAL_ACCOUNT_READ_ACTION, userId, sourceSpaceId, [...RESEARCH_CARRYING_READS], RESEARCH_INPUT_PROJECTION],
  )).rows.map(row => row.run_id);
  const legacy = new Set<string>();
  const pinned = new Map<string, string[]>();
  for (const runId of receipted) {
    const roots = rootsOf(runId);
    if (!roots) legacy.add(runId);
    else pinned.set(runId, roots.filter(root => root.resource_type === "artifact").map(root => root.id));
  }
  const ids = [...new Set([...pinned.values()].flat())];
  if (!ids.length) return legacy;
  const research = new Set((await db.query<{ id: string }>(
    `SELECT DISTINCT a.id FROM artifacts a JOIN project_operations op ON op.research_call_json IS NOT NULL AND ${researchArtifactOriginSql("a", "op")}
      WHERE a.space_id=$1 AND a.id=ANY($2::varchar[])`, [sourceSpaceId, ids])).rows.map(row => row.id));
  for (const [runId, artifacts] of pinned) if (artifacts.some(id => research.has(id))) legacy.add(runId);
  return legacy;
}

/**
 * The reads whose receipt names the projection the model was given (`projection` key) and its current version: a
 * delivered receipt without it, or with an earlier one, was written before that read pinned what it gives as it does now.
 * `withheld` names a selector parameter value the read no longer delivers at all: a receipt naming it that delivered
 * anything — rows, none or a refusal — is legacy whatever its version. An account read of its own kind (not a catalog
 * entry) is named `account:<kind>` (`receiptRead`).
 */
const PROJECTED_READS: ReadonlyArray<{
  read: string; key: string | null; version: number | null; withheld?: { param: string; value: string };
  /**
   * An earlier build's receipt that gave no row is legacy too, unless it was a refusal (`model_delivery.refused`): its
   * empty page itself told the model something the current projection does not (a Task's evaluations).
   */
  zero?: true;
}> = [
  // A Relations source link read's targets: each through its own gate (`SOURCE_LINK_PROJECTION`).
  { read: "relations.source_links", key: "source_link_projection", version: SOURCE_LINK_PROJECTION },
  // A Knowledge review summary's counted items and their sources (`REVIEW_SUMMARY_PROJECTION`).
  { read: "knowledge.candidates.review_summary", key: "review_summary_projection", version: REVIEW_SUMMARY_PROJECTION },
  // The person's own reading position: Personal Space only, never a Source snapshot's or a research report's
  // (`READER_POSITION_PROJECTION`, `WITHHELD_READER_DOCUMENTS`).
  ...WITHHELD_READER_DOCUMENTS.map(withheld => ({ read: "reader.documents.position", key: "reader_position_projection", version: READER_POSITION_PROJECTION, withheld })),
  // A document's annotations: each Source item quote pinned with its proven body version (`READER_ANNOTATION_PROJECTION`),
  // never a Source snapshot's or a research report's.
  ...WITHHELD_READER_DOCUMENTS.map(withheld => ({ read: "reader.documents.annotations", key: "reader_annotation_projection", version: READER_ANNOTATION_PROJECTION, withheld })),
  // The Note kept for a document, whose receipts carry no projection: never a Source snapshot's or a research report's.
  ...WITHHELD_READER_DOCUMENTS.map(withheld => ({ read: "reader.documents.note", key: null, version: null, withheld })),
  // The notifications summary's alerts: each pinned as its Activity record, a recovery notice with its connections
  // (`NOTIFICATIONS_PROJECTION`).
  { read: "account:notifications", key: "notifications_projection", version: NOTIFICATIONS_PROJECTION },
  // A Task's evaluations, each only with the Run it is of read in full as the person alone and pinned there
  // (`TASK_EVALUATION_PROJECTION`); an earlier build gave them under the Space's oversight with their Run unpinned.
  // An empty page of an earlier build (or one whose rows were all withheld, possibly with a continuation) told the model the
  // Task existed where a Task read only through oversight is now refused: it is legacy too; a refusal is not.
  { read: "tasks.evaluations", key: "task_evaluation_projection", version: TASK_EVALUATION_PROJECTION, zero: true },
  // A Reader document's passages: whole characters, each naming its text's version, an excerpt pinned to its revision
  // (`READER_BODY_PROJECTION`).
  { read: "reader.documents.get", key: "reader_body_projection", version: READER_BODY_PROJECTION },
  // A Note's body, pinned through the Note's own gate at its level and grant generation (`NOTE_BODY_PROJECTION`); an
  // earlier build recorded the Note as a bare root that proves neither.
  ...[...NOTE_BODY_READS].map(read => ({ read, key: "note_body_projection", version: NOTE_BODY_PROJECTION })),
  // An annotation's discussion, each thread and comment pinned as itself at its generation (`READER_DISCUSSION_PROJECTION`);
  // an earlier build pinned only the annotation and its document, so archiving a thread or comment alone stopped nothing,
  // or pinned them without a generation, so an archive undone or a comment rewritten before the next check stopped nothing.
  { read: "reader.annotations.threads", key: "reader_discussion_projection", version: READER_DISCUSSION_PROJECTION },
  // A Task's work view, each output Artifact counted and pinned by its whole detail gate as the person alone
  // (`TASK_WORK_PROJECTION`); an earlier build judged its Source item, lineage or ACL with the Space's oversight.
  { read: "tasks.work", key: "task_work_projection", version: TASK_WORK_PROJECTION },
  // A Room's conversations, each as its own record in creation order: an earlier build gave titles or paged by message
  // activity (`ROOM_CONVERSATION_PROJECTION`).
  { read: "rooms.conversations", key: "room_conversation_projection", version: ROOM_CONVERSATION_PROJECTION },
  // A Room's transcript: pages among the messages people wrote alone, each pinned as a `room_message` root
  // (`ROOM_MESSAGE_PROJECTION`); an earlier private build paged the browser's transcript (counting what it left out) or
  // gave person-written messages unpinned.
  { read: "rooms.conversation_messages", key: "room_message_projection", version: ROOM_MESSAGE_PROJECTION },
  // A read whose rows are served through a Task (a Plan, a Task's Runs, its work view and history): each such Task
  // recorded at the level the read needed (`TASK_GATE_PROJECTION`); an earlier build named none of them or kept no level.
  ...[...TASK_GATED_READS].map(read => ({ read, key: "task_gate_projection", version: TASK_GATE_PROJECTION })),
  // A read whose rows are or carry Task–Inquiry Thread links (a link read, a Task's work view): each link recorded whole
  // with its Thread's and its own record's generation, its Task under its own revision (`TASK_INQUIRY_LINK_PROJECTION`);
  // an earlier build pinned its Task alone and its Thread as a bare object, a link by its Thread alone, or a work view's
  // links not at all.
  ...[...TASK_INQUIRY_LINK_CARRYING_READS].map(read => ({ read, key: "task_inquiry_link_projection", version: TASK_INQUIRY_LINK_PROJECTION })),
  // A Task's work view or history, whose events naming a Thread are each given only as that whole current link
  // (`TASK_EVENT_LINK_PROJECTION`); an earlier build gave such an event under its Thread's gate alone.
  ...[...TASK_INQUIRY_LINK_BESIDE_READS].map(read => ({ read, key: "task_event_link_projection", version: TASK_EVENT_LINK_PROJECTION })),
];

/** A receipt's read as `PROJECTED_READS` names it: a catalog entry's id, or `account:<kind>` for an account kind's own read. */
const receiptRead = (event: string) =>
  `COALESCE(${event}.metadata_json->'account_read'->>'read', 'account:' || (${event}.metadata_json->'account_read'->>'kind'))`;

/**
 * Whether a trusted receipt of a projected read (`PROJECTED_READS`: a Relations source link read, a Knowledge review
 * summary, a reading position, a notifications summary, a Room conversation list) delivered rows from `sourceSpaceId` to the model of one of these Runs before that read pinned what it gives
 * as it does now: the formal account read's own completion event (`personal_account_read`, written in the transaction
 * that released the rows, by the person it names), the read's selector of that Space with rows delivered, and no
 * current projection — which every receipt of such a read carries from then on. Such a read may have given the model
 * an Activity, Source item or evidence id under no root, a Source item pinned without its internal origins, or a count
 * of Knowledge revalidation results pinned to its Project or items alone, or a reading position of a Team Space, so a
 * context gathered from its Run cannot be judged by its record alone: it is not continued, nor its replies given back.
 * So is a notifications summary that delivered alerts before each was pinned as its Activity record with every
 * connection a recovery notice counts items of: they were released under the account's summary alone, or under an
 * Activity lineage that did not carry those connections, which its record cannot show.
 * So is one whose selector names what the read no longer delivers (`withheld`: a Source snapshot's reading position,
 * whose body and the Sources it copies no record pinned as the Reader judges them), rows or none. Other reads' receipts,
 * and any other projected read with no row delivered, change nothing.
 */
export async function legacyProjectedReadsDelivered(
  db: Queryable, personalSpaceId: string, userId: string, runIds: readonly string[], sourceSpaceId: string,
): Promise<boolean> {
  return (await legacyProjectedReadRuns(db, personalSpaceId, userId, runIds, sourceSpaceId, true)).size > 0;
}

/** Which of these Runs have such a receipt (`legacyProjectedReadsDelivered`), in one query; `first` stops at one. */
async function legacyProjectedReadRuns(
  db: Queryable, personalSpaceId: string, userId: string, runIds: readonly string[], sourceSpaceId: string, first = false,
): Promise<Set<string>> {
  if (!runIds.length) return new Set();
  return new Set((await db.query<{ run_id: string }>(
    `SELECT DISTINCT e.run_id FROM run_events e
       JOIN unnest($6::text[], $7::text[], $8::int[], $9::text[], $10::text[], $11::boolean[]) AS p(read, key, version, param, value, zero)
         ON p.read = ${receiptRead("e")}
      WHERE e.space_id=$1 AND e.run_id=ANY($2::varchar[]) AND e.event_type='action_completed' AND e.status='succeeded'
        AND e.metadata_json->>'action_id'=$3 AND e.metadata_json->>'instructed_by_user_id'=$4
        AND COALESCE(e.metadata_json->'account_read'->>'space_id', $5)=$5
        AND e.metadata_json->'model_delivery'->>'delivered'='true'
        AND ((p.key IS NOT NULL AND (COALESCE(e.metadata_json->'model_delivery'->>'count', '1') <> '0'
                OR (p.zero AND COALESCE(e.metadata_json->'model_delivery'->>'refused', 'false') <> 'true'))
              AND COALESCE(e.metadata_json->p.key, 'null'::jsonb) IS DISTINCT FROM to_jsonb(p.version))
          OR (p.param IS NOT NULL AND e.metadata_json->'account_read'->'params'->>p.param = p.value))
      ${first ? "LIMIT 1" : ""}`, [personalSpaceId, [...runIds], PERSONAL_ACCOUNT_READ_ACTION, userId, sourceSpaceId,
      PROJECTED_READS.map(read => read.read), PROJECTED_READS.map(read => read.key), PROJECTED_READS.map(read => read.version),
      PROJECTED_READS.map(read => read.withheld?.param ?? null), PROJECTED_READS.map(read => read.withheld?.value ?? null),
      PROJECTED_READS.map(read => read.zero === true)],
  )).rows.map(row => row.run_id));
}

/**
 * Whether a retained context in this state may not reach the model under
 * the live source gate (`sourceVerdict`), given to `agentId` and, when the resuming launch is known,
 * its destination for each Space's content (`destinationFor`). Null when it
 * may not; otherwise each Space's Source record as this judgement found and
 * released it (`sourceDependenciesHeld`), for the caller that continues the
 * context to record.
 */
/**
 * `contextStaleJudged`; locked, with every Provider route its judgement reads — the launch's and each upstream reading
 * Run's in every retained Space — held together once it is judged, in the global phased order (`withProviderRouteHold`).
 */
function contextStale(db: Queryable, state: ContextState, input: Parameters<typeof contextStaleJudged>[2], lock = true) {
  return lock ? withProviderRouteHold(db, () => contextStaleJudged(db, state, input, true)) : contextStaleJudged(db, state, input, false);
}

async function contextStaleJudged(
  db: Queryable, state: ContextState, input: {
    userId: string; personalSpaceId: string; agentId: string | null;
    destinationFor?: (spaceId: string) => Promise<RetrievalEgressDestination | null>;
    /** The running server's configuration: a plugin Role's offer is judged by it; without it none is continued. */
    config?: ServerConfig;
  }, lock = true,
): Promise<Map<string, SourceDependencies> | null> {
  // Rows with no recorded source cannot be rechecked: such a context is never resumed.
  if (state.unattributed) return null;
  const refreshed = new Map<string, SourceDependencies>();
  for (const source of state.received) {
    if ((await sourceVerdict(db, input.userId, input.personalSpaceId, source, lock)).verdict) return null;
    // A non-Personal Space's rows were released under the Projects and Rooms the person read then; one
    // recorded before that was kept (or malformed) cannot be rechecked, so it is never resumed. Judged
    // first: its Projects are held before any Source connection, as a Project writer takes them.
    if (source !== input.personalSpaceId) {
      const authority = parseReaderAuthority(state.authority[source]);
      if (!authority || !await readerAuthorityHeld(db, source, input.userId, authority, lock)) return null;
    }
    // Every Source the Space's rows carried, released again as a read would release it now, each
    // connection at the revision it was given under; rows recorded without them are never resumed.
    const sources = parseSourceDependencies(state.sources[source]);
    // A record from before overseen Activity was reduced, gathered from a Run whose Activity read delivered rows then.
    if (sources?.uncheckedOverseenActivity && await legacyActivityReadsDelivered(db, input.personalSpaceId, input.userId, state.runs, source)) return null;
    // A projected read delivered before it pinned what it gives as now (`PROJECTED_READS`: a Relations source link read,
    // a Knowledge review summary, a reading position, a Room conversation list), or one naming what the read no longer
    // delivers (a snapshot's position).
    if (sources && await legacyProjectedReadsDelivered(db, input.personalSpaceId, input.userId, state.runs, source)) return null;
    // An Activity read that may have given a recovery notice before it carried its connections, judged by the roots
    // each receipt's own Run pinned in this Space — not the merged record, which holds what later Runs were given too —
    // and stale when that Run has no valid record there (`legacyActivityRecoveryRuns`).
    if (sources && (await legacyActivityRecoveryRuns(db, input.personalSpaceId, input.userId, state.runs, source, runRootsIn(state.runSources, source))).size) return null;
    // A read that gave a Research output before it pinned it with what it rests on, judged by the roots each receipt's
    // own Run pinned in this Space (`legacyResearchRuns`).
    if (sources && (await legacyResearchRuns(db, input.personalSpaceId, input.userId, state.runs, source, runRootsIn(state.runSources, source))).size) return null;
    const held = sources && await sourceDependenciesHeld(db, source, sources, {
      viewerUserId: input.userId, agentId: input.agentId, config: input.config,
      ...(input.destinationFor && { destination: () => input.destinationFor!(source) }),
    }, { lock });
    if (!held) return null;
    refreshed.set(source, held);
  }
  return refreshed;
}

/**
 * Records, under the Session's row lock, each retained Space's Source record
 * as a continuation judged and released it (`contextStale`): a connection a
 * delivered root's lineage carries since is kept at the revision it was
 * released under now, so a later withdrawal and re-grant of it stops the next
 * continuation. A launch bound next takes the retained records verbatim
 * (`adoptLaunchContext`). A Space whose record changed form meanwhile is left
 * as it is.
 */
async function recordContinuedSources(db: Queryable, sessionId: string, refreshed: ReadonlyMap<string, SourceDependencies>) {
  if (!refreshed.size) return;
  await changeContext(db, sessionId, meta => {
    const held = isRecord(meta[SOURCES]) ? { ...meta[SOURCES] as Record<string, unknown> } : {};
    for (const [spaceId, sources] of refreshed) {
      const earlier = parseSourceDependencies(held[spaceId]);
      const merged = earlier && mergeSourceDependencies(earlier, sources);
      if (earlier) held[spaceId] = merged ? serializeSourceDependencies(merged) : UNVERIFIABLE_AUTHORITY;
    }
    return { ...meta, [SOURCES]: held };
  });
}

/**
 * Ends the Assistant's settled vendor session before a turn resumes it, when
 * a Space whose rows it already received may no longer reach the model: its
 * egress was turned off or the person's active membership ended. The same
 * applies when its recorded grants or Source dependencies no longer pass, or the Session received rows
 * before their sources were recorded. The vendor session holds those rows
 * verbatim, so resuming it would send them again with no read, ledger record
 * or gate. The control-plane history stays; the next dispatch starts a fresh
 * vendor session from it (`personalHistoryWithheld` leaves out the replies
 * whose sources no longer pass), and the received list starts empty.
 */
export async function retireStaleModelContext(db: Queryable, input: {
  userId: string; personalSpaceId: string; spaceId: string; sessionId: string; agentId: string;
  config?: ServerConfig;
}): Promise<boolean> {
  const meta = (await db.query<{ meta: Meta }>(
    `SELECT metadata_json AS meta FROM sessions WHERE id=$1 AND space_id=$2 FOR UPDATE`,
    [input.sessionId, input.spaceId],
  )).rows[0]?.meta;
  if (await contextStale(db, await sessionContextState(db, meta, input), input)) return false;
  const threads = new PgHostThreadRepository(db);
  const thread = await threads.getForConversationAgent(input.spaceId, input.sessionId, input.agentId);
  if (thread?.vendor_session_id && (thread.dispatch_lock_id || !await threads.resetConversationAgent(thread.id, thread.vendor_session_id))) {
    throw new ConversationTurnInProgressError();
  }
  await clearRetainedContext(db, input.sessionId);
  return true;
}

/**
 * The launch a resume is judged for: its nonce, the ModelProvider its
 * executor bound (null for a runtime's own login) and the lease registry
 * holding the lease minted for it.
 */
export type ResumeLaunch = { launchId: string; providerId: string | null; leases?: ProviderProxyLeaseRegistry };

type PersonalRun = {
  id: string; space_id: string; session_id: string | null; instructed_by_user_id?: string | null; model_override_json?: unknown;
  /** The Agent, runtime and ModelProvider a resumed context is given to (`personalResumeStale`). */
  host_task_thread_id?: string | null; agent_id?: string; runtime_key?: string | null; model_provider_id?: string | null; runtime_profile_snapshot_json?: unknown;
};

/**
 * Whether the vendor session this personal Assistant Run was admitted to
 * resume holds rows that may no longer reach its model. A revocation, a
 * membership end or a changed notification setting committed after the turn
 * was queued is seen, as is a Session whose received rows have no recorded
 * source. Read-only before the bind (`lock: false`); in the bind's transaction
 * (ADR 0036 §14) the Session row is taken for update at once — the bind may
 * write it next (`adoptLaunchContext`), and a share lock upgraded later could
 * deadlock — and the sources it checks are pinned until the bind commits.
 */
export async function personalResumeStale(
  db: Queryable, run: PersonalRun, options: { lock: boolean; vendor?: string; launch?: ResumeLaunch; continued?: ContinuationSink; scoped?: ScopedReleaseSink; config?: ServerConfig },
): Promise<boolean> {
  if (!run.session_id || !run.instructed_by_user_id) return false;
  if (run.host_task_thread_id && options.vendor) {
    const producers = await scopedVendorRuns(db,run.space_id,run.host_task_thread_id,options.vendor);
    const release = await scopedNoteRelease(db, run, producers, options);
    if (!release) return true;
    if (options.lock) options.scoped?.(release);
  } else if (!personalReply(run)) {
    return !!(await db.query(`SELECT 1 FROM sessions WHERE id=$1 AND space_id=$2
      AND (metadata_json->'scoped_note_runs' ? $3 OR metadata_json->'scoped_note_context'='true')`,
      [run.session_id,run.space_id,run.id])).rows.length;
  }
  if (!personalReply(run)) return false;
  const meta = (await db.query<{ meta: Meta }>(
    `SELECT metadata_json AS meta FROM sessions WHERE id=$1 AND space_id=$2${options.lock ? " FOR UPDATE" : ""}`, [run.session_id, run.space_id],
  )).rows[0]?.meta;
  // The destination this launch's model call takes: with the launch known, the lease minted for it and
  // its live grant (`launchDestinationFor`, held in the bind); otherwise the Run's recorded binding. A Run
  // that does not name its Agent and runtime cannot be shown to keep Source content released.
  const known = !!run.agent_id && run.runtime_key !== undefined && (!!options.launch || run.model_provider_id !== undefined);
  const subject = { ...run, runtime_key: run.runtime_key!, model_provider_id: run.model_provider_id ?? null };
  const refreshed = await contextStale(db, await sessionContextState(db, meta, { sessionId: run.session_id, spaceId: run.space_id }), {
    userId: run.instructed_by_user_id, personalSpaceId: run.space_id,
    agentId: run.agent_id ?? null, config: options.config,
    destinationFor: !known ? async () => null
      : options.launch ? launchDestinationFor(db, subject, options.launch, { lock: options.lock })
        : runDestinationFor(db, subject, { lock: options.lock }),
  }, options.lock);
  if (!refreshed) return true;
  // In the bind, what this judgement released becomes the retained record only once this launch is bound
  // (`launchBindGuard`'s `bound`, before `adoptLaunchContext` copies it to the Run): a later refusal, a stop or a
  // bind that fails writes nothing. Read-only before the bind.
  if (options.lock) options.continued?.(refreshed);
  return false;
}

/** Receives, in a launch's bind, what its resume judgement released (`personalResumeStale`), for `bound` to record. */
export type ContinuationSink = (refreshed: ReadonlyMap<string, SourceDependencies>) => void;

/**
 * Whether this personal Assistant Run's conversation holds rows from a Space
 * other than the Personal Space in its retained model context, or rows with
 * no recorded source. Held `FOR SHARE` until the caller commits.
 */
export async function personalContextHoldsOtherSpaces(db: Queryable, run: PersonalRun): Promise<boolean> {
  if (!personalReply(run) || !run.session_id) return false;
  const meta = (await db.query<{ meta: Meta }>(
    "SELECT metadata_json AS meta FROM sessions WHERE id=$1 AND space_id=$2 FOR SHARE", [run.session_id, run.space_id],
  )).rows[0]?.meta;
  const state = await sessionContextState(db, meta, { sessionId: run.session_id, spaceId: run.space_id });
  return state.unattributed || state.received.some(space => space !== run.space_id);
}

/** Include earlier launches and released history, even after a retry of
 * this Run. Scoped reads by other Agents never join the Assistant lineage. */
export async function noteInputRuns(db: Queryable, run: PersonalRun) {
  const scoped = await scopedNoteInputs(db,run,[run.id]);
  if (!personalReply(run) || !run.session_id) return { runs:[run.id], scoped };
  const meta = (await db.query<{meta:Meta}>(`SELECT metadata_json AS meta FROM sessions
    WHERE id=$1 AND space_id=$2 FOR SHARE`,[run.session_id,run.space_id])).rows[0]?.meta ?? {};
  const roots = retainedRuns(meta);
  if (sessionRuns(meta).includes(run.id)) roots.push(run.id);
  const ids = union([run.id],runLineage(meta,roots));
  if (ids.some(id => stringArray(byRun(meta)[id]).some(space => space !== run.space_id))) {
    throw new HttpError(403, "Other Space content cannot be written to a private Note");
  }
  return { runs:ids, scoped };
}

/** After a launch refused a stale resume and retired that vendor session: the retained list starts empty. */
export async function retireRefusedModelContext(db: Queryable, run: PersonalRun) {
  if (run.session_id && personalReply(run)) await clearRetainedContext(db, run.session_id);
}

/**
 * What the personal Assistant's model may not be given as history now (a fresh vendor session's transcript, or
 * `conversation.search` / `conversation.read`). A reply is written from
 * whatever its Run's model context held, read in that Run or continued from
 * earlier ones (`adoptLaunchContext`). Given back as history it would
 * deliver that content again with no read, ledger record or gate, so:
 *
 * - a reply of a Run whose context held rows of any Space other than the
 *   Personal Space is never given back (Team content leaves only through a
 *   read, with its ledger record and notice);
 * - a reply drawing on the Personal Space is given back only while that Space
 *   still passes, and the caller records the Personal Space as a source of
 *   the receiving Run (`recordHistoryRelease`);
 * - records that may carry rows with no recorded source are never given back:
 *   every reply of a Session that received content before the current
 *   attribution version, until its first write under it marks it `LEGACY`,
 *   and from then on every record not written by a launch verified at its
 *   bind (`verified`; `HistoryRecord` says how a record names its launch, and
 *   one naming none stays out). Records of verified launches are judged by
 *   their Run as above.
 *
 * The person still sees every reply. Null for any other Session.
 */
export type HistoryFilterOptions = {
  lock?: boolean; recipient?: HistoryRecipient;
  /** Runs whose records the caller may return; a scoped Run outside it is left withheld without being judged. */
  candidates?: ReadonlySet<string>;
};

export async function personalHistoryWithheld(
  db: Queryable, session: { spaceId: string; sessionId: string }, options: HistoryFilterOptions = {},
) {
  // Locked, every Provider route the judgement reads is held together once it is judged (`withProviderRouteHold`).
  return options.lock ? withProviderRouteHold(db, () => historyWithheld(db, session, options)) : historyWithheld(db, session, options);
}

async function historyWithheld(
  db: Queryable, session: { spaceId: string; sessionId: string }, options: HistoryFilterOptions,
): Promise<{
  runs: Set<string>; personalRuns: Set<string>; unattributed: "all" | null; verified: Set<string> | null;
  /** Per given-back Run, the Source dependencies its replies carry, judged for `recipient` (`recordHistoryRelease`). */
  personalSources: Map<string, SourceDependencies>; destination: RetrievalEgressDestination | null;
  scopedReleases?: Map<string, NonNullable<Awaited<ReturnType<typeof scopedNoteRelease>>>>;
} | null> {
  const row = (await db.query<{ meta: Meta; user_id: string | null; copied: string[] }>(
    // Read proofs only for the candidate producers below. Large Rooms can
    // carry thousands of copies, none of which belong in the history filter.
    `SELECT metadata_json - ARRAY['scoped_note_dependencies','scoped_note_index','scoped_note_fragments'] AS meta,user_id,
       ARRAY(SELECT jsonb_object_keys(metadata_json->'scoped_note_dependencies')) AS copied
       FROM sessions WHERE id=$1 AND space_id=$2`, [session.sessionId, session.spaceId],
  )).rows[0];
  const scoped = new Set(Object.keys(row?.meta?.scoped_note_runs ?? {}));
  if (row?.meta?.scoped_note_context === true) for (const id of sessionRuns(row.meta)) scoped.add(id);
  if (row?.meta?.wechat_personal === true && scoped.size) {
    // Older automatic account reads also wrote the scoped marker. Prefer
    // their account proof only if there is no separate scoped read or copy.
    const account = await db.query<{run_id:string}>(`SELECT DISTINCT e.run_id FROM run_events e
      WHERE e.space_id=$1 AND e.run_id=ANY($2::varchar[])
        AND e.metadata_json->>'action_id'='personal.account.read' AND e.metadata_json->'automatic_note_recall'='true'
        AND NOT EXISTS (SELECT 1 FROM run_events n WHERE n.space_id=e.space_id AND n.run_id=e.run_id
          AND n.metadata_json->>'action_id'='conversation.notes.read')`,[session.spaceId,[...scoped]]);
    const copied = new Set(row.copied);
    for (const {run_id} of account.rows) {
      if (Object.hasOwn(byRun(row.meta),run_id) && !copied.has(run_id)) scoped.delete(run_id);
    }
  }
  const scopedReleases = new Map<string, NonNullable<Awaited<ReturnType<typeof scopedNoteRelease>>>>();
  if (options.recipient?.runId) {
    // One recipient per call: its gate and each receipt (with the copy it carries) are judged once and
    // shared by every producer citing them. Producers outside `candidates` stay withheld unjudged.
    const memo = scopedReleaseMemo();
    for (const id of [...scoped].sort()) {
      if (options.candidates && !options.candidates.has(id)) continue;
      const release = await scopedNoteRelease(db, {id:options.recipient.runId, space_id:session.spaceId, session_id:session.sessionId}, [id], {
        config:options.recipient.config, lock:options.lock, destination:options.recipient.destination, memo,
      });
      if (!release) continue;
      scoped.delete(id);
      scopedReleases.set(id,release);
    }
  }
  if (row?.meta?.wechat_personal !== true || !row.user_id) {
    return scoped.size || scopedReleases.size ? { runs: scoped, personalRuns: new Set<string>(),
      unattributed: null, verified: null, personalSources: new Map(), destination: null, scopedReleases } : null;
  }
  const runs = scoped;
  const personalRuns = new Set<string>();
  const personalSources = new Map<string, SourceDependencies>();
  const recorded = runSources(row.meta);
  const judged = new Map<string, SourceDependencies | null>();
  let personalPasses: boolean | undefined;
  let destination: RetrievalEgressDestination | null = null;
  const graph = lineageGraph(row.meta);
  let legacyActivity: Promise<Set<string>> | undefined;
  let legacyProjected: Promise<Set<string>> | undefined;
  let legacyRecovery: Promise<Set<string>> | undefined;
  let legacyResearch: Promise<Set<string>> | undefined;
  for (const [runId, spaces] of Object.entries(byRun(row.meta)).sort(([a], [b]) => a.localeCompare(b))) {
    // Not returnable by this call: withheld without being judged.
    if (options.candidates && !options.candidates.has(runId)) { runs.add(runId); continue; }
    // A Run's record in another form cannot say which Spaces its replies drew on.
    if (!idList(spaces)) { runs.add(runId); continue; }
    const ids = stringArray(spaces);
    if (ids.some(id => id !== session.spaceId)) { runs.add(runId); continue; }
    if (!ids.length) continue;
    // Only the Personal Space's own egress setting decides.
    personalPasses ??= !(await sourceVerdict(db, row.user_id, session.spaceId, session.spaceId, options.lock ?? false)).verdict;
    if (!personalPasses) { runs.add(runId); continue; }
    // The Sources the Run's replies carry, recorded with it; a Run recorded without them (before they were
    // kept, malformed or unverifiable) stays out, and so does one whose Sources no longer release to the
    // receiving Run as a read would, each connection at the revision it was released under.
    const entry = recorded[runId];
    const sources = parseSourceDependencies(isRecord(entry) ? entry[session.spaceId] : undefined);
    if (!sources) { runs.add(runId); continue; }
    // A record from before overseen Activity was reduced, whose context any Run of the Session may have fed with an
    // Activity read delivered then (`legacyActivityReadsDelivered`): its replies stay out.
    // Judged by the reply's own lineage (`runLineage`): its Run and every Run whose model content reached it — the
    // receipts of every Run the record names read once, and every reply's lineage judged by one walk of the record.
    if (sources.uncheckedOverseenActivity
      && graph.reaches(runId, await (legacyActivity ??= legacyActivityReadRuns(db, session.spaceId, row.user_id, graph.ids, session.spaceId)), "activity")) {
      runs.add(runId); continue;
    }
    // Nor one whose lineage was given a projected read before it pinned what it gives as now (`PROJECTED_READS`).
    if (graph.reaches(runId, await (legacyProjected ??= legacyProjectedReadRuns(db, session.spaceId, row.user_id, graph.ids, session.spaceId)), "projected_read")) {
      runs.add(runId); continue;
    }
    // Nor one whose lineage was given a recovery notice by an Activity read before it carried its connections, told by
    // each receipt's own Run's pinned roots (`legacyActivityRecoveryRuns`).
    if (graph.reaches(runId, await (legacyRecovery ??= legacyActivityRecoveryRuns(db, session.spaceId, row.user_id, graph.ids, session.spaceId,
      runRootsIn(recorded, session.spaceId))), "activity_recovery")) {
      runs.add(runId); continue;
    }
    // Nor one whose lineage was given a Research output before it was pinned with what it rests on (`legacyResearchRuns`).
    if (graph.reaches(runId, await (legacyResearch ??= legacyResearchRuns(db, session.spaceId, row.user_id, graph.ids, session.spaceId,
      runRootsIn(recorded, session.spaceId))), "research_input")) {
      runs.add(runId); continue;
    }
    let given = sources;
    if (options.recipient) {
      // Judged in full once per distinct recorded set in this call (replies recording the same set share it), so this
      // part grows with the distinct sets, never the replies; no set is skipped, and nothing is kept across calls.
      const key = JSON.stringify(serializeSourceDependencies(sources));
      let held = judged.get(key);
      if (held === undefined) {
        held = await sourceDependenciesHeld(db, session.spaceId, sources, {
          viewerUserId: row.user_id, agentId: options.recipient.agentId, config: options.recipient.config,
          destination: async () => (destination = await options.recipient!.destination(session.spaceId)),
        }, { lock: options.lock ?? false });
        judged.set(key, held);
      }
      if (!held) { runs.add(runId); continue; }
      // What the receiving Run inherits is what this judgement released: a Source attached to a delivered
      // root since is carried at the revision it was released under now (`recordHistoryRelease`).
      given = held;
    }
    personalRuns.add(runId);
    personalSources.set(runId, given);
  }
  return {
    runs,
    personalRuns,
    unattributed: (await sessionContextState(db, row.meta, session)).unattributed || legacyAttribution(row.meta) ? "all" : null,
    verified: row.meta[LEGACY] === true ? new Set(stringArray(row.meta[VERIFIED])) : null,
    personalSources,
    destination, scopedReleases,
  };
}

/**
 * Who history is given back to: the receiving Run's Agent and its launch's
 * destination (`launchDestinationFor`). Without one (a transcript or recent
 * window, assembled outside any release) every reply drawing on the Personal
 * Space is withheld by its caller anyway.
 */
export type HistoryRecipient = {
  runId?: string;
  agentId: string | null; destination: (spaceId: string) => Promise<RetrievalEgressDestination | null>;
  /** The running server's configuration, by which a plugin Role's offer is judged again (`pluginRoleRootGrants`). */
  config?: ServerConfig;
};

export type PersonalHistoryFilter = NonNullable<Awaited<ReturnType<typeof personalHistoryWithheld>>>;

/**
 * `personalHistoryWithheld` for this Run's history tools, in the caller's
 * transaction: the personal Assistant's lock first (`lockPersonalAssistant`),
 * then `active` — whether the launch that asked is still the Run's bound,
 * uncancelled launch, its rows locked so a stop waits for this commit — then
 * the filter, with the Personal Space's egress settings pinned until it
 * commits. Null for any other Session.
 */
export async function personalHistoryWithheldForRun(
  db: Queryable, run: { id: string; space_id: string; session_id: string | null }, active: (db: Queryable) => Promise<boolean>,
  recipient: (db: Queryable) => Promise<HistoryRecipient | null>,
  scope: { candidates?: (db: Queryable) => Promise<ReadonlySet<string>> } = {},
) {
  if (!run.session_id) return null;
  const owner = (await db.query<{ user_id: string | null; personal: boolean }>(
    "SELECT user_id, COALESCE(metadata_json->'wechat_personal'='true'::jsonb OR metadata_json->'scoped_note_context'='true'::jsonb OR metadata_json ? 'scoped_note_runs',false) AS personal FROM sessions WHERE id=$1 AND space_id=$2",
    [run.session_id, run.space_id],
  )).rows[0];
  if (!owner?.personal) return null;
  if (owner.user_id) await lockPersonalAssistant(db, owner.user_id);
  await lockNoteAudienceRows(db, run);
  await lockScopedNoteSession(db, run);
  if (!await active(db)) throw new HttpError(403, "This conversation's history may be read only by its Run's current launch.");
  // Without a recipient whose destination can be judged, nothing drawing on a Source is given back.
  const to = await recipient(db) ?? { agentId: null, destination: async () => null };
  const candidates = scope.candidates ? await scope.candidates(db) : undefined;
  return personalHistoryWithheld(db, { spaceId: run.space_id, sessionId: run.session_id },
    { lock: true, recipient: to, candidates });
}

/**
 * After history of `filter` reached this Run's model: when a released reply
 * drew on the Personal Space, that Space becomes a source of this Run and of
 * the retained context, with the Source dependencies those replies carry
 * (released now to this launch's destination), so a later revocation —
 * of the Space or of any of those Sources — retires this session and keeps
 * this Run's own replies out of history too.
 */
export async function recordHistoryRelease(
  db: Queryable, filter: PersonalHistoryFilter, run: { id: string; space_id: string; session_id: string | null }, releasedRunIds: Iterable<string | null>,
) {
  if (!run.session_id) return;
  const released = new Set(releasedRunIds);
  const copies = [];
  for (const id of released) {
    if (!id || filter.runs.has(id)) continue;
    const scoped = filter.scopedReleases?.get(id);
    if (scoped) copies.push(scoped);
  }
  await recordScopedRelease(db,run,...copies);
  let carried: SourceDependencies | null | undefined;
  for (const runId of released) {
    if (!runId || !filter.personalRuns.has(runId)) continue;
    const sources = filter.personalSources.get(runId) ?? null;
    carried = carried === undefined ? sources : carried && sources && mergeSourceDependencies(carried, sources);
  }
  if (carried === undefined) return;
  // Each given-back Run was judged at its connections' current revisions, so they agree; were they not
  // (`null`), the Space is recorded unverifiable and nothing built on it is continued or given back.
  const sourced = !!carried && Object.keys(carried.connections).length > 0;
  await recordModelContextSources(db, { sessionId: run.session_id, runId: run.id }, [run.space_id], new Map(), new Map([[run.space_id,
    carried && { ...carried, destinations: sourced && filter.destination ? [filter.destination] : [] }]]),
  [...released].filter((id): id is string => !!id && filter.personalRuns.has(id)));
}

/**
 * Who wrote a non-person record: `runId` its Run; for an Agent event the
 * launch nonce that wrote it (`host_thread_events.launch_id`), for a reply its
 * producing launch as the opaque `output_ref` the finalizer saves on it
 * (`messageOutputRef`). Null when the record names none.
 */
export type HistoryRecord = { runId: string | null; launchId?: string | null; outputRef?: string | null };

/** The `output_ref` digests of the verified launches, the form a reply names its launch in. */
export function verifiedOutputRefs(filter: PersonalHistoryFilter): string[] | null {
  return filter.verified ? [...filter.verified].map(outputRef).sort() : null;
}

/** Whether a non-person record stays out of the model's history under `filter`. */
export function historyRecordWithheld(filter: PersonalHistoryFilter, record: HistoryRecord): boolean {
  const { runId, launchId, outputRef: ref } = record;
  const verified = !!filter.verified && ((!!launchId && filter.verified.has(launchId))
    || (!!ref && [...filter.verified].some(launch => outputRef(launch) === ref)));
  return (!!runId && filter.runs.has(runId)) || filter.unattributed === "all" || (!!filter.verified && !verified);
}

/** The producing launch's digest a reply's metadata names (`output_ref`), or null. */
export function messageOutputRef(metadata: unknown): string | null {
  const value = isRecord(metadata) ? metadata.output_ref : undefined;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Whether `filter` leaves anything out: a transcript or recent window under it uses no checkpoint. */
export function historyFilterActive(filter: PersonalHistoryFilter): boolean {
  return filter.runs.size > 0 || filter.personalRuns.size > 0 || filter.unattributed !== null || filter.verified !== null;
}
