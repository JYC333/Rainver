import { DevelopmentVerificationHostCapabilitySchema } from "./developmentVerification.js";
import { ExecutionWorkspaceRefSchema, ExecutionWorkspaceCapabilitySchema } from "./executionWorkspaces.js";
/**
 * Execution-host contracts: what a paired host can run, and what a dispatch
 * to it can choose from.
 *
 * The daemon's heartbeat is normalized by the server into `HostCapabilities`
 * before it is stored, so this is the one shape the server, the web, and any
 * other reader agree on — a runtime definition and its installation copy
 * have distinct identities, and everything about a copy lives on the copy.
 */

import { z } from "zod";
import { IdSchema, ISODateTimeSchema } from "./common.js";
import { OrdinaryToolsHostReportSchema } from "./ordinaryTools.js";
import { OrdinaryToolAccountsCapabilitySchema, OrdinaryToolsRunCapabilitySchema } from "./ordinaryToolAccounts.js";
import { RuntimePromptCapabilitiesSchema, type RuntimePromptCapabilities } from "./conversationInput.js";
import { AcpRuntimeInfoSchema } from "./acp.js";
import { NativeAccountsCapabilitySchema, RuntimeNativeAccountSchema } from "./nativeAccounts.js";

export const RuntimeOptionChoiceSchema = z.object({
  value: z.string(),
  /** The runtime's own display name for the choice, when it gave one. */
  name: z.string().nullable(),
  /** What the choice resolves to, when the runtime said (e.g. what `default` means). */
  description: z.string().nullable(),
  /** ACP select group label, when the Agent grouped this choice. */
  group: z.string().nullable().default(null),
});
export type RuntimeOptionChoice = z.infer<typeof RuntimeOptionChoiceSchema>;

/**
 * One ACP session option exactly as the Agent reports it. Categories are UX
 * hints, not a closed vocabulary; unknown categories remain renderable.
 */
const RuntimeSessionConfigOptionBaseSchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
  description: z.string().max(2000).nullable(),
  category: z.string().max(128).nullable(),
});

export const RuntimeSessionConfigOptionSchema = z.discriminatedUnion("type", [
  RuntimeSessionConfigOptionBaseSchema.extend({
    type: z.literal("select"),
    current_value: z.string(),
    options: z.array(RuntimeOptionChoiceSchema),
  }),
  RuntimeSessionConfigOptionBaseSchema.extend({
    type: z.literal("boolean"),
    current_value: z.boolean(),
  }),
]);
export type RuntimeSessionConfigOption = z.infer<typeof RuntimeSessionConfigOptionSchema>;

const MAX_ACP_OPTION_ID = 256;
const MAX_ACP_OPTION_DESCRIPTION = 2000;
const MAX_ACP_OPTION_CATEGORY = 128;
const MAX_ACP_OPTION_CHOICES = 500;

function acpRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function acpTrimmedString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? value : null;
}

function acpDescription(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return value.slice(0, MAX_ACP_OPTION_DESCRIPTION);
}

function parseAcpWireChoice(value: unknown, group: string | null): RuntimeOptionChoice | null {
  const entry = acpRecord(value);
  const id = acpTrimmedString(entry.value, MAX_ACP_OPTION_ID);
  if (!id) return null;
  return {
    value: id,
    name: acpTrimmedString(entry.name, MAX_ACP_OPTION_ID),
    description: acpDescription(entry.description),
    group,
  };
}

function parseAcpWireChoices(value: unknown): RuntimeOptionChoice[] {
  if (!Array.isArray(value)) return [];
  const choices: RuntimeOptionChoice[] = [];
  for (const item of value) {
    if (choices.length >= MAX_ACP_OPTION_CHOICES) break;
    const entry = acpRecord(item);
    if (Array.isArray(entry.options)) {
      const group = acpTrimmedString(entry.name, MAX_ACP_OPTION_ID) ?? acpTrimmedString(entry.group, MAX_ACP_OPTION_ID);
      for (const choice of entry.options) {
        if (choices.length >= MAX_ACP_OPTION_CHOICES) break;
        const parsed = parseAcpWireChoice(choice, group);
        if (parsed) choices.push(parsed);
      }
      continue;
    }
    const parsed = parseAcpWireChoice(entry, null);
    if (parsed) choices.push(parsed);
  }
  return choices;
}

