import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HostCapabilitiesSchema } from "@rainver/protocol";
import {
  clearFailedRuntimeOptionsCache,
  clearRuntimeOptionsCache,
  detectCapabilities,
  executionWorkspaceCapability,
  __clearRuntimeOptionsCache,
  type RuntimeLookup,
} from "../src/capabilities.js";
import { toolsDir } from "../src/tools.js";
import { helloInfo } from "../src/api.js";
import * as acpProbe from "../src/acpProbe.js";

/** What the server names in `hello_ack`; the daemon looks for nothing else but git. */
const VENDORS: RuntimeLookup[] = [
  { runtime_key: "claude_code", runtime: "claude", login: null },
  { runtime_key: "codex_cli", runtime: "codex", login: null },
  { runtime_key: "opencode", runtime: "opencode", login: null },
];

/** The machine's own copy of an adapter, if this machine has the binary. */
function own(capabilities: Awaited<ReturnType<typeof detectCapabilities>>, runtimeKey: string) {
  return capabilities.installations[runtimeKey]?.find((entry) => entry.id === "own") ?? null;
}

describe("capability discovery", () => {
  it('does not offer colon-named worktree resources on native Windows',()=>{
    expect(executionWorkspaceCapability('win32')).toBeUndefined();
    expect(executionWorkspaceCapability('linux')).toEqual({version:2,reclaim:7,shared_review:1,preserve_source:1,lifecycle:1});
    expect(executionWorkspaceCapability('darwin')).toEqual({version:2,reclaim:7,shared_review:1,preserve_source:1,lifecycle:1});
  });

  it("detects git, which every environment running this test suite has installed", async () => {
    const capabilities = await detectCapabilities();
    expect(capabilities.runtimes).toContain("git");
    expect(capabilities.versions.git).toMatch(/git version/i);
    expect(capabilities.execution_workspaces).toEqual(executionWorkspaceCapability());
  });

  it("looks only for the runtimes the server named, plus git", async () => {
    const capabilities = await detectCapabilities(undefined, [{ runtime_key: "x", runtime: "definitely-not-a-binary-on-path", login: null }]);
    expect(capabilities.runtimes).toEqual(["git"]);
    expect(capabilities.installations).toEqual({});
  });

  it("never throws for a binary that is not on PATH — it is simply absent from the result", async () => {
    const capabilities = await detectCapabilities(undefined, VENDORS);
    // claude/codex/opencode are not guaranteed to be installed in a CI
    // environment; the contract under test is "absent, not thrown".
    for (const lookup of VENDORS) {
      if (!capabilities.runtimes.includes(lookup.runtime!)) {
        expect(capabilities.versions[lookup.runtime!]).toBeUndefined();
        expect(capabilities.installations[lookup.runtime_key]).toBeUndefined();
      }
    }
  });

  it("does not advertise a vendor runtime until its adapter is ready", async () => {
    const lookup: RuntimeLookup[] = [{ runtime_key: "test_adapter", runtime: "git", login: null }];
    const unavailable = await detectCapabilities(undefined, lookup, async () => false);
    expect(unavailable.installations.test_adapter).toBeUndefined();

    const available = await detectCapabilities(undefined, lookup, async () => true);
    expect(available.installations.test_adapter?.[0]?.id).toBe("own");
  });
});

