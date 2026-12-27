import { type ReactNode, useEffect, useRef } from 'react'
import { ChevronDown } from 'lucide-react'
import type { OperationInput, WorkDocDocumentDto, WorkDocsStateDto } from '@rainver/protocol'
import { workDocsApi } from '../../../api/client'
import { Badge } from '../../../components/ui/badge'
import { Button } from '../../../components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../../components/ui/collapsible'
import { Input } from '../../../components/ui/input'
import { Label } from '../../../components/ui/label'
import { Select, type SelectOption } from '../../../components/ui/select'
import { Textarea } from '../../../components/ui/textarea'
import { useAppTranslation } from '../../../i18n'
import { formatDate } from '../../../i18n/format'
import { rowTouch } from '../overview/WorkList'
import { currentStage, directoryOf, stageName, workDocLabel, workDocSection, workDocTargetLabel } from './workDocNames'
import type { RunWorkDocsCommand } from './workDocsCommands'
import { decisions, question, type Decision } from './workDocsStatus'

/** What the person changed on one decision, kept while the dialog closes or the state is read again. */
export interface ReviewDraft { text?: string; place?: string; title?: string; stage?: string }
/** What became of the last decision: where it was written, or why it was not. */
export interface ReviewOutcome { tone: 'success' | 'warning'; text: string; noteId?: string }

const SUGGESTED = 'suggested', NEW = 'new'
type Target = OperationInput<'project.work_docs.entry.resolve'>['target']

/**
 * What waits for the person: one card per decision, however many records it
 * rests on. Each shows the question, the words as they stand beside the words
 * proposed, and where they go; all of it can be changed, and nothing is written
 * anywhere but the place the card names.
 */
export function WorkDocsReview({ projectId, state, reviewing, told, showAll, drafts, setDraft, settled, busy, run }: {
  projectId: string
  state: WorkDocsStateDto
  reviewing: string | null
  /** The dialog already says what became of the item. */
  told: boolean
  showAll: () => void
  drafts: Record<string, ReviewDraft>
  setDraft: (entryId: string, patch: ReviewDraft) => void
  settled: (outcome: ReviewOutcome) => void
  busy: boolean
  run: RunWorkDocsCommand
}) {
  const { t } = useAppTranslation()
  const waiting = decisions(state)
  const shown = reviewing ? decisions(state, reviewing).filter(item => item.entries.some(entry => entry.id === reviewing)) : waiting
  // Going from a list to one item removes the button that was pressed: the item takes the focus.
  const target = useRef<HTMLLIElement>(null)
  useEffect(() => { if (reviewing) target.current?.focus() }, [reviewing])
  return <>
    {shown.length ? <ul className="space-y-3">{shown.map(item => (
      <li key={item.entry.id} {...(reviewing && { ref: target, tabIndex: -1 })}
        className="space-y-3 rounded-lg border border-border bg-card p-3 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:p-4">
        <DecisionCard projectId={projectId} state={state} item={item} draft={drafts[item.entry.id] ?? {}} setDraft={patch => setDraft(item.entry.id, patch)} settled={settled} busy={busy} run={run} />
      </li>
    ))}</ul> : !(told && reviewing) && <p role="status" className="text-sm text-muted-foreground">{t(reviewing ? 'work_docs.review_settled' : 'work_docs.no_review')}</p>}
    {waiting.some(item => !shown.some(other => other.entry.id === item.entry.id)) && <Button size="sm" variant="outline" className={rowTouch} onClick={showAll}>{t('work_docs.review_all', { count: waiting.length })}</Button>}
  </>
}

