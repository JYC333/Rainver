import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountInstallation, baseInstallation, installationAccountId, nativeAccountSupport, type HostDaemonFrame, type NativeAccountAction, type RuntimeStateBoundary } from "@rainver/protocol";
import { askRuntimeOptions } from "../src/api.js";
import { __clearRuntimeOptionsCache, detectCapabilities } from "../src/capabilities.js";
import { saveConfig } from "../src/config.js";
import { handleLaunch, resolveAcpLaunch } from "../src/execution.js";
import { closeTerminalLoginSessions, openLoginSession } from "../src/login.js";
import { changeNativeAccount, holdAccountForLogin, holdAccountForProbe, nativeAccount, nativeAccountLogin, nativeAccountsCapability, resetNativeAccountUseForTest } from "../src/nativeAccounts.js";
import { preparePathBoundLogin } from "../src/pathBoundLogin.js";
import { terminalAuthAvailable } from "../src/terminalAuth.js";
import { installationHome, loggedIn, managedToolHome, readToolManifestSync, toolsDir } from "../src/tools.js";
import { probeUsage } from "../src/usageProbe.js";

const A = "aaaaaaaaaa", B = "bbbbbbbbbb";
const AGENT = "11111111-1111-4111-8111-111111111111", OTHER_AGENT = "22222222-2222-4222-8222-222222222222";
const ROOM = "33333333-3333-4333-8333-333333333333";

const STATES = {
  claude_code: { env: { CLAUDE_CONFIG_DIR: ".claude" }, home_subdir: ".claude", credential_file: ".credentials.json", shared_credential_env: "CLAUDE_SECURESTORAGE_CONFIG_DIR" },
  codex_cli: { env: { CODEX_HOME: ".codex" }, home_subdir: ".codex", credential_file: "auth.json" },
  acp_cursor: { env: { CURSOR_CONFIG_DIR: ".cursor", CURSOR_DATA_DIR: ".cursor" }, home_subdir: ".config", credential_file: "cursor/auth.json", shared_credential_env: "XDG_CONFIG_HOME" },
} satisfies Record<string, RuntimeStateBoundary>;
type Runtime = keyof typeof STATES;
const RUNTIMES = Object.keys(STATES) as Runtime[];

const jwt = (payload: object) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;
/** A synthetic login of one imaginary person, in each vendor's own file layout. */
async function signIn(runtime: Runtime, home: string, who: string): Promise<void> {
  const write = async (path: string, value: unknown) => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), JSON.stringify(value));
  };
  if (runtime === "claude_code") {
    await write(".claude/.credentials.json", { claudeAiOauth: { accessToken: `token-${who}`, refreshToken: `refresh-${who}`, expiresAt: Date.now() + 3_600_000 } });
    await write(".claude.json", { oauthAccount: { accountUuid: `person-${who}`, organizationUuid: `org-${who}` } });
  } else if (runtime === "codex_cli") {
    await write(".codex/auth.json", { tokens: { access_token: `token-${who}`, account_id: `org-${who}`, id_token: jwt({ sub: `person-${who}` }) } });
  } else {
    await write(".config/cursor/auth.json", { accessToken: jwt({ sub: `person-${who}`, token: `token-${who}` }) });
  }
}

/** Reads its login exactly where the vendor CLI looks, keeps a session in its state root, and stays up while asked. */
const FAKE_CLI = `#!${process.execPath}
const fs = require("fs"), path = require("path"), env = process.env, home = env.HOME;
const claude = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), codex = env.CODEX_HOME || path.join(home, ".codex");
const xdg = env.XDG_CONFIG_HOME || path.join(home, ".config");
const [runtime, action, who] = process.argv.slice(2);
const file = runtime === "claude_code" ? path.join(env.CLAUDE_SECURESTORAGE_CONFIG_DIR || claude, ".credentials.json")
  : runtime === "codex_cli" ? path.join(codex, "auth.json") : path.join(xdg, "cursor", "auth.json");
if (action === "login") {
  const token = (value) => "h." + Buffer.from(JSON.stringify(value)).toString("base64url") + ".s";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(runtime === "claude_code" ? { claudeAiOauth: { accessToken: "token-" + who, refreshToken: "r", expiresAt: Date.now() + 3600000 } }
    : runtime === "codex_cli" ? { tokens: { access_token: "token-" + who, account_id: "org-" + who, id_token: token({ sub: "person-" + who }) } }
    : { accessToken: token({ sub: "person-" + who, token: "token-" + who }) }));
  if (runtime === "claude_code") fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "person-" + who, organizationUuid: "org-" + who } }));
  if (env.LOGIN_GATE) { const wait = () => fs.existsSync(env.LOGIN_GATE) ? process.exit(0) : setTimeout(wait, 20); wait(); }
} else if (action === "logout") { fs.rmSync(file, { force: true }); }
else {
  const state = runtime === "claude_code" ? claude : runtime === "codex_cli" ? codex : env.CURSOR_DATA_DIR;
  const raw = fs.readFileSync(file, "utf8");
  const login = runtime === "acp_cursor" ? Buffer.from(JSON.parse(raw).accessToken.split(".")[1], "base64url").toString() : raw;
  const sessions = path.join(state, "sessions"); fs.mkdirSync(sessions, { recursive: true });
  const before = fs.readdirSync(sessions); fs.writeFileSync(path.join(sessions, action), "");
  console.log(JSON.stringify({ login: /token-(\\w+)/.exec(login)[1], state, before }));
  const gate = who; const wait = () => !gate || fs.existsSync(gate) ? process.exit(0) : setTimeout(wait, 20); wait();
}
`;

