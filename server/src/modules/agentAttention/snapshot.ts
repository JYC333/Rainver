import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { AgentAttentionQuerySchema, ATTENTION_OUTLINE_LIMIT, ATTENTION_RETENTION_HOURS, namedConversations, type AgentAttentionNotice, type AgentAttentionPage, type AgentAttentionQuery, type AgentWorkItem, type ConversationStatus, type ConversationStatusPage } from "@rainver/protocol";
import { independentPoolOrNull, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { AgentAttentionRepository } from "./repository.js";
import { subjectId } from "./subjectIdentity.js";
import { loadWorkSummary, saveWorkSummary } from "./workSummary.js";
import { refreshProgress, type AttentionFacts } from "./progress.js";
import { outlineWork, projectConversations, projectWorks, sessionDetached, workRules, type WorkProjections } from "./readModel.js";
import { conversationActivities } from "./conversationStatus.js";
import { attentionWorkspaceWait, runTurnState } from "../runs/index.js";
import { acquireAttentionSnapshotCache } from "./viewerProjections.js";

// Include every current membership even if it has no revision row. Joining or leaving a Space
// therefore changes the key in precisely the same database snapshot as the visibility predicates.
const viewerRevisionSql = `(SELECT jsonb_agg(jsonb_build_array(scope.key, mark.backend_slot, mark.transaction_id,
    mark.previous_transaction_id, mark.changed_run_id)
  ORDER BY scope.key, mark.backend_slot)::text
  FROM (SELECT 'global' AS key UNION ALL SELECT 'space:' || space_id FROM public.space_memberships
          WHERE user_id=$1 AND status='active') scope
  LEFT JOIN public.agent_attention_source_revisions mark ON mark.scope_key=scope.key)`;

/**
 * Frames (the stream and its `/snapshot` fallback) omit each Run's
 * `status_version`: clients released before it validate frames strictly and
 * would reject the whole frame. Plain HTTP reads (list, item) carry it.
 * Conversation attribution and statuses, work activity and active conversations are opt-in for the same reason;
 * the statuses also in a list (`routes.ts`).
 */
export interface FrameFields { readingReceipts?: boolean; activity?: boolean; unreadPrompt?: boolean; conversations?: boolean }
export const framePage = ({ conversations: statuses, ...page }: AgentAttentionPage,
  { readingReceipts = false, activity = false, unreadPrompt = false, conversations = false }: FrameFields = {}): AgentAttentionPage => ({
  ...page,
  ...(conversations ? { conversations: statuses } : {}),
  items: page.items.map(({ activity: workActivity, active_session_ids: activeSessions, ...item }) => ({ ...item, ...(activity ? { activity: workActivity } : {}),
    ...(unreadPrompt ? { active_session_ids: activeSessions } : {}), runs: item.runs.map(({ status_version: _version, ...run }) => run),
    read_states: readingReceipts ? item.read_states : item.read_states.map(({ conversation_session_id: _session, ...state }) => state) })),
});

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Same authorized complete candidates and retention query as list; no Turn bodies.
 * `signals` holds every announceable source revision of every authorized work,
 * independent of the retention window, keyed by the revision alone: a work
 * re-entering the personal window, changing identity, becoming the viewer's or
 * being marked unread therefore keeps the keys it already had. The stream
 * announces only new keys of the viewer's own (`mine`) works.
 */
export const attentionBaseline = (pool: Queryable, userId: string) => new AgentAttentionRepository(pool).baseline(userId);
const defaultQuery = AgentAttentionQuerySchema.parse({});
/** The works a query selects, whichever part of them it asks for. */
const selection = ({ cursor: _cursor, limit: _limit, ...filter }: AgentAttentionQuery) => filter;
// A progress-only refresh keeps unchanged work objects immutable, including
// their child arrays. Hash each complete work once, even outside the window.
const versions = new WeakMap<AgentWorkItem, string>();
function workVersion(item: AgentWorkItem) {
  const existing = versions.get(item);
  if (existing) return existing;
  const version = digest(item);
  versions.set(item, version);
  return version;
}
const statusesByKey = new WeakMap<readonly ConversationStatus[], ReadonlyMap<string, ConversationStatus>>();
/** The page with what the same projection says of every conversation its works name. */
function withConversations(page: AgentAttentionPage, statuses: readonly ConversationStatus[]): AgentAttentionPage {
  let byKey = statusesByKey.get(statuses);
  if (!byKey) statusesByKey.set(statuses, byKey = new Map(statuses.map(status => [`${status.space_id}:${status.session_id}`, status])));
  return { ...page, conversations: namedConversations(page.items).flatMap(({ space_id, session_id }) => byKey.get(`${space_id}:${session_id}`) ?? []) };
}
type Signal = { key: string; notice: AgentAttentionNotice; mine: boolean };
/** Read from a work and its own Runs only, so a work kept between builds keeps its signals. */
const signalsByWork = new WeakMap<AgentWorkItem, Signal[]>();
async function buildSnapshot(repository: AgentAttentionRepository, userId: string, baseline: string, now: string,
  facts: AttentionFacts, previous?: WorkProjections) {
  // These waits come from the live host registry and can change without a database write.
  const running = facts.runs.filter(run => run.status === 'running').map(run => [run.id, attentionWorkspaceWait(run.id)] as const);
  const projections: WorkProjections = new Map();
  const rules = workRules({ userId, ...facts });
  const activities = conversationActivities({ ...facts, rules });
  const works = projectWorks({ userId, baseline, ...facts, rules, activities, currentList: true, memo: { previous, next: projections } });
  const conversations = projectConversations({ userId, works, runs: facts.runs, activities, integrations: facts.integrations });
  let messageRuns: Map<string | null, AttentionFacts["runs"][number]> | undefined;
  const runs = new Map(facts.runs.map(run => [run.id, run]));
  const result = await repository.pageWithSignals(works, defaultQuery, now);
  const signalsOf = (item: AgentWorkItem) => {
    const signals: Signal[] = [];
    messageRuns ??= new Map(facts.runs.filter(run => run.message_id).map(run => [run.message_id, run]));
    const answers = new Set<string>();
    const decisions = new Set<string>();
    for (const reason of item.reasons) {
      if (!('responsible' in reason) || reason.responsible.kind !== 'user' || reason.responsible.id !== userId) continue;
      switch (reason.kind) {
        case 'awaiting_answer': answers.add(reason.message_id); break;
        case 'authorization': if (reason.authorization_request_id) decisions.add(`authorization:${reason.authorization_request_id}`); break;
        case 'run_decision': decisions.add(`run_decision:${reason.run_id}`); break;
        case 'task': decisions.add(`task:${reason.task_id}`); break;
        case 'task_merge': decisions.add(`task_merge:${reason.merge_id}`); break;
        case 'proposal': decisions.add(`proposal:${reason.proposal_id}`); break;
      }
    }
    for (const state of item.read_states) {
      const subject = state.subject;
      let kind: AgentAttentionNotice['kind'] | undefined;
      if (subject.kind === 'message') {
        if (answers.has(subject.message_id)) kind = 'answer';
        else {
          const run = messageRuns.get(subject.message_id);
          if (run?.workspace_merge_outcome) {
            kind = run.workspace_merge_outcome === 'integrated' || run.workspace_merge_outcome === 'no_changes' ? 'finished' : 'failed';
          } else if (run && !run.question_open && !(run.delegation_id && run.parent_run_id)) {
            const turn = runTurnState(run.status, run.chat_completed, run.is_chat_turn);
            if (turn === 'failed') kind = 'failed';
            else if (turn === 'done') kind = 'finished';
          }
        }
      } else if (decisions.has(`${subject.kind}:${subjectId(subject)}`)) kind = 'decision';
      else if (subject.kind === 'run_result') {
        const source = runs.get(subject.run_id);
        // Delegation results are execution history. The owning Run
        // announces completion after the handoff.
        if (source && (sessionDetached(source) || (source.delegation_id && source.parent_run_id))) continue;
        kind = source && ['failed', 'cancelled', 'orphaned'].includes(source.status) ? 'failed' : 'finished';
      }
      if (!kind) continue;
      // Classification can change when a question is answered without a new source revision.
      const key = digest(subject);
      signals.push({ key, notice: { key, kind, work_key: item.work_key }, mine: item.mine });
    }
    return signals;
  };
  const signals = new Map<string, { notice: AgentAttentionNotice; mine: boolean }>();
  for (const item of works) {
    let own = signalsByWork.get(item);
    if (!own) signalsByWork.set(item, own = signalsOf(item));
    for (const { key, notice, mine } of own) signals.set(key, { notice, mine });
  }
  // Also detects all_visible permission/status changes outside the personal window, a work of
  // anybody's entering or ageing out of either window without a write, and every
  // conversation status, including activity of a Run the viewer cannot read: this version is
  // what tells a client to read statuses again. The unread versions a status names are those of its works, covered above.
  const states = conversations.map(({ unread_states: _versions, ...status }) => status);
  const snapshot = { page: withConversations(result.page, conversations), unread_count: result.unread_count, version: digest([works.map(workVersion), result.eligible_keys, result.visible_keys, states]), signals };
  // A read result can age out of the 24-hour window, or a pending proposal can expire, without a write.
  const readAt = Date.parse(now);
  let validUntil = Infinity;
  for (const work of works) {
    const deadline = Date.parse(work.last_activity_at) + ATTENTION_RETENTION_HOURS * 60 * 60 * 1000;
    if (deadline >= readAt) validUntil = Math.min(validUntil, deadline);
  }
  for (const extra of facts.extras) {
    if (extra.expires_at) validUntil = Math.min(validUntil, Date.parse(extra.expires_at));
  }
  // A current filter can only narrow the all-visible retention window.
  // History still projects from the complete facts when explicitly requested.
  const visible = new Set(result.visible_keys);
  return { snapshot, conversations, validUntil, running, facts, projections,
    works: works.filter(work => visible.has(work.work_key)) };
}

export type AttentionSnapshot = Awaited<ReturnType<typeof buildSnapshot>>['snapshot'];
type CachedSnapshot = Omit<Awaited<ReturnType<typeof buildSnapshot>>, "facts" | "projections"> & {
  key: string; viewer: string; revision: string; decisions: string | null; readAt: bigint;
  facts?: AttentionFacts;
  projections?: WorkProjections;
  /** Restored from the durable summary, of this size: it answers its own revision, but has no `facts` for a refresh or history to start from. */
  restoredBytes?: number;
};
export interface AttentionSnapshotCache {
  current?: CachedSnapshot;
  pending?: Map<string, Promise<CachedSnapshot>>;
  /** The projection last offered to the durable summary, and when (epoch ms). */
  stored?: { key: string; at: number };
  /** The read of the viewer's latest turn (`readAttentionTurn`). It goes with the last reader (`viewerProjections`). */
  turn?: { number: number; baseline: string; read: Promise<AttentionSnapshot> };
}

/** The durable summary only helps a viewer with no live projection. While one is
 * live, rewriting the whole compressed row for every step would cost more than
 * the refresh; a later poll stores the projection that lasted. */
const summaryIntervalMs = 30_000;

/** A reader that keeps finding a newer revision under construction eventually builds its own. */
const maxBuildWaits = 3;

/** Every durable input of the viewer's projection by its revision, with the database's clock, as one statement sees them. */
async function readHead(db: Queryable, userId: string, baseline: string) {
  const { rows: [head] } = await db.query<{ revision: string; decisions: string | null; clock_us: string }>(
    `SELECT ${viewerRevisionSql} AS revision,
     (SELECT jsonb_agg(jsonb_build_array(backend_slot,transaction_id) ORDER BY backend_slot)::text
        FROM public.agent_attention_source_revisions WHERE scope_key='user:' || $1::text) AS decisions,
     (extract(epoch FROM transaction_timestamp()) * 1000000)::bigint::text AS clock_us`, [userId]);
  const { revision, decisions } = head!;
  const readAt = BigInt(head!.clock_us), nowMs = Number(readAt / 1000n);
  const viewer = JSON.stringify([userId, baseline]);
  return { key: digest([viewer, revision, decisions]), viewer, revision, decisions, readAt, nowMs, now: new Date(nowMs).toISOString() };
}
/** Whether a projection is still what the viewer may see at `head`. */
const stands = (entry: CachedSnapshot | undefined, head: Awaited<ReturnType<typeof readHead>>, history: boolean): entry is CachedSnapshot =>
  entry?.key === head.key && entry.readAt <= head.readAt && head.nowMs < entry.validUntil
    && (!history || !!entry.facts)
    && entry.running.every(([id, waiting]) => attentionWorkspaceWait(id) === waiting);

/**
 * Validates, joins or builds the viewer's projection. A reader joining another
 * reader's build never holds a connection while it waits: it ends its own
 * transaction first, then re-reads membership, revisions, clock and live
 * workspace waits in a new one before using anything. A transaction supplied by
 * the caller cannot be ended here, so its reader waits inside that snapshot.
 */
async function readProjection(pool: Queryable, userId: string, baseline: string, cache: AttentionSnapshotCache, history = false) {
  /** An unchanged poll is one statement: what is held needs no transaction to be checked. */
  const held = async () => {
    if (!cache.current || !independentPoolOrNull(pool)) return undefined;
    const head = await readHead(pool, userId, baseline), projection = cache.current;
    return stands(projection, head, history) ? { projection, now: head.now, owned: true } : undefined;
  };
  const attempt = (mayWait: boolean) => withQueryableTransaction(pool, async (db): Promise<
    { projection: CachedSnapshot; now: string; owned: boolean } | { building: Promise<CachedSnapshot> }> => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    const head = await readHead(db, userId, baseline);
    const { key, viewer, revision, decisions, readAt, nowMs, now } = head;
    const stamp = { key, viewer, revision, decisions, readAt };
    const current = cache.current;
    const valid = (entry: CachedSnapshot | undefined) => stands(entry, head, history);
    // Only an independently owned pool transaction may end before its reader
    // is done, or populate the durable summary. A caller-owned transaction may
    // still have uncommitted changes.
    const owned = pool !== db;
    if (valid(current)) return { projection: current, now, owned };
    const pending = cache.pending ??= new Map();
    const inFlight = pending.get(key);
    if (inFlight && owned) {
      if (mayWait) return { building: inFlight };
    } else if (inFlight) {
      const joined = await inFlight;
      if (valid(joined)) return { projection: joined, now, owned };
    }
    const repository = new AgentAttentionRepository(db);
    async function project(): Promise<CachedSnapshot> {
      if (owned && !history && !current?.facts) {
        const summary = await loadWorkSummary(db, userId, key, readAt);
        if (summary && summary.running.every(([id, waiting]) => attentionWorkspaceWait(id) === waiting)) {
          const { works, conversations, running, validUntil, bytes: restoredBytes, ...snapshot } = summary;
          const page = withConversations(await repository.page(works, defaultQuery, now), conversations);
          return { ...stamp, works, conversations, running, validUntil, restoredBytes, snapshot: { ...snapshot, page } };
        }
      }
      let facts: AttentionFacts | undefined;
      if (current?.facts && current.viewer === viewer && current.readAt <= readAt && nowMs < current.validUntil) {
        facts = current.revision === revision ? current.facts
          : await refreshProgress(repository, userId, current.facts, current.revision, revision);
        if (facts && current.decisions !== decisions) facts = { ...facts, reads: await repository.readStatesForRuns(userId, undefined, facts.runs) };
      }
      const prior = current?.viewer === viewer ? current : undefined;
      return { ...stamp, ...await buildSnapshot(repository, userId, baseline, now,
        facts ?? await repository.facts(userId, undefined, "display", { previousRuns: prior?.facts?.runs }), prior?.projections) };
    }
    const build = project();
    pending.set(key, build);
    try {
      const projection = await build;
      if (!cache.current || cache.current.readAt <= readAt) cache.current = projection;
      return { projection, now, owned };
    } finally {
      if (pending.get(key) === build) pending.delete(key);
    }
  });
  let result = await held();
  for (let waits = 0; !result; waits++) {
    const next = await attempt(waits < maxBuildWaits);
    if (!("building" in next)) result = next;
    // A failed build belongs to its own reader; this one starts over.
    else await next.building.catch(() => undefined);
  }
  const { projection, owned } = result;
  if (owned && projection.facts && cache.stored?.key !== projection.key
    && Date.now() - (cache.stored?.at ?? -Infinity) >= summaryIntervalMs) {
    cache.stored = { key: projection.key, at: Date.now() };
    // This is a disposable accelerator. A failed write never authorizes a
    // different revision and must not turn an authorized read into an error.
    try { await saveWorkSummary(pool, userId, projection); }
    catch { /* A subsequent cache miss rebuilds from live sources. */ }
  }
  return result;
}

