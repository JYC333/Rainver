import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useAuth } from '../../../contexts/AuthContext'
import { hasPendingLogout, registerInMemoryResidue } from '../../../lib/sessionResidue'
import { completeDeviceAssets, deviceFor, forgetDevice, notesAssetsReady, offlinePlatformSupported, saveDevice, trustDevice, useDevice, warmNotesAssets, type TrustedNotesDevice } from './device'
import type { OfflineNotes, OfflineSyncProgress, OfflineSyncResult } from './engine'

type Runtime = { engine: OfflineNotes; instance: string; revision: number; sync?: OfflineSyncResult; progress?: OfflineSyncProgress; error?: unknown }
type Session = {
  runtime?: Runtime
  device?: TrustedNotesDevice
  online: boolean
  authenticated: boolean
  assetsReady?: boolean
  locked: boolean
  working: boolean
  error?: unknown
  enable: (space: string, lock?: TrustedNotesDevice['lock']) => Promise<void>
  disable: () => Promise<void>
  unlock: () => void
  lock: () => void
  changed: () => void
  retry: () => void
}
const NotesDeviceContext = createContext<Session | null>(null)
export const useNotesDevice = () => useContext(NotesDeviceContext)

export function NotesDeviceProvider({ children }: { children: ReactNode }) {
  const { currentUser, isLoading } = useAuth()
  const account = currentUser?.id
  const device = useDevice(account)
  const authenticated = Boolean(account && device?.account === account)
  const [assetCheck, setAssetCheck] = useState<{ instance: string; ready: boolean }>()
  const assetsReady = device && assetCheck?.instance === device.instance ? !device.assetsPending && assetCheck.ready : undefined
  const [online, setOnline] = useState(navigator.onLine)
  const [unlocked, setUnlocked] = useState<string>()
  const [runtime, setRuntime] = useState<Runtime>()
  // A failure belongs to one trusted device, or to the account that could not
  // trust one. Nobody else may see it, even when it arrives late.
  const owner = device?.instance ?? account
  const shown = useRef(owner)
  shown.current = owner
  const [failures, setFailures] = useState<{ owner?: string; storage?: unknown; assets?: unknown }>({})
  const report = useCallback((from: string | undefined, kind: 'storage' | 'assets', cause?: unknown) => {
    if (shown.current === from) setFailures(previous => ({ ...(previous.owner === from ? previous : undefined), owner: from, [kind]: cause }))
  }, [])
  const error = failures.owner === owner ? failures.assets ?? failures.storage : undefined
  const [working, setWorking] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [restart, setRestart] = useState(0)
  const locked = Boolean(device?.lock && unlocked !== device.instance)
  const instance = device && !device.revoking && !isLoading && !hasPendingLogout() && !locked ? device.instance : undefined
  const channel = useRef<BroadcastChannel | undefined>(undefined)
  const lastActive = useRef(0)
  const revision = useRef(0)
  const update = useCallback(() => setRuntime(previous => previous && { ...previous, revision: ++revision.current }), [])
  const changed = useCallback(() => {
    update()
    try { channel.current?.postMessage('changed') } catch { /* Page is leaving. */ }
  }, [update])
  const lock = useCallback(() => setUnlocked(undefined), [])
  const unlock = () => {
    lastActive.current = Date.now()
    setUnlocked(device?.instance)
  }
  const trustActive = Boolean(device && !device.revoking)
  useEffect(() => {
    if (!trustActive) lock()
  }, [trustActive, lock])

  useEffect(() => {
    const listener = () => setOnline(navigator.onLine)
    window.addEventListener('offline', listener)
    window.addEventListener('online', listener)
    return () => {
      window.removeEventListener('offline', listener)
      window.removeEventListener('online', listener)
    }
  }, [])

  useEffect(() => {
    if (!device?.lock || locked) return
    const cutoff = device.lock.minutes * 60_000
    const check = () => {
      if (Date.now() - lastActive.current >= cutoff) lock()
    }
    const interact = () => {
      check()
      lastActive.current = Date.now()
    }
    const timer = window.setInterval(check, 1000)
    document.addEventListener('visibilitychange', check)
    window.addEventListener('focus', check)
    window.addEventListener('pointerdown', interact, true)
    window.addEventListener('keydown', interact, true)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('focus', check)
      window.removeEventListener('pointerdown', interact, true)
      window.removeEventListener('keydown', interact, true)
    }
  }, [device?.lock?.minutes, locked, lock])

  useEffect(() => {
    report(owner, 'assets')
    if (!device || device.revoking || !offlinePlatformSupported()) return
    const { instance, assetsPending } = device
    const controller = new AbortController()
    void (async () => {
      if (assetsPending) {
        if (!navigator.onLine) return false
        await completeDeviceAssets(device, controller.signal)
      } else if (!await notesAssetsReady() && navigator.onLine) await warmNotesAssets(controller.signal)
      return notesAssetsReady()
    })().then(ready => {
      if (!controller.signal.aborted) setAssetCheck({ instance, ready })
    }, cause => {
      if (!controller.signal.aborted) {
        setAssetCheck({ instance, ready: false })
        report(instance, 'assets', cause)
      }
    })
    return () => controller.abort()
  }, [owner, device?.instance, device?.revoking, device?.assetsPending, online, attempt, report])

  useEffect(() => {
    setRuntime(undefined)
    report(owner, 'storage')
    if (!instance || !offlinePlatformSupported()) return
    const scope = deviceFor(account)
    if (!scope || scope.instance !== instance) return
    const controller = new AbortController()
    const broadcast = typeof BroadcastChannel === 'function' ? new BroadcastChannel('rainver:notes:' + instance) : undefined
    channel.current = broadcast
    if (broadcast) broadcast.onmessage = update
    let engine: OfflineNotes | undefined
    const stop = () => {
      controller.abort()
      broadcast?.close()
      if (channel.current === broadcast) channel.current = undefined
      engine?.close()
      setRuntime(previous => previous?.instance === instance ? undefined : previous)
    }
    const residue = registerInMemoryResidue(stop)
    void (async () => {
      const module = await import('./engine')
      await module.refreshBlockedWorker(controller.signal)
      controller.signal.throwIfAborted()
      engine = new module.OfflineNotes(scope)
      await engine.ids()
      controller.signal.throwIfAborted()
      setRuntime({ engine, instance, revision: ++revision.current })
      if (authenticated) engine.start(onError, sync => {
        if (controller.signal.aborted) return
        report(instance, 'storage')
        setRuntime(previous => previous && { ...previous, sync, revision: ++revision.current, error: undefined })
        try { broadcast?.postMessage('changed') } catch { /* Page is leaving. */ }
      }, progress => {
        if (controller.signal.aborted) return
        if (progress.revoked) changed()
        else if (!deviceFor(scope.account)?.ready) setRuntime(previous => previous && { ...previous, progress })
      })
    })().catch(onError)
    function onError(cause: unknown) {
      if (controller.signal.aborted) return
      report(instance, 'storage', cause)
      setRuntime(previous => previous && { ...previous, error: cause, revision: ++revision.current })
    }
    return () => { residue(); stop() }
  }, [account, instance, authenticated, restart, changed, update, owner, report])

  useEffect(() => {
    if (!device || !assetsReady || runtime?.instance !== device.instance || !runtime.sync?.ready || runtime.error) return
    const latest = deviceFor(device.account)
    if (latest?.instance === device.instance && !latest.ready && !latest.assetsPending && !latest.revoking)
      saveDevice({ ...latest, ready: true })
  }, [device, assetsReady, runtime])

  async function enable(space: string, applicationLock?: TrustedNotesDevice['lock']) {
    if (!account || !navigator.onLine || !offlinePlatformSupported() || working) return
    report(account, 'storage')
    setWorking(true)
    try {
      const instanceId = crypto.randomUUID()
      if (!await trustDevice({ account, space, instance: instanceId, ready: false, lock: applicationLock })) return
      lastActive.current = Date.now()
      setUnlocked(instanceId)
    } catch (cause) {
      report(account, 'storage', cause)
    } finally {
      setWorking(false)
    }
  }
  async function disable() {
    if (!device || working) return
    report(device.instance, 'storage')
    setWorking(true)
    try { await forgetDevice(device); setAssetCheck(undefined) } catch (cause) { report(device.instance, 'storage', cause) } finally { setWorking(false) }
  }

  function retry() {
    report(owner, 'storage')
    setAttempt(value => value + 1)
    // A running store keeps its editors mounted, with any input that could not
    // reach the disk. Start over only when the store never opened or belongs
    // to an earlier session.
    const engine = runtime?.instance === instance ? runtime?.engine : undefined
    if (!engine?.current) {
      setRestart(value => value + 1)
      return
    }
    void engine.resume().then(changed, cause => { if (engine.current) report(instance, 'storage', cause) })
  }

  return <NotesDeviceContext.Provider value={{
    runtime: runtime?.instance === instance ? runtime : undefined,
    device, authenticated, assetsReady, online, locked, working, error, enable, disable, unlock, lock, changed,
    retry,
  }}>{children}</NotesDeviceContext.Provider>
}
