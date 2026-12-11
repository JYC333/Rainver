import { useCallback, useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { agentsApi } from '../../api/client'
import type { AgentOut, AgentRuntimeProfileOut } from '../../types/api'
import { Button } from '../../components/ui/button'
import { Label } from '../../components/ui/label'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import HostExecutionTargetPicker, { type HostExecutionSelection } from '../command_center/HostExecutionTargetPicker'
import { ConversationBackendSetupCard } from '../agent_groups/conversation/ConversationBackendSetupCard'

/**
 * Reusable runtime suggestions for the Project's own Assistant instance (the
 * Space `/home` Assistant is a separate row). The default is preselected by a
 * new Conversation when its Host/Workspace target is available; confirmation
 * still owns the immutable Conversation pin.
 */
export default function ProjectConversationBackendCard({ projectId, canConfigure }: { projectId: string; canConfigure: boolean }) {
  const { t } = useAppTranslation()
  const [assistant, setAssistant] = useState<AgentOut | null>(null)
  const [profiles, setProfiles] = useState<AgentRuntimeProfileOut[]>([])
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [hostSelection, setHostSelection] = useState<HostExecutionSelection | null>(null)

  const reload = useCallback(async () => {
    if (!canConfigure) return
    setLoading(true)
    setLoadFailed(false)
    try {
      const { assistant: found } = await agentsApi.getSystemAssistant(projectId)
      const rows = found ? await agentsApi.listRuntimeProfiles(found.id) : []
      setAssistant(found)
      setProfiles(rows)
    } catch {
      setLoadFailed(true)
    } finally {
      setLoading(false)
    }
  }, [projectId, canConfigure])

  useEffect(() => { void reload() }, [reload])

  async function setDefault(profile: AgentRuntimeProfileOut) {
    if (!assistant || busy || !profile.enabled) return
    setBusy(true)
    try {
      await agentsApi.updateRuntimeProfile(assistant.id, profile.id, { is_default: true })
      await reload()
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  async function addHostBackend() {
    if (!assistant || !hostSelection) return
    setBusy(true)
    try {
      await agentsApi.resolveHostRuntimeProfile(assistant.id, {
        runtime_key: hostSelection.runtime_key,
        execution_host_id: hostSelection.host_id,
        workspace_location_id: hostSelection.workspace_location_id,
        workspace_mode: hostSelection.workspace_mode,
        runtime_installation: hostSelection.installation,
      })
      toast.success('Host backend added')
      setAddOpen(false)
      setHostSelection(null)
      await reload()
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  if (!canConfigure) return <p className="text-xs text-muted-foreground">Only the Project owner can change the Assistant’s default CLI.</p>
  if (loading) return <p className="text-xs text-muted-foreground flex items-center gap-1.5"><Loader2 className="size-3 animate-spin" /> Loading conversation backend…</p>
  if (loadFailed) return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm text-destructive">{t('management_ui.project_assistant_runtime_load_failed')}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => void reload()}>{t('pagination.retry')}</Button>
    </div>
  )
  if (!assistant) {
    return (
      <div className="space-y-2">
        <div>
          <Label>Project Assistant runtime</Label>
          <p className="mt-1 text-xs text-muted-foreground">
            Configure the Project Assistant’s runtime here. New conversations display the runtime for the selected Host and workspace.
          </p>
        </div>
        <ConversationBackendSetupCard />
      </div>
    )
  }

  return (
    <div className="space-y-2">
      <div>
        <Label>Project Assistant runtime</Label>
        <p className="mt-1 text-xs text-muted-foreground">New conversations use the configured runtime for their Host and workspace. Existing conversations keep their runtime binding.</p>
      </div>
      <div className="space-y-1">
        {profiles.map(profile => (
          <label key={profile.id} className="flex items-center gap-2 rounded border border-border p-2 text-xs">
            <input
              type="radio"
              name="conversation-backend-default"
              checked={profile.is_default}
              disabled={busy || !profile.enabled}
              onChange={() => void setDefault(profile)}
            />
            <span className="truncate">
              {profile.enabled ? profile.name : t('management_ui.runtime_profile_disabled', { name: profile.name })}
              <span className="ml-1 text-muted-foreground">
                {profile.execution_host_id
                  ? profile.workspace_mode === 'location'
                    ? `· ${profile.runtime_key} · Project Location${profile.workspace_location_id ? ` ${profile.workspace_location_id}` : ''} · owner-only (others fall back)`
                    : `· ${profile.runtime_key} · isolated managed workspace · owner-only (others fall back)`
                  : `· ${profile.runtime_key}`}
              </span>
            </span>
          </label>
        ))}
        {profiles.length === 0 && <p className="text-xs text-muted-foreground">No runtime profiles yet.</p>}
      </div>
      {!addOpen ? (
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setAddOpen(true)}>
          Add or change Host workspace…
        </Button>
      ) : (
        <div className="space-y-2">
          <HostExecutionTargetPicker projectId={projectId} value={hostSelection} onChange={setHostSelection} disabled={busy} />
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={busy || !hostSelection} onClick={() => void addHostBackend()}>Add backend</Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setAddOpen(false); setHostSelection(null) }}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  )
}
