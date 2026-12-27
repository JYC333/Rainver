import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react'
import { Upload } from 'lucide-react'
import { Button } from '../../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog'
import { Input } from '../../../components/ui/input'
import { Select } from '../../../components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs'
import { SpaceLink } from '../../../core/spaceNav'
import { useSpaceLabel } from '../../../core/useSpaceLabel'
import { useAppTranslation } from '../../../i18n'
import { formatBytes } from '../../../i18n/format'
import { safeHttpUrl } from '../../../lib/safeHttpUrl'
import { cn } from '../../../lib/utils'
import { batch, capacity, type AddPlace, type Visibility } from './batch'
import { BatchList } from './BatchList'
import { DecideStep } from './DecideStep'
import { HeldFiles } from './HeldFiles'
import type { Batch } from './useBatch'

/** The three ways to add material. */
export type Way = 'upload' | 'link' | 'held'
const WAYS: readonly Way[] = ['upload', 'link', 'held']
const USAGE_AFTER_MS = 800

/** Adds files, a link or something Rainver holds to the person's own Reading or to a Project, and shows how each stands. */
export function AddMaterialDialog({ place, projectName, state, way, onWay, onClose }: {
  place: AddPlace; projectName: string | null; state: Batch; way: Way; onWay: (way: Way) => void; onClose: () => void
}) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const { all, rows, usage, deciding } = state, { projectId } = place
  const [visibility, setVisibility] = useState<Visibility>('space_shared')
  const [asked, setAsked] = useState(false), [starting, setStarting] = useState(false)
  const [note, setNote] = useState<{ unreadable: number; repeated: number } | null>(null)
  const [over, setOver] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const { blocked, free } = capacity(all, usage)
  const ready = rows.filter(row => row.phase === 'chosen' && !blocked.has(row.id)).length

  // What the person's space holds changes with each file that begins, arrives or goes.
  const counted = all.map(row => `${row.id}${row.uploadId ? '+' : ''}${row.phase === 'done' ? '.' : ''}`).join()
  useEffect(() => {
    const timer = setTimeout(() => void batch.refreshUsage().finally(() => setAsked(true)), usage ? USAGE_AFTER_MS : 0)
    return () => clearTimeout(timer)
  }, [counted]) // eslint-disable-line react-hooks/exhaustive-deps

  const choose = async (files: readonly File[]) => {
    if (!files.length) return
    const told = await batch.choose(place, files)
    setNote(told.unreadable || told.repeated ? told : null)
  }
  const drop = (event: DragEvent) => {
    event.preventDefault()
    setOver(false)
    void choose([...event.dataTransfer.files])
  }
  const start = async () => {
    setStarting(true)
    await batch.start(place, visibility)
    setStarting(false)
  }
  const space = spaceLabel(place.spaceId) ?? ''
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="reading-touch flex max-h-[90dvh] max-w-2xl flex-col max-md:p-4" data-testid="add-material"
      onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = way === 'upload' && !deciding.length ? 'copy' : 'none' }} onDrop={event => { event.preventDefault() }}>
      <DialogHeader><DialogTitle>{t('add_material.title')}</DialogTitle><DialogDescription>{t(projectId ? 'add_material.description_project' : 'add_material.description')}</DialogDescription></DialogHeader>
      {/* Only this scrolls, so the buttons stay in reach whatever the length of the list and nothing shows below them. */}
      <div className="-mx-6 min-h-0 min-w-0 space-y-4 overflow-y-auto px-6 pb-6 max-md:-mx-4 max-md:px-4" data-testid="add-body">
        <div className="space-y-2 rounded-lg bg-muted p-3 text-sm">
          <p className="break-words"><span className="text-muted-foreground">{t('add_material.goes_to')}: </span><span className="font-medium">{projectId ? t('add_material.project', { project: projectName ?? '…', space }) : t('add_material.mine', { space })}</span></p>
          {projectId ? <div className="flex flex-wrap items-center gap-2"><span className="text-muted-foreground">{t('add_material.visibility')}</span>
            <div className="w-56 max-w-full"><Select ariaLabel={t('add_material.visibility')} value={visibility} overlay onChange={value => setVisibility(value as Visibility)} options={(['space_shared', 'private'] as const).map(value => ({ value, label: t(`add_material.${value}`) }))} /></div></div>
            : <p>{t('add_material.only_you')}</p>}
          <p className="text-xs text-muted-foreground">{t('add_material.yours')} <span role="status">{usage ? free! < 0 || usage.used_bytes + usage.reserved_bytes > usage.quota_bytes ? t('add_material.space_over', { quota: formatBytes(usage.quota_bytes) })
            : t('add_material.space_left', { free: formatBytes(free!), quota: formatBytes(usage.quota_bytes) }) : asked ? t('add_material.space_unknown') : ''}</span> <SpaceLink className="underline" to="/settings/storage" onClick={onClose}>{t('add_material.storage')}</SpaceLink></p>
        </div>
        {deciding.length > 0 ? <DecideStep rows={deciding} place={place} /> : <Tabs value={way} onValueChange={value => onWay(value as Way)}>
          <TabsList aria-label={t('add_material.ways')} className="grid h-auto w-full grid-cols-3">{WAYS.map(each => <TabsTrigger key={each} value={each} className="whitespace-normal">{t(`add_material.way_${each}`)}</TabsTrigger>)}</TabsList>
          <TabsContent value="upload" className="mt-3 space-y-2">
            <div data-testid="add-drop" onDragOver={() => setOver(true)} onDragLeave={() => setOver(false)} onDrop={drop}
              className={cn('flex flex-col items-center gap-2 rounded-lg border border-dashed border-border p-6 text-center', over && 'border-primary bg-primary/10')}>
              <Upload aria-hidden className="size-5 text-muted-foreground" />
              <p className="text-sm font-medium max-md:hidden">{t(projectId ? 'add_material.drop' : 'add_material.drop_pdf')}</p>
              <Button variant="outline" onClick={() => input.current?.click()}>{t('add_material.choose')}</Button>
              <p className="text-xs text-muted-foreground">{t(projectId ? 'add_material.drop_help' : 'add_material.drop_help_pdf')}</p>
            </div>
            {note && note.unreadable > 0 && <p role="alert" className="text-xs text-destructive">{t('add_material.unreadable', { count: note.unreadable })}</p>}
            {note && note.repeated > 0 && <p role="status" className="text-xs text-muted-foreground">{t('add_material.repeated', { count: note.repeated })}</p>}
          </TabsContent>
          <TabsContent value="link" className="mt-3"><LinkForm onAdd={(url, title) => batch.addLink(place, visibility, url, title)} /></TabsContent>
          <TabsContent value="held" className="mt-3"><HeldFiles place={place} onAdd={picks => batch.addPicks(place, visibility, picks)} /></TabsContent>
        </Tabs>}
        <input ref={input} type="file" multiple hidden data-testid="add-files" accept={projectId ? undefined : 'application/pdf,.pdf'}
          onChange={event => { const files = [...event.target.files ?? []]; event.target.value = ''; void choose(files) }} />
        <BatchList rows={deciding.length ? rows.filter(row => row.phase !== 'deciding') : rows} blocked={blocked} onChooseAgain={() => input.current?.click()} onOpen={onClose} />
        {state.busy > 0 && <p className="text-xs text-muted-foreground">{t('add_material.keeps_going')}</p>}
      </div>
      <DialogFooter className="-mx-6 -mb-2 mt-0 shrink-0 px-6 max-md:-mx-4 max-md:-mb-1 max-md:px-4">
        <Button variant="ghost" onClick={onClose}>{t('add_material.close')}</Button>
        {ready > 0 && <Button disabled={starting} onClick={() => void start()}>{t('add_material.add', { count: ready })}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

function LinkForm({ onAdd }: { onAdd: (url: string, title: string) => void }) {
  const { t } = useAppTranslation()
  const [url, setUrl] = useState(''), [title, setTitle] = useState(''), [wrong, setWrong] = useState(false)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const address = safeHttpUrl(url.trim())
    setWrong(!address)
    if (!address) return
    onAdd(url.trim(), title)
    setUrl('')
    setTitle('')
  }
  return <form className="space-y-3" onSubmit={submit} noValidate>
    <label className="block space-y-1 text-sm"><span>{t('add_material.link')}</span><Input className="max-md:h-[44px]" type="url" inputMode="url" maxLength={4000} value={url} aria-invalid={wrong || undefined} onChange={event => { setUrl(event.target.value); setWrong(false) }} /></label>
    {wrong && <p role="alert" className="text-xs text-destructive">{t('add_material.link_invalid')}</p>}
    <label className="block space-y-1 text-sm"><span>{t('add_material.link_title')}</span><Input className="max-md:h-[44px]" maxLength={500} value={title} onChange={event => setTitle(event.target.value)} /></label>
    <div className="flex flex-wrap items-center justify-between gap-2"><p className="text-xs text-muted-foreground">{t('add_material.link_help')}</p><Button type="submit" disabled={!url.trim()}>{t('add_material.link_add')}</Button></div>
  </form>
}
