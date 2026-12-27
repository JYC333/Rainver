import { directSource, PREVIEW_MESSAGES, type OpeningDirect } from '../conversation/openingHistory'
import {
  conversationPageTicket, invalidateConversationPages, isConversationAccessRefusal,
  isCurrentConversationPageTicket, messageFingerprint, readConversationPage, storeConversationPage,
} from '../../lib/conversationPageCache'
import { sessionEpoch } from '../../lib/sessionResidue'
import { runtimeChoiceOptions } from '../conversation/runtimeChoiceLabels'
import { fitDirectChatViewport } from '../conversation/mobile/useMobileConversation'
import { spacePath } from '../../core/navigation'
import { mergeAbortSignals, untilAborted } from '../../lib/mergeAbortSignals'
import { useConversationSettings } from '../conversation/useConversationSettings'
import { useAttentionViewing } from '../agent_work/AgentAttentionProvider'
import { useLocalActivityReporter } from '../agent_work/useLocalActivity'
import { ConversationScope, useConversationScope } from '../conversation/ConversationScope'
import { useRefusedRuns, useShownRuns } from '../runs/shownRuns'
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { ConversationLink as Link } from '../conversation/ConversationScope'
import { agentsApi, hostsApi, runsApi, sessionsApi } from '../../api/client'
import { isCommandOutcomeUnknown, isTurnStreamInterruption, readTurnReply, submitChatTurn, turnMayHaveReply, TurnReplyRefusedError } from '../../api/conversation'
import type {
  AgentOut,
  ChatActionPreview,
  ConversationBackendBinding,
  ConversationBackendCatalog,
  ConversationBackendOption,
  Message,
  RoomMessage,
  RunTurn,
} from '../../types/api'
import { ConversationView } from '../conversation/ConversationView'
import {
  ConversationAgentSessionConfigs,
  isModelListTemporarilyUnavailable,
  mergeSessionConfig,
  sessionConfigKey,
  type SessionConfigSelection,
} from '../conversation/ConversationSessionConfig'
import { isTransientCatalogReadFailure, useBoundedModelListRecovery } from '../conversation/useModelListRecovery'
import { runFailureText, turnFailureNote } from '../conversation/runFailureText'
import { brokenSettlement, failedSettlement, messageOutputRef, readBackTurnState, refusedReplySettlement, settledTurn } from '../conversation/settledTurn'
import { useLocalClock } from '../../lib/useLocalDay'
import { errMsg } from '../../lib/utils'
import { useAppTranslation } from '../../i18n'
import { useSpace } from '../../contexts/SpaceContext'
import { Button } from '../../components/ui/button'
import { Select } from '../../components/ui/select'
import { ConfirmDialog } from '../../components/ui/dialog'
import type { ConversationInputPart } from '@rainver/protocol'
import { ConversationGitContext } from '../conversation/ConversationGitContext'
import { withPastedText } from '../conversation/ConversationDraftEditor'
import { useConversationDraft, type VersionedConversationDraft } from '../conversation/useConversationDraft'
import { ChatTranscript, type ChatFrame, type ChatMessage } from './ChatTranscript'
import {isWorkspaceIntegrationNotice} from '../conversation/WorkspaceIntegrationNotice'
import {usePeriodicRefresh} from '../../hooks/usePeriodicRefresh'

/**
 * How far back a reload reads turns for.
 *
 * Every read is a `loadRunTurn`, so this is what keeps opening a long
 * conversation from fanning out one request per reply. Older replies render
 * as prose.
 */
const HISTORY_TURN_READS = 20

const emptyText = () => ''
const sameText = (text: string) => text
const replaceText = (_current: string, text: string) => text

const STREAM_PLACEHOLDER_PREFIX = 'stream:'
const RETRY_STREAM_PLACEHOLDER_PREFIX = 'retry-stream:'
const turnText = (turn: RunTurn | null) =>
  turn?.parts.filter(part => part.type === 'text').map(part => part.text).join('') ?? ''

/** Consecutive connections without news before a followed turn says so once. */
const INTERRUPTION_NOTICE_AFTER = 3
/**
 * Different submissions whose outcome is unknown that one panel keeps a key
 * for. At the limit a new submission is refused, not an old key dropped: a
 * dropped key would let its submission run a second time when sent again.
 */
const MAX_UNCONFIRMED_SUBMISSIONS = 8

/**
 * Runs that may still be working when a conversation is opened: for each of
 * the person's messages, its newest Run — its own, or its latest retry — when
 * no reply names it. Newest message first.
 *
 * Every message is a candidate, not only the last. A retry of an earlier
 * failed turn is recorded on that earlier message, and a turn held on quota
 * hands the conversation back, so a later message can have its reply while an
 * earlier one's Run is still going.
 */
function unrepliedRunIds(rows: readonly Message[]): string[] {
  const replied = new Set(rows.flatMap(row => row.role === 'assistant' && row.run_id ? [row.run_id] : []))
  return rows.flatMap(row => {
    const runId = row.role === 'user' ? uniqueRunIds(row.run_id, row.metadata_json?.retry_run_ids).at(-1) : undefined
    return runId && !replied.has(runId) ? [runId] : []
  }).reverse()
}

/** Whether a followed turn holds the composer: a quota hold hands the conversation back. */
const holdsWhile = (turn: RunTurn | null) => !(turn?.state === 'blocked' && turn.blocked_on === 'quota')

/** A saved reply's cards and produced files, as the message shows them. */
function replyExtras(reply: Message): Pick<ChatMessage, 'actionPreviews' | 'artifactRefs' | 'gmailResult' | 'outputRef'> {
  return {
    outputRef: messageOutputRef(reply.metadata_json) ?? undefined,
    gmailResult: reply.metadata_json?.gmail_result === true,
    actionPreviews: Array.isArray(reply.metadata_json?.action_previews) ? reply.metadata_json.action_previews as ChatActionPreview[] : undefined,
    artifactRefs: Array.isArray(reply.metadata_json?.artifact_refs) ? reply.metadata_json.artifact_refs.filter((value): value is string => typeof value === 'string') : undefined,
  }
}

const isStreamPlaceholderId = (id: string) => id.startsWith(STREAM_PLACEHOLDER_PREFIX) || id.startsWith(RETRY_STREAM_PLACEHOLDER_PREFIX)

/**
 * What the panel may show of a message now. Once the Run is refused, whoever on the page was, its turn and state go; a
 * message the conversation saved keeps its words, which are the conversation's to give, and one made of the turn alone goes.
 */
function readable(message: ChatMessage): ChatMessage[] {
  if (!message.access?.aborted) return [message]
  if (!message.id || isStreamPlaceholderId(message.id)) return []
  const kept = withheld.get(message) ?? { ...message, turn: null, error: undefined, access: undefined }
  withheld.set(message, kept)
  return [kept]
}
/** An ended access stays ended: one object for as long as the message is held, so later frames do not draw its row again. */
const withheld = new WeakMap<ChatMessage, ChatMessage>()

type ChatRequestBody = Parameters<typeof agentsApi.chat>[1]

/** A first message sent without hearing back, as it was sent: sending it again reuses its key. */
interface UnconfirmedRequest {
  body: ChatRequestBody
  text: string
  parts: ConversationInputPart[]
  paste: string
  draft: VersionedConversationDraft<string>
}

interface BackendChoice {
  key: string
  label: string
  backend: ConversationBackendBinding
  usable: boolean
  reason?: string | null
}

/**
 * Streamed Chat Run surface for the space's Personal Assistant. Each turn uses
 * the canonical Run pipeline and terminates in assistant_message.v1. The active
 * session id is reflected in the URL by the parent
 * so a refresh can reload persisted messages through the sessions API.
 */
export default function ChatPanel(props: Parameters<typeof ChatPanelContent>[0]) {
  const { userId, spaces } = useSpace()
  const [destination, setDestination] = useState({ requested: props.initialSessionId, accepted: undefined as string | undefined, epoch: 0 })
  if (destination.requested !== props.initialSessionId) {
    setDestination({ requested: props.initialSessionId, accepted: undefined, epoch: destination.epoch + (props.initialSessionId === destination.accepted ? 0 : 1) })
  }
  // Told through a ref: a parent that passes another function on each render gives the transcript no new command.
  const tellSession = useRef(props.onSessionChange)
  tellSession.current = props.onSessionChange
  const sessionChanged = useCallback((sessionId: string) => {
    setDestination(current => ({ ...current, accepted: sessionId }))
    tellSession.current?.(sessionId)
  }, [])
  const actionRole = spaces.find(space => space.id === props.agent.space_id)?.role ?? 'member'
  return <ConversationScope key={`${props.agent.space_id}:${props.agent.id}:${destination.epoch}:${userId}:${actionRole}`} spaceId={props.agent.space_id} actionUserId={userId} actionRole={actionRole}>
    <ChatPanelContent {...props} onSessionChange={sessionChanged} />
  </ConversationScope>
}

