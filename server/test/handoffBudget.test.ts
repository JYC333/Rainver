import { describe, expect, it } from "vitest";
import { excerpt, HISTORY_CHARS, resultBudget } from "../src/modules/agentGroups/handoffBudget.js";
import { compactRoomIncrement } from "../src/modules/agentGroups/roomPrompt.js";
import { claudeCacheLifetime } from "../src/modules/runs/cliRuntimeMeasurement.js";
import { toolActivityReminder } from "../src/modules/runs/toolActivityReminder.js";
import type { ThreadEventDraft } from "../src/modules/hosts/threadEventNormalization.js";

describe("handoff budgets", () => {
  it("bounds 100 large reports and preserves evidence references", () => {
    const budget = resultBudget(100);
    const text = "🔥".repeat(5000);
    const report = excerpt(text, budget.report);
    expect(report).toContain("read by run_id");
    expect(report).not.toMatch(/[\uD800-\uDBFF]…/);
    expect(100 * (report.length + excerpt(text, budget.task).length + budget.change + 256)).toBeLessThanOrEqual(HISTORY_CHARS);
    expect(excerpt("[rainver-note-context:123]" + text, 120)).toBe("[Read by run_id]");
    expect(excerpt("check passed", resultBudget(1).report)).toBe("check passed");
  });

  it("keeps recent messages in order and never splits a scoped reference", () => {
    const row = (id: string, content: string) => ({ id, content, user_id: "u", role: "user",
      sender_agent_id: null, instructed_by_user_id: null, created_at: "", run_id: null });
    const history = [row("a", "[rainver-note-context:abc]" + "x".repeat(6000)), row("b", "b"), row("c", "c")];
    const briefing = { ...row("highlight", "attached"), briefing: true };
    const window = compactRoomIncrement([briefing, ...history], 4000);
    expect(window.messages).toEqual([briefing, ...history.slice(1)]);
    expect(window.notice).toContain("message_id: a");
    expect(window.omitted).toEqual(1);
    expect(compactRoomIncrement(history, HISTORY_CHARS).messages).toEqual(history);
  });

  it("requires explicit and complete Claude write durations", () => {
    const ttl = (hour: number, short: number) => claudeCacheLifetime({
      cache_creation_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: hour, ephemeral_5m_input_tokens: short },
    });
    expect(ttl(10, 0)).toBe(3600);
    expect(ttl(8, 2)).toBe(300);
    expect(ttl(7, 0)).toBeUndefined();
    expect(ttl(-1, 11)).toBeUndefined();
    expect(claudeCacheLifetime({ cache_read_input_tokens: 99 })).toBeUndefined();
  });
});

describe("repeated tool evidence", () => {
  const monitor = () => {
    const observe = toolActivityReminder(false);
    let index = 0;
    const call = (kind: string, result = "private output", extra: Partial<ThreadEventDraft> = {}) => {
      const tool_call_id = extra.tool_call_id ?? String(index++);
      const drafts: ThreadEventDraft[] = [
        { event_type: "tool_activity_started", tool_call_id, tool_kind: kind, tool_input_summary: "private argument", ...extra },
        { event_type: "tool_activity_finished", tool_call_id, tool_result_summary: result, status: "succeeded" },
      ];
      observe(drafts);
      return drafts.filter(row => row.status === "runtime_notice");
    };
    return { call, stats: observe.stats };
  };
  it("warns once on three identical read and test cycles without leaking input or output", () => {
    const { call, stats } = monitor();
    const warnings = Array.from({length: 5}, () => [...call("read"), ...call("execute")]).flat();
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings)).not.toContain("private");
    expect(stats()).toEqual({tool_starts: 10, repeated_tool_sequences: 1});
  });
  it("distinguishes progress, edits, incomplete evidence, children and replayed terminal frames", () => {
    const { call, stats } = monitor();
    call("read"); call("read"); call("edit"); call("read"); call("read", "updated");
    for (let i = 0; i < 3; i++) call("read", "x", { tool_details_json: { input_truncated: true } });
    for (let i = 0; i < 3; i++) call("read", "x", { tool_details_json: { subagent_key: "child" } });
    for (let i = 0; i < 4; i++) call("read", "x", { tool_call_id: "same" });
    expect(stats().repeated_tool_sequences).toBe(0);
  });
});
