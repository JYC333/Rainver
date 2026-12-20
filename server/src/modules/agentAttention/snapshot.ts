import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { AgentAttentionQuerySchema, type AgentAttentionNotice, type AgentAttentionPage, type AgentAttentionQuery, type AgentWorkItem } from "@rainver/protocol";
import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { AgentAttentionRepository, subjectId } from "./repository.js";
import { loadWorkSummary, saveWorkSummary } from "./workSummary.js";
import { refreshProgress, type AttentionFacts } from "./progress.js";
import { projectWorks, sessionDetached } from "./readModel.js";
import { attentionWorkspaceWait, runTurnState } from "../runs/index.js";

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
 * Conversation attribution is also opt-in for strict legacy clients.
 */
export const framePage = (page: AgentAttentionPage, readingReceipts = false): AgentAttentionPage => ({
  ...page,
  items: page.items.map(item => ({ ...item, runs: item.runs.map(({ status_version: _version, ...run }) => run),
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
async function buildSnapshot(repository: AgentAttentionRepository, userId: string, baseline: string, now: string,
  facts: AttentionFacts, progress?: Parameters<typeof projectWorks>[0]["progress"]) {
  // These waits come from the live host registry and can change without a database write.
  const running = facts.runs.filter(run => run.status === 'running').map(run => [run.id, attentionWorkspaceWait(run.id)] as const);
  const works = projectWorks({ userId, baseline, ...facts, currentList: true, progress });
  const messageRuns = new Map(facts.runs.filter(run => run.message_id).map(run => [run.message_id, run]));
  const runs = new Map(facts.runs.map(run => [run.id, run]));
  const result = await repository.pageWithSignals(works, defaultQuery, now);
  const signals = new Map<string, { notice: AgentAttentionNotice; mine: boolean }>();
  for (const item of works) {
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
      signals.set(key, { notice: { key, kind, work_key: item.work_key }, mine: item.mine });
    }
  }
  // Also detects all_visible permission/status changes outside the personal window.
  const snapshot = { page: result.page, unread_count: result.unread_count, version: digest([works.map(workVersion), result.eligible_keys]), signals };
  // A read result can age out of the 24-hour window, or a pending proposal can expire, without a write.
  const readAt = Date.parse(now);
  let validUntil = Infinity;
  for (const work of works) {
    const deadline = Date.parse(work.last_activity_at) + 24 * 60 * 60 * 1000;
    if (deadline >= readAt) validUntil = Math.min(validUntil, deadline);
  }
  for (const extra of facts.extras) {
    if (extra.expires_at) validUntil = Math.min(validUntil, Date.parse(extra.expires_at));
  }
  // A current filter can only narrow the all-visible retention window.
  // History still projects from the complete facts when explicitly requested.
  const visible = new Set(result.visible_keys);
  return { snapshot, validUntil, running, facts, byWork: new Map(works.map(work => [work.work_key, work])),
    works: works.filter(work => visible.has(work.work_key)) };
}

export type AttentionSnapshot = Awaited<ReturnType<typeof buildSnapshot>>['snapshot'];
type CachedSnapshot = Omit<Awaited<ReturnType<typeof buildSnapshot>>, "facts" | "byWork"> & {
  key: string; viewer: string; revision: string; decisions: string | null; readAt: bigint;
  facts?: AttentionFacts;
  byWork?: ReadonlyMap<string, AgentWorkItem>;
};
export interface AttentionSnapshotCache {
  current?: CachedSnapshot;
  pending?: Map<string, Promise<CachedSnapshot>>;
}

/** Active tabs for one viewer share a result only after a fresh transaction verifies all durable input revisions. */
const active = new WeakMap<Queryable, Map<string, { cache: AttentionSnapshotCache; readers: number }>>();
export function acquireAttentionSnapshotCache(pool: Queryable, userId: string) {
  const readers = active.get(pool) ?? new Map<string, { cache: AttentionSnapshotCache; readers: number }>();
  active.set(pool, readers);
  const entry = readers.get(userId) ?? { cache: {}, readers: 0 };
  readers.set(userId, entry);
  entry.readers++;
  return { cache: entry.cache, release() { if (--entry.readers === 0) readers.delete(userId); } };
}

async function readProjection(pool: Queryable, userId: string, baseline: string, cache: AttentionSnapshotCache, history = false) {
  const result = await withQueryableTransaction(pool, async db => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    const { rows: [head] } = await db.query<{ revision: string; decisions: string | null; clock_us: string }>(
      `SELECT ${viewerRevisionSql} AS revision,
       (SELECT jsonb_agg(jsonb_build_array(backend_slot,transaction_id) ORDER BY backend_slot)::text
          FROM public.agent_attention_source_revisions WHERE scope_key='user:' || $1::text) AS decisions,
       (extract(epoch FROM transaction_timestamp()) * 1000000)::bigint::text AS clock_us`, [userId]);
    const readAt = BigInt(head!.clock_us);
    const nowMs = Number(readAt / 1000n);
    const now = new Date(nowMs).toISOString();
    const { revision, decisions } = head!;
    const viewer = JSON.stringify([userId, baseline]);
    const key = digest([viewer, revision, decisions]);
    const stamp = { key, viewer, revision, decisions, readAt };
    const current = cache.current;
    function valid(entry: CachedSnapshot | undefined): entry is CachedSnapshot {
      return entry?.key === key && entry.readAt <= readAt && nowMs < entry.validUntil
        && (!history || !!entry.facts)
        && entry.running.every(([id, waiting]) => attentionWorkspaceWait(id) === waiting);
    }
    if (valid(current)) return { projection: current, now };
    const pending = cache.pending ??= new Map();
    const inFlight = pending.get(key);
    if (inFlight) {
      const joined = await inFlight;
      if (valid(joined)) return { projection: joined, now };
    }
    const repository = new AgentAttentionRepository(db);
    // Only an independently owned pool transaction may populate the durable
    // summary. A caller-owned transaction may still have uncommitted changes.
    const owned = pool !== db;
    async function project(): Promise<CachedSnapshot> {
      if (owned && !history && !current) {
        const summary = await loadWorkSummary(db, userId, key, readAt);
        if (summary && summary.running.every(([id, waiting]) => attentionWorkspaceWait(id) === waiting)) {
          const { works, running, validUntil, ...snapshot } = summary;
          const page = await repository.page(works, defaultQuery, now);
          return { ...stamp, works, running, validUntil, snapshot: { ...snapshot, page } };
        }
      }
      let facts: AttentionFacts | undefined;
      let progress: Parameters<typeof projectWorks>[0]["progress"];
      if (current?.facts && current.viewer === viewer && current.readAt <= readAt && nowMs < current.validUntil) {
        facts = current.revision === revision ? current.facts
          : await refreshProgress(repository, userId, current.facts, current.revision, revision);
        if (facts && current.decisions !== decisions) {
          facts = { ...facts, reads: await repository.readStatesForRuns(userId, undefined, facts.runs) };
        } else if (facts && current.byWork) {
          // A narrow refresh replaces Run facts in place in the same order.
          const prior = current.facts.runs;
          const changed = new Set<string>();
          facts.runs.forEach((run, i) => { if (run !== prior[i]) changed.add(run.id); });
          for (const [id, waiting] of current.running) {
            if (attentionWorkspaceWait(id) !== waiting) changed.add(id);
          }
          progress = { previous: current.byWork, changed };
        }
      }
      return { ...stamp, ...await buildSnapshot(repository, userId, baseline, now, facts ?? await repository.facts(userId), progress) };
    }
    const build = project();
    pending.set(key, build);
    try {
      const projection = await build;
      if (!cache.current || cache.current.readAt <= readAt) cache.current = projection;
      return { projection, now, persist: owned && !!projection.facts };
    } finally {
      if (pending.get(key) === build) pending.delete(key);
    }
  });
  if (result.persist) {
    // This is a disposable accelerator. A failed write never authorizes a
    // different revision and must not turn an authorized read into an error.
    try { await saveWorkSummary(pool, userId, result.projection); }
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

/** HTTP reads use the same authorized facts as the stream. Pagination is a
 * pure ordering query over the pinned candidates and the same database clock. */
export async function readAttentionPage(pool: Queryable, userId: string, query: AgentAttentionQuery): Promise<AgentAttentionPage> {
  const reader = acquireAttentionSnapshotCache(pool, userId);
  try {
    const baseline = await attentionBaseline(pool, userId);
    const { projection, now } = await readProjection(pool, userId, baseline, reader.cache, query.view === "history");
    if (isDeepStrictEqual(query, defaultQuery)) return { ...projection.snapshot.page, as_of: now };
    const works = query.view === 'current' ? projection.works
      : projectWorks({ userId, baseline, ...projection.facts! });
    return new AgentAttentionRepository(pool).page(works, query, now);
  } finally {
    reader.release();
  }
}
