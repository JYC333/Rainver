/**
 * Notification Inbox pointers, personal channels, and policy-gated webhooks.
 */

import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";

export const notificationsModule: ServerModule = {
  name: "notifications",
  registerRoutes,
};

export {
  evaluateWebhookPolicy,
  normalizeNotificationWebhookUrl,
  type NotificationWebhookPolicy,
} from "./service.js";
export {
  OperationalAlertService,
  safelyEmitOperationalAlert,
  type OperationalAlertInput,
  type OperationalAlertPort,
} from "./operationalAlerts.js";

export { emitProjectNotification } from "./projectDelivery.js";
export { WechatRoomBridge } from "./wechatRoomBridge.js";
