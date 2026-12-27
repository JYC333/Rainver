import type { ReactNode } from 'react'
import { Info, Lock, TriangleAlert } from 'lucide-react'
import type { WorkDocDirectoryDto, WorkDocsStateDto } from '@rainver/protocol'
import { MarkdownReader } from '../../../components/editor/MarkdownReader'
import { Button } from '../../../components/ui/button'
import { EmptyState } from '../../../components/ui/empty-state'
import { Spinner } from '../../../components/ui/spinner'
import { SpaceLink } from '../../../core/spaceNav'
import { useAppTranslation } from '../../../i18n'
import { formatDate } from '../../../i18n/format'
import { rowTouch, WorkList, WorkRow, WorkSection } from '../overview/WorkList'
import { WorkDocsProgress } from './WorkDocsProgress'
import { currentStage, heldParts, isRequiredSlot, stageName, workDocLabel, workDocTargetLabel } from './workDocNames'
import { organisingStatus, question, type Decision, type OrganisingStatus } from './workDocsStatus'

export interface WorkDocsActions {
  busy: boolean
  openSettings: () => void
  openBackfill: () => void
  /** All that waits, or the one named. */
  decide: (entryId?: string) => void
  organise: () => void
  createDocuments: () => void
  /** Asks to let every Project reader read the documents held to this person. */
  release: () => void
  /** The last read failed: what is shown is from the one before. */
  unread: boolean
  refresh: () => void
}

/** Where a decision would land, by the number and name the person browses by. */
export function placeText(entry: Decision['entry'], documents: WorkDocsStateDto['documents'], t: (key: string, options?: Record<string, unknown>) => string): string {
  const target = entry.suggestion?.target
  if (!target) return t('work_docs.place.open')
  const name = workDocTargetLabel(target, documents, t)
  return t(target.is_new ? 'work_docs.place.new' : entry.suggestion!.current !== null ? 'work_docs.place.change' : 'work_docs.place.add', { name })
}

const excerpt = (text: string) => { const line = text.replace(/\s+/gu, ' ').trim(); return [...line].length > 60 ? `${[...line].slice(0, 60).join('')}…` : line }

