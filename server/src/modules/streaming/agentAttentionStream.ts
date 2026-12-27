import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import type { FastifyRequest, FastifyReply } from 'fastify';
import type { AgentAttentionStreamFrame } from '@rainver/protocol';
import { ATTENTION_ACTIVITY_HEADER, ATTENTION_BEAT_MS, ATTENTION_CHANGES_HEADER, ATTENTION_CONVERSATIONS_HEADER, ATTENTION_READING_RECEIPTS_HEADER, ATTENTION_UNREAD_PROMPT_HEADER } from '@rainver/protocol';
import type { ServerConfig } from '../../config.js';
import { dbPool, resolveIdentity } from '../routeUtils/common.js';
import { introspectIdentity } from '../auth/identity.js';
import { readAttentionSnapshot, readAttentionTurn, acquireAttentionSnapshotCache, attentionBaseline, framePage, type AttentionSnapshot, type FrameFields } from '../agentAttention/index.js';
import { sseResponseHeaders } from '../../gateway/sse.js';
import { resolveRequestId } from '../../gateway/requestContext.js';
import { errorEnvelope, sendErrorEnvelope } from '../../gateway/errorEnvelope.js';

export const ATTENTION_POLL_MS = 2000;
/** What a client released before them would refuse or miss. */
export type StreamFields = FrameFields & { changesOnly?: boolean };

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
/** Only what the client does not already hold as it is: works of the new window, their order when that moved, and the statuses when any did. */
function pageChanges(page: AttentionSnapshot['page'], previous: AttentionSnapshot['page']): { page: AttentionSnapshot['page']; order: string[] | null } {
  const held = new Map(previous.items.map(item => [item.work_key, item]));
  const order = page.items.map(item => item.work_key);
  return { page: { ...page, items: page.items.filter(item => !same(item, held.get(item.work_key))),
    conversations: same(page.conversations, previous.conversations) ? undefined : page.conversations }, order: same(order, [...held.keys()]) ? null : order };
}

export function attentionFrame(snapshot: AttentionSnapshot, seq: number, previous?: AttentionSnapshot, fields: StreamFields = {}): AgentAttentionStreamFrame {
  // Display/read reports may beat this poll. A newly observed revision of the
  // viewer's own work still deserves its alert even when its conversation was
  // already open. Reading state is not consulted: a manual unread, or old work
  // re-entering the personal window, keeps its existing revision keys.
  const notices = previous ? [...snapshot.signals].filter(([key, value]) => value.mine && !previous.signals.has(key)).map(([, value]) => value.notice) : [];
  const type = !previous ? 'attention.snapshot' : notices.length > 100 ? 'attention.resync' : snapshot.version !== previous.version ? 'attention.invalidation' : 'attention.heartbeat';
  const base = { type, seq, version: snapshot.version, counts: snapshot.page.counts, unread_count: snapshot.unread_count, notices: type === 'attention.resync' ? [] : notices } as const;
  if (!previous || type === 'attention.resync') return { ...base, page: framePage(snapshot.page, fields) };
  // The version covers everything a page shows, so an unchanged one needs no comparison. A status can move by itself.
  const { page: now } = snapshot, { page: before } = previous;
  if (type === 'attention.heartbeat' || now.next_cursor === before.next_cursor && same(now.items, before.items) && same(now.conversations, before.conversations)) return { ...base, page: null };
  if (!fields.changesOnly) return { ...base, page: framePage(now, fields) };
  const { page, order } = pageChanges(now, before);
  return { ...base, page: framePage(page, fields), order };
}

/** One queued frame at most: highWaterMark is backpressure, not disconnection. */
export async function writeAttentionFrame(raw: ServerResponse, frame: AgentAttentionStreamFrame, signal: AbortSignal) {
  if (signal.aborted || raw.destroyed) return;
  if (!raw.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)) await once(raw, 'drain', { signal });
}

