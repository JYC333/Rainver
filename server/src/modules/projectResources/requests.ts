/**
 * The resource owner's two cards (owner-only, private, ADR 0039 §2):
 *
 * - `project_resource_grant`: drafted by `project.resource_grant.propose` in the owner's own turn; accepting it offers the
 *   resource (or changes the live offer it names) exactly as the Project settings save it.
 * - `project_resource_request`: a Project writer's request outside an offer's scope (or with no offer), carrying the
 *   frozen original operation (a Gmail application update, a Project topic's binding, a Project monitoring's draft or
 *   a processing rule). Accepting it rechecks that the requester is still an active Project writer and the
 *   resource still live at the requested generation, then runs that operation once (its use names the request:
 *   `uq_project_resource_grant_uses_request`), as an approval of this one task — it never widens the offer. Declining or
 *   letting it expire runs nothing. The requester reads only its state (`project.resource_grant.list`, `requests`).
 */
import {
  ProjectResourceGrantProposalPayloadSchema, ProjectResourceGrantRevokeProposalPayloadSchema, ProjectResourceRequestProposalPayloadSchema, type ProjectResourceGrantProposalPayload, type ProjectResourceRequest,
  type ProjectResourceRequestProposalPayload,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import { lockActivePerson } from "../access/activePerson.js";
import { canReadProject, canWriteProject } from "../projects/access.js";
import type { ProposalApplierRegistry } from "../proposals/applierRegistry.js";
import { insertProposalRow } from "../proposals/reviewPackets.js";
import { hidden, OperationRefusal } from "../systemActions/operations/errors.js";
import {
  EXCEEDED_TEXT, ProjectResourceNotFound, ProjectResourceRefusal, grantById, grantExpired, recordGrantEvent, resourceReasonText, resourceState, saveGrant, type GrantRow,
} from "./grants.js";

export const GRANT_PROPOSAL = "project_resource_grant";
/** The owner's card stopping their own offer (`project.resource_grant.propose_revoke`). */
export const GRANT_REVOKE_PROPOSAL = "project_resource_grant_revoke";
export const REQUEST_PROPOSAL = "project_resource_request";
const REQUEST_EXPIRES_MS = 7 * 86_400_000;
const DOMAIN = "projects";

/** A refusal of this module as the operation core reports it. */
export function asOperationRefusal(error: unknown): unknown {
  if (error instanceof ProjectResourceNotFound) return hidden();
  if (error instanceof ProjectResourceRefusal) return new OperationRefusal(error.status, DOMAIN, error.detail, { code: error.code });
  return error;
}

async function names(db: Queryable, ids: string[]): Promise<Map<string, string>> {
  const rows = (await db.query<{ id: string; display_name: string | null }>(`SELECT id,display_name FROM users WHERE id=ANY($1::varchar[])`, [ids])).rows;
  return new Map(rows.map((row) => [row.id, (row.display_name ?? "A member").slice(0, 200)]));
}

/** The owner's request card: who asks, for which Project, what exactly, and why it was outside the offer. */
export async function createResourceRequest(db: Queryable, input: {
  spaceId: string; payload: ProjectResourceRequestProposalPayload; ownerUserId: string;
  createdByRunId: string | null; createdByAgentId: string | null; key: string | null;
}): Promise<string> {
  const payload = ProjectResourceRequestProposalPayloadSchema.parse(input.payload);
  let key = input.key;
  if (key) {
    // The same ask while it still waits on the same resource generation is that request; once decided, expired,
    // or superseded by a reconnect/generation change, asking again creates a fresh request for the current generation.
    const existing = (await db.query<{ id: string; waiting: boolean; same_gen: boolean }>(
      `SELECT id,
              (status='pending' AND (expires_at IS NULL OR expires_at>now())) AS waiting,
              ((payload_json->>'resource_generation') = $6) AS same_gen
         FROM proposals
        WHERE space_id=$1 AND proposal_type=$2 AND (action_idempotency_key=$3 OR action_idempotency_key LIKE $3 || '#%') AND owner_user_id=$4
          AND payload_json->>'requested_by_user_id'=$5
        ORDER BY created_at DESC,id`,
      [input.spaceId, REQUEST_PROPOSAL, key, input.ownerUserId, payload.requested_by_user_id, String(payload.resource_generation)])).rows;
    const waiting = existing.find((row) => row.waiting && row.same_gen);
    if (waiting) return waiting.id;
    if (existing.length) key = `${key.slice(0, 200)}#${existing.length}`;
  }
  const people = await names(db, [payload.requested_by_user_id]);
  const project = (await db.query<{ name: string }>(`SELECT name FROM projects WHERE id=$1 AND space_id=$2`, [payload.project_id, input.spaceId])).rows[0];
  const op = payload.operation;
  const projectName = (project?.name ?? "").slice(0, 120);
  const who = people.get(payload.requested_by_user_id) ?? "A member";
  const why = payload.exceeded.map((code) => EXCEEDED_TEXT[code]).join("; ");
  let title: string, summary: string;
  if (op.kind === "gmail_application_update.create") {
    let timing = "";
    if (op.fallback_check) {
      const { dailyCheckText, fallbackCheckSetting } = await import("../sources/gmail/gmailApplicationCatchUp.js");
      try { timing = `, looking for missed mail ${dailyCheckText(fallbackCheckSetting(op.fallback_check))}`; } catch { timing = ""; }
    }
    if (op.rebuilds_digest_id) {
      title = "Request to recover and reschedule your Gmail application updates";
      summary = `${who} asks to recover the ended shared Gmail application updates on your reconnected mailbox for the Project "${projectName}"${timing}, recording ${op.effects.join(", ")}${op.include_sent ? ", also from sent mail" : ""}, with results posted to its original shared conversation. It is outside what you currently offer to this Project (${why}). It creates a replacement automation keeping the old rule's history and runs privately on your mailbox with your Agent and model; they see only its structured results and never your mail. Accept to set up this one replacement automation; your offer itself does not change. Declining changes nothing.`;
    } else {
      title = "Request to use your Gmail mailbox for a Project";
      summary = `${who} asks to set up Gmail application updates on your mailbox for the Project "${projectName}"${timing}, recording ${op.effects.join(", ")}${op.include_sent ? ", also from sent mail" : ""}, with results posted to a conversation of that Project. It is outside what you offered to this Project (${why}). It runs privately on your mailbox with your Agent and model; they see only its structured results and never your mail. Accept to set up this one automation; your offer itself does not change. Declining changes nothing.`;
    }
  } else if (op.kind === "project_monitoring.propose" || op.kind === "source_processing_rule.create" || op.kind === "project_monitoring.details"
    || op.kind === "project_monitoring.resume" || op.kind === "source_processing_rule.update") {
    const source = (await db.query<{ name: string }>(`SELECT name FROM source_connections WHERE id=$1 AND space_id=$2`, [payload.resource_id, input.spaceId])).rows[0];
    const sourceName = (source?.name ?? "").slice(0, 120);
    if (op.kind === "project_monitoring.details" || op.kind === "project_monitoring.resume") {
      const retime = op.kind === "project_monitoring.details";
      title = retime ? "Request to change when a Project monitoring of your Source collects" : "Request to turn a Project monitoring of your Source back on";
      summary = `${who} asks to ${retime ? "change when one Project information monitoring" : "resume one paused Project information monitoring"} of "${projectName}" on your Source "${sourceName}" ${retime ? "collects" : ""}. It is outside what you offered to this Project (${why}). Approving applies exactly that change to that monitoring as it is now, once, and its collections then run as them; if the monitoring changed meanwhile nothing is applied. Its approved scope and limits stay, nothing of yours beyond reading this Source is used, and your offer itself does not change. Declining changes nothing.`;
    } else if (op.kind === "source_processing_rule.update") {
      const actions = Object.entries(((op.changes as Record<string, unknown>).actions_json ?? {}) as Record<string, unknown>).filter(([, on]) => on === true).map(([name]) => name);
      const resume = (op.changes as Record<string, unknown>).status === "active";
      // Which Agent it would run with, never another person's: the one the requester named, the system one, or its own.
      const agent = !Object.hasOwn(op.changes, "agent_id") ? "with its current Agent" : op.changes.agent_id == null ? "with the system Source processing Agent" : "with an Agent of theirs";
      title = "Request to change a processing rule on your Source";
      summary = `${who} asks to ${resume ? "resume and " : ""}change a processing rule of "${projectName}" on your Source "${sourceName}"${actions.length ? `, so that it takes ${actions.join(", ")}` : ""}. It is outside what you offered to this Project (${why}). Approving applies exactly that change to the rule as it is now, once, and it then runs as them ${agent}; if the rule changed meanwhile nothing is applied. Nothing of yours beyond reading this Source is used and your offer itself does not change. Declining changes nothing.`;
    } else if (op.kind === "project_monitoring.propose") {
      title = "Request to use your Source for Project monitoring";
      summary = `${who} asks to set up Project information monitoring of "${projectName}" on your Source "${sourceName}" (one collection). It is outside what you offered to this Project (${why}). Approving lets this one monitoring be drafted as theirs: the Project owner still approves its scope and daily budget, it collects as them on their schedule, and its recommendations are the Project's. Nothing of yours beyond reading this Source is used; your offer itself does not change. Declining changes nothing.`;
    } else {
      const actions = Object.entries((op.rule.actions_json ?? {}) as Record<string, unknown>).filter(([, on]) => on === true).map(([name]) => name);
      title = "Request to use your Source for a processing rule";
      summary = `${who} asks to add a processing rule of "${projectName}" on your Source "${sourceName}"${actions.length ? `, taking ${actions.join(", ")}` : ""}. It is outside what you offered to this Project (${why}). Approving creates this one rule as theirs, run with their own Agent; nothing of yours beyond reading this Source is used and your offer itself does not change. Declining changes nothing.`;
    }
  } else {
    const source = (await db.query<{ name: string }>(`SELECT name FROM source_connections WHERE id=$1 AND space_id=$2`, [payload.resource_id, input.spaceId])).rows[0];
    title = "Request to use your Source for a Project topic";
    summary = `${who} asks to follow a Project topic of "${projectName}" on your Source "${(source?.name ?? "").slice(0, 120)}" (${op.source_channel_ids.length} collection(s)). It is outside what you offered to this Project (${why}). The topic collects with their own Agent, budget and schedule; nothing of yours beyond the Source's binding is used, and its items are already readable in the Project. Accept to let this one topic use it; your offer itself does not change, and you can revoke it later in the Project settings. Declining changes nothing.`;
  }
  const proposal = await insertProposalRow(db, {
    spaceId: input.spaceId, proposalType: REQUEST_PROPOSAL, title, summary: summary.slice(0, 2000),
    rationale: "A Project writer's request beyond your Project resource grant; only you see and decide it.",
    payload: payload as Record<string, unknown>, createdByUserId: input.createdByRunId ? null : payload.requested_by_user_id,
    createdByAgentId: input.createdByAgentId, createdByRunId: input.createdByRunId, ownerUserId: input.ownerUserId,
    visibility: "private", riskLevel: "high", projectId: null, actionIdempotencyKey: key, expiresAt: new Date(Date.now() + REQUEST_EXPIRES_MS).toISOString(),
  });
  await recordGrantEvent(db, { spaceId: input.spaceId, projectId: payload.project_id, grantId: payload.grant_id, actorUserId: payload.requested_by_user_id,
    event: "request_created", code: payload.exceeded[0] ?? null, detail: { request_id: proposal.id, exceeded: payload.exceeded } });
  return proposal.id;
}

/** Requests of this Project the viewer made or that ask them (never another person's), newest first. */
export async function listResourceRequests(db: Queryable, spaceId: string, projectId: string, viewerUserId: string): Promise<ProjectResourceRequest[]> {
  // A frozen Gmail request cannot run on a later connection or replace an already
  // replaced/retired rule. Keep the history without advertising it as actionable.
  const { GMAIL_REAUTH_ENDED_SHARED_SQL } = await import("../sources/gmail/gmailMonitoringHealth.js");
  const rows = (await db.query<{ id: string; status: string; expired: boolean; owner_user_id: string; payload_json: unknown; created_at: Date; digest_id: string | null; monitoring_id: string | null; rule_id: string | null }>(
    `SELECT p.id,p.status,(p.status='pending' AND (p.expires_at<=now() OR (
              p.payload_json->>'resource_kind'='gmail_mailbox' AND NOT EXISTS (
                SELECT 1 FROM gmail_connections c WHERE c.space_id=p.space_id AND c.owner_user_id=p.owner_user_id
                  AND c.id=p.payload_json->>'resource_id' AND c.generation::text=p.payload_json->>'resource_generation'
                  AND c.status='active' AND c.agent_read_enabled
                  AND (p.payload_json#>>'{operation,rebuilds_digest_id}' IS NULL OR EXISTS (
                    SELECT 1 FROM gmail_digests d WHERE d.space_id=p.space_id AND d.owner_user_id=c.owner_user_id
                      AND d.gmail_connection_id=c.id AND d.project_id=$3 AND d.kind='application'
                      AND d.id=p.payload_json#>>'{operation,rebuilds_digest_id}' AND d.notice_session_id IS NOT NULL
                      AND ${GMAIL_REAUTH_ENDED_SHARED_SQL}
                  ))
              )
            ))) AS expired,p.owner_user_id,p.payload_json,p.created_at,
            (SELECT u.subject_id FROM project_resource_grant_uses u WHERE u.request_proposal_id=p.id AND u.subject_kind='gmail_digest') AS digest_id,
            (SELECT u.subject_id FROM project_resource_grant_uses u WHERE u.request_proposal_id=p.id AND u.subject_kind='project_monitoring') AS monitoring_id,
            (SELECT u.subject_id FROM project_resource_grant_uses u WHERE u.request_proposal_id=p.id AND u.subject_kind='source_processing_rule') AS rule_id
       FROM proposals p WHERE p.space_id=$1 AND p.proposal_type=$2 AND p.payload_json->>'project_id'=$3
        AND (p.owner_user_id=$4 OR p.payload_json->>'requested_by_user_id'=$4) AND p.created_at>now()-interval '30 days'
      ORDER BY p.created_at DESC,p.id LIMIT 50`, [spaceId, REQUEST_PROPOSAL, projectId, viewerUserId])).rows;
  const parsed = rows.flatMap((row) => { const payload = ProjectResourceRequestProposalPayloadSchema.safeParse(row.payload_json); return payload.success ? [{ row, payload: payload.data }] : []; });
  const people = await names(db, [...new Set(parsed.flatMap(({ row, payload }) => [row.owner_user_id, payload.requested_by_user_id]))]);
  return parsed.map(({ row, payload }) => ({
    request_id: row.id, resource_kind: payload.resource_kind, owner_user_id: row.owner_user_id, owner_name: people.get(row.owner_user_id) ?? null,
    requested_by_user_id: payload.requested_by_user_id, requester_name: people.get(payload.requested_by_user_id) ?? null, to_me: row.owner_user_id === viewerUserId,
    exceeded: payload.exceeded, created_at: new Date(row.created_at).toISOString(),
    status: row.status === "accepted" ? "approved" : row.status === "rejected" ? "declined" : row.status === "pending" && !row.expired ? "pending" : "expired",
    digest_id: row.status === "accepted" ? row.digest_id : null,
    goal_id: payload.operation.kind === "source_goal.bind" ? payload.operation.goal_id : null,
    monitoring_id: row.status === "accepted" ? row.monitoring_id : null, rule_id: row.status === "accepted" ? row.rule_id : null,
  }));
}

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

export function registerProjectResourceProposalAppliers(registry: ProposalApplierRegistry): void {
  registry.register(GRANT_PROPOSAL, async (context) => {
    const payload = ProjectResourceGrantProposalPayloadSchema.parse(context.proposal.payload_json);
    await ownerDecides(context.db, context, payload.project_id);
    const { grantExecutionFor } = await import("./operations.js");
    try {
      const saved = await saveGrant(context.db, {
        spaceId: context.proposal.space_id, ownerUserId: context.userId, proposalId: context.proposal.id,
        draft: { ...grantLimits(payload), projectId: payload.project_id, kind: payload.resource_kind, resourceId: payload.resource_id },
        grantId: payload.replaces_grant_id, expectedRevision: payload.replaces_revision, expectedGeneration: payload.resource_generation,
        execution: (state) => grantExecutionFor(context.db, { spaceId: context.proposal.space_id, ownerUserId: context.userId, projectId: payload.project_id, kind: payload.resource_kind }, state),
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
      return { result_type: "project_resource_request", result: await continueApprovedRequest(context.db, context.config, context.proposal.id, context.proposal.space_id, context.userId, payload) };
    } catch (error) { throw asOperationRefusal(error); }
  });
}

/**
 * The owner approved one request: the original operation runs now, once, after rechecking what must still hold — the
 * requester still an active Project writer, the resource still the owner's, live and at the requested generation.
 * Everything else the request was outside of is what the owner just approved for this one task.
 */
async function continueApprovedRequest(db: Queryable, config: ServerConfig, proposalId: string, spaceId: string, ownerUserId: string, payload: ProjectResourceRequestProposalPayload): Promise<Record<string, unknown>> {
  const already = (await db.query<{ subject_id: string; subject_kind: string }>(`SELECT subject_id,subject_kind FROM project_resource_grant_uses WHERE request_proposal_id=$1`, [proposalId])).rows[0];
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
    const { continueApprovedGoalSourceRequest } = await import("../sources/goals/grantedSources.js");
    const result = await continueApprovedGoalSourceRequest(db, config, proposalId, spaceId, payload, liveGrant);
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
    const { ProjectMonitoringService } = await import("../projects/monitoring/service.js");
    const drafted = await new ProjectMonitoringService(db, config).propose(requester, payload.project_id, payload.operation.input, { approvedResourceRequestId: proposalId, proposalKind: "scope" }) as { monitoring_id?: string | null; proposal?: { id?: unknown } };
    return { monitoring_id: drafted.monitoring_id ?? null, project_id: payload.project_id, proposal_id: drafted.proposal?.id ? String(drafted.proposal.id) : null };
  }
  if (payload.operation.kind === "source_processing_rule.create") {
    await recordGrantEvent(db, { spaceId, projectId: payload.project_id, grantId: liveGrant?.id ?? null, actorUserId: ownerUserId, event: "request_approved", detail: { request_id: proposalId } });
    const { SourcePostProcessingService } = await import("../sources/postProcessing/service.js");
    const rule = await new SourcePostProcessingService(db, config).createRule(requester, payload.operation.source_channel_id, payload.operation.rule, { approvedResourceRequestId: proposalId });
    return { rule_id: "id" in rule ? rule.id : null, project_id: payload.project_id };
  }
  // A change or resume of an existing task: applied once to exactly the version it was asked about, as the requester.
  // The task's own command rechecks that version (a changed monitoring or rule refuses, nothing applied) and, through
  // `approvedSourceWorkRequest`, this approval.
  if (payload.operation.kind === "project_monitoring.details" || payload.operation.kind === "project_monitoring.resume") {
    await recordGrantEvent(db, { spaceId, projectId: payload.project_id, grantId: liveGrant?.id ?? null, actorUserId: ownerUserId, event: "request_approved", detail: { request_id: proposalId } });
    const { ProjectMonitoringService } = await import("../projects/monitoring/service.js");
    const service = new ProjectMonitoringService(db, config);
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
    const { SourcePostProcessingService } = await import("../sources/postProcessing/service.js");
    const op = payload.operation;
    await new SourcePostProcessingService(db, config).updateRule(requester, op.source_channel_id, op.rule_id, op.changes, { approvedResourceRequestId: proposalId, expectedConfigSha256: op.expected_config_sha256 });
    return { rule_id: op.rule_id, project_id: payload.project_id };
  }
  const { createGmailUse } = await import("./gmailApplicationUse.js");
  const created = await createGmailUse(db, config, {
    spaceId, projectId: payload.project_id, ownerUserId, requesterUserId: payload.requested_by_user_id, connectionId: payload.resource_id, generation: payload.resource_generation,
    grant: liveGrant, operation: payload.operation, boardTaskId: payload.board_task_id, requestProposalId: proposalId,
  });
  await recordGrantEvent(db, { spaceId, projectId: payload.project_id, grantId: liveGrant?.id ?? null, useId: created.useId, actorUserId: ownerUserId, event: "request_approved", detail: { request_id: proposalId } });
  return { digest_id: created.digestId, project_id: payload.project_id };
}
