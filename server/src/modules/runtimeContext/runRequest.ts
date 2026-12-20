import { createHash } from "node:crypto";

/**
 * Recorded on a Run's `model_override_json` by the server code that assembles
 * its `prompt` with its `instruction` as the final part (a Room delegation:
 * standing context, a handoff, then the task). Acquisition reads this fact
 * instead of guessing it from the prompt's text.
 */
export const RUN_REQUEST_INCLUDES_INSTRUCTION = "run_request_includes_instruction";

/** Whether the Run request already carries its instruction, so it is not delivered twice. */
export function instructionInRunRequest(run: {
  prompt: string | null;
  instruction: string | null;
  model_override_json?: unknown;
}): boolean {
  const prompt = run.prompt?.trim();
  const instruction = run.instruction?.trim();
  if (!prompt || !instruction) return false;
  if (prompt === instruction) return true;
  const override = run.model_override_json;
  return Boolean(override && typeof override === "object" && !Array.isArray(override)
    && (override as Record<string, unknown>)[RUN_REQUEST_INCLUDES_INSTRUCTION] === true);
}

/** Canonical history keeps distinct instructions, but never repeats the delegated task. */
export function historicalRunRequest(run: Parameters<typeof instructionInRunRequest>[0]): string {
  return instructionInRunRequest(run)
    ? run.prompt!.trim()
    : [run.prompt?.trim(), run.instruction?.trim()].filter(Boolean).join("\n\n");
}

/** Acquisition and both authorization gates must agree on the exact prefix
 * held by the claimed vendor session. Never strip by matching a heading. */
export function runRequestText(run: {
  prompt: string | null; instruction: string | null; model_override_json?: unknown;
}): string {
  const prompt = run.prompt?.trim() ? run.prompt : run.instruction ?? "";
  const override = run.model_override_json as {
    host_thread?: Record<string, unknown>; delegated_write?: { fallback_digest?: string };
  } | null;
  const host = override?.host_thread;
  const length = host?.identity_prefix_chars;
  if (host?.identity_sent !== false || !host.runtime_session_id || !instructionInRunRequest(run)
    || typeof length !== "number" || !Number.isSafeInteger(length) || length < 1
    || !prompt.startsWith("\n\n", length) || !prompt.slice(length + 2).trim()
    || createHash("sha256").update(prompt.slice(0, length)).digest("hex") !== host.identity_digest) return prompt;
  const rest = prompt.slice(length + 2);
  // The writer already knows its own report. Only omit the server-stamped
  // fallback on this exact placement and instruction, never a later suffix.
  const digest = override?.delegated_write?.fallback_digest;
  const instruction = run.instruction;
  if (digest && instruction && rest.endsWith("\n\n" + instruction)
    && createHash("sha256").update(rest.slice(0, -instruction.length - 2)).digest("hex") === digest) {
    return instruction;
  }
  return rest;
}