/**
 * Canonical parser for ACP wire `configOptions` (camelCase `currentValue`,
 * grouped select choices, boolean options). Shared by the Host capability probe
 * and the server's live ACP controller so both emit the exact same bounded shape.
 */
export function parseAcpWireConfigOptions(raw: unknown): RuntimeSessionConfigOption[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((value): RuntimeSessionConfigOption[] => {
    const option = acpRecord(value);
    const id = acpTrimmedString(option.id, MAX_ACP_OPTION_ID);
    const name = acpTrimmedString(option.name, MAX_ACP_OPTION_ID) ?? id;
    if (!id || !name) return [];
    const base = {
      id,
      name,
      description: acpDescription(option.description),
      category: acpTrimmedString(option.category, MAX_ACP_OPTION_CATEGORY),
    };
    if (option.type === "boolean" && typeof option.currentValue === "boolean") {
      return [{ ...base, type: "boolean", current_value: option.currentValue }];
    }
    if (option.type === "select" && typeof option.currentValue === "string") {
      return [{ ...base, type: "select", current_value: option.currentValue, options: parseAcpWireChoices(option.options) }];
    }
    return [];
  });
}

export const RuntimeSessionConfigSelectionSchema = z.object({
  id: z.string().trim().min(1).max(256),
  type: z.enum(["select", "boolean"]),
  value: z.union([z.string().max(1000), z.boolean()]),
  category: z.string().max(128).nullable(),
}).strict();
export type RuntimeSessionConfigSelection = z.infer<typeof RuntimeSessionConfigSelectionSchema>;

/**
 * A saved or inherited selection a Run did not apply because the runtime no
 * longer offers the option or the value; the runtime's own default was used.
 * An explicit selection in the request is refused instead of dropped.
 */
export const RuntimeSessionConfigDroppedSelectionSchema = z.object({
  id: z.string().min(1).max(256),
  category: z.string().max(128).nullable(),
  value: z.union([z.string().max(1000), z.boolean()]),
  reason: z.enum(["option_unavailable", "value_unavailable", "not_applied"]),
}).strict();
export type RuntimeSessionConfigDroppedSelection = z.infer<typeof RuntimeSessionConfigDroppedSelectionSchema>;

/**
 * One authentication flow advertised by an Agent during ACP initialize.
 * Missing `type` on the wire is normalized to `agent`, as required by ACP.
 * Terminal arguments and environment are Agent-provided data. Rainver's
 * managed CLI fallback is deliberately represented separately on
 * `RuntimeOptions`, because it is not an ACP authentication method.
 */
export const RuntimeAuthMethodSchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
  description: z.string().max(2000).nullable(),
  type: z.enum(["agent", "terminal"]),
  args: z.array(z.string().max(2000)),
  env: z.record(z.string(), z.string()),
});
export type RuntimeAuthMethod = z.infer<typeof RuntimeAuthMethodSchema>;

/**
 * Cursor's legacy `variants` model picker represents models with a bracketed
 * variant suffix (e.g. `default[]`, `sonnet-4[thinking=high]`), whereas its
 * parameterized picker returns plain model identifiers (e.g. `default`, `gpt-5.2`).
 */
export function isCursorVariantModelValue(value: string): boolean {
  return /^.+\[[^\]]*\]$/.test(value);
}

/**
 * Whether an ACP JSON-RPC error means "authenticate first". The protocol's
 * explicit signal is `data.reason: "auth_required"`; not every Agent uses it
 * (Cursor answers `session/new` with `message: "Authentication required"`),
 * so the message is read too. Shared by the server's session controller and
 * the host daemon's probe so both react the same way: authenticate with the
 * Agent-advertised method, then open the session again.
 */
export function isAcpAuthRequiredError(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const error = value as { message?: unknown; data?: unknown };
  const data = error.data && typeof error.data === "object" ? (error.data as { reason?: unknown; startupFailureReason?: unknown }) : null;
  if (data?.reason === "auth_required") return true;
  if (typeof data?.startupFailureReason === "string"
    && ["gateway_signin_required", "org_pin_mismatch", "org_config_refused"].includes(data.startupFailureReason)) return true;
  return typeof error.message === "string" && /authentication required|not (?:logged|signed) in|unauthenticated/i.test(error.message);
}

