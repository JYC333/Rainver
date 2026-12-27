import type { FastifyReply, FastifyRequest } from "fastify";
import type { ServerResponse } from "node:http";
import type { RunTurn, TurnPart, TurnStreamError, TurnStreamFrame } from "@rainver/protocol";
import { ATTENTION_READING_RECEIPTS_HEADER, TURN_TEXT_APPENDED_HEADER } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { errorEnvelope, sendErrorEnvelope } from "../../gateway/errorEnvelope.js";
import { resolveRequestId } from "../../gateway/requestContext.js";
import { resolveIdentity } from "../routeUtils/common.js";
import { bodyWithheld } from "../access/contentAccessTypes.js";
import { PgRunRepository } from "../runs/repository.js";
import { currentTurnAccess, type TurnAccess } from "../runs/turnAccess.js";
import { loadRunTurn, TurnEventCursor } from "../runs/turnReadModel.js";
import { MAX_BUFFERED_CHARACTERS, subscribeChatTextDeltas } from "./conversationDeltaBus.js";
import { sseResponseHeaders } from "../../gateway/sse.js";

/**
 * The live turn, as parts.
 *
 * A client gets one snapshot of everything so far, then a frame per change.
 * It never sees run events or host thread events — which of those a turn was
 * recorded in is a fact about the backend, not about the conversation.
 *
 * Text is the one part that arrives two ways. A managed Run streams its prose
 * as deltas that are never persisted, so they are folded into a trailing
 * `text` part here and republished as updates; a host Run persists its text,
 * so the same part arrives through the poll. Either way the client sees one
 * growing `text` part, and is sent only what it grew by when it can add that
 * to what it holds (`partChange`).
 */

const STREAM_ERROR_EVENT = "server.error";

/**
 * Where the live text sits: past any index the projection can produce.
 *
 * The projection's parts are `0..n`, so this cannot collide with one. It is
 * an identity rather than a position — a client renders it after the parts
 * and replaces it with the persisted reply.
 */
const STREAMED_TEXT_INDEX = Number.MAX_SAFE_INTEGER;

/**
 * The most often live text is flushed between polls. Each flush re-checks the
 * viewer, so this bounds those checks per connection regardless of how many
 * deltas arrive; text received in between is sent together at the next flush.
 */
const TEXT_FLUSH_INTERVAL_MS = 250;

