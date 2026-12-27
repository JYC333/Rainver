import { Home, Heart, Users } from 'lucide-react'
import { useSpace } from '../contexts/SpaceContext'
import { useSpaceLabel } from '../core/useSpaceLabel'
import { useAppTranslation } from '../i18n'
import { Badge } from './ui/badge'
import { cn } from '../lib/utils'
import type { SpaceType } from '../types/api'

const TYPE_ICON: Record<SpaceType, typeof Home> = {
  personal: Home,
  household: Heart,
  team: Users,
}

export function SpaceTypeIcon({ type, className }: { type: SpaceType | undefined; className?: string }) {
  const Icon = (type && TYPE_ICON[type]) ?? Users
  return <Icon className={className} aria-hidden />
}

/**
 * Consistent provenance badge for an item shown among other Spaces' (Home and
 * every all-Spaces list). Resolves the Space from context, telling same-named
 * Spaces apart; renders nothing without a Space.
 */
export function SpaceBadge({ spaceId, className }: { spaceId: string | null | undefined; className?: string }) {
  const { spaces } = useSpace()
  const { t } = useAppTranslation()
  const label = useSpaceLabel()(spaceId) ?? t('space.unknown')
  if (!spaceId) return null
  return (
    <Badge variant="outline" className={cn('max-w-full gap-1', className)} title={t('space.of', { name: label })}>
      <SpaceTypeIcon type={spaces.find(s => s.id === spaceId)?.type} className="size-3 shrink-0" />
      <span className="truncate">{label}</span>
    </Badge>
  )
}
