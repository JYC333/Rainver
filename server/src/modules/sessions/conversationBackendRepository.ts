import { randomUUID } from "node:crypto";
import type {
  ConversationAccountModels,
  ConversationBackendBinding,
  ConversationBackendOption,
  ConversationGitSnapshot,
  RuntimeSessionConfigOption,
  RuntimeSessionConfigSelection,
  RuntimePromptCapabilities,
} from "@rainver/protocol";
import type { RunGitSnapshot } from "../runs/contractSnapshot.js";
import { getRuntimeAdapterSpec, isAcpRuntimeAdapter, isLocalCliRuntimeAdapter } from "../runtimeAdapters/index.js";
import {
  isProviderEligibleForUser,
  loadProviderEligibility,
  providerCredentialEligibilitySql,
} from "../providers/eligibility.js";
import { isStale } from "../hosts/liveness.js";
import { hostInstallationIds, hostInstallationOptions, hostInstallationPromptCapabilities, nativeAccountProblem, normalizeHostCapabilities, reportedAccountLabel } from "../hosts/capabilities.js";
import type { ServerConfig } from "../../config.js";
import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { hostProviderProxyBaseUrl, PROVIDER_PROXY_UNREACHABLE } from "../runs/hostProviderProxyAddress.js";
import { decorateOpenCodeModelSources } from "./conversationModelSourceRead.js";
import {
  liveMiniMaxConversationModels,
  modelsFromCapabilities,
  providerConversationModels,
  sessionOptionsForBackend,
} from "./providerConversationModels.js";
import { loadRuntimeProfileSnapshot, projectRuntimeProfileSnapshot } from "./runtimeProfileSnapshot.js";
import {rebindConversationRuntime} from '../hosts/conversationAccountBinding.js';
import { conversationAccountModels } from "../hosts/accountModels.js";
import { chosenInstallation, effectiveAccountChoice, type ConversationAgent } from "./accountChoice.js";
import { hasSelectableModelOptions, readObservedSessionConfigOptions } from "./observedSessionOptions.js";

interface BackendRow {
  agent_kind: string;
  runtime_profile_id: string;
  name: string;
  runtime_key: string;
  model_name: string | null;
  model_provider_id: string | null;
  provider_type: string | null;
  provider_enabled: boolean | null;
  provider_grant_enabled: boolean | null;
  provider_owner_user_id: string | null;
  provider_credential_type: string | null;
  provider_has_eligible_credential: boolean | null;
  execution_host_id: string | null;
  workspace_location_id: string | null;
  location_project_folder_id: string | null;
  workspace_mode?: "location" | "managed" | null;
  runtime_installation: string | null;
  host_kind: "server" | "remote" | null;
  host_name: string | null;
  host_owner_user_id: string | null;
  host_status: string | null;
  host_last_heartbeat_at: string | null;
  host_capabilities_json: unknown;
  host_provider_proxy_base_url: string | null;
  provider_capabilities_json: unknown;
  provider_default_model: string | null;
  location_status: string | null;
  location_project_id: string | null;
  location_folder_name: string | null;
  location_execution_ready: boolean | null;
  location_branch: string | null;
  location_git_head: string | null;
  location_dirty: boolean | null;
  is_default: boolean;
  profile_backend_mode: "runtime_native" | "model_provider";
  profile_model_provider_id: string | null;
  profile_model_name: string | null;
  provider_name: string | null;
}

interface BindingRow {
  agent_kind: string;
  binding_id: string;
  runtime_profile_id: string;
  runtime_key: string;
  backend_mode: "runtime_native" | "model_provider";
  model_name: string | null;
  model_provider_id: string | null;
  runtime_config_json: Record<string, unknown>;
  runtime_policy_json: Record<string, unknown>;
  execution_host_id: string | null;
  workspace_location_id: string | null;
  workspace_mode: "location" | "managed" | null;
  runtime_installation: string | null;
}

export interface ResolvedConversationBackend extends ConversationBackendBinding {
  /** Present on a persisted binding. A constructed value may omit it. */
  agent_kind?: string;
  binding_id: string;
  model_name: string | null;
  model_provider_id: string | null;
  runtime_config_json: Record<string, unknown>;
  runtime_policy_json: Record<string, unknown>;
  execution_host_id: string | null;
  workspace_location_id: string | null;
  workspace_mode?: "location" | "managed" | null;
  runtime_installation: string | null;
  session_config_options?: RuntimeSessionConfigOption[];
  /** Where this conversation's accounts list different models (`hosts/accountModels.ts`). */
  account_models?: ConversationAccountModels;
  prompt_capabilities?: RuntimePromptCapabilities | null;
  /** Git snapshot captured with the backend's current execution target. */
  git_snapshot?: RunGitSnapshot | null;
  /** Set for a Provider binding. Denied means this user must not see or save its models. */
  provider_access?: "granted" | "denied";
}

/** `model_provider_id` present: the backend this conversation froze, which answers instead of the Profile's current one. */
type PinnedBackendWorkspace = Pick<ResolvedConversationBackend,
  "runtime_profile_id" | "execution_host_id" | "workspace_mode" | "workspace_location_id">
  & Partial<Pick<ResolvedConversationBackend, "model_provider_id" | "model_name" | "runtime_key" | "runtime_installation">>;

