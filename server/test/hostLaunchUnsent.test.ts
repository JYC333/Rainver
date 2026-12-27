import { describe, expect, it, vi } from "vitest";
import { HostConnectionRegistry, type HostFrameSink, type HostLaunchCompletion } from "../src/modules/hosts/connectionRegistry.js";
import { withJobEffectAuthority } from "../src/modules/jobs/effectAuthority.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import { executeRemoteHostCliAdapter, NO_PROVIDER_BINDINGS, RemoteWsCliCommandExecutor } from "../src/modules/runs/remoteHostCliAdapter.js";
import { AcpRuntimeAdapter } from "../src/modules/runtimeAdapters/acpRuntimeAdapter.js";
import type { AgentRunRecord } from "../src/modules/runs/repository.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { LocalCliProcessRegistry } from "../src/modules/runs/localCliExecution.js";

// A launch whose frame was never handed to a Host connection is `not_sent`, so
// its nonce is given back and a stop waits on no Host. One handed over is not,
// even when the hand-over threw: whether it left is then unknown. These run the
// real registry through the real Job admission write (`authorizeJobEffect`),
// held open by a database stub, which is where a send waits in production.
function sink(options: { throws?: boolean } = {}): HostFrameSink & { sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  return {
    sent,
    send: (frame) => { if (options.throws) throw new Error("socket closed"); sent.push(frame as Record<string, unknown>); },
    close: () => undefined,
  };
}

/** A database whose Job admission write waits until the test decides it: admitted, refused or failed. */
function admission() {
  let decide!: (outcome: "admitted" | "refused" | "failed") => void;
  const decided = new Promise<"admitted" | "refused" | "failed">(resolve => { decide = resolve; });
  let asked!: () => void;
  const waiting = new Promise<void>(resolve => { asked = resolve; });
  const db = {
    query: async () => {
      asked();
      const outcome = await decided;
      if (outcome === "failed") throw new Error("connection reset");
      return { rows: outcome === "admitted" ? [{ id: "job-1" }] : [], rowCount: outcome === "admitted" ? 1 : 0 };
    },
  } as unknown as Queryable;
  return { db, decide, waiting };
}

const JOB = { job_id: "job-1", space_id: "space-1", worker_id: "worker-1", attempts: 1 } as never;

/** Dispatches inside a Job's execution credential, which stays open until the launch completes, as a Job handler does. */
function dispatch(registry: HostConnectionRegistry, db: Queryable, launchId = "launch-1") {
  let sent = 0;
  let completion!: Promise<HostLaunchCompletion>;
  // The handler itself fails once its claim is lost (`JobEffectLeaseLost`); the registry's completion is what is judged.
  void withJobEffectAuthority(db, JOB, () => {
    completion = registry.dispatchLaunch("host-1", "run-1", { argv: ["claude"] }, undefined, undefined, undefined, null, launchId, () => { sent += 1; });
    return completion;
  }).catch(() => undefined);
  return { get completion() { return completion; }, sent: () => sent };
}

const settledWithin = async <T,>(promise: Promise<T>) => {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setImmediate(resolve));
  return done;
};

