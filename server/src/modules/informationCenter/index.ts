import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";

/** Personal Information Center: cross-Space follows and collected material, topic organisation and Project supply. */
export const informationCenterModule: ServerModule = {
  name: "informationCenter",
  registerRoutes,
};