function ChatPanelContent({
  openingHistory,
  agent,
  initialDraft,
  initialSessionId,
  onSessionChange,
  projectId,
  onMessagesDisplayed,
  onReadError,
  pendingControls,
}: {
  openingHistory?: OpeningDirect
  agent: AgentOut
  onMessagesDisplayed?: (ids: string[]) => void
  onReadError?: (error: unknown) => void
  initialDraft?: string | null
  initialSessionId?: string | null
  onSessionChange?: (sessionId: string) => void
  projectId?: string
  pendingControls?: ReactNode
}) {
  const scope = useConversationScope()
  const shownRuns = useShownRuns(scope)
  const { userId } = useSpace()
  const { t } = useAppTranslation()
  const [heldMessages, setMessages] = useState<ChatMessage[]>([])
  /** Read back on opening: Runs of person messages whose turn failed with no reply, and the access each was read under. */
  const [heldFailedTurns, setUnrepliedFailedTurns] = useState<{ turn: RunTurn; access: AbortSignal }[]>([])
  // Everything below, what is reported as read and what holds the composer included, stands on what may be shown now.
  const refusedRuns = useRefusedRuns(shownRuns)
  const messages = useMemo(() => heldMessages.flatMap(readable), [heldMessages, refusedRuns]) // eslint-disable-line react-hooks/exhaustive-deps -- a refusal ends an access held in a message
  const unrepliedFailedTurns = useMemo(() => heldFailedTurns.flatMap(({ turn, access }) => access.aborted ? [] : [turn]), [heldFailedTurns, refusedRuns]) // eslint-disable-line react-hooks/exhaustive-deps -- likewise
  const [sessionId, setSessionId] = useState<string | undefined>(initialSessionId ?? undefined)
  const draftDestination = `direct:${agent.id}:${projectId ?? ''}:${sessionId ?? 'new'}`
  const {
    value: input,
    pastedText,
    setPastedText,
    parts: inputParts,
    setValue: changeInput,
    setParts: changeInputParts,
    draftRef: draftInputRef,
    beginSubmission,
  } = useConversationDraft({
    destination: draftDestination,
    initialValue: emptyText,
    textOf: sameText,
    withText: replaceText,
    sessionId,
    flushOnUnmount: true,
  })
  const [sending, setSending] = useState(false)
  const [awaitingReceipt, setAwaitingReceipt] = useState(false)
  // The source Space and conversation's Agent Work row shows a send until the server answers it.
  const reportActivity = useLocalActivityReporter()
  const [savingSettings, setSavingSettings] = useState(false)
  const [loadingHistory, setLoadingHistory] = useState(Boolean(initialSessionId))
  // A streaming placeholder has a client-only id; the stored reply reports itself once it arrives.
  useAttentionViewing(agent.space_id, sessionId, useMemo(() => ({
    messages: messages.flatMap(message => message.id && !isStreamPlaceholderId(message.id) ? [{ id: message.id, content: message.content }] : []),
    results: [...unrepliedFailedTurns, ...messages.flatMap(message => message.turn ? [message.turn] : [])]
      .flatMap(turn => turn.result_version ? [{ run_id: turn.run_id, ...turn.result_version }] : []),
    ready: !loadingHistory,
  }), [messages, unrepliedFailedTurns, loadingHistory]))
  // The end is on screen first and what is above it follows, as in a Room (`ConversationSurface`).
  const wholeHistory = useDeferredValue(!loadingHistory, false) && !loadingHistory
  useEffect(() => {
    if (wholeHistory) onMessagesDisplayed?.(messages.flatMap(message => message.id ? [message.id] : []))
  }, [wholeHistory, messages, onMessagesDisplayed])
  const readErrorRef = useRef(onReadError)
  readErrorRef.current = onReadError
  const [backendOptions, setBackendOptions] = useState<ConversationBackendOption[]>([])
  const [backend, setBackend] = useState<ConversationBackendBinding | null>(null)
  const [catalogError, setCatalogError] = useState<string | null>(null)
  const [loadingBackends, setLoadingBackends] = useState(true)
  const [projectDraft, setProjectDraft] = useState(false)
  const beforeFirstSend = !sessionId || projectDraft
  const [allowQuotaModelSwitch, setAllowQuotaModelSwitch] = useState(false)
  const [allowQuotaAutoContinue, setAllowQuotaAutoContinue] = useState(false)
  const [backendChange, setBackendChange] = useState<ConversationBackendCatalog['backend_change']>()
  const [savedSessionConfig, setSavedSessionConfig] = useState<SessionConfigSelection[]>([])
  const settingsDraft = useConversationSettings(scope)
  const [sessionConfig, setSessionConfig] = useState<SessionConfigSelection[]>([])
  const [hosts, setHosts] = useState<Awaited<ReturnType<typeof hostsApi.list>>['items']>([])
  const sharedDirect = !projectId && (!agent.note_grant || agent.note_grant.mode === 'off')
  const [restoreRequested, setRestoreWorkspace] = useState(false)
  const restoreWorkspace = sharedDirect && restoreRequested
  const [hostError, setHostError] = useState<string | null>(null)
  const autoSentRef = useRef(false)
  // Capture the session that was provided at mount time (via URL). Sessions
  // created during chat are already reflected in local state; re-fetching them
  // from the DB would wipe error messages that were never persisted.
  const externalSessionRef = useRef(initialSessionId)

  const catalogSeqRef = useRef(0)
  const savingSettingsRef = useRef(false)
  savingSettingsRef.current = savingSettings
  const catalogScopeKey = `${scope.actionUserId ?? userId ?? ''}:${agent.space_id}:${agent.id}:${projectId ?? ''}:${sessionId ?? 'draft'}:${scope.actionRole ?? ''}`
  const activeCatalogScopeKey = useRef(catalogScopeKey)
  activeCatalogScopeKey.current = catalogScopeKey
  const activeCatalogScope = useRef(scope)
  activeCatalogScope.current = scope

  const showCatalog = useCallback((catalog: ConversationBackendCatalog) => {
    catalogSeqRef.current += 1
    const selected = catalogBackend(catalog.options, catalog.binding)
    setCatalogError(null)
    setBackendOptions(catalog.options)
    setBackend(selected)
    setBackendChange(catalog.backend_change)
    setProjectDraft(catalog.project_draft === true)
    const option = catalog.options.find(candidate => candidate.runtime_profile_id === selected?.runtime_profile_id)
    setSavedSessionConfig(catalog.session_config ?? [])
    setAllowQuotaModelSwitch(catalog.allow_quota_model_switch ?? false)
    setAllowQuotaAutoContinue(catalog.allow_quota_auto_continue ?? false)
    setSessionConfig(mergeSessionConfig(option?.session_config_options ?? [], catalog.session_config ?? []))
  }, [])
  useEffect(() => {
    const seq = ++catalogSeqRef.current
    const targetScope = scope
    const controller = new AbortController()
    setCatalogError(null)
    catalogStateRef.current = { options: [], backend: null, saved: [] }
    setBackendOptions([])
    setBackend(null)
    setBackendChange(undefined)
    setSavedSessionConfig([])
    setSessionConfig([])
    setLoadingBackends(true)
    agentsApi.conversationBackends(agent.id, { ...scope,
      signal: mergeAbortSignals(scope.signal, controller.signal),
      spaceId: agent.space_id,
      sessionId: initialSessionId ?? undefined,
      ...(initialSessionId ? { catalog: 'local' as const } : {}),
      projectId,
    })
      .then(catalog => {
        if (!controller.signal.aborted && catalogSeqRef.current === seq && activeCatalogScope.current === targetScope) showCatalog(catalog)
      })
      .catch(error => {
        if (!controller.signal.aborted && catalogSeqRef.current === seq && activeCatalogScope.current === targetScope) {
          setCatalogError(errMsg(error))
          toast.error(errMsg(error))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingBackends(false)
      })
    return () => { controller.abort() }
  }, [agent.id, agent.space_id, initialSessionId, projectId, scope, userId, showCatalog])

  const catalogStateRef = useRef<{ options: ConversationBackendOption[]; backend: ConversationBackendBinding | null; saved: SessionConfigSelection[] }>({
    options: [], backend: null, saved: [],
  })
  catalogStateRef.current = { options: backendOptions, backend, saved: savedSessionConfig }

  const refreshOpenCatalog = useCallback(async (signal?: AbortSignal) => {
    const seq = ++catalogSeqRef.current
    const targetScope = scope
    const targetScopeKey = catalogScopeKey
    try {
      const catalog = await agentsApi.conversationBackends(agent.id, {
        ...scope,
        signal: mergeAbortSignals(scope.signal, signal),
        spaceId: agent.space_id,
        ...(sessionId ? { sessionId } : {}),
        projectId,
      })
      if (
        signal?.aborted
        || scope.signal?.aborted
        || catalogSeqRef.current !== seq
        || activeCatalogScope.current !== targetScope
        || activeCatalogScopeKey.current !== targetScopeKey
        || savingSettingsRef.current
      ) return
      const selected = catalogBackend(catalog.options, catalog.binding)
      const nextOption = catalog.options.find(candidate => candidate.runtime_profile_id === selected?.runtime_profile_id)
      const prev = catalogStateRef.current
      const prevOption = prev.options.find(candidate => candidate.runtime_profile_id === prev.backend?.runtime_profile_id)
      setCatalogError(null)
      setBackendOptions(catalog.options)
      setBackend(selected)
      setBackendChange(catalog.backend_change)
      setProjectDraft(catalog.project_draft === true)
      setSavedSessionConfig(catalog.session_config ?? [])
      setAllowQuotaModelSwitch(catalog.allow_quota_model_switch ?? false)
      setAllowQuotaAutoContinue(catalog.allow_quota_auto_continue ?? false)
      setSessionConfig(current => {
        const prevBaseline = mergeSessionConfig(prevOption?.session_config_options ?? [], prev.saved)
        const dirty = Boolean(prev.backend) && sessionConfigKey(current) !== sessionConfigKey(prevBaseline)
        return mergeSessionConfig(nextOption?.session_config_options ?? [], dirty ? current : catalog.session_config ?? [])
      })
    } catch (error) {
      if (
        signal?.aborted
        || scope.signal?.aborted
        || catalogSeqRef.current !== seq
        || activeCatalogScope.current !== targetScope
        || activeCatalogScopeKey.current !== targetScopeKey
        || savingSettingsRef.current
      ) return
      // Same-scope transient failures keep the current catalog and unsaved edits
      // so bounded backoff, focus, and manual Retry keep working. Access refusals
      // (401/403/404/4xx) clear held catalog state and stop recovery immediately.
      if (catalogStateRef.current.backend && isTransientCatalogReadFailure(error)) return
      catalogStateRef.current = { options: [], backend: null, saved: [] }
      setBackendOptions([])
      setBackend(null)
      setBackendChange(undefined)
      setSavedSessionConfig([])
      setSessionConfig([])
      setCatalogError(errMsg(error))
    }
  }, [agent.id, agent.space_id, sessionId, projectId, scope, catalogScopeKey])

  useEffect(() => {
    if (!settingsDraft.open) return
    const controller = new AbortController()
    void refreshOpenCatalog(controller.signal).catch(() => undefined)
    return () => { controller.abort() }
  }, [settingsDraft.open, refreshOpenCatalog])

  const selectedForRecovery = backendOptions.find(option => option.runtime_profile_id === backend?.runtime_profile_id)
  const selectedBoundService = Boolean(selectedForRecovery?.model_name) || selectedForRecovery?.model_sources?.current === 'service'
  const needsModelListRecovery = Boolean(
    !catalogError
    && selectedForRecovery
    && selectedForRecovery.usable !== false
    && !selectedBoundService
    && isModelListTemporarilyUnavailable(selectedForRecovery.session_config_options ?? [], { boundService: selectedBoundService, runtimeKey: selectedForRecovery.runtime_key }),
  )
  const modelListRecovery = useBoundedModelListRecovery({
    active: settingsDraft.open && !loadingBackends && !savingSettings,
    needsRecovery: needsModelListRecovery,
    identity: `${catalogScopeKey}:${backend?.runtime_profile_id ?? ''}`,
    retry: refreshOpenCatalog,
  })

  useEffect(() => {
    if (!backendOptions.some(option => option.host_bound)) {
      setHosts([])
      return
    }
    if (typeof hostsApi?.list !== 'function') {
      setHosts([])
      return
    }
    hostsApi.list(scope).then(response => setHosts(response.items)).catch(() => setHosts([]))
  }, [backendOptions, scope])

  useEffect(() => {
    const id = initialSessionId?.trim()
    if (!id) {
      setLoadingHistory(false)
      return
    }
    if (id !== externalSessionRef.current) {
      // Session was created during this conversation — history is in local state.
      return
    }
    let cancelled = false
    shownRuns.reopen()
    setLoadingHistory(true)
    setUnrepliedFailedTurns([])
    const key = openingHistory && scope.actionUserId && scope.spaceId && scope.actionRole ? {
      userId: scope.actionUserId, spaceId: scope.spaceId, role: scope.actionRole,
      roomId: directSource(agent.id), conversationId: id, readOnly: false,
    } : undefined
    const ticket = conversationPageTicket()
    const opening = key && openingHistory?.(key)
    let finished = false
    let refused = false
    const refuse = (error: unknown) => {
      if (cancelled || refused || !key || !isConversationAccessRefusal(error)) return
      refused = true
      invalidateConversationPages(key)
      setMessages([])
      // Its Runs are refused with it: whatever else is on the panel, such as a decision card, ends too.
      shownRuns.refuse()
      readErrorRef.current?.(error)
    }
    if (key && opening?.probe) {
      // Display only text until the authoritative read restores interactive
      // cards, turn state, read receipts and permission to send.
      opening.probe.then(rows => {
        if (cancelled || refused || finished || !isCurrentConversationPageTicket(ticket)) return
        const cached = readConversationPage(key)
        if (!cached) return
        if (rows.length !== 1 || rows[0]?.session_id !== id || cached.newest !== messageFingerprint(rows[0])) {
          invalidateConversationPages(key)
          return
        }
        // System notices and tool results need their complete presentation.
        const tail = cached.items.slice(-PREVIEW_MESSAGES)
        if (tail.every(m => m.role === 'user' || m.role === 'assistant')) {
          setMessages(tail.map(({ id, role, content }) => ({ id, role, content })))
        }
      }).catch(refuse)
    }
    const page = opening?.page ?? sessionsApi.messages(id, scope)
    page
      .then(async (rows: Message[]) => {
        if (cancelled || refused || scope.signal?.aborted || ticket.epoch !== sessionEpoch()) return
        finished = true
        if (key) storeConversationPage(key, { items: rows, hasOlder: false }, ticket)
        // Turns are read for the tail only. The fold is a reading affordance
        // for what a person is looking at when the page opens, and every
        // reply is one `loadRunTurn` — a long conversation would otherwise
        // fan out one uncapped request per reply on every reload.
        const foldFrom = Math.max(0, rows.length - HISTORY_TURN_READS)
        const history: ChatMessage[] = rows.map((m, index) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          systemMessage: m.role === 'system' ? m as RoomMessage : undefined,
          inputParts: m.input_parts,
          ...replyExtras(m),
          runId: m.run_id ?? undefined,
          runIds: uniqueRunIds(m.run_id, m.metadata_json?.retry_run_ids),
          turnReading: index >= foldFrom && m.role === 'assistant' && Boolean(m.run_id && shownRuns.access(m.run_id)),
        }))
        setSessionId(id)
        setMessages(history)
        // Saved prose is already readable. Sending still waits for the live
        // decision state, including paused turns that have a saved reply.
        const turns = new Map<string | undefined, Pick<ChatMessage, 'access' | 'turn'>>()
        const replies = Promise.all(history.slice(foldFrom).map(async message => {
          const runId = message.role === 'assistant' ? message.runId : undefined
          const access = runId ? shownRuns.access(runId) : null
          if (!runId || !access) return
          await untilAborted([scope.signal, access], signal => runsApi.turn(runId, { ...scope, signal }), turn => {
            turns.set(message.id, { access, turn: settledTurn(turn, readBackTurnState(turn.state, turn.blocked_on), message.content, message.outputRef) })
          }).catch(() => undefined)
        }))
        // A person's message with no reply yet: its turn may still be running,
        // and nothing else on this page would show it or its reply. What the
        // server says about each candidate decides, read for the newest few:
        // a failed turn wrote no reply and keeps its existing presentation,
        // and anything else is followed. A read that only broke is followed
        // too — the stream reads the turn again — while a refused one is not
        // this viewer's to follow, for this panel or any control on it; nor
        // is one any of those was refused while the others were being read.
        const unreplied = unrepliedRunIds(rows).slice(0, HISTORY_TURN_READS)
        const pendingRuns = new Map<string, { runId: string; access: AbortSignal; turn: RunTurn | null }>()
        const pending = Promise.all(unreplied.map(async runId => {
          const access = shownRuns.access(runId)
          if (!access) return
          const found = (turn: RunTurn | null) => { pendingRuns.set(runId, { runId, access, turn }) }
          await shownRuns.ask(runId, scope, within => runsApi.turn(runId, within), found)
            .catch(error => { if (isTurnStreamInterruption(error)) found(null) })
        }))
        await Promise.all([replies, pending])
        const candidates = unreplied.flatMap(runId => { const target = pendingRuns.get(runId); return target && !target.access.aborted ? [target] : [] })
        const unsettled = candidates.filter(target => target.turn?.state !== 'failed')
        if (cancelled || refused) return
        setMessages(current => current.map(message =>
          message.turnReading || turns.has(message.id) ? { ...message, turnReading: false, ...turns.get(message.id) } : message))
        // A failed turn without a reply has nothing to show it but its Run's
        // controls, which say why a completed Run is not retried.
        setUnrepliedFailedTurns(candidates.flatMap(target => target.turn?.state === 'failed' ? [{ turn: target.turn, access: target.access }] : []))
        // Oldest first, so their replies arrive in the order they were asked
        // for. Each call takes the composer before it returns, so there is no
        // render in between in which a second turn could be sent.
        for (const target of unsettled.reverse()) {
          void followRunRef.current(target.runId, id, target)
            .catch(error => { if (!scope.signal?.aborted) toast.error(errMsg(error)) })
        }
      })
      .catch(e => {
        if (cancelled || refused) return
        if (key && !finished) setMessages([])
        finished = true
        refuse(e)
        if (!refused) {
          if (isConversationAccessRefusal(e)) shownRuns.refuse()
          toast.error(errMsg(e))
          readErrorRef.current?.(e)
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingHistory(false)
      })
    return () => { cancelled = true }
  }, [initialSessionId, scope, openingHistory, agent.id, shownRuns])

  const noticeSession=useRef(sessionId)
  noticeSession.current=sessionId
  const refreshIntegrationNotices=useCallback(async(signal: AbortSignal)=>{
    const id=sessionId
    if(!id||scope.signal?.aborted)return
    try{
      const rows=await sessionsApi.messages(id,{...scope,signal:mergeAbortSignals(scope.signal,signal)},'workspace_integration')
      if(signal.aborted||scope.signal?.aborted||noticeSession.current!==id)return
      const notices=rows.filter(row=>isWorkspaceIntegrationNotice(row as RoomMessage))
      setMessages(current=>{
        if(current.some(message=>message.id&&isStreamPlaceholderId(message.id)))return current
        const known=new Set(current.map(message=>message.id)),fresh=notices.filter(message=>!known.has(message.id))
        return fresh.length?[...current,...fresh.map(message=>({id:message.id,role:message.role,content:message.content,systemMessage:message as RoomMessage}))]:current
      })
    }catch(error){if(!signal.aborted&&!scope.signal?.aborted)readErrorRef.current?.(error)}
  },[sessionId,scope])
  // Reuse the common visible-surface reader; never replay sends or replace a
  // streaming reply with a persisted page just to receive background results.
  usePeriodicRefresh(refreshIntegrationNotices,5000,Boolean(sessionId)&&!loadingHistory&&!sending)

  const selectedBackendOption = backendOptions.find(option => option.runtime_profile_id === backend?.runtime_profile_id) ?? null
  const directInputFileSources = selectedBackendOption?.workspace_mode === 'location'
    && selectedBackendOption.project_folder_id
    && selectedBackendOption.workspace_location_id
    ? [{
      projectFolderId: selectedBackendOption.project_folder_id,
      workspaceLocationId: selectedBackendOption.workspace_location_id,
      label: t('conversation_ui.chat.primary_workspace'),
    }]
    : []
  /**
   * A turn's request, from send until it resolves — including while it is
   * blocked, which is a stop rather than an end.
   *
   * `sending` tracks the turn hold separately from its admission receipt.
   * `send` reads this ref synchronously, before a
   * state update could have landed.
   */
  const inFlight = useRef(false)
  /**
   * Every turn this panel is following — sent here, retried, or found running
   * when the conversation was opened — and whether it holds the composer. A
   * turn held on quota does not: the server gave the conversation back. The
   * composer is held while any of them does, so one turn settling never
   * releases a guard another still needs.
   */
  const turnHolds = useRef(new Map<string, boolean>())
  const holdTurn = useCallback((token: string, holding: boolean | null) => {
    if (holding === null) turnHolds.current.delete(token)
    else turnHolds.current.set(token, holding)
    const held = [...turnHolds.current.values()].some(Boolean)
    inFlight.current = held
    setSending(held)
  }, [])
  /** Runs being followed into a reply here, so one Run is never followed twice. */
  const followedRuns = useRef(new Map<string, AbortSignal>())
  /**
   * The key of every send whose outcome this client did not learn — the
   * request got no answer, or a 5xx — by request fingerprint. Sending the
   * identical request again carries the same key, so the server replays its
   * receipt rather than starting a second Run (or, for a first message, a
   * second conversation). One entry per submission, so trying another draft
   * in between keeps the first one's key. A key leaves when the server
   * answers its submission: accepted, or refused.
   *
   * Scoped to this panel's lifetime, which `ChatPanel` keys by Space, Agent,
   * destination and viewer; the fingerprint names the Space, Agent and
   * conversation besides. Bounded by `MAX_UNCONFIRMED_SUBMISSIONS`.
   *
   * A first message (no conversation yet) is the exception to trying another
   * draft in between: it may have created a conversation the panel has not
   * heard of, and another draft accepted meanwhile would move the panel into
   * its own conversation, where the first one's fingerprint — and so its key —
   * no longer matches and it would run again. While a first message is
   * unconfirmed, only that same request, with its key, is sent. It is kept as
   * sent, so it can be sent again from the composer note without the person
   * rebuilding it, and whatever they have edited in the composer since stays.
   */
  const unconfirmedSubmissions = useRef(new Map<string, { key: string; firstMessage: boolean; request?: UnconfirmedRequest }>())
  const [firstMessageUnconfirmed, setFirstMessageUnconfirmed] = useState(false)
  const syncUnconfirmed = useCallback(() => {
    setFirstMessageUnconfirmed([...unconfirmedSubmissions.current.values()].some(entry => entry.firstMessage))
  }, [])
  /** The same for a retry, per failed Run. */
  const retryKeys = useRef(new Map<string, string>())
  const interrupted = useCallback((consecutive: number) => {
    if (consecutive === INTERRUPTION_NOTICE_AFTER && !scope.signal?.aborted) toast.error(t('conversation_ui.surface.refresh_unavailable'))
  }, [scope, t])
  // A turn waiting for its directory is still running, not waiting on a person.
  const awaitingDecision = messages.some(message => message.turn?.state === 'blocked'
    && message.turn.blocked_on !== 'workspace' && message.turn.blocked_on !== 'quota')

  const send = useCallback(async (text: string, parts: ConversationInputPart[] = inputParts, paste = '', resend?: ChatRequestBody) => {
    const message = withPastedText(text, paste)
    // `inFlight` rather than `sending`: a blocked turn hands the composer back
    // so the person can go and approve something, but its request is still
    // open, and a second send while it is would be two turns at once.
    //
    // `awaitingDecision` as well as `inFlight`, because the same stop is
    // reachable two ways: a turn blocked in this session, whose request is
    // still open, and one blocked before a reload, whose is not. The note
    // above the composer is driven by `awaitingDecision`. Guard on both: a
    // guard that only sees `inFlight` tells the person their message is held
    // and then sends it anyway.
    if ((!message && parts.length === 0) || inFlight.current || savingSettings || awaitingDecision || loadingHistory) return
    // An unconfirmed request sent again is sent as it was, whatever the composer holds now.
    let body = resend
    if (!body) {
      if (loadingBackends || !backend || selectedBackendOption?.usable === false) return
      if (!beforeFirstSend && !settingsDraft.beforeSend()) return
      body = {
        message,
        ...(parts.length > 0 ? { input_parts: parts } : {}),
        session_id: sessionId,
        ...(projectId ? { project_id: projectId } : {}),
        backend: { runtime_profile_id: backend.runtime_profile_id },
        ...(beforeFirstSend && sessionConfig.length ? { session_config: sessionConfig } : {}),
        ...(restoreWorkspace ? { restore_workspace: true } : {}),
      }
    }
    const fingerprint = JSON.stringify([agent.space_id, agent.id, body])
    const pending = unconfirmedSubmissions.current
    const previous = pending.get(fingerprint)
    const knownKey = previous?.key
    if (!knownKey && [...pending.values()].some(entry => entry.firstMessage)) {
      toast.error(t('conversation_ui.chat.first_send_unconfirmed'))
      return
    }
    if (!knownKey && pending.size >= MAX_UNCONFIRMED_SUBMISSIONS) {
      toast.error(t('conversation_ui.chat.unconfirmed_limit'))
      return
    }
    const idempotencyKey = knownKey ?? crypto.randomUUID()
    const submittedDraft = previous?.request?.draft ?? draftInputRef.current
    // Held from before the request: a reply that never arrives leaves it in place.
    pending.set(fingerprint, {
      key: idempotencyKey,
      firstMessage: !body.session_id,
      ...(!body.session_id ? { request: { body, text, parts, paste, draft: submittedDraft } } : {}),
    })
    syncUnconfirmed()
    /** The server answered this submission, so its key is spent. */
    const answered = () => {
      if (pending.get(fingerprint)?.key !== idempotencyKey) return
      pending.delete(fingerprint)
      syncUnconfirmed()
    }
    const hold = `send:${crypto.randomUUID()}`
    holdTurn(hold, true)
    setAwaitingReceipt(true)
    const activity = reportActivity({ kind: 'sending', spaceId: agent.space_id, sessionId: body.session_id ?? null })
    setHostError(null)
    // The same submission sent again replaces what its earlier attempt left.
    setMessages(m => [...m.filter(item => item.submission !== idempotencyKey), { role: 'user', content: message, inputParts: parts, submission: idempotencyKey }])
    const streamingMessageId = `${STREAM_PLACEHOLDER_PREFIX}${crypto.randomUUID()}`
    let streamedContent = ''
    let acceptedSettings = false
    let acceptedRunId: string | undefined
    /**
     * The Run this submission started is followed only while the page may read it. Once it is refused, by this follow or
     * anything else here, the follow ends; the message was accepted and stands. Nothing of this touches the command itself.
     */
    let access: AbortSignal | null | undefined
    const follow = new AbortController()
    const endFollow = () => follow.abort()
    const readingRun = (runId: string) => {
      if (access !== undefined) return
      access = shownRuns.access(runId)
      if (access) access.addEventListener('abort', endFollow, { once: true })
      else endFollow()
    }
    const submission = beginSubmission({
      ...submittedDraft,
      textVersion: submittedDraft.value === text ? submittedDraft.textVersion : -1,
      pasteVersion: submittedDraft.pastedText === paste ? submittedDraft.pasteVersion : -1,
    }, parts)
    try {
      // Shown in the step that finds the Run still this page's: what settles later is not, whatever message it names.
      await untilAborted([follow.signal], () => agentsApi.chat(
        agent.id,
        body,
        { ...scope,
          signal: mergeAbortSignals(scope.signal, follow.signal),
          spaceId: agent.space_id,
          idempotencyKey,
          onInterrupted: consecutive => { if (!follow.signal.aborted) interrupted(consecutive) },
          onAccepted: accepted => {
            // The server recorded this submission: its key is spent.
            acceptedRunId = accepted.run_id
            readingRun(accepted.run_id)
            setAwaitingReceipt(false)
            activity.confirm({ sessionId: accepted.session_id, runIds: [accepted.run_id] })
            answered()
            submission.accept(`direct:${agent.id}:${projectId ?? ''}:${accepted.session_id}`)
            if (scope.signal?.aborted) return
            if (beforeFirstSend) { setSavedSessionConfig(body.session_config ?? []); setProjectDraft(false); acceptedSettings = true }
            setSessionId(accepted.session_id)
            onSessionChange?.(accepted.session_id)
            setMessages(current => {
              let index = -1
              for (let cursor = current.length - 1; cursor >= 0; cursor -= 1) {
                if (current[cursor]?.role === 'user' && !current[cursor]?.runId) {
                  index = cursor
                  break
                }
              }
              return index < 0
                ? current
                : current.map((item, itemIndex) =>
                    itemIndex === index
                      ? { ...item, runId: accepted.run_id, runIds: [accepted.run_id], submission: undefined }
                      : item)
            })
          },
          onTurn: turn => {
            readingRun(turn.run_id)
            if (scope.signal?.aborted || follow.signal.aborted) return
            // A quota hold releases the server conversation turn. Keep its
            // stream for eventual completion while allowing a new instruction.
            // Each turn holds the composer for itself alone, so an older
            // stream never clears a newer send's guard.
            holdTurn(hold, holdsWhile(turn))

            // The turn itself goes into the message, so the bubble shows the
            // steps as they happen rather than a status line beside them.
            streamedContent = turn.parts
              .filter(part => part.type === 'text')
              .map(part => part.text)
              .join('')
            setMessages(current => {
              const index = current.findIndex(item => item.id === streamingMessageId)
              const entry: ChatMessage = {
                id: streamingMessageId, role: 'assistant', content: streamedContent, turn, access: access ?? undefined,
              }
              if (index < 0) return [...current, entry]
              return current.map((item, itemIndex) => itemIndex === index ? entry : item)
            })
          },
        },
      ), res => {
        if (scope.signal?.aborted) return
        if (beforeFirstSend && !acceptedSettings) {
          setSavedSessionConfig(body.session_config ?? [])
          setProjectDraft(false)
        }
        setSessionId(res.session_id)
        setRestoreWorkspace(false)
        onSessionChange?.(res.session_id)
        if (res.ok) {
          setMessages(current => {
            const streamed = current.find(item => item.id === streamingMessageId)
            // Done on the server with no saved reply found: what was streamed stays.
            const reply = res.reply ?? streamedContent
            const completed: ChatMessage = {
              id: res.assistant_message?.id,
              role: 'assistant',
              content: reply,
              turn: settledTurn(streamed?.turn, 'done', reply, res.assistant_message?.output_ref),
              outputRef: res.assistant_message?.output_ref,
              actionPreviews: res.action_previews,
              artifactRefs: res.assistant_message?.artifact_refs,
              gmailResult: res.assistant_message?.gmail_result,
              runId: res.run_id,
              runIds: [res.run_id],
              access: access ?? undefined,
            }
            return streamed
              ? current.map(item => item.id === streamingMessageId ? completed : item)
              : [...current, completed]
          })
        } else {
          const saved = res.assistant_message?.content || res.reply
          const note = runFailureText(t, res.error_code, res.error)
          setMessages(current => {
            const streamed = current.find(item => item.id === streamingMessageId)
            const failed: ChatMessage = {
              id: res.assistant_message?.id,
              role: 'assistant',
              // The steps stay on a failure, as much as on a success — when
              // something went wrong they are the explanation.
              ...(saved
                ? { content: saved, error: true, turn: settledTurn(streamed?.turn, 'failed', saved, res.assistant_message?.output_ref) }
                : failedSettlement(streamed?.turn, streamedContent, note)),
              outputRef: res.assistant_message?.output_ref,
              actionPreviews: res.action_previews,
              artifactRefs: res.assistant_message?.artifact_refs,
              runId: res.run_id,
              runIds: [res.run_id],
              access: access ?? undefined,
            }
            return streamed
              ? current.map(item => item.id === streamingMessageId ? failed : item)
              : [...current, failed]
          })
        }
      })
    } catch (e) {
      if (scope.signal?.aborted) return
      if (follow.signal.aborted) {
        // The controls under the person's message say that the rest is withheld.
        setMessages(current => current.filter(item => item.id !== streamingMessageId))
        setRestoreWorkspace(false)
        return
      }
      if (e instanceof TurnReplyRefusedError) {
        // The turn finished on the server; only its saved reply was refused to
        // this reader. It stays finished — shown as failed, the person would
        // send it again and it would run twice — and the host is told the
        // conversation can no longer be read.
        toast.error(errMsg(e))
        readErrorRef.current?.(e.refusal)
        setMessages(current => current.map(item => item.id === streamingMessageId
          ? { ...item, id: undefined, runId: e.runId, runIds: [e.runId], ...refusedReplySettlement(item, e.state, turnFailureNote(t, item.turn)) }
          : item))
        return
      }
      if (acceptedRunId && isConversationAccessRefusal(e)) shownRuns.refuse([acceptedRunId])
      // Refused before anything was recorded: the next attempt is a new
      // submission. Otherwise the outcome is unknown and the key is kept.
      const unconfirmed = acceptedRunId === undefined && isCommandOutcomeUnknown(e)
      if (!unconfirmed) answered()
      const errorStatus = hostErrorStatus(e)
      const rawNote = errMsg(e)
      const gitContextStale = rawNote.toLowerCase().includes('git branch or commit changed')
      const note = gitContextStale
        ? rawNote
        : errorStatus !== null && [403, 409, 503].includes(errorStatus) && selectedBackendOption?.host_bound
        ? errorStatus === 403
          ? t('conversation_ui.chat.host_owner_only')
          : errorStatus === 503
            ? t('conversation_ui.chat.host_offline')
            : t('conversation_ui.chat.workspace_unavailable')
        : rawNote
      if (errorStatus !== null && [403, 409, 503].includes(errorStatus) && selectedBackendOption?.host_bound) setHostError(note)
      toast.error(note)
      setMessages(current => {
        const streamed = current.find(item => item.id === streamingMessageId)
        const failed: ChatMessage = {
          role: 'assistant',
          ...brokenSettlement(e, streamed?.turn, streamedContent, note),
          ...(isConversationAccessRefusal(e) ? {} : { access: access ?? undefined }),
          ...(unconfirmed ? { submission: idempotencyKey } : {}),
        }
        return streamed
          ? current.map(item => item.id === streamingMessageId ? failed : item)
          : [...current, failed]
      })
    } finally {
      access?.removeEventListener('abort', endFollow)
      activity.end()
      if (!acceptedRunId) setAwaitingReceipt(false)
      submission.finish()
      holdTurn(hold, null)
    }
  }, [reportActivity, agent.id, agent.space_id, awaitingDecision, backend, beforeFirstSend, beginSubmission, holdTurn, inputParts, interrupted, loadingBackends, loadingHistory, onSessionChange, projectId, restoreWorkspace, selectedBackendOption?.usable, sessionConfig, sessionId, scope, savingSettings, shownRuns, syncUnconfirmed, t])
  /** Sends the unconfirmed first message again exactly as it was, under its key; the composer keeps its draft. */
  const resendFirstMessage = useCallback(() => {
    const request = [...unconfirmedSubmissions.current.values()].find(entry => entry.firstMessage)?.request
    if (request) void send(request.text, request.parts, request.paste, request.body)
  }, [send])

  /**
   * Follows a turn this panel did not send itself — a retry, or one still
   * running when the conversation was opened — into a placeholder reply, and
   * replaces it with the saved reply once the turn settles.
   *
   * It holds the composer exactly as `send` does, so a second turn cannot be
   * started beside one that is still running, and it reconnects when the
   * stream drops: the Run keeps going on the server either way. How the turn
   * ended is the server's word alone. Reading the saved reply afterwards is a
   * separate step, and a failure there never makes a finished turn failed.
   *
   * It lasts as long as the page's access to the Run, that of `read` when its
   * turn was read already. A refusal of anything else on the page ends it at
   * once: the placeholder goes, the composer is free, and no frame, ending or
   * reply that still arrives is shown.
   */
  const followRun = useCallback(async (runId: string, replySessionId: string, read?: { turn: RunTurn | null; access: AbortSignal }) => {
    const access = read ? read.access : shownRuns.access(runId)
    const initial = read?.turn ?? null
    // One follow per access to a Run: an effect replayed in
    // development, or a retry that names a Run already being followed, must
    // not add a second placeholder and a second stream.
    if (!access || access.aborted || followedRuns.current.get(runId) === access) return
    followedRuns.current.set(runId, access)
    const hold = `follow:${runId}`
    holdTurn(hold, holdsWhile(initial))
    const streamingMessageId = `${RETRY_STREAM_PLACEHOLDER_PREFIX}${crypto.randomUUID()}`
    let streamedTurn: RunTurn | null = initial
    /** The server's settled turn, once the follow returns: its state and failure reason outrank the last frame. */
    let settledResult: RunTurn | null = null
    /** Settles the placeholder; its client-only id goes with it, however the turn ended. */
    const settle = (entry: (message: ChatMessage) => ChatMessage | null) =>
      setMessages(current => current.flatMap(message => {
        if (message.id !== streamingMessageId) return [message]
        const settled = entry({ ...message, id: undefined })
        return settled ? [settled] : []
      }))
    setMessages(current => [...current, {
      id: streamingMessageId,
      role: 'assistant',
      content: turnText(initial),
      runId,
      turn: initial,
      access,
    }])
    try {
      // The turn and its saved reply are one read of the Run, shown in the step that finds it still this page's.
      await untilAborted([scope.signal, access], async signal => {
        const settled = await runsApi.followTurn(runId, { ...scope,
          signal,
          spaceId: agent.space_id,
          onInterrupted: consecutive => { if (!signal.aborted) interrupted(consecutive) },
          onTurn: turn => {
            if (signal.aborted) return
            streamedTurn = turn
            holdTurn(hold, holdsWhile(turn))
            setMessages(current => current.map(message => message.id === streamingMessageId
              ? { ...message, content: turnText(turn), turn }
              : message))
          },
        })
        signal.throwIfAborted()
        settledResult = settled
        return { settled, reply: turnMayHaveReply(settled)
          ? await readTurnReply(() => sessionsApi.messages(replySessionId, { ...scope, signal }, { replyToRun: runId }), runId, signal, settled.state === 'failed' ? 'failed' : 'done')
          : null }
      }, ({ settled, reply }) => {
        const finalTurn = (streamedTurn ?? settled) as RunTurn | null
        const failed = settled.state === 'failed'
        if (failed && !reply) {
          // With no saved reply, keep the streamed steps and the reason it failed.
          settle(message => ({ ...message, ...failedSettlement(finalTurn, message.content, turnFailureNote(t, settled)) }))
          return
        }
        settle(message => {
          // Finished, with neither a saved reply nor anything streamed: there is nothing to show.
          if (!reply && !message.content) return null
          const content = reply?.content ?? message.content
          return {
            ...message,
            id: reply?.id,
            content,
            error: failed,
            turn: settledTurn(finalTurn, failed ? 'failed' : 'done', content, reply ? messageOutputRef(reply.metadata_json) : null),
            ...(reply ? replyExtras(reply) : {}),
          }
        })
      })
    } catch (error) {
      if (scope.signal?.aborted) return
      if (access.aborted) { settle(() => null); return }
      if (error instanceof TurnReplyRefusedError) {
        // Finished on the server; only the read of its reply was refused.
        toast.error(errMsg(error))
        readErrorRef.current?.(error.refusal)
        settle(message => {
          const turn = (settledResult ?? streamedTurn ?? message.turn) as RunTurn | null
          return { ...message, ...refusedReplySettlement({ ...message, turn }, error.state, turnFailureNote(t, turn)) }
        })
        return
      }
      // Refused the turn, this viewer has no Run here either: its controls end with the words taken away. The note is
      // not the Run's, so it stays.
      const refusedTurn = isConversationAccessRefusal(error)
      if (refusedTurn) shownRuns.refuse([runId])
      const note = errMsg(error)
      settle(message => ({ ...message, ...(refusedTurn ? { access: undefined } : {}), ...brokenSettlement(error, streamedTurn, message.content, note) }))
      throw error
    } finally {
      if (followedRuns.current.get(runId) === access) {
        followedRuns.current.delete(runId)
        holdTurn(hold, null)
      }
    }
  }, [agent.space_id, holdTurn, interrupted, scope, shownRuns, t])
  // Read by the history load, which must not run again when this changes.
  const followRunRef = useRef(followRun)
  followRunRef.current = followRun

  const retryRun = useCallback(async (runId: string) => {
    // One key per failed Run until the server answers: a retry whose receipt
    // was lost is replayed, never started a second time.
    const idempotencyKey = retryKeys.current.get(runId) ?? crypto.randomUUID()
    retryKeys.current.set(runId, idempotencyKey)
    let retried: Awaited<ReturnType<typeof agentsApi.retryConversation>>
    try {
      retried = await agentsApi.retryConversation(agent.id, runId, { ...scope, spaceId: agent.space_id, idempotencyKey })
    } catch (error) {
      if (!isCommandOutcomeUnknown(error)) retryKeys.current.delete(runId)
      throw error
    }
    retryKeys.current.delete(runId)
    if (scope.signal?.aborted) return
    setSessionId(retried.session_id)
    onSessionChange?.(retried.session_id)
    setMessages(current => current.map(message => message.role === 'user' && message.runIds?.includes(runId)
      ? { ...message, runIds: uniqueRunIds(...(message.runIds ?? []), retried.run_id) }
      : message))
    await followRun(retried.run_id, retried.session_id)
  }, [agent.id, agent.space_id, followRun, onSessionChange, scope])

  const clock = useLocalClock()
  const transcriptFrame = useMemo<ChatFrame>(() => ({
    spaceId: agent.space_id, projectId, viewerUserId: userId, clock, runControls: !loadingHistory, onRetry: retryRun,
  }), [agent.space_id, projectId, userId, clock, loadingHistory, retryRun])

  // Auto-send a draft carried from Home's assistant entry (the user already hit "Open").
  useEffect(() => {
    if (
      initialDraft &&
      initialDraft.trim() &&
      !autoSentRef.current &&
      !loadingHistory &&
      !loadingBackends &&
      backend
    ) {
      autoSentRef.current = true
      void send(initialDraft, [])
    }
  }, [backend, initialDraft, loadingBackends, loadingHistory, send, scope])

  const backendChoices = flattenBackendChoices(backendOptions)
  const selectedBackendKey = backend ? backendKey(backend) : ''
  const selectedHost = selectedBackendOption?.host_id ? hosts.find(host => host.id === selectedBackendOption.host_id) : null
  // Only outside a Project: a Project conversation is its own Host container, with no earlier one to restore.
  const archivedManagedWorkspace = sharedDirect && selectedBackendOption?.workspace_mode === 'managed'
    && selectedHost?.managed_workspaces_json?.some(workspace =>
      workspace.container_kind === 'direct' && workspace.agent_id === agent.id && workspace.container_id === userId && workspace.archived_available)
  const hostBlocked = Boolean(selectedBackendOption?.host_bound && selectedBackendOption.usable === false)
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false)
  async function resetContext() {
    if (!selectedBackendOption?.host_bound || !selectedBackendOption.host_owner_is_me || !selectedBackendOption.host_online || (!sharedDirect && !sessionId)) return
    try {
      // The open conversation, Project or not: the server resets the Host thread its turns actually use —
      // its own for a Project conversation or one that may read private data, else the person's direct one.
      await agentsApi.resetContext(agent.id, { ...scope, ...(sessionId ? { sessionId } : {}) })
      setRestoreWorkspace(false)
      toast.success(t('conversation_ui.chat.context_reset'))
    } catch (error) {
      toast.error(errMsg(error))
    }
  }

  return (
    <div ref={fitDirectChatViewport} className="flex h-full min-h-0 flex-col pb-28 data-[keyboard-visible]:pb-0 md:pb-0">
      <ConfirmDialog
        open={resetConfirmOpen}
        onOpenChange={setResetConfirmOpen}
        title={t('conversation_ui.chat.reset_title')}
        description={t('conversation_ui.chat.reset_description')}
        confirmLabel={t('conversation_ui.chat.reset_confirm')}
        onConfirm={() => void resetContext()}
      />
      <div className="mb-2 flex items-center justify-between gap-3">
        {/* Not a <label>: the shared Select renders a <button>, which is not a
            labelable element, so the wrapper gave the control no accessible
            name. `ariaLabel` is what names it. */}
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="shrink-0">{t('conversation_ui.chat.backend')}</span>
          <Select
            ariaLabel={t('conversation_ui.chat.backend_label')}
            size="sm"
            className="min-w-0 max-w-[22rem]"
            value={selectedBackendKey}
            disabled={loadingBackends || sending || backendChoices.length === 0}
            onChange={nextKey => {
              const selected = backendChoices.find(choice => choice.key === nextKey)
              if (selected) {
                setBackend(selected.backend)
                const option = backendOptions.find(candidate => candidate.runtime_profile_id === selected.backend.runtime_profile_id)
                setSessionConfig(mergeSessionConfig(option?.session_config_options ?? [], []))
              }
            }}
            options={[
              ...(loadingBackends ? [{ value: '', label: t('conversation_ui.chat.loading_backends') }] : []),
              ...(!loadingBackends && backendChoices.length === 0 ? [{ value: '', label: t('conversation_ui.chat.no_backend') }] : []),
              ...(!loadingBackends && backendChoices.length > 0 && !backend
                ? [{ value: '', label: t('conversation_ui.chat.select_backend'), disabled: true }]
                : []),
              ...backendChoices.map(choice => ({
                value: choice.key,
                label: `${choice.label}${choice.usable ? '' : t('conversation_ui.chat.unavailable_suffix')}`,
                disabled: !choice.usable,
              })),
            ]}
          />
        </div>
        {sessionId && (
          <Link to={`/sessions?open=${sessionId}`} className="text-[12px] text-muted-foreground hover:text-foreground underline-offset-4 hover:underline">
            {t('conversation_ui.chat.history')}
          </Link>
        )}
      </div>
      {selectedBackendOption?.host_bound && (
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2 text-xs" role="status">
          <span className={hostBlocked ? 'text-destructive' : 'text-muted-foreground'}>
            {t(selectedBackendOption.workspace_mode === 'managed' ? 'conversation_ui.chat.managed_on' : 'conversation_ui.chat.location_on', { host: selectedBackendOption.host_name ?? t('conversation_ui.chat.host_fallback') })}
            {hostBlocked ? ` · ${selectedBackendOption.reason ?? t('conversation_ui.chat.unavailable')}` : t('conversation_ui.chat.owner_only_suffix')}
          </span>
          {/* A Project conversation's Host session exists once its first turn ran there. */}
          {selectedBackendOption.host_owner_is_me && selectedBackendOption.host_online && (sharedDirect || sessionId) && (
            <Button type="button" size="sm" variant="outline" disabled={sending} onClick={() => setResetConfirmOpen(true)}>{t('conversation_ui.chat.reset_confirm')}</Button>
          )}
        </div>
      )}
      {selectedBackendOption && <div className="mb-2 rounded-md border border-border bg-muted/20 px-3 py-2 empty:hidden"><ConversationGitContext snapshot={selectedBackendOption.git ?? null} /></div>}
      {hostError && <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-destructive" role="alert">
        <span>{hostError}</span>
      </div>}
      {archivedManagedWorkspace && !hostBlocked && (
        <label className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
          <input type="checkbox" checked={restoreWorkspace} onChange={event => setRestoreWorkspace(event.target.checked)} disabled={sending} />
          {t('conversation_ui.chat.restore_workspace')}
        </label>
      )}
      {!loadingBackends && backendChoices.length === 0 && (
        <p className="mb-2 text-xs text-warning" role="alert">
          {t('conversation_ui.chat.no_eligible_backend')}
        </p>
      )}
      <ConversationView
        pendingControls={pendingControls}
        empty={messages.length === 0}
        awaitingTurn={sending && !messages.at(-1)?.turn}
        sending={sending}
        awaitingReceipt={awaitingReceipt}
        loadingHistory={loadingHistory}
        input={input}
        onInputChange={changeInput}
        pastedText={pastedText}
        onPastedTextChange={setPastedText}
        onSend={() => void send(input, inputParts, pastedText)}
        voiceDestination={sessionId && backend && !awaitingDecision && !loadingHistory ? {
          title: agent.name,
          href: spacePath(agent.space_id, `${projectId ? `/projects/${encodeURIComponent(projectId)}` : ''}/agents/${encodeURIComponent(agent.id)}/chat?session=${encodeURIComponent(sessionId)}`),
          spaceId: agent.space_id,
          draftKey: draftDestination,
          verifyWritable: async signal => {
            await sessionsApi.get(sessionId, { spaceId: agent.space_id, signal })
            return true
          },
          send: (message, key, signal) => submitChatTurn(agent.id, {
            session_id: sessionId, message,
            ...(projectId ? { project_id: projectId } : {}),
            backend: { runtime_profile_id: backend.runtime_profile_id },
            ...(restoreWorkspace ? { restore_workspace: true } : {}),
          }, { spaceId: agent.space_id, signal, idempotencyKey: key }),
        } : undefined}
        onVoiceSend={text => void send(withPastedText(input, text), inputParts, pastedText)}
        placeholder={t('conversation_ui.chat.placeholder')}
        emptyTitle={t('conversation_ui.chat.empty_title')}
        emptyDescription={t('conversation_ui.chat.empty_description')}
        composerDisabled={savingSettings || loadingBackends || !backend || hostBlocked}
        inputDisabled={loadingBackends || !backend || hostBlocked}
        composerControls={(
          <ConversationAgentSessionConfigs key={`${agent.space_id}:${agent.id}:${sessionId}:${selectedBackendOption?.runtime_profile_id}`}
            open={settingsDraft.open} onOpenChange={settingsDraft.onOpenChange}
            quotaAutoContinue={!beforeFirstSend && sessionId && scope.actionRole !== 'worker' && scope.actionRole !== 'viewer' ? {
              sessionId, enabled: allowQuotaAutoContinue,
              disabled: loadingBackends || hostBlocked,
              onSave: async enabled => {
                await agentsApi.saveConversationQuotaAutoContinue(agent.id, sessionId, enabled, scope)
                if (!scope.signal?.aborted) setAllowQuotaAutoContinue(enabled)
              },
            } : undefined}
            agents={settingsDraft.configure([{
              id: agent.id, name: agent.name,
              unavailableReason: catalogError ?? (selectedBackendOption?.usable === false ? selectedBackendOption.reason ?? t('conversation_ui.chat.unavailable') : undefined),
              options: selectedBackendOption?.session_config_options ?? [],
              modelSources: selectedBackendOption?.model_sources,
              boundService: Boolean(selectedBackendOption?.model_name) || selectedBackendOption?.model_sources?.current === 'service',
              runtimeKey: selectedBackendOption?.runtime_key,
              onRetryModelList: modelListRecovery.retryNow,
              retryingModelList: modelListRecovery.retrying,
              value: sessionConfig,
              beforeFirstSend,
              persistedValue: savedSessionConfig,
              allowQuotaModelSwitch,
              quotaModelSwitchAvailable: allowQuotaModelSwitch || (selectedBackendOption?.session_config_options ?? []).some(option => option.category === 'model' && option.type === 'select' && option.options.length > 1),
              onReload: async () => {
                const catalog = await agentsApi.conversationBackends(agent.id, { ...scope, sessionId })
                if (scope.signal?.aborted) throw new DOMException('Conversation scope changed', 'AbortError')
                showCatalog(catalog)
                const selected = catalogBackend(catalog.options, catalog.binding)
                const option = catalog.options.find(candidate => candidate.runtime_profile_id === selected?.runtime_profile_id)
                return mergeSessionConfig(option?.session_config_options ?? [], catalog.session_config ?? [])
              },
              backendChange,
              backendSwitchDisabled: sending,
              onAdoptBackend: !beforeFirstSend && sessionId && backend && scope.actionRole !== 'worker' && scope.actionRole !== 'viewer' ? async adopt_backend => {
                setSavingSettings(true)
                try {
                  await agentsApi.adoptConversationBackend(agent.id, { session_id: sessionId, runtime_profile_id: backend.runtime_profile_id, adopt_backend }, scope)
                  const catalog = await agentsApi.conversationBackends(agent.id, { ...scope, sessionId })
                  if (!scope.signal?.aborted) showCatalog(catalog)
                } finally { setSavingSettings(false) }
              } : undefined,
              onSwitchModelSource: !beforeFirstSend && sessionId && backend && scope.actionRole !== 'worker' && scope.actionRole !== 'viewer' ? async model_source => {
                setSavingSettings(true)
                try {
                  await agentsApi.switchConversationModelSource(agent.id, { session_id: sessionId, runtime_profile_id: backend.runtime_profile_id, model_source }, scope)
                  const catalog = await agentsApi.conversationBackends(agent.id, { ...scope, sessionId })
                  if (!scope.signal?.aborted) showCatalog(catalog)
                } finally { setSavingSettings(false) }
              } : undefined,
              onChange: setSessionConfig,
              onSave: !beforeFirstSend && sessionId && backend && scope.actionRole !== 'worker' && scope.actionRole !== 'viewer' ? async (value, allowSwitch?: boolean) => {
                catalogSeqRef.current += 1
                setSavingSettings(true)
                try {
                  const saved = await agentsApi.saveConversationSessionConfig(agent.id, {
                    session_id: sessionId, runtime_profile_id: backend.runtime_profile_id, session_config: value, ...(allowSwitch !== undefined ? { allow_quota_model_switch: allowSwitch } : {}),
                  }, scope)
                  if (!scope.signal?.aborted) { catalogSeqRef.current += 1; setSavedSessionConfig(saved?.session_config ?? value); setSessionConfig(saved?.session_config ?? value); setAllowQuotaModelSwitch(saved?.allow_quota_model_switch ?? allowSwitch ?? allowQuotaModelSwitch) }
                  return saved.session_config
                } finally { setSavingSettings(false) }
              } : undefined,
            }])}
            executionActive={sending}
            disabled={(beforeFirstSend && sending) || loadingBackends || hostBlocked || scope.actionRole === 'worker' || scope.actionRole === 'viewer'}
          />
        )}
        composerNote={firstMessageUnconfirmed ? <span className="inline-flex flex-wrap items-center gap-2">
          <span>{t('conversation_ui.chat.first_send_unconfirmed')}</span>
          <Button type="button" size="sm" variant="outline" className="h-7" disabled={sending} onClick={resendFirstMessage}>{t('conversation_ui.chat.resend_first_message')}</Button>
        </span> : beforeFirstSend ? t('conversation_ui.session_config.first_send') : awaitingDecision
          ? t('conversation_ui.chat.awaiting_decision')
          : undefined}
        inputParts={inputParts}
        skillAgentId={agent.id}
        onInputPartsChange={changeInputParts}
        sessionId={sessionId}
        projectId={projectId}
        inputFileSources={directInputFileSources}
        inputCapabilities={selectedBackendOption?.prompt_capabilities}
      >
        <ChatTranscript messages={messages} last={wholeHistory ? undefined : PREVIEW_MESSAGES} unrepliedFailedTurns={unrepliedFailedTurns} frame={transcriptFrame} />
      </ConversationView>
    </div>
  )
}

