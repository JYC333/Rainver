import { useEffect, useState, type ReactNode } from 'react'
import type { AgentWorkItem } from '@rainver/protocol'
import { agentsApi, roomsApi } from '../../api/client'
import type { AgentOut, ConversationExecutionSummary, RoomDetail } from '../../types/api'
import { useConversationScope } from '../conversation/ConversationScope'
import { ConversationSurface } from '../conversation/ConversationSurface'
import { ConversationExecutionPreflight } from '../conversation/ConversationExecutionPreflight'
import { conversationInputSourcesFromExecutionSummary } from '../conversation/ConversationInputComposer'
import ChatPanel from '../agents/ChatPanel'
import { useAppTranslation } from '../../i18n'
import { failureKind } from './useAgentWorkList'
import { cn } from '../../lib/utils'

export function WorkConversation({ item, framed = true, onMessagesDisplayed, onChanged, onReadError, pendingControls }: {
  item: AgentWorkItem; onMessagesDisplayed: (ids: string[]) => void; onChanged: () => void; onReadError: (error: unknown) => void
  pendingControls?: ReactNode
  /** Bordered card inside the desktop pane; a phone gives the transcript the full width. */
  framed?: boolean
}) {
  const target = item.operations.find(operation => operation.kind === 'open_session')
  const targetKey = JSON.stringify(target)
  const scope = useConversationScope()
  const { t } = useAppTranslation()
  const [room, setRoom] = useState<RoomDetail | null>(null)
  const [agent, setAgent] = useState<AgentOut | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [summary, setSummary] = useState<ConversationExecutionSummary | null>(null)
  useEffect(() => {
    if (target?.kind !== 'open_session') return
    let active = true
    void (target.room_id ? roomsApi.get(target.room_id, scope).then(value => { if (active && !scope.signal?.aborted) { setRoom(value); setError(null) } })
      : agentsApi.get(target.agent_id, scope).then(value => { if (active && !scope.signal?.aborted) { setAgent(value); setError(null) } }))
      .catch(cause => { if (active && !scope.signal?.aborted) { setError(failureKind(cause)); onReadError(cause) } })
    return () => { active = false }
  }, [item, targetKey, scope, onReadError])
  if (target?.kind !== 'open_session') return null
  // Borderless on a phone: the parent gives this full width and the bottom edge, and only the notes are inset.
  const frame = framed ? 'flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-border' : 'flex min-h-0 flex-1 flex-col overflow-hidden border-t border-border'
  const note = cn('shrink-0 text-xs text-muted-foreground', !framed && 'px-2')
  return <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
    {/* The page's detail header owns "Open full conversation"; only recipient and authority stay here. */}
    <p className={cn(note, 'truncate')}>{t('agent_work.reply_target', { name: room?.agent_members.find(member => member.role === 'manager')?.agent_name ?? agent?.name ?? target.agent_id })}</p>
    {error && !room && !agent ? null
      : room ? <>{!room.viewer_can_write && <p className={note}>{t('agent_work.no_conversation_authority')}</p>}<div className={frame}><ConversationSurface readOnly={!room.viewer_can_write} spaceId={item.space_id} roomId={target.room_id!} conversationId={target.session_id}
        participantAgentIds={summary?.state==='initialized'?(summary.runtimes?.length?summary.runtimes:(summary.runtime?[summary.runtime]:[])).map(pin=>pin.agent_id):summary?.participant_agent_ids} detail={room} variant="panel" pendingControls={pendingControls} executionReady={ready} inputFileSources={conversationInputSourcesFromExecutionSummary(summary)}
        onMessagesDisplayed={onMessagesDisplayed} onReadError={onReadError} onSent={onChanged}
        executionPreflight={room.viewer_can_write && <ConversationExecutionPreflight spaceId={item.space_id} projectId={room.room.project_id} roomId={room.room.id}
          sessionId={target.session_id} detail={room} onReadyChange={setReady} onSummaryChange={setSummary} />} /></div></>
      : agent ? <div className={frame}><ChatPanel agent={agent} initialSessionId={target.session_id} projectId={item.project_id ?? undefined} pendingControls={pendingControls}
        onMessagesDisplayed={onMessagesDisplayed} onReadError={onReadError} onSessionChange={onChanged} /></div>
      : <p role="status" className={cn('text-sm text-muted-foreground', !framed && 'px-2')}>{t('agent_work.loading')}</p>}
  </div>
}
