import {
  isCursorVariantModelValue,
  type ConversationAccountModels,
  type RuntimeSessionConfigDroppedSelection,
  type RuntimeSessionConfigOption,
  type RuntimeSessionConfigSelection,
} from "@rainver/protocol";
import { retainedModelHandoffRequired } from "../runtimeAdapters/acpFailure.js";
import type { RunRecord } from "../runs/runRepositoryTypes.js";

export class ConversationSessionConfigError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}

/** Present a runtime-default choice even when the CLI only exposes concrete models. */
export function conversationConfigOptions(
  options: RuntimeSessionConfigOption[],
): RuntimeSessionConfigOption[] {
  return options.map(option => {
    if (option.category !== "model" || option.type !== "select") return option;
    if (option.options.length === 0) return option;
    return {
      ...option,
      current_value: "default",
      options: option.options.some(choice => choice.value === "default") ? option.options
        : [{ value: "default", name: null, description: null, group: null }, ...option.options],
    };
  });
}

/**
 * What a person may save here. Under an automatic account choice that includes
 * the models of every account they ticked: the turn runs on one that offers it
 * (`hosts/accountSelection.ts`), and leaves out what only an unticked one has. Any other account's model takes a confirmed
 * move (`account_model`), so it stays refused.
 */
export function savableConfigOptions(
  backend: { session_config_options?: RuntimeSessionConfigOption[]; account_models?: ConversationAccountModels },
): RuntimeSessionConfigOption[] {
  const options = backend.session_config_options ?? [];
  const models = backend.account_models?.mode === "auto" ? backend.account_models.models : [];
  if (!models.length) return options;
  return options.map(option => option.category === "model" && option.type === "select" ? {
    ...option,
    options: [...option.options.filter(choice => choice.value === "default"),
      ...models.map(({ accounts: _accounts, ...choice }) => choice)],
  } : option);
}

export interface ValidateSessionConfigOptions {
  /** Selections already persisted on this exact conversation binding. */
  existing?: readonly RuntimeSessionConfigSelection[];
  /** Native runtime key (undefined for Provider-bound backends). */
  nativeRuntimeKey?: string;
}

function isPreservedCursorLegacyVariant(
  selection: RuntimeSessionConfigSelection,
  advertised: RuntimeSessionConfigOption[],
  options?: ValidateSessionConfigOptions,
): boolean {
  if (
    options?.nativeRuntimeKey !== "acp_cursor"
    || selection.category !== "model"
    || selection.type !== "select"
    || typeof selection.value !== "string"
    || !isCursorVariantModelValue(selection.value)
  ) {
    return false;
  }
  const alreadySaved = options.existing?.some(
    (saved) =>
      saved.id === selection.id
      && saved.type === selection.type
      && saved.category === selection.category
      && saved.value === selection.value,
  );
  if (!alreadySaved) return false;
  const modelOption = advertised.find(
    (option): option is Extract<RuntimeSessionConfigOption, { type: "select" }> =>
      option.category === "model" && option.type === "select",
  );
  // Only preserve when the runtime currently exposes parameterized choices (no
  // bracketed variants) or no selectable models yet; if the runtime itself is
  // actively advertising a variant catalog and omitted this variant, treat it
  // as unavailable.
  if (!modelOption || modelOption.options.length === 0) return true;
  return !modelOption.options.some((choice) => isCursorVariantModelValue(choice.value));
}

/**
 * Validates a selection the person asked for in this request. Strict: an
 * option or value the backend no longer advertises is refused with 422, so
 * the person sees at once that the choice they just made cannot be honoured.
 *
 * When a native Cursor conversation already persisted a legacy variant value
 * (e.g. `default[]`) and the user saves another setting (such as `mode`) while
 * the runtime now advertises parameterized models, that already-persisted
 * legacy value is preserved verbatim without guessing a mapping or relaxing
 * validation for any new or changed model choice.
 */
