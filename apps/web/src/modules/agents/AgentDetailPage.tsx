import { AutonomousResources, readResourceSelection } from './AutonomousResources'
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
import { SpaceLink as Link, useSpaceNavigate } from '../../core/spaceNav'
import { Loader2, MessageSquare, Ban, Power } from 'lucide-react'
import { toast } from 'sonner'
import { agentsApi, hostsApi } from '../../api/client'
import { committedProfileId, committedVersionId } from '../../api/agents'
import { AgentDetailWritesContext, accessDenied, useAgentDetailWrites, type LaneState, type SaveDefinition, type SaveProfile } from './agentDetailWrites'
import RetryReadButton from './RetryReadButton'
import type { AgentOut, AgentRuntimeProfileOut, AgentRuntimeProfileUpdateBody, AgentVersionOut, Host, HostRuntimeDefinitionOption, Run, Proposal } from '../../types/api'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { Button } from '../../components/ui/button'
import { ConfirmDialog } from '../../components/ui/dialog'
import { Card, CardTitle } from '../../components/ui/card'
import { Badge, StatusBadge } from '../../components/ui/badge'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { EmptyState } from '../../components/ui/empty-state'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../../components/ui/tabs'
import { errMsg } from '../../lib/utils'
import { InputsView, OutputsView, ScheduleView, SafetyView } from './ConfigCards'
import {
  isScheduleEditorValueValid,
  ScheduleEditorFields,
  scheduleConfigFromEditor,
  scheduleEditorFromConfig,
  type ScheduleEditorValue,
} from './ScheduleEditor'
import AssistantSettingsPanel from './AssistantSettingsPanel'
import ProviderSelector from '../providers/ProviderSelector'
import {
  RetrievalToolDomainControls,
  mergeRetrievalToolDomains,
  readRetrievalToolDomains,
  type RetrievalToolDomainState,
} from './RetrievalToolDomainControls'
import AgentOverviewPanel from './AgentOverviewPanel'
import { ContentAccessControl } from '../../components/ContentAccessControl'
import HostExecutionTargetPicker, { type HostExecutionSelection } from '../command_center/HostExecutionTargetPicker'


/**
 * `permitted`: whether this viewer may change it (the server's `can_manage`, or
 * `can_configure_runtime` for Profiles); losing it drops every draft. `open`:
 * permitted and its write lane is not held (a write in flight or not read
 * back). A viewer who cannot still reads every tab and uses its view controls
 * (switching Profiles, raw JSON, version configs, catalog retry); only write
 * controls, grouped in `WriteGroup`, are disabled. The server refuses every write anyway.
 */
const AgentEditable = createContext({ permitted: true, open: true })
function WriteGroup({ children, className = 'space-y-4' }: { children: ReactNode; className?: string }) {
  const { open } = useContext(AgentEditable)
  return <fieldset disabled={!open} className={`m-0 min-w-0 border-0 p-0 ${className}`}>{children}</fieldset>
}

/**
 * What one detail read ended as. `read`: it landed (and says what it read).
 * `superseded`: a newer read for the same entry took over. `left`: the entry
 * ended (another Agent, A → B → A, leaving the page, or access withdrawn).
 */
type DetailRead =
  | { kind: 'read'; definitionConfirmed: boolean; profilesConfirmed: boolean }
  | { kind: 'superseded' }
  | { kind: 'left' }
/** The parts a read-only Retry is for: each reports failure only for itself. */
type ReadNeed = { definition?: boolean; profiles?: boolean; status?: boolean }

export default function AgentDetailPage() {
  const { userId, activeSpaceId } = useSpace()
  return <AgentDetailContent key={JSON.stringify([userId, activeSpaceId])} />
}

