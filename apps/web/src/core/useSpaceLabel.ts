import { useCallback } from 'react'
import { useSpace } from '../contexts/SpaceContext'
import { useAppTranslation } from '../i18n'
import type { SpaceWithMembership } from '../types/api'

type Named = Pick<SpaceWithMembership, 'id' | 'name' | 'type'>

/**
 * A Space's name as shown beside others. Names are not unique: one shared by
 * two of the person's Spaces also says its type, and two of one type the end
 * of their ids, so no two labels are ever the same.
 */
export function spaceLabel(space: Named, spaces: readonly Named[], typeName: (type: Named['type']) => string): string {
  const same = spaces.filter(other => other.id !== space.id && other.name.trim() === space.name.trim())
  if (!same.length) return space.name
  const label = `${space.name} · ${typeName(space.type)}`
  const alike = same.filter(other => other.type === space.type)
  if (!alike.length) return label
  let length = 4
  while (length < space.id.length && alike.some(other => other.id.slice(-length) === space.id.slice(-length))) length++
  return `${label} · ${space.id.slice(-length)}`
}

/** The label of one of the person's Spaces, or null for one they do not have. */
export function useSpaceLabel(): (spaceId: string | null | undefined) => string | null {
  const { spaces } = useSpace()
  const { t } = useAppTranslation()
  return useCallback(spaceId => {
    const space = spaces?.find(item => item.id === spaceId)
    return space ? spaceLabel(space, spaces, type => t(`space.${type}`)) : null
  }, [spaces, t])
}
