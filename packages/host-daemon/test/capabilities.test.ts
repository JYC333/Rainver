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
import * as tools from "../src/tools.js";
const { toolsDir } = tools;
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
  it("distinguishes a cold hello from a probe with an empty catalog", async () => {
    const root = await mkdtemp(join(tmpdir(), "rainver-cold-hello-"));
    vi.stubEnv("RAINVER_HOST_CONFIG_DIR", root);
    try {
      expect(await helloInfo()).toMatchObject({ runtime_probes_applied: false, capabilities_json: { installations: {} } });
      expect(await helloInfo({}, [])).toMatchObject({ runtime_probes_applied: true, capabilities_json: { installations: {} } });
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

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

  it("treats inconclusive empty options as transient (short retry backoff, no 15-minute cache, no retry storm) and clears on reconnect", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "rainver-transient-backoff-"));
    const previous = process.env.RAINVER_HOST_CONFIG_DIR;
    process.env.RAINVER_HOST_CONFIG_DIR = configDir;
    __clearRuntimeOptionsCache();
    const lookup: RuntimeLookup[] = [{ runtime_key: "acp_cursor", runtime: "git", login: null }];
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const inconclusive = {
      config_options: [],
      auth_methods: [{ id: "cursor_login", name: "Cursor Login", description: null, type: "agent" as const, args: [], env: {} }],
      session_available: null,
    };
    const recovered = {
      config_options: [{
        id: "model", name: "Model", description: null, category: "model", type: "select" as const,
        current_value: "default", options: [
          { value: "default", name: "Auto", description: null, group: null },
          { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet", description: null, group: null },
        ],
      }],
      auth_methods: inconclusive.auth_methods,
      session_available: null,
    };
    let shouldRecover = false;
    let asks = 0;
    const ask = async () => {
      asks += 1;
      return shouldRecover ? recovered : inconclusive;
    };
    try {
      expect(own(await detectCapabilities(ask, lookup), "acp_cursor")?.options).toEqual(inconclusive);
      expect(asks).toBe(1);
      // Immediate heartbeat within backoff window does not retry storm.
      now += 10_000;
      expect(own(await detectCapabilities(ask, lookup), "acp_cursor")?.options).toEqual(inconclusive);
      expect(asks).toBe(1);
      // After short retry window (15s), retries once; still failing backs off to 30s.
      now += 6_000;
      expect(own(await detectCapabilities(ask, lookup), "acp_cursor")?.options).toEqual(inconclusive);
      expect(asks).toBe(2);
      now += 20_000;
      expect(own(await detectCapabilities(ask, lookup), "acp_cursor")?.options).toEqual(inconclusive);
      expect(asks).toBe(2);
      // Reconnect boundary clears failed backoff immediately.
      shouldRecover = true;
      clearFailedRuntimeOptionsCache();
      expect(own(await detectCapabilities(ask, lookup), "acp_cursor")?.options).toEqual(recovered);
      expect(asks).toBe(3);
    } finally {
      clock.mockRestore();
      if (previous === undefined) delete process.env.RAINVER_HOST_CONFIG_DIR;
      else process.env.RAINVER_HOST_CONFIG_DIR = previous;
      await rm(configDir, { recursive: true, force: true });
    }
  });

  it("retains the last good list within the same scope across transient failures up to its ceiling, and invalidates on logout/re-login/copy change", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "rainver-cursor-cache-"));
    const previous = process.env.RAINVER_HOST_CONFIG_DIR;
    process.env.RAINVER_HOST_CONFIG_DIR = configDir;
    let now = 2_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const dir = join(toolsDir(), "acp_cursor", "2026.12.15");
      const home = join(configDir, "managed-state", "acp_cursor", "home");
      const authDir = join(home, ".config", "cursor");
      const authFile = join(authDir, "auth.json");
      await mkdir(dir, { recursive: true });
      await mkdir(authDir, { recursive: true });
      await writeFile(authFile, "{\"logged\":1}");
      await writeFile(join(dir, "manifest.json"), JSON.stringify({
        runtime_key: "acp_cursor", version: "2026.12.15", command: "/bin/false",
        args: [], env: {}, home, login_command: null, login: null, installed_at: "",
      }));
      const state = { env: { CURSOR_CONFIG_DIR: ".cursor", CURSOR_DATA_DIR: ".cursor" }, home_subdir: ".config", credential_file: "cursor/auth.json" };
      const lookup: RuntimeLookup[] = [{ runtime_key: "acp_cursor", runtime: null, login: null, state }];
      const good = {
        config_options: [{
          id: "model", name: "Model", description: null, category: "model", type: "select" as const,
          current_value: "default",
          options: [
            { value: "default", name: "Auto", description: null, group: null },
            { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet", description: null, group: null },
          ],
        }],
        auth_methods: [{ id: "cursor_login", name: "Cursor Login", description: null, type: "agent" as const, args: [], env: {} }],
        session_available: null,
      };
      const transient = { config_options: [], auth_methods: good.auth_methods, session_available: null };
      const authRefused = { config_options: [], auth_methods: good.auth_methods, session_available: false };
      let nextResponse: typeof good | typeof transient | typeof authRefused = good;
      let asks = 0;
      const ask = async () => { asks += 1; return nextResponse; };

      // Cold success populates cache and lastGood.
      const first = await detectCapabilities(ask, lookup);
      expect(first.installations.acp_cursor?.[0]?.options?.config_options[0]?.id).toBe("model");
      expect(asks).toBe(1);

      // After 15m TTL, transient failure retains lastGood within the same scope without caching failure for 15m.
      now += 16 * 60_000;
      nextResponse = transient;
      const duringTransient = await detectCapabilities(ask, lookup);
      expect(duringTransient.installations.acp_cursor?.[0]?.options).toEqual(good);
      expect(asks).toBe(2);

      // Short retry fires after 15s (not 15m).
      now += 16_000;
      await detectCapabilities(ask, lookup);
      expect(asks).toBe(3);

      // Past the 60m retention ceiling from the last good read, stale retention expires honestly.
      now += 50 * 60_000;
      const expired = await detectCapabilities(ask, lookup);
      expect(expired.installations.acp_cursor?.[0]?.options).toEqual(transient);
      expect(asks).toBe(4);

      // Recover again, then simulate credential file replacement (re-login): scope changes and invalidates immediately.
      now += 61_000;
      nextResponse = good;
      expect((await detectCapabilities(ask, lookup)).installations.acp_cursor?.[0]?.options).toEqual(good);
      expect(asks).toBe(5);

      await writeFile(authFile, "{\"logged\":2,\"rotated\":true}");
      nextResponse = transient;
      const afterRelogin = await detectCapabilities(ask, lookup);
      expect(afterRelogin.installations.acp_cursor?.[0]?.options).toEqual(transient);
      expect(asks).toBe(6);

      // Recover again, then auth refusal (`session_available: false`) evicts lastGood immediately.
      now += 61_000;
      nextResponse = good;
      expect((await detectCapabilities(ask, lookup)).installations.acp_cursor?.[0]?.options).toEqual(good);
      now += 16 * 60_000;
      nextResponse = authRefused;
      const afterRefusal = await detectCapabilities(ask, lookup);
      expect(afterRefusal.installations.acp_cursor?.[0]?.options).toEqual(authRefused);

      // Recover again, then logout (credential file removed) evicts lastGood immediately.
      now += 16 * 60_000;
      nextResponse = good;
      expect((await detectCapabilities(ask, lookup)).installations.acp_cursor?.[0]?.options).toEqual(good);
      await rm(authFile);
      nextResponse = transient;
      const afterLogout = await detectCapabilities(ask, lookup);
      expect(afterLogout.installations.acp_cursor?.[0]?.logged_in).toBe(false);
      expect(afterLogout.installations.acp_cursor?.[0]?.options).toEqual(transient);
    } finally {
      clock.mockRestore();
      if (previous === undefined) delete process.env.RAINVER_HOST_CONFIG_DIR;
      else process.env.RAINVER_HOST_CONFIG_DIR = previous;
      await rm(configDir, { recursive: true, force: true });
      __clearRuntimeOptionsCache();
    }
  });

  it("clears only the targeted installation cache without invalidating sibling copies, and reads login/account state once per copy", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "rainver-scoped-clear-"));
    const previous = process.env.RAINVER_HOST_CONFIG_DIR;
    process.env.RAINVER_HOST_CONFIG_DIR = configDir;
    const loggedInSpy = vi.spyOn(tools, "loggedIn");
    const heldAccountsSpy = vi.spyOn(tools, "heldAccounts");
    try {
      const dir = join(toolsDir(), "acp_cursor", "2026.12.15");
      const home = join(configDir, "managed-state", "acp_cursor", "home");
      await mkdir(dir, { recursive: true });
      await mkdir(join(home, ".cursor"), { recursive: true });
      await writeFile(join(home, ".cursor", "auth.json"), "{\"logged\":1}");
      await writeFile(join(dir, "manifest.json"), JSON.stringify({
        runtime_key: "acp_cursor", version: "2026.12.15", command: "/bin/false",
        args: ["acp"], env: {}, home, login_command: null, login: null, installed_at: "",
      }));
      __clearRuntimeOptionsCache();
      const lookup: RuntimeLookup[] = [{
        runtime_key: "acp_cursor",
        runtime: "git",
        login: null,
        state: { env: {}, home_subdir: ".cursor", credential_file: "auth.json" },
      }];
      const asks: string[] = [];
      const ask = async (_lookup: RuntimeLookup, installation: string) => {
        asks.push(installation);
        return {
          config_options: [{
            id: "model", name: "Model", description: null, category: "model", type: "select" as const,
            current_value: "default", options: [
              { value: "default", name: "Auto", description: null, group: null },
              { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet", description: null, group: null },
            ],
          }],
          auth_methods: [],
          session_available: true,
        };
      };

      await detectCapabilities(ask, lookup);
      expect(asks).toEqual(["own", "managed:2026.12.15"]);
      // Exactly 1 loggedIn + 1 heldAccounts read per copy (own + managed:2026.12.15 = 2 total, never 4).
      expect(loggedInSpy).toHaveBeenCalledTimes(2);
      expect(heldAccountsSpy).toHaveBeenCalledTimes(2);

      // Clearing only managed:2026.12.15 must keep `own` cached on the next heartbeat.
      clearRuntimeOptionsCache("acp_cursor", "managed:2026.12.15");
      asks.length = 0;
      await detectCapabilities(ask, lookup);
      expect(asks).toEqual(["managed:2026.12.15"]);
    } finally {
      loggedInSpy.mockRestore();
      heldAccountsSpy.mockRestore();
      if (previous === undefined) delete process.env.RAINVER_HOST_CONFIG_DIR;
      else process.env.RAINVER_HOST_CONFIG_DIR = previous;
      await rm(configDir, { recursive: true, force: true });
      __clearRuntimeOptionsCache();
    }
  });

  it("uses short backoff and last-good retention for successful acp_cursor probes without switchable models (empty, mode-only, default-only) without changing other runtimes", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "rainver-cursor-no-models-"));
    const previous = process.env.RAINVER_HOST_CONFIG_DIR;
    process.env.RAINVER_HOST_CONFIG_DIR = configDir;
    let now = 5_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    __clearRuntimeOptionsCache();
    try {
      const cursorLookup: RuntimeLookup[] = [{ runtime_key: "acp_cursor", runtime: "git", login: null }];
      const otherLookup: RuntimeLookup[] = [{ runtime_key: "other_vendor_acp", runtime: "git", login: null }];
      const modeOnly = {
        config_options: [{
          id: "mode", name: "Mode", description: null, category: "mode", type: "select" as const,
          current_value: "agent", options: [{ value: "agent", name: "Agent", description: null, group: null }],
        }],
        auth_methods: [],
        session_available: true,
      };
      const defaultOnly = {
        config_options: [
          ...modeOnly.config_options,
          {
            id: "model", name: "Model", description: null, category: "model", type: "select" as const,
            current_value: "default", options: [{ value: "default", name: "Auto", description: null, group: null }],
          },
        ],
        auth_methods: [],
        session_available: true,
      };
      const emptySuccess = { config_options: [], auth_methods: [], session_available: true };
      const good = {
        config_options: [
          ...modeOnly.config_options,
          {
            id: "model", name: "Model", description: null, category: "model", type: "select" as const,
            current_value: "default",
            options: [
              { value: "default", name: "Auto", description: null, group: null },
              { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet", description: null, group: null },
            ],
          },
        ],
        auth_methods: [],
        session_available: true,
      };

      // 1. Cold acp_cursor probe returning session_available: true with mode-only or real default-only
      // must NOT be cached for 15 minutes; short retry fires after 15s and recovers.
      let cursorResponse: typeof modeOnly | typeof defaultOnly | typeof emptySuccess | typeof good = modeOnly;
      let cursorAsks = 0;
      const askCursor = async () => { cursorAsks += 1; return cursorResponse; };

      expect(own(await detectCapabilities(askCursor, cursorLookup), "acp_cursor")?.options).toEqual(modeOnly);
      expect(cursorAsks).toBe(1);
      // Within 15s backoff: no retry storm.
      now += 10_000;
      expect(own(await detectCapabilities(askCursor, cursorLookup), "acp_cursor")?.options).toEqual(modeOnly);
      expect(cursorAsks).toBe(1);
      // After 15s: retries even though session_available was true; default-only is STILL not treated as switchable!
      now += 6_000;
      cursorResponse = defaultOnly;
      expect(own(await detectCapabilities(askCursor, cursorLookup), "acp_cursor")?.options).toEqual(defaultOnly);
      expect(cursorAsks).toBe(2);
      // Second backoff is 30s (not 15 minutes!).
      now += 31_000;
      cursorResponse = good;
      expect(own(await detectCapabilities(askCursor, cursorLookup), "acp_cursor")?.options).toEqual(good);
      expect(cursorAsks).toBe(3);

      // 2. Once good catalog is cached and expires after 15m, a subsequent session_available: true
      // with empty, mode-only, or default-only retains lastGood and retries on short backoff.
      now += 16 * 60_000;
      cursorResponse = defaultOnly;
      expect(own(await detectCapabilities(askCursor, cursorLookup), "acp_cursor")?.options).toEqual(good);
      expect(cursorAsks).toBe(4);
      now += 16_000;
      cursorResponse = emptySuccess;
      expect(own(await detectCapabilities(askCursor, cursorLookup), "acp_cursor")?.options).toEqual(good);
      expect(cursorAsks).toBe(5);

      // 3. Other runtimes keep existing 15-minute caching for session_available: true with default-only or empty options.
      let otherAsks = 0;
      const askOther = async () => { otherAsks += 1; return defaultOnly; };
      expect(own(await detectCapabilities(askOther, otherLookup), "other_vendor_acp")?.options).toEqual(defaultOnly);
      expect(otherAsks).toBe(1);
      now += 5 * 60_000;
      expect(own(await detectCapabilities(askOther, otherLookup), "other_vendor_acp")?.options).toEqual(defaultOnly);
      expect(otherAsks).toBe(1);
    } finally {
      clock.mockRestore();
      if (previous === undefined) delete process.env.RAINVER_HOST_CONFIG_DIR;
      else process.env.RAINVER_HOST_CONFIG_DIR = previous;
      await rm(configDir, { recursive: true, force: true });
      __clearRuntimeOptionsCache();
    }
  });
});