export async function readAttentionSnapshot(pool: Queryable, userId: string, enabledAt?: string, cache?: AttentionSnapshotCache): Promise<AttentionSnapshot> {
  const reader = cache ? undefined : acquireAttentionSnapshotCache(pool, userId);
  try {
    const baseline = enabledAt ?? await attentionBaseline(pool, userId);
    const { projection: { snapshot }, now } = await readProjection(pool, userId, baseline, cache ?? reader!.cache);
    return { ...snapshot, page: { ...snapshot.page, as_of: now } };
  } finally {
    reader?.release();
  }
}

/** One read answers every connection of the viewer that waited for the same turn; it began with that turn, never before. */
export function readAttentionTurn(pool: Queryable, userId: string, baseline: string, cache: AttentionSnapshotCache, number: number): Promise<AttentionSnapshot> {
  if (cache.turn?.baseline !== baseline || cache.turn.number < number) cache.turn = { number, baseline, read: readAttentionSnapshot(pool, userId, baseline, cache) };
  return cache.turn.read;
}

/** HTTP reads use the same authorized facts as the stream. Pagination is a
 * pure ordering query over the pinned candidates and the same database clock.
 * `outline`: the current works as outlines, a whole window in as few pages as it takes. */
export async function readAttentionPage(pool: Queryable, userId: string, query: AgentAttentionQuery, outline = false): Promise<AgentAttentionPage> {
  const reader = acquireAttentionSnapshotCache(pool, userId);
  try {
    const baseline = await attentionBaseline(pool, userId);
    const { projection, now } = await readProjection(pool, userId, baseline, reader.cache, query.view === "history");
    const repository = new AgentAttentionRepository(pool);
    if (outline && query.view === 'current') {
      return withConversations(await repository.page(projection.works, { ...query, limit: ATTENTION_OUTLINE_LIMIT }, now, item => outlineWork(item, now)), projection.conversations);
    }
    // Every page of the works the stream counts says what a frame of this same projection would.
    const { version, unread_count } = projection.snapshot;
    const counted = isDeepStrictEqual(selection(query), selection(defaultQuery)) ? { version, unread_count } : {};
    if (isDeepStrictEqual(query, defaultQuery)) return { ...projection.snapshot.page, ...counted, as_of: now };
    const works = query.view === 'current' ? projection.works
      : projectWorks({ userId, baseline, ...projection.facts! });
    return { ...withConversations(await repository.page(works, query, now), projection.conversations), ...counted };
  } finally {
    reader.release();
  }
}

/**
 * The named conversations' statuses, from the projection the stream announces:
 * no second rule, query or access decision. A conversation that is not
 * readable, unknown or has nothing to show is simply absent.
 */
export async function readConversationStatuses(pool: Queryable, userId: string,
  targets: readonly { space_id: string; session_id: string }[]): Promise<ConversationStatusPage> {
  const reader = acquireAttentionSnapshotCache(pool, userId);
  try {
    const baseline = await attentionBaseline(pool, userId);
    const { projection, now } = await readProjection(pool, userId, baseline, reader.cache);
    const wanted = new Set(targets.map(target => JSON.stringify([target.space_id, target.session_id])));
    return { as_of: now, version: projection.snapshot.version, items: projection.conversations.filter(status => wanted.has(JSON.stringify([status.space_id, status.session_id]))) };
  } finally {
    reader.release();
  }
}