/** The first Agent-Auth method an ACP `initialize` result advertised, or null. */
export function acpAgentAuthMethodId(initializeResult: unknown): string | null {
  const methods = initializeResult && typeof initializeResult === "object"
    ? (initializeResult as { authMethods?: unknown }).authMethods
    : null;
  if (!Array.isArray(methods)) return null;
  for (const raw of methods) {
    if (!raw || typeof raw !== "object") continue;
    const method = raw as { id?: unknown; type?: unknown };
    if (typeof method.id !== "string" || !method.id) continue;
    if (method.type === undefined || method.type === "agent") return method.id;
  }
  return null;
}

/** What a copy of a runtime says during ACP initialization/session setup. */
export const RuntimeOptionsSchema = z.object({
  acp: AcpRuntimeInfoSchema.nullable().optional(),
  config_options: z.array(RuntimeSessionConfigOptionSchema),
  auth_methods: z.array(RuntimeAuthMethodSchema).optional(),
  /** Rainver verified that this managed copy supports its fixed top-level `login` command. */
  cli_login_available: z.boolean().optional(),
  /** Whether ACP session/new succeeded; independent of native account state. Null when inconclusive. */
  session_available: z.boolean().nullable().optional(),
  /** ACP initialize prompt capabilities; null means the probe could not establish them. */
  prompt_capabilities: RuntimePromptCapabilitiesSchema.nullable().optional(),
  /**
   * OpenCode only: model ids (`opencode/<id>`) that the copy's own model list,
   * read in an empty state root with no account, prices at zero in every
   * reported tier. A model with no price is not in it. Null when the copy could
   * not be asked or answered in an unknown shape; absent from an older daemon.
   * Neither null nor absent means any model is free.
   */
  native_free_models: z.array(z.string().min(1).max(256)).max(500).nullable().optional(),
});
export type RuntimeOptions = z.infer<typeof RuntimeOptionsSchema>;
export type { RuntimePromptCapabilities };

export const OWN_INSTALLATION = "own";

/** One copy of a runtime on a host: the machine's own PATH install, or a daemon-managed one. */
/** One account a multi-account CLI holds: its provider id and the credential kind (`api`, `oauth`), never the secret. */
export const RuntimeAccountSchema = z.object({
  id: z.string().min(1).max(256),
  kind: z.string().min(1).max(64),
});
export type RuntimeAccount = z.infer<typeof RuntimeAccountSchema>;

export const RuntimeInstallationSchema = z.object({
  /** `own` or `managed:<version>`, with `~<account id>` for an added account (`nativeAccounts.ts`). */
  id: z.string(),
  /** Present only on an added account; the copy's own login has none. */
  native_account: RuntimeNativeAccountSchema.optional(),
  version: z.string().nullable(),
  /** Version reported by the selected native CLI. */
  runtime_version: z.string().nullable().optional(),
  /** The lifecycle health handshake this managed copy passed before activation. */
  health_check_protocol: z.enum(["acp"]).nullable().optional(),
  /** Whether its login state exists; ACP session setup is the generic fallback signal. */
  logged_in: z.boolean().nullable(),
  /** Null when the copy could not be asked and has no configured model either. */
  options: RuntimeOptionsSchema.nullable(),
  /** Present only for a CLI whose login spec declares an accounts format; the list may be empty. */
  accounts: z.array(RuntimeAccountSchema).optional(),
  /**
   * This copy keeps its login inside its own state store, so isolated Agent
   * sessions cannot use it; `logged_in` is then unknown and `options` lists
   * what an Agent session really gets. Absent otherwise.
   */
  login_unshareable: z.literal(true).optional(),
  /** The daemon can run this copy's own logout although its adapter declares no login command. */
  logout_available: z.literal(true).optional(),
  /** Native CLI rollback version for repository bridges, Agent package version otherwise. */
  rollback_version: z.string().nullable().optional(),
  /**
   * Whether this runtime has a subscription quota that can be read at all.
   * Stated by the control plane rather than re-derived from an adapter list
   * the web would have to keep in step: OpenCode bills through whichever
   * provider it is pointed at, and a registry agent's limits are its own
   * product's.
   */
  reports_subscription_quota: z.boolean().optional(),
});
export type RuntimeInstallation = z.infer<typeof RuntimeInstallationSchema>;

