import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installationAccountId, nativeAccountSupport, type HostDaemonFrame, type NativeAccountAction, type RuntimeStateBoundary } from "@rainver/protocol";
import { __setAntigravityHostForTests, ANTIGRAVITY_LOGIN_FILES, antigravityLogoutAvailable, antigravityUsesFiles, loginFilesOf, type AntigravityHost } from "../src/antigravityLogin.js";
import { __clearRuntimeOptionsCache, detectCapabilities } from "../src/capabilities.js";
import { saveConfig } from "../src/config.js";
import { handleLaunch } from "../src/execution.js";
import { openLoginSession } from "../src/login.js";
import { changeNativeAccount, nativeAccount, nativeAccountsCapability, resetNativeAccountUseForTest } from "../src/nativeAccounts.js";
import { probeReadOnlyWorkspace } from "../src/readOnlyWorkspace.js";
import { terminalAuthAvailable } from "../src/terminalAuth.js";
import { installationHome, loggedIn, managedToolHome, toolsDir } from "../src/tools.js";
import { probeUsage } from "../src/usageProbe.js";

/**
 * Antigravity's two kinds of login file, for the machine's own login and for
 * added accounts. The stand-in CLI follows what CLI 1.6.1 was seen to do with
 * synthetic logins, except that it ignores the request for file storage, as
 * some releases do: a reachable session bus always wins over the files.
 */
const RUNTIME = "acp_antigravity_acp", A = "aaaaaaaaaa", B = "bbbbbbbbbb";
const AGENT = "11111111-1111-4111-8111-111111111111", OTHER_AGENT = "22222222-2222-4222-8222-222222222222", ROOM = "33333333-3333-4333-8333-333333333333";
const STATE: RuntimeStateBoundary = { env: { RAINVER_ANTIGRAVITY_STATE_DIR: ".gemini" }, home_subdir: ".gemini/antigravity-cli", credential_file: "antigravity-oauth-token" };
const [LEGACY, UNIFIED, SESSION] = ANTIGRAVITY_LOGIN_FILES as [string, string, string];
const LIVE_BUS = "unix:path=/live-bus";
const HOSTS = {
  wsl: { platform: "linux", kernel: "6.18.0-microsoft-standard-WSL2", env: { DBUS_SESSION_BUS_ADDRESS: LIVE_BUS }, uid: 1000, exists: () => true },
  desktop: { platform: "linux", kernel: "6.8.0-45-generic", env: { DBUS_SESSION_BUS_ADDRESS: LIVE_BUS }, uid: 1000, exists: () => false },
  headless: { platform: "linux", kernel: "6.8.0-45-generic", env: {}, uid: 1000, exists: () => false },
} satisfies Record<string, AntigravityHost>;

