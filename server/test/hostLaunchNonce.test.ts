import { afterEach, describe, expect, it, vi } from "vitest";
import { HostConnectionRegistry, type HostFrameSink } from "../src/modules/hosts/connectionRegistry.js";

// A supervisor retry reuses the run id within seconds of the first attempt's
// kill, before that attempt's child has finished uploading and reported.
// Each dispatch carries its own nonce. Do not key the pending run by run id
// alone. A late `complete` from attempt 1 would resolve attempt 2's promise
// and revoke attempt 2's tool token while its process is still running.
describe("launch nonce routing", () => {
  afterEach(() => { vi.useRealTimers(); });

  function sink(): HostFrameSink & { sent: Record<string, unknown>[] } {
    const sent: Record<string, unknown>[] = [];
    return { sent, send: (frame) => { sent.push(frame as Record<string, unknown>); }, close: () => undefined };
  }

  it("ignores a previous attempt's late complete and resolves on the current one", async () => {
    const registry = new HostConnectionRegistry();
    const connection = sink();
    registry.registerConnection("host-1", connection);

    let first: { exit_code: number } | undefined;
    void registry.dispatchLaunch("host-1", "run-1", { argv: ["claude"] }).then((r) => { first = r; });
    const firstLaunch = String(connection.sent.at(-1)!.launch_id);
    const second = registry.dispatchLaunch("host-1", "run-1", { argv: ["claude"] });
    const secondLaunch = String(connection.sent.at(-1)!.launch_id);
    expect(secondLaunch).not.toBe(firstLaunch);

    // Attempt 1 reports after being killed: nobody is waiting for it any more.
    registry.receiveComplete("host-1", "run-1", { exit_code: 137, timed_out: true, error: null }, firstLaunch);
    let settled = false;
    void second.then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    // The retry settled the earlier dispatch; its late exit code never reached it.
    expect(first).toMatchObject({ error: "superseded_by_retry" });

    registry.receiveComplete("host-1", "run-1", { exit_code: 0, timed_out: false, error: null }, secondLaunch);
    await expect(second).resolves.toMatchObject({ exit_code: 0 });
  });

  it("frees the slot a superseded attempt held, so the next waiter starts", async () => {
    const registry = new HostConnectionRegistry();
    const connection = sink();
    registry.registerConnection("host-1", connection);
    const launched = () => connection.sent.filter((frame) => frame.type === "launch").map((frame) => frame.run_id);
    // Two slots: A and C run, then A's retry and B wait.
    void registry.dispatchLaunch("host-1", "run-a", { argv: ["claude"] }, undefined, undefined, undefined, 2);
    void registry.dispatchLaunch("host-1", "run-c", { argv: ["claude"] }, undefined, undefined, undefined, 2);
    const cLaunch = String(connection.sent.at(-1)!.launch_id);
    void registry.dispatchLaunch("host-1", "run-a", { argv: ["claude"] }, undefined, undefined, undefined, 2);
    void registry.dispatchLaunch("host-1", "run-b", { argv: ["claude"] }, undefined, undefined, undefined, 2);
    expect(launched()).toEqual(["run-a", "run-c"]);

    // C finishes: A's retry takes the slot and replaces the first attempt,
    // which frees the slot that attempt held — B must not wait for A's retry.
    registry.receiveComplete("host-1", "run-c", { exit_code: 0, timed_out: false, error: null }, cLaunch);
    await new Promise((resolve) => setImmediate(resolve));
    expect(launched()).toEqual(["run-a", "run-c", "run-a", "run-b"]);
  });

  it("reports whether the sink it unregisters was the live connection", () => {
    const registry = new HostConnectionRegistry();
    const first = sink();
    const second = sink();
    registry.registerConnection("host-1", first);
    registry.registerConnection("host-1", second);
    // The superseded socket's close must not read as the host going offline.
    expect(registry.unregisterConnection("host-1", first)).toBe(false);
    expect(registry.isOnline("host-1")).toBe(true);
    expect(registry.unregisterConnection("host-1", second)).toBe(true);
    expect(registry.isOnline("host-1")).toBe(false);
  });

  it("keeps the grace deadline until the reconnected host proves that launch survived", async () => {
    vi.useFakeTimers();
    const registry=new HostConnectionRegistry();
    const first=sink();
    const second=sink();
    registry.registerConnection("host-1",first,false,true);
    const abandoned=registry.dispatchLaunch("host-1","run-1",{argv:["claude"]});
    const launchId=String(first.sent.at(-1)?.launch_id);
    registry.unregisterConnection("host-1",first);
    registry.registerConnection("host-1",second,false,true);
    registry.probeReconnectedRuns("host-1",second);
    expect(second.sent).toContainEqual({type:"run_reconnect_probe",run_id:"run-1",launch_id:launchId});
    registry.receiveReconnectedRun("host-1",first,{type:"run_reconnect_state",run_id:"run-1",launch_id:launchId,phase:"launched"});
    await vi.advanceTimersByTimeAsync(61_000);
    await expect(abandoned).resolves.toMatchObject({error:"host_disconnected"});
    expect(second.sent).toContainEqual({type:"terminate",run_id:"run-1",launch_id:launchId,force:true});
  });

  it("resumes a surviving launch and flushes offline and replay-generated input in order", async () => {
    const registry = new HostConnectionRegistry();
    const first = sink();
    const second = sink();
    registry.registerConnection("host-1", first, false, true);
    const completed = registry.dispatchLaunch("host-1", "run-1", { argv: ["claude"] });
    const launchId = String(first.sent.at(-1)?.launch_id);
    registry.unregisterConnection("host-1", first);
    registry.sendStdin("host-1", "run-1", "offline");
    registry.registerConnection("host-1", second, false, true);
    registry.sendStdin("host-1", "run-1", "after replay");
    registry.sendStdinClose("host-1", "run-1", "stale-launch");
    registry.sendStdinClose("host-1", "run-1", launchId);
    expect(second.sent).toEqual([]);
    registry.receiveReconnectedRun("host-1", second, {type: "run_reconnect_state", run_id: "run-1", launch_id: launchId, phase: "launched"});
    expect(second.sent).toEqual([
      { type: "stdin", run_id: "run-1", value: "offline" },
      { type: "stdin", run_id: "run-1", value: "after replay" },
      { type: "stdin_close", run_id: "run-1", launch_id: launchId },
    ]);
    registry.receiveComplete("host-1", "run-1", { exit_code: 0, timed_out: false, error: null }, launchId);
    await expect(completed).resolves.toMatchObject({ exit_code: 0 });
  });

  it("marks a launch the host queued for its directory until the host launches it, for its own dispatch only", async () => {
    const registry = new HostConnectionRegistry();
    const connection = sink();
    registry.registerConnection("host-1", connection);
    const completion = registry.dispatchLaunch("host-1", "run-1", { argv: ["claude"] });
    const launch = String(connection.sent.at(-1)!.launch_id);

    registry.receiveWaitingForWorkspace("host-1", "run-1", "some-other-launch");
    expect(registry.isWaitingForWorkspace("run-1")).toBe(false);
    registry.receiveWaitingForWorkspace("host-1", "run-1", launch);
    expect(registry.isWaitingForWorkspace("run-1")).toBe(true);
    registry.receiveLaunched("host-1", "run-1", launch);
    expect(registry.isWaitingForWorkspace("run-1")).toBe(false);

    // A queued launch that is stopped completes without ever launching.
    registry.receiveWaitingForWorkspace("host-1", "run-1", launch);
    registry.receiveComplete("host-1", "run-1", { exit_code: 1, timed_out: false, error: "stopped" }, launch);
    expect(registry.isWaitingForWorkspace("run-1")).toBe(false);
    await expect(completion).resolves.toMatchObject({ exit_code: 1 });
  });

  it("owes a host the stops it could not deliver, and sends them by launch when it reconnects", async () => {
    vi.useFakeTimers();
    {
      const registry = new HostConnectionRegistry();
      const first = sink();
      registry.registerConnection("host-1", first);
      const abandoned = registry.dispatchLaunch("host-1", "run-1", { argv: ["claude"] });
      const abandonedLaunch = String(first.sent.at(-1)!.launch_id);
      const stopped = registry.dispatchLaunch("host-1", "run-2", { argv: ["claude"] });
      const stoppedLaunch = String(first.sent.at(-1)!.launch_id);
      registry.unregisterConnection("host-1", first);
      // A stop requested while the host is away …
      expect(registry.sendTerminate("host-1", "run-2", false)).toBe(false);
      // … and a dispatch given up after the grace window, which the host may
      // still have queued for its directory.
      await vi.advanceTimersByTimeAsync(61_000);
      await expect(abandoned).resolves.toMatchObject({ error: "host_disconnected" });
      await expect(stopped).resolves.toMatchObject({ error: "host_disconnected" });

      const second = sink();
      registry.registerConnection("host-1", second);
      expect(second.sent).toEqual(expect.arrayContaining([
        { type: "terminate", run_id: "run-1", launch_id: abandonedLaunch, force: true },
        { type: "terminate", run_id: "run-2", launch_id: stoppedLaunch, force: true },
      ]));
      // Delivered once.
      const third = sink();
      registry.registerConnection("host-1", third);
      expect(third.sent.filter((frame) => frame.type === "terminate")).toEqual([]);
    }
  });

  it("owes a revoked host nothing, since it never reconnects", async () => {
    vi.useFakeTimers();
    const registry = new HostConnectionRegistry();
    const first = sink();
    registry.registerConnection("host-1", first);
    void registry.dispatchLaunch("host-1", "run-1", { argv: ["claude"] });
    registry.unregisterConnection("host-1", first);
    registry.sendTerminate("host-1", "run-1", false);
    registry.forgetRevokedHost("host-1");
    await vi.advanceTimersByTimeAsync(61_000);
    const later = sink();
    registry.registerConnection("host-1", later);
    expect(later.sent.filter((frame) => frame.type === "terminate")).toEqual([]);
  });

  it("routes output only to the dispatch it belongs to", async () => {
    const registry = new HostConnectionRegistry();
    const connection = sink();
    registry.registerConnection("host-1", connection);
    const chunks: string[] = [];
    const completion = registry.dispatchLaunch("host-1", "run-1", { argv: ["claude"] }, (chunk) => chunks.push(chunk));
    const launch = String(connection.sent.at(-1)!.launch_id);

    registry.receiveOutput("host-1", "run-1", "stale", "some-other-launch");
    registry.receiveOutput("host-1", "run-1", "mine", launch);
    expect(chunks).toEqual(["mine"]);

    registry.receiveComplete("host-1", "run-1", { exit_code: 0, timed_out: false, error: null }, "some-other-launch");
    registry.receiveComplete("host-1", "run-1", { exit_code: 0, timed_out: false, error: null }, launch);
    await expect(completion).resolves.toMatchObject({ exit_code: 0 });
  });

  // The built-in host runs on one machine with no cgroups under bubblewrap, so
  // the container's own limits and this count are the only capacity levers
  // there are. Without the cap a burst of dispatches would start every Run at
  // once and starve all of them.
  it("queues a dispatch past the host's concurrency cap and releases on completion", async () => {
    const registry = new HostConnectionRegistry();
    const connection = sink();
    registry.registerConnection("host-builtin", connection);

    const settled: string[] = [];
    for (const runId of ["run-1", "run-2"]) {
      void registry.dispatchLaunch("host-builtin", runId, { argv: ["claude"] }, undefined, undefined, undefined, 2)
        .then(() => settled.push(runId));
    }
    // Two slots, two launches — and synchronously, because an uncapped
    // dispatch must not have its frame pushed into a microtask.
    expect(connection.sent).toHaveLength(2);

    void registry.dispatchLaunch("host-builtin", "run-3", { argv: ["claude"] }, undefined, undefined, undefined, 2)
      .then(() => settled.push("run-3"));
    expect(connection.sent).toHaveLength(2);

    const firstLaunch = String(connection.sent[0]!.launch_id);
    registry.receiveComplete("host-builtin", "run-1", { exit_code: 0, timed_out: false, error: null }, firstLaunch);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The freed slot is what lets the queued dispatch go, not a timer.
    expect(connection.sent).toHaveLength(3);
    expect(settled).toEqual(["run-1"]);
  });

  it("releases a queued dispatch's slot when the host turns out to be offline", async () => {
    const registry = new HostConnectionRegistry();
    const connection = sink();
    registry.registerConnection("host-builtin", connection);

    void registry.dispatchLaunch("host-builtin", "run-1", { argv: ["claude"] }, undefined, undefined, undefined, 1);
    const queued = registry.dispatchLaunch("host-builtin", "run-2", { argv: ["claude"] }, undefined, undefined, undefined, 1);
    registry.unregisterConnection("host-builtin", connection);

    const launchId = String(connection.sent[0]!.launch_id);
    registry.receiveComplete("host-builtin", "run-1", { exit_code: 0, timed_out: false, error: null }, launchId);
    // A host that went away while this was queued fails it rather than holding
    // the slot for a connection that is not coming back.
    await expect(queued).resolves.toMatchObject({ error: "host_offline" });
  });
  it("cancels only the named waiter without releasing an occupied slot", async () => {
    const registry = new HostConnectionRegistry();
    const connection = sink();
    registry.registerConnection("host", connection);
    const first = registry.dispatchLaunch("host", "active", { argv: ["claude"] }, undefined, undefined, undefined, 1);
    const cancelled = registry.dispatchLaunch("host", "cancelled", { argv: ["claude"] }, undefined, undefined, undefined, 1);
    const next = registry.dispatchLaunch("host", "next", { argv: ["claude"] }, undefined, undefined, undefined, 1);
    expect(registry.sendTerminate("host", "cancelled", false)).toBe(true);
    await expect(cancelled).resolves.toMatchObject({ error: "run_abandoned_before_launch" });
    expect(connection.sent).toHaveLength(1);
    registry.receiveComplete("host", "active", { exit_code: 0, timed_out: false, error: null }, String(connection.sent[0]!.launch_id));
    await first;
    expect(connection.sent.map((frame) => frame.run_id)).toEqual(["active", "next"]);
    registry.receiveComplete("host", "next", { exit_code: 0, timed_out: false, error: null }, String(connection.sent[1]!.launch_id));
    await next;
  });

});

// Revoke cuts a connected daemon off (`closeConnection`) and remembers the
// host (`forgetRevokedHost`). A hello that had already authenticated when the
// revoke landed registers afterwards, and nothing would close that socket.
describe("a host revoked during its hello", () => {
  function sink(): HostFrameSink & { closed: Array<{ code?: number; reason?: string }> } {
    const closed: Array<{ code?: number; reason?: string }> = [];
    return { closed, send: () => undefined, close: (code, reason) => { closed.push({ code, reason }); } };
  }

  it("is refused by registerConnection and stays offline", () => {
    const registry = new HostConnectionRegistry();
    registry.closeConnection("host-1", 1008, "host_revoked");
    registry.forgetRevokedHost("host-1");

    const late = sink();
    expect(registry.registerConnection("host-1", late)).toBe(false);
    expect(registry.isOnline("host-1")).toBe(false);
    expect(late.closed).toEqual([{ code: 1008, reason: "host_revoked" }]);

    const other = sink();
    expect(registry.registerConnection("host-2", other)).toBe(true);
    expect(registry.isOnline("host-2")).toBe(true);
  });
});
