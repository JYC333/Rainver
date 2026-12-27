import { useEffect, useMemo, useState } from 'react'
import { spacesApi } from '../api/client'
import type { SpaceWithMembership } from '../types/api'
import { readSpaces } from './spaceSearch'

/**
 * The person's Spaces whose Context Health they may open: their own to
 * administer, and those whose settings let members review or scan. Each Space
 * answers for itself; one that cannot is not offered.
 */
export function useContextOpsSpaces(spaces: readonly SpaceWithMembership[], enabled = true): readonly SpaceWithMembership[] {
  const administers = (space: SpaceWithMembership) => space.role === 'owner' || space.role === 'admin'
  const asked = enabled ? spaces.filter(space => !administers(space)).map(space => space.id).join(',') : ''
  const [open, setOpen] = useState<{ asked: string; ids: readonly string[] }>({ asked: '', ids: [] })
  useEffect(() => {
    if (!asked) return
    let current = true
    readSpaces(asked.split(','), id => spacesApi.getRetrievalSettings(id)).then(({ reads }) => {
      if (current) setOpen({ asked, ids: reads.filter(({ value }) => value.context_ops_review_mode === 'members' || value.context_ops_scan_mode === 'members').map(read => read.space_id) })
    }).catch(() => { if (current) setOpen({ asked, ids: [] }) })
    return () => { current = false }
  }, [asked])
  return useMemo(() => enabled ? spaces.filter(space => administers(space) || (open.asked === asked && open.ids.includes(space.id))) : [], [spaces, enabled, open, asked])
}
