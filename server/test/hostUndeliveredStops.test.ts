import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import { RunExecutionControl } from "../src/modules/runs/executionControl.js";
import { LocalCliProcessRegistry } from "../src/modules/runs/localCliExecution.js";
import { RemoteWsCliCommandExecutor } from "../src/modules/runs/remoteHostCliAdapter.js";
import type { RunAttemptRecord, RunRecord } from "../src/modules/runs/repository.js";

const complete = { exit_code: 1, timed_out: false, error: null };
const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const terminate = (launch_id: string, force: boolean, run_id = "run") => ({ type: "terminate", run_id, launch_id, force });

/** A Host connection that keeps its `terminate` frames; `fails` makes handing one over throw, as a socket that is closing does. */
function connect(hosts: HostConnectionRegistry, fails: (frame: { launch_id?: string }) => boolean = () => false, reconcileRuns = false) {
  const link = { fails, closed: false, stops: [] as unknown[], launches: [] as string[] };
  hosts.registerConnection("host", {
    send(frame) {
      if (link.closed) throw new Error("socket is closed");
      if (frame.type === "launch") link.launches.push(frame.launch_id);
      if (frame.type !== "terminate") return;
      if (link.fails(frame)) throw new Error("socket is closing");
      link.stops.push(frame);
    },
    close() {},
  }, false, reconcileRuns);
  return link;
}

const launch = (hosts: HostConnectionRegistry, launchId: string, runId = "run") =>
  hosts.dispatchLaunch("host", runId, { argv: ["agent"] }, undefined, undefined, undefined, null, launchId);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("a stop its Host was not handed", () => {
  it.each([false, true])("is owed at its own strength (forced: %s), and says it was not delivered", async force => {
    const hosts = new HostConnectionRegistry(), online = connect(hosts);
    void launch(hosts, "asked");
    online.fails = () => true;
    expect(hosts.sendTerminate("host", "run", force)).toBe(false);
    // One of a launch that an earlier server process sent.
    await expect(hosts.stopAttempt("host", "earlier-run", "waited-for", { force })).resolves
      .toEqual({ confirmed_exit: false, force_kill_escalated: force, released: false });
    expect(connect(hosts).stops).toEqual([terminate("asked", force), terminate("waited-for", force, "earlier-run")]);
    expect(connect(hosts).stops).toEqual([]);
  });

  it("is owed when the Host was given up on after reconnecting without its launch", async () => {
    const hosts = new HostConnectionRegistry();
    connect(hosts);
    const dispatch = launch(hosts, "nonce");
    const back = connect(hosts, () => true, true);
    await after(60_000);
    await expect(dispatch).resolves.toMatchObject({ error: "host_disconnected" });
    expect(back.stops).toEqual([]);
    expect(connect(hosts).stops).toEqual([terminate("nonce", true)]);
  });

  it("is owed when a time limit gives up on its launch", async () => {
    const hosts = new HostConnectionRegistry(), online = connect(hosts), deadline = new AbortController();
    const execution = new RemoteWsCliCommandExecutor("host", "folder", hosts)
      .runCommand({ command: ["agent"], cwd: null, timeout_seconds: 0, env: {}, run_id: "run", stdin: null, deadline_signal: deadline.signal });
    await after(0);
    online.fails = () => true;
    deadline.abort();
    await after(10_000);
    await expect(execution).resolves.toMatchObject({ timed_out: true });
    expect(connect(hosts).stops).toEqual([terminate(online.launches[0]!, true)]);
  });

  it("is owed when the grace has passed, also once the stop itself has ended", async () => {
    const hosts = new HostConnectionRegistry(), online = connect(hosts);
    const stop = hosts.stopAttempt("host", "run", "nonce");
    online.fails = () => true;
    await after(5_000);
    await expect(stop).resolves.toMatchObject({ confirmed_exit: false, force_kill_escalated: true });
    expect(connect(hosts).stops).toEqual([terminate("nonce", true)]);
  });

  it("is owed when the connection it left on was lost before the Host answered", async () => {
    const hosts = new HostConnectionRegistry(), sink = { send() {}, close() {} };
    hosts.registerConnection("host", sink);
    void launch(hosts, "nonce");
    const stop = hosts.stopAttempt("host", "run", "nonce", { force: true });
    hosts.unregisterConnection("host", sink);
    expect(hosts.sendTerminate("host", "run", false)).toBe(false);
    await after(2_000);
    await expect(stop).resolves.toMatchObject({ confirmed_exit: false });
    expect(connect(hosts).stops).toEqual([terminate("nonce", true)]);
  });

  it("stays owed when it cannot leave on the new connection either, and holds up none of the others", async () => {
    const hosts = new HostConnectionRegistry();
    for (const id of ["first", "second", "third"]) void hosts.stopAttempt("host", id, id);
    expect(connect(hosts, frame => frame.launch_id === "second").stops).toEqual([terminate("first", false, "first"), terminate("third", false, "third")]);
    expect(connect(hosts).stops).toEqual([terminate("second", false, "second")]);
  });

  it("is owed no more once the Host reports the launch ended", async () => {
    const hosts = new HostConnectionRegistry(), online = connect(hosts, () => true);
    await hosts.stopAttempt("host", "run", "nonce");
    hosts.receiveComplete("host", "run", complete, "nonce");
    expect(online.stops).toEqual([]);
    expect(connect(hosts).stops).toEqual([]);
  });
});

