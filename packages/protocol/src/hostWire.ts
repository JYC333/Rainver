import { BrowserReplySchema, BrowserRequestSchema } from "./browserPage.js";
import { DevelopmentVerificationResultSchema, HostDevelopmentVerificationSchema } from "./developmentVerification.js";
import { ExecutionWorkspaceRefSchema } from "./executionWorkspaces.js";
import { HostSourceRejectedFrameSchema, HostSourceExecuteFrameSchema, HostSourceCancelFrameSchema, HostSourceResponseFrameSchema, HostSourceRequestFrameSchema, HostSourceResultFrameSchema } from "./sourceExecution.js";
import { HostRunToolRequestFrameSchema, HostRunToolResultFrameSchema, HostRunToolCancelFrameSchema, HostRunToolResultAckFrameSchema } from "./hostRunTools.js";
/**
 * The execution-host WebSocket wire, both directions, as one contract.
 *
 * `HostServerFrameSchema` is every frame the control plane pushes to a paired
 * daemon; `HostDaemonFrameSchema` is every frame a daemon sends back. Both
 * ends parse inbound frames with these schemas and type outbound frames
 * against them, so a field exists in exactly one place. Do not rebuild a
 * frame by hand from untyped JSON on either side. A field this contract
 * drops must leave the senders in the same change. Do not drop a field on
 * one side while the other still sends it.
 *
 * Objects are not `.strict()`: an unknown field is dropped, not fatal. What
 * guards against a field being *lost* is that neither side names fields by
 * hand. Do not keep a field optional for an older sender, and do not add a
 * second frame shape beside this one.
 *
 * Wire shapes only. What a daemon does with a frame — resolving a Location to
 * a path, choosing a profile directory — is the daemon's, and the server's
 * deeper validation of a folder read result (path safety, size caps) stays in
 * the server, because it is policy, not shape.
 */

import { z } from "zod";
import { IdSchema, ISODateTimeSchema } from "./common.js";
import {
  AMBIENT_DEFAULT_MAX_SESSIONS,
  AmbientHistoryCursorSchema,
  AmbientSessionCandidateSchema,
  AmbientSessionCountSchema,
  AmbientSessionImportSchema,
  AmbientTrimLimitsSchema,
} from "./ambientSessions.js";
import { HostUsageQuotaSchema, LaunchWorkspaceSchema, LocationLaunchWorkspaceSchema, ManagedWorkspaceHeartbeatSchema, RuntimeAuthMethodSchema } from "./hosts.js";
import { ConversationInputResourceSchema } from "./conversationInput.js";
import { RuntimeKeySchema } from "./runtimeAuthority.js";
import { OrdinaryToolActionSchema, OrdinaryToolResultSchema } from "./ordinaryTools.js";
import {
  HostLaunchOrdinaryToolsSchema,
  HostOrdinaryAccountRequestFrameSchema,
  HostOrdinaryAccountSessionCloseFrameSchema,
  HostOrdinaryAccountSessionOpenFrameSchema,
  OrdinaryAccountResultSchema,
  OrdinaryAccountSessionEventSchema,
} from "./ordinaryToolAccounts.js";
import { NativeAccountActionSchema } from "./nativeAccounts.js";
import { GuidedLoginFlowSchema, GuidedLoginOutcomeSchema, GuidedLoginPromptSchema } from "./guidedLogin.js";
import { HostSkillScanSchema, HostSkillFilesSchema, HostSkillCandidateSchema } from "./skills.js";

/**
 * The most a single `login_input` frame may carry. Keystrokes are bytes; a
 * pasted key or code is well under this, and anything larger is not typing.
 * Enforced by the server route (413) and by the daemon's frame schema, so
 * neither end relies on the other.
 */
export const LOGIN_INPUT_MAX_CHARS = 4096;

/**
 * The login PTY grid. The daemon sizes the terminal to this before the
 * login command starts and the browser renders the same grid, so vendor
 * pickers wrap and place their cursor identically at both ends. A classic
 * 24-row terminal: tall enough for every vendor's login and device-code
 * screens, short enough that the panel does not push the host card off the
 * page. Wrapped URLs stay clickable (the web-links addon follows wraps).
 */
export const LOGIN_TERMINAL_COLS = 120;
export const LOGIN_TERMINAL_ROWS = 24;

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

/**
 * Placeholders the control plane writes into a launch's argv, stdin and
 * prompt for values only the executing machine knows. The daemon substitutes
 * them in every byte it forwards to the child — argv, the initial stdin, and
 * each `stdin` frame — so a prompt can say "read this file" with a path the
 * server never had.
 */
export const REMOTE_CWD_PLACEHOLDER = "rainver:remote-workspace-cwd";

/** An OAuth authorization or redirect URL; Google's run to about 600 characters. */
export const LOGIN_CALLBACK_URL_MAX_CHARS = 8192;

/**
 * Whether a URL is the loopback redirect of an OAuth login running on a
 * host, for the port that login announced. Shared by the server route and
 * the daemon so neither forwards a request anywhere else.
 */
export function parseLoopbackCallbackUrl(raw: string, port: number): { path: string } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return null;
  if (Number(url.port || "80") !== port) return null;
  return { path: `${url.pathname}${url.search}` };
}
export const WORK_SKILL_PATH_PLACEHOLDER = "rainver:work-skill-path";

/**
 * Reviewed login layouts for CLIs whose account identity includes the
 * absolute state path. Only the layout name crosses the launch wire, never
 * arbitrary mount sources. Paths below are relative to the installation HOME
 * (root/cache), state root (locks), or lock directory (accounts).
 */
export const PATH_BOUND_LOGINS = {
  "minimax-code-v1": {
    runtime: "acp_minimax_code",
    root: ".minimax",
    selectors: ["MINIMAX_DATA_DIR", "MAVIS_DATA_DIR"],
    locks: "auth",
    accounts: ["prod/cn/mcode-public", "prod/en/mcode-public"],
    files: ["auth.json", "auth-state.json"],
    cache: ".minimax-code/acp-releases",
    cacheEnv: "MCODE_ACP_CACHE_DIR",
  },
} as const;
const PathBoundLoginSchema = z.enum(["minimax-code-v1"]);

/**
 * A runtime's state boundary: how one copy's state root is relocated to a
 * per-Agent profile, and where inside it the login credential lives. This is
 * what lets the daemon give every Agent its own sessions and memory while
 * all share the machine's one login — independent of *how* that login is
 * made (a CLI command, or ACP Agent Auth). The server's adapter spec is the
 * source; the daemon applies it and adds nothing.
 */
export const RuntimeStateBoundarySchema = z.object({
  /** State-root variables, each a path relative to the profile root (`CLAUDE_CONFIG_DIR: ".claude"`). */
  env: z.record(z.string()),
  /** Where the credential file sits under a login home or a profile root. */
  home_subdir: z.string(),
  credential_file: z.string(),
  path_bound_login: PathBoundLoginSchema.optional(),
  /** Native credential-directory selector, separate from the sessions/memory root. */
  shared_credential_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(),
  /**
   * How the credential file lists accounts, for a CLI that holds several
   * (OpenCode): a JSON object keyed by provider id whose values carry a
   * `type`. Only ids and types are ever read from it, never secrets.
   */
  accounts_format: z.literal("json_object_by_provider").optional(),
  /**
   * The first CLI version that keeps its login in its own state store, next
   * to its sessions, instead of in `credential_file` (OpenCode 2.0.0). No
   * profile can reference such a login without sharing the whole store, so
   * from that version on the Host shares none (B68).
   */
  login_embedded_since: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
});
export type RuntimeStateBoundary = z.infer<typeof RuntimeStateBoundarySchema>;

/**
 * Whether this copy keeps its login inside its own state store. `version` is
 * whatever the CLI prints (`opencode v2.5.1`). A version that cannot be read
 * counts as embedded: linking a credential file into a CLI that imports it
 * would leave a copy that a logout no longer reaches.
 */
export function loginEmbeddedInState(
  boundary: Pick<RuntimeStateBoundary, "login_embedded_since"> | null | undefined,
  version: string | null | undefined,
): boolean {
  const since = boundary?.login_embedded_since?.split(".").map(Number);
  if (!since) return false;
  const current = /(\d+)\.(\d+)\.(\d+)/.exec(version ?? "")?.slice(1).map(Number);
  if (!current) return true;
  const differs = since.findIndex((part, index) => part !== current[index]);
  return differs === -1 || current[differs]! > since[differs]!;
}

/**
 * How a runtime is logged into from a terminal, when its CLI has such a
 * command. A runtime without one (Antigravity) is logged in through the ACP
 * `authenticate` method it advertises; its credential still lands where the
 * state boundary says.
 */
export const RuntimeLoginSpecSchema = z.object({
  command: z.array(z.string()),
  managed_command: z.array(z.string()).optional(),
  /** Fixed subprocess-only settings from the runtime spec, never provider credentials. */
  env: z.record(z.string()).optional(),
  /** Bounded post-login program checks, separate from native credential presence. */
  verification_command: z.array(z.string()).min(1).optional(),
  managed_verification_command: z.array(z.string()).min(1).optional(),
  /** The vendor's logout, in the same two forms; absent when the CLI has none. */
  logout_command: z.array(z.string()).optional(),
  managed_logout_command: z.array(z.string()).optional(),
  hint: z.string().optional(),
});
export type RuntimeLoginSpec = z.infer<typeof RuntimeLoginSpecSchema>;

/** How to obtain a managed copy of a runtime. */
export const RuntimeDistributionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("npx"), package: z.string(), args: z.array(z.string()), env: z.record(z.string()) }),
  z.object({ kind: z.literal("uvx"), package: z.string(), args: z.array(z.string()), env: z.record(z.string()) }),
  z.object({
    kind: z.literal("binary"),
    platforms: z.record(z.object({
      archive: z.string(),
      cmd: z.string(),
      args: z.array(z.string()),
      sha256: z.string().nullable(),
      sha512: z.string().regex(/^[a-f0-9]{128}$/iu).nullable().optional(),
      env: z.record(z.string()),
    })),
  }),
]);
export type RuntimeDistribution = z.infer<typeof RuntimeDistributionSchema>;

/**
 * Everything the control plane knows about one runtime adapter, sent in the
 * initial `hello_ack` and refreshed by `heartbeat_ack`. The daemon holds no
 * independent catalog: a runtime it can dispatch to is one the server told it
 * how to look for, ask, install, and log into.
 */
/**
 * Where a registry agent's own copy might be on a machine, derived from its
 * registry distribution: a binary target's executable name, or an npm package
 * whose `bin` names the daemon resolves locally. A candidate is only a place to
 * look; a copy exists when it answers an ACP `initialize`.
 */
