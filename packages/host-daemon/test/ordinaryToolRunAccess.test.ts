import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Fault injection for the one branch a real process group cannot be made to
 * take on demand: `settleProcessGroup` failing. Test-only module mock; the
 * daemon has no switch for it. `next` is asked instead, once, and what it
 * answers is waited for before the failure (`launchUnsettled`).
 */
const settleControl = vi.hoisted(() => ({ next: null as (() => Promise<void>) | null }));
vi.mock("../src/processGroup.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/processGroup.js")>();
  return {
    ...original,
    settleProcessGroup: async (...args: Parameters<typeof original.settleProcessGroup>) => {
      const { next } = settleControl;
      if (!next) return original.settleProcessGroup(...args);
      settleControl.next = null;
      await next();
      throw new Error("injected: process group state unreadable");
    },
  };
});
import { saveConfig } from "../src/config.js";
import { handleLaunch, hasInFlightRuns, planStrictLaunch, runDirForTests, setEgressProxy, sweepStaleRunProfiles, withRuntimeKeyDrained, type LaunchFrame } from "../src/execution.js";
import { executeWorkspaceCommand } from "../src/executionWorkspace.js";
import { startEgressProxy } from "../src/egressProxy.js";
import * as gitDiff from "../src/gitDiff.js";
import { connect } from "node:net";
import { isLeaseBusy } from "../src/locationLease.js";
import {
  closeAllOrdinaryAccountSessions,
  handleOrdinaryAccountRequest,
  openOrdinaryAccountSession,
  ordinaryAccountRoot,
} from "../src/ordinaryToolAccounts.js";
import { applyRunOrdinaryToolsEnv, prepareRunOrdinaryTools, resolvesWithin } from "../src/ordinaryToolRunAccess.js";
import { TASK_BUSY } from "../src/taskWorktree.js";
import { buildStrictNamespaceCommand } from "../src/strictNamespace.js";
import { symlink } from "node:fs/promises";
import { __clearOrdinaryToolVersionCache, handleOrdinaryToolAction } from "../src/ordinaryTools.js";
import { FAKE_LARK, installManagedLark, seedAccount } from "./support/managedLark.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
let root: string;
let configDir: string;
let savedEnv: NodeJS.ProcessEnv;
let scratchCount = 0;
/** A fresh Run directory, as `execution.ts` passes `runs/<id>`. */
const scratch = () => join(root, "run-scratch", String(++scratchCount));
const daemonRoot = dirname(dirname(fileURLToPath(import.meta.url)));

/** The Host user's HOME, holding their own default lark-cli login, which no Run without a personal account may use. */
async function hostDefaultLogin() {
  const hostHome = join(root, "host-home");
  await mkdir(join(hostHome, ".lark-cli"), { recursive: true });
  await writeFile(join(hostHome, ".lark-cli", "user"), "HostOwner");
  process.env.HOME = hostHome;
  return hostHome;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rainver-ordinary-run-"));
  configDir = join(root, "config");
  await mkdir(configDir);
  savedEnv = { ...process.env };
  process.env.RAINVER_HOST_CONFIG_DIR = configDir;
  process.env.PATH = "/usr/bin:/bin";
  process.env.LARKSUITE_CLI_APP_SECRET = "inherited-secret";
  process.env.OPENCLAW_HOME = "/elsewhere";
  process.env.ANTHROPIC_API_KEY = "provider-key";
  __clearOrdinaryToolVersionCache();
});

afterEach(async () => {
  vi.restoreAllMocks();
  closeAllOrdinaryAccountSessions();
  process.env = savedEnv;
  await rm(root, { recursive: true, force: true });
});

