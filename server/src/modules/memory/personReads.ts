import { HttpError, type Queryable } from "../routeUtils/common.js";
import { optionalPointer, personReadEntry, pointerAt } from "../systemActions/personReadEntry.js";
import { MemoryReadValidationError, PgMemoryReadRepository } from "./repository.js";

type Reader = Pick<PgMemoryReadRepository, "list" | "get" | "versions">;
const deps = (db: Queryable): Reader => new PgMemoryReadRepository(db);

/** As the route always parsed it: any non-empty string, untrimmed. */
const optionalString = (value: unknown): string | null => typeof value === "string" && value.length > 0 ? value : null;

function intQuery(value: string | undefined, fallback: number): number | null {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

/**
 * The person's Memory, shared by its browser routes and the Web personal
 * Assistant: the same canonical content access, sensitivity and summary
 * redaction (`PgMemoryReadRepository`); reading never writes Memory (ADR 0003).
 */
export const memoryPersonReads = {
  list: personReadEntry({
    id: "memory.list", resource: "memory", limitQuery: true, sourceGatedPage: true, url: "/api/v1/memory", deps: deps as (db: Queryable) => Reader,
    read: async (repository, identity, { query: q }) => {
      const limit = intQuery(q.limit, 50);
      const offset = intQuery(q.offset, 0);
      if (limit === null || limit < 0 || limit > 200) throw new HttpError(422, "limit must be between 0 and 200");
      if (offset === null || offset < 0) throw new HttpError(422, "offset must be non-negative");
      try {
        return await repository.list(identity.spaceId, identity.userId, {
          scope: optionalString(q.scope),
          namespace: optionalString(q.namespace),
          memoryType: optionalString(q.type),
          status: q.status === undefined ? "active" : q.status,
          projectId: optionalString(q.project_id),
          agentId: optionalString(q.agent_id),
          writtenBy: q.created_by === "agent" || q.created_by === "user" ? q.created_by : null,
          since: optionalString(q.since),
          sessionId: optionalString(q.session),
          runId: optionalString(q.run),
          limit,
          offset,
        });
      } catch (error) {
        if (error instanceof MemoryReadValidationError) throw new HttpError(422, error.message);
        throw error;
      }
    },
  }),
  get: personReadEntry({
    id: "memory.get", resource: "memory", url: "/api/v1/memory/:memoryId", deps: deps as (db: Queryable) => Reader, recordsReads: true,
    read: async (repository, identity, { params, redisplay }) => {
      const memory = await repository.get(identity.spaceId, identity.userId, params.memoryId ?? "", { recordRead: !redisplay });
      if (!memory) throw new HttpError(404, "Memory not found");
      return memory;
    },
  }),
  versions: personReadEntry({
    id: "memory.versions", resource: "memory", url: "/api/v1/memory/:memoryId/versions", deps: deps as (db: Queryable) => Reader,
    // An entry the reader may not read answers no versions and records nothing.
    recordsReads: body => ((body as { items?: unknown[] } | null)?.items?.length ?? 0) > 0,
    // Each version the reader may read (`items`) carries a Memory entry of its own under `memory`, and the
    // rationale and Session of the Run that wrote it (`run_id`) when the reader may read that Run's body.
    pointers: row => [pointerAt("memory", (row as { memory?: unknown } | null)?.memory), ...optionalPointer("run", row, "run_id")],
    read: (repository, identity, { params, redisplay }) =>
      repository.versions(identity.spaceId, identity.userId, params.memoryId ?? "", { recordRead: !redisplay }),
  }),
};
