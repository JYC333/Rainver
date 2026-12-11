import { createHostTurnProjector, type HostThreadEventRow } from "../src/modules/runs/turnProjection.js";
import { describe, expect, it } from "vitest";
import type { RunTurn, TurnPart } from "@rainver/protocol";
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

describe("turn stream frames", () => {
  it("updates a previously emitted diagnostic and plan across polling batches", () => {
    const row = (index: number, type: string, text: string): HostThreadEventRow => ({
      event_index: index, event_type: type, text, tool_call_id: null, tool_name: null, tool_input_summary: null,
      tool_kind: null, tool_result_summary: null, status: null,
    });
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
        if (frame.type === "turn.state_changed" || frame.type === "turn.model_changed") continue;
        const before = held[frame.part.index];
        expect(before === undefined || before === frame.part.type).toBe(true);
        held[frame.part.index] = frame.part.type;
      }
      seen = next;
    }
    expect(Object.values(held)).toEqual(["tool_call", "tool_call", "action_preview"]);
  });
});