export const OwnCopyCandidateSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("binary"), command: z.string().min(1), args: z.array(z.string()) }),
  z.object({ kind: z.literal("npm"), package: z.string().min(1), args: z.array(z.string()) }),
]);
export type OwnCopyCandidate = z.infer<typeof OwnCopyCandidateSchema>;

export const RuntimeProbeSchema = z.object({
  runtime_key: RuntimeKeySchema,
  /** The PATH binary of the machine's own install; null for a managed-only runtime. */
  runtime: z.string().nullable(),
  /** For a runtime with no fixed PATH binary: where its own copy might be, verified by ACP handshake. */
  own_candidates: z.array(OwnCopyCandidateSchema).optional(),
  /** The launch argv, with the daemon's cwd placeholder where a workspace path goes. */
  argv: z.array(z.string()),
  distribution: RuntimeDistributionSchema.nullable(),
  /** The pinned version a managed install gets, when the distribution names one. */
  version: z.string().nullable(),
  /** The CLI login command, when the runtime has one. */
  login: RuntimeLoginSpecSchema.nullable(),
  /** Where its state and credential live; null for a runtime that declares no boundary (not host-executable). */
  state: RuntimeStateBoundarySchema.nullable().optional(),
  remote_host_only: z.boolean(),
});
export type RuntimeProbe = z.infer<typeof RuntimeProbeSchema>;

export const WorkspaceStatusReportSchema = z.object({
  location_id: IdSchema,
  branch: z.string().nullable(),
  git_head: z.string().nullable(),
  dirty: z.boolean().nullable(),
  execution_ready: z.boolean(),
});
export type WorkspaceStatusReport = z.infer<typeof WorkspaceStatusReportSchema>;

/**
 * What a daemon says about itself in `hello` and every `heartbeat`.
 *
 * `capabilities_json` is deliberately loose here. Its wire format is
 * `hosts/capabilities.ts`'s concern alone, which normalizes `runtimes`,
 * `versions`, and `installations` into `HostCapabilities` before anything
 * reads them. Do not parse capabilities in this schema.
 */
export const HostHelloInfoSchema = z.object({
  platform: z.string(),
  arch: z.string(),
  daemon_version: z.string(),
  environment_kind: z.string(),
  capabilities_json: z.record(z.unknown()),
  workspace_reports: z.array(WorkspaceStatusReportSchema),
  managed_workspaces: z.array(ManagedWorkspaceHeartbeatSchema),
  /** Counts only, never content: whether an import is worth offering. */
  ambient_sessions: z.array(AmbientSessionCountSchema),
  /**
   * False before hello_ack supplies the catalog. No probe means no evidence
   * of an uninstall. Legacy empty hellos are provisional, heartbeats complete.
   */
  runtime_probes_applied: z.boolean().optional(),
});
export type HostHelloInfo = z.infer<typeof HostHelloInfoSchema>;

/**
 * The runtime profile this run's CLI lives in, and the model backend binding
 * when there is one.
 *
 * Every host-bound Agent run carries this frame, including a run with no
 * ModelProvider: sessions and auto-memory live in the profile rather than the
 * machine's `~/.claude` or `~/.codex`, while the login remains with its
 * installation. This keeps Agents and Rooms from sharing what the runtime
 * remembers. An unbound run's frame
 * carries no `files` and no `env`, only `profile_env` and `login_link`.
 */
export const HostLaunchProviderBindingSchema = z.object({
  /**
   * `agents/<agent_id>/<container_kind>/<container_id>/<runtime_key>/<provider_id|ambient>`:
   * which profile directory on the host the runtime uses. The container is the
   * Conversation for a Room turn, the owner for a direct chat, and the
   * WorkspaceLocation for everything else.
   */
  profile_key: z.string().min(1),
  /** Literal environment; never a provider API key (ADR 0008 channel isolation). */
  env: z.record(z.string()),
  /** Variable → path relative to the profile root, resolved on the host. */
  profile_env: z.record(z.string()),
  files: z.array(z.object({
    relative_path: z.string().min(1),
    contents: z.string(),
    escape: z.literal("toml_basic_string").optional(),
  })),
  /**
   * Where this run's credential comes from, and therefore how much of the
   * machine the daemon may leave in place.
   *
   * `provider_lease` — the control plane chose the backend, so B67 applies in
   * full: the executing machine contributes nothing to which backend,
   * credential or upstream the runtime reaches, and its environment is
   * filtered to an allowlist.
   *
   * `host_login` — the run uses the machine's own login, reached through the
   * directory or file reference below. B67's closing rule stands: a run with no binding keeps the
   * machine's environment, so `~/.gitconfig`, `~/.ssh/config` and the proxy
   * variables a paired machine needs are still there. What the profile
   * replaces is only the runtime's *state root*.
   */
  credential_source: z.enum(["provider_lease", "host_login"]),
  /**
   * For a `host_login` run: the credential location in this installation's
   * login home. A native shared-directory selector keeps credential writes
   * and refresh locks there. Other profiles reference login files via
   * links or process-local mounts. The daemon reads no credential bytes.
   * A path-bound login omits credential_file so old Hosts reject the
   * launch rather than trying an ordinary link. Null for provider leases.
   */
  login_link: z.union([z.object({
    path_bound_login: PathBoundLoginSchema,
    credential_file: z.never().optional(),
    shared_credential_env: z.never().optional(),
    login_embedded_since: z.never().optional(),
  }), z.object({
    path_bound_login: z.never().optional(),
    home_subdir: z.string().min(1),
    credential_file: z.string().min(1),
    shared_credential_env: RuntimeStateBoundarySchema.shape.shared_credential_env,
    /** The daemon knows the copy's version, so it decides; see the state boundary. */
    login_embedded_since: RuntimeStateBoundarySchema.shape.login_embedded_since,
  })]).nullable(),
});
export type HostLaunchProviderBinding = z.infer<typeof HostLaunchProviderBindingSchema>;

export const HostLaunchWorkSurfaceSchema = z.object({
  /** The Host keeps this launch-scoped token outside the runtime environment. */
  run_tool_token: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
  files: z.array(z.object({ relative_path: z.string().min(1), contents: z.string(),
    encoding: z.enum(["utf8", "base64"]).optional(), content_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })),
  /** Variable → path relative to the run directory, resolved on the host. */
  dir_env: z.record(z.string()),
});
export type HostLaunchWorkSurface = z.infer<typeof HostLaunchWorkSurfaceSchema>;

export const HostLaunchWorkspaceAccessSchema = z.object({
  execution_workspace:ExecutionWorkspaceRefSchema.optional(),
  workspace_location_id: IdSchema,
  mount_location_id:IdSchema.optional(),
  access_mode: z.enum(["read", "write"]),
  /** Only populated for a built-in Host; relative to its shared workspace root. */
  workspace_relative_path: z.string().trim().min(1).max(4096).optional(),
});
export type HostLaunchWorkspaceAccess = z.infer<typeof HostLaunchWorkspaceAccessSchema>;

/**
 * The namespace policy the control plane owns for this Run: how the workspace
 * is bound, and whether the namespace gets a network at all. Everything else
 * about the namespace is derived on the host, because only the host knows its
 * own paths (B64).
 *
 * A strict host — the built-in host inside `sandbox-runner` — wraps every Run
 * in a bubblewrap namespace and applies both. On a trusted (paired) host an
 * ordinary launch is native and enforces neither: its owner already extends
 * this machine the trust a native process has (B62). Only two kinds of launch
 * there run in such a namespace:
 *
 * - `read_only`: the workspace and every attachment are mounted read-only.
 * - Otherwise, one with a `read` attachment that has an `execution_workspace`:
 *   `read` attachments are mounted read-only, and `read_write` still leaves the
 *   Run's own workspace writable.
 *
 * Both are refused, never run natively, on a host without verified read-only
 * mounts. In both, `none` still means no network; `default` and `install` share
 * the machine's, without the egress proxy.
 *
 * Omitted, a namespace launch falls closed on both axes: a read-only workspace
 * and no network at all. A dispatch that needs either says so; one that forgot
 * to fails visibly rather than quietly receiving the host's network.
 */
export const HostLaunchIsolationSchema = z.object({
  sandbox_mode: z.enum(["read_only", "read_write"]),
  /**
   * What this Run may reach on the network.
   *
   * - `none` — no network at all. The namespace is unshared, so this is the
   *   only profile that *confines* rather than directs.
   * - `default` — the general web and git, through the host's egress proxy.
   *   Package registries are refused with a reason the runtime can print.
   * - `install` — `default` plus package registries, for a Run that was
   *   granted them (ADR 0017's exposure row).
   *
   * `default` and `install` point the Run at the proxy with `HTTP_PROXY`,
   * which every vendor CLI, git and package manager honours and a process
   * that opens its own socket does not. They are policy and a record, not
   * containment; the proxy's private-range refusal is the one part that holds
   * regardless, because the proxy declines rather than the client.
   */
  egress_profile: z.enum(["none", "default", "install"]),
  /**
   * A read-only Run beside the Agents writing this workspace: a coordinator
   * answering a person while its delegated Agents work. It claims no workspace
   * lease, prepares and checkpoints nothing, and reports no diff. Sent only
   * with `read_only`, to a Host reporting `workspace_read_only.observe`.
   */
  observe: z.literal(true).optional(),
});
export type HostLaunchIsolation = z.infer<typeof HostLaunchIsolationSchema>;

/** The loopback port the model channel listens on inside a Run's own network namespace. */
export const MODEL_CHANNEL_LOOPBACK_PORT = 18790;

/**
 * The one network path a strict Run with egress `none` keeps (ADR 0030 §4a):
 * its own provider-proxy lease, and nothing else.
 *
 * The control plane composes it with the Run's lease; the daemon serves it.
 * Inside the namespace a forwarder listens on `127.0.0.1:loopback_port` and
 * passes bytes to a Unix socket bound read-only into the namespace; outside,
 * the daemon relays only origin-form requests whose path is under
 * `/<route>/<lease_id>` to `upstream_base_url` — never CONNECT, an upgrade,
 * an absolute-form target or any other path. The provider binding's own URL
 * already names the loopback address, so the CLI's configuration needs no
 * change on the Host. The upstream key never leaves the server; the lease is
 * revoked when the Run ends, which closes the channel's only destination.
 *
 * Valid only together with `isolation.egress_profile: "none"` on a strict
 * Host; a daemon refuses the launch otherwise.
 */
