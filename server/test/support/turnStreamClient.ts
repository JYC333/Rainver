// Test-only cross-package contract probe: turnFrames is the web client's own
// fold of these frames, a pure module without React, browser globals or API calls.
import { receiveTurnFrame, type ReceivedTurn } from "../../../apps/web/src/api/turnFrames.js";
import { TURN_TEXT_APPENDED_HEADER, TurnStreamFrameSchema } from "@rainver/protocol";

/** What the stream says at once: a frame under its event name, or a comment. */
export type TurnStreamBlock = { event?: string; data?: unknown; comment?: string };

/** A client released before `turn.text_appended`, and one that asks for it: what holds for a stream holds for both. */
export const TURN_STREAM_CLIENTS: Array<[takes: string, headers: Record<string, string>]> = [
  ["whole-parts", {}],
  ["appended-text", { [TURN_TEXT_APPENDED_HEADER]: "1" }],
];

export function readTurnStreamBlocks(blocks: readonly string[]): TurnStreamBlock[] {
  return blocks.map((block) => {
    if (block.startsWith(":")) return { comment: block.slice(1).trim() };
    const data = /^data: (.*)$/m.exec(block)?.[1];
    return { event: /^event: (.*)$/m.exec(block)?.[1], data: data ? JSON.parse(data) : undefined };
  });
}

/** What the web client holds after each frame. Fails on one it could not put together. */
export function receivedTurns(blocks: readonly TurnStreamBlock[]): ReceivedTurn[] {
  const received: ReceivedTurn[] = [];
  for (const { event, data } of blocks) {
    if (!event?.startsWith("turn.")) continue;
    const next = receiveTurnFrame(received.at(-1) ?? null, TurnStreamFrameSchema.parse(data));
    if (!next) throw new Error(`the client lost its place at ${JSON.stringify(data).slice(0, 200)}`);
    received.push(next);
  }
  return received;
}

/** Each live text the client came to hold, `""` once it was withdrawn. */
export function liveTexts(blocks: readonly TurnStreamBlock[]): string[] {
  return receivedTurns(blocks).map(({ live }) => live?.text ?? "").filter((text, index, texts) => text !== (texts[index - 1] ?? ""));
}

/** The real SSE transport, read incrementally so a test can act mid-stream. */
export function openTurnStream(url: string, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const frames: TurnStreamBlock[] = [];
  let raw = "";
  let ended = false;
  const done = (async () => {
    const response = await fetch(url, { headers, signal: controller.signal });
    if (!response.ok) { ended = true; return response.status; }
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        raw += decoder.decode(chunk.value, { stream: true });
        const blocks = raw.split("\n\n");
        raw = blocks.pop() ?? "";
        frames.push(...readTurnStreamBlocks(blocks));
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
    ended = true;
    return 200;
  })();
  return {
    frames, done, abort: () => controller.abort(), get ended() { return ended; },
    text: () => JSON.stringify(frames),
    async until(predicate: () => boolean, ms = 5000) {
      const deadline = Date.now() + ms;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`stream condition not reached: ${JSON.stringify(frames)}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  };
}
