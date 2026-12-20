import {
  HostCapabilitiesSchema,
  RuntimeAccountSchema,
  type HostCapabilities,
  type RuntimeInstallation,
  type RuntimeAuthMethod,
  type RuntimeOptionChoice,
  type RuntimeOptions,
  type RuntimeSessionConfigOption,
  type RuntimeAccount,
  type RuntimePromptCapabilities,
  subscriptionUsageProbe,
} from "@rainver/protocol";

/** Runtimes with a declared quota reader (`SUBSCRIPTION_USAGE_PROBES`), for display and refresh. */
export function hasSubscriptionQuota(runtimeKey: string): boolean {
  return subscriptionUsageProbe(runtimeKey) !== null;
}

/** Runtimes whose readings participate in Room admission; display-only readers do not. */
export function hasSubscriptionQuotaAdmission(runtimeKey: string): boolean {
  const admission = subscriptionUsageProbe(runtimeKey)?.admission;
  return admission === "readings_and_refusals" || admission === "readings";
}

/** Runtimes whose own CLI refusals stand in for a full window at admission. */
export function hasSubscriptionRefusalAdmission(runtimeKey: string): boolean {
  return subscriptionUsageProbe(runtimeKey)?.admission === "readings_and_refusals";
}

/**
 * What a host can run, in the one shape every reader uses. A runtime on a
 * host has one identity — the runtime key and the copy (`own` or
 * `managed:<version>`) — and everything reported about a copy (version, login
 * state, options) is resolved from that installation and its stable HOME.
 *
 * Normalized once when a daemon's hello/heartbeat is recorded. Readers see
 * `runtimes`, `versions`, `installations`, `workspace_read_only`,
 * `ordinary_tools`, `ordinary_tool_accounts` and
 * `ordinary_tools_runs` only. An installation entry
 * that does not parse is dropped. Do not add a second parser for another
 * layout.
 */
export type { HostCapabilities, RuntimeInstallation, RuntimeOptions, RuntimeSessionConfigOption, RuntimePromptCapabilities } from "@rainver/protocol";
export { OWN_INSTALLATION } from "@rainver/protocol";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
function stringMap(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(record(value)).filter((pair): pair is [string, string] => typeof pair[1] === "string"));
}
/** The execution protocol is required; optional capabilities negotiate independently.
 * An unknown cleanup/review extension never disables supported isolated execution. */
function workspaceCapabilities(value: unknown): HostCapabilities['execution_workspaces'] {
  const source = record(value), schema = HostCapabilitiesSchema.shape.execution_workspaces.unwrap();
  const version = schema.shape.version.safeParse(source.version);
  if (!version.success) return undefined;
  const extensions = Object.entries(schema.shape).flatMap(([key, field]) => {
    if (key === 'version') return [];
    const parsed = field.safeParse(source[key]);
    return parsed.success && parsed.data !== undefined ? [[key, parsed.data]] : [];
  });
  return schema.parse({ version: version.data, ...Object.fromEntries(extensions) });
}
function choices(value: unknown): RuntimeOptionChoice[] {
  return Array.isArray(value)
    ? value.flatMap((item) => {
        const entry = record(item);
        return typeof entry.value === "string"
          ? [{ value: entry.value, name: typeof entry.name === "string" ? entry.name : null, description: typeof entry.description === "string" ? entry.description : null, group: typeof entry.group === "string" ? entry.group : null }]
          : [];
      })
    : [];
}
// The protocol's bounds on Agent-reported option text. One option the Agent
// described too generously is dropped or shortened here; left to the final
// schema parse it would fail the whole hello and close the Host's connection.
const MAX_OPTION_ID = 256;
const MAX_OPTION_DESCRIPTION = 2000;
const MAX_OPTION_CATEGORY = 128;
const MAX_AUTH_ARG = 2000;

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_OPTION_ID;
}

function description(value: unknown): string | null {
  return typeof value === "string" ? value.slice(0, MAX_OPTION_DESCRIPTION) : null;
}