export async function streamRunTurn(
  config: ServerConfig,
  request: FastifyRequest,
  reply: FastifyReply,
  shutdown: AbortSignal,
): Promise<FastifyReply | void> {
  const runId = (request.params as { runId?: string }).runId;
  const requestId = resolveRequestId(request);
  if (!runId) {
    return sendErrorEnvelope(reply, 400, errorEnvelope("missing_run_id", "Missing run id", requestId));
  }
  if (!config.databaseUrl) {
    return sendErrorEnvelope(reply, 502, errorEnvelope("turn_stream_unavailable", "Run turn stream is unavailable", requestId));
  }
  const identity = await resolveIdentity(config, request, reply);
  if (!identity) return reply;

  const db = getDbPool(config.databaseUrl);
  const repository = new PgRunRepository(db);
  const run = await repository.getFollowedRun(identity.spaceId, identity.userId, runId, { toRead: true });
  if (!run || bodyWithheld(run.effective_access_level)) {
    return sendErrorEnvelope(reply, 404, errorEnvelope("run_not_found", "Run not found", requestId));
  }

  const cursorReader = new TurnEventCursor(config.runEventStreamPageLimit);
  const includeResultVersion = request.headers[ATTENTION_READING_RECEIPTS_HEADER] === "1";
  const appends = request.headers[TURN_TEXT_APPENDED_HEADER] === "1";
  const readTurn = () => loadRunTurn(db, { spaceId: identity.spaceId, runId, viewerUserId: identity.userId, includeResultVersion }, undefined, cursorReader);
  const snapshot = await readTurn();
  if (!snapshot) {
    return sendErrorEnvelope(reply, 404, errorEnvelope("run_not_found", "Run not found", requestId));
  }
  // The snapshot was read after the checks above, so a revocation can land
  // while it was being read. Check again, then open the stream and send it
  // with no await in between — the same read, check, write order as the loop.
  let opening: TurnAccess;
  try {
    opening = await currentTurnAccess(config, request, repository, identity, runId);
  } catch {
    return sendErrorEnvelope(reply, 502, errorEnvelope("turn_stream_unavailable", "Run turn stream is unavailable", requestId));
  }
  if (!opening.ok) {
    return opening.status === 401
      ? sendErrorEnvelope(reply, 401, errorEnvelope("authentication_required", "Authentication required", requestId))
      : sendErrorEnvelope(reply, 404, errorEnvelope("run_not_found", "Run not found", requestId));
  }
  if (reply.raw.destroyed) return;
  if (shutdown.aborted) {
    return sendErrorEnvelope(reply, 503, errorEnvelope("turn_stream_unavailable", "Run turn stream is unavailable", requestId));
  }

  let modelSelection = JSON.stringify(snapshot.model_selection);
  let closed = false;
  // Woken early by a delta or a disconnect; otherwise the loop sleeps until
  // its next poll or text flush.
  let wake: (() => void) | null = null;
  const stopPolling = () => { closed = true; wake?.(); };
  reply.raw.once("close", stopPolling);
  shutdown.addEventListener("abort", stopPolling, { once: true });

  const raw = startSse(reply, requestId);
  sendFrame(raw, { type: "turn.snapshot", turn: snapshot });

  // Everything the snapshot already showed, so the poll below only reports
  // what is new. `emitted` is keyed by part index because a part changes in
  // place — a tool call finishing does not append a second one.
  let emitted = snapshot.parts.map(fingerprintPart);
  let state = snapshot.state;
  let queueWait = snapshot.queue_wait_reason ?? null;
  let outputs = JSON.stringify(snapshot.outputs ?? []);
  let cursor = snapshot.cursor;

  // A managed Run's prose exists only here: its log never holds the text, so
  // the deltas are accumulated into one part rather than one part per delta.
  //
  // It is marked `streamed` and sent past the end of the projection, because
  // it does not have a place in it. Giving it a position inside the indexed
  // list would mean fighting the poll for that index — the next tool call to
  // arrive claims it, the next delta claims it back, once per second — and
  // the client would see the reply flicker in and out. A client keeps a
  // `streamed` part beside the list and drops it when the persisted reply
  // arrives.
  //
  // The delta handler only accumulates. It never writes: every byte after the
  // opening snapshot leaves from the loop below, right after that loop has
  // re-checked the viewer (see `currentTurnAccess`): once per write cycle, never
  // per delta, so the cost is bounded by time and not by how fast the model talks.
  //
  // The live copy is bounded by the bus's own limit. It is all-or-nothing:
  // once this stream cannot show the prose from its first delta — it would
  // pass the limit, or the bus's replay already dropped its head, or a delta
  // went missing — the live copy is withdrawn (an empty `streamed` part, which
  // a client drops) and this stream stops collecting it. Parts, state and the
  // persisted reply keep arriving through the poll, so the person still gets
  // the whole answer; what they never see is a cut copy shown as if it were
  // the text so far.
  let liveText = "";
  // What the client holds of it.
  let sentText = "";
  const showLiveText = (text: string) => {
    if (text === sentText) return;
    sendFrame(raw, partChange(sentText ? streamedPart(sentText) : undefined, streamedPart(text), { runId, cursor, appends }));
    sentText = text;
  };
  let liveTextWithdrawn = false;
  let nextDeltaIndex = 0;
  const unsubscribe = snapshot.source === "host_thread_events" ? () => {} : subscribeChatTextDeltas(runId, (event) => {
    if (!event.delta || closed || liveTextWithdrawn) return;
    if (event.delta_index !== nextDeltaIndex || liveText.length + event.delta.length > MAX_BUFFERED_CHARACTERS) {
      liveTextWithdrawn = true;
      liveText = "";
    } else {
      nextDeltaIndex = event.last_delta_index + 1;
      liveText += event.delta;
    }
    wake?.();
  });

  const pollMs = config.runEventStreamPollIntervalMs;
  const flushMs = Math.min(TEXT_FLUSH_INTERVAL_MS, pollMs);
  let nextPollAt = Date.now() + pollMs;
  // The opening read above is the first check.
  let lastCheckAt = Date.now();
  let waitingForDrainSince: number | undefined;
  const unavailable = () => {
    if (!closed) send(raw, STREAM_ERROR_EVENT, {
      error: "turn_stream_unavailable",
      message: "Run turn stream is unavailable",
    } satisfies TurnStreamError);
  };

  try {
    while (!closed && !raw.destroyed) {
      const until = liveText !== sentText && !raw.writableNeedDrain ? Math.min(nextPollAt, lastCheckAt + flushMs) : nextPollAt;
      const wait = until - Date.now();
      if (wait > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait);
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = null;
        continue;
      }

      // Read first, then check, then write with no await in between. What a
      // write carries was therefore read before a check that still let this
      // viewer read the Run in full; a revocation committed before a check
      // starts stops every later byte, including text already buffered.
      const polling = Date.now() >= nextPollAt;
      const skipProjection = raw.writableNeedDrain;
      let turn: RunTurn | null = null;
      if (polling) {
        nextPollAt = Date.now() + pollMs;
        try {
          if (!skipProjection) turn = await readTurn();
        } catch {
          unavailable();
          break;
        }
        if (closed || raw.destroyed) break;
      }
      // Deltas arriving while the check runs wait for the next one.
      const text = liveText;
      let access: TurnAccess;
      try {
        access = await currentTurnAccess(config, request, repository, identity, runId);
      } catch {
        unavailable();
        break;
      }
      lastCheckAt = Date.now();
      if (closed || raw.destroyed) break;
      if (!access.ok) {
        send(raw, STREAM_ERROR_EVENT, access.status === 401
          ? { error: "authentication_required", message: "Authentication required", status: 401 }
          : { error: "run_not_found", message: "Run not found", status: 404 } satisfies TurnStreamError);
        break;
      }

      // A reader that is not draining is skipped rather than queued behind:
      // the next flush after it drains carries everything since the last one
      // it was sent, and the server never holds more than the one frame it was
      // already writing.
      if (!polling) {
        if (!raw.writableNeedDrain) showLiveText(text);
        continue;
      }

      // A long command or an approval wait can leave the turn unchanged for
      // minutes. SSE comments keep intermediaries from timing out an idle
      // response without inventing a turn update or changing its cursor.
      if (raw.writableNeedDrain) {
        waitingForDrainSince ??= Date.now();
        if (Date.now() - waitingForDrainSince >= 30_000) {
          raw.destroy();
          break;
        }
        continue;
      }
      waitingForDrainSince = undefined;
      raw.write(": keepalive\n\n");
      if (skipProjection) continue;
      if (!turn) break;
      cursor = turn.cursor;
      const nextModel = JSON.stringify(turn.model_selection);
      if (nextModel !== modelSelection && turn.model_selection) {
        modelSelection = nextModel;
        sendFrame(raw, { type: "turn.model_changed", run_id: runId, model_selection: turn.model_selection });
      }

      const { frames, next } = turnDiffFrames(emitted, turn, runId, cursor, appends);
      for (const frame of frames) {
        sendFrame(raw, frame);
        // It replaces all the client holds, the live prose included.
        if (frame.type === "turn.snapshot") sentText = "";
        if (raw.destroyed) break;
      }
      if (raw.destroyed) break;
      emitted = next;

      // The persisted prose has arrived, so the live copy is now a duplicate
      // of it. Stop sending it and tell the client to drop what it holds —
      // the client cannot work this out for itself, because after the opening
      // snapshot it only ever receives per-part frames.
      if (turn.parts.some((part) => part.type === "text")) {
        liveText = "";
        showLiveText("");
      } else {
        showLiveText(text);
      }

      const nextQueueWait = turn.queue_wait_reason ?? null;
      // A launch's upload lands at its exit, during a park as well as before
      // the turn ends: the links it enables are sent as they become openable.
      const nextOutputs = JSON.stringify(turn.outputs ?? []);
      if (turn.state !== state || nextQueueWait !== queueWait || nextOutputs !== outputs) {
        const includeQueueWait = queueWait !== null || nextQueueWait !== null;
        const includeOutputs = nextOutputs !== outputs;
        state = turn.state;
        queueWait = nextQueueWait;
        outputs = nextOutputs;
        sendFrame(raw, {
          type: "turn.state_changed", run_id: runId, state,
          blocked_on: turn.blocked_on,
          ...(includeQueueWait ? { queue_wait_reason: queueWait } : {}),
          ...(includeOutputs ? { outputs: turn.outputs ?? [] } : {}),
          ...(turn.result_version ? { result_version: turn.result_version } : {}),
        });
      }
      // A finished turn has nothing further to say. The client keeps the
      // snapshot it has; the durable read is the route.
      //
      // A blocked turn is not finished — it is waiting on a person and
      // resumes where it stopped once they decide. Closing here would leave
      // the rest of the turn unstreamed and, on a chat surface, send the
      // client to read a reply that does not exist yet. It stays open only
      // while the check above keeps passing.
      if (state !== "working" && state !== "blocked") break;
    }
  } finally {
    shutdown.removeEventListener("abort", stopPolling);
    raw.off("close", stopPolling);
    unsubscribe();
    if (shutdown.aborted && raw.writableNeedDrain) raw.destroy();
    else raw.end();
  }
}

