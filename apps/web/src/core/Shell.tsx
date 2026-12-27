import { VoiceContinuationProvider } from '../modules/conversation/VoiceContinuation'
import { useCallback, useRef, useState, useEffect, type ReactNode } from 'react'
import { usePeriodicRefresh } from '../hooks/usePeriodicRefresh'
import { Link, Outlet, useLocation } from 'react-router-dom'
import { ChevronLeft, Sun, Moon, Menu, Puzzle, BookOpen, Landmark } from 'lucide-react'
import { Toaster } from 'sonner'
import { useAuth } from '../contexts/AuthContext'
import { useTheme } from '../contexts/ThemeContext'
import { useSpace } from '../contexts/SpaceContext'
import { SpaceSwitcher } from '../components/SpaceSwitcher'
import { AccountMenu } from '../components/shell/AccountMenu'
import { GlobalRail } from '../components/shell/GlobalRail'
import { SceneSidebar, SceneTabs } from '../components/shell/SceneSidebar'
import { SettingsNavigation } from '../components/shell/SettingsNavigation'
import { MobileTabBar } from '../components/shell/MobileTabBar'
import { FloatingQuickCapture } from '../components/FloatingQuickCapture'
import { ProjectCaptureTargetProvider } from '../contexts/CaptureContext'
import { sceneForPath, spacePath, stripSpacePrefix, type RailItem } from './navigation'
import { offeredIn, type NavigationScope } from './navigationScope'
import { shellSpaceFilter } from './navigationScope'
import { BrowsingSpace, useBrowsingSpace } from './browsingSpace'
import { useNarrowViewport } from '../modules/agent_work/useNarrowViewport'
import { ReleaseNotice } from './ReleaseNotice'
import { ShellFrame } from './ShellFrame'
import { MODULE_REGISTRY, moduleForPath, type Module } from '../modules/registry'
import { useEffectiveModules, useModulesBySpace } from '../modules/plugins/useEffectivePlugins'
import { allSpacesApi, ApiRequestError, proposalsApi } from '../api/client'
import { REVIEW_ATTENTION_CHANGED_EVENT } from './reviewAttention'
import { AgentAttentionProvider, useAttentionMembership } from '../modules/agent_work/AgentAttentionProvider'
import { useAppTranslation } from '../i18n'
import { useIPhonePwaViewport } from './useIPhonePwaViewport'
import { isInsideProject, ProjectHeaderSlotProvider } from './projectHeaderSlot'
import { joinProjectUpdates } from '../lib/projectUpdates'
import { cn } from '../lib/utils'

import { SidecarTransfer } from '../modules/conversation/SidecarTransfer'
import { AssistantDock } from '../modules/personal_assistant/AssistantDock'
import { AssistantLauncher } from '../modules/personal_assistant/AssistantLauncher'

const RAIL_KEY = 'rainver:rail-expanded'
const SCENE_COLLAPSE_KEY = 'rainver:scene-collapsed'

function readBool(key: string, fallback: boolean): boolean {
  try { const v = localStorage.getItem(key); return v === null ? fallback : v === 'true' } catch { return fallback }
}
function readMap(key: string): Record<string, boolean> {
  try { const v = JSON.parse(localStorage.getItem(key) ?? '{}'); return typeof v === 'object' && v ? v : {} } catch { return {} }
}

