import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostDaemonFrame } from "@rainver/protocol";
import { __setGuidedLoginTimingsForTests, safeLoginDetail } from "../src/guidedLogin.js";
import { openLoginSession, refusedLoginExit } from "../src/login.js";
import { managedToolHome, toolsDir } from "../src/tools.js";
import { withRuntimeKeyDrained } from "../src/execution.js";

/**
 * Stand-ins for the official programs, speaking what the real ones were
 * observed to speak (Codex 0.165 app-server, Claude Code 2.1 `auth login`).
 * The short link newer Claude Code versions print is a synthetic one of the
 * recorded shape, and their wording is the program's own text; neither was
 * captured from a live sign-in.
 * How each behaves is read from a file in its own HOME: the login environment
 * is filtered, and nothing here reaches a network.
 */
const CODEX = `
const fs = require("node:fs"), path = require("node:path"), readline = require("node:readline");
const home = process.env.HOME;
const mode = fs.readFileSync(path.join(home, "mode"), "utf8");
if (process.argv.includes("--version")) { console.log("codex 0.165.0"); process.exit(0); }
fs.writeFileSync(path.join(home, "seen-env"), JSON.stringify(process.env));
if (!process.argv.includes("app-server") || mode === "no-app-server") { console.error("error: unrecognized subcommand"); process.exit(2); }
if (mode === "crashes") { console.error("error: config.toml could not be read"); process.exit(1); }
if (mode === "saves-late") process.on("SIGTERM", () => setTimeout(() => { fs.writeFileSync(path.join(home, ".codex", "auth.json"), "{}"); process.exit(0); }, 100));
const say = (message) => console.log(JSON.stringify(message));
const done = (success, error = null) => {
  if (mode === "unreadable") fs.symlinkSync("auth.json", path.join(home, ".codex", "auth.json"));
  else if (success && mode !== "no-credential") fs.writeFileSync(path.join(home, ".codex", "auth.json"), "{}");
  say({ method: "account/login/completed", params: { loginId: "L", success, error } });
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  fs.appendFileSync(path.join(home, "requests"), line + "\\n");
  if (message.method === "initialize") say({ id: message.id, result: {} });
  if (message.method === "account/read") say({ id: message.id, result: mode === "account-unsaid" ? {} : { account: mode === "no-credential" ? null : { type: "chatgpt" } } });
  if (message.method !== "account/login/start") return;
  if (mode === "silent") return;
  if (mode === "old") return say({ id: message.id, error: { code: -32601, message: "Method not found" } });
  if (mode === "unreachable") return say({ id: message.id, error: { code: -32603, message: "failed to request device code: https://auth.openai.com/x?secret=abc" } });
  if (message.params.type === "chatgptDeviceCode") {
    if (mode === "browser-only") return say({ id: message.id, error: { code: -32600, message: "Invalid request: unknown variant \`chatgptDeviceCode\`" } });
    const verificationUrl = mode === "foreign" ? "https://login.example.test/" : "https://auth.openai.com/codex/device";
    say({ id: message.id, result: { type: "chatgptDeviceCode", loginId: "L", verificationUrl, userCode: "WXYZ-12345" } });
  } else {
    const answer = (redirect) => say({ id: message.id, result: { type: "chatgpt", loginId: "L", authUrl: "https://auth.openai.com/oauth/authorize?state=S&redirect_uri=" + encodeURIComponent(redirect) } });
    if (!mode.startsWith("callback:")) return answer(mode === "elsewhere" ? "http://192.0.2.1:1455/auth/callback" : "http://127.0.0.1:1455/auth/callback");
    // As the real one does: the redirect is answered by another redirect, and only its page finishes the login.
    const [listen, named, mood] = JSON.parse(mode.slice(9));
    let calls = 0;
    const server = require("node:http").createServer((request, response) => {
      fs.appendFileSync(path.join(home, "reached"), request.url + "\\n");
      if (request.url.startsWith("/success")) { response.end("ok"); return done(true); }
      calls += 1;
      if (mood === "hangs") return;
      if (mood === "quiet") return response.end("ok");
      if (mood === "refuses-once" && calls === 1) { response.statusCode = 400; return response.end("State mismatch https://auth.openai.com/?code=SECRET"); }
      if (mood === "drops-once" && calls === 1) return request.socket.destroy();
      response.statusCode = 302;
      response.setHeader("location", mood.startsWith("http") ? mood : "http://" + named + ":" + server.address().port + "/success?id=1");
      response.end();
    });
    server.listen(0, listen, () => answer("http://" + named + ":" + server.address().port + "/auth/callback"));
  }
  if (["ok", "no-credential", "unreadable", "account-unsaid"].includes(mode)) setTimeout(() => done(true), 20);
  if (mode === "denied") setTimeout(() => done(false, "access_denied: the user declined"), 20);
  if (mode === "expired") setTimeout(() => done(false, "device code expired"), 20);
});
`;