export function validateSessionConfig(
  requested: RuntimeSessionConfigSelection[],
  advertised: RuntimeSessionConfigOption[],
  options?: ValidateSessionConfigOptions,
): RuntimeSessionConfigSelection[] {
  const seen = new Set<string>();
  return requested.map((selection) => {
    if (seen.has(selection.id)) throw new ConversationSessionConfigError(`Session option '${selection.id}' was selected more than once`, 422);
    seen.add(selection.id);
    const problem = selectionProblem(selection, advertised);
    if (problem && !isPreservedCursorLegacyVariant(selection, advertised, options)) {
      throw new ConversationSessionConfigError(problem.message, 422);
    }
    return selection;
  });
}

/**
 * The runtime whose live session may still confirm a saved model its cached
 * picker omits. A Provider-bound backend has no CLI session to ask, so this
 * stays undefined; `retainsBoundServiceModel` keeps that service's own choice.
 */
export function savedModelRuntime(backend: { runtime_key: string; backend_mode?: string; model_provider_id?: string | null }): string | undefined {
  return backend.backend_mode === "model_provider" || backend.model_provider_id ? undefined : backend.runtime_key;
}

/** A model the person chose on an already bound service stays theirs until they save another. */
export function retainsBoundServiceModel(backend: { backend_mode?: string | null; model_provider_id?: string | null }): boolean {
  return backend.backend_mode === "model_provider" || Boolean(backend.model_provider_id);
}

/**
 * Applies a selection nobody chose in this request: one saved on the
 * conversation binding, or inherited from the last Run's snapshot. A CLI or
 * adapter update can withdraw an option or one of its values after it was
 * saved; failing every later turn and delegation on that would hold the
 * conversation hostage to a setting the person did not touch. The stale entry
 * is dropped instead — the runtime keeps its own default for it — and named in
 * `dropped`, which the Run records so the conversation can say so. Saved
 * conversation model choices are preserved for live validation. A model of an
 * already bound service is also preserved: dispatch refuses it when the
 * catalog cannot confirm it, instead of billing another model. A toggle saved
 * as off loses nothing when the current model has no such toggle: it is kept,
 * not reported, and the live session still turns it off if it offers it.
 */
export function reconcileSavedSessionConfig(
  saved: unknown,
  advertised: RuntimeSessionConfigOption[],
  runtimeKey?: string,
  retainUnlistedModel = false,
): { selections: RuntimeSessionConfigSelection[]; dropped: RuntimeSessionConfigDroppedSelection[] } {
  const selections: RuntimeSessionConfigSelection[] = [];
  const dropped: RuntimeSessionConfigDroppedSelection[] = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(saved) ? saved : []) {
    const selection = savedSelection(entry);
    if (!selection || seen.has(selection.id)) continue;
    seen.add(selection.id);
    const problem = selectionProblem(selection, advertised);
    // A native live session may still confirm a saved model the cached picker
    // omits. A bound service keeps the person's model even when this read
    // cannot list it; the launch refuses that turn rather than substituting one.
    const keepModel = selection.category === "model" && (runtimeKey !== undefined || retainUnlistedModel);
    const offWithoutToggle = selection.type === "boolean" && selection.value === false
      && !advertised.some((option) => option.id === selection.id);
    if (problem && !keepModel && !offWithoutToggle) {
      dropped.push({ id: selection.id, category: selection.category, value: selection.value, reason: problem.reason });
    } else {
      selections.push(selection);
    }
  }
  return { selections, dropped };
}

/** The selections a Run applies, and whether the person asked for them in this request. */
export interface ResolvedSessionConfig {
  selections: RuntimeSessionConfigSelection[];
  dropped: RuntimeSessionConfigDroppedSelection[];
  source: "request" | "saved";
}

export const NO_SESSION_CONFIG: ResolvedSessionConfig = { selections: [], dropped: [], source: "saved" };

/** A pre-prompt model-switch refusal can be retried with the person's current model. */
export async function retryConversationSessionConfig(
  run: Pick<RunRecord, "trigger_origin" | "error_json" | "error_message">,
  original: RuntimeSessionConfigSelection[],
  saved: () => Promise<RuntimeSessionConfigSelection[]>,
): Promise<RuntimeSessionConfigSelection[]> {
  const error = run.error_json as { error_code?: unknown; error_text?: unknown } | null;
  if (run.trigger_origin !== "manual" || !retainedModelHandoffRequired(error?.error_code, run.error_message ?? error?.error_text)) return original;
  const current = await saved();
  return [...original.filter(selection => selection.category !== "model"), ...current.filter(selection => selection.category === "model")];
}