export const HostLaunchModelChannelSchema = z.object({
  version: z.literal(1),
  /** The provider proxy as this Host reaches it (no path; the lease path is below). */
  upstream_base_url: z.string().url(),
  route: z.enum(["anthropic", "openai"]),
  lease_id: z.string().uuid(),
  loopback_port: z.number().int().min(1024).max(65535),
});
export type HostLaunchModelChannel = z.infer<typeof HostLaunchModelChannelSchema>;

/** Admin-selected public route for built-in Host Runs and verified runtime downloads. */
export const HostEgressTransportSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("direct") }),
  z.object({ mode: z.literal("system_tun") }),
  z.object({
    mode: z.literal("http_proxy"),
    proxy_url: z.string().url(),
    no_proxy: z.string().nullable(),
  }),
]);
export type HostEgressTransport = z.infer<typeof HostEgressTransportSchema>;

export const ManagedWorkspaceContainerKindSchema = z.enum(["direct", "conversation"]);

export const FolderReadKindSchema = z.enum(["tree", "file", "git_status", "git_diff"]);
export type FolderReadKind = z.infer<typeof FolderReadKindSchema>;

/** What a daemon can answer a folder read with; the server adds its own transport codes. */
export const FolderReadDaemonErrorSchema = z.enum([
  "location_unknown",
  "path_forbidden",
  "not_found",
  "is_directory",
  "too_large",
  "read_failed",
  "unsupported_platform",
]);
export type FolderReadDaemonError = z.infer<typeof FolderReadDaemonErrorSchema>;

/** Errors returned by the explicit, user-initiated File-page write channel. */
export const FolderWriteDaemonErrorSchema = z.enum([
  "location_unknown",
  "path_forbidden",
  "not_found",
  "is_directory",
  "too_large",
  "not_text",
  "stale",
  "write_failed",
]);
export type FolderWriteDaemonError = z.infer<typeof FolderWriteDaemonErrorSchema>;

// ---------------------------------------------------------------------------
// Control plane → daemon
// ---------------------------------------------------------------------------

export const HostLaunchFrameSchema = z.object({
  type: z.literal("launch"),
  run_id: IdSchema,
  /**
   * Which dispatch of this run this is. A supervisor retry reuses the run id
   * within seconds of the first attempt's kill, before that attempt's child
   * has reported; the daemon echoes this on every run frame so the control
   * plane routes a late `complete` from attempt 1 nowhere rather than into
   * attempt 2's promise, and the daemon itself knows which attempt's cleanup
   * owns the run directory.
   */
  launch_id: IdSchema,
  workspace_location_id: IdSchema.optional(),
  workspace: LaunchWorkspaceSchema.optional(),
  /** Concrete attached Locations authorized for this Run; paths are resolved on the host. */
  workspace_access: z.array(HostLaunchWorkspaceAccessSchema).optional(),
  /** Logical conversation file refs; the daemon resolves them to local paths. */
  input_resources: z.array(ConversationInputResourceSchema).max(8).optional(),
  argv: z.array(z.string()),
  stdin: z.string().nullable().optional(),
  /** Legacy field accepted for older control planes; Run duration is unlimited. */
  timeout_seconds: z.number().nullable().optional(),
  /** A bidirectional-protocol run streams `stdin` frames over its lifetime; the daemon must not close stdin after launch. */
  keep_stdin_open: z.boolean().optional(),
  /** Which copy of the runtime: `own` or `managed:<version>`. */
  installation: z.string().optional(),
  runtime_key: RuntimeKeySchema.optional(),
  provider_binding: HostLaunchProviderBindingSchema.optional(),
  /**
   * How this Run calls Rainver over the Host socket, and the authorized files
   * it can read. The daemon keeps the Run tool token outside the runtime.
   */
  work_surface: HostLaunchWorkSurfaceSchema.optional(),
  /** Namespace policy; a trusted host applies it to two kinds of launch only (`HostLaunchIsolationSchema`). */
  isolation: HostLaunchIsolationSchema.optional(),
  /** Instance-admin-selected public route for a strict host; ignored by a trusted one. */
  egress_transport: HostEgressTransportSchema.optional(),
  /** Model-only channel for an egress-`none` strict Run; sent only to a daemon reporting `model_channel`. */
  model_channel: HostLaunchModelChannelSchema.optional(),
  /**
   * Ordinary CLI tools for this Run and the instructing person's own account
   * (`ordinaryToolAccounts.ts`). Sent only to a daemon reporting
   * `ordinary_tools_runs`; absent, the daemon changes nothing.
   */
  ordinary_tools: HostLaunchOrdinaryToolsSchema.optional(),
});
export type HostLaunchFrame = z.infer<typeof HostLaunchFrameSchema>;
/** What a dispatcher supplies; the registry adds `type`, `run_id` and the `launch_id` nonce. */
export type HostLaunchPayload = Omit<HostLaunchFrame, "type" | "run_id" | "launch_id">;

/**
 * A fixed command the control plane runs in a workspace on this host.
 *
 * Different parts of the server send it, for example the Verification Engine
 * for its checks, and workspace reconciliation for Git questions. Every command
 * is a server-side definition, and the daemon executes what it is handed rather
 * than choosing anything. That makes the boundary a server-side one, unlike
 * `login_open`, where the command comes from the adapter spec and the daemon
 * builds it: nothing in a frame may name a command the control plane did not
 * define, and the server code that sends this is the enforcement point. With
 * `development_verification` the daemon runs that typed check from its own
 * configuration, and never `command`.
 *
 * It is deliberately not a `launch`: there is no session, no provider binding
 * and no work surface, and it answers once with the whole output instead of
 * streaming. A runtime is optional: a Run's checks send `runtime_tree_key`,
 * which leaves `command` as it is, and no server code sends `runtime_key`,
 * which runs an installed copy. A strict host still wraps it in a namespace —
 * verification asks questions *about* a Run's workspace and has no more right
 * to the machine than the Run did.
 */
export const HostCommandRunFrameSchema = z.object({
  workspace_access:z.array(HostLaunchWorkspaceAccessSchema).optional(),
  type: z.literal("command_run"),
  request_id: IdSchema,
  /** Whose workspace to run in; resolved on the host, like every other path. */
  workspace: LaunchWorkspaceSchema.optional(),
  workspace_location_id: IdSchema.optional(),
  /**
   * Which Run this asks about. Only development verification reads it on the
   * host, to find that Run's live launch. A `workspace` carrying `worktree`
   * runs the command in that Task's worktree instead of the Location — or in
   * the Location when the Task has none there, as when its Run fell back to
   * running in place. The command's scratch HOME is its own either way.
   */
  run_id: IdSchema.optional(),
  /**
   * Run in a throwaway directory the daemon makes for this request instead of
   * a workspace, for a question about an installed copy rather than about
   * anyone's work.
   */
  scratch_workspace: z.boolean().optional(),
  /**
   * Run the installed copy of this adapter rather than a command on PATH. The
   * daemon resolves the executable from that copy's manifest and appends
   * `command` as its arguments — so the thing that runs is one the daemon
   * installed, and the control plane names only the arguments.
   */
  runtime_key: RuntimeKeySchema.optional(),
  installation: z.string().min(1).optional(),
  /** A managed runtime whose read-only tree should be visible; unlike `runtime_key`, this does not alter `command`. */
  runtime_tree_key: RuntimeKeySchema.optional(),
  runtime_installation: z.string().min(1).optional(),
  command: z.array(z.string().min(1)).min(1),
  stdin: z.string().nullable().optional(),
  timeout_seconds: z.number().positive(),
  development_verification: HostDevelopmentVerificationSchema.optional(),
  isolation: HostLaunchIsolationSchema.optional(),
});

/**
 * What one copy's subscription has left.
 *
 * Asked of the host because that is where the login is: a subscription's quota
 * is readable only with the credential the copy holds. Do not broker that
 * credential back here (ADR 0016 §7). The daemon answers with numbers — never the token, never the
 * credential file — and the control plane caches them beside the copy.
 */
export const HostUsageProbeFrameSchema = z.object({
  type: z.literal("usage_probe"),
  /** An explicit refresh may recheck a previously rejected Claude access token. */
  force: z.boolean().optional(),
  request_id: IdSchema,
  runtime_key: RuntimeKeySchema,
  installation: z.string().min(1),
  login: RuntimeLoginSpecSchema.nullable(),
  /**
   * Where this runtime keeps its credential inside a login home. The daemon
   * has it in a managed copy's manifest but not for the machine's own
   * installation, and the adapter spec is the source either way.
   */
  state: RuntimeStateBoundarySchema.nullable().optional(),
  timeout_seconds: z.number().positive(),
});

/**
 * A Task's worktree, named by the Location it belongs to. Only a Location
 * workspace has one; `worktree.task_id` says which Task's.
 */
export const HostTaskWorkspaceSchema = LocationLaunchWorkspaceSchema.extend({
  worktree: z.object({ task_id: IdSchema, merge_id: IdSchema.optional() }),
});
export type HostTaskWorkspace = z.infer<typeof HostTaskWorkspaceSchema>;

/** Git's identity for a commit the system writes: `name <email>`. */
export const HostGitIdentitySchema = z.object({
  name: z.string().trim().min(1).max(256),
  email: z.string().trim().min(1).max(320),
});
export type HostGitIdentity = z.infer<typeof HostGitIdentitySchema>;

/**
 * End one Task Run in its Task's worktree (ADR 0016 §11): commit everything
 * the Run left since its start commit — the Agent's own commits and whatever
 * it left uncommitted — as one unsigned commit on the Task branch, with
 * `author` as author and committer and `message` verbatim, then remove the
 * worktree. The branch stays for the Task's next Run and its merge.
 *
 * Sent after the Run's verification, which reads the worktree. Idempotent per
 * `run_id`: a settle for a Run already settled answers with what the first
 * one did.
 */
export const HostTaskRunSettleFrameSchema = z.object({
  type: z.literal("task_run_settle"),
  request_id: IdSchema,
  workspace: HostTaskWorkspaceSchema,
  run_id: IdSchema,
  author: HostGitIdentitySchema,
  message: z.string().min(1).max(16_000),
});

/**
 * The Task is gone (cancelled or deleted): remove its worktree, if one is
 * left, and its branch. Answers `deleted: false` when neither existed, which
 * is success.
 */
export const HostTaskBranchDeleteFrameSchema = z.object({
  type: z.literal("task_branch_delete"),
  request_id: IdSchema,
  workspace: HostTaskWorkspaceSchema,
});