/* ── Theme toggle ──────────────────────────────────────────────────────────── */
function ThemeToggle() {
  const { theme, toggleTheme } = useTheme()
  const { t } = useAppTranslation()
  return (
    <button
      onClick={toggleTheme}
      className="flex items-center justify-center w-8 h-8 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
      title={theme === 'dark' ? t('shell.switch_to_light') : t('shell.switch_to_dark')}
    >
      {theme === 'dark' ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
    </button>
  )
}

/* ── Scene header (title + collapsed-sidebar expand handle + space context) ─── */
function SceneHeader({
  title, spaceSwitcher, account, sidebarCollapsed, hasSidebar, onExpandSidebar, project,
}: {
  title: string
  spaceSwitcher: ReactNode
  account: ReactNode
  sidebarCollapsed: boolean
  hasSidebar: boolean
  onExpandSidebar: () => void
  /** Inside a Project: where the Project puts its name, and the way back until it has. */
  project?: { slotRef: (element: HTMLElement | null) => void; backTo: string }
}) {
  const { t } = useAppTranslation()
  return (
    <header
      className={cn('shrink-0 flex items-center gap-2 h-14 px-3 md:h-16 md:px-5 border-b border-border bg-card', project && 'max-md:px-1 md:border-b-0')}
    >
      {project ? <>
        <div ref={project.slotRef} data-project-header-slot className="flex min-w-0 flex-1 items-center gap-2 empty:hidden max-md:gap-0.5 [&:not(:empty)+*]:hidden" />
        <Link to={project.backTo} className="flex min-h-[44px] min-w-0 flex-1 items-center gap-1 rounded-md px-2 text-[15px] font-semibold hover:text-muted-foreground">
          <ChevronLeft className="size-4 shrink-0" aria-hidden />{t('project_ui.nav.projects')}
        </Link>
      </> : hasSidebar && sidebarCollapsed ? (
        <button
          type="button"
          onClick={onExpandSidebar}
          className="hidden min-w-0 md:flex items-center gap-2 h-8 px-2.5 rounded-md border border-border text-[13px] font-semibold text-foreground hover:bg-accent transition-colors"
          title={t('shell.show_sidebar')}
          aria-label={t('shell.show_sidebar')}
        >
          <Menu className="size-4 shrink-0" /> <span className="truncate">{title}</span>
        </button>
      ) : (
        <h1 className="min-w-0 text-[15px] font-semibold tracking-tight text-foreground truncate">{title}</h1>
      )}

      {!project && <div className="flex-1" />}
      {spaceSwitcher}
      {/* Theme and account are one step back on a phone inside a Project. */}
      <div className={cn('flex shrink-0 items-center gap-1.5', project && 'max-md:hidden')}>
        <ThemeToggle />
        {account}
      </div>
    </header>
  )
}

/* ── Shell ─────────────────────────────────────────────────────────────────── */
export default function Shell() {
  const { currentUser } = useAuth()
  return <ShellFrame>{currentUser ? <AgentAttentionProvider userId={currentUser.id}><VoiceContinuationProvider key={currentUser.id}><ShellContent /></VoiceContinuationProvider></AgentAttentionProvider> : <ShellContent />}</ShellFrame>
}
function ShellContent() {
  useIPhonePwaViewport()
  const { t } = useAppTranslation()
  const { theme } = useTheme()
  const { currentUser } = useAuth()
  const { activeSpaceId, spaces, spacesLoading, spacesError } = useSpace()
  useAttentionMembership(spaces, !spacesLoading && spacesError !== 'failed')
  const location = useLocation()
  const narrow = useNarrowViewport()
  const filterId = shellSpaceFilter(location.pathname, location.search)
  const browsing = useBrowsingSpace(currentUser?.id ?? '', activeSpaceId)
  // Even an all-Spaces origin cannot make an unavailable object's route valid.
  const missingOwner = activeSpaceId !== null && !spaces.some(space => space.id === activeSpaceId)
    && !spacesLoading && spacesError !== 'failed'
  const namedSpaceId = missingOwner ? activeSpaceId : browsing
  const allSpaces = namedSpaceId === null
  const selectedSpace = spaces.find(space => space.id === namedSpaceId)
  // A Space in the address the person is not in: said so, never replaced by another. A page of a
  // Space opens before the memberships answer (its own reads decide); a filter waits for them.
  const unavailableSpace = namedSpaceId !== null && !selectedSpace &&
    (filterId !== null || (!spacesLoading && spacesError !== 'failed'))
  const navigation: NavigationScope = { space: selectedSpace, spaces, allSpaces: namedSpaceId === null, unavailableSpace }
  const { modules: effectiveModules } = useEffectiveModules(selectedSpace?.id ?? null)
  const modulesBySpace = useModulesBySpace(navigation.allSpaces ? spaces.map(space => space.id) : [])
  const logicalPath = stripSpacePrefix(location.pathname).replace(/\/+$/, '') || '/'
  const scene = sceneForPath(location.pathname)
  const isHome = logicalPath === '/home' || logicalPath === '/'
  const insideProject = isInsideProject(logicalPath)
  const [projectSlot, setProjectSlot] = useState<HTMLElement | null>(null)
  const [railExpanded, setRailExpanded] = useState(() => readBool(RAIL_KEY, false))
  const [collapsedScenes, setCollapsedScenes] = useState<Record<string, boolean>>(() => readMap(SCENE_COLLAPSE_KEY))
  // The review badge counts what the page is about: every Space's pending reviews over all
  // Spaces, one Space's inside it. An answer for another scope or person is never shown.
  const reviewScope = unavailableSpace || (namedSpaceId && !selectedSpace) ? null : namedSpaceId ?? 'all'
  const memberships = navigation.allSpaces ? spaces.map(space => space.id).join() : ''
  const userId = currentUser?.id
  const reviewKey = userId && reviewScope ? JSON.stringify([userId, reviewScope, memberships]) : null
  const [review, setReview] = useState<{ key: string; count: number; partial?: boolean }>()
  const currentReview = review && review.key === reviewKey ? review : undefined
  const pendingReviewCount = currentReview?.count ?? 0
  const pendingReviewPartial = currentReview?.partial ?? false

  const latestReview = useRef(0)
  const readReview = useCallback(async (signal: AbortSignal) => {
    if (!reviewKey || !reviewScope) return
    const request = ++latestReview.current
    const current = () => !signal.aborted && request === latestReview.current
    try {
      if (reviewScope === 'all') {
        const page = await allSpacesApi.list('proposals', { status: 'pending', limit: 1 }, { signal })
        // A Space that could not be read may have more: the count is only "at least", and an earlier exact
        // one is not kept as if it still held. The next refresh asks again.
        const partial = page.total === null || page.spaces.some(space => space.status === 'failed')
        if (current()) setReview({ key: reviewKey, count: page.total ?? 0, partial })
        return
      }
      const page = await proposalsApi.list({ status: 'pending', limit: 1 }, { spaceId: reviewScope, signal })
      if (current()) setReview({ key: reviewKey, count: page.total })
    } catch (error) {
      if (!current()) return
      // Refused: nothing is shown. Any other failure leaves the number unknown, never the earlier one.
      setReview(error instanceof ApiRequestError && [401, 403, 404].includes(error.status) ? undefined
        : { key: reviewKey, count: 0, partial: true })
    }
  }, [reviewKey, reviewScope])
  useEffect(() => {
    if (!reviewKey) {
      setReview(undefined)
      return
    }
    const controller = new AbortController()
    const refresh = () => { void readReview(controller.signal) }
    refresh()
    window.addEventListener(REVIEW_ATTENTION_CHANGED_EVENT, refresh)
    return () => {
      controller.abort()
      window.removeEventListener(REVIEW_ATTENTION_CHANGED_EVENT, refresh)
    }
  }, [readReview, reviewKey])
  usePeriodicRefresh(readReview, 30_000, Boolean(reviewKey))
  useEffect(() => { if (userId) joinProjectUpdates() }, [userId])

  useEffect(() => { try { localStorage.setItem(RAIL_KEY, String(railExpanded)) } catch { /* ignore */ } }, [railExpanded])
  useEffect(() => { try { localStorage.setItem(SCENE_COLLAPSE_KEY, JSON.stringify(collapsedScenes)) } catch { /* ignore */ } }, [collapsedScenes])

  const sceneCollapsed = scene ? (collapsedScenes[scene.id] ?? false) : false
  const showSidebar = Boolean(scene) && !sceneCollapsed
  const module = moduleForPath(logicalPath, effectiveModules)
  const title = logicalPath === '/settings/shortcuts' ? t('settings.shortcuts.title')
    : logicalPath === '/settings/storage' ? t('file_storage.title')
    : logicalPath === '/settings/security' ? t('settings.account_security')
    : /^\/automations(?:\/|$)/.test(logicalPath) ? t('nav.automations')
    : scene ? t(`nav.${scene.id}`, { defaultValue: t(`modules.${scene.id}`, { defaultValue: scene.title }) })
    : isHome ? t('nav.home')
    : logicalPath === '/choose-space' ? t('space.select')
    : module ? t(`modules.${module.id}`, { defaultValue: module.label }) : 'rainver'
  const features: RailItem[] = MODULE_REGISTRY
    .filter(m => m.source === 'official_plugin')
    .filter(m => !m.requiresInstanceAdmin || currentUser?.is_instance_admin)
    .flatMap(m => {
      const enabledFor = (modules: Module[] | undefined) => modules?.some(item => item.id === m.id && item.enabled) ?? false
      const item: RailItem = {
        id: m.id, label: t(`modules.${m.id}`, { defaultValue: m.label }), to: m.path,
        icon: m.icon === 'book' ? BookOpen : m.icon === 'landmark' ? Landmark : Puzzle,
        scope: m.perspectiveType === 'space-scoped' ? 'space' : 'home',
        requiresSpaceAdmin: m.requiresSpaceAdmin,
        supportsSpace: space => enabledFor(navigation.allSpaces ? modulesBySpace.get(space.id) : effectiveModules),
      }
      const offered = item.scope === 'space' ? (navigation.allSpaces ? spaces : selectedSpace ? [selectedSpace] : []).some(space => offeredIn(item, space))
        : m.perspectiveType === 'personal' && (enabledFor(effectiveModules) || [...modulesBySpace.values()].some(enabledFor))
      return offered ? [item] : []
    })
  const account = <AccountMenu {...navigation} desktop={!narrow} features={features} />

  function setSceneCollapsed(collapsed: boolean) {
    if (!scene) return
    setCollapsedScenes(prev => ({ ...prev, [scene.id]: collapsed }))
  }

  return (
    // The capture composer is mounted once here, so one gesture serves every
    // page. What it may offer as a destination is declared from below: the
    // Project shell names the Project, an Area names the object it is about.
    <ProjectCaptureTargetProvider>
    <AssistantDock key={currentUser?.id}>
    <div className="app-safe-shell fixed inset-0 flex overflow-hidden overscroll-none bg-canvas text-foreground">
      {/* data-shell-chrome: what the Reader's focus mode hides (see index.css). */}
      <div data-shell-chrome data-app-chrome className="contents">
      <GlobalRail
        expanded={railExpanded}
        onToggle={() => setRailExpanded(v => !v)}
        {...navigation}
        pendingReviewCount={pendingReviewCount}
        pendingReviewPartial={pendingReviewPartial}
        account={!narrow ? account : undefined}
      />

      {showSidebar && scene && (
        <SceneSidebar
          scene={scene}
          onCollapse={() => setSceneCollapsed(true)}
          scope={navigation}
        />
      )}
      </div>

      <div className="shell-workspace flex-1 flex flex-col min-h-0 min-w-0 bg-background">
        <div data-shell-chrome data-app-chrome className="contents">
        <SceneHeader
          title={title}
          spaceSwitcher={
            <SpaceSwitcher spaces={spaces} current={selectedSpace} compactOnPhone={insideProject} allSpaces={allSpaces} unavailable={unavailableSpace} />
          }
          account={narrow ? account : undefined}
          hasSidebar={Boolean(scene)}
          sidebarCollapsed={sceneCollapsed}
          onExpandSidebar={() => setSceneCollapsed(false)}
          project={insideProject ? { slotRef: setProjectSlot, backTo: spacePath(namedSpaceId, '/projects') } : undefined}
        />

        {scene && <SceneTabs scene={scene} scope={navigation} />}
        </div>

        <ReleaseNotice />
        <main data-scroll-root className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain">
          <SettingsNavigation />
          {unavailableSpace ? (
            <p className="p-6 text-sm text-muted-foreground" role={spacesLoading ? 'status' : 'alert'}>
              {t(spacesLoading ? 'space.filter_loading' : 'space.filter_unavailable')}
            </p>
          ) : <BrowsingSpace.Provider value={namedSpaceId}>
            <SidecarTransfer><ProjectHeaderSlotProvider value={projectSlot}><Outlet /></ProjectHeaderSlotProvider></SidecarTransfer>
          </BrowsingSpace.Provider>}
        </main>

        {/* Inside a Project the phone gives this row to the work; leaving the Project brings it back. */}
        <div data-shell-chrome data-app-chrome className={insideProject ? 'hidden' : 'contents'}><MobileTabBar key={userId} userId={userId} {...navigation} pendingReviewCount={pendingReviewCount} pendingReviewPartial={pendingReviewPartial} /></div>
      </div>

      <div data-shell-chrome data-app-chrome className="contents"><FloatingQuickCapture />{currentUser && <AssistantLauncher key={currentUser.id} />}</div>

      <Toaster
        theme={theme}
        position="bottom-right"
        offset={{ bottom: 'var(--shell-toast-bottom)' }}
        mobileOffset={{ bottom: 'var(--shell-toast-bottom)' }}
        toastOptions={{
          style: {
            background: 'var(--card)',
            border: '1px solid var(--border)',
            color: 'var(--foreground)',
          },
        }}
      />
    </div>
    </AssistantDock>
    </ProjectCaptureTargetProvider>
  )
}
