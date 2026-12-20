import type {
  ContextItem,
  ContextTraceRetrievalOmitted,
  RetrievalObjectType,
  RetrievalSearchResponse,
} from "@rainver/protocol";
import { RUN_CONTEXT_TRACE_LIMITS } from "@rainver/protocol";
import { normalizeContextItem } from "./itemNormalizer.js";
import type { RetrievalEgressDestination } from "../retrieval/egress/egressPolicy.js";
import type { RetrievalCandidateScope } from "../retrieval/index.js";

export interface RuntimeContextRetrievalRequest {
  spaceId: string;
  userId: string;
  agentId: string;
  /** The executing Run; null for a preview, which releases nothing to an Agent. */
  runId?: string | null;
  executionControlSnapshotId: string;
  isolatedProjectId?: string;
  query: string;
  objectTypes?: RetrievalObjectType[];
  maxResults: number;
  mode: "exact" | "hybrid" | "broad";
  excludedRefs?: readonly { type: string; id: string }[];
  allowedRefs?: readonly { type: string; id: string }[];
  egressDestination?: RetrievalEgressDestination;
}

export interface RetrievalEnginePort {
  search(input: {
    spaceId: string;
    viewerUserId: string;
    agentId: string;
    isolatedProjectId?: string;
    query: string;
    objectTypes?: RetrievalObjectType[];
    maxResults: number;
    mode: "exact" | "lexical" | "hybrid" | "hybrid_rerank";
    includeTrace: true;
    auditAccessType: "context_injection";
    auditReason: string;
    /** The excluded/allowed refs, applied by search before ranking and truncation. */
    candidateScope?: RetrievalCandidateScope;
  }): Promise<RetrievalSearchResponse>;
  recordReads?(input: {
    spaceId: string;
    userId: string;
    agentId: string;
    runId: string | null;
    items: readonly RetrievalSearchResponse["items"][number][];
  }): Promise<void>;
}

export interface RetrievalContextAuthorizationPort {
  authorize(input: {
    request: RuntimeContextRetrievalRequest;
    result: RetrievalSearchResponse["items"][number];
  }): Promise<{
    sensitivity: ContextItem["sensitivity"];
    visibility: ContextItem["visibility"];
    ownerUserId: string | null;
    egressEligible: boolean;
    revalidation: Record<string, unknown> & { status: "live"; checked_at: string };
  }>;
}

/** The search service's own default and ceiling for one query. */
const DEFAULT_RETRIEVAL_RESULTS = 10;
const MAX_SCOPED_CANDIDATES = 50;
const SCOPED_OVERFETCH = 4;

export interface RetrievalCoordinatorDiagnostics {
  status: "executed" | "skipped";
  reason: string;
  mode: "exact" | "hybrid" | "broad";
  object_types: string[];
  max_results: number;
  isolated_project_id: string | null;
  authorized_candidates_found: number;
  selected_count: number;
  omitted_candidates: ContextTraceRetrievalOmitted[];
}

/** The only relevance-driven acquisition seam owned by Runtime Context. */
export class RetrievalCoordinator {
  constructor(
    private readonly retrieval: RetrievalEnginePort,
    private readonly authorization: RetrievalContextAuthorizationPort,
  ) {}

