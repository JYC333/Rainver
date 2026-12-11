import { useRef, useState } from 'react'
import { useAuth } from '../../contexts/AuthContext'
import { useAppTranslation } from '../../i18n'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { Card, CardTitle } from '../../components/ui/card'
import { createShortcutCapture, loadShortcut, saveShortcut, shortcutActions, shortcutLabel, signature, useShortcutPreference } from '../../lib/keyboardShortcuts'

function ShortcutRow({ action, userId }: { action: (typeof shortcutActions)[number]['id']; userId: string }) {
  const { t } = useAppTranslation()
  const { binding, state } = useShortcutPreference(userId, action)
  const [saving, setSaving] = useState(false)
  const capture = useRef(createShortcutCapture())
  const target = useRef<HTMLButtonElement>(null)
  const change = useRef<HTMLButtonElement>(null)
  const [mode, setMode] = useState<'edit' | 'test' | null>(null)
  const [candidate, setCandidate] = useState<ReturnType<typeof capture.current.read>>(null)
  const [status, setStatus] = useState('')
  const label = (value: NonNullable<typeof binding>) => shortcutLabel(value, (side, key) => t(side === 'Left' ? 'settings.shortcuts.left_key' : 'settings.shortcuts.right_key', { key }))

  function begin(next: 'edit' | 'test') {
    capture.current.reset()
    setCandidate(null)
    setStatus('')
    setMode(next)
  }

  function end() {
    setMode(null)
    setCandidate(null)
  }

  async function save(next: Parameters<typeof saveShortcut>[2]) {
    setSaving(true)
    try {
      await saveShortcut(userId, action, next)
      setStatus(t('settings.shortcuts.saved'))
      end()
    } catch {
      setStatus(t('settings.shortcuts.save_failed'))
    } finally {
      setSaving(false)
    }
  }

  function read(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'Tab' || event.key === 'Escape' || event.nativeEvent.isComposing) return
    event.preventDefault()
    const result = capture.current.read(event.nativeEvent)
    if (!result) return
    if (mode === 'edit') {
      setCandidate(result)
      setStatus('')
    } else if (binding && signature(result) === signature(binding)) setStatus(t('settings.shortcuts.detected'))
    else setStatus(t('settings.shortcuts.other_key', { shortcut: label(result) }))
  }

  if (state !== 'ready') return <Card className="space-y-3">
    <CardTitle>{t(`settings.shortcuts.actions.${action}`)}</CardTitle>
    <p role="status">{t(state === 'loading' ? 'settings.shortcuts.loading' : 'settings.shortcuts.load_failed')}</p>
    {state === 'error' && <Button size="sm" variant="outline" disabled={saving} onClick={() => void loadShortcut(userId, action)}>{t('settings.voice.retry')}</Button>}
  </Card>

  return <Card className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <CardTitle>{t(`settings.shortcuts.actions.${action}`)}</CardTitle>
      <kbd className="rounded border border-border bg-muted px-2 py-1 text-xs">
        {binding ? label(binding) : t('settings.shortcuts.disabled')}
      </kbd>
    </div>
    <div className="flex flex-wrap gap-2">
      <Button ref={change} size="sm" variant="outline" disabled={saving} onClick={() => begin('edit')}>{t('settings.shortcuts.change')}</Button>
      <Button size="sm" variant="outline" disabled={!binding || saving} onClick={() => begin('test')}>{t('settings.shortcuts.test')}</Button>
      <Button size="sm" variant="outline" disabled={!binding || saving} onClick={() => save(null)}>{t('settings.shortcuts.disable')}</Button>
      <Button size="sm" variant="outline" disabled={saving} onClick={() => save('default')}>{t('settings.shortcuts.restore')}</Button>
    </div>
    <Dialog open={mode !== null} onOpenChange={open => { if (!open) end() }}>
      <DialogContent showClose={false} className="w-[calc(100%-2rem)] max-w-md space-y-4"
        onOpenAutoFocus={event => { event.preventDefault(); target.current?.focus() }}
        onCloseAutoFocus={event => { event.preventDefault(); change.current?.focus() }}>
        <DialogTitle>{t(`settings.shortcuts.actions.${action}`)}</DialogTitle>
        <DialogDescription className="sr-only">{t('settings.shortcuts.press')}</DialogDescription>
        <Button ref={target} variant="secondary" onKeyDown={read} onKeyUp={read} onBlur={() => capture.current.reset()}>
          {candidate ? label(candidate) : t(mode === 'edit' ? 'settings.shortcuts.press' : 'settings.shortcuts.try_press')}
        </Button>
        <p role="status" className={status ? 'text-sm text-muted-foreground' : 'sr-only'}>{status}</p>
        <div className="flex flex-wrap gap-2">
          {mode === 'edit' && <Button disabled={!candidate || saving} onClick={() => candidate && save(candidate)}>{t('settings.shortcuts.save')}</Button>}
          <Button variant="ghost" onClick={end}>{t('settings.shortcuts.cancel')}</Button>
        </div>
      </DialogContent>
    </Dialog>
    {!mode && <p role="status" className={status ? 'text-sm text-muted-foreground' : 'sr-only'}>{status}</p>}
  </Card>
}

export default function KeyboardShortcutsPage() {
  const { t } = useAppTranslation()
  const { currentUser } = useAuth()
  return <div className="max-w-4xl space-y-5 p-4 sm:p-6">
    <header className="space-y-1">
      <h1 className="text-xl font-semibold">{t('settings.shortcuts.title')}</h1>
      <p className="text-sm text-muted-foreground">{t('settings.shortcuts.description')}</p>
    </header>
    {currentUser && shortcutActions.map(action => <ShortcutRow key={`${currentUser.id}:${action.id}`} userId={currentUser.id} action={action.id} />)}
  </div>
}
