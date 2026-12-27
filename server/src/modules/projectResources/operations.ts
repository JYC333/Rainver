import { scheduleControlTurn } from "../monitoringStatus/monitoringAudience.js";
/**
 * Operation-core registrations of Project resource grants (`project.resource_grant.*`, policy `project.resource_grant.manage`)
 * and of a Project writer's Gmail application updates on an offered mailbox
 * (`source.gmail.application_updates.project_create`, policy `source.gmail.application_updates.project_manage`).
 *
 * - **list** (person or Agent): every Project reader reads the Project's offers content-free, their own requests and the
 *   offers' events; the owner also reads the resources they could offer (`include_options`). An Agent reads it only in
 *   the person's own direct turn in a conversation of that Project.
 * - **save / revoke** (person only): the resource's owner. Revoking ends every task set up under the offer at once.
 * - **propose** (Agent only): the owner's own direct turn in a conversation of the Project drafts their card.
 * - **propose_revoke** (Agent only): likewise, the owner's card stopping their own offer; any other person's turn finds
 *   no offer of theirs to stop (another member's offer reads as unknown), so nobody revokes in the owner's name.
 * - **project_create** (person or Agent): a Project writer; within the offer it is created, outside it requested.
 *
 * Lock order of a person's command: the core's actor pin → the Project and the caller's memberships `FOR SHARE`
 * (`canWriteProject` `lockAuthority`) → the owner's person and Gmail mutex → the resource → the grant. An Agent turn
 * already holds its Run, so it checks the Project unlocked (the Project comes before the Run).
 */