  async retrieve(input: RuntimeContextRetrievalRequest): Promise<{
    items: ContextItem[];
    trace: Record<string, unknown>;
    diagnostics: RetrievalCoordinatorDiagnostics;
  }> {
    if (input.maxResults === 0 || input.objectTypes?.length === 0) {
      return {
        items: [],
        trace: { skipped: "explicit_empty_retrieval_scope" },
        diagnostics: {
          status: "skipped",
          reason: "explicit_empty_retrieval_scope",
          mode: input.mode,
          object_types: [...(input.objectTypes ?? [])].slice(0, 16),
          max_results: input.maxResults,
          isolated_project_id: input.isolatedProjectId ?? null,
          authorized_candidates_found: 0,
          selected_count: 0,
          omitted_candidates: [],
        },
      };
    }
    // Search applies the scope (isolated Project, excluded/allowed refs) to
    // its candidates before ranking and truncation and at every graph hop, so
    // out-of-scope hits never take legitimate ones' slots. The same checks
    // run again below as the delivery check. A bounded larger pool still
    // widens the arms' own fetch limits, which are cut before scope.
    const wanted = input.maxResults ?? DEFAULT_RETRIEVAL_RESULTS;
    const scoped = !!input.isolatedProjectId || !!input.excludedRefs?.length || !!input.allowedRefs?.length;
    const keysFor = (ref: { type: string; id: string }): string[] => {
      const keys = [`${ref.type}:${ref.id}`];
      if (ref.type === "memory") keys.push(`memory_entry:${ref.id}`);
      return keys;
    };
    const excluded = new Set((input.excludedRefs ?? []).flatMap(keysFor));
    const allowed = new Set((input.allowedRefs ?? []).flatMap(keysFor));
    const inRefScope = (key: string) => !excluded.has(key) && (allowed.size === 0 || allowed.has(key));
    const result = await this.retrieval.search({
      spaceId: input.spaceId,
      viewerUserId: input.userId,
      agentId: input.agentId,
      isolatedProjectId: input.isolatedProjectId,
      query: input.query,
      objectTypes: input.objectTypes,
      maxResults: scoped ? Math.min(MAX_SCOPED_CANDIDATES, Math.max(wanted, wanted * SCOPED_OVERFETCH)) : input.maxResults,
      mode: input.mode === "broad" ? (input.isolatedProjectId ? "hybrid" : "hybrid_rerank") : input.mode,
      includeTrace: true,
      auditAccessType: "context_injection",
      auditReason: "runtime context retrieval",
      ...(excluded.size || allowed.size ? { candidateScope: {
        refs: { allowed: [...allowed], excluded: [...excluded] },
        async admits(candidates) {
          return new Set(candidates.map((c) => `${c.objectType}:${c.objectId}`).filter(inRefScope));
        },
      } satisfies RetrievalCandidateScope } : {}),
    });
    const omitted: ContextTraceRetrievalOmitted[] = [];
    const pushOmitted = (sourceRef: { type: string; id: string }, rank: number, reason: ContextTraceRetrievalOmitted["reason"]) => {
      if (omitted.length < RUN_CONTEXT_TRACE_LIMITS.maxRetrievalOmitted) {
        omitted.push({ source_ref: sourceRef, rank, reason });
      }
    };
    const visible: Array<{ item: RetrievalSearchResponse["items"][number]; searchRank: number }> = [];
    for (const [index, item] of result.items.entries()) {
      if (inRefScope(`${item.object_type}:${item.object_id}`)) {
        visible.push({ item, searchRank: index + 1 });
      } else {
        pushOmitted({ type: item.object_type, id: item.object_id }, index + 1, "excluded_or_outside_ref_scope");
      }
    }
    const authorized = await Promise.all(visible.map(async ({ item, searchRank }, index) => {
      const authorization = await this.authorization.authorize({ request: input, result: item });
      if (!authorization.egressEligible) {
        return { omitted: { source_ref: { type: item.object_type, id: item.object_id }, rank: searchRank, reason: "egress_or_version_ineligible" as const } };
      }
      return { source: item, searchRank, context: normalizeContextItem({
        sourceRef: { type: item.object_type, id: item.object_id },
        acquisition: "retrieval",
        selection: "ranked",
        semanticRole: "reference_data",
        trust: "derived",
        sensitivity: authorization.sensitivity,
        visibility: authorization.visibility,
        ownerUserId: authorization.ownerUserId,
        egressEligible: true,
        spaceId: input.spaceId,
        text: [item.title, item.snippet].filter(Boolean).join("\n"),
        structuredPayload: { title: item.title, evidence: item.evidence },
        revalidation: authorization.revalidation,
        rank: index + 1,
        score: item.score ?? null,
      }) };
    }));
    const eligible: Array<{ source: RetrievalSearchResponse["items"][number]; searchRank: number; context: ContextItem }> = [];
    for (const entry of authorized) {
      if ("omitted" in entry && entry.omitted) {
        pushOmitted(entry.omitted.source_ref, entry.omitted.rank, entry.omitted.reason);
      } else if ("context" in entry) {
        eligible.push(entry);
      }
    }
    const accepted = eligible.slice(0, wanted);
    for (const overflow of eligible.slice(wanted)) {
      pushOmitted({ type: overflow.source.object_type, id: overflow.source.object_id }, overflow.searchRank, "truncated_by_max_results");
    }
    if (accepted.length > 0) {
      await this.retrieval.recordReads?.({
        spaceId: input.spaceId,
        userId: input.userId,
        agentId: input.agentId,
        runId: input.runId ?? null,
        items: accepted.map((item) => item.source),
      });
    }
    return {
      items: accepted.map((item) => item.context),
      trace: result.trace ?? {},
      diagnostics: {
        status: "executed",
        reason: "executed",
        mode: input.mode,
        object_types: [...(input.objectTypes ?? [])].slice(0, 16),
        max_results: wanted,
        isolated_project_id: input.isolatedProjectId ?? null,
        authorized_candidates_found: result.items.length,
        selected_count: accepted.length,
        omitted_candidates: omitted,
      },
    };
  }
}
