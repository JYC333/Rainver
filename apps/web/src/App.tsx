import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createBrowserRouter, createRoutesFromElements, RouterProvider, Outlet, Route, Navigate, useLocation } from 'react-router-dom'
import { SpaceProvider } from './contexts/SpaceContext'
import { AuthProvider } from './contexts/AuthContext'
import { ThemeProvider } from './contexts/ThemeContext'
import { UpdateNotAppliedNotice } from './core/UpdateNotAppliedNotice'
import { ReleaseNotice, ReleaseProvider } from './core/ReleaseNotice'
import ErrorBoundary from './core/ErrorBoundary'
import { PageLoader } from './core/SuspensePage'
import LoginPage from './pages/LoginPage'
import AcceptInvitationPage from './pages/AcceptInvitationPage'
import RegistrationPage from './pages/RegistrationPage'
import ResetPasswordPage from './pages/ResetPasswordPage'
import { useAuth } from './contexts/AuthContext'
import { AuthenticatedApp } from './core/loadAuthenticatedApp'
import { NotesDeviceProvider, useNotesDevice } from './modules/knowledge/offline/NotesDeviceProvider'
import { matchesOfflineNotesPath } from './modules/knowledge/offline/device'
import { useAppTranslation } from './i18n'
import { Button } from './components/ui/button'

const OfflineNotesWorkbench = lazy(() => import('./modules/knowledge/NotesWorkbench').then(module => ({ default: module.OfflineNotesWorkbench })))

function SessionRecovery() {
  const { t } = useAppTranslation()
  const { reloadUser } = useAuth()
  // The browser's modal layer also blocks menus and dialogs portalled
  // outside the workspace, without tearing down mounted editors.
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  return (
    <dialog ref={dialog} onCancel={event => event.preventDefault()} aria-labelledby="session-recovery-title"
      className="m-auto bg-canvas p-6 text-center text-foreground backdrop:bg-canvas" data-session-recovery="">
      <div className="max-w-sm space-y-4">
        <h1 id="session-recovery-title" className="text-lg font-semibold">{t('login.check_unavailable')}</h1>
        <p role="status" className="text-sm text-muted-foreground">{t('login.check_retrying')}</p>
        <Button variant="outline" onClick={() => void reloadUser()}>{t('login.retry_now')}</Button>
      </div>
    </dialog>
  )
}

/**
 * Whether a page load that found someone signed in still waits for the signed-in
 * app. It shows the loader without `<Suspense>`: after a fallback of its own,
 * React would hold the app back for up to 300 ms even when every file is cached.
 * After a sign-in the app suspends instead, so the sign-in page stays meanwhile.
 */
function useAppStillLoading(isLoading: boolean, signedIn: boolean): boolean {
  const [waits, setWaits] = useState(isLoading)
  useEffect(() => {
    if (!waits || !signedIn) return
    let live = true
    const settled = () => { if (live) setWaits(false) }
    // A failure is the route's to report: it asks again when it renders.
    AuthenticatedApp.preload().then(settled, settled)
    return () => { live = false }
  }, [waits, signedIn])
  return waits && signedIn
}

function RequireAuth({ children }: { children: React.ReactNode }) {
  const { currentUser, isLoading, sessionUnavailable } = useAuth()
  const location = useLocation()
  const offline = useNotesDevice()

  const appStillLoading = useAppStillLoading(isLoading, currentUser !== null)

  if (isLoading || appStillLoading) return <PageLoader />

  // Keep mounted editors intact during an inconclusive check. Their
  // local edits belong to this account only. A confirmed logout discards it.
  if (currentUser) return <>
    <div key={currentUser.id} className={sessionUnavailable ? 'hidden' : 'contents'} inert={sessionUnavailable}>{children}</div>
    {sessionUnavailable && <SessionRecovery />}
  </>
  const fallback = sessionUnavailable ? <SessionRecovery /> : <Navigate to="/login" state={{ from: location }} replace />

  const device = offline?.device
  if (device?.ready && !device.revoking) {
    if (matchesOfflineNotesPath(location.pathname, device.space) || location.pathname === '/') {
      if (offline?.assetsReady === undefined) return <PageLoader />
      if (!offline.assetsReady) return fallback
    }
    if (!offline?.online && location.pathname === '/') {
      return <Navigate to={'/spaces/' + device.space + '/knowledge/notes'} replace />
    }
    if (matchesOfflineNotesPath(location.pathname, device.space)) {
      return <ErrorBoundary><Suspense fallback={<PageLoader />}><OfflineNotesWorkbench key={device.instance} /></Suspense></ErrorBoundary>
    }
  }
  return fallback
}

// One boundary that is already on screen: signing in navigates in a
// transition, so the sign-in page stays until the signed-in chunk is ready
// instead of committing a second loading fallback (and React's reveal delay)
// before the destination page's own.
function SpaceRoutes() {
  return (
    <SpaceProvider>
      <Suspense fallback={<PageLoader />}>
        <Outlet />
      </Suspense>
    </SpaceProvider>
  )
}

function PublicRoutes() {
  return <><ReleaseNotice publicPage /><Outlet /></>
}

const routes = createRoutesFromElements(
  <Route element={<SpaceRoutes />}>
    {/* Public routes stay outside the Shell. */}
    <Route element={<PublicRoutes />}>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegistrationPage />} />
      <Route path="/invitations/claim" element={<AcceptInvitationPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
    </Route>

    {/* AuthenticatedApp matches the rest with its own descendant routes. */}
    <Route path="*" element={<RequireAuth><ErrorBoundary><AuthenticatedApp /></ErrorBoundary></RequireAuth>} />
  </Route>,
)

let browserRouter: ReturnType<typeof createBrowserRouter> | undefined

export default function App() {
  const router = browserRouter ??= createBrowserRouter(routes, { future: { v7_relativeSplatPath: true } })
  return (
    <ThemeProvider>
      <AuthProvider>
        <NotesDeviceProvider>
          <ReleaseProvider>
            <RouterProvider router={router} future={{ v7_startTransition: true }} />
            <UpdateNotAppliedNotice />
          </ReleaseProvider>
        </NotesDeviceProvider>
      </AuthProvider>
    </ThemeProvider>
  )
}
