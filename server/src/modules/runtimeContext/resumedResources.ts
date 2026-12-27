import { PgHostThreadRepository } from "../hosts/threadRepository.js";
import type { ContextItem } from "@rainver/protocol";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { revokedWorkDocsSession } from "../projectWorkDocs/handoffContext.js";
import { loadSelectedSkills } from "../skills/selectedSkills.js";
import { declaredRoleSystemResources } from "./roleSystemResources.js";
import { UNAVAILABLE_DATA_PACK_VERSION } from "../dataPacks/catalog.js";
import { lineagesRelease } from "../retrieval/lineageRelease.js";
import type { ObjectSourceLineage } from "../retrieval/objectLineageRead.js";
import type { RetrievalEgressDestination } from "../retrieval/egress/egressPolicy.js";

export class RevokedResumeResourceError extends HttpError {
  constructor(readonly threadId: string, readonly sessionId: string) {
    super(409, "A resource in the previous runtime session is no longer authorized. Start a fresh runtime session to continue.");
  }

  async retireSession(db: Queryable): Promise<void> {
    await new PgHostThreadRepository(db).excludeVendorSession(this.threadId, this.sessionId);
  }
}

interface HeldResource {
  type: string;
  id: string;
  version: string | null;
  builtin_key: string | null;
  historical_policy: unknown;
  message_id: string | null;
  thread: string;
  session: string;
}

interface ResumeSkillScope {
  viewerUserId: string;
  projectId: string | null;
  agentId: string | null;
  sessionId: string | null;
  /** This Run's actual model destination, as the Delivery gate resolved it. */
  destination: RetrievalEgressDestination;
}

/**
 * Native history can expose resources without sending them again. Match launched
 * Runs by their requested session, canonical outcome or parked launch, never by
 * a time range on the thread. A dispatched resume may have exposed its Delivery
 * even without an acknowledgement. The launch adapter independently refuses a
 * resume unless the current pointer or this Run's parked launch admits it.
 *
 * A Project Brief the session already holds is rechecked by its whole Source
 * lineage for today's person, this Run's Agent and its actual destination
 * (`lineagesRelease`), exactly as a fresh delivery would be: leaving it out of
 * the new envelope does not take it out of the vendor's history.
 */
export async function discoverResumedResources(db: Queryable, spaceId: string, runId: string): Promise<HeldResource[]> {
  return (await db.query<HeldResource>(
    `WITH target AS (
       SELECT r.host_task_thread_id AS thread, r.model_override_json #>> '{host_thread,runtime_session_id}' AS session
         FROM runs r WHERE r.space_id=$1 AND r.id=$2 AND r.host_task_thread_id IS NOT NULL
     )
     SELECT DISTINCT delivered.ref->>'type' AS type, delivered.ref->>'id' AS id, delivered.ref->>'version' AS version,
            source.metadata_json->>'builtin_key' AS builtin_key, version.context_policy_json AS historical_policy,
            message.ref->>'id' AS message_id, t.thread, t.session
       FROM target t
       JOIN runs r ON r.host_task_thread_id=t.thread AND r.space_id=$1
       LEFT JOIN host_threads h ON h.id=t.thread AND h.vendor_session_id=t.session
       JOIN invocation_snapshots s ON s.space_id=$1 AND s.invocation_id=r.id
       CROSS JOIN LATERAL jsonb_array_elements(s.safe_snapshot_json->'source_refs') AS delivered(ref)
       LEFT JOIN LATERAL (
         SELECT ref FROM jsonb_array_elements(s.safe_snapshot_json->'source_refs') WITH ORDINALITY AS refs(ref, position)
          WHERE ref->>'type'='message' ORDER BY position LIMIT 1
       ) message ON delivered.ref->>'type'='skill_package_binding'
       LEFT JOIN agent_versions version ON version.space_id=$1 AND version.id=r.agent_version_id
       LEFT JOIN skill_bindings binding ON binding.space_id=$1 AND binding.id=delivered.ref->>'id'
         AND delivered.ref->>'type'='skill_package_binding'
       LEFT JOIN skill_packages pkg ON pkg.space_id=$1 AND pkg.id=CASE
         WHEN delivered.ref->>'type'='role_system_skill' THEN delivered.ref->>'id'
         ELSE binding.skill_package_id END
       LEFT JOIN skill_sources source ON source.space_id=pkg.space_id AND source.id=pkg.source_id AND source.source_type='builtin'
      WHERE t.session IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM run_attempts a
           WHERE a.run_id=r.id AND a.space_id=$1 AND a.launch_id IS NOT NULL
             AND (a.launch_id=h.vendor_session_launch_id
               OR r.model_override_json #>> '{host_thread,runtime_session_id}'=t.session
               OR (r.output_json->>'schema_version'='run_output.v1' AND r.output_json #>> '{result,external_session_id}'=t.session))
        )
        AND (delivered.ref->>'type' IN ('role_system_skill','skill_package_binding','project_brief_version')
          OR (delivered.ref->>'type'='system_data_pack' AND delivered.ref->>'version'<>$3))`,
    [spaceId, runId, UNAVAILABLE_DATA_PACK_VERSION],
  )).rows;
}