describe("ordinary tools in a Run", () => {
  it("changes nothing for a launch without the field, and never picks an account the launch did not name", async () => {
    expect(await prepareRunOrdinaryTools(undefined, true, { scratchParent: scratch() })).toBeNull();
    await installManagedLark();
    await seedAccount(A, "Alice");
    const tools = (await prepareRunOrdinaryTools({ accounts: [] }, true, { scratchParent: scratch() }))!;
    // Explicit, empty and this Run's own: never the Host's default login.
    expect(tools.env.LARKSUITE_CLI_CONFIG_DIR).toMatch(new RegExp(`^${join(root, "run-scratch", String(scratchCount))}/ordinary-tools-[^/]+/config$`));
    expect(JSON.parse(tools.env.RAINVER_ORDINARY_TOOLS!).accounts).toEqual({ "lark-cli": "none" });
    expect(tools.binds.some((bind) => bind.path.includes("ordinary-tool-state"))).toBe(false);
    expect(tools.binds.filter((bind) => bind.access === "read_write").map((bind) => bind.path))
      .toEqual([tools.env.LARKSUITE_CLI_CONFIG_DIR, tools.env.LARKSUITE_CLI_DATA_DIR]);
    tools.release();
  });

  it("reports what each mode can actually provide", async () => {
    const elsewhere = join(root, "opt");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "lark-cli"), FAKE_LARK);
    await chmod(join(elsewhere, "lark-cli"), 0o755);
    expect((await handleOrdinaryToolAction({ action: "register", tool_id: "lark_cli", path: join(elsewhere, "lark-cli") }, () => {})).ok).toBe(true);
    await seedAccount(A, "Alice");
    // A registered copy outside the system roots has an unknown dependency
    // closure: a strict namespace does not get it, and no account is offered.
    const strict = (await prepareRunOrdinaryTools({ accounts: [{ tool_id: "lark_cli", account_key: A }] }, true, { scratchParent: scratch() }))!;
    expect(JSON.parse(strict.env.RAINVER_ORDINARY_TOOLS!)).toMatchObject({ tools: { "lark-cli": "not_in_sandbox", jq: expect.any(String) }, accounts: { "lark-cli": "tool_unavailable" } });
    strict.release();
    // A trusted Host's Run uses it where it is.
    const trusted = (await prepareRunOrdinaryTools({ accounts: [{ tool_id: "lark_cli", account_key: A }] }, false, { scratchParent: scratch() }))!;
    expect(trusted.pathPrefix).toEqual([elsewhere]);
    expect(trusted.binds).toEqual([]);
    expect(JSON.parse(trusted.env.RAINVER_ORDINARY_TOOLS!).accounts).toEqual({ "lark-cli": "personal" });
    trusted.release();
    // macOS cannot keep accounts apart, so none is provided there.
    const mac = (await prepareRunOrdinaryTools({ accounts: [{ tool_id: "lark_cli", account_key: A }] }, false, { scratchParent: scratch(), platform: "darwin" }))!;
    expect(JSON.parse(mac.env.RAINVER_ORDINARY_TOOLS!).accounts).toEqual({ "lark-cli": "unsupported" });
    expect(mac.env.LARKSUITE_CLI_CONFIG_DIR).toContain(join(root, "run-scratch"));
    mac.release();
  });

  it("keeps the account and the binary held until the Run releases them, sharing only with the same person", async () => {
    await installManagedLark();
    await seedAccount(A, "Alice");
    const run = (await prepareRunOrdinaryTools({ accounts: [{ tool_id: "lark_cli", account_key: A }] }, true, { scratchParent: scratch() }))!;
    expect(await handleOrdinaryAccountRequest({ tool_id: "lark_cli", account_key: A, action: "logout" })).toMatchObject({ ok: false, error: "account_in_use_by_run" });
    const login: unknown[] = [];
    await openOrdinaryAccountSession({ session_id: "s-1", tool_id: "lark_cli", account_key: A, flow: "login" }, (event) => login.push(event));
    expect(login).toEqual([{ kind: "exit", outcome: "failed", error: "account_in_use_by_run", status: null }]);
    expect(await handleOrdinaryToolAction({ action: "remove", tool_id: "lark_cli", source: "managed" }, () => {})).toMatchObject({ ok: false, error: expect.stringMatching(/in use/) });
    // Another person's account is independent; a second Run of the same person shares.
    expect((await handleOrdinaryAccountRequest({ tool_id: "lark_cli", account_key: B, action: "logout" })).ok).toBe(true);
    const second = (await prepareRunOrdinaryTools({ accounts: [{ tool_id: "lark_cli", account_key: A }] }, true, { scratchParent: scratch() }))!;
    expect(JSON.parse(second.env.RAINVER_ORDINARY_TOOLS!).accounts).toEqual({ "lark-cli": "personal" });
    run.release();
    run.release();
    expect(await handleOrdinaryAccountRequest({ tool_id: "lark_cli", account_key: A, action: "logout" })).toMatchObject({ ok: false, error: "account_in_use_by_run" });
    second.release();
    expect((await handleOrdinaryAccountRequest({ tool_id: "lark_cli", account_key: A, action: "logout" })).ok).toBe(true);
    expect((await handleOrdinaryToolAction({ action: "remove", tool_id: "lark_cli", source: "managed" }, () => {})).ok).toBe(true);
  });

  it.skipIf(!existsSync("/usr/bin/bwrap"))("gives each person's strict Run only their own account, persisting refresh in place", async () => {
    await installManagedLark();
    await seedAccount(A, "Alice");
    await seedAccount(B, "Bob");
    await writeFile(join(configDir, "config.json"), "{\"token\":\"daemon-registration\"}");
    await writeFile(join(configDir, "ordinary-tools", "registrations.json"), "{}");
    const hostHome = await hostDefaultLogin();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const probe = async (key: string) => {
      const tools = (await prepareRunOrdinaryTools({ accounts: [{ tool_id: "lark_cli", account_key: key }] }, true, { scratchParent: scratch() }))!;
      // The other person's state, the daemon's registration and file map, this account's HOME and the Host user's.
      const hidden = [ordinaryAccountRoot("lark_cli", key === A ? B : A), join(configDir, "config.json"),
        join(configDir, "ordinary-tools", "registrations.json"), join(ordinaryAccountRoot("lark_cli", key), "home"), hostHome];
      // All there on the Host: what does not exist is absent from any Run.
      expect(hidden.filter((path) => !existsSync(path))).toEqual([]);
      const runDir = join(root, "runs", key.slice(0, 4));
      await mkdir(join(runDir, "home"), { recursive: true });
      const plan = planStrictLaunch({
        runId: `run-${key.slice(0, 4)}`, runDir, command: "/bin/sh",
        args: ["-c", [
          "lark-cli refresh && lark-cli whoami",
          'for p in "$@"; do if [ -e "$p" ]; then echo "visible:$p"; else echo "absent:$p"; fi; done',
          "env | grep -E '^(LARKSUITE_CLI_APP_SECRET|OPENCLAW|ANTHROPIC)' || echo no-ambient",
          'echo "home=$HOME"; command -v sh',
        ].join("; "), "probe", ...hidden],
        cwd: workspace, derivedEnv: {}, ambient: process.env,
        isolation: { sandbox_mode: "read_write", egress_profile: "none" }, egress: {},
        profileDir: null, loginHome: null, toolTree: null, runtimeRoot: daemonRoot,
        ordinaryToolBinds: tools.binds,
      });
      const env = applyRunOrdinaryToolsEnv(plan.env, tools);
      const output = await new Promise<{ code: number | null; out: string }>((resolve) => {
        const child = spawn(plan.command, plan.args, { env, stdio: ["ignore", "pipe", "pipe", "pipe"] });
        let out = "";
        child.stdout!.on("data", (chunk: Buffer) => { out += chunk.toString(); });
        child.stderr!.on("data", (chunk: Buffer) => { out += chunk.toString(); });
        child.on("close", (code) => resolve({ code, out }));
      });
      tools.release();
      expect(output.out.split("\n").slice(1, 1 + hidden.length)).toEqual(hidden.map((path) => `absent:${path}`));
      return output;
    };
    const alice = await probe(A);
    expect(alice.code).toBe(0);
    expect(alice.out.split("\n")[0]).toBe("Alice");
    expect(alice.out).toContain("no-ambient");
    expect(alice.out).toContain(`home=${join(root, "runs", "aaaa", "home")}`);
    // The refresh landed in Alice's own data directory, on the Host.
    expect(await readFile(join(ordinaryAccountRoot("lark_cli", A), "data", "token"), "utf8")).toBe("1\n");
    expect(await readFile(join(ordinaryAccountRoot("lark_cli", B), "data", "token"), "utf8")).toBe("0");
    const again = await probe(A);
    expect(again.out.split("\n")[0]).toBe("Alice");
    expect(await readFile(join(ordinaryAccountRoot("lark_cli", A), "data", "token"), "utf8")).toBe("2\n");
    const bob = await probe(B);
    expect(bob.out.split("\n")[0]).toBe("Bob");
    expect(await readFile(join(ordinaryAccountRoot("lark_cli", B), "data", "token"), "utf8")).toBe("1\n");
  });

  it("holds the account for a trusted Run until its process exits", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
    const elsewhere = join(root, "opt");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "lark-cli"), FAKE_LARK);
    await chmod(join(elsewhere, "lark-cli"), 0o755);
    expect((await handleOrdinaryToolAction({ action: "register", tool_id: "lark_cli", path: join(elsewhere, "lark-cli") }, () => {})).ok).toBe(true);
    await seedAccount(A, "Alice");
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    await saveConfig({ server_url: "http://127.0.0.1:9", host_id: "host-1", trust: "trusted", token: "t", workspaces: { "folder-1": workspace } });
    const gate = join(root, "gate");
    await writeFile(gate, "");
    const frames: Array<Record<string, unknown>> = [];
    await handleLaunch({
      run_id: "run-trusted", launch_id: "launch-trusted", workspace_location_id: "folder-1",
      argv: ["sh", "-c", 'lark-cli whoami; printenv LARKSUITE_CLI_APP_SECRET || echo no-secret; while [ -e "$1" ]; do sleep 0.05; done', "sh", gate],
      ordinary_tools: { accounts: [{ tool_id: "lark_cli", account_key: A }] },
    }, (frame) => frames.push(frame as Record<string, unknown>), () => {});
    await expect.poll(() => frames.filter((frame) => frame.type === "output").map((frame) => frame.chunk).join("")).toContain("no-secret");
    expect(frames.filter((frame) => frame.type === "output").map((frame) => frame.chunk).join("")).toContain("Alice");
    expect(await handleOrdinaryAccountRequest({ tool_id: "lark_cli", account_key: A, action: "logout" })).toMatchObject({ error: "account_in_use_by_run" });
    await rm(gate);
    await expect.poll(() => frames.some((frame) => frame.type === "complete"), { timeout: 15_000 }).toBe(true);
    expect(frames.find((frame) => frame.type === "complete")).toMatchObject({ exit_code: 0 });
    expect((await handleOrdinaryAccountRequest({ tool_id: "lark_cli", account_key: A, action: "logout" })).ok).toBe(true);
  });
});