function AgentDetailContent() {
  const { agentId } = useParams()
  const { userId, activeSpaceId, spaces = [] } = useSpace()
  const { t } = useAppTranslation()
  const navigate = useSpaceNavigate()
  const [agent, setAgent] = useState<AgentOut | null>(null)
  const [version, setVersion] = useState<AgentVersionOut | null>(null)
  const [versions, setVersions] = useState<AgentVersionOut[]>([])
  const [runtimeProfiles, setRuntimeProfiles] = useState<AgentRuntimeProfileOut[]>([])
  const [hosts, setHosts] = useState<Host[]>([])
  const [runs, setRuns] = useState<Run[]>([])
  const [proposals, setProposals] = useState<Proposal[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false)
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false)
  const [activeTab, setActiveTab] = useState<string | null>(null)
  const [advancedSection, setAdvancedSection] = useState('runtime')
  // A failed Profile read is not "no default Profile": the last confirmed list stays shown.
  const [profilesFailed, setProfilesFailed] = useState(false)
  // A failed version read is not "no version": the panels that need one say so and offer Retry.
  const [versionsFailed, setVersionsFailed] = useState(false)
  const [searchParams] = useSearchParams()
  // The old `?tab=runs` work-history link now opens the Space Runs page for this Agent.
  const redirectToRuns = searchParams.get('tab') === 'runs'
  /**
   * Access was withdrawn (a 403/404 from any read of this Agent, even beside
   * a detail that still answered, or a command's own read back): nothing read
   * under the old access stays — not the detail, versions, Profiles, runs or
   * proposals, not an open dialog, editor draft or pending write. The
   * coordinator has already ended the entry, which drops every callback of it.
   */
  const dropAll = useCallback((error: unknown) => {
    setAgent(null)
    setVersions([])
    setVersion(null)
    setVersionsFailed(false)
    setRuntimeProfiles([])
    setProfilesFailed(false)
    setRuns([])
    setProposals([])
    setResetConfirmOpen(false)
    setStopConfirmOpen(false)
    setLoadError(error)
    setLoading(false)
  }, [])
  // Every write of this page, held here rather than in a tab: one lane per kind
  // of write, closed from before its command is sent until a read confirms it,
  // and one entry per visit, so nothing an earlier visit started lands here.
  const writes = useAgentDetailWrites(agentId, dropAll)
  const { currentEntry, isCurrent, tick, observe, held, run, deny } = writes
  const definitionLane = writes.lane('definition')
  const profileLane = writes.lane('profile')
  const statusLane = writes.lane('status')
  const contextLane = writes.lane('context')
  // The Agent this page shows now, for the basis a definition write names.
  const agentRef = useRef(agent)
  agentRef.current = agent

  useEffect(() => {
    if (agentId && redirectToRuns) {
      navigate(`/runs?agent_id=${encodeURIComponent(agentId)}`, { replace: true })
    }
  }, [agentId, redirectToRuns, navigate])

  useEffect(() => {
    setAgent(null)
    setLoadError(null)
    setLoading(true)
    setRuns([])
    setProposals([])
    setRuntimeProfiles([])
    setProfilesFailed(false)
    setVersions([])
    setVersion(null)
    setVersionsFailed(false)
    setResetConfirmOpen(false)
    setStopConfirmOpen(false)
    setActiveTab(null)
    setAdvancedSection('runtime')
  }, [agentId])

  // Only the latest read of this entry lands: a slow answer for an earlier
  // entry (or an earlier reload) never overwrites the current one.
  const readSeq = useRef(0)
  const latestRead = useRef<Promise<DetailRead> | null>(null)
  // Ends the waiting of whoever awaits the previous read: a newer read takes over at once.
  const supersedePrevious = useRef<((read: DetailRead) => void) | null>(null)
  const reload = useCallback((): Promise<DetailRead> => {
    if (!agentId) return Promise.resolve({ kind: 'left' })
    const own = currentEntry()
    if (!isCurrent(own)) return Promise.resolve({ kind: 'left' })
    const seq = ++readSeq.current
    const startedAt = tick()
    const live = () => seq === readSeq.current && isCurrent(own)
    const ended = (): DetailRead => isCurrent(own) ? { kind: 'superseded' } : { kind: 'left' }
    // A denial of any part is a denial of the whole, as soon as it answers:
    // parallel reads that disagree about access resolve to the narrower
    // answer, without waiting for the others (a slow Host list, a failed detail).
    // Refusals follow the visit, not the read generation: a refusal answering
    // an earlier read of this same visit still withdraws access (a newer read
    // may be stuck behind a slow Host list); `live` decides only what a
    // successful read may show.
    const refused = (error: unknown) => {
      if (!accessDenied(error)) return false
      deny(own, error)
      return true
    }
    const part = <T,>(promise: Promise<T>) => promise.catch(error => { refused(error); return null })
    const answered = (async (): Promise<DetailRead> => {
      let answers
      try {
        answers = await Promise.all([
          agentsApi.get(agentId).catch(error => { if (refused(error)) return null; throw error }),
          part(agentsApi.listVersions(agentId)),
          part(agentsApi.listRunsForAgent(agentId)),
          part(agentsApi.listRuntimeProfiles(agentId)),
          // The viewer's own Host list is not this Agent's: a failed read keeps the last one.
          typeof hostsApi?.list === 'function'
            ? hostsApi.list().then(response => response.items).catch(() => null)
            : Promise.resolve(null),
        ])
      } catch (err) {
        if (!live()) return ended()
        throw err
      }
      if (!live()) return ended()
      const [detail, versionList, rs, profileList, hs] = answers
      if (!detail) return ended()
      setAgent(detail)
      // Every version is projected at the access this same read of the detail
      // computed: a list read before access narrowed never shows a guide the
      // detail now withholds, whether the list read succeeded or failed.
      const redact = (v: AgentVersionOut): AgentVersionOut => detail.system_prompt_withheld ? { ...v, system_prompt: null } : v
      // Only a list holding the detail's exact current version is current: an
      // older list would hand Tools and Schedule an old version to rebuild from.
      const fresh = versionList && (!detail.current_version_id || versionList.some(v => v.id === detail.current_version_id)) ? versionList : null
      setVersionsFailed(fresh === null)
      if (fresh) {
        setVersions(fresh.map(redact))
        const current = fresh.find(v => v.id === detail.current_version_id)
        setVersion(current ? redact(current) : null)
      } else {
        // A failed refresh keeps only what the detail just confirmed: versions
        // from before a new current version are dropped.
        setVersions(list => list.some(v => v.id === detail.current_version_id) ? list.map(redact) : [])
        setVersion(current => current && current.id === detail.current_version_id ? redact(current) : null)
      }
      if (profileList) setRuntimeProfiles(profileList)
      setProfilesFailed(profileList === null)
      if (hs) setHosts(hs)
      setRuns(rs ?? [])
      // A read confirms a committed write only if it started after the commit
      // and shows what the write produced (see `observe`).
      // A stale lane (a refused write whose reread failed) has no version of its
      // own: it is confirmed by a version list holding the current version this
      // read confirmed (`fresh`), never by comparing a version it did not produce.
      observe(own, 'definition', startedAt, target => fresh !== null && (target.stale
        || (target.versionId
          ? fresh.some(v => v.id === target.versionId)
          : detail.current_version_id !== (target.previousVersionId ?? null))))
      observe(own, 'profile', startedAt, target => profileList !== null && (target.stale || !target.profileId || profileList.some(p => p.id === target.profileId)))
      observe(own, 'status', startedAt, () => true)
      agentsApi.listProposals(agentId, 'pending')
        .then(list => { if (live()) setProposals(list) })
        .catch(error => { if (!refused(error) && live()) setProposals([]) })
      return { kind: 'read', definitionConfirmed: fresh !== null, profilesConfirmed: profileList !== null }
    })()
    // A slow read that a newer one replaced is never awaited: its waiters follow the newer read.
    let supersede: (value: DetailRead) => void = () => {}
    const replaced = new Promise<DetailRead>(resolve => { supersede = resolve })
    supersedePrevious.current?.({ kind: 'superseded' })
    supersedePrevious.current = supersede
    answered.catch(() => {})
    const read = Promise.race([answered, replaced])
    latestRead.current = read
    return read
  }, [agentId, currentEntry, deny, isCurrent, observe, tick])

  /** Reads, and when a newer read takes over, follows it to the read that lands. */
  const readLatest = useCallback(async (): Promise<DetailRead> => {
    let pending = reload()
    for (;;) {
      const read = await pending
      if (read.kind !== 'superseded') return read
      const latest = latestRead.current
      if (!latest || latest === pending) return read
      pending = latest
    }
  }, [reload])

  useEffect(() => {
    // A redirecting old link does not load the page it is leaving.
    if (redirectToRuns) return
    let live = true
    setLoading(true)
    setLoadError(null)
    reload()
      .catch(err => { if (live) setLoadError(err) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [reload, redirectToRuns, loadAttempt])

  /**
   * A read-only retry for what the caller is waiting for: it says so only
   * when that part (or a write it would confirm) still could not be read.
   */
  const retryRead = useCallback(async (need: ReadNeed) => {
    const own = currentEntry()
    try {
      const read = await readLatest()
      if (read.kind !== 'read' || !isCurrent(own)) return
      // A write still in flight is not a failed read; one still not read back is.
      // Stop/Restore is confirmed by the detail read alone, whatever the version list did.
      const unread = (lane: 'definition' | 'status' | 'profile') => { const phase = held(lane)?.phase; return phase === 'unread' || phase === 'stale' }
      if ((need.definition && (!read.definitionConfirmed || unread('definition')))
        || (need.status && unread('status'))
        || (need.profiles && (!read.profilesConfirmed || unread('profile')))) toast.error(t('my_agents_ui.detail.retry_failed'))
    } catch (err) {
      if (isCurrent(own)) toast.error(errMsg(err))
    }
  }, [currentEntry, held, isCurrent, readLatest, t])

  /** The reads after a commit; a read that confirms it does so through `observe`. */
  const settleDetail = useCallback(async () => { await readLatest().catch(() => null); return false }, [readLatest])

  const saveDefinition = useCallback<SaveDefinition>((write, messages) => {
    // The version this command is built on; a confirming read shows a later one.
    const previousVersionId = agentRef.current?.current_version_id ?? null
    return run('definition', {
      write,
      messages,
      // The version this command's own transaction created (its receipt), never
      // whatever a later read finds current: another write may have moved it.
      target: (result, error) => ({ versionId: committedVersionId(result, error), previousVersionId }),
      settle: settleDetail,
      onConflict: async () => { const read = await readLatest(); return read.kind === 'read' && read.definitionConfirmed },
    })
  }, [readLatest, run, settleDetail])

  /** A Profile the command itself read back is shown at once (it is the only default if it says so). */
  const showProfile = useCallback((saved: AgentRuntimeProfileOut) => {
    setRuntimeProfiles(list => {
      const merged = list.some(row => row.id === saved.id) ? list.map(row => row.id === saved.id ? saved : row) : [...list, saved]
      return saved.is_default ? merged.map(row => row.id !== saved.id && row.is_default ? { ...row, is_default: false } : row) : merged
    })
  }, [])

  const saveProfile = useCallback<SaveProfile>((write, messages, intent) => run('profile', {
    write,
    messages,
    intent,
    target: (result, error) => ({ ...intent, profileId: (result as AgentRuntimeProfileOut | undefined)?.id ?? committedProfileId(error) ?? intent.profileId ?? null }),
    // The command's own read back of the Profile confirms it; the detail read refreshes the rest.
    settle: async (result, own) => {
      if (result && isCurrent(own)) showProfile(result)
      await settleDetail()
      return Boolean(result)
    },
    onConflict: async () => { const read = await readLatest(); return read.kind === 'read' && read.profilesConfirmed },
  }), [isCurrent, readLatest, run, settleDetail, showProfile])

  // Until this Agent's own detail is read, nothing of another Agent is shown.
  if (loading || (agent && agent.id !== agentId)) return <div className="p-6 flex items-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" /> {t('my_agents_ui.detail.loading')}</div>
  if (!agent) {
    const status = (loadError as { status?: unknown } | null)?.status
    if (!loadError || status === 404 || status === 403) return <div className="p-6 text-muted-foreground">{t('my_agents_ui.detail.not_found')}</div>
    return (
      <div role="alert" className="p-6 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <span>{t('my_agents_ui.detail.load_failed', { error: errMsg(loadError) })}</span>
        <Button size="sm" variant="outline" onClick={() => setLoadAttempt(n => n + 1)}>{t('my_agents_ui.detail.retry')}</Button>
      </div>
    )
  }

  const isAssistant = agent.agent_kind === 'system_assistant'
  const isActive = agent.status === 'active'
  // The server's answer to "may this viewer change it" (`canChangeAgent`, the rule every mutation enforces).
  const canManage = agent.can_manage === true
  // Runtime Profile writes follow their own server rule (an Assistant's configurer, not its readers).
  const canConfigureRuntime = agent.can_configure_runtime === true
  const readOnlyReason = t(agent.created_by_user_id ? 'my_agents_ui.manage_owner_only' : 'my_agents_ui.manage_space_admin_only')
  // A Space owner/admin manages who reads another person's Agent (Access), not its configuration.
  const viewerSpaceRole = spaces.find(space => space.id === activeSpaceId)?.role
  const accessOnly = !canManage && Boolean(agent.created_by_user_id) && (viewerSpaceRole === 'owner' || viewerSpaceRole === 'admin')
  const hostProfile = runtimeProfiles.find(profile => profile.is_default && profile.execution_host_id)
    ?? runtimeProfiles.find(profile => profile.execution_host_id)
  const boundHost = hostProfile?.execution_host_id ? hosts.find(host => host.id === hostProfile.execution_host_id) : null
  // Direct chat's own preconditions: a stopped Agent, a plugin's assistant and a
  // managed Assistant have no direct conversation context to reset (the server refuses them).
  const canDirectChat = isActive && !isAssistant && !agent.source_role_id?.includes('.')
  const canResetHostContext = canDirectChat && Boolean(hostProfile?.execution_host_id && boundHost?.owner_user_id === userId && boundHost.status === 'online')

  // Stop is recoverable: only the status changes, so configuration, Project
  // and Room places and history stay; Restore follows whatever access holds now.
  const toggleStatus = async () => {
    const next = isActive ? 'disabled' : 'active'
    await run('status', {
      write: beforeRead => agentsApi.update(agent.id, { status: next }, undefined, beforeRead),
      messages: {
        saved: t(next === 'disabled' ? 'my_agents_ui.detail.stopped_toast' : 'my_agents_ui.detail.restored_toast'),
        unread: t('my_agents_ui.detail.status_unread'),
      },
      // The command's own read back of the detail confirms it; the reload refreshes the rest.
      settle: async (updated, own) => {
        if (updated && isCurrent(own)) setAgent(previous => ({ ...updated, can_manage: updated.can_manage ?? previous?.can_manage }))
        await settleDetail()
        return Boolean(updated)
      },
    })
  }
  const resetContext = () => run('context', {
    write: () => agentsApi.resetContext(agent.id),
    messages: { saved: t('my_agents_ui.detail.reset_context_done') },
    // Nothing on this page shows the reset; its command answering is the whole result.
    settle: async () => true,
  })
  const statusBusy = statusLane !== null
  const definitionStale = definitionLane?.phase === 'stale'
  const profileStale = profileLane?.phase === 'stale'
  const unreadNotices = [
    definitionLane?.phase === 'unread' && t('my_agents_ui.detail.definition_unread'),
    profileLane?.phase === 'unread' && t('my_agents_ui.detail.profile_saved_unread'),
    statusLane?.phase === 'unread' && t('my_agents_ui.detail.status_unread'),
    // A refused write whose reread failed: Retry is the way back to editing.
    (definitionStale || profileStale) && t('my_agents_ui.detail.conflict_unread'),
  ].filter(Boolean)
  const definitionUnread = definitionLane?.phase === 'unread' || definitionStale
  const profileUnread = profileLane?.phase === 'unread' || profileStale
  const unreadNeed: ReadNeed = { definition: definitionUnread, profiles: profileUnread, status: statusLane?.phase === 'unread' }
  const hostBadgeClass = 'max-w-full min-w-0 break-words [overflow-wrap:anywhere]'

  return (
    <AgentDetailWritesContext.Provider value={writes}>
    <div className="p-4 md:p-6 max-w-3xl space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold flex flex-wrap items-center gap-2 break-words [overflow-wrap:anywhere]">
            {agent.name} <StatusBadge status={agent.status} />
            {isAssistant && <Badge variant="secondary">{t('my_agents_ui.detail.system_managed')}</Badge>}
            {/* A Host the viewer cannot see (another person's paired machine, or an
                unread list) is named generically, and its status is not guessed. */}
            {hostProfile && <Badge className={hostBadgeClass} variant={boundHost && boundHost.status !== 'online' ? 'destructive' : 'secondary'}>
              {boundHost?.name ?? t('my_agents_ui.detail.host_label')}
              {boundHost && boundHost.status !== 'online' ? ` · ${t('my_agents_ui.detail.host_offline')}` : ''}
            </Badge>}
          </h1>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild size="sm" variant="outline">
            <Link to={`/runs?agent_id=${encodeURIComponent(agent.id)}`}>{t('collab_ui.agents.work_history')}</Link>
          </Button>
          {/* A managed Assistant has no content Access of its own (it follows its Project or Space). */}
          {!isAssistant && <ContentAccessControl resourceType="agent" resourceId={agent.id} ownerUserId={agent.created_by_user_id} />}
          {/* Direct chat is offered only where it can start a turn: a stopped
              Agent accepts no new request, a plugin's assistant works only in
              its plugin's Project Rooms, and a managed Assistant only in its
              Rooms (the server refuses all three anyway). */}
          {canDirectChat && (
            <Button asChild size="sm"><Link to={`/agents/${agent.id}/chat`}><MessageSquare className="size-3.5 mr-1" />{t('my_agents_ui.detail.open_chat')}</Link></Button>
          )}
          {canResetHostContext && (
            <>
              <Button size="sm" variant="outline" disabled={contextLane !== null} onClick={() => setResetConfirmOpen(true)}>{t('my_agents_ui.detail.reset_context')}</Button>
              <ConfirmDialog
                open={resetConfirmOpen}
                onOpenChange={setResetConfirmOpen}
                title={t('my_agents_ui.detail.reset_context_title')}
                description={t('my_agents_ui.detail.reset_context_text')}
                confirmLabel={t('my_agents_ui.detail.reset_context')}
                onConfirm={() => { void resetContext() }}
              />
            </>
          )}
          {!isAssistant && canManage && (
            <>
              <Button
                size="sm"
                variant={isActive ? 'destructive' : 'success'}
                disabled={statusBusy}
                onClick={() => { if (isActive) setStopConfirmOpen(true); else void toggleStatus() }}
                title={t(isActive ? 'my_agents_ui.detail.stop_hint' : 'my_agents_ui.detail.restore_hint')}
              >
                {statusLane?.phase === 'writing'
                  ? <Loader2 className="size-3.5 animate-spin" />
                  : isActive
                    ? <><Ban className="size-3.5 mr-1" />{t('my_agents_ui.detail.stop')}</>
                    : <><Power className="size-3.5 mr-1" />{t('my_agents_ui.detail.restore')}</>}
              </Button>
              <ConfirmDialog
                open={stopConfirmOpen}
                onOpenChange={setStopConfirmOpen}
                title={t('my_agents_ui.detail.stop_title')}
                description={t('my_agents_ui.detail.stop_text')}
                confirmLabel={t('my_agents_ui.detail.stop')}
                onConfirm={() => void toggleStatus()}
              />
            </>
          )}
          <Button asChild size="sm" variant="outline"><Link to="/my-agents">{t('my_agents_ui.detail.all_agents')}</Link></Button>
        </div>
      </div>
      {!isActive && !isAssistant && (
        <p role="status" className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">{t('my_agents_ui.detail.stopped_banner')}</p>
      )}
      {!canManage && !isAssistant && (
        <p role="note" className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">{t('my_agents_ui.detail.read_only', { reason: readOnlyReason })}{accessOnly ? ` ${t('my_agents_ui.detail.access_admin')}` : ''}</p>
      )}
      {isAssistant && !canConfigureRuntime && (
        <p role="note" className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">{t('my_agents_ui.detail.model_read_only')}</p>
      )}
      {unreadNotices.length > 0 && (
        // Shown above both tabs: the write it closes stays closed whichever tab is open.
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">
          <span className="min-w-0 break-words [overflow-wrap:anywhere]">{unreadNotices.join(' ')}</span>
          <RetryReadButton onRetry={() => retryRead(unreadNeed)} />
        </div>
      )}

      <Tabs value={activeTab ?? 'overview'} onValueChange={setActiveTab}>
        <TabsList className="w-full flex-wrap justify-start gap-1 h-auto">
          <TabsTrigger value="overview">{t('my_agents_ui.detail.tab_overview')}</TabsTrigger>
          <TabsTrigger value="advanced">{t('my_agents_ui.detail.tab_advanced')}</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="space-y-3">
          {version && <Button size="sm" variant="outline" onClick={() => { setAdvancedSection('tools'); setActiveTab('advanced') }}>
            {t('autonomous_resources.title')}
          </Button>}
          {/* The managed Assistant's identity and guide are system-managed (the
              server refuses its config edits); its profiles follow the Runtime rule. */}
          <AgentOverviewPanel
            agent={agent}
            version={version}
            profiles={runtimeProfiles}
            runs={runs}
            proposals={proposals}
            canEditDefinition={canManage && !isAssistant && !definitionUnread}
            definitionBusy={definitionLane !== null}
            canEditProfiles={canConfigureRuntime}
            profilePending={profileLane}
            profilesFailed={profilesFailed}
            saveDefinition={saveDefinition}
            saveProfile={saveProfile}
            onRetry={() => retryRead({ profiles: true })}
            onOpenRuntime={() => { setAdvancedSection('runtime'); setActiveTab('advanced') }}
          />
        </TabsContent>

        <TabsContent value="advanced" className="space-y-3">
          <p className="text-xs text-muted-foreground">{t('my_agents_ui.detail.advanced_hint')}</p>
          {/* An unread definition write already offers the same Retry above both tabs. */}
          {versionsFailed && !definitionUnread && (
            <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">
              <span className="min-w-0 break-words [overflow-wrap:anywhere]">{t('my_agents_ui.detail.versions_failed')}</span>
              <RetryReadButton onRetry={() => retryRead({ definition: true })} />
            </div>
          )}
          <Tabs value={advancedSection} onValueChange={setAdvancedSection}>
            <TabsList aria-label={t('my_agents_ui.detail.tab_advanced')} className="w-full flex-wrap justify-start gap-1 h-auto">
              <TabsTrigger value="runtime">{t('my_agents_ui.detail.section_runtime')}</TabsTrigger>
              <TabsTrigger value="tools">{t('my_agents_ui.detail.section_tools')}</TabsTrigger>
              <TabsTrigger value="io">{t('my_agents_ui.detail.section_io')}</TabsTrigger>
              <TabsTrigger value="safety">{t('my_agents_ui.detail.section_safety')}</TabsTrigger>
              <TabsTrigger value="schedule">{t('my_agents_ui.detail.section_schedule')}</TabsTrigger>
              <TabsTrigger value="versions">{t('my_agents_ui.detail.section_versions')}</TabsTrigger>
              {isAssistant && <TabsTrigger value="preferences">{t('my_agents_ui.detail.section_preferences')}</TabsTrigger>}
            </TabsList>

            {/* Editing follows the server's write rules; a viewer who cannot change it keeps every view control. */}
            {/* A write in flight, or committed but not read back, keeps its lane's writes closed until a read confirms it. */}
            <AgentEditable.Provider value={{ permitted: canConfigureRuntime, open: canConfigureRuntime && profileLane === null }}>
              <TabsContent value="runtime">
                {/* Runtime Profiles belong to the Agent, not to a version: shown whatever the version read did. */}
                <ModelTab agentId={agent.id} projectId={agent.project_id} versionKey={agent.current_version_id} canCreate={isActive} profiles={runtimeProfiles} profilesFailed={profilesFailed} pending={profileLane} hosts={hosts} saveProfile={saveProfile} onRetry={() => retryRead({ profiles: true })} />
              </TabsContent>
            </AgentEditable.Provider>
            <AgentEditable.Provider value={{ permitted: canManage, open: canManage && definitionLane === null }}>
              <TabsContent value="tools">
                {version ? <div className="space-y-4">
                  <ToolsTab agentId={agent.id} version={version} saveDefinition={saveDefinition} />
                  <AgentEditable.Provider value={{
                    permitted: isAssistant ? canConfigureRuntime : canManage,
                    open: (isAssistant ? canConfigureRuntime : canManage) && definitionLane === null,
                  }}>
                    <AutonomousResourcesCard key={version.id} agentId={agent.id} version={version} saveDefinition={saveDefinition} />
                  </AgentEditable.Provider>
                </div> : <Card><NoVersion failed={versionsFailed} /></Card>}
              </TabsContent>
              <TabsContent value="io">
                {version ? <InputsOutputsTab version={version} /> : <Card><NoVersion failed={versionsFailed} /></Card>}
              </TabsContent>
              <TabsContent value="safety">
                <Card>{version ? <SafetyView version={version} /> : <NoVersion failed={versionsFailed} />}</Card>
              </TabsContent>
              <TabsContent value="schedule">
                {version ? <ScheduleTab agentId={agent.id} version={version} saveDefinition={saveDefinition} /> : <Card><NoVersion failed={versionsFailed} /></Card>}
              </TabsContent>
              <TabsContent value="versions">
                {versionsFailed && versions.length === 0
                  ? <Card><NoVersion failed /></Card>
                  : <VersionsTab agentId={agent.id} versions={versions} currentId={agent.current_version_id} saveDefinition={saveDefinition} />}
              </TabsContent>
              {isAssistant && (
                <TabsContent value="preferences">
                  <AssistantSettingsPanel projectId={agent.project_id} />
                </TabsContent>
              )}
            </AgentEditable.Provider>
          </Tabs>
        </TabsContent>
      </Tabs>
    </div>
    </AgentDetailWritesContext.Provider>
  )
}

function ToolsTab({ agentId, version, saveDefinition }: {
  agentId: string
  /** The detail's exact current version: the basis this edit rebuilds the tool policy from. */
  version: AgentVersionOut
  saveDefinition: SaveDefinition
}) {
  const { permitted, open: editable } = useContext(AgentEditable)
  const { t } = useAppTranslation()
  const [domains, setDomains] = useState<RetrievalToolDomainState>(() => readRetrievalToolDomains(version.tool_policy_json))
  const [saving, setSaving] = useState(false)

  // Versions are immutable: only a different version reseeds the draft, not every reread of the same one
  // (each read hands a new `tool_policy_json` object). Losing the right to change it drops the draft too.
  useEffect(() => {
    setDomains(readRetrievalToolDomains(version.tool_policy_json))
  }, [version.id, permitted])

  async function save() {
    if (!editable) return
    setSaving(true)
    try {
      // The whole policy is rebuilt from `version`; the server refuses it if the current version moved meanwhile.
      await saveDefinition(
        beforeRead => agentsApi.updateConfig(agentId, { tool_policy_json: mergeRetrievalToolDomains(version.tool_policy_json, domains), expected_current_version_id: version.id }, undefined, beforeRead),
        { saved: 'Retrieval tool settings updated (new version created)', unread: t('my_agents_ui.detail.saved_unread'), conflict: t('my_agents_ui.detail.config_conflict'), conflictUnread: t('my_agents_ui.detail.conflict_unread') },
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card className="space-y-4">
      <div>
        <CardTitle>Managed-run retrieval tools</CardTitle>
        <p className="mt-1 text-xs text-muted-foreground">
          These Agent permissions are immutable version policy shared by all selected Runtime Profiles. Runtime configuration cannot grant itself additional tools.
        </p>
      </div>
      <WriteGroup>
        <RetrievalToolDomainControls value={domains} onChange={setDomains} />
        <Button size="sm" onClick={save} disabled={saving}>
          {saving ? <Loader2 className="size-4 animate-spin" /> : 'Save tool settings'}
        </Button>
      </WriteGroup>
    </Card>
  )
}

function AutonomousResourcesCard({ agentId, version, saveDefinition }: {
  agentId: string
  version: AgentVersionOut
  saveDefinition: SaveDefinition
}) {
  const { permitted, open: editable } = useContext(AgentEditable)
  const { t } = useAppTranslation()
  const [resources, setResources] = useState(() => readResourceSelection(version.context_policy_json))
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    setResources(readResourceSelection(version.context_policy_json))
  }, [version.context_policy_json, permitted])

  async function save() {
    if (!editable) return
    setSaving(true)
    try {
      await saveDefinition(
        beforeRead => agentsApi.updateConfig(agentId, {
          system_resources: resources,
          expected_current_version_id: version.id,
        }, undefined, beforeRead),
        { saved: t('autonomous_resources.saved'), unread: t('my_agents_ui.detail.saved_unread'), conflict: t('my_agents_ui.detail.config_conflict') },
      )
    } finally {
      setSaving(false)
    }
  }

  return <Card className="space-y-4">
    <CardTitle>{t('autonomous_resources.title')}</CardTitle>
    <WriteGroup>
      <AutonomousResources agentId={agentId} value={resources} onChange={setResources} />
      <Button size="sm" onClick={save} disabled={saving}>{t('autonomous_resources.save')}</Button>
    </WriteGroup>
  </Card>
}

function NoVersion({ failed = false }: { failed?: boolean }) {
  const { t } = useAppTranslation()
  return <p className="text-sm text-muted-foreground">{t(failed ? 'my_agents_ui.detail.versions_failed' : 'my_agents_ui.detail.no_version')}</p>
}

// ── Inputs & outputs ─────────────────────────────────────────────────────────

function InputsOutputsTab({ version }: { version: AgentVersionOut }) {
  return (
    <div className="space-y-4">
      <Card className="space-y-4"><InputsView version={version} /></Card>
      <Card><OutputsView version={version} /></Card>
    </div>
  )
}

// ── Schedule (editable) ─────────────────────────────────────────────────────────

function ScheduleTab({ agentId, version, saveDefinition }: { agentId: string; version: AgentVersionOut; saveDefinition: SaveDefinition }) {
  const { permitted, open: editable } = useContext(AgentEditable)
  const { t } = useAppTranslation()
  const [schedule, setSchedule] = useState<ScheduleEditorValue>(() =>
    scheduleEditorFromConfig(version.schedule_config_json),
  )
  const [saving, setSaving] = useState(false)

  // Versions are immutable: only a different version reseeds the editor, not every reread of the same one.
  // Losing the right to change it drops the draft, so it never returns when that right does.
  useEffect(() => {
    setSchedule(scheduleEditorFromConfig(version.schedule_config_json))
  }, [version.id, permitted])

  async function save() {
    if (!editable) return
    setSaving(true)
    try {
      await saveDefinition(
        beforeRead => agentsApi.updateConfig(agentId, { schedule_config_json: scheduleConfigFromEditor(schedule), expected_current_version_id: version.id }, undefined, beforeRead),
        { saved: 'Schedule updated (new version created)', unread: t('my_agents_ui.detail.saved_unread'), conflict: t('my_agents_ui.detail.config_conflict'), conflictUnread: t('my_agents_ui.detail.conflict_unread') },
      )
    } finally { setSaving(false) }
  }

  return (
    <Card className="space-y-4">
      <ScheduleView version={version} />
      <WriteGroup className="border-t border-border pt-4 space-y-3">
        <CardTitle>Edit schedule</CardTitle>
        <ScheduleEditorFields value={schedule} onChange={setSchedule} />
        <p className="text-xs text-muted-foreground">Stored on the agent version. Actual scheduled execution is wired separately and not driven from here.</p>
        <Button size="sm" onClick={save} disabled={saving || !isScheduleEditorValueValid(schedule)}>{saving ? <Loader2 className="size-4 animate-spin" /> : 'Save schedule'}</Button>
      </WriteGroup>
    </Card>
  )
}

// ── Model (editable) ──────────────────────────────────────────────────────────

function ModelTab({
  agentId,
  projectId,
  versionKey,
  canCreate,
  profiles,
  profilesFailed,
  pending,
  hosts,
  saveProfile,
  onRetry,
}: {
  agentId: string
  projectId: string | null
  /** The Agent's current version id: a new version reseeds the composer. */
  versionKey: string | null
  /**
   * Whether a new Profile may be created: the server refuses creating one (and
   * resolving a Host target) for a stopped Agent, while its existing Profiles stay editable.
   */
  canCreate: boolean
  profiles: AgentRuntimeProfileOut[]
  /** The latest Profile read failed: `profiles` is the last confirmed list, possibly empty. */
  profilesFailed: boolean
  /** A Profile write in flight or committed but not read back (held by the detail, so a tab switch keeps it). */
  pending: LaneState | null
  hosts: Host[]
  saveProfile: SaveProfile
  onRetry: () => Promise<void>
}) {
  const { permitted, open: editable } = useContext(AgentEditable)
  const { t } = useAppTranslation()
  const defaultProfile = profiles.find(profile => profile.is_default) ?? profiles[0] ?? null
  const pendingProfileId = pending?.target.profileId ?? null
  const [selectedProfileId, setSelectedProfileId] = useState(pendingProfileId ?? defaultProfile?.id ?? '')
  const selectedProfile = selectedProfileId
    ? profiles.find(profile => profile.id === selectedProfileId) ?? null
    : null
  // A selected Profile not in the list is one saved but not read back yet: it is
  // not a new Profile, so Save stays closed until it is read (no second create).
  const unreadProfile = Boolean(selectedProfileId) && selectedProfile === null
  // A list that failed to load is not "no Profiles": composing a first default
  // Profile from it could replace the one that exists.
  const unloaded = profilesFailed && profiles.length === 0
  // A new Profile for a stopped Agent would only be refused: nothing is composed for it.
  const creationClosed = !canCreate && !selectedProfileId
  const blocked = pending !== null || unreadProfile || unloaded || creationClosed
  // Nothing is composed for a Profile not read back yet, or with no confirmed list:
  // the form would show defaults (and a Host) that are not that Profile's.
  const composable = !unreadProfile && !unloaded && !creationClosed
  // The saved execution target the form is seeded from (a new Profile inherits the default's).
  const savedExecution = hostExecutionSelection(selectedProfile === null && profiles.length > 0 ? defaultProfile : selectedProfile)
  // Everything that reseeds the composer, known in the render that changes it.
  // The Host draft belongs to one seed: under any other it is the saved target,
  // so no render shows a Host chosen for another Profile, definition version
  // or access, and the picker (keyed on it) remounts once per reseed.
  const executionSeed = `${selectedProfileId || 'new'}:${selectedProfile?.updated_at ?? ''}:${versionKey ?? ''}:${permitted}`
  const [hostDraft, setHostDraft] = useState<{ seed: string; value: HostExecutionSelection | null } | null>(null)
  // Dropped (not just hidden) in the render that reseeds, before anything
  // commits: a seed that comes back (the right lost, then regained) starts clean.
  if (hostDraft && hostDraft.seed !== executionSeed) setHostDraft(null)
  const hostExecution = hostDraft?.seed === executionSeed ? hostDraft.value : savedExecution
  // A write from a picker of an earlier seed (an answer after its remount) lands under that seed and is ignored.
  function setHostExecution(update: (current: HostExecutionSelection | null) => HostExecutionSelection | null) {
    setHostDraft(draft => ({ seed: executionSeed, value: update(draft?.seed === executionSeed ? draft.value : savedExecution) }))
  }
  const runtimeConfig = (selectedProfile?.runtime_config_json ?? {}) as Record<string, unknown>
  const runtimePolicy = (selectedProfile?.runtime_policy_json ?? {}) as Record<string, unknown>
  const [name, setName] = useState(selectedProfile?.name ?? 'Default')
  const [runtimeKey, setRuntimeKey] = useState(
    selectedProfile?.runtime_key ?? 'opencode',
  )
  // The Profile's provider binding is its own authority (`provider_binding`),
  // not something re-derived here from backend_mode plus a model string.
  const [model, setModel] = useState(selectedProfile?.provider_binding?.model ?? '')
  const [providerSelection, setProviderSelection] = useState<{ provider_id: string; model: string } | null>(
    providerSelectionFromBinding(selectedProfile),
  )
  const [backendMode, setBackendMode] = useState<'runtime_native' | 'model_provider'>(selectedProfile?.backend_mode ?? 'runtime_native')
  const [enabled, setEnabled] = useState(selectedProfile?.enabled ?? true)
  const [isDefault, setIsDefault] = useState(selectedProfile?.is_default ?? profiles.length === 0)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [saving, setSaving] = useState(false)
  // Runtime selection comes only from the ACP catalog. Backend support is
  // read from each runtime's definition, not inferred from its display name.
  const [cliAdapters, setCliAdapters] = useState<HostRuntimeDefinitionOption[]>([])
  // A catalog that failed to load is not a catalog that says "unsupported".
  // Do not swallow it: the backend-mode controls would disappear while the
  // Profile still claimed provider mode, leaving no way back.
  const [catalogError, setCatalogError] = useState<string | null>(null)
  // An empty catalog and a catalog that has not answered yet are different
  // facts. Do not treat a catalog that has not answered as an empty catalog.
  // An open `model_provider` Profile would show "this runtime does not support
  // a ModelProvider binding" until the first response landed.
  const [catalogLoading, setCatalogLoading] = useState(true)
  const [providerModeNotice, setProviderModeNotice] = useState<string | null>(null)
  const loadCatalog = useCallback(() => {
    setCatalogLoading(true)
    hostsApi.listRuntimeDefinitions()
      .then(result => { setCliAdapters(result.items); setCatalogError(null) })
      .catch(error => { setCliAdapters([]); setCatalogError(errMsg(error)) })
      .finally(() => { setCatalogLoading(false) })
  }, [])
  useEffect(() => { loadCatalog() }, [loadCatalog])
  const adapter = cliAdapters.find(candidate => candidate.runtime_key === runtimeKey) ?? null
  const supportsModelProvider = adapter?.supports_model_provider === true
  // Either backend mode is valid on either Host kind: a dispatched Run is
  // handed a short-lived proxy lease URL, never a key, and the daemon's
  // bound-run environment filter keeps a paired machine's own vendor keys out
  // of it (AGENT_RUNTIME_AUTHORITY, "Paired Host path"). What `model_provider`
  // may not be is *unbound* — the complete execution target below is what
  // admission actually requires.
  const canUseModelProvider = supportsModelProvider
  const supportsProviderSelection = backendMode === 'model_provider' && canUseModelProvider
  const requireClaudeCompatible = adapter?.provider_api === 'claude_compatible'
  const requireOpenAiCompatible = adapter?.provider_api === 'openai_compatible'
  const requireVendorCompatible = adapter?.provider_api === 'vendor'
  useEffect(() => {
    setSelectedProfileId(pendingProfileId ?? defaultProfile?.id ?? '')
  }, [agentId, defaultProfile?.id])
  // The Profile a committed command named stays selected until it is read back.
  useEffect(() => {
    if (pendingProfileId) setSelectedProfileId(pendingProfileId)
  }, [pendingProfileId])

  // The one place the composer is seeded from. "New profile" only clears the
  // selection. Do not also write defaults in the click handler. This effect
  // is keyed on that selection and fires on the transition the click causes,
  // so those defaults would be overwritten a render later. A new Profile inherits the default
  // Profile's execution target, which is what a second Profile for the same
  // Agent almost always wants and is the only complete target the composer
  // can offer without another round of picking.
  useEffect(() => {
    const composingNew = selectedProfile === null && profiles.length > 0
    const execution = hostExecutionSelection(composingNew ? defaultProfile : selectedProfile)
    setName(selectedProfile?.name ?? (composingNew ? 'New runtime profile' : 'Default'))
    setRuntimeKey(selectedProfile?.runtime_key ?? execution?.runtime_key ?? 'opencode')
    setBackendMode(selectedProfile?.backend_mode ?? 'runtime_native')
    setModel(selectedProfile?.provider_binding?.model ?? '')
    setProviderSelection(providerSelectionFromBinding(selectedProfile))
    setProviderModeNotice(null)
    setEnabled(selectedProfile?.enabled ?? true)
    setIsDefault(selectedProfile?.is_default ?? profiles.length === 0)
    // The Host draft needs no reset here: it is bound to `executionSeed`.
    // A reread that changed the selected Profile (a Retry after a committed save) or the
    // definition version reseeds it too, and losing the right to change it drops the draft.
  }, [selectedProfile?.id, selectedProfile?.updated_at, versionKey, permitted])

  function changeRuntime(nextRuntimeKey: string) {
    setRuntimeKey(nextRuntimeKey)
    setHostExecution(current => current ? { ...current, runtime_key: nextRuntimeKey } : current)
    const nextAdapter = cliAdapters.find(candidate => candidate.runtime_key === nextRuntimeKey)
    if (nextAdapter && !nextAdapter.supports_model_provider) {
      resetToRuntimeNative(`${nextAdapter.display_name} runs on its own account; this Profile was switched back to runtime-native mode.`)
    }
  }

  /** Undo a provider binding the new target cannot honour, and say so. */
  function resetToRuntimeNative(reason: string) {
    if (backendMode === 'runtime_native') return
    setProviderModeNotice(reason)
    setBackendMode('runtime_native')
    setProviderSelection(null)
    setModel('')
  }

  function changeExecutionTarget(next: HostExecutionSelection | null) {
    setHostExecution(() => next)
    if (!next) return
    // Only the runtime can refuse the binding; the Host kind cannot.
    changeRuntime(next.runtime_key)
  }

  function changeBackendMode(nextMode: 'runtime_native' | 'model_provider') {
    setBackendMode(nextMode)
    setProviderModeNotice(null)
    if (nextMode === 'runtime_native') {
      setProviderSelection(null)
      setModel('')
    }
  }

  function changeProviderSelection(next: { provider_id: string; model: string } | null) {
    setProviderSelection(next)
    if (next?.model) setModel(next.model)
    if (!next) setModel('')
  }

  /** The Model field and the provider selection name one model; save reads the selection first. */
  function changeModel(next: string) {
    setModel(next)
    setProviderSelection(current => current ? { ...current, model: next } : current)
  }

  async function save() {
    if (!editable || blocked) return
    const selectedModel = providerSelection?.model || model.trim()
    if (!hostExecution) {
      toast.error('Choose an available Host, runtime and installation before saving this Profile')
      return
    }
    if (backendMode === 'model_provider' && (!canUseModelProvider || !providerSelection?.provider_id || !selectedModel)) {
      toast.error('ModelProvider mode requires a runtime that supports it and an explicit ModelProvider and model')
      return
    }
    setSaving(true)
    try {
      // Retired runtime/model keys are refused by the server (B58). Deleting
      // them here would have turned an authority violation into a silent save.
      const fields = {
        name: name.trim() || 'Default',
        runtime_key: runtimeKey,
        backend_mode: backendMode,
        execution_host_id: hostExecution.host_id,
        workspace_location_id: hostExecution.workspace_location_id,
        workspace_mode: hostExecution.workspace_mode,
        runtime_installation: hostExecution.installation,
        model_provider_id: backendMode === 'model_provider' ? providerSelection?.provider_id ?? null : null,
        model_name: backendMode === 'model_provider' ? selectedModel : null,
        enabled,
        is_default: isDefault,
      }
      const created: { id: string | null } = { id: null }
      // An edit submits every field as this form read it: each is also sent as
      // the expected basis, so a value saved elsewhere since then is a 409
      // (nothing written, the page reloads) instead of being put back.
      // The option bags are not edited here, so an update leaves them as stored.
      const update = selectedProfile ? { ...fields, expected: runtimeProfileBasis(selectedProfile) } : null
      const outcome = await saveProfile(async beforeRead => {
        try {
          if (selectedProfile && update) return await agentsApi.updateRuntimeProfile(agentId, selectedProfile.id, update, undefined, beforeRead)
          const profile = await agentsApi.createRuntimeProfile(agentId, { ...fields, runtime_config_json: runtimeConfig, runtime_policy_json: runtimePolicy }, undefined, beforeRead)
          created.id = profile.id
          return profile
        } catch (err) {
          // Created, only its read back failed: the receipt still names it.
          if (!selectedProfile) created.id = committedProfileId(err)
          throw err
        }
      }, { saved: 'Runtime profile saved', unread: t('my_agents_ui.detail.profile_saved_unread'), conflict: t('my_agents_ui.detail.profile_conflict'), conflictUnread: t('my_agents_ui.detail.conflict_unread') }, { profileId: selectedProfile?.id ?? null })
      // The form now edits the Profile it created; left on the empty selection,
      // a second Save would create it again (and one not read back keeps Save closed).
      if ((outcome === 'saved' || outcome === 'unread') && created.id) setSelectedProfileId(created.id)
    } finally { setSaving(false) }
  }

  /** Clearing the selection is the whole action; the reset effect above seeds the form. */
  function newProfile() {
    setSelectedProfileId('')
  }

  const selectedHost = selectedProfile?.execution_host_id
    ? hosts.find(host => host.id === selectedProfile.execution_host_id)
    : null

  return (
    <Card className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>Runtime Profiles</CardTitle>
        {/* Only a read Profile bound to a Host names where it runs; a new, unread,
            unloaded or unbound one claims no Host. A Host the viewer cannot list is named generically. */}
        {selectedProfile?.execution_host_id && (
          <Badge className="max-w-full min-w-0 break-words [overflow-wrap:anywhere]" variant={selectedHost?.kind === 'remote' ? 'secondary' : 'muted'}>
            {selectedHost?.kind === 'server'
              ? t('my_agents_ui.detail.server_runtime')
              : selectedHost?.name ?? t('my_agents_ui.detail.host_label')}
            {selectedHost?.kind === 'remote' ? ` · ${t('my_agents_ui.detail.host_owner_managed')}` : ''}
          </Badge>
        )}
        {canCreate && <WriteGroup className=""><Button size="sm" variant="outline" onClick={newProfile}>New profile</Button></WriteGroup>}
      </div>
      {creationClosed && !unloaded && (
        <p role="note" className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">{t('my_agents_ui.detail.profile_create_stopped')}</p>
      )}
      {selectedProfile?.execution_host_id && selectedHost?.kind === 'remote' && (
        <p className="min-w-0 break-words text-xs text-muted-foreground rounded-md border border-border bg-muted/20 px-3 py-2 [overflow-wrap:anywhere]">
          Host{' '}
          <span className="font-mono [overflow-wrap:anywhere]">{selectedHost.name}</span> using installation{' '}
          <span className="font-mono [overflow-wrap:anywhere]">{selectedProfile.runtime_installation}</span>. Only the host owner can trigger this specialist from a Room.
        </p>
      )}
      {selectedHost?.kind === 'server' && (
        <p className="text-xs text-muted-foreground rounded-md border border-border bg-muted/20 px-3 py-2">
          Server Runtime is provisioned and health-checked by Rainver. Its native account is instance-wide and shared by people authorized to execute Agents there.
        </p>
      )}
      {/* A committed, unread Profile command is reported once, above the tabs. */}
      {!pending && (profilesFailed || unreadProfile) && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">
          <span className="min-w-0 break-words [overflow-wrap:anywhere]">{t(unreadProfile ? 'my_agents_ui.detail.profile_saved_unread' : profiles.length ? 'my_agents_ui.detail.model_profiles_stale' : 'my_agents_ui.detail.runtime_profiles_failed')}</span>
          <RetryReadButton onRetry={onRetry} />
        </div>
      )}
      {profiles.length > 0 && (
        <div className="space-y-1.5">
          <label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">Profile</label>
          <Select
            ariaLabel="Profile"
            value={selectedProfileId}
            onChange={setSelectedProfileId}
            disabled={pending !== null}
            options={[
              ...profiles.map(profile => ({
                value: profile.id,
                label: `${profile.name}${profile.is_default ? ' · default' : ''}${profile.enabled ? '' : ' · disabled'} · ${profile.runtime_key}`,
              })),
              // A saved Profile not read back yet keeps its place, never a blank choice.
              ...(unreadProfile ? [{ value: selectedProfileId, label: t('my_agents_ui.detail.profile_unread_option'), disabled: true }] : []),
            ]}
          />
        </div>
      )}
      {composable && <>
      <WriteGroup>
      <div className="space-y-1.5">
        <label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">Name</label>
        <Input value={name} onChange={e => setName(e.target.value)} placeholder="Default" />
      </div>
      <div className="space-y-2">
        <p className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">Execution target</p>
        <HostExecutionTargetPicker
          // Remounted per Profile so a parent-driven clear is unambiguous: the
          // picker's own sync effect ignores a null value (that is what it
          // emits for an incomplete selection of its own), so without a fresh
          // mount it would keep showing the previous Profile's Host. Losing
          // (or regaining) the right to change it remounts it as well, so its
          // own unsaved Host, folder and runtime choice is dropped with the draft.
          // Without the right it shows the saved target from that very render:
          // the reset effect runs only after the remount, and the picker
          // ignores the null an unbound Profile has, so the draft would stay.
          // Any other reseed (a new definition version, a reread Profile)
          // remounts it too. The key is derived in the render that reseeds,
          // so each reseed mounts it once, already with the reseeded target.
          key={executionSeed}
          projectId={projectId}
          backendMode={backendMode}
          optionalDefaultFolder
          value={permitted ? hostExecution : savedExecution}
          onChange={changeExecutionTarget}
          onRuntimeChange={changeRuntime}
          disabled={saving}
        />
      </div>
      </WriteGroup>
      {catalogError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs">
          <span className="min-w-0 break-words [overflow-wrap:anywhere]">The runtime catalog could not be loaded, so backend-mode support is unknown: {catalogError}</span>
          <Button size="sm" variant="outline" onClick={loadCatalog}>Retry catalog</Button>
        </div>
      )}
      <WriteGroup>
      {providerModeNotice && (
        <p role="status" className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">{providerModeNotice}</p>
      )}
      {/* Kept on screen whenever the Profile still claims provider mode, even
          when the runtime or Host cannot support it — otherwise the only
          control that can undo that claim disappears with it. */}
      {(supportsModelProvider || backendMode === 'model_provider') && (
        <label className="block space-y-1.5">
          <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Backend mode</span>
          <Select
            ariaLabel="Backend mode"
            value={backendMode}
            onChange={value => changeBackendMode(value as 'runtime_native' | 'model_provider')}
            options={[
              { value: 'runtime_native', label: 'Runtime native account' },
              { value: 'model_provider', label: 'Rainver ModelProvider proxy', disabled: !catalogLoading && !canUseModelProvider },
            ]}
          />
          <p className="text-xs text-muted-foreground">
            Native mode uses the selected runtime copy&apos;s own login. Provider mode sends requests through Rainver&apos;s short-lived proxy lease; the upstream key never reaches the runtime process.
          </p>
          {backendMode === 'model_provider' && !canUseModelProvider && !catalogLoading && (
            <p role="alert" className="text-xs text-destructive">
              {catalogError
                ? 'Backend-mode support cannot be confirmed while the runtime catalog is unavailable.'
                : `${adapter?.display_name ?? runtimeKey} does not support a Rainver ModelProvider binding.`}
              {' '}Switch this Profile back to the runtime native account to save it.
            </p>
          )}
        </label>
      )}
      {selectedProfile && (
        <p className="min-w-0 break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {/* The Provider by name; its id is not a label. */}
          {selectedProfile.provider_binding?.state === 'bound'
            ? t('my_agents_ui.detail.provider_bound', {
                provider: selectedProfile.model?.provider_name ?? t('my_agents_ui.detail.provider_generic'),
                model: selectedProfile.provider_binding.model ?? t('my_agents_ui.detail.provider_default_model'),
              })
            : t('my_agents_ui.detail.provider_unbound')}
        </p>
      )}
      {/* A viewer who cannot change it reads the saved binding above, without a catalog read. */}
      {supportsProviderSelection && editable && (
        <ProviderSelector
          value={providerSelection}
          onChange={changeProviderSelection}
          required={false}
          requireClaudeCompatible={requireClaudeCompatible}
          requireOpenAiCompatible={requireOpenAiCompatible}
          requireVendorCompatible={requireVendorCompatible}
          emptyLabel={adapter ? `${adapter.display_name} default` : 'Agent/space default provider'}
        />
      )}
      {backendMode === 'model_provider' && <div className="space-y-1.5">
        <label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">Model</label>
        <Input
          value={model}
          onChange={e => changeModel(e.target.value)}
          placeholder={providerSelection?.provider_id ? 'claude-sonnet-4-6' : 'Provider default'}
          className="font-mono"
          disabled={supportsProviderSelection && !providerSelection?.provider_id}
        />
      </div>}
      </WriteGroup>
      <div>
        <button type="button" onClick={() => setShowAdvanced(s => !s)} className="text-xs text-muted-foreground underline">
          {showAdvanced ? 'Hide' : 'Show'} advanced (raw JSON)
        </button>
        {showAdvanced && (
          <pre className="mt-2 text-xs bg-muted rounded-md p-3 overflow-auto">{JSON.stringify({
            runtime_config_json: runtimeConfig,
            runtime_policy_json: runtimePolicy,
          }, null, 2)}</pre>
        )}
      </div>
      <WriteGroup>
      <div className="flex flex-wrap gap-4">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} /> Enabled
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={isDefault} onChange={e => setIsDefault(e.target.checked)} /> Default for this agent
        </label>
      </div>
      <Button size="sm" aria-label="Save runtime profile" onClick={save} disabled={saving || blocked}>{saving || pending?.phase === 'writing' ? <Loader2 className="size-4 animate-spin" /> : 'Save runtime profile'}</Button>
      </WriteGroup>
      </>}
    </Card>
  )
}

