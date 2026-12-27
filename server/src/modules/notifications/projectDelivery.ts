import { randomUUID } from "node:crypto";
import type { ProjectNotificationPreferences } from "@rainver/protocol";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { assertProjectReadable, assertProjectReadableLocked } from "../projects/access.js";
import { withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { OperationalAlertService, type OperationalAlertInput } from "./operationalAlerts.js";

export const PROJECT_NOTIFICATION_DELIVERY_JOB = "project_notification_wechat";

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
    job_type: PROJECT_NOTIFICATION_DELIVERY_JOB,
    space_id: event.spaceId,
    user_id: event.userId,
    payload: { delivery_id: id },
    max_attempts: 3,
  });
}
