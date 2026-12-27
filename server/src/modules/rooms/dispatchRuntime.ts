import type { SpaceAssistantService } from "../agents/spaceAssistantService.js";
import type { AgentGroupRunService } from "../agentGroups/service.js";
import type { ServerConfig } from "../../config.js";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import type { ProjectOverviewService } from "../projects/overviewService.js";

export type ReadRoomProjectGuidance = (
  db: Queryable, identity: SpaceUserIdentity, projectId: string,
) => ReturnType<ProjectOverviewService["getGuidance"]>;

type RoomGroupDispatch = Pick<AgentGroupRunService, "createGroupInTransaction" | "sendRoomMessageInTransaction">;

interface RoomDispatchRuntime {
  projectGuidance: ReadRoomProjectGuidance;
  groups(pool: Queryable): Promise<RoomGroupDispatch>;
  prepareManager(pool: Queryable, identity: SpaceUserIdentity): ReturnType<typeof SpaceAssistantService.prepareForRoomCreator>;
  ensureManager(
    db: Queryable, pool: Queryable, ...args: Parameters<SpaceAssistantService["ensureForRoomCreator"]>
  ): ReturnType<SpaceAssistantService["ensureForRoomCreator"]>;
}

const bindings = new WeakMap<ServerConfig, RoomDispatchRuntime>();

export function bindRoomDispatchRuntime(config: ServerConfig, runtime: RoomDispatchRuntime): void {
  if (!bindings.has(config)) bindings.set(config, runtime);
}

export function roomDispatchRuntime(config: ServerConfig): RoomDispatchRuntime {
  const runtime = bindings.get(config);
  if (!runtime) throw new Error("Room dispatch is not composed for this server configuration");
  return runtime;
}
