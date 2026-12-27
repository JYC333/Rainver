import { RunToolChannel } from "../src/runToolChannel.js";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect } from "node:net";
import { pathToFileURL } from "node:url";
import { prepareAntigravityProfile } from "../src/antigravity.js";
import { saveConfig } from "../src/config.js";
import { startEgressProxy } from "../src/egressProxy.js";
import { existsSync } from "node:fs";
import {
  handleLaunch,
  handleStdin,
  handleStdinClose,
  handleTerminate,
  launchLeasePlan,
  launchMayWrite,
  managedToolTreeForLaunch,
  REMOTE_CWD_PLACEHOLDER,
  resolveAcpEntrypoint,
  resolveAcpLaunch,
  resolveInputResourcePaths,
  runDirForTests,
  setEgressProxy,
  substituteAcpInput,
} from "../src/execution.js";
import { acquireLocationLeases, isLeaseBusy, releaseLocationLeases } from "../src/locationLease.js";

let configDir: string;
let workspaceDir: string;
let attachedWorkspaceDir: string;

describe("Antigravity skill isolation", () => {
  it("discovers delivered skills through the official profile manifest outside the project", async () => {
    const state = join(workspaceDir, "profile", ".gemini");
    expect(await prepareAntigravityProfile(state, "/run/rainver/skills")).toEqual(["--gemini-dir", state]);
    expect(JSON.parse(await readFile(join(state, "config", "skills.json"), "utf8")))
      .toEqual({ entries: [{ path: "/run/rainver/skills" }] });
    expect(existsSync(join(workspaceDir, ".agents"))).toBe(false);
    await prepareAntigravityProfile(state);
    expect(JSON.parse(await readFile(join(state, "config", "skills.json"), "utf8"))).toEqual({ entries: [] });
  });

  it("refuses a missing or relative profile instead of writing into the project", async () => {
    await expect(prepareAntigravityProfile(undefined)).rejects.toThrow();
    await expect(prepareAntigravityProfile("relative")).rejects.toThrow();
  });
});

beforeEach(async () => {
  process.env.RAINVER_HOST_BWRAP="/nonexistent/rainver-test-bwrap";
  configDir = await mkdtemp(join(tmpdir(), "rainver-host-exec-config-"));
  workspaceDir = await mkdtemp(join(tmpdir(), "rainver-host-exec-workspace-"));
  attachedWorkspaceDir = await mkdtemp(join(tmpdir(), "rainver-host-exec-attached-"));
  process.env.RAINVER_HOST_CONFIG_DIR = configDir;
  // A default upload acknowledgement for process tests. Cases testing HTTP
  // behavior use a real loopback fixture on a different port.
  const fetchWithoutFixture = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (typeof input === "string" && input.startsWith("http://127.0.0.1:1/")) {
      return Promise.resolve(new Response("{}"));
    }
    return fetchWithoutFixture(input, init);
  });
  await saveConfig({
    server_url: "http://127.0.0.1:1",
    host_id: "host-1",
    trust: "trusted",
    token: "secret-token",
    workspaces: { "folder-1": workspaceDir, "location-attached": attachedWorkspaceDir },
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.RAINVER_HOST_BWRAP;
  delete process.env.RAINVER_HOST_CONFIG_DIR;
  delete process.env.RAINVER_HOST_WORKSPACES_ROOT;
  await rm(configDir, { recursive: true, force: true });
  await rm(workspaceDir, { recursive: true, force: true });
  await rm(attachedWorkspaceDir, { recursive: true, force: true });
});

/** Everything the run wrote to stdout, as the daemon streamed it back. */
function frames(send: (frame: Record<string, unknown>) => void): string[] {
  const collected = (send as unknown as { collected?: Record<string, unknown>[] }).collected ?? [];
  return collected.filter((f) => f.type === "output").map((f) => String(f.chunk));
}

function collectSend() {
  const frames: Record<string, unknown>[] = [];
  const send = (frame: Record<string, unknown>) => frames.push(frame);
  (send as unknown as { collected: Record<string, unknown>[] }).collected = frames;
  const complete = () => new Promise<Record<string, unknown>>((resolve) => {
    const check = () => {
      const found = frames.find((f) => f.type === "complete");
      if (found) resolve(found);
      else setTimeout(check, 10);
    };
    check();
  });
  return { frames, send, complete };
}

