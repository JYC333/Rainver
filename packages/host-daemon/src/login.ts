import type { HostDaemonFrame, HostServerFrameOf } from "@rainver/protocol";
import { LOGIN_TERMINAL_COLS, LOGIN_TERMINAL_ROWS } from "@rainver/protocol";
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { managedNativeCommand, loggedIn, OWN_INSTALLATION, readToolManifestSync, renderManagedLoginCommand, toolsDir, type ToolLoginSpec, type ToolStateBoundary, renderManagedCommand } from "./tools.js";
import { parseAcpAuthMethods } from "./acpProbe.js";
import { holdRuntimeKey, resolveAcpLaunch, substituteCwd } from "./execution.js";
import { terminalAuthAvailable, ptyArgv } from "./terminalAuth.js";
import { get as httpGet } from "node:http";
import { LOGIN_CALLBACK_URL_MAX_CHARS, parseLoopbackCallbackUrl, supportsGuidedLogin } from "@rainver/protocol";
import { clearVendorCredentialEnv } from "./providerBinding.js";
import { probeVersion } from "./capabilities.js";
import { copyLoginEmbedded } from "./embeddedLogin.js";
import { openGuidedLogin } from "./guidedLogin.js";
import { managedCliEntry } from "./usageProbe.js";

/**
 * An interactive login for one installation of a runtime, run on this
 * machine in a real terminal and mirrored to the control plane frame by
 * frame. Vendor login flows are terminal-sensitive (REPLs, device-code
 * prompts, browser hand-offs), so the command gets a PTY — from `script(1)`,
 * which every Linux and macOS has, rather than a native addon this daemon
 * would have to build on the host.
 *
 * The person types in the browser; the daemon only relays. A managed copy
 * logs in with `HOME` set to its own home, so the state lands in that copy
 * and nowhere else; the machine's own copy logs in as the machine.
 */
/** The wire's `login_open` frame, minus its type tag. */
type LoginOpenFrame = Omit<HostServerFrameOf<"login_open">, "type">;

interface LoginSession {
  write(data: string): void;
  /** Delivers the browser's OAuth redirect to the loopback port this login announced; absent for a terminal login. */
  callback?(url: string): void;
  close(): void;
}

const sessions = new Map<string, LoginSession>();
const terminalSessions = new Set<LoginSession>();

function resolveAuthAgentLaunch(frame: LoginOpenFrame): { command: string; args: string[]; env: Record<string, string>; home: string } {
  if (frame.installation !== OWN_INSTALLATION) {
    const manifest = readToolManifestSync(frame.runtime_key, frame.installation);
    if (!manifest) throw new Error(`This daemon does not have ${frame.runtime_key} ${frame.installation} installed.`);
    const command = frame.runtime_key === "codex_cli" ? "codex-acp" : frame.runtime_key === "claude_code" ? "claude-agent-acp" : manifest.command;
    const args = command === manifest.command ? manifest.args : [];
    return { ...resolveAcpLaunch(command, args, frame.installation, frame.runtime_key), home: manifest.home };
  }
  if (!frame.argv?.length) throw new Error("This ACP authentication flow has no launch command");
  const home = homedir();
  const [rawCommand, ...args] = frame.argv.map((arg) => substituteCwd(arg, home));
  return { ...resolveAcpLaunch(rawCommand!, args, OWN_INSTALLATION, frame.runtime_key), home };
}

function loginAmbient(runtimeKey: string): Record<string, string> {
  return clearVendorCredentialEnv(process.env, runtimeKey);
}

