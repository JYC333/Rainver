import { chmod, link, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostDaemonFrame } from "@rainver/protocol";
import { saveConfig } from "../src/config.js";
import { handleLaunch, handleStdin, handleStdinClose, REMOTE_CWD_PLACEHOLDER } from "../src/execution.js";
import { executeWorkspaceCommand, prepareExecutionWorkspace } from "../src/executionWorkspace.js";
import { checkLocationRepository } from "../src/taskWorktree.js";
import { cursorProjectKey, grantWorkspaceTrust, workspaceTrustArgs } from "../src/workspaceTrust.js";
import { probeAcpOptions } from "../src/acpProbe.js";

/**
 * One Host-wide workspace trust decision, adapted per CLI (hosts.md,
 * "Workspace trust"): only a Host-prepared or verified execution workspace is
 * trusted, only at the physical directory the process starts in and the ACP
 * session names, and only in the Run's own profile.
 */
let root: string, configDir: string, workspaceDir: string, reporter: string;
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "rainver-trust-")));
  configDir = join(root, "config");
  workspaceDir = join(root, "location");
  await mkdir(configDir);
  await mkdir(workspaceDir);
  // Stands in for the managed `dist-package/cursor-agent`, launched as `cursor-agent acp`.
  await mkdir(join(root, "bin"));
  reporter = join(root, "bin", "cursor-agent");
  await writeFile(reporter, REPORTER_SCRIPT);
  await chmod(reporter, 0o755);
  process.env.RAINVER_HOST_CONFIG_DIR = configDir;
  const passthrough = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
    typeof input === "string" && input.startsWith("http://127.0.0.1:1/") ? Promise.resolve(new Response("{}")) : passthrough(input, init));
  await saveConfig({ server_url: "http://127.0.0.1:1", host_id: "host-1", trust: "trusted", token: "t", workspaces: { "folder-1": workspaceDir } });
  git(["init", "-q", "-b", "main"], workspaceDir);
  git(["config", "user.email", "person@example.com"], workspaceDir);
  git(["config", "user.name", "Person"], workspaceDir);
  await mkdir(join(workspaceDir, "pkg"));
  await writeFile(join(workspaceDir, "pkg", "README.md"), "hello\n");
  git(["add", "."], workspaceDir);
  git(["commit", "-q", "-m", "initial"], workspaceDir);
});
afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.RAINVER_HOST_CONFIG_DIR;
  await rm(root, { recursive: true, force: true });
});

