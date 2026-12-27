import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireConfig, saveConfig, type HostTrustMode } from "../src/config.js";
import { runHostCommand } from "../src/commandRun.js";
import { withRuntimeKeyDrained } from "../src/execution.js";
import { prepareExecutionWorkspace } from "../src/executionWorkspace.js";
import { tryGateLocations } from "../src/locationLease.js";
import * as readOnlyWorkspace from "../src/readOnlyWorkspace.js";
import * as repositoryGate from "../src/repositoryGate.js";
import * as strictNamespace from "../src/strictNamespace.js";
import { checkLocationRepository } from "../src/taskWorktree.js";
import { rollbackTool } from "../src/tools.js";
import * as workspaceAttachments from "../src/workspaceAttachments.js";

/** A strict Host always enters `/usr/bin/bwrap`. Here it follows the override a paired one has. */
vi.mock("../src/strictNamespace.js", async (original) => {
  const actual = await original<typeof import("../src/strictNamespace.js")>();
  return { ...actual, buildStrictNamespaceCommand: (...input: Parameters<typeof actual.buildStrictNamespaceCommand>) => {
    const plan = actual.buildStrictNamespaceCommand(...input);
    return { ...plan, command: process.env.RAINVER_HOST_BWRAP ?? plan.command };
  } };
});

/**
 * `command_run` is a fixed command on the host that holds the workspace.
 * The launch keeps a managed copy's own environment. The strict path gives
 * the child an fd 3 for the namespace readiness handshake, and reads it. Do not
 * drop the environment. Do not reuse the handshake without that fd.
 */
let configDir: string;
let workspaceDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "rainver-command-config-"));
  workspaceDir = await mkdtemp(join(tmpdir(), "rainver-command-workspace-"));
  process.env.RAINVER_HOST_CONFIG_DIR = configDir;
  await saveConfig({
    server_url: "http://127.0.0.1:1",
    host_id: "host-1",
    token: "secret-token",
    trust: "trusted",
    workspaces: { "location-1": workspaceDir },
  });
});

afterEach(async () => {
  delete process.env.RAINVER_HOST_CONFIG_DIR;
  await rm(configDir, { recursive: true, force: true });
  await rm(workspaceDir, { recursive: true, force: true });
});

/** One managed copy as an install leaves it. Answers its versioned tree. */
async function installManaged(runtimeKey: string, version: string, command: string, installedAt = ""): Promise<string> {
  const tree = join(configDir, "tools", runtimeKey, version);
  const home = join(configDir, "managed-state", runtimeKey, "home");
  await mkdir(tree, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(tree, "manifest.json"), JSON.stringify({
    runtime_key: runtimeKey, version, command, args: [], env: {}, home,
    login_command: null, login: null, installed_at: installedAt,
  }));
  return tree;
}

type Request = Parameters<typeof runHostCommand>[0];
const READ_ONLY: Partial<Request> = { isolation: { sandbox_mode: "read_only", egress_profile: "none" } };
const setTrust = async (trust: HostTrustMode) => saveConfig({ ...await requireConfig(), trust });

/**
 * Stands in for bubblewrap: the same command without a namespace.
 * PERSONAL_READONLY_OS=1 runs these cases in the real one, as in personalReadOnly.test.ts.
 */
async function standInForBubblewrap(): Promise<void> {
  if (process.env.PERSONAL_READONLY_OS !== "1") await bubblewrapThat('while [ "$1" != -- ]; do shift; done\nshift\nexec "$@"');
}

/** Stands in for bubblewrap in every mode, with a script of its own that is given the same arguments. */
async function bubblewrapThat(does: string): Promise<void> {
  const standIn = join(configDir, "bwrap");
  await writeFile(standIn, `#!/bin/sh\n${does}\n`, { mode: 0o755 });
  vi.stubEnv("RAINVER_HOST_BWRAP", standIn);
  vi.spyOn(readOnlyWorkspace, "probeReadOnlyWorkspace").mockResolvedValue({ supported: true, mechanism: "bwrap-v1", reason: null });
}

/** Makes the workspace a repository, and a worktree of it for each execution workspace. Answers where they are. */
async function prepareWorktrees(...refs: Array<{ id: string; generation: number }>): Promise<string[]> {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workspaceDir });
  execFileSync("git", ["-c", "user.name=Person", "-c", "user.email=person@example.test", "commit", "-q", "--allow-empty", "-m", "initial"], { cwd: workspaceDir });
  const check = await checkLocationRepository(workspaceDir);
  if (check.kind !== "repository") throw new Error("fixture");
  const roots: string[] = [];
  for (const ref of refs) roots.push((await prepareExecutionWorkspace(check.repo, "location-1", ref, "checked-run")).root);
  return roots;
}

