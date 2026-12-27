import { objectValue } from "../routeUtils/common.js";
import { RETAINED_MODEL_HANDOFF_REQUIRED } from "../runtimeAdapters/acpFailure.js";
import { EXECUTION_CONTROLLER_LOST, RESUME_SESSION_REFUSAL_CODES, SUBSCRIPTION_QUOTA_EXHAUSTED } from "./retryPolicy.js";

/**
 * What can end a launch without the work, the Agent or its session having
 * failed: the subscription window ran out, or a server restart lost the
 * launch's controller.
 */
export type InterruptionReason = typeof SUBSCRIPTION_QUOTA_EXHAUSTED | typeof EXECUTION_CONTROLLER_LOST;
const INTERRUPTION_REASONS: readonly InterruptionReason[] = [SUBSCRIPTION_QUOTA_EXHAUSTED, EXECUTION_CONTROLLER_LOST];

/**
 * The vendor session a Run was in when its last launch was interrupted
 * (`model_override_json.host_thread.interrupted`, written by
 * `PgRunRepository.recordParkedHostThreadSession`). The successor attempt
 * resumes it, and a Run that ends before that attempt launches records it on the thread,
 * so the work is continued in the session that holds it (and its prompt cache)
 * instead of being read again from nothing.
 */
export interface RunInterruption {
  session_id: string;
  /**
   * This Run opened the session itself, with its whole prompt. Only such a
   * session may be given up for a fresh one: a Run that joined an earlier
   * session has a prompt written for it.
   */
  started_session: boolean;
  context_window: { used: number; size: number } | null;
  reason: InterruptionReason;
}

export function runInterruption(modelOverride: unknown): RunInterruption | null {
  const host = objectValue(objectValue(modelOverride).host_thread);
  const marker = objectValue(host.interrupted);
  const sessionId = host.runtime_session_id;
  const reason = INTERRUPTION_REASONS.find((candidate) => candidate === marker.reason);
  if (!reason || typeof marker.started_session !== "boolean" || typeof sessionId !== "string" || !sessionId) return null;
  const { used, size } = objectValue(marker.context_window);
  return {
    session_id: sessionId,
    started_session: marker.started_session,
    context_window: typeof used === "number" && typeof size === "number" ? { used, size } : null,
    reason,
  };
}

/** The Run's last attempt that reached a Host was interrupted; a queued successor never launched. */
export function lastLaunchInterruptedSql(run: string): string {
  return `COALESCE((SELECT launched.error_code FROM run_attempts launched
     WHERE launched.space_id = ${run}.space_id AND launched.run_id = ${run}.id AND launched.launch_id IS NOT NULL
     ORDER BY launched.attempt_number DESC LIMIT 1), '') IN (${INTERRUPTION_REASONS.map((reason) => `'${reason}'`).join(", ")})`;
}

/** Failures that say the session itself could not be continued. None of them sent a prompt. */
const SESSION_NOT_CONTINUED_CODES: ReadonlySet<string> = new Set([
  ...RESUME_SESSION_REFUSAL_CODES, "resume_check_busy", "runtime_session_invalid", RETAINED_MODEL_HANDOFF_REQUIRED,
]);

/** Whether a failure only cost the Run the session it had itself opened, so a fresh one can take its place. */
export function interruptedSessionLost(modelOverride: unknown, codes: ReadonlyArray<string | null | undefined>): boolean {
  return runInterruption(modelOverride)?.started_session === true
    && codes.some((code) => Boolean(code && SESSION_NOT_CONTINUED_CODES.has(code)));
}

/**
 * A Run that ended without sending its session a prompt: it never launched, or every launch ended on one of the
 * failures above. The session is exactly as the Run before it left it.
 */
export function endedBeforePromptSql(run: string): string {
  return `(${run}.status IN ('cancelled', 'failed', 'orphaned')
    AND NOT (COALESCE(${run}.model_override_json, '{}'::jsonb) ? 'runtime_reported_model')
    AND NOT EXISTS (SELECT 1 FROM run_attempts launched
      WHERE launched.space_id = ${run}.space_id AND launched.run_id = ${run}.id AND launched.launch_id IS NOT NULL
        AND COALESCE(launched.error_code, '') NOT IN (${[...SESSION_NOT_CONTINUED_CODES].map((code) => `'${code}'`).join(", ")})))`;
}
