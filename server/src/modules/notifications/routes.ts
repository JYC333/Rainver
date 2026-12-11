/**
 * Personal notification settings and webhook egress routes.
 *
 * - GET  /api/v1/server/notifications/webhooks/policy
 * - POST /api/v1/server/notifications/webhooks/dispatch — `notification.webhook.dispatch`
 *   (`operations.ts`): a system command receipt; the delivery result is released by
 *   `GET /api/v1/system/commands/:commandId`.
 */

import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { resolveIdentity } from "../routeUtils/common.js";
import { registerOperationAdapters } from "../systemActions/operations/routeAdapter.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { notificationWebhookPolicyPersonRead } from "./personReads.js";
import { registerBrowserConnectorRoutes } from "./browserConnectorRoutes.js";
import { registerPersonalNotificationRoutes } from "./personalRoutes.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  registerPersonalNotificationRoutes(app, context.config);
  registerBrowserConnectorRoutes(app, context.config);
  // Shared with the personal Assistant (`notifications.webhook_policy`): the same function, body and refusals.
  registerPersonReadRoute(app, notificationWebhookPolicyPersonRead, (request, reply) => resolveIdentity(context.config, request, reply),
    () => context.config);
  registerOperationAdapters(app, context.config, [
    { method: "POST", url: "/api/v1/server/notifications/webhooks/dispatch", operation: "notification.webhook.dispatch" },
  ]);
}