/** What fixed login program to run for one copy. */
export function resolveLoginCommand(frame: LoginOpenFrame): { command: string[]; env: Record<string, string>; home: string; login: ToolLoginSpec | null; state: ToolStateBoundary | null; verification_command?: string[] | null } {
  const ambient = loginAmbient(frame.runtime_key);
  if (frame.auth_method && frame.login_action) throw new Error("Choose either ACP authentication or CLI login");
  if (frame.login_action === "logout") return resolveLogoutCommand(frame, ambient);
  if (frame.login_action === "cli") {
    if (frame.installation === OWN_INSTALLATION) throw new Error("CLI login fallback is only available for managed Agents");
    const manifest = readToolManifestSync(frame.runtime_key, frame.installation);
    if (!manifest) throw new Error(`This daemon does not have ${frame.runtime_key} ${frame.installation} installed.`);
    const entryArgs = manifest.entry_args ?? (manifest.command === process.execPath ? null : []);
    if (!entryArgs) throw new Error("Reinstall this managed Agent before using CLI login");
    return {
      command: [manifest.command, ...entryArgs, "login"],
      env: { ...ambient, ...manifest.env, HOME: manifest.home },
      home: manifest.home,
      login: null,
      state: frame.state ?? null,
    };
  }
  if (frame.auth_method?.type === "terminal") {
    const launch = resolveAuthAgentLaunch(frame);
    return {
      command: [launch.command, ...launch.args, ...frame.auth_method.args],
      env: { ...ambient, ...launch.env, ...frame.auth_method.env, HOME: launch.home },
      home: launch.home,
      login: null,
      state: frame.state ?? null,
    };
  }
  if (frame.installation === OWN_INSTALLATION) {
    const command = frame.login?.command;
    if (!command) throw new Error("This installation does not declare a supported login method");
    return { command, env: sanitizedEnv(frame.login?.env ?? {}, homedir(), frame.runtime_key), home: homedir(), login: frame.login,
      state: frame.state ?? null, verification_command: frame.login?.verification_command };
  }
  const manifest = readToolManifestSync(frame.runtime_key, frame.installation);
  if (!manifest) throw new Error(`This daemon does not have ${frame.runtime_key} ${frame.installation} installed.`);
  // Rendered now rather than trusted from the manifest: the template's
  // placeholders can gain meanings after a copy was installed.
  const tree = join(toolsDir(), manifest.runtime_key, manifest.version);
  const login = frame.login ?? manifest.login;
  const command = managedNativeCommand(manifest, login?.command) ?? renderManagedLoginCommand(tree, login) ?? manifest.login_command;
  if (!command) throw new Error("This installation does not declare a supported login method");
  return { command, env: sanitizedEnv({ ...manifest.env, ...login?.env }, manifest.home, frame.runtime_key), home: manifest.home, login,
    state: frame.state ?? null,
    verification_command: managedNativeCommand(manifest, login?.verification_command) ?? renderManagedCommand(tree, login?.managed_verification_command) };
}

/**
 * The vendor's own logout, from the login spec (`logout_command`, or its
 * managed form in the copy's tree), or — for a registry agent Rainver logs in
 * through its fixed `<entry> login` — the same entry's `logout`. Runs in the
 * same isolated HOME as the login did; it is one more fixed command, never a
 * remotely supplied one.
 */
function resolveLogoutCommand(
  frame: LoginOpenFrame,
  ambient: Record<string, string>,
): { command: string[]; env: Record<string, string>; home: string; login: ToolLoginSpec | null; state: ToolStateBoundary | null } {
  if (frame.installation === OWN_INSTALLATION) {
    const command = frame.login?.logout_command;
    if (!command) throw new Error("This installation does not declare a logout command");
    return { command, env: sanitizedEnv(frame.login?.env ?? {}, homedir(), frame.runtime_key), home: homedir(), login: frame.login, state: frame.state ?? null };
  }
  const manifest = readToolManifestSync(frame.runtime_key, frame.installation);
  if (!manifest) throw new Error(`This daemon does not have ${frame.runtime_key} ${frame.installation} installed.`);
  const login = frame.login ?? manifest.login;
  const tree = join(toolsDir(), manifest.runtime_key, manifest.version);
  const specCommand = managedNativeCommand(manifest, login?.logout_command) ?? renderManagedCommand(tree, login?.managed_logout_command);
  const state = frame.state ?? null;
  if (specCommand) {
    return { command: specCommand, env: sanitizedEnv({ ...manifest.env, ...login?.env }, manifest.home, frame.runtime_key), home: manifest.home, login, state };
  }
  if (login) throw new Error("This installation does not declare a logout command");
  const entryArgs = manifest.entry_args ?? (manifest.command === process.execPath ? null : []);
  if (!entryArgs) throw new Error("Reinstall this managed Agent before using CLI logout");
  return {
    command: [manifest.command, ...entryArgs, "logout"],
    env: { ...ambient, ...manifest.env, HOME: manifest.home },
    home: manifest.home,
    login: null,
    state,
  };
}

