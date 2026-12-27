import type { ServerConfig } from "../../../config.js";
import { tryWithSessionBoundJobLock } from "../../jobs/jobLock.js";
import { JobDeferredError, type JobHandlerRegistry } from "../../jobs/handlerRegistry.js";
import { dbPool, withQueryableTransaction, type Queryable } from "../../routeUtils/common.js";
import { ILinkClient } from "../../notifications/ilink.js";
import { OperationalAlertService } from "../../notifications/operationalAlerts.js";
import { WechatConnector, wechatDeliveryLock } from "../../notifications/wechatConnector.js";
import { ALERT_DISPATCH_JOB } from "./dispatchContract.js";
import { quietUntil } from "./quiet.js";
import { settingsRow } from "./settingsRead.js";
import { judgeAlert, type DeliveryRow } from "./assess.js";

type Delivery = DeliveryRow;

/** The Inbox pointer: generic words only. What it is about is read on Information Center → Alerts, re-checked there. */
const notice = (priority: "high" | "normal") => priority === "high"
  ? { title: "Urgent information for you", message: "Something you follow needs attention soon. Open Information Center → Alerts to see it." }
  : { title: "New information matching your alert", message: "Open Information Center → Alerts to see what matched." };
/** The only text WeChat ever carries: no title, address, topic or Source. */
const WECHAT_TEXT = "Rainver: you have a new Information Center alert. Open Rainver → Information → Alerts to see it.";

/** Whether the person may still be told about this result now, else why not (`judgeAlert`). */
export async function alertBlocker(db: Queryable, d: Delivery): Promise<string | null> {
  const judged = await judgeAlert(db, d);
  return judged.ok ? null : judged.blocker;
}

/** The quiet-hours end that holds an alert of this priority now, or null when it may go out. */
async function heldUntil(db: Queryable, userId: string, priority: "high" | "normal", now: Date) {
  const settings = await settingsRow(db, userId);
  const until = quietUntil({ enabled: settings.quiet_enabled, start: settings.quiet_start, end: settings.quiet_end, time_zone: settings.time_zone }, now);
  return { settings, until: until && !(priority === "high" && settings.urgent_during_quiet) ? until : null };
}

/**
 * Sends one queued alert, or holds or withdraws it. Holding (quiet hours, unless it is high priority and the person
 * lets urgent alerts through) defers the same Job to the window's end, where every check runs again.
 */
export async function dispatchAlert(db: Queryable, deliveryId: string, userId: string, now = new Date()) {
  return withQueryableTransaction(db, async tx => {
    const d = (await tx.query<Delivery>(`SELECT * FROM information_alert_deliveries WHERE id=$1 AND user_id=$2 FOR UPDATE`, [deliveryId, userId])).rows[0];
    if (!d) return { status: "skipped" as const };
    // A WeChat reminder still queued after the Inbox pointer was sent (its delivery lock was busy and the Job was
    // deferred) resumes here; `deliverWechat` claims it once, so it is never sent twice.
    if (d.status === "sent") return { status: "sent" as const, wechat: d.wechat_status === "queued" };
    if (d.status !== "queued" && d.status !== "held") return { status: d.status as "withdrawn" };
    // Judged again from the rule's latest condition and what the person may see now: a keyword edited away, an urgent
    // mark removed or a copy now read only in summary changes what is sent and whether quiet hours hold it.
    const judged = await judgeAlert(tx, d, { now });
    if (!judged.ok) {
      await tx.query(`UPDATE information_alert_deliveries SET status='withdrawn', withdrawn_reason=$2, updated_at=now() WHERE id=$1`, [d.id, judged.blocker]);
      return { status: "withdrawn" as const, reason: judged.blocker };
    }
    if (judged.priority !== d.priority || judged.reason !== d.reason) {
      await tx.query(`UPDATE information_alert_deliveries SET priority=$2, reason=$3, updated_at=now() WHERE id=$1`, [d.id, judged.priority, judged.reason]);
    }
    const { settings, until } = await heldUntil(tx, userId, judged.priority, now);
    if (until) {
      await tx.query(`UPDATE information_alert_deliveries SET status='held', due_at=$2, updated_at=now() WHERE id=$1`, [d.id, until.toISOString()]);
      return { status: "held" as const, until: until.toISOString() };
    }
    await new OperationalAlertService(tx).emit({
      kind: "information_alert", spaceId: d.space_id, userId, projectId: null, ...notice(judged.priority),
      dedupeKey: `information-alert:${d.id}`,
      payload: { pointer_type: "information_alert", delivery_id: d.id, priority: judged.priority },
    });
    await tx.query(`UPDATE information_alert_deliveries SET status='sent', sent_at=now(), due_at=NULL, updated_at=now(),
                     wechat_status=CASE WHEN $2::boolean THEN 'queued' ELSE NULL END WHERE id=$1`, [d.id, settings.wechat]);
    return { status: "sent" as const, wechat: settings.wechat };
  });
}

