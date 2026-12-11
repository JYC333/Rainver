import type { WechatConnectorState } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";

/**
 * The person's own WeChat connection status, by their user id alone: no Space, Project or message in it. The
 * Connectors page (`GET /api/v1/me/connectors/wechat`) and the personal Assistant's `wechat_connector` account
 * selector read it here.
 */
export async function wechatConnectorState(db: Queryable, userId: string): Promise<WechatConnectorState> {
  const row = (await db.query<{ ready: boolean }>(
    "SELECT ready FROM personal_notification_connectors WHERE user_id=$1 AND channel='wechat'", [userId],
  )).rows[0];
  return { status: row ? row.ready ? "connected" : "awaiting_message" : "disconnected" };
}