/**
 * What a whole-form edit read for every field it submits (the server checks
 * each on the locked row). `model` mirrors the stored provider and model.
 */
export function runtimeProfileBasis(profile: AgentRuntimeProfileOut): NonNullable<AgentRuntimeProfileUpdateBody['expected']> {
  return {
    name: profile.name,
    runtime_key: profile.runtime_key,
    backend_mode: profile.backend_mode,
    execution_host_id: profile.execution_host_id,
    workspace_location_id: profile.workspace_location_id,
    workspace_mode: profile.workspace_mode,
    runtime_installation: profile.runtime_installation,
    model_provider_id: profile.model?.provider_id ?? null,
    model_name: profile.model?.model ?? null,
    enabled: profile.enabled,
    is_default: profile.is_default,
  }
}

/** A Profile's provider binding is the authority for what it is bound to. */
function providerSelectionFromBinding(profile: AgentRuntimeProfileOut | null): { provider_id: string; model: string } | null {
  const binding = profile?.provider_binding
  if (!binding || binding.state !== 'bound' || !binding.provider_id) return null
  return { provider_id: binding.provider_id, model: binding.model ?? '' }
}

function hostExecutionSelection(profile: AgentRuntimeProfileOut | null): HostExecutionSelection | null {
  if (!profile?.execution_host_id || !profile.workspace_mode || !profile.runtime_installation) return null
  if (profile.workspace_mode === 'location' && !profile.workspace_location_id) return null
  return {
    host_id: profile.execution_host_id,
    workspace_location_id: profile.workspace_mode === 'managed' ? null : profile.workspace_location_id,
    workspace_mode: profile.workspace_mode,
    runtime_key: profile.runtime_key,
    installation: profile.runtime_installation,
  }
}

