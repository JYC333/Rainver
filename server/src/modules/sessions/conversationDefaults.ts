import type { ConversationBackendOption, RoomConversationDefault, SessionOut } from "@rainver/protocol";
import { PgProjectAgentRepository } from "../projects/projectAgents.js";
import type { Queryable } from "../routeUtils/common.js";
import type { ExecutionSessionRow } from "./executionContextRepository.js";
import { reconcileSavedSessionConfig } from "./sessionConfig.js";

/** Room participation is independent of a model override. An unset Room runtime inherits. */
export async function conversationRuntimeDefaults(
  db: Queryable,
  session: ExecutionSessionRow,
  agentIds: string[],
  roomDefaults: RoomConversationDefault[],
) {
  const overrides = roomDefaults.filter(item => item.runtime_profile_id !== null);
  if (!session.project_id) return overrides;
  const inheriting = agentIds.filter(id => !overrides.some(item => item.agent_id === id));
  const projectDefaults = await new PgProjectAgentRepository(db)
    .conversationDefaults(session.space_id, session.project_id, inheriting);
  return [...overrides, ...projectDefaults];
}

/** A direct chat can inherit only a runtime and model its picker can use now. */
export async function directProjectConversationDefault(
  db: Queryable,
  spaceId: string,
  projectId: string,
  agentId: string,
  listOptions: (profileId: string) => Promise<ConversationBackendOption[]>,
) {
  const [saved] = await new PgProjectAgentRepository(db).conversationDefaults(spaceId, projectId, [agentId]);
  if (!saved) return null;
  const option = (await listOptions(saved.runtime_profile_id)).find(candidate =>
    candidate.runtime_profile_id === saved.runtime_profile_id && candidate.usable !== false);
  if (!option) return null;
  const advertised = option.session_config_options ?? [];
  return {
    option,
    session_config: reconcileSavedSessionConfig(saved.session_config, advertised).selections,
  };
}

/** A pre-created direct Session with no turn or runtime pin is still new. */
export async function isDraftDirectConversation(db: Queryable, session: Pick<SessionOut, "space_id" | "id" | "room_id">) {
  if (session.room_id) return false;
  const result = await db.query<{ started: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM runs WHERE space_id = $1 AND session_id = $2)
         OR EXISTS (SELECT 1 FROM session_conversation_backends WHERE space_id = $1 AND session_id = $2)
         OR EXISTS (SELECT 1 FROM conversation_execution_contexts WHERE space_id = $1 AND session_id = $2 AND state = 'initialized')
         AS started`,
    [session.space_id, session.id],
  );
  return result.rows[0]?.started === false;
}