function effectivePromptCapabilities(profile: BackendRow): RuntimePromptCapabilities | null {
  const hostBound = Boolean(profile.execution_host_id && profile.workspace_mode && profile.runtime_installation);
  const runtime = hostBound
    ? hostInstallationPromptCapabilities(profile.host_capabilities_json, profile.runtime_key, profile.runtime_installation!)
    : null;
  return {
    image: effectiveImageCapability(profile, hostBound, runtime),
    embedded_context: runtime?.embedded_context ?? null,
    // ACP's v1 baseline includes ResourceLink. Keep it explicit in the
    // normalized read model so admission can distinguish an old/unknown host
    // report from a runtime that actively rejects links.
    resource_link: runtime?.resource_link ?? null,
  };
}

function effectiveImageCapability(
  profile: BackendRow,
  hostBound: boolean,
  runtime: RuntimePromptCapabilities | null,
): boolean | null {
  const hostOwnsAcpModel = hostBound
    && isAcpRuntimeAdapter(profile.runtime_key)
    && profile.model_provider_id === null;
  if (hostOwnsAcpModel) {
    // An unbound ACP installation owns both the login and the model selected
    // through its session config. There is intentionally no server Provider
    // catalog to intersect with this capability; ACP is the authority here.
    return runtime?.image ?? null;
  }
  return combineCapability(
    runtime?.image ?? null,
    explicitModelImageCapability(profile.provider_capabilities_json, profile.model_name),
  );
}

function explicitModelImageCapability(value: unknown, model: string | null): boolean | null {
  if (!model || !value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const modelCapabilities = source.model_capabilities;
  if (modelCapabilities && typeof modelCapabilities === "object" && !Array.isArray(modelCapabilities)) {
    const candidate = (modelCapabilities as Record<string, unknown>)[model];
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const record = candidate as Record<string, unknown>;
      if (typeof record.image_input === "boolean") return record.image_input;
      if (typeof record.image === "boolean") return record.image;
    }
  }
  const listed = source.image_input_models;
  if (Array.isArray(listed) && listed.every((item) => typeof item === "string")) {
    return listed.includes(model);
  }
  const modelList = source.models;
  if (Array.isArray(modelList)) {
    const entry = modelList.find((item) => item && typeof item === "object" && !Array.isArray(item)
      && (item as Record<string, unknown>).id === model);
    if (entry && typeof entry === "object") {
      const record = entry as Record<string, unknown>;
      if (typeof record.image_input === "boolean") return record.image_input;
      if (typeof record.image === "boolean") return record.image;
    }
  }
  return null;
}

function combineCapability(left: boolean | null, right: boolean | null): boolean | null {
  if (left === false || right === false) return false;
  if (left === true && right === true) return true;
  return null;
}

export class ConversationBackendError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "ConversationBackendError";
  }
}

export class PgConversationBackendRepository {
  constructor(
    private readonly db: Queryable,
    /** Present on conversation settings and send. Absent callers do not block on a derived proxy address. */
    private readonly config: ServerConfig | null = null,
  ) {}

  /** Only the member binding owns the model. Old Runs may have injected defaults. */
  async sessionConfig(spaceId: string, sessionId: string, agentId: string): Promise<RuntimeSessionConfigSelection[]> {
    const result = await this.db.query<{ config: RuntimeSessionConfigSelection[] | null }>(
      `SELECT COALESCE(binding.session_config_json, (
         SELECT jsonb_path_query_array(
           run.model_override_json->'acp_session_config',
           '$[*] ? (@.category != "model" || @.category == null)'
         ) FROM runs run
          WHERE run.space_id = binding.space_id AND run.session_id = binding.session_id
            AND run.agent_id = binding.agent_id AND run.model_override_json ? 'acp_session_config'
            AND run.model_override_json->'wechat_reply' IS DISTINCT FROM 'true'::jsonb
            AND run.instructed_by_agent_id IS DISTINCT FROM run.agent_id
          ORDER BY run.created_at DESC, run.id DESC LIMIT 1
       )) AS config FROM session_conversation_backends binding
        WHERE binding.space_id = $1 AND binding.session_id = $2 AND binding.agent_id = $3`,
      [spaceId, sessionId, agentId],
    );
    return result.rows[0]?.config ?? [];
  }

  async saveSessionConfig(spaceId: string, sessionId: string, agentId: string,
    selections: RuntimeSessionConfigSelection[]): Promise<void> {
    const result = await this.db.query(
      `UPDATE session_conversation_backends SET session_config_json = $4::jsonb, updated_at = now()
        WHERE space_id = $1 AND session_id = $2 AND agent_id = $3 RETURNING id`,
      [spaceId, sessionId, agentId, JSON.stringify(selections)],
    );
    if (!result.rows[0]) throw new ConversationBackendError("Conversation Agent binding not found", 404);
  }

  /** What this Agent's clones use here; null follows the Agent. */
  async cloneConfig(spaceId: string, sessionId: string, agentId: string): Promise<RuntimeSessionConfigSelection[] | null> {
    const result = await this.db.query<{ config: RuntimeSessionConfigSelection[] | null }>(
      `SELECT clone_config_json AS config FROM session_conversation_backends
        WHERE space_id = $1 AND session_id = $2 AND agent_id = $3`,
      [spaceId, sessionId, agentId],
    );
    return result.rows[0]?.config ?? null;
  }