describe("account installation ids", () => {
  it("names a copy and one account, and nothing else", () => {
    expect(accountInstallation("managed:1.2.3", A)).toBe(`managed:1.2.3~${A}`);
    expect([baseInstallation(`own~${A}`), installationAccountId(`own~${A}`)]).toEqual(["own", A]);
    for (const other of ["own", "managed:1.2.3", "own~", "own~../../x", `other~${A}`, `own~${A}~${B}`, `managed:../x~${A}`]) {
      expect([baseInstallation(other), installationAccountId(other)]).toEqual([other, null]);
    }
  });
  it("says why a runtime or Host has no accounts", () => {
    const linux = nativeAccountsCapability("linux");
    expect(nativeAccountSupport(linux, "codex_cli")).toBe("supported");
    expect(nativeAccountSupport(undefined, "codex_cli")).toBe("host_update_required");
    expect(nativeAccountSupport(nativeAccountsCapability("darwin"), "claude_code")).toBe("platform_unsupported");
    expect(nativeAccountSupport(linux, "opencode")).toBe("login_embedded");
    // A daemon that predates Antigravity accounts does not list it.
    expect(nativeAccountSupport({ protocol: 1, supported: true, runtimes: ["codex_cli"] }, "acp_antigravity_acp")).toBe("host_update_required");
    expect(nativeAccountSupport(linux, "acp_other")).toBe("login_not_isolated");
  });
});