/** Whether a branch alignment could take these repositories and Locations: nothing of a command is left there. */
function free(repositories: string[], locations: string[]): boolean {
  const keys = repositories.map((repository) => repositoryGate.repositoryLeaseKey(join(repository, ".git")));
  const release = tryGateLocations(locations, keys, "test");
  release?.();
  return release !== null;
}

describe("running a server-defined command on this host", () => {
  it("runs it in the named workspace and reports its whole result", async () => {
    await writeFile(join(workspaceDir, "report.json"), "{}");
    const result = await runHostCommand({
      request_id: "req-1",
      workspace_location_id: "location-1",
      command: ["/bin/sh", "-c", "test -e report.json && echo present"],
      timeout_seconds: 30,
    });
    expect(result).toMatchObject({ exit_code: 0, timed_out: false, error: null });
    expect(result.stdout.trim()).toBe("present");
  });

  it("refuses a workspace this daemon has no path for, rather than running somewhere else", async () => {
    const result = await runHostCommand({
      request_id: "req-2",
      workspace_location_id: "location-unknown",
      command: ["/bin/echo", "hi"],
      timeout_seconds: 30,
    });
    expect(result.exit_code).toBe(1);
    expect(result.error).toMatch(/no local path registered/);
  });

  it("refuses a request id that would place its directory outside the daemon's own", async () => {
    // The same guard the run directory has: `join` normalizes `../..` away, so
    // the escaped path looks ordinary by the time a namespace is built on it.
    const result = await runHostCommand({
      request_id: "../..",
      scratch_workspace: true,
      command: ["/bin/echo", "hi"],
      timeout_seconds: 30,
    });
    expect(result.error).toMatch(/usable directory name/);
  });

  it("refuses to run an installed copy this daemon does not have", async () => {
    const result = await runHostCommand({
      request_id: "req-5",
      scratch_workspace: true,
      runtime_key: "opencode",
      // An installation id the daemon can parse but has not installed. A bare
      // version string must not arrive here. An uninstalled id fails the
      // launch; a bare version string fails the same way.
      installation: "managed:9.9.9",
      command: ["--version"],
      timeout_seconds: 30,
    });
    expect(result.exit_code).toBe(1);
    expect(result.error).toMatch(/does not have opencode/);
  });

  it("keeps a verification command's argv intact when it names a managed runtime only for namespace binding", async () => {
    await installManaged("codex_cli", "1.11.0", "/bin/false");
    const result = await runHostCommand({
      request_id: "req-runtime-binding",
      scratch_workspace: true,
      runtime_tree_key: "codex_cli",
      runtime_installation: "managed:1.11.0",
      command: ["/bin/sh", "-c", "printf verification-command"],
      timeout_seconds: 30,
    });
    expect(result).toMatchObject({ exit_code: 0, error: null });
    expect(result.stdout).toBe("verification-command");
  });

  it("gives the command its own HOME rather than the workspace it runs in", async () => {
    const result = await runHostCommand({
      request_id: "req-6",
      workspace_location_id: "location-1",
      command: ["/bin/sh", "-c", "echo $HOME"],
      timeout_seconds: 30,
    });
    // A recipe that builds writes caches into HOME. Pointing it at the
    // workspace would drop them in someone's checkout.
    expect(result.stdout.trim()).toBe(join(configDir, "commands", "req-6"));
  });

  it("resolves a built-in-host Location the control plane named relative to the workspace root", async () => {
    // The built-in host never runs `workspace add`, so it has no registered
    // path for a Location the control plane created under the root both
    // containers mount. Do not skip the root. A Run dispatched to a server Location
    // fails at launch with "no local path registered".
    process.env.RAINVER_HOST_WORKSPACES_ROOT = workspaceDir;
    await mkdir(join(workspaceDir, "space-1", "folder-1"), { recursive: true });
    await writeFile(join(workspaceDir, "space-1", "folder-1", "marker"), "here");
    try {
      const result = await runHostCommand({
        request_id: "req-rel",
        workspace: { kind: "location", workspace_location_id: "loc-unregistered", workspace_relative_path: "space-1/folder-1" },
        command: ["/bin/sh", "-c", "cat marker"],
        timeout_seconds: 30,
      });
      expect(result.stdout.trim()).toBe("here");
    } finally {
      delete process.env.RAINVER_HOST_WORKSPACES_ROOT;
    }
  });

  it("refuses a relative path that escapes the workspace root", async () => {
    process.env.RAINVER_HOST_WORKSPACES_ROOT = join(workspaceDir, "root");
    await mkdir(join(workspaceDir, "root"), { recursive: true });
    try {
      const result = await runHostCommand({
        request_id: "req-escape",
        workspace: { kind: "location", workspace_location_id: "loc-x", workspace_relative_path: "../outside" },
        command: ["/bin/echo", "hi"],
        timeout_seconds: 30,
      });
      // The daemon takes a name and resolves it; it does not take a path.
      expect(result.error).toMatch(/no local path registered/);
    } finally {
      delete process.env.RAINVER_HOST_WORKSPACES_ROOT;
    }
  });

  it("kills a command that outlives its budget and says so", async () => {
    const result = await runHostCommand({
      request_id: "req-7",
      workspace_location_id: "location-1",
      command: ["/bin/sh", "-c", "sleep 5"],
      timeout_seconds: 1,
    });
    expect(result.timed_out).toBe(true);
  });
});

