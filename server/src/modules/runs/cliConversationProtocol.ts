import type { CliStdioController } from "./localCliExecution.js";
import {
  acpAgentAuthMethodId,
  acpRuntimeInfo,
  loginEmbeddedInState,
  isAcpAuthRequiredError,
  isCursorVariantModelValue as isCursorVariantModelString,
  parseAcpWireConfigOptions,
  type CanonicalModelUsage,
  type CanonicalUsage,
  type RuntimeSessionConfigOption,
} from "@rainver/protocol";
// The phase dispatcher stays hand-rolled. No SDK hook reproduces its
// start()-independent, phase-named anomaly handling. Wire shapes are
// checked against the SDK's schema types.
import type { PermissionOption, ContentBlock } from "@agentclientprotocol/sdk";
export type { ContentBlock } from "@agentclientprotocol/sdk";
import { claudeCacheLifetime, modelUsageFromAcpQuota, usageFromAcp, usageFromClaudeResult } from "./cliRuntimeMeasurement.js";
import { runtimeModelFallbackNotice } from "./runtimeModelFallback.js";
import { decidePermission, type PermissionDecisionRecord } from "./runPermissionPolicy.js";
import {
  advertisesFormElicitation,
  interactiveRequestQuestion,
  isCapabilityGatedMethod,
  permissionRequestQuestion,
  type AskedUser,
} from "./vendorQuestion.js";
import { getRuntimeAdapterSpec, isAcpRuntimeAdapter } from "../runtimeAdapters/specs.js";
import { normalizeAcpFailure, RETAINED_MODEL_HANDOFF_MESSAGE, type AcpRuntimeFailure } from "../runtimeAdapters/acpFailure.js";
import { acpModelChoiceNamesAlias } from "./runModelSelection.js";

// Registry adapters have dynamic keys; admission is checked against the catalog.
type ConversationProtocolAdapter = string;

/** The session a launch works in and how full it last said it was. */
export interface SessionProgress {
  session_id: string;
  context_window: { used: number; size: number } | null;
}

export interface AcpSessionConfigSelection {
  id: string;
  type: "select" | "boolean";
  value: string | boolean;
  category: string | null;
  /**
   * A saved or inherited selection, not one asked for in this turn's request.
   * When the live session no longer offers it, or does not apply it, the
   * runtime keeps its default and the Run goes on; an explicit selection
   * fails the Run instead (`sessions/sessionConfig.ts`).
   */
  fallback_to_default?: boolean;
}

export function acpSessionConfigFromRunOverride(value: unknown, strictConversationModel = false): AcpSessionConfigSelection[] {
  const override = record(value);
  const candidate = override.acp_session_config;
  const saved = override.acp_session_config_source === "saved";
  const selections = (Array.isArray(candidate) ? candidate : []).flatMap((entry): AcpSessionConfigSelection[] => {
    const item = record(entry);
    const id = stringField(item, "id");
    const type = item.type === "select" || item.type === "boolean" ? item.type : null;
    const category = typeof item.category === "string" ? item.category : item.category === null ? null : undefined;
    const validValue = type === "select" ? typeof item.value === "string" : typeof item.value === "boolean";
    return id && type && category !== undefined && validValue
      ? [{ id, type, value: item.value as string | boolean, category, ...(saved && !(strictConversationModel && category === "model") ? { fallback_to_default: true } : {}) }]
      : [];
  });
  // Older queued conversation turns may have discarded the model at admission.
  if (strictConversationModel && !selections.some(selection => selection.category === "model")) {
    const dropped = Array.isArray(override.acp_session_config_dropped)
      ? override.acp_session_config_dropped.map(record).find(entry => entry.category === "model") : undefined;
    if (dropped && typeof dropped.id === "string" && typeof dropped.value === "string") {
      selections.push({ id: dropped.id, category: "model", type: "select", value: dropped.value });
    }
  }
  return selections;
}

/**
 * Forces the selections a runtime's spec declares for a strict host, over
 * whatever the caller asked for on the same option.
 *
 * The caller's choice loses. The built-in
 * host's namespace is already the boundary, and a vendor sandbox left on
 * inside it does not add a boundary — it takes the Run's own workspace away
 * (ADR 0016 section 2). A member who picked "ask for approval" on a host with
 * nobody to ask would get a Run that cannot write and cannot say why.
 */
export function withStrictHostSelections(
  selections: AcpSessionConfigSelection[],
  forced: ReadonlyArray<AcpSessionConfigSelection> | undefined,
): AcpSessionConfigSelection[] {
  if (!forced?.length) return selections;
  const forcedIds = new Set(forced.map((selection) => selection.id));
  return [...selections.filter((selection) => !forcedIds.has(selection.id)), ...forced];
}

export function withAcpModelSelection(
  selections: AcpSessionConfigSelection[],
  model: string | null,
): AcpSessionConfigSelection[] {
  if (!model) return selections;
  return [
    ...selections.filter((selection) => selection.category !== "model"),
    { id: "model", type: "select", value: model, category: "model" },
  ];
}

export function createCliConversationController(input: {
  runtime_key: ConversationProtocolAdapter;
  prompt?: string;
  prompts?: string[];
  prompt_blocks?: ContentBlock[][];
  cwd: string;
  /** Ask a capable runtime to admit its Host-local tool directory, resolved by the Host. */
  local_tool_directory?: boolean;
  session_config?: AcpSessionConfigSelection[];
  conversation_managed_model?: boolean;
  wechat_model_alternatives?: readonly string[];
  runtime_session_id?: string | null;
  allow_resumed_model_change?: boolean;
  on_text_delta?: (delta: string) => void;
  /**
   * Reasoning, on the channel a runtime uses when it keeps reasoning separate
   * from its answer. Delivered apart from `on_text_delta` so the two never
   * have to be told apart downstream by inspecting the text.
   */
  on_thought_delta?: (delta: string) => void;
  /**
   * What this run actually executes against, when the caller already knows —
   * a bound run's provider model. Distinct from the model-category ACP
   * selection, whose identifier can live in the runtime's own namespace.
   *
   * When present it is the authority, because it is the server's own decision
   * — the environment and config it wrote are what the runtime obeys. Reading
   * the runtime's echo instead would report an alias (`default`) or, on a
   * resumed session, the previous turn's model.
   */
  attributed_model?: string | null;
  on_protocol_event?: (event: Record<string, unknown>) => void;
  on_usage_checkpoint?: (usage: CanonicalUsage) => void;
  /** The session a prompt was sent to, then again whenever it says how full it is. */
  on_session_progress?: (progress: SessionProgress) => void;
  on_model_selected?: (model: string | null) => void;
  /**
   * The runtime's own report, on the main session of this launch's prompt, that a response came from another
   * model than the session's — its adapter's declared fallback notice (`runtimeModelFallback.ts`). Only an
   * explicit report; never inferred from an echo, a usage row or a model id spelled otherwise, and never from a
   * resumed session's replay or a child session.
   */
  on_model_fallback?: (report: { title: string; description: string | null }) => void;
  /**
   * Fired once per permission request, whatever the outcome, so a caller with
   * a durable event stream can record that this Run was pre-authorized. A
   * caller with no such stream may omit it. The decision itself is
   * unaffected either way.
   */
  on_permission_decision?: (record: PermissionDecisionRecord) => void;
}): CliStdioController | undefined {
  const prompts = input.prompts?.filter((prompt) => prompt.trim())
    ?? (input.prompt?.trim() ? [input.prompt] : []);
  const promptBlocks = input.prompt_blocks?.filter((blocks) => blocks.length > 0);
  if (prompts.length === 0 && (!promptBlocks || promptBlocks.length === 0)) return undefined;
  const normalized = { ...input, prompts, prompt_blocks: promptBlocks };
  if (isAcpRuntimeAdapter(input.runtime_key)) return new AcpController(normalized);
  return undefined;
}

type Send = (message: Record<string, unknown>) => void;

/**
 * Cursor's legacy `variants` ACP picker formats selectable model ids with a
 * bracketed variant suffix (e.g. `default[]`, `sonnet-4[thinking=high]`),
 * whereas its parameterized picker (`clientCapabilities._meta.parameterizedModelPicker`)
 * uses bare model names matching `cursor/list_available_models`.
 */
export function isCursorVariantModelValue(value: unknown): boolean {
  return typeof value === "string" && isCursorVariantModelString(value);
}

/** Between `session/new` (2) and the first `session/set_config_option` (3.xx); never a prompt id (4+). */
const AUTHENTICATE_REQUEST_ID = 2.5;

/** Ids of additional-input prompts, clear of the turn's own `4 + index`. */
const FIRST_FOLLOW_UP_ID = 100_000;
/** How long a refusal of a second prompt may take; silence after it means the runtime has the message. */
const FOLLOW_UP_REFUSAL_WINDOW_MS = 3_000;