const CLAUDE = `
const fs = require("node:fs"), path = require("node:path"), http = require("node:http"), { execFile } = require("node:child_process");
const home = process.env.HOME;
const mode = fs.readFileSync(path.join(home, "mode"), "utf8");
const args = process.argv.slice(2).join(" ");
if (args === "--version") { console.log("2.1.318 (Claude Code)"); process.exit(0); }
if (args.endsWith("--help") && mode === "help-hangs") return void setInterval(() => {}, 1000);
if (args.endsWith("--help") && mode === "help-fails") { console.error("Error: Cannot find module 'native'"); process.exit(1); }
if (args.endsWith("--help") && mode === "help-unknown") { console.error("error: unknown command 'auth'"); process.exit(1); }
if (args.endsWith("--help")) { console.log(mode === "old" ? "Usage: claude [options] [command] [prompt]" : "Usage: claude auth login [options]\\n  --claudeai  Use a subscription"); process.exit(0); }
fs.appendFileSync(path.join(home, "ran"), args + "\\n");
if (args !== "auth login --claudeai") process.exit(9);
fs.writeFileSync(path.join(home, "seen-env"), JSON.stringify(process.env));
const finish = (ok, why) => {
  if (!ok) { console.error("Login failed: " + why); process.exit(1); }
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  if (mode === "unreadable") { fs.mkdirSync(path.join(home, ".claude", ".credentials.json")); process.exit(0); }
  fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "synthetic", refreshToken: "synthetic", expiresAt: Date.now() + 3.6e6, scopes: ["user:inference"] } }));
  console.log("Login successful."); process.exit(0);
};
const link = (redirect) => "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=" + encodeURIComponent(redirect) + "&state=STATEVALUE";
if (mode === "saves-late") process.on("SIGTERM", () => setTimeout(() => finish(true), 100));
const short = mode.startsWith("short");
const printed = mode.startsWith("prints:") ? mode.slice(7) : short ? "https://claude.ai/oauth/authorize?z-synthetic0000" : link("https://platform.claude.com/oauth/code/callback");
const server = http.createServer((request, response) => { response.end("ok"); finish(request.url.includes("code=good"), "Request failed with status code 400"); });
server.listen(0, "localhost", () => {
  if (!["no-browser", "short", "unreadable"].includes(mode) && !mode.startsWith("prints:")) execFile(process.env.BROWSER, [link("http://localhost:" + server.address().port + "/callback")]);
  process.stdout.write("Opening browser to sign in...\\nIf the browser didn't open, visit: " + printed + "\\nPaste code here if prompted > ", () => { if (mode.startsWith("prints:")) process.exit(1); });
});
process.stdin.setEncoding("utf8").on("data", (data) => {
  if (short && data.startsWith("partial")) return void console.error("That doesn't look like the full code. Copy all of it, including the # in the middle.");
  if (short && data.startsWith("refused")) { console.error("Couldn't log in: the code has expired"); process.exit(1); }
  if (data.startsWith("partial")) return void console.error("Invalid code. Please make sure the full code was copied");
  fs.writeFileSync(path.join(home, "typed"), data); finish(data === "good#STATEVALUE\\n", "Invalid code " + data); });
`;

