import { existsSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loginEmbeddedInState, type HostDaemonFrame, type RuntimeProbe } from "@rainver/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askRuntimeOptions } from "../src/api.js";
import { __clearRuntimeOptionsCache, detectCapabilities } from "../src/capabilities.js";
import { saveConfig } from "../src/config.js";
import { runHostCommand } from "../src/commandRun.js";
import { handleLaunch } from "../src/execution.js";
import { materializeProviderBinding } from "../src/providerBinding.js";
import { managedToolHome, toolsDir } from "../src/tools.js";

/** The binds of every strict namespace a launch asked for; CI has no bubblewrap to look inside one. */
const namespaces = vi.hoisted(() => [] as string[][]);
vi.mock("../src/strictNamespace.js", async (original) => {
  const actual = await original<typeof import("../src/strictNamespace.js")>();
  return { ...actual, buildStrictNamespaceCommand: (...input: Parameters<typeof actual.buildStrictNamespaceCommand>) => {
    const plan = actual.buildStrictNamespaceCommand(...input);
    namespaces.push(plan.args);
    return { ...plan, command: "/bin/true", args: [] };
  } };
});

// A stand-in for OpenCode with its two storage layouts and nothing else. 1.x
// reads `auth.json` on every start; 2.x reads accounts from the store that also
// holds sessions, and imports an `auth.json` it finds when it creates one. The
// real 2.5.1 binary is exercised by opencodeNativeLogin.acceptance.mjs.
const fakeCli = (version: string) => `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const version = ${JSON.stringify(version)};
if (process.argv[2] === "--version") { console.log(version); process.exit(0); }
const data = path.join(process.env.XDG_DATA_HOME || path.join(process.env.HOME, ".local/share"), "opencode");
const read = file => { try { return JSON.parse(fs.readFileSync(path.join(data, file), "utf8")); } catch { return undefined; } };
fs.mkdirSync(data, { recursive: true });
const embedded = /^\\D*[2-9]\\./.test(version);
const store = read("store.json") ?? { accounts: embedded ? read("auth.json") ?? {} : {}, sessions: 0 };
const accounts = embedded ? store.accounts : read("auth.json") ?? {};
const models = ["opencode/free", ...Object.keys(accounts).map(id => id + "/model")];
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (method === "session/new") { store.sessions += 1; fs.writeFileSync(path.join(data, "store.json"), JSON.stringify(store)); }
  const result = method === "initialize" ? { protocolVersion: 1, agentInfo: { name: "OpenCode", version } }
    : { sessionId: "s", configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: models[0],
        options: models.map(value => ({ value, name: value })) }] };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});
`;

const STATE = {
  env: { XDG_DATA_HOME: ".local/share", XDG_CONFIG_HOME: ".config", XDG_STATE_HOME: ".local/state", XDG_CACHE_HOME: ".cache" },
  home_subdir: ".local/share/opencode",
  credential_file: "auth.json",
  accounts_format: "json_object_by_provider" as const,
  login_embedded_since: "2.0.0",
};
const LOGIN_LINK = { home_subdir: STATE.home_subdir, credential_file: STATE.credential_file, login_embedded_since: "2.0.0" };
const PROBE = {
  runtime_key: "opencode", runtime: "opencode", argv: ["opencode", "acp"], distribution: null, version: null,
  login: null, state: STATE, remote_host_only: false,
} as unknown as RuntimeProbe;
const SECRET = "SYNTHETIC-NOT-A-KEY";

