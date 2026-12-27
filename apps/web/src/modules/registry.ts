import {manifestModules} from './plugins/manifestCatalog'
import type { ComponentType, LazyExoticComponent } from 'react'
import { lazyPage } from '../core/lazyPage'
import { lazyPart } from '../core/lazyPart'

export type NavSection = 'capture' | 'knowledge' | 'agents' | 'dev'
export type AppGroup   = 'daily' | 'work' | 'knowledge' | 'agents' | 'system'
export type PerspectiveType = 'space-scoped' | 'personal' | 'neutral'

/**
 * Where an app entry originates.
 *
 * built_in       — included in the core bundle, always present.
 * official_plugin — an official optional module (developed by rainver maintainers,
 *                  installed/enabled via the official plugin control plane).
 *                  These entries are NOT capabilities. See OFFICIAL_OPTIONAL_MODULES.md.
 * installed      — not used. Do not load third-party plugins from this registry.
 * external       — not used. Do not add a remote tool as an app entry here.
 *
 * Core entries are `built_in`. Maintainer optional modules use `official_plugin`.
 */
export type AppSource = 'built_in' | 'official_plugin' | 'installed' | 'external'

export interface Module {
  // ── Identity ───────────────────────────────────────────────────────────────
  id: string
  label: string
  path: string
  icon: string          // lucide icon name (kebab-case); official-plugin secondary links use it
  description: string   // stored on the entry; navigation does not read it
  group: AppGroup       // stored on the entry; navigation does not read it
  section: NavSection   // stored on the entry; navigation does not read it

  /**
   * Official optional module plugin ID this entry belongs to.
   * Set for entries with source: 'official_plugin'.
   *
   * The frontend overlays enabled/visible state for these entries from
   * GET /api/v1/me/plugins/effective rather than from static registry values.
   * See useEffectivePlugins hook and OFFICIAL_OPTIONAL_MODULES.md.
   */
  pluginId?: string

  // ── Origin ────────────────────────────────────────────────────────────────
  /** Where this entry comes from. */
  source: AppSource

  // ── Runtime state ─────────────────────────────────────────────────────────
  /**
   * Official plugins appear on the Global Rail only when this is true.
   * Built-in rail items come from `core/navigation.tsx`, not from this flag.
   * Routes stay registered either way.
   *
   * For official_plugin entries the static value is the default; runtime state
   * is overlaid from GET /api/v1/me/plugins/effective by useEffectivePlugins.
   * The frontend is not the source of truth for enabled state.
   */
  enabled: boolean

  /**
   * Overlaid from the plugin control plane onto official plugins.
   * The Global Rail does not read it. Do not hide a route by this field alone.
   */
  visible: boolean

  /**
   * Stored on the entry. Navigation does not read it.
   * Do not add a "soon" badge from this field.
   */
  planned: boolean

  /** Navigation does not read it. */
  pinned?: boolean
  /** Navigation does not read it. */
  order?: number

  /** Navigation does not read it. */
  accent?: boolean

  // ── Router ────────────────────────────────────────────────────────────────
  /** When true, route is registered as `path/*` to allow nested <Routes>. */
  hasSubRoutes?: boolean
  /** Whether this route operates against personal aggregation, a concrete space, or no perspective. */
  perspectiveType: PerspectiveType
  /** Hide direct UI entry points unless the active Space role is owner/admin. Routes still guard themselves. */
  requiresSpaceAdmin?: boolean
  /** Hide direct UI entry points unless the current user is the instance admin. */
  requiresInstanceAdmin?: boolean
  /** `preload` starts the page's code when a reload or link opens its address (`core/loadFirstScreen.ts`). */
  component: LazyExoticComponent<ComponentType> & { preload?: () => Promise<unknown> }
}

const page = (load: () => Promise<{ default: ComponentType }>) => lazyPart(() => load().then(module => module.default))