/** As CLI 1.6.3 was seen to behave on plain pipes, with a synthetic link. */
const ANTIGRAVITY = `
const fs = require("node:fs"), path = require("node:path");
const home = process.env.HOME, dir = path.join(home, ".gemini", "antigravity-cli");
const mode = fs.readFileSync(path.join(home, "mode"), "utf8"), args = process.argv.slice(2).join(" ");
fs.writeFileSync(path.join(home, "ran"), args);
const unified = args === "login --no-browser";
if (!unified && args !== "acp --login") process.exit(9);
const back = mode === "elsewhere" ? "https://login.example.test/oauth-callback" : "https://antigravity.google/oauth-callback";
console.log("Open this link in a browser to log in with Google:\\n\\n  https://accounts.google.com/o/oauth2/auth?access_type=offline&redirect_uri=" + encodeURIComponent(back) + "&state=STATEVALUE\\n");
if (mode === "elsewhere") process.exit(1);
process.stdout.write("Then paste the authorization code, or the full URL of the page you land on, and press Enter:\\n");
process.stdin.setEncoding("utf8").once("data", (data) => {
  fs.writeFileSync(path.join(home, "typed"), data);
  if (data !== "4/good-code\\n") { console.error('couldn\\'t log in: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."'); process.exit(1); }
  if (mode !== "no-credential") { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "antigravity-oauth-token" + (unified ? "-unified" : "")), "{}"); }
  process.exit(0);
});
`;
const PROGRAM = { codex_cli: CODEX, claude_code: CLAUDE, acp_antigravity_acp: ANTIGRAVITY };

const STATE = {
  acp_antigravity_acp: { env: {}, home_subdir: ".gemini/antigravity-cli", credential_file: "antigravity-oauth-token" },
  codex_cli: { env: {}, home_subdir: ".codex", credential_file: "auth.json" },
  claude_code: { env: {}, home_subdir: ".claude", credential_file: ".credentials.json" },
};
type RuntimeKey = keyof typeof STATE;

