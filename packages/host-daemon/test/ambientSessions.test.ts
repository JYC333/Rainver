import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, buildAmbientRecords, redactAmbientText, supportsAmbientImport } from "../src/ambientSessions.js";

/**
 * The update shapes are a real replay of each runtime: Claude and OpenCode
 * split message text across chunks sharing a `messageId`, Codex numbers its
 * ids `item-N` per session, and all three send a `tool_call` followed by
 * `tool_call_update`s carrying the result in full.
 */
function chunk(kind: string, messageId: string, text: string): Record<string, unknown> {
  return { sessionUpdate: kind, messageId, content: { type: "text", text } };
}

describe("ambient record building", () => {
  it("joins message chunks that share a message id into one record", () => {
    const { records } = buildAmbientRecords([
      chunk("user_message_chunk", "msg-1", "review the "),
      chunk("user_message_chunk", "msg-1", "branch diff"),
      chunk("agent_message_chunk", "msg-2", "Reading the diff now."),
    ]);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ kind: "user_message", text: "review the branch diff" });
    expect(records[1]).toMatchObject({ kind: "agent_message", text: "Reading the diff now." });
  });

  it("keeps raster message attachments separately and marks unsupported ones unavailable", () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN8sAAAAASUVORK5CYII=";
    const { records } = buildAmbientRecords([
      chunk("user_message_chunk", "legacy", `See the chart ![Chart](data:image/png;base64,${png})`),
      { sessionUpdate: "agent_message_chunk", messageId: "raster", content: { type: "image", mimeType: "image/png", data: png } },
      { sessionUpdate: "user_message_chunk", messageId: "unsupported", content: { type: "image", mimeType: "image/svg+xml", data: png } },
    ]);
    expect(records).toMatchObject([
      { text: "See the chart ", images: [{ mime_type: "image/png", data: png }] },
      { text: null, images: [{ mime_type: "image/png", data: png }] },
      { text: null, images_omitted: true },
    ]);
    expect(records[2]).not.toHaveProperty("images");
  });

  it("folds a tool call and its updates into one record and keeps only a label of the result", () => {
    const { records } = buildAmbientRecords([
      { sessionUpdate: "tool_call", toolCallId: "call-1", title: "Bash", status: "pending", rawInput: { command: "pnpm test" } },
      { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed", rawOutput: "x".repeat(50_000) },
    ]);
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record).toMatchObject({ kind: "tool_call", tool_name: "Bash", tool_status: "completed" });
    expect(record.tool_input).toContain("pnpm test");
    // The result is a label, not a copy: it is the bulk of a session's bytes
    // and the usual home of a leaked key.
    expect(Buffer.byteLength(record.tool_output!, "utf8")).toBeLessThanOrEqual(DEFAULT_LIMITS.tool_output_max_bytes);
    expect(record.truncated).toBe(true);
  });

  it("does not join anonymous message chunks across a tool call between them", () => {
    const anonymous = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    const { records } = buildAmbientRecords([
      anonymous("Let me look first."),
      { sessionUpdate: "tool_call", toolCallId: "call-1", title: "Read", status: "completed", rawInput: { path: "a.ts" } },
      anonymous("Fixed it."),
    ]);
    expect(records.map((record) => [record.kind, record.text ?? null])).toEqual([
      ["agent_message", "Let me look first."],
      ["tool_call", null],
      ["agent_message", "Fixed it."],
    ]);
  });

  it("drops thoughts, which are reasoning rather than conclusion and the least stable part across runtimes", () => {
    const { records } = buildAmbientRecords([
      { sessionUpdate: "agent_thought_chunk", messageId: "t-1", content: { type: "text", text: "The user wants…" } },
      chunk("agent_message_chunk", "msg-1", "Here is the answer."),
    ]);
    expect(records.map((record) => record.kind)).toEqual(["agent_message"]);
  });

  it("keeps an unmodelled update raw rather than losing it while the source still exists", () => {
    const { records } = buildAmbientRecords([
      { sessionUpdate: "some_future_update", payload: { a: 1 } },
    ]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ kind: "unknown" });
    expect(records[0]!.raw_json).toContain("some_future_update");
  });

  it("keeps only the last plan, since earlier revisions are superseded by it", () => {
    const { records } = buildAmbientRecords([
      { sessionUpdate: "plan", entries: [{ content: "first" }] },
      { sessionUpdate: "plan", entries: [{ content: "second" }] },
    ]);
    const plans = records.filter((record) => record.kind === "plan");
    expect(plans).toHaveLength(1);
    expect(plans[0]!.raw_json).toContain("second");
    expect(plans[0]!.raw_json).not.toContain("first");
  });

  it("forwards reported token usage separately from records", () => {
    const { records, usage } = buildAmbientRecords([
      { sessionUpdate: "usage_update", usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 5 }, model: "claude-x" },
    ]);
    expect(records).toHaveLength(0);
    expect(usage).toEqual([expect.objectContaining({
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 5,
      model: "claude-x",
    })]);
  });

  it("gives Codex's per-session ids record keys that carry their session scope", () => {
    // `item-1` repeats in every Codex session. The server's
    // identity is (session, key) and never the key alone. The daemon's job is
    // only to report the key it was given, unchanged.
    const { records } = buildAmbientRecords([chunk("user_message_chunk", "item-1", "hello")]);
    expect(records[0]!.record_key).toBe("message:item-1");
  });

  it("drops a record that trimming leaves with nothing in it", () => {
    const { records } = buildAmbientRecords([chunk("agent_message_chunk", "msg-1", "   ")]);
    expect(records).toHaveLength(0);
  });
});

