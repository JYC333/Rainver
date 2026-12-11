import type { ServerConfig } from "../../config.js";
import { HttpError, optionalString, type Queryable } from "../routeUtils/common.js";
import { personReadEntry, referenceOnly, type PersonReadInput, type ReadPointer } from "../systemActions/personReadEntry.js";
import { pluginRolePointerId } from "./rolePointer.js";
import { pluginOfAgentRole } from "../plugins/agentRoleAdmission.js";
import { findSpec, listSpecs, roleToOut, roleVersionToOut, type RoleSpec, type RoleViewer } from "./specs.js";

/**
 * The read's connection and the configuration of the server it runs on: its on-disk role catalog
 * (`config.catalogRoot`) and the plugins it offers. Never a default configuration in its place.
 */
const deps = (db: Queryable, config?: ServerConfig) => {
  if (!config) throw new HttpError(502, "The server configuration is required to read Agent roles.");
  return { db, config };
};
type Deps = ReturnType<typeof deps>;

/** `?project_id=` names the Project a plugin's page asks from; nothing else offers plugin Roles. */
const viewer = ({ db }: Deps, identity: { spaceId: string; userId: string }, input: PersonReadInput): RoleViewer =>
  ({ db, spaceId: identity.spaceId, userId: identity.userId, projectId: optionalString(input.query.project_id) });

/** The Role the reader is offered by this id or key (`listSpecs`); an internal or unoffered one is not found. */
async function offered(deps: Deps, identity: { spaceId: string; userId: string }, input: PersonReadInput): Promise<RoleSpec> {
  const role = await findSpec(deps.config, input.params.roleId ?? "", viewer(deps, identity, input));
  if (!role || role.visibility === "system_internal") throw new HttpError(404, "Agent role not found");
  return role;
}

/**
 * A Role row's pointers. A catalog Role by its key. A plugin's Role by its key and the Project it was offered with
 * (`pluginRolePointerId`), through its own gate (`ownGate`): the release pins it to that Project's offer — the
 * Project read and active, the plugin installed, enabled and bound there (`pluginRoleRootGrants`) — and the notice
 * shows it only to a member that Project offers it to, so neither tells of a plugin Role read to anyone else. The
 * Project is named by reference alone (`referenceOnly`): the row is the Role's definition, the Project id came from
 * the query, so it is in the ledger and the notice, never a content read. A plugin Role without that Project cannot
 * be attributed.
 */
function rolePointers(key: unknown, input: PersonReadInput): Array<ReadPointer | null> {
  if (typeof key !== "string" || !key) return [null];
  if (!pluginOfAgentRole(key)) return [{ resource_type: "catalog_agent_role", id: key }];
  const project = optionalString(input.query.project_id);
  if (!project) return [null];
  return [
    { resource_type: "catalog_agent_role", id: pluginRolePointerId(key, project), ownGate: true },
    referenceOnly({ resource_type: "project", id: project }),
  ];
}
const record = (row: unknown) => row && typeof row === "object" ? row as Record<string, unknown> : {};

/**
 * The Agent role library the browser and the personal Assistant share: the server's on-disk role definitions
 * (`catalog/agent_roles/`, no Space data, no Source content; `system_prompt` is never served) as the Role
 * library and New Agent pages read them, a plugin's Roles only with a Project the reader reads where that plugin
 * is enabled and bound. Each row is attributed to its role key (`catalog_agent_role`, the type
 * `catalog.agent_roles` names), so a member's notice shows it by the running server's catalog.
 */
export const agentRolePersonReads = {
  list: personReadEntry({
    id: "agent_roles.list", resource: "catalog_agent_role", url: "/api/v1/agent-roles", deps,
    pointers: (row, input) => rolePointers(record(row).key, input),
    read: async (deps, identity, input) => {
      const status = optionalString(input.query.status);
      return (await listSpecs(deps.config, viewer(deps, identity, input)))
        .filter(role => role.visibility !== "system_internal")
        .filter(role => !status || role.status === status)
        .map(roleToOut);
    },
  }),
  get: personReadEntry({
    id: "agent_roles.get", resource: "catalog_agent_role", url: "/api/v1/agent-roles/:roleId", deps,
    pointers: (row, input) => rolePointers(record(row).key, input),
    read: async (deps, identity, input) => roleToOut(await offered(deps, identity, input)),
  }),
  /** A Role's releases: the one its definition holds. */
  versions: personReadEntry({
    id: "agent_roles.versions", resource: "catalog_agent_role", url: "/api/v1/agent-roles/:roleId/versions", deps,
    pointers: (row, input) => rolePointers(record(row).role_id, input),
    read: async (deps, identity, input) => [roleVersionToOut(await offered(deps, identity, input))],
  }),
  version: personReadEntry({
    id: "agent_roles.version", resource: "catalog_agent_role", url: "/api/v1/agent-roles/:roleId/versions/:versionId", deps,
    pointers: (row, input) => rolePointers(record(row).role_id, input),
    read: async (deps, identity, input) => {
      const version = roleVersionToOut(await offered(deps, identity, input));
      const wanted = input.params.versionId;
      if (wanted !== version.id && wanted !== version.version) throw new HttpError(404, "Agent role version not found");
      return version;
    },
  }),
};
