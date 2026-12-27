import { ChildProcess, execFileSync } from "node:child_process";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasEnded } from "./support/processes.js";

/** Called once a command's own directory is made, the last thing that is prepared for it. */
const prepared = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, mkdir: async (...input: Parameters<typeof actual.mkdir>) => {
    const made = await actual.mkdir(...input);
    if (String(input[0]).endsWith("/commands/command")) prepared();
    return made;
  } };
});

/** Called once the daemon has made a list of all processes, before it reads what one of them is. */
const listed = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  const readdirSync = (...input: Parameters<typeof actual.readdirSync>) => {
    const entries = actual.readdirSync(...input);
    if (input[0] === "/proc") listed();
    return entries;
  };
  return { ...actual, readdirSync, default: { ...actual, readdirSync } };
});
const { existsSync, readdirSync, readFileSync, readlinkSync, writeFileSync } = await vi.importActual<typeof import("node:fs")>("node:fs");

/** A daemon's modules, fresh: a revoked process stays revoked, so no case may leave its own to another. */
async function startDaemon() {
  vi.resetModules();
  const { saveConfig } = await import("../src/config.js");
  const { runHostCommand } = await import("../src/commandRun.js");
  const { handleLaunch, stopAllRunsForRevocation } = await import("../src/execution.js");
  const { repositoryLeaseKey } = await import("../src/repositoryGate.js");
  return {
    saveConfig, runHostCommand, handleLaunch, stopAllRunsForRevocation, repositoryLeaseKey,
    locationLease: await import("../src/locationLease.js"),
    locationPlace: await import("../src/locationPlace.js"),
    processGroup: await import("../src/processGroup.js"),
    readOnlyWorkspace: await import("../src/readOnlyWorkspace.js"),
  };
}

/**
 * The control plane revokes a paired Host: the daemon stops what it runs and
 * starts nothing more. Every process here is one the case starts, and the
 * revocation is only the call the daemon makes for one.
 *
 * No wait is without a bound, because a test has no time limit of its own: a
 * command that is neither stopped nor refused fails its case, which then still
 * opens its gates and ends its processes and connections.
 */