  async saveCloneConfig(spaceId: string, sessionId: string, agentId: string,
    selections: RuntimeSessionConfigSelection[] | null): Promise<void> {
    const result = await this.db.query(
      `UPDATE session_conversation_backends SET clone_config_json = $4::jsonb, updated_at = now()
        WHERE space_id = $1 AND session_id = $2 AND agent_id = $3 RETURNING id`,
      [spaceId, sessionId, agentId, selections ? JSON.stringify(selections) : null],
    );
    if (!result.rows[0]) throw new ConversationBackendError("Conversation Agent binding not found", 404);
  }

  async listOptions(
    spaceId: string,
    userId: string,
    agentId: string,
    projectId: string | null = null,
    workspaceScope?: PinnedBackendWorkspace | "room-runtime",
    onlyProfileId?: string,
    modelSourceSessionId?: string,
    catalog: "live" | "local" = "live",
  ): Promise<ConversationBackendOption[]> {
    const runtimeOnly = workspaceScope === "room-runtime";
    const pinned = runtimeOnly ? undefined : workspaceScope;
    const profiles = await this.db.query<BackendRow>(
        `SELECT agent.agent_kind,
                profile.id AS runtime_profile_id, profile.name,
                backend.runtime_key, backend.model_name,
                backend.model_provider_id,
                provider.provider_type,
                provider.enabled AS provider_enabled,
                provider_grant.enabled AS provider_grant_enabled,
                provider.owner_user_id AS provider_owner_user_id,
                provider_credential.credential_type AS provider_credential_type,
                ${providerCredentialEligibilitySql("provider.id", "provider.credential_id", "provider_credential")}
                  AS provider_has_eligible_credential,
                profile.execution_host_id,
                workspace.location_id AS workspace_location_id,
                workspace.mode AS workspace_mode,
                backend.runtime_installation,
                host.kind AS host_kind,
                host.name AS host_name,
                host.owner_user_id AS host_owner_user_id,
                host.status AS host_status,
                host.last_heartbeat_at AS host_last_heartbeat_at,
                host.capabilities_json AS host_capabilities_json,
                host.provider_proxy_base_url AS host_provider_proxy_base_url,
                provider.capabilities_json AS provider_capabilities_json,
                provider.default_model AS provider_default_model,
                location.status AS location_status,
                location.project_folder_id AS location_project_folder_id,
                location_folder.project_id AS location_project_id,
                location_folder.name AS location_folder_name,
                location.execution_ready AS location_execution_ready,
                location.branch AS location_branch,
                location.git_head AS location_git_head,
                location.dirty AS location_dirty,
                profile.is_default,
                profile.backend_mode AS profile_backend_mode,
                profile.model_provider_id AS profile_model_provider_id,
                profile.model_name AS profile_model_name,
                provider.name AS provider_name
           FROM agent_runtime_profiles profile
           JOIN agents agent
             ON agent.id = profile.agent_id
            AND agent.space_id = profile.space_id
           CROSS JOIN LATERAL (
             SELECT CASE WHEN $9 AND profile.id = $3 THEN $10::varchar ELSE profile.model_provider_id END AS model_provider_id,
                    CASE WHEN $9 AND profile.id = $3 THEN $11::varchar ELSE profile.model_name END AS model_name,
                    CASE WHEN $12::varchar IS NOT NULL AND profile.id = $3 THEN $12::varchar ELSE profile.runtime_key END AS runtime_key,
                    CASE WHEN $13::varchar IS NOT NULL AND profile.id = $3 THEN $13::varchar ELSE profile.runtime_installation END AS runtime_installation
           ) backend
           LEFT JOIN model_providers provider
             ON provider.id = backend.model_provider_id
           LEFT JOIN model_provider_space_grants provider_grant
            ON provider_grant.provider_id = backend.model_provider_id
            AND provider_grant.space_id = profile.space_id
           LEFT JOIN credentials provider_credential
             ON provider_credential.id = provider.credential_id
           LEFT JOIN hosts host
             ON host.id = profile.execution_host_id
           CROSS JOIN LATERAL (
             SELECT CASE WHEN $7 THEN NULL
                         WHEN profile.id = $3 AND profile.execution_host_id = $4
                       THEN $5::varchar ELSE profile.workspace_location_id END AS location_id,
                    CASE WHEN profile.id = $3 AND profile.execution_host_id = $4
                       THEN $6::varchar ELSE profile.workspace_mode END AS mode
           ) workspace
           LEFT JOIN workspace_locations location
             ON location.id = workspace.location_id
            AND location.execution_host_id = profile.execution_host_id
           LEFT JOIN project_folders location_folder
             ON location_folder.id = location.project_folder_id
          WHERE profile.space_id = $1
            AND profile.agent_id = $2
            AND profile.enabled = true
            AND ($8::varchar IS NULL OR profile.id = $8)
          ORDER BY CASE WHEN agent.agent_kind = 'system_assistant'
                        THEN COALESCE(provider_grant.is_default, false)
                        ELSE false END DESC,
                   profile.is_default DESC,
                   profile.created_at ASC, profile.id ASC`,
      [spaceId, agentId, pinned?.runtime_profile_id ?? null, pinned?.execution_host_id ?? null,
        pinned?.workspace_location_id ?? null, pinned?.workspace_mode ?? null, runtimeOnly, onlyProfileId ?? null,
        pinned?.model_provider_id !== undefined, pinned?.model_provider_id ?? null, pinned?.model_name ?? null,
        pinned?.runtime_key ?? null, pinned?.runtime_installation ?? null],
    );

    // The composer needs the saved binding and Host capabilities. Only the
    // settings picker needs a live model list. Proxy checks still use config.
    const catalogConfig = catalog === "live" ? this.config : null;
    const snapshotKnown = Boolean(pinned && "model_provider_id" in pinned);
    const described = await Promise.all(profiles.rows.map(async (profile) => {
      const usesProfileLocation = !runtimeOnly && profile.workspace_mode === "location";
      if (usesProfileLocation && (!projectId || profile.location_project_id !== projectId)) return [];
      const spec = getRuntimeAdapterSpec(profile.runtime_key);
      if (!spec || spec.implementation_status !== "implemented") return [];
      const hostBound = Boolean(
        profile.execution_host_id && profile.workspace_mode && profile.runtime_installation,
      );
      // A CLI profile that names no execution host runs nowhere. There is no
      // server-side copy of a vendor CLI to fall back to.
      if (!hostBound && isLocalCliRuntimeAdapter(profile.runtime_key)) return [];
      const providerAvailable =
        profile.model_provider_id !== null &&
        isProviderEligibleForUser(profile, userId);
      if (
        !hostBound &&
        spec.credentials.credential_mode === "cli_profile_or_model_provider" &&
        !providerAvailable
      ) {
        return [];
      }
      // The built-in host is a daemon like any other: it can be stopped, and
      // its container can be down while the control plane is up. Do not waive
      // the liveness check. "Server" would look usable with nothing running,
      // and the person would find out at send time. Ownership is the only
      // thing that does not apply to it — there is no owner to be (ADR 0016 §3).
      const hostOnline = hostBound
        && profile.host_status === "online"
        && !isStale(profile.host_last_heartbeat_at);
      const hostOwnerIsMe = hostBound && (
        profile.host_kind === "server" || profile.host_owner_user_id === userId
      );
      const installationAvailable = hostBound
        && hostInstallationIds(profile.host_capabilities_json, profile.runtime_key).includes(
          profile.runtime_installation!,
        );
      const accountProblem = hostBound && profile.model_provider_id === null
        ? nativeAccountProblem(normalizeHostCapabilities(profile.host_capabilities_json).installations[profile.runtime_key]
          ?.find((copy) => copy.id === profile.runtime_installation)?.native_account)
        : null;
      let usable = true;
      let reason: string | null = null;
      if (hostBound && !hostOwnerIsMe) {
        usable = false;
        reason = "Only the Host owner can trigger this Agent from a Room.";
      } else if (hostBound && !hostOnline) {
        usable = false;
        reason = "The execution Host is offline.";
      } else if (hostBound && usesProfileLocation && profile.location_status !== "active") {
        usable = false;
        reason = "The bound Workspace Location is unavailable.";
      } else if (hostBound && usesProfileLocation && profile.location_execution_ready !== true) {
        usable = false;
        reason = "The bound Workspace Location is not ready.";
      } else if (hostBound && !installationAvailable) {
        usable = false;
        reason = "The selected runtime installation is unavailable on the Host.";
      } else if (accountProblem) {
        usable = false;
        reason = accountProblem;
      } else if (hostBound && profile.model_provider_id !== null && !providerAvailable) {
        usable = false;
        reason = "The bound model Provider is unavailable in this Space.";
      } else if (
        hostBound && profile.model_provider_id !== null && this.config
        && (!profile.host_kind || !hostProviderProxyBaseUrl({
          kind: profile.host_kind,
          provider_proxy_base_url: profile.host_provider_proxy_base_url,
        }, this.config))
      ) {
        usable = false;
        reason = PROVIDER_PROXY_UNREACHABLE;
      }
      const native = hostBound && profile.model_provider_id === null && profile.runtime_installation !== null;
      // Before the first message no thread holds the account a person named; their choice does.
      const account = native && !pinned && !runtimeOnly && modelSourceSessionId
        ? await this.nextInstallation({ spaceId, sessionId: modelSourceSessionId, agentId }, profile, profile) : null;
      const answering = account ? { ...profile, runtime_installation: account } : profile;
      const sessionOptions = hostBound && profile.runtime_installation
        ? await this.sessionOptions(answering, spaceId, userId, agentId, modelSourceSessionId ?? null, hostOwnerIsMe, providerAvailable, catalogConfig)
        : [];
      const decorated = modelSourceSessionId
        ? await decorateOpenCodeModelSources(this.db, catalogConfig, {
          spaceId, userId, sessionId: modelSourceSessionId, agentId, profile,
          options: sessionOptions, providerAvailable, snapshotKnown,
        })
        : null;
      const accountModels = native && modelSourceSessionId && !decorated
        ? await conversationAccountModels(this.db, {
          spaceId, sessionId: modelSourceSessionId, agentId, userId, hostId: profile.execution_host_id!, runtimeKey: profile.runtime_key,
          installation: answering.runtime_installation!, capabilities: profile.host_capabilities_json, options: sessionOptions,
        })
        : null;
      return [{
        runtime_profile_id: profile.runtime_profile_id,
        name: profile.name,
        is_default: profile.is_default,
        runtime_name: spec.display_name,
        runtime_installation: hostBound ? profile.runtime_installation : null,
        ...(hostBound ? reportedAccountLabel(profile.host_capabilities_json, profile.runtime_key, profile.runtime_installation) : {}),
        workspace_name: usesProfileLocation ? profile.location_folder_name : null,
        runtime_key: profile.runtime_key,
        model_name: profile.model_name,
        usable,
        reason,
        host_bound: hostBound,
        host_id: hostBound ? profile.execution_host_id : null,
        workspace_mode: hostBound && !runtimeOnly ? profile.workspace_mode : null,
        project_folder_id: hostBound ? profile.location_project_folder_id : null,
        workspace_location_id: hostBound ? profile.workspace_location_id : null,
        host_name: hostBound ? profile.host_name : null,
        host_online: hostBound ? hostOnline : null,
        host_owner_is_me: hostBound ? hostOwnerIsMe : null,
        git: runtimeOnly ? null : backendGitSnapshot(profile, hostBound),
        session_config_options: decorated?.options ?? sessionOptions,
        ...(decorated ? { model_sources: decorated.model_sources } : {}),
        ...(accountModels ? { account_models: accountModels } : {}),
        prompt_capabilities: effectivePromptCapabilities(profile),
      }];
    }));
    return described.flat();
  }

