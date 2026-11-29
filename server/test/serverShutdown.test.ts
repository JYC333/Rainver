import { describe, expect, it, vi } from "vitest";
import { runShutdownSteps } from "../src/shutdown.js";

describe("server shutdown", () => {
  it("continues cleanup in order after synchronous and asynchronous failures", async () => {
    const workerError = new Error("worker");
    const proxyError = new Error("proxy");
    const calls: string[] = [];
    const reportFailure = vi.fn();

    const code = await runShutdownSteps([
      { name: "worker", run: async () => { calls.push("worker"); throw workerError; } },
      { name: "scheduler", run: () => { calls.push("scheduler"); } },
      { name: "proxy", run: () => { calls.push("proxy"); throw proxyError; } },
      { name: "HTTP server", run: () => { calls.push("HTTP server"); } },
      { name: "database", run: async () => { calls.push("database"); } },
    ], reportFailure);

    expect(code).toBe(1);
    expect(calls).toEqual(["worker", "scheduler", "proxy", "HTTP server", "database"]);
    expect(reportFailure.mock.calls).toEqual([["worker", workerError], ["proxy", proxyError]]);
  });

  it("returns a successful exit status when all steps succeed", async () => {
    const reportFailure = vi.fn();
    expect(await runShutdownSteps([{ name: "worker", run: async () => {} }], reportFailure)).toBe(0);
    expect(reportFailure).not.toHaveBeenCalled();
  });
});
