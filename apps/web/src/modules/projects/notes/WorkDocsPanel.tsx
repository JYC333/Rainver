import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ClipboardCheck, Download, History, ListChecks, Settings2, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import { WORK_DOC_RELEASE_MAX, type WorkDocHeldAwayDto, type WorkDocsStateDto } from '@rainver/protocol'
import { workDocsApi, type ModelProviderOut } from '../../../api/client'
import { commandOutcomeUnknown } from '../../../api/operations'
import { ApiRequestError } from '../../../api/transport'
import { ProjectDocuments } from '../../knowledge/notes-tree/ProjectDocuments'
import { usePeriodicRefresh } from '../../../hooks/usePeriodicRefresh'
import { DropdownMenuItem, DropdownMenuSeparator } from '../../../components/ui/dropdown-menu'
import { Button } from '../../../components/ui/button'
import { ConfirmDialog } from '../../../components/ui/dialog'
import { EmptyState } from '../../../components/ui/empty-state'
import { Skeleton } from '../../../components/ui/skeleton'
import { useAppTranslation } from '../../../i18n'
import { errMsg } from '../../../lib/utils'
import { directoryOf, heldParts, isRequiredSlot, workDocExcerpt, workDocLabel, workDocNameNow, workDocNumber, workDocSection } from './workDocNames'
import { decisions, organisingStatus } from './workDocsStatus'
import { today, type RunWorkDocsCommand, type UpdateWorkDocsSettings, type WorkDocsView } from './workDocsCommands'
import { WorkDocsDialog } from './WorkDocsDialog'
import { DirectoryGoal, WorkDocsEmpty, WorkDocsOverview, type WorkDocsActions } from './WorkDocsOverview'

const releaseIntent = (part: readonly string[]) => `release:${part.join()}`
/** How often the state is read again while an organisation or backfill is queued or running. */
const ACTIVE_JOB_POLL_MS = 5000
/**
 * The Project's work documents, from Project Notes. The documents are browsed
 * in the Notes tree and list; this supplies what the tree decorates them with:
 * the numbers, names and stages they are browsed by, the overview above the list, the
 * folder menu, the count waiting for a person and the per-document deprecation.
 * Every action is a keyed Operation Core command; the server checks access,
 * audience and revision again.
 *
 * It stays mounted with the Notes page: while a background job is queued or
 * running it reads the state again, and when one finishes it says the notes
 * changed (`onNotesChanged`) so the tree shows new documents.
 */
