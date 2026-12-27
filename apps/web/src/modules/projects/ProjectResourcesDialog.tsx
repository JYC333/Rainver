import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  GMAIL_APPLICATION_UPDATE_EFFECTS, PROCESSING_RULE_OUTPUTS, PROJECT_RESOURCE_DEFAULT_PURPOSES, PROJECT_RESOURCE_KIND_PURPOSES, PROJECT_SOURCE_PURPOSE_OUTPUTS,
  type ProjectResourceGrant, type ProjectResourceGrantList, type ProjectResourceOption, type ProjectResourcePurpose,
} from '@rainver/protocol'
import { projectResourcesApi } from '../../api/projectResources'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/ui/collapsible'
import { DatePicker } from '../../components/ui/date-picker'
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { SpaceLink } from '../../core/spaceNav'
import { formatDate, formatDateTime } from '../../i18n/format'
import { useAppTranslation } from '../../i18n'
import { sessionEpoch } from '../../lib/sessionResidue'
import { errMsg } from '../../lib/utils'
import type { Project } from '../../types/api'

type Scope = 'current' | 'future' | 'selected'
interface Draft {
  grantId?: string; revision?: number; kind: ProjectResourceOption['resource_kind']; resourceId: string
  scope: Scope; people: string[]; mail: 'inbox_and_sent' | 'inbox'; channels: string[]
  maxTasks: string; maxRuns: string; expires: string
  /** The Tasks it serves among those the owner reads (none: any of the Project's work); `hiddenTasks` more it names stay. */
  taskIds: string[]; hiddenTasks: number
  /** Gmail: the facts its tasks may record (none: the standard ones). A Source: what its tasks may produce (none: any). */
  outputs: string[]
  /** What it is offered for: a new offer starts with the kind's default; a change keeps exactly what was offered. */
  purposes: ProjectResourcePurpose[]
  /** Gmail: the one Agent allowed to process the original mail ('' on a change: keep the one it has; on a new offer: the first). */
  agentId: string
  /** On a change: the Agent the offer has now. Only a different choice is sent, so an unchanged edit rebinds nothing. */
  savedAgentId?: string
}
const STATUS_VARIANT = { active: 'success', revoked: 'muted', expired: 'warning', ended: 'muted' } as const
const REQUEST_VARIANT = { pending: 'warning', approved: 'success', declined: 'muted', expired: 'muted' } as const

function draftFor(option: ProjectResourceOption): Draft {
  return { kind: option.resource_kind, resourceId: option.resource_id, scope: 'current', people: [], mail: 'inbox_and_sent', channels: [],
    maxTasks: '', maxRuns: '', expires: '', taskIds: [], hiddenTasks: 0, outputs: [], purposes: [...PROJECT_RESOURCE_DEFAULT_PURPOSES[option.resource_kind]],
    agentId: option.execution_choices?.[0]?.agent_id ?? '' }
}
function draftFromGrant(grant: ProjectResourceGrant): Draft {
  return { grantId: grant.grant_id, revision: grant.revision, kind: grant.resource_kind, resourceId: grant.resource_id,
    scope: grant.member_scope, people: grant.member_scope === 'selected' ? grant.member_user_ids ?? [] : [],
    mail: grant.read_scope.mail === 'inbox' ? 'inbox' : 'inbox_and_sent', channels: grant.read_scope.source_channel_ids ?? [],
    maxTasks: grant.max_tasks ? String(grant.max_tasks) : '', maxRuns: grant.max_runs_per_day ? String(grant.max_runs_per_day) : '',
    expires: grant.expires_at ? grant.expires_at.slice(0, 10) : '', taskIds: grant.task_ids ?? [], hiddenTasks: grant.hidden_task_count, outputs: grant.outputs ?? [], purposes: [...grant.purposes],
    agentId: grant.execution_agent_id ?? '', savedAgentId: grant.execution_agent_id ?? '' }
}
type SourcePurpose = keyof typeof PROJECT_SOURCE_PURPOSE_OUTPUTS
const RULE_OUTPUTS: readonly string[] = PROCESSING_RULE_OUTPUTS
/**
 * A Source offer's outputs: none ticked is any. Ticking rule actions limits only processing rules — every other purpose
 * offered keeps its own outputs (as already limited, else all of them) — and nothing outside the purposes offered stays.
 */