/**
 * One choice per runtime profile. A CLI runs on an execution host with its own
 * login, so the profile names the whole choice. Do not fan one CLI out into a
 * choice per credential profile.
 */
function flattenBackendChoices(options: ConversationBackendOption[]): BackendChoice[] {
  const choices = runtimeChoiceOptions(options)
  return options.map<BackendChoice>((option, index) => {
    const backend: ConversationBackendBinding = {
      runtime_profile_id: option.runtime_profile_id,
      runtime_key: option.runtime_key,
    }
    return {
      key: backendKey(backend),
      label: choices[index]!.label,
      backend,
      usable: option.usable !== false,
      reason: option.reason,
    }
  })
}

function defaultBackend(options: ConversationBackendOption[]): ConversationBackendBinding | null {
  return flattenBackendChoices(options).find(choice => choice.usable)?.backend ?? null
}

function catalogBackend(
  options: ConversationBackendOption[],
  binding: ConversationBackendBinding | null,
): ConversationBackendBinding | null {
  const choices = flattenBackendChoices(options)
  if (binding) {
    const matched = choices.find(choice => choice.key === backendKey(binding))
    if (matched) return matched.backend
    return null
  }
  return defaultBackend(options)
}

function backendKey(backend: Pick<ConversationBackendBinding, 'runtime_profile_id'>) {
  return backend.runtime_profile_id
}

function hostErrorStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object' || !('status' in error)) return null
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' ? status : null
}

function uniqueRunIds(...values: unknown[]): string[] {
  const ids = values.flatMap(value => Array.isArray(value) ? value : [value])
  return [...new Set(ids.filter((value): value is string => typeof value === 'string' && value.length > 0))]
}
