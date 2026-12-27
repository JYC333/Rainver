import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HostServerFrameSchema, type HostDaemonFrame } from "@rainver/protocol";
import { loadConfig } from "../../src/config.js";
import { agentAttentionModule } from "../../src/modules/agentAttention/index.js";
import { authModule } from "../../src/modules/auth/index.js";
import { sharedHostConnectionRegistry, type HostConnectionRegistry, type HostFrameSink } from "../../src/modules/hosts/connectionRegistry.js";
import { MIN_HOST_DAEMON_VERSION } from "../../src/modules/hosts/daemonCompatibility.js";
import { hostsModule } from "../../src/modules/hosts/index.js";
import { PgHostRepository } from "../../src/modules/hosts/repository.js";
import { startJobsWorker } from "../../src/composition/jobsWorker.js";
import { RuntimeContextPolicyRepository } from "../../src/modules/policy/runtimeContextPolicyRepository.js";
import { syncBuiltinPrompts } from "../../src/modules/prompts/builtins.js";
import { updateSpaceRetrievalSettings } from "../../src/modules/retrieval/settings.js";
import { roomsModule } from "../../src/modules/rooms/routeModule.js";
import { runsModule } from "../../src/modules/runs/routeModule.js";
import { ConversationExecutionContextService } from "../../src/modules/sessions/executionContextService.js";
import { PgSessionRepository } from "../../src/modules/sessions/repository.js";
import { streamingModule } from "../../src/modules/streaming/index.js";
import { systemActionsModule } from "../../src/modules/systemActions/index.js";
import { signedInSession } from "./adminSession.js";
import { ensureDefaultRuntimeProfile, seedAgentWithVersion, seedProjectMainlineRoom, seedRoomManager, seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./domainSeeds.js";
import { buildModuleServer } from "./moduleServer.js";
import { SyntheticAcpHost, type SyntheticAcpAnswer, type SyntheticAcpPrompt } from "./syntheticAcpHost.js";
import type { TestDatabase } from "./testDatabase.js";

export const MIXED_LOAD_SHAPE = { users: 5, tabsPerUser: 2, backgroundAgents: 8, remoteRuns: 3 } as const;

const UNANSWERED = { status: 0, text: "" };
const INSTALLATIONS = {
  execution_workspaces: { version: 2 }, runtimes: [], versions: {},
  installations: { opencode: [{
    id: "managed:1.0.0", version: "1.0.0", logged_in: true, health_check_protocol: "acp",
    options: { config_options: [], prompt_capabilities: { image: true, embedded_context: false, resource_link: true } },
  }] },
};

export interface Conversation { room: string; session: string; agent: string; profile: string }
export interface Person { id: string; cookie: string }
interface ToolReply { status: number; text: string }
export interface RemoteCallbacks {
  /** One Run tool call over the Host's socket; resolves with the reply's HTTP-style status. */
  tool(runId: string, actionId: string, args: Record<string, unknown>): Promise<ToolReply>;
  /** One output upload over HTTP with the Host's bearer token. */
  upload(runId: string, name: string): Promise<number>;
  chunk(prompt: SyntheticAcpPrompt, text: string): void;
  /** Socket closes the harness did not ask for, and frames it could not send because of one. */
  unexpectedCloses: number;
  droppedFrames: number;
}

/** `work`, or a rejection naming what still runs after `ms`: nothing here may wait for ever on a server that stopped answering. */
export async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer!: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, refuse) => { timer = setTimeout(() => refuse(new Error(`${what} did not finish within ${ms} ms`)), ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}
/** Longer than any wait the server allows itself, so a reply that is late is told from one that never comes. */
export const REPLY_LIMIT_MS = 60_000;

/**
 * A Space large enough for its lists to cost something, served by the real
 * app over TCP, with the production Job lanes and recovery loop. Agents run on
 * two synthetic Hosts that call no model: the built-in one answers in process,
 * the paired one speaks the daemon protocol over a real WebSocket.
 */
export async function createMixedLoadWorld(db: TestDatabase, options: WorldOptions) {
  // What was started is stopped in reverse order, each step bounded and none skipped because another failed.
  const cleanups: [string, () => unknown][] = [];
  const close = async () => {
    const failures: unknown[] = [];
    for (const [what, step] of cleanups.splice(0).reverse()) {
      try { await within(30_000, what, Promise.resolve(step())); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, `mixed load clean-up: ${failures.map(String).join("; ")}`);
  };
  try {
    return { ...await buildWorld(db, options, (what, step) => cleanups.push([what, step])), close };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

interface WorldOptions {
  /** Finished private conversations with an unread reply, per person. */
  historyPerUser: number;
  /** Extra conversations in the listed Project. */
  listedConversations: number;
  onBuiltinPrompt(prompt: SyntheticAcpPrompt): Promise<SyntheticAcpAnswer>;
  onRemotePrompt(prompt: SyntheticAcpPrompt): Promise<SyntheticAcpAnswer>;
}
async function buildWorld(db: TestDatabase, options: WorldOptions, onClose: (what: string, step: () => unknown) => void) {
  const home = await mkdtemp(join(tmpdir(), "rainver-mixed-load-"));
  onClose("removing files", () => rm(home, { recursive: true, force: true }));
  const { users, tabsPerUser, backgroundAgents, remoteRuns } = MIXED_LOAD_SHAPE;
  const space = randomUUID(), otherSpace = randomUUID(), outsider = randomUUID();
  const project = randomUUID(), remoteProject = randomUUID(), builtinHost = randomUUID();
  const userIds = Array.from({ length: users }, () => randomUUID());
  const owner = userIds[0]!;
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceOwnerProject(db.pool, { space: otherSpace, owner: outsider, project: randomUUID() });
  await db.pool.query(
    `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at) VALUES ($1,$2,$3,'Remote','active',now(),now())`,
    [remoteProject, space, owner],
  );
  await seedProjectMainlineRoom(db.pool, { space, project: remoteProject, owner, title: "Remote" });
  const roomOf = async (id: string) => (await db.pool.query<{ id: string }>("SELECT id FROM rooms WHERE project_id=$1 AND is_mainline", [id])).rows[0]!.id;
  const room = await roomOf(project), remoteRoom = await roomOf(remoteProject);
  for (const user of userIds.slice(1)) {
    await seedSpaceMember(db.pool, { space, user });
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, user]);
    await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, room, user]);
  }
  for (const user of userIds) {
    const personal = randomUUID();
    await db.pool.query("INSERT INTO spaces(id,name,type,created_at,updated_at) VALUES($1,'Personal','personal',now(),now())", [personal]);
    await db.pool.query("INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,'owner','active',now(),now())", [randomUUID(), personal, user]);
  }
  await db.pool.query(`INSERT INTO machines (id,owner_user_id,display_name,device_kind,created_at,updated_at) VALUES ($1,NULL,'Built-in','server',now(),now())`, [builtinHost]);
  await db.pool.query(
    `INSERT INTO hosts (id,owner_user_id,machine_id,name,kind,environment_kind,status,capabilities_json,last_heartbeat_at,created_at,updated_at)
     VALUES ($1,NULL,$1,'Built-in','server','server','online',$2::jsonb,now()+interval '1 hour',now(),now())`,
    [builtinHost, JSON.stringify(INSTALLATIONS)],
  );
  const hosts = new PgHostRepository(db.pool);
  const pairing = await hosts.issuePairingCode(owner, "Remote laptop");
  if (!("pairing_code" in pairing)) throw new Error(pairing.detail);
  const hello = {
    platform: "linux" as const, arch: "x64", daemon_version: MIN_HOST_DAEMON_VERSION, environment_kind: "linux_native" as const,
    capabilities_json: INSTALLATIONS, workspace_reports: [], managed_workspaces: [], ambient_sessions: [],
  };
  const paired = await hosts.registerViaPairingCode(pairing.pairing_code, hello as never);
  if (!("token" in paired)) throw new Error(paired.detail);
  // Seeding binds conversations to it before its socket is up; its own hello then keeps the row current.
  await db.pool.query("UPDATE hosts SET status='online',last_heartbeat_at=now() WHERE id=$1", [paired.host_id]);

  await new RuntimeContextPolicyRepository(db.pool).write({ spaceId: space, userId: owner }, "space", space, {
    base_version_id: null, policy: { constraints: {}, preferences: {} }, reason: "Mixed load",
  });
  await updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: true });
  await syncBuiltinPrompts(db.pool, resolve(process.cwd(), "..", "catalog"));

  const seatAgent = async (inRoom: string, host: string) => {
    const agent = randomUUID();
    await seedAgentWithVersion(db.pool, { space, owner, agent, version: randomUUID(), seedDefaultRuntimeProfile: false });
    const profile = await ensureDefaultRuntimeProfile(db.pool, { agent, space, executionHostId: host, runtimeInstallation: "managed:1.0.0", workspaceMode: "managed" });
    await seedRoomManager(db.pool, { space, room: inRoom, agent });
    return { agent, profile, host };
  };
  const builtin = await seatAgent(room, builtinHost), remote = await seatAgent(remoteRoom, paired.host_id);
  const sessions = new PgSessionRepository(db.pool);
  const conversation = async (title: string, seat: typeof builtin, of: { project: string; room: string }): Promise<Conversation> => {
    const session = await sessions.createRoomConversation({ space_id: space, room_id: of.room, project_id: of.project, project_folder_id: null, title, metadata: {} });
    await new ConversationExecutionContextService(db.pool).initialize({ spaceId: space, userId: owner }, session.id, {
      selection: { execution_host_id: seat.host, primary: { kind: "managed" } },
      runtime: { agent_id: seat.agent, runtime_profile_id: seat.profile, runtime_key: "opencode", runtime_installation: "managed:1.0.0" },
    });
    return { room: of.room, session: session.id, agent: seat.agent, profile: seat.profile };
  };
  const many = async (count: number, title: string, seat = builtin, of = { project, room }) => {
    const made: Conversation[] = [];
    for (let index = 0; index < count; index++) made.push(await conversation(`${title} ${index}`, seat, of));
    return made;
  };
  const tabs = await many(users * tabsPerUser, "Tab");
  const background = await many(backgroundAgents, "Background");
  const remoteConversations = await many(remoteRuns, "Remote", remote, { project: remoteProject, room: remoteRoom });
  await many(options.listedConversations, "Listed");

  const unread = new Map<string, { session: string; message: string }[]>();
  for (const user of userIds) unread.set(user, await seedHistory(db, space, user, options.historyPerUser));
  await db.pool.query("ANALYZE");

  let config = loadConfig({
    SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "internal-token", RAINVER_HOME: home,
    // The eight background Agents each keep a lane, and so does each remote Run while it lives.
    JOBS_WORKER_CONCURRENCY: String(backgroundAgents + remoteRuns),
    BUILTIN_HOST_MAX_CONCURRENT_RUNS: "32",
  });
  const people: Person[] = [];
  for (const user of [...userIds, outsider]) {
    const session = await signedInSession(db.pool, config, user);
    config = session.config;
    people.push({ id: user, cookie: session.cookie });
  }
  const app = buildModuleServer(config, [authModule, roomsModule, runsModule, agentAttentionModule, hostsModule, streamingModule, systemActionsModule]);
  onClose("closing the app", () => app.close());
  const address = await app.listen({ host: "127.0.0.1", port: 0 });

  const builtinDaemon = new SyntheticAcpHost(sharedHostConnectionRegistry, builtinHost, options.onBuiltinPrompt).connect();
  onClose("disconnecting the built-in Host", () => builtinDaemon.disconnect());
  const wire = await connectPairedHost(address, paired.host_id, paired.token, hello, options.onRemotePrompt);
  onClose("closing the paired Host", () => wire.close());
  const workerLog: string[] = [];
  const note = (message: string) => { workerLog.push(message); };
  const worker = startJobsWorker(config, { info: () => undefined, warn: note, error: note })!;
  onClose("stopping the worker", () => worker.stop());

  return {
    config, address, space, project, remoteProject, people: people.slice(0, users), outsider: people[users]!, owner,
    tabs, background, remote: remoteConversations, unread, callbacks: wire.callbacks, workerLog,
  };
}
export type MixedLoadWorld = Awaited<ReturnType<typeof createMixedLoadWorld>>;

