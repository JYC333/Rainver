import { REPOSITORY_ACP_ADAPTERS } from "@rainver/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { modelUsageFromAcpQuota, usageFromAcp } from "../src/modules/runs/cliRuntimeMeasurement.js";
import { cliUsageScope } from "../src/modules/runs/cliUsageDiagnostics.js";
import { createCliConversationController } from "../src/modules/runs/cliConversationProtocol.js";

import { setDynamicRuntimeAdapterSpecs } from "../src/modules/runtimeAdapters/dynamicSpecs.js";
import { getRuntimeAdapterSpec } from "../src/modules/runtimeAdapters/specs.js";

beforeAll(() => setDynamicRuntimeAdapterSpecs(["acp_antigravity_acp", "acp_cursor"].map(runtime_key => ({
  ...getRuntimeAdapterSpec("codex_cli")!, runtime_key,
}))));
afterAll(() => setDynamicRuntimeAdapterSpecs([]));

const googleUsage = { inputTokens: 20, cachedReadTokens: 80, cachedWriteTokens: 0,
  outputTokens: 10, thoughtTokens: 5, totalTokens: 115 };

function finish(usage: unknown, runtime_key = "acp_antigravity_acp") {
  const controller = createCliConversationController({ runtime_key, cwd: "/workspace", prompt: "hello" })!;
  const send = () => {};
  const receive = (id: number, result: unknown) => controller.receive({ jsonrpc: "2.0", id, result }, send, send);
  controller.start(send);
  receive(1, { protocolVersion: 1 });
  receive(2, { sessionId: "s1", configOptions: [] });
  receive(4, { stopReason: "end_turn", usage });
  return controller.result();
}