const streamedPart = (text: string): TurnPart => ({ type: "text", index: STREAMED_TEXT_INDEX, text, streamed: true });

/**
 * The frame that takes a client from `before`, the part it holds, to `part`
 * in the same place. A text that only went on is sent as what it went on with
 * to a client that asked for that (`appends`), so a long reply crosses the
 * wire once and not again with every flush. Everything else is the whole part:
 * one the client does not hold yet, a rewrite, a withdrawal.
 */
function partChange(
  before: TurnPart | undefined,
  part: TurnPart,
  to: { runId: string; cursor: number; appends: boolean },
): TurnStreamFrame {
  const more = to.appends && before ? textAppended(before, part) : null;
  return more
    ? { type: "turn.text_appended", run_id: to.runId, cursor: to.cursor, index: part.index, ...more }
    : { type: "turn.part_updated", run_id: to.runId, cursor: to.cursor, part };
}

/** What the text of `part` goes on with after `before`; `null` unless that is all that differs. */
function textAppended(before: TurnPart, part: TurnPart): Pick<Extract<TurnStreamFrame, { type: "turn.text_appended" }>, "streamed" | "from" | "text" | "marks"> | null {
  if (!("text" in before && "text" in part) || !part.text.startsWith(before.text)) return null;
  const marksOf = (of: TurnPart) => of.type === "text" ? of.marks ?? [] : [];
  const besidesText = (of: TurnPart, marks: unknown) => JSON.stringify({ ...of, text: undefined, marks });
  const held = marksOf(before), marks = marksOf(part);
  if (besidesText(before, held) !== besidesText(part, marks.slice(0, held.length))) return null;
  return {
    ...(part.type === "text" && part.streamed ? { streamed: true as const } : {}),
    from: before.text.length,
    text: part.text.slice(before.text.length),
    ...(marks.length > held.length ? { marks: marks.slice(held.length) } : {}),
  };
}

