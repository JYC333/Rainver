import { gmailDigestRunContext } from "./gmailDigestContract.js";
import { closedAnswerModel, isClosedAnswerRun } from "./closedAnswerRun.js";
import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import { resolveProvidersDbPort } from "../providers/dbReader.js";
import { runtimeProviderEgressDestination } from "../retrieval/egress/egressPolicy.js";
import { providerNetworkBinding } from "../networkProfiles/repository.js";
import {
  providerProxyLeaseUrl,
  providerLeaseModel,
  providerProxyLeases,
  type ProviderProxyLeaseInput,
  type ProviderProxyLeaseRegistry,
  type ProviderProxyRoute,
} from "../providers/proxy/lease.js";
import { adapterProviderApi, adapterProviderRequirement } from "./adapterProviderRequirement.js";
import { resolveHostLeaseUrl } from "./hostProviderProxyAddress.js";
import { codexModelCatalog, renderCodexProviderToml } from "./codexProviderConfig.js";
import {
  applyOpenCodeProviderConfig,
  OPENCODE_PROVIDER_ID,
  openCodeBuiltInProviderId,
  openCodeModelId,
  openCodeProviderId,
} from "./opencodeProviderConfig.js";
import {
  conversationSelectedModel,
  liveMiniMaxConversationModels,
  providerConversationModels,
  resolveConversationModelChoice,
} from "../sessions/providerConversationModels.js";
import {
  authorizeCredentialSpend,
  CredentialSpendDeniedError,
  type CredentialSpendAuthorization,
  type CredentialSpendDeps,
} from "../policy/credentialSpend.js";
import { installationAccountId } from "@rainver/protocol";
import type { HostLaunchModelChannel, HostLaunchProviderBinding, RuntimeSessionConfigDroppedSelection } from "@rainver/protocol";
import { getRuntimeAdapterSpec } from "../runtimeAdapters/index.js";
import type { AgentRunRecord } from "./repository.js";
import type { VendorCliRuntimeKey } from "../runtimeAdapters/specs.js";
import { nonBlankString, objectValue } from "../routeUtils/values.js";

/**
 * What the executing host is told. The daemon creates a directory, writes
 * these bytes, and reports the paths back as environment. Codex TOML and
 * OpenCode JSON stay in this module. Do not teach the daemon those formats.
 *
 * The wire contract owns the shape; this alias is what the rest of the remote
 * path calls it. Every host-bound Agent run carries one, bound or not.
 */
export type RemoteProviderBindingFrame = HostLaunchProviderBinding;

/**
 * Which Agent, in which container, this run's CLI profile belongs to.
 *
 * The scope is deliberately *not* the run. A CLI's conversation state lives
 * inside the profile — Claude Code keeps its session transcripts under
 * `CLAUDE_CONFIG_DIR` — so a per-run profile is deleted along with the
 * session the next turn is about to resume, and every turn after the first
 * fails with the runtime reporting no such conversation.
 *
 * It is not machine-global either. Keying by adapter and provider alone would
 * share one login, one session store, and one pile of vendor auto-memory
 * across every Agent, and an unbound run would use the machine's own
 * `~/.claude`. Keying by Agent × container is what makes "the Agent is the
 * memory boundary, the Conversation is the context boundary" true of the
 * substrate as well as of Rainver's own Memory
 * ([ADR 0003](../../../../.agent/decisions/0003-memory-proposal-flow.md) §6).
 *
 * The container is the Conversation for a Room turn and for a direct chat
 * placed in a Project (its Session), the owner for any other direct chat, and
 * the WorkspaceLocation for everything else — a Task thread, an
 * Automation, a Plan or Workflow node, an evolution run whose Folder prefers
 * a remote Location. Those last have no conversation to be the boundary of,
 * and the Location is the thing their vendor session already belongs to.
 */
export interface RuntimeProfileScope {
  agent_id: string;
  container_kind: "conversation" | "direct" | "location" | "agent" | "workspace" | "run";
  container_id: string;
}

export const PROFILE_ROOT_PLACEHOLDER = "{{RAINVER_RUN_PROFILE}}";

/**
 * Which Agent × container this run's profile belongs to.
 *
 * Read from `host_threads` when the Run has one, because that table is where
 * the container identity actually lives: a Conversation thread is keyed
 * `(session_id, agent_id)` and a direct-chat thread `(agent_id,
 * container_user_id)`. The launch workspace is deliberately *not* the source —
 * a Conversation pinned to a registered WorkspaceLocation has
 * `workspace.kind = "location"` while still being a Conversation, and keying
 * the profile off the workspace would put two Rooms on one machine back into
 * one directory.
 *
 * Without a thread there is no conversation to be the boundary of, so the
 * Location is: an Automation, a Room root run, a Plan or Workflow node, and an
 * evolution run whose Folder prefers a remote Location all reach the host this
 * way, and their vendor session already belongs to that Location.
 */
