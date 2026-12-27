import { lazy } from 'react'
import type { ReactNode } from 'react'
import { Navigate, Route, Routes, useLocation } from 'react-router-dom'
import { TooltipProvider } from './components/ui/tooltip'
import Shell from './core/Shell'
import { SuspensePage } from './core/SuspensePage'
import { MODULE_REGISTRY, type Module } from './modules/registry'
import SecurityPage from './pages/SecurityPage'
import GmailCallbackLanding from './modules/sources/gmail/GmailCallbackLanding'
import { RequireInstanceAdmin, RequireSpaceAdmin } from './core/RequireRole'
import { useSpace } from './contexts/SpaceContext'
import { isAllSpacesPath, isSpaceOnlyPath, spaceOnlyHref } from './core/spacePath'
import { standaloneOperationPlugins } from './modules/plugins/manifestCatalog'
import { StandaloneProjects, StandaloneWorkspace } from './modules/plugins/lazyPluginPages'
import { loadFirstScreen } from './core/loadFirstScreen'
import { lazyPage } from './core/lazyPage'

// Everything behind sign-in. App.tsx loads this chunk only for a signed-in
// person, so the sign-in screen and the offline shell do not download or
// precache the Shell, the module registry, plugin manifests or their strings.

// As soon as this chunk runs, while the dictionary may still be on its way.
// Started from the boot chunk instead, the build could no longer assume the
// Shell is loaded and split what both use into dozens of files.
export const firstScreen = loadFirstScreen(window.location.pathname)

const KeyboardShortcutsPage = lazy(() => import('./modules/settings/KeyboardShortcutsPage'))
const StoragePage = lazy(() => import('./modules/settings/StoragePage'))
const LegacyMyNotesRedirect = lazy(() => import('./modules/knowledge/NotesWorkbench').then(m => ({ default: m.LegacyMyNotesRedirect })))
const ChooseSpacePage = lazy(() => import('./core/ChooseSpacePage'))
const HomePage = lazyPage('home/HomePage.tsx', () => import('./modules/home/HomePage'))

/** A registered module rendered as a route element. */
function moduleRoute({ path, component: Page, hasSubRoutes, requiresSpaceAdmin, requiresInstanceAdmin }: Module) {
  const routePath = hasSubRoutes ? path.replace(/^\//, '') + '/*' : path.replace(/^\//, '')
  let page = <SuspensePage><Page /></SuspensePage>
  if (requiresInstanceAdmin) page = <RequireInstanceAdmin>{page}</RequireInstanceAdmin>
  else if (requiresSpaceAdmin) page = <RequireSpaceAdmin>{page}</RequireSpaceAdmin>
  return (
    <Route
      key={path}
      path={routePath}
      element={page}
    />
  )
}

// Space-scoped modules live under /spaces/:spaceId/…; neutral system surfaces stay top-level.
const SPACE_MODULES = MODULE_REGISTRY.filter(m => m.perspectiveType === 'space-scoped')
const TOP_LEVEL_MODULES = MODULE_REGISTRY.filter(m => m.perspectiveType !== 'space-scoped')

// Lists that also exist over all Spaces: the same page, mounted without a Space (`isAllSpacesPath`).
const ALL_SPACES_MODULES = SPACE_MODULES.filter(m => isAllSpacesPath(m.path))
// Notes keep their open editors while the address moves between all Spaces and a note's own: Knowledge is one route
// element at one depth for both, so moving between them never remounts it.
const SHARED_MODULE_ID = 'knowledge'

/** An object's own address always names its Space; without one it is not guessed. */
function AllSpacesOnly({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  return pathname.startsWith('/spaces/') || isAllSpacesPath(pathname) ? <>{children}</> : <Navigate to="/home" replace />
}

/** An address without a Space: a page every Space has its own of asks which; anything else is not guessed. */
function OutsideASpace() {
  const { spaces, spacesLoading } = useSpace()
  const { pathname, search } = useLocation()
  if (!isSpaceOnlyPath(pathname)) return <Navigate to="/home" replace />
  return spacesLoading ? null : <Navigate to={spaceOnlyHref(spaces, pathname + search)} replace />
}

export default function AuthenticatedApp() {
  return (
    <TooltipProvider delayDuration={400}>
      <Routes>
        {/* A package's standalone entry: the same Project views and gates in a frame without the Shell. */}
        {standaloneOperationPlugins.flatMap(({ pluginId, path }) => [
          <Route key={`${pluginId}:projects`} path={path} element={<SuspensePage><StandaloneProjects pluginId={pluginId} /></SuspensePage>} />,
          <Route key={`${pluginId}:workspace`} path={`spaces/:spaceId/${path}/projects/:projectId/*`} element={<SuspensePage><StandaloneWorkspace pluginId={pluginId} /></SuspensePage>} />,
        ])}
        <Route element={<Shell />}>
          <Route index element={<Navigate to="/home" replace />} />
          <Route path="home" element={<SuspensePage><HomePage /></SuspensePage>} />

          {TOP_LEVEL_MODULES.map(moduleRoute)}
          <Route path="choose-space" element={<SuspensePage><ChooseSpacePage /></SuspensePage>} />
          {ALL_SPACES_MODULES.flatMap(m => {
            const route = moduleRoute(m)
            const element = <AllSpacesOnly>{route.props.element}</AllSpacesOnly>
            return [
              <Route key={`all:${m.path}`} path={route.props.path} element={element} />,
              ...(m.id === SHARED_MODULE_ID ? [<Route key={`space:${m.path}`} path={`spaces/:spaceId/${route.props.path}`} element={element} />] : []),
            ]
          })}
          <Route path="my-notes" element={<SuspensePage><LegacyMyNotesRedirect /></SuspensePage>} />
          <Route path="settings/shortcuts" element={<SuspensePage><KeyboardShortcutsPage /></SuspensePage>} />
          <Route path="settings/storage" element={<SuspensePage><StoragePage /></SuspensePage>} />
          <Route path="settings/security" element={<SecurityPage />} />
          {/* Return links generated before Gmail moved to Connectors. */}
          <Route path="sources" element={<GmailCallbackLanding />} />

          <Route path="spaces/:spaceId">
            {/* ADR 0016 D11: the control center is the default home for a Space. */}
            <Route index element={<Navigate to="command-center" replace />} />
            {SPACE_MODULES.filter(m => m.id !== SHARED_MODULE_ID).map(moduleRoute)}
          </Route>

          <Route path="*" element={<OutsideASpace />} />
        </Route>
      </Routes>
    </TooltipProvider>
  )
}
