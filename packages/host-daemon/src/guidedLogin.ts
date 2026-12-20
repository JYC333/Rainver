import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isOfficialLoginUrl, loopbackLoginOf, loopbackReturnPath, normalizeLoginCode,
  type GuidedLoginFlow, type GuidedLoginOutcome, type GuidedLoginProblem, type GuidedLoginPrompt, type LoopbackLogin,
} from "@rainver/protocol";
import { sanitizeFailure } from "./ambientRedaction.js";

/**
 * Codex and Claude Code sign-in without a terminal.
 *
 * The vendor's own program does the whole exchange and writes its credential
 * where it always does; this module reads only its progress. Codex speaks
 * `account/login/start` on its app-server. Claude Code's `auth login` prints
 * the page that ends in a code on a plain pipe, and hands its browser the one
 * that ends on a loopback port of this machine; `BROWSER` points at a script
 * that records that second link instead of opening a window here.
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
const OUTPUT_LIMIT = 64 * 1024;

interface GuidedLoginTimings { session: number; start: number; answer: number }
const TIMINGS: GuidedLoginTimings = { session: SESSION_TIMEOUT_MS, start: START_TIMEOUT_MS, answer: ANSWER_TIMEOUT_MS };
let timings = TIMINGS;
/** Exported for tests. */
export function __setGuidedLoginTimingsForTests(next: Partial<GuidedLoginTimings> | null): void {
  timings = { ...TIMINGS, ...next };
}

export interface GuidedLoginInput {
  runtimeKey: string;
  flow: GuidedLoginFlow;
  /** The vendor CLI itself, before any subcommand. */
  entry: { command: string; args: string[] };
  /** Already stripped of vendor credential variables, with this copy's HOME. */
  env: Record<string, string>;
  home: string;
  prompt(prompt: GuidedLoginPrompt): void;
  /** Re-reads this copy's own login after the vendor said it finished. */
  verify(): Promise<boolean | null>;
  done(result: { outcome: GuidedLoginOutcome; loggedIn: boolean | null; detail: string | null }): void;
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
    }, 2_000);
    hard.unref?.();
  };
  const end = (outcome: GuidedLoginOutcome, detail: string | null = null, loggedIn: boolean | null = null) => {
    if (ended) return;
    ended = true;
    clearTimeout(startTimer);
    clearTimeout(sessionTimer);
    clearTimeout(answerTimer);
    stop();
    cleanup();
    input.done({ outcome, loggedIn, detail });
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
    get ended() { return ended; },
    get verifying() { return verifying; },
    end,
    prompt(prompt: GuidedLoginPrompt) {
      if (ended) return;
      prompted = true;
      input.prompt(prompt);
    },
    /** The person answered; the program now has its own, shorter time to act on it. */
    answered() {
      if (ended) return;
      clearTimeout(answerTimer);
      answerTimer = setTimeout(() => { if (!verifying) end("failed", "The official login did not answer in time."); }, timings.answer);
      answerTimer.unref?.();
    },
    /** It turned the answer down and waits for another. */
    reopened() { clearTimeout(answerTimer); },
    /** The vendor says it finished; the Host decides whether this copy is signed in. */
    async verify() {
      if (ended || verifying) return;
      verifying = true;
      const loggedIn = await input.verify().catch(() => null);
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
  child.stderr?.resume();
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
        if (record(result?.account)) void attempt.verify();
        else attempt.end("not_verified", null, false);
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
  // Codex exits on its own only when it cannot serve app-server at all.
  child.on("close", () => { if (!attempt.verifying) attempt.end(loginId ? "failed" : "unsupported"); });
  send({ id: 1, method: "initialize", params: { clientInfo: { name: "rainver", title: "Rainver", version: "1" }, capabilities: { experimentalApi: true } } });
  return {
    write() { /* a device code is entered on the vendor's page, never here */ },
    callback(url) { returned(loopback, url); },
    close() {
      if (loginId) send({ id: 4, method: "account/login/cancel", params: { loginId } });
      attempt.end("cancelled");
    },
  };
}

// --- Claude Code -------------------------------------------------------------

/**
 * Whether this copy has `claude auth login`. An older one treats the words as
 * a prompt, which would spend the account's usage, so it is asked through
 * `--help` first and never run blind.
 */
function hasAuthLogin(input: GuidedLoginInput): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(input.entry.command, [...input.entry.args, "auth", "login", "--help"], {
      cwd: input.home, env: input.env, stdio: ["ignore", "pipe", "ignore"], timeout: 15_000,
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { output = (output + chunk).slice(0, OUTPUT_LIMIT); });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0 && /\bauth login\b/.test(output) && output.includes("--claudeai")));
  });
}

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
    // A code it could not read at all leaves it waiting on the same line.
    if (codeSent && /^\s*Invalid code/m.test(chunk)) {
      codeSent = false;
      attempt.reopened();
      show("code_invalid");
    }
    if (codeUrl) return;
    // Only a link followed by whitespace is whole; the rest of it may be in the next chunk.
    for (const [url] of output.matchAll(/https:\/\/\S+(?=\s)/g)) {
      if (!isOfficialLoginUrl(input.runtimeKey, url) || !url.includes("redirect_uri=") || loopbackLoginOf(url)) continue;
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
    const said = output.match(/(?:Login failed|Error)[^\n]*/i)?.[0] ?? "";
    attempt.end(codeUrl || loopbackUrl ? failureOutcome(said) : "unavailable", safeLoginDetail(said));
  });
  return {
    write(data) {
      const code = normalizeLoginCode(data);
      if (codeSent || !codeUrl) return;
      if (!code) { show("code_invalid"); return; }
      codeSent = true;
      attempt.answered();
      child.stdin?.write(`${code}\n`);
    },
    callback(url) { returned(loopback, url); },
    close() { attempt.end("cancelled"); },
  };
}

export function openGuidedLogin(input: GuidedLoginInput): GuidedLoginSession {
  // The support check and Codex's state directory come first, so a session
  // handle exists before there is a program behind it.
  let live: GuidedLoginSession | null = null;
  let closed = false;
  const prepare = input.runtimeKey === "claude_code"
    ? hasAuthLogin(input)
    // Codex refuses to start against a state directory that does not exist.
    : mkdir(join(input.home, ".codex"), { recursive: true, mode: 0o700 }).then(() => true);
  void prepare.then((supported) => {
    if (closed) return;
    if (!supported) {
      closed = true;
      input.done({ outcome: "unsupported", loggedIn: null, detail: null });
      return;
    }
    live = input.runtimeKey === "claude_code" ? openClaudeLogin(input) : openCodexLogin(input);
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
