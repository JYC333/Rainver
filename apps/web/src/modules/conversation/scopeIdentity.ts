import type { RequestOptions } from '../../api/client'

export type PanelScope = RequestOptions & { actionUserId?: string; actionRole?: string }

/**
 * Whose access a panel reads and acts with: the Space, the person, and their role there. What was read, asked for or
 * commanded under one identity belongs to it alone; a change of any part ends it, whatever else stays on the screen.
 */
export function scopeIdentity({ spaceId, actionUserId, actionRole }: PanelScope): string {
  return JSON.stringify([spaceId, actionUserId, actionRole])
}