describe("workspace trust decision", () => {
  it("grants only a physical cwd inside the prepared root", async () => {
    const prepared = join(root, "prepared"), outside = join(root, "outside");
    await mkdir(join(prepared, "sub"), { recursive: true });
    await mkdir(outside);
    await symlink(outside, join(prepared, "escape"));
    await symlink(prepared, join(root, "alias"));
    expect(await grantWorkspaceTrust({ source: "execution_workspace", root: prepared, cwd: join(prepared, "sub") }))
      .toEqual({ source: "execution_workspace", root: prepared, cwd: join(prepared, "sub"), launchCwd: join(prepared, "sub") });
    // Cursor resolves the same way: a symlink leaving the root earns nothing.
    expect(await grantWorkspaceTrust({ source: "execution_workspace", root: prepared, cwd: join(prepared, "escape") })).toBeNull();
    expect(await grantWorkspaceTrust({ source: "execution_workspace", root: prepared, cwd: outside })).toBeNull();
    expect(await grantWorkspaceTrust({ source: "execution_workspace", root: prepared, cwd: join(root, "missing") })).toBeNull();
    expect(await grantWorkspaceTrust({ source: null, root: prepared, cwd: prepared })).toBeNull();
    expect(await grantWorkspaceTrust({ source: "execution_workspace_review", root: null, cwd: prepared })).toBeNull();
    // A symlinked prefix of the same physical directory is the same workspace.
    expect((await grantWorkspaceTrust({ source: "task_worktree", root: join(root, "alias"), cwd: join(root, "alias", "sub") }))?.cwd)
      .toBe(join(prepared, "sub"));
  });

  it("adds Cursor's flag only to the bare ACP server argv", async () => {
    const { base } = await cursorFixture();
    expect(await workspaceTrustArgs(base)).toEqual(["acp", "--trust"]);
    expect(await workspaceTrustArgs({ ...base, command: "/usr/local/bin/agent" })).toEqual(["acp", "--trust"]);
    // Already present: kept once, never duplicated.
    expect(await workspaceTrustArgs({ ...base, args: ["acp", "--trust"] })).toEqual(["acp", "--trust"]);
    // `--trust` marks every workspace root; extra roots, other commands or
    // options, and an unknown executable get nothing.
    for (const args of [["acp", "--add-dir", root], ["acp", "--workspace", root], ["acp", "--worktree"], ["agent"], [], ["--trust"], ["acp", "-f"]])
      expect(await workspaceTrustArgs({ ...base, args })).toEqual(args);
    expect(await workspaceTrustArgs({ ...base, command: "sh" })).toEqual(["acp"]);
    // Other CLIs have no trust check and keep their arguments.
    expect(await workspaceTrustArgs({ ...base, runtimeKey: "claude_code" })).toEqual(["acp"]);
    expect(await workspaceTrustArgs({ ...base, runtimeKey: undefined })).toEqual(["acp"]);
    // Only own adapter keys: inherited names are no adapter and never throw.
    for (const runtimeKey of ["constructor", "toString", "__proto__", "hasOwnProperty"])
      expect(await workspaceTrustArgs({ ...base, runtimeKey })).toEqual(["acp"]);
    expect(await workspaceTrustArgs({ ...base, grant: null })).toEqual(["acp"]);
    expect(await workspaceTrustArgs({ ...base, cwd: join(base.cwd, "other") })).toEqual(["acp"]);
  });

  it("persists only inside this Run's profile, through nothing that could redirect the marker", async () => {
    const { base, profileDir, cwd } = await cursorFixture();
    const state = join(profileDir, ".cursor");
    const project = join(state, "projects", cursorProjectKey(cwd));
    const marker = join(project, ".workspace-trusted");
    // Checked, never written: a first launch leaves no Host-made marker.
    expect(await workspaceTrustArgs(base)).toEqual(["acp", "--trust"]);
    expect(await readdir(profileDir)).toEqual([]);
    const none = async (env: Record<string, string | undefined>, extra: Partial<typeof base> = {}) =>
      expect(await workspaceTrustArgs({ ...base, env, ...extra })).toEqual(["acp"]);
    // The marker lives under CURSOR_DATA_DIR (else ~/.cursor), settings under CURSOR_CONFIG_DIR.
    await none({ CURSOR_CONFIG_DIR: state });
    await none({ CURSOR_CONFIG_DIR: state, CURSOR_DATA_DIR: "  " });
    await none({ CURSOR_CONFIG_DIR: state, CURSOR_DATA_DIR: ".cursor" });
    await none({ CURSOR_CONFIG_DIR: state, CURSOR_DATA_DIR: join(root, "home", ".cursor") });
    await none({ CURSOR_CONFIG_DIR: state, CURSOR_DATA_DIR: join(profileDir, "..", "elsewhere") });
    await none({ CURSOR_CONFIG_DIR: state, CURSOR_DATA_DIR: profileDir });
    await none({ CURSOR_DATA_DIR: state });
    await none({ CURSOR_DATA_DIR: state, CURSOR_CONFIG_DIR: join(root, "home", ".cursor") });
    await none(base.env, { profileDir: null });
    await none(base.env, { profileDir: join(root, "missing") });
    await none(base.env, { profileDir: join(configDir, "agents", "a1", "profiles", "workspace", "missing", "acp_cursor", "p1") });
    // The profile must sit strictly under the Host state root.
    await none(base.env, { profileDir: configDir });
    // An existing single-link marker is Cursor's own and may be refreshed.
    await mkdir(project, { recursive: true });
    await writeFile(marker, "{}");
    expect(await workspaceTrustArgs(base)).toEqual(["acp", "--trust"]);
    // A hard link would carry the write to another file.
    await link(marker, join(root, "other-file"));
    await none(base.env);
    await rm(join(root, "other-file"));
    // Symlinks anywhere on the way, dangling or not.
    await rm(marker);
    await symlink(join(root, "nowhere"), marker);
    await none(base.env);
    await rm(state, { recursive: true });
    await mkdir(join(root, "outside"));
    await symlink(join(root, "outside"), state);
    await none(base.env);
    await rm(state);
    await mkdir(state);
    await symlink(join(root, "nowhere"), join(state, "projects"));
    await none(base.env);
    await rm(state, { recursive: true });
    const aliased = join(root, "profile-alias");
    await symlink(profileDir, aliased);
    await none({ CURSOR_CONFIG_DIR: join(aliased, ".cursor"), CURSOR_DATA_DIR: join(aliased, ".cursor") }, { profileDir: aliased });
    const inner = join(configDir, "agents", "a1", "profiles", "workspace", "alias");
    await symlink(profileDir, inner);
    await none({ CURSOR_CONFIG_DIR: join(inner, ".cursor"), CURSOR_DATA_DIR: join(inner, ".cursor") }, { profileDir: inner });
    await writeFile(state, "not a directory");
    await none(base.env);
  });

  // Every level from the Host state root down to the profile is held, for a
  // container profile and a one-time Run's own profile alike.
  for (const levels of [["agents", "a1", "profiles", "workspace", "w1", "acp_cursor", "p1"], ["runs", "r1", "profile", "acp_cursor", "p1"]]) {
    it(`refuses a symlink above the profile at ${levels.join("/")}`, async () => {
      const { base, profileDir } = await cursorFixture(levels);
      expect(profileDir).toBe(join(configDir, ...levels));
      expect(await workspaceTrustArgs(base)).toEqual(["acp", "--trust"]);
      for (let depth = 1; depth < levels.length; depth++) {
        const level = join(configDir, ...levels.slice(0, depth));
        const moved = join(root, `moved-${depth}`);
        // Same tree, reached through a link: the write would land outside the Host root.
        await rename(level, moved);
        await symlink(moved, level);
        expect(await workspaceTrustArgs(base), level).toEqual(["acp"]);
        await rm(level);
        // A dangling link, or a file, in place of an ancestor is no better.
        await symlink(join(root, "nowhere"), level);
        expect(await workspaceTrustArgs(base), level).toEqual(["acp"]);
        await rm(level);
        await rename(moved, level);
        expect(await workspaceTrustArgs(base), level).toEqual(["acp", "--trust"]);
      }
    });
  }
});

