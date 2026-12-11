import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { getDbPool } from "../../db/pool.js";
import { HttpError, params, requiredString, resolveIdentity, sendRouteError } from "../routeUtils/common.js";
import { registerOperationAdapters } from "../systemActions/operations/routeAdapter.js";
import { PgProjectAgentRepository } from "./projectAgents.js";
import { PgConversationBackendRepository } from "../sessions/conversationBackendRepository.js";
import { assertProjectWriter } from "./access.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { projectPersonReads } from "./personReads.js";

/** Project Agent list, scoped model settings, and the retained link command URLs. */
export function registerProjectAgentRoutes(app: FastifyInstance, context: ModuleContext): void {
  const reads = () => {
    if (!context.config.databaseUrl) throw new HttpError(502, "SERVER_DATABASE_URL is required");
    return projectPersonReads.agents.deps(getDbPool(context.config.databaseUrl));
  };

  for (const entry of [projectPersonReads.agents, projectPersonReads.agent, projectPersonReads.agentCandidates]) {
    registerPersonReadRoute(app, entry, (request, reply) => resolveIdentity(context.config, request, reply), reads);
  }

  app.get("/api/v1/projects/:projectId/agents/:agentId/default-model", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const projectId = requiredString(params(request).projectId, "project_id");
      const agentId = requiredString(params(request).agentId, "agent_id");
      if (!context.config.databaseUrl) throw new HttpError(502, "SERVER_DATABASE_URL is required");
      const db = getDbPool(context.config.databaseUrl);
      await assertProjectWriter(db, identity.spaceId, projectId, identity.userId);
      const repository = new PgProjectAgentRepository(db);
      if (!await repository.agentReadable({ ...identity, agentId })
          || !await repository.activeLink({ ...identity, projectId, agentId })) {
        throw new HttpError(404, "Agent not found");
      }
      const [saved] = await repository.conversationDefaults(identity.spaceId, projectId, [agentId]);
      const options = await new PgConversationBackendRepository(db)
        .listOptions(identity.spaceId, identity.userId, agentId, projectId, "room-runtime");
      const hostOptions = options.filter(option => option.host_bound);
      const eligible = hostOptions.filter(option => option.usable !== false
        && (!saved || saved.runtime_profile_id === option.runtime_profile_id));
      const lastUsed = await repository.lastUsedConversationModel(
        { ...identity, projectId, agentId }, eligible.map(option => option.runtime_profile_id),
      );
      const lastOption = eligible.find(option => option.runtime_profile_id === lastUsed?.runtime_profile_id);
      const lastModel = lastOption?.session_config_options?.find(option =>
        option.category === 'model' && option.type === 'select'
        && option.options.some(choice => choice.value === lastUsed?.model));
      return reply.send({
        conversation_default: saved ? { runtime_profile_id: saved.runtime_profile_id, session_config: saved.session_config } : null,
        options: hostOptions,
        ...(lastUsed && lastModel ? { last_used_selection: {
          runtime_profile_id: lastUsed.runtime_profile_id,
          session_config: [{ id: lastModel.id, category: 'model', type: 'select', value: lastUsed.model }],
        } } : {}),
      });
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  registerOperationAdapters(app, context.config, [
    { method: "POST", url: "/api/v1/projects/:projectId/agents", operation: "project.agent.add", params: { projectId: "project_id" } },
    { method: "DELETE", url: "/api/v1/projects/:projectId/agents/:agentId", operation: "project.agent.remove", params: { projectId: "project_id", agentId: "agent_id" } },
  ]);
}
