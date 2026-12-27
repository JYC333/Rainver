import { cn } from '../../../lib/utils'
import { Select } from '../../../components/ui/select'
import { phoneCompact } from '../../../components/ui/phoneCompact'
import { isAccountSwitch } from '../../../api/transport'
import SavedRefreshError from '../../tasks/SavedRefreshError'
import {BoardConfigurationInputSchema,type OperationInput} from '@rainver/protocol'
import BoardColumnLane from './BoardColumnLane'
import { BoardColumnDraft, BoardColumnRemoval, type BoardColumnDraftFields } from './BoardColumnControls'
import BoardTaskEditor from './BoardTaskEditor'
import { useProjectQuickAction } from '../quickAction'
import { useAppTranslation } from '../../../i18n'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useParams } from 'react-router-dom'
import { DndContext, DragOverlay, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent, type DragStartEvent } from '@dnd-kit/core'
import { laneKeyboardCoordinates } from './laneKeyboardCoordinates'
import { laneCollisionDetection } from './laneCollisionDetection'
import { applyCardMove, matchesBoardFilter, mergeBoard, replaceMovedCard, type BoardFilter } from './mergeBoard'
import { toast } from 'sonner'
import { agentsApi, ApiRequestError, projectsApi, tasksApi } from '../../../api/client'
import TaskCreateForm from '../../tasks/TaskCreateForm'
import type { AgentOut } from '../../../types/api'
import { blockedCompletion, completionReasonLabel, moveCardStatus } from './completionOverride'
import { useMountedSession } from '../../../hooks/useMountedSession'
import { errMsg } from '../../../lib/utils'
import type { ProjectBoard, ProjectBoardCard } from '../../../types/api'
import { Button } from '../../../components/ui/button'
import { Label } from '../../../components/ui/label'
import { Skeleton } from '../../../components/ui/skeleton'
import { EmptyState } from '../../../components/ui/empty-state'
import { useSpace } from '../../../contexts/SpaceContext'
import { useProjectLiveRefresh } from '../../../hooks/useProjectLiveRefresh'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '../../../components/ui/dialog'

const FILTERS: readonly BoardFilter[] = ['all', 'mine', 'agent_held', 'needs_me']


export default function ProjectBoardPage() {
  const { projectId = '' } = useParams()
  const { userId, activeSpaceId } = useSpace()
  return <ProjectBoardContent key={JSON.stringify([userId, activeSpaceId, projectId])} projectId={projectId}/>
}

