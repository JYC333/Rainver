import { randomUUID } from "node:crypto";
import { loadavg } from "node:os";
import { performance } from "node:perf_hooks";
import { sampleConnections } from "../../src/db/connectionMonitor.js";
import { admissionCounts } from "../../src/db/admission.js";
import { getDbPool } from "../../src/db/pool.js";
import { RoomService } from "../../src/modules/rooms/service.js";
import type { SyntheticAcpAnswer, SyntheticAcpPrompt } from "./syntheticAcpHost.js";
import { createMixedLoadWorld, REPLY_LIMIT_MS, within, type Conversation, type MixedLoadWorld, type Person } from "./mixedLoadWorld.js";
import { rollBackAndRelease } from "./lockWait.js";
import type { TestDatabase } from "./testDatabase.js";

export interface MixedLoadOptions {
  /** `mixed` is ordinary use. `saturated` adds a lock convoy that remote Run writes pile up behind. */
  scenario: "mixed" | "saturated";
  warmupMs: number;
  measureMs: number;
  /** Go on past `measureMs`, for at most this long, until every kind of work took place: a check must not depend on how fast the machine is. */
  extendMs?: number;
  historyPerUser: number;
  listedConversations: number;
}
interface Timing { count: number; p50: number; p95: number; max: number; unavailable: number; errors: number }
export type UserAction = "send" | "send_replay" | "stop" | "withdraw" | "list" | "attention" | "messages" | "read" | "foreign";

export interface MixedLoadReport {
  scenario: string;
  seconds: number;
  actions: Record<UserAction, Timing>;
  user_requests: number;
  unavailable_rate: number;
  error_rate: number;
  /** Unexpected user answers by action and status. */
  failures: Record<string, number>;
  background: { runs: number; runs_per_minute: number; tool_calls: number; tool_statuses: Record<string, number>; tool_p95_ms: number; uploads: number; upload_failures: number };
  pool: { busy_max: number; busy_mean: number; waiting_max: number; waiting_mean: number; waiting_mean_by_class: Record<string, number>; acquired: number; acquire_failed: number; acquire_max_ms: number; acquire_mean_ms: number };
  transactions: { longest_idle_ms: number; oldest_ms: number; blocked_max: number; connections_max: number };
  /** Share of the time the convoy held the Project's lock. The deeper the queue ahead of it, the less it gets and the more callbacks pass, so callback counts compare only alongside this. */
  convoy_share: number;
  event_loop_utilization: number;
  /** CPU seconds this process used per second, and the machine's load average: near-full utilization with little CPU means other programs took it. */
  cpu_per_second: number;
  machine_load: number;
  /** Work that took effect, so that a run which did little cannot pass for a run without faults. */
  effective: { sends_confirmed: number; runs_stopped: number; withdrawn: number; stream_frames: number; remote_tasks: number; chunks_delivered: number };
  /** Two honest orders of the same two events, and answers lost with the request. Not faults, but a report must show how many there were. */
  races: { stop_after_end: number; withdraw_after_post: number; unconfirmed_sends: number; unconfirmed_but_posted: number };
  /** Every one of these is a fault: all must be zero or empty. */
  correctness: {
    duplicate_messages: number; missing_messages: number; replay_mismatches: number; foreign_successes: number;
    unasked_run_failures: string[]; stopped_but_not_cancelled: string[]; unfinished_runs: number;
    host_disconnects: number; dropped_frames: number; unanswered_tools: number; lost_tool_writes: string[]; lost_uploads: number; lost_chunks: number; stream_drops: string[];
  };
}

/**
 * The server's one thread always had work but did not get a core for it: other
 * programs took the CPU, and how often it answered "try again" says nothing
 * about the server.
 */
export const starved = (report: Pick<MixedLoadReport, "event_loop_utilization" | "cpu_per_second">) => report.event_loop_utilization > 0.9 && report.cpu_per_second < 0.8;

/**
 * Paces, per tab, Agent or Run. Each is well above ordinary use, yet together
 * they leave the server's one JavaScript thread headroom: past that point a
 * run measures the CPU and says nothing about connections.
 */
