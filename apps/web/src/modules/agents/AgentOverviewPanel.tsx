import { useEffect, useState } from 'react'
import { FileCode2, Loader2 } from 'lucide-react'
import { SpaceLink as Link } from '../../core/spaceNav'
import { agentRolesApi, agentsApi } from '../../api/client'
import type { LaneState, SaveDefinition, SaveProfile } from './agentDetailWrites'
import type { AgentOut, AgentRuntimeProfileOut, AgentVersionOut, Proposal, Run } from '../../types/api'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { Button } from '../../components/ui/button'
import { Card, CardTitle } from '../../components/ui/card'
import { Badge, StatusBadge } from '../../components/ui/badge'
import { Input } from '../../components/ui/input'
import { Textarea } from '../../components/ui/textarea'
import { promptLibraryPath } from '../prompts/paths'
import AgentDefaultModelCard from './AgentDefaultModelCard'

/**
 * The Agent detail Overview: name and description, a readable source, the
 * default model quick switch and the complete work guide (the current
 * version's `system_prompt`, the one every run uses). Edits follow the same
 * owner gate as before; the managed Assistant's identity and guide are
 * system-managed, so they are shown but not editable here.
 */
export default function AgentOverviewPanel({ agent, version, profiles, runs, proposals, canEditDefinition, definitionBusy = false, canEditProfiles, profilePending = null, profilesFailed = false, saveDefinition, saveProfile, onRetry, onOpenRuntime }: {
  agent: AgentOut
  version: AgentVersionOut | null
  profiles: AgentRuntimeProfileOut[]
  runs: Run[]
  proposals: Proposal[]
  /** May change the definition now (false also while a committed change is not read back). */
  canEditDefinition: boolean
  /** A definition write is in flight or not read back: an open editor stays, its writes are closed. */
  definitionBusy?: boolean
  canEditProfiles: boolean
  /** A Profile write in flight or not read back: Profile writes stay closed. */
  profilePending?: LaneState | null
  /** The latest Profile read failed; `profiles` is the last confirmed list (possibly none). */
  profilesFailed?: boolean
  saveDefinition: SaveDefinition
  saveProfile: SaveProfile
  onRetry: () => Promise<void>
  onOpenRuntime: () => void
}) {
  // Definition edits append a version to the current one; without one the server refuses them.
  // The Agent itself names its current version, so a failed version-history read is not "read-only".
  const definitionEditable = canEditDefinition && Boolean(agent.current_version_id)
  return (
    <div className="space-y-4">
      <IdentityCard agent={agent} editable={definitionEditable} busy={definitionBusy} saveDefinition={saveDefinition} />
      <SourceCard agent={agent} version={version} />
      <AgentDefaultModelCard agentId={agent.id} profiles={profiles} profilesFailed={profilesFailed} editable={canEditProfiles} canCreate={agent.status === 'active'} pending={profilePending} saveProfile={saveProfile} onRetry={onRetry} onOpenRuntime={onOpenRuntime} />
      <WorkGuideCard agent={agent} editable={definitionEditable} busy={definitionBusy} saveDefinition={saveDefinition} />
      <StatusCard runs={runs} proposals={proposals} />
    </div>
  )
}