function ProjectBoardContent({projectId}:{projectId:string}) {
  const { t } = useAppTranslation()
  const [addingColumn,setAddingColumn]=useState<BoardColumnDraftFields & {after:string|null}|null>(null)
  const [removingColumn,setRemovingColumn]=useState<{key:string; revision:string}|null>(null)
  const [columnSaving,setColumnSaving]=useState(false)
  const columnPending=useRef(false)
  const pendingMoves = useRef(new Set<string>())
  const refreshOwed = useRef(false)
  const awaitingWriteRead = useRef(false)
  const [readFailed, setReadFailed] = useState<'saved' | 'changed' | null>(null)
  // The columns drawn are known to be out of date: a column write landed, or the server refused one for its revision.
  // Nothing may be sent against that revision until a read made since then is applied.
  const columnsStaleRef = useRef(false)
  const [columnsStale, setColumnsStale] = useState(false)
  const loadVersion=useRef(0)
  const appliedVersion=useRef(0)
  const [cardAction,setCardAction]=useState<{card:ProjectBoardCard;mode:'edit'|'delete'}|null>(null)
  // Where the new Task goes, and the columns that was chosen from. Null once the server refused it for their revision:
  // the person then says again where it goes, against the columns read since.
  const [createTarget,setCreateTarget]=useState<{column?:string;revision:string}|null>(null)
  const [createRefused,setCreateRefused]=useState(false)
  const createPending=useRef(false)
  const canWrite=useRef(false)
  const onCardAction=useCallback((card:ProjectBoardCard,mode:'edit'|'delete')=>setCardAction({card,mode}),[])
  const [board, setBoard] = useState<ProjectBoard | null>(null)
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<BoardFilter>('all')
  const [dragPreview,setDragPreview]=useState<{kind:'card'|'column';title:string;revision:string}|null>(null)
  // A close the server refused. Holding the card and its reasons here is what
  // turns the 422 into a decision the person can act on rather than an error.
  const [blockedClose, setBlockedClose] = useState<{ card: ProjectBoardCard; missing: string[]; destination:string; revision:string } | null>(null)
  const [overriding, setOverriding] = useState(false)
  const [creating, setCreating] = useState(false)
  const [agents, setAgents] = useState<AgentOut[]>([])

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    // Arrow keys jump between lanes rather than nudging by pixels, so a
    // keyboard move is "next lane", the same unit a drag is judged in.
    useSensor(KeyboardSensor, { coordinateGetter: laneKeyboardCoordinates }),
  )

  const inScope = useMountedSession()
  const markColumnsStale = useCallback((stale: boolean) => {
    // A read sent before this may still carry the old columns.
    if (stale) appliedVersion.current = loadVersion.current
    columnsStaleRef.current = stale
    setColumnsStale(stale)
  }, [])
  const load = useCallback(async (quiet = false) => {
    if (!inScope()) return
    if (columnPending.current || pendingMoves.current.size) {
      refreshOwed.current = true
      return
    }
    refreshOwed.current = false
    const version = ++loadVersion.current
    const isCurrent = () => inScope() && version > appliedVersion.current
    if (!quiet) setLoading(true)
    try {
      const next = await projectsApi.getBoard(projectId)
      if (!isCurrent()) return
      appliedVersion.current = version
      canWrite.current = next.viewer_can_write
      setLoading(false)
      awaitingWriteRead.current = false
      setReadFailed(null)
      markColumnsStale(false)
      // A read without changes keeps the same board and card identities.
      setBoard(current => mergeBoard(current, next))
    } catch (error) {
      if (!isCurrent()) return
      if (awaitingWriteRead.current) setReadFailed('saved')
      else if (columnsStaleRef.current) setReadFailed('changed')
      if (error instanceof ApiRequestError && [401, 403, 404].includes(error.status)) {
        appliedVersion.current = version
        canWrite.current = false
        setBoard(null)
        setLoading(false)
      }
      if (!quiet) {
        toast.error(errMsg(error))
        setLoading(false)
      }
    }
  }, [projectId, inScope, markColumnsStale])

  useEffect(() => {
    void load()
    return () => {
      appliedVersion.current = ++loadVersion.current
    }
  }, [load])
  // Agent-created, updated and closed Tasks arrive through the shared Project stream.
  const refresh = useCallback(() => load(true), [load])
  useProjectLiveRefresh(projectId,refresh)

  const markWriteCommitted = useCallback(() => {
    refreshOwed.current = true
    awaitingWriteRead.current = true
    appliedVersion.current = loadVersion.current
  }, [])

  const refreshAfterWrite = useCallback(() => {
    markWriteCommitted()
    return load(true)
  }, [markWriteCommitted, load])

  const visibleCards = useMemo(() => {
    if (!board) return []
    return filter === 'all' ? board.cards : board.cards.filter(card => matchesBoardFilter(card, filter, board.viewer_user_id))
  }, [board, filter])

  const moveCard = useCallback(async (
    cardId: string,
    toStatus: string,
    revision: string,
    acknowledged?: string[],
  ) => {
    const destination=board?.columns.find(c=>c.key===toStatus)
    const card = board?.cards.find(item => item.id === cardId)
    if (!card || !destination?.status_key || columnPending.current || columnsStaleRef.current || pendingMoves.current.has(cardId)) return
    if (!inScope()) return
    let switched = false
    pendingMoves.current.add(card.id)
    if (loadVersion.current > appliedVersion.current) refreshOwed.current = true
    appliedVersion.current = loadVersion.current
    // Draw the card where it was dropped before the request goes out, and put
    // it back if the server refuses. Do not re-read through the loading path.
    // That replaces the whole Board with a skeleton on every drag.
    setBoard(current => (current ? applyCardMove(current, card.id, toStatus) : current))
    try {
      await moveCardStatus(card.id,{column_key:destination.key,columns_revision:revision},crypto.randomUUID(),acknowledged)
      if (!inScope()) return
      setBlockedClose(current => current?.card.id === card.id ? null : current)
      // Quiet: the optimistic move is already drawn, and `mergeBoard` touches
      // only what the server decided differently.
      markWriteCommitted()
    } catch (error) {
      if (!inScope()) return
      switched = isAccountSwitch(error)
      if (switched) return
      // Back to its lane with the status it had: a blocked card shares the
      // In Progress lane, and must come back blocked, not in progress.
      setBoard(current => current ? replaceMovedCard(current, card) : current)
      if (error instanceof ApiRequestError && error.status === 409) {
        refreshOwed.current = true
        markColumnsStale(true)
      }
      const missing = blockedCompletion(error)
      if (missing) {
        setBlockedClose({ card, missing, destination:toStatus, revision })
        return
      }
      toast.error(errMsg(error))
    } finally {
      pendingMoves.current.delete(card.id)
      if (!switched && inScope() && refreshOwed.current && !pendingMoves.current.size) void load(true)
    }
  }, [markWriteCommitted,markColumnsStale,load,board,inScope])

  const saveColumns=useCallback(async(revision:string,columns:ProjectBoard['columns'],moves:Record<string,string>={})=>{
    if (!inScope()) return false
    if(columnPending.current||pendingMoves.current.size)throw new Error(t('board_ui.saving'))
    if(columnsStaleRef.current)throw new Error(t('board_ui.columns_updating'))
    if(!canWrite.current)throw new Error(t('board_ui.read_only'))
    let switched = false
    columnPending.current=true
    if (loadVersion.current > appliedVersion.current) refreshOwed.current = true
    appliedVersion.current = loadVersion.current
    setColumnSaving(true)
    try {
      await projectsApi.configureBoardCommand(projectId,BoardConfigurationInputSchema.parse({
        revision,
        columns:columns.filter(c=>c.status_key).map(({key,label,status_key,wip_limit})=>({key,label,status_key,wip_limit})),
        moves,
      }),crypto.randomUUID())
      if (!inScope()) return false
      markColumnsStale(true)
      markWriteCommitted()
      return true
    } catch (error) {
      switched = isAccountSwitch(error)
      if (switched || !inScope()) return false
      if (error instanceof ApiRequestError && error.status === 409) {
        refreshOwed.current = true
        markColumnsStale(true)
      }
      throw error
    } finally {
      columnPending.current=false
      if (inScope()) {
        setColumnSaving(false)
        if (!switched && refreshOwed.current) void load(true)
      }
    }
  },[load,markWriteCommitted,markColumnsStale,projectId,t,inScope])

  const onDragStart = useCallback((event: DragStartEvent) => {
    if(event.active.data.current?.type==='column'){
      const column=board?.columns.find(item=>item.key===event.active.data.current?.key)
      if(column)setDragPreview({kind:'column',title:column.label,revision:board!.columns_revision})
    }else{
      const card=board?.cards.find(item=>item.id===event.active.id)
      if(card)setDragPreview({kind:'card',title:card.title,revision:board!.columns_revision})
    }
  },[board])

  const onDragEnd = useCallback((event: DragEndEvent) => {
    if (!inScope()) return
    setDragPreview(null)
    const toStatus = event.over?.id
    if (typeof toStatus !== 'string'||columnPending.current||columnsStaleRef.current) return
    if(event.active.data?.current?.type==='column'){
      if(!board||pendingMoves.current.size)return
      const columns=board.columns.filter(c=>c.status_key)
      const from=columns.findIndex(c=>c.key===event.active.data?.current?.key)
      const to=columns.findIndex(c=>c.key===toStatus)
      if(from<0||to<0||from===to)return
      const next=[...columns]
      next.splice(to,0,next.splice(from,1)[0]!)
      const reordered = {...board, columns:[...next,...board.columns.filter(c=>!c.status_key)]}
      setBoard(reordered)
      void saveColumns(dragPreview?.revision ?? board.columns_revision, next).catch(error => {
        if (!inScope()) return
        setBoard(current => current === reordered ? board : current)
        toast.error(errMsg(error))
      })
      return
    }
    const card = board?.cards.find(item => item.id === event.active.id)
    // Compared with the lane, not the status: a blocked card sits in the In
    // Progress lane, and dropping it back there must not unblock it.
    if (!card || card.column_key === toStatus) return
    void moveCard(card.id, toStatus, dragPreview?.revision ?? board!.columns_revision)
  }, [board, dragPreview, moveCard, saveColumns, inScope])

  const openCreate = useCallback(async (column?:ProjectBoard['columns'][number]) => {
    if (!board || !inScope()) return
    const selected = column ?? board.columns.find(c => c.status_key === 'ready') ?? board.columns.find(c => c.status_key && c.status_key !== 'done')
    setCreateTarget({ column: selected?.key, revision: board.columns_revision })
    setCreateRefused(false)
    setCreating(true)
    try {
      const choices = await agentsApi.list({ limit: '100' })
      if (inScope()) setAgents(choices)
    } catch (error) {
      if (inScope() && !isAccountSwitch(error)) toast.error(errMsg(error))
    }
  }, [board, inScope])

  // Sent here by the overview's "Add a task": opens the form once, then forgets it.
  const askedToCreate = useProjectQuickAction('task')
  const opened = useRef(false)
  useEffect(() => {
    if (!askedToCreate || opened.current || !board?.viewer_can_write) return
    opened.current = true
    void openCreate()
  }, [askedToCreate, board, openCreate])

  const createColumns = board?.columns.filter(c => c.status_key && c.status_key !== 'done') ?? []
  // After a refusal only a choice made from the columns now drawn counts.
  const createReady = createTarget !== null && (!createRefused || createTarget.revision === board?.columns_revision)

  const createTask = useCallback(async (body: Record<string, unknown>) => {
    // Created here, in the Project: the daily action of putting work on the
    // Board must not mean leaving the Board for the cross-Project list.
    if (!inScope()) return
    if (createPending.current || columnPending.current) throw new Error(t('board_ui.saving'))
    if (columnsStaleRef.current) throw new Error(t('board_ui.columns_updating'))
    if (!canWrite.current) throw new Error(t('board_ui.read_only'))
    if (!createTarget || !createReady) throw new Error(t('board_ui.choose_again'))
    const {board_id: _spaceBoard, ...fields} = body
    const {column, revision} = createTarget
    createPending.current = true
    try {
      await tasksApi.create({ ...fields, project_id: projectId, ...(column ? {board_column:{column_key:column,columns_revision:revision}} : {status:'ready'}) } as OperationInput<'task.create'>)
    } catch (error) {
      if (!inScope() || isAccountSwitch(error)) return
      if (error instanceof ApiRequestError && error.status === 409) {
        setCreateTarget(null)
        setCreateRefused(true)
        markColumnsStale(true)
        void load(true)
      }
      throw error
    } finally {
      createPending.current = false
    }
    if (!inScope()) return
    toast.success(t('board_ui.created'))
    setCreating(false)
    // Quiet for the same reason a move is: the new card arrives in its lane
    // without the rest of the Board blinking through a skeleton.
    await refreshAfterWrite()
  }, [projectId, refreshAfterWrite, markColumnsStale, createTarget, createReady, load, inScope, t])

  // The draft stands among the columns now drawn, and is saved where it stands: at the end once its neighbour is gone.
  const addingAfter = addingColumn && board?.columns.some(c => c.key === addingColumn.after) ? addingColumn.after : null

  const startColumn = (after: string | null) => setAddingColumn({ after, name: '', status: 'ready', error: '' })
  const editColumn = (change: Partial<BoardColumnDraftFields>) => setAddingColumn(current => current && { ...current, ...change })

  async function addColumn() {
    if (!addingColumn || !board) return
    const columns = board.columns.filter(c => c.status_key)
    const index = addingAfter === null ? columns.length : columns.findIndex(c => c.key === addingAfter) + 1
    columns.splice(index, 0, {key:`new:${crypto.randomUUID()}`, label:addingColumn.name.trim(), status_key:addingColumn.status, wip_limit:null, board_id:null, count:0})
    try {
      if (await saveColumns(board.columns_revision, columns) && inScope()) setAddingColumn(null)
    } catch (error) {
      if (inScope()) editColumn({ error: errMsg(error) })
    }
  }

  // Asked again from the start, destination included, whenever the columns it was asked about have changed.
  const removing = removingColumn && board?.columns.find(c => c.key === removingColumn.key)

  async function removeColumn(target: string) {
    if (!removing || !board) return
    const column = removing
    const remaining = board.columns.filter(item => item.key !== column.key)
    const saved = await saveColumns(board.columns_revision, remaining, {[column.key]: target})
    if (saved && inScope()) setRemovingColumn(null)
  }

  function onTaskSaved() {
    if (!inScope()) return
    setCardAction(null)
    void refreshAfterWrite()
  }

  const columnsBusy = columnSaving || columnsStale
  const draft = addingColumn && <BoardColumnDraft draft={addingColumn} onEdit={editColumn} disabled={columnsBusy} saving={columnSaving} onCancel={() => setAddingColumn(null)} onCreate={addColumn} />
  const readFeedback = readFailed && <SavedRefreshError saved={readFailed === 'saved'} onRetry={refresh} />
  if (loading) return <div className="p-6 space-y-3"><Skeleton className="h-8 w-64" /><Skeleton className="h-64 w-full" /></div>
  if (!board) {
    return <div className="p-6">{readFeedback}<EmptyState title={t('board_ui.unavailable')} description={t('board_ui.unavailable_help')} /></div>
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-4 sm:p-6">
      <h1 className="sr-only">{t('project_ui.nav.board')}</h1>
      <div className="flex shrink-0 items-center gap-2">
        <div role="group" aria-label={t('project_ui.nav.board')} className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
          {FILTERS.map(key => (
            <Button key={key} size="sm" variant={filter === key ? 'secondary' : 'ghost'} aria-pressed={filter === key} className="shrink-0 max-md:min-h-[44px]" onClick={() => setFilter(key)}>
              {t(`board_ui.filter.${key}`)}
              <span className="text-xs tabular-nums text-muted-foreground">{board.filters[key]}</span>
            </Button>
          ))}
        </div>
        {board.viewer_can_write && (
          <Button size="sm" className={cn('shrink-0', phoneCompact)} disabled={columnsBusy} onClick={() => void openCreate()}>{t('board_ui.new_task')}</Button>
        )}
      </div>

      {readFeedback}
      {removingColumn&&removing&&<BoardColumnRemoval key={board.columns_revision} column={removing} columns={board.columns} changed={removingColumn.revision!==board.columns_revision} disabled={columnsBusy||!board.viewer_can_write} saving={columnSaving}
        onClose={()=>setRemovingColumn(null)} onDelete={removeColumn}/>}
      {cardAction&&<BoardTaskEditor key={cardAction.card.id+cardAction.mode} {...cardAction} onClose={()=>setCardAction(null)} onSaved={onTaskSaved}/>}
      <Dialog open={creating} onOpenChange={open => { if (open || !createPending.current) setCreating(open) }}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('board_ui.new_task')}</DialogTitle>
            <DialogDescription className="sr-only">{t('board_ui.create_help')}</DialogDescription>
          </DialogHeader>
          {readFeedback}
          {!board.viewer_can_write ? <p role="alert" className="text-sm text-destructive">{t('board_ui.read_only')}</p> : createRefused && <div className="mb-4 space-y-1.5">
            <Label>{t('board_ui.create_column')}</Label>
            <Select ariaLabel={t('board_ui.create_column')} disabled={columnsStale} value={createReady ? createTarget.column ?? 'unassigned' : ''}
              onChange={key => setCreateTarget({ column: createColumns.find(c => c.key === key)?.key, revision: board.columns_revision })}
              options={[{ value: '', label: t('board_ui.choose_column'), disabled: true },
                ...(createColumns.length ? createColumns.map(c => ({ value: c.key, label: c.label })) : [{ value: 'unassigned', label: t('board_ui.unassigned') }])]} />
            <p role="status" className="text-xs text-muted-foreground">{t(columnsStale ? 'board_ui.columns_updating' : 'board_ui.choose_again')}</p>
          </div>}
          <TaskCreateForm boards={[]} agents={agents} quick submitLabel={t('board_ui.create_submit')} onSubmit={createTask} onCancel={() => setCreating(false)} />
        </DialogContent>
      </Dialog>

      <DndContext sensors={sensors} collisionDetection={laneCollisionDetection} onDragStart={onDragStart} onDragCancel={()=>setDragPreview(null)} onDragEnd={onDragEnd}>
        <div data-board-viewport data-testid="board-lanes" className="grid min-h-0 flex-1 auto-cols-[minmax(15rem,1fr)] grid-flow-col grid-rows-[minmax(0,1fr)] gap-3 overflow-x-auto overflow-y-hidden pb-2">
          {board.columns.map(column => (
            <Fragment key={column.key}>
              <BoardColumnLane column={column} revision={board.columns_revision}
                cards={visibleCards.filter(card=>card.column_key===column.key)} projectId={projectId}
                canWrite={board.viewer_can_write} busy={columnsBusy} saving={columnSaving}
                draggingColumn={dragPreview?.kind==='column'}
                canDelete={board.columns.filter(c=>c.status_key).length>1}
                canAdd={board.columns.filter(c=>c.status_key).length<30}
                onAction={onCardAction}
                onCreate={column.status_key&&column.status_key!=='done'?()=>void openCreate(column):undefined}
                onRename={name=>saveColumns(board.columns_revision,board.columns.map(c=>c.key===column.key?{...c,label:name}:c))}
                onMeaning={status_key=>saveColumns(board.columns_revision,board.columns.map(c=>c.key===column.key?{...c,status_key}:c))}
                onAdd={()=>startColumn(column.key)}
                onRemove={()=>setRemovingColumn({key:column.key,revision:board.columns_revision})}
              />
              {addingAfter === column.key && draft}
            </Fragment>
          ))}
          {board.viewer_can_write&&(addingColumn&&addingAfter===null
            ? draft
            :<Button variant="outline" className="self-start justify-start" disabled={columnsBusy||board.columns.filter(c=>c.status_key).length>=30} onClick={()=>startColumn(null)}>+ {t('board_ui.add')}</Button>)}
        </div>
        {createPortal(<DragOverlay dropAnimation={null}>
          {dragPreview&&<div aria-hidden="true" className="pointer-events-none rounded-lg border border-border bg-card p-3 text-sm font-medium shadow-lg">{dragPreview.title}</div>}
        </DragOverlay>,document.body)}
      </DndContext>

      <Dialog open={blockedClose !== null} onOpenChange={open => { if (!open) setBlockedClose(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>This Task has not met what it declared</DialogTitle>
            <DialogDescription>
              You can close it anyway. The record will say it was closed without these.
            </DialogDescription>
          </DialogHeader>
          <ul className="space-y-1 text-sm">
            {blockedClose?.missing.map(reason => (
              <li key={reason} className="text-muted-foreground">• {completionReasonLabel(reason)}</li>
            ))}
          </ul>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBlockedClose(null)}>Cancel</Button>
            <Button
              disabled={overriding || columnsStale}
              onClick={async () => {
                if (!blockedClose) return
                setOverriding(true)
                try {
                  await moveCard(blockedClose.card.id, blockedClose.destination, blockedClose.revision, blockedClose.missing)
                } finally {
                  if (inScope()) setOverriding(false)
                }
              }}
            >
              {overriding ? 'Closing…' : 'Close anyway'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
