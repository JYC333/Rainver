import { fallbackCheckSetting } from "../sources/gmail/gmailDigestSchedule.js";
import { dailyCheckText } from "../sources/gmail/gmailCardText.js";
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
import { createHash } from "node:crypto";
import {
  ProjectResourceRequestProposalPayloadSchema, type ProjectResourceRequest,
  type ProjectResourceRequestProposalPayload,
} from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { insertProposalRow } from "../proposals/reviewPackets.js";
import { hidden, OperationRefusal } from "../systemActions/operations/errors.js";
import { EXCEEDED_TEXT, ProjectResourceNotFound, ProjectResourceRefusal, recordGrantEvent } from "./grantAuthority.js";

export const GRANT_PROPOSAL = "project_resource_grant";
/** The owner's card stopping their own offer (`project.resource_grant.propose_revoke`). */
export const GRANT_REVOKE_PROPOSAL = "project_resource_grant_revoke";
export const REQUEST_PROPOSAL = "project_resource_request";
const REQUEST_EXPIRES_MS = 7 * 86_400_000;
const DOMAIN = "projects";
/** Later requests asked with one key are stored under that key's own bounded prefix (`<prefix><n>`), matched exactly. */
const retryKeyPrefix = (key: string) => `request_retry:${createHash("sha256").update(key).digest("hex")}:`;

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
  // A Gmail exception is approved only on the offer as it was asked against (ADR 0040 §5), so it must record that revision.
  if (payload.resource_kind === "gmail_mailbox" && payload.grant_id && payload.grant_revision === undefined)
    throw new Error("A Gmail request naming an offer must record its revision");
  let key = input.key;
  if (key) {
    // A retry of the same ask is that request only while it still waits and freezes exactly this request: the same
    // resource and generation, the same offer at the same revision, the same Project, purpose, Task, operation and
    // reasons. Anything else (decided, expired, a reconnect, a changed offer or operation, a Gmail row without its
    // offer's revision) creates a fresh request for what is asked now.
    const prefix = retryKeyPrefix(key);
    const existing = (await db.query<{ id: string; key: string; reusable: boolean }>(
      `SELECT id,action_idempotency_key AS key,
              (status='pending' AND (expires_at IS NULL OR expires_at>now()) AND payload_json=$6::jsonb) AS reusable
         FROM proposals
        WHERE space_id=$1 AND proposal_type=$2 AND (action_idempotency_key=$3 OR starts_with(action_idempotency_key,$7)) AND owner_user_id=$4
          AND payload_json->>'requested_by_user_id'=$5
        ORDER BY created_at DESC,id`,
      [input.spaceId, REQUEST_PROPOSAL, key, input.ownerUserId, payload.requested_by_user_id, JSON.stringify(payload), prefix])).rows;
    const waiting = existing.find((row) => row.reusable);
    if (waiting) return waiting.id;
    if (existing.length) key = `${prefix}${Math.max(0, ...existing.map((row) => row.key.startsWith(prefix) ? Number(row.key.slice(prefix.length)) || 0 : 0)) + 1}`;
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
      try { timing = `, looking for missed mail ${dailyCheckText(fallbackCheckSetting(op.fallback_check))}`; } catch { timing = ""; }
    }
    title = "Request to use your Gmail mailbox for a Project";
    summary = `${who} asks to set up Gmail application updates on your mailbox for the Project "${projectName}"${timing}, recording ${op.effects.join(", ")}${op.include_sent ? ", also from sent mail" : ""}, with results posted to a conversation of that Project. It is outside what you offered to this Project (${why}). It runs privately on your mailbox with your Agent and model; they see only its structured results and never your mail. Accept to set up this one automation; your offer itself does not change. Declining changes nothing.`;
  } else if (op.kind === "gmail_application_update.change") {
    title = "Request to change a Project's Gmail application updates on your mailbox";
    summary = `${who} asks to change one Gmail application rule of the Project "${projectName}" on your mailbox so that it records ${op.effects.join(", ")}${op.include_sent ? ", also from sent mail" : ", from received mail only"}. It is outside what you offered to this Project (${why}). Approving applies exactly that change to the rule as it is now, once; if the rule was changed meanwhile nothing is applied. It keeps running privately on your mailbox with your Agent and model, and they see only its structured results, never your mail. Until you decide, the rule keeps running as it is; your offer itself does not change. Declining changes nothing.`;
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
  // A frozen Gmail request cannot run on a later connection, nor one naming an offer without its revision, nor once that
  // offer was edited, revoked, regenerated or (unless the expiry is what was asked) expired: approval refuses each
  // (`lockApprovedGmailRequest`). Keep the history without advertising it as actionable.
  const rows = (await db.query<{ id: string; status: string; expired: boolean; owner_user_id: string; payload_json: unknown; created_at: Date; digest_id: string | null; monitoring_id: string | null; rule_id: string | null }>(
    `SELECT p.id,p.status,(p.status='pending' AND (p.expires_at<=now() OR (
              p.payload_json->>'resource_kind'='gmail_mailbox' AND (p.payload_json->>'grant_id' IS NOT NULL AND NOT p.payload_json ? 'grant_revision' OR NOT EXISTS (
                SELECT 1 FROM gmail_connections c WHERE c.space_id=p.space_id AND c.owner_user_id=p.owner_user_id
                  AND c.id=p.payload_json->>'resource_id' AND c.generation::text=p.payload_json->>'resource_generation'
                  AND c.status='active' AND c.agent_read_enabled
              ) OR p.payload_json->>'grant_id' IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM project_resource_grants g WHERE g.space_id=p.space_id AND g.id=p.payload_json->>'grant_id'
                  AND g.owner_user_id=p.owner_user_id AND g.project_id=p.payload_json->>'project_id' AND g.resource_kind='gmail_mailbox'
                  AND g.resource_id=p.payload_json->>'resource_id' AND g.resource_generation::text=p.payload_json->>'resource_generation'
                  AND g.revision::text=p.payload_json->>'grant_revision'
                  AND CASE WHEN p.payload_json->'exceeded' ? 'expired'
                    THEN (g.status='expired' AND g.end_reason='grant_expired') OR (g.status='active' AND g.expires_at IS NOT NULL AND g.expires_at<=now())
                    ELSE g.status='active' AND (g.expires_at IS NULL OR g.expires_at>now()) END
              ))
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