/** A 40- or 64-hex git object id. */
const GitObjectIdSchema = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u);
/** Refs under refs/rainver/ the Host can attribute to one workspace, by name. */
export const HostOwnedRefSchema=z.object({ref:z.string().regex(/^refs\/rainver\/[A-Za-z0-9._\/-]+$/).max(512),commit:GitObjectIdSchema});
export const WorkspaceQuarantineReviewSchema=z.object({
 token:z.string().regex(/^[a-f0-9]{64}$/),created_at:z.string().datetime(),verified_files:z.number().int().nonnegative(),
 status:z.enum(['duplicate','review','limit']),
}).strict();
export type WorkspaceQuarantineReview=z.infer<typeof WorkspaceQuarantineReviewSchema>;
export const HostWorkspaceInventorySchema=z.object({quarantine_review:WorkspaceQuarantineReviewSchema.optional(),worktree:z.boolean(),registration:z.boolean(),branch:z.boolean(),run_record:z.boolean(),pending_run_id:IdSchema.nullable(),merge_record:z.boolean(),quarantined_whole:z.number().int().nonnegative(),retained_quarantine:z.number().int().nonnegative(),active:z.boolean(),free_bytes:z.number().nonnegative().nullable(),
 owned_refs:z.array(HostOwnedRefSchema).max(200).optional(),owned_refs_truncated:z.boolean().optional(),
 /** Cursor of the next owned-ref page (pass as list_after to inspect); null on the last page. */
 target_commit:z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/).nullable().optional(),
 owned_refs_next:z.string().max(512).nullable().optional(),materialization_epoch:z.number().int().nonnegative().optional(),
 /** One sorted page of the generation's refs/rainver/run-history/ commits present in Git. */
 history_refs:z.array(GitObjectIdSchema).max(1000).optional(),
 /** Cursor of the next history page (pass as history_after to inspect); null on the last page. */
 history_refs_next:GitObjectIdSchema.nullable().optional(),
 /** The newest release epoch that (re)kept each listed history commit, from the Host's keeper record. */
 history_epochs:z.record(z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u),z.number().int().nonnegative()).optional(),
 /** Branch release: requested Run-history versions Git cleanly reports gone (or not a commit), so no ref keeps them; a file read of one answers workspace_file_version_unavailable. */
 history_unavailable:z.array(GitObjectIdSchema).max(1000).optional(),
 /** release_refs: this operation finished (or replayed) on the Host; no execution of it is still running. */
 ref_operation:z.string().uuid().optional(),
 /** release_refs with pin_sources: commits whose sources ref now exists; missing objects are not listed. */
 pinned_sources:z.array(GitObjectIdSchema).max(200).optional(),
 /** release_refs with keep_sources/release_keepers (reclaim 4): commits whose keeper ref exists after the operation; a requested one missing here had no object. */
 kept_sources:z.array(GitObjectIdSchema).max(200).optional(),
 /** release_refs with settle_operations: each earlier operation either finished (its recorded result) or is now cancelled and can never run. */
 settled_operations:z.array(z.object({operation_id:z.string().uuid(),state:z.enum(['finished','cancelled']),
  retained_refs:z.array(z.object({ref:z.string().max(512),reason:z.string().max(64)})).max(200).optional()})).max(20).optional(),
 /** Why a requested branch release was refused, e.g. workspace_reclaim_unproven. */
 branch_retained_reason:z.string().max(64).optional(),
 /** Requested ref releases that were kept, with a stable reason each. */
 retained_refs:z.array(z.object({ref:z.string().max(512),reason:z.string().max(64)})).max(200).optional()});
const HostWorkspaceLaunchSequenceSchema=z.number().int().positive().max(2147483647);
export const HostWorkspaceLaunchReportSchema=z.object({id:z.string().uuid(),generation:z.number().int().positive(),workspace_location_id:IdSchema.optional(),branch:z.string(),start_commit:GitObjectIdSchema,target_ref:z.string().nullable(),baseline_kind:z.enum(["committed","snapshot"]).optional(),snapshot_head:GitObjectIdSchema.nullable().optional(),baseline_tree:GitObjectIdSchema.nullable().optional(),launch_sequence:HostWorkspaceLaunchSequenceSchema.optional(),first_launch:z.object({sequence:HostWorkspaceLaunchSequenceSchema,start_commit:GitObjectIdSchema}).nullable().optional()});
export type HostWorkspaceLaunchReport=z.infer<typeof HostWorkspaceLaunchReportSchema>;
export const HostWorkspaceScopeFrameSchema=z.object({type:z.literal('workspace_scope'),request_id:IdSchema,
 workspace:LocationLaunchWorkspaceSchema,candidates:z.array(LocationLaunchWorkspaceSchema).max(100),preferred_location_id:IdSchema.optional()});
export const HostWorkspaceIntegrationFrameSchema=z.object({
 type:z.literal("workspace_integration"),request_id:IdSchema,
 repair_mode:z.enum(['verification','user_resolution','agent_resolution']).optional(),
 workspace:LocationLaunchWorkspaceSchema.extend({execution_workspace:ExecutionWorkspaceRefSchema.extend({integration_id:z.string().uuid()})}),
 action:z.enum(["prepare","continue","finish","abort","seal","preserve","repair","preview","native_prepare","native_checkpoint","native_publish","native_inspect","native_reconcile"]),
 run_id:IdSchema.optional(),operation_id:IdSchema.optional(),verified_commit:GitObjectIdSchema.optional(),submitted_commit:GitObjectIdSchema.optional(),submitted_base:GitObjectIdSchema.optional(),target_workspace:ExecutionWorkspaceRefSchema.optional(),
 source_commit:GitObjectIdSchema,base_commit:GitObjectIdSchema,
 target_ref:z.string().regex(/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._\/-]*$/).max(256),
 author:HostGitIdentitySchema,message:z.string().max(16000),
 onto_commit:GitObjectIdSchema.optional(),candidate_commit:GitObjectIdSchema.optional(),
 /** preview: the same replay in the object store only, answered without a candidate, ref, lease or worktree.
  * prepare: rebase replays the batch's own commits into the isolated candidate and answers its chain.
  * native_prepare/native_publish: squash (absent), rebase (the batch's own commits replayed onto the target, then fast-forwarded) or a frozen linear commit chain published by fast-forward or an ordinary merge commit. */
 publication_strategy:z.enum(['squash','fast_forward','merge','rebase']).optional(),
 /** native_publish of a chain: the chain tip the control plane recorded at prepare; the Host refuses a journal whose frozen chain differs. */
 publication_chain_tip:GitObjectIdSchema.optional(),
 /** finish of a frozen chain plan: the chain length recorded at prepare, re-checked against the chain's linear history. */
 publication_chain_length:z.number().int().positive().max(10000).optional(),
});
/**
 * Person-authorized local branch alignment. Under the Location's
 * maintenance lease, refused while any Rainver lease of the Location is held,
 * while the source is checked out dirty or in more than one worktree, or
 * Rainver-managed. Expected tips are CAS; the old tip is kept under
 * refs/rainver/branch-backups/<operation_id>. Journaled per operation id: a
 * redelivery replays the recorded result. Never pushes.
 */
export const HostGitBranchAlignFrameSchema=z.object({
 type:z.literal('git_branch_align'),request_id:IdSchema,
 workspace:LocationLaunchWorkspaceSchema,operation_id:z.string().uuid(),
 source_ref:z.string().regex(/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._\/-]*$/).max(256),
 target_ref:z.string().regex(/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._\/-]*$/).max(256),
 mode:z.enum(['fast_forward','reset']),
 expected_source_commit:GitObjectIdSchema,expected_target_commit:GitObjectIdSchema,
});
export const HostExecutionWorkspaceCommandSchema = z.object({
  type:z.literal("execution_workspace_command"), request_id:IdSchema,
  workspace:LocationLaunchWorkspaceSchema.extend({execution_workspace:ExecutionWorkspaceRefSchema}),
  /** Only checkpoint recovery after confirmed process exit may settle duplicate remnants. */
  resolve_duplicate:z.literal(true).optional(),
  quarantine_token:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  action:z.enum(["checkpoint","cleanup","inspect","restore_quarantine","cleanup_quarantine","read","archive_profiles","mirror","release_refs","list_refs"]), operation_id:z.string().uuid(),
  /** Physical workspace launch identity; an older checkpoint cannot settle a resumed Run. */
  launch_sequence:HostWorkspaceLaunchSequenceSchema.optional(),
  /** The landed integration owning this release; distinct from its replay RPC. */
  lifecycle_operation_id:z.string().uuid().optional(),
  run_id:IdSchema.optional(), author:z.object({name:z.string().max(512),email:z.string().max(512)}).optional(),
  profile_agents:z.array(z.string().uuid()).max(100).optional(),
  /** `archive_profiles` only: the thread's archive intent (`archive:<thread>:<generation>`). A Host reporting
   * `workspace_profile_operations` journals each Agent's profile archive under it with the managed-workspace
   * generation fence, so a delayed copy replays its receipt instead of archiving a newer Run's profile. */
  archive_identity:z.object({operation_id:z.string().regex(/^[A-Za-z0-9:_-]{1,160}$/u),generation:z.number().int().positive()}).optional(),
  path:z.string().min(1).max(4096).optional(),
  message:z.string().max(16000).optional(), expected_commit:GitObjectIdSchema.optional(), retain_branch:z.boolean().default(true),
  /** Server merge facts for a branch release: the tip's tree must equal one of
   * these commits' trees, and that commit must be reachable from target_ref. */
  preserve_commit:GitObjectIdSchema.optional(),
  discard_commit:GitObjectIdSchema.optional(),
  reclaim_proof:z.array(GitObjectIdSchema).max(50).optional(),
  /** Recorded batch bases. The Host re-proves the tip's delta from each one that
   * is history of both tip and target (and from its own merge-base) against the
   * actual target tree; a base that fails these checks is ignored. */
  reclaim_bases:z.array(GitObjectIdSchema).max(50).optional(),
  /** reclaim:6: retain the exact adopting parent checkpoint durably before
   * releasing a child. The Host re-proves the child's base/source delta. */
  reclaim_checkpoint:z.object({workspace_id:z.string().uuid(),generation:z.number().int().positive(),commit:GitObjectIdSchema,base_commit:GitObjectIdSchema}).optional(),
  /** Saved Run checkpoints of this generation; ones the target cannot reach are
   * kept as run-history refs for the bounded history retention. */
  history_commits:z.array(GitObjectIdSchema).max(1000).optional(),
  /** Exact refs whose dependencies the server checked; deleted by expected-oid CAS. */
  release_refs:z.array(z.object({ref:z.string().regex(/^refs\/rainver\/[A-Za-z0-9._\/-]+$/).max(512),expected_commit:GitObjectIdSchema.optional(),prefix:z.boolean().optional(),
   /** Run history: the release epoch whose expiry this is; a ref (re)kept by a newer release is retained as ref_renewed. */
   kept_epoch:z.number().int().nonnegative().optional()})).max(200).optional(),
  /** release_refs: re-create refs/rainver/sources/<c> (only if missing and the commit is present) after a confirmed deletion gained a dependent. */
  pin_sources:z.array(GitObjectIdSchema).max(200).optional(),
  /** release_refs (reclaim 3): settle earlier ref operations of this identity before anything else, under
   * the same Task lease: a finished one reports its result; any other is cancelled for good (a later
   * delivery of it replays a no-op), so it can never delete after this reply. */
  settle_operations:z.array(z.string().uuid()).max(20).optional(),
  /** release_refs (reclaim 4): before settling, keep each commit under refs/rainver/source-keepers/<workspace>/g<n>/<c>
   * (only while the object is present). No release list can name that ref, so no earlier operation can delete it. */
  keep_sources:z.array(GitObjectIdSchema).max(200).optional(),
  /** release_refs (reclaim 4): after pin_sources, delete these commits' keeper refs, each only if refs/rainver/sources/<c> now holds it. */
  release_keepers:z.array(GitObjectIdSchema).max(200).optional(),
  /** release_refs (reclaim 4): the request's shared `sources` deletions were claimed under the server's fence. A reclaim-4 Host
   * deletes no refs/rainver/sources/ ref without it (`ref_release_unfenced`), so a late copy of an older, unfenced request deletes none. */
  source_fence:z.literal(true).optional(),
  /** list_refs: bounded refs/rainver inventory of this Location's repository; inspect: owned-ref page cursor. */
  list_after:z.string().max(512).optional(),
  /** inspect: Run-history page cursor (exclusive). */
  history_after:GitObjectIdSchema.optional(),
});