describe.skipIf(process.platform !== "linux")("native CLI accounts", () => {
  let root: string, machine: string, work: string, cli: string;
  const saved = { ...process.env };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "rainver-accounts-"));
    machine = join(root, "machine"); work = join(root, "work"); cli = join(root, "bin", "fake-cli");
    for (const dir of [machine, work, dirname(cli), join(root, "config")]) await mkdir(dir, { recursive: true });
    await writeFile(cli, FAKE_CLI); await chmod(cli, 0o755);
    // Everything, the machine's own login included, is inside the temporary directory.
    Object.assign(process.env, { HOME: machine, XDG_CONFIG_HOME: join(machine, "xdg"), RAINVER_HOST_CONFIG_DIR: join(root, "config"), RAINVER_HOST_BWRAP: "/nonexistent" });
    for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "CLAUDE_SECURESTORAGE_CONFIG_DIR"]) delete process.env[key];
    await saveConfig({ server_url: "http://127.0.0.1:1", host_id: "host-1", trust: "trusted", token: "t", workspaces: { "folder-1": work, "folder-2": join(root, "work2"), "folder-3": join(root, "work3") } });
    // Runs here overlap with one in `work`. In one repository, such as one around the temporary directory, they would take turns.
    for (const dir of ["work2", "work3"]) execFileSync("git", ["init", "-q", join(root, dir)]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
    resetNativeAccountUseForTest();
    __clearRuntimeOptionsCache();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await rm(root, { recursive: true, force: true });
  });

  const change = (runtime: string, operation: NativeAccountAction, base = "own", credential: { home_subdir: string; credential_file: string } | null = null, wait?: number) =>
    changeNativeAccount(runtime, base, operation, credential, wait);
  const add = async (runtime: Runtime, id: string, who: string | null, base = "own") => {
    const installation = await change(runtime, { action: "add", account_id: id, label: `Account ${id[0]}` }, base);
    if (who) await signIn(runtime, installationHome(runtime, installation), who);
    return installation;
  };

  let launches = 0;
  function run(runtime: Runtime, installation: string, options: { agent?: string; session?: string; gate?: string; folder?: string; segment?: string; strict?: string } = {}) {
    const id = `run-${++launches}`, account = installationAccountId(installation);
    const state: RuntimeStateBoundary = STATES[runtime];
    const seen: HostDaemonFrame[] = [];
    void handleLaunch({
      run_id: id, launch_id: `${id}-1`, runtime_key: runtime, installation, workspace_location_id: options.folder ?? "folder-1",
      argv: options.strict ? ["/bin/sh", "-c", options.strict] : [cli, runtime, options.session ?? id, ...(options.gate ? [options.gate] : [])],
      provider_binding: {
        profile_key: `agents/${options.agent ?? AGENT}/conversation/${ROOM}/${runtime}/${options.segment ?? (account ? `ambient.${account}` : "ambient")}`,
        credential_source: "host_login", env: {}, profile_env: state.env, files: [],
        login_link: { home_subdir: state.home_subdir, credential_file: state.credential_file, ...(state.shared_credential_env ? { shared_credential_env: state.shared_credential_env } : {}) },
      },
    } as never, (frame: HostDaemonFrame) => { seen.push(frame); }, () => {});
    return {
      seen,
      output: () => vi.waitFor(() => {
        const text = seen.flatMap((frame) => frame.type === "output" ? [frame.chunk] : []).join("");
        if (!text) throw new Error(`no output yet: ${JSON.stringify(seen)}`);
        return JSON.parse(text) as { login: string; state: string; before: string[]; seen?: string[] };
      }, { timeout: 10_000 }),
      complete: () => vi.waitFor(() => {
        const end = seen.find((frame) => frame.type === "complete");
        if (!end) throw new Error("still running");
        return end as Extract<HostDaemonFrame, { type: "complete" }>;
      }, { timeout: 10_000 }),
    };
  }

  async function signInThrough(runtime: Runtime, installation: string, who: string, action: "login" | "logout" = "login") {
    const seen: HostDaemonFrame[] = [];
    const base = [cli, runtime];
    openLoginSession({
      session_id: `login-${++launches}`, runtime_key: runtime, installation, state: STATES[runtime],
      login: { command: [...base, "login", who], logout_command: [...base, "logout"] }, ...(action === "logout" ? { login_action: "logout" as const } : {}),
    }, (frame) => { seen.push(frame); }, () => {});
    return vi.waitFor(() => {
      const end = seen.find((frame) => frame.type === "login_exit");
      if (!end) throw new Error("still open");
      return { end, seen };
    }, { timeout: 10_000 });
  }

  it.each(RUNTIMES)("%s: two Agents and an unselected one run at once, each on its own login and history", async (runtime) => {
    process.env.XDG_CONFIG_HOME = join(machine, ".config");
    await signIn(runtime, machine, "machine");
    const before = await readFile(join(machine, STATES[runtime].home_subdir, STATES[runtime].credential_file), "utf8");
    const a = await add(runtime, A, "alice"), b = await add(runtime, B, "bob");
    const gate = join(root, "gate");
    const runs = [
      run(runtime, a, { gate, session: "s-alice" }),
      run(runtime, b, { gate, session: "s-bob", agent: OTHER_AGENT, folder: "folder-2" }),
      run(runtime, "own", { gate, session: "s-machine", folder: "folder-3" }),
    ];
    const outputs = await Promise.all(runs.map((entry) => entry.output()));
    expect(outputs.map((output) => output.login)).toEqual(["alice", "bob", "machine"]);
    expect(new Set(outputs.map((output) => output.state)).size).toBe(3);
    expect(runs.some((entry) => entry.seen.some((frame) => frame.type === "complete"))).toBe(false);
    await writeFile(gate, "");
    for (const entry of runs) expect((await entry.complete()).exit_code).toBe(0);
    // The same Agent and Room on another account starts with none of the first account's sessions; back on the first, it finds them.
    expect(await run(runtime, b, { session: "next" }).output()).toMatchObject({ login: "bob", before: [] });
    expect(await run(runtime, a, { session: "again" }).output()).toMatchObject({ login: "alice", before: ["s-alice"] });
    expect(await readFile(join(machine, STATES[runtime].home_subdir, STATES[runtime].credential_file), "utf8")).toBe(before);
  });

  it.each(RUNTIMES)("%s: an unusable selected account ends the launch and never runs on the machine's login", async (runtime) => {
    process.env.XDG_CONFIG_HOME = join(machine, ".config");
    await signIn(runtime, machine, "machine");
    const refused = async (installation: string, segment?: string) => {
      const entry = run(runtime, installation, segment ? { segment } : {});
      const end = await entry.complete();
      expect(entry.seen.some((frame) => frame.type === "output" || frame.type === "launched")).toBe(false);
      return end;
    };
    expect((await refused(`own~${A}`)).error).toMatch(/does not have the selected/);
    const a = await add(runtime, A, null);
    expect(await refused(a)).toMatchObject({ startup_failure: "login_required", error: expect.stringContaining("Account a") });
    await signIn(runtime, installationHome(runtime, a), "alice");
    // A control plane naming the copy's own profile, or another account's, must not mix histories.
    for (const segment of ["ambient", `ambient.${B}`]) expect((await refused(a, segment)).error).toMatch(/own profile/);
    expect((await run(runtime, a).complete()).exit_code).toBe(0);
    await signIn(runtime, installationHome(runtime, a), "mallory");
    expect((await refused(a)).error).toMatch(/different vendor account/);
    await signIn(runtime, installationHome(runtime, a), "alice");
    await change(runtime, { action: "update", account_id: A, disabled: true });
    expect((await refused(a)).error).toMatch(/disabled/);
    await change(runtime, { action: "update", account_id: A, disabled: false });
    expect((await run(runtime, a).output()).login).toBe("alice");
  });

  // A real namespace: what the Run can open is the point, not what the plan says.
  it.runIf(existsSync("/usr/bin/bwrap")).each(RUNTIMES)("%s: a strict Run sees the selected account and no other login of the Host", async (runtime) => {
    process.env.XDG_CONFIG_HOME = join(machine, ".config");
    delete process.env.RAINVER_HOST_BWRAP;
    await signIn(runtime, machine, "machine");
    const a = await add(runtime, A, "alice"), b = await add(runtime, B, "bob");
    await saveConfig({ server_url: "http://127.0.0.1:1", host_id: "host-1", trust: "strict", token: "t", workspaces: { "folder-1": work } });
    const file = (installation: string) => join(installationHome(runtime, installation), STATES[runtime].home_subdir, STATES[runtime].credential_file);
    const others = [file(b), file("own")];
    expect([file(a), ...others].map((path) => existsSync(path))).toEqual([true, true, true]);
    const held = { claude_code: "$CLAUDE_SECURESTORAGE_CONFIG_DIR/.credentials.json", codex_cli: "$CODEX_HOME/auth.json", acp_cursor: "$XDG_CONFIG_HOME/cursor/auth.json" }[runtime];
    const strict = `login=$(base64 -w0 "${held}"); seen=; for f in ${others.map((path) => `'${path}'`).join(" ")}; do [ -e "$f" ] && seen="$seen,\\"$f\\""; done
      (echo x >> "${held}") 2>/dev/null && seen="$seen,\\"written\\""; printf '{"login":"%s","seen":[%s]}' "$login" "\${seen#,}"`;
    const output = await run(runtime, a, { strict }).output();
    const raw = Buffer.from(output.login, "base64").toString();
    expect(output.seen).toEqual([]);
    // Without a network a strict Claude Run is given no login at all, an account's included.
    if (runtime === "claude_code") expect(raw).toBe("");
    else expect(runtime === "acp_cursor" ? Buffer.from(JSON.parse(raw).accessToken.split(".")[1], "base64url").toString() : raw).toContain("token-alice");
  });

  it("runs a provider-bound launch without touching the selected account", async () => {
    // Its credential is the provider's, so a disabled account is no reason to stop it.
    const a = await add("codex_cli", A, "alice");
    await change("codex_cli", { action: "update", account_id: A, disabled: true });
    const seen: HostDaemonFrame[] = [];
    await handleLaunch({ run_id: "leased", launch_id: "leased-1", runtime_key: "codex_cli", installation: a, workspace_location_id: "folder-1",
      argv: [process.execPath, "-e", "console.log(process.env.HOME)"],
      provider_binding: { profile_key: `agents/${AGENT}/conversation/${ROOM}/codex_cli/provider.isolated`, credential_source: "provider_lease", env: {}, profile_env: {}, files: [], login_link: null },
    } as never, (frame: HostDaemonFrame) => { seen.push(frame); }, () => {});
    await vi.waitFor(() => expect(seen).toContainEqual(expect.objectContaining({ type: "complete", exit_code: 0 })));
    expect(JSON.stringify(seen)).not.toContain("native-accounts");
  });

  it.skipIf(!terminalAuthAvailable()).each(RUNTIMES)("%s: signs in and out inside the account only, and holds to one vendor account", async (runtime) => {
    // An XDG root exported on the machine must not send an account's login into the machine's own configuration.
    const a = await add(runtime, A, null), b = await add(runtime, B, null);
    expect((await signInThrough(runtime, a, "alice")).end).toMatchObject({ logged_in: true });
    expect((await signInThrough(runtime, b, "bob")).end).toMatchObject({ logged_in: true });
    expect((await run(runtime, a).output()).login).toBe("alice");
    expect((await run(runtime, b).output()).login).toBe("bob");
    expect(await readdir(machine)).toEqual([]);
    // Signing the entry in as somebody else is reported, and signing back in repairs it.
    const other = await signInThrough(runtime, a, "mallory");
    expect(other.end).toMatchObject({ logged_in: false });
    expect(JSON.stringify(other.seen)).toContain("different vendor account");
    expect((await signInThrough(runtime, a, "alice")).end).toMatchObject({ logged_in: true });
    expect((await signInThrough(runtime, a, "", "logout")).end).toMatchObject({ logged_in: false });
    expect((await run(runtime, a).complete()).startup_failure).toBe("login_required");
    expect((await run(runtime, b).output()).login).toBe("bob");
  });

  it.skipIf(!terminalAuthAvailable())("keeps sign-out, re-login and removal away from a Run, and a Run away from a login in progress", async () => {
    const a = await add("claude_code", A, "alice"), b = await add("claude_code", B, "bob");
    const gate = join(root, "gate");
    const active = run("claude_code", a, { gate });
    await active.output();
    const login = (installation: string, action?: "logout") => openLoginSession({ session_id: `s-${++launches}`, runtime_key: "claude_code", installation, state: STATES.claude_code,
      login: { command: [cli, "claude_code", "login", "alice"], logout_command: [cli, "claude_code", "logout"] }, ...(action ? { login_action: action } : {}) }, () => {}, () => {});
    expect(() => login(a)).toThrow(/Run is using/);
    expect(() => login(a, "logout")).toThrow(/Run is using/);
    await expect(change("claude_code", { action: "remove", account_id: A })).rejects.toThrow(/Run is using/);
    // Disabling is allowed: it stops the next Run, not this one. The other account is free.
    await change("claude_code", { action: "update", account_id: A, disabled: true });
    await change("claude_code", { action: "update", account_id: A, disabled: false });
    process.env.LOGIN_GATE = join(root, "login-gate");
    login(b);
    expect((await run("claude_code", b, { folder: "folder-2" }).complete()).error).toMatch(/being signed in/);
    await expect(change("claude_code", { action: "remove", account_id: B })).rejects.toThrow(/signed in or out/);
    await writeFile(process.env.LOGIN_GATE, "");
    await writeFile(gate, "");
    expect((await active.complete()).exit_code).toBe(0);
    await change("claude_code", { action: "remove", account_id: A });
    expect(existsSync(join(root, "config", "native-accounts", "claude_code", "own", A))).toBe(false);
  });

  it("adds once when repeated, removes completely, and waits for its own quota check", async () => {
    const a = await add("codex_cli", A, "alice");
    await change("codex_cli", { action: "add", account_id: A, label: "Repeated" });
    expect(nativeAccount("codex_cli", a)?.record.label).toBe("Account a");
    expect((await run("codex_cli", a).complete()).exit_code).toBe(0);
    // Codex replaced its login file while running: the profile holds a private copy of the credential.
    const profile = join(root, "config", "agents", AGENT, "profiles", "conversation", ROOM, "codex_cli", `ambient.${A}`, ".codex");
    await rm(join(profile, "auth.json")); await writeFile(join(profile, "auth.json"), "rotated");
    const release = holdAccountForProbe("codex_cli", a);
    await expect(change("codex_cli", { action: "remove", account_id: A }, "own", STATES.codex_cli, 0)).rejects.toThrow(/still being checked/);
    const removal = change("codex_cli", { action: "remove", account_id: A }, "own", STATES.codex_cli);
    release();
    await removal;
    expect(existsSync(join(profile, "auth.json"))).toBe(false);
    expect(await readdir(join(profile, "sessions"))).toHaveLength(1);
    await change("codex_cli", { action: "remove", account_id: A });
    expect(() => installationHome("codex_cli", a)).toThrow(/does not have the selected/);
    for (const runtime of ["opencode", "acp_other"]) {
      await expect(change(runtime, { action: "add", account_id: A, label: "x" })).rejects.toThrow(/cannot keep separate/);
    }
    await expect(change("codex_cli", { action: "add", account_id: B, label: "x" }, a)).rejects.toThrow(/not to another account/);
  });

  it("reports each account beside its copy and keeps it across an upgrade", async () => {
    const install = async (version: string) => {
      const dir = join(toolsDir(), "acp_cursor", version);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "manifest.json"), JSON.stringify({ runtime_key: "acp_cursor", version, runtime_version: null, command: cli, args: [], env: {}, home: managedToolHome("acp_cursor"), login_command: null, login: null, installed_at: version }));
    };
    await install("1.0.0");
    const old = await add("acp_cursor", A, "alice", "managed:1.0.0");
    await add("acp_cursor", B, null, "managed:1.0.0");
    // An account of the machine's own copy is not one of the managed copy.
    await add("acp_cursor", "cccccccccc", "carol");
    const asked: string[] = [];
    const report = async () => (await detectCapabilities(async (_lookup, installation) => { asked.push(installation); return null; },
      [{ runtime_key: "acp_cursor", runtime: null, login: null, state: STATES.acp_cursor }])).installations.acp_cursor!;
    expect((await report()).map(({ id, logged_in, native_account }) => [id, logged_in, native_account?.label])).toEqual([
      ["managed:1.0.0", false, undefined], [old, true, "Account a"], [`managed:1.0.0~${B}`, false, "Account b"],
    ]);
    await rm(join(toolsDir(), "acp_cursor", "1.0.0"), { recursive: true });
    await install("2.0.0");
    const next = `managed:2.0.0~${A}`;
    expect((await report()).map((copy) => copy.id)).toEqual(["managed:2.0.0", next, `managed:2.0.0~${B}`]);
    expect(await loggedIn("acp_cursor", installationHome("acp_cursor", next), STATES.acp_cursor)).toBe(true);
    expect(readToolManifestSync("acp_cursor", old)).toBeNull();
    // Launch, options and sign-in all start from the same directory.
    expect(resolveAcpLaunch(cli, [], next, "acp_cursor").env.HOME).toBe(installationHome("acp_cursor", next));
    expect(readToolManifestSync("acp_cursor", next)?.home).toBe(installationHome("acp_cursor", next));
    asked.length = 0;
    await change("acp_cursor", { action: "update", account_id: A, disabled: true }, "managed:2.0.0");
    await signIn("acp_cursor", installationHome("acp_cursor", next), "mallory");
    __clearRuntimeOptionsCache();
    expect((await report())[1]).toMatchObject({ logged_in: false, native_account: { disabled: true, identity_mismatch: true } });
    expect(asked).not.toContain(next);
  });

  it("reads quota with the selected account's login only", async () => {
    await signIn("claude_code", machine, "machine");
    const a = await add("claude_code", A, "alice"), b = await add("claude_code", B, "bob");
    const used: Record<string, number> = { "Bearer token-alice": 10, "Bearer token-bob": 20, "Bearer token-machine": 30 };
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const token = (init?.headers as Record<string, string>).Authorization!;
      return new Response(JSON.stringify(String(input).endsWith("/profile") ? { account: { uuid: token.slice(7) }, organization: { uuid: "org" } } : { five_hour: { utilization: used[token], resets_at: null } }));
    });
    const probe = (installation: string) => probeUsage({ runtime_key: "claude_code", installation, login: null, state: STATES.claude_code, timeout_seconds: 5 } as never, () => {});
    const quotas = await Promise.all([a, b, "own"].map(probe));
    expect(quotas.map((quota) => quota.session_pct)).toEqual([10, 20, 30]);
    expect(new Set(quotas.map((quota) => quota.account?.account_id)).size).toBe(3);
    await expect(Promise.resolve().then(() => probe(`own~${"c".repeat(10)}`)).then((quota) => { if (!quota.available) throw new Error("unavailable"); })).rejects.toThrow();
  });

  it("projects a path-bound MiniMax login from the account's own directory", async () => {
    const runtime = "acp_minimax_code";
    const state = { env: { MINIMAX_DATA_DIR: ".minimax", MAVIS_DATA_DIR: ".minimax" }, home_subdir: ".minimax", credential_file: "auth.json", path_bound_login: "minimax-code-v1" as const };
    const homes: string[] = [];
    for (const id of [A, B]) {
      const home = installationHome(runtime, await change(runtime, { action: "add", account_id: id, label: id }));
      expect(await loggedIn(runtime, home, state)).toBe(false);
      const dir = join(home, ".minimax/auth/prod/en/mcode-public");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      for (const file of ["auth.json", "auth-state.json"]) await writeFile(join(dir, file), "fixture", { mode: 0o600 });
      expect(await loggedIn(runtime, home, state)).toBe(true);
      // It names nobody, and that is known of this CLI: its login is used as it is.
      expect(await nativeAccountLogin(runtime, `own~${id}`, true, true)).toBe("signed_in");
      const profile = join(root, `profile-${id}`); await mkdir(profile);
      const binding = { profile_key: `agents/a/conversation/c/${runtime}/ambient.${id}`, credential_source: "host_login" as const, env: {}, profile_env: state.env, files: [], login_link: { path_bound_login: state.path_bound_login } };
      const login = preparePathBoundLogin(runtime, binding, profile, home);
      expect(login.files.every((file) => file.startsWith(home))).toBe(true);
      expect(() => preparePathBoundLogin(runtime, { ...binding, profile_key: `${binding.profile_key}x` }, profile, home)).toThrow(/profile/);
      homes.push(login.root);
    }
    expect(new Set(homes).size).toBe(2);
  });

  /** Leaves the login usable for the vendor but takes away what says whose it is. */
  async function anonymize(runtime: Runtime, home: string): Promise<void> {
    if (runtime === "claude_code") await writeFile(join(home, ".claude.json"), JSON.stringify({ numStartups: 2 }));
    else if (runtime === "codex_cli") await writeFile(join(home, ".codex/auth.json"), JSON.stringify({ tokens: { access_token: "token-mallory", account_id: "org-mallory" } }));
    else await writeFile(join(home, ".config/cursor/auth.json"), JSON.stringify({ accessToken: "opaque" }));
  }
  const report = async (runtime: Runtime, asked: string[] = []) => (await detectCapabilities(async (_lookup, installation) => { asked.push(installation); return null; },
    [{ runtime_key: runtime, runtime: process.execPath, login: null, state: STATES[runtime] }])).installations[runtime]!.filter((copy) => copy.native_account);
  const usage = (runtime: Runtime, installation: string) =>
    probeUsage({ runtime_key: runtime, installation, login: null, state: STATES[runtime], timeout_seconds: 5 } as never, () => {});

  it.each(RUNTIMES)("%s: a login nobody can identify stops work, and is not called somebody else's", async (runtime) => {
    const a = await add(runtime, A, "alice"), home = installationHome(runtime, a);
    expect((await run(runtime, a).complete()).exit_code).toBe(0);
    await anonymize(runtime, home);
    const refused = await run(runtime, a).complete();
    expect(refused).toMatchObject({ startup_failure: "login_required", error: expect.stringMatching(/cannot confirm which vendor account/) });
    expect(refused.error).not.toMatch(/different vendor account/);
    const asked: string[] = [];
    const [unconfirmed] = await report(runtime, asked);
    expect(unconfirmed).toMatchObject({ logged_in: false, native_account: { identity_unconfirmed: true } });
    expect(unconfirmed!.native_account).not.toHaveProperty("identity_mismatch");
    expect(asked).not.toContain(a);
    // Neither does a new entry start on a login it could never tell from the next one.
    const b = await add(runtime, B, "bob");
    await anonymize(runtime, installationHome(runtime, b));
    expect((await run(runtime, b).complete()).error).toMatch(/cannot confirm/);
    // The identity it had is kept: somebody else is still refused, the original works again.
    await signIn(runtime, home, "mallory");
    expect((await run(runtime, a).complete()).error).toMatch(/different vendor account/);
    await signIn(runtime, home, "alice");
    expect((await run(runtime, a).output()).login).toBe("alice");
  });

  it("does not run on a login file it cannot read", async () => {
    const a = await add("claude_code", A, "alice");
    await writeFile(join(installationHome("claude_code", a), ".claude/.credentials.json"), "{");
    expect((await run("claude_code", a).complete()).error).toMatch(/cannot confirm/);
    expect((await report("claude_code"))[0]).toMatchObject({ logged_in: false, native_account: { identity_unconfirmed: true } });
  });

  it("does not take the identity Claude Code remembers for the one that signs in next", async () => {
    const a = await add("claude_code", A, null), home = installationHome("claude_code", a);
    // Signed out, but the vendor's own file still names the last person.
    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "person-alice", organizationUuid: "org-alice" } }));
    expect((await report("claude_code"))[0]!.native_account).toEqual({ id: A, label: "Account a", disabled: false });
    expect(nativeAccount("claude_code", a)?.record.identity).toBeNull();
    // Halfway through a sign-in the new credential is there and the old name still is.
    const release = holdAccountForLogin("claude_code", a);
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "token-bob", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }));
    await report("claude_code");
    expect(nativeAccount("claude_code", a)?.record.identity).toBeNull();
    release();
    await signIn("claude_code", home, "bob");
    expect((await run("claude_code", a).output()).login).toBe("bob");
    await signIn("claude_code", home, "alice");
    expect((await run("claude_code", a).complete()).error).toMatch(/different vendor account/);
  });

  it.skipIf(!terminalAuthAvailable())("reports a sign-in it cannot identify as unconfirmed", async () => {
    const a = await add("codex_cli", A, "alice");
    expect((await run("codex_cli", a).complete()).exit_code).toBe(0);
    const anonymous = join(root, "bin", "anonymous");
    await writeFile(anonymous, `#!${process.execPath}\nrequire("fs").writeFileSync(process.env.HOME + "/.codex/auth.json", JSON.stringify({ tokens: { access_token: "x", account_id: "org-alice" } }));`, { mode: 0o755 });
    const seen: HostDaemonFrame[] = [];
    openLoginSession({ session_id: "anonymous", runtime_key: "codex_cli", installation: a, state: STATES.codex_cli, login: { command: [anonymous] } }, (frame) => { seen.push(frame); }, () => {});
    await vi.waitFor(() => expect(seen).toContainEqual({ type: "login_exit", session_id: "anonymous", exit_code: 1, logged_in: null }), { timeout: 10_000 });
    expect(JSON.stringify(seen)).toContain("cannot confirm which vendor account");
  });

  it.skipIf(!terminalAuthAvailable()).each(["terminal", "guided"] as const)("allows one %s sign-in per account until its program has really stopped", async (kind) => {
    const a = await add("codex_cli", A, null), b = await add("codex_cli", B, null);
    const stubborn = join(root, "bin", "stubborn");
    // Takes no hint to leave; only SIGKILL ends it.
    await writeFile(stubborn, `#!${process.execPath}
for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => {});
require("fs").writeFileSync(process.env.HOME + "/pid", String(process.pid)); setInterval(() => {}, 1000);`, { mode: 0o755 });
    const open = (installation: string, action?: "logout") => {
      const seen: HostDaemonFrame[] = [];
      const session = openLoginSession({ session_id: `s-${++launches}`, runtime_key: "codex_cli", installation, state: STATES.codex_cli,
        login: { command: [stubborn], logout_command: [stubborn] }, ...(action ? { login_action: action } : kind === "guided" ? { login_action: "guided" as const } : {}) }, (frame) => { seen.push(frame); }, () => {});
      return { session, ended: () => seen.some((frame) => frame.type === "login_exit") };
    };
    const pid = (installation: string) => vi.waitFor(async () => {
      const value = Number(await readFile(join(installationHome("codex_cli", installation), "pid"), "utf8"));
      if (!value) throw new Error("not started");
      return value;
    }, { timeout: 5_000 });
    const alive = (id: number) => { try { process.kill(id, 0); return true; } catch { return false; } };
    const first = open(a), other = open(b);
    const [program, otherProgram] = [await pid(a), await pid(b)];
    expect(() => open(a)).toThrow(/already being signed in/);
    expect(() => open(a, "logout")).toThrow(/already being signed in/);
    first.session.close(); other.session.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(alive(program)).toBe(true);
    expect(() => open(a)).toThrow(/already being signed in/);
    await vi.waitFor(() => expect([first.ended(), other.ended()]).toEqual([true, true]), { timeout: 15_000 });
    expect([alive(program), alive(otherProgram)]).toEqual([false, false]);
    holdAccountForLogin("codex_cli", a)();
  }, 25_000);

  it.skipIf(!terminalAuthAvailable())("starts a sign-in only when a reading under way has ended, and reads nothing during it", async () => {
    const a = await add("claude_code", A, "alice");
    let answer!: () => void;
    const gate = new Promise<void>((resolve) => { answer = resolve; });
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => { await gate; return new Response(JSON.stringify(String(input).endsWith("/profile") ? {} : { five_hour: { utilization: 10, resets_at: null } })); });
    const reading = usage("claude_code", a);
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    process.env.LOGIN_GATE = join(root, "login-gate");
    const seen: HostDaemonFrame[] = [];
    const open = () => openLoginSession({ session_id: `s-${++launches}`, runtime_key: "claude_code", installation: a, state: STATES.claude_code, login: { command: [cli, "claude_code", "login", "alice"] } }, (frame) => { seen.push(frame); }, () => {});
    // One that is given up while it waits never starts, and leaves the account free.
    open().close();
    expect(seen).toMatchObject([{ type: "login_exit", logged_in: null }]);
    open();
    const credentials = join(installationHome("claude_code", a), ".claude/.credentials.json");
    const before = await readFile(credentials, "utf8");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await readFile(credentials, "utf8")).toBe(before);
    answer();
    expect((await reading).session_pct).toBe(10);
    await vi.waitFor(async () => expect(await readFile(credentials, "utf8")).not.toBe(before), { timeout: 5_000 });
    vi.mocked(globalThis.fetch).mockClear();
    await expect(usage("claude_code", a)).rejects.toThrow(/being signed in or out on the Host; retry in a moment/);
    expect(await askRuntimeOptions([])({ runtime_key: "claude_code", runtime: process.execPath, login: null, state: STATES.claude_code } as never, a)).toBeUndefined();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    await writeFile(process.env.LOGIN_GATE, "");
    await vi.waitFor(() => expect(seen.filter((frame) => frame.type === "login_exit")).toHaveLength(2), { timeout: 5_000 });
    closeTerminalLoginSessions();
  });

  it.each(["claude_code", "codex_cli", "acp_cursor"] as const)("%s: asks the vendor nothing for a disabled, signed-out, replaced or unidentified login", async (runtime) => {
    const a = await add(runtime, A, "alice"), home = installationHome(runtime, a), started = join(root, "started");
    const vendor = join(root, "bin", "codex");
    await writeFile(vendor, `#!${process.execPath}\nrequire("fs").appendFileSync(${JSON.stringify(started)}, "x");`, { mode: 0o755 });
    process.env.PATH = `${dirname(vendor)}:${process.env.PATH}`;
    const lookup = { runtime_key: runtime, runtime: process.execPath, login: null, state: STATES[runtime] };
    const options = () => askRuntimeOptions([{ ...lookup, argv: [vendor] } as never])(lookup, a);
    const untouched = async (end: object) => {
      expect(await usage(runtime, a)).toMatchObject({ available: false, session_pct: null, ...end });
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(existsSync(started)).toBe(false);
    };
    expect((await report(runtime))[0]!.logged_in).toBe(true);
    await change(runtime, { action: "update", account_id: A, disabled: true });
    const disabled = await usage(runtime, a);
    // Its last reading is still its own.
    expect(disabled).not.toHaveProperty("account");
    await untouched({ error: expect.stringMatching(/disabled/) });
    expect(await options()).toBeNull();
    await change(runtime, { action: "update", account_id: A, disabled: false });
    await signIn(runtime, home, "mallory");
    await untouched({ account: null, error: expect.stringMatching(/different vendor account/) });
    expect(await options()).toBeNull();
    await anonymize(runtime, home);
    await untouched({ account: null, error: expect.stringMatching(/cannot confirm/) });
    expect(await options()).toBeNull();
    await rm(join(home, STATES[runtime].home_subdir, STATES[runtime].credential_file));
    await untouched({ account: null, error: expect.stringMatching(/Sign in/) });
  });

  it("drops a reading when the login became somebody else's while it was taken", async () => {
    const a = await add("claude_code", A, "alice"), home = installationHome("claude_code", a);
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "person-mallory", organizationUuid: "org-mallory" } }));
      return new Response(JSON.stringify(String(input).endsWith("/profile") ? {} : { five_hour: { utilization: 10, resets_at: null } }));
    });
    expect(await usage("claude_code", a)).toMatchObject({ available: false, session_pct: null, account: null });
  });

  it("still says how to sign in when the login there cannot be used", async () => {
    const a = await add("acp_cursor", A, "alice");
    const methods = [{ id: "cursor_login", name: "Cursor", description: null, type: "agent" as const, args: [], env: {} }];
    const cursor = async () => (await detectCapabilities(async () => ({ config_options: [], auth_methods: methods, session_available: true }),
      [{ runtime_key: "acp_cursor", runtime: process.execPath, login: null, state: STATES.acp_cursor }])).installations.acp_cursor!.find((copy) => copy.id === a)!;
    expect((await cursor()).logged_in).toBe(true);
    await signIn("acp_cursor", installationHome("acp_cursor", a), "mallory");
    expect((await cursor()).options).toMatchObject({ auth_methods: methods, session_available: false });
  });

  it("refuses a name another account of the copy has, however closely two changes follow", async () => {
    const add2 = (id: string, label: string, base?: string) => change("codex_cli", { action: "add", account_id: id, label }, base);
    const results = await Promise.allSettled([add2(A, "Work"), add2(B, "work")]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(nativeAccount("codex_cli", `own~${B}`)).toBeNull();
    await add2(B, "Home");
    const rename = (id: string, label: string) => change("codex_cli", { action: "update", account_id: id, label });
    await expect(rename(B, "WORK")).rejects.toThrow(/already has this name/);
    const both = await Promise.allSettled([rename(A, "Client"), rename(B, "client")]);
    expect(both.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    // Repeating what already happened succeeds, and changing only the case of its own name is no clash.
    await add2(A, "Work"); await rename(A, "Client"); await rename(A, "CLIENT");
    expect([A, B].map((id) => nativeAccount("codex_cli", `own~${id}`)!.record.label)).toEqual(["CLIENT", "Home"]);
    // The managed copy's accounts are a set of their own.
    await add2("cccccccccc", "Home", "managed:1.0.0");
  });
});
