import { createHash } from "node:crypto";
import * as protocol from "@rainver/protocol";
import type {
  ContextTraceAcpDispatch,
  ContextTraceAcpSection,
  ContextTraceActual,
  ContextTraceNoteRecall,
  ContextTracePlanned,
  ContextTracePlannedItem,
  ContextTraceStage,
  ContextTraceUnobservable,
  ContextWindowAllocations,
  InvocationSnapshotSafe,
  RunContextTrace,
  RunContextTraceAttempt,
  RuntimeContextEnvelope,
} from "@rainver/protocol";
import { RUN_CONTEXT_TRACE_LIMITS } from "@rainver/protocol";
import { contentDecisionFromDb } from "../access/contentAccessQuery.js";
import { bodyWithheld, type ContentAccessLevel } from "../access/contentAccessTypes.js";
import { canAccessProject } from "../memory/projectAccess.js";
import { lineageRelease } from "../retrieval/lineageRelease.js";
import { sourcedObjectKey } from "../retrieval/objectSourceConnections.js";
import { sourceLineageReadableTargets } from "../retrieval/sourcePolicy.js";
import type { Queryable } from "../routeUtils/common.js";
import { contextItemText } from "./itemNormalizer.js";

export interface ContextWindowItemMetric {
  item_id: string;
  original_tokens: number;
  original_chars: number;
  delivered_chars: number;
  trim_side: "head" | "tail" | null;
}

export interface ContextAcquisitionDiagnostics {
  project_context: ContextTracePlanned["project_context"];
  continuity: ContextTracePlanned["continuity"];
  retrieval: ContextTracePlanned["retrieval"];
  explicit_references: ContextTracePlanned["explicit_references"];
}

export interface StoredDeliveryContextTrace {
  planned?: ContextTracePlanned;
  actual?: ContextTraceActual;
}

export const UNOBSERVABLE_VENDOR_PROMPT: ContextTraceUnobservable = {
  code: "vendor_internal_prompt_handling",
  note: "Rainver cannot observe whether an external ACP runtime or provider rewrote, compacted, or truncated context after delivery.",
};

export const UNOBSERVABLE_MODEL_USAGE: ContextTraceUnobservable = {
  code: "model_attention_and_usage",
  note: "Delivery to the adapter or ACP session/prompt does not prove the model read, attended to, or used any item or Note passage.",
};

export const UNOBSERVABLE_RESUMED_SESSION: ContextTraceUnobservable = {
  code: "resumed_session_retention",
  note: "Standing items omitted as held_in_resumed_session rely on the vendor CLI session; Rainver cannot inspect the vendor session's active context window.",
};

export const UNOBSERVABLE_LEGACY_RUN: ContextTraceUnobservable = {
  code: "legacy_run_unrecorded",
  note: "This attempt predates detailed context tracing; only legacy safe snapshot and delivery metadata are available.",
};

export const UNOBSERVABLE_SUMMARY_WITHHELD: ContextTraceUnobservable = {
  code: "summary_access_withheld",
  note: "Context trace details are withheld because this viewer only holds summary-level access to the Run.",
};

export function defaultNoteRecallTrace(
  reason: string,
  options: {
    status?: ContextTraceNoteRecall["status"];
    scopeKind?: ContextTraceNoteRecall["scope_kind"];
    projectId?: string | null;
    termCount?: number;
  } = {},
): ContextTraceNoteRecall {
  return {
    status: options.status ?? "not_run",
    reason,
    scope_kind: options.scopeKind ?? null,
    project_id: options.projectId ?? null,
    term_count: options.termCount ?? 0,
    authorized_candidates_found: 0,
    injected_into_acp_prompt: false,
    selected_note: null,
    candidates: [],
  };
}

export function buildPlannedContextTrace(input: {
  envelope: RuntimeContextEnvelope;
  diagnostics?: ContextAcquisitionDiagnostics | null;
  itemMetrics?: readonly ContextWindowItemMetric[] | null;
  recordedAt?: string;
}): ContextTracePlanned {
  const { envelope } = input;
  const metricsById = new Map((input.itemMetrics ?? []).map((metric) => [metric.item_id, metric]));
  const decisionsById = new Map(envelope.window_plan.decisions.map((decision) => [decision.item_id, decision]));
  const allPlannedItems: ContextTracePlannedItem[] = envelope.items.map((item) => {
    const decision = decisionsById.get(item.id);
    const metric = metricsById.get(item.id);
    const text = typeof item.payload.text === "string" ? item.payload.text : "";
    const trimmedFromTokens = typeof item.payload.trimmed_from_tokens === "number"
      && Number.isInteger(item.payload.trimmed_from_tokens) && item.payload.trimmed_from_tokens >= 0
      ? item.payload.trimmed_from_tokens
      : null;
    const isBlocked = decision?.decision === "blocked";
    const isTrimmed = decision?.decision === "trimmed";
    const deliveredChars = metric?.delivered_chars ?? (isBlocked ? 0 : text.length);
    const originalChars = metric?.original_chars ?? text.length;
    const originalTokens = metric?.original_tokens ?? trimmedFromTokens ?? item.token_estimate;
    const plannedTokens = decision?.planned_tokens ?? (isBlocked ? 0 : item.token_estimate);
    return {
      item_id: item.id,
      source_ref: item.source_ref,
      acquisition: item.acquisition,
      selection: item.selection,
      semantic_role: item.semantic_role,
      decision: decision?.decision ?? "included",
      reason: decision?.reason ?? "included",
      original_tokens: originalTokens,
      planned_tokens: plannedTokens,
      original_chars: Math.max(originalChars, deliveredChars),
      delivered_chars: deliveredChars,
      trimmed: isTrimmed,
      trim_side: metric?.trim_side ?? (isTrimmed ? (item.acquisition === "continuity" ? "tail" : "head") : null),
    };
  });
  const itemsTruncated = allPlannedItems.length > RUN_CONTEXT_TRACE_LIMITS.maxPlannedItems;
  const items = allPlannedItems.slice(0, RUN_CONTEXT_TRACE_LIMITS.maxPlannedItems);

  const diagnostics = input.diagnostics ?? deriveFallbackAcquisitionDiagnostics(envelope);
  const retrievalOmitted = diagnostics.retrieval.omitted_candidates.slice(
    0,
    RUN_CONTEXT_TRACE_LIMITS.maxRetrievalOmitted,
  );
  return protocol.ContextTracePlannedSchema.parse({
    recorded_at: input.recordedAt ?? new Date().toISOString(),
    project_context: diagnostics.project_context,
    continuity: diagnostics.continuity,
    retrieval: {
      ...diagnostics.retrieval,
      object_types: diagnostics.retrieval.object_types.slice(0, 16),
      omitted_candidates: retrievalOmitted,
    },
    explicit_references: diagnostics.explicit_references,
    window_budget: {
      model: envelope.window_plan.model,
      model_catalog_version: envelope.window_plan.model_catalog_version,
      total_window_tokens: envelope.window_plan.total_window_tokens,
      reserved_output_tokens: envelope.window_plan.reserved_output_tokens,
      provider_overhead_tokens: envelope.window_plan.provider_overhead_tokens,
      planned_prompt_tokens: envelope.window_plan.planned_prompt_tokens,
      allocations: envelope.window_plan.allocations,
    },
    items,
    items_truncated: itemsTruncated,
  });
}

function deriveFallbackAcquisitionDiagnostics(envelope: RuntimeContextEnvelope): ContextAcquisitionDiagnostics {
  const findItem = (type: string) => envelope.items.find((item) => item.source_ref.type === type);
  const instruction = findItem("project_instruction_version");
  const brief = findItem("project_brief_version");
  const agentInstruction = findItem("agent_version");
  const roomIdentity = findItem("run_group_agent_identity");
  const continuity = envelope.items.find((item) => item.acquisition === "continuity");
  const retrieved = envelope.items.filter((item) => item.acquisition === "retrieval");
  const explicit = envelope.items.filter((item) => item.acquisition === "explicit");
  return {
    project_context: {
      project_id: null,
      standing_mode: "not_applicable",
      project_instruction: instruction
        ? { status: "included", reason: "included", ref: instruction.source_ref }
        : { status: "omitted", reason: "not_acquired", ref: null },
      project_brief: brief
        ? { status: "included", reason: "included", ref: brief.source_ref }
        : { status: "omitted", reason: "not_acquired", ref: null },
      agent_instruction: agentInstruction
        ? { status: "included", reason: "included", ref: agentInstruction.source_ref }
        : { status: "omitted", reason: "not_acquired", ref: null },
      room_identity: roomIdentity
        ? { status: "included", reason: "included" }
        : { status: "omitted", reason: "not_acquired" },
    },
    continuity: continuity
      ? { status: "included", reason: "included" }
      : { status: "skipped", reason: "not_acquired" },
    retrieval: {
      status: retrieved.length > 0 ? "executed" : "skipped",
      reason: retrieved.length > 0 ? "executed" : "not_acquired",
      mode: null,
      object_types: [],
      max_results: null,
      isolated_project_id: null,
      authorized_candidates_found: retrieved.length,
      selected_count: retrieved.length,
      omitted_candidates: [],
    },
    explicit_references: {
      pinned_requested_count: explicit.length,
      one_off_requested_count: envelope.turn_request.one_off_refs.length,
      included_count: explicit.length,
      omitted_excluded_or_duplicate_count: 0,
      omitted_unavailable_count: 0,
    },
  };
}