async function cursorFixture(levels: readonly string[] = ["agents", "a1", "profiles", "workspace", "w1", "acp_cursor", "p1"]) {
  const cwd = join(root, "prepared");
  await mkdir(cwd);
  const grant = await grantWorkspaceTrust({ source: "execution_workspace", root: cwd, cwd });
  const profileDir = join(configDir, ...levels);
  await mkdir(profileDir, { recursive: true });
  const env = { CURSOR_CONFIG_DIR: join(profileDir, ".cursor"), CURSOR_DATA_DIR: join(profileDir, ".cursor") };
  return { cwd, profileDir, base: { runtimeKey: "acp_cursor" as string | undefined, command: "/opt/cursor/dist-package/cursor-agent", args: ["acp"], grant, cwd, env, profileDir: profileDir as string | null } };
}

describe("Cursor project key", () => {
  it("matches the CLI's own encoding", () => {
    expect(cursorProjectKey("/home/a/.rainver host/task-worktrees/x:1/pkg")).toBe("home-a-rainver-host-task-worktrees-x-1-pkg");
  });
});

const CURSOR_PROFILE = {
  profile_key: "agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/run/run-trust/acp_cursor/provider-1",
  env: {}, profile_env: { CURSOR_CONFIG_DIR: ".cursor", CURSOR_DATA_DIR: ".cursor" }, files: [], credential_source: "provider_lease" as const, login_link: null,
};
/** Reports its argv, physical cwd and the substituted ACP session cwd. */
const REPORTER_SCRIPT = '#!/bin/sh\nprintf "ARGS:%s\\n" "$*"; echo "PWD:$(pwd -P)"; echo "CFG:$CURSOR_CONFIG_DIR"; read -r line; echo "IN:$line"\n';

