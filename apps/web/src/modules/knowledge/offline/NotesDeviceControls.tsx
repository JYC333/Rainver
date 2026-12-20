import { useState } from 'react'
import { HardDrive, Lock, WifiOff } from 'lucide-react'
import { Link, useLocation } from 'react-router-dom'
import { Button } from '../../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog'
import { Input } from '../../../components/ui/input'
import { Label } from '../../../components/ui/label'
import { Select } from '../../../components/ui/select'
import { useAppTranslation } from '../../../i18n'
import { lockVerifier, offlinePlatformSupported } from './device'
import { OfflineQueueReview } from './OfflineQueueReview'
import { useNotesDevice } from './NotesDeviceProvider'
import { storageFailure } from './storageFailure'

export function NotesDeviceControls({ personalSpace }: { personalSpace?: string | null }) {
  const { t } = useAppTranslation()
  const session = useNotesDevice()
  const [open, setOpen] = useState(false)
  const [password, setPassword] = useState('')
  const [minutes, setMinutes] = useState('5')
  const [busy, setBusy] = useState(false)
  if (!session) return null
  const { device, runtime, working, error } = session
  const ready = device?.ready && session.assetsReady
  async function trust() {
    if (!personalSpace || !session) return
    setBusy(true)
    try {
      const salt = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
      const lock = password ? { salt, verifier: await lockVerifier(password, salt), minutes: Number(minutes) } : undefined
      await session.enable(personalSpace, lock)
      setPassword('')
    } finally { setBusy(false) }
  }
  return <>
    <Button size="icon" variant="ghost" aria-label={t('knowledge_ui.offline.settings')} title={t('knowledge_ui.offline.settings')} onClick={() => setOpen(true)}>
      <HardDrive className="size-4" />
    </Button>
    <Dialog open={open} onOpenChange={value => { setOpen(value); if (!value) setPassword('') }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t('knowledge_ui.offline.settings')}</DialogTitle>
          <DialogDescription>{t('knowledge_ui.offline.risk')}</DialogDescription>
        </DialogHeader>
        {!offlinePlatformSupported() && <p role="status" className="text-sm">{t('knowledge_ui.offline.unsupported')}</p>}
        {device && <div aria-label={t('knowledge_ui.offline.label')} role="status" className="space-y-1 text-sm">
          {(ready || !error) && <p>{t('knowledge_ui.offline.' + (ready ? 'ready' : session.online ? 'preparing' : 'waiting'))}</p>}
          {!ready && runtime?.progress && runtime.progress.total > 0 &&
            <progress className="w-full accent-primary" max={runtime.progress.total} value={runtime.progress.checked}
              aria-label={t('knowledge_ui.offline.label')} />}
          {runtime?.sync && runtime.sync.incompleteBodies.length > 0 && <p>{t('knowledge_ui.offline.remaining', { count: runtime.sync.incompleteBodies.length })}</p>}
          {runtime?.sync && runtime.sync.pending.length > 0 && <p>{t('knowledge_ui.offline.pending', { count: runtime.sync.pending.length })}</p>}
          {!!runtime?.sync?.pendingFolders && <p>{t('knowledge_ui.offline.folderPending', { count: runtime.sync.pendingFolders })}</p>}
          {!!runtime?.sync?.readFailures.length && <p>{t('knowledge_ui.offline.bodyUnavailable')}</p>}
        </div>}
        {Boolean(error) && <div role="alert" className="text-sm text-destructive">
          {t('knowledge_ui.offline.' + storageFailure(error))}
          {device && !device.revoking && <Button size="sm" variant="ghost" onClick={session.retry}>{t('knowledge_ui.offline.retry')}</Button>}
        </div>}
        {runtime && open && <OfflineQueueReview key={runtime.instance} engine={runtime.engine} revision={runtime.revision} changed={session.changed} />}
        {!device && offlinePlatformSupported() && <div className="space-y-2">
          <Label htmlFor="notes-device-passphrase">{t('knowledge_ui.offline.optionalPassphrase')}</Label>
          <Input id="notes-device-passphrase" type="password" autoComplete="new-password" value={password}
            onChange={event => setPassword(event.target.value)} maxLength={128} />
          {password && <>
            <p className="text-sm text-muted-foreground">{t('knowledge_ui.offline.lockRisk')}</p>
            <Select overlay value={minutes} onChange={setMinutes} ariaLabel={t('knowledge_ui.offline.lockMinutes')}
              options={[1, 5, 15, 30].map(value => ({ value: String(value), label: new Intl.NumberFormat(document.documentElement.lang, { style: 'unit', unit: 'minute' }).format(value) }))} />
          </>}
        </div>}
        <DialogFooter>
          {device?.lock && !session.locked && <Button variant="outline" onClick={() => { session.lock(); setOpen(false) }}>
            <Lock className="size-4" />{t('knowledge_ui.offline.lock')}
          </Button>}
          {device ? <Button variant="destructive" disabled={working} onClick={() => {
            if (window.confirm(t('knowledge_ui.offline.forgetConfirm'))) void session.disable()
          }}>{t('knowledge_ui.offline.forget')}</Button> :
            <Button disabled={!personalSpace || !session.online || !offlinePlatformSupported() || busy || working || (password.length > 0 && password.length < 8)}
              onClick={() => void trust()}>{t('knowledge_ui.offline.trust')}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}

export function NotesDeviceUnlock() {
  const session = useNotesDevice()
  const { t } = useAppTranslation()
  const [password, setPassword] = useState('')
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!session?.device?.lock) return null
  const { salt, verifier } = session.device.lock
  return <div className="grid h-full min-h-56 place-items-center p-4">
    <form className="w-full max-w-sm space-y-3 rounded-lg border border-border bg-card p-4"
      onSubmit={event => {
        event.preventDefault()
        setBusy(true)
        void lockVerifier(password, salt).then(value => {
          if (value === verifier) session.unlock()
          else setFailed(true)
        }, () => setFailed(true)).finally(() => { setPassword(''); setBusy(false) })
      }}>
      <h2 className="flex items-center gap-2 font-medium"><Lock className="size-4" />{t('knowledge_ui.offline.locked')}</h2>
      <Label htmlFor="offline-notes-unlock">{t('knowledge_ui.offline.passphrase')}</Label>
      <Input id="offline-notes-unlock" type="password" value={password} autoComplete="current-password"
        onChange={event => { setPassword(event.target.value); setFailed(false) }} />
      {failed && <p role="alert" className="text-sm text-destructive">{t('knowledge_ui.offline.incorrect')}</p>}
      <Button type="submit" disabled={busy || !password}>{t('knowledge_ui.offline.unlock')}</Button>
    </form>
  </div>
}

export function LocalNotesStatus({ signIn }: { signIn: boolean }) {
  const { t } = useAppTranslation()
  const location = useLocation()
  return <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-sm text-muted-foreground">
    <span className="flex items-center gap-2"><WifiOff className="size-4" />{t('knowledge_ui.offline.localOnly')}</span>
    {signIn && <Link className="text-primary underline" to="/login" state={{ from: location }}>{t('knowledge_ui.offline.signIn')}</Link>}
  </div>
}