  /** A named account takes effect at the next turn; settings already list and accept what that turn can use. */
  private async answerForNextTurn(pinned: ResolvedConversationBackend, target: ConversationAgent): Promise<void> {
    if (!pinned.model_provider_id) pinned.runtime_installation = await this.nextInstallation(target, pinned, pinned);
  }

  /** The copy and account the next turn uses, where the person's choice already settles it. */
  private async nextInstallation(
    target: ConversationAgent,
    profile: { runtime_key: string; runtime_installation: string | null; execution_host_id: string | null },
    thread: { runtime_key: string; runtime_installation: string | null },
  ): Promise<string | null> {
    if (!profile.execution_host_id) return thread.runtime_installation;
    const { choice } = await effectiveAccountChoice(this.db, { ...target, hostId: profile.execution_host_id, runtimeKey: thread.runtime_key });
    return choice ? chosenInstallation(profile, thread, choice) : thread.runtime_installation;
  }

  private async sessionOptions(
    profile: BackendRow,
    spaceId: string,
    userId: string,
    agentId: string,
    sessionId: string | null,
    hostOwnerIsMe: boolean,
    providerAvailable: boolean,
    catalogConfig: ServerConfig | null,
  ): Promise<RuntimeSessionConfigOption[]> {
    const native = hostInstallationOptions(profile.host_capabilities_json, profile.runtime_key, profile.runtime_installation!);
    if (!profile.model_provider_id) {
      if (hasSelectableModelOptions(native) || !sessionId || !hostOwnerIsMe || !profile.execution_host_id || !profile.runtime_installation) {
        return sessionOptionsForBackend(native, null, null);
      }
      const observed = await readObservedSessionConfigOptions(this.db, {
        spaceId,
        sessionId,
        agentId,
        userId,
        hostId: profile.execution_host_id,
        hostCapabilities: profile.host_capabilities_json,
        runtimeKey: profile.runtime_key,
        installation: profile.runtime_installation,
      });
      const merged = observed.length > 0
        ? [...native.filter((option) => option.category !== "model"), ...observed]
        : native;
      return sessionOptionsForBackend(merged, null, null);
    }
    // An unauthorized person sees mode options only. No configured or default model ids.
    if (!providerAvailable) return sessionOptionsForBackend(native, [], null);
    const live = catalogConfig
      ? await liveMiniMaxConversationModels(catalogConfig, {
        spaceId,
        providerId: profile.model_provider_id,
        providerType: profile.provider_type,
        spend: { kind: "person", user_id: userId },
      })
      : { models: [], verified: profile.provider_type !== "minimax" };
    return sessionOptionsForBackend(native, providerConversationModels({
      fixed: profile.model_name,
      defaultModel: profile.provider_default_model,
      configured: modelsFromCapabilities(profile.provider_capabilities_json),
      live: live.models,
    }), profile.model_name);
  }