function sourceOfferOutputs(purposes: readonly ProjectResourcePurpose[], outputs: readonly string[]): string[] | null {
  if (!outputs.length) return null
  const result = new Set<string>()
  for (const purpose of purposes as SourcePurpose[]) {
    const own = PROJECT_SOURCE_PURPOSE_OUTPUTS[purpose] ?? []
    const kept = own.filter(output => outputs.includes(output))
    for (const output of kept.length ? kept : own) result.add(output)
  }
  return [...result].sort()
}
const limit = (value: string) => { const n = Number.parseInt(value, 10); return Number.isFinite(n) && n > 0 ? n : null }

/**
 * The Project menu's "Shared resources" (ADR 0039 §2): every reader sees what members offered the Project, content-free,
 * and whether they may use it; their own requests and the requests to them; recent activity. A resource's owner offers,
 * changes and revokes their own here. Approving a request happens on its card (Proposals). The server checks every
 * action again; this only offers what the person may do.
 */
export function ProjectResourcesDialog({ project, canEdit, onClose }: { project: Project; canEdit: boolean; onClose: () => void }) {
  const { t } = useAppTranslation()
  const [data, setData] = useState<ProjectResourceGrantList | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [revoking, setRevoking] = useState<ProjectResourceGrant | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const saveKey = useRef<{ draft: string; key: string } | null>(null)
  const scope = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    const epoch = sessionEpoch()
    setFailed(false)
    void projectResourcesApi.list(project.id, { includeOptions: canEdit, signal: controller.signal }).then(
      next => { if (!controller.signal.aborted && epoch === sessionEpoch()) setData(next) },
      () => { if (!controller.signal.aborted && epoch === sessionEpoch()) { setData(null); setFailed(true) } },
    )
    return () => controller.abort()
  }, [project.id, canEdit, attempt])
  const reload = useCallback(() => setAttempt(n => n + 1), [])

  const kindLabel = (kind: ProjectResourceOption['resource_kind']) => t(`project_resources.kind.${kind}`)
  const reasonText = (code: string | null) => {
    if (!code) return t('project_resources.reason.unavailable')
    const known = ['grant_own', 'project_write_required', 'member', 'max_tasks', 'grant_expired', 'grant_revoked', 'grant_ended', 'resource_changed']
    return t(known.includes(code) ? `project_resources.reason.${code}` : 'project_resources.reason.unavailable')
  }

  /** A known reason code in words; an unknown one as the code itself. */
  const codeText = (code: string) => {
    const words = t(`project_resources.code.${code}`, { defaultValue: '' })
    return words || <span className="font-mono">{code}</span>
  }

  async function save() {
    if (!draft || busy) return
    const input = {
      project_id: project.id, resource_kind: draft.kind, resource_id: draft.resourceId,
      purposes: draft.purposes, member_scope: draft.scope,
      ...(draft.scope === 'selected' ? { member_user_ids: draft.people } : {}),
      read_scope: draft.kind === 'gmail_mailbox' ? (draft.mail === 'inbox' ? { mail: 'inbox' as const } : {}) : (draft.channels.length ? { source_channel_ids: draft.channels } : {}),
      // Tasks named that the owner cannot read are not on the form; the server keeps them on a change.
      task_ids: draft.taskIds.length ? draft.taskIds : null,
      outputs: draft.kind === 'source_connection' ? sourceOfferOutputs(draft.purposes, draft.outputs) : draft.outputs.length ? draft.outputs : null,
      max_tasks: limit(draft.maxTasks), max_runs_per_day: limit(draft.maxRuns),
      expires_at: draft.expires ? new Date(`${draft.expires}T23:59:59`).toISOString() : null,
      ...(draft.grantId ? { grant_id: draft.grantId, expected_revision: draft.revision } : {}),
      // A change names an Agent only when the owner picked another one: naming the same one would make the server take
      // its current model again and stop every rule on the offer that runs on the earlier one.
      ...(draft.kind === 'gmail_mailbox' && draft.agentId && (!draft.grantId || draft.agentId !== draft.savedAgentId) ? { execution_agent_id: draft.agentId } : {}),
    }
    // One key per exact draft: a retry of the same draft replays, a changed one is a new command.
    const fingerprint = JSON.stringify(input)
    if (saveKey.current?.draft !== fingerprint) saveKey.current = { draft: fingerprint, key: crypto.randomUUID() }
    setBusy(true); setError('')
    try {
      await projectResourcesApi.save(input, saveKey.current.key)
      toast.success(t('project_resources.saved_done'))
      setDraft(null); saveKey.current = null
      reload()
    } catch (failure) { setError(errMsg(failure)) } finally { setBusy(false) }
  }

  async function revoke(grant: ProjectResourceGrant) {
    setBusy(true); setError('')
    try {
      const out = await projectResourcesApi.revoke(project.id, grant.grant_id, crypto.randomUUID())
      toast.success(t('project_resources.revoked_done', { count: out.tasks_ended }))
      reload()
    } catch (failure) { setError(errMsg(failure)) } finally { setBusy(false); setRevoking(null) }
  }

  const active = data?.grants.filter(g => g.status === 'active') ?? []
  const past = data?.grants.filter(g => g.status !== 'active') ?? []
  const offerable = data?.options ?? []

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
      <DialogContent className="w-[calc(100%-2rem)] max-w-2xl max-h-[85vh] overflow-y-auto" data-testid="project-resources-dialog">
        <DialogHeader>
          <DialogTitle>{t('project_resources.title')}</DialogTitle>
          <DialogDescription>{t('project_resources.help')}</DialogDescription>
        </DialogHeader>
        {!data && !failed && <p role="status" className="text-sm text-muted-foreground">{t('project_resources.loading')}</p>}
        {failed && <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">{t('project_resources.load_failed')}</p>
          <Button variant="outline" size="sm" onClick={reload}>{t('project_resources.retry')}</Button>
        </div>}
        {data && <div className="space-y-5">
          {draft
            ? <OfferForm draft={draft} setDraft={setDraft} data={data} busy={busy} onSave={() => void save()} onCancel={() => { setDraft(null); setError('') }} />
            : <section className="space-y-2" aria-labelledby="project-resources-offers">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id="project-resources-offers" className="text-sm font-semibold">{t('project_resources.offers')}</h3>
                {canEdit && offerable.some(o => o.available && !o.granted_grant_id) && (
                  <Button size="sm" onClick={() => setDraft(draftFor(offerable.find(o => o.available && !o.granted_grant_id)!))}>{t('project_resources.offer')}</Button>
                )}
              </div>
              {!active.length && <p className="text-sm text-muted-foreground">{t('project_resources.none')}</p>}
              {active.length > 0 && <ul className="divide-y divide-border rounded-lg border border-border">
                {active.map(grant => <GrantRow key={grant.grant_id} grant={grant} reason={reasonText(grant.unavailable_reason)} kindLabel={kindLabel}
                  onChange={() => setDraft(draftFromGrant(grant))} onRevoke={() => setRevoking(grant)} busy={busy} />)}
              </ul>}
              {canEdit && offerable.length === 0 && <p className="text-xs text-muted-foreground">{t('project_resources.no_options')}</p>}
            </section>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

          {!draft && <section className="space-y-2" aria-labelledby="project-resources-requests">
            <h3 id="project-resources-requests" className="text-sm font-semibold">{t('project_resources.requests')}</h3>
            {!data.requests.length && <p className="text-sm text-muted-foreground">{t('project_resources.requests_none')}</p>}
            {data.requests.length > 0 && <ul className="divide-y divide-border rounded-lg border border-border">
              {data.requests.map(request => <li key={request.request_id} className="flex flex-wrap items-center gap-2 p-3 text-sm">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="font-medium">{request.to_me
                    ? t('project_resources.request_to_me', { name: request.requester_name ?? t('project_resources.someone'), kind: kindLabel(request.resource_kind) })
                    : t('project_resources.request_mine', { name: request.owner_name ?? t('project_resources.someone'), kind: kindLabel(request.resource_kind) })}</p>
                  <p className="text-xs text-muted-foreground">{request.exceeded.map(code => t(`project_resources.exceeded.${code}`, { defaultValue: code })).join(' · ')} · {formatDateTime(request.created_at)}</p>
                </div>
                <Badge variant={REQUEST_VARIANT[request.status]}>{t(`project_resources.request_status.${request.status}`)}</Badge>
                {request.to_me && request.status === 'pending' && (
                  <Button asChild size="sm" variant="outline"><SpaceLink to={`/proposals/${request.request_id}`}>{t('project_resources.review')}</SpaceLink></Button>
                )}
              </li>)}
            </ul>}
          </section>}

          {!draft && <Collapsible>
            <CollapsibleTrigger asChild><Button variant="ghost" size="sm">{t('project_resources.activity')}</Button></CollapsibleTrigger>
            <CollapsibleContent>
              {!data.events.length && <p className="px-2 text-sm text-muted-foreground">{t('project_resources.activity_none')}</p>}
              <ul className="space-y-1 px-2 text-xs text-muted-foreground">
                {data.events.map((event, index) => <li key={`${event.created_at}:${index}`}>
                  {formatDateTime(event.created_at)} · {t(`project_resources.event.${event.event}`, { defaultValue: event.event })}
                  {event.actor_name ? ` · ${event.actor_name}` : ''}{event.code ? <> · {codeText(event.code)}</> : null}
                </li>)}
              </ul>
              {past.length > 0 && <ul className="mt-2 space-y-1 px-2 text-xs text-muted-foreground">
                {past.map(grant => <li key={grant.grant_id}>{grant.resource_label} · {t(`project_resources.status.${grant.status}`)}{grant.end_reason ? <> · {codeText(grant.end_reason)}</> : null}</li>)}
              </ul>}
            </CollapsibleContent>
          </Collapsible>}
        </div>}
        <ConfirmDialog open={!!revoking} onOpenChange={open => { if (!open && !busy) setRevoking(null) }}
          title={t('project_resources.revoke_title')} description={t('project_resources.revoke_help')} confirmLabel={t('project_resources.revoke')}
          onConfirm={() => { if (revoking) void revoke(revoking) }} />
      </DialogContent>
    </Dialog>
  )
}

