import type { ProviderProxyRoute } from "./lease.js";

/**
 * What a person's trial (`runs/runtimeTrial.ts`) learns of the requests made
 * on its lease. `refused`: Rainver stopped the request itself. `generated`
 * only for a finished answer with text in it, read from the service's own
 * response; a status alone, a model list or a token count proves nothing.
 * `models` are the names that response carried, never the one configured.
 */
export type ProviderProxyTrialEvent =
  | { kind: "refused"; reason: string }
  | { kind: "sent" }
  | { kind: "answered"; status: number | null }
  | { kind: "generated"; models: string[]; text: string };

type Json = Record<string, unknown>;
type Shape = "messages" | "responses" | "chat";

const GENERATION_PATHS: Record<ProviderProxyRoute, Record<string, Shape>> = {
  anthropic: { "/v1/messages": "messages" },
  openai: { "/responses": "responses", "/chat/completions": "chat" },
};
const FINISHED = new Set(["stop", "length", "eos", "end_turn", "stop_sequence", "max_tokens"]);
const MAX_PENDING_CHARS = 2 * 1024 * 1024;
const MAX_TEXT_CHARS = 64 * 1024;

/** The answer format of a request that generates, or null for any other request. */
export function generationShape(route: ProviderProxyRoute, method: string | undefined, path: string): Shape | null {
  return (method ?? "GET").toUpperCase() === "POST" ? GENERATION_PATHS[route][path] ?? null : null;
}

/** The same response, read on its way through. The report is made before the bytes that finish the answer are passed on. */
export function observeGeneration(upstream: Response, shape: Shape, report: (event: ProviderProxyTrialEvent) => void): Response {
  if (!upstream.body) return upstream;
  const reader = createGenerationReader(shape, /event-stream/i.test(upstream.headers.get("content-type") ?? ""), report);
  return new Response(upstream.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) { reader.push(chunk); controller.enqueue(chunk); },
    flush() { reader.end(); },
  })), { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers });
}

function createGenerationReader(shape: Shape, stream: boolean, report: (event: ProviderProxyTrialEvent) => void) {
  const decoder = new TextDecoder();
  const models = new Set<string>();
  let pending = "";
  let text = "";
  let settled = false;

  const settle = () => {
    if (settled) return;
    settled = true;
    if (text.trim()) report({ kind: "generated", models: [...models], text });
  };
  const named = (value: unknown) => { if (typeof value === "string" && value.trim()) models.add(value.trim()); };
  const say = (value: unknown) => { if (typeof value === "string") text = (text + value).slice(0, MAX_TEXT_CHARS); };
  const finish = (reason: unknown) => {
    if (typeof reason !== "string" || !reason) return;
    if (FINISHED.has(reason.toLowerCase())) settle(); else settled = true;
  };

  const read: Record<Shape, (value: Json) => void> = {
    chat(value) {
      named(value.model);
      const choice = record(Array.isArray(value.choices) ? value.choices[0] : null);
      const content = record(stream ? choice.delta : choice.message).content;
      if (Array.isArray(content)) for (const part of content) say(record(part).text); else say(content);
      finish(choice.finish_reason);
    },
    messages(value) {
      if (value.type === "message_start") named(record(value.message).model);
      else if (value.type === "content_block_start") say(record(value.content_block).text);
      else if (value.type === "content_block_delta") { if (record(value.delta).type === "text_delta") say(record(value.delta).text); }
      else if (value.type === "message_delta") finish(record(value.delta).stop_reason);
      else if (value.type === "message_stop") settle();
      else if (value.type === "message") {
        named(value.model);
        for (const block of list(value.content)) if (record(block).type === "text") say(record(block).text);
        finish(value.stop_reason);
      }
    },
    responses(value) {
      const response = stream ? record(value.response) : value;
      named(response.model);
      if (value.type === "response.output_text.delta") say(value.delta);
      else if (value.type === "response.output_item.done" && !text) sayItem(value.item);
      else if (value.type === "response.failed" || value.type === "response.incomplete") settled = true;
      else if (!stream || value.type === "response.completed") {
        if (response.status !== undefined && response.status !== "completed") { settled = true; return; }
        if (!text) for (const item of list(response.output)) sayItem(item);
        settle();
      }
    },
  };
  function sayItem(item: unknown): void {
    if (record(item).type !== "message") return;
    for (const part of list(record(item).content)) if (record(part).type === "output_text") say(record(part).text);
  }
  const accept = (raw: string) => {
    if (settled) return;
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return; }
    // An error inside a 200 is still an error.
    if (record(value).error || record(value).type === "error") { settled = true; return; }
    read[shape](record(value));
  };

  return {
    push(chunk: Uint8Array) {
      if (settled) return;
      pending += decoder.decode(chunk, { stream: true });
      if (pending.length > MAX_PENDING_CHARS) { settled = true; pending = ""; return; }
      if (!stream) return;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) if (line.startsWith("data:")) accept(line.slice(5).trim());
    },
    end() {
      pending += decoder.decode();
      if (!stream) accept(pending);
      else if (pending.startsWith("data:")) accept(pending.slice(5).trim());
      pending = "";
    },
  };
}

function record(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
