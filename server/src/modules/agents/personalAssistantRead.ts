import type { Queryable } from "../routeUtils/common.js";
import type { RunRecord } from "../runs/runRepositoryTypes.js";
import { PgSessionRepository } from "../sessions/repository.js";
import { PgAgentRepository } from "./repository.js";

export async function personalAssistantSpace(db: Queryable, userId: string) {
  return (await db.query<{ id: string }>(
    `SELECT s.id FROM spaces s JOIN users u ON u.id=s.created_by_user_id
       JOIN space_memberships m ON m.space_id=s.id AND m.user_id=u.id
      WHERE u.id=$1 AND u.status='active' AND m.status='active' AND s.type='personal'
      ORDER BY s.created_at,s.id LIMIT 1`, [userId],
  )).rows[0]?.id ?? null;
}

export async function isPersonalAssistantWebRun(db: Queryable, run: RunRecord) {
  const userId = run.instructed_by_user_id;
  const override = run.model_override_json as { wechat_personal_reply?: boolean; wechat_reply?: boolean } | null;
  return !!userId && override?.wechat_personal_reply === true && override.wechat_reply !== true
    && run.visibility === "private" && !run.project_id && !!run.session_id
    && run.owner_user_id === userId && await personalAssistantSpace(db, userId) === run.space_id
    && !!await new PgSessionRepository(db).getWechatPersonalSession(run.space_id, userId, run.session_id)
    && (await new PgAgentRepository(db).getSystemAssistantInTransaction(db, run.space_id, null, userId))?.id === run.agent_id;
}
