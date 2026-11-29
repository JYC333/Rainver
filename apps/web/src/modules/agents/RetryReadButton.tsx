import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'

/** A read-only Retry: busy (disabled, with a spinner) until its read answers, so one click is one read. */
export default function RetryReadButton({ onRetry }: { onRetry: () => Promise<unknown> }) {
  const { t } = useAppTranslation()
  const [busy, setBusy] = useState(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const retry = async () => {
    setBusy(true)
    try {
      await onRetry()
    } catch {
      // The caller reports its own failure.
    } finally {
      if (mounted.current) setBusy(false)
    }
  }
  return (
    <Button size="sm" variant="outline" disabled={busy} aria-busy={busy} onClick={() => { void retry() }}>
      {busy && <Loader2 className="size-3.5 mr-1 animate-spin" />}{t('my_agents_ui.detail.retry')}
    </Button>
  )
}
