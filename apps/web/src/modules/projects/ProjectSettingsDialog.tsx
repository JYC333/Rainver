import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { toast } from 'sonner'
import { projectsApi } from '../../api/client'
import { useSpaceNavigate as useNavigate, SpaceLink as Link } from '../../core/spaceNav'
import { errMsg } from '../../lib/utils'
import type { Project } from '../../types/api'
import { Button } from '../../components/ui/button'
import { Label } from '../../components/ui/label'
import { Input } from '../../components/ui/input'
import { Textarea } from '../../components/ui/textarea'
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { useAppTranslation } from '../../i18n'
import { ProjectPluginBindingsCard } from '../plugins/ProjectPluginBindingsCard'

interface ProjectSettingsDialogProps {
  project: Project
  open: boolean
  onOpenChange: (v: boolean) => void
  onSaved: (updated: Project) => void
}

function editableFields(project: Project) {
  return { name: project.name, description: project.description ?? '', focus: project.current_focus ?? '' }
}

// General Project settings only. Research intake configuration belongs to the
// Research Area, which owns that state.
export function ProjectSettingsDialog({ project, open, onOpenChange, onSaved }: ProjectSettingsDialogProps) {
  const { t } = useAppTranslation()
  const navigate = useNavigate()
  const [baseline, setBaseline] = useState(() => editableFields(project))
  const [name, setName] = useState(project.name)
  const [description, setDescription] = useState(project.description ?? '')
  const [focus, setFocus] = useState(project.current_focus ?? '')
  const [saving, setSaving] = useState(false)
  const [discardOpen, setDiscardOpen] = useState(false)

  // Fill the fields when the dialog opens, not on every read: Pulse re-reads
  // the Project every few seconds, and each read is a new object.
  const projectRef = useRef(project)
  projectRef.current = project
  useEffect(() => {
    if (!open) return
    const current = editableFields(projectRef.current)
    setBaseline(current)
    setName(current.name)
    setDescription(current.description)
    setFocus(current.focus)
  }, [open, project.id])

  // Leaving for Source management must not silently drop the draft, and must
  // not save shared Project fields on the person's behalf.
  const dirty = name !== baseline.name || description !== baseline.description || focus !== baseline.focus
  const sourcesPath = `/projects/${project.id}/sources?tab=settings&from=settings`
  function openSources(event: MouseEvent<HTMLAnchorElement>) {
    // A modified click opens another tab; this draft stays open here.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    if (saving || dirty) event.preventDefault()
    // Stay until an in-flight save settles, so it cannot land after leaving.
    if (saving) return
    if (dirty) setDiscardOpen(true)
    else onOpenChange(false)
  }

  async function save() {
    if (!name.trim()) {
      toast.error(t('project_ui.settings.name_required'))
      return
    }
    setSaving(true)
    try {
      const updated = await projectsApi.update(project.id, {
        name: name.trim(),
        description: description.trim() || null,
        current_focus: focus.trim() || null,
      })
      toast.success(t('project_ui.settings.saved'))
      onSaved(updated)
      onOpenChange(false)
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="reading-touch">
        <DialogHeader>
          <DialogTitle>{t('project_ui.settings.title')}</DialogTitle>
          <DialogDescription className="sr-only">
            {t('project_ui.settings.help')}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-2">
          <Button variant="outline" asChild><Link to={sourcesPath} onClick={openSources} aria-disabled={saving || undefined} className="aria-disabled:opacity-40">{t('reading.monitoringSettings')}</Link></Button>
          <ProjectPluginBindingsCard projectId={project.id} />
          <div className="space-y-1.5">
            <Label htmlFor="project-settings-name">{t('project_ui.settings.name')} <span className="text-destructive">*</span></Label>
            <Input id="project-settings-name" value={name} onChange={e => setName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="project-settings-description">{t('project_ui.settings.description')}</Label>
            <Textarea id="project-settings-description" value={description} onChange={e => setDescription(e.target.value)} rows={3} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="project-current-focus">{t('project_ui.settings.focus')}</Label>
            <Input
              id="project-current-focus"
              value={focus}
              onChange={e => setFocus(e.target.value)}
              placeholder={t('project_ui.settings.focus_placeholder')}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>{t('project_ui.settings.cancel')}</Button>
          <Button onClick={save} disabled={saving || !name.trim()}>
            {saving ? t('project_ui.settings.saving') : t('project_ui.settings.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
      <ConfirmDialog
        open={discardOpen}
        onOpenChange={setDiscardOpen}
        title={t('reading.settingsDiscardTitle')}
        description={t('reading.settingsDiscardDescription')}
        cancelLabel={t('reading.settingsKeepEditing')}
        confirmLabel={t('reading.settingsDiscardConfirm')}
        onConfirm={() => { onOpenChange(false); navigate(sourcesPath) }}
      />
    </Dialog>
  )
}
