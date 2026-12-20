import type {
  ContextItem,
  ContextWindowAllocations,
  ContextWindowDecision,
  ContextWindowPlan,
} from "@rainver/protocol";
import {
  estimateModelTokens,
  resolveModelWindow,
  trimTextToModelTokens,
  trimTextToModelTokensFromEnd,
  type ModelWindowOverride,
} from "../usage/modelCatalog.js";
import { contextItemText } from "./itemNormalizer.js";
import type { ContextWindowItemMetric } from "./contextTrace.js";

// A product-side cap on optional estimated context, not a claim about any ACP model.
const RUNTIME_MANAGED_OPTIONAL_ESTIMATE_BUDGET = 16_384;
/** Share of the post-reserve window the planner fills. */
const ESTIMATE_PLANNING_SHARE = 0.9;

export class RuntimeContextPlanningError extends Error {
  constructor(
    readonly code: "required_context_overflow" | "instruction_conflict" | "invalid_context_item",
    message: string,
    readonly itemIds: string[] = [],
  ) {
    super(message);
  }
}

export interface WindowPlannerInput {
  model: string | null;
  items: ContextItem[];
  currentMessageItemId: string;
  outputReserveTokens?: number | null;
  modelWindowOverride?: ModelWindowOverride | null;
}

export class ContextWindowPlanner {
  plan(input: WindowPlannerInput): { items: ContextItem[]; windowPlan: ContextWindowPlan; itemMetrics: ContextWindowItemMetric[] } {
    const conflicts = resolveTypedConflicts(input.items);
    const items = conflicts.items;
    assertItems(items, input.currentMessageItemId);
    const spec = resolveModelWindow(input.model, input.modelWindowOverride);
    const reserve = input.outputReserveTokens ?? spec.defaultOutputReserveTokens;
    if (!Number.isInteger(reserve) || reserve < 0) {
      throw new RuntimeContextPlanningError("invalid_context_item", "Output reserve must be a non-negative integer");
    }
    // The token estimate is a character-class approximation, not the model's
    // tokenizer, so finite windows keep a margin rather than filling the
    // published capacity to the last estimated token. Native ACP sessions do
    // not publish a capacity; their runtime owns the hard limit instead.
    const available = spec.contextWindowTokens === null
      ? null
      : Math.floor(
        (spec.contextWindowTokens - reserve - spec.providerOverheadTokens) * ESTIMATE_PLANNING_SHARE,
      );
    if (available !== null && available < 0) {
      throw new RuntimeContextPlanningError("required_context_overflow", "Output reserve exceeds the model context window");
    }
    const ordered = [...items].sort(compareItems);
    const mandatoryTokens = ordered
      .filter((item) => item.selection !== "ranked" && !conflicts.suppressed.has(item.id))
      .reduce((total, item) => total + item.token_estimate, 0);
    if (available !== null && mandatoryTokens > available) {
      throw new RuntimeContextPlanningError(
        "required_context_overflow",
        `Required and pinned context needs ${mandatoryTokens} tokens but only ${available} are available`
        + ` (model ${spec.model}: ${spec.contextWindowTokens}-token window, ${reserve} reserved for output,`
        + ` ${spec.providerOverheadTokens} provider overhead)`,
        ordered.filter((item) => item.selection !== "ranked" && !conflicts.suppressed.has(item.id)).map((item) => item.id),
      );
    }

    // ACP exposes model choice but no capacity. Never invent a model window;
    // bound only optional context and let the runtime enforce its real limit.
    let remaining = available ?? RUNTIME_MANAGED_OPTIONAL_ESTIMATE_BUDGET;
    const decisions: ContextWindowDecision[] = [];
    const allocations: ContextWindowAllocations = {};
    const deliveredItems: ContextItem[] = [];
    const itemMetrics: ContextWindowItemMetric[] = [];
    for (const originalItem of ordered) {
      let item = originalItem;
      const originalText = typeof originalItem.payload.text === "string" ? originalItem.payload.text : "";
      const originalChars = originalText.length;
      if (conflicts.suppressed.has(item.id)) {
        decisions.push({ item_id: item.id, decision: "blocked", reason: "typed_conflict_lower_authority", planned_tokens: 0 });
        itemMetrics.push({
          item_id: item.id,
          original_tokens: originalItem.token_estimate,
          original_chars: originalChars,
          delivered_chars: 0,
          trim_side: null,
        });
        deliveredItems.push(item);
        continue;
      }
      let plannedTokens = item.token_estimate;
      let decision: ContextWindowDecision["decision"] = "included";
      let reason = item.selection === "ranked" ? "ranked_item_fits" : `${item.selection}_item_reserved`;
      let deliveredChars = originalChars;
      let trimSide: "head" | "tail" | null = null;
      if (item.selection === "ranked" && plannedTokens > remaining) {
        if (remaining > 0) {
          const text = trimContextText(contextItemText(item), item.acquisition, remaining);
          plannedTokens = estimateModelTokens(text);
          if (plannedTokens === 0) {
            decision = "blocked";
            reason = "ranked_item_cannot_materialize_within_window";
            deliveredChars = 0;
          } else {
            item = {
              ...item,
              payload: { ...item.payload, text, trimmed_from_tokens: item.token_estimate },
              token_estimate: plannedTokens,
            };
            decision = "trimmed";
            reason = "ranked_item_trimmed_to_window";
            deliveredChars = text.length;
            trimSide = item.acquisition === "continuity" ? "tail" : "head";
          }
        } else {
          plannedTokens = 0;
          decision = "blocked";
          reason = "ranked_item_outside_window";
          deliveredChars = 0;
        }
      }
      decisions.push({ item_id: item.id, decision, reason, planned_tokens: plannedTokens });
      itemMetrics.push({
        item_id: item.id,
        original_tokens: originalItem.token_estimate,
        original_chars: originalChars,
        delivered_chars: deliveredChars,
        trim_side: trimSide,
      });
      deliveredItems.push(item);
      if (available !== null || originalItem.selection === "ranked") {
        remaining -= decision === "blocked" ? 0 : plannedTokens;
      }
      const bucket = allocationBucket(item, input.currentMessageItemId);
      allocations[bucket] = (allocations[bucket] ?? 0) + (decision === "blocked" ? 0 : plannedTokens);
    }
    const plannedPromptTokens = decisions
      .filter((decision) => decision.decision !== "blocked")
      .reduce((total, decision) => total + decision.planned_tokens, 0);
    return {
      items: deliveredItems,
      itemMetrics,
      windowPlan: {
        model: spec.model,
        model_catalog_version: spec.catalogVersion,
        tokenizer_version: spec.tokenizerVersion,
        total_window_tokens: spec.contextWindowTokens,
        reserved_output_tokens: reserve,
        provider_overhead_tokens: spec.providerOverheadTokens,
        planned_prompt_tokens: plannedPromptTokens,
        allocations,
        decisions,
        overflow_blockers: [],
      },
    };
  }
}

