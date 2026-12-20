import type { RunRecord } from "../runs/repository.js";

/**
 * What a Run bound to a host thread needs at execution time, read from the
 * Run itself: which thread it belongs to, and which vendor session the thread
 * asked it to resume.
 *
 * The Run row is the one authority for this. Do not carry it in the
 * `agent_run` job payload: enqueue sites that omit it start a fresh vendor
 * session while the thread believes it is resuming one. Creation paths write
 * `model_override_json.host_thread`, so the job carries nothing.
 */
interface HostThreadDispatchInputs {
  thread_id: string | null;
  /** The vendor session the thread asked this Run to resume, if any. */
  resume_session_id: string | null;
  /**
   * Whether a resume was asked for at all. A thread's first-ever dispatch has
   * no session and never counts as a reset when none comes back.
   */
  resume_attempted: boolean;
  /**
   * The identity digest the Run was dispatched with, and whether the identity
   * block was in its prompt. Null for Runs that carry no identity block.
   */
  identity: { digest: string; sent: boolean } | null;
  /**
   * The standing Runtime Context digest the Run was dispatched with, and
   * whether those items were in its Delivery (`productionAcquisition.ts`).
   * Null for Runs the Gateway has not prepared.
   */
  standing: { digest: string; sent: boolean } | null;
}

export function hostThreadDispatchInputs(
  run: Pick<RunRecord, "host_task_thread_id" | "model_override_json">,
): HostThreadDispatchInputs {
  const threadId = typeof run.host_task_thread_id === "string" && run.host_task_thread_id
    ? run.host_task_thread_id
    : null;
  if (!threadId) return { thread_id: null, resume_session_id: null, resume_attempted: false, identity: null, standing: null };
  const override = run.model_override_json;
  const hostThread = override && typeof override === "object" && !Array.isArray(override)
    ? (override as Record<string, unknown>).host_thread
    : null;
  const sessionId = hostThread && typeof hostThread === "object" && !Array.isArray(hostThread)
    ? (hostThread as Record<string, unknown>).runtime_session_id
    : null;
  const resumeSessionId = typeof sessionId === "string" && sessionId ? sessionId : null;
  const thread = hostThread && typeof hostThread === "object" && !Array.isArray(hostThread)
    ? hostThread as Record<string, unknown>
    : {};
  const identity = typeof thread.identity_digest === "string" && thread.identity_digest
    ? { digest: thread.identity_digest, sent: thread.identity_sent === true }
    : null;
  const standing = typeof thread.standing_digest === "string" && thread.standing_digest
    ? { digest: thread.standing_digest, sent: thread.standing_sent === true }
    : null;
  return {
    thread_id: threadId,
    resume_session_id: resumeSessionId,
    resume_attempted: resumeSessionId !== null,
    identity,
    standing,
  };
}

/** A queued resume is provisional until its execution owner prepares the prompt. */
export function hasPendingRoomPrompt(run: Pick<RunRecord, "model_override_json">): boolean {
  const override = run.model_override_json as { host_thread?: { pending_room_prompt?: unknown } } | null;
  return override?.host_thread?.pending_room_prompt !== undefined;
}
