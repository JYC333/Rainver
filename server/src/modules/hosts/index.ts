import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";
import { registerOrdinaryToolRoutes } from "./ordinaryToolRoutes.js";
import { registerOrdinaryToolAccountRoutes } from "./ordinaryToolAccountRoutes.js";
import { registerSubscriptionUsageRoutes } from "./subscriptionUsageRoutes.js";

export const hostsModule: ServerModule = {
  name: "hosts",
  registerRoutes(app, context) {
    registerRoutes(app, context);
    registerOrdinaryToolRoutes(app, context);
    registerOrdinaryToolAccountRoutes(app, context);
    registerSubscriptionUsageRoutes(app, context);
  },
};

export {
  PgHostRepository,
  hostRepositoryFromConfig,
  __setHostRepositoryForTests,
  type HostRow,
  type HostOut,
  type HostFailure,
  type DaemonHelloInfo,
} from "./repository.js";

export { STOPPED_MERGE_STATUSES } from "./taskMergeStatuses.js";
// Read by the API plan usage links (`providers/planUsage/links.ts`): the same
// Host management gate as the subscription quota read, never a second one.
export { readManagedCliCopies, lockManagedCliCopyIn, type ManagedCliCopy } from "./managedCliCopies.js";
export { managedPlanSuccessors } from "./managedPlanContinuity.js";
