import { type Queryable } from "../routeUtils/common.js";

/** Person and conversation a turn's Skill selection is checked for. */
export interface SelectedSkillTurnScope {
  space_id: string;
  project_id: string | null;
  /** Whose bindings govern the selection: the message author. */
  user_id: string | null;
  /** Whose Work Context setup supplies the Project override: the dispatcher (defaults to `user_id`). */
  setup_user_id?: string | null;
  session_id?: string | null;
}

/**
 * The effective Project for each Agent of a conversation in one query: a
 * person's Work Context setup for the direct session or the Room recipient
 * overrides the base Project, as execution control does.
 */
export async function conversationSkillScopes(
  db: Queryable, base: SelectedSkillTurnScope, agentIds: ReadonlyArray<string | null>,
): Promise<Array<{ project_id: string | null; agent_id: string | null }>> {
  const setupUser = base.setup_user_id ?? base.user_id;
  if (!base.session_id || !setupUser) return agentIds.map(agent_id => ({ project_id: base.project_id, agent_id }));
  const rows = (await db.query<{ scope_index: number; project_id: string | null }>(`SELECT target.ordinality::int AS scope_index,
      COALESCE((SELECT setup.project_id FROM work_context_setups setup
        WHERE setup.space_id=$1 AND setup.user_id=$2 AND setup.work_context_scope_id IN (
          SELECT id FROM sessions WHERE space_id=$1 AND id=$3 AND room_id IS NULL
          UNION ALL
          SELECT recipient.id FROM room_conversation_recipients recipient
          JOIN room_agent_members member ON member.id=recipient.room_agent_member_id AND member.space_id=recipient.space_id
          WHERE recipient.space_id=$1 AND recipient.session_id=$3 AND member.agent_id=target.agent_id
        ) ORDER BY setup.version DESC LIMIT 1), $5) AS project_id
    FROM unnest($4::varchar[]) WITH ORDINALITY AS target(agent_id, ordinality)`,
  [base.space_id, setupUser, base.session_id, [...agentIds], base.project_id])).rows;
  const projects = new Map(rows.map(row => [row.scope_index, row.project_id]));
  return agentIds.map((agent_id, index) => ({ project_id: projects.get(index + 1) ?? base.project_id, agent_id }));
}