const RATES = {
  listMs: 4_000, attentionMs: 5_000, messagesMs: 4_000, readMs: 3_000, sendMs: 4_000,
  /** What a background Agent's model takes; the rest of its turn is the server's own work. */
  modelMs: 3_000,
  toolMs: 1_500, chunkMs: 200, uploadMs: 5_000,
} as const;

/** Cleared once the loops ended, so that a stuck one is reported instead of holding the test until its timeout. */
const DRAIN_LIMIT_MS = REPLY_LIMIT_MS + 15_000;
const later = (ms: number) => new Promise<void>(done => { setTimeout(done, ms).unref(); });
const percentile = (sorted: number[], share: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)]! : 0;

/** One closed-loop run of the mix. Clients, server and synthetic Hosts share this process, so latencies include client cost. */
export async function runMixedLoad(db: TestDatabase, options: MixedLoadOptions): Promise<MixedLoadReport> {
  let ending = false, measuring = false, convoyMs = 0;
  let endRemote!: () => void;
  const remoteEnded = new Promise<void>(done => { endRemote = done; });
  const remotePrompts = new Map<string, SyntheticAcpPrompt>();
  let remoteReady!: () => void;
  const allRemote = new Promise<void>(done => { remoteReady = done; });
  const world = await createMixedLoadWorld(db, {
    historyPerUser: options.historyPerUser, listedConversations: options.listedConversations,
    onBuiltinPrompt: async (): Promise<SyntheticAcpAnswer> => { await later(RATES.modelMs); return { text: "Background result. ".repeat(30) }; },
    onRemotePrompt: async (prompt): Promise<SyntheticAcpAnswer> => {
      remotePrompts.set(prompt.runId, prompt);
      if (remotePrompts.size === world.remote.length) remoteReady();
      await remoteEnded;
      return { text: "Remote done." };
    },
  });
  const load = new Load(world, () => measuring, () => ending);
  const loops: Promise<void>[] = [];
  let failRun!: (error: unknown) => void;
  /** Rejects with the first loop that breaks: the mix is no longer the one described, so the run ends there. */
  const broken = new Promise<never>((_, refuse) => { failRun = refuse; });
  broken.catch(() => undefined);
  const start = (...started: Promise<void>[]) => { for (const loop of started) { loop.catch(failRun); loops.push(loop); } };
  const during = <T>(work: Promise<T>) => Promise.race([work, broken]);
  const drained = () => within(DRAIN_LIMIT_MS, "the load's loops", Promise.allSettled(loops));
  const aborts = new AbortController();
  let report: MixedLoadReport;
  try {
    const rooms = new RoomService(world.config, db.pool);
    for (const [index, talk] of world.remote.entries()) {
      await rooms.sendMessage({ spaceId: world.space, userId: world.owner }, talk.room, talk.session, { content: `Remote work ${index}`, backends: [{ agent_id: talk.agent, runtime_profile_id: talk.profile }] } as never);
    }
    await Promise.race([allRemote, refusedRemote(db, () => remotePrompts.size === world.remote.length)]);
    for (const talk of world.background) start(load.backgroundAgent(db, rooms, talk));
    for (const prompt of remotePrompts.values()) start(...load.remoteRun(prompt, options.scenario === "saturated" ? 8 : 1));
    if (options.scenario === "saturated") start(lockConvoy(db, world.remoteProject, () => ending, ms => { if (measuring) convoyMs += ms; }));
    for (const [index, talk] of world.tabs.entries()) {
      const person = world.people[index % world.people.length]!;
      start(...load.tab(person, talk, index, aborts.signal));
    }
    start(load.outsider());
    await during(later(options.warmupMs));
    const sampling = samplePools(world.config.databaseUrl!, () => measuring);
    await sampleConnections(world.config.databaseUrl!);
    const loop = performance.eventLoopUtilization(), cpu = process.cpuUsage();
    measuring = true;
    const startedAt = performance.now();
    const samples = sampling();
    samples.catch(failRun);
    await during(later(options.measureMs));
    while (!load.didEverything() && performance.now() - startedAt < options.measureMs + (options.extendMs ?? 0)) await during(later(250));
    measuring = false;
    const seconds = (performance.now() - startedAt) / 1000;
    const utilization = performance.eventLoopUtilization(loop).utilization;
    const used = process.cpuUsage(cpu);
    const { pool, transactions } = await samples;
    ending = true;
    aborts.abort();
    for (const loop of await drained()) if (loop.status === "rejected") throw loop.reason;
    endRemote();
    await load.settle(db);
    report = {
      scenario: options.scenario, seconds: Math.round(seconds * 10) / 10, ...load.summary(seconds), pool, transactions,
      convoy_share: Math.round(convoyMs / seconds / 10) / 100,
      event_loop_utilization: Math.round(utilization * 100) / 100,
      cpu_per_second: Math.round((used.user + used.system) / 1e4 / seconds) / 100, machine_load: Math.round(loadavg()[0]! * 10) / 10,
      ...await load.outcome(db),
    };
  } catch (error) {
    // The failure that ended the run is the one to report, not what stopping it then runs into.
    ending = true; measuring = false;
    aborts.abort();
    endRemote();
    await drained().catch(() => undefined);
    await world.close().catch(() => undefined);
    throw error;
  }
  await world.close();
  return report;
}

