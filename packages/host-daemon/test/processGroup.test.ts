import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { childProcessGroups, killProcessGroup, processGroupState, settleProcessGroup } from "../src/processGroup.js";

const FIXTURE = fileURLToPath(new URL("./support/processGroupFixture.py", import.meta.url));

/**
 * What the daemon is told when it lists all processes, when it reads one of them,
 * and when it reads about itself and the mount of `/proc`. By default that is a
 * `/proc` that shows everything, whatever the machine's own hides: process 1 is
 * made up, and the mount has no `hidepid`. All else in it is real. A case that
 * has the daemon told otherwise starts from there, and `seeAgain` leads back.
 */
const { proc, mounted, hiding } = vi.hoisted(() => ({
  proc: {
    isOfCase: (_pid: string): boolean => true,
    list: vi.fn((processes: string[]) => processes),
    read: vi.fn((stat: string, _pid: number) => stat),
    self: vi.fn((content: string, _file: string) => content),
  },
  /** `/proc` as mounted with that `hidepid` and `gid`, and no other. The options are those of the procfs itself. */
  mounted: (type: string, ...options: string[]) => (content: string, file: string) =>
    file !== "mountinfo" ? content : content.replace(/ - proc (\S+) (\S+)$/gm, (_, source: string, own: string) =>
      ` - ${type} ${source} ${[...own.split(",").filter((option) => !/^(hidepid|gid)=/.test(option)), ...options].join(",")}`),
  /** What a machine tells whose own `/proc` hides processes. Each one here does, so that a view which keeps that shows. */
  hiding: (content: string) => content.replace(/ - proc (\S+) (\S+)$/gm, " - proc $1 hidepid=2,gid=5,$2"),
}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  const readdirSync = (...input: Parameters<typeof actual.readdirSync>) =>
    input[0] === "/proc" ? proc.list(["1", ...actual.readdirSync("/proc").filter((pid) => pid !== "1" && proc.isOfCase(pid))]) : actual.readdirSync(...input);
  const readFileSync = (...input: Parameters<typeof actual.readFileSync>) => {
    const [, of, file] = /^\/proc\/(\d+|self)\/(.+)$/.exec(String(input[0])) ?? [];
    if (of === "1" && file === "stat") return proc.read("1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1", 1);
    const content = actual.readFileSync(...input);
    if (of === "self") return proc.self(mounted("proc")(hiding(String(content)), file!), file!);
    return file === "stat" ? proc.read(String(content), Number(of)) : content;
  };
  return { ...actual, readdirSync, readFileSync, default: { ...actual, readdirSync, readFileSync } };
});
const { existsSync, readdirSync, readFileSync } = await vi.importActual<typeof import("node:fs")>("node:fs");

/**
 * Real processes, all started by the case that looks at them. What else runs on
 * the machine is left out of the list, except where a case says so: it could end
 * just then and leave an answer open.
 *
 * No wait is without a bound, because a test has no time limit of its own. A
 * case that fails leaves nothing to the next one, whatever process 1 does: a
 * process is either a child of this one that starts no other, or a descendant of
 * `support/processGroupFixture.py`, which ends and reaps all of its own and
 * tells by its exit code that none is left. No other process is signalled, by the
 * case or by the daemon (`send`).
 */
