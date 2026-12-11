import type { Queryable } from "../routeUtils/common.js";
import { HttpError, objectValue, optionalString } from "../routeUtils/common.js";
import type { ProviderTaskAttemptRefs } from "../providers/commands/types.js";
import { assertProjectReadableLocked } from "../projects/access.js";
import { lockGrantedProviderInfo } from "../providers/commands/store.js";
import type { ProviderInfo } from "../providers/commands/types.js";
import { resolveModelName } from "../providers/invocation/piAiChat.js";
import { lockedProviderSendDestination } from "../providers/invocation/sendTargetAuthority.js";
import { providerRouteDestination, type ProviderSendTarget, type RetrievalEgressDestination } from "../retrieval/egress/egressPolicy.js";
import { lineageRelease } from "../retrieval/lineageRelease.js";
import { readSpaceRetrievalSettings } from "../retrieval/settings.js";
import { researchContentSha256 } from "./artifactService.js";
import { lockResolvedNetworkProfile, networkProfileRoute } from "../networkProfiles/index.js";
import type { JobEnvelopeForHandler } from "../jobs/handlerRegistry.js";
import { lockSendableProviderTaskRun } from "../runs/boundedProviderTaskRun.js";

/** The queued critique Run as the `provider_task_run` preparer read it. */
interface CritiqueRun {
  id: string;
  space_id: string;
  project_id?: string | null;
  instructed_by_user_id?: string | null;
  contract_snapshot_json?: unknown;
}

/** What `synthesisCoordinator.queueCritique` froze on the critique Run's contract. */
function frozenCritique(contract: unknown) {
  const snapshot = objectValue(contract);
  const research = objectValue(objectValue(snapshot.workflow_input_json).project_research);
  const hints = objectValue(snapshot.route_hints_json);
  const archiveId = optionalString(research.archive_artifact_id), sha256 = optionalString(research.archive_sha256);
  const reportRunId = optionalString(research.report_run_id), providerId = optionalString(hints.provider_id);
  if (research.stage_key !== "synthesis_critique" || !archiveId || !sha256 || !reportRunId || !providerId) return null;
  return { archiveId, sha256, reportRunId, providerId, model: optionalString(hints.model) ?? null };
}

/**
 * The gate a synthesis critique passes before its provider is called. `queueCritique` rendered the
 * report Archive into the Run's instruction, so each attempt — a retry, a reclaimed Job, the next
 * key of the pool, a structured-output correction — sends that Archive body again. It goes only to
 * the ModelProvider and model the queue froze, and only while, under share locks held to its commit:
 *
 * - the instructing person is still an active Space member who reads the Run's Project;
 * - the Archive is still the report Run's Archive in that Project at exactly the version the
 *   queue rendered (`archive_sha256`), and the person still reads its body as the Artifact
 *   reader serves it (`lockArtifactReleaseClosure`, `artifactBodyReleased`: its ACL, producing
 *   Run's Room, origin and research release gates);
 * - the Archive's Source lineage is released to that person and to this actual destination
 *   (`lineageRelease`), and the Space's external egress switch admits the destination.
 *
 * It runs twice per attempt: in the attempt transaction (`authorizeResearchCritiqueAttempt`), and
 * again at each physical send (`authorizeResearchCritiqueSend`), because the attempt commit releases
 * its locks before the request is prepared and fetched. A Run that froze no Archive version, or any
 * change above, refuses: nothing is sent and the stage does not settle on it. This gate only
 * narrows what the queued request already carried; it widens no egress.
 */
export async function authorizeResearchCritiqueAttempt(
  db: Queryable, run: CritiqueRun, refs: Pick<ProviderTaskAttemptRefs, "provider_id" | "model">,
): Promise<void> {
  const frozen = frozenCritiqueOf(run);
  if (refs.provider_id !== frozen.providerId || (refs.model ?? null) !== frozen.model) {
    throw new HttpError(403, "Synthesis critique destination differs from the provider it was queued for");
  }
  // The profile after the Provider and grant (`lockGrantedProviderInfo`), as the send gate and the
  // formal profile delete take them: a proxied route is judged external, as at the send.
  await authorizeCritique(db, run, frozen, async (provider) => {
    const profile = await lockResolvedNetworkProfile(db, run.space_id, provider.network_profile_id);
    return providerRouteDestination({
      ...provider, space_id: provider.home_space_id, model: resolveModelName(provider, frozen.model),
    }, run.space_id, networkProfileRoute(profile, provider.base_url ?? ""));
  });
}

/**
 * The same gate at one physical send, judged on the target that send actually uses: the
 * `InvocationTarget` the call resolved, the endpoint it fetches, the model its request carries and
 * the route its transport takes there — a proxied route is an external destination whatever the
 * endpoint names (`providerRouteDestination`).
 * The frozen Provider's current row and grant (in that order) and its network profile are held
 * `FOR SHARE` and must still be what the call resolved — home Space, type, base URL, deployment, the
 * network profile's resolved mode, proxy, bypass list and enabled flag — and the request's model
 * must be the one that configuration gives the frozen model; a same-id replacement refuses.
 */