  private async providerAccess(spaceId: string, userId: string, providerId: string): Promise<"granted" | "denied"> {
    const row = await loadProviderEligibility(this.db, spaceId, providerId);
    return row && isProviderEligibleForUser(row, userId) ? "granted" : "denied";
  }

  async listOptionsForSession(
    spaceId: string, userId: string, agentId: string, projectId: string | null, sessionId: string | null,
    catalog: "live" | "local" = "live",
  ): Promise<ConversationBackendOption[]> {
    const pinned = sessionId
      ? await this.findConversationResolvedBinding(spaceId, sessionId, agentId, this.db, { allowPendingRebind: true })
      : null;
    if (pinned && sessionId) await this.answerForNextTurn(pinned, { spaceId, sessionId, agentId });
    return this.listOptions(spaceId, userId, agentId, projectId, pinned ?? undefined, undefined, sessionId ?? undefined, pinned ? catalog : "live");
  }

  async resolveBinding(input: {
    space_id: string;
    user_id: string;
    session_id: string;
    agent_id: string;
    requested?: { runtime_profile_id: string } | null;
    usePinnedRuntime?: true;
    /** A turn is about to start on this binding (`rebindConversationRuntime`). */
    turn?: true;
    /** With `turn`: the model asked for this turn alone, by id or name; automatic account choice goes by it. */
    model?: string;
    /** With `usePinnedRuntime`: what is saved now is for later turns, so it answers as the settings menu does. */
    forNextTurn?: true;
  }): Promise<ResolvedConversationBackend> {
    const session = await this.db.query<{ project_id: string | null; initialized: boolean; excluded: boolean }>(
      `SELECT s.project_id, COALESCE(ctx.state = 'initialized', false) AS initialized,
              s.room_id IS NOT NULL AND COALESCE(ctx.state = 'initialized', false) AND NOT EXISTS (
                SELECT 1 FROM session_conversation_backends b
                 WHERE b.space_id = s.space_id AND b.session_id = s.id AND b.agent_id = $3 AND b.participating
              ) AS excluded
         FROM sessions s
         LEFT JOIN conversation_execution_contexts ctx ON ctx.space_id = s.space_id AND ctx.session_id = s.id
        WHERE s.space_id = $1 AND s.id = $2`,
      [input.space_id, input.session_id, input.agent_id],
    );
    const placement = session.rows[0];
    if (!placement) throw new ConversationBackendError("Session not found", 404);
    if (placement.excluded) throw new ConversationBackendError("Agent is not participating in this Conversation; explicitly add it in Conversation settings first",409);
    const projectId = placement.project_id;
    const initialized = placement.initialized;
    if(initialized && !input.usePinnedRuntime)await rebindConversationRuntime(this.db,{spaceId:input.space_id,userId:input.user_id,sessionId:input.session_id,agentId:input.agent_id,requestedProfileId:input.requested?.runtime_profile_id,turn:input.turn,model:input.model});
    // Once initialized, the Conversation-scoped binding is authoritative.
    // Never let a member's user-scoped Room binding shadow the pinned runtime.
    const existing = initialized
      ? await this.findConversationResolvedBinding(
          input.space_id,
          input.session_id,
          input.agent_id,
        )
      : await this.findResolvedBinding(
          input.space_id,
          input.user_id,
          input.session_id,
          input.agent_id,
        );
    if (initialized) {
      if (!existing) {
        throw new ConversationBackendError(
          "The initialized Conversation Agent runtime binding is missing",
          409,
        );
      }
      if (input.requested && input.requested.runtime_profile_id !== existing.runtime_profile_id) {
        throw new ConversationBackendError(
          "CLI runtime is fixed for this Conversation Agent; start a new Conversation to change it",
          409,
        );
      }
      if (input.forNextTurn) await this.answerForNextTurn(existing, { spaceId: input.space_id, sessionId: input.session_id, agentId: input.agent_id });
      // Explicit CLI/copy changes have been reconciled above. An initialized
      // Conversation never re-resolves mutable profile defaults
      // or silently switches to a fallback. Read ACP metadata for its pinned
      // workspace even when the Profile now defaults to another Project.
      // ACP option metadata is read afresh because the installed Agent may
      // legitimately change its catalog without changing this binding.
      const [option] = await this.listOptions(input.space_id, input.user_id, input.agent_id, projectId, existing, existing.runtime_profile_id, input.session_id);
      const provider_access = existing.model_provider_id
        ? await this.providerAccess(input.space_id, input.user_id, existing.model_provider_id)
        : undefined;
      return {
        ...existing,
        session_config_options: option?.session_config_options ?? [],
        ...(option?.account_models ? { account_models: option.account_models } : {}),
        prompt_capabilities: option?.prompt_capabilities ?? null,
        ...(provider_access ? { provider_access } : {}),
      };
    }
    return this.selectBinding(input, projectId, existing);
  }