export async function resolveRuntimeProfileScope(
  db: Queryable,
  run: { id?: string; agent_id: string; host_task_thread_id?: string | null; session_id?: string | null; contract_snapshot_json?: unknown },
  workspaceLocationId: string | null,
): Promise<RuntimeProfileScope> {
  if (run.host_task_thread_id) {
    const thread = await db.query<{
      agent_id: string | null;
      container_kind: string | null;
      container_id: string | null;
    }>(
      `SELECT agent_id, container_kind,
              CASE WHEN container_kind = 'direct' THEN container_user_id
                   WHEN container_kind = 'conversation' THEN session_id
                   ELSE workspace_location_id END AS container_id
         FROM host_threads WHERE id = $1 LIMIT 1`,
      [run.host_task_thread_id],
    );
    const row = thread.rows[0];
    if (row?.container_id && (row.container_kind === "direct" || row.container_kind === "conversation")) {
      // The thread's Agent and the Run's are the same on every path that
      // creates one, and the archive keys off the thread's column — so a
      // divergence would write this run into another Agent's profile and
      // archive the wrong one. Do not fail open. The profile is keyed by Agent.
      if (row.agent_id && row.agent_id !== run.agent_id) {
        throw new RemoteProviderBindingError(
          "runtime_profile_agent_mismatch",
          `Host thread ${run.host_task_thread_id} belongs to Agent ${row.agent_id}, but this run is Agent ${run.agent_id}.`,
        );
      }
      return {
        agent_id: row.agent_id ?? run.agent_id,
        container_kind: row.container_kind,
        container_id: row.container_id,
      };
    }
    if (row?.container_id) {
      return { agent_id: run.agent_id, container_kind: "location", container_id: row.container_id };
    }
    throw new RemoteProviderBindingError(
      "runtime_profile_scope_unresolved",
      "The Run's Host thread has no valid runtime profile container.",
    );
  }
  if (!workspaceLocationId) {
    // Ordinary Agent Runs have no Conversation thread or Workspace Location.
    // The Agent itself is their durable runtime-state boundary.
    return { agent_id: run.agent_id, container_kind: "agent", container_id: run.agent_id };
  }
  return { agent_id: run.agent_id, container_kind: "location", container_id: workspaceLocationId };
}

/**
 * The profile directory this run's runtime uses, as a `/`-separated key the
 * daemon validates segment by segment before building a path from it.
 *
 * `ambient` rather than an empty segment for a run with no ModelProvider: the
 * machine's own login is a real backend choice, and it gets its own directory
 * beside the bound ones so that switching a Conversation between a
 * subscription login and a ModelProvider starts a fresh vendor session rather
 * than resuming one whose context another backend produced.
 *
 * A bound run's backend segment also names its channel (ADR 0036 §11): a launch
 * isolated to the model-only channel (`<provider>.isolated`) and one with
 * network (`<provider>.network`) never share a directory, so what an isolated
 * launch was given — its session transcripts, the CLI's own memory of the mail
 * it read — is never on disk for a launch with network. Neither uses the
 * earlier, channel-less `<provider>` directory, which both may have written
 * before: it is left as it is (archived and reset with its container), and a
 * session recorded there is not found in the new one, so it starts fresh. A run
 * with no ModelProvider is never isolated: `ambient` stays one directory.
 *
 * An added account of the CLI (`own~<id>`) is another login, so it has another
 * directory, `ambient.<id>`: no session, memory or credential link of one
 * account is ever read under another, and choosing the first again finds its own.
 */
export function runtimeProfileKey(
  scope: RuntimeProfileScope,
  runtimeKey: string,
  providerId: string | null,
  isolated = false,
  nativeAccountId: string | null = null,
): string {
  return [
    "agents",
    scope.agent_id,
    scope.container_kind,
    scope.container_id,
    runtimeKey,
    providerId === null ? (nativeAccountId ? `ambient.${nativeAccountId}` : "ambient") : `${providerId}.${isolated ? "isolated" : "network"}`,
  ].join("/");
}

/**
 * The profile frame for a run with no ModelProvider binding.
 *
 * An unbound run gets the same profile shape as a bound run, minus the lease:
 * no `files`, no `env`, only the state-root variables and a reference to this
 * installation's login. A native credential-directory selector shares the
 * vendor's store and refresh locks. Other runtimes link or mount files. Sessions
 * and auto-memory stay in the Agent's own profile.
 *
 * A directory or file reference, rather than a token in the environment:
 * passing the credential through `CLAUDE_CODE_OAUTH_TOKEN` or its equivalents would mean Rainver read
 * a credential and injected it into a subprocess, which is the shape
 * [ADR 0008](../../../../.agent/decisions/0008-credential-channel-isolation.md)
 * forbids. With either reference the CLI opens its own file and neither the
 * server nor the daemon ever holds the bytes.
 */
export function buildUnboundRuntimeProfile(
  runtimeKey: string,
  scope: RuntimeProfileScope,
  installation = "own",
): RemoteProviderBindingFrame {
  const state = getRuntimeAdapterSpec(runtimeKey)?.credentials?.state ?? null;
  // A runtime profile can replace the machine's state root only when its login
  // can travel with it. Running without that contract would put every Agent on
  // the managed installation's one session/auto-memory tree, contradicting
  // B68. Fail closed until the adapter declares its state boundary.
  if (!state) {
    throw new RemoteProviderBindingError(
      "runtime_profile_isolation_unsupported",
      `Runtime adapter '${runtimeKey}' does not declare a state boundary (state-root variables and credential file), so Rainver cannot isolate its CLI state by Agent.`,
    );
  }
  return {
    profile_key: runtimeProfileKey(scope, runtimeKey, null, false, installationAccountId(installation)),
    env: {},
    profile_env: state.env,
    files: [],
    credential_source: "host_login",
    login_link: state.path_bound_login ? { path_bound_login: state.path_bound_login } : {
      home_subdir: state.home_subdir,
      credential_file: state.credential_file,
      ...(state.shared_credential_env ? { shared_credential_env: state.shared_credential_env } : {}),
      ...(state.login_embedded_since ? { login_embedded_since: state.login_embedded_since } : {}),
    },
  };
}

/** The declared state-root variables of a runtime, with HOME at the profile root; the adapter spec is the one source. */
function boundProfileEnv(runtimeKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return { HOME: ".", ...(getRuntimeAdapterSpec(runtimeKey)?.credentials?.state?.env ?? {}), ...extra };
}

