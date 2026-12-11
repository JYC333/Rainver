import { collectLayoutDiagnostics } from './layoutDiagnostics'

export interface AppBuild {
  id: string
  builtAt: string
  compatibilityEpoch: number
  inputsHash?: string
}

export interface ServedAppBuild extends AppBuild {
  minimumCompatibilityEpoch: number
}

/** The running build, from the meta tags the production build writes into its HTML. */
export function readCurrentBuild(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): AppBuild {
  const meta = (name: string) => doc?.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? ''
  const id = meta('rainver-build-id')
  if (!id) return { id: 'development', builtAt: '', compatibilityEpoch: 0 }
  const inputsHash = meta('rainver-build-inputs')
  const epoch = meta('rainver-compatibility-epoch')
  const compatibilityEpoch = /^\d+$/.test(epoch) && Number.isSafeInteger(Number(epoch)) ? Number(epoch) : 0
  return { id, builtAt: meta('rainver-build-at'), compatibilityEpoch, ...(/^[a-f0-9]{64}$/.test(inputsHash) ? { inputsHash } : {}) }
}
export const currentBuild: AppBuild = readCurrentBuild()

export function requiresAppUpdate(running: AppBuild, served: ServedAppBuild): boolean {
  return running.compatibilityEpoch < served.minimumCompatibilityEpoch
}

function isEpoch(epoch: unknown): epoch is number {
  return typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 0
}

export async function fetchLatestBuild(cancel?: AbortSignal): Promise<ServedAppBuild> {
  const timeout = AbortSignal.timeout(10000)
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout
  const response = await fetch(`/version.json?check=${Date.now()}`, { cache: 'no-store', signal })
  if (!response.ok) throw new Error('Version check failed')
  const value: unknown = await response.json()
  if (!value || typeof value !== 'object' || !('id' in value) || !('builtAt' in value)
    || typeof value.id !== 'string' || !value.id || typeof value.builtAt !== 'string') throw new Error('Invalid build version')

  // A rollback to a manifest predating compatibility epochs has a floor of
  // zero. Once either field is present, require a complete, consistent pair.
  const hasPolicy = 'compatibilityEpoch' in value || 'minimumCompatibilityEpoch' in value
  const policy = value as Partial<Record<'compatibilityEpoch' | 'minimumCompatibilityEpoch', unknown>>
  const compatibilityEpoch = hasPolicy ? policy.compatibilityEpoch : 0
  const minimumCompatibilityEpoch = hasPolicy ? policy.minimumCompatibilityEpoch : 0
  if (!isEpoch(compatibilityEpoch) || !isEpoch(minimumCompatibilityEpoch) || minimumCompatibilityEpoch > compatibilityEpoch) {
    throw new Error('Invalid build compatibility policy')
  }
  return {
    id: value.id, builtAt: value.builtAt, compatibilityEpoch, minimumCompatibilityEpoch,
    ...('inputsHash' in value && typeof value.inputsHash === 'string' && /^[a-f0-9]{64}$/.test(value.inputsHash) ? { inputsHash: value.inputsHash } : {}),
  }
}

// Set in this tab's sessionStorage when it reloads to apply an update that
// it could not activate first, because unsaved input held the page.
const UPDATE_AFTER_RELOAD = 'rainver:update-after-reload'
const UPDATE_TARGET = 'rainver:update-target'
// After a prevented beforeunload, a page still alive this long kept its input:
// a confirmed reload is served by the worker and unloads well within it.
const KEPT_AFTER_MS = 2000

/**
 * Whether this page's own beforeunload guards (an unsaved editor or comment
 * draft) would hold a reload. They only read their own state, so a synthetic,
 * cancelable event asks them without any prompt.
 */