/**
 * What changed between the turn a client last saw and the turn as it now
 * stands, as the frames that say so.
 *
 * Separated from the socket so the ordering rules are testable without one:
 * this is where a client's view can be corrupted, and the failure mode is a
 * frame sequence, not a network condition.
 *
 * A part that changed *type* at its index means the list was reindexed rather
 * than extended — Proposals are appended after the projection, so a tool call
 * arriving later pushes them along. Sending that as per-part updates asks a
 * client to reconstruct an order it cannot see. A shorter turn also needs a
 * snapshot to remove stale trailing parts. Another snapshot is smaller
 * to reason about and correct by construction.
 */
export function turnDiffFrames(
  seen: readonly PartFingerprint[],
  turn: RunTurn,
  runId: string,
  cursor: number,
  appends = false,
): { frames: TurnStreamFrame[]; next: PartFingerprint[] } {
  const next = turn.parts.map((part, index) => seen[index]?.part === part ? seen[index]! : fingerprintPart(part));
  const reindexed = next.length < seen.length || turn.parts.some((part, index) =>
    seen[index] !== undefined && seen[index]!.type !== part.type);
  if (reindexed) return { frames: [{ type: "turn.snapshot", turn }], next };
  const frames: TurnStreamFrame[] = [];
  for (const [index, part] of turn.parts.entries()) {
    const before = seen[index];
    if (before?.printed === next[index]!.printed) continue;
    frames.push(before === undefined
      ? { type: "turn.part_appended", run_id: runId, cursor, part }
      : partChange(before.part, part, { runId, cursor, appends }));
  }
  return { frames, next };
}

type PartFingerprint = { part: TurnPart; type: TurnPart["type"]; printed: string };

/** Compare the whole part so changes to output, status or other fields are visible. */
export function fingerprintPart(part: TurnPart): PartFingerprint {
  return { part, type: part.type, printed: JSON.stringify(part) };
}

function startSse(reply: FastifyReply, requestId: string): ServerResponse {
  reply.hijack();
  reply.raw.writeHead(200, sseResponseHeaders(requestId));
  reply.raw.write(": connected\n\n");
  return reply.raw;
}

/** A frame goes out under its own type as the SSE event name. */
function sendFrame(raw: ServerResponse, frame: TurnStreamFrame): void {
  send(raw, frame.type, frame);
}

function send(raw: ServerResponse, event: string, data: unknown): void {
  if (raw.destroyed || raw.writableEnded) return;
  raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