/**
 * Where a runtime on **this machine's own login** keeps its state, as
 * profile-relative paths the daemon resolves.
 *
 * Deliberately **not** `HOME`. A bound run gets `HOME: "."` because B67 wants
 * the machine contributing nothing at all, and that drops `~/.gitconfig` and
 * `~/.ssh`. An unbound run must not pay that cost: a Task run on a paired
 * machine commits and pushes inside a registered Location, and moving its
 * `HOME` would break `git commit` on the author identity and `git push` on
 * the user's ssh config.
 *
 * Each runtime names its own state root instead, and each of these is the
 * variable that runtime's own binding already uses:
 *
 * - Claude Code — `CLAUDE_CONFIG_DIR`, which holds both its session
 *   transcripts and the `.credentials.json` the login link lands on.
 * - Codex — `CODEX_HOME`, likewise for `sessions/` and `auth.json`.
 * - OpenCode — the XDG roots. Its data directory is `$XDG_DATA_HOME/opencode`,
 *   falling back to `HOME/.local/share/opencode`. The bound path
 *   redirects `HOME`: `XDG_DATA_HOME` is not on B67's allowlist so there is
 *   nothing to point. Here there is. 2.5.1 honours it, with synthetic data
 *   (`opencodeNativeLogin.acceptance.mjs`).
 */
/**
 * `model_override_json.source` written after the selected Runtime Profile's
 * backend is handed to the remote runtime. It marks a backend actually used,
 * rather than a value merely predicted by route selection.
 */
export const RUNTIME_PROFILE_MODEL_SOURCE = "runtime_profile";

/**
 * Records the backend this remote run was resolved to — written once the
 * binding is built and before the run launches, replacing whatever the router
 * predicted. A run that then fails to launch keeps this record, which is
 * correct: it says which backend was chosen, and the run's own failure says
 * the rest.
 *
 * Do not leave the router's prediction in place. The router stamps the
 * provider its candidate scoring chose, execution uses the Host's binding, and
 * usage attributes to the second while the Run row names the first. Clearing
 * the column for an unbound run matters just as much — a run on the machine's
 * own login must not name a provider at all.
 */
/** Runtime observation, distinct from requested/Provider-selected configuration. */
export async function recordRuntimeReportedModel(db: Queryable, runId: string, spaceId: string, model?: string | null): Promise<void> {
  await db.query(
    model === undefined
      ? `UPDATE runs SET model_override_json = COALESCE(model_override_json, '{}'::jsonb) - 'runtime_reported_model', updated_at = now()
          WHERE id = $1 AND space_id = $2`
      : `UPDATE runs SET model_override_json = COALESCE(model_override_json, '{}'::jsonb)
          || jsonb_build_object('runtime_reported_model', $3::text), updated_at = now()
          WHERE id = $1 AND space_id = $2`,
    model === undefined ? [runId, spaceId] : [runId, spaceId, model],
  );
}

/**
 * Appends saved session options the live ACP session did not offer or apply
 * to the Run's `acp_session_config_dropped`, where the turn's model selection
 * reads them (`runModelSelection.ts`). Merged, never replacing the blob.
 */
export async function recordDroppedSessionConfig(
  db: Queryable,
  runId: string,
  spaceId: string,
  dropped: readonly RuntimeSessionConfigDroppedSelection[],
): Promise<void> {
  if (dropped.length === 0) return;
  await db.query(
    `UPDATE runs SET model_override_json = COALESCE(model_override_json, '{}'::jsonb)
        || jsonb_build_object('acp_session_config_dropped',
             COALESCE(model_override_json->'acp_session_config_dropped', '[]'::jsonb) || $3::jsonb),
        updated_at = now()
      WHERE id = $1 AND space_id = $2`,
    [runId, spaceId, JSON.stringify(dropped)],
  );
}

export async function recordRemoteRunBackend(
  db: Queryable,
  runId: string,
  used: { provider_id: string; model: string | null } | null,
  spaceId: string,
): Promise<void> {
  // Merge, never replace. `model_override_json` is the run's control blob, not
  // a model record: it also carries `execution_mode`, `chat_turn` and
  // `host_thread`, and a Room conversation turn on a remote
  // Folder reaches this path. Overwriting the document would drop the keys
  // `finalizeChatTurn` reads after the run is re-read from the database, so
  // the agent's reply would never be written back and neither recovery sweep
  // — both filter on `model_override_json->'chat_turn'` — could find it.
  //
  // `source` is written even when no model resolved: it is the marker that
  // says this provider was used rather than predicted, and a `claude_code`
  // binding legitimately has no model.
  const patch: Record<string, unknown> = used
    ? { source: RUNTIME_PROFILE_MODEL_SOURCE, ...(used.model ? { model: used.model } : {}) }
    : {};
  await db.query(
    used
      ? `UPDATE runs SET model_provider_id = $2,
             model_override_json = COALESCE(model_override_json, '{}'::jsonb) || $3::jsonb,
             updated_at = now()
           WHERE id = $1 AND space_id = $4`
      // Unbound: drop only this path's own keys, leaving the rest of the blob
      // intact, and null the column out entirely if nothing else was in it.
      : `UPDATE runs SET model_provider_id = NULL,
             model_override_json = NULLIF(
               COALESCE(model_override_json, '{}'::jsonb) - 'model' - 'source',
               '{}'::jsonb
             ),
             updated_at = now()
           WHERE id = $1 AND space_id = $2`,
    used ? [runId, used.provider_id, JSON.stringify(patch), spaceId] : [runId, spaceId],
  );
}

export interface RemoteProviderBinding {
  frame: RemoteProviderBindingFrame;
  /** The model the lease was actually issued for, after every fallback. */
  used_model: string | null;
  /**
   * `used_model` in the runtime's own ACP identifier space (`boundAcpModelId`), named by the same
   * provider the frame's config declares; null when ACP is not how the runtime learns its model.
   */
  runtime_model: string | null;
  /**
   * Set when the binding was composed for an egress-`none` launch: the frame's
   * URL names the namespace's loopback forwarder and this is what the daemon
   * relays it to — this lease's path on the proxy, and nothing else.
   */
  model_channel?: HostLaunchModelChannel;
  revoke: () => void;
}

export class RemoteProviderBindingError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "RemoteProviderBindingError";
  }
}

