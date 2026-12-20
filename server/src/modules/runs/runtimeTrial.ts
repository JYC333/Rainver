import { createHash, randomUUID } from "node:crypto";
import {
  RuntimeTrialCheckSchema,
  type RuntimeTrial,
  type RuntimeTrialCheck,
  type RuntimeTrialCheckItem,
  type RuntimeTrialReason,
  type RuntimeTrialStage,
  type RuntimeTrialTarget,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { normalizeHostCapabilities } from "../hosts/capabilities.js";
import { isRemoteDispatchEligible } from "../hosts/runtimeEligibility.js";
import { sharedHostConnectionRegistry, type HostConnectionRegistry } from "../hosts/connectionRegistry.js";
import { providerNetworkBinding } from "../networkProfiles/repository.js";
import type { CredentialSpendDeps } from "../policy/credentialSpend.js";
import { resolveProvidersDbPort } from "../providers/dbReader.js";
import type { ProviderProxyTrialEvent } from "../providers/proxy/generationEvidence.js";
import type { ProviderProxyLeaseRegistry } from "../providers/proxy/lease.js";
import { runtimeProviderEgressDestination } from "../retrieval/egress/egressPolicy.js";
import { readSpaceRetrievalSettings } from "../retrieval/settings.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { AcpRuntimeAdapter } from "../runtimeAdapters/acpRuntimeAdapter.js";
import { getLocalCliRuntimeAdapterSpec } from "../runtimeAdapters/index.js";
import { managedHostEgressTransport, readInstanceOperationsPolicy } from "../settings/index.js";
import { renderCliCommand } from "./cliCommandRendering.js";
import { withAcpModelSelection, withStrictHostSelections, type AcpSessionConfigSelection } from "./cliConversationProtocol.js";
import { redactEvidenceText } from "./evidenceRedaction.js";
import { hostProviderProxyBaseUrl } from "./hostProviderProxyAddress.js";
import type { CliStdioController } from "./localCliExecution.js";
import { REMOTE_HOST_ACP_CWD_PLACEHOLDER, RemoteWsCliCommandExecutor } from "./remoteHostCliAdapter.js";
import {
  buildRemoteProviderBinding,
  buildUnboundRuntimeProfile,
  providerLeaseTarget,
  RemoteProviderBindingError,
  type RemoteProviderBinding,
} from "./remoteProviderBinding.js";
import { boundModelEvidence, nativeModelEvidence } from "./trialModelEvidence.js";

/** The whole message. Nothing of the Space, the Agent or the person is added to it. */
export const RUNTIME_TRIAL_PROMPT = "Reply with the single word OK. Do not use any tools.";
export const RUNTIME_TRIAL_TIMEOUT_MS = 120_000;
/** A stop the Host never confirms is given up after the executor's own bounded wait; results are kept this long. */
const RESULT_TTL_MS = 10 * 60_000;
const REPLY_MAX_CHARS = 200;
const DETAIL_MAX_CHARS = 400;

/** `agentId` is only a name for the person's one trial at a time and its throwaway profile directory; no row is read by it. */
export interface RuntimeTrialIdentity { spaceId: string; userId: string; agentId: string }
/** Stands for the Agent a person is still creating: never an id, and no Agent is written for it. */
export const NEW_AGENT_TRIAL = "new";

export interface RuntimeTrialDeps {
  config: ServerConfig;
  db: Queryable;
  connectionRegistry?: HostConnectionRegistry;
  leaseRegistry?: ProviderProxyLeaseRegistry;
  enforcer?: CredentialSpendDeps["enforcer"];
  timeoutMs?: number;
}

interface Checked {
  check: RuntimeTrialCheck;
  strict: boolean;
  /** The session option a native model is chosen through. */
  nativeModelOption: string | null;
}

/**
 * The free half: what the database and the Host's last report already say
 * about this choice. No message, no model call and no vendor request leaves.
 */
export async function checkRuntimeTrial(deps: RuntimeTrialDeps, identity: RuntimeTrialIdentity, target: RuntimeTrialTarget): Promise<Checked> {
  const spec = getLocalCliRuntimeAdapterSpec(target.runtime_key);
  if (!spec || spec.implementation_status !== "implemented" || spec.invocation.protocol !== "acp") {
    throw new HttpError(422, `Runtime '${target.runtime_key}' is not a registered ACP runtime`);
  }
  const host = (await deps.db.query<{
    id: string; name: string; kind: string; status: string; owner_user_id: string | null; capabilities_json: unknown; provider_proxy_base_url: string | null;
  }>(
    `SELECT id, name, kind, status, owner_user_id, capabilities_json, provider_proxy_base_url FROM hosts WHERE id = $1 LIMIT 1`,
    [target.execution_host_id],
  )).rows[0];
  // The same line a Profile save draws (B63): the built-in Host, or the person's own paired one.
  if (!host || (host.kind !== "server" && host.owner_user_id !== identity.userId)) throw new HttpError(404, "Host not found");

  const items: RuntimeTrialCheckItem[] = [];
  const add = (stage: RuntimeTrialStage, status: RuntimeTrialCheckItem["status"], reason: RuntimeTrialReason | null = null) => { items.push({ stage, status, reason }); };
  const registry = deps.connectionRegistry ?? sharedHostConnectionRegistry;
  const installation = normalizeHostCapabilities(host.capabilities_json).installations[target.runtime_key]
    ?.find((copy) => copy.id === target.runtime_installation) ?? null;
  const online = host.status !== "revoked" && registry.isOnline(host.id);
  if (!online) add("host", "failed", "host_offline");
  else if (!installation) add("host", "failed", "installation_missing");
  else if (!isRemoteDispatchEligible(target.runtime_key)) add("host", "failed", "runtime_unsupported");

  const modelOption = installation?.options?.config_options.find((option) => option.category === "model" && option.type === "select");
  const nativeModels = modelOption?.type === "select" ? modelOption.options.map(({ value, name }) => ({ value, name })) : [];
  let cost: RuntimeTrialCheck["cost"];
  let service: { name: string; owned: boolean } | null = null;
  let serviceFacts: unknown = null;

  if (target.model_provider_id !== null) {
    cost = "service_key";
    const providers = resolveProvidersDbPort(deps.config);
    const row = providers ? await providers.getProvider(identity.spaceId, null, target.model_provider_id) as Record<string, unknown> | null : null;
    if (!row) add("authorization", "failed", "service_missing");
    else {
      service = { name: String(row.name ?? ""), owned: row.owner_user_id === identity.userId };
      try {
        const lease = providerLeaseTarget(target.runtime_key, row, { model: target.model });
        const network = await providerNetworkBinding(deps.db, identity.spaceId, target.model_provider_id, lease.upstreamBaseUrl);
        const local = network.route === "direct" && runtimeProviderEgressDestination(target.runtime_key, {
          space_id: String(row.home_space_id ?? row.space_id ?? ""), provider_type: String(row.provider_type ?? ""), base_url: row.base_url as string | null,
          deployment: row.deployment === "trusted_local" ? "trusted_local" : "cloud",
          config_json: { claude_compatible_base_url: row.claude_compatible_base_url, openai_compatible_base_url: row.openai_compatible_base_url },
          default_model: row.default_model as string | null, model: target.model,
        }, identity.spaceId) === "local_provider";
        if (local) cost = "local_service";
        const egress = local || (await readSpaceRetrievalSettings(deps.db, identity.spaceId)).externalEgressEnabled;
        const secret = (await deps.db.query<{ updated_at: string }>(
          `SELECT c.updated_at::text AS updated_at FROM model_providers p JOIN credentials c ON c.id = p.credential_id WHERE p.id = $1`, [target.model_provider_id],
        )).rows[0]?.updated_at ?? null;
        serviceFacts = [row.updated_at, lease.upstreamBaseUrl, network.digest, network.route, row.deployment, egress, secret];
        if (!egress) add("authorization", "failed", "egress_disabled");
        // A self-hosted service may need no key, so a missing one is only a reason to look.
        else add("authorization", row.has_api_key === true ? "ok" : "unknown", row.has_api_key === true ? null : "service_key_missing");
        if (online && !hostProviderProxyBaseUrl(host, deps.config)) add("host", "failed", "proxy_unreachable");
        const listed = lease.availableModels.includes(target.model!) || row.default_model === target.model;
        add("model", listed ? "ok" : "unknown", listed ? null : "model_not_listed");
      } catch (error) {
        if (!(error instanceof RemoteProviderBindingError)) throw error;
        add("authorization", "failed", "service_incompatible");
      }
    }
  } else {
    const unshareable = installation?.login_unshareable === true;
    cost = unshareable ? "no_sign_in" : "host_account";
    if (installation) {
      if (unshareable) {
        // Its account cannot reach an isolated session: only what it listed without one is left.
        if (nativeModels.length === 0) add("model", "failed", "no_free_model");
        else add("authorization", "ok");
      } else if (installation.logged_in === true) add("authorization", "ok");
      // Some models may work without an account, so this is said, not refused.
      else add("authorization", "unknown", installation.logged_in === false ? "not_signed_in" : "login_unknown");
      if (target.model !== null) {
        const listed = nativeModels.some((model) => model.value === target.model);
        add("model", listed ? "ok" : "failed", listed ? null : "model_not_listed");
      }
    }
  }
  if (!items.some((item) => item.stage === "host")) items.unshift({ stage: "host", status: "ok", reason: null });

  const ready = !items.some((item) => item.status === "failed");
  const facts = [target.execution_host_id, target.runtime_key, target.runtime_installation, target.model_provider_id, target.model,
    host.kind, host.provider_proxy_base_url, installation?.version ?? null, installation?.runtime_version ?? null, installation?.logged_in ?? null,
    installation?.login_unshareable === true, cost, serviceFacts];
  return {
    strict: host.kind === "server",
    nativeModelOption: modelOption?.id ?? null,
    check: RuntimeTrialCheckSchema.parse({
      fingerprint: createHash("sha256").update(JSON.stringify(facts)).digest("hex"),
      ready,
      items,
      source: {
        host_id: host.id, host_name: host.name, host_kind: host.kind === "server" ? "server" : "remote",
        runtime_key: target.runtime_key, runtime_name: spec.display_name,
        runtime_version: installation?.runtime_version ?? installation?.version ?? null,
        service_name: service?.name ?? null, service_owned: service?.owned ?? null, model: target.model,
      },
      cost,
      native_models: target.model_provider_id === null ? nativeModels : [],
    }),
  };
}

interface TrialRecord {
  owner: string;
  trial: RuntimeTrial;
  /** The forms waiting for it. A start that names none counts as one that never leaves. */
  holders: Set<string>;
  /** Asked to stop but not ended yet: nobody joins it any more. */
  stopping: boolean;
  stop: (reason: "cancelled") => void;
  expiresAt: number;
}
const UNNAMED_HOLDER = "";

/**
 * The person's explicit trial, kept only in this process. It is no Run: no
 * `runs` row, conversation, Memory or Artifact is written, and a restart
 * forgets it. One at a time for a person and Agent, so a second click never
 * sends a second message.
 */
export class RuntimeTrials {
  private readonly records = new Map<string, TrialRecord>();

  async start(deps: RuntimeTrialDeps, identity: RuntimeTrialIdentity, target: RuntimeTrialTarget, fingerprint: string, holder: string = UNNAMED_HOLDER): Promise<RuntimeTrial> {
    this.prune();
    const owner = ownerKey(identity);
    const active = this.activeFor(owner);
    if (active) return this.joinOrBusy(active, fingerprint, holder);
    const checked = await checkRuntimeTrial(deps, identity, target);
    // What would be spent must be what the person was just shown.
    if (checked.check.fingerprint !== fingerprint) throw new HttpError(409, "The model source changed since it was checked", { detail: "The model source changed since it was checked", code: "runtime_trial_outdated" });
    if (!checked.check.ready) throw new HttpError(422, "This model source is not ready to try", { detail: "This model source is not ready to try", code: "runtime_trial_not_ready" });
    // A second request may have started one while this one was being checked.
    const raced = this.activeFor(owner);
    if (raced) return this.joinOrBusy(raced, fingerprint, holder);

    const id = randomUUID();
    const stop = new AbortController();
    const record: TrialRecord = {
      owner,
      holders: new Set([holder]),
      stopping: false,
      stop: (reason) => stop.abort(reason),
      expiresAt: Number.POSITIVE_INFINITY,
      trial: {
        id, state: "running", fingerprint, model: target.model, answered_model: null, reply: null, stage: null, reason: null, detail: null,
        may_have_spent: false, started_at: new Date().toISOString(), finished_at: null,
      },
    };
    this.records.set(id, record);
    void runTrial(deps, identity, target, checked, id, stop, (patch) => { Object.assign(record.trial, patch); })
      // The reason only: a vendor's text belongs to the person's own result, not to the server log.
      .catch((error: unknown) => {
        console.warn(`[runtime-trial] ${error instanceof Error ? error.name : "error"}`);
        return failed("host", "host_start_failed", null);
      })
      .then((outcome) => {
        Object.assign(record.trial, outcome, { finished_at: new Date().toISOString() });
        record.expiresAt = Date.now() + RESULT_TTL_MS;
      });
    return { ...record.trial };
  }

  get(identity: RuntimeTrialIdentity, id: string): RuntimeTrial | null {
    this.prune();
    const record = this.records.get(id);
    return record && record.owner === ownerKey(identity) ? { ...record.trial } : null;
  }

  /**
   * Stops it: for everyone when the person says so, or, when one form is left
   * (`holder`), only if no other form is waiting for it. Null: not theirs.
   */
  cancel(identity: RuntimeTrialIdentity, id: string, holder?: string): "stopped" | "still_held" | null {
    const record = this.records.get(id);
    if (!record || record.owner !== ownerKey(identity)) return null;
    if (record.trial.state !== "running" || record.stopping) return "stopped";
    if (holder !== undefined) {
      record.holders.delete(holder);
      if (record.holders.size > 0) return "still_held";
    }
    record.stopping = true;
    record.stop("cancelled");
    return "stopped";
  }

  private activeFor(owner: string): TrialRecord | null {
    return [...this.records.values()].find((record) => record.owner === owner && record.trial.state === "running") ?? null;
  }

  private joinOrBusy(active: TrialRecord, fingerprint: string, holder: string): RuntimeTrial {
    if (active.trial.fingerprint === fingerprint && !active.stopping) {
      active.holders.add(holder);
      return { ...active.trial };
    }
    throw new HttpError(409, "Another trial is still running", { detail: "Another trial is still running", code: "runtime_trial_busy" });
  }

  private prune(): void {
    for (const [id, record] of this.records) if (record.expiresAt <= Date.now()) this.records.delete(id);
  }
}

export const runtimeTrials = new RuntimeTrials();

type Outcome = Partial<RuntimeTrial> & Pick<RuntimeTrial, "state">;

function failed(stage: RuntimeTrialStage, reason: RuntimeTrialReason, detail: string | null): Outcome {
  return { state: "failed", stage, reason, detail: detail ? redactEvidenceText(detail)!.slice(0, DETAIL_MAX_CHARS) : null };
}

async function runTrial(
  deps: RuntimeTrialDeps,
  identity: RuntimeTrialIdentity,
  target: RuntimeTrialTarget,
  { check, strict, nativeModelOption }: Checked,
  trialId: string,
  stop: AbortController,
  patch: (value: Partial<RuntimeTrial>) => void,
): Promise<Outcome> {
  const spec = getLocalCliRuntimeAdapterSpec(target.runtime_key)!;
  const registry = deps.connectionRegistry ?? sharedHostConnectionRegistry;
  const timeoutMs = deps.timeoutMs ?? RUNTIME_TRIAL_TIMEOUT_MS;
  const events: ProviderProxyTrialEvent[] = [];
  // Its own CLI profile and working directory, both inside this launch's directory on the Host and deleted with it:
  // no session, memory or file of the Agent's is read, and none is left for it to find.
  const scope = { agent_id: identity.agentId, container_kind: "run" as const, container_id: trialId };
  let binding: RemoteProviderBinding | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onStop = () => { registry.sendTerminate(target.execution_host_id, trialId, false); };
  try {
    if (target.model_provider_id !== null) {
      try {
        binding = await buildRemoteProviderBinding({
          config: deps.config,
          db: deps.db,
          enforcer: deps.enforcer,
          leaseRegistry: deps.leaseRegistry,
          run: {
            id: trialId, space_id: identity.spaceId, agent_id: identity.agentId, model_override_json: {}, contract_snapshot_json: {}, trigger_origin: "manual",
            session_id: null, parent_run_id: null, root_run_id: null, run_group_id: null, project_id: null, project_folder_id: null,
          },
          hostId: target.execution_host_id,
          runtimeKey: target.runtime_key,
          binding: { provider_id: target.model_provider_id, model: target.model },
          scope,
          ttlSeconds: Math.ceil(timeoutMs / 1000) + 30,
          person: {
            user_id: identity.userId,
            on_trial_event: (event) => {
              events.push(event);
              // Counted from the send: a service that never answers may still charge.
              if (event.kind === "sent") patch({ may_have_spent: true });
            },
          },
        });
      } catch (error) {
        if (!(error instanceof RemoteProviderBindingError)) throw error;
        if (error.code === "provider_proxy_not_reachable") return failed("host", "proxy_unreachable", null);
        return failed("authorization", error.code === "policy_denied_runtime_use_credential" ? "spend_denied"
          : error.code === "model_provider_not_found" ? "service_missing" : "service_incompatible", error.message);
      }
    }
    let frame;
    try {
      frame = binding?.frame ?? buildUnboundRuntimeProfile(target.runtime_key, scope);
    } catch (error) {
      if (!(error instanceof RemoteProviderBindingError)) throw error;
      return failed("host", "runtime_unsupported", error.message);
    }
    const rendered = await renderCliCommand(spec, {
      executable: spec.executable.command, prompt: "", mode: "headless", model: null, permission_bypass: false, risk_level: "low",
      project_folder_id: null, sandbox_cwd: REMOTE_HOST_ACP_CWD_PLACEHOLDER, resume_session_id: null, required_sandbox_level: null,
    });
    const nativeChoice: AcpSessionConfigSelection[] = !binding && target.model !== null && nativeModelOption
      ? [{ id: nativeModelOption, type: "select", value: target.model, category: "model" }] : [];
    let replaced = false;
    const inner = new AcpRuntimeAdapter(spec.runtime_key).createController({
      prompt: RUNTIME_TRIAL_PROMPT,
      cwd: REMOTE_HOST_ACP_CWD_PLACEHOLDER,
      session_config: withAcpModelSelection(
        withStrictHostSelections(nativeChoice, strict ? spec.strict_session_config : undefined),
        binding?.runtime_model ?? null,
      ),
      attributed_model: binding?.used_model ?? null,
      on_model_fallback: () => { replaced = true; },
    })!;
    const guard = withoutTools(inner, () => {
      // From here the message is on its way: a native source cannot say whether it was charged.
      if (!binding) patch({ may_have_spent: true });
    }, onStop);

    const egressTransport = strict ? managedHostEgressTransport(await readInstanceOperationsPolicy(deps.config)) : { mode: "direct" as const };
    const executor = new RemoteWsCliCommandExecutor(
      target.execution_host_id, null, registry, frame, target.runtime_installation, spec.runtime_key,
      null, undefined, [], [],
      // Nothing to write: read-only where the Host enforces it. A paired machine's is this launch's own empty directory.
      { sandbox_mode: strict ? "read_only" : "read_write", egress_profile: "default" },
      egressTransport,
      strict ? deps.config.builtinHostMaxConcurrentRuns : null,
      randomUUID(),
      // States that this launch acts as no one's account, rather than leaving the machine's own in reach.
      normalizeHostCapabilities((await deps.db.query<{ capabilities_json: unknown }>(`SELECT capabilities_json FROM hosts WHERE id = $1`, [target.execution_host_id])).rows[0]?.capabilities_json)
        .ordinary_tools_runs ? { accounts: [] } : null,
    );
    timer = setTimeout(() => stop.abort("timed_out"), timeoutMs);
    timer.unref?.();
    stop.signal.addEventListener("abort", onStop, { once: true });
    const result = await executor.runCommand({
      command: rendered.argv, cwd: null, timeout_seconds: 0, deadline_signal: stop.signal, env: {}, run_id: trialId, stdin: rendered.stdin, stdio_controller: guard.controller,
    });

    if (stop.signal.aborted) {
      return stop.signal.reason === "timed_out" ? failed("request", "timed_out", null) : { state: "cancelled" };
    }
    const protocol = inner.result();
    const reply = protocol.text.trim();
    // A question to the person is as little an answer as a tool call is.
    if (guard.usedTools() || protocol.asked_user) return failed("request", "used_tools", null);
    const refused = binding ? upstreamFailure(events) : null;
    if (result.returncode === 0 && protocol.completed && reply) {
      if (refused && !events.some((event) => event.kind === "generated")) return refused;
      const evidence = binding && target.model !== null
        ? boundModelEvidence(target.model, reply, events)
        : nativeModelEvidence(target.runtime_key, target.model, protocol.answer_models ?? []);
      if (replaced || evidence.verdict === "replaced") return { ...failed("model", "model_replaced", null), answered_model: evidence.model };
      const said = { answered_model: evidence.model, reply: redactEvidenceText(reply)!.slice(0, REPLY_MAX_CHARS) };
      // The reply is real, but nothing shows who wrote it; calling that either a pass or a failure would be a guess.
      return evidence.verdict === "confirmed" ? { state: "passed", ...said } : { state: "unverified", stage: "model", reason: "model_unconfirmed", ...said };
    }
    if (refused) return { ...refused, detail: refused.detail ?? failed("request", "service_error", protocol.error).detail ?? null };
    if (result.launch_not_sent) return failed("host", "host_offline", null);
    if (protocol.failure) return runtimeFailure(protocol.failure, Boolean(binding), check);
    if (protocol.completed && !protocol.error) return failed("request", "empty_reply", null);
    if (!guard.prompted()) {
      if (!binding && result.startup_failure === "login_required") return failed("authorization", check.cost === "no_sign_in" ? "login_unshareable" : "sign_in_refused", null);
      // A session that opened but would not take the choice: the runtime does not offer this model here.
      if (guard.opened() && target.model !== null && protocol.error) return failed("model", "model_refused", protocol.error);
      return registry.isOnline(target.execution_host_id)
        ? failed("host", "host_start_failed", result.startup_failure ? null : result.stderr || null)
        : failed("host", "host_connection_lost", null);
    }
    return registry.isOnline(target.execution_host_id)
      ? failed("request", "protocol_error", protocol.error ?? (result.stderr || null))
      : failed("host", "host_connection_lost", null);
  } finally {
    clearTimeout(timer);
    stop.signal.removeEventListener("abort", onStop);
    binding?.revoke();
  }
}

/** What the model service itself answered, or Rainver refused to send it, is the most exact cause there is. */
function upstreamFailure(events: readonly ProviderProxyTrialEvent[]): Outcome | null {
  const last = events.filter((event) => event.kind !== "sent" && event.kind !== "generated").at(-1);
  if (last?.kind === "refused") {
    return last.reason === "provider_proxy_external_egress_disabled" ? failed("authorization", "egress_disabled", null) : failed("request", "request_not_allowed", null);
  }
  if (last?.kind !== "answered" || (last.status !== null && last.status < 400)) return null;
  if (last.status === null) return failed("request", "service_unreachable", null);
  if (last.status === 401 || last.status === 403) return failed("authorization", "service_key_refused", null);
  if (last.status === 402 || last.status === 429) return failed("request", "quota_or_rate_limit", null);
  if (last.status === 400 || last.status === 404 || last.status === 422) return failed("model", "model_refused", null);
  return failed("request", "service_error", null);
}

function runtimeFailure(failure: NonNullable<ReturnType<CliStdioController["result"]>["failure"]>, bound: boolean, check: RuntimeTrialCheck): Outcome {
  const detail = failure.message;
  if (failure.category === "auth") {
    return failed("authorization", bound ? "service_key_refused" : check.cost === "no_sign_in" ? "login_unshareable" : "sign_in_refused", detail);
  }
  if (failure.category === "quota" || failure.category === "rate_limit") return failed("request", "quota_or_rate_limit", detail);
  if (failure.phase === "set_config" || failure.vendor_code === "model_not_found") return failed("model", "model_refused", detail);
  return failed("request", failure.category === "transient" ? "service_unreachable" : "protocol_error", detail);
}

/**
 * The runtime's own controller, except that it may do nothing but answer: a
 * permission is refused instead of pre-approved, and the first tool call ends
 * the trial.
 */
function withoutTools(inner: CliStdioController, onPrompt: () => void, stop: () => void): { controller: CliStdioController; usedTools: () => boolean; opened: () => boolean; prompted: () => boolean } {
  let used = false;
  let opened = false;
  let prompted = false;
  const watched = (send: (message: Record<string, unknown>) => void) => (message: Record<string, unknown>) => {
    if (message.method === "session/prompt") { prompted = true; onPrompt(); }
    send(message);
  };
  const refuse = (closeStdin: () => void) => {
    used = true;
    inner.reject("The trial allows no tools");
    closeStdin();
    stop();
  };
  return {
    usedTools: () => used,
    opened: () => opened,
    prompted: () => prompted,
    controller: {
      start: (send) => inner.start(watched(send)),
      receive: async (message, send, closeStdin) => {
        if (used) return;
        if (typeof (message.result as { sessionId?: unknown } | undefined)?.sessionId === "string") opened = true;
        const update = (message.params as { update?: { sessionUpdate?: unknown } } | undefined)?.update?.sessionUpdate;
        if (message.method === "session/request_permission") {
          send({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } });
          refuse(closeStdin);
          return;
        }
        if (message.method === "session/update" && (update === "tool_call" || update === "tool_call_update" || update === "subagent_update")) { refuse(closeStdin); return; }
        await inner.receive(message, watched(send), closeStdin);
      },
      reject: (message) => inner.reject(message),
      result: () => inner.result(),
    },
  };
}

function ownerKey(identity: RuntimeTrialIdentity): string {
  return `${identity.spaceId}:${identity.userId}:${identity.agentId}`;
}