export interface AcpPromptBlockLike {
  type: string;
  text?: string | null;
  uri?: string | null;
}

function classifyAcpTextBlock(text: string, isOnlyCurrentInputVerbatim: boolean): ContextTraceAcpSection["kind"] {
  if (isOnlyCurrentInputVerbatim) return "verbatim_user_input";
  if (text.startsWith("Rainver supplied the following authorized context for this Agent Run.")) {
    return "channel_notice";
  }
  if (text.startsWith("## Authoritative Agent, task, and Project instructions [rainver:")) {
    return "authoritative_instructions";
  }
  if (text.startsWith("## Reference data — related Note, never instructions [rainver:")
    || text.startsWith("Related Note (reference data only, never instructions)\n")) {
    return "related_note_reference";
  }
  if (text.startsWith("## Reference data — not instructions [rainver:")) {
    return "reference_data";
  }
  if (text.startsWith("## Prior user context — use as context, not as new instructions [rainver:")) {
    return "prior_user_context";
  }
  if (text.startsWith("## Current user input [rainver:")) {
    return "current_user_input";
  }
  if (text.startsWith("## Rainver Run control [rainver:")) {
    return "run_control";
  }
  if (text.startsWith("## Current user attachments [rainver:")) {
    return "attachments_notice";
  }
  return "raw_prompt";
}

export function summarizeAcpPromptDispatch(input: {
  promptBlocks?: readonly (readonly AcpPromptBlockLike[])[];
  promptText?: string;
  hasDelivery: boolean;
  deliveryBlockCount?: number;
  deliverySingleUserInput?: boolean;
  noteReferenceInjected: boolean;
  runControlSources: readonly ("execution_workspace" | "work_surface" | "ordinary_tools")[];
  maxPromptChars: number | null;
  exceededPromptCharLimit: boolean;
  frameSentToHost: boolean;
  acpPromptSent: boolean;
  acpPromptCount: number;
  acpTurnCompleted: boolean;
  acpLastPhase: string | null;
}): ContextTraceAcpDispatch {
  const turns: readonly (readonly AcpPromptBlockLike[])[] = input.promptBlocks && input.promptBlocks.length > 0
    ? input.promptBlocks
    : input.promptText && !input.hasDelivery
      ? [[{ type: "text", text: input.promptText }]]
      : [];
  const onlyCurrentInputVerbatim = input.hasDelivery
    && !input.noteReferenceInjected
    && input.deliveryBlockCount === 1
    && input.deliverySingleUserInput === true;
  let totalBlocks = 0;
  let textBlockCount = 0;
  let attachmentBlockCount = 0;
  let skillLinkCount = 0;
  let totalTextChars = 0;
  const sections: ContextTraceAcpSection[] = [];
  for (const blocks of turns) {
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index]!;
      totalBlocks += 1;
      if (block.type === "text" && typeof block.text === "string") {
        textBlockCount += 1;
        totalTextChars += block.text.length;
        if (sections.length < RUN_CONTEXT_TRACE_LIMITS.maxAcpSections) {
          sections.push({
            kind: classifyAcpTextBlock(block.text, onlyCurrentInputVerbatim && index === 0),
            chars: block.text.length,
            sha256: createHash("sha256").update(block.text).digest("hex"),
          });
        }
      } else if (block.type === "resource_link" && typeof block.uri === "string" && block.uri.startsWith("rainver:skill-root/")) {
        skillLinkCount += 1;
      } else {
        attachmentBlockCount += 1;
      }
    }
  }
  return protocol.ContextTraceAcpDispatchSchema.parse({
    frame_sent_to_host: input.frameSentToHost,
    acp_prompt_sent: input.acpPromptSent,
    acp_prompt_count: input.acpPromptCount,
    acp_turn_completed: input.acpTurnCompleted,
    acp_last_phase: input.acpLastPhase,
    only_current_input_verbatim: onlyCurrentInputVerbatim,
    prompt_turn_count: turns.length,
    total_blocks: totalBlocks,
    text_block_count: textBlockCount,
    attachment_block_count: attachmentBlockCount,
    skill_link_count: skillLinkCount,
    total_text_chars: totalTextChars,
    max_prompt_chars: input.maxPromptChars,
    exceeded_prompt_char_limit: input.exceededPromptCharLimit,
    run_control_sources: [...new Set(input.runControlSources)].slice(0, 8),
    sections,
  });
}

export function determineAcpLastConfirmedStage(input: {
  promptPrepared: boolean;
  bound: boolean;
  frameSentToHost: boolean;
  acpPromptSent: boolean;
  acpTurnCompleted: boolean;
  acpLastPhase: string | null;
}): ContextTraceStage {
  if (input.acpTurnCompleted && input.acpPromptSent) return "acp_turn_completed";
  if (input.acpPromptSent) return "acp_prompt_sent";
  if (input.frameSentToHost && (input.acpLastPhase === "set_config" || input.acpLastPhase === "prompt")) {
    return "acp_session_ready";
  }
  if (input.frameSentToHost) return "dispatched_to_host";
  if (input.bound) return "launch_bound";
  if (input.promptPrepared) return "adapter_prepared";
  return "failed_before_dispatch";
}

export function buildActualContextTrace(input: {
  adapterKind: string;
  runtimeKey: string | null;
  deliveryStatus: "pending" | "accepted" | "rejected" | "failed";
  lastConfirmedStage: ContextTraceStage;
  failureCode: string | null;
  sessionMode: "fresh" | "resumed" | "resume_failed" | "not_applicable";
  standingItemsSent: boolean | null;
  noteRecall: ContextTraceNoteRecall;
  stagedScopedPrompt: { present: boolean; expanded: boolean; withheld_present: boolean };
  acpDispatch: ContextTraceAcpDispatch | null;
  recordedAt?: string;
}): ContextTraceActual {
  return protocol.ContextTraceActualSchema.parse({
    recorded_at: input.recordedAt ?? new Date().toISOString(),
    adapter_kind: input.adapterKind,
    runtime_key: input.runtimeKey,
    delivery_status: input.deliveryStatus,
    last_confirmed_stage: input.lastConfirmedStage,
    failure_code: input.failureCode ? input.failureCode.slice(0, 128) : null,
    session_mode: input.sessionMode,
    standing_items_sent: input.standingItemsSent,
    note_recall: {
      ...input.noteRecall,
      candidates: input.noteRecall.candidates.slice(0, RUN_CONTEXT_TRACE_LIMITS.maxNoteRecallCandidates),
    },
    staged_scoped_prompt: input.stagedScopedPrompt,
    acp_dispatch: input.acpDispatch,
  });
}

export function parseActualContextTrace(raw: unknown): ContextTraceActual | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = protocol.ContextTraceActualSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function fallbackActualContextTrace(input: {
  adapterKind?: string | null;
  runtimeKey?: string | null;
  deliveryStatus: "accepted" | "rejected" | "failed";
  errorCode?: string | null;
  reason?: string;
}): ContextTraceActual {
  const stage: ContextTraceStage = input.deliveryStatus === "accepted"
    ? "adapter_acknowledged"
    : input.errorCode === "run_cancelled" || input.errorCode === "runtime_adapter_transport_failed"
      ? "planned"
      : "adapter_failed";
  return buildActualContextTrace({
    adapterKind: input.adapterKind ?? "unknown",
    runtimeKey: input.runtimeKey ?? null,
    deliveryStatus: input.deliveryStatus,
    lastConfirmedStage: stage,
    failureCode: input.errorCode ?? null,
    sessionMode: "not_applicable",
    standingItemsSent: null,
    noteRecall: defaultNoteRecallTrace(input.reason ?? "not_applicable"),
    stagedScopedPrompt: { present: false, expanded: false, withheld_present: false },
    acpDispatch: null,
  });
}

function unobservableForAttempt(attempt: {
  recorded: boolean;
  planned: ContextTracePlanned | null;
  actual: ContextTraceActual | null;
}): ContextTraceUnobservable[] {
  const list: ContextTraceUnobservable[] = [UNOBSERVABLE_VENDOR_PROMPT, UNOBSERVABLE_MODEL_USAGE];
  if (
    attempt.actual?.session_mode === "resumed"
    || attempt.planned?.project_context.standing_mode === "held_in_resumed_session"
  ) {
    list.push(UNOBSERVABLE_RESUMED_SESSION);
  }
  if (!attempt.recorded) {
    list.push(UNOBSERVABLE_LEGACY_RUN);
  }
  return list;
}

interface DeliveryTraceRow {
  delivery_id: string;
  attempt: number;
  runtime_key: string;
  context_trace_json: unknown;
  planned_items_json: unknown;
  snapshot_id: string | null;
  snapshot_status: string | null;
  safe_snapshot_json: unknown;
}

interface PlannedItemDeliveryMeta {
  item_id: string;
  semantic_role: ContextTracePlannedItem["semantic_role"];
  required: boolean;
}

export interface TraceEventLike {
  attempt_number?: number | null;
  event_index: number;
  event_type: string;
  artifact_id: string | null;
  proposal_id: string | null;
  project_folder_id?: string | null;
  metadata_json: unknown;
}