describe("what a runtime says it can be set to", () => {
  afterEach(() => { __clearRuntimeOptionsCache(); });

  it("preserves the runtime's generic ACP config options on the copy they belong to", async () => {
    __clearRuntimeOptionsCache();
    const capabilities = await detectCapabilities(async () => ({
      config_options: [{
        id: "effort", name: "Effort", description: null, category: "thought_level",
        type: "select" as const, current_value: "high",
        options: ["low", "high", "xhigh"].map(value => ({ value, name: value, description: null, group: null })),
      }],
    }), VENDORS);

    for (const copies of Object.values(capabilities.installations)) {
      for (const copy of copies) {
        expect(copy.options?.config_options[0]).toMatchObject({ id: "effort", current_value: "high" });
      }
    }
  });

  it("reports no options when the ACP runtime cannot be asked", async () => {
    const copy = own(await detectCapabilities(async () => null, VENDORS), "codex_cli");
    if (!copy) return;
    expect(copy.options).toBeNull();
  });

  it("retries failed option probes after a control-plane reconnect", async () => {
    __clearRuntimeOptionsCache();
    const installedLookup: RuntimeLookup[] = [{ runtime_key: "test", runtime: "git", login: null }];
    let available = false;
    let asks = 0;
    const ask = async () => {
      asks += 1;
      return available ? { config_options: [] } : null;
    };
    await detectCapabilities(ask, installedLookup);
    const failedAsks = asks;
    available = true;
    await detectCapabilities(ask, installedLookup);
    expect(asks).toBe(failedAsks);

    clearFailedRuntimeOptionsCache();
    await detectCapabilities(ask, installedLookup);
    expect(asks).toBeGreaterThan(failedAsks);
  });

  it("asks each copy once, not on every heartbeat", async () => {
    // Every ask starts an agent process; the answer changes only when the CLI
    // is reconfigured or upgraded.
    __clearRuntimeOptionsCache();
    // Keep this cache assertion independent of the real host's managed tools.
    // Other capability/install tests may run in parallel and add a managed
    // copy while the two heartbeats below are in flight.
    const lookup: RuntimeLookup[] = [{ runtime_key: "capability_cache_test", runtime: "git", login: null }];
    let asks = 0;
    const ask = async () => {
      asks += 1;
      return {
        config_options: [],
      };
    };
    const first = await detectCapabilities(ask, lookup);
    const asksAfterFirst = asks;
    await detectCapabilities(ask, lookup);
    expect(asks).toBe(asksAfterFirst);
    expect(asksAfterFirst).toBe(Object.values(first.installations).flat().length);
  });

  it("joins an in-flight option query and retains those options when the next probe is deferred", async () => {
    const lookup: RuntimeLookup[] = [{ runtime_key: "pending_catalog", runtime: "git", login: null }];
    const options = { config_options: [], session_available: true };
    let finish!: (result: typeof options) => void;
    const gate = new Promise<typeof options>(resolve => { finish = resolve; });
    const ask = vi.fn(() => gate);
    const first = detectCapabilities(ask, lookup);
    const second = detectCapabilities(ask, lookup);
    try {
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    } finally {
      finish(options);
    }
    for (const report of await Promise.all([first, second])) {
      expect(own(report, "pending_catalog")?.options).toEqual(options);
    }
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
    try {
      const deferred = vi.fn(async () => undefined);
      const report = await detectCapabilities(deferred, lookup);
      expect(deferred).toHaveBeenCalledOnce();
      expect(own(report, "pending_catalog")?.options).toEqual(options);
    } finally {
      clock.mockRestore();
    }
  });

  it.runIf(process.platform === "linux")("leaves a near-expiry Claude login to Run preparation and probes only a fresh store", async () => {
    const root = await mkdtemp(join(tmpdir(), "rainver-claude-heartbeat-"));
    vi.stubEnv("RAINVER_HOST_CONFIG_DIR", root);
    const ask = vi.spyOn(acpProbe, "probeAcpOptions").mockResolvedValue({ config_options: [] });
    try {
      const home = join(root, "managed-state", "claude_code", "home");
      const storage = join(home, ".claude");
      const tree = join(toolsDir(), "claude_code", "1.0.0");
      await mkdir(storage, { recursive: true });
      await mkdir(tree, { recursive: true });
      await writeFile(join(tree, "manifest.json"), JSON.stringify({
        runtime_key: "claude_code", version: "1.0.0", command: "/bin/true", args: [], home,
        env: { CLAUDE_CODE_EXECUTABLE: "/bin/true" }, login_command: null, login: null, installed_at: "",
      }));
      const probes = [{
        runtime_key: "claude_code", runtime: null, argv: ["claude-agent-acp"], login: null,
        distribution: null, version: null, remote_host_only: false,
        state: { env: { CLAUDE_CONFIG_DIR: ".claude" }, home_subdir: ".claude", credential_file: ".credentials.json" },
      }];
      const save = (duration: number) => writeFile(join(storage, ".credentials.json"), JSON.stringify({
        claudeAiOauth: { accessToken: "fixture", refreshToken: "fixture", expiresAt: Date.now() + duration },
      }));
      await save(9 * 60_000);
      const waiting = await helloInfo({}, probes);
      expect(HostCapabilitiesSchema.parse(waiting.capabilities_json).installations.claude_code?.[0])
        .toMatchObject({ logged_in: true, options: null });
      expect(ask).not.toHaveBeenCalled();
      await save(11 * 60_000);
      await helloInfo({}, probes);
      expect(ask).toHaveBeenCalledExactlyOnceWith(
        expect.any(String), expect.any(Array),
        expect.objectContaining({ CLAUDE_SECURESTORAGE_CONFIG_DIR: storage }),
        expect.any(String), undefined, expect.any(Function), "claude_code", { authenticate: false },
      );
    } finally {
      ask.mockRestore();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports generic ACP authentication state and refreshes it after login", async () => {
    __clearRuntimeOptionsCache();
    const lookup: RuntimeLookup[] = [{ runtime_key: "test", runtime: "git", login: null }];
    let session_available = false;
    let asks = 0;
    const ask = async () => {
      asks += 1;
      return {
        config_options: [],
        auth_methods: [{ id: "browser", name: "Browser", description: null, type: "agent" as const, args: [], env: {} }],
        session_available,
      };
    };
    expect(own(await detectCapabilities(ask, lookup), "test")).toMatchObject({ logged_in: false });
    session_available = true;
    expect(own(await detectCapabilities(ask, lookup), "test")).toMatchObject({ logged_in: false });
    clearRuntimeOptionsCache("test", "own");
    expect(own(await detectCapabilities(ask, lookup), "test")).toMatchObject({ logged_in: true });
    expect(asks).toBe(2);
  });

  it("keeps an explicit built-in login flow authoritative", async () => {
    __clearRuntimeOptionsCache();
    const login = { command: ["git", "credential"] };
    const state = { env: {}, home_subdir: ".missing", credential_file: "auth" };
    const copy = own(await detectCapabilities(async () => ({
      config_options: [],
      auth_methods: [{ id: "generic", name: "Generic", description: null, type: "agent" as const, args: [], env: {} }],
      session_available: true,
    }), [{ runtime_key: "test", runtime: "git", login, state }]), "test");
    expect(copy?.logged_in).toBe(false);
    expect(copy?.options?.auth_methods).toEqual([]);
  });

  it("adds a proven fixed CLI login without hiding ACP auth for a managed copy", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "rainver-cli-login-capability-"));
    const previous = process.env.RAINVER_HOST_CONFIG_DIR;
    process.env.RAINVER_HOST_CONFIG_DIR = configDir;
    try {
      const dir = join(toolsDir(), "cli_login_test", "1.0.0");
      const home = join(configDir, "managed-state", "cli_login_test", "home");
      const script = join(dir, "agent.cjs");
      await mkdir(dir, { recursive: true });
      await mkdir(home, { recursive: true });
      await writeFile(script, "process.exit(process.argv[2] === 'login' && process.argv[3] === '--help' ? 0 : 1)\n");
      await writeFile(join(dir, "manifest.json"), JSON.stringify({
        runtime_key: "cli_login_test", version: "1.0.0", command: process.execPath,
        args: [script, "acp"], entry_args: [script], env: {}, home, login_command: null, login: null, installed_at: "",
      }));
      __clearRuntimeOptionsCache();
      const capabilities = await detectCapabilities(async () => ({
        config_options: [], session_available: false,
        auth_methods: [{ id: "existing", name: "Existing login", description: null, type: "agent", args: [], env: {} }],
      }), [{ runtime_key: "cli_login_test", runtime: null, login: null }]);
      expect(capabilities.installations.cli_login_test?.[0]?.options).toMatchObject({
        auth_methods: [expect.objectContaining({ id: "existing", name: "Existing login", type: "agent" })],
        cli_login_available: true,
      });
    } finally {
      if (previous === undefined) delete process.env.RAINVER_HOST_CONFIG_DIR;
      else process.env.RAINVER_HOST_CONFIG_DIR = previous;
      await rm(configDir, { recursive: true, force: true });
      __clearRuntimeOptionsCache();
    }
  });
});
