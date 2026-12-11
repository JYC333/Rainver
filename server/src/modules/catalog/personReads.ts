import { loadConfig, type ServerConfig } from "../../config.js";
import { personReadEntry, pointerAt } from "../systemActions/personReadEntry.js";
import { catalogSummary, listAgentRoles } from "./service.js";

/** The server's on-disk catalog root the browser route reads (`config.catalogRoot`). */
const deps = (_db: unknown, config?: ServerConfig) => (config ?? loadConfig({})).catalogRoot;

/**
 * The server catalog reads the browser and the personal Assistant share. Both describe this server's on-disk
 * `catalog/` definitions — a constant of the server, no Space data, no Source content — to any member of the Space
 * they are read in, and confer no execution authority.
 */
export const catalogPersonReads = {
  /** Whether the catalog is available and how many capability and Agent role definitions it holds: one object. */
  summary: personReadEntry({
    id: "catalog.summary", resource: "server_catalog", url: "/api/v1/server/catalog", deps,
    pointers: () => [{ resource_type: "server_catalog", id: "summary" }],
    read: catalogRoot => catalogSummary(catalogRoot),
  }),
  /** The Agent role definitions the catalog holds: each row (an element of `items`) attributed by its key. */
  agentRoles: personReadEntry({
    id: "catalog.agent_roles", resource: "catalog_agent_role", url: "/api/v1/server/catalog/agent-roles", deps,
    pointers: row => [pointerAt("catalog_agent_role", row, "key")],
    read: catalogRoot => listAgentRoles(catalogRoot),
  }),
};