function sanitizedEnv(extra: Record<string, string>, home: string, runtimeKey: string): Record<string, string> {
  return { ...clearVendorCredentialEnv({ ...process.env, ...extra }, runtimeKey), HOME: home };
}

function acpErrorText(value: unknown): string {
  if (value && typeof value === "object" && "message" in value && typeof value.message === "string") {
    return value.message.slice(0, 1000);
  }
  return "Agent returned an error";
}

/**
 * How long an Agent Auth login keeps waiting after the browser that opened it
 * has gone. A protocol-driven login often turns on a browser round trip the
 * person completes elsewhere — Antigravity prints a Google OAuth URL and
 * waits for the redirect to a loopback port of this process — and closing
 * the Rainver page meanwhile used to kill the process, so the redirect
 * found nothing listening. Nothing is typed into this session, so leaving
 * it running costs no terminal; the bound matches what such a flow allows
 * itself (Antigravity: 300s) and keeps an abandoned login from lingering.
 */
const AGENT_AUTH_DETACHED_GRACE_MS = 5 * 60 * 1000;
let agentAuthDetachedGraceMs = AGENT_AUTH_DETACHED_GRACE_MS;

/** Exported for tests: how long a detached Agent Auth login may go on. */
export function __setAgentAuthDetachedGraceMsForTests(ms: number | null): void {
  agentAuthDetachedGraceMs = ms ?? AGENT_AUTH_DETACHED_GRACE_MS;
}

