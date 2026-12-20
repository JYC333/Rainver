import { describe, expect, it } from "vitest";
import { observeGeneration, type ProviderProxyTrialEvent } from "../src/modules/providers/proxy/generationEvidence.js";
import { boundModelEvidence, compareModels, nativeModelEvidence } from "../src/modules/runs/trialModelEvidence.js";

describe("compareModels", () => {
  it.each([
    ["MiniMax-M2", "minimax/minimax-m2"],
    ["openai/gpt-x", "openai/gpt-x-2026-01-02"],
    ["claude-sonnet-4-5", "claude-sonnet-4-5-20250929"],
    ["claude-sonnet-4-5", "claude-sonnet-4-5@20250929"],
    ["claude-opus-4-0", "claude-opus-4-20250514"],
    ["claude-opus-5-5[1m]", "claude-opus-5-5"],
    ["claude-3-5-sonnet-latest", "claude-3-5-sonnet-20241022"],
    ["llama3", "llama3:latest"],
    ["vendor/x:free", "vendor/x"],
    ["claude-sonnet-4-5", "anthropic/claude-sonnet-4-5-20250929"],
    ["anthropic/claude-sonnet-4-5", "claude-sonnet-4-5"],
  ])("takes %s answered as %s for the same model", (asked, answered) => { expect(compareModels(asked, answered)).toBe("same"); });

  it.each([
    ["claude-sonnet-4", "claude-sonnet-4-5"],
    ["claude-sonnet-4", "claude-sonnet-4-5-20250929"],
    ["claude-sonnet-4-5", "claude-sonnet-4"],
    ["claude-sonnet-5", "claude-sonnet-5-5"],
    ["gpt-5", "gpt-5.1"],
    ["gpt-x", "gpt-x-mini"],
    ["MiniMax-M2", "MiniMax-M2.5"],
    ["MiniMax-M2", "MiniMax-M2-1"],
    ["claude-sonnet-4-5-20250929", "claude-sonnet-4-5-20250514"],
    ["claude-sonnet-4-5", "claude-sonnet-4-5-20259999"],
    ["a/gpt-5", "b/claude-sonnet-4"],
    ["a/gpt-5", "b/gpt-5-mini"],
    ["claude-sonnet-4-5", "google/claude-haiku-4-5"],
    ["anthropic/claude-sonnet-4.5", "anthropic/claude-sonnet-4-20250514"],
    ["anthropic/claude-sonnet-4.5-20250929", "anthropic/claude-sonnet-4-5-20250514"],
    ["a/claude-sonnet-4.5-20250929:free", "b/claude-sonnet-4-5@20250514:free"],
    ["a/claude-sonnet-4.5:free", "b/claude-sonnet-5-20250929:free"],
    ["gpt-x-2026-01-02", "gpt-x-mini-2026-01-02"],
    ["gpt-x-0613", "gpt-x-0314"],
    ["x-4", "x-4.100"],
  ])("takes %s answered as %s for another model", (asked, answered) => { expect(compareModels(asked, answered)).toBe("different"); });

  it("does not guess at a build stamp, another vendor's copy or a moving name", () => {
    for (const [asked, answered] of [["gpt-x", "gpt-x-0613"], ["a/x", "b/x"], ["a/x", "b/x-2026-01-02"], ["a/x-latest", "b/y"], ["a/claude-sonnet-4.5", "b/claude-sonnet-4-5"], ["vendor/x", "vendor/x:free"], ["flash-latest", "gemini-9-flash"]] as const) {
      expect(compareModels(asked, answered), asked).toBe("unknown");
    }
  });

  it.each([
    ["claude-sonnet-4-5", "google/claude-sonnet-4-5"],
    ["claude-sonnet-4-5", "openrouter/claude-sonnet-4.5:free"],
    ["claude-3-5-sonnet-latest", "google/claude-3-5-sonnet-20241022"],
  ])("does not confirm Anthropic's %s by another vendor's %s", (asked, answered) => {
    for (const runtime of [undefined, "claude_code", "opencode"]) expect(compareModels(asked, answered, runtime)).toBe("unknown");
  });

  // Every way of writing one model, against every other: the prefix, the punctuation, the date and the suffix.
  it("never calls one model's spellings different, nor confirms a new one", () => {
    const tails = ["", ":free", "-latest", "-20250929", "@20250929", "-2025-09-29", "-20250929:free", "-latest:free", "-0929", "-0929:free"];
    const names = ["claude-sonnet-4.5", "claude-sonnet-4-5", "claude-sonnet-4_5"].flatMap((name) => tails.map((tail) => [name, tail] as const));
    for (const [name, tail] of names) for (const [other, end] of names) {
      const pair = `${name}${tail} / ${other}${end}`;
      expect(compareModels(`a/${name}${tail}`, `b/${other}${end}`), pair).toBe("unknown");
      const within = compareModels(`a/${name}${tail}`, `a/${other}${end}`);
      if (name === other) expect(within, pair).not.toBe("different");
      else expect(within, pair).toBe("unknown");
    }
  });

  it.each([
    ["anthropic/claude-sonnet-4.5", "anthropic/claude-sonnet-4-5-20250929"],
    ["a/claude-sonnet-4.5:free", "b/claude-sonnet-4-5-20250929:free"],
    ["claude-sonnet-4-5-20250929", "claude-sonnet-4-5"],
    ["claude-opus-4.0:free", "claude-opus-4-20250514:free"],
    ["gpt-x-0613", "gpt-x"],
    ["x-4.100", "x-4-100"],
    ["gpt-x-2026-01-02", "gpt-x-20260102"],
    ["flash-latest:free", "gemini-9-flash"],
  ])("leaves a difference of writing, date or suffix alone open: %s answered as %s", (asked, answered) => { expect(compareModels(asked, answered)).toBe("unknown"); });

  it.each([
    ["openrouter/claude-sonnet-4.5", "anthropic/claude-sonnet-4-5-20250929"],
    ["openrouter/claude-sonnet-4.5:free", "anthropic/claude-sonnet-4-5"],
    ["anthropic/claude-sonnet-4-5-20250929", "openrouter/claude-sonnet-4.5"],
    ["anthropic/claude-sonnet-4-5-20250929", "openrouter/claude-sonnet-4.5:free"],
    ["openrouter/claude-sonnet-4.5", "anthropic/claude-sonnet-4-5-latest"],
    ["a/gpt-5.1", "b/gpt-5-1-2026-01-02"],
    ["a/gpt-4.1", "b/gpt-4-1-0414"],
    ["a/gpt_5", "b/gpt5"],
  ])("neither confirms nor refuses another vendor's %s answered as %s", (asked, answered) => { expect(compareModels(asked, answered)).toBe("unknown"); });

  it.each([
    ["openrouter/claude-sonnet-4.5", "anthropic/claude-sonnet-4-20250514"],
    ["openrouter/claude-sonnet-4.5:free", "anthropic/claude-haiku-4-5"],
    ["openrouter/claude-sonnet-4.5", "anthropic/claude-sonnet-5-5"],
    ["a/claude-sonnet-4.5-20250929", "b/claude-sonnet-4-5-20250514"],
    ["a/gpt-5.1-mini", "b/gpt-5-1"],
    ["a/gpt-5.1", "b/gpt-5-mini-latest"],
  ])("still sees another vendor's plainly different model: %s answered as %s", (asked, answered) => { expect(compareModels(asked, answered)).toBe("different"); });

  it("knows Claude Code's own picker names", () => {
    expect(compareModels("sonnet", "claude-sonnet-5-5", "claude_code")).toBe("same");
    expect(compareModels("opus[1m]", "claude-opus-5-5", "claude_code")).toBe("same");
    expect(compareModels("sonnet", "claude-haiku-5-5", "claude_code")).toBe("different");
    expect(compareModels("opusplan", "claude-opus-5-5", "claude_code")).toBe("unknown");
    expect(compareModels("claude", "claude-opus-5-5", "claude_code")).toBe("unknown");
    expect(compareModels("sonnet", "claude-sonnet-5-5", "opencode")).toBe("different");
    // They are Anthropic's names: another vendor's copy of the family is not what was picked for certain.
    expect(compareModels("sonnet", "anthropic/claude-sonnet-4-5", "claude_code")).toBe("same");
    expect(compareModels("sonnet", "google/claude-sonnet-4-5", "claude_code")).toBe("unknown");
    expect(compareModels("sonnet", "openrouter/claude-4.5-sonnet", "claude_code")).toBe("unknown");
    expect(compareModels("sonnet", "google/claude-haiku-4-5", "claude_code")).toBe("different");
    expect(compareModels("sonnet", "google/gemini-9", "claude_code")).toBe("different");
    expect(compareModels("claude-sonnet-4-5", "anthropic/claude-sonnet-4-5-20250929", "claude_code")).toBe("same");
    expect(compareModels("claude-sonnet-4-5", "google/claude-sonnet-4-5", "claude_code")).toBe("unknown");
  });
});