export function WorkDocsPanel({ projectId, providers, onNotesChanged, children }: {
  children?: ReactNode
  projectId: string
  providers: ModelProviderOut[]
  onNotesChanged?: () => void
}) {
  const { t } = useAppTranslation()
  const [read, setRead] = useState<WorkDocsStateDto | null>(null)
  /** Documents a release has opened that no later read has told of yet, each with the last read begun before it. */
  const [opened, setOpened] = useState<ReadonlyMap<string, number>>(new Map())
  /** Parts of a release whose outcome is not known: each goes again as it was, under its own key. */
  const unsettled = useRef<Array<readonly string[]>>([])
  /** What was read, without what was opened since: also while it cannot be read again, that is neither offered nor sent. */
  const state = useMemo(() => read && opened.size ? { ...read, held: { ...read.held, note_ids: read.held.note_ids.filter(id => !opened.has(id)), restorable: read.held.restorable.filter(doc => !opened.has(doc.note_id)) } } : read, [read, opened])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<WorkDocsView>('entries')
  const [reviewing, setReviewing] = useState<string | null>(null)
  const [deprecating, setDeprecating] = useState<string | null>(null)
  const [releasing, setReleasing] = useState<string[] | null>(null)
  /** A release under way, from its first request until the state is read again; the ref holds off a second one at once. */
  const [sending, setSending] = useState(false)
  const sendingNow = useRef(false)
  const pending = busy || sending
  const keys = useRef(new Map<string, string>())
  /** One key per intended change, reused when the same change is retried, replaced once it settles. */
  const keyFor = (intent: string) => { let key = keys.current.get(intent); if (!key) { key = crypto.randomUUID(); keys.current.set(intent, key) } return key }

  /** `entryId` names the one item to confirm; every other way in shows all that waits. */
  function show(next: WorkDocsView, entryId: string | null = null) {
    setView(next)
    setReviewing(entryId)
    setOpen(true)
  }

  const request = useRef(0)
  const load = useCallback(async (signal?: AbortSignal) => {
    const generation = ++request.current
    try {
      const next = await workDocsApi.state(projectId, { signal })
      if (generation !== request.current || signal?.aborted) return
      setError(null)
      setRead(next)
      setOpened(known => { const later = [...known].filter(([, before]) => before >= generation); return later.length === known.size ? known : new Map(later) })
      const held = new Set(next.held.note_ids)
      unsettled.current = unsettled.current.filter(part => part.every(id => held.has(id)) || (keys.current.delete(releaseIntent(part)), false))
    } catch (caught) {
      if (generation !== request.current || signal?.aborted) return
      if (caught instanceof ApiRequestError && [401, 403, 404].includes(caught.status)) setRead(null)
      setError(errMsg(caught))
    }
  }, [projectId])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])
  useEffect(() => { if (open) void load() }, [open, load])
  // A different conversation can create the folder while this page is idle.
  usePeriodicRefresh(load, 30_000, !pending)

  // Follow a background job to its end, also when the dialog is closed; its writes land in the notes tree.
  const activeJobIds = (state?.jobs ?? []).filter(job => job.status === 'queued' || job.status === 'running').map(job => job.id).join(',')
  // Between two batches of a backfill there is a moment without a job.
  const following = activeJobIds !== '' || (state?.backfills ?? []).some(item => item.status === 'active')
  const treeVersion = JSON.stringify([activeJobIds, state?.settings.folder_id, state?.documents.map(doc => [doc.note_id, doc.version])])
  // `null` until the first state arrives: that first observation is a baseline, not a change.
  const followed = useRef<string | null>(null)
  const notesChanged = useRef(onNotesChanged)
  useEffect(() => { notesChanged.current = onNotesChanged }, [onNotesChanged])
  useEffect(() => {
    if (!state) return
    const previous = followed.current
    followed.current = treeVersion
    // A job appearing (its admission may have just created the structure) or ending both change the tree.
    if (previous !== null && previous !== treeVersion) notesChanged.current?.()
    if (!following || sending) return
    const timer = window.setTimeout(() => { void load() }, ACTIVE_JOB_POLL_MS)
    return () => window.clearTimeout(timer)
  }, [following, sending, treeVersion, state, load])

  /** One keyed command and what it says; the caller holds the controls and reads the state again. */
  const send: RunWorkDocsCommand = async (intent, action, success) => {
    try {
      const result = await action(keyFor(intent))
      keys.current.delete(intent)
      const message = success?.(result)
      if (message) toast.success(message)
      return null
    } catch (caught) {
      const unknown = commandOutcomeUnknown(caught), status = caught instanceof ApiRequestError && !unknown ? caught.status : 0
      if (!unknown) keys.current.delete(intent)
      // A decision says so where it was made, beside what it says now.
      if (status === 409) { if (!intent.startsWith('resolve:')) toast.error(t(intent.startsWith('settings:') ? 'work_docs.conflict' : 'work_docs.changed')) }
      else if (status === 422 && intent.startsWith('settings:')) toast.error(t('work_docs.choice_refused'))
      else toast.error(errMsg(caught))
      return status === 409 ? 'conflict' : 'failed'
    }
  }
  const run: RunWorkDocsCommand = async (intent, action, success) => {
    setBusy(true)
    const failure = await send(intent, action, success)
    if (!failure) onNotesChanged?.()
    setBusy(false)
    await load()
    return failure
  }

  const noteHref = (noteId: string) => `/projects/${projectId}/notes/${noteId}`
  const settings = state?.settings
  const canWrite = Boolean(state?.can_write)
  const updateSettings: UpdateWorkDocsSettings = patch => {
    if (settings) void run(`settings:${settings.revision}:${JSON.stringify(patch)}`, key => workDocsApi.updateSettings({ project_id: projectId, expected_revision: settings.revision, ...patch }, key), () => t('work_docs.saved'))
  }

  async function exportMarkdown() {
    try {
      const blob = await workDocsApi.exportZip(projectId)
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `work-docs-${today()}.zip`
      link.click()
      URL.revokeObjectURL(url)
    } catch (caught) { toast.error(errMsg(caught)) }
  }

  const waiting = decisions(state)
  const reviewCount = waiting.length
  const running = activeJobIds !== ''
  // Why the saved choice cannot organise for this person now. Nothing else is used instead: what was recorded waits.
  const problem = settings?.executor_problem ?? null
  const byAgent = settings?.executor.kind === 'agent'
  const organise = () => void run('consolidate', key => workDocsApi.consolidate(projectId, key),
    result => t(`work_docs.organise_result.${(result as { outcome: string }).outcome}`))
  const actions: WorkDocsActions = {
    busy: pending, organise,
    openSettings: () => show('settings'), openBackfill: () => show('backfill'),
    decide: entryId => show('review', entryId ?? null),
    release: () => setReleasing(state?.held.note_ids ?? []),
    unread: error !== null, refresh: () => { setBusy(true); void load().finally(() => setBusy(false)) },
    createDocuments: () => void run('structure', key => workDocsApi.ensureStructure(projectId, key), () => t('work_docs.structure_ready')),
  }
  const emptyPane = (
    <div className="h-full overflow-y-auto p-6">
      {!state ? (
        <EmptyState title={t('work_docs.load_failed')}
          action={<Button size="sm" variant="outline" onClick={() => void load()}>{t('work_docs.retry')}</Button>} />
      ) : settings?.folder_id ? (
        <Skeleton className="h-32 w-full" />
      ) : <WorkDocsEmpty state={state} running={running} actions={actions} />}
    </div>
  )

  const blocked = !settings?.enabled ? 'off' : !problem ? null : !byAgent ? 'model' : problem === 'agent_offline' || problem === 'agent_model_unavailable' ? problem : 'agent'
  const menu = <>
    {reviewCount > 0 && <DropdownMenuItem onSelect={() => show('review')}>
      <ClipboardCheck className="size-4" /> {t('work_docs.review_count', { count: reviewCount })}
    </DropdownMenuItem>}
    <DropdownMenuItem onSelect={() => show('entries')}><ListChecks className="size-4" /> {t('work_docs.entries')}</DropdownMenuItem>
    <DropdownMenuSeparator />
    {canWrite && <DropdownMenuItem disabled={pending || blocked !== null} onSelect={organise}>
      <Sparkles className="size-4" /> {t('work_docs.organise')}
      {blocked && <span className="ml-auto pl-2 text-xs">{t(`work_docs.organise_blocked.${blocked}`)}</span>}
    </DropdownMenuItem>}
    {canWrite && <DropdownMenuItem onSelect={() => show('backfill')}><History className="size-4" /> {t('work_docs.backfill')}</DropdownMenuItem>}
    <DropdownMenuItem disabled={!state?.documents.length} onSelect={() => void exportMarkdown()}><Download className="size-4" /> {t('work_docs.export')}</DropdownMenuItem>
    {state && <>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => show('settings')}><Settings2 className="size-4" /> {t('work_docs.settings')}</DropdownMenuItem>
    </>}
  </>

  const overview = !state ? null : settings?.folder_id
    ? <WorkDocsOverview state={state} waiting={waiting} running={running} noteHref={noteHref} actions={actions} />
    : <WorkDocsEmpty compact state={state} running={running} actions={actions} />
  const status = organisingStatus(state, t)

  /**
   * Exactly the documents the person confirmed, in as many requests as they take; the first that fails ends it. A part
   * whose outcome is unknown goes again by itself, as it was, so nothing confirmed since is put under its key. Read again
   * once, at the end, whatever went wrong before: what was opened shows whether or not that read succeeds, and what is left is offered again.
   */
  async function release(noteIds: readonly string[]) {
    if (sendingNow.current) return
    sendingNow.current = true
    setSending(true)
    try {
      const left = new Set(noteIds.filter(id => !opened.has(id)))
      const parts = unsettled.current.filter(part => part.every(id => left.has(id)))
      for (const id of parts.flat()) left.delete(id)
      for (let rest = [...left]; rest.length; rest = rest.slice(WORK_DOC_RELEASE_MAX)) parts.push(rest.slice(0, WORK_DOC_RELEASE_MAX))
      let changed = false
      for (const part of parts) {
        const intent = releaseIntent(part)
        const failure = await send(intent, key => workDocsApi.releaseDocuments(projectId, [...part], key), () => part === parts.at(-1) ? t('work_docs.held.released') : null)
        unsettled.current = unsettled.current.filter(item => item !== part)
        if (failure) { if (keys.current.has(intent)) unsettled.current.push(part); break }
        const before = request.current
        setOpened(known => new Map([...known, ...part.map(id => [id, before] as const)]))
        changed = true
      }
      if (changed) onNotesChanged?.()
    } finally {
      await load()
      sendingNow.current = false
      setSending(false)
    }
  }
  const opening = releasing && state && heldParts(state, releasing)
  const namesOnly = opening && !opening.listed.length && !opening.restorable.length

  function documentState(noteId: string) {
    const doc = state?.documents.find(row => row.note_id === noteId)
    if (!doc) return null
    const required = doc.status === 'active' && !doc.superseded && isRequiredSlot(doc.slot_code)
    return {
      number: workDocNumber(doc.slot_code),
      nameOf: (title: string) => workDocNameNow(title, doc, t),
      summaryOf: (excerpt: string | null) => required ? t(`work_docs.about.${doc.slot_code}`) : excerpt && workDocExcerpt(excerpt),
      section: workDocSection(doc, settings?.groups ?? [], t, directoryOf(doc, state!.directories)),
      onlyYou: state!.held.others_read_project && state!.held.note_ids.includes(noteId),
      deprecated: doc.status === 'deprecated',
      deprecate: canWrite && doc.status === 'active' && !required ? () => setDeprecating(noteId) : undefined,
    }
  }

  /** A directory's own folder says what it is for; the Project's folder and any other keep the Project's overview. */
  const directoryOverview = (folderId: string) => {
    const directory = state?.directories.find(item => item.folder_id === folderId)
    return directory ? <DirectoryGoal directory={directory} /> : null
  }

  return <>
    <ProjectDocuments.Provider value={state || error ? {
      projectId, folderId: settings?.folder_id ?? null, directoryFolderIds: (state?.directories ?? []).flatMap(item => item.folder_id ?? []), directoryOverview, menu, emptyPane, overview, documentState,
      reviewCount, openReview: () => show('review'), running, attention: status?.tone === 'warning' ? status.text : null,
    } : null}>
      {children}
    </ProjectDocuments.Provider>
    <WorkDocsDialog projectId={projectId} view={view} reviewing={reviewing} show={show} open={open} onOpenChange={setOpen}
      state={state} error={error} retry={() => void load()} busy={pending} running={running} actions={actions} noteHref={noteHref}
      providers={providers} run={run} updateSettings={updateSettings} />
    {releasing && opening && (
      <ConfirmDialog
        open onOpenChange={next => { if (!next) setReleasing(null) }}
        title={t(namesOnly ? 'work_docs.held.release_names_title' : 'work_docs.held.release_title')} description={t(namesOnly ? 'work_docs.held.release_body_names' : state.held.mail ? 'work_docs.held.release_body_mail' : 'work_docs.held.release_body')} confirmLabel={t('work_docs.held.release')} variant="default"
        onConfirm={() => { const noteIds = releasing; setReleasing(null); void release(noteIds) }}
      >
        <div className="mb-3 max-h-64 space-y-3 overflow-y-auto text-sm">
          {opening.listed.length > 0 && <HeldNames docs={opening.listed} />}
          {opening.restorable.length > 0 && <div className="space-y-1"><p className="break-words">{t('work_docs.held.release_restorable', { count: opening.restorable.length })}</p><HeldNames docs={opening.restorable} /></div>}
          {opening.gone > 0 && <p className="break-words">{t('work_docs.held.release_names', { count: opening.gone })}</p>}
        </div>
      </ConfirmDialog>
    )}
    {deprecating && (
      <ConfirmDialog
        open onOpenChange={next => { if (!next) setDeprecating(null) }}
        title={t('work_docs.deprecate_title')} description={t('work_docs.deprecate_body')} confirmLabel={t('work_docs.deprecate')}
        onConfirm={() => { const noteId = deprecating; setDeprecating(null); void run(`deprecate:${noteId}`, key => workDocsApi.deprecate(projectId, noteId, key)) }}
      />
    )}
  </>
}

function HeldNames({ docs }: { docs: readonly WorkDocHeldAwayDto[] }) {
  const { t } = useAppTranslation()
  return <ul className="list-disc space-y-0.5 pl-4">{docs.map(doc => <li key={doc.note_id} className="break-words">{workDocLabel(doc, t)}</li>)}</ul>
}
