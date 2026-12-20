import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { RuntimeTrial, RuntimeTrialCheck, RuntimeTrialTarget } from "@rainver/protocol";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { agentsModule } from "../src/modules/agents/index.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedAgentWithVersion, seedServerHost, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { HostConnectionRegistry, type HostFrameSink } from "../src/modules/hosts/connectionRegistry.js";
import { resolveProviderCommandStore } from "../src/modules/providers/commands/store.js";
import { ProviderProxyLeaseRegistry } from "../src/modules/providers/proxy/lease.js";
import { startProviderProxyServer } from "../src/modules/providers/proxy/server.js";
import { checkRuntimeTrial, NEW_AGENT_TRIAL, RUNTIME_TRIAL_PROMPT, RuntimeTrials, runtimeTrials, type RuntimeTrialDeps } from "../src/modules/runs/runtimeTrial.js";
import { UsageService } from "../src/modules/usage/service.js";

const SPACE = "d7d7d7d7-0000-4000-8000-000000000001";
const OWNER = "d7d7d7d7-0000-4000-8000-000000000002";
const PROJECT = "d7d7d7d7-0000-4000-8000-000000000003";
const AGENT = "d7d7d7d7-0000-4000-8000-000000000004";
const VERSION = "d7d7d7d7-0000-4000-8000-000000000005";
const HOST = "d7d7d7d7-0000-4000-8000-000000000006";
const OTHER = "d7d7d7d7-0000-4000-8000-000000000007";
const MODEL = "MiniMax-M2";
const KEY = "synthetic-key-never-shown";
const IDENTITY = { spaceId: SPACE, userId: OWNER, agentId: AGENT };
/** Every table a Run, conversation or its results would have landed in. */
const PRODUCT_TABLES = ["runs", "sessions", "messages", "memory_entries", "artifacts", "run_attempts"];

const db = useTestDatabase(import.meta.filename);
let home: string;
let cfg: ServerConfig;
let leases: ProviderProxyLeaseRegistry;
let proxy: Awaited<ReturnType<typeof startProviderProxyServer>>;
let vendor: Server;
let vendorUrl: string;
/** What the service says back. `body` replaces the completion; `stream` sends it the way the vendors' CLIs ask for it. */
let vendorAnswer: { status: number; model: string | null; content?: string; body?: unknown; stream?: boolean; /** Takes the request and never answers. */ hold?: boolean };
let vendorRequests: Array<{ authorization: string | undefined; body: Record<string, unknown> }>;
let deps: RuntimeTrialDeps;
let host: ScriptedHost;
let trials: RuntimeTrials;

type Script = Partial<{
  /** The agent asks before it answers, or starts a tool. */
  act: "permission" | "tool";
  /** Never answers the prompt. */
  hang: boolean;
  reply: string;
  /** Answers without ever calling the bound service. */
  skipService: boolean;
  /** Calls the service on another path, or with more in the body, than one inference. */
  path: string;
  extraBody: Record<string, unknown>;
  /** Claude Code's per-message model, as its wrapper passes on what the API answered. */
  vendorModel: string;
  /** The usage row a wrapper fills from its own configuration. */
  usageModel: string;
  /** The session opens without the bound model in its list. */
  withoutBoundModel: boolean;
  promptError: { code: number; message: string };
  startup_failure: "login_required";
}>;

