import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";

export const networkProfilesModule: ServerModule = {
  name: "networkProfiles",
  registerRoutes,
};

export {
  holdNetworkProfileReferences,
  lockNetworkProfileAttach,
  lockResolvedNetworkProfile,
  networkProfileRepositoryIn,
  providerNetworkBinding,
  providerNetworkRoute,
  NetworkProfileError,
  resolveNetworkProfileRepository,
  type NetworkProfileCreateInput,
  type NetworkProfileUpdateInput,
} from "./repository.js";
export {
  directFetch,
  envForNetworkProfile,
  fetchWithNetworkProfile,
  networkProfileDigest,
  networkProfileRoute,
  shouldBypassProxy,
  validateNetworkProfileInput,
  type NetworkRoute,
  type ResolvedNetworkProfile,
} from "./transport.js";