interface FollowUp {
  prompt: ContentBlock[];
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
  /** Null once its delivery outcome is known; the prompt itself may still be running. */
  settle: ((value: "injected" | "promptRequired" | Error) => void) | null;
}
const SESSION_PRESERVING_FAILURES = new Set(["auth", "quota", "rate_limit", "transient"]);

/**
 * General Agent Client Protocol controller. All three conversation runtimes
 * use this lifecycle. Claude uses its ACP adapter.
 */
export class AcpController implements CliStdioController {
  private alternativeIndex = 0;
  private prePromptActivity = false;
  private phase: "initialize" | "session_new" | "authenticate" | "set_config" | "prompt" | "terminal" = "initialize";
  private completed = false;
  private error: string | null = null;
  private failure: AcpRuntimeFailure | undefined;
  private phaseStartedAt = Date.now();
  private resumeHandshakeFailed = false;
  private retainedModelHandoffRequired = false;
  /** The live session does not offer, or did not apply, the requested model. Nothing was prompted. */
  private modelSelectionRefused = false;
  /**
   * Whether a `session/prompt` was ever sent. The runtime writes the session's
   * transcript when it answers one. A session that dies before that — on a
   * config option, say — leaves nothing to resume. Do not report its id. The
   * next turn would fail with "Internal error: no rollout found", one failure
   * after the one that actually went wrong.
   */
  private prompted = false;
  /**
   * ACP Agent Auth is per process: an Agent whose copy is logged in on its
   * host (Cursor, after `agent login`) still answers the first session
   * request with "authenticate first". The method it advertised in
   * `initialize` is kept so that answer is handled here, once, rather than
   * surfacing as a failed Run the user has to understand.
   */
  private agentAuthMethodId: string | null = null;
  private authenticated = false;
  private supportsAdditionalDirectories = false;
  private configIndex = 0;
  private activeConfigRequestId: number | null = null;
  private activeModelAlias = false;
  /** The model the session was on before an alias was sent; an unchanged echo does not prove the alias was honoured. */
  private aliasPreviousValue: unknown = null;
  /** Saved selections the live session did not offer or apply; the runtime kept its default. */
  private droppedConfig: Array<{ id: string; category: string | null; value: string | boolean; reason: "option_unavailable" | "value_unavailable" | "not_applied" }> = [];
  private advertisedConfigOptions: Record<string, unknown>[] = [];
  private sessionId: string | null = null;
  private text = "";
  private singleTextReply = true;
  private answerMessageId: string | null = null;
  private answerInterrupted = false;
  private usage: CanonicalUsage | null = null;
  private cacheLifetime?: 300 | 3600;
  private claudeReceipts = new Set<string>();
  private claudePromptUsage: CanonicalUsage | null = null;
  private modelUsage: CanonicalModelUsage[] = [];
  private selectedModel: string | null;
  private reportedUsageModel: string | null = null;
  private replyModels = new Set<string>();
  private answerModels = new Set<string>();
  private reportedFallback = false;
  private acp: import("@rainver/protocol").AcpRuntimeInfo | null = null;
  private sendLive: Send | null = null;
  private steerId = -1;
  private pendingSteer: { id: number; prompt: ContentBlock[]; settle: (value: "injected" | "promptRequired" | Error) => void } | null = null;
  private finishAfterSteer: (() => void) | null = null;
  /**
   * Additional input for a runtime without the steering extension: a second
   * `session/prompt` in the same session. What it does to the work in progress
   * is the runtime's own design (Cursor ends its turn for it, another queues
   * it). One that refuses a second prompt while the first is active gets it
   * again as soon as that prompt ends, in this same turn.
   */
  private followUps = new Map<number, FollowUp>();
  private heldFollowUps: FollowUp[] = [];
  private lastFollowUpId = FIRST_FOLLOW_UP_ID - 1;
  private basePromptAnswered = false;
  /** Input accepted before the turn's own prompt left; released once it did. */
  private awaitingPrompt: Array<(sent: boolean) => void> = [];
  private childSessions = new Map<string, { parent: string; state: string }>();
  private subscriptionQuota: {
    status: string;
    rate_limit_type: string;
    utilization: number;
    resets_at: number;
    is_using_overage: boolean;
  } | null = null;
  /** The runtime's last report of how full its session context is (ACP `usage_update`). */
  private contextWindow: { used: number; size: number } | null = null;
  /**
   * Occupancy samples only. Notifications may repeat, include output, or
   * reset at compaction; their sum is never a token-spend or call-count meter.
   */
  private usageUpdates = 0;
  private usageUpdatesUsedTotal = 0;
  private promptIndex = 0;
  private sentPromptCount = 0;
  /**
   * The runtime's own question, once it asked one (`modules/runtime-adapters.md`,
   * "Interactive requests from the runtime"). From then on
   * the turn is being cancelled: whatever the prompt ends with completes it.
   */
  private askedUser: AskedUser | null = null;
  private yieldRequested = false;

  constructor(private readonly input: {
    runtime_key: ConversationProtocolAdapter;
    prompts: string[];
    prompt_blocks?: ContentBlock[][];
    cwd: string;
    local_tool_directory?: boolean;
    session_config?: AcpSessionConfigSelection[];
    conversation_managed_model?: boolean;
    wechat_model_alternatives?: readonly string[];
    runtime_session_id?: string | null;
    allow_resumed_model_change?: boolean;
      on_text_delta?: (delta: string) => void;
    on_thought_delta?: (delta: string) => void;
    attributed_model?: string | null;
    on_protocol_event?: (event: Record<string, unknown>) => void;
  on_usage_checkpoint?: (usage: CanonicalUsage) => void;
    on_session_progress?: (progress: SessionProgress) => void;
  on_model_selected?: (model: string | null) => void;
    on_model_fallback?: (report: { title: string; description: string | null }) => void;
    on_permission_decision?: (record: PermissionDecisionRecord) => void;
  }) {
    this.selectedModel = input.attributed_model ?? null;
  }

