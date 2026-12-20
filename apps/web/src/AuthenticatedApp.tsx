import { lazy } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import { TooltipProvider } from './components/ui/tooltip'
import Shell from './core/Shell'
import { SuspensePage } from './core/SuspensePage'
import { MODULE_REGISTRY, type Module } from './modules/registry'
import SecurityPage from './pages/SecurityPage'
import GmailCallbackLanding from './modules/sources/gmail/GmailCallbackLanding'
import { RequireInstanceAdmin, RequireSpaceAdmin } from './core/RequireRole'
import { standaloneOperationPlugins } from './modules/plugins/manifestCatalog'

// Everything behind sign-in. App.tsx loads this chunk only for a signed-in
// person, so the sign-in screen and the offline shell do not download or
// precache the Shell, the module registry, plugin manifests or their strings.

const KeyboardShortcutsPage = lazy(() => import('./modules/settings/KeyboardShortcutsPage'))
const NotesWorkbench = lazy(() => import('./modules/knowledge/NotesWorkbench'))
const LegacyMyNotesRedirect = lazy(() => import('./modules/knowledge/NotesWorkbench').then(m => ({ default: m.LegacyMyNotesRedirect })))
const HomePage = lazy(() => import('./modules/home/HomePage'))
const StandaloneProjects = lazy(() => import('./modules/plugins/PluginStandaloneEntry').then(m => ({ default: m.StandaloneProjects })))
const StandaloneWorkspace = lazy(() => import('./modules/plugins/PluginStandaloneEntry').then(m => ({ default: m.StandaloneWorkspace })))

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
          <Route path="my-notes" element={<SuspensePage><LegacyMyNotesRedirect /></SuspensePage>} />
          <Route path="knowledge/notes" element={<SuspensePage><NotesWorkbench /></SuspensePage>} />
          <Route path="settings/shortcuts" element={<SuspensePage><KeyboardShortcutsPage /></SuspensePage>} />
          <Route path="settings/security" element={<SecurityPage />} />
          {/* Return links generated before Gmail moved to Connectors. */}
          <Route path="sources" element={<GmailCallbackLanding />} />

          <Route path="spaces/:spaceId">
            {/* ADR 0016 D11: the control center is the default home for a Space. */}
            <Route index element={<Navigate to="command-center" replace />} />
            {SPACE_MODULES.map(moduleRoute)}
            {/* Evolution of a named Space: a workflow saved from that Space's work opens there. */}
            {TOP_LEVEL_MODULES.filter(m => m.id === 'evolution').map(moduleRoute)}
          </Route>

          <Route path="*" element={<Navigate to="/home" replace />} />
        </Route>
      </Routes>
    </TooltipProvider>
  )
}