/** A daemon running an OpenCode-like ACP agent, over the real registry and the real proxy. */
class ScriptedHost implements HostFrameSink {
  sent: Array<Record<string, any>> = [];
  script: Script = {};
  models = [{ value: "opencode/free-one", name: "Free One" }];
  private currentModel = "opencode/free-one";
  constructor(private readonly registry: HostConnectionRegistry) { registry.registerConnection(HOST, this); }
  close(): void {}
  launch() { return this.sent.find((frame) => frame.type === "launch"); }
  prompts() { return this.sent.filter((f) => f.type === "stdin").map((f) => JSON.parse(f.value)).filter((m) => m.method === "session/prompt"); }
  send(frame: Record<string, any>): void {
    this.sent.push(frame);
    queueMicrotask(() => { void this.handle(frame); });
  }
  private out(message: Record<string, unknown>): void {
    this.registry.receiveOutput(HOST, this.launch()!.run_id, `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`, this.launch()!.launch_id);
  }
  private complete(value: Record<string, unknown>): void {
    this.registry.receiveComplete(HOST, this.launch()!.run_id, { timed_out: false, error: null, ...value } as never, this.launch()!.launch_id);
  }
  private async handle(frame: Record<string, any>): Promise<void> {
    if (frame.type === "launch") {
      if (this.script.startup_failure) return this.complete({ exit_code: 1, error: "not signed in", startup_failure: this.script.startup_failure });
      return this.registry.receiveLaunched(HOST, frame.run_id, frame.launch_id);
    }
    if (frame.type === "stdin_close") return this.complete({ exit_code: 0 });
    if (frame.type === "terminate") return this.complete({ exit_code: 143, error: "terminated" });
    if (frame.type !== "stdin") return;
    const message = JSON.parse(frame.value) as { id?: number; method?: string; params?: any };
    const options = () => [{
      id: "model", name: "Model", category: "model", type: "select", currentValue: this.currentModel,
      options: [...this.models, ...(this.script.withoutBoundModel ? [] : [{ value: `rainver_provider/${MODEL}`, name: MODEL }])],
    }];
    if (message.method === "initialize") return this.out({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (message.method === "session/new") return this.out({ id: message.id, result: { sessionId: "trial-session", configOptions: options() } });
    if (message.method === "session/set_config_option") {
      this.currentModel = message.params.value;
      return this.out({ id: message.id, result: { configOptions: options() } });
    }
    if (message.method !== "session/prompt" || this.script.hang) return;
    const update = (value: Record<string, unknown>) => this.out({ method: "session/update", params: { sessionId: "trial-session", update: value } });
    if (this.script.act === "permission") {
      return this.out({ id: 90, method: "session/request_permission", params: { sessionId: "trial-session", toolCall: { toolCallId: "t" }, options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }] } });
    }
    if (this.script.act === "tool") return update({ sessionUpdate: "tool_call", toolCallId: "t", title: "read", status: "pending" });
    if (this.script.promptError) return this.out({ id: message.id, error: this.script.promptError });
    const config = this.launch()!.provider_binding?.files?.find((file: { relative_path: string }) => file.relative_path.endsWith("opencode.json"));
    if (config && !this.script.skipService) {
      const provider = Object.values(JSON.parse(config.contents).provider)[0] as { options: { baseURL: string; apiKey: string } };
      const response = await fetch(`${provider.options.baseURL}${this.script.path ?? "/chat/completions"}`, {
        method: "POST", headers: { authorization: `Bearer ${provider.options.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: message.params.prompt[0].text }], ...this.script.extraBody }),
      }).catch(() => null);
      await response?.text();
      if (!response?.ok) return this.out({ id: message.id, error: { code: -32603, message: `Upstream answered ${response?.status}` } });
    }
    const reply = this.script.reply ?? "OK";
    if (reply) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
    if (this.script.vendorModel) update({ sessionUpdate: "usage_update", used: 12, size: 1000, _meta: { "_claude/model": this.script.vendorModel } });
    const counts = { inputTokens: 12, outputTokens: 1, totalTokens: 13 };
    this.out({ id: message.id, result: { stopReason: "end_turn", ...(this.script.usageModel
      ? { usage: counts, _meta: { quota: { model_usage: [{ model: this.script.usageModel, token_count: counts }] } } } : {}) } });
  }
}

beforeAll(async () => {
  if (!db.available) return;
  home = await mkdtemp(join(tmpdir(), "runtime-trial-"));
  vendor = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; }).on("end", () => {
      vendorRequests.push({ authorization: request.headers.authorization, body: JSON.parse(body) });
      if (vendorAnswer.hold) return;
      const named = vendorAnswer.model ? { model: vendorAnswer.model } : {};
      const content = vendorAnswer.content ?? "OK";
      if (vendorAnswer.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const choice of [{ delta: { role: "assistant", content: "" } }, { delta: { content } }, { delta: {}, finish_reason: "stop" }]) {
          response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", ...named, choices: [{ index: 0, ...choice }] })}\n\n`);
        }
        response.end("data: [DONE]\n\n");
        return;
      }
      response.writeHead(vendorAnswer.status, { "content-type": "application/json" });
      response.end(JSON.stringify(vendorAnswer.body ?? (vendorAnswer.status < 400
        ? { id: "c", object: "chat.completion", ...named, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 } }
        : { error: { message: "refused" } })));
    });
  });
  await new Promise<void>((resolve) => { vendor.listen(0, "127.0.0.1", resolve); });
  vendorUrl = `http://127.0.0.1:${(vendor.address() as { port: number }).port}/v1`;
  cfg = { ...loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), rainverHome: home, providerProxyListenHost: "127.0.0.1", sandboxRunnerServerHost: "127.0.0.1" };
  leases = new ProviderProxyLeaseRegistry();
  // Attribution and recording are production's own: what they write for a trial is part of what is tested.
  proxy = await startProviderProxyServer(cfg, { leaseRegistry: leases });
});