/**
 * WeChat, only for a person who turned it on and whose binding is ready: one content-free reminder, claimed once
 * (`attempted` before the send, so a replay never sends again), under the same per-person delivery lock as Project
 * notifications. Under that lock the alert is judged again first (`judgeAlert`: permission, rule, evidence, priority) and
 * quiet hours are applied with the person's current settings: a reminder whose lock was busy and whose retry falls in
 * quiet hours stays `queued` until they end (unless it is still high priority and urgent alerts may pass), then resumes.
 */
export async function deliverWechat(db: ReturnType<typeof dbPool>, connector: WechatConnector, deliveryId: string, userId: string, now: () => Date = () => new Date()) {
  const result = await tryWithSessionBoundJobLock(db, wechatDeliveryLock(userId), async (lockDb, signal) => {
    const d = (await lockDb.query<Delivery>(
      `SELECT * FROM information_alert_deliveries WHERE id=$1 AND user_id=$2 AND status='sent' AND wechat_status='queued'`, [deliveryId, userId])).rows[0];
    if (!d) return { status: "skipped" as const };
    const judged = await judgeAlert(lockDb, d, { now: now() });
    const settle = async (status: string) => {
      await lockDb.query(`UPDATE information_alert_deliveries SET wechat_status=$2, updated_at=now() WHERE id=$1 AND wechat_status IN ('queued','attempted')`, [deliveryId, status]);
      return { status };
    };
    if (!judged.ok) return settle("skipped");
    const { settings, until } = await heldUntil(lockDb, userId, judged.priority, now());
    if (!settings.wechat) return settle("skipped");
    if (until) return { status: "held" as const, until: until.toISOString() };
    const claimed = (await lockDb.query<{ generation: string | null; secret_ref: string | null }>(
      `UPDATE information_alert_deliveries d SET wechat_status='attempted', updated_at=now()
        WHERE d.id=$1 AND d.user_id=$2 AND d.status='sent' AND d.wechat_status='queued'
        RETURNING (SELECT c.generation FROM personal_notification_connectors c WHERE c.user_id=d.user_id AND c.channel='wechat' AND c.ready) AS generation,
                  (SELECT c.secret_ref FROM personal_notification_connectors c WHERE c.user_id=d.user_id AND c.channel='wechat' AND c.ready) AS secret_ref`,
      [deliveryId, userId])).rows[0];
    if (!claimed) return { status: "skipped" as const };
    if (!claimed.generation || !claimed.secret_ref) return settle("skipped");
    try {
      await connector.deliver(userId, claimed.generation, claimed.secret_ref, `information-alert:${deliveryId}`, lockDb, signal, WECHAT_TEXT);
      return settle("accepted");
    } catch {
      return settle("failed");
    }
  });
  if (!result.acquired) throw new JobDeferredError("wechat_delivery_busy", 1000);
  const out = result.value;
  if ("until" in out) throw new JobDeferredError("information_alert_quiet_hours", Math.max(1000, Date.parse(out.until) - Date.now()));
  return out.status;
}

export function registerInformationAlertDispatch(registry: JobHandlerRegistry, config: ServerConfig, ilink?: ILinkClient): void {
  if (!config.databaseUrl) return;
  const db = dbPool(config);
  const connector = new WechatConnector(db, config, ilink);
  registry.register(ALERT_DISPATCH_JOB, async job => {
    const id = job.payload.delivery_id;
    if (typeof id !== "string" || !job.user_id) return { status: "skipped" };
    const out = await dispatchAlert(db, id, job.user_id);
    if (out.status === "held") throw new JobDeferredError("information_alert_quiet_hours", Math.max(1000, Date.parse(out.until) - Date.now()));
    if (out.status === "sent" && out.wechat) return { status: "sent", wechat: await deliverWechat(db, connector, id, job.user_id) };
    return out;
  });
}
