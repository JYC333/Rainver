import { registerOperationAdapters } from "../systemActions/operations/routeAdapter.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ConversationInputPartsSchema, INFORMATION_FOLLOW_PROPOSAL, PERSONAL_ASSISTANT_PUBLIC_FAILURE_CODES, PersonalAssistantModelSchema, type PersonalAssistantConversation, type PersonalAssistantPublicFailureCode, type PersonalAssistantReadResult, type RunStatus } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { readAccount } from "../systemActions/moduleReads.js";
import { dbPool, HttpError, jsonBody, parseBody, resolvePerson, sendRouteError, withQueryableTransaction, withRepeatableRead } from "../routeUtils/common.js";
import { withPersonalSendTransaction } from "./personalSendTransaction.js";
import { personalBusy, pendingPersonal, sendPersonal } from "./personalConversationQueue.js";
import { invitationNames, readRoster, ASSISTANT } from "./privateParticipants.js";
import { PgSessionRepository } from "../sessions/repository.js";
import { lockPersonalAssistant, personalAssistantModels, personalAssistantSession, personalAssistantSpace } from "./personalAssistant.js";
import { readPersonalAccountResults } from "./personalAccountRead.js";
import { loadChatActionPreviewsByRunIds } from "./projectChatActionPreviews.js";
import { personalAssistantLockKey, personalModelSources } from "./personalModelSources.js";

const turnBody = z.object({
  text: z.string().trim().max(16000),
  literal: z.literal(true).optional(),
  typed_end: z.number().int().positive().optional(),
  queue: z.boolean().optional(),
  after_run_id: z.string().min(1).max(36).optional(),
  routing_revision: z.string().min(1).max(36).optional(),
  participant_revision: z.string().min(1).max(36).optional(),
  withdraw: z.string().uuid().optional(),
  input_parts: ConversationInputPartsSchema.default([]),
  session_id: z.string().uuid().optional(),
  request_id: z.string().uuid(),
  // Sent by clients from before 2026-12-06 with what their composer showed. Accepted in any shape or length and never
  // read (each row is judged live, ADR 0013), so an older tab's turn is not refused for a list it can no longer
  // keep in step with (more Spaces than it once allowed, or fields it added).
  model_sources: z.unknown().optional(),
}).strict().refine(body => body.typed_end === undefined ||
  (body.literal && body.routing_revision && body.typed_end <= body.text.length),
  "Invalid typed prefix").refine(body => !body.participant_revision || !(body.literal || body.queue || body.routing_revision || body.after_run_id),
  "Send a participant instruction separately").refine(body => !body.withdraw || (!body.text && !body.input_parts.length && !body.queue && !body.participant_revision),
  "Withdraw a pending request separately").refine(body => body.withdraw || body.text || body.input_parts.length > 0, "Text or an input part is required");
const readBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tasks"), query: z.string().trim().max(256) }).strict(),
  z.object({ kind: z.literal("materials"), query: z.string().trim().min(1).max(256) }).strict(),
  z.object({ kind: z.literal("notifications") }).strict(),
]);
const page = z.object({
  offset: z.coerce.number().int().min(0).max(1000000).default(0),
  /** The browser's own send whose receipt it did not get: answered with whether its turn failed (`request`). */
  session_id: z.string().uuid().optional(),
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
  registerOperationAdapters(app, config, [
    { method: "POST", url: base + "/threads/link", operation: "assistant.thread.link", admission: "person" },
    { method: "POST", url: base + "/transfer/preview", operation: "assistant.transfer.preview", admission: "person" },
    { method: "POST", url: base + "/transfer/send", operation: "assistant.transfer.send", admission: "person" },

    { method: "POST", url: base + "/threads", operation: "assistant.thread.create", admission: "person" },
  ]);
  app.get(base + "/threads", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try {
      return await withQueryableTransaction(dbPool(config), async tx => {
        const space = await personalAssistantSpace(tx, person.userId);
        if (!space) throw new HttpError(404, "Personal Space unavailable");
        const rows = await new PgSessionRepository(tx).listPrivateAssistantThreads(space, person.userId);
        return { items: rows.filter(row => !row.primary), primary: rows.find(row => row.primary) };
      });
    } catch (error) { return sendRouteError(reply, error); }
  });
  app.get(base, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try {
      const { offset, request_id, session_id } = parseBody(page, request.query);
      // One REPEATABLE READ snapshot under the person's Assistant lock, as the
      // launch's own read (`withRepeatableRead`): every card's rows, page,
      // total and gates, and a first display's record, see one state.
      return await withRepeatableRead(dbPool(config), async (tx): Promise<PersonalAssistantConversation> => {
        await lockPersonalAssistant(tx, person.userId);
        const session = await personalAssistantSession(tx, person.userId, session_id);
        const personalSpaceId = session?.space_id ?? await personalAssistantSpace(tx, person.userId);
        const model_sources = personalSpaceId ? await personalModelSources(tx, person.userId, personalSpaceId) : [];
        const invitation_names = personalSpaceId ? await invitationNames(tx, personalSpaceId, person.userId) : [];
        if (!session) return { messages: [], has_older: false, busy: false, failed: false, model_sources,
          participants: { invitation_names, revision: "initial", chair: ASSISTANT, members: [ASSISTANT] } };
        const scope = { spaceId: session.space_id, sessionId: session.id, userId: person.userId };
        const roster = await readRoster(tx,scope);
        const pending = await pendingPersonal(tx,scope);
        const messages = await new PgSessionRepository(tx)
          .listPersonalAssistantMessages(session.space_id, person.userId, pageSize + 1, offset, session.id, true);
        const visibleMessages = messages.slice(-pageSize);
        const accountReads = await readPersonalAccountResults(tx, {
          userId: person.userId, spaceId: session.space_id, sessionId: session.id,
        }, visibleMessages.flatMap(message => message.role === "user" && message.run_id ? [message.run_id] : []), config);
        // The owner's own follow cards each turn drafted, under that turn's reply (or its request until it replies).
        const turnRuns = [...new Set(visibleMessages.flatMap(message => message.run_id ? [message.run_id] : []))];
        const loaded = await loadChatActionPreviewsByRunIds(tx, session.space_id, turnRuns);
        const cardRuns = new Map<string, NonNullable<ReturnType<typeof loaded.get>>>();
        for (const [runId, previews] of loaded) {
          const own = previews.filter(preview => preview.proposal_type === INFORMATION_FOLLOW_PROPOSAL && preview.proposal_id && preview.decidable_by_user_id === person.userId);
          if (own.length) cardRuns.set(runId, own);
        }
        const cardMessage = new Map<string, string>();
        for (const message of visibleMessages) {
          if (!message.run_id || !cardRuns.has(message.run_id)) continue;
          if (message.role === "assistant" || !cardMessage.has(message.run_id)) cardMessage.set(message.run_id, message.id);
        }
        const busy = await personalBusy(tx,scope,roster);
        const names = new Map((await tx.query<{id:string;name:string}>(
          `SELECT DISTINCT child.id,child.title AS name FROM personal_conversation_sends send
             JOIN sessions child ON child.id=send.target_id AND child.user_id=$3 AND child.space_id=$2
            WHERE send.session_id=$1 AND send.space_id=$2 AND child.id<>$1`,
          [session.id,session.space_id,person.userId])).rows.map(row=>[row.id,row.name]));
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
            WHERE (r.session_id=$1 OR EXISTS (SELECT 1 FROM personal_conversation_sends send
              WHERE send.session_id=$1 AND send.space_id=$2 AND send.run_id=r.id AND send.target_id=r.session_id))
              AND r.space_id=$2 AND r.owner_user_id=$3 AND r.visibility='private'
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
          participants: { invitation_names, revision:roster.revision, members:[ASSISTANT,...roster.members.map(m=>m.name)],
            chair: roster.members.find(m=>m.sessionId===roster.chair)?.name ?? ASSISTANT },
          queue: pending.map(item=>({request_id:item.request_id,text:item.content,
            recipient:item.target_id===session.id ? ASSISTANT : names.get(item.target_id),status:item.status==="failed"?"failed" as const:"queued" as const})),
          messages: visibleMessages.flatMap(({ id, session_id, role, content, input_parts, metadata_json, run_id }) =>
            role === "user" || role === "assistant" ? [{ id, role, content, input_parts, ...(names.has(session_id) && {participant:names.get(session_id)}),
              ...(role === "user" && run_id && accountReads.has(run_id) && { account_reads: accountReads.get(run_id) }),
              ...(role === "assistant" && metadata_json?.awaiting_answer === true && { awaiting_answer: true as const }),
              ...(run_id && cardMessage.get(run_id) === id && { action_previews: cardRuns.get(run_id) }),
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
  app.post(base + "/turns", { config: { work: "critical" } }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try {
      const body = parseBody(turnBody, jsonBody(request));
      const turn = await withPersonalSendTransaction(dbPool(config), tx => sendPersonal(tx,config,person.userId,body));
      return reply.code(202).send(turn);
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
