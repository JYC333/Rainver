import { GMAIL_MANUAL_REVOCATION_URL, GmailConnectorStateSchema, GmailMailboxVersionSchema, GmailOAuthStartInputSchema, GmailProjectAccessChangeSchema } from "@rainver/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ServerConfig } from "../../../config.js";
import { resolveRequestId } from "../../../gateway/requestContext.js";
import { dbPool, jsonBody, parseBody, resolvePerson, sendRouteError, withQueryableTransaction } from "../../routeUtils/common.js";
import { hidden, OperationError } from "../../systemActions/operations/errors.js";
import { assertGmailMailboxVersion, changeGmailProjectAccess, gmailConnectorState, lockOwnedGmailMailbox } from "./gmailConnector.js";
import { disconnectGmailConnectionIn, forgetGmailConnectionIn } from "./gmailConnections.js";
import { lockGmailOwner } from "./gmailOwnerLock.js";
import { GmailLifecycleError, startGmailOAuth } from "./gmailOAuthFlow.js";

const base = "/api/v1/me/connectors/gmail";

export function registerGmailConnectorRoutes(app: FastifyInstance, config: ServerConfig) {
  const person = (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("referrer-policy", "no-referrer");
    return resolvePerson(config, request, reply);
  };
  const sendError = (error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    const requestId = resolveRequestId(request);
    if (error instanceof OperationError) return reply.code(error.httpStatus).send(error.body(requestId));
    if (error instanceof GmailLifecycleError) return reply.code(error.statusCode).send({ error: { code: error.code, request_id: requestId } });
    return sendRouteError(reply, error);
  };

  app.get(base, async (request, reply) => {
    const owner = await person(request, reply);
    if (!owner) return reply;
    return GmailConnectorStateSchema.parse(await gmailConnectorState(dbPool(config), config, owner.userId));
  });

  app.post(base + "/oauth/start", async (request, reply) => {
    const owner = await person(request, reply);
    if (!owner) return reply;
    try {
      const input = parseBody(GmailOAuthStartInputSchema, jsonBody(request));
      const { userId } = owner;
      const row = (await dbPool(config).query<{ id: string }>(`SELECT s.id FROM spaces s
        JOIN space_memberships m ON m.space_id=s.id AND m.user_id=$1 AND m.status='active'
        ORDER BY (s.type='personal' AND m.role='owner') DESC,m.created_at,m.id LIMIT 1`, [userId])).rows[0];
      if (!row) throw hidden();
      return await startGmailOAuth(config, dbPool(config), {
        userId, spaceId: row.id, reconnectConnectionId: input.reconnect_connection_id, accountSettings: true,
      });
    } catch (error) { return sendError(error, request, reply); }
  });

  app.put<{ Params: { connectionId: string } }>(base + "/:connectionId/projects", async (request, reply) => {
    const owner = await person(request, reply);
    if (!owner) return reply;
    try {
      const input = parseBody(GmailProjectAccessChangeSchema, jsonBody(request));
      await withQueryableTransaction(dbPool(config), db =>
        changeGmailProjectAccess(db, config, owner.userId, request.params.connectionId, input));
      return reply.code(204).send();
    } catch (error) { return sendError(error, request, reply); }
  });

  const lifecycle = (remove: boolean) => async (request: FastifyRequest<{ Params: { connectionId: string } }>, reply: FastifyReply) => {
    const owner = await person(request, reply);
    if (!owner) return reply;
    try {
      const { connected_at } = parseBody(GmailMailboxVersionSchema, jsonBody(request));
      const { userId } = owner;
      const result = await withQueryableTransaction(dbPool(config), async db => {
        if (!(await db.query(`SELECT 1 FROM users WHERE id=$1 AND status='active' FOR SHARE`, [userId])).rows.length) throw hidden();
        await lockGmailOwner(db, owner);
        const row = await lockOwnedGmailMailbox(db, userId, request.params.connectionId);
        assertGmailMailboxVersion(row, connected_at);
        const identity = { userId, spaceId: row.space_id };
        if (remove) {
          await forgetGmailConnectionIn(db, identity, row.id);
          return null;
        }
        if (row.status === "disconnected") return {
          connection_id: row.id, space_id: row.space_id, generation: row.generation, status: "disconnected",
          remote_revocation: "not_requested", manual_revocation_url: GMAIL_MANUAL_REVOCATION_URL,
        };
        return disconnectGmailConnectionIn(db, identity, row.id);
      });
      return result === null ? reply.code(204).send() : reply.send(result);
    } catch (error) { return sendError(error, request, reply); }
  };
  app.post(base + "/:connectionId/disconnect", lifecycle(false));
  app.delete(base + "/:connectionId", lifecycle(true));
}
