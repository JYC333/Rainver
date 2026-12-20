import { useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { projectsApi } from '../../api/client'
import type { ProjectBriefVersion } from '../../types/api'
import { errMsg } from '../../lib/utils'
import { useAppTranslation } from '../../i18n'
import { Button } from '../../components/ui/button'
import { Label } from '../../components/ui/label'
import { Textarea } from '../../components/ui/textarea'
import { currentPendingContextVersion } from './currentPendingContextVersion'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'

interface EditProjectBriefGoalDialogProps {
  projectId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onSaved: (updated: ProjectBriefVersion) => void
  canPublish: boolean
}

/** Brief Versions are immutable. Editing the Overview's goal creates the next
 * version while preserving the fields this compact dialog does not expose. */
export default function EditProjectBriefGoalDialog({
  projectId,
  open,
  onOpenChange,
  onSaved,
  canPublish,
}: EditProjectBriefGoalDialogProps) {
  const { t } = useAppTranslation()
  const [goal, setGoal] = useState('')
  const [activeBrief, setActiveBrief] = useState<ProjectBriefVersion | null>()
  const [saving, setSaving] = useState(false)
  const [readError, setReadError] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  const [draft, setDraft] = useState<ProjectBriefVersion | null>(null)
  const [correctionSource, setCorrectionSource] = useState<ProjectBriefVersion | null>(null)
  const opening = useRef<symbol | null>(null)
  const busy = activeBrief === undefined || saving

  // Use the same version-list response for both the editing base and drafts.
  // Overview refreshes have their own cadence and must not replace this base.
  useLayoutEffect(() => {
    if (!open) return
    const session = Symbol()
    opening.current = session
    setActiveBrief(undefined)
    setGoal('')
    setDraft(null)
    setCorrectionSource(null)
    setSaving(false)
    setReadError(null)
    void projectsApi.listBriefVersions(projectId)
      .then(versions => {
        if (opening.current !== session) return
        const active = versions.find(version => version.status === 'published') ?? null
        const pending = currentPendingContextVersion(versions.filter(version =>
          !version.expected_active_brief_version_id || version.expected_active_brief_version_id === active?.id,
        ))
        setActiveBrief(active)
        setDraft(pending)
        setGoal((pending ?? active)?.goal ?? '')
      })
      .catch(error => { if (opening.current === session) setReadError(errMsg(error)) })
    return () => { opening.current = null }
  }, [open, projectId, retry])

  async function save() {
    const session = opening.current
    if (!session || busy) return
    const source = correctionSource ?? activeBrief
    // A withheld Brief shows none of what it restates; a draft built on it would erase those fields.
    if (source?.content_withheld) {
      toast.error('This Brief cites Sources you cannot read, so it cannot be edited here.')
      return
    }
    setSaving(true)
    try {
      const updated = await projectsApi.createBriefVersion(projectId, {
        base_brief_version_id: source?.id,
        expected_active_brief_version_id: activeBrief?.id,
        goal: goal.trim() || null,
        scope_included: source?.scope_included ?? null,
        scope_excluded: source?.scope_excluded ?? null,
        success_definition: source?.success_definition ?? null,
        constraints: source?.constraints ?? null,
        assumptions: source?.assumptions ?? null,
        confirmed_decisions: source?.confirmed_decisions ?? [],
        workspace_identity: source?.workspace_identity ?? {},
        workspace_boundary: source?.workspace_boundary ?? {},
        source_refs: source?.source_refs ?? [],
      })
      if (opening.current !== session) return
      toast.success('Brief draft created')
      setDraft(updated)
      setCorrectionSource(null)
    } catch (error) {
      if (opening.current === session) toast.error(errMsg(error))
    } finally {
      if (opening.current === session) setSaving(false)
    }
  }

  async function transition(action: 'review' | 'publish') {
    const session = opening.current
    if (!session || !draft || busy) return
    setSaving(true)
    try {
      const updated = action === 'review'
        ? await projectsApi.submitBriefForReview(projectId, draft.id)
        : await projectsApi.publishBrief(projectId, draft.id)
      if (opening.current !== session) return
      setDraft(updated)
      if (updated.status === 'published') { onSaved(updated); onOpenChange(false) }
      toast.success(updated.status === 'published' ? 'Brief published' : 'Brief submitted for review')
    } catch (error) {
      if (opening.current === session) toast.error(errMsg(error))
    } finally {
      if (opening.current === session) setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="reading-touch">
        <DialogHeader>
          <DialogTitle>Edit Project goal</DialogTitle>
          <DialogDescription>
            Saving creates an immutable draft. Only a reviewed, explicitly published version becomes runtime context.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5 py-2">
          <Label htmlFor="project-brief-goal">Goal</Label>
          <Textarea
            id="project-brief-goal"
            value={goal}
            onChange={event => setGoal(event.target.value)}
            disabled={activeBrief === undefined || Boolean(draft)}
            placeholder="What outcome should this Project produce?"
            rows={4}
          />
        </div>
        {readError && <p role="alert" className="text-sm text-destructive">{readError}</p>}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          {readError && <Button variant="outline" onClick={() => setRetry(value => value + 1)}>{t('pagination.retry')}</Button>}
          {draft && <Button variant="outline" onClick={() => { setCorrectionSource(draft); setDraft(null); setGoal(draft.goal ?? '') }} disabled={busy}>
            Create corrected version
          </Button>}
          {!draft && <Button onClick={save} disabled={busy}>
            {saving ? 'Saving…' : 'Save goal'}
          </Button>}
          {draft?.status === 'draft' && <Button onClick={() => void transition('review')} disabled={busy}>Submit for review</Button>}
          {draft?.status === 'in_review' && canPublish && <Button onClick={() => void transition('publish')} disabled={busy}>Publish</Button>}
          {draft?.status === 'in_review' && !canPublish && <span className="text-sm text-muted-foreground">Awaiting Project owner review</span>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
