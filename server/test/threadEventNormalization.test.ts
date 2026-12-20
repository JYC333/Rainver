import { toolActivityReminder } from "../src/modules/runs/toolActivityReminder.js";
import { describe, expect, it } from "vitest";
import { createThreadEventNormalizer, type ThreadEventDraft } from "../src/modules/hosts/threadEventNormalization.js";
import { createHostTurnProjector, projectHostThreadTurn, projectRunEventTurn, type HostThreadEventRow } from "../src/modules/runs/turnProjection.js";
import { normalizeVendorEvents } from "../src/modules/runs/runtimeEventNormalization.js";

/** Normalized drafts as persisted host thread rows (the repository stores missing fields as null). */
function asRows(drafts: ThreadEventDraft[]): HostThreadEventRow[] {
  return drafts.map((draft, index) => ({
    event_index: index + 1, event_type: draft.event_type, text: draft.text ?? null,
    tool_call_id: draft.tool_call_id ?? null, tool_name: draft.tool_name ?? null, tool_input_summary: draft.tool_input_summary ?? null,
    tool_kind: draft.tool_kind ?? null, tool_result_summary: draft.tool_result_summary ?? null,
    tool_details_json: draft.tool_details_json ?? null, status: draft.status ?? null,
  }));
}

describe("createThreadEventNormalizer", () => {
  it("warns on distinct delegated tool starts at 100 and each doubling", () => {
    const count = toolActivityReminder();
    const starts = (offset: number, length: number) => {
      const drafts: ThreadEventDraft[] = Array.from({length}, (_, n) =>
        ({event_type:"tool_activity_started", tool_call_id:String(offset + n)}));
      count(drafts);
      return drafts.filter(row => row.status === "runtime_notice");
    };
    expect(starts(0,99)).toEqual([]);
    expect(starts(0,99)).toEqual([]);
    expect(starts(99,1)[0]?.text).toContain("100 tool calls");
    expect(starts(100,99)).toEqual([]);
    expect(starts(199,1)[0]?.text).toContain("200 tool calls");
  });
  it("resolves a failed private read using complete arguments across different call IDs, without persisting them", () => {
    const update = (sessionId: string, value: Record<string, unknown>) => ({ method: "session/update", params: { sessionId, update: value } });
    const action = "source.gmail.delegated.read";
    const args = { query: "private-search", max_messages: 20, page_token: "private-page-one" };
    const read = (toolCallId: string, input: object, session = "s", actionId = action) => update(session, {
      sessionUpdate: "tool_call", toolCallId, kind: "execute", status: "pending", title: actionId,
      rawInput: { command: `"$RAINVER_CLI" call ${actionId} '${JSON.stringify(input)}'` },
    });
    const end = (toolCallId: string, status: string, session = "s", exit_code?: number) => update(session, {
      sessionUpdate: "tool_call_update", toolCallId, status, rawOutput: { exit_code, secret_result: "private-result" },
    });
    const events = [
      read("failed-one", args), end("failed-one", "failed"),
      read("failed-two", args), end("failed-two", "failed"),
      read("other-page", { ...args, page_token: "private-page-two" }), end("other-page", "completed"),
      read("other-session:read", args, "other-session"), end("other-session:read", "completed", "other-session"),
      read("unclear-outcome", args), end("unclear-outcome", "completed", "s", 1),
      read("new-failure", args), end("new-failure", "failed"),
      read("successful-retry", { page_token: args.page_token, max_messages: 20, query: args.query }),
      end("successful-retry", "completed"),
      end("failed-one", "failed", "s", 1),
      read("write-old", { delegation_id: "private-id" }, "s", "source.gmail.delegation.end"), end("write-old", "failed"),
      read("write-new", { delegation_id: "private-id" }, "s", "source.gmail.delegation.end"), end("write-new", "completed"),
    ];
    const normalizer = createThreadEventNormalizer();
    const hostRows = asRows(events.flatMap(event => normalizer.pushAcpProtocolEvent(event))).map(row => ({ ...row, launch_id: "launch" }));
    const managedRows = normalizeVendorEvents("codex_cli", events, "2026-12-11T12:00:00Z").map((event, event_index) => ({
      event_index, attempt_number: 1, event_type: event.type, status: "running", summary: event.summary ?? null,
      error_code: null, error_message: null, metadata_json: Object.assign({ call_id: event.call_id }, event.metadata_json),
    }));
    for (const parts of [projectHostThreadTurn(hostRows).parts, projectRunEventTurn(managedRows).parts]) {
      expect(parts.filter(part => part.type === "tool_call" && part.recovered)).toMatchObject([
        { call_id: "failed-one", status: "failed" },
        { call_id: "failed-two", status: "failed" },
        { call_id: "new-failure", status: "failed" },
      ]);
      const prefix = parts.find(part => part.type === "tool_call" && part.call_id === "unclear-outcome");
      expect(prefix).not.toHaveProperty("recovered");
      expect(JSON.stringify(parts)).not.toContain("retry_resolves");
    }
    expect(JSON.stringify([hostRows, managedRows])).not.toMatch(/private-(?:search|page|result)/);
  });

  it("recognizes sequential native read retries and keeps overlapping or incomplete shell calls independent", () => {
    const normalizer = createThreadEventNormalizer();
    const row = (update: Record<string, unknown>) => normalizer.pushAcpProtocolEvent({ method: "session/update", params: { sessionId: "s", update } });
    const start = (toolCallId: string, path: string) => row({
      sessionUpdate: "tool_call", toolCallId, kind: "read", name: "read_file", rawInput: { path }, status: "pending",
    });
    const shell = (toolCallId: string) => row({
      sessionUpdate: "tool_call", toolCallId, kind: "execute", title: "Rainver read", status: "pending",
      rawInput: { command: '$RAINVER_CLI call source.gmail.mail.read @query.json' },
    });
    const finish = (toolCallId: string, status: string) => row({ sessionUpdate: "tool_call_update", toolCallId, status });
    const rows = asRows([
      ...start("first", "notes.md"), ...finish("first", "failed"), ...start("retry", "notes.md"), ...finish("retry", "completed"),
      ...start("parallel-a", "other.md"), ...start("parallel-b", "other.md"), ...finish("parallel-a", "failed"), ...finish("parallel-b", "completed"),
      ...shell("shell-a"), ...finish("shell-a", "failed"), ...shell("shell-b"), ...finish("shell-b", "completed"),
    ]).map(event => ({ ...event, launch_id: "launch" }));
    expect(projectHostThreadTurn(rows).parts.filter(part => part.type === "tool_call" && part.recovered))
      .toMatchObject([{ call_id: "first", status: "failed" }]);
  });

  it("projects bounded auth, compaction, retry and child states without account secrets or duplicate samples", () => {
    const normalizer = createThreadEventNormalizer();
    const auth = { method: "_auth/status_update", params: { authStatus: { kind: "account", account: { email: "private@test.invalid" }, detail: "do not persist" } } };
    expect(normalizer.pushAcpProtocolEvent(auth)).toEqual([{ event_type: "status", status: "runtime_auth_available" }]);
    expect(normalizer.pushAcpProtocolEvent(auth)).toEqual([]);
    const compact = { method: "session/update", params: { sessionId: "parent", update: { sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" } } };
    expect(normalizer.pushAcpProtocolEvent(compact)).toEqual([{ event_type: "status", status: "runtime_compacting" }]);
    expect(normalizer.pushAcpProtocolEvent(compact)).toEqual([]);
    expect(normalizer.pushAcpProtocolEvent({ method: "session/update", params: { update: { sessionUpdate: "session_info_update", _meta: { "opencode/retry": { nextRetryAt: "2026-11-05T23:00:00Z", error: { token: "do not persist" } } } } } }))
      .toEqual([{ event_type: "status", status: "runtime_retry_waiting", text: "2026-11-05T23:00:00.000Z" }]);
    expect(normalizer.pushAcpProtocolEvent({ method: "session/update", params: { update: { sessionUpdate: "subagent_update", sessionId: "child", title: "Review", state: { state: "running" } } } }))
      .toEqual([{ event_type: "status", status: "runtime_subagent", text: expect.stringContaining('"title":"Review","state":"running"') }]);
  });
  it("keeps a private Gmail monitor draft call's arguments and result out of the persisted thread, before and after a refusal", () => {
    const normalizer = createThreadEventNormalizer();
    const update = (u: Record<string, unknown>) => ({ method: "session/update", params: { sessionId: "s", update: u } });
    const command = `$RAINVER_CLI call source.gmail.monitor.propose '{"from_any":["dean@uni.example"],"subject_any":["Interview"],"purpose":"admissions reply"}'`;
    const rows = [
      // Draft not yet stored: the start carries the command line.
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call", toolCallId: "g1", kind: "execute", status: "pending", title: command, rawInput: { command } })),
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call_update", toolCallId: "g1", status: "in_progress", _meta: { terminal_output: { data: "admissions reply" } } })),
      // Refused: the result names the owner's mailboxes; later updates carry no action id.
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call_update", toolCallId: "g1", status: "failed", rawOutput: { ok: false, error: "gmail_monitor_mailbox_ambiguous", mailboxes: ["owner@gmail.example"] }, content: [{ type: "content", content: { type: "text", text: "owner@gmail.example" } }] })),
      // An MCP-style tool name is recognised too.
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call", toolCallId: "g2", status: "completed", title: "mcp__rainver__source_gmail_monitor_propose", rawInput: { label_any: ["Admissions"] }, rawOutput: { ok: true, proposal_id: "p-1" } })),
      ...normalizer.finish(),
    ];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row).toMatchObject({ tool_name: "source.gmail.monitor.propose", tool_input_summary: null, tool_result_summary: null });
    }
    expect(rows.map((row) => [row.tool_call_id, row.status])).toEqual(expect.arrayContaining([["g1", "pending"], ["g1", "failed"], ["g2", "succeeded"]]));
    expect(JSON.stringify(rows)).not.toMatch(/dean@|Interview|admissions|owner@|Admissions|p-1/);
    // Other tool calls keep their input.
    expect(normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call", toolCallId: "ls", title: "ls", rawInput: { command: "ls" } }))[0]).toMatchObject({ tool_input_summary: '{"command":"ls"}' });
  });

  it("keeps a viewed browser capture's path and image out of the persisted thread when only locations or output name it", () => {
    const normalizer = createThreadEventNormalizer();
    const update = (u: Record<string, unknown>) => ({ method: "session/update", params: { sessionId: "s", update: u } });
    const path = "/home/me/.rainver-host/runs/r/tools-x/browser-page-use-capture-0b4f4c2e-5d0f-4a5c-9d1e-1f2a3b4c5d6e.png";
    const rows = [
      // The path only in locations, then image output without it.
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call", toolCallId: "v1", kind: "read", status: "pending", title: "View Image", locations: [{ path }] })),
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call_update", toolCallId: "v1", status: "completed", rawOutput: { image: "iVBORw0KGgoPIXELS" }, content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: "iVBORw0KGgoPIXELS" } }] })),
      // A start that names nothing, whose output first names the file, then raw output bytes.
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call", toolCallId: "v2", kind: "read", status: "pending", title: "Tool" })),
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call_update", toolCallId: "v2", status: "in_progress", rawOutput: { output: `opened ${path}` } })),
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call_update", toolCallId: "v2", status: "completed", rawOutput: "iVBORw0KGgoPIXELS" })),
      ...normalizer.finish(),
    ];
    expect(rows.map((row) => [row.tool_call_id, row.status])).toEqual(expect.arrayContaining([["v1", "succeeded"], ["v2", "succeeded"]]));
    expect(JSON.stringify(rows)).not.toMatch(/browser-page-use-capture|tools-x|iVBORw0KGgo/);
    for (const row of rows.filter((row) => row.tool_call_id === "v1")) expect(row).toMatchObject({ tool_name: "browser.page.use", tool_result_summary: null });
  });

  it("persists neither image output that precedes the capture path nor a summary cached before a late path or error names it", () => {
    const normalizer = createThreadEventNormalizer();
    const update = (u: Record<string, unknown>) => ({ method: "session/update", params: { sessionId: "s", update: u } });
    const path = "/home/me/.rainver-host/runs/r/tools-x/browser-page-use-capture-0b4f4c2e-5d0f-4a5c-9d1e-1f2a3b4c5d6e.png";
    const image = { type: "content", content: { type: "image", mimeType: "image/png", data: "iVBORw0KGgoPIXELS" } };
    const rows = [
      // Image output first, the path only afterwards.
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call", toolCallId: "v3", kind: "read", status: "pending", title: "Tool" })),
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call_update", toolCallId: "v3", status: "in_progress", rawOutput: { data: "iVBORw0KGgoPIXELS" }, content: [image] })),
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call_update", toolCallId: "v3", status: "completed", locations: [{ path }] })),
      // Plain text output is presented, then the path arrives in a top-level error: the cached text is not re-presented.
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call", toolCallId: "v4", kind: "read", status: "pending", title: "Tool" })),
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call_update", toolCallId: "v4", status: "in_progress", rawOutput: "cached summary" })),
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call_update", toolCallId: "v4", status: "failed", error: `cannot open ${path}` })),
      ...normalizer.finish(),
    ];
    expect(JSON.stringify(rows)).not.toMatch(/browser-page-use-capture|tools-x|iVBORw0KGgo/);
    const last = (id: string) => rows.filter((row) => row.tool_call_id === id).at(-1);
    expect(last("v3")).toMatchObject({ tool_name: "browser.page.use", status: "succeeded", tool_result_summary: null });
    expect(last("v4")).toMatchObject({ tool_name: "browser.page.use", status: "failed", tool_result_summary: null });
    expect(JSON.stringify(last("v4"))).not.toContain("cached summary");
    for (const row of rows.filter((row) => row.tool_call_id === "v3")) expect(row.tool_result_summary ?? null).toBeNull();
  });

  it("clears a card's earlier summary on the final tool card, live and on replay, once a late update reduces the call", () => {
    const normalizer = createThreadEventNormalizer();
    const update = (u: Record<string, unknown>) => ({ method: "session/update", params: { sessionId: "s", update: u } });
    const path = "/home/me/.rainver-host/runs/r/tools-x/browser-page-use-capture-0b4f4c2e-5d0f-4a5c-9d1e-1f2a3b4c5d6e.png";
    const rows = asRows([
      // Recognised only after its summary, input and locations were presented.
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call", toolCallId: "p1", kind: "read", status: "pending", title: "Read page", rawInput: { file: "page.txt" }, locations: [{ path: "/tmp/page.txt" }] })),
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call_update", toolCallId: "p1", status: "in_progress", rawOutput: "synthetic summary" })),
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call_update", toolCallId: "p1", status: "completed", rawOutput: `opened ${path}` })),
      // An ordinary call: a later update without output keeps the earlier summary.
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call", toolCallId: "o1", kind: "read", status: "pending", title: "Read notes", rawInput: { file: "notes.txt" } })),
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call_update", toolCallId: "o1", status: "in_progress", rawOutput: "ordinary summary" })),
      ...normalizer.pushAcpProtocolEvent(update({ sessionUpdate: "tool_call_update", toolCallId: "o1", status: "completed" })),
      ...normalizer.finish(),
    ]);
    // The early plain-text row stays in history (documented); the final card no longer shows it.
    expect(rows.some((row) => row.tool_result_summary === "synthetic summary")).toBe(true);
    const live = createHostTurnProjector();
    for (const row of rows) live.append([row]);
    for (const parts of [projectHostThreadTurn(rows).parts, live.snapshot().parts]) {
      const card = (id: string) => parts.find((part) => part.type === "tool_call" && part.call_id === id);
      expect(card("p1")).toEqual({ type: "tool_call", index: 0, call_id: "p1", name: "browser.page.use", kind: "read", status: "succeeded", input: null, output: null });
      expect(JSON.stringify(parts)).not.toMatch(/synthetic summary|page\.txt|presentation_reset|browser-page-use-capture/);
      expect(card("o1")).toMatchObject({ name: "Read notes", status: "succeeded", input: '{"file":"notes.txt"}', output: "ordinary summary" });
    }
  });

  it("keeps a finished call's terminal status while a late reduced progress update clears its card, live and on replay", () => {
    const normalizer = createThreadEventNormalizer();
    const update = (u: Record<string, unknown>) => ({ method: "session/update", params: { sessionId: "s", update: u } });
    const path = "/home/me/.rainver-host/runs/r/tools-x/browser-page-use-capture-0b4f4c2e-5d0f-4a5c-9d1e-1f2a3b4c5d6e.png";
    const push = (u: Record<string, unknown>) => normalizer.pushAcpProtocolEvent(update(u));
    const drafts: ThreadEventDraft[] = [
      // Finished before it was recognised: summary, input and locations already presented.
      ...push({ sessionUpdate: "tool_call", toolCallId: "t1", kind: "read", status: "pending", title: "Read page", rawInput: { file: "page.txt" }, locations: [{ path: "/tmp/page.txt" }] }),
      ...push({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "synthetic summary" }),
    ];
    // A late in_progress update names the capture: kept, reduced, with the terminal status.
    const lateUpdate = push({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress", rawOutput: `opened ${path}` });
    expect(lateUpdate).toEqual([expect.objectContaining({ event_type: "tool_activity_finished", tool_call_id: "t1", tool_name: "browser.page.use", status: "succeeded", tool_result_summary: null, tool_details_json: { presentation_reset: true } })]);
    drafts.push(...lateUpdate);
    // Repeating it persists nothing new; a late pending start of the now-private call never reopens it.
    expect(push({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress", rawOutput: `opened ${path}` })).toEqual([]);
    const lateStart = push({ sessionUpdate: "tool_call", toolCallId: "t1", kind: "read", status: "pending", title: "Read page", rawInput: { file: "page.txt" } });
    expect(lateStart).toEqual([expect.objectContaining({ event_type: "tool_activity_started", tool_name: "browser.page.use", tool_input_summary: null, status: "succeeded" })]);
    drafts.push(...lateStart);
    drafts.push(...push({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "pending" }));
    // A failed call stays failed under a late reduced pending start.
    drafts.push(
      ...push({ sessionUpdate: "tool_call", toolCallId: "t2", kind: "read", status: "pending", title: "Tool", rawInput: { file: "other.txt" } }),
      ...push({ sessionUpdate: "tool_call_update", toolCallId: "t2", status: "failed", rawOutput: "cached failure" }),
      ...push({ sessionUpdate: "tool_call", toolCallId: "t2", status: "pending", title: "Tool", locations: [{ path }] }),
    );
    // An ordinary late progress update is still ignored and leaves the finished card as it was.
    drafts.push(
      ...push({ sessionUpdate: "tool_call", toolCallId: "o2", kind: "read", status: "pending", title: "Read notes", rawInput: { file: "notes.txt" } }),
      ...push({ sessionUpdate: "tool_call_update", toolCallId: "o2", status: "completed", rawOutput: "ordinary summary" }),
    );
    expect(push({ sessionUpdate: "tool_call_update", toolCallId: "o2", status: "in_progress", rawOutput: "late text" })).toEqual([]);
    expect(push({ sessionUpdate: "tool_call", toolCallId: "o2", status: "pending", title: "Read notes" })).toEqual([]);
    drafts.push(...normalizer.finish());
    const rows = asRows(drafts);
    const reduced = drafts.filter((draft) => draft.tool_details_json?.presentation_reset);
    expect(reduced.map((row) => [row.tool_call_id, row.event_type, row.status])).toEqual([
      ["t1", "tool_activity_finished", "succeeded"], ["t1", "tool_activity_started", "succeeded"],
      ["t1", "tool_activity_finished", "succeeded"], ["t2", "tool_activity_started", "failed"],
    ]);
    expect(JSON.stringify(reduced)).not.toMatch(/browser-page-use-capture|tools-x|page\.txt|other\.txt|synthetic summary|cached failure/);
    const live = createHostTurnProjector();
    for (const row of rows) live.append([row]);
    for (const parts of [projectHostThreadTurn(rows).parts, live.snapshot().parts]) {
      const card = (id: string) => parts.find((part) => part.type === "tool_call" && part.call_id === id);
      expect(card("t1")).toMatchObject({ name: "browser.page.use", kind: "read", status: "succeeded", input: null, output: null });
      expect(card("t2")).toMatchObject({ name: "browser.page.use", status: "failed", input: null, output: null });
      expect(JSON.stringify(parts)).not.toMatch(/synthetic summary|cached failure|page\.txt|other\.txt|presentation_reset|browser-page-use-capture|late text/);
      expect(card("o2")).toMatchObject({ name: "Read notes", status: "succeeded", input: '{"file":"notes.txt"}', output: "ordinary summary" });
    }
  });

  it("redacts a child title before truncating across a credential boundary", () => {
    const normalizer = createThreadEventNormalizer();
    const title = "x ".repeat(77) + "sk-" + "p".repeat(30);
    const events = normalizer.pushAcpProtocolEvent({ method: "session/update", params: { update: {
      sessionUpdate: "subagent_update", sessionId: "child", title, state: { state: "running" },
    } } });
    expect(JSON.stringify(events)).not.toContain("sk-");
    expect(JSON.parse(events[0]!.text!).title.length).toBeLessThanOrEqual(160);
  });

  it("preserves diagnostic stderr across chunks and flushes the final unterminated line", () => {
    const normalizer = createThreadEventNormalizer();
    expect(normalizer.pushStderr("runtime diag")).toEqual([]);
    expect(normalizer.pushStderr("nostic\npermission denied")).toEqual([{ event_type: "diagnostic", text: "runtime diagnostic" }]);
    expect(normalizer.finish()).toEqual([{ event_type: "diagnostic", text: "permission denied" }]);
  });

  it.each(["completed", "failed"])("retains exit metadata and the output tail without classifying warnings (%s)", (status) => {
    const normalizer = createThreadEventNormalizer();
    const text = "[WARN] engine mismatch\n" + "log line\n".repeat(3000) + "test failure at the end";
    const rows = normalizer.pushAcpProtocolEvent({ method: "session/update", params: { update: {
      sessionUpdate: "tool_call_update", toolCallId: "exec", status,
      rawOutput: { formatted_output: text, exit_code: status === "failed" ? "1" : 0 },
    } } });
    const event = rows.at(-1)!;
    expect(event.status).toBe(status === "failed" ? "failed" : "succeeded");
    const result = JSON.parse(event.tool_result_summary!);
    expect(result.exit_code).toBe(status === "failed" ? 1 : 0);
    expect(result.truncated).toBe(true);
    expect(result.formatted_output).toHaveLength(16000);
    expect(result.formatted_output).toContain("[WARN] engine mismatch");
    expect(result.formatted_output).toContain("test failure at the end");
  });

  it("retains an exit code when command output was redirected", () => {
    const normalizer = createThreadEventNormalizer();
    const rows = normalizer.pushAcpProtocolEvent({ method: "session/update", params: { update: {
      sessionUpdate: "tool_call_update", toolCallId: "exec", status: "failed",
      rawOutput: { formatted_output: "", exit_code: "1" },
    } } });
    expect(JSON.parse(rows.at(-1)!.tool_result_summary!)).toEqual({ formatted_output: "", exit_code: 1, truncated: false });
  });
  it("streams stderr lines as diagnostic events, one per line", () => {
    const normalizer = createThreadEventNormalizer();
    const drafts = normalizer.pushStderr("permission denied\nretrying\n");
    expect(drafts).toEqual([
      { event_type: "diagnostic", text: "permission denied" },
      { event_type: "diagnostic", text: "retrying" },
    ]);
  });

  it("finish() flushes a trailing partial text segment and stderr line", () => {
    const normalizer = createThreadEventNormalizer();
    // No trailing newline on either buffer — both are left pending.
    normalizer.pushAcpTextDelta("no newline yet");
    normalizer.pushStderr("partial stderr line");
    const drafts = normalizer.finish();
    expect(drafts).toContainEqual({ event_type: "assistant_text", text: "no newline yet" });
    expect(drafts).toContainEqual({ event_type: "diagnostic", text: "partial stderr line" });
  });

  it("coalesces ACP text deltas into one assistant_text event per completed line", () => {
    const normalizer = createThreadEventNormalizer();
    expect(normalizer.pushAcpTextDelta("Hel")).toEqual([]);
    expect(normalizer.pushAcpTextDelta("lo wor")).toEqual([]);
    expect(normalizer.pushAcpTextDelta("ld\n")).toEqual([{ event_type: "assistant_text", text: "Hello world\n" }]);
  });

  it("emits tool_activity_started with tool_kind from an ACP tool_call update", () => {
    const normalizer = createThreadEventNormalizer();
    const drafts = normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: {
        update: { sessionUpdate: "tool_call", toolCallId: "call-1", title: "Read file", kind: "read" },
      },
    });
    expect(drafts).toEqual([{
      event_type: "tool_activity_started",
      tool_call_id: "call-1",
      tool_name: "Read file",
      tool_input_summary: null,
      tool_kind: "read",
      tool_result_summary: null,
      status: "pending",
    }]);
  });

  it("redacts and bounds an ACP command title while preserving its opaque call id", () => {
    const normalizer = createThreadEventNormalizer();
    const callId = `provider:${"id".repeat(100)}`;
    const secret = "sk-abcdefghijklmnop123456";
    const drafts = normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call",
          toolCallId: callId,
          title: `curl -H 'Bearer ${secret}' https://example.test/${"x".repeat(5_000)}`,
        },
      },
    });
    expect(drafts[0]?.tool_call_id).toBe(callId);
    expect(drafts[0]?.tool_name).not.toContain(secret);
    expect(drafts[0]?.tool_name).toContain("[REDACTED_SECRET]");
    expect(drafts[0]?.tool_name?.endsWith("...[truncated]")).toBe(true);
    expect(drafts[0]?.tool_name?.length).toBeLessThan(256);
  });

  it("flushes a pending text segment as a boundary before a tool activity event, even mid-line", () => {
    const normalizer = createThreadEventNormalizer();
    normalizer.pushAcpTextDelta("Reading the file");
    const drafts = normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: {
        update: { sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Read" },
      },
    });
    expect(drafts).toEqual([
      { event_type: "assistant_text", text: "Reading the file" },
      {
        event_type: "tool_activity_started", tool_call_id: "tool-1", tool_name: "Read",
        tool_input_summary: null, tool_kind: null, tool_result_summary: null, status: "pending",
      },
    ]);
  });

  it("maps ACP tool_call_update's in_progress status through as a non-terminal update, not just completed/failed", () => {
    const normalizer = createThreadEventNormalizer();
    normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: { update: { sessionUpdate: "tool_call", toolCallId: "call-1" } },
    });
    const drafts = normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: {
        update: { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "in_progress" },
      },
    });
    expect(drafts).toEqual([{
      event_type: "tool_activity_finished",
      tool_call_id: "call-1",
      tool_name: null,
      tool_input_summary: null,
      tool_kind: null,
      status: "in_progress",
      tool_result_summary: null,
    }]);
  });

  it("marks a failed tool_result as status failed", () => {
    const normalizer = createThreadEventNormalizer();
    normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: { update: { sessionUpdate: "tool_call", toolCallId: "call-1" } },
    });
    const drafts = normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: {
        update: { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "failed" },
      },
    });
    expect(drafts).toEqual([{
      event_type: "tool_activity_finished",
      tool_call_id: "call-1",
      tool_name: null,
      tool_input_summary: null,
      tool_kind: null,
      status: "failed",
      tool_result_summary: null,
    }]);
  });

  it("retains tool-result content and the step's reported file changes", () => {
    const normalizer = createThreadEventNormalizer();
    normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: { update: { sessionUpdate: "tool_call", toolCallId: "call-1" } },
    });
    const drafts = normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          status: "completed",
          content: [
            { type: "content", content: { type: "text", text: "command output" } },
            { type: "diff", path: "/a.ts", oldText: "old", newText: "new" },
          ],
        },
      },
    });
    expect(drafts).toEqual([{
      event_type: "tool_activity_finished",
      tool_call_id: "call-1",
      tool_name: null,
      tool_input_summary: null,
      tool_kind: null,
      status: "succeeded",
      tool_result_summary: "command output",
      tool_details_json: { diffs: [{ path: "/a.ts", old_text: "old", new_text: "new", truncated: false }] },
    }]);
  });

  it("bounds an oversized ACP tool result instead of persisting it unbounded", () => {
    const normalizer = createThreadEventNormalizer();
    normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: { update: { sessionUpdate: "tool_call", toolCallId: "call-1" } },
    });
    const longText = "x".repeat(50_000);
    const drafts = normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: longText } }],
        },
      },
    });
    const summary = drafts[0]?.tool_result_summary ?? "";
    expect(summary.length).toBeLessThan(longText.length);
    expect(summary).toContain("[output truncated; middle omitted]");
    expect(summary.endsWith("x")).toBe(true);
  });

  it("redacts credentials from persisted tool input and result summaries", () => {
    const token = "ghp_" + "A1b2C3d4".repeat(4);
    const update = (rawOutput: unknown, content?: unknown) => {
      const normalizer = createThreadEventNormalizer();
      normalizer.pushAcpProtocolEvent({ method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "call-1" } } });
      return normalizer.pushAcpProtocolEvent({
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed",
          rawInput: { command: `curl -H 'Authorization: Bearer ${token}'` }, rawOutput, ...(content ? { content } : {}) } },
      })[0]!;
    };
    for (const draft of [
      update(`GITHUB_TOKEN=${token}`),
      update({ formatted_output: `${"x".repeat(5_000)} ${token}`, exit_code: 0 }),
      update(undefined, [{ type: "content", content: { type: "text", text: `token: ${token}` } }]),
      update(`${token} ${"y".repeat(200_000)}`),
    ]) {
      expect(draft.tool_result_summary).not.toContain(token);
      expect(draft.tool_result_summary).toContain("[REDACTED_SECRET]");
      expect(draft.tool_input_summary).not.toContain(token);
    }
  });

  it("repairs an update whose ACP start event is missing", () => {
    const normalizer = createThreadEventNormalizer();
    const drafts = normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          title: "Search",
          status: "completed",
        },
      },
    });
    expect(drafts.map((draft) => [draft.event_type, draft.tool_call_id])).toEqual([
      ["tool_activity_started", "call-1"],
      ["tool_activity_finished", "call-1"],
    ]);
  });

  it("assigns one stable local id to an anonymous ACP tool lifecycle", () => {
    const normalizer = createThreadEventNormalizer();
    const started = normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: { update: { sessionUpdate: "tool_call", title: "task.create" } },
    });
    const finished = normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: { update: { sessionUpdate: "tool_call_update", title: "task.create", status: "completed" } },
    });
    expect(started[0]?.tool_call_id).toMatch(/^rainver:acp:anonymous:/);
    expect(finished[0]?.tool_call_id).toBe(started[0]?.tool_call_id);
  });

  it("keeps one lifecycle when only the update supplies the provider id", () => {
    const normalizer = createThreadEventNormalizer();
    const started = normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: { update: { sessionUpdate: "tool_call", title: "task.create" } },
    });
    const finished = normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "provider-call-1",
          title: "task.create",
          status: "completed",
        },
      },
    });
    expect(finished).toHaveLength(1);
    expect(finished[0]?.event_type).toBe("tool_activity_finished");
    expect(finished[0]?.tool_call_id).toBe(started[0]?.tool_call_id);
  });

  it("appends an ACP plan update as a JSON snapshot event", () => {
    const normalizer = createThreadEventNormalizer();
    const entries = [{ content: "Write tests", priority: "high", status: "in_progress" }];
    const drafts = normalizer.pushAcpProtocolEvent({
      method: "session/update",
      params: { update: { sessionUpdate: "plan", entries } },
    });
    expect(drafts).toEqual([{ event_type: "plan_updated", text: JSON.stringify(entries) }]);
  });

  describe("reasoning", () => {
    it("keeps a runtime's own reasoning channel apart from its answer", () => {
      const normalizer = createThreadEventNormalizer();
      expect(normalizer.pushAcpThoughtDelta("weighing options\n")).toEqual([
        { event_type: "assistant_thought", text: "weighing options\n" },
      ]);
      expect(normalizer.pushAcpTextDelta("the answer\n")).toEqual([
        { event_type: "assistant_text", text: "the answer\n" },
      ]);
    });

    it("preserves channel arrival order across partial chunks", () => {
      const normalizer = createThreadEventNormalizer();
      const drafts = [
        ...normalizer.pushAcpTextDelta("I will inspect"),
        ...normalizer.pushAcpThoughtDelta("considering"),
        ...normalizer.pushAcpTextDelta("The answer"),
        ...normalizer.finish(),
      ];
      expect(drafts).toEqual([
        { event_type: "assistant_text", text: "I will inspect" },
        { event_type: "assistant_thought", text: "considering" },
        { event_type: "assistant_text", text: "The answer" },
      ]);
    });

    it("does not infer thought from message text", () => {
      const normalizer = createThreadEventNormalizer();
      const drafts = [
        ...normalizer.pushAcpTextDelta("<thi"),
        ...normalizer.pushAcpTextDelta("nk>reasoning"),
        ...normalizer.pushAcpTextDelta("</thin"),
        ...normalizer.pushAcpTextDelta("k>answer"),
        ...normalizer.finish(),
      ];
      expect(drafts).toEqual([
        { event_type: "assistant_text", text: "<think>reasoning</think>answer" },
      ]);
    });

    it("emits an unterminated tag as the text it literally is", () => {
      // A model writing about the tag, or a turn cut off mid-tag: losing the
      // characters would be worse than showing them.
      const normalizer = createThreadEventNormalizer();
      const drafts = [...normalizer.pushAcpTextDelta("use <thi"), ...normalizer.finish()];
      expect(drafts).toEqual([{ event_type: "assistant_text", text: "use <thi" }]);
    });

    it("leaves text with no reasoning in it completely untouched", () => {
      const normalizer = createThreadEventNormalizer();
      expect(normalizer.pushAcpTextDelta("a < b and c > d\n")).toEqual([
        { event_type: "assistant_text", text: "a < b and c > d\n" },
      ]);
    });
  });
});
