import type {
  ActionPreviewTurnPart,
  PlanTurnPart,
  ToolCallStatus,
  ToolCallDetails,
  TurnPart,
  TurnPartSource,
  TurnState,
} from "@rainver/protocol";
import { SubagentObservationSchema, ToolCallDetailsSchema } from "@rainver/protocol";
import { stripVTControlCharacters } from "node:util";

import { MAX_RESOLVED_READ_CALLS } from "../runtimeAdapters/acpReadRecovery.js";
import { ACP_SUBAGENT_STATUS } from "../hosts/acpSubagentObservations.js";
import { outputRef } from "../hosts/runOutputDelivery.js";
import { RUN_QUIET_STATUS } from "./stallTimeout.js";
import { nonBlankString, objectValue } from "../routeUtils/values.js";

/**
 * One Agent turn, folded from whichever event log recorded it.
 *
 * A turn on a paired host writes `host_thread_events`; a managed turn writes
 * `run_events`. Both fold into the same ordered `TurnPart[]`, so no surface
 * that renders a conversation needs to know which happened.
 *
 * Pure: the functions here take rows and return parts. Loading the rows,
 * deciding who may see them, and streaming the result all live elsewhere.
 *
 * The two logs carry different amounts, and the projection reports that
 * difference rather than smoothing it over — see `TurnPart` in the protocol
 * for what each backend can and cannot say.
 */

/**
 * Stored tool details of a host thread event: the public details plus an
 * internal marker never copied into a `TurnPart`. `presentation_reset` says
 * the row replaces its call's presentation — input, output and details —
 * rather than patching it; the normalizer sets it on a reduced private call
 * update (privateToolCalls.ts) so a summary shown before the call was
 * recognised does not stay on its card. Ordinary updates keep fields they
 * omit.
 */
export type HostToolCallDetails = ToolCallDetails & { presentation_reset?: true; retry_resolves?: string[] };

/** A `host_thread_events` row, in the shape the projection needs. */
export interface HostThreadEventRow {
  event_index: number;
  event_type: string;
  text: string | null;
  tool_call_id: string | null;
  tool_name: string | null;
  tool_input_summary: string | null;
  tool_kind: string | null;
  tool_result_summary: string | null;
  tool_details_json?: unknown;
  status: string | null;
  /** The launch that wrote the row (`host_thread_events.launch_id`); null on older rows. */
  launch_id?: string | null;
  created_at?: string | Date | null;
}

/** A `run_events` row, in the shape the projection needs. */
export interface RunEventRow {
  event_index: number;
  attempt_number?: number | null;
  event_type: string;
  status: string;
  summary: string | null;
  error_code: string | null;
  error_message: string | null;
  metadata_json: unknown;
  created_at?: string | Date | null;
}

/**
 * A part without its index, distributed over the union rather than collapsed
 * to the keys every member shares — `Omit` over a union keeps only the common
 * fields, which for `TurnPart` is just `type`.
 */
type UnindexedTurnPart = TurnPart extends infer Part
  ? Part extends { index: number } ? Omit<Part, "index"> : never
  : never;