/** Rejects when a remote Run ends before it was ever prompted: the mix would otherwise wait for it for ever. */
async function refusedRemote(db: TestDatabase, ready: () => boolean): Promise<void> {
  for (const startedAt = performance.now(); !ready(); await later(200)) {
    const rows = (await db.pool.query<{ status: string; ended: boolean; error: string | null }>("SELECT status,ended_at IS NOT NULL AS ended,COALESCE(error_message,error_json::text) AS error FROM runs WHERE trigger_origin<>'manual' OR session_id IN (SELECT id FROM sessions WHERE title LIKE 'Remote %')")).rows;
    if (rows.some(row => row.ended) || performance.now() - startedAt > 30_000) throw new Error(`remote Runs did not start: ${JSON.stringify(rows)}`);
  }
}

const CHUNK = "Working on it. ";

class Load {
  private readonly timings = new Map<UserAction, { ms: number[]; unavailable: number; errors: number }>();
  private readonly failures: Record<string, number> = {};
  private readonly sent = new Map<string, { session: string; queued: boolean }>();
  /** Sends whose answer never confirmed success; the message may or may not exist, but never twice. */
  private readonly unconfirmed = new Set<string>();
  private readonly stopped = new Set<string>();
  /** Stops the server took on (`cancelling`): from then on nothing but `cancelled` may follow. */
  private readonly stopAccepted = new Set<string>();
  private readonly races = { stop_after_end: 0, withdraw_after_post: 0 };
  private withdrawn = 0;
  private streamFrames = 0;
  private readonly streamDrops: string[] = [];
  private unansweredTools = 0;
  /** What each remote Task may say at the end: its last confirmed text, or one whose answer never came. */
  private readonly taskTexts = new Map<string, Map<number, string[]>>();
  private readonly uploaded = new Set<string>();
  private readonly chunks = new Map<string, number>();
  private replayMismatches = 0;
  private foreignSuccesses = 0;
  private backgroundRuns = 0;
  private uploads = 0;
  private uploadFailures = 0;
  private readonly toolMs: number[] = [];
  private readonly toolStatuses: Record<string, number> = {};

  constructor(private readonly world: MixedLoadWorld, private readonly measuring: () => boolean, private readonly ending: () => boolean) {}

