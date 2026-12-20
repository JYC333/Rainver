import { participantInstruction, prepareParticipantInstruction, type ParticipantChoices } from './participantInstruction'
import { sessionsApi } from '../../api/client'
import { Select } from '../../components/ui/select'
import { roomVoiceDestination } from './roomVoiceDestination'
import { roomSendWasRefused } from '../../api/rooms'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { useProjectLiveRefresh } from '../../hooks/useProjectLiveRefresh'
import { useVoiceContinuation, VoiceDestinationContext } from './VoiceContinuation'
import { sessionEpoch } from '../../lib/sessionResidue'
import { useConversationSettings } from './useConversationSettings'
import type { ConversationExecutionPreflightProps } from './ConversationExecutionPreflight'
import {ConversationUsage} from './ConversationUsage'
import { messageRunIds, currentRoomActivity, delegatedChildren, handledFailures, isTerminalRunStatus, roomLiveRunAnchors, roomTurnGroups, retryBatchRunIds, roomRetryBlock } from './roomTimeline'
import { planTurnSummaries, useBusyChangeSets, useMergeHolds, usePresentedChanges } from './turnWorkspacePresentation'
import { TurnWorkspaceSummary } from './TurnWorkspaceSummary'
import { ConversationPendingWork, useConversationPendingWork } from './ConversationPendingWork'
import {WorkspaceIntegrationNotice,isWorkspaceIntegrationNotice} from './WorkspaceIntegrationNotice'
import { ConversationFilePreview } from "./ConversationFilePreview"
import { MarkdownOutputScope } from "../../components/ai-elements/markdownFileContext"
import { useAttentionViewing } from '../agent_work/AgentAttentionProvider'
import { useLocalActivityReporter } from '../agent_work/useLocalActivity'
import { mergeAbortSignals } from '../../lib/mergeAbortSignals'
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
import { cloneElement, isValidElement, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import { Bot, Loader2, MessagesSquare, Quote, X } from 'lucide-react'
import { toast } from 'sonner'
import { agentsApi, ApiRequestError, roomsApi, runsApi } from '../../api/client'
import { isTurnStreamInterruption } from '../../api/conversation'
import { useSpace } from '../../contexts/SpaceContext'
import i18n, { useAppTranslation } from '../../i18n'
import { formatConversationTimestamp, formatDateTime } from '../../i18n/format'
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
  RoomDiscussion,
  RoomDiscussionDetail,
  RoomMessage,
  RunTurn,
  Run,
  SpaceMember,
} from '../../types/api'
import { Button } from '../../components/ui/button'
import { ReferenceMessage, messageReference } from '../agent_groups/conversation/ReferenceMessage'
import { DisclosureDialog } from '../agent_groups/conversation/DisclosureDialog'
import { PickToolbar } from '../agent_groups/conversation/PickToolbar'
import { ActionPreviewCards, decidableByViewer, type ActionDecision } from './ActionPreviewCard'
import { MessageResponse } from '../../components/ai-elements/message'
import { AwaitingAnswerMarker } from './AwaitingAnswerMarker'
import { ConversationTurn } from './ConversationTurn'
import { messageOutputRef, readBackTurnState, settledTurn } from './settledTurn'
import { runFailureText, turnFailure } from './runFailureText'
import {
  RoomMessageComposer,
  emptyRoomMessageComposerValue,
  roomMessageRoute,
} from '../agent_groups/RoomMessageComposer'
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
import { ROOM_LIVE_INPUT_CHOICE_REQUIRED, ROOM_LIVE_INPUT_TARGET_UNAVAILABLE, runNotice, type RunNotice, type ConversationInputPart, type RoomLiveInputCandidate, type RoomLiveTarget } from '@rainver/protocol'
import { RoomLiveInputChoice, RoomLiveInputStatus, type RoomLiveDelivery } from './RoomLiveInputPanel'
import { ConversationInputPartsView, type ConversationInputFileSource } from './ConversationInputComposer'
import type { CurrentFileAttachment } from '../projects/ProjectFolderConversationContext'
import { clearConversationDraft, readConversationDraft } from './conversationDraft'
import { ConversationUserText, isLongPaste, withPastedText } from './ConversationDraftEditor'
import { useConversationDraft } from './useConversationDraft'
import { ConversationRunControls } from './ConversationRunControls'
import { ConversationActivity } from './ConversationActivity'
import { queuedRunLabel } from './queuedRunLabel'
import { notifyProjectFolderContentChanged } from '../../core/projectFolderEvents'
import {
  DiscussionGroup,
  DiscussionNoticeCard,
  discussionNoticeOf,
  groupDiscussionMessages,
  referencedDiscussionIds,
} from './DiscussionGroup'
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
 * The Run is not, or no longer, readable in full by this viewer: the session
 * is gone, or the Run was removed, made private or summary-only. Unlike a
 * network failure, reading it again changes nothing.
 */
function isRunReadRefusal(error: unknown): boolean {
  return error instanceof ApiRequestError && (error.status === 401 || error.status === 403 || error.status === 404)
}

/**
 * Polls that may read a succeeded Run's turn as still `working` — its reply
 * not yet published — before the turn is settled as finished anyway. Covers
 * the finalizer's window; a Run whose events were reaped never says more.
 */
const UNSETTLED_TURN_READS = 6

/** Whether a turn may be read or streamed at all: its body is not withheld. */
const turnReadable = (run: Run) => run.effective_access_level !== 'summary'

