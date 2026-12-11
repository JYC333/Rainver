import { guardTransactionCommit } from "../../db/tx.js";
import { usesIsolatedAgentContext } from "../agents/projectContextIsolation.js";
import { assertProjectReadable } from "../projects/access.js";
import type { RetrievalSendAuthority } from "../retrieval/egress/egressPolicy.js";
import type { RetrievalRegistry } from "../retrieval/registry.js";
import type { RetrievalReplyAuthority } from "../retrieval/searchService.js";
import { lockRetrievalReleaseBatch } from "../retrieval/releaseClosure.js";
import { authorizeRetrievalSendContent } from "../retrieval/sendAuthority.js";
import { readSpaceRetrievalSettings } from "../retrieval/settings.js";
import { HttpError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import type { RunRecord } from "./repository.js";
import { PgRunToolIdentityRepository } from "./runToolIdentityRepository.js";
import { runToolRequest } from "./runToolRequest.js";

/** Captures the transport's verified launch for this tool request. Each physical fetch
 * gets a fresh, short admission transaction for the actual destination and
 * instructing person. The locks are released before fetch and never participate
 * in the tool reply's release. */
export function createManagedRetrievalSendGuard(
  db: Queryable,
  run: Pick<RunRecord, "id" | "space_id" | "agent_id" | "instructed_by_user_id" | "project_id">,
  registry: RetrievalRegistry,
): RetrievalSendAuthority {
  const request = runToolRequest();
  const unavailable = () => new HttpError(403, "The retrieval tool's launch is no longer active.");

  return candidates => async destination => {
    const launchId = request?.launchId;
    const { space_id: spaceId, instructed_by_user_id: userId, project_id: projectId } = run;
    if (!launchId || request.signal?.aborted || !userId) throw unavailable();
    await withQueryableTransaction(db, async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock_shared(hashtext($1))", [`runtime-egress-settings:${spaceId}`]);
      if (destination === "external_provider" && !(await readSpaceRetrievalSettings(tx, spaceId)).externalEgressEnabled) {
        throw new HttpError(403, "This Space no longer allows external retrieval provider requests.");
      }

      // Admit the Run's Project with every contributing Project before any
      // Run lock. Artifact lineage can require Rooms before the Run phase.
      await authorizeRetrievalSendContent(
        tx, { spaceId, userId }, candidates.map(candidate => ({ registry, candidate })), destination,
        {
          agentId: run.agent_id,
          additionalProjects: projectId ? [projectId] : [],
          additional: [{ object_type: "run", object_id: run.id }],
        },
      );
      await assertVerifiedLaunch(tx, run, userId, launchId, request.signal, unavailable);
    });
  };
}

/** A lineage that changed while the reply waited for the closure is
 * rediscovered in a new transaction; a withdrawn summary then leaves the page. */
const REPLY_CLOSURE_ATTEMPTS = 3;

/** Binds a managed tool's reply to the launch the transport verified and to the
 * page's current content, in one transaction. The reply goes back to that Agent
 * and Host, not to a Provider: it takes no Space egress lock, judges no
 * destination or Source egress consent and marks no Job. It pins the page's
 * release closure in the shared order (Projects with the Run's Project, Reader
 * Artifact Rooms, the Run, the Source ownership rows each summary's lineage
 * resolves connections through, extension and lineage rows), then the latest
 * attempt and tool identity, and only then compares each returned object's
 * exact publication version, title, text and live Source lineage. The
 * ownership rows (item, snapshot, evidence, Knowledge Source, Claim anchor, and
 * each walked Artifact with its owning Project) are the ones the final Source
 * read check walks, so a formal rebind or detach, or another Project's
 * Evidence Matrix rewrite, waits for the reply or is rediscovered; like other non-send closures it does
 * not compare walked Claim edges. A withdrawn or unpinnable object is withheld;
 * the caller drops it and any synthesized answer that used it. A lost launch
 * withholds the whole reply. */
export function createManagedRetrievalReplyGuard(
  db: Queryable,
  run: Pick<RunRecord, "id" | "space_id" | "agent_id" | "instructed_by_user_id" | "project_id">,
): RetrievalReplyAuthority {
  const request = runToolRequest();
  const unavailable = () => new HttpError(403, "The retrieval tool's launch is no longer active.");
  return async (groups, recheck) => {
    const launchId = request?.launchId;
    const { space_id: spaceId, instructed_by_user_id: userId, project_id: projectId } = run;
    if (!launchId || request.signal?.aborted || !userId) throw unavailable();
    for (let attempt = 1; ; attempt++) {
      try {
        return await withQueryableTransaction(db, async (tx) => {
          const incomplete = new Set<string>();
          await lockRetrievalReleaseBatch(tx, [{
            space: spaceId, user: userId, groups,
            additionalProjects: projectId ? [projectId] : [],
            additional: [{ object_type: "run", object_id: run.id }],
            incompleteSummaryIds: incomplete,
            pinSourceOwnership: true,
          }]);
          await assertVerifiedLaunch(tx, run, userId, launchId, request.signal, unavailable);
          const withheld = new Set(await recheck(tx));
          for (const id of incomplete) withheld.add(`project_public_summary:${id}`);
          return withheld;
        });
      } catch (error) {
        if (attempt < REPLY_CLOSURE_ATTEMPTS && error instanceof HttpError && error.statusCode === 409) continue;
        throw error;
      }
    }
  };
}

/** The Run's Project, Agent isolation, Run, latest attempt and tool identity
 * still hold the verified launch. The caller has locked the Projects first. */
async function assertVerifiedLaunch(
  tx: Queryable,
  run: Pick<RunRecord, "id" | "space_id" | "agent_id" | "instructed_by_user_id" | "project_id">,
  userId: string,
  launchId: string,
  signal: AbortSignal | undefined,
  unavailable: () => HttpError,
): Promise<void> {
  const { space_id: spaceId, project_id: projectId } = run;
  if (projectId) await assertProjectReadable(tx, spaceId, projectId, userId);
  if (await usesIsolatedAgentContext(tx, spaceId, run.agent_id, projectId)) {
    throw new HttpError(403, "Space-wide retrieval is unavailable to an isolated Agent.");
  }

  const active = await tx.query(
    `SELECT id FROM runs WHERE id=$1 AND space_id=$2 AND status='running'
      AND agent_id=$3 AND instructed_by_user_id=$4 AND project_id IS NOT DISTINCT FROM $5::varchar FOR SHARE`,
    [run.id, spaceId, run.agent_id, userId, projectId],
  );
  if (!active.rows.length) throw unavailable();

  const attempt = (await tx.query<{ launch_id: string | null; status: string; cancel_requested_at: Date | null }>(
    `SELECT launch_id, status, cancel_requested_at FROM run_attempts
      WHERE run_id=$1 AND space_id=$2 ORDER BY attempt_number DESC LIMIT 1 FOR SHARE`,
    [run.id, spaceId],
  )).rows[0];
  if (attempt?.launch_id !== launchId || attempt.status !== "running" || attempt.cancel_requested_at) throw unavailable();

  const expires = await new PgRunToolIdentityRepository(tx).lockActiveLaunch(spaceId, run.id, launchId);
  if (!expires) throw unavailable();
  guardTransactionCommit(tx, () => {
    if (signal?.aborted || expires.getTime() <= Date.now()) throw unavailable();
  });
}
