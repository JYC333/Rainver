import { HttpError, optionalString, type Queryable } from "../routeUtils/common.js";
import {assertClosedReadingContext} from "../prompts/reading/closedContextAccess.js";
import { RunPreparationError } from "../runs/orchestrationErrors.js";
import type { RunRecord } from "../runs/repository.js";
import { conversationSelectedModel } from "../sessions/providerConversationModels.js";
import { requestHash } from "./agentRun.js";
import { frozenAgentAuthority, isWorkDocsAgentRun, workDocsRunInput, workDocsRunModel, type FrozenAgentAuthority } from "./agentRunContract.js";
import { assertFrozenBackfill, frozenBackfill } from "./backfill.js";
import { assertFrozenEntries, frozenConsolidation } from "./consolidation.js";
import { executionIdentity } from "./executionIdentity.js";
import { checkWorkDocsAgent } from "./executor.js";
import { RULES_CHANGED } from "./recovery.js";
import { BACKFILL_CAPABILITY, CONSOLIDATION_CAPABILITY, WorkDocsRulesChanged, authorizeWorkDocsJob, type WorkDocsRunFacts } from "./jobAuthority.js";

/** An Agent Run's frozen authority with the job it belongs to, or null when the Run does not carry a whole one. */
export function workDocsAgentJob(run: Pick<RunRecord, "id" | "space_id" | "project_id" | "instructed_by_user_id" | "capability_id"> & { contract_snapshot_json?: unknown }) {
  const authority = frozenAgentAuthority(workDocsRunInput(run));
  const userId = optionalString(run.instructed_by_user_id), projectId = optionalString(run.project_id);
  if (!authority || !userId || !projectId) return null;
  const facts: WorkDocsRunFacts = { space_id: run.space_id, id: run.id, project_id: projectId, instructed_by_user_id: userId };
  if (run.capability_id === CONSOLIDATION_CAPABILITY) {
    const frozen = frozenConsolidation<FrozenAgentAuthority>(authority, authority);
    return frozen && { kind: "consolidate" as const, facts, frozen };
  }
  if (run.capability_id === BACKFILL_CAPABILITY) {
    const frozen = frozenBackfill<FrozenAgentAuthority>(authority, authority);
    return frozen && { kind: "backfill" as const, facts, frozen };
  }
  return null;
}

/**
 * The fence every step toward the Agent passes, up to the one right before its
 * launch — the same as a provider call's: the requester's authority, the
 * setting, the rules and the job (module lock order); the frozen batch as a
 * whole; that the Run still carries exactly the frozen request on a closed
 * context; and that the frozen Agent and runtime are still the requester's to
 * use, online, unchanged and allowed to receive Space content. The caller
 * holds no lock on the Run.
 */
export async function assertWorkDocsRunDispatch(db: Queryable, run: RunRecord): Promise<void> {
  if (!isWorkDocsAgentRun(run)) return;
  try {
    const job = workDocsAgentJob(run);
    if (!job) throw new HttpError(403, "Work document Run is missing its frozen authority");
    const { facts, frozen } = job;
    // Before routing only the requested Profile is set; from then on the one the Run executes on must be it too.
    if (run.agent_id !== frozen.agent_id || (run.runtime_profile_id ?? run.requested_runtime_profile_id) !== frozen.runtime_profile_id) throw new HttpError(403, "Work document jobs use only the Agent and runtime they were queued for");
    if (run.session_id || requestHash(run.prompt, run.instruction) !== frozen.request_hash) throw new HttpError(403, "The work-document request is not the frozen one");
    // The session option the runtime is asked for is the frozen choice, or none at all.
    if (conversationSelectedModel(run.model_override_json) !== workDocsRunModel(run)) throw new HttpError(403, "Work document jobs use only the model they were queued for");
    const settings = await authorizeWorkDocsJob(db, facts, frozen);
    if (job.kind === "consolidate") await assertFrozenEntries(db, facts, job.frozen);
    else await assertFrozenBackfill(db, facts, job.frozen);
    await assertClosedReadingContext(db, facts.space_id, facts.id, facts.project_id);
    const check = await checkWorkDocsAgent(db, { spaceId: facts.space_id, projectId: facts.project_id, userId: facts.instructed_by_user_id, agentId: frozen.agent_id, profileId: frozen.runtime_profile_id,
      model: frozen.agent_model ? { value: String(frozen.agent_model.value) } : null, lock: true });
    if (!check.agent) throw new RunPreparationError(check.problem ?? "agent_unavailable", "The Agent chosen for work documents cannot run now; nothing was sent and the entries are kept.");
    if (check.agent.profileHash !== frozen.profile_hash) throw new RunPreparationError("agent_runtime_changed", "The chosen Agent's runtime changed after this job was queued; nothing was sent and the entries are kept.");
    // The same runtime on another account (or its provider on another key) is not what the job was allowed on.
    const queued = (await db.query<{ credential_hash: string | null }>(`SELECT credential_hash FROM project_work_doc_jobs WHERE space_id=$1 AND id=$2`, [facts.space_id, frozen.job_id])).rows[0]?.credential_hash;
    const now = await executionIdentity(db, { ...settings, executor: "agent", executor_agent_id: frozen.agent_id, executor_profile_id: frozen.runtime_profile_id });
    if (queued !== now?.credential) throw new RunPreparationError("agent_account_changed", "The chosen Agent's account changed after this job was queued; nothing was sent and the entries are kept.");
  } catch (error) {
    if (error instanceof WorkDocsRulesChanged) throw new RunPreparationError(RULES_CHANGED, error.message);
    if (error instanceof HttpError && [403, 404, 409, 422].includes(error.statusCode)) throw new RunPreparationError("work_docs_rejected", error.message);
    throw error;
  }
}
