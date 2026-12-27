import { type ReactNode, useEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { WorkDocConfidentialMarkDto, WorkDocEntryDto, WorkDocJobDto, WorkDocsStateDto } from '@rainver/protocol'
import { workDocsApi, type ModelProviderOut } from '../../../api/client'
import { Badge } from '../../../components/ui/badge'
import { Button } from '../../../components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../../components/ui/collapsible'
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../../components/ui/dialog'
import { Skeleton } from '../../../components/ui/skeleton'
import { Textarea } from '../../../components/ui/textarea'
import { SpaceLink } from '../../../core/spaceNav'
import { useAppTranslation } from '../../../i18n'
import { formatDate, formatDateTime } from '../../../i18n/format'
import { workDocLabel } from './workDocNames'
import { WorkDocsBackfill } from './WorkDocsBackfill'
import type { RunWorkDocsCommand, UpdateWorkDocsSettings, WorkDocsView } from './workDocsCommands'
import { WorkDocsExecutorForm } from './WorkDocsExecutorForm'
import { modelRefusal } from './workDocsModelRefusal'
import { StatusLine, type WorkDocsActions } from './WorkDocsOverview'
import { type ReviewDraft, type ReviewOutcome, WorkDocsReview } from './WorkDocsReview'
import { jobErrorText, organisingStatus } from './workDocsStatus'

function Switch({ checked, disabled, label, onChange }: { checked: boolean; disabled?: boolean; label: string; onChange: (next: boolean) => void }) {
  return (
    <button
      type="button" role="switch" aria-label={label} aria-checked={checked} disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-60 ${checked ? 'bg-primary' : 'bg-muted-foreground/60'}`}
    >
      <span className={`inline-block h-4 w-4 rounded-full bg-background transition-transform ${checked ? 'translate-x-6' : 'translate-x-1'}`} />
    </button>
  )
}

const JOB_VARIANT = { queued: 'info', running: 'info', succeeded: 'success', failed: 'destructive', cancelled: 'muted' } as const

function JobLine({ job }: { job: WorkDocJobDto }) {
  const { t } = useAppTranslation()
  return <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
    <Badge variant={JOB_VARIANT[job.status]}>{t(`work_docs.job_status.${job.status}`)}</Badge>
    <span className="min-w-0 [overflow-wrap:anywhere]">{t(`work_docs.job_kind.${job.kind}`)} · {formatDateTime(job.created_at)}{job.agent_model ? ` · ${job.agent_model}` : ''}{job.error_code ? ` · ${jobErrorText(job.error_code, t)}` : ''}</span>
  </p>
}

/** The latest job in view, earlier ones folded: a failure is the first thing read, not the fifth. */
function JobStatus({ jobs, active }: { jobs: WorkDocJobDto[]; active: boolean }) {
  const { t } = useAppTranslation()
  const [latest, ...earlier] = jobs.slice(0, 5)
  if (!latest) return null
  return <section aria-label={t('work_docs.jobs')} className="space-y-1.5 rounded-md bg-muted/50 p-3">
    {active && <p aria-live="polite" className="text-xs font-medium text-info">{t('work_docs.running')}</p>}
    <JobLine job={latest} />
    {earlier.length > 0 && <Collapsible>
      <CollapsibleTrigger className="group inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:underline">
        {t('work_docs.earlier_jobs', { count: earlier.length })}<ChevronDown className="size-3 transition-transform group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-1.5 pt-1.5">{earlier.map(job => <JobLine key={job.id} job={job} />)}</CollapsibleContent>
    </Collapsible>}
  </section>
}

/** What this person keeps out of the Project's documents, and taking that back. Only they see it. */
function ConfidentialMarks({ marks, busy, lift }: { marks: WorkDocConfidentialMarkDto[]; busy: boolean; lift: (mark: WorkDocConfidentialMarkDto) => void }) {
  const { t } = useAppTranslation()
  if (!marks.length) return null
  return <section aria-labelledby="work-docs-confidential" className="space-y-2">
    <h3 id="work-docs-confidential" className="text-sm font-medium">{t('work_docs.confidential.title')}</h3>
    <p className="text-xs text-muted-foreground">{t('work_docs.confidential.hint')}</p>
    <ul className="space-y-2">{marks.map(mark => <li key={mark.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3">
      <div className="min-w-0 flex-1 basis-52 space-y-0.5">
        <p className="break-words text-sm">{mark.preview ?? mark.conversation_title ?? t('work_docs.confidential.untitled')}</p>
        <p className="break-words text-xs text-muted-foreground">{[t(`work_docs.confidential.kind.${mark.kind}`), mark.preview ? mark.conversation_title : null, formatDate(mark.created_at)].filter(Boolean).join(' · ')}</p>
      </div>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => lift(mark)} aria-label={t('work_docs.confidential.lift_label', { name: mark.preview ?? mark.conversation_title ?? '' })}>{t('work_docs.confidential.lift')}</Button>
    </li>)}</ul>
  </section>
}

/** How far a record is, for this person: a private one is kept, not waiting for anything. */
function entryStatus(entry: WorkDocEntryDto, enabled: boolean): { key: string; variant: 'warning' | 'success' | 'muted' | 'info' | 'outline' } {
  if (entry.status === 'needs_review') return { key: 'needs_review', variant: 'warning' }
  if (entry.status === 'applied') return { key: 'applied', variant: 'success' }
  // A private record is closed only by sharing it.
  if (entry.status === 'discarded' && entry.audience === 'private') return { key: 'shared', variant: 'muted' }
  if (entry.status === 'discarded') return { key: entry.review_reason === 'task_state' ? 'task_state' : 'discarded', variant: 'muted' }
  if (entry.audience === 'private') return { key: 'private', variant: 'outline' }
  if (entry.status === 'unplaced') return { key: 'unplaced', variant: 'outline' }
  if (entry.status === 'claimed') return { key: 'claimed', variant: 'info' }
  return { key: enabled ? 'pending' : 'paused', variant: 'muted' }
}

/**
 * The dialog behind the Project docs folder menu. `review` holds only what
 * waits for a writer; `entries` is the log of everything the AI extracted, leads
 * to the document each record was written to, and opens a waiting item alone in
 * `review` (`reviewing`) instead of repeating its controls, and never puts
 * another item in its place once it stops waiting; `backfill` and `settings`
 * are one task each.
 */
export function WorkDocsDialog({ projectId, view, reviewing, show, open, onOpenChange, state, error, retry, busy, running, actions, noteHref, providers, run, updateSettings }: {
  projectId: string
  view: WorkDocsView
  /** The one entry `review` was opened for; null shows everything that waits. */
  reviewing: string | null
  show: (view: WorkDocsView, entryId?: string) => void
  open: boolean
  onOpenChange: (open: boolean) => void
  state: WorkDocsStateDto | null
  error: string | null
  retry: () => void
  busy: boolean
  running: boolean
  actions: WorkDocsActions
  noteHref: (noteId: string) => string
  providers: ModelProviderOut[]
  run: RunWorkDocsCommand
  updateSettings: UpdateWorkDocsSettings
}) {
  const { t } = useAppTranslation()
  const [sharing, setSharing] = useState<{ entry: WorkDocEntryDto; text: string } | null>(null)
  const [drafts, setDrafts] = useState<Record<string, ReviewDraft>>({})
  const [outcome, setOutcome] = useState<ReviewOutcome | null>(null)
  const canWrite = Boolean(state?.can_write)
  useEffect(() => { setOutcome(null) }, [open, view, reviewing])
  // The decided card is gone with the button that was pressed: what became of it takes the focus.
  const told = useRef<HTMLDivElement>(null)
  useEffect(() => { if (outcome) told.current?.focus() }, [outcome])
  const nameOf = (noteId: string) => { const doc = state?.documents.find(row => row.note_id === noteId); return doc ? workDocLabel(doc, t) : null }

  function entryRow(entry: WorkDocEntryDto) {
    const waiting = entry.status === 'needs_review'
    const status = entryStatus(entry, Boolean(state?.settings.enabled))
    const written = entry.status === 'applied' && entry.applied_note_id ? nameOf(entry.applied_note_id) : null
    return (
      <li key={entry.id} className="space-y-2 rounded-md border border-border bg-card p-3">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <Badge variant="secondary">{t(`work_docs.kind.${entry.kind}`)}</Badge>
          <Badge variant={status.variant}>{t(`work_docs.status.${status.key}`)}</Badge>
          {entry.audience === 'private' && status.key !== 'private' && <Badge variant="outline">{t('work_docs.audience.private')}</Badge>}
          <span className="text-muted-foreground">{t(`work_docs.source.${entry.source.kind}`)} · {formatDate(entry.source.occurred_at)}</span>
        </div>
        <p className="break-words text-sm text-foreground">{entry.summary}</p>
        {entry.detail && <p className="break-words text-xs text-muted-foreground">{entry.detail}</p>}
        {waiting && entry.suggestion?.reason && <p className="break-words text-xs text-warning">{entry.suggestion.reason}</p>}
        {entry.status === 'unplaced' && <p className="break-words text-xs text-muted-foreground">{entry.suggestion?.reason ? `${entry.suggestion.reason} ` : ''}{t('work_docs.unplaced_hint')}</p>}
        {entry.audience === 'private' && status.key === 'private' && entry.restriction && <p className="break-words text-xs text-muted-foreground">{t(`work_docs.restriction.${entry.restriction}`)}</p>}
        {waiting && !canWrite && <p className="text-xs text-muted-foreground">{t('work_docs.waits_for_editor')}</p>}
        {written && <SpaceLink to={noteHref(entry.applied_note_id!)} onClick={() => onOpenChange(false)} className="inline-flex max-w-full items-center text-xs text-accent-foreground hover:underline max-md:min-h-[44px]">
          <span className="min-w-0 break-words">{t('work_docs.written_to', { name: written })}</span>
        </SpaceLink>}
        {waiting && canWrite && entry.audience === 'project' && <Button size="sm" variant="outline" onClick={() => show('review', entry.id)}>{t('work_docs.go_review')}</Button>}
        {entry.status === 'unplaced' && canWrite && entry.audience === 'project' && <Button size="sm" variant="outline" onClick={() => show('review', entry.id)}>{t('work_docs.settle')}</Button>}
        {entry.audience === 'private' && entry.shareable && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => setSharing({ entry, text: entry.summary })}>{t('work_docs.share')}</Button>
        )}
      </li>
    )
  }

  function entries(state: WorkDocsStateDto) {
    const status = organisingStatus(state, t)
    return <>
      {status && <StatusLine status={status} actions={actions} />}
      <JobStatus jobs={state.jobs} active={running} />
      {state.entries.some(entry => entry.audience === 'private') && <p className="text-xs text-muted-foreground">{t('work_docs.private_note')}</p>}
      {state.entries.length ? <ul className="space-y-2">{state.entries.map(entryRow)}</ul>
        : <p className="text-sm text-muted-foreground">{t('work_docs.no_entries')}</p>}
      <ConfidentialMarks marks={state.confidential_marks} busy={busy} lift={mark => void run(`lift:${mark.id}`, key => workDocsApi.liftConfidential(projectId, mark.id, key), () => t('work_docs.confidential.lifted'))} />
    </>
  }

  const review = (state: WorkDocsStateDto) => <>
    {outcome && <div ref={told} tabIndex={-1} role="status" className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg px-3 py-2.5 text-sm focus:outline-none ${outcome.tone === 'success' ? 'bg-success/10' : 'bg-warning/10'}`}>
      <span className="min-w-0 flex-1 basis-52 break-words">{outcome.noteId && nameOf(outcome.noteId) ? t('work_docs.written_to', { name: nameOf(outcome.noteId) }) : outcome.text}</span>
      {outcome.noteId && <SpaceLink to={noteHref(outcome.noteId)} onClick={() => onOpenChange(false)} className="inline-flex items-center font-medium text-accent-foreground hover:underline max-md:min-h-[44px]">{t('work_docs.open_document')}</SpaceLink>}
    </div>}
    <WorkDocsReview projectId={projectId} state={state} reviewing={reviewing} told={outcome?.tone === 'success'} showAll={() => show('review')} busy={busy} run={run} settled={setOutcome}
      drafts={drafts} setDraft={(entryId, patch) => setDrafts(current => ({ ...current, [entryId]: { ...current[entryId], ...patch } }))} />
  </>

  const backfill = (state: WorkDocsStateDto) => <WorkDocsBackfill projectId={projectId} state={state} busy={busy} run={run} openSettings={() => show('settings')} />

  function settingsForm({ settings }: WorkDocsStateDto) {
    const status = organisingStatus(state, t)
    return <>
      {status?.action === 'organise' && <StatusLine status={status} actions={actions} />}
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="text-sm font-medium">{t('work_docs.enabled')}</div>
          <p className="text-xs text-muted-foreground">{t('work_docs.enabled_help')}</p>
        </div>
        <Switch checked={settings.enabled} disabled={!canWrite || busy} label={t('work_docs.enabled')} onChange={enabled => updateSettings({ enabled })} />
      </div>
      {canWrite ? <WorkDocsExecutorForm projectId={projectId} settings={settings} providers={providers} refusal={modelRefusal(state)} busy={busy} updateSettings={updateSettings} />
        : <p className="text-xs text-muted-foreground">{t('work_docs.read_only')}</p>}
    </>
  }

  const content: Record<WorkDocsView, (state: WorkDocsStateDto) => ReactNode> = { review, entries, backfill, settings: settingsForm }
  const help = view === 'backfill' && state
    ? t('work_docs.view_help.backfill', { date: formatDate(state.settings.history_boundary_at) })
    : view === 'backfill' ? undefined : t(`work_docs.view_help.${view}`)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={`max-h-[85vh] overflow-y-auto ${view === 'review' || view === 'entries' ? 'max-w-2xl' : 'max-w-lg'}`}>
        <DialogHeader>
          <DialogTitle>{t(`work_docs.${view}`)}</DialogTitle>
          <DialogDescription>{help}</DialogDescription>
        </DialogHeader>
        {error && (
          <div role="alert" className="mb-4 flex items-center justify-between gap-3 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
            <span>{t('work_docs.load_failed')}</span>
            <Button size="sm" variant="outline" onClick={retry}>{t('work_docs.retry')}</Button>
          </div>
        )}
        {state ? <div className="space-y-4">{content[view](state)}</div>
          : !error && <div className="space-y-2"><Skeleton className="h-6 w-1/2" /><Skeleton className="h-40 w-full" /></div>}
      </DialogContent>
      {sharing && (
        <ConfirmDialog
          open onOpenChange={next => { if (!next) setSharing(null) }}
          title={t('work_docs.share_title')} description={t('work_docs.share_body')} confirmLabel={t('work_docs.share_confirm')} variant="default"
          onConfirm={() => { const { entry, text } = sharing; setSharing(null); void run(`share:${entry.id}:${text}`, key => workDocsApi.share({ project_id: projectId, entry_id: entry.id, text: text.trim(), confirm: true }, key)) }}
        >
          <Textarea value={sharing.text} rows={4} onChange={event => setSharing({ ...sharing, text: event.target.value })} />
        </ConfirmDialog>
      )}
    </Dialog>
  )
}