let root: string;
let home: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rainver-embedded-login-"));
  home = join(root, "home");
  await mkdir(join(root, "bin"), { recursive: true });
  await mkdir(join(root, "work"));
  await mkdir(join(root, "tmp"));
  vi.stubEnv("TMPDIR", join(root, "tmp"));
  await mkdir(join(home, STATE.home_subdir), { recursive: true });
  vi.stubEnv("RAINVER_HOST_CONFIG_DIR", join(root, "config"));
  vi.stubEnv("RAINVER_HOST_BWRAP", "/nonexistent/rainver-test-bwrap");
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", `${join(root, "bin")}:${process.env.PATH}`);
  for (const key of Object.keys(STATE.env)) vi.stubEnv(key, undefined);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
  await saveConfig({ server_url: "http://127.0.0.1:1", host_id: "host-1", trust: "trusted", token: "t", workspaces: { "folder-1": join(root, "work") } });
  __clearRuntimeOptionsCache();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  __clearRuntimeOptionsCache();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function installOwn(version: string): Promise<void> {
  await writeFile(join(root, "bin", "opencode"), fakeCli(version), { mode: 0o755 });
}

async function installManaged(version: string): Promise<string> {
  const directory = join(toolsDir(), "opencode", version);
  const managedHome = managedToolHome("opencode");
  await mkdir(directory, { recursive: true });
  await mkdir(join(managedHome, STATE.home_subdir), { recursive: true });
  await writeFile(join(directory, "opencode"), fakeCli(version), { mode: 0o755 });
  await writeFile(join(directory, "manifest.json"), JSON.stringify({
    runtime_key: "opencode", version, runtime_version: null, command: join(directory, "opencode"), args: ["acp"], env: {},
    home: managedHome, login_command: null, login: null, installed_at: "2026-12-14T00:00:00.000Z",
  }));
  return managedHome;
}

const storeOf = (base: string) => join(base, STATE.home_subdir, "store.json");
const account = { minimax: { type: "api", key: SECRET } };

async function probed(installation: string) {
  const report = await detectCapabilities(askRuntimeOptions([PROBE]), [PROBE]);
  const copy = report.installations.opencode?.find(entry => entry.id === installation);
  const model = copy?.options?.config_options.find(option => option.id === "model");
  return { copy, models: model?.type === "select" ? model.options.map(option => option.value) : null };
}

/** What the ACP session of a real dispatch offers, and the profile it ran in. */
async function launched(installation: string, agent = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa") {
  const frames: HostDaemonFrame[] = [];
  const run = `run-${Math.random().toString(36).slice(2)}`;
  const done = new Promise<void>((resolve) => {
    void handleLaunch({
      run_id: run, launch_id: run, workspace_location_id: "folder-1", runtime_key: "opencode", installation,
      argv: ["opencode", "acp"], keep_stdin_open: false,
      stdin: ["initialize", "session/new"].map((method, index) => `${JSON.stringify({ jsonrpc: "2.0", id: index + 1, method, params: {} })}\n`).join(""),
      provider_binding: {
        profile_key: `agents/${agent}/conversation/cccccccc-cccc-4ccc-8ccc-cccccccccccc/opencode/ambient`,
        env: {}, profile_env: STATE.env, files: [], credential_source: "host_login", login_link: LOGIN_LINK,
      },
    } as Parameters<typeof handleLaunch>[0], (frame) => { frames.push(frame); if (frame.type === "complete") resolve(); }, () => {});
  });
  await done;
  const output = frames.filter(frame => frame.type === "output").map(frame => frame.type === "output" ? frame.chunk : "").join("");
  const answers = output.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line) as { id: number; result: Record<string, never> });
  const session = answers.find(answer => answer.id === 2)?.result as { configOptions: { options: { value: string }[] }[] } | undefined;
  expect(session, JSON.stringify(frames)).toBeDefined();
  return {
    models: session!.configOptions[0]!.options.map(option => option.value),
    profile: join(root, "config", "agents", agent, "profiles", "conversation", "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "opencode", "ambient"),
    wire: JSON.stringify(frames),
  };
}