function resolveTypedConflicts(items: ContextItem[]): { items: ContextItem[]; suppressed: Set<string> } {
  const result: ContextItem[] = [];
  const suppressed = new Set<string>();
  const groups = new Map<string, ContextItem[]>();
  for (const item of items) {
    if (!item.conflict_key) {
      result.push(item);
      continue;
    }
    const group = groups.get(item.conflict_key);
    if (group) group.push(item);
    else groups.set(item.conflict_key, [item]);
  }
  for (const group of groups.values()) {
    if (group.length === 1) {
      result.push(group[0]!);
      continue;
    }
    const ordered = group.sort(compareAuthority);
    const mandatory = ordered.filter((item) => item.selection !== "ranked");
    if (mandatory.length > 1) {
      throw new RuntimeContextPlanningError(
        "instruction_conflict",
        `Conflicting mandatory context for ${mandatory[0]!.conflict_key}`,
        mandatory.map((item) => item.id),
      );
    }
    const winner = mandatory[0] ?? ordered[0]!;
    result.push(...ordered);
    for (const item of ordered) if (item.id !== winner.id) suppressed.add(item.id);
  }
  return { items: result, suppressed };
}

function assertItems(items: ContextItem[], currentMessageItemId: string): void {
  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.id)) throw new RuntimeContextPlanningError("invalid_context_item", `Duplicate context item ${item.id}`, [item.id]);
    ids.add(item.id);
    if (!item.egress_eligible) throw new RuntimeContextPlanningError("invalid_context_item", `Context item ${item.id} is not egress eligible`, [item.id]);
    if (item.revalidation.status !== "live" || typeof item.revalidation.checked_at !== "string") {
      throw new RuntimeContextPlanningError("invalid_context_item", `Context item ${item.id} lacks affirmative live revalidation`, [item.id]);
    }
    const rendererText = item.payload.text;
    if (item.selection !== "ranked"
      && (typeof rendererText !== "string" || rendererText.trim().length === 0)) {
      throw new RuntimeContextPlanningError("invalid_context_item", `Mandatory context item ${item.id} is empty`, [item.id]);
    }
  }
  const current = items.find((item) => item.id === currentMessageItemId);
  if (!current || current.acquisition !== "direct" || current.selection !== "required" || current.semantic_role !== "user_input") {
    throw new RuntimeContextPlanningError("invalid_context_item", "Current message must be a direct required user_input", [currentMessageItemId]);
  }
}

/**
 * Conversation continuity runs oldest to newest, so a cut keeps its end — the
 * turns just before the current message; anything else keeps its beginning.
 */
export function trimContextText(text: string, acquisition: ContextItem["acquisition"], maximumTokens: number): string {
  return acquisition === "continuity"
    ? trimTextToModelTokensFromEnd(text, maximumTokens)
    : trimTextToModelTokens(text, maximumTokens);
}

function compareItems(left: ContextItem, right: ContextItem): number {
  const selection = { required: 0, pinned: 1, ranked: 2 } as const;
  const semantic = { delegated_instruction: 0, user_input: 1, reference_data: 2 } as const;
  return selection[left.selection] - selection[right.selection]
    || semantic[left.semantic_role] - semantic[right.semantic_role]
    || (left.rank ?? Number.MAX_SAFE_INTEGER) - (right.rank ?? Number.MAX_SAFE_INTEGER)
    // At equal rank the conversation itself comes before a retrieved hit.
    || Number(right.acquisition === "continuity") - Number(left.acquisition === "continuity")
    || left.id.localeCompare(right.id);
}

function compareAuthority(left: ContextItem, right: ContextItem): number {
  const trust = { system_approved: 0, domain_approved: 1, user_confirmed: 2, derived: 3, external_untrusted: 4 } as const;
  return trust[left.trust] - trust[right.trust] || compareItems(left, right);
}

function allocationBucket(item: ContextItem, currentMessageItemId: string): keyof ContextWindowAllocations {
  if (item.id === currentMessageItemId) return "current_input";
  if (item.semantic_role === "delegated_instruction") return "instructions";
  if (item.acquisition === "continuity" || item.acquisition === "runtime_event") return "checkpoint_tail";
  if (item.acquisition === "retrieval") return "retrieval";
  if (item.acquisition === "explicit") return "attachments";
  return "history";
}