function DecisionCard({ projectId, state, item, draft, setDraft, settled, busy, run }: {
  projectId: string
  state: WorkDocsStateDto
  item: Decision
  draft: ReviewDraft
  setDraft: (patch: ReviewDraft) => void
  settled: (outcome: ReviewOutcome) => void
  busy: boolean
  run: RunWorkDocsCommand
}) {
  const { t } = useAppTranslation()
  const { entry, entries } = item
  const { suggestion } = entry
  const { groups } = state.settings
  const proposed = suggestion?.target ?? null
  // The document it was meant for is gone, or not this person's to read: a place has to be named, none is guessed.
  const lost = Boolean(suggestion?.note_id) && !proposed
  const text = draft.text ?? suggestion?.text ?? entry.summary
  const place = draft.place ?? (lost ? '' : SUGGESTED)
  const current = suggestion?.current ?? null
  const replaceable = place === SUGGESTED && current !== null
  const active = state.documents.filter(doc => doc.status === 'active' && !doc.superseded)
  const proposedName = proposed && workDocTargetLabel(proposed, state.documents, t)
  const stage = draft.stage ?? String(currentStage(groups)?.number ?? '')
  const asked = question(entry)

  /** A document of a directory is offered under that directory's name: its number alone would name another one. */
  const placeLabel = (doc: WorkDocDocumentDto) => {
    const directory = directoryOf(doc, state.directories), { label } = workDocSection(doc, groups, t, directory)
    return directory ? `${directory.name} · ${label}` : label
  }
  const options: SelectOption[] = [
    ...(lost ? [] : [{
      value: SUGGESTED,
      label: !proposed ? t('work_docs.place.by_content') : t(proposed.is_new ? 'work_docs.place.suggested_new' : 'work_docs.place.suggested', { name: proposedName }),
    }]),
    ...active.filter(doc => doc.note_id !== proposed?.note_id).map(doc => ({ value: doc.note_id, label: workDocLabel(doc, t), groupLabel: placeLabel(doc) })),
    { value: NEW, label: t('work_docs.place.create'), groupLabel: t('work_docs.place.other') },
  ]
  const chosen = active.find(doc => doc.note_id === place)
  const newTitle = (draft.title ?? '').trim()
  const target: Target | undefined = place === SUGGESTED ? undefined
    : place === NEW ? { new_document_title: newTitle, ...(stage && { group_number: Number(stage) }) } : { note_id: place }
  const ready = text.trim().length > 0 && place !== '' && (place !== NEW || newTitle.length >= 2)

  const stageOf = (number: number | null) => { const group = groups.find(value => value.number === number); return group ? stageName(group, t) : null }
  const named = (key: string, name: string, stageTitle: string | null) => t(stageTitle ? `work_docs.outcome.${key}_in` : `work_docs.outcome.${key}`, { name, stage: stageTitle ?? '' })
  const outcome = place === '' ? t('work_docs.outcome.choose')
    : place === NEW ? (newTitle.length >= 2 ? named('create', newTitle, stageOf(Number(stage))) : t('work_docs.outcome.name_it'))
      : chosen ? named('add', workDocLabel(chosen, t), null)
        : !proposed ? t('work_docs.outcome.by_content')
          : proposed.is_new ? named('create', proposedName!, stageOf(proposed.group_number))
            : t(replaceable ? 'work_docs.outcome.replace' : proposed.section ? 'work_docs.outcome.add_section' : 'work_docs.outcome.add', { name: proposedName, section: proposed.section ?? '' })

  const resolve = async (decision: 'apply' | 'discard', mode?: 'replace') => {
    let result: { status?: string; note_id?: string | null } | null = null
    const words = text.trim()
    const failure = await run(
      `resolve:${entry.id}:${mode ?? decision}${decision === 'apply' ? `:${JSON.stringify([words, target])}` : ''}`,
      async key => (result = await workDocsApi.resolve({ project_id: projectId, entry_id: entry.id, decision, ...(mode && { mode }), ...(decision === 'apply' && { text: words, ...(target && { target }) }) }, key)),
    )
    if (failure) { if (failure === 'conflict') settled({ tone: 'warning', text: t('work_docs.resolve_conflict') }); return }
    if (decision === 'discard') return settled({ tone: 'success', text: t('work_docs.discarded') })
    const done = result as { status?: string; note_id?: string | null } | null
    if (done?.status !== 'applied') return settled({ tone: 'warning', text: t('work_docs.resolve_withdrawn') })
    settled({ tone: 'success', text: t('work_docs.written'), ...(done.note_id && { noteId: done.note_id }) })
  }

  const field = `wd-${entry.id}`
  const compared: ReactNode = current !== null && <div className="min-w-0 space-y-1">
    <Label asChild><p>{t('work_docs.now')}</p></Label>
    <div data-testid="work-docs-current-text" className="max-h-60 overflow-y-auto whitespace-pre-wrap rounded-md bg-muted/60 px-3 py-2 text-sm [overflow-wrap:anywhere]">{current}</div>
  </div>
  return <>
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <Badge variant="secondary">{t(`work_docs.kind.${entry.kind}`)}</Badge>
        <span className="text-muted-foreground">{t(`work_docs.source.${entry.source.kind}`)} · {formatDate(entry.source.occurred_at)}</span>
      </div>
      <h3 className="break-words text-sm font-medium">{asked}</h3>
      {asked !== entry.summary && entries.length === 1 && <p className="break-words text-xs text-muted-foreground">{entry.summary}</p>}
      {entries.length > 1 && <Collapsible>
        <CollapsibleTrigger className="group inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:underline">
          {t('work_docs.based_on', { count: entries.length })}<ChevronDown className="size-3 transition-transform group-data-[state=open]:rotate-180" />
        </CollapsibleTrigger>
        <CollapsibleContent><ul className="list-disc space-y-0.5 pl-4 pt-1 text-xs text-muted-foreground">{entries.map(row => <li key={row.id}>{row.summary}</li>)}</ul></CollapsibleContent>
      </Collapsible>}
    </div>
    <div className={current !== null ? 'grid gap-3 sm:grid-cols-2' : ''}>
      {compared}
      <div className="min-w-0 space-y-1">
        <Label htmlFor={`${field}-text`}>{t(current !== null ? 'work_docs.proposed' : 'work_docs.edit_before_apply')}</Label>
        <Textarea id={`${field}-text`} value={text} rows={Math.min(8, Math.max(3, Math.ceil(text.length / 60)))} onChange={event => setDraft({ text: event.target.value })} />
      </div>
    </div>
    {suggestion && suggestion.replaces > 0 && current === null && !lost && <p className="text-xs text-warning">{t('work_docs.passage_changed')}</p>}
    <div className="space-y-2">
      <div className="space-y-1">
        <Label>{t('work_docs.place.label')}</Label>
        {lost && <p className="text-xs text-warning">{t('work_docs.place.lost')}</p>}
        <Select portal={false} wrapLabels wrapValue className="tabular-nums" ariaLabel={t('work_docs.place.label')} value={place} disabled={busy} onChange={value => setDraft({ place: value })} options={options} />
      </div>
      {place === NEW && <div className="grid gap-2 sm:grid-cols-2">
        <div className="space-y-1"><Label htmlFor={`${field}-title`}>{t('work_docs.place.title')}</Label>
          <Input id={`${field}-title`} value={draft.title ?? ''} maxLength={60} placeholder={t('work_docs.place.title_example')} onChange={event => setDraft({ title: event.target.value })} /></div>
        {groups.length > 0 && <div className="space-y-1"><Label>{t('work_docs.place.stage')}</Label>
          <Select portal={false} wrapLabels ariaLabel={t('work_docs.place.stage')} value={stage} disabled={busy} onChange={value => setDraft({ stage: value })}
            options={[...groups].reverse().map(group => ({ value: String(group.number), label: group.status === 'open' ? t('work_docs.place.stage_current', { title: stageName(group, t) }) : stageName(group, t) }))} /></div>}
      </div>}
      <p className="text-xs text-muted-foreground" data-testid="work-docs-outcome">{outcome}</p>
    </div>
    <div className="flex flex-wrap gap-2">
      {replaceable && <Button size="sm" className={rowTouch} disabled={busy || !ready} onClick={() => void resolve('apply', 'replace')}>{t('work_docs.apply_replace')}</Button>}
      <Button size="sm" className={rowTouch} variant={replaceable ? 'outline' : 'default'} disabled={busy || !ready} onClick={() => void resolve('apply')}>{t(replaceable ? 'work_docs.apply_beside' : 'work_docs.apply')}</Button>
      <Button size="sm" className={rowTouch} variant="outline" disabled={busy} onClick={() => void resolve('discard')}>{t('work_docs.discard')}</Button>
    </div>
  </>
}
