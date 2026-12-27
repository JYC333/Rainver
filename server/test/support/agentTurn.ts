import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { createPersonalAssistantSession } from "../../src/modules/agents/personalAssistant.js";
import { PgRunToolIdentityRepository } from "../../src/modules/runs/runToolIdentityRepository.js";
import { buildRunToolGrants } from "../../src/modules/systemActions/runToolGrants.js";
import { conversationToolGrantInput, PROJECT_FILE_TOOL_ALLOWANCE } from "../../src/modules/systemActions/scenarioToolAllowance.js";
import { seedConversationMessages, seedRun } from "./domainSeeds.js";
import type { FileWorld } from "./fileWorld.js";
import { runTool } from "./runTool.js";

/** Live turns of an Agent in a file world, whose actions are called as a runtime calls them. */

export type Where = "assistant" | "private" | "room";
export interface Turn {
  id: string; space: string; user: string;
  call(action: string, args: object, key?: string): Promise<{ status: number; data: any; code: string | undefined; body: string }>;
}
/** A live turn: the person's own message, the Run bound to its launch, and its Run tool token. */
export const agentTurns = (of: () => { pool: Pool; world: FileWorld; /** Their own Space, with their personal Assistant. */ home: string; person: string; colleague: string }) => async (
  where: Where, options: { user?: string; text?: string; project?: string; readers?: string[] } = {},
): Promise<Turn> => {
  const { pool: db, world, home, person, colleague } = of(), rows = (sql: string, params: unknown[] = []) => db.query(sql, params);
  const { user = person, text = "Look at my files.", project = world.project } = options, { readers = [user, colleague] } = options;
  const id = randomUUID(), agent = randomUUID(), message = randomUUID();
  const space = where === "assistant" ? home : world.space, held = where === "assistant" ? null : project;
  await seedRun(db, { id, space, owner: user, agent, version: randomUUID() });
  let session: string = randomUUID(), room: string | null = null;
  if (where === "assistant") {
    // One active Assistant per Space: each synthetic turn retires the previous turn's Agent.
    await rows("UPDATE agents SET agent_kind = 'standard' WHERE space_id = $1 AND agent_kind = 'system_assistant' AND project_id IS NULL", [space]);
    await rows("UPDATE agents SET agent_kind = 'system_assistant', project_id = NULL WHERE id = $1", [agent]);
    session = (await createPersonalAssistantSession(db, space, user)).id;
  } else if (where === "room") {
    room = randomUUID();
    await rows("INSERT INTO rooms (id, space_id, project_id, created_by_user_id, title, status, created_at, updated_at, is_mainline) VALUES ($1, $2, $3, $4, 'Room', 'active', now(), now(), false)", [room, space, held, user]);
    for (const reader of readers) {
      await rows("INSERT INTO room_user_members (id, space_id, room_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, $4, 'member', 'active', now(), now())", [randomUUID(), space, room, reader]);
    }
    await rows("INSERT INTO sessions (id, space_id, room_id, project_id, status, created_at, updated_at) VALUES ($1, $2, $3, $4, 'active', now(), now())", [session, space, room, held]);
  } else {
    await rows("INSERT INTO sessions (id, space_id, user_id, agent_id, project_id, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'active', now(), now())", [session, space, user, agent, held]);
  }
  await seedConversationMessages(db, { space, session, messages: [{ id: message, role: "user", userId: user, runId: id, content: text }] });
  const { capabilities_json, scenario_tool_allowance } = conversationToolGrantInput({
    project_id: held, room_id: room, direct_chat: !room, personalAssistant: where === "assistant",
  });
  // The actions a conversation is not offered are granted too, so that the executors' own refusals are what is tested.
  const allowed = [...new Set([...scenario_tool_allowance, ...PROJECT_FILE_TOOL_ALLOWANCE])] as typeof capabilities_json;
  const grants = await buildRunToolGrants(allowed, { allowed_tools: allowed });
  await rows(
    `UPDATE runs SET status = 'running', project_id = $2, session_id = $3, instructed_by_user_id = $4, owner_user_id = $4, visibility = $5,
            trigger_origin = 'manual', parent_run_id = NULL, capabilities_json = $6::jsonb, permission_snapshot_json = $7::jsonb, model_override_json = $8::jsonb WHERE id = $1`,
    [id, held, session, user, room ? "selected_users" : "private", JSON.stringify(allowed), JSON.stringify({ tool_grants: grants, scenario_tool_allowance: allowed }),
      JSON.stringify({ chat_turn: { schema_version: "chat_turn.v1", user_message_id: message }, ...(where === "assistant" ? { wechat_personal_reply: true } : {}) })]);
  if (room) for (const reader of readers.filter((each) => each !== user)) {
    await rows(`INSERT INTO content_access_grants (id, space_id, resource_type, resource_id, grantee_user_id, granted_by_user_id, access_level, created_at, updated_at)
      VALUES ($1, $2, 'run', $3, $4, $5, 'full', now(), now())`, [randomUUID(), space, id, reader, user]);
  }
  const launch = randomUUID();
  await rows("INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, launch_id, created_at, updated_at) VALUES ($1, $2, $3, 1, 'running', $4, now(), now())", [randomUUID(), space, id, launch]);
  const token = await new PgRunToolIdentityRepository(db).issue({ id, space_id: space }, 60_000, null, launch);
  return {
    id, space, user,
    async call(action, args, key) {
      const response = await runTool(world.config, id, token, action, args, key), body = response.json();
      return { status: response.statusCode, data: body.data ?? body.result ?? body, code: body.error?.metadata?.code ?? body.metadata?.code, body: response.body };
    },
  };
};
