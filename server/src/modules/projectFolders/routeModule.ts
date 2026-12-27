import {registerWorkspaceAttention} from './workspaceReadModel.js';
import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";

export const projectFoldersModule: ServerModule = {
  name: "projectFolders",
  registerRoutes(app,context){registerWorkspaceAttention();registerRoutes(app,context);},
};

export {
  __setProjectFolderIdentityForTests,
  __setProjectFolderServicesFactoryForTests,
} from "./routes.js";
