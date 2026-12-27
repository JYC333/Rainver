import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  codeOfReturnPage, endsOnCodePage, isOfficialLoginUrl, looksLikeLoginAddress, loopbackLoginOf, loopbackReturnPath, normalizeLoginCode,
  type GuidedLoginFlow, type GuidedLoginOutcome, type GuidedLoginProblem, type GuidedLoginPrompt, type LoopbackLogin,
} from "@rainver/protocol";
import { ANTIGRAVITY_RUNTIME } from "./antigravityLogin.js";
import { sanitizeFailure } from "./ambientRedaction.js";
import { settleProcessGroup } from "./processGroup.js";

/**
 * Codex, Claude Code and Antigravity sign-in without a terminal.
 *
 * The vendor's own program does the whole exchange and writes its credential
 * where it always does; this module reads only its progress. Codex speaks
 * `account/login/start` on its app-server. Claude Code's `auth login` prints
 * the page that ends in a code on a plain pipe, and hands its browser the one
 * that ends on a loopback port of this machine; `BROWSER` points at a script
 * that records that second link instead of opening a window here. Antigravity
 * prints a Google link that ends on a page of its own showing a code.
 *
 * Links, codes and program output are never logged. A failure's text crosses
 * only after `safeLoginDetail`.
 */

/** The whole exchange, including the person's part; Codex device codes expire on the same order. */
const SESSION_TIMEOUT_MS = 15 * 60 * 1000;
/** Until the program has something to show. */
const START_TIMEOUT_MS = 45_000;
/** How long Claude Code's first link waits for the second, so the person usually sees both at once. */
const LOOPBACK_LINK_WAIT_MS = 1_500;
/** How long the program may take over the code or address the person brought back, so neither side waits in silence. */
const ANSWER_TIMEOUT_MS = 90_000;
const CALLBACK_TIMEOUT_MS = 15_000;
/** How long Claude Code may take to say whether it has `auth login`. */
const SUPPORT_TIMEOUT_MS = 15_000;
/** After this a stopped program is killed; a little later its end is no longer waited for. */
const KILL_AFTER_MS = 2_000;
const OUTPUT_LIMIT = 64 * 1024;

interface GuidedLoginTimings { session: number; start: number; answer: number; support: number }
const TIMINGS: GuidedLoginTimings = { session: SESSION_TIMEOUT_MS, start: START_TIMEOUT_MS, answer: ANSWER_TIMEOUT_MS, support: SUPPORT_TIMEOUT_MS };
let timings = TIMINGS;
/** Exported for tests. */
export function __setGuidedLoginTimingsForTests(next: Partial<GuidedLoginTimings> | null): void {
  timings = { ...TIMINGS, ...next };
}

export interface GuidedLoginInput {
  runtimeKey: string;
  flow: GuidedLoginFlow;
  /** The vendor CLI itself, before any subcommand; for Antigravity its whole login command. */
  entry: { command: string; args: string[] };
  /** Already stripped of vendor credential variables, with this copy's HOME. */
  env: Record<string, string>;
  home: string;
  prompt(prompt: GuidedLoginPrompt): void;
  /** Re-reads this copy's own login. `finished`: the vendor's program said it succeeded; false after a cancel. */
  verify(finished: boolean): Promise<boolean | null>;
  /** `stopped` resolves once no process of this login is left; it may still be ending when the outcome is known. */
  done(result: { outcome: GuidedLoginOutcome; loggedIn: boolean | null; detail: string | null; stopped?: Promise<void> }): void;
}

export interface GuidedLoginSession {
  write(data: string): void;
  callback(url: string): void;
  close(): void;
}

