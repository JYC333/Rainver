import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ExternalLink, Loader2, Star } from 'lucide-react'
import type { InformationLibrarySearchList, InformationLibrarySearchResult } from '@rainver/protocol'
import { informationCenterApi } from '../../api/informationCenter'
import { useAppTranslation } from '../../i18n'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { formatDateTime } from '../../i18n/format'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { readFailure, type ReadFailure } from './readFailure'
import { withWords } from './readerWords'
import { safeHref } from './safeHref'

/**
 * The library's default search (`/me/information-library/search`): the person's kept copies and what they read live
 * now in their Projects, topics and personal material, one result per address (or identical text) with every place it
 * is found and each copy's own freshness and trust. Live copies open in the Reader under their own permission (nothing
 * is copied by searching); a kept copy opens its retained text. A summary-only copy shows its title alone (the server
 * returns no address for it); only an http(s) address is ever a link.
 * The scope (a Space, or a Project) is applied on the server.
 */
export function LibrarySearchResults({ q, spaceId, scope, onOpenEntry }: {
  q: string; spaceId?: string; scope?: { spaceId: string; projectId: string }; onOpenEntry: (entryId: string) => void
}) {
  const { t } = useAppTranslation()
  const [list, setList] = useState<InformationLibrarySearchList | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | ReadFailure>('loading')
  const [moreFailed, setMoreFailed] = useState(false)
  const seq = useRef(0)
  const query = { q, ...(scope ? { space_id: scope.spaceId, project_id: scope.projectId } : spaceId ? { space_id: spaceId } : {}) }
  const load = useCallback(async (cursor?: string) => {
    const mine = ++seq.current
    if (!cursor) setState('loading')
    setMoreFailed(false)
    try {
      const page = await informationCenterApi.librarySearch({ ...query, ...(cursor ? { cursor } : {}) })
      if (mine !== seq.current) return
      setList(current => cursor && current ? { ...page, results: [...current.results, ...page.results.filter(r => !current.results.some(c => c.key === r.key))] } : page)
      setState('ready')
    } catch (error) {
      if (mine !== seq.current) return
      const why = readFailure(error)
      // A refusal drops what was shown; an ordinary failure of a later page keeps the verified results.
      if (cursor && why === 'retry') { setMoreFailed(true); return }
      setList(null)
      setState(why)
    }
  }, [q, spaceId, scope?.spaceId, scope?.projectId]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void load() }, [load])

  if (state === 'loading' && !list) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden />{t('information_center.loading')}</p>
  if (state === 'retry' || state === 'refused') return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 p-3 text-sm">
      <span>{t(state === 'refused' ? 'information_center.refused' : 'information_center.failed')}</span>
      <Button variant="outline" size="sm" onClick={() => void load()}>{t('information_center.retry')}</Button>
    </div>
  )
  if (!list) return null
  return (
    <div className="space-y-3" aria-busy={state === 'loading'}>
      <p className="text-xs text-muted-foreground">{t('information_center.library.search_merged')}</p>
      {!list.results.length && <p className="text-sm text-muted-foreground">{t('information_center.library.empty_merged')}</p>}
      {list.results.length > 0 && (
        <ul className="divide-y divide-border rounded-xl border border-border bg-card">
          {list.results.map(result => <ResultRow key={result.key} q={q} result={result} onOpenEntry={onOpenEntry} />)}
        </ul>
      )}
      {list.next_cursor && moreFailed && <p role="alert" className="text-center text-sm text-destructive">{t('information_center.more_failed')}</p>}
      {list.next_cursor && <div className="flex justify-center"><Button variant="outline" size="sm" onClick={() => void load(list.next_cursor!)}>{t(moreFailed ? 'information_center.more_retry' : 'information_center.more')}</Button></div>}
    </div>
  )
}

function ResultRow({ q, result, onOpenEntry }: { q: string; result: InformationLibrarySearchResult; onOpenEntry: (entryId: string) => void }) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const reader = result.live.find(copy => copy.reader_path)
  const kept = result.retained[0]
  const href = safeHref(result.url)
  return (
    <li className="flex flex-col gap-2 p-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 space-y-1.5">
        <p className="text-base font-medium break-words">{result.title ?? result.url ?? '—'}</p>
        <div className="flex flex-wrap gap-1.5">
          <Badge variant={result.freshness === 'live' ? 'outline' : 'muted'}>{t(`information_center.library.freshness.${result.freshness}`)}</Badge>
          <Badge variant="outline">{t(`information_center.library.trust.${result.trust}`)}</Badge>
          {result.read_status !== 'unread' && <Badge variant="muted">{t(`information_center.library.read_status.${result.read_status}`)}{result.progress > 0 ? ` · ${Math.round(result.progress * 100)}%` : ''}</Badge>}
          {result.read_status === 'unread' && result.progress > 0 && <Badge variant="muted">{t('information_center.library.progress', { percent: Math.round(result.progress * 100) })}</Badge>}
          {result.favorite && <Badge variant="muted"><Star className="mr-1 h-3 w-3" aria-hidden />{t('information_center.library.starred')}</Badge>}
        </div>
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {result.published_at && <span>{t('information_center.item.published', { time: formatDateTime(result.published_at) })}</span>}
          <span>{t('information_center.library.seen', { first: formatDateTime(result.first_seen_at), last: formatDateTime(result.last_seen_at) })}</span>
        </p>
        {/* Every place it is found: kept copies (yours alone) and live copies under their own permission. */}
        <ul className="space-y-0.5 text-xs text-muted-foreground">
          {/* Each copy carries its own freshness and trust, so a kept copy beside a live one is never read as current. */}
          {result.retained.map(copy => (
            <li key={copy.entry_id}>
              <span className="font-medium">{t(`information_center.library.freshness.${copy.freshness}`)}</span>{' · '}{t(`information_center.library.trust.${copy.trust}`)}{' · '}
              {t('information_center.library.place_kept', { space: spaceLabel(copy.space_id) ?? copy.space_name ?? '—', time: formatDateTime(copy.captured_at) })}
            </li>
          ))}
          {result.live.map(copy => (
            <li key={copy.source_item_id}>
              <span className="font-medium">{t(`information_center.library.freshness.${copy.freshness}`)}</span>{' · '}
              {t(copy.project ? 'information_center.library.place_project' : 'information_center.library.place_personal', { space: spaceLabel(copy.space_id) ?? copy.space_name ?? '—', project: copy.project?.name ?? '' })}
              {' · '}{t(`information_center.library.item_type.${['file', 'document'].includes(copy.item_type) ? 'upload' : copy.item_type === 'external_url' || copy.item_type === 'feed_entry' ? 'link' : 'other'}`)}
              {!copy.full_access && ` · ${t('information_center.item.summary_only')}`}
            </li>
          ))}
        </ul>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {reader?.reader_path && <Button asChild variant="outline" size="sm"><Link to={withWords(reader.reader_path, q)}>{t('information_center.item.read')}</Link></Button>}
        {kept && <Button variant="ghost" size="sm" onClick={() => onOpenEntry(kept.entry_id)}>{t('information_center.library.open_kept')}</Button>}
        {href && (
          <Button asChild variant="ghost" size="sm">
            <a href={href} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-4 w-4" aria-hidden />{t('information_center.item.original')}</a>
          </Button>
        )}
      </div>
    </li>
  )
}
