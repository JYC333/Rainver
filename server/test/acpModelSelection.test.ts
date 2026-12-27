import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acpSessionConfigFromRunOverride, createCliConversationController } from "../src/modules/runs/cliConversationProtocol.js";
import { setDynamicRuntimeAdapterSpecs } from "../src/modules/runtimeAdapters/dynamicSpecs.js";
import { getRuntimeAdapterSpec } from "../src/modules/runtimeAdapters/specs.js";

import { conversationConfigOptions, resolveSessionConfig } from "../src/modules/sessions/sessionConfig.js";

const canonicalModel = "claude-fable-5-1";
const modelOption = (currentValue: string, choices = [canonicalModel, "opus"]) => ({
  id: "model", category: "model", type: "select", currentValue,
  options: choices.map((value) => ({ value })),
});

function open(input: {
  resume?: boolean;
  allowResumedModelChange?: boolean;
  runtime?: "claude_code" | "codex_cli" | "opencode";
  alternatives?: string[];
  value?: string;
  managed?: boolean;
  omitSelection?: boolean;
  omitModelOption?: boolean;
  current?: string;
  choices?: string[];
  saved?: boolean;
  version?: string;
  onModel?: (model: string | null) => void;
} = {}) {
  const sent: Record<string, unknown>[] = [];
  let closed = false;
  const send = (message: Record<string, unknown>) => { sent.push(message); };
  const close = () => { closed = true; };
  const controller = createCliConversationController({
    runtime_key: input.runtime ?? "claude_code", cwd: "/workspace", prompt: "continue",
    ...(input.resume ? { runtime_session_id: "session-1" } : {}),
    allow_resumed_model_change: input.allowResumedModelChange,
    on_model_selected: input.onModel,
    wechat_model_alternatives: input.alternatives,
    conversation_managed_model: input.managed,
    session_config: input.omitSelection ? [] : [{
      id: "model", category: "model", type: "select", value: input.value ?? "fable",
      ...(input.saved && !input.managed ? { fallback_to_default: true } : {}),
    }],
  })!;
  const receive = (message: Record<string, unknown>) => controller.receive(message, send, close);
  controller.start(send);
  receive({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, ...(input.version ? { agentInfo: { name: "Agent", version: input.version } } : {}) } });
  receive({ jsonrpc: "2.0", id: 2, result: {
    sessionId: "session-1", configOptions: input.omitModelOption ? [] : [modelOption(input.current ?? canonicalModel, input.choices)],
  } });
  return { controller, sent, receive, closed: () => closed };
}