function configOptions(value: unknown): RuntimeSessionConfigOption[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): RuntimeSessionConfigOption[] => {
    const entry = record(item);
    if (!identifier(entry.id) || !identifier(entry.name)) return [];
    const base = {
      id: entry.id,
      name: entry.name,
      description: description(entry.description),
      category: typeof entry.category === "string" && entry.category.length <= MAX_OPTION_CATEGORY ? entry.category : null,
    };
    if (entry.type === "boolean" && typeof entry.current_value === "boolean") {
      return [{ ...base, type: "boolean" as const, current_value: entry.current_value }];
    }
    if (entry.type === "select" && typeof entry.current_value === "string") {
      return [{ ...base, type: "select" as const, current_value: entry.current_value, options: choices(entry.options) }];
    }
    return [];
  });
}
function authMethods(value: unknown): RuntimeAuthMethod[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): RuntimeAuthMethod[] => {
    const entry = record(item);
    if (!identifier(entry.id) || !identifier(entry.name) || (entry.type !== "agent" && entry.type !== "terminal")) return [];
    // Arguments are run, not shown, so an over-long one drops the method
    // rather than being shortened into a different command.
    const args = strings(entry.args);
    if (args.some((arg) => arg.length > MAX_AUTH_ARG)) return [];
    return [{
      id: entry.id,
      name: entry.name,
      description: description(entry.description),
      type: entry.type,
      args,
      env: stringMap(entry.env),
    }];
  });
}
function options(value: unknown): RuntimeOptions | null {
  if (!value || typeof value !== "object") return null;
  const entry = record(value);
  return Array.isArray(entry.config_options)
    ? {
        config_options: configOptions(entry.config_options),
        auth_methods: authMethods(entry.auth_methods),
        cli_login_available: entry.cli_login_available === true,
        session_available: typeof entry.session_available === "boolean" ? entry.session_available : null,
        prompt_capabilities: promptCapabilities(entry.prompt_capabilities),
        ...(Array.isArray(entry.native_free_models) ? { native_free_models: nativeFreeModels(entry.native_free_models) } : {}),
      }
    : null;
}

/** Ids outside the wire's limits are dropped, never shortened into another id. */
function nativeFreeModels(value: unknown[]): string[] {
  return [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= 256))].slice(0, 500);
}

function promptCapabilities(value: unknown): RuntimePromptCapabilities | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  return {
    image: typeof entry.image === "boolean" ? entry.image : null,
    embedded_context: typeof entry.embedded_context === "boolean" ? entry.embedded_context : null,
    resource_link: typeof entry.resource_link === "boolean" ? entry.resource_link : null,
  };
}
/**
 * One account the daemon read out of a CLI's credential file. Like an option
 * above, an entry outside the wire's limits (a provider id longer than the
 * schema allows) is dropped here rather than failing the whole hello.
 */
function accounts(value: unknown): RuntimeAccount[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item): RuntimeAccount[] => {
    const entry = record(item);
    const parsed = RuntimeAccountSchema.safeParse({ id: entry.id, kind: entry.kind });
    return parsed.success ? [parsed.data] : [];
  });
}
function installation(value: unknown, reportsSubscriptionQuota: boolean): RuntimeInstallation | null {
  const entry = record(value);
  if (typeof entry.id !== "string") return null;
  const held = accounts(entry.accounts);
  return {
    id: entry.id,
    version: typeof entry.version === "string" ? entry.version : null,
    runtime_version: typeof entry.runtime_version === "string" ? entry.runtime_version : null,
    health_check_protocol: entry.health_check_protocol === "acp" ? "acp" : null,
    logged_in: typeof entry.logged_in === "boolean" ? entry.logged_in : null,
    options: options(entry.options),
    ...(held ? { accounts: held } : {}),
    ...(entry.login_unshareable === true ? { login_unshareable: true as const } : {}),
    // The version kept behind this one, so the host card can offer a rollback.
    // Normalization runs before the row is written, so a field dropped here is
    // a field the product never sees.
    rollback_version: typeof entry.rollback_version === "string" ? entry.rollback_version : null,
    reports_subscription_quota: reportsSubscriptionQuota,
  };
}

