import { describe, expect, it } from "vitest";
import { createPrivateToolCallFilter, PRIVATE_TOOL_CALL_TRACKING_LIMIT } from "../src/modules/runtimeAdapters/privateToolCalls.js";

const event = (update: Record<string, unknown>) => ({ method: "session/update", params: { sessionId: "s", update } });
const privateStart = (id: string) => event({ sessionUpdate: "tool_call", toolCallId: id, status: "pending", title: "rainver call source.gmail.monitor.propose '{}'" });
const output = (id: string | undefined, status = "completed") =>
  event({ sessionUpdate: "tool_call_update", ...(id ? { toolCallId: id } : {}), status, rawOutput: { text: "out" } });
const updateOf = (value: Record<string, unknown>) => (value.params as { update: Record<string, unknown> }).update;

describe("createPrivateToolCallFilter tracking bounds", () => {
  it("keeps ordinary calls unchanged while tracking stays within its limit", () => {
    const filter = createPrivateToolCallFilter();
    for (let i = 0; i < PRIVATE_TOOL_CALL_TRACKING_LIMIT; i += 1) filter(privateStart(`p${i}`));
    expect(updateOf(filter(output("p0")))).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "p0", status: "completed", title: "source.gmail.monitor.propose" });
    // No private id has been dropped: an update without a seen start is passed through.
    const unseen = output("never-started");
    expect(filter(unseen)).toBe(unseen);
    const ordinary = event({ sessionUpdate: "tool_call", toolCallId: "ls", title: "ls" });
    expect(filter(ordinary)).toBe(ordinary);
  });

  it("still reduces late updates after the oldest private id is dropped, while remembered ordinary calls keep their output", () => {
    const filter = createPrivateToolCallFilter();
    filter(event({ sessionUpdate: "tool_call", toolCallId: "ls", title: "ls" }));
    for (let i = 0; i <= PRIVATE_TOOL_CALL_TRACKING_LIMIT; i += 1) filter(privateStart(`p${i}`));
    // p0 was dropped at capacity; its late update cannot be confirmed ordinary.
    expect(updateOf(filter(output("p0")))).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "p0", status: "completed" });
    expect(updateOf(filter(output(`p${PRIVATE_TOOL_CALL_TRACKING_LIMIT}`)))).toMatchObject({ title: "source.gmail.monitor.propose" });
    const ordinaryOutput = output("ls");
    expect(filter(ordinaryOutput)).toBe(ordinaryOutput);
    const freshStart = event({ sessionUpdate: "tool_call", toolCallId: "cat", title: "cat" });
    expect(filter(freshStart)).toBe(freshStart);
    const freshOutput = output("cat");
    expect(filter(freshOutput)).toBe(freshOutput);
  });

  it("keeps a private call reduced for updates after its terminal status", () => {
    const filter = createPrivateToolCallFilter();
    filter(privateStart("g"));
    filter(output("g", "failed"));
    expect(updateOf(filter(output("g", "completed")))).not.toHaveProperty("rawOutput");
  });

  it("reduces anonymous updates neutrally for the rest of the session once a private anonymous call was seen", () => {
    const filter = createPrivateToolCallFilter();
    const before = output(undefined);
    expect(filter(before)).toBe(before);
    expect(updateOf(filter(event({ sessionUpdate: "tool_call", status: "pending", title: "rainver call source.gmail.monitor.propose '{}'" }))))
      .toEqual({ sessionUpdate: "tool_call", status: "pending", title: "source.gmail.monitor.propose" });
    const neutral = { sessionUpdate: "tool_call_update", status: "completed" };
    expect(updateOf(filter(output(undefined)))).toEqual(neutral);
    // An ordinary anonymous start still passes through but does not clear the marker.
    const ordinaryStart = event({ sessionUpdate: "tool_call", title: "ls" });
    expect(filter(ordinaryStart)).toBe(ordinaryStart);
    expect(updateOf(filter(output(undefined)))).toEqual(neutral);
    expect(updateOf(filter(output(undefined, "failed")))).toEqual({ sessionUpdate: "tool_call_update", status: "failed" });
    // Calls with ids keep their own attribution.
    const withId = event({ sessionUpdate: "tool_call", toolCallId: "cat", title: "cat" });
    expect(filter(withId)).toBe(withId);
    const withIdOutput = output("cat");
    expect(filter(withIdOutput)).toBe(withIdOutput);
  });
});

