import { registerOperationAdapters, type OperationAdapterRoute } from "../systemActions/operations/routeAdapter.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import {
  optionalString,
  params,
  parsePage,
  query,
  resolveIdentity,
  sendRouteError, requiredString } from "../routeUtils/common.js";
import { RoomService } from "./service.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { roomConversationPersonReads, roomPersonReads } from "./personReads.js";

type RoomServicePort = Pick<
  RoomService,
  | "listRooms"
  | "getRoom"
  | "getProjectMainline"
  | "listProjectConversations"
  | "listProjectRooms"
  | "listAgentCandidates"
  | "listInvitations"
  | "listPendingApprovals"
  | "listConversations"
  | "listConversationRecords"
  | "listMessages"
  | "listModelMessages"
>;
type RoomServiceFactory = (context: ModuleContext) => RoomServicePort;
let serviceFactoryOverride: RoomServiceFactory | null = null;

export function __setRoomServiceFactoryForTests(
  factory: RoomServiceFactory | null,
): void {
  serviceFactoryOverride = factory;
}

function service(context: ModuleContext): RoomServicePort {
  return serviceFactoryOverride?.(context) ?? RoomService.fromConfig(context.config);
}

/** Retained Room URLs; each is a formal adapter for one core operation. */
export function roomOperationRoutes(): readonly OperationAdapterRoute[] {
  const room = { roomId: "room_id" };
  const conversation = { roomId: "room_id", sessionId: "session_id" };
  return [
    { method: "POST", url: "/api/v1/rooms", operation: "room.create" },
    { method: "POST", url: "/api/v1/rooms/:roomId/agents", operation: "room.agent.add", params: room },
    { method: "POST", url: "/api/v1/rooms/:roomId/agent-presets", operation: "room.agent.add_preset", params: room },
    { method: "DELETE", url: "/api/v1/rooms/:roomId/agents/:agentId", operation: "room.agent.remove", params: { ...room, agentId: "agent_id" } },
    { method: "POST", url: "/api/v1/rooms/:roomId/agents/:agentId/reset-context", operation: "room.agent.reset_context", params: { ...room, agentId: "agent_id" } },
    { method: "POST", url: "/api/v1/rooms/:roomId/agents/:agentId/summarize-context", operation: "room.agent.summarize_context", params: { ...room, agentId: "agent_id" } },
    { method: "POST", url: "/api/v1/rooms/:roomId/agents/:agentId/restart-from-summary", operation: "room.agent.restart_from_summary", params: { ...room, agentId: "agent_id" } },
    { method: "POST", url: "/api/v1/rooms/:roomId/invitations", operation: "room.invitation.create", params: room },
    { method: "POST", url: "/api/v1/rooms/:roomId/invitations/:invitationId/decision", operation: "room.invitation.decide", params: { ...room, invitationId: "invitation_id" } },
    { method: "DELETE", url: "/api/v1/rooms/:roomId/members/:userId", operation: "room.member.remove", params: { ...room, userId: "user_id" } },
    { method: "POST", url: "/api/v1/rooms/:roomId/owner-transfer", operation: "room.owner.transfer", params: room },
    { method: "POST", url: "/api/v1/rooms/:roomId/owner-claim", operation: "room.owner.claim", params: room },
    { method: "POST", url: "/api/v1/rooms/:roomId/conversations/:sessionId/archive", operation: "room.conversation.archive", params: conversation },
    { method: "POST", url: "/api/v1/rooms/:roomId/conversations/:sessionId/restore", operation: "room.conversation.restore", params: conversation },
    { method: "POST", url: "/api/v1/rooms/:roomId/conversations/:sessionId/restore-deleted", operation: "room.conversation.restore_deleted", params: conversation },
    { method: "DELETE", url: "/api/v1/rooms/:roomId/conversations/:sessionId", operation: "room.conversation.delete", params: conversation },
    { method: "POST", url: "/api/v1/rooms/:roomId/conversations", operation: "room.conversation.create", params: room },
    { method: "POST", url: "/api/v1/rooms/:roomId/conversations/:sessionId/references", operation: "room.conversation.attach_references", params: conversation },
    { method: "POST", url: "/api/v1/rooms/:roomId/conversations/:sessionId/messages", operation: "room.message.send", params: conversation },
    { method: "DELETE", url: "/api/v1/rooms/:roomId/conversations/:sessionId/queued-messages/:queuedId", operation: "room.message.withdraw_queued", params: { ...conversation, queuedId: "queued_id" } },
    { method: "POST", url: "/api/v1/rooms/:roomId/conversations/:sessionId/retry", operation: "room.message.retry", params: conversation },
    { method: "POST", url: "/api/v1/rooms/:roomId/conversations/:sessionId/proposal-continuations", operation: "room.message.continue_after_proposal", params: conversation },
    { method: "POST", url: "/api/v1/rooms/:roomId/conversations/:sessionId/quota/continue", operation: "room.quota.continue", params: conversation },
    { method: "POST", url: "/api/v1/rooms/:roomId/conversations/:sessionId/discussions", operation: "room.discussion.start", params: conversation },
    { method: "POST", url: "/api/v1/rooms/:roomId/conversations/:sessionId/discussions/:discussionId/stop", operation: "room.discussion.stop", params: { ...conversation, discussionId: "discussion_id" } },
    { method: "POST", url: "/api/v1/rooms/:roomId/conversations/:sessionId/discussions/:discussionId/extend", operation: "room.discussion.extend", params: { ...conversation, discussionId: "discussion_id" } },
  ];
}

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {

  // Shared with the Web personal Assistant; the test service seam still applies.
  const personIdentity = (request: FastifyRequest, reply: FastifyReply) => resolveIdentity(context.config, request, reply);
  registerPersonReadRoute(app, roomPersonReads.list, personIdentity, () => service(context));

  app.get("/api/v1/rooms/pending-approvals", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await service(context).listPendingApprovals(
        identity,
        parsePage(query(request), 50),
      ));
    } catch (error) {
      return sendRoomError(reply, error);
    }
  });

  registerPersonReadRoute(app, roomPersonReads.get, personIdentity, () => service(context));

  app.get("/api/v1/projects/:projectId/mainline-room", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const projectId = requiredString(params(request).projectId, "project_id");
      return reply.send(await service(context).getProjectMainline(identity, projectId));
    } catch (error) {
      return sendRoomError(reply, error);
    }
  });

  app.get("/api/v1/projects/:projectId/rooms", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const projectId = requiredString(params(request).projectId, "project_id");
      const page = parsePage(query(request), 50);
      return reply.send(await service(context).listProjectRooms(identity, projectId, page));
    } catch (error) {
      return sendRoomError(reply, error);
    }
  });

  app.get("/api/v1/projects/:projectId/conversations", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const projectId = requiredString(params(request).projectId, "project_id");
      const page = parsePage(query(request), 50);
      // `enrol=false`: a pure directory read that never joins the mainline or changes a roster.
      const enrol = query(request).enrol !== "false";
      return reply.send(await service(context).listProjectConversations(identity, projectId, { ...page, enrol }));
    } catch (error) {
      return sendRoomError(reply, error);
    }
  });

  app.get("/api/v1/rooms/:roomId/agent-candidates", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await service(context).listAgentCandidates(
        identity,
        roomId(request),
        {
          ...parsePage(query(request), 50),
          q: optionalString(query(request).q) ?? null,
          source_role_id: optionalString(query(request).source_role_id) ?? null,
        },
      ));
    } catch (error) {
      return sendRoomError(reply, error);
    }
  });







  app.get("/api/v1/rooms/:roomId/invitations", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      // `invitation_id` reads one exact invitation (a command receipt's), under the same access as the page.
      const invitationId = query(request).invitation_id;
      return reply.send(await service(context).listInvitations(
        identity,
        roomId(request),
        { ...parsePage(query(request), 50), ...(invitationId ? { invitation_id: invitationId } : {}) },
      ));
    } catch (error) {
      return sendRoomError(reply, error);
    }
  });






  // Shared with the Web personal Assistant: the same reads, refusals and paging (`roomConversationPersonReads`).
  registerPersonReadRoute(app, roomConversationPersonReads.conversations, personIdentity, () => service(context));
  registerPersonReadRoute(app, roomConversationPersonReads.messages, personIdentity, () => service(context));
  registerOperationAdapters(app, context.config, roomOperationRoutes());
}

function roomId(request: FastifyRequest): string {
  return params(request).roomId ?? "";
}

function sendRoomError(reply: Parameters<typeof sendRouteError>[0], error: unknown) {
  if (error instanceof Error && error.name === "ZodError") {
    return reply.code(422).send({ detail: error.message });
  }
  return sendRouteError(reply, error);
}
