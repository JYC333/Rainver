import {randomUUID} from "node:crypto";
import {lockActivePeople} from "../access/activePerson.js";
import type {ProposalApplierRegistry} from "../proposals/applierRegistry.js";
import {projectMemberMailboxRequestSchema} from "../proposals/payloadSchemas.js";
import {insertProposalRow} from "../proposals/reviewPackets.js";
import type {Queryable} from "../routeUtils/common.js";
import {hidden, OperationError} from "../systemActions/operations/errors.js";
import {lockProjectAudienceForChange, projectReaderIds} from "./access.js";
import {PgProjectRepository} from "./repository.js";

const type = "project_member_mailbox_approval";
type Request = ReturnType<typeof projectMemberMailboxRequestSchema.parse>;
type Card = {owner_user_id: string; status: string};

async function requiredOwners(db: Queryable, spaceId: string, input: Omit<Request, "request_id">): Promise<string[]> {
  const readers = await projectReaderIds(db, spaceId, input.project_id);
  if (readers.includes(input.user_id)) return [];
  return (await db.query<{owner_user_id: string}>(
    `SELECT DISTINCT d.owner_user_id
       FROM gmail_read_delegations d JOIN gmail_connections c ON c.id=d.gmail_connection_id
      WHERE d.space_id=$1 AND d.project_id=$2 AND d.grantee_user_id IS NULL AND d.status='active'
        AND c.status='active' AND c.agent_read_enabled AND c.generation=d.connection_generation
        AND d.owner_user_id <> $3 AND d.owner_user_id=ANY($4::varchar[])
      ORDER BY d.owner_user_id`,
    [spaceId, input.project_id, input.requester_id, readers])).rows.map(row => row.owner_user_id);
}

async function requestCards(db: Queryable, spaceId: string, request: Request): Promise<Card[]> {
  return (await db.query<Card>(
    `SELECT owner_user_id,status FROM proposals
      WHERE space_id=$1 AND proposal_type=$2 AND payload_json=$3::jsonb`,
    [spaceId, type, JSON.stringify(request)])).rows;
}

/** Called under the Project audience write lock. When applying a card, missing approvals never create new cards. */
export async function projectMemberMailboxApproval(
  db: Queryable, spaceId: string, input: Omit<Request, "request_id">, approval?: {requestId: string; ownerId: string},
): Promise<string | null> {
  const owners = await requiredOwners(db, spaceId, input);
  if (approval) {
    const request = {...input, request_id: approval.requestId};
    const cards = await requestCards(db, spaceId, request);
    if (cards.some(card => card.status === "rejected") || owners.some(owner => !cards.some(card => card.owner_user_id === owner)))
      throw new OperationError("operation_conflict", 409, false, "projects");
    return owners.every(owner => owner === approval.ownerId || cards.some(card => card.owner_user_id === owner && card.status === "accepted")) ? null : request.request_id;
  }
  if (!owners.length) return null;
  const previous = (await db.query<{request_id: string}>(
    `SELECT DISTINCT payload_json->>'request_id' AS request_id FROM proposals
      WHERE space_id=$1 AND proposal_type=$2 AND status='pending'
        AND payload_json @> $3::jsonb`, [spaceId, type, JSON.stringify(input)])).rows;
  for (const {request_id} of previous) {
    const cards = await requestCards(db, spaceId, {...input, request_id});
    if (!cards.some(card => card.status === "rejected") && owners.every(owner => cards.some(card => card.owner_user_id === owner))) return request_id;
  }
  const request = {...input, request_id: randomUUID()};
  const project = (await db.query<{name: string}>(`SELECT name FROM projects WHERE space_id=$1 AND id=$2`, [spaceId, input.project_id])).rows[0]!;
  const person = (await db.query<{display_name: string; email: string | null}>(`SELECT display_name,email FROM users WHERE id=$1`, [input.user_id])).rows[0]!;
  const explanation = `The Project administrator requested to add ${person.display_name}${person.email ? ` (${person.email})` : ""} as ${input.role} in ${project.name}. The new member will be able to read Gmail shared with the Project. Membership takes effect after all required mailbox owners approve.`;
  for (const ownerId of owners) {
    await insertProposalRow(db, {
      spaceId, proposalType: type, title: `Approve adding ${person.display_name} to ${project.name}`.slice(0, 256),
      summary: explanation, rationale: explanation,
      payload: request, ownerUserId: ownerId, createdByUserId: input.requester_id, visibility: "private", riskLevel: "high",
    });
  }
  return request.request_id;
}

export function registerProjectMemberMailboxApproval(registry: ProposalApplierRegistry): void {
  registry.register(type, async ({db, proposal, userId, ownerCardDecision}) => {
    if (!ownerCardDecision || proposal.owner_user_id !== userId || proposal.visibility !== "private") throw hidden();
    const request = projectMemberMailboxRequestSchema.parse(proposal.payload_json);
    if (request.requester_id !== proposal.created_by_user_id) throw hidden();
    const spaceId = proposal.space_id;
    await lockProjectAudienceForChange(db, spaceId, request.project_id);
    await lockActivePeople(db, spaceId, [...new Set([request.requester_id, request.user_id, userId])]);
    if ((await projectReaderIds(db, spaceId, request.project_id)).includes(request.user_id)) {
      return {result_type: type, result: {added: false, already_member: true}};
    }
    const result = await new PgProjectRepository(db).addMember(
      {spaceId, userId: request.requester_id}, request.project_id,
      {user_id: request.user_id, role: request.role},
      {requestId: request.request_id, ownerId: userId},
    );
    return {result_type: type, result: {added: result.pending_mailbox_approval !== true}};
  });
}