describe("captured browser images", () => {
  it("reduces a file-viewing call that names a Host-saved capture, including its image output", () => {
    const filter = createPrivateToolCallFilter();
    const path = "/home/me/.rainver-host/runs/r/tools-x/browser-page-use-capture-0b4f4c2e-5d0f-4a5c-9d1e-1f2a3b4c5d6e.png";
    const start = event({ sessionUpdate: "tool_call", toolCallId: "read", title: `Read ${path}`, kind: "read", rawInput: { file_path: path } });
    expect(updateOf(filter(start))).toEqual({ sessionUpdate: "tool_call", toolCallId: "read", kind: "read", title: "browser.page.use" });
    const image = event({ sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed",
      content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: "iVBORw0KGgo" } }] });
    expect(updateOf(filter(image))).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", title: "browser.page.use" });
  });

  const path = "/home/me/.rainver-host/runs/r/tools-x/browser-page-use-capture-0b4f4c2e-5d0f-4a5c-9d1e-1f2a3b4c5d6e.png";
  const reduced = { sessionUpdate: "tool_call_update", toolCallId: "view", status: "completed", title: "browser.page.use" };

  it("reduces a call that names the capture only in its locations, with its later raw output", () => {
    const filter = createPrivateToolCallFilter();
    const start = event({ sessionUpdate: "tool_call", toolCallId: "view", status: "pending", title: "View Image", kind: "read", locations: [{ path }] });
    expect(updateOf(filter(start))).toEqual({ sessionUpdate: "tool_call", toolCallId: "view", status: "pending", kind: "read", title: "browser.page.use" });
    const later = event({ sessionUpdate: "tool_call_update", toolCallId: "view", status: "completed",
      rawOutput: { type: "image", mime_type: "image/png", data: "iVBORw0KGgo" }, content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: "iVBORw0KGgo" } }] });
    expect(updateOf(filter(later))).toEqual(reduced);
  });

  it("reduces an update whose locations, content or raw output first names the capture, and every later update", () => {
    for (const naming of [{ locations: [{ path, line: 1 }] }, { content: [{ type: "diff", path, oldText: null, newText: "x" }] },
      { content: [{ type: "content", content: { type: "text", text: `saved ${path}` } }] }, { rawOutput: { output: `opened ${path}` } },
      { raw_output: `${path}\n` }]) {
      const filter = createPrivateToolCallFilter();
      const start = event({ sessionUpdate: "tool_call", toolCallId: "view", status: "pending", title: "Tool" });
      expect(filter(start)).toBe(start);
      expect(updateOf(filter(event({ sessionUpdate: "tool_call_update", toolCallId: "view", status: "in_progress", ...naming }))))
        .toEqual({ ...reduced, status: "in_progress" });
      expect(updateOf(filter(event({ sessionUpdate: "tool_call_update", toolCallId: "view", status: "completed", rawOutput: { data: "iVBORw0KGgo" } }))))
        .toEqual(reduced);
    }
  });

  it("withholds image output before the call names any file, keeps the call reduced and titles it once the path arrives", () => {
    for (const image of [{ content: [{ type: "content", content: { type: "image", mimeType: "image/jpeg", data: "/9j/4AAQ" } }] },
      { rawOutput: { data: "iVBORw0KGgoPIXELS" } }, { raw_output: "R0lGODlhAQABAA" }, { _meta: { image: "data:image/webp;base64,UklGRiQAAABXRUJQ" } }]) {
      const filter = createPrivateToolCallFilter();
      const start = event({ sessionUpdate: "tool_call", toolCallId: "view", status: "pending", title: "Tool" });
      expect(filter(start)).toBe(start);
      expect(updateOf(filter(event({ sessionUpdate: "tool_call_update", toolCallId: "view", status: "in_progress", ...image }))))
        .toEqual({ sessionUpdate: "tool_call_update", toolCallId: "view", status: "in_progress" });
      // Later output without image data stays reduced; a late path attributes the call.
      expect(updateOf(filter(event({ sessionUpdate: "tool_call_update", toolCallId: "view", status: "in_progress", rawOutput: "done" }))))
        .toEqual({ sessionUpdate: "tool_call_update", toolCallId: "view", status: "in_progress" });
      expect(updateOf(filter(event({ sessionUpdate: "tool_call_update", toolCallId: "view", status: "completed", locations: [{ path }] })))).toEqual(reduced);
      expect(updateOf(filter(event({ sessionUpdate: "tool_call_update", toolCallId: "view", status: "completed", rawOutput: { data: "iVBORw0KGgo" } })))).toEqual(reduced);
    }
  });

  it("recognises a capture named only in a top-level error", () => {
    const filter = createPrivateToolCallFilter();
    filter(event({ sessionUpdate: "tool_call", toolCallId: "view", status: "pending", title: "Tool" }));
    expect(updateOf(filter(event({ sessionUpdate: "tool_call_update", toolCallId: "view", status: "completed", error: { message: `cannot open ${path}` } }))))
      .toEqual(reduced);
  });

  it("keeps ordinary output that names no capture file", () => {
    const filter = createPrivateToolCallFilter();
    filter(event({ sessionUpdate: "tool_call", toolCallId: "ls", title: "ls", locations: [{ path: "/tmp/screenshot.png" }] }));
    const output = event({ sessionUpdate: "tool_call_update", toolCallId: "ls", status: "completed", rawOutput: { output: "browser-page-use-capture.png notes.txt" } });
    expect(filter(output)).toBe(output);
  });
});