async function launch(frame: Record<string, unknown>) {
  const frames: HostDaemonFrame[] = [];
  const run_id = String(frame.run_id), launch_id = randomUUID();
  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no completion")), 10_000);
    void handleLaunch({ launch_id, keep_stdin_open: true, argv: [reporter, "acp"], ...frame } as never, (sent) => {
      frames.push(sent);
      if (sent.type === "output" && sent.chunk.includes("CFG:")) {
        handleStdin({ run_id, value: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: REMOTE_CWD_PLACEHOLDER, mcpServers: [] } }) + "\n" });
        handleStdinClose({ run_id, launch_id });
      }
      if (sent.type === "complete") { clearTimeout(timer); resolve(); }
    }, () => {});
  });
  await done;
  const output = frames.filter((f) => f.type === "output").map((f) => (f as { chunk: string }).chunk).join("");
  const line = (prefix: string) => output.split("\n").find((l) => l.startsWith(prefix))?.slice(prefix.length) ?? null;
  const session = line("IN:");
  return { complete: frames.find((f) => f.type === "complete") as Record<string, unknown>, args: line("ARGS:"), pwd: line("PWD:"), config: line("CFG:"),
    sessionCwd: session ? (JSON.parse(session) as { params: { cwd: string } }).params.cwd : null };
}