export const HostCapabilitiesSchema = z.object({
  execution_workspaces: ExecutionWorkspaceCapabilitySchema.optional(),
  native_workspace_integration:z.literal(true).optional(),
  development_verification: DevelopmentVerificationHostCapabilitySchema.optional(),
  /** Native integration supports the `rebase` publication strategy. */
  native_workspace_rebase:z.literal(true).optional(),
  /** The controlled `prepare` replays a rebase plan into its isolated candidate, without an Agent session. */
  controlled_workspace_rebase:z.literal(true).optional(),
  /** `workspace_integration` answers the read-only `preview`. */
  workspace_merge_preview:z.literal(true).optional(),
  antigravity_own_updates: z.literal(true).optional(),
  managed_cli_updates: z.literal(true).optional(),
  workspace_read_only: z.object({supported:z.boolean(),mechanism:z.literal("bwrap-v1"),reason:z.string().nullable(),/** Launches with `isolation.observe`, beside writers of the same workspace. */observe:z.literal(1).optional()}).optional(),
  /** PATH binaries the daemon found (vendor CLIs and git), for display only. */
  runtimes: z.array(z.string()),
  versions: z.record(z.string(), z.string()),
  /** Every copy of every adapter, keyed by adapter type. */
  installations: z.record(z.string(), z.array(RuntimeInstallationSchema)),
  /**
   * Ordinary CLI tools (`ordinaryTools.ts`). Absent from daemons that predate
   * the report: the control plane shows those Hosts as needing an update and
   * sends them no ordinary-tool request, without refusing their Runtimes.
   */
  ordinary_tools: OrdinaryToolsHostReportSchema.optional(),
  /** Personal ordinary-tool accounts (`ordinaryToolAccounts.ts`); absent from older daemons. */
  ordinary_tool_accounts: OrdinaryToolAccountsCapabilitySchema.optional(),
  /** Ordinary tools and personal accounts inside Runs; absent from older daemons. */
  ordinary_tools_runs: OrdinaryToolsRunCapabilitySchema.optional(),
  /**
   * Managed-workspace archive/restore with a durable operation journal and
   * generation fencing (`operation_id`, `generation`). Absent from older
   * daemons: the control plane sends them legacy archives and no restore.
   */
  managed_workspace_operations: z.literal(1).optional(),
  /**
   * Isolated-workspace `archive_profiles` journaled per Agent under the
   * thread's archive identity, with the same generation fence. Absent: the
   * Host cannot fence a late profile archive, and no launch proceeds on a
   * profile one is owed or was sent for (`host_update_required`).
   */
  workspace_profile_operations: z.literal(1).optional(),
  /**
   * `managed_workspace_legacy_drain`: the daemon can prove its identity-less
   * archives drained and closed. Absent: an archive once sent without an
   * identity keeps the launch and restore barriers on its target refused
   * (`host_update_required`), whatever the Host reports otherwise.
   */
  legacy_archive_drain: z.literal(1).optional(),
  /**
   * Journaled Host commands (`host_command`): durable start/outcome receipts
   * keyed by the control plane's command id, so a lost answer is replayed
   * rather than repeated. Absent: a command is sent at most once and a lost
   * answer leaves it `needs_attention`; a reset of an Agent's profiles is
   * refused (`host_update_required`).
   */
  host_command_receipts: z.literal(1).optional(),
  /**
   * `host_command` also takes `command_run`: a verification command whose
   * answer was lost is asked for again by its id instead of being run again.
   * Absent: an unanswered command has an unknown end.
   */
  verification_command_receipts: z.literal(1).optional(),
  /**
   * `model_channel: 1`: a strict Host can launch a provider-bound Run with
   * egress `none` and a single model channel (`HostLaunchModelChannelSchema`).
   * Absent: the control plane never selects that path, so sensitive plugin
   * data stays unreleased to Runs on this Host (ADR 0030 §4a).
   */
  model_channel: z.literal(1).optional(),
  /** Codex and Claude Code can be signed in without a terminal (`guidedLogin.ts`). Absent: only the terminal login is offered. */
  guided_login: z.literal(1).optional(),
  /** The same for Antigravity. Absent: only the login methods its CLI offers. */
  antigravity_guided_login: z.literal(1).optional(),
  /** Several vendor accounts per CLI copy (`nativeAccounts.ts`). Absent: this Host must be updated first. */
  native_accounts: NativeAccountsCapabilitySchema.optional(),
});
export type HostCapabilities = z.infer<typeof HostCapabilitiesSchema>;