describe("deciding whether a copy embeds its login", () => {
  it("compares whatever the CLI prints, and treats an unreadable version as embedded", () => {
    for (const [version, embedded] of [
      ["1.18.31", false], ["opencode 1.99.0", false], ["2.0.0", true], ["opencode v2.5.1", true], ["10.0.0", true], ["", true], [null, true],
    ] as const) expect(loginEmbeddedInState(STATE, version), String(version)).toBe(embedded);
    expect(loginEmbeddedInState({}, null)).toBe(false);
    expect(loginEmbeddedInState(null, "2.5.1")).toBe(false);
  });
});

describe("a CLI that keeps its login in its session store", () => {
  it.each(["own", "managed:2.5.1"])("reports for %s exactly the models an Agent's launch gets, and shares neither account nor history", async (installation) => {
    await installOwn("opencode v2.5.1");
    const managedHome = await installManaged("2.5.1");
    const loginHome = installation === "own" ? home : managedHome;
    const store = JSON.stringify({ accounts: account, sessions: 7 });
    await writeFile(storeOf(loginHome), store);

    const probe = await probed(installation);
    const first = await launched(installation);
    const second = await launched(installation, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");

    expect(probe.models).toEqual(["opencode/free"]);
    expect(first.models).toEqual(probe.models);
    expect(second.models).toEqual(probe.models);
    expect(probe.copy).toMatchObject({ logged_in: null, login_unshareable: true });
    expect(probe.copy).not.toHaveProperty("accounts");
    // Each Agent has its own history, and neither probe nor Run wrote to the installation's.
    for (const { profile } of [first, second]) expect(JSON.parse(await readFile(storeOf(profile), "utf8"))).toEqual({ accounts: {}, sessions: 1 });
    expect(await readFile(storeOf(loginHome), "utf8")).toBe(store);
    expect(first.wire + JSON.stringify(probe)).not.toContain(SECRET);
    // The probe's own state is gone with it.
    expect((await readdir(join(root, "tmp"))).filter(name => name.startsWith("rainver-acp-probe"))).toEqual([]);
  });

  it("does not let an upgrade from 1.x import the old login into an Agent's store, where a logout could not reach it", async () => {
    await writeFile(join(home, STATE.home_subdir, "auth.json"), JSON.stringify(account));
    await installOwn("1.18.31");
    const before = await launched("own");
    expect(before.models).toContain("minimax/model");
    expect((await lstat(join(before.profile, STATE.home_subdir, "auth.json"))).isSymbolicLink()).toBe(true);
    await rm(storeOf(before.profile));

    await installOwn("opencode v2.5.1");
    const after = await launched("own");
    expect(after.models).toEqual(["opencode/free"]);
    expect(await readFile(storeOf(after.profile), "utf8")).not.toContain(SECRET);
    // The installation's own file is the person's and stays.
    expect(existsSync(join(home, STATE.home_subdir, "auth.json"))).toBe(true);

    // Rolling back restores the file link the older version can share.
    await installOwn("1.18.31");
    expect((await launched("own")).models).toContain("minimax/model");
  });
});

describe("a CLI version that still has a credential file", () => {
  it("keeps sharing it: probe and launch both offer the account, and a logout revokes it for the next Run", async () => {
    await installOwn("1.18.31");
    await writeFile(join(home, STATE.home_subdir, "auth.json"), JSON.stringify(account));
    const probe = await probed("own");
    expect(probe.copy).toMatchObject({ logged_in: true, accounts: [{ id: "minimax", kind: "api" }] });
    expect(probe.copy).not.toHaveProperty("login_unshareable");
    expect(probe.models).toEqual(["opencode/free", "minimax/model"]);
    expect((await launched("own")).models).toEqual(probe.models);

    await rm(join(home, STATE.home_subdir, "auth.json"));
    expect((await launched("own")).models).toEqual(["opencode/free"]);
  });
});

describe("withholding a credential file", () => {
  const frame = { profile_key: "p", env: {}, profile_env: STATE.env, files: [], credential_source: "host_login" as const, login_link: LOGIN_LINK };

  it.each(["symlink", "hard link", "dangling link"])("removes a %s this daemon made", async (kind) => {
    const profile = join(root, "profile");
    const source = join(home, STATE.home_subdir, "auth.json");
    const target = join(profile, STATE.home_subdir, "auth.json");
    await mkdir(join(profile, STATE.home_subdir), { recursive: true });
    if (kind !== "dangling link") await writeFile(source, SECRET);
    await (kind === "hard link" ? link(source, target) : symlink(source, target));
    await materializeProviderBinding(frame, profile, home, () => {}, true);
    await expect(lstat(target)).rejects.toThrow();
    if (kind !== "dangling link") expect((await stat(source)).nlink).toBe(1);
  });

  it("sets a private refreshed credential aside instead of deleting the only live token, however often the CLI goes back and forth", async () => {
    const profile = join(root, "profile");
    const directory = join(profile, STATE.home_subdir);
    const source = join(home, STATE.home_subdir, "auth.json");
    await mkdir(directory, { recursive: true });
    await writeFile(source, "installation");
    // What a daemon before this one left under its fixed name.
    await writeFile(join(directory, "auth.json.rainver-withheld"), "saved-0");
    const lines: string[] = [];
    for (const token of ["saved-1", "saved-2"]) {
      await writeFile(join(directory, "auth.json"), token);
      await materializeProviderBinding(frame, profile, home, line => lines.push(line), true);
      // Back on 1.x the profile shares the installation's login again.
      await materializeProviderBinding(frame, profile, home, () => {}, false);
      expect(await readFile(join(directory, "auth.json"), "utf8")).toBe("installation");
      // Its refresh replaces the link by rename.
      await rm(join(directory, "auth.json"));
    }
    const kept = await readdir(directory);
    expect(kept.every(name => name.startsWith("auth.json.rainver-withheld"))).toBe(true);
    expect((await Promise.all(kept.map(name => readFile(join(directory, name), "utf8")))).sort()).toEqual(["saved-0", "saved-1", "saved-2"]);
    expect(await readFile(source, "utf8")).toBe("installation");
    expect(lines).toEqual([expect.stringContaining("set aside"), expect.stringContaining("set aside")]);
  });
});

describe("strict namespaces", () => {
  it.each([["2.5.1", false], ["1.18.31", true]] as const)("with %s mounts the installation's login home: %s", async (version, mounted) => {
    await saveConfig({ server_url: "http://127.0.0.1:1", host_id: "host-1", trust: "strict", token: "t", workspaces: { "folder-1": join(root, "work") } });
    const loginHome = await installManaged(version);
    await writeFile(join(loginHome, STATE.home_subdir, "auth.json"), JSON.stringify(account));
    for (const sandbox_mode of ["read_only", "read_write"] as const) {
      namespaces.length = 0;
      await new Promise<void>((resolve) => {
        void handleLaunch({
          run_id: `strict-${sandbox_mode}`, launch_id: `strict-${sandbox_mode}`, workspace_location_id: "folder-1", runtime_key: "opencode",
          installation: `managed:${version}`, argv: ["opencode", "acp"], isolation: { sandbox_mode, egress_profile: "none" },
          provider_binding: {
            profile_key: "agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/conversation/cccccccc-cccc-4ccc-8ccc-cccccccccccc/opencode/ambient",
            env: {}, profile_env: STATE.env, files: [], credential_source: "host_login", login_link: LOGIN_LINK,
          },
        }, (frame) => { if (frame.type === "complete") resolve(); }, () => {});
      });
      expect(namespaces).toHaveLength(1);
      expect(namespaces[0]!.some(argument => argument.startsWith(loginHome))).toBe(mounted);
    }
  });

  const PROFILE_KEY = "agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/conversation/cccccccc-cccc-4ccc-8ccc-cccccccccccc/opencode";
  async function strictLaunch(version: string, binding: Record<string, unknown>) {
    await saveConfig({ server_url: "http://127.0.0.1:1", host_id: "host-1", trust: "strict", token: "t", workspaces: { "folder-1": join(root, "work") } });
    const loginHome = await installManaged(version);
    await writeFile(join(loginHome, STATE.home_subdir, "auth.json"), JSON.stringify(account));
    await writeFile(storeOf(loginHome), JSON.stringify({ accounts: account, sessions: 3 }));
    namespaces.length = 0;
    const complete = await new Promise<Extract<HostDaemonFrame, { type: "complete" }>>((resolve) => {
      void handleLaunch({
        run_id: "strict-run", launch_id: "strict-run", workspace_location_id: "folder-1", runtime_key: "opencode",
        installation: `managed:${version}`, argv: ["opencode", "acp"], isolation: { sandbox_mode: "read_write", egress_profile: "none" },
        provider_binding: { env: {}, profile_env: STATE.env, files: [], ...binding },
      } as unknown as Parameters<typeof handleLaunch>[0], (frame) => { if (frame.type === "complete") resolve(frame); }, () => {});
    });
    return { loginHome, complete };
  }

  // A shared host's installation HOME holds every account and session of it.
  it.each(["1.18.31", "2.5.1"])("mounts no login home for a provider-bound %s Run", async (version) => {
    const { loginHome } = await strictLaunch(version, {
      profile_key: `${PROFILE_KEY}/provider.network`, credential_source: "provider_lease", login_link: null,
      files: [{ relative_path: ".config/opencode/opencode.json", contents: "{}" }],
    });
    expect(namespaces).toHaveLength(1);
    expect(namespaces[0]!.join("\n")).not.toContain(loginHome);
    // The Run still has its own state and the executable it runs.
    expect(namespaces[0]!.some(argument => argument.endsWith("/opencode/provider.network"))).toBe(true);
    expect(namespaces[0]!.some(argument => argument.startsWith(join(toolsDir(), "opencode", version)))).toBe(true);
  });

  it("mounts none for a native Run whose frame links no login either", async () => {
    const { loginHome } = await strictLaunch("1.18.31", { profile_key: `${PROFILE_KEY}/ambient`, credential_source: "host_login", login_link: null });
    expect(namespaces).toHaveLength(1);
    expect(namespaces[0]!.join("\n")).not.toContain(loginHome);
  });

  it.each(["1.18.31", "2.5.1"])("refuses an older control plane's provider frame that still names a login, before %s starts", async (version) => {
    const { complete } = await strictLaunch(version, { profile_key: `${PROFILE_KEY}/provider.network`, credential_source: "provider_lease", login_link: LOGIN_LINK });
    expect(complete).toMatchObject({ exit_code: 1, error: expect.stringContaining("must not use the Host's login credential") });
    expect(namespaces).toEqual([]);
  });

  it("gives a verification command the runtime's tree and not its login", async () => {
    await saveConfig({ server_url: "http://127.0.0.1:1", host_id: "host-1", trust: "strict", token: "t", workspaces: { "folder-1": join(root, "work") } });
    const loginHome = await installManaged("1.18.31");
    namespaces.length = 0;
    await runHostCommand({
      request_id: "verify", workspace_location_id: "folder-1", runtime_tree_key: "opencode", runtime_installation: "managed:1.18.31",
      command: ["/bin/cat", join(loginHome, STATE.home_subdir, "auth.json")], timeout_seconds: 30,
    });
    expect(namespaces).toHaveLength(1);
    const binds = namespaces[0]!.slice(0, namespaces[0]!.lastIndexOf("/bin/cat"));
    expect(binds.filter(argument => argument.startsWith(loginHome))).toEqual([]);
    expect(binds.some(argument => argument.startsWith(join(toolsDir(), "opencode", "1.18.31")))).toBe(true);
  });
});