/**
 * Central app + module registry.
 *
 * Every entry is a React Router route (`AuthenticatedApp.tsx`: path, component, hasSubRoutes).
 * Enabled official plugins also appear on the Global Rail (`Shell.tsx`).
 * Navigation tiers live in `core/navigation.tsx`. There is no home gallery.
 *
 * ── Extension boundary ──────────────────────────────────────────────────────
 * To add a new BUILT-IN app:
 *   1. Create src/modules/<id>/<PageName>.tsx
 *   2. Add an entry below with source: 'built_in'
 *   3. Route auto-registers in AuthenticatedApp.tsx
 *
 * To add an OFFICIAL OPTIONAL MODULE entry (bundled in repo, opt-in per space/user):
 *   1. Create the plugin frontend entry under plugins/official/<pluginId>/web/src/
 *   2. Declare its placements in operationManifest.ts and export matching views from web/src/operationViews.tsx
 *   3. manifestCatalog creates disabled, hidden navigation entries at build time
 *   4. useEffectivePlugins overlays runtime enabled/visible from the backend and PluginSlot injects host APIs
 *
 * Third-party plugin packages are not loaded here. Do not implement
 * third-party plugin loading in this registry.
 *
 * Skill packages are procedural content; pluginId controls optional product
 * modules and never denotes a Skill or callable Tool.
 *
 * ── State semantics ─────────────────────────────────────────────────────────
 *   enabled   = official plugin links in the account menu require this
 *   visible   = overlaid for official plugins; secondary links do not use it
 *   planned   = stored; navigation does not read it. Do not add a "soon" badge
 *   pinned    = stored; navigation does not read it
 * ───────────────────────────────────────────────────────────────────────────
 */