function rowTime(value: string | Date | null | undefined): string | undefined {
  if (!value) return undefined;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

/**
 * Appends a later write to a text part, noting when it came. Every distinct
 * time is kept: a message can land between any two writes. The log holds prose
 * by the line, and lines stored together share one time, so there is at most
 * one mark per line.
 */
function extendText(part: Extract<TurnPart, { type: "text" }>, text: string, at: string | undefined): TurnPart {
  const last = part.marks?.at(-1)?.at ?? part.started_at;
  const marked = at && last && at > last;
  return { ...part, text: part.text + text, ...(marked ? { marks: [...(part.marks ?? []), { offset: part.text.length, at }] } : {}) };
}

/** The times of one slice of a text part. */
function textTimes(part: Extract<TurnPart, { type: "text" }>, from: number, to = part.text.length) {
  const started_at = part.marks?.filter(mark => mark.offset <= from).at(-1)?.at ?? part.started_at;
  const marks = part.marks?.filter(mark => mark.offset > from && mark.offset < to).map(mark => ({ ...mark, offset: mark.offset - from }));
  return { ...(started_at ? { started_at } : {}), ...(marks?.length ? { marks } : {}) };
}

interface TurnProjection {
  parts: TurnPart[];
  /**
   * How far the turn got *according to this log*.
   *
   * `loadRunTurn` does not use it: the Run's own status and `chat_completed`
   * decide the turn's state, because neither log can see the whole picture —
   * a reaped Run writes no event at all, and a host log never holds the
   * `chat_completed` that says the reply exists. It is kept because the
   * projection is a pure function that should be answerable on its own terms.
   */
  state: TurnState;
  source: TurnPartSource;
  cursor: number;
}

/**
 * The turn as recorded on a paired host.
 *
 * This follows Zed's ACP thread model: session updates are consumed in order,
 * while every tool call is an entry keyed by `tool_call_id`. A `tool_call`
 * upserts that entry and every `tool_call_update` patches it in place, so
 * pending, in-progress and terminal states never become separate rows.
 */
export function projectHostThreadTurn(rows: readonly HostThreadEventRow[], input: { replyText?: string | null; replyOutputRef?: string } = {}): TurnProjection {
  const projection = createHostTurnProjector();
  projection.append(rows);
  return projection.snapshot(input.replyText, input.replyOutputRef);
}

export function createHostTurnProjector() {
  const parts: TurnPart[] = [];
  const toolIndexByCallId = new Map<string, number>();
  const failedTools = new Set<number>();
  const subagentIndexes = new Map<string, number>();
  let openText: { kind: "text" | "reasoning"; index: number; ref: string | undefined } | null = null;
  let state: TurnState = "working";
  let cursor = 0;
  /** When the row being folded was written: the start of any part it adds. */
  let at: string | undefined;

  const append = (part: UnindexedTurnPart): number => {
    const index = parts.length;
    parts.push({ ...part, index, ...(at ? { started_at: at } : {}) } as TurnPart);
    return index;
  };

  function appendRows(rows: readonly HostThreadEventRow[]): void {
    for (const row of rows) {
      const { presentation_reset: resetMarker, retry_resolves, ...storedDetails } = objectValue(row.tool_details_json);
      const resetsPresentation = resetMarker === true;
      const toolDetails = Object.keys(storedDetails).length ? ToolCallDetailsSchema.safeParse(storedDetails) : null;
      const details: ToolCallDetails | undefined = toolDetails?.success ? toolDetails.data : undefined;
      const callKey = row.tool_call_id ? JSON.stringify([row.launch_id ?? null, row.tool_call_id]) : null;
      cursor = Math.max(cursor, row.event_index);
      at = rowTime(row.created_at);
      if (row.launch_id && callKey && toolStatus(row.status, "pending") === "succeeded") {
        recoverPriorReads(parts, toolIndexByCallId, row.launch_id, retry_resolves);
      }
      switch (row.event_type) {
        case "assistant_text":
        case "assistant_thought": {
          if (!row.text) break;
          const kind: "text" | "reasoning" =
            row.event_type === "assistant_text" ? "text" : "reasoning";
          // Another launch's text is its own part: its output links name its own files.
          const ref = row.launch_id ? outputRef(row.launch_id) : undefined;
          if (openText !== null && openText.kind === kind && openText.ref === ref) {
            const existing = parts[openText.index] as Extract<TurnPart, { type: "text" | "reasoning" }>;
            parts[openText.index] = existing.type === "text"
              ? extendText(existing, row.text, at)
              : { ...existing, text: existing.text + row.text };
          } else {
            const index: number = kind === "text"
              ? append({ type: "text", text: row.text, ...(ref ? { output_ref: ref } : {}) })
              : append({ type: "reasoning", text: row.text });
            openText = { kind, index, ref };
          }
          break;
        }
        case "tool_activity_started": {
          const existingIndex = callKey
            ? toolIndexByCallId.get(callKey)
            : undefined;
          if (existingIndex !== undefined) {
            const existing = { ...(parts[existingIndex] as Extract<TurnPart, { type: "tool_call" }>) };
            parts[existingIndex] = existing;
            if (row.tool_name) existing.name = row.tool_name;
            if (row.tool_kind) existing.kind = row.tool_kind;
            if (row.tool_input_summary) existing.input = row.tool_input_summary;
            updateHostTool(existing, existingIndex, failedTools, row, details, resetsPresentation);
            break;
          }
          if (!details?.subagent_key) openText = null;
          const index = append({
            type: "tool_call",
            call_id: row.tool_call_id,
            name: toolLabel(row.tool_name, row.tool_kind),
            kind: row.tool_kind,
            status: toolStatus(row.status, "running"),
            input: row.tool_input_summary,
            output: row.tool_result_summary,
            ...(details ? { details } : {}),
          });
          if (callKey) toolIndexByCallId.set(callKey, index);
          break;
        }
        case "tool_activity_finished": {
          const index = findToolPart(parts, toolIndexByCallId, callKey, row.tool_name);
          if (index === undefined) {
            // A finish with no matching start stays the recorded terminal update.
            // Do not turn incomplete trace metadata into a user-facing tool
            // failure. New rows carry a start and an id.
            if (!details?.subagent_key) openText = null;
            const missingIndex = append({
              type: "tool_call",
              call_id: row.tool_call_id,
              name: toolLabel(row.tool_name, row.tool_kind),
              kind: row.tool_kind,
              status: toolStatus(row.status, "running"),
              input: row.tool_input_summary,
              output: row.tool_result_summary,
              ...(details ? { details } : {}),
            });
            if (callKey) toolIndexByCallId.set(callKey, missingIndex);
            break;
          }
          const existing = { ...(parts[index] as Extract<TurnPart, { type: "tool_call" }>) };
          parts[index] = existing;
          if (row.tool_name) existing.name = row.tool_name;
          if (row.tool_kind) existing.kind = row.tool_kind;
          if (row.tool_input_summary) existing.input = row.tool_input_summary;
          updateHostTool(existing, index, failedTools, row, details, resetsPresentation);
          break;
        }
        case "diagnostic": {
          if (!row.text) break;
          openText = null;
          const text = stripVTControlCharacters(row.text);
          const previous = parts.at(-1);
          // Stderr is technical evidence; the Run read model supplies actual failures.
          if (previous?.type === "diagnostic" && previous.visibility === "debug" && previous.text.length + text.length < 16_000) {
            if (!previous.text.split("\n").includes(text)) {
              parts[previous.index] = { ...previous, text: `${previous.text}\n${text}` };
            }
          } else append({ type: "diagnostic", level: "info", text, error_code: null, visibility: "debug" });
          break;
        }
        case "plan_updated": {
          openText = null;
          const entries = parsePlanEntries(row.text);
          if (!entries) break;
          // Snapshots, not deltas: the newest replaces the last rather than
          // adding a second checklist to the turn.
          const existingPlan = parts.findIndex((part) => part.type === "plan");
          if (existingPlan >= 0) parts[existingPlan] = { type: "plan", index: existingPlan, entries };
          else {
            openText = null;
            append({ type: "plan", entries });
          }
          break;
        }
        case "status": {
          if (row.status === ACP_SUBAGENT_STATUS && row.text) {
            try {
              const parsed = SubagentObservationSchema.safeParse(JSON.parse(row.text));
              if (parsed.success) {
                const observation = parsed.data;
                const index = subagentIndexes.get(observation.key);
                if (index === undefined) {
                  subagentIndexes.set(observation.key, append({ type: "subagent", ...observation, state: observation.state ?? "unknown" }));
                } else {
                  parts[index] = { ...(parts[index] as Extract<TurnPart, { type: "subagent" }>), ...observation };
                }
              }
            } catch { /* A malformed observation does not discard the turn. */ }
            break;
          }
          if (row.status === "runtime_notice" && row.text) {
            try {
              const notice = JSON.parse(row.text);
              if (typeof notice.title === "string") {
                const level = notice.severity === "error" ? "error" : notice.severity === "warning" ? "warning" : "info";
                const text = [notice.title, notice.description].filter(value => typeof value === "string").join("\n");
                if (!parts.some(part => part.type === "diagnostic" && part.error_code === "runtime_notice" && part.text === text)) {
                  append({ type: "diagnostic", level, text, error_code: "runtime_notice" });
                }
              }
            } catch { /* An invalid optional notice does not discard the turn. */ }
          }
          if (row.status && /^runtime_(?:auth_(?:none|available)|compact(?:ing|ed|ion_failed|ion_cancelled)|retry_(?:waiting|finished)|subagent_(?:running|waiting|done))$/.test(row.status)) {
            openText = null;
            append({ type: "diagnostic", level: "info", text: row.text ?? "", error_code: row.status });
          }
          // Only ever downgrades to failed, for the same reason
          // `state_transition` does on the managed side: the host writes this
          // from inside the adapter, before it returns, which is several steps
          // before the reply is written. The turn is finished by
          // `chat_completed`, or by the Run's own status for work that is not
          // a conversation.
          if (runStatusToTurnState(row.status) === "failed") state = "failed";
          // The runtime has been quiet for a while; it is still running. A
          // code, not prose: the reader's client words it in their language.
          if (row.status === RUN_QUIET_STATUS) {
            openText = null;
            append({
              type: "diagnostic",
              level: "info",
              text: "No new output yet; the Run is still working. Keep waiting or stop it.",
              error_code: RUN_QUIET_STATUS,
            });
          }
          break;
        }
        default:
          break;
      }
    }
  }

  function snapshot(replyText?: string | null, replyRef?: string): TurnProjection {
    if (!replyText?.trim()) return { parts: [...parts], state, source: "host_thread_events", cursor };
    // Complete replies may split an existing progress part. Keep the accumulator independent of this view.
    const result = [...parts];
    let lastText = result.length - 1;
    while (lastText >= 0 && result[lastText].type !== "text") lastText--;
    const last = result[lastText];
    const reply = { type: "text" as const, text: replyText, ...(replyRef ? { output_ref: replyRef } : {}) };
    if (last?.type === "text" && last.text.endsWith(replyText)) {
      const progress = last.text.slice(0, -replyText.length);
      if (progress.trim()) {
        const { marks: _marks, ...rest } = last;
        result[lastText] = { ...rest, text: progress, ...textTimes(last, 0, progress.length) };
        result.push({ ...reply, index: result.length, ...textTimes(last, progress.length) });
      } else result[lastText] = { ...reply, index: last.index, ...textTimes(last, progress.length) };
    } else result.push({ ...reply, index: result.length });
    return { parts: result, state, source: "host_thread_events", cursor };
  }
  return { append: appendRows, snapshot };
}

/**
 * The turn as recorded by a managed Run.
 *
 * `run_events` is a semantic log, not a transcript: it records that a tool
 * ran, not what it was given or what it returned, and it does not record the
 * assistant's prose at all — the reply is a message, and text only exists
 * live, on the delta stream. So the caller passes the final reply in, and the
 * parts carry what this backend genuinely reported.
 */
export function projectRunEventTurn(
  rows: readonly RunEventRow[],
  input: { replyText?: string | null } = {},
): TurnProjection {
  const projection = createRunTurnProjector();
  projection.append(rows);
  return projection.snapshot(input.replyText);
}

export function createRunTurnProjector() {
  const parts: TurnPart[] = [];
  const toolIndexByCallId = new Map<string, number>();
  const failedTools = new Set<number>();
  let state: TurnState = "working";
  let cursor = 0;
  /** When the row being folded was written: the start of any part it adds. */
  let at: string | undefined;

  const append = (part: UnindexedTurnPart): number => {
    const index = parts.length;
    parts.push({ ...part, index, ...(at ? { started_at: at } : {}) } as TurnPart);
    return index;
  };

  /**
   * Records why a turn failed, once.
   *
   * Several events can carry the same failure — the runtime's own `error`,
   * then `adapter_completed`, then `chat_completed` restating it — and a
   * reader wants the reason, not three copies of it.
   */
  const appendFailure = (row: RunEventRow): void => {
    const text = row.error_message ?? row.summary;
    if (!text) return;
    const already = parts.some((part) =>
      part.type === "diagnostic" && part.level === "error" && part.text === text);
    if (already) return;
    append({ type: "diagnostic", level: "error", text, error_code: row.error_code });
  };

  function appendRows(rows: readonly RunEventRow[]): void {
    for (const row of rows) {
      cursor = Math.max(cursor, row.event_index);
      at = rowTime(row.created_at);
      const metadata = objectValue(row.metadata_json);
      const callId = nonBlankString(metadata.call_id);
      const callKey = callId ? JSON.stringify([row.attempt_number ?? null, callId]) : null;
      switch (row.event_type) {
        case "tool_call_started": {
          const existingIndex = callKey ? toolIndexByCallId.get(callKey) : undefined;
          if (existingIndex !== undefined) {
            const existing = { ...(parts[existingIndex] as Extract<TurnPart, { type: "tool_call" }>) };
            parts[existingIndex] = existing;
            existing.name = nonBlankString(metadata.tool_name) ?? existing.name;
            updateToolStatus(existing, "running", existingIndex, failedTools, row.attempt_number != null);
            break;
          }
          const index = append({
            type: "tool_call",
            call_id: callId,
            name: toolLabel(nonBlankString(metadata.tool_name), null),
            kind: null,
            status: "running",
            input: null,
            output: null,
          });
          if (callKey) toolIndexByCallId.set(callKey, index);
          break;
        }
        case "tool_call_completed":
        case "tool_call_failed": {
          const status: ToolCallStatus = row.event_type === "tool_call_failed" ? "failed" : "succeeded";
          if (status === "succeeded" && callKey && row.attempt_number != null) {
            recoverPriorReads(parts, toolIndexByCallId, row.attempt_number, metadata.retry_resolves);
          }
          const toolName = nonBlankString(metadata.tool_name);
          const index = findToolPart(parts, toolIndexByCallId, callKey, toolName);
          if (index === undefined) {
            // A completion with no matching start is reconstructed from the
            // terminal event. Degraded trace fidelity is not a failed tool
            // invocation. Do not require a start the row does not have.
            const missingIndex = append({
              type: "tool_call",
              call_id: callId,
              name: toolLabel(toolName, null),
              kind: null,
              status,
              input: null,
              output: null,
            });
            if (callKey) toolIndexByCallId.set(callKey, missingIndex);
            break;
          }
          const existing = { ...(parts[index] as ToolPart) };
          updateToolStatus(existing, status, index, failedTools, row.attempt_number != null);
          parts[index] = existing;
          break;
        }
        case "warning": {
          if (!row.summary) break;
          append({ type: "diagnostic", level: "warning", text: row.summary, error_code: row.error_code });
          break;
        }
        case "error": {
          appendFailure(row);
          if (!row.error_message && !row.summary) {
            append({
              type: "diagnostic", level: "error",
              text: "The runtime reported an error.", error_code: row.error_code,
            });
          }
          state = "failed";
          break;
        }
        case "state_transition": {
          // Only ever downgrades to failed. `succeeded` here means the adapter
          // returned, which is several steps before the turn is finished — see
          // `chat_completed`.
          if (runStatusToTurnState(nonBlankString(objectValue(row.metadata_json).state)) === "failed") {
            state = "failed";
          }
          break;
        }
        case "chat_completed": {
          // Appended after the assistant message, so this is the one event that
          // says the reply exists. `loadRunTurn` treats it as the terminal for
          // a chat turn on either backend — it is folded in here too so the
          // pure projection is right on its own.
          state = row.status === "failed" ? "failed" : "done";
          // It also carries why the turn failed, which for most failures is the
          // only place that says. A preparation error — no credential, denied
          // by policy, workspace unavailable — never reaches the runtime, so
          // there is no runtime `error` event to describe it.
          if (row.status === "failed") appendFailure(row);
          break;
        }
        case "adapter_completed": {
          // The terminal for a Run that failed before or during preparation;
          // there is no `chat_completed` on that path when the Run is not a
          // conversation, and no runtime event either.
          if (row.status === "failed") {
            appendFailure(row);
            state = "failed";
          }
          break;
        }
        case "run_finalized": {
          // The turn is over for work that is not a conversation; a chat turn's
          // reply is still being written at this point, and `chat_completed`
          // above is what reports it.
          if (row.status === "failed") {
            appendFailure(row);
            state = "failed";
          }
          break;
        }
        default:
          break;
      }
    }
  }

  function snapshot(replyText?: string | null): TurnProjection {
    const result = [...parts];
    if (replyText) result.push({ type: "text", index: result.length, text: replyText });
    return { parts: result, state, source: "run_events", cursor };
  }
  return { append: appendRows, snapshot };
}

/**
 * The Proposals a turn raised, as parts.
 *
 * These do not come from either event log — they are rows the Run created —
 * so they are appended after the projection rather than folded into it.
 */
export function appendActionPreviewParts(
  projection: TurnProjection,
  previews: readonly Omit<ActionPreviewTurnPart, "type" | "index">[],
): TurnProjection {
  const parts = [...projection.parts];
  for (const preview of previews) {
    parts.push({ ...preview, type: "action_preview", index: parts.length });
  }
  return { ...projection, parts };
}

function toolStatus(status: string | null, fallback: ToolCallStatus): ToolCallStatus {
  if (status === "pending") return "pending";
  if (status === "failed") return "failed";
  if (status === "in_progress") return "running";
  if (status === "completed" || status === "succeeded") return "succeeded";
  return fallback;
}

type ToolPart = Extract<TurnPart, { type: "tool_call" }>;

/** A later, independently recorded read resolved earlier failed calls in the same execution. */
function recoverPriorReads(parts: TurnPart[], toolIndexes: Map<string, number>, execution: string | number, ids: unknown): void {
  if (!Array.isArray(ids)) return;
  for (const id of ids.slice(0, MAX_RESOLVED_READ_CALLS)) {
    if (typeof id !== "string") continue;
    const index = toolIndexes.get(JSON.stringify([execution, id]));
    const part = index === undefined ? undefined : parts[index];
    if (part?.type === "tool_call" && part.status === "failed" && !part.recovered && !part.details?.cancelled) {
      parts[part.index] = { ...part, recovered: true };
    }
  }
}

/** Only a positively identified call can acquire recovery evidence. */
function updateToolStatus(part: ToolPart, status: ToolCallStatus, index: number, failed: Set<number>, hasExecutionIdentity: boolean): void {
  if (hasExecutionIdentity && part.call_id && !part.call_id.startsWith("rainver:acp:anonymous:")
      && part.status === "failed" && !part.details?.cancelled) failed.add(index);
  if (status === "succeeded") {
    if (failed.delete(index)) part.recovered = true;
  } else if (status !== "failed" || part.status !== "failed") {
    delete part.recovered;
  }
  part.status = status;
}

function updateHostTool(part: ToolPart, index: number, failed: Set<number>, row: HostThreadEventRow,
  details: ToolCallDetails | undefined, resetsPresentation: boolean): void {
  const status = toolStatus(row.status, part.status);
  const replacesFailedAttempt = part.status === "failed" && status !== "failed";
  updateToolStatus(part, status, index, failed, row.launch_id != null);
  if (resetsPresentation) {
    replacePresentation(part, row, details);
    return;
  }
  if (replacesFailedAttempt) {
    part.output = null;
    if (part.details) {
      const {error: _error, exit_code: _exitCode, signal: _signal,
        cancelled: _cancelled, output_truncated: _truncated, ...remaining} = part.details;
      part.details = remaining;
    }
  }
  part.output = row.tool_result_summary ?? part.output;
  if (details) part.details = { ...part.details, ...details };
}

/** A reduced private call update: the card shows only what the row carries, keeping its earlier kind and subagent. */
function replacePresentation(
  part: Extract<TurnPart, { type: "tool_call" }>,
  row: HostThreadEventRow,
  details: ToolCallDetails | undefined,
): void {
  part.name = toolLabel(row.tool_name, part.kind);
  part.input = row.tool_input_summary;
  part.output = row.tool_result_summary;
  const subagentKey = details?.subagent_key ?? part.details?.subagent_key;
  const replaced = { ...details, ...(subagentKey ? { subagent_key: subagentKey } : {}) };
  if (Object.keys(replaced).length) part.details = replaced;
  else delete part.details;
}

function toolLabel(name: string | null, kind: string | null): string {
  return name ?? kind ?? "Tool call";
}

/**
 * Finds the tool entry an update patches.
 *
 * Current ingestion guarantees an id. A row without one falls back to the
 * newest still-open anonymous call, preferring the same reported name. Keep
 * a start/update pair with a null id as one visible step.
 */
function findToolPart(
  parts: readonly TurnPart[],
  toolIndexByCallId: ReadonlyMap<string, number>,
  callId: string | null,
  toolName: string | null,
): number | undefined {
  if (callId) return toolIndexByCallId.get(callId);

  let newestOpen: number | undefined;
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part?.type !== "tool_call" || part.call_id !== null) continue;
    if (part.status !== "pending" && part.status !== "running") continue;
    if (newestOpen === undefined) newestOpen = index;
    if (toolName && part.name === toolName) return index;
  }
  return newestOpen;
}

function runStatusToTurnState(status: string | null | undefined): TurnState | null {
  switch (status) {
    case "run_started":
      return "working";
    case "run_succeeded":
    case "succeeded":
      return "done";
    case "run_failed":
    case "run_timeout":
    case "failed":
      return "failed";
    default:
      return null;
  }
}

function parsePlanEntries(text: string | null): PlanTurnPart["entries"] | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return null;
    return parsed
      .map((raw) => (raw && typeof raw === "object" ? raw as Record<string, unknown> : null))
      .filter((raw): raw is Record<string, unknown> => raw !== null && typeof raw.content === "string")
      .map((raw) => ({
        content: raw.content as string,
        status: typeof raw.status === "string" ? raw.status : "pending",
        ...(typeof raw.priority === "string" ? { priority: raw.priority } : {}),
      }));
  } catch {
    return null;
  }
}