describe("evidence", () => {
  const said = (models: string[], text = "OK"): ProviderProxyTrialEvent => ({ kind: "generated", models, text });
  const sent: ProviderProxyTrialEvent = { kind: "sent" };

  it("needs the service's own answer to carry the reply and the model", () => {
    expect(boundModelEvidence("m", "OK", [sent, said(["m"], " OK\n")])).toEqual({ verdict: "confirmed", model: "m" });
    expect(boundModelEvidence("m", "OK", [sent, { kind: "answered", status: 200 }])).toMatchObject({ verdict: "unconfirmed" });
    expect(boundModelEvidence("m", "OK", [sent, said(["m"], "a title")])).toMatchObject({ verdict: "unconfirmed" });
    expect(boundModelEvidence("m", "OK", [sent, said([])])).toMatchObject({ verdict: "unconfirmed" });
    // A side request answered by another model is a replacement even where the main one was right.
    expect(boundModelEvidence("m", "OK", [sent, said(["m"]), said(["other"], "a title")])).toEqual({ verdict: "replaced", model: "other" });
    expect(boundModelEvidence("a/gpt-5", "OK", [sent, said(["b/claude-sonnet-4"])])).toEqual({ verdict: "replaced", model: "b/claude-sonnet-4" });
    expect(boundModelEvidence("a/x", "OK", [sent, said(["b/x"])])).toEqual({ verdict: "unconfirmed", model: "b/x" });
    expect(boundModelEvidence("openrouter/claude-sonnet-4.5", "OK", [sent, said(["anthropic/claude-sonnet-4-5-20250929"])])).toMatchObject({ verdict: "unconfirmed" });
    expect(boundModelEvidence("openrouter/claude-sonnet-4.5", "OK", [sent, said(["anthropic/claude-sonnet-4-20250514"])])).toMatchObject({ verdict: "replaced" });
    expect(boundModelEvidence("claude-sonnet-4-5", "OK", [sent, said(["google/claude-sonnet-4-5"])])).toEqual({ verdict: "unconfirmed", model: "google/claude-sonnet-4-5" });
    expect(boundModelEvidence("anthropic/claude-sonnet-4.5", "OK", [sent, said(["anthropic/claude-sonnet-4-5-20250929"])])).toMatchObject({ verdict: "unconfirmed" });
    expect(boundModelEvidence("MiniMax-M2", "OK", [sent, said(["minimax/minimax-m2"])])).toMatchObject({ verdict: "confirmed" });
    expect(boundModelEvidence("m", "OK", [])).toEqual({ verdict: "replaced", model: null });
  });

  it("does not confirm a native default by its name alone, or by two models", () => {
    expect(nativeModelEvidence("claude_code", "default", ["claude-opus-5-5"])).toEqual({ verdict: "confirmed", model: "claude-opus-5-5" });
    expect(nativeModelEvidence("claude_code", null, [])).toEqual({ verdict: "unconfirmed", model: null });
    expect(nativeModelEvidence("claude_code", null, ["claude-opus-5-5", "claude-haiku-5-5"])).toMatchObject({ verdict: "unconfirmed" });
    expect(nativeModelEvidence("claude_code", "sonnet", ["google/claude-sonnet-4-5"])).toEqual({ verdict: "unconfirmed", model: "google/claude-sonnet-4-5" });
    expect(nativeModelEvidence("claude_code", "opus", ["claude-opus-5-5", "claude-haiku-5-5"])).toEqual({ verdict: "replaced", model: "claude-haiku-5-5" });
  });
});

