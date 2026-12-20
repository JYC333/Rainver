import { PERSONAL_CONTEXT_MARKED_SQL } from "../agents/personalModelSources.js";
import type { Queryable } from "../routeUtils/common.js";
import { readRunContextTaint } from "../runs/contextTaint.js";
import { isTerminalRunStatus } from "../runs/orchestrationResults.js";
import { PgRunRepository } from "../runs/repository.js";
import { WECHAT_MODEL_UNAVAILABLE } from "../runs/wechatReplyStatus.js";

export async function readWechatPersonalReply(db: Queryable, spaceId: string, userId: string, runId: string) {
  const runs = new PgRunRepository(db);
  const run = await runs.getVisibleRun(spaceId, userId, runId);
  if (!run?.session_id || run.visibility !== "private" || run.owner_user_id !== userId
    || await runs.ownRunBodyLevel(run, userId) !== "full") return { status: "skipped" } as const;
  const source = (await db.query<{ id: string }>(
    `SELECT id FROM sessions WHERE id=$1 AND space_id=$2 AND user_id=$3 AND status='active'
       AND project_id IS NULL AND room_id IS NULL AND metadata_json->'wechat_personal'='true'::jsonb
          AND metadata_json->'assistant_web_only' IS DISTINCT FROM 'true'::jsonb
       -- Account or search content in the model context keeps the reply on Web, whichever marker says so.
       AND NOT ${PERSONAL_CONTEXT_MARKED_SQL}`,
    [run.session_id, spaceId, userId],
  )).rows[0];
  if (!source) return { status: "skipped" } as const;
  const completed = (await db.query<{ status: string; content: string | null }>(
    `SELECT e.status,m.content FROM run_events e
       LEFT JOIN messages m ON m.id=e.metadata_json->>'assistant_message_id' AND m.run_id=e.run_id
        AND m.space_id=e.space_id AND m.session_id=$3 AND m.user_id=$4 AND m.role='assistant'
      WHERE e.space_id=$1 AND e.run_id=$2 AND e.event_type='chat_completed'
        AND e.metadata_json->>'session_id'=$3
      ORDER BY e.event_index DESC LIMIT 1`,
    [spaceId, run.id, run.session_id, userId],
  )).rows[0];
  if (completed?.status === "succeeded" && completed.content?.trim() && run.agent_name) {
    const taint = await readRunContextTaint(db, spaceId, run.id, { forShare: true });
    if (taint?.plugin_reads?.length || taint?.non_instructing_owner_user_ids.length || taint?.personal_memory_grant_ids.length) {
      return { status: "skipped" } as const;
    }
    return { status: "ready", content: completed.content, text: `${run.agent_name} · 微信个人对话\n\n${completed.content}` } as const;
  }
  if (completed || (isTerminalRunStatus(run.status) && run.status !== "succeeded" && run.status !== "degraded")) {
    return { status: "ready", text: `Rainver\n\n${WECHAT_MODEL_UNAVAILABLE}` } as const;
  }
  return { status: "waiting" } as const;
}
