import { isRepositoryAcpRegistryId } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { ScopedSettingsStore } from "../settings/scopedSettings.js";
import { listRuntimeAdapterSpecs, setDynamicRuntimeAdapterSpecs, type RuntimeAdapterSpec } from "../runtimeAdapters/index.js";
import { AcpRegistryError, cachedAcpRegistry, fetchAcpRegistry, setResolvedRegistryEntries, type AcpRegistryEntry } from "./registry.js";
import { ACP_AGENTS_SCOPE_ID, ACP_AGENTS_SETTINGS, ACP_REGISTRY_CACHE_SETTINGS, type EnabledAcpAgent } from "./settings.js";
import { acpAgentStateBoundary } from "./stateBoundaries.js";

/** `acp_<registry id>`, in the same character set the id is validated to. */
export function acpAgentRuntimeKey(registryId: string): string {
  return `acp_${registryId.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
}

/**
 * What an enabled registry agent is to the rest of the server. The launch
 * half is the registry's; everything else is the most conservative reading
 * a runtime nobody here has audited can get: low trust, the machine's own
 * login only, no provider binding, nothing promised about subagents or
 * usage accounting. An operator who wants more for a particular agent writes
 * it a builtin spec. The one thing a registry entry cannot say and dispatch
 * needs — the state boundary — comes from `stateBoundaries.ts` when known.
 */
export function acpAgentRuntimeAdapterSpec(agent: EnabledAcpAgent): RuntimeAdapterSpec {
  // A registry agent's command *is* its adapter type: the daemon resolves it
  // to a managed installation, or to an own copy it verified by handshake.
  const command = acpAgentRuntimeKey(agent.id);
  const state = acpAgentStateBoundary(agent.id);
  return {
    runtime_key: command,
    display_name: agent.name,
    runtime_kind: "local_cli",
    executor_family: "local_cli",
    implementation_status: "implemented",
    enabled_by_default: false,
    subagent_support: "unknown",
    structured_output: "native_event_stream",
    checkpoint_resume: "runtime_session",
    cancellation_reliability: "best_effort",
    observability_level: "structured",
    side_effect_level: "workspace",
    data_exposure: "unknown",
    baseline_trust_level: "low",
    executable: { command, allow_path_override: false },
    invocation: {
      headless_command_template: ["{executable}"],
      protocol: "acp",
      remote_host_only: true,
    },
    distribution: { registry_id: agent.id },
    credentials: {
      credential_mode: "cli_profile",
      credential_runtime_name: command,
      supports_oauth_login_state: false,
      ...(state ? { state } : {}),
    },
    sandbox: {
      requires_file_access: true,
      minimum_sandbox_level: "worktree",
      supports_worktree: true,
      supports_one_shot_docker: false,
      requires_workspace_for_execution: false,
    },
    model: {
      supports_model_override: true,
      model_config_behavior: "uses_model",
    },
    permissions: { supports_permission_bypass: false },
    usage: { usage_accuracy: "unknown", ...(agent.id === "cursor" ? { quota_exhausted_patterns: CURSOR_QUOTA_REFUSALS } : {}) },
    output: { patch_strategy: "git_diff", artifact_path_strategy: "none" },
  };
}

/** What Cursor's CLI prints when a plan's allowance is spent. "Upgrade your plan" alone also answers for a model the plan lacks. */
const CURSOR_QUOTA_REFUSALS = ["you['’]ve hit your usage limit", "total usage limit reached"];

export class AcpAgentService {
  private readonly store: ScopedSettingsStore;

  constructor(private readonly db: Queryable) {
    this.store = new ScopedSettingsStore(db);
  }

  async listEnabled(): Promise<EnabledAcpAgent[]> {
    return (await this.store.get(ACP_AGENTS_SETTINGS, ACP_AGENTS_SCOPE_ID)).value.agents;
  }

  /**
   * `acp_agent.enable`, in the caller's transaction: snapshots a registry
   * entry this process already fetched (the adapter refreshed the registry
   * before the transaction; no network here). Publishing to the process
   * catalog is the caller's after commit; the refresh timer is the backstop.
   */
  async enableIn(registryId: string, userId: string | null): Promise<EnabledAcpAgent> {
    if (isRepositoryAcpRegistryId(registryId)) throw new AcpRegistryError("repository_managed_adapter", "This ACP adapter is managed by the Rainver release", 422);
    const registry = cachedAcpRegistry();
    if (!registry) throw new AcpRegistryError("acp_registry_unavailable", "The ACP registry could not be read just now. Try again.", 409);
    const entry = registry.find((candidate) => candidate.id === registryId);
    if (!entry) throw new AcpRegistryError("acp_agent_not_in_registry", `'${registryId}' is not in the ACP registry.`, 404);
    const agent: EnabledAcpAgent = { ...entry, enabled_at: new Date().toISOString(), enabled_by_user_id: userId };
    const current = await this.listEnabled();
    const agents = [...current.filter((existing) => existing.id !== registryId), agent];
    await this.store.upsert(ACP_AGENTS_SETTINGS, ACP_AGENTS_SCOPE_ID, { agents }, { updatedByUserId: userId });
    return agent;
  }

  /**
   * The hosts that report a copy of an agent — where a managed install still
   * exists. Disabling while one does would orphan files on someone's machine
   * and silently stall threads pinned to it, so it is refused until they are
   * removed.
   */
  async installedOn(registryId: string): Promise<Array<{ host_id: string; name: string }>> {
    const runtimeKey = acpAgentRuntimeKey(registryId);
    return (await this.installationHosts([runtimeKey])).get(runtimeKey) ?? [];
  }

  async installationHosts(runtimeKeys: readonly string[]): Promise<Map<string, Array<{ host_id: string; name: string }>>> {
    const hosts = new Map<string, Array<{ host_id: string; name: string }>>();
    if (runtimeKeys.length === 0) return hosts;
    const result = await this.db.query<{ runtime_key: string; id: string; name: string }>(
      `SELECT requested.runtime_key, h.id, h.name
         FROM hosts h
         CROSS JOIN unnest($1::text[]) AS requested(runtime_key)
         CROSS JOIN LATERAL (VALUES (h.capabilities_json -> 'installations' -> requested.runtime_key)) AS held(copies)
        WHERE h.status <> 'revoked'
          AND CASE WHEN jsonb_typeof(held.copies) = 'array' THEN jsonb_array_length(held.copies) > 0 ELSE false END
        ORDER BY h.name`,
      [[...new Set(runtimeKeys)]],
    );
    for (const row of result.rows) {
      const host = { host_id: row.id, name: row.name };
      const installed = hosts.get(row.runtime_key);
      if (installed) installed.push(host);
      else hosts.set(row.runtime_key, [host]);
    }
    return hosts;
  }

  /** `acp_agent.disable`, in the caller's transaction; publishing is the caller's after commit. */
  async disableIn(registryId: string, userId: string | null): Promise<boolean> {
    const current = await this.listEnabled();
    const agents = current.filter((existing) => existing.id !== registryId);
    if (agents.length === current.length) return false;
    const hosts = await this.installedOn(registryId);
    if (hosts.length > 0) {
      throw new AcpRegistryError(
        "acp_agent_installed",
        `'${registryId}' is still installed on ${hosts.map((host) => host.name).join(", ")}; remove it there first.`,
        409,
      );
    }
    await this.store.upsert(ACP_AGENTS_SETTINGS, ACP_AGENTS_SCOPE_ID, { agents }, { updatedByUserId: userId });
    return true;
  }

  /**
   * Makes the enabled agents visible as runtime adapters in this process.
   * Called at startup and on a timer, because the catalog is process memory
   * and the settings row is what every process agrees on.
   */
  async refreshRuntimeAdapterSpecs(): Promise<number> {
    const agents = await this.listEnabled();
    publish(agents);
    await this.refreshRegistryCache();
    return agents.length;
  }

  /**
   * The same catalog from the database alone, with the last registry answer.
   * A Host looks only for what this process names, and a copy missing from its
   * report counts as removed, so this is complete before any Host is answered.
   */
  async loadRuntimeAdapterSpecs(): Promise<void> {
    publish(await this.listEnabled());
    setResolvedRegistryEntries(await this.storedRegistryEntries());
  }

  /** The last registry answer. Enabled snapshots are an offline bootstrap, not the latest release. */
  private async storedRegistryEntries(): Promise<AcpRegistryEntry[]> {
    const entries = [...(await this.store.get(ACP_REGISTRY_CACHE_SETTINGS, ACP_AGENTS_SCOPE_ID)).value.entries];
    for (const agent of await this.listEnabled()) {
      if (!entries.some(entry => entry.id === agent.id)) entries.push(agent);
    }
    return entries;
  }

  /**
   * Resolves the registry entries builtin adapters install from and keeps
   * them where `hello_ack` can read them without the network: in memory,
   * persisted so a restart without the CDN still has the last answer.
   */
  async refreshRegistryCache(): Promise<void> {
    const wanted = new Set(listRuntimeAdapterSpecs().flatMap((spec) =>
      spec.distribution && "registry_id" in spec.distribution ? [spec.distribution.registry_id] : []));
    const stored = (await this.store.get(ACP_REGISTRY_CACHE_SETTINGS, ACP_AGENTS_SCOPE_ID)).value;
    // Installed copies remain owned and reported by each Host.
    let entries = await this.storedRegistryEntries();
    try {
      const fresh = (await fetchAcpRegistry()).filter((entry) => wanted.has(entry.id));
      const changed = JSON.stringify(fresh) !== JSON.stringify(stored.entries);
      entries = fresh;
      if (changed) {
        await this.store.upsert(ACP_REGISTRY_CACHE_SETTINGS, ACP_AGENTS_SCOPE_ID, { entries: fresh, fetched_at: new Date().toISOString() });
      }
    } catch {
      // Offline or the CDN is down: the last persisted answer stands.
    }
    setResolvedRegistryEntries(entries);
  }
}

function publish(agents: EnabledAcpAgent[]): void {
  setDynamicRuntimeAdapterSpecs(agents.filter(agent => !isRepositoryAcpRegistryId(agent.id)).map(acpAgentRuntimeAdapterSpec));
}