  start(send: Send): void {
    this.sendLive = send;
    this.phaseStartedAt = Date.now();
    // Cursor 2026.12.10/2026.12.15 switch between `parameterized` (matching
    // `cursor/list_available_models`) and legacy `variants` (`default[]`) based
    // on `clientCapabilities._meta.parameterizedModelPicker`. Keep legacy
    // variant mode only when this Run explicitly asks for a saved variant id.
    const cursorParameterized = this.input.runtime_key === "acp_cursor"
      && !this.input.session_config?.some(
        (selection) => selection.category === "model" && isCursorVariantModelValue(selection.value),
      );
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          _meta: {
            terminal_output: true,
            ...(cursorParameterized ? { parameterizedModelPicker: true } : {}),
          },
          subagents: {},
          session: { configOptions: { boolean: {} }, compaction: {}, notices: {} },
          // Only where the runtime's question tool depends on it:
          // advertising it is what lets that question reach us, as a form we
          // translate into the reply rather than one the runtime drops.
          ...(advertisesFormElicitation(this.input.runtime_key) ? { elicitation: { form: {} } } : {}),
        },
        clientInfo: { name: "rainver", version: "1" },
      },
    });
  }

  // Async only to match `CliStdioController`'s interface (shared with
  // `CodexQuotaController`'s unrelated app-server RPC, which does need it —
  // see localCliExecution.ts). This body stays fully synchronous: every
  // `send()` this method needs to produce still happens before it returns.
  // Call sites assert on `send()` output with no `await`. Do not make this
  // body actually await: those call sites would stop compiling.
  // eslint-disable-next-line @typescript-eslint/require-await
  async receive(message: Record<string, unknown>, send: Send, closeStdin: () => void): Promise<void> {
    if (this.pendingSteer && message.id === this.pendingSteer.id && message.method === undefined) {
      const pending = this.pendingSteer;
      this.pendingSteer = null;
      const outcome = record(message.result).outcome;
      if (message.jsonrpc !== "2.0" || message.error) pending.settle(new Error("Runtime did not acknowledge the additional input"));
      else if (outcome === "injected") pending.settle(outcome);
      else if (outcome === "promptRequired") {
        // The turn ended first and the runtime started nothing: the content is
        // ours to submit, as the next prompt of this same Run.
        const followUp: FollowUp = { prompt: pending.prompt, attempts: 0, settle: pending.settle };
        this.finishAfterSteer = null;
        if (this.basePromptAnswered && this.followUps.size === 0) this.sendFollowUp(followUp, send);
        else this.heldFollowUps.push(followUp);
        return;
      }
      else {
        send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } });
        pending.settle(new Error("Runtime returned an unsupported steering outcome"));
        this.fail(`${this.label()} ACP started work outside the owned prompt lifecycle`, closeStdin);
      }
      this.finishWhenIdle();
      return;
    }
    // A timed-out steering acknowledgement can arrive while the original
    // prompt is still working. It cannot complete or fail a different request.
    if (message.method === undefined && typeof message.id === "number"
      && Number.isInteger(message.id) && message.id < 0 && message.id > this.steerId) return;
    // A failed turn is draining until its Host confirms exit. Late frames
    // cannot replace its cause or send another prompt on that process.
    if (this.error || (this.completed && (message.result !== undefined || message.error !== undefined))) return;
    if (message.jsonrpc !== "2.0") {
      this.fail(`${this.label()} ACP emitted a message without jsonrpc 2.0`, closeStdin);
      return;
    }
    if (message.method === "_auth/status_update" && message.id === undefined) {
      this.input.on_protocol_event?.(message);
      return;
    }
    if (message.method === "_claude/sdkMessage" && message.id === undefined) {
      this.captureClaudeResult(record(message.params));
      return;
    }
    const updateType = record(record(message.params).update).sessionUpdate;
    if (isServerRequest(message) || (message.method === "session/update"
      && updateType !== "config_option_update" && updateType !== "available_commands_update")) {
      this.prePromptActivity = true;
    }
    if (message.error) {
      if (this.completed) return;
      if (this.setAsideFollowUpError(message, send)) return;
      if ((this.askedUser || this.yieldRequested) && this.isPromptResponse(message.id)) {
        // A runtime may answer a cancelled prompt with an error rather than
        // `stopReason: "cancelled"`; either way the cancel was ours.
        this.completeInterruptedTurn(closeStdin);
        return;
      }
      if (
        this.phase === "session_new"
        && message.id === 2
        && !this.authenticated
        && this.agentAuthMethodId
        && isAcpAuthRequiredError(message.error)
      ) {
        this.enterPhase("authenticate");
        send({
          jsonrpc: "2.0",
          id: AUTHENTICATE_REQUEST_ID,
          method: "authenticate",
          params: { methodId: this.agentAuthMethodId },
        });
        return;
      }
      if (this.phase === "authenticate" && message.id === AUTHENTICATE_REQUEST_ID) {
        this.failure = { ...normalizeAcpFailure(this.input.runtime_key, message.error), phase: "authenticate", phase_elapsed_ms: Math.max(0, Date.now() - this.phaseStartedAt) };
        this.fail(
          `${this.label()} ACP authentication with '${this.agentAuthMethodId}' failed: ${this.failure.message}. `
            + "Log this Agent in on its host first.",
          closeStdin,
        );
        return;
      }
      this.failure = { ...normalizeAcpFailure(this.input.runtime_key, message.error), phase: this.phase === "terminal" ? "prompt" : this.phase,
        phase_elapsed_ms: Math.max(0, Date.now() - this.phaseStartedAt) };
      if (this.phase === "set_config" && message.id === this.activeConfigRequestId
        && (this.failure.category === "rate_limit" || this.failure.category === "quota"
          || this.failure.rpc_code === -32602 || this.failure.vendor_code === "model_not_found")
        && this.advanceWeChatModel(this.orderedConfig()[this.configIndex])) {
        this.failure = undefined;
        this.sendNextConfigOrPrompt(send, closeStdin);
        return;
      }
      // An account refusal says nothing about whether the stored session exists.
      if (this.phase === "session_new" && message.id === 2 && this.input.runtime_session_id
        && !SESSION_PRESERVING_FAILURES.has(this.failure.category)) {
        this.resumeHandshakeFailed = true;
      }
      // An account or service failure while a model is being set says nothing about the model.
      if (this.phase === "set_config" && message.id === this.activeConfigRequestId && !SESSION_PRESERVING_FAILURES.has(this.failure.category)) {
        this.failSelection(this.orderedConfig()[this.configIndex], `${this.label()} ACP RPC failed: ${this.failure.message}`, closeStdin);
        return;
      }
      this.fail(`${this.label()} ACP RPC failed: ${this.failure.message}`, closeStdin);
      return;
    }
    if (isServerRequest(message) && message.method === "session/request_permission") {
      const params = record(message.params);
      const question = this.inScopeQuestionRequest(params)
        ? this.askedUser ?? permissionRequestQuestion(this.input.runtime_key, params)
        : null;
      if (question) {
        this.askUser(question, { jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } }, send);
        return;
      }
      this.approvePermissionRequest(message, send, closeStdin);
      return;
    }
    if (
      isServerRequest(message)
      && !isCapabilityGatedMethod(message.method)
      && this.inScopeQuestionRequest(record(message.params))
    ) {
      // Not a tool permission: the runtime is asking the person something.
      // Answered with the protocol's cancel (or a refusal, for a method with
      // no cancel of its own), and the turn ends on the question.
      const answer = message.method === "elicitation/create"
        ? { jsonrpc: "2.0", id: message.id, result: { action: "cancel" } }
        : {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: `Rainver answers '${message.method}' by ending the turn with the question` },
          };
      this.askUser(
        this.askedUser ?? interactiveRequestQuestion(
          this.input.runtime_key,
          this.label(),
          message.method,
          record(message.params),
        ),
        answer,
        send,
      );
      return;
    }
    if (isServerRequest(message)) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32601,
          message: `Rainver does not permit interactive ACP request '${message.method}'`,
        },
      });
      this.fail(
        `${this.label()} ACP requested unsupported interactive method '${message.method}'`,
        closeStdin,
      );
      return;
    }
    if (message.id === 1 && this.phase === "initialize") {
      if (record(message.result).protocolVersion !== 1) {
        this.fail(`${this.label()} ACP did not negotiate protocol version 1`, closeStdin);
        return;
      }
      this.input.on_protocol_event?.(message);
      this.acp = acpRuntimeInfo(message.result);
      this.agentAuthMethodId = acpAgentAuthMethodId(message.result);
      const directoryCapability = record(record(record(message.result).agentCapabilities).sessionCapabilities).additionalDirectories;
      this.supportsAdditionalDirectories = directoryCapability !== null && typeof directoryCapability === "object" && !Array.isArray(directoryCapability);
      this.enterPhase("session_new");
      if (this.input.runtime_session_id) this.sessionId = this.input.runtime_session_id;
      this.captureSelectedModel(record(message.result));
      this.openSession(send);
      return;
    }
    if (message.id === AUTHENTICATE_REQUEST_ID && this.phase === "authenticate") {
      this.authenticated = true;
      this.enterPhase("session_new");
      this.openSession(send);
      return;
    }
    if (message.id === 2 && this.phase === "session_new") {
      this.sessionId =
        this.input.runtime_session_id
        ?? stringField(record(message.result), "sessionId");
      this.captureSelectedModel(record(message.result));
      if (!this.sessionId) {
        this.fail(`${this.label()} ACP returned no session id`, closeStdin);
        return;
      }
      this.captureConfigOptions(record(message.result));
      if (this.input.conversation_managed_model) {
        const model = this.advertisedConfigOptions.find(option => option.category === "model" && option.type === "select");
        // Default is a Rainver picker choice. Send it only when it is also an
        // actual adapter option; older Cursor adapters in variants mode expose
        // `default[]` instead of `default`.
        const choices = model ? configChoiceValues(model) : [];
        const defaultValue = choices.includes("default")
          ? "default"
          : this.input.runtime_key === "acp_cursor" && choices.includes("default[]")
            ? "default[]"
            : null;
        const defaultOptionId = model && defaultValue ? stringField(model, "id") : null;
        this.input.session_config = this.input.session_config?.flatMap(selection => {
          if (selection.category !== "model" || selection.value !== "default") return [selection];
          return defaultOptionId && defaultValue ? [{ ...selection, id: defaultOptionId, value: defaultValue }] : [];
        });
      }
      if (!this.sendNextConfig(send, closeStdin)) {
        this.enterPhase("prompt");
        this.prompt(send);
      }
      return;
    }
    if (this.phase === "set_config" && message.id === this.activeConfigRequestId) {
      const selection = this.orderedConfig()[this.configIndex];
      if (!selection || !Array.isArray(record(message.result).configOptions)) {
        this.failSelection(selection, `${this.label()} ACP returned no config options after applying a session option`, closeStdin);
        return;
      }
      this.captureConfigOptions(record(message.result));
      const appliedOption = this.advertisedConfigOptions.find((option) => option.id === selection.id);
      // Some adapters resolve model aliases in set_config_option itself. The
      // successful response supplies the canonical picker value; Rainver must
      // neither guess that mapping nor keep attributing usage to the alias.
      // A picker value alone is not proof: an adapter that ignores an alias
      // it does not know echoes the unchanged default, which is also a picker
      // value. A strict selection needs an acknowledgement that names the
      // alias. For a selection that permits fallback, a changed value also
      // counts as an acknowledgement.
      const resolvedAlias = this.activeModelAlias && appliedOption
        && typeof appliedOption.currentValue === "string"
        && configChoiceValues(appliedOption).includes(appliedOption.currentValue)
        && (aliasNamesChoice(appliedOption, appliedOption.currentValue, String(selection.value))
          || (selection.fallback_to_default && appliedOption.currentValue !== this.aliasPreviousValue));
      // Non-Cursor adapters may resolve `default` to a concrete model id, but
      // echoing the unchanged previous concrete model is never confirmation.
      // Cursor's own `default` / `default[]` choices confirm verbatim.
      const runtimeDefault = this.input.conversation_managed_model
        && this.input.runtime_key !== "acp_cursor"
        && selection.category === "model"
        && selection.value === "default"
        && typeof appliedOption?.currentValue === "string"
        && appliedOption.currentValue.length > 0
        && appliedOption.currentValue !== this.aliasPreviousValue;
      if (!appliedOption || appliedOption.type !== selection.type
        || appliedOption.category !== selection.category
        || (appliedOption.currentValue !== selection.value && !resolvedAlias && !runtimeDefault)) {
        if (selection.fallback_to_default) {
          // The session stays on whatever it was on; the turn goes ahead.
          this.dropConfig(selection, "not_applied");
          this.configIndex += 1;
          if (!this.sendNextConfig(send, closeStdin)) {
            this.enterPhase("prompt");
            this.prompt(send);
          }
          return;
        }
        if (appliedOption?.type === "select" && appliedOption.category === "model"
          && !configChoiceValues(appliedOption).includes(String(selection.value))
          && this.advanceWeChatModel(selection)) {
          this.sendNextConfigOrPrompt(send, closeStdin);
          return;
        }
        this.failSelection(
          selection,
          `${this.label()} ACP did not apply session option '${selection.id}' `
            + `(asked for '${String(selection.value)}', runtime is on `
            + `'${String(appliedOption?.currentValue ?? "none")}')`,
          closeStdin,
        );
        return;
      }
      if (selection.category === "model" && !this.input.attributed_model) {
        this.selectedModel = String(appliedOption.currentValue);
      }
      this.configIndex += 1;
      if (!this.sendNextConfig(send, closeStdin)) {
        this.enterPhase("prompt");
        this.prompt(send);
      }
      return;
    }
    if (this.isPromptResponse(message.id)) {
      const superseded = this.settlePrompt(message.id as number);
      const result = record(message.result);
      const stopReason = stringField(result, "stopReason");
      const hasUsage = result.usage !== undefined && result.usage !== null;
      const rawUsage = recordOrNull(result.usage);
      const reportedUsage = rawUsage ? usageFromAcp(rawUsage) : null;
      if (hasUsage && !reportedUsage) {
        this.fail(`${this.label()} ACP returned invalid token usage`, closeStdin);
        return;
      }
      const usage = withClaudeCacheTtl(reportedUsage, this.claudePromptUsage);
      this.claudePromptUsage = null;
      this.usage = addUsage(this.usage, usage);
      if (this.canReadClaudeReceipts() && reportedUsage && this.usage) this.input.on_usage_checkpoint?.(this.usage);
      const reportedModels = this.input.attributed_model ? [] : modelUsageFromAcpQuota(result._meta, this.input.runtime_key);
      for (const row of reportedModels) {
        if ((row.usage.output_tokens ?? 0) > 0) this.replyModels.add(row.model);
      }
      if (reportedModels.length > 0) {
        const cacheWriters = reportedModels.filter(({ usage }) => (usage.cache_creation_input_tokens ?? 0) > 0);
        for (const row of reportedModels) {
          const ttl = usage?.cache_creation_1h_input_tokens;
          const modelUsage = ttl !== undefined && row.usage.cache_creation_1h_input_tokens === undefined
            && cacheWriters.length === 1 && cacheWriters[0] === row
            && row.usage.cache_creation_input_tokens === usage?.cache_creation_input_tokens
            ? { ...row.usage, cache_creation_1h_input_tokens: ttl } : row.usage;
          this.modelUsage = addModelUsage(this.modelUsage, row.model, modelUsage);
        }
        if (reportedModels.length === 1) this.input.on_model_selected?.(reportedModels[0]!.model);
      } else {
        const model = this.input.attributed_model ?? this.reportedUsageModel ?? this.selectedModel;
        if (usage) this.modelUsage = addModelUsage(this.modelUsage, model && model !== "default" ? model : null, usage);
      }
      if (stopReason !== "end_turn" && !superseded && !this.askedUser && !this.yieldRequested) {
        this.fail(`${this.label()} ACP turn ended with stop reason '${stopReason ?? "unknown"}'`, closeStdin);
        return;
      }
      if (this.askedUser || this.yieldRequested) {
        this.completeInterruptedTurn(closeStdin);
      } else if (this.continuesWithFollowUp()) {
        // What was said so far stays in the transcript; the next words are a new message.
        this.answerInterrupted = true;
      } else if (this.promptIndex + 1 < this.promptCount()) {
        this.promptIndex += 1;
        this.basePromptAnswered = false;
        this.text = "";
        this.answerMessageId = null;
        this.answerInterrupted = false;
        this.prompt(send);
      } else {
        const finish = () => {
          this.completed = true;
          this.enterPhase("terminal");
          closeStdin();
        };
        if (this.pendingSteer || this.hasChildWork()) this.finishAfterSteer = finish;
        else finish();
      }
      return;
    }
    if (message.method === "session/update") {
      const params = record(message.params);
      const update = record(params.update);
      const updateSession = stringField(params, "sessionId");
      if (updateSession !== this.sessionId && (!updateSession || !this.childSessions.has(updateSession))) {
        this.fail(`${this.label()} ACP returned an out-of-scope session update`, closeStdin);
        return;
      }
      if (this.phase === "prompt" && (
        updateSession !== this.sessionId || update.sessionUpdate === "subagent_update"
        || update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update" || update.sessionUpdate === "plan"
      )) this.singleTextReply = false;
      if (update.sessionUpdate === "subagent_update") {
        const childId = stringField(update, "sessionId");
        if (!childId || childId.length > 256 || childId === this.sessionId || childId === updateSession
          || (this.childSessions.has(childId) && this.childSessions.get(childId)!.parent !== updateSession)
          || (!this.childSessions.has(childId) && this.childSessions.size >= 256)) {
          this.fail(`${this.label()} ACP returned an invalid child session`, closeStdin);
          return;
        }
        const old = this.childSessions.get(childId);
        const childState = record(update.state);
        const state = childState.state === "idle" && Array.isArray(childState.background) && childState.background.length > 0
          ? "background" : ["running", "requires_action", "idle"].includes(String(childState.state)) ? String(childState.state) : old?.state ?? "running";
        this.childSessions.set(childId, { parent: updateSession!, state });
      }
      if (updateSession !== this.sessionId) {
        // Child output is visible work, not the parent's answer/occupancy.
        // Namespace tool ids so two native sessions cannot overwrite one row.
        const callId = stringField(update, "toolCallId");
        this.input.on_protocol_event?.({ ...message, params: { ...params, _rainverChildSession: true, update: {
          ...update, ...(callId ? { toolCallId: `${updateSession}:${callId}` } : {}),
        } } });
        this.finishWhenIdle();
        return;
      }
      if (update.sessionUpdate === "tool_call") this.answerInterrupted = true;
      if (update.sessionUpdate === "compaction_update" && update.status === "completed") this.cacheLifetime = undefined;
      this.captureSubscriptionQuota(params, update);
      const actualModel = stringField(record(update._meta), "_claude/model");
      if (actualModel && /^[\w./:[\]-]{1,256}$/.test(actualModel) && actualModel !== "default") {
        if (this.phase === "prompt" && update.sessionUpdate === "agent_message_chunk") {
          this.replyModels.add(actualModel);
        }
        if (this.phase === "prompt" && this.prompted) this.answerModels.add(actualModel);
        this.reportedUsageModel = actualModel;
        if (!this.input.attributed_model) this.input.on_model_selected?.(actualModel);
      }
      // A fallback the runtime itself reports for this launch's own prompt (or just after its final answer), under the
      // notice its adapter catalog entry declares — never a restored session's metadata (ADR 0037).
      if ((this.phase === "prompt" || this.phase === "terminal") && this.prompted) {
        const fallback = runtimeModelFallbackNotice(this.input.runtime_key, update);
        if (fallback) {
          this.reportedFallback = true;
          this.input.on_model_fallback?.(fallback);
        }
      }
      this.captureContextWindow(update);
      if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
        const thought = update.sessionUpdate === "agent_thought_chunk";
        if (this.phase !== "prompt") {
          this.fail(
            `${this.label()} ACP returned an out-of-order ${thought ? "agent-thought" : "agent-message"} chunk`,
            closeStdin,
          );
          return;
        }
        const content = record(update.content);
        const delta = content.type === "text" ? stringField(content, "text") : null;
        if (delta === null) {
          this.fail(
            `${this.label()} ACP returned an invalid ${thought ? "agent-thought" : "agent-message"} chunk`,
            closeStdin,
          );
          return;
        }
        if (this.promptIndex === this.promptCount() - 1) {
          // Reasoning is deliberately kept out of `this.text`: that is the
          // turn's answer, and it feeds output_text and the measurement
          // fallback.
          if (thought) {
            if (delta.trim()) this.singleTextReply = false;
            this.input.on_thought_delta?.(delta);
          } else {
            // ACP chunks belong to a message, not one concatenated turn.
            // Anonymous messages can only be separated at actual tool work.
            const messageId = stringField(update, "messageId");
            if (delta.trim() && (this.answerInterrupted || (messageId !== null && this.text.trim().length > 0 && messageId !== this.answerMessageId))) {
              if (this.text.trim()) this.singleTextReply = false;
              this.text = "";
            }
            if (delta.trim()) {
              this.answerInterrupted = false;
              this.answerMessageId = messageId;
            }
            this.text += delta;
            this.input.on_text_delta?.(delta);
          }
        }
      }
      if (update.sessionUpdate === "config_option_update") {
        this.captureConfigOptions(update);
        if (this.phase === "prompt") this.reportModel();
      }
      // Session metadata notifications are not scoped to a prompt turn. An
      // Agent may publish them while restoring a known session, while we
      // acknowledge one prompt before sending the next, or just after its
      // final prompt response. During resume the session id is already known
      // and checked above; a new session must first return its id. Message
      // chunks remain turn-scoped and are rejected above outside `prompt`.
      if (this.phase !== "set_config" && this.phase !== "prompt"
        && this.phase !== "terminal"
        && !(this.phase === "session_new" && this.input.runtime_session_id)) {
        this.fail(`${this.label()} ACP returned an out-of-order session update`, closeStdin);
        return;
      }
      if (this.phase === "prompt" && this.promptIndex === this.promptCount() - 1) {
        this.input.on_protocol_event?.(message);
      }
      this.finishWhenIdle();
      return;
    }
    if (hasResponseId(message)) {
      this.fail(
        `${this.label()} ACP returned unexpected response id '${String(message.id)}' during ${this.phase}`,
        closeStdin,
      );
      return;
    }
    // A notification we do not recognise is ignorable: it carries no id, so
    // nothing is waiting on an answer, and skipping it leaves the protocol in
    // the same state. Do not fail the turn on one. `codex-acp` announces
    // `_auth/status_update` right after `initialize`, and the underscore is
    // ACP's own marker for an extension. An unknown *request* is different
    // and is refused above, because the peer does wait for that one.
    if (typeof message.method === "string") return;
    this.fail(`${this.label()} ACP returned an unsupported protocol message`, closeStdin);
  }

  result() {
    const fallbackModel = this.reportedUsageModel ?? this.selectedModel;
    const modelUsage = this.claudePromptUsage
      ? addModelUsage(this.modelUsage, fallbackModel && fallbackModel !== "default" ? fallbackModel : null, this.claudePromptUsage)
      : this.modelUsage;
    const observedSessionConfigOptions: RuntimeSessionConfigOption[] = this.completed && !this.error
      ? parseAcpWireConfigOptions(this.advertisedConfigOptions)
      : [];
    return {
      completed: this.completed,
      acp: this.acp,
      error: this.error,
      ...(this.failure ? { failure: this.failure } : {}),
      ...(this.resumeHandshakeFailed ? { resume_handshake_failed: true } : {}),
      ...(this.modelSelectionRefused ? { model_selection_refused: true as const } : {}),
      ...(this.retainedModelHandoffRequired ? { retained_model_handoff_required: true as const } : {}),
      // A `session/resume` sent and never answered: when the Run is stopped
      // for silence or its budget here, the stored session is what hung.
      ...(this.input.runtime_session_id && this.phase === "session_new" && !this.error ? { resume_unanswered: true } : {}),
      text: this.text,
      reply_model: this.sentPromptCount === 1 && !this.askedUser && !this.yieldRequested && !this.reportedFallback
        && this.replyModels.size === 1 ? [...this.replyModels][0] : undefined,
      answer_models: [...this.answerModels],
      single_text_reply: this.singleTextReply && this.sentPromptCount === 1 && !this.askedUser && !this.yieldRequested,
      // A prompted session is durable. An account failure cannot disprove
      // the durability of an existing session, even before initialize replies.
      external_session_id: this.prompted ? this.sessionId : this.input.runtime_session_id && this.failure
        && SESSION_PRESERVING_FAILURES.has(this.failure.category) ? this.input.runtime_session_id : null,
      usage: addUsage(this.usage, this.claudePromptUsage),
      // A wholly unattributed run can still use the aggregate-only contract.
      model_usage: modelUsage.some(row => row.model !== null) ? modelUsage : [],
      subscription_quota: this.subscriptionQuota,
      context_window: this.contextWindow,
      usage_updates: { count: this.usageUpdates, used_total: this.usageUpdatesUsedTotal },
      acp_prompt_count: this.sentPromptCount,
      ...(this.cacheLifetime ? { cache_ttl_seconds: this.cacheLifetime } : {}),
      prompt_sent: this.prompted,
      last_phase: this.phase,
      asked_user: this.askedUser,
      ...(this.droppedConfig.length ? { dropped_session_config: [...this.droppedConfig] } : {}),
      ...(observedSessionConfigOptions.length ? { observed_session_config_options: observedSessionConfigOptions } : {}),
    };
  }

  private dropConfig(selection: AcpSessionConfigSelection, reason: "option_unavailable" | "value_unavailable" | "not_applied"): void {
    this.droppedConfig.push({ id: selection.id, category: selection.category, value: selection.value, reason });
  }

  reject(message: string): void {
    if (!this.error && !this.completed) this.error = message;
    this.pendingSteer?.settle(new Error(message));
    this.pendingSteer = null;
    this.dropFollowUps(message);
  }

  /**
   * Whether this turn still takes additional input: from its launch until it
   * ends, on every runtime. An input in progress does not refuse the next one;
   * the live channel hands them over one at a time.
   */
  canSteer(): boolean {
    return Boolean(this.sendLive && this.phase !== "terminal" && !this.completed && !this.error
      && !this.askedUser && !this.yieldRequested && !this.finishAfterSteer);
  }

  requestYield(): boolean {
    if (!this.sendLive || !this.sessionId || this.phase !== "prompt" || this.completed || this.error) return false;
    if (this.yieldRequested) return true;
    this.yieldRequested = true;
    this.pendingSteer?.settle(new Error("Run is yielding to its delegated Agents"));
    this.pendingSteer = null;
    this.dropFollowUps("Run is yielding to its delegated Agents");
    this.sendLive({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } });
    return true;
  }

  /** Content has already crossed Runtime Context authorization at the caller. */
  async steer(prompt: ContentBlock[]): Promise<"injected" | "promptRequired"> {
    if (!this.canSteer() || this.pendingSteer) return "promptRequired";
    if (!this.lastPromptSent() && !await new Promise<boolean>(resolve => { this.awaitingPrompt.push(resolve); })) return "promptRequired";
    if (!this.canSteer() || this.pendingSteer) return "promptRequired";
    if (!this.acp?.capabilities.steering_idle_prompt_required) {
      return new Promise((resolve, reject) => {
        this.sendFollowUp({ prompt, attempts: 0, settle: value => {
          if (value instanceof Error) reject(value); else resolve(value);
        } }, this.sendLive!);
      });
    }
    return new Promise((resolve, reject) => {
      const id = this.steerId--;
      const timer = setTimeout(() => {
        if (this.pendingSteer?.id !== id) return;
        this.pendingSteer = null;
        reject(new Error("Additional input delivery was not acknowledged; it may have been received"));
        this.finishWhenIdle();
      }, 10_000);
      timer.unref?.();
      this.pendingSteer = { id, prompt, settle: value => {
        clearTimeout(timer);
        if (value instanceof Error) reject(value); else resolve(value);
      } };
      this.sendLive!({ jsonrpc: "2.0", id, method: "_session/steering", params: {
        sessionId: this.sessionId, prompt, _meta: { steering: { idleBehavior: "promptRequired" } },
      } });
    });
  }

  private lastPromptSent(): boolean {
    return this.phase === "prompt" && this.prompted && this.promptIndex === this.promptCount() - 1;
  }

  private isPromptResponse(id: unknown): boolean {
    return this.phase === "prompt" && typeof id === "number"
      && (this.followUps.has(id) || (id === 4 + this.promptIndex && !this.basePromptAnswered));
  }

  private sendFollowUp(followUp: FollowUp, send: Send): void {
    const id = ++this.lastFollowUpId;
    followUp.attempts += 1;
    this.followUps.set(id, followUp);
    this.singleTextReply = false;
    this.sentPromptCount += 1;
    send({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: this.sessionId, prompt: followUp.prompt } });
    // ACP v1 answers a prompt only when its turn ends. A runtime that refuses
    // one says so at once, so silence means it has the message.
    followUp.timer = setTimeout(() => { this.settleFollowUp(followUp, "injected"); }, FOLLOW_UP_REFUSAL_WINDOW_MS);
    followUp.timer.unref?.();
  }

  private settleFollowUp(followUp: FollowUp, outcome: "injected" | "promptRequired" | Error): void {
    clearTimeout(followUp.timer);
    const settle = followUp.settle;
    followUp.settle = null;
    settle?.(outcome);
  }

  /** Marks one prompt answered; true when a later prompt has taken the turn over from it. */
  private settlePrompt(id: number): boolean {
    const followUp = this.followUps.get(id);
    if (followUp) {
      this.followUps.delete(id);
      this.settleFollowUp(followUp, "injected");
      return id < this.lastFollowUpId;
    }
    this.basePromptAnswered = true;
    return this.followUps.size > 0 || this.lastFollowUpId >= FIRST_FOLLOW_UP_ID;
  }

  /** After a prompt's answer: another prompt is still being worked on, or a refused one can go now. */
  private continuesWithFollowUp(): boolean {
    if (!this.basePromptAnswered || this.followUps.size > 0) return true;
    const next = this.heldFollowUps.shift();
    if (!next) return false;
    this.sendFollowUp(next, this.sendLive!);
    return true;
  }

  /**
   * An error that is not this turn's failure: a runtime refusing a second
   * prompt while the first is active (kept until that one ends), or reporting
   * a prompt it gave up for a later one. An account or service failure is
   * always the turn's own.
   */
  private setAsideFollowUpError(message: Record<string, unknown>, send: Send): boolean {
    if (this.askedUser || this.yieldRequested || !this.isPromptResponse(message.id)) return false;
    if (SESSION_PRESERVING_FAILURES.has(normalizeAcpFailure(this.input.runtime_key, message.error).category)) return false;
    const id = message.id as number;
    const followUp = this.followUps.get(id);
    if (!followUp) {
      if (this.followUps.size === 0) return false;
      this.basePromptAnswered = true;
      this.answerInterrupted = true;
      return true;
    }
    if (!followUp.settle) return false;
    clearTimeout(followUp.timer);
    this.followUps.delete(id);
    const busy = !this.basePromptAnswered || this.followUps.size > 0;
    if (busy) this.heldFollowUps.push(followUp);
    // The first prompt ended while the refusal was on its way: the session is free now.
    else if (followUp.attempts < 2) this.sendFollowUp(followUp, send);
    else {
      this.followUps.set(id, followUp);
      return false;
    }
    return true;
  }

  /** The turn ends without them: one not sent was not received, one just sent may have been. */
  private dropFollowUps(reason: string): void {
    for (const followUp of this.followUps.values()) this.settleFollowUp(followUp, new Error(reason));
    for (const followUp of this.heldFollowUps.splice(0)) this.settleFollowUp(followUp, "promptRequired");
    for (const release of this.awaitingPrompt.splice(0)) release(false);
  }

  private hasChildWork(): boolean {
    return [...this.childSessions.values()].some(child => ["running", "requires_action", "background"].includes(child.state));
  }

  private finishWhenIdle(): void {
    if (!this.finishAfterSteer || this.pendingSteer || this.hasChildWork()) return;
    const finish = this.finishAfterSteer;
    this.finishAfterSteer = null;
    if (!this.error) finish();
  }

  private orderedConfig(): AcpSessionConfigSelection[] {
    const priority = new Map([
      ["model", 0],
      ["mode", 1],
      ["thought_level", 2],
      ["model_config", 3],
    ]);
    const alternative = this.input.wechat_model_alternatives?.[this.alternativeIndex - 1];
    return [...(this.input.session_config ?? [])].sort((left, right) =>
      (priority.get(left.category ?? "") ?? 4) - (priority.get(right.category ?? "") ?? 4))
      .map(selection => selection.category === "model" && alternative ? { ...selection, value: alternative } : selection);
  }

  private advanceWeChatModel(selection: AcpSessionConfigSelection | undefined): boolean {
    // ACP has no acknowledgement that proves a rejected prompt did not
    // execute. Only change configuration before input or execution activity.
    if (this.prompted || this.prePromptActivity || selection?.category !== "model") return false;
    const alternatives = this.input.wechat_model_alternatives ?? [];
    if (this.input.runtime_session_id && this.input.allow_resumed_model_change === false) {
      // Reuse an approved free model already active on the retained session.
      // This requires no configuration change.
      const current = this.advertisedConfigOptions.find(option => option.id === selection.id)?.currentValue;
      const index = alternatives.findIndex((value, index) => index >= this.alternativeIndex && value === current);
      if (index < 0) return false;
      this.alternativeIndex = index + 1;
      return true;
    }
    if (this.alternativeIndex >= alternatives.length) return false;
    this.alternativeIndex += 1;
    return true;
  }

  private sendNextConfigOrPrompt(send: Send, closeStdin: () => void): void {
    if (this.sendNextConfig(send, closeStdin)) return;
    this.enterPhase("prompt");
    this.prompt(send);
  }

  private sendNextConfig(send: Send, closeStdin: () => void): boolean {
    const selection = this.orderedConfig()[this.configIndex];
    if (!selection) return false;
    const option = this.advertisedConfigOptions.find((candidate) => candidate.id === selection.id);
    // Which options exist depends on the ones already set: Codex advertises
    // `fast-mode` at `session/new` and withdraws it once the model is one that
    // does not offer it. `model` is set first on purpose — it decides what the
    // rest even mean — so the withdrawn ones are exactly the ones this loop
    // reaches afterwards. An option the session no longer has cannot be set to
    // anything, including the value the composer was showing, so it is skipped
    // rather than made fatal. A mismatched *shape* is a different thing and
    // still fails: that is the runtime and the snapshot disagreeing about an
    // option both still have.
    if (!option) {
      if (selection.category === "model" && selection.fallback_to_default) {
        this.dropConfig(selection, "option_unavailable");
        this.configIndex += 1;
        return this.sendNextConfig(send, closeStdin);
      }
      if (selection.category === "model") {
        this.failSelection(selection, `${this.label()} ACP did not advertise the requested model option`, closeStdin);
        return true;
      }
      this.configIndex += 1;
      return this.sendNextConfig(send, closeStdin);
    }
    if (option.type !== selection.type || option.category !== selection.category) {
      if (selection.fallback_to_default) {
        this.dropConfig(selection, "option_unavailable");
        this.configIndex += 1;
        return this.sendNextConfig(send, closeStdin);
      }
      this.failSelection(
        selection,
        `${this.label()} ACP advertised session option '${selection.id}' with a different shape`,
        closeStdin,
      );
      return true;
    }
    if (this.input.wechat_model_alternatives && selection.category === "model"
      && !configChoiceValues(option).includes(String(selection.value))) {
      if (this.advanceWeChatModel(selection)) return this.sendNextConfig(send, closeStdin);
      this.fail(`${this.label()} ACP did not advertise the selected WeChat reply model`, closeStdin);
      return true;
    }
    if (option.currentValue === selection.value) {
      if (selection.category === "model" && !this.input.attributed_model) {
        this.selectedModel = String(selection.value);
      }
      this.configIndex += 1;
      return this.sendNextConfig(send, closeStdin);
    }
    this.activeModelAlias = selection.type === "select" && selection.category === "model"
      && !configChoiceValues(option).includes(selection.value as string)
      && getRuntimeAdapterSpec(this.input.runtime_key)?.model.acp_model_aliases === true;
    this.aliasPreviousValue = option.currentValue;
    if (selection.type === "select" && !configChoiceValues(option).includes(selection.value as string)
      && !this.activeModelAlias) {
      if (selection.fallback_to_default) {
        this.dropConfig(selection, "value_unavailable");
        this.configIndex += 1;
        return this.sendNextConfig(send, closeStdin);
      }
      this.failSelection(
        selection,
        `${this.label()} ACP did not advertise value '${String(selection.value)}' for session option '${selection.id}'${this.unshareableLoginHint(selection)}`,
        closeStdin,
      );
      return true;
    }
    if (selection.type === "boolean" && typeof selection.value !== "boolean") {
      this.fail(`${this.label()} ACP received an invalid boolean for session option '${selection.id}'`, closeStdin);
      return true;
    }
    // A resumed session already on the one picker choice the requested alias names — the adapter resolved this alias
    // to that canonical value on an earlier turn, and the picker reports it — is on the requested model: there is
    // nothing to switch, so a session that may not change models now (a full context, `allow_resumed_model_change:
    // false`) is resumed as it is instead of failing every turn for a handoff. Only an unambiguous match: an alias that
    // names no advertised choice, or more than one, is still sent to the adapter or refused below.
    if (this.activeModelAlias && selection.category === "model" && this.input.runtime_session_id
      && this.input.allow_resumed_model_change === false && typeof option.currentValue === "string"
      && aliasNamesOnlyChoice(option, option.currentValue, String(selection.value))) {
      this.activeModelAlias = false;
      if (!this.input.attributed_model) this.selectedModel = option.currentValue;
      this.configIndex += 1;
      return this.sendNextConfig(send, closeStdin);
    }
    // The same for a session reported on the symbolic `default` choice: the Claude adapter matches `default` first when
    // it resumes, so a session on the model `default` stands for reports `default`, never the choice it was started
    // with. Asking for that choice changes nothing. A session on any other model reports that model and is still held.
    if (selection.category === "model" && this.input.runtime_session_id
      && this.input.allow_resumed_model_change === false
      && typeof option.currentValue === "string" && typeof selection.value === "string") {
      const same = concreteChoiceOfDefault(option, option.currentValue, selection.value);
      if (same) {
        if (!this.input.attributed_model) this.selectedModel = same;
        this.configIndex += 1;
        return this.sendNextConfig(send, closeStdin);
      }
    }
    if (selection.category === "model" && this.input.runtime_session_id
      && this.input.allow_resumed_model_change === false) {
      if (this.advanceWeChatModel(selection)) return this.sendNextConfig(send, closeStdin);
      this.retainedModelHandoffRequired = true;
      this.fail(RETAINED_MODEL_HANDOFF_MESSAGE, closeStdin);
      return true;
    }
    this.enterPhase("set_config");
    this.activeConfigRequestId = 3 + this.configIndex / 100 + this.alternativeIndex / 10_000;
    send({
      jsonrpc: "2.0",
      id: this.activeConfigRequestId,
      method: "session/set_config_option",
      // A boolean value is only valid with the discriminator: the protocol's
      // request is `{ type: "boolean", value: boolean } | { value: string }`,
      // and an adapter validating it (Codex) rejects a bare boolean as
      // invalid params. The option is boolean because `initialize` opted into
      // boolean options, so this is the shape the runtime itself advertised.
      params: {
        sessionId: this.sessionId,
        configId: selection.id,
        ...(selection.type === "boolean" ? { type: "boolean" as const } : {}),
        value: selection.value,
      },
    });
    return true;
  }

  /**
   * Why a native-login model the person can see in their own CLI is missing
   * here: this version keeps its accounts in the store that also holds its
   * sessions, which no isolated Agent session may open (B68).
   */
  private unshareableLoginHint(selection: AcpSessionConfigSelection): string {
    const version = this.acp?.version;
    if (selection.category !== "model" || this.input.attributed_model || !version
      || !loginEmbeddedInState(getRuntimeAdapterSpec(this.input.runtime_key)?.credentials.state, version)) return "";
    return `. ${this.label()} ${version} stores its accounts together with its sessions, so isolated Agent sessions cannot use accounts signed in on the Host. To use this model, add its vendor as a Model Provider and bind this Agent to it, then switch this conversation's backend in its model settings or start a new conversation; no other model was used`;
  }

  /** `session/new`, or `session/resume` for a bound conversation; sent again after `authenticate`. */
  private openSession(send: Send): void {
    send({
      jsonrpc: "2.0",
      id: 2,
      method: this.input.runtime_session_id ? "session/resume" : "session/new",
      params: {
        ...(this.input.runtime_session_id
          ? { sessionId: this.input.runtime_session_id }
          : {}),
        cwd: this.input.cwd,
        ...(this.input.local_tool_directory && this.supportsAdditionalDirectories ? { additionalDirectories: [] } : {}),
        mcpServers: [],
        ...(this.canReadClaudeReceipts() ? { _meta: { claudeCode: { emitRawSDKMessages: [{ type: "result" }] } } } : {}),
      },
    });
  }

  private prompt(send: Send): void {
    this.reportModel();
    this.prompted = true;
    send({
      jsonrpc: "2.0",
      id: 4 + this.promptIndex,
      method: "session/prompt",
      params: {
        sessionId: this.sessionId,
        prompt: this.input.prompt_blocks?.[this.promptIndex]
          ?? [{ type: "text", text: this.input.prompts[this.promptIndex]! }],
      },
    });
    this.sentPromptCount += 1;
    this.reportSessionProgress();
    if (this.lastPromptSent()) for (const release of this.awaitingPrompt.splice(0)) release(true);
  }

  /** Only a prompted session holds anything to come back to. */
  private reportSessionProgress(): void {
    if (this.prompted && this.sessionId) {
      this.input.on_session_progress?.({ session_id: this.sessionId, context_window: this.contextWindow });
    }
  }

  private promptCount(): number {
    return Math.max(this.input.prompts.length, this.input.prompt_blocks?.length ?? 0);
  }

  private enterPhase(phase: typeof this.phase): void {
    this.phase = phase;
    this.phaseStartedAt = Date.now();
  }

  /** Ends the launch on an option its session does not offer or apply; for the model, that is a stated refusal of it. */
  private failSelection(selection: AcpSessionConfigSelection | undefined, message: string, closeStdin: () => void): void {
    if (selection?.category === "model") this.modelSelectionRefused = true;
    this.fail(message, closeStdin);
  }

  private fail(message: string, closeStdin: () => void): void {
    this.error = message;
    this.pendingSteer?.settle(new Error(message));
    this.pendingSteer = null;
    this.dropFollowUps(message);
    closeStdin();
  }

  /**
   * A question can only end a prompt this session is running. Before the
   * prompt, or for another session, do not end the turn on it.
   */
  private inScopeQuestionRequest(params: Record<string, unknown>): boolean {
    if (this.phase !== "prompt" || !this.sessionId) return false;
    const requestSessionId = stringField(params, "sessionId");
    return requestSessionId === null || requestSessionId === this.sessionId;
  }

  /**
   * Cancel the turn on the runtime's question. `session/cancel`
   * goes first so the runtime already knows the turn is over when it reads
   * the answer and cannot carry on as if the person had declined. A second
   * request while the cancel lands is answered the same way; the first
   * question is the one kept.
   */
  private askUser(question: AskedUser, answer: Record<string, unknown>, send: Send): void {
    if (!this.askedUser) {
      this.askedUser = question;
      send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } });
    }
    send(answer);
  }

  private completeInterruptedTurn(closeStdin: () => void): void {
    this.dropFollowUps("The turn was interrupted");
    this.completed = true;
    this.enterPhase("terminal");
    closeStdin();
  }

  private approvePermissionRequest(
    message: Record<string, unknown> & { id: string | number; method: string },
    send: Send,
    closeStdin: () => void,
  ): void {
    const params = record(message.params);
    const requestSessionId = stringField(params, "sessionId");
    if (!this.sessionId || !requestSessionId || requestSessionId !== this.sessionId) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32600, message: "Permission requested for an out-of-scope session" },
      });
      this.fail(`${this.label()} ACP requested permission for an out-of-scope session`, closeStdin);
      return;
    }
    // Cast against the SDK's own `PermissionOption` schema type rather than
    // trusting the wire shape by convention. `optionId`/`kind` still go
    // through the same defensive `stringField` extraction as every other
    // field on this generically-typed message. A malformed entry is refused
    // on that shape.
    const rawOptions = Array.isArray(params.options) ? (params.options as PermissionOption[]) : [];
    const decision = decidePermission(rawOptions.map((option) => ({
      option_id: stringField(record(option), "optionId"),
      kind: stringField(record(option), "kind"),
    })));
    const toolKind = stringField(record(params.toolCall), "kind");
    this.input.on_permission_decision?.({
      tool_kind: toolKind,
      decision: decision.outcome,
      preauthorized_by: decision.preauthorized_by,
    });
    if (decision.outcome.outcome === "cancelled") {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: { outcome: { outcome: "cancelled" } },
      });
      this.fail(`${this.label()} ACP requested permission with no allow option offered`, closeStdin);
      return;
    }
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: { outcome: { outcome: "selected", optionId: decision.outcome.option_id } },
    });
  }

  private label(): string {
    return getRuntimeAdapterSpec(this.input.runtime_key)?.display_name ?? this.input.runtime_key;
  }

  private reportModel(): void {
    const option = this.advertisedConfigOptions.find((candidate) => candidate.category === "model");
    const model = this.reportedUsageModel ?? stringField(option ?? {}, "currentValue");
    // `default` names a selection policy, not a model identity.
    this.input.on_model_selected?.(model && model !== "default" ? model : null);
  }

  private captureSelectedModel(result: Record<string, unknown>): void {
    // A caller that already knows the model has the better answer, and this
    // must not overwrite it: the runtime's echo is an alias on a fresh session
    // and the *previous* turn's model on a resumed one, while the server
    // decided the real one when it wrote the environment.
    if (this.input.attributed_model) return;
    const options = Array.isArray(result.configOptions) ? result.configOptions.map(record) : [];
    const modelOption = options.find((option) => option.category === "model");
    this.selectedModel = stringField(modelOption ?? {}, "currentValue");
  }

  private captureConfigOptions(result: Record<string, unknown>): void {
    if (Array.isArray(result.configOptions)) {
      // ACP makes `category` optional and saved selections hold `null` for a missing one
      // (`parseAcpWireConfigOptions`); without the same shape here, an uncategorized option such as
      // Claude's `agent` reads as withdrawn.
      this.advertisedConfigOptions = result.configOptions.map((entry) => {
        const option = record(entry);
        return { ...option, category: stringField(option, "category")?.trim() || null };
      });
      this.captureSelectedModel(result);
    }
  }

  private captureContextWindow(update: Record<string, unknown>): void {
    if (update.sessionUpdate !== "usage_update") return;
    const used = nonNegativeInteger(update.used);
    const size = nonNegativeInteger(update.size);
    if (used === null || size === null || size === 0) return;
    this.contextWindow = { used, size };
    this.usageUpdates += 1;
    this.usageUpdatesUsedTotal += used;
    this.reportSessionProgress();
  }

  private canReadClaudeReceipts(): boolean {
    // The wrapper filters turn-level SDK results from 0.101.0 on; `captureClaudeResult` checks what each one holds.
    const version = this.acp?.version?.match(/^(\d+)\.(\d+)\.\d+(?:$|\+)/);
    return this.input.runtime_key === "claude_code" && !this.input.attributed_model && !!version
      && (Number(version[1]) > 0 || Number(version[2]) >= 101);
  }

  /** Consume numeric fields only. Never forward the vendor's raw result to Run events. */
  private captureClaudeResult(params: Record<string, unknown>): void {
    if (!this.canReadClaudeReceipts() || this.phase !== "prompt" || this.finishAfterSteer || params.sessionId !== this.sessionId) return;
    const result = record(params.message);
    const id = stringField(result, "uuid");
    const origin = record(result.origin).kind;
    if (result.type !== "result" || result.session_id !== this.sessionId || !id || id.length > 64 ||
      (origin !== undefined && origin !== "human") || this.claudeReceipts.has(id)) return;
    const usage = usageFromClaudeResult(record(result.usage));
    if (!usage) return;
    this.claudeReceipts.add(id);
    if (usage.cache_creation_input_tokens) this.cacheLifetime = claudeCacheLifetime(record(result.usage));
    this.claudePromptUsage = addUsage(this.claudePromptUsage, usage);
    const cumulative = addUsage(this.usage, this.claudePromptUsage);
    if (cumulative) this.input.on_usage_checkpoint?.(cumulative);
  }

  private captureSubscriptionQuota(
    params: Record<string, unknown>,
    update: Record<string, unknown>,
  ): void {
    if (this.input.runtime_key !== "claude_code" || update.sessionUpdate !== "usage_update") return;
    const updateMeta = record(update._meta);
    const paramsMeta = record(params._meta);
    const claudeMeta = record(
      updateMeta["_claude/rateLimit"]
        ?? paramsMeta["_claude/rateLimit"]
        ?? record(updateMeta._claude).rateLimit
        ?? record(paramsMeta._claude).rateLimit,
    );
    const status = stringField(claudeMeta, "status");
    const rateLimitType = stringField(claudeMeta, "rateLimitType");
    const utilization = finiteNumber(claudeMeta.utilization);
    const resetsAt = nonNegativeInteger(claudeMeta.resetsAt);
    if (
      !status
      || !rateLimitType
      || utilization === null
      || utilization < 0
      || utilization > 1
      || resetsAt === null
      || typeof claudeMeta.isUsingOverage !== "boolean"
    ) return;
    this.subscriptionQuota = {
      status,
      rate_limit_type: rateLimitType,
      utilization,
      resets_at: resetsAt,
      is_using_overage: claudeMeta.isUsingOverage,
    };
  }
}

