import { useCallback, useEffect, useRef, useState } from 'react'
import { RotateCcw, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import type { FileStorageUsage, StoredFile } from '@rainver/protocol'
import { fileStorageApi } from '../../api/fileStorage'
import { filePlaceText, removalFailure } from '../../components/file/fileWords'
import { Button } from '../../components/ui/button'
import { ConfirmDialog } from '../../components/ui/dialog'
import { EmptyState } from '../../components/ui/empty-state'
import { TruncatedText } from '../../components/ui/overflow-tooltip'
import { phoneCompact } from '../../components/ui/phoneCompact'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { SpaceLink } from '../../core/spaceNav'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { useAppTranslation } from '../../i18n'
import { formatBytes, formatDate } from '../../i18n/format'
import { cn, errMsg } from '../../lib/utils'
import { StorageMeter } from './StorageMeter'

type View = 'files' | 'recycle_bin'
type Asked = { act: 'delete' | 'purge'; file: StoredFile } | { act: 'empty' }

const REFRESH_MS = 60_000

/** The person's own files in every Space, what they take, and the recycle bin. */
export default function StoragePage() {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const [view, setView] = useState<View>('files')
  const [usage, setUsage] = useState<{ view: View; data: FileStorageUsage } | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [asked, setAsked] = useState<Asked | null>(null)
  /** Stays while the dialog closes, so that its text does not change on the way out. */
  const [open, setOpen] = useState(false)
  const shown = usage?.view === view ? usage.data : null
  /** Only the newest read may show its answer. */
  const read = useRef(0), length = useRef(0)
  length.current = shown?.files.length ?? 0

  /** Reads as much of the list again as is on screen, or one page more. */
  const load = useCallback(async (upTo = 1, signal?: AbortSignal, known: FileStorageUsage | null = null) => {
    const turn = ++read.current
    try {
      let data = known
      do {
        const next: FileStorageUsage = await fileStorageApi.usage({ view, ...(data?.next_cursor ? { cursor: data.next_cursor } : {}) }, { signal })
        if (turn !== read.current) return
        data = data ? { ...next, files: [...data.files, ...next.files.filter(file => !data!.files.some(other => other.file_id === file.file_id))] } : next
      } while (data.next_cursor && data.files.length < upTo)
      setUsage({ view, data })
      setFailed(false)
    } catch {
      if (turn === read.current && !signal?.aborted) setFailed(true)
    }
  }, [view])
  useEffect(() => {
    void load()
    return () => { read.current++ }
  }, [load])
  usePeriodicRefresh(useCallback(signal => load(length.current, signal), [load]), REFRESH_MS, !busy)

  const titleOf = (file: StoredFile) => file.title ?? t('file_storage.untitled')
  const placeOf = (place: Parameters<typeof filePlaceText>[1]) => filePlaceText(t, place)

  async function act(work: () => Promise<string>) {
    setBusy(true)
    try {
      toast.success(await work())
    } catch (error) {
      toast.error(removalFailure(t, error).text)
    }
    await load(length.current)
    setBusy(false)
  }
  const remove = (file: StoredFile) => act(async () => {
    const { trashed, kept } = await fileStorageApi.remove(file.space_id, file.file_id, crypto.randomUUID())
    return trashed ? t('file_storage.deleted', { title: titleOf(file) }) : t('file_storage.removed_kept', { places: kept.map(placeOf).join(', ') })
  })
  const restore = (file: StoredFile) => act(async () => {
    await fileStorageApi.restore(file.space_id, file.file_id, crypto.randomUUID())
    return t('file_storage.restored', { title: titleOf(file) })
  })
  const purge = (file: StoredFile) => act(async () => {
    await fileStorageApi.purge(file.space_id, file.file_id, crypto.randomUUID())
    return t('file_storage.purged', { title: titleOf(file) })
  })
  const empty = () => act(async () => {
    const { purged, failure } = await fileStorageApi.empty(shown?.recycle_bin_space_ids ?? [])
    if (failure === undefined) return t('file_storage.emptied', { count: purged })
    throw purged ? new Error(t('file_storage.emptied_part', { count: purged, reason: errMsg(failure) })) : failure
  })
  const ask = (next: Asked) => { setAsked(next); setOpen(true) }
  const confirm = () => {
    if (asked?.act === 'empty') void empty()
    else if (asked) void (asked.act === 'delete' ? remove : purge)(asked.file)
  }

  const file = asked && asked.act !== 'empty' ? asked.file : null
  const going = file?.uses.filter(use => use.can_remove) ?? [], staying = file?.uses.filter(use => !use.can_remove) ?? []

  return <div className="max-w-4xl space-y-6 p-4 max-md:pb-32 sm:p-6">
    <header className="space-y-1">
      <h1 className="text-xl font-semibold">{t('file_storage.title')}</h1>
      <p className="text-sm text-muted-foreground">{t('file_storage.description')}</p>
    </header>

    {usage && <StorageMeter usage={usage.data} />}

    <Tabs value={view} onValueChange={next => setView(next as View)}>
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-2">
        <TabsList aria-label={t('file_storage.view')}>
          <TabsTrigger value="files">{t('file_storage.view_files')}</TabsTrigger>
          <TabsTrigger value="recycle_bin">{t('file_storage.view_bin')}</TabsTrigger>
        </TabsList>
        {/* Only in Spaces they are in now. What is not on screen yet may be theirs to purge. */}
        {view === 'recycle_bin' && !!shown?.recycle_bin_space_ids.length && (shown.next_cursor || shown.files.some(each => each.can_purge)) &&
          <Button size="sm" variant="destructive" className={phoneCompact} disabled={busy} onClick={() => ask({ act: 'empty' })}>{t('file_storage.empty')}</Button>}
      </div>
      <TabsContent value={view} aria-busy={busy || !shown}>
        {failed && <div role="alert" className="flex flex-wrap items-center gap-3 py-3 text-sm">
          <span>{t('file_storage.failed')}</span>
          <Button size="sm" variant="outline" className={phoneCompact} onClick={() => void load(length.current)}>{t('file_storage.retry')}</Button>
        </div>}
        {!shown && !failed && <p role="status" className="py-3 text-sm text-muted-foreground">{t('file_storage.loading')}</p>}
        {shown?.files.length === 0 && <EmptyState title={t(view === 'files' ? 'file_storage.no_files' : 'file_storage.no_bin')}
          description={t(view === 'files' ? 'file_storage.no_files_help' : 'file_storage.no_bin_help')} />}
        {view === 'recycle_bin' && !!shown?.files.length && <p className="pb-2 text-xs text-muted-foreground">{t('file_storage.bin_counts')}</p>}
        <ul className="divide-y divide-border">
          {shown?.files.map(each => {
            const title = titleOf(each), space = spaceLabel(each.space_id) ?? each.space_name
            const reason = each.space_name === null ? t('file_storage.not_member')
              : (view === 'files' ? each.uses.some(use => use.can_remove) : each.can_restore) ? null : t('file_storage.not_yours')
            return <li key={each.file_id} className="flex flex-wrap items-start gap-x-4 gap-y-1 py-3">
              <div className="min-w-0 flex-1 basis-60 space-y-1">
                <TruncatedText text={title} className={cn('text-sm font-medium', !each.title && 'text-muted-foreground')} />
                <p className="text-xs text-muted-foreground">
                  {[formatBytes(each.charged_bytes), ...(each.version_count > 1 ? [t('file_storage.versions', { count: each.version_count })] : []), space ?? t('file_storage.left_space')].join(' · ')}
                </p>
                {each.uses.length > 0 && <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {each.uses.map((use, n) => <li key={n} className="min-w-0 max-w-full truncate">
                    {use.open_path
                      ? <SpaceLink to={use.open_path} spaceId={each.space_id} className="text-accent-foreground hover:underline max-md:inline-flex max-md:min-h-[44px] max-md:items-center"
                        aria-label={t('file_storage.open_place', { title: placeOf(use) })}>{t(`file_storage.place_${use.kind}`)}{use.label && use.label !== each.title ? ` · ${use.label}` : ''}</SpaceLink>
                      : placeOf(use)}
                  </li>)}
                </ul>}
                {each.purge_after && <p className="text-xs text-muted-foreground">{t('file_storage.purge_on', { date: formatDate(each.purge_after) })}</p>}
                {reason && <p className="text-xs text-muted-foreground">{reason}</p>}
              </div>
              {!reason && <div className="flex gap-1">
                {view === 'files'
                  ? <Button size="sm" variant="ghost" className={phoneCompact} disabled={busy} aria-label={t('file_storage.delete_named', { title })} onClick={() => ask({ act: 'delete', file: each })}>
                    <Trash2 className="size-3.5" />{t('file_storage.delete')}</Button>
                  : <>
                    <Button size="sm" variant="outline" className={phoneCompact} disabled={busy} aria-label={t('file_storage.restore_named', { title })} onClick={() => void restore(each)}>
                      <RotateCcw className="size-3.5" />{t('file_storage.restore')}</Button>
                    <Button size="sm" variant="ghost" className={phoneCompact} disabled={busy} aria-label={t('file_storage.purge_named', { title })} onClick={() => ask({ act: 'purge', file: each })}>
                      <Trash2 className="size-3.5" />{t('file_storage.purge')}</Button>
                  </>}
              </div>}
            </li>
          })}
        </ul>
        {shown?.next_cursor && <div className="pt-3 text-center">
          <Button size="sm" variant="outline" className={phoneCompact} disabled={busy} onClick={() => void load(1, undefined, shown)}>{t('file_storage.more')}</Button>
        </div>}
      </TabsContent>
    </Tabs>

    <ConfirmDialog open={open} onOpenChange={setOpen} onConfirm={confirm}
      title={file ? t(asked?.act === 'delete' ? 'file_storage.delete_title' : 'file_storage.purge_title', { title: titleOf(file) }) : t('file_storage.empty_title')}
      description={t(asked?.act === 'delete' ? staying.length ? 'file_storage.delete_part' : 'file_storage.delete_all' : asked?.act === 'purge' ? 'file_storage.purge_help' : 'file_storage.empty_help')}
      confirmLabel={t(asked?.act === 'delete' ? 'file_storage.delete' : asked?.act === 'purge' ? 'file_storage.purge' : 'file_storage.empty')}>
      {asked?.act === 'delete' && (staying.length > 0 || going.length > 1) && <div className="mb-4 space-y-3 text-sm">
        <Places title={t('file_storage.delete_from')} places={going.map(placeOf)} />
        {staying.length > 0 && <Places title={t('file_storage.delete_kept')} places={staying.map(placeOf)} />}
      </div>}
    </ConfirmDialog>
  </div>
}

function Places({ title, places }: { title: string; places: string[] }) {
  return <div>
    <p className="text-muted-foreground">{title}</p>
    <ul className="list-disc pl-5">{places.map((place, n) => <li key={n} className="break-words">{place}</li>)}</ul>
  </div>
}