export const MODULE_REGISTRY: Module[] = [
  {
    id: 'connectors', label: 'Connectors', path: '/connectors',
    section: 'capture', group: 'system', icon: 'plug',
    description: 'Personal notification connectors',
    source: 'built_in', enabled: true, visible: true, planned: false, perspectiveType: 'personal',
    component: page(() => import('./connectors/ConnectorsPage')),
  },
  {
    id: 'calendar', label: 'Calendar', path: '/calendar',
    section: 'capture', group: 'daily', icon: 'calendar-days',
    description: 'View and manage events in a Personal or Household Space.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./calendar/CalendarPage')),
  },
  {
    id: 'agent-work', label: 'Conversations', path: '/agent-work',
    section: 'agents', group: 'work', icon: 'bot',
    description: 'Continue conversations and review Agent work across Spaces.',
    source: 'built_in', enabled: true, visible: true, planned: false,
    perspectiveType: 'personal',
    component: lazyPage('agent_work/AgentWorkPage.tsx', () => import('./agent_work/AgentWorkPage')),
  },

  // ── Official optional modules ──────────────────────────────────────────────
  // These entries have source: 'official_plugin'. Their enabled/visible values
  // are static defaults; runtime state is overlaid by useEffectivePlugins from
  // GET /api/v1/me/plugins/effective. The route stays registered. The plugin page
  // itself says it is off. Do not turn a disabled plugin route into a 404.
  // ── Daily ─────────────────────────────────────────────────────────────────
  {
    id: 'today', label: 'Today', path: '/today',
    section: 'capture', group: 'daily', icon: 'sun', accent: true,
    description: "This space's daily overview, active items, and suggested actions.",
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./today/TodayPage')),
  },
  {
    id: 'capture', label: 'Capture', path: '/capture',
    section: 'capture', group: 'daily', icon: 'plus',
    description: 'Quickly save thoughts, ideas, notes, and external content.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./capture/CapturePage')),
  },
  {
    id: 'activity', label: 'Inbox', path: '/activity',
    section: 'capture', group: 'daily', icon: 'inbox',
    description: 'Everything awaiting your attention: new briefings and records to review.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    hasSubRoutes: true,
    component: page(() => import('./activity/ActivityModule')),
  },
  {
    id: 'library', label: 'Reading', path: '/library',
    section: 'capture', group: 'daily', icon: 'library',
    description: 'Read, filter, and triage the articles, papers, and digests your sources bring in.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    hasSubRoutes: true,
    component: page(() => import('./library/LibraryModule')),
  },
  {
    id: 'daily_reports', label: 'Daily Report', path: '/daily-report',
    section: 'capture', group: 'daily', icon: 'calendar-check',
    description: 'Automatically generate a structured daily report from your captures. Experience and memory proposals require your review.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./daily_reports/DailyReportSettingsPage')),
  },
  {
    id: 'sessions', label: 'Sessions', path: '/sessions',
    section: 'capture', group: 'daily', icon: 'message-square',
    description: 'Manage and continue agent sessions and conversations.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./sessions/SessionsPage')),
  },
  {
    id: 'time', label: 'Time', path: '/time',
    section: 'capture', group: 'daily', icon: 'clock',
    description: 'Track time records and convert them into activity summaries.',
    source: 'built_in',
    enabled: true, visible: true, planned: true,
    perspectiveType: 'neutral',
    component: page(() => import('./time/TimePage')),
  },
  {
    id: 'source', label: 'Sources', path: '/sources',
    section: 'capture', group: 'daily', icon: 'rss',
    description: 'Manage information subscriptions: connections, scan schedules, and screening rules.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    hasSubRoutes: true,
    component: page(() => import('./sources/SourcesModule')),
  },

  // ── Work (task → outputs → review) ───────────────────────────────────
  {
    id: 'projects', label: 'Projects', path: '/projects',
    section: 'agents', group: 'work', icon: 'folder-kanban', accent: true,
    description: 'Goal and knowledge context. Organize objectives, artifacts, proposals, memory, and Project Folders.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    order: 5,
    hasSubRoutes: true,
    component: lazyPage('projects/ProjectsModule.tsx', () => import('./projects/ProjectsModule')),
  },
  {
    id: 'tasks', label: 'Tasks', path: '/tasks',
    section: 'agents', group: 'work', icon: 'list-todo',
    description: 'Plan work, follow its progress, and review its outputs.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    order: 10,
    hasSubRoutes: true,
    component: lazyPage('tasks/TasksModule.tsx', () => import('./tasks/TasksModule')),
  },
  {
    id: 'plans', label: 'Plans', path: '/plans',
    section: 'agents', group: 'work', icon: 'list-tree',
    description: 'Review Agent-generated Plans linked to source Tasks without a canvas.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    hasSubRoutes: true,
    component: page(() => import('./plans/PlansModule')),
  },
  {
    id: 'command_center', label: 'Command Center', path: '/command-center',
    section: 'agents', group: 'work', icon: 'server', accent: true,
    description: 'Pair machines, bind their providers, and manage what runs on them (ADR 0016).',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    order: 5,
    component: page(() => import('./command_center/CommandCenterModule')),
  },
  {
    // No navigation entry: these addresses only lead old links to the work they belong to.
    id: 'runs', label: 'Agent work', path: '/runs',
    section: 'agents', group: 'work', icon: 'cpu', accent: true,
    description: 'Opens the Task or conversation that a link to Agent work belongs to.',
    source: 'built_in',
    enabled: true, visible: false, planned: false,
    perspectiveType: 'space-scoped',
    order: 20,
    hasSubRoutes: true,
    component: page(() => import('./runs/RunsModule')),
  },
  {
    id: 'proposals', label: 'Review', path: '/proposals',
    section: 'knowledge', group: 'work', icon: 'check-circle',
    description: 'Review memory, knowledge, card, code, and system proposals.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    order: 30,
    hasSubRoutes: true,
    component: page(() => import('./memory/ProposalsModule')),
  },
  {
    id: 'artifacts', label: 'Artifacts', path: '/artifacts',
    section: 'agents', group: 'work', icon: 'package',
    description: 'Browse and export the outputs of your work.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    order: 40,
    hasSubRoutes: true,
    component: page(() => import('./artifacts/ArtifactsModule')),
  },
  {
    id: 'publications', label: 'Shared', path: '/publications',
    section: 'knowledge', group: 'work', icon: 'share-2',
    description: 'Review targeted snapshots shared with this space and manage publications from this space.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./publications/PublicationsPage')),
  },

  // ── Knowledge ─────────────────────────────────────────────────────────────
  {
    id: 'knowledge', label: 'Knowledge', path: '/knowledge',
    section: 'knowledge', group: 'knowledge', icon: 'book-open', accent: true,
    description: 'Working notes, canonical wiki knowledge, sources, and review material.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    hasSubRoutes: true,
    component: page(() => import('./knowledge/KnowledgeModule')),
  },
  {
    id: 'graph', label: 'Graph', path: '/graph',
    section: 'knowledge', group: 'knowledge', icon: 'network',
    description: 'Explore visible Knowledge relationships through the shared graph projection.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./graph/GraphPage')),
  },
  {
    id: 'cards', label: 'Cards', path: '/cards',
    section: 'knowledge', group: 'knowledge', icon: 'layers',
    description: 'Review and manage spaced-repetition flashcards.',
    source: 'built_in',
    enabled: false, visible: false, planned: true,
    perspectiveType: 'neutral',
    component: page(() => import('./cards/CardReviewPage')),
  },
  {
    id: 'memory', label: 'Memory', path: '/memory',
    section: 'knowledge', group: 'knowledge', icon: 'database',
    description: 'Review scoped memories, visibility, and long-term context.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    hasSubRoutes: true,
    component: page(() => import('./memory/MemoryModule')),
  },
  {
    id: 'ask_space', label: 'Ask Space', path: '/ask-space',
    section: 'knowledge', group: 'knowledge', icon: 'sparkles', accent: true,
    description: 'Ask one question and get a cited, gap-aware answer across Knowledge, Memory, and Project summaries.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./ask_space/AskSpacePage')),
  },
  {
    id: 'context_ops', label: 'Context Health', path: '/context-ops',
    section: 'knowledge', group: 'knowledge', icon: 'activity',
    description: 'Inspect retrieval health, diagnostics, maintenance, feedback, and memory provenance aggregates.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./context_ops/ContextOpsPage')),
  },

  // ── Agents (execution & infrastructure) ─────────────────────────────────────
  {
    id: 'instance_settings', label: 'Instance Settings', path: '/instance-settings',
    section: 'dev', group: 'system', icon: 'server-cog',
    description: 'Manage server-wide instance configuration.',
    source: 'built_in',
    enabled: true, visible: false, planned: false,
    perspectiveType: 'neutral',
    requiresInstanceAdmin: true,
    component: page(() => import('./instance_settings/InstanceSettingsPage')),
  },
  {
    id: 'job_queue', label: 'Job Queue', path: '/jobs',
    section: 'agents', group: 'agents', icon: 'list-checks',
    description: 'Inspect infrastructure jobs, retries, and worker status.',
    source: 'built_in',
    requiresInstanceAdmin: true,
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./job_queue/JobQueuePage')),
  },
  {
    id: 'evolution', label: 'Evolution', path: '/evolution',
    section: 'agents', group: 'agents', icon: 'git-branch',
    description: 'Review evolution targets, signals, runs, proposals, and validation metrics.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    hasSubRoutes: true,
    component: page(() => import('./evolution/EvolutionModule')),
  },
  {
    id: 'prompt_library', label: 'Prompt Library', path: '/prompts',
    section: 'dev', group: 'system', icon: 'scroll-text',
    description: 'Inspect prompt assets, versions, previews, evaluation evidence, and deployment state.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    requiresSpaceAdmin: true,
    component: page(() => import('./prompts/PromptLibraryPage')),
  },

  // ── Context ops ───────────────────────────────────────────────────────────
  {
    id: 'retrieval_settings', label: 'Retrieval Settings', path: '/retrieval-settings',
    section: 'dev', group: 'system', icon: 'search',
    description: 'Configure retrieval search mode, rewrite, rerank, cache, trace, and result defaults.',
    source: 'built_in',
    enabled: true, visible: false, planned: false,
    perspectiveType: 'space-scoped',
    requiresSpaceAdmin: true,
    component: page(() => import('./retrieval_settings/RetrievalSettingsPage')),
  },

  // ── Plugin management ─────────────────────────────────────────────────────
  {
    id: 'plugins', label: 'Optional Modules', path: '/plugins',
    section: 'dev', group: 'system', icon: 'puzzle',
    description: 'Manage official optional modules — enable or disable per-space features.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    requiresSpaceAdmin: true,
    component: page(() => import('./plugins/PluginsPage')),
  },

  // ── System ────────────────────────────────────────────────────────────────
  {
    id: 'settings', label: 'Settings', path: '/settings',
    section: 'dev', group: 'system', icon: 'settings', accent: true,
    description: 'Configure personal credentials, spaces, and preferences.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'neutral',
    component: page(() => import('./settings/SettingsPage')),
  },
  {
    id: 'space_settings', label: 'Space Settings', path: '/space-settings',
    section: 'dev', group: 'system', icon: 'settings',
    description: 'Manage members and space-level system settings.',
    source: 'built_in',
    enabled: true, visible: false, planned: false,
    perspectiveType: 'space-scoped',
    requiresSpaceAdmin: true,
    component: page(() => import('./space_settings/SpaceSettingsPage')),
  },
  {
    id: 'skills', label: 'Skills', path: '/skills',
    section: 'agents', group: 'agents', icon: 'zap',
    description: 'Import, review and bind shared Skills for conversation runtimes.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./skills/SkillsPage')),
  },
  {
    id: 'data_packs', label: 'Data Packs', path: '/data-packs',
    section: 'agents', group: 'agents', icon: 'database',
    description: 'Read Data Packs, their published versions, and Agent references.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./data_packs/DataPacksPage')),
  },
  {
    // One person's followed topics and what they collected, across every Space and Project they read.
    // Separate from Knowledge: reading here never writes the Knowledge base.
    id: 'information_center', label: 'Information', path: '/information',
    section: 'capture', group: 'daily', icon: 'radar',
    description: 'Followed topics and their collected material across all your Spaces.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'personal',
    component: page(() => import('./information_center/InformationCenterPage')),
  },
  {
    // One person's Agents across every Space; each entry opens in its own Space.
    id: 'my_agents', label: 'My agents', path: '/my-agents',
    section: 'agents', group: 'agents', icon: 'bot',
    description: 'Every agent you can use, across all your Spaces.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'personal',
    component: page(() => import('./agents/MyAgentsPage')),
  },
  {
    id: 'agents_mgmt', label: 'Agents', path: '/agents',
    section: 'agents', group: 'agents', icon: 'bot',
    description: 'Create agents and configure default model providers.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    hasSubRoutes: true,
    component: page(() => import('./agents/AgentsModule')),
  },
  {
    id: 'providers', label: 'Providers', path: '/providers',
    section: 'dev', group: 'system', icon: 'key',
    description: 'Configure API keys for LLM model providers.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./providers/ModelProvidersPage')),
  },
  {
    id: 'usage', label: 'Usage', path: '/usage',
    section: 'dev', group: 'system', icon: 'bar-chart-3',
    description: 'Inspect model token usage, accuracy, platform attribution, sessions, dimensions, and local CLI history imports.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./usage/UsagePage')),
  },
  {
    id: 'network_profiles', label: 'Network', path: '/network-profiles',
    section: 'dev', group: 'system', icon: 'globe',
    description: 'Configure direct and proxy routing profiles for providers and CLI runtimes.',
    source: 'built_in',
    enabled: true, visible: false, planned: false,
    perspectiveType: 'space-scoped',
    requiresSpaceAdmin: true,
    component: page(() => import('./network_profiles/NetworkProfilesPage')),
  },
  {
    id: 'automations', label: 'Automations', path: '/automations',
    section: 'agents', group: 'agents', icon: 'clock',
    description: 'Run agents, workflows, Knowledge maintenance scans, and Context Review Cycles manually or on a schedule.',
    source: 'built_in',
    enabled: true, visible: true, planned: false,
    perspectiveType: 'space-scoped',
    component: page(() => import('./automations/AutomationsPage')),
  },
  ...manifestModules,
]

interface EffectivePluginOverlay {
  enabled: boolean
  visible: boolean
}

type EffectivePluginOverlayMap = Record<string, EffectivePluginOverlay | undefined>

export function modulesWithEffectivePlugins(
  modules: readonly Module[],
  plugins: EffectivePluginOverlayMap,
): Module[] {
  return modules.map(module => {
    if (module.source !== 'official_plugin' || !module.pluginId) return module
    const state = plugins[module.pluginId]
    if (!state) return module
    return { ...module, enabled: state.enabled, visible: state.visible }
  })
}

/**
 * Find the registered module that owns a path (used for route metadata lookups).
 * Navigation tiers live in `src/core/navigation.tsx`; the home/space scope split lives in
 * `routeScopeForPath`. Path scope is home or space. Do not add a third
 * "perspective" classifier.
 */
export function moduleForPath(
  pathname: string,
  modules: readonly Module[] = MODULE_REGISTRY,
): Module | undefined {
  return modules.find(module => {
    if (pathname === module.path) return true
    return module.hasSubRoutes && pathname.startsWith(`${module.path}/`)
  })
}
