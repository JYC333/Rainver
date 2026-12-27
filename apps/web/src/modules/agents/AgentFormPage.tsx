import { useAppTranslation } from '../../i18n'
import { AutonomousResources, readResourceSelection } from './AutonomousResources'
import { useEffect, useRef, useState } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
import { useSpaceNavigate as useNavigate, SpaceLink as Link } from '../../core/spaceNav'
import { ChevronDown, ChevronRight, Loader2, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { agentRolesApi, agentsApi, projectsApi } from '../../api/client'
import { createdAgentReceipt } from '../../api/agents'
import { commandOutcomeUnknown } from '../../api/operations'
import { refusalCode } from '../../api/transport'
import { useMountedSession } from '../../hooks/useMountedSession'
import { SPACE_RUNTIME_DEFAULT_CHANGED, SPACE_RUNTIME_DEFAULT_NOT_READY } from '@rainver/protocol'
import type {
  AgentCreateBody,
  AgentRoleOut,
  AgentRoleVersionOut,
  Project,
} from '../../types/api'
import { useSpace } from '../../contexts/SpaceContext'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { Textarea } from '../../components/ui/textarea'
import { Card, CardTitle } from '../../components/ui/card'
import { Badge } from '../../components/ui/badge'
import { errMsg } from '../../lib/utils'
import { agentCreationReturnPath, agentCreationReturnTo, withCreatedAgent } from '../projects/agentCreationReturn'
import { SafetyView } from './ConfigCards'
import NewAgentSourceCard from './NewAgentSourceCard'
import { useNewAgentSource, type CarriedCopy } from './useNewAgentSource'
import {
  ScheduleEditorFields,
  scheduleConfigFromEditor,
  scheduleEditorFromConfig,
  type ScheduleEditorValue,
} from './ScheduleEditor'
import {
  RetrievalToolDomainControls,
  mergeRetrievalToolDomains,
  readRetrievalToolDomains,
  type RetrievalToolDomainState,
} from './RetrievalToolDomainControls'
import {
  allowedInputContexts,
  allowedOutputTypes,
  buildContextPolicy,
  buildOutputPolicy,
  defaultInputContexts,
  inputContextLabel,
  isMemoryOutput,
  outputTypeLabel,
} from './policyMap'

/** Roles whose result needs a word before creating. */
const ROLE_NOTES: Record<string, string> = { activity_reflector: 'new_agent.note_activity_reflector' }

/** The runtime copy a Host page link brought: a suggestion, checked against what this person can use. */
function carriedCopy(params: URLSearchParams): CarriedCopy | null {
  const [host_id, runtime_key, installation] = ['host', 'runtime', 'installation'].map(key => params.get(key))
  return host_id && runtime_key && installation ? { host_id, runtime_key, installation } : null
}

/** Refusals about the Space's default: nothing was created, and the form shows the default as it is now. */
const DEFAULT_REFUSALS: Record<string, string> = {
  space_runtime_default_needs_repair: 'new_agent.source_default_broken',
  [SPACE_RUNTIME_DEFAULT_CHANGED]: 'new_agent.source_default_changed',
  [SPACE_RUNTIME_DEFAULT_NOT_READY]: 'new_agent.source_default_not_ready',
}

/**
 * One creation as it was sent. Sent again it is the same command from the same
 * Space, so it can only ever make one Agent, and it leads where this one was
 * to lead, whatever is on screen by then.
 */
interface Attempt {
  roleId: string | undefined
  body: AgentCreateBody
  key: string
  spaceId: string | null
  then: 'chat' | 'open'
  /** The page of the chosen Project that waits for the new Agent, if it was opened from one. */
  back: string | null
}

function Toggle({ checked, onChange, label, note }: { checked: boolean; onChange: (v: boolean) => void; label: string; note?: string }) {
  return (
    <label className="flex items-center justify-between gap-2 py-1.5 text-sm cursor-pointer">
      <span>{label}{note && <span className="text-xs text-muted-foreground ml-2">{note}</span>}</span>
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />
    </label>
  )
}

export default function AgentFormPage() {
  const { t } = useAppTranslation()
  const { roleId } = useParams()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const { activeSpaceId, personalSpaceId, spaces, spacesLoading, spacesError, reloadSpaces } = useSpace()
  const inScope = useMountedSession()
  const form = useRef<HTMLFormElement>(null)
  const [role, setRole] = useState<AgentRoleOut | null>(null)
  // The Role this path names could not be read (removed, or its plugin turned off).
  const [roleUnavailable, setRoleUnavailable] = useState(false)
  const [version, setVersion] = useState<AgentRoleVersionOut | null>(null)
  const [loading, setLoading] = useState(Boolean(roleId))
  // 'sending' until the server answers; 'unknown' when the answer was lost, which only the same command settles.
  const [creation, setCreation] = useState<{ state: 'sending' | 'unknown'; attempt: Attempt } | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  // A press that met an unfinished source: what is missing is said as it is now, until nothing is.
  const [sourceAsked, setSourceAsked] = useState(false)
  const locked = creation !== null
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [projects, setProjects] = useState<Project[]>([])
  // The one "New Agent" flow: start blank, or from an official catalog Role.
  // Choosing a Role keeps the Project and the return path this page was opened
  // with. A plugin's Role is a Project-specific assistant set up from its
  // plugin page in a Project, never offered here (the server lists none
  // without a Project; this filter keeps that true for any answer).
  const [roles, setRoles] = useState<AgentRoleOut[] | null>(null)
  const carriedQuery = searchParams.toString()
  // A Project belongs to one Space: opened for another one, the form names none rather than the old one.
  const [project, setProject] = useState({ spaceId: activeSpaceId, id: searchParams.get('project') ?? '' })
  const selectedProjectId = project.spaceId === activeSpaceId ? project.id : ''
  const [openedIn] = useState(activeSpaceId)
  // Where creating leads back to, and where giving up does: the page this was opened from, unless its Space was left.
  const back = agentCreationReturnTo(searchParams.get('return_to'), selectedProjectId)
  const cancelTo = openedIn === activeSpaceId ? agentCreationReturnPath(searchParams.get('return_to')) : null
  // Where the server will place it (`resolveContentCreationContext`): the Project's Space, else the person's own.
  const placementSpaceId = selectedProjectId ? activeSpaceId : personalSpaceId
  const placementSpaceName = spaces.find(space => space.id === placementSpaceId)?.name ?? ''
  const placement = placementSpaceId
    ? t(selectedProjectId ? 'new_agent.placed_project' : 'new_agent.placed_personal', { space: placementSpaceName })
    : t(spacesLoading ? 'new_agent.loading' : spacesError ? 'new_agent.placed_unread' : 'new_agent.placed_nowhere')
  const [carried] = useState(() => carriedCopy(searchParams))
  const source = useNewAgentSource({ spaceId: placementSpaceId, carried })
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [systemPrompt, setSystemPrompt] = useState('')
  const [resources, setResources] = useState(() => readResourceSelection(undefined))
  const [resourcesEdited, setResourcesEdited] = useState(false)
  const [schedule, setSchedule] = useState<ScheduleEditorValue>(() => scheduleEditorFromConfig(null))
  const [riskLevel, setRiskLevel] = useState<'low' | 'medium' | 'high' | 'critical'>('medium')
  const [inputs, setInputs] = useState<Record<string, boolean>>({})
  const [outputs, setOutputs] = useState<Record<string, boolean>>({})
  const [retrievalToolDomains, setRetrievalToolDomains] = useState<RetrievalToolDomainState>({
    memory: false,
    project_public_summary: false,
    source: false,
  })

  useEffect(() => {
    if (roleId) return
    let active = true
    agentRolesApi.list({ status: 'published' }).then(items => { if (active) setRoles(items.filter(item => !item.source_plugin_id)) }, () => { if (active) setRoles([]) })
    return () => { active = false }
  }, [roleId, activeSpaceId])

  // Both paths choose a Project (the Role path sends `project_id` too), so
  // both read the list — including a Role page opened directly or reloaded.
  useEffect(() => {
    let active = true
    projectsApi.list({ status: 'active', limit: 100 })
      .then(page => { if (active) setProjects(page.items) })
      .catch(() => { if (active) setProjects([]) })
    return () => { active = false }
  }, [activeSpaceId])

  useEffect(() => {
    // The two routes render this one component, so "start blank instead"
    // keeps the instance: back on the blank path nothing of the Role stays —
    // not its title, not its prefilled fields, not its policies on submit.
    setRole(null)
    setRoleUnavailable(false)
    setVersion(null)
    setName('')
    setDescription('')
    setSystemPrompt('')
    setResources(readResourceSelection(undefined))
    setResourcesEdited(false)
    setSchedule(scheduleEditorFromConfig(null))
    setRiskLevel('medium')
    setInputs({})
    setOutputs({})
    setRetrievalToolDomains({ memory: false, project_public_summary: false, source: false })
    if (!roleId) {
      setLoading(false)
      return
    }
    let active = true
    setLoading(true)
    agentRolesApi.get(roleId)
      .then(async t => {
        if (!active) return
        setRole(t)
        setName(t.name)
        setDescription(t.description ?? '')
        if (!t.current_version_id) return
        const v = await agentRolesApi.getVersion(t.id, t.current_version_id)
        if (!active) return
        setVersion(v)
        setResources(readResourceSelection(v.context_policy_json))
        setRiskLevel(v.execution_constraints.risk_level)
        setSystemPrompt('')
        setSchedule(scheduleEditorFromConfig(v.schedule_defaults_json))
        const enabledCtx = new Set(defaultInputContexts(v))
        setInputs(Object.fromEntries(allowedInputContexts(v).map(id => [id, enabledCtx.has(id)])))
        setOutputs(Object.fromEntries(allowedOutputTypes(v).map(id => [id, true])))
        setRetrievalToolDomains(readRetrievalToolDomains(v.tool_policy_json))
      })
      .catch(err => {
        if (!active) return
        setRole(null)
        setVersion(null)
        setRoleUnavailable(true)
        toast.error(errMsg(err))
      })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [roleId])
  function buildContextConfig(): Record<string, unknown> {
    const base = version?.context_policy_json ?? {}
    const enabledInputs = Object.entries(inputs).filter(([, on]) => on).map(([key]) => key)
    const policy = buildContextPolicy(base, enabledInputs)
    return resourcesEdited ? { ...policy, system_resources: resources } : policy
  }

  function buildOutputConfig(): Record<string, unknown> {
    const base = version?.output_policy_json ?? {}
    const enabledOutputs = Object.entries(outputs).filter(([, on]) => on).map(([key]) => key)
    return buildOutputPolicy(base, enabledOutputs)
  }

  /** Only a press on one of the two buttons creates: Enter in a field does nothing. */
  function create(then: Attempt['then']) {
    if (locked || !form.current?.reportValidity()) return
    if (!placementSpaceId) { setProblem(placement); return }
    const chosen = source.resolve()
    setSourceAsked(chosen.problem !== undefined)
    if (chosen.problem !== undefined) { setProblem(null); return }
    void send({
      roleId, then, key: crypto.randomUUID(), spaceId: activeSpaceId, back,
      body: {
        name: name.trim(),
        description: description.trim() || null,
        // The work guide is kept exactly as written; only a blank one is no guide.
        system_prompt: systemPrompt.trim() ? systemPrompt : null,
        schedule_config_json: scheduleConfigFromEditor(schedule),
        context_policy_json: buildContextConfig(),
        output_policy_json: buildOutputConfig(),
        tool_policy_json: mergeRetrievalToolDomains(version?.tool_policy_json ?? {}, retrievalToolDomains),
        execution_constraints: { risk_level: riskLevel },
        project_id: selectedProjectId || null,
        ...chosen.source,
      },
    })
  }

  async function send(attempt: Attempt) {
    const sentFrom = { spaceId: attempt.spaceId ?? undefined }
    setProblem(null)
    setCreation({ state: 'sending', attempt })
    let created: { id: string; space_id: string }
    try {
      created = attempt.roleId
        ? await agentRolesApi.createAgent(attempt.roleId, attempt.body, attempt.key, sentFrom)
        : await agentsApi.create(attempt.body, attempt.key, sentFrom)
    } catch (error) {
      // Created, and only reading it back failed: the receipt is enough to go there.
      const receipt = createdAgentReceipt(error)
      if (!receipt) {
        if (!inScope()) return
        if (commandOutcomeUnknown(error)) { setCreation({ state: 'unknown', attempt }); return }
        setCreation(null)
        const code = refusalCode(error)
        const aboutDefault = code ? DEFAULT_REFUSALS[code] : undefined
        // What the form shows of the default is out of date: read it again, so the next press is about the real one.
        if (aboutDefault) source.reload()
        setProblem(aboutDefault ? t(aboutDefault) : t('new_agent.failed', { detail: errMsg(error) }))
        return
      }
      created = receipt
    }
    if (!inScope()) return
    // Opened from a Project's Agents page or a Room's members: go back there
    // with the new Agent named. Creation already put it on the Project's list;
    // a Room adds it only on its own explicit confirmation.
    // The opened conversation says it by itself; a toast would lie over its Send button.
    if (attempt.back || attempt.then === 'open') toast.success(t('new_agent.created'))
    // The new Agent's own Space, which a user-scoped entry (My Agents) need not have in its URL.
    const own = `/spaces/${encodeURIComponent(created.space_id)}`
    if (attempt.back) { navigate(`${own}${withCreatedAgent(attempt.back, created.id)}`); return }
    const agent = `/agents/${encodeURIComponent(created.id)}`
    // A Project's Agent is talked to in that Project: elsewhere the conversation would be placed in the Personal Space.
    navigate(attempt.then === 'open' ? `${own}${agent}`
      : `${own}${attempt.body.project_id ? `/projects/${encodeURIComponent(attempt.body.project_id)}` : ''}${agent}/chat`)
  }

  if (loading) {
    return <div className="p-6 flex items-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" /> {t('new_agent.loading')}</div>
  }

  // Nothing to create from: say so and offer the blank form, instead of a form
  // that looks blank but would still submit to the missing Role.
  if (roleId && roleUnavailable) {
    return (
      <div className="p-6 max-w-2xl space-y-3" data-testid="agent-role-unavailable">
        <h1 className="text-xl font-semibold">{t('new_agent.title')}</h1>
        <p className="text-sm text-muted-foreground">
          {t('new_agent.role_unavailable')}{' '}
          <Link to={`/agents/new${carriedQuery ? `?${carriedQuery}` : ''}`} className="underline">{t('new_agent.role_unavailable_link')}</Link>
        </p>
      </div>
    )
  }

  const shownProblem = (sourceAsked ? source.resolve().problem : undefined) ?? problem
  const creating = <><Loader2 className="size-4 animate-spin" aria-hidden />{t('new_agent.creating')}</>
  const previewVersion = {
    context_policy_json: buildContextConfig(),
    output_policy_json: buildOutputConfig(),
    memory_policy_json: version?.memory_policy_json ?? {},
    tool_policy_json: mergeRetrievalToolDomains(version?.tool_policy_json ?? {}, retrievalToolDomains),
    risk_level: riskLevel,
  }

  return (
    // Its last buttons scroll clear of the Shell's floating ones, in the corner on every width.
    <div className="max-w-2xl space-y-6 p-4 pb-40 md:p-6 md:pb-24">
      <div>
        <h1 className="text-xl font-semibold">{role ? t('new_agent.title_role', { role: role.name }) : t('new_agent.title')}</h1>
        <p className="text-sm text-muted-foreground">
          {role
            ? <>{t('new_agent.role_intro')}{!locked && <>{' '}<Link to={`/agents/new${carriedQuery ? `?${carriedQuery}` : ''}`} className="underline">{t('new_agent.role_blank_link')}</Link></>}</>
            : t('new_agent.intro')}
        </p>
        {role?.key && ROLE_NOTES[role.key] && (
          <p className="mt-2 text-sm rounded-md border border-border bg-accent/30 px-3 py-2">{t(ROLE_NOTES[role.key]!)}</p>
        )}
      </div>

      {!roleId && (
        <Card className="p-4 space-y-3" data-testid="agent-start-from">
          <CardTitle>{t('new_agent.start_from')}</CardTitle>
          <div className="grid gap-2 sm:grid-cols-2">
            <Button type="button" variant="secondary" className="h-auto justify-start whitespace-normal py-2 text-left" aria-pressed="true">
              <span><span className="block font-medium">{t('new_agent.blank')}</span><span className="block text-xs text-muted-foreground">{t('new_agent.blank_note')}</span></span>
            </Button>
            {(roles ?? []).map(item => (
              <Button
                key={item.id}
                type="button"
                variant="outline"
                disabled={locked}
                className="h-auto justify-start whitespace-normal py-2 text-left"
                onClick={() => navigate(`/agents/roles/${encodeURIComponent(item.id)}/use${carriedQuery ? `?${carriedQuery}` : ''}`)}
              >
                <span className="min-w-0">
                  <span className="block font-medium">{item.name}</span>
                  {item.description && <span className="line-clamp-2 block text-xs text-muted-foreground">{item.description}</span>}
                </span>
              </Button>
            ))}
          </div>
          {roles === null && <p className="text-xs text-muted-foreground">{t('new_agent.roles_loading')}</p>}
        </Card>
      )}

      <form ref={form} onSubmit={event => event.preventDefault()}>
        <fieldset disabled={locked} className="min-w-0 space-y-6">
        <Card className="p-4 space-y-4">
          <CardTitle>{t('new_agent.basics')}</CardTitle>
          <div className="space-y-1.5">
            <label htmlFor="new-agent-name" className="text-[11px] font-medium text-muted-foreground uppercase">{t('new_agent.name')}</label>
            <Input id="new-agent-name" value={name} onChange={e => setName(e.target.value)} required />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('new_agent.risk')}</span>
              <Select
                ariaLabel={t('new_agent.risk')}
                value={riskLevel}
                onChange={value => setRiskLevel(value as typeof riskLevel)}
                options={[
                  { value: 'low', label: t('new_agent.risk_low') },
                  { value: 'medium', label: t('new_agent.risk_medium') },
                  // Risk requires trust, and no runtime or Host reaches `high`
                  // (ROUTING.md, "Effective trust"), so either of these
                  // leaves the Agent with no eligible candidate anywhere.
                  { value: 'high', label: t('new_agent.risk_high'), disabled: true },
                  { value: 'critical', label: t('new_agent.risk_critical'), disabled: true },
                ]}
              />
              <p className="text-xs text-muted-foreground">
                {t('new_agent.risk_note')}
              </p>
            </div>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="new-agent-description" className="text-[11px] font-medium text-muted-foreground uppercase">{t('new_agent.description')}</label>
            <Input id="new-agent-description" value={description} onChange={e => setDescription(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="new-agent-prompt" className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('new_agent.system_prompt')}</label>
            <Textarea
              id="new-agent-prompt"
              value={systemPrompt}
              onChange={e => setSystemPrompt(e.target.value)}
              rows={4}
              placeholder={t('new_agent.system_prompt_placeholder')}
            />
          </div>
          <div className="space-y-1.5">
            <span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('new_agent.project')}</span>
            <Select
              ariaLabel={t('new_agent.project')}
              value={selectedProjectId}
              onChange={id => setProject({ spaceId: activeSpaceId, id })}
              options={[
                { value: '', label: t('new_agent.project_none') },
                ...projects.map(item => ({ value: item.id, label: item.name })),
              ]}
            />
            <p className="break-words text-xs text-muted-foreground [overflow-wrap:anywhere]" data-testid="new-agent-placement">
              {placement}
            </p>
            {!placementSpaceId && spacesError && <Button type="button" size="sm" variant="outline" onClick={() => void reloadSpaces()}>{t('model_source.retry')}</Button>}
          </div>
        </Card>

        <NewAgentSourceCard source={source} spaceId={placementSpaceId} spaceName={placementSpaceName} projectId={selectedProjectId || null} disabled={locked} />

        <Card className="p-4 space-y-4">
          <CardTitle>{t('new_agent.tools')}</CardTitle>
          <RetrievalToolDomainControls
            value={retrievalToolDomains}
            onChange={setRetrievalToolDomains}
          />
        </Card>

        <Card className="p-4 space-y-3">
          <CardTitle>{t('autonomous_resources.title')}</CardTitle>
          <AutonomousResources roleId={role?.id} value={resources} onChange={value => { setResources(value); setResourcesEdited(true) }} />
        </Card>

        <Card className="p-4 space-y-3">
          <CardTitle>{t('new_agent.schedule')}</CardTitle>
          <ScheduleEditorFields value={schedule} onChange={setSchedule} />
        </Card>

        <Card className="p-4">
          <button type="button" onClick={() => setAdvancedOpen(o => !o)} className="flex w-full items-center gap-2 text-sm font-medium">
            {advancedOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
            {t('new_agent.advanced')}
            <span className="text-xs font-normal text-muted-foreground">{t('new_agent.advanced_note')}</span>
          </button>
          {advancedOpen && (
            <div className="mt-4 space-y-5">
              <div>
                <p className="text-sm font-medium mb-1">{t('new_agent.inputs')}</p>
                {version && allowedInputContexts(version).length > 0 ? (
                  <div className="divide-y divide-border">
                    {allowedInputContexts(version).map(id => (
                      <Toggle key={id} label={inputContextLabel(id)} checked={Boolean(inputs[id])} onChange={v => setInputs(s => ({ ...s, [id]: v }))} />
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">{t('new_agent.inputs_none')}</p>
                )}
              </div>

              <div>
                <p className="text-sm font-medium mb-1">{t('new_agent.outputs')}</p>
                {version && allowedOutputTypes(version).length > 0 ? (
                  <div className="divide-y divide-border">
                    {allowedOutputTypes(version).map(id => (
                      <Toggle
                        key={id}
                        label={outputTypeLabel(id)}
                        note={isMemoryOutput(id) ? t('new_agent.always_review') : undefined}
                        checked={Boolean(outputs[id])}
                        onChange={v => setOutputs(s => ({ ...s, [id]: v }))}
                      />
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">{t('new_agent.outputs_none')}</p>
                )}
              </div>

              <div className="border-t border-border pt-4">
                <SafetyView version={previewVersion} />
                {version && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    <Badge variant="muted">{t('new_agent.locked')}</Badge>{' '}
                    {t('new_agent.locked_note')}
                  </p>
                )}
              </div>
            </div>
          )}
        </Card>

        </fieldset>
        <div className="mt-6 space-y-3">
          {shownProblem && <p role="alert" className="break-words text-sm text-destructive [overflow-wrap:anywhere]">{shownProblem}</p>}
          {creation?.state === 'unknown' ? (
            <div role="alert" className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
              <p>{t('new_agent.unknown')}</p>
              <Button type="button" onClick={() => void send(creation.attempt)}>{t('new_agent.unknown_retry')}</Button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              {/* Opened from a Project or Room, creating only goes back there; a conversation starts from that page (in a Room, once it is added). */}
              {!back && <Button type="button" disabled={locked} onClick={() => create('chat')}>
                {creation?.attempt.then === 'chat' ? creating : t('new_agent.create_chat')}
              </Button>}
              <Button type="button" variant={back ? 'default' : 'outline'} disabled={locked} onClick={() => create('open')}>
                {creation?.attempt.then === 'open' ? creating : t('new_agent.create')}
              </Button>
              {!locked && <Button type="button" variant="ghost" asChild><Link to={cancelTo ?? (role ? '/agents/roles' : '/my-agents')}>{t('new_agent.cancel')}</Link></Button>}
              {!locked && !role && (
                <Button type="button" variant="ghost" asChild>
                  <Link to="/agents/roles"><Plus className="size-3.5 mr-1" /> {t('new_agent.roles')}</Link>
                </Button>
              )}
            </div>
          )}
        </div>
      </form>
    </div>
  )
}