describe("ACP model selection", () => {
  it("chooses another advertised WeChat model before prompting and never replays a rejected prompt", () => {
    const removed = "opencode/removed-free";
    const limited = "opencode/limited-free";
    const final = "opencode/available-free";
    const { receive, sent, closed } = open({
      runtime: "opencode", value: removed, current: "opencode/paid",
      choices: [limited, final], alternatives: [limited, final],
    });
    expect(sent.at(-1)).toMatchObject({ method: "session/set_config_option", params: { value: limited } });
    receive({ jsonrpc: "2.0", id: sent.at(-1)!.id, error: { code: -32000, data: { status: 429 } } });
    expect(sent.at(-1)).toMatchObject({ method: "session/set_config_option", params: { value: final } });
    receive({ jsonrpc: "2.0", id: sent.at(-1)!.id, result: { configOptions: [modelOption(final, [final])] } });
    expect(sent.filter(message => message.method === "session/prompt")).toHaveLength(1);
    receive({ jsonrpc: "2.0", id: sent.at(-1)!.id, error: { code: -32000, data: { status: 429 } } });
    expect(closed()).toBe(true);
    expect(sent.filter(message => message.method === "session/prompt")).toHaveLength(1);
  });

  it("switches an unlocked resumed WeChat session to a free model before prompting", () => {
    const { receive, sent } = open({
      runtime: "opencode", resume: true, allowResumedModelChange: true, value: "paid",
      current: "free", choices: ["paid", "free"], alternatives: ["free"],
    });
    const config = sent.at(-1)!;
    expect(config).toMatchObject({ method: "session/set_config_option", params: { value: "paid" } });
    receive({ jsonrpc: "2.0", id: config.id, error: { code: -32000, data: { status: 429 } } });
    expect(sent.at(-1)).toMatchObject({ method: "session/prompt" });
    expect(sent.filter(message => message.method === "session/prompt")).toHaveLength(1);
  });

  it.each([[["free"]], [["paid", "free"]]])("reuses an approved free model on a locked WeChat session (%j)", choices => {
    const { sent, closed } = open({
      runtime: "opencode", resume: true, allowResumedModelChange: false,
      value: "paid", current: "free", choices, alternatives: ["another-free", "free"],
    });
    expect(sent.at(-1)).toMatchObject({ method: "session/prompt" });
    expect(sent.filter(message => message.method === "session/set_config_option")).toHaveLength(0);
    expect(closed()).toBe(false);
  });

  it.each([429, 503])("does not replay an accepted WeChat prompt after upstream %s", status => {
    const { receive, sent, closed } = open({
      runtime: "opencode", value: "paid", current: "paid",
      choices: ["paid", "free"], alternatives: ["free"],
    });
    const prompt = sent.at(-1)!;
    expect(prompt.method).toBe("session/prompt");
    receive({ jsonrpc: "2.0", id: prompt.id, error: { code: -32000, data: { status } } });
    expect(closed()).toBe(true);
    expect(sent.at(-1)).toBe(prompt);
  });

  it("denies WeChat fallback if the new session has already reported activity", () => {
    const { receive, sent, closed } = open({
      runtime: "opencode", value: "paid", current: "default",
      choices: ["paid", "free"], alternatives: ["free"],
    });
    const config = sent.at(-1)!;
    expect(config.method).toBe("session/set_config_option");
    receive({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-1", update: {
      sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Write",
    } } });
    receive({ jsonrpc: "2.0", id: config.id, error: { code: -32000, data: { status: 429 } } });
    expect(closed()).toBe(true);
    expect(sent.at(-1)).toBe(config);
  });

  it("presents the runtime default without saving the current concrete model", async () => {
    const advertised = [{
      id: "model", category: "model", name: "Model", description: null, type: "select" as const,
      current_value: "fable",
      options: ["default", "fable", "opus"].map(value => ({ value, name: value, description: null, group: null })),
    }];
    const options = conversationConfigOptions(advertised);
    expect(options[0]).toMatchObject({ current_value: "default", options: advertised[0]!.options });
    expect(advertised[0]?.current_value).toBe("fable");
    await expect(resolveSessionConfig(undefined, async () => [], options, "claude_code"))
      .resolves.toEqual({ selections: [], dropped: [], source: "saved" });

    const saved = [{ id: "model", category: "model", type: "select", value: "claude-retired" }];
    await expect(resolveSessionConfig(undefined, async () => saved, options, "claude_code"))
      .resolves.toEqual({ selections: saved, dropped: [], source: "saved" });
  });

  it("does not synthesize a default choice onto an empty model select option", () => {
    const emptyModel = [{
      id: "model", category: "model", name: "Model", description: null, type: "select" as const,
      current_value: "",
      options: [],
    }];
    expect(conversationConfigOptions(emptyModel)).toEqual(emptyModel);
  });

  it("reports the resolved model only after its selection is acknowledged", () => {
    const observed: Array<string | null> = [];
    const { receive } = open({ onModel: model => { observed.push(model); } });
    expect(observed).toEqual([]);
    receive({ jsonrpc: "2.0", id: 3, result: { configOptions: [modelOption(canonicalModel)] } });
    expect(observed).toEqual([canonicalModel]);
    receive({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-1", update: {
      sessionUpdate: "config_option_update", configOptions: [modelOption("opus")],
    } } });
    expect(observed).toEqual([canonicalModel, "opus"]);
  });

  it("does not report a failed model selection as the selected model", () => {
    const observed: Array<string | null> = [];
    const { receive } = open({ onModel: model => { observed.push(model); } });
    receive({ jsonrpc: "2.0", id: 3, error: { code: -32602, message: "Invalid model" } });
    expect(observed).toEqual([]);
  });

  it("treats the default policy as an unknown model, rather than an identity", () => {
    const observed: Array<string | null> = [];
    open({ value: "default", current: "default", choices: ["default"], onModel: model => { observed.push(model); } });
    expect(observed).toEqual([null]);
  });

  it.each([false, true])("lets the adapter resolve a model alias (resume=%s)", (resume) => {
    const { controller, sent, receive } = open({ resume });
    expect(sent.at(-1)).toMatchObject({ method: "session/set_config_option", params: { value: "fable" } });
    expect(sent.some((message) => message.method === "session/prompt")).toBe(false);
    receive({ jsonrpc: "2.0", id: 3, result: { configOptions: [modelOption(canonicalModel)] } });
    expect(sent.at(-1)?.method).toBe("session/prompt");
    receive({ jsonrpc: "2.0", id: 4, result: {
      stopReason: "end_turn", usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
    } });
    expect(controller.result()).toMatchObject({ completed: true, error: null });
    expect(controller.result().model_usage).toMatchObject([{ model: canonicalModel }]);
  });

  it("keeps the reply model unknown when ACP only echoes the selected configuration", () => {
    const { controller, receive } = open({ value: canonicalModel });
    receive({ jsonrpc: "2.0", id: 4, result: {
      stopReason: "end_turn", usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
    } });
    expect(controller.result().reply_model).toBeUndefined();
  });

  it("records only current answer model evidence", () => {
    const { controller, receive } = open({ value: canonicalModel });
    receive({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-1", update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Answer" },
      _meta: { "_claude/model": "claude-observed" },
    } } });
    receive({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } });
    expect(controller.result().reply_model).toBe("claude-observed");
  });

  it("names the session once it holds a prompt, then with each occupancy it reports", () => {
    const progress: unknown[] = [];
    const sent: Record<string, unknown>[] = [];
    const send = (message: Record<string, unknown>) => { sent.push(message); };
    const controller = createCliConversationController({ runtime_key: "claude_code", cwd: "/workspace", prompt: "work",
      on_session_progress: item => { progress.push(item); } })!;
    const receive = (message: Record<string, unknown>) => controller.receive({ jsonrpc: "2.0", ...message }, send, () => {});
    controller.start(send);
    receive({ id: 1, result: { protocolVersion: 1 } });
    expect(progress).toEqual([]);
    receive({ id: 2, result: { sessionId: "session-1", configOptions: [] } });
    expect(sent.at(-1)?.method).toBe("session/prompt");
    receive({ method: "session/update", params: { sessionId: "session-1", update: { sessionUpdate: "usage_update", used: 5, size: 100 } } });
    expect(progress).toEqual([{ session_id: "session-1", context_window: null }, { session_id: "session-1", context_window: { used: 5, size: 100 } }]);
  });

  it("holds a model switch before prompting when the resumed context needs a handoff", () => {
    const { controller, sent, closed } = open({ resume: true, allowResumedModelChange: false, value: "opus" });
    expect(controller.result().error).toContain("Model not switched");
    expect(controller.result().resume_handshake_failed).toBeUndefined();
    expect(closed()).toBe(true);
    expect(sent.map(message => message.method)).toEqual(["initialize", "session/resume"]);
  });

  it("still prompts a resumed session on its current model when a switch would be held", () => {
    const { controller, sent } = open({ resume: true, allowResumedModelChange: false, value: canonicalModel });
    expect(controller.result().error).toBeNull();
    expect(sent.at(-1)?.method).toBe("session/prompt");
  });

  it("resumes a session that may not switch as it is when it already stands on the one choice the picker alias names", () => {
    // The alias was resolved to its canonical value on an earlier turn; the full session reports that value on resume.
    const observed: Array<string | null> = [];
    const { controller, sent, receive } = open({ resume: true, allowResumedModelChange: false, value: "fable", current: canonicalModel,
      onModel: model => { observed.push(model); } });
    expect(controller.result().error).toBeNull();
    expect(sent.map(message => message.method)).toEqual(["initialize", "session/resume", "session/prompt"]);
    receive({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn", usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } } });
    expect(controller.result()).toMatchObject({ completed: true, error: null });
    expect(controller.result().model_usage).toMatchObject([{ model: canonicalModel }]);
  });

  it.each([
    ["names two advertised choices", ["claude-fable-4-0", canonicalModel], canonicalModel],
    ["names another choice than the current one", [canonicalModel, "claude-opus-5-5"], canonicalModel, "opus"],
  ])("still holds a resumed switch when the alias %s", (_case, choices, current, value = "fable") => {
    const { controller, sent } = open({ resume: true, allowResumedModelChange: false, value, current, choices });
    expect(controller.result().error).toContain("Model not switched");
    expect(sent.map(message => message.method)).toEqual(["initialize", "session/resume"]);
  });

  describe("a resumed session that may not switch, reported on the symbolic default", () => {
    // What the Claude adapter advertises: `default` first, described by the display name of the model it stands for.
    const picker = [
      { value: "default", name: "Default (recommended)", description: "Opus 5.6" },
      { value: "opus", name: "Opus 5.6", description: "For complex work" },
      { value: "sonnet", name: "Sonnet 5.6", description: "For everyday work" },
    ];
    const resumed = (value: string, currentValue: string, options: Record<string, unknown>[] = picker) => {
      const sent: Record<string, unknown>[] = [];
      const send = (message: Record<string, unknown>) => { sent.push(message); };
      const controller = createCliConversationController({
        runtime_key: "claude_code", cwd: "/workspace", prompt: "continue",
        runtime_session_id: "session-1", allow_resumed_model_change: false,
        session_config: [{ id: "model", category: "model", type: "select", value }],
      })!;
      controller.start(send);
      controller.receive({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }, send, () => {});
      controller.receive({ jsonrpc: "2.0", id: 2, result: { sessionId: "session-1",
        configOptions: [{ id: "model", category: "model", type: "select", currentValue, options }] } }, send, () => {});
      return { sent, send, controller };
    };
    const methods = (sent: Record<string, unknown>[]) => sent.map((message) => message.method);

    it.each([["opus", "default"], ["default", "opus"]])("prompts as it is when %s is requested and %s is the same model", (value, current) => {
      const { sent, send, controller } = resumed(value, current);
      expect(controller.result().error).toBeNull();
      expect(methods(sent)).toEqual(["initialize", "session/resume", "session/prompt"]);
      controller.receive({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn", usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } } }, send, () => {});
      expect(controller.result().model_usage).toMatchObject([{ model: "opus" }]);
    });

    it.each([
      ["another model than the default is requested", "sonnet", "default", picker],
      ["the session is on a model the default no longer stands for", "opus", "claude-opus-5-5", [...picker, { value: "claude-opus-5-5", name: "Opus 5.5" }]],
      ["the default does not say what it stands for", "opus", "default", [{ value: "default", name: "Default" }, picker[1]!]],
      ["two choices carry the default's name", "opus", "default", [...picker, { value: "opus[1m]", name: "Opus 5.6" }]],
    ])("still holds the switch when %s", (_case, value, current, options) => {
      const { sent, controller } = resumed(value, current, options);
      expect(controller.result().error).toContain("Model not switched");
      expect(methods(sent)).toEqual(["initialize", "session/resume"]);
    });
  });

  // Codex opens a resumed thread on its own configured model, whichever one the thread ran on.
  it.each([[true, ["initialize", "session/resume", "session/set_config_option", "session/prompt"]], [false, ["initialize", "session/resume"]]])(
    "sets a resumed Codex session to the requested model only when allowed (%s)", (allowed, expected) => {
      const sent: Record<string, unknown>[] = [];
      const send = (message: Record<string, unknown>) => { sent.push(message); };
      const model = (currentValue: string) => ({ id: "model", category: "model", type: "select", currentValue,
        options: [{ value: "gpt-6.2-sol" }, { value: "gpt-6.3-astra" }] });
      const controller = createCliConversationController({
        runtime_key: "codex_cli", cwd: "/workspace", prompt: "continue", runtime_session_id: "session-1", allow_resumed_model_change: allowed,
        session_config: [{ id: "model", category: "model", type: "select", value: "gpt-6.2-sol" }],
      })!;
      controller.start(send);
      controller.receive({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }, send, () => {});
      controller.receive({ jsonrpc: "2.0", id: 2, result: { sessionId: "session-1", configOptions: [model("gpt-6.3-astra")] } }, send, () => {});
      const set = sent.find((message) => message.method === "session/set_config_option");
      if (set) controller.receive({ jsonrpc: "2.0", id: set.id, result: { configOptions: [model("gpt-6.2-sol")] } }, send, () => {});
      expect(sent.map((message) => message.method)).toEqual(expected);
    });

  it("stops without prompting when the runtime rejects the alias", () => {
    const { controller, sent, receive, closed } = open({ value: "unavailable-model" });
    receive({ jsonrpc: "2.0", id: 3, error: { code: -32602, message: "Invalid model alias" } });
    expect(controller.result().error).toContain("Invalid model alias");
    expect(closed()).toBe(true);
    expect(sent.some((message) => message.method === "session/prompt")).toBe(false);
  });

  it.each([
    { configOptions: [] },
    { configOptions: [modelOption("unadvertised-model")] },
    { configOptions: [{ ...modelOption(canonicalModel), category: "mode" }] },
    { configOptions: [{ ...modelOption(canonicalModel), type: "boolean" }] },
  ])("rejects an invalid alias acknowledgement: %j", (result) => {
    const { controller, sent, receive } = open();
    receive({ jsonrpc: "2.0", id: 3, result });
    expect(controller.result().error).toContain("did not apply session option");
    expect(sent.some((message) => message.method === "session/prompt")).toBe(false);
  });

  it("does not accept another model in place of an explicitly advertised selection", () => {
    const { controller, sent, receive } = open({ value: canonicalModel, current: "opus" });
    receive({ jsonrpc: "2.0", id: 3, result: { configOptions: [modelOption("opus")] } });
    expect(controller.result().error).toContain("did not apply session option");
    expect(sent.some((message) => message.method === "session/prompt")).toBe(false);
  });

  it("keeps exact model validation for runtimes that do not declare alias support", () => {
    const { controller, sent } = open({ runtime: "codex_cli" });
    expect(controller.result().error).toContain("did not advertise value 'fable'");
    expect(sent.some((message) => message.method === "session/set_config_option")).toBe(false);
  });

  it.each([
    ["opencode", "2.5.1", true], ["opencode", "1.18.31", false], ["opencode", undefined, false], ["codex_cli", "2.5.1", false],
  ] as const)("explains a missing native-login model only where the login cannot be shared: %s %s", (runtime, version, explained) => {
    const { controller, sent } = open({ runtime, version, value: "minimax-cn-coding-plan/MiniMax-M4", current: "opencode/free", choices: ["opencode/free"] });
    const error = controller.result().error;
    expect(error).toContain("did not advertise value 'minimax-cn-coding-plan/MiniMax-M4'");
    expect(/Model Provider/.test(error ?? "")).toBe(explained);
    expect(sent.some((message) => message.method === "session/set_config_option" || message.method === "session/prompt")).toBe(false);
  });

  it("preserves an already-current model even when it is outside the picker", () => {
    const { controller, sent } = open({ value: canonicalModel, choices: ["opus"] });
    expect(controller.result().error).toBeNull();
    expect(sent.at(-1)?.method).toBe("session/prompt");
    expect(sent.some((message) => message.method === "session/set_config_option")).toBe(false);
  });

  it("does not permit aliases for permission modes", () => {
    const sent: Record<string, unknown>[] = [];
    const send = (message: Record<string, unknown>) => { sent.push(message); };
    const controller = createCliConversationController({
      runtime_key: "claude_code", cwd: "/workspace", prompt: "continue",
      session_config: [{ id: "mode", category: "mode", type: "select", value: "unknown" }],
    })!;
    controller.start(send);
    controller.receive({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }, send, () => {});
    controller.receive({ jsonrpc: "2.0", id: 2, result: { sessionId: "s1", configOptions: [{
      id: "mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default" }],
    }] } }, send, () => {});
    expect(controller.result().error).toContain("did not advertise value 'unknown'");
    expect(sent.some((message) => message.method === "session/prompt")).toBe(false);
  });

  it("accepts an alias when the session moves to the model it names", () => {
    const { controller, sent, receive } = open({ current: "opus" });
    receive({ jsonrpc: "2.0", id: 3, result: { configOptions: [modelOption(canonicalModel)] } });
    expect(controller.result().error).toBeNull();
    expect(sent.at(-1)?.method).toBe("session/prompt");
  });

  it("refuses an alias the adapter ignored and answered with its unchanged default", () => {
    const { controller, sent, receive } = open({ value: "unknown-model", current: "opus" });
    expect(sent.at(-1)).toMatchObject({ method: "session/set_config_option", params: { value: "unknown-model" } });
    receive({ jsonrpc: "2.0", id: 3, result: { configOptions: [modelOption("opus")] } });
    expect(controller.result().error).toContain("did not apply session option");
    expect(sent.some((message) => message.method === "session/prompt")).toBe(false);
  });

  it("keeps the runtime default for a saved alias the adapter did not apply, and says so", () => {
    const { controller, sent, receive } = open({ value: "unknown-model", current: "opus", saved: true });
    receive({ jsonrpc: "2.0", id: 3, result: { configOptions: [modelOption("opus")] } });
    expect(controller.result().error).toBeNull();
    expect(sent.at(-1)?.method).toBe("session/prompt");
    expect(controller.result().dropped_session_config).toEqual([
      { id: "model", category: "model", value: "unknown-model", reason: "not_applied" },
    ]);
  });

  it("drops a saved model the live session no longer advertises instead of failing the turn", () => {
    const { controller, sent } = open({ runtime: "codex_cli", value: "retired-model", current: "opus", saved: true });
    expect(controller.result().error).toBeNull();
    expect(sent.some((message) => message.method === "session/set_config_option")).toBe(false);
    expect(sent.at(-1)?.method).toBe("session/prompt");
    expect(controller.result().dropped_session_config).toEqual([
      { id: "model", category: "model", value: "retired-model", reason: "value_unavailable" },
    ]);
  });

  it.each(["codex_cli", "claude_code", "opencode"] as const)(
    "uses the live %s model when the adapter doesn't offer a default reset",
    runtime => {
      for (const omitSelection of [true, false]) {
        const observed: Array<string | null> = [];
        const { controller, sent } = open({
          runtime, managed: true, omitSelection, value: "default",
          current: "host-model", choices: ["host-model", "another-model"],
          onModel: model => { observed.push(model); },
        });
        expect(controller.result().error).toBeNull();
        expect(sent.some(message => message.method === "session/set_config_option")).toBe(false);
        expect(sent.at(-1)?.method).toBe("session/prompt");
        expect(observed).toEqual(["host-model"]);
      }
    },
  );

  it("starts a default Codex turn without a model picker", () => {
    const { controller, sent } = open({ runtime: "codex_cli", managed: true, value: "default", omitModelOption: true });
    expect(controller.result().error).toBeNull();
    expect(sent.at(-1)?.method).toBe("session/prompt");
  });

  it("accepts the model selected by the adapter's default option", () => {
    const observed: Array<string | null> = [];
    const { controller, receive, sent } = open({
      managed: true, value: "default", current: "previous-model",
      choices: ["default", "previous-model"], onModel: model => { observed.push(model); },
    });
    expect(sent.at(-1)).toMatchObject({ method: "session/set_config_option", params: { value: "default" } });
    receive({ jsonrpc: "2.0", id: sent.at(-1)!.id, result: {
      configOptions: [modelOption("runtime-resolved-model", ["default"])],
    } });
    expect(controller.result().error).toBeNull();
    expect(sent.at(-1)?.method).toBe("session/prompt");
    expect(observed).toEqual(["runtime-resolved-model"]);
  });

  it("preserves a withdrawn Codex choice and stops before prompting if it cannot be applied", async () => {
    const selection = { id: "model", category: "model", type: "select", value: "saved-model" };
    const { selections, dropped } = await resolveSessionConfig(undefined, async () => [selection], [], "codex_cli");
    expect(selections).toEqual([selection]);
    expect(dropped).toEqual([]);
    expect(acpSessionConfigFromRunOverride({ acp_session_config_source: "saved", acp_session_config: selections }, true))
      .toEqual([selection]);
    expect(acpSessionConfigFromRunOverride({ acp_session_config_dropped: [{ ...selection, reason: "value_unavailable" }] }, true))
      .toEqual([selection]);
    const { controller, sent } = open({ runtime: "codex_cli", managed: true, value: "saved-model", current: "host-model", choices: ["host-model"], saved: true });
    expect(controller.result().error).toContain("did not advertise value 'saved-model'");
    expect(sent.some(message => message.method === "session/prompt")).toBe(false);
  });

  it("marks only saved Run selections as falling back to the runtime default", () => {
    const selection = { id: "model", category: "model", type: "select", value: "opus" };
    expect(acpSessionConfigFromRunOverride({ acp_session_config: [selection] })).toEqual([selection]);
    expect(acpSessionConfigFromRunOverride({ acp_session_config: [selection], acp_session_config_source: "saved" }))
      .toEqual([{ ...selection, fallback_to_default: true }]);
  });
});