/** Finished one-turn private conversations whose replies nobody has read, copied from one canonical Run. */
async function seedHistory(db: TestDatabase, space: string, user: string, count: number) {
  const agent = randomUUID(), template = randomUUID();
  await seedRun(db.pool, { id: template, space, owner: user, agent, version: randomUUID() });
  await db.pool.query("UPDATE runs SET ended_at=created_at WHERE id=$1", [template]);
  const ids = Array.from({ length: count }, () => ({ run: randomUUID(), session: randomUUID(), message: randomUUID() }));
  const columns = [ids.map(id => id.run), ids.map(id => id.session), ids.map(id => id.message)];
  const rows = "unnest($1::text[],$2::text[],$3::text[]) WITH ORDINALITY AS item(run,session,message,position)";
  const at = "now() - item.position * interval '3 minutes'";
  await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,agent_id,status,title,created_at,updated_at)
    SELECT session,$4,$5,$6,'active','History '||position,${at},${at} FROM ${rows}`, [...columns, space, user, agent]);
  const fields = (await db.pool.query<{ name: string }>(
    `SELECT quote_ident(column_name) AS name FROM information_schema.columns WHERE table_schema='public' AND table_name='runs'
       AND is_generated='NEVER' AND column_name NOT IN ('id','session_id','created_at','updated_at','ended_at')`)).rows.map(row => row.name).join(",");
  await db.pool.query(`INSERT INTO runs(id,session_id,created_at,updated_at,ended_at,${fields})
    SELECT item.run,item.session,${at},${at},${at},${fields.split(",").map(name => `t.${name}`).join(",")} FROM ${rows}, runs t WHERE t.id=$4`, [...columns, template]);
  await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,ended_at,created_at,updated_at)
    SELECT gen_random_uuid(),$4,run,1,'succeeded',${at},${at},${at} FROM ${rows}`, [...columns, space]);
  await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
    SELECT message,$4,session,$5,'assistant',repeat('Reply text. ',40),'{}',0,'/',run,${at} FROM ${rows}`, [...columns, space, agent]);
  await db.pool.query(`UPDATE sessions SET head_message_id=item.message FROM ${rows} WHERE sessions.id=item.session`, columns);
  return ids.map(({ session, message }) => ({ session, message }));
}

/** The synthetic daemon on the far side of a real socket: registry calls become frames, frames become its sink. */
async function connectPairedHost(address: string, hostId: string, token: string, hello: object, answer: (prompt: SyntheticAcpPrompt) => Promise<SyntheticAcpAnswer>) {
  const OpenSocket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
  const socket = new OpenSocket(`${address.replace(/^http/, "ws")}/internal/hosts/ws`, { headers: { Authorization: `Bearer ${token}` } });
  const waiting = new Map<string, (reply: ToolReply) => void>();
  let sink: HostFrameSink | undefined, closing = false;
  const send = (frame: HostDaemonFrame) => {
    if (socket.readyState === WebSocket.OPEN) { socket.send(JSON.stringify(frame)); return true; }
    if (!closing) callbacks.droppedFrames++;
    return false;
  };
  const registry = {
    registerConnection: (_host: string, value: HostFrameSink) => { sink = value; return true; },
    unregisterConnection: () => { sink = undefined; },
    receiveOutput: (_host: string, run_id: string, chunk: string, launch_id: string) => send({ type: "output", run_id, chunk, launch_id }),
    receiveLaunched: (_host: string, run_id: string, launch_id: string) => send({ type: "launched", run_id, launch_id }),
    receiveComplete: (_host: string, run_id: string, result: object, launch_id: string) => send({ type: "complete", run_id, launch_id, ...result } as HostDaemonFrame),
    receiveTaskBranchResult: (_host: string, type: string, request_id: string, result: object) => send({ type, request_id, ...result } as HostDaemonFrame),
  } as unknown as HostConnectionRegistry;
  const daemon = new SyntheticAcpHost(registry, hostId, answer).connect();
  const callbacks: RemoteCallbacks = {
    unexpectedCloses: 0,
    droppedFrames: 0,
    tool: (runId, actionId, args) => new Promise(settle => {
      const launch = daemon.launchFrames.get(runId) as { launch_id: string; work_surface?: { run_tool_token?: string } } | undefined;
      if (!launch?.work_surface?.run_tool_token) return settle(UNANSWERED);
      const request_id = randomUUID();
      const answer = (reply: ToolReply) => { clearTimeout(timer); waiting.delete(request_id); settle(reply); };
      const timer = setTimeout(answer, REPLY_LIMIT_MS, UNANSWERED);
      waiting.set(request_id, answer);
      const sent = send({
        type: "run_tool_request", request_id, run_id: runId, launch_id: launch.launch_id, token: launch.work_surface.run_tool_token,
        request: { kind: "call", action_id: actionId, idempotency_key: randomUUID(), arguments: args },
      });
      if (!sent) answer(UNANSWERED);
    }),
    upload: async (runId, name) => {
      const launch = daemon.launchFrames.get(runId) as { launch_id: string };
      const response = await fetch(`${address}/api/v1/hosts/me/runs/${runId}/outputs`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        signal: AbortSignal.timeout(REPLY_LIMIT_MS),
        body: JSON.stringify({ launch_id: launch.launch_id, files: [{ name, content: "result line\n".repeat(200) }] }),
      });
      await response.arrayBuffer();
      return response.status;
    },
    chunk: (prompt, text) => registry.receiveOutput(hostId, prompt.runId, `${JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: prompt.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
    })}\n`, prompt.launchId),
  };
  await within(15_000, "the paired Host's hello", new Promise<void>((ready, refuse) => {
    socket.addEventListener("error", () => refuse(new Error("paired Host socket failed")), { once: true });
    socket.addEventListener("open", () => send({ type: "hello", token, ...hello } as HostDaemonFrame));
    socket.addEventListener("close", () => { if (!closing) callbacks.unexpectedCloses++; for (const settle of [...waiting.values()]) settle(UNANSWERED); refuse(new Error("paired Host socket closed")); });
    socket.addEventListener("message", event => {
      const frame = HostServerFrameSchema.parse(JSON.parse(String(event.data)));
      if (frame.type === "hello_ack") return ready();
      if (frame.type === "error") return refuse(new Error(frame.detail));
      if (frame.type === "run_tool_result") {
        waiting.get(frame.request_id)?.({ status: frame.status, text: frame.text });
        if (frame.acknowledge) send({ type: "run_tool_result_ack", request_id: frame.request_id, run_id: frame.run_id, launch_id: frame.launch_id });
        return;
      }
      sink?.send(frame);
    });
  })).catch(error => { closing = true; socket.close(); throw error; });
  const beat = setInterval(() => send({ type: "heartbeat", ...hello } as HostDaemonFrame), 5_000);
  return {
    callbacks,
    async close() {
      closing = true;
      daemon.disconnect();
      clearInterval(beat);
      if (socket.readyState === WebSocket.CLOSED) return;
      await new Promise<void>(done => { socket.addEventListener("close", () => done(), { once: true }); socket.close(); });
    },
  };
}