/**
 * An explicit selection in the request is strict; without one the saved or
 * inherited selection is reconciled against what the backend offers now.
 */
export async function resolveSessionConfig(
  requested: RuntimeSessionConfigSelection[] | null | undefined,
  saved: () => Promise<unknown>,
  advertised: RuntimeSessionConfigOption[],
  runtimeKey?: string,
  retainUnlistedModel = false,
): Promise<ResolvedSessionConfig> {
  if (requested) return { selections: validateSessionConfig(requested, advertised), dropped: [], source: "request" };
  return { ...reconcileSavedSessionConfig(await saved(), advertised, runtimeKey, retainUnlistedModel), source: "saved" };
}

/**
 * A server-started turn pinned to the session options its owner confirmed (ADR 0034: the Agent's model
 * for automatic application updates). The saved selection is applied only when it is still exactly the
 * confirmed one and nothing of it would be dropped; it is then strict (`source: "request"`), so the ACP
 * controller fails the turn instead of keeping the runtime's default when the live session does not
 * offer or apply it. Otherwise the turn is refused before it exists.
 */
export function pinnedSessionConfig(
  resolved: ResolvedSessionConfig,
  pinned: readonly RuntimeSessionConfigSelection[],
): ResolvedSessionConfig {
  const key = (items: readonly RuntimeSessionConfigSelection[]) => JSON.stringify([...items]
    .map((item) => [item.id, item.type, item.value, item.category ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  if (resolved.dropped.length || key(resolved.selections) !== key(pinned)) {
    throw new ConversationSessionConfigError("The confirmed model or session options are not available on this runtime now", 409);
  }
  return { selections: resolved.selections, dropped: [], source: "request" };
}

/**
 * The Run's `model_override_json` fields for its session options. A saved
 * selection is marked so the ACP controller falls back to the runtime default
 * when the live session withdrew it since the snapshot was taken, rather than
 * failing the turn (`runs/cliConversationProtocol.ts`).
 */
export function sessionConfigRunOverride(config: ResolvedSessionConfig): Record<string, unknown> {
  return {
    ...(config.selections.length ? { acp_session_config: config.selections } : {}),
    ...(config.selections.length && config.source === "saved" ? { acp_session_config_source: "saved" } : {}),
    ...(config.dropped.length ? { acp_session_config_dropped: config.dropped } : {}),
  };
}

function selectionProblem(
  selection: RuntimeSessionConfigSelection,
  advertised: RuntimeSessionConfigOption[],
): { reason: RuntimeSessionConfigDroppedSelection["reason"]; message: string } | null {
  const option = advertised.find((candidate) => candidate.id === selection.id);
  if (!option || option.type !== selection.type || option.category !== selection.category) {
    return { reason: "option_unavailable", message: `Session option '${selection.id}' is not available for this backend` };
  }
  if (option.type === "select") {
    if (typeof selection.value !== "string" || !option.options.some((choice) => choice.value === selection.value)) {
      return { reason: "value_unavailable", message: `Value for session option '${selection.id}' is not available` };
    }
  } else if (typeof selection.value !== "boolean") {
    return { reason: "value_unavailable", message: `Value for session option '${selection.id}' must be boolean` };
  }
  return null;
}

/** A stored selection in the shape the protocol defines, or null for a malformed row. */
function savedSelection(entry: unknown): RuntimeSessionConfigSelection | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const item = entry as Record<string, unknown>;
  const type = item.type === "select" || item.type === "boolean" ? item.type : null;
  const category = typeof item.category === "string" || item.category === null ? item.category : undefined;
  if (typeof item.id !== "string" || !item.id.trim() || !type || category === undefined) return null;
  if (typeof item.value !== "string" && typeof item.value !== "boolean") return null;
  return { id: item.id, type, value: item.value, category };
}