describe("a launch that never left its server", () => {
  it("is not_sent when its Host connection was replaced while its Job admission waited", async () => {
    const registry = new HostConnectionRegistry();
    const first = sink(), second = sink();
    registry.registerConnection("host-1", first);
    const gate = admission();
    const launch = dispatch(registry, gate.db);
    await gate.waiting;
    registry.registerConnection("host-1", second);
    gate.decide("admitted");
    await expect(launch.completion).resolves.toMatchObject({ error: "host_offline", not_sent: true });
    expect([...first.sent, ...second.sent].filter(frame => frame.type === "launch")).toEqual([]);
    expect(launch.sent()).toBe(0);
  });

  it("is not_sent when its Host reconnects (with Run reconciliation) or disconnects while its Job admission waits, and admission later sends nothing", async () => {
    for (const change of ["reconnect", "disconnect"] as const) {
      const registry = new HostConnectionRegistry();
      const first = sink(), second = sink();
      registry.registerConnection("host-1", first);
      const gate = admission();
      const launch = dispatch(registry, gate.db);
      await gate.waiting;
      if (change === "reconnect") {
        registry.unregisterConnection("host-1", first);
        registry.registerConnection("host-1", second, false, true);
        // The reconciliation probe never asks about a frame that never left, so a Host's `missing` cannot settle it as unknown.
        registry.probeReconnectedRuns("host-1", second);
        expect(second.sent.filter(frame => frame.type === "run_reconnect_probe"), change).toEqual([]);
      } else {
        registry.unregisterConnection("host-1", first);
      }
      await expect(launch.completion, change).resolves.toMatchObject({ error: "host_offline", not_sent: true });
      gate.decide("admitted");
      await new Promise(resolve => setImmediate(resolve));
      expect([...first.sent, ...second.sent].filter(frame => frame.type === "launch"), change).toEqual([]);
      expect(launch.sent(), change).toBe(0);
    }
  });

  it("keeps a handed-over launch unknown when its Host reconnects and reports it missing", async () => {
    const registry = new HostConnectionRegistry();
    const first = sink(), second = sink();
    registry.registerConnection("host-1", first);
    const gate = admission();
    const launch = dispatch(registry, gate.db);
    await gate.waiting;
    gate.decide("admitted");
    for (let turn = 0; turn < 3 && !first.sent.length; turn += 1) await new Promise(resolve => setImmediate(resolve));
    expect(launch.sent()).toBe(1);
    registry.unregisterConnection("host-1", first);
    registry.registerConnection("host-1", second, false, true);
    registry.probeReconnectedRuns("host-1", second);
    expect(second.sent).toMatchObject([{ type: "run_reconnect_probe", run_id: "run-1", launch_id: "launch-1" }]);
    registry.receiveReconnectedRun("host-1", second, { type: "run_reconnect_state", run_id: "run-1", launch_id: "launch-1", phase: "missing" } as never);
    const outcome = await launch.completion;
    expect(outcome).toMatchObject({ error: "host_disconnected" });
    expect(outcome.not_sent).toBeUndefined();
  });

  it("is not_sent when its Job admission is refused or fails before the frame is handed over", async () => {
    for (const outcome of ["refused", "failed"] as const) {
      const registry = new HostConnectionRegistry();
      const connection = sink();
      registry.registerConnection("host-1", connection);
      const gate = admission();
      const launch = dispatch(registry, gate.db);
      await gate.waiting;
      gate.decide(outcome);
      await expect(launch.completion, outcome).resolves.toMatchObject({ error: "job_execution_authority_lost", not_sent: true });
      expect(connection.sent, outcome).toEqual([]);
      expect(launch.sent(), outcome).toBe(0);
    }
  });

  it("is abandoned by a stop while its admission waits: no Host is told of it, and admission later sends nothing", async () => {
    const registry = new HostConnectionRegistry();
    const connection = sink();
    registry.registerConnection("host-1", connection);
    const gate = admission();
    const launch = dispatch(registry, gate.db);
    await gate.waiting;
    expect(registry.sendTerminate("host-1", "run-1", false)).toBe(true);
    await expect(launch.completion).resolves.toMatchObject({ error: "run_abandoned_before_launch", not_sent: true });
    gate.decide("admitted");
    await new Promise(resolve => setImmediate(resolve));
    expect(connection.sent).toEqual([]);
    expect(launch.sent()).toBe(0);
  });

  it("is not_sent when a retry supersedes it before its admission, but not once its frame was handed over", async () => {
    const registry = new HostConnectionRegistry();
    const connection = sink();
    registry.registerConnection("host-1", connection);
    const gate = admission();
    const waiting = dispatch(registry, gate.db, "launch-1");
    await gate.waiting;
    const retry = registry.dispatchLaunch("host-1", "run-1", { argv: ["claude"] }, undefined, undefined, undefined, null, "launch-2");
    await expect(waiting.completion).resolves.toMatchObject({ error: "superseded_by_retry", not_sent: true });
    // The retry's frame left; superseding it in turn is a launch a Host may hold.
    const third = registry.dispatchLaunch("host-1", "run-1", { argv: ["claude"] }, undefined, undefined, undefined, null, "launch-3");
    const superseded = await retry;
    expect(superseded).toMatchObject({ error: "superseded_by_retry" });
    expect(superseded.not_sent).toBeUndefined();
    registry.receiveComplete("host-1", "run-1", { exit_code: 0, timed_out: false, error: null }, "launch-3");
    await third;
    gate.decide("admitted");
  });

  it("is not known to be unsent once handed to the connection, even when that call threw", async () => {
    const registry = new HostConnectionRegistry();
    registry.registerConnection("host-1", sink({ throws: true }));
    const gate = admission();
    const launch = dispatch(registry, gate.db);
    await gate.waiting;
    gate.decide("admitted");
    const outcome = await launch.completion;
    expect(outcome).toMatchObject({ error: "host_offline" });
    expect(outcome.not_sent).toBeUndefined();
    // A stop must then reach the Host for it.
    expect(launch.sent()).toBe(1);
  });

  it("reports the hand-over of a frame that left, and never lets a Host's completion claim it was not sent", async () => {
    const registry = new HostConnectionRegistry();
    const connection = sink();
    registry.registerConnection("host-1", connection);
    const gate = admission();
    const launch = dispatch(registry, gate.db);
    await gate.waiting;
    expect(launch.sent()).toBe(0);
    gate.decide("admitted");
    for (let turn = 0; turn < 3 && !connection.sent.length; turn += 1) await new Promise(resolve => setImmediate(resolve));
    expect(connection.sent).toMatchObject([{ type: "launch", run_id: "run-1", launch_id: "launch-1" }]);
    expect(launch.sent()).toBe(1);
    expect(await settledWithin(launch.completion)).toBe(false);
    registry.receiveComplete("host-1", "run-1", { exit_code: 0, timed_out: false, error: null, not_sent: true } as never, "launch-1");
    const outcome = await launch.completion;
    expect(outcome).toMatchObject({ exit_code: 0 });
    expect(outcome.not_sent).toBeUndefined();
  });

  it("keeps a stop waiting while the executor's frame awaits admission, and abandons it unsent: no frame, no Host stop", async () => {
    const registry = new HostConnectionRegistry();
    const connection = sink();
    registry.registerConnection("host-1", connection);
    for (const stopped of [true, false]) {
      const processes = new LocalCliProcessRegistry();
      const invocation = processes.openInvocation("run-1");
      processes.markLaunching("run-1");
      const gate = admission();
      let frames = 0;
      let execution!: Promise<{ launch_not_sent?: true; returncode: number }>;
      void withJobEffectAuthority(gate.db, JOB, () => {
        execution = new RemoteWsCliCommandExecutor("host-1", "folder-1", registry).runCommand({
          command: ["opencode", "acp"], cwd: null, timeout_seconds: 0, env: {}, run_id: "run-1", stdin: null,
          process_registry: processes, on_frame_sent: () => { frames += 1; },
        });
        return execution;
      }).catch(() => undefined);
      await gate.waiting;
      // Still preparing: a stop's wait for the dispatch does not end while admission is pending.
      const wait = processes.settledBeforeDispatch("run-1", 60_000);
      expect(await settledWithin(wait), String(stopped)).toBe(false);
      if (stopped) {
        processes.terminate("run-1");
        await expect(execution).resolves.toMatchObject({ launch_not_sent: true });
        gate.decide("admitted");
        await new Promise(resolve => setImmediate(resolve));
        expect(connection.sent).toEqual([]);
        expect(frames).toBe(0);
        invocation.close();
        await wait;
      } else {
        gate.decide("admitted");
        await wait;
        expect(frames).toBe(1);
        const launch = connection.sent.find(frame => frame.type === "launch")!;
        registry.receiveComplete("host-1", "run-1", { exit_code: 0, timed_out: false, error: null }, String(launch.launch_id));
        const done = await execution;
        expect(done.launch_not_sent).toBeUndefined();
        invocation.close();
      }
    }
  });

  it("gives a bound launch back when preparing it fails before the executor could hand its frame over", async () => {
    // A scripted database, as `remoteHostOrdinaryToolsLaunch.test.ts` uses: a trusted Host of the Run's person and a
    // running attempt the launch binds to. The release is the conditional clear of that launch's nonce.
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const db = {
      async query<Row = Record<string, unknown>>(sql: string, params: unknown[] = []) {
        queries.push({ sql, params });
        const rows: unknown[] = sql.startsWith("SELECT kind, owner_user_id, capabilities_json FROM hosts") ? [{ kind: "remote", owner_user_id: "user-1", capabilities_json: {} }]
          : sql.startsWith("SELECT kind FROM hosts") ? [{ kind: "remote" }]
            : sql.includes("FROM run_attempts") && sql.trimStart().startsWith("SELECT") ? [{ id: "attempt-1", status: "running", launch_id: null }]
              : sql.startsWith("UPDATE run_attempts") ? [{ id: "attempt-1" }] : [];
        return { rows: rows as Row[], rowCount: rows.length };
      },
    } as Queryable;
    const registry = new HostConnectionRegistry();
    const connection = sink();
    registry.registerConnection("host-1", connection);
    const failing = vi.spyOn(AcpRuntimeAdapter.prototype, "createController").mockImplementation(() => { throw new Error("controller unavailable"); });
    try {
      const run = {
        id: "run-1", space_id: "space-1", agent_id: "agent-1", agent_version_id: "agent-version-1", execution_kind: "agent", status: "queued",
        mode: "live", prompt: "hello", instruction: null, project_folder_id: "folder-1", session_id: null, project_id: null, runtime_key: "opencode",
        model_provider_id: null, required_sandbox_level: "none", trigger_origin: "manual", instructed_by_user_id: "user-1", owner_user_id: "user-1",
        started_at: null, ended_at: null,
      } as AgentRunRecord;
      const outcome = await executeRemoteHostCliAdapter({ run, prompt: "hello", model: null, resume_session_id: null }, "host-1", "folder-1", {
        connectionRegistry: registry, bindings: NO_PROVIDER_BINDINGS, db,
        config: loadConfig({ SERVER_DATABASE_URL: "postgresql://server@db:5432/rainver", SERVER_INTERNAL_TOKEN: "internal-token" }),
      }).then(() => "returned", (error: Error) => error.message);
      expect(failing).toHaveBeenCalled();
      expect(outcome).toBe("controller unavailable");
      expect(connection.sent.filter(frame => frame.type === "launch")).toEqual([]);
      const released = queries.filter(query => query.sql.includes("UPDATE run_attempts SET launch_id = NULL"));
      expect(released).toHaveLength(1);
      expect(released[0]!.params).toEqual(["space-1", "run-1", expect.any(String)]);
      expect(String(released[0]!.params[2])).not.toBe("");
    } finally {
      failing.mockRestore();
    }
  });
});
