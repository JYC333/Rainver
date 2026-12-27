import { useEffect, useState } from 'react'
import { useAppTranslation } from '../i18n'
import { Check } from 'lucide-react'
import { Button } from './ui/button'
import { Spinner } from './ui/spinner'
import type { SaveState } from '../hooks/useAutosave'

/** How long the "Saved" checkmark stays visible before fading out. */
const SAVED_VISIBLE_MS = 2000

/**
 * Auto-save status pill shared by every editor: "Unsaved" while a debounced
 * save is pending, "Saving…" in flight, then a "Saved" checkmark that shows
 * briefly and hides itself once nothing new has happened. Errors stay put
 * (with a retry) since those need the user's attention.
 */
export function SaveStatusIndicator({ state, onRetry, lasting = false }: {
  state: SaveState; onRetry: () => void
  /** Stays, quietly, where the state has a place of its own. */
  lasting?: boolean
}) {
  const { t } = useAppTranslation()
  const [visible, setVisible] = useState(true)

  useEffect(() => {
    setVisible(true)
    if (state !== 'saved') return
    const timer = setTimeout(() => setVisible(false), SAVED_VISIBLE_MS)
    return () => clearTimeout(timer)
  }, [state])

  if (state === 'saved' && !visible) return lasting ? <span className="text-muted-foreground">{t('core_ui.save_status.saved')}</span> : null

  if (state === 'saving') {
    return (
      <span className="inline-flex items-center gap-1.5 text-muted-foreground">
        <Spinner size="sm" /> {t('core_ui.save_status.saving')}
      </span>
    )
  }
  if (state === 'error') {
    return (
      <span className="inline-flex items-center gap-1 text-destructive">
        {t('core_ui.save_status.error')}
        <Button size="sm" variant="ghost" className="h-6 px-1.5 text-destructive hover:text-destructive" onClick={onRetry}>
          {t('core_ui.save_status.retry')}
        </Button>
      </span>
    )
  }
  if (state === 'dirty') {
    return (
      <span className="inline-flex items-center gap-1.5 text-muted-foreground">
        <span className="size-1.5 rounded-full bg-warning" /> {t('core_ui.save_status.dirty')}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-success">
      <Check className="size-3.5" /> {t('core_ui.save_status.saved')}
    </span>
  )
}