/** One line a person can act on, without links, one-time codes or this machine's paths. */
export function safeLoginDetail(text: string): string | null {
  const plain = text
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[link]")
    .replace(/[A-Za-z0-9_\-#%+/=.~]{20,}/g, "[redacted]")
    .replace(/\b[A-Z0-9]{4,}-[A-Z0-9]{4,}\b/g, "[code]")
    .split("\n").map((line) => line.trim()).filter(Boolean).at(-1);
  return plain ? sanitizeFailure(plain).slice(0, 300) : null;
}

function failureOutcome(text: string): GuidedLoginOutcome {
  if (/denied|declined|rejected|not authorized|cancell?ed/i.test(text)) return "denied";
  if (/expired|timed? ?out/i.test(text)) return "timed_out";
  return "failed";
}

/** The shared life of one attempt: one end, two deadlines, and a child that never outlives it. */
function createAttempt(input: GuidedLoginInput, child: ChildProcess, cleanup: () => void = () => {}) {
  let ended = false;
  let cancelling = false;
  let prompted = false;
  let answerTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
    } catch { /* already gone */ }
    const hard = setTimeout(() => {
      try {
        if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
      } catch { /* already gone */ }
    }, KILL_AFTER_MS);
    hard.unref?.();
  };
  const exited = new Promise<void>((resolve) => { child.once("close", () => resolve()); child.once("error", () => resolve()); });
  const clearTimers = () => { clearTimeout(startTimer); clearTimeout(sessionTimer); clearTimeout(answerTimer); };
  const finish = (outcome: GuidedLoginOutcome, detail: string | null, loggedIn: boolean | null) => {
    if (ended) return;
    ended = true;
    clearTimers();
    stop();
    cleanup();
    input.done({ outcome, loggedIn, detail, stopped: settleProcessGroup(child, () => {}, { graceMs: KILL_AFTER_MS }) });
  };
  const end = (outcome: GuidedLoginOutcome, detail: string | null = null, loggedIn: boolean | null = null) => {
    if (!cancelling) finish(outcome, detail, loggedIn);
  };
  const startTimer = setTimeout(() => { if (!prompted) end("unavailable", "The official login did not start in time."); }, timings.start);
  const sessionTimer = setTimeout(() => end("timed_out"), timings.session);
  startTimer.unref?.();
  sessionTimer.unref?.();
  // A write landing as the program exits fails on stdin itself; the close that follows is the report.
  child.stdin?.on("error", () => {});
  child.on("error", (error) => end("unavailable", safeLoginDetail(error.message)));
  let verifying = false;
  return {
    get ended() { return ended || cancelling; },
    get verifying() { return verifying; },
    end,
    /**
     * The person left. The program may have stored a login just before, so it is
     * stopped first and the Host then looks. One already being confirmed is
     * reported as what it is.
     */
    async cancel() {
      if (ended || cancelling || verifying) return;
      cancelling = true;
      clearTimers();
      stop();
      await Promise.race([exited, new Promise<void>((resolve) => { setTimeout(resolve, KILL_AFTER_MS + 500).unref?.(); })]);
      finish("cancelled", null, await input.verify(false).catch(() => null));
    },
    prompt(prompt: GuidedLoginPrompt) {
      if (ended || cancelling) return;
      prompted = true;
      input.prompt(prompt);
    },
    /** The person answered; the program now has its own, shorter time to act on it. */
    answered() {
      if (ended || cancelling) return;
      clearTimeout(answerTimer);
      answerTimer = setTimeout(() => { if (!verifying) end("failed", "The official login did not answer in time."); }, timings.answer);
      answerTimer.unref?.();
    },
    /** It turned the answer down and waits for another. */
    reopened() { clearTimeout(answerTimer); },
    /** The vendor says it finished; the Host decides whether this copy is signed in. */
    async verify() {
      if (ended || cancelling || verifying) return;
      verifying = true;
      const loggedIn = await input.verify(true).catch(() => null);
      end(loggedIn === true ? "completed" : "not_verified", null, loggedIn);
    },
  };
}

/**
 * Makes the request the person's browser could not, to the address this
 * authorization named and nowhere else. A redirect is followed only within
 * that address: Codex finishes on its own `/success` page. `settled` hears how
 * the first request went; after it the program has the code, and its own
 * progress is the answer.
 */
