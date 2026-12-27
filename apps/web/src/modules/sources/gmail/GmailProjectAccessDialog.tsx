import { useId, useState } from 'react'
import type { GmailConnectorState, GmailProjectAccessChange } from '@rainver/protocol'
import type { GmailFailure } from '../../../api/gmail'
import { Button } from '../../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog'
import { Label } from '../../../components/ui/label'
import { useAppTranslation } from '../../../i18n'

export function GmailProjectAccessDialog({ mailbox, projects, pushConfigured, busy, error, onClose, onSave }: {
  mailbox: GmailConnectorState['mailboxes'][number]
  projects: GmailConnectorState['projects']
  pushConfigured?: boolean
  busy: boolean
  error: GmailFailure | null
  onClose: () => void
  onSave: (change: Omit<GmailProjectAccessChange, 'connected_at' | 'share_project_results'>) => void
}) {
  const { t } = useAppTranslation()
  const prefix = useId()
  const [initial] = useState(() => new Set(mailbox.project_ids))
  const [selected, setSelected] = useState(() => new Set(initial))
  const [updates, setUpdates] = useState(new Set<string>())
  const [reading] = useState(() => new Set(mailbox.member_read_project_ids))
  const [members, setMembers] = useState(() => new Set(reading))
  const revoke = [...initial].filter(id => !selected.has(id))
  const newReaders = [...members].filter(id => !reading.has(id) && selected.has(id))
  // Ending a Project ends its members' reading with it; this is the reading alone.
  const endedReaders = [...reading].filter(id => !members.has(id) && !revoke.includes(id))
  const allow = [...selected].filter(id => !initial.has(id) || updates.has(id) || newReaders.includes(id))
  const toggle = (id: string, checked: boolean) => (previous: Set<string>) => {
    const next = new Set(previous)
    if (checked) next.add(id)
    else next.delete(id)
    return next
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <DialogContent className="max-h-[90dvh] w-[calc(100%-2rem)] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{t('gmail_ui.connector.project_access')}</DialogTitle>
        <DialogDescription className="break-words">{t('gmail_ui.connector.access_hint', { email: mailbox.connection.mailbox_email })}</DialogDescription>
      </DialogHeader>
      <div className="max-h-[50dvh] space-y-1 overflow-y-auto p-1">
        {projects.map(project => {
          const id = prefix + project.id
          const offered = mailbox.application_update_project_ids?.includes(project.id)
          const renew = mailbox.renewal_project_ids?.includes(project.id)
          return <div key={project.id} className="space-y-2 rounded-md p-2 hover:bg-muted">
            <div className="flex items-start gap-2">
            <input type="checkbox" id={id} className="mt-0.5 size-4 accent-primary" checked={selected.has(project.id)} disabled={busy} onChange={event => {
              const checked = event.currentTarget.checked
              if (!checked) {
                setUpdates(toggle(project.id, false))
                if (initial.has(project.id) || !reading.has(project.id)) setMembers(toggle(project.id, false))
              } else if (reading.has(project.id)) setMembers(toggle(project.id, true))
              setSelected(toggle(project.id, checked))
            }} />
            <Label htmlFor={id} className="min-w-0 flex-1 break-words">
              {project.name} <span className="text-xs text-muted-foreground">· {project.space_name}</span>
              {mailbox.owner_only_project_ids.includes(project.id) && !selected.has(project.id) && (
                <span className="mt-1 block text-xs text-muted-foreground">{t('gmail_ui.connector.owner_only')}</span>
              )}
            </Label>
            </div>
            {(selected.has(project.id) || reading.has(project.id) && !initial.has(project.id)) && (
              <div className="space-y-1 pl-6">
                <div className="flex items-start gap-2">
                  <input type="checkbox" id={id + '-members'} className="mt-0.5 size-4 accent-primary" disabled={busy || !selected.has(project.id) && !reading.has(project.id)}
                    checked={members.has(project.id)} aria-describedby={id + '-members-hint'}
                    onChange={event => setMembers(toggle(project.id, event.currentTarget.checked))} />
                  <Label htmlFor={id + '-members'}>{t('gmail_ui.connector.member_reads', { project: project.name })}</Label>
                </div>
                <p id={id + '-members-hint'} className="pl-6 text-xs leading-relaxed text-muted-foreground">{t('gmail_ui.connector.member_reads_hint')}</p>
              </div>
            )}
            {offered || renew ? (
              <p className="pl-6 text-xs text-muted-foreground">{t(renew ? 'gmail_ui.connector.renew' : 'gmail_ui.connector.offered')}</p>
            ) : project.can_offer_application_updates && selected.has(project.id) && (
              <div className="space-y-1 pl-6">
                <div className="flex items-start gap-2">
                  <input type="checkbox" id={id + '-updates'} className="mt-0.5 size-4 accent-primary" disabled={busy}
                    checked={updates.has(project.id)} aria-describedby={id + '-terms'}
                    onChange={event => setUpdates(toggle(project.id, event.currentTarget.checked))} />
                  <Label htmlFor={id + '-updates'}>{t('gmail_ui.connector.updates', { project: project.name })}</Label>
                </div>
                <p id={id + '-terms'} className="pl-6 text-xs leading-relaxed text-muted-foreground">{t('gmail_ui.connector.terms')}</p>
                {pushConfigured === false && <p className="pl-6 text-xs text-muted-foreground">{t('gmail_ui.connector.scheduled')}</p>}
              </div>
            )}
          </div>
        })}
        {projects.length === 0 && <p className="text-sm text-muted-foreground">{t('gmail_ui.connector.no_projects')}</p>}
      </div>
      {revoke.length > 0 && <p className="text-sm text-muted-foreground">{t('gmail_ui.connector.revoke_hint')}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{t(`gmail_ui.errors.${error}`)}</p>}
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onClose}>{t('core_ui.dialog.cancel')}</Button>
        <Button disabled={busy || (allow.length === 0 && revoke.length === 0 && endedReaders.length === 0)} onClick={() => onSave({
          allow, revoke,
          ...(newReaders.length ? { allow_member_reads: newReaders } : {}),
          ...(endedReaders.length ? { revoke_member_reads: endedReaders } : {}),
          ...(updates.size ? { allow_application_updates: [...updates] } : {}),
        })}>
          {t('gmail_ui.connector.save')}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