export async function authorizeResearchCritiqueSend(
  db: Queryable, run: CritiqueRun, target: ProviderSendTarget,
): Promise<void> {
  const frozen = frozenCritiqueOf(run);
  if (target.provider_id !== frozen.providerId) {
    throw new HttpError(403, "Synthesis critique destination differs from the provider it was queued for");
  }
  await authorizeCritique(db, run, frozen, async (provider) => {
    const destination = await lockedProviderSendDestination(db, run.space_id, provider, target);
    if (!destination || resolveModelName(provider, frozen.model) !== target.model || !sameOrigin(target.endpoint, provider.base_url)) {
      throw new HttpError(409, "Synthesis critique provider configuration changed after the call resolved it");
    }
    return destination;
  });
}

/**
 * A critique send's final admission, one transaction: the send gate above, then the Run still
 * `running` and this worker still holding its Job's current claim
 * (`lockSendableProviderTaskRun`: the Run row `FOR SHARE`, then the Job row `FOR UPDATE` under its
 * claim — the order cancel and reclaim take them). A cancel, reclaim or revocation that commits
 * first refuses it; one that comes later waits for this commit, and the fetch then starts at once
 * (`providerSend`), so it refuses only the next send. Nothing holds a lock across the network:
 * after this commit the send's outcome is unknown, not retracted.
 */
export async function admitResearchCritiqueSend(
  db: Queryable, run: CritiqueRun, job: JobEnvelopeForHandler, target: ProviderSendTarget,
): Promise<void> {
  await authorizeResearchCritiqueSend(db, run, target);
  await lockSendableProviderTaskRun(db, run.space_id, run.id, job);
}

function frozenCritiqueOf(run: CritiqueRun) {
  const frozen = frozenCritique(run.contract_snapshot_json);
  if (!frozen || !optionalString(run.instructed_by_user_id) || !optionalString(run.project_id)) {
    throw new HttpError(409, "Synthesis critique did not freeze its Archive version; requeue the critique");
  }
  return frozen;
}

function sameOrigin(endpoint: string, baseUrl: string | null): boolean {
  try { return !!baseUrl && new URL(endpoint).origin === new URL(baseUrl).origin; } catch { return false; }
}

async function authorizeCritique(
  db: Queryable, run: CritiqueRun, frozen: NonNullable<ReturnType<typeof frozenCritique>>,
  destinationOf: (provider: ProviderInfo) => Promise<RetrievalEgressDestination>,
): Promise<void> {
  const userId = run.instructed_by_user_id!, projectId = run.project_id!;
  const spaceId = run.space_id, identity = { spaceId, userId };
  // The settings fence is shared before anything is pinned, as Delivery takes it; the egress switch
  // writer holds it exclusively while it changes the setting.
  await db.query("SELECT pg_advisory_xact_lock_shared(hashtext($1))", [`runtime-egress-settings:${spaceId}`]);
  const { lockArtifactReleaseClosure } = await import("../contentAccess/demotionReleaseClosure.js");
  // The Archive's whole release closure (Rooms, Projects, lineage rows) in the canonical order,
  // before the Project and before the attempt starts the Run.
  await lockArtifactReleaseClosure(db, identity, [frozen.archiveId]);
  const person = await db.query(
    `SELECT 1 FROM users person JOIN space_memberships member ON member.user_id=person.id
      WHERE person.id=$1 AND person.status='active' AND member.space_id=$2 AND member.status='active'
      FOR SHARE OF person, member`,
    [userId, spaceId],
  );
  if (!person.rows.length) throw new HttpError(404, "Synthesis critique requester is no longer active");
  await assertProjectReadableLocked(db, spaceId, projectId, userId);
  const archive = (await db.query<{ content: string | null }>(
    `SELECT content FROM artifacts
      WHERE id=$1 AND space_id=$2 AND project_id=$3 AND run_id=$4 AND artifact_type='research_report.archive.v1'
      FOR SHARE`,
    [frozen.archiveId, spaceId, projectId, frozen.reportRunId],
  )).rows[0];
  if (!archive?.content || researchContentSha256(archive.content) !== frozen.sha256) {
    throw new HttpError(409, "Synthesis critique Archive is not the version its Run was queued with");
  }
  const { artifactBodyReleased } = await import("../artifacts/repository.js");
  if (await artifactBodyReleased(db, identity, frozen.archiveId) !== archive.content) {
    throw new HttpError(404, "Synthesis critique Archive is no longer readable");
  }
  const provider = await lockGrantedProviderInfo(db, spaceId, frozen.providerId);
  if (!provider) throw new HttpError(403, "Synthesis critique provider is no longer granted to this Space");
  const destination = await destinationOf(provider);
  if (destination === "external_provider" && !(await readSpaceRetrievalSettings(db, spaceId)).externalEgressEnabled) {
    throw new HttpError(403, "Synthesis critique Archive may not be sent to an external provider in this Space");
  }
  const verdict = (await lineageRelease(db, spaceId, [{ resource_type: "artifact", id: frozen.archiveId }], {
    viewerUserId: userId, agentId: null, destination,
  })).get(`artifact:${frozen.archiveId}`);
  if (verdict !== null) throw new HttpError(403, "Synthesis critique Archive Sources are not released to this provider");
}