/** What a lease reads of its Run. */
export type RemoteBindingRun = Pick<AgentRunRecord, "id" | "space_id" | "agent_id" | "model_override_json" | "contract_snapshot_json"
  | "trigger_origin" | "session_id" | "parent_run_id" | "root_run_id" | "run_group_id" | "project_id" | "project_folder_id">;

export interface ResolvedRemoteBinding {
  provider_id: string;
  model: string | null;
}

/**
 * The Run's frozen Runtime Profile snapshot is the only source of its backend.
 * A `model_provider` snapshot names the provider and the model; anything else
 * — a `runtime_native` Profile, or a snapshot without those fields — binds
 * nothing, and the runtime spends its execution Host's own login. There is no
 * dispatch-time provider override and no Host-wide default to fall back to:
 * `AgentRuntimeProfile` is the single deployment authority (ADR 0022).
 */
export async function resolveRemoteRunBinding(
  db: Queryable,
  run: { id: string; host_task_thread_id?: string | null },
): Promise<ResolvedRemoteBinding | null> {
  const dispatched = await db.query<{
    runtime_profile_snapshot_json: Record<string, unknown> | null;
  }>(
    `SELECT runtime_profile_snapshot_json
       FROM runs WHERE id = $1 LIMIT 1`,
    [run.id],
  );
  const row = dispatched.rows[0];
  const profile = row?.runtime_profile_snapshot_json ?? {};
  if (profile.backend_mode === "model_provider" && typeof profile.model_provider_id === "string") {
    return {
      provider_id: profile.model_provider_id,
      model: typeof profile.model_name === "string" ? profile.model_name : null,
    };
  }
  return null;
}

/**
 * The model a provider-bound Run sends to, in the order the binding resolves
 * it: the one a closed Run was queued on, the frozen Runtime Profile's model, then the Run's own override, then
 * the Provider's default, then its first listed model. Egress is judged on
 * this model, never on the Provider's default alone: the same local server
 * may forward another model to its vendor's cloud.
 */
export function effectiveRunProviderModel(
  run: { runtime_profile_snapshot_json?: unknown; model_override_json?: unknown; contract_snapshot_json?: unknown },
  provider: { default_model?: string | null; available_models?: unknown },
): string | null {
  return closedAnswerModel(run)
    ?? nonBlankString(objectValue(run.runtime_profile_snapshot_json).model_name)
    ?? providerLeaseModel(nonBlankString(objectValue(run.model_override_json).model), provider);
}

/**
 * What a lease for this runtime and this Provider (as the runtime's provider
 * read returns it: `getProvider(space, null, id)`, so no subscription
 * Provider) is built against, checked before any lease exists: the runtime
 * binds a ModelProvider at all, the Provider is there, its vendor protocol is
 * one the runtime speaks, and it carries that protocol's compatible URL. The
 * model is the one the lease resolves — `model` (the Profile's, else the Run's
 * override), else the Provider's default, else its first listed model — or
 * null when none is named (each caller decides what that means for it).
 *
 * The one statement of these checks: the lease builder and the Gmail
 * automation card (`gmailApplicationExecution.ts`, which must never offer a
 * configuration whose lease would be refused) both ask it. Throws
 * `RemoteProviderBindingError` with the lease's own codes.
 */
export function providerLeaseTarget(runtimeKey: string, record: Record<string, unknown> | null, binding: { model: string | null }): {
  requirement: NonNullable<ReturnType<typeof adapterProviderRequirement>>;
  upstreamBaseUrl: string;
  providerName: string;
  availableModels: string[];
  model: string | null;
} {
  if (!adapterProviderApi(runtimeKey)) {
    throw new RemoteProviderBindingError(
      "adapter_provider_binding_unsupported",
      `Runtime adapter '${runtimeKey}' does not support a ModelProvider binding.`,
    );
  }
  if (!record) {
    throw new RemoteProviderBindingError(
      "model_provider_not_found",
      "The ModelProvider this run was bound to is no longer available in this Space.",
    );
  }
  // Which endpoint and route the binding uses can depend on the provider: a
  // runtime declaring `vendor` (OpenCode) speaks the bound vendor's own
  // protocol, so the requirement is resolved only once the provider is known.
  const requirement = adapterProviderRequirement(runtimeKey, nonBlankString(record.provider_type));
  if (!requirement) {
    throw new RemoteProviderBindingError(
      "provider_protocol_unsupported",
      `Runtime adapter '${runtimeKey}' cannot bind a ModelProvider of type '${nonBlankString(record.provider_type) ?? "unknown"}': `
        + "its vendor protocol is neither Anthropic Messages nor OpenAI-compatible.",
    );
  }
  const upstreamBaseUrl = nonBlankString(record[requirement.base_url_field]);
  if (!upstreamBaseUrl) {
    throw new RemoteProviderBindingError(
      requirement.missing_base_url_code,
      `The ModelProvider this run was bound to is not configured with ${requirement.base_url_label} URL.`,
    );
  }
  const availableModels = stringArray(record.available_models);
  return {
    requirement,
    upstreamBaseUrl,
    providerName: nonBlankString(record.name) ?? "Rainver Provider",
    availableModels,
    model: providerLeaseModel(binding.model, record),
  };
}

/**
 * A conversation may name another model of the same bound service. The profile
 * model stays the default. A pinned trial or mail digest is not moved. A
 * closed Run has no conversation: it runs on the model frozen with it,
 * which must be one the provider lists.
 */
