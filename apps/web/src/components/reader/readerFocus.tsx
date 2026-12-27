import { useEffect, useState } from 'react'
import { BookOpenText, Maximize2, Minimize2 } from 'lucide-react'
import { useAppTranslation } from '../../i18n'
import { Button } from '../ui/button'
import { useReaderShortcuts } from './readerShortcuts'

/**
 * Focus mode hides what is around a Reader (the Shell and its host pages mark it, see index.css) for as long as this Reader
 * is on screen. Only the person switches it.
 */
export function useReaderFocus() {
  const focus = useState(false), [on] = focus
  useEffect(() => {
    if (!on) return
    const root = window.document.documentElement
    root.dataset.readerFocus = 'true'
    return () => { delete root.dataset.readerFocus }
  }, [on])
  return focus
}

export function ReaderFocusToggle({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  const { t } = useAppTranslation()
  const { hint } = useReaderShortcuts()
  const label = t(on ? 'reading.exitFocus' : 'reading.enterFocus')
  return <Button variant="ghost" size="icon-sm" aria-pressed={on} aria-label={label} title={hint(label, 'focus')} onClick={() => onChange(!on)}>
    {on ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
  </Button>
}

/** The way out that stays in view while the toolbar steps back. */
export function ReaderFocusExit({ onExit }: { onExit: () => void }) {
  const { t } = useAppTranslation()
  return <Button variant="outline" size="sm" className="reader-focus-exit" onClick={onExit}><BookOpenText className="size-4" />{t('reading.exitFocus')}</Button>
}