describe("redaction", () => {
  it("removes recognisable key shapes before anything leaves the machine", () => {
    const redacted = redactAmbientText([
      "export ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnop",
      "token: ghp_abcdefghijklmnopqrstuvwxyz0123",
      "Authorization: Bearer abcdefghijklmnopqrstuvwx",
      "postgres://user:hunter2@db.internal:5432/app",
    ].join("\n"));
    expect(redacted).not.toContain("sk-ant-api03-abcdefghijklmnop");
    expect(redacted).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123");
    expect(redacted).not.toContain("hunter2");
    expect(redacted).toContain("[redacted]");
  });

  it("leaves ordinary prose alone", () => {
    const text = "The control group here is wrong, and the token budget is 200k.";
    expect(redactAmbientText(text)).toBe(text);
  });

  it("redacts inside a tool call's arguments, which is where a key usually appears", () => {
    const { records } = buildAmbientRecords([
      { sessionUpdate: "tool_call", toolCallId: "c1", title: "Bash", rawInput: { command: "curl -H 'x: sk-ant-api03-zzzzzzzzzzzz'" } },
    ]);
    expect(records[0]!.tool_input).not.toContain("sk-ant-api03-zzzzzzzzzzzz");
  });
});

describe("capability gate", () => {
  it("requires both listing and loading, because either alone cannot produce an import", () => {
    expect(supportsAmbientImport({
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
    })).toBe(true);
    expect(supportsAmbientImport({
      agentCapabilities: { loadSession: true, sessionCapabilities: {} },
    })).toBe(false);
    expect(supportsAmbientImport({
      agentCapabilities: { loadSession: false, sessionCapabilities: { list: {} } },
    })).toBe(false);
    expect(supportsAmbientImport({})).toBe(false);
  });
});

