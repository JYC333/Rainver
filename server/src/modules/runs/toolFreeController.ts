import type { CliStdioController } from "./localCliExecution.js";

/**
 * A runtime's own controller, except that it may do nothing but answer: a
 * permission is refused instead of pre-approved, and the first tool call ends
 * the turn. Used where a launch is a question, not work — a runtime trial, an
 * Agent organising work documents.
 */
export function withoutTools(inner: CliStdioController, input: { refusal: string; onPrompt?: () => void; stop: () => void }): { controller: CliStdioController; usedTools: () => boolean; opened: () => boolean; prompted: () => boolean } {
  let used = false;
  let opened = false;
  let prompted = false;
  const watched = (send: (message: Record<string, unknown>) => void) => (message: Record<string, unknown>) => {
    if (message.method === "session/prompt") { prompted = true; input.onPrompt?.(); }
    send(message);
  };
  const refuse = (closeStdin: () => void) => {
    used = true;
    inner.reject(input.refusal);
    closeStdin();
    input.stop();
  };
  return {
    usedTools: () => used,
    opened: () => opened,
    prompted: () => prompted,
    controller: {
      start: (send) => inner.start(watched(send)),
      receive: async (message, send, closeStdin) => {
        if (used) return;
        if (typeof (message.result as { sessionId?: unknown } | undefined)?.sessionId === "string") opened = true;
        const update = (message.params as { update?: { sessionUpdate?: unknown } } | undefined)?.update?.sessionUpdate;
        if (message.method === "session/request_permission") {
          send({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } });
          refuse(closeStdin);
          return;
        }
        if (message.method === "session/update" && (update === "tool_call" || update === "tool_call_update" || update === "subagent_update")) { refuse(closeStdin); return; }
        await inner.receive(message, watched(send), closeStdin);
      },
      reject: (message) => inner.reject(message),
      result: () => inner.result(),
    },
  };
}