async function conversationBindingModel(input: {
  config: ServerConfig;
  run: RemoteBindingRun;
  binding: ResolvedRemoteBinding;
  runtimeKey: string;
  pinned: boolean;
}, record: Record<string, unknown>, profileModel: string | null): Promise<string | null> {
  const frozen = closedAnswerModel(input.run);
  if (frozen) {
    if (providerConversationModels({ fixed: profileModel, defaultModel: nonBlankString(record.default_model), configured: stringArray(record.available_models) }).includes(frozen)) return frozen;
    throw new RemoteProviderBindingError("agent_model_unavailable", `The model chosen for this Run ('${frozen}') is no longer offered by this Agent's model provider; nothing was sent.`);
  }
  if (input.pinned || !input.run.session_id) return profileModel;
  const selected = conversationSelectedModel(input.run.model_override_json);
  if (!selected) return profileModel;
  const live = await liveMiniMaxConversationModels(input.config, {
    spaceId: input.run.space_id,
    providerId: input.binding.provider_id,
    providerType: nonBlankString(record.provider_type),
    spend: { kind: "run", run: input.run },
  });
  const staticModels = providerConversationModels({
    fixed: profileModel,
    defaultModel: nonBlankString(record.default_model),
    configured: stringArray(record.available_models),
  });
  const allowed = new Set(providerConversationModels({
    fixed: profileModel,
    defaultModel: nonBlankString(record.default_model),
    configured: stringArray(record.available_models),
    live: live.models,
  }));
  const openCodeIds = openCodeSelectionProviderIds(input.runtimeKey, record);
  const choice = resolveConversationModelChoice(selected, allowed, openCodeIds);
  if ("rejected" in choice) {
    const knownStatically = !("rejected" in resolveConversationModelChoice(selected, new Set(staticModels), openCodeIds));
    if (!live.verified && !knownStatically) {
      throw new RemoteProviderBindingError(
        "provider_model_unverified",
        `Could not verify model '${selected}' because this service's model list is unavailable. The saved choice is unchanged. Retry, or choose another model in Conversation settings.`,
      );
    }
    throw new RemoteProviderBindingError(
      "provider_model_not_offered",
      `Model '${selected}' is not offered by the model service this conversation is bound to. Choose another model in Conversation settings.`,
    );
  }
  return "keepProfile" in choice ? profileModel : choice.model;
}

/**
 * The OpenCode provider ids a saved conversation choice may carry for this service: `rainver_provider`
 * (also every choice saved before a built-in provider applied), and the built-in MiniMax id its
 * official endpoint selects. Only the bare model is kept; the service and its region stay the binding's.
 */
function openCodeSelectionProviderIds(runtimeKey: string, record: Record<string, unknown>): string[] {
  if (runtimeKey !== "opencode") return [OPENCODE_PROVIDER_ID];
  const requirement = adapterProviderRequirement(runtimeKey, nonBlankString(record.provider_type));
  const upstreamBaseUrl = requirement ? nonBlankString(record[requirement.base_url_field]) : null;
  const builtIn = requirement && upstreamBaseUrl
    ? openCodeBuiltInProviderId({ route: requirement.route, providerType: nonBlankString(record.provider_type), upstreamBaseUrl })
    : null;
  return builtIn ? [OPENCODE_PROVIDER_ID, builtIn] : [OPENCODE_PROVIDER_ID];
}

/**
 * Turns a resolved binding into a lease the host can use and the files its
 * runtime needs. The provider's real key is never part of this — the proxy
 * substitutes it inside the server process.
 */