  private async request(action: UserAction, person: Person, method: string, path: string, options: { body?: unknown; key?: string; expect?: readonly number[] } = {}) {
    const startedAt = performance.now();
    const response = await fetch(this.world.address + path, {
      method, signal: AbortSignal.timeout(REPLY_LIMIT_MS),
      headers: {
        cookie: person.cookie, origin: this.world.config.frontendUrl, "x-rainver-space-id": this.world.space,
        ...(options.body === undefined ? {} : { "content-type": "application/json" }), ...(options.key ? { "idempotency-key": options.key } : {}),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await response.text();
    if (this.measuring()) {
      const timing = this.timings.get(action) ?? { ms: [], unavailable: 0, errors: 0 };
      this.timings.set(action, timing);
      timing.ms.push(performance.now() - startedAt);
      if (response.status === 503) timing.unavailable++;
      if (!(options.expect ?? [200, 201, 204]).includes(response.status)) {
        timing.errors++;
        const kind = `${action} ${response.status} ${text.slice(0, 160).replace(/[0-9a-f-]{36}/g, "<id>")}`;
        this.failures[kind] = (this.failures[kind] ?? 0) + 1;
      }
    }
    return { status: response.status, json: () => JSON.parse(text) as { data?: Record<string, never> } & Record<string, never> };
  }

  private async every(ms: number, offset: number, step: (turn: number) => Promise<unknown>): Promise<void> {
    await later(offset);
    for (let turn = 0; !this.ending(); turn++) {
      const startedAt = performance.now();
      await step(turn);
      await later(Math.max(20, ms - (performance.now() - startedAt)));
    }
  }

  /** What one open tab does: its event stream, its refreshes, reading, and a conversation of its own. */
  tab(person: Person, talk: Conversation, index: number, signal: AbortSignal): Promise<void>[] {
    const conversation = `/api/v1/rooms/${talk.room}/conversations/${talk.session}`;
    const offset = index * 137;
    const unread = this.world.unread.get(person.id)!;
    return [
      this.stream(person, signal),
      this.every(RATES.listMs, offset, () => this.request("list", person, "GET", `/api/v1/projects/${this.world.project}/conversations?enrol=false&limit=50`)),
      this.every(RATES.attentionMs, offset + 400, () => this.request("attention", person, "GET", "/api/v1/me/agent-attention")),
      this.every(RATES.messagesMs, offset + 700, () => this.request("messages", person, "GET", `${conversation}/messages?limit=50`)),
      this.every(RATES.readMs, offset + 200, () => {
        const next = unread.shift();
        if (!next) return Promise.resolve();
        return this.request("read", person, "POST", "/api/v1/me/agent-attention/views", { key: randomUUID(), body: { space_id: this.world.space, session_id: next.session, message_ids: [next.message] } });
      }),
      this.every(RATES.sendMs, offset + 900, turn => this.talk(person, talk, conversation, turn)),
    ];
  }

  /** The person's latest Run in each tab, for the stop button. */
  private readonly current = new Map<string, string>();

  private async stop(person: Person, run: string): Promise<void> {
    this.stopped.add(run);
    // 409: it finished first.
    const answer = await this.request("stop", person, "PATCH", `/api/v1/runs/${run}/stop`, { key: randomUUID(), body: { reason: "Not needed" }, expect: [200, 409] });
    if (answer.status === 409) this.races.stop_after_end++;
    if (answer.status !== 200) return;
    if ((answer.json().data as unknown as { status: string }).status === "cancelling") this.stopAccepted.add(run); else this.races.stop_after_end++;
  }

  private async talk(person: Person, talk: Conversation, conversation: string, turn: number): Promise<void> {
    const key = randomUUID(), text = `Question ${key}`;
    const send = (action: UserAction) => this.request(action, person, "POST", `${conversation}/messages`, {
      key, body: { content: text, queue: true, backends: [{ agent_id: talk.agent, runtime_profile_id: talk.profile }] },
    });
    let first = await send("send");
    // As the page does for an answer that says "try again": the same key, so it can only ever post once.
    for (let left = 2; left > 0 && first.status === 503 && !this.ending(); left--) { await later(1_000); first = await send("send"); }
    if (first.status !== 201) { this.unconfirmed.add(text); return; }
    const sent = first.json().data as unknown as { status: string; run_ids: string[]; message_id: string | null; queued_id: string | null };
    this.sent.set(text, { session: talk.session, queued: sent.status === "queued" });
    if (turn % 3 === 1) {
      const replay = await send("send_replay");
      const answer = replay.status === 201 ? replay.json().data as unknown as typeof sent : null;
      if (answer && (answer.message_id !== sent.message_id || answer.queued_id !== sent.queued_id || String(answer.run_ids) !== String(sent.run_ids))) this.replayMismatches++;
    }
    if (sent.status === "queued" && sent.queued_id) {
      await later(150);
      // 404/409: the turn ended first and the message was posted.
      const answer = await this.request("withdraw", person, "DELETE", `${conversation}/queued-messages/${sent.queued_id}`, { key: randomUUID(), expect: [200, 204, 404, 409] });
      if (answer.status < 300) { this.sent.delete(text); this.withdrawn++; }
      else if (answer.status !== 503) this.races.withdraw_after_post++;
      const busy = this.current.get(talk.session);
      if (busy && !this.stopped.has(busy)) await this.stop(person, busy);
      return;
    }
    const run = sent.run_ids[0]!;
    this.current.set(talk.session, run);
    if (turn % 2 === 0) {
      await later(300);
      await this.stop(person, run);
    }
  }

  private async stream(person: Person, signal: AbortSignal): Promise<void> {
    while (!this.ending()) {
      let reason = "ended";
      try {
        const response = await fetch(`${this.world.address}/api/v1/me/agent-attention/stream`, { headers: { cookie: person.cookie, "x-rainver-space-id": this.world.space, accept: "text/event-stream" }, signal });
        if (response.status !== 200) reason = `refused ${response.status}`;
        const decoder = new TextDecoder();
        if (response.body) for await (const part of response.body) {
          if (this.ending()) return;
          if (this.measuring()) this.streamFrames += decoder.decode(part as Uint8Array, { stream: true }).split("event: attention.").length - 1;
        }
      } catch (error) { reason = String(error); }
      if (this.ending()) return;
      // A browser reconnects, but nothing here should have cut it off.
      this.streamDrops.push(reason);
      await later(1_000);
    }
  }

  /** Someone signed in with no membership keeps asking for the same things. */
  outsider(): Promise<void> {
    const { outsider, tabs, project } = this.world, talk = tabs[0]!;
    return this.every(2_000, 500, async turn => {
      const refused = { expect: [401, 403, 404] };
      const answer = turn % 3 === 0 ? await this.request("foreign", outsider, "GET", `/api/v1/projects/${project}/conversations?enrol=false`, refused)
        : turn % 3 === 1 ? await this.request("foreign", outsider, "POST", `/api/v1/rooms/${talk.room}/conversations/${talk.session}/messages`, { ...refused, key: randomUUID(), body: { content: "Intrusion", queue: true } })
        : await this.request("foreign", outsider, "PATCH", `/api/v1/runs/${[...this.stopped][0] ?? randomUUID()}/stop`, { ...refused, key: randomUUID(), body: { reason: "Intrusion" } });
      if (answer.status < 300) this.foreignSuccesses++;
    });
  }

  /** An Agent that starts its next turn as soon as the last one ended. Fed from outside the measured pool. */
  async backgroundAgent(db: TestDatabase, rooms: RoomService, talk: Conversation): Promise<void> {
    for (let turn = 0; !this.ending(); turn++) {
      const result = await rooms.sendMessage({ spaceId: this.world.space, userId: this.world.owner }, talk.room, talk.session, {
        content: `Background step ${turn}`, backends: [{ agent_id: talk.agent, runtime_profile_id: talk.profile }],
      } as never) as unknown as { run_ids?: string[]; runs?: { id: string }[] };
      const run = result.run_ids?.[0] ?? result.runs![0]!.id;
      while (!this.ending()) {
        await later(100);
        const row = (await db.pool.query<{ done: boolean }>(
          `SELECT NOT EXISTS (SELECT 1 FROM jobs WHERE status IN ('pending','running','claimed') AND payload_json->>'run_id'=$1) AND ended_at IS NOT NULL AS done FROM runs WHERE id=$1`, [run])).rows[0]!;
        if (row.done) { if (this.measuring()) this.backgroundRuns++; break; }
      }
    }
  }

  /** A live remote Run: streamed text, Run tool writes and reads, and output uploads. */
  remoteRun(prompt: SyntheticAcpPrompt, writers: number): Promise<void>[] {
    const { callbacks } = this.world;
    const tool = async (action: string, args: Record<string, unknown>) => {
      const startedAt = performance.now();
      const { status, text } = await callbacks.tool(prompt.runId, action, args);
      if (status === 0) this.unansweredTools++;
      if (this.measuring()) {
        this.toolMs.push(performance.now() - startedAt);
        const kind = `${action} ${status}`;
        this.toolStatuses[kind] = (this.toolStatuses[kind] ?? 0) + 1;
      }
      return status >= 200 && status < 300 ? text : null;
    };
    const update = async (task: string, writer: number, turn: number) => {
      const description = `Progress ${writer}-${turn}`;
      // Unknown until answered; a confirmed one replaces everything this writer wrote before it.
      const texts = this.taskTexts.get(task)!, own = texts.get(writer) ?? [];
      texts.set(writer, [...own, description]);
      if (await tool("task.update", { task_id: task, description })) texts.set(writer, [description]);
    };
    // A few Tasks, then updates to them: both take the Project's lock as every Task write does.
    const tasks: string[] = [];
    const write = (writer: number) => async (turn: number) => {
      const task = writer >= 2 ? tasks[writer % tasks.length] : tasks[writer];
      if (task) return update(task, writer, turn);
      if (writer >= 2) return;
      const created = await tool("task.create", { title: `Remote task ${writer}` });
      const id = created && /"task_id":"([0-9a-f-]{36})"/.exec(created)?.[1];
      if (id) { tasks.push(id); this.taskTexts.set(id, new Map()); }
    };
    return [
      this.every(RATES.chunkMs, 0, async () => { callbacks.chunk(prompt, CHUNK); this.chunks.set(prompt.runId, (this.chunks.get(prompt.runId) ?? 0) + 1); }),
      this.every(RATES.toolMs, 50, () => tool("task.list", {})),
      ...Array.from({ length: writers }, (_, writer) => this.every(RATES.toolMs, 700 + 25 * writer, write(writer))),
      this.every(RATES.uploadMs, 300, async () => {
        // A Run's outputs are delivered once; the rest are the redeliveries a Host makes when it lost the answer.
        const status = await callbacks.upload(prompt.runId, "result.txt");
        if (status === 201) this.uploaded.add(prompt.runId);
        if (!this.measuring()) return;
        this.uploads++;
        if (status !== 201) this.uploadFailures++;
      }),
    ];
  }

  /** Whether each kind of work took place at least once, and enough of the sends to check them. */
  didEverything(): boolean {
    const actions: UserAction[] = ["send", "send_replay", "stop", "withdraw", "list", "attention", "messages", "read", "foreign"];
    return actions.every(action => this.timings.get(action)?.ms.length) && this.sent.size >= 5 && this.stopAccepted.size > 0 && this.withdrawn > 0
      && this.backgroundRuns > 0 && this.taskTexts.size >= this.world.remote.length && this.uploads > 0 && this.streamFrames > 0;
  }

  /**
   * Waits for every Run to reach a terminal state and for the reply of each remote one, which is
   * posted in a transaction of its own just after. What is still missing then is reported, not hidden.
   */
  async settle(db: TestDatabase): Promise<void> {
    const spoke = [...this.chunks.keys()];
    for (let left = 300; left > 0; left--) {
      const { live, replies } = (await db.pool.query<{ live: number; replies: number }>(
        `SELECT (SELECT count(*)::int FROM runs WHERE ended_at IS NULL) AS live,
                (SELECT count(DISTINCT run_id)::int FROM messages WHERE role='assistant' AND run_id=ANY($1::varchar[])) AS replies`, [spoke])).rows[0]!;
      if (!live && replies >= spoke.length) return;
      await later(100);
    }
  }

  summary(seconds: number) {
    const actions = {} as Record<UserAction, Timing>;
    let requests = 0, unavailable = 0, errors = 0;
    for (const [action, timing] of this.timings) {
      const sorted = [...timing.ms].sort((a, b) => a - b);
      requests += sorted.length; unavailable += timing.unavailable; errors += timing.errors;
      actions[action] = { count: sorted.length, p50: Math.round(percentile(sorted, .5)), p95: Math.round(percentile(sorted, .95)), max: Math.round(sorted.at(-1) ?? 0), unavailable: timing.unavailable, errors: timing.errors };
    }
    const rate = (part: number) => Math.round(part / Math.max(1, requests) * 10_000) / 10_000;
    return {
      actions, user_requests: requests, unavailable_rate: rate(unavailable), error_rate: rate(errors), failures: this.failures,
      background: {
        runs: this.backgroundRuns, runs_per_minute: Math.round(this.backgroundRuns / seconds * 600) / 10, tool_calls: this.toolMs.length, tool_statuses: this.toolStatuses,
        tool_p95_ms: Math.round(percentile([...this.toolMs].sort((a, b) => a - b), .95)), uploads: this.uploads, upload_failures: this.uploadFailures,
      },
    };
  }

  /** Judged after every Run has settled, from what the database holds and not from what was answered. */
  async outcome(db: TestDatabase): Promise<Pick<MixedLoadReport, "effective" | "races" | "correctness">> {
    const rows = async <T extends object>(sql: string, values: unknown[] = []) => (await db.pool.query<T>(sql, values)).rows;
    const posted = new Map((await rows<{ content: string; copies: number }>(
      "SELECT content,count(*)::int AS copies FROM messages WHERE role='user' AND content LIKE 'Question %' GROUP BY content")).map(row => [row.content, row.copies]));
    const waiting = new Set((await rows<{ content: string }>("SELECT content FROM room_queued_messages")).map(row => row.content));
    const runs = new Map((await rows<{ id: string; status: string; ended: boolean; error: string | null }>(
      "SELECT id,status,ended_at IS NOT NULL AS ended,COALESCE(error_message,error_json::text) AS error FROM runs")).map(row => [row.id, row]));
    const describe = (run: { status: string; error: string | null }) => `${run.status}: ${run.error ?? ""}`.slice(0, 200);
    const tasks = new Map((await rows<{ id: string; description: string | null }>("SELECT id,description FROM tasks WHERE id=ANY($1::varchar[])", [[...this.taskTexts.keys()]])).map(row => [row.id, row.description]));
    const lostWrites = [...this.taskTexts].filter(([id, writers]) => {
      const texts = [...writers.values()].flat();
      return !tasks.has(id) || texts.length > 0 && !texts.includes(tasks.get(id)!);
    }).map(([id]) => String(tasks.get(id)));
    const outputs = await rows<{ run_id: string }>("SELECT DISTINCT run_id FROM artifacts WHERE run_id=ANY($1::varchar[]) AND metadata_json->>'source_filename'='result.txt'", [[...this.uploaded]]);
    const spoken = new Map((await rows<{ run_id: string; content: string }>("SELECT run_id,content FROM messages WHERE role='assistant' AND run_id=ANY($1::varchar[])", [[...this.chunks.keys()]])).map(row => [row.run_id, row.content.split(CHUNK.trim()).length - 1]));
    const { callbacks } = this.world;
    return {
      effective: {
        sends_confirmed: this.sent.size + this.withdrawn, runs_stopped: [...this.stopAccepted].filter(id => runs.get(id)?.status === "cancelled").length,
        withdrawn: this.withdrawn, stream_frames: this.streamFrames, remote_tasks: this.taskTexts.size, chunks_delivered: [...spoken.values()].reduce((sum, count) => sum + count, 0),
      },
      races: { ...this.races, unconfirmed_sends: this.unconfirmed.size, unconfirmed_but_posted: [...this.unconfirmed].filter(text => posted.has(text) || waiting.has(text)).length },
      correctness: {
        duplicate_messages: [...posted.values()].filter(copies => copies > 1).length,
        missing_messages: [...this.sent.keys()].filter(text => !posted.has(text) && !waiting.has(text)).length,
        replay_mismatches: this.replayMismatches,
        foreign_successes: this.foreignSuccesses + (await rows("SELECT 1 FROM messages WHERE content='Intrusion' UNION ALL SELECT 1 FROM room_queued_messages WHERE content='Intrusion'")).length,
        unasked_run_failures: [...runs.values()].filter(run => run.ended && run.status !== "succeeded" && !this.stopped.has(run.id)).map(describe),
        stopped_but_not_cancelled: [...this.stopAccepted].map(id => runs.get(id)!).filter(run => run.status !== "cancelled").map(describe),
        unfinished_runs: [...runs.values()].filter(run => !run.ended).length,
        host_disconnects: callbacks.unexpectedCloses, dropped_frames: callbacks.droppedFrames, unanswered_tools: this.unansweredTools,
        lost_tool_writes: lostWrites, lost_uploads: this.uploaded.size - outputs.length,
        lost_chunks: [...this.chunks].reduce((sum, [run, count]) => sum + count - (spoken.get(run) ?? 0), 0),
        stream_drops: this.streamDrops,
      },
    };
  }
}

/** Another writer keeps the remote Project's row locked four seconds of every five. */
async function lockConvoy(db: TestDatabase, project: string, ending: () => boolean, held: (ms: number) => void): Promise<void> {
  const client = await db.pool.connect();
  try {
    while (!ending()) {
      await client.query("BEGIN");
      await client.query("SELECT 1 FROM projects WHERE id=$1 FOR UPDATE", [project]);
      const until = performance.now() + 4_000;
      // Stays active, so it is never counted as an idle transaction of the server's.
      while (!ending() && performance.now() < until) {
        const startedAt = performance.now();
        await client.query("SELECT pg_sleep(0.05)");
        held(performance.now() - startedAt);
      }
      await client.query("COMMIT");
      await later(1_000);
    }
  } finally { await rollBackAndRelease(client); }
}

function samplePools(url: string, measuring: () => boolean) {
  return async () => {
    const pool = getDbPool(url);
    const busy: number[] = [], waiting: number[] = [], waitingByClass: Record<string, number[]> = {};
    const transactions = { longest_idle_ms: 0, oldest_ms: 0, blocked_max: 0, connections_max: 0 };
    const acquire = { acquired: 0, acquire_failed: 0, acquire_max_ms: 0, total_ms: 0 };
    const counts = (async () => {
      while (measuring()) {
        busy.push(pool.totalCount - pool.idleCount);
        let queued = pool.waitingCount;
        for (const [workClass, count] of Object.entries(admissionCounts(pool) ?? {})) { queued += count.waiting; (waitingByClass[workClass] ??= []).push(count.waiting); }
        waiting.push(queued);
        await later(20);
      }
    })();
    const database = async () => {
      const sample = await sampleConnections(url);
      const main = sample.pools.find(item => item.pool === "main")?.acquire;
      if (main) {
        acquire.acquired += main.acquired; acquire.acquire_failed += main.failed;
        acquire.acquire_max_ms = Math.max(acquire.acquire_max_ms, main.max_ms); acquire.total_ms += main.mean_ms * (main.acquired + main.failed);
      }
      if (!sample.database) return;
      transactions.longest_idle_ms = Math.max(transactions.longest_idle_ms, sample.database.longest_idle_transaction_ms);
      transactions.oldest_ms = Math.max(transactions.oldest_ms, sample.database.oldest_transaction_ms);
      transactions.blocked_max = Math.max(transactions.blocked_max, sample.database.blocking.blocked);
      transactions.connections_max = Math.max(transactions.connections_max, sample.database.connections);
    };
    while (measuring()) { await database(); await later(500); }
    await database();
    await counts;
    const mean = (values: number[]) => Math.round(values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length) * 10) / 10;
    return {
      pool: {
        busy_max: Math.max(...busy), busy_mean: mean(busy), waiting_max: Math.max(...waiting), waiting_mean: mean(waiting),
        waiting_mean_by_class: Object.fromEntries(Object.entries(waitingByClass).map(([workClass, values]) => [workClass, mean(values)])),
        acquired: acquire.acquired, acquire_failed: acquire.acquire_failed, acquire_max_ms: acquire.acquire_max_ms,
        acquire_mean_ms: Math.round(acquire.total_ms / Math.max(1, acquire.acquired + acquire.acquire_failed) * 10) / 10,
      },
      transactions,
    };
  };
}
