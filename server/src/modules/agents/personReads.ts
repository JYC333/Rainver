import { MyAgentsQuerySchema, SpaceAgentRuntimeDefaultOutSchema, type MyAgent } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { HttpError, parsePage, withReadSnapshot, type Queryable } from "../routeUtils/common.js";
import { personReadEntry, pointerAt } from "../systemActions/personReadEntry.js";
import { listMyAgents } from "./myAgents.js";
import { PgAgentRepository } from "./repository.js";
import { PgRunRepository, type VisibleRunRecord } from "../runs/repository.js";
import { runToOut } from "../runs/runReadModel.js";
import { resolveRunRemoteness } from "../runs/runRemoteness.js";
import { runPageModel, runRowModel } from "../runs/personReads.js";

type MyAgentsDeps = { db: Queryable; config?: ServerConfig };

export const myAgentsPersonRead = personReadEntry<MyAgentsDeps, { userId: string }>({
  id: "agents.mine",
  resource: "agent",
  url: "/api/v1/me/agents",
  cacheControl: "private, no-store",
  limitQuery: true,
  deps: (db, config) => ({ db, config }),
  pointers: row => {
    const agent = row as MyAgent;
    return [
      pointerAt("agent", row, "agent_id"),
      ...(agent.home_project ? [pointerAt("project", agent.home_project, "project_id")] : []),
      ...agent.locations.flatMap(location => [
        pointerAt("project", location, "project_id"),
        ...location.rooms.map(room => pointerAt("room", room, "room_id")),
      ]),
    ];
  },
  modelSpaces: true,
  read: ({ db, config }, { userId }, { query, spaces }) => {
    const filters = MyAgentsQuerySchema.safeParse({ manage: query.manage || undefined, source: query.source || undefined, space: query.space || undefined });
    if (!filters.success) throw new HttpError(422, "Unknown My Agents filter");
    const { space, ...filter } = filters.data;
    // Both narrow: a model page scans only the Spaces whose switch is on, whatever Space was asked for.
    const within = space === undefined ? spaces : (spaces?.includes(space) ?? true) ? [space] : [];
    return withReadSnapshot(db, tx => listMyAgents(tx, config, userId, { ...filter, ...parsePage(query), ...(within && { spaces: within }) }));
  },
});

type AgentRunDeps = { db: Queryable; config: ServerConfig };
const agentRunDeps = (db: Queryable, config?: ServerConfig): AgentRunDeps => {
  if (!config) throw new Error("Agent Run reads require the server configuration");
  return { db, config };
};

/** Run DTOs as the Agent pages list them: no ModelProvider summary, where each Run actually executes. */
async function agentRunRows(db: Queryable, runs: VisibleRunRecord[]): Promise<Array<Record<string, unknown>>> {
  const remote = await resolveRunRemoteness(db, runs);
  return runs.map(run => runToOut(run, null, { executes_remotely: remote.has(run.id) }));
}

/**
 * The Space's Agent Runs, newest first, as the Agents Runs page lists them: `listRuns` (each Run's own read gate and
 * its Room) without the managed Assistants' Runs. Each row is the Run DTO; the model receives `runPageModel` of it,
 * exactly as `runs.list` delivers a Run.
 */
export const agentRunListPersonRead = personReadEntry<AgentRunDeps>({
  id: "agents.runs.list", resource: "run", url: "/api/v1/agents/runs", limitQuery: true, modelOffsetPage: { page: q => parsePage(q) },
  deps: agentRunDeps,
  ...runPageModel,
  read: async ({ db, config }, identity, { query: q, scan }) => {
    const page = parsePage(q);
    const runs = await new PgRunRepository(db, config).listRuns({
      space_id: identity.spaceId, user_id: identity.userId,
      status: q.status ?? null, mode: q.mode ?? null, agent_id: q.agent_id ?? null,
      project_folder_id: q.project_folder_id ?? null, project_id: q.project_id ?? null,
      exclude_system_assistants: true, limit: page.limit, offset: page.offset, scan,
    });
    return agentRunRows(db, runs);
  },
});

