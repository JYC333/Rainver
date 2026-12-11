import { randomUUID } from "node:crypto";
import type { ProjectNotificationPreferences } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { tryWithSessionBoundAdvisoryLock } from "../../db/advisoryLock.js";
import { JobDeferredError, JobRetryError, type JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { assertProjectReadable, assertProjectReadableLocked } from "../projects/access.js";
import { dbPool, withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { projectReadAccessSql } from "../access/contentAccessSql.js";
import { ILinkClient } from "./ilink.js";
import { OperationalAlertService, type OperationalAlertInput } from "./operationalAlerts.js";
import { WechatConnector, wechatDeliveryLock } from "./wechatConnector.js";
import { projectWechatSummary } from "./projectWechatSummary.js";

const DELIVERY_JOB = "project_notification_wechat";

export async function projectNotificationPreferences(
  db: Queryable, identity: SpaceUserIdentity, projectId: string, update?: boolean,
): Promise<ProjectNotificationPreferences> {
  const args = [projectId, identity.spaceId, identity.userId];
  if (update === undefined) {
    await assertProjectReadable(db, identity.spaceId, projectId, identity.userId);
    const result = await db.query<{ wechat_enabled: boolean }>(
      "SELECT wechat_enabled FROM project_notification_preferences WHERE project_id=$1 AND space_id=$2 AND user_id=$3",
      args,
    );
    return { in_app: true, wechat: result.rows[0]?.wechat_enabled ?? false };
  }
  return withQueryableTransaction(db, async tx => {
    await assertProjectReadableLocked(tx, identity.spaceId, projectId, identity.userId);
    await tx.query(
      `INSERT INTO project_notification_preferences (project_id,space_id,user_id,wechat_enabled) VALUES ($1,$2,$3,$4)
       ON CONFLICT (project_id,user_id) DO UPDATE SET wechat_enabled=excluded.wechat_enabled`,
      [...args, update],
    );
    return { in_app: true, wechat: update };
  });
}

/** Publish a private Inbox pointer and enqueue eligible external delivery in the publisher's transaction. */
export async function emitProjectNotification(
  tx: Queryable,
  event: { projectId: string; eventKey: string; alert: OperationalAlertInput & { userId: string } },
): Promise<void> {
  const { projectId, eventKey, alert } = event;
  await new OperationalAlertService(tx).emit(alert);
  await tx.query("SAVEPOINT project_notification_enqueue");
  try {
    await queueProjectNotification(tx, { projectId, eventKey, spaceId: alert.spaceId, userId: alert.userId });
  } catch {
    // The external channel is optional, even when enqueue itself fails.
    await tx.query("ROLLBACK TO SAVEPOINT project_notification_enqueue");
  }
  await tx.query("RELEASE SAVEPOINT project_notification_enqueue");
}

async function queueProjectNotification(
  tx: Queryable, event: SpaceUserIdentity & { projectId: string; eventKey: string },
): Promise<void> {
  const id = randomUUID();
  const result = await tx.query(
    `INSERT INTO project_notification_deliveries (id,project_id,space_id,user_id,channel,event_key,connector_generation)
     SELECT $1,p.project_id,p.space_id,p.user_id,c.channel,$5,c.generation
       FROM project_notification_preferences p JOIN personal_notification_connectors c ON c.user_id=p.user_id
      WHERE p.project_id=$2 AND p.space_id=$3 AND p.user_id=$4 AND p.wechat_enabled AND c.channel='wechat' AND c.ready
     ON CONFLICT (project_id,user_id,channel,event_key) DO NOTHING`,
    [id, event.projectId, event.spaceId, event.userId, event.eventKey],
  );
  if (!result.rowCount) return;
  await new PgJobQueueRepository(tx).enqueue({
    job_type: DELIVERY_JOB,
    space_id: event.spaceId,
    user_id: event.userId,
    payload: { delivery_id: id },
    max_attempts: 3,
  });
}

export function registerProjectNotificationDelivery(registry: JobHandlerRegistry, config: ServerConfig, ilink?: ILinkClient): void {
  if (!config.databaseUrl) return;
  const db = dbPool(config);
  const connector = new WechatConnector(db, config, ilink);
  registry.register(DELIVERY_JOB, async job => {
    const id = job.payload.delivery_id;
    if (typeof id !== "string" || !job.user_id) return { status: "skipped" };
    const userId = job.user_id;
    let enteredDeliveryLock = false;
    let eligibilityError: JobRetryError | undefined;
    const result = await tryWithSessionBoundAdvisoryLock(db, wechatDeliveryLock(userId), async (db, signal) => {
      enteredDeliveryLock = true;
      // A failed eligibility read must leave the delivery queued. Once this
      // statement commits, any replay skips the already attempted send.
      const delivery = await db.query<{ connector_generation: string; secret_ref: string | null; space_id: string; project_id: string; event_key: string }>(
        `UPDATE project_notification_deliveries d SET status='attempted',updated_at=now()
         WHERE d.id=$1 AND d.space_id=$2 AND d.user_id=$3 AND d.status='queued'
         RETURNING d.connector_generation, d.space_id, d.project_id, d.event_key, (
           SELECT c.secret_ref FROM project_notification_preferences p
            JOIN personal_notification_connectors c ON c.user_id=p.user_id
            JOIN space_memberships m ON m.space_id=p.space_id AND m.user_id=p.user_id
            JOIN projects project ON project.id=p.project_id AND project.space_id=p.space_id
            JOIN users person ON person.id=p.user_id
           WHERE p.project_id=d.project_id AND p.space_id=d.space_id AND p.user_id=d.user_id AND p.wechat_enabled
             AND c.channel='wechat' AND c.ready AND c.generation=d.connector_generation
             AND m.status='active' AND person.status='active' AND project.status='active'
             AND ${projectReadAccessSql("p.space_id", "p.project_id", "p.user_id")}
         ) AS secret_ref`, [id, job.space_id, userId],
      ).catch((error: unknown) => {
        eligibilityError = new JobRetryError("Project notification eligibility check failed", 5_000 * job.attempts, { cause: error });
        throw eligibilityError;
      });
      const row = delivery.rows[0];
      if (!row) {
        const existing = await db.query<{ status: string }>(
          "SELECT status FROM project_notification_deliveries WHERE id=$1 AND space_id=$2 AND user_id=$3",
          [id, job.space_id, userId],
        );
        const status = existing.rows[0]?.status ?? "skipped";
        return status === "attempted" ? { status, outcome: "unknown" } : { status };
      }
      let status = "skipped";
      try {
        if (row.secret_ref !== null) {
          const text = await projectWechatSummary(db, config.frontendUrl, row, userId).catch(() => undefined);
          if (text) await assertProjectReadable(db, row.space_id, row.project_id, userId);
          await connector.deliver(userId, row.connector_generation, row.secret_ref, id, db, signal, text);
          status = "accepted";
        }
      } catch {
        status = "failed";
      }
      await db.query("UPDATE project_notification_deliveries SET status=$2,updated_at=now() WHERE id=$1", [id, status]);
      return { status };
    }).catch(async (error: unknown) => {
      // Unlock can also fail after a disconnect. Preserve the eligibility
      // error that triggered cleanup.
      if (!eligibilityError && enteredDeliveryLock) throw error;
      const preflightError = eligibilityError ?? new JobRetryError(
        "Project notification binding lock failed", 5_000 * job.attempts, { cause: error },
      );
      if (job.attempts < job.max_attempts) throw preflightError;
      // The session holding the binding lock may have disconnected. A fresh
      // connection can close only a delivery whose send was never claimed.
      await db.query(
        `UPDATE project_notification_deliveries SET status='failed',updated_at=now()
          WHERE id=$1 AND space_id=$2 AND user_id=$3 AND status='queued'`,
        [id, job.space_id, userId],
      ).catch(() => undefined);
      throw preflightError.cause;
    });
    if (!result.acquired) throw new JobDeferredError("wechat_delivery_busy", 1000);
    return result.value;
  });
}