describe.skipIf(process.platform !== "linux")("what is left of a process group", () => {
  let directory: string;
  const reallyKill = process.kill.bind(process);
  let kill: MockInstance<typeof process.kill>;
  /** Single processes, and the fixtures (see there) with what they and all of theirs wrote to stderr. That is waited for until `due`. */
  const started: ChildProcess[] = [];
  const fixtures: Array<{ keeper: ChildProcess; said: string; closed: boolean; due: number }> = [];
  const log = vi.fn<(line: string) => void>();
  const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { timeout: 10_000, interval: 5 });
  /** The same for what must have happened before the daemon goes on. */
  const untilNow = (check: () => boolean) => {
    for (const end = Date.now() + 10_000; !check();) {
      if (Date.now() > end) throw new Error("It did not happen in time.");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  };
  /** The number of a process, once it wrote that to a file. */
  const written = (file: string) => {
    try {
      return Number(readFileSync(join(directory, file), "utf8"));
    } catch { return undefined; }
  };
  /** State, parent, process group and session of a process, or nothing if it is gone. */
  const about = (pid: number | string | undefined) => {
    try {
      const [state, ppid, pgrp, session] = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ");
      return { state, ppid: Number(ppid), pgrp: Number(pgrp), session: Number(session) };
    } catch { return undefined; }
  };
  /** A line of `/proc/<pid>/stat` with other fields, counted from 1 as in proc(5). */
  const having = (stat: string, fields: Record<number, string>) => stat.split(" ").map((field, index) => fields[index + 1] ?? field).join(" ");
  const states = (pgid: number) => readdirSync("/proc").map(about).flatMap((each) => each?.pgrp === pgid ? [each.state] : []);

  /** One process that starts no other. It runs and leads its group, if any, by the time this returns. */
  const start = (command: string, args: string[] = [], detached = true) => {
    const child = spawn(command, args, { cwd: directory, detached, stdio: "ignore" });
    started.push(child);
    return child;
  };
  const over = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
  /** Whether it is a process of this case: a child that was not reaped, or a descendant of one. */
  const isOurs = (pid = 0): boolean =>
    pid > 0 && ([...started, ...fixtures.map(({ keeper }) => keeper)].some((child) => child.pid === pid && !over(child)) || isOurs(about(pid)?.ppid));
  /** What `kill` does, for a process or group of this case only. Asking for one is no signal. */
  const send: typeof process.kill = (pid, signal) => {
    if (signal !== 0 && !isOurs(Math.abs(pid))) throw new Error(`Not a process of this case: ${pid}`);
    return reallyKill(pid, signal);
  };
  /** A fixture as it is waited for. */
  const watch = (keeper: ChildProcess) => {
    const fixture = { keeper, said: "", closed: false, due: Infinity };
    // Then stderr is closed as well, unless a process is left that has it.
    keeper.on("exit", () => { fixture.due = Math.min(fixture.due, Date.now() + 500); });
    keeper.on("close", () => { fixture.closed = true; });
    keeper.stderr?.setEncoding("utf8").on("data", (text: string) => { fixture.said += text; });
    return fixture;
  };
  /**
   * The number of a group whose leader has ended and stays a zombie until the
   * fixture ends. `stubborn` is one more process of it, which minds no SIGTERM.
   * Throws as soon as the fixture fails, with what it said. `before` is Python
   * that runs ahead of it, in the same process.
   */
  const unreaped = async (wanted: string[] = [], before?: string) => {
    const script = before ? ["-c", `${before}\nimport runpy, sys\nrunpy.run_path(sys.argv.pop(1), run_name="__main__")`, FIXTURE] : [FIXTURE];
    const keeper = spawn("python3", ["-I", ...script, ...wanted], { cwd: directory, detached: true, stdio: ["pipe", "ignore", "pipe"] });
    const fixture = watch(keeper);
    let notStarted: Error | undefined;
    keeper.on("error", (error) => { notStarted = error; });
    if (keeper.pid !== undefined) fixtures.push(fixture);
    const ready = () => about(written("leader"))?.state === "Z" && (!wanted.includes("stubborn") || written("stubborn") !== undefined);
    await until(() => notStarted !== undefined || fixture.said !== "" || isDone(fixture) || ready());
    if (notStarted) throw notStarted;
    if (fixture.said || isDone(fixture)) throw new Error(`The fixture failed: ${fixture.said || JSON.stringify(endOf(fixture))}`);
    return written("leader")!;
  };
  const isDone = ({ closed, due }: (typeof fixtures)[number]) => closed || Date.now() >= due;
  /** How a fixture ended. It has closed once no process is left that has its stderr. With 0 it has seen that none is left of its own, no zombie either. */
  const endOf = ({ keeper, closed, said }: (typeof fixtures)[number]) => ({ exitCode: keeper.exitCode, signal: keeper.signalCode, closed, said });
  const ENDED_WELL = { exitCode: 0, signal: null, closed: true, said: "" };
  /** Has the fixtures end all of theirs, and tells how they ended. For one that is late it does not wait again when called again. */
  const endFixtures = async () => {
    for (const fixture of fixtures) {
      fixture.keeper.stdin!.end();
      // Longer than the keeper takes to give up, and to say why.
      fixture.due = Math.min(fixture.due, Date.now() + 8_000);
    }
    await until(() => fixtures.every(isDone));
    const ends = fixtures.map(endOf);
    if (!ends.every(({ closed }) => closed)) throw new Error(`Not all processes of the fixtures have ended in time: ${JSON.stringify(ends)}`);
    return ends;
  };
  /** Lets go of the fixtures. One that has not closed is long overdue: its own have ended without it, at the end of their stdin. */
  const releaseFixtures = () => {
    for (const { keeper, closed } of fixtures.splice(0)) {
      if (closed) continue;
      keeper.kill("SIGKILL");
      keeper.stderr!.destroy();
    }
  };
  /**
   * Has the processes of a group hand over to each other: whenever the daemon has
   * made its list, the one that runs starts the next one and is `then` no longer
   * a running member. The daemon sees neither run, for as long as it looks.
   */
  const relay = async (then: "reaped" | "zombie" | "elsewhere", ...also: string[]) => {
    const pgid = await unreaped([then === "elsewhere" ? "relay-setsid" : "relay-exit", ...then === "zombie" ? ["--unreaped"] : [], ...also]);
    // Each waits for its turn, and has not ended until then.
    const waits = (turn: number) => /^[^ZX]$/.test(about(written(`member${turn}`))?.state ?? "");
    await until(() => waits(1));
    let turn = 0;
    proc.list.mockImplementation((processes) => {
      const pid = written(`member${turn += 1}`)!;
      send(pid, "SIGCONT");
      untilNow(() => {
        const now = about(pid);
        return waits(turn + 1) && (then === "reaped" ? !now : then === "zombie" ? now?.state === "Z" : now?.session === pid);
      });
      return processes;
    });
    /** The process whose turn it is has not ended, and is in the group. */
    const running = () => waits(turn + 1) && about(written(`member${turn + 1}`))!.pgrp === pgid;
    return { pgid, running };
  };

  const failing = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
  /** The signals sent. Signal 0 is none: it asks whether the group is there. */
  const sent = () => kill.mock.calls.filter(([, signal]) => signal !== 0);
  /** What the daemon waits for. */
  const waiting = new Set<Promise<void>>();
  const settling = (group: ChildProcess | number, graceMs = 100) => {
    const settlement = settleProcessGroup(group, log, { graceMs, pollMs: 5 });
    const end = () => { waiting.delete(settlement); };
    waiting.add(settlement);
    settlement.then(end, end);
    return settlement;
  };
  const settled = async (settlement: Promise<void>) => {
    await until(() => !waiting.has(settlement));
    await settlement;
  };
  /** It goes on looking after it has sent everything it has, and is not done. */
  const goesOnWaiting = async (settlement: Promise<void>) => {
    await until(() => sent().some(([, signal]) => signal === "SIGKILL"));
    const looks = proc.list.mock.calls.length;
    await until(() => !waiting.has(settlement) || proc.list.mock.calls.length > looks + 5);
    expect(waiting.has(settlement)).toBe(true);
  };
  const seeAgain = () => { for (const mock of [proc.list, proc.read, proc.self]) mock.mockReset(); };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "rainver-process-group-"));
    kill = vi.spyOn(process, "kill").mockImplementation(send);
    proc.isOfCase = (pid) => pid === String(process.pid) || isOurs(Number(pid));
  });
  afterEach(async () => {
    try {
      // What the daemon still waits for has to see how things are, and of this case. The clock is the real one again, too.
      vi.restoreAllMocks();
      kill = vi.spyOn(process, "kill").mockImplementation(send);
      seeAgain();
      for (const child of started) child.kill("SIGKILL");
      expect(await endFixtures()).toEqual(fixtures.map(() => ENDED_WELL));
      await until(() => started.every(over) && waiting.size === 0);
    } finally {
      releaseFixtures();
      // Whatever went wrong, the daemon does not go on looking: it is told that all groups are gone.
      kill.mockReset().mockImplementation(failing("ESRCH"));
      await until(() => waiting.size === 0);
      started.length = 0;
      waiting.clear();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      // Once more: that end was looked at, too.
      seeAgain();
      log.mockReset();
      await rm(directory, { recursive: true, force: true });
    }
  });

  /** All that fixtures have started, as far as it told its number. */
  const told = () => readdirSync(directory).map(written);

  it("is looked at in processes that all are ended and reaped, whatever they are called and also if one is stopped", async () => {
    // 16 bytes, of which the kernel keeps 15: that ends within a character.
    const name = 'import ctypes; assert ctypes.CDLL(None).prctl(15, "a测试进程名".encode(), 0, 0, 0) == 0';
    await unreaped(["--unreaped", "stubborn", "relay-setsid"], name);
    await until(() => written("member1") !== undefined);
    expect(readFileSync(`/proc/${written("member1")}/comm`).toString("latin1")).toBe(`${Buffer.from("a测试进程名").subarray(0, 15).toString("latin1")}\n`);
    send(written("member1")!, "SIGSTOP");
    await until(() => about(written("member1"))?.state === "T");
    const pids = told();
    expect(pids).toHaveLength(3);
    expect(await endFixtures()).toEqual([ENDED_WELL]);
    expect(pids.filter(about)).toEqual([]);
  });

  it("is not looked at if /proc is of another PID namespace, and no process is started for that", async () => {
    // As that of an ancestor tells it.
    const foreign = `
import builtins, io, os
real, status = open, b"Name:\\tpython3\\nNSpid:\\t99999999\\t%d\\n" % os.getpid()
builtins.open = lambda file, *how, **more: io.BytesIO(status) if file == "/proc/self/status" else real(file, *how, **more)
def fork(): raise AssertionError("It started a process.")
os.fork = fork`;
    await expect(unreaped(["stubborn"], foreign)).rejects.toThrow("/proc is not of the PID namespace of the test: nothing was started.");
    expect(await endFixtures()).toEqual([{ ...ENDED_WELL, exitCode: 1, said: expect.not.stringContaining("Traceback") }]);
    expect(told()).toEqual([]);
    fixtures.length = 0;
  });

  it("is not waited for if a process of the fixture fails, which says why and still ends the others", async () => {
    // Two were started before the leader starts any. Its second one is not.
    const noMore = `
import os
real, forks = os.fork, []
def fork():
    forks.append(1)
    if len(forks) == 4: raise BlockingIOError("no more processes")
    return real()
os.fork = fork`;
    await expect(unreaped(["relay-exit", "stubborn"], noMore)).rejects.toThrow("The fixture failed: Traceback");
    await until(() => written("member1") !== undefined);
    const pids = told();
    expect(pids).toHaveLength(2);
    expect(await endFixtures()).toEqual([{ ...ENDED_WELL, exitCode: 1, said: expect.stringContaining("BlockingIOError: no more processes") }]);
    expect(pids.filter(about)).toEqual([]);
    fixtures.length = 0;
  });

  it("is not waited for without end if a keeper is late, or has ended while something still has its stderr", async () => {
    // Long ago, so that nothing is waited for by the real clock if this fails.
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    // No processes: only what is seen of two keepers, neither of which ever closes.
    const keeper = () => Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, signalCode: null, kill: vi.fn(),
    });
    const late = keeper();
    const gone = keeper();
    fixtures.push(...[late, gone].map((each) => watch(each as unknown as ChildProcess)));
    const failure = () => endFixtures().then(() => "none", ({ message }: Error) => message);
    const doneAt = (time: number) => {
      now = time;
      return fixtures.map(isDone);
    };
    const first = failure();
    expect(doneAt(1_000)).toEqual([false, false]);
    gone.stderr.write("why");
    gone.exitCode = 1;
    gone.emit("exit", 1, null);
    expect(doneAt(1_499)).toEqual([false, false]);
    // To ask once more gives neither more time.
    const second = failure();
    expect(doneAt(1_500)).toEqual([false, true]);
    expect(doneAt(7_999)).toEqual([false, true]);
    expect(doneAt(8_000)).toEqual([true, true]);
    const ends = [{ ...ENDED_WELL, exitCode: null, closed: false }, { ...ENDED_WELL, exitCode: 1, closed: false, said: "why" }];
    const told = `Not all processes of the fixtures have ended in time: ${JSON.stringify(ends)}`;
    expect([await first, await second, await failure()]).toEqual([told, told, told]);
    releaseFixtures();
    expect(fixtures).toEqual([]);
    for (const each of [late, gone]) {
      expect(each.stdin.writableEnded).toBe(true);
      expect(each.stderr.destroyed).toBe(true);
      expect(each.kill.mock.calls).toEqual([["SIGKILL"]]);
    }
  });

  it("is not waited for if the fixture cannot be started", async () => {
    vi.stubEnv("PATH", directory);
    await expect(unreaped()).rejects.toThrow("ENOENT");
    expect(fixtures).toEqual([]);
  });

  it("is gone once its last process was reaped, which takes no look at any process", async () => {
    const child = start("true");
    await until(() => over(child));
    expect(processGroupState(child.pid!)).toBe("gone");
    await settled(settling(child));
    expect(proc.list).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);
  });

  it("is alive while a process of it runs, also one that is not the daemon's to signal, or whose main thread has ended", async () => {
    const child = start("sleep", ["60"]);
    expect(processGroupState(child.pid!)).toBe("alive");
    kill.mockImplementationOnce(failing("EPERM"));
    expect(processGroupState(child.pid!)).toBe("alive");
    // Reads as a zombie, with another thread.
    proc.read.mockImplementation((stat, pid) => pid === child.pid ? having(stat, { 3: "Z", 20: "2" }) : stat);
    proc.list.mockImplementation((processes) => processes.filter((pid) => ["1", String(child.pid)].includes(pid)));
    expect(processGroupState(child.pid!)).toBe("alive");
  });

  it.each<[string, "reaped" | "zombie" | "elsewhere"]>([
    ["ends and is reaped", "reaped"],
    ["ends and is not reaped", "zombie"],
    // As a shell does that starts something in the background and becomes a daemon.
    ["leaves the group", "elsewhere"],
  ])("is not over while its processes hand over to each other, and each %s just as the daemon looks at them", async (_, then) => {
    const { pgid, running } = await relay(then);
    expect(processGroupState(pgid)).toBe("unknown");
    expect(running()).toBe(true);
    expect(proc.list.mock.results.map(({ type }) => type)).toEqual(["return", "return"]);
    seeAgain();
    expect(processGroupState(pgid)).toBe("alive");
  });

  it("is not over because SIGKILL was sent, which reaches those only that are the daemon's to signal", async () => {
    const { pgid, running } = await relay("reaped", "stubborn");
    const stubborn = written("stubborn")!;
    // As if all others were another user's. `kill` succeeds if it reached one.
    kill.mockImplementation((pid, signal) => send(signal === "SIGKILL" ? stubborn : pid, signal));
    const settlement = settling(pgid);
    await goesOnWaiting(settlement);
    expect(sent()).toEqual([[-pgid, "SIGTERM"], [-pgid, "SIGKILL"]]);
    await until(() => !about(stubborn));
    expect(running()).toBe(true);
    expect(proc.list.mock.results.filter(({ type }) => type === "throw")).toEqual([]);
    seeAgain();
    expect(processGroupState(pgid)).toBe("alive");
    await endFixtures();
    await settled(settlement);
  });

  it("has ended when only zombies are left, which are sent no signal and need not be reaped", async () => {
    const pgid = await unreaped();
    expect(processGroupState(pgid)).toBe("ended");
    await settled(settling(pgid));
    expect(sent()).toEqual([]);
    expect(states(pgid)).toEqual(["Z"]);
  });

  it("is waited for only until its processes have ended, not until somebody reaps them", async () => {
    const pgid = await unreaped(["--unreaped", "stubborn"]);
    await settled(settling(pgid));
    expect(sent()).toEqual([[-pgid, "SIGTERM"], [-pgid, "SIGKILL"]]);
    expect(states(pgid)).toEqual(["Z", "Z"]);
    expect(log.mock.calls).toEqual([[expect.stringContaining(`process group ${pgid} `)]]);
  });

  it("has ended whatever other processes have come and gone since the daemon looked before", async () => {
    const pgid = await unreaped();
    const other = String(start("sleep", ["60"], false).pid);
    proc.list.mockImplementationOnce((processes) => [...processes.filter((pid) => pid !== other), "99999999"]);
    expect(processGroupState(pgid)).toBe("ended");
    expect(proc.list.mock.results.map(({ value }) => (value as string[]).includes(other))).toEqual([false, true]);
  });

  it.each<[string, () => unknown]>([
    ["list all processes", () => proc.list.mockImplementation(failing("EMFILE"))],
    // It can have been one of this group, that started one more.
    ["read a process that was there when it made its list", () => proc.list.mockImplementation((processes) => [...processes, "99999999"])],
    ["read a process that is there", () => proc.read.mockImplementation((stat, pid) => pid === process.pid ? failing("EPERM")() : stat)],
    ["read a process before it was released", () => proc.read.mockImplementation((stat, pid) => pid === process.pid ? having(stat, { 3: "X", 4: "0", 5: "-1", 6: "-1" }) : stat)],
    // One that was started, and has ended, since the one before it with this number was read.
    ["see a zombie before it was one", () => { let starts = 0; proc.read.mockImplementation((stat, pid) => pid === written("leader") ? having(stat, { 22: String(starts += 1) }) : stat); }],
  ])("is not known to be over if the daemon could not %s, also after SIGKILL, and is once it can", async (_, fail) => {
    const pgid = await unreaped();
    fail();
    expect(processGroupState(pgid)).toBe("unknown");
    const settlement = settling(pgid);
    await goesOnWaiting(settlement);
    seeAgain();
    await settled(settlement);
    expect(states(pgid)).toEqual(["Z"]);
  });

  it.each([[], ["hidepid=0"], ["hidepid=off"], ["hidepid=1"], ["gid=4", "hidepid=1"], ["hidepid=noaccess"]].map((options) => ({ options })))("has ended if /proc is mounted with $options, which lists every process, once each can be read", async ({ options }) => {
    const pgid = await unreaped();
    proc.self.mockImplementation(mounted("proc", ...options));
    // As hidepid=1 does with another user's, except for a daemon of its `gid`.
    proc.read.mockImplementation((stat, pid) => pid === 1 ? failing("EPERM")() : stat);
    expect(processGroupState(pgid)).toBe("unknown");
    const settlement = settling(pgid);
    await goesOnWaiting(settlement);
    proc.read.mockReset();
    expect(processGroupState(pgid)).toBe("ended");
    // Of the options that tell what is hidden the daemon has seen these only, and none of the machine's.
    const seen = proc.self.mock.results.flatMap(({ value }) => / - proc \S+ (\S+)$/m.exec(String(value))?.[1] ?? [])[0]!;
    expect(seen.split(",").filter((option) => /^(hidepid|gid)=/.test(option))).toEqual(options);
    await settled(settlement);
    expect(states(pgid)).toEqual(["Z"]);
  });

  it.each<[string, (content: string, file: string) => string]>([
    ["with hidepid=2", mounted("proc", "hidepid=invisible")],
    ["with hidepid=2, before Linux 5.8", mounted("proc", "gid=4", "hidepid=2")],
    ["with hidepid=4", mounted("proc", "hidepid=ptraceable")],
    ["with hidepid=4, by its number", mounted("proc", "hidepid=4")],
    ["with a hidepid that is not known", mounted("proc", "hidepid=unknown")],
    ["from another PID namespace", (content, file) => file === "status" ? content.replace(/^NSpid:.*$/m, `NSpid:\t99999999\t${process.pid}`) : content],
    ["as something else", mounted("fuse.proc")],
    ["in a way that is not told", (content, file) => file === "mountinfo" ? failing("EACCES")() : content],
  ])("is not over because only a zombie of it is listed, along with process 1, if /proc is mounted %s", async (_, view) => {
    const pgid = await unreaped(["stubborn"]);
    // It runs, is another user's and is not listed.
    kill.mockImplementation((pid, signal) => signal === 0 ? send(pid, 0) : failing("EPERM")());
    proc.list.mockImplementation((processes) => processes.filter((pid) => about(pid)?.pgrp !== pgid || about(pid)?.state === "Z"));
    proc.self.mockImplementation(view);
    expect(processGroupState(pgid)).toBe("unknown");
    expect(proc.list.mock.results.at(-1)!.value).toEqual(expect.arrayContaining(["1", String(pgid)]));
    const settlement = settling(pgid);
    await goesOnWaiting(settlement);
    expect(about(written("stubborn"))).toMatchObject({ pgrp: pgid, state: expect.not.stringMatching("Z") });
    seeAgain();
    expect(processGroupState(pgid)).toBe("alive");
    await endFixtures();
    await settled(settlement);
  });

  it("is only asked for by its number where there is no /proc", async () => {
    const child = start("/bin/sh", ["-c", 'trap "" TERM; : > running; exec sleep 60']);
    await until(() => existsSync(join(directory, "running")));
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
      expect(processGroupState(child.pid!)).toBe("unknown");
      expect(childProcessGroups(process.pid)).toEqual([]);
      await settled(settling(child));
      expect(processGroupState(child.pid!)).toBe("gone");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
    expect(sent()).toEqual([[-child.pid!, "SIGTERM"], [-child.pid!, "SIGKILL"]]);
    expect(proc.list).not.toHaveBeenCalled();
  });

  // To `kill`, -1 is every process there is, and 0 the daemon's own process group.
  it.each([1, 0, -1, -2, 1.5, NaN])("has no number like %s, and nothing is signalled for it", async (pgid) => {
    kill.mockReturnValue(true);
    expect(() => processGroupState(pgid)).toThrow(RangeError);
    await expect(settleProcessGroup(pgid, log)).rejects.toThrow(RangeError);
    expect(kill).not.toHaveBeenCalled();
  });

  it("is not there if its process never started, and nothing is signalled for it", async () => {
    const child = spawn("/missing/command", { detached: true });
    const failed = vi.fn();
    child.on("error", failed);
    await until(() => failed.mock.calls.length > 0);
    await settled(settling(child));
    expect(killProcessGroup(child, "SIGKILL")).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it("is gone if somebody else has its number, who is not signalled", async () => {
    const other = start("sleep", ["60"]);
    // The child that had the number before, and was reaped.
    const child = Object.assign(Object.create(other) as ChildProcess, { exitCode: 0 });
    await settled(settling(child));
    expect(killProcessGroup(child, "SIGKILL")).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    expect(processGroupState(other.pid!)).toBe("alive");
  });

  it("is a child's only once that has left the group of its parent", async () => {
    // The leader is the only child of its parent, which has not left the group of the fixture.
    const pgid = await unreaped(["stubborn"]);
    const parent = about(pgid)!.ppid;
    const keeper = fixtures[0]!.keeper.pid;
    expect(childProcessGroups(parent)).toEqual([pgid]);
    expect(about(parent)).toMatchObject({ ppid: keeper, pgrp: keeper });
    expect(about(written("stubborn"))).toMatchObject({ ppid: keeper, pgrp: pgid });
    expect(childProcessGroups(keeper)).toEqual([]);
    expect(childProcessGroups(undefined)).toEqual([]);
  });
});