/** The loopback port an OAuth authorization URL's `redirect_uri` points at, or null when it points elsewhere. */
export function loopbackRedirectPort(authorizeUrl: string): number | null {
  let redirect: string | null;
  try {
    redirect = new URL(authorizeUrl).searchParams.get("redirect_uri");
  } catch {
    return null;
  }
  if (!redirect) return null;
  let url: URL;
  try {
    url = new URL(redirect);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return null;
  const port = Number(url.port || "80");
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

/** ACP Agent Auth: initialize a fresh copy, verify the method, then authenticate by id. */
function openAgentAuthSession(
  frame: LoginOpenFrame,
  send: (frame: HostDaemonFrame) => void,
  log: (line: string) => void,
): LoginSession {
  const launch = resolveAuthAgentLaunch(frame);
  const method = frame.auth_method!;
  const child = spawn(launch.command, launch.args, {
    cwd: launch.home,
    stdio: ["pipe", "pipe", "pipe"],
    env: sanitizedEnv(launch.env, launch.home, frame.runtime_key),
  });
  log(`ACP authenticate ${frame.runtime_key} ${frame.installation}: ${method.id}`);
  // Held until this session ends, as the terminal login holds it: a managed
  // copy's replacement waits for an Agent Auth running from its directory.
  const releaseLogin = holdRuntimeKey(frame.runtime_key);
  let buffer = "";
  let exited = false;
  let waitingTimer: ReturnType<typeof setTimeout> | null = null;
  let detachTimer: ReturnType<typeof setTimeout> | null = null;
  // The loopback port the Agent's own OAuth flow listens on, read from the
  // authorization URL it prints (`redirect_uri=http://127.0.0.1:<port>/`).
  // A browser on another device cannot reach it; the person pastes where
  // that browser landed and `callback` makes the request from here.
  let callbackPort: number | null = null;
  let stderrTail = "";
  const announceCallback = (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-16_384);
    if (callbackPort !== null) return;
    for (const match of stderrTail.matchAll(/https?:\/\/[^\s'"<>]+/g)) {
      const port = loopbackRedirectPort(match[0]);
      if (port === null) continue;
      callbackPort = port;
      send({ type: "login_callback_wanted", session_id: frame.session_id, port, authorize_url: match[0].slice(0, LOGIN_CALLBACK_URL_MAX_CHARS) });
      return;
    }
  };
  const finish = (code: number, loggedInState: boolean) => {
    if (exited) return;
    exited = true;
    releaseLogin();
    if (waitingTimer) clearTimeout(waitingTimer);
    if (detachTimer) clearTimeout(detachTimer);
    sessions.delete(frame.session_id);
    try { child.kill(); } catch { /* already gone */ }
    send({ type: "login_exit", session_id: frame.session_id, exit_code: code, logged_in: loggedInState });
  };
  const write = (message: Record<string, unknown>) => child.stdin?.write(`${JSON.stringify(message)}\n`);
  // EPIPE from a write as the agent exits arrives on the stream; the close
  // that follows is the report.
  child.stdin?.on("error", () => { /* reported by close */ });
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    let at = buffer.indexOf("\n");
    while (at !== -1) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      at = buffer.indexOf("\n");
      if (!line.trim()) continue;
      let message: Record<string, unknown>;
      try { message = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (message.id === 1) {
        if (message.error) {
          send({ type: "login_output", session_id: frame.session_id, data: `ACP initialize failed: ${acpErrorText(message.error)}\n` });
          finish(1, false);
          continue;
        }
        const advertised = parseAcpAuthMethods((message.result as Record<string, unknown> | undefined)?.authMethods);
        if (!advertised.some((candidate) => candidate.id === method.id && candidate.type === "agent")) {
          send({ type: "login_output", session_id: frame.session_id, data: `Authentication method '${method.id}' is no longer advertised.\n` });
          finish(1, false);
          continue;
        }
        send({ type: "login_output", session_id: frame.session_id, data: `Starting ${method.name}…\n` });
        write({ jsonrpc: "2.0", id: 2, method: "authenticate", params: { methodId: method.id } });
        waitingTimer = setTimeout(() => {
          send({
            type: "login_output",
            session_id: frame.session_id,
            data: "Still waiting for the Agent. It may require its own CLI login first; close this session and choose CLI login.\n",
          });
        }, 5_000);
        waitingTimer.unref?.();
        continue;
      }
      if (message.id === 2) {
        if (message.error) {
          send({ type: "login_output", session_id: frame.session_id, data: `Authentication failed: ${acpErrorText(message.error)}\n` });
          finish(1, false);
        } else {
          send({ type: "login_output", session_id: frame.session_id, data: "Authentication completed.\n" });
          finish(0, true);
        }
      }
    }
  });
  child.stderr?.on("data", (chunk: string) => {
    send({ type: "login_output", session_id: frame.session_id, data: chunk });
    announceCallback(chunk);
  });
  child.on("error", (error) => {
    send({ type: "login_output", session_id: frame.session_id, data: `${error.message}\n` });
    finish(1, false);
  });
  child.on("close", (code) => { if (!exited) finish(code ?? 1, false); });
  write({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        ...(terminalAuthAvailable() ? { auth: { terminal: true } } : {}),
      },
      clientInfo: { name: "rainver-host", version: "1" },
    },
  });
  const session: LoginSession = {
    write() { /* Agent Auth is protocol-driven; there is no terminal stdin. */ },
    callback(url) {
      if (exited) return;
      const parsed = callbackPort === null ? null : parseLoopbackCallbackUrl(url, callbackPort);
      if (!parsed) {
        send({ type: "login_output", session_id: frame.session_id, data: "\r\n[rainver] That is not the address this login is waiting for; paste the full http://127.0.0.1:… address the browser landed on.\r\n" });
        return;
      }
      // One plain request to the port the login announced, the path and
      // query exactly as the browser would have sent them. Nothing is
      // logged from it: the query carries the one-time authorization code.
      send({ type: "login_output", session_id: frame.session_id, data: "\r\n[rainver] Delivering the browser's redirect to the login on this host…\r\n" });
      const request = httpGet({ host: "127.0.0.1", port: callbackPort!, path: parsed.path, timeout: 15_000 }, (response) => {
        response.resume();
        send({ type: "login_output", session_id: frame.session_id, data: `[rainver] Redirect delivered (HTTP ${response.statusCode ?? "?"}); waiting for the login to finish.\r\n` });
      });
      request.on("timeout", () => request.destroy(new Error("timed out")));
      request.on("error", (error) => {
        send({ type: "login_output", session_id: frame.session_id, data: `[rainver] The login on this host did not take the redirect: ${error.message}. It may have ended; start the login again.\r\n` });
      });
    },
    close() {
      // The page that opened this is gone; the login it started may still be
      // in a browser. Let it finish within the grace, then give up.
      if (exited || detachTimer) return;
      if (agentAuthDetachedGraceMs <= 0) {
        try { child.kill("SIGTERM"); } catch { /* already gone */ }
        return;
      }
      log(`ACP authenticate ${frame.runtime_key} ${frame.installation}: client left; waiting up to ${Math.round(agentAuthDetachedGraceMs / 1000)}s for the login to complete`);
      detachTimer = setTimeout(() => {
        detachTimer = null;
        try { child.kill("SIGTERM"); } catch { /* already gone */ }
      }, agentAuthDetachedGraceMs);
      detachTimer.unref?.();
    },
  };
  return session;
}