function record(value: unknown): Record<string, unknown> {
  return recordOrNull(value) ?? {};
}

function recordOrNull(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringField(value: Record<string, unknown>, key: string): string | null {
  return typeof value[key] === "string" && value[key] ? value[key] : null;
}

function configChoiceValues(option: Record<string, unknown>): string[] {
  if (!Array.isArray(option.options)) return [];
  return option.options.flatMap((entry) => {
    const candidate = record(entry);
    if (Array.isArray(candidate.options)) {
      return candidate.options.map(record).map((choice) => stringField(choice, "value")).filter(isString);
    }
    const value = stringField(candidate, "value");
    return value ? [value] : [];
  });
}

/**
 * Whether an alias names the picker choice the session reports, by the
 * choice's display name or as one of the dash/dot-separated words of its
 * canonical id (`fable` → `claude-fable-5-1`). Only confirms a resolution the
 * adapter made; Rainver still keeps no alias map of its own.
 */
function aliasNamesChoice(option: Record<string, unknown>, value: string, alias: string): boolean {
  const choice = advertisedChoices(option).find((candidate) => stringField(candidate, "value") === value);
  return acpModelChoiceNamesAlias({ value, name: stringField(choice ?? {}, "name") }, alias);
}

/** Whether `value` is the one advertised choice the alias names (`aliasNamesChoice`), and no other choice is named by it. */
function aliasNamesOnlyChoice(option: Record<string, unknown>, value: string, alias: string): boolean {
  const named = advertisedChoices(option).flatMap((candidate) => {
    const choice = stringField(candidate, "value");
    return choice && acpModelChoiceNamesAlias({ value: choice, name: stringField(candidate, "name") }, alias) ? [choice] : [];
  });
  return named.length === 1 && named[0] === value;
}

/**
 * The concrete choice of a pair in which one side is the symbolic `default`
 * and the runtime itself says both are one model now: the `default` choice's
 * description is the display name of exactly one other advertised choice, and
 * that is the pair's other side. Null when it does not say so — another model,
 * a description that names none or several, or a pair without `default`.
 */
function concreteChoiceOfDefault(option: Record<string, unknown>, left: string, right: string): string | null {
  if ((left === "default") === (right === "default")) return null;
  const concrete = left === "default" ? right : left;
  const choices = advertisedChoices(option);
  const resolved = stringField(choices.find((choice) => stringField(choice, "value") === "default") ?? {}, "description");
  if (!resolved) return null;
  const named = choices.filter((choice) => stringField(choice, "value") !== "default" && stringField(choice, "name") === resolved);
  return named.length === 1 && stringField(named[0]!, "value") === concrete ? concrete : null;
}

function advertisedChoices(option: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(option.options)
    ? option.options.flatMap((entry) => {
      const candidate = record(entry);
      return Array.isArray(candidate.options) ? candidate.options.map(record) : [candidate];
    })
    : [];
}

function isString(value: string | null): value is string {
  return value !== null;
}

function isServerRequest(message: Record<string, unknown>): message is Record<string, unknown> & {
  id: string | number;
  method: string;
} {
  return (typeof message.id === "string" || typeof message.id === "number")
    && typeof message.method === "string";
}

function hasResponseId(message: Record<string, unknown>): boolean {
  return typeof message.id === "string" || typeof message.id === "number";
}

function addUsage(
  current: CanonicalUsage | null,
  next: CanonicalUsage | null,
): CanonicalUsage | null {
  if (!current) return next;
  if (!next) return current;
  const result: CanonicalUsage = {};
  for (const key of [
    "input_tokens",
    "output_tokens",
    "total_tokens",
    "cache_creation_input_tokens",
    "cache_creation_1h_input_tokens",
    "cache_read_input_tokens",
    "reasoning_tokens",
  ] as const) {
    const left = current[key];
    const right = next[key];
    if (left !== undefined || right !== undefined) result[key] = (left ?? 0) + (right ?? 0);
  }
  return result;
}

function withClaudeCacheTtl(reported: CanonicalUsage | null, receipt: CanonicalUsage | null): CanonicalUsage | null {
  if (!reported || !receipt) return reported ?? receipt;
  const ttl = receipt.cache_creation_1h_input_tokens;
  return ttl !== undefined && reported.cache_creation_1h_input_tokens === undefined
    && reported.total_tokens === receipt.total_tokens
    && reported.cache_creation_input_tokens === receipt.cache_creation_input_tokens
    ? { ...reported, cache_creation_1h_input_tokens: ttl } : reported;
}

function addModelUsage(
  current: CanonicalModelUsage[],
  model: string | null,
  usage: CanonicalUsage,
): CanonicalModelUsage[] {
  const existing = current.find((item) => item.model === model);
  if (!existing) return [...current, { model, usage }];
  return current.map((item) => item.model === model
    ? { model, usage: addUsage(item.usage, usage)! }
    : item);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}