/**
 * One Agent Run as the Agents Runs page opens it: the Run's own read gate (`getVisibleRun`), an Agent Run only, of an
 * Agent the person can see (`getVisible`); anything else is not found, as on the page. The model receives
 * `runRowModel` of it, as `runs.get` delivers a Run.
 */
export const agentRunDetailPersonRead = personReadEntry<AgentRunDeps>({
  id: "agents.runs.get", resource: "run", url: "/api/v1/agents/runs/:runId",
  deps: agentRunDeps,
  ...runRowModel,
  read: async ({ db, config }, identity, { params }) => {
    const run = await new PgRunRepository(db, config).getVisibleRun(identity.spaceId, identity.userId, params.runId ?? "");
    if (!run || run.execution_kind !== "agent"
      || !(await new PgAgentRepository(db).getVisible(identity.spaceId, identity.userId, run.agent_id))) {
      throw new HttpError(404, "Run not found in this space");
    }
    return (await agentRunRows(db, [run]))[0];
  },
});

/**
 * One Agent's Runs, newest first, as its detail page lists them: the Agent's detail read gate (`getDetailVisible`;
 * an Agent the person cannot open is not found), then `listRuns` for it. The model receives `runPageModel` of each
 * row, as `runs.list` delivers a Run; the Agent itself is delivered only by its own reads.
 */
export const agentRunsPersonRead = personReadEntry<AgentRunDeps>({
  id: "agents.agent_runs", resource: "run", url: "/api/v1/agents/:agentId/runs", limitQuery: true, modelOffsetPage: { page: q => parsePage(q) },
  deps: agentRunDeps,
  ...runPageModel,
  read: async ({ db, config }, identity, { params, query: q, scan }) => {
    const page = parsePage(q);
    const agentId = params.agentId ?? "";
    if (!(await new PgAgentRepository(db).getDetailVisible(identity.spaceId, identity.userId, agentId))) {
      throw new HttpError(404, "Agent not found");
    }
    const runs = await new PgRunRepository(db, config).listRuns({
      space_id: identity.spaceId, user_id: identity.userId,
      status: q.status ?? null, mode: q.mode ?? null, agent_id: agentId,
      project_folder_id: q.project_folder_id ?? null, project_id: q.project_id ?? null,
      limit: page.limit, offset: page.offset, scan,
    });
    return agentRunRows(db, runs);
  },
});

/** The runtime default's own Space, beside the body for its pointer alone, and the body itself (null when unset). */
const DEFAULT_SPACE = "default_space_id";
const DEFAULT_BODY = "runtime_default";
const runtimeDefaultBody = (body: unknown) => (body as Record<string, unknown> | null)?.[DEFAULT_BODY] ?? null;

/**
 * The Space's Agent runtime default (`GET /api/v1/agents/runtime-default`), which every member reads: the runtime,
 * backend mode, the Provider it names by id and the model, its runtime options and whether it needs repair — a setting
 * of the Space, no credential and no Source content; null while none is set. Attributed to the Space, whose id is kept
 * beside the body for the pointer alone: the browser and the model receive the route's body (or null) as before.
 */
export const runtimeDefaultPersonRead = personReadEntry({
  id: "agents.runtime_default", resource: "space", url: "/api/v1/agents/runtime-default",
  deps: (db: Queryable) => db,
  pointers: row => [pointerAt("space", row, DEFAULT_SPACE)],
  browserBody: runtimeDefaultBody, modelRow: runtimeDefaultBody,
  read: async (db, identity) => {
    const value = await new PgAgentRepository(db).getSpaceAgentRuntimeDefault(identity.spaceId);
    // The record's timestamps as the wire contract states them (ISO strings), not the driver's Date objects.
    const iso = (at: unknown) => at instanceof Date ? at.toISOString() : at;
    return {
      [DEFAULT_BODY]: value
        ? SpaceAgentRuntimeDefaultOutSchema.parse({ ...value, created_at: iso(value.created_at), updated_at: iso(value.updated_at) })
        : null,
      [DEFAULT_SPACE]: identity.spaceId,
    };
  },
});
