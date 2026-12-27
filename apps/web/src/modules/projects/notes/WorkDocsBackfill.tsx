import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { WorkDocBackfillDto, WorkDocsStateDto } from '@rainver/protocol'
import { workDocsApi } from '../../../api/client'
import { Badge } from '../../../components/ui/badge'
import { Button } from '../../../components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../../components/ui/collapsible'
import { DatePicker } from '../../../components/ui/date-picker'
import { Label } from '../../../components/ui/label'
import { Select } from '../../../components/ui/select'
import { useAppTranslation } from '../../../i18n'
import { formatDate, formatDateTime } from '../../../i18n/format'
import { rowTouch } from '../overview/WorkList'
import { today, type RunWorkDocsCommand } from './workDocsCommands'
import { jobErrorText } from './workDocsStatus'

/** A civil date picked in the person's timezone, as the instant that day starts. */
const startOfDay = (date: string) => new Date(`${date}T00:00:00`).toISOString()
const startOfNextDay = (date: string) => { const d = new Date(`${date}T00:00:00`); d.setDate(d.getDate() + 1); return d.toISOString() }
/** The range ends where its last day does. */
const lastDay = (exclusive: string) => new Date(Date.parse(exclusive) - 1).toISOString()

const VARIANT = { active: 'info', waiting: 'warning', stopped: 'warning', completed: 'success', cancelled: 'muted' } as const
const OWN_REASONS = new Set(['disabled', 'batch_failed', 'execution_changed', 'not_writer', 'project_inactive', 'run_cancelled'])