function GrantRow({ grant, reason, kindLabel, onChange, onRevoke, busy }: {
  grant: ProjectResourceGrant; reason: string; kindLabel: (kind: ProjectResourceGrant['resource_kind']) => string
  onChange: () => void; onRevoke: () => void; busy: boolean
}) {
  const { t } = useAppTranslation()
  const who = grant.member_scope === 'future' ? t('project_resources.scope.future')
    : t(`project_resources.scope.${grant.member_scope}`, { count: grant.member_user_ids?.length ?? 0 })
  const read = grant.resource_kind === 'gmail_mailbox'
    ? t(grant.read_scope.mail === 'inbox' ? 'project_resources.scope.mail_inbox' : 'project_resources.scope.mail_all')
    : grant.read_scope.source_channel_ids ? t('project_resources.scope.channels', { count: grant.read_scope.source_channel_ids.length }) : t('project_resources.scope.channels_all')
  const limits = [
    grant.task_ids ? t('project_resources.scope.tasks', { count: grant.task_ids.length + grant.hidden_task_count }) : null,
    grant.outputs ? t('project_resources.scope.outputs', { list: grant.outputs.join(', ') }) : null,
    grant.expires_at ? t('project_resources.scope.expires', { date: formatDate(grant.expires_at) }) : t('project_resources.scope.no_expiry'),
  ].filter(Boolean).join(' · ')
  const usage = t('project_resources.scope.usage', {
    tasks: grant.tasks_in_use, runs: grant.runs_last_day,
    tasksMax: grant.max_tasks ? t('project_resources.scope.of_max', { max: grant.max_tasks }) : '',
    runsMax: grant.max_runs_per_day ? t('project_resources.scope.of_max', { max: grant.max_runs_per_day }) : '',
  })
  return (
    <li className="space-y-1.5 p-3 text-sm" data-testid="project-resource-grant">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 font-medium break-words">{grant.resource_label}</p>
        <Badge variant="outline">{kindLabel(grant.resource_kind)}</Badge>
        <Badge variant={STATUS_VARIANT[grant.status]}>{t(`project_resources.status.${grant.status}`)}</Badge>
      </div>
      <p className="text-xs text-muted-foreground">
        {grant.mine ? t('project_resources.by_you') : t('project_resources.by', { name: grant.owner_name ?? t('project_resources.someone') })}
        {' · '}{grant.purposes.map(p => t(`project_resources.purpose.${p}`)).join(', ')}
      </p>
      <p className="text-xs text-muted-foreground">{who} · {read}</p>
      <p className="text-xs text-muted-foreground">{limits}</p>
      <p className="text-xs text-muted-foreground">{usage}{grant.execution_label ? ` · ${t('project_resources.scope.runs_with', { label: grant.execution_label })}` : ''}</p>
      <div className="flex flex-wrap items-center gap-2">
        {!grant.mine && <p className={grant.can_use ? 'text-xs text-success' : 'text-xs text-muted-foreground'}>{grant.can_use ? t('project_resources.can_use') : reason}</p>}
        {grant.mine && <>
          <Button size="sm" variant="outline" disabled={busy} onClick={onChange}>{t('project_resources.change')}</Button>
          <Button size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={onRevoke}>{t('project_resources.revoke')}</Button>
        </>}
      </div>
    </li>
  )
}