const AGENT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONV = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("handleLaunch", () => {
  it('refuses a second physical launch of one Run until the original process exits', async () => {
    const first = collectSend(), duplicate = collectSend();
    try {
      await handleLaunch({ run_id: 'same-run', launch_id: 'first', workspace_location_id: 'folder-1', argv: ['node', '-e', 'setInterval(() => {}, 1000)'] }, first.send, () => {});
      await waitFor(() => frameIndex(first.frames, 'launched') >= 0);
      await handleLaunch({ run_id: 'same-run', launch_id: 'second', workspace_location_id: 'folder-1', argv: ['true'] }, duplicate.send, () => {});
      expect(await duplicate.complete()).toMatchObject({ launch_id: 'second', error: expect.stringContaining('run_previous_launch_active') });
      expect(frameIndex(duplicate.frames, 'waiting_for_workspace')).toBe(-1);
      expect(frameIndex(first.frames, 'complete')).toBe(-1);
      await handleLaunch({ run_id: 'same-run', launch_id: 'first', workspace_location_id: 'folder-1', argv: ['true'] }, duplicate.send, () => {});
      expect(duplicate.frames).toHaveLength(1);
    } finally { handleTerminate({ run_id: 'same-run', launch_id: 'first', force: true }); await first.complete(); }
    const resumed = collectSend();
    await handleLaunch({ run_id: 'same-run', launch_id: 'after-exit', workspace_location_id: 'folder-1', argv: ['true'] }, resumed.send, () => {});
    expect((await resumed.complete()).exit_code).toBe(0);
  });

  it('does not enqueue a second execution behind its own queued launch', async () => {
    const held = 'outside-writer', runId = 'same-queued-run';
    await acquireLocationLeases(['folder-1'], { runId: held, launchId: held }, () => {});
    const first = collectSend(), duplicate = collectSend();
    const preparation = handleLaunch({ run_id: runId, launch_id: 'queued-first', workspace_location_id: 'folder-1', argv: ['true'] }, first.send, () => {});
    try {
      await waitFor(() => frameIndex(first.frames, 'waiting_for_workspace') >= 0);
      await handleLaunch({ run_id: runId, launch_id: 'queued-second', workspace_location_id: 'folder-1', argv: ['true'] }, duplicate.send, () => {});
      expect(await duplicate.complete()).toMatchObject({ error: expect.stringContaining('run_previous_launch_active') });
      expect(frameIndex(duplicate.frames, 'waiting_for_workspace')).toBe(-1);
    } finally { releaseLocationLeases(['folder-1'], held); await preparation; await first.complete(); }
  });

  it("waits for an exited attempt's cleanup instead of confirming it absent mid-upload", async () => {
    let uploading!: () => void;
    const uploadStarted = new Promise<void>(resolve => { uploading = resolve; });
    let releaseUpload!: () => void;
    let released = false;
    const server = createServer((_request, response) => {
      if (released) { response.end("{}"); return; }
      releaseUpload = () => { released = true; response.end("{}"); };
      uploading();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    await saveConfig({ server_url: `http://127.0.0.1:${address.port}`, host_id: "host-1", trust: "trusted",
      token: "secret-token", workspaces: { "folder-1": workspaceDir } });
    const current = collectSend();
    try {
      await handleLaunch({ run_id: "finishing", launch_id: "finishing-1", workspace_location_id: "folder-1", argv: ["true"] }, current.send, () => {});
      await uploadStarted;
      const duplicate = collectSend();
      await handleLaunch({ run_id: 'finishing', launch_id: 'finishing-2', workspace_location_id: 'folder-1', argv: ['true'] }, duplicate.send, () => {});
      expect(await duplicate.complete()).toMatchObject({ error: expect.stringContaining('run_previous_launch_active') });
      const acknowledgement = collectSend();
      handleTerminate({ run_id: "finishing", launch_id: "finishing-1", force: true }, () => {}, acknowledgement.send);
      expect(acknowledgement.frames).toEqual([]);
      releaseUpload();
      expect(await current.complete()).toMatchObject({ launch_id: "finishing-1", exit_code: 0 });
    } finally {
      releaseUpload?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("confirms an absent exact attempt without terminating a newer attempt of the same Run", async () => {
    const current = collectSend();
    await handleLaunch({ run_id: "recovered", launch_id: "new", workspace_location_id: "folder-1",
      argv: ["node", "-e", "setInterval(() => {}, 1000)"] }, current.send, () => {});
    await waitFor(() => frameIndex(current.frames, "launched") >= 0);
    const stopped = collectSend();
    handleTerminate({ run_id: "recovered", launch_id: "absent-old", force: true }, () => {}, stopped.send);
    expect(await stopped.complete()).toMatchObject({ run_id: "recovered", launch_id: "absent-old", exit_code: 1 });
    expect(frameIndex(current.frames, "complete")).toBe(-1);
    handleTerminate({ run_id: "recovered", launch_id: "new", force: true }, () => {}, stopped.send);
    expect(stopped.frames).toHaveLength(1);
    expect((await current.complete()).exit_code).not.toBe(0);
    // A subsequent writer can take the Location after the stopped attempt.
    const next = collectSend();
    await handleLaunch({ run_id: "after-recovery", launch_id: "after-recovery-1", workspace_location_id: "folder-1", argv: ["true"] }, next.send, () => {});
    expect((await next.complete()).exit_code).toBe(0);
  });

  it("resolves authorized logical input resources and rejects traversal or ungranted Locations", () => {
    expect(resolveInputResourcePaths([
      {
        input_id: "part-1",
        workspace_location_id: "location-attached",
        relative_path: "docs/README.md",
        name: "README.md",
        media_type: "text/markdown",
        size_bytes: 10,
      },
    ], { "location-attached": attachedWorkspaceDir }, new Set(["location-attached"]))).toEqual({
      "part-1": join(attachedWorkspaceDir, "docs/README.md"),
    });
    expect(() => resolveInputResourcePaths([
      {
        input_id: "part-2",
        workspace_location_id: "location-attached",
        relative_path: "../outside.txt",
        name: "outside.txt",
        media_type: "text/plain",
        size_bytes: 7,
      },
    ], { "location-attached": attachedWorkspaceDir }, new Set(["location-attached"]))).toThrow(/escapes/);
    expect(() => resolveInputResourcePaths([
      {
        input_id: "part-3",
        workspace_location_id: "location-other",
        relative_path: "file.txt",
        name: "file.txt",
        media_type: "text/plain",
        size_bytes: 7,
      },
    ], { "location-other": attachedWorkspaceDir }, new Set())).toThrow(/access set/);
    expect(resolveInputResourcePaths([
      {
        input_id: "part-4",
        workspace_location_id: "location-builtin",
        workspace_relative_path: ".",
        relative_path: "docs/README.md",
        name: "README.md",
        media_type: "text/markdown",
        size_bytes: 10,
      },
    ], {}, new Set(["location-builtin"]), workspaceDir)).toEqual({
      "part-4": join(workspaceDir, "docs/README.md"),
    });
    expect(() => resolveInputResourcePaths([
      {
        input_id: "part-5",
        workspace_location_id: "location-builtin",
        workspace_relative_path: "../outside",
        relative_path: "file.txt",
        name: "file.txt",
        media_type: "text/plain",
        size_bytes: 7,
      },
    ], {}, new Set(["location-builtin"]), workspaceDir)).toThrow(/shared workspace root/);
  });

  it("gives an input in a mounted Location below the mount, once it is known to be in the directory there", async () => {
    const directory = await realpath(attachedWorkspaceDir), path = join(workspaceDir, "not-here");
    await mkdir(join(directory, "sub"));
    await writeFile(join(directory, "sub", "in"), "");
    await symlink(join(directory, "sub"), join(directory, "alias"));
    await symlink(workspaceDir, join(directory, "out"));
    const resolved = (relative_path: string) => resolveInputResourcePaths([
      { input_id: "part", workspace_location_id: "mounted", relative_path, name: "in", media_type: "text/plain", size_bytes: 0 },
    ], { mounted: { path, directory } }, new Set(["mounted"])).part;
    expect(["sub/in", "alias/in", "sub/missing", "."].map(resolved)).toEqual([join(path, "sub/in"), join(path, "sub/in"), join(path, "sub/missing"), path]);
    for (const outside of ["../in", "out", path]) expect(() => resolved(outside)).toThrow(/escapes/);
  });

  it("rewrites only server-issued resource links in structured JSON", () => {
    const input = JSON.stringify({
      prompt: [
        { type: "resource_link", uri: "rainver:conversation-input:part-1", name: "README.md" },
        { type: "text", text: "rainver:conversation-input:part-1 must stay text" },
      ],
    }) + "\n";
    const output = substituteAcpInput(input, {}, { "part-1": join(attachedWorkspaceDir, "README.md") });
    expect(JSON.parse(output).prompt[0].uri).toBe(pathToFileURL(join(attachedWorkspaceDir, "README.md")).href);
    expect(JSON.parse(output).prompt[1].text).toContain("rainver:conversation-input:part-1");
    expect(substituteAcpInput("not JSON", {}, { "part-1": "/tmp/file" })).toBe("not JSON");
  });

  it("replaces the ACP cwd field without mutating an attached snapshot", () => {
    const input = JSON.stringify({
      params: {
        cwd: REMOTE_CWD_PLACEHOLDER,
        prompt: [
          { type: "resource_link", uri: "rainver:conversation-input:part-1", name: "README.md" },
          { type: "text", text: `body ${REMOTE_CWD_PLACEHOLDER}` },
        ],
      },
    }) + "\n";
    const output = JSON.parse(substituteAcpInput(input, { [REMOTE_CWD_PLACEHOLDER]: workspaceDir }, {
      "part-1": join(workspaceDir, "README.md"),
    }));
    expect(output.params.cwd).toBe(workspaceDir);
    expect(output.params.prompt[0].uri).toBe(pathToFileURL(join(workspaceDir, "README.md")).href);
    expect(output.params.prompt[1].text).toBe(`body ${REMOTE_CWD_PLACEHOLDER}`);
  });

  it("resolves only authorized Skill resource links and leaves identical user text untouched", () => {
    const uri = "rainver:skill-root/package-1/SKILL.md";
    const target = join(workspaceDir, "skills/package-1/SKILL.md");
    const input = JSON.stringify({ method: "session/prompt", params: { prompt: [
      { type: "resource_link", uri, name: "skill" }, { type: "text", text: uri },
      { type: "resource_link", uri: "rainver:skill-root/other/SKILL.md", name: "other" },
    ] } });
    const output = JSON.parse(substituteAcpInput(input, { "rainver:skill-root": join(workspaceDir, "skills") }, { [uri]: target }));
    expect(output.params.prompt[0].uri).toBe(pathToFileURL(target).href);
    expect(output.params.prompt[1].text).toBe(uri);
    expect(output.params.prompt[2].uri).toBe("rainver:skill-root/other/SKILL.md");
    const session = JSON.parse(substituteAcpInput(JSON.stringify({ method: "session/new", params: { additionalDirectories: [] } }),
      { "rainver:skill-root": join(workspaceDir, "skills") }, {}));
    expect(session.params.additionalDirectories).toEqual([join(workspaceDir, "skills")]);
  });

  it("streams stdout as output frames and reports a clean exit", async () => {
    const { frames, send, complete } = collectSend();
    await handleLaunch(
      {
        run_id: "run-1",
        launch_id: "launch-1",workspace_location_id: "folder-1",
        argv: ["sh", "-c", "printf 'hello from the run\\n'"],
      },
      send,
      () => {},
    );
    const done = await complete();
    expect(done).toMatchObject({ type: "complete", run_id: "run-1", exit_code: 0, timed_out: false, error: null });
    const output = frames.filter((f) => f.type === "output").map((f) => f.chunk).join("");
    expect(output).toContain("hello from the run");
  });

  it("reports the same timezone used by the CLI for vendor-local reset clocks", async () => {
    const { frames, send, complete } = collectSend();
    await handleLaunch({
      run_id: "run-timezone", launch_id: "launch-timezone", workspace_location_id: "folder-1",
      argv: [process.execPath, "-e", "process.stdout.write(Intl.DateTimeFormat().resolvedOptions().timeZone)"],
    }, send, () => {});
    const done = await complete();
    const output = frames.filter(frame => frame.type === "output").map(frame => frame.chunk).join("");
    expect(done.exit_code).toBe(0);
    expect(done.time_zone).toBe(output);
    expect(output).not.toBe("");
  });

  it("reports a non-zero exit with a stderr tail", async () => {
    const { complete, send } = collectSend();
    await handleLaunch(
      {
        run_id: "run-2",
        launch_id: "launch-2",workspace_location_id: "folder-1",
        argv: ["sh", "-c", "printf 'boom\\n' >&2; exit 3"],
      },
      send,
      () => {},
    );
    const done = await complete();
    expect(done.exit_code).toBe(3);
    expect(done.timed_out).toBe(false);
    expect(String(done.error)).toContain("boom");
  });

  it("streams stderr as live stderr frames, not only the complete frame's tail", async () => {
    const { frames, send, complete } = collectSend();
    await handleLaunch(
      {
        run_id: "run-2b",
        launch_id: "launch-3",workspace_location_id: "folder-1",
        argv: ["sh", "-c", "printf 'first line\\n' >&2; printf 'second line\\n' >&2; exit 1"],
      },
      send,
      () => {},
    );
    await complete();
    const stderrChunks = frames.filter((f) => f.type === "stderr");
    expect(stderrChunks.length).toBeGreaterThan(0);
    expect(stderrChunks.every((f) => f.run_id === "run-2b")).toBe(true);
    const joined = stderrChunks.map((f) => f.chunk).join("");
    expect(joined).toContain("first line");
    expect(joined).toContain("second line");
  });

  it("completes immediately with an error for an unregistered workspace, without spawning anything", async () => {
    const { complete, send } = collectSend();
    await handleLaunch(
      { run_id: "run-3", launch_id: "launch-4",workspace_location_id: "unknown-folder", argv: ["node", "-e", "1"] },
      send,
      () => {},
    );
    const done = await complete();
    expect(done).toMatchObject({ type: "complete", run_id: "run-3", exit_code: 1, timed_out: false });
    expect(String(done.error)).toMatch(/no local path registered/);
  });

  it("runs without a Location in a private Run-scoped working directory", async () => {
    const { frames, send, complete } = collectSend();
    await handleLaunch(
      { run_id: "run-no-location", launch_id: "launch-no-location", argv: ["/bin/pwd"] },
      send,
      () => {},
    );
    const done = await complete();
    expect(done).toMatchObject({ exit_code: 0, error: null });
    expect(frames.filter((frame) => frame.type === "output").map((frame) => frame.chunk).join("").trim())
      .toBe(join(runDirForTests("run-no-location"), "workspace"));
    // The normal completion cleanup owns this transient directory.
    expect(existsSync(runDirForTests("run-no-location"))).toBe(false);
  });

  it("writes provided stdin to the child process", async () => {
    const { complete, send, frames } = collectSend();
    await handleLaunch(
      {
        run_id: "run-4",
        launch_id: "launch-5",workspace_location_id: "folder-1",
        argv: ["sh", "-c", "printf 'echo:%s' \"$(cat)\""],
        stdin: "ping",
      },
      send,
      () => {},
    );
    await complete();
    const output = frames.filter((f) => f.type === "output").map((f) => f.chunk).join("");
    expect(output).toContain("echo:ping");
  });

  it("ignores legacy whole-run timeout and allows the process to finish", async () => {
    const { complete, send } = collectSend();
    await handleLaunch(
      {
        run_id: "run-5",
        launch_id: "launch-6",workspace_location_id: "folder-1",
        argv: ["node", "-e", "setTimeout(() => process.exit(0), 200)"],
        timeout_seconds: 0.001,
      },
      send,
      () => {},
    );
    const done = await complete();
    expect(done.timed_out).toBe(false);
    expect(done.exit_code).toBe(0);
  });

  it("keeps stdin open across multiple stdin frames when keep_stdin_open is set", async () => {
    const { frames, send, complete } = collectSend();
    await handleLaunch(
      {
        run_id: "run-7",
        launch_id: "launch-7",workspace_location_id: "folder-1",
        argv: ["sh", "-c", "cat"],
        keep_stdin_open: true,
      },
      send,
      () => {},
    );
    handleStdin({ run_id: "run-7",value: "first " });
    handleStdin({ run_id: "run-7",value: "second" });
    handleStdinClose({ run_id: "run-7" });
    const done = await complete();
    expect(done).toMatchObject({ type: "complete", run_id: "run-7", exit_code: 0 });
    const output = frames.filter((f) => f.type === "output").map((f) => f.chunk).join("");
    expect(output).toBe("first second");
  });

  it("survives a stdin frame written to an agent that closed its input", async () => {
    const { send, complete } = collectSend();
    const lines: string[] = [];
    await handleLaunch(
      {
        run_id: "run-closed-stdin",
        launch_id: "launch-closed-stdin", workspace_location_id: "folder-1",
        // Closes its end of the pipe and stays alive, so the write fails with
        // EPIPE on the stream rather than finding the process gone.
        argv: ["sh", "-c", "exec 0<&-; sleep 0.3"],
        keep_stdin_open: true,
      },
      send,
      (line) => lines.push(line),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    handleStdin({ run_id: "run-closed-stdin", value: "x".repeat(256 * 1024) });
    expect(await complete()).toMatchObject({ run_id: "run-closed-stdin", exit_code: 0 });
    expect(lines.some((line) => line.includes("stdin write failed"))).toBe(true);
  });

  it("keeps a character split across output chunks whole", async () => {
    const { frames, send, complete } = collectSend();
    await handleLaunch(
      {
        run_id: "run-split-utf8",
        launch_id: "launch-split-utf8", workspace_location_id: "folder-1",
        argv: [process.execPath, "-e", "process.stdout.write(Buffer.from([0xe4])); setTimeout(() => process.stdout.write(Buffer.from([0xb8, 0xad])), 100);"],
      },
      send,
      () => {},
    );
    await complete();
    const output = frames.filter((f) => f.type === "output").map((f) => f.chunk).join("");
    expect(output).toBe("中");
  });

  it("substitutes the ACP remote-cwd placeholder with the run's real workspace path on both launch and stdin frames", async () => {
    const { frames, send, complete } = collectSend();
    const line = `{"cwd":"${REMOTE_CWD_PLACEHOLDER}"}\n`;
    await handleLaunch(
      {
        run_id: "run-8",
        launch_id: "launch-10",workspace_location_id: "folder-1",
        argv: ["sh", "-c", "cat"],
        keep_stdin_open: true,
        stdin: line,
      },
      send,
      () => {},
    );
    handleStdin({ run_id: "run-8",value: line });
    handleStdinClose({ run_id: "run-8" });
    await complete();
    const output = frames.filter((f) => f.type === "output").map((f) => f.chunk).join("");
    const expectedLine = `{"cwd":"${workspaceDir}"}\n`;
    expect(output).toBe(expectedLine + expectedLine);
  });

  it("substitutes the ACP remote-cwd placeholder in argv tokens before spawning", async () => {
    const { frames, send, complete } = collectSend();
    await handleLaunch(
      {
        run_id: "run-9",
        launch_id: "launch-12",workspace_location_id: "folder-1",
        argv: ["sh", "-c", `printf '%s' "${REMOTE_CWD_PLACEHOLDER}"`],
      },
      send,
      () => {},
    );
    const done = await complete();
    expect(done).toMatchObject({ type: "complete", run_id: "run-9", exit_code: 0 });
    const output = frames.filter((f) => f.type === "output").map((f) => f.chunk).join("");
    expect(output).toBe(workspaceDir);
  });

  it("resolves authorized attached workspace locations locally and exposes only the explicit access grant", async () => {
    const { frames, send, complete } = collectSend();
    await handleLaunch(
      {
        run_id: "run-attached",
        launch_id: "launch-13",workspace_location_id: "folder-1",
        workspace_access: [{ workspace_location_id: "location-attached", access_mode: "write" }],
        argv: ["sh", "-c", "printf '%s' \"$RAINVER_WORKSPACE_ACCESS\""],
      },
      send,
      () => {},
    );
    const done = await complete();
    expect(done.exit_code).toBe(0);
    const output = frames.filter((f) => f.type === "output").map((f) => f.chunk).join("");
    expect(JSON.parse(output)).toEqual([{
      workspace_location_id: "location-attached",
      access_mode: "write",
      path: attachedWorkspaceDir,
    }]);
  });

  it("fails closed when an attached built-in location escapes the shared root", async () => {
    process.env.RAINVER_HOST_WORKSPACES_ROOT = workspaceDir;
    const { send, complete } = collectSend();
    await handleLaunch(
      {
        run_id: "run-attached-traversal",
        launch_id: "launch-13b",
        workspace_location_id: "folder-1",
        workspace_access: [{
          workspace_location_id: "location-builtin",
          workspace_relative_path: "../outside",
          access_mode: "write",
        }],
        argv: ["sh", "-c", "echo should-not-run"],
      },
      send,
      () => {},
    );
    const done = await complete();
    expect(done.exit_code).toBe(1);
    expect(String(done.error)).toContain("shared workspace root");
  });

  it("fails closed when an authorized attached location is not registered on this host", async () => {
    const { send, complete } = collectSend();
    await handleLaunch(
      {
        run_id: "run-attached-missing",
        launch_id: "launch-14",workspace_location_id: "folder-1",
        workspace_access: [{ workspace_location_id: "location-missing", access_mode: "write" }],
        argv: ["sh", "-c", "echo should-not-run"],
      },
      send,
      () => {},
    );
    const done = await complete();
    expect(done.exit_code).toBe(1);
    expect(String(done.error)).toContain("attached workspace");
  });

  it("ignores a stdin frame for a run that is not active", () => {
    expect(() => handleStdin({ run_id: "no-such-run",value: "ignored" })).not.toThrow();
  });

  it("ignores a stdin_close frame for a run that is not active", () => {
    expect(() => handleStdinClose({ run_id: "no-such-run" })).not.toThrow();
  });

  it("cleans up Cursor after EOF only for the active launch", async () => {
    const { frames, send, complete } = collectSend();
    const run_id = "cursor-waiting-after-eof";
    const launch_id = "cursor-launch";
    try {
      await handleLaunch({
        run_id, launch_id, workspace_location_id: "folder-1",
        runtime_key: "acp_cursor", keep_stdin_open: true,
        argv: ["sh", "-c", `
          echo ready
          if read -r line; then echo 'input accepted'; fi
          cat >/dev/null
          echo eof
          exec sleep 60
        `],
      }, send, () => {});
      const stdout = () => frames.filter((f) => f.type === "output").map((f) => f.chunk).join("");
      await vi.waitUntil(() => stdout().includes("ready"));
      handleStdinClose({ run_id, launch_id: "stale-launch" });
      handleStdin({ run_id, value: "still active\n" });
      await vi.waitUntil(() => stdout().includes("input accepted"));
      expect(frames.some((f) => f.type === "complete")).toBe(false);

      handleStdinClose({ run_id, launch_id });
      expect(await complete()).toMatchObject({
        run_id, launch_id, exit_code: 1, timed_out: false, error: null, eof_reaped: true,
      });
      expect(stdout()).toContain("eof");
    } finally {
      handleTerminate({ run_id, launch_id, force: true });
    }
  }, 15_000);

  it("preserves Cursor's own exit status after EOF", async () => {
    const { send, complete } = collectSend();
    const run_id = "cursor-natural-exit";
    const launch_id = "cursor-natural-launch";
    await handleLaunch({
      run_id, launch_id, workspace_location_id: "folder-1",
      runtime_key: "acp_cursor", keep_stdin_open: true,
      argv: [process.execPath, "-e", `process.stdin.on("end", () => process.exit(7)); process.stdin.resume();`],
    }, send, () => {});
    handleStdinClose({ run_id, launch_id });
    const done = await complete();
    expect(done.exit_code).toBe(7);
    expect(done).not.toHaveProperty("eof_reaped");
  });

  it("preserves an explicit Cursor stop while EOF cleanup is pending", async () => {
    const { send, complete } = collectSend();
    const run_id = "cursor-stop-after-eof";
    const launch_id = "cursor-stop-launch";
    await handleLaunch({
      run_id, launch_id, workspace_location_id: "folder-1",
      runtime_key: "acp_cursor", keep_stdin_open: true, argv: ["sleep", "60"],
    }, send, () => {});
    handleStdinClose({ run_id, launch_id });
    handleTerminate({ run_id, launch_id, force: true });
    const done = await complete();
    expect(done.exit_code).toBe(1);
    expect(done).not.toHaveProperty("eof_reaped");
  });

  it("terminates a running process on request", async () => {
    const { complete, send } = collectSend();
    const launched = handleLaunch(
      {
        run_id: "run-6",
        launch_id: "launch-16",workspace_location_id: "folder-1",
        argv: ["node", "-e", "setTimeout(() => {}, 60000)"],
      },
      send,
      () => {},
    );
    await launched;
    handleTerminate({ run_id: "run-6",force: true });
    const done = await complete();
    expect(done.exit_code).not.toBe(0);
  });

  it("resolves codex_cli's ACP adapter to this daemon's own installed, on-disk entrypoint", () => {
    const entrypoint = resolveAcpEntrypoint("codex-acp");
    expect(entrypoint).not.toBeNull();
    expect(existsSync(entrypoint!)).toBe(true);
  });

  it("resolves Claude's bundled ACP adapter to this daemon's own entrypoint", () => {
    const entrypoint = resolveAcpEntrypoint("claude-agent-acp");
    expect(entrypoint).not.toBeNull();
    expect(existsSync(entrypoint!)).toBe(true);
  });

  it("resolves an ACP launch the same way for a job and for the options probe: vendor CLI as named, bundled adapter through node", () => {
    // A vendor CLI that speaks ACP itself (opencode) is spawned as the spec
    // renders it — nothing in this daemon needs to know it exists.
    expect(resolveAcpLaunch("opencode", ["acp"])).toEqual({
      command: "opencode",
      args: ["acp"],
      env: {},
    });
    const codex = resolveAcpLaunch("codex-acp", []);
    expect(codex.command).toBe(process.execPath);
    expect(codex.args).toEqual([resolveAcpEntrypoint("codex-acp")]);
    expect(codex.env).toEqual({ CODEX_PATH: "codex", NO_BROWSER: "1" });
    const claude = resolveAcpLaunch("claude-agent-acp", []);
    expect(claude.args).toEqual([resolveAcpEntrypoint("claude-agent-acp")]);
    expect(claude.env).toEqual({ CLAUDE_CODE_EXECUTABLE: "claude" });
  });

  it("derives a managed strict launch's executable bind from its versioned tree, not its separate login HOME", () => {
    expect(managedToolTreeForLaunch("codex_cli", "managed:1.11.0")).toBe(join(configDir, "tools", "codex_cli", "1.11.0"));
    expect(managedToolTreeForLaunch("codex_cli", "own")).toBeNull();
  });

  it("spawns codex_cli's pinned codex-acp dependency through node rather than a PATH lookup, without setting CODEX_PATH for other adapters", async () => {
    const { frames, send } = collectSend();
    const launched = handleLaunch(
      {
        run_id: "run-7",
        launch_id: "launch-18",workspace_location_id: "folder-1",
        argv: ["codex-acp"],
      },
      send,
      () => {},
    );
    await launched;
    // A bare "codex-acp" is not on PATH anywhere — reaching "launched" (not
    // an immediate "complete" with an error) proves the daemon resolved and
    // spawned its own bundled adapter through `node`, not a PATH lookup of
    // the literal command name.
    expect(frames.some((f) => f.type === "launched")).toBe(true);
    expect(frames.some((f) => f.type === "complete")).toBe(false);
    handleTerminate({ run_id: "run-7",force: true });

    const other = collectSend();
    await handleLaunch(
      {
        run_id: "run-8",
        launch_id: "launch-20",workspace_location_id: "folder-1",
        argv: ["sh", "-c", "printf '%s' \"${CODEX_PATH-unset}\""],
      },
      other.send,
      () => {},
    );
    await other.complete();
    const output = other.frames.filter((f) => f.type === "output").map((f) => f.chunk).join("");
    expect(output).toBe("unset");
  });
});

describe("handleLaunch with a provider binding", () => {
  // The frame arrives, and the child either runs against the backend the
  // control plane chose or against this machine's own login. Only the spawned
  // environment can tell them apart.
  it("runs the child against the injected backend and none of this machine's", async () => {
    const { frames, send, complete } = collectSend();
    process.env.ANTHROPIC_API_KEY = "sk-this-machine";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "machine-oauth";
    process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = "/machine-private-login";
    try {
      await handleLaunch(
        {
          run_id: "run-bound",
          launch_id: "launch-21",workspace_location_id: "folder-1",
          argv: ["sh", "-c", "printf '%s|%s|%s|%s|%s\n' \"$ANTHROPIC_BASE_URL\" \"$ANTHROPIC_AUTH_TOKEN\" \"${ANTHROPIC_API_KEY:-none}\" \"${CLAUDE_CODE_OAUTH_TOKEN:-none}\" \"${CLAUDE_SECURESTORAGE_CONFIG_DIR:-none}\"; cat \"$CODEX_HOME/config.toml\""],
          provider_binding: {
            profile_key: "agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/location/cccccccc-cccc-4ccc-8ccc-cccccccccccc/codex_cli/provider-1",
            env: { ANTHROPIC_BASE_URL: "http://control-plane:8021/anthropic/l1", ANTHROPIC_AUTH_TOKEN: "lease-token" },
            profile_env: { HOME: ".", CODEX_HOME: ".codex" },
            files: [{ relative_path: ".codex/config.toml", contents: "catalog = \"{{RAINVER_RUN_PROFILE}}/x.json\"" }],
            credential_source: "provider_lease",
            login_link: null,
          },
        },
        send,
        () => {},
      );
      await complete();
      const output = frames.filter((f) => f.type === "output").map((f) => f.chunk).join("");
      expect(output).toContain("http://control-plane:8021/anthropic/l1|lease-token|none|none|none");
      // The placeholder is resolved against the real profile directory, which
      // is keyed by Agent × container × adapter × backend rather than by this
      // run — and never by adapter and provider alone. Two Agents on one
      // machine do not share a profile.
      expect(output).toMatch(
        new RegExp(`catalog = ".*/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/profiles/location/cccccccc-cccc-4ccc-8ccc-cccccccccccc/codex_cli/provider-1/x\\.json"`),
      );
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
    }
  });

  it("keeps a one-time Run's own profile inside its run directory and deletes it with the Run", async () => {
    // ADR 0033 §6: a private Gmail check has no conversation. Its profile is
    // the Run's alone, so the vendor session and anything the CLI remembered
    // leave with the Run directory and no later Run can resume or read them.
    const { frames, send, complete } = collectSend();
    await handleLaunch(
      {
        run_id: "run-check-1",
        launch_id: "launch-check-1",
        argv: ["sh", "-c", "printf '%s\n' \"$CLAUDE_CONFIG_DIR\"; mkdir -p \"$CLAUDE_CONFIG_DIR/projects\"; echo remembered > \"$CLAUDE_CONFIG_DIR/projects/session.jsonl\""],
        provider_binding: {
          profile_key: "agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/run/run-check-1/claude_code/provider-1",
          env: {}, profile_env: { CLAUDE_CONFIG_DIR: ".claude" }, files: [], credential_source: "provider_lease", login_link: null,
        },
      },
      send,
      () => {},
    );
    await complete();
    const output = frames.filter((f) => f.type === "output").map((f) => f.chunk).join("");
    expect(output.trim()).toBe(join(configDir, "runs", "run-check-1", "profile", "claude_code", "provider-1", ".claude"));
    expect(existsSync(join(configDir, "runs", "run-check-1"))).toBe(false);
    expect(existsSync(join(configDir, "agents", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "profiles", "run"))).toBe(false);
  });

  it("refuses a one-time Run profile that names another Run", async () => {
    const { frames, send, complete } = collectSend();
    await handleLaunch(
      {
        run_id: "run-check-2",
        launch_id: "launch-check-2",
        argv: ["true"],
        provider_binding: {
          profile_key: "agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/run/run-check-1/claude_code/provider-1",
          env: {}, profile_env: { CLAUDE_CONFIG_DIR: ".claude" }, files: [], credential_source: "provider_lease", login_link: null,
        },
      },
      send,
      () => {},
    );
    await complete();
    const done = frames.find((f) => f.type === "complete") as { exit_code?: number; error?: string } | undefined;
    expect(done?.exit_code).toBe(1);
    expect(done?.error).toContain("names another Run");
  });

  it("moves an own-login run's state root into its profile without taking the machine away from it", async () => {
    // Two rules meet here. A run on the
    // machine's own login must not inherit the machine's `HOME`. Its CLI
    // would then read `~/.claude` — one login, one session store and one pile
    // of vendor auto-memory shared by every Agent on the machine. And B67's closing
    // rule, which this must not break: such a run is "not affected", so the
    // machine's own environment — proxies, toolchains, the `~/.gitconfig` a
    // Task run commits with — is still there. Only the state root moves.
    const { frames, send, complete } = collectSend();
    const machineHome = process.env.HOME;
    process.env.RAINVER_TEST_TOOLCHAIN = "/opt/toolchain";
    process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = "/wrong-login-store";
    process.env.XDG_DATA_HOME = "/home/someone/.local/share";
    process.env.ANTHROPIC_API_KEY = "sk-this-machine";
    try {
      await handleLaunch(
        {
          run_id: "run-unbound",
          launch_id: "launch-22",workspace_location_id: "folder-1",
          argv: ["sh", "-c", "printf '%s|%s|%s|%s|%s|%s\n' \"$CLAUDE_CONFIG_DIR\" \"$HOME\" \"${RAINVER_TEST_TOOLCHAIN:-none}\" \"${XDG_DATA_HOME:-none}\" \"${ANTHROPIC_API_KEY:-none}\" \"$CLAUDE_SECURESTORAGE_CONFIG_DIR\""],
          provider_binding: {
            profile_key: "agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/conversation/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/claude_code/ambient",
            env: {},
            // The shape the server actually sends for this case: a state
            // root, and deliberately no `HOME`.
            profile_env: { CLAUDE_CONFIG_DIR: ".claude" },
            files: [],
            credential_source: "host_login",
            login_link: { home_subdir: ".claude", credential_file: ".credentials.json", shared_credential_env: "CLAUDE_SECURESTORAGE_CONFIG_DIR" },
          },
        },
        send,
        () => {},
      );
      await complete();
      const output = frames.filter((f) => f.type === "output").map((f) => f.chunk).join("");
      // The state root is the Agent's profile; `HOME` is still the machine's,
      // so `~/.gitconfig` and `~/.ssh/config` reach a Task run that commits;
      // the machine's toolchain survives; and the two that must not — a
      // variable that would move the state root back out, and a credential
      // that would bill an API account instead of the owner's subscription —
      // are gone.
      expect(output).toMatch(
        new RegExp(`/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/profiles/conversation/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/claude_code/ambient/\\.claude\\|${machineHome}\\|/opt/toolchain\\|none\\|none`),
      );
      expect(output.trim().endsWith(`|${join(machineHome!, ".claude")}`)).toBe(true);
    } finally {
      delete process.env.RAINVER_TEST_TOOLCHAIN;
      delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
      delete process.env.XDG_DATA_HOME;
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it("drops the machine's vendor keys for a runtime that keeps its own state root, and writes no profile", async () => {
    // A registry agent is logged in inside its managed tree and declares no
    // login spec, so its frame moves nothing and links nothing. What it still
    // must not inherit is a credential lying around on the machine — an agent
    // that read one would bill an API account instead of that login. Its
    // `HOME` and XDG roots are untouched, because that is where its login is.
    const { frames, send, complete } = collectSend();
    const machineHome = process.env.HOME;
    process.env.XDG_DATA_HOME = "/home/someone/.local/share";
    process.env.GEMINI_API_KEY = "gm-this-machine";
    const profileKey = "agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/conversation/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/acp_registry_agent/ambient";
    try {
      await handleLaunch(
        {
          run_id: "run-registry",
          launch_id: "launch-23",
          workspace_location_id: "folder-1",
          runtime_key: "acp_registry_agent",
          argv: ["sh", "-c", "printf '%s|%s|%s\n' \"$HOME\" \"${XDG_DATA_HOME:-none}\" \"${GEMINI_API_KEY:-none}\""],
          provider_binding: {
            profile_key: profileKey,
            env: {},
            profile_env: {},
            files: [],
            credential_source: "host_login",
            login_link: null,
          },
        },
        send,
        () => {},
      );
      await complete();
      const output = frames.filter((f) => f.type === "output").map((f) => f.chunk).join("");
      expect(output).toBe(`${machineHome}|/home/someone/.local/share|none\n`);
      expect(existsSync(join(configDir, "agents", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "profiles"))).toBe(false);
    } finally {
      delete process.env.XDG_DATA_HOME;
      delete process.env.GEMINI_API_KEY;
    }
  });

  it("fails the run rather than building a path out of a traversing profile key", async () => {
    // The key becomes a directory on a machine the daemon runs unsandboxed on.
    for (const profile_key of [
      "../../etc",
      "claude_code/../../etc",
      "one-segment",
      `agents/${AGENT}/conversation/${CONV}/claude_code/../../../../../etc`,
      `agents/${AGENT}/conversation/${CONV}/claude_code/.hidden`,
      `agents/${AGENT}/elsewhere/${CONV}/claude_code/ambient`,
      `notagents/${AGENT}/conversation/${CONV}/claude_code/ambient`,
      // The Agent and container segments become directory names on an
      // unsandboxed machine, so they must be identifiers the control plane
      // generated, not merely path-safe text.
      `agents/not-a-uuid/conversation/${CONV}/claude_code/ambient`,
      `agents/${AGENT}/conversation/not-a-uuid/claude_code/ambient`,
      "claude_code/provider-1",
      "a/b/c",
    ]) {
      const { frames, send, complete } = collectSend();
      await handleLaunch(
        {
          run_id: `run-${profile_key.replace(/[^a-z]/gi, "")}`,
          launch_id: "launch-profile",
          workspace_location_id: "folder-1",
          argv: ["sh", "-c", "echo should-not-run"],
          provider_binding: { profile_key, env: {}, profile_env: { HOME: "." }, files: [], credential_source: "provider_lease", login_link: null },
        },
        send,
        () => {},
      );
      await complete();
      const completion = frames.find((f) => f.type === "complete");
      expect(completion?.exit_code, profile_key).toBe(1);
      expect(String(completion?.error), profile_key).toMatch(/runtime profile key|UUID-like/);
      expect(frames.some((f) => f.type === "output"), profile_key).toBe(false);
    }
  });
});

describe("the work surface a dispatched run is given", () => {
  it("fails before invoking a tool-enabled runtime when the Host channel is unavailable", async () => {
    const { send, complete } = collectSend();
    await handleLaunch({ run_id: "unbound-tools", launch_id: "unbound-tools-launch", workspace_location_id: "folder-1", argv: ["true"],
      work_surface: { run_tool_token: "a".repeat(43), files: [], dir_env: {} },
    }, send, () => {});
    expect(await complete()).toMatchObject({ exit_code: 1, error: expect.stringContaining("Host tool channel is unavailable") });
  });

  it("admits only this launch's bridge into explicitly negotiated ACP directory fields", () => {
    for (const method of ["session/new", "session/resume", "session/load"]) {
      const input = { jsonrpc: "2.0", id: 2, method, params: { cwd: REMOTE_CWD_PLACEHOLDER, additionalDirectories: [], mcpServers: [] } };
      const translated = JSON.parse(substituteAcpInput(JSON.stringify(input), { [REMOTE_CWD_PLACEHOLDER]: workspaceDir }, {}, "/run/own-tools"));
      expect(translated.params).toMatchObject({ cwd: workspaceDir, additionalDirectories: ["/run/own-tools"], mcpServers: [] });
    }
    const prompt = JSON.stringify({ method: "session/prompt", params: { prompt: [{ type: "text", text: "additionalDirectories: []" }] } });
    expect(substituteAcpInput(prompt, {}, {}, "/run/own-tools")).toBe(prompt);
    const unsupported = JSON.stringify({ method: "session/new", params: { cwd: "/workspace" } });
    expect(substituteAcpInput(unsupported, {}, {}, "/run/own-tools")).toBe(unsupported);
  });

  it("writes the Skill, sets the environment, and hands the agent a runnable command", async () => {
    const { send, complete } = collectSend();

    await handleLaunch(
      {
        run_id: "run-surface-1",
        launch_id: "launch-23",workspace_location_id: "folder-1",
        // The child reports back what it was given, which is the whole
        // contract: an agent that cannot see these has no way to reach Rainver.
        argv: ["sh", "-c", 'printf "%s|%s|%s\\n" "$RAINVER_TOOL_TOKEN" "${RAINVER_TOOL_BRIDGE:+bridge}" "$RAINVER_SKILL_PATH"; cat "$RAINVER_SKILL_PATH"; "$RAINVER_CLI" --help 2>&1'],
        work_surface: {
          run_tool_token: "a".repeat(43),
          files: [{ relative_path: "rainver/SKILL.md", contents: "# Working for Rainver\n" }],
          dir_env: { RAINVER_SKILL_PATH: "rainver/SKILL.md" },
        },
      },
      send,
      () => {},
      new RunToolChannel(),
    );

    const done = await complete();
    expect(done.exit_code).toBe(0);
    const output = frames(send).join("");
    expect(output).toContain("|bridge|");
    expect(output).not.toContain("a".repeat(43));
    expect(output).toContain("# Working for Rainver");
  });

  it("materializes original Skill bytes and rejects a changed digest before launching", async () => {
    const bytes = Buffer.from([239, 187, 191, 13, 10, 0, 255, 128]);
    const surface = {
      dir_env: { RAINVER_SKILL_ROOT: "rainver/skills" },
      files: [{ relative_path: "rainver/skills/package/assets.bin", contents: bytes.toString("base64"), encoding: "base64" as const, content_hash: createHash("sha256").update(bytes).digest("hex") }],
    };
    const first = collectSend();
    await handleLaunch({ run_id: "original-bytes", launch_id: "original-bytes-launch", workspace_location_id: "folder-1", argv: ["sh", "-c", 'od -An -tx1 "$RAINVER_SKILL_ROOT/package/assets.bin"'], work_surface: surface }, first.send, () => {});
    expect((await first.complete()).exit_code).toBe(0);
    expect(frames(first.send).join("").trim()).toBe("ef bb bf 0d 0a 00 ff 80");
    const second = collectSend();
    await handleLaunch({ run_id: "changed-bytes", launch_id: "changed-bytes-launch", workspace_location_id: "folder-1", argv: ["sh", "-c", "echo should-not-run"], work_surface: { ...surface, files: [{ ...surface.files[0]!, content_hash: "0".repeat(64) }] } }, second.send, () => {});
    expect((await second.complete()).exit_code).toBe(1);
    expect(frames(second.send).join("")).not.toContain("should-not-run");
  });

  it("removes the run directory, and with it the Skill, once the run ends", async () => {
    const { send, complete } = collectSend();

    await handleLaunch(
      {
        run_id: "run-surface-2",
        launch_id: "launch-24",workspace_location_id: "folder-1",
        argv: ["sh", "-c", "true"],
        work_surface: {
          files: [{ relative_path: "rainver/SKILL.md", contents: "skill" }],
          dir_env: {},
        },
      },
      send,
      () => {},
    );
    await complete();

    expect(existsSync(join(configDir, "runs", "run-surface-2"))).toBe(false);
  });

  it("refuses a work-surface path that would escape the run directory", async () => {
    const { send, complete } = collectSend();

    await handleLaunch(
      {
        run_id: "run-surface-3",
        launch_id: "launch-25",workspace_location_id: "folder-1",
        argv: ["sh", "-c", "true"],
        work_surface: {
          files: [{ relative_path: "../../escaped.md", contents: "nope" }],
          dir_env: {},
        },
      },
      send,
      () => {},
    );

    const done = await complete();
    // Do not let the run look finished. A run with no work surface cannot report
    // anything back, and one that looks finished but advanced nothing is worse
    // than one that never started.
    expect(done.exit_code).toBe(1);
    expect(String(done.error)).toContain("work surface");
    expect(existsSync(join(configDir, "escaped.md"))).toBe(false);
  });
});

describe("a retry that reuses the run id", () => {
  const surface = {
    files: [{ relative_path: "rainver/SKILL.md", contents: "# the skill" }],
    dir_env: { RAINVER_SKILL_PATH: "rainver/SKILL.md" },
  };

  it("waits for previous output cleanup before recreating the Run directory for a retry", async () => {
    // Both launches use <config>/runs/<run_id>. A retry is admitted only
    // after the original has captured its outputs and released that directory.
    const readOnly = { sandbox_mode: "read_write", egress_profile: "none" } as const;
    const first = collectSend();
    await handleLaunch(
      { run_id: "run-retry", launch_id: "launch-1", workspace_location_id: "folder-1", argv: ["sh", "-c", "sleep 0.4"], work_surface: surface, isolation: readOnly },
      first.send,
      () => {},
    );
    const second = collectSend();
    await handleLaunch(
      { run_id: "run-retry", launch_id: "launch-2", workspace_location_id: "folder-1", argv: ["sh", "-c", "sleep 0.8; cat \"$RAINVER_SKILL_PATH\""], work_surface: surface, isolation: readOnly },
      second.send,
      () => {},
    );
    const firstDone = await first.complete();
    expect(firstDone).toMatchObject({ type: "complete", run_id: "run-retry", launch_id: "launch-1" });
    const secondDone = await second.complete();
    expect(secondDone).toMatchObject({ launch_id: "launch-2", exit_code: 1, error: expect.stringContaining('run_previous_launch_active') });
    const resumed = collectSend();
    await handleLaunch({ run_id: 'run-retry', launch_id: 'retry-after-cleanup', workspace_location_id: 'folder-1', argv: ['sh', '-c', 'cat "$RAINVER_SKILL_PATH"'], work_surface: surface, isolation: readOnly }, resumed.send, () => {});
    expect(await resumed.complete()).toMatchObject({ exit_code: 0, launch_id: 'retry-after-cleanup' });
    expect(frames(resumed.send).join("")).toContain("# the skill");
    expect(existsSync(join(configDir, "runs", "run-retry"))).toBe(false);
  });

  it("substitutes the work-skill placeholder in stdin with this machine's path", async () => {
    // The control plane cannot name the file's absolute path (only this
    // machine knows its config dir), so the prompt carries a placeholder the
    // daemon fills in — an unexpanded `$RAINVER_SKILL_PATH` is not a path a
    // read_file tool can open.
    const { frames: sent, send, complete } = collectSend();
    await handleLaunch(
      { run_id: "run-ph", launch_id: "launch-3", workspace_location_id: "folder-1", argv: ["cat"], stdin: "read rainver:work-skill-path now", work_surface: surface },
      send,
      () => {},
    );
    await complete();
    const output = sent.filter((f) => f.type === "output").map((f) => String(f.chunk)).join("");
    expect(output).toContain(join(configDir, "runs", "run-ph", "rainver", "SKILL.md"));
    expect(output).not.toContain("rainver:work-skill-path");
  });
});




/**
 * The refusal is the thing nobody can otherwise explain: the CLI sees a 403
 * from a proxy it did not choose, and the reason lives on the host. It reaches
 * the Run's history only if the completion frame carries it. A refused
 * command the daemon logged still produces no `egress_refused` event unless
 * that frame carries the refusal.
 */
describe("what a Run reports about its egress", () => {
  afterEach(() => { setEgressProxy(null); });

  /** One refused CONNECT, recorded exactly as a real one is. */
  const refuse = (address: string, token: string) => new Promise<void>((resolve) => {
    const [host, port] = address.split(":");
    const socket = connect(Number(port), host);
    const done = () => { socket.destroy(); resolve(); };
    socket.setTimeout(5000, done);
    socket.on("error", done);
    socket.on("data", done);
    socket.on("connect", () => {
      const auth = Buffer.from(`run:${token}`).toString("base64");
      socket.write(`CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    });
  });

  it("refuses a model channel outside a strict, egress-none, provider-bound launch before spawning", async () => {
    // This daemon runs as a trusted Host here: a paired machine must never be
    // made to carry the sensitive-data launch, whatever the frame says.
    for (const [index, egress_profile] of (["none", "default"] as const).entries()) {
      const { send, complete } = collectSend();
      await handleLaunch({
        run_id: `run-channel-${index}`,
        launch_id: `launch-channel-${index}`,
        workspace_location_id: "folder-1",
        isolation: { sandbox_mode: "read_write", egress_profile },
        model_channel: { version: 1, upstream_base_url: "http://server:8790", route: "anthropic", lease_id: "11111111-1111-4111-8111-111111111111", loopback_port: 18790 },
        argv: ["sh", "-c", "echo started"],
      }, send, () => {});
      const done = await complete();
      expect(done.exit_code).toBe(1);
      expect(done.error).toMatch(/model channel needs a strict, egress-none, provider-bound launch/);
    }
  });

  it("carries the proxy's refusals on the completion frame", async () => {
    const proxy = await startEgressProxy(() => {});
    setEgressProxy(proxy, "http://server:8010");
    try {
      const { send, complete } = collectSend();
      const launched = handleLaunch(
        {
          run_id: "run-egress-1",
          launch_id: "launch-egress-1",
          workspace_location_id: "folder-1",
          isolation: { sandbox_mode: "read_write", egress_profile: "default" },
          argv: ["sh", "-c", "sleep 1"],
        },
        send,
        () => {},
      );
      // While the Run is alive, exactly what a package install does: a CONNECT
      // to a registry, which `default` refuses by name.
      const grant = proxy.grant("run-egress-1", "default", { mode: "direct" });
      await refuse(proxy.address, grant.token);
      await launched;

      const done = await complete();
      expect(done.egress).toEqual([
        expect.objectContaining({ allowed: false, host: "registry.npmjs.org", port: 443 }),
      ]);
    } finally {
      await proxy.close();
    }
  });
});

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function initRepository(dir: string): Promise<void> {
  git(["init", "-q", "-b", "main"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  git(["config", "user.name", "Test"], dir);
  git(["commit", "-q", "--allow-empty", "-m", "initial"], dir);
}

/** A stand-in control plane that records each Run's diff upload body. */
/** `failOutputs`: the status each successive outputs upload answers (201 after the list). */
async function captureUploads(failOutputs: number[] = []): Promise<{ server: Server; diffs: Map<string, Record<string, unknown>>; outputCalls: () => number }> {
  const diffs = new Map<string, Record<string, unknown>>();
  let outputs = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    request.on("end", () => {
      const match = /\/runs\/([^/]+)\/diff$/.exec(request.url ?? "");
      if (match) diffs.set(decodeURIComponent(match[1]!), JSON.parse(body) as Record<string, unknown>);
      const isOutputs = request.url?.endsWith("/outputs") ?? false;
      const status = isOutputs ? failOutputs[outputs++] ?? 201 : 201;
      response.writeHead(status, { "content-type": "application/json" });
      // A receipt as the control plane gives one: every file sent is kept, and the whole diff.
      const sent = JSON.parse(body) as { files?: Array<{ name: string; content: string; encoding?: "base64" }>; diff?: string | null };
      const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
      const receipt = isOutputs
        ? { artifact_ids: [], skipped: [], persisted: sent.files!.map((file) => file.name),
            persisted_files: sent.files!.map((file) => ({ name: file.name, sha256: digest(Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8")) })) }
        : { artifact_id: null, diff_state: "stored", diff_sha256: typeof sent.diff === "string" ? digest(Buffer.from(sent.diff, "utf8")) : null };
      response.end(status === 409 ? JSON.stringify({ detail: "This Run attempt has already ended; its outputs are closed", code: "attempt_ended" }) : status === 201 ? JSON.stringify(receipt) : "{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  await saveConfig({
    server_url: `http://127.0.0.1:${address.port}`,
    host_id: "host-1",
    trust: "trusted",
    token: "secret-token",
    workspaces: { "folder-1": workspaceDir },
  });
  return { server, diffs, outputCalls: () => outputs };
}

function frameIndex(frames: Record<string, unknown>[], type: string): number {
  return frames.findIndex((frame) => frame.type === type);
}

describe("Location lease", () => {
  it("serializes two writers on one Location and tells the control plane the second is waiting", async () => {
    const order: string[] = [];
    const first = collectSend();
    await handleLaunch(
      { run_id: "lease-writer-1", launch_id: "lease-launch-1", workspace_location_id: "folder-1", argv: ["sh", "-c", "sleep 0.4"] },
      (frame: Record<string, unknown>) => { order.push(`${String(frame.run_id)}:${String(frame.type)}`); first.send(frame); },
      () => {},
    );
    const second = collectSend();
    const secondLaunch = handleLaunch(
      { run_id: "lease-writer-2", launch_id: "lease-launch-2", workspace_location_id: "folder-1", argv: ["sh", "-c", "true"] },
      (frame: Record<string, unknown>) => { order.push(`${String(frame.run_id)}:${String(frame.type)}`); second.send(frame); },
      () => {},
    );
    await second.complete();
    await secondLaunch;
    expect(second.frames[0]).toMatchObject({ type: "waiting_for_workspace", run_id: "lease-writer-2", launch_id: "lease-launch-2" });
    // The second writer's process starts only after the first one completed.
    expect(order.indexOf("lease-writer-2:launched")).toBeGreaterThan(order.indexOf("lease-writer-1:complete"));
    expect(await first.complete()).toMatchObject({ exit_code: 0 });
  });

  it("refuses an unprobed paired read-only Run before spawning instead of degrading to a writer", async () => {
    const order: string[] = [];
    const record = (collector: ReturnType<typeof collectSend>) => (frame: Record<string, unknown>) => {
      order.push(`${String(frame.run_id)}:${String(frame.type)}`);
      collector.send(frame);
    };
    const writer = collectSend();
    await handleLaunch(
      { run_id: "lease-writer-3", launch_id: "lease-launch-3", workspace_location_id: "folder-1", argv: ["sh", "-c", "sleep 0.4"] },
      record(writer),
      () => {},
    );
    const reader = collectSend();
    const readerLaunch = handleLaunch(
      {
        run_id: "lease-reader-1",
        launch_id: "lease-launch-4",
        workspace_location_id: "folder-1",
        isolation: { sandbox_mode: "read_only", egress_profile: "none" },
        argv: ["sh", "-c", "true"],
      },
      record(reader),
      () => {},
    );
    await reader.complete();
    await readerLaunch;
    expect(reader.frames[0]).toMatchObject({type:"complete",exit_code:1,error:expect.stringMatching(/Read-only workspace unavailable/)});
    expect(frameIndex(reader.frames,"launched")).toBe(-1);
    await writer.complete();
  });

  it("plans a strict read-only launch as a reader of its Location and every attachment, and a paired one as a writer", () => {
    const frame = {
      isolation: { sandbox_mode: "read_only" as const, egress_profile: "none" as const },
      workspace_access: [
        { workspace_location_id: "attached-write", access_mode: "write" as const },
        { workspace_location_id: "attached-read", access_mode: "read" as const },
      ],
    };
    expect(launchLeasePlan(frame, true, "primary", null)).toEqual({ exclusive: [], shared: ["primary", "attached-write", "attached-read"] });
    expect(launchLeasePlan(frame, false, "primary", null)).toEqual({ exclusive: ["primary", "attached-write"], shared: [] });
    // A strict dispatch that says nothing is read-only; one that writes holds its writes exclusively.
    expect(launchLeasePlan({}, true, "primary", null)).toEqual({ exclusive: [], shared: ["primary"] });
    expect(launchLeasePlan({ ...frame, isolation: { sandbox_mode: "read_write", egress_profile: "none" } }, true, "primary", null))
      .toEqual({ exclusive: ["primary", "attached-write"], shared: [] });
    expect(launchMayWrite({ sandbox_mode: "read_only", egress_profile: "none" }, false)).toBe(true);
  });

  it("runs readers of one Location together, keeps a writer out until they end, and keeps a later reader behind a waiting writer", async () => {
    const events: string[] = [];
    const take = (id: string, exclusive: boolean) => acquireLocationLeases(exclusive ? ["loc"] : [], { runId: id, launchId: id },
      () => events.push(`${id}:waiting`), exclusive ? [] : ["loc"]).then((outcome) => { events.push(`${id}:${outcome}`); return outcome; });
    await take("reader-1", false);
    await take("reader-2", false);
    expect(events).toEqual(["reader-1:acquired", "reader-2:acquired"]);
    const writer = take("writer-1", true);
    const lateReader = take("reader-3", false);
    await Promise.resolve();
    expect(events).toEqual(["reader-1:acquired", "reader-2:acquired", "writer-1:waiting", "reader-3:waiting"]);
    releaseLocationLeases(["loc"], "reader-1");
    await Promise.resolve();
    expect(events).not.toContain("writer-1:acquired");
    releaseLocationLeases(["loc"], "reader-2");
    await writer;
    expect(events).not.toContain("reader-3:acquired");
    // A release by an attempt that holds nothing hands nothing on.
    releaseLocationLeases(["loc"], "reader-2");
    expect(events).not.toContain("reader-3:acquired");
    releaseLocationLeases(["loc"], "writer-1");
    await lateReader;
    expect(events.slice(-1)).toEqual(["reader-3:acquired"]);
    expect(isLeaseBusy("loc")).toBe(true);
    releaseLocationLeases(["loc"], "reader-3");
    expect(isLeaseBusy("loc")).toBe(false);
  });

  it("lets readers behind a writer that stopped waiting take the Location the other readers hold", async () => {
    const events: string[] = [], stopping = new AbortController();
    await acquireLocationLeases([], { runId: "r1", launchId: "r1" }, () => {}, ["loc-c"]);
    const writer = acquireLocationLeases(["loc-c"], { runId: "w1", launchId: "w1", stopped: stopping.signal }, () => events.push("w1:waiting"));
    const reader = acquireLocationLeases([], { runId: "r2", launchId: "r2" }, () => events.push("r2:waiting"), ["loc-c"])
      .then((outcome) => { events.push(`r2:${outcome}`); });
    await Promise.resolve();
    stopping.abort();
    expect(await writer).toBe("cancelled");
    await reader;
    expect(events).toEqual(["w1:waiting", "r2:waiting", "r2:acquired"]);
    releaseLocationLeases(["loc-c"], "r1");
    releaseLocationLeases(["loc-c"], "r2");
    expect(isLeaseBusy("loc-c")).toBe(false);
  });

  it("neither waits nor is given a lease once it is stopped, also one it was just handed", async () => {
    const queued = vi.fn(), stopping = new AbortController(), attempt = { runId: "w2", launchId: "w2", stopped: stopping.signal };
    await acquireLocationLeases(["loc-d"], { runId: "w1", launchId: "w1" }, () => {});
    const handed = acquireLocationLeases(["loc-d"], attempt, queued);
    releaseLocationLeases(["loc-d"], "w1");
    stopping.abort();
    expect(await handed).toBe("cancelled");
    expect(isLeaseBusy("loc-d")).toBe(false);
    // Free or not, nothing is asked for any more.
    expect(await acquireLocationLeases(["loc-d"], attempt, queued)).toBe("cancelled");
    await acquireLocationLeases(["loc-d"], { runId: "w3", launchId: "w3" }, () => {});
    expect(await acquireLocationLeases(["loc-d"], attempt, queued)).toBe("cancelled");
    expect(queued).toHaveBeenCalledTimes(1);
    releaseLocationLeases(["loc-d"], "w3");
    expect(isLeaseBusy("loc-d")).toBe(false);
  });

  it("takes mixed reader and writer leases in one sorted order so two launches cannot deadlock", async () => {
    // A writes b and reads a; B writes a and reads b. Sorted order: both ask for `a` first.
    await acquireLocationLeases(["lease-b"], { runId: "A", launchId: "A" }, () => {}, ["lease-a"]);
    let bDone = false;
    const b = acquireLocationLeases(["lease-a"], { runId: "B", launchId: "B" }, () => {}, ["lease-b"]).then((outcome) => { bDone = true; return outcome; });
    await Promise.resolve();
    expect(bDone).toBe(false);
    releaseLocationLeases(["lease-a", "lease-b"], "A");
    expect(await b).toBe("acquired");
    releaseLocationLeases(["lease-a", "lease-b"], "B");
    expect(isLeaseBusy("lease-a") || isLeaseBusy("lease-b")).toBe(false);
  });

  it("stops a queued launch on terminate without ever starting it", async () => {
    const writer = collectSend();
    await handleLaunch(
      { run_id: "lease-writer-4", launch_id: "lease-launch-5", workspace_location_id: "folder-1", argv: ["sh", "-c", "sleep 0.4"] },
      writer.send,
      () => {},
    );
    const queued = collectSend();
    const launch = handleLaunch(
      { run_id: "lease-queued-1", launch_id: "lease-launch-6", workspace_location_id: "folder-1", argv: ["sh", "-c", "true"] },
      queued.send,
      () => {},
    );
    await new Promise<void>((resolve) => {
      const check = () => (frameIndex(queued.frames, "waiting_for_workspace") >= 0 ? resolve() : setTimeout(check, 5));
      check();
    });
    handleTerminate({ run_id: "lease-queued-1", force: false });
    await launch;
    const done = await queued.complete();
    expect(done).toMatchObject({ exit_code: 1, error: expect.stringMatching(/waited for its workspace/) });
    expect(frameIndex(queued.frames, "launched")).toBe(-1);
    await writer.complete();
  });

  it("uploads the branch and HEAD the Run left the checkout at with its diff", async () => {
    await initRepository(workspaceDir);
    const { server, diffs } = await captureUploads();
    try {
      const { send, complete } = collectSend();
      await handleLaunch(
        {
          run_id: "git-after-1",
          launch_id: "git-after-launch-1",
          workspace_location_id: "folder-1",
          argv: ["sh", "-c", "echo change > file.txt && git add file.txt && git commit -q -m agent"],
        },
        send,
        () => {},
      );
      expect(await complete()).toMatchObject({ exit_code: 0 });
      const upload = diffs.get("git-after-1");
      expect(upload?.git_after).toEqual({ branch: "main", head: git(["rev-parse", "HEAD"], workspaceDir) });
      // Read with the lease held, just before the process started.
      expect(upload?.git_before).toEqual({ branch: "main", head: git(["rev-parse", "HEAD~1"], workspaceDir) });
      expect(String(upload?.diff)).toContain("+change");
    } finally {
      server.close();
    }
  });

  it("retries a transient output upload failure while the attempt is still open", async () => {
    const { server, outputCalls } = await captureUploads([503]);
    try {
      const { send, complete } = collectSend();
      await handleLaunch({
        run_id: "transient-delivery", launch_id: "transient-delivery-launch", workspace_location_id: "folder-1",
        argv: ["sh", "-c", 'echo result > "$RAINVER_OUTPUT_DIR/result.txt"'],
      }, send, () => {});
      expect(await complete()).toMatchObject({ exit_code: 0 });
      expect(outputCalls()).toBe(2);
      expect(existsSync(join(configDir, "run-delivery-recovery"))).toBe(false);
    } finally {
      server.close();
    }
  });

  it("keeps a file the upload could not carry after a delivered upload, judged and not retried", async () => {
    const { server, outputCalls } = await captureUploads();
    try {
      const { send, complete } = collectSend();
      await handleLaunch({
        run_id: "partial-delivery", launch_id: "partial-delivery-launch", workspace_location_id: "folder-1",
        argv: ["sh", "-c", 'echo ok > "$RAINVER_OUTPUT_DIR/note.txt"; printf "%%PDF\\000\\001" > "$RAINVER_OUTPUT_DIR/report.pdf"'],
      }, send, () => {});
      // The delivery itself succeeded: the Run is not failed for it.
      expect(await complete()).toMatchObject({ exit_code: 0 });
      expect(outputCalls()).toBe(1);
      const recovery = join(configDir, "run-delivery-recovery");
      const [attempt] = await readdir(recovery);
      expect((await readFile(join(recovery, attempt!, "outputs", "report.pdf"))).subarray(0, 4).toString()).toBe("%PDF");
      expect(JSON.parse(await readFile(join(recovery, attempt!, "verdict.json"), "utf8"))).toMatchObject({
        version: 2, state: "unconfirmed", pending_files: ["report.pdf"], output_files: 2, reclaimable: false,
      });
      expect(existsSync(runDirForTests("partial-delivery"))).toBe(false);
    } finally {
      server.close();
    }
  });

  it("preserves the output files and fails the Run when delivery is rejected", async () => {
    // A refusal is final: no in-exit retry of it.
    const { server, outputCalls } = await captureUploads([409]);
    try {
      const { send, complete } = collectSend();
      await handleLaunch({
        run_id: "failed-delivery", launch_id: "failed-delivery-launch", workspace_location_id: "folder-1",
        argv: ["sh", "-c", 'echo result > "$RAINVER_OUTPUT_DIR/result.txt"'],
      }, send, () => {});
      expect(await complete()).toMatchObject({ exit_code: 1, error: expect.stringContaining("delivery failed") });
      const recovery = join(configDir, "run-delivery-recovery");
      const [attempt] = await readdir(recovery);
      expect(await readFile(join(recovery, attempt!, "outputs", "result.txt"), "utf8")).toBe("result\n");
      expect(existsSync(runDirForTests("failed-delivery"))).toBe(false);
      expect(outputCalls()).toBe(1);
    } finally {
      server.close();
    }
  });

  it("serializes a Run that writes an attached Location against that Location's own writer", async () => {
    const order: string[] = [];
    const record = (collector: ReturnType<typeof collectSend>) => (frame: Record<string, unknown>) => {
      order.push(`${String(frame.run_id)}:${String(frame.type)}`);
      collector.send(frame);
    };
    const first = collectSend();
    await handleLaunch(
      {
        run_id: "attach-writer",
        launch_id: "attach-launch-1",
        workspace_location_id: "folder-1",
        workspace_access: [{ workspace_location_id: "location-attached", access_mode: "write" }],
        argv: ["sh", "-c", "sleep 0.4"],
      },
      record(first),
      () => {},
    );
    const second = collectSend();
    const secondLaunch = handleLaunch(
      { run_id: "attached-own-writer", launch_id: "attach-launch-2", workspace_location_id: "location-attached", argv: ["true"] },
      record(second),
      () => {},
    );
    // This test Host has no executable read-only mechanism: refusal must not
    // enter the lease queue or launch as a writable substitute.
    const reader = collectSend();
    const readerLaunch = handleLaunch(
      {
        run_id: "attach-reader",
        launch_id: "attach-launch-3",
        workspace_location_id: "folder-1",
        isolation: { sandbox_mode: "read_only", egress_profile: "none" },
        workspace_access: [{ workspace_location_id: "location-attached", access_mode: "read" }],
        argv: ["true"],
      },
      reader.send,
      () => {},
    );
    await second.complete();
    await secondLaunch;
    expect(second.frames[0]).toMatchObject({ type: "waiting_for_workspace" });
    expect(order.indexOf("attached-own-writer:launched")).toBeGreaterThan(order.indexOf("attach-writer:complete"));
    await first.complete();
    await reader.complete();
    await readerLaunch;
    expect(reader.frames[0]).toMatchObject({type:"complete",exit_code:1,error:expect.stringMatching(/Read-only workspace unavailable/)});
  });

  /** A Run in the Location, and another that waits for it. */
  async function runningAndQueued(name: string, seconds: string) {
    const running = collectSend(), queued = collectSend();
    const attempt = (which: string, argv: string[]) => ({ run_id: `${name}-${which}`, launch_id: `${name}-${which}-1`, workspace_location_id: "folder-1", argv });
    await handleLaunch(attempt("running", ["sh", "-c", `sleep ${seconds}`]), running.send, () => {});
    const launch = handleLaunch(attempt("queued", ["true"]), queued.send, () => {});
    await waitFor(() => frameIndex(queued.frames, "waiting_for_workspace") >= 0);
    return { running, queued, launch };
  }

  it("stops only the named attempt when a terminate carries its launch id", async () => {
    const { running, queued, launch } = await runningAndQueued("named", "0.4");
    // An attempt of either that is over, whose stop comes late.
    for (const run_id of ["named-running", "named-queued"]) {
      const answered = collectSend();
      handleTerminate({ run_id, launch_id: `${run_id}-0`, force: true }, () => {}, answered.send);
      expect(await answered.complete()).toMatchObject({ launch_id: `${run_id}-0`, error: expect.stringContaining("no longer present") });
    }
    expect(await running.complete()).toMatchObject({ exit_code: 0 });
    await launch;
    expect(await queued.complete()).toMatchObject({ exit_code: 0 });
  });

  it("stops the attempt of a Run, queued or running, when a terminate names none", async () => {
    const { running, queued, launch } = await runningAndQueued("unnamed", "5");
    handleTerminate({ run_id: "unnamed-queued", force: true });
    await launch;
    expect(await queued.complete()).toMatchObject({ exit_code: 1, error: expect.stringContaining("stopped while it waited") });
    expect(frameIndex(queued.frames, "launched")).toBe(-1);
    expect(frameIndex(running.frames, "complete")).toBe(-1);
    handleTerminate({ run_id: "unnamed-running", force: true });
    expect((await running.complete()).exit_code).not.toBe(0);
  });

  it("does not start an attempt a terminate reached while it was still being prepared", async () => {
    const { frames: sent, send, complete } = collectSend();
    const launch = handleLaunch(
      { run_id: "stopped-early", launch_id: "stopped-early-1", workspace_location_id: "folder-1", argv: ["true"] },
      send,
      () => {},
    );
    handleTerminate({ run_id: "stopped-early", launch_id: "stopped-early-1", force: true });
    await launch;
    expect(await complete()).toMatchObject({ exit_code: 1, error: expect.stringMatching(/stopped before it started/) });
    expect(frameIndex(sent, "launched")).toBe(-1);
  });
});

function waitFor(condition: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const check = () => (condition() ? resolve() : setTimeout(check, 5));
    check();
  });
}
