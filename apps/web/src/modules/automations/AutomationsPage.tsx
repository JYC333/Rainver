import { sourceWorkPath } from '../agent_work/workLinks'
import { Textarea } from '../../components/ui/textarea'
import { useState, useEffect, useId, useRef } from 'react'
import { Archive, Clock, Loader2, Pause, Play, Plus, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import { AUTOMATION_TARGET_TYPES, automationTargetDefinition, ScheduleSpecSchema, type JsonValue, type ScheduleSpec } from '@rainver/protocol'
import { automationsApi, agentsApi, evolutionApi, projectsApi } from '../../api/client'
import type { AutomationOut, AutomationTargetType, AutomationTriggerType, AgentOut, EvolvableAsset, EvolvableAssetVersion, Project, WorkflowExecutionSummary } from '../../types/api'
import { isCommandOutcomeUnknown } from '../../api/conversation'
import { useMountedSession } from '../../hooks/useMountedSession'
import { useSpace } from '../../contexts/SpaceContext'
import { useAuth } from '../../contexts/AuthContext'
import { SpaceLink } from '../../core/spaceNav'
import { Card, CardTitle } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Select } from '../../components/ui/select'
import { Input } from '../../components/ui/input'
import { Badge, StatusBadge } from '../../components/ui/badge'
import { loadAllPages } from '../../lib/loadAllPages'
import { errMsg } from '../../lib/utils'
import { formatDateTime, formatNumber } from '../../i18n/format'
import i18n, { useAppTranslation } from '../../i18n'
import { scheduleRuleText } from '../../i18n/scheduleRuleText'

const BROWSER_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

const CRON_PRESETS: { label: string; expr: string }[] = [
  { label: 'Every 15 min', expr: '*/15 * * * *' },
  { label: 'Hourly', expr: '0 * * * *' },
  { label: 'Daily 9am', expr: '0 9 * * *' },
  { label: 'Weekdays 9am', expr: '0 9 * * 1-5' },
]

const fieldLabel = 'text-[11px] font-medium text-muted-foreground uppercase tracking-wider'
const selectCls = 'flex h-9 w-full rounded-md border border-border bg-input px-3 text-sm'

/** The Automation's time rule (`config_json.schedule`, any `ScheduleSpec`), or null for a legacy cron. */
function storedRule(config: Record<string, unknown> | null | undefined): ScheduleSpec | null {
  const rule = ScheduleSpecSchema.safeParse(config?.schedule)
  return rule.success ? rule.data : null
}

function cfgString(cfg: Record<string, unknown> | null, key: string): string {
  const v = cfg?.[key]
  return typeof v === 'string' ? v : ''
}

function cfgBool(cfg: Record<string, unknown> | null, key: string): boolean {
  return cfg?.[key] === true
}

function cfgBoolDefault(cfg: Record<string, unknown> | null, key: string, fallback: boolean): boolean {
  const value = cfg?.[key]
  return typeof value === 'boolean' ? value : fallback
}

/** The Automation's registered target. A config without one is an Agent run, as the server reads it. */
function automationTarget(auto: AutomationOut): AutomationTargetType {
  const target = cfgString(auto.config_json, 'target_type') || 'agent_run'
  return (AUTOMATION_TARGET_TYPES as readonly string[]).includes(target) ? target as AutomationTargetType : 'agent_run'
}

function shortTargetLabel(target: AutomationTargetType): string {
  return i18n.t(`management_ui.automations.target.${target}`)
}

/** The targets whose Project binding a person can change here; the server refuses it for the rest. */
function bindsProject(target: AutomationTargetType): boolean {
  return target === 'agent_run' || target === 'workflow'
}

function spawnsRuns(target: AutomationTargetType): boolean {
  return automationTargetDefinition(target)?.spawns_runs !== 'none'
}

function defaultName(target: AutomationTargetType): string {
  if (target === 'knowledge_retrieval_maintenance') return 'Knowledge maintenance scan'
  if (target === 'context_ops_review_cycle') return 'Context Review Cycle'
  if (target === 'workflow') return 'Workflow automation'
  return 'Automation'
}

