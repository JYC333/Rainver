import { createContext, useCallback, useContext, useEffect, useState, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import type { AgentAttentionNotice } from '@rainver/protocol'
import { agentAttentionApi } from '../../api/client'
import { currentAccountHandle } from '../../api/transport'
import { AttentionStore, PERSONAL_QUERY } from './attentionStore'
import { AttentionDelivery } from './attentionDelivery'
import { AttentionUpdates } from './attentionUpdates'
import { isReadingForeground, shownVersion, ViewReporter, type ShownRunResult, type ViewReportGroup } from './viewReports'
import { useAppTranslation } from '../../i18n'
import { nextOrder, type LocalActivityStore } from './localActivity'

type AttentionContext = { userId: string; store: AttentionStore
  /** This tab's in-flight command hints for list rows; presentation only. */
  activity: LocalActivityStore; delivery: AttentionDelivery | null; views: ViewReporter; sound: boolean; desktop: boolean
  /** Sound is on but this delivery tab needs a user gesture before it can play. */
  soundPending: boolean
  /** Alert delivery failed or permission was refused; separate from data freshness. */
  deliveryLimited: boolean
  /** The person asked for, or a confirmed action needs, everything shown to be read again now; also reopens a stream that is not live. */
  recalibrate: () => void
  /** The Spaces the person is in now. */
  membership: (spaces: readonly string[]) => void
  enableSound: () => Promise<void>; enableDesktop: () => Promise<void> }
const Context = createContext<AttentionContext | null>(null)
/** The explicit open whose manual decision may pause the conversation surfaces below it. */
const ViewingGroup = createContext<ViewReportGroup | undefined>(undefined)
export const AttentionViewingGroup = ViewingGroup.Provider
/** Whether the conversation surfaces below can be seen. One kept mounted out of sight shows nobody anything; once it is back in sight it is a new view. */
const InSight = createContext(true)
export const AttentionInSight = InSight.Provider
export const useOptionalAttention = () => useContext(Context)
export function useAttention() { const value = useContext(Context); if (!value) throw new Error('AgentAttentionProvider is required'); return value }
export function AgentAttentionProvider({ userId, children }: { userId: string; children: ReactNode }) {
  return <AccountAttention key={userId} userId={userId}>{children}</AccountAttention>
}
function AccountAttention({ userId, children }: { userId: string; children: ReactNode }) {
  const [store] = useState(() => new AttentionStore(userId))
  const { activity } = store
  const connection = useRef<AttentionUpdates | null>(null)
  const [views] = useState(() => new ViewReporter(async (body, signal, idempotencyKey) => {
    const began = nextOrder(), result = await agentAttentionApi.recordViews(body, { signal, idempotencyKey })
    if (!signal.aborted) store.confirmViews(body.space_id, result.read_states, body.session_id, began)
    return result
  }))
  const recalibrate = useCallback(() => {
    connection.current?.reopen()
    views.recover()
    store.recalibrate()
  }, [store, views])
  const membership = useCallback((spaces: readonly string[]) => {
    // Refused before: a person who is in one more Space now may be let in again.
    if (store.membership(spaces) && store.state.freshness === 'denied') connection.current?.reopen()
  }, [store])
  const [delivery, setDelivery] = useState<AttentionDelivery | null>(null)
  const [, render] = useState(0)
  const [deliveryLimited, setDeliveryLimited] = useState(false)
  const audio = useRef<AudioContext | null>(null)
  const { t } = useAppTranslation()
  const navigate = useNavigate()
  const display = useRef({ t, navigate }); display.current = { t, navigate }
  useEffect(() => {
    store.open()
    views.start()
    for (const entry of store.entries.values()) if (entry.key !== PERSONAL_QUERY && entry.listeners.size && !entry.state.page && !entry.state.loading) void store.refresh(entry)
    let alive = true
    const coordinator = new AttentionDelivery(userId, () => { if (alive) render(value => value + 1) })
    setDelivery(coordinator)
    const notifications = new Set<Notification>()
    const showToast = (notice: AgentAttentionNotice) => {
      const { t, navigate } = display.current
      toast(t(`agent_work.alerts.${notice.kind}`), { action: { label: t('agent_work.title'), onClick: () => navigate('/agent-work') } })
      coordinator.toasted(notice.key)
    }
    const alert = (notice: AgentAttentionNotice) => {
      const canNotify = coordinator.preferences.desktop && typeof Notification !== 'undefined' && Notification.permission === 'granted'
      const sound = audio.current
      const canSound = coordinator.preferences.sound && sound?.state === 'running'
      if ((!canNotify && !canSound) || !coordinator.acceptExternal(notice)) return
      const { t, navigate } = display.current
      const title = t(`agent_work.alerts.${notice.kind}`)
      if (canNotify) {
        try { const notification = new Notification(title, { tag: notice.key }); notifications.add(notification); notification.onclose = () => notifications.delete(notification); notification.onclick = () => { window.focus(); navigate('/agent-work'); notification.close() } } catch { setDeliveryLimited(true) }
      }
      if (canSound && sound) {
        try {
          const oscillator = sound.createOscillator(); const gain = sound.createGain()
          gain.gain.value = 0.06; oscillator.connect(gain); gain.connect(sound.destination)
          oscillator.start(); oscillator.stop(sound.currentTime + 0.15)
          oscillator.onended = () => { oscillator.disconnect(); gain.disconnect() }
        } catch { setDeliveryLimited(true) }
      }
    }
    const updates = new AttentionUpdates(currentAccountHandle(), store, coordinator, views, { toast: showToast, alert })
    let readingForeground = isReadingForeground()
    const readingFocusChanged = () => {
      const foreground = isReadingForeground()
      if (foreground && !readingForeground) views.resume()
      readingForeground = foreground
    }
    window.addEventListener('focus', readingFocusChanged); window.addEventListener('blur', readingFocusChanged)
    document.addEventListener('visibilitychange', readingFocusChanged)
    connection.current = updates; store.readmitted = () => updates.reopen()
    updates.start()
    return () => {
      connection.current = null; store.readmitted = () => {}
      alive = false; for (const notification of notifications) notification.close(); updates.close(); coordinator.close(); views.close(); store.close()
      document.removeEventListener('visibilitychange', readingFocusChanged)
      window.removeEventListener('focus', readingFocusChanged); window.removeEventListener('blur', readingFocusChanged)
      void audio.current?.close().catch(() => {}); audio.current = null
    }
  }, [store, views, userId])
  // Every same-account tab shows the shared choice; only the delivery tab changes or uses it.
  const coordinated = Boolean(delivery?.supported)
  const ready = coordinated && Boolean(delivery?.leader)
  const sound = coordinated && Boolean(delivery?.preferences.sound)
  const desktop = coordinated && Boolean(delivery?.preferences.desktop) && typeof Notification !== 'undefined' && Notification.permission === 'granted'
  const soundPending = ready && sound && audio.current?.state !== 'running'
  /** Browsers start audio only from a user gesture in this tab. */
  const startAudio = useCallback(async () => {
    const context = audio.current ?? new AudioContext()
    await context.resume()
    if (store.closed) { await context.close(); return false }
    audio.current = context; render(value => value + 1)
    return true
  }, [store])
  // A delivery tab that inherited "sound on" arms itself on its next gesture.
  useEffect(() => {
    if (!soundPending) return
    let active = true
    const stop = () => { window.removeEventListener('pointerdown', unlock, true); window.removeEventListener('keydown', unlock, true) }
    const unlock = () => { stop(); void startAudio().catch(() => { if (active) setDeliveryLimited(true) }) }
    window.addEventListener('pointerdown', unlock, true); window.addEventListener('keydown', unlock, true)
    return () => { active = false; stop() }
  }, [soundPending, startAudio])
  const enableSound = async () => {
    if (!delivery || !ready) return
    if (sound) { delivery.setPreferences({ ...delivery.preferences, sound: false }); return }
    try { if (await startAudio()) { delivery.setPreferences({ ...delivery.preferences, sound: true }); setDeliveryLimited(false) } }
    catch { setDeliveryLimited(true) }
  }
  const enableDesktop = async () => {
    if (!delivery || !ready || typeof Notification === 'undefined') { setDeliveryLimited(true); return }
    if (desktop) { delivery.setPreferences({ ...delivery.preferences, desktop: false }); return }
    try {
      const allowed = await Notification.requestPermission(); if (store.closed) return
      delivery.setPreferences({ ...delivery.preferences, desktop: allowed === 'granted' }); setDeliveryLimited(allowed !== 'granted')
    } catch { setDeliveryLimited(true) }
  }
  return <Context.Provider value={{ userId, store, activity, delivery, views, sound, desktop, soundPending, deliveryLimited, recalibrate, membership, enableSound, enableDesktop }}>{children}</Context.Provider>
}
/** For the Shell: the Spaces the person is in, once `known`. */
export function useAttentionMembership(spaces: readonly { id: string }[], known: boolean) {
  const membership = useOptionalAttention()?.membership
  const ids = JSON.stringify(spaces.map(space => space.id).sort())
  useEffect(() => { if (known) membership?.(JSON.parse(ids) as string[]) }, [membership, ids, known])
}
export function useAttentionState() {
  const { store } = useAttention()
  return useSyncExternalStore(store.subscribe, () => store.state)
}

/** One message a conversation surface displays, with the body it shows. */
export type DisplayedMessage = { id: string; content: string; awaitingAnswer?: boolean | null }
type ShownBody = { content: string; awaiting: boolean; shown: string }

/** What is displayed now, with each body's fingerprint: taken from `held` where the body is the same, so only a new body is hashed. */
function shownBodies(messages: readonly DisplayedMessage[], held: ReadonlyMap<string, ShownBody> | undefined) {
  return new Map(messages.map(({ id, content, awaitingAnswer }): [string, ShownBody] => {
    const awaiting = awaitingAnswer === true, same = held?.get(id)
    return [id, same?.content === content && same.awaiting === awaiting ? same : { content, awaiting, shown: shownVersion(content, awaiting) }]
  }))
}

/**
 * A mounted conversation surface, wherever it is in the product. The messages
 * it reports as displayed are what the person has seen; the server records the
 * reads. A reply updated in place (same id, new body) is a new view of it.
 * The surface never learns revisions or work identities or suppresses alerts.
 */
export function useAttentionViewing(spaceId: string | undefined, sessionId: string | null | undefined, displayed?: { messages?: DisplayedMessage[]; results?: ShownRunResult[]; ready: boolean }) {
  const context = useOptionalAttention()
  const views = context?.views
  const group = useContext(ViewingGroup)
  const seen = useContext(InSight) ? sessionId : null
  // Each mounted surface registers separately; two surfaces of one Session report their union.
  const [surface] = useState(() => ({}))
  /** What this surface last handed over of this conversation: exactly the bodies displayed then, none it displayed before. */
  const handed = useRef<{ bodies: ReadonlyMap<string, ShownBody>; results: string; group: ViewReportGroup | undefined } | null>(null)
  useEffect(() => {
    if (!views || !spaceId || !seen) return
    return () => { handed.current = null; views.left(surface, spaceId, seen) }
  }, [views, spaceId, seen, surface])
  useEffect(() => {
    if (!views || !spaceId || !seen) return
    const held = handed.current
    const bodies = shownBodies(displayed?.ready ? displayed.messages ?? [] : [], held?.bodies)
    const shownResults = displayed?.ready ? displayed.results ?? [] : []
    const results = JSON.stringify(shownResults)
    // A caller may describe the same display anew on every render, as typing does: only a change of it is handed over.
    if (held && held.group === group && held.results === results && held.bodies.size === bodies.size
      && [...bodies].every(([id, body]) => held.bodies.get(id) === body)) return
    handed.current = { bodies, results, group }
    views.displayed(surface, spaceId, seen, [...bodies].map(([id, { shown }]) => ({ id, shown })), group, shownResults)
  }, [views, spaceId, seen, displayed, surface, group])
}