export async function buildRemoteProviderBinding(input: {
  config: ServerConfig;
  run: RemoteBindingRun;
  hostId: string;
  runtimeKey: string;
  binding: ResolvedRemoteBinding;
  /** Production Host dispatch supplies the nonce it will bind before sending the frame. */
  launchId?: string;
  scope: RuntimeProfileScope;
  ttlSeconds: number;
  leaseRegistry?: ProviderProxyLeaseRegistry;
  db: Queryable;
  /** The Run executor's policy seam; unset in production, where the policy service decides. */
  enforcer?: CredentialSpendDeps["enforcer"];
  /**
   * Compose for an egress-`none` launch (ADR 0030 §4a): the runtime is pointed
   * at this loopback port inside its namespace, and the result carries the
   * model channel the daemon relays to the real lease URL.
   */
  modelChannel?: { loopback_port: number };
  /**
   * The Invocation Delivery this launch carries (`attempts.prepare()`), prepared before the lease. Its content
   * was authorized for the destination its gate recorded on it; a lease wider than that is never minted.
   */
  deliveryId?: string | null;
  /**
   * A person's own trial of this binding (`runtimeTrial.ts`): no Run exists, so the spend is theirs, its usage is
   * theirs and its `model_only` lease admits nothing but inference on the one model they chose: no tool of the
   * provider's can act for it. `run` carries only the trial's identity; the lease names no Agent, Run or Project.
   */
  person?: { user_id: string; on_trial_event: NonNullable<ProviderProxyLeaseInput["on_trial_event"]> };
}): Promise<RemoteProviderBinding> {
  if (!adapterProviderApi(input.runtimeKey)) {
    throw new RemoteProviderBindingError(
      "adapter_provider_binding_unsupported",
      `Runtime adapter '${input.runtimeKey}' does not support a ModelProvider binding.`,
    );
  }

  const providers = resolveProvidersDbPort(input.config);
  if (!providers) {
    throw new RemoteProviderBindingError("providers_db_unavailable", "Provider database read port is unavailable.");
  }
  // `userId: null` excludes subscription providers. They have no key and no
  // compatible base URL for this binding. Do not pass a person id here.
  const provider = await providers.getProvider(input.run.space_id, null, input.binding.provider_id);
  if (!provider || typeof provider !== "object") {
    throw new RemoteProviderBindingError(
      "model_provider_not_found",
      "The ModelProvider this run was bound to is no longer available in this Space.",
    );
  }
  const record = provider as Record<string, unknown>;
  const profileModel = input.binding.model ?? nonBlankString(objectValue(input.run.model_override_json).model);
  const bindingModel = await conversationBindingModel({
    config: input.config,
    run: input.run,
    binding: input.binding,
    runtimeKey: input.runtimeKey,
    pinned: Boolean(input.person) || Boolean(gmailDigestRunContext(input.run)),
  }, record, profileModel);
  const { requirement, upstreamBaseUrl, providerName, availableModels, model } = providerLeaseTarget(input.runtimeKey, record, {
    model: bindingModel,
  });
  const catalogModels = model && !availableModels.includes(model) ? [...availableModels, model] : availableModels;
  // A model-only channel's lease is held to one named model (ADR 0030 §4a):
  // without one, any model the upstream serves would do. Refused before a lease.
  if (input.modelChannel && !model) {
    throw new RemoteProviderBindingError(
      "model_channel_model_required",
      `ModelProvider '${providerName}' must name a model for a network-isolated Run.`,
    );
  }
  // The owner's Gmail application updates run on the one model they confirmed (ADR 0034): the lease is
  // held to it, so neither the runtime nor its side requests can send the owner's mail to another model.
  // The model is the one frozen in the Run's contract when its owner confirmed the card: a Provider whose
  // default (or first listed model) moved from that model to another since never receives the mail.
  const digestContext = gmailDigestRunContext(input.run);
  const pinnedApplicationModel = digestContext?.application === true;
  if (pinnedApplicationModel && (!model || !digestContext.pinned_model || model !== digestContext.pinned_model)) {
    throw new RemoteProviderBindingError(
      "gmail_application_model_required",
      `ModelProvider '${providerName}' must serve exactly the model confirmed for automatic application updates.`,
    );
  }
  // A daily or rule digest's Run likewise (ADR 0035 §3): not only its launch but every request of its lease goes
  // to the model its card showed, so once mail was read no later inference of the Run (a retry, a side request, a
  // runtime switching models itself) can send it elsewhere. A Run whose contract names no model, or another one,
  // is refused before a lease.
  const pinnedDigestModel = !!digestContext && !pinnedApplicationModel;
  if (pinnedDigestModel && (!model || !digestContext.pinned_model || model !== digestContext.pinned_model)) {
    throw new RemoteProviderBindingError(
      "gmail_digest_model_required",
      `ModelProvider '${providerName}' must serve exactly the model confirmed for this Gmail digest.`,
    );
  }
  // Codex and OpenCode name a model in their config. Refuse without one.
  // Do not let the runtime fall back to a built-in default the bound
  // provider does not serve.
  if (!model && input.runtimeKey !== "claude_code") {
    throw new RemoteProviderBindingError(
      `${input.runtimeKey === "codex_cli" ? "codex" : "opencode"}_model_required`,
      `ModelProvider '${providerName}' must provide a model for '${input.runtimeKey}'.`,
    );
  }

  // Decided before the lease exists: a lease is what lets the proxy spend the
  // server-held key, so a Run the policy would not let spend must never hold
  // one. Decided on the Run's root and the live Automation grant, so a grant
  // revoked while the Run was queued stops it here. The resulting proof
  // tells the proxy which root's grant to recheck for each bound-launch send.
  let authorization: CredentialSpendAuthorization;
  try {
    authorization = await authorizeCredentialSpend(
      input.config,
      { space_id: input.run.space_id, provider_id: input.binding.provider_id, basis: input.person ? { kind: "person", user_id: input.person.user_id } : { kind: "run", run: input.run } },
      { db: input.db, enforcer: input.enforcer },
    );
  } catch (error) {
    if (error instanceof CredentialSpendDeniedError) {
      throw new RemoteProviderBindingError(error.code, error.message);
    }
    throw error;
  }

  // The route the proxy's transport takes to this upstream under the profile the Provider's grant in the
  // Run's Space names (`providerNetworkBinding`, the one the proxy and a launch's release compare): a proxied
  // send leaves through the proxy's network, so it is external whatever the Provider declares.
  const network = await providerNetworkBinding(input.db, input.run.space_id, input.binding.provider_id, upstreamBaseUrl);
  // Otherwise classified on the Provider's own declaration, its home Space and the
  // model this Run sends to — the same judgement egress made at admission.
  const localDestination = network.route === "direct" && runtimeProviderEgressDestination(input.runtimeKey, {
    space_id: nonBlankString(record.home_space_id) ?? nonBlankString(record.space_id) ?? "",
    provider_type: nonBlankString(record.provider_type) ?? "",
    base_url: nonBlankString(record.base_url),
    deployment: record.deployment === "trusted_local" ? "trusted_local" : "cloud",
    config_json: {
      claude_compatible_base_url: nonBlankString(record.claude_compatible_base_url),
      openai_compatible_base_url: nonBlankString(record.openai_compatible_base_url),
    },
    default_model: nonBlankString(record.default_model),
    model,
  }, input.run.space_id) === "local_provider";
  // A Run admitted for a local destination only (its execution control snapshot allows no external egress
  // to this Provider) never gets an external lease: its context was prepared and authorized on that local
  // judgement, and a route that leaves through a proxy since would carry it outside. Refused, never minted.
  // Likewise the Delivery this launch actually carries: its gate judged the route when it was prepared, after
  // admission, and authorized its content for that destination. One prepared for a local destination (a route
  // that was direct then, whatever admission saw before) never rides an external lease minted on a route
  // proxied since — the round trip external admission → local Delivery → external lease is refused here.
  if (!localDestination && !input.person && (await admittedLocalOnly(input.db, input.run, input.binding.provider_id)
    || (input.deliveryId && await preparedDeliveryDestination(input.db, input.run, input.deliveryId) !== "external_provider"))) {
    throw new RemoteProviderBindingError(
      "model_provider_route_not_local",
      `ModelProvider '${providerName}' is no longer reached directly; this Run was authorized for a local destination only.`,
    );
  }

  const registry = input.leaseRegistry ?? providerProxyLeases;
  const lease = registry.create(authorization, {
    run_id: input.run.id,
    space_id: input.run.space_id,
    launch_id: input.launchId,
    local_destination: localDestination,
    provider_id: input.binding.provider_id,
    provider_type: nonBlankString(record.provider_type),
    provider_name_snapshot: providerName,
    network_profile_id: network.profileId,
    network_profile_digest: network.digest,
    route: requirement.route,
    upstream_base_url: upstreamBaseUrl,
    model,
    pinned_model: localDestination || input.person || pinnedApplicationModel || pinnedDigestModel || isClosedAnswerRun(input.run)
      || objectValue(input.run.model_override_json).wechat_reply === true
      || objectValue(input.run.model_override_json).wechat_personal_reply === true ? model : null,
    request_policy: input.modelChannel || input.person ? "model_only" : null,
    runtime_key: input.runtimeKey,
    ...(input.person ? { person_user_id: input.person.user_id, on_trial_event: input.person.on_trial_event } : {
      session_id: input.run.session_id,
      parent_run_id: input.run.parent_run_id ?? null,
      root_run_id: input.run.root_run_id ?? null,
      run_group_id: input.run.run_group_id ?? null,
      agent_id: input.run.agent_id,
      project_id: input.run.project_id,
      project_folder_id: input.run.project_folder_id,
    }),
    trigger_origin: input.run.trigger_origin ?? null,
    host_id: input.hostId,
    // What each send is admitted against again (`leaseSendBindingHolds`): the Provider must still resolve to this
    // endpoint, model, deployment and route, so a key it holds after an edit never goes to the endpoint minted here.
    send_binding: {
      binding_model: bindingModel ?? null,
      deployment: record.deployment === "trusted_local" ? "trusted_local" : "cloud",
    },
    ttl_ms: Math.max(input.ttlSeconds, 1) * 1000,
  });

  const leaseUrl = await resolveHostLeaseUrl({
    db: input.db,
    config: input.config,
    hostId: input.hostId,
    route: requirement.route,
    leaseId: lease.id,
  });
  if (!leaseUrl) {
    registry.revoke(lease.id);
    throw new RemoteProviderBindingError(
      "provider_proxy_not_reachable",
      "No provider proxy address this host can reach. The built-in host needs the proxy listener "
        + "running. A paired host uses the authenticated API path on its control-plane origin when that "
        + "origin has no extra path. Otherwise set an address in the Command Center or "
        + "PROVIDER_PROXY_EXTERNAL_BASE_URL. Rainver will not guess a port or treat the plaintext listener as HTTPS.",
    );
  }

  // The proxy address this Host reaches, without the lease path the channel pins.
  const leasePath = new URL(providerProxyLeaseUrl("http://lease.invalid", requirement.route, lease.id)).pathname;
  const channel: HostLaunchModelChannel | undefined = input.modelChannel && leaseUrl.endsWith(leasePath)
    ? { version: 1, upstream_base_url: leaseUrl.slice(0, -leasePath.length), route: requirement.route, lease_id: lease.id, loopback_port: input.modelChannel.loopback_port }
    : undefined;
  if (input.modelChannel && !channel) {
    registry.revoke(lease.id);
    throw new RemoteProviderBindingError("model_channel_unavailable", "The provider proxy address for this Host cannot carry a model-only channel.");
  }
  const providerType = nonBlankString(record.provider_type);
  const runtimeModel = boundAcpModelId(input.runtimeKey as VendorCliRuntimeKey, model, model
    ? openCodeProviderId({ route: requirement.route, providerType, upstreamBaseUrl, model })
    : OPENCODE_PROVIDER_ID);
  const renewal = setInterval(() => registry.renew(lease.id, input.ttlSeconds * 1000), 60_000);
  renewal.unref?.();
  try {
    return {
      ...(channel ? { model_channel: channel } : {}),
      frame: bindingFrame({
        runtimeKey: input.runtimeKey,
        providerId: input.binding.provider_id,
        scope: input.scope,
        leaseUrl: channel ? providerProxyLeaseUrl(`http://127.0.0.1:${channel.loopback_port}`, channel.route, channel.lease_id) : leaseUrl,
        leaseToken: lease.token,
        model,
        providerName,
        availableModels: catalogModels,
        route: requirement.route,
        providerType,
        upstreamBaseUrl,
        modelOnly: Boolean(channel || input.person),
      }),
      used_model: model,
      runtime_model: runtimeModel,
      revoke: () => { clearInterval(renewal); registry.revoke(lease.id); },
    };
  } catch (error) {
    clearInterval(renewal);
    registry.revoke(lease.id);
    throw error;
  }
}


