import type { AgentWorkItem } from '@rainver/protocol'
import { useOptionalAgentWorkList, useShownPage } from './useAgentWorkList'

/** Rows a dashboard shows before pointing at the full list. */
const ROWS = 5
const RANK: Partial<Record<AgentWorkItem['group'], number>> = { needs_you: 0, working: 1, waiting: 2, recently_finished: 3 }

/**
 * The person's own current work, whole works only: what needs them first, then
 * what is moving. `null` items mean the status is not known (yet).
 */
export function useWorkSummary(spaceId?: string): {
  items: AgentWorkItem[] | null; needsYou: number; active: number; loading: boolean
  /** Work needing the person in each Space among the loaded rows; `null` while the status is not known. */
  needsYouBySpace: ReadonlyMap<string, number> | null
  /** How many of `needsYou` the loaded rows do not include, so no Space can be named for them. */
  needsYouUnlocated: number
  /** The last read failed, so the items are the last ones known; the store keeps trying. */
  stale: boolean
} {
  const query = spaceId ? { space_id: spaceId } : {}
  const { page: read, error } = useOptionalAgentWorkList(query)
  const page = useShownPage(read, query)
  const current = (page?.items ?? []).filter(item => RANK[item.group] !== undefined)
  const needsYouBySpace = new Map<string, number>()
  for (const item of current) if (item.group === 'needs_you') needsYouBySpace.set(item.space_id, (needsYouBySpace.get(item.space_id) ?? 0) + 1)
  const located = [...needsYouBySpace.values()].reduce((sum, count) => sum + count, 0)
  return {
    needsYouBySpace: page ? needsYouBySpace : null,
    needsYouUnlocated: Math.max(0, (page?.counts.needs_you ?? 0) - located),
    items: page ? [...current].sort((a, b) => RANK[a.group]! - RANK[b.group]!).slice(0, ROWS) : null,
    needsYou: page?.counts.needs_you ?? 0,
    active: (page?.counts.working ?? 0) + (page?.counts.waiting ?? 0),
    loading: !page && !error,
    stale: Boolean(page && error),
  }
}