function deliverLoopback(login: LoopbackLogin, path: string, settled: (problem: GuidedLoginProblem | null) => void, hops = 3): void {
  let reported = false;
  const report = (problem: GuidedLoginProblem | null) => { if (!reported) { reported = true; settled(problem); } };
  const request = httpGet({ host: login.hostname.replace(/^\[|\]$/g, ""), port: login.port, path, timeout: CALLBACK_TIMEOUT_MS }, (response) => {
    response.resume();
    response.on("error", () => { /* the status was the answer */ });
    const status = response.statusCode ?? 0;
    if (status < 200 || status >= 400) { report("address_refused"); return; }
    report(null);
    if (status < 300 || hops === 0 || !response.headers.location) return;
    let next: URL;
    try { next = new URL(response.headers.location, `http://${login.hostname}:${login.port}${path}`); } catch { return; }
    if (next.protocol !== "http:" || next.hostname !== login.hostname || Number(next.port || "80") !== login.port) return;
    deliverLoopback(login, `${next.pathname}${next.search}`, () => {}, hops - 1);
  });
  request.on("timeout", () => request.destroy(new Error("timed out")));
  request.on("error", () => report("address_unreachable"));
}

/** One address at a time for one attempt, each with an answer the person sees. */
function createReturnAddress(attempt: ReturnType<typeof createAttempt>, show: (problem: GuidedLoginProblem) => void) {
  let delivering = false;
  return (login: LoopbackLogin | null, url: string) => {
    if (attempt.ended || attempt.verifying || delivering) return;
    const path = login && loopbackReturnPath(login, url);
    if (!login || !path) { show("address_mismatch"); return; }
    delivering = true;
    attempt.answered();
    deliverLoopback(login, path, (problem) => {
      // Accepted: the one-time code is spent, so nothing more is delivered.
      if (!problem) return;
      delivering = false;
      if (attempt.ended || attempt.verifying) return;
      attempt.reopened();
      show(problem);
    });
  };
}

// --- Codex -----------------------------------------------------------------

const CODEX_LOGIN_ARGS = ["-s", "read-only", "-a", "never", "app-server"];

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** What a Codex without `app-server` says: the word is unknown, or was taken for a prompt that needs a terminal. */
const CODEX_HAS_NO_APP_SERVER = /unrecognized subcommand|unexpected argument|not a (?:terminal|tty)/i;

