import { TurnPartSchema } from "@rainver/protocol";
import { createThreadEventNormalizer } from "../src/modules/hosts/threadEventNormalization.js";
import { outputRef } from "../src/modules/hosts/runOutputDelivery.js";
import { linkedOutputRefs } from "../src/modules/runs/turnOutputs.js";
import { describe, expect, it } from "vitest";
import {
  appendActionPreviewParts,
  projectHostThreadTurn,
  projectRunEventTurn,
  type HostThreadEventRow,
  type RunEventRow,
} from "../src/modules/runs/turnProjection.js";

function hostRow(row: Partial<HostThreadEventRow> & { event_index: number; event_type: string }): HostThreadEventRow {
  return {
    text: null, tool_call_id: null, tool_name: null, tool_input_summary: null,
    tool_kind: null, tool_result_summary: null, status: null, ...row,
  };
}

function runRow(row: Partial<RunEventRow> & { event_index: number; event_type: string }): RunEventRow {
  return { status: "succeeded", summary: null, error_code: null, error_message: null, metadata_json: null, ...row };
}

describe("turn projection", () => {
  it("marks a successful update of the same Host call as recovered without carrying its failed output", () => {
    const event = (event_index: number, status: string, launch_id = "launch-a", tool_call_id = "same") => hostRow({
      event_index, event_type: "tool_activity_finished", tool_call_id, tool_name: "read", status, launch_id,
      ...(status === "failed" ? { tool_result_summary: "Failed output", tool_details_json: { error: "Old error", exit_code: 1 } } : {}),
    });
    const turn = projectHostThreadTurn([
      event(0, "failed"), event(1, "completed", "launch-b"),
      event(2, "in_progress"), event(3, "completed"), event(4, "failed", "launch-a", "other"),
      event(5, "completed", "launch-a", "separate"),
    ]);
    expect(turn.parts).toMatchObject([
      { status: "succeeded", recovered: true, output: null },
      { status: "succeeded" },
      { status: "failed" },
      { status: "succeeded" },
    ]);
    expect(turn.parts[1]).not.toHaveProperty("recovered");
    expect(turn.parts[3]).not.toHaveProperty("recovered");
    expect(JSON.stringify(turn.parts[0])).not.toContain("Old error");
    expect(TurnPartSchema.safeParse(turn.parts[0]).success).toBe(true);
  });

  it("marks recovery in a managed call only when its successful event refers to the failed call", () => {
    const event = (event_index: number, event_type: string, call_id: string, attempt_number = 1) => runRow({
      event_index, event_type, attempt_number, metadata_json: { call_id, tool_name: "query" },
    });
    const turn = projectRunEventTurn([
      event(0, "tool_call_failed", "retry"), event(1, "tool_call_failed", "unrelated"),
      event(2, "tool_call_started", "retry"), event(3, "tool_call_completed", "retry"),
      event(4, "tool_call_completed", "different"), event(5, "tool_call_completed", "unrelated", 2),
    ]);
    expect(turn.parts).toMatchObject([{ status: "succeeded", recovered: true }, { status: "failed" },
      { status: "succeeded" }, { status: "succeeded" }]);
    expect(turn.parts[2]).not.toHaveProperty("recovered");
    expect(turn.parts[3]).not.toHaveProperty("recovered");
  });

  it("dates each part by its first row, never by a later update, and marks where one text continued", () => {
    const at = (second: number) => `2026-12-22T10:00:0${second}.000Z`;
    const rows = [
      hostRow({ event_index: 0, event_type: "assistant_text", text: "Looking.\n", created_at: at(0) }),
      hostRow({ event_index: 1, event_type: "tool_activity_started", tool_call_id: "a", tool_name: "read", status: "in_progress", created_at: new Date(at(1)) }),
      hostRow({ event_index: 2, event_type: "assistant_text", text: "One.\n", created_at: at(2) }),
      hostRow({ event_index: 3, event_type: "assistant_text", text: "Two.\n", created_at: "2026-12-22T10:00:02.400Z" }),
      hostRow({ event_index: 4, event_type: "tool_activity_finished", tool_call_id: "a", status: "completed", created_at: at(5) }),
      hostRow({ event_index: 5, event_type: "assistant_text", text: "Three.", created_at: at(6) }),
    ];
    const live = projectHostThreadTurn(rows);
    expect(live.parts).toMatchObject([
      { type: "text", started_at: at(0) },
      { type: "tool_call", status: "succeeded", started_at: at(1) },
      { type: "text", text: "One.\nTwo.\nThree.", started_at: at(2), marks: [{ offset: 5, at: "2026-12-22T10:00:02.400Z" }, { offset: 10, at: at(6) }] },
    ]);
    for (const part of live.parts) expect(TurnPartSchema.safeParse(part).success).toBe(true);
    // The saved reply keeps the time of the text it was cut from.
    expect(projectHostThreadTurn(rows, { replyText: "Three." }).parts.slice(2)).toEqual([
      { type: "text", index: 2, text: "One.\nTwo.\n", started_at: at(2), marks: [{ offset: 5, at: "2026-12-22T10:00:02.400Z" }] },
      { type: "text", index: 3, text: "Three.", started_at: at(6) },
    ]);
    // A reply the log does not hold has no time of its own.
    expect(projectHostThreadTurn(rows, { replyText: "Rewritten." }).parts.at(-1)).toEqual({ type: "text", index: 3, text: "Rewritten." });
    const managed = projectRunEventTurn([
      runRow({ event_index: 0, event_type: "tool_call_started", metadata_json: { call_id: "m", tool_name: "query" }, created_at: at(1) }),
      runRow({ event_index: 1, event_type: "tool_call_completed", metadata_json: { call_id: "m", tool_name: "query" }, created_at: at(7) }),
    ], { replyText: "Answer" });
    expect(managed.parts).toMatchObject([{ status: "succeeded", started_at: at(1) }, { type: "text", text: "Answer" }]);
    expect(managed.parts[1]).not.toHaveProperty("started_at");
  });

  it("keeps every write time a message could fall between, however close, and one for lines stored together", () => {
    const at = (ms: number) => new Date(Date.UTC(2026, 11, 22, 10) + ms).toISOString();
    const write = (event_index: number, text: string, ms: number) => hostRow({ event_index, event_type: "assistant_text", text, created_at: at(ms) });
    const turn = projectHostThreadTurn([write(0, "One.\n", 2_000), write(1, "Two.\n", 2_400), write(2, "Three.\n", 2_400), write(3, "Four.\n", 2_401)]);
    expect(turn.parts).toEqual([{ type: "text", index: 0, text: "One.\nTwo.\nThree.\nFour.\n", started_at: at(2_000),
      marks: [{ offset: 5, at: at(2_400) }, { offset: 17, at: at(2_401) }] }]);
  });

  it("uses only the saved reply's output reference even when a Host wrote identical text", () => {
    const replyText = "[Report](/__run_output__/report.txt)";
    const row = hostRow({ event_index: 0, event_type: "assistant_text", text: replyText, launch_id: "launch-b" });
    expect(projectHostThreadTurn([row], { replyText }).parts).toEqual([{ type: "text", index: 0, text: replyText }]);
    expect(projectHostThreadTurn([row], { replyText, replyOutputRef: outputRef("launch-a") }).parts).toEqual([
      { type: "text", index: 0, text: replyText, output_ref: outputRef("launch-a") },
    ]);
  });

  it("keeps each launch's text its own part, bound to that launch's outputs", () => {
    const [a, b] = ["launch-a", "launch-b"];
    const turn = projectHostThreadTurn([
      hostRow({ event_index: 0, event_type: "assistant_text", text: "See ", launch_id: a }),
      hostRow({ event_index: 1, event_type: "assistant_text", text: "[a](/__run_output__/p.png)", launch_id: a }),
      hostRow({ event_index: 2, event_type: "assistant_text", text: "Now [b](/__run_output__/p.png)", launch_id: b }),
      hostRow({ event_index: 3, event_type: "assistant_text", text: " legacy", launch_id: null }),
    ], { replyText: "Final" });
    const text = turn.parts.filter((part) => part.type === "text");
    expect(text.map((part) => [part.text, part.output_ref])).toEqual([
      ["See [a](/__run_output__/p.png)", outputRef(a)],
      ["Now [b](/__run_output__/p.png)", outputRef(b)],
      [" legacy", undefined],
      ["Final", undefined],
    ]);
    // Opaque: the nonce itself is never in a part.
    expect(JSON.stringify(turn.parts)).not.toContain(a);
    for (const part of turn.parts) expect(TurnPartSchema.safeParse(part).success).toBe(true);
    expect(linkedOutputRefs(turn.parts)).toEqual([outputRef(a), outputRef(b)]);
  });

  it("keeps interleaved native subagent results and tools attributable through replay", () => {
    const normalizer = createThreadEventNormalizer();
    const send = (sessionId: string, update: Record<string, unknown>) => normalizer.pushAcpProtocolEvent({
      method: "session/update", params: { sessionId, _rainverChildSession: sessionId !== "parent", update },
    });
    const announce = (id: string, state: Record<string, unknown>) =>
      send("parent", { sessionUpdate: "subagent_update", sessionId: id, title: id, state });
    const chunk = (id: string, text: string) =>
      send(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    const events = [
      ...announce("A", { state: "running" }),
      ...announce("B", { state: "running" }),
      ...send("A", { sessionUpdate: "session_message", recipientSessionId: "A", content: [{ type: "text", text: "Calculate" }] }),
      ...chunk("A", "4"), ...chunk("B", "PC"), ...chunk("A", "2"),
      ...send("A", { sessionUpdate: "tool_call", toolCallId: "A:read", title: "Read", kind: "read" }),
      ...send("B", { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hidden" } }),
      ...announce("A", { state: "idle", stopReason: "end_turn" }),
      ...chunk("B", "A"), ...announce("B", { state: "idle" }),
      ...normalizer.pushAcpTextDelta("Parent reply"), ...normalizer.finish(),
    ];
    const { parts } = projectHostThreadTurn(events.map((row, event_index) => hostRow({ ...row, event_index })));
    const children = parts.filter(part => part.type === "subagent");
    expect(children).toMatchObject([
      { title: "A", task: "Calculate", state: "completed", output: "42" },
      { title: "B", state: "ended", output: "PCA" },
    ]);
    expect(parts.find(part => part.type === "tool_call")).toMatchObject({ details: { subagent_key: children[0]?.key } });
    expect(parts.filter(part => part.type === "text" || part.type === "reasoning"))
      .toEqual([{ type: "text", index: 3, text: "Parent reply" }]);
    expect(parts.every(part => TurnPartSchema.safeParse(part).success)).toBe(true);
  });

  it("keeps parent prose whole and preserves earlier child output across follow-up tasks", () => {
    const normalizer = createThreadEventNormalizer();
    const send = (sessionId: string, update: Record<string, unknown>) => normalizer.pushAcpProtocolEvent({
      method: "session/update", params: { sessionId, _rainverChildSession: sessionId === "child", update },
    });
    const events = [
      ...normalizer.pushAcpTextDelta("Parent "),
      ...send("root", { sessionUpdate: "subagent_update", sessionId: "child", state: { state: "running" } }),
      ...send("child", { sessionUpdate: "agent_message_chunk", messageId: "a", content: { type: "text", text: "42" } }),
      ...send("child", { sessionUpdate: "session_message", recipientSessionId: "child", content: [{ type: "text", text: "Follow-up" }] }),
      ...send("child", { sessionUpdate: "tool_call", toolCallId: "child:read", title: "Read" }),
      ...send("child", { sessionUpdate: "agent_message_chunk", messageId: "b", content: { type: "text", text: "PCA" } }),
      ...normalizer.pushAcpTextDelta("reply"),
      ...normalizer.finish(),
    ];
    const { parts } = projectHostThreadTurn(events.map((row, event_index) => hostRow({ ...row, event_index })), { replyText: "Parent reply" });
    expect(parts.filter(part => part.type === "text")).toEqual([{ type: "text", index: 0, text: "Parent reply" }]);
    expect(parts.find(part => part.type === "subagent")).toMatchObject({ task: "Follow-up", output: "42\n\nPCA" });
  });

  it("coalesces consecutive prose into one part, and keeps reasoning separate", () => {
    const { parts } = projectHostThreadTurn([
      hostRow({ event_index: 0, event_type: "assistant_thought", text: "Let me look." }),
      hostRow({ event_index: 1, event_type: "assistant_text", text: "The file " }),
      hostRow({ event_index: 2, event_type: "assistant_text", text: "is empty." }),
    ]);
    expect(parts).toEqual([
      { type: "reasoning", index: 0, text: "Let me look." },
      { type: "text", index: 1, text: "The file is empty." },
    ]);
  });

  it("builds one tool part from the started/finished pair, keeping its place in the turn", () => {
    const { parts } = projectHostThreadTurn([
      hostRow({ event_index: 0, event_type: "tool_activity_started", tool_call_id: "c1", tool_name: "read", tool_kind: "read", tool_input_summary: "src/a.ts" }),
      hostRow({ event_index: 1, event_type: "assistant_text", text: "Reading." }),
      hostRow({ event_index: 2, event_type: "tool_activity_finished", tool_call_id: "c1", status: "succeeded", tool_result_summary: "42 lines" }),
    ]);
    expect(parts).toEqual([
      { type: "tool_call", index: 0, call_id: "c1", name: "read", kind: "read", status: "succeeded", input: "src/a.ts", output: "42 lines" },
      { type: "text", index: 1, text: "Reading." },
    ]);
  });

  it("reads a legacy update without its start instead of inventing a failure", () => {
    const { parts } = projectHostThreadTurn([
      hostRow({ event_index: 7, event_type: "tool_activity_finished", tool_call_id: "c9", tool_name: "search", tool_kind: "search", status: "succeeded", tool_result_summary: "3 hits" }),
    ]);
    expect(parts).toMatchObject([{
      type: "tool_call", call_id: "c9", name: "search", kind: "search",
      status: "succeeded", output: "3 hits",
    }]);
  });

  it("coalesces a legacy start/update pair whose ACP bridge omitted the call id", () => {
    const { parts } = projectHostThreadTurn([
      hostRow({ event_index: 0, event_type: "tool_activity_started", tool_name: "task.create", status: "in_progress" }),
      hostRow({ event_index: 1, event_type: "tool_activity_finished", tool_name: "task.create", status: "succeeded" }),
    ]);
    expect(parts).toEqual([{
      type: "tool_call", index: 0, call_id: null, name: "task.create", kind: null,
      status: "succeeded", input: null, output: null,
    }]);
  });

  it("reconstructs a managed completion when its start event is absent", () => {
    const { parts } = projectRunEventTurn([
      runRow({ event_index: 0, event_type: "tool_call_completed", metadata_json: { call_id: "c1", tool_name: "task.complete" } }),
    ]);
    expect(parts).toEqual([{
      type: "tool_call", index: 0, call_id: "c1", name: "task.complete", kind: null,
      status: "succeeded", input: null, output: null,
    }]);
  });

  it("replaces the plan rather than accumulating one part per revision", () => {
    const { parts } = projectHostThreadTurn([
      hostRow({ event_index: 0, event_type: "plan_updated", text: JSON.stringify([{ content: "Look", status: "in_progress" }]) }),
      hostRow({ event_index: 1, event_type: "plan_updated", text: JSON.stringify([{ content: "Look", status: "completed" }, { content: "Fix", status: "pending" }]) }),
    ]);
    expect(parts).toEqual([{
      type: "plan", index: 0,
      entries: [{ content: "Look", status: "completed" }, { content: "Fix", status: "pending" }],
    }]);
  });

  it("reports the same turn from either log, to each backend's own detail", () => {
    // The same turn: one tool call that succeeded, then a reply. A host Run
    // records the tool's input and output; a managed Run records only that
    // the tool ran, and its prose survives as the stored reply.
    const host = projectHostThreadTurn([
      hostRow({ event_index: 0, event_type: "tool_activity_started", tool_call_id: "c1", tool_name: "search", tool_input_summary: "rainver" }),
      hostRow({ event_index: 1, event_type: "tool_activity_finished", tool_call_id: "c1", status: "succeeded", tool_result_summary: "3 hits" }),
      hostRow({ event_index: 2, event_type: "assistant_text", text: "Found three." }),
      hostRow({ event_index: 3, event_type: "status", status: "run_succeeded" }),
    ]);
    const managed = projectRunEventTurn([
      runRow({ event_index: 0, event_type: "tool_call_started", status: "running", metadata_json: { call_id: "c1", tool_name: "search" } }),
      runRow({ event_index: 1, event_type: "tool_call_completed", metadata_json: { call_id: "c1", tool_name: "search" } }),
      // `chat_completed` is the turn's terminal, because it is appended after
      // the assistant message the reply comes from. Nothing earlier is.
      runRow({ event_index: 2, event_type: "chat_completed", status: "succeeded" }),
    ], { replyText: "Found three." });

    // Same shape, same order, same states.
    expect(host.parts.map((part) => part.type)).toEqual(["tool_call", "text"]);
    expect(managed.parts.map((part) => part.type)).toEqual(["tool_call", "text"]);
    // Neither backend calls the turn finished on its own say-so: the host
    // writes `run_succeeded` from inside the adapter and the managed side
    // writes `state_transition`, both before the reply is written. Only
    // `chat_completed` ends a chat turn, and it lives in `run_events` for
    // both — so the host projection alone cannot see it (`loadRunTurn` reads
    // it separately) and the managed one here does.
    expect(host.state).toBe("working");
    expect(managed.state).toBe("done");
    expect(host.parts[1]).toMatchObject({ type: "text", text: "Found three." });
    expect(managed.parts[1]).toMatchObject({ type: "text", text: "Found three." });

    // And the difference is stated, not hidden: the managed backend reported
    // no tool input or output, so those are null rather than invented.
    expect(host.parts[0]).toMatchObject({ name: "search", status: "succeeded", input: "rainver", output: "3 hits" });
    expect(managed.parts[0]).toMatchObject({ name: "search", status: "succeeded", input: null, output: null });
  });

  it("stays working until the reply exists, whatever the adapter already said", () => {
    // The adapter returning and the Run going terminal both happen before
    // the assistant message is written. A turn that called itself done there
    // would send a reader to fetch a reply that is not there yet.
    const midway = projectRunEventTurn([
      runRow({ event_index: 0, event_type: "tool_call_started", status: "running", metadata_json: { call_id: "c", tool_name: "t" } }),
      runRow({ event_index: 1, event_type: "state_transition", metadata_json: { state: "succeeded" } }),
    ]);
    expect(midway.state).toBe("working");

    const finished = projectRunEventTurn([
      runRow({ event_index: 1, event_type: "state_transition", metadata_json: { state: "succeeded" } }),
      runRow({ event_index: 2, event_type: "chat_completed", status: "succeeded" }),
    ], { replyText: "Done." });
    expect(finished.state).toBe("done");
  });

  it("reports a quiet runtime as a coded notice that keeps the turn working", () => {
    const quiet = projectHostThreadTurn([
      hostRow({ event_index: 0, event_type: "status", status: "run_started" }),
      hostRow({ event_index: 1, event_type: "status", status: "run_quiet" }),
    ]);
    expect(quiet.state).toBe("working");
    expect(quiet.parts).toEqual([
      expect.objectContaining({ type: "diagnostic", level: "info", error_code: "run_quiet" }),
    ]);
  });

  it("upserts repeated tool calls with the same id, as ACP defines", () => {
    const duplicated = projectHostThreadTurn([
      hostRow({ event_index: 0, event_type: "tool_activity_started", tool_call_id: "c1", tool_name: "one" }),
      hostRow({ event_index: 1, event_type: "tool_activity_started", tool_call_id: "c1", tool_name: "two" }),
      hostRow({ event_index: 2, event_type: "tool_activity_finished", tool_call_id: "c1", status: "succeeded" }),
    ]);
    expect(duplicated.parts).toHaveLength(1);
    expect(duplicated.parts[0]).toMatchObject({ name: "two", status: "succeeded" });
  });

  it("keeps every status update on one tool-call entry", () => {
    const projected = projectHostThreadTurn([
      hostRow({ event_index: 0, event_type: "tool_activity_started", tool_call_id: "c1", tool_name: "task", tool_kind: "think", status: "pending" }),
      hostRow({ event_index: 1, event_type: "tool_activity_finished", tool_call_id: "c1", status: "in_progress" }),
      hostRow({ event_index: 2, event_type: "tool_activity_finished", tool_call_id: "c1", status: "in_progress" }),
      hostRow({ event_index: 3, event_type: "tool_activity_finished", tool_call_id: "c1", status: "succeeded", tool_result_summary: "done" }),
    ]);
    expect(projected.parts).toEqual([{
      type: "tool_call", index: 0, call_id: "c1", name: "task", kind: "think",
      status: "succeeded", input: null, output: "done",
    }]);
  });

  it("carries a managed failure as a diagnostic and fails the turn", () => {
    const { parts, state } = projectRunEventTurn([
      runRow({ event_index: 0, event_type: "error", status: "failed", error_code: "provider_unavailable", error_message: "Upstream refused." }),
    ]);
    expect(state).toBe("failed");
    expect(parts).toEqual([{
      type: "diagnostic", index: 0, level: "error",
      text: "Upstream refused.", error_code: "provider_unavailable",
    }]);
  });

  it("reports the cursor it consumed so a stream resumes instead of replaying", () => {
    expect(projectHostThreadTurn([
      hostRow({ event_index: 4, event_type: "assistant_text", text: "a" }),
      hostRow({ event_index: 9, event_type: "assistant_text", text: "b" }),
    ]).cursor).toBe(9);
    expect(projectRunEventTurn([]).cursor).toBe(0);
  });

  it("appends Proposals after the steps that raised them", () => {
    const projected = appendActionPreviewParts(
      projectHostThreadTurn([hostRow({ event_index: 0, event_type: "assistant_text", text: "Done." })]),
      [{
        action_id: "a1", tool_call_id: "c1", status: "proposed", proposal_id: "p1",
        proposal_type: "memory_create", title: "Remember it", summary: null,
        risk_level: "low", scope: null, decidable_by_user_id: null,
      }],
    );
    expect(projected.parts.map((part) => part.type)).toEqual(["text", "action_preview"]);
    expect(projected.parts[1]).toMatchObject({ index: 1, action_id: "a1", proposal_id: "p1" });
  });
});

 it("separates buffered progress from the persisted final reply", () => {
   const {parts}=projectHostThreadTurn([
     hostRow({event_index:0,event_type:"tool_activity_started",tool_call_id:"read",tool_name:"Read"}),
     hostRow({event_index:1,event_type:"assistant_text",text:"Checking now. Fixed and checked."}),
   ],{replyText:"Fixed and checked."});
   expect(parts.filter(p=>p.type==="text").map(p=>p.text)).toEqual(["Checking now. ","Fixed and checked."]);
 });
 it("uses the persisted reply without dropping earlier work or duplicating its final chunk",()=>{
   const rows=[hostRow({event_index:0,event_type:"assistant_text",text:"Final answer."})];
   expect(projectHostThreadTurn(rows,{replyText:"Final answer."}).parts).toHaveLength(1);
   expect(projectHostThreadTurn(rows,{replyText:"Corrected answer."}).parts.filter(p=>p.type==="text").map(p=>p.text)).toEqual(["Final answer.","Corrected answer."]);
 });