import {
  PROJECT_RESOURCE_KIND_PURPOSES, ProjectResourceGrantProposalPayloadSchema, ProjectResourceGrantRevokeProposalPayloadSchema, type OperationActor, type ProjectResourceKind, type ProjectResourceOption,
  type RegisteredSystemActionDefinition,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import { lockActivePerson } from "../access/activePerson.js";
import { canReadProject, canWriteProject } from "../projects/access.js";
import { insertProposalRow } from "../proposals/reviewPackets.js";
import { hidden, OperationRefusal } from "../systemActions/operations/errors.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import { endGrant, saveGrant } from "./grants.js";
import { ProjectResourceRefusal, grantById, grantDto, sameLiveGrant, grantUsage, liveGrantOf, normalizeDraft, projectWriterIds, resourceReasonText, resourceState, type GrantRow, type ResourceState } from "./grantAuthority.js";
import { GRANT_PROPOSAL, GRANT_REVOKE_PROPOSAL, asOperationRefusal, listResourceRequests } from "./requests.js";

const DOMAIN = "projects";
type Input = Record<string, unknown> & { project_id?: string };

/**
 * What an offer runs its tasks with: Gmail — the Agent the owner names (`agentId`, with the model it runs now), else on a
 * new offer the owner's default Agent and model for application updates now. An edit naming none keeps what it has (null:
 * unchanged), so editing an offer's other limits never moves its rules to another Agent or model.
 */
export async function grantExecutionFor(db: Queryable, scope: { spaceId: string; ownerUserId: string; projectId: string; kind: ProjectResourceKind },
  _state: ResourceState, choice: { agentId?: string | null; editing?: boolean } = {}): Promise<Record<string, unknown> | null> {
  if (scope.kind !== "gmail_mailbox") return null;
  if (choice.agentId) {
    const chosen = (await gmailExecutionChoices(db, scope)).find((entry) => entry.agent_id === choice.agentId);
    if (!chosen) throw new ProjectResourceRefusal(409, "gmail_digest_execution_unavailable", "That Agent cannot run application updates on your mailbox in your private conversation of this Project now. Choose another one.");
    return chosen.execution as unknown as Record<string, unknown>;
  }
  if (choice.editing) return null;
  const { defaultGrantedExecution } = await import("../sources/gmail/gmailGrantedApplicationUpdates.js");
  const execution = await defaultGrantedExecution(db, scope);
  if (!execution) throw new ProjectResourceRefusal(409, "gmail_digest_execution_unavailable", "None of this Project's Agents can run application updates on your mailbox in your private conversation of the Project now. Add or enable one, then offer it again.");
  return execution as unknown as Record<string, unknown>;
}

/** The owner's Agents that can run application updates on their mailbox in this Project now, each with the model it would run. */
async function gmailExecutionChoices(db: Queryable, scope: { spaceId: string; ownerUserId: string; projectId: string }) {
  const { applicationExecutionConfigurations } = await import("../sources/gmail/gmailApplicationExecution.js");
  const listed = await applicationExecutionConfigurations(db, { ...scope, draftingSessionId: null });
  const choices: { agent_id: string; label: string; execution: { agent_id: string; runtime_binding: Record<string, unknown> } }[] = [];
  for (const entry of listed.configurations) {
    const binding = entry.configuration.available ? entry.bindings.values().next().value : undefined;
    if (!binding || choices.some((choice) => choice.agent_id === entry.configuration.agent_id)) continue;
    const { sent_from: _s, project_contacts: _c, correspondence_progress: _p, ...rest } = binding;
    choices.push({ agent_id: entry.configuration.agent_id, label: `${binding.agent_name ?? entry.configuration.agent_name} · ${binding.model_label ?? ""}`.slice(0, 400),
      execution: { agent_id: entry.configuration.agent_id, runtime_binding: { ...rest, conversation_launch: true } } });
  }
  return choices;
}

/**
 * The person's own direct turn in a conversation of a Project they read (private, or one every reader of which reads
 * the Project): the Agent half of these tools. Refuses another Project's id with the hidden 404.
 */
async function agentTurn(db: Queryable, actor: OperationActor, projectId?: string): Promise<{ person: string; projectId: string; sessionId: string | null }> {
  let turn;
  try { turn = await scheduleControlTurn(db, actor); } catch (error) {
    if (error instanceof OperationRefusal) throw new OperationRefusal(409, DOMAIN, "Only the person's own turn in a conversation of this Project can use the Project's offered resources.", { code: "project_resource_own_turn_required" });
    throw error;
  }
  if (!turn.projectId || (projectId && projectId !== turn.projectId)) throw hidden();
  const run = (await db.query<{ session_id: string | null }>(`SELECT session_id FROM runs WHERE id=$1 AND space_id=$2`, [actor.run_id, actor.space_id])).rows[0];
  return { person: turn.person, projectId: turn.projectId, sessionId: run?.session_id ?? null };
}

/**
 * The read-only half: the person's own direct turn (no delegation, continuation or schedule in its lineage) whose
 * conversation is of this Project, which they read. A query takes no person lock (`schedule.request_status` likewise).
 */
async function agentReadTurn(db: Queryable, actor: OperationActor, projectId: string): Promise<void> {
  if (actor.principal.kind !== "agent" || !actor.run_id || !actor.on_behalf_of_user_id) throw hidden();
  const { assertDirectInstructionActor } = await import("../systemActions/operations/actor.js");
  await assertDirectInstructionActor(db, actor);
  // The Agent sees Project Gmail availability. Check both the Room roster and Run grantees.
  const { gmailDigestConversationAdmits } = await import("../sources/gmail/gmailDigestRunAdmission.js");
  const run = (await db.query<{ session_id: string | null }>(
    "SELECT session_id FROM runs WHERE id=$1 AND space_id=$2", [actor.run_id, actor.space_id])).rows[0];
  if (!run?.session_id || !await gmailDigestConversationAdmits(db, {
    spaceId: actor.space_id, ownerUserId: actor.on_behalf_of_user_id, projectId, sessionId: run.session_id, runId: actor.run_id,
  })) throw hidden();
}

const isAgent = (actor: OperationActor) => actor.principal.kind === "agent";
const personOf = (actor: OperationActor) => actor.on_behalf_of_user_id!;

async function options(db: Queryable, spaceId: string, projectId: string, userId: string): Promise<ProjectResourceOption[]> {
  const listed: ProjectResourceOption[] = [];
  const candidates = [
    ...(await db.query<{ id: string }>(`SELECT id FROM gmail_connections WHERE space_id=$1 AND owner_user_id=$2 AND status<>'disconnected' ORDER BY connected_at,id LIMIT 5`, [spaceId, userId])).rows
      .map((row) => ({ kind: "gmail_mailbox" as const, id: row.id })),
    ...(await db.query<{ id: string }>(`SELECT id FROM source_connections WHERE space_id=$1 AND owner_user_id=$2 AND project_id=$3 AND deleted_at IS NULL ORDER BY created_at,id LIMIT 50`, [spaceId, userId, projectId])).rows
      .map((row) => ({ kind: "source_connection" as const, id: row.id })),
  ];
  for (const candidate of candidates) {
    const state = await resourceState(db, { spaceId, projectId, kind: candidate.kind, resourceId: candidate.id });
    if (!state) continue;
    const live = await liveGrantOf(db, { spaceId, projectId, kind: candidate.kind, resourceId: candidate.id });
    const choices = candidate.kind === "gmail_mailbox" && state.live ? (await gmailExecutionChoices(db, { spaceId, ownerUserId: userId, projectId })).map(({ agent_id, label }) => ({ agent_id, label })) : undefined;
    listed.push({ resource_kind: candidate.kind, resource_id: candidate.id, label: state.label, purposes: [...PROJECT_RESOURCE_KIND_PURPOSES[candidate.kind]],
      available: state.live, reason: state.reason ? resourceReasonText(state.reason) : null, granted_grant_id: live?.id ?? null, channels: state.channels,
      ...(choices ? { execution_choices: choices.slice(0, 50) } : {}) });
  }
  return listed;
}

async function list(db: Queryable, spaceId: string, userId: string, input: { project_id: string; include_options?: boolean; include_ended?: boolean }) {
  const projectId = input.project_id;
  const rows = (await db.query<GrantRow>(`SELECT * FROM project_resource_grants WHERE space_id=$1 AND project_id=$2
      AND (status='active' OR ($3 AND ended_at>now()-interval '30 days')) ORDER BY created_at DESC,id LIMIT 100`, [spaceId, projectId, input.include_ended === true])).rows;
  const grants = [];
  for (const row of rows) grants.push(await grantDto(db, row, userId));
  const events = (await db.query<{ event: string; code: string | null; actor_user_id: string | null; actor_name: string | null; grant_id: string | null; use_id: string | null; created_at: Date }>(
    `SELECT e.event,e.code,e.actor_user_id,u.display_name AS actor_name,e.grant_id,e.use_id,e.created_at FROM project_resource_grant_events e LEFT JOIN users u ON u.id=e.actor_user_id
      WHERE e.space_id=$1 AND e.project_id=$2 AND e.event NOT IN ('run_admitted','request_created','request_approved','request_rejected')
      ORDER BY e.created_at DESC,e.id LIMIT 50`, [spaceId, projectId])).rows
    .map((e) => ({ ...e, actor_name: e.actor_name?.slice(0, 200) ?? null, created_at: new Date(e.created_at).toISOString() }));
  const writers = input.include_options ? await writerNames(db, spaceId, projectId, userId) : [];
  return {
    grants, events, writers, tasks: input.include_options ? await readableProjectTasks(db, spaceId, projectId, userId) : [],
    options: input.include_options ? await options(db, spaceId, projectId, userId) : [],
    requests: await listResourceRequests(db, spaceId, projectId, userId),
    can_write: await canWriteProject(db, spaceId, projectId, userId),
  };
}

/** The Project's board Tasks the caller reads (newest first, bounded), which their offer can be limited to. */
async function readableProjectTasks(db: Queryable, spaceId: string, projectId: string, userId: string): Promise<{ task_id: string; title: string; status: string }[]> {
  const rows = (await db.query<{ id: string; title: string; status: string }>(`SELECT id,title,status FROM tasks WHERE space_id=$1 AND project_id=$2
      ORDER BY created_at DESC,id LIMIT 400`, [spaceId, projectId])).rows;
  const { readableTaskIds } = await import("../tasks/releaseGate.js");
  const readable = await readableTaskIds(db, spaceId, userId, rows.map((row) => row.id), false);
  return rows.filter((row) => readable.has(row.id)).slice(0, 200).map((row) => ({ task_id: row.id, title: row.title.slice(0, 300), status: row.status.slice(0, 32) }));
}

/** The Project's other writers now, with their names (whom the caller's offer can name). */
async function writerNames(db: Queryable, spaceId: string, projectId: string, userId: string): Promise<{ user_id: string; name: string }[]> {
  const ids = await projectWriterIds(db, spaceId, projectId, userId);
  if (!ids.length) return [];
  const rows = (await db.query<{ id: string; display_name: string | null }>(`SELECT id,display_name FROM users WHERE id=ANY($1::varchar[]) ORDER BY display_name,id`, [ids])).rows;
  return rows.map((row) => ({ user_id: row.id, name: (row.display_name ?? "A member").slice(0, 200) }));
}

/** The owner's own resource, or the one of that kind they have here (Gmail: their active mailbox; Source: their only offerable one). */
async function resolveOwnResource(db: Queryable, spaceId: string, userId: string, projectId: string, kind: ProjectResourceKind, resourceId?: string): Promise<{ id: string; state: ResourceState }> {
  const ids = resourceId ? [resourceId] : kind === "gmail_mailbox"
    ? (await db.query<{ id: string }>(`SELECT id FROM gmail_connections WHERE space_id=$1 AND owner_user_id=$2 AND status='active' ORDER BY connected_at,id LIMIT 3`, [spaceId, userId])).rows.map((r) => r.id)
    : (await db.query<{ id: string }>(`SELECT id FROM source_connections WHERE space_id=$1 AND owner_user_id=$2 AND project_id=$3 AND deleted_at IS NULL AND status='active'
        AND visibility='space_shared' AND access_level='full' AND credential_id IS NULL ORDER BY created_at,id LIMIT 3`, [spaceId, userId, projectId])).rows.map((r) => r.id);
  if (ids.length !== 1) {
    throw new ProjectResourceRefusal(409, ids.length ? "project_resource_ambiguous" : "project_resource_none",
      ids.length ? "The person has more than one such resource: name it (resource_id; the person sees theirs in the Project settings)." : kind === "gmail_mailbox"
        ? "The person has no connected Gmail mailbox: they connect one under Connectors → Gmail first." : "The person has no Source of this Project that can be offered (shared with the Space at full access, without a credential).");
  }
  const state = await resourceState(db, { spaceId, projectId, kind, resourceId: ids[0]! });
  if (!state || state.ownerUserId !== userId) throw hidden();
  return { id: ids[0]!, state };
}

async function propose(db: Queryable, actor: OperationActor, raw: Input & { resource_kind: ProjectResourceKind; resource_id?: string }, key: string | null) {
  const turn = await agentTurn(db, actor);
  const spaceId = actor.space_id;
  if (key) {
    const existing = (await db.query<{ id: string }>(`SELECT id FROM proposals WHERE space_id=$1 AND created_by_run_id=$2 AND proposal_type=$3 AND action_idempotency_key=$4`,
      [spaceId, actor.run_id, GRANT_PROPOSAL, key])).rows[0];
    if (existing) return { ok: true as const, state: "pending" as const, proposal_id: existing.id, explanation: PENDING };
  }
  const { resource_kind: kind, resource_id: _r, ...limits } = raw;
  const resource = await resolveOwnResource(db, spaceId, turn.person, turn.projectId, kind, raw.resource_id);
  if (!resource.state.live) throw new ProjectResourceRefusal(409, resource.state.reason ?? "resource_changed", `It cannot be offered now: ${resourceReasonText(resource.state.reason ?? "resource_changed")}.`);
  const draft = { ...(limits as object), projectId: turn.projectId, kind, resourceId: resource.id } as Parameters<typeof normalizeDraft>[3];
  const scope = await normalizeDraft(db, spaceId, turn.person, draft, resource.state.channels);
  const live = await liveGrantOf(db, { spaceId, projectId: turn.projectId, kind, resourceId: resource.id });
  if (live && sameLiveGrant(live, resource.state.generation, scope))
    return { ok: true as const, state: "already_granted" as const, proposal_id: null, explanation: "It is already offered to this Project with exactly that scope; nothing needs confirming." };
  const payload = ProjectResourceGrantProposalPayloadSchema.parse({
    proposal_type: GRANT_PROPOSAL, action_id: "project.resource_grant.propose", project_id: turn.projectId, resource_kind: kind, resource_id: resource.id,
    resource_generation: resource.state.generation, replaces_grant_id: live?.id ?? null, replaces_revision: live?.revision ?? null,
    purposes: scope.purposes, member_scope: scope.member_scope, ...(scope.member_scope === "selected" ? { member_user_ids: scope.member_user_ids } : {}),
    task_ids: scope.task_ids, read_scope: scope.read_scope, outputs: scope.outputs, max_tasks: scope.max_tasks, max_runs_per_day: scope.max_runs_per_day, expires_at: scope.expires_at,
  });
  const who = scope.member_scope === "future" ? "every person who can edit the Project, now and later" : scope.member_scope === "current"
    ? `the ${scope.member_user_ids!.length} people who can edit the Project now (not people who join later)` : `${scope.member_user_ids!.length} named Project writers`;
  const limitsText = [scope.task_ids ? `only for ${scope.task_ids.length} Project Task(s)` : null, scope.outputs ? `recording only ${scope.outputs.join(", ")}` : null,
    scope.read_scope.mail === "inbox" ? "inbox mail only" : null, scope.read_scope.source_channel_ids ? `${scope.read_scope.source_channel_ids.length} collection(s) only` : null,
    scope.max_tasks ? `at most ${scope.max_tasks} tasks` : null, scope.max_runs_per_day ? `at most ${scope.max_runs_per_day} runs a day` : null,
    scope.expires_at ? `until ${scope.expires_at}` : null].filter(Boolean).join(", ");
  const summary = `${live ? "Change your offer of" : "Offer"} ${resource.state.label} to this Project for ${kind === "gmail_mailbox" ? "Gmail application updates" : "Project topics"}, covering ${who}${limitsText ? `; ${limitsText}` : ""}. Within it they set up tasks on it without asking you each time; ${kind === "gmail_mailbox" ? "every task runs privately on your mailbox with your Agent and model, and they see only its structured results, never your mail" : "its collected items are already the Project's"}. Anything beyond it comes to you to review. You can change or revoke it any time under Shared resources in the Project menu; revoking stops every task at once.`;
  const proposal = await insertProposalRow(db, {
    spaceId, proposalType: GRANT_PROPOSAL, title: live ? "Change what your resource offer to this Project covers" : "Offer your resource to this Project",
    summary: summary.slice(0, 2000), rationale: "Drafted from the person's own request in a conversation of the Project; only they see and accept it.",
    payload: payload as Record<string, unknown>, createdByUserId: null, createdByAgentId: actor.agent_id, createdByRunId: actor.run_id, ownerUserId: turn.person,
    visibility: "private", riskLevel: "high", projectId: null, actionIdempotencyKey: key, expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  });
  return { ok: true as const, state: "pending" as const, proposal_id: proposal.id, explanation: PENDING };
}

const PENDING = "Nothing is offered yet. Under your reply only the person sees a card with exactly this scope; it applies once they accept it there, and declining changes nothing. Tell them to look at it; do not say it is done.";

/** The owner revokes their offer: every task under it ends now (their consents too, so a run in flight reads nothing more). */
async function revoke(db: Queryable, actor: OperationActor, input: { project_id: string; grant_id: string }) {
  return revokeOwnGrant(db, actor.space_id, personOf(actor), input.project_id, input.grant_id);
}

/**
 * Revoking as `userId`, who must be the offer's owner (anyone else: unknown). Also the owner's accepted revoke card
 * (`requests.ts`). A repeat of an ended offer ends nothing more.
 */
export async function revokeOwnGrant(db: Queryable, spaceId: string, userId: string, projectId: string, grantId: string) {
  const head = await grantById(db, spaceId, grantId);
  if (!head || head.project_id !== projectId || head.owner_user_id !== userId) throw hidden();
  // The owner's mutex before the grant: a run start holds it before its task's row, so neither waits on the other.
  try { await lockActivePerson(db, spaceId, userId); } catch { throw hidden(); }
  if (head.resource_kind === "gmail_mailbox") {
    const { lockGmailOwner } = await import("../sources/gmail/gmailOwnerLock.js");
    await lockGmailOwner(db, { spaceId, userId });
  }
  const grant = (await grantById(db, spaceId, grantId, "update"))!;
  if (grant.status !== "active") return { grant_id: grant.id, status: grant.status, tasks_ended: 0 };
  const ended = await endGrant(db, grant, "revoked", "owner_revoked", userId);
  return { grant_id: grant.id, status: "revoked" as const, tasks_ended: ended };
}

const REVOKE_PENDING = "Nothing is stopped yet. Under your reply only the person sees a card to stop offering it; once they accept it there, every task other members set up on it ends. Declining changes nothing. Do not say it is done.";

/** The owner's card stopping one of their own offers to this Project, drafted in their own turn. */
async function proposeRevoke(db: Queryable, actor: OperationActor, raw: { grant_id?: string; resource_kind?: ProjectResourceKind }, key: string | null) {
  const turn = await agentTurn(db, actor);
  const spaceId = actor.space_id;
  if (key) {
    const existing = (await db.query<{ id: string }>(`SELECT id FROM proposals WHERE space_id=$1 AND created_by_run_id=$2 AND proposal_type=$3 AND action_idempotency_key=$4`,
      [spaceId, actor.run_id, GRANT_REVOKE_PROPOSAL, key])).rows[0];
    if (existing) return { ok: true as const, state: "pending" as const, proposal_id: existing.id, explanation: REVOKE_PENDING };
  }
  // Only the person's own live offers here: an id of anyone else's (or of another Project) is unknown, never named.
  const own = (await db.query<GrantRow>(`SELECT * FROM project_resource_grants WHERE space_id=$1 AND project_id=$2 AND owner_user_id=$3 AND status='active'
      AND ($4::varchar IS NULL OR id=$4) AND ($5::varchar IS NULL OR resource_kind=$5) ORDER BY created_at,id LIMIT 3`,
    [spaceId, turn.projectId, turn.person, raw.grant_id ?? null, raw.resource_kind ?? null])).rows;
  if (raw.grant_id && !own.length) {
    const ended = (await db.query(`SELECT 1 FROM project_resource_grants WHERE id=$1 AND space_id=$2 AND project_id=$3 AND owner_user_id=$4`, [raw.grant_id, spaceId, turn.projectId, turn.person])).rows[0];
    if (!ended) throw hidden();
  }
  if (!own.length) return { ok: true as const, state: "not_granted" as const, proposal_id: null, explanation: "The person offers no such resource to this Project now; nothing needs stopping. Another member's offer can be stopped only by that member." };
  if (own.length > 1) throw new ProjectResourceRefusal(409, "project_resource_ambiguous", "The person offers more than one resource here: name it (grant_id from project.resource_grant.list, one marked mine).");
  const grant = own[0]!;
  const state = await resourceState(db, { spaceId, projectId: turn.projectId, kind: grant.resource_kind, resourceId: grant.resource_id });
  const { tasks } = await grantUsage(db, grant.id);
  const payload = ProjectResourceGrantRevokeProposalPayloadSchema.parse({
    proposal_type: GRANT_REVOKE_PROPOSAL, action_id: "project.resource_grant.propose_revoke", project_id: turn.projectId, grant_id: grant.id, resource_kind: grant.resource_kind,
  });
  const summary = `Stop offering ${state?.label ?? "your resource"} to this Project. ${tasks ? `The ${tasks} task(s) other members set up on it end now and read nothing more` : "No task uses it now"}; what they already produced stays. You can offer it again later.`;
  const proposal = await insertProposalRow(db, {
    spaceId, proposalType: GRANT_REVOKE_PROPOSAL, title: "Stop offering your resource to this Project",
    summary: summary.slice(0, 2000), rationale: "Drafted from the person's own request in a conversation of the Project; only they see and accept it.",
    payload: payload as Record<string, unknown>, createdByUserId: null, createdByAgentId: actor.agent_id, createdByRunId: actor.run_id, ownerUserId: turn.person,
    visibility: "private", riskLevel: "high", projectId: null, actionIdempotencyKey: key, expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  });
  return { ok: true as const, state: "pending" as const, proposal_id: proposal.id, explanation: REVOKE_PENDING };
}

export function projectResourceRegistrations(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>, config: ServerConfig): OperationRegistration[] {
  const projectScope = async (_db: Queryable, raw: unknown) => {
    const projectId = (raw as Input).project_id!;
    return { authority: `project:${projectId}`, targets: { project_id: projectId }, resourceType: "project", resourceId: projectId };
  };
  const runScope = async (_db: Queryable, _raw: unknown, actor: OperationActor) => ({
    authority: `space:${actor.space_id}:run:${actor.run_id ?? "none"}`, targets: {}, resourceType: "run", resourceId: actor.run_id,
  });
  const readsProject = async (db: Queryable, raw: unknown, actor: OperationActor) => {
    const projectId = (raw as Input).project_id!;
    if (isAgent(actor)) { await agentTurn(db, actor, projectId); return; }
    if (actor.principal.kind !== "user" || !await canReadProject(db, actor.space_id, projectId, personOf(actor))) throw hidden();
  };
  const readsResult = async (db: Queryable, raw: unknown, actor: OperationActor) => {
    const projectId = (raw as { project_id?: string; grant?: { project_id: string } }).project_id ?? (raw as { grant?: { project_id: string } }).grant?.project_id;
    if (!projectId || !await canReadProject(db, actor.space_id, projectId, personOf(actor))) throw hidden();
  };
  const classifyError = (error: unknown) => {
    const mapped = asOperationRefusal(error);
    return mapped instanceof OperationRefusal ? mapped : undefined;
  };
  const run = <T>(work: () => Promise<T>) => work().catch((error) => { throw asOperationRefusal(error); });
  return [
    {
      definition: definitions.get("project.resource_grant.list")!,
      readKind: "metadata",
      resolve: projectScope,
      async authorize(db, raw, actor) {
        const projectId = (raw as Input).project_id!;
        if (isAgent(actor)) { await agentReadTurn(db, actor, projectId); return; }
        if (actor.principal.kind !== "user" || !await canReadProject(db, actor.space_id, projectId, personOf(actor))) throw hidden();
      },
      classifyError,
      async execute(db, raw, actor) {
        const input = raw as { project_id: string; include_options?: boolean; include_ended?: boolean };
        const result = await run(() => list(db, actor.space_id, personOf(actor), { ...input, include_options: input.include_options === true && !isAgent(actor) }));
        if (!isAgent(actor)) return result;
        const { projectGmailContext } = await import("../sources/gmail/gmailProjectApplicationUpdates.js");
        const context = await projectGmailContext(db, { spaceId: actor.space_id, projectId: input.project_id, userId: personOf(actor) });
        const pending = result.requests.some((request) => request.resource_kind === "gmail_mailbox" && request.status === "pending" && !request.to_me);
        const next_step = [
          "Only a matching pending request awaits approval. Superseded means withdrawn or replaced, not a missed deadline.",
          config.gmailPush ? "Check monitoring.status.list before claiming real-time delivery." : "Gmail push is not configured. A daily check does not trigger on arrival. Report scheduled delivery only.",
          context.delegated_read ? "Shared Gmail reading is available. Use source.gmail.delegated.read for authorized backfill. Do not ask to connect personal Gmail." : "",
          context.shared_updates ? "Inspect monitoring.status.list before creating anything. Use schedule.update for an existing shared rule." : "",
          pending ? "Check the pending request before asking again." : "",
          !result.can_write ? "Only Project editors can manage updates." : context.has_offer
            ? "For new shared updates on another member's mailbox check can_use and scope. Use source.gmail.application_updates.project_create with fallback_check for daily checks alongside new mail."
            : "A new rule on another member's mailbox needs their one-time permission under Connectors → Gmail → Manage Project access → Automatic application updates or Project → Shared resources. Reading alone cannot authorize it. No offer does not imply a disconnected mailbox.",
        ].filter(Boolean).join(" ");
        return { ...result, grants: result.grants.map((grant) => grant.resource_kind === "gmail_mailbox" ? { ...grant, resource_label: "Gmail mailbox" } : grant),
          project_gmail: { project_id: input.project_id, ...context, push_configured: config.gmailPush !== null, next_step } };
      },
    },
    {
      definition: definitions.get("project.resource_grant.save")!,
      resolve: projectScope,
      authorize: readsProject,
      authorizeResult: readsResult,
      classifyError,
      async execute(db, raw, actor) {
        const input = raw as Input & { resource_kind: ProjectResourceKind; resource_id: string; grant_id?: string; expected_revision?: number };
        const userId = personOf(actor);
        return run(async () => {
          const { project_id, resource_kind, resource_id, grant_id, expected_revision, execution_agent_id, ...limits } = input as typeof input & { execution_agent_id?: string };
          const saved = await saveGrant(db, {
            spaceId: actor.space_id, ownerUserId: userId, grantId: grant_id ?? null, expectedRevision: expected_revision ?? null,
            draft: { ...(limits as object), projectId: project_id!, kind: resource_kind, resourceId: resource_id } as Parameters<typeof saveGrant>[1]["draft"],
            execution: (state) => grantExecutionFor(db, { spaceId: actor.space_id, ownerUserId: userId, projectId: project_id!, kind: resource_kind }, state,
              { agentId: execution_agent_id ?? null, editing: !!grant_id }),
          });
          return { grant: await grantDto(db, saved.grant, userId), created: saved.created };
        });
      },
    },
    {
      definition: definitions.get("project.resource_grant.revoke")!,
      resolve: projectScope,
      authorize: readsProject,
      classifyError,
      async execute(db, raw, actor) { return run(() => revoke(db, actor, raw as { project_id: string; grant_id: string })); },
      // A replay of the owner's revocation, to that owner only.
      async authorizeResult(db, raw, actor) {
        const grant = await grantById(db, actor.space_id, (raw as { grant_id: string }).grant_id);
        if (!grant || grant.owner_user_id !== personOf(actor)) throw hidden();
      },
    },
    {
      definition: definitions.get("project.resource_grant.propose")!,
      resolve: runScope,
      async authorize(db, _raw, actor) { await agentTurn(db, actor); },
      classifyError,
      async execute(db, raw, actor, invocation) {
        return run(() => propose(db, actor, raw as Input & { resource_kind: ProjectResourceKind }, invocation?.idempotencyKey ?? null));
      },
    },
    {
      definition: definitions.get("project.resource_grant.propose_revoke")!,
      resolve: runScope,
      async authorize(db, _raw, actor) { await agentTurn(db, actor); },
      classifyError,
      async execute(db, raw, actor, invocation) {
        return run(() => proposeRevoke(db, actor, raw as { grant_id?: string; resource_kind?: ProjectResourceKind }, invocation?.idempotencyKey ?? null));
      },
    },
    {
      definition: definitions.get("source.gmail.application_updates.project_create")!,
      resolve: projectScope,
      authorize: readsProject,
      authorizeResult: readsResult,
      classifyError,
      async execute(db, raw, actor, invocation) {
        const input = raw as Parameters<typeof import("./gmailApplicationUse.js").projectCreateApplicationUpdate>[3];
        const agent = isAgent(actor) ? await agentTurn(db, actor, input.project_id) : null;
        const { projectCreateApplicationUpdate } = await import("./gmailApplicationUse.js");
        return run(() => projectCreateApplicationUpdate(db, config, {
          spaceId: actor.space_id, userId: personOf(actor), runId: agent ? actor.run_id ?? null : null, agentId: agent ? actor.agent_id ?? null : null, sessionId: agent?.sessionId ?? null,
        }, input, { lockAuthority: !agent, key: invocation?.idempotencyKey ?? null }));
      },
    },
    {
      definition: definitions.get("source.gmail.application_updates.project_change")!,
      resolve: projectScope,
      authorize: readsProject,
      authorizeResult: readsResult,
      classifyError,
      async execute(db, raw, actor, invocation) {
        const input = raw as Parameters<typeof import("./gmailApplicationUse.js").projectChangeApplicationUpdate>[3];
        const agent = isAgent(actor) ? await agentTurn(db, actor, input.project_id) : null;
        const { projectChangeApplicationUpdate } = await import("./gmailApplicationUse.js");
        return run(() => projectChangeApplicationUpdate(db, config, {
          spaceId: actor.space_id, userId: personOf(actor), runId: agent ? actor.run_id ?? null : null, agentId: agent ? actor.agent_id ?? null : null, sessionId: agent?.sessionId ?? null,
        }, input, { lockAuthority: !agent, key: invocation?.idempotencyKey ?? null }));
      },
    },
  ];
}
