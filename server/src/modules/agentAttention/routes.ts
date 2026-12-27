import {registerOperationAdapters} from '../systemActions/operations/routeAdapter.js';
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AgentAttentionConversationQuerySchema, AgentAttentionItemResultsQuerySchema, AgentAttentionQuerySchema, ATTENTION_CONVERSATIONS_HEADER, ATTENTION_OUTLINE_HEADER, CONVERSATION_STATUS_BATCH, IdSchema } from "@rainver/protocol";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, parseBody, resolveIdentity, resolvePerson, sendRouteError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { assertConversationReadable } from "../sessions/index.js";
import { framePage, readAttentionPage, readAttentionSnapshot, readConversationStatuses } from "./snapshot.js";
import { AgentAttentionRepository } from "./repository.js";
import { boundWork, conversationSlice, resultPage } from "./readModel.js";
import { findOwningWork, findWork, loadWorks } from "./readStateService.js";
const itemQuery = z.object({
  space_id: IdSchema,
  kind: z.enum(['task', 'session', 'agent_group', 'run']),
  source_id: IdSchema,
  runs_cursor: z.string().min(1).max(2048).optional()
}).strict();
/** `conversation=<space id>:<session id>`, repeated. */
const statusQuery = z.object({
  conversation: z.preprocess(value => Array.isArray(value) ? value : [value],
    z.array(z.string().regex(/^[^:]+:.+$/).max(512)).min(1).max(CONVERSATION_STATUS_BATCH)),
}).strict();
export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  app.get('/api/v1/me/agent-attention/snapshot', async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const result = await readAttentionSnapshot(dbPool(context.config), identity.userId);
      const query = request.query as { reading_receipts?: string; activity?: string; unread_prompt?: string; conversations?: string; known_version?: string };
      // Read and judged all the same; a reader that holds this version, which covers the statuses too, is spared the page it already has.
      const page = query.known_version === result.version ? null : framePage(result.page, { readingReceipts: query.reading_receipts === '1', activity: query.activity === '1',
        unreadPrompt: query.unread_prompt === '1', conversations: query.conversations === '1' });
      return reply.send({ type: 'attention.snapshot', seq: 1, page, version: result.version, unread_count: result.unread_count, notices: [] });
    } catch (error) { return sendRouteError(reply, error); }
  });
  app.get('/api/v1/me/agent-attention', async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const query = parseBody(AgentAttentionQuerySchema, request.query), outline = request.headers[ATTENTION_OUTLINE_HEADER] === '1';
      const { conversations, version, unread_count, ...page } = await readAttentionPage(dbPool(context.config), identity.userId, query, outline);
      return reply.send(request.headers[ATTENTION_CONVERSATIONS_HEADER] === '1' ? { ...page, conversations, version, unread_count } : outline ? { ...page, conversations } : page);
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
  // The statuses every conversation list shows, for exactly the rows it shows, in one read.
  app.get('/api/v1/me/agent-attention/conversation-status', async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const { conversation } = parseBody(statusQuery, request.query);
      const answer = await readConversationStatuses(dbPool(context.config), identity.userId, conversation.map(value => {
        const split = value.indexOf(':');
        return { space_id: value.slice(0, split), session_id: value.slice(split + 1) };
      }));
      return reply.send(request.headers[ATTENTION_CONVERSATIONS_HEADER] === '1' ? answer
        : { as_of: answer.as_of, items: answer.items.map(({ unread_states: _versions, ...status }) => status) });
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
  app.get('/api/v1/me/agent-attention/item', async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const query = parseBody(itemQuery, request.query);
      const baseline = await new AgentAttentionRepository(dbPool(context.config)).baseline(identity.userId);
      return await withQueryableTransaction(dbPool(context.config), async db => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        const items = await loadWorks(db, identity.userId, baseline, {
          space_id: query.space_id,
          identity: {
            kind: query.kind,
            source_id: query.source_id
          }
        });
        return reply.send(boundWork(findOwningWork(items, query.space_id, {
          kind: query.kind,
          source_id: query.source_id
        }), query.runs_cursor));
      });
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
  // A work's current results, newest first with real server pages: a drawer never pages loaded children.
  app.get('/api/v1/me/agent-attention/item/results', async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const query = parseBody(AgentAttentionItemResultsQuerySchema, request.query);
      return await withQueryableTransaction(dbPool(context.config), async db => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        // A pure read: it never records the enablement baseline (list/item/stream do).
        const baseline = await new AgentAttentionRepository(db).currentBaseline(identity.userId);
        const work = { kind: query.kind, source_id: query.source_id };
        const item = findWork(await loadWorks(db, identity.userId, baseline, { space_id: query.space_id, identity: work }), query.space_id, work);
        const createdAt = await runCreatedAt(db, query.space_id, item.runs.map(run => run.run_id));
        return reply.send(resultPage(item.runs, createdAt, item.work_key, query.cursor, query.limit));
      });
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
  /**
   * One conversation as the person may act on it, authorized by the Session's
   * own read gates: reasons owned by its Runs and its current Runs, whichever
   * works (its own or a Task's) they belong to. Access is checked before any
   * of its data or the baseline is read; reading writes nothing.
   *
   * The person is resolved from the session alone (`resolvePerson`): the
   * query's `space_id` names the conversation's source Space, not a browsed
   * one, so it must not reach the browsed-Space membership check, whose 403
   * would tell a revoked member that the conversation exists. Every refusal
   * after sign-in comes from `assertConversationReadable`, the same 404.
   */
  app.get('/api/v1/me/agent-attention/conversation', async (request, reply) => {
    const identity = await resolvePerson(context.config, request, reply);
    if (!identity) return reply;
    try {
      const query = parseBody(AgentAttentionConversationQuerySchema, request.query);
      return await withQueryableTransaction(dbPool(context.config), async db => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await assertConversationReadable(db, query.space_id, identity.userId, query.session_id);
        const baseline = await new AgentAttentionRepository(db).currentBaseline(identity.userId);
        // The Session a Run speaks in, directly or through its group (readModel `sessionOf`).
        const members = await db.query<{ id: string; created_ms: number }>(`SELECT r.id, ${createdMs('r')} FROM runs r
          LEFT JOIN agent_run_groups g ON g.id=r.run_group_id AND g.space_id=r.space_id
          WHERE r.space_id=$1 AND COALESCE(r.session_id, g.session_id)=$2`, [query.space_id, query.session_id]);
        const items = await loadWorks(db, identity.userId, baseline, { space_id: query.space_id, identity: { kind: 'session', source_id: query.session_id } });
        const slice = conversationSlice(items, query.space_id, query.session_id, new Set(members.rows.map(row => row.id)));
        const createdAt = new Map(members.rows.map(row => [row.id, row.created_ms]));
        return reply.send({
          space_id: query.space_id, session_id: query.session_id, reasons: slice.reasons.slice(0, 200), task_ids: slice.task_ids.slice(0, 100),
          ...resultPage(slice.runs, createdAt, `conversation:${query.space_id}:${query.session_id}`, query.cursor, query.limit),
        });
      });
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
  registerOperationAdapters(app,context.config,[
   {method:'POST',url:'/api/v1/me/agent-attention/views',operation:'attention.views.record',admission:'person'},
   {method:'PATCH',url:'/api/v1/me/agent-attention/read-state',operation:'attention.read_state.change',admission:'person'},
  ]);
}

/** Run creation time as whole epoch milliseconds, the results cursor's sort key. */
const createdMs = (alias: string) => `floor(extract(epoch FROM ${alias}.created_at) * 1000)::float8 AS created_ms`;
async function runCreatedAt(db: Queryable, spaceId: string, ids: string[]) {
  const rows = await db.query<{ id: string; created_ms: number }>(`SELECT id, ${createdMs('runs')} FROM runs WHERE space_id=$1 AND id=ANY($2::varchar[])`, [spaceId, ids]);
  return new Map(rows.rows.map(row => [row.id, row.created_ms]));
}
