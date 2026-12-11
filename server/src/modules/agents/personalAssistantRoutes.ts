import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ConversationInputPartsSchema, PERSONAL_ASSISTANT_PUBLIC_FAILURE_CODES, PersonalAssistantModelSchema, type PersonalAssistantConversation, type PersonalAssistantPublicFailureCode, type PersonalAssistantReadResult, type RunStatus } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { readAccount } from "../systemActions/moduleReads.js";
import { dbPool, HttpError, jsonBody, parseBody, resolvePerson, sendRouteError, withQueryableTransaction, withRepeatableRead } from "../routeUtils/common.js";
import { conversationTurnTaken } from "../sessions/conversationRuntimeSessionRepository.js";
import { PgSessionRepository } from "../sessions/repository.js";
import { lockPersonalAssistant, personalAssistantModels, personalAssistantSession, personalAssistantSpace, queuePersonalAssistantText } from "./personalAssistant.js";
import { readPersonalAccountResults } from "./personalAccountRead.js";
import { personalAssistantLockKey, personalModelSources } from "./personalModelSources.js";

const turnBody = z.object({
  text: z.string().trim().max(16000),
  input_parts: ConversationInputPartsSchema.default([]),
  request_id: z.string().uuid(),
  // Sent by clients from before 2026-12-06 with what their composer showed. Accepted in any shape or length and never
  // read (each row is judged live, ADR 0013), so an older tab's turn is not refused for a list it can no longer
  // keep in step with (more Spaces than it once allowed, or fields it added).
  model_sources: z.unknown().optional(),
}).strict().refine(body => body.text || body.input_parts.length > 0, "Text or an input part is required");
const readBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tasks"), query: z.string().trim().max(256) }).strict(),
  z.object({ kind: z.literal("materials"), query: z.string().trim().min(1).max(256) }).strict(),
  z.object({ kind: z.literal("notifications") }).strict(),
]);
const page = z.object({
  offset: z.coerce.number().int().min(0).max(1000000).default(0),
  /** The browser's own send whose receipt it did not get: answered with whether its turn failed (`request`). */
  request_id: z.string().uuid().optional(),
}).strict();
/** Whether turn `r` failed (its chat completion `e`), as the conversation's `failed` reads it. */
const TURN_FAILED_SQL = "(r.status IN ('failed','orphaned') OR e.status='failed' AND r.status<>'cancelled')";
/** A turn's latest chat completion, as `e`. */
const TURN_COMPLETION_SQL = `LEFT JOIN LATERAL (
               SELECT status,error_code,metadata_json FROM run_events WHERE run_id=r.id AND space_id=r.space_id
                 AND event_type='chat_completed' ORDER BY event_index DESC LIMIT 1
             ) e ON true`;
const base = "/api/v1/me/assistant";
const pageSize = 50;

