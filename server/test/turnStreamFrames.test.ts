// Test-only cross-package contract probe: turnFrames is the web client's own
// fold of these frames, a pure module without React, browser globals or API calls.
import { receiveTurnFrame, shownTurn } from "../../apps/web/src/api/turnFrames.js";
import { createHostTurnProjector, type HostThreadEventRow } from "../src/modules/runs/turnProjection.js";
import { describe, expect, it } from "vitest";
import { TurnStreamFrameSchema, type RunTurn, type TurnPart, type TurnStreamFrame } from "@rainver/protocol";
import {
  fingerprintPart,
  turnDiffFrames,
} from "../src/modules/streaming/turnStream.js";

function turn(parts: TurnPart[], state: RunTurn["state"] = "working"): RunTurn {
  return {
    schema_version: "run_turn.v1",
    run_id: "run-1",
    state,
    source: "run_events",
    parts,
    blocked_on: null,
    cursor: parts.length,
    updated_at: null,
  };
}

const tool = (index: number, name: string, status: "running" | "succeeded" = "running"): TurnPart =>
  ({ type: "tool_call", index, call_id: `c${index}`, name, kind: null, status, input: null, output: null });

const preview = (index: number): TurnPart => ({
  type: "action_preview", index, action_id: "a1", tool_call_id: null, status: "proposed",
  proposal_id: "p1", proposal_type: "memory_create", title: "Remember it",
  summary: null, risk_level: "low", scope: null, decidable_by_user_id: null,
});

const row = (index: number, type: string, text: string | null, more: Partial<HostThreadEventRow> = {}): HostThreadEventRow => ({
  event_index: index, event_type: type, text, tool_call_id: null, tool_name: null, tool_input_summary: null,
  tool_kind: null, tool_result_summary: null, status: null, ...more,
});

describe("turn stream frames", () => {
  it("updates a previously emitted diagnostic and plan across polling batches", () => {
    const projector = createHostTurnProjector();
    projector.append([row(0, "plan_updated", '[{"content":"Prepare","status":"pending"}]'), row(1, "diagnostic", "line one")]);
    const first = projector.snapshot();
    const seen = first.parts.map(fingerprintPart);
    projector.append([row(2, "diagnostic", "line two"), row(3, "plan_updated", '[{"content":"Prepare","status":"completed"}]')]);
    const second = projector.snapshot();
    expect(first.parts[1]).toMatchObject({ text: "line one" });
    expect(turnDiffFrames(seen, turn(second.parts), "run-1", 3).frames).toMatchObject([
      { type: "turn.part_updated", part: { index: 0, entries: [{ status: "completed" }] } },
      { type: "turn.part_updated", part: { index: 1, text: "line one\nline two" } },
    ]);
  });

  it("appends what is new and updates what changed, in place", () => {
    const before = [tool(0, "read")].map(fingerprintPart);
    const { frames } = turnDiffFrames(before, turn([tool(0, "read", "succeeded"), tool(1, "write")]), "run-1", 2);
    expect(frames.map((frame) => frame.type)).toEqual(["turn.part_updated", "turn.part_appended"]);
    expect(frames[0]).toMatchObject({ part: { index: 0, status: "succeeded" } });
    expect(frames[1]).toMatchObject({ part: { index: 1, name: "write" } });
  });

  it("says nothing when nothing changed", () => {
    const parts = [tool(0, "read"), preview(1)];
    expect(turnDiffFrames(parts.map(fingerprintPart), turn(parts), "run-1", 2).frames).toEqual([]);
  });

  it("resends the whole turn when a Proposal is pushed along by a later step", () => {
    // Proposals are appended after the projection, so a tool call arriving
    // later shifts them. Reported as per-part updates, the client would see
    // index 1 turn from a Proposal into a tool call and could not tell that
    // the Proposal had moved rather than been replaced.
    const before = [tool(0, "read"), preview(1)].map(fingerprintPart);
    const { frames } = turnDiffFrames(before, turn([tool(0, "read"), tool(1, "write"), preview(2)]), "run-1", 3);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.type).toBe("turn.snapshot");
    expect(frames[0]).toMatchObject({
      turn: { parts: [{ type: "tool_call" }, { type: "tool_call" }, { type: "action_preview" }] },
    });
  });

  it("replaces the snapshot when a retry removes trailing parts", () => {
    const first = tool(0, "read");
    const before = [first, tool(1, "write")].map(fingerprintPart);
    const shorter = turn([first]);
    expect(turnDiffFrames(before, shorter, "run-1", shorter.cursor).frames)
      .toEqual([{ type: "turn.snapshot", turn: shorter }]);
  });

  it("never lets a client's index change type without a snapshot", () => {
    // The property the frame protocol has to hold: replaying frames onto what
    // a client already has must never put a part of one kind where a part of
    // another kind was.
    const steps: TurnPart[][] = [
      [tool(0, "read")],
      [tool(0, "read"), preview(1)],
      [tool(0, "read"), tool(1, "write"), preview(2)],
      [tool(0, "read"), tool(1, "write", "succeeded"), preview(2)],
    ];
    const held: Record<number, string> = {};
    let seen: ReturnType<typeof fingerprintPart>[] = [];
    for (const parts of steps) {
      const { frames, next } = turnDiffFrames(seen, turn(parts), "run-1", parts.length);
      for (const frame of frames) {
        if (frame.type === "turn.snapshot") {
          for (const key of Object.keys(held)) delete held[Number(key)];
          frame.turn.parts.forEach((part) => { held[part.index] = part.type; });
          continue;
        }
        if (!("part" in frame)) continue;
        const before = held[frame.part.index];
        expect(before === undefined || before === frame.part.type).toBe(true);
        held[frame.part.index] = frame.part.type;
      }
      seen = next;
    }
    expect(Object.values(held)).toEqual(["tool_call", "tool_call", "action_preview"]);
  });
});