export const HostExecutionTargetLocationSchema = z.object({
  id: IdSchema,
  project_folder_id: IdSchema,
  folder_name: z.string().trim().min(1),
  display_path: z.string().nullable(),
  execution_ready: z.boolean(),
}).strict();
export type HostExecutionTargetLocation = z.infer<typeof HostExecutionTargetLocationSchema>;

/** A copy as an execution choice: enough to say which version runs and what its own account can do for an Agent. */
export const HostExecutionTargetInstallationSchema = RuntimeInstallationSchema
  .pick({ id: true, version: true, logged_in: true, runtime_version: true, login_unshareable: true, native_account: true })
  .extend({
    /** How many models the copy itself listed at its last report; null when it listed none it could confirm. */
    native_model_count: z.number().int().nonnegative().nullable().optional(),
  });
export type HostExecutionTargetInstallation = z.infer<typeof HostExecutionTargetInstallationSchema>;

export const HostExecutionTargetRuntimeSchema = z.object({
  runtime_key: z.string().trim().min(1),
  display_name: z.string().trim().min(1),
  installations: z.array(HostExecutionTargetInstallationSchema),
}).strict();
export type HostExecutionTargetRuntime = z.infer<typeof HostExecutionTargetRuntimeSchema>;

export const HostExecutionTargetSchema = z.object({
  host_id: IdSchema,
  host_name: z.string().trim().min(1),
  /**
   * The lifecycle distinction the composer needs: a `server` target is the
   * built-in Server Runtime, provisioned and pinned by Rainver; a `remote`
   * one is its owner's machine. It is `hosts.kind`, never the display label —
   * the label is presentation and must not be parsed back into authority.
   */
  host_kind: z.enum(["server", "remote"]),
  host_online: z.boolean(),
  locations: z.array(HostExecutionTargetLocationSchema),
  runtimes: z.array(HostExecutionTargetRuntimeSchema),
  managed_workspace_available: z.boolean(),
}).strict();
export type HostExecutionTarget = z.infer<typeof HostExecutionTargetSchema>;

export const HostExecutionTargetsResponseSchema = z.object({
  targets: z.array(HostExecutionTargetSchema),
}).strict();
export type HostExecutionTargetsResponse = z.infer<typeof HostExecutionTargetsResponseSchema>;

export const ManagedWorkspaceContainerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("direct"), user_id: IdSchema }).strict(),
  z.object({ kind: z.literal("conversation"), conversation_id: IdSchema }).strict(),
]);
export type ManagedWorkspaceContainer = z.infer<typeof ManagedWorkspaceContainerSchema>;

export const LocationLaunchWorkspaceSchema = z.object({
  kind: z.literal("location"),
  workspace_location_id: IdSchema,
  /**
   * Where this Location sits under the instance's own workspace root, for
   * the built-in host only.
   *
   * A paired host maps a Location id to a path from its own registration —
   * the control plane never learns that path (B64) — but the built-in host
   * has no registration step and never runs `workspace add`: its Locations
   * are created *by* the control plane, under the root both containers
   * mount. ADR 0016 §4 says `root_path` is populated exactly for those, so
   * this is the one case where the server legitimately knows where a
   * workspace is. It is a path relative to that root, never absolute, and
   * the daemon joins it under its own mount with containment — the same
   * shape as a work surface's `relative_path`.
   */
  workspace_relative_path: z.string().min(1).optional(),
  /**
   * Run in the Task's own worktree rather than in the checkout itself. Set
   * by the control plane for a write-capable execution Task Run (ADR 0016
   * §11). The daemon keeps one worktree per Task under its own directory
   * (`<config>/task-worktrees/<location_id>/<task_id>`), checking out the
   * branch `rainver/task-<task_id>` — created from the main branch when
   * absent — and keeps it after `complete` until `task_run_settle`. It
   * falls back to running in place, under the Location's lease, when the
   * Location is not the top level of a git checkout.
   *
   * With `merge_id`, the Run resolves that merge's conflict: it works in the
   * Task worktree exactly as the merge left it — the merged files with their
   * conflict markers — and the daemon neither prepares, commits leftovers in,
   * nor keeps a start commit for it. It is never settled; the merge continues
   * with `task_merge_continue`.
   */
  execution_workspace: ExecutionWorkspaceRefSchema.optional(),
  worktree: z.object({ task_id: IdSchema, merge_id: IdSchema.optional() }).optional(),
});
export type LocationLaunchWorkspace = z.infer<typeof LocationLaunchWorkspaceSchema>;

