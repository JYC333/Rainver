import { useSyncExternalStore } from 'react'
import { NotesStorageError } from './storageFailure'
import { sqliteWorkerBlocked } from './workerPolicy'

export const OFFLINE_TRUST_KEY = 'rainver:personal-notes-devices'
export const OFFLINE_ACTIVE_KEY = 'rainver:personal-notes-active'
export const NOTES_STATIC_CACHE = 'rainver-notes-static-v1'
const DEVICE_LOCK = 'rainver-notes-device'
const ASSET_MANIFEST = '/notes-offline-assets.json'
const CHANGED = 'rainver:personal-notes-device-changed'

export interface TrustedNotesDevice {
  account: string
  space: string
  instance: string
  ready: boolean
  assetsPending?: true
  revoking?: boolean
  lock?: { salt: string; verifier: string; minutes: number }
}

function read(key: string) {
  try { return localStorage.getItem(key) ?? '' } catch { return '' }
}

function devices(): Record<string, TrustedNotesDevice> {
  try { return JSON.parse(read(OFFLINE_TRUST_KEY)) || {} } catch { return {} }
}

function notify() { window.dispatchEvent(new Event(CHANGED)) }

function subscribe(listener: () => void) {
  const storageChanged = (event: StorageEvent) => {
    if (!event.key || event.key === OFFLINE_TRUST_KEY || event.key === OFFLINE_ACTIVE_KEY) listener()
  }
  window.addEventListener('storage', storageChanged)
  window.addEventListener(CHANGED, listener)
  return () => {
    window.removeEventListener('storage', storageChanged)
    window.removeEventListener(CHANGED, listener)
  }
}

export function useDevice(account?: string | null) {
  const snapshot = useSyncExternalStore(subscribe, () => read(OFFLINE_TRUST_KEY) + '\n' + read(OFFLINE_ACTIVE_KEY))
  const [raw, active] = snapshot.split('\n')
  try {
    return (JSON.parse(raw) as Record<string, TrustedNotesDevice>)[account ?? active]
  } catch {
    return undefined
  }
}

export function deviceFor(account?: string | null) {
  return devices()[account ?? read(OFFLINE_ACTIVE_KEY)]
}

export function saveDevice(device: TrustedNotesDevice) {
  localStorage.setItem(OFFLINE_TRUST_KEY, JSON.stringify({ ...devices(), [device.account]: device }))
  notify()
}

export function selectDevice(account: string | null) {
  try {
    if (account && deviceFor(account) && !deviceFor(account)?.revoking) localStorage.setItem(OFFLINE_ACTIVE_KEY, account)
    else localStorage.removeItem(OFFLINE_ACTIVE_KEY)
  } catch { /* Offline storage is unavailable. */ }
  notify()
}

export async function forgetDevice(device: TrustedNotesDevice) {
  if (deviceFor(device.account)?.instance !== device.instance) return
  saveDevice({ ...device, ready: false, revoking: true })
  if (read(OFFLINE_ACTIVE_KEY) === device.account) selectDevice(null)
  const { OfflineNotes } = await import('./engine')
  const engine = new OfflineNotes(device)
  try {
    await engine.revoke()
    await navigator.locks.request(DEVICE_LOCK, async () => {
      const remaining = devices()
      if (remaining[device.account]?.instance !== device.instance) return
      if (!Object.values(remaining).some(other => other.account !== device.account && !other.revoking))
        await caches.delete(NOTES_STATIC_CACHE)
      delete remaining[device.account]
      localStorage.setItem(OFFLINE_TRUST_KEY, JSON.stringify(remaining))
      notify()
    })
  } finally {
    engine.close()
  }
}

export function matchesOfflineNotesPath(path: string, space: string) {
  const match = /^(?:\/spaces\/([\w-]+))?\/(?:knowledge\/notes|my-notes)(?:\/([\w-]+))?\/?$/.exec(path)
  return Boolean(match && (!match[1] || match[1] === space))
}

export async function lockVerifier(passphrase: string, salt: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000,
    salt: Uint8Array.from(atob(salt), char => char.charCodeAt(0)),
  }, key, 256)
  return btoa(String.fromCharCode(...new Uint8Array(bits)))
}

