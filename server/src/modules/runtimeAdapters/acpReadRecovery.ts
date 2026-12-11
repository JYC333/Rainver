import { createHmac, randomBytes } from "node:crypto";
import { SYSTEM_ACTION_REGISTRY } from "@rainver/protocol";

const MAX_TRACKED = 512;
const MAX_INPUT_BYTES = 16_000;
export const MAX_RESOLVED_READ_CALLS = 16;
const READ_KINDS = new Set(["read", "search", "fetch"]);
const queryActions = new Set(SYSTEM_ACTION_REGISTRY.filter(action =>
  action.execution?.kind === "query" && action.side_effects === "none" && action.visibility.has("agent_tool"))
  .map<string>(action => action.id));

type ReadCall = { id: string; outcome: "running" | "failed" | "stopped"; previous: string[] };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Recognize the prescribed launcher with inline JSON, excluding shell composition, stdin and file arguments. */
function readInput(update: Record<string, unknown>): unknown {
  const input = record(update.rawInput ?? update.raw_input);
  if (!input) return null;
  if (typeof input.command === "string") {
    if (input.command.length > MAX_INPUT_BYTES) return null;
    const invocation = /^(?:"\$RAINVER_CLI"|\$RAINVER_CLI) +call +([\w.-]+)(?: +'([^'\r\n]*)')? *$/.exec(input.command);
    if (!invocation || !queryActions.has(invocation[1]!)) return null;
    const args = record(JSON.parse(invocation[2] ?? "{}"));
    const { command: _command, ...context } = input;
    return args ? ["rainver-query", invocation[1], context, args] : null;
  }
  const name = update.name ?? update.title;
  if (typeof name !== "string" || !name || Object.hasOwn(input, "command")) return null;
  if (queryActions.has(name)) return ["rainver-operation", name, input];
  if (!READ_KINDS.has(String(update.kind)) || !Object.keys(input).length) return null;
  return ["native-read", update.kind, name, input];
}

function fingerprint(update: Record<string, unknown>, session: string, key: Buffer): string | null {
  try {
    const input = readInput(update);
    if (!input) return null;
    const text = JSON.stringify([session, input], (_key, value: unknown) => {
      const object = record(value);
      return object ? Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]])) : value;
    });
    return Buffer.byteLength(text) <= MAX_INPUT_BYTES ? createHmac("sha256", key).update(text).digest("hex") : null;
  } catch {
    return null;
  }
}

function terminalOutcome(update: Record<string, unknown>): "passed" | "failed" | "stopped" | null {
  const output = record(update.rawOutput ?? update.raw_output);
  const exit = record(record(update._meta)?.terminal_exit);
  if (update.status === "cancelled" || update.status === "canceled" || output?.cancelled === true || output?.canceled === true) return "stopped";
  if (update.status === "failed") return "failed";
  if (update.status !== "completed" && update.status !== "succeeded") return null;
  const code = exit?.exit_code ?? output?.exit_code ?? output?.exitCode;
  return output?.ok === false || (code != null && code !== 0 && code !== "0") ? "stopped" : "passed";
}

/** Process-local evidence only. The caller persists the resolved call IDs, never the arguments or fingerprints. */
export function createAcpReadRecovery() {
  const key = randomBytes(32);
  const calls = new Map<string, string>();
  const requests = new Map<string, ReadCall>();
  return (event: Record<string, unknown>, callId: string): string[] => {
    const params = record(event.params);
    const update = record(params?.update);
    if (!update || typeof params?.sessionId !== "string"
        || callId.startsWith("rainver:acp:anonymous:") || callId.length > 256) return [];
    const identity = JSON.stringify([params.sessionId, callId]);
    const started = update.sessionUpdate === "tool_call";
    const known = calls.get(identity);
    const supplied = update.rawInput != null || update.raw_input != null;
    const current = supplied ? fingerprint(update, params.sessionId, key) : null;
    if (known && supplied && current !== known) {
      if (requests.get(known)?.id === callId) requests.delete(known);
      calls.delete(identity);
      return [];
    }
    const request = known ?? (started ? current : null);
    if (!request) return [];
    if (!known) {
      const previous = requests.get(request);
      // A parallel call cannot be used as a retry of a call that hasn't failed yet.
      const priorFailures = previous?.outcome === "failed"
        ? [...previous.previous, previous.id].slice(-MAX_RESOLVED_READ_CALLS)
        : previous?.outcome === "stopped" ? previous.previous : [];
      requests.set(request, { id: callId, outcome: "running", previous: priorFailures });
      calls.set(identity, request);
      if (calls.size > MAX_TRACKED) calls.delete(calls.keys().next().value!);
      if (requests.size > MAX_TRACKED) requests.delete(requests.keys().next().value!);
    }
    const resolution = requests.get(request);
    if (!resolution || resolution.id !== callId) return [];
    const outcome = terminalOutcome(update);
    if (outcome === "passed") {
      requests.delete(request);
      return resolution.previous;
    }
    if (outcome) resolution.outcome = outcome;
    return [];
  };
}