  /** The caller has admitted the owned WeChat Session and claimed its turn.
   * Its connector selection supplies the backend for each turn.
   */
  async selectWechatPersonalBinding(input: {
    space_id: string;
    user_id: string;
    session_id: string;
    agent_id: string;
    requested: { runtime_profile_id: string };
  }) {
    const previous = await this.findResolvedBinding(input.space_id, input.user_id, input.session_id, input.agent_id);
    const backend = await this.selectBinding(input, null, null);
    return { previous, backend };
  }

  private async selectBinding(input: {
    space_id: string;
    user_id: string;
    session_id: string;
    agent_id: string;
    requested?: { runtime_profile_id: string } | null;
  }, projectId: string | null, existing: ResolvedConversationBackend | null): Promise<ResolvedConversationBackend> {
    const options = await this.listOptions(
      input.space_id,
      input.user_id,
      input.agent_id,
      projectId,
      undefined,
      input.requested?.runtime_profile_id,
      input.session_id,
    );
    const stored = input.requested ? null : existing;
    const storedOption = stored
      ? options.find((candidate) => candidate.runtime_profile_id === stored.runtime_profile_id)
      : null;
    let runtimeProfileId =
      input.requested?.runtime_profile_id ??
      storedOption?.runtime_profile_id ??
      (stored?.agent_kind === "system_assistant" ? options[0]?.runtime_profile_id : stored?.runtime_profile_id) ??
      options[0]?.runtime_profile_id;
    let option = options.find(
      (candidate) => candidate.runtime_profile_id === runtimeProfileId,
    );
    if (stored?.agent_kind === "system_assistant" && !input.requested && !storedOption) {
      runtimeProfileId = options[0]?.runtime_profile_id;
      option = options.find((candidate) => candidate.runtime_profile_id === runtimeProfileId);
    }
    if (!option) {
      throw new ConversationBackendError(
        stored
          ? "The stored conversation backend is no longer eligible; select a new backend"
          : "No eligible conversation backend is available for this user",
        409,
      );
    }
    const hostBoundOption = options.find((candidate) => candidate.host_bound);
    // A person may explicitly pick a server profile before initialization.
    // Implicit resolution must not move a Host-bound Agent onto it.
    if (hostBoundOption && !option.host_bound && !input.requested) {
      throw new ConversationBackendError(
        "Host-bound Agents must use their paired execution Host from a Room",
        409,
      );
    }
    if (option.usable === false) {
      throw new ConversationBackendError(
        option.reason ?? "The selected conversation backend is unavailable",
        409,
      );
    }
    const binding: ConversationBackendBinding = {
      runtime_profile_id: option.runtime_profile_id,
      runtime_key: option.runtime_key,
    };
    const resolved = await this.upsertBinding(input, binding);
    return { ...resolved, session_config_options: option.session_config_options ?? [],
      ...(option.account_models ? { account_models: option.account_models } : {}), prompt_capabilities: option.prompt_capabilities ?? null };
  }