describe("review fixes", () => {
  const whoami = (tools: Awaited<ReturnType<typeof prepareRunOrdinaryTools>>, command: string) => new Promise<string>((resolveRun) => {
    const child = spawn(command, ["whoami"], { env: applyRunOrdinaryToolsEnv({ ...process.env } as Record<string, string>, tools!) });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.on("close", () => resolveRun(out.trim()));
  });

  it("gives a Run without a personal account an empty CLI state of its own, never the Host's default login", async () => {
    await hostDefaultLogin();
    const managed = await installManagedLark();
    await seedAccount(A, "Alice");
    const command = join(managed, "lark-cli");
    const none = await prepareRunOrdinaryTools({ accounts: [] }, false, { scratchParent: scratch() });
    const unsupported = await prepareRunOrdinaryTools({ accounts: [{ tool_id: "lark_cli", account_key: A }] }, false, { scratchParent: scratch(), platform: "darwin" });
    // Busy: Alice's logout is in progress.
    await writeFile(join(managed, "logout-gate"), "");
    const logout = handleOrdinaryAccountRequest({ tool_id: "lark_cli", account_key: A, action: "logout" });
    const busy = await prepareRunOrdinaryTools({ accounts: [{ tool_id: "lark_cli", account_key: A }] }, false, { scratchParent: scratch() });
    expect(JSON.parse(busy!.env.RAINVER_ORDINARY_TOOLS!).accounts).toEqual({ "lark-cli": "busy" });
    for (const tools of [none, unsupported, busy]) {
      expect(await whoami(tools, command)).toBe("(nobody)");
      expect(tools!.env.LARKSUITE_CLI_CONFIG_DIR).toContain(join(root, "run-scratch"));
      tools!.release();
    }
    await rm(join(managed, "logout-gate"));
    expect((await logout).ok).toBe(true);
    // The person's own account still answers as them; the Host's default is untouched.
    const personal = await prepareRunOrdinaryTools({ accounts: [{ tool_id: "lark_cli", account_key: A }] }, false, { scratchParent: scratch() });
    expect(await whoami(personal, command)).toBe("Alice");
    personal!.release();
    expect(await readFile(join(root, "host-home", ".lark-cli", "user"), "utf8")).toBe("HostOwner");
  });

  it("does the same for a trusted Run launched with no account", async () => {
    await hostDefaultLogin();
    const managed = await installManagedLark();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    await saveConfig({ server_url: "http://127.0.0.1:9", host_id: "host-1", trust: "trusted", token: "t", workspaces: { "folder-1": workspace } });
    const frames: Array<Record<string, unknown>> = [];
    await handleLaunch({ run_id: "run-none", launch_id: "launch-none", workspace_location_id: "folder-1",
      argv: ["sh", "-c", "lark-cli whoami"], ordinary_tools: { accounts: [] } }, (frame) => frames.push(frame as Record<string, unknown>), () => {});
    await expect.poll(() => frames.some((frame) => frame.type === "complete"), { timeout: 15_000 }).toBe(true);
    const output = frames.filter((frame) => frame.type === "output").map((frame) => frame.chunk).join("");
    expect(output).toContain("(nobody)");
    expect(output).not.toContain("HostOwner");
    expect(managed).toBeTruthy();
  });

  it("calls a tool visible in a strict namespace only when it resolves inside the bound roots", async () => {
    // A temporary stand-in for a system root; the real /usr is not modified.
    const sysroot = join(root, "sysroot");
    const outside = join(root, "outside");
    for (const dir of [join(sysroot, "bin"), join(sysroot, "lib"), outside]) await mkdir(dir, { recursive: true });
    await writeFile(join(outside, "lark-cli"), FAKE_LARK);
    await chmod(join(outside, "lark-cli"), 0o755);
    await symlink(join(outside, "lark-cli"), join(sysroot, "bin", "lark-cli"));
    await writeFile(join(sysroot, "lib", "jq-real"), "#!/bin/sh\necho jq-1.7.1\n");
    await chmod(join(sysroot, "lib", "jq-real"), 0o755);
    await symlink("../lib/jq-real", join(sysroot, "bin", "jq"));
    // In, out, back in: the middle hop is not visible either.
    await symlink(join(sysroot, "lib", "jq-real"), join(outside, "hop"));
    await symlink(join(outside, "hop"), join(sysroot, "bin", "jq-hop"));
    const roots = [`${sysroot}/`];
    expect(resolvesWithin(join(sysroot, "bin", "jq"), roots)).toBe(true);
    expect(resolvesWithin(join(sysroot, "bin", "lark-cli"), roots)).toBe(false);
    expect(resolvesWithin(join(sysroot, "bin", "jq-hop"), roots)).toBe(false);

    for (const [tool_id, path] of [["lark_cli", join(sysroot, "bin", "lark-cli")], ["jq", join(sysroot, "bin", "jq")]] as const) {
      expect((await handleOrdinaryToolAction({ action: "register", tool_id, path }, () => {})).ok).toBe(true);
    }
    await seedAccount(A, "Alice");
    const strict = (await prepareRunOrdinaryTools({ accounts: [{ tool_id: "lark_cli", account_key: A }] }, true, { scratchParent: scratch(), systemRoots: roots }))!;
    expect(JSON.parse(strict.env.RAINVER_ORDINARY_TOOLS!)).toMatchObject({ tools: { "lark-cli": "not_in_sandbox", jq: "available" }, accounts: { "lark-cli": "tool_unavailable" } });
    expect(strict.binds.some((bind) => bind.path.startsWith(outside))).toBe(false);
    strict.release();

    if (!existsSync("/usr/bin/bwrap")) return;
    // The decision matches a real namespace that binds the stand-in root as a system root.
    const plan = buildStrictNamespaceCommand({
      command: "/bin/sh",
      args: ["-c", '"$1/jq"; "$1/lark-cli" --version || echo lark-unreachable; "$1/jq-hop" || echo hop-unreachable', "sh", join(sysroot, "bin")],
      cwd: sysroot, home: join(root, "ns-home"), binds: [{ path: sysroot, access: "read_only" }],
      isolation: { sandbox_mode: "read_only", egress_profile: "none" }, env: { PATH: "/usr/bin:/bin" },
    });
    await mkdir(join(root, "ns-home"), { recursive: true });
    const out = await new Promise<string>((resolveRun) => {
      const child = spawn(plan.command, plan.args, { env: plan.env, stdio: ["ignore", "pipe", "pipe", "pipe"] });
      let text = "";
      child.stdout!.on("data", (chunk: Buffer) => { text += chunk.toString(); });
      child.on("close", () => resolveRun(text));
    });
    expect(out).toContain("jq-1.7.1");
    expect(out).toContain("lark-unreachable");
    expect(out).toContain("hop-unreachable");
  });

  it("rejects a parent directory that leaves the system roots, even when it links back", async () => {
    const sysroot = join(root, "sysroot2");
    const outside = join(root, "outside2");
    await mkdir(join(sysroot, "usr", "bin"), { recursive: true });
    await mkdir(join(sysroot, "usr", "local"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(sysroot, "usr", "bin", "jq"), "#!/bin/sh\necho jq-1.7.1\n");
    await chmod(join(sysroot, "usr", "bin", "jq"), 0o755);
    // /usr/local/bin -> /opt/bridge -> /usr/bin: the file is ordinary and its real path is inside.
    await symlink(join(sysroot, "usr", "bin"), join(outside, "bridge"));
    await symlink(join(outside, "bridge"), join(sysroot, "usr", "local", "bin"));
    // An ordinary directory link between bound places stays visible.
    await symlink("bin", join(sysroot, "usr", "sbin"));
    const roots = [`${sysroot}/`];
    expect(resolvesWithin(join(sysroot, "usr", "local", "bin", "jq"), roots)).toBe(false);
    expect(resolvesWithin(join(sysroot, "usr", "sbin", "jq"), roots)).toBe(true);
    expect(resolvesWithin(join(sysroot, "usr", "bin", "jq"), roots)).toBe(true);

    expect((await handleOrdinaryToolAction({ action: "register", tool_id: "jq", path: join(sysroot, "usr", "local", "bin", "jq") }, () => {})).ok).toBe(true);
    const strict = (await prepareRunOrdinaryTools({ accounts: [] }, true, { scratchParent: scratch(), systemRoots: roots }))!;
    expect(JSON.parse(strict.env.RAINVER_ORDINARY_TOOLS!).tools.jq).toBe("not_in_sandbox");
    expect(strict.binds.some((bind) => bind.path.startsWith(outside))).toBe(false);
    strict.release();

    if (!existsSync("/usr/bin/bwrap")) return;
    const plan = buildStrictNamespaceCommand({
      command: "/bin/sh",
      args: ["-c", '"$1/local/bin/jq" || echo bridge-unreachable; "$1/sbin/jq"', "sh", join(sysroot, "usr")],
      cwd: sysroot, home: join(root, "ns-home2"), binds: [{ path: sysroot, access: "read_only" }],
      isolation: { sandbox_mode: "read_only", egress_profile: "none" }, env: { PATH: "/usr/bin:/bin" },
    });
    await mkdir(join(root, "ns-home2"), { recursive: true });
    const out = await new Promise<string>((resolveRun) => {
      const child = spawn(plan.command, plan.args, { env: plan.env, stdio: ["ignore", "pipe", "pipe", "pipe"] });
      let text = "";
      child.stdout!.on("data", (chunk: Buffer) => { text += chunk.toString(); });
      child.on("close", () => resolveRun(text));
    });
    expect(out).toContain("bridge-unreachable");
    expect(out).toContain("jq-1.7.1");
  });

  it("gives every launch attempt a fresh empty state, whatever an earlier attempt left in the Run directory", async () => {
    await hostDefaultLogin();
    const managed = await installManagedLark();
    await seedAccount(A, "Alice");
    const command = join(managed, "lark-cli");
    const runDirectory = scratch();
    const first = (await prepareRunOrdinaryTools({ accounts: [] }, false, { scratchParent: runDirectory }))!;
    first.release();
    // An earlier attempt's state, a link to someone's account inside it, and a planted link beside it.
    await writeFile(join(first.env.LARKSUITE_CLI_CONFIG_DIR!, "user"), "Ghost");
    await rm(first.env.LARKSUITE_CLI_DATA_DIR!, { recursive: true });
    await symlink(join(ordinaryAccountRoot("lark_cli", A), "data"), first.env.LARKSUITE_CLI_DATA_DIR!);
    await symlink(join(ordinaryAccountRoot("lark_cli", A), "config"), join(runDirectory, "ordinary-tools-planted"));
    const second = (await prepareRunOrdinaryTools({ accounts: [] }, false, { scratchParent: runDirectory }))!;
    expect(second.env.LARKSUITE_CLI_CONFIG_DIR).not.toBe(first.env.LARKSUITE_CLI_CONFIG_DIR);
    expect(dirname(second.env.LARKSUITE_CLI_CONFIG_DIR!)).not.toBe(join(runDirectory, "ordinary-tools-planted"));
    expect(await whoami(second, command)).toBe("(nobody)");
    second.release();
    // Nothing of Alice's was emptied or rewritten.
    expect(await readFile(join(ordinaryAccountRoot("lark_cli", A), "config", "user"), "utf8")).toBe("Alice");
    expect(await readFile(join(ordinaryAccountRoot("lark_cli", A), "data", "token"), "utf8")).toBe("0");

    // A Run directory that is itself a link is refused rather than followed.
    const linked = join(root, "linked-run");
    await symlink(ordinaryAccountRoot("lark_cli", A), linked);
    await expect(prepareRunOrdinaryTools({ accounts: [] }, false, { scratchParent: linked })).rejects.toThrow(/not a plain directory/);
    expect((await readdir(ordinaryAccountRoot("lark_cli", A))).sort()).toEqual(["config", "data"]);
    // The personal account still persists in place.
    const personal = (await prepareRunOrdinaryTools({ accounts: [{ tool_id: "lark_cli", account_key: A }] }, false, { scratchParent: scratch() }))!;
    expect(personal.env.LARKSUITE_CLI_DATA_DIR).toBe(join(ordinaryAccountRoot("lark_cli", A), "data"));
    personal.release();
  });
});

// Last in this file on purpose: what it checks is that nothing is released,
// so its account, Location, repository and tool lease stay held for the rest
// of this worker. Each case uses its own Location, repository, runtime and run id.
describe("a Run whose leftover processes cannot be confirmed stopped", () => {
  /** How to end what a case began. It is ended also if the case fails, the last first, before the directories go. */
  const ends: Array<() => unknown> = [];
  afterEach(async () => {
    const failed: unknown[] = [];
    for (const end of ends.splice(0).reverse()) {
      try { await end(); } catch (error) { failed.push(error); }
    }
    expect(failed, "what the case began has ended").toEqual([]);
  });

  /** Launches a Run on this trusted Host. `completed` answers with all its `complete` frames once there is one. */
  async function launch(frame: LaunchFrame, letGo = () => {}) {
    const completes: Array<Record<string, unknown>> = [];
    const completed = async () => {
      await expect.poll(() => completes.length, { timeout: 15_000 }).toBeGreaterThan(0);
      return completes;
    };
    ends.push(() => { letGo(); return completed(); });
    await handleLaunch(frame, (sent) => { if (sent.type === "complete") completes.push(sent as Record<string, unknown>); }, () => {});
    return { completes, completed };
  }

  /**
   * Launches one whose processes cannot be confirmed stopped, and answers when
   * it asks whether they are: its own process has exited, and until `fail` it
   * waits for that answer as an attempt that still uses its runtime.
   */
  async function launchUnsettled(frame: LaunchFrame) {
    let asked = false, fail!: () => void;
    const failing = new Promise<void>((resolve) => { fail = resolve; });
    settleControl.next = () => { asked = true; return failing; };
    const run = await launch(frame, () => { settleControl.next = null; fail(); });
    await expect.poll(() => asked, { timeout: 15_000 }).toBe(true);
    return { ...run, fail };
  }

  function repository(name: string) {
    const directory = join(root, name);
    execFileSync("git", ["init", "-q", directory]);
    return directory;
  }

  /** A control plane that takes every upload; `uploads` says of which attempt each was. */
  async function controlPlane() {
    const uploads: Array<{ what: string; launch_id: unknown }> = [];
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8").on("data", (chunk) => { body += chunk; }).on("end", () => {
        const what = /\/(diff|outputs)$/.exec(request.url ?? "")?.[1];
        if (what) uploads.push({ what, launch_id: JSON.parse(body).launch_id });
        response.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    ends.push(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, uploads };
  }

  it("fails without snapshot, upload or cleanup, and keeps everything it holds", async () => {
    await installManagedLark();
    const key = "e".repeat(40);
    await seedAccount(key, "Erin");
    const { url, uploads } = await controlPlane();
    const [workspace, workspaceB, attached] = [repository("workspace-fail"), repository("workspace-fail-b"), repository("workspace-fail-attached")];
    execFileSync("git", ["-c", "user.name=Person", "-c", "user.email=person@example.test", "commit", "-q", "--allow-empty", "-m", "initial"], { cwd: attached });
    const execution_workspace = { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", generation: 1 };
    await saveConfig({ server_url: url, host_id: "host-1", trust: "trusted", token: "t", workspaces: { "folder-fail": workspace, "folder-fail-b": workspaceB, "folder-fail-attached": attached } });
    // A real egress proxy holding this Run's grant, as a strict Host's would.
    const proxy = await startEgressProxy(() => {});
    ends.push(() => { setEgressProxy(null); return proxy.close(); });
    setEgressProxy(proxy, url);
    const grant = proxy.grant("run-unsettled", "default", { mode: "direct" });
    const refusedThroughGrant = () => new Promise<void>((resolveRefusal) => {
      const [host, proxyPort] = proxy.address.split(":");
      const socket = connect(Number(proxyPort), host);
      const done = () => { socket.destroy(); resolveRefusal(); };
      socket.setTimeout(5000, done);
      socket.on("error", done);
      socket.on("data", done);
      socket.on("connect", () => {
        const auth = Buffer.from(`run:${grant.token}`).toString("base64");
        socket.write(`CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
      });
    });
    const snapshots = vi.spyOn(gitDiff, "captureWorkspaceDiff");
    const kept = await launchUnsettled({ run_id: "run-unsettled", launch_id: "launch-unsettled", workspace_location_id: "folder-fail", runtime_key: "acp_fake",
      argv: ["sh", "-c", "echo change > changed.txt"], workspace_access: [{ workspace_location_id: "folder-fail-attached", access_mode: "write", execution_workspace }], ordinary_tools: { accounts: [{ tool_id: "lark_cli", account_key: key }] } });
    // Its runtime has exited, but that is no completion while its other processes are looked for.
    expect(kept.completes).toEqual([]);
    kept.fail();
    // A failure, never a success, and nothing pretends to be a finished Run.
    expect(await kept.completed()).toMatchObject([{ exit_code: 1, error: expect.stringMatching(/could not be confirmed stopped/),
      execution_workspace_reports: [{ id: execution_workspace.id, workspace_location_id: "folder-fail-attached", launch_sequence: 1 }] }]);
    // The server is told of the attachment's worktree, and still cannot save it while those processes may write there.
    expect(await executeWorkspaceCommand(attached, { type: "execution_workspace_command", request_id: "request", operation_id: "operation", run_id: "run-unsettled", retain_branch: true, action: "checkpoint", launch_sequence: 1,
      author: { name: "Agent", email: "agent@example.test" }, workspace: { kind: "location", workspace_location_id: "folder-fail-attached", execution_workspace } })).toMatchObject({ ok: false, error: TASK_BUSY });
    // Kept for recovery: the directory (also through a reconnect sweep), the Location, the tool and the account.
    expect(existsSync(runDirForTests("run-unsettled"))).toBe(true);
    await sweepStaleRunProfiles();
    expect(existsSync(runDirForTests("run-unsettled"))).toBe(true);
    expect(isLeaseBusy("folder-fail")).toBe(true);
    expect(hasInFlightRuns()).toBe(true);
    expect(await handleOrdinaryAccountRequest({ tool_id: "lark_cli", account_key: key, action: "logout" })).toMatchObject({ ok: false, error: "account_in_use_by_run" });
    expect(await handleOrdinaryToolAction({ action: "remove", tool_id: "lark_cli", source: "managed" }, () => {})).toMatchObject({ ok: false, error: expect.stringMatching(/in use/) });

    // Its runtime cannot be replaced or removed underneath those processes; another can.
    const replace = vi.fn(async () => "replaced");
    await expect(withRuntimeKeyDrained("acp_fake", 60_000, replace)).rejects.toThrow(/could not be confirmed stopped/);
    expect(replace).not.toHaveBeenCalled();
    expect(await withRuntimeKeyDrained("some_other_runtime", 1_000, replace)).toBe("replaced");

    // A later attempt of the same Run, elsewhere, finishes normally — and does
    // not revoke the grant or remove the directory the kept attempt still has.
    const later = await launch({ run_id: "run-unsettled", launch_id: "launch-unsettled-b", workspace_location_id: "folder-fail-b", runtime_key: "acp_other", argv: ["true"] });
    expect(await later.completed()).toMatchObject([{ exit_code: 0 }]);
    expect(existsSync(runDirForTests("run-unsettled"))).toBe(true);
    await refusedThroughGrant();
    // Still a live grant: the proxy recorded the refusal against this Run.
    expect(proxy.log("run-unsettled").length).toBeGreaterThan(0);
    // Of the two, only the later one took a snapshot and made uploads: it did so after all of the above, for
    // which the kept one had its time as well.
    expect({ snapshots: snapshots.mock.calls.map(([directory]) => directory), uploads })
      .toEqual({ snapshots: [workspaceB], uploads: ["diff", "outputs"].map((what) => ({ what, launch_id: "launch-unsettled-b" })) });
  });

  it("refuses a runtime replacement that was already waiting when the attempt became kept", async () => {
    await installManagedLark();
    await saveConfig({ server_url: "http://127.0.0.1:9", host_id: "host-1", trust: "trusted", token: "t", workspaces: { "folder-race": repository("workspace-race") } });
    const run = await launchUnsettled({ run_id: "run-race", launch_id: "launch-race", workspace_location_id: "folder-race", runtime_key: "acp_race",
      argv: ["true"], ordinary_tools: { accounts: [] } });
    // The replacement starts while the attempt still uses this runtime. Nothing else runs before the call
    // returns, so the one timer is its wait: it was let in, and found the attempt…
    const replace = vi.fn(async () => {});
    const timers = vi.spyOn(globalThis, "setTimeout");
    const outcome = withRuntimeKeyDrained("acp_race", 30_000, replace).then(() => "replaced", (error: Error) => error.message);
    const waits = timers.mock.calls.length;
    timers.mockRestore();
    ends.push(() => { run.fail(); return outcome; });
    expect(waits).toBe(1);
    // …which becomes kept, and stops counting as using it, during that wait.
    run.fail();
    expect(await run.completed()).toMatchObject([{ exit_code: 1 }]);
    expect(await outcome).toMatch(/could not be confirmed stopped/);
    expect(replace).not.toHaveBeenCalled();
  });
});
