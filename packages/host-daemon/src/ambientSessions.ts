/**
 * Reading this machine's own CLI history.
 *
 * Codex can list and read persisted turns through its App Server. Other
 * runtimes expose their history through ACP session listing and replay.
 * Trimming and redaction happen here before records leave the machine.
 * Reconciliation, identity, and storage are the server's.
 */

import { AMBIENT_DEFAULT_MAX_SESSIONS, type AmbientHistoryCursor, type AmbientHistoryPage } from "@rainver/protocol";
import type {
  AmbientRecord as ProtocolAmbientRecord,
  AmbientSessionImport as ProtocolAmbientSessionImport,
  AmbientSessionSummary as ProtocolAmbientSessionSummary,
  AmbientTrimLimits as ProtocolAmbientTrimLimits,
  AmbientUsage as ProtocolAmbientUsage,
} from "@rainver/protocol";
import { spawn } from "node:child_process";
import { buildAmbientRecords } from "./ambientRecords.js";
import { redactAmbientText, sanitizeFailure } from "./ambientRedaction.js";
import { helperProcessEnv } from "./providerBinding.js";

// Re-exported so a caller asks this module for "reading ambient sessions"
// rather than having to know which file inside it holds what.
export { buildAmbientRecords } from "./ambientRecords.js";
export { redactAmbientText, sanitizeFailure } from "./ambientRedaction.js";

const INITIALIZE_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 60_000;
const LOAD_TIMEOUT_MS = 180_000;
/**
 * How long the replay must be silent before it counts as finished, and the
 * ceiling on waiting for that silence.
 *
 * A single fixed pause would drop the tail of any runtime that keeps pushing
 * after `session/load` returns — Claude's load starts an SDK resume query
 * underneath — and the session would still be recorded `complete`, so the
 * next sync would never retry it.
 */
const REPLAY_QUIET_MS = 750;
const REPLAY_DRAIN_LIMIT_MS = 30_000;

/** Used only when a request omits them; the server owns these numbers. */
export const DEFAULT_LIMITS: AmbientTrimLimits = {
  text_max_bytes: 64_000,
  tool_input_max_bytes: 512,
  tool_output_max_bytes: 512,
  raw_max_bytes: 2_048,
};

export type AmbientTrimLimits = ProtocolAmbientTrimLimits;

type AmbientSessionSummary = ProtocolAmbientSessionSummary;

export type AmbientRecord = ProtocolAmbientRecord;

export type AmbientUsage = ProtocolAmbientUsage;

type AmbientSessionImport = ProtocolAmbientSessionImport;

export interface AmbientRuntimeTarget {
  runtime_key: string;
  installation: string;
  /** Resolved by the server from the adapter spec; the daemon adds no runtime knowledge. */
  argv: string[];
}

/**
 * A minimal ACP client over one child process.
 *
 * It answers agent-initiated requests with an empty result rather than
 * ignoring them: a replay that asks for a permission decision and never hears
 * back hangs until the timeout, and an empty answer is both the least
 * authority we can grant and enough to keep the replay moving.
 */
class AcpProcess {
  private readonly child: ReturnType<typeof spawn>;
  private readonly pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  private nextId = 1;
  private buffer = "";
  private closed: Error | null = null;
  private updates: Record<string, unknown>[] = [];

