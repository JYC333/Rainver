import { z } from "zod";
import { HttpError, withReadSnapshot, type Queryable } from "../routeUtils/common.js";
import { personReadEntry, projectParam } from "../systemActions/personReadEntry.js";
import { projectNotificationPreferences } from "./projectDelivery.js";
import { notificationWebhookPolicy } from "./service.js";
import type { ServerConfig } from "../../config.js";

export function notificationProjectId(projectId: string | undefined): string {
  const parsed = z.string().uuid().safeParse(projectId);
  if (!parsed.success) throw new HttpError(404, "Project not found");
  return parsed.data;
}

export const projectNotificationPersonRead = personReadEntry({
  id: "projects.notification_preferences", resource: "project",
  url: "/api/v1/projects/:projectId/notification-preferences",
  deps: (db: Queryable) => db,
  pointers: (_row, input) => [projectParam(input)],
  read: (db, identity, { params }) => {
    const projectId = notificationProjectId(params.projectId);
    return withReadSnapshot(db, tx => projectNotificationPreferences(tx, identity, projectId));
  },
});

/** The one id the server's notification webhook policy is attributed by (`server_setting`). */
export const NOTIFICATION_WEBHOOK_POLICY_SETTING = "notification_webhook_policy";

/**
 * The server's notification webhook egress policy, which every signed-in member reads
 * (`GET /api/v1/server/notifications/webhooks/policy`): whether webhook egress is enabled, how many targets the server
 * allows (a count, never an address), the event types it sends and its payload limit — a constant of this server's
 * configuration, no Space data and no Source content. Attributed as one `server_setting` pointer.
 */
export const notificationWebhookPolicyPersonRead = personReadEntry({
  id: "notifications.webhook_policy", resource: "server_setting", url: "/api/v1/server/notifications/webhooks/policy",
  deps: (_db: unknown, config?: ServerConfig) => config ?? null,
  pointers: () => [{ resource_type: "server_setting", id: NOTIFICATION_WEBHOOK_POLICY_SETTING }],
  read: async (config) => {
    if (!config) throw new Error("notifications.webhook_policy needs the running server's configuration");
    return notificationWebhookPolicy(config);
  },
});
