import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentAttentionConversation, AgentAttentionReason } from '@rainver/protocol'
import { agentAttentionApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { useProjectLiveRefresh } from '../../hooks/useProjectLiveRefresh'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import { Card } from '../../components/ui/card'
import { ConversationScope, useConversationScope } from '../conversation/ConversationScope'
import { useListedRuns, useShownRuns, type RunListing } from '../runs/shownRuns'
import { listedRuns } from './listedRuns'
import { nextOrder } from './localActivity'
import { ConversationRunControls, PresentedRunDecisions } from '../conversation/ConversationRunControls'
import { DetailHeader, type DetailLink } from './WorkDetail'
import { RESULTS_PAGE, ResultsDrawer, type ResultsSource } from './ResultsDrawer'
import type { ConversationTarget, LocateRequest, LocateResult } from './conversationTarget'
import { WorkReasons } from './WorkReasons'
import { roomConversationPath } from '../../core/spacePath'
import { WorkReasonActions } from './WorkReasonActions'
import { failureKind } from './useAgentWorkList'
import { LazyPart } from '../../core/SuspensePage'
import { SessionConversation, preloadSession } from './lazyParts'
import { preloadNow } from '../../core/preload'

/** The conversation's own page in its source Space; a chat without an Agent opens in Sessions. */
export function targetHref(target: ConversationTarget): string | null {
  const session = encodeURIComponent(target.session_id)
  if (target.room_id) return roomConversationPath(target.project_id, target.room_id, target.session_id)
  if (target.agent_id) return `/agents/${encodeURIComponent(target.agent_id)}/chat?session=${session}`
  return `/sessions?open=${session}`
}

/** Each reason once, as the server sent it. */
function distinctReasons(reasons: readonly AgentAttentionReason[]) {
  const seen = new Set<string>()
  return reasons.filter(reason => {
    const key = JSON.stringify(reason)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * A directory conversation that is not its own Agent Work entry (never run,
 * or a Task's conversation): the original conversation at full height with
 * its own composer, controls and reading reports.
 *
 * Access is reverified here on every open, explicit refresh, attention
 * change and access change of its Project, through the conversation's own
 * read gate, independent of the directory row that opened it. A Project role
 * change (an editor made a viewer) leaves the attention projection as it was,
 * so the Project's own live invalidation (its member rows included) is what
 * rereads the gate and the Room's write authority. The pending items shown are only those whose
 * Runs speak in this conversation (its questions, Run decisions and
 * authorizations), never another conversation's or another Run's of the same
 * Task. A refusal removes the content and header actions; a later successful
 * check (a manual Refresh) restores it. An unchanged check keeps the mounted
 * conversation, so a composer draft survives. Nothing here writes reading
 * state or treats a read reply as handled.
 */
export function ConversationDetail({ onDenied, target, compact, loading, listError, revision, refreshToken, onRefresh, onClose, onChanged }: {
  onDenied: () => void
  target: ConversationTarget; compact: boolean; loading: boolean; listError: string | null
  /** Attention source changes: reverify and reread without an explicit refresh. */
  revision: number
  refreshToken: number
  onRefresh: () => void; onClose: () => void; onChanged: () => void
}) {
  const { userId, spaces } = useSpace()
  const { t } = useAppTranslation()
  // The conversation is shown at once; its composer's code comes beside its own.
  useEffect(() => preloadNow(preloadSession), [])
  const [error, setError] = useState<string | null>(null)
  const [denied, setDenied] = useState(false)
  const [checked, setChecked] = useState<AgentAttentionConversation | null>(null)
  /** What the last check named: also an unchanged one may give a refused Run back. */
  const [listings, setListings] = useState<readonly RunListing[]>([])
  const [checking, setChecking] = useState(false)
  /** Remounts the conversation only when access comes back after a refusal. */
  const [surfaceKey, setSurfaceKey] = useState(0)
  const deniedRef = useRef(false)
  const [resultsOpen, setResultsOpen] = useState(false)
  /** Project access changes seen on its live stream; each one reverifies. */
  const [accessRevision, setAccessRevision] = useState(0)
  const accessChanged = useCallback(() => setAccessRevision(value => value + 1), [])
  // A stream that ended in a refusal reconnects once access is back (surfaceKey).
  useProjectLiveRefresh(target.project_id ?? '', accessChanged, Boolean(target.project_id) && (denied ? 'heard' : true), undefined, surfaceKey, target.space_id)
  const removeProtected = useCallback(() => {
    if (!deniedRef.current) onDenied()
    deniedRef.current = true
    setDenied(true)
    setChecked(null)
    setResultsOpen(false)
    setError('denied')
  }, [onDenied])
  useEffect(() => {
    const controller = new AbortController()
    const asked = nextOrder()
    setChecking(true)
    agentAttentionApi.conversation({ space_id: target.space_id, session_id: target.session_id }, { limit: 1 }, { signal: controller.signal }).then(next => {
      if (controller.signal.aborted) return
      if (deniedRef.current) setSurfaceKey(value => value + 1)
      deniedRef.current = false
      setDenied(false)
      setError(null)
      setListings([listedRuns(next, asked)])
      setChecked(current => JSON.stringify(current?.reasons) === JSON.stringify(next.reasons)
        && JSON.stringify(current?.task_ids) === JSON.stringify(next.task_ids) ? current : next)
    }, cause => {
      if (controller.signal.aborted) return
      const kind = failureKind(cause)
      if (kind === 'denied') removeProtected()
      else setError(kind)
    }).finally(() => { if (!controller.signal.aborted) setChecking(false) })
    return () => controller.abort()
  }, [target.space_id, target.session_id, revision, refreshToken, accessRevision, removeProtected])
  const readError = useCallback((cause: unknown) => {
    const kind = failureKind(cause)
    if (kind === 'denied') removeProtected()
    else setError(kind)
  }, [removeProtected])
  const reasons = useMemo(() => distinctReasons(checked?.reasons ?? []), [checked])
  const decisionRuns = useMemo(() => new Set(reasons.flatMap(reason => reason.kind === 'run_decision' || reason.kind === 'authorization' ? [reason.run_id] : [])), [reasons])
  // The first open question in this conversation is shown in its message once the reasons arrive.
  const [locate, setLocate] = useState<LocateRequest | null>(null)
  const [located, setLocated] = useState<LocateResult | null>(null)
  const questionShown = useRef(false)
  useEffect(() => {
    if (questionShown.current) return
    const question = reasons.find(reason => reason.kind === 'awaiting_answer' && reason.session_id === target.session_id)
    if (question?.kind !== 'awaiting_answer') return
    questionShown.current = true
    setLocate(current => ({ messageId: question.message_id, token: (current?.token ?? 0) + 1 }))
  }, [reasons, target.session_id])
  const locateQuestion = useCallback((messageId: string) => setLocate(current => ({ messageId, token: (current?.token ?? 0) + 1 })), [])
  const contentRoot = useRef<HTMLDivElement>(null)
  const locateDecision = useCallback((runId: string) => {
    requestAnimationFrame(() => contentRoot.current?.querySelector(`[data-decision-run="${CSS.escape(runId)}"]`)?.scrollIntoView?.({ block: 'center' }))
  }, [])
  const pendingControls = decisionRuns.size ? [...decisionRuns].map(runId => <Card key={runId} className="p-3" data-decision-run={runId}>
    <p className="text-sm font-medium">{t('conversation_ui.run.pending_action')}</p>
    <ConversationRunControls runId={runId} reviewOnly onChanged={onChanged} />
  </Card>) : undefined
  const href = targetHref(target)
  const links: DetailLink[] = denied ? [] : [
    ...(href ? [{ key: 'conversation', to: href, label: t('agent_work.open_conversation') }] : []),
    ...(checked?.task_ids ?? []).map(taskId => ({ key: taskId, to: `/tasks/${encodeURIComponent(taskId)}`, label: t('agent_work.open_task') })),
  ]
  const resultsSource = useMemo<ResultsSource>(() => ({
    key: `${target.space_id}:${target.session_id}`,
    load: (cursor, signal) => agentAttentionApi.conversation({ space_id: target.space_id, session_id: target.session_id }, { cursor, limit: RESULTS_PAGE }, { signal }),
  }), [target.space_id, target.session_id])
  const alert = 'shrink-0 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive'
  const inset = 'mx-2'
  return <ConversationScope spaceId={target.space_id} actionUserId={userId} actionRole={spaces.find(space => space.id === target.space_id)?.role ?? 'member'}>
    <ListedRuns listings={listings} />
    <PresentedRunDecisions.Provider value={decisionRuns}>
    <div className="flex h-full min-h-0 flex-col">
      {/* A refusal removes the title along with the content, as Work detail does. */}
      <DetailHeader title={denied ? t('agent_work.detail') : target.title} compact={compact} loading={loading || checking} onClose={onClose} onRefresh={onRefresh}
        links={links} onResults={denied ? undefined : () => setResultsOpen(true)} />
      <div ref={contentRoot} className="flex min-h-0 flex-1 flex-col gap-2 pt-2">
        {listError && listError !== error && <p role="alert" className={cn(alert, inset)}>{t(`agent_work.${listError}`)}</p>}
        {error && <p role="alert" className={cn(alert, inset)}>{t(`agent_work.${error}`)}</p>}
        {!denied && <div className="contents *:mx-2">
          {reasons.length > 0 && <WorkReasons reasons={reasons} />}
          <WorkReasonActions reasons={reasons} conversationSessionId={target.session_id} onLocateQuestion={locateQuestion} onLocateDecision={locateDecision} />
          {located === 'not_loaded' && <p role="status" className="text-xs text-muted-foreground">{t('agent_work.question_not_loaded')}</p>}
          {located === 'located' && <p role="status" className="sr-only">{t('agent_work.question_located')}</p>}
        </div>}
        {!denied && <LazyPart fallback={<p role="status" className="px-2 text-sm text-muted-foreground">{t('agent_work.loading')}</p>}><SessionConversation key={surfaceKey} target={target} revision={`${revision}:${refreshToken}:${accessRevision}`}
          onMessagesDisplayed={ignoreDisplayed} onReadError={readError} onChanged={onChanged} pendingControls={pendingControls} locate={locate} onLocate={setLocated} /></LazyPart>}
      </div>
      {!denied && <ResultsDrawer open={resultsOpen} onOpenChange={setResultsOpen} title={target.title} source={resultsSource} />}
    </div>
    </PresentedRunDecisions.Provider>
  </ConversationScope>
}

function ListedRuns({ listings }: { listings: readonly RunListing[] }) {
  useListedRuns(useShownRuns(useConversationScope()), listings)
  return null
}

/** The surfaces report what they displayed themselves (useAttentionViewing); this detail has no reading lifetime of its own. */
function ignoreDisplayed() {}
