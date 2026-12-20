import { useEffect, useRef, useState } from 'react'
import { Lock } from 'lucide-react'
import type { MonitoringCategory, MonitoringStatusItem, MonitoringStatusListResult } from '@rainver/protocol'
import { monitoringStatusApi } from '../../api/monitoringStatus'
import { Button } from '../../components/ui/button'
import { StatusBadge } from '../../components/ui/badge'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { GmailMonitorsCard } from '../sources/gmail/GmailMonitorsCard'
import { ConversationLink, useConversationScope } from './ConversationScope'

const BADGE: Record<MonitoringStatusItem['state'], string> = {
  active: 'active', paused: 'paused', failing: 'failing', needs_owner: 'attention', needs_operator: 'attention', ended: 'inactive', off: 'inactive',
}
const GMAIL: ReadonlySet<MonitoringCategory> = new Set(['gmail_mailbox', 'gmail_monitor', 'gmail_digest', 'gmail_application_update'])

type Loaded = { kind: 'loaded'; value: MonitoringStatusListResult; pages: number }

/** Pages joined in order: their items, the last page's cursor, and every kind any page could not read or capped. */
function joined(pages: MonitoringStatusListResult[]): MonitoringStatusListResult {
  const last = pages[pages.length - 1]!
  const seen = new Set<string>()
  const items = pages.flatMap(page => page.items).filter(item => {
    const key = `${item.category}:${item.id}`
    if (seen.has(key)) return false
    seen.add(key); return true
  })
  return {
    ...last, items,
    unavailable: [...new Set(pages.flatMap(page => page.unavailable))],
    truncated: [...new Set(pages.flatMap(page => page.truncated))],
  }
}

/**
 * The asking person's own monitoring, shown in place under a status answer given where others read (`owner_view`).
 * Rendered only for that person; read live from `monitoring.status.mine` when they open it — never from the Run, its
 * events or the model, and never snapshotted into the shared message. Gmail monitors can be paused, resumed or deleted
 * right here (the same owner surface as Connectors → Gmail); every other kind links to where it is managed. More than
 * one page is read on request ("Load more"), and after any change made below the list is read again — as many pages as
 * were shown — so what it says matches what was just done.
 */