export function pageHoldsUnsavedWork(): boolean {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

/**
 * Reload this tab. Resolves 'kept' when the reload did not replace this
 * document: the person stayed at the browser's unsaved-work prompt, no reload
 * started, or the page left into the back/forward cache and was restored.
 * Resolves 'reloaded' once the page hides for good; this document then goes.
 * Chromium holds the prompt inside the dispatch and WebKit in the task after
 * it, so the timer below starts counting only once the person has answered.
 */
function reloadUnlessKept(): Promise<'kept' | 'reloaded'> {
  return new Promise(resolve => {
    let leaving = false
    let kept: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      clearTimeout(started); clearTimeout(kept)
      window.removeEventListener('beforeunload', asked)
      window.removeEventListener('pagehide', left)
    }
    const stayed = () => { if (!leaving) { stop(); resolve('kept') } }
    const restored = (event: Event) => {
      if (!(event as PageTransitionEvent).persisted) return
      window.removeEventListener('pageshow', restored)
      resolve('kept')
    }
    const left = (event: Event) => {
      leaving = true; stop()
      if ((event as PageTransitionEvent).persisted) window.addEventListener('pageshow', restored)
      else resolve('reloaded')
    }
    const asked = (event: Event) => {
      clearTimeout(started)
      window.removeEventListener('beforeunload', asked)
      // Registered last, so every guard has already answered.
      if (event.defaultPrevented) kept = setTimeout(stayed, KEPT_AFTER_MS)
    }
    const started = setTimeout(stayed, 10_000)
    window.addEventListener('beforeunload', asked)
    window.addEventListener('pagehide', left)
    window.location.reload()
  })
}

function activate(worker: ServiceWorker): Promise<void> {
  if (worker.state === 'activated') return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); worker.removeEventListener('statechange', changed) }
    const changed = () => {
      if (worker.state === 'installed') worker.postMessage({ type: 'SKIP_WAITING' })
      else if (worker.state === 'activated') { cleanup(); resolve() }
      else if (worker.state === 'redundant') { cleanup(); reject(new Error('Update failed')) }
    }
    const timer = setTimeout(() => { cleanup(); reject(new Error('Update timed out')) }, 20000)
    worker.addEventListener('statechange', changed)
    changed()
  })
}

// A failed activation or version confirmation stays visible until the person
// retries or dismisses it. Keep the target for an explicit retry in this tab.
let updateNotApplied = false
let retryTarget: string | undefined
const updateNotAppliedListeners = new Set<() => void>()
function setUpdateNotApplied(on: boolean) {
  if (updateNotApplied === on) return
  updateNotApplied = on
  for (const listener of updateNotAppliedListeners) listener()
}
export const readUpdateNotApplied = () => updateNotApplied
export function subscribeUpdateNotApplied(listener: () => void) {
  updateNotAppliedListeners.add(listener)
  return () => { updateNotAppliedListeners.delete(listener) }
}
export const dismissUpdateNotApplied = () => {
  retryTarget = undefined
  setUpdateNotApplied(false)
}

function rememberUpdate(target?: string, activateAfterReload = false) {
  try {
    if (target) sessionStorage.setItem(UPDATE_TARGET, target)
    else sessionStorage.removeItem(UPDATE_TARGET)
    if (activateAfterReload) sessionStorage.setItem(UPDATE_AFTER_RELOAD, '1')
    else sessionStorage.removeItem(UPDATE_AFTER_RELOAD)
  } catch { /* storage unavailable */ }
}

async function reloadForUpdate(target?: string, activateAfterReload = false): Promise<RunOutcome> {
  rememberUpdate(target, activateAfterReload)
  const outcome = await reloadUnlessKept().catch(error => {
    rememberUpdate()
    throw error
  })
  if (outcome === 'kept') rememberUpdate()
  return outcome
}

/**
 * How an update run ended: nothing to apply (only the start-up continuation),
 * the reload was kept off at the prompt (cancelled), or this document is being
 * replaced. A failure rejects instead.
 */
type RunOutcome = 'nothing' | 'kept' | 'reloaded'
export type UpdateOutcome = RunOutcome | 'failed'

/**
 * Apply the served build and reload, only on explicit request. While the tab
 * reloads this never settles; it resolves 'kept' when the reload was cancelled
 * (the person stayed at the unsaved-work prompt), and the same action can then
 * be retried. A waiting worker is activated only once no unsaved input holds
 * this tab: activation also moves this tab off its own worker and cached build.
 */
export function reloadLatestBuild(target = retryTarget): Promise<'kept'> {
  return explicitRun(target).then(outcome => outcome === 'reloaded' ? new Promise<never>(() => {}) : 'kept')
}

