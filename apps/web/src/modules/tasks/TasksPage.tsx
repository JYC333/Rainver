import { useAppTranslation } from '../../i18n'
import { formatDate, formatDateTime } from '../../i18n/format'
import { TASK_STATUSES, type AllSpacesSource, type OperationInput } from '@rainver/protocol'
import { useState, useEffect } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ListTodo, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { agentsApi, allSpacesApi, boardsApi, tasksApi } from '../../api/client'
import { ApiRequestError } from '../../api/transport'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg } from '../../lib/utils'
import type { AgentOut, Board, Task } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Badge, StatusBadge } from '../../components/ui/badge'
import { Label } from '../../components/ui/label'
import { Select } from '../../components/ui/select'
import { Skeleton } from '../../components/ui/skeleton'
import { ScopeBadge } from '../../components/ScopeBadge'
import { SpaceBadge } from '../../components/SpaceBadge'
import { PartialSpacesNotice } from '../../components/AllSpaces'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import TaskCreateForm from './TaskCreateForm'
import { spacePath } from '../../core/navigation'
import { TASK_PRIORITY_OPTIONS, TASK_RISK_OPTIONS, TASK_TYPE_OPTIONS } from './taskFormOptions'

const PAGE_SIZE = 50
const statusOpts = TASK_STATUSES.map(value => ({ value, label: value }))

// `waiting_for_review` is open work: it stopped for a decision, which is the
// one state most worth seeing. Leaving it out would hide exactly the Tasks
// that are waiting on the person reading this list.
const OPEN_STATUSES = new Set(['inbox', 'ready', 'in_progress', 'waiting_for_review', 'blocked'])

function acPreview(task: Task): string | null {
  const raw = task.acceptance_criteria_json
  if (!raw || typeof raw !== 'object') return null
  try {
    const s = JSON.stringify(raw)
    return s.length > 120 ? `${s.slice(0, 117)}…` : s
  } catch {
    return null
  }
}

/** A Board belongs to one Space, so over all Spaces the filter names both. */
type BoardChoice = Board & { spaceId: string }

const BOARD_PAGE = 200
/** Every Board the person reads in one Space, page by page. One that moved between pages is kept once. */
async function everyBoard(spaceId: string, signal: AbortSignal): Promise<Board[]> {
  const boards = new Map<string, Board>()
  for (let offset = 0; ; offset += BOARD_PAGE) {
    const { items } = await boardsApi.list({ limit: String(BOARD_PAGE), offset: String(offset) }, { spaceId, signal })
    for (const board of items) boards.set(board.id, board)
    if (items.length < BOARD_PAGE) return [...boards.values()]
  }
}

type BoardSource = Pick<AllSpacesSource, 'space_id' | 'status'>

/**
 * The Boards of one Space, or of every Space the person is in through one read of them all. A Space that refuses has
 * none for this person; one that could not be read is named, so its missing Boards are said and can be asked again.
 */
async function readBoards(spaceId: string | null, signal: AbortSignal): Promise<{ items: BoardChoice[]; spaces: BoardSource[] }> {
  if (spaceId) return { items: (await everyBoard(spaceId, signal)).map(board => ({ ...board, spaceId })), spaces: [{ space_id: spaceId, status: 'ok' }] }
  const boards = new Map<string, BoardChoice>()
  const spaces = new Map<string, BoardSource>()
  for (let offset = 0; ; offset += BOARD_PAGE) {
    const page = await allSpacesApi.list<Board>('boards', { limit: BOARD_PAGE, offset }, { signal })
    for (const board of page.items) boards.set(board.id, { ...board, spaceId: board.space_id })
    for (const source of page.spaces) if (spaces.get(source.space_id)?.status !== 'failed') spaces.set(source.space_id, source)
    if (!page.has_more) return { items: [...boards.values()], spaces: [...spaces.values()] }
  }
}

