import type { FileStorageUsage } from '@rainver/protocol'
import { useAppTranslation } from '../../i18n'
import { formatBytes } from '../../i18n/format'
import { cn } from '../../lib/utils'

/** How much of the quota is used, and by what. The parts add up to what counts against it. */
export function StorageMeter({ usage }: { usage: FileStorageUsage }) {
  const { t } = useAppTranslation()
  const counted = usage.used_bytes + usage.reserved_bytes, over = counted > usage.quota_bytes, whole = Math.max(usage.quota_bytes, counted, 1)
  const parts = [
    { id: 'current', bytes: usage.used_bytes - usage.older_versions_bytes - usage.recycle_bin_bytes, colour: 'bg-primary' },
    { id: 'older', bytes: usage.older_versions_bytes, colour: 'bg-info' },
    { id: 'bin', bytes: usage.recycle_bin_bytes, colour: 'bg-warning' },
    { id: 'uploading', bytes: usage.reserved_bytes, colour: 'bg-muted-foreground' },
  ] as const
  const total = t('file_storage.used', { used: formatBytes(counted), quota: formatBytes(usage.quota_bytes) })
  return <section className="space-y-3 rounded-xl bg-muted p-4" aria-label={t('file_storage.meter')}>
    <p className="text-lg font-semibold">{total}</p>
    <div role="meter" aria-label={t('file_storage.meter')} aria-valuemin={0} aria-valuemax={usage.quota_bytes} aria-valuenow={Math.min(counted, usage.quota_bytes)} aria-valuetext={total}
      className={cn('flex h-2.5 gap-px overflow-hidden rounded-full bg-background', over && 'outline-2 outline-offset-1 outline-destructive')}>
      {parts.map(part => part.bytes > 0 && <div key={part.id} className={cn('h-full min-w-1', part.colour)} style={{ width: `${part.bytes / whole * 100}%` }} />)}
    </div>
    <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs">
      {parts.map(part => (part.id === 'current' || part.bytes > 0) && <div key={part.id} className="flex items-center gap-1.5">
        <span aria-hidden className={cn('size-2 rounded-full', part.colour)} />
        <dt className="text-muted-foreground">{part.id === 'uploading' ? t('file_storage.uploading_count', { count: usage.unfinished_uploads }) : t(`file_storage.${part.id}`)}</dt>
        <dd>{formatBytes(part.bytes)}</dd>
      </div>)}
    </dl>
    {over && <p role="status" className="text-sm text-destructive">{t('file_storage.over')}</p>}
  </section>
}
