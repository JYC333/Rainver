import { DirectChatPicker } from './DirectChatPicker'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { spacePath } from "../../core/navigation"
import { useLocation, useNavigate } from 'react-router-dom'
import { useAssistantDock } from '../personal_assistant/AssistantDock'
import { TransferredDraft, useSidecarTransfer, type Transfer } from '../conversation/SidecarTransfer'
import { readDirectory } from './recentConversations'
import { ArrowLeft, Bell, Bot, History, MessagesSquare, ChevronDown, PanelLeftClose, PanelLeftOpen, RefreshCw, SlidersHorizontal } from 'lucide-react'
import type { AgentAttentionReadState, AgentAttentionQueryInput, AgentWorkItem } from '@rainver/protocol'
import { AgentAttentionGroupSchema, AgentAttentionQuerySchema, AgentWorkIdentitySchema } from '@rainver/protocol'
import { agentAttentionApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import { formatDateTime, formatNumber } from '../../i18n/format'
import { cn } from '../../lib/utils'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { DatePicker } from '../../components/ui/date-picker'
import { EmptyState } from '../../components/ui/empty-state'
import { Label } from '../../components/ui/label'
import { PanelResizeHandle } from '../../components/ui/panel-resize-handle'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { Select } from '../../components/ui/select'
import { Skeleton } from '../../components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { WorkDetail } from './WorkDetail'
import { ConversationDetail } from './ConversationDetail'
import { ConversationTree, RecentConversations, treeRowKey } from './ConversationTree'
import { conversationTarget, transferFor, type ConversationTarget } from './WorkConversation'
import { WorkList } from './WorkList'
import { sameReadingRevision } from './readingSubjectKey'
import { AttentionControls, AttentionStatus } from './AttentionIndicators'
import { useAttention, useAttentionState } from './AgentAttentionProvider'
import { failureKind, useAgentWorkList } from './useAgentWorkList'
import { useNarrowViewport } from './useNarrowViewport'
import { useMobileConversation } from '../conversation/mobile/useMobileConversation'
import { useConversationSeam } from './useConversationSeam'
import { focusFirst, useFocusHandoff } from './useFocusHandoff'
import { ProjectFilter } from './ProjectFilter'
import type { ProjectChoice } from './projectChoices'
import { useListLayout } from './useListLayout'
import { useSpaceLabels } from './spaceLabels'

export default function AgentWorkPage() {
  const { userId } = useSpace()
  return <AgentWorkPageContent key={userId} userId={userId} />
}

/** One labelled filter in the list's collapsible filter panel. */
function Filter({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-1"><Label className="mb-0">{label}</Label>{children}</div>
}

function AgentWorkPageContent({ userId }: { userId: string }) {
  const { t } = useAppTranslation()
  const { spaces, spacesLoading, spacesError, reloadSpaces } = useSpace()
  const dock = useAssistantDock()
  const pending = useSidecarTransfer()
  const navigate = useNavigate()
  const location = useLocation()
  const incoming = location.state?.sidecar
  const [nonce, setNonce] = useState<string | undefined>(incoming)
  const [retryingSpaces, setRetryingSpaces] = useState(false)
  const [references, setReferences] = useState<Transfer | null>(null)
  const [personal, setPersonal] = useState<{ open: number; keyboard: boolean } | null>(null)
  const [restoreError, setRestoreError] = useState<'failed' | 'denied' | null>(null)
  const [restoreAttempt, setRestoreAttempt] = useState(0)
  const [recent, setRecent] = useState(false)
  const spaceLabel = useSpaceLabels()
  /** `?space=` opens the list already filtered to that Space (Home's per-Space entry). */
  const [query, setQuery] = useState<AgentAttentionQueryInput>(() => {
    const filtered = AgentAttentionQuerySchema.safeParse({ space_id: new URLSearchParams(location.search).get('space') ?? undefined })
    return { scope: 'mine', view: 'current', ...(filtered.success && filtered.data.space_id ? { space_id: filtered.data.space_id } : {}) }
  })
  const list = useAgentWorkList(query)
  /** The chosen Project (its name and Space label the filter); the query carries only its exact id. */
  const [project, setProject] = useState<ProjectChoice | null>(null)
  /** Says why a Space change removed the Project filter. */
  const [projectNotice, setProjectNotice] = useState<string | null>(null)
  const [sinceDraft, setSinceDraft] = useState('')
  const [selected, setSelectedWork] = useState<{
    source: AgentWorkItem; open: number; keyboard?: boolean; previewRead?: boolean
    restoredAt?: { revision: number; refreshToken: number; signal: AbortSignal }
  } | null>(null)
  /** A directory conversation without its own work; at most one of the two is open. */
  const [conversation, setConversation] = useState<{ target: ConversationTarget; open: number; keyboard?: boolean } | null>(null)
  const setSelected: typeof setSelectedWork = useCallback(value => { setPersonal(null); setConversation(null); setSelectedWork(value) }, [])
  /** The left column's view. Switching keeps the open item, its draft and the other view's state. */
  const [mode, setMode] = useState<'for_me' | 'all'>('for_me')
  const opened = selected ?? conversation ?? personal
  const [detailRevision, setDetailRevision] = useState(0)
  // An explicit refresh also retries the open detail's nested reads.
  const [detailRetry, setDetailRetry] = useState(0)
  const narrow = useNarrowViewport()
  // The desktop list column: dragged width and hidden state. Hiding keeps it mounted at its width,
  // so its views, filters, loaded pages and scroll positions are all kept.
  const layout = useListLayout(`rainver:agent-work:layout:${userId}`)
  /**
   * One pane at a time, list → detail → Back: on a phone, and on a desktop
   * whose frame cannot hold both panes' minimums (a narrow window with the
   * Global Rail expanded). Only phones also hand Shell chrome to the detail.
   */
  const single = narrow || !layout.fits
  const mobileDetail = narrow && Boolean(opened) && !spacesError
  const singleDetail = single && Boolean(opened)
  // Reuse the mobile conversation viewport: Shell chrome yields and the keyboard/safe areas size the detail.
  useMobileConversation(mobileDetail)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const attention = useAttentionState()
  const { soundPending } = useAttention()
  const lastVersion = useRef(attention.version)
  const restoration = useRef<AbortController | null>(null)
  // The directory's lists follow committed source changes at most every 10 s; its status marks are live.
  const [accessRevision, setAccessRevision] = useState(0)
  const [treeToken, setTreeToken] = useState(0)
  const treeRefreshed = useRef(0)
  const treeTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => {
    const changed = Boolean(lastVersion.current) && attention.version !== lastVersion.current
    // Either open detail rereads (and reverifies access) after committed source or ACL changes.
    // An in-flight restore must also discard a superseded authorization.
    if (changed && (opened || (restoration.current && !restoration.current.signal.aborted))) setDetailRevision(value => value + 1)
    if (changed && !treeTimer.current) treeTimer.current = setTimeout(() => {
      treeTimer.current = undefined
      treeRefreshed.current = Date.now()
      setTreeToken(value => value + 1)
    }, Math.max(0, treeRefreshed.current + 10_000 - Date.now()))
    lastVersion.current = attention.version
  }, [attention.version, opened])
  useEffect(() => () => clearTimeout(treeTimer.current), [])
  const opens = useRef(0)
  const storageKey = `rainver:agent-work:last-conversation:${userId}`
  const membership = JSON.stringify(spaces.map(space => space.id).sort())
  const stopped = useRef(false)
  // Rail and notification links can navigate here again without history state.
  // Only a new, live handoff can supersede the current selection or retry.
  useLayoutEffect(() => {
    if (!incoming || incoming === nonce || pending?.current?.nonce !== incoming) return
    restoration.current?.abort()
    setReferences(null)
    setSelected(null)
    setRestoreError(null)
    setNonce(incoming)
  }, [incoming, nonce, pending, setSelected])
  const pendingTransfer = useCallback(() => pending?.current && pending.current.nonce === nonce ? pending.current : null, [pending, nonce])
  const stopRestore = useCallback(() => {
    stopped.current = true
    restoration.current?.abort()
    const transfer = pendingTransfer()
    if (pending && transfer) pending.current = null
    setRestoreError(null)
    return transfer
  }, [pending, pendingTransfer])
  useEffect(() => {
    if (spacesLoading || spacesError === 'failed' || list.error === 'denied') return
    const transfer = pendingTransfer()
    if (!transfer && (stopped.current || opens.current)) return
    const unavailable = () => {
      stopRestore()
      if (transfer) setRestoreError('denied')
      else try { localStorage.removeItem(storageKey) } catch { /* Storage is optional. */ }
    }
    let target
    try {
      const requested = dock.requested?.current?.userId === userId
      const saved = transfer ?? (requested ? { personal: true } : JSON.parse(localStorage.getItem(storageKey) ?? 'null'))
      if (!saved) return
      if (saved.personal === true) {
        if (requested) try { localStorage.setItem(storageKey, JSON.stringify({ personal: true })) } catch { /* optional */ }
        returnTo.current = { attribute: 'data-assistant-row', key: 'personal', scrollTop: 0 }
        setPersonal({ open: ++opens.current, keyboard: false })
        return
      }
      if (!spaces.some(space => space.id === saved.spaceId)) return unavailable()
      if (typeof saved.sessionId === 'string') {
        const controller = new AbortController()
        restoration.current = controller
        setRestoreError(null)
        void readDirectory(saved.spaceId, userId, controller.signal, saved).then(({ entries, incomplete }) => {
          if (controller.signal.aborted) return
          const row = entries.find(entry => entry.session_id === saved.sessionId && entry.room_id === saved.roomId && entry.project_id === saved.projectId)
          if (!row) {
            if (!incomplete) unavailable()
            else if (transfer) setRestoreError('failed')
            return
          }
          openConversation({ ...row, title: row.title || t('agent_work.untitled_conversation') }, false)
        }).catch(error => {
          if (controller.signal.aborted) return
          if (failureKind(error) === 'denied') unavailable()
          else if (transfer) setRestoreError('failed')
        })
        return () => controller.abort()
      }
      const identity = AgentWorkIdentitySchema.safeParse(saved?.identity)
      if (!identity.success || identity.data.kind !== 'session' || typeof saved.spaceId !== 'string' || !saved.spaceId) return
      target = { ...identity.data, space_id: saved.spaceId }
    } catch { return }

    const controller = new AbortController()
    restoration.current = controller
    const restoredAt = { revision: detailRevision, refreshToken: detailRetry, signal: controller.signal }
    void agentAttentionApi.item(target, { signal: controller.signal }).then(source => {
      if (controller.signal.aborted || source.access_level !== 'full' || source.space_id !== target.space_id
        || !source.operations.some(operation => operation.kind === 'open_session' && operation.session_id === target.source_id && operation.space_id === target.space_id)) return
      // This exact item read already authorized the opening. A source
      // invalidation during the request still needs a fresh detail read.
      setSelected({ source, open: ++opens.current, restoredAt })
    }).catch(error => {
      if (controller.signal.aborted || failureKind(error) !== 'denied') return
      try { localStorage.removeItem(storageKey) } catch { /* Storage is optional. */ }
    })
    return () => controller.abort()
  }, [storageKey, spacesLoading, spacesError, membership, restoreAttempt, stopRestore]) // eslint-disable-line react-hooks/exhaustive-deps -- restore once, after membership
  const restoredAt = selected?.restoredAt
  const restored = restoredAt?.revision === detailRevision && restoredAt.refreshToken === detailRetry && !restoredAt.signal.aborted
  const sourceSpace = conversation?.target.space_id ?? selected?.source.space_id
  const lostSpace = Boolean(sourceSpace && !spaces.some(space => space.id === sourceSpace))
  useEffect(() => {
    if (spacesLoading || spacesError === 'failed') return
    if (lostSpace) setSelected(null)
    if (references && !spaces.some(space => space.id === references.spaceId)) setReferences(null)
  }, [lostSpace, setSelected, references, spaces, spacesLoading, spacesError])
  const root = useRef<HTMLDivElement>(null)
  const listRoot = useRef<HTMLDivElement>(null)
  const recentRoot = useRef<HTMLDivElement>(null)
  const treeRoot = useRef<HTMLDivElement>(null)
  const detailRoot = useRef<HTMLElement>(null)
  const detailRef = useConversationSeam(detailRoot)
  const assistantButton = useRef<HTMLButtonElement>(null)
  const filtersToggle = useRef<HTMLButtonElement>(null)
  /** The opened row (by its data attribute) and list scroll, restored when Back returns to the list. */
  const returnTo = useRef<{ attribute: 'data-work-row' | 'data-tree-row' | 'data-assistant-row'; key: string; scrollTop: number } | null>(null)
  const activeRoot = () => (mode === 'for_me' ? listRoot : recent ? recentRoot : treeRoot).current
  const returning = useRef(false)
  useEffect(() => {
    // Access recovery must not implicitly reopen a fresh reading lifetime.
    if (list.error === 'denied') {
      stopRestore()
      setReferences(null)
      if (!personal) setSelected(null)
    }
  }, [list.error, setSelected, personal, stopRestore])
  /** Focuses the opened row, found again by its key (a refresh may have replaced it), else the first row or the Filters toggle. */
  const focusOpenedRow = (preventScroll: boolean) => {
    const target = returnTo.current
    if (target?.attribute === 'data-assistant-row') {
      assistantButton.current?.focus({ preventScroll })
      return
    }
    const rows = [...(activeRoot()?.querySelectorAll<HTMLButtonElement>(mode === 'all' ? '[data-tree-nav]' : '[data-work-row]') ?? [])]
    const row = target && rows.find(candidate => candidate.getAttribute(target.attribute) === target.key)
    if (row) row.focus({ preventScroll })
    else (rows[0] ?? (mode === 'all' ? null : filtersToggle.current))?.focus()
  }
  useEffect(() => {
    if (opened || !returning.current) return
    returning.current = false
    // With one pane the list was hidden while the detail was open, so its scroll comes back too;
    // a list beside the detail keeps wherever the person scrolled it.
    const list = activeRoot()
    if (single && list && returnTo.current) list.scrollTop = returnTo.current.scrollTop
    focusOpenedRow(true)
  }, [opened]) // eslint-disable-line react-hooks/exhaustive-deps -- runs when the detail closes
  const listHidden = !single && layout.collapsed
  const listVisible = !listHidden && !singleDetail
  useEffect(() => {
    if (restoreError) layout.setCollapsed(false)
  }, [restoreError, layout.setCollapsed])
  const showDirectory = (view: 'for_me' | 'all', showRecent = false) => {
    // Browsing another tab supersedes automatic restore. An explicit sidecar
    // handoff can still finish or be retried until another target is chosen.
    if (!restoreError && !pendingTransfer()) stopRestore()
    setRecent(showRecent)
    setMode(view)
  }
  const expandButton = useRef<HTMLButtonElement>(null)
  const collapseButton = useRef<HTMLButtonElement>(null)
  /** Where focus goes once the list was hidden or shown: the toggle that replaced the focused one, or the opened row. */
  const listFocus = useRef<'expand' | 'collapse' | 'row' | null>(null)
  const [listFocusToken, setListFocusToken] = useState(0)
  const showList = (show: boolean, focus: 'expand' | 'collapse' | 'row') => {
    listFocus.current = focus
    layout.setCollapsed(!show)
    setListFocusToken(value => value + 1)
  }
  useLayoutEffect(() => {
    const focus = listFocus.current
    listFocus.current = null
    if (focus === 'expand') expandButton.current?.focus()
    else if (focus === 'collapse') collapseButton.current?.focus()
    else if (focus === 'row') focusOpenedRow(false)
  }, [listFocusToken]) // eslint-disable-line react-hooks/exhaustive-deps -- runs after a list toggle rendered
  // Crossing 48rem, or the frame width that holds both panes, with a work open
  // hides the list (and on a phone the page header), or shows them again.
  // Focus on a control that disappears moves to the detail's Back, or after
  // widening to the opened row; the detail header hands over its own actions,
  // and focus anywhere else stays where it is.
  const openKey = conversation ? treeRowKey(conversation.target.space_id, conversation.target.session_id) : selected?.source.work_key
  // The single-pane Back is the page's too: with both panes there is no Back, the list beside the detail takes its place.
  useFocusHandoff(String(singleDetail), element => root.current?.contains(element)
    && (!element.closest('[data-detail-action],[data-detail-menu]') || element.closest('[data-detail-action="back"]')) ? 'page' : null, () => {
    const row = returnTo.current?.attribute === 'data-assistant-row' ? assistantButton.current
      : !singleDetail && returnTo.current ? activeRoot()?.querySelector(`[${returnTo.current.attribute}="${CSS.escape(returnTo.current.key)}"]`) : null
    focusFirst([row, expandButton.current, detailRoot.current?.querySelector('[data-detail-action="back"]'), detailRoot.current?.querySelector('[data-detail-title]')])
  })
  // Pointer opens and restored work announce the heading. Keyboard opens keep Back actionable.
  useEffect(() => {
    if (singleDetail) {
      const target = opened?.keyboard ? '[data-mobile-conversation-header] button' : '[data-detail-title]'
      detailRoot.current?.querySelector<HTMLElement>(target)?.focus({ preventScroll: true })
    }
  }, [opened?.open]) // eslint-disable-line react-hooks/exhaustive-deps -- only a new open hands focus over
  const filter = (next: AgentAttentionQueryInput) => {
    const value = { ...query, ...next }
    if (JSON.stringify(value) === JSON.stringify(query)) return
    if (!pendingTransfer()) stopRestore()
    setSelected(null)
    setQuery(value)
  }
  const readStateChanged = useCallback((state: AgentAttentionReadState) => {
    if (selected) list.update(selected.source.work_key, state)
  }, [selected, list.update])
  const selectedOpen = selected?.open
  const cancelReadPreview = useCallback(() => {
    setSelectedWork(current => current?.open === selectedOpen && current?.previewRead ? { ...current, previewRead: false } : current)
  }, [selectedOpen])
  const opening = selected?.previewRead ? selected.source : undefined
  const current = opening && list.page?.items.find(item => item.work_key === opening.work_key)
  const previewReadKey = opening && current && !current.runs_next_cursor && current.read_states.some(state => state.unread)
    && current.read_states.every(state => !state.unread || opening.read_states.some(old =>
      old.unread && old.state_version === state.state_version && sameReadingRevision(old.subject, state.subject)))
    ? current.work_key : undefined
  const close = useCallback(() => {
    returning.current = true
    setSelected(null)
  }, [setSelected])
  const refused = useCallback(() => {
    setReferences(null)
    setAccessRevision(value => value + 1)
    setTreeToken(value => value + 1)
  }, [])
  const changed = useCallback(() => { void list.refresh(); setDetailRevision(value => value + 1) }, [list.refresh])
  const refresh = useCallback(() => { void list.refresh(); setDetailRetry(value => value + 1); setTreeToken(value => value + 1) }, [list.refresh])
  const unread = useCallback(() => {
    // "Mark unread and return" returns to a shown desktop list.
    if (!single) layout.setCollapsed(false)
    close()
    setSinceDraft('')
    setQuery(current => ({ ...current, view: 'current', since: undefined, until: undefined }))
    void list.refresh()
  }, [close, list.refresh, layout.setCollapsed, single])
  const openWork = useCallback((source: AgentWorkItem, keyboard: boolean, attribute: 'data-work-row' | 'data-tree-row' = 'data-work-row', key = source.work_key) => {
    const transfer = stopRestore()
    setReferences(value => transferFor(transfer ?? value, conversationTarget(source)))
    if (source.identity.kind === 'session' && source.access_level === 'full' && source.operations.some(operation => operation.kind === 'open_session')) {
      try {
        localStorage.setItem(storageKey, JSON.stringify({ identity: source.identity, spaceId: source.space_id }))
      } catch { /* Storage is optional. */ }
    }
    returnTo.current = { attribute, key, scrollTop: activeRoot()?.scrollTop ?? 0 }
    setSelected({ source, open: ++opens.current, keyboard,
      previewRead: source.access_level === 'full' && !source.runs_next_cursor && source.operations.some(operation => operation.kind === 'open_session')
        && source.read_states.some(state => state.unread && state.subject.kind === 'message') })
  }, [storageKey, setSelected, stopRestore, mode, recent]) // eslint-disable-line react-hooks/exhaustive-deps -- activeRoot reads refs
  const openConversation = useCallback((target: ConversationTarget, keyboard: boolean) => {
    const transfer = stopRestore()
    if (target.notebook_chat && target.project_id) {
      navigate(spacePath(target.space_id, `/projects/${encodeURIComponent(target.project_id)}/notes?notebookSession=${encodeURIComponent(target.session_id)}`))
      return
    }
    setReferences(value => transferFor(transfer ?? value, target))
    const key = treeRowKey(target.space_id, target.session_id)
    returnTo.current = { attribute: 'data-tree-row', key, scrollTop: activeRoot()?.scrollTop ?? 0 }
    setPersonal(null)
    try {
      localStorage.setItem(storageKey, JSON.stringify({ spaceId: target.space_id, projectId: target.project_id, roomId: target.room_id, sessionId: target.session_id }))
    } catch { /* Storage is optional. */ }
    setSelectedWork(null)
    setConversation({ target, open: ++opens.current, keyboard })
  }, [storageKey, stopRestore, mode, recent]) // eslint-disable-line react-hooks/exhaustive-deps -- activeRoot reads refs
  const openTreeWork = useCallback((source: AgentWorkItem, keyboard: boolean) => {
    const target = source.operations.find(operation => operation.kind === 'open_session')
    openWork(source, keyboard, 'data-tree-row', target?.kind === 'open_session' ? treeRowKey(source.space_id, target.session_id) : source.work_key)
  }, [openWork])
  const keyboard = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement
    if (event.defaultPrevented || !root.current?.contains(target)) return
    if (target.closest('[role="dialog"],[role="menu"],[role="listbox"],[role="option"],[role="menuitem"]')) return
    if (target.closest('input,textarea,select,[contenteditable="true"],[role="textbox"],[aria-haspopup]') || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const rows = [...(activeRoot()?.querySelectorAll<HTMLButtonElement>(mode === 'all' ? '[data-tree-nav]' : '[data-work-row]') ?? [])]
      if (!rows.length || listHidden || detailRoot.current?.contains(target)) return
      const current = rows.indexOf(target as HTMLButtonElement)
      const next = Math.max(0, Math.min(rows.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)))
      event.preventDefault()
      rows[next].focus()
    } else if (event.key === 'r' && opened) {
      const editor = detailRoot.current?.querySelector<HTMLElement>('textarea,[contenteditable="true"]')
      if (editor) { event.preventDefault(); editor.focus() }
    } else if (event.key === 'u' && selected) {
      const button = detailRoot.current?.querySelector<HTMLButtonElement>('[data-work-unread]')
      if (button) { event.preventDefault(); button.click() }
    } else if (event.key === 'Escape' && opened) {
      // One pane returns to the list. With both panes the list is beside the
      // detail, so focus returns to the opened row (showing a hidden list) and
      // the conversation, its draft and scroll stay open.
      if (single) close()
      else { event.preventDefault(); showList(true, 'row') }
    }
  }
  // With the list hidden, Escape still returns when focus has fallen back to the document body.
  useEffect(() => {
    if (!singleDetail) return
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && event.target === document.body) close()
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [singleDetail, close])
  const groupOptions = [{ value: '', label: t('agent_work.all_groups') }, ...AgentAttentionGroupSchema.options.map(group => ({ value: group, label: t(`agent_work.groups.${group}`) }))]
  const activeFilters = [query.scope === 'all_visible', query.space_id, query.project_id, query.group, query.view === 'history', query.since].filter(Boolean).length
  const filtersSummary = [t('agent_work.filters'), t(query.scope === 'all_visible' ? 'agent_work.all_visible' : 'agent_work.mine'), t(query.view === 'history' ? 'agent_work.history' : 'agent_work.current')].join(' · ')
  const openSession = selected?.source.operations.find(operation => operation.kind === 'open_session')
  const treeSelectedKey = conversation ? openKey : openSession?.kind === 'open_session' ? treeRowKey(openSession.space_id, openSession.session_id) : undefined
  if (spacesLoading) return <p role="status" className="p-3 text-sm text-muted-foreground md:p-6">{t('agent_work.loading')}</p>
  if (spacesError === 'denied') return <p role="alert" className="p-3 text-sm text-destructive md:p-6">{t('agent_work.tree_denied')}</p>
  if (spacesError) return <div className="reading-touch flex flex-wrap items-center gap-2 p-3 md:p-6" role="alert">
    <span className="text-sm text-destructive">{t('agent_work.spaces_failed')}</span>
    <Button size="sm" variant="outline" disabled={retryingSpaces} onClick={async () => {
      setRetryingSpaces(true)
      try { await reloadSpaces() } finally { setRetryingSpaces(false) }
    }}>{t('agent_work.retry')}</Button>
  </div>
  return <div ref={root} data-conversation-shortcut-context={opened ? '' : undefined} className={cn('flex h-full min-h-0 flex-col', mobileDetail ? 'gap-0 p-0' : 'gap-1 px-3 py-1 md:gap-4 md:p-6')} onKeyDown={keyboard}>
    {!mobileDetail && <>
      <header className="reading-touch flex shrink-0 items-center justify-between gap-3 border-b border-border pb-1 md:pb-3">
        <div className="flex min-w-0 items-center gap-3">
          {!narrow && <div
            className="flex size-9 shrink-0 items-center justify-center rounded-lg"
            style={{
              background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
              border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
            }}
          >
            <MessagesSquare className="size-4 text-accent-foreground" />
          </div>}
          <div className="min-w-0">
            <h1 className="text-xl font-semibold tracking-tight">{t('agent_work.title')}</h1>
            <p className="truncate text-xs text-muted-foreground">
              {!narrow && t('agent_work.subtitle')}
              {!narrow && list.page && ' · '}
              {list.page && t('agent_work.as_of', { time: formatDateTime(list.page.as_of) })}
            </p>
            {narrow && <div className="mt-1 flex flex-wrap gap-1"><AttentionStatus /></div>}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!narrow && <AttentionStatus />}
          <Popover open={notificationsOpen} onOpenChange={setNotificationsOpen}>
            <PopoverTrigger asChild>
              <Button size="sm" variant="ghost" className="gap-1.5"
                aria-label={narrow ? t('agent_work.notification_settings') : undefined} title={narrow ? t('agent_work.notification_settings') : undefined}>
                <Bell className="size-3.5" />{!narrow && t('agent_work.notification_settings')}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" aria-label={t('agent_work.notification_settings')} className="reading-touch w-64">
              <AttentionControls status={false} />
            </PopoverContent>
          </Popover>
          <Button size="sm" variant="outline" className="gap-1.5" disabled={list.loading} aria-label={narrow ? t('agent_work.refresh') : undefined} title={narrow ? t('agent_work.refresh') : undefined} onClick={refresh}>
            <RefreshCw className="size-3.5" />{!narrow && t('agent_work.refresh')}
          </Button>
        </div>
      </header>
      {!notificationsOpen && soundPending && <p role="status" className="shrink-0 text-xs text-muted-foreground">{t('agent_work.sound_pending')}</p>}
      {list.error && <p role="alert" className="shrink-0 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{t(`agent_work.${list.error}`)}</p>}
    </>}
    {/* One workspace frame: list and detail share its border. On a desktop one draggable line divides them,
        and hiding the list keeps it mounted at its width (invisible), so nothing in it is reset. */}
    <div ref={layout.frameRef} className={cn('flex min-h-0 flex-1 overflow-hidden bg-card', !mobileDetail && 'rounded-xl border border-border')}>
      <div id="agent-work-list" inert={listHidden} className={cn('flex min-h-0 flex-col bg-muted/50', single ? 'min-w-0 flex-1' : 'shrink-0 overflow-hidden', single && opened && 'hidden', listHidden && 'invisible')}
        style={single ? undefined : { width: listHidden ? 0 : layout.width }}>
        <Tabs value={mode} onValueChange={value => showDirectory(value as 'for_me' | 'all')} className="flex min-h-0 flex-1 flex-col" style={single ? undefined : { width: layout.width }}>
          {/* One toolbar row: the view switch, and the For me filters toggle beside it. */}
          <div data-work-list-header className={cn('reading-touch flex shrink-0 items-center gap-1.5 border-b border-border px-2', single ? 'py-0.5' : 'h-14')}>
            <TabsList aria-label={t('agent_work.list_views')} className="grid h-auto min-w-0 flex-1 grid-cols-2">
              <TabsTrigger value="for_me" className="min-w-0 gap-1.5 px-2">
                <span className="truncate">{t('agent_work.for_me')}</span>
                {attention.needsYou > 0 && <Badge variant="warning" aria-hidden="true">{formatNumber(attention.needsYou)}</Badge>}
                {attention.unread > 0 && <Badge aria-hidden="true">{formatNumber(attention.unread)}</Badge>}
                {(attention.needsYou > 0 || attention.unread > 0) && <span className="sr-only">{t('agent_work.node_counts', { needs: formatNumber(attention.needsYou), unread: formatNumber(attention.unread) })}</span>}
              </TabsTrigger>
              <TabsTrigger value="all" onClick={() => setRecent(false)} className="min-w-0 px-2"><span className="truncate">{t('agent_work.all_conversations')}</span></TabsTrigger>
            </TabsList>
            {mode === 'for_me' && <Button ref={filtersToggle} size="sm" variant="ghost" className="shrink-0 gap-1 px-2" aria-expanded={filtersOpen} aria-controls={filtersOpen ? 'agent-work-filters' : undefined}
              title={filtersSummary} onClick={() => setFiltersOpen(value => !value)}>
              <SlidersHorizontal className="size-3.5" aria-hidden="true" /><span className="sr-only">{t('agent_work.filters')}</span>
              {activeFilters > 0 && <><Badge variant="muted" aria-hidden="true">{formatNumber(activeFilters)}</Badge><span className="sr-only">{t('agent_work.active_filters', { number: formatNumber(activeFilters) })}</span></>}
              <ChevronDown className={cn('size-3.5 transition-transform', filtersOpen && 'rotate-180')} aria-hidden="true" />
            </Button>}
            {!single && <Button ref={collapseButton} size="icon-sm" variant="ghost" className="shrink-0" aria-controls="agent-work-list"
              aria-label={t('agent_work.list_collapse')} title={t('agent_work.list_collapse')} onClick={() => showList(false, 'expand')}>
              <PanelLeftClose className="size-4" aria-hidden="true" />
            </Button>}
          </div>
          <div className="reading-touch flex shrink-0 items-center gap-1 border-b border-border px-2 py-0.5">
            <Button ref={assistantButton} data-assistant-row="personal" variant={personal ? 'secondary' : 'ghost'} size="sm" className="min-w-0 flex-1 justify-start px-2"
              aria-current={personal ? 'true' : undefined} onClick={event => {
                stopRestore()
                setReferences(null)
                returnTo.current = { attribute: 'data-assistant-row', key: 'personal', scrollTop: activeRoot()?.scrollTop ?? 0 }
                setSelected(null)
                setPersonal({ open: ++opens.current, keyboard: event.detail === 0 })
                try { localStorage.setItem(storageKey, JSON.stringify({ personal: true })) } catch { /* Optional */ }
              }}>
              <Bot className="size-4 shrink-0" /><span className="truncate">{t('personal_assistant.title')}</span>
              {dock.unread && <Badge>{t('agent_work.unread')}</Badge>}
            </Button>
            <DirectChatPicker />
            <Button size="sm" variant={recent ? 'secondary' : 'ghost'} aria-pressed={recent} aria-label={t('agent_work.recent_title')}
              onClick={() => showDirectory('all', !recent)}>
              <History className="size-4" />{t('agent_work.recent')}
            </Button>
          </div>
          {restoreError && <div role="alert" className="reading-touch flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-sm text-destructive">
            <span className="min-w-0 flex-1">{t(restoreError === 'denied' ? 'agent_work.tree_denied' : 'agent_work.expand_failed')}</span>
            {restoreError === 'failed' && <Button size="sm" variant="outline" onClick={() => setRestoreAttempt(value => value + 1)}>{t('agent_work.retry')}</Button>}
          </div>}
          <TabsContent value="for_me" forceMount className="mt-0 flex min-h-0 flex-1 flex-col focus-visible:ring-inset focus-visible:ring-offset-0 data-[state=inactive]:hidden">
            {filtersOpen && <div id="agent-work-filters" role="group" aria-label={t('agent_work.filters')} className="grid shrink-0 grid-cols-2 gap-2 border-b border-border p-3">
              <Filter label={t('agent_work.scope')}>
                <Select ariaLabel={t('agent_work.scope')} value={query.scope ?? 'mine'} onChange={value => filter({ scope: value as 'mine' | 'all_visible' })}
                  options={[{ value: 'mine', label: t('agent_work.mine') }, { value: 'all_visible', label: t('agent_work.all_visible') }]} />
              </Filter>
              <Filter label={t('agent_work.view')}>
                <Select ariaLabel={t('agent_work.view')} value={query.view ?? 'current'} onChange={value => { setSinceDraft(''); filter({ view: value as 'current' | 'history', since: undefined, until: undefined }) }}
                  options={[{ value: 'current', label: t('agent_work.current') }, { value: 'history', label: t('agent_work.history') }]} />
              </Filter>
              <Filter label={t('agent_work.space')}>
                <Select ariaLabel={t('agent_work.space')} value={query.space_id ?? ''} onChange={value => {
                  // A Project in the newly chosen Space (or any Space) stays chosen; one elsewhere cannot match, so it is cleared and said so.
                  const keep = project && (!value || project.spaceId === value)
                  setProjectNotice(project && !keep ? t('agent_work.project_cleared_space', { project: project.name }) : null)
                  if (!keep) setProject(null)
                  filter({ space_id: value || undefined, project_id: keep ? project.id : undefined })
                }}
                  options={[{ value: '', label: t('agent_work.all_spaces') }, ...spaces.map(space => ({ value: space.id, label: spaceLabel(space.id) ?? space.name }))]} />
              </Filter>
              <Filter label={t('agent_work.group')}>
                <Select ariaLabel={t('agent_work.group')} value={query.group ?? ''} onChange={value => filter({ group: value as AgentAttentionQueryInput['group'] || undefined })} options={groupOptions} />
              </Filter>
              <Filter label={t('agent_work.project_filter')}>
                <ProjectFilter spaceId={query.space_id} value={project} onChange={choice => {
                  setProject(choice)
                  setProjectNotice(null)
                  filter({ project_id: choice?.id })
                }} />
              </Filter>
              {query.view === 'history' && <Filter label={t('agent_work.since')}>
                <DatePicker portal ariaLabel={t('agent_work.since')} value={sinceDraft} onChange={value => { setSinceDraft(value); filter({ since: value ? new Date(`${value}T00:00:00`).toISOString() : undefined }) }} />
              </Filter>}
              {projectNotice && <p role="status" className="col-span-2 text-xs text-muted-foreground">{projectNotice}</p>}
            </div>}
            <div ref={listRoot} role="region" aria-label={t('agent_work.list')} className="min-h-0 flex-1 overflow-auto overscroll-y-contain">
              {!list.page && list.loading && <div role="status" aria-label={t('agent_work.loading')} className="space-y-3 p-3">
                <Skeleton className="h-20 w-full" /><Skeleton className="h-20 w-full" /><Skeleton className="h-20 w-full" />
              </div>}
              {list.page && <>
                {list.page.items.length === 0 && <EmptyState title={t('agent_work.empty')} />}
                <WorkList page={list.page} group={query.group} selectedKey={selected?.source.work_key} previewReadKey={previewReadKey} onOpen={(source, keyboard) => openWork(source, keyboard)} />
                {list.page.next_cursor && <div className="p-3"><Button size="sm" variant="outline" disabled={list.loading} onClick={() => void list.refresh(list.page!.next_cursor!)}>{t('agent_work.load_more')}</Button></div>}
              </>}
            </div>
          </TabsContent>
          <TabsContent value="all" forceMount className="mt-0 flex min-h-0 flex-1 flex-col focus-visible:ring-inset focus-visible:ring-offset-0 data-[state=inactive]:hidden">
            <div ref={treeRoot} hidden={recent} role="region" aria-label={t('agent_work.all_conversations')} className="reading-touch min-h-0 flex-1 overflow-auto overscroll-y-contain">
              {list.error !== 'denied' && <ConversationTree active={mode === 'all' && !recent && listVisible} refreshToken={treeToken} selectedKey={treeSelectedKey} onOpenConversation={openConversation} onOpenWork={openTreeWork} />}
            </div>
            {recent && list.error !== 'denied' && <div ref={recentRoot} role="region" aria-label={t('agent_work.recent_title')} className="reading-touch min-h-0 flex-1 overflow-auto overscroll-y-contain">
              <RecentConversations key={JSON.stringify([membership, accessRevision])} active={listVisible} refreshToken={treeToken} selectedKey={treeSelectedKey} onOpenConversation={openConversation} onOpenWork={openTreeWork} />
            </div>}
          </TabsContent>
        </Tabs>
      </div>
      {!single && !listHidden && <PanelResizeHandle label={t('agent_work.list_resize')} width={layout.width} min={layout.min} max={layout.max} side="left"
        controls="agent-work-list" onChange={layout.setWidth} onToggle={() => showList(false, 'expand')}
        className="relative z-10 w-px shrink-0 bg-border outline-none transition-colors before:absolute before:inset-y-0 before:-left-1 before:-right-1 before:content-[''] hover:bg-primary/60 focus-visible:bg-primary focus-visible:ring-2 focus-visible:ring-ring" />}
      {/* The hidden list's restore entry stays in the frame's left edge with the For me counts. */}
      {listHidden && <div className="reading-touch flex w-10 shrink-0 flex-col items-center gap-1.5 border-r border-border py-2">
        <Button ref={expandButton} size="icon-sm" variant="outline" aria-controls="agent-work-list" aria-label={t('agent_work.list_expand')} title={t('agent_work.list_expand')}
          onClick={() => showList(true, 'collapse')}>
          <PanelLeftOpen className="size-4" aria-hidden="true" />
        </Button>
        {attention.needsYou > 0 && <Badge variant="warning" aria-hidden="true" title={t('agent_work.needs_action')}>{formatNumber(attention.needsYou)}</Badge>}
        {attention.unread > 0 && <Badge aria-hidden="true" title={t('agent_work.unread')}>{formatNumber(attention.unread)}</Badge>}
        {(attention.needsYou > 0 || attention.unread > 0) && <span className="sr-only">{t('agent_work.node_counts', { needs: formatNumber(attention.needsYou), unread: formatNumber(attention.unread) })}</span>}
      </div>}
      <TransferredDraft.Provider value={{ value: references, update: setReferences }}>
      <aside ref={detailRef} data-work-detail={opened ? '' : undefined} data-conversation-shortcut-active={opened && list.error !== 'denied' ? '' : undefined} className={cn('min-h-0 min-w-0 flex-1', singleDetail ? 'flex flex-col overflow-hidden' : 'overflow-auto', single && !opened && 'hidden')} aria-label={t('agent_work.detail')}>
        {personal ? <div className="flex h-full min-h-0 flex-col">
          <div data-mobile-conversation-header className="flex shrink-0 items-center gap-2 border-b border-border p-2">
            <Button size="icon" variant="ghost" onClick={close} aria-label={t('agent_work.back')}><ArrowLeft className="size-4" /></Button>
            <h2 tabIndex={-1} data-detail-title className="text-sm font-semibold">{t('personal_assistant.title')}</h2>
            <span className="text-xs text-muted-foreground">{t('agent_work.private_chat')}</span>
          </div>
          <div className="flex min-h-0 flex-1 flex-col" ref={dock.mount} />
        </div> : selected && !lostSpace && list.error !== 'denied'
          ? <WorkDetail onDenied={refused} key={selected.open} source={selected.source} revision={detailRevision} refreshToken={detailRetry}
            restored={restored} compact={single} listError={mobileDetail ? list.error : null}
            loading={list.loading} onRefresh={refresh} onClose={close} onUnread={unread} onChanged={changed} onReadState={readStateChanged} onReadPreviewCancelled={cancelReadPreview} />
          : conversation && !lostSpace && list.error !== 'denied'
          ? <ConversationDetail onDenied={refused} key={conversation.open} target={conversation.target} compact={single} loading={list.loading} listError={mobileDetail ? list.error : null}
            revision={detailRevision} refreshToken={detailRetry} onRefresh={refresh} onClose={close} onChanged={changed} />
          : <EmptyState className="h-full" title={t(opened ? `agent_work.${list.error}` : 'agent_work.choose')} />}
      </aside>
      </TransferredDraft.Provider>
    </div>
  </div>
}