export function OwnMonitoringStatusPanel({ projectId }: { projectId: string | null }) {
  const scope = useConversationScope()
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false)
  const [manage, setManage] = useState(false)
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'failed' } | Loaded | null>(null)
  const [more, setMore] = useState<'idle' | 'loading' | 'failed'>('idle')
  const latest = useRef(0)
  const base = projectId ? { project_id: projectId } : {}

  /** Reads `pages` pages from the start; a refresh keeps what is shown until its answer arrives. */
  const load = async (pages = 1, quiet = false) => {
    const request = ++latest.current
    if (!quiet) setState({ kind: 'loading' })
    setMore('idle')
    try {
      const read: MonitoringStatusListResult[] = []
      let cursor: string | undefined
      do {
        read.push(await monitoringStatusApi.mine(cursor ? { ...base, cursor } : base, scope))
        cursor = read[read.length - 1]!.next_cursor ?? undefined
      } while (cursor && read.length < pages)
      if (request === latest.current && !scope.signal?.aborted) setState({ kind: 'loaded', value: joined(read), pages: read.length })
    } catch {
      if (request === latest.current && !scope.signal?.aborted) setState({ kind: 'failed' })
    }
  }
  const loadMore = async () => {
    if (state?.kind !== 'loaded' || !state.value.next_cursor || more === 'loading') return
    const request = ++latest.current
    const shown = state
    setMore('loading')
    try {
      const page = await monitoringStatusApi.mine({ ...base, cursor: shown.value.next_cursor! }, scope)
      if (request !== latest.current || scope.signal?.aborted) return
      setState({ kind: 'loaded', value: joined([shown.value, page]), pages: shown.pages + 1 }); setMore('idle')
    } catch {
      if (request === latest.current && !scope.signal?.aborted) setMore('failed')
    }
  }
  const refresh = () => { void load(state?.kind === 'loaded' ? state.pages : 1, state?.kind === 'loaded') }
  useEffect(() => { if (open && !state) void load() })

  const items = state?.kind === 'loaded' ? state.value.items : []
  const hasGmail = items.some(item => GMAIL.has(item.category))
  return (
    <section className="rounded-md border border-border bg-background p-3 text-foreground" aria-label={t('mixed_surfaces.action_preview.owner_view_title')}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium"><Lock className="size-3.5 shrink-0" aria-hidden="true" />{t('mixed_surfaces.action_preview.owner_view_title')}</span>
        <Button size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(value => !value)}>
          {open ? t('mixed_surfaces.action_preview.owner_view_hide') : t('mixed_surfaces.action_preview.owner_view_show')}
        </Button>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{t('mixed_surfaces.action_preview.owner_view_intro')}</p>
      {open && <div className="mt-2 space-y-2">
        {state?.kind === 'loading' && <p role="status" className="text-xs text-muted-foreground">{t('mixed_surfaces.action_preview.owner_view_loading')}</p>}
        {state?.kind === 'failed' && <div role="alert" className="flex flex-wrap items-center gap-2 text-xs">
          <span>{t('mixed_surfaces.action_preview.owner_view_failed')}</span>
          <Button size="sm" variant="outline" onClick={() => void load()}>{t('mixed_surfaces.action_preview.owner_view_retry')}</Button>
        </div>}
        {state?.kind === 'loaded' && <>
          {items.length === 0 && state.value.unavailable.length === 0 && <p className="text-xs text-muted-foreground">{t('mixed_surfaces.action_preview.owner_view_empty')}</p>}
          {items.length > 0 && <ul className="divide-y divide-border rounded-md border border-border">
            {items.map(item => <li key={`${item.category}:${item.id}`} className="space-y-1 p-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 break-words text-xs font-medium">{item.title ?? t(`mixed_surfaces.action_preview.owner_view_category.${item.category}`)}</span>
                <StatusBadge status={BADGE[item.state]} label={t(`mixed_surfaces.action_preview.owner_view_state.${item.state}`)} />
              </div>
              <p className="text-[11px] text-muted-foreground">{[
                t(`mixed_surfaces.action_preview.owner_view_category.${item.category}`),
                t(`mixed_surfaces.action_preview.owner_view_delivery.${item.delivery}`),
                item.project_name,
                item.last_success_at ? formatDateTime(item.last_success_at) : null,
              ].filter(Boolean).join(' · ')}</p>
              {(item.state === 'needs_owner' || item.state === 'needs_operator' || item.state === 'failing') && <p className="break-words text-[11px] text-muted-foreground">{item.next_step}</p>}
            </li>)}
          </ul>}
          {state.value.unavailable.length > 0 && <p role="status" className="text-xs text-muted-foreground">{t('mixed_surfaces.action_preview.owner_view_unknown', {
            kinds: state.value.unavailable.map(kind => t(`mixed_surfaces.action_preview.owner_view_category.${kind}`)).join(', '),
          })}</p>}
          {state.value.next_cursor && <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" disabled={more === 'loading'} onClick={() => void loadMore()}>
              {more === 'loading' ? t('mixed_surfaces.action_preview.owner_view_loading_more') : t('mixed_surfaces.action_preview.owner_view_load_more')}
            </Button>
            {more === 'failed' && <span role="alert" className="text-xs">{t('mixed_surfaces.action_preview.owner_view_more_failed')}</span>}
          </div>}
          {state.value.truncated.length > 0 && <p className="text-xs text-muted-foreground">{t('mixed_surfaces.action_preview.owner_view_more')}</p>}
          <div className="flex flex-wrap gap-2">
            {hasGmail && <Button size="sm" variant="outline" aria-expanded={manage} onClick={() => setManage(value => !value)}>{t('mixed_surfaces.action_preview.owner_view_manage_gmail')}</Button>}
            <Button size="sm" variant="ghost" asChild><ConversationLink to="/connectors">{t('mixed_surfaces.action_preview.owner_view_open_connectors')}</ConversationLink></Button>
          </div>
          {manage && <GmailMonitorsCard spaceId={scope.spaceId} onChanged={refresh} />}
        </>}
      </div>}
    </section>
  )
}