/**
 * Merging a done Task's branch into the main branch (ADR 0016 §11), in the
 * Task's worktree, one merge at a time per Task: the daemon records the
 * `merge_id` in progress and neither sweeps nor starts an ordinary Run in a
 * worktree a merge holds.
 *
 * `task_merge_prepare` squashes everything the branch has since its merge
 * base with the main branch into one unsigned commit (`author` as author and
 * committer, `message` verbatim) and merges it onto the main branch's tip —
 * `git merge-tree`, never git's sequencer, whose state files a Run could
 * write. Clean, the merged tree becomes the Task commit on that tip
 * (`rebased`). A conflict writes the merged files, markers included, into the
 * worktree with the branch left on the squashed commit, for
 * `task_merge_continue` or `task_merge_abort`. Idempotent per `merge_id`:
 * repeated while that conflict is waiting, it answers it again; after the
 * main branch moved, it merges again.
 */
export const HostTaskMergePrepareFrameSchema = z.object({
  type: z.literal("task_merge_prepare"),
  request_id: IdSchema,
  workspace: HostTaskWorkspaceSchema,
  merge_id: IdSchema,
  author: HostGitIdentitySchema,
  message: z.string().min(1).max(16_000),
});

/**
 * After a resolution Run: take only the conflicted paths from the worktree
 * onto the merged tree, refuse (`unresolved`) while any still holds conflict
 * markers or a marker-less conflict is untouched, else commit the result as
 * the Task commit on the main branch's tip. Answers like `task_merge_prepare`,
 * never with `no_changes`.
 */
export const HostTaskMergeContinueFrameSchema = z.object({
  type: z.literal("task_merge_continue"),
  request_id: IdSchema,
  workspace: HostTaskWorkspaceSchema,
  merge_id: IdSchema,
});

/**
 * Give the merge up to the person: the branch goes back to the Task's single
 * squashed commit, to be merged by hand, the worktree is reset, and the merge
 * releases it.
 */
export const HostTaskMergeAbortFrameSchema = z.object({
  type: z.literal("task_merge_abort"),
  request_id: IdSchema,
  workspace: HostTaskWorkspaceSchema,
  merge_id: IdSchema,
});

/**
 * Move the main branch to the verified Task commit, by fast-forward only.
 *
 * When the Location's checkout has the main branch checked out, the daemon
 * takes the Location's lease (answering `location_busy` while a writer holds
 * it), compares the files the Task commit changes against the person's
 * uncommitted changes (`waiting_local_changes` with the overlap when any
 * overlap), and runs `merge --ff-only`. Otherwise it moves the branch by
 * compare-and-swap from `onto_commit`. Either way a main branch no longer at
 * `onto_commit` answers `main_moved`, and nothing changes. On `merged` the
 * Task branch and its worktree are removed.
 */
export const HostTaskMergeFinishFrameSchema = z.object({
  type: z.literal("task_merge_finish"),
  request_id: IdSchema,
  workspace: HostTaskWorkspaceSchema,
  merge_id: IdSchema,
  main_branch: z.string().min(1).max(4096),
  onto_commit: GitObjectIdSchema,
  task_commit: GitObjectIdSchema,
});

/** What `task_merge_prepare` and `task_merge_continue` answer. */
export const HostTaskMergeStepResultSchema = z.object({
  type: z.literal("task_merge_step_result"),
  request_id: IdSchema,
  ok: z.boolean(),
  /**
   * `rebased` — the Task commit sits on the main branch's tip;
   * `conflict` — the merge stopped on conflicts (`conflicted_files`); `unresolved` — a
   * continue found files still unmerged or holding markers; `no_changes` —
   * the branch holds nothing the main branch lacks (or is gone).
   */
  outcome: z.enum(["rebased", "conflict", "unresolved", "no_changes"]).nullable(),
  main_branch: z.string().min(1).max(4096).nullable(),
  onto_commit: GitObjectIdSchema.nullable(),
  task_commit: GitObjectIdSchema.nullable(),
  conflicted_files: z.array(z.string().max(4096)).max(500),
  error: z.string().nullable(),
});


/**
 * Undoes the last upgrade of one managed copy, by promoting the version kept
 * behind it. Carries no version: the daemon holds exactly one rollback target
 * (ADR 0016 §9), and naming one here would let the control plane ask for a
 * directory it cannot see.
 */
export const HostRollbackToolFrameSchema = z.object({
  type: z.literal("rollback_tool"),
  request_id: IdSchema,
  runtime_key: RuntimeKeySchema,
});
/**
 * Vendor CLIs whose machine-own install a paired Host can update, with the npm
 * package whose `latest` release names the newest version. The one list: the
 * daemon's recipes, the control plane's release lookup and route, and the host
 * card all read it.
 */
export const OWN_CLI_UPDATE_PACKAGES = {
  claude_code: "@anthropic-ai/claude-code",
  codex_cli: "@openai/codex",
} as const;
export type OwnCliUpdateRuntimeKey = keyof typeof OWN_CLI_UPDATE_PACKAGES;
export function isOwnCliUpdateRuntimeKey(runtimeKey: string): runtimeKey is OwnCliUpdateRuntimeKey {
  return Object.prototype.hasOwnProperty.call(OWN_CLI_UPDATE_PACKAGES, runtimeKey);
}
export const OwnCliUpdateRuntimeKeySchema = z.enum(
  Object.keys(OWN_CLI_UPDATE_PACKAGES) as [OwnCliUpdateRuntimeKey, ...OwnCliUpdateRuntimeKey[]],
);

export const ANTIGRAVITY_OWN_UPDATE_RUNTIME = "acp_antigravity_acp";

export const HostUpdateOwnToolFrameSchema = z.object({
  type: z.literal("update_own_tool"),
  request_id: IdSchema,
  runtime_key: z.union([OwnCliUpdateRuntimeKeySchema, z.literal(ANTIGRAVITY_OWN_UPDATE_RUNTIME)]),
  release: z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/), distribution: RuntimeDistributionSchema }).optional(),
});

export const HostManagedCliFrameSchema = z.object({
  type: z.literal("managed_cli"),
  request_id: IdSchema,
  runtime_key: OwnCliUpdateRuntimeKeySchema,
  operation: z.discriminatedUnion("action", [
    z.object({ action: z.literal("update"), version: z.string().regex(/^\d+\.\d+\.\d+$/) }).strict(),
    z.object({ action: z.literal("rollback") }).strict(),
  ]),
});

export const HostInstallToolFrameSchema = z.object({
  type: z.literal("install_tool"),
  request_id: IdSchema,
  runtime_key: RuntimeKeySchema,
  version: z.string().min(1),
  distribution: RuntimeDistributionSchema,
  login: RuntimeLoginSpecSchema.nullable(),
  /** Fixed argv for reading the bundled vendor CLI version after installation. */
  runtime_version_command: z.array(z.string()).nullable().optional(),
  /** The daemon must complete this protocol's health handshake before activation. */
  health_check_protocol: z.enum(["acp"]).nullable().optional(),
  /** Instance-admin-selected network route for built-in host artifact downloads. */
  egress_transport: HostEgressTransportSchema.optional(),
});
/** Adds, renames, disables or removes a vendor account of one copy. Sent only to a daemon reporting `native_accounts`. */
export const HostNativeAccountFrameSchema = z.object({
  type: z.literal("native_account"),
  request_id: IdSchema,
  runtime_key: RuntimeKeySchema,
  /** The copy the account belongs to, never an account id. */
  installation: z.string().min(1).max(64),
  operation: NativeAccountActionSchema,
});
export const HostUninstallToolFrameSchema = z.object({
  type: z.literal("uninstall_tool"),
  request_id: IdSchema,
  runtime_key: RuntimeKeySchema,
  version: z.string().min(1),
});
/**
 * An ordinary CLI tool operation (`ordinaryTools.ts`). Sent only to a daemon
 * whose capability report carries `ordinary_tools.protocol`; the action names a
 * catalog tool and version, never a URL, archive or command.
 */