function openCodexLogin(input: GuidedLoginInput): GuidedLoginSession {
  const child = spawn(input.entry.command, [...input.entry.args, ...CODEX_LOGIN_ARGS], {
    cwd: input.home, env: input.env, stdio: ["pipe", "pipe", "pipe"], detached: true,
  });
  const attempt = createAttempt(input, child);
  const { flow } = input;
  let loginId: string | null = null;
  let authorizeUrl: string | null = null;
  let loopback: LoopbackLogin | null = null;
  let buffer = "";
  const send = (message: Record<string, unknown>) => child.stdin?.write(`${JSON.stringify(message)}\n`);
  const start = () => send({ id: 2, method: "account/login/start", params: { type: flow === "device_code" ? "chatgptDeviceCode" : "chatgpt" } });
  const show = (problem?: GuidedLoginProblem) => {
    if (authorizeUrl && loopback) attempt.prompt({ kind: "authorize", url: null, accepts_code: false, loopback_url: authorizeUrl, loopback_port: loopback.port, ...(problem && { problem }) });
  };
  const returned = createReturnAddress(attempt, show);
  let complaint = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { complaint = (complaint + chunk).slice(-OUTPUT_LIMIT); });
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = (lines.pop() ?? "").slice(-OUTPUT_LIMIT);
    for (const line of lines) {
      let message: Record<string, unknown> | null;
      try { message = record(JSON.parse(line)); } catch { continue; }
      if (!message || attempt.ended) continue;
      const error = record(message.error);
      if (error) {
        const text = typeof error.message === "string" ? error.message : "";
        const unknownRequest = error.code === -32601 || /unknown variant|method not found|unknown method/i.test(text);
        // Without device codes the only other way ends on this machine's loopback, which helps only a browser
        // running here; the person says whether theirs does, so it is never started for them.
        if (message.id === 1 || message.id === 2) attempt.end(unknownRequest ? "unsupported" : "unavailable", safeLoginDetail(text));
        // An account read this version cannot answer leaves the decision to the copy's own files.
        else if (message.id === 3) void attempt.verify();
        continue;
      }
      if (message.id === 1) {
        send({ method: "initialized", params: {} });
        start();
        continue;
      }
      const result = record(message.result);
      if (message.id === 2) {
        loginId = typeof result?.loginId === "string" ? result.loginId : null;
        const url = flow === "device_code" ? result?.verificationUrl : result?.authUrl;
        if (!loginId || typeof url !== "string" || !isOfficialLoginUrl(input.runtimeKey, url)) {
          attempt.end("unavailable", "The official login answered with an address this Host does not accept.");
          return;
        }
        if (flow === "device_code") {
          if (typeof result?.userCode !== "string" || !/^[A-Za-z0-9-]{4,64}$/.test(result.userCode)) {
            attempt.end("unavailable", "The official login returned no usable device code.");
            return;
          }
          attempt.prompt({ kind: "device_code", url, user_code: result.userCode });
        } else {
          loopback = loopbackLoginOf(url);
          if (!loopback) {
            attempt.end("unavailable", "The official login returns to an address this Host does not accept.");
            return;
          }
          authorizeUrl = url;
          show();
        }
        continue;
      }
      if (message.id === 3) {
        // Only an explicit null says nobody is signed in; any other answer leaves it to the copy's own files.
        if (result?.account === null) attempt.end("not_verified", null, false);
        else void attempt.verify();
        continue;
      }
      if (message.method === "account/login/completed") {
        const params = record(message.params);
        if (params?.loginId !== loginId) continue;
        if (params?.success === true) {
          send({ id: 3, method: "account/read", params: { refreshToken: false } });
        } else {
          const text = typeof params?.error === "string" ? params.error : "";
          attempt.end(failureOutcome(text), safeLoginDetail(text));
        }
      }
    }
  });
  // Codex exits on its own only when it cannot serve app-server; whether this version lacks it or merely failed is in what it said.
  child.on("close", () => {
    if (attempt.verifying) return;
    if (loginId) attempt.end("failed");
    else if (CODEX_HAS_NO_APP_SERVER.test(complaint)) attempt.end("unsupported");
    else attempt.end("unavailable", safeLoginDetail(complaint));
  });
  send({ id: 1, method: "initialize", params: { clientInfo: { name: "rainver", title: "Rainver", version: "1" }, capabilities: { experimentalApi: true } } });
  return {
    write() { /* a device code is entered on the vendor's page, never here */ },
    callback(url) { returned(loopback, url); },
    close() {
      if (loginId) send({ id: 4, method: "account/login/cancel", params: { loginId } });
      void attempt.cancel();
    },
  };
}

// --- Claude Code -------------------------------------------------------------

/**
 * Whether this copy has `claude auth login`. An older one treats the words as
 * a prompt, which would spend the account's usage, so it is asked through
 * `--help` first and never run blind. Only its own answer means it has none: a
 * program that did not start, finish or answer rejects with what it said.
 */
function hasAuthLogin(input: GuidedLoginInput): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const child = spawn(input.entry.command, [...input.entry.args, "auth", "login", "--help"], {
      cwd: input.home, env: input.env, stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("The official program did not answer in time."));
    }, timings.support);
    timer.unref?.();
    let output = "";
    let complaint = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { output = (output + chunk).slice(0, OUTPUT_LIMIT); });
    child.stderr.on("data", (chunk: string) => { complaint = (complaint + chunk).slice(-OUTPUT_LIMIT); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && output.trim()) resolve(/\bauth login\b/.test(output) && output.includes("--claudeai"));
      else if (/unknown (?:command|option)/i.test(complaint)) resolve(false);
      else reject(new Error(complaint));
    });
  });
}

const CLAUDE_AUTHORIZE_PATHS = new Set(["/oauth/authorize", "/cai/oauth/authorize"]);

/**
 * Whether a printed link is the official page that ends by showing a code.
 * Older versions name the official code page in `redirect_uri`; newer ones
 * (2.1.341 on) print a short link that names no return address at all. A link
 * that names any other address is not offered.
 */