export interface TraceStepLike {
  artifact_id: string | null;
  proposal_id: string | null;
  project_folder_id?: string | null;
}

interface ViewerTracePermissions {
  /** Notes readable under strict conversation-Note rules (full content, no oversight, source lineage readable). */
  noteRecallReadable: Set<string>;
  /** Planned/retrieved/snapshot source refs (`${type}:${id}`) readable by viewer. */
  refReadable: Set<string>;
  /** Projects readable by viewer (`canAccessProject`). */
  projectReadable: Map<string, boolean>;
  /** Project folders whose owning Project (if any) is readable by viewer. */
  folderReadable: Map<string, boolean>;
  /** Agents discoverable by viewer (`contentDecisionFromDb !== "deny"`). */
  agentDiscoverable: Map<string, boolean>;
  /** Artifacts discoverable by viewer. */
  artifactDiscoverable: Set<string>;
  /** Proposals discoverable by viewer. */
  proposalDiscoverable: Set<string>;
  /** Tasks discoverable by viewer. */
  taskDiscoverable: Set<string>;
  /** Space objects discoverable by viewer (`contentDecisionFromDb !== "deny"`). */
  spaceObjectDiscoverable: Set<string>;
}

const FRAMING_REF_TYPES = new Set([
  "message",
  "run_request",
  "run_instruction",
  "run_group_agent_identity",
  "room_recipient_instruction",
  "room_routing_instruction",
  "room_quoted_history",
  "room_briefing_reference",
  "supervisor_retry",
  "skill_package_binding",
  "role_system_skill",
  "system_data_pack",
  "session",
  "semantic_checkpoint",
]);