function IdentityCard({ agent, editable, busy, saveDefinition }: { agent: AgentOut; editable: boolean; busy: boolean; saveDefinition: SaveDefinition }) {
  const { t } = useAppTranslation()
  const [editingRaw, setEditing] = useState(false)
  const [name, setName] = useState(agent.name)
  const [description, setDescription] = useState(agent.description ?? '')
  const [saving, setSaving] = useState(false)
  // Losing the right to edit closes the editor at once and drops its draft.
  const editing = editingRaw && editable
  useEffect(() => {
    if (editable) return
    setEditing(false)
    setName(agent.name)
    setDescription(agent.description ?? '')
  }, [editable])

  /** Cancelled edits are dropped, so the next Edit starts from the Agent as saved. */
  function startEdit() {
    setName(agent.name)
    setDescription(agent.description ?? '')
    setEditing(true)
  }

  // Saving appends a version, so an unchanged identity is not saved.
  const identityChanged = name.trim() !== agent.name || (description.trim() || null) !== (agent.description || null)

  async function save() {
    if (!editable || busy || !identityChanged) return
    setSaving(true)
    try {
      // Only identity fields: the work guide and its prompt-library source stay as they are.
      const outcome = await saveDefinition(beforeRead => agentsApi.updateConfig(agent.id, { name: name.trim(), description: description.trim() || null }, undefined, beforeRead), { saved: t('my_agents_ui.detail.identity_saved'), unread: t('my_agents_ui.detail.saved_unread') })
      if (outcome === 'saved' || outcome === 'unread') setEditing(false)
    } finally { setSaving(false) }
  }

  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>{t('my_agents_ui.detail.identity_title')}</CardTitle>
        {!editing && <Button size="sm" variant="outline" disabled={!editable || busy} onClick={startEdit}>{t('my_agents_ui.detail.edit')}</Button>}
      </div>
      {editing ? (
        <div className="space-y-3">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">{t('my_agents_ui.detail.name_label')}</span>
            <Input value={name} onChange={event => setName(event.target.value)} />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">{t('my_agents_ui.detail.description_label')}</span>
            <Input value={description} onChange={event => setDescription(event.target.value)} />
          </label>
          <p className="text-xs text-muted-foreground">{t('my_agents_ui.detail.new_version_note')}</p>
          <div className="flex gap-2">
            <Button size="sm" onClick={save} disabled={saving || busy || !name.trim() || !identityChanged}>{saving ? <Loader2 className="size-4 animate-spin" /> : t('my_agents_ui.detail.save')}</Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>{t('my_agents_ui.detail.cancel')}</Button>
          </div>
        </div>
      ) : (
        <div className="space-y-1">
          <p className="text-sm font-medium break-words [overflow-wrap:anywhere]">{agent.name}</p>
          <p className="text-sm text-muted-foreground break-words [overflow-wrap:anywhere]">{agent.description || t('my_agents_ui.detail.no_description')}</p>
        </div>
      )}
    </Card>
  )
}

function SourceCard({ agent, version }: { agent: AgentOut; version: AgentVersionOut | null }) {
  const { t } = useAppTranslation()
  const roleId = agent.source_role_id
  // A plugin's Role (`plugin.role`) is offered only on its plugin's Project page, never in the Role library.
  const pluginId = roleId && roleId.indexOf('.') > 0 ? roleId.slice(0, roleId.indexOf('.')) : null
  const [roleName, setRoleName] = useState<string | null>(null)
  const promptRef = promptRefFromProvenance(version?.prompt_provenance_json)

  useEffect(() => {
    setRoleName(null)
    if (!roleId || pluginId || typeof agentRolesApi?.get !== 'function') return
    let live = true
    agentRolesApi.get(roleId).then(role => { if (live) setRoleName(role.name) }).catch(() => {})
    return () => { live = false }
  }, [roleId, pluginId])

  return (
    <Card className="space-y-2">
      <CardTitle>{t('my_agents_ui.detail.source_title')}</CardTitle>
      {agent.agent_kind === 'system_assistant' ? (
        <p className="text-sm">{t('my_agents_ui.detail.source_system')}</p>
      ) : pluginId ? (
        <p className="text-sm">{t('my_agents_ui.detail.source_plugin', { plugin: pluginId })}</p>
      ) : roleId ? (
        <p className="text-sm">
          {t('my_agents_ui.detail.source_role')}{' '}
          <Link className="underline" to={`/agents/roles/${roleId}`}>{roleName ?? roleId}</Link>
        </p>
      ) : (
        <p className="text-sm">{t('my_agents_ui.detail.source_direct')}</p>
      )}
      {roleId && agent.source_role_version_id && (
        <p className="text-xs text-muted-foreground break-words [overflow-wrap:anywhere]">{t('my_agents_ui.detail.source_role_version')} <span className="font-mono">{agent.source_role_version_id}</span></p>
      )}
      {roleId && <p className="text-xs text-muted-foreground">{t('my_agents_ui.detail.source_snapshot')}</p>}
      {promptRef && (
        <p className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground">
          <FileCode2 className="size-3.5 shrink-0" />
          <span>{t('my_agents_ui.detail.source_prompt')}</span>
          <Link className="min-w-0 max-w-full truncate underline" to={promptLibraryPath(promptRef.assetKey)}>{promptRef.assetKey}</Link>
          {promptRef.versionId && <span className="font-mono">v:{promptRef.versionId.slice(0, 12)}</span>}
        </p>
      )}
      {version && <p className="text-xs text-muted-foreground">{t('my_agents_ui.detail.current_version', { label: version.version_label })}</p>}
    </Card>
  )
}

