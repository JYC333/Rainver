import { params } from "../routeUtils/common.js";
import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { errorEnvelope, sendErrorEnvelope } from "../../gateway/errorEnvelope.js";
import { REQUEST_ID_HEADER, resolveRequestId } from "../../gateway/requestContext.js";
import {
  authRepositoryFromConfig,
  sessionTokenFromRequest,
  type AuthFailure, sessionRefreshSink } from "../auth/identity.js";
import { spaceRepositoryFromConfig, type SpaceFailure } from "./repository.js";
import { registerSpaceOperationRoutes } from "./operationRoutes.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { spaceDetailPersonRead, spacePersonReads } from "./personReads.js";

function isFailure(value: unknown): value is AuthFailure {
  return Boolean(value && typeof value === "object" && "statusCode" in value);
}

function isSpaceFailure(value: unknown): value is SpaceFailure {
  return Boolean(value && typeof value === "object" && "statusCode" in value);
}

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  for (const entry of Object.values(spacePersonReads)) {
    registerPersonReadRoute(app, entry, async (request, reply) => {
      const auth = authRepositoryFromConfig(context.config);
      if (entry === spacePersonReads.members) {
        const requestId = resolveRequestId(request);
        reply.header(REQUEST_ID_HEADER, requestId);
        if (!auth || !spaceRepositoryFromConfig(context.config)) {
          sendErrorEnvelope(reply, 502, errorEnvelope("identity_db_unavailable", "Identity database is unavailable", requestId));
          return null;
        }
      }
      if (!auth || !spaceRepositoryFromConfig(context.config)) {
        reply.code(502).send({ detail: "Database unavailable" });
        return null;
      }
      const user = await auth.getCurrentUser(sessionTokenFromRequest(request), sessionRefreshSink(reply));
      if (isFailure(user)) {
        reply.code(user.statusCode).send({ detail: user.detail });
        return null;
      }
      return { userId: user.id, spaceId: params(request).spaceId ?? "" };
    }, () => spaceRepositoryFromConfig(context.config)!);
  }

  registerPersonReadRoute(app, spaceDetailPersonRead, async (request, reply) => {
    const requestId = resolveRequestId(request);
    reply.header(REQUEST_ID_HEADER, requestId);
    const repository = authRepositoryFromConfig(context.config);
    if (!repository) {
      sendErrorEnvelope(
        reply,
        502,
        errorEnvelope(
          "identity_db_unavailable",
          "Identity database is unavailable",
          requestId,
        ),
      );
      return null;
    }
    const user = await repository.getCurrentUser(sessionTokenFromRequest(request), sessionRefreshSink(reply));
    if (isFailure(user)) {
      reply.code(user.statusCode).send({ detail: user.detail });
      return null;
    }
    return { userId: user.id, spaceId: params(request).spaceId ?? "" };
  }, () => authRepositoryFromConfig(context.config)!);
  app.get("/api/v1/spaces/:spaceId/retrieval-settings", async (request, reply) => {
    const auth = authRepositoryFromConfig(context.config);
    const spaces = spaceRepositoryFromConfig(context.config);
    if (!auth || !spaces) return reply.code(502).send({ detail: "Database unavailable" });
    const user = await auth.getCurrentUser(sessionTokenFromRequest(request), sessionRefreshSink(reply));
    if (isFailure(user)) return reply.code(user.statusCode).send({ detail: user.detail });
    const result = await spaces.getRetrievalSettings(user.id, params(request).spaceId ?? "");
    if (isSpaceFailure(result)) return reply.code(result.statusCode).send({ detail: result.detail });
    return reply.send(result);
  });

  registerSpaceOperationRoutes(app, context);
}
