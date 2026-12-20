import { isAccountSwitch } from '../../../api/transport'
import SavedRefreshError from '../../tasks/SavedRefreshError'
import {BoardConfigurationInputSchema,type OperationInput} from '@rainver/protocol'
import BoardColumnLane from './BoardColumnLane'
import { BoardColumnDraft, BoardColumnRemoval } from './BoardColumnControls'
import BoardTaskEditor from './BoardTaskEditor'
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
import { Badge } from '../../../components/ui/badge'
import { Skeleton } from '../../../components/ui/skeleton'
import { EmptyState } from '../../../components/ui/empty-state'
import { useSpace } from '../../../contexts/SpaceContext'
import { useProjectLiveRefresh } from '../../../hooks/useProjectLiveRefresh'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '../../../components/ui/dialog'

const FILTER_LABELS: Record<BoardFilter, string> = {
  all: 'All',
  mine: 'Mine',
  agent_held: 'Agent working',
  needs_me: 'Needs me',
}


export default function ProjectBoardPage() {
  const { projectId = '' } = useParams()
  const { userId, activeSpaceId } = useSpace()
  return <ProjectBoardContent key={JSON.stringify([userId, activeSpaceId, projectId])} projectId={projectId}/>
}

function ProjectBoardContent({projectId}:{projectId:string}) {
  const { t } = useAppTranslation()
  const [addingColumn,setAddingColumn]=useState<{after:string|null; base: ProjectBoard}|null>(null)
  const [removingColumn,setRemovingColumn]=useState<{column: ProjectBoard['columns'][number]; base: ProjectBoard}|null>(null)
  const [columnSaving,setColumnSaving]=useState(false)
  const columnPending=useRef(false)
  const pendingMoves = useRef(new Set<string>())
  const refreshOwed = useRef(false)
  const awaitingWriteRead = useRef(false)
  const [savedReadFailed, setSavedReadFailed] = useState(false)
  const loadVersion=useRef(0)
  const appliedVersion=useRef(0)
  const [cardAction,setCardAction]=useState<{card:ProjectBoardCard;mode:'edit'|'delete'}|null>(null)
  const [createColumn,setCreateColumn]=useState<OperationInput<'task.create'>['board_column']>()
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
      setLoading(false)
      awaitingWriteRead.current = false
      setSavedReadFailed(false)
      // A read without changes keeps the same board and card identities.
      setBoard(current => mergeBoard(current, next))
    } catch (error) {
      if (!isCurrent()) return
      if (awaitingWriteRead.current) setSavedReadFailed(true)
      if (error instanceof ApiRequestError && [401, 403, 404].includes(error.status)) {
        appliedVersion.current = version
        setBoard(null)
        setLoading(false)
      }
      if (!quiet) {
        toast.error(errMsg(error))
        setLoading(false)
      }
    }
  }, [projectId, inScope])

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
    if (!card || !destination?.status_key || columnPending.current || pendingMoves.current.has(cardId)) return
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
      if (error instanceof ApiRequestError && error.status === 409) refreshOwed.current = true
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
  }, [markWriteCommitted,load,board,inScope])

  const saveColumns=useCallback(async(revision:string,columns:ProjectBoard['columns'],moves:Record<string,string>={})=>{
    if (!inScope()) return false
    if(columnPending.current||pendingMoves.current.size)throw new Error(t('board_ui.saving'))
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
      markWriteCommitted()
      return true
    } catch (error) {
      switched = isAccountSwitch(error)
      if (switched || !inScope()) return false
      if (error instanceof ApiRequestError && error.status === 409) refreshOwed.current = true
      throw error
    } finally {
      columnPending.current=false
      if (inScope()) {
        setColumnSaving(false)
        if (!switched && refreshOwed.current) void load(true)
      }
    }
  },[load,markWriteCommitted,projectId,t,inScope])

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
    if (typeof toStatus !== 'string'||columnPending.current) return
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
    setCreateColumn(selected && { column_key: selected.key, columns_revision: board.columns_revision })
    setCreating(true)
    try {
      const choices = await agentsApi.list({ limit: '100' })
      if (inScope()) setAgents(choices)
    } catch (error) {
      if (inScope() && !isAccountSwitch(error)) toast.error(errMsg(error))
    }
  }, [board, inScope])

  const createTask = useCallback(async (body: Record<string, unknown>) => {
    // Created here, in the Project: the daily action of putting work on the
    // Board must not mean leaving the Board for the cross-Project list.
    if (!inScope()) return
    const {board_id: _spaceBoard, ...fields} = body
    try {
      await tasksApi.create({ ...fields, project_id: projectId, board_column: createColumn, ...(!createColumn && {status:'ready'}) } as OperationInput<'task.create'>)
    } catch (error) {
      if (!inScope() || isAccountSwitch(error)) return
      if (error instanceof ApiRequestError && error.status === 409) void load(true)
      throw error
    }
    if (!inScope()) return
    toast.success('Task created')
    setCreating(false)
    // Quiet for the same reason a move is: the new card arrives in its lane
    // without the rest of the Board blinking through a skeleton.
    await refreshAfterWrite()
  }, [projectId, refreshAfterWrite, createColumn, load, inScope])

  async function addColumn(label: string, status_key: string) {
    if (!addingColumn) return
    const {base, after} = addingColumn
    const columns = base.columns.filter(c => c.status_key)
    const index = after === null ? columns.length : columns.findIndex(c => c.key === after) + 1
    columns.splice(index, 0, {key:`new:${crypto.randomUUID()}`, label, status_key, wip_limit:null, board_id:null, count:0})
    if (await saveColumns(base.columns_revision, columns) && inScope()) setAddingColumn(null)
  }

  async function removeColumn(target: string) {
    if (!removingColumn) return
    const {base, column} = removingColumn
    const remaining = base.columns.filter(item => item.key !== column.key)
    const saved = await saveColumns(base.columns_revision, remaining, {[column.key]: target})
    if (saved && inScope()) setRemovingColumn(null)
  }

  function onTaskSaved() {
    if (!inScope()) return
    setCardAction(null)
    void refreshAfterWrite()
  }

  const draft = addingColumn && <BoardColumnDraft disabled={columnSaving} onCancel={() => setAddingColumn(null)} onCreate={addColumn} />
  const readFeedback = savedReadFailed && <SavedRefreshError onRetry={refresh} />
  if (loading) return <div className="p-6 space-y-3"><Skeleton className="h-8 w-64" /><Skeleton className="h-64 w-full" /></div>
  if (!board) {
    return <div className="p-6">{readFeedback}<EmptyState title="Board unavailable" description="This Project's board could not be loaded." /></div>
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-4 sm:p-6">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('project_ui.nav.board')}</h1>
          <p className="text-sm text-muted-foreground">{board.project.name}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {board.viewer_can_write && (
            <Button size="sm" className="mr-2" disabled={columnSaving} onClick={() => void openCreate()}>{t('board_ui.new_task')}</Button>
          )}
          {(Object.keys(FILTER_LABELS) as BoardFilter[]).map(key => (
            <Button
              key={key}
              size="sm"
              variant={filter === key ? 'default' : 'outline'}
              onClick={() => setFilter(key)}
            >
              {FILTER_LABELS[key]}
              <Badge variant="secondary" className="ml-1.5">{board.filters[key]}</Badge>
            </Button>
          ))}
        </div>
      </div>

      {readFeedback}
      {removingColumn&&<BoardColumnRemoval column={removingColumn.column} columns={removingColumn.base.columns} disabled={columnSaving}
        onClose={()=>setRemovingColumn(null)} onDelete={removeColumn}/>}
      {cardAction&&<BoardTaskEditor key={cardAction.card.id+cardAction.mode} {...cardAction} onClose={()=>setCardAction(null)} onSaved={onTaskSaved}/>}
      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>New Task</DialogTitle>
            <DialogDescription className="sr-only">Create a Task in this Project.</DialogDescription>
          </DialogHeader>
          <TaskCreateForm boards={[]} agents={agents} submitLabel="Create Task" onSubmit={createTask} onCancel={() => setCreating(false)} />
        </DialogContent>
      </Dialog>

      <DndContext sensors={sensors} collisionDetection={laneCollisionDetection} onDragStart={onDragStart} onDragCancel={()=>setDragPreview(null)} onDragEnd={onDragEnd}>
        <div data-board-viewport data-testid="board-lanes" className="grid min-h-0 flex-1 auto-cols-[minmax(15rem,1fr)] grid-flow-col grid-rows-[minmax(0,1fr)] gap-3 overflow-x-auto overflow-y-hidden pb-2">
          {board.columns.map(column => (
            <Fragment key={column.key}>
              <BoardColumnLane column={column} revision={board.columns_revision}
                cards={visibleCards.filter(card=>card.column_key===column.key)} projectId={projectId}
                canWrite={board.viewer_can_write} busy={columnSaving}
                draggingColumn={dragPreview?.kind==='column'}
                canDelete={board.columns.filter(c=>c.status_key).length>1}
                canAdd={board.columns.filter(c=>c.status_key).length<30}
                onAction={onCardAction}
                onCreate={column.status_key&&column.status_key!=='done'?()=>void openCreate(column):undefined}
                onRename={name=>saveColumns(board.columns_revision,board.columns.map(c=>c.key===column.key?{...c,label:name}:c))}
                onMeaning={status_key=>saveColumns(board.columns_revision,board.columns.map(c=>c.key===column.key?{...c,status_key}:c))}
                onAdd={()=>setAddingColumn({after:column.key,base:board})}
                onRemove={()=>setRemovingColumn({column,base:board})}
              />
              {addingColumn?.after === column.key && draft}
            </Fragment>
          ))}
          {board.viewer_can_write&&(addingColumn&&addingColumn.after===null
            ? draft
            :<Button variant="outline" className="self-start justify-start" disabled={columnSaving||board.columns.filter(c=>c.status_key).length>=30} onClick={()=>setAddingColumn({after:null,base:board})}>+ {t('board_ui.add')}</Button>)}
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
              disabled={overriding}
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
