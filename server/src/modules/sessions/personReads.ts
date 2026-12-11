import { HttpError, type Queryable } from "../routeUtils/common.js";
import { personReadEntry, type PersonReadInput } from "../systemActions/personReadEntry.js";
import { rowTextWindow } from "../systemActions/rowTextPassage.js";
import { PgSessionRepository } from "./repository.js";
import { SETTINGS_KEYS } from "../settings/keys.js";
import { readVoiceTranscriptionPolicy } from "../settings/voiceTranscription.js";

export type SessionReader = Pick<PgSessionRepository, "listSessions" | "getSession" | "listMessages" | "messageById">;
const deps = (db: Queryable): SessionReader => new PgSessionRepository(db);

function page(q: PersonReadInput["query"], opts: { limit: number; maxLimit: number }) {
  const limit = integer(q.limit, opts.limit);
  const offset = integer(q.offset, 0);
  if (limit === null || limit < 0 || limit > opts.maxLimit) throw new HttpError(422, `limit must be between 0 and ${opts.maxLimit}`);
  if (offset === null || offset < 0) throw new HttpError(422, "offset must be non-negative");
  return { limit, offset };
}

function integer(value: string | undefined, fallback: number): number | null {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

export const sessionPersonReads = {
  list: personReadEntry({
    id: "sessions.list", resource: "session", limitQuery: true, url: "/api/v1/sessions", deps,
    read: (repository, identity, { query: q }) => {
      const { limit, offset } = page(q, { limit: 50, maxLimit: 200 });
      return repository.listSessions(identity.spaceId, identity.userId, limit, offset);
    },
  }),
  get: personReadEntry({
    id: "sessions.get", resource: "session", url: "/api/v1/sessions/:sessionId", deps,
    read: async (repository, identity, { params }) => {
      const session = await repository.getSession(identity.spaceId, identity.userId, params.sessionId ?? "");
      if (!session) throw new HttpError(404, "Session not found");
      return session;
    },
  }),
  messages: personReadEntry({
    // A page is the newest `limit` after `offset`, oldest first (`loadMessagePage`): a smaller page at the same `offset`
    // is this page's tail, so a page too large for the model is offered the size whose tail fits. A message too large to
    // give even alone (a long Agent reply, or one whose action previews alone fill the budget) is offered by its
    // `message_id`, read one passage of its text at a time (`rowPassage`, as a Room transcript's long message is) with its
    // bounded fields alone: the model path and the person's card alone honour `message_id` — the one message through the
    // same transcript projection and chat gate (`messageById`), wherever it is on the visible branch, and within the same
    // `reply_to_run` or `view` filter when the offer is merged into a filtered read (a message outside it is not given) —
    // so the browser route's contract is unchanged.
    id: "sessions.messages", resource: "message", limitQuery: true, pagedKeepsNewest: true, url: "/api/v1/sessions/:sessionId/messages", deps,
    rowPassage: { idQuery: "message_id", field: "content", fields: ["id", "session_id", "space_id", "role", "user_id", "sender_agent_id", "run_id", "parent_message_id", "created_at"] },
    read: async (repository, identity, { params, query: q, model, redisplay }) => {
      const { view, reply_to_run: replyToRun } = q;
      if (replyToRun !== undefined && (typeof replyToRun !== "string" || !replyToRun.trim() || view !== undefined)) {
        throw new HttpError(422, "Invalid reply filter");
      }
      if (view !== undefined && view !== "workspace_integration") throw new HttpError(422, "Unknown message view");
      const filter = replyToRun ? { replyToRun } : view;
      if ((model || redisplay) && q.message_id !== undefined) {
        if (model) rowTextWindow(q, "message_id");
        if (!q.message_id.trim()) throw new HttpError(422, "message_id names one message");
        if (!await repository.getSession(identity.spaceId, identity.userId, params.sessionId ?? "")) throw new HttpError(404, "Session not found");
        const message = await repository.messageById(identity.spaceId, identity.userId, params.sessionId ?? "", q.message_id, filter);
        return message ? [message] : [];
      }
      const { limit, offset } = page(q, { limit: 100, maxLimit: 500 });
      const messages = await repository.listMessages(identity.spaceId, identity.userId, params.sessionId ?? "", limit, offset, filter);
      if (messages === null) throw new HttpError(404, "Session not found");
      return messages;
    },
  }),
};

/**
 * Whether voice transcription is available for conversation drafts (`GET /api/v1/conversation-inputs/voice`), which
 * every signed-in member reads: the instance switch alone as `{ available }` — never the provider, model, key or
 * cleanup binding the setting also holds, and no probe of the provider. Attributed as one `server_setting` pointer,
 * the setting's own key, like the notification webhook policy (`notifications/personReads.ts`).
 */
export const voiceInputPersonRead = personReadEntry({
  id: "conversation_inputs.voice", resource: "server_setting", url: "/api/v1/conversation-inputs/voice",
  cacheControl: "private, no-store",
  deps: (db: Queryable) => db,
  pointers: () => [{ resource_type: "server_setting", id: SETTINGS_KEYS.instanceVoiceTranscription }],
  read: async db => ({ available: (await readVoiceTranscriptionPolicy(db)).enabled }),
});
