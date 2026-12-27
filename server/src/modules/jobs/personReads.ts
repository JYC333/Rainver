import type { ServerConfig } from "../../config.js";
import { personReadEntry } from "../systemActions/personReadEntry.js";

import { registeredJobHandlers } from "./handlerCatalog.js";

/**
 * The running server's job handler registry, which every signed-in member reads (`GET /api/v1/jobs/handlers`): a
 * constant of this server's configuration — no Space data, no job, payload or result, no credential and no Source
 * content. The body stays the route's array of names; each name is attributed as its own `job_handler` pointer.
 */
export const jobHandlersPersonRead = personReadEntry({
  id: "jobs.handlers", resource: "job_handler", url: "/api/v1/jobs/handlers",
  deps: (_db: unknown, config?: ServerConfig) => config ?? null,
  pointers: row => [typeof row === "string" && row ? { resource_type: "job_handler", id: row } : null],
  read: async (config) => {
    if (!config) throw new Error("jobs.handlers needs the running server's configuration");
    return registeredJobHandlers(config);
  },
});