export const HostOrdinaryToolRequestFrameSchema = z.object({
  type: z.literal("ordinary_tool_request"),
  request_id: IdSchema,
  operation: OrdinaryToolActionSchema,
  /** Instance-admin-selected network route for built-in host artifact downloads. */
  egress_transport: HostEgressTransportSchema.optional(),
});
export const HostLoginOpenFrameSchema = z.object({
  type: z.literal("login_open"),
  session_id: IdSchema,
  runtime_key: RuntimeKeySchema,
  installation: z.string().min(1),
  login: RuntimeLoginSpecSchema.nullable(),
  /** Where the credential lands, so the daemon can tell a completed login apart from an exit code. */
  state: RuntimeStateBoundarySchema.nullable().optional(),
  /** Normal ACP launch program; required when a machine-owned copy uses ACP auth. */
  argv: z.array(z.string()).optional(),
  /** Selected from this installation's last ACP initialize response. */
  auth_method: RuntimeAuthMethodSchema.nullable().optional(),
  /**
   * Rainver-owned fixed actions (CLI login, the vendor's logout, or a guided
   * login); mutually exclusive with `auth_method`. `guided` is sent only to a
   * daemon that reports `guided_login`.
   */
  login_action: z.enum(["cli", "logout", "guided"]).nullable().optional(),
  guided_flow: GuidedLoginFlowSchema.optional(),
});
export const HostAmbientImportFrameSchema = z.object({
  type: z.literal("ambient_import"),
  request_id: IdSchema,
  workspace_location_id: IdSchema,
  runtime_key: RuntimeKeySchema,
  installation: z.string().min(1),
  /** Null replays every session in the window; a list replays only those. */
  session_ids: z.array(z.string()).nullable(),
  /** Preview requests also send an empty session_ids list, so no replay is requested. */
  preview: z.literal(true).optional(),
  /** Null starts the unfiltered history listing; absent selects the legacy recent preview. */
  preview_cursor: AmbientHistoryCursorSchema.nullable().optional(),
  /** Sessions held unfinished server-side; replayed even outside the window. */
  retry_session_ids: z.array(z.string()),
  /** Sessions the server already holds and the `updated_at` it holds them at. */
  unchanged: z.array(z.object({ session_id: z.string(), updated_at: z.string() })),
  window_days: z.number().int().positive(),
  max_sessions: z.number().int().positive(),
  limits: AmbientTrimLimitsSchema,
});
export const HostFolderReadFrameSchema = z.object({
  type: z.literal("folder_read"),
  request_id: IdSchema,
  workspace_location_id: IdSchema,
  kind: FolderReadKindSchema,
  /** For tree reads, a path selects a paged direct-directory listing; absent means bounded recursive search. */
  path: z.string().optional(),
  tree_offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  protected: z.boolean(),
  /** Explicit user action may request a decoded UTF-16 conversion preview. */
  include_utf16_preview: z.boolean().optional(),
  include_original_bytes: z.boolean().optional(),
});
export const HostFolderReadCancelFrameSchema = z.object({
  type: z.literal("folder_read_cancel"),
  request_id: IdSchema,
});
/**
 * Direct File-page mutation. The daemon resolves the Location id to its own
 * registered root; an absolute path never crosses the control-plane wire.
 * `content: null` is a delete, used only when restoring a previously-created
 * file during rollback.
 */
export const HostFolderWriteFrameSchema = z.object({
  type: z.literal("folder_write"),
  request_id: IdSchema,
  workspace_location_id: IdSchema,
  path: z.string(),
  content: z.string().nullable(),
  expected_exists: z.boolean(),
  expected_sha256: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
  protected: z.boolean(),
  allow_encoding_conversion: z.boolean().optional(),
  restore_encoding: z.enum(["utf8", "utf16le", "utf16be"]).optional(),
});
const managedWorkspaceActionFields = {
  request_id: IdSchema,
  agent_id: IdSchema,
  container_kind: ManagedWorkspaceContainerKindSchema,
  container_id: IdSchema,
  /**
   * Whether the shared container directory goes with the Agent's own profile.
   *
   * A Conversation's managed workspace is shared by every Agent in it, so one
   * Agent leaving a Room archives only that Agent's profile; the workspace
   * follows when the last one leaves. A direct chat has one Agent, so both
   * always move together — and a Conversation running on a registered
   * WorkspaceLocation has no managed workspace to archive at all.
   */
  include_workspace: z.boolean(),
  /**
   * Durable identity of this archive or restore. A daemon reporting
   * `managed_workspace_operations` journals it with its staged progress, so a
   * repeat after a lost reply or a crash replays or finishes the same
   * operation and never moves anything twice. Sent only with `generation`.
   */
  operation_id: z.string().regex(/^[A-Za-z0-9:_-]{1,160}$/u).optional(),
  /**
   * The control plane's order of archive/restore intents for one target. The
   * daemon refuses an operation older than the newest it admitted
   * (`stale_generation`), so a delayed archive cannot undo a later restore —
   * including the repeat of one left in progress. A Conversation's shared cwd
   * is also fenced across Agents: a cwd stage older than another Agent's
   * operation on that cwd is skipped. The parameters of one `operation_id`
   * never change between sends.
   */
  generation: z.number().int().positive().optional(),
};

/**
 * Why a journaled managed-workspace operation did not complete. `live_conflict`,
 * `stale_generation`, `operation_mismatch` and `invalid_request` are definite;
 * `io_error` left the operation journaled in progress for a repeat to finish.
 * `legacy_closed`: a request without an operation identity reached a daemon
 * whose legacy archives were drained (`managed_workspace_legacy_drain`); it
 * moved nothing.
 */
export const ManagedWorkspaceErrorCodeSchema = z.enum([
  "live_conflict", "stale_generation", "operation_mismatch", "invalid_request", "io_error", "legacy_closed",
]);
export type ManagedWorkspaceErrorCode = z.infer<typeof ManagedWorkspaceErrorCodeSchema>;

export const HostWorkspaceRegisterFrameSchema = z.object({ type: z.literal("workspace_register"), request_id: IdSchema, path: z.string(), project_id: IdSchema, name: z.string() });
export const HostAgentProfilesResetFrameSchema = z.object({ type: z.literal("agent_profiles_reset"), request_id: IdSchema, agent_id: IdSchema });

/** A Host command identity: the control plane's durable intent id, stable across every send of it. */
export const HostCommandIdSchema = z.string().regex(/^[A-Za-z0-9:_-]{1,160}$/u);
/**
 * One journaled Host command (`host_command_receipts`). The daemon records
 * the command durably before it starts, and its outcome before it answers;
 * a repeat of the same `command_id` replays that receipt and never runs the
 * effect twice. `fingerprint` is the control plane's hash of the frozen
 * inner command (without `request_id`): a repeat whose fingerprint differs is
 * refused as `mismatch` and runs nothing. Sent only to a daemon reporting the
 * capability; an older daemon gets the bare inner frame, at most once.
 */
export const HostCommandFrameSchema = z.object({
  type: z.literal("host_command"),
  request_id: IdSchema,
  command_id: HostCommandIdSchema,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  command: z.discriminatedUnion("type", [
    HostInstallToolFrameSchema,
    HostUninstallToolFrameSchema,
    HostNativeAccountFrameSchema,
    HostRollbackToolFrameSchema,
    HostUpdateOwnToolFrameSchema,
    HostManagedCliFrameSchema,
    HostOrdinaryToolRequestFrameSchema,
    HostOrdinaryAccountRequestFrameSchema,
    HostAgentProfilesResetFrameSchema,
    HostWorkspaceRegisterFrameSchema,
    // Only to a daemon reporting `verification_command_receipts`.
    HostCommandRunFrameSchema,
  ]),
}).strict();
export type HostCommandFrame = z.infer<typeof HostCommandFrameSchema>;
export type HostCommandInnerFrame = HostCommandFrame["command"];
/**
 * - `completed`: `result` is the command's own answer, fresh or replayed.
 * - `interrupted`: an earlier daemon process recorded the command started and
 *   stopped before recording its outcome; what it changed is unknown.
 * - `mismatch`: this id is journaled with a different fingerprint; nothing ran.
 * - `refused`: the daemon could not record the command durably; nothing ran.
 * - `unrecorded`: this daemon process ran the command but could not yet make
 *   its `done` receipt durable. It is not proof the command finished there:
 *   repeat the same command, whose answer records the held outcome (then
 *   `completed`) and never runs the effect again. `result` is null.
 */
export const HostCommandOutcomeSchema = z.enum(["completed", "interrupted", "mismatch", "refused", "unrecorded"]);
export type HostCommandOutcome = z.infer<typeof HostCommandOutcomeSchema>;

export const HostServerFrameSchema = z.discriminatedUnion("type", [
  HostSourceExecuteFrameSchema, HostSourceCancelFrameSchema, HostSourceResponseFrameSchema,
  HostRunToolResultFrameSchema,
  z.object({ type: z.literal("hello_ack"), host_liveness: z.literal(true).optional(), host_id: IdSchema, runtime_probes: z.array(RuntimeProbeSchema), run_completion_ack: z.literal(true).optional() }),
  // The catalog can change while a daemon stays connected (for example when
  // an ACP registry agent is enabled), so every acknowledgement refreshes the
  // probes instead of making a reconnect part of installation.
  z.object({ type: z.literal("heartbeat_ack"), runtime_probes: z.array(RuntimeProbeSchema).optional() }),
  z.object({ type: z.literal("error"), detail: z.string() }),
  HostLaunchFrameSchema,
  z.object({ type: z.literal("run_completion_ack"), run_id: IdSchema, launch_id: IdSchema }),
  z.object({ type: z.literal("run_reconnect_probe"), run_id: IdSchema, launch_id: IdSchema }),
  /**
   * Stop a Run. With `launch_id`, only that launch attempt — a queued one is
   * taken out of its Location's queue, a running one is signalled — so a stop
   * meant for an abandoned attempt never reaches a retry of the same run id.
   * Without it, every attempt of the run.
   */
  z.object({ type: z.literal("terminate"), run_id: IdSchema, force: z.boolean(), launch_id: IdSchema.optional() }),
  z.object({ type: z.literal("stdin"), run_id: IdSchema, value: z.string() }),
  z.object({ type: z.literal("stdin_close"), run_id: IdSchema, launch_id: IdSchema.optional() }),
  z.object({ type: z.literal("list_dirs"), request_id: IdSchema, path: z.string().nullable() }),
  z.object({ type: z.literal("skill_scan"), request_id: IdSchema }),
  z.object({ type: z.literal("skill_read"), request_id: IdSchema, skill_id: z.string().regex(/^[a-f0-9]{64}$/) }),
  HostWorkspaceRegisterFrameSchema,
  z.object({ type: z.literal("workspace_forget"), request_id: IdSchema, workspace_id: z.string() }),
  z.object({ type: z.literal("managed_workspace_archive"), ...managedWorkspaceActionFields }),
  z.object({ type: z.literal("managed_workspace_restore"), ...managedWorkspaceActionFields }),
  /**
   * "Clear this Agent's CLI memory on this host": archive every runtime
   * profile the Agent has on the machine — its logins, sessions and vendor
   * auto-memory — and touch no workspace. Owner-only, and paired with
   * retiring the Agent's vendor sessions through `session_reset` so the next
   * turn starts fresh rather than resuming into a profile that is gone.
   */
  HostAgentProfilesResetFrameSchema,
  /**
   * Proof that no identity-less archive can still move anything on this Host
   * (`legacy_archive_drain`): the daemon refuses every later one, durably
   * (`legacy_closed`), then answers `managed_workspace_result` (`drain`) once
   * every one its process admitted has finished. A reconnect or a reported
   * capability is no such proof — the daemon runs requests detached from the
   * connection that delivered them.
   */
  z.object({ type: z.literal("managed_workspace_legacy_drain"), request_id: IdSchema }),
  HostCommandRunFrameSchema,
  HostUsageProbeFrameSchema,
  HostRollbackToolFrameSchema,
  HostUpdateOwnToolFrameSchema,
  HostManagedCliFrameSchema,
  HostInstallToolFrameSchema,
  HostUninstallToolFrameSchema,
  HostNativeAccountFrameSchema,
  HostOrdinaryToolRequestFrameSchema,
  // Personal ordinary-tool accounts; sent only to a daemon that reports
  // `ordinary_tool_accounts` as supported.
  HostOrdinaryAccountRequestFrameSchema,
  HostOrdinaryAccountSessionOpenFrameSchema,
  HostOrdinaryAccountSessionCloseFrameSchema,
  HostLoginOpenFrameSchema,
  z.object({ type: z.literal("login_input"), session_id: IdSchema, data: z.string().max(LOGIN_INPUT_MAX_CHARS) }),
  /**
   * The browser's OAuth redirect, delivered on the host instead: a loopback
   * redirect only reaches the machine the login runs on, so a person on
   * another device pastes the address their browser landed on and the daemon
   * makes that one request locally. Validated at both ends against the port
   * the login announced.
   */
  z.object({ type: z.literal("login_callback"), session_id: IdSchema, url: z.string().max(LOGIN_CALLBACK_URL_MAX_CHARS) }),
  z.object({ type: z.literal("login_close"), session_id: IdSchema }),
  HostAmbientImportFrameSchema,
  z.object({type:z.literal("browser_request"),request_id:IdSchema,request:BrowserRequestSchema}),
  HostFolderReadFrameSchema,
  HostFolderReadCancelFrameSchema,
  HostFolderWriteFrameSchema,
  HostWorkspaceScopeFrameSchema,
  HostWorkspaceIntegrationFrameSchema,
  HostExecutionWorkspaceCommandSchema,
  HostGitBranchAlignFrameSchema,
  HostTaskRunSettleFrameSchema,
  HostTaskBranchDeleteFrameSchema,
  HostTaskMergePrepareFrameSchema,
  HostTaskMergeContinueFrameSchema,
  HostTaskMergeAbortFrameSchema,
  HostTaskMergeFinishFrameSchema,
  HostCommandFrameSchema,
]);
export type HostServerFrame = z.infer<typeof HostServerFrameSchema>;
export type HostServerFrameOf<T extends HostServerFrame["type"]> = Extract<HostServerFrame, { type: T }>;

