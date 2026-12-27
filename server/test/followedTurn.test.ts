import { describe, expect, it } from "vitest";
import { FollowedTurnSchema, type FollowedTurn, type RunTurn, type TurnPart } from "@rainver/protocol";
import { followedTurn } from "../src/modules/runs/followedTurn.js";

const text = (index: number, value: string): TurnPart => ({ type: "text", index, text: value });
const tool = (index: number, status: "running" | "succeeded"): TurnPart => ({
  type: "tool_call", index, call_id: `c${index}`, name: "Read", kind: null, status, input: null, output: null,
});
const turn = (parts: TurnPart[], overrides: Partial<RunTurn> = {}): RunTurn => ({
  schema_version: "run_turn.v1", run_id: "run-1", state: "working", source: "host_thread_events", parts, blocked_on: null, cursor: parts.length, updated_at: null, ...overrides,
});
/** What a reader has after each read, as the web client puts it together. */
function reader() {
  let parts: TurnPart[] = [], held = "";
  return (next: RunTurn, liveText: string | null = null): { sent: number; shown: TurnPart[] } => {
    const answer: FollowedTurn = FollowedTurnSchema.parse(JSON.parse(JSON.stringify(followedTurn(next, held, liveText))));
    parts = [...parts.slice(0, answer.parts_from), ...answer.parts];
    held = answer.held;
    return { sent: answer.parts.length, shown: parts };
  };
}

describe("a turn followed without its stream", () => {
  it("sends the parts at rest once, and what can still change every time", () => {
    const read = reader();
    const start = [text(0, "a"), tool(1, "succeeded"), tool(2, "running"), tool(3, "succeeded")];
    expect(read(turn(start)).sent).toBe(4);
    // The step under way and all after it.
    expect(read(turn(start))).toEqual({ sent: 2, shown: start });
    const done = [...start.slice(0, 2), tool(2, "succeeded"), tool(3, "succeeded"), text(4, "b")];
    expect(read(turn(done))).toEqual({ sent: 3, shown: done });
    // The last text can still grow.
    const grown = [...done.slice(0, 4), text(4, "bc")];
    expect(read(turn(grown))).toEqual({ sent: 1, shown: grown });
  });

  it("begins anew when an earlier part changed, the turn became shorter, or what the reader names is not known", () => {
    const read = reader();
    const parts = [text(0, "a"), tool(1, "succeeded"), text(2, "b")];
    read(turn(parts));
    const corrected = [text(0, "A"), ...parts.slice(1)];
    expect(read(turn(corrected))).toEqual({ sent: 3, shown: corrected });
    // A later attempt has parts of its own.
    expect(read(turn([text(0, "again")]))).toEqual({ sent: 1, shown: [text(0, "again")] });
    for (const held of ["2.other", "-1.", "9.x", "x"]) expect(followedTurn(turn(parts), held, null)).toMatchObject({ parts_from: 0, parts });
  });

  it("shows a managed Run's live text after its steps until the reply has replaced it", () => {
    const read = reader();
    const steps = [tool(0, "succeeded")];
    const live = (value: string) => ({ type: "text", index: 1, text: value, streamed: true });
    expect(read(turn(steps, { source: "run_events" }), "So far").shown).toEqual([...steps, live("So far")]);
    expect(read(turn(steps, { source: "run_events" }), "So far, so good").shown).toEqual([...steps, live("So far, so good")]);
    const reply = [...steps, text(1, "The reply.")];
    expect(read(turn(reply, { source: "run_events", state: "done" }), "So far, so good").shown).toEqual(reply);
  });
});