export default function TasksPage() {
  // Refresh formatted timestamps when the app language changes.
  const { t } = useAppTranslation()
  const navigate = useNavigate()
  const { activeSpaceId, activeSpaceName, personalSpaceId, spaces, spacesLoading, spacesError, reloadSpaces, userId } = useSpace()
  const spaceLabel = useSpaceLabel()
  // The filters live in the address, so a reload, a way back and the same list in another Space keep them.
  const [params, setParams] = useSearchParams()
  const setParam = (name: string, value: string) => setParams(previous => {
    const next = new URLSearchParams(previous)
    if (value) next.set(name, value)
    else next.delete(name)
    if (name !== 'offset') next.delete('offset')
    return next
  }, { replace: name !== 'offset' })
  const requestedOffset = Number(params.get('offset'))
  const offset = Number.isSafeInteger(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0
  const goTo = (next: number) => setParam('offset', next > 0 ? String(next) : '')
  const mineOnly = params.get('mine') !== 'false'
  const fStatus = params.get('status') ?? ''
  const fPriority = params.get('priority') ?? ''
  const fRisk = params.get('risk') ?? ''
  const fType = params.get('type') ?? ''
  const boardKey = params.get('board') ?? ''
  const [boardSpaceId, boardId] = activeSpaceId ? [activeSpaceId, boardKey]
    : spaces?.some(space => boardKey.startsWith(`${space.id}~`)) ? boardKey.split('~') as [string, string] : [null, '']
  // A Board of a Space that is not known as the person's is never read, nor dropped for every Task:
  // it waits for the memberships, and then stays chosen as unavailable until the person leaves it.
  const boardUnread = !boardKey || boardId ? null : spacesLoading ? 'loading' : spacesError === 'failed' ? 'failed' : 'unavailable'
  const boardSpaces = activeSpaceId ?? (spaces ?? []).map(space => space.id).join(' ')
  // Another person's Boards, or those of a Space no longer listed, are never offered.
  const boardScope = JSON.stringify([userId, boardSpaces])
  const [boardLists, setBoardLists] = useState<{ scope: string; items: BoardChoice[]; spaces: BoardSource[] }>()
  const [boardRefresh, setBoardRefresh] = useState(0)
  const boardList = boardLists?.scope === boardScope ? boardLists : undefined
  const boards = boardList?.items ?? []
  // What the New task form offers: the Personal Space's own Boards and
  // Agents, since that is where a context-free Task is written.
  const [createChoices, setCreateChoices] = useState<{ boards: Board[]; agents: AgentOut[] }>({ boards: [], agents: [] })
  const [refresh, setRefresh] = useState(0)
  const reload = () => setRefresh(value => value + 1)
  const [result, setResult] = useState<{ scope: string; items: Task[]; total: number; spaces?: AllSpacesSource[]; failed?: boolean }>()
  const [createOpen, setCreateOpen] = useState(false)
  const query = JSON.stringify([userId, activeSpaceId, boardSpaceId, boardId, boardUnread, mineOnly, fStatus, fPriority, fRisk, fType, offset])
  // A row of another person, Space or filter is never shown while the next answer is on its way.
  const [settledQuery, setSettledQuery] = useState('')
  const loading = boardUnread ? boardUnread === 'loading' : settledQuery !== query
  const current = result?.scope === query ? result : undefined
  const tasks = current?.items ?? []
  const total = current?.total ?? 0

  useEffect(() => {
    if (boardUnread) return
    const controller = new AbortController()
    const request: Record<string, string> = { limit: String(PAGE_SIZE), offset: String(offset) }
    if (boardId) request.board_id = boardId
    if (fStatus) request.status = fStatus
    if (fPriority) request.priority = fPriority
    if (fRisk) request.risk_level = fRisk
    if (fType) request.task_type = fType
    // Cross-Project "what is mine", not a second Space-wide Task list: a
    // Project's whole set is worked on its Board. The scoping is server-side
    // through the responsibility chain, so this page, the Board and Needs You
    // agree on whose Task it is.
    if (mineOnly) request.assigned_to_me = 'true'
    // A Board is read in the one Space that has it, also from the page over all Spaces.
    const spaceId = activeSpaceId ?? (boardId ? boardSpaceId : null)
    void (spaceId
      ? tasksApi.list(request, { spaceId, signal: controller.signal }).then(page => ({ ...page, spaces: undefined }))
      : allSpacesApi.list<Task>('tasks', request, { signal: controller.signal }).then(page => ({ ...page, total: page.total ?? page.items.length }))
    ).then(page => {
      if (controller.signal.aborted) return
      if (offset > 0 && offset >= page.total) {
        goTo(Math.floor(Math.max(0, page.total - 1) / PAGE_SIZE) * PAGE_SIZE)
        return
      }
      setResult({ scope: query, items: page.items, total: page.total, spaces: page.spaces })
      setSettledQuery(query)
    }).catch(error => {
      if (controller.signal.aborted) return
      toast.error(errMsg(error))
      setResult({ scope: query, items: [], total: 0, failed: true })
      setSettledQuery(query)
    })
    return () => controller.abort()
    // `query` names every filter read above; `goTo` only corrects a page past the end.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, refresh])

  useEffect(() => {
    if (!boardSpaces) return
    const controller = new AbortController()
    void readBoards(activeSpaceId, controller.signal)
      // Nothing answered: every Space listed is said as failed, unless they refuse the person.
      .catch(error => ({ items: [], spaces: error instanceof ApiRequestError && [403, 404].includes(error.status) ? []
        : boardSpaces.split(' ').map(space_id => ({ space_id, status: 'failed' as const })) }))
      .then(answer => { if (!controller.signal.aborted) setBoardLists({ scope: boardScope, ...answer }) })
    return () => controller.abort()
  }, [boardScope, boardSpaces, boardRefresh, activeSpaceId])
  useEffect(() => {
    if (!createOpen || !personalSpaceId) return
    const controller = new AbortController()
    let current = true
    setCreateChoices({ boards: [], agents: [] })
    void Promise.all([
      everyBoard(personalSpaceId, controller.signal),
      agentsApi.list({ limit: '100' }, { spaceId: personalSpaceId }),
    ])
      .then(([personalBoards, personalAgents]) => {
        if (current) setCreateChoices({ boards: personalBoards, agents: personalAgents })
      })
      .catch(error => { if (current) toast.error(errMsg(error)) })
    return () => { current = false; controller.abort() }
  }, [createOpen, personalSpaceId])

  async function createTask(body: Record<string, unknown>) {
    if (!personalSpaceId) { toast.error('Personal Space is unavailable'); return }
    try {
      const created = await tasksApi.create(body as OperationInput<'task.create'>, { spaceId: personalSpaceId })
      toast.success('Task created')
      setCreateOpen(false)
      navigate(spacePath(created.space_id, `/tasks/${created.task_id}`))
      reload()
    } catch (e) {
      toast.error(errMsg(e))
    }
  }

  async function quickStatus(task: Task, status: OperationInput<'task.set_status'>['status']) {
    try {
      await tasksApi.setStatus(task.id, { status }, crypto.randomUUID(), { spaceId: task.space_id })
      toast.success('Updated')
      reload()
    } catch (e) {
      toast.error(errMsg(e))
    }
  }

  const typeOptions = [...TASK_TYPE_OPTIONS]
  for (const type of new Set([fType, ...tasks.map(task => task.task_type)])) {
    if (type && !typeOptions.some(option => option.value === type)) typeOptions.push({ value: type, label: type })
  }

  // A chosen Board that is not among them (deleted, or no longer the person's) still filters: it is said, and can be left.
  const boardMissing = Boolean(boardId && boardList && !boards.some(board => board.id === boardId))
  const boardOptions = [
    { value: '', label: 'All boards' },
    ...(boardUnread === 'loading' ? [{ value: boardKey, label: t('space.filter_loading') }]
      : boardUnread || boardMissing ? [{ value: boardKey, label: t('space.board_unavailable') }] : []),
    ...boards.map(b => ({ value: activeSpaceId ? b.id : `${b.spaceId}~${b.id}`, label: activeSpaceId ? b.name : `${b.name} · ${spaceLabel(b.spaceId) ?? ''}` })),
  ]

  const emptyFilter = (label: string, value: string, name: string, options: { value: string; label: string }[]) => (
    <div className="flex flex-col gap-1 min-w-[120px]">
      <Label className="text-xs">{label}</Label>
      <Select value={value} options={[{ value: '', label: 'Any' }, ...options]} onChange={value => setParam(name, value)} />
    </div>
  )

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between pb-4 border-b border-border gap-4 flex-wrap">
        <div className="flex items-center gap-4">
          <div
            className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
            style={{
              background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
              border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
            }}
          >
            <ListTodo className="size-5 text-accent-foreground" />
          </div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Tasks</h1>
            <p className="text-sm text-muted-foreground">Work items on your Boards, their progress and outputs.</p>
            <p className="text-xs text-muted-foreground">{t('space.viewing', { name: activeSpaceId ? activeSpaceName ?? activeSpaceId : t('space.all') })}</p>
          </div>
        </div>
        <Button onClick={() => setCreateOpen(true)} className="gap-1.5">
          <Plus className="size-4" />
          New task
        </Button>
      </div>

      <div className="flex flex-wrap gap-3 items-end">
        <div className="flex flex-col gap-1 min-w-[160px]">
          <Label className="text-xs">Board</Label>
          <Select value={boardKey} options={boardOptions} onChange={value => setParam('board', value)} />
        </div>
        <Button
          size="sm"
          variant={mineOnly ? 'default' : 'outline'}
          onClick={() => setParam('mine', mineOnly ? 'false' : '')}
        >
          {mineOnly ? 'Mine' : 'Everyone'}
        </Button>
        {emptyFilter('Status', fStatus, 'status', statusOpts)}
        {emptyFilter('Priority', fPriority, 'priority', TASK_PRIORITY_OPTIONS)}
        {emptyFilter('Risk', fRisk, 'risk', TASK_RISK_OPTIONS)}
        {emptyFilter('Type', fType, 'type', typeOptions)}
      </div>

      <PartialSpacesNotice sources={current?.spaces} onRetry={reload} />
      <PartialSpacesNotice sources={boardList?.spaces} message="space.boards_partial" onRetry={() => setBoardRefresh(value => value + 1)} />

      {loading ? (
        <Card className="p-6 space-y-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </Card>
      ) : boardUnread ? (
        <Card role="alert" className="flex flex-wrap items-center gap-3 p-6 text-sm">
          <p className="min-w-0 flex-1 break-words">{t(boardUnread === 'failed' ? 'space.board_unchecked' : 'space.board_unavailable_hint')}</p>
          {boardUnread === 'failed' && <Button size="sm" variant="outline" className="max-md:min-h-[44px]" onClick={() => void reloadSpaces()}>{t('space.retry')}</Button>}
        </Card>
      ) : current?.failed ? (
        <Button size="sm" variant="outline" onClick={reload}>{t('pagination.retry')}</Button>
      ) : tasks.length === 0 ? (
        <Card className="p-10 text-center text-sm text-muted-foreground">
          No tasks match these filters. Create a task or adjust filters.
        </Card>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {tasks.map(task => {
            const b = boards.find(x => x.id === task.board_id)
            const preview = acPreview(task)
            return (
              <Card
                key={task.id}
                className="p-4 cursor-pointer hover:bg-accent/30 transition-colors"
                onClick={() => navigate(spacePath(task.space_id, `/tasks/${task.id}`))}
              >
                <div className="flex items-start justify-between gap-2 mb-2">
                  <span className="font-medium text-sm leading-snug">{task.title}</span>
                  <StatusBadge status={task.status} />
                </div>
                <div className="flex flex-wrap gap-1.5 mb-2">
                  {!activeSpaceId && <SpaceBadge spaceId={task.space_id} />}
                  <Badge variant="secondary">{task.task_type}</Badge>
                  <Badge variant="outline">{task.priority}</Badge>
                  <Badge variant="muted">{task.risk_level} risk</Badge>
                  <ScopeBadge visibility={task.visibility} omitShared />
                </div>
                {(task.assigned_agent_id || task.assigned_user_id) && (
                  <p className="text-xs text-muted-foreground mb-1">
                    {task.assigned_agent_id && <span>Assigned Agent </span>}
                    {task.assigned_user_id && <span>Assigned to a person</span>}
                  </p>
                )}
                {task.due_at && (
                  <p className="text-xs text-muted-foreground mb-1">Due {task.due_date_only ? formatDate(task.due_at, { timeZone: 'UTC' }) : formatDateTime(task.due_at)}</p>
                )}
                {(b || task.project_folder_id) && (
                  <p className="text-xs text-muted-foreground mb-1">
                    {b && <span>Board: {b.name}</span>}
                    {b && task.project_folder_id && ' · '}
                    {task.project_folder_id && <span>Project folder</span>}
                  </p>
                )}
                {preview && (
                  <p className="text-xs text-muted-foreground border-t border-border pt-2 mt-2 line-clamp-2">
                    {preview}
                  </p>
                )}
                <div className="flex gap-2 mt-3 flex-wrap" onClick={e => e.stopPropagation()}>
                  {OPEN_STATUSES.has(task.status) && (
                    <>
                      <Button size="sm" variant="ghost" onClick={() => quickStatus(task, 'ready')}>Mark ready</Button>
                      <Button size="sm" variant="ghost" onClick={() => quickStatus(task, 'in_progress')}>In progress</Button>
                    </>
                  )}
                </div>
              </Card>
            )
          })}
        </div>
      )}

      {!loading && !boardUnread && !current?.failed && (offset > 0 || total > PAGE_SIZE) && (
        <nav aria-label="Task pages" className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">{total} tasks</span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => goTo(offset - PAGE_SIZE)}>Previous page</Button>
            <Button size="sm" variant="outline" disabled={offset + PAGE_SIZE >= total} onClick={() => goTo(offset + PAGE_SIZE)}>Next page</Button>
          </div>
        </nav>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-h-[calc(100vh-2rem)] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>New task</DialogTitle>
            <DialogDescription>Start with the goal. This context-free task is private in your Personal Space; create from a Project to share it there.</DialogDescription>
          </DialogHeader>
          <TaskCreateForm boards={createChoices.boards} agents={createChoices.agents} submitLabel="Create task" onSubmit={createTask} onCancel={() => setCreateOpen(false)} />
        </DialogContent>
      </Dialog>
    </div>
  )
}