const MESSAGE_PAGE_SIZE = 50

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
  roomId,
  conversationId,
  draftId,
  draftPromotedTo,
  permissionEpoch,
  detail: suppliedDetail,
  variant,
  agents = [],
  humans = [],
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
}: ConversationSurfaceProps & { permissionEpoch: number; draftPromotedTo: MutableRefObject<string | null> }) {
  const scope = useConversationScope()
  const { userId, activeSpaceId } = useSpace()
  const quotaSpaceId = scope.spaceId ?? activeSpaceId
  const { t } = useAppTranslation()
  const [detail, setDetail] = useState<RoomDetail | null>(suppliedDetail ?? null)
  const [messages, setMessages] = useState<RoomMessage[]>([])
  const messagesRef = useRef(messages)
  messagesRef.current = messages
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
  const messagesReady = !messagesLoading && messagesOwner === conversationId
  useAttentionViewing(quotaSpaceId ?? undefined, conversationId, {
    messages: messages.map(message => ({ id: message.id, content: message.content, awaitingAnswer: message.metadata_json?.awaiting_answer })),
    ready: messagesReady,
  })
  useEffect(() => {
    if (messagesReady) onMessagesDisplayed?.(messages.map(message => message.id))
  }, [messagesReady, messages, onMessagesDisplayed])
  const readErrorRef = useRef(onReadError)
  readErrorRef.current = onReadError
  const [olderPageAvailable, setOlderPageAvailable] = useState(false)
  const [exhaustedBefore, setExhaustedBefore] = useState<string | null>(null)
  const oldestMessageId = messages[0]?.id
  const hasOlderMessages = olderPageAvailable && oldestMessageId !== exhaustedBefore
  const [runs, setRuns] = useState<Record<string, Run>>({})
  const runsRef = useRef<Record<string, Run>>({})
  // The turn each running Run is producing, so the Agent's work appears as
  // the Agent speaking rather than as a badge under the person's message.
  const [liveTurns, setLiveTurns] = useState<Record<string, RunTurn>>({})
  /** Runs whose turn is in flight or already held, so a render does not re-ask. */
  const fetchedTurns = useRef(new Set<string>())
  /**
   * Held turns that are no longer current: their stream broke, or they were
   * read back before the server had settled them. They stay on screen — what
   * was already streamed is not taken away by a dropped connection — and are
   * read or streamed again, which replaces them.
   */
  const staleTurns = useRef(new Set<string>())
  const unsettledReads = useRef(new Map<string, number>())
  const [, setTurnReadTick] = useState(0)
  /**
   * Runs this viewer was refused (401/403/404). One Run being withheld says
   * nothing about the conversation: only that Run leaves the screen, and it
   * is not asked for again in this lifetime.
   */
  const [refusedRuns, setRefusedRuns] = useState<ReadonlySet<string>>(() => new Set())
  const refusedRunsRef = useRef<ReadonlySet<string>>(refusedRuns)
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
  const streamControllers = useRef(new Map<string, AbortController>())
  const requestSequence = useRef(0)
  const refreshFailures = useRef(0)
  const lastRefreshStartedAt = useRef(-Infinity)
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
  const scrolling = useConversationScroll(conversationId ? `${scope.spaceId}:${scope.actionUserId}:${scope.actionRole}:${roomId}:${conversationId}:${permissionEpoch}:${readOnly}` : null, messagesReady)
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
  // The source Space and conversation's Agent Work row shows a send or decision until it is answered.
  const reportActivity = useLocalActivityReporter()
  const [continuation, setContinuation] = useState<PendingProposalContinuation | null>(null)
  /** The conversation's discussions, by id; read when a message names one. */
  const [discussions, setDiscussions] = useState<Record<string, RoomDiscussion>>({})
  const discussionsRef = useRef<Record<string, RoomDiscussion>>({})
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
  /**
   * Each discussion's cost lines and quota hold, read when
   * its record changes — once per wave, not on every poll.
   */
  const [discussionDetails, setDiscussionDetails] = useState<Record<string, RoomDiscussionDetail>>({})
  const detailVersions = useRef(new Map<string, string>())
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

  useEffect(() => { runsRef.current = runs }, [runs])
  useEffect(() => { discussionsRef.current = discussions }, [discussions])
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
   * Drops what is held of Runs this viewer may no longer read, and remembers
   * them: the messages still name these Runs, so without that every poll
   * would ask for them again and their turns would wait on screen for a
   * status that is never coming.
   */
  const forgetRuns = useCallback((runIds: readonly string[]) => {
    const forgotten = new Set(runIds)
    const without = <T,>(current: Record<string, T>) => Object.keys(current).some(id => forgotten.has(id))
      ? Object.fromEntries(Object.entries(current).filter(([id]) => !forgotten.has(id)))
      : current
    for (const id of forgotten) {
      fetchedTurns.current.delete(id)
      staleTurns.current.delete(id)
      unsettledReads.current.delete(id)
      streamControllers.current.get(id)?.abort()
      streamControllers.current.delete(id)
    }
    refusedRunsRef.current = new Set([...refusedRunsRef.current, ...forgotten])
    setRefusedRuns(refusedRunsRef.current)
    runsRef.current = without(runsRef.current)
    setRuns(without)
    setLiveTurns(without)
  }, [])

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
    for (const controller of streamControllers.current.values()) controller.abort()
    streamControllers.current.clear()
    fetchedTurns.current.clear()
    staleTurns.current.clear()
    unsettledReads.current.clear()
    detailVersions.current.clear()
    runsRef.current = {}
    discussionsRef.current = {}
    pageReplacementRef.current = { pending: false }
    setConversationRefused(true)
    setMessages([])
    setMessagesOwner(null)
    setOlderPageAvailable(false)
    setExhaustedBefore(null)
    setQueued([])
    setRuns({})
    setLiveTurns({})
    setDiscussions({})
    setDiscussionDetails({})
    setLiveChoice(null)
    setLiveDeliveries([])
    setContinuation(null)
    setPicked([])
    setMessagesLoading(false)
    readErrorRef.current?.(error)
  }, [conversationId, roomId, scope])

  const refreshRuns = useCallback(async (
    runIds: readonly string[],
    isCurrent: () => boolean = () => true,
    readScope = scope,
  ) => {
    const idsToRefresh = uniqueIds([...runIds]).filter(id => {
      if (refusedRunsRef.current.has(id)) return false
      const held = runsRef.current[id]
      return !held || !isTerminalRunStatus(held.status) || held.status === 'waiting_for_review'
    })
    if (idsToRefresh.length === 0 || conversationRefusedRef.current) return
    const refused: string[] = []
    const results = await Promise.all(idsToRefresh.map(async id => {
      try { return await runsApi.get(id, readScope) } catch (error) {
        if (isRunReadRefusal(error)) refused.push(id)
        return null
      }
    }))
    if (readScope.signal?.aborted || !isCurrent() || conversationRefusedRef.current) return
    // A Run this viewer can no longer read leaves the screen, its turn with
    // it; a failed read for any other reason keeps what was already shown.
    if (refused.length) forgetRuns(refused)
    // Read against the refusals as they stand when the answer lands, not when
    // it was asked: a stream refused while this read was out has forgotten its
    // Run, and writing it back would bring a Run nothing reads again back to
    // the screen for good.
    setRuns(current => ({
      ...current,
      ...Object.fromEntries(results
        .filter((run): run is Run => Boolean(run) && !refusedRunsRef.current.has(run!.id))
        .map(run => [run.id, run])),
    }))
  }, [forgetRuns, scope])

  const refreshDiscussionDetails = useCallback(async (items: readonly RoomDiscussion[], readScope = scope) => {
    if (!conversationId) return
    await Promise.all(items.map(async item => {
      if ((detailVersions.current.get(item.id) ?? '') >= item.updated_at) return
      const version = item.updated_at
      detailVersions.current.set(item.id, version)
      // Only the read for the latest version lands: an older one resolving
      // last would otherwise leave a hold that has already lifted on screen.
      await roomsApi.discussion(roomId, conversationId, item.id, readScope)
        .then(async next => {
          readScope.signal?.throwIfAborted()
          if (detailVersions.current.get(item.id) !== version || conversationRefusedRef.current) return
          setDiscussionDetails(current => ({ ...current, [item.id]: next }))
          // Later discussion waves are dispatched by hidden internal messages,
          // so their Runs do not appear in the visible transcript until they
          // reply. The detail is the authoritative live wave index: load its
          // Runs now, and the normal Run effect opens their turn streams.
          await refreshRuns(
            next.waves.flatMap(wave => wave.run_ids),
            () => detailVersions.current.get(item.id) === version,
            readScope,
          )
          readScope.signal?.throwIfAborted()
        })
        .catch(() => { if (detailVersions.current.get(item.id) === version) detailVersions.current.delete(item.id) })
    }))
  }, [conversationId, refreshRuns, roomId, scope])

  const readDiscussionById = useCallback(async (discussionId: string, readScope = scope) => {
    if (!conversationId) return
    const current = () => !readScope.signal?.aborted && !conversationRefusedRef.current
    const detail = await roomsApi.discussion(roomId, conversationId, discussionId, readScope)
    if (!current()) return
    const next = detail.discussion
    const version = next.updated_at
    const heldVersion = detailVersions.current.get(discussionId)
    setDiscussions(previous => previous[discussionId]?.updated_at > version
      ? previous : { ...previous, [discussionId]: next })
    if (!heldVersion || heldVersion <= version) {
      detailVersions.current.set(discussionId, version)
      setDiscussionDetails(previous => previous[discussionId]?.discussion.updated_at > version
        ? previous : { ...previous, [discussionId]: detail })
      await refreshRuns(detail.waves.flatMap(wave => wave.run_ids),
        () => current() && detailVersions.current.get(discussionId) === version, readScope)
    }
  }, [conversationId, refreshRuns, roomId, scope])

  /**
   * Re-read the discussions these messages name, the way Runs are refreshed:
   * only while one is unknown or not yet concluded, so a transcript whose
   * discussions are all closed costs nothing on each poll.
   */
  const refreshDiscussions = useCallback(async (items: readonly RoomMessage[], readScope = scope) => {
    if (!conversationId) return
    const referenced = referencedDiscussionIds(items)
    // Re-read while one is unknown or running, and whenever a message of it
    // is newer than the record held — a closing reply, a wave after another
    // member added rounds. Otherwise nothing about it has moved.
    const newest = new Map<string, string>()
    for (const message of items) {
      const id = message.discussion_id
      if (id && (newest.get(id) ?? '') < message.created_at) newest.set(id, message.created_at)
    }
    const settled = (id: string) => {
      const held = discussionsRef.current[id]
      if (!held || held.status === 'active') return false
      return (newest.get(id) ?? '') <= held.updated_at
    }
    const pending = referenced.filter(id => !settled(id))
    if (!pending.length) return
    await roomsApi.discussions(roomId, conversationId, readScope)
      .then(async list => {
        if (readScope.signal?.aborted || conversationRefusedRef.current) return
        setDiscussions(current => {
          const next = { ...current }
          // A read that left before a stop or extend landed must not undo it.
          for (const item of list.items) {
            if (item.session_id !== conversationId) continue
            const held = current[item.id]
            if (!held || held.updated_at <= item.updated_at) next[item.id] = item
          }
          return next
        })
        const visible = list.items.filter(item => item.session_id === conversationId && referenced.includes(item.id))
        const listed = new Set(visible.map(item => item.id))
        await Promise.allSettled([
          refreshDiscussionDetails(visible, readScope),
          ...pending.filter(id => !listed.has(id)).map(id => readDiscussionById(id, readScope)),
        ])
      })
      .catch(() => { /* Messages remain visible even when discussion header facts cannot be read. */ })
  }, [conversationId, readDiscussionById, refreshDiscussionDetails, roomId, scope])

  const loadMessages = useCallback(async (pollSignal?: AbortSignal) => {
    // Nothing has been said, so there is nothing to read. Returning rather
    // than guarding each caller keeps the polling and stream effects below
    // unaware that a conversation can be absent.
    if (!conversationId || conversationRefusedRef.current) return
    const sequence = ++requestSequence.current
    const noticeRevision = noticesToRecheck.current
    const ticket = conversationPageTicket()
    const signal = mergeAbortSignals(scope.signal, pollSignal)
    const readScope = pollSignal ? { ...scope, signal } : scope
    let page: Awaited<ReturnType<typeof roomsApi.messages>>
    try {
      page = await roomsApi.messages(roomId, conversationId, { limit: MESSAGE_PAGE_SIZE, offset: 0 }, readScope)
    } catch (error) {
      // Refused: nothing held of the conversation survives — neither a cached
      // copy nor a page already on screen, however it got there.
      if (!signal?.aborted && isConversationAccessRefusal(error)) refuseConversation(error)
      throw error
    }
    if (signal?.aborted || ticket.epoch !== sessionEpoch() || sequence !== requestSequence.current || conversationRefusedRef.current) return
    refreshFailures.current = 0
    cacheProbeSupersededRef.current = true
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
    if (cacheScope) storeConversationPage(cacheScope, { items: page.items, hasOlder: page.items.length === MESSAGE_PAGE_SIZE }, ticket)
    // Only the conversation this instance is reading. A poll issued before the
    // reader switched conversations lands after the switch — this component is
    // keyed by id, so the new instance's sequence guard does not cover the old
    // instance's request, and reporting it would drag the surface back to the
    // conversation the person just left.
    if (page.conversation && page.conversation.id === conversationId) {
      setChairState(page.conversation)
      conversationUpdatedRef.current?.(page.conversation)
    }
    setMessages(current =>
      !replacePage && page.items.length === MESSAGE_PAGE_SIZE && current.every(message => message.session_id === conversationId)
        ? mergeMessages(current, page.items)
        : page.items)
    setMessagesOwner(conversationId)
    setOlderPageAvailable(page.items.length === MESSAGE_PAGE_SIZE)
    setQueued(page.queued ?? [])
    setMessagesLoading(false)
    const discussionRead = refreshDiscussions(page.items, readScope)
    const runIds = uniqueIds([
      ...page.items.flatMap(message => messageRunIds(message)),
      ...(page.active_run_ids ?? []),
      ...Object.keys(runsRef.current),
    ])
    const runRead = refreshRuns(runIds, () => sequence === requestSequence.current, readScope)
    // A latest-page read cannot speak for older notices we still have on screen.
    // Check just those notices by ID, through the same authorized transcript.
    const noticeRead = noticeRevision ? (async () => {
      const held = messagesRef.current
      const overlap = held.findIndex(message => latestIds.has(message.id))
      const olderNotices = !replacePage && overlap > 0 ? held.slice(0, overlap).filter(message => {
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
      setMessages(current => current.filter(message => !removed.has(message.id)))
    })() : undefined
    if (pollSignal) await Promise.all([discussionRead, runRead, noticeRead])
    else await Promise.all([runRead, noticeRead])
    if (signal?.aborted || sequence !== requestSequence.current) return
    // Turns held from a broken stream or an unsettled read are read again now.
    if (staleTurns.current.size) {
      for (const id of staleTurns.current) fetchedTurns.current.delete(id)
      setTurnReadTick(tick => tick + 1)
    }
    // Whether a turn still belongs on screen is decided in one place, where
    // it is rendered: it stays until its reply is a message of its own.
    // Dropping it here on the Run's status instead would take it away at an
    // earlier and different moment — a failed Run writes no reply at all, so
    // its turn would simply vanish along with the only account of what went
    // wrong, and a succeeded one would blink out until the next poll brought
    // the message back.
  }, [cacheScope, conversationId, refreshDiscussions, refreshRuns, refuseConversation, roomId, variant, scope])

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
      setMessages(current => {
        const heldIds = new Set(current.map(message => message.id))
        return uniqueMessages([...page.items.filter(message => !heldIds.has(message.id)), ...current])
      })
      const fullPage = page.items.length === MESSAGE_PAGE_SIZE
      setOlderPageAvailable(fullPage)
      setExhaustedBefore(fullPage ? null : page.items[0]?.id ?? oldestMessageId ?? null)
      void refreshDiscussions(page.items)
    } catch (error) {
      if (!canRead()) return
      if (isConversationAccessRefusal(error)) refuseConversation(error)
      else if (isCurrent()) toast.error(errMsg(error))
    } finally {
      if (olderPageRef.current === request) olderPageRef.current = null
    }
  }, [conversationId, hasOlderMessages, messages.length, oldestMessageId, refreshDiscussions, refuseConversation, roomId, scope])

  const watchRuns = useCallback((runIds: string[]) => {
    if (conversationRefusedRef.current) return
    for (const runId of uniqueIds(runIds)) {
      if (streamControllers.current.has(runId) || refusedRunsRef.current.has(runId)) continue
      const controller = new AbortController()
      streamControllers.current.set(runId, controller)
      void runsApi.streamTurn(runId, { ...scope,
        signal: mergeAbortSignals(scope.signal, controller.signal),
        onTurn: turn => {
          if (scope.signal?.aborted || controller.signal.aborted) return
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
        if (controller.signal.aborted || scope.signal?.aborted) return
        // Refused: the turn is no longer this viewer's to read, including one
        // blocked on a decision. Forgetting the Run also keeps the next poll
        // from opening the same refused stream again, with a notice each time.
        if (isRunReadRefusal(error)) {
          forgetRuns([runId])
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
      }).finally(() => {
        controller.abort()
        if (streamControllers.current.get(runId) === controller) streamControllers.current.delete(runId)
      })
    }
  }, [forgetRuns, loadMessages, scope])

  const retryRun = useCallback(async (runId: string) => {
    if (!conversationId) throw new Error(t('conversation_ui.surface.unavailable'))
    const retried = await roomsApi.retryMessage(roomId, conversationId, runId, scope)
    if (scope.signal?.aborted || conversationRefusedRef.current) return
    pageReplacementRef.current = { pending: true }
    watchRuns(retried.run_ids)
    await loadMessages()
  }, [conversationId, loadMessages, roomId, watchRuns, scope])

  // A new conversation starts from nothing and follows its tail.
  useEffect(() => {
    let cancelled = false
    setContinuation(null)
    setMessagesLoading(true)
    setMessagesOwner(null)
    setMessages([])
    setOlderPageAvailable(false)
    setExhaustedBefore(null)
    setRuns({})
    setLiveTurns({})
    setDiscussions({})
    discussionsRef.current = {}
    setDiscussionDetails({})
    detailVersions.current.clear()
    setQueued([])
    setLiveChoice(null)
    setLiveDeliveries([])
    fetchedTurns.current.clear()
    staleTurns.current.clear()
    unsettledReads.current.clear()
    refusedRunsRef.current = new Set()
    setRefusedRuns(refusedRunsRef.current)
    withheldTurnsRef.current = new Set()
    setWithheldTurns(withheldTurnsRef.current)
    conversationRefusedRef.current = false
    setConversationRefused(false)
    referencesAttachedRef.current = false
    refreshFailures.current = 0
    lastRefreshStartedAt.current = -Infinity
    cacheProbeSupersededRef.current = false
    pageReplacementRef.current = { pending: false }
    if (cacheScope && conversationId && readConversationPage(cacheScope)) {
      // A revisit paints the held latest page only once a fresh read through
      // the same Room/conversation gates has succeeded and still ends at the
      // same newest message. The full page read below starts at the same
      // time and replaces it; whichever lands first, the full page wins.
      const ticket = conversationPageTicket()
      roomsApi.messages(roomId, conversationId, { limit: 1, offset: 0 }, scope)
        .then(probe => {
          if (cancelled || scope.signal?.aborted || cacheProbeSupersededRef.current || conversationRefusedRef.current || !isCurrentConversationPageTicket(ticket)) return
          const cached = readConversationPage(cacheScope)
          if (!cached) return
          if (probe.conversation?.id !== conversationId || messageFingerprint(probe.items.at(-1)) !== cached.newest) {
            invalidateConversationPages({ roomId, conversationId })
            return
          }
          pageReplacementRef.current = { pending: true }
          setMessages(cached.items)
          setMessagesOwner(conversationId)
          setMessagesLoading(false)
        })
        .catch(error => { if (!cancelled && isConversationAccessRefusal(error)) refuseConversation(error) })
    }
    loadMessages()
      .catch(error => {
        if (!cancelled && !scope.signal?.aborted && !isTransientNetworkFailure(error)) {
          toast.error(errMsg(error))
          // A refusal has already been reported, once, when it was confirmed.
          if (!isConversationAccessRefusal(error)) readErrorRef.current?.(error)
        }
      })
      .finally(() => { if (!cancelled) setMessagesLoading(false) })
    return () => { cancelled = true }
  }, [cacheScope, conversationId, loadMessages, refuseConversation, roomId, scope])

  // Poll faster while a Run is live; never while a send is in flight, or a
  // poll issued before the send can land after it and hide the message just
  // written.
  const hasRunningRuns = Object.values(runs).some(run => !isTerminalRunStatus(run.status))
  const refreshIntervalMs = hasRunningRuns ? 2500 : 5000
  const refreshVisibleConversation = useCallback(async (signal: AbortSignal) => {
    const now = performance.now()
    if (sendingRef.current || now - lastRefreshStartedAt.current < refreshIntervalMs) return
    lastRefreshStartedAt.current = now
    try {
      await loadMessages(signal)
    } catch (error) {
      // A refusal ended this conversation's reads where it was confirmed. A
      // connection that failed or a 5xx is retried quietly, then said once.
      if (signal.aborted || scope.signal?.aborted || document.visibilityState !== 'visible' || !isTurnStreamInterruption(error)) return
      if (++refreshFailures.current === 3) toast.error(t('conversation_ui.surface.refresh_unavailable'))
    }
  }, [loadMessages, refreshIntervalMs, scope, t])
  // A refused conversation is not polled: asking again changes nothing.
  usePeriodicRefresh(refreshVisibleConversation, refreshIntervalMs, Boolean(conversationId) && !conversationRefused)
  useProjectLiveRefresh(detail?.room.project_id ?? '', async () => {
    setWorkspaceLiveRevision(revision => revision + 1)
    noticesToRecheck.current = requestSequence.current + 1
    if (sendingRef.current) return
    await loadMessages(AbortSignal.timeout(20_000))
  }, Boolean(conversationId) && !conversationRefused, undefined, 0, quotaSpaceId ?? undefined)

  useEffect(() => {
    const controllers = streamControllers.current
    return () => {
      for (const controller of controllers.values()) controller.abort()
      controllers.clear()
    }
  }, [conversationId])

  useEffect(() => {
    // A paused Run is watched too: it is waiting on a person, not finished,
    // and the stream carries the rest of the turn once they decide.
    // A summary-only Run's turn is withheld; asking would only be refused.
    watchRuns(Object.values(runs)
      .filter(run => turnReadable(run) && (!isTerminalRunStatus(run.status) || run.status === 'waiting_for_review'))
      .map(run => run.id))
  }, [runs, watchRuns])

  // Runs whose reply is already a message here. Their turn has been said.
  const repliedRunIds = new Set(messages.flatMap(message =>
    message.role === 'assistant' && message.run_id ? [message.run_id] : []))
  const repliedRunIdsRef = useRef(repliedRunIds)
  repliedRunIdsRef.current = repliedRunIds
  const allDelegatedRunIds = delegatedChildren(messages, runs)
  const handledRunIds = handledFailures(runs, allDelegatedRunIds)

  useEffect(() => {
    // A terminal Run this surface never streamed — it failed, was cancelled
    // or reaped, or the page was simply opened after it finished. Its turn is
    // read once. An Agent reply renders *as* its turn. Do not skip that read.
    // Every reply on a reloaded page would be a plain bubble with its work gone,
    // and a Run that failed after writing its reply would lose both its steps
    // and the fact that it failed.
    for (const run of Object.values(runs)) {
      if (!isTerminalRunStatus(run.status) || run.status === 'waiting_for_review' || !turnReadable(run)) continue
      // A held turn is current unless it was marked stale, which is the one
      // case in which a Run a turn is held for is read again.
      if ((liveTurns[run.id] && !staleTurns.current.has(run.id)) || fetchedTurns.current.has(run.id)) continue
      if (withheldTurnsRef.current.has(run.id)) continue
      // Marked while the request is open, so a render mid-flight does not ask
      // again — and released if it fails, so the next poll can. Keeping the
      // mark on failure would turn one blip into permanent silence about a
      // Run whose turn is the only account of what went wrong.
      fetchedTurns.current.add(run.id)
      void runsApi.turn(run.id, scope)
        // Settled on arrival, for the same reason the chat panel settles its
        // history: the reply is written before `chat_completed`, so a turn
        // read back can still say `working` on finished work — and a read is
        // not a stream, so nothing here would ever correct it.
        .then(turn => {
          if (conversationRefusedRef.current || refusedRunsRef.current.has(run.id)) return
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
        })
        .catch(error => {
          fetchedTurns.current.delete(run.id)
          if (!isRunReadRefusal(error) || conversationRefusedRef.current) return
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
        })
    }
  }, [runs, repliedRunIds, liveTurns])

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
  const roomAgents = detail?.agent_members.map(member => ({
    id: member.agent_id, name: member.agent_name, kind: member.agent_kind, status: member.status,
  })) ?? []
  const participantIds = participantAgentIds && new Set(participantAgentIds)
  const participantAgents=roomAgents.filter(agent=>!participantIds||participantIds.has(agent.id))
  const preferredRecipient = participantAgents.find(agent => agent.id === recipientAgentId && agent.status === 'active')
  const labelAgents = [...roomAgents, ...agents.filter(agent => !roomAgents.some(item => item.id === agent.id))]
  // Read at send time only, for naming the Agent an addition went to.
  const labelAgentsRef = useRef(labelAgents)
  labelAgentsRef.current = labelAgents
  // Who is speaking in a turn that has no reply yet: the Run record names
  // the Agent, the roster names it for people. Unknown until the Run has
  // been read once, which the refresh after a send does.
  const agentNameForRun = (runId: string) => labelAgents.find(agent => agent.id === runs[runId]?.agent_id)?.name
  // A delegated child Run is its own turn; the line under its name says who
  // handed it the work — the parent Run's Agent, or the Room's Manager while
  // that Run has not been read.
  const delegatorNameForRun = (runId: string) => {
    const parentRunId = runs[runId]?.parent_run_id
    if (!parentRunId) return undefined
    return agentNameForRun(parentRunId)
      ?? labelAgents.find(agent => agent.id === managerAgentId)?.name
      ?? 'the Manager'
  }
  const configurableAgentKey = roomAgents
    .filter(agent => agent.status === 'active' && (!participantIds || participantIds.has(agent.id)))
    .map(agent => agent.id)
    .sort()
    .join(':')
  // A Conversation's binding is session-owned: its catalogs are read back
  // for the initialized session, never chosen elsewhere.
  const [settingsVersion, setSettingsVersion] = useState(0)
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
        if (receipt.runIds.length && !scope.signal?.aborted) watchRuns(receipt.runIds)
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
        watchRuns([dispatched.live.run_id])
        setMessages(current => uniqueMessages([...current, dispatched.message]))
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
        watchRuns(dispatched.run_ids)
        setMessages(current => uniqueMessages([...current, dispatched.message]))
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
  }, [choices, detail?.viewer_can_write, reportActivity, quotaSpaceId, activeDiscussion, beginSubmission, composer, composerRoute, configuredBackendsFor, conversationId, newDraftDestination, draftPromotedTo, discussionSendMode, executionReady, focusRefs, implicitInputResource, inputParts, pastedText, draftRef, loadMessages, managerAgentId, recipientPreset, joinDiscussionId, onReferencesRejected, references, detail?.agent_members, roomId, variant, watchRuns, scope, savingSettings, recoverVoiceTranscript, scrolling, settingsDraft, t])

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
      if (runIds.length && !scope.signal?.aborted) watchRuns(runIds)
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
        watchRuns(dispatched.run_ids)
        setMessages(current => uniqueMessages([...current, dispatched.message]))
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
  }, [reportActivity, quotaSpaceId, configuredBackendsFor, conversationId, dismissLiveDelivery, executionReady, liveDeliveries, loadMessages, roomId, savingSettings, scope, scrolling, settingsDraft, watchRuns, t])

  // A decision made here continues the conversation here.
  const continueAfterDecision = useCallback(async (preview: ChatActionPreview, action: ActionDecision) => {
    if (!preview.proposal_id) throw new Error(t('conversation_ui.surface.proposal_gone'))
    if (sendingRef.current) throw new Error(t('conversation_ui.surface.wait_reply'))
    sendingRef.current = true
    setSendPhase('posting')
    void scrolling.scrollToBottom()
    setContinuation({ proposalId: preview.proposal_id, action, phase: 'submitting', runIds: [] })
    const activity = reportActivity({ kind: 'approving', spaceId: quotaSpaceId, sessionId: conversationId })
    try {
      if (action === 'accept') await onBeforeContinue?.(action)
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
      watchRuns(receipt.run_ids)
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
  }, [reportActivity, quotaSpaceId, configuredBackendsFor, conversationId, managerAgentId, onBeforeContinue, roomId, watchRuns, scope])

  const keepDiscussion = useCallback((discussion: RoomDiscussion) => {
    setDiscussions(current => ({ ...current, [discussion.id]: discussion }))
  }, [])

  const discussionsVersion = useMemo(
    () => Object.values(discussions).map(item => `${item.id}@${item.updated_at}`).sort().join('|'),
    [discussions],
  )
  const settledRunCount = Object.values(runs).filter(run => isTerminalRunStatus(run.status)).length
  /**
   * The Space's subscription lines, this conversation's logins, and what is
   * held (`modules/rooms.md`, "Subscription quota gate"). A cache read on the
   * server, re-read as the transcript grows or a Run settles (a finished Run
   * folds its live reading into the cache), when a discussion's record
   * changes (a hold starting or lifting bumps it), and periodically while
   * the page is visible. Not for a conversation refused to this viewer: its
   * line goes with the rest of it, and nothing is read for it again.
   */
  const { quota, adopt: adoptQuota, refresh: refreshQuota } = useConversationQuota(roomId, conversationRefused ? null : conversationId, scope, { userId, spaceId: quotaSpaceId }, [messages.length, discussionsVersion, settledRunCount])

  // "Continue anyway": the held turns are admitted now; their Runs arrive on
  // the next read, and each discussion's header re-reads its hold.
  const continuePastQuota = useCallback(async () => {
    if (!conversationId) throw new Error(t('conversation_ui.surface.unavailable'))
    adoptQuota(await roomsApi.continuePastQuota(roomId, conversationId, scope))
    detailVersions.current.clear()
    await loadMessages()
  }, [adoptQuota, conversationId, loadMessages, roomId, scope])

  const refreshDiscussionAfterCommand = useCallback(async (discussionId: string, spaceId: string) => {
    if (!conversationId || scope.signal?.aborted) return
    const current = () => !scope.signal?.aborted && !conversationRefusedRef.current
    let refreshFailed = false
    try {
      const readScope = { ...scope, spaceId }
      await readDiscussionById(discussionId, readScope)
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
  }, [conversationId, loadMessages, readDiscussionById, scope, t])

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
      keepDiscussion(opened.discussion)
      // The person opened it just now, so their next message joins it; the
      // recipient line says so while a chosen recipient is kept.
      setDiscussionSendMode('join')
      watchRuns(opened.run_ids)
      setMessages(current => uniqueMessages([...current, opened.message]))
      if (opened.conversation?.id === conversationId) conversationUpdatedRef.current?.(opened.conversation)
      onSentRef.current?.()
      setDiscussionDialogOpen(false)
    } finally {
      activity.end()
      sendingRef.current = false
      setSendPhase('idle')
    }
  }, [reportActivity, quotaSpaceId, conversationId, keepDiscussion, roomId, watchRuns, scope])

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
  const activeRuns = Object.values(runs).filter(run => !isTerminalRunStatus(run.status) || run.status === 'waiting_for_review')
  const pendingTurnIds = new Set(activeRuns.map(run => run.id))
  // A Run can settle before the chat finalizer publishes its reply.
  for (const turn of Object.values(liveTurns)) {
    if (turn.state === 'working' && runs[turn.run_id]) pendingTurnIds.add(turn.run_id)
  }
  // One workspace summary per request group, under its main Agent's final
  // reply, once every Run in it has settled; each batch once (see
  // planTurnSummaries). The session owns failed merges and their progress.
  const { presented: presentedChangeSetIds, report: reportPresented } = usePresentedChanges()
  const collaborationReminder = messagesReady ? messages.filter(isCollaborationReminder).pop() : undefined
  const reminderDismissalKey = `rainver:collaboration-reminder:${JSON.stringify([userId, quotaSpaceId, roomId, conversationId])}`
  const timelineMessages = messages.filter(message => !isCollaborationReminder(message))
  const settledReplyRunIds = new Set(timelineMessages.flatMap(message =>
    message.run_id && isSettledRoomReply(message) ? [message.run_id] : []))
  const turnGroups = roomTurnGroups(messages, runs)
  const busyChanges = useBusyChangeSets(runs)
  const pendingConversation = detail?.room.project_id && messagesReady ? conversationId ?? null : null
  const pendingWork = useConversationPendingWork(pendingConversation,
    `${messages.length}:${settledRunCount}:${workspaceLiveRevision}`, presentedChangeSetIds, busyChanges)
  // A turn regaining ownership must confirm the batch after the handoff,
  // just as it does after a later Run releases the batch.
  const mergeHolds = useMergeHolds(new Set([...busyChanges, ...(pendingWork.sessionMerges ?? [])]))
  const summaryByAnchor = planTurnSummaries(turnGroups, runs, pendingWork.sessionMerges)
  const activityRuns = currentRoomActivity(
    timelineMessages.filter(message => !discussionNoticeOf(message) && !messageReference(message.metadata_json)),
    turnGroups, runs, allDelegatedRunIds,
  ).filter(run => (!isTerminalRunStatus(run.status) || run.status === 'waiting_for_review')
    && !settledReplyRunIds.has(run.id) && liveTurns[run.id]?.state !== 'done' && liveTurns[run.id]?.state !== 'failed')
  const timelineItems = groupDiscussionMessages(timelineMessages, discussions)
  const lastSegment = new Map(timelineItems.flatMap(item =>
    item.kind === 'discussion' ? [[item.discussionId, item.segment] as const] : []))
  // A discussion can place Runs started by a hidden trigger inside its own rail.
  const discussionRunIds = new Set([...lastSegment.keys()].flatMap(id =>
    discussionDetails[id]?.waves.flatMap(wave => wave.run_ids) ?? []))
  const liveRunAnchors = roomLiveRunAnchors(
    timelineMessages.filter(message => !discussionNoticeOf(message) && !messageReference(message.metadata_json)),
    runs,
    [...pendingTurnIds].filter(runId => !discussionRunIds.has(runId)),
    refusedRuns,
  )
  const placedRunIds = new Set([...liveRunAnchors.values()].flat())
  // A late reply from an older request can land after the current request's
  // anchor. Keep its persisted position and show current work after the history.
  const currentRunIds = new Set(activityRuns.map(run => run.id))
  const currentTail = [...placedRunIds].filter(id => currentRunIds.has(id) && !discussionRunIds.has(id))
  const currentTailIds = new Set(currentTail)
  const renderAnchoredRuns = (anchor: string | null) => liveRunAnchors.get(anchor)?.filter(id => !currentTailIds.has(id)).map(renderAgentTurn)

  // Each recipient Run of a person's message, with every Run a retry of it dispatches again.
  const retryBatches = new Map(timelineMessages.flatMap(message => {
    if (message.role !== 'user') return []
    const batch = retryBatchRunIds(message)
    return batch.map(runId => [runId, batch] as const)
  }))
  const retryBlockFor = (runId: string) => roomRetryBlock(runId, retryBatches.get(runId), runs)

  const renderAgentTurn = (runId: string) => (
    <RoomAgentTurn
      sessionId={conversationId}
      spaceId={quotaSpaceId ?? undefined}
      key={runId}
      runId={runId}
      turn={liveTurns[runId]}
      agentName={agentNameForRun(runId)}
      delegatedBy={allDelegatedRunIds.has(runId) ? delegatorNameForRun(runId) : undefined}
      run={runs[runId]}
      withheld={withheldTurns.has(runId)}
      projectId={detail?.room.project_id ?? null}
      onRetry={readOnly || allDelegatedRunIds.has(runId) ? undefined : retryRun}
      retryBlocked={retryBlockFor(runId)}
    />
  )

  const renderWorkspaceSummary = (message: RoomMessage) => {
    const group = summaryByAnchor.get(message.id)
    return group && (
      <TurnWorkspaceSummary
        runs={group.runs}
        exclude={group.exclude}
        onPresented={ids => reportPresented(message.id, ids)}
        mergeHolds={mergeHolds}
        liveRevision={workspaceLiveRevision}
        projectId={detail?.room.project_id ?? null}
        agentName={run => agentNameForRun(run.id)}
      />
    )
  }

  /** One message as the transcript shows it, inside a discussion or not. */
  const renderMessage = (message: RoomMessage, includeAnchoredRuns = true, includeSummary = true) => {
    const notice = discussionNoticeOf(message)
    if (notice) return (
      <DiscussionNoticeCard
        key={message.id}
        message={message}
        notice={notice}
        discussion={discussions[notice.discussion_id]}
        agents={labelAgents}
        onExtend={!readOnly && detail?.viewer_can_write ? extendDiscussion : undefined}
      />
    )
    // A reference has no speaker, so it is not rendered as one.
    const reference = messageReference(message.metadata_json)
    if (reference) return (
      <ReferenceMessage
        key={message.id}
        message={message}
        reference={reference}
        humans={humans}
        viewerUserId={userId ?? null}
        projectId={detail?.room.project_id ?? null}
      />
    )
    const summary = includeSummary ? renderWorkspaceSummary(message) : undefined
    const runIds = message.role === 'assistant' ? messageRunIds(message) : []
    const liveRunId = runIds.find(id => liveTurns[id])
    const silent = isSilentFailure(message, runs, liveRunId === undefined ? undefined : liveTurns[liveRunId], handledRunIds)
    return (
      <Fragment key={message.id}>
        {!silent && <RoomMessageView
          message={message}
          picked={picked.includes(message.id)}
          // A notice is the server's record, not something anybody said. One picked before its Run
          // loaded keeps its control, so the person can take it out; the server refuses it anyway.
          pickable={canPick && (picked.includes(message.id) || !roomRunNotice(message, runs))}
          onPickedChange={next => setPicked(current => next
            ? [...current, message.id]
            : current.filter(id => id !== message.id))}
          compact={compact}
          viewerUserId={userId ?? null}
          agents={labelAgents}
          humans={humans}
          turn={liveRunId === undefined ? undefined : liveTurns[liveRunId]}
          runIds={runIds}
          delegatedRunIds={[...allDelegatedRunIds]}
          handledRunIds={handledRunIds}
          runs={runs}
          projectId={detail?.room.project_id ?? null}
          onRetry={readOnly ? undefined : retryRun}
          retryBlockFor={retryBlockFor}
          onActionDecision={readOnly ? undefined : continueAfterDecision}
          footer={message.role === 'assistant' && summary ? summary : undefined}
        />}
        {/*
          Pending turns in one explicit delegation group share the latest
          visible group message, independent of Agent role.
          A turn with its own reply is rendered through that message instead.
        */}
        {includeAnchoredRuns && renderAnchoredRuns(message.id)}
        {/* A turn that wrote no main reply (it failed) keeps its summary after its own turn. */}
        {summary && (silent || message.role !== 'assistant') && <div className="flex w-full justify-start pr-6">{summary}</div>}
      </Fragment>
    )
  }

  const renderWithDelegatedGroups = <Item,>(
    items: readonly Item[],
    messageOf: (item: Item) => RoomMessage | undefined,
    render: (item: Item) => ReactNode,
  ) => {
    const rows: ReactNode[] = []
    let batch: RoomMessage[] = []
    const flush = () => {
      if (batch.length === 1) rows.push(renderMessage(batch[0]!, false))
      if (batch.length > 1) rows.push(
        <details key={`delegated-results:${batch[0]!.id}`} className="min-w-0 rounded-lg border border-border bg-muted/30 px-3 py-2">
          <summary className="cursor-pointer text-xs text-muted-foreground">
            {t('conversation_ui.surface.delegated_results_group', { count: batch.length })}
          </summary>
          <div className="mt-2 flex min-w-0 flex-col gap-2">{batch.map(message => renderMessage(message, false, false))}</div>
        </details>,
        ...batch.filter(message => summaryByAnchor.has(message.id)).map(message =>
          <Fragment key={`workspace-summary:${message.id}`}>{renderWorkspaceSummary(message)}</Fragment>),
      )
      batch = []
    }
    for (const item of items) {
      const message = messageOf(item)
      const ids = message ? messageRunIds(message) : []
      const liveRunId = ids.find(id => liveTurns[id])
      const turn = liveRunId === undefined ? undefined : liveTurns[liveRunId]
      if (message && isSilentFailure(message, runs, turn, handledRunIds) && !summaryByAnchor.has(message.id)
        && !liveRunAnchors.get(message.id)?.some(id => !currentTailIds.has(id))) continue
      if (message && canFoldDelegatedReply(message, ids, runs, turn, ids.some(id => allDelegatedRunIds.has(id)), handledRunIds)
        && !isWorkspaceIntegrationNotice(message) && !discussionNoticeOf(message) && !messageReference(message.metadata_json)
        && !decidableByViewer(metadataActionPreviews(message.metadata_json), userId).some(isInlineActionPreview)) {
        batch.push(message)
        if (liveRunAnchors.get(message.id)?.some(id => !currentTailIds.has(id))) {
          flush()
          rows.push(...(renderAnchoredRuns(message.id) ?? []))
        }
      } else {
        flush()
        rows.push(render(item))
      }
    }
    flush()
    return rows
  }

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
  const agentConfigurations = settingsDraft.configure(participantAgents.map(agent => {
    const catalog = backendCatalogs[agent.id]
    const backend = catalog?.binding ?? catalog?.options.find(option => option.usable !== false)
    const option = catalog?.options.find(candidate => candidate.runtime_profile_id === backend?.runtime_profile_id)
    return {
      id: agent.id,
      name: agent.name,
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
      onAdoptBackend: conversationId && backend && !readOnly && detail?.viewer_can_write && scope.actionRole !== 'worker' && scope.actionRole !== 'viewer' ? async (adopt_backend: ConversationBackendIdentity) => {
        setSavingSettings(current => current + 1)
        try {
          await agentsApi.adoptConversationBackend(agent.id, { session_id: conversationId, runtime_profile_id: backend.runtime_profile_id, adopt_backend }, scope)
          if (scope.signal?.aborted || activeSettingsScope.current !== scope || previousConversationId.current !== conversationId) return
          const next = await agentsApi.conversationBackends(agent.id, { ...scope, sessionId: conversationId })
          if (scope.signal?.aborted || activeSettingsScope.current !== scope || previousConversationId.current !== conversationId) return
          const options = next.options.find(option => option.runtime_profile_id === next.binding?.runtime_profile_id)?.session_config_options ?? []
          setSessionConfig(current => ({ ...current, [agent.id]: mergeSessionConfig(options, next.session_config ?? []) }))
          setLoadedBackendCatalogs(current => ({ ...current, [agent.id]: next }))
          window.dispatchEvent(new CustomEvent('conversation-settings-saved', { detail: { sessionId: conversationId, spaceId: scope.spaceId } }))
        } finally { setSavingSettings(current => current - 1) }
      } : undefined,
      onSwitchModelSource: conversationId && backend && !readOnly && detail?.viewer_can_write && scope.actionRole !== 'worker' && scope.actionRole !== 'viewer' ? async (model_source) => {
        setSavingSettings(current => current + 1)
        try {
          await agentsApi.switchConversationModelSource(agent.id, { session_id: conversationId, runtime_profile_id: backend.runtime_profile_id, model_source }, scope)
          if (scope.signal?.aborted || activeSettingsScope.current !== scope || previousConversationId.current !== conversationId) return
          const next = await agentsApi.conversationBackends(agent.id, { ...scope, sessionId: conversationId })
          if (scope.signal?.aborted || activeSettingsScope.current !== scope || previousConversationId.current !== conversationId) return
          const options = next.options.find(option => option.runtime_profile_id === next.binding?.runtime_profile_id)?.session_config_options ?? []
          setSessionConfig(current => ({ ...current, [agent.id]: mergeSessionConfig(options, next.session_config ?? []) }))
          setLoadedBackendCatalogs(current => ({ ...current, [agent.id]: next }))
          window.dispatchEvent(new CustomEvent('conversation-settings-saved', { detail: { sessionId: conversationId, spaceId: scope.spaceId } }))
        } finally { setSavingSettings(current => current - 1) }
      } : undefined,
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
    <div data-conversation-shortcut-scope className="flex min-h-0 flex-1 flex-col">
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
      <Conversation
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
        {hasOlderMessages && (
          <div className="text-center">
            <Button variant="outline" size="sm" onClick={() => void loadOlderMessages()}>{t('conversation_ui.surface.load_older')}</Button>
          </div>
        )}
        {!messagesLoading && messages.length === 0 && !liveRunAnchors.has(null) && (
          <p className="py-12 text-center text-sm text-muted-foreground">{emptyHint ?? t('conversation_ui.surface.no_messages')}</p>
        )}
        {renderWithDelegatedGroups(timelineItems, item => item.kind === 'message' ? item.message : undefined, item => item.kind === 'message'
          ? renderMessage(item.message)
          : (
            <DiscussionGroup
              key={`discussion:${item.discussionId}:${item.messages[0]!.id}`}
              discussionId={item.discussionId}
              segment={item.segment}
              latest={lastSegment.get(item.discussionId) === item.segment}
              discussion={discussions[item.discussionId]}
              detail={discussionDetails[item.discussionId]}
              warnPct={quota?.warn_pct}
              messages={item.messages}
              agents={labelAgents}
              onStop={readOnly ? undefined : stopDiscussion}
              onExtend={!readOnly && detail?.viewer_can_write ? extendDiscussion : undefined}
              onContinueAnyway={!readOnly && detail?.viewer_can_write ? continuePastQuota : undefined}
            >
              {renderWithDelegatedGroups(item.messages, message => message, renderMessage)}
              {lastSegment.get(item.discussionId) === item.segment && uniqueIds((discussionDetails[item.discussionId]?.waves ?? [])
                .flatMap(wave => wave.run_ids))
                .filter(runId => !repliedRunIds.has(runId) && !placedRunIds.has(runId) && !refusedRuns.has(runId))
                .map(renderAgentTurn)}
            </DiscussionGroup>
          ))}
        {renderAnchoredRuns(null)}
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
          {currentTail.map(renderAgentTurn)}
          {pendingConversation && (
            <ConversationPendingWork
              work={pendingWork}
              agentName={agentId => labelAgents.find(agent => agent.id === agentId)?.name}
            />
          )}
        </ConversationContent>
        <ConversationScrollButton className="absolute bottom-3 left-1/2 -translate-x-1/2" />
      </Conversation>
      <ConversationActivity
        key={`activity:${conversationId ?? roomId}`}
        sessionId={conversationId}
        runs={activityRuns}
        turns={liveTurns}
        agentName={agentNameForRun}
        allowCommands={!readOnly}
        onChanged={run => setRuns(current => (conversationId && run.session_id && run.session_id !== conversationId ? current : { ...current, [run.id]: run }))}
      />
      {collaborationReminder && <ConversationCollaborationReminder key={reminderDismissalKey}
        message={collaborationReminder} dismissalKey={reminderDismissalKey} />}
      {!readOnly && <div data-conversation-composer className={compact ? 'min-h-0 max-h-[calc(45dvh-var(--composer-clearance,0px))] shrink-0 overflow-y-auto overscroll-contain space-y-2 border-t border-border p-3' : 'space-y-1.5 border-t border-border bg-card px-3 py-1.5 lg:space-y-3 lg:px-5 lg:py-3'}>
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
        {conversationId && (managerAgentId || chair?.chair_unavailable) && <p className="truncate text-xs text-muted-foreground">
          {chair?.chair_unavailable || !agentName(managerAgentId)
            ? t('conversation_ui.participants.chair_unavailable')
            : t('conversation_ui.participants.chair', { name: agentName(managerAgentId) })}
        </p>}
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
          editor={<RoomMessageComposer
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
          />}
          controls={(
            <>
              <ConversationUsage key={`${userId}:${quotaSpaceId}:${roomId}:${conversationId}`} quota={quota} selectedAgents={addressedAgentIds} agents={participantAgents} scope={{...scope,spaceId:quotaSpaceId??scope.spaceId}} userId={userId??''} onRefresh={refreshQuota}/>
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
                    onSettingsOpenChange: settingsDraft.onOpenChange,
                    draftId: executionPreflight.props.draftId ?? draftId,
                    onConversationCreated: conversation => {
                      draftPromotedTo.current = conversation.id
                      executionPreflight.props.onConversationCreated?.(conversation)
                    },
                  })
                : <ConversationAgentSessionConfigs agents={agentConfigurations} open={settingsDraft.open} onOpenChange={settingsDraft.onOpenChange} disabled={settingsLocked} executionActive={executionActive} quotaAutoContinue={quotaAutoContinue} />}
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
  )
}

function isSettledRoomReply(message: RoomMessage): boolean {
  const status = message.metadata_json?.status
  return message.role === 'assistant' && typeof status === 'string'
    && status !== 'waiting_for_review' && isTerminalRunStatus(status)
}

function RoomMessageView({
  message, compact, picked, pickable, onPickedChange,
  viewerUserId, agents, humans, turn, runIds, delegatedRunIds, handledRunIds, runs, projectId, onRetry, retryBlockFor, onActionDecision, footer,
}: {
  message: RoomMessage
  compact: boolean
  /** Selected to be copied elsewhere. */
  picked: boolean
  /**
   * Whether it may be picked at all. False for a conversation that does not
   * exist yet: a reference names the conversation its messages came from, and
   * there is no transcript to select from before a draft has been opened.
   * False too for the server's own failure or pause notice.
   */
  pickable: boolean
  onPickedChange: (picked: boolean) => void
  viewerUserId: string | null
  agents: Array<{ id: string; name: string; kind?: string }>
  humans: SpaceMember[]
  /** The turn this reply came from, when one is held for it. */
  turn?: RunTurn
  runIds: string[]
  runs: Record<string, Run>
  projectId?: string | null
  /** Child Runs an Agent delegated: shown live, never retried as a recipient. */
  delegatedRunIds: string[]
  /** Failed Runs whose work somebody else has (see handledFailures). */
  handledRunIds: ReadonlySet<string>
  onRetry?: (runId: string) => Promise<void>
  retryBlockFor?: (runId: string) => 'completed' | 'unsettled' | undefined
  onActionDecision?: (preview: ChatActionPreview, action: ActionDecision) => Promise<void>
  /** The request group's workspace summary, in this reply's own column. */
  footer?: ReactNode
}) {
  const { t } = useAppTranslation()
  const mine = message.role === 'user'
  const system = message.role === 'system'
  const human = humans.find(member => member.user_id === message.user_id)
  const label = system
    ? t('conversation_ui.surface.execution')
    : mine
    ? (message.author_display_name || human?.display_name || (message.user_id === viewerUserId ? t('conversation_ui.surface.you') : t('conversation_ui.surface.person')))
    : agents.find(agent => agent.id === message.sender_agent_id)?.name ?? t('conversation_ui.surface.agent')
  // Explicit delegation only: parent_run_id alone also marks serial queueing.
  const delegated = message.role === 'assistant' && runIds.some(id => delegatedRunIds.includes(id))
  const foldReply = canFoldDelegatedReply(message, runIds, runs, turn, delegated, handledRunIds)
  const previews = metadataActionPreviews(message.metadata_json)
  const previewRunId = message.run_id ?? (runIds.length === 1 ? runIds[0] : null)
  // The reply's producing launch, recorded when it was saved: before its turn
  // loads, and after the saved text replaces the streamed one, its output
  // links still open that launch's files only.
  const replyOutputRef = messageOutputRef(message.metadata_json)
  const notice = roomRunNotice(message, runs)
  const reply = notice ? (turn
    ? <ConversationTurn turn={noticeTurn(turn, notice)} className="max-w-none" />
    : <p className="text-sm">{notice.kind === 'failed' ? runFailureText(t, notice.error_code, notice.detail)
      : t(message.metadata_json?.attention_kind === 'authorization' ? 'conversation_ui.turn.review_authorization' : 'conversation_ui.turn.review')}</p>) : <>
    <ConversationInputPartsView parts={message.input_parts} text={message.content} />
    {isWorkspaceIntegrationNotice(message)?<WorkspaceIntegrationNotice message={message}/>:turn
      ? <ConversationTurn turn={settledTurn(turn, turn.state, message.content, replyOutputRef)!} className="max-w-none" />
      : mine ? <ConversationUserText text={message.content} />
      : message.content && (previewRunId && !system ? <ConversationFilePreview key={previewRunId} runId={previewRunId}><MarkdownOutputScope outputRef={replyOutputRef ?? undefined}><MessageResponse>{message.content}</MessageResponse></MarkdownOutputScope></ConversationFilePreview> : <MessageResponse>{message.content}</MessageResponse>)}
  </>
  return (
    // Who said it has to be readable at a glance in a column of mixed-language
    // text, so the two sides differ in alignment, fill and edge at once.
    <div
      className={`group ${mine ? 'flex justify-end pl-6' : 'flex w-full justify-start lg:pr-6'} ${picked ? 'bg-accent/40' : ''}`}
      data-role={system ? 'system' : mine ? 'user' : 'agent'}
      data-message-id={message.id}
    >
      {pickable && (
        // Shown on hover, or whenever anything is picked, so the transcript
        // reads as a transcript until somebody wants to take something out of
        // it. `mine` bubbles sit on the right, so the control leads there too.
        <label className={`flex shrink-0 items-start pt-2 ${mine ? 'order-last pl-2' : 'pr-2'} ${picked ? '' : 'opacity-0 focus-within:opacity-100 group-hover:opacity-100'}`}>
          <input
            type="checkbox"
            checked={picked}
            aria-label={t('conversation_ui.surface.pick_message')}
            onChange={event => onPickedChange(event.target.checked)}
          />
        </label>
      )}
      <div className={`min-w-0 ${mine ? (compact ? 'max-w-full' : 'max-w-[82%]') : 'w-full max-w-none'}`}>
        <div className={system
          ? 'min-w-0 max-w-full rounded-lg border border-dashed border-border bg-muted/30 px-3 py-2 text-muted-foreground'
          : mine
          ? 'min-w-0 max-w-full rounded-2xl rounded-br-sm bg-accent px-4 py-3 text-foreground'
          : 'w-fit min-w-0 max-w-full rounded-2xl rounded-bl-sm bg-muted/40 px-3 py-2'}>
          <div className="mb-1 flex min-w-0 items-center gap-2 text-[11px] font-medium text-muted-foreground">
            {!mine && <Bot className="size-3.5 shrink-0" />}
            <span className="truncate">{label}</span>
            <time dateTime={message.created_at} title={formatDateTime(message.created_at)} className="min-w-0">
              {formatConversationTimestamp(message.created_at)}
            </time>
          </div>
          {/*
            An Agent reply is its turn, when one is held: the reply with the
            work that produced it folded above. A plain bubble cannot show that.

            The state is the turn's own. The server decides it in one place
            (`turnReadModel.turnState`) with facts a client does not have — that
            a `degraded` Run still carries a usable reply, that a chat Run
            reaches `succeeded` before its reply is written — and re-deriving it
            here from the Run's status produces a second, worse answer. Only the
            prose is replaced, with what was actually saved.
          */}
          {foldReply ? <details>
            <summary className="cursor-pointer text-xs text-muted-foreground">{t('conversation_ui.surface.delegated_result')}</summary>
            <div className="mt-2">
              {reply}
              <ActionPreviewCards previews={previews.filter(preview => !isInlineActionPreview(preview))} viewerUserId={viewerUserId} />
            </div>
          </details> : reply}
          {message.metadata_json?.awaiting_answer && <AwaitingAnswerMarker />}
          <ActionPreviewCards
            previews={foldReply ? previews.filter(isInlineActionPreview) : previews}
            viewerUserId={viewerUserId}
            onDecision={onActionDecision}
            testId={`previews-${message.id}`}
          />
        </div>
        {runIds.filter(runId => runs[runId] && !handledRunIds.has(runId)).map(runId => (
          <ConversationRunControls
            key={runId}
            runId={runId}
            run={runs[runId]}
            projectId={projectId}
            onRetry={delegatedRunIds.includes(runId) ? undefined : onRetry}
            retryBlocked={retryBlockFor?.(runId)}
            showStatus={false}
            workspaceSummary={false}
            turnSettled={(message.run_id === runId && isSettledRoomReply(message))
              || (turn?.run_id === runId && (turn.state === 'done' || turn.state === 'failed'))}
            // If a saved Agent reply ever names several Runs, keep each
            // reply-side control explicitly attributed to its Agent.
            agentLabel={runIds.length > 1 ? agents.find(agent => agent.id === runs[runId]?.agent_id)?.name ?? t('conversation_ui.surface.agent') : undefined}
          />
        ))}
        {footer && <div className="mt-2">{footer}</div>}
      </div>
    </div>
  )
}

/**
 * An Agent turn in progress, as its own message. The Agent speaks here, not
 * under the person's message. Do not put the Run's badge, link, status, or
 * streaming text under the person: while the Agent works there is then no
 * Agent-side bubble, and after it replies the status stays under the person.
 */
function RoomAgentTurn({ runId, sessionId, spaceId, turn, agentName, delegatedBy, run, withheld = false, projectId, onRetry, retryBlocked }: {
  runId: string
  sessionId: string | null
  spaceId?: string
  /** The turn was refused to this viewer, so there is none to wait for. */
  withheld?: boolean
  turn?: RunTurn
  agentName?: string
  delegatedBy?: string
  run?: Run
  projectId?: string | null
  onRetry?: (runId: string) => Promise<void>
  retryBlocked?: 'completed' | 'unsettled'
}) {
  const { t } = useAppTranslation()
  const waitingForAgents = run?.status === 'waiting_for_dependency'
  const waiting = !run || run.status === 'queued' || waitingForAgents
  useAttentionViewing(spaceId, sessionId, {
    ready: !waiting && !withheld,
    results: turn?.result_version ? [{ run_id: runId, ...turn.result_version }] : [],
  })
  const hasWork = run?.started_at && turn?.parts.some(part => part.type !== 'reasoning' && part.type !== 'action_preview'
    && (part.type !== 'text' || Boolean(part.text.trim())))
  // Until the first output, the name, working indicator and stop action can share a line.
  const inline = !delegatedBy && !turn?.model_selection && !turn?.parts.length
    && (run?.status === 'queued' || (run?.status === 'running' && turn?.state === 'working'))
  return (
    <div className="group flex w-full justify-start lg:pr-6" data-role="agent" data-testid={`turn-${runId}`}>
      <div className={`w-full min-w-0 ${inline ? 'max-lg:flex max-lg:flex-wrap max-lg:items-center max-lg:gap-x-2 max-lg:[&>*]:my-0 max-lg:[&>*]:w-auto max-lg:[&>:last-child]:ml-auto' : ''}`}>
        <div className="mb-1 flex min-w-0 items-center gap-2 text-[11px] font-medium text-muted-foreground">
          <Bot className="size-3.5 shrink-0" />
          <span className="truncate">{agentName ?? t('conversation_ui.surface.agent')}</span>
          {delegatedBy && <span className="shrink-0 font-normal">{t('conversation_ui.surface.delegated_by', { name: delegatedBy })}</span>}
        </div>
        {waiting && <p className="text-sm text-muted-foreground">
          {waitingForAgents ? t(hasWork ? 'conversation_ui.surface.waiting_agents' : 'conversation_ui.surface.waiting_previous')
            : run?.status === 'queued' ? t(queuedRunLabel(turn)) : t('conversation_ui.surface.checking')}
        </p>}
        {waitingForAgents && turn && hasWork && (
          <details className="mt-1">
            <summary data-conversation-disclosure className="w-fit cursor-pointer rounded px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground">
              {t('conversation_ui.surface.work_before_wait')}
            </summary>
            <div className="mt-1">
              <ConversationTurn turn={turn} className="max-w-none" paused />
            </div>
          </details>
        )}
        {!waiting && (turn
          ? <ConversationTurn turn={turn} className="max-w-none" />
          // A summary-only Run's turn is never read, and a refused one is not
          // read again, so nothing is loading: say that its work is withheld
          // rather than wait for it forever.
          : <p className="text-sm text-muted-foreground">{withheld || !turnReadable(run) ? t('conversation_ui.surface.details_withheld')
            : ['failed', 'succeeded', 'degraded', 'cancelled', 'orphaned'].includes(run.status) ? t('conversation_ui.surface.loading_result') : t('conversation_ui.surface.starting')}</p>)}
        {run && <ConversationRunControls runId={runId} run={run} projectId={projectId} onRetry={onRetry} retryBlocked={retryBlocked} turnFailed={turn?.state === 'failed'} turnSettled={turn?.state === 'done' || turn?.state === 'failed'} showStatus={false} workspaceSummary={false} />}
      </div>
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

/**
 * The full newest page is authoritative from its first overlap with the
 * loaded transcript. Keep the older prefix and take the page in server order.
 * A disjoint page starts a fresh window so paging cannot skip a gap.
 */
export function mergeMessages(current: readonly RoomMessage[], incoming: readonly RoomMessage[]): RoomMessage[] {
  const freshIds = new Set(incoming.map(message => message.id))
  const overlap = current.findIndex(message => freshIds.has(message.id))
  return overlap > 0 ? [...current.slice(0, overlap), ...incoming] : [...incoming]
}

function uniqueMessages(messages: RoomMessage[]): RoomMessage[] {
  const seen = new Set<string>()
  return messages.filter(message => {
    if (seen.has(message.id)) return false
    seen.add(message.id)
    return true
  })
}


/** Reuse the same settled-reply rule for both levels of disclosure. */
function canFoldDelegatedReply(message: RoomMessage, runIds: string[], runs: Record<string, Run>, turn: RunTurn | undefined, delegated: boolean, handled: ReadonlySet<string>) {
  return message.role === 'assistant' && delegated && !message.metadata_json?.awaiting_answer
    && !runIds.some(id => {
      const run = runs[id]
      return run && !handled.has(id) && (!isTerminalRunStatus(run.status) || ['failed', 'cancelled', 'orphaned', 'waiting_for_review'].includes(run.status))
    })
    && (runIds.some(id => handled.has(id)) || (turn ? turn.state === 'done' : runIds.some(id => ['succeeded', 'degraded'].includes(runs[id]?.status))))
}

/** The server's own failure or pause text under this Agent's name, if that is what the message is. */
function roomRunNotice(message: RoomMessage, runs: Record<string, Run>): RunNotice | null {
  const run = message.run_id ? runs[message.run_id] : undefined
  const code = run?.status === 'failed' ? run.error_json?.error_code : null
  return runNotice(message, typeof code === 'string' ? code : null)
}

/** A turn that never recorded its failure tells it from the notice; anything else it has is kept. */
function noticeTurn(turn: RunTurn, notice: RunNotice): RunTurn {
  if (notice.kind !== 'failed' || turnFailure(turn)) return turn
  return { ...turn, parts: [...turn.parts, { type: 'diagnostic', level: 'error', text: notice.detail, error_code: notice.error_code,
    index: turn.parts.reduce((max, part) => Math.max(max, part.index), -1) + 1 }] }
}

/** A handled failure that left nothing to read: no reply, nothing said, nothing to decide. */
function isSilentFailure(message: RoomMessage, runs: Record<string, Run>, turn: RunTurn | undefined, handled: ReadonlySet<string>) {
  return Boolean(message.run_id && handled.has(message.run_id)) && roomRunNotice(message, runs)?.kind === 'failed'
    && !message.metadata_json?.awaiting_answer && !metadataActionPreviews(message.metadata_json).some(isInlineActionPreview)
    && !turn?.parts.some(part => part.type === 'text' && part.text.trim())
}

/** A failed attempt without a proposal can live with the settled reply's execution details. */
function isInlineActionPreview(preview: ChatActionPreview): boolean {
  return preview.status !== 'failed' || Boolean(preview.proposal_id)
}

function metadataActionPreviews(metadata: Record<string, unknown> | null | undefined): ChatActionPreview[] {
  const value = metadata?.action_previews
  return Array.isArray(value) ? value as ChatActionPreview[] : []
}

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