// ---------------------------------------------------------------------------
// Daemon → control plane
// ---------------------------------------------------------------------------

/** `hello` and `heartbeat` carry the whole `HostHelloInfo`; the daemon's `helloInfo()` is typed as it. */
const BrowserBindingsSchema = z.array(z.object({ grant: IdSchema, task: IdSchema }).strict()).max(128).optional();
export const HostHelloFrameSchema = HostHelloInfoSchema.extend({
  type: z.literal("hello"), token: z.string(), browser_bindings: BrowserBindingsSchema,
});
export const HostHeartbeatFrameSchema = HostHelloInfoSchema.extend({
  type: z.literal("heartbeat"), browser_bindings: BrowserBindingsSchema,
});

export const HostDaemonFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("run_reconnect_state"), run_id: IdSchema, launch_id: IdSchema,
    phase: z.enum(["starting", "waiting_for_workspace", "launched", "missing"]) }),
  HostSourceRequestFrameSchema, HostSourceResultFrameSchema, HostSourceRejectedFrameSchema,
  HostRunToolRequestFrameSchema, HostRunToolCancelFrameSchema, HostRunToolResultAckFrameSchema,
  HostHelloFrameSchema,
  HostHeartbeatFrameSchema,
  z.object({ type: z.literal("host_liveness") }),
  /** The child process is registered; `stdin` frames may follow. */
  z.object({ type: z.literal("launched"), run_id: IdSchema, launch_id: IdSchema }),
  /**
   * The launch is queued behind another Run that may write the same
   * WorkspaceLocation; `launched` follows once that Run releases the
   * directory, or `complete` if this one is stopped while it waits.
   */
  z.object({ type: z.literal("waiting_for_workspace"), run_id: IdSchema, launch_id: IdSchema }),
  z.object({ type: z.literal("output"), run_id: IdSchema, launch_id: IdSchema, chunk: z.string() }),
  z.object({ type: z.literal("stderr"), run_id: IdSchema, launch_id: IdSchema, chunk: z.string() }),
  z.object({
    type: z.literal("complete"),
    run_id: IdSchema,
    launch_id: IdSchema,
    exit_code: z.number(),
    timed_out: z.boolean(),
    error: z.string().nullable(),
    /** Host-local native login preparation stopped this launch before ACP began. */
    startup_failure: z.enum(["login_required", "login_refresh_unavailable"]).optional(),
    /** The primary checkout was refused by the symlink guard before execution. */
    workspace_checkout_refusal: z.literal("workspace_checkout_symlink_unsupported").optional(),
    /** Cursor needed a Host signal after ACP closed input. The real process exit code is retained. */
    eof_reaped: z.literal(true).optional(),
    /** Effective CLI timezone for interpreting vendor-local quota reset clocks. */
    time_zone: z.string().min(1).max(128).optional(),
    native_runtime_version: z.string().max(200).nullable().optional(),
    /**
     * What this Run reached through the host's egress proxy, and what it was
     * refused. Reported on completion rather than streamed: it explains a Run
     * after the fact ("why did the install fail"), and a Run that reaches
     * nothing sends nothing. Absent on a paired host, which runs no proxy.
     */
    egress: z.array(z.object({
      allowed: z.boolean(),
      host: z.string(),
      port: z.number().int(),
      reason: z.string().nullable(),
      at: ISODateTimeSchema,
    })).max(200).optional(),
    /**
     * The Run executed in its Task's worktree: the Task branch and the commit
     * the worktree stood at when the Run's process started — the base its
     * git-backed verification compares against, and what `task_run_settle`
     * squashes from. Absent when the Run fell back to running in place.
     */
    execution_workspace: HostWorkspaceLaunchReportSchema.optional(),
    execution_workspace_reports:z.array(HostWorkspaceLaunchReportSchema).optional(),
    task_worktree: z.object({
      branch: z.string().min(1).max(4096),
      start_commit: GitObjectIdSchema,
    }).optional(),
  }),
  z.object({type:z.literal('git_branch_align_result'),request_id:IdSchema,ok:z.boolean(),error:z.string().nullable(),
    outcome:z.enum(['aligned','already_aligned']).nullable(),previous_commit:GitObjectIdSchema.nullable(),aligned_commit:GitObjectIdSchema.nullable(),
    backup_ref:z.string().max(256).nullable(),worktree_updated:z.boolean()}),
  z.object({type:z.literal("workspace_integration_result"),request_id:IdSchema,ok:z.boolean(),
    outcome:z.enum(["rebased","conflict","unresolved","no_changes","merged","main_moved","waiting_local_changes","sealed","aborted"]).nullable(),
    main_branch:z.string().nullable(),onto_commit:GitObjectIdSchema.nullable(),candidate_commit:GitObjectIdSchema.nullable(),
    source_commit:GitObjectIdSchema.optional(),base_commit:GitObjectIdSchema.optional(),conflicted_files:z.array(z.string()).max(500),automatic_repair_allowed:z.boolean().optional(),error:z.string().nullable(),
    /** preview: the batch commit whose replay stopped. */
    stopped_commit:GitObjectIdSchema.optional(),
    /** The frozen strategy and commit chain this integration publishes. */
    publication:z.object({strategy:z.enum(['squash','fast_forward','merge','rebase']),chain_tip:GitObjectIdSchema.nullable(),chain_length:z.number().int().nonnegative()}).optional()}),
  z.object({type:z.literal('workspace_scope_result'),request_id:IdSchema,ok:z.boolean(),error:z.string().nullable(),root_location_id:IdSchema.nullable(),cwd_subpath:z.string().nullable()}),
  z.object({type:z.literal("execution_workspace_result"),request_id:IdSchema,ok:z.boolean(),branch:z.string().nullable(),commit:GitObjectIdSchema.nullable(),cleanup_state:z.enum(["cleaned","blocked","retry_wait"]).optional(),lifecycle_operation_id:z.string().uuid().optional(),inventory:HostWorkspaceInventorySchema.optional(),refs:z.array(HostOwnedRefSchema).max(500).optional(),refs_next:z.string().max(512).nullable().optional(),launch_info:HostWorkspaceLaunchReportSchema.optional(),
    /** Under the workspace lease: no Run receipt, no pending writer, clean recognised worktree at expected_commit. */
    unchanged_commit:GitObjectIdSchema.optional(),
    file:z.object({path:z.string(),content_base64:z.string()}).optional(),error:z.string().nullable(),error_code:z.lazy(()=>ManagedWorkspaceErrorCodeSchema).optional()}),
  z.object({
    type: z.literal("folder_write_result"),
    request_id: IdSchema,
    ok: z.boolean(),
    path: z.string().optional(),
    exists: z.boolean().optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u).nullable().optional(),
    size: z.number().int().nonnegative().optional(),
    line_count: z.number().int().nonnegative().optional(),
    error: FolderWriteDaemonErrorSchema.optional(),
    message: z.string().optional(),
  }),
  /**
   * One `command_run`'s whole result. Not streamed: a verification recipe is a
   * question with an answer, and its caller waits.
   */
  z.object({
    type: z.literal("command_result"),
    request_id: IdSchema,
    exit_code: z.number(),
    stdout: z.string(),
    stderr: z.string(),
    timed_out: z.boolean(),
    error: z.string().nullable(),
    development_verification: DevelopmentVerificationResultSchema.optional(),
    /** Present only when the request asked; the workspace's top-level names. */
    entries: z.array(z.string()).optional(),
  }),
  z.object({ type: z.literal("usage_probe_result"), request_id: IdSchema, quota: HostUsageQuotaSchema }),
  /**
   * `commit` is the Run's commit on `branch`, null when the Run changed
   * nothing (no commit is written then; the worktree is removed either way).
   */
  z.object({
    type: z.literal("task_run_settle_result"),
    request_id: IdSchema,
    ok: z.boolean(),
    branch: z.string().min(1).max(4096).nullable(),
    commit: GitObjectIdSchema.nullable(),
    error: z.string().nullable(),
  }),
  z.object({
    type: z.literal("task_branch_delete_result"),
    request_id: IdSchema,
    ok: z.boolean(),
    deleted: z.boolean(),
    error: z.string().nullable(),
  }),
  HostTaskMergeStepResultSchema,
  z.object({
    type: z.literal("task_merge_abort_result"),
    request_id: IdSchema,
    ok: z.boolean(),
    error: z.string().nullable(),
  }),
  z.object({
    type: z.literal("task_merge_finish_result"),
    request_id: IdSchema,
    ok: z.boolean(),
    outcome: z.enum(["merged", "main_moved", "waiting_local_changes"]).nullable(),
    merged_commit: GitObjectIdSchema.nullable(),
    /** For `waiting_local_changes`: the person's uncommitted files the Task commit also changes. */
    overlapping_files: z.array(z.string().max(4096)).max(500),
    error: z.string().nullable(),
  }),
  z.object({ type: z.literal("login_output"), session_id: IdSchema, data: z.string() }),
  /** The login waits for an OAuth redirect to a loopback port of the host; the browser may be elsewhere. */
  z.object({ type: z.literal("login_callback_wanted"), session_id: IdSchema, port: z.number().int().min(1).max(65535), authorize_url: z.string().max(LOGIN_CALLBACK_URL_MAX_CHARS) }),
  /** What a guided login asks of the person (`guidedLogin.ts`). */
  z.object({ type: z.literal("login_prompt"), session_id: IdSchema, prompt: GuidedLoginPromptSchema }),
  z.object({
    type: z.literal("login_exit"), session_id: IdSchema, exit_code: z.number(), logged_in: z.boolean().nullable(),
    /** Guided logins only. `detail` carries no link, code or host path. */
    outcome: GuidedLoginOutcomeSchema.optional(),
    detail: z.string().max(512).nullable().optional(),
  }),
  /** One frame per session: a folder's history is megabytes even trimmed. */
  z.object({ type: z.literal("ambient_import_session"), request_id: IdSchema, session: AmbientSessionImportSchema }),
  z.object({
    type: z.literal("ambient_import_result"),
    request_id: IdSchema,
    ok: z.boolean(),
    error: z.string().nullable(),
    session_count: z.number().int().min(0),
    /** What the runtime still holds for the folder; null when the enumeration was inconclusive. */
    listed_session_ids: z.array(z.string()).nullable(),
    candidates: z.array(AmbientSessionCandidateSchema).max(AMBIENT_DEFAULT_MAX_SESSIONS).optional(),
    next_cursor: AmbientHistoryCursorSchema.nullable().optional(),
  }),
  z.object({type:z.literal("browser_reply"),request_id:IdSchema,reply:BrowserReplySchema}),
  /**
   * Shape only. `result` is validated by the server against the folder-read
   * limits and path policy, which is policy rather than wire shape.
   */
  z.object({
    type: z.literal("folder_read_result"),
    request_id: IdSchema,
    ok: z.boolean(),
    kind: FolderReadKindSchema.optional(),
    result: z.unknown().optional(),
    error: FolderReadDaemonErrorSchema.optional(),
    message: z.string().optional(),
  }),
  z.object({
    type: z.literal("skill_scan_result"), request_id: IdSchema, ok: z.boolean(),
    result: HostSkillScanSchema.nullable(), error: z.string().max(256).nullable(),
  }),
  z.object({
    type: z.literal("skill_read_result"), request_id: IdSchema, ok: z.boolean(),
    files: HostSkillFilesSchema.nullable(), candidate: HostSkillCandidateSchema.nullable(), error: z.string().max(256).nullable(),
  }),
  z.object({
    type: z.literal("list_dirs_result"),
    request_id: IdSchema,
    ok: z.boolean(),
    path: z.string().nullable(),
    parent: z.string().nullable(),
    dirs: z.array(z.string()),
    truncated: z.boolean(),
    error: z.string().nullable(),
  }),
  z.object({
    type: z.literal("workspace_register_result"),
    request_id: IdSchema,
    ok: z.boolean(),
    workspace_id: z.string().nullable(),
    display_path: z.string().nullable(),
    error: z.string().nullable(),
  }),
  z.object({
    type: z.literal("workspace_forget_result"),
    request_id: IdSchema,
    ok: z.boolean(),
    changed: z.boolean(),
    error: z.string().nullable(),
  }),
  z.object({
    type: z.literal("managed_workspace_result"),
    request_id: IdSchema,
    action: z.enum(["archive", "restore", "reset", "drain"]),
    ok: z.boolean(),
    changed: z.boolean(),
    error: z.string().nullable(),
    /** Journaled operations only; absent from older daemons and legacy requests. */
    error_code: ManagedWorkspaceErrorCodeSchema.optional(),
  }),
  OrdinaryToolResultSchema.extend({ type: z.literal("ordinary_tool_result"), request_id: IdSchema }),
  OrdinaryAccountResultSchema.extend({ type: z.literal("ordinary_account_result"), request_id: IdSchema }),
  z.object({ type: z.literal("ordinary_account_session_event"), session_id: IdSchema, event: OrdinaryAccountSessionEventSchema }),
  z.object({
    type: z.literal("host_command_result"),
    request_id: IdSchema,
    command_id: HostCommandIdSchema,
    outcome: HostCommandOutcomeSchema,
    replayed: z.boolean(),
    /** The inner command's own result frame, as the daemon recorded it. Its `request_id` is the send that ran it. */
    result: z.record(z.string(), z.unknown()).nullable(),
    error: z.string().max(1000).nullable(),
  }).strict(),
  z.object({
    type: z.literal("tool_result"),
    request_id: IdSchema,
    ok: z.boolean(),
    error: z.string().nullable(),
    installation: z.string().nullable(),
    /**
     * `update_own_tool` only: the CLI's version before and after. Equal means
     * it was already current. Absent from daemons that predate the report.
     */
    from_version: z.string().max(200).nullable().optional(),
    to_version: z.string().max(200).nullable().optional(),
  }),
]);
export type HostDaemonFrame = z.infer<typeof HostDaemonFrameSchema>;
export type HostDaemonFrameOf<T extends HostDaemonFrame["type"]> = Extract<HostDaemonFrame, { type: T }>;

