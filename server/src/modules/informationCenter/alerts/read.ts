import type { InformationAlert, InformationAlertOverview } from "@rainver/protocol";
import type { Queryable } from "../../routeUtils/common.js";
import { readableCopies } from "../resultCopies.js";
import { judgeAlert, type DeliveryRow } from "./assess.js";
import { readRules, readSettings } from "./store.js";

const RECENT = 50;

/**
 * `GET /me/information-center/alerts`: the person's own settings, rules and their last alerts of the past 30 days.
 * A withdrawn alert never reached them and is not listed. Each other one is judged again as its send was
 * (`judgeAlert` in history mode): it is named (key, title, topic) only while the person still reads its result through
 * that topic, item and Source (and a Source rule's Source themselves) and it is still fresh to them under the rule's
 * condition; the others are only counted. A copy now read only in summary shows the reason and priority its title alone
 * supports, never the body-derived ones it was sent with. Owner-only: never released to an Agent or model (the
 * Assistant sees counts only).
 */
export async function readAlertOverview(db: Queryable, userId: string): Promise<InformationAlertOverview> {
  const [settings, rules] = [await readSettings(db, userId), await readRules(db, userId)];
  const rows = (await db.query<DeliveryRow & { created_at: string; due_at: string | null; sent_at: string | null }>(
    `SELECT id, user_id, space_id, basis, rule_id, reason, priority, status, item_space_id, source_item_id, goal_id, source_connection_id, goal_run_id,
            result_key_hash, dedupe_key, agent_urgent, created_at::text AS created_at, due_at::text AS due_at, sent_at::text AS sent_at
       FROM information_alert_deliveries WHERE user_id=$1 AND status<>'withdrawn' AND created_at > now() - interval '30 days'
      ORDER BY created_at DESC, id LIMIT ${RECENT}`, [userId])).rows;
  const copies = await readableCopies(db, userId, { hashes: [...new Set(rows.map(r => r.result_key_hash))] });
  const iso = (v: string | null) => (v ? new Date(v).toISOString() : null);
  const alerts: InformationAlert[] = [];
  let hidden = 0;
  for (const r of rows) {
    const judged = await judgeAlert(db, r, { history: true, copies });
    if (!judged.ok) { hidden++; continue; }
    alerts.push({
      id: r.id, basis: r.basis, rule_id: r.rule_id, reason: judged.reason as InformationAlert["reason"], priority: judged.priority, status: r.status as InformationAlert["status"], key: judged.copy.key, title: judged.copy.title,
      space_id: r.item_space_id, goal_id: r.goal_id, created_at: iso(r.created_at)!, due_at: iso(r.due_at), sent_at: iso(r.sent_at),
    });
  }
  return { settings, rules, alerts, hidden_alerts: hidden };
}
