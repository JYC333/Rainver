import type {
  CreateSafety,
  RetrievalBriefResponse,
  RetrievalCreateSafetyResponse,
  RetrievalExplainResponse,
  RetrievalObjectType,
  RetrievalRuntimeRankingConfig,
  RetrievalSearchResponse,
  RetrievalSearchResult,
} from "@rainver/protocol";
import { escapeLikePattern, independentPoolOrNull, withQueryableTransaction, withReadSnapshot, type Queryable } from "../routeUtils/common.js";
import { normalizeAlias, tokenizeSimple } from "./normalize.js";
import { normalizeTextForSearch } from "./normalize.js";
import { toVectorLiteral } from "./embeddingStore.js";
import { RetrievalFeedbackService } from "./feedback.js";
import { applyRankingSignals, newRankingTelemetry, type RankingSignalConfig } from "./ranking.js";
import { classifyIntent, rankingConfigForIntent } from "./intent.js";
import { parseRelationalIntent, type RelationalIntent } from "./relationalIntent.js";
import {
  applyAdaptiveReturn,
  armFetchLimit,
  boundRerankTexts,
  buildItems,
  candidateKey,
  clamp,
  collectVisibleCandidates,
  evidenceForAlias,
  fuseCandidates,
  maxPoolPerObject,
  pickGraphSeeds,
  scoreBucket,
  ANN_HALFVEC_DIMENSIONS,
  GRAPH_MAX_HOPS,
  resultFromCandidate,
  similarityFromDistance,
} from "./searchInternals.js";
import {
  applyRerank,
  rerankWindowSize,
  DEFAULT_RERANK_CONFIG,
  type Reranker,
  type RerankCandidate,
  type RerankConfig,
  type RerankScore,
} from "./reranker.js";
import { mergeRewriteVariants, type QueryRewriter } from "./queryRewrite.js";
import { ALLOW_ALL_EGRESS, type RetrievalEgressPolicy } from "./egress/egressPolicy.js";
import {
  assembleBrief,
  buildBriefCandidates,
  DEFAULT_SYNTHESIS_CONFIG,
  type SynthesisConfig,
  type SynthesisResult,
  type Synthesizer,
} from "./synthesis.js";
import {
  loadSourcePolicySnapshots,
  loadViewerSpaceRole,
  sourceConnectionIdsFromJson,
  sourceEgressPoliciesForSnapshots,
  sourcePolicyAllowsRead,
} from "./sourcePolicy.js";
import type { RetrievalRegistry } from "./registry.js";
import type { ReleaseGroup } from "./releaseClosure.js";
import {
  ContentAccessAuditService,
  contentResourceTypeForRetrievalObject,
} from "../contentAccess/audit.js";
import type {
  QueryEmbedder,
  RetrievalSearchMode,
  RetrievalTrace,
  RevalidatedObject,
  ScoredCandidate,
  SearchCandidate,
} from "./types.js";

interface SearchInput {
  spaceId: string;
  viewerUserId: string;
  objectTypes?: RetrievalObjectType[];
  objectProfiles?: string[];
  query: string;
  maxResults?: number;
  includeTrace?: boolean;
  feedbackSurface?: string;
  /**
   * Search-mode tier; defaults to `hybrid`. Selects which arms run and whether
   * the LLM rerank stage runs (only in `hybrid_rerank`). It is the primary
   * compute/token budget lever (`exact` cheapest → `hybrid_rerank` most).
   */
  mode?: RetrievalSearchMode;
  /**
   * Opt in to the pre-recall LLM query rewriter. Defaults to off, ignored in
   * `exact` mode, and a no-op when no rewriter is injected.
   */
  rewrite?: boolean;
  /**
   * Reuse the per-process query-embedding cache for the vector arm (default
   * true). `false` forces a fresh embedding.
   */
  useCache?: boolean;
  /** Managed-run agent id. Source connection consent may restrict agent access. */
  agentId?: string | null;
  /** The Agent's Run: with `agentId`, returned reads of the person's own content are attributed to it (ADR 0030). */
  runId?: string | null;
  /** The policy action the Agent's read was admitted as (with `agentId` and `runId`). */
  actionId?: string | null;
  /**
   * Opt in to conservative adaptive return: trim the visible tail at a
   * sharp score cliff so a precise answer is not padded with weak results. Never
   * grows the set; defaults off (the caller/surface opts in).
   */
  adaptiveReturn?: boolean;
  /** Runtime ranking mechanics that have passed calibration and are active for the space. */
  rankingConfig?: RetrievalRuntimeRankingConfig;
  /** Internal audit classification for callers that reuse search as a read subroutine. */
  auditAccessType?: string;
  auditReason?: string;
  /** Internal: caller will audit a stricter post-filtered subset. */
  skipAudit?: boolean;
  /**
   * Internal: a caller's candidate scope (an isolated Project, allowed or
   * excluded refs). Applied before ranking and result truncation and at every
   * graph hop; the caller still re-checks what it delivers.
   */
  candidateScope?: RetrievalCandidateScope;
}

/** Which candidates a caller's scope admits, as `type:id` keys. */
export interface RetrievalCandidateScope {
  admits(candidates: readonly { objectType: RetrievalObjectType; objectId: string }[]): Promise<ReadonlySet<string>>;
  /**
   * The part of the same decision SQL can apply, as `type:id` keys: every
   * arm's candidate query and every graph hop filters on it before its LIMIT.
   * It may only narrow what `admits` would admit; `admits` still decides each
   * candidate. An absent or empty list applies no SQL restriction.
   */
  refs?: { allowed?: readonly string[]; excluded?: readonly string[] };
}

/**
 * Pages one arm or one graph hop reads under an opaque scope, so that
 * out-of-scope rows cannot fill the whole LIMIT; bounded so a scope that
 * admits little cannot turn one search into an unbounded scan.
 */
const SCOPED_FETCH_MAX_PAGES = 4;

/**
 * A filtered HNSW scan otherwise stops after `hnsw.ef_search` (default 40)
 * candidates, fewer than the arm's window, so a filtered page looks like the
 * last one. Each ANN page instead scans iteratively in exact distance order
 * (pgvector >= 0.8), set transaction-locally and bounded by this explicit tuple
 * budget per page; nothing is tuned for the session or the database.
 */
const ANN_ITERATIVE_SCAN_MAX_TUPLES = 20_000;

async function withIterativeAnnScan<T>(db: Queryable, run: (db: Queryable) => Promise<T>): Promise<T> {
  const configure = (tx: Queryable) => tx.query(
    `SELECT set_config('hnsw.iterative_scan', 'strict_order', true), set_config('hnsw.max_scan_tuples', $1, true)`,
    [String(ANN_ITERATIVE_SCAN_MAX_TUPLES)],
  );
  // A pool gets its own short transaction; the settings end with it.
  if (independentPoolOrNull(db)) {
    return withQueryableTransaction(db, async (tx) => { await configure(tx); return run(tx); });
  }
  // A checked-out client may be idle in autocommit, where a transaction-local
  // setting would not reach the next statement: open a transaction only then.
  try {
    await db.query("SAVEPOINT retrieval_ann_scan");
  } catch (error) {
    if ((error as { code?: string }).code !== "25P01") throw error;
    await db.query("BEGIN");
    try {
      await configure(db);
      const result = await run(db);
      await db.query("COMMIT");
      return result;
    } catch (inner) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw inner;
    }
  }
  // Inside a caller's transaction the page is read-only: rolling back to the
  // savepoint discards its settings so they never outlive this page.
  try {
    await configure(db);
    return await run(db);
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT retrieval_ann_scan");
    await db.query("RELEASE SAVEPOINT retrieval_ann_scan");
  }
}

/** One request's scope decisions, asked once per candidate. */
class CandidateScopeGate {
  private readonly decided = new Map<string, boolean>();
  constructor(private readonly scope: RetrievalCandidateScope) {}

  /** `[allowed, excluded]` SQL parameters: `type:id` arrays, or null for no restriction. */
  sqlRefParams(): [string[] | null, string[] | null] {
    const { allowed, excluded } = this.scope.refs ?? {};
    return [allowed?.length ? [...allowed] : null, excluded?.length ? [...excluded] : null];
  }

  async filter<T extends Pick<SearchCandidate, "objectType" | "objectId">>(candidates: readonly T[]): Promise<T[]> {
    const pending = new Map<string, T>();
    for (const candidate of candidates) {
      const key = candidateKey(candidate);
      if (!this.decided.has(key)) pending.set(key, candidate);
    }
    if (pending.size > 0) {
      const admitted = await this.scope.admits([...pending.values()].map(({ objectType, objectId }) => ({ objectType, objectId })));
      for (const key of pending.keys()) this.decided.set(key, admitted.has(key));
    }
    return candidates.filter((candidate) => this.decided.get(candidateKey(candidate)) === true);
  }
}

/** No SQL ref restriction: the parameters an unscoped query binds. */
const NO_SCOPE_REFS: [null, null] = [null, null];

/** SQL narrowing for a scope's refs; `key` is the row's `type:id` expression. */
function scopeRefsPredicate(key: string, allowedParam: string, excludedParam: string): string {
  return `AND (${allowedParam}::text[] IS NULL OR ${key} = ANY(${allowedParam}::text[]))
            AND (${excludedParam}::text[] IS NULL OR NOT (${key} = ANY(${excludedParam}::text[])))`;
}

/**
 * One page of a deduped arm's SQL (exact, lexical), paged by OFFSET over an
 * order that ends in the object id. The vector arm reads windows instead
 * (`fetchVectorWindows`).
 */
interface ScopedPage {
  candidates: SearchCandidate[];
  hasMore: boolean;
}

/**
 * How many of a page's candidates the viewer can read, decided by the search's
 * own revalidation (which fills its shared cache, so nothing is read twice).
 * `target` is how many readable candidates one arm should offer.
 */
interface ReadableGate {
  target: number;
  count(candidates: readonly SearchCandidate[]): Promise<number>;
}

/** A page whose SQL LIMIT counts the returned rows themselves. */
function rowPage(candidates: SearchCandidate[], limit: number): ScopedPage {
  return { candidates, hasMore: candidates.length >= limit };
}

/**
 * One arm's candidates under a scope: SQL already applied the scope's refs;
 * an opaque scope is applied page by page before the arm's limit, and ranks
 * are renumbered among the admitted candidates in the SQL order. Without a
 * scope this is exactly one query.
 */
async function fetchWithinScope(
  limit: number,
  scope: CandidateScopeGate | undefined,
  page: (offset: number) => Promise<ScopedPage>,
  readable?: ReadableGate,
): Promise<SearchCandidate[]> {
  if (!scope) {
    const first = await page(0);
    if (!readable || !first.hasMore) return first.candidates;
    let readableCount = await readable.count(first.candidates);
    if (readableCount >= readable.target) return first.candidates;
    // Sparse visibility: the window held more rows than the viewer can read.
    // Read on, within the same bound as a scope, until the arm has offered as
    // many readable candidates as the search returns. Earlier rows keep their
    // SQL ranks; later rows rank after them. Readability is only counted here —
    // every row still goes through the single revalidation gate downstream.
    const out = [...first.candidates];
    const seen = new Set(out.map(candidateKey));
    for (let index = 1; index < SCOPED_FETCH_MAX_PAGES && readableCount < readable.target; index += 1) {
      const { candidates, hasMore } = await page(index * limit);
      const fresh = candidates.filter((candidate) => !seen.has(candidateKey(candidate)));
      for (const candidate of fresh) {
        seen.add(candidateKey(candidate));
        out.push({ ...candidate, rank: out.length + 1 });
      }
      readableCount += await readable.count(fresh);
      if (!hasMore) break;
    }
    return out;
  }
  const out: SearchCandidate[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < SCOPED_FETCH_MAX_PAGES && out.length < limit; index += 1) {
    const { candidates, hasMore } = await page(index * limit);
    for (const candidate of await scope.filter(candidates)) {
      const key = candidateKey(candidate);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(candidate);
    }
    if (!hasMore) break;
  }
  return out.slice(0, limit).map((candidate, index) => ({ ...candidate, rank: index + 1 }));
}

/** One vector window: its objects at their best chunk's distance, nearest first. */
interface VectorWindow {
  hits: Array<{ candidate: SearchCandidate; distance: number }>;
  /** The window was full (in chunks), so a larger one may reach further. */
  hasMore: boolean;
}

/**
 * The vector arm's candidates. Its SQL orders chunks by distance alone — the
 * only order the HNSW index serves — so chunks at an equal distance have no
 * stable order between statements, and OFFSET pages could repeat or skip
 * them. A further read is therefore a larger window from the nearest chunk
 * (`limit`, 2×, … at most SCOPED_FETCH_MAX_PAGES × `limit` chunks): it holds
 * every chunk strictly nearer than the previous window's farthest one, and
 * reads the same index prefix OFFSET paging would have. Objects merge by key
 * at their best distance and rank by (distance, id, type). Without a scope or
 * a readability shortfall this is exactly one query, ranked as SQL ranked it.
 */
