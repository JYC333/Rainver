import type { ConversationAccountModels, RuntimeSessionConfigOption, RuntimeSessionConfigSelection } from "@rainver/protocol";
import {
  reconcileSavedSessionConfig, retainsBoundServiceModel, savedModelRuntime, type ResolvedSessionConfig,
} from "../sessions/sessionConfig.js";
import { AgentGroupRefusal } from "./hostDispatchErrors.js";

/** Options whose values belong to one model. Another model keeps none of them; it starts at its own defaults. */
const MODEL_BOUND = new Set<string | null>(["model", "thought_level", "model_config"]);
const LISTED_CHOICES = 60;

type SelectOption = Extract<RuntimeSessionConfigOption, { type: "select" }>;

export interface DelegatedModelRequest {
  model?: string;
  effort?: string;
}

/**
 * The session options a delegated Run starts with. In order: the model or effort
 * named for this delegation, the setting for the Agent's own clones, the target
 * Agent's settings in this conversation. A named choice is strict: one the
 * runtime does not list is refused with what it does list, before anything
 * starts, and the live session may not replace it either.
 */
export function delegatedSessionConfig(input: {
  backend: { runtime_key: string; backend_mode?: string; model_provider_id?: string | null; session_config_options?: RuntimeSessionConfigOption[]; account_models?: ConversationAccountModels };
  own: unknown;
  /** The saved clone setting when the target is the delegating Agent itself. */
  clone: RuntimeSessionConfigSelection[] | null;
  named: DelegatedModelRequest;
}): ResolvedSessionConfig {
  const options = input.backend.session_config_options ?? [];
  const reconcile = (saved: unknown) => reconcileSavedSessionConfig(
    saved, options, savedModelRuntime(input.backend), retainsBoundServiceModel(input.backend));
  let { selections, dropped } = reconcile(input.own);
  if (input.clone) {
    const clone = reconcile(input.clone);
    selections = [...selections.filter((item) => !MODEL_BOUND.has(item.category)), ...clone.selections];
    dropped = [...dropped.filter((item) => !MODEL_BOUND.has(item.category)), ...clone.dropped];
  }
  const { model, effort } = input.named;
  if (model === undefined) {
    // A clone keeps its Agent's account, and work under way keeps its own: neither can go where the saved model is.
    const saved = selections.find((item) => item.category === "model")?.value;
    const listed = options.some((item) => item.category === "model" && item.type === "select" && item.options.some((choice) => choice.value === saved));
    if (!listed && input.backend.account_models?.models.some((item) => item.value === saved)) {
      throw new AgentGroupRefusal(409, `The saved ${input.clone ? "clone " : ""}model '${String(saved)}' is not offered by the CLI account this conversation is on now, only by another one. Nothing was started. Name a model this account offers, or tell the person.`);
    }
  }
  if (model === undefined && effort === undefined) return { selections, dropped, source: "saved" };
  if (model !== undefined) {
    const chosen = namedChoice(options, "model", model);
    if (selections.find((item) => item.category === "model")?.value !== chosen.value) {
      selections = selections.filter((item) => !MODEL_BOUND.has(item.category));
    }
    selections = [...selections.filter((item) => item.category !== "model"), chosen];
  }
  if (effort !== undefined) {
    selections = [...selections.filter((item) => item.category !== "thought_level"), namedChoice(options, "thought_level", effort)];
  }
  return { selections, dropped: [], source: "request" };
}

/** Matches an id or a whole display name. A partial name is never guessed at. */
function namedChoice(
  options: RuntimeSessionConfigOption[], category: "model" | "thought_level", requested: string,
): RuntimeSessionConfigSelection {
  const what = category === "model" ? "model" : "effort";
  const option = options.find((item): item is SelectOption => item.category === category && item.type === "select" && item.options.length > 0);
  if (!option) {
    throw new AgentGroupRefusal(422, `The target's runtime reports no ${what} choices, so '${requested}' cannot be selected. Nothing was started. Omit ${what} to use the target's own.`);
  }
  const key = (text: string | null) => (text ?? "").trim().toLowerCase();
  const named = option.options.filter((choice) => key(choice.name) === key(requested));
  const choice = option.options.find((item) => item.value === requested) ?? (named.length === 1 ? named[0] : undefined);
  if (!choice) {
    const listed = option.options.slice(0, LISTED_CHOICES)
      .map((item) => item.name && item.name !== item.value ? `${item.name} (${item.value})` : item.value).join(", ");
    const more = option.options.length - LISTED_CHOICES;
    throw new AgentGroupRefusal(422, `The target's runtime does not offer the ${what} '${requested}'. Nothing was started. Available: ${listed}${more > 0 ? `, and ${more} more` : ""}. Use one of these ids or exact names; tell the person if the one they asked for is not among them.`);
  }
  return { id: option.id, type: "select", category, value: choice.value };
}