// ---------------------------------------------------------------------------
// Daemon → control plane, over HTTP
// ---------------------------------------------------------------------------

/**
 * Where the Run's checkout stood when it exited: `rev-parse --abbrev-ref HEAD`
 * and `rev-parse HEAD`, the same two reads a heartbeat reports for a Location.
 * The send gate of a Conversation compares a moved HEAD with this to tell a
 * commit its own Agent made from one somebody else made.
 */
export const HostRunGitAfterSchema = z.object({
  // Git takes branch names longer than any column here; a long one must not
  // cost the Run its diff (the server keeps what it can store).
  branch: z.string().max(4096).nullable(),
  head: z.string().min(1).max(128),
});
export type HostRunGitAfter = z.infer<typeof HostRunGitAfterSchema>;

/**
 * `POST /api/v1/hosts/me/runs/:runId/diff`: the Run's own change and where
 * its checkout stood. `git_before` is read after the Run holds its Location's
 * lease, just before its process starts; `git_after` after the diff at exit.
 * `diff` is null when no diff could be captured but the HEAD could; both git
 * fields are absent outside a git checkout and for a Run that executed in a
 * worktree of its own, whose HEAD is not the Location's.
 */
/**
 * How much of a diff's text the control plane keeps (UTF-16 units, from its
 * start). A Host sends no more than this and says `truncated`: a working
 * directory can differ by hundreds of megabytes, which no request body takes.
 */
export const HOST_RUN_DIFF_MAX_CHARS = 1_048_576;

/**
 * Both uploads name the launch attempt they belong to. The control plane
 * accepts them only against the Run's current, still-open attempt carrying
 * that nonce; a late upload from a superseded or terminated attempt is refused
 * instead of overwriting what the live attempt produced.
 */
export const HostRunDiffUploadSchema = z.object({
  launch_id: IdSchema,
  diff: z.string().nullable(),
  truncated: z.boolean().optional(),
  git_before: HostRunGitAfterSchema.optional(),
  git_after: HostRunGitAfterSchema.optional(),
  /**
   * The git tree id of the whole working directory (tracked, staged and
   * untracked, ignored files excluded) when the Run started — the version a
   * read-only review read. Absent outside a git checkout.
   */
  workspace_tree_before: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
});
export type HostRunDiffUpload = z.infer<typeof HostRunDiffUploadSchema>;

export const HostRunOutputsUploadSchema = z.object({
  launch_id: IdSchema,
  files: z.array(z.object({ name: z.string().min(1).max(512), content: z.string(), encoding: z.literal("base64").optional() })).max(1_000),
});
export type HostRunOutputsUpload = z.infer<typeof HostRunOutputsUploadSchema>;

/**
 * What the control plane kept of one diff upload, so the Host can tell a diff
 * that is safe to drop from one it still holds the only copy of.
 * `stored`: the whole diff is the Run's `remote_diff` artifact. `truncated`:
 * only its first part was stored. `review_basis`: a read-only review recorded
 * the version it read; it has no change of its own to store. `absent`: the
 * upload carried no diff text.
 */
export const HostRunDiffReceiptSchema = z.object({
  artifact_id: IdSchema.nullable(),
  diff_state: z.enum(["stored", "truncated", "review_basis", "absent"]),
  /**
   * SHA-256 (hex) of the UTF-8 bytes of the diff text the control plane
   * holds for this launch, computed from the stored row. A replay answers the
   * first delivery's digest, so a Host whose diff text differs (the same
   * launch re-captured) sees a mismatch. Absent from an older control plane:
   * the Host then cannot prove the text is kept and keeps its copy.
   */
  diff_sha256: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
});
export type HostRunDiffReceipt = z.infer<typeof HostRunDiffReceiptSchema>;

/**
 * What the control plane kept of one output upload. `persisted` names every
 * file stored for this launch (on a replay, what the first delivery stored);
 * `skipped` the files of this request it refused (type, size, name or count).
 * A Host treats any file not confirmed by `persisted_files` as still only its own.
 */
export const HostRunOutputsReceiptSchema = z.object({
  artifact_ids: z.array(IdSchema),
  skipped: z.array(z.string()),
  persisted: z.array(z.string()),
  /**
   * For each persisted file, the SHA-256 (hex) of the bytes the control plane
   * stored, computed from the stored rows (on a replay, the first delivery's
   * bytes). A Host drops its own copy of a file only when this names exactly
   * that relative path with the digest of the bytes it still holds; a name
   * without a digest (an older control plane) proves nothing.
   */
  persisted_files: z.array(z.object({ name: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/) })).optional(),
});
export type HostRunOutputsReceipt = z.infer<typeof HostRunOutputsReceiptSchema>;