describe("observeGeneration", () => {
  async function observe(shape: "messages" | "responses" | "chat", stream: boolean, payload: unknown[]): Promise<{ events: ProviderProxyTrialEvent[]; passed: boolean }> {
    const raw = stream ? payload.map((item) => `event: e\ndata: ${JSON.stringify(item)}\n\n`).join("") : JSON.stringify(payload[0]);
    const bytes = new TextEncoder().encode(raw);
    const events: ProviderProxyTrialEvent[] = [];
    // Odd-sized pieces, so lines and multi-byte characters are cut anywhere.
    const body = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7)); c.close(); } });
    const out = await observeGeneration(new Response(body, { headers: { "content-type": stream ? "text/event-stream" : "application/json" } }), shape, (event) => events.push(event)).text();
    return { events, passed: out === raw };
  }
  const start = { type: "message_start", message: { model: "m" } };
  const text = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "好的" } };
  const thinking = { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hm" } };
  const end = (stop_reason: string) => ({ type: "message_delta", delta: { stop_reason } });
  const done = { kind: "generated", models: ["m"], text: "好的" };
  const item = { type: "message", content: [{ type: "output_text", text: "好的" }] };

  it.each([
    ["Messages stream", "messages", true, [start, thinking, text, end("end_turn"), { type: "message_stop" }], [done]],
    ["Messages body", "messages", false, [{ type: "message", model: "m", content: [{ type: "text", text: "好的" }], stop_reason: "end_turn" }], [done]],
    ["Responses stream", "responses", true, [{ type: "response.created", response: { model: "m", status: "in_progress" } }, { type: "response.output_text.delta", delta: "好的" }, { type: "response.completed", response: { model: "m", status: "completed", output: [item] } }], [done]],
    ["Responses without deltas", "responses", true, [{ type: "response.output_item.done", item }, { type: "response.completed", response: { model: "m", status: "completed", output: [item] } }], [done]],
    ["Responses body", "responses", false, [{ object: "response", model: "m", status: "completed", output: [item] }], [done]],
    ["cut-off Messages stream", "messages", true, [start, text], []],
    ["Messages tool call", "messages", true, [start, text, end("tool_use"), { type: "message_stop" }], []],
    ["thinking only", "messages", true, [start, thinking, end("end_turn"), { type: "message_stop" }], []],
    ["error inside a stream", "messages", true, [start, text, { type: "error", error: { type: "overloaded_error" } }, { type: "message_stop" }], []],
    ["failed Responses stream", "responses", true, [{ type: "response.output_text.delta", delta: "好的" }, { type: "response.failed", response: { model: "m", status: "failed" } }], []],
    ["incomplete Responses body", "responses", false, [{ object: "response", model: "m", status: "incomplete", output: [item] }], []],
  ] as const)("%s passes on unchanged and reports only a finished answer", async (_name, shape, stream, payload, expected) => {
    expect(await observe(shape, stream, [...payload])).toEqual({ events: expected, passed: true });
  });
});
