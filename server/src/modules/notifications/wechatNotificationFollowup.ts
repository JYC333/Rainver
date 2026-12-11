import { projectReadAccessSql } from "../access/contentAccessSql.js";
import type { Queryable } from "../routeUtils/common.js";
import { projectWechatSummary } from "./projectWechatSummary.js";

const MAX_CHOICES = 3;

export function wechatNotificationQuestion(text: string): "latest" | "recent" | "implicit" | null {
  const value = text.trim().replace(/[？?。！!]+$/u, "").toLowerCase();
  if (/^(?:(?:刚才|刚刚|最新|上一条|最后一条).{0,16}(?:通知|推送)(?:是什么|说了什么)?|(?:通知|推送).{0,10}(?:说了什么|具体是什么))$/u.test(value)) return "latest";
  if (/^(?:\/notifications|(?:(?:查看|列出|最近的?|rainver\s*的?)\s*)?(?:项目)?(?:通知|推送)(?:是什么|有哪些)?|查看.{0,6}项目通知)$/u.test(value)) return "recent";
  if (/^(?:具体内容是什么|是什么内容|什么内容|具体说了什么|展开看看|详细说说)$/u.test(value)) return "implicit";
  return null;
}

export async function listWechatNotificationDeliveries(
  db: Queryable, userId: string, generation: string, ids: string[] | null = null, afterInput?: string,
) {
  const rows = await db.query<{ id: string; space_id: string; project_id: string; event_key: string; name: string; time: string }>(
    `SELECT d.id,d.space_id,d.project_id,d.event_key,p.name,d.updated_at::text AS time
       FROM project_notification_deliveries d
       JOIN projects p ON p.id=d.project_id AND p.space_id=d.space_id
       JOIN space_memberships m ON m.space_id=d.space_id AND m.user_id=d.user_id AND m.status='active'
       JOIN users u ON u.id=d.user_id AND u.status='active'
      WHERE d.user_id=$1 AND d.connector_generation=$2 AND d.channel='wechat' AND d.status='accepted'
        AND p.status='active' AND p.deleted_at IS NULL
        AND ${projectReadAccessSql("d.space_id", "d.project_id", "d.user_id")}
        AND ($3::varchar[] IS NULL OR d.id=ANY($3))
        AND ($4::varchar IS NULL OR (d.updated_at >= now() - interval '24 hours' AND NOT EXISTS (
          SELECT 1 FROM wechat_room_inputs prior JOIN wechat_room_inputs current ON current.id=$4
           WHERE prior.user_id=d.user_id AND prior.generation=d.connector_generation AND prior.id<>current.id
             AND prior.created_at<=current.created_at AND prior.created_at>=d.updated_at
        )))
      ORDER BY d.updated_at DESC,d.id DESC LIMIT $5`,
    [userId, generation, ids, afterInput ?? null, MAX_CHOICES],
  );
  return rows.rows;
}

export async function renderWechatNotificationFollowup(
  db: Queryable, frontendUrl: string, userId: string, generation: string, ids: string[], menu: boolean,
): Promise<string | null> {
  const rows = await listWechatNotificationDeliveries(db, userId, generation, ids);
  if (rows.length !== ids.length || !rows.length) return null;
  if (menu) {
    const labels = ids.map((id, index) => {
      const row = rows.find(candidate => candidate.id === id)!;
      const name = Array.from(row.name.replace(/\s+/gu, " ")).slice(0, 48).join("");
      const time = new Date(row.time).toISOString().slice(0, 16).replace("T", " ");
      return `${index + 1}. ${name} · ${time} UTC`;
    });
    return ["你想看哪条项目通知？请在两分钟内回复编号。", ...labels].join("\n");
  }
  const delivery = rows[0]!;
  const summary = await projectWechatSummary(db, frontendUrl, delivery, userId);
  const inbox = new URL(`/spaces/${encodeURIComponent(delivery.space_id)}/activity`, frontendUrl);
  return summary ?? `这条通知暂时没有可在微信展示的摘要。请在 Rainver 收件箱查看：${inbox.href}`;
}
