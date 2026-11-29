import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Bell, Bot, ChevronDown, RefreshCw, SlidersHorizontal } from 'lucide-react'
import type { AgentAttentionReadState, AgentAttentionQueryInput, AgentWorkItem } from '@rainver/protocol'
import { AgentAttentionGroupSchema, AgentWorkIdentitySchema } from '@rainver/protocol'
import { agentAttentionApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import { formatDateTime, formatNumber } from '../../i18n/format'
import { cn } from '../../lib/utils'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { DatePicker } from '../../components/ui/date-picker'
import { EmptyState } from '../../components/ui/empty-state'
import { Input } from '../../components/ui/input'
import { Label } from '../../components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { Select } from '../../components/ui/select'
import { Skeleton } from '../../components/ui/skeleton'
import { WorkDetail } from './WorkDetail'
import { WorkList } from './WorkList'
import { AttentionControls, AttentionStatus } from './AttentionIndicators'
import { useAttention, useAttentionState } from './AgentAttentionProvider'
import { failureKind, useAgentWorkList } from './useAgentWorkList'
import { useNarrowViewport } from './useNarrowViewport'
import { useMobileConversation } from '../conversation/mobile/useMobileConversation'
import { focusFirst, useFocusHandoff } from './useFocusHandoff'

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
  const { spaces } = useSpace()
  const [query, setQuery] = useState<AgentAttentionQueryInput>({ scope: 'mine', view: 'current' })
  const list = useAgentWorkList(query)
  const [projectDraft, setProjectDraft] = useState('')
  const [sinceDraft, setSinceDraft] = useState('')
  const [selected, setSelected] = useState<{ source: AgentWorkItem; open: number } | null>(null)
  const [detailRevision, setDetailRevision] = useState(0)
  // An explicit refresh also retries the open detail's nested reads.
  const [detailRetry, setDetailRetry] = useState(0)
  const narrow = useNarrowViewport()
  const mobileDetail = narrow && Boolean(selected)
  // Reuse the mobile conversation viewport: Shell chrome yields and the keyboard/safe areas size the detail.
  useMobileConversation(mobileDetail)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const attention = useAttentionState()
  const { soundPending } = useAttention()
  const lastVersion = useRef(attention.version)
  useEffect(() => {
    if (lastVersion.current && attention.version !== lastVersion.current && selected) setDetailRevision(value => value + 1)
    lastVersion.current = attention.version
  }, [attention.version, selected])
  const opens = useRef(0)
  const storageKey = `rainver:agent-work:last-conversation:${userId}`
  const restoration = useRef<AbortController | null>(null)
  useEffect(() => {
    let target
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
      const identity = AgentWorkIdentitySchema.safeParse(saved?.identity)
      if (!identity.success || identity.data.kind !== 'session' || typeof saved.spaceId !== 'string' || !saved.spaceId) return
      target = { ...identity.data, space_id: saved.spaceId }
    } catch { return }

    const controller = new AbortController()
    restoration.current = controller
    void agentAttentionApi.item(target, { signal: controller.signal }).then(source => {
      if (controller.signal.aborted || source.access_level !== 'full' || !source.operations.some(operation => operation.kind === 'open_session')) return
      setSelected({ source, open: ++opens.current })
    }).catch(error => {
      if (controller.signal.aborted || failureKind(error) !== 'denied') return
      try { localStorage.removeItem(storageKey) } catch { /* Storage is optional. */ }
    })
    return () => controller.abort()
  }, [storageKey])
  const root = useRef<HTMLDivElement>(null)
  const listRoot = useRef<HTMLDivElement>(null)
  const detailRoot = useRef<HTMLElement>(null)
  const filtersToggle = useRef<HTMLButtonElement>(null)
  /** The opened work's key and list scroll, restored when Back returns to the list. */
  const returnTo = useRef<{ key: string; scrollTop: number } | null>(null)
  const returning = useRef(false)
  useEffect(() => {
    // Access recovery must not implicitly reopen a fresh reading lifetime.
    if (list.error === 'denied') {
      restoration.current?.abort()
      setSelected(null)
    }
  }, [list.error])
  useEffect(() => {
    if (selected || !returning.current) return
    returning.current = false
    // The row is found again by its work key: a refresh may have replaced it,
    // and on a phone the list was hidden while the detail was open.
    const target = returnTo.current
    const list = listRoot.current
    if (list && target) list.scrollTop = target.scrollTop
    const rows = [...(list?.querySelectorAll<HTMLButtonElement>('[data-work-row]') ?? [])]
    const row = target && rows.find(candidate => candidate.dataset.workRow === target.key)
    if (row) row.focus({ preventScroll: true })
    else (rows[0] ?? filtersToggle.current)?.focus()
  }, [selected])
  // Crossing 48rem with a work open hides the list and page header (or shows
  // them again). Focus on a control that disappears moves to the detail's Back,
  // or after widening to the opened row; the detail header hands over its own
  // actions, and focus anywhere else stays where it is.
  useFocusHandoff(String(mobileDetail), element => root.current?.contains(element) && !element.closest('[data-detail-action],[data-detail-menu]') ? 'page' : null, () => {
    const row = !mobileDetail && selected ? listRoot.current?.querySelector(`[data-work-row="${CSS.escape(selected.source.work_key)}"]`) : null
    focusFirst([row, detailRoot.current?.querySelector('[data-detail-action="back"]')])
  })
  // A phone shows only the detail: focus moves into it (its Back control) on every open.
  useEffect(() => {
    if (mobileDetail) detailRoot.current?.querySelector<HTMLElement>('[data-mobile-conversation-header] button')?.focus({ preventScroll: true })
  }, [selected?.open]) // eslint-disable-line react-hooks/exhaustive-deps -- only a new open hands focus over
  const filter = (next: AgentAttentionQueryInput) => {
    const value = { ...query, ...next }
    if (JSON.stringify(value) === JSON.stringify(query)) return
    restoration.current?.abort()
    setSelected(null)
    setQuery(value)
  }
  const readStateChanged = useCallback((state: AgentAttentionReadState) => {
    if (selected) list.update(selected.source.work_key, state)
  }, [selected, list.update])
  const close = useCallback(() => {
    returning.current = true
    setSelected(null)
  }, [])
  const changed = useCallback(() => { void list.refresh(); setDetailRevision(value => value + 1) }, [list.refresh])
  const refresh = useCallback(() => { void list.refresh(); setDetailRetry(value => value + 1) }, [list.refresh])
  const unread = useCallback(() => {
    close()
    setSinceDraft('')
    setQuery(current => ({ ...current, view: 'current', since: undefined, until: undefined }))
    void list.refresh()
  }, [close, list.refresh])
  const keyboard = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement
    if (event.defaultPrevented || !root.current?.contains(target)) return
    if (target.closest('[role="dialog"],[role="menu"],[role="listbox"],[role="option"],[role="menuitem"]')) return
    if (target.closest('input,textarea,select,[contenteditable="true"],[role="textbox"],[aria-haspopup]') || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const rows = [...(listRoot.current?.querySelectorAll<HTMLButtonElement>('[data-work-row]') ?? [])]
      if (!rows.length || detailRoot.current?.contains(target)) return
      const current = rows.indexOf(target as HTMLButtonElement)
      const next = Math.max(0, Math.min(rows.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)))
      event.preventDefault()
      rows[next].focus()
    } else if (event.key === 'r' && selected) {
      const editor = detailRoot.current?.querySelector<HTMLElement>('textarea,[contenteditable="true"]')
      if (editor) { event.preventDefault(); editor.focus() }
    } else if (event.key === 'u' && selected) {
      const button = detailRoot.current?.querySelector<HTMLButtonElement>('[data-work-unread]')
      if (button) { event.preventDefault(); button.click() }
    } else if (event.key === 'Escape' && selected) close()
  }
  // With the list hidden, Escape still returns when focus has fallen back to the document body.
  useEffect(() => {
    if (!mobileDetail) return
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && event.target === document.body) close()
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [mobileDetail, close])
  const groupOptions = [{ value: '', label: t('agent_work.all_groups') }, ...AgentAttentionGroupSchema.options.map(group => ({ value: group, label: t(`agent_work.groups.${group}`) }))]
  const activeFilters = [query.scope === 'all_visible', query.space_id, query.project_id, query.group, query.view === 'history', query.since].filter(Boolean).length
  return <div ref={root} data-conversation-shortcut-context={selected ? '' : undefined} className={cn('flex h-full min-h-0 flex-col', mobileDetail ? 'gap-0 p-0' : 'gap-3 p-3 md:gap-4 md:p-6')} onKeyDown={keyboard}>
    {!mobileDetail && <>
      <header className="reading-touch flex shrink-0 items-center justify-between gap-3 border-b border-border pb-3">
        <div className="flex min-w-0 items-center gap-3">
          {!narrow && <div
            className="flex size-9 shrink-0 items-center justify-center rounded-lg"
            style={{
              background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
              border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
            }}
          >
            <Bot className="size-4 text-accent-foreground" />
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
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 md:grid-cols-[minmax(280px,36%)_minmax(0,1fr)]">
      <div className={cn('flex min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-card', selected && 'hidden md:flex')}>
        <div className="reading-touch flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5">
          <Button ref={filtersToggle} size="sm" variant="ghost" className="-ml-1 gap-1.5" aria-expanded={filtersOpen} aria-controls={filtersOpen ? 'agent-work-filters' : undefined} onClick={() => setFiltersOpen(value => !value)}>
            <SlidersHorizontal className="size-3.5" />{t('agent_work.filters')}
            {activeFilters > 0 && <><Badge variant="muted" aria-hidden="true">{formatNumber(activeFilters)}</Badge><span className="sr-only">{t('agent_work.active_filters', { number: formatNumber(activeFilters) })}</span></>}
            <ChevronDown className={cn('size-3.5 transition-transform', filtersOpen && 'rotate-180')} />
          </Button>
          {!filtersOpen && <span className="min-w-0 truncate text-xs text-muted-foreground">
            {[t(query.scope === 'all_visible' ? 'agent_work.all_visible' : 'agent_work.mine'), t(query.view === 'history' ? 'agent_work.history' : 'agent_work.current')].join(' · ')}
          </span>}
        </div>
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
            <Select ariaLabel={t('agent_work.space')} value={query.space_id ?? ''} onChange={value => { setProjectDraft(''); filter({ space_id: value || undefined, project_id: undefined }) }}
              options={[{ value: '', label: t('agent_work.all_spaces') }, ...spaces.map(space => ({ value: space.id, label: space.name }))]} />
          </Filter>
          <Filter label={t('agent_work.group')}>
            <Select ariaLabel={t('agent_work.group')} value={query.group ?? ''} onChange={value => filter({ group: value as AgentAttentionQueryInput['group'] || undefined })} options={groupOptions} />
          </Filter>
          <Filter label={t('agent_work.project_filter')}>
            <Input aria-label={t('agent_work.project_filter')} placeholder={t('agent_work.project_id')} value={projectDraft} onChange={event => setProjectDraft(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter') filter({ project_id: event.currentTarget.value.trim() || undefined }) }} onBlur={event => filter({ project_id: event.currentTarget.value.trim() || undefined })} />
          </Filter>
          {query.view === 'history' && <Filter label={t('agent_work.since')}>
            <DatePicker portal ariaLabel={t('agent_work.since')} value={sinceDraft} onChange={value => { setSinceDraft(value); filter({ since: value ? new Date(`${value}T00:00:00`).toISOString() : undefined }) }} />
          </Filter>}
        </div>}
        <div ref={listRoot} role="region" aria-label={t('agent_work.list')} className="min-h-0 flex-1 overflow-auto overscroll-y-contain">
          {!list.page && list.loading && <div role="status" aria-label={t('agent_work.loading')} className="space-y-3 p-3">
            <Skeleton className="h-20 w-full" /><Skeleton className="h-20 w-full" /><Skeleton className="h-20 w-full" />
          </div>}
          {list.page && <>
            {list.page.items.length === 0 && <EmptyState title={t('agent_work.empty')} />}
            <WorkList page={list.page} group={query.group} selectedKey={selected?.source.work_key} onOpen={source => {
              restoration.current?.abort()
              if (source.identity.kind === 'session' && source.access_level === 'full' && source.operations.some(operation => operation.kind === 'open_session')) {
                try {
                  localStorage.setItem(storageKey, JSON.stringify({ identity: source.identity, spaceId: source.space_id }))
                } catch { /* Storage is optional. */ }
              }
              returnTo.current = { key: source.work_key, scrollTop: listRoot.current?.scrollTop ?? 0 }
              setSelected({ source, open: ++opens.current })
            }} />
            {list.page.next_cursor && <div className="p-3"><Button size="sm" variant="outline" disabled={list.loading} onClick={() => void list.refresh(list.page!.next_cursor!)}>{t('agent_work.load_more')}</Button></div>}
          </>}
        </div>
      </div>
      <aside ref={detailRoot} className={cn('min-h-0 overflow-auto bg-card', mobileDetail ? 'flex flex-col overflow-hidden' : 'rounded-lg border border-border', !selected && 'hidden md:block')} aria-label={t('agent_work.detail')}>
        {selected && list.error !== 'denied'
          ? <WorkDetail key={selected.open} source={selected.source} revision={detailRevision} refreshToken={detailRetry} compact={narrow} listError={mobileDetail ? list.error : null}
            loading={list.loading} onRefresh={refresh} onClose={close} onUnread={unread} onChanged={changed} onReadState={readStateChanged} />
          : <EmptyState className="h-full" title={t(selected ? `agent_work.${list.error}` : 'agent_work.choose')} />}
      </aside>
    </div>
  </div>
}
