import { createContext, useContext, useState, useEffect, useCallback, useRef, type ReactNode } from 'react'
import { authApi } from '../api/client'
import { ACCOUNT_SWITCHED_EVENT, ApiRequestError, SESSION_CHECK_EVENT, currentAccountHandle, endAccountStreams, SIGNED_OUT_ACCOUNT_HANDLE, setAccountHandle } from '../api/transport'
import {
  announceLogout, API_KEY_STORAGE, becameAnotherAccountHere, beginPendingLogout, clearAuthenticatedBrowserState,
  clearTabResidue, finishPendingLogout, hasPendingLogout, registerInMemoryResidue, rememberAccountAddOrigin, sessionEpoch,
  takeAccountAddOrigin, takeSignInPending, watchCrossTabAccountChange, watchCrossTabLogout, watchCrossTabSignedOut,
} from '../lib/sessionResidue'
import type { CurrentUser } from '../types/api'
import { deviceFor, selectDevice } from '../modules/knowledge/offline/device'

interface AuthContextValue {
  currentUser: CurrentUser | null
  isLoading: boolean
  sessionUnavailable: boolean
  logout: () => Promise<void>
  reloadUser: () => Promise<void>
  /** Makes another of this browser's accounts active for every tab, then reloads. */
  switchAccount: (userId: string) => Promise<void>
  /** Signs in to an existing account beside the current one, then reloads as it. Throws, changing nothing, on refusal. */
  addPasswordAccount: (body: { email: string; password: string; rememberMe: boolean }) => Promise<void>
  /** Leaves for Google to add an account; returns here, as before, if it is cancelled or fails. */
  addGoogleAccount: () => Promise<void>
  /** This load came back from adding an account with Google, and the browser is still who it was. */
  accountAddReturned: boolean
  acknowledgeAccountAdd: () => void
}

/**
 * The browser now acts as another account. Every tab reloads rather than
 * keep rendering, streaming or writing as the person it was loaded for.
 *
 * The account handle is never cleared on the way out. Until the page is gone
 * every request it still makes — a `keepalive` write on `pagehide`, or
 * anything after the person cancelled the unload — names the old account and
 * is refused, never run as the new one. Each tab drops its own residue and
 * ends its streams first. The tab that switched also clears the shared
 * storage, before telling the others, so a tab that reloads on its message
 * never reads the previous person's state nor loses the next person's.
 */
let leaving = false
/** This tab's own switch or addition is in flight: a switch it hears meanwhile waits for that change to end. */
let changingAccount = false
/** Another tab's switch, or a refusal of this tab as stale, heard while this tab's own change was in flight. */
let switchedMeanwhile = false
async function becomeAnotherAccount(): Promise<void> {
  leaving = true
  selectDevice(null)
  endAccountStreams()
  await becameAnotherAccountHere()
  window.location.reload()
}
function reloadForAnotherAccount(): void {
  // Once: after a cancelled unload the page stays, refused, instead of asking again on every request.
  if (leaving) return
  if (changingAccount) {
    switchedMeanwhile = true
    return
  }
  leaving = true
  selectDevice(null)
  endAccountStreams()
  clearTabResidue()
  window.location.reload()
}
/** Exported for tests: a fresh page, as after the reload this module asks for. */
export function __resetAccountChangeForTests(): void {
  leaving = false
  changingAccount = false
  switchedMeanwhile = false
}
/**
 * Runs this tab's own switch or addition. Succeeding, the tab reloads as the
 * account it chose. Failing because another tab switched first (or this tab
 * was already stale and refused), it reloads as the browser's account now:
 * that failure says nothing about the change itself, so it is not reported,
 * and the page that is leaving waits for the reload.
 */
