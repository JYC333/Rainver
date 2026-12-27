import {
  ProjectResourceGrantProposalPayloadSchema, ProjectResourceGrantRevokeProposalPayloadSchema, ProjectResourceRequestProposalPayloadSchema,
  type ProjectResourceGrantProposalPayload, type ProjectResourceRequestProposalPayload,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { lockActivePerson } from "../access/activePerson.js";
import type { ProjectMonitoringService } from "../projects/monitoring/service.js";
import { canReadProject, canWriteProject } from "../projects/access.js";
import type { ProposalApplierRegistry } from "../proposals/applierRegistry.js";
import type { Queryable } from "../routeUtils/common.js";
import type { continueApprovedGoalSourceRequest } from "../sources/goals/approvedSourceContinuation.js";
import type { SourcePostProcessingService } from "../sources/postProcessing/service.js";
import { hidden, OperationRefusal } from "../systemActions/operations/errors.js";
import { saveGrant } from "./grants.js";
import { ProjectResourceNotFound, ProjectResourceRefusal, grantById, grantExpired, recordGrantEvent, resourceReasonText, resourceState, type GrantRow } from "./grantAuthority.js";
import { GRANT_PROPOSAL, GRANT_REVOKE_PROPOSAL, REQUEST_PROPOSAL, asOperationRefusal } from "./requests.js";

const DOMAIN = "projects";

/** The card's owner deciding it themselves, still an active member who reads the Project. */
async function ownerDecides(db: Queryable, context: { proposal: { owner_user_id: string | null; visibility: string; space_id: string }; userId: string; ownerCardDecision?: boolean }, projectId: string): Promise<void> {
  if (!context.ownerCardDecision || !context.proposal.owner_user_id || context.proposal.owner_user_id !== context.userId || context.proposal.visibility !== "private") throw hidden();
  try { await lockActivePerson(db, context.proposal.space_id, context.userId); } catch { throw hidden(); }
  if (!await canReadProject(db, context.proposal.space_id, projectId, context.userId))
    throw new OperationRefusal(409, DOMAIN, "You no longer read this Project, so this cannot be applied.", { code: "project_resource_project_gone" });
}

/** The scope a card carries, without its own fields. */
function grantLimits(payload: ProjectResourceGrantProposalPayload) {
  const { proposal_type: _t, action_id: _a, project_id: _p, resource_kind: _k, resource_id: _r, resource_generation: _g, replaces_grant_id: _rg, replaces_revision: _rr, ...limits } = payload;
  return limits;
}

export interface ProjectResourceRequestCommands {
  continueSourceGoal: typeof continueApprovedGoalSourceRequest;
  sourceRules(db: Queryable, config: ServerConfig): Promise<Pick<SourcePostProcessingService, "createRule" | "updateRule">>;
  monitoring(db: Queryable, config: ServerConfig): Promise<Pick<ProjectMonitoringService, "propose" | "details" | "setPaused">>;
}

export function registerProjectResourceProposalAppliers(
  registry: ProposalApplierRegistry,
  commands: ProjectResourceRequestCommands,
): void {
  registry.register(GRANT_PROPOSAL, async (context) => {
    const payload = ProjectResourceGrantProposalPayloadSchema.parse(context.proposal.payload_json);
    await ownerDecides(context.db, context, payload.project_id);
    const { grantExecutionFor } = await import("./operations.js");
    try {
      const saved = await saveGrant(context.db, {
        spaceId: context.proposal.space_id, ownerUserId: context.userId, proposalId: context.proposal.id,
        draft: { ...grantLimits(payload), projectId: payload.project_id, kind: payload.resource_kind, resourceId: payload.resource_id },
        grantId: payload.replaces_grant_id, expectedRevision: payload.replaces_revision, expectedGeneration: payload.resource_generation,
        execution: (state) => grantExecutionFor(context.db, { spaceId: context.proposal.space_id, ownerUserId: context.userId, projectId: payload.project_id, kind: payload.resource_kind }, state,
          { editing: !!payload.replaces_grant_id }),
      });
      return { result_type: "project_resource_grant", result: { grant_id: saved.grant.id, project_id: payload.project_id, created: saved.created } };
    } catch (error) { throw asOperationRefusal(error); }
  });
  registry.register(GRANT_REVOKE_PROPOSAL, async (context) => {
    const payload = ProjectResourceGrantRevokeProposalPayloadSchema.parse(context.proposal.payload_json);
    await ownerDecides(context.db, context, payload.project_id);
    const { revokeOwnGrant } = await import("./operations.js");
    try {
      // As the card's owner, who must still own the offer; an offer already ended ends nothing more.
      const revoked = await revokeOwnGrant(context.db, context.proposal.space_id, context.userId, payload.project_id, payload.grant_id);
      return { result_type: "project_resource_grant_revoke", result: { ...revoked, project_id: payload.project_id } };
    } catch (error) { throw asOperationRefusal(error); }
  });
  registry.register(REQUEST_PROPOSAL, async (context) => {
    const payload = ProjectResourceRequestProposalPayloadSchema.parse(context.proposal.payload_json);
    await ownerDecides(context.db, context, payload.project_id);
    try {
      return { result_type: "project_resource_request", result: await continueApprovedRequest(context.db, context.config, context.proposal.id, context.proposal.space_id, context.userId, payload, commands) };
    } catch (error) { throw asOperationRefusal(error); }
  });
}

/**
 * The owner approved one request: the original operation runs now, once, after rechecking what must still hold — the
 * requester still an active Project writer, the resource still the owner's, live and at the requested generation.
 * Everything else the request was outside of is what the owner just approved for this one task.
 */
export async function continueApprovedRequest(db: Queryable, config: ServerConfig, proposalId: string, spaceId: string, ownerUserId: string, payload: ProjectResourceRequestProposalPayload, commands: ProjectResourceRequestCommands): Promise<Record<string, unknown>> {
  const already = (await db.query<{ subject_id: string; subject_kind: string }>(`SELECT subject_id,subject_kind FROM project_resource_grant_uses WHERE request_proposal_id=$1`, [proposalId])).rows[0];
  if (!already && payload.resource_kind === "gmail_mailbox") return continueApprovedGmailRequest(db, config, proposalId, spaceId, ownerUserId, payload);
  if (already) return already.subject_kind === "source_goal" ? { goal_id: already.subject_id, project_id: payload.project_id }
    : already.subject_kind === "project_monitoring" ? { monitoring_id: already.subject_id, project_id: payload.project_id }
    : already.subject_kind === "source_processing_rule" ? { rule_id: already.subject_id, project_id: payload.project_id }
    : { digest_id: already.subject_id, project_id: payload.project_id };
  if (!await canWriteProject(db, spaceId, payload.project_id, payload.requested_by_user_id))
    throw new ProjectResourceRefusal(409, "project_resource_requester_unavailable", "The person who asked can no longer edit this Project, so nothing was set up. Decline the request.");
  try { await lockActivePerson(db, spaceId, payload.requested_by_user_id); } catch {
    throw new ProjectResourceRefusal(409, "project_resource_requester_unavailable", "The person who asked is no longer an active member, so nothing was set up. Decline the request.");
  }
  const state = await resourceState(db, { spaceId, projectId: payload.project_id, kind: payload.resource_kind, resourceId: payload.resource_id });
  if (!state || state.ownerUserId !== ownerUserId) throw new ProjectResourceNotFound();
  if (!state.live || state.generation !== payload.resource_generation)
    throw new ProjectResourceRefusal(409, state.reason ?? "resource_changed", `It cannot be set up now: ${resourceReasonText(state.reason ?? "resource_changed")}. Decline it; they can ask again.`);
  const grant: GrantRow | null = payload.grant_id ? await grantById(db, spaceId, payload.grant_id) : null;
  const liveGrant = grant && grant.status === "active" && !grantExpired(grant) && grant.resource_generation === state.generation ? grant : null;
  if (payload.operation.kind === "source_goal.bind") {
    const result = await commands.continueSourceGoal(db, config, proposalId, spaceId, payload, liveGrant);
    await recordGrantEvent(db, { spaceId, projectId: payload.project_id, grantId: liveGrant?.id ?? null, useId: (result.use_id as string | undefined) ?? null, actorUserId: ownerUserId, event: "request_approved", detail: { request_id: proposalId } });
    return result;
  }
  const requester = { spaceId, userId: payload.requested_by_user_id };
  // A monitoring or a rule: the approval is recorded first, naming the offer it is an exception to (null: none was live,
  // so it stands on its own). Setting the task up — now for a rule, at the Project owner's approval for a monitoring —
  // rechecks it there (`approvedSourceWorkRequest`): revoking or expiring that offer meanwhile sets nothing up.
  if (payload.operation.kind === "project_monitoring.propose") {
    await recordGrantEvent(db, { spaceId, projectId: payload.project_id, grantId: liveGrant?.id ?? null, actorUserId: ownerUserId, event: "request_approved", detail: { request_id: proposalId } });
    // Drafted as the requester's own proposal, for the Project owner's own approval of its scope and budget; the use is
    // written (naming this request) when that activation is accepted.
    const drafted = await (await commands.monitoring(db, config)).propose(requester, payload.project_id, payload.operation.input, { approvedResourceRequestId: proposalId, proposalKind: "scope" }) as { monitoring_id?: string | null; proposal?: { id?: unknown } };
    return { monitoring_id: drafted.monitoring_id ?? null, project_id: payload.project_id, proposal_id: drafted.proposal?.id ? String(drafted.proposal.id) : null };
  }
  if (payload.operation.kind === "source_processing_rule.create") {
    await recordGrantEvent(db, { spaceId, projectId: payload.project_id, grantId: liveGrant?.id ?? null, actorUserId: ownerUserId, event: "request_approved", detail: { request_id: proposalId } });
    const rule = await (await commands.sourceRules(db, config)).createRule(requester, payload.operation.source_channel_id, payload.operation.rule, { approvedResourceRequestId: proposalId });
    return { rule_id: "id" in rule ? rule.id : null, project_id: payload.project_id };
  }
  // A change or resume of an existing task: applied once to exactly the version it was asked about, as the requester.
  // The task's own command rechecks that version (a changed monitoring or rule refuses, nothing applied) and, through
  // `approvedSourceWorkRequest`, this approval.
  if (payload.operation.kind === "project_monitoring.details" || payload.operation.kind === "project_monitoring.resume") {
    await recordGrantEvent(db, { spaceId, projectId: payload.project_id, grantId: liveGrant?.id ?? null, actorUserId: ownerUserId, event: "request_approved", detail: { request_id: proposalId } });
    const service = await commands.monitoring(db, config);
    const op = payload.operation;
    if (op.kind === "project_monitoring.details") {
      const changed = await service.details(requester, payload.project_id, { ...op.input, expected_version_id: op.expected_version_id }, { approvedResourceRequestId: proposalId });
      return { monitoring_id: op.monitoring_id, project_id: payload.project_id, version_id: "id" in changed ? changed.id : null };
    }
    const resumed = await service.setPaused(requester, payload.project_id, op.expected_version_id, false, { approvedResourceRequestId: proposalId, requirePaused: true });
    return { monitoring_id: resumed.monitoring_id, project_id: payload.project_id };
  }
  if (payload.operation.kind === "source_processing_rule.update") {
    await recordGrantEvent(db, { spaceId, projectId: payload.project_id, grantId: liveGrant?.id ?? null, actorUserId: ownerUserId, event: "request_approved", detail: { request_id: proposalId } });
    const op = payload.operation;
    await (await commands.sourceRules(db, config)).updateRule(requester, op.source_channel_id, op.rule_id, op.changes, { approvedResourceRequestId: proposalId, expectedConfigSha256: op.expected_config_sha256 });
    return { rule_id: op.rule_id, project_id: payload.project_id };
  }
  throw new ProjectResourceRefusal(409, "project_resource_request_unsupported", "This request cannot be applied. Decline it.");
}

/**
 * A Gmail request the owner approved: rechecked under the creation's locks (`lockApprovedGmailRequest`), then applied once
 * on the basis that check returns — the very offer it was an exception to, or (asked with no offer, or past an expiry the
 * owner approved) the approval alone. Never a revoked or changed offer read as "no offer".
 */
async function continueApprovedGmailRequest(db: Queryable, config: ServerConfig, proposalId: string, spaceId: string, ownerUserId: string, payload: ProjectResourceRequestProposalPayload): Promise<Record<string, unknown>> {
  const { lockApprovedGmailRequest, applyApprovedProjectRuleChange, createGmailUse } = await import("./gmailApplicationUse.js");
  const { grant: basis, execution } = await lockApprovedGmailRequest(db, { proposalId, spaceId, ownerUserId, payload });
  if (payload.operation.kind === "gmail_application_update.change") {
    const changed = await applyApprovedProjectRuleChange(db, { proposalId, spaceId, ownerUserId, projectId: payload.project_id, connectionId: payload.resource_id,
      requesterUserId: payload.requested_by_user_id, liveGrantId: basis?.id ?? null, boardTaskId: payload.board_task_id, operation: payload.operation });
    await recordGrantEvent(db, { spaceId, projectId: payload.project_id, grantId: basis?.id ?? null, actorUserId: ownerUserId, event: "request_approved", detail: { request_id: proposalId } });
    return changed;
  }
  if (payload.operation.kind !== "gmail_application_update.create") throw new ProjectResourceRefusal(409, "project_resource_request_unsupported", "This request cannot be applied. Decline it.");
  const created = await createGmailUse(db, config, {
    spaceId, projectId: payload.project_id, ownerUserId, requesterUserId: payload.requested_by_user_id, connectionId: payload.resource_id, generation: payload.resource_generation,
    grant: basis, execution, operation: payload.operation, boardTaskId: payload.board_task_id, requestProposalId: proposalId,
  });
  await recordGrantEvent(db, { spaceId, projectId: payload.project_id, grantId: basis?.id ?? null, useId: created.useId, actorUserId: ownerUserId, event: "request_approved", detail: { request_id: proposalId } });
  return { digest_id: created.digestId, project_id: payload.project_id };
}