// ── Versions ────────────────────────────────────────────────────────────────────

function VersionsTab({ agentId, versions, currentId, saveDefinition }: {
  agentId: string; versions: AgentVersionOut[]; currentId: string | null; saveDefinition: SaveDefinition
}) {
  const { open: editable } = useContext(AgentEditable)
  const { t } = useAppTranslation()
  const [busy, setBusy] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)

  async function restore(versionId: string) {
    if (!editable) return
    setBusy(versionId)
    try {
      await saveDefinition(
        beforeRead => agentsApi.restoreVersion(agentId, versionId, undefined, beforeRead),
        { saved: t('my_agents_ui.detail.version_restored'), unread: t('my_agents_ui.detail.saved_unread') },
      )
    } finally { setBusy(null) }
  }

  if (versions.length === 0) return <Card><EmptyState title={t('my_agents_ui.detail.version_empty')} /></Card>

  return (
    <div className="space-y-3">
      {versions.map(v => (
        <Card key={v.id}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium flex flex-wrap items-center gap-2">
                {v.version_label}
                {v.id === currentId && <Badge variant="success">{t('my_agents_ui.detail.version_current')}</Badge>}
                {v.source_proposal_id && <Badge variant="outline">{t('my_agents_ui.detail.version_from_proposal')}</Badge>}
              </p>
              <p className="text-xs text-muted-foreground">{formatDateTime(v.created_at)}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="ghost" onClick={() => setOpen(open === v.id ? null : v.id)}>{t(open === v.id ? 'my_agents_ui.detail.version_hide' : 'my_agents_ui.detail.version_view')}</Button>
              {v.id !== currentId && (
                <Button size="sm" variant="outline" disabled={!editable || busy === v.id} onClick={() => restore(v.id)}>
                  {busy === v.id ? <Loader2 className="size-4 animate-spin" /> : t('my_agents_ui.detail.version_restore')}
                </Button>
              )}
            </div>
          </div>
          {open === v.id && (
            <pre className="mt-3 text-xs bg-muted rounded-md p-3 overflow-auto max-h-80">{JSON.stringify({
              system_prompt: v.system_prompt,
              prompt_provenance_json: v.prompt_provenance_json,
              context_policy_json: v.context_policy_json,
              memory_policy_json: v.memory_policy_json,
              output_policy_json: v.output_policy_json,
              schedule_config_json: v.schedule_config_json,
            }, null, 2)}</pre>
          )}
        </Card>
      ))}
      <p className="text-xs text-muted-foreground">{t('my_agents_ui.detail.version_restore_note')}</p>
    </div>
  )
}
