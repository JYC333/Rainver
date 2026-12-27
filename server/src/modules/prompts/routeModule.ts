import {registerRevisionProviderRuns} from './reading/providerGeneration.js';
import { requireReadingRunAuthority } from '../runtimeContext/readingReadLocks.js';
import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";

import {registerReadingMethodRoutes} from './reading/routes.js';
export const promptsModule: ServerModule = {
  name: "prompts",
  registerRoutes(app, context) {
    registerRevisionProviderRuns(requireReadingRunAuthority(context.config));
    registerRoutes(app, context);
    registerReadingMethodRoutes(app, context);
  },
};

export { __setPromptRepositoryFactoryForTests } from "./routes.js";
