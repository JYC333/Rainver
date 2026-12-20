import { useEffect, useRef, useState } from 'react'
import { Loader2, Save } from 'lucide-react'
import { toast } from 'sonner'
import { evolutionApi, type SaveWorkflowFromRunResult } from '../../api/client'
import type { Run } from '../../types/api'
import { errMsg } from '../../lib/utils'
import { useAppTranslation } from '../../i18n'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { Label } from '../../components/ui/label'
import { Textarea } from '../../components/ui/textarea'
import { SavedWorkflowNotice } from './SavedWorkflowNotice'

/** Reuses finished work as a workflow. Save acts only on the name and description last previewed. */
export function SaveWorkflowAction({ run }: { run: Run }) {
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [previewed, setPreviewed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState<SaveWorkflowFromRunResult | null>(null)
  const request = useRef(0)
  useEffect(() => () => { request.current++ }, [])
  const body = () => ({ run_id: run.id, display_name: name.trim() || undefined, description: description.trim() || undefined })
  const withdraw = () => { request.current++; setPreviewed(false); setBusy(false) }
  const edit = (set: (value: string) => void, value: string) => { withdraw(); set(value) }

  async function preview() {
    const token = ++request.current
    setPreviewed(false); setBusy(true)
    try {
      await evolutionApi.previewWorkflowFromRun(body(), { spaceId: run.space_id })
      if (token === request.current) setPreviewed(true)
    } catch (error) {
      if (token === request.current) toast.error(errMsg(error))
    } finally {
      if (token === request.current) setBusy(false)
    }
  }
  async function save() {
    if (!previewed) return
    const token = ++request.current
    setBusy(true)
    try {
      const result = await evolutionApi.saveWorkflowFromRun(body(), undefined, { spaceId: run.space_id })
      if (token !== request.current) return
      setSaved(result); setOpen(false); setPreviewed(false)
      toast.success(t(result.status === 'proposal_required' ? 'management_ui.run_workflow_save.proposal_created' : 'management_ui.run_workflow_save.draft_saved'))
    } catch (error) {
      if (token === request.current) toast.error(errMsg(error))
    } finally {
      if (token === request.current) setBusy(false)
    }
  }

  if (run.status !== 'succeeded' && run.status !== 'degraded') return null
  const k = (key: string) => t(`work_ui.save_workflow.${key}`)
  return <>
    <Button size="sm" variant="outline" onClick={() => setOpen(true)}><Save className="size-3.5" />{k('open')}</Button>
    {saved && <SavedWorkflowNotice result={saved} spaceId={run.space_id} />}
    <Dialog open={open} onOpenChange={next => { if (busy && !previewed) withdraw(); if (!busy || !previewed) { setOpen(next); if (!next) withdraw() } }}>
      <DialogContent className="max-w-xl">
        <DialogHeader><DialogTitle>{k('title')}</DialogTitle><DialogDescription>{k('description')}</DialogDescription></DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5"><Label htmlFor="save-workflow-name">{k('name')}</Label>
            <Input id="save-workflow-name" value={name} onChange={event => edit(setName, event.target.value)} placeholder={k('name_placeholder')} /></div>
          <div className="space-y-1.5"><Label htmlFor="save-workflow-details">{k('details')}</Label>
            <Textarea id="save-workflow-details" value={description} onChange={event => edit(setDescription, event.target.value)} placeholder={k('details_placeholder')} /></div>
          {previewed && <p role="status" className="text-sm text-muted-foreground">{k('preview_ready')}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => void preview()}>{busy && !previewed && <Loader2 className="size-3.5 animate-spin" />}{k('preview')}</Button>
          <Button disabled={busy || !previewed} onClick={() => void save()}>{busy && previewed && <Loader2 className="size-3.5 animate-spin" />}{k('save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