describe("enumeration versus selection", () => {
  /**
   * The distinction this covers is the one that decides whether an import's
   * source counts as deleted. `held` answers "what does this machine still
   * have for the folder"; `selected` answers "what should this sync replay".
   * Conflating them marks a session outside the 30-day window as gone while
   * it is sitting on disk.
   */
  it("reports a session outside the window as still held, while not replaying it", async () => {
    const { listSessionsForTest } = await import("../src/ambientSessions.js")
    const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString()
    const recent = new Date().toISOString()
    const enumeration = await listSessionsForTest(
      [
        { sessionId: "old", cwd: "/work", updatedAt: old },
        { sessionId: "new", cwd: "/work", updatedAt: recent },
      ],
      "/work",
      50,
      30,
    )
    expect(enumeration.held).toEqual(["old", "new"])
    expect(enumeration.selected.map(session => session.session_id)).toEqual(["new"])
    expect(enumeration.conclusive).toBe(true)
  })

  it("excludes another folder's sessions from both answers", async () => {
    const { listSessionsForTest } = await import("../src/ambientSessions.js")
    const enumeration = await listSessionsForTest(
      [
        { sessionId: "here", cwd: "/work", updatedAt: new Date().toISOString() },
        { sessionId: "elsewhere", cwd: "/other", updatedAt: new Date().toISOString() },
      ],
      "/work/",
      50,
      30,
    )
    expect(enumeration.held).toEqual(["here"])
    expect(enumeration.conclusive).toBe(true)
  })

  it("calls an enumeration inconclusive when a runtime answered but matched nothing", async () => {
    // Far likelier than "this folder has no history": the runtime ignored the
    // cwd filter. Reporting it as conclusive would mark a folder's entire
    // imported history gone in one sync.
    const { listSessionsForTest } = await import("../src/ambientSessions.js")
    const enumeration = await listSessionsForTest(
      [{ sessionId: "elsewhere", cwd: "/other", updatedAt: new Date().toISOString() }],
      "/work",
      50,
      30,
    )
    expect(enumeration.held).toEqual([])
    expect(enumeration.conclusive).toBe(false)
  })

  it("calls an empty answer conclusive, because that is real evidence", async () => {
    const { listSessionsForTest } = await import("../src/ambientSessions.js")
    const enumeration = await listSessionsForTest([], "/work", 50, 30)
    expect(enumeration.conclusive).toBe(true)
  })

  it("calls a run out of page budget inconclusive, since `held` is then only a prefix", async () => {
    // Treating a prefix as the whole would mark the unread tail gone, and a
    // session outside the replay window is never re-marked present, so the
    // wrong badge would stick.
    const { listSessionsForTest } = await import("../src/ambientSessions.js")
    const enumeration = await listSessionsForTest(
      [{ sessionId: "one", cwd: "/work", updatedAt: new Date().toISOString() }],
      "/work",
      50,
      30,
      new Set(),
      { alwaysPaginate: true },
    )
    expect(enumeration.held.length).toBeGreaterThan(0)
    expect(enumeration.conclusive).toBe(false)
  })
})

it("browses older ACP pages and imports only checked sessions beyond the recent scan budget", async () => {
  const { browseAmbientSessions, importAmbientSessions } = await import("../src/ambientSessions.js");
  const cwd = process.cwd();
  const target = { runtime_key: "codex_cli", installation: "own", argv: [process.execPath] };
  const launch = () => ({
    command: process.execPath,
    env: { NODE_OPTIONS: "" },
    args: ["--input-type=commonjs", "-e", `
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, params } = JSON.parse(line);
        const page = Number(params.cursor || 0);
        const row = (sessionId, cwd = params.cwd) => ({ sessionId, cwd, title: sessionId, updatedAt: "2024-01-01T00:00:00Z" });
        let result;
        if (method === 'initialize') result = { agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } };
        if (method === 'session/list') result = {
          sessions: page === 0
            ? [...Array.from({ length: 51 }, (_, i) => row('first-' + i)), row('foreign', '/another-folder')]
            : [row('page-' + page)],
          nextCursor: page < 21 ? String(page + 1) : null,
        };
        if (method === 'session/load') result = {};
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + '\\n');
      });
    `],
  });
  const first = await browseAmbientSessions(target, cwd, null, launch);
  expect(first.sessions).toHaveLength(50);
  expect(first.next_cursor).toEqual({ vendor_cursor: null, offset: 50 });
  const second = await browseAmbientSessions(target, cwd, first.next_cursor, launch);
  expect(second.sessions).toEqual([{ session_id: "first-50", title: "first-50", updated_at: "2024-01-01T00:00:00Z" }]);
  expect(second.next_cursor).toEqual({ vendor_cursor: "1", offset: 0 });
  const last = await browseAmbientSessions(target, cwd, { vendor_cursor: "21", offset: 0 }, launch);
  expect(last).toMatchObject({ sessions: [{ session_id: "page-21" }], next_cursor: null });

  const result = await importAmbientSessions({
    cwd, target, session_ids: ["first-50", "page-21", "foreign"], retry_session_ids: [],
    unchanged: new Map([["first-50", "2024-01-01T00:00:00Z"]]), window_days: 30, max_sessions: 50, limits: DEFAULT_LIMITS,
  }, launch, () => {});
  expect(result.sessions.map(replay => [replay.session.session_id, replay.load_state])).toEqual([
    ["first-50", "complete"], ["page-21", "complete"],
  ]);
  expect(result.enumeration.held).toEqual(["first-50", "page-21"]);
});