export const LaunchWorkspaceSchema = z.discriminatedUnion("kind", [
  LocationLaunchWorkspaceSchema,
  z.object({
    kind: z.literal("managed"),
    agent_id: IdSchema,
    container: ManagedWorkspaceContainerSchema,
  }),
]);
export type LaunchWorkspace = z.infer<typeof LaunchWorkspaceSchema>;

export const ManagedWorkspaceHeartbeatSchema = z.discriminatedUnion("container_kind", [
  z.object({
    agent_id: IdSchema,
    container_kind: z.literal("direct"),
    container_id: IdSchema,
    archived_available: z.boolean(),
  }).strict(),
  // Conversation managed workspaces are shared by all Agents in a Session;
  // there is intentionally no agent_id in this heartbeat identity.
  z.object({
    container_kind: z.literal("conversation"),
    container_id: IdSchema,
    archived_available: z.boolean(),
  }).strict(),
]);
export type ManagedWorkspaceHeartbeat = z.infer<typeof ManagedWorkspaceHeartbeatSchema>;

/**
 * What one copy has left of its subscription, as the host reported it.
 *
 * `available: false` with an `error` is a real answer — "not logged in",
 * "expired", "the vendor did not respond" — and worth showing as the reason
 * rather than as a blank.
 */
/** Opaque vendor identity, never a token fingerprint or a Rainver user id. */
export const SubscriptionAccountIdentitySchema = z.object({
  provider: z.enum(["anthropic", "openai", "google"]),
  product: z.enum(["claude", "codex", "antigravity"]),
  identity_kind: z.enum(["vendor_id", "email"]).optional(),
  account_id: z.string().regex(/^[a-f0-9]{64}$/),
  organization_id: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
}).strict();
export type SubscriptionAccountIdentity = z.infer<typeof SubscriptionAccountIdentitySchema>;

/** Readable login metadata; never used as authority or a quota pool key. */
export const SubscriptionAccountDisplaySchema = z.object({
  email: z.string().trim().email().max(254),
  workspace_name: z.string().trim().min(1).max(256).optional(),
}).strict();
export type SubscriptionAccountDisplay = z.infer<typeof SubscriptionAccountDisplaySchema>;

/**
 * `quota.error` when the vendor holds an account back until its owner confirms
 * it on the vendor's own page. Signing in again does not help.
 */
export const ACCOUNT_VERIFICATION_REQUIRED = "account_verification_required";

/** The vendor's page for that; nothing but a Google account page is ever offered. */
export function isAccountVerificationUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === "accounts.google.com" && !url.port && !url.username && !url.password;
  } catch {
    return false;
  }
}
export const AccountVerificationUrlSchema = z.string().max(4096).refine(isAccountVerificationUrl, { message: "Not an account verification page" });

export const HostUsageQuotaSchema = z.object({
  /** With `ACCOUNT_VERIFICATION_REQUIRED`: where the account's owner confirms it. Only for those who manage the Host. */
  verification_url: AccountVerificationUrlSchema.optional(),
  account_display: SubscriptionAccountDisplaySchema.nullable().optional(),
  /** Missing on older daemons; null means this probe could not establish identity. */
  account: SubscriptionAccountIdentitySchema.nullable().optional(),
  /** Server-owned per-window measurement clocks for partial Run updates. */
  window_checked_at: z.record(ISODateTimeSchema).optional(),
  available: z.boolean(),
  windows: z.array(z.object({
    id: z.string().max(256),
    /** Independent allowances never become account-wide admission gates. */
    scope: z.enum(["account", "model", "family"]).optional(),
    label: z.string().max(256),
    used_pct: z.number().finite().nonnegative().nullable(),
    starts_at: z.string().datetime().optional(),
    resets: z.string().max(512).nullable(),
  })).max(64).optional(),
  session_pct: z.number().nullable(),
  session_resets: z.string().nullable(),
  week_pct: z.number().nullable(),
  week_resets: z.string().nullable(),
  error: z.string().nullable(),
});
export type HostUsageQuota = z.infer<typeof HostUsageQuotaSchema>;