describe("Cursor parameterized vs legacy variant model compatibility", () => {
  beforeAll(() => setDynamicRuntimeAdapterSpecs([{ ...getRuntimeAdapterSpec("codex_cli")!, runtime_key: "acp_cursor", display_name: "Cursor" }]));
  afterAll(() => setDynamicRuntimeAdapterSpecs([]));
  const parameterizedOptions = [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "agent", options: [{ value: "agent", name: "Agent" }] },
    {
      id: "model", name: "Model", category: "model", type: "select", currentValue: "default",
      options: [
        { value: "default", name: "Auto" },
        { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet" },
        { value: "gpt-5.2", name: "GPT-5.2" },
      ],
    },
  ];
  const variantOptions = [
    {
      id: "model", name: "Model", category: "model", type: "select", currentValue: "default[]",
      options: [
        { value: "default[]", name: "Auto" },
        { value: "sonnet-4[thinking=high]", name: "Sonnet 4 Thinking" },
      ],
    },
  ];

  it("negotiates parameterizedModelPicker for Cursor, confirms set_config_option receipt, and records canonical observed options on completion", () => {
    const sent: Record<string, unknown>[] = [];
    const observed: Array<string | null> = [];
    const send = (message: Record<string, unknown>) => { sent.push(message); };
    const controller = createCliConversationController({
      runtime_key: "acp_cursor",
      cwd: "/workspace",
      prompt: "switch model",
      conversation_managed_model: true,
      session_config: [{ id: "model", category: "model", type: "select", value: "gpt-5.2" }],
      on_model_selected: (model) => { observed.push(model); },
    })!;
    controller.start(send);
    expect(sent[0]).toMatchObject({
      method: "initialize",
      params: { clientCapabilities: { _meta: { parameterizedModelPicker: true } } },
    });
    controller.receive({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }, send, () => {});
    controller.receive({ jsonrpc: "2.0", id: 2, result: { sessionId: "cur-1", configOptions: parameterizedOptions } }, send, () => {});
    expect(sent.at(-1)).toMatchObject({
      method: "session/set_config_option",
      params: { sessionId: "cur-1", configId: "model", value: "gpt-5.2" },
    });
    const updatedOptions = parameterizedOptions.map((opt) => opt.id === "model" ? { ...opt, currentValue: "gpt-5.2" } : opt);
    controller.receive({ jsonrpc: "2.0", id: 3, result: { configOptions: updatedOptions } }, send, () => {});
    expect(sent.at(-1)).toMatchObject({ method: "session/prompt" });
    controller.receive({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } }, send, () => {});
    const res = controller.result();
    expect(res.completed).toBe(true);
    expect(res.error).toBeNull();
    expect(observed).toContain("gpt-5.2");
    expect(res.observed_session_config_options).toEqual([
      expect.objectContaining({ id: "mode", category: "mode", current_value: "agent" }),
      expect.objectContaining({
        id: "model",
        category: "model",
        current_value: "gpt-5.2",
        options: expect.arrayContaining([expect.objectContaining({ value: "gpt-5.2" })]),
      }),
    ]);
  });

  it("keeps legacy variants mode when a saved Cursor conversation still selects default[]", () => {
    const sent: Record<string, unknown>[] = [];
    const send = (message: Record<string, unknown>) => { sent.push(message); };
    const controller = createCliConversationController({
      runtime_key: "acp_cursor",
      cwd: "/workspace",
      prompt: "keep saved variant",
      conversation_managed_model: true,
      session_config: [{ id: "model", category: "model", type: "select", value: "default[]" }],
    })!;
    controller.start(send);
    const meta = ((sent[0] as { params?: { clientCapabilities?: { _meta?: Record<string, unknown> } } }).params?.clientCapabilities?._meta) ?? {};
    expect(meta.parameterizedModelPicker).toBeUndefined();
    controller.receive({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }, send, () => {});
    controller.receive({ jsonrpc: "2.0", id: 2, result: { sessionId: "cur-v1", configOptions: variantOptions } }, send, () => {});
    expect(sent.some((m) => m.method === "session/set_config_option")).toBe(false);
    expect(sent.at(-1)).toMatchObject({ method: "session/prompt" });
  });

  it("preserves retained session handoff protection when a resumed Cursor session cannot switch models in place", () => {
    const sent: Record<string, unknown>[] = [];
    const send = (message: Record<string, unknown>) => { sent.push(message); };
    const controller = createCliConversationController({
      runtime_key: "acp_cursor",
      cwd: "/workspace",
      prompt: "switch on full session",
      runtime_session_id: "cur-resumed",
      allow_resumed_model_change: false,
      conversation_managed_model: true,
      session_config: [{ id: "model", category: "model", type: "select", value: "gpt-5.2" }],
    })!;
    controller.start(send);
    controller.receive({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }, send, () => {});
    controller.receive({ jsonrpc: "2.0", id: 2, result: { sessionId: "cur-resumed", configOptions: parameterizedOptions } }, send, () => {});
    const res = controller.result();
    expect(res.retained_model_handoff_required).toBe(true);
    expect(res.observed_session_config_options).toBeUndefined();
    expect(sent.some((m) => m.method === "session/set_config_option" || m.method === "session/prompt")).toBe(false);
  });

  it("handles explicit Cursor switch back to default on both new (default) and legacy (default[]) protocols, rejecting refusals and unapplied concrete echoes", () => {
    const runSwitch = (
      mode: "new" | "legacy",
      receipt: "ok" | "error" | "unchanged" | "other_concrete",
    ) => {
      const sent: Record<string, unknown>[] = [];
      const send = (message: Record<string, unknown>) => { sent.push(message); };
      const initialOptions = mode === "new"
        ? parameterizedOptions.map((opt) => opt.id === "model" ? { ...opt, currentValue: "gpt-5.2" } : opt)
        : variantOptions.map((opt) => opt.id === "model" ? { ...opt, currentValue: "claude-4.5-sonnet[thinking=high]" } : opt);
      const expectedValue = mode === "new" ? "default" : "default[]";
      const unchangedValue = mode === "new" ? "gpt-5.2" : "claude-4.5-sonnet[thinking=high]";
      const otherValue = mode === "new" ? "claude-4.5-sonnet" : "gpt-5.2[]";
      const controller = createCliConversationController({
        runtime_key: "acp_cursor",
        cwd: "/workspace",
        prompt: "back to default",
        runtime_session_id: "cur-resumed",
        conversation_managed_model: true,
        session_config: [{ id: "model", category: "model", type: "select", value: "default" }],
      })!;
      controller.start(send);
      controller.receive({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }, send, () => {});
      controller.receive({ jsonrpc: "2.0", id: 2, result: { sessionId: "cur-resumed", configOptions: initialOptions } }, send, () => {});
      const setReq = sent.at(-1);
      expect(setReq).toMatchObject({
        method: "session/set_config_option",
        params: { sessionId: "cur-resumed", configId: "model", value: expectedValue },
      });
      if (receipt === "error") {
        controller.receive({ jsonrpc: "2.0", id: setReq!.id, error: { code: -32602, message: "Cannot switch to default" } }, send, () => {});
      } else {
        const echoed = receipt === "ok" ? expectedValue : receipt === "unchanged" ? unchangedValue : otherValue;
        controller.receive({
          jsonrpc: "2.0",
          id: setReq!.id,
          result: { configOptions: initialOptions.map((opt) => opt.id === "model" ? { ...opt, currentValue: echoed } : opt) },
        }, send, () => {});
      }
      return { controller, sent };
    };

    for (const mode of ["new", "legacy"] as const) {
      const ok = runSwitch(mode, "ok");
      expect(ok.controller.result().error).toBeNull();
      expect(ok.sent.at(-1)).toMatchObject({ method: "session/prompt" });

      const refused = runSwitch(mode, "error");
      expect(refused.controller.result().error).toContain("Cannot switch to default");
      expect(refused.sent.some((m) => m.method === "session/prompt")).toBe(false);

      const unchanged = runSwitch(mode, "unchanged");
      expect(unchanged.controller.result().error).toContain("did not apply session option 'model'");
      expect(unchanged.sent.some((m) => m.method === "session/prompt")).toBe(false);

      const other = runSwitch(mode, "other_concrete");
      expect(other.controller.result().error).toContain("did not apply session option 'model'");
      expect(other.sent.some((m) => m.method === "session/prompt")).toBe(false);
    }
  });

  it("refuses a non-Cursor adapter that echoes the unchanged concrete model on a default reset", () => {
    const { controller, receive, sent } = open({
      runtime: "claude_code", managed: true, value: "default", current: "previous-model",
      choices: ["default", "previous-model"],
    });
    expect(sent.at(-1)).toMatchObject({ method: "session/set_config_option", params: { value: "default" } });
    receive({ jsonrpc: "2.0", id: sent.at(-1)!.id, result: {
      configOptions: [modelOption("previous-model", ["default", "previous-model"])],
    } });
    expect(controller.result().error).toContain("did not apply session option 'model'");
    expect(sent.some((m) => m.method === "session/prompt")).toBe(false);
  });
});