/**
 * The bound model expressed in the runtime's own identifier space, ready to be
 * sent as ACP `session/set_config_option` — or null when ACP is not how that
 * runtime learns its model.
 *
 * The spaces genuinely differ, and each is defined by the config this module
 * writes. The translation lives here rather than in the protocol
 * controller:
 *
 * - **OpenCode** addresses a model as `<providerId>/<model>`; a bound run's
 *   provider id is the one `applyOpenCodeProviderConfig` declares for it
 *   (`openCodeProviderId`: `rainver_provider`, or a built-in MiniMax id),
 *   passed here as `openCodeProvider`. The bare name names no provider
 *   OpenCode knows.
 * - **Codex** resolves against the model catalog the binding writes, whose
 *   entries are keyed by the provider's own model name.
 * - **Claude** does not participate. Its model comes from `ANTHROPIC_MODEL`
 *   and the three `ANTHROPIC_DEFAULT_*` variables the binding sets, which
 *   between them decide it completely. ACP's model options are Claude's *own*
 *   alias space (`default`, `sonnet`, `opus`, …), and a third-party provider's
 *   model name exists nowhere in it — so the controller's reconciliation
 *   necessarily falls through to the session's current value. On a fresh
 *   session that is `default`, which carries no information; on a **resumed**
 *   one it is the model the previous turn used, so asking for a new model
 *   would re-assert the old one and the run would silently continue on it
 *   while every record said otherwise. Saying nothing leaves the env in sole
 *   charge, which is where the answer already is.
 *
 * Null also when a bound provider named no model at all.
 */
