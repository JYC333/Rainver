/**
 * Notification Inbox pointers, personal channels, and policy-gated webhooks.
 */

import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";

export const notificationsModule: ServerModule = {
  name: "notifications",
  registerRoutes,
};