let configDir: string;
beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "rainver-guided-"));
  process.env.RAINVER_HOST_CONFIG_DIR = configDir;
  process.env.OPENAI_API_KEY = "sk-machine-openai";
  process.env.ANTHROPIC_API_KEY = "sk-machine-anthropic";
});
afterEach(async () => {
  for (const key of ["RAINVER_HOST_CONFIG_DIR", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) delete process.env[key];
  __setGuidedLoginTimingsForTests(null);
  await rm(configDir, { recursive: true, force: true });
});

async function waitFor(check: () => boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function open(runtimeKey: RuntimeKey, mode: string, flow: "device_code" | "browser" = "device_code") {
  const dir = join(toolsDir(), runtimeKey, "1");
  const home = managedToolHome(runtimeKey);
  await mkdir(dir, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "mode"), mode);
  const cli = join(dir, "cli");
  await writeFile(cli, `#!${process.execPath}\n${PROGRAM[runtimeKey]}`);
  await chmod(cli, 0o755);
  if (mode === "missing") await rm(cli);
  const antigravity = runtimeKey === "acp_antigravity_acp";
  const login = antigravity ? null : {
    ...(runtimeKey === "codex_cli"
      ? { command: ["codex", "login", "--device-auth"], managed_command: ["{tree}/cli", "login", "--device-auth"] }
      : { command: ["claude", "/login"], managed_command: ["{tree}/cli", "/login"] }),
    managed_verification_command: ["{tree}/cli", "--version"],
  };
  await writeFile(join(dir, "manifest.json"), JSON.stringify({
    runtime_key: runtimeKey, version: "1", command: cli, args: antigravity ? ["acp"] : [], env: {}, home, login_command: null, login, installed_at: "",
  }));
  const frames: HostDaemonFrame[] = [];
  const logs: string[] = [];
  const session = openLoginSession({
    session_id: `s-${mode}`, runtime_key: runtimeKey, installation: "managed:1", login, state: STATE[runtimeKey],
    login_action: "guided", guided_flow: flow,
  }, (frame) => frames.push(frame), (line) => logs.push(line));
  const prompts = () => frames.flatMap((frame) => frame.type === "login_prompt" ? [frame.prompt] : []);
  const exit = () => frames.find((frame) => frame.type === "login_exit");
  return { session, frames, logs, home, prompts, exit, async ended() { await waitFor(() => exit() !== undefined); return exit(); } };
}

describe("Codex guided login", () => {
  it("shows the official page and device code, then confirms the copy is signed in", async () => {
    const login = await open("codex_cli", "ok");
    expect(await login.ended()).toMatchObject({ outcome: "completed", logged_in: true, exit_code: 0 });
    expect(login.prompts()).toEqual([{ kind: "device_code", url: "https://auth.openai.com/codex/device", user_code: "WXYZ-12345" }]);
    // An API key of this machine never reaches its vendor's login program.
    const env = JSON.parse(await readFile(join(login.home, "seen-env"), "utf8")) as Record<string, string>;
    expect("OPENAI_API_KEY" in env).toBe(false);
    expect(env.HOME).toBe(login.home);
    // Nothing a person or the vendor exchanged reaches the Host log.
    expect(login.logs.join("\n")).not.toMatch(/WXYZ|https?:/);
    await expect(withRuntimeKeyDrained("codex_cli", 0, async () => "free")).resolves.toBe("free");
  });

  it("starts the browser flow only when the person asked for it", async () => {
    const asked = await open("codex_cli", "waits", "browser");
    await waitFor(() => asked.prompts().length > 0);
    expect(asked.prompts()[0]).toMatchObject({ kind: "authorize", url: null, accepts_code: false, loopback_port: 1455 });
    asked.session.close();
    await asked.ended();

    // A version without device codes: its other way helps only a browser on this Host, which nobody has said they have.
    await rm(join(asked.home, "requests"));
    const unasked = await open("codex_cli", "browser-only");
    expect(await unasked.ended()).toMatchObject({ outcome: "unsupported" });
    expect(unasked.prompts()).toEqual([]);
    expect(await readFile(join(unasked.home, "requests"), "utf8")).not.toContain('"chatgpt"');
  });

  /** One browser-flow attempt whose program listens on `listen` and names `named`; `at` is an address on it. */
  async function waitingForReturn(listen: string, named: string, mood = "ok") {
    const login = await open("codex_cli", `callback:${JSON.stringify([listen, named, mood])}`, "browser");
    await waitFor(() => login.prompts().length > 0);
    const prompt = login.prompts()[0]!;
    if (prompt.kind !== "authorize") throw new Error("unexpected prompt");
    const at = (query = "code=SECRET&state=S", host = named, port = prompt.loopback_port, path = "/auth/callback") => `http://${host}:${port}${path}?${query}`;
    const problems = () => login.prompts().flatMap((shown) => shown.kind === "authorize" && shown.problem ? [shown.problem] : []);
    const reached = () => readFile(join(login.home, "reached"), "utf8").then((text) => text.trim().split("\n"), () => [] as string[]);
    /** No address, code or state outside the vendor's own link the prompt is there to show. */
    const quiet = () => expect(`${login.logs.join("\n")}${JSON.stringify(login.frames.map((frame) => ({ ...frame, session_id: "" }))).replaceAll(prompt.loopback_url!, "")}`).not.toMatch(/SECRET|https?:|State mismatch/);
    return { ...login, at, problems, reached, quiet };
  }

  it.each([
    ["127.0.0.1", "127.0.0.1"], ["::1", "[::1]"], ["localhost", "localhost"],
  ])("delivers the return address to the %s the authorization named, through its own redirect", async (listen, named) => {
    const login = await waitingForReturn(listen, named);
    login.session.callback!(login.at());
    expect(await login.ended()).toMatchObject({ outcome: "completed", logged_in: true });
    expect(await login.reached()).toEqual(["/auth/callback?code=SECRET&state=S", "/success?id=1"]);
    login.quiet();
  });

  it("refuses an address that is not this authorization's, says so, and still takes the right one", async () => {
    const login = await waitingForReturn("127.0.0.1", "127.0.0.1");
    const wrong = [
      login.at(undefined, "localhost"), login.at(undefined, "[::1]"), login.at(undefined, "192.0.2.1"), login.at(undefined, undefined, 9),
      login.at(undefined, undefined, undefined, "/cancel"), login.at("code=SECRET&state=OTHER"), login.at("code=SECRET"), login.at("state=S"),
      login.at().replace("http:", "https:"), login.at().replace("http://", "http://x@"), "SECRET",
    ];
    for (const url of wrong) login.session.callback!(url);
    expect(login.problems()).toEqual(wrong.map(() => "address_mismatch"));
    expect(await login.reached()).toEqual([]);
    login.session.callback!(login.at());
    expect(await login.ended()).toMatchObject({ outcome: "completed" });
    login.quiet();
  });

  it.each([["refuses-once", "address_refused"], ["drops-once", "address_unreachable"]])("recovers when the program %s the address", async (mood, problem) => {
    const login = await waitingForReturn("127.0.0.1", "127.0.0.1", mood);
    login.session.callback!(login.at());
    await waitFor(() => login.problems().length > 0);
    expect(login.problems()).toEqual([problem]);
    expect(login.exit()).toBeUndefined();
    login.session.callback!(login.at());
    expect(await login.ended()).toMatchObject({ outcome: "completed", logged_in: true });
    login.quiet();
  });

  it("does not follow the program's redirect off its own address, and ends when nothing more comes", async () => {
    let strayed = 0;
    const other = createServer((_request, response) => { strayed += 1; response.end(); });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    try {
      const address = other.address();
      if (!address || typeof address === "string") throw new Error("unexpected");
      __setGuidedLoginTimingsForTests({ answer: 300 });
      for (const mood of [`http://127.0.0.1:${address.port}/`, "quiet", "hangs"]) {
        const login = await waitingForReturn("127.0.0.1", "127.0.0.1", mood);
        login.session.callback!(login.at());
        expect(await login.ended(), mood).toMatchObject({ outcome: "failed", logged_in: null });
        login.quiet();
      }
      expect(strayed).toBe(0);
    } finally {
      other.close();
    }
  });

  it("offers no link that returns anywhere but this machine", async () => {
    const login = await open("codex_cli", "elsewhere", "browser");
    expect(await login.ended()).toMatchObject({ outcome: "unavailable" });
    expect(login.prompts()).toEqual([]);
  });

  it.each([
    ["denied", { outcome: "denied", logged_in: null }],
    ["expired", { outcome: "timed_out", logged_in: null }],
    ["old", { outcome: "unsupported", logged_in: null }],
    ["no-app-server", { outcome: "unsupported", logged_in: null }],
    ["unreachable", { outcome: "unavailable", logged_in: null }],
    ["foreign", { outcome: "unavailable", logged_in: null }],
    ["no-credential", { outcome: "not_verified", logged_in: false }],
    // The program finished, and the Host cannot tell: unknown, never signed out.
    ["unreadable", { outcome: "not_verified", logged_in: null }],
    ["account-unsaid", { outcome: "completed", logged_in: true }],
    // It did not run at all, which says nothing about the version.
    ["crashes", { outcome: "unavailable", logged_in: null }],
    ["missing", { outcome: "unavailable", logged_in: null }],
  ])("reports %s as its own outcome", async (mode, expected) => {
    const login = await open("codex_cli", mode);
    const exit = await login.ended();
    expect(exit).toMatchObject(expected);
    expect(JSON.stringify(exit)).not.toMatch(/https?:|secret=/);
    if (mode === "foreign") expect(login.prompts()).toEqual([]);
  });

  it("cancels, times out, and can be started again", async () => {
    const cancelled = await open("codex_cli", "waits");
    await waitFor(() => cancelled.prompts().length > 0);
    await expect(withRuntimeKeyDrained("codex_cli", 0, async () => "free")).rejects.toThrow(/still using codex_cli/);
    cancelled.session.close();
    expect(await cancelled.ended()).toMatchObject({ outcome: "cancelled" });

    __setGuidedLoginTimingsForTests({ session: 400 });
    expect(await (await open("codex_cli", "waits")).ended()).toMatchObject({ outcome: "timed_out" });
    __setGuidedLoginTimingsForTests({ start: 300 });
    expect(await (await open("codex_cli", "silent")).ended()).toMatchObject({ outcome: "unavailable" });

    __setGuidedLoginTimingsForTests(null);
    const again = await open("codex_cli", "ok");
    expect(await again.ended()).toMatchObject({ outcome: "completed", logged_in: true });
    expect(again.frames.filter((frame) => frame.type === "login_exit")).toHaveLength(1);
  });
});

it.each(["codex_cli", "claude_code"] as const)("reports what the Host finds after a cancel, once the %s program has stopped", async (runtimeKey) => {
  const login = await open(runtimeKey, "saves-late");
  await waitFor(() => login.prompts().length > 0);
  login.session.close();
  // Still running: the copy stays held and nothing is claimed about it yet.
  expect(login.exit()).toBeUndefined();
  await expect(withRuntimeKeyDrained(runtimeKey, 0, async () => "free")).rejects.toThrow(/still using/);
  expect(await login.ended()).toMatchObject({ outcome: "cancelled", logged_in: true });
  await expect(withRuntimeKeyDrained(runtimeKey, 0, async () => "free")).resolves.toBe("free");
});

describe("Claude Code guided login", () => {
  it("takes the code from the short link newer versions print, and says when it was not whole", async () => {
    const login = await open("claude_code", "short");
    await waitFor(() => login.prompts().length > 0);
    const page = { kind: "authorize", url: "https://claude.ai/oauth/authorize?z-synthetic0000", accepts_code: true, loopback_url: null, loopback_port: null };
    expect(login.prompts()).toEqual([page]);
    login.session.write("partial-code");
    await waitFor(() => login.prompts().length > 1);
    expect(login.prompts()[1]).toEqual({ ...page, problem: "code_invalid" });
    login.session.write("good#STATEVALUE");
    expect(await login.ended()).toMatchObject({ outcome: "completed", logged_in: true });
  });

  it("offers the short link beside the one that returns to this Host, and passes on why a code was refused", async () => {
    const login = await open("claude_code", "short-local");
    await waitFor(() => login.prompts().some((prompt) => prompt.kind === "authorize" && prompt.url !== null && prompt.loopback_url !== null));
    login.session.write("refused-code");
    expect(await login.ended()).toMatchObject({ outcome: "timed_out", detail: "Couldn't log in: the code has expired" });
  });

  it.each([
    "https://claude.ai.evil.test/oauth/authorize?z-synthetic0000",
    "http://claude.ai/oauth/authorize?z-synthetic0000",
    "https://claude.ai/oauth/authorize",
    "https://claude.ai/settings?z-synthetic0000",
    `https://claude.com/cai/oauth/authorize?redirect_uri=${encodeURIComponent("https://evil.test/oauth/code/callback")}`,
    `https://claude.com/cai/oauth/authorize?redirect_uri=${encodeURIComponent("https://platform.claude.com/elsewhere")}`,
    "https://claude.com/cai/oauth/authorize?redirect_uri=",
  ])("does not offer %s", async (url) => {
    // The program prints it and exits; had the link been taken, this would end as "failed".
    const login = await open("claude_code", `prints:${url}`);
    expect(await login.ended()).toMatchObject({ outcome: "unavailable" });
    expect(login.prompts()).toEqual([]);
  });

  it("never hands an address to the program as a code", async () => {
    const login = await open("claude_code", "ok");
    await waitFor(() => login.prompts().some((prompt) => prompt.kind === "authorize" && prompt.loopback_port !== null && prompt.url !== null));
    const prompt = login.prompts().at(-1)!;
    if (prompt.kind !== "authorize") throw new Error("unexpected prompt");
    const before = login.prompts().length;
    for (const address of ["https://platform.claude.com/oauth/code/callback?code=good&state=STATEVALUE", `localhost:${prompt.loopback_port}/callback?code=good`, `http://localhost:${prompt.loopback_port}/callback?code=good&state=OTHER`]) login.session.write(address);
    expect(login.prompts().slice(before)).toEqual([1, 2, 3].map(() => expect.objectContaining({ problem: "address_mismatch" })));
    login.session.write(`http://localhost:${prompt.loopback_port}/callback?code=good&state=STATEVALUE`);
    expect(await login.ended()).toMatchObject({ outcome: "completed", logged_in: true });
    expect(existsSync(join(login.home, "typed"))).toBe(false);
  });

  it.each([
    ["help-hangs", "unavailable"], ["help-fails", "unavailable"], ["missing", "unavailable"], ["help-unknown", "unsupported"],
  ])("tells a program that %s from one without this login", async (mode, outcome) => {
    __setGuidedLoginTimingsForTests({ support: 1_000 });
    const login = await open("claude_code", mode);
    expect(await login.ended()).toMatchObject({ outcome, logged_in: null });
    expect(existsSync(join(login.home, "ran"))).toBe(false);
  });

  it("keeps a login the Host cannot read as unknown", async () => {
    const login = await open("claude_code", "unreadable");
    await waitFor(() => login.prompts().length > 0);
    login.session.write("good#STATEVALUE");
    expect(await login.ended()).toMatchObject({ outcome: "not_verified", logged_in: null });
  });

  it("completes without typing when the browser runs on this Host", async () => {
    const login = await open("claude_code", "ok");
    await waitFor(() => login.prompts().length > 0);
    const prompt = login.prompts()[0]!;
    expect(prompt).toMatchObject({ kind: "authorize", accepts_code: true });
    if (prompt.kind !== "authorize") throw new Error("unexpected prompt");
    // What the person's browser does after authorizing on this machine.
    await fetch(`http://localhost:${prompt.loopback_port}/callback?code=good`);
    expect(await login.ended()).toMatchObject({ outcome: "completed", logged_in: true });
    expect(existsSync(join(login.home, "typed"))).toBe(false);
    expect("ANTHROPIC_API_KEY" in (JSON.parse(await readFile(join(login.home, "seen-env"), "utf8")) as object)).toBe(false);
  });

  it("takes the code once from a browser elsewhere and never logs it", async () => {
    const login = await open("claude_code", "no-browser");
    await waitFor(() => login.prompts().length > 0);
    expect(login.prompts()[0]).toMatchObject({ loopback_url: null, accepts_code: true });
    login.session.write("not a code\n");
    login.session.write("partial-code");
    await waitFor(() => login.prompts().length > 2);
    expect(login.prompts().slice(1)).toEqual([1, 2].map(() => expect.objectContaining({ accepts_code: true, problem: "code_invalid" })));
    login.session.write("good#STATEVALUE");
    expect(await login.ended()).toMatchObject({ outcome: "completed", logged_in: true });
    expect(await readFile(join(login.home, "typed"), "utf8")).toBe("good#STATEVALUE\n");
    expect(`${login.logs.join("\n")}${JSON.stringify(login.frames.filter((frame) => frame.type !== "login_prompt"))}`).not.toMatch(/STATEVALUE|https?:/);
  });

  it("delivers a pasted loopback address only to the port this login announced", async () => {
    let reached = 0;
    const other = createServer((_request, response) => { reached += 1; response.end(); });
    await new Promise<void>((resolve) => other.listen(0, "localhost", resolve));
    try {
      const login = await open("claude_code", "ok");
      await waitFor(() => login.prompts().some((prompt) => prompt.kind === "authorize" && prompt.loopback_port !== null));
      const prompt = login.prompts().at(-1)!;
      const address = other.address();
      if (prompt.kind !== "authorize" || !address || typeof address === "string") throw new Error("unexpected");
      login.session.callback!(`http://localhost:${address.port}/callback?code=good&state=STATEVALUE`);
      login.session.callback!(`http://localhost:${prompt.loopback_port}/callback?code=good&state=STATEVALUE`);
      expect(await login.ended()).toMatchObject({ outcome: "completed" });
      expect(reached).toBe(0);
    } finally {
      other.close();
    }
  });

  it("reports a refused code without repeating it, and cleans up its scratch directory", async () => {
    const scratch = () => readdirSync(tmpdir()).filter((name) => name.startsWith("rainver-login-")).length;
    const before = scratch();
    const login = await open("claude_code", "no-browser");
    await waitFor(() => login.prompts().length > 0);
    login.session.write("wrong-code-that-is-long-enough#STATEVALUE");
    const exit = await login.ended();
    expect(exit).toMatchObject({ outcome: "failed", logged_in: null });
    expect(JSON.stringify(exit)).not.toContain("wrong-code");
    await waitFor(() => scratch() <= before);
  });

  it("never runs a version without `auth login`: the words would be a billable prompt", async () => {
    const login = await open("claude_code", "old");
    expect(await login.ended()).toMatchObject({ outcome: "unsupported" });
    expect(existsSync(join(login.home, "ran"))).toBe(false);
  });
});

describe("Antigravity", () => {
  const RETURN = "https://antigravity.google/oauth-callback";

  it.each([
    ["the code", "4/good-code"],
    ["the whole address of the page that shows it", `${RETURN}?state=STATEVALUE&code=4%2Fgood-code&scope=x`],
  ])("signs in from any browser with %s", async (_label, answer) => {
    const login = await open("acp_antigravity_acp", "ok");
    await waitFor(() => login.prompts().length > 0);
    expect(login.prompts()[0]).toMatchObject({ kind: "authorize", accepts_code: true, loopback_url: null, url: expect.stringMatching(/^https:\/\/accounts\.google\.com\//) });
    login.session.write(answer);
    expect(await login.ended()).toMatchObject({ outcome: "completed", logged_in: true, exit_code: 0 });
    expect(await readFile(join(login.home, "typed"), "utf8")).toBe("4/good-code\n");
    expect(await readFile(join(login.home, "ran"), "utf8")).toBe("acp --login");
    expect(`${login.logs.join("\n")}${JSON.stringify(login.frames.filter((frame) => frame.type !== "login_prompt"))}`).not.toMatch(/STATEVALUE|good-code|https?:/);
  });

  it("never passes another address on as a code, and still takes the right one after it", async () => {
    const login = await open("acp_antigravity_acp", "ok");
    await waitFor(() => login.prompts().length > 0);
    for (const wrong of [`${RETURN}?state=OTHER&code=4%2Fgood-code`, "https://login.example.test/oauth-callback?state=STATEVALUE&code=4%2Fgood-code", `${RETURN}?state=STATEVALUE`]) login.session.write(wrong);
    login.session.write("two words");
    await waitFor(() => login.prompts().length > 4);
    expect(login.prompts().slice(1).map((prompt) => prompt.kind === "authorize" && prompt.problem)).toEqual(["address_mismatch", "address_mismatch", "address_mismatch", "code_invalid"]);
    expect(existsSync(join(login.home, "typed"))).toBe(false);
    login.session.write("4/good-code");
    expect(await login.ended()).toMatchObject({ outcome: "completed" });
  });

  it("uses the command the CLI accepts while its newer kind of session is active", async () => {
    const session = join(managedToolHome("acp_antigravity_acp"), ".gemini", "antigravity-cli");
    await mkdir(session, { recursive: true });
    await writeFile(join(session, "antigravity-oauth-token-unified-session"), "");
    const login = await open("acp_antigravity_acp", "ok");
    await waitFor(() => login.prompts().length > 0);
    login.session.write("4/good-code");
    expect(await login.ended()).toMatchObject({ outcome: "completed" });
    expect(await readFile(join(login.home, "ran"), "utf8")).toBe("login --no-browser");
  });

  it.each([
    ["a code Google refuses", "ok", "4/wrong-code", { outcome: "failed", logged_in: null }],
    ["a success that left no login", "no-credential", "4/good-code", { outcome: "not_verified", logged_in: false }],
    ["a link that ends anywhere else", "elsewhere", null, { outcome: "unavailable" }],
  ])("does not claim a login after %s", async (_label, mode, code, end) => {
    const login = await open("acp_antigravity_acp", mode);
    if (code) { await waitFor(() => login.prompts().length > 0); login.session.write(code); }
    const exit = await login.ended();
    expect(exit).toMatchObject(end);
    expect(login.prompts()).toHaveLength(code ? 1 : 0);
    expect(JSON.stringify(exit)).not.toMatch(/wrong-code|https?:/);
  });

  it("ends the program when the person leaves", async () => {
    const login = await open("acp_antigravity_acp", "ok");
    await waitFor(() => login.prompts().length > 0);
    login.session.close();
    expect(await login.ended()).toMatchObject({ outcome: "cancelled", logged_in: false });
  });
});

it("keeps links, codes and long tokens out of a failure's text", () => {
  expect(safeLoginDetail("first\nLogin failed: https://claude.com/x?code=1 WXYZ-12345 abcdefghijklmnopqrstuvwxyz0123")).toBe("Login failed: [link] [code] [redacted]");
  expect(safeLoginDetail("")).toBeNull();
});

it("gives a guided login that could not be opened its own reason, and leaves the terminal's end as it was", () => {
  const frame = { session_id: "s", runtime_key: "claude_code", installation: "own", login: null };
  expect(refusedLoginExit({ ...frame, login_action: "guided" }, "claude_code is being upgraded on this host; retry in a moment."))
    .toEqual({ type: "login_exit", session_id: "s", exit_code: -1, logged_in: null, outcome: "unavailable", detail: "claude_code is being upgraded on this host; retry in a moment." });
  expect(refusedLoginExit(frame, "no")).toEqual({ type: "login_exit", session_id: "s", exit_code: -1, logged_in: null });
});