export function boundAcpModelId(
  runtimeKey: VendorCliRuntimeKey,
  model: string | null,
  openCodeProvider: string = OPENCODE_PROVIDER_ID,
): string | null {
  if (!model || runtimeKey === "claude_code") return null;
  if (runtimeKey === "opencode") return openCodeModelId(model, openCodeProvider);
  return model;
}

function bindingFrame(input: {
  runtimeKey: string;
  providerId: string;
  scope: RuntimeProfileScope;
  leaseUrl: string;
  leaseToken: string;
  model: string | null;
  providerName: string;
  availableModels: string[];
  route: ProviderProxyRoute;
  providerType: string | null;
  /** The Provider's own URL the lease forwards to; it selects a built-in OpenCode provider, never a destination. */
  upstreamBaseUrl: string;
  /** The lease is `model_only`: the runtime's own hosted provider tools are switched off where it has a switch. */
  modelOnly: boolean;
}): RemoteProviderBindingFrame {
  // Every segment is already constrained — the adapter type comes from the
  // runtime-adapter catalog, the ids are generated identifiers — and the
  // daemon validates the shape again before it builds a path from it.
  // The isolated and the networked launch of one backend keep separate CLI state (`runtimeProfileKey`).
  const profile_key = runtimeProfileKey(input.scope, input.runtimeKey, input.providerId, input.modelOnly);
  // A bound run reaches its backend through the lease this frame carries, so
  // it needs no login and gets no link: linking one in would put the machine's
  // subscription credential inside a profile that is not using it. B67 applies
  // in full, which is what `credential_source` tells the daemon.
  const login_link = null;
  const credential_source = "provider_lease" as const;
  if (input.runtimeKey === "claude_code") {
    // Claude has no binding-supplied config file; what it needs is an empty
    // profile so this machine's own login is not visible, plus the endpoint.
    const env: Record<string, string> = {
      ANTHROPIC_BASE_URL: input.leaseUrl,
      ANTHROPIC_AUTH_TOKEN: input.leaseToken,
    };
    if (input.model) {
      env.ANTHROPIC_MODEL = input.model;
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = input.model;
      env.ANTHROPIC_DEFAULT_OPUS_MODEL = input.model;
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = input.model;
    }
    return { profile_key, env, profile_env: boundProfileEnv("claude_code"), files: [], credential_source, login_link };
  }

  const model = input.model!;
  if (input.runtimeKey === "codex_cli") {
    const catalogRelative = ".codex/model-catalogs/rainver-provider.json";
    return {
      profile_key,
      env: {},
      profile_env: boundProfileEnv("codex_cli"),
      credential_source,
      login_link,
      files: [
        {
          relative_path: catalogRelative,
          contents: JSON.stringify(codexModelCatalog(input.providerName, model, input.availableModels), null, 2),
        },
        {
          relative_path: ".codex/config.toml",
          // The catalog path must be absolute on the executing machine and
          // only the daemon knows the profile root, so it is a placeholder —
          // substituted **after** TOML escaping, since a Windows profile root
          // (`C:\\Users\\…`) inside a quoted string has to be escaped as a
          // path, not as the literal placeholder text.
          contents: renderCodexProviderToml({
            providerName: input.providerName,
            proxyBaseUrl: input.leaseUrl,
            leaseToken: input.leaseToken,
            model,
            catalogPath: `${PROFILE_ROOT_PLACEHOLDER}/${catalogRelative}`,
            hostedWebSearch: !input.modelOnly,
          }),
          escape: "toml_basic_string",
        },
      ],
    };
  }

  const document: Record<string, unknown> = {};
  const openCodeProvider = applyOpenCodeProviderConfig(document, {
    route: input.route,
    providerType: input.providerType,
    upstreamBaseUrl: input.upstreamBaseUrl,
    providerName: input.providerName,
    proxyBaseUrl: input.leaseUrl,
    leaseToken: input.leaseToken,
    model,
    availableModels: input.availableModels,
  });
  document.model = openCodeModelId(model, openCodeProvider);
  return {
    profile_key,
    env: {},
    // OpenCode reads its provider configuration from one file; the XDG
    // state roots come from the declared boundary like every other runtime.
    profile_env: boundProfileEnv("opencode", { OPENCODE_CONFIG: "opencode.json" }),
    credential_source,
    login_link,
    files: [{ relative_path: "opencode.json", contents: JSON.stringify(document, null, 2) }],
  };
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => (typeof item === "string" && item.trim() ? [item.trim()] : []));
}

/**
 * The egress destination the live gate recorded on this Run's prepared Delivery (`delivery_metadata_json`), or
 * null when the Delivery is not this Run's or recorded none — which a caller treats as not external.
 */
export async function preparedDeliveryDestination(
  db: Queryable, run: Pick<AgentRunRecord, "id" | "space_id">, deliveryId: string,
): Promise<string | null> {
  return (await db.query<{ destination: string | null }>(
    `SELECT delivery_metadata_json->>'egress_destination' AS destination FROM invocation_deliveries
      WHERE id=$1 AND space_id=$2 AND invocation_id=$3`,
    [deliveryId, run.space_id, run.id],
  )).rows[0]?.destination ?? null;
}

/**
 * Whether the Run's latest execution control snapshot admitted it to `providerId` as a local destination
 * only: a model-provider egress to that Provider with no external egress allowed (`providerEgress` records
 * `external_egress_allowed: false` exactly for a destination it judged local). A Run with no snapshot
 * (released by its launch's own lease instead) is not held here.
 */
async function admittedLocalOnly(db: Queryable, run: Pick<AgentRunRecord, "id" | "space_id">, providerId: string): Promise<boolean> {
  const egress = (await db.query<{ egress: Record<string, unknown> | null }>(
    `SELECT snapshot_json->'egress' AS egress FROM execution_control_snapshots
      WHERE run_id=$1 AND space_id=$2 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [run.id, run.space_id],
  )).rows[0]?.egress;
  return !!egress && egress.destination_type === "model_provider" && egress.destination_id === providerId
    && egress.external_egress_allowed !== true;
}