function AddAutomationForm({ agents, projects, workflowAssets, onAdded, spaceId }: {
  agents: AgentOut[]
  projects: Project[]
  workflowAssets: EvolvableAsset[]
  onAdded: (automation: AutomationOut) => void
  spaceId: string | null
}) {
  const [expanded, setExpanded] = useState(false)
  const [name, setName] = useState('')
  const [agentId, setAgentId] = useState('')
  const [projectId, setProjectId] = useState('')
  const [targetType, setTargetType] = useState<AutomationTargetType>('agent_run')
  const [triggerType, setTriggerType] = useState<AutomationTriggerType>('schedule')
  const [cron, setCron] = useState('0 9 * * *')
  const [timezone, setTimezone] = useState(BROWSER_TZ)
  const [prompt, setPrompt] = useState('')
  const [createPacket, setCreatePacket] = useState(false)
  const [includeMemoryMaintenance, setIncludeMemoryMaintenance] = useState(true)
  const [workflowAssetKey, setWorkflowAssetKey] = useState('')
  const [workflowVersionId, setWorkflowVersionId] = useState('')
  const [workflowResolution, setWorkflowResolution] = useState<'pin' | 'follow'>('pin')
  const [workflowInputJson, setWorkflowInputJson] = useState('{}')
  const [workflowVersions, setWorkflowVersions] = useState<EvolvableAssetVersion[]>([])
  const [saving, setSaving] = useState(false)

  const inScope = useMountedSession()
  const pending = useRef(false)
  const retry = useRef<{ body: string; key: string } | null>(null)
  const selectedWorkflowAsset = workflowAssets.find(asset => asset.asset_key === workflowAssetKey) ?? null

  useEffect(() => {
    if (!selectedWorkflowAsset) { setWorkflowVersions([]); setWorkflowVersionId(''); return }
    let active = true
    void evolutionApi.assetVersions(selectedWorkflowAsset.id).then(versions => { if (active && inScope()) setWorkflowVersions(versions.filter(version => ['approved', 'candidate', 'testing'].includes(version.status))) }).catch(err => { if (active && inScope()) toast.error(errMsg(err)) })
    return () => { active = false }
  }, [selectedWorkflowAsset, inScope])

  function reset() {
    retry.current = null
    setName(''); setAgentId(''); setProjectId(''); setTargetType('agent_run'); setTriggerType('schedule')
    setCron('0 9 * * *'); setTimezone(BROWSER_TZ); setPrompt(''); setCreatePacket(false); setIncludeMemoryMaintenance(true); setWorkflowAssetKey(''); setWorkflowVersionId(''); setWorkflowResolution('pin'); setWorkflowInputJson('{}'); setWorkflowVersions([]); setExpanded(false)
  }

  function handleTargetChange(next: AutomationTargetType) {
    setTargetType(next)
    if (next === 'context_ops_review_cycle') {
      setCreatePacket(true)
      setIncludeMemoryMaintenance(true)
    }
    if (next === 'knowledge_retrieval_maintenance') setCreatePacket(false)
    if (next === 'workflow' && triggerType === 'schedule') setWorkflowResolution('pin')
  }

  function handleTriggerChange(next: AutomationTriggerType) {
    setTriggerType(next)
    // A schedule disables the Resolution select, so it must not keep a
    // "follow" that the submit check refuses for scheduled workflows.
    if (next === 'schedule' && targetType === 'workflow') setWorkflowResolution('pin')
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (pending.current || !inScope()) return
    if (!spaceId) { toast.error('Select an operational space first'); return }
    if (!agentId) { toast.error('Pick an agent for this automation'); return }
    if (triggerType === 'schedule' && !cron.trim()) { toast.error('A cron expression is required'); return }
    if (targetType === 'workflow') {
      if (!workflowAssetKey) { toast.error('Pick a workflow template'); return }
      if (workflowResolution === 'pin' && !workflowVersionId) { toast.error('Pinned workflow automation requires a version'); return }
      if (triggerType === 'schedule' && workflowResolution === 'follow') { toast.error('Scheduled workflow automations must use a pinned version'); return }
      try {
        const parsed = JSON.parse(workflowInputJson)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
      } catch { toast.error('Workflow input must be a JSON object'); return }
    }

    const config: Record<string, JsonValue> = { target_type: targetType }
    if (triggerType === 'schedule') { config.cron = cron.trim(); config.timezone = timezone.trim() || 'UTC' }
    if (targetType === 'agent_run' && prompt.trim()) config.prompt = prompt.trim()
    if (targetType === 'knowledge_retrieval_maintenance') {
      config.create_packet = createPacket
    }
    if (targetType === 'context_ops_review_cycle') {
      config.create_packets = createPacket
      config.include_memory_maintenance = includeMemoryMaintenance
    }
    if (targetType === 'workflow') {
      config.workflow_asset_key = workflowAssetKey
      config.workflow_resolution = workflowResolution
      if (workflowVersionId) config.workflow_version_id = workflowVersionId
      config.input_json = JSON.parse(workflowInputJson)
    }

    const body = {
      name: name.trim() || defaultName(targetType),
      agent_id: agentId,
      project_id: bindsProject(targetType) && projectId ? projectId : undefined,
      trigger_type: triggerType,
      config_json: config,
    }
    const serialized = JSON.stringify(body)
    const attempt = retry.current?.body === serialized
      ? retry.current
      : { body: serialized, key: crypto.randomUUID() }
    retry.current = attempt
    pending.current = true
    setSaving(true)
    try {
      const automation = await automationsApi.create(body, attempt.key, { spaceId })
      if (!inScope()) return
      toast.success('Automation created')
      reset()
      onAdded(automation)
    } catch (err) {
      if (!inScope()) return
      if (!isCommandOutcomeUnknown(err)) retry.current = null
      toast.error(errMsg(err))
    } finally {
      pending.current = false
      if (inScope()) setSaving(false)
    }
  }

  if (!expanded) {
    return (
      <Button variant="outline" size="sm" onClick={() => setExpanded(true)} disabled={!spaceId}>
        <Plus className="size-3.5 mr-1.5" />
        New automation
      </Button>
    )
  }

  return (
    <form onSubmit={handleSubmit}>
      <fieldset disabled={saving} className="space-y-3 p-4 border border-border rounded-lg bg-accent/30">
      <div className="space-y-1.5">
        <label className={fieldLabel}>Agent</label>
        <select aria-label="Agent" value={agentId} onChange={e => setAgentId(e.target.value)} className={selectCls}>
          <option value="">Select an agent…</option>
          {agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
        {agents.length === 0 && (
          <p className="text-xs text-muted-foreground">No agents yet — create one on the Agents page first.</p>
        )}
        {targetType !== 'agent_run' && (
          <p className="text-xs text-muted-foreground">Workflow automation uses the selected agent for execution; maintenance targets use it for attribution only.</p>
        )}
      </div>

      <div className="space-y-1.5">
        <label className={fieldLabel}>Target</label>
        <Select
          ariaLabel="Target"
          overlay
          value={targetType}
          disabled={saving}
          onChange={value => handleTargetChange(value as AutomationTargetType)}
          options={[
            { value: 'agent_run', label: 'Agent work' },
            { value: 'knowledge_retrieval_maintenance', label: 'Knowledge maintenance scan' },
            { value: 'context_ops_review_cycle', label: 'Context Review Cycle' },
            { value: 'workflow', label: 'Workflow' },
          ]}
        />
      </div>

      {(targetType === 'agent_run' || targetType === 'workflow') && (
        <div className="space-y-1.5">
          <label className={fieldLabel}>Project (optional)</label>
          <select value={projectId} onChange={e => setProjectId(e.target.value)} className={selectCls}>
            <option value="">No project</option>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <p className="text-xs text-muted-foreground">Its work reads project evidence and memory, and their outputs are attributed to the project.</p>
        </div>
      )}

      {targetType === 'workflow' && (
        <div className="space-y-3 rounded-md border border-border p-3">
          <div className="space-y-1.5">
            <label className={fieldLabel}>Workflow template</label>
            <select aria-label="Workflow template" value={workflowAssetKey} onChange={e => { setWorkflowAssetKey(e.target.value); setWorkflowVersionId('') }} className={selectCls}>
              <option value="">Select workflow…</option>
              {workflowAssets.map(asset => <option key={asset.id} value={asset.asset_key}>{asset.display_name}</option>)}
            </select>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <label className={fieldLabel}>Resolution</label>
              <Select
                ariaLabel="Resolution"
                overlay
                value={workflowResolution}
                disabled={saving || triggerType === 'schedule'}
                onChange={value => setWorkflowResolution(value as 'pin' | 'follow')}
                options={[
                  { value: 'pin', label: 'Pin version' },
                  { value: 'follow', label: 'Follow approved version' },
                ]}
              />
            </div>
            <div className="space-y-1.5">
              <label className={fieldLabel}>Version</label>
              <select aria-label="Version" value={workflowVersionId} onChange={e => setWorkflowVersionId(e.target.value)} className={selectCls} disabled={workflowResolution !== 'pin'}>
                <option value="">Select version…</option>
                {workflowVersions.map(version => <option key={version.id} value={version.id}>v{version.version} · {version.status}</option>)}
              </select>
            </div>
          </div>
          <div className="space-y-1.5">
            <label className={fieldLabel}>Workflow input JSON</label>
            <Textarea aria-label="Workflow input JSON" value={workflowInputJson} onChange={e => setWorkflowInputJson(e.target.value)} rows={5} className="font-mono text-xs" />
          </div>
          {triggerType === 'schedule' && <p className="text-xs text-muted-foreground">Scheduled workflow automations are pinned so future executions remain reproducible.</p>}
        </div>
      )}

      <div className="space-y-1.5">
        <label className={fieldLabel}>Name</label>
        <Input
          value={name}
          onChange={e => setName(e.target.value)}
          placeholder={targetType === 'agent_run' ? 'Daily summary' : defaultName(targetType)}
          className="text-sm"
        />
      </div>

      <div className="space-y-1.5">
        <label className={fieldLabel}>Trigger</label>
        <Select
          ariaLabel="Trigger"
          overlay
          value={triggerType}
          disabled={saving}
          onChange={value => handleTriggerChange(value as AutomationTriggerType)}
          options={[
            { value: 'schedule', label: 'Schedule (cron)' },
            { value: 'manual', label: 'Manual only' },
          ]}
        />
      </div>

      {triggerType === 'schedule' && (
        <>
          <div className="space-y-1.5">
            <label className={fieldLabel}>Cron expression</label>
            <Input value={cron} onChange={e => setCron(e.target.value)} placeholder="0 9 * * *" className="font-mono text-sm" />
            <div className="flex flex-wrap gap-1.5">
              {CRON_PRESETS.map(p => (
                <button key={p.expr} type="button" onClick={() => setCron(p.expr)}
                  className="text-[11px] px-2 py-0.5 rounded border border-border hover:bg-accent">
                  {p.label}
                </button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">min hour day month weekday — e.g. <span className="font-mono">0 9 * * 1-5</span></p>
          </div>
          <div className="space-y-1.5">
            <label className={fieldLabel}>Timezone</label>
            <Input value={timezone} onChange={e => setTimezone(e.target.value)} placeholder="UTC" className="font-mono text-sm" />
          </div>
          {automationTargetDefinition(targetType)?.credential_grant_required ? (
            <div className="flex items-start gap-2 text-xs text-muted-foreground p-2 rounded-md bg-warning/10">
              <ShieldCheck className="size-3.5 mt-0.5 shrink-0 text-warning" />
              <span>Creating a schedule pre-authorizes this automation to run unattended with the agent's configured credentials. Archiving it revokes that authorization.</span>
            </div>
          ) : (
            <div className="flex items-start gap-2 text-xs text-muted-foreground p-2 rounded-md bg-accent">
              <ShieldCheck className="size-3.5 mt-0.5 shrink-0" />
              <span>Scheduled operations run as the owner/admin actor and save private operational reports. They do not use model credentials.</span>
            </div>
          )}
        </>
      )}

      {targetType === 'agent_run' ? (
        <div className="space-y-1.5">
          <label className={fieldLabel}>Prompt (optional)</label>
          <Textarea aria-label="Prompt (optional)" value={prompt} onChange={e => setPrompt(e.target.value)} rows={3}
            placeholder="What should the agent do each time?"
            className="min-h-0" />
        </div>
      ) : (targetType === 'knowledge_retrieval_maintenance' || targetType === 'context_ops_review_cycle') && (
        <div className="space-y-2">
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={createPacket}
              onChange={e => setCreatePacket(e.target.checked)}
              className="mt-1"
            />
            <span>{targetType === 'context_ops_review_cycle' ? 'Create Context Review Cycle review packets after saving reports.' : 'Create a maintenance proposal packet after saving the private report.'}</span>
          </label>
          {targetType === 'context_ops_review_cycle' && (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={includeMemoryMaintenance}
                onChange={e => setIncludeMemoryMaintenance(e.target.checked)}
                className="mt-1"
              />
              <span>Include Memory maintenance scan.</span>
            </label>
          )}
        </div>
      )}

      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={saving}>{saving ? <Loader2 className="size-3.5 animate-spin" /> : 'Create'}</Button>
        <Button type="button" size="sm" variant="outline" onClick={reset}>Cancel</Button>
      </div>
      </fieldset>
    </form>
  )
}

function AutomationCard({ auto, agentName, project, writableProjects, onChanged }: {
  auto: AutomationOut
  agentName: string
  project: Project | undefined
  writableProjects: Project[]
  onChanged: (updated: AutomationOut) => void
}) {
  const { t } = useAppTranslation()
  const [busy, setBusy] = useState<'fire' | 'status' | 'binding' | null>(null)
  const detailRevision = useRef(0)
  const inScope = useMountedSession()
  const fireWait = useRef<AbortController | null>(null)
  const [projectDraft, setProjectDraft] = useState(auto.project_id ?? '')
  const [executions, setExecutions] = useState<WorkflowExecutionSummary[]>([])
  const isSchedule = auto.trigger_type === 'schedule'
  const archived = auto.status === 'archived'
  const target = automationTarget(auto)
  const { currentUser } = useAuth()
  // A personal Automation is its owner's; a Project-bound one is managed by
  // the Project's writers within any explicit restriction. The server says
  // which (`current_user_can_manage`) and rechecks every write.
  const isOwner = currentUser?.id === auto.owner_user_id
  const opsOnly = auto.access === 'ops'
  const { spaces } = useSpace()
  const role = spaces.find(space => space.id === auto.space_id)?.role
  const admin = role === 'owner' || role === 'admin'
  const projectName = project?.name ?? (auto.project_id ? t('activity_ui.queue.project') : undefined)
  const projectActive = project?.status === 'active'
  const projectWritable = projectActive && project.current_user_can_write === true
  const canUseBinding = !auto.project_id || projectWritable
  const sharedTarget = target === 'agent_run' || target === 'workflow'
  const manages = !opsOnly && (auto.current_user_can_manage ?? (auto.project_id && sharedTarget ? projectWritable : isOwner))
  // Match the target branches of ruleAutomation, in addition to the service's
  // Project writer and content-access checks. The server rechecks every write.
  const selfService = isOwner && (role === 'member' || role === 'reviewer')
    && (target === 'autonomous_tick' || target === 'information_digest')
  const allowedTarget = admin || selfService || (sharedTarget && projectWritable)
  const canConfigure = manages && !opsOnly && canUseBinding && allowedTarget
  const canRun = !opsOnly && manages && canUseBinding && allowedTarget && auto.status === 'active'
  // Only the non-manager administrator path returns a redacted update receipt.
  // The repository requires any bound Project to be active in both paths.
  const canStop = canConfigure || (!manages && admin && (!auto.project_id || projectActive))
  // A member may bind a personal agent_run to a writable Project. Update
  // evaluates the destination, or the old Project when clearing the binding.
  const canEditBinding = !opsOnly && manages && canUseBinding && bindsProject(target)
    && (admin || (sharedTarget && writableProjects.length > 0))
  const shared = !opsOnly && !!auto.project_id && sharedTarget

  useEffect(() => () => fireWait.current?.abort(), [auto.id, auto.space_id])

  useEffect(() => {
    setProjectDraft(auto.project_id ?? '')
  }, [auto.project_id])

  useEffect(() => {
    if (target !== 'workflow' || opsOnly) { setExecutions([]); return }
    let active = true
    void automationsApi.workflowExecutions(auto.id).then(rows => { if (active) setExecutions(rows.slice(0, 5)) }).catch(() => { if (active) setExecutions([]) })
    return () => { active = false }
  }, [auto.id, target, opsOnly])

  async function refreshAfterFire() {
    const revision = ++detailRevision.current
    try {
      const updated = await automationsApi.get(auto.id)
      if (inScope() && revision === detailRevision.current) onChanged(updated)
    } catch (err) {
      if (inScope() && revision === detailRevision.current) toast.error(errMsg(err))
    }
  }

  async function update(body: Parameters<typeof automationsApi.update>[1], ok: string) {
    setBusy('project_id' in body ? 'binding' : 'status')
    try {
      const updated = await automationsApi.update(auto.id, body)
      if (!inScope()) return
      // A detail read started before this write can still describe the old row.
      detailRevision.current++
      onChanged(updated)
      toast.success(ok)
    } catch (err) {
      if (inScope()) toast.error(errMsg(err))
    } finally {
      if (inScope()) setBusy(null)
    }
  }

  return (
    <Card>
      <div className="flex items-start justify-between mb-2">
        <div className="flex items-center gap-2 flex-wrap">
          <CardTitle>{opsOnly
            ? t(isOwner ? 'management_ui.automations.own_restricted' : 'management_ui.automations.other_restricted')
            : auto.name}</CardTitle>
          <Badge variant="muted" className="text-[10px]">
            {shortTargetLabel(target)}
          </Badge>
          <Badge variant={isSchedule ? 'default' : 'muted'} className="text-[10px]">{auto.trigger_type}</Badge>
          {projectName && <Badge variant="muted" className="text-[10px]">{projectName}</Badge>}
          {auto.status === 'active' && <Badge variant="muted" className="text-[10px]">active</Badge>}
          {auto.status === 'paused' && <Badge variant="muted" className="text-[10px]">paused</Badge>}
          {archived && <Badge variant="muted" className="text-[10px]">archived</Badge>}
        </div>
        <span className="text-[10px] font-mono text-muted-foreground">{agentName}</span>
      </div>

      {isSchedule && (
        <div className="text-xs text-muted-foreground space-y-0.5 mb-3">
          {storedRule(auto.config_json)
            ? <p>{t('schedule_rule.label')}: <span className="text-foreground" data-testid="automation-schedule-rule">{scheduleRuleText(storedRule(auto.config_json)!, t)}</span></p>
            : <p>Cron: <span className="font-mono text-foreground">{cfgString(auto.config_json, 'cron') || '—'}</span> <span className="font-mono">({cfgString(auto.config_json, 'timezone') || 'UTC'})</span></p>}
          <p>Next time: <span className="text-foreground">{formatDateTime(auto.next_run_at)}</span></p>
          <p>Last fired: {formatDateTime(auto.last_fired_at)}</p>
        </div>
      )}
      {cfgString(auto.config_json, 'prompt') && (
        <p className="text-xs mb-3 line-clamp-2"><span className="text-muted-foreground">Prompt: </span>{cfgString(auto.config_json, 'prompt')}</p>
      )}
      {opsOnly && (
        <p className="text-xs mb-3 text-muted-foreground">
          {t('management_ui.automations.details_restricted')}
        </p>
      )}
      {shared && (
        <div className="text-xs mb-3 text-muted-foreground space-y-0.5" data-testid="automation-collaboration">
          <p>
            {auto.manager_user_ids?.length
              ? t('management_ui.automations.managers_restricted', { count: auto.manager_user_ids.length })
              : t('management_ui.automations.managers_all')}
            {' · '}
            {t(auto.created_by_user_id && auto.created_by_user_id === currentUser?.id
              ? 'management_ui.automations.created_by_you'
              : 'management_ui.automations.created_by_other')}
          </p>
          {isSchedule && <p>{t(isOwner ? 'management_ui.automations.runs_as_you' : 'management_ui.automations.runs_as_other')}</p>}
          {!manages && <p>{t('management_ui.automations.read_only')}</p>}
        </div>
      )}
      {project?.status === 'archived' && (
        <p className="text-xs mb-3 text-muted-foreground">{t('management_ui.automations.project_archived')}</p>
      )}
      {canEditBinding && !archived && (
        <div className="flex flex-wrap items-end gap-2 mb-3">
          <label className="min-w-48 flex-1 space-y-1">
            <span className={fieldLabel}>Project binding</span>
            <select disabled={!!busy} value={projectDraft} onChange={e => setProjectDraft(e.target.value)} className={selectCls}>
              <option value="">No project</option>
              {writableProjects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <Button
            size="sm"
            variant="outline"
            disabled={!!busy || projectDraft === (auto.project_id ?? '')}
            onClick={() => update({ project_id: projectDraft || null }, projectDraft ? 'Project binding updated' : 'Project binding cleared')}
          >
            {busy === 'binding' ? <Loader2 className="size-3.5 animate-spin" /> : 'Save'}
          </Button>
        </div>
      )}
      {target !== 'agent_run' && !opsOnly && (
        <p className="text-xs mb-3 flex items-center gap-1.5 text-muted-foreground">
          <ShieldCheck className="size-3.5" />
          {target === 'workflow'
            ? `Workflow ${cfgString(auto.config_json, 'workflow_asset_key') || '—'} · ${cfgString(auto.config_json, 'workflow_resolution') || 'pin'}${cfgString(auto.config_json, 'workflow_version_id') ? ' · fixed version' : ''}`
            : target === 'context_ops_review_cycle'
            ? `Context Review Cycle report${cfgBool(auto.config_json, 'create_packets') ? ' + review packets' : ''} · memory ${cfgBoolDefault(auto.config_json, 'include_memory_maintenance', true) ? 'on' : 'off'}`
            : target === 'information_digest'
            ? (auto.project_id ? t('management_ui.automations.digest_project') : t('management_ui.automations.digest_personal'))
            : target === 'autonomous_tick'
            ? t('management_ui.automations.autonomous')
            : `Private report${cfgBool(auto.config_json, 'create_packet') ? ' + proposal packet' : ''}`}
        </p>
      )}

      {target === 'workflow' && (
        <div className="mb-3 rounded-md border border-border p-3">
          <div className="flex items-center justify-between gap-2"><p className="text-xs font-medium">Recent workflow work</p><span className="text-[10px] text-muted-foreground">{executions.length} recent</span></div>
          {executions.length === 0 ? (
            <p className="mt-2 text-xs text-muted-foreground">This workflow has not started yet.</p>
          ) : (
            <div className="mt-2 space-y-1.5">
              {executions.map(execution => (
                <div key={execution.workflow_execution_id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span>{t('management_ui.automations.pending_nodes', {
                    pending: formatNumber(execution.pending_node_count),
                    total: formatNumber(execution.node_count),
                  })}</span>
                  <StatusBadge status={execution.status} />
                  <span className="text-muted-foreground">{formatDateTime(execution.created_at)}</span>
                  {execution.root_run_id && (
                    <SpaceLink to={sourceWorkPath(execution.root_run_id)} className="text-accent-foreground hover:underline">{t('work_ui.view_source')}</SpaceLink>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {!archived && (
        <div className="flex gap-2">
          {canRun && <Button size="sm" variant="outline" disabled={!!busy}
            onClick={async () => {
              const wait = new AbortController()
              fireWait.current = wait
              setBusy('fire')
              try {
                // Nothing supplied: "Run now" runs the automation's own
                // configured prompt, which the server reads from the
                // automation. Sending a copy of it here would make the Run
                // read as this person asking for it, and ADR 0003 §5 decides
                // a persona write on exactly that difference.
                const result = await automationsApi.fire(auto.id, undefined, undefined, { spaceId: auto.space_id, signal: wait.signal })
                if (wait.signal.aborted) return
                if (result.skipped) toast.info(result.skip_reason ? `Skipped — ${result.skip_reason}` : 'Skipped')
                else toast.success(spawnsRuns(target) ? t('management_ui.automations.run_queued') : t('management_ui.automations.completed'))
                void refreshAfterFire()
              } catch (err) {
                if (!wait.signal.aborted) toast.error(errMsg(err))
              } finally {
                if (fireWait.current === wait) {
                  fireWait.current = null
                  if (!wait.signal.aborted) setBusy(null)
                }
              }
            }}>
            <Play className="size-3.5 mr-1" /> {t('management_ui.automations.run_now')}
          </Button>}
          {canStop && auto.status === 'active' && (
            <Button size="sm" variant="outline" disabled={!!busy}
              onClick={() => update({ status: 'paused' }, 'Paused')}>
              <Pause className="size-3.5 mr-1" /> Pause
            </Button>
          )}
          {canConfigure && auto.status === 'paused' && (
            <Button size="sm" variant="outline" disabled={!!busy}
              onClick={() => update({ status: 'active' }, 'Resumed')}>
              <Play className="size-3.5 mr-1" /> Resume
            </Button>
          )}
          {canStop && <Button aria-label="Archive" size="sm" variant="outline" disabled={!!busy} className="text-destructive"
            onClick={() => update({ status: 'archived' }, 'Archived')}>
            <Archive className="size-3.5" />
          </Button>}
        </div>
      )}
    </Card>
  )
}

export default function AutomationsPage() {
  const { activeSpaceId, activeSpaceName } = useSpace()
  return <SpaceAutomationsPage key={activeSpaceId ?? ''} spaceId={activeSpaceId} spaceName={activeSpaceName} />
}

function SpaceAutomationsPage({ spaceId, spaceName }: { spaceId: string | null; spaceName?: string | null }) {
  const { t } = useAppTranslation()
  const [loadFailed, setLoadFailed] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [autos, setAutos] = useState<AutomationOut[]>([])
  const [agents, setAgents] = useState<AgentOut[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [workflowAssets, setWorkflowAssets] = useState<EvolvableAsset[]>([])
  const [loading, setLoading] = useState(true)
  const headingId = useId()

  function upsertAutomation(automation: AutomationOut) {
    setAutos(current => {
      const existing = current.findIndex(item => item.id === automation.id)
      if (existing === -1) return [automation, ...current]
      return current.map(item => item.id === automation.id ? automation : item)
    })
  }

  useEffect(() => {
    let current = true
    if (!spaceId) {
      setLoading(false)
      return
    }

    const controller = new AbortController()
    void Promise.all([
      automationsApi.list(),
      agentsApi.list(),
      loadAllPages<Project>((limit, offset) => projectsApi.list({ limit, offset }, { spaceId, signal: controller.signal })),
      evolutionApi.assets({ asset_type: 'workflow_template' }),
    ]).then(([automations, availableAgents, availableProjects, assets]) => {
      if (!current) return
      setAutos(automations)
      setAgents(availableAgents)
      setProjects(availableProjects)
      setWorkflowAssets(assets)
    }).catch(() => {
      if (current) setLoadFailed(true)
    }).finally(() => {
      if (current) setLoading(false)
    })

    return () => { current = false; controller.abort() }
  }, [spaceId, loadAttempt])

  const agentName = (id: string) => agents.find(a => a.id === id)?.name ?? t('conversation_ui.preflight.unknown_agent')
  const activeProjects = projects.filter(project => project.status === 'active')
  const writableProjects = activeProjects.filter(project => project.current_user_can_write === true)
  const visible = autos.filter(a => a.status !== 'archived')

  return (
    <div className="p-6 space-y-6 max-w-2xl" id={headingId}>
      <div className="flex items-center gap-4 pb-4 border-b border-border">
        <div className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0" style={{ background: 'color-mix(in oklch, var(--primary) 12%, transparent)', border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)' }}>
          <Clock className="size-5 text-accent-foreground" />
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Automations</h1>
          <p className="text-sm text-muted-foreground">Run agents, workflows, Knowledge maintenance scans, and Context Review Cycles manually or on a schedule.</p>
          <p className="text-xs text-muted-foreground">Viewing: {spaceName ?? 'No operational space name available'}</p>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-12 text-muted-foreground">
          <Loader2 className="size-5 animate-spin mr-2" /> Loading…
        </div>
      ) : loadFailed ? (
        <Card className="flex flex-wrap items-center gap-3 p-4">
          <p role="alert" className="text-sm text-destructive">{t('management_ui.automations.load_failed')}</p>
          <Button size="sm" variant="outline" onClick={() => {
            setLoading(true)
            setLoadFailed(false)
            setLoadAttempt(attempt => attempt + 1)
          }}>{t('pagination.retry')}</Button>
        </Card>
      ) : (
        <div className="space-y-4">
          <AddAutomationForm agents={agents} projects={activeProjects} workflowAssets={workflowAssets} onAdded={upsertAutomation} spaceId={spaceId} />
          {visible.length === 0 ? (
            <Card>
              <p className="text-sm text-muted-foreground p-4">
                {spaceId
                  ? 'No automations yet.'
                  : 'Select an operational space to manage automations.'}
              </p>
            </Card>
          ) : (
            visible.map(a => (
              <AutomationCard
                key={a.id}
                auto={a}
                agentName={agentName(a.agent_id)}
                project={projects.find(project => project.id === a.project_id)}
                writableProjects={writableProjects}
                onChanged={upsertAutomation}
              />
            ))
          )}
        </div>
      )}
    </div>
  )
}
