import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";

export const calendarModule: ServerModule = { name: "calendar", registerRoutes };
export { CalendarService } from "./service.js";