const FAKE_AGY = `#!${process.execPath}
const fs = require("fs"), path = require("path"), env = process.env, args = process.argv.slice(2);
const flag = (name) => { const at = args.indexOf(name); return at < 0 ? null : args.splice(at, 2)[1]; };
const root = flag("--gemini-dir") || path.join(env.HOME, ".gemini"), settings = flag("--settings");
const dir = path.join(root, "antigravity-cli"), file = (kind) => path.join(dir, "antigravity-oauth-token" + kind);
const keyring = !env.DBUS_SESSION_BUS_ADDRESS || env.DBUS_SESSION_BUS_ADDRESS === "${LIVE_BUS}" ? env.FAKE_KEYRING : null;
const active = () => fs.existsSync(file("-unified-session")) ? file("-unified") : file("");
const save = (target, who, unified) => {
  if (keyring) target = keyring;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target + ".new", JSON.stringify({ token: { access_token: "at-" + who + "-" + Date.now(), refresh_token: "r-" + who }, auth_method: "consumer", ...(unified ? { unified: true } : {}), id_token_email: who + "@example.test" }));
  fs.renameSync(target + ".new", target);
};
const who = () => { try { return JSON.parse(fs.readFileSync(keyring && fs.existsSync(keyring) ? keyring : active(), "utf8")).id_token_email.split("@")[0]; } catch { return null; } };
if (settings) {
  require("child_process").spawnSync(JSON.parse(settings).statusLine.command, { shell: true, input: JSON.stringify({ email: (env.FAKE_QUOTA_WHO || who()) + "@example.test", quota: { "gemini-weekly": { remaining_fraction: 0.6 } } }) });
  setInterval(() => {}, 1000);
} else if (args[0] === "logout") { for (const kind of ["", "-unified", "-unified-session"]) fs.rmSync(file(kind), { force: true }); }
else if (args[0] === "login") { save(file("-unified"), env.FAKE_WHO, true); fs.writeFileSync(file("-unified-session"), ""); }
else if (args[1] === "--login") {
  if (fs.existsSync(file("-unified-session"))) { console.log("unified Google session is active; run 'agy login' to sign in again"); process.exit(1); }
  save(file(""), env.FAKE_WHO, false);
} else {
  const [, session, gate] = args, login = who();
  const sessions = path.join(root, "sessions"); fs.mkdirSync(sessions, { recursive: true });
  const before = fs.readdirSync(sessions); if (session) fs.writeFileSync(path.join(sessions, session), "");
  if (login && session && session.startsWith("refresh")) save(active(), login, active().endsWith("-unified"));
  console.log(JSON.stringify({ login, root, before, bus: env.DBUS_SESSION_BUS_ADDRESS ?? null, forced: env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null }));
  const wait = () => !gate || fs.existsSync(gate) ? process.exit(0) : setTimeout(wait, 20); wait();
}
`;

describe("where Antigravity keeps a login", () => {
  afterEach(() => __setAntigravityHostForTests(null));
  const uses = (host: AntigravityHost) => { __setAntigravityHostForTests(host); return antigravityUsesFiles(); };
  it("is a file under WSL and without a session bus, and not known to be one anywhere else", () => {
    expect([uses(HOSTS.wsl), uses(HOSTS.headless), uses(HOSTS.desktop)]).toEqual([true, true, false]);
    // A bus is found through its socket too when the daemon's environment does not name it.
    for (const socket of ["/run/user/1000/bus", "/custom/bus"]) {
      expect(uses({ ...HOSTS.headless, env: { XDG_RUNTIME_DIR: "/custom" }, exists: (path) => path === socket })).toBe(false);
    }
    expect(uses({ ...HOSTS.headless, platform: "darwin" })).toBe(false);
  });
  it("decides whether this Host offers accounts, and says so apart from an old daemon", () => {
    __setAntigravityHostForTests(HOSTS.desktop);
    const desktop = nativeAccountsCapability("linux");
    expect(desktop).toMatchObject({ not_isolated: [RUNTIME] });
    expect([nativeAccountSupport(desktop, RUNTIME), nativeAccountSupport(desktop, "codex_cli")]).toEqual(["login_not_isolated", "supported"]);
    __setAntigravityHostForTests(HOSTS.wsl);
    expect(nativeAccountSupport(nativeAccountsCapability("linux"), RUNTIME)).toBe("supported");
  });
  it("names every file of a login, and only offers a logout the release has", () => {
    expect(loginFilesOf(STATE as { home_subdir: string; credential_file: string })).toHaveLength(3);
    expect(loginFilesOf({ home_subdir: ".codex", credential_file: "auth.json" })).toEqual([".codex/auth.json"]);
    expect(["1.5.27", "1.5.28", "1.6.1", "2.0.0", null].map((version) => antigravityLogoutAvailable(RUNTIME, version))).toEqual([false, true, true, true, false]);
    expect(antigravityLogoutAvailable("codex_cli", "1.6.1")).toBe(false);
  });
});

