import { afterEach, describe, expect, it, vi } from "vitest";
import { HostConnectionRegistry, type HostFrameSink } from "../src/modules/hosts/connectionRegistry.js";

function sink(frames: Record<string, unknown>[]): HostFrameSink {
  return {
    send: (frame) => frames.push(frame),
    close: () => undefined,
  };
}

describe("HostConnectionRegistry folder reads", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["disconnect", "replacement"])("ends only the affected Host's login and account sessions on %s", (cause) => {
    const registry = new HostConnectionRegistry();
    const first = sink([]);
    const second = sink([]);
    registry.registerConnection("host-1", first);
    registry.registerConnection("host-2", second);
    const login = { runtime_key: "codex_cli", installation: "own", login: null } as const;
    const firstEvent = vi.fn();
    const secondEvent = vi.fn();
    const sessionId = registry.openLoginSession("host-1", login, firstEvent)!;
    registry.openLoginSession("host-2", login, secondEvent);
    const account = { tool_id: "lark_cli", account_key: "account-1", flow: "login" } as const;
    const firstAccountEvent = vi.fn();
    const secondAccountEvent = vi.fn();
    const accountId = registry.openOrdinaryAccountSession("host-1", account, firstAccountEvent)!;
    registry.openOrdinaryAccountSession("host-2", account, secondAccountEvent);

    if (cause === "replacement") {
      registry.registerConnection("host-1", sink([]));
      expect(registry.unregisterConnection("host-1", first)).toBe(false);
    } else {
      expect(registry.unregisterConnection("host-1", first)).toBe(true);
      registry.registerConnection("host-1", sink([]));
    }
    expect(firstEvent).toHaveBeenCalledExactlyOnceWith({ type: "exit", exit_code: -1, logged_in: null });
    expect(secondEvent).not.toHaveBeenCalled();
    expect(firstAccountEvent).toHaveBeenCalledExactlyOnceWith({
      kind: "exit", outcome: "failed", error: "host_disconnected", status: null,
    });
    expect(secondAccountEvent).not.toHaveBeenCalled();
    registry.receiveOrdinaryAccountSessionEvent("host-1", accountId, {
      kind: "exit", outcome: "failed", error: "host_disconnected", status: null,
    });
    expect(firstAccountEvent).toHaveBeenCalledTimes(1);

    expect(registry.sendLoginInput("host-1", sessionId, "")).toBe(false);
  });

  it("reports active CLI operations, rejects duplicates, and clears completion and disconnect", async () => {
    const registry = new HostConnectionRegistry();
    const frames: Record<string, unknown>[] = [];
    const connection = sink(frames);
    registry.registerConnection("host-1", connection);
    const pending = registry.requestToolAction("host-1", "update_own_tool", { runtime_key: "codex_cli" });
    expect(registry.toolOperations("host-1")).toEqual([{ runtime_key: "codex_cli", action: "update_own_tool" }]);
    expect(registry.toolOperations("host-2")).toEqual([]);
    await expect(registry.requestToolAction("host-1", "update_own_tool", { runtime_key: "codex_cli" }))
      .resolves.toMatchObject({ ok: false, error: expect.stringContaining("already in progress") });
    expect(frames).toHaveLength(1);
    registry.receiveToolResult("host-1", String(frames[0]!.request_id), { ok: true, installation: "own", error: null });
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(registry.toolOperations("host-1")).toEqual([]);
    const next = registry.requestToolAction("host-1", "update_own_tool", { runtime_key: "codex_cli" });
    registry.unregisterConnection("host-1", connection);
    await expect(next).resolves.toMatchObject({ ok: false, error: "host_disconnected" });
    expect(registry.toolOperations("host-1")).toEqual([]);
  });

  it("correlates concurrent single-frame requests with their daemon replies", async () => {
    const registry = new HostConnectionRegistry();
    const frames: Record<string, unknown>[] = [];
    const connection = sink(frames);
    registry.registerConnection("host-1", connection);
    const first = registry.requestFolderRead("host-1", { workspace_location_id: "loc-1", kind: "tree", protected: false });
    const second = registry.requestFolderRead("host-1", { workspace_location_id: "loc-1", kind: "git_status", protected: false });
    expect(frames).toHaveLength(2);
    const firstId = String(frames[0]!.request_id);
    const secondId = String(frames[1]!.request_id);
    registry.receiveFolderReadResult("host-1", secondId, { ok: true, kind: "git_status", result: { is_repo: false, branch: null, files: [], truncated: false } });
    registry.receiveFolderReadResult("host-1", firstId, { ok: false, error: "path_forbidden", message: "blocked" });
    await expect(first).resolves.toMatchObject({ ok: false, error: "path_forbidden" });
    await expect(second).resolves.toMatchObject({ ok: true, kind: "git_status" });
  });

  it("round-trips a generic host action and fails it on disconnect or offline", async () => {
    const registry = new HostConnectionRegistry();
    const frames: Record<string, unknown>[] = [];
    const connection = sink(frames);
    registry.registerConnection("host-1", connection);
    const listing = registry.listHostDirectories("host-1", "/home");
    expect(frames.at(-1)).toMatchObject({ type: "list_dirs", path: "/home" });
    // The reply is the contract's `list_dirs_result`, used whole — nothing is
    // filled in or rebuilt on this side.
    registry.receiveHostActionResult("host-1", String(frames.at(-1)!.request_id), { ok: true, path: "/home", parent: "/", dirs: ["a"], truncated: false, error: null });
    await expect(listing).resolves.toMatchObject({ ok: true, dirs: ["a"], error: null });

    const dropped = registry.forgetHostWorkspace("host-1", "loc-1");
    registry.unregisterConnection("host-1", connection);
    // Reported in the reply's own shape, the contract's `workspace_forget_result`. The frame already
    // left, so the outcome is unknown (`host_disconnected`), never "not sent" (`host_offline`).
    await expect(dropped).resolves.toEqual({ ok: false, changed: false, error: "host_disconnected" });
    await expect(registry.listHostDirectories("host-2", "/"))
      .resolves.toMatchObject({ ok: false, error: "host_offline" });
  });

  it("fails a pending read when the host disconnects", async () => {
    const registry = new HostConnectionRegistry();
    const frames: Record<string, unknown>[] = [];
    const connection = sink(frames);
    registry.registerConnection("host-1", connection);
    const pending = registry.requestFolderRead("host-1", { workspace_location_id: "loc-1", kind: "tree", protected: false });
    registry.unregisterConnection("host-1", connection);
    await expect(pending).resolves.toEqual({ ok: false, error: "host_offline" });
  });

  it("returns host_offline without sending when no daemon is connected", async () => {
    const registry = new HostConnectionRegistry();
    await expect(registry.requestFolderRead("missing", { workspace_location_id: "loc-1", kind: "tree", protected: false }))
      .resolves.toEqual({ ok: false, error: "host_offline" });
  });

  it("cancels a pending daemon read when the caller aborts", async () => {
    const registry = new HostConnectionRegistry();
    const frames: Record<string, unknown>[] = [];
    registry.registerConnection("host-1", sink(frames));
    const controller = new AbortController();
    const pending = registry.requestFolderRead("host-1", { workspace_location_id: "loc-1", kind: "tree", protected: false }, controller.signal);
    controller.abort();
    expect(frames.at(-1)).toMatchObject({ type: "folder_read_cancel", request_id: frames[0]!.request_id });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("ignores a reply whose kind does not match the pending request", async () => {
    const registry = new HostConnectionRegistry();
    const frames: Record<string, unknown>[] = [];
    const connection = sink(frames);
    registry.registerConnection("host-1", connection);
    const pending = registry.requestFolderRead("host-1", { workspace_location_id: "loc-1", kind: "tree", protected: false });
    registry.receiveFolderReadResult("host-1", String(frames[0]!.request_id), {
      ok: true,
      kind: "file",
      result: { path: "wrong", content: "wrong", size: 5, line_count: 1 },
    });
    registry.unregisterConnection("host-1", connection);
    await expect(pending).resolves.toMatchObject({ ok: false, error: "host_offline" });
  });

  it("turns a synchronous send failure into a cleaned-up host_offline result", async () => {
    const registry = new HostConnectionRegistry();
    const connection: HostFrameSink = { send: () => { throw new Error("socket closed"); }, close: () => undefined };
    registry.registerConnection("host-1", connection);
    await expect(registry.requestFolderRead("host-1", { workspace_location_id: "loc-1", kind: "tree", protected: false }))
      .resolves.toEqual({ ok: false, error: "host_offline" });
  });

  it("settles an unresponsive read at the fifteen-second deadline", async () => {
    vi.useFakeTimers();
    const registry = new HostConnectionRegistry();
    const frames: Record<string, unknown>[] = [];
    registry.registerConnection("host-1", sink(frames));
    const pending = registry.requestFolderRead("host-1", { workspace_location_id: "loc-1", kind: "tree", protected: false });
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(pending).resolves.toEqual({ ok: false, error: "host_timeout" });
  });
});