afterAll(async () => {
  if (!db.available) return;
  await proxy?.close();
  vendor?.closeAllConnections();
  vendor?.close();
  await rm(home, { recursive: true, force: true });
});

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["token_usage_events", "policy_decision_records", "model_providers", "credentials", "agent_runtime_profiles", "agent_versions", "agents", "projects", "hosts", "machines", "space_memberships", "users", "spaces"], { cascade: true });
  await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: OWNER, project: PROJECT });
  await seedSpaceMember(db.pool, { space: SPACE, user: OTHER });
  await seedServerHost(db.pool, { id: HOST });
  await seedAgentWithVersion(db.pool, { agent: AGENT, version: VERSION, space: SPACE, owner: OWNER });
  vendorAnswer = { status: 200, model: MODEL };
  vendorRequests = [];
  const connectionRegistry = new HostConnectionRegistry();
  host = new ScriptedHost(connectionRegistry);
  trials = new RuntimeTrials();
  deps = { config: cfg, db: db.pool, connectionRegistry, leaseRegistry: leases };
  await reportCopy({});
});

/** The daemon's last report of the one OpenCode copy this Host has. */
async function reportCopy(patch: Record<string, unknown>): Promise<void> {
  await db.pool.query(`UPDATE hosts SET capabilities_json = $2::jsonb WHERE id = $1`, [HOST, JSON.stringify({
    runtimes: [], versions: {}, installations: { opencode: [{
      id: "managed:2.0.1", version: "2.0.1", logged_in: null, login_unshareable: true, health_check_protocol: "acp",
      options: { config_options: [{ id: "model", name: "Model", category: "model", type: "select", current_value: "opencode/free-one", options: host.models }], commands: [] },
      ...patch,
    }] },
  })]);
}

async function service(patch: Record<string, unknown> = {}): Promise<string> {
  const row = await resolveProviderCommandStore(cfg).createProvider(SPACE, OWNER, {
    name: "MiniMax", provider_type: "openai_compatible", base_url: vendorUrl, openai_compatible_base_url: vendorUrl,
    default_model: MODEL, available_models: [MODEL], api_key: KEY, ...patch,
  }) as { id: string };
  return row.id;
}

const bound = (id: string, model = MODEL): RuntimeTrialTarget => ({
  execution_host_id: HOST, runtime_key: "opencode", runtime_installation: "managed:2.0.1", model_provider_id: id, model,
});
const native = (model: string | null): RuntimeTrialTarget => ({ ...bound("x"), model_provider_id: null, model });