describe.skipIf(process.platform !== "linux")("Antigravity logins on a Host", () => {
  let root: string, machine: string, cli: string, keyring: string;
  const saved = { ...process.env };
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "rainver-agy-"));
    machine = join(root, "machine"); cli = join(root, "bin", "agy"); keyring = join(root, "keyring");
    for (const dir of [machine, dirname(cli), join(root, "config"), join(root, "w1")]) await mkdir(dir, { recursive: true });
    // Runs here overlap with one in `w1`. In one repository, such as one around the temporary directory, they would take turns.
    for (const dir of ["w2", "w3"]) execFileSync("git", ["init", "-q", join(root, dir)]);
    await writeFile(cli, FAKE_AGY); await chmod(cli, 0o755);
    Object.assign(process.env, { HOME: machine, PATH: `${dirname(cli)}:${saved.PATH}`, RAINVER_HOST_CONFIG_DIR: join(root, "config"), RAINVER_HOST_BWRAP: "/nonexistent",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/no-bus", FAKE_KEYRING: keyring });
    await config("trusted");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
    resetNativeAccountUseForTest(); __clearRuntimeOptionsCache();
    __setAntigravityHostForTests(HOSTS.wsl);
  });
  afterEach(async () => {
    vi.restoreAllMocks(); __setAntigravityHostForTests(null);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await rm(root, { recursive: true, force: true });
  });

  const config = (trust: "trusted" | "strict") => saveConfig({ server_url: "http://127.0.0.1:1", host_id: "host-1", trust, token: "t", workspaces: { w1: join(root, "w1"), w2: join(root, "w2"), w3: join(root, "w3") } });
  /** A login written `ago` seconds in the past, in either generation. */
  async function signIn(home: string, who: string | null, kind: "legacy" | "unified" = "unified", ago = 60) {
    const path = join(home, kind === "unified" ? UNIFIED : LEGACY);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ token: { access_token: `at-${who}`, refresh_token: `r-${who}` }, auth_method: "consumer", ...(who ? { id_token_email: `${who}@example.test` } : {}) }));
    if (kind === "unified") await writeFile(join(home, SESSION), "");
    const at = new Date(Date.now() - ago * 1000); await utimes(path, at, at);
  }
  const change = (operation: NativeAccountAction, base = "own") => changeNativeAccount(RUNTIME, base, operation, STATE as never);
  const add = async (id: string, who: string | null, base = "own") => {
    const installation = await change({ action: "add", account_id: id, label: `Account ${id[0]}` }, base);
    if (who) await signIn(installationHome(RUNTIME, installation), who);
    return installation;
  };
  const profile = (installation = "own", agent = AGENT) =>
    join(root, "config", "agents", agent, "profiles", "conversation", ROOM, RUNTIME, installationAccountId(installation) ? `ambient.${installationAccountId(installation)}` : "ambient");

  let count = 0;
  type Output = { login: string | null; root: string; before: string[]; bus: string | null; forced: string | null };
  function run(installation = "own", options: { session?: string; gate?: string; agent?: string; folder?: string; argv?: string[]; readOnly?: boolean } = {}) {
    const id = `run-${++count}`, account = installationAccountId(installation), seen: HostDaemonFrame[] = [];
    void handleLaunch({
      run_id: id, launch_id: `${id}-1`, runtime_key: RUNTIME, installation, workspace_location_id: options.folder ?? "w1",
      ...(options.readOnly ? { isolation: { sandbox_mode: "read_only" } } : {}),
      argv: options.argv ?? [cli, "acp", options.session ?? id, ...(options.gate ? [options.gate] : [])],
      provider_binding: { profile_key: `agents/${options.agent ?? AGENT}/conversation/${ROOM}/${RUNTIME}/${account ? `ambient.${account}` : "ambient"}`,
        credential_source: "host_login", env: {}, profile_env: STATE.env, files: [], login_link: { home_subdir: STATE.home_subdir, credential_file: STATE.credential_file } },
    } as never, (frame: HostDaemonFrame) => { seen.push(frame); }, () => {});
    const complete = () => vi.waitFor(() => {
      const end = seen.find((frame) => frame.type === "complete");
      if (!end) throw new Error("still running");
      return end as Extract<HostDaemonFrame, { type: "complete" }>;
    }, { timeout: 10_000 });
    const output = () => vi.waitFor(() => {
      const text = seen.flatMap((frame) => frame.type === "output" ? [frame.chunk] : []).join("");
      if (!text) throw new Error(`no output yet: ${JSON.stringify(seen)}`);
      return JSON.parse(text) as Output;
    }, { timeout: 10_000 });
    return { seen, complete, output, done: async () => { const result = await output(); expect((await complete()).exit_code).toBe(0); return result; } };
  }
  const refused = async (installation: string) => {
    const entry = run(installation), end = await entry.complete();
    expect(entry.seen.some((frame) => frame.type === "output" || frame.type === "launched")).toBe(false);
    return end;
  };
  const quota = (installation = "own") => probeUsage({ runtime_key: RUNTIME, installation, login: null, state: STATE, timeout_seconds: 8 } as never);
  const accountOf = (who: string) => createHash("sha256").update(`${who}@example.test`).digest("hex");
  async function login(installation: string, who: string, action: "login" | "logout" = "login") {
    process.env.FAKE_WHO = who;
    const seen: HostDaemonFrame[] = [];
    openLoginSession({
      session_id: `login-${++count}`, runtime_key: RUNTIME, installation, state: STATE, login: null, argv: [cli, "acp"],
      ...(action === "logout" ? { login_action: "logout" as const } : { auth_method: { id: "terminal-login", name: "Google", type: "terminal" as const, args: ["--login"], env: {} } }),
    } as never, (frame) => { seen.push(frame); }, () => {});
    return vi.waitFor(() => {
      const end = seen.find((frame) => frame.type === "login_exit");
      if (!end) throw new Error("still open");
      return { ...end, text: JSON.stringify(seen) } as Extract<HostDaemonFrame, { type: "login_exit" }> & { text: string };
    }, { timeout: 10_000 });
  }
  const signedIn = (home = machine) => loggedIn(RUNTIME, home, STATE);

  describe("the installation's own login", () => {
    it.each(["legacy", "unified"] as const)("%s: is recognised, runs, survives a refresh and continues the same history", async (kind) => {
      expect(await signedIn()).toBe(false);
      await signIn(machine, "alice", kind);
      expect(await signedIn()).toBe(true);
      expect(await run("own", { session: "refresh-1" }).done()).toMatchObject({ login: "alice", before: [], forced: null, bus: "unix:path=/no-bus" });
      const file = kind === "unified" ? UNIFIED : LEGACY;
      // The CLI replaced the link with a private copy; the next launch gives it back and links again.
      expect(lstatSync(join(profile(), file)).isSymbolicLink()).toBe(false);
      const refreshed = await readFile(join(profile(), file), "utf8");
      expect(await run("own", { session: "next" }).done()).toMatchObject({ login: "alice", before: ["refresh-1"] });
      expect(await readFile(join(machine, file), "utf8")).toBe(refreshed);
      expect(lstatSync(join(profile(), file)).isSymbolicLink()).toBe(true);
      expect((await quota()).account?.account_id).toBe(accountOf("alice"));
    });

    it("uses the login the CLI itself picks when both kinds are there, for the Run and for its quota", async () => {
      await signIn(machine, "old", "legacy");
      // A profile made before the newer kind existed.
      await mkdir(dirname(join(profile(), LEGACY)), { recursive: true });
      await symlink(join(machine, LEGACY), join(profile(), LEGACY));
      await signIn(machine, "new");
      expect((await run().done()).login).toBe("new");
      expect((await quota()).account?.account_id).toBe(accountOf("new"));
      // The flag without its token is a login the CLI will not use.
      await rm(join(machine, UNIFIED));
      expect(await signedIn()).toBe(false);
      await rm(join(machine, SESSION));
      expect((await run().done()).login).toBe("old");
      expect(existsSync(join(profile(), SESSION))).toBe(false);
      await writeFile(join(machine, LEGACY), "");
      expect(await signedIn()).toBe(false);
    });

    it("never carries one account's refreshed login into another account's login home", async () => {
      await signIn(machine, "alice");
      await run("own", { session: "refresh-1" }).done();
      // Somebody else signed in meanwhile; the profile's private copy is newer than that.
      await signIn(machine, "bob", "unified", 30);
      const bob = await readFile(join(machine, UNIFIED), "utf8");
      expect((await run().done()).login).toBe("bob");
      expect(await readFile(join(machine, UNIFIED), "utf8")).toBe(bob);
      // A copy that names nobody is not handed back either.
      await rm(join(profile(), UNIFIED)); await writeFile(join(profile(), UNIFIED), JSON.stringify({ token: { refresh_token: "unknown" } }));
      expect((await run().done()).login).toBe("bob");
      expect(await readFile(join(machine, UNIFIED), "utf8")).toBe(bob);
    });

    it.skipIf(!terminalAuthAvailable())("signs in again over either kind, and a sign-out ends it for every profile", async () => {
      expect(await login("own", "alice")).toMatchObject({ logged_in: true });
      expect(existsSync(join(machine, LEGACY))).toBe(true);
      await signIn(machine, "alice");
      expect(await login("own", "carol")).toMatchObject({ logged_in: true, exit_code: 0 });
      expect((await run("own", { session: "refresh-1" }).done()).login).toBe("carol");
      expect(await login("own", "", "logout")).toMatchObject({ logged_in: false });
      expect(await signedIn()).toBe(false);
      expect((await run().done()).login).toBeNull();
    });

    it("keeps a private login where a keyring may hold the installation's", async () => {
      await signIn(machine, "alice");
      await run("own", { session: "refresh-1" }).done();
      __setAntigravityHostForTests(HOSTS.desktop);
      await rm(join(machine, UNIFIED)); await rm(join(machine, SESSION));
      await run().done();
      expect(existsSync(join(profile(), UNIFIED))).toBe(true);
    });
  });

  describe("added accounts", () => {
    it("run at once beside the machine's login, whatever the session bus holds", async () => {
      process.env.DBUS_SESSION_BUS_ADDRESS = LIVE_BUS;
      await signIn(root, "keyring", "legacy"); await writeFile(keyring, await readFile(join(root, LEGACY), "utf8"));
      await signIn(machine, "machine");
      const a = await add(A, "alice"), b = await add(B, "bob"), gate = join(root, "gate");
      const runs = [run(a, { gate, session: "refresh-a" }), run(b, { gate, session: "refresh-b", agent: OTHER_AGENT, folder: "w2" }), run("own", { gate, session: "m", folder: "w3" })];
      const outputs = await Promise.all(runs.map((entry) => entry.output()));
      expect(outputs.map((output) => output.login)).toEqual(["alice", "bob", "keyring"]);
      expect(outputs.map((output) => output.forced)).toEqual(["true", "true", null]);
      expect(outputs[2]!.bus).toBe(LIVE_BUS);
      expect(new Set(outputs.map((output) => output.root)).size).toBe(3);
      expect(runs.some((entry) => entry.seen.some((frame) => frame.type === "complete"))).toBe(false);
      await writeFile(gate, "");
      for (const entry of runs) expect((await entry.complete()).exit_code).toBe(0);
      expect(JSON.parse(await readFile(keyring, "utf8")).id_token_email).toBe("keyring@example.test");
      // The same Agent on the other account sees none of the first one's sessions; back on the first it continues.
      expect(await run(b).done()).toMatchObject({ login: "bob", before: [] });
      expect(await run(a).done()).toMatchObject({ login: "alice", before: ["refresh-a"] });
      const [mine, theirs] = await Promise.all([quota(a), quota(b)]);
      expect([mine.account?.account_id, theirs.account?.account_id]).toEqual([accountOf("alice"), accountOf("bob")]);
    });

    it.skipIf(!terminalAuthAvailable())("sign in and out in their own directory, and hold to one Google account", async () => {
      process.env.DBUS_SESSION_BUS_ADDRESS = LIVE_BUS;
      const a = await add(A, null), home = installationHome(RUNTIME, a);
      expect(await login(a, "alice")).toMatchObject({ logged_in: true });
      expect(nativeAccount(RUNTIME, a)?.record.identity).toMatch(/^[a-f0-9]{64}$/);
      expect([existsSync(keyring), (await readdir(machine)).length]).toEqual([false, 0]);
      expect((await run(a).done()).login).toBe("alice");
      expect(await login(a, "", "logout")).toMatchObject({ logged_in: false });
      expect((await refused(a)).startup_failure).toBe("login_required");
      // The newer kind of login is active: signing in again goes through the command that works then.
      await signIn(home, "alice");
      const other = await login(a, "mallory");
      expect(other).toMatchObject({ logged_in: false });
      expect(other.text).toContain("different vendor account");
      expect((await refused(a)).error).toMatch(/different vendor account/);
      expect(await login(a, "alice")).toMatchObject({ logged_in: true });
      expect((await run(a).done()).login).toBe("alice");
    });

    it("stop instead of using another login when signed out, unidentified, ambiguous or disabled", async () => {
      await signIn(machine, "machine");
      const a = await add(A, null), home = installationHome(RUNTIME, a);
      expect((await refused(a)).startup_failure).toBe("login_required");
      await signIn(home, null);
      expect((await refused(a)).error).toMatch(/cannot confirm which vendor account/);
      expect(await quota(a)).toMatchObject({ available: false, account: null });
      await signIn(home, "alice");
      // An older release would use the other file, so two people in one directory are nobody.
      await signIn(home, "mallory", "legacy");
      expect((await refused(a)).error).toMatch(/cannot confirm/);
      await rm(join(home, LEGACY));
      expect((await run(a).done()).login).toBe("alice");
      await change({ action: "update", account_id: A, disabled: true });
      expect((await refused(a)).error).toMatch(/disabled/);
      expect((await quota(a)).available).toBe(false);
    });

    it("reject a quota reading that is about somebody else", async () => {
      const a = await add(A, "alice");
      process.env.FAKE_QUOTA_WHO = "mallory";
      expect(await quota(a)).toMatchObject({ available: false, account: null, error: expect.stringContaining("did not confirm") });
    });

    it("are not used while the Host shares a keyring, and are usable again afterwards", async () => {
      const a = await add(A, "alice");
      await run(a).done();
      __setAntigravityHostForTests(HOSTS.desktop);
      expect((await refused(a)).error).toMatch(/keyring/);
      expect(await quota(a)).toMatchObject({ available: false, error: expect.stringContaining("keyring") });
      expect(() => openLoginSession({ session_id: "s", runtime_key: RUNTIME, installation: a, state: STATE, login: null, argv: [cli, "acp"] } as never, () => {}, () => {})).toThrow(/keyring/);
      await expect(add(B, null)).rejects.toThrow(/keyring/);
      await change({ action: "update", account_id: A, label: "Renamed" });
      if (terminalAuthAvailable()) expect(await login(a, "", "logout")).toMatchObject({ logged_in: false });
      __setAntigravityHostForTests(HOSTS.headless);
      await signIn(installationHome(RUNTIME, a), "alice");
      expect((await run(a).done()).login).toBe("alice");
      __setAntigravityHostForTests(HOSTS.desktop);
      await change({ action: "remove", account_id: A });
      expect(nativeAccount(RUNTIME, a)).toBeNull();
    });

    it("take every private login file with them when removed, and leave the Agent's history", async () => {
      const a = await add(A, "alice");
      await run(a, { session: "refresh-a" }).done();
      expect(lstatSync(join(profile(a), UNIFIED)).isFile()).toBe(true);
      await change({ action: "remove", account_id: A });
      expect(ANTIGRAVITY_LOGIN_FILES.filter((file) => existsSync(join(profile(a), file)))).toEqual([]);
      expect(await readdir(join(profile(a), ".gemini", "sessions"))).toEqual(["refresh-a"]);
    });

    it("of a managed copy are reported beside it, with its logout, and run its program", async () => {
      const tree = join(toolsDir(), RUNTIME, "1.6.1"), home = managedToolHome(RUNTIME);
      await mkdir(tree, { recursive: true }); await mkdir(home, { recursive: true });
      await writeFile(join(tree, "manifest.json"), JSON.stringify({ runtime_key: RUNTIME, version: "1.6.1", runtime_version: null, command: cli, args: ["acp"], entry_args: [], env: {}, home, login_command: null, login: null, installed_at: "1" }));
      await signIn(home, "managed", "legacy");
      const a = await add(A, "alice", "managed:1.6.1");
      const report = async () => (await detectCapabilities(async () => null, [{ runtime_key: RUNTIME, runtime: null, login: null, state: STATE }])).installations[RUNTIME]!;
      expect(await report()).toMatchObject([{ id: "managed:1.6.1", logged_in: true, logout_available: true }, { id: a, logged_in: true, logout_available: true, native_account: { id: A } }]);
      expect(await run(a, { argv: ["ignored"] }).done()).toMatchObject({ login: "alice", forced: "true" });
      expect(await run("managed:1.6.1", { argv: ["ignored"] }).done()).toMatchObject({ login: "managed", forced: null });
      __setAntigravityHostForTests(HOSTS.desktop);
      expect((await report())[1]).toMatchObject({ logged_in: false, native_account: { identity_unconfirmed: true } });
    });

    it.runIf(existsSync("/usr/bin/bwrap")).each(["strict", "trusted"] as const)("give a confined Run on a %s Host the selected login, read-only, and no other", async (trust) => {
      delete process.env.RAINVER_HOST_BWRAP;
      // The daemon keeps its answer about namespaces for a minute; the one kept here is from a test without them.
      const later = Date.now() + 61_000, clock = vi.spyOn(Date, "now").mockReturnValue(later);
      expect((await probeReadOnlyWorkspace()).supported).toBe(true);
      clock.mockRestore();
      await signIn(machine, "machine");
      const a = await add(A, "alice"), b = await add(B, "bob");
      await config(trust);
      const others = [join(installationHome(RUNTIME, b), UNIFIED), join(machine, UNIFIED)];
      expect(others.every((path) => existsSync(path))).toBe(true);
      const held = `$RAINVER_ANTIGRAVITY_STATE_DIR/antigravity-cli/antigravity-oauth-token-unified`;
      const script = `seen=; for f in ${others.map((path) => `'${path}'`).join(" ")}; do [ -e "$f" ] && seen="$seen other"; done; (echo x >> "${held}") 2>/dev/null && seen="$seen written"
        [ -e "${held}-session" ] || seen="$seen noflag"; printf '{"login":"%s","seen":"%s","bus":"%s"}' "$(grep -o '[a-z]*@example.test' "${held}")" "$seen" "$DBUS_SESSION_BUS_ADDRESS"`;
      expect(await run(a, { argv: ["/bin/sh", "-c", script], readOnly: trust === "trusted" }).done()).toEqual({ login: "alice@example.test", seen: "", bus: "unix:path=/dev/null/rainver-no-session-bus" });
    });
  });
});
