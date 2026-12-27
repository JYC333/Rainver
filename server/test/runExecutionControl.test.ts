import { afterEach, describe, expect, it, vi } from "vitest";
import { RunExecutionControl } from "../src/modules/runs/executionControl.js";
import { LocalCliProcessRegistry } from "../src/modules/runs/localCliExecution.js";
import { HostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import type { RunAttemptRecord, RunRecord } from "../src/modules/runs/repository.js";

afterEach(() => vi.useRealTimers());
const run = { id: "run", space_id: "space" } as RunRecord;
const attempt = { attempt_number: 3, launch_id: "nonce" } as RunAttemptRecord;
const repository = { getLatestRunAttempt: async () => attempt };
const complete = { exit_code: 1, timed_out: false, error: null };

describe("Run execution stop protocol", () => {
  it("uses the persisted launch after server restart and requires its exact acknowledgement", async () => {
    const hosts = new HostConnectionRegistry();
    let sent!: () => void;
    const sentFrame = new Promise<void>(resolve => { sent = resolve; });
    const frames: unknown[] = [];
    hosts.registerConnection("host", { send(frame) { frames.push(frame); sent(); }, close() {} });
    const control = new RunExecutionControl(repository, async () => "host", new LocalCliProcessRegistry(), hosts);
    const stopping = control.stop(run);
    await sentFrame;
    expect(frames).toEqual([{ type: "terminate", run_id: "run", launch_id: "nonce", force: false }]);
    hosts.receiveComplete("host", "run", complete, "other-nonce");
    let finished = false;
    void stopping.then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    hosts.receiveComplete("host", "run", complete, "nonce");
    await expect(stopping).resolves.toMatchObject({ attempt_number: 3, confirmed_exit: true });
  });

  it("leaves offline launches unconfirmed", async () => {
    const control = new RunExecutionControl(repository, async () => "offline", undefined, new HostConnectionRegistry());
    await expect(control.stop(run)).resolves.toMatchObject({ confirmed_exit: false, process_terminated: false });
  });

  it("does not mistake local controller unwind for physical exit on an offline Host", async () => {
    const processes = new LocalCliProcessRegistry();
    processes.registerRemote(run.id, () => processes.deregister(run.id), () => processes.deregister(run.id));
    const control = new RunExecutionControl(repository, async () => "offline", processes, new HostConnectionRegistry());
    await expect(control.stop(run)).resolves.toMatchObject({ confirmed_exit: false });
  });

  it("escalates graceful stop without claiming an exit on timeout", async () => {
    vi.useFakeTimers();
    const hosts = new HostConnectionRegistry();
    const frames: unknown[] = [];
    hosts.registerConnection("host", { send: frame => frames.push(frame), close() {} });
    const stopping = new RunExecutionControl(repository, async () => "host", undefined, hosts).stop(run);
    await vi.advanceTimersByTimeAsync(7_000);
    await expect(stopping).resolves.toMatchObject({ confirmed_exit: false, force_kill_escalated: true });
    expect(frames).toEqual([
      { type: "terminate", run_id: "run", launch_id: "nonce", force: false },
      { type: "terminate", run_id: "run", launch_id: "nonce", force: true },
    ]);
  });

  it("says a launch whose frame never left this server was not sent: no Host connection, or abandoned while queued", async () => {
    const hosts = new HostConnectionRegistry();
    await expect(hosts.dispatchLaunch("offline", "run", {} as never)).resolves.toMatchObject({ error: "host_offline", not_sent: true });
    hosts.registerConnection("busy", { send() {}, close() {} });
    const first = hosts.dispatchLaunch("busy", "first", {} as never, undefined, undefined, undefined, 1, "first-nonce");
    const queued = hosts.dispatchLaunch("busy", "queued", {} as never, undefined, undefined, undefined, 1);
    expect(hosts.sendTerminate("busy", "queued", false)).toBe(true);
    await expect(queued).resolves.toMatchObject({ error: "run_abandoned_before_launch", not_sent: true });
    hosts.receiveComplete("busy", "first", complete, "first-nonce");
    await expect(first).resolves.not.toHaveProperty("not_sent");
  });

  it("aborts preparation before treating an undispatched attempt as stopped", async () => {
    const processes = new LocalCliProcessRegistry();
    const invocation = processes.openInvocation(run.id);
    const control = new RunExecutionControl({ getLatestRunAttempt: async () => null }, async () => "host", processes);
    await expect(control.stop(run)).resolves.toMatchObject({ confirmed_exit: true });
    expect(invocation.signal.aborted).toBe(true);
    invocation.close();
  });
});

describe("several stops of one launch", () => {
  const terminate = (force: boolean) => ({ type: "terminate", run_id: "run", launch_id: "nonce", force });
  const online = (hosts: HostConnectionRegistry) => {
    const frames: unknown[] = [];
    const sink = { send: (frame: { type: string }) => { if (frame.type === "terminate") frames.push(frame); }, close() {} };
    hosts.registerConnection("host", sink);
    return { frames, sink, away: () => hosts.unregisterConnection("host", sink) };
  };
  /** A launch this process sent and still waits for, as its Run's process is registered. */
  const launched = () => {
    vi.useFakeTimers();
    const hosts = new HostConnectionRegistry(), processes = new LocalCliProcessRegistry(), host = online(hosts);
    void hosts.dispatchLaunch("host", "run", { argv: ["agent"] }, undefined, undefined, undefined, null, "nonce");
    processes.registerRemote(run.id, () => { hosts.sendTerminate("host", "run", false); }, () => { hosts.sendTerminate("host", "run", true); });
    return { hosts, ...host, control: new RunExecutionControl(repository, async () => "host", processes, hosts) };
  };
  const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it("gives the Host one graceful signal and its whole grace, whoever else asks meanwhile", async () => {
    const { hosts, frames, control } = launched();
    const stops = [control.stop(run), control.stop(run)];
    await after(4_000);
    // A person pressing Stop again, and the adapter stopping its own launch.
    stops.push(control.stop(run));
    const own = hosts.stopAttempt("host", "run", "nonce");
    await after(900);
    expect(frames).toEqual([terminate(false)]);
    hosts.receiveComplete("host", "run", complete, "nonce");
    for (const stop of stops) await expect(stop).resolves.toMatchObject({ confirmed_exit: true, force_kill_escalated: false, confirmed_host_launch_id: null });
    await expect(own).resolves.toEqual({ confirmed_exit: true, force_kill_escalated: false, released: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forces once the grace has passed without an exit, and tells everybody that it did", async () => {
    const { hosts, frames, control } = launched();
    const stops = [control.stop(run), control.stop(run)];
    await after(4_999);
    expect(frames).toEqual([terminate(false)]);
    await after(1);
    expect(frames).toEqual([terminate(false), terminate(true)]);
    // One who asks now gets what is left of this stop, not another grace.
    stops.push(control.stop(run));
    await after(1_000);
    hosts.receiveComplete("host", "run", complete, "nonce");
    for (const stop of stops) await expect(stop).resolves.toMatchObject({ confirmed_exit: true, force_kill_escalated: true });
    expect(frames).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forces at once when a forced stop joins, and never goes back to a graceful one", async () => {
    const { frames, control } = launched();
    const graceful = control.stop(run);
    await after(1_000);
    const forced = control.stop(run, true);
    await after(0);
    expect(frames).toEqual([terminate(false), terminate(true)]);
    const late = control.stop(run);
    await after(1_999);
    expect(frames).toHaveLength(2);
    await after(1);
    for (const stop of [graceful, forced, late]) await expect(stop).resolves.toMatchObject({ confirmed_exit: false, force_kill_escalated: true });
  });

  it("starts anew once a stop ended unconfirmed", async () => {
    const { frames, control } = launched();
    const first = control.stop(run);
    await after(7_000);
    await expect(first).resolves.toMatchObject({ confirmed_exit: false });
    const again = control.stop(run);
    await after(0);
    expect(frames).toEqual([terminate(false), terminate(true), terminate(false)]);
    await after(7_000);
    await expect(again).resolves.toMatchObject({ confirmed_exit: false });
  });

  it("repeats its signal on a new connection, where the last one may have been lost, and keeps its time", async () => {
    const { hosts, frames, away, control } = launched();
    const stopping = control.stop(run);
    await after(1_000);
    away();
    await after(1_000);
    const back = online(hosts);
    expect(back.frames).toEqual([terminate(false)]);
    await after(3_000);
    expect(back.frames).toEqual([terminate(false), terminate(true)]);
    hosts.receiveComplete("host", "run", complete, "nonce");
    await expect(stopping).resolves.toMatchObject({ confirmed_exit: true });
    expect(frames).toEqual([terminate(false)]);
  });

  it("ends unconfirmed when the Host is gone at the time to force, and owes it the forced stop", async () => {
    const { hosts, away, control } = launched();
    const stopping = control.stop(run);
    await after(1_000);
    away();
    // Pressing Stop again while the Host is away waits no longer than the stop under way.
    const again = control.stop(run);
    await after(4_000);
    for (const stop of [stopping, again]) await expect(stop).resolves.toMatchObject({ confirmed_exit: false });
    const back = online(hosts);
    expect(back.frames).toEqual([terminate(true)]);
    back.away();
    expect(online(hosts).frames).toEqual([]);
  });

  it("does not take this server giving up on a dispatch for the end of its process", async () => {
    const { hosts, control } = launched();
    const stopping = control.stop(run);
    await after(1_000);
    hosts.endDispatch("host", "run", "nonce", { exit_code: -1, timed_out: true, error: "run_time_limit_reached" });
    await after(6_000);
    await expect(stopping).resolves.toMatchObject({ confirmed_exit: false });
  });

  it("forces nothing once a launch was given back unsent, and still ends when that cannot be read", async () => {
    vi.useFakeTimers();
    const hosts = new HostConnectionRegistry(), { frames } = online(hosts);
    let current: RunAttemptRecord = { ...attempt, id: "attempt" }, read = async () => current;
    const control = new RunExecutionControl({ getLatestRunAttempt: () => read() }, async () => "host", undefined, hosts);
    // Joined by the one that can tell: the stop that started it could not.
    const stops = [hosts.stopAttempt("host", "run", "nonce"), control.stop(run)];
    await after(1_000);
    current = { ...current, launch_id: null };
    await after(4_000);
    for (const stop of stops) await expect(stop).resolves.toMatchObject({ confirmed_exit: true, force_kill_escalated: false });
    expect(frames).toEqual([terminate(false)]);

    current = { ...current, launch_id: "nonce" };
    const unread = control.stop(run);
    await after(1_000);
    read = () => new Promise(() => {});
    await after(4_000);
    expect(frames).toHaveLength(2);
    await after(2_000);
    expect(frames.at(-1)).toEqual(terminate(true));
    hosts.receiveComplete("host", "run", complete, "nonce");
    await expect(unread).resolves.toMatchObject({ confirmed_exit: true, force_kill_escalated: true });
  });
});
