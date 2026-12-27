import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";

/** Project work documents: captured conversation changes organised into the Project's own native notes. */
export const projectWorkDocsModule: ServerModule = { name: "project_work_docs", registerRoutes };
