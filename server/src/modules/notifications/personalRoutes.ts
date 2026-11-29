import { wechatModelSettings } from "./wechatModelSettings.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { ServerConfig } from "../../config.js";
import { dbPool, HttpError, jsonBody, parseBody, resolveIdentity, resolvePerson, sendRouteError } from "../routeUtils/common.js";
import { ILinkError } from "./ilink.js";
import { projectNotificationPreferences } from "./projectDelivery.js";
import { WechatRoomBridge } from "./wechatRoomBridge.js";
import { readWechatResult } from "./wechatLookup.js";
import { WechatConnector } from "./wechatConnector.js";

const connectorPath = "/api/v1/me/connectors/wechat";
const preferencesPath = "/api/v1/projects/:projectId/notification-preferences";
const pollBody = z.object({ id: z.string().uuid(), pin: z.string().regex(/^\d{4,8}$/).optional() }).strict();
const modelId = z.string().trim().min(1).max(256);
const replyModelBody = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("automatic") }).strict(),
  z.object({ mode: z.literal("cli"), runtime_profile_id: z.string().uuid(), model: modelId, fallback: z.boolean() }).strict(),
]);
const preferenceBody = z.object({ wechat: z.boolean() }).strict();

function connectorError(reply: FastifyReply, error: unknown) {
  if (error instanceof ILinkError) {
    return reply.code(error.sessionExpired ? 409 : 502).send({
      detail: error.sessionExpired ? "WeChat session expired. Disconnect and scan again." : "WeChat iLink did not complete the request.",
    });
  }
  return sendRouteError(reply, error);
}

export function registerPersonalNotificationRoutes(app: FastifyInstance, config: ServerConfig): void {
  app.get(connectorPath, async (request, reply) => {
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    return new WechatConnector(dbPool(config), config).state(person.userId);
  });
  app.get<{ Params: { id: string } }>(connectorPath + "/results/:id", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try {
      const { id } = request.params;
      if (!z.string().uuid().safeParse(id).success) throw new HttpError(404, "WeChat result unavailable");
      return await readWechatResult(dbPool(config), person.userId, id);
    } catch (error) { return connectorError(reply, error); }
  });
  app.post(connectorPath + "/binding", async (request, reply) => {
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    reply.header("Cache-Control", "no-store");
    try { return await new WechatConnector(dbPool(config), config).start(person.userId); }
    catch (error) { return connectorError(reply, error); }
  });
  app.post(connectorPath + "/binding/poll", async (request, reply) => {
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try {
      const body = parseBody(pollBody, jsonBody(request));
      return await new WechatConnector(dbPool(config), config).poll(person.userId, body.id, body.pin);
    } catch (error) { return connectorError(reply, error); }
  });
  app.post(connectorPath + "/binding/cancel", async (request, reply) => {
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try {
      const { id } = parseBody(pollBody.omit({ pin: true }), jsonBody(request));
      return await new WechatConnector(dbPool(config), config).cancel(person.userId, id);
    } catch (error) { return sendRouteError(reply, error); }
  });
  app.post(connectorPath + "/context", async (request, reply) => {
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try { return await new WechatRoomBridge(dbPool(config), config).receive(person.userId); }
    catch (error) { return connectorError(reply, error); }
  });
  app.route({
    method: ["GET", "PUT"], url: connectorPath + "/model",
    handler: async (request, reply) => {
      const person = await resolvePerson(config, request, reply);
      if (!person) return reply;
      reply.header("Cache-Control", "no-store");
      try {
        const update = request.method === "PUT" ? parseBody(replyModelBody, jsonBody(request)) : undefined;
        return await wechatModelSettings(dbPool(config), config, person.userId, update);
      } catch (error) { return connectorError(reply, error); }
    },
  });
  app.delete(connectorPath, async (request, reply) => {
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    return new WechatConnector(dbPool(config), config).disconnect(person.userId);
  });
  app.route<{ Params: { projectId: string } }>({
    method: ["GET", "PUT"], url: preferencesPath,
    handler: async (request, reply) => {
      const identity = await resolveIdentity(config, request, reply);
      if (!identity) return reply;
      try {
        const { projectId } = request.params;
        if (!z.string().uuid().safeParse(projectId).success) throw new HttpError(404, "Project not found");
        const update = request.method === "PUT" ? parseBody(preferenceBody, jsonBody(request)).wechat : undefined;
        return await projectNotificationPreferences(dbPool(config), identity, projectId, update);
      } catch (error) { return sendRouteError(reply, error); }
    },
  });
}
