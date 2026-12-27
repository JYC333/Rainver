import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'

/** `partial`: some Space could not be counted, so the number is never shown as the exact one. */
export function ReviewAttentionIndicator({
  count,
  partial = false,
  compact = false,
  className,
}: {
  count: number
  partial?: boolean
  compact?: boolean
  className?: string
}) {
  const { t } = useAppTranslation()
  if (count <= 0 && !partial) return null

  const label = count <= 0 ? t('shell.review_unknown') : t(partial ? 'shell.review_at_least' : 'shell.review_waiting', { count })
  const tone = count > 0 ? 'bg-destructive text-destructive-foreground' : 'bg-muted-foreground text-background'
  return compact ? (
    <span
      aria-label={label}
      className={cn('absolute right-0.5 top-0.5 size-2 rounded-full ring-2 ring-card', tone, className)}
      role="status"
    />
  ) : (
    <span
      className={cn('ml-auto inline-flex min-w-4 items-center justify-center rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none', tone, className)}
      aria-label={label}
      role="status"
      title={label}
    >
      {count > 99 ? '99+' : count <= 0 ? '?' : partial ? `${count}+` : count}
    </span>
  )
}
