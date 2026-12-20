import type { FastifyInstance, FastifyRequest } from "fastify";
import { RuntimeTrialStartSchema, RuntimeTrialTargetSchema, type RuntimeTrialLeft } from "@rainver/protocol";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { resolveContentCreationContext } from "../access/creationContext.js";
import { NEW_AGENT_TRIAL, runtimeTrials, checkRuntimeTrial, type RuntimeTrialIdentity } from "../runs/runtimeTrial.js";
import { dbPool, HttpError, jsonBody, params, query, resolveIdentity, sendRouteError, type SpaceUserIdentity } from "../routeUtils/common.js";
import { PgAgentRepository } from "./repository.js";

/**
 * Trying a model source, from an Agent's own settings or while creating one.
 *
 * With an Agent, both halves ask for the right to change its Runtime Profiles:
 * the trial runs exactly what such a change would save, and spends like it.
 * Without one, they ask what `agent.create` asks: the trial belongs to the
 * Space the Agent would be placed in (its Project's, else the person's
 * Personal Space) and uses only services that Space may select. No Agent is
 * written for it.
 */
export function registerRuntimeTrialRoutes(app: FastifyInstance, context: ModuleContext): void {
  const deps = () => ({ config: context.config, db: dbPool(context.config) });
  const ofAgent = (identity: SpaceUserIdentity, request: FastifyRequest) => ({ spaceId: identity.spaceId, userId: identity.userId, agentId: params(request).agentId ?? "" });

  register("/api/v1/agents/:agentId/runtime-trials", {
    authorize: async (identity, request) => {
      const owner = ofAgent(identity, request);
      if (!await PgAgentRepository.fromConfig(context.config).canWriteRuntimeProfiles(owner.spaceId, owner.userId, owner.agentId)) {
        throw new HttpError(404, "Agent not found");
      }
      return owner;
    },
    // The result is the starter's own; nothing else about the Agent is read here.
    starter: async (identity, request) => ofAgent(identity, request),
  });

  const placement = async (identity: SpaceUserIdentity, request: FastifyRequest): Promise<RuntimeTrialIdentity> => {
    const projectId = query(request).project_id || null;
    const { spaceId } = await resolveContentCreationContext(deps().db, { userId: identity.userId, requestSpaceId: identity.spaceId, projectId });
    return { spaceId, userId: identity.userId, agentId: NEW_AGENT_TRIAL };
  };
  register("/api/v1/agents/new/runtime-trials", { authorize: placement, starter: placement });

  function register(base: string, who: Record<"authorize" | "starter", (identity: SpaceUserIdentity, request: FastifyRequest) => Promise<RuntimeTrialIdentity>>): void {
    app.get(`${base}/check`, async (request, reply) => {
      const identity = await resolveIdentity(context.config, request, reply);
      if (!identity) return reply;
      try {
        const value = query(request);
        const target = RuntimeTrialTargetSchema.safeParse({
          execution_host_id: value.execution_host_id, runtime_key: value.runtime_key, runtime_installation: value.runtime_installation,
          model_provider_id: value.model_provider_id || null, model: value.model || null,
        });
        if (!target.success) throw new HttpError(422, target.error.issues[0]?.message ?? "Invalid model source");
        return reply.send((await checkRuntimeTrial(deps(), await who.authorize(identity, request), target.data)).check);
      } catch (error) {
        return sendRouteError(reply, error);
      }
    });

    app.post(base, async (request, reply) => {
      const identity = await resolveIdentity(context.config, request, reply);
      if (!identity) return reply;
      try {
        const body = RuntimeTrialStartSchema.safeParse(jsonBody(request));
        if (!body.success) throw new HttpError(422, body.error.issues[0]?.message ?? "Invalid trial request");
        const owner = await who.authorize(identity, request);
        return reply.code(202).send(await runtimeTrials.start(deps(), owner, body.data.target, body.data.fingerprint, body.data.holder));
      } catch (error) {
        return sendRouteError(reply, error);
      }
    });

    app.get(`${base}/:trialId`, async (request, reply) => {
      const identity = await resolveIdentity(context.config, request, reply);
      if (!identity) return reply;
      try {
        const trial = runtimeTrials.get(await who.starter(identity, request), params(request).trialId ?? "");
        return trial ? reply.send(trial) : reply.code(404).send({ detail: "Trial not found" });
      } catch (error) {
        return sendRouteError(reply, error);
      }
    });

    app.delete(`${base}/:trialId`, async (request, reply) => {
      const identity = await resolveIdentity(context.config, request, reply);
      if (!identity) return reply;
      try {
        const left = runtimeTrials.cancel(await who.starter(identity, request), params(request).trialId ?? "", query(request).holder || undefined);
        if (left === null) return reply.code(404).send({ detail: "Trial not found" });
        return left === "still_held" ? reply.send({ still_held: true } satisfies RuntimeTrialLeft) : reply.code(204).send();
      } catch (error) {
        return sendRouteError(reply, error);
      }
    });
  }
}