async function ownAccountChange(change: () => Promise<unknown>): Promise<void> {
  changingAccount = true
  switchedMeanwhile = false
  try {
    await change()
  } catch (error) {
    changingAccount = false
    if (!switchedMeanwhile) throw error
    reloadForAnotherAccount()
    return new Promise<void>(() => {})
  }
  await becomeAnotherAccount()
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null)
  const visibleUser = useRef(currentUser)
  visibleUser.current = currentUser
  const [verification, setVerification] = useState<'initial' | 'settled' | 'unavailable'>('initial')
  const userRequest = useRef(0)
  const signingOut = useRef(false)
  /** The handle this tab had when it was signed out, until it adopts another one. */
  const signedOutAs = useRef<string | null | undefined>(undefined)
  const checking = useRef<AbortController | null>(null)
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const failures = useRef(0)
  const cancelCheck = useCallback(() => {
    userRequest.current += 1
    checking.current?.abort()
    checking.current = null
    clearTimeout(retry.current)
    retry.current = undefined
  }, [])
  const [accountAddReturned, setAccountAddReturned] = useState(false)
  const acknowledgeAccountAdd = useCallback(() => setAccountAddReturned(false), [])

  useEffect(() => {
    try { localStorage.removeItem(API_KEY_STORAGE) } catch { /* private mode */ }
  }, [])

  const reloadUser = useCallback(async () => {
    if (signingOut.current) return
    cancelCheck()
    const request = userRequest.current
    const controller = new AbortController()
    checking.current = controller
    const handle = currentAccountHandle()
    const timeout = setTimeout(() => controller.abort(), 12_000)
    let epoch = sessionEpoch()
    const isCurrent = () => request === userRequest.current && epoch === sessionEpoch()
    try {
      if (hasPendingLogout()) {
        setVerification('settled')
        setCurrentUser(null)
        await finishPendingLogout(authApi.logout)
        return
      }
      const user = await authApi.me(controller.signal)
      // A proxy returning its own success page cannot establish an identity.
      if (!user || typeof user.id !== 'string' || !user.id) throw new Error('Invalid session response')
      if (currentAccountHandle() !== handle) return
      if (isCurrent() && !hasPendingLogout()) {
        // Back from adding an account with Google: when it succeeded the
        // browser is someone else now, and every other tab must hear it.
        const addedFrom = takeAccountAddOrigin()
        if (addedFrom !== null && user.account_handle && addedFrom !== user.account_handle) {
          await becomeAnotherAccount()
          return
        }
        if (addedFrom !== null) setAccountAddReturned(true)
        // Back from signing in with Google on a public page.
        if (takeSignInPending()) {
          await becameAnotherAccountHere()
          // The residue cleared was the previous person's; this load is the new one's.
          epoch = sessionEpoch()
          if (request !== userRequest.current) return
        }
        setAccountHandle(user.account_handle ?? null)
        selectDevice(user.id)
        setCurrentUser(user)
        failures.current = 0
        setVerification('settled')
      }
    } catch (error) {
      if (!isCurrent() || hasPendingLogout() || currentAccountHandle() !== handle) return
      if (error instanceof ApiRequestError && error.status === 401 && error.code === 'authentication_required') {
        window.dispatchEvent(new CustomEvent('auth:required'))
        return
      }
      // Only retry identity, never the operation that raised the suspicion.
      // Stay at the requested URL even when the first read fails.
      setVerification('unavailable')
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(failures.current++, 5))
      retry.current = setTimeout(() => {
        if (isCurrent() && !leaving && !changingAccount) void reloadUser()
      }, delay)
    } finally {
      clearTimeout(timeout)
      if (checking.current === controller) checking.current = null
    }
  }, [cancelCheck])

  useEffect(() => {
    function handleAuthRequired(fromAnotherTab = false) {
      // Kept: a session that ended server-side leaves the browser's account
      // selected. Only a sign-out that reached the server changes it.
      signedOutAs.current = currentAccountHandle()
      cancelCheck()
      setVerification('settled')
      failures.current = 0
      setCurrentUser(null)
      void clearAuthenticatedBrowserState()
      // A session revoked server-side reaches only whichever tab happens to
      // make the next API call; the rest keep a rendered page full of the
      // previous person's content until something makes them ask. Announced
      // before the clearing finishes, and never re-announced for an
      // announcement we just received.
      if (!fromAnotherTab) announceLogout()
    }

    const onAuthRequired = () => handleAuthRequired()
    window.addEventListener('auth:required', onAuthRequired)
    // Another tab of this browser signing out is this tab's session ending
    // too. Without it, the other tabs kept a rendered page full of the
    // previous person's content until something made them call the API.
    const stopWatching = watchCrossTabLogout(() => handleAuthRequired(true))
    // That sign-out reached the server: this tab, still unchanged since it
    // was signed out, now names the browser's lack of an account.
    const stopWatchingSignedOut = watchCrossTabSignedOut(() => {
      if (signedOutAs.current !== undefined && currentAccountHandle() === signedOutAs.current) setAccountHandle(SIGNED_OUT_ACCOUNT_HANDLE)
    })
    // Another tab switched account, or this tab's request was refused as stale.
    const stopWatchingAccount = watchCrossTabAccountChange(reloadForAnotherAccount)
    const clearLeavingAccount = registerInMemoryResidue(() => {
      if (leaving && visibleUser.current && deviceFor(visibleUser.current.id)) setCurrentUser(null)
    })
    window.addEventListener(ACCOUNT_SWITCHED_EVENT, reloadForAnotherAccount)
    const onCheck = () => {
      if (visibleUser.current && !checking.current && !retry.current && !leaving && !changingAccount) void reloadUser()
    }
    window.addEventListener(SESSION_CHECK_EVENT, onCheck)
    const onOnline = () => {
      if (!leaving && !changingAccount && (retry.current || hasPendingLogout())) void reloadUser()
    }
    window.addEventListener('online', onOnline)
    void reloadUser()
    return () => {
      cancelCheck()
      window.removeEventListener(SESSION_CHECK_EVENT, onCheck)
      window.removeEventListener('auth:required', onAuthRequired)
      window.removeEventListener('online', onOnline)
      window.removeEventListener(ACCOUNT_SWITCHED_EVENT, reloadForAnotherAccount)
      stopWatching()
      stopWatchingSignedOut()
      stopWatchingAccount()
      clearLeavingAccount()
    }
  }, [cancelCheck, reloadUser])

  async function confirmLeavingNotes(action: 'logout' | 'switch') {
    const device = deviceFor(currentUser?.id)
    if (!device || device.revoking) return true
    try {
      const { OfflineNotes } = await import('../modules/knowledge/offline/engine')
      const engine = new OfflineNotes(device)
      try { if (!await engine.hasPending()) return true } finally { engine.close() }
    } catch { /* Failed storage checks leave the confirmation enabled. */ }
    if (action === 'logout') return window.confirm(document.documentElement.lang.startsWith('zh')
        ? '本机可能有尚未同步的笔记。退出后，需重新登录同一账号才能继续访问和同步。仍要退出吗？'
        : 'This device may have unsynced notes. Sign in to the same account to access and sync them after signing out. Sign out?')
    return window.confirm(document.documentElement.lang.startsWith('zh')
      ? '本机可能有尚未同步的笔记。切换后，需回到同一账号才能继续访问和同步。仍要切换吗？'
      : 'This device may have unsynced notes. Switch back to this account to access and sync them. Switch accounts?')
  }

  async function logout() {
    if (signingOut.current) return
    signingOut.current = true
    if (!await confirmLeavingNotes('logout')) {
      signingOut.current = false
      return
    }
    selectDevice(null)
    cancelCheck()
    failures.current = 0
    setVerification('settled')
    beginPendingLogout()
    setCurrentUser(null)
    // Told first: clearing awaits `caches.delete`, and a tab closed during
    // that await would have told nobody.
    announceLogout()
    const clearing = clearAuthenticatedBrowserState()
    try {
      await finishPendingLogout(authApi.logout)
    } catch {
      // A fresh tab or a reconnect will retry before reading the old cookie.
    } finally {
      await clearing
      signingOut.current = false
    }
  }

  async function switchAccount(userId: string) {
    if (!await confirmLeavingNotes('switch')) return
    cancelCheck()
    await ownAccountChange(() => authApi.switchAccount(userId))
  }

  async function addPasswordAccount(body: { email: string; password: string; rememberMe: boolean }) {
    if (!await confirmLeavingNotes('switch')) return
    await ownAccountChange(async () => {
      await authApi.addPasswordAccount(body)
      cancelCheck()
    })
  }

  async function addGoogleAccount() {
    if (!await confirmLeavingNotes('switch')) return
    // The handle this tab acts as now, which a password change may have rotated since `/me`.
    const handle = currentAccountHandle() ?? currentUser?.account_handle
    if (handle) rememberAccountAddOrigin(handle)
    await authApi.addGoogleAccount(`${window.location.pathname}${window.location.search}${window.location.hash}`)
  }

  return (
    <AuthContext.Provider value={{
      currentUser, isLoading: verification === 'initial', sessionUnavailable: verification === 'unavailable',
      logout, reloadUser, switchAccount, addPasswordAccount, addGoogleAccount,
      accountAddReturned, acknowledgeAccountAdd,
    }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider')
  return ctx
}

// Shared UI can use account-scoped browser preferences when mounted in the app.
export function useCurrentUserId(): string | undefined {
  return useContext(AuthContext)?.currentUser?.id
}

/** Whether this viewer manages the instance (and so its built-in Host); false wherever no account is known. */
export function useIsInstanceAdmin(): boolean {
  return Boolean(useContext(AuthContext)?.currentUser?.is_instance_admin)
}