/** Connection-owned loop, sequential reads, fresh authorization, no idle scanner. */
export async function pumpAttention(read: () => Promise<AttentionSnapshot | null>, send: (frame: AgentAttentionStreamFrame) => void | Promise<void>, signal: AbortSignal,
  pause: () => Promise<unknown> = () => delay(ATTENTION_POLL_MS, undefined, { signal }), fields: StreamFields = {}) {
  let previous: AttentionSnapshot | undefined;
  let seq = 0, sentAt = 0;
  try {
    while (!signal.aborted) {
      const next = await read();
      if (signal.aborted) break;
      if (!next) { await send({ type: 'attention.denied', seq: ++seq, page: null, version: '', unread_count: 0, notices: [] }); break; }
      const frame = attentionFrame(next, seq + 1, previous, fields);
      // Every poll is judged; a client that asked for changes hears of an unchanged one only often enough to know the stream lives.
      if (!fields.changesOnly || frame.type !== 'attention.heartbeat' || performance.now() - sentAt >= ATTENTION_BEAT_MS - ATTENTION_POLL_MS / 2) {
        seq++; sentAt = performance.now();
        await send(frame);
      }
      if (signal.aborted) break;
      previous = next;
      await pause();
    }
  } catch (error) { if (!signal.aborted) throw error; }
}

export async function streamAgentAttention(config: ServerConfig, request: FastifyRequest, reply: FastifyReply, shutdown: AbortSignal) {
  const identity = await resolveIdentity(config, request, reply);
  if (!identity) return reply;
  const pool = dbPool(config);
  const baseline = await attentionBaseline(pool, identity.userId);
  const reader = acquireAttentionSnapshotCache(pool, identity.userId);
  // The viewer's connections wake for the same turns, so each turn reads once however many there are. Who may listen is
  // still asked for every connection and every turn.
  const passed = () => (performance.now() - reader.since) / ATTENTION_POLL_MS;
  let turn = 0;
  try {
    // Initial errors use the normal JSON error path, before hijacking the response.
    let initial: AttentionSnapshot | undefined = await readAttentionSnapshot(pool, identity.userId, baseline, reader.cache);
    if (reply.raw.destroyed) return;
    const requestId = resolveRequestId(request);
    if (shutdown.aborted) {
      return sendErrorEnvelope(reply, 503, errorEnvelope('agent_attention_stream_unavailable', 'Agent attention stream is unavailable', requestId));
    }
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    const signal = AbortSignal.any([controller.signal, shutdown]);
    reply.raw.once('close', disconnect);
    reply.hijack();
    reply.raw.writeHead(200, sseResponseHeaders(requestId));
    try {
      await pumpAttention(async () => {
        if (initial) { const snapshot = initial; initial = undefined; return snapshot; }
        const current = await introspectIdentity(config, request);
        if (signal.aborted) return null;
        if (!current.ok) { if (current.reason === 'denied') return null; throw new Error('Attention identity unavailable'); }
        if (current.userId !== identity.userId) return null;
        return readAttentionTurn(pool, identity.userId, baseline, reader.cache, turn);
      }, frame => {
        if (reply.raw.destroyed) { controller.abort(); return; }
        return writeAttentionFrame(reply.raw, frame, signal);
      }, signal, () => {
        // After a slow read or drain, a turn less than half a second away is left out: reads never follow each other closely.
        turn = Math.max(turn, Math.floor(passed() + 0.25)) + 1;
        return delay(Math.max(0, (turn - passed()) * ATTENTION_POLL_MS), undefined, { signal });
      }, { readingReceipts: request.headers[ATTENTION_READING_RECEIPTS_HEADER] === '1',
        activity: request.headers[ATTENTION_ACTIVITY_HEADER] === '1', unreadPrompt: request.headers[ATTENTION_UNREAD_PROMPT_HEADER] === '1',
        conversations: request.headers[ATTENTION_CONVERSATIONS_HEADER] === '1', changesOnly: request.headers[ATTENTION_CHANGES_HEADER] === '1' });
    } catch (error) {
      if (!signal.aborted) request.log.warn({ err: error }, 'Agent attention stream ended after read/write failure');
    } finally {
      controller.abort();
      reply.raw.off('close', disconnect);
      if (shutdown.aborted && reply.raw.writableNeedDrain) reply.raw.destroy();
      else reply.raw.end();
    }
  } finally {
    reader.release();
  }
}