describe("a stop of one launch", () => {
  it("never reaches the next launch of the same Run", async () => {
    const hosts = new HostConnectionRegistry(), online = connect(hosts);
    let stopEarlier!: () => void, forceEarlier!: () => void;
    const processes = new LocalCliProcessRegistry();
    processes.registerRemote = (_run, terminate, force) => { stopEarlier = terminate; forceEarlier = force; };
    const earlier = new RemoteWsCliCommandExecutor("host", "folder", hosts)
      .runCommand({ command: ["agent"], cwd: null, timeout_seconds: 0, env: {}, run_id: "run", stdin: null, process_registry: processes });
    await after(0);
    hosts.receiveComplete("host", "run", complete, online.launches[0]!);
    await earlier;
    // Between the two, and while the next waits for a slot of its Host, and once it runs.
    stopEarlier(); forceEarlier();
    void launch(hosts, "other", "other-run");
    const next = hosts.dispatchLaunch("host", "run", { argv: ["agent"] }, undefined, undefined, undefined, 1, "next");
    let ended = false;
    void next.then(() => { ended = true; });
    stopEarlier(); forceEarlier();
    hosts.receiveComplete("host", "other-run", complete, "other");
    await after(0);
    expect(online.launches.at(-1)).toBe("next");
    stopEarlier(); forceEarlier();
    await after(10_000);
    expect(online.stops).toEqual([]);
    expect(ended).toBe(false);
    expect(hosts.sendTerminate("host", "run", false, "next")).toBe(true);
    expect(online.stops).toEqual([terminate("next", false)]);
  });
});

describe("a Host owed more stops than are kept for it", () => {
  it("loses the oldest graceful one, never one that became forced meanwhile", async () => {
    const hosts = new HostConnectionRegistry();
    const names = Array.from({ length: 500 }, (_, index) => `launch-${index}`);
    for (const name of names) void hosts.stopAttempt("host", name, name);
    // The two oldest are asked for again, forced; then two more come.
    for (const name of names.slice(0, 2)) void hosts.stopAttempt("host", name, name, { force: true });
    for (const name of ["late", "later"]) void hosts.stopAttempt("host", name, name);
    const online = connect(hosts);
    const kept = (online.stops as { launch_id: string; force: boolean }[]).map(frame => [frame.launch_id, frame.force]);
    expect(kept).toHaveLength(500);
    expect(kept.filter(([, force]) => force)).toEqual([["launch-0", true], ["launch-1", true]]);
    expect(kept.some(([name]) => name === "launch-2" || name === "launch-3")).toBe(false);
    expect(kept.slice(-2)).toEqual([["late", false], ["later", false]]);
  });
});

describe("a launch whose hand-over threw", () => {
  it("is stopped as well: the Host may have it, and nobody waits for it any more", async () => {
    const hosts = new HostConnectionRegistry(), closing = connect(hosts);
    closing.closed = true;
    await expect(hosts.dispatchLaunch("host", "run", { argv: ["agent"] }, undefined, undefined, undefined, null, "nonce")).resolves.toMatchObject({ error: "host_offline" });
    expect(closing.stops).toEqual([]);
    expect(connect(hosts).stops).toEqual([terminate("nonce", true)]);
  });
});

describe("a stop whose readings fail", () => {
  const run = { id: "run", space_id: "space" } as RunRecord;
  const attempt = { id: "attempt", attempt_number: 3, launch_id: "nonce", launch_host_id: "host" } as RunAttemptRecord;
  const never = () => new Promise<never>(() => {});
  const control = (hosts: HostConnectionRegistry, read: () => Promise<RunAttemptRecord | null>, resolveHost: () => Promise<string> = async () => "host") =>
    new RunExecutionControl({ getLatestRunAttempt: read }, resolveHost, undefined, hosts);

  it("ends unconfirmed when the attempt can no longer be read", async () => {
    const hosts = new HostConnectionRegistry();
    connect(hosts);
    let read = async (): Promise<RunAttemptRecord | null> => attempt;
    const stopping = control(hosts, () => read()).stop(run);
    await after(1_000);
    read = never;
    await after(13_000);
    await expect(stopping).resolves.toMatchObject({ confirmed_exit: false, force_kill_escalated: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends unconfirmed when the attempt or its Host cannot be read at all", async () => {
    const hosts = new HostConnectionRegistry();
    const stops = [control(hosts, never).stop(run), control(hosts, async () => ({ ...attempt, launch_host_id: null }), never).stop(run)];
    await after(5_000);
    for (const stop of stops) await expect(stop).resolves.toMatchObject({ confirmed_exit: false });
  });

  it("forces all the same when asking whether the launch was given back throws", async () => {
    const hosts = new HostConnectionRegistry(), online = connect(hosts);
    const stop = hosts.stopAttempt("host", "run", "nonce", { released: () => { throw new Error("no connection"); } });
    await after(5_000);
    expect(online.stops).toEqual([terminate("nonce", false), terminate("nonce", true)]);
    hosts.receiveComplete("host", "run", complete, "nonce");
    await expect(stop).resolves.toEqual({ confirmed_exit: true, force_kill_escalated: true, released: false });
  });
});