function OfferForm({ draft, setDraft, data, busy, onSave, onCancel }: {
  draft: Draft; setDraft: (draft: Draft) => void; data: ProjectResourceGrantList; busy: boolean; onSave: () => void; onCancel: () => void
}) {
  const { t } = useAppTranslation()
  const option = data.options.find(o => o.resource_id === draft.resourceId && o.resource_kind === draft.kind)
  const choices = draft.grantId ? (option ? [option] : []) : data.options.filter(o => !o.granted_grant_id)
  const toggle = (list: string[], id: string) => list.includes(id) ? list.filter(x => x !== id) : [...list, id]
  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch })
  return (
    <section className="space-y-4" aria-labelledby="project-resources-form">
      <h3 id="project-resources-form" className="text-sm font-semibold">{t(draft.grantId ? 'project_resources.change_title' : 'project_resources.offer_title')}</h3>
      <label className="block space-y-1 text-sm">
        <span className="font-medium">{t('project_resources.form.resource')}</span>
        <Select overlay ariaLabel={t('project_resources.form.resource')} disabled={busy || !!draft.grantId} value={`${draft.kind}:${draft.resourceId}`}
          options={choices.map(o => ({ value: `${o.resource_kind}:${o.resource_id}`, label: o.available ? o.label : `${o.label} — ${t('project_resources.form.unavailable', { reason: o.reason ?? '' })}`, disabled: !o.available }))}
          onChange={value => { const next = choices.find(o => `${o.resource_kind}:${o.resource_id}` === value); if (next) setDraft(draftFor(next)) }} />
      </label>
      <label className="block space-y-1 text-sm">
        <span className="font-medium">{t('project_resources.form.who')}</span>
        <Select overlay ariaLabel={t('project_resources.form.who')} disabled={busy} value={draft.scope} onChange={value => set({ scope: value as Scope })}
          options={(['current', 'future', 'selected'] as const).map(value => ({ value, label: t(`project_resources.form.who_${value}`) }))} />
      </label>
      {draft.scope === 'selected' && <fieldset className="space-y-1 text-sm">
        <legend className="font-medium">{t('project_resources.form.people')}</legend>
        {!data.writers.length && <p className="text-xs text-muted-foreground">{t('project_resources.form.no_writers')}</p>}
        {data.writers.map(writer => <label key={writer.user_id} className="flex items-center gap-2">
          <input type="checkbox" className="size-4 accent-primary" disabled={busy} checked={draft.people.includes(writer.user_id)} onChange={() => set({ people: toggle(draft.people, writer.user_id) })} />
          {writer.name}
        </label>)}
      </fieldset>}
      {draft.kind === 'gmail_mailbox'
        ? <label className="block space-y-1 text-sm">
          <span className="font-medium">{t('project_resources.form.mail')}</span>
          <Select overlay ariaLabel={t('project_resources.form.mail')} disabled={busy} value={draft.mail} onChange={value => set({ mail: value as Draft['mail'] })}
            options={[{ value: 'inbox_and_sent', label: t('project_resources.form.mail_all') }, { value: 'inbox', label: t('project_resources.form.mail_inbox') }]} />
          {/* ADR 0040: the owner names the one Agent (and the model it runs now) that may process the original mail. */}
          {!!option?.execution_choices?.length && <span className="block space-y-1 pt-3">
            <span className="block font-medium">{t('project_resources.form.agent')}</span>
            <Select overlay ariaLabel={t('project_resources.form.agent')} disabled={busy} value={draft.agentId} onChange={value => set({ agentId: value })}
              options={[...(draft.agentId ? [] : [{ value: '', label: t('project_resources.form.agent_keep') }]),
                ...option.execution_choices.map(choice => ({ value: choice.agent_id, label: choice.label }))]} />
            <span className="block text-xs text-muted-foreground">{t('project_resources.form.agent_hint')}</span>
          </span>}
        </label>
        : <fieldset className="space-y-1 text-sm">
          <legend className="font-medium">{t('project_resources.form.channels')}</legend>
          <p className="text-xs text-muted-foreground">{t('project_resources.form.channels_hint')}</p>
          {(option?.channels ?? []).map(channel => <label key={channel.id} className="flex items-center gap-2">
            <input type="checkbox" className="size-4 accent-primary" disabled={busy} checked={draft.channels.includes(channel.id)} onChange={() => set({ channels: toggle(draft.channels, channel.id) })} />
            {channel.label}
          </label>)}
        </fieldset>}
      {PROJECT_RESOURCE_KIND_PURPOSES[draft.kind].length > 1 && <fieldset className="min-w-0 space-y-1 text-sm">
        <legend className="font-medium">{t('project_resources.form.purposes')}</legend>
        <p className="text-xs text-muted-foreground">{t('project_resources.form.purposes_hint')}</p>
        {PROJECT_RESOURCE_KIND_PURPOSES[draft.kind].map(purpose => <label key={purpose} className="flex items-start gap-2">
          <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" disabled={busy || (draft.purposes.length === 1 && draft.purposes.includes(purpose))}
            checked={draft.purposes.includes(purpose)} onChange={() => set({ purposes: toggle(draft.purposes, purpose) as ProjectResourcePurpose[] })} />
          <span className="min-w-0">{t(`project_resources.purpose.${purpose}`)}<span className="block text-xs text-muted-foreground">{t(`project_resources.purpose_help.${purpose}`)}</span></span>
        </label>)}
      </fieldset>}
      {draft.kind === 'source_connection' && draft.purposes.includes('processing_rule') && <fieldset className="min-w-0 space-y-1 text-sm">
        <legend className="font-medium">{t('project_resources.form.rule_actions')}</legend>
        <p className="text-xs text-muted-foreground">{t('project_resources.form.rule_actions_hint')}</p>
        {RULE_OUTPUTS.map(action => <label key={action} className="flex items-start gap-2">
          <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" disabled={busy} checked={draft.outputs.includes(action)} onChange={() => set({ outputs: toggle(draft.outputs, action) })} />
          <span className="min-w-0">{t(`project_resources.rule_action.${action}`)}</span>
        </label>)}
      </fieldset>}
      <fieldset className="min-w-0 space-y-1 text-sm">
        <legend className="font-medium">{t('project_resources.form.tasks')}</legend>
        <p className="text-xs text-muted-foreground">{t('project_resources.form.tasks_hint')}</p>
        {!data.tasks.length && <p className="text-xs text-muted-foreground">{t('project_resources.form.no_tasks')}</p>}
        {data.tasks.length > 0 && <div className="max-h-44 space-y-1 overflow-y-auto rounded-md border border-border p-2">
          {data.tasks.map(task => <label key={task.task_id} className="flex min-w-0 items-center gap-2" title={task.title}>
            <input type="checkbox" className="size-4 shrink-0 accent-primary" disabled={busy} checked={draft.taskIds.includes(task.task_id)} onChange={() => set({ taskIds: toggle(draft.taskIds, task.task_id) })} />
            <span className="min-w-0 truncate">{task.title}</span>
          </label>)}
        </div>}
        {draft.hiddenTasks > 0 && <p className="text-xs text-muted-foreground">{t('project_resources.form.tasks_hidden', { count: draft.hiddenTasks })}</p>}
      </fieldset>
      {draft.kind === 'gmail_mailbox' && <fieldset className="min-w-0 space-y-1 text-sm">
        <legend className="font-medium">{t('project_resources.form.outputs')}</legend>
        <p className="text-xs text-muted-foreground">{t('project_resources.form.outputs_hint')}</p>
        {GMAIL_APPLICATION_UPDATE_EFFECTS.map(effect => <label key={effect} className="flex items-start gap-2">
          <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" disabled={busy} checked={draft.outputs.includes(effect)} onChange={() => set({ outputs: toggle(draft.outputs, effect) })} />
          <span className="min-w-0">{t(`gmail_ui.execution.effects.${effect}`)}</span>
        </label>)}
      </fieldset>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block space-y-1 text-sm">
          <span className="font-medium">{t('project_resources.form.max_tasks')}</span>
          <Input type="number" min={1} max={100} inputMode="numeric" placeholder={t('project_resources.form.limit_none')} disabled={busy} value={draft.maxTasks} onChange={event => set({ maxTasks: event.target.value })} />
        </label>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">{t('project_resources.form.max_runs')}</span>
          <Input type="number" min={1} max={1000} inputMode="numeric" placeholder={t('project_resources.form.limit_none')} disabled={busy} value={draft.maxRuns} onChange={event => set({ maxRuns: event.target.value })} />
        </label>
      </div>
      <div className="space-y-1 text-sm">
        <span className="font-medium">{t('project_resources.form.expires')}</span>
        <div className="flex flex-wrap items-center gap-2">
          <DatePicker ariaLabel={t('project_resources.form.expires')} disabled={busy} value={draft.expires} min={new Date().toISOString().slice(0, 10)} onChange={value => set({ expires: value })} />
          {draft.expires && <Button size="sm" variant="ghost" disabled={busy} onClick={() => set({ expires: '' })}>{t('project_resources.form.clear_expiry')}</Button>}
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{t('project_resources.form.privacy')}</p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={onCancel}>{t('project_resources.form.cancel')}</Button>
        <Button size="sm" disabled={busy || (draft.scope === 'selected' && !draft.people.length)} onClick={onSave}>{t(busy ? 'project_resources.form.saving' : 'project_resources.form.save')}</Button>
      </div>
    </section>
  )
}
