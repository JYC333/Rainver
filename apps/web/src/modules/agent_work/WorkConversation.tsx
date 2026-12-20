import { Button } from '../../components/ui/button'
import { TransferredDraft, type Transfer } from '../conversation/SidecarTransfer'
import { conversationAudienceLabel } from '../agent_groups/audience'
import { useSpaceLabels } from './spaceLabels'
import { useCallback, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { AgentWorkItem } from '@rainver/protocol'
import { agentsApi, roomsApi } from '../../api/client'
import type { AgentOut, ConversationExecutionSummary, RoomConversation, RoomDetail } from '../../types/api'
import { useConversationScope } from '../conversation/ConversationScope'
import { ConversationSurface } from '../conversation/ConversationSurface'
import { ConversationExecutionPreflight } from '../conversation/ConversationExecutionPreflight'
import { conversationInputSourcesFromExecutionSummary } from '../conversation/ConversationInputComposer'
import ChatPanel from '../agents/ChatPanel'
import { useAppTranslation } from '../../i18n'
import { failureKind } from './useAgentWorkList'
import { cn } from '../../lib/utils'

/** One readable conversation in its source Space: a Room thread, or a direct chat with its Agent. */
export type ConversationTarget = {
  notebook_chat?: true
  space_id: string; session_id: string; room_id: string | null; agent_id: string | null; project_id: string | null; projectName?: string; title: string
}
export function transferFor(value: Transfer | null, target: ConversationTarget | null) {
  return value && target && value.spaceId === target.space_id && value.projectId === target.project_id
    && value.roomId === target.room_id && value.sessionId === target.session_id ? value : null
}

/** A request to bring one displayed message into view; a new token repeats it. */
export type LocateRequest = { messageId: string; token: number }
export type LocateResult = 'located' | 'not_loaded'

type SurfaceProps = {
  onMessagesDisplayed: (ids: string[]) => void; onChanged: () => void; onReadError: (error: unknown) => void
  pendingControls?: ReactNode
  locate?: LocateRequest | null
  onLocate?: (result: LocateResult) => void
}

export function conversationTarget(item: AgentWorkItem): ConversationTarget | null {
  const target = item.operations.find(operation => operation.kind === 'open_session')
  if (target?.kind !== 'open_session') return null
  return { space_id: item.space_id, session_id: target.session_id, room_id: target.room_id, agent_id: target.agent_id, project_id: item.project_id, projectName: item.project_name ?? undefined, title: item.title }
}

export function WorkConversation({ item, ...props }: SurfaceProps & { item: AgentWorkItem }) {
  const target = conversationTarget(item)
  // The item object is the revision: an explicit refresh replaces it and rereads the Room/Agent.
  return target ? <SessionConversation target={target} revision={item} {...props} /> : null
}

/**
 * Brings the requested message into view once the transcript has displayed
 * it. Rows carry `data-message-id`; nothing is read or acknowledged here, the
 * surface's own view report stays the only reading signal.
 */
function useLocateMessage(root: RefObject<HTMLElement | null>, locate: LocateRequest | null | undefined, onLocate?: (result: LocateResult) => void) {
  const displayed = useRef(false)
  const done = useRef<number | null>(null)
  const report = useRef(onLocate)
  report.current = onLocate
  const attempt = useCallback(() => {
    if (!locate || done.current === locate.token || !displayed.current) return
    const element = root.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(locate.messageId)}"]`)
    done.current = locate.token
    root.current?.querySelectorAll('[data-located-message]').forEach(node => node.removeAttribute('data-located-message'))
    if (!element) { report.current?.('not_loaded'); return }
    element.setAttribute('data-located-message', '')
    element.scrollIntoView?.({ block: 'center' })
    report.current?.('located')
  }, [locate, root])
  // A repeated request (same message, new token) locates again without a new display.
  useEffect(() => { requestAnimationFrame(attempt) }, [attempt])
  return useCallback(() => { displayed.current = true; requestAnimationFrame(attempt) }, [attempt])
}

/** The located message keeps a visible outline (not colour alone) until another is located. */
const LOCATED = '[&_[data-located-message]]:rounded-lg [&_[data-located-message]]:outline-2 [&_[data-located-message]]:outline-offset-2 [&_[data-located-message]]:outline-ring'