// The one update run this document has in progress. Settings, the module-load
// panel, the not-applied notice and the start-up continuation share it, so
// overlapping requests join it instead of activating or reloading again. It is
// released only when the run settles: a page that hides into the
// back/forward cache keeps its check or activation and resumes with it.
let updateRun: { explicit: boolean, run: Promise<RunOutcome>, then?: Promise<RunOutcome> } | undefined
function runUpdateOnce(explicit: boolean, start: () => Promise<RunOutcome>): Promise<RunOutcome> {
  const current = { explicit, run: start() }
  updateRun = current
  const release = () => { if (updateRun === current) updateRun = undefined }
  current.run.then(release, release)
  return current.run
}

// Explicit requests made during a start-up continuation share its outcome,
// except when it had nothing to apply: then they run one explicit update
// together.
function explicitRun(target?: string): Promise<RunOutcome> {
  if (!updateRun) return runUpdateOnce(true, () => requestUpdate(target))
  if (updateRun.explicit) return updateRun.run
  updateRun.then ??= updateRun.run.then(outcome => outcome === 'nothing' ? explicitRun(target) : outcome)
  return updateRun.then
}

async function findUpdateWorker(registration: ServiceWorkerRegistration, target?: string) {
  const waiting = registration.waiting
  try {
    await registration.update()
  } catch (error) {
    const installed = registration.waiting ?? waiting
    if (installed?.state === 'installed' || installed?.state === 'activating' || installed?.state === 'activated') return installed
    if (!target) throw error
    // Recheck the known release through a distinct URL and bypass the HTTP
    // cache for its script and imports. Keep the same scope and active worker
    // until this candidate is installed and the tab agrees to reload.
    const fresh = await navigator.serviceWorker.register(`/sw.js?release=${encodeURIComponent(target)}`, {
      scope: registration.scope,
      updateViaCache: 'none',
    })
    return fresh.installing ?? fresh.waiting
  }
  return registration.installing ?? registration.waiting
}

async function requestUpdate(target?: string): Promise<RunOutcome> {
  const registration = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : undefined
  const worker = registration ? await findUpdateWorker(registration, target) : null
  if (worker && pageHoldsUnsavedWork()) {
    // The fresh document, which holds no input, activates it.
    return reloadForUpdate(target, true)
  }
  if (worker) await activate(worker)
  return reloadForUpdate(target)
}

/**
 * At start, after this document's worker registration settled: finish an
 * update this tab reloaded for without activating it. In Chromium a worker
 * asked to skip waiting right after a reload, while the registration's own
 * update checks run, was seen to stay installed for good, so this completes an
 * update check of its own first. Never rejects.
 */
export function finishUpdateAfterReload(): Promise<UpdateOutcome> {
  return (updateRun ? updateRun.run : runUpdateOnce(false, continueUpdate)).catch(() => 'failed' as const)
}

async function continueUpdate(): Promise<RunOutcome> {
  let activateAfterReload: boolean
  let target: string | undefined
  try {
    activateAfterReload = sessionStorage.getItem(UPDATE_AFTER_RELOAD) !== null
    target = sessionStorage.getItem(UPDATE_TARGET) ?? undefined
  } catch { return 'nothing' }
  if (!activateAfterReload && !target) return 'nothing'
  rememberUpdate()
  try {
    if (target === currentBuild.id) return 'nothing'
    if (activateAfterReload && 'serviceWorker' in navigator) {
      const registration = await navigator.serviceWorker.getRegistration()
      if (registration?.installing || registration?.waiting) {
        const worker = await findUpdateWorker(registration)
        if (worker) {
          await activate(worker)
          return await reloadForUpdate(target)
        }
      }
    }
    if (target) {
      // A deployment or rollback may have changed the target since the click.
      const latest = await fetchLatestBuild()
      if (latest.id !== currentBuild.id) {
        target = latest.id
        throw new Error('The updated build did not load')
      }
    }
    return 'nothing'
  } catch (error) {
    retryTarget = target
    setUpdateNotApplied(true)
    throw error
  }
}

export function readLayoutDiagnostics() {
  return { build: currentBuild.id, ...collectLayoutDiagnostics() }
}