/**
 * A change to a managed runtime (install, rollback, removal) refuses new work
 * on it and waits for the work already using it. A command uses the copy it
 * starts and the one whose tree its namespace binds. A verification command
 * is sent only the second.
 *
 * A change with no time to wait answers at once: it ran, or it says what it
 * waits for. So these cases do not guess how long anything takes.
 */
describe.skipIf(process.platform !== "linux")("a command and a change to a runtime", () => {
  const STARTED: Partial<Request> = { runtime_key: "acp_goose", installation: "managed:1.0.0" };
  const BOUND: Partial<Request> = { runtime_tree_key: "opencode", runtime_installation: "managed:2.0.0" };
  const FINISHED = { exit_code: 0, stdout: "done\n", stderr: "", timed_out: false, error: null };
  const refusedFor = (key: string) => ({ exit_code: 1, stdout: "", stderr: "", timed_out: false, error: `${key} is being upgraded on this host; retry in a moment.` });

  let tree: string;
  beforeEach(async () => {
    await installManaged("acp_goose", "1.0.0", "/bin/sh");
    tree = await installManaged("opencode", "2.0.0", "/bin/sh", "2026-12-02T00:00:00.000Z");
    await standInForBubblewrap();
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  /** A shell command: the shell itself, or the arguments of the copy the request starts. */
  const shell = (uses: Partial<Request>, script = "echo done"): Request => ({
    request_id: "command", workspace: { kind: "location", workspace_location_id: "location-1" }, timeout_seconds: 30, ...uses,
    command: [...(uses.runtime_key ? [] : ["/bin/sh"]), "-c", script],
  });
  /** In the command's own directory, which every namespace lets it write. */
  const mark = () => join(configDir, "commands", "command", "running");
  /** Runs until its mark is taken away. */
  const untilTold = (then = "echo done") => `: > '${mark()}'; while [ -e '${mark()}' ]; do sleep 0.01; done; ${then}`;
  async function start(request: Request) {
    const result = runHostCommand(request);
    await vi.waitFor(() => expect(existsSync(mark()), "the command is running").toBe(true), { timeout: 10_000, interval: 5 });
    return { finish: async () => { await rm(mark(), { force: true }); return result; } };
  }
  /** What a change that cannot wait does now. */
  const change = (key: string) => withRuntimeKeyDrained(key, 0, async () => "changed").catch((error: Error) => error.message);

  it.each<[string, HostTrustMode, Partial<Request>, string[]]>([
    ["the tree a strict Host binds for it", "strict", BOUND, ["opencode"]],
    ["the tree a paired Host binds when it is read-only", "trusted", { ...BOUND, ...READ_ONLY }, ["opencode"]],
    ["no tree when a paired Host runs it natively", "trusted", BOUND, []],
    ["the copy it starts", "trusted", STARTED, ["acp_goose"]],
    ["the copy it starts and the tree of another", "strict", { ...STARTED, ...BOUND }, ["acp_goose", "opencode"]],
    ["one copy it both starts and has bound", "strict", { ...BOUND, runtime_key: "opencode", installation: "managed:2.0.0" }, ["opencode"]],
    ["nothing of the person's own copy", "strict", { ...BOUND, runtime_installation: "own" }, []],
    ["nothing when it names no runtime", "strict", {}, []],
  ])("uses %s", async (_, trust, uses, used) => {
    await setTrust(trust);
    for (const key of ["acp_goose", "opencode"]) {
      // The change came first.
      expect(await withRuntimeKeyDrained(key, 0, () => runHostCommand(shell(uses))))
        .toEqual(used.includes(key) ? refusedFor(key) : FINISHED);
      // The command came first.
      const command = await start(shell(uses, untilTold()));
      const during = await change(key);
      expect(await command.finish()).toEqual(FINISHED);
      expect(during).toBe(used.includes(key) ? `Runs are still using ${key}; try again once they finish` : "changed");
      expect(await change(key)).toBe("changed");
    }
  });

  it.each([{ runtime_tree_key: "opencode" }, { runtime_installation: "managed:2.0.0" }])("is told that its binding is incomplete, not that a runtime is changing: %o", async (binding) => {
    await setTrust("strict");
    expect(await withRuntimeKeyDrained("opencode", 0, () => runHostCommand(shell(binding))))
      .toMatchObject({ exit_code: 1, stdout: "", error: "Managed runtime binding requires both runtime key and installation." });
  });

  it("has its tree until it ends, and a rollback waits for that", async () => {
    await setTrust("strict");
    await installManaged("opencode", "1.0.0", "/bin/sh", "2026-12-01T00:00:00.000Z");
    await writeFile(join(tree, "payload"), "from the tree");
    const command = await start(shell(BOUND, untilTold(`cat '${join(tree, "payload")}'`)));
    const order: string[] = [];
    const rollback = withRuntimeKeyDrained("opencode", 60_000, () => { order.push("rollback"); return rollbackTool("opencode"); });
    const result = await command.finish();
    order.push("command ended");
    expect((await rollback)?.version).toBe("1.0.0");
    expect(result).toMatchObject({ exit_code: 0, stdout: "from the tree", error: null });
    expect(order).toEqual(["command ended", "rollback"]);
    expect(existsSync(tree)).toBe(false);
  });

  it.each<[string, (request: (script?: string) => Request) => Promise<unknown>, object]>([
    ["succeeds", (request) => runHostCommand(request()), FINISHED],
    ["is refused", (request) => withRuntimeKeyDrained("opencode", 0, () => runHostCommand(request())), refusedFor("opencode")],
    ["runs out of time", (request) => runHostCommand({ ...request(untilTold()), timeout_seconds: 0.1 }), { timed_out: true }],
    ["cannot be started", (request) => {
      // Gone since it was probed: a probe of it as it is now would refuse the command before that.
      vi.spyOn(readOnlyWorkspace, "probeReadOnlyWorkspace").mockResolvedValue({ supported: true, mechanism: "bwrap-v1", reason: null });
      vi.stubEnv("RAINVER_HOST_BWRAP", join(configDir, "missing"));
      return runHostCommand(request());
    }, { exit_code: 1, error: expect.stringContaining("ENOENT") }],
    ["throws", (request) => {
      vi.spyOn(readOnlyWorkspace, "probeReadOnlyWorkspace").mockRejectedValue(new Error("probe failed"));
      return runHostCommand(request()).catch((error: Error) => ({ thrown: error.message }));
    }, { thrown: "probe failed" }],
  ])("leaves its worktrees, repository and runtime free when it %s", async (_, act, outcome) => {
    // What a paired Host is sent for a Run with a read-only attachment, each in a worktree of its own.
    const [primary, attached] = [{ id: randomUUID(), generation: 1 }, { id: randomUUID(), generation: 1 }];
    await prepareWorktrees(primary, attached);
    const request = (script?: string) => shell({
      ...BOUND,
      workspace: { kind: "location", workspace_location_id: "location-1", execution_workspace: primary },
      workspace_access: [{ workspace_location_id: "location-1", execution_workspace: attached, access_mode: "read" }],
    }, script);
    /** What a branch alignment and a change to the runtime find; both need all of the command gone. */
    const held = async () => ({
      workspace: !free([workspaceDir], ["location-1"]),
      // Alone too: a running command uses its Location, a refusal whatever is leased.
      repository: !free([workspaceDir], []),
      runtime: await change("opencode") !== "changed",
    });
    const command = await start(request(untilTold()));
    const during = await held();
    await command.finish();
    expect(during).toEqual({ workspace: true, repository: true, runtime: true });

    expect(await act(request)).toMatchObject(outcome);
    expect(await held()).toEqual({ workspace: false, repository: false, runtime: false });
  });
});

/**
 * A command about an execution workspace runs in that worktree or nowhere: a
 * worktree that is lost or replaced never makes it run in the checkout.
 */
describe.skipIf(process.platform !== "linux")("a command in an execution workspace", () => {
  const ref = { id: randomUUID(), generation: 1 };
  let root: string;
  /** Where the command runs: a directory in the worktree, not its top. */
  let directory: string;
  beforeEach(async () => {
    await standInForBubblewrap();
    root = (await prepareWorktrees(ref))[0]!;
    directory = join(root, "app");
    await mkdir(directory);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  const shell = (script: string, uses: Partial<Request> = {}): Request => ({
    request_id: "command", timeout_seconds: 30, ...uses,
    workspace: { kind: "location", workspace_location_id: "location-1", execution_workspace: { ...ref, cwd_subpath: "app" } },
    command: ["/bin/sh", "-c", script],
  });

  it.each<[string, HostTrustMode, Partial<Request>, "--bind" | "--ro-bind"]>([
    ["to write on a strict Host", "strict", {}, "--bind"],
    ["to read on a strict Host when it is read-only", "strict", READ_ONLY, "--ro-bind"],
    ["to read on a paired Host when it is read-only", "trusted", READ_ONLY, "--ro-bind"],
  ])("is given its worktree and its own Git entry %s, and the shared Git directory only to read", async (_, trust, uses, access) => {
    await setTrust(trust);
    const namespace = vi.spyOn(strictNamespace, "buildStrictNamespaceCommand");
    const result = await runHostCommand(shell("pwd; git rev-parse --absolute-git-dir", uses));
    const shared = join(workspaceDir, ".git"), entry = result.stdout.split("\n")[1]!;
    expect(result).toMatchObject({ exit_code: 0, stdout: `${directory}\n${entry}\n`, error: null });
    expect(dirname(entry)).toBe(join(shared, "worktrees"));
    const { args } = namespace.mock.results[0]!.value as ReturnType<typeof strictNamespace.buildStrictNamespaceCommand>;
    const mounted = Object.fromEntries(args.flatMap((arg, index) => /^--(ro-)?bind$/.test(arg) ? [[args[index + 2]!, arg]] : []));
    expect(mounted).toMatchObject({ [root]: access, [directory]: access, [entry]: access, [shared]: "--ro-bind" });
    expect(Object.keys(mounted)).not.toContain(workspaceDir);
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ["is gone", () => rm(root, { recursive: true }), "execution_workspace_missing"],
    ["is a link to the checkout", async () => { await rm(root, { recursive: true }); await symlink(workspaceDir, root); }, "not a git worktree"],
    ["names the checkout's own Git directory", () => writeFile(join(root, ".git"), `gitdir: ${join(workspaceDir, ".git")}\n`), "not a git worktree"],
    ["has a link to the checkout where the command runs", async () => { await rm(directory, { recursive: true }); await symlink(workspaceDir, directory); }, "workspace_scope_symlink"],
  ])("runs nowhere when its worktree %s, before the command or while it is prepared", async (_, change, reason) => {
    const prepare = workspaceAttachments.existingWorkspaceAttachments;
    const preparing = vi.spyOn(workspaceAttachments, "existingWorkspaceAttachments")
      .mockImplementation(async (...input) => { await change(); return prepare(...input); });
    const request = shell("echo ran; : > ran");
    const since = await runHostCommand(request);
    preparing.mockRestore();
    expect(since).toEqual({ exit_code: 1, stdout: "", stderr: "", timed_out: false, error: expect.stringContaining(reason) });
    expect(await runHostCommand(request)).toEqual(since);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: workspaceDir, encoding: "utf8" })).toBe("");
    expect(free([workspaceDir], ["location-1"])).toBe(true);
  });

  /**
   * Its Location is registered through a link, which leads to the repository
   * its worktree is of, to a copy of that, or to nothing. An attachment names
   * the worktree's repository by its own path, so that one is held in any case.
   */
  type Place = "home" | "copy" | "nowhere";
  it.each<[string, (at: Place) => [Place, Place, Place], string]>([
    ["when it takes its leases", (at) => [at, "home", "home"], "execution_workspace_repository_unavailable"],
    ["at its first look at the worktree", (at) => ["home", at, "home"], "execution_workspace_missing"],
    ["at its later look at the worktree", (at) => ["home", "home", at], "execution_workspace_missing"],
  ])("runs only if its Location leads to its repository %s", async (_, places, whenNowhere) => {
    const attached = { id: randomUUID(), generation: 1 }, check = await checkLocationRepository(workspaceDir);
    if (check.kind !== "repository") throw new Error("fixture");
    await prepareExecutionWorkspace(check.repo, "location-2", attached, "checked-run");
    // The copy has an entry for the worktree too, so the worktree can be either repository's.
    // Its name holds `$&`, as any path may: `replace` would expand that in a replacement text, so `lead` passes a function.
    const link = join(configDir, "link"), copy = join(configDir, "copy$&"), pointer = await readFile(join(root, ".git"), "utf8");
    await cp(workspaceDir, copy, { recursive: true });
    await saveConfig({ ...await requireConfig(), workspaces: { "location-1": link, "location-2": workspaceDir } });
    const lead = async (place: Place) => {
      await rm(link, { force: true });
      if (place === "nowhere") return;
      const repository = place === "home" ? workspaceDir : copy;
      await symlink(repository, link);
      await writeFile(join(root, ".git"), pointer.replace(workspaceDir, () => repository));
    };
    const { holdRepositories } = repositoryGate, { existingWorkspaceAttachments } = workspaceAttachments;
    const run = async (held: Place, first: Place, later: Place) => {
      let leased = {};
      vi.spyOn(repositoryGate, "holdRepositories").mockImplementation(async (...input) => {
        const leases = await holdRepositories(...input);
        // Each is asked about alone, without the Locations: they are in use by now, a refusal whatever is leased.
        leased = { home: !free([workspaceDir], []), copy: !free([copy], []) };
        await lead(first);
        return leases;
      });
      vi.spyOn(workspaceAttachments, "existingWorkspaceAttachments").mockImplementation(async (...input) => {
        const prepared = await existingWorkspaceAttachments(...input);
        await lead(later);
        return prepared;
      });
      await rm(join(directory, "ran"), { force: true });
      await lead(held);
      const result = await runHostCommand(shell("pwd; : > ran", { workspace_access: [{ workspace_location_id: "location-2", execution_workspace: attached, access_mode: "write" }] }));
      return { ...result, ran: existsSync(join(directory, "ran")), leased, free: free([workspaceDir, copy], ["location-1", "location-2"]) };
    };
    for (const trust of ["trusted", "strict"] as const) {
      await setTrust(trust);
      for (const [at, refusal] of [["home", null], ["copy", "execution_workspace_repository_unavailable"], ["nowhere", whenNowhere]] as const) {
        expect(await run(...places(at)), `${at}, on a ${trust} Host`).toEqual({
          exit_code: refusal ? 1 : 0, stdout: refusal ? "" : `${directory}\n`, stderr: "", timed_out: false, error: refusal,
          // What it holds is decided when it takes its leases, whatever either look finds.
          ran: !refusal, leased: { home: true, copy: places(at)[0] === "copy" }, free: true,
        });
      }
    }
  });
});

/**
 * bubblewrap exits 1 if it cannot build the namespace, as `test -e` does for a
 * file that is not there. The namespace says on fd 3 that it is built, right
 * before the command is executed: only then is the exit code the command's.
 */
describe.skipIf(process.platform !== "linux").each<[string, HostTrustMode, Partial<Request>]>([
  ["a strict Host", "strict", {}],
  ["a paired Host, when it is read-only", "trusted", READ_ONLY],
])("a command in a namespace of %s", (_, trust, uses) => {
  const NOT_BUILT = "This command's isolation namespace failed to start.";
  beforeEach(async () => { await setTrust(trust); await writeFile(join(workspaceDir, "present"), ""); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  /** Runs it, and sees that nothing of it stays. */
  const run = async (command: string[], timeout_seconds = 30) => {
    const result = await runHostCommand({ request_id: "command", workspace_location_id: "location-1", command, timeout_seconds, ...uses });
    expect(free([workspaceDir], ["location-1"])).toBe(true);
    expect(existsSync(join(configDir, "commands", "command"))).toBe(false);
    return result;
  };
  const exists = (file: string) => run(["test", "-e", file]);
  const answer = (exit_code: number, rest: object = {}) => ({ exit_code, stdout: "", stderr: "", timed_out: false, error: null, ...rest });

  it("answers with the command's own exit code, output and limits once it is built", async () => {
    await standInForBubblewrap();
    expect(await exists("present")).toEqual(answer(0));
    expect(await exists("absent")).toEqual(answer(1));
    expect(await run(["/bin/sh", "-c", "echo out; echo err >&2; exit 7"])).toEqual(answer(7, { stdout: "out\n", stderr: "err\n" }));
    expect(await run(["/bin/sh", "-c", "kill -9 $$"])).toMatchObject({ error: null });
    expect(await run(["/bin/sh", "-c", "head -c 300000 /dev/zero"])).toMatchObject({ exit_code: 1, timed_out: false, error: "command_output_limit_exceeded" });
    expect(await run(["/bin/sh", "-c", "echo out; exec sleep 20"], 1)).toEqual(answer(1, { stdout: "out\n", timed_out: true }));
  });

  // The namespace says that it is built before the command is executed: that this fails is not the namespace's failure.
  it("answers with the shell's exit code for a command that does not exist", async () => {
    await standInForBubblewrap();
    expect(await run(["/missing/command"])).toEqual(answer(127, { stderr: expect.stringContaining("/missing/command") }));
  });

  // More than a pipe holds.
  it("neither passes on what the command writes to fd 3, nor blocks it", async () => {
    await standInForBubblewrap();
    expect(await run(["/bin/sh", "-c", "head -c 2000000 /dev/zero >&3; echo done"], 10)).toEqual(answer(0, { stdout: "done\n" }));
  });

  it.each<[string, string, object?]>([
    ["exits 1", 'echo "bwrap: setup failed" >&2; exit 1', { stderr: "bwrap: setup failed\n" }],
    ["exits 0", "exit 0"],
    ["is killed", "kill -9 $$"],
    ["exits after a part of the report", "printf rea >&3; exit 1"],
    ["reports something else, and goes on", "echo 'not ready' >&3; exec sleep 20"],
    // Not the command's output, so not a command that ran and printed too much.
    ["prints too much", "head -c 300000 /dev/zero; exit 1", { stdout: expect.any(String) }],
  ])("says that the namespace failed to start if bubblewrap %s", async (_, does, rest) => {
    await bubblewrapThat(does);
    // It is stopped if need be: in time, not by the limit.
    expect(await run(["test", "-e", "present"], 10)).toEqual(answer(1, { error: NOT_BUILT, ...rest }));
  });

  it("does not blame the namespace if the time limit comes first", async () => {
    await bubblewrapThat("exec sleep 20");
    expect(await run(["test", "-e", "present"], 0.5)).toEqual(answer(1, { timed_out: true }));
  });

  it("says why bubblewrap could not be started", async () => {
    await bubblewrapThat("");
    vi.stubEnv("RAINVER_HOST_BWRAP", join(configDir, "missing"));
    expect(await exists("present")).toEqual(answer(1, { error: expect.stringContaining("ENOENT") }));
  });

  it("takes a report that comes in parts", async () => {
    // As the namespace's shell does, but in two writes.
    await bubblewrapThat('while [ "$1" != -- ]; do shift; done; shift 5; printf rea >&3; sleep 0.2; printf \'dy\\n\' >&3; exec "$@"');
    expect(await exists("present")).toEqual(answer(0));
    expect(await exists("absent")).toEqual(answer(1));
  });

  it.runIf(process.env.PERSONAL_READONLY_OS === "1")("says so for the real bubblewrap", async () => {
    await bubblewrapThat('exec /usr/bin/bwrap --ro-bind /missing/source /mnt "$@"');
    expect(await exists("present")).toEqual(answer(1, { error: NOT_BUILT, stderr: expect.stringContaining("/missing/source") }));
  });
});

it("refuses incomplete output rather than reporting a successful verification", async () => {
  const result = await runHostCommand({
    request_id: "large-output", workspace_location_id: "location-1",
    command: [process.execPath, "-e", 'process.stdout.write("forbidden.txt\\n" + "allowed.txt\\n".repeat(30000))'],
    timeout_seconds: 30,
  });
  expect(result).toMatchObject({ exit_code: 1, error: "command_output_limit_exceeded" });
  expect(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(262144);
});