export function SessionConversation({ target, revision, onMessagesDisplayed, onChanged, onReadError, pendingControls, locate, onLocate }: SurfaceProps & {
  target: ConversationTarget
  /** A changed value rereads the Room/Agent detail (an explicit refresh). */
  revision?: unknown
}) {
  const scope = useConversationScope()
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabels()
  const { value, update } = useContext(TransferredDraft)
  const context = transferFor(value, target)
  const [chair, setChair] = useState<Pick<RoomConversation, 'id' | 'chair_agent_id' | 'chair_unavailable'>>()
  const [audience, setAudience] = useState<RoomConversation['audience'] | null>()
  const [room, setRoom] = useState<RoomDetail | null>(null)
  const [agent, setAgent] = useState<AgentOut | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [summary, setSummary] = useState<ConversationExecutionSummary | null>(null)
  const frameRoot = useRef<HTMLDivElement>(null)
  const located = useLocateMessage(frameRoot, locate, onLocate)
  const displayed = useCallback((ids: string[]) => { onMessagesDisplayed(ids); located() }, [onMessagesDisplayed, located])
  useEffect(() => {
    let active = true
    const read = target.room_id ? roomsApi.get(target.room_id, scope).then(value => { if (active && !scope.signal?.aborted) { setRoom(value); setError(null) } })
      : target.agent_id ? agentsApi.get(target.agent_id, scope).then(value => { if (active && !scope.signal?.aborted) { setAgent(value); setError(null) } })
      : null
    void read?.catch(cause => { if (active && !scope.signal?.aborted) { setError(failureKind(cause)); onReadError(cause) } })
    return () => { active = false }
  }, [target.room_id, target.agent_id, target.session_id, revision, scope, onReadError])
  // Borderless on a phone: the parent gives this full width and the bottom edge, and only the notes are inset.
  const frame = cn('flex min-h-0 flex-1 flex-col overflow-hidden', LOCATED)
  const note = 'shrink-0 px-2 text-xs text-muted-foreground'
  const current = chair?.id === target.session_id ? chair : undefined
  const recipient = room?.agent_members.find(member => current?.chair_agent_id
    ? member.agent_id === current.chair_agent_id : member.role === 'manager')?.agent_name ?? agent?.name ?? target.agent_id ?? t('agent_work.agent_fallback')
  const visibility = !target.room_id ? t('agent_work.private_chat')
    : room && audience !== undefined && conversationAudienceLabel({
      isMainline: room.room.is_mainline, roomOtherMemberNames: room.other_member_names ?? [], audience,
    }, t)
  const description = [spaceLabel(target.space_id), target.projectName ?? (target.project_id && t('agent_work.project_unavailable')),
    target.room_id ? visibility && t('collab_ui.sidecar.visible_to', { audience: visibility }) : visibility,
    !current?.chair_unavailable && t('agent_work.reply_target', { name: recipient })].filter(Boolean).join(' · ')
  return <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
    {/* The page's detail header owns "Open full conversation"; only recipient and authority stay here. */}
    {(target.room_id || target.agent_id) && <p className={cn(note, 'max-h-16 overflow-auto break-words')}>{description}</p>}
    {error && !room && !agent ? null
      : room ? <>{!room.viewer_can_write && <p className={note}>{t('agent_work.no_conversation_authority')}</p>}<div ref={frameRoot} data-work-transcript className={frame}><ConversationSurface voiceTitle={target.title} readOnly={!room.viewer_can_write} spaceId={target.space_id} roomId={target.room_id!} conversationId={target.session_id}
        participantAgentIds={summary?.state==='initialized'?(summary.runtimes?.length?summary.runtimes:(summary.runtime?[summary.runtime]:[])).map(pin=>pin.agent_id):summary?.participant_agent_ids} detail={room} variant="panel" pendingControls={pendingControls} executionReady={ready} inputFileSources={conversationInputSourcesFromExecutionSummary(summary)}
        onMessagesDisplayed={displayed} onReadError={onReadError} onSent={() => { if (context) update(null); onChanged() }}
        onConversationUpdated={row => { if (row.id === target.session_id) { setChair(row); setAudience(row.audience ?? null) } }}
        focusRefs={context?.focusRefs} implicitInputResource={context?.file}
        recipientAgentId={context?.recipient} onClearRecipient={() => { if (context) update({ ...context, recipient: undefined }) }}
        composerAttachments={context && (context.file || context.focusRefs.length > 0) && <div className="flex items-center gap-2 text-xs">
          <span className="min-w-0 truncate">{[context.focusRefs.length > 0 && t('agent_work.task_reference'), context.file?.displayName].filter(Boolean).join(' · ')}</span>
          <Button size="sm" variant="ghost" onClick={() => update({ ...context, file: null, focusRefs: [] })}>{t('agent_work.remove_context')}</Button>
        </div>}
        executionPreflight={room.viewer_can_write && <ConversationExecutionPreflight spaceId={target.space_id} projectId={room.room.project_id} roomId={room.room.id}
          sessionId={target.session_id} detail={room} onReadyChange={setReady} onSummaryChange={setSummary} />} /></div></>
      : agent ? <div ref={frameRoot} data-work-transcript className={frame}><ChatPanel agent={agent} initialSessionId={target.session_id} projectId={target.project_id ?? undefined} pendingControls={pendingControls}
        onMessagesDisplayed={displayed} onReadError={onReadError} onSessionChange={onChanged} /></div>
      : !target.room_id && !target.agent_id ? <p className="px-2 text-sm text-muted-foreground">{t('agent_work.no_agent_conversation')}</p>
      : <p role="status" className="px-2 text-sm text-muted-foreground">{t('agent_work.loading')}</p>}
  </div>
}
