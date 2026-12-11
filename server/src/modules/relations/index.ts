import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";

export const relationsModule: ServerModule = {
  name: "relations",
  registerRoutes,
};

export { RelationsService } from "./service.js";
