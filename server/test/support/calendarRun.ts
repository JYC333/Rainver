import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { AgentRunRecord } from "../../src/modules/runs/repository.js";
import { buildRunToolGrants } from "../../src/modules/systemActions/runToolGrants.js";
import { conversationToolGrantInput } from "../../src/modules/systemActions/scenarioToolAllowance.js";
import { seedConversationMessages, seedRoomManager, seedRun } from "./domainSeeds.js";

/** The Agent as one of the Project's (as the product links it when it joins a Project conversation). */
export async function linkProjectAgent(pool: Pool, input: { space: string; project: string; agent: string; user: string }): Promise<void> {
  const { PgProjectAgentRepository } = await import("../../src/modules/projects/projectAgents.js");
  await new PgProjectAgentRepository(pool).upsertActive({ spaceId: input.space, projectId: input.project, agentId: input.agent, userId: input.user });
}

export async function seedCalendarRun(
  pool: Pool,
  { space, instructingUser, agentOwner = instructingUser, existingRun, room }:
  {
    space: string;
    instructingUser: string;
    agentOwner?: string;
    existingRun?: AgentRunRecord;
    room?: { id: string; project: string };
  },
): Promise<AgentRunRecord> {
  const id = randomUUID();
  const agent = existingRun?.agent_id ?? randomUUID();
  const session = randomUUID();
  const message = randomUUID();
  await seedRun(pool, {
    id, space, owner: agentOwner, agent, version: existingRun?.agent_version_id ?? randomUUID(),
    existingAgent: !!existingRun,
  });
  if (room) {
    await seedRoomManager(pool, { space, room: room.id, agent });
    // Seating an Agent in a Project's Room makes it one of the Project's Agents (`rooms/rosterService.ts`).
    await linkProjectAgent(pool, { space, project: room.project, agent, user: instructingUser });
  }
  await pool.query(
    `INSERT INTO sessions (id, space_id, user_id, agent_id, room_id, project_id, status, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'active',now(),now())`,
    [session, space, room ? null : instructingUser, room ? null : agent, room?.id ?? null, room?.project ?? null],
  );
  await seedConversationMessages(pool, { space, session, messages: [{
    id: message, role: "user", userId: instructingUser, runId: id,
    content: "Create an all-day event in the calendar of this Space.",
  }] });
  const { capabilities_json, scenario_tool_allowance } = conversationToolGrantInput({});
  const grants = await buildRunToolGrants(capabilities_json, { allowed_tools: scenario_tool_allowance });
  return (await pool.query<AgentRunRecord>(
    `UPDATE runs SET session_id=$2, instructed_by_user_id=$3, owner_user_id=$3, status='running',
       visibility='private', capabilities_json=$4::jsonb, permission_snapshot_json=$5::jsonb,
       model_override_json=$6::jsonb, project_id=$7
     WHERE id=$1 RETURNING *`,
    [id, session, instructingUser, JSON.stringify(capabilities_json), JSON.stringify({ tool_grants: grants }),
      JSON.stringify({ chat_turn: { schema_version: "chat_turn.v1", user_message_id: message } }), room?.project ?? null],
  )).rows[0]!;
}
