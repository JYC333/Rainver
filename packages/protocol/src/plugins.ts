/**
 * Official Optional Module (plugin) wire contracts.
 *
 * These are shared, serializable types for the official plugin control plane.
 * No functions, no handlers, no transport logic. See
 * `.agent/architecture/OFFICIAL_OPTIONAL_MODULES.md`.
 *
 * Terminology note: "plugin" is the internal identifier used in code and the
 * API surface. "Official Optional Module" is the product-facing term. These
 * types describe official product modules developed by rainver maintainers.
 * They are NOT third-party plugins.
 */

// ── Value sets ────────────────────────────────────────────────────────────────

/**
 * Category for grouping official optional modules in management UIs.
 * Does not affect routing or data isolation.
 */
export type OfficialPluginCategory =
  | "personal"
  | "household"
  | "team"
  | "knowledge"
  | "agent_work"
  | "system";

/**
 * Whether a plugin's enablement row is scoped to a space or to a user.
 *
 * space  → one enablement row per (plugin_id, space_id); space_id NOT NULL, user_id NULL
 *          Team/collaborative tools. Controlled by space admin.
 *
 * user   → one enablement row per (plugin_id, user_id); space_id NULL, user_id NOT NULL
 *          Personal tools (e.g. diary). Enabled once, works across all spaces.
 *          Data belongs to the user, not any specific space.
 */
export type OfficialPluginScope = "space" | "user";

/**
 * Lifecycle status of an official optional module descriptor.
 * Deprecated modules are still accessible but discouraged.
 */
export type OfficialPluginLifecycleStatus = "available" | "deprecated";

// ── Descriptor ────────────────────────────────────────────────────────────────

/**
 * Frontend entry registered in `apps/web/src/modules/registry.ts` for an
 * official optional module. Pure display/routing metadata — no component
 * reference (components are bundled statically, not described here).
 */
export interface OfficialPluginFrontendEntry {
  entry_id?:string;
  placements?:import('./pluginOperations.js').PluginWebEntry['placements'];
  /** Must match the `Module.id` in the frontend registry. */
  module_id: string;
  /** Display label. */
  label: string;
  /** Route path (without space prefix). */
  path: string;
  /** Lucide icon name. */
  icon: string;
  /** Nav section. */
  section: string;
  /** Gallery group. */
  group: string;
}

/**
 * Serializable descriptor for an official optional module bundled with the
 * codebase. The server derives it from the operation manifest.
 *
 * This is NOT a ServerModule. ServerModule is the internal code registration
 * unit. OfficialPluginDescriptor is the product-level control-plane object.
 */
export interface OfficialPluginDescriptor {
  operation_api?:1;
  /** Stable unique identifier. Snake_case. Max 128 chars. */
  id: string;
  /** Human-readable name. */
  name: string;
  /** Short description for management UIs. */
  description: string;
  /** Semver string. */
  version: string;
  category: OfficialPluginCategory;
  /**
   * Whether the module is enabled for new spaces/users without an explicit
   * enablement row. false = opt-in.
   */
  default_enabled: boolean;
  /**
   * Visible value used when there is no enablement row. The Global Rail
   * shows an official plugin only when `enabled`. It does not gray out a
   * disabled plugin. Do not treat this as a gallery card.
   */
  default_visible: boolean;
  scope: OfficialPluginScope;
  /** Present for a Project-level operation package: its entries need an active Project binding. */
  project_binding?: 'required';
  lifecycle_status: OfficialPluginLifecycleStatus;
  /** Frontend module entries this plugin contributes. */
  frontend_entries: OfficialPluginFrontendEntry[];
  /**
   * Backend feature string identifiers this plugin owns, if any.
   * These are informational; they do not affect route mounting.
   */
  backend_feature_ids: string[];
  /** Declared sensitive integrations. Shown in the UI. They are not a permission gate. */
  permissions: {
    /** Plugin creates ActivityRecord entries. */
    creates_activity?: boolean;
    /** Plugin can generate memory proposals (which still require user approval). */
    can_propose_memory?: boolean;
    /**
     * Whether this plugin can contribute to context assembly.
     * "never"  → never contributes context.
     * "opt_in" → only when user has enabled context contribution in settings.
     * "always" → always contributes when enabled.
     */
    can_contribute_context?: "never" | "opt_in" | "always";
    /** Plugin calls AI/LLM APIs. */
    uses_ai?: boolean;
    /** Plugin registers scheduled tasks. */
    uses_scheduler?: boolean;
  };
  /**
   * Default values for settings_json keys. Stored in the enablement row.
   * Opaque JSON. There is no typed settings schema per plugin.
   */
  settings_defaults: Record<string, unknown>;
}

// ── Effective state ───────────────────────────────────────────────────────────

/**
 * Effective enablement state for a plugin for the current space/user.
 * Computed by overlaying the DB enablement row on top of descriptor defaults.
 */
