import {lockProposalTransitions} from '../systemActions/operations/proposalTransitions.js';
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { inheritContentAccessGrants } from "../access/contentAccessInheritance.js";
import { insertProposalRow } from "../proposals/reviewPackets.js";
import {
  HttpError,
  optionalString,
  requiredString,
  withQueryableTransaction,
  type Queryable,
  type SpaceUserIdentity,
} from "../routeUtils/common.js";
import { assertProjectWriter,assertProjectWriterForMutation,lockActiveProjectForMutation } from "./access.js";
import { ProjectKernelService } from "./kernelService.js";
import { DEFINITION_TEXT_FIELDS as TEXT_FIELDS } from "./projectDefinitionComposition.js";

interface ProjectDefinitionProposalActor {
  agentId?: string | null;
  runId?: string | null;
  idempotencyKey?: string | null;
  visibility?: "private" | "space_shared" | "selected_users";
  /**
   * What an import adds to the base Brief's decisions, citations and
   * constraint lines when the proposal is accepted.
   *
   * Deliberately here and not in `body`: the same service backs the
   * agent-callable `project.propose_definition` action, whose input schema is
   * passthrough, so a body key would let an agent change a Project's
   * confirmed decisions as a side effect of proposing a goal. An argument is
   * reachable only from server code that meant to set it.
   */
  additions?: { confirmedDecisions?: string[]; sourceRefs?: unknown[]; constraints?: string[] };
  /** Keep the base Brief's goal (an import has nothing to say about it): no goal is proposed or copied. */
  keepGoal?: boolean;
}

/** Drafts a formal Project definition; the active Brief changes only on acceptance. */
export class ProjectDefinitionProposalService {
  constructor(private readonly db: Queryable) {}

  static fromConfig(config: ServerConfig): ProjectDefinitionProposalService {
    if (!config.databaseUrl) throw new HttpError(502, "SERVER_DATABASE_URL is required");
    return new ProjectDefinitionProposalService(getDbPool(config.databaseUrl));
  }

  async proposeDefinition(
    identity: SpaceUserIdentity,
    projectId: string,
    body: Record<string, unknown>,
    actor: ProjectDefinitionProposalActor = {},
  ): Promise<{ proposal: Record<string, unknown> }> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    const goal = actor.keepGoal ? null : requiredString(body.goal, "goal");
    if (actor.runId && actor.idempotencyKey) {
      const existing = await this.db.query<{ id: string; status: string }>(
        `SELECT id, status FROM proposals
          WHERE space_id=$1 AND created_by_run_id=$2
            AND proposal_type='project_brief_publish' AND action_idempotency_key=$3`,
        [identity.spaceId, actor.runId, actor.idempotencyKey],
      );
      if (existing.rows[0]) return { proposal: existing.rows[0] };
    }

