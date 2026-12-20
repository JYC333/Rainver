import type { ContextItem, ContextTracePlanned } from "@rainver/protocol";
import type { ModelWindowOverride } from "../usage/modelCatalog.js";
import type { ExecutionControlSnapshot } from "@rainver/protocol";
import type {
  AcquiredRuntimeContext,
  RuntimeContextAcquisitionPort,
  RuntimeContextPlanningRequest,
} from "./planningService.js";
import { RetrievalCoordinator, type RuntimeContextRetrievalRequest } from "./retrievalCoordinator.js";
import type { RetrievalEgressDestination } from "../retrieval/egress/egressPolicy.js";
import type { ContextAcquisitionDiagnostics } from "./contextTrace.js";

export interface RuntimeContextAcquisitionDiagnosticSink {
  projectContext?: ContextTracePlanned["project_context"];
  continuity?: ContextTracePlanned["continuity"];
  explicitReferences?: ContextTracePlanned["explicit_references"];
  retrievalSkipReason?: string;
}

export interface RuntimeContextAuthoritySnapshot {
  executionControlSnapshotId: string;
  setupRef: { type: "work_context_setup"; id: string; version: string };
  model: string | null;
  outputReserveTokens?: number | null;
  modelWindowOverride?: ModelWindowOverride | null;
  agentId: string;
  projectId: string | null;
  controlSnapshot: ExecutionControlSnapshot;
  egressDestination: RetrievalEgressDestination | "internal_process";
}

export interface RuntimeContextAuthorityPort {
  resolve(
    request: RuntimeContextPlanningRequest,
    mode: "preview" | "execution",
  ): Promise<RuntimeContextAuthoritySnapshot>;
}

export interface RuntimeContextChannelProvider {
  acquire(
    request: RuntimeContextPlanningRequest,
    authority: RuntimeContextAuthoritySnapshot,
    mode: "preview" | "execution",
    diagnostics?: RuntimeContextAcquisitionDiagnosticSink,
  ): Promise<ContextItem[]>;
}

export interface RuntimeContextRetrievalIntentPort {
  resolve(
    request: RuntimeContextPlanningRequest,
    authority: RuntimeContextAuthoritySnapshot,
    mode: "preview" | "execution",
    diagnostics?: RuntimeContextAcquisitionDiagnosticSink,
  ): Promise<RuntimeContextRetrievalRequest | null>;
}

/**
 * Production acquisition composition. Each owning
 * domain remains responsible for its own authorization and version lookup;
 * this class only coordinates the four typed acquisition channels.
 */
export class RuntimeContextAcquisitionComposition implements RuntimeContextAcquisitionPort {
  constructor(
    private readonly authority: RuntimeContextAuthorityPort,
    private readonly direct: RuntimeContextChannelProvider,
    private readonly explicit: RuntimeContextChannelProvider,
    private readonly continuity: RuntimeContextChannelProvider,
    private readonly retrievalIntent: RuntimeContextRetrievalIntentPort,
    private readonly retrieval: RetrievalCoordinator,
  ) {}

  async acquire(
    request: RuntimeContextPlanningRequest,
    mode: "preview" | "execution",
  ): Promise<AcquiredRuntimeContext> {
    const authority = await this.authority.resolve(request, mode);
    const sink: RuntimeContextAcquisitionDiagnosticSink = {};
    const [directItems, explicitItems, continuityItems, retrievalRequest] = await Promise.all([
      this.direct.acquire(request, authority, mode, sink),
      this.explicit.acquire(request, authority, mode, sink),
      this.continuity.acquire(request, authority, mode, sink),
      this.retrievalIntent.resolve(request, authority, mode, sink),
    ]);
    const retrievalOutcome = retrievalRequest
      ? await this.retrieval.retrieve(retrievalRequest)
      : null;
    const retrievalItems = retrievalOutcome?.items ?? [];
    const diagnostics: ContextAcquisitionDiagnostics | null = sink.projectContext || sink.continuity || sink.explicitReferences || sink.retrievalSkipReason || retrievalOutcome
      ? {
          project_context: sink.projectContext ?? {
            project_id: authority.projectId,
            standing_mode: "not_applicable",
            project_instruction: { status: "omitted", reason: "not_acquired", ref: null },
            project_brief: { status: "omitted", reason: "not_acquired", ref: null },
            agent_instruction: { status: "omitted", reason: "not_acquired", ref: null },
            room_identity: { status: "omitted", reason: "not_acquired" },
          },
          continuity: sink.continuity ?? {
            status: continuityItems.length > 0 ? "included" : "skipped",
            reason: continuityItems.length > 0 ? "included" : "not_acquired",
          },
          retrieval: retrievalOutcome?.diagnostics ?? {
            status: "skipped",
            reason: sink.retrievalSkipReason ?? "no_retrieval_request",
            mode: null,
            object_types: [],
            max_results: null,
            isolated_project_id: null,
            authorized_candidates_found: 0,
            selected_count: 0,
            omitted_candidates: [],
          },
          explicit_references: sink.explicitReferences ?? {
            pinned_requested_count: explicitItems.length,
            one_off_requested_count: request.turn.one_off_refs.length,
            included_count: explicitItems.length,
            omitted_excluded_or_duplicate_count: 0,
            omitted_unavailable_count: 0,
          },
        }
      : null;
    return {
      ...authority,
      directItems,
      explicitItems,
      continuityItems,
      retrievalItems,
      diagnostics,
    };
  }
}
