import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { AMBIENT_MAX_SELECTED_SESSIONS, type AmbientHistoryCursor, type AmbientSessionCandidate } from '@rainver/protocol'
import { ambientSessionsApi } from '../../api/client'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '../../components/ui/dialog'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { errMsg } from '../../lib/utils'

interface PickerProps {
  locationId: string
  runtimeKey: string
  installation: string
  visibility: 'private' | 'space_shared'
  disabled: boolean
  onImport: (sessionIds: string[]) => Promise<boolean>
}

export function AmbientSessionPicker({ children, ...props }: PickerProps & { children: ReactNode }) {
  const { t } = useAppTranslation()
  return (
    <Dialog>
      <div className="flex w-full min-w-0 flex-wrap gap-2">
        <DialogTrigger asChild>
          <Button size="sm" variant="outline">{t('conversation_ui.imported.choose_session')}</Button>
        </DialogTrigger>
        {children}
      </div>
      <DialogContent className="flex max-h-[min(42rem,calc(100dvh-2rem))] w-[calc(100%-2rem)] flex-col">
        <SessionChoices {...props} />
      </DialogContent>
    </Dialog>
  )
}

function SessionChoices({ locationId, runtimeKey, installation, visibility, disabled, onImport }: PickerProps) {
  const { t } = useAppTranslation()
  const [sessions, setSessions] = useState<AmbientSessionCandidate[]>([])
  const [cursor, setCursor] = useState<AmbientHistoryCursor | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const pending = useRef<AbortController | null>(null)

  const loadPage = useCallback(async (position: AmbientHistoryCursor | null) => {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setLoading(true)
    setError(null)
    try {
      const page = await ambientSessionsApi.candidates(locationId, runtimeKey, installation, position, { signal: controller.signal })
      if (controller.signal.aborted) return
      setSessions(current => [...new Map([...current, ...page.sessions].map(session => [session.session_id, session])).values()])
      setCursor(page.next_cursor)
    } catch (error) {
      if (!controller.signal.aborted) setError(errMsg(error))
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }, [locationId, runtimeKey, installation])

  useEffect(() => {
    void loadPage(null)
    return () => pending.current?.abort()
  }, [loadPage])

  function toggle(id: string, checked: boolean) {
    setSelected(current => {
      const next = new Set(current)
      if (!checked) next.delete(id)
      else if (next.size < AMBIENT_MAX_SELECTED_SESSIONS) next.add(id)
      return next
    })
  }

  return (
    <>
      <DialogHeader className="mb-3 shrink-0 pr-6">
        <DialogTitle>{t('conversation_ui.imported.choose_session')}</DialogTitle>
        <DialogDescription>
          {t('conversation_ui.imported.choose_scope', { limit: AMBIENT_MAX_SELECTED_SESSIONS })}{' '}
          {t(visibility === 'private' ? 'conversation_ui.imported.choose_private' : 'conversation_ui.imported.choose_shared')}
        </DialogDescription>
      </DialogHeader>
      <div className="min-h-0 space-y-2 overflow-y-auto overscroll-contain p-1">
        {sessions.length > 0 && (
          <fieldset className="min-w-0 space-y-2">
            <legend className="sr-only">{t('conversation_ui.imported.choose_session')}</legend>
            {sessions.map(session => (
              <label key={session.session_id} className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3 text-sm">
                <input
                  type="checkbox"
                  className="mt-1 shrink-0 accent-primary"
                  checked={selected.has(session.session_id)}
                  disabled={disabled || (selected.size >= AMBIENT_MAX_SELECTED_SESSIONS && !selected.has(session.session_id))}
                  onChange={event => toggle(session.session_id, event.target.checked)}
                />
                <span className="min-w-0">
                  <span className="block break-words">{session.title || t('conversation_ui.imported.choose_untitled')}</span>
                  <span className="block text-xs text-muted-foreground">
                    {formatDateTime(session.updated_at, { fallback: t('conversation_ui.imported.choose_no_date') })}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
        {loading && <p role="status" className="text-sm text-muted-foreground">{t('conversation_ui.imported.choose_loading')}</p>}
        {!loading && !error && sessions.length === 0 && !cursor && (
          <p role="status" className="text-sm text-muted-foreground">{t('conversation_ui.imported.choose_empty')}</p>
        )}
      </div>
      <DialogFooter className="mt-3 shrink-0 flex-wrap pt-3">
        {(cursor || error) && (
          <Button size="sm" variant="outline" disabled={loading || disabled} onClick={() => void loadPage(cursor)}>
            {t(error ? 'conversation_ui.imported.choose_retry' : 'conversation_ui.imported.choose_more')}
          </Button>
        )}
        {sessions.length > 0 && (
          <Button size="sm" disabled={disabled || selected.size === 0} onClick={async () => {
            if (await onImport([...selected])) setSelected(new Set())
          }}>
            {t('conversation_ui.imported.choose_import', { count: selected.size })}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}