export function registerPersonalAssistantRoutes(app: FastifyInstance, config: ServerConfig) {
  app.get(base, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try {
      const { offset, request_id } = parseBody(page, request.query);
      // One REPEATABLE READ snapshot under the person's Assistant lock, as the
      // launch's own read (`withRepeatableRead`): every card's rows, page,
      // total and gates, and a first display's record, see one state.
      return await withRepeatableRead(dbPool(config), async (tx): Promise<PersonalAssistantConversation> => {
        await lockPersonalAssistant(tx, person.userId);
        const session = await personalAssistantSession(tx, person.userId);
        const personalSpaceId = session?.space_id ?? await personalAssistantSpace(tx, person.userId);
        const model_sources = personalSpaceId ? await personalModelSources(tx, person.userId, personalSpaceId) : [];
        if (!session) return { messages: [], has_older: false, busy: false, failed: false, model_sources };
        const messages = await new PgSessionRepository(tx)
          .listPersonalAssistantMessages(session.space_id, person.userId, pageSize + 1, offset);
        const visibleMessages = messages.slice(-pageSize);
        const accountReads = await readPersonalAccountResults(tx, {
          userId: person.userId, spaceId: session.space_id, sessionId: session.id,
        }, visibleMessages.flatMap(message => message.role === "user" && message.run_id ? [message.run_id] : []), config);
        const busy = await conversationTurnTaken(tx, session.space_id, session.id);
        const latest = (await tx.query<{ id: string; status: RunStatus; failed: boolean; stoppable: boolean; awaiting_review: boolean; reply_missing: boolean; failure_code: PersonalAssistantPublicFailureCode | null }>(
          `SELECT r.id, r.status, r.status IN ('queued','running','waiting_for_review','waiting_for_dependency') AS stoppable,
                  r.status = 'waiting_for_review' AS awaiting_review,
                  ${TURN_FAILED_SQL} AS failed,
                  -- Only a code the person can act on, and only as the failed turn's own completion names it.
                  CASE WHEN r.status='failed' AND e.status='failed' AND e.error_code=ANY($4::varchar[])
                    THEN e.error_code END AS failure_code,
                  (e.error_code='assistant_reply_missing' OR (e.status='succeeded'
                    AND (m.id IS NULL OR btrim(m.content)=''))) AS reply_missing
             FROM runs r ${TURN_COMPLETION_SQL}
             LEFT JOIN messages m ON m.id=e.metadata_json->>'assistant_message_id'
               AND m.run_id=r.id AND m.session_id=r.session_id AND m.space_id=r.space_id
            WHERE r.session_id=$1 AND r.space_id=$2 AND r.owner_user_id=$3 AND r.visibility='private'
              AND r.project_id IS NULL AND r.model_override_json->'chat_turn'->>'schema_version'='chat_turn.v1'
            ORDER BY r.created_at DESC,r.id DESC LIMIT 1`, [session.id, session.space_id, person.userId, PERSONAL_ASSISTANT_PUBLIC_FAILURE_CODES],
        )).rows[0];
        // The caller's own send whose receipt was lost, by the request id it minted: whether the turn it queued in
        // this conversation failed — never another turn's, and nothing of it but that (no text, code or Run).
        const sent = request_id ? (await tx.query<{ failed: boolean }>(
          `SELECT ${TURN_FAILED_SQL} AS failed
             FROM messages q JOIN runs r ON r.id=q.run_id AND r.space_id=q.space_id AND r.session_id=q.session_id ${TURN_COMPLETION_SQL}
            WHERE q.session_id=$1 AND q.space_id=$2 AND q.user_id=$3 AND q.role='user' AND q.metadata_json->>'personal_request_id'=$4
              AND r.owner_user_id=$3 AND r.visibility='private' AND r.project_id IS NULL
            LIMIT 1`, [session.id, session.space_id, person.userId, request_id],
        )).rows[0] : undefined;
        return {
          messages: visibleMessages.flatMap(({ id, role, content, input_parts, metadata_json, run_id }) =>
            role === "user" || role === "assistant" ? [{ id, role, content, input_parts,
              ...(role === "user" && run_id && accountReads.has(run_id) && { account_reads: accountReads.get(run_id) }),
              ...(role === "assistant" && metadata_json?.awaiting_answer === true && { awaiting_answer: true as const }),
            }] : []),
          session_id: session.id,
          has_older: messages.length > pageSize,
          busy, failed: latest?.failed === true || latest?.reply_missing === true, model_sources,
          ...(latest && { latest_run: {
            id: latest.id, space_id: session.space_id, status: latest.status,
            ...(latest.reply_missing && { reply_missing: true }), ...(latest.failure_code && { failure_code: latest.failure_code }),
            stoppable: latest.stoppable, awaiting_review: latest.awaiting_review,
          } }),
          ...(request_id && sent && { request: { request_id, failed: sent.failed === true } }),
        };
      }, {
        lockKey: personalAssistantLockKey(person.userId),
        onExhausted: () => new HttpError(409, "The conversation changed while it was read; reload it."),
      });
    } catch (error) { return sendRouteError(reply, error); }
  });
  app.get(base + "/latest-reply", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try {
      const db = dbPool(config);
      const spaceId = await personalAssistantSpace(db, person.userId);
      if (!spaceId) return { reply_id: null };
      const sessions = new PgSessionRepository(db);
      const session = await sessions.getWechatPersonalSession(spaceId, person.userId);
      return { reply_id: session ? await sessions.latestPersonalAssistantReplyId(spaceId, session.id, person.userId) : null };
    } catch (error) { return sendRouteError(reply, error); }
  });
  app.post(base + "/turns", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try {
      const body = parseBody(turnBody, jsonBody(request));
      const turn = await withQueryableTransaction(dbPool(config), async tx => {
        const queued = await queuePersonalAssistantText(tx, config, person.userId, body.text, {
          requestId: body.request_id, inputParts: body.input_parts,
        });
        if (!queued) throw new HttpError(422, "No eligible personal assistant model is available");
        return queued;
      });
      return reply.code(202).send({ run_id: turn.run_id });
    } catch (error) { return sendRouteError(reply, error); }
  });
  app.route({
    method: ["GET", "PUT"], url: base + "/model",
    handler: async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const person = await resolvePerson(config, request, reply);
      if (!person) return reply;
      try {
        const db = dbPool(config);
        if (request.method === "GET") return await personalAssistantModels(db, config, person.userId);
        const selection = parseBody(PersonalAssistantModelSchema, jsonBody(request));
        return await withQueryableTransaction(db, async tx => {
          await lockPersonalAssistant(tx, person.userId);
          return personalAssistantModels(tx, config, person.userId, selection);
        });
      } catch (error) { return sendRouteError(reply, error); }
    },
  });
  app.post(base + "/reads", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try {
      const input = parseBody(readBody, jsonBody(request));
      return await withQueryableTransaction(dbPool(config), async (tx): Promise<PersonalAssistantReadResult> => {
        if (!await personalAssistantSpace(tx, person.userId)) throw new HttpError(404, "Personal Space unavailable");
        // The tab's rows keep their shape: a tasks row's `space_id` is the Assistant's attribution, not the tab's.
        return { items: (await readAccount(tx, person, input)).items.map(({ title, space, text }) => ({ title, space, text })) };
      });
    } catch (error) { return sendRouteError(reply, error); }
  });
}