async function start(target: RuntimeTrialTarget, script: Script = {}): Promise<RuntimeTrial> {
  host.script = script;
  const { check } = await checkRuntimeTrial(deps, IDENTITY, target);
  return trials.start(deps, IDENTITY, target, check.fingerprint);
}
async function settled(id: string): Promise<RuntimeTrial> {
  await vi.waitUntil(() => trials.get(IDENTITY, id)?.state !== "running", { timeout: 10_000 });
  return trials.get(IDENTITY, id)!;
}
async function tryIt(target: RuntimeTrialTarget, script: Script = {}): Promise<RuntimeTrial> {
  return settled((await start(target, script)).id);
}
async function usageRows(): Promise<Array<Record<string, unknown>>> {
  return (await db.pool.query(`SELECT * FROM token_usage_events ORDER BY created_at`)).rows;
}
async function productRows(): Promise<number[]> {
  const counts: number[] = [];
  for (const table of PRODUCT_TABLES) counts.push((await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n);
  return counts;
}

describe("the free check", () => {
  it("states the source and who may charge, and contacts neither the Host nor the service", async () => {
    if (!db.available) return;
    const { check } = await checkRuntimeTrial(deps, IDENTITY, bound(await service()));
    expect(check).toMatchObject({
      ready: true, cost: "service_key",
      source: { host_kind: "server", runtime_name: "OpenCode", runtime_version: "2.0.1", service_name: "MiniMax", service_owned: true, model: MODEL },
    });
    expect(check.items.map((item) => [item.stage, item.status])).toEqual([["host", "ok"], ["authorization", "ok"], ["model", "ok"]]);
    expect(host.sent).toEqual([]);
    expect(vendorRequests).toEqual([]);
    expect(JSON.stringify(check)).not.toContain(KEY);
  });

  it("offers OpenCode 2 only what it lists without its unshareable sign-in", async () => {
    if (!db.available) return;
    expect((await checkRuntimeTrial(deps, IDENTITY, native("opencode/free-one"))).check).toMatchObject({ ready: true, cost: "no_sign_in", native_models: host.models });
    await reportCopy({ options: null });
    expect((await checkRuntimeTrial(deps, IDENTITY, native(null))).check).toMatchObject({ ready: false, items: expect.arrayContaining([{ stage: "model", status: "failed", reason: "no_free_model" }]) });
  });

  it("names the part that is missing", async () => {
    if (!db.available) return;
    const id = await service();
    const reasons = async (target: RuntimeTrialTarget) => (await checkRuntimeTrial(deps, IDENTITY, target)).check.items.flatMap((item) => item.reason ? [`${item.stage}:${item.reason}`] : []);
    expect(await reasons(bound(randomUUID()))).toContain("authorization:service_missing");
    expect(await reasons(bound(id, "unlisted-model"))).toEqual(["model:model_not_listed"]);
    expect(await reasons({ ...bound(id), runtime_installation: "managed:1.0.0" })).toContain("host:installation_missing");
    await db.pool.query(`UPDATE hosts SET status = 'revoked' WHERE id = $1`, [HOST]);
    expect(await reasons(bound(id))).toContain("host:host_offline");
  });

  it("changes its fingerprint with the model, the key and the runtime copy", async () => {
    if (!db.available) return;
    const id = await service();
    const print = async (target = bound(id)) => (await checkRuntimeTrial(deps, IDENTITY, target)).check.fingerprint;
    const first = await print();
    expect(await print()).toBe(first);
    expect(await print(bound(id, "another"))).not.toBe(first);
    await resolveProviderCommandStore(cfg).updateProvider(SPACE, OWNER, id, { api_key: "synthetic-key-2" });
    const rekeyed = await print();
    expect(rekeyed).not.toBe(first);
    await reportCopy({ version: "2.0.2" });
    expect(await print()).not.toBe(rekeyed);
  });
});

describe("a person's trial", () => {
  it("passes on the chosen model's answer, sends only the fixed message and writes no product record", async () => {
    if (!db.available) return;
    const before = await productRows();
    const trial = await tryIt(bound(await service()));
    expect(trial).toMatchObject({ state: "passed", model: MODEL, answered_model: MODEL, reply: "OK", may_have_spent: true, reason: null });

    expect(vendorRequests).toEqual([{ authorization: `Bearer ${KEY}`, body: expect.objectContaining({ model: MODEL, messages: [{ role: "user", content: RUNTIME_TRIAL_PROMPT }] }) }]);
    expect(host.prompts()).toHaveLength(1);
    const launch = host.launch()!;
    expect(launch).not.toHaveProperty("workspace_location_id");
    expect(launch.work_surface).toBeUndefined();
    expect(launch.workspace_access).toEqual([]);
    expect(launch.input_resources).toEqual([]);
    expect(launch.isolation).toEqual({ sandbox_mode: "read_only", egress_profile: "default" });
    expect(JSON.stringify(host.sent)).not.toContain(KEY);

    expect(await productRows()).toEqual(before);
    const decision = await db.pool.query(`SELECT actor_id, run_id FROM policy_decision_records WHERE decision = 'allow'`);
    expect(decision.rows).toEqual([{ actor_id: OWNER, run_id: null }]);
  });

  it("revokes its lease when it ends", async () => {
    if (!db.available) return;
    await tryIt(bound(await service()));
    const config = JSON.parse(host.launch()!.provider_binding.files.find((file: { relative_path: string }) => file.relative_path.endsWith("opencode.json")).contents);
    const { baseURL, apiKey } = (Object.values(config.provider)[0] as { options: { baseURL: string; apiKey: string } }).options;
    const late = await fetch(`${baseURL}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ model: MODEL }) });
    expect(late.ok).toBe(false);
    expect(vendorRequests).toHaveLength(1);
  });

  it.each([
    [401, "authorization", "service_key_refused"],
    [404, "model", "model_refused"],
    [429, "request", "quota_or_rate_limit"],
    [500, "request", "service_error"],
  ])("traces the service's %s to %s", async (status, stage, reason) => {
    if (!db.available) return;
    vendorAnswer.status = status;
    expect(await tryIt(bound(await service()))).toMatchObject({ state: "failed", stage, reason });
  });

  it("does not pass an answer from another model, from nowhere, or with nothing in it", async () => {
    if (!db.available) return;
    const id = await service();
    vendorAnswer.model = "cheaper-model";
    expect(await tryIt(bound(id))).toMatchObject({ state: "failed", stage: "model", reason: "model_replaced", answered_model: "cheaper-model" });
    host.sent = [];
    expect(await tryIt(bound(id), { skipService: true })).toMatchObject({ state: "failed", reason: "model_replaced", answered_model: null, may_have_spent: false });
    host.sent = [];
    vendorAnswer.model = MODEL;
    expect(await tryIt(bound(id), { reply: "" })).toMatchObject({ state: "failed", stage: "request", reason: "empty_reply" });
  });

  it("stops before sending anything when the runtime does not offer the model", async () => {
    if (!db.available) return;
    expect(await tryIt(bound(await service()), { withoutBoundModel: true })).toMatchObject({ state: "failed", stage: "model", reason: "model_refused", may_have_spent: false });
    expect(host.prompts()).toEqual([]);
  });

  it.each(["permission", "tool"] as const)("stops at the first %s instead of allowing it", async (act) => {
    if (!db.available) return;
    expect(await tryIt(bound(await service()), { act })).toMatchObject({ state: "failed", stage: "request", reason: "used_tools" });
    expect(JSON.stringify(host.sent)).not.toContain("\"optionId\"");
  });

  it("runs a native model the copy listed, and explains a refused sign-in", async () => {
    if (!db.available) return;
    // OpenCode says nothing of which model wrote the reply, so a reply alone is not a pass.
    expect(await tryIt(native("opencode/free-one"))).toMatchObject({ state: "unverified", stage: "model", reason: "model_unconfirmed", answered_model: null, reply: "OK", may_have_spent: true });
    expect(vendorRequests).toEqual([]);
    expect(await usageRows()).toEqual([]);
    host.sent = [];
    expect(await tryIt(native("opencode/free-one"), { startup_failure: "login_required" })).toMatchObject({ state: "failed", stage: "authorization", reason: "login_unshareable", may_have_spent: false });
  });

  it("is one at a time: a second click joins it, another draft waits, and it can be stopped", async () => {
    if (!db.available) return;
    const target = bound(await service());
    const first = await start(target, { hang: true });
    expect((await start(target, { hang: true })).id).toBe(first.id);
    await expect(start(native("opencode/free-one"), { hang: true })).rejects.toMatchObject({ statusCode: 409, responseBody: { code: "runtime_trial_busy" } });
    await vi.waitUntil(() => host.prompts().length === 1);
    expect(trials.cancel({ ...IDENTITY, userId: OTHER }, first.id)).toBeNull();
    expect(trials.cancel(IDENTITY, first.id)).toBe("stopped");
    expect(await settled(first.id)).toMatchObject({ state: "cancelled", reason: null });
    expect(host.prompts()).toHaveLength(1);
    expect(trials.get({ ...IDENTITY, userId: OTHER }, first.id)).toBeNull();
  });

  it("is stopped when the form that started it is left, and only with the last form waiting for it", async () => {
    if (!db.available) return;
    const target = bound(await service());
    const { check } = await checkRuntimeTrial(deps, IDENTITY, target);
    const from = (holder?: string) => trials.start(deps, IDENTITY, target, check.fingerprint, holder);
    host.script = { hang: true };
    const first = await from("left");
    // The same person asks again elsewhere before the first form's leaving arrives.
    expect((await from("new")).id).toBe(first.id);
    expect(trials.cancel(IDENTITY, first.id, "left")).toBe("still_held");
    // Leaving twice, or with a name that never held it, takes nothing from the one still waiting.
    expect(trials.cancel(IDENTITY, first.id, "left")).toBe("still_held");
    expect(trials.cancel({ ...IDENTITY, userId: OTHER }, first.id, "new")).toBeNull();
    expect(trials.cancel({ ...IDENTITY, spaceId: randomUUID() }, first.id, "new")).toBeNull();
    expect(trials.get(IDENTITY, first.id)?.state).toBe("running");
    await vi.waitUntil(() => host.prompts().length === 1);
    expect(trials.cancel(IDENTITY, first.id, "new")).toBe("stopped");
    // Nobody joins a trial that is ending: what was asked for now is not answered with another's stop.
    await expect(from("next")).rejects.toMatchObject({ statusCode: 409, responseBody: { code: "runtime_trial_busy" } });
    expect(await settled(first.id)).toMatchObject({ state: "cancelled" });

    host.sent = [];
    const second = await from("next");
    expect(second.id).not.toBe(first.id);
    // A late leaving of the earlier trial does not reach the new one.
    expect(trials.cancel(IDENTITY, first.id, "left")).toBe("stopped");
    expect(trials.get(IDENTITY, second.id)?.state).toBe("running");
    // A caller that names no form is never stopped by one that leaves, and Stop stops it for everyone.
    expect((await from()).id).toBe(second.id);
    expect(trials.cancel(IDENTITY, second.id, "next")).toBe("still_held");
    expect(trials.cancel(IDENTITY, second.id)).toBe("stopped");
    expect(await settled(second.id)).toMatchObject({ state: "cancelled" });
  });

  it("sends nothing and spends nothing when it is stopped before the Host was asked", async () => {
    if (!db.available) return;
    const target = bound(await service());
    const { check } = await checkRuntimeTrial(deps, IDENTITY, target);
    const trial = await trials.start(deps, IDENTITY, target, check.fingerprint, "left");
    expect(trials.cancel(IDENTITY, trial.id, "left")).toBe("stopped");
    expect(await settled(trial.id)).toMatchObject({ state: "cancelled", may_have_spent: false });
    expect(host.launch()).toBeUndefined();
    expect(vendorRequests).toEqual([]);
  });

  it("says a service that was asked may still charge for a trial stopped while it answers", async () => {
    if (!db.available) return;
    vendorAnswer.hold = true;
    const trial = await start(bound(await service()));
    await vi.waitUntil(() => vendorRequests.length === 1);
    expect(trials.cancel(IDENTITY, trial.id)).toBe("stopped");
    expect(await settled(trial.id)).toMatchObject({ state: "cancelled", may_have_spent: true });
  });

  it("ends by itself when nothing answers", async () => {
    if (!db.available) return;
    deps = { ...deps, timeoutMs: 300 };
    expect(await tryIt(bound(await service()), { hang: true })).toMatchObject({ state: "failed", stage: "request", reason: "timed_out" });
  });

  it("refuses a source that changed after it was shown, or is not ready", async () => {
    if (!db.available) return;
    const id = await service();
    const { check } = await checkRuntimeTrial(deps, IDENTITY, bound(id));
    await resolveProviderCommandStore(cfg).updateProvider(SPACE, OWNER, id, { api_key: "synthetic-key-2" });
    await expect(trials.start(deps, IDENTITY, bound(id), check.fingerprint)).rejects.toMatchObject({ statusCode: 409, responseBody: { code: "runtime_trial_outdated" } });
    await expect(start({ ...bound(id), runtime_installation: "managed:1.0.0" })).rejects.toMatchObject({ statusCode: 422 });
    expect(host.sent).toEqual([]);
  });

});

describe("whose spend a trial is", () => {
  // The Agent is shared with the Space and owned by OWNER; the person trying it is OTHER.
  const person = { ...IDENTITY, userId: OTHER };
  async function tryAs(target: RuntimeTrialTarget): Promise<RuntimeTrial> {
    host.sent = [];
    const { check } = await checkRuntimeTrial(deps, person, target);
    const { id } = await trials.start(deps, person, target, check.fingerprint);
    await vi.waitUntil(() => trials.get(person, id)?.state !== "running", { timeout: 10_000 });
    return trials.get(person, id)!;
  }

  it.each([false, true])("records it for the person alone, whatever the Agent's visibility (streamed: %s)", async (stream) => {
    if (!db.available) return;
    expect((await db.pool.query(`SELECT visibility, owner_user_id FROM agents WHERE id = $1`, [AGENT])).rows).toEqual([{ visibility: "space_shared", owner_user_id: OWNER }]);
    vendorAnswer.stream = stream;
    expect(await tryAs(bound(await service()))).toMatchObject({ state: "passed" });
    await vi.waitUntil(async () => (await usageRows()).length > 0);
    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      owner_user_id: OTHER, subject_user_id: OTHER, visibility: "private", access_level: "full",
      meter_subject_type: "user", meter_subject_id: OTHER, task: "runtime_trial", source_type: "provider_proxy", model: MODEL,
      agent_id: null, run_id: null, root_run_id: null, parent_run_id: null, run_group_id: null, session_id: null,
      project_id: null, project_folder_id: null, source_resource_type: null, source_resource_id: null,
      ...(stream ? {} : { input_tokens: 12, output_tokens: 1 }),
    });
    // Nothing recorded leads back to the Agent or the trial's own id.
    expect(JSON.stringify(rows[0])).not.toContain(AGENT);

    const service_ = UsageService.fromConfig(cfg);
    const seenBy = async (userId: string) => (await service_.events({ spaceId: SPACE, userId }, { view: "all_visible" }) as { total: number }).total;
    expect(await seenBy(OTHER)).toBe(1);
    expect(await seenBy(OWNER)).toBe(0);
  });
});

describe("what counts as the chosen model answering", () => {
  const completion = (patch: Record<string, unknown>, choice: Record<string, unknown> = {}) => ({
    id: "c", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop", ...choice }], ...patch,
  });

  it("reads a streamed answer and takes the service's dated or prefixed name for the same model", async () => {
    if (!db.available) return;
    vendorAnswer = { status: 200, model: `minimax/${MODEL}-20260102`, stream: true };
    expect(await tryIt(bound(await service()))).toMatchObject({ state: "passed", answered_model: `minimax/${MODEL}-20260102` });
  });

  it.each([
    ["does not name a model", { model: null }],
    ["answered 200 with no generation", { body: { object: "list", model: MODEL, data: [{ id: MODEL }] } }],
    ["answered 200 with an error", { body: { ...completion({}), error: { message: "overloaded" } } }],
    ["did not finish", { body: completion({}, { finish_reason: null }) }],
    ["answered with nothing in it", { body: completion({}, { message: { role: "assistant", content: "" } }) }],
    ["wrote something else than the reply", { content: "a title" }],
  ])("does not pass when the service %s", async (_case, answer) => {
    if (!db.available) return;
    vendorAnswer = { status: 200, model: MODEL, ...answer };
    expect(await tryIt(bound(await service()))).toMatchObject({ state: "unverified", stage: "model", reason: "model_unconfirmed", may_have_spent: true });
  });

  it("does not take a later version for the one chosen", async () => {
    if (!db.available) return;
    vendorAnswer.model = "claude-sonnet-4-5-20250929";
    const id = await service({ default_model: MODEL, available_models: [MODEL, "claude-sonnet-4"] });
    const requested = "claude-sonnet-4";
    host.models = [...host.models, { value: `rainver_provider/${requested}`, name: requested }];
    expect(await tryIt(bound(id, requested), { extraBody: { model: requested } })).toMatchObject({ state: "failed", reason: "model_replaced", answered_model: "claude-sonnet-4-5-20250929" });
  });

  it.each([
    ["a hosted tool", { extraBody: { tools: [{ type: "web_search" }] } }],
    ["another model", { extraBody: { model: "other-model" } }],
    ["a field the trial does not know", { extraBody: { web_search_options: {} } }],
  ])("stops a request for %s before the service, and does not blame the service", async (_case, script) => {
    if (!db.available) return;
    expect(await tryIt(bound(await service()), script)).toMatchObject({ state: "failed", stage: "request", reason: "request_not_allowed", may_have_spent: false });
    expect(vendorRequests).toEqual([]);
  });

  it("admits no request but inference on its lease", async () => {
    if (!db.available) return;
    expect(await tryIt(bound(await service()), { path: "/files" })).toMatchObject({ state: "failed", may_have_spent: false });
    expect(vendorRequests).toEqual([]);
  });

  it("holds a native answer to the model the vendor named, not to what the runtime was set to", async () => {
    if (!db.available) return;
    const target = native("opencode/free-one");
    expect(await tryIt(target, { usageModel: "opencode/free-one" })).toMatchObject({ state: "unverified", answered_model: null });
    host.sent = [];
    expect(await tryIt(target, { vendorModel: "free-two" })).toMatchObject({ state: "failed", reason: "model_replaced", answered_model: "free-two" });
    host.sent = [];
    expect(await tryIt(target, { vendorModel: "free-one" })).toMatchObject({ state: "passed", answered_model: "free-one" });
    host.sent = [];
    expect(await tryIt(native(null), { vendorModel: "free-one" })).toMatchObject({ state: "passed", answered_model: "free-one" });
  });
});

describe("the routes", () => {
  let app: FastifyInstance;
  const as = (userId: string) => __setAuthIdentityForTests({ userId, spaceId: SPACE });
  beforeEach(() => { if (db.available) app = buildModuleServer(cfg, [agentsModule]); });

  it("answer only someone who may change this Agent's runtime", async () => {
    if (!db.available) return;
    const target = bound(await service());
    const query = new URLSearchParams(target as unknown as Record<string, string>).toString();
    const base = `/api/v1/agents/${AGENT}/runtime-trials`;
    as(OTHER);
    expect((await app.inject({ method: "GET", url: `${base}/check?${query}` })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: base, payload: { target, fingerprint: "x" } })).statusCode).toBe(404);
    as(OWNER);
    const checked = await app.inject({ method: "GET", url: `${base}/check?${query}` });
    expect(checked.statusCode).toBe(200);
    // This process's own registry has no such Host connected.
    expect(checked.json<RuntimeTrialCheck>()).toMatchObject({ ready: false, items: expect.arrayContaining([{ stage: "host", status: "failed", reason: "host_offline" }]) });
    expect((await app.inject({ method: "POST", url: base, payload: { target, fingerprint: checked.json().fingerprint } })).json()).toMatchObject({ code: "runtime_trial_not_ready" });
    expect((await app.inject({ method: "POST", url: base, payload: { target: { ...target, model: null }, fingerprint: "x" } })).statusCode).toBe(422);
    expect((await app.inject({ method: "GET", url: `${base}/${randomUUID()}` })).statusCode).toBe(404);
    __setAuthIdentityForTests(null);
    await app.close();
  });

  it("try a source for an Agent not created yet in the Space it would be placed in, and write none", async () => {
    if (!db.available) return;
    const team = "d7d7d7d7-0000-4000-8000-000000000011", teamProject = "d7d7d7d7-0000-4000-8000-000000000012", secondOwner = "d7d7d7d7-0000-4000-8000-000000000013";
    await seedSpaceOwnerProject(db.pool, { space: team, owner: secondOwner, project: teamProject, spaceType: "team" });
    await db.pool.query(`INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,'member','active',now(),now())`, [randomUUID(), team, OWNER]);
    const personal = bound(await service());
    const base = "/api/v1/agents/new/runtime-trials";
    const check = (target: RuntimeTrialTarget, project = "") =>
      app.inject({ method: "GET", url: `${base}/check?${new URLSearchParams(target as unknown as Record<string, string>)}${project && `&project_id=${project}`}` });
    const authorization = (response: { json: () => RuntimeTrialCheck }) => response.json().items.find((item) => item.stage === "authorization");

    // The team's page is open, yet without a Project the Agent would be personal: so is the service it may use.
    __setAuthIdentityForTests({ userId: OWNER, spaceId: team });
    const outside = await check(personal);
    expect(outside.statusCode, outside.body).toBe(200);
    expect(authorization(outside)).toEqual({ stage: "authorization", status: "ok", reason: null });
    // A Project the person cannot write in admits neither half, whatever the source.
    expect((await check(personal, teamProject)).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `${base}?project_id=${teamProject}`, payload: { target: personal, fingerprint: "x" } })).statusCode).toBe(404);
    // Its writer is in the team's Space, where the personal service was never shared.
    __setAuthIdentityForTests({ userId: secondOwner, spaceId: team });
    expect(authorization(await check(personal, teamProject))).toEqual({ stage: "authorization", status: "failed", reason: "service_missing" });
    expect((await app.inject({ method: "POST", url: base, payload: { target: personal, fingerprint: "x" } })).statusCode).toBe(409);

    __setAuthIdentityForTests(null);
    await app.close();
  });

  it("pass on which form starts and leaves a trial, in the Space it was started in, whatever Space is open", async () => {
    if (!db.available) return;
    const cancel = vi.spyOn(runtimeTrials, "cancel"), begin = vi.spyOn(runtimeTrials, "start");
    try {
      const target = bound(await service()), id = randomUUID(), base = "/api/v1/agents/new/runtime-trials";
      const owner = { spaceId: SPACE, userId: OWNER, agentId: NEW_AGENT_TRIAL };
      as(OWNER);
      begin.mockResolvedValue({ id } as RuntimeTrial);
      expect((await app.inject({ method: "POST", url: `${base}?project_id=${PROJECT}`, payload: { target, fingerprint: "f", holder: "form" } })).statusCode).toBe(202);
      expect(begin).toHaveBeenCalledWith(expect.anything(), owner, target, "f", "form");
      const leave = (query: string) => app.inject({ method: "DELETE", url: `${base}/${id}?project_id=${PROJECT}${query}` });
      cancel.mockReturnValueOnce("still_held").mockReturnValueOnce("stopped").mockReturnValueOnce("stopped").mockReturnValueOnce(null);
      const held = await leave("&holder=form");
      expect([held.statusCode, held.json()]).toEqual([200, { still_held: true }]);
      expect((await leave("&holder=form")).statusCode).toBe(204);
      // As older clients stop it: for everyone.
      expect((await leave("")).statusCode).toBe(204);
      expect((await leave("")).statusCode).toBe(404);
      expect(cancel.mock.calls).toEqual([[owner, id, "form"], [owner, id, "form"], [owner, id, undefined], [owner, id, undefined]]);
    } finally {
      cancel.mockRestore(); begin.mockRestore();
      __setAuthIdentityForTests(null);
      await app.close();
    }
  });

  it("run that trial for the person alone, without an Agent, a Run or a conversation", async () => {
    if (!db.available) return;
    const draft = { spaceId: SPACE, userId: OWNER, agentId: NEW_AGENT_TRIAL };
    const target = bound(await service());
    const agents = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM agents`)).rows[0].n;
    const before = [await productRows(), await agents()];
    const { check } = await checkRuntimeTrial(deps, draft, target);
    const { id } = await trials.start(deps, draft, target, check.fingerprint);
    // Neither another person nor an Agent's own page reads it.
    expect(trials.get({ ...draft, userId: OTHER }, id)).toBeNull();
    expect(trials.get(IDENTITY, id)).toBeNull();
    await vi.waitUntil(() => trials.get(draft, id)?.state !== "running", { timeout: 10_000 });
    expect(trials.get(draft, id)).toMatchObject({ state: "passed", answered_model: MODEL });
    expect([await productRows(), await agents()]).toEqual(before);
    await vi.waitUntil(async () => (await usageRows()).length > 0);
    expect(await usageRows()).toMatchObject([{ owner_user_id: OWNER, space_id: SPACE, visibility: "private", task: "runtime_trial", agent_id: null, run_id: null, session_id: null }]);
    await app.close();
  });
});
