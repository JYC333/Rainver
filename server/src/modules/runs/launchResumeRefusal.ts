import type { ScopedReleaseSink } from "../agents/scopedNoteContext.js";
import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import { personalResumeStale, type ContinuationSink, type ResumeLaunch } from "../agents/personalModelSources.js";
import { networkedResumeVerdict, sensitiveThreadResumable } from "./sensitiveRuntimeProfile.js";

/** Why a launch may not hand its CLI the vendor session it was admitted to resume. */
export type LaunchResumeRefusal = "sensitive_unconfirmed" | "held_isolated" | "unconfirmed" | "model_sources_changed";

/**
 * Whether a launch may hand the CLI `sessionId` to resume, judged on `db`: read-only on the pool before anything is
 * prepared, and again in the bind's transaction under the thread's lock at launch (`inBind`,
 * `bindAttemptLaunchAfterResumeCheck`, ADR 0036 §14). Neither check writes: in the bind what the personal Assistant's
 * judgement released (a Source attached to a delivered object since, at its current revision) is handed to
 * `continued`, and only a launch actually bound records it on the retained context and then on its Run
 * (`launchBindGuard`, `adoptLaunchContext`); a refusal below, a stop or a failed bind records nothing.
 *
 * - The personal Assistant's retained context holds account rows: a Space revoked, left or re-set since the turn was
 *   queued is seen here and, in the bind, pinned until the frame leaves (`personalResumeStale`), each Source judged for
 *   the destination this launch's own lease and live grant reach (`launchDestinationFor`).
 * - A sensitive launch resumes only a session an isolated launch in this profile started (`sensitiveThreadResumable`);
 *   any other only one proven in its own directory (`networkedResumeVerdict`).
 */
export async function launchResumeRefusal(
  db: Queryable | null,
  input: {
    run: Parameters<typeof personalResumeStale>[1];
    threadId: string | null;
    sessionId: string;
    sensitive: boolean;
    profileKey: string | null;
    /** This launch's nonce, bound ModelProvider and lease registry: what its model call actually reaches. */
    launch?: ResumeLaunch;
    /** In the bind: receives what the personal Assistant's judgement released, recorded once bound (`launchBindGuard`). */
    continued?: ContinuationSink;
    scoped?: ScopedReleaseSink;
    /** The running server's configuration, by which a plugin Role the context received is judged again. */
    config?: ServerConfig;
  },
  inBind = false,
): Promise<LaunchResumeRefusal | null> {
  if (db && await personalResumeStale(db, input.run, {
    scoped: inBind ? input.scoped : undefined,
    vendor: input.sessionId, lock: inBind, config: input.config, ...(input.launch && { launch: input.launch }), ...(inBind && input.continued && { continued: input.continued }),
  })) return "model_sources_changed";
  if (input.sensitive) {
    return input.threadId && db && await sensitiveThreadResumable(db, input.threadId,
      { vendorSessionId: input.sessionId, profileKey: input.profileKey! }) ? null : "sensitive_unconfirmed";
  }
  if (!db) return null;
  const verdict = input.threadId
    ? await networkedResumeVerdict(db, { threadId: input.threadId, runId: input.run.id, vendorSessionId: input.sessionId,
      profileKey: input.profileKey })
    : "unconfirmed";
  return verdict === "resumable" ? null : verdict;
}
