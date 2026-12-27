import { EventEmitter } from "node:events";

interface ChatTextDelta {
  type: "chat.text_delta";
  run_id: string;
  delta_index: number;
  /** A late subscriber receives the entire replay as one contiguous update. */
  last_delta_index: number;
  delta: string;
}

const bus = new EventEmitter();
bus.setMaxListeners(0);
const BUFFER_TTL_MS = 5 * 60_000;
export const MAX_BUFFERED_CHARACTERS = 256 * 1024;
const MAX_BUFFERED_RUNS = 1_000;
interface Replay {
  text: string | null;
  nextIndex: number;
  expiresAt: number;
}
const buffers = new Map<string, Replay>();
let cleanup: ReturnType<typeof setTimeout> | undefined;

// Entries are ordered by their most recent activity. One timer releases expired
// replays even when the last subscriber disconnects and traffic stops entirely.
function prune(now: number) {
  for (const [id, replay] of buffers) {
    if (replay.expiresAt > now && buffers.size <= MAX_BUFFERED_RUNS) break;
    buffers.delete(id);
  }
}
function scheduleCleanup() {
  if (cleanup) return;
  const oldest = buffers.values().next().value;
  if (!oldest) return;
  cleanup = setTimeout(() => {
    cleanup = undefined;
    prune(Date.now());
    scheduleCleanup();
  }, Math.max(0, oldest.expiresAt - Date.now()));
  cleanup.unref?.();
}

export function publishChatTextDelta(runId: string, delta: string): void {
  if (!delta) return;
  const now = Date.now();
  prune(now);
  const replay = buffers.get(runId) ?? { text: "", nextIndex: 0, expiresAt: now };
  const index = replay.nextIndex++;
  // Once the head cannot be replayed, no reader can use its tail. Keep only the
  // sequence number so a later subscriber detects the gap on the following delta.
  if (replay.text !== null) replay.text = replay.text.length + delta.length <= MAX_BUFFERED_CHARACTERS
    ? replay.text + delta : null;
  replay.expiresAt = now + BUFFER_TTL_MS;
  buffers.delete(runId);
  buffers.set(runId, replay);
  prune(now);
  scheduleCleanup();
  bus.emit(runId, { type: "chat.text_delta", run_id: runId, delta_index: index, last_delta_index: index, delta } satisfies ChatTextDelta);
}

export function subscribeChatTextDeltas(runId: string, listener: (event: ChatTextDelta) => void): () => void {
  prune(Date.now());
  const replay = buffers.get(runId);
  if (replay?.text) listener({ type: "chat.text_delta", run_id: runId, delta_index: 0,
    last_delta_index: replay.nextIndex - 1, delta: replay.text });
  bus.on(runId, listener);
  return () => bus.off(runId, listener);
}

/** A Run's whole live text so far; null when there is none, or no longer from its first delta on. */
export function bufferedChatText(runId: string): string | null {
  prune(Date.now());
  return buffers.get(runId)?.text || null;
}

/** Lets go of what a Run said live, before its time. */
export function forgetChatText(runId: string): void { buffers.delete(runId); }

/** Live subscribers for a Run; lets tests prove a closed stream released its subscription. */
export function chatTextDeltaSubscriberCount(runId: string): number { return bus.listenerCount(runId); }