function WorkGuideCard({ agent, editable, busy, saveDefinition }: { agent: AgentOut; editable: boolean; busy: boolean; saveDefinition: SaveDefinition }) {
  const { t } = useAppTranslation()
  const isAssistant = agent.agent_kind === 'system_assistant'
  const saved = agent.system_prompt ?? ''
  const withheld = agent.system_prompt_withheld === true
  const canEdit = editable && !withheld && !isAssistant
  const [editingRaw, setEditing] = useState(false)
  const [text, setText] = useState(saved)
  const [saving, setSaving] = useState(false)
  // Access narrowed (the guide is withheld, or editing is no longer allowed):
  // the editor closes in this render and its copy of the guide is discarded.
  const editing = editingRaw && canEdit
  useEffect(() => {
    if (canEdit) return
    setEditing(false)
    setText('')
  }, [canEdit])
  // Kept exactly as written; only a guide with no visible text is cleared.
  const next = text.trim() ? text : null
  const changed = (next ?? '') !== saved

  function startEdit() {
    setText(saved)
    setEditing(true)
  }

  async function save() {
    if (!canEdit || busy || !changed) return
    setSaving(true)
    try {
      // One free-text guide, saved exactly as written (indentation, paragraphs and blank lines kept).
      const outcome = await saveDefinition(beforeRead => agentsApi.updateConfig(agent.id, { system_prompt: next }, undefined, beforeRead), { saved: t('my_agents_ui.detail.guide_saved'), unread: t('my_agents_ui.detail.saved_unread') })
      if (outcome === 'saved' || outcome === 'unread') setEditing(false)
    } finally { setSaving(false) }
  }

  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <CardTitle className="flex flex-wrap items-center gap-2">
            {t('my_agents_ui.detail.guide_title')}
            {isAssistant && <Badge variant="secondary">{t('my_agents_ui.detail.system_managed')}</Badge>}
          </CardTitle>
          <p className="mt-1 text-xs text-muted-foreground">{t('my_agents_ui.detail.guide_hint')}</p>
        </div>
        {!editing && !isAssistant && !withheld && (
          <Button size="sm" variant="outline" disabled={!editable || busy} onClick={startEdit}>
            {t(saved ? 'my_agents_ui.detail.guide_edit' : 'my_agents_ui.detail.guide_write')}
          </Button>
        )}
      </div>
      {isAssistant && <p role="note" className="text-xs text-muted-foreground">{t('my_agents_ui.detail.guide_system')}</p>}
      {editing ? (
        <div className="space-y-3">
          <Textarea
            aria-label={t('my_agents_ui.detail.guide_label')}
            value={text}
            onChange={event => setText(event.target.value)}
            rows={Math.min(24, Math.max(10, text.split('\n').length + 2))}
          />
          <p className="text-xs text-muted-foreground">{t('my_agents_ui.detail.new_version_note')}</p>
          <div className="flex gap-2">
            <Button size="sm" onClick={save} disabled={saving || busy || !changed}>{saving ? <Loader2 className="size-4 animate-spin" /> : t('my_agents_ui.detail.save')}</Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>{t('my_agents_ui.detail.cancel')}</Button>
          </div>
        </div>
      ) : saved ? (
        <div className="whitespace-pre-wrap break-words text-sm text-foreground [overflow-wrap:anywhere]">{saved}</div>
      ) : (
        // Withheld (the server says so) is distinct from a guide that was never written.
        <p className="text-sm text-muted-foreground">{t(withheld ? 'my_agents_ui.detail.guide_hidden' : 'my_agents_ui.detail.guide_empty')}</p>
      )}
    </Card>
  )
}

function StatusCard({ runs, proposals }: { runs: Run[]; proposals: Proposal[] }) {
  const { t } = useAppTranslation()
  const lastRun = runs[0]
  return (
    <Card className="space-y-2">
      <CardTitle>{t('my_agents_ui.detail.status_title')}</CardTitle>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">{t('my_agents_ui.detail.last_run')}</span>
        {lastRun
          ? <><StatusBadge status={lastRun.status} /><span className="text-muted-foreground">{formatDateTime(lastRun.created_at)}</span></>
          : <span className="text-muted-foreground">{t('my_agents_ui.detail.no_runs')}</span>}
      </div>
      <p className="text-sm">
        {proposals.length
          ? <>{t('my_agents_ui.detail.pending_proposals', { count: proposals.length })} <Badge variant="warning">{t('my_agents_ui.detail.review_badge')}</Badge></>
          : <span className="text-muted-foreground">{t('my_agents_ui.detail.no_pending')}</span>}
      </p>
    </Card>
  )
}

function promptRefFromProvenance(value: unknown): { assetKey: string; versionId: string | null } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const assetKey = typeof record.asset_key === 'string' && record.asset_key.trim() ? record.asset_key : null
  if (!assetKey) return null
  const versionId = typeof record.version_id === 'string' && record.version_id.trim() ? record.version_id : null
  return { assetKey, versionId }
}
