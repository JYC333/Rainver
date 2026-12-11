import { useId, useState } from 'react'
import type { GmailConnectorState } from '@rainver/protocol'
import type { GmailFailure } from '../../../api/gmail'
import { Button } from '../../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog'
import { Label } from '../../../components/ui/label'
import { useAppTranslation } from '../../../i18n'

export function GmailProjectAccessDialog({ mailbox, projects, busy, error, onClose, onSave }: {
  mailbox: GmailConnectorState['mailboxes'][number]
  projects: GmailConnectorState['projects']
  busy: boolean
  error: GmailFailure | null
  onClose: () => void
  onSave: (allow: string[], revoke: string[]) => void
}) {
  const { t } = useAppTranslation()
  const prefix = useId()
  const [initial] = useState(() => new Set(mailbox.project_ids))
  const [selected, setSelected] = useState(() => new Set(initial))
  const allow = [...selected].filter(id => !initial.has(id))
  const revoke = [...initial].filter(id => !selected.has(id))

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <DialogContent className="w-[calc(100%-2rem)]">
      <DialogHeader>
        <DialogTitle>{t('gmail_ui.connector.project_access')}</DialogTitle>
        <DialogDescription className="break-words">{t('gmail_ui.connector.access_hint', { email: mailbox.connection.mailbox_email })}</DialogDescription>
      </DialogHeader>
      <div className="max-h-[50dvh] space-y-1 overflow-y-auto p-1">
        {projects.map(project => {
          const id = prefix + project.id
          return <div key={project.id} className="flex items-start gap-2 rounded-md p-2 hover:bg-muted">
            <input type="checkbox" id={id} className="mt-0.5 size-4 accent-primary" checked={selected.has(project.id)} disabled={busy} onChange={event => {
              const checked = event.currentTarget.checked
              setSelected(previous => {
                const next = new Set(previous)
                if (checked) next.add(project.id)
                else next.delete(project.id)
                return next
              })
            }} />
            <Label htmlFor={id} className="min-w-0 flex-1 break-words">
              {project.name} <span className="text-xs text-muted-foreground">· {project.space_name}</span>
              {mailbox.owner_only_project_ids.includes(project.id) && !selected.has(project.id) && (
                <span className="mt-1 block text-xs text-muted-foreground">{t('gmail_ui.connector.owner_only')}</span>
              )}
            </Label>
          </div>
        })}
        {projects.length === 0 && <p className="text-sm text-muted-foreground">{t('gmail_ui.connector.no_projects')}</p>}
      </div>
      {revoke.length > 0 && <p className="text-sm text-muted-foreground">{t('gmail_ui.connector.revoke_hint')}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{t(`gmail_ui.errors.${error}`)}</p>}
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onClose}>{t('core_ui.dialog.cancel')}</Button>
        <Button disabled={busy || (allow.length === 0 && revoke.length === 0)} onClick={() => onSave(allow, revoke)}>
          {t('gmail_ui.connector.save')}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