function BackfillProgress({ projectId, item, busy, run }: { projectId: string; item: WorkDocBackfillDto; busy: boolean; run: RunWorkDocsCommand }) {
  const { t } = useAppTranslation()
  const percent = item.status === 'completed' ? 100 : item.messages_total > 0 ? Math.min(99, Math.floor(item.messages_done / item.messages_total * 100)) : 0
  const why = !item.reason || item.reason === 'run_cancelled' ? null
    : item.reason === 'batch_failed' ? t(`work_docs.backfill_reason.batch_failed_${item.status === 'waiting' ? 'waiting' : 'stopped'}`)
      : t(OWN_REASONS.has(item.reason) ? `work_docs.backfill_reason.${item.reason}` : `work_docs.${item.reason}`)
  return <section aria-label={t('work_docs.backfill_range', { from: formatDate(item.range_from), to: formatDate(lastDay(item.range_to)) })} className="space-y-2.5 rounded-lg border border-border bg-card p-3">
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      <Badge variant={VARIANT[item.status]}>{t(`work_docs.backfill_status.${item.status}`)}</Badge>
      <span className="font-medium">{t('work_docs.backfill_range', { from: formatDate(item.range_from), to: formatDate(lastDay(item.range_to)) })}</span>
      <span className="text-xs text-muted-foreground">{t(`work_docs.backfill_scope_short.${item.scope}`)}</span>
    </div>
    <div role="progressbar" aria-label={t('work_docs.backfill_progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1.5 overflow-hidden rounded-full bg-muted">
      <div className={`h-full rounded-full ${item.status === 'completed' ? 'bg-success' : 'bg-primary'}`} style={{ width: `${percent}%` }} />
    </div>
    <p className="text-xs text-muted-foreground">
      {t('work_docs.backfill_read', { done: item.messages_done, total: Math.max(item.messages_total, item.messages_done) })}
      {item.batches_left > 0 && ` · ${t('work_docs.backfill_batches', { count: item.batches_left })}`}
      {` · ${t('work_docs.backfill_found', { count: item.entries_found })}`}
      {item.reached_at && item.status !== 'completed' && ` · ${t('work_docs.backfill_reached', { date: formatDateTime(item.reached_at) })}`}
    </p>
    {item.skipped_conversations > 0 && <p className="text-xs text-muted-foreground">{t('work_docs.backfill_skipped', { count: item.skipped_conversations })}</p>}
    {why && <p className="text-xs text-warning">{item.reason === 'batch_failed' && item.error_code ? t('work_docs.sentences', { first: why, second: jobErrorText(item.error_code, t) }) : why}</p>}
    {item.status === 'waiting' && item.next_attempt_at && <p className="text-xs text-muted-foreground">{t('work_docs.backfill_next', { at: formatDateTime(item.next_attempt_at) })}</p>}
    {item.status === 'cancelled' && <p className="text-xs text-muted-foreground">{t('work_docs.backfill_kept')}</p>}
    {(item.can_cancel || item.can_resume) && <div className="flex flex-wrap gap-2">
      {item.can_resume && <Button size="sm" className={rowTouch} variant={item.status === 'cancelled' ? 'outline' : 'default'} disabled={busy}
        onClick={() => void run(`backfill-resume:${item.id}`, key => workDocsApi.resumeBackfill(projectId, item.id, key), result => t((result as { status: string }).status === 'stopped' ? 'work_docs.backfill_not_resumed' : 'work_docs.backfill_resumed'))}>
        {t(item.reason === 'execution_changed' ? 'work_docs.backfill_resume_now_with' : item.status === 'waiting' ? 'work_docs.backfill_retry' : 'work_docs.backfill_resume')}
      </Button>}
      {item.can_cancel && <Button size="sm" className={rowTouch} variant="outline" disabled={busy}
        onClick={() => void run(`backfill-cancel:${item.id}`, key => workDocsApi.cancelBackfill(projectId, item.id, key), () => t('work_docs.backfill_stopped'))}>{t('work_docs.backfill_stop')}</Button>}
    </div>}
  </section>
}

/**
 * Filling in earlier conversations: the person names a range and who the result
 * is for once, and it is read in batches to its end. It says how far it is, why
 * it waits, and lets them stop it or go on from there.
 */
export function WorkDocsBackfill({ projectId, state, busy, run, openSettings }: { projectId: string; state: WorkDocsStateDto; busy: boolean; run: RunWorkDocsCommand; openSettings: () => void }) {
  const { t } = useAppTranslation()
  const [from, setFrom] = useState('')
  const [to, setTo] = useState(today())
  const [scope, setScope] = useState<'project' | 'own'>('project')
  const { settings, backfills } = state
  if (!state.can_write) return <p className="text-sm text-muted-foreground">{t('work_docs.read_only')}</p>
  const problem = settings.enabled ? settings.executor_problem : 'backfill_off'
  const unfinished = backfills.some(item => item.status === 'active' || item.status === 'waiting')
  const [latest, ...earlier] = backfills
  return <>
    {latest && <BackfillProgress projectId={projectId} item={latest} busy={busy} run={run} />}
    {earlier.length > 0 && <Collapsible>
      <CollapsibleTrigger className="group inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:underline">
        {t('work_docs.backfill_earlier', { count: earlier.length })}<ChevronDown className="size-3 transition-transform group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 pt-2">{earlier.map(item => <BackfillProgress key={item.id} projectId={projectId} item={item} busy={busy} run={run} />)}</CollapsibleContent>
    </Collapsible>}
    {problem && <div className="flex flex-wrap items-center gap-2 text-xs text-warning">
      <span className="min-w-0 flex-1 basis-52">{t(`work_docs.${problem}`)}</span>
      <Button size="sm" variant="outline" className={rowTouch} onClick={openSettings}>{t('work_docs.open_settings')}</Button>
    </div>}
    {unfinished ? <p className="text-xs text-muted-foreground">{t('work_docs.backfill_one')}</p> : <>
      {latest && <h3 className="border-t border-border pt-4 text-sm font-medium">{t('work_docs.backfill_again')}</h3>}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1"><Label className="text-xs">{t('work_docs.backfill_from')}</Label><DatePicker value={from} max={to} onChange={setFrom} ariaLabel={t('work_docs.backfill_from')} /></div>
        <div className="space-y-1"><Label className="text-xs">{t('work_docs.backfill_to')}</Label><DatePicker value={to} min={from || undefined} max={today()} onChange={setTo} ariaLabel={t('work_docs.backfill_to')} /></div>
      </div>
      <div className="space-y-1">
        <Label className="text-xs">{t('work_docs.backfill_scope')}</Label>
        <Select portal={false} wrapLabels wrapValue value={scope} disabled={busy} ariaLabel={t('work_docs.backfill_scope')} onChange={value => setScope(value === 'own' ? 'own' : 'project')}
          options={[{ value: 'project', label: t('work_docs.backfill_scope_project') }, { value: 'own', label: t('work_docs.backfill_scope_own') }]} />
        <p className="text-xs text-muted-foreground">{t(`work_docs.backfill_audience.${scope}`)}</p>
      </div>
      <ul className="list-disc space-y-1 rounded-lg bg-muted/60 py-2.5 pl-7 pr-3 text-xs text-muted-foreground">
        <li>{t('work_docs.backfill_how')}</li>
        <li>{t(settings.executor.kind === 'agent' ? 'work_docs.backfill_privacy_agent' : 'work_docs.backfill_privacy')}</li>
      </ul>
      <div className="flex justify-end">
        <Button size="sm" className={rowTouch} disabled={busy || !from || !to || Boolean(problem)}
          onClick={() => void run(`backfill:${from}:${to}:${scope}`, key => workDocsApi.backfill({ project_id: projectId, from: startOfDay(from), to: startOfNextDay(to), scope }, key), result => {
            const out = result as { outcome: string; message_count: number; skipped_conversations: number }
            const message = t(`work_docs.backfill_result.${out.outcome}`, { count: out.message_count })
            return out.skipped_conversations ? t('work_docs.sentences', { first: message, second: t('work_docs.backfill_skipped', { count: out.skipped_conversations }) }) : message
          })}>{t('work_docs.backfill_start')}</Button>
      </div>
    </>}
  </>
}