export const HostRuntimeUsageSchema = z.object({
  pool_id: z.string().optional(),
  host_id: IdSchema,
  runtime_key: z.string().min(1),
  installation: z.string().min(1),
  quota: HostUsageQuotaSchema,
  checked_at: ISODateTimeSchema,
});
export type HostRuntimeUsage = z.infer<typeof HostRuntimeUsageSchema>;

export const SubscriptionQuotaPoolSchema = z.object({
  id: z.string(),
  account: SubscriptionAccountIdentitySchema.nullable(),
  account_display: SubscriptionAccountDisplaySchema.nullable().optional(),
  label: z.string(),
  windows: z.array(z.object({
    id: z.string(), scope: z.enum(["account", "model", "family"]).optional(), label: z.string(), used_pct: z.number().nonnegative().nullable(),
    starts_at: z.string().datetime().optional(),
    resets: z.string().nullable(), checked_at: ISODateTimeSchema,
  })),
  connections: z.array(z.object({
    host_id: IdSchema, host_name: z.string(), runtime_key: z.string(), runtime_name: z.string(),
    installation: z.string(), account_label: z.string().optional(), online: z.boolean(), can_refresh: z.boolean(),
    checked_at: ISODateTimeSchema.nullable(), error: z.string().nullable(), verification_url: AccountVerificationUrlSchema.optional(),
  })),
}).strict();
export type SubscriptionQuotaPool = z.infer<typeof SubscriptionQuotaPoolSchema>;

/**
 * An installed CLI copy whose runtime declares no subscription quota reader
 * (`SUBSCRIPTION_USAGE_PROBES`). Listed under the same Host read gate as the
 * pools so its owner sees it is unsupported; never probed, never pooled.
 */
export const SubscriptionQuotaUnsupportedConnectionSchema = z.object({
  host_id: IdSchema, host_name: z.string(), runtime_key: z.string(), runtime_name: z.string(), installation: z.string(), account_label: z.string().optional(),
}).strict();
export type SubscriptionQuotaUnsupportedConnection = z.infer<typeof SubscriptionQuotaUnsupportedConnectionSchema>;

/** `GET /api/v1/hosts/subscription-usage`. */
export const SubscriptionUsageListSchema = z.object({
  items: z.array(SubscriptionQuotaPoolSchema),
  /** Absent from older control planes. */
  unsupported: z.array(SubscriptionQuotaUnsupportedConnectionSchema).optional(),
}).strict();
export type SubscriptionUsageList = z.infer<typeof SubscriptionUsageListSchema>;

/** One recorded change to a host's runtimes, as the Updates page lists them. */
export const HostRuntimeChangeSchema = z.object({
  id: IdSchema,
  host_id: IdSchema,
  host_name: z.string(),
  runtime_key: z.string().min(1),
  action: z.enum(["install", "upgrade", "rollback", "remove"]),
  from_version: z.string().nullable(),
  to_version: z.string().nullable(),
  actor_user_id: IdSchema.nullable(),
  created_at: ISODateTimeSchema,
});
export type HostRuntimeChange = z.infer<typeof HostRuntimeChangeSchema>;

/** Separate Server OpenCode package state from its host-local account state. */
export const HostRuntimeProvisioningStatusSchema = z.object({
  host_id: IdSchema,
  runtime_key: z.literal("opencode"),
  installation: z.object({
    state: z.enum(["queued", "installing", "ready", "failed"]),
    desired_version: z.string(),
    installed_version: z.string().nullable(),
    active_version: z.string().nullable(),
    error: z.string().nullable(),
    attempts: z.number().int().nonnegative(),
  }).strict(),
  native_account: z.object({
    installation_id: z.string().nullable(),
    logged_in: z.boolean().nullable(),
    accounts: z.array(RuntimeAccountSchema).nullable(),
    /** As on the installation: Agents cannot use an account this copy holds. */
    login_unshareable: z.literal(true).optional(),
  }).strict(),
}).strict();
export type HostRuntimeProvisioningStatus = z.infer<typeof HostRuntimeProvisioningStatusSchema>;