/**
 * What a login session accepts from the browser. The command behind the PTY
 * is fixed by the adapter spec and stdin reaches only it, so this is not an
 * authorization boundary; it bounds what a keyboard can plausibly produce
 * so a misbehaving client cannot turn the channel into a firehose.
 */
export const LOGIN_INPUT_SESSION_MAX_CHARS = 256 * 1024;
export const LOGIN_INPUT_BURST_CHARS = 32 * 1024;
const LOGIN_INPUT_CHARS_PER_SECOND = 8 * 1024;

interface LoginInputRefusal {
  reason: string;
  /** Too fast: the frame is dropped and the session goes on. Over the lifetime budget: the session ends. */
  fatal: boolean;
}

/**
 * Token bucket plus a per-session total; returns why a frame is refused, or
 * null to admit it. A single frame's size is bounded by the wire schema
 * (`LOGIN_INPUT_MAX_CHARS`) before any frame reaches this.
 */
export function createLoginInputGovernor(now: () => number = Date.now): (data: string) => LoginInputRefusal | null {
  let tokens = LOGIN_INPUT_BURST_CHARS;
  let last = now();
  let total = 0;
  return (data) => {
    const at = now();
    // A wall clock can step backwards (NTP after sleep); never let that
    // drain the bucket.
    tokens = Math.min(LOGIN_INPUT_BURST_CHARS, tokens + (Math.max(0, at - last) / 1000) * LOGIN_INPUT_CHARS_PER_SECOND);
    last = at;
    if (data.length > tokens) {
      return { reason: `input arrived faster than ${LOGIN_INPUT_CHARS_PER_SECOND} characters per second; that input was dropped`, fatal: false };
    }
    tokens -= data.length;
    total += data.length;
    if (total > LOGIN_INPUT_SESSION_MAX_CHARS) {
      return { reason: `this session has received more than ${LOGIN_INPUT_SESSION_MAX_CHARS} characters of input`, fatal: true };
    }
    return null;
  };
}