export function normalizeHostCapabilities(raw: unknown): HostCapabilities {
  const source = record(raw);
  const runtimes = strings(source.runtimes);
  const versions = stringMap(source.versions);
  const installations: Record<string, RuntimeInstallation[]> = {};
  for (const [runtimeKey, copies] of Object.entries(record(source.installations))) {
    const quota = hasSubscriptionQuota(runtimeKey);
    const parsed = Array.isArray(copies)
      ? copies.flatMap((copy) => { const entry = installation(copy, quota); return entry ? [entry] : []; })
      : [];
    if (parsed.length > 0) installations[runtimeKey] = parsed;
  }
  const workspaces = workspaceCapabilities(source.execution_workspaces);
  return HostCapabilitiesSchema.parse({
    runtimes, versions, installations,
    ...(source.native_workspace_integration===true?{native_workspace_integration:true}:{}),
    ...(source.native_workspace_rebase===true?{native_workspace_rebase:true}:{}),
    ...(source.antigravity_own_updates === true ? { antigravity_own_updates: true } : {}),
    ...(source.managed_cli_updates === true ? { managed_cli_updates: true } : {}),
    ...(HostCapabilitiesSchema.shape.workspace_read_only.safeParse(source.workspace_read_only).success?{workspace_read_only:source.workspace_read_only}:{}),
    ...(workspaces ? { execution_workspaces: workspaces } : {}),
    // Kept whole or not at all: a report that does not parse reads as a daemon
    // without ordinary-tool support, never as tools that are missing.
    ...(HostCapabilitiesSchema.shape.ordinary_tools.safeParse(source.ordinary_tools).success && source.ordinary_tools
      ? { ordinary_tools: source.ordinary_tools } : {}),
    ...(HostCapabilitiesSchema.shape.ordinary_tool_accounts.safeParse(source.ordinary_tool_accounts).success && source.ordinary_tool_accounts
      ? { ordinary_tool_accounts: source.ordinary_tool_accounts } : {}),
    ...(HostCapabilitiesSchema.shape.ordinary_tools_runs.safeParse(source.ordinary_tools_runs).success && source.ordinary_tools_runs
      ? { ordinary_tools_runs: source.ordinary_tools_runs } : {}),
    ...(source.managed_workspace_operations === 1 ? { managed_workspace_operations: 1 as const } : {}),
    ...(source.workspace_profile_operations === 1 ? { workspace_profile_operations: 1 as const } : {}),
    ...(source.legacy_archive_drain === 1 ? { legacy_archive_drain: 1 as const } : {}),
    ...(source.host_command_receipts === 1 ? { host_command_receipts: 1 as const } : {}),
    ...(source.model_channel === 1 ? { model_channel: 1 as const } : {}),
    ...(source.guided_login === 1 ? { guided_login: 1 as const } : {}),
  });
}

/** The copies of a runtime a host reports, by id. */
export function hostInstallationIds(capabilities: unknown, runtimeKey: string): string[] {
  return (normalizeHostCapabilities(capabilities).installations[runtimeKey] ?? []).map((copy) => copy.id);
}

export function hostInstallationOptions(
  capabilities: unknown,
  runtimeKey: string,
  installationId: string,
): RuntimeSessionConfigOption[] {
  return normalizeHostCapabilities(capabilities).installations[runtimeKey]
    ?.find((copy) => copy.id === installationId)?.options?.config_options ?? [];
}

/**
 * The models this copy itself priced at zero without an account, or null when
 * its Host did not report them (an older daemon, a failed read, another runtime).
 */
export function hostInstallationFreeModels(
  capabilities: unknown,
  runtimeKey: string,
  installationId: string,
): string[] | null {
  return normalizeHostCapabilities(capabilities).installations[runtimeKey]
    ?.find((copy) => copy.id === installationId)?.options?.native_free_models ?? null;
}

export function hostInstallationAuthMethods(
  capabilities: unknown,
  runtimeKey: string,
  installationId: string,
): RuntimeAuthMethod[] {
  return normalizeHostCapabilities(capabilities).installations[runtimeKey]
    ?.find((copy) => copy.id === installationId)?.options?.auth_methods ?? [];
}

export function hostInstallationCliLoginAvailable(
  capabilities: unknown,
  runtimeKey: string,
  installationId: string,
): boolean {
  return normalizeHostCapabilities(capabilities).installations[runtimeKey]
    ?.find((copy) => copy.id === installationId)?.options?.cli_login_available === true;
}

export function hostInstallationPromptCapabilities(
  capabilities: unknown,
  runtimeKey: string,
  installationId: string,
): RuntimePromptCapabilities | null {
  return normalizeHostCapabilities(capabilities).installations[runtimeKey]
    ?.find((copy) => copy.id === installationId)?.options?.prompt_capabilities ?? null;
}