describe("workspace trust through the real launch chain", () => {
  it("trusts a new execution worktree in its own cwd, matching the ACP session cwd", async () => {
    const ref = { id: randomUUID(), generation: 1, cwd_subpath: "pkg" };
    const result = await launch({ run_id: "run-trust", runtime_key: "acp_cursor", provider_binding: CURSOR_PROFILE,
      workspace: { kind: "location", workspace_location_id: "folder-1", execution_workspace: ref } });
    expect(result.complete).toMatchObject({ exit_code: 0 });
    expect(result.args).toBe("acp --trust");
    expect(result.pwd).toMatch(new RegExp(`^${configDir}/task-worktrees/folder-1/.+/pkg$`));
    expect(result.sessionCwd).toBe(result.pwd);
    expect(result.config).toBe(join(configDir, "runs", "run-trust", "profile", "acp_cursor", "provider-1", ".cursor"));
    // Never the person's checkout, never a parent directory.
    expect(result.pwd!.startsWith(workspaceDir)).toBe(false);
  });

  it("does not duplicate an existing flag and leaves other CLIs unchanged", async () => {
    const ref = { id: randomUUID(), generation: 1 };
    const workspace = { kind: "location", workspace_location_id: "folder-1", execution_workspace: ref };
    const own = await launch({ run_id: "run-trust", runtime_key: "acp_cursor", provider_binding: CURSOR_PROFILE, workspace, argv: [reporter, "acp", "--trust"] });
    expect(own.args).toBe("acp --trust");
    // An extra root would be marked trusted too: the launch keeps its own argv.
    const widened = await launch({ run_id: "run-trust", runtime_key: "acp_cursor", provider_binding: CURSOR_PROFILE, workspace, argv: [reporter, "acp", "--add-dir", workspaceDir] });
    expect(widened.complete).toMatchObject({ exit_code: 0 });
    expect(widened.args).toBe(`acp --add-dir ${workspaceDir}`);
    const other = await launch({ run_id: "run-other", runtime_key: "claude_code", provider_binding: { ...CURSOR_PROFILE, profile_key: CURSOR_PROFILE.profile_key.replace("run-trust", "run-other") }, workspace });
    expect(other.complete).toMatchObject({ exit_code: 0 });
    expect(other.args).toBe("acp");
  });

  it("grants nothing to a plain Location, a scratch directory or a Run without its own profile", async () => {
    const location = await launch({ run_id: "run-trust", runtime_key: "acp_cursor", provider_binding: CURSOR_PROFILE, workspace_location_id: "folder-1" });
    expect(location.pwd).toBe(workspaceDir);
    expect(location.args).toBe("acp");
    const scratch = await launch({ run_id: "run-scratch", runtime_key: "acp_cursor" });
    expect(scratch.complete).toMatchObject({ exit_code: 0 });
    expect(scratch.args).toBe("acp");
    const ref = { id: randomUUID(), generation: 1 };
    const unprofiled = await launch({ run_id: "run-unprofiled", runtime_key: "acp_cursor",
      workspace: { kind: "location", workspace_location_id: "folder-1", execution_workspace: ref } });
    expect(unprofiled.complete).toMatchObject({ exit_code: 0 });
    expect(unprofiled.args).toBe("acp");
  });

  it("refuses a symlinked workspace subdirectory instead of trusting where it points", async () => {
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(outside, join(workspaceDir, "escape"));
    git(["add", "."], workspaceDir);
    git(["commit", "-q", "-m", "link"], workspaceDir);
    const ref = { id: randomUUID(), generation: 1, cwd_subpath: "escape" };
    const result = await launch({ run_id: "run-trust", runtime_key: "acp_cursor", provider_binding: CURSOR_PROFILE,
      workspace: { kind: "location", workspace_location_id: "folder-1", execution_workspace: ref } });
    expect(result.complete).toMatchObject({ exit_code: 1 });
    expect(result.args).toBeNull();
  });

  // Explicit OS acceptance, like personalReadOnly.test.ts: needs bubblewrap with mount/PID namespaces.
  it.runIf(process.env.PERSONAL_READONLY_OS === "1")("trusts a verified read-only review inside its namespace", async () => {
    const check = await checkLocationRepository(workspaceDir);
    if (check.kind !== "repository") throw new Error("fixture");
    const ref = { id: randomUUID(), generation: 1 };
    const prepared = await prepareExecutionWorkspace(check.repo, "folder-1", ref, "coordinator-run");
    await writeFile(join(prepared.root, "result.txt"), "work\n");
    const saved = await executeWorkspaceCommand(workspaceDir, { type: "execution_workspace_command", request_id: randomUUID(), operation_id: randomUUID(), action: "checkpoint", retain_branch: true,
      workspace: { kind: "location", workspace_location_id: "folder-1", execution_workspace: ref }, run_id: "coordinator-run", author: { name: "Agent", email: "agent@example.com" }, message: "save" } as never);
    expect(saved.ok).toBe(true);
    const review = await launch({ run_id: "run-trust", runtime_key: "acp_cursor", provider_binding: CURSOR_PROFILE, isolation: { sandbox_mode: "read_only" },
      workspace: { kind: "location", workspace_location_id: "folder-1", execution_workspace: { ...ref, review_commit: saved.commit } } });
    expect(review.complete).toMatchObject({ exit_code: 0 });
    expect(review.args).toBe("acp --trust");
    expect(review.pwd).toBe(prepared.root);
    expect(review.sessionCwd).toBe(prepared.root);
  }, 20_000);

  it("enforces Cursor 2026.12.15 trust across probe, plain location, and authorized isolated worktree launch/switch/resume", async () => {
    const cursorBin = join(root, "bin", "cursor-agent");
    // Simulates Cursor 2026.12.15: refuses `session/new` without `--trust` on untrusted cwd,
    // answers `cursor/list_available_models` without a session, and supports parameterized
    // `session/new`, `session/set_config_option`, `session/load`, and `session/prompt` when trusted.
    await writeFile(cursorBin, `#!/usr/bin/env node
const readline = require("node:readline");
const fs = require("node:fs");
const path = require("node:path");
const trusted = process.argv.includes("--trust");
const stateFile = path.join(process.env.CURSOR_DATA_DIR || process.cwd(), "mock-sessions.json");
const loadSessions = () => { try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return {}; } };
const saveSessions = (data) => { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(data)); };
let parameterized = false;
let currentModel = "default";
let sessionId = null;
const buildOptions = () => [{
  id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel,
  options: [
    { value: "default", name: "Auto" },
    { value: "gpt-5.2", name: "GPT-5.2" },
    { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet" },
  ],
}];
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
process.stderr.write("READY\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    parameterized = Boolean(msg.params?.clientCapabilities?._meta?.parameterizedModelPicker);
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: "cursor_login", name: "Cursor Login", type: "agent" }] } });
    return;
  }
  if (msg.method === "cursor/list_available_models") {
    send({ jsonrpc: "2.0", id: msg.id, result: { models: [{ value: "default", name: "Auto" }, { value: "gpt-5.2", name: "GPT-5.2" }, { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet" }] } });
    return;
  }
  if (msg.method === "session/new") {
    if (!trusted) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "Workspace Trust Required" } });
      return;
    }
    sessionId = "cur-session-1";
    currentModel = "default";
    const sessions = loadSessions();
    sessions[sessionId] = { model: currentModel, cwd: msg.params?.cwd };
    saveSessions(sessions);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions: buildOptions() } });
    return;
  }
  if (msg.method === "session/load") {
    if (!trusted) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "Workspace Trust Required" } });
      return;
    }
    sessionId = msg.params?.sessionId;
    const sessions = loadSessions();
    currentModel = sessions[sessionId]?.model || "default";
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions: buildOptions() } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (!parameterized || !["default", "gpt-5.2", "claude-4.5-sonnet"].includes(msg.params?.value)) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid model" } });
      return;
    }
    currentModel = msg.params.value;
    const sessions = loadSessions();
    sessions[sessionId] = { ...(sessions[sessionId] || {}), model: currentModel };
    saveSessions(sessions);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: buildOptions() } });
    return;
  }
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + currentModel } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
});
`);
    await chmod(cursorBin, 0o755);

    // 1. Untrusted probe dir: no --trust, session/new fails -32600, cursor/list_available_models succeeds.
    const probeDir = join(root, "untrusted-probe");
    await mkdir(probeDir);
    const probed = await probeAcpOptions(cursorBin, ["acp"], {}, probeDir, 5_000, undefined, "acp_cursor");
    expect(probed?.session_available).toBeNull();
    const probedModel = probed?.config_options.find((opt) => opt.category === "model" && opt.type === "select");
    expect(probedModel?.type === "select" ? probedModel.options.map((c) => c.value) : []).toEqual([
      "default", "gpt-5.2", "claude-4.5-sonnet",
    ]);

    const runAcpLaunch = async (frame: Record<string, unknown>, rpcSteps: Array<Record<string, unknown>>) => {
      const run_id = String(frame.run_id);
      const launch_id = randomUUID();
      const responses: Array<Record<string, unknown>> = [];
      let buffer = "";
      let stepIndex = 0;
      let complete: Record<string, unknown> | null = null;
      let started = false;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("launch timeout")), 10_000);
        const sendStep = () => {
          const next = rpcSteps[stepIndex++];
          if (!next) {
            handleStdinClose({ run_id, launch_id });
            return;
          }
          handleStdin({ run_id, value: JSON.stringify(next) + "\n" });
        };
        void handleLaunch({ launch_id, keep_stdin_open: true, argv: [cursorBin, "acp"], ...frame } as never, (sent) => {
          if (sent.type === "stderr" && sent.chunk.includes("READY") && !started) {
            started = true;
            sendStep();
          }
          if (sent.type === "output") {
            buffer += sent.chunk;
            for (;;) {
              const nl = buffer.indexOf("\n");
              if (nl < 0) break;
              const line = buffer.slice(0, nl).trim();
              buffer = buffer.slice(nl + 1);
              if (!line) continue;
              const parsed = JSON.parse(line) as Record<string, unknown>;
              responses.push(parsed);
              if (parsed.id !== undefined) sendStep();
            }
          }
          if (sent.type === "complete") { complete = sent as unknown as Record<string, unknown>; clearTimeout(timer); resolve(); }
        }, () => {});
      });
      return { responses, complete };
    };

    // 2. Plain Location (untrusted): Host does NOT add --trust, Cursor refuses session/new with -32600.
    const plainProfile = { ...CURSOR_PROFILE, profile_key: CURSOR_PROFILE.profile_key.replace("run-trust", "run-plain") };
    const plainRun = await runAcpLaunch(
      { run_id: "run-plain", runtime_key: "acp_cursor", provider_binding: plainProfile, workspace_location_id: "folder-1" },
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: { _meta: { parameterizedModelPicker: true } } } },
        { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: REMOTE_CWD_PLACEHOLDER, mcpServers: [] } },
      ],
    );
    expect(plainRun.complete).toMatchObject({ exit_code: 0 });
    expect(plainRun.responses.find((r) => r.id === 2)).toMatchObject({ error: { code: -32600 } });

    // 3. Authorized isolated execution worktree + container profile: real Host grants --trust,
    //    allowing launch, switch to gpt-5.2, and resume on the same isolated worktree.
    const containerProfile = {
      profile_key: "agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/conversation/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/acp_cursor/provider-1",
      env: {}, profile_env: { CURSOR_CONFIG_DIR: ".cursor", CURSOR_DATA_DIR: ".cursor" }, files: [],
      credential_source: "provider_lease" as const, login_link: null,
    };
    const isoRef = { id: randomUUID(), generation: 1 };
    const workspace = { kind: "location", workspace_location_id: "folder-1", execution_workspace: isoRef };

    // Launch + switch to gpt-5.2
    const switchRun = await runAcpLaunch(
      { run_id: "run-iso-1", runtime_key: "acp_cursor", provider_binding: containerProfile, workspace },
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: { _meta: { parameterizedModelPicker: true } } } },
        { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: REMOTE_CWD_PLACEHOLDER, mcpServers: [] } },
        { jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: { sessionId: "cur-session-1", configId: "model", value: "gpt-5.2" } },
        { jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: "cur-session-1", prompt: [{ type: "text", text: "hi" }] } },
      ],
    );
    expect(switchRun.complete).toMatchObject({ exit_code: 0, error: null });
    expect(switchRun.responses.find((r) => r.id === 3)).toMatchObject({
      result: { configOptions: [expect.objectContaining({ id: "model", currentValue: "gpt-5.2" })] },
    });
    expect(switchRun.responses).toContainEqual(expect.objectContaining({
      method: "session/update",
      params: expect.objectContaining({ update: expect.objectContaining({ content: { type: "text", text: "ok:gpt-5.2" } }) }),
    }));

    // Resume on same isolated worktree and switch back to default
    const resumeRun = await runAcpLaunch(
      { run_id: "run-iso-2", runtime_key: "acp_cursor", provider_binding: containerProfile, workspace },
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: { _meta: { parameterizedModelPicker: true } } } },
        { jsonrpc: "2.0", id: 2, method: "session/load", params: { sessionId: "cur-session-1", cwd: REMOTE_CWD_PLACEHOLDER, mcpServers: [] } },
        { jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: { sessionId: "cur-session-1", configId: "model", value: "default" } },
        { jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: "cur-session-1", prompt: [{ type: "text", text: "back to default" }] } },
      ],
    );
    expect(resumeRun.complete).toMatchObject({ exit_code: 0 });
    expect(resumeRun.responses.find((r) => r.id === 2)).toMatchObject({
      result: { configOptions: [expect.objectContaining({ id: "model", currentValue: "gpt-5.2" })] },
    });
    expect(resumeRun.responses.find((r) => r.id === 3)).toMatchObject({
      result: { configOptions: [expect.objectContaining({ id: "model", currentValue: "default" })] },
    });
    expect(resumeRun.responses).toContainEqual(expect.objectContaining({
      method: "session/update",
      params: expect.objectContaining({ update: expect.objectContaining({ content: { type: "text", text: "ok:default" } }) }),
    }));
  }, 20_000);
});