describe.skipIf(process.platform !== "linux")("a command on a paired Host that is revoked", () => {
  let directory: string;
  let workspace: string;
  let daemon: Awaited<ReturnType<typeof startDaemon>>;
  let server: Server | undefined;
  const log = vi.fn<(line: string) => void>();
  const revoke = () => daemon.stopAllRunsForRevocation(log);
  const register = (server_url: string) => daemon.saveConfig({ server_url, host_id: "host-1", token: "secret-token", trust: "trusted", workspaces: { "location-1": workspace } });
  const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { timeout: 10_000, interval: 5 });

  /** What a case has started and has had no answer from. */
  const unanswered = new Set<Promise<unknown>>();
  const started = <T>(answer: Promise<T>): Promise<T> => {
    const over = () => { unanswered.delete(answer); };
    unanswered.add(answer);
    answer.then(over, over);
    return answer;
  };
  const answered = async <T>(answer: Promise<T>): Promise<T> => {
    await until(() => !unanswered.has(answer));
    return answer;
  };
  /** The same for what must have happened before the daemon goes on. */
  const untilNow = (check: () => boolean) => {
    for (const end = Date.now() + 10_000; !check();) {
      if (Date.now() > end) throw new Error("It did not happen in time.");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  };
  /** Every process of a case runs in its workspace, and only as long as this file is there. */
  const GOING = "while [ -e going ]; do sleep 0.01; done";
  const goingUntil = (file: string) => `while [ -e going ] && ! [ -e ${file} ]; do sleep 0.01; done`;
  const letEnd = () => rm(join(workspace, "going"), { force: true });
  const processes = () => readdirSync("/proc").filter((pid) => {
    try { return /^\d+$/.test(pid) && readlinkSync(`/proc/${pid}/cwd`).startsWith(directory); } catch { return false; }
  });
  /** The signals sent. Signal 0 is none: it asks whether a process group is there. */
  const sent = (kill: { mock: { calls: Array<Parameters<typeof process.kill>> } }) => kill.mock.calls.filter(([, signal]) => signal !== 0);
  const gates: Array<() => void> = [];
  /** What a branch alignment takes: the Location, and its repository. Null while a command has either. */
  const align = (locations = ["location-1"], repositories = [join(workspace, ".git")]) => {
    const open = daemon.locationLease.tryGateLocations(locations, repositories.map(daemon.repositoryLeaseKey), "alignment");
    if (open) gates.push(open);
    return open;
  };
  /** Nothing of the command is left: no process, no hold, and no directory of its own. */
  const nothingLeft = async (...held: Parameters<typeof align>) => {
    expect(processes()).toEqual([]);
    const open = align(...held);
    expect(open).not.toBeNull();
    open?.();
    expect(await readdir(join(directory, "config", "commands")).catch(() => [])).toEqual([]);
  };

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), "rainver-command-revocation-")));
    workspace = join(directory, "workspace");
    execFileSync("git", ["init", "-q", workspace]);
    await writeFile(join(workspace, "going"), "");
    vi.stubEnv("RAINVER_HOST_CONFIG_DIR", join(directory, "config"));
    daemon = await startDaemon();
    await register("http://127.0.0.1:1");
  });
  afterEach(async () => {
    try {
      for (const open of gates.splice(0)) open();
      await letEnd();
      await until(() => unanswered.size === 0 && processes().length === 0);
    } finally {
      unanswered.clear();
      if (server) {
        const closed = new Promise((resolve) => server!.close(resolve));
        server.closeAllConnections();
        await closed;
        server = undefined;
      }
      vi.useRealTimers();
      prepared.mockReset();
      listed.mockReset();
      log.mockReset();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  type Request = Parameters<typeof daemon.runHostCommand>[0];
  const request = (script: string, uses: Partial<Request> = {}): Request => ({
    request_id: "command", workspace: { kind: "location", workspace_location_id: "location-1" },
    command: ["/bin/sh", "-c", script], timeout_seconds: 30, ...uses,
  });
  const run = (script: string, uses: Partial<Request> = {}) => started(daemon.runHostCommand(request(script, uses), log));
  const refusal = (error: string) => ({ exit_code: 1, stdout: "", stderr: "", timed_out: false, error });
  const REVOKED = refusal("This host registration was revoked.");
  const READ_ONLY: Partial<Request> = { isolation: { sandbox_mode: "read_only", egress_profile: "none" } };
  const NOT_BUILT = "This command's isolation namespace failed to start.";
  /** Stands in for bubblewrap, as in commandRun.test.ts: a script that is given the same arguments. */
  const bubblewrapThat = async (does: string) => {
    const standIn = join(directory, "bwrap");
    await writeFile(standIn, `#!/bin/sh\n${does}\n`, { mode: 0o755 });
    vi.stubEnv("RAINVER_HOST_BWRAP", standIn);
    vi.spyOn(daemon.readOnlyWorkspace, "probeReadOnlyWorkspace").mockResolvedValue({ supported: true, mechanism: "bwrap-v1", reason: null });
  };
  const inScratch = (name: string) => existsSync(join(directory, "config", "commands", "command", name));
  const running = () => inScratch("running");

  it.each<[string, boolean, () => Promise<unknown>, object]>([
    ["waits for its Location", true, async () => {
      const open = align(["location-1"], [])!;
      const waiting = vi.spyOn(daemon.locationLease, "enterLocations");
      const answer = run(": > ran");
      await until(() => waiting.mock.calls.length > 0);
      revoke();
      open();
      return answer;
    }, REVOKED],
    ["has its repository looked up", true, () => {
      const { workspaceGitDirectory } = daemon.readOnlyWorkspace;
      vi.spyOn(daemon.readOnlyWorkspace, "workspaceGitDirectory").mockImplementation(async (cwd) => {
        const found = await workspaceGitDirectory(cwd);
        revoke();
        return found;
      });
      return run(": > ran");
    }, REVOKED],
    ["waits for its repository", true, async () => {
      const answer = run(": > ran");
      await until(() => daemon.locationLease.hasLeaseWaiters());
      revoke();
      return answer;
    }, refusal("workspace_repository_wait_cancelled")],
    ["waits for a worktree that is being changed", false, async () => {
      const { tryAcquireLease, releaseLocationLeases, worktreeLeaseKey, hasLeaseWaiters } = daemon.locationLease, worktree = worktreeLeaseKey("task:location-1:task");
      tryAcquireLease(worktree, "case");
      gates.push(() => releaseLocationLeases([worktree], "case"));
      const answer = run(": > ran", { workspace: { kind: "location", workspace_location_id: "location-1", worktree: { task_id: "task" } } });
      await until(hasLeaseWaiters);
      revoke();
      const refused = await answered(answer);
      gates.pop()!();
      return refused;
    }, REVOKED],
    ["is prepared, up to the last step", false, () => {
      prepared.mockImplementation(revoke);
      return run(": > ran");
    }, REVOKED],
    // As a revocation leaves it: the Host has no Location any more, which is not what the command is told.
    ["has its Location looked at for the last time", false, () => {
      const { lookAgain } = daemon.locationPlace;
      vi.spyOn(daemon.locationPlace, "lookAgain").mockImplementation(async (places) => {
        await rm(join(directory, "config", "config.json"));
        return lookAgain(places).finally(revoke);
      });
      return run(": > ran");
    }, REVOKED],
  ])("is not started if it %s", async (_, taken, revokeMeanwhile, refused) => {
    // Something else has its repository until after the answer: the command does not wait for that, nor keep its Location for it.
    const release = taken ? align([]) : null;
    expect(await answered(started(revokeMeanwhile()))).toEqual(refused);
    if (taken) await nothingLeft(["location-1"], []);
    release?.();
    await nothingLeft();
    expect(existsSync(join(workspace, "ran"))).toBe(false);
  });

  /**
   * A second process runs in the background and minds no SIGTERM. It has the
   * command's output open, so an answer means that the whole process group is
   * gone, not only the shell.
   */
  const inBackground = (first = "") => `trap "" TERM; (${first} : > "$HOME/running"; ${GOING}) &`;
  it.each<[string, string, Partial<Request>]>([
    ["runs natively", `${inBackground()} wait`, {}],
    ["runs in a read-only namespace", `${inBackground()} wait`, READ_ONLY],
    ["has not read all of its stdin", `${inBackground()} wait`, { stdin: "x".repeat(1 << 20) }],
    // No verdict: what it left running was cut off.
    ["has a shell that already succeeded", inBackground("while kill -0 $$ 2> /dev/null; do sleep 0.01; done;"), {}],
  ])("is stopped with its process group, as a failure, if it %s", async (_, script, uses) => {
    if (uses.isolation && process.env.PERSONAL_READONLY_OS !== "1") await bubblewrapThat('while [ "$1" != -- ]; do shift; done\nshift\nexec "$@"');
    const answer = run(script, uses);
    await until(running);
    revoke();
    expect(await answered(answer)).toEqual(REVOKED);
    expect(log).toHaveBeenCalledWith("command command: terminating because this host was revoked");
    await nothingLeft();
  });

  it("is stopped as any other, and told so, if its namespace is not built yet", async () => {
    await bubblewrapThat(`: > "$HOME/running"\n${GOING}`);
    const answer = run("echo ran", READ_ONLY);
    await until(running);
    revoke();
    expect(await answered(answer)).toEqual(REVOKED);
    await nothingLeft();
  });

  /**
   * Its shell succeeds and leaves a process behind that has none of its output
   * open. Told to end (SIGTERM), that one first says so, then waits.
   */
  const LEFT = `(trap ': > "$HOME/told"; ${GOING}; exit' TERM; : > "$HOME/running"; ${GOING})`;
  const LEAVES_IT = `${LEFT} < /dev/null > /dev/null 2>&1 & ${goingUntil('"$HOME/running"')}; echo $$`;
  /** Or one that starts it later, and ends. */
  const LEAVES_IT_TO_ANOTHER = `(${goingUntil("hand-over")}; ${LEFT} &) < /dev/null > /dev/null 2>&1 & echo $! > other; echo $$`;
  const handOver = () => {
    const other = Number(readFileSync(join(workspace, "other"), "utf8"));
    writeFileSync(join(workspace, "hand-over"), "");
    untilNow(() => running() && hasEnded(other));
  };
  const DONE = { exit_code: 0, timed_out: false, error: null };
  it.each<[string, string, () => unknown, object, NodeJS.Signals[]]>([
    ["succeeds once that has ended", LEAVES_IT, letEnd, DONE, ["SIGTERM"]],
    ["is stopped with it, as a failure, if it is revoked meanwhile", LEAVES_IT, revoke, { exit_code: 1, timed_out: false, error: REVOKED.error }, ["SIGTERM", "SIGKILL"]],
    ["does not miss what one of its processes started and left while the daemon looked at them", LEAVES_IT_TO_ANOTHER, letEnd, DONE, ["SIGTERM"]],
  ])("is not over while its process group is not, and %s", async (_, script, end, answer, signals) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const kill = vi.spyOn(process, "kill");
    if (script === LEAVES_IT_TO_ANOTHER) listed.mockImplementationOnce(handOver);
    const command = run(script);
    await until(() => inScratch("told"));
    // The command itself was in time.
    vi.advanceTimersByTime(30_000);
    expect(align(["location-1"], [])).toBeNull();
    expect(align([])).toBeNull();
    await end();
    const { stdout, ...result } = await answered(command);
    expect(result).toEqual({ stderr: "", ...answer });
    expect(sent(kill)).toEqual(signals.map((signal) => [-Number(stdout), signal]));
    expect(kill.mock.calls.filter(([pid]) => pid !== -Number(stdout))).toEqual([]);
    expect(listed.mock.results.filter(({ type }) => type === "throw")).toEqual([]);
    await nothingLeft();
  });

  it.each<[string, () => unknown, object]>([
    ["", () => {}, REVOKED],
    // The record was closed by the revocation, and that its signal fails comes after.
    [", which does not become what stopped it once a limit did", () => { vi.advanceTimersByTime(30_000); }, { ...DONE, stdout: "", stderr: "", timed_out: true }],
  ])("is not over while it runs, if it cannot be signalled%s", async (_, meanwhile, answer) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // A process of another user, such as one started with sudo. Whether it is there can still be asked.
    const { kill } = process;
    vi.spyOn(process, "kill").mockImplementation((pid) => {
      kill.call(process, pid, 0);
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    const direct = vi.spyOn(ChildProcess.prototype, "kill").mockReturnValue(false);
    const command = run(`: > "$HOME/running"; ${goingUntil("revoked")}; : > "$HOME/goes-on"; ${GOING}`);
    await until(running);
    meanwhile();
    // What Node does.
    direct.mockImplementation(function (this: ChildProcess) {
      this.emit("error", new Error("kill EPERM"));
      return false;
    });
    revoke();
    await writeFile(join(workspace, "revoked"), "");
    await until(() => inScratch("goes-on"));
    expect(align(["location-1"], [])).toBeNull();
    await letEnd();
    expect(await answered(command)).toEqual(answer);
    await nothingLeft();
  });

  it("gives no answer and keeps what it holds, if the rest of its process group cannot be confirmed gone", async () => {
    // Injected, as for a Run in ordinaryToolRunAccess.test.ts: a real process group does not fail this way on demand.
    vi.spyOn(daemon.processGroup, "settleProcessGroup").mockRejectedValueOnce(new Error("unreadable"));
    const answer = vi.fn();
    void daemon.runHostCommand(request("echo done"), log).then(answer, answer);
    await until(() => log.mock.calls.some(([line]) => line.includes("keeping what it holds: unreadable")));
    // Another command, in no Location, is run and answered meanwhile.
    expect(await answered(run("echo done", { request_id: "another", workspace: undefined, scratch_workspace: true }))).toMatchObject({ exit_code: 0, error: null });
    expect(answer).not.toHaveBeenCalled();
    expect(align(["location-1"], [])).toBeNull();
    expect(align([])).toBeNull();
  });

  // That is certain as soon as bubblewrap has ended. Only what it left behind is stopped by the revocation then.
  it("still says that its namespace failed to start, if it is revoked while its process group is not over", async () => {
    await bubblewrapThat(`${LEFT} < /dev/null > /dev/null 2>&1 3>&1 4>&1 & ${goingUntil('"$HOME/running"')}; exit 1`);
    const answer = run("echo ran", READ_ONLY);
    await until(() => inScratch("told"));
    revoke();
    expect(await answered(answer)).toEqual(refusal(NOT_BUILT));
    await nothingLeft();
  });

  /**
   * A process of another session has the output open, and fd 3 if there is one.
   * Only the command's group is stopped, so the command does not end before that
   * process does, and all it meets meanwhile is still in time. It does each thing
   * once, when a file asks for it, and then says so.
   */
  const once = (file: string, does: string) => `[ -e ${file} ] && ! [ -e "$HOME/${file}" ] && ${does} && : > "$HOME/${file}"`;
  const HELD_OPEN = `setsid sh -c ': > "$HOME/running"; while [ -e going ]; do ${once("loud", "head -c 1000000 /dev/zero")}; ${once("ready", "echo ready >&3")}; ${once("other", "echo other >&3")}; sleep 0.01; done' & wait`;
  const ask = async (file: string) => { await writeFile(join(workspace, file), ""); await until(() => inScratch(file)); };
  const TOO_MUCH = "command_output_limit_exceeded";
  const meets = {
    "time limit": () => { vi.advanceTimersByTime(30_000); },
    // Written in full, so the daemon has read all but what fits into a socket: more than the limit.
    "output limit": () => ask("loud"),
    // Not the report of a namespace that is built. That the daemon has read it shows in its signal, which `meetAll` waits for.
    "other report": () => ask("other"),
    revocation: revoke,
  };
  type Met = Array<keyof typeof meets>;
  /** Meets each in turn, and sees that each stops the command unless it was revoked before. */
  const meetAll = async (met: Met) => {
    const kill = vi.spyOn(process, "kill");
    for (const [index, each] of met.entries()) {
      const before = sent(kill).length;
      await meets[each]();
      const signals = met.slice(0, index).includes("revocation") ? [] : ["SIGKILL"];
      await until(() => sent(kill).length >= before + signals.length);
      expect(sent(kill).slice(before).map(([, signal]) => signal)).toEqual(signals);
    }
  };
  /** The answer once that process ends too. */
  const answerOf = async (command: ReturnType<typeof run>) => {
    await letEnd();
    const { stdout, ...result } = await answered(command);
    expect(stdout.length).toBeLessThanOrEqual(256 * 1024);
    await nothingLeft();
    return result;
  };
  const stopped = (timed_out: boolean, error: string | null) => ({ exit_code: 1, stderr: "", timed_out, error });

  // What it answers, and what if it was never executed because its namespace was not built.
  describe.each<[Met, object, object]>([
    [["time limit", "output limit"], stopped(true, TOO_MUCH), stopped(true, null)],
    [["output limit", "time limit"], stopped(true, TOO_MUCH), stopped(true, NOT_BUILT)],
    [["output limit", "revocation"], stopped(false, TOO_MUCH), stopped(false, NOT_BUILT)],
    [["time limit", "output limit", "revocation"], stopped(true, TOO_MUCH), stopped(true, null)],
    [["output limit", "time limit", "revocation"], stopped(true, TOO_MUCH), stopped(true, NOT_BUILT)],
    [["time limit", "revocation", "output limit"], stopped(true, null), stopped(true, null)],
    [["output limit", "revocation", "time limit"], stopped(false, TOO_MUCH), stopped(false, NOT_BUILT)],
    [["revocation", "time limit", "output limit"], stopped(false, REVOKED.error), stopped(false, REVOKED.error)],
    [["revocation", "output limit", "time limit"], stopped(false, REVOKED.error), stopped(false, REVOKED.error)],
  ])("answers for each limit it met before a revocation, else for that: %j", (met, answer, notBuilt) => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });

    it("natively", async () => {
      const command = run(HELD_OPEN);
      await until(running);
      await meetAll(met);
      expect(await answerOf(command)).toEqual(answer);
    });

    // The report has a stream of its own: that it is read after all else says nothing about when the namespace was built.
    it.each([
      ["in a namespace that is built, which is read last", true],
      ["in a namespace that is not built", false],
    ])("%s", async (_, built) => {
      await bubblewrapThat(HELD_OPEN);
      const command = run("echo ran", READ_ONLY);
      await until(running);
      await meetAll(met);
      if (built) await ask("ready");
      expect(await answerOf(command)).toEqual(built ? answer : notBuilt);
    });
  });

  it.each<[Met, object]>([
    [["other report", "time limit"], stopped(true, NOT_BUILT)],
    [["time limit", "other report"], stopped(true, null)],
    [["other report", "output limit"], stopped(false, NOT_BUILT)],
    [["other report", "revocation"], stopped(false, NOT_BUILT)],
  ])("answers for what stopped it first, if its namespace reports something else: %j", async (met, answer) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await bubblewrapThat(HELD_OPEN);
    const command = run("echo ran", READ_ONLY);
    await until(running);
    await meetAll(met);
    expect(await answerOf(command)).toEqual(answer);
  });

  it.each<[string, string, Partial<Request>, object, boolean]>([
    ["succeeded", "echo done", {}, { exit_code: 0, stdout: "done\n", timed_out: false, error: null }, false],
    ["succeeded and left a process behind", `(${GOING}) < /dev/null > /dev/null 2>&1 & echo done`, {}, { exit_code: 0, stdout: "done\n", timed_out: false, error: null }, true],
    ["ran out of time", GOING, { timeout_seconds: 0.1 }, { exit_code: 1, timed_out: true, error: null }, true],
    ["printed too much", "head -c 300000 /dev/zero", {}, { exit_code: 1, timed_out: false, error: TOO_MUCH }, true],
    ["could not be started", "", { command: ["/missing/command"] }, { exit_code: 1, timed_out: false, error: expect.stringContaining("ENOENT") }, false],
  ])("keeps its answer if it %s before, and nothing is signalled any more", async (_, script, uses, answer, signalled) => {
    const kill = vi.spyOn(process, "kill");
    expect(await answered(run(script, uses))).toMatchObject(answer);
    // Only ever a process group, and none if there is none.
    expect(kill.mock.calls.filter(([pid]) => !(pid < -1))).toEqual([]);
    expect(sent(kill).length > 0).toBe(signalled);
    await nothingLeft();
    kill.mockClear();
    revoke();
    expect(kill).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("has a Run that prepares its worktree not wait for the one in it any more", async () => {
    const { acquireLocationLeases, hasLeaseWaiters, isLeaseBusy, releaseLocationLeases, worktreeLeaseKey } = daemon.locationLease;
    const { prepareExecutionWorkspace } = await import("../src/executionWorkspace.js"), taskWorktree = await import("../src/taskWorktree.js");
    execFileSync("git", ["-c", "user.name=Person", "-c", "user.email=person@example.test", "commit", "-q", "--allow-empty", "-m", "first"], { cwd: workspace });
    const check = await taskWorktree.checkLocationRepository(workspace);
    if (check.kind !== "repository") throw new Error("not a repository");
    const ref = { id: "11111111-2222-4333-8444-555555555555", generation: 1, sync_to_target: true, baseline_mode: "committed" as const };
    await prepareExecutionWorkspace(check.repo, "location-1", ref, "earlier");
    const key = `workspace:${ref.id}:1`, task = taskWorktree.taskLeaseKey("location-1", key), own = worktreeLeaseKey(task), record = join("task-records", "location-1", `${key}.json`);
    // No Run is recorded in it, so it is brought up to date, for which the Run gives its worktree back and asks for it again.
    await rm(join(directory, "config", record));
    const { readJson } = taskWorktree;
    let command: Promise<unknown> | undefined;
    vi.spyOn(taskWorktree, "readJson").mockImplementation(async (path) => {
      const found = await readJson(path);
      if (path.endsWith(record) && !command) {
        revoke();
        // Whoever is still to have the worktree next: the revocation cancels only waits that have begun.
        gates.push(() => releaseLocationLeases([own], "command"));
        command = acquireLocationLeases([], { runId: "command", launchId: "command" }, () => {}, [own]);
      }
      return found;
    });
    const complete = await answered(started(new Promise<unknown>((resolve, reject) => {
      daemon.handleLaunch({ run_id: "run-1", launch_id: "run-1", argv: ["true"], workspace: { kind: "location", workspace_location_id: "location-1", execution_workspace: ref } },
        (frame) => { if (frame.type === "complete") resolve(frame); }, log).catch(reject);
    })));
    expect(complete).toMatchObject({ exit_code: 1, error: "This run was stopped before it started." });
    expect(await command).toBe("acquired");
    await until(() => !isLeaseBusy(task));
    expect([hasLeaseWaiters(), isLeaseBusy(own)]).toEqual([false, true]);
  });

  it("is stopped together with a Run, and a Run sent later is refused", async () => {
    // Takes what the stopped Run still delivers.
    server = createServer((incoming, response) => { incoming.resume(); response.end("{}"); });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    await register(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const launch = (run_id: string, script: string) => started(new Promise<unknown>((resolve, reject) => {
      daemon.handleLaunch({ run_id, launch_id: run_id, workspace: { kind: "location", workspace_location_id: "location-1" }, argv: ["/bin/sh", "-c", script] },
        (frame) => { if (frame.type === "complete") resolve(frame); }, log).catch(reject);
    }));
    const command = run(`${inBackground()} wait`);
    const first = launch("run-1", `trap "" TERM; : > run-1; ${GOING}`);
    await until(() => running() && existsSync(join(workspace, "run-1")));
    revoke();
    expect(await answered(command)).toEqual(REVOKED);
    expect(await answered(first)).toMatchObject({ exit_code: 1, timed_out: false });
    expect(await answered(launch("run-2", ": > ran"))).toMatchObject({ exit_code: 1, error: REVOKED.error });
    expect(existsSync(join(workspace, "ran"))).toBe(false);
  });
});