/** One line on why nothing is organised, or when it goes on, and the one thing to do about it. */
export function StatusLine({ status, actions }: { status: OrganisingStatus; actions: Pick<WorkDocsActions, 'busy' | 'openSettings' | 'organise'> }) {
  const { t } = useAppTranslation()
  const Icon = status.tone === 'warning' ? TriangleAlert : Info
  return <div role="status" className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg px-3 py-2.5 text-sm ${status.tone === 'warning' ? 'bg-warning/10 text-foreground' : 'bg-muted/60 text-muted-foreground'}`}>
    <Icon className={`size-4 shrink-0 ${status.tone === 'warning' ? 'text-warning' : ''}`} aria-hidden />
    <span className="min-w-0 flex-1 basis-52 break-words">{status.text}</span>
    {status.action === 'settings' && <Button size="sm" variant="outline" className={rowTouch} onClick={actions.openSettings}>{t('work_docs.open_settings')}</Button>}
    {(status.action === 'organise' || status.action === 'retry') && <Button size="sm" variant="outline" className={rowTouch} disabled={actions.busy} onClick={actions.organise}>
      {t(status.action === 'retry' ? 'work_docs.organise' : 'work_docs.organise_again')}
    </Button>}
  </div>
}

/**
 * The first thing in the Project's documents: where the work stands and how to
 * go on, then what only the person can decide. How the documents are kept —
 * numbering, reading rules, failed runs — is not their business and not shown;
 * what they can do about it is.
 */
export function WorkDocsOverview({ state, waiting, running, noteHref, actions }: {
  state: WorkDocsStateDto
  waiting: readonly Decision[]
  running: boolean
  noteHref: (noteId: string) => string
  actions: WorkDocsActions
}) {
  const { t } = useAppTranslation()
  const { settings, current, can_write } = state
  const status = organisingStatus(state, t)
  const stage = currentStage(settings.groups)
  const { listed, restorable, gone } = heldParts(state)
  const missing = state.missing_required.filter(isRequiredSlot)
  const summary = state.documents.find(doc => doc.note_id === current?.note_id)
  const summaryName = summary ? workDocLabel(summary, t) : t('work_docs.name.00')
  return <div className="space-y-5">
    {running && <p role="status" className="flex items-center gap-2 text-sm text-info"><Spinner size="sm" className="motion-reduce:animate-none" />{t('work_docs.running')}</p>}
    {status && <StatusLine status={status} actions={actions} />}
    <WorkSection headingId="work-docs-current" title={t('work_docs.current')}
      action={current && <SpaceLink to={noteHref(current.note_id)} className="text-sm text-accent-foreground hover:underline max-md:inline-flex max-md:min-h-[44px] max-md:items-center">{t('work_docs.current_open', { name: summaryName })}</SpaceLink>}>
      <div className="space-y-2 rounded-lg border border-border bg-card px-4 py-3">
        {stage && <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-info">{t('work_docs.stage_now', { title: stageName(stage, t) })}</span>
          {stage.started_at && <span>{t('work_docs.stage_since', { date: formatDate(stage.started_at) })}</span>}
        </p>}
        {current ? <>
          <MarkdownReader markdown={current.text} />
          <p className="text-xs text-muted-foreground">{t('work_docs.updated', { date: formatDate(current.updated_at) })}{current.truncated ? ` · ${t('work_docs.current_more', { name: summaryName })}` : ''}</p>
          {current.outdated.map(item => <StatusLine key={item.text} actions={actions} status={{ tone: 'muted', action: null,
            text: t('work_docs.outdated', { text: excerpt(item.text), target: item.target, date: formatDate(item.landed_at) }) }} />)}
        </> : <p className="text-sm text-muted-foreground">{t('work_docs.current_none')}</p>}
        <WorkDocsProgress progress={state.progress} projectId={settings.project_id} />
      </div>
    </WorkSection>
    {waiting.length > 0 && <WorkSection headingId="work-docs-decisions" title={t('work_docs.decisions')} count={waiting.length}
      action={waiting.length > 1 && <Button size="sm" variant="ghost" className={rowTouch} onClick={() => actions.decide()}>{t('work_docs.decide_all')}</Button>}>
      <WorkList limit={3}>{waiting.map(({ entry }) => (
        <WorkRow key={entry.id} tone="decision" status={placeText(entry, state.documents, t)} title={question(entry)} basis={question(entry) === entry.summary ? null : entry.summary}
          actions={<Button size="sm" variant="outline" className={rowTouch} onClick={() => actions.decide(entry.id)}>{t('work_docs.decide')}</Button>} />
      ))}</WorkList>
    </WorkSection>}
    {actions.unread && <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-muted/60 px-3 py-2.5 text-sm text-muted-foreground">
      <Info className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 basis-52 break-words">{t('work_docs.unread')}</span>
      <Button size="sm" variant="outline" className={rowTouch} disabled={actions.busy} onClick={actions.refresh}>{t('work_docs.refresh')}</Button>
    </div>}
    {state.held.others_read_project && state.held.note_ids.length > 0 && <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-warning/10 px-3 py-2.5 text-sm text-foreground">
      <Lock className="size-4 shrink-0 text-warning" aria-hidden />
      <div className="min-w-0 flex-1 basis-52 space-y-1 break-words">
        {listed.length > 0 && <p>{t(state.held.mail ? 'work_docs.held.mail' : 'work_docs.held.private', { count: listed.length })}</p>}
        {restorable.length > 0 && <p>{t('work_docs.held.restorable', { count: restorable.length })}</p>}
        {gone > 0 && <p>{t('work_docs.held.names', { count: gone })}</p>}
      </div>
      <Button size="sm" variant="outline" className={rowTouch} disabled={actions.busy} onClick={actions.release}>{t('work_docs.held.release')}</Button>
    </div>}
    {state.withheld_documents > 0 && <p className="flex items-start gap-2 text-xs text-muted-foreground"><Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden />{t('work_docs.held.withheld', { count: state.withheld_documents })}</p>}
    {state.directories.length > 0 && <WorkSection headingId="work-docs-directories" title={t('work_docs.directory.title')} count={state.directories.length}>
      <ul className="divide-y divide-border rounded-lg border border-border bg-card">{state.directories.map(directory => {
        const own = state.documents.filter(doc => doc.collection_id === directory.id && doc.status === 'active')
        const top = own.find(doc => doc.slot_code === '00' && !doc.superseded)
        return <li key={directory.id} className="space-y-1 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            {top ? <SpaceLink to={noteHref(top.note_id)} className="min-w-0 break-words text-sm font-medium text-accent-foreground hover:underline max-md:inline-flex max-md:min-h-[44px] max-md:items-center">{directory.name}</SpaceLink>
              : <span className="min-w-0 break-words text-sm font-medium">{directory.name}</span>}
            <span className="text-xs tabular-nums text-muted-foreground">{t('work_docs.directory.count', { count: own.length })}</span>
          </div>
          <DirectoryGoal directory={directory} />
        </li>
      })}</ul>
    </WorkSection>}
    {missing.length > 0 && <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-muted/60 px-3 py-2.5 text-sm text-muted-foreground">
      <span className="min-w-0 flex-1 basis-52 break-words">{t(settings.enabled ? 'work_docs.missing' : 'work_docs.missing_off', { names: missing.map(slot => `${slot} ${t(`work_docs.name.${slot}`)}`).join(t('work_docs.list_separator')) })}</span>
      {can_write && settings.enabled && <Button size="sm" variant="outline" className={rowTouch} disabled={actions.busy} onClick={actions.createDocuments}>{t('work_docs.restore')}</Button>}
    </div>}
  </div>
}

/** What a directory of its own is for and when it is done; above its documents and in the list of directories. */
export function DirectoryGoal({ directory }: { directory: WorkDocDirectoryDto }) {
  const { t } = useAppTranslation()
  return <div className="space-y-0.5 break-words text-xs text-muted-foreground">
    <p>{t('work_docs.directory.goal', { text: directory.goal })}</p>
    <p>{t('work_docs.directory.acceptance', { text: directory.acceptance })}</p>
  </div>
}

/** Before there are documents: that they come by themselves, or what has to be done first and where. */
export function WorkDocsEmpty({ state, running, actions, compact = false }: { state: WorkDocsStateDto; running: boolean; actions: WorkDocsActions; compact?: boolean }) {
  const { t } = useAppTranslation()
  const { settings, can_write } = state
  const problem = settings.executor_problem
  const byAgent = settings.executor.kind === 'agent'
  const reason = running ? t('work_docs.empty_running')
    : !settings.enabled ? t(can_write ? 'work_docs.empty_off' : 'work_docs.empty_off_reader')
      : !problem ? t('work_docs.empty_auto')
        : problem === 'agent_host_owner_only' ? t('work_docs.empty_agent_owner')
          : byAgent ? t(problem === 'agent_offline' ? 'work_docs.empty_agent_offline' : 'work_docs.empty_agent', { reason: t(`work_docs.agent_state.${problem}`) })
            : t(problem === 'provider_unavailable' ? 'work_docs.empty_model_gone' : 'work_docs.empty_model')
  const blocked = !settings.enabled || (problem !== null && problem !== 'agent_host_owner_only')
  // What gets the documents going comes first; making them empty now is the extra.
  const buttons: ReactNode = can_write && !running && <div className={`flex flex-wrap gap-2 ${compact ? '' : 'justify-center'}`}>
    {blocked && <Button size="sm" className={rowTouch} onClick={actions.openSettings}>{t(settings.enabled ? 'work_docs.empty_configure' : 'work_docs.empty_turn_on')}</Button>}
    {!blocked && <Button size="sm" variant="outline" className={rowTouch} onClick={actions.openBackfill}>{t('work_docs.empty_backfill')}</Button>}
    {settings.enabled && <Button size="sm" variant="outline" className={rowTouch} disabled={actions.busy} onClick={actions.createDocuments}>{t('work_docs.create_structure')}</Button>}
  </div>
  return compact
    ? <WorkSection headingId="work-docs-empty" title={t('work_docs.folder')}><p className="text-sm text-muted-foreground">{reason}</p>{buttons}</WorkSection>
    : <EmptyState title={t('work_docs.none')} description={reason} action={buttons || undefined} />
}
