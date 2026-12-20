import type { WechatReplyModel, WechatReplyModelSettings } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { HttpError, type Queryable, withQueryableTransaction } from "../routeUtils/common.js";
import { lockWechatDelivery } from "./wechatConnector.js";
import { lockPersonalAssistant, personalAssistantModels, personalAssistantSpace } from "../agents/personalAssistant.js";

export async function wechatModelSettings(
  db: Queryable, config: ServerConfig, userId: string, selection?: WechatReplyModel,
): Promise<WechatReplyModelSettings> {
  const settings = async (tx: Queryable) => {
    if (selection) await lockPersonalAssistant(tx, userId);
    const binding = (await tx.query<{ ready: boolean }>(
      "SELECT ready FROM personal_notification_connectors WHERE user_id=$1 AND channel='wechat'", [userId],
    )).rows[0];
    if (!binding?.ready) {
      if (selection) throw new HttpError(409, "Activate WeChat before selecting a reply model");
      return { selection: { mode: "automatic" as const }, options: [], availability: "not_connected" as const, last_reply: null };
    }
    const spaceId = await personalAssistantSpace(tx, userId);
    const lastReply = spaceId ? (await tx.query<{ model: string | null }>(
      `SELECT r.model_override_json->>'wechat_reply_model_evidence' AS model
         FROM wechat_room_inputs i
         JOIN runs r ON r.id=i.personal_run_id AND r.space_id=$2 AND r.owner_user_id=$1 AND r.visibility='private'
         JOIN sessions s ON s.id=r.session_id AND s.space_id=r.space_id AND s.user_id=$1
         JOIN run_events e ON e.run_id=r.id AND e.space_id=r.space_id AND e.event_type='chat_completed'
          AND e.status='succeeded' AND e.metadata_json->>'session_id'=s.id
         JOIN messages m ON m.id=e.metadata_json->>'assistant_message_id' AND m.session_id=s.id
          AND m.space_id=s.space_id AND m.run_id=r.id AND m.role='assistant' AND m.user_id=$1
        WHERE i.user_id=$1 AND i.status='accepted' AND r.project_id IS NULL
          AND s.status='active' AND s.room_id IS NULL AND s.project_id IS NULL
          AND s.metadata_json->'wechat_personal'='true'::jsonb
          AND s.metadata_json->'assistant_web_only' IS DISTINCT FROM 'true'::jsonb
          AND btrim(m.content)<>''
        ORDER BY i.created_at DESC,i.id DESC LIMIT 1`, [userId, spaceId],
    )).rows[0] ?? null : null;
    const models = await personalAssistantModels(tx, config, userId, selection);
    return {
      selection: models.selection, options: models.options, last_reply: lastReply,
      availability: models.ready ? "ready" as const : "uninitialized" as const,
    };
  };
  if (!selection) return settings(db);
  return withQueryableTransaction(db, async tx => {
    await lockWechatDelivery(tx, userId);
    return settings(tx);
  });
}