export function offlinePlatformSupported() {
  return window.isSecureContext && 'serviceWorker' in navigator && 'caches' in window &&
    typeof navigator.storage?.getDirectory === 'function' && Boolean(navigator.locks) && typeof Worker === 'function'
}

function currentBuild() {
  return document.querySelector('meta[name="rainver-build-id"]')?.getAttribute('content')
}

export async function notesAssetsReady() {
  const build = currentBuild()
  if (!build) return false
  const cache = await caches.match(ASSET_MANIFEST + '?build=' + build, { cacheName: NOTES_STATIC_CACHE })
  if (!cache) return false
  const manifest = await cache.json() as { assets: { path: string }[] }
  return (await Promise.all(manifest.assets.map(async ({ path }) => {
    const response = await caches.match(path, { cacheName: NOTES_STATIC_CACHE })
    return response && !sqliteWorkerBlocked(path, response)
  }))).every(Boolean)
}

export async function trustDevice(device: TrustedNotesDevice) {
  return navigator.locks.request(DEVICE_LOCK, async () => {
    if (deviceFor(device.account)) return false
    const cache = await caches.open(NOTES_STATIC_CACHE)
    await cache.put(ASSET_MANIFEST + '?trusted', new Response('1'))
    saveDevice({ ...device, assetsPending: true })
    selectDevice(device.account)
    return true
  })
}

export async function completeDeviceAssets(device: TrustedNotesDevice, signal: AbortSignal) {
  await warmNotesAssets(signal, true)
  if (!await notesAssetsReady()) throw new Error('Notes application resources unavailable')
  await navigator.locks.request(DEVICE_LOCK, { signal }, () => {
    const latest = deviceFor(device.account)
    if (latest?.instance === device.instance && latest.assetsPending && !latest.revoking) {
      const { assetsPending: _pending, ...verified } = latest
      saveDevice(verified)
    }
  })
}

export async function warmNotesAssets(signal: AbortSignal, checkWorkers = false) {
  signal = AbortSignal.any([signal, AbortSignal.timeout(125_000)])
  function request(worker: ServiceWorker, build?: string) {
    return new Promise<void>((resolve, reject) => {
      signal.throwIfAborted()
      const { port1, port2 } = new MessageChannel()
      const abort = () => { port1.close(); reject(signal.reason) }
      signal.addEventListener('abort', abort, { once: true })
      port1.onmessage = event => {
        signal.removeEventListener('abort', abort)
        port1.close()
        if (event.data === true) resolve()
        else if (event.data === 'quota' || event.data === 'startup') reject(new NotesStorageError(event.data))
        else reject(new Error('Notes application resources unavailable'))
      }
      worker.postMessage({ type: 'WARM_NOTES', build }, [port2])
    })
  }
  const registration = await navigator.serviceWorker.getRegistration()
  if (!registration) throw new NotesStorageError('startup', 'Notes service worker unavailable')
  const build = currentBuild()
  if (!build) throw new NotesStorageError('startup', 'Notes build unavailable')
  function installed(worker: ServiceWorker) {
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        worker.removeEventListener('statechange', check)
        signal.removeEventListener('abort', abort)
      }
      const abort = () => { cleanup(); reject(signal.reason) }
      const check = () => {
        if (worker.state !== 'installing' && worker.state !== 'activating') { cleanup(); resolve() }
      }
      signal.throwIfAborted()
      signal.addEventListener('abort', abort, { once: true })
      worker.addEventListener('statechange', check)
      check()
    })
  }
  if (!await notesAssetsReady()) {
    if (!registration.active && registration.installing) await installed(registration.installing)
    const worker = registration.active ?? registration.waiting
    if (!worker) throw new NotesStorageError('startup', 'Notes service worker unavailable')
    await request(worker, build)
  }
  if (!checkWorkers) return
  // Workers that finished installation before the trust marker appeared
  // must prove their own resources, including after activation or a reload.
  const verified = new Set<ServiceWorker>()
  for (;;) {
    signal.throwIfAborted()
    const installing = registration.installing
    if (installing) {
      await installed(installing)
      continue
    }
    const next = [registration.active, registration.waiting].find(worker => worker && !verified.has(worker))
    if (!next) return
    await request(next)
    verified.add(next)
  }
}
