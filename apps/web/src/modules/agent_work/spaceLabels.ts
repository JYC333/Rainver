import { useMemo } from 'react'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import { formatDate } from '../../i18n/format'
import type { SpaceWithMembership } from '../../types/api'

type SpaceFacts = Pick<SpaceWithMembership, 'id' | 'name' | 'type' | 'created_at'>

/**
 * A readable label for each Space, distinct among the person's Spaces. Space
 * names may repeat, so a repeated name adds the first fact that tells that
 * group apart and does not change while the Spaces exist: the Space type,
 * else the creation date, else the start of the id. Unique names stay bare.
 */
export function spaceLabels(spaces: readonly SpaceFacts[], facts: {
  type: (space: SpaceFacts) => string
  created: (space: SpaceFacts) => string
  label: (name: string, detail: string) => string
}): Map<string, string> {
  const byName = new Map<string, SpaceFacts[]>()
  for (const space of spaces) byName.set(space.name, [...byName.get(space.name) ?? [], space])
  const labels = new Map<string, string>()
  for (const [name, group] of byName) {
    if (group.length === 1) { labels.set(group[0]!.id, name); continue }
    const distinct = (detail: (space: SpaceFacts) => string) => new Set(group.map(detail)).size === group.length
    const detail = [facts.type, facts.created, (space: SpaceFacts) => `#${space.id.slice(0, 8)}`].find(distinct) ?? ((space: SpaceFacts) => `#${space.id}`)
    for (const space of group) labels.set(space.id, facts.label(name, detail(space)))
  }
  return labels
}

/** The person's Spaces' distinct labels, for Agent Work's Space filter and Project choices. */
export function useSpaceLabels(): (spaceId: string) => string | undefined {
  const { spaces } = useSpace()
  const { t, locale } = useAppTranslation()
  const labels = useMemo(() => spaceLabels(spaces, {
    type: space => t(`space.${space.type}`, { defaultValue: space.type }),
    created: space => t('agent_work.space_created', { date: formatDate(space.created_at) }),
    label: (name, detail) => t('agent_work.space_label', { name, detail }),
  }), [spaces, t, locale]) // eslint-disable-line react-hooks/exhaustive-deps -- formatDate follows the locale
  return id => labels.get(id)
}