  constructor(command: string, args: string[], env: Record<string, string>, cwd: string, runtimeKey: string) {
    this.child = spawn(command, args, {
      cwd,
      stdio: ["pipe", "pipe", "ignore"],
      // Keeps the state roots: this reads the machine's own CLI history, and
      // the vendor keeps that under a variable sharing its credential prefix.
      // Clearing them by prefix would report the machine as having no history
      // at all. Do not.
      //
      // `CODEX_HOME` also selects which account's history this is. A daemon
      // started from a shell that exports a non-default one imports from that
      // account. Dispatch uses the profile's own root, so the import can be
      // history Rainver will not continue.
      env: { ...helperProcessEnv(process.env, runtimeKey, { keepStateRoots: true }), ...env },
    });
    this.child.stdout?.on("data", (chunk: Buffer) => this.consume(chunk.toString("utf8")));
    this.child.on("error", (error) => this.fail(error instanceof Error ? error : new Error(String(error))));
    // EPIPE from writing to a runtime that already exited arrives here, not
    // at the write; an unheard stream error ends the daemon.
    this.child.stdin?.on("error", (error) => this.fail(error));
    this.child.on("close", () => this.fail(new Error("the runtime exited before the request completed")));
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = error;
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  private consume(text: string): void {
    this.buffer += text;
    let at = this.buffer.indexOf("\n");
    while (at !== -1) {
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      at = this.buffer.indexOf("\n");
      if (!line.trim()) continue;
      let message: Record<string, unknown>;
      try { message = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      this.dispatch(message);
    }
  }

  private dispatch(message: Record<string, unknown>): void {
    const id = message.id;
    if (typeof id === "number" && (message.result !== undefined || message.error !== undefined)) {
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (message.error !== undefined) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve((message.result ?? {}) as Record<string, unknown>);
      return;
    }
    if (typeof message.method === "string" && id !== undefined) {
      this.write({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (message.method === "session/update") {
      const params = (message.params ?? {}) as Record<string, unknown>;
      const update = params.update;
      if (update && typeof update === "object") this.updates.push(update as Record<string, unknown>);
    }
  }

  private write(frame: Record<string, unknown>): void {
    try { this.child.stdin?.write(`${JSON.stringify(frame)}\n`); } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  notify(method: string): void {
    this.write({ jsonrpc: "2.0", method });
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** How many updates have arrived, for deciding whether a replay has gone quiet. */
  updateCount(): number {
    return this.updates.length;
  }

  takeUpdates(): Record<string, unknown>[] {
    const taken = this.updates;
    this.updates = [];
    return taken;
  }

  kill(): void {
    try { this.child.kill("SIGTERM"); } catch { /* already gone */ }
  }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * Waits for the replay to go quiet.
 *
 * Returns false when the ceiling was reached while updates were still
 * arriving. Do not record that cutoff as `complete`. A replay cut off mid-stream
 * and recorded `complete` is a truncated transcript nothing will ever retry.
 */
async function drainUpdates(runtime: AcpProcess): Promise<boolean> {
  const deadline = Date.now() + REPLAY_DRAIN_LIMIT_MS;
  let seen = runtime.updateCount();
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, REPLAY_QUIET_MS));
    const now = runtime.updateCount();
    if (now === seen) return true;
    seen = now;
  }
  return false;
}

/** Whether the runtime says it can both enumerate and replay; without both there is nothing to offer. */
export function supportsAmbientImport(initializeResult: Record<string, unknown>): boolean {
  const capabilities = (initializeResult.agentCapabilities ?? {}) as Record<string, unknown>;
  const session = (capabilities.sessionCapabilities ?? {}) as Record<string, unknown>;
  return capabilities.loadSession === true && session.list !== undefined && session.list !== null;
}

async function openRuntime(
  target: AmbientRuntimeTarget,
  cwd: string,
  resolveLaunch: AcpLaunchResolver,
): Promise<AcpProcess | null> {
  const [rawCommand, ...rest] = target.argv;
  if (!rawCommand) return null;
  const launch = resolveLaunch(rawCommand, rest, target.installation, target.runtime_key);
  const runtime = new AcpProcess(launch.command, launch.args, launch.env, cwd, target.runtime_key);
  try {
    const result = await runtime.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, INITIALIZE_TIMEOUT_MS);
    if (!supportsAmbientImport(result)) {
      runtime.kill();
      return null;
    }
    return runtime;
  } catch (error) {
    runtime.kill();
    throw error;
  }
}

/** Injected so this module never imports the launch resolver's own dependencies. */
export type AcpLaunchResolver = (
  rawCommand: string,
  args: string[],
  installation: string,
  runtimeKey: string,
) => { command: string; args: string[]; env: Record<string, string> };

function parseSessionList(result: Record<string, unknown>): { sessions: AmbientSessionSummary[]; cursor: string | null } {
  const raw = Array.isArray(result.sessions) ? result.sessions : [];
  const sessions = raw.flatMap((entry): AmbientSessionSummary[] => {
    const record = entry as Record<string, unknown> | null;
    const sessionId = stringOrNull(record?.sessionId);
    const cwd = stringOrNull(record?.cwd);
    if (!sessionId || !cwd) return [];
    return [{
      session_id: sessionId.slice(0, 256),
      cwd: cwd.slice(0, 1024),
      // Redacted like every other field that leaves this machine: a session
      // title is derived from its first user message, which is exactly where
      // a pasted key ends up.
      title: (() => {
        const title = stringOrNull(record?.title);
        return title ? redactAmbientText(title).slice(0, 512) : null;
      })(),
      updated_at: stringOrNull(record?.updatedAt)?.slice(0, 64) ?? null,
    }];
  });
  return { sessions, cursor: stringOrNull(result.nextCursor) };
}

interface AmbientHistoryReader {
  listPage(cursor: string | null): Promise<ReturnType<typeof parseSessionList>>;
  readHistory(sessionId: string): Promise<{
    updates: Record<string, unknown>[];
    loadState: "complete" | "partial";
    error: string | null;
  }>;
  close(): void;
}

async function readCodexHistory(runtime: AcpProcess, sessionId: string): ReturnType<AmbientHistoryReader["readHistory"]> {
  const pages: Record<string, unknown>[][] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  const deadline = Date.now() + LOAD_TIMEOUT_MS;
  do {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Codex history read timed out");
    const page = await runtime.request("thread/turns/list", {
      threadId: sessionId, itemsView: "full", sortDirection: "desc", limit: 25,
      ...(cursor ? { cursor } : {}),
    }, remaining);
    if (!Array.isArray(page.data)) throw new Error("Codex returned an invalid history page");
    pages.push(page.data);
    cursor = stringOrNull(page.nextCursor);
    if (cursor && seen.has(cursor)) throw new Error("Codex repeated a history cursor");
    if (cursor) seen.add(cursor);
  } while (cursor);
  const itemIds = new Set<string>();
  let partial = false;
  const updates = pages.reverse().flatMap(page => page.reverse().flatMap(turn => {
    if (turn.status === "inProgress") {
      partial = true;
      return [];
    }
    if (!Array.isArray(turn.items)) throw new Error("Codex returned an invalid history turn");
    return turn.items.flatMap(item => {
      const id = stringOrNull(item?.id);
      if (!id || itemIds.has(id)) throw new Error("Codex returned a missing or duplicate history item ID");
      itemIds.add(id);
      return codexHistoryItemUpdates(item);
    });
  }));
  return { updates, loadState: partial ? "partial" : "complete",
    error: partial ? "Codex has an unfinished turn; retry after it ends" : null };
}

function codexHistoryItemUpdates(item: Record<string, unknown>): Record<string, unknown>[] {
  const id = stringOrNull(item.id);
  if (!id) return [];
  switch (item.type) {
    case "userMessage":
      return Array.isArray(item.content) ? item.content.flatMap(block => {
        const update = { sessionUpdate: "user_message_chunk", messageId: id };
        if (block?.type === "text") return [{ ...update, content: block }];
        if (block?.type === "localImage" || block?.type === "image") {
          const match = typeof block.url === "string" ? /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(block.url) : null;
          return [{ ...update, content: { type: "image", mimeType: match?.[1], data: match?.[2] } }];
        }
        return [];
      }) : [];
    case "agentMessage":
    case "plan":
      return [{ sessionUpdate: "agent_message_chunk", messageId: id, content: { type: "text", text: item.text } }];
    case "commandExecution":
      return [{ sessionUpdate: "tool_call", toolCallId: id, title: item.command, status: item.status, rawOutput: item.aggregatedOutput,
        rawInput: { command: item.command, cwd: item.cwd } }];
    case "mcpToolCall":
    case "dynamicToolCall":
      return [{ sessionUpdate: "tool_call", toolCallId: id, title: item.tool, status: item.status, rawInput: item.arguments, rawOutput: item.result }];
    case "fileChange":
    case "webSearch":
    case "imageView":
    case "imageGeneration":
    case "collabAgentToolCall":
      return [{ sessionUpdate: "tool_call", toolCallId: id, title: item.type, status: item.status }];
    default:
      return [];
  }
}

async function openHistoryReader(
  target: AmbientRuntimeTarget,
  cwd: string,
  resolveLaunch: AcpLaunchResolver,
): Promise<AmbientHistoryReader | null> {
  const [command, ...args] = target.argv;
  const launch = target.runtime_key === "codex_cli" && command
    ? resolveLaunch(command, args, target.installation, target.runtime_key) : null;
  if (launch?.env.CODEX_PATH) {
    const codex = new AcpProcess(launch.env.CODEX_PATH, ["-s", "read-only", "-a", "never", "app-server"], launch.env, cwd, target.runtime_key);
    try {
      await codex.request("initialize", { clientInfo: { name: "rainver-history", version: "1" } }, INITIALIZE_TIMEOUT_MS);
      codex.notify("initialized");
    } catch (error) {
      codex.kill();
      throw error;
    }
    return {
      async listPage(cursor) {
        const page = await codex.request("thread/list", { cwd, ...(cursor ? { cursor } : {}) }, LIST_TIMEOUT_MS);
        if (!Array.isArray(page.data)) throw new Error("Codex returned an invalid conversation list");
        return parseSessionList({
          nextCursor: page.nextCursor,
          sessions: page.data.map(thread => ({
            sessionId: thread.id, cwd: thread.cwd, title: thread.name || thread.preview,
            updatedAt: typeof thread.updatedAt === "number" ? new Date(thread.updatedAt * 1000).toISOString() : null,
          })),
        });
      },
      async readHistory(sessionId) {
        try {
          return await readCodexHistory(codex, sessionId);
        } catch (failure) {
          return { updates: [], loadState: "partial", error: sanitizeFailure(failure) };
        }
      },
      close: () => codex.kill(),
    };
  }
  const runtime = await openRuntime(target, cwd, resolveLaunch);
  if (!runtime) return null;
  return {
    async listPage(cursor) {
      return parseSessionList(await runtime.request("session/list", cursor ? { cwd, cursor } : { cwd }, LIST_TIMEOUT_MS));
    },
    async readHistory(sessionId) {
      runtime.takeUpdates();
      let error: string | null = null;
      try {
        await runtime.request("session/load", { sessionId, cwd, mcpServers: [] }, LOAD_TIMEOUT_MS);
        if (!await drainUpdates(runtime)) {
          error = "the replay was still streaming when the drain ceiling was reached";
        }
      } catch (failure) {
        error = sanitizeFailure(failure);
      }
      return { updates: runtime.takeUpdates(), loadState: error === null ? "complete" : "partial", error };
    },
    close: () => runtime.kill(),
  };
}

/** One bounded response, with no date cutoff. The next request resumes within or after this vendor page. */
export async function browseAmbientSessions(
  target: AmbientRuntimeTarget,
  cwd: string,
  cursor: AmbientHistoryCursor | null,
  resolveLaunch: AcpLaunchResolver,
): Promise<AmbientHistoryPage> {
  const reader = await openHistoryReader(target, cwd, resolveLaunch);
  if (!reader) throw new Error("This runtime does not support listing and loading sessions");
  try {
    return await browseSessionPage(reader, cwd, cursor);
  } finally {
    reader.close();
  }
}

async function browseSessionPage(reader: Pick<AmbientHistoryReader, "listPage">, cwd: string, cursor: AmbientHistoryCursor | null): Promise<AmbientHistoryPage> {
  const vendorCursor = cursor?.vendor_cursor ?? null;
  const page = await reader.listPage(vendorCursor);
  const matching = page.sessions.filter(session => samePath(session.cwd, cwd));
  const offset = cursor?.offset ?? 0;
  const end = offset + AMBIENT_DEFAULT_MAX_SESSIONS;
  const sessions = matching.slice(offset, end).map(({ session_id, title, updated_at }) => ({ session_id, title, updated_at }));
  const nextCursor = end < matching.length
    ? { vendor_cursor: vendorCursor, offset: end }
    : page.cursor && page.cursor !== vendorCursor ? { vendor_cursor: page.cursor, offset: 0 } : null;
  return { sessions, next_cursor: nextCursor };
}

async function findSelectedSessions(reader: Pick<AmbientHistoryReader, "listPage">, cwd: string, ids: string[]): Promise<AmbientEnumeration> {
  const outstanding = new Set(ids);
  const selected: AmbientSessionSummary[] = [];
  const visited = new Set<string>();
  let cursor: string | null = null;
  const deadline = Date.now() + 2 * LIST_TIMEOUT_MS;
  while (outstanding.size > 0) {
    const page = await reader.listPage(cursor);
    for (const session of page.sessions) {
      if (samePath(session.cwd, cwd) && outstanding.delete(session.session_id)) selected.push(session);
    }
    if (!page.cursor || outstanding.size === 0) break;
    if (visited.has(page.cursor) || Date.now() >= deadline) {
      throw new Error("Could not finish looking up the selected conversations. Refresh the list and try again");
    }
    visited.add(page.cursor);
    cursor = page.cursor;
  }
  return { selected, held: selected.map(session => session.session_id), conclusive: true };
}

/**
 * Enumerates the sessions a runtime holds for one directory.
 *
 * Paging is bounded rather than followed to the end: a runtime pages by time
 * and a machine can hold thousands of sessions, none of them wanted once the
 * window is full.
 */
async function listSessions(
  reader: Pick<AmbientHistoryReader, "listPage">,
  cwd: string,
  maxSessions: number,
  windowDays: number,
  keepIds: ReadonlySet<string> = new Set(),
): Promise<AmbientEnumeration> {
  const cutoff = Date.now() - windowDays * 24 * 60 * 60 * 1000;
  const collected: AmbientSessionSummary[] = [];
  const held: string[] = [];
  let returnedAny = false;
  let exhausted = false;
  let cursor: string | null = null;
  const PAGE_BUDGET = 20;
  for (let page = 0; page < PAGE_BUDGET; page += 1) {
    const parsed = await reader.listPage(cursor);
    if (parsed.sessions.length > 0) returnedAny = true;
    for (const session of parsed.sessions) {
      // The filter is the runtime's, and it is checked rather than trusted:
      // every adapter here is an external package on its own release
      // schedule, and one that ignored `cwd` would hand this Project another
      // folder's history — including other people's Projects and personal
      // terminal work. The cost of verifying is one comparison.
      if (!samePath(session.cwd, cwd)) continue;
      // Recorded before any Rainver-side narrowing. This is the answer to
      // "what does the host still have for this folder", which is a different
      // question from "what should this sync replay" — and the only one that
      // can justify calling an import's source gone.
      held.push(session.session_id);
      // A session the caller named, or one already held in an unfinished
      // state, stays in scope regardless of age: otherwise a partial replay
      // older than the window could never be retried.
      if (!keepIds.has(session.session_id)) {
        // A session with no timestamp cannot be excluded by the window, and
        // keeping it is the conservative choice: the alternative silently
        // drops history a runtime simply does not date.
        const at = session.updated_at ? Date.parse(session.updated_at) : Number.NaN;
        if (Number.isFinite(at) && at < cutoff) continue;
        if (collected.length >= maxSessions) continue;
      }
      collected.push(session);
    }
    if (!parsed.cursor || parsed.sessions.length === 0) break;
    cursor = parsed.cursor;
    // Ran out of page budget with more to read: `held` is then a prefix of
    // what the host has, and treating a prefix as the whole would mark the
    // unread tail gone — the same mistake as trusting a filtered list, just
    // further along.
    if (page === PAGE_BUDGET - 1) exhausted = true;
  }
  // A runtime that answered with sessions of which none are this folder's is
  // not evidence that this folder has none: far more likely it ignored or
  // misread the `cwd` filter. Saying so is the difference between one sync
  // and a folder's entire imported history being marked gone at once.
  const conclusive = !exhausted && !(returnedAny && held.length === 0);
  return { selected: collected, held, conclusive };
}

/**
 * Test seam: the paging, window, cap and cwd rules over a canned
 * `session/list` reply, with no child process. The rules decide whether an
 * import's source is called gone, which is not something to leave to an
 * end-to-end test that needs three CLIs installed.
 */
export function listSessionsForTest(
  sessions: readonly Record<string, unknown>[],
  cwd: string,
  maxSessions: number,
  windowDays: number,
  keepIds: ReadonlySet<string> = new Set(),
  options: { alwaysPaginate?: boolean } = {},
): Promise<AmbientEnumeration> {
  let page = 0;
  const fake = {
    listPage: async () => parseSessionList({
      sessions: sessions.map((session) => ({
        ...session,
        // A distinct id per page, so a never-ending listing does not merely
        // repeat one row.
        ...(options.alwaysPaginate ? { sessionId: `${String(session.sessionId)}-${page++}` } : {}),
      })),
      nextCursor: options.alwaysPaginate ? "more" : null,
    }),
  };
  return listSessions(fake, cwd, maxSessions, windowDays, keepIds);
}

/**
 * What one enumeration found.
 *
 * `held` is everything the host still has for the folder; `selected` is the
 * subset this sync will replay after the window, the cap, and any named ids.
 * They are kept apart because only the first can justify marking an import's
 * source gone, and conflating them means a session outside the window looks
 * deleted.
 */
interface AmbientEnumeration {
  selected: AmbientSessionSummary[];
  held: string[];
  conclusive: boolean;
}

/**
 * Whether two paths name the same directory, as far as a string can tell.
 *
 * Deliberately shallow — no symlink resolution and no case folding — because
 * this is a check on a runtime's own filter, not a security boundary: the
 * daemon was told which directory to ask about and only needs to notice an
 * adapter answering about a different one.
 */
function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => value.replace(/[\\/]+$/, "");
  return normalize(left) === normalize(right);
}

export interface AmbientImportRequest {
  cwd: string;
  target: AmbientRuntimeTarget;
  /** Null replays every session in the window; a list replays only those. */
  session_ids: string[] | null;
  /**
   * Sessions the server holds in an unfinished state. They are replayed even
   * when the window would exclude them: a partial import that aged out could
   * otherwise never be completed.
   */
  retry_session_ids: string[];
  /**
   * Sessions the server already holds, and the `updated_at` it holds them at.
   * A session whose timestamp is unchanged is not replayed: replaying costs an
   * agent process per session, and the runtime's own timestamp is the only
   * cheap signal that anything happened.
   */
  unchanged: Map<string, string>;
  window_days: number;
  max_sessions: number;
  limits: AmbientTrimLimits;
}

/**
 * Replays the requested sessions and returns their trimmed, redacted records.
 *
 * A session whose replay fails is reported `partial` with whatever it did
 * produce rather than aborting the import: one unreadable session must not
 * cost the other twelve, and the next sync retries it.
 */
export async function importAmbientSessions(
  request: AmbientImportRequest,
  resolveLaunch: AcpLaunchResolver,
  log: (line: string) => void,
): Promise<{ sessions: AmbientSessionImport[]; enumeration: AmbientEnumeration }> {
  const reader = await openHistoryReader(request.target, request.cwd, resolveLaunch);
  if (!reader) throw new Error(`${request.target.runtime_key} does not support listing and loading sessions`);
  try {
    const enumeration = request.session_ids
      ? await findSelectedSessions(reader, request.cwd, request.session_ids)
      : await listSessions(reader, request.cwd, request.max_sessions, request.window_days, new Set(request.retry_session_ids));
    const wanted = enumeration.selected.filter((session) => {
      if (request.session_ids || request.retry_session_ids.includes(session.session_id)) return true;
      const held = request.unchanged.get(session.session_id);
      if (held === undefined || session.updated_at === null) return true;
      // Compared as instants, not strings: the server renders its stored
      // timestamp and the runtime prints its own, and the two formats agree
      // on the moment far more reliably than on the text.
      const heldAt = Date.parse(held);
      const listedAt = Date.parse(session.updated_at);
      if (!Number.isFinite(heldAt) || !Number.isFinite(listedAt)) return true;
      return heldAt !== listedAt;
    });
    const results: AmbientSessionImport[] = [];
    for (const session of wanted) {
      const history = await reader.readHistory(session.session_id);
      if (history.error) log(`ambient import: session ${session.session_id} read failed: ${history.error}`);
      const built = buildAmbientRecords(history.updates, request.limits);
      results.push({ session, load_state: history.loadState, records: built.records, usage: built.usage, error: history.error });
      if (history.loadState === "partial") {
        // Stop after any unfinished replay. If it produced nothing the runtime
        // is not answering and further loads only pay the timeout again; if it
        // produced something it is by definition still emitting, and those
        // late updates would be collected as the *next* session's records and
        // recorded complete. Both sessions are retried on the next sync.
        break;
      }
    }
    return { sessions: results, enumeration };
  } finally {
    reader.close();
  }
}

/** Enumerates without replaying: what the heartbeat's counts are built from. */
export async function countAmbientSessions(
  target: AmbientRuntimeTarget,
  cwd: string,
  windowDays: number,
  maxSessions: number,
  resolveLaunch: AcpLaunchResolver,
): Promise<{ sessions: AmbientSessionSummary[] } | null> {
  const reader = await openHistoryReader(target, cwd, resolveLaunch);
  if (!reader) return null;
  try {
    return { sessions: (await listSessions(reader, cwd, maxSessions, windowDays)).selected };
  } finally {
    reader.close();
  }
}
