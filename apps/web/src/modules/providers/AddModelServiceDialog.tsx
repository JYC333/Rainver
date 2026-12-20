import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { providersApi, type ModelProviderOut, type ProviderPresetOut, type ProviderVendorOut } from '../../api/client'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import AddProviderForm from './components/AddProviderForm'
import type { AddProviderMode } from './types'

/**
 * Adds a model service without leaving the page it was needed on: whatever
 * the person was filling in stays mounted underneath, and the new service
 * comes back to it.
 */
export default function AddModelServiceDialog({ open, mode = 'chat', spaceId, spaceName, onClose, onAdded }: {
  open: boolean
  mode?: AddProviderMode
  /** The Space the service is added to, when it is not the one on screen. */
  spaceId?: string
  spaceName?: string
  onClose: () => void
  onAdded: (provider: ModelProviderOut) => void
}) {
  const { t } = useAppTranslation()
  const [catalog, setCatalog] = useState<{ presets: ProviderPresetOut[]; vendors: ProviderVendorOut[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!open) return
    let live = true
    setError(null)
    Promise.all([providersApi.presets({ spaceId }).catch(() => [] as ProviderPresetOut[]), providersApi.vendors({ spaceId })])
      .then(([presets, vendors]) => { if (live) setCatalog({ presets, vendors }) })
      .catch(caught => { if (live) setError(errMsg(caught)) })
    return () => { live = false }
  }, [open, attempt, spaceId])

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose() }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto"
        // The portal keeps React's tree: without this, submitting here would submit a form the picker sits in.
        onSubmit={event => event.stopPropagation()}>
        <DialogHeader>
          <DialogTitle>{t('model_source.add_title')}</DialogTitle>
          <DialogDescription>{spaceName ? t('model_source.add_description_in', { space: spaceName }) : t('model_source.add_description')}</DialogDescription>
        </DialogHeader>
        {error ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
            <span className="min-w-0 break-words">{error}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => setAttempt(value => value + 1)}>{t('model_source.retry')}</Button>
          </div>
        ) : !catalog ? (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t('model_source.loading')}</p>
        ) : (
          <AddProviderForm canCreate mode={mode} embedded spaceId={spaceId} setMode={next => { if (!next) onClose() }}
            presets={catalog.presets} vendors={catalog.vendors} onAdded={onAdded} />
        )}
      </DialogContent>
    </Dialog>
  )
}