  async findBinding(
    spaceId: string,
    userId: string,
    sessionId: string,
    agentId: string,
  ): Promise<ConversationBackendBinding | null> {
    // Like resolveBinding: once the Conversation is initialized, its one
    // pinned binding answers for every member, not only the one who bound it.
    const binding = await this.isInitialized(spaceId, sessionId)
      ? await this.findConversationResolvedBinding(spaceId, sessionId, agentId, this.db, { allowPendingRebind: true })
      : await this.findResolvedBinding(spaceId, userId, sessionId, agentId);
    return binding
      ? { runtime_profile_id: binding.runtime_profile_id, runtime_key: binding.runtime_key }
      : null;
  }

  private async isInitialized(spaceId: string, sessionId: string): Promise<boolean> {
    const executionContext = await this.db.query<{ state: string }>(
      `SELECT state
         FROM conversation_execution_contexts
        WHERE space_id = $1 AND session_id = $2
        LIMIT 1`,
      [spaceId, sessionId],
    );
    return executionContext.rows[0]?.state === "initialized";
  }

  private async findResolvedBinding(
    spaceId: string,
    userId: string,
    sessionId: string,
    agentId: string,
    db: Queryable = this.db,
  ): Promise<ResolvedConversationBackend | null> {
    const result = await db.query<BindingRow>(
      `SELECT agent.agent_kind,
              binding.id AS binding_id,
              binding.runtime_profile_id,
              binding.runtime_key_snapshot AS runtime_key,
              binding.backend_mode_snapshot AS backend_mode,
              binding.model_name_snapshot AS model_name,
              binding.model_provider_id_snapshot AS model_provider_id,
              binding.runtime_config_snapshot_json AS runtime_config_json,
              binding.runtime_policy_snapshot_json AS runtime_policy_json,
              profile.execution_host_id, profile.workspace_location_id,
              profile.workspace_mode,
              profile.runtime_installation
         FROM session_conversation_backends binding
         JOIN agent_runtime_profiles profile
           ON profile.id = binding.runtime_profile_id
          AND profile.space_id = binding.space_id
          AND profile.agent_id = binding.agent_id
         JOIN agents agent
           ON agent.id = binding.agent_id
          AND agent.space_id = binding.space_id
        WHERE binding.space_id = $1
          AND binding.bound_by_user_id = $2
          AND binding.session_id = $3
          AND binding.agent_id = $4
        LIMIT 1`,
      [spaceId, userId, sessionId, agentId],
    );
    const row = result.rows[0];
    return row ? projectRuntimeProfileSnapshot(row) : null;
  }

  async findConversationResolvedBinding(
    spaceId: string,
    sessionId: string,
    agentId: string,
    db: Queryable = this.db,
    options?: { allowPendingRebind?: boolean },
  ): Promise<ResolvedConversationBackend | null> {
    const allowPendingRebind = options?.allowPendingRebind === true;
    const result = await db.query<BindingRow>(
      `SELECT agent.agent_kind,
              binding.id AS binding_id,
              binding.runtime_profile_id,
              binding.runtime_key_snapshot AS runtime_key,
              binding.backend_mode_snapshot AS backend_mode,
              binding.model_name_snapshot AS model_name,
              binding.model_provider_id_snapshot AS model_provider_id,
              binding.runtime_config_snapshot_json AS runtime_config_json,
              binding.runtime_policy_snapshot_json AS runtime_policy_json,
              thread.execution_host_id, thread.workspace_location_id,
              thread.workspace_mode,
              thread.runtime_installation
         FROM session_conversation_backends binding
         JOIN agent_runtime_profiles profile
           ON profile.id = binding.runtime_profile_id
          AND profile.space_id = binding.space_id
          AND profile.agent_id = binding.agent_id
         JOIN sessions session_row
           ON session_row.id = binding.session_id
          AND session_row.space_id = binding.space_id
         JOIN conversation_execution_contexts context
           ON context.space_id = binding.space_id
          AND context.session_id = binding.session_id
          AND context.state = 'initialized'
         JOIN host_threads thread
           ON thread.agent_id = binding.agent_id
          -- A Room Conversation uses a conversation-scoped Host thread; a
          -- direct Agent Conversation outside a Project owns a direct thread
          -- keyed by its user rather than session_id, and one placed in a
          -- Project its own conversation-scoped thread (an older Project
          -- session may still match the direct one it ran on). The binding is
          -- Conversation-scoped in both cases, so derive the Host-thread
          -- boundary from the Session instead of dropping direct bindings on
          -- the second turn.
          AND (
            (session_row.room_id IS NULL
              AND (
                (thread.container_kind = 'direct'
                  AND thread.container_user_id = session_row.user_id)
                OR (thread.container_kind = 'conversation'
                  AND thread.space_id = binding.space_id
                  AND thread.session_id = binding.session_id)
              ))
            OR (session_row.room_id IS NOT NULL
              AND thread.space_id = binding.space_id
              AND thread.container_kind = 'conversation'
              AND thread.session_id = binding.session_id)
          )
          AND thread.status IN ('active', 'session_reset')
          AND thread.delegation_id IS NULL
          AND thread.execution_host_id = profile.execution_host_id
          AND thread.execution_host_id = context.execution_host_id
          AND thread.workspace_mode = context.primary_workspace_mode
          AND thread.workspace_location_id IS NOT DISTINCT FROM context.primary_workspace_location_id
          AND thread.runtime_key = binding.runtime_key_snapshot
          AND (($4::boolean AND thread.container_kind = 'conversation')
            OR thread.runtime_installation = profile.runtime_installation
            -- The conversation chose another account of the same copy.
            OR (thread.container_kind = 'conversation'
              AND split_part(thread.runtime_installation, '~', 1) = split_part(profile.runtime_installation, '~', 1)))
         JOIN agents agent
           ON agent.id = binding.agent_id
          AND agent.space_id = binding.space_id
        WHERE binding.space_id = $1
          AND binding.session_id = $2
          AND binding.agent_id = $3
          AND profile.enabled = true
        ORDER BY binding.created_at ASC, binding.id ASC
        LIMIT 1`,
      [spaceId, sessionId, agentId, allowPendingRebind],
    );
    const row = result.rows[0];
    return row ? projectRuntimeProfileSnapshot(row) : null;
  }