export function resumedBriefIds(held: readonly HeldResource[]): string[] {
  return [...new Set(held.filter(resource => resource.type === "project_brief_version").map(resource => resource.id))].sort();
}

export async function assertResumedBriefsAuthorized(
  db: Queryable, spaceId: string, held: readonly HeldResource[], scope: ResumeSkillScope,
  briefLineages: ReadonlyMap<string, ObjectSourceLineage | null>,
): Promise<void> {
  const heldBriefs = held.filter(resource => resource.type === "project_brief_version");
  if (heldBriefs.length) {
    const released = await lineagesRelease(db, spaceId, heldBriefs.map(resource => briefLineages.get(resource.id) ?? null), {
      viewerUserId: scope.viewerUserId, agentId: scope.agentId, destination: scope.destination,
    });
    const withheld = heldBriefs.find((_resource, index) => released[index] !== null);
    if (withheld) throw new RevokedResumeResourceError(withheld.thread, withheld.session);
  }
}

/** Project work documents the session was given in any earlier turn, asked again for today's readers of this Run. */
export async function assertResumedWorkDocsAuthorized(db: Queryable, spaceId: string, runId: string): Promise<void> {
  const revoked = await revokedWorkDocsSession(db, spaceId, runId);
  if (revoked) throw new RevokedResumeResourceError(revoked.thread, revoked.session);
}

export async function assertResumedSkillsAndDataPacksAuthorized(
  db: Queryable, spaceId: string, held: readonly HeldResource[], items: readonly ContextItem[], scope: ResumeSkillScope,
): Promise<void> {
  const selections = new Map<string, Awaited<ReturnType<typeof loadSelectedSkills>>>();
  for (const resource of held) {
    if (resource.type === "project_brief_version") continue;
    const revoked = () => new RevokedResumeResourceError(resource.thread, resource.session);
    if (resource.type === "system_data_pack") {
      if (!items.some(({ source_ref: ref }) => ref.type === resource.type && ref.id === resource.id
        && ref.version !== UNAVAILABLE_DATA_PACK_VERSION)) throw revoked();
      continue;
    }
    const authorizedRoleSkill = items.some(item => item.source_ref.type === "role_system_skill"
      && (item.source_ref.id === resource.id || (!!resource.builtin_key && item.payload.builtin_key === resource.builtin_key)));
    if (resource.type === "role_system_skill") {
      if (!authorizedRoleSkill) throw revoked();
      continue;
    }
    // Older snapshots recorded only the binding when an explicit selection
    // also supplied the AgentVersion's autonomous Skill.
    if (resource.builtin_key && declaredRoleSystemResources(resource.historical_policy).skills.includes(resource.builtin_key)
      && !authorizedRoleSkill) throw revoked();

    // Replay the authorization of the original message with today's scope and
    // viewer, without adding its Skill to the current turn.
    if (!resource.message_id) throw revoked();
    let selected = selections.get(resource.message_id);
    if (!selected) {
      try {
        selected = await loadSelectedSkills(db, {
          space_id: spaceId, session_id: scope.sessionId, project_id: scope.projectId,
          agent_id: scope.agentId, user_id: scope.viewerUserId, message_id: resource.message_id, lock: true,
        });
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        throw revoked();
      }
      selections.set(resource.message_id, selected);
    }
    if (!selected.some(skill => skill.binding_id === resource.id
      && skill.content.package_hash === resource.version?.split(":", 1)[0])) throw revoked();
  }
}