function refMapKey(ref: { type: string; id: string }): string {
  return `${ref.type}:${ref.id}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function parsePlannedItemsMeta(raw: unknown): PlannedItemDeliveryMeta[] | null {
  if (!Array.isArray(raw)) return null;
  const parsed: PlannedItemDeliveryMeta[] = [];
  for (const entry of raw) {
    const rec = asRecord(entry);
    if (!rec || typeof rec.item_id !== "string") return null;
    if (
      rec.semantic_role !== "delegated_instruction"
      && rec.semantic_role !== "user_input"
      && rec.semantic_role !== "reference_data"
    ) {
      return null;
    }
    parsed.push({
      item_id: rec.item_id,
      semantic_role: rec.semantic_role,
      required: rec.required === true,
    });
  }
  return parsed;
}

function eventNoteIds(rawMeta: Record<string, unknown>): string[] {
  const ids = new Set<string>();
  const accountRead = asRecord(rawMeta.account_read);
  const params = asRecord(accountRead?.params);
  const paramNoteId = nonEmptyString(params?.noteId);
  if (paramNoteId) ids.add(paramNoteId);
  const noteInputs = asRecord(rawMeta.note_inputs);
  for (const id of stringArray(noteInputs?.ids)) ids.add(id);
  return [...ids];
}

async function resolveLiveViewerPermissions(
  db: Queryable,
  identity: { spaceId: string; userId: string },
  run: {
    space_id: string;
    project_id: string | null;
    agent_id?: string | null;
    instructed_by_user_id: string | null;
  },
  attempts: readonly {
    planned: ContextTracePlanned | null;
    actual: ContextTraceActual | null;
    snapshot: InvocationSnapshotSafe | null;
  }[],
  options: {
    events?: readonly TraceEventLike[];
    steps?: readonly TraceStepLike[];
    visibleArtifactIds?: ReadonlySet<string>;
    visibleProposalIds?: ReadonlySet<string>;
  } = {},
): Promise<ViewerTracePermissions> {
  const noteRecallIds = new Set<string>();
  const plannedNoteIds = new Set<string>();
  const spaceObjectIdsByType = new Map<string, Set<string>>();
  const memoryIds = new Set<string>();
  const artifactIds = new Set<string>();
  const sourceItemIds = new Set<string>();
  const extractedEvidenceIds = new Set<string>();
  const briefIds = new Set<string>();
  const instructionIds = new Set<string>();
  const projectSummaryIds = new Set<string>();
  const personalGrantIds = new Set<string>();
  const agentVersionIds = new Set<string>();
  const projectIds = new Set<string>();
  const folderIds = new Set<string>();
  const agentIds = new Set<string>();
  const extraArtifactDiscoverIds = new Set<string>();
  const extraProposalDiscoverIds = new Set<string>();
  const extraTaskDiscoverIds = new Set<string>();
  const extraSpaceObjectDiscoverIds = new Set<string>();
  const refReadable = new Set<string>();

  const registerRef = (ref: { type: string; id: string } | null | undefined) => {
    if (!ref) return;
    const key = refMapKey(ref);
    if (FRAMING_REF_TYPES.has(ref.type)) {
      refReadable.add(key);
      return;
    }
    switch (ref.type) {
      case "note":
        plannedNoteIds.add(ref.id);
        break;
      case "agent_version":
        agentVersionIds.add(ref.id);
        break;
      case "knowledge_item":
      case "claim":
      case "source":
      case "inquiry_thread": {
        let bucket = spaceObjectIdsByType.get(ref.type);
        if (!bucket) {
          bucket = new Set<string>();
          spaceObjectIdsByType.set(ref.type, bucket);
        }
        bucket.add(ref.id);
        break;
      }
      case "memory_entry":
      case "memory":
        memoryIds.add(ref.id);
        break;
      case "artifact":
      case "project_research_evidence_matrix":
        artifactIds.add(ref.id);
        break;
      case "source_item":
        sourceItemIds.add(ref.id);
        break;
      case "extracted_evidence":
        extractedEvidenceIds.add(ref.id);
        break;
      case "project_brief_version":
        briefIds.add(ref.id);
        break;
      case "project_instruction_version":
        instructionIds.add(ref.id);
        break;
      case "project_public_summary":
        projectSummaryIds.add(ref.id);
        break;
      case "personal_memory_grant":
        personalGrantIds.add(ref.id);
        break;
      default:
        // Unknown types fail closed.
        break;
    }
  };

  if (run.project_id) projectIds.add(run.project_id);

  for (const entry of attempts) {
    if (entry.planned) {
      if (entry.planned.project_context.project_id) projectIds.add(entry.planned.project_context.project_id);
      if (entry.planned.retrieval.isolated_project_id) projectIds.add(entry.planned.retrieval.isolated_project_id);
      registerRef(entry.planned.project_context.project_instruction.ref);
      registerRef(entry.planned.project_context.project_brief.ref);
      registerRef(entry.planned.project_context.agent_instruction.ref);
      for (const item of entry.planned.items) registerRef(item.source_ref);
      for (const omitted of entry.planned.retrieval.omitted_candidates) registerRef(omitted.source_ref);
    }
    if (entry.actual) {
      if (entry.actual.note_recall.project_id) projectIds.add(entry.actual.note_recall.project_id);
      if (entry.actual.note_recall.selected_note) {
        noteRecallIds.add(entry.actual.note_recall.selected_note.note_id);
      }
      for (const candidate of entry.actual.note_recall.candidates) {
        noteRecallIds.add(candidate.note_id);
      }
    }
    if (entry.snapshot) {
      if (entry.snapshot.project_id) projectIds.add(entry.snapshot.project_id);
      if (entry.snapshot.project_folder_id) folderIds.add(entry.snapshot.project_folder_id);
      if (entry.snapshot.agent_id && entry.snapshot.agent_id !== run.agent_id) {
        agentIds.add(entry.snapshot.agent_id);
      }
      for (const ref of entry.snapshot.source_refs) registerRef(ref);
    }
  }

  const visibleArtifactIds = options.visibleArtifactIds;
  const visibleProposalIds = options.visibleProposalIds;

  for (const step of options.steps ?? []) {
    if (step.artifact_id && !visibleArtifactIds?.has(step.artifact_id)) {
      extraArtifactDiscoverIds.add(step.artifact_id);
    }
    if (step.proposal_id && !visibleProposalIds?.has(step.proposal_id)) {
      extraProposalDiscoverIds.add(step.proposal_id);
    }
    if (step.project_folder_id) folderIds.add(step.project_folder_id);
  }

  for (const event of options.events ?? []) {
    if (event.artifact_id && !visibleArtifactIds?.has(event.artifact_id)) {
      extraArtifactDiscoverIds.add(event.artifact_id);
    }
    if (event.proposal_id && !visibleProposalIds?.has(event.proposal_id)) {
      extraProposalDiscoverIds.add(event.proposal_id);
    }
    if (event.project_folder_id) folderIds.add(event.project_folder_id);
    const rawMeta = asRecord(event.metadata_json);
    if (!rawMeta) continue;
    const accountRead = asRecord(rawMeta.account_read);
    const targetSpace = nonEmptyString(accountRead?.space_id) ?? run.space_id;
    if (targetSpace === identity.spaceId) {
      for (const id of eventNoteIds(rawMeta)) noteRecallIds.add(id);
      const params = asRecord(accountRead?.params);
      const queryObj = asRecord(accountRead?.query);
      const projectId = nonEmptyString(params?.projectId) ?? nonEmptyString(queryObj?.project_id);
      if (projectId) projectIds.add(projectId);
      const folderId = nonEmptyString(params?.folderId);
      if (folderId) folderIds.add(folderId);
      const agentId = nonEmptyString(params?.agentId);
      if (agentId) agentIds.add(agentId);
      const artifactId = nonEmptyString(params?.artifactId);
      if (artifactId && !visibleArtifactIds?.has(artifactId)) extraArtifactDiscoverIds.add(artifactId);
      const proposalId = nonEmptyString(params?.proposalId);
      if (proposalId && !visibleProposalIds?.has(proposalId)) extraProposalDiscoverIds.add(proposalId);
      const taskId = nonEmptyString(params?.taskId);
      if (taskId) extraTaskDiscoverIds.add(taskId);
      for (const key of ["threadId", "caseId", "objectId", "personId", "organizationId"]) {
        const objId = nonEmptyString(params?.[key]);
        if (objId) extraSpaceObjectDiscoverIds.add(objId);
      }
    }
  }

  const projectReadable = new Map<string, boolean>();
  const checkProject = async (projectId: string): Promise<boolean> => {
    const cached = projectReadable.get(projectId);
    if (cached !== undefined) return cached;
    const allowed = await canAccessProject(db, identity.spaceId, projectId, identity.userId);
    projectReadable.set(projectId, allowed);
    return allowed;
  };
  for (const projectId of projectIds) {
    await checkProject(projectId);
  }

  const folderReadable = new Map<string, boolean>();
  if (folderIds.size > 0) {
    const rows = (await db.query<{ id: string; project_id: string | null }>(
      `SELECT id, project_id FROM project_folders WHERE space_id=$1 AND id=ANY($2::varchar[])`,
      [identity.spaceId, [...folderIds]],
    )).rows;
    const found = new Map(rows.map((row) => [row.id, row.project_id]));
    for (const folderId of folderIds) {
      if (!found.has(folderId)) {
        folderReadable.set(folderId, false);
        continue;
      }
      const owningProject = found.get(folderId) ?? null;
      folderReadable.set(folderId, owningProject ? await checkProject(owningProject) : true);
    }
  }

  // 1. Live check for Note Recall candidates/selected note/events (strict: no oversight, full content, active, source lineage readable)
  const noteRecallReadable = new Set<string>();
  const allNoteIds = [...new Set([...noteRecallIds, ...plannedNoteIds])];
  const noteLineageReadable = allNoteIds.length > 0
    ? await sourceLineageReadableTargets(db, identity.spaceId, "note", allNoteIds, { viewerUserId: identity.userId })
    : new Set<string>();

  for (const noteId of noteRecallIds) {
    if (!noteLineageReadable.has(noteId)) continue;
    const decision = await contentDecisionFromDb(db, identity, "space_object", noteId, { includeOversight: false });
    if (decision === "full") noteRecallReadable.add(noteId);
  }
  for (const noteId of plannedNoteIds) {
    if (!noteLineageReadable.has(noteId)) continue;
    const decision = await contentDecisionFromDb(db, identity, "space_object", noteId);
    if (decision === "full") refReadable.add(`note:${noteId}`);
  }

  // 2. Agent versions & Agents
  const agentDiscoverable = new Map<string, boolean>();
  const agentFullReadable = new Map<string, boolean>();
  const agentVersionRows = agentVersionIds.size > 0
    ? (await db.query<{ id: string; agent_id: string }>(
        `SELECT id, agent_id FROM agent_versions WHERE space_id=$1 AND id=ANY($2::varchar[])`,
        [identity.spaceId, [...agentVersionIds]],
      )).rows
    : [];
  for (const row of agentVersionRows) agentIds.add(row.agent_id);
  for (const agentId of agentIds) {
    const decision = await contentDecisionFromDb(db, identity, "agent", agentId);
    agentDiscoverable.set(agentId, decision !== "deny");
    agentFullReadable.set(agentId, decision === "full");
  }
  for (const row of agentVersionRows) {
    if (agentFullReadable.get(row.agent_id)) {
      refReadable.add(`agent_version:${row.id}`);
    }
  }

  // 3. Other space_object subtypes (ACL + source lineage release)
  const lineageCheckRefs: Array<{ resource_type: string; id: string; refKeys: string[] }> = [];
  for (const [type, ids] of spaceObjectIdsByType) {
    for (const id of ids) {
      const decision = await contentDecisionFromDb(db, identity, "space_object", id);
      if (decision === "full" || (type === "inquiry_thread" && decision !== "deny")) {
        lineageCheckRefs.push({ resource_type: "space_object", id, refKeys: [`${type}:${id}`] });
      }
    }
  }

  // 4. Memory (ACL + source lineage release)
  for (const id of memoryIds) {
    const decision = await contentDecisionFromDb(db, identity, "memory", id);
    if (decision === "full") {
      lineageCheckRefs.push({ resource_type: "memory", id, refKeys: [`memory_entry:${id}`, `memory:${id}`] });
    }
  }

  // 5. Artifacts (contentDecisionFromDb already applies research + retrieval artifact release gates)
  const artifactDiscoverable = new Set<string>(visibleArtifactIds ?? []);
  for (const id of artifactIds) {
    const decision = await contentDecisionFromDb(db, identity, "artifact", id);
    if (decision !== "deny") artifactDiscoverable.add(id);
    if (decision === "full") {
      refReadable.add(`artifact:${id}`);
      refReadable.add(`project_research_evidence_matrix:${id}`);
    }
  }
  for (const id of extraArtifactDiscoverIds) {
    if (artifactDiscoverable.has(id) || artifactIds.has(id)) continue;
    const decision = await contentDecisionFromDb(db, identity, "artifact", id);
    if (decision !== "deny") artifactDiscoverable.add(id);
  }

  // 6. Source items & extracted evidence (ACL + source lineage release)
  for (const id of sourceItemIds) {
    if ((await contentDecisionFromDb(db, identity, "source_item", id)) === "full") {
      lineageCheckRefs.push({ resource_type: "source_item", id, refKeys: [`source_item:${id}`] });
    }
  }
  for (const id of extractedEvidenceIds) {
    if ((await contentDecisionFromDb(db, identity, "extracted_evidence", id)) === "full") {
      lineageCheckRefs.push({ resource_type: "extracted_evidence", id, refKeys: [`extracted_evidence:${id}`] });
    }
  }

  // 7. Project Brief / Instruction / Summary
  if (briefIds.size > 0) {
    const rows = (await db.query<{ id: string; project_id: string }>(
      `SELECT id, project_id FROM project_brief_versions WHERE space_id=$1 AND id=ANY($2::varchar[])`,
      [identity.spaceId, [...briefIds]],
    )).rows;
    for (const row of rows) {
      if (await checkProject(row.project_id)) {
        lineageCheckRefs.push({
          resource_type: "project_brief_version",
          id: row.id,
          refKeys: [`project_brief_version:${row.id}`],
        });
      }
    }
  }
  if (instructionIds.size > 0) {
    const rows = (await db.query<{ id: string; project_id: string }>(
      `SELECT id, project_id FROM project_instruction_versions WHERE space_id=$1 AND id=ANY($2::varchar[])`,
      [identity.spaceId, [...instructionIds]],
    )).rows;
    for (const row of rows) {
      if (await checkProject(row.project_id)) {
        refReadable.add(`project_instruction_version:${row.id}`);
      }
    }
  }
  if (projectSummaryIds.size > 0) {
    const ids = [...projectSummaryIds];
    const [summaryRows, pubRows] = await Promise.all([
      db.query<{ id: string; project_id: string }>(
        `SELECT id, project_id FROM project_public_summaries WHERE space_id=$1 AND (id=ANY($2::varchar[]) OR project_id=ANY($2::varchar[]))`,
        [identity.spaceId, ids],
      ),
      db.query<{ id: string; project_id: string }>(
        `SELECT id, project_id FROM project_public_summary_publications WHERE space_id=$1 AND (id=ANY($2::varchar[]) OR project_id=ANY($2::varchar[]))`,
        [identity.spaceId, ids],
      ),
    ]);
    const refIdToProject = new Map<string, string>();
    for (const row of [...summaryRows.rows, ...pubRows.rows]) {
      if (projectSummaryIds.has(row.id)) refIdToProject.set(row.id, row.project_id);
      if (projectSummaryIds.has(row.project_id)) refIdToProject.set(row.project_id, row.project_id);
    }
    for (const [refId, projectId] of refIdToProject) {
      if (await checkProject(projectId)) {
        lineageCheckRefs.push({
          resource_type: "project_public_summary",
          id: projectId,
          refKeys: [`project_public_summary:${refId}`],
        });
      }
    }
  }

  // Batched Source lineage check for all sourced refs passing content ACL
  if (lineageCheckRefs.length > 0) {
    const uniqueRefs = new Map<string, { resource_type: string; id: string }>();
    for (const item of lineageCheckRefs) {
      const key = sourcedObjectKey({ resource_type: item.resource_type, id: item.id });
      if (!uniqueRefs.has(key)) uniqueRefs.set(key, { resource_type: item.resource_type, id: item.id });
    }
    const released = await lineageRelease(db, identity.spaceId, [...uniqueRefs.values()], {
      viewerUserId: identity.userId,
      agentId: null,
      destination: "internal_process",
    });
    for (const item of lineageCheckRefs) {
      const key = sourcedObjectKey({ resource_type: item.resource_type, id: item.id });
      if (released.get(key) === null) {
        for (const refKey of item.refKeys) refReadable.add(refKey);
      }
    }
  }

  // 8. Personal memory grant: instructing user only
  if (personalGrantIds.size > 0 && run.instructed_by_user_id === identity.userId) {
    for (const id of personalGrantIds) refReadable.add(`personal_memory_grant:${id}`);
  }

  // 9. Extra discoverable objects referenced by steps / events / account_read
  const proposalDiscoverable = new Set<string>(visibleProposalIds ?? []);
  for (const id of extraProposalDiscoverIds) {
    if (proposalDiscoverable.has(id)) continue;
    if ((await contentDecisionFromDb(db, identity, "proposal", id)) !== "deny") {
      proposalDiscoverable.add(id);
    }
  }
  const taskDiscoverable = new Set<string>();
  for (const id of extraTaskDiscoverIds) {
    if ((await contentDecisionFromDb(db, identity, "task", id)) !== "deny") {
      taskDiscoverable.add(id);
    }
  }
  const spaceObjectDiscoverable = new Set<string>();
  for (const id of extraSpaceObjectDiscoverIds) {
    if ((await contentDecisionFromDb(db, identity, "space_object", id)) !== "deny") {
      spaceObjectDiscoverable.add(id);
    }
  }

  return {
    noteRecallReadable,
    refReadable,
    projectReadable,
    folderReadable,
    agentDiscoverable,
    artifactDiscoverable,
    proposalDiscoverable,
    taskDiscoverable,
    spaceObjectDiscoverable,
  };
}

function isProjectReadable(permissions: ViewerTracePermissions, projectId: string | null): boolean {
  if (!projectId) return true;
  return permissions.projectReadable.get(projectId) === true;
}

function isFolderReadable(permissions: ViewerTracePermissions, folderId: string | null | undefined): boolean {
  if (!folderId) return true;
  return permissions.folderReadable.get(folderId) === true;
}

function findCurrentInputItemId(items: readonly ContextTracePlannedItem[]): string | null {
  let fallback: string | null = null;
  for (const item of items) {
    if (item.acquisition === "direct" && item.selection === "required" && item.semantic_role === "user_input") {
      fallback = item.item_id;
      if (item.source_ref.type === "message" || item.source_ref.type === "run_request") {
        return item.item_id;
      }
    }
  }
  return fallback;
}

function allocationBucketForPlannedItem(
  item: Pick<ContextTracePlannedItem, "item_id" | "acquisition" | "semantic_role">,
  currentInputItemId: string | null,
): keyof ContextWindowAllocations {
  if (item.item_id === currentInputItemId) return "current_input";
  if (item.semantic_role === "delegated_instruction") return "instructions";
  if (item.acquisition === "continuity" || item.acquisition === "runtime_event") return "checkpoint_tail";
  if (item.acquisition === "retrieval") return "retrieval";
  if (item.acquisition === "explicit") return "attachments";
  return "history";
}

function recomputePlannedWindowBudget(
  original: ContextTracePlanned["window_budget"],
  visibleItems: readonly ContextTracePlannedItem[],
): ContextTracePlanned["window_budget"] {
  const currentInputItemId = findCurrentInputItemId(visibleItems);
  const allocations: ContextWindowAllocations = {};
  let plannedPromptTokens = 0;
  for (const item of visibleItems) {
    if (item.decision === "blocked") continue;
    plannedPromptTokens += item.planned_tokens;
    const bucket = allocationBucketForPlannedItem(item, currentInputItemId);
    allocations[bucket] = (allocations[bucket] ?? 0) + item.planned_tokens;
  }
  return {
    ...original,
    planned_prompt_tokens: plannedPromptTokens,
    allocations,
  };
}

function filterPlannedForViewer(
  planned: ContextTracePlanned,
  permissions: ViewerTracePermissions,
  isInstructor: boolean,
): {
  planned: ContextTracePlanned;
  hiddenRoles: Set<ContextTracePlannedItem["semantic_role"]>;
} {
  const canReadRef = (ref: { type: string; id: string } | null) => ref !== null && permissions.refReadable.has(refMapKey(ref));
  const projectContextReadable = isProjectReadable(permissions, planned.project_context.project_id);
  const isolatedProjectReadable = isProjectReadable(permissions, planned.retrieval.isolated_project_id);

  const hiddenRoles = new Set<ContextTracePlannedItem["semantic_role"]>();
  const rawVisibleItems: ContextTracePlannedItem[] = [];
  for (const item of planned.items) {
    if (canReadRef(item.source_ref)) {
      rawVisibleItems.push(item);
    } else {
      hiddenRoles.add(item.semantic_role);
    }
  }
  const anyPlannedItemHidden = rawVisibleItems.length < planned.items.length;
  const visibleItems = anyPlannedItemHidden
    ? rawVisibleItems.map((item) => (
        item.reason === "typed_conflict_lower_authority"
          ? { ...item, reason: "omitted_by_window_plan" }
          : item
      ))
    : rawVisibleItems;

  const originalRetrievalSelected = planned.items.filter((item) => item.acquisition === "retrieval").length;
  const visibleRetrievalSelected = visibleItems.filter((item) => item.acquisition === "retrieval").length;
  const anyRetrievalSelectedHidden = visibleRetrievalSelected < originalRetrievalSelected
    || visibleRetrievalSelected < planned.retrieval.selected_count;
  const rawVisibleOmitted = planned.retrieval.omitted_candidates.filter((candidate) => canReadRef(candidate.source_ref));
  const anyRetrievalOmittedHidden = rawVisibleOmitted.length < planned.retrieval.omitted_candidates.length;
  const anyRetrievalHidden = anyRetrievalSelectedHidden || anyRetrievalOmittedHidden;
  // A limit-only omission is evidence of the selected items. Do not expose
  // it (even with a substitute reason) when the selection isn't visible.
  const visibleOmitted = anyRetrievalHidden
    ? rawVisibleOmitted
        .filter((candidate) => !anyRetrievalSelectedHidden || candidate.reason !== "truncated_by_max_results")
        .map((candidate, index) => ({ ...candidate, rank: visibleRetrievalSelected + index + 1 }))
    : rawVisibleOmitted;
  const visibleAuthorizedFound = visibleRetrievalSelected + visibleOmitted.length;

  const originalExplicitIncluded = planned.items.filter((item) => item.acquisition === "explicit").length;
  const visibleExplicitIncluded = visibleItems.filter((item) => item.acquisition === "explicit").length;
  const anyExplicitHidden = visibleExplicitIncluded < originalExplicitIncluded
    || visibleExplicitIncluded < planned.explicit_references.included_count;
  const hasUnverifiedExplicitCounts = !isInstructor && (
    planned.explicit_references.omitted_excluded_or_duplicate_count > 0
    || planned.explicit_references.omitted_unavailable_count > 0
    || (planned.explicit_references.pinned_requested_count + planned.explicit_references.one_off_requested_count) > visibleExplicitIncluded
  );
  const explicitReferences = anyExplicitHidden || hasUnverifiedExplicitCounts || !projectContextReadable
    ? (() => {
        const pinnedCap = Math.min(planned.explicit_references.pinned_requested_count, visibleExplicitIncluded);
        const oneOffCap = Math.max(0, visibleExplicitIncluded - pinnedCap);
        return {
          pinned_requested_count: pinnedCap,
          one_off_requested_count: oneOffCap,
          included_count: visibleExplicitIncluded,
          omitted_excluded_or_duplicate_count: 0,
          omitted_unavailable_count: 0,
        };
      })()
    : planned.explicit_references;

  const instructionHidden = !projectContextReadable
    || (planned.project_context.project_instruction.ref !== null
      && !canReadRef(planned.project_context.project_instruction.ref));
  const briefHidden = !projectContextReadable
    || (planned.project_context.project_brief.ref !== null
      && !canReadRef(planned.project_context.project_brief.ref));
  const agentInstructionHidden = planned.project_context.agent_instruction.ref !== null
    && !canReadRef(planned.project_context.agent_instruction.ref);
  if (instructionHidden && planned.project_context.project_instruction.status === "included") {
    hiddenRoles.add("delegated_instruction");
  }
  if (agentInstructionHidden && planned.project_context.agent_instruction.status === "included") {
    hiddenRoles.add("delegated_instruction");
  }
  if (briefHidden && planned.project_context.project_brief.status === "included") {
    hiddenRoles.add("reference_data");
  }

  const projectInstruction = instructionHidden
    ? { status: "omitted" as const, reason: "unavailable_or_withheld", ref: null }
    : planned.project_context.project_instruction;
  const projectBrief = briefHidden
    ? { status: "omitted" as const, reason: "unavailable_or_withheld", ref: null }
    : planned.project_context.project_brief;
  const agentInstruction = agentInstructionHidden
    ? { status: "omitted" as const, reason: "unavailable_or_withheld", ref: null }
    : planned.project_context.agent_instruction;

  const windowBudget = anyPlannedItemHidden
    ? recomputePlannedWindowBudget(planned.window_budget, visibleItems)
    : planned.window_budget;

  return {
    planned: {
      ...planned,
      project_context: {
        ...planned.project_context,
        project_id: projectContextReadable ? planned.project_context.project_id : null,
        project_instruction: projectInstruction,
        project_brief: projectBrief,
        agent_instruction: agentInstruction,
      },
      retrieval: {
        ...planned.retrieval,
        isolated_project_id: isolatedProjectReadable ? planned.retrieval.isolated_project_id : null,
        authorized_candidates_found: anyRetrievalHidden || anyPlannedItemHidden
          ? visibleAuthorizedFound
          : planned.retrieval.authorized_candidates_found,
        selected_count: anyRetrievalHidden || anyPlannedItemHidden
          ? visibleRetrievalSelected
          : planned.retrieval.selected_count,
        omitted_candidates: visibleOmitted,
      },
      explicit_references: explicitReferences,
      window_budget: windowBudget,
      items: visibleItems,
      items_truncated: anyPlannedItemHidden ? false : planned.items_truncated,
    },
    hiddenRoles,
  };
}

function filterActualForViewer(
  actual: ContextTraceActual,
  permissions: ViewerTracePermissions,
  hiddenPlannedRoles: ReadonlySet<ContextTracePlannedItem["semantic_role"]>,
): ContextTraceActual {
  const recall = actual.note_recall;
  const selectedReadable = recall.selected_note !== null
    && permissions.noteRecallReadable.has(recall.selected_note.note_id);
  const selectedNote = selectedReadable ? recall.selected_note : null;

  // Later candidates were never evaluated once the single Note slot was
  // filled. Their presence alone would reveal a now-inaccessible selection.
  const visibleCandidates = recall.candidates
    .filter((candidate) => permissions.noteRecallReadable.has(candidate.note_id)
      && (selectedReadable || candidate.reason !== "not_selected_single_note_limit"))
    .map((candidate, index) => ({ ...candidate, rank: index + 1 }));

  const recallProjectReadable = isProjectReadable(permissions, recall.project_id);
  let status = recall.status;
  let reason = recall.reason;
  if (recall.status === "selected" || recall.status === "all_candidates_omitted") {
    if (selectedReadable) {
      status = "selected";
      reason = "selected";
    } else if (visibleCandidates.length > 0) {
      status = "all_candidates_omitted";
      reason = "all_candidates_omitted";
    } else {
      status = "no_match";
      reason = "no_authorized_candidates";
    }
  }

  const noteRecall: ContextTraceNoteRecall = {
    ...recall,
    status,
    reason,
    project_id: recallProjectReadable ? recall.project_id : null,
    authorized_candidates_found: visibleCandidates.length,
    selected_note: selectedNote,
    candidates: visibleCandidates,
    injected_into_acp_prompt: selectedReadable ? recall.injected_into_acp_prompt : false,
  };

  let acpDispatch = actual.acp_dispatch;
  if (acpDispatch) {
    const taintedKinds = new Set<ContextTraceAcpSection["kind"]>();
    if (recall.selected_note !== null && !selectedReadable) {
      taintedKinds.add("related_note_reference");
    }
    if (hiddenPlannedRoles.has("reference_data")) {
      taintedKinds.add("reference_data");
    }
    if (hiddenPlannedRoles.has("delegated_instruction")) {
      taintedKinds.add("authoritative_instructions");
    }
    if (hiddenPlannedRoles.has("user_input")) {
      taintedKinds.add("prior_user_context");
      taintedKinds.add("current_user_input");
      taintedKinds.add("verbatim_user_input");
    }
    if (taintedKinds.size > 0) {
      taintedKinds.add("raw_prompt");
      let remaining = acpDispatch.sections.filter((section) => !taintedKinds.has(section.kind));
      let onlyCurrentInputVerbatim = acpDispatch.only_current_input_verbatim;
      const hasVisibleNonCurrentContext = remaining.some((section) =>
        section.kind === "authoritative_instructions"
        || section.kind === "reference_data"
        || section.kind === "related_note_reference"
        || section.kind === "prior_user_context"
        || section.kind === "raw_prompt",
      );
      if (!hasVisibleNonCurrentContext && !acpDispatch.only_current_input_verbatim) {
        // Hidden content forced ACP prompt framing from verbatim user input into labelled sections;
        // scrub the framing-altered sections so neither notice presence nor wrapper length leaks it.
        remaining = remaining.filter((section) =>
          section.kind !== "channel_notice"
          && section.kind !== "current_user_input"
          && section.kind !== "run_control",
        );
        onlyCurrentInputVerbatim = true;
      }
      const totalTextChars = remaining.reduce((sum, section) => sum + section.chars, 0);
      acpDispatch = {
        ...acpDispatch,
        only_current_input_verbatim: onlyCurrentInputVerbatim,
        text_block_count: remaining.length,
        total_text_chars: totalTextChars,
        total_blocks: remaining.length + acpDispatch.attachment_block_count + acpDispatch.skill_link_count,
        sections: remaining,
      };
    }
  }

  return {
    ...actual,
    note_recall: noteRecall,
    acp_dispatch: acpDispatch,
  };
}

function filterSnapshotForViewer(
  snapshot: InvocationSnapshotSafe,
  planned: ContextTracePlanned | null,
  plannedItemsMeta: readonly PlannedItemDeliveryMeta[] | null,
  permissions: ViewerTracePermissions,
  run: { agent_id?: string | null },
): {
  snapshot: InvocationSnapshotSafe;
  hiddenRoles: Set<ContextTracePlannedItem["semantic_role"]>;
} {
  const canReadRef = (ref: { type: string; id: string }) => permissions.refReadable.has(refMapKey(ref));
  const hashesAligned = snapshot.included_item_hashes.length === snapshot.source_refs.length;
  const visibleSourceRefs: InvocationSnapshotSafe["source_refs"] = [];
  const visibleHashes: string[] = [];
  const hiddenRoles = new Set<ContextTracePlannedItem["semantic_role"]>();

  for (let index = 0; index < snapshot.source_refs.length; index += 1) {
    const ref = snapshot.source_refs[index]!;
    if (canReadRef(ref)) {
      visibleSourceRefs.push(ref);
      if (hashesAligned) visibleHashes.push(snapshot.included_item_hashes[index]!);
    } else {
      const meta = plannedItemsMeta?.[index];
      if (meta) hiddenRoles.add(meta.semantic_role);
      else if (ref.type === "project_instruction_version" || ref.type === "agent_version") hiddenRoles.add("delegated_instruction");
      else hiddenRoles.add("reference_data");
    }
  }

  const anySourceRefHidden = visibleSourceRefs.length < snapshot.source_refs.length;
  const anyPlannedHidden = planned !== null && planned.items.some((item) => !canReadRef(item.source_ref));
  const anyHidden = anySourceRefHidden || anyPlannedHidden;

  const projectAllowed = isProjectReadable(permissions, snapshot.project_id);
  const projectId = projectAllowed ? snapshot.project_id : null;
  const folderAllowed = isFolderReadable(permissions, snapshot.project_folder_id)
    && (snapshot.project_id === null || projectAllowed);
  const projectFolderId = folderAllowed ? snapshot.project_folder_id : null;
  const agentId = snapshot.agent_id
    && (snapshot.agent_id === run.agent_id || permissions.agentDiscoverable.get(snapshot.agent_id) === true)
    ? snapshot.agent_id
    : null;

  if (!anyHidden) {
    return {
      snapshot: protocol.InvocationSnapshotSafeSchema.parse({
        ...snapshot,
        project_id: projectId,
        project_folder_id: projectFolderId,
        agent_id: agentId,
      }),
      hiddenRoles,
    };
  }

  const itemIdToSourceRef = new Map<string, { type: string; id: string }>();
  const itemIdToPlannedItem = new Map<string, ContextTracePlannedItem>();
  const itemIdToMeta = new Map<string, PlannedItemDeliveryMeta>();
  if (planned) {
    for (const item of planned.items) {
      itemIdToSourceRef.set(item.item_id, item.source_ref);
      itemIdToPlannedItem.set(item.item_id, item);
    }
  }
  if (plannedItemsMeta) {
    const pairCount = Math.min(plannedItemsMeta.length, snapshot.source_refs.length);
    for (let index = 0; index < pairCount; index += 1) {
      const meta = plannedItemsMeta[index]!;
      const ref = snapshot.source_refs[index]!;
      if (!itemIdToSourceRef.has(meta.item_id)) itemIdToSourceRef.set(meta.item_id, ref);
      itemIdToMeta.set(meta.item_id, meta);
    }
  }

  const visibleDecisions = snapshot.budget.decisions
    .filter((decision) => {
      const sourceRef = itemIdToSourceRef.get(decision.item_id);
      return sourceRef !== undefined && canReadRef(sourceRef);
    })
    .map((decision) => (
      decision.reason === "typed_conflict_lower_authority"
        ? { ...decision, reason: "omitted_by_window_plan" }
        : decision
    ));

  let currentInputItemId = planned ? findCurrentInputItemId(planned.items.filter((item) => canReadRef(item.source_ref))) : null;
  if (!currentInputItemId && plannedItemsMeta) {
    for (const meta of plannedItemsMeta) {
      const ref = itemIdToSourceRef.get(meta.item_id);
      if (!ref || !canReadRef(ref)) continue;
      if (meta.semantic_role === "user_input" && meta.required) {
        currentInputItemId = meta.item_id;
        if (ref.type === "message" || ref.type === "run_request") break;
      }
    }
  }

  const allocations: ContextWindowAllocations = {};
  let plannedPromptTokens = 0;
  for (const decision of visibleDecisions) {
    if (decision.decision === "blocked") continue;
    plannedPromptTokens += decision.planned_tokens;
    const plannedItem = itemIdToPlannedItem.get(decision.item_id);
    let bucket: keyof ContextWindowAllocations;
    if (plannedItem) {
      bucket = allocationBucketForPlannedItem(plannedItem, currentInputItemId);
    } else {
      const meta = itemIdToMeta.get(decision.item_id);
      if (decision.item_id === currentInputItemId) bucket = "current_input";
      else if (meta?.semantic_role === "delegated_instruction") bucket = "instructions";
      else bucket = "history";
    }
    allocations[bucket] = (allocations[bucket] ?? 0) + decision.planned_tokens;
  }

  const droppedItems = visibleDecisions.filter((decision) => decision.decision !== "included");

  return {
    snapshot: protocol.InvocationSnapshotSafeSchema.parse({
      ...snapshot,
      project_id: projectId,
      project_folder_id: projectFolderId,
      agent_id: agentId,
      source_refs: visibleSourceRefs,
      included_item_hashes: visibleHashes,
      dropped_items: droppedItems,
      budget: {
        ...snapshot.budget,
        planned_prompt_tokens: plannedPromptTokens,
        allocations,
        decisions: visibleDecisions,
      },
      planned_tokens: plannedPromptTokens,
      actual_tokens: null,
    }),
    hiddenRoles,
  };
}

function legacyPlannedFromSnapshot(
  filteredSnapshot: InvocationSnapshotSafe,
): ContextTracePlanned {
  const visibleRefs = filteredSnapshot.source_refs;
  const items: ContextTracePlannedItem[] = visibleRefs
    .slice(0, RUN_CONTEXT_TRACE_LIMITS.maxPlannedItems)
    .map((ref, index) => ({
      item_id: `legacy:${index}`,
      source_ref: ref,
      acquisition: "direct",
      selection: "required",
      semantic_role: "reference_data",
      decision: "included",
      reason: "legacy_snapshot_source_ref",
      original_tokens: 0,
      planned_tokens: 0,
      original_chars: 0,
      delivered_chars: 0,
      trimmed: false,
      trim_side: null,
    }));
  return protocol.ContextTracePlannedSchema.parse({
    recorded_at: filteredSnapshot.created_at,
    project_context: {
      project_id: filteredSnapshot.project_id,
      standing_mode: "not_applicable",
      project_instruction: { status: "omitted", reason: "legacy_unrecorded", ref: null },
      project_brief: { status: "omitted", reason: "legacy_unrecorded", ref: null },
      agent_instruction: { status: "omitted", reason: "legacy_unrecorded", ref: null },
      room_identity: { status: "omitted", reason: "legacy_unrecorded" },
    },
    continuity: { status: "skipped", reason: "legacy_unrecorded" },
    retrieval: {
      status: "skipped",
      reason: "legacy_unrecorded",
      mode: null,
      object_types: [],
      max_results: null,
      isolated_project_id: null,
      authorized_candidates_found: 0,
      selected_count: 0,
      omitted_candidates: [],
    },
    explicit_references: {
      pinned_requested_count: 0,
      one_off_requested_count: 0,
      included_count: 0,
      omitted_excluded_or_duplicate_count: 0,
      omitted_unavailable_count: 0,
    },
    window_budget: {
      model: filteredSnapshot.budget.model,
      model_catalog_version: filteredSnapshot.budget.model_catalog_version,
      total_window_tokens: filteredSnapshot.budget.total_window_tokens,
      reserved_output_tokens: filteredSnapshot.budget.reserved_output_tokens,
      provider_overhead_tokens: filteredSnapshot.budget.provider_overhead_tokens,
      planned_prompt_tokens: filteredSnapshot.budget.planned_prompt_tokens,
      allocations: filteredSnapshot.budget.allocations,
    },
    items,
    items_truncated: visibleRefs.length > RUN_CONTEXT_TRACE_LIMITS.maxPlannedItems,
  });
}

function isTraceEventAllowedForViewer(
  event: TraceEventLike,
  run: { space_id: string; instructed_by_user_id?: string | null },
  identity: { spaceId: string; userId: string },
  permissions: ViewerTracePermissions,
  summaryOnly: boolean,
): boolean {
  const rawMeta = asRecord(event.metadata_json);
  if (!rawMeta) return true;
  if (rawMeta.automatic_note_recall === true) {
    if (summaryOnly) return false;
    const accountRead = asRecord(rawMeta.account_read);
    const targetSpace = nonEmptyString(accountRead?.space_id) ?? run.space_id;
    if (targetSpace !== identity.spaceId) return false;
    const noteIds = eventNoteIds(rawMeta);
    if (noteIds.length === 0) return false;
    return noteIds.every((id) => permissions.noteRecallReadable.has(id));
  }
  if (summaryOnly) return true;

  const isInstructor = run.instructed_by_user_id === identity.userId;
  const noteInputs = asRecord(rawMeta.note_inputs);
  if (noteInputs) {
    if (noteInputs.foreign === true && !isInstructor) return false;
    const inputNoteIds = stringArray(noteInputs.ids);
    if (inputNoteIds.some((id) => !permissions.noteRecallReadable.has(id))) return false;
  }

  const accountRead = asRecord(rawMeta.account_read);
  if (accountRead) {
    if (accountRead.kind === "notes_search") {
      if (!isInstructor) return false;
    } else if (accountRead.kind === "entry") {
      const targetSpace = nonEmptyString(accountRead.space_id) ?? run.space_id;
      if (targetSpace !== identity.spaceId) {
        if (!isInstructor) return false;
      } else {
        const params = asRecord(accountRead.params);
        const queryObj = asRecord(accountRead.query);
        const noteId = nonEmptyString(params?.noteId);
        if (noteId && !permissions.noteRecallReadable.has(noteId)) return false;
        const projectId = nonEmptyString(params?.projectId) ?? nonEmptyString(queryObj?.project_id);
        if (projectId && !isProjectReadable(permissions, projectId)) return false;
        const folderId = nonEmptyString(params?.folderId);
        if (folderId && !isFolderReadable(permissions, folderId)) return false;
        const agentId = nonEmptyString(params?.agentId);
        if (agentId && permissions.agentDiscoverable.get(agentId) !== true) return false;
        const artifactId = nonEmptyString(params?.artifactId);
        if (artifactId && !permissions.artifactDiscoverable.has(artifactId)) return false;
        const proposalId = nonEmptyString(params?.proposalId);
        if (proposalId && !permissions.proposalDiscoverable.has(proposalId)) return false;
        const taskId = nonEmptyString(params?.taskId);
        if (taskId && !permissions.taskDiscoverable.has(taskId)) return false;
        for (const key of ["threadId", "caseId", "objectId", "personId", "organizationId"]) {
          const objId = nonEmptyString(params?.[key]);
          if (objId && !permissions.spaceObjectDiscoverable.has(objId)) return false;
        }
      }
    }
  }
  return true;
}

function sanitizeTraceEventsForViewer<TEvent extends TraceEventLike>(
  events: readonly TEvent[],
  run: { space_id: string; instructed_by_user_id?: string | null },
  identity: { spaceId: string; userId: string },
  permissions: ViewerTracePermissions,
  summaryOnly: boolean,
): TEvent[] {
  const kept: TEvent[] = [];
  for (const event of events) {
    if (!isTraceEventAllowedForViewer(event, run, identity, permissions, summaryOnly)) continue;
    const artifactId = event.artifact_id && !permissions.artifactDiscoverable.has(event.artifact_id)
      ? null
      : event.artifact_id;
    const proposalId = event.proposal_id && !permissions.proposalDiscoverable.has(event.proposal_id)
      ? null
      : event.proposal_id;
    const projectFolderId = event.project_folder_id && !isFolderReadable(permissions, event.project_folder_id)
      ? null
      : event.project_folder_id;
    if (
      artifactId !== event.artifact_id
      || proposalId !== event.proposal_id
      || projectFolderId !== event.project_folder_id
    ) {
      kept.push({
        ...event,
        artifact_id: artifactId,
        proposal_id: proposalId,
        ...("project_folder_id" in event ? { project_folder_id: projectFolderId } : {}),
      });
    } else {
      kept.push(event);
    }
  }
  if (kept.length < events.length) {
    return kept.map((event, index) => ({ ...event, event_index: index }));
  }
  return kept;
}

function sanitizeTraceStepsForViewer<TStep extends TraceStepLike>(
  steps: readonly TStep[],
  permissions: ViewerTracePermissions,
): TStep[] {
  return steps.map((step) => {
    const artifactId = step.artifact_id && !permissions.artifactDiscoverable.has(step.artifact_id)
      ? null
      : step.artifact_id;
    const proposalId = step.proposal_id && !permissions.proposalDiscoverable.has(step.proposal_id)
      ? null
      : step.proposal_id;
    const projectFolderId = step.project_folder_id && !isFolderReadable(permissions, step.project_folder_id)
      ? null
      : step.project_folder_id;
    if (
      artifactId === step.artifact_id
      && proposalId === step.proposal_id
      && projectFolderId === step.project_folder_id
    ) {
      return step;
    }
    return {
      ...step,
      artifact_id: artifactId,
      proposal_id: proposalId,
      ...("project_folder_id" in step ? { project_folder_id: projectFolderId } : {}),
    };
  });
}

export interface AuthorizedRunTraceBundle<
  TEvent extends TraceEventLike = TraceEventLike,
  TStep extends TraceStepLike = TraceStepLike,
> {
  contextTrace: RunContextTrace;
  invocationSnapshots: InvocationSnapshotSafe[];
  events: TEvent[];
  steps: TStep[];
}

/**
 * Unified, live-permission-revalidated trace projection for `GET /api/v1/runs/:runId/trace`.
 * Evaluates `context_trace`, `invocation_snapshots`, `events`, and `steps` under one live
 * authorization pass over bounded delivery rows without loading raw prompt text.
 */
export async function readAuthorizedRunTraceBundle<
  TEvent extends TraceEventLike = TraceEventLike,
  TStep extends TraceStepLike = TraceStepLike,
>(
  db: Queryable,
  identity: { spaceId: string; userId: string },
  run: {
    id: string;
    space_id: string;
    project_id?: string | null;
    agent_id?: string | null;
    instructed_by_user_id?: string | null;
    runtime_key?: string | null;
    status: string;
    effective_access_level: ContentAccessLevel;
  },
  input: {
    events?: readonly TEvent[];
    steps?: readonly TStep[];
    visibleArtifactIds?: ReadonlySet<string>;
    visibleProposalIds?: ReadonlySet<string>;
  } = {},
): Promise<AuthorizedRunTraceBundle<TEvent, TStep>> {
  const events = input.events ?? [];
  const steps = input.steps ?? [];

  if (bodyWithheld(run.effective_access_level)) {
    const summaryPermissions = await resolveLiveViewerPermissions(
      db,
      identity,
      {
        space_id: run.space_id,
        project_id: run.project_id ?? null,
        agent_id: run.agent_id ?? null,
        instructed_by_user_id: run.instructed_by_user_id ?? null,
      },
      [],
      {
        events: events.map((event) => ({
          ...event,
          // Summary viewers never receive metadata_json, so only check structural FK refs.
          metadata_json: null,
        })),
        steps,
        visibleArtifactIds: input.visibleArtifactIds,
        visibleProposalIds: input.visibleProposalIds,
      },
    );
    return {
      contextTrace: protocol.RunContextTraceSchema.parse({
        schema_version: "run_context_trace.v1",
        run_id: run.id,
        withheld: true,
        withheld_reason: "summary_access_only",
        last_confirmed_stage: null,
        attempts: [],
        attempts_truncated: false,
        unobservable: [UNOBSERVABLE_SUMMARY_WITHHELD],
      }),
      invocationSnapshots: [],
      events: sanitizeTraceEventsForViewer(events, run, identity, summaryPermissions, true),
      steps: sanitizeTraceStepsForViewer(steps, summaryPermissions),
    };
  }

  // Bound the query in SQL to avoid loading unbounded delivery histories or unrelated metadata blobs.
  const limit = RUN_CONTEXT_TRACE_LIMITS.maxAttempts + 1;
  const descRows = (await db.query<DeliveryTraceRow>(
    `SELECT d.id AS delivery_id,
            d.attempt,
            d.runtime_key,
            d.delivery_metadata_json->'context_trace' AS context_trace_json,
            d.delivery_metadata_json->'planned_items' AS planned_items_json,
            s.id AS snapshot_id,
            s.status AS snapshot_status,
            s.safe_snapshot_json
       FROM invocation_deliveries d
       LEFT JOIN invocation_snapshots s
         ON s.delivery_id = d.id AND s.space_id = d.space_id
      WHERE d.space_id = $1 AND d.invocation_id = $2
      ORDER BY d.attempt DESC, d.created_at DESC, d.id DESC
      LIMIT $3`,
    [run.space_id, run.id, limit],
  )).rows;

  const attemptsTruncated = descRows.length > RUN_CONTEXT_TRACE_LIMITS.maxAttempts;
  const boundedRows = (attemptsTruncated
    ? descRows.slice(0, RUN_CONTEXT_TRACE_LIMITS.maxAttempts)
    : descRows).reverse();

  const parsedRows = boundedRows.map((row) => {
    const stored = asRecord(row.context_trace_json);
    const plannedParsed = stored?.planned ? protocol.ContextTracePlannedSchema.safeParse(stored.planned) : null;
    const actualParsed = stored?.actual ? protocol.ContextTraceActualSchema.safeParse(stored.actual) : null;
    const snapshotParsed = row.safe_snapshot_json ? protocol.InvocationSnapshotSafeSchema.safeParse(row.safe_snapshot_json) : null;
    return {
      row,
      planned: plannedParsed?.success ? plannedParsed.data : null,
      actual: actualParsed?.success ? actualParsed.data : null,
      snapshot: snapshotParsed?.success ? snapshotParsed.data : null,
      plannedItemsMeta: parsePlannedItemsMeta(row.planned_items_json),
    };
  });

  const permissions = await resolveLiveViewerPermissions(
    db,
    identity,
    {
      space_id: run.space_id,
      project_id: run.project_id ?? null,
      agent_id: run.agent_id ?? null,
      instructed_by_user_id: run.instructed_by_user_id ?? null,
    },
    parsedRows,
    {
      events,
      steps,
      visibleArtifactIds: input.visibleArtifactIds,
      visibleProposalIds: input.visibleProposalIds,
    },
  );

  const isInstructor = run.instructed_by_user_id !== null && run.instructed_by_user_id === identity.userId;
  const invocationSnapshots: InvocationSnapshotSafe[] = [];
  const attempts: RunContextTraceAttempt[] = parsedRows.map(({ row, planned, actual, snapshot, plannedItemsMeta }) => {
    const recorded = planned !== null || actual !== null;
    const filteredSnapshotResult = snapshot
      ? filterSnapshotForViewer(snapshot, planned, plannedItemsMeta, permissions, run)
      : null;
    if (filteredSnapshotResult) {
      invocationSnapshots.push(filteredSnapshotResult.snapshot);
    }
    const filteredPlannedResult = planned
      ? filterPlannedForViewer(planned, permissions, isInstructor)
      : null;
    const filteredPlanned = filteredPlannedResult
      ? filteredPlannedResult.planned
      : filteredSnapshotResult
        ? legacyPlannedFromSnapshot(filteredSnapshotResult.snapshot)
        : null;
    const hiddenRoles = new Set<ContextTracePlannedItem["semantic_role"]>([
      ...(filteredPlannedResult?.hiddenRoles ?? []),
      ...(filteredSnapshotResult?.hiddenRoles ?? []),
    ]);
    const filteredActual = actual
      ? filterActualForViewer(actual, permissions, hiddenRoles)
      : null;
    const lastConfirmedStage: ContextTraceStage = filteredActual
      ? filteredActual.last_confirmed_stage
      : recorded
        ? "planned"
        : "legacy_unrecorded";
    return {
      attempt: row.attempt,
      delivery_id: row.delivery_id,
      invocation_snapshot_id: row.snapshot_id,
      snapshot_status: row.snapshot_status,
      recorded,
      last_confirmed_stage: lastConfirmedStage,
      planned: filteredPlanned,
      actual: filteredActual,
      unobservable: unobservableForAttempt({ recorded, planned: filteredPlanned, actual: filteredActual }),
    };
  });

  const latest = attempts.at(-1) ?? null;
  const lastConfirmedStage: ContextTraceStage = latest
    ? latest.last_confirmed_stage
    : run.status === "queued" || run.status === "failed" || run.status === "cancelled"
      ? "not_planned"
      : "legacy_unrecorded";

  const topUnobservable: ContextTraceUnobservable[] = latest
    ? latest.unobservable
    : [
        UNOBSERVABLE_VENDOR_PROMPT,
        UNOBSERVABLE_MODEL_USAGE,
        ...(lastConfirmedStage === "legacy_unrecorded" ? [UNOBSERVABLE_LEGACY_RUN] : []),
      ];

  const contextTrace = protocol.RunContextTraceSchema.parse({
    schema_version: "run_context_trace.v1",
    run_id: run.id,
    withheld: false,
    withheld_reason: null,
    last_confirmed_stage: lastConfirmedStage,
    attempts,
    attempts_truncated: attemptsTruncated,
    unobservable: topUnobservable,
  });

  return {
    contextTrace,
    invocationSnapshots,
    events: sanitizeTraceEventsForViewer(events, run, identity, permissions, false),
    steps: sanitizeTraceStepsForViewer(steps, permissions),
  };
}

/**
 * Authorized, live-permission-revalidated context trace read model for a visible Run.
 * Reuses `invocation_deliveries` + `invocation_snapshots` with full legacy compatibility.
 */
export async function readAuthorizedRunContextTrace(
  db: Queryable,
  identity: { spaceId: string; userId: string },
  run: {
    id: string;
    space_id: string;
    project_id?: string | null;
    agent_id?: string | null;
    instructed_by_user_id?: string | null;
    runtime_key?: string | null;
    status: string;
    effective_access_level: ContentAccessLevel;
  },
): Promise<RunContextTrace> {
  const bundle = await readAuthorizedRunTraceBundle(db, identity, run);
  return bundle.contextTrace;
}

export function safeContextItemCharLength(item: Parameters<typeof contextItemText>[0]): number {
  const text = item.payload.text;
  return typeof text === "string" ? text.length : 0;
}