describe("a text that goes on", () => {
  const at = (minute: number) => ({ created_at: `2026-12-23T08:${String(minute).padStart(2, "0")}:00.000Z` });
  /** A host turn as its log grows: prose with times, thinking, a tool beside them, half an emoji per write. */
  const LOG = [
    row(0, "assistant_thought", "先看", at(0)), row(1, "assistant_thought", "一下 README。", at(1)),
    row(2, "assistant_text", "开始\n", at(2)), row(3, "assistant_text", "读文件 \ud83d", at(3)), row(4, "assistant_text", "\ude00 完成\n", at(3)),
    row(5, "tool_activity_started", null, { tool_call_id: "c1", tool_name: "shell", status: "pending", ...at(4) }),
    row(6, "diagnostic", "stderr: a", at(5)), row(7, "diagnostic", "stderr: b", at(5)),
    row(8, "assistant_text", "最后，", at(6)), row(9, "assistant_text", "答案是 42。", at(7)),
  ];
  const REPLY = "答案是 42。";

  it.each([true, false])("brings the client to each state of the turn (asked for what a text went on with: %s)", (appends) => {
    const projector = createHostTurnProjector();
    const sent: TurnStreamFrame[] = [];
    let client = receiveTurnFrame(null, { type: "turn.snapshot", turn: turn([]) });
    let seen: ReturnType<typeof fingerprintPart>[] = [];
    const show = (parts: TurnPart[]) => {
      const { frames, next } = turnDiffFrames(seen, turn(parts), "run-1", parts.length, appends);
      seen = next;
      for (const frame of frames) {
        const received = TurnStreamFrameSchema.parse(JSON.parse(JSON.stringify(frame)));
        sent.push(received);
        client = receiveTurnFrame(client, received);
      }
      expect(client && shownTurn(client).parts).toEqual(parts);
    };
    for (const entry of LOG) { projector.append([entry]); show(projector.snapshot().parts); }
    const grown = sent.length;
    // The final reply is cut out of the prose it ended, which rewrites that part.
    show(projector.snapshot(REPLY).parts);
    expect(projector.snapshot(REPLY).parts.at(-2)).toMatchObject({ type: "text", text: "最后，" });

    expect(sent.some((frame) => frame.type === "turn.text_appended")).toBe(appends);
    expect(sent.slice(grown).map((frame) => frame.type)).toEqual(["turn.part_updated", "turn.part_appended"]);
    if (appends) {
      // Every piece crossed the wire once, with the time it was written.
      const wire = JSON.stringify(sent.slice(0, grown));
      for (const piece of ["先看", "一下 README。", "开始", "读文件 ", " 完成", "stderr: a", "stderr: b", "最后，", REPLY]) expect(wire.split(piece)).toHaveLength(2);
      expect(sent.filter((frame) => frame.type === "turn.text_appended" && frame.marks).map((frame) => "marks" in frame && frame.marks))
        .toEqual([[{ offset: 3, at: at(3).created_at }], [{ offset: 3, at: at(7).created_at }]]);
    }
  });

  const text = { type: "text", index: 0, started_at: at(0).created_at, text: "abc", marks: [{ offset: 1, at: at(1).created_at }] } satisfies TurnPart;
  const note = { type: "diagnostic", index: 0, level: "info", text: "abc", error_code: null } satisfies TurnPart;
  it.each<[string, TurnPart, TurnPart]>([
    ["is rewritten", text, { ...text, text: "abXd" }],
    ["is cut", text, { ...text, text: "ab" }],
    ["belongs to another launch", text, { ...text, text: "abcd", output_ref: "a".repeat(32) }],
    ["began at another time", text, { ...text, text: "abcd", started_at: at(2).created_at }],
    ["has another time for what is there", text, { ...text, text: "abcd", marks: [{ offset: 2, at: at(1).created_at }] }],
    ["lost a time", text, { ...text, text: "abcd", marks: undefined }],
    ["got worse", note, { ...note, text: "abcd", level: "error" }],
  ])("is sent whole when it %s", (_what, before, after) => {
    expect(turnDiffFrames([fingerprintPart(before)], turn([after]), "run-1", 1, true).frames)
      .toEqual([{ type: "turn.part_updated", run_id: "run-1", cursor: 1, part: after }]);
  });
});