export interface OfficialPluginEffectiveState {
  lifecycle_state?:string;
  lifecycle_error?:string|null;
  plugin_id: string;
  /** Whether the plugin package has been installed on this instance. */
  installed: boolean;
  install_status?: "active" | "disabled" | "removed" | null;
  installed_version?: string | null;
  /** Whether the plugin has an explicit enablement row in the DB. */
  has_row: boolean;
  enabled: boolean;
  visible: boolean;
  /** Current resolved settings (defaults merged with stored overrides). */
  settings: Record<string, unknown>;
  enabled_at?: string | null;
  enabled_by_user_id?: string | null;
  disabled_at?: string | null;
  disabled_by_user_id?: string | null;
  updated_at?: string | null;
}

/**
 * List item combining descriptor + effective state.
 * Returned by GET /api/v1/plugins.
 */
export interface OfficialPluginListItem {
  descriptor: OfficialPluginDescriptor;
  effective: OfficialPluginEffectiveState;
  /**
   * Unfinished local cleanup of this plugin's disable rounds in this context,
   * present only for a person who may administer the plugin here (B53) and
   * only while something is still being released. The repair is a new
   * disable round (`POST /api/v1/plugins/:id/disable`).
   */
  cleanup?: OfficialPluginCleanupStatus | null;
}

/** Counts and times only: no process, path or error detail is exposed. */
export interface OfficialPluginCleanupStatus {
  /**
   * `needs_attention`: at least one release exhausted its attempts and a retry
   * (a new disable round) can release it. `awaiting_restart`: nothing is
   * retryable, but some holds are kept by the service process that owns them
   * and end only when that process restarts or exits. `pending`: everything
   * left is being released automatically.
   */
  state: "pending" | "needs_attention" | "awaiting_restart";
  /** Resource holds still being released automatically (including those whose owning process already ended). */
  pending: number;
  /** Resource holds whose release failed and that a new disable round retries. */
  attention: number;
  /**
   * Resource holds kept open by a live owning process (original-contract Job
   * registration windows): no retry releases them; they settle on their own
   * after that process restarts or exits.
   */
  awaiting_restart: number;
  last_attempt_at: string | null;
}

/** plugin_id → effective state, computed by the plugin service. */
export type OfficialPluginEffectiveMap = Record<string, OfficialPluginEffectiveState>;

/** Response for GET /api/v1/plugins/effective: the map, wrapped. Used by the frontend overlay. */
export interface OfficialPluginEffectiveResponse {
  plugins: OfficialPluginEffectiveMap;
}

/** Response for GET /api/v1/me/plugins/effective: that map for each Space the person is an active member of. */
export interface OfficialPluginSpacesEffectiveResponse {
  spaces: Array<{ space_id: string; plugins: OfficialPluginEffectiveMap }>;
}

// ── Request types ─────────────────────────────────────────────────────────────

// ── Plugin Host API ───────────────────────────────────────────────────────────
//
// These types define the contract between the plugin host and plugin code.
// Official operation packages use them to register their declared operations
// and lifecycle contributions (Jobs, schedules, proposal executors) with the
// running server. Activation is deliberately synchronous: every registration
// completes before the host installs the API catch-all and starts background
// workers.
//
// Plugins must not import server internals directly. All access goes through
// PluginHostContext.

/**
 * Minimal database interface for plugin domain queries.
 * Satisfied by pg.Pool without the plugin depending on the pg package.
 */
export interface Queryable {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}

/**
 * Context passed to RainverPlugin.activate(). Only manifest-based operation
 * packages are activated: they register their declared operations through
 * `actions` and their Jobs, schedules and proposal executors through
 * `lifecycle`. There is no raw route, database or job-queue port. Plugins MUST
 * NOT import server internals (server/src/**) directly.
 */
export interface PluginHostContext {
  readonly lifecycle?:import("./pluginOperations.js").PluginLifecyclePort;
  readonly actions?: import("./pluginOperations.js").PluginActionPort;
  /** Stable plugin id matching OfficialPluginDescriptor.id. */
  readonly pluginId: string;
}

/** Returned by a plugin after it has synchronously registered all contributions. */
export interface PluginActivationResult {
  activated: true;
}

/** Schema migration bundled with a plugin package. Run only by the installer. */
export interface PluginMigration {
  id: string;
  sql: string;
}

/**
 * Contract every official plugin runtime implements.
 *
 * Bundled official plugins implement this interface and are compiled into
 * server/dist/official-plugins before the server loads them at startup.
 * Remote package download is not implemented.
 */
export interface RainverPlugin {
  readonly operationManifest?: import("./pluginOperations.js").PluginOperationManifest;
  /** Must match OfficialPluginDescriptor.id. */
  readonly id: string;
  /** Must match OfficialPluginDescriptor.version for built-in official plugins. */
  readonly version: string;
  /**
   * Plugin-owned schema migrations. These are never run during activate();
   * the installer/migration runner executes them before the plugin can be enabled.
   */
  readonly migrations?: readonly PluginMigration[];

  /**
   * Called once at server startup (after SERVER_MODULES are registered).
   * The plugin registers its operations and lifecycle contributions into ctx.
   * Must be idempotent and must not be async.
   */
  activate(ctx: PluginHostContext): PluginActivationResult;

  /**
   * Optional: called before server shutdown. Plugin should drain in-flight
   * work and release resources. Level 1 plugins may omit this.
   */
  deactivate?(ctx: PluginHostContext): Promise<void>;
}