/** Codex or Claude Code sign-in without a terminal; the same copy, HOME and state a terminal login uses. */
function openGuidedSession(
  frame: LoginOpenFrame,
  send: (frame: HostDaemonFrame) => void,
  log: (line: string) => void,
): LoginSession {
  if (!supportsGuidedLogin(frame.runtime_key)) throw new Error("This runtime has no guided login");
  const resolved = resolveLoginCommand(frame);
  const own = frame.installation === OWN_INSTALLATION;
  const entry = own
    ? { command: resolved.command[0]!, args: [] }
    : managedCliEntry({ ...readToolManifestSync(frame.runtime_key, frame.installation)!, login_command: resolved.command, login: resolved.login });
  if (!entry) throw new Error("Reinstall this managed copy before signing in");
  const env = { ...resolved.env, TERM: "dumb" };
  // As for a terminal login: replacing this copy waits until the session ends.
  const releaseLogin = holdRuntimeKey(frame.runtime_key);
  log(`guided login ${frame.runtime_key} ${frame.installation}: started`);
  const opened = openGuidedLogin({
    runtimeKey: frame.runtime_key, flow: frame.guided_flow ?? "device_code", entry, env, home: resolved.home,
    prompt: (prompt) => send({ type: "login_prompt", session_id: frame.session_id, prompt }),
    async verify() {
      if (await loggedIn(frame.runtime_key, resolved.home, resolved.state) !== true) return false;
      const [command, ...args] = resolved.verification_command ?? [];
      return !command || await probeVersion(command, 4000, { args, env, cwd: resolved.home }) ? true : null;
    },
    done({ outcome, loggedIn: state, detail }) {
      releaseLogin();
      terminalSessions.delete(session);
      if (sessions.get(frame.session_id) === session) sessions.delete(frame.session_id);
      log(`guided login ${frame.runtime_key} ${frame.installation}: ${outcome}`);
      send({ type: "login_exit", session_id: frame.session_id, exit_code: outcome === "completed" ? 0 : 1, logged_in: state, outcome, detail });
    },
  });
  // Input is bounded by the wire schema and read at most once, as one code.
  const session: LoginSession = opened;
  sessions.set(frame.session_id, session);
  terminalSessions.add(session);
  return session;
}

