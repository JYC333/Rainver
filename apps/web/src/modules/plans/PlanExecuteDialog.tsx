import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { agentsApi, plansApi } from '../../api/client'
import type { AgentOut, AgentRuntimeProfileOut, PlanExecuteBody } from '../../types/api'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Label } from '../../components/ui/label'
import { Select } from '../../components/ui/select'
import { Textarea } from '../../components/ui/textarea'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'

interface PlanExecuteDialogProps {
  open: boolean
  planId: string
  onOpenChange: (open: boolean) => void
  onExecuted: () => Promise<void>
}

export default function PlanExecuteDialog({ open, planId, onOpenChange, onExecuted }: PlanExecuteDialogProps) {
  const { t } = useAppTranslation()
  const [profilesFailed, setProfilesFailed] = useState(false)
  const [profilesAttempt, setProfilesAttempt] = useState(0)
  const [agents, setAgents] = useState<AgentOut[]>([])
  const [agentId, setAgentId] = useState('')
  const [runtimeProfiles, setRuntimeProfiles] = useState<AgentRuntimeProfileOut[]>([])
  const [runtimeProfileId, setRuntimeProfileId] = useState('')
  const [prompt, setPrompt] = useState('')
  const [instruction, setInstruction] = useState('')
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)

  function selectAgent(id: string) {
    if (id === agentId) return
    setProfilesFailed(false)
    setAgentId(id)
    setRuntimeProfileId('')
    setRuntimeProfiles([])
  }

  useEffect(() => {
    if (!open || !agentId) return
    let current = true
    setProfilesFailed(false)
    setRuntimeProfiles([])
    agentsApi.listRuntimeProfiles(agentId)
      .then(rows => {
        if (!current) return
        const enabled = rows.filter(row => row.enabled)
        setRuntimeProfiles(enabled)
        setRuntimeProfileId(id => enabled.some(profile => profile.id === id) ? id : '')
      })
      .catch(() => {
        if (current) setProfilesFailed(true)
      })
    return () => { current = false }
  }, [open, agentId, profilesAttempt])

  // The owner opens this dialog by setting `open`; Radix reports only its own
  // open/close actions through onOpenChange, so the Agents load on `open`.
  useEffect(() => {
    if (!open || loaded) return
    let current = true
    agentsApi.list({ limit: '100' })
      .then(rows => {
        if (!current) return
        setAgents(rows)
        setLoaded(true)
      })
      .catch(error => { if (current) toast.error(errMsg(error)) })
    return () => { current = false }
  }, [open, loaded])

  const selectedProfile = runtimeProfiles.find(profile => profile.id === runtimeProfileId)

  async function submit() {
    if (runtimeProfileId && !selectedProfile) return
    if (!agentId) {
      toast.error('Choose an agent')
      return
    }
    setBusy(true)
    try {
      const body: PlanExecuteBody = {
        agent_id: agentId,
        runtime_profile_id: selectedProfile?.id,
        prompt: prompt.trim() || undefined,
        instruction: instruction.trim() || undefined,
      }
      await plansApi.execute(planId, body)
      toast.success('The plan has started')
      onOpenChange(false)
      await onExecuted()
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Execute plan</DialogTitle>
          <DialogDescription>The Agent starts the plan steps that are ready. Follow progress on the source Task.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5"><Label>Agent</Label><Select value={agentId} onChange={selectAgent} options={[{ value: '', label: 'Select agent…' }, ...agents.map(agent => ({ value: agent.id, label: agent.name }))]} /></div>
          <div className="space-y-1.5"><Label>Runtime profile (optional)</Label><Select value={selectedProfile?.id ?? ''} onChange={setRuntimeProfileId} disabled={!agentId} options={[{ value: '', label: agentId ? 'Use the Agent default' : 'Select an Agent first' }, ...runtimeProfiles.map(profile => ({ value: profile.id, label: `${profile.name}${profile.is_default ? ' · default' : ''}` }))]} /></div>
          {profilesFailed && (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert" className="text-sm text-destructive">{t('management_ui.plan_profiles_load_failed')}</p>
              <Button size="sm" variant="outline" onClick={() => setProfilesAttempt(attempt => attempt + 1)}>{t('pagination.retry')}</Button>
            </div>
          )}
          <div className="space-y-1.5"><Label>Prompt (optional)</Label><Textarea value={prompt} onChange={event => setPrompt(event.target.value)} /></div>
          <div className="space-y-1.5"><Label>Instruction (optional)</Label><Textarea value={instruction} onChange={event => setInstruction(event.target.value)} /></div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>Cancel</Button>
          <Button onClick={() => void submit()} disabled={busy || Boolean(runtimeProfileId && !selectedProfile)}>{busy && <Loader2 className="size-3.5 animate-spin" />} Execute</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
