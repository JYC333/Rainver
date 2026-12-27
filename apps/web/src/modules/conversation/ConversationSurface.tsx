import { MESSAGE_PAGE_SIZE, PREVIEW_MESSAGES, type OpeningRoom } from './openingHistory'
import { observeReplyHistory } from './observeReplyHistory'
import { RoomConversationChair } from './ConversationChair'
import { participantInstruction, prepareParticipantInstruction, type ParticipantChoices } from './participantInstruction'
import { sessionsApi } from '../../api/client'
import { Select } from '../../components/ui/select'
import { roomVoiceDestination } from './roomVoiceDestination'
import { roomSendWasRefused } from '../../api/rooms'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { useConversationLiveRefresh, type ReadVersion } from '../../hooks/useProjectLiveRefresh'
import { useVoiceContinuation, VoiceDestinationContext } from './VoiceContinuation'
import { sessionEpoch } from '../../lib/sessionResidue'
import { useConversationSettings } from './useConversationSettings'
import { useChangesSeen } from './useChangesSeen'
import type { ConversationExecutionPreflightProps } from './ConversationExecutionPreflight'
import {ConversationUsage} from './ConversationUsage'
import {AgentAccountSetting} from './ConversationAccountChoice'
import { cloneNumbers, messageRunIds, isTerminalRunStatus } from './roomTimeline'
import { useBusyChangeSets, useMergeHolds, usePresentedChanges } from './turnWorkspacePresentation'
import { TranscriptRows, TranscriptWorkspace, turnReadable, type TranscriptFrame } from './ConversationTranscript'
import { readTranscript, runAgentName } from './transcriptView'
import { useSameValue } from '../../lib/useSameValue'
import { useLocalClock } from '../../lib/useLocalDay'
import { ConversationPendingWork, useConversationPendingWork } from './ConversationPendingWork'
import {isWorkspaceIntegrationNotice} from './WorkspaceIntegrationNotice'
import { useAttentionViewing } from '../agent_work/AgentAttentionProvider'
import { nextOrder } from '../agent_work/localActivity'
import { useLocalActivityReporter } from '../agent_work/useLocalActivity'
import { useConversationWindow } from './conversationWindow'
import { useNamedRuns, useRefusedRuns, useShownRuns } from '../runs/shownRuns'
import { mergeAbortSignals, untilAborted } from '../../lib/mergeAbortSignals'
import { ConversationScope, useConversationScope } from './ConversationScope'
import { localizedWorkspaceReason } from './ConversationEnvironmentSummary'
import {
  conversationPageTicket,
  invalidateConversationPages,
  isConversationAccessRefusal,
  isCurrentConversationPageTicket,
  messageFingerprint,
  readConversationPage,
  storeConversationPage,
  type ConversationPageScope,
} from '../../lib/conversationPageCache'
import { cloneElement, isValidElement, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import { Bot, Loader2, MessagesSquare, Quote, X } from 'lucide-react'
import { toast } from 'sonner'
import { agentsApi, ApiRequestError, roomsApi, runsApi } from '../../api/client'
import { isTurnStreamInterruption } from '../../api/conversation'
import { useSpace } from '../../contexts/SpaceContext'
import i18n, { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import type {
  ThreadReferencePick,
  ChatActionPreview,
  ConversationBackendCatalog,
  ConversationBackendIdentity,
  OpenRoomDiscussionRequest,
  QueuedRoomMessage,
  RoomConversation as RoomConversationRecord,
  RoomDetail,
  RunTurn,
  Run,
  SpaceMember,
} from '../../types/api'
import { Button } from '../../components/ui/button'
import { DisclosureDialog } from '../agent_groups/conversation/DisclosureDialog'
import { PickToolbar } from '../agent_groups/conversation/PickToolbar'
import type { ActionDecision } from './ActionPreviewCard'
import { readBackTurnState } from './settledTurn'
import { emptyRoomMessageComposerValue, roomMessageRoute } from '../agent_groups/roomMessageDraft'
import { LazyPart } from '../../core/SuspensePage'
import { RoomMessageComposer } from '../agent_groups/lazyRoomMessageComposer'
import { roomSendDecision } from './roomSendDecision'
import {
  ConversationAgentSessionConfigs,
  isModelListTemporarilyUnavailable,
  mergeSessionConfig,
  sessionConfigKey,
  type SessionConfigSelection,
} from './ConversationSessionConfig'
import { isTransientCatalogReadFailure, useBoundedModelListRecovery } from './useModelListRecovery'
import { ConversationComposer } from './ConversationComposer'
import { ROOM_LIVE_INPUT_CHOICE_REQUIRED, ROOM_LIVE_INPUT_TARGET_UNAVAILABLE, type ConversationInputPart, type DelegatedRunLink, type RoomLiveInputCandidate, type RoomLiveTarget } from '@rainver/protocol'
import { RoomLiveInputChoice, RoomLiveInputStatus, type RoomLiveDelivery } from './RoomLiveInputPanel'
import type { ConversationInputFileSource } from './ConversationInputComposer'
import type { CurrentFileAttachment } from '../projects/ProjectFolderConversationContext'
import { clearConversationDraft, readConversationDraft } from './conversationDraft'
import { ConversationUserText, isLongPaste, withPastedText } from './ConversationDraftEditor'
import { useConversationDraft } from './useConversationDraft'
import { ConversationActivity } from './ConversationActivity'
import { DelegatedRunPane, useDelegatedPaneLayout } from './DelegatedRunPane'
import { notifyProjectFolderContentChanged } from '../../core/projectFolderEvents'
import { OpenDiscussionDialog } from './OpenDiscussionDialog'
import { ConversationQuotaLine } from './ConversationQuotaLine'
import { ConversationCollaborationReminder, isCollaborationReminder } from './ConversationCollaborationReminder'
import { useConversationQuota } from './useConversationQuota'
import { KnowledgeRetrievalToggle } from './KnowledgeRetrievalToggle'
import { useConversationScroll } from './mobile/useConversationScroll'
import { Conversation, ConversationContent, ConversationScrollButton } from '../../components/ai-elements/conversation'

/**
 * One conversation, rendered wherever a conversation is read.
 *
 * The full Room page and the Project sidecar both show the same Conversation.
 * One implementation. Do not give the page and the panel separate send, poll,
 * or decision paths: a feature then exists on one side only.
 *
 * It owns what a conversation is: the messages and their paging, each turn's
 * proposals as decidable cards, the Runs a turn started and their live
 * progress, sending, and continuing after a decision. The surface around it —
 * the Room's roster and run settings on the page, the mainline binding and
 * width on the panel — stays with the surface.
 */

export type ConversationBackendSelection = {
  agent_id: string
  runtime_profile_id: string
  session_config?: SessionConfigSelection[]
}

type PendingProposalContinuation = {
  proposalId: string
  action: ActionDecision
  phase: 'submitting' | 'running' | 'failed'
  runIds: string[]
  error?: string
}

function isTransientNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError
    && /^(?:FetchEvent\.respondWith received an error: )?(?:Load failed|Failed to fetch|NetworkError when attempting to fetch resource\.?)$/i.test(error.message)
}

/**
 * Polls that may read a succeeded Run's turn as still `working` — its reply
 * not yet published — before the turn is settled as finished anyway. Covers
 * the finalizer's window; a Run whose events were reaped never says more.
 */
const UNSETTLED_TURN_READS = 6

/** The periodic check of a conversation whose changes are announced and have all been read. */
const HEARD_CHECK_MS = 20_000

/** One array each, so a surface given none does not look like one given another on every render. */
const NO_AGENTS: NonNullable<ConversationSurfaceProps['agents']> = []
const NO_HUMANS: SpaceMember[] = []

type ComposerValue = ReturnType<typeof emptyRoomMessageComposerValue>
const composerText = (value: ComposerValue) => value.text
const composerWithText = (value: ComposerValue, text: string): ComposerValue => ({ ...value, text })
const composerRouteChoice = (value: ComposerValue) => value.routeChoice

function sameCurrentFilePart(part: ConversationInputPart, current: CurrentFileAttachment): boolean {
  if (part.kind === 'file_reference') {
    return part.project_folder_id === current.projectFolderId
      && part.workspace_location_id === current.workspaceLocationId
      && part.relative_path === current.relativePath
  }
  if (part.kind !== 'input_resource') return false
  return part.source_state === 'draft'
    ? part.draft_id === current.draftId
    : part.project_folder_id === current.projectFolderId
      && part.workspace_location_id === current.workspaceLocationId
      && part.relative_path === current.relativePath
}

interface ConversationSurfaceProps {
  openingHistory?: OpeningRoom
  voiceTitle?: string
  pendingControls?: ReactNode
  /** Read an authorized transcript without offering conversation mutations. */
  readOnly?: boolean
  /** Post-render evidence only; consumers decide which source revisions to acknowledge. */
  onMessagesDisplayed?: (ids: string[]) => void
  onReadError?: (error: unknown) => void
  spaceId?: string
  roomId: string
  recipientAgentId?: string
  /**
   * Changes each time the recipient is chosen again, even the same Agent: a
   * new choice starts the composer on an ordinary message once more.
   */
  recipientChoice?: number
  onClearRecipient?: () => void
  /** Null while a new Conversation is still awaiting explicit execution setup. */
  conversationId: string | null
  /**
   * Which new-conversation draft this is, when the caller holds more than one
   * (the Room page: one per entry of the browser's history), and which draft
   * the conversation shown became. Another draft starts with nothing written,
   * chosen or set up in this one; omitted, the Room has one draft.
   */
  draftId?: string
  /** The Room's roster, for mentions and labels. Fetched when not supplied. */
  detail?: RoomDetail | null
  /** `full` is the Room page; `panel` is the Project chat sidecar. */
  variant: 'full' | 'panel'
  /** Agents beyond the roster, for labelling a reply from one. */
  agents?: Array<{ id: string; name: string; kind?: string; status?: string }>
  humans?: SpaceMember[]
  /** Which backend each recipient runs on before the Conversation is initialized. */
  /** Catalogs already loaded by a containing execution-settings surface. */
  /** What the person is looking at; a hint the server states in the turn. */
  focusRefs?: Array<{ type: 'task'; id: string }>
  /** The conversation record the server returned with a send or a page — its title may have been generated. */
  onConversationUpdated?: (conversation: RoomConversationRecord) => void
  /** A send refused for want of a usable Agent backend, with the setup targets the server named. */
  /** A send that succeeded, so a surface showing a setup prompt can drop it. */
  onSent?: () => void
  /**
   * The Room's other conversations, so a pick can be attached to one.
   *
   * Picking happens at the source, so the destinations have to be reachable
   * from here. Omitted, only *use in a new thread* is offered.
   */
  siblingConversations?: RoomConversationRecord[]
  /**
   * Hold these picks for a thread that does not exist yet.
   *
   * The page owns that handoff — the picks ride its composer and are written
   * after the user explicitly opens that conversation — so this only hands
   * them over rather than navigating itself.
   */
  onUseInNewThread?: (picks: ThreadReferencePick[]) => void
  /**
   * The held picks were refused for good and have been dropped.
   *
   * The page owns them, so only it can let them go — and it has to, or the
   * next send re-attaches the same doomed reference.
   */
  onReferencesRejected?: () => void
  /** Runs once before an accepted proposal is continued from (the page refreshes the Project overview). */
  onBeforeContinue?: (action: ActionDecision) => Promise<void>
  /** Rendered between the transcript and the composer (the page's run settings). */
  runSettings?: ReactNode
  composerAttachments?: ReactNode
  /** Persistent execution selection shown immediately above the composer. */
  executionPreflight?: ReactNode
  /** Primary and attached Folder roots authorized by the initialized context. */
  inputFileSources?: ConversationInputFileSource[]
  /** The Files & Code sidecar's one implicit current-file producer. */
  implicitInputResource?: CurrentFileAttachment | null
  /** False while the execution context is missing, blocked, or being configured. */
  participantAgentIds?: string[]
  executionReady?: boolean
  isOwner?: boolean
  emptyHint?: ReactNode
  /** Content picked elsewhere to attach before the next message in this thread. */
  references?: ThreadReferencePick[]
  /** Whether a delegated Agent's process is open here, so the page can lend it a side column's room. */
  onDelegatedPaneChange?: (open: boolean) => void
}

export function ConversationSurface(props: ConversationSurfaceProps) {
  const { userId, spaces, activeSpaceId } = useSpace()
  const inherited = useConversationScope()
  const actionSpaceId = props.spaceId ?? inherited.spaceId ?? activeSpaceId
  const actionRole = spaces?.find(space => space.id === actionSpaceId)?.role
    ?? (inherited.spaceId === actionSpaceId ? inherited.actionRole : undefined) ?? 'member'
  /**
   * The conversation this draft's own setup made (set when the setup answers).
   * It decides the one change of destination that keeps what is being written:
   * the draft shown becoming that conversation, with the caller still naming
   * the same draft. Any other change — another conversation, another draft,
   * or that conversation reached any other way — starts a new lifetime, with
   * nothing written, chosen or set up carried into it.
   */
  const promotedDraft = useRef<string | null>(null)
  const [destination, setDestination] = useState({ id: props.conversationId, draft: props.draftId, epoch: 0 })
  if (destination.id !== props.conversationId || (props.conversationId === null && destination.draft !== props.draftId)) {
    const promotion = destination.id === null && props.conversationId !== null
      && destination.draft === props.draftId && promotedDraft.current === props.conversationId
    setDestination({ id: props.conversationId, draft: props.draftId, epoch: destination.epoch + (promotion ? 0 : 1) })
  }
  // Reading-position namespaces survive initial detail hydration. Keep the
  // existing scope disposal for every supplied permission transition below.
  const [permission, setPermission] = useState({ value: props.detail?.viewer_can_write, epoch: 0 })
  const suppliedPermission = props.detail?.viewer_can_write
  const changedPermission = suppliedPermission !== undefined && permission.value !== suppliedPermission
  const permissionEpoch = permission.epoch + (changedPermission && (permission.value !== undefined || suppliedPermission === false) ? 1 : 0)
  if (changedPermission) setPermission({ value: suppliedPermission, epoch: permissionEpoch })
  // A known access change for this Room: no cached page of it is shown again,
  // and reads already in flight cannot store or display one.
  const invalidatedPermission = useRef(permissionEpoch)
  useEffect(() => {
    if (invalidatedPermission.current === permissionEpoch) return
    invalidatedPermission.current = permissionEpoch
    invalidateConversationPages({ roomId: props.roomId })
  }, [permissionEpoch, props.roomId])
  const voiceContinuation = useVoiceContinuation()
  const voiceDestination = actionSpaceId && props.conversationId
    ? roomVoiceDestination(actionSpaceId, props.detail?.room.project_id, props.roomId, props.conversationId,
      props.voiceTitle ?? props.detail?.room.title ?? i18n.t('conversation_ui.voice.open_original'))
    : null
  const previousRole = useRef(actionRole)
  useLayoutEffect(() => {
    if (suppliedPermission === false || props.readOnly || previousRole.current !== actionRole) {
      voiceContinuation?.revoke(actionSpaceId, `room:${props.roomId}:${props.conversationId}`)
    }
    previousRole.current = actionRole
  }, [actionRole, actionSpaceId, props.roomId, props.conversationId, props.readOnly, suppliedPermission, voiceContinuation])
  return <ConversationScope key={`${props.spaceId ?? ''}:${props.roomId}:${destination.epoch}:${userId}:${actionRole}:${props.readOnly}:${props.detail?.viewer_can_write}`} spaceId={props.spaceId} actionUserId={userId} actionRole={actionRole}>
    <VoiceDestinationContext.Provider value={voiceDestination}>
      <ConversationSurfaceContent {...props} permissionEpoch={permissionEpoch} draftPromotedTo={promotedDraft} />
    </VoiceDestinationContext.Provider>
  </ConversationScope>
}

function ConversationSurfaceContent({
  openingHistory,
  roomId,
  conversationId,
  draftId,
  draftPromotedTo,
  permissionEpoch,
  detail: suppliedDetail,
  variant,
  agents: suppliedAgents = NO_AGENTS,
  humans: suppliedHumans = NO_HUMANS,
  focusRefs,
  onConversationUpdated,
  onSent,
  siblingConversations,
  onUseInNewThread,
  onReferencesRejected,
  onBeforeContinue,
  runSettings,
  executionPreflight,
  pendingControls,
  inputFileSources,
  implicitInputResource = null,
  composerAttachments,
  recipientAgentId,
  recipientChoice,
  onClearRecipient,
  participantAgentIds,
  executionReady = true,
  isOwner = false,
  emptyHint,
  references,
  readOnly = false,
  onMessagesDisplayed,
  onReadError,
  onDelegatedPaneChange,
}: ConversationSurfaceProps & { permissionEpoch: number; draftPromotedTo: MutableRefObject<string | null> }) {
  const scope = useConversationScope()
  const { userId, activeSpaceId } = useSpace()
  const quotaSpaceId = scope.spaceId ?? activeSpaceId
  const { t } = useAppTranslation()
  const [detail, setDetail] = useState<RoomDetail | null>(suppliedDetail ?? null)
  // The Runs themselves are the page's, one of each for the transcript, the activity strip and every control, so
  // whichever of them reads one or acts on it moves them all. Which of them are this conversation's is its window's to
  // say, with the messages on screen and the discussions they name (`conversationWindow.ts`).
  const shownRuns = useShownRuns(scope)
  // The turn each running Run is producing, so the Agent's work appears as
  // the Agent speaking rather than as a badge under the person's message.
  const [liveTurns, setLiveTurns] = useState<Record<string, RunTurn>>({})
  const liveTurnsRef = useRef(liveTurns)
  liveTurnsRef.current = liveTurns
  /** Runs whose turn is in flight or already held, so a render does not re-ask. */
  const fetchedTurns = useRef(new Map<string, AbortController>())
  /**
   * Held turns that are no longer current: their stream broke, or they were
   * read back before the server had settled them. They stay on screen — what
   * was already streamed is not taken away by a dropped connection — and are
   * read or streamed again, which replaces them.
   */
  const staleTurns = useRef(new Set<string>())
  const unsettledReads = useRef(new Map<string, number>())
  const streamControllers = useRef(new Map<string, AbortController>())
  /**
   * What is held and read of a Run beside the Run itself goes with it, when it is refused, by whoever, and when nothing
   * has it as this conversation's any more: its stream and the read of its turn end at once, and the turn leaves.
   */
  const releaseRuns = useCallback((runIds: Iterable<string>) => {
    const gone = new Set(runIds)
    for (const id of gone) {
      fetchedTurns.current.get(id)?.abort()
      fetchedTurns.current.delete(id)
      staleTurns.current.delete(id)
      unsettledReads.current.delete(id)
      streamControllers.current.get(id)?.abort()
      streamControllers.current.delete(id)
    }
    setLiveTurns(current => Object.keys(current).some(id => gone.has(id))
      ? Object.fromEntries(Object.entries(current).filter(([id]) => !gone.has(id)))
      : current)
  }, [])
  // A read that failed is made again with the next page read, which then follows soon even while changes are heard.
  const readMissed = useRef(false)
  const [behind, setBehind] = useState(false)
  const missRead = useCallback(() => { readMissed.current = true; setBehind(true) }, [])
  const [held, { messages, runs: conversationRuns, discussions: { discussions, details: discussionDetails, waves: discussionWaves } }] = useConversationWindow(roomId, conversationId, shownRuns, releaseRuns, missRead)
  const runs = useNamedRuns(shownRuns, conversationRuns)
  const [workspaceLiveRevision, setWorkspaceLiveRevision] = useState(0)
  const noticesToRecheck = useRef(0)
  // Messages waiting for the conversation's turn, posted by the server at the
  // next turn boundary; the poll replaces this with what still waits.
  const [queued, setQueued] = useState<QueuedRoomMessage[]>([])
  // An ordinary send the server would add to one of several active Runs waits for the person's choice;
  // sends it added to a Run show that Run's delivery outcome (`modules/rooms.md`, "Ordinary send into an active turn").
  // `unavailable`: the Run the person chose can no longer take this draft; nothing was sent.
  const [liveChoice, setLiveChoice] = useState<{ candidates: RoomLiveInputCandidate[]; unavailable: boolean; transcript?: string } | null>(null)
  const [liveDeliveries, setLiveDeliveries] = useState<LiveDeliveryEntry[]>([])
  // The idempotency key of a send whose outcome this client did not learn (its result could not be read
  // back, or the connection failed): sending the identical request again replays it rather than adding it twice.
  const sendKeyRef = useRef<{ fingerprint: string; key: string } | null>(null)
  const [messagesLoading, setMessagesLoading] = useState(true)
  const [messagesOwner, setMessagesOwner] = useState<string | null>(null)
  const [delegatedRuns, setDelegatedRuns] = useState<Record<string, DelegatedRunLink>>({})
  const messagesReady = !messagesLoading && messagesOwner === conversationId
  useAttentionViewing(quotaSpaceId ?? undefined, conversationId, useMemo(() => ({
    messages: messages.map(message => ({ id: message.id, content: message.content, awaitingAnswer: message.metadata_json?.awaiting_answer })),
    ready: messagesReady,
  }), [messages, messagesReady]))
  const readErrorRef = useRef(onReadError)
  readErrorRef.current = onReadError
  const [olderPageAvailable, setOlderPageAvailable] = useState(false)
  const [exhaustedBefore, setExhaustedBefore] = useState<string | null>(null)
  const oldestMessageId = messages[0]?.id
  const hasOlderMessages = olderPageAvailable && oldestMessageId !== exhaustedBefore
  const [turnReadTick, setTurnReadTick] = useState(0)
  /** Raised with a page read, never by a stream that breaks: a broken one is opened again no sooner than that. */
  const [streamTick, setStreamTick] = useState(0)
  /**
   * Runs this viewer was refused (401/403/404), by this surface or a control
   * on it. One Run being withheld says nothing about the conversation: only
   * that Run leaves the screen, and nothing here asks for it again.
   */
  const refusedRuns = useRefusedRuns(shownRuns)
  useLayoutEffect(() => { if (refusedRuns.size) releaseRuns(refusedRuns) }, [refusedRuns, releaseRuns])
  /**
   * Settled Runs that can still be read while their turn was refused. The
   * Run stays — it still says which Agent it was and what it was delegated
   * from — but its turn is not asked for again, and says it is withheld.
   */
  const [withheldTurns, setWithheldTurns] = useState<ReadonlySet<string>>(() => new Set())
  const withheldTurnsRef = useRef<ReadonlySet<string>>(withheldTurns)
  /**
   * The conversation itself was refused. Nothing of it is held, read, polled
   * or streamed any more, and reads already in flight cannot bring it back.
   */
  const [conversationRefused, setConversationRefused] = useState(false)
  const conversationRefusedRef = useRef(false)
  const requestSequence = useRef(0)
  const pendingPage = useRef<{ sequence: number; started: number; signal?: AbortSignal } | null>(null)
  const refreshFailures = useRef(0)
  const lastRefreshStartedAt = useRef(-Infinity)
  /** The newest page as last read, for the server to answer that it still stands. */
  const heldPage = useRef<{ revision: string; page: Awaited<ReturnType<typeof roomsApi.messages>> } | null>(null)
  /** The conversation whose newest page and the Runs it names have been read once. */
  const [openedConversation, setOpenedConversation] = useState<string | null>(null)
  // A cached page or an accepted Retry requires a fresh transcript window.
  // The refresh that wins the request race applies the replacement.
  const cacheProbeSupersededRef = useRef(false)
  const pageReplacementRef = useRef<{ pending: boolean; latestIds?: Set<string> }>({ pending: false })
  const olderPageRef = useRef<{ replacement: { pending: boolean } } | null>(null)
  const cacheUserId = scope.actionUserId ?? userId
  const cacheScope = useMemo<ConversationPageScope | null>(() => (
    conversationId && cacheUserId && quotaSpaceId
      ? { userId: cacheUserId, spaceId: quotaSpaceId, role: scope.actionRole ?? '', roomId, conversationId, readOnly }
      : null
  ), [cacheUserId, conversationId, quotaSpaceId, readOnly, roomId, scope.actionRole])
  // A partial preview can position the viewport before the full window
  // enables location and reading receipts.
  const visibleHistory = messagesReady || Boolean(openingHistory && !messagesLoading && messages.length)
  const scrolling = useConversationScroll(conversationId ? `${scope.spaceId}:${scope.actionUserId}:${scope.actionRole}:${roomId}:${conversationId}:${permissionEpoch}:${readOnly}` : null, visibleHistory)
  const { scrollToBottom } = scrolling
  // The end of the conversation is on screen first. What is above it is drawn in slices that let a tap or a scroll
  // through: a page of long replies takes a phone the better part of a second.
  const wholeHistory = useDeferredValue(visibleHistory, false) && visibleHistory
  useEffect(() => {
    if (messagesReady && wholeHistory) onMessagesDisplayed?.(messages.map(message => message.id))
  }, [messagesReady, wholeHistory, messages, onMessagesDisplayed])
  const previousConversationId = useRef<string | null | undefined>(undefined)
  const [resetToken, setResetToken] = useState(0)
  const [inputResetToken, setInputResetToken] = useState(0)
  const [restoredDraft, setRestoredDraft] = useState<{ token: number; text: string; routeChoice: ComposerValue['routeChoice'] } | null>(null)
  const [sendPhase, setSendPhase] = useState<'idle' | 'posting' | 'reading'>('idle')
  const sending = sendPhase !== 'idle'
  const awaitingReceipt = sendPhase === 'posting'
  const [savingSettings, setSavingSettings] = useState(0)
  const [loadedBackendCatalogs, setLoadedBackendCatalogs] = useState<Record<string, ConversationBackendCatalog>>({})
  const settingsDraft = useConversationSettings(`${scope.spaceId}:${scope.actionUserId}:${roomId}:${conversationId}:${scope.actionRole}:${detail?.viewer_can_write}:${readOnly}`, previousConversationId.current === null && Boolean(conversationId))
  const [sessionConfig, setSessionConfig] = useState<Record<string, SessionConfigSelection[]>>({})
  const sendingRef = useRef(false)
  /** The first page read that covers what was announced during a send; 0 when nothing was. */
  const refreshOwed = useRef(0)
  // The source Space and conversation's Agent Work row shows a send or decision until it is answered.
  const reportActivity = useLocalActivityReporter()
  const [continuation, setContinuation] = useState<PendingProposalContinuation | null>(null)
  const [discussionDialogOpen, setDiscussionDialogOpen] = useState(false)
  /**
   * Where a message goes while a discussion is active. A recipient chosen
   * before the message was written (`recipientAgentId`) is an ordinary,
   * direct message to that Agent, so it starts on "Ordinary message": an
   * active discussion never silently takes the message instead. The person can
   * still choose the discussion, and the recipient line says what happens.
   */
  const recipientPresetRef = useRef(recipientAgentId)
  recipientPresetRef.current = recipientAgentId
  const [discussionSendMode, setDiscussionSendMode] = useState<'join' | 'separate'>(recipientAgentId ? 'separate' : 'join')
  useEffect(() => { if (recipientAgentId) setDiscussionSendMode('separate') }, [recipientAgentId, recipientChoice])
  /** Set when a send was refused for crossing an audience boundary. */
  const [disclosure, setDisclosure] = useState<
    { gainsAccessUserIds: string[]; detail: string; attachTo?: string; transcript?: string } | null
  >(null)
  /**
   * Messages picked to be copied elsewhere. Empty means not picking at all —
   * the transcript is for reading, and selection controls appear only once
   * somebody has asked for one.
   */
  const [picked, setPicked] = useState<string[]>([])
  const [picking, setPicking] = useState(false)
  const pickingRef = useRef(false)
  const referencesAttachedRef = useRef(false)
  const appendVoiceText = useRef<((text: string) => boolean) | null>(null)
  // Whether this draft's text holds anything not typed into the editor: a paste (however short), a drop, a voice
  // transcript, text restored from a stored draft (which keeps no record of how it was entered), or an undo or redo
  // (which can bring back any of these, or a message already sent). Cleared once the draft is empty again. Only a draft
  // without any of these is described as typed when sent.
  const draftNotTypedRef = useRef(false)
  const markNotTyped = useCallback(() => { draftNotTypedRef.current = true }, [])
  const voiceIntoDraft = useCallback((text: string) => {
    markNotTyped()
    return appendVoiceText.current?.(text) ?? false
  }, [markNotTyped])
  // A new conversation's draft is stored as its own: one draft never restores another's text.
  const newDraftDestination = `room:${roomId}:new${draftId ? `:${draftId}` : ''}`
  const draftDestination = conversationId ? `room:${roomId}:${conversationId}` : newDraftDestination
  const {
    value: composer,
    pastedText,
    setPastedText,
    parts: inputParts,
    setValue: setComposer,
    setParts: setInputParts,
    draftRef,
    beginSubmission,
    persistDraft,
  } = useConversationDraft({
    destination: draftDestination,
    flushOnUnmount: true,
    initialValue: emptyRoomMessageComposerValue,
    textOf: composerText,
    withText: composerWithText,
    routeChoiceOf: composerRouteChoice,
    sessionId: conversationId,
    fileSources: inputFileSources ?? [],
    onTextRestored: (text, routeChoice) => {
      markNotTyped()
      setRestoredDraft(current => ({ token: (current?.token ?? 0) + 1, text, routeChoice }))
    },
  })
  // Cleared only when a draft that held text is emptied (sent or deleted), never by a render that saw it empty before
  // a restore or an insertion filled it.
  const draftWasEmptyRef = useRef(true)
  useEffect(() => {
    const empty = !composer.text.trim() && !pastedText.trim()
    if (empty && !draftWasEmptyRef.current) draftNotTypedRef.current = false
    draftWasEmptyRef.current = empty
  }, [composer.text, pastedText])

  const voiceContinuation = useVoiceContinuation()
  useLayoutEffect(() => {
    if (readOnly || !conversationId) return
    return voiceContinuation?.registerDraftEditor(draftDestination, voiceIntoDraft)
  }, [conversationId, draftDestination, readOnly, voiceContinuation, voiceIntoDraft])

  useEffect(() => {
    const previous = previousConversationId.current
    // Keep a draft typed before explicit execution setup when this draft's
    // own setup opens its Conversation (the only change of conversation that
    // keeps this lifetime, see `promotedDraft`). Any other navigation starts
    // with a clean composer, so text cannot follow an existing thread.
    if (previous !== undefined && !(previous === null && conversationId !== null)) {
      setComposer(emptyRoomMessageComposerValue())
      setInputParts([])
      setResetToken(value => value + 1)
      setInputResetToken(value => value + 1)
    }
    if (previous !== conversationId && draftPromotedTo.current !== conversationId) draftPromotedTo.current = null
    previousConversationId.current = conversationId
    setDiscussionSendMode(recipientPresetRef.current ? 'separate' : 'join')
  }, [conversationId, setComposer, setInputParts])

  // Held in a ref, never in a dependency list. `loadMessages` reports the
  // conversation it read, and the mount effect below depends on
  // `loadMessages`. Do not pass an inline arrow. Every report would re-run
  // the effect, which re-reads and reports again, and the panel spins from
  // first paint.
  const [chairState, setChairState] = useState<Pick<RoomConversationRecord, 'id' | 'chair_agent_id' | 'chair_unavailable'>>()
  const [participantChoices, setParticipantChoices] = useState<ParticipantChoices>()
  const conversationUpdatedRef = useRef(onConversationUpdated)
  useEffect(() => { conversationUpdatedRef.current = onConversationUpdated }, [onConversationUpdated])
  const onSentRef = useRef(onSent)
  useEffect(() => { onSentRef.current = onSent }, [onSent])
  const beforeContinueRef = useRef(onBeforeContinue)
  useEffect(() => { beforeContinueRef.current = onBeforeContinue }, [onBeforeContinue])
  const inputFileSourcesRef = useRef(inputFileSources ?? [])
  useEffect(() => { inputFileSourcesRef.current = inputFileSources ?? [] }, [inputFileSources])
  useEffect(() => { if (suppliedDetail !== undefined) setDetail(suppliedDetail) }, [suppliedDetail])
  useEffect(() => {
    if (suppliedDetail !== undefined) return
    let active = true
    roomsApi.get(roomId, scope).then(next => { if (active) setDetail(next) }).catch(() => { /* labels degrade to roles */ })
    return () => { active = false }
  }, [roomId, suppliedDetail, scope])

  /**
   * The conversation is confirmed unreadable for this viewer: a read of it
   * was refused (401/403/404). Everything protected that was held leaves —
   * messages, queued messages, Runs and their turns, discussions, the cached
   * page — its streams end, reads in flight are disowned, the poll stops, and
   * the host is told once so it can leave the conversation.
   */
  const refuseConversation = useCallback((error: unknown) => {
    if (conversationRefusedRef.current || scope.signal?.aborted) return
    conversationRefusedRef.current = true
    requestSequence.current += 1
    invalidateConversationPages(conversationId ? { roomId, conversationId } : { roomId })
    pageReplacementRef.current = { pending: false }
    heldPage.current = null
    setOpenedConversation(null)
    setConversationRefused(true)
    held.refuse()
    setDelegatedRuns({})
    setMessagesOwner(null)
    setOlderPageAvailable(false)
    setExhaustedBefore(null)
    setQueued([])
    shownRuns.refuse()
    setLiveChoice(null)
    setLiveDeliveries([])
    setContinuation(null)
    setPicked([])
    setMessagesLoading(false)
    readErrorRef.current?.(error)
  }, [conversationId, held, roomId, scope, shownRuns])

  const loadMessages = useCallback(async (pollSignal?: AbortSignal, openingPage?: ReturnType<typeof roomsApi.messages>) => {
    // Nothing has been said, so there is nothing to read. Returning rather
    // than guarding each caller keeps the polling and stream effects below
    // unaware that a conversation can be absent.
    if (!conversationId || conversationRefusedRef.current) return
    const sequence = ++requestSequence.current, asked = nextOrder()
    const signal = mergeAbortSignals(scope.signal, pollSignal)
    pendingPage.current = { sequence, started: performance.now(), signal }
    const noticeRevision = noticesToRecheck.current
    const ticket = conversationPageTicket()
    const readScope = pollSignal ? { ...scope, signal } : scope
    const before = heldPage.current
    let page: Awaited<ReturnType<typeof roomsApi.messages>>
    try {
      page = await (openingPage ?? roomsApi.messages(roomId, conversationId, { limit: MESSAGE_PAGE_SIZE, offset: 0, knownRevision: before?.revision ?? '' }, readScope))
    } catch (error) {
      // Refused: nothing held of the conversation survives — neither a cached
      // copy nor a page already on screen, however it got there.
      if (!signal?.aborted && isConversationAccessRefusal(error)) refuseConversation(error)
      else if (sequence === requestSequence.current) missRead()
      throw error
    } finally {
      if (pendingPage.current?.sequence === sequence) pendingPage.current = null
    }
    if (signal?.aborted || ticket.epoch !== sessionEpoch() || sequence !== requestSequence.current || conversationRefusedRef.current) return
    refreshFailures.current = 0
    readMissed.current = false
    if (sequence >= refreshOwed.current) refreshOwed.current = 0
    cacheProbeSupersededRef.current = true
    // The server read and judged the page again and would send the one held; what follows applies it like any other.
    if (page.unchanged && before) page = before.page
    else heldPage.current = page.revision ? { revision: page.revision, page } : null
    const window = pageReplacementRef.current
    const latestIds = new Set(page.items.map(message => message.id))
    const replacePage = window.pending || page.items.length < MESSAGE_PAGE_SIZE
      || (window.latestIds !== undefined && !page.items.some(message => window.latestIds?.has(message.id)))
    if (replacePage) {
      pageReplacementRef.current = { pending: false, latestIds }
      setExhaustedBefore(null)
    } else {
      window.latestIds = latestIds
    }
    if (cacheScope) storeConversationPage(cacheScope, { items: page.items, hasOlder: page.items.length === MESSAGE_PAGE_SIZE,
      delegatedRunIds: page.delegated_runs?.map(run => run.id) }, ticket)
    // Only the conversation this instance is reading. A poll issued before the
    // reader switched conversations lands after the switch — this component is
    // keyed by id, so the new instance's sequence guard does not cover the old
    // instance's request, and reporting it would drag the surface back to the
    // conversation the person just left.
    if (page.conversation && page.conversation.id === conversationId) {
      setChairState(page.conversation)
      conversationUpdatedRef.current?.(page.conversation)
    }
    setDelegatedRuns(current => ({ ...replacePage ? {} : current, ...linksOf(page.delegated_runs) }))
    held.accept(page, asked, replacePage)
    setMessagesOwner(conversationId)
    setOlderPageAvailable(page.items.length === MESSAGE_PAGE_SIZE)
    setQueued(page.queued ?? [])
    setMessagesLoading(false)
    const { runs: runRead, discussions: discussionRead } = held.round(page.items, readScope)
    // A latest-page read cannot speak for older notices we still have on screen.
    // Check just those notices by ID, through the same authorized transcript.
    const noticeRead = noticeRevision ? (async () => {
      const overlap = held.messages.findIndex(message => latestIds.has(message.id))
      const olderNotices = !replacePage && overlap > 0 ? held.messages.slice(0, overlap).filter(message => {
        const metadata = message.metadata_json
        if (!isWorkspaceIntegrationNotice(message) || !metadata || !('execution_details' in metadata)) return false
        const outcome = (metadata.execution_details as { outcome?: unknown } | undefined)?.outcome
        return typeof outcome === 'string' && ['failed', 'verification_failed', 'conflict', 'repair_started'].includes(outcome)
      }) : []
      const checkedWindow = pageReplacementRef.current
      const results = await Promise.allSettled(olderNotices.map(async ({ id }) => {
        const result = await roomsApi.messages(roomId, conversationId, { messageId: id, limit: 1 }, readScope)
        return result.items.length ? null : id
      }))
      if (signal?.aborted || sequence !== requestSequence.current || checkedWindow !== pageReplacementRef.current) return
      const refused = results.find((result): result is PromiseRejectedResult =>
        result.status === 'rejected' && isConversationAccessRefusal(result.reason))
      if (refused) {
        refuseConversation(refused.reason)
        return
      }
      if (noticesToRecheck.current === noticeRevision && results.every(result => result.status === 'fulfilled')) noticesToRecheck.current = 0
      const removed = new Set(results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []))
      if (!removed.size) return
      // Reject an older pagination response that could reinsert a removed notice.
      pageReplacementRef.current = { ...checkedWindow }
      held.remove(removed)
    })() : undefined
    if (pollSignal) await Promise.all([discussionRead, runRead, noticeRead])
    else await Promise.all([runRead, noticeRead])
    if (signal?.aborted || sequence !== requestSequence.current) return
    setOpenedConversation(conversationId)
    setBehind(readMissed.current)
    // Turns held from a broken stream or an unsettled read are read again now.
    if (staleTurns.current.size) {
      for (const id of staleTurns.current) fetchedTurns.current.delete(id)
      setTurnReadTick(tick => tick + 1)
      setStreamTick(tick => tick + 1)
    }
    // Whether a turn still belongs on screen is decided in one place, where
    // it is rendered: it stays until its reply is a message of its own.
    // Dropping it here on the Run's status instead would take it away at an
    // earlier and different moment — a failed Run writes no reply at all, so
    // its turn would simply vanish along with the only account of what went
    // wrong, and a succeeded one would blink out until the next poll brought
    // the message back.
  }, [cacheScope, conversationId, held, missRead, refuseConversation, roomId, variant, scope])

  const loadOlderMessages = useCallback(async () => {
    const replacement = pageReplacementRef.current
    if (!hasOlderMessages || !conversationId || conversationRefusedRef.current || replacement.pending
      || olderPageRef.current?.replacement === replacement) return
    const request = { replacement }
    olderPageRef.current = request
    const epoch = sessionEpoch()
    const canRead = () => !scope.signal?.aborted && epoch === sessionEpoch() && !conversationRefusedRef.current
    const isCurrent = () => canRead() && replacement === pageReplacementRef.current
    try {
      const page = await roomsApi.messages(roomId, conversationId, { limit: MESSAGE_PAGE_SIZE, offset: messages.length }, scope)
      if (!isCurrent()) return
      setDelegatedRuns(current => ({ ...linksOf(page.delegated_runs), ...current }))
      held.older(page.items, scope)
      const fullPage = page.items.length === MESSAGE_PAGE_SIZE
      setOlderPageAvailable(fullPage)
      setExhaustedBefore(fullPage ? null : page.items[0]?.id ?? oldestMessageId ?? null)
    } catch (error) {
      if (!canRead()) return
      if (isConversationAccessRefusal(error)) refuseConversation(error)
      else if (isCurrent()) toast.error(errMsg(error))
    } finally {
      if (olderPageRef.current === request) olderPageRef.current = null
    }
  }, [conversationId, hasOlderMessages, held, messages.length, oldestMessageId, refuseConversation, roomId, scope])

  const watchRuns = useCallback((runIds: string[]) => {
    if (conversationRefusedRef.current) return
    for (const runId of uniqueIds(runIds)) {
      const access = shownRuns.access(runId)
      if (streamControllers.current.has(runId) || !access || !held.standing(runId)) continue
      const controller = new AbortController()
      streamControllers.current.set(runId, controller)
      void runsApi.streamTurn(runId, { ...scope,
        signal: mergeAbortSignals(scope.signal, controller.signal),
        onTurn: turn => {
          if (scope.signal?.aborted || controller.signal.aborted || access.aborted) return
          // A fresh snapshot: whatever was held from a broken stream is replaced.
          staleTurns.current.delete(runId)
          setLiveTurns(current => ({ ...current, [runId]: turn }))
          // A blocked turn is still open — it resumes when somebody decides —
          // so the controller stays. Dropping it here would let the watch
          // effect open a second stream for the same Run on its next run, and
          // each one would drop its own controller again.
          if (turn.state === 'working' || turn.state === 'blocked') return
          controller.abort()
          streamControllers.current.delete(runId)
          notifyProjectFolderContentChanged(inputFileSourcesRef.current.map(source => source.projectFolderId))
          void loadMessages().catch(() => undefined)
        },
      }).catch(error => {
        if (controller.signal.aborted || scope.signal?.aborted || access.aborted) return
        // Refused: the turn is no longer this viewer's to read, including one
        // blocked on a decision. That refuses the Run to the whole page, also
        // where the Run itself could still be read: no poll, control or card
        // asks for it or opens the stream again.
        if (isConversationAccessRefusal(error)) {
          shownRuns.refuse([runId])
          return
        }
        // A broken connection is reopened by the next poll; it is not news.
        if (!isTurnStreamInterruption(error)) toast.error(errMsg(error))
        // A stream that dies before the turn settles must not leave a turn on
        // screen saying the Agent is still working with nothing to correct
        // it. What was streamed stays where it is — a dropped connection is
        // no reason to take the work away — but it is marked stale: the next
        // poll streams a live Run again, and a Run that has since settled is
        // read back even though a turn is held for it. Either replaces it.
        staleTurns.current.add(runId)
        fetchedTurns.current.delete(runId)
        setTurnReadTick(tick => tick + 1)
        missRead()
      }).finally(() => {
        controller.abort()
        if (streamControllers.current.get(runId) === controller) streamControllers.current.delete(runId)
      })
    }
  }, [held, loadMessages, missRead, scope, shownRuns])
  /** Follows what a receipt says was started, which is the conversation's until a page read says more. */
  const watchStarted = useCallback((runIds: string[]) => { held.started(runIds); watchRuns(runIds) }, [held, watchRuns])

  const retryRun = useCallback(async (runId: string) => {
    if (!conversationId) throw new Error(t('conversation_ui.surface.unavailable'))
    const retried = await roomsApi.retryMessage(roomId, conversationId, runId, scope)
    if (scope.signal?.aborted || conversationRefusedRef.current) return
    pageReplacementRef.current = { pending: true }
    watchStarted(retried.run_ids)
    await loadMessages()
  }, [conversationId, loadMessages, roomId, watchStarted, scope, t])

  // Subscribe before requesting a Project's first snapshot. The live reader
  // starts it on ready (or after its bounded fallback), then queues changes.
  const initialProject = conversationId && suppliedDetail?.room.project_id
  /** Shows the newest page. True when it was asked for before changes were heard, so that it has to be read again. */
  const openPage = useRef<((version?: ReadVersion) => Promise<boolean>) | null>(null)

  // A new conversation starts from nothing and follows its tail.
  useEffect(() => {
    let cancelled = false
    setContinuation(null)
    setMessagesLoading(true)
    setMessagesOwner(null)
    held.clear()
    setDelegatedRuns({})
    setOlderPageAvailable(false)
    setExhaustedBefore(null)
    setQueued([])
    setLiveChoice(null)
    setLiveDeliveries([])
    shownRuns.reopen()
    withheldTurnsRef.current = new Set()
    setWithheldTurns(withheldTurnsRef.current)
    conversationRefusedRef.current = false
    setConversationRefused(false)
    referencesAttachedRef.current = false
    heldPage.current = null
    setOpenedConversation(null)
    refreshOwed.current = 0
    refreshFailures.current = 0
    lastRefreshStartedAt.current = -Infinity
    cacheProbeSupersededRef.current = false
    pageReplacementRef.current = { pending: false }
    const read = async (version?: ReadVersion) => {
      if (cancelled || scope.signal?.aborted || conversationRefusedRef.current) return false
      const opening = cacheScope && openingHistory?.(cacheScope, version)
      if (cacheScope && conversationId && (opening?.probe || readConversationPage(cacheScope))) {
        // A revisit paints the held latest page only once a fresh read through
        // the same Room/conversation gates has succeeded and still ends at the
        // same newest message. The full page read below starts at the same
        // time and replaces it; whichever lands first, the full page wins.
        const ticket = conversationPageTicket()
        const probeRead = opening?.probe ?? roomsApi.messages(roomId, conversationId, { limit: 1, offset: 0 }, scope)
        probeRead
          .then(probe => {
            if (cancelled || scope.signal?.aborted || cacheProbeSupersededRef.current || conversationRefusedRef.current || !isCurrentConversationPageTicket(ticket)) return
            const cached = readConversationPage(cacheScope)
            if (!cached) return
            if (probe.conversation?.id !== conversationId || messageFingerprint(probe.items.at(-1)) !== cached.newest) {
              invalidateConversationPages({ roomId, conversationId })
              return
            }
            pageReplacementRef.current = { pending: true }
            // Keep navigation, location and read receipts on the complete window. So for every transcript that opens
            // beside its detail, also when the detail answered first and no read was left to hand over.
            // What a delegated Agent said stands in a card, which the page itself brings.
            const delegated = new Set(cached.delegatedRunIds)
            const items = cached.items.filter(message => message.role !== 'assistant' || !message.run_id || !delegated.has(message.run_id))
            const preview = openingHistory && cached.items.length > PREVIEW_MESSAGES
            held.preview(preview ? items.slice(-PREVIEW_MESSAGES) : items)
            if (!preview) setMessagesOwner(conversationId)
            setMessagesLoading(false)
          })
          .catch(error => { if (!cancelled && isConversationAccessRefusal(error)) refuseConversation(error) })
      }
      await loadMessages(undefined, opening?.page)
        .catch(error => {
          if (!cancelled && !scope.signal?.aborted && !isTransientNetworkFailure(error)) {
            toast.error(errMsg(error))
            // A refusal has already been reported, once, when it was confirmed.
            if (!isConversationAccessRefusal(error)) readErrorRef.current?.(error)
          }
        })
        .finally(() => { if (!cancelled) setMessagesLoading(false) })
      return !cancelled && opening?.again === true
    }
    openPage.current = read
    if (!initialProject) void read()
    return () => { cancelled = true; openPage.current = null }
  }, [cacheScope, conversationId, held, initialProject, loadMessages, openingHistory, refuseConversation, roomId, scope, shownRuns])

  // Every committed change of the conversation and its Project is announced
  // while the Project is heard; each one is read here at once.
  const readChanges = async (projectChanged: boolean) => {
    if (projectChanged) setWorkspaceLiveRevision(revision => revision + 1)
    noticesToRecheck.current = requestSequence.current + 1
    // A read issued before a send answers can hide the message just written.
    if (sendingRef.current) { refreshOwed.current = requestSequence.current + 1; return }
    await loadMessages(AbortSignal.timeout(20_000))
  }
  const changesHeard = useConversationLiveRefresh(conversationId, initialProject ?? detail?.room.project_id ?? '', readChanges, Boolean(conversationId) && !conversationRefused,
    initialProject ? async version => { if (await openPage.current?.(version)) await readChanges(false) } : undefined, loadMessages, quotaSpaceId ?? undefined)
  useEffect(() => {
    if (!sending && refreshOwed.current) void loadMessages(AbortSignal.timeout(20_000)).catch(() => undefined)
  }, [sending, loadMessages])

  // The periodic read is then only a check for what no write announces (a
  // Run's wait for a workspace). It carries the refresh, faster while a Run is
  // live, until the conversation has opened, while nothing is heard, and after
  // a read or a turn's stream has failed. Never while a send is in flight.
  const hasRunningRuns = Object.values(runs).some(run => !isTerminalRunStatus(run.status))
  const opened = messagesReady && openedConversation === conversationId
  const refreshIntervalMs = changesHeard && opened && !behind ? HEARD_CHECK_MS : hasRunningRuns ? 2500 : 5000
  // The pace is read when a round begins and is no part of what it reads: a round
  // that brings a Run at work changes it, and must not end itself by that.
  const refreshPace = useRef(refreshIntervalMs)
  useEffect(() => { refreshPace.current = refreshIntervalMs }, [refreshIntervalMs])
  /**
   * One round of the periodic read: the page and all that is read for it, which
   * `usePeriodicRefresh` owns from start to end. A page read somebody else began
   * (the opening, a change, a command) is not a round's to end or repeat.
   */
  const refreshVisibleConversation = useCallback(async (signal: AbortSignal, resumes: boolean) => {
    if (sendingRef.current) {
      // The round ended for this one is made up for once the send has ended.
      if (resumes) refreshOwed.current = requestSequence.current + 1
      return
    }
    const now = performance.now()
    // A timer must not invalidate a healthy but slow opening read. Keep the
    // existing retry window for a genuinely stuck request.
    const pending = pendingPage.current
    if (pending && !pending.signal?.aborted && pending.sequence === requestSequence.current && now - pending.started < 3 * refreshPace.current) return
    // Retries are spaced out, also when the tab is switched again and again;
    // a round that never came to its end was not a try.
    if (!resumes && now - lastRefreshStartedAt.current < refreshPace.current) return
    lastRefreshStartedAt.current = now
    try {
      await loadMessages(signal)
    } catch (error) {
      // A refusal ended this conversation's reads where it was confirmed. A
      // connection that failed or a 5xx is retried quietly, then said once.
      if (signal.aborted || scope.signal?.aborted || document.visibilityState !== 'visible' || !isTurnStreamInterruption(error)) return
      if (++refreshFailures.current === 3) toast.error(t('conversation_ui.surface.refresh_unavailable'))
    }
  }, [loadMessages, scope, t])
  // A refused conversation is not polled: asking again changes nothing.
  usePeriodicRefresh(refreshVisibleConversation, refreshIntervalMs, Boolean(conversationId) && !conversationRefused)

  useEffect(() => {
    // A paused Run is watched too: it is waiting on a person, not finished,
    // and the stream carries the rest of the turn once they decide.
    // A summary-only Run's turn is withheld; asking would only be refused.
    watchRuns(Object.values(runs)
      .filter(run => turnReadable(run) && (!isTerminalRunStatus(run.status) || run.status === 'waiting_for_review'))
      .map(run => run.id))
  }, [runs, watchRuns, streamTick])

  // Runs whose reply is already a message here. Their turn has been said.
  const repliedRunIds = useMemo(() => new Set(messages.flatMap(message =>
    message.role === 'assistant' && message.run_id ? [message.run_id] : [])), [messages])
  const repliedRunIdsRef = useRef(repliedRunIds)
  repliedRunIdsRef.current = repliedRunIds
  // The delegated Agent whose process is read beside the conversation.
  const [openedRun, setOpenedRun] = useState<{ conversationId: string | null; runId: string } | null>(null)
  const openRunId = openedRun && openedRun.conversationId === conversationId && runs[openedRun.runId] ? openedRun.runId : null
  const paneLayout = useDelegatedPaneLayout()
  const paneOpen = openRunId !== null && !conversationRefused
  const paneChangeRef = useRef(onDelegatedPaneChange)
  paneChangeRef.current = onDelegatedPaneChange
  useLayoutEffect(() => {
    if (!paneOpen) return
    paneChangeRef.current?.(true)
    return () => paneChangeRef.current?.(false)
  }, [paneOpen])
  const openRun = useCallback((runId: string) => setOpenedRun({ conversationId, runId }), [conversationId])
  const closePane = () => {
    const closed = openRunId
    setOpenedRun(null)
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-delegated-run="${CSS.escape(closed ?? '')}"]`)?.focus({ preventScroll: true }))
  }
  // A saved reply already says how that work ended; its turn is read once the person opens it.
  const unreadCardTurnsRef = useRef<ReadonlySet<string>>(new Set())

  useEffect(() => {
    // A terminal Run this surface never streamed — it failed, was cancelled
    // or reaped, or the page was simply opened after it finished. Its turn is
    // read once. An Agent reply renders *as* its turn. Do not skip that read.
    // Every reply on a reloaded page would be a plain bubble with its work gone,
    // and a Run that failed after writing its reply would lose both its steps
    // and the fact that it failed.
    const readTurn = (run: Run) => {
      if (!isTerminalRunStatus(run.status) || run.status === 'waiting_for_review' || !turnReadable(run)) return
      // A held turn is current unless it was marked stale, which is the one
      // case in which a Run a turn is held for is read again.
      if ((liveTurnsRef.current[run.id] && !staleTurns.current.has(run.id)) || fetchedTurns.current.has(run.id)) return
      const access = shownRuns.access(run.id)
      if (!access || !held.standing(run.id) || withheldTurnsRef.current.has(run.id) || unreadCardTurnsRef.current.has(run.id)) return
      // Marked while the request is open, so a render mid-flight does not ask
      // again — and released if it fails, so the next poll can. Keeping the
      // mark on failure would turn one blip into permanent silence about a
      // Run whose turn is the only account of what went wrong.
      const reading = new AbortController()
      fetchedTurns.current.set(run.id, reading)
      void untilAborted([scope.signal, access, reading.signal], signal => runsApi.turn(run.id, { ...scope, signal }),
        // Settled on arrival, for the same reason the chat panel settles its
        // history: the reply is written before `chat_completed`, so a turn
        // read back can still say `working` on finished work — and a read is
        // not a stream, so nothing here would ever correct it.
        turn => {
          // Still `working` with no reply on the page: the Run succeeded but
          // its reply is not published yet, and the finalizer can still fail
          // it. Settling it as finished here would be the one answer nothing
          // later corrects, so it stays working and is read again with the
          // next few polls. The mark stays until then, so no render re-asks.
          const reads = unsettledReads.current.get(run.id) ?? 0
          if (turn.state === 'working' && !repliedRunIdsRef.current.has(run.id) && reads < UNSETTLED_TURN_READS) {
            unsettledReads.current.set(run.id, reads + 1)
            staleTurns.current.add(run.id)
            setLiveTurns(current => ({ ...current, [run.id]: turn }))
            missRead()
            return
          }
          staleTurns.current.delete(run.id)
          unsettledReads.current.delete(run.id)
          setLiveTurns(current => {
            const state = readBackTurnState(turn.state, turn.blocked_on)
            return {
              ...current,
              [run.id]: { ...turn, state, blocked_on: state === 'blocked' ? turn.blocked_on : null },
            }
          })
        }, error => {
          fetchedTurns.current.delete(run.id)
          if (!isConversationAccessRefusal(error)) { staleTurns.current.add(run.id); missRead(); return }
          // Refused: this turn is not the viewer's to read, though the Run
          // itself was. Asking again on every render changes nothing, so it
          // is remembered as withheld and whatever was held of it goes. The
          // Run stays, so its place in a delegation group does not move.
          staleTurns.current.delete(run.id)
          unsettledReads.current.delete(run.id)
          withheldTurnsRef.current = new Set([...withheldTurnsRef.current, run.id])
          setWithheldTurns(withheldTurnsRef.current)
          setLiveTurns(current => {
            if (!current[run.id]) return current
            const { [run.id]: _withheld, ...rest } = current
            return rest
          })
        }).catch(() => undefined)
    }
    // Which replies are far above is known once they are there.
    if (!wholeHistory) return
    return observeReplyHistory(scrolling.scrollRef.current, messages, runs, readTurn)
  }, [held, runs, messages, missRead, scope, scrolling.scrollRef, shownRuns, turnReadTick, openRunId, wholeHistory])

  // The continuation status shows until the reply it waits for is visible.
  useEffect(() => {
    if (!continuation?.runIds.length) return
    const visible = messages.some(message =>
      message.role === 'assistant' && messageRunIds(message).some(runId => continuation.runIds.includes(runId)))
    if (visible) setContinuation(null)
  }, [messages, continuation])

  const chair = chairState?.id === conversationId ? chairState : undefined
  const managerAgentId = chair?.chair_unavailable ? undefined : chair?.chair_agent_id ??
    detail?.agent_members.find(member => member.role === 'manager')?.agent_id
  const choices = participantChoices?.sessionId === conversationId && participantChoices?.text === composer.text
    ? participantChoices : undefined
  // Rosters are read again with the Room and its page; one that says the same is the same to every row.
  const members = useSameValue(detail?.agent_members)
  const agents = useSameValue(suppliedAgents)
  const humans = useSameValue(suppliedHumans)
  const participants = useSameValue(participantAgentIds)
  const roomAgents = useMemo(() => members?.map(member => ({
    id: member.agent_id, name: member.agent_name, kind: member.agent_kind, status: member.status,
  })) ?? [], [members])
  const participantIds = useMemo(() => participants && new Set(participants), [participants])
  const participantAgents = useMemo(() => roomAgents.filter(agent => !participantIds || participantIds.has(agent.id)), [participantIds, roomAgents])
  const preferredRecipient = participantAgents.find(agent => agent.id === recipientAgentId && agent.status === 'active')
  const labelAgents = useMemo(() => [...roomAgents, ...agents.filter(agent => !roomAgents.some(item => item.id === agent.id))], [agents, roomAgents])
  // Read at send time only, for naming the Agent an addition went to.
  const labelAgentsRef = useRef(labelAgents)
  labelAgentsRef.current = labelAgents
  const configurableAgentKey = roomAgents
    .filter(agent => agent.status === 'active' && (!participantIds || participantIds.has(agent.id)))
    .map(agent => agent.id)
    .sort()
    .join(':')
  // A Conversation's binding is session-owned: its catalogs are read back
  // for the initialized session, never chosen elsewhere.
  const [settingsVersion, setSettingsVersion] = useState(0)
  const [focusedAgentId, setFocusedAgentId] = useState<string | null>(null)
  const [backendErrors, setBackendErrors] = useState<Record<string, string>>({})
  useEffect(() => {
    const refresh = (event: Event) => {
      const changed = (event as CustomEvent).detail
      if (changed?.sessionId === conversationId && changed?.spaceId === scope.spaceId) setSettingsVersion(current => current + 1)
    }
    window.addEventListener('conversation-settings-saved', refresh)
    return () => window.removeEventListener('conversation-settings-saved', refresh)
  }, [conversationId, scope.spaceId])
  const activeSettingsScope = useRef(scope)
  activeSettingsScope.current = scope
  const settingsScopeKey = `${scope.spaceId ?? ''}:${scope.actionUserId ?? userId ?? ''}:${roomId}:${conversationId ?? 'draft'}:${scope.actionRole ?? ''}:${detail?.viewer_can_write ?? ''}:${readOnly}`
  const activeSettingsScopeKey = useRef(settingsScopeKey)
  activeSettingsScopeKey.current = settingsScopeKey
  const backendCatalogSeqRef = useRef(0)
  const savingSettingsRef = useRef(0)
  savingSettingsRef.current = savingSettings
  useEffect(() => {
    backendCatalogSeqRef.current += 1
    backendCatalogsRef.current = {}
    setBackendErrors({})
    setLoadedBackendCatalogs({})
    setSessionConfig({})
  }, [scope, settingsScopeKey])
  const backendCatalogs = loadedBackendCatalogs
  const backendCatalogsRef = useRef(loadedBackendCatalogs)
  backendCatalogsRef.current = loadedBackendCatalogs
  // Who the next message reaches: the manager when it is handed to them to
  // arrange or names nobody, otherwise the Agents it addresses.
  const composerRoute = useMemo(() => roomMessageRoute(composer, managerAgentId), [composer, managerAgentId])
  const activeDiscussion = Object.values(discussions).find(item =>
    item.session_id === conversationId && item.status === 'active') ?? null
  const joinDiscussionId = activeDiscussion && discussionSendMode === 'join' ? activeDiscussion.id : null
  const recipientPreset = useMemo(() => recipientAgentId
    ? { agentId: recipientAgentId, participant: preferredRecipient?.id === recipientAgentId }
    : null, [recipientAgentId, preferredRecipient?.id])
  // Where this draft goes, as the send will decide it; the recipient line says the same.
  const sendDecision = useMemo(() => roomSendDecision({
    route: composerRoute, text: composer.text, managerAgentId, preset: recipientPreset, joinDiscussionId,
  }), [composerRoute, composer.text, managerAgentId, recipientPreset, joinDiscussionId])
  const preferredRecipientUnavailable = sendDecision.held
  const addressedAgentIds = sendDecision.addressedAgentIds
  const agentName = (agentId: string | undefined) => roomAgents.find(agent => agent.id === agentId)?.name
  const recipientName = agentName(recipientAgentId) ?? t('conversation_ui.surface.addressed_agent_fallback')
  const recipientLine = (() => {
    const names = namesOf(sendDecision.addressedAgentIds)
    const manager = agentName(managerAgentId ?? undefined) ?? t('conversation_ui.surface.addressed_manager_fallback')
    // A joined discussion is said beside who actually receives the message:
    // the server dispatches it as addressed and then makes it part of the discussion.
    if (sendDecision.discussionId) {
      switch (sendDecision.preset) {
        case null: case 'held': return null
        case 'coordination': return t('conversation_ui.surface.addressed_agent_discussion_coordination', { name: recipientName, manager })
        case 'addressed': return t('conversation_ui.surface.addressed_agent_discussion_named', { names })
        case 'bypassed': return sendDecision.named
          ? t('conversation_ui.surface.addressed_agent_discussion_overridden', { name: recipientName, names })
          : t('conversation_ui.surface.addressed_agent_discussion', { name: recipientName, names })
      }
    }
    switch (sendDecision.preset) {
      case null: return null
      case 'held': return t('conversation_ui.surface.addressed_agent_unavailable')
      case 'coordination': return t('conversation_ui.surface.addressed_agent_coordination', { name: recipientName, manager })
      case 'addressed': return sendDecision.addressedAgentIds.length === 1
        ? t('conversation_ui.surface.addressed_agent', { name: recipientName })
        : t('conversation_ui.surface.addressed_agent_named', { names })
      case 'bypassed': return t('conversation_ui.surface.addressed_agent_overridden', { name: recipientName, names })
    }
  })()
  function namesOf(agentIds: string[]): string {
    return agentIds.map(id => agentName(id) ?? t('conversation_ui.surface.addressed_agent_fallback'))
      .join(t('conversation_ui.surface.addressed_agents_separator'))
  }
  const inputCapabilityMessage = useMemo(() => {
    if (!inputParts.some(part => part.kind === 'image')) return null
    const incompatible = addressedAgentIds.flatMap(agentId => {
      const catalog = backendCatalogs[agentId]
      const binding = catalog?.binding ?? catalog?.options.find(option => option.usable !== false)
      const option = catalog?.options.find(candidate => candidate.runtime_profile_id === binding?.runtime_profile_id)
      return option?.prompt_capabilities?.image === false ? [roomAgents.find(agent => agent.id === agentId)?.name ?? agentId] : []
    })
    return incompatible.length > 0
      ? t('conversation_ui.surface.images_unsupported_by', { agents: incompatible.join(', ') })
      : null
  }, [addressedAgentIds, backendCatalogs, inputParts, roomAgents])

  const refreshBackendCatalogs = useCallback(async (signal?: AbortSignal, mode: 'local' | 'live' = 'live') => {
    const agentIds = configurableAgentKey ? configurableAgentKey.split(':') : []
    const requestedAgentIds = conversationId ? agentIds : []
    if (requestedAgentIds.length === 0) return
    const seq = ++backendCatalogSeqRef.current
    const targetConversationId = conversationId
    const targetScope = scope
    const targetScopeKey = settingsScopeKey
    const entries = await Promise.allSettled(requestedAgentIds.map(async agentId => ({
      agentId,
      catalog: await agentsApi.conversationBackends(agentId, { ...scope,
        signal: mergeAbortSignals(scope.signal, signal),
        ...(conversationId ? { sessionId: conversationId } : {}),
        ...(mode === 'local' ? { catalog: 'local' as const } : {}),
      }),
    })))
    if (
      signal?.aborted
      || scope.signal?.aborted
      || backendCatalogSeqRef.current !== seq
      || previousConversationId.current !== targetConversationId
      || activeSettingsScope.current !== targetScope
      || activeSettingsScopeKey.current !== targetScopeKey
      || savingSettingsRef.current > 0
    ) return
    const previousCatalogs = backendCatalogsRef.current
    const nextCatalogs: Record<string, ConversationBackendCatalog> = {}
    const nextErrors: Record<string, string> = {}
    const transientKept = new Set<string>()
    entries.forEach((entry, index) => {
      const agentId = requestedAgentIds[index]!
      if (entry.status === 'fulfilled') {
        nextCatalogs[agentId] = entry.value.catalog
        return
      }
      const previous = previousCatalogs[agentId]
      // Preserve same-scope recoverable catalog and unsaved edits across transient
      // 5xx/network hiccups; definitive refusals (401/403/404/4xx) always clear state.
      if (previous && isTransientCatalogReadFailure(entry.reason)) {
        nextCatalogs[agentId] = previous
        transientKept.add(agentId)
        return
      }
      nextErrors[agentId] = errMsg(entry.reason)
    })
    setBackendErrors(nextErrors)
    backendCatalogsRef.current = nextCatalogs
    setLoadedBackendCatalogs(nextCatalogs)
    setSessionConfig(current => Object.fromEntries(agentIds.map(agentId => {
      if (transientKept.has(agentId)) return [agentId, current[agentId] ?? []]
      const catalog = nextCatalogs[agentId]
      if (!catalog) return [agentId, []]
      const backend = catalog.binding ?? catalog.options.find(option => option.usable !== false)
      const option = catalog.options.find(candidate => candidate.runtime_profile_id === backend?.runtime_profile_id)
      const previous = previousCatalogs[agentId]
      const previousBackend = previous?.binding ?? previous?.options.find(option => option.usable !== false)
      const previousOptions = previous?.options.find(option => option.runtime_profile_id === previousBackend?.runtime_profile_id)?.session_config_options ?? []
      const dirty = Boolean(previous) && current[agentId] !== undefined
        && sessionConfigKey(current[agentId]!) !== sessionConfigKey(mergeSessionConfig(previousOptions, previous?.session_config ?? []))
      return [agentId, mergeSessionConfig(option?.session_config_options ?? [], dirty ? current[agentId]! : catalog.session_config ?? [])]
    })))
  }, [configurableAgentKey, conversationId, scope, settingsScopeKey])

  useEffect(() => {
    const agentIds = configurableAgentKey ? configurableAgentKey.split(':') : []
    // A draft has no session boundary yet. The backend catalog endpoint
    // authorizes a Project Agent through that Conversation's Room membership,
    // so asking for a catalog before the draft exists is indistinguishable
    // from asking for an unknown Agent and correctly returns 404. Preflight
    // owns draft backend choices; this surface only needs catalogs after the
    // server has created the Conversation.
    const requestedAgentIds = conversationId ? agentIds : []
    if (requestedAgentIds.length === 0) {
      backendCatalogSeqRef.current += 1
      setLoadedBackendCatalogs({})
      setBackendErrors({})
      setSessionConfig({})
      return
    }
    const controller = new AbortController()
    void refreshBackendCatalogs(controller.signal, settingsDraft.open ? 'live' : 'local').catch(error => {
      if (!controller.signal.aborted) toast.error(errMsg(error))
    })
    return () => controller.abort()
  }, [configurableAgentKey, conversationId, executionReady, scope, settingsVersion, settingsDraft.open, detail?.viewer_can_write, readOnly, refreshBackendCatalogs])

  const needsModelListRecovery = Boolean(
    conversationId
    && participantAgents.some(agent => {
      const catalog = backendCatalogs[agent.id]
      if (!catalog || backendErrors[agent.id]) return false
      const backend = catalog.binding ?? catalog.options.find(option => option.usable !== false)
      const option = catalog.options.find(candidate => candidate.runtime_profile_id === backend?.runtime_profile_id)
      if (!option || option.usable === false) return false
      const bound = Boolean(option.model_name) || option.model_sources?.current === 'service'
      return !bound && isModelListTemporarilyUnavailable(option.session_config_options ?? [], { boundService: bound, runtimeKey: option.runtime_key })
    }),
  )
  const modelListRecovery = useBoundedModelListRecovery({
    active: settingsDraft.open && Boolean(conversationId) && savingSettings === 0,
    needsRecovery: needsModelListRecovery,
    identity: `${settingsScopeKey}:${configurableAgentKey}`,
    retry: (signal) => refreshBackendCatalogs(signal, 'live'),
  })

  const configuredBackendsFor = useCallback((recipientAgentIds: string[]): ConversationBackendSelection[] => {
    return recipientAgentIds.flatMap(agentId => {
      const catalog = backendCatalogs[agentId]
      const bound = catalog?.binding ?? catalog?.options.find(option => option.usable !== false)
      if (!bound) return []
      const backend = { agent_id: agentId, runtime_profile_id: bound.runtime_profile_id }
      return [backend]
    })
  }, [backendCatalogs, sessionConfig])

  const recoverVoiceTranscript = useCallback((transcript?: string) => {
    if (!transcript) return
    setPastedText(withPastedText(draftRef.current.pastedText, transcript))
    persistDraft()
  }, [draftRef, persistDraft, setPastedText])

  const sendMessage = useCallback(async (confirmDisclosure?: string[], liveTarget: RoomLiveTarget | null = 'auto', chosen?: RoomLiveInputCandidate, transcript = '') => {
    const appendedText = withPastedText(pastedText, transcript)
    const text = withPastedText(composer.text, appendedText)
    if (!conversationId || sendingRef.current || savingSettings > 0 || !executionReady) return
    // A Run the person chose is only ever the target of this exact text-only draft. If the draft now
    // carries what a running turn cannot take, the choice is refused, never turned into an ordinary send.
    const explicitTarget = typeof liveTarget === 'object' && liveTarget !== null
    if (explicitTarget && (inputParts.length > 0 || implicitInputResource || references?.length || focusRefs?.length
      || joinDiscussionId)) {
      setLiveChoice({ candidates: [], unavailable: true, transcript })
      return
    }
    if (!settingsDraft.beforeSend()) { recoverVoiceTranscript(transcript); return }
    // The decision the recipient line shows, with this send's appended text.
    const decision = roomSendDecision({
      route: composerRoute, text: composer.text, appendedText, hasInput: inputParts.length > 0 || !!implicitInputResource,
      managerAgentId, preset: recipientPreset, joinDiscussionId,
    })
    if (decision.held) return
    const routingMode = decision.routing_mode
    const segments = decision.segments
    const recipientAgentIds = decision.recipientAgentIds
    const submittedDraft = draftRef.current
    const submissionEpoch = sessionEpoch()
    let submission: ReturnType<typeof beginSubmission> | undefined
    let accepted = false
    sendingRef.current = true
    setSendPhase('posting')
    const activity = reportActivity({ kind: 'sending', spaceId: quotaSpaceId, sessionId: conversationId })
    void scrolling.scrollToBottom()
    try {
      const pending = beginSubmission(submittedDraft, inputParts)
      submission = pending
      const command = !appendedText.trim() && !draftNotTypedRef.current && !inputParts.length && !implicitInputResource
        && !references?.length && !focusRefs?.length && !joinDiscussionId && !explicitTarget && !recipientPreset
        ? participantInstruction(composer.text) : null
      if (command && detail?.agent_members.some(member => member.agent_name === command.name)) {
        if (!detail?.viewer_can_write || scope.actionRole === 'worker' || scope.actionRole === 'viewer') {
          throw new Error(t('conversation_ui.participants.unavailable'))
        }
        const preview = await sessionsApi.executionContext(conversationId, scope)
        if (scope.signal?.aborted || submissionEpoch !== sessionEpoch() || draftRef.current !== submittedDraft) return
        const plan = prepareParticipantInstruction(command, detail.agent_members, preview, choices?.selected)
        if (!plan) throw new Error(t('conversation_ui.participants.unavailable'))
        if ('choices' in plan) {
          setParticipantChoices({ sessionId: conversationId, text: composer.text, choices: plan.choices })
          return
        }
        const updated = await sessionsApi.initializeExecution(conversationId, plan.request, scope)
        if (scope.signal?.aborted || submissionEpoch !== sessionEpoch()) return
        if (pending.accept()) {
          setRestoredDraft(null)
          setResetToken(value => value + 1)
        }
        setParticipantChoices(undefined)
        window.dispatchEvent(new CustomEvent('conversation-settings-saved', { detail: { sessionId: updated.session_id, spaceId: scope.spaceId } }))
        toast.success(t('conversation_ui.participants.updated'))
        await loadMessages()
        return
      }
      let effectiveInputParts = inputParts.filter(part => !implicitInputResource || !sameCurrentFilePart(part, implicitInputResource))
      if (implicitInputResource) {
        const resource = await implicitInputResource.flushForSend()
        if (scope.signal?.aborted) return
        if (!resource) throw new Error(t('conversation_ui.surface.current_file_gone'))
        effectiveInputParts = [...effectiveInputParts, resource]
      }
      if (!text && effectiveInputParts.length === 0) return
      // Preflight opens the draft explicitly, so attach held references
      // immediately before the first addressed send and keep them idempotent
      // across retries.
      if (references?.length && !referencesAttachedRef.current) {
        await roomsApi.attachReferences(roomId, conversationId, {
          references,
          ...(confirmDisclosure ? { confirm_disclosure: confirmDisclosure } : {}),
        }, scope)
        if (scope.signal?.aborted) return
        referencesAttachedRef.current = true
      }
      const request = {
        content: text,
        // How the text was entered, as this composer knows it: typed into the editor alone, or anything else — pasted
        // text, a text file or a voice transcript appended, a paste, drop or dictation into the editor, a restored
        // draft, an undo or redo (`draftNotTypedRef`). The server records it with the message as a description only:
        // it admits or refuses nothing.
        ...(text ? { text_origin: appendedText.trim() || draftNotTypedRef.current ? 'appended' as const : 'typed' as const } : {}),
        ...(decision.discussionId ? { discussion_id: decision.discussionId } : {}),
        ...(effectiveInputParts.length > 0 ? { input_parts: effectiveInputParts } : {}),
        routing_mode: routingMode,
        // Mentions route in both places a conversation is read. Do not omit
        // `recipient_segments` here: an `@Agent` then chooses backends and
        // addresses nobody.
        ...(routingMode === 'direct' && segments.length > 0
          ? { recipient_segments: segments }
          : variant === 'full' ? { recipient_segments: null } : {}),
        // A mention inside a sentence hands the message to the manager and
        // names who should do the work.
        ...(routingMode === 'agent_coordination' && decision.coordination_target_agent_ids.length > 0
          ? { coordination_target_agent_ids: decision.coordination_target_agent_ids }
          : {}),
        backends: configuredBackendsFor(recipientAgentIds),
        ...(focusRefs ? { focus_refs: focusRefs } : {}),
        // A turn already running does not refuse this: the message waits for
        // it and is sent when it ends. Attachments are claimed at send, so a
        // message with any is sent now or refused.
        ...(effectiveInputParts.length === 0 ? { queue: true } : {}),
      }
      // Text the route's one active Run can take goes into it; the server decides and refuses to guess.
      // Anything a running turn cannot carry keeps its ordinary meaning.
      const live = liveTarget && effectiveInputParts.length === 0 && !references?.length && !focusRefs?.length
        && !decision.discussionId ? liveTarget : null
      const body = { ...request, ...(live ? { live_target: live } : {}) }
      const fingerprint = JSON.stringify([scope.spaceId, roomId, conversationId, body])
      const idempotencyKey = sendKeyRef.current?.fingerprint === fingerprint ? sendKeyRef.current.key : crypto.randomUUID()
      sendKeyRef.current = { fingerprint, key: idempotencyKey }
      const promotedDestination = newDraftDestination
      const promotedDraft = draftPromotedTo.current === conversationId ? readConversationDraft(promotedDestination) : null
      const onAccepted = (receipt: { runIds: string[] }) => {
        if (accepted) return
        accepted = true
        // The receipt is the authority for what was sent and started. The row hint and the
        // turn watch rest on it now, so a failed reread below leaves neither looking idle.
        activity.confirm({ runIds: receipt.runIds })
        if (receipt.runIds.length && !scope.signal?.aborted) watchStarted(receipt.runIds)
        if (!scope.signal?.aborted) setSendPhase('reading')
        sendKeyRef.current = null
        if (pending.accept()) {
          setRestoredDraft(null)
          setResetToken(value => value + 1)
        }
        if (promotedDraft && submissionEpoch === sessionEpoch()) {
          const stored = readConversationDraft(promotedDestination)
          if (stored?.edit_id === promotedDraft.edit_id && stored?.saved_at === promotedDraft.saved_at) {
            clearConversationDraft(promotedDestination)
          }
        }
        if (draftPromotedTo.current === conversationId) draftPromotedTo.current = null
      }
      const dispatched = await roomsApi.sendMessage(roomId, conversationId, body, { ...scope, idempotencyKey, onAccepted })
      onAccepted({ runIds: 'live' in dispatched ? [dispatched.live.run_id] : 'run_ids' in dispatched ? dispatched.run_ids : [] })
      if (scope.signal?.aborted) return
      setLiveChoice(null)
      // An in-flight read can still describe the list before this receipt.
      requestSequence.current += 1
      cacheProbeSupersededRef.current = true
      if ('live' in dispatched) {
        watchStarted([dispatched.live.run_id])
        held.add(dispatched.message)
        const agentId = chosen?.agent_id ?? recipientAgentIds[0]
        const agentName = chosen?.agent_name
          ?? detail?.agent_members.find(member => member.agent_id === agentId)?.agent_name
          ?? labelAgentsRef.current.find(agent => agent.id === agentId)?.name ?? null
        setLiveDeliveries(current => [...current.filter(item => item.message_id !== dispatched.live.message_id), {
          ...dispatched.live, agent_name: agentName, excerpt: liveExcerpt(text),
          request: { ...request, input_parts: undefined }, recipient_agent_ids: recipientAgentIds,
        }])
      } else if ('queued' in dispatched) {
        const queued = dispatched.queued
        if (queued) setQueued(current => [...current.filter(item => item.id !== queued.id), queued])
        else void loadMessages().catch(() => undefined)
      } else {
        watchStarted(dispatched.run_ids)
        held.add(dispatched.message)
      }
      if ('conversation' in dispatched && dispatched.conversation?.id === conversationId) {
        conversationUpdatedRef.current?.(dispatched.conversation)
      }
      onSentRef.current?.()
    } catch (error) {
      if (scope.signal?.aborted) return
      if (accepted) {
        // Sent, then the reread failed: that is a reading problem, not a failed send. The draft
        // is already cleared and its key spent, so nothing invites sending it again; the
        // conversation is reread on its own and the confirmed hint stays.
        toast.warning(t('conversation_ui.surface.sent_reread_failed'))
        void loadMessages().catch(() => undefined)
        onSentRef.current?.()
        return
      }
      // A refusal the server answered settles this attempt: nothing was recorded, so the next is new.
      if (roomSendWasRefused(error)) sendKeyRef.current = null
      // The one refusal the person can answer. Held rather than reported: the
      // dialog names who would gain access and re-sends with their ids, and
      // the composer keeps what was typed so nothing is lost either way.
      if (error instanceof ApiRequestError && error.code === 'reference_disclosure_confirmation_required') {
        setDisclosure({ ...disclosureRequestFrom(error), transcript })
        return
      }
      // Several active Runs could take it, or the chosen one no longer can, and nothing was recorded or
      // sent: the draft stays while the person chooses again or sends it as a new message.
      if (error instanceof ApiRequestError && (error.code === ROOM_LIVE_INPUT_CHOICE_REQUIRED || error.code === ROOM_LIVE_INPUT_TARGET_UNAVAILABLE)) {
        const candidates = Array.isArray(error.payload?.candidates) ? error.payload.candidates as RoomLiveInputCandidate[] : []
        const unavailable = error.code === ROOM_LIVE_INPUT_TARGET_UNAVAILABLE
        setLiveChoice(candidates.length > 0 || unavailable ? { candidates, unavailable, transcript } : null)
        if (candidates.length === 0 && !unavailable) { recoverVoiceTranscript(transcript); toast.error(errMsg(error)) }
        return
      }
      // A pick the server will never accept — a thread with no summary yet,
      // or a source that has gone. On the codes only: the send 404s for a
      // missing *Room* too, and dropping the pick for that would throw away
      // good content because the destination was wrong. Dropped rather than
      // left for the person to clear: these two codes are unrecoverable, so
      // every further attempt would fail identically, and saying so with the
      // pick already gone is what lets the next send actually go.
      if (error instanceof ApiRequestError
        && (error.code === 'reference_summary_unavailable' || error.code === 'reference_source_unavailable')
        && (references?.length ?? 0) > 0) {
        onReferencesRejected?.()
        recoverVoiceTranscript(transcript)
        toast.error(t('conversation_ui.surface.picks_dropped', { error: errMsg(error) }))
        return
      }
      recoverVoiceTranscript(transcript)
      toast.error(errMsg(error))
    } finally {
      activity.end()
      submission?.finish()
      sendingRef.current = false
      setSendPhase('idle')
    }
  }, [choices, detail?.viewer_can_write, reportActivity, quotaSpaceId, activeDiscussion, beginSubmission, composer, composerRoute, configuredBackendsFor, conversationId, newDraftDestination, draftPromotedTo, discussionSendMode, executionReady, focusRefs, implicitInputResource, inputParts, pastedText, draftRef, loadMessages, managerAgentId, recipientPreset, joinDiscussionId, onReferencesRejected, references, detail?.agent_members, roomId, variant, watchStarted, scope, savingSettings, recoverVoiceTranscript, scrolling, settingsDraft, t])

  // A changed draft is a different send: a pending choice no longer applies to it. Everything that
  // decides whether and where the text could go counts — its words, route, attachments, references,
  // focus and discussion — so a stale choice can never be applied to a different message.
  const liveChoiceKey = JSON.stringify([
    composer.text.trim(), pastedText, composerRoute, inputParts.length, Boolean(implicitInputResource),
    references?.length ?? 0, focusRefs ?? null, activeDiscussion?.id ?? null, discussionSendMode,
  ])
  useEffect(() => { setLiveChoice(null) }, [liveChoiceKey])

  const updateLiveDelivery = useCallback((messageId: string, state: RoomLiveDelivery['state']) => {
    setLiveDeliveries(current => current.map(item => item.message_id === messageId ? { ...item, state } : item))
  }, [])
  const dismissLiveDelivery = useCallback((messageId: string) => {
    setLiveDeliveries(current => current.filter(item => item.message_id !== messageId))
  }, [])
  // Only a definitely undelivered addition is offered again, and only as the person's own new message.
  // It is a send like any other: one at a time, only when the conversation can send, with the
  // conversation's current backends, and with one key per addition so a lost result is not sent twice.
  const resendLiveDelivery = useCallback(async (messageId: string) => {
    const entry = liveDeliveries.find(item => item.message_id === messageId)
    if (!entry || entry.state !== 'not_injected' || !conversationId) return
    if (sendingRef.current || savingSettings > 0 || !executionReady || !settingsDraft.beforeSend()) return
    sendingRef.current = true
    setSendPhase('posting')
    const activity = reportActivity({ kind: 'sending', spaceId: quotaSpaceId, sessionId: conversationId })
    const attempt = entry.resendAttempt ?? {
      key: crypto.randomUUID(),
      body: { ...entry.request, backends: configuredBackendsFor(entry.recipient_agent_ids) },
    }
    setLiveDeliveries(current => current.map(item => item.message_id === messageId ? { ...item, resendAttempt: attempt } : item))
    let accepted = false
    // As for a first send: the acceptance receipt confirms the hint and starts the watch.
    const onAccepted = ({ runIds }: { runIds: string[] }) => {
      if (accepted) return
      accepted = true
      activity.confirm({ runIds })
      if (runIds.length && !scope.signal?.aborted) watchStarted(runIds)
    }
    try {
      const dispatched = await roomsApi.sendMessage(roomId, conversationId, attempt.body, { ...scope, idempotencyKey: attempt.key, onAccepted })
      onAccepted({ runIds: 'live' in dispatched ? [dispatched.live.run_id] : 'run_ids' in dispatched ? dispatched.run_ids : [] })
      if (scope.signal?.aborted) return
      if (!('live' in dispatched)) {
        requestSequence.current += 1
        cacheProbeSupersededRef.current = true
      }
      if ('queued' in dispatched) {
        const queued = dispatched.queued
        if (queued) setQueued(current => [...current.filter(item => item.id !== queued.id), queued])
        else void loadMessages().catch(() => undefined)
      } else if (!('live' in dispatched)) {
        watchStarted(dispatched.run_ids)
        held.add(dispatched.message)
        if (dispatched.conversation?.id === conversationId) conversationUpdatedRef.current?.(dispatched.conversation)
      }
      onSentRef.current?.()
      void scrolling.scrollToBottom()
      dismissLiveDelivery(messageId)
    } catch (error) {
      if (accepted) {
        // Sent; only the reread failed. The delivery is no longer offered for resending.
        if (scope.signal?.aborted) return
        dismissLiveDelivery(messageId)
        toast.warning(t('conversation_ui.surface.sent_reread_failed'))
        void loadMessages().catch(() => undefined)
        return
      }
      if (roomSendWasRefused(error)) {
        setLiveDeliveries(current => current.map(item => item.message_id === messageId ? { ...item, resendAttempt: undefined } : item))
      }
      toast.error(errMsg(error))
    } finally {
      activity.end()
      sendingRef.current = false
      setSendPhase('idle')
    }
  }, [reportActivity, quotaSpaceId, configuredBackendsFor, conversationId, dismissLiveDelivery, executionReady, liveDeliveries, loadMessages, roomId, savingSettings, scope, scrolling, settingsDraft, watchStarted, t])

  // A decision made here continues the conversation here.
  const continueAfterDecision = useCallback(async (preview: ChatActionPreview, action: ActionDecision) => {
    if (!preview.proposal_id) throw new Error(t('conversation_ui.surface.proposal_gone'))
    if (sendingRef.current) throw new Error(t('conversation_ui.surface.wait_reply'))
    sendingRef.current = true
    setSendPhase('posting')
    void scrollToBottom()
    setContinuation({ proposalId: preview.proposal_id, action, phase: 'submitting', runIds: [] })
    const activity = reportActivity({ kind: 'approving', spaceId: quotaSpaceId, sessionId: conversationId })
    try {
      if (action === 'accept') await beforeContinueRef.current?.(action)
      if (scope.signal?.aborted) return
      if (!conversationId) throw new Error(t('conversation_ui.surface.unavailable'))
      const receipt = await roomsApi.continueAfterProposal(roomId, conversationId, {
        proposal_id: preview.proposal_id,
        backends: configuredBackendsFor(managerAgentId ? [managerAgentId] : []),
      }, scope)
      // A Proposal decision has no Run reason to converge on; the continuation's Runs are the result.
      activity.confirm({ runIds: receipt.run_ids })
      if (scope.signal?.aborted) return
      setContinuation(current => current && current.proposalId === preview.proposal_id
        ? { ...current, phase: 'running', runIds: receipt.run_ids }
        : current)
      watchStarted(receipt.run_ids)
    } catch (error) {
      setContinuation(current => current && current.proposalId === preview.proposal_id
        ? { ...current, phase: 'failed', error: errMsg(error) }
        : current)
      throw error
    } finally {
      activity.end()
      sendingRef.current = false
      setSendPhase('idle')
    }
  }, [reportActivity, quotaSpaceId, configuredBackendsFor, conversationId, managerAgentId, roomId, scrollToBottom, watchStarted, scope, t])

  // What the lines beside the transcript are read again for: a newer message, a Run that settled here, a discussion
  // that moved. History read when the conversation opens or an older page loads is none of these.
  const newestMessageId = messages.at(-1)?.id
  const settledRuns = useChangesSeen(useMemo(() => Object.fromEntries(Object.values(runs).map(run => [run.id, isTerminalRunStatus(run.status)])), [runs]))
  const movedDiscussions = useChangesSeen(useMemo(() => Object.fromEntries(Object.values(discussions).map(item => [item.id, item.updated_at])), [discussions]))
  /**
   * The Space's subscription lines, this conversation's logins, and what is
   * held (`modules/rooms.md`, "Subscription quota gate"). A cache read on the
   * server, re-read as the transcript grows or a Run settles (a finished Run
   * folds its live reading into the cache), when a discussion's record
   * changes (a hold starting or lifting bumps it), and periodically while
   * the page is visible. Not for a conversation refused to this viewer: its
   * line goes with the rest of it, and nothing is read for it again.
   */
  const { quota, adopt: adoptQuota, refresh: refreshQuota } = useConversationQuota(roomId, messagesReady ? conversationId : null, scope, { userId, spaceId: quotaSpaceId }, [newestMessageId, movedDiscussions, settledRuns])

  // "Continue anyway": the held turns are admitted now; their Runs arrive on
  // the next read, and each discussion's header re-reads its hold.
  const continuePastQuota = useCallback(async () => {
    if (!conversationId) throw new Error(t('conversation_ui.surface.unavailable'))
    adoptQuota(await roomsApi.continuePastQuota(roomId, conversationId, scope))
    held.discussions.changed()
    await loadMessages()
  }, [adoptQuota, conversationId, loadMessages, roomId, scope, held, t])

  const refreshDiscussionAfterCommand = useCallback(async (discussionId: string, spaceId: string) => {
    if (!conversationId || scope.signal?.aborted) return
    const current = () => !scope.signal?.aborted && !conversationRefusedRef.current
    let refreshFailed = false
    // What is read of it from here on counts, and nothing asked for before.
    held.discussions.changed(discussionId)
    try {
      await held.discussions.read(discussionId, { ...scope, spaceId })
    } catch {
      refreshFailed = true
    }
    if (!current()) return
    try {
      await loadMessages()
    } catch {
      refreshFailed = true
    }
    if (refreshFailed && current()) toast.warning(t('conversation_ui.discussion.command_refresh_failed'))
  }, [conversationId, loadMessages, scope, held, t])

  const stopDiscussion = useCallback(async (discussionId: string) => {
    if (!conversationId) throw new Error(t('conversation_ui.surface.unavailable'))
    const receipt = await roomsApi.stopDiscussion(roomId, conversationId, discussionId, scope)
    await refreshDiscussionAfterCommand(receipt.discussion_id, receipt.space_id)
  }, [conversationId, refreshDiscussionAfterCommand, roomId, scope, t])

  // Extending re-posts the held mentions as the next wave; their Runs arrive
  // on the messages the next read brings back.
  const extendDiscussion = useCallback(async (discussionId: string, rounds: number) => {
    if (!conversationId) throw new Error(t('conversation_ui.surface.unavailable'))
    const receipt = await roomsApi.extendDiscussion(roomId, conversationId, discussionId, { rounds }, scope)
    await refreshDiscussionAfterCommand(receipt.discussion_id, receipt.space_id)
  }, [conversationId, refreshDiscussionAfterCommand, roomId, scope, t])

  // Opening a discussion posts its topic as the person's message, so it lands
  // the way a send does.
  const openDiscussion = useCallback(async (request: OpenRoomDiscussionRequest) => {
    if (!conversationId) throw new Error(t('conversation_ui.surface.unavailable'))
    if (sendingRef.current) throw new Error(t('conversation_ui.surface.wait_send'))
    sendingRef.current = true
    setSendPhase('posting')
    const activity = reportActivity({ kind: 'sending', spaceId: quotaSpaceId, sessionId: conversationId })
    void scrolling.scrollToBottom()
    try {
      const opened = await roomsApi.openDiscussion(roomId, conversationId, request, scope)
      activity.confirm({ runIds: opened.run_ids })
      if (scope.signal?.aborted) return
      requestSequence.current += 1
      cacheProbeSupersededRef.current = true
      held.discussions.keep(opened.discussion)
      // The person opened it just now, so their next message joins it; the
      // recipient line says so while a chosen recipient is kept.
      setDiscussionSendMode('join')
      watchStarted(opened.run_ids)
      held.add(opened.message)
      if (opened.conversation?.id === conversationId) conversationUpdatedRef.current?.(opened.conversation)
      onSentRef.current?.()
      setDiscussionDialogOpen(false)
    } finally {
      activity.end()
      sendingRef.current = false
      setSendPhase('idle')
    }
  }, [reportActivity, quotaSpaceId, conversationId, roomId, held, watchStarted, scope])

  /** The pick, in the shape the server takes. Always from *this* conversation. */
  const picksFromSelection = useCallback((): ThreadReferencePick[] => (
    conversationId && picked.length > 0
      ? [{ kind: 'messages', id: conversationId, item_ids: picked }]
      : []
  ), [conversationId, picked])

  const attachPickTo = useCallback(async (sessionId: string, confirmDisclosure?: string[]) => {
    const references = picksFromSelection()
    if (references.length === 0 || pickingRef.current) return
    // A ref, not the state flag: two clicks in one tick both read the old
    // state and both attach. Sends guard this way for the same reason.
    pickingRef.current = true
    setPicking(true)
    try {
      await roomsApi.attachReferences(roomId, sessionId, {
        references,
        ...(confirmDisclosure ? { confirm_disclosure: confirmDisclosure } : {}),
      }, scope)
      setPicked([])
      toast.success(t('conversation_ui.surface.attached'))
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === 'reference_disclosure_confirmation_required') {
        // Held with the destination, because confirming re-sends to that same
        // thread — a dialog that forgot it would attach somewhere else.
        setDisclosure({ ...disclosureRequestFrom(error), attachTo: sessionId })
        return
      }
      toast.error(errMsg(error))
    } finally {
      pickingRef.current = false
      setPicking(false)
    }
  }, [picksFromSelection, roomId, scope])

  /**
   * Whether messages may be picked at all.
   *
   * Needs an existing conversation — a reference names the one its messages
   * came from — and somewhere for a pick to go. Without the second test a
   * surface that supplies neither destination still shows checkboxes and a
   * button that silently does nothing.
   */
  const canPick = !readOnly && Boolean(conversationId) && (
    Boolean(onUseInNewThread) || (siblingConversations?.length ?? 0) > 1
  )

  const compact = variant === 'panel'
  const { presented: presentedChangeSetIds, report: reportPresented } = usePresentedChanges()
  const latestReminder = useMemo(() => messages.filter(isCollaborationReminder).pop(), [messages])
  const collaborationReminder = messagesReady ? latestReminder : undefined
  const reminderDismissalKey = `rainver:collaboration-reminder:${JSON.stringify([userId, quotaSpaceId, roomId, conversationId])}`
  const busyChanges = useBusyChangeSets(runs)
  const pendingConversation = detail?.room.project_id && opened ? conversationId ?? null : null
  const pendingWork = useConversationPendingWork(pendingConversation,
    `${newestMessageId}:${settledRuns}:${workspaceLiveRevision}`, presentedChangeSetIds, busyChanges)
  // A turn regaining ownership must confirm the batch after the handoff,
  // just as it does after a later Run releases the batch.
  const mergeHolds = useMergeHolds(useMemo(() => new Set([...busyChanges, ...(pendingWork.sessionMerges ?? [])]), [busyChanges, pendingWork.sessionMerges]))
  const workspace = useMemo(() => ({ mergeHolds, liveRevision: workspaceLiveRevision }), [mergeHolds, workspaceLiveRevision])

  // Numbered when a Run is read, not with every streamed frame.
  const clones = useMemo(() => cloneNumbers({ ...delegatedRuns, ...runs }), [delegatedRuns, runs])
  // Typing changes none of what the transcript is read from, and a streamed
  // frame changes one turn: the first reads nothing again, the second draws
  // only the rows it changed.
  const transcript = useMemo(() => readTranscript({
    messages, runs, delegatedRuns, turns: liveTurns, discussions, discussionDetails, discussionWaves, refusedRuns, withheldTurns,
    sessionMerges: pendingWork.sessionMerges, agents: labelAgents, clones, managerAgentId, viewerUserId: userId, t,
    loading: messagesLoading, openRunId, deliveries: readOnly ? undefined : liveDeliveries,
  }), [messages, runs, delegatedRuns, liveTurns, discussions, discussionDetails, discussionWaves, refusedRuns, withheldTurns, pendingWork.sessionMerges, labelAgents, clones, managerAgentId, userId, t,
    messagesLoading, openRunId, readOnly, liveDeliveries])
  unreadCardTurnsRef.current = transcript.unreadCardTurns
  const pickedIds = useMemo(() => new Set(picked), [picked])
  const pick = useCallback((messageId: string, next: boolean) => setPicked(current => next
    ? [...current, messageId]
    : current.filter(id => id !== messageId)), [])
  const clock = useLocalClock()
  const canExtend = !readOnly && Boolean(detail?.viewer_can_write)
  const frame = useMemo<TranscriptFrame>(() => ({
    sessionId: conversationId,
    spaceId: quotaSpaceId ?? undefined,
    projectId: detail?.room.project_id ?? null,
    compact,
    viewerUserId: userId ?? null,
    agents: labelAgents,
    humans,
    clock,
    warnPct: quota?.warn_pct,
    canPick,
    onPick: pick,
    onRetry: readOnly ? undefined : retryRun,
    onActionDecision: readOnly ? undefined : continueAfterDecision,
    onStopDiscussion: readOnly ? undefined : stopDiscussion,
    onExtendDiscussion: canExtend ? extendDiscussion : undefined,
    onContinueAnyway: canExtend ? continuePastQuota : undefined,
    onSummaryPresented: reportPresented,
    onOpenRun: openRun,
  }), [openRun, conversationId, quotaSpaceId, detail?.room.project_id, compact, userId, labelAgents, humans, clock, quota?.warn_pct, canPick, pick, readOnly,
    retryRun, continueAfterDecision, stopDiscussion, canExtend, extendDiscussion, continuePastQuota, reportPresented])
  const agentNameForRun = useCallback((runId: string) => runAgentName(runId, { runs, agents: labelAgents, clones, t }), [labelAgents, runs, clones, t])

  const settingsLocked = scope.actionRole === 'worker' || scope.actionRole === 'viewer' || sending
  const executionActive = Object.values(runs).some(run => run.status === 'running')
  const quotaSettingsAgent = participantAgents.find(agent => backendCatalogs[agent.id] && !backendErrors[agent.id])
  const quotaAutoContinue = conversationId && quotaSettingsAgent && !readOnly && detail?.viewer_can_write
    && scope.actionRole !== 'worker' && scope.actionRole !== 'viewer' ? {
      sessionId: conversationId,
      enabled: backendCatalogs[quotaSettingsAgent.id]?.allow_quota_auto_continue ?? false,
      onSave: async (enabled: boolean) => {
        await agentsApi.saveConversationQuotaAutoContinue(quotaSettingsAgent.id, conversationId, enabled, scope)
        if (scope.signal?.aborted || activeSettingsScope.current !== scope || previousConversationId.current !== conversationId) return
        setLoadedBackendCatalogs(current => Object.fromEntries(Object.entries(current).map(([id, catalog]) =>
          [id, { ...catalog, allow_quota_auto_continue: enabled }])))
      },
    } : undefined
  // Another account may list other models, so the settings read theirs again.
  const accountsSaved = () => { refreshQuota(); setSettingsVersion(current => current + 1) }
  const changeSettingsOpen = (open: boolean) => { if (!open) setFocusedAgentId(null); settingsDraft.onOpenChange(open) }
  const agentConfigurations = settingsDraft.configure(participantAgents.map(agent => {
    const catalog = backendCatalogs[agent.id]
    const backend = catalog?.binding ?? catalog?.options.find(option => option.usable !== false)
    const option = catalog?.options.find(candidate => candidate.runtime_profile_id === backend?.runtime_profile_id)
    const accounts = quota?.agent_accounts?.find(entry => entry.agent_id === agent.id)
    const writable = conversationId && !readOnly && detail?.viewer_can_write && scope.actionRole !== 'worker' && scope.actionRole !== 'viewer'
    // What the change leaves this Agent on decides the options shown next.
    const applyBackend = async (change: () => Promise<unknown>) => {
      const superseded = () => scope.signal?.aborted || activeSettingsScope.current !== scope || previousConversationId.current !== conversationId
      // A list read before the change must not come back over it.
      backendCatalogSeqRef.current += 1
      setSavingSettings(current => current + 1)
      try {
        await change()
        if (superseded()) return
        const next = await agentsApi.conversationBackends(agent.id, { ...scope, sessionId: conversationId! })
        if (superseded()) return
        backendCatalogSeqRef.current += 1
        const bound = next.binding ?? next.options.find(option => option.usable !== false)
        const options = next.options.find(option => option.runtime_profile_id === bound?.runtime_profile_id)?.session_config_options ?? []
        setSessionConfig(current => ({ ...current, [agent.id]: mergeSessionConfig(options, next.session_config ?? []) }))
        setLoadedBackendCatalogs(current => ({ ...current, [agent.id]: next }))
        window.dispatchEvent(new CustomEvent('conversation-settings-saved', { detail: { sessionId: conversationId, spaceId: scope.spaceId } }))
      } finally { setSavingSettings(current => current - 1) }
    }
    return {
      id: agent.id,
      name: agent.name,
      focused: focusedAgentId === agent.id,
      accounts: accounts && accounts.accounts.length > 1 && writable
        ? <AgentAccountSetting key={`${conversationId}:${agent.id}`} entry={accounts} sessionId={conversationId!} scope={{ ...scope, spaceId: quotaSpaceId ?? scope.spaceId }} disabled={savingSettings > 0} onChanged={accountsSaved} /> : undefined,
      options: option?.session_config_options ?? [],
      modelSources: option?.model_sources,
      boundService: Boolean(option?.model_name) || option?.model_sources?.current === 'service',
      runtimeKey: option?.runtime_key,
      onRetryModelList: modelListRecovery.retryNow,
      retryingModelList: modelListRecovery.retrying,
      unavailableReason: backendErrors[agent.id] ?? (!option || option.usable === false ? localizedWorkspaceReason(option?.reason, t) ?? t('conversation_ui.settings.unavailable') : undefined),
      value: sessionConfig[agent.id] ?? [],
      persistedValue: catalog?.session_config,
      allowQuotaModelSwitch: catalog?.allow_quota_model_switch ?? false,
      quotaModelSwitchAvailable: catalog?.allow_quota_model_switch === true || (option?.session_config_options ?? []).some(option => option.category === 'model' && option.type === 'select' && option.options.length > 1),
      onReload: async () => {
        backendCatalogSeqRef.current += 1
        const catalog = await agentsApi.conversationBackends(agent.id, { ...scope, sessionId: conversationId! })
        if (scope.signal?.aborted || activeSettingsScope.current !== scope || previousConversationId.current !== conversationId) throw new DOMException('Conversation scope changed', 'AbortError')
        backendCatalogSeqRef.current += 1
        const bound = catalog.binding ?? catalog.options.find(option => option.usable !== false)
        const options = catalog.options.find(option => option.runtime_profile_id === bound?.runtime_profile_id)?.session_config_options ?? []
        setSessionConfig(current => ({ ...current, [agent.id]: mergeSessionConfig(options, catalog.session_config ?? []) }))
        setLoadedBackendCatalogs(current => ({ ...current, [agent.id]: catalog }))
        return mergeSessionConfig(options, catalog.session_config ?? [])
      },
      onChange: (value: SessionConfigSelection[]) => setSessionConfig(current => ({ ...current, [agent.id]: value })),
      backendChange: catalog?.backend_change,
      backendSwitchDisabled: settingsLocked || executionActive,
      cloneConfig: catalog?.clone_config,
      onSaveCloneConfig: conversationId && !backendErrors[agent.id] && !settingsLocked && !readOnly && detail?.viewer_can_write ? async clone_config => {
        await agentsApi.saveConversationCloneConfig(agent.id, conversationId, clone_config, scope)
        if (scope.signal?.aborted || activeSettingsScope.current !== scope || previousConversationId.current !== conversationId) return
        setLoadedBackendCatalogs(current => current[agent.id] ? { ...current, [agent.id]: { ...current[agent.id]!, clone_config } } : current)
      } : undefined,
      onAdoptBackend: writable && backend ? (adopt_backend: ConversationBackendIdentity) => applyBackend(() =>
        agentsApi.adoptConversationBackend(agent.id, { session_id: conversationId!, runtime_profile_id: backend.runtime_profile_id, adopt_backend }, scope)) : undefined,
      onSwitchModelSource: writable && backend ? model_source => applyBackend(() =>
        agentsApi.switchConversationModelSource(agent.id, { session_id: conversationId!, runtime_profile_id: backend.runtime_profile_id, model_source }, scope)) : undefined,
      accountModels: option?.account_models,
      onSwitchAccountModel: writable ? account_model => applyBackend(() => agentsApi.switchConversationAccountModel(agent.id, conversationId!, account_model, scope)) : undefined,
      onSave: conversationId && backend && option?.usable !== false && !backendErrors[agent.id] && !settingsLocked && !readOnly && detail?.viewer_can_write ? async (value: SessionConfigSelection[], allowQuotaModelSwitch?: boolean) => {
        backendCatalogSeqRef.current += 1
        setSavingSettings(current => current + 1)
        try {
          const saved = await agentsApi.saveConversationSessionConfig(agent.id, {
            session_id: conversationId, runtime_profile_id: backend.runtime_profile_id, session_config: value, ...(allowQuotaModelSwitch !== undefined ? { allow_quota_model_switch: allowQuotaModelSwitch } : {}),
          }, scope)
          if (scope.signal?.aborted || activeSettingsScope.current !== scope || previousConversationId.current !== conversationId) return
          backendCatalogSeqRef.current += 1
          setSessionConfig(current => ({...current, [agent.id]: saved?.session_config ?? value}))
          window.dispatchEvent(new CustomEvent('conversation-settings-saved',{detail:{sessionId:conversationId,spaceId:scope.spaceId}}))
          setLoadedBackendCatalogs(current => ({ ...current,
            [agent.id]: { ...current[agent.id]!, session_config: saved?.session_config ?? value, allow_quota_model_switch: saved?.allow_quota_model_switch ?? allowQuotaModelSwitch ?? current[agent.id]?.allow_quota_model_switch },
          }))
          return saved.session_config
        } finally { setSavingSettings(current => current - 1) }
      } : undefined,
    }
  }))

  // Confirmed unreadable: nothing of the conversation is held any more, and
  // there is no composer to send into it.
  if (conversationRefused) return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="conversation-unavailable">
      <p role="status" className="py-12 text-center text-sm text-muted-foreground">{t('conversation_ui.surface.unavailable')}</p>
    </div>
  )

  return (
    <div ref={paneLayout.frameRef} data-conversation-shortcut-scope className="relative flex min-h-0 min-w-0 flex-1">
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" inert={paneOpen && !paneLayout.beside}>
      {picked.length > 0 && (
        <PickToolbar
          count={picked.length}
          busy={picking}
          conversations={siblingConversations ?? []}
          currentConversationId={conversationId}
          onCancel={() => setPicked([])}
          canUseInNewThread={Boolean(onUseInNewThread)}
          onUseInNewThread={() => {
            const picks = picksFromSelection()
            setPicked([])
            onUseInNewThread?.(picks)
          }}
          onAttachTo={sessionId => { void attachPickTo(sessionId) }}
        />
      )}
      <TranscriptWorkspace.Provider value={workspace}><Conversation
        key={conversationId ?? roomId}
        instance={scrolling}
        className="min-h-0 flex-1"
        aria-label={t('conversation_ui.surface.messages')}
        aria-live="polite"
      >
        <ConversationContent scrollClassName="overscroll-y-contain" className={compact ? 'gap-3 px-2 py-3' : 'gap-2 px-3 py-2 lg:gap-4 lg:py-4'}>
        {messagesLoading && (
          <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />{t('conversation_ui.surface.loading')}
          </div>
        )}
        {wholeHistory && hasOlderMessages && (
          <div className="text-center">
            <Button variant="outline" size="sm" onClick={() => void loadOlderMessages()}>{t('conversation_ui.surface.load_older')}</Button>
          </div>
        )}
        {!messagesLoading && messages.length === 0 && !transcript.hasUnanchored && (
          <p className="py-12 text-center text-sm text-muted-foreground">{emptyHint ?? t('conversation_ui.surface.no_messages')}</p>
        )}
        {wholeHistory && <TranscriptRows rows={transcript.opening} frame={frame} picked={pickedIds} />}
        <TranscriptRows rows={wholeHistory ? transcript.rows : transcript.rows.slice(-PREVIEW_MESSAGES)} frame={frame} picked={pickedIds} />
        <TranscriptRows rows={transcript.unanchored} frame={frame} picked={pickedIds} />
        {queued.map(item => (
          <QueuedMessageCard
            key={item.id}
            message={item}
            author={humans.find(human => human.user_id === item.user_id)?.display_name ?? t('conversation_ui.surface.someone')}
            canWithdraw={!readOnly && item.user_id === userId}
            onWithdraw={async () => {
              await roomsApi.withdrawQueuedMessage(roomId, conversationId!, item.id, scope)
              // A poll already in flight read the list with this message still in it.
              requestSequence.current += 1
              setQueued(current => current.filter(entry => entry.id !== item.id))
            }}
          />
        ))}
        {continuation && <ProposalContinuationStatus continuation={continuation} turns={liveTurns} />}
        <DisclosureDialog
          request={disclosure}
          humans={humans}
          busy={disclosure?.attachTo ? picking : sending}
          onCancel={() => {
            recoverVoiceTranscript(disclosure?.transcript)
            setDisclosure(null)
          }}
          onConfirm={confirmUserIds => {
            const attachTo = disclosure?.attachTo
            setDisclosure(null)
            if (attachTo) void attachPickTo(attachTo, confirmUserIds)
            else void sendMessage(confirmUserIds, 'auto', undefined, disclosure?.transcript)
          }}
        />
          {pendingControls}
          <TranscriptRows rows={transcript.current} frame={frame} picked={pickedIds} />
          {pendingConversation && (
            <ConversationPendingWork
              work={pendingWork}
              agentName={run => agentNameForRun(run.id) ?? labelAgents.find(agent => agent.id === run.agent_id)?.name}
            />
          )}
        </ConversationContent>
        <ConversationScrollButton className="absolute bottom-3 left-1/2 -translate-x-1/2" />
      </Conversation></TranscriptWorkspace.Provider>
      <ConversationActivity
        key={`activity:${conversationId ?? roomId}`}
        sessionId={conversationId}
        runs={transcript.activity}
        turns={liveTurns}
        agentName={agentNameForRun}
        standing={held.standing}
        allowCommands={!readOnly}
      />
      {collaborationReminder && <ConversationCollaborationReminder key={reminderDismissalKey}
        message={collaborationReminder} dismissalKey={reminderDismissalKey} />}
      {!readOnly && <div data-conversation-composer className={compact ? 'min-h-0 max-h-[45dvh] shrink-0 overflow-y-auto overscroll-contain space-y-2 border-t border-border p-3' : 'space-y-1.5 border-t border-border bg-card px-3 py-1.5 lg:space-y-3 lg:px-5 lg:py-3'}>
        {/* A draft has to be visible to be a draft. Name the pick and give it
            a way to drop. On the same condition the send uses, not merely
            "there are picks". Do not show a banner for content the send
            would drop. */}
        {(references?.length ?? 0) > 0 && (
          <div className="flex items-center gap-2 rounded border border-dashed border-border bg-muted/30 px-2 py-1 text-xs text-muted-foreground">
            <Quote className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">
              {t('conversation_ui.surface.will_attach', { picks: referenceDraftLabel(references!) })}
            </span>
            {onReferencesRejected && (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-1"
                aria-label={t('conversation_ui.surface.drop_pick')}
                onClick={onReferencesRejected}
              >
                <X className="size-3.5" />
              </Button>
            )}
          </div>
        )}
        {runSettings}
        {composerAttachments}
        {recipientLine && (
          <div className="flex flex-wrap items-center gap-2 px-2 text-xs">
            {/* Says where this message actually goes, from the decision the
                send uses: a manager arranging a mention inside a sentence, the
                Agents it names, or the chosen Agent — and, beside that, a
                joined discussion it becomes part of. */}
            <span role={sendDecision.held ? 'alert' : 'status'}>{recipientLine}</span>
            <Button type="button" size="sm" variant="ghost" className="max-md:min-h-[44px]" onClick={onClearRecipient}>
              {t('conversation_ui.surface.clear_addressed_agent')}
            </Button>
          </div>
        )}
        <ConversationQuotaLine
          quota={quota}
          onContinueAnyway={!readOnly && detail?.viewer_can_write ? continuePastQuota : undefined}
          dismissalScope={userId && quotaSpaceId ? { userId, spaceId: quotaSpaceId } : null}
        />
        <RoomLiveInputStatus deliveries={liveDeliveries} scope={scope} onState={updateLiveDelivery}
          disabled={sending || savingSettings > 0 || !executionReady}
          onDismiss={dismissLiveDelivery} onResend={resendLiveDelivery} />
        {liveChoice && (
          <RoomLiveInputChoice candidates={liveChoice.candidates} unavailable={liveChoice.unavailable}
            disabled={sending || savingSettings > 0 || !executionReady}
            onChoose={candidate => void sendMessage(undefined, { run_id: candidate.run_id }, candidate, liveChoice.transcript)}
            onOrdinary={() => void sendMessage(undefined, null, undefined, liveChoice.transcript)}
            onDismiss={() => {
              recoverVoiceTranscript(liveChoice.transcript)
              setLiveChoice(null)
            }} />
        )}
        {conversationId && (managerAgentId || chair?.chair_unavailable) && <RoomConversationChair key={`chair:${conversationId}`}
          sessionId={conversationId} members={detail?.agent_members ?? []} participants={participantAgents}
          chairId={managerAgentId} unavailable={chair?.chair_unavailable === true}
          canChange={Boolean(detail?.viewer_can_write) && scope.actionRole !== 'worker' && scope.actionRole !== 'viewer'}
          disabled={settingsLocked || savingSettings > 0 || !executionReady}
          onSaving={saving => setSavingSettings(current => current + (saving ? 1 : -1))} onChanged={() => loadMessages()} />}
        {choices && <Select ariaLabel={t('conversation_ui.participants.choose_runtime')}
          options={[{ value: '', label: t('conversation_ui.participants.pick') }, ...choices.choices]}
          value={choices.selected ?? ''} onChange={selected => setParticipantChoices({ ...choices, selected })} />}
        <ConversationComposer
          pastedText={pastedText} onPastedTextChange={setPastedText}
          voiceDestination={draftDestination}
          onTranscript={voiceIntoDraft}
          onPaste={markNotTyped}
          onDrop={markNotTyped}
          onVoiceSend={text => void sendMessage(undefined, 'auto', undefined, text)}
          renderInputReferences={false}
          editor={<LazyPart fallback={<div aria-hidden className="px-3 py-4 text-sm">&nbsp;</div>}><RoomMessageComposer
            value={composer}
            appendVoiceText={appendVoiceText}
            onChange={setComposer}
            agents={participantAgents}
            members={detail?.agent_members ?? []}
            // Setup gates sending, not drafting: a blocked/offline preflight
            // must still let the user write and retain the message.
            disabled={awaitingReceipt}
            resetToken={resetToken}
            restore={restoredDraft}
            onSubmit={() => void sendMessage()}
            projectId={detail?.room.project_id}
            projectFolderId={detail?.room.project_folder_id}
            fileSources={inputFileSources}
            sessionId={conversationId}
            inputParts={inputParts}
            onInputPartsChange={setInputParts}
            recipientAgentIds={addressedAgentIds}
            managerAgentId={managerAgentId}
            onUntypedInput={markNotTyped}
            embedded
          /></LazyPart>}
          controls={(
            <>
              <ConversationUsage key={`${userId}:${quotaSpaceId}:${roomId}:${conversationId}`} quota={quota} selectedAgents={addressedAgentIds} agents={participantAgents} scope={{...scope,spaceId:quotaSpaceId??scope.spaceId}} userId={userId??''} onRefresh={refreshQuota}
                conversation={conversationId&&!readOnly?{roomId,sessionId:conversationId,onSaved:accountsSaved,
                  onOpenAgent:id=>{setFocusedAgentId(id);settingsDraft.onOpenChange(true)}}:undefined}/>
              <KnowledgeRetrievalToggle sessionId={conversationId} disabled={sending} />
              {activeDiscussion && (
                <div role="group" aria-label={t('conversation_ui.surface.destination')} className="flex items-center gap-1 text-xs">
                  <span className="mr-1 text-muted-foreground">{t('conversation_ui.surface.send_to')}</span>
                  <Button type="button" size="sm" variant={discussionSendMode === 'join' ? 'secondary' : 'ghost'}
                    className="h-7 px-2 text-xs" aria-pressed={discussionSendMode === 'join'}
                    disabled={sending} onClick={() => setDiscussionSendMode('join')}>{t('conversation_ui.surface.current_discussion')}</Button>
                  <Button type="button" size="sm" variant={discussionSendMode === 'separate' ? 'secondary' : 'ghost'}
                    className="h-7 px-2 text-xs" aria-pressed={discussionSendMode === 'separate'}
                    disabled={sending} onClick={() => setDiscussionSendMode('separate')}>{t('conversation_ui.surface.ordinary_message')}</Button>
                </div>
              )}
              {variant === 'full' && detail?.viewer_can_write && !activeDiscussion && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1 px-2 text-xs"
                  disabled={!conversationId || !executionReady || sending}
                  onClick={() => setDiscussionDialogOpen(true)}
                >
                  <MessagesSquare className="size-3.5" />{t('conversation_ui.surface.open_discussion')}
                </Button>
              )}
              {isValidElement<ConversationExecutionPreflightProps>(executionPreflight)
                ? cloneElement(executionPreflight, {
                    agentConfigurations, disabled: settingsLocked, executionActive, settingsOpen: settingsDraft.open, quotaAutoContinue,
                    onSettingsOpenChange: changeSettingsOpen,
                    draftId: executionPreflight.props.draftId ?? draftId,
                    // One read of the Room for both.
                    detail: executionPreflight.props.detail === undefined ? detail : executionPreflight.props.detail,
                    onConversationCreated: conversation => {
                      draftPromotedTo.current = conversation.id
                      executionPreflight.props.onConversationCreated?.(conversation)
                    },
                  })
                : <ConversationAgentSessionConfigs agents={agentConfigurations} open={settingsDraft.open} onOpenChange={changeSettingsOpen} disabled={settingsLocked} executionActive={executionActive} quotaAutoContinue={quotaAutoContinue} />}
            </>
          )}
          note={!executionReady ? t('conversation_ui.surface.configure_first') : undefined}
          sending={awaitingReceipt}
          voiceSendDisabled={sending || savingSettings > 0 || !executionReady || preferredRecipientUnavailable}
          sendDisabled={sending || savingSettings > 0 || !executionReady || preferredRecipientUnavailable || (!composer.text.trim() && !pastedText.trim() && inputParts.length === 0 && !implicitInputResource)}
          onSend={() => void sendMessage()}
          inputParts={inputParts}
          onInputPartsChange={setInputParts}
          inputCapabilityMessage={inputCapabilityMessage}
          projectId={detail?.room.project_id}
          projectFolderId={detail?.room.project_folder_id}
          fileSources={inputFileSources}
          sessionId={conversationId}
          inputResetToken={inputResetToken}
        />
      </div>}
      {!readOnly && variant === 'full' && (
        <OpenDiscussionDialog
          open={discussionDialogOpen}
          agents={participantAgents.filter(agent => agent.status === 'active')}
          onClose={() => setDiscussionDialogOpen(false)}
          onSubmit={openDiscussion}
        />
      )}
    </div>
    {paneOpen && transcript.opened && <DelegatedRunPane run={runs[openRunId]!} turn={liveTurns[openRunId]} name={transcript.opened.name}
      delegatedBy={transcript.opened.delegatedBy} layout={paneLayout} onClose={closePane}>
      <TranscriptRows rows={transcript.opened.rows} frame={frame} picked={pickedIds} />
    </DelegatedRunPane>}
    </div>
  )
}

function ProposalContinuationStatus({ continuation, turns }: {
  continuation: PendingProposalContinuation
  turns: Record<string, RunTurn>
}) {
  const { t } = useAppTranslation()
  // The newest step the follow-up turn has taken, which is the closest thing
  // to a status while it runs.
  let activeLabel: string | null = null
  findTool: for (let runIndex = continuation.runIds.length - 1; runIndex >= 0; runIndex--) {
    const parts = turns[continuation.runIds[runIndex]]?.parts
    if (!parts) continue
    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex--) {
      const part = parts[partIndex]
      if (part.type !== 'tool_call') continue
      activeLabel = part.name
      break findTool
    }
  }
  const statusText = continuation.phase === 'failed'
    ? t('mixed_surfaces.continuation.failed', { error: continuation.error || t('mixed_surfaces.continuation.unknown_error') })
    : continuation.phase === 'submitting'
      ? t(continuation.action === 'accept' ? 'mixed_surfaces.continuation.starting_after_accept' : 'mixed_surfaces.continuation.starting_after_reject')
      : activeLabel || t(continuation.action === 'accept' ? 'mixed_surfaces.continuation.processing_after_accept' : 'mixed_surfaces.continuation.processing_after_reject')
  return (
    <div className="flex justify-start" role="status" aria-live="polite">
      <div className={`max-w-[82%] rounded-lg border px-3 py-2 ${continuation.phase === 'failed' ? 'border-destructive/40 bg-destructive/5' : 'border-border bg-muted/30'}`}>
        <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
          {continuation.phase === 'failed' ? <Bot className="size-3.5" /> : <Loader2 className="size-3.5 animate-spin" />}
          <span>{t('mixed_surfaces.continuation.system_status')}</span>
        </div>
        <p className="text-sm">{statusText}</p>
      </div>
    </div>
  )
}

/**
 * A message waiting for the conversation's turn, shown where it will land,
 * with Cancel for its sender — or one that could not be posted, with the
 * reason and Dismiss.
 */
/** What an undelivered addition is re-sent as: the same ordinary message, never a live input again. */
type LiveResendRequest = Omit<Parameters<typeof roomsApi.sendMessage>[2], 'live_target'>

/** An addition this composer made, with what is needed to send it again as an ordinary message. */
type LiveDeliveryEntry = RoomLiveDelivery & {
  request: LiveResendRequest
  recipient_agent_ids: string[]
  resendAttempt?: { key: string; body: LiveResendRequest }
}


/** The start of an addition's text, shown beside its delivery state. */
function liveExcerpt(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

function QueuedMessageCard({ message, author, canWithdraw, onWithdraw }: {
  message: QueuedRoomMessage
  author: string
  canWithdraw: boolean
  onWithdraw: () => Promise<void>
}) {
  const { t } = useAppTranslation()
  const [withdrawing, setWithdrawing] = useState(false)
  const failed = message.status === 'failed'
  return (
    <div
      className={`ml-auto max-w-[85%] rounded-lg border border-dashed px-3 py-2 text-sm ${failed ? 'border-destructive' : 'border-border'}`}
      role="status"
      data-testid={`queued-${message.id}`}
    >
      {isLongPaste(message.content)
        ? <ConversationUserText text={message.content} />
        : <p className="whitespace-pre-wrap">{message.content}</p>}
      <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
        <span className={failed ? 'text-destructive' : undefined}>
          {author} · {message.discussion_id ? t('conversation_ui.surface.queued_card.joining') : t('conversation_ui.surface.queued_card.ordinary')} · {failed ? t('conversation_ui.surface.queued_card.failed', { reason: message.failure_reason ?? t('conversation_ui.surface.queued_card.unknown_reason') }) : t('conversation_ui.surface.queued_card.pending')}
        </span>
        {canWithdraw && (
          <button
            type="button"
            className="underline"
            disabled={withdrawing}
            onClick={() => {
              setWithdrawing(true)
              void onWithdraw().catch((error) => {
                setWithdrawing(false)
                toast.error(errMsg(error))
              })
            }}
          >
            {failed ? t('conversation_ui.surface.queued_card.dismiss') : t('conversation_ui.surface.queued_card.cancel')}
          </button>
        )}
      </div>
    </div>
  )
}

const linksOf = (runs: readonly DelegatedRunLink[] = []) => Object.fromEntries(runs.map(run => [run.id, run]))

function uniqueIds(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))]
}

/** What the composer says it is holding. */
function referenceDraftLabel(references: readonly ThreadReferencePick[]): string {
  if (references.length > 1) return i18n.t('conversation_ui.surface.picks.many', { count: references.length })
  const only = references[0]!
  const count = only.item_ids?.length ?? 0
  switch (only.kind) {
    case 'thread': return i18n.t('conversation_ui.surface.picks.thread')
    case 'messages': return i18n.t('conversation_ui.surface.picks.messages', { count })
    case 'imported_session': return i18n.t('conversation_ui.surface.picks.imported_session')
    case 'imported_records': return i18n.t('conversation_ui.surface.picks.imported_records', { count })
    case 'briefing_highlight': return i18n.t('conversation_ui.surface.picks.briefing_highlight')
  }
}

/** What a disclosure refusal said: who would gain access, and why it was refused. */
function disclosureRequestFrom(error: ApiRequestError): { gainsAccessUserIds: string[]; detail: string } {
  const gains = error.payload?.gains_access_user_ids
  return {
    gainsAccessUserIds: Array.isArray(gains) ? gains.filter((id): id is string => typeof id === 'string') : [],
    detail: typeof error.payload?.detail === 'string' ? error.payload.detail : errMsg(error),
  }
}
