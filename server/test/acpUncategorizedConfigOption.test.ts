import { describe, expect, it } from "vitest";
import { createCliConversationController } from "../src/modules/runs/cliConversationProtocol.js";

// `claude-agent-acp` sends its `agent` picker without a `category`; the saved
// selection holds `category: null`, the shape the Host probe reported.
function open(input: { value: string; saved: boolean }) {
  const sent: Record<string, unknown>[] = [];
  const controller = createCliConversationController({
    runtime_key: "claude_code", cwd: "/workspace", prompt: "continue",
    session_config: [{
      id: "agent", category: null, type: "select", value: input.value,
      ...(input.saved ? { fallback_to_default: true } : {}),
    }],
  })!;
  const agentOption = (currentValue: string) => ({
    id: "agent", name: "Agent", type: "select", currentValue, options: [{ value: "default" }, { value: "web-fetch" }],
  });
  const send = (message: Record<string, unknown>) => { sent.push(message); };
  const receive = (message: Record<string, unknown>) => controller.receive(message, send, () => {});
  controller.start(send);
  receive({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });
  receive({ jsonrpc: "2.0", id: 2, result: { sessionId: "session-1", configOptions: [agentOption("default")] } });
  return { controller, sent, receive, agentOption };
}

describe("ACP session options without a category", () => {
  it("does not report a saved choice the live session still offers as withdrawn", () => {
    const { controller, sent } = open({ value: "default", saved: true });
    expect(sent.at(-1)?.method).toBe("session/prompt");
    expect(controller.result().dropped_session_config).toBeUndefined();
  });

  it.each([true, false])("applies another choice and accepts its acknowledgement (saved: %s)", (saved) => {
    const { controller, sent, receive, agentOption } = open({ value: "web-fetch", saved });
    const request = sent.at(-1) as { id: number };
    expect(request).toMatchObject({ method: "session/set_config_option", params: { configId: "agent", value: "web-fetch" } });
    receive({ jsonrpc: "2.0", id: request.id, result: { configOptions: [agentOption("web-fetch")] } });
    expect(sent.at(-1)?.method).toBe("session/prompt");
    expect(controller.result().error).toBeNull();
    expect(controller.result().dropped_session_config).toBeUndefined();
  });
});