async function fetchVectorWindows(
  limit: number,
  scope: CandidateScopeGate | undefined,
  window: (size: number) => Promise<VectorWindow>,
  readable?: ReadableGate,
): Promise<SearchCandidate[]> {
  let current = await window(limit);
  if (!scope && (!readable || !current.hasMore)) return current.hits.map((hit) => hit.candidate);
  const best = new Map<string, { candidate: SearchCandidate; distance: number }>();
  let offered = 0;
  for (let index = 1; ; index += 1) {
    const fresh: SearchCandidate[] = [];
    for (const hit of current.hits) {
      const key = candidateKey(hit.candidate);
      const known = best.get(key);
      if (!known) fresh.push(hit.candidate);
      if (!known || hit.distance < known.distance) best.set(key, hit);
    }
    // Admission (scope) or readability is decided once per object and cached.
    offered += scope ? (await scope.filter(fresh)).length : await readable!.count(fresh);
    const target = scope ? limit : readable!.target;
    if (offered >= target || !current.hasMore || index >= SCOPED_FETCH_MAX_PAGES) break;
    current = await window((index + 1) * limit);
  }
  const ordered = [...best.values()]
    .sort((a, b) => a.distance - b.distance
      || compareText(a.candidate.objectId, b.candidate.objectId)
      || compareText(a.candidate.objectType, b.candidate.objectType))
    .map((hit) => hit.candidate);
  const kept = scope ? (await scope.filter(ordered)).slice(0, limit) : ordered;
  return kept.map((candidate, index) => ({ ...candidate, rank: index + 1 }));
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Per-request control flags derived from the input + the query intent. */
interface RetrievalControls {
  objectTypes: RetrievalObjectType[];
  objectProfiles: string[];
  maxResults: number;
  query: string;
  normalized: string;
  mode: RetrievalSearchMode;
  runLexical: boolean;
  runVector: boolean;
  runRerankStage: boolean;
  doRewrite: boolean;
  useCache: boolean;
  adaptiveReturn: boolean;
  intent: string;
  rankingCfg: RankingSignalConfig;
  runtimeRankingConfig?: RetrievalRuntimeRankingConfig;
}

interface CreateSafetyInput {
  spaceId: string;
  viewerUserId: string;
  objectType: RetrievalObjectType;
  title?: string | null;
  slug?: string | null;
  aliases?: string[];
  uri?: string | null;
  excludeObjectId?: string | null;
  maxResults?: number;
}

interface ExplainInput extends SearchInput {
  targetObjectType: RetrievalObjectType;
  targetObjectId: string;
}

interface RetrievalCandidateRow {
  object_type: RetrievalObjectType;
  object_id: string;
  object_profile: string | null;
  object_profile_label: string | null;
  title: string;
  snippet: string | null;
  matched_text: string | null;
  matched_field: string | null;
  updated_at: string | null;
  source_connection_ids_json: unknown;
  rank: number | string;
}

interface GraphCandidateRow {
  object_type: RetrievalObjectType;
  object_id: string;
  object_profile: string | null;
  object_profile_label: string | null;
  title: string;
  snippet: string | null;
  link_type: string;
  edge_origin: string;
  edge_confidence: number | null;
  updated_at: string | null;
  source_connection_ids_json: unknown;
  rank: number | string;
}

interface VectorCandidateRow {
  object_type: RetrievalObjectType;
  object_id: string;
  object_profile: string | null;
  object_profile_label: string | null;
  title: string;
  snippet: string | null;
  distance: number | string;
  updated_at: string | null;
  source_connection_ids_json: unknown;
  rank: number | string;
  /** Chunks the paged ANN window held, the vector page's real size. */
  window_chunks: number;
}

interface GraphWalkResult {
  candidates: SearchCandidate[];
  hopsWalked: number;
}

interface GraphWalkOptions {
  spaceId: string;
  expandObjectTypes: RetrievalObjectType[];
  returnObjectTypes: RetrievalObjectType[];
  returnObjectProfiles: string[];
  seeds: SearchCandidate[];
  initialVisitedRefs: string[];
  maxResults: number;
  viewerUserId: string;
  cache: Map<string, RevalidatedObject | null>;
  arm: string;
  matchedFields: string[];
  returnRefs?: Set<string>;
  agentId?: string | null;
  /** Out-of-scope nodes are neither returned nor expanded from, seeds included. */
  scope?: CandidateScopeGate;
}

/**
 * Optional stages layered on top of the deterministic recall arms. Each is
 * injected by the app layer and is independently skippable; none is required for
 * correctness. Grouped into one options bag so the constructor does not grow a
 * long list of positional `undefined`s.
 */
export interface RetrievalSearchServiceOptions {
  // When present, the vector recall arm runs. The app layer injects a
  // provider-backed embedder; without one, search uses only the deterministic
  // arms (exact/lexical/graph). Either way the single read gate is unchanged.
  queryEmbedder?: QueryEmbedder;
  // Post-revalidation positive feedback boost. Omitted in tests and
  // create-safety so feedback never becomes a correctness dependency.
  feedbackService?: RetrievalFeedbackService;
  // Post-revalidate LLM reranker over the visible top-N. Injected by the app
  // layer only when the space setting enables it, and never for create-safety,
  // so rerank stays gated, skippable, and never a correctness dependency.
  // Its content is built from live-revalidated text (invariant 1).
  reranker?: Reranker;
  rerankConfig?: RerankConfig;
  // Pre-recall LLM query rewriter. Injected by the app layer only when the
  // space setting enables it, and never for create-safety. It only rephrases the
  // query string (no candidate content, no access surface); the original query
  // is always searched, so rewrite only adds recall and degrades safely.
  queryRewriter?: QueryRewriter;
  // Post-revalidate synthesizer for buildBrief. Like the reranker, it only
  // ever sees live-revalidated content; when absent or failing, buildBrief still
  // returns the sources + the deterministic gap analysis (no LLM answer).
  synthesizer?: Synthesizer;
  synthesisConfig?: SynthesisConfig;
  // Base egress policy for optional provider stages. The search service enriches
  // it per request with source policy snapshots before handing payload content to
  // rerank/synthesis providers.
  egressPolicy?: RetrievalEgressPolicy;
  sendAuthority?: import("./egress/egressPolicy.js").RetrievalSendAuthority;
  // Authorizes returning the final page to its caller, before the read audit.
  // A managed tool binds it to the verified launch; it is not a Provider send.
  replyAuthority?: RetrievalReplyAuthority;
}

/**
 * Authorizes a final page's return in ONE transaction the caller owns: it pins
 * the page's release closure (`groups`, exact publication versions), then its
 * own authority, then runs `recheck` under those locks. `recheck` compares each
 * returned object's exact version, title, text and live Source lineage with what
 * the page carries and returns the stale keys; the authority returns them plus
 * any summary whose lineage it could not pin. The caller withholds every
 * returned key and backfills nothing. Throwing withholds the whole reply.
 */
export type RetrievalReplyAuthority = (
  groups: readonly ReleaseGroup[],
  recheck: (tx: Queryable) => Promise<ReadonlySet<string>>,
) => Promise<ReadonlySet<string>>;

interface RankedCandidates {
  visible: ScoredCandidate[];
  revalidationCache: Map<string, RevalidatedObject | null>;
}

/**
 * Generic, domain-agnostic search over the derived projection. The arms read
 * only the `retrieval_*` tables; live visibility revalidation is delegated to
 * the registered domain adapter, which is the single read-access gate.
 */
export class RetrievalSearchService {
  private readonly queryEmbedder?: QueryEmbedder;
  private readonly feedbackService?: RetrievalFeedbackService;
  private readonly reranker?: Reranker;
  private readonly rerankConfig: RerankConfig;
  private readonly queryRewriter?: QueryRewriter;
  private readonly synthesizer?: Synthesizer;
  private readonly synthesisConfig: SynthesisConfig;
  private readonly egressPolicy: RetrievalEgressPolicy;
  private readonly sendAuthority?: import("./egress/egressPolicy.js").RetrievalSendAuthority;
  private readonly replyAuthority?: RetrievalReplyAuthority;

  constructor(
    private readonly db: Queryable,
    private readonly registry: RetrievalRegistry,
    options: RetrievalSearchServiceOptions = {},
  ) {
    this.queryEmbedder = options.queryEmbedder;
    this.feedbackService = options.feedbackService;
    this.reranker = options.reranker;
    this.rerankConfig = options.rerankConfig ?? DEFAULT_RERANK_CONFIG;
    this.queryRewriter = options.queryRewriter;
    this.synthesizer = options.synthesizer;
    this.synthesisConfig = options.synthesisConfig ?? DEFAULT_SYNTHESIS_CONFIG;
    this.egressPolicy = options.egressPolicy ?? ALLOW_ALL_EGRESS;
    this.sendAuthority = options.sendAuthority;
    this.replyAuthority = options.replyAuthority;
  }

  async search(input: SearchInput): Promise<RetrievalSearchResponse> {
    const c = this.deriveControls(input);
    const trace: RetrievalTrace = { arms: {}, dropped: 0, dropped_reasons: {}, mode: c.mode, intent: c.intent };

    // The full recall → fuse → rank → revalidate → rerank → feedback pipeline is
    // shared with buildBrief() via collectRankedVisible so the single revalidate
    // read gate is never duplicated.
    const { visible, revalidationCache } = await this.collectRankedVisible(input, c, trace);

    // ── Rewrite section: variants searched SEPARATELY and returned apart from
    // `items` — never blended into or co-ranked with the primary results.
    const rewrite = c.doRewrite && this.queryRewriter
      ? await this.runRewriteSection(input, c, trace)
      : null;
    const current = await this.recheckReturned(visible, input, revalidationCache, c.maxResults, rewrite);
    trace.arms = visibleArmCounts(current);
    let items = buildItems(current, revalidationCache, c.query, c.maxResults, input.includeTrace);
    const primaryKeys = new Set(items.map(item => `${item.object_type}:${item.object_id}`));
    let rewriteItems = rewrite
      ? buildItems(rewrite.visible, rewrite.revalidationCache, c.query, c.maxResults, input.includeTrace, primaryKeys)
      : [];
    if (this.replyAuthority) {
      const rewriteKeys = new Set(rewriteItems.map(item => `${item.object_type}:${item.object_id}`));
      const withheld = await this.authorizeReply(input, [
        ...current.filter(candidate => primaryKeys.has(candidateKey(candidate))).map(candidate => ({ candidate, cache: revalidationCache })),
        ...(rewrite?.visible ?? []).filter(candidate => rewriteKeys.has(candidateKey(candidate)))
          .map(candidate => ({ candidate, cache: rewrite!.revalidationCache })),
      ]);
      const kept = (item: RetrievalSearchResult) => !withheld.has(`${item.object_type}:${item.object_id}`);
      items = items.filter(kept);
      rewriteItems = rewriteItems.filter(kept);
    }
    if (!input.skipAudit) {
      await this.recordReturnedReads(
        input,
        [...items, ...rewriteItems],
        input.auditAccessType ?? "search_hit",
        input.auditReason ?? "retrieval search",
      );
    }

    return {
      items,
      total: items.length,
      ...(rewriteItems.length
        ? { rewrite_items: rewriteItems, rewrite_total: rewriteItems.length }
        : {}),
      ...(input.includeTrace ? { trace: trace as unknown as Record<string, unknown> } : {}),
    };
  }

  /**
   * Build a Context Brief: the same revalidated, ranked sources as `search`,
   * plus an optional synthesized + cited answer and a gap analysis. The synthesis
   * stage is optional and skippable — with no synthesizer (or on failure) the
   * brief still returns the sources and the deterministic gap analysis. Citations
   * are validated against the surfaced sources; gap findings are advisory output,
   * never silent canonical writes.
   */
  async buildBrief(input: SearchInput): Promise<RetrievalBriefResponse> {
    const c = this.deriveControls(input);
    const trace: RetrievalTrace = { arms: {}, dropped: 0, dropped_reasons: {}, mode: c.mode, intent: c.intent };
    const ranked = await this.collectRankedVisible(input, c, trace);
    const { revalidationCache } = ranked;
    let { visible } = ranked;

    // Brief candidates carry ONLY live-revalidated title/text (invariant 1/2): a
    // redacted object contributes its visible title with null text, so no
    // unreadable content reaches the synthesizer or the gap analysis.
    const sourceWindow = Math.min(this.synthesisConfig.sourceWindow, c.maxResults);
    let candidates = buildBriefCandidates(visible, revalidationCache, sourceWindow);
    if (this.synthesizer && c.query && candidates.length > 0) {
      // Rechecked live just before the synthesis send, as the reranker's
      // window is: a stale source leaves the Brief and the returned items.
      const keys = new Set(candidates.map((candidate) => candidateKey(candidate)));
      const stale = await this.dropStaleCandidates(
        visible.filter((candidate) => keys.has(candidateKey(candidate))),
        input.viewerUserId, input.spaceId, input.agentId, revalidationCache,
      );
      if (stale.size) {
        visible = visible.filter((candidate) => !stale.has(candidateKey(candidate)));
        candidates = candidates.filter((candidate) => !stale.has(candidateKey(candidate)));
      }
    }
    let synth: SynthesisResult | null = null;
    if (this.synthesizer && c.query && candidates.length > 0) {
      try {
        synth = await this.synthesizer.synthesize(
          input.spaceId,
          input.viewerUserId,
          c.query,
          candidates,
          await this.egressPolicyForSourcePayload(input.spaceId, candidates),
        );
      } catch {
        synth = null;
      }
    }
    // The synthesis inputs are a prefix of the visible page (sourceWindow is
    // capped by maxResults). This check covers them and any page replacements.
    visible = await this.recheckReturned(visible, input, revalidationCache, c.maxResults);
    // A synthesized sentence may depend on a withdrawn source even when it
    // does not cite it. Keep only the currently readable deterministic brief.
    if (candidates.some(candidate => !revalidationCache.get(candidateKey(candidate)))) synth = null;
    if (this.replyAuthority) {
      // The page is final here; a withheld object leaves it without backfill,
      // and the synthesis inputs (a prefix of it) withhold the answer as above.
      const page = visible.filter(candidate => revalidationCache.get(candidateKey(candidate))).slice(0, c.maxResults);
      const withheld = await this.authorizeReply(input, page.map(candidate => ({ candidate, cache: revalidationCache })));
      if (withheld.size) {
        visible = page.filter(candidate => !withheld.has(candidateKey(candidate)));
        if (candidates.some(candidate => withheld.has(candidateKey(candidate)))) synth = null;
      }
    }
    if (!synth) {
      candidates = buildBriefCandidates(visible, revalidationCache, sourceWindow);
    }
    trace.arms = visibleArmCounts(visible);
    const brief = assembleBrief(candidates, synth, Date.now(), this.synthesisConfig);
    trace.synthesis = { sources: candidates.length, synthesized: brief.synthesized };

    const items = buildItems(visible, revalidationCache, c.query, c.maxResults, input.includeTrace);
    await this.recordReturnedReads(input, items, "search_hit", "retrieval brief");
    return {
      brief,
      items,
      total: items.length,
      ...(input.includeTrace ? { trace: trace as unknown as Record<string, unknown> } : {}),
    };
  }

  /**
   * Release an already-computed result set again under the viewer's CURRENT
   * access: every returned object goes back through the same single read gate
   * as a live search (the domain adapter's revalidation, then the Source read
   * policy over the projection's Source connections), and the released reads
   * are audited (B11). Returns the `object_type:object_id` keys that may be
   * released; anything else — unprojected, unregistered or no longer fully
   * readable — must be withheld by the caller.
   */
  async revalidateForRelease(
    input: Pick<SearchInput, "spaceId" | "viewerUserId" | "agentId">,
    refs: readonly { object_type: RetrievalObjectType; object_id: string }[],
    /** Null for a decision-only check that releases nothing (no read audit). */
    auditReason: string | null,
  ): Promise<Set<string>> {
    const candidates: SearchCandidate[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const key = `${ref.object_type}:${ref.object_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const candidate = await this.loadProjectedTarget(input.spaceId, ref.object_type, ref.object_id);
      if (candidate) {
        // Projection policy lineage can be stale. Release uses the canonical
        // lineage under the caller-owned closure locks, just as the read gate.
        const canonical=await this.registry.adapterFor(ref.object_type)?.loadCanonical(this.db,input.spaceId,ref.object_type,ref.object_id);
        if(canonical)candidates.push({...candidate,sourceConnectionIds:canonical.sourceConnectionIds});
      }
    }
    const cache = await this.revalidateCandidates(candidates, input.viewerUserId, input.spaceId, undefined, input.agentId);
    const released = candidates.filter((candidate) => cache.get(candidateKey(candidate)));
    if (auditReason !== null) await this.recordReturnedReads(
      input,
      released.map((candidate) => ({ object_type: candidate.objectType, object_id: candidate.objectId })),
      "search_hit",
      auditReason,
    );
    return new Set(released.map(candidateKey));
  }

  /**
   * The same read gate as `revalidateForRelease` — the adapter's revalidation,
   * then the Source read policy (consent, archive, owner) — over each object's
   * CANONICAL Source lineage only, with no projection dependency. For a stored
   * result whose references need not be indexed (Context Ops reports, whose
   * Memory/Knowledge findings come from canonical rows). Decision only: it
   * releases and audits nothing itself. Returns the releasable keys.
   */
  async revalidateCanonicalForRelease(
    input: Pick<SearchInput, "spaceId" | "viewerUserId" | "agentId">,
    refs: readonly { object_type: RetrievalObjectType; object_id: string }[],
  ): Promise<Set<string>> {
    const candidates: ReleaseCandidate[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const key = `${ref.object_type}:${ref.object_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const canonical = await this.registry.adapterFor(ref.object_type)?.loadCanonical(this.db, input.spaceId, ref.object_type, ref.object_id);
      if (canonical) candidates.push({ objectType: ref.object_type, objectId: ref.object_id, sourceConnectionIds: canonical.sourceConnectionIds });
    }
    const cache = await this.revalidateCandidates(candidates, input.viewerUserId, input.spaceId, undefined, input.agentId);
    return new Set(candidates.filter((candidate) => cache.get(candidateKey(candidate))).map(candidateKey));
  }

  async explainTarget(input: ExplainInput): Promise<RetrievalExplainResponse | null> {
    const targetProjection = await this.loadProjectedTarget(
      input.spaceId,
      input.targetObjectType,
      input.targetObjectId,
    );
    if (!targetProjection) return null;

    const c = this.deriveControls(input);
    const trace: RetrievalTrace = { arms: {}, dropped: 0, dropped_reasons: {}, mode: c.mode, intent: c.intent };
    const { visible, revalidationCache } = await this.collectRankedVisible(input, c, trace);
    await this.revalidateCandidates(
      [targetProjection],
      input.viewerUserId,
      input.spaceId,
      revalidationCache,
      input.agentId,
    );
    const target = revalidationCache.get(candidateKey(targetProjection));
    if (!target) return null;

    const items = buildItems(visible, revalidationCache, c.query, c.maxResults, true);
    const index = items.findIndex((item) =>
      item.object_type === input.targetObjectType && item.object_id === input.targetObjectId
    );
    const returned = index >= 0 ? items[index] : null;
    const targetTypeRequested = c.objectTypes.includes(input.targetObjectType);
    const codes = explainDiagnosticCodes(returned, trace, targetTypeRequested, items.length);

    return {
      target: {
        object_type: input.targetObjectType,
        object_id: input.targetObjectId,
        title: target.title,
        visible: true,
        returned: Boolean(returned),
        ...(returned ? {
          rank: index + 1,
          score: returned.score,
          score_bucket: explainScoreBucket(returned.score),
        } : {}),
      },
      match: {
        matched_fields: returned?.matched_fields ?? [],
        ...(returned?.evidence.kind ? { evidence_kind: returned.evidence.kind } : {}),
        ...(returned?.evidence.field ? { evidence_field: returned.evidence.field } : {}),
        ...(returned?.evidence.source ? { evidence_source: returned.evidence.source } : {}),
        ...(typeof returned?.evidence.confidence === "number" ? { evidence_confidence: returned.evidence.confidence } : {}),
        ...(returned?.create_safety ? { create_safety: returned.create_safety } : {}),
      },
      trace: trace as unknown as RetrievalExplainResponse["trace"],
      diagnostic_codes: codes,
    };
  }

  /**
   * Derive the per-request control flags (which arms/stages run, the budget, the
   * access-neutral ranking config from the query intent). Shared by `search` and
   * `buildBrief` so both make identical recall decisions.
   */
  private deriveControls(input: SearchInput): RetrievalControls {
    const objectTypes = this.sanitizeObjectTypes(input.objectTypes);
    const objectProfiles = sanitizeObjectProfiles(input.objectProfiles);
    const maxResults = clamp(input.maxResults ?? 10, 1, 50);
    const query = input.query.trim();
    const normalized = normalizeAlias(query);
    const mode: RetrievalSearchMode = input.mode ?? "hybrid";
    const runLexical = mode !== "exact"; // lexical + graph belong to the lexical tier
    const runVector = mode === "hybrid" || mode === "hybrid_rerank";
    const runRerankStage = mode === "hybrid_rerank";
    const doRewrite = (input.rewrite ?? false) && runLexical;
    const useCache = input.useCache ?? true;
    const adaptiveReturn = input.adaptiveReturn ?? false;
    // Deterministic, query-only intent classification selects access-neutral
    // ranking knobs (it never changes which arms run or which rows are eligible).
    const intent = classifyIntent(query);
    const rankingCfg = rankingConfigForIntent(intent);
    const runtimeRankingConfig = input.rankingConfig;
    return {
      objectTypes, objectProfiles, maxResults, query, normalized, mode,
      runLexical, runVector, runRerankStage, doRewrite, useCache, adaptiveReturn, intent, rankingCfg, runtimeRankingConfig,
    };
  }

  /**
   * The shared recall pipeline behind both `search` and `buildBrief`: run the
   * arms, max-pool + fuse + rank, then the SINGLE live revalidate gate, then the
   * optional rerank and feedback stages. Returns the visible (already
   * revalidated) candidates and the revalidation cache (authoritative
   * title/text). Keeping this in one place means the read gate is never
   * duplicated across the two callers.
   */
  private async collectRankedVisible(
    input: SearchInput,
    controls: RetrievalControls,
    trace: RetrievalTrace,
  ): Promise<RankedCandidates> {
    const { objectTypes, objectProfiles, maxResults, query, normalized, runLexical, runVector, runRerankStage, useCache, rankingCfg } = controls;

    // A caller's scope applies before anything is ranked or cut: inside each
    // arm's candidate query, to the seeds, to every graph hop, and to the
    // fused set below.
    const scope = input.candidateScope ? new CandidateScopeGate(input.candidateScope) : undefined;

    // The single revalidation cache. The direct arms consult it to tell
    // whether their window held enough rows the viewer can read; the gate below
    // then reuses every decision instead of reading it again.
    const revalidationCache = new Map<string, RevalidatedObject | null>();
    const readable: ReadableGate = {
      target: maxResults,
      count: async (candidates) => {
        await this.revalidateCandidates(candidates, input.viewerUserId, input.spaceId, revalidationCache, input.agentId);
        return candidates.filter((candidate) => {
          const row = revalidationCache.get(candidateKey(candidate));
          return row && exactEvidenceIsCurrent(candidate, row);
        }).length;
      },
    };

    const exact = normalized
      ? await this.exactAliasArm(input.spaceId, objectTypes, objectProfiles, normalized, maxResults, undefined, scope, readable)
      : [];

    const lexical = runLexical
      ? await this.lexicalArm(input.spaceId, objectTypes, objectProfiles, query, maxResults, scope, readable)
      : [];

    if (runVector && this.queryEmbedder && objectTypes.includes("project_public_summary")) {
      // Direct matches already selected must keep their publication through
      // query embedding, even when the arms returned short pages that did not
      // fill the revalidation cache. A republish during embedding is drift.
      await this.revalidateCandidates(
        [...exact, ...lexical].filter(candidate => candidate.objectType === "project_public_summary"),
        input.viewerUserId, input.spaceId, revalidationCache, input.agentId,
      );
    }

    // Vector recall (hybrid tiers only, and only when an embedder is injected). It
    // is just another candidate source: results still pass the same `revalidate`
    // gate below, so an embedded-but-unreadable object can never be returned. Run
    // it before the graph arm so a semantic match can also seed graph traversal.
    const vector = runVector
      ? await this.vectorArm(input.spaceId, input.viewerUserId, objectTypes, objectProfiles, query, maxResults, useCache, scope, readable)
      : [];

    // Graph recall seeds from every DIRECT match the viewer can actually read
    // (exact + lexical + vector), not just exact-title hits — so relational recall
    // works for free-text queries too. Seeds are revalidated here and the
    // traversal revalidates every hop, so a non-visible seed/intermediate node can
    // never surface its neighbors (invariant 4); expansion starts only from
    // visible nodes. The cache is reused by the post-fusion revalidation below.
    await this.revalidateCandidates(
      [...exact, ...lexical, ...vector],
      input.viewerUserId,
      input.spaceId,
      revalidationCache,
      input.agentId,
    );
    const liveExact = maxPoolPerObject(exact).filter(candidate => {
      const row = revalidationCache.get(candidateKey(candidate));
      return !row || exactEvidenceIsCurrent(candidate, row);
    });
    const readableSeeds = pickGraphSeeds([...liveExact, ...lexical, ...vector], revalidationCache);
    const visibleSeeds = scope ? await scope.filter(readableSeeds) : readableSeeds;
    const graph = runLexical && visibleSeeds.length
      ? await this.graphArm(
          input.spaceId,
          objectTypes,
          objectProfiles,
          visibleSeeds,
          maxResults,
          input.viewerUserId,
          revalidationCache,
          input.agentId,
          trace,
          scope,
      )
      : [];

    const relationalIntent = runLexical ? parseRelationalIntent(query) : null;
    const relational = relationalIntent
      ? await this.relationalArm(
          input,
          controls,
          relationalIntent,
          revalidationCache,
          trace,
          scope,
      )
      : [];

    // Per-arm max-pool collapses chunk multiplicity to one entry per object per
    // arm (so chunk count cannot inflate an object's score), then cross-arm RRF
    // fuses. The single live read/source-policy gate runs before deterministic
    // ranking signals that depend on the visible-set top score, so a hidden
    // high-score candidate cannot calibrate floor-ratio boosts.
    const rankingTelemetry = newRankingTelemetry();
    const allFused = fuseCandidates([
      ...liveExact,
      ...maxPoolPerObject(lexical),
      ...maxPoolPerObject(graph),
      ...maxPoolPerObject(relational),
      ...maxPoolPerObject(vector),
    ]);
    const fused = scope ? await scope.filter(allFused) : allFused;
    await this.revalidateCandidates(fused, input.viewerUserId, input.spaceId, revalidationCache, input.agentId);
    let visible = applyRankingSignals(
      collectVisibleCandidates(fused, revalidationCache, trace),
      query,
      Date.now(),
      rankingCfg,
      rankingTelemetry,
    );
    visible = await this.applyRuntimeRankingMechanics(
      input.spaceId,
      visible,
      controls.runtimeRankingConfig,
      trace,
    );
    // Aggregate telemetry: the ranking-stage score distribution over the
    // visible set, plus boost-axis attribution. Counts only — no ids/titles.
    trace.score_buckets = scoreBucketHistogram(visible);
    if (Object.keys(rankingTelemetry.boost_attribution).length > 0) {
      trace.boost_attribution = rankingTelemetry.boost_attribution;
    }
    // Reranker: a post-fusion, post-revalidate LLM stage over the visible top-N.
    // It only runs in `hybrid_rerank` mode, only ever sees already-readable
    // content (revalidate ran above), and degrades to the fused order on failure.
    if (this.reranker && runRerankStage && query) {
      visible = await this.runRerank(
        input.spaceId,
        input.viewerUserId,
        input.agentId,
        query,
        visible,
        revalidationCache,
        maxResults,
        trace,
      );
    }
    if (input.feedbackSurface && this.feedbackService) {
      visible = await this.feedbackService.applyBoosts({
        spaceId: input.spaceId,
        viewerUserId: input.viewerUserId,
        surface: input.feedbackSurface,
        query,
        candidates: visible,
      });
    }
    // Adaptive return: opt-in trim of the visible tail at a sharp score
    // cliff, after rerank/feedback have settled the final order.
    if (controls.adaptiveReturn) {
      visible = applyAdaptiveReturn(visible, trace);
    }
    trace.arms = visibleArmCounts(visible);
    return { visible, revalidationCache };
  }

  private async applyRuntimeRankingMechanics(
    spaceId: string,
    visible: ScoredCandidate[],
    config: RetrievalRuntimeRankingConfig | undefined,
    trace: RetrievalTrace,
  ): Promise<ScoredCandidate[]> {
    if (visible.length === 0 || !config) return visible;
    let ranked = visible;
    const boostedAxes: Record<string, number> = {};

    if (runtimeMechanicShipped(config, "candidate_owned_salience")) {
      ranked = ranked.map((candidate) => {
        const boost = candidateOwnedSalienceBoost(candidate);
        if (boost === 1) return candidate;
        boostedAxes.candidate_owned_salience = (boostedAxes.candidate_owned_salience ?? 0) + 1;
        return {
          ...candidate,
          score: candidate.score * boost,
          matchedFields: [...new Set([...candidate.matchedFields, "candidate_owned_salience"])],
        };
      });
    }

    if (runtimeMechanicShipped(config, "visible_edge_backlink")) {
      const counts = await this.visibleEdgeCounts(spaceId, ranked);
      ranked = ranked.map((candidate) => {
        const count = counts.get(candidateKey(candidate)) ?? 0;
        if (count <= 0) return candidate;
        boostedAxes.visible_edge_backlink = (boostedAxes.visible_edge_backlink ?? 0) + 1;
        return {
          ...candidate,
          score: candidate.score * (1 + Math.min(0.12, count * 0.03)),
          matchedFields: [...new Set([...candidate.matchedFields, "visible_edge_backlink"])],
        };
      });
    }

    ranked = ranked
      .sort((a, b) => b.score - a.score || a.objectId.localeCompare(b.objectId))
      .map((candidate, index) => ({ ...candidate, rank: index + 1 }));

    if (runtimeMechanicShipped(config, "richer_dedup")) {
      const deduped: ScoredCandidate[] = [];
      const seen = new Set<string>();
      for (const candidate of ranked) {
        const key = richerDedupKey(candidate);
        if (key && seen.has(key)) {
          trace.dropped += 1;
          trace.dropped_reasons.richer_dedup = (trace.dropped_reasons.richer_dedup ?? 0) + 1;
          continue;
        }
        if (key) seen.add(key);
        deduped.push(candidate);
      }
      ranked = deduped.map((candidate, index) => ({ ...candidate, rank: index + 1 }));
    }

    if (Object.keys(boostedAxes).length > 0) {
      trace.boost_attribution = {
        ...(trace.boost_attribution ?? {}),
        ...Object.fromEntries(
          Object.entries(boostedAxes).map(([key, value]) => [
            key,
            (trace.boost_attribution?.[key] ?? 0) + value,
          ]),
        ),
      };
    }
    return ranked;
  }

  private async visibleEdgeCounts(
    spaceId: string,
    visible: readonly ScoredCandidate[],
  ): Promise<Map<string, number>> {
    const refs = visible.map((candidate) => ({
      key: candidateKey(candidate),
      objectType: candidate.objectType,
      objectId: candidate.objectId,
    }));
    if (refs.length < 2) return new Map();
    const refKeys = new Set(refs.map((ref) => ref.key));
    const objectTypes = refs.map((ref) => ref.objectType);
    const objectIds = refs.map((ref) => ref.objectId);
    const result = await this.db.query<{
      from_object_type: RetrievalObjectType;
      from_object_id: string;
      to_object_type: RetrievalObjectType;
      to_object_id: string;
    }>(
      `SELECT from_object_type, from_object_id, to_object_type, to_object_id
         FROM retrieval_edges
        WHERE space_id = $1
          AND from_object_type = ANY($2::retrieval_object_type[])
          AND from_object_id = ANY($3::varchar[])
          AND to_object_type = ANY($2::retrieval_object_type[])
          AND to_object_id = ANY($3::varchar[])
          AND edge_status IN ('derived', 'suggested')`,
      [spaceId, objectTypes, objectIds],
    );
    const counts = new Map<string, number>();
    for (const row of result.rows) {
      const from = `${row.from_object_type}:${row.from_object_id}`;
      const to = `${row.to_object_type}:${row.to_object_id}`;
      if (!refKeys.has(from) || !refKeys.has(to)) continue;
      counts.set(from, (counts.get(from) ?? 0) + 1);
      counts.set(to, (counts.get(to) ?? 0) + 1);
    }
    return counts;
  }

  async assessCreateSafety(input: CreateSafetyInput): Promise<RetrievalCreateSafetyResponse> {
    const maxResults = clamp(input.maxResults ?? 5, 1, 20);
    const normalized = [
      input.title,
      input.slug,
      input.uri,
      ...(input.aliases ?? []),
    ].map((value) => normalizeAlias(value)).filter(Boolean);
    const exactMatches = normalized.length
      ? await this.exactAliasArm(input.spaceId, [input.objectType], [], normalized[0]!, maxResults, normalized)
      : [];
    const excludeSelf = (item: RetrievalSearchResult): boolean =>
      !(input.excludeObjectId && item.object_id === input.excludeObjectId);
    const exactItems: RetrievalSearchResult[] = [];
    const revalidated = await this.revalidateCandidates(
      exactMatches,
      input.viewerUserId,
      input.spaceId,
    );
    for (const candidate of exactMatches) {
      const row = revalidated.get(candidateKey(candidate));
      const result = row && exactEvidenceIsCurrent(candidate, row)
        ? resultFromCandidate({ ...candidate, sourceConnectionIds: liveSourceConnectionIds(candidate, row) }, row.title, row.text, input.title ?? input.uri ?? "")
        : null;
      if (result && excludeSelf(result)) exactItems.push(result);
    }
    if (exactItems.length > 0) {
      await this.recordReturnedReads(
        { spaceId: input.spaceId, viewerUserId: input.viewerUserId },
        exactItems,
        "create_safety_hit",
        "retrieval create-safety",
      );
      return {
        create_safety: "exists",
        matches: exactItems,
        evidence: exactItems.map((item) => item.evidence),
      };
    }

    const query = input.title ?? input.uri ?? input.slug ?? "";
    if (!query.trim()) return { create_safety: "unknown", matches: [], evidence: [] };
    const search = await this.search({
      spaceId: input.spaceId,
      viewerUserId: input.viewerUserId,
      objectTypes: [input.objectType],
      objectProfiles: [],
      query,
      maxResults,
      // Duplicate detection stays on the deterministic tier: no vector/rerank/
      // rewrite even if this service was constructed with those stages.
      mode: "lexical",
      auditAccessType: "create_safety_hit",
      auditReason: "retrieval create-safety",
      skipAudit: true,
    });
    const matches = search.items.filter(excludeSelf);
    await this.recordReturnedReads(
      { spaceId: input.spaceId, viewerUserId: input.viewerUserId },
      matches,
      "create_safety_hit",
      "retrieval create-safety",
    );
    const createSafety: CreateSafety = matches.length > 0 ? "probable_duplicate" : "unknown";
    return {
      create_safety: createSafety,
      matches,
      evidence: matches.map((item) => item.evidence),
    };
  }

  /** Records the subset released by a caller that owns an additional delivery gate. */
  async recordReturnedReads(
    input: Pick<SearchInput, "spaceId" | "viewerUserId" | "agentId" | "runId" | "actionId">,
    items: readonly Pick<RetrievalSearchResult, "object_type" | "object_id">[],
    accessType: string,
    reason: string,
  ): Promise<void> {
    const grouped = new Map<string, string[]>();
    for (const item of items) {
      const resourceType = contentResourceTypeForRetrievalObject(item.object_type);
      if (!resourceType) continue;
      const resourceIds = grouped.get(resourceType);
      if (resourceIds) resourceIds.push(item.object_id);
      else grouped.set(resourceType, [item.object_id]);
    }
    const audit = new ContentAccessAuditService(this.db);
    for (const [resourceType, resourceIds] of grouped) {
      await audit.recordReads({
        spaceId: input.spaceId,
        resourceType,
        resourceIds,
        viewerUserId: input.viewerUserId,
        agentId: input.agentId ?? null,
        runId: input.runId ?? null,
        actionId: input.agentId && input.runId ? input.actionId ?? "retrieval.search" : null,
        accessType,
        reason,
      });
    }
  }

  private async exactAliasArm(
    spaceId: string,
    objectTypes: RetrievalObjectType[],
    objectProfiles: string[],
    normalized: string,
    maxResults: number,
    normalizedMany?: string[],
    scope?: CandidateScopeGate,
    readable?: ReadableGate,
  ): Promise<SearchCandidate[]> {
    const aliases = normalizedMany?.length ? [...new Set(normalizedMany)] : [normalized];
    const objectProfileParam = objectProfileFilterParam(objectProfiles);
    const limit = armFetchLimit(maxResults);
    const refs = scope?.sqlRefParams() ?? NO_SCOPE_REFS;
    return fetchWithinScope(limit, scope, async (offset) => rowPage((await this.db.query<RetrievalCandidateRow>(
      `WITH matches AS (
         SELECT ro.object_type, ro.object_id,
                CASE WHEN sok.id IS NULL THEN NULL ELSE ro.object_profile END AS object_profile,
                sok.label AS object_profile_label,
                ro.title, ro.source_connection_ids_json,
                rc.plain_text AS snippet,
                ra.alias AS matched_text,
                ra.alias_kind AS matched_field,
                COALESCE(ro.source_updated_at, ro.updated_at) AS updated_at,
                ra.confidence
           FROM retrieval_aliases ra
           JOIN retrieval_objects ro
             ON ro.space_id = ra.space_id
            AND ro.object_type = ra.object_type
            AND ro.object_id = ra.object_id
           LEFT JOIN space_object_profiles sok
             ON sok.space_id = ro.space_id
            AND sok.base_object_type = ro.object_type
            AND sok.key = ro.object_profile
            AND sok.status = 'active'
           LEFT JOIN LATERAL (
             SELECT plain_text
               FROM retrieval_chunks
              WHERE retrieval_object_id = ro.id
              ORDER BY chunk_index ASC
              LIMIT 1
           ) rc ON true
          WHERE ra.space_id = $1
            AND ro.object_type = ANY($2::retrieval_object_type[])
            AND ra.normalized_alias = ANY($3::text[])
            AND ($4::varchar[] IS NULL OR (ro.object_profile = ANY($4::varchar[]) AND sok.id IS NOT NULL))
            ${scopeRefsPredicate("(ro.object_type || ':' || ro.object_id)", "$6", "$7")}
       ),
       best AS (
         SELECT DISTINCT ON (object_type, object_id)
                object_type, object_id, object_profile, object_profile_label, title, source_connection_ids_json, snippet, matched_text, matched_field, updated_at, confidence
           FROM matches
          ORDER BY object_type, object_id, confidence DESC, updated_at DESC, object_id ASC
       )
       SELECT object_type, object_id, object_profile, object_profile_label, title, source_connection_ids_json, snippet, matched_text, matched_field, updated_at,
              row_number() OVER (
                ORDER BY confidence DESC, updated_at DESC, object_id ASC
              ) AS rank
         FROM best
        ORDER BY rank
        LIMIT $5 OFFSET $8`,
      [spaceId, objectTypes, aliases, objectProfileParam, limit, ...refs, offset],
    )).rows.map((row) => ({
      objectType: row.object_type,
      objectId: row.object_id,
      objectProfile: row.object_profile ?? null,
      objectProfileLabel: row.object_profile_label ?? null,
      title: row.title,
      snippet: row.snippet,
      matchedFields: [row.matched_field ?? "alias"],
      evidence: evidenceForAlias(row.matched_field, row.matched_text),
      rank: Number(row.rank),
      arm: "exact",
      updatedAt: row.updated_at ?? null,
      sourceConnectionIds: sourceConnectionIdsFromJson(row.source_connection_ids_json),
    })), limit), readable);
  }

  private async lexicalArm(
    spaceId: string,
    objectTypes: RetrievalObjectType[],
    objectProfiles: string[],
    query: string,
    maxResults: number,
    scope?: CandidateScopeGate,
    readable?: ReadableGate,
  ): Promise<SearchCandidate[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const tokens = tokenizeSimple(query);
    // The characters typed, not a pattern: `%` and `_` in a title or query
    // would otherwise match anything, and create-safety would call every
    // object a probable duplicate of "100%".
    const like = `%${escapeLikePattern(trimmed)}%`;
    const objectProfileParam = objectProfileFilterParam(objectProfiles);
    // ts_rank_cd normalization flag 1 divides the rank by 1 + log(document
    // length): a BM25-style length penalty so a long page that merely mentions
    // the terms does not outrank a focused page. It composes with the
    // per-arm max-pool and the title-phrase boost.
    const limit = armFetchLimit(maxResults);
    const refs = scope?.sqlRefParams() ?? NO_SCOPE_REFS;
    return fetchWithinScope(limit, scope, async (offset) => rowPage((await this.db.query<RetrievalCandidateRow>(
      `WITH matches AS (
         SELECT ro.object_type, ro.object_id,
                CASE WHEN sok.id IS NULL THEN NULL ELSE ro.object_profile END AS object_profile,
                sok.label AS object_profile_label,
                ro.title, ro.source_connection_ids_json,
                rc.plain_text AS snippet,
                rc.plain_text AS matched_text,
                'plain_text' AS matched_field,
                COALESCE(ro.source_updated_at, ro.updated_at) AS updated_at,
                ts_rank_cd(rc.tsv, plainto_tsquery('simple', $4), 1) AS lexical_score
           FROM retrieval_chunks rc
           JOIN retrieval_objects ro
             ON ro.id = rc.retrieval_object_id
            AND ro.space_id = rc.space_id
           LEFT JOIN space_object_profiles sok
             ON sok.space_id = ro.space_id
            AND sok.base_object_type = ro.object_type
            AND sok.key = ro.object_profile
            AND sok.status = 'active'
          WHERE rc.space_id = $1
            AND ro.object_type = ANY($2::retrieval_object_type[])
            AND ($5::varchar[] IS NULL OR (ro.object_profile = ANY($5::varchar[]) AND sok.id IS NOT NULL))
            ${scopeRefsPredicate("(ro.object_type || ':' || ro.object_id)", "$7", "$8")}
            AND (
              rc.tsv @@ plainto_tsquery('simple', $4)
              OR rc.plain_text ILIKE $3 ESCAPE '\\'
            )
       ),
       best AS (
         SELECT DISTINCT ON (object_type, object_id)
                object_type, object_id, object_profile, object_profile_label, title, source_connection_ids_json, snippet, matched_text, matched_field, updated_at, lexical_score
           FROM matches
          ORDER BY object_type, object_id, lexical_score DESC, updated_at DESC, object_id ASC
       )
       SELECT object_type, object_id, object_profile, object_profile_label, title, source_connection_ids_json, snippet, matched_text, matched_field, updated_at,
              row_number() OVER (
                ORDER BY lexical_score DESC, updated_at DESC, object_id ASC
              ) AS rank
         FROM best
        ORDER BY rank
        LIMIT $6 OFFSET $9`,
      [spaceId, objectTypes, like, tokens.join(" "), objectProfileParam, limit, ...refs, offset],
    )).rows.map((row) => ({
      objectType: row.object_type,
      objectId: row.object_id,
      objectProfile: row.object_profile ?? null,
      objectProfileLabel: row.object_profile_label ?? null,
      title: row.title,
      snippet: row.snippet,
      matchedFields: ["plain_text"],
      evidence: {
        kind: row.matched_text ? "lexical_match" : "weak_match",
        field: "plain_text",
        matched_text: query,
        source: "lexical",
        confidence: row.matched_text ? 0.7 : 0.4,
      },
      rank: Number(row.rank),
      arm: "lexical",
      updatedAt: row.updated_at ?? null,
      sourceConnectionIds: sourceConnectionIdsFromJson(row.source_connection_ids_json),
    })), limit), readable);
  }

  /**
   * Bounded, breadth-first multi-hop graph recall. Starting from the visible
   * seeds, it walks typed `retrieval_edges` up to `GRAPH_MAX_HOPS`, surfacing each
   * neighbor as a first-class candidate (fused into RRF, not just a boost).
   *
   * Invariant 4 is enforced per hop: every neighbor is revalidated BEFORE it is
   * used, and only neighbors the viewer can read become the next hop's frontier —
   * so a non-visible intermediate node can never expand to surface ITS neighbors,
   * and a non-visible neighbor is never returned. Closer hops outrank farther ones
   * (the global rank increases monotonically with hop distance) and the evidence
   * carries the relation type and hop count for explanation.
   */
  private async graphArm(
    spaceId: string,
    objectTypes: RetrievalObjectType[],
    objectProfiles: string[],
    seeds: SearchCandidate[],
    maxResults: number,
    viewerUserId: string,
    cache: Map<string, RevalidatedObject | null>,
    agentId: string | null | undefined,
    trace: RetrievalTrace,
    scope?: CandidateScopeGate,
  ): Promise<SearchCandidate[]> {
    const walked = await this.walkGraph({
      scope,
      spaceId,
      expandObjectTypes: objectTypes,
      returnObjectTypes: objectTypes,
      returnObjectProfiles: objectProfiles,
      seeds,
      initialVisitedRefs: seeds.map(candidateKey),
      maxResults,
      viewerUserId,
      cache,
      arm: "graph",
      matchedFields: ["retrieval_edge"],
      agentId,
    });
    if (walked.candidates.length > 0) trace.graph = { hops: maxVisibleGraphHop(walked.candidates) };
    return walked.candidates;
  }

  /**
   * Relation-intent recall uses the same edge substrate as the generic graph arm,
   * but resolves seed phrases separately from the full query and can traverse
   * readable intermediate object types while returning only the requested target
   * type (for example `source` for "sources for X").
   */
  private async relationalArm(
    input: SearchInput,
    controls: RetrievalControls,
    intent: RelationalIntent,
    cache: Map<string, RevalidatedObject | null>,
    trace: RetrievalTrace,
    scope?: CandidateScopeGate,
  ): Promise<SearchCandidate[]> {
    const registeredTypes = this.registry.objectTypes();
    const returnObjectTypes = this.relationalReturnTypes(intent, controls.objectTypes, registeredTypes);
    const seedTypes = this.relationalSeedTypes(intent, registeredTypes);
    if (returnObjectTypes.length === 0) {
      trace.relational = {
        intent: intent.kind,
        seed_phrases: intent.seedPhrases.length + intent.focusPhrases.length,
        seeds: 0,
        results: 0,
        hops: 0,
      };
      return [];
    }

    const seeds = await this.resolveRelationalSeedPhrases(
      input.spaceId,
      input.viewerUserId,
      input.agentId,
      seedTypes,
      [],
      intent.seedPhrases,
      controls.maxResults,
      cache,
      scope,
    );
    if (seeds.length === 0) {
      trace.relational = {
        intent: intent.kind,
        seed_phrases: intent.seedPhrases.length + intent.focusPhrases.length,
        seeds: 0,
        results: 0,
        hops: 0,
      };
      return [];
    }

    const targetOnlySeedSearch = this.usesOnlyTargetSeedTypes(intent, seedTypes);
    if (targetOnlySeedSearch) {
      const directTargets = seeds
        .filter((seed) => returnObjectTypes.includes(seed.objectType) && objectProfileMatches(seed, controls.objectProfiles))
        .map((seed, index) => ({
          ...seed,
          arm: "relational",
          matchedFields: [
            ...new Set([
              ...seed.matchedFields,
              "relational_intent",
              `relational:${intent.kind}`,
              "relational_direct_target",
            ]),
          ],
          rank: index + 1,
        }));
      trace.relational = {
        intent: intent.kind,
        seed_phrases: intent.seedPhrases.length + intent.focusPhrases.length,
        seeds: seeds.length,
        results: directTargets.length,
        hops: 0,
      };
      return directTargets;
    }

    const requiresFocus = intent.kind === "connection" && intent.focusPhrases.length > 0;
    const focus = requiresFocus
      ? await this.resolveRelationalSeedPhrases(
          input.spaceId,
          input.viewerUserId,
          input.agentId,
          seedTypes,
          [],
          intent.focusPhrases,
          controls.maxResults,
          cache,
          scope,
        )
      : [];
    if (requiresFocus && focus.length === 0) {
      trace.relational = {
        intent: intent.kind,
        seed_phrases: intent.seedPhrases.length + intent.focusPhrases.length,
        seeds: seeds.length,
        results: 0,
        hops: 0,
      };
      return [];
    }
    const focusRefs = focus.length ? new Set(focus.map(candidateKey)) : undefined;
    const walked = await this.walkGraph({
      spaceId: input.spaceId,
      expandObjectTypes: registeredTypes,
      returnObjectTypes,
      returnObjectProfiles: controls.objectProfiles,
      seeds,
      initialVisitedRefs: seeds.map(candidateKey),
      maxResults: controls.maxResults,
      viewerUserId: input.viewerUserId,
      cache,
      arm: "relational",
      matchedFields: ["retrieval_edge", "relational_intent", `relational:${intent.kind}`],
      returnRefs: focusRefs,
      agentId: input.agentId,
      scope,
    });
    trace.relational = {
      intent: intent.kind,
      seed_phrases: intent.seedPhrases.length + intent.focusPhrases.length,
      seeds: seeds.length + focus.length,
      results: walked.candidates.length,
      hops: walked.candidates.length > 0 ? maxVisibleGraphHop(walked.candidates) : 0,
    };
    return walked.candidates;
  }

  private relationalReturnTypes(
    intent: RelationalIntent,
    requestedTypes: RetrievalObjectType[],
    registeredTypes: RetrievalObjectType[],
  ): RetrievalObjectType[] {
    const requested = new Set(requestedTypes);
    const registered = new Set(registeredTypes);
    const targets = intent.targetObjectTypes ?? requestedTypes;
    return targets.filter((type) => requested.has(type) && registered.has(type));
  }

  private relationalSeedTypes(
    intent: RelationalIntent,
    registeredTypes: RetrievalObjectType[],
  ): RetrievalObjectType[] {
    if (!intent.targetObjectTypes?.length) return registeredTypes;
    const targets = new Set(intent.targetObjectTypes);
    const nonTargets = registeredTypes.filter((type) => !targets.has(type));
    return nonTargets.length ? nonTargets : registeredTypes;
  }

  private usesOnlyTargetSeedTypes(
    intent: RelationalIntent,
    seedTypes: RetrievalObjectType[],
  ): boolean {
    if (!intent.targetObjectTypes?.length) return false;
    const targets = new Set(intent.targetObjectTypes);
    return seedTypes.length > 0 && seedTypes.every((type) => targets.has(type));
  }

  private async resolveRelationalSeedPhrases(
    spaceId: string,
    viewerUserId: string,
    agentId: string | null | undefined,
    objectTypes: RetrievalObjectType[],
    objectProfiles: string[],
    phrases: string[],
    maxResults: number,
    cache: Map<string, RevalidatedObject | null>,
    scope?: CandidateScopeGate,
  ): Promise<SearchCandidate[]> {
    const candidates: SearchCandidate[] = [];
    for (const phrase of phrases) {
      const normalized = normalizeAlias(phrase);
      if (normalized) {
        candidates.push(...await this.exactAliasArm(spaceId, objectTypes, objectProfiles, normalized, maxResults, undefined, scope));
      }
      candidates.push(...await this.lexicalArm(spaceId, objectTypes, objectProfiles, phrase, maxResults, scope));
    }
    await this.revalidateCandidates(candidates, viewerUserId, spaceId, cache, agentId);
    return pickGraphSeeds(candidates.filter(candidate => {
      const row = cache.get(candidateKey(candidate));
      return row && exactEvidenceIsCurrent(candidate, row);
    }), cache);
  }

  private async walkGraph(options: GraphWalkOptions): Promise<GraphWalkResult> {
    const fetchLimit = armFetchLimit(options.maxResults);
    const returnTypes = new Set(options.returnObjectTypes);
    const visited = new Set<string>(options.initialVisitedRefs);
    const seeds = options.scope ? await options.scope.filter(options.seeds) : options.seeds;
    let frontier = seeds.map(candidateKey);
    const out: SearchCandidate[] = [];
    let rank = 0;
    let hopsWalked = 0;

    for (let hop = 1; hop <= GRAPH_MAX_HOPS && frontier.length > 0 && out.length < fetchLimit; hop += 1) {
      const { neighbors, inScope } = await this.graphHopWithinScope(options, frontier, [...visited], fetchLimit);
      if (neighbors.length === 0) break;
      const nextFrontier: string[] = [];
      for (const neighbor of neighbors) {
        const key = candidateKey(neighbor);
        if (visited.has(key)) continue;
        visited.add(key);
        if (!options.cache.get(key)) continue; // not readable ⇒ not returned, not expanded
        if (inScope && !inScope.has(key)) continue; // out of scope ⇒ not returned, not expanded

        const canReturn =
          returnTypes.has(neighbor.objectType) &&
          objectProfileMatches(neighbor, options.returnObjectProfiles) &&
          (!options.returnRefs || options.returnRefs.has(key));
        if (canReturn && out.length < fetchLimit) {
          rank += 1;
          out.push({
            ...neighbor,
            arm: options.arm,
            matchedFields: [...new Set([...options.matchedFields, ...neighbor.matchedFields])],
            rank,
            // Decay confidence with hop distance; closer relations are stronger.
            evidence: {
              ...neighbor.evidence,
              graph_hop: hop,
              confidence: clamp(neighbor.evidence.confidence ?? 0.65, 0, 1) / hop,
            },
          });
        }
        nextFrontier.push(key);
      }
      if (nextFrontier.length > 0) hopsWalked = hop;
      frontier = nextFrontier;
    }

    return { candidates: out, hopsWalked };
  }

  /**
   * One hop's neighbors, each revalidated before it can be returned OR
   * expanded from (invariant 4). Scope, like readability, is decided per hop
   * before a neighbor is used, and before the hop's limit: SQL applies the
   * scope's refs, and an opaque scope reads further pages (bounded) until the
   * hop has `limit` readable in-scope neighbors. Every row read is returned so
   * the caller marks it visited.
   */
  private async graphHopWithinScope(
    options: GraphWalkOptions,
    frontier: string[],
    excludeRefs: string[],
    limit: number,
  ): Promise<{ neighbors: SearchCandidate[]; inScope: Set<string> | null }> {
    const scopeRefs = options.scope?.sqlRefParams() ?? NO_SCOPE_REFS;
    const neighbors: SearchCandidate[] = [];
    const inScope = options.scope ? new Set<string>() : null;
    const pages = options.scope ? SCOPED_FETCH_MAX_PAGES : 1;
    for (let index = 0; index < pages; index += 1) {
      const rows = await this.graphNeighborsOneHop(
        options.spaceId, options.expandObjectTypes, frontier, excludeRefs, limit, scopeRefs, index * limit,
      );
      await this.revalidateCandidates(rows, options.viewerUserId, options.spaceId, options.cache, options.agentId);
      neighbors.push(...rows);
      if (options.scope && inScope) {
        const readable = rows.filter((neighbor) => options.cache.get(candidateKey(neighbor)));
        for (const neighbor of await options.scope.filter(readable)) inScope.add(candidateKey(neighbor));
      }
      if (rows.length < limit || (inScope && inScope.size >= limit)) break;
    }
    return { neighbors, inScope };
  }

  /** One hop of graph expansion: neighbors of `frontierRefs`, excluding `excludeRefs`. */
  private async graphNeighborsOneHop(
    spaceId: string,
    objectTypes: RetrievalObjectType[],
    frontierRefs: string[],
    excludeRefs: string[],
    limit: number,
    scopeRefs: [string[] | null, string[] | null] = NO_SCOPE_REFS,
    offset = 0,
  ): Promise<SearchCandidate[]> {
    const result = await this.db.query<GraphCandidateRow>(
      `WITH neighbors AS (
         SELECT ro.object_type, ro.object_id,
                CASE WHEN sok.id IS NULL THEN NULL ELSE ro.object_profile END AS object_profile,
                sok.label AS object_profile_label,
                ro.title, ro.source_connection_ids_json,
                rc.plain_text AS snippet,
                e.link_type,
                e.edge_origin,
                e.confidence AS edge_confidence,
                COALESCE(ro.source_updated_at, ro.updated_at) AS updated_at
           FROM retrieval_edges e
           JOIN retrieval_objects ro
             ON ro.space_id = e.space_id
            AND (
              (ro.object_type = e.to_object_type AND ro.object_id = e.to_object_id)
              OR (ro.object_type = e.from_object_type AND ro.object_id = e.from_object_id)
            )
           LEFT JOIN space_object_profiles sok
             ON sok.space_id = ro.space_id
            AND sok.base_object_type = ro.object_type
            AND sok.key = ro.object_profile
            AND sok.status = 'active'
           LEFT JOIN LATERAL (
             SELECT plain_text
               FROM retrieval_chunks
              WHERE retrieval_object_id = ro.id
              ORDER BY chunk_index ASC
              LIMIT 1
           ) rc ON true
          WHERE e.space_id = $1
            AND ro.object_type = ANY($2::retrieval_object_type[])
            AND e.edge_status <> 'rejected'
            AND (
              (e.from_object_type || ':' || e.from_object_id) = ANY($3::text[])
              OR (e.to_object_type || ':' || e.to_object_id) = ANY($3::text[])
            )
            AND NOT ((ro.object_type || ':' || ro.object_id) = ANY($4::text[]))
            ${scopeRefsPredicate("(ro.object_type || ':' || ro.object_id)", "$6", "$7")}
       ),
       best AS (
         SELECT DISTINCT ON (object_type, object_id)
                object_type, object_id, object_profile, object_profile_label, title, source_connection_ids_json, snippet, link_type, edge_origin, edge_confidence, updated_at
           FROM neighbors
          ORDER BY object_type, object_id, edge_confidence DESC NULLS LAST, updated_at DESC, object_id ASC
       )
       SELECT object_type, object_id, object_profile, object_profile_label, title, source_connection_ids_json, snippet, link_type, edge_origin, edge_confidence, updated_at,
              row_number() OVER (
                ORDER BY edge_confidence DESC NULLS LAST, updated_at DESC, object_id ASC
              ) AS rank
         FROM best
        ORDER BY rank
        LIMIT $5 OFFSET $8`,
      [spaceId, objectTypes, frontierRefs, excludeRefs, limit, ...scopeRefs, offset],
    );
    return result.rows.map((row) => ({
      objectType: row.object_type,
      objectId: row.object_id,
      objectProfile: row.object_profile ?? null,
      objectProfileLabel: row.object_profile_label ?? null,
      title: row.title,
      snippet: row.snippet,
      matchedFields: ["retrieval_edge", `relation:${row.link_type}`],
      evidence: {
        kind: "graph_neighbor",
        field: row.link_type,
        source: row.edge_origin,
        confidence: typeof row.edge_confidence === "number" ? row.edge_confidence : 0.65,
      },
      rank: Number(row.rank),
      arm: "graph",
      updatedAt: row.updated_at ?? null,
      sourceConnectionIds: sourceConnectionIdsFromJson(row.source_connection_ids_json),
    }));
  }

  /**
   * One arm per rewrite variant: in parallel on a pool (each query checks out
   * its own connection), one after another on a caller's client or transaction
   * port, where an ANN page's transaction or savepoint must not interleave
   * with another variant's statements on the same connection.
   */
  private async eachVariant<T>(variants: string[], arm: (query: string) => Promise<T>): Promise<T[]> {
    if (independentPoolOrNull(this.db)) return Promise.all(variants.map(arm));
    const out: T[] = [];
    for (const variant of variants) out.push(await arm(variant));
    return out;
  }

  private async vectorArm(
    spaceId: string,
    viewerUserId: string,
    objectTypes: RetrievalObjectType[],
    objectProfiles: string[],
    query: string,
    maxResults: number,
    useCache: boolean,
    scope?: CandidateScopeGate,
    readable?: ReadableGate,
  ): Promise<SearchCandidate[]> {
    if (!this.queryEmbedder || !query) return [];
    let queryVector: number[] | null = null;
    try {
      queryVector = await this.queryEmbedder.embedQuery(spaceId, query, {
        cache: useCache,
        subjectUserId: viewerUserId,
      });
    } catch {
      queryVector = null;
    }
    if (!queryVector || queryVector.length === 0) return [];
    const queryDimensions = queryVector.length;
    const fetchLimit = armFetchLimit(maxResults);
    // The `nearest` CTE computes pgvector cosine distance, narrowing by space,
    // object type, and embedding_dimensions, over-fetches chunks, dedups to the
    // best chunk per object, then joins retrieval_objects only for the final
    // set's title. For ANN-indexed dimensions it casts to `halfvec` with a
    // CONSTANT dimension and a literal `embedding_dimensions = D` predicate so the
    // partial HNSW index (ix_retrieval_chunks_embedding_hnsw_D) is used; other
    // dimensions fall back to the exact `vector` scan. `queryDimensions` is a
    // vector length (trusted integer), and only inlined when it is a registered
    // ANN dimension, so the cast/predicate literals are not user-controlled.
    const useAnn = ANN_HALFVEC_DIMENSIONS.has(queryDimensions);
    const distanceExpr = useAnn
      ? `rc.embedding::halfvec(${queryDimensions}) <=> $3::halfvec(${queryDimensions})`
      : `rc.embedding <=> $3::vector`;
    const dimPredicate = useAnn ? `rc.embedding_dimensions = ${queryDimensions}` : `rc.embedding_dimensions = $4`;
    const objectProfileParamIndex = useAnn ? "$4" : "$5";
    const limitParam = useAnn ? "$5" : "$6";
    const [allowedParam, excludedParam] = useAnn ? ["$6", "$7"] : ["$7", "$8"];
    const objectProfileParam = objectProfileFilterParam(objectProfiles);
    const refs = scope?.sqlRefParams() ?? NO_SCOPE_REFS;
    const params = (size: number) => useAnn
      ? [spaceId, objectTypes, toVectorLiteral(queryVector), objectProfileParam, size, ...refs]
      : [spaceId, objectTypes, toVectorLiteral(queryVector), queryDimensions, objectProfileParam, size, ...refs];
    return fetchVectorWindows(fetchLimit, scope, async (size) => {
      const query = (db: Queryable) => db.query<VectorCandidateRow>(
       `WITH nearest AS (
         SELECT rc.retrieval_object_id, rc.object_type, rc.object_id, rc.plain_text,
                ${distanceExpr} AS distance
           FROM retrieval_chunks rc
           JOIN retrieval_objects ro_filter
             ON ro_filter.id = rc.retrieval_object_id
            AND ro_filter.space_id = rc.space_id
           LEFT JOIN space_object_profiles sok_filter
             ON sok_filter.space_id = ro_filter.space_id
            AND sok_filter.base_object_type = ro_filter.object_type
            AND sok_filter.key = ro_filter.object_profile
            AND sok_filter.status = 'active'
          WHERE rc.space_id = $1
            AND rc.object_type = ANY($2::retrieval_object_type[])
            AND rc.embedding IS NOT NULL
            AND ${dimPredicate}
            AND (${objectProfileParamIndex}::varchar[] IS NULL OR (ro_filter.object_profile = ANY(${objectProfileParamIndex}::varchar[]) AND sok_filter.id IS NOT NULL))
            ${scopeRefsPredicate("(ro_filter.object_type || ':' || ro_filter.object_id)", allowedParam, excludedParam)}
          ORDER BY ${distanceExpr}
          LIMIT ${limitParam}
       ),
       best AS (
         SELECT DISTINCT ON (object_type, object_id)
                retrieval_object_id, object_type, object_id, plain_text, distance
           FROM nearest
          ORDER BY object_type, object_id, distance ASC
       )
       SELECT b.object_type, b.object_id,
              CASE WHEN sok.id IS NULL THEN NULL ELSE ro.object_profile END AS object_profile,
              sok.label AS object_profile_label,
              ro.title, ro.source_connection_ids_json, b.plain_text AS snippet, b.distance,
              COALESCE(ro.source_updated_at, ro.updated_at) AS updated_at,
              row_number() OVER (ORDER BY b.distance ASC, b.object_id COLLATE "C" ASC, b.object_type::text COLLATE "C" ASC) AS rank,
              (SELECT count(*) FROM nearest)::int AS window_chunks
         FROM best b
         JOIN retrieval_objects ro
           ON ro.id = b.retrieval_object_id AND ro.space_id = $1
         LEFT JOIN space_object_profiles sok
           ON sok.space_id = ro.space_id
          AND sok.base_object_type = ro.object_type
          AND sok.key = ro.object_profile
          AND sok.status = 'active'
        WHERE (${objectProfileParamIndex}::varchar[] IS NULL OR (ro.object_profile = ANY(${objectProfileParamIndex}::varchar[]) AND sok.id IS NOT NULL))
        ORDER BY rank`,
      params(size),
    );
      const rows = (useAnn ? await withIterativeAnnScan(this.db, query) : await query(this.db)).rows;
      // A window counts chunks; an object with several near chunks makes it
      // yield fewer objects than it held, which is not the end.
      return {
        hasMore: (rows[0]?.window_chunks ?? 0) >= size,
        hits: rows.map((row) => ({ distance: Number(row.distance), candidate: {
      objectType: row.object_type,
      objectId: row.object_id,
      objectProfile: row.object_profile ?? null,
      objectProfileLabel: row.object_profile_label ?? null,
      title: row.title,
      snippet: row.snippet,
      matchedFields: ["embedding"],
      evidence: {
        kind: "vector_match",
        field: "embedding",
        source: "vector",
        confidence: similarityFromDistance(Number(row.distance)),
      },
      rank: Number(row.rank),
      arm: "vector",
      updatedAt: row.updated_at ?? null,
      sourceConnectionIds: sourceConnectionIdsFromJson(row.source_connection_ids_json),
      // Carried separately from evidence.confidence for the post-RRF cosine blend
      // since fusion may overwrite this candidate's evidence.
      vectorSimilarity: similarityFromDistance(Number(row.distance)),
        } })),
      };
    }, readable);
  }

  private async loadProjectedTarget(
    spaceId: string,
    objectType: RetrievalObjectType,
    objectId: string,
  ): Promise<SearchCandidate | null> {
    if (!this.registry.objectTypes().includes(objectType)) return null;
    const result = await this.db.query<RetrievalCandidateRow>(
      `SELECT ro.object_type, ro.object_id,
              CASE WHEN sok.id IS NULL THEN NULL ELSE ro.object_profile END AS object_profile,
              sok.label AS object_profile_label,
              ro.title, ro.source_connection_ids_json,
              rc.plain_text AS snippet,
              NULL::text AS matched_text,
              NULL::text AS matched_field,
              COALESCE(ro.source_updated_at, ro.updated_at) AS updated_at,
              1 AS rank
         FROM retrieval_objects ro
         LEFT JOIN space_object_profiles sok
           ON sok.space_id = ro.space_id
          AND sok.base_object_type = ro.object_type
          AND sok.key = ro.object_profile
          AND sok.status = 'active'
         LEFT JOIN LATERAL (
           SELECT plain_text
             FROM retrieval_chunks
            WHERE retrieval_object_id = ro.id
            ORDER BY chunk_index ASC
            LIMIT 1
         ) rc ON true
        WHERE ro.space_id = $1
          AND ro.object_type = $2
          AND ro.object_id = $3
        LIMIT 1`,
      [spaceId, objectType, objectId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      objectType: row.object_type,
      objectId: row.object_id,
      objectProfile: row.object_profile ?? null,
      objectProfileLabel: row.object_profile_label ?? null,
      title: row.title,
      snippet: row.snippet,
      matchedFields: [],
      evidence: { kind: "weak_match", source: "diagnose", confidence: 0 },
      rank: 1,
      arm: "diagnose",
      updatedAt: row.updated_at ?? null,
      sourceConnectionIds: sourceConnectionIdsFromJson(row.source_connection_ids_json),
    };
  }

  /**
   * Query-rewrite "discovery" results, kept SEPARATE from the primary list. The
   * rewriter rephrases the original query; each variant is searched through the
   * free-text arms (lexical, + vector in hybrid tiers), fused, revalidated,
   * visible-set ranked, and returned.
   * Results already in the primary list are excluded so this section only surfaces
   * ADDITIONAL matches. It is deliberately NOT reranked or feedback-boosted and is
   * never co-ranked with the primary results (the caller shows it apart). Only the
   * query string is sent to the rewriter; no candidate content.
   */
  private async runRewriteSection(
    input: SearchInput,
    controls: RetrievalControls,
    trace: RetrievalTrace,
  ): Promise<RankedCandidates | null> {
    const { query, objectTypes, objectProfiles, maxResults, runVector, useCache, rankingCfg } = controls;
    let variants: string[] | null = null;
    try {
      variants = await this.queryRewriter!.rewrite(input.spaceId, input.viewerUserId, query);
    } catch {
      variants = null;
    }
    // Drop the original (index 0) — the primary list already covers it.
    const variantQueries = mergeRewriteVariants(query, variants ?? []).slice(1);
    trace.rewrite = { variants: variantQueries.length, applied: variantQueries.length > 0 };
    if (variantQueries.length === 0) return null;

    // The caller's scope binds the variants exactly as it binds the primary list.
    const scope = input.candidateScope ? new CandidateScopeGate(input.candidateScope) : undefined;
    const lexical = (
      await this.eachVariant(variantQueries, (q) => this.lexicalArm(input.spaceId, objectTypes, objectProfiles, q, maxResults, scope))
    ).flat();
    const vector = runVector
      ? (
          await this.eachVariant(variantQueries, (q) => this.vectorArm(
              input.spaceId,
              input.viewerUserId,
              objectTypes,
              objectProfiles,
              q,
              maxResults,
              useCache,
              scope,
            ))
        ).flat()
      : [];
    const allFused = fuseCandidates([...maxPoolPerObject(lexical), ...maxPoolPerObject(vector)]);
    const fused = scope ? await scope.filter(allFused) : allFused;
    const cache = await this.revalidateCandidates(fused, input.viewerUserId, input.spaceId, undefined, input.agentId);
    const visible = applyRankingSignals(
      collectVisibleCandidates(fused, cache, trace),
      query,
      Date.now(),
      rankingCfg,
    );
    return { visible, revalidationCache: cache };
  }

  /**
   * Rerank the visible candidates with the injected LLM reranker. Only the
   * already-revalidated top-N window is sent, and each candidate's text comes
   * from the live-revalidated content in `cache` (never the raw projection
   * chunk), so a redacted object contributes its visible title with null text
   * and no unreadable content can ever leave the process (invariant 1). Any
   * failure or empty result keeps the prior fused order.
   */
  private async runRerank(
    spaceId: string,
    viewerUserId: string,
    agentId: string | null | undefined,
    query: string,
    visible: ScoredCandidate[],
    cache: Map<string, RevalidatedObject | null>,
    maxResults: number,
    trace: RetrievalTrace,
  ): Promise<ScoredCandidate[]> {
    if (!this.reranker || visible.length === 0) return visible;
    const windowSize = rerankWindowSize(visible.length, maxResults, this.rerankConfig);
    // Build from the live-revalidated title/text only — never the projection chunk
    // (invariant 1). `visible` should have a cache entry (`collectVisible` kept
    // exactly those). Do not read the projection when the cache entry is missing.
    // That leaks projection text or throws mid-search.
    // Token budget: the window shares one payload budget (`boundRerankTexts`),
    // so every candidate is judged on some of its text and the whole payload
    // stays bounded however long the revalidated texts are.
    // Rechecked live just before the send: a candidate whose title, text or
    // Source lineage changed since it was revalidated, or that the viewer or
    // Agent may no longer read, is not sent.
    // A candidate that failed or drifted is also dropped from the result and
    // its cached content cleared, so neither the response nor a Brief built
    // from this pass carries what the live recheck no longer releases.
    // Only the window that was rechecked is sent: a dropped candidate's place
    // is not backfilled from past the window, whose candidates were never
    // rechecked live. The survivors stay the head of `visible` in their order.
    const checked = visible.slice(0, windowSize);
    const stale = await this.dropStaleCandidates(checked, viewerUserId, spaceId, agentId, cache);
    const survivors = checked.filter((candidate) => !stale.has(candidateKey(candidate)));
    if (stale.size) visible = [...survivors, ...visible.slice(windowSize)];
    const sentWindow = survivors.length;
    const windowed = survivors.flatMap((candidate) => {
      const revalidated = cache.get(candidateKey(candidate));
      return revalidated ? [{ candidate, revalidated }] : [];
    });
    if (!windowed.length) {
      trace.rerank = { sent: 0, applied: false };
      return visible;
    }
    const bounded = boundRerankTexts(
      windowed.map(({ revalidated }) => ({ title: revalidated.title, text: revalidated.text })),
      query,
      this.rerankConfig.maxCandidateTextChars,
      this.rerankConfig.maxPayloadChars,
    );
    const truncated = bounded.truncated;
    const rerankCandidates: RerankCandidate[] = windowed.map(({ candidate, revalidated }, index) => ({
      objectType: candidate.objectType,
      objectId: candidate.objectId,
      title: revalidated.title,
      text: bounded.texts[index]!,
      sourceConnectionIds: liveSourceConnectionIds(candidate, revalidated),
    }));
    let scores: RerankScore[] | null = null;
    try {
      scores = await this.reranker.rerank(
        spaceId,
        viewerUserId,
        query,
        rerankCandidates,
        await this.egressPolicyForSourcePayload(spaceId, windowed.map(({candidate, revalidated}) => ({objectType:candidate.objectType,objectId:candidate.objectId,...revalidated,sourceConnectionIds:liveSourceConnectionIds(candidate, revalidated)}))),
      );
    } catch {
      scores = null;
    }
    const applied = Boolean(scores && scores.length);
    trace.rerank = { sent: rerankCandidates.length, applied, ...(truncated ? { truncated } : {}) };
    if (!scores || scores.length === 0) return visible;
    const reranked = applyRerank(visible, scores, sentWindow);
    trace.rerank.moved = countMoved(visible, reranked, sentWindow);
    return reranked;
  }

  /**
   * Recheck the selected primary and rewrite pages together after ranking
   * and provider work. Each round checks the entire proposed response, so
   * adding a replacement also checks the survivors against the new snapshot.
   */
  private async recheckReturned(
    visible: ScoredCandidate[],
    input: Pick<SearchInput, "spaceId" | "viewerUserId" | "agentId">,
    cache: Map<string, RevalidatedObject | null>,
    maxResults: number,
    rewrite?: RankedCandidates | null,
  ): Promise<ScoredCandidate[]> {
    let previousPrimary = new Set<string>();
    let previousRewrite = new Set<string>();
    for (;;) {
      const primaryPage = visible.filter(candidate => cache.get(candidateKey(candidate))).slice(0, maxResults);
      const primaryKeys = new Set(primaryPage.map(candidateKey));
      const rewritePage = rewrite
        ? rewrite.visible.filter(candidate => {
          const key = candidateKey(candidate);
          return !primaryKeys.has(key) && rewrite.revalidationCache.get(key);
        }).slice(0, maxResults)
        : [];
      const window = [...primaryPage, ...rewritePage];
      if (primaryPage.every(candidate => previousPrimary.has(candidateKey(candidate))) &&
          rewritePage.every(candidate => previousRewrite.has(candidateKey(candidate)))) return visible;

      const windowCache = new Map(primaryPage.map(candidate => [candidateKey(candidate), cache.get(candidateKey(candidate)) ?? null]));
      for (const candidate of rewritePage) {
        const key = candidateKey(candidate);
        windowCache.set(key, rewrite?.revalidationCache.get(key) ?? null);
      }
      const stale = await this.dropStaleCandidates(
        window, input.viewerUserId, input.spaceId, input.agentId, windowCache,
      );
      if (!stale.size) return visible;
      for (const key of stale) {
        cache.set(key, null);
        rewrite?.revalidationCache.set(key, null);
      }
      visible = visible.filter(candidate => !stale.has(candidateKey(candidate)));
      // A rewrite hit can move into the primary page. Even if it was checked
      // as a rewrite hit, its primary snapshot must pass on its own.
      previousPrimary = primaryKeys;
      previousRewrite = new Set(rewritePage.map(candidateKey));
    }
  }

  /**
   * The final page's reply authorization: the reply authority pins the page's
   * exact publications and its own authority in one transaction, and the same
   * live comparison as `dropStaleCandidates` runs under those locks. Withheld
   * keys are cleared from each candidate's cache. Returns them.
   */
  private async authorizeReply(
    input: Pick<SearchInput, "spaceId" | "viewerUserId" | "agentId">,
    page: readonly { candidate: ScoredCandidate; cache: Map<string, RevalidatedObject | null> }[],
  ): Promise<ReadonlySet<string>> {
    const window = page.map(({ candidate }) => candidate);
    const refs = page.map(({ candidate, cache }) => ({
      object_type: candidate.objectType,
      object_id: candidate.objectId,
      ...cache.get(candidateKey(candidate))?.summaryPublication,
    }));
    const withheld = await this.replyAuthority!([{ registry: this.registry, refs }], tx => this.dropStaleCandidates(
      window, input.viewerUserId, input.spaceId, input.agentId,
      // A fresh copy per attempt: the authority may retry its transaction.
      new Map(page.map(({ candidate, cache }) => [candidateKey(candidate), cache.get(candidateKey(candidate)) ?? null])),
      tx,
    ));
    for (const { candidate, cache } of page) if (withheld.has(candidateKey(candidate))) cache.set(candidateKey(candidate), null);
    return withheld;
  }

  /**
   * Rechecks `window` live just before its content is sent anywhere: a
   * candidate whose title, text or Source lineage changed since it was
   * revalidated, or that the viewer or Agent may no longer read, is stale.
   * Its cache entry is cleared (`null`), so no later reader of this pass's
   * cache — the response items, a Brief — can carry it. Returns the stale keys.
   */
  private async dropStaleCandidates(
    window: readonly ScoredCandidate[],
    viewerUserId: string,
    spaceId: string,
    agentId: string | null | undefined,
    cache: Map<string, RevalidatedObject | null>,
    /** The caller's locked transaction; otherwise one read snapshot. */
    tx?: Queryable,
  ): Promise<Set<string>> {
    const stale = new Set<string>();
    if (!window.length) return stale;
    const current = tx
      ? await this.revalidateCandidates(window, viewerUserId, spaceId, new Map(), agentId, tx)
      : await withReadSnapshot(this.db, db =>
        this.revalidateCandidates(window, viewerUserId, spaceId, new Map(), agentId, db)
      );
    for (const candidate of window) {
      const key = candidateKey(candidate);
      const revalidated = cache.get(key), now = current.get(key);
      if (revalidated && now && exactEvidenceIsCurrent(candidate, now) && sameRevalidation(candidate, revalidated, now)) continue;
      stale.add(key);
      cache.set(key, null);
    }
    return stale;
  }

  private async revalidateCandidates(
    candidates: readonly ReleaseCandidate[],
    viewerUserId: string,
    spaceId: string,
    cache: Map<string, RevalidatedObject | null> = new Map(),
    agentId?: string | null,
    db = this.db,
  ): Promise<Map<string, RevalidatedObject | null>> {
    const byType = new Map<RetrievalObjectType, string[]>();
    const seen = new Set<string>();
    const pending: ReleaseCandidate[] = [];
    for (const candidate of candidates) {
      const key = candidateKey(candidate);
      if (cache.has(key) || seen.has(key)) continue;
      seen.add(key);
      pending.push(candidate);
      const ids = byType.get(candidate.objectType) ?? [];
      ids.push(candidate.objectId);
      byType.set(candidate.objectType, ids);
    }

    for (const [objectType, objectIds] of byType) {
      const adapter = this.registry.adapterFor(objectType);
      if (!adapter) {
        for (const objectId of objectIds) cache.set(`${objectType}:${objectId}`, null);
        continue;
      }

      if (adapter.revalidateMany) {
        const readable = await adapter.revalidateMany(
          db,
          spaceId,
          objectType,
          objectIds,
          viewerUserId,
        );
        for (const objectId of objectIds) {
          cache.set(`${objectType}:${objectId}`, readable.get(objectId) ?? null);
        }
        continue;
      }

      for (const objectId of objectIds) {
        cache.set(
          `${objectType}:${objectId}`,
          await adapter.revalidate(db, spaceId, objectType, objectId, viewerUserId),
        );
      }
    }
    // The Source read policy judges each object's live lineage when its adapter resolved one.
    const live = pending.map(candidate => ({ ...candidate, sourceConnectionIds: liveSourceConnectionIds(candidate, cache.get(candidateKey(candidate))) }));
    await this.enforceSourceReadPolicy(live, viewerUserId, spaceId, agentId, cache, db);
    return cache;
  }

  private async enforceSourceReadPolicy(
    candidates: readonly ReleaseCandidate[],
    viewerUserId: string,
    spaceId: string,
    agentId: string | null | undefined,
    cache: Map<string, RevalidatedObject | null>,
    db: Queryable,
  ): Promise<void> {
    const sourceIds = uniqueSourceConnectionIds(candidates);
    if (sourceIds.length === 0) return;
    const snapshots = await loadSourcePolicySnapshots(db, spaceId, sourceIds);
    const viewerSpaceRole = await loadViewerSpaceRole(db, spaceId, viewerUserId);
    for (const candidate of candidates) {
      const key = candidateKey(candidate);
      const candidateSourceIds = candidate.sourceConnectionIds ?? [];
      if (!cache.get(key) || candidateSourceIds.length === 0) continue;
      const allowed = candidateSourceIds.every((sourceId) => {
        const snapshot = snapshots.get(sourceId);
        return snapshot
          ? sourcePolicyAllowsRead(snapshot, { viewerUserId, agentId, viewerSpaceRole })
          : false;
      });
      if (allowed) continue;
      cache.set(key, null);
    }
  }

  private async egressPolicyForSourcePayload(
    spaceId: string,
    candidates: readonly import("./egress/egressPolicy.js").RetrievalSendCandidate[],
  ): Promise<RetrievalEgressPolicy> {
    const sourceIds = uniqueSourceConnectionIds(candidates);
    const policy = {...this.egressPolicy, ...(this.sendAuthority ? {authorizeSend:this.sendAuthority(candidates)} : {})};
    if (sourceIds.length === 0) return policy;
    const snapshots = await loadSourcePolicySnapshots(this.db, spaceId, sourceIds);
    return {
      ...policy,
      sourcePolicies: sourceEgressPoliciesForSnapshots(snapshots),
      payloadSourceConnectionIds: sourceIds,
    };
  }

  private sanitizeObjectTypes(objectTypes: RetrievalObjectType[] | undefined): RetrievalObjectType[] {
    const registered = this.registry.objectTypes();
    if (!objectTypes?.length) return registered;
    return registered.filter((type) => objectTypes.includes(type));
  }
}

function sanitizeObjectProfiles(objectProfiles: string[] | undefined): string[] {
  if (!objectProfiles?.length) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of objectProfiles) {
    if (typeof value !== "string") continue;
    const key = value.trim();
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= 20) break;
  }
  return out;
}

function objectProfileFilterParam(objectProfiles: readonly string[]): string[] | null {
  return objectProfiles.length > 0 ? [...objectProfiles] : null;
}

function objectProfileMatches(
  candidate: Pick<SearchCandidate, "objectProfile">,
  objectProfiles: readonly string[],
): boolean {
  if (objectProfiles.length === 0) return true;
  return Boolean(candidate.objectProfile && objectProfiles.includes(candidate.objectProfile));
}

/** Aggregate-safe histogram of the visible candidates' final scores. */
function scoreBucketHistogram(visible: readonly ScoredCandidate[]): Record<string, number> {
  const buckets: Record<string, number> = {};
  for (const candidate of visible) {
    const bucket = scoreBucket(candidate.score);
    buckets[bucket] = (buckets[bucket] ?? 0) + 1;
  }
  return buckets;
}

/** Count windowed candidates whose position changed after rerank. */
function countMoved(
  before: readonly ScoredCandidate[],
  after: readonly ScoredCandidate[],
  windowSize: number,
): number {
  const beforeIndex = new Map<string, number>();
  before.slice(0, windowSize).forEach((candidate, index) => beforeIndex.set(candidateKey(candidate), index));
  let moved = 0;
  after.slice(0, windowSize).forEach((candidate, index) => {
    const prior = beforeIndex.get(candidateKey(candidate));
    if (prior !== undefined && prior !== index) moved += 1;
  });
  return moved;
}

/** What the read gate needs from a candidate: its identity and Source lineage. */
type ReleaseCandidate = Pick<SearchCandidate, "objectType" | "objectId" | "sourceConnectionIds">;

function uniqueSourceConnectionIds(
  refs: readonly { sourceConnectionIds?: readonly string[] }[],
): string[] {
  const out: string[] = [];
  for (const ref of refs) {
    for (const sourceId of ref.sourceConnectionIds ?? []) {
      if (sourceId && !out.includes(sourceId)) out.push(sourceId);
    }
  }
  return out;
}

function runtimeMechanicShipped(
  config: RetrievalRuntimeRankingConfig,
  mechanic: "visible_edge_backlink" | "candidate_owned_salience" | "richer_dedup" | "autocut",
): boolean {
  return config.mechanics[mechanic]?.state === "shipped";
}

function candidateOwnedSalienceBoost(candidate: ScoredCandidate): number {
  const confidence = typeof candidate.evidence.confidence === "number" && Number.isFinite(candidate.evidence.confidence)
    ? Math.max(0, Math.min(1, candidate.evidence.confidence))
    : 0.5;
  const confidenceLift = Math.max(0, confidence - 0.5) * 0.08;
  const fieldLift = Math.min(0.04, new Set(candidate.matchedFields).size * 0.01);
  const vectorLift = typeof candidate.vectorSimilarity === "number"
    ? Math.max(0, candidate.vectorSimilarity - 0.5) * 0.04
    : 0;
  const boost = 1 + confidenceLift + fieldLift + vectorLift;
  return boost > 1 && Number.isFinite(boost) ? boost : 1;
}

function richerDedupKey(candidate: ScoredCandidate): string | null {
  const title = normalizeTextForSearch(candidate.title);
  if (!title || title.length < 4) return null;
  return `${candidate.objectType}:${title}`;
}

function explainDiagnosticCodes(
  returned: RetrievalSearchResult | null,
  trace: RetrievalTrace,
  targetTypeRequested: boolean,
  returnedCount: number,
): string[] {
  const codes: string[] = [];
  if (returned) {
    codes.push("target_returned");
    if (returned.matched_fields.includes("embedding")) codes.push("vector_match");
    if (returned.matched_fields.some((field) => field.includes("relation") || field.includes("retrieval_edge"))) {
      codes.push("relation_signal");
    }
  } else {
    codes.push("visible_target_missed");
  }
  if (!targetTypeRequested) codes.push("target_type_not_requested");
  if (returnedCount === 0) codes.push("no_visible_results");
  if ((trace.arms.vector ?? 0) > 0) codes.push("vector_available");
  if ((trace.arms.graph ?? 0) > 0) codes.push("graph_available");
  if ((trace.arms.relational ?? 0) > 0) codes.push("relational_available");
  if (trace.rerank?.applied) codes.push("rerank_applied");
  return [...new Set(codes)].slice(0, 50);
}

function visibleArmCounts(visible: readonly ScoredCandidate[]): Record<string, number> {
  const counts: Record<string, number> = {
    exact: 0,
    lexical: 0,
    vector: 0,
    graph: 0,
    relational: 0,
  };
  for (const candidate of visible) {
    if (candidate.arm === "exact") counts.exact += 1;
    if (candidate.arm === "lexical") counts.lexical += 1;
    if (candidate.matchedFields.includes("embedding")) counts.vector += 1;
    if (candidate.matchedFields.includes("retrieval_edge")) counts.graph += 1;
    if (candidate.matchedFields.includes("relational_intent")) counts.relational += 1;
  }
  return counts;
}

function maxVisibleGraphHop(candidates: readonly SearchCandidate[]): number {
  let max = 0;
  for (const candidate of candidates) {
    const hop = Number(candidate.evidence.graph_hop ?? candidate.evidence.hop);
    if (Number.isFinite(hop) && hop > max) max = Math.floor(hop);
  }
  return max > 0 ? max : candidates.length > 0 ? 1 : 0;
}

function explainScoreBucket(score: number): string {
  if (score >= 0.75) return "ge_0_75";
  if (score >= 0.5) return "ge_0_50";
  if (score >= 0.25) return "ge_0_25";
  return "lt_0_25";
}

/** Whether a candidate reads the same now as when it was revalidated: title, text and live Source lineage. */
function sameRevalidation(candidate: ReleaseCandidate, before: RevalidatedObject, now: RevalidatedObject): boolean {
  const lineage = (value: RevalidatedObject) => [...liveSourceConnectionIds(candidate, value) ?? []].sort().join("\0");
  return before.title === now.title && before.text === now.text && lineage(before) === lineage(now)
    && before.summaryPublication?.publication_id === now.summaryPublication?.publication_id
    && before.summaryPublication?.source_draft_version === now.summaryPublication?.source_draft_version;
}

function exactEvidenceIsCurrent(candidate: Pick<SearchCandidate, "evidence">, row: RevalidatedObject): boolean {
  const evidence = candidate.evidence;
  if (row.exactAliases === undefined || evidence.source !== "exact") return true;
  // Match the raw evidence that would be returned, including its spelling and type.
  if (evidence.kind === "exact_title_match") return evidence.matched_text === row.title;
  return evidence.kind === "alias_hit" && evidence.matched_text !== undefined
    && row.exactAliases.includes(evidence.matched_text);
}

/**
 * The Source connections a candidate is judged and delivered by: the ones its
 * adapter resolved live at revalidation when it did, otherwise the projected
 * ones. A stale projection never outlives a lineage change.
 */
export function liveSourceConnectionIds(
  candidate: { sourceConnectionIds?: readonly string[] },
  revalidated: RevalidatedObject | null | undefined,
): string[] | undefined {
  return revalidated?.sourceConnectionIds ?? (candidate.sourceConnectionIds ? [...candidate.sourceConnectionIds] : undefined);
}
