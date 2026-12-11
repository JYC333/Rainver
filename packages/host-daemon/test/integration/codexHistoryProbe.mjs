// Build the Host, then run with Codex 0.165.0 :
// node test/integration/codexHistoryProbe.mjs /absolute/path/to/codex
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";

const codex = process.argv[2];

assert.ok(codex && isAbsolute(codex), "Pass the absolute path to Codex");

const root = mkdtempSync(join(tmpdir(), "rainver-codex-history-"));
try {
  const sessionId = "12345678-0000-4000-8000-000000000001";
  const timestamp = "2026-12-01T00:00:00Z";
  const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
  const folder = join(root, "sessions", "2026", "12", "01");
  mkdirSync(folder, { recursive: true });
  const rollout = join(folder, `rollout-2026-12-01T00-00-00-${sessionId}.jsonl`);
  const event = (type, fields) => ({ timestamp, type: "event_msg", payload: { type, ...fields } });
  const content = [
    { timestamp, type: "session_meta", payload: { id: sessionId, timestamp, cwd: root, originator: "codex_cli_rs", cli_version: "0.165.0" } },
    event("task_started", { turn_id: "turn-1", model_context_window: 1000, collaboration_mode_kind: "default" }),
    { timestamp, type: "response_item", payload: { type: "message", role: "user", content: [
      { type: "input_text", text: "Read this image" },
      { type: "input_image", image_url: `data:image/png;base64,${image}` },
    ] } },
    event("user_message", { message: "Read this image", images: [`data:image/png;base64,${image}`], local_images: [], text_elements: [] }),
    event("agent_message", { message: "Image received" }),
    event("task_complete", { turn_id: "turn-1", last_agent_message: "Image received" }),
    ...Array.from({ length: 27 }, (_, i) => {
      const turnId = `turn-${i + 2}`;
      return [
        event("task_started", { turn_id: turnId, model_context_window: 1000, collaboration_mode_kind: "default" }),
        event("user_message", { message: `Question ${i}`, images: [], local_images: [], text_elements: [] }),
        event("agent_message", { message: `Answer ${i}` }),
        event("task_complete", { turn_id: turnId, last_agent_message: `Answer ${i}` }),
      ];
    }).flat(),
  ].map(row => JSON.stringify(row)).join("\n") + "\n";
  writeFileSync(rollout, content);
  const options = {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: root },
    encoding: "utf8",
    timeout: 10_000,
  };
  const servers = [];
  try {
    const writer = startCodex(codex, options);
    servers.push(writer);
    await writer.initialize();
    const reader = startCodex(codex, options);
    servers.push(reader);
    await reader.initialize();
    const resume = { threadId: sessionId, cwd: root, excludeTurns: true };
    const opened = await writer.request("thread/resume", resume);
    assert.equal(opened.result?.thread?.id, sessionId, JSON.stringify(opened));
    const refused = await reader.request("thread/resume", resume);
    assert.match(refused.error?.message ?? "", /already has an active writer/);
    const saved = readFileSync(rollout, "utf8");
    const { importAmbientSessions, DEFAULT_LIMITS } = await import("../../dist/ambientSessions.js");
    const target = { runtime_key: "codex_cli", installation: "own", argv: ["codex-acp"] };
    const read = () => importAmbientSessions({
      target, cwd: root, session_ids: [sessionId], retry_session_ids: [],
      unchanged: new Map(), window_days: 30, max_sessions: 20, limits: DEFAULT_LIMITS,
    }, (command, args) => ({ command, args, env: { ...options.env, CODEX_PATH: codex } }), () => {});
    const { sessions } = await read();
    assert.equal(sessions.length, 1);
    const [imported] = sessions;
    assert.equal(imported.load_state, "complete", imported.error);
    const [user, assistant] = imported.records;
    assert.equal(user.record_key, "message:item-1");
    assert.equal(user.text, "Read this image");
    assert.deepEqual(user.images, [{ mime_type: "image/png", data: image }]);
    assert.equal(assistant.record_key, "message:item-2");
    assert.equal(assistant.text, "Image received");
    assert.deepEqual(imported.records.slice(2).map(record => record.text),
      Array.from({ length: 27 }, (_, i) => [`Question ${i}`, `Answer ${i}`]).flat());
    assert.equal(new Set(imported.records.map(record => record.record_key)).size, 56);
    assert.deepEqual((await read()).sessions[0].records, imported.records);
    assert.equal(readFileSync(rollout, "utf8"), saved);
    console.log("Rainver imported the PNG and kept Codex item keys while a real writer held the session.");
  } finally {
    await Promise.all(servers.map(server => server.close()));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}


function startCodex(executable, options) {
  const child = spawn(executable, ["-s", "read-only", "-a", "never", "app-server"], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  // The active request reports process errors through the stream or timeout.
  void closed.catch(() => {});
  child.stdin.on("error", () => {});
  const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const send = frame => child.stdin.write(JSON.stringify(frame) + "\n");

  async function request(method, params) {
    const requestId = ++id;
    send({ id: requestId, method, params });
    let timer;
    try {
      return await Promise.race([
        (async () => {
          for (;;) {
            const line = await responses.next();
            if (line.done) throw new Error(`Codex exited before answering ${method}`);
            const response = JSON.parse(line.value);
            if (response.id === requestId) return response;
          }
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Codex timed out on ${method}`)), options.timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    request,
    async initialize() {
      const response = await request("initialize", { clientInfo: { name: "rainver-history-probe", version: "0.1.0" } });
      assert.ok(response.result, JSON.stringify(response));
      send({ method: "initialized" });
    },
    async close() {
      child.kill("SIGKILL");
      await closed;
    },
  };
}