  private async upsertBinding(
    input: {
      space_id: string;
      user_id: string;
      session_id: string;
      agent_id: string;
    },
    binding: ConversationBackendBinding,
  ): Promise<ResolvedConversationBackend> {
    const now = new Date().toISOString();
    return withQueryableTransaction(this.db, async (db) => {
      const profile = await loadRuntimeProfileSnapshot(db, {
        spaceId: input.space_id,
        agentId: input.agent_id,
        profileId: binding.runtime_profile_id,
      });
      if (!profile) throw new Error("conversation runtime profile was not found");

      const result = await db.query<{ binding_id: string }>(
        `INSERT INTO session_conversation_backends (
            id, space_id, session_id, bound_by_user_id, agent_id, runtime_profile_id,
            runtime_key_snapshot, backend_mode_snapshot,
            model_name_snapshot, model_provider_id_snapshot,
            runtime_config_snapshot_json, runtime_policy_snapshot_json,
            created_at, updated_at
         ) VALUES (
            $1::varchar, $2::varchar, $3::varchar, $4::varchar, $5::varchar, $6::varchar,
            $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::timestamptz, $13::timestamptz
         )
         ON CONFLICT ON CONSTRAINT uq_session_conversation_backends_session_agent
         DO UPDATE SET
           runtime_profile_id = EXCLUDED.runtime_profile_id,
           runtime_key_snapshot = EXCLUDED.runtime_key_snapshot,
           backend_mode_snapshot = EXCLUDED.backend_mode_snapshot,
           model_name_snapshot = EXCLUDED.model_name_snapshot,
           model_provider_id_snapshot = EXCLUDED.model_provider_id_snapshot,
           runtime_config_snapshot_json = EXCLUDED.runtime_config_snapshot_json,
           runtime_policy_snapshot_json = EXCLUDED.runtime_policy_snapshot_json,
           session_config_json = CASE
             WHEN session_conversation_backends.runtime_profile_id = EXCLUDED.runtime_profile_id
             THEN session_conversation_backends.session_config_json ELSE NULL
           END,
           clone_config_json = CASE
             WHEN session_conversation_backends.runtime_profile_id = EXCLUDED.runtime_profile_id
             THEN session_conversation_backends.clone_config_json ELSE NULL
           END,
           updated_at = EXCLUDED.updated_at
         RETURNING id AS binding_id`,
        [
          randomUUID(),
          input.space_id,
          input.session_id,
          input.user_id,
          input.agent_id,
          binding.runtime_profile_id,
          profile.runtime_key,
          profile.backend_mode,
          profile.model_name,
          profile.model_provider_id,
          JSON.stringify(profile.runtime_config_json),
          JSON.stringify(profile.runtime_policy_json),
          now,
        ],
      );
      if (!result.rows[0]) throw new Error("conversation backend binding was not persisted");
      const resolved = await this.findResolvedBinding(
        input.space_id,
        input.user_id,
        input.session_id,
        input.agent_id,
        db,
      );
      if (!resolved) throw new Error("conversation backend binding was not found after persistence");
      return resolved;
    });
  }
}

function backendGitSnapshot(profile: BackendRow, hostBound: boolean): ConversationGitSnapshot | null {
  if (!hostBound || !profile.workspace_mode) return null;
  if (profile.workspace_mode === "managed") {
    return {
      source: "managed_workspace",
      workspace_location_id: null,
      branch: null,
      commit_sha: null,
      dirty: null,
      execution_ready: true,
      observed_at: new Date().toISOString(),
    };
  }
  if (!profile.workspace_location_id) return null;
  return {
    source: "workspace_location",
    workspace_location_id: profile.workspace_location_id,
    branch: profile.location_branch,
    commit_sha: profile.location_git_head,
    dirty: profile.location_dirty,
    execution_ready: profile.location_execution_ready === true,
    observed_at: new Date().toISOString(),
  };
}