export function openLoginSession(
  frame: LoginOpenFrame,
  send: (frame: HostDaemonFrame) => void,
  log: (line: string) => void,
): LoginSession {
  if (frame.auth_method && frame.login_action) throw new Error("Choose either ACP authentication or CLI login");
  sessions.get(frame.session_id)?.close();
  if (frame.auth_method?.type === "agent") {
    const session = openAgentAuthSession(frame, send, log);
    sessions.set(frame.session_id, session);
    return session;
  }
  if (frame.login_action === "guided") return openGuidedSession(frame, send, log);
  if (!terminalAuthAvailable()) throw new Error("Interactive login requires the script(1) terminal utility on this host.");
  const resolved = resolveLoginCommand(frame);
  const pty = ptyArgv(resolved.command);
  const started = performance.now();
  log(`login ${frame.runtime_key} ${frame.installation}: ${resolved.command.join(" ")}`);
  const env: Record<string, string> = { ...resolved.env, TERM: "xterm-256color", COLUMNS: String(LOGIN_TERMINAL_COLS), LINES: String(LOGIN_TERMINAL_ROWS) };
  const child: ChildProcess = spawn(pty.command, pty.args, { env, cwd: resolved.home, stdio: ["pipe", "pipe", "pipe"] });
  // Held until this session ends, so a replacement of this copy waits rather
  // than deleting the directory the login is writing its credential into.
  const releaseLogin = holdRuntimeKey(frame.runtime_key);
  // A write that lands as the program exits fails asynchronously (EPIPE) on
  // stdin's own 'error' event; unhandled, that would take the daemon down.
  child.stdin?.on("error", () => { /* the exit that follows is the report */ });
  let exited = false;
  let closing = false;
  const finish = async (code: number | null, launchFailed = false) => {
    if (exited) return;
    exited = true;
    let exitCode = code ?? -1;
    let loginState: boolean | null = null;
    try {
      if (!launchFailed) {
        if (frame.login_action === "logout" && !resolved.state) {
          loginState = code === 0 ? false : null;
        } else if (frame.auth_method?.type === "terminal" || frame.login_action === "cli") {
          loginState = code === 0;
        } else if (await copyLoginEmbedded(resolved.state, frame.runtime_key, frame.installation, resolved.command[0]!)) {
          send({ type: "login_output", session_id: frame.session_id,
            data: "\r\n[rainver] This CLI version stores accounts together with its own sessions, so isolated Agent sessions cannot use an account added here. Use a Model Provider for Agents.\r\n" });
        } else {
          loginState = await loggedIn(frame.runtime_key, resolved.home, resolved.state);
        }
      }
      if (loginState === true && frame.login_action !== "logout" && resolved.verification_command?.length) {
        const [command, ...args] = resolved.verification_command;
        const version = await probeVersion(command!, 4000, { args, env, cwd: resolved.home });
        if (!version) {
          loginState = null;
          exitCode = 1;
          send({ type: "login_output", session_id: frame.session_id,
            data: "\r\n[rainver] Login credentials are present, but the runtime program is unavailable or failed its version check. Repair the CLI installation on this Host; signing in again will not repair it.\r\n" });
        }
      }
    } finally {
      releaseLogin();
      terminalSessions.delete(session);
      if (sessions.get(frame.session_id) === session) sessions.delete(frame.session_id);
    }
    if (frame.runtime_key === "claude_code") {
      log(`claude_oauth_login ${JSON.stringify({
        installation: frame.installation,
        session_id: frame.session_id,
        action: frame.login_action === "logout" ? "logout" : "login",
        exit_code: exitCode,
        logged_in: loginState,
        launch_failed: launchFailed,
        elapsed_ms: Math.round(performance.now() - started),
      })}`);
    }
    send({
      type: "login_exit",
      session_id: frame.session_id,
      exit_code: exitCode,
      logged_in: loginState,
    });
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => send({ type: "login_output", session_id: frame.session_id, data: chunk }));
  child.stderr?.on("data", (chunk: string) => send({ type: "login_output", session_id: frame.session_id, data: chunk }));
  child.on("error", (error) => {
    send({ type: "login_output", session_id: frame.session_id, data: `${error.message}\n` });
    void finish(-1, true);
  });
  child.on("close", (code) => { void finish(code) });
  const admit = createLoginInputGovernor();
  let lastRefusal: string | null = null;
  const session: LoginSession = {
    write(data) {
      if (closing) return;
      const refused = admit(data);
      if (refused) {
        // Say it once per streak: a held key would otherwise paint the notice
        // as fast as it drops keystrokes.
        if (refused.reason !== lastRefusal) {
          lastRefusal = refused.reason;
          log(`login ${frame.runtime_key} ${frame.installation}: input refused (${refused.reason})${refused.fatal ? "; closing" : ""}`);
          send({ type: "login_output", session_id: frame.session_id, data: `\r\n[rainver] ${refused.reason}${refused.fatal ? "; closing this login session" : ""}.\r\n` });
        }
        if (refused.fatal) session.close();
        return;
      }
      lastRefusal = null;
      try { child.stdin?.write(data); } catch { /* the process is gone; exit follows */ }
    },
    close() {
      if (closing) return;
      closing = true;
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
      setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, 3000).unref?.();
    },
  };
  sessions.set(frame.session_id, session);
  terminalSessions.add(session);
  return session;
}

export function closeTerminalLoginSessions(): void {
  for (const session of terminalSessions) session.close();
}

export function loginSession(sessionId: string): LoginSession | undefined {
  return sessions.get(sessionId);
}
