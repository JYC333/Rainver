import { AlertCircle, Check, FileText, Globe, Loader2, RotateCcw, X } from 'lucide-react'
import { Button } from '../../../components/ui/button'
import { Input } from '../../../components/ui/input'
import { TruncatedText } from '../../../components/ui/overflow-tooltip'
import { SpaceLink } from '../../../core/spaceNav'
import { spacePath } from '../../../core/spacePath'
import { useAppTranslation } from '../../../i18n'
import { formatBytes } from '../../../i18n/format'
import { cn } from '../../../lib/utils'
import { batch, underWay, type AddRow, type Blocked } from './batch'

type Translate = ReturnType<typeof useAppTranslation>['t']

/** Why something was not added, in words for the person. */
export function reasonText(t: Translate, failure: NonNullable<AddRow['failure']>): string {
  return t(`add_material.reasons.${failure.lost ? 'lost' : failure.code ?? 'unknown'}`, { defaultValue: failure.message })
}

function statusText(t: Translate, row: AddRow, blocked: Blocked | undefined): string {
  const amounts = { sent: formatBytes(row.sent), size: formatBytes(row.size ?? 0), name: row.name }
  if (blocked) return t(`add_material.blocked_${blocked}`)
  switch (row.phase) {
    case 'sending': return row.checking ? t('add_material.checking') : t('add_material.sending', amounts)
    case 'fetching': return t(row.checking ? 'add_material.checking' : row.size && row.sent ? 'add_material.fetching_of' : 'add_material.fetching', amounts)
    case 'interrupted': return t('add_material.interrupted', amounts)
    case 'failed': return t('add_material.failed', { reason: row.failure ? reasonText(t, row.failure) : '' })
    case 'done': return row.result?.path === null ? t('add_material.done_unseen') : t({ new_file: 'add_material.done', new_version: 'add_material.done_version', use_existing: 'add_material.done_existing', page: 'add_material.done_page' }[row.result?.how ?? 'new_file'])
    default: return t(`add_material.${row.phase}`)
  }
}

/** Where a file can be opened now: at its place, or while a PDF of this device is still being sent. */
function openPath(row: AddRow): string | null {
  if (row.phase === 'done') return row.result?.path ?? null
  const { projectId, spaceId } = row.place
  if (!row.uploadId || row.origin.kind !== 'file' || !row.origin.pdf || row.phase === 'failed') return null
  const query = new URLSearchParams(projectId ? { project_id: projectId, returnTo: spacePath(spaceId, `/projects/${projectId}/sources?tab=materials`) } : { from: 'reading' })
  return `/artifacts/uploads/${encodeURIComponent(row.uploadId)}?${query}`
}

export function BatchList({ rows, blocked, onChooseAgain, onOpen }: {
  rows: readonly AddRow[]; blocked: ReadonlyMap<string, Blocked>; onChooseAgain: () => void; onOpen: () => void
}) {
  const { t } = useAppTranslation()
  if (!rows.length) return null
  return <ul aria-label={t('add_material.list')} className="divide-y divide-border rounded-lg border border-border">
    {rows.map(row => <BatchRow key={row.id} row={row} blocked={blocked.get(row.id)} onChooseAgain={onChooseAgain} onOpen={onOpen} />)}
  </ul>
}

function BatchRow({ row, blocked, onChooseAgain, onOpen }: { row: AddRow; blocked: Blocked | undefined; onChooseAgain: () => void; onOpen: () => void }) {
  const { t } = useAppTranslation()
  const { id, name, phase, origin } = row
  const trouble = !!blocked || phase === 'failed', open = openPath(row), busy = underWay(row)
  const moving = (phase === 'sending' || phase === 'fetching') && !row.checking && !!row.size
  const KindIcon = origin.kind === 'url' ? Globe : FileText
  const document = row.target.kind === 'project_document' || phase === 'chosen' && origin.kind === 'file' && !origin.pdf && !!row.place.projectId
  return <li data-testid="add-row" data-phase={phase} className="flex items-start gap-3 p-3">
    <span aria-hidden className={cn('mt-0.5 shrink-0 text-muted-foreground', trouble && 'text-destructive', phase === 'done' && 'text-success')}>
      {trouble ? <AlertCircle className="size-4" /> : phase === 'done' ? <Check className="size-4" /> : busy && phase !== 'queued' ? <Loader2 className="size-4 animate-spin" /> : <KindIcon className="size-4" />}
    </span>
    <div className="min-w-0 flex-1 space-y-1">
      {phase === 'chosen' && !blocked
        ? <Input className="max-md:h-[44px]" aria-label={t('add_material.title_of', { name })} value={row.title} maxLength={500} onChange={event => batch.rename(id, event.target.value)} />
        : <TruncatedText className="text-sm font-medium" text={row.title.trim() || name} />}
      <p className="break-words text-xs text-muted-foreground">
        {row.size !== null && !moving && phase !== 'interrupted' && <>{formatBytes(row.size)} · </>}
        <span role="status" className={cn(trouble && 'text-destructive')}>{statusText(t, row, blocked)}</span>
        {document && !blocked && <> · {t('add_material.document')}</>}
      </p>
      {moving && <div role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(row.sent / row.size! * 100)} className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-primary" style={{ width: `${row.sent / row.size! * 100}%` }} />
      </div>}
      {(phase === 'failed' || phase === 'interrupted') && <div className="flex flex-wrap gap-1">
        {phase === 'failed' && <Button size="sm" variant="outline" aria-label={t('add_material.retry_named', { name })} onClick={() => batch.retry(id)}><RotateCcw className="size-3.5" />{t('add_material.retry')}</Button>}
        {phase === 'failed' && origin.kind === 'url' && <Button size="sm" variant="ghost" onClick={() => batch.savePage(id)}>{t('add_material.as_page')}</Button>}
        {phase === 'interrupted' && <Button size="sm" variant="outline" aria-label={t('add_material.choose_again_named', { name })} onClick={onChooseAgain}>{t('add_material.choose_again')}</Button>}
      </div>}
    </div>
    {open && <Button size="sm" variant="ghost" className="shrink-0" asChild><SpaceLink to={open} spaceId={row.place.spaceId} aria-label={t('add_material.open_named', { name: row.title || name })} onClick={onOpen}>{t('add_material.open')}</SpaceLink></Button>}
    {phase !== 'done' && phase !== 'placing' && <Button size="icon-sm" variant="ghost" className="shrink-0" aria-label={t(phase === 'chosen' ? 'add_material.remove_named' : 'add_material.cancel_named', { name })} onClick={() => void batch.cancel(id)}><X className="size-4" /></Button>}
  </li>
}