describe("ACP token measurement", () => {
  it.each(["end_turn", "max_turn_requests", "rpc_error"])("keeps the Claude receipt exactly once on %s", (outcome) => {
    const checkpoints: unknown[] = [];
    const events: unknown[] = [];
    const sent: unknown[] = [];
    const send = (frame: unknown) => { sent.push(frame); };
    const controller = createCliConversationController({
      runtime_key: "claude_code", cwd: "/workspace", prompt: "review",
      on_usage_checkpoint: usage => checkpoints.push(usage),
      on_protocol_event: frame => events.push(frame),
    })!;
    const receive = (frame: Record<string, unknown>) => controller.receive({ jsonrpc: "2.0", ...frame }, send, () => {});
    controller.start(send);
    receive({ id: 1, result: { protocolVersion: 1, agentInfo: { name: "claude", version: REPOSITORY_ACP_ADAPTERS.claude_code.version } } });
    expect(sent).toContainEqual(expect.objectContaining({ method: "session/new", params: expect.objectContaining({
      _meta: { claudeCode: { emitRawSDKMessages: [{ type: "result" }] } },
    }) }));
    receive({ id: 2, result: { sessionId: "s1", configOptions: [] } });
    const receipt = { uuid: "receipt-1", session_id: "s1", type: "result", origin: { kind: "human" },
      result: "private SDK payload", usage: { input_tokens: 2, output_tokens: 3,
        cache_read_input_tokens: 70, cache_creation_input_tokens: 25,
        cache_creation: { ephemeral_1h_input_tokens: 20, ephemeral_5m_input_tokens: 5 } } };
    const sdk = (message: unknown) => receive({ method: "_claude/sdkMessage", params: { sessionId: "s1", message } });
    sdk({ ...receipt, uuid: "wrong-session", session_id: "s2" });
    sdk({ ...receipt, uuid: "native-background", origin: { kind: "task-notification" } });
    sdk(receipt);
    sdk(receipt);
    expect(checkpoints).toEqual([expect.objectContaining({ total_tokens: 100, output_tokens: 3 })]);
    expect(JSON.stringify(checkpoints)).not.toContain("private SDK payload");
    if (outcome === "rpc_error") receive({ id: 4, error: { code: -32603, message: "interrupted" } });
    else receive({ id: 4, result: { stopReason: outcome, usage: { inputTokens: 2, outputTokens: 3,
      cachedReadTokens: 70, cachedWriteTokens: 25, totalTokens: 100 },
      _meta: { quota: { model_usage: [
        { model: "claude-opus", token_count: { inputTokens: 2, outputTokens: 3, cachedInputTokens: 70, cachedWriteTokens: 25, totalTokens: 100 } },
        { model: "claude-haiku", token_count: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
      ] } },
    } });
    expect(controller.result().cache_ttl_seconds).toBe(300);
    expect(controller.result().usage).toMatchObject({ total_tokens: 100, cache_creation_input_tokens: 25, cache_creation_1h_input_tokens: 20 });
    if (outcome !== "rpc_error") {
      expect(controller.result().model_usage?.[0]?.usage).toMatchObject({ cache_creation_1h_input_tokens: 20 });
      expect(controller.result().model_usage?.[1]?.usage).not.toHaveProperty("cache_creation_1h_input_tokens");
    }
    expect(controller.result().error === null).toBe(outcome === "end_turn");
    expect(JSON.stringify(events)).not.toContain("private SDK payload");
  });

  it.each([["0.100.9", false], ["0.101.0", true], ["1.0.0", true], ["next", false]])("asks wrapper %s for SDK results: %s", (version, asks) => {
    const sent: unknown[] = [];
    const send = (frame: unknown) => { sent.push(frame); };
    const controller = createCliConversationController({ runtime_key: "claude_code", cwd: "/workspace", prompt: "review" })!;
    controller.start(send);
    controller.receive({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentInfo: { name: "claude", version } } }, send, () => {});
    expect(JSON.stringify(sent).includes("emitRawSDKMessages")).toBe(asks);
  });

  it("keeps unattributed tokens alongside model-specific usage across prompts", () => {
    const controller = createCliConversationController({
      runtime_key: "codex_cli", cwd: "/workspace", prompt: "first", prompts: ["first", "second"],
    })!;
    const send = () => {};
    const receive = (id: number, result: unknown) => controller.receive({ jsonrpc: "2.0", id, result }, send, send);
    controller.start(send);
    receive(1, { protocolVersion: 1 });
    receive(2, { sessionId: "s1", configOptions: [] });
    receive(4, { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } });
    const tokenCount = { inputTokens: 20, outputTokens: 3, totalTokens: 23 };
    receive(5, { stopReason: "end_turn", usage: tokenCount,
      _meta: { quota: { model_usage: [{ model: "codex-model", token_count: tokenCount }] } } });
    expect(controller.result()).toMatchObject({
      completed: true,
      usage: { total_tokens: 35 },
      model_usage: [
        { model: null, usage: { total_tokens: 12 } },
        { model: "codex-model", usage: { total_tokens: 23 } },
      ],
    });
  });

  it("reads concrete model versions from wrapper quota rows and separates Codex cached input", () => {
    const meta = { quota: { model_usage: [{ model: "gpt-6.1-sol", token_count: {
      inputTokens: 20, cachedInputTokens: 80, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 5, totalTokens: 110,
    } }] } };
    expect(modelUsageFromAcpQuota(meta, "codex_cli")).toEqual([{ model: "gpt-6.1-sol", usage: {
      input_tokens: 20, cache_read_input_tokens: 80, cache_creation_input_tokens: 0, output_tokens: 10, reasoning_tokens: 5, total_tokens: 110,
    } }]);
    const claude = { quota: { model_usage: ["claude-opus-5-5", "claude-fable-5-1"].map(model => ({ model,
      token_count: { inputTokens: 20, cachedInputTokens: 80, cachedWriteTokens: 0, outputTokens: 10, reasoningOutputTokens: 0, totalTokens: 110 } })) } };
    expect(modelUsageFromAcpQuota(claude, "claude_code").map(row => row.model)).toEqual(["claude-opus-5-5", "claude-fable-5-1"]);
    expect(modelUsageFromAcpQuota({ quota: { model_usage: [...meta.quota.model_usage, ...meta.quota.model_usage] } }, "codex_cli")).toEqual([]);
  });
  it("uses the negotiated wrapper version to describe Codex's token scope", () => {
    expect(cliUsageScope("codex_cli", "2.5.0")).toBe("run_attempt_aggregate");
    expect(cliUsageScope("codex_cli", REPOSITORY_ACP_ADAPTERS.codex_cli.version)).toBe("run_attempt_aggregate");
    expect(cliUsageScope("codex_cli", "2.5.1-preview.1")).toBe("unknown");
    expect(cliUsageScope("codex_cli")).toBe("unknown");
  });
  it("attributes a turn by its reported model, preserving version changes and unknown defaults", () => {
    for (const model of ["claude-opus-5-5", "claude-opus-5-6", null]) {
      const controller = createCliConversationController({ runtime_key: "claude_code", prompt: "hello", cwd: "/workspace" })!;
      const noop = () => {};
      controller.start(noop);
      controller.receive({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentInfo: { name: "claude", version: "0.101.0" } } }, noop, noop);
      controller.receive({ jsonrpc: "2.0", id: 2, result: { sessionId: "s1", configOptions: [{ category: "model", currentValue: "default" }] } }, noop, noop);
      if (model) controller.receive({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: {
        sessionUpdate: "usage_update", used: 1, size: 100, _meta: { "_claude/model": model },
      } } }, noop, noop);
      controller.receive({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } } }, noop, noop);
      expect(controller.result().model_usage?.map(row => row.model)).toEqual(model ? [model] : []);
      expect(controller.result().acp?.version).toBe("0.101.0");
    }
  });
  it("completes an Antigravity turn with cached input without counting it twice", () => {
    expect(finish(googleUsage)).toMatchObject({ completed: true, error: null,
      usage: { input_tokens: 20, cache_read_input_tokens: 80, output_tokens: 10, reasoning_tokens: 5, total_tokens: 115 } });
  });
  it("keeps Cursor usage unknown when a single ACP prompt result omits it", () => {
    expect(finish(googleUsage, "acp_cursor")).toMatchObject({ completed: true, usage: { total_tokens: 115 } });
    expect(finish(undefined, "acp_cursor")).toMatchObject({ completed: true, error: null, usage: null });
  });

  it("accepts an explicitly absent optional usage measurement", () => {
    expect(finish(null)).toMatchObject({ completed: true, error: null, usage: null });
  });
  it.each([
    { ...googleUsage, totalTokens: 500 },
    { ...googleUsage, cachedReadTokens: 101 },
    { ...googleUsage, inputTokens: -1 },
    { ...googleUsage, inputTokens: "100" },
    { ...googleUsage, outputTokens: 1.5 },
    {}, "invalid",
  ])("still rejects malformed or inconsistent usage: %j", usage => {
    expect(finish(usage).error).toContain("invalid token usage");
  });
  it("keeps Codex cache separate and reasoning inside output", () => {
    expect(usageFromAcp({ inputTokens: 24620, cachedReadTokens: 87808,
      outputTokens: 1312, thoughtTokens: 946, totalTokens: 113740 }))
      .toMatchObject({ input_tokens: 24620, total_tokens: 113740 });
    expect(usageFromAcp(googleUsage)?.input_tokens).toBe(20);
  });
});