function isClaudeCodePage(raw: string): boolean {
  if (!isOfficialLoginUrl("claude_code", raw)) return false;
  const page = new URL(raw);
  if (!CLAUDE_AUTHORIZE_PATHS.has(page.pathname) || page.search.length < 2) return false;
  const named = page.searchParams.getAll("redirect_uri");
  if (named.length === 0) return true;
  return named.length === 1 && isOfficialLoginUrl("claude_code", named[0]!) && new URL(named[0]!).pathname === "/oauth/code/callback";
}

/** A code it could not read at all leaves it waiting on the same line; a code the vendor refused is `Login failed: …` and an exit. */
const CLAUDE_CODE_UNREADABLE = /^\s*(?:Paste code here[^\n>]*>\s*)*(?:Invalid code|That looks like a verification code|That doesn.t look like the full code)/m;

function openClaudeLogin(input: GuidedLoginInput): GuidedLoginSession {
  const scratch = mkdtempSync(join(tmpdir(), "rainver-login-"));
  const browser = join(scratch, "browser");
  const recorded = join(scratch, "link");
  writeFileSync(browser, `#!/bin/sh\numask 077\nprintf '%s' "$1" > "\${0%/*}/link.part" && mv "\${0%/*}/link.part" "\${0%/*}/link"\n`, { mode: 0o700 });
  const child = spawn(input.entry.command, [...input.entry.args, "auth", "login", "--claudeai"], {
    cwd: input.home, env: { ...input.env, BROWSER: browser, NO_COLOR: "1" }, stdio: ["pipe", "pipe", "pipe"], detached: true,
  });
  let codeUrl: string | null = null;
  let loopbackUrl: string | null = null;
  let loopback: LoopbackLogin | null = null;
  let output = "";
  let codeSent = false;
  let sinceCode = "";
  let held: ReturnType<typeof setTimeout> | null = null;
  const poll = setInterval(() => {
    void readFile(recorded, "utf8").then((url) => {
      clearInterval(poll);
      const found = loopbackLoginOf(url);
      if (!found || !isOfficialLoginUrl(input.runtimeKey, url)) return;
      loopbackUrl = url;
      loopback = found;
      show();
    }).catch(() => { /* not opened yet */ });
  }, 100);
  poll.unref?.();
  const attempt = createAttempt(input, child, () => {
    clearInterval(poll);
    if (held) clearTimeout(held);
    void rm(scratch, { recursive: true, force: true }).catch(() => {});
  });
  const show = (problem?: GuidedLoginProblem) => {
    if (held) { clearTimeout(held); held = null; }
    attempt.prompt({ kind: "authorize", url: codeUrl, accepts_code: codeUrl !== null, loopback_url: loopbackUrl, loopback_port: loopback?.port ?? null, ...(problem && { problem }) });
  };
  const returned = createReturnAddress(attempt, show);
  const read = (chunk: string) => {
    output = (output + chunk).slice(-OUTPUT_LIMIT);
    if (codeSent) sinceCode = (sinceCode + chunk).slice(-OUTPUT_LIMIT);
    if (codeSent && CLAUDE_CODE_UNREADABLE.test(sinceCode)) {
      codeSent = false;
      attempt.reopened();
      show("code_invalid");
    }
    if (codeUrl) return;
    // Only a link followed by whitespace is whole; the rest of it may be in the next chunk.
    for (const [url] of output.matchAll(/https:\/\/\S+(?=\s)/g)) {
      if (!isClaudeCodePage(url)) continue;
      codeUrl = url;
      if (loopbackUrl) show();
      else held = setTimeout(() => show(), LOOPBACK_LINK_WAIT_MS);
      return;
    }
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", read);
  child.stderr?.on("data", read);
  child.on("close", (code) => {
    if (attempt.ended) return;
    if (code === 0) { void attempt.verify(); return; }
    const said = output.match(/(?:Login failed|Couldn.t log in|Error)[^\n]*/i)?.[0] ?? "";
    attempt.end(codeUrl || loopbackUrl ? failureOutcome(said) : "unavailable", safeLoginDetail(said));
  });
  return {
    write(data) {
      if (codeSent) return;
      // An address is judged as one, whichever field it was entered in; the program never receives it as a code.
      if (looksLikeLoginAddress(data)) { returned(loopback, data); return; }
      const code = normalizeLoginCode(data);
      if (!codeUrl) return;
      if (!code) { show("code_invalid"); return; }
      codeSent = true;
      sinceCode = "";
      attempt.answered();
      child.stdin?.write(`${code}\n`);
    },
    callback(url) { returned(loopback, url); },
    close() { void attempt.cancel(); },
  };
}

// --- Antigravity -------------------------------------------------------------

/** `entry` is the whole login command here: `agy acp --login`, or `agy login --no-browser` for the newer kind of session. */
function openAntigravityLogin(input: GuidedLoginInput): GuidedLoginSession {
  const child = spawn(input.entry.command, input.entry.args, {
    cwd: input.home, env: { ...input.env, NO_COLOR: "1" }, stdio: ["pipe", "pipe", "pipe"], detached: true,
  });
  const attempt = createAttempt(input, child);
  let codeUrl: string | null = null;
  let codeSent = false;
  let output = "";
  const show = (problem?: GuidedLoginProblem) => {
    attempt.prompt({ kind: "authorize", url: codeUrl, accepts_code: true, loopback_url: null, loopback_port: null, ...(problem && { problem }) });
  };
  const read = (chunk: string) => {
    output = (output + chunk).slice(-OUTPUT_LIMIT);
    if (codeUrl) return;
    for (const [url] of output.matchAll(/https:\/\/\S+(?=\s)/g)) {
      if (!endsOnCodePage(input.runtimeKey, url)) continue;
      codeUrl = url;
      show();
      return;
    }
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", read);
  child.stderr?.on("data", read);
  child.on("close", (code) => {
    if (attempt.ended) return;
    if (code === 0) { void attempt.verify(); return; }
    const said = output.match(/(?:couldn.t log in|Error)[^\n]*/i)?.[0] ?? "";
    attempt.end(codeUrl ? failureOutcome(said) : "unavailable", safeLoginDetail(said));
  });
  return {
    write(data) {
      if (!codeUrl || codeSent || attempt.ended) return;
      const address = looksLikeLoginAddress(data);
      // The program takes any address for a code, so only this sign-in's own is read, and only its code passed on.
      const code = address ? codeOfReturnPage(input.runtimeKey, codeUrl, data) : normalizeLoginCode(data);
      if (!code) { show(address ? "address_mismatch" : "code_invalid"); return; }
      codeSent = true;
      attempt.answered();
      child.stdin?.write(`${code}\n`);
    },
    callback() { if (codeUrl && !codeSent) show("address_mismatch"); },
    close() { void attempt.cancel(); },
  };
}

export function openGuidedLogin(input: GuidedLoginInput): GuidedLoginSession {
  // The support check and Codex's state directory come first, so a session
  // handle exists before there is a program behind it.
  let live: GuidedLoginSession | null = null;
  let closed = false;
  const prepare = input.runtimeKey === "claude_code"
    ? hasAuthLogin(input)
    : input.runtimeKey === ANTIGRAVITY_RUNTIME ? Promise.resolve(true)
    // Codex refuses to start against a state directory that does not exist.
    : mkdir(join(input.home, ".codex"), { recursive: true, mode: 0o700 }).then(() => true);
  void prepare.then((supported) => {
    if (closed) return;
    if (!supported) {
      closed = true;
      input.done({ outcome: "unsupported", loggedIn: null, detail: null });
      return;
    }
    live = input.runtimeKey === "claude_code" ? openClaudeLogin(input)
      : input.runtimeKey === ANTIGRAVITY_RUNTIME ? openAntigravityLogin(input) : openCodexLogin(input);
  }).catch((error: unknown) => {
    if (closed) return;
    closed = true;
    input.done({ outcome: "unavailable", loggedIn: null, detail: safeLoginDetail(error instanceof Error ? error.message : "") });
  });
  return {
    write(data) { live?.write(data); },
    callback(url) { live?.callback(url); },
    close() {
      if (live) { live.close(); return; }
      if (closed) return;
      closed = true;
      input.done({ outcome: "cancelled", loggedIn: null, detail: null });
    },
  };
}
