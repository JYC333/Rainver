import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import type { JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { PgActivityConsolidationRepository } from "./consolidationRepository.js";
import { nonBlankString, numberValue } from "../routeUtils/values.js";

export function registerMemoryConsolidationHandler(
  registry: JobHandlerRegistry,
  config: ServerConfig,
): void {
  if (!config.databaseUrl) return;
  const db = getDbPool(config.databaseUrl);
  registry.register("memory_consolidation", async (job) => {
    const spaceId = nonBlankString(job.payload.space_id) ?? job.space_id;
    const userId = nonBlankString(job.payload.user_id) ?? job.user_id;
    if (!spaceId) throw new Error("memory_consolidation job payload is missing space_id");
    if (!userId) throw new Error("memory_consolidation job payload is missing user_id");
    const batchLimit = numberValue(job.payload.batch_limit) ?? 50;
    const rawIds = job.payload.activity_ids;
    const activityIds =
      Array.isArray(rawIds) && rawIds.length > 0
        ? rawIds.map((value) => String(value))
        : null;
    const repo = new PgActivityConsolidationRepository(db);
    return repo.runPending({
      spaceId,
      actingUserId: userId,
      batchLimit,
      activityIds,
    });
  });
}