    const definition: Record<string, unknown> = goal ? { goal } : {};
    for (const field of TEXT_FIELDS) {
      const supplied = optionalString(body[field]);
      if (supplied) definition[field] = supplied;
    }
    const additions = actor.additions;
    const visibility = actor.visibility ?? "space_shared";
    const proposal = await withQueryableTransaction(this.db, async (db) => {
      await assertProjectWriter(db,identity.spaceId,projectId,identity.userId);
      const candidates=actor.agentId
        ? (await db.query<{id:string}>("SELECT id FROM proposals WHERE space_id=$1 AND project_id=$2 AND proposal_type='project_brief_publish' AND status='pending' AND created_by_agent_id=$3",[identity.spaceId,projectId,actor.agentId])).rows.map(row=>row.id)
        : [];
      const transitions=await lockProposalTransitions(db,identity.spaceId,candidates);
      await lockActiveProjectForMutation(db,identity.spaceId,projectId);
      await assertProjectWriterForMutation(db,identity.spaceId,projectId,identity.userId);
      // Only the base version's id is recorded, read under the Project lock a
      // publish also takes: its text is inherited on acceptance
      // (`composeDefinitionBrief`), never copied into the proposal.
      const base = await new ProjectKernelService(db).activeBriefVersionForWrite(identity, projectId);
      if (!goal && !base) throw new HttpError(422, "goal is required");
      const baseId = typeof base?.id === "string" ? base.id : null;
      const payload = {
        proposal_type: "project_brief_publish",
        action_id: "project.propose_definition",
        project_id: projectId,
        ...definition,
        base_brief_version_id: baseId,
        ...(additions?.confirmedDecisions?.length ? { added_confirmed_decisions: additions.confirmedDecisions } : {}),
        ...(additions?.sourceRefs?.length ? { added_source_refs: additions.sourceRefs } : {}),
        ...(additions?.constraints?.length ? { added_constraints: additions.constraints } : {}),
      };

      if (actor.agentId) {
        // A Project has one current definition in flight at a time; a
        // retried or re-planned run must reuse it, not spawn a sibling.
        await db.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [`project-definition-propose:${identity.spaceId}:${projectId}`],
        );
        const existing = await db.query<Record<string, unknown> & { id: string; payload_json: Record<string, unknown> | null }>(
          `SELECT id, space_id, created_by_user_id, project_folder_id,
                  created_by_run_id, proposal_type, status, risk_level, urgency,
                  preview, title, payload_json, rationale, visibility,
                  review_deadline, expires_at, created_at, reviewed_at, project_id
             FROM proposals
            WHERE space_id=$1 AND project_id=$2 AND proposal_type='project_brief_publish'
              AND status='pending' AND created_by_agent_id=$3`,
          [identity.spaceId, projectId, actor.agentId],
        );
        const pending = existing.rows[0];
        if (pending) {
          // The same run re-proposing is a retry or a re-plan and reuses the
          // draft whatever its wording. A *later* turn saying "actually, make
          // it Y" before anyone decided must not be handed the draft for X —
          // the agent would report success and Accept would publish X — so a
          // different definition from a different run supersedes the earlier
          // draft rather than leaving two pending cards.
          //
          // Either reuse also needs the same base: a draft on a Brief since
          // replaced would inherit the replaced Brief's fields on acceptance,
          // so a re-proposal after a publish supersedes it with one on the
          // current Brief.
          const pendingPayload = pending.payload_json ?? {};
          const sameBase = Object.hasOwn(pendingPayload, "base_brief_version_id")
            && (pendingPayload.base_brief_version_id ?? null) === baseId;
          const sameRun = Boolean(actor.runId) && pending.created_by_run_id === actor.runId;
          const sameDefinition = [...TEXT_FIELDS, "goal"].every(
            (field) => (optionalString(pendingPayload[field]) ?? null) === (optionalString(definition[field]) ?? null),
          );
          if (sameBase && (sameRun || sameDefinition)) return pending;
          transitions.assertCovered([pending.id]);
          await db.query(
            `UPDATE proposals SET status='superseded', updated_at=$3 WHERE space_id=$1 AND id=$2 AND status='pending'`,
            [identity.spaceId, pending.id, new Date().toISOString()],
          );
        }
      }
      await transitions.finish();
      const inserted = await insertProposalRow(db, {
        spaceId: identity.spaceId,
        proposalType: "project_brief_publish",
        title: goal ? `Define Project: ${goal}` : "Update Project definition",
        payload,
        rationale: "Agent-drafted Project goal/core problem from a Room conversation, pending owner review.",
        createdByUserId: actor.agentId ? null : identity.userId,
        ownerUserId: identity.userId,
        createdByAgentId: actor.agentId ?? null,
        createdByRunId: actor.runId ?? null,
        actionIdempotencyKey: actor.idempotencyKey ?? null,
        projectId,
        visibility,
        riskLevel: "medium",
        requiredApproverRole: "owner",
      });
      if (visibility === "selected_users" && actor.runId) {
        await inheritContentAccessGrants(db, {
          spaceId: identity.spaceId,
          sourceResourceType: "run",
          sourceResourceId: actor.runId,
          targetResourceType: "proposal",
          targetResourceId: inserted.id,
          inheritedAt: new Date().toISOString(),
        });
      }
      return inserted;
    });
    return { proposal: proposal as unknown as Record<string, unknown> };
  }
}