describe("HostConnectionRegistry folder writes", () => {
  it("correlates concurrent writes and rejects a mismatched acknowledgement", async () => {
    const registry = new HostConnectionRegistry();
    const frames: Record<string, unknown>[] = [];
    registry.registerConnection("host-1", sink(frames));
    const first = registry.requestFolderWrite("host-1", { workspace_location_id: "loc-1", path: "one.txt", content: "one", expected_exists: false, expected_sha256: null, protected: false });
    const second = registry.requestFolderWrite("host-1", { workspace_location_id: "loc-1", path: "two.txt", content: "two", expected_exists: false, expected_sha256: null, protected: false });
    const firstId = String(frames[0]!.request_id);
    const secondId = String(frames[1]!.request_id);
    registry.receiveFolderWriteResult("host-1", secondId, { ok: true, path: "two.txt", exists: true, sha256: "b".repeat(64), size: 3, line_count: 1 });
    registry.receiveFolderWriteResult("host-1", firstId, { ok: true, path: "wrong.txt", exists: true, sha256: "a".repeat(64), size: 3, line_count: 1 });
    await expect(second).resolves.toMatchObject({ ok: true, path: "two.txt" });
    await expect(first).resolves.toMatchObject({ ok: false, error: "write_failed" });
  });

  it("fails a pending write when the host disconnects", async () => {
    const registry = new HostConnectionRegistry();
    const frames: Record<string, unknown>[] = [];
    const connection = sink(frames);
    registry.registerConnection("host-1", connection);
    const pending = registry.requestFolderWrite("host-1", { workspace_location_id: "loc-1", path: "one.txt", content: "one", expected_exists: false, expected_sha256: null, protected: false });
    registry.unregisterConnection("host-1", connection);
    await expect(pending).resolves.toEqual({ ok: false, error: "host_offline" });
  });
});

describe("HostConnectionRegistry global Skills", () => {
  it("uses the shared request transport and rejects a reply from another Host", async () => {
    const registry = new HostConnectionRegistry();
    const frames: Record<string, unknown>[] = [];
    registry.registerConnection("owner-host", sink(frames));
    const scan = registry.scanHostSkills("owner-host");
    expect(frames[0]?.type).toBe("skill_scan");
    let finished = false;
    void scan.then(() => { finished = true });
    registry.receiveHostActionResult("other-host", String(frames[0]!.request_id), { ok: true, result: { items: [], truncated: false, warnings: [] }, error: null });
    await Promise.resolve();
    expect(finished).toBe(false);
    registry.receiveHostActionResult("owner-host", String(frames[0]!.request_id), { ok: true, result: { items: [], truncated: false, warnings: [] }, error: null });
    await expect(scan).resolves.toMatchObject({ ok: true, result: { items: [] } });
    await expect(registry.scanHostSkills("missing-host")).resolves.toMatchObject({ ok: false, error: "host_offline" });
  });
});
