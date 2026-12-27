import { nextOrder } from './localActivity'

/**
 * Since when an answer may speak of each Space ("Leaving a Space" in
 * `.agent/modules/agent-attention.md`). The server decides access anew for
 * every answer. This keeps what was read, or asked for, before the person was
 * found to be out of a Space from speaking of it again, also once they are back.
 */
export class SpaceAccess {
  /** When they were last found to be out of it (`nextOrder`). */
  private readonly lostAt = new Map<string, number>()
  /** The Spaces they are out of now, by the membership list. */
  private readonly out = new Set<string>()
  /** When they last left one: older numbers may count its works without naming them. */
  lastLeft = 0

  /** Refused there: only an answer made from now on may speak of it. */
  lose(spaceId: string) { this.lostAt.set(spaceId, nextOrder()) }
  /** Left: nothing speaks of it, or asks after it, before `enter`. */
  leave(spaceId: string) { this.out.add(spaceId); this.lose(spaceId); this.lastLeft = nextOrder() }
  enter(spaceId: string) { this.out.delete(spaceId) }
  isOut(spaceId: string | undefined) { return spaceId !== undefined && this.out.has(spaceId) }
  /** Whether an answer as new as `order` may speak of this Space. */
  admits(spaceId: string, order: number) { return !this.out.has(spaceId) && order >= (this.lostAt.get(spaceId) ?? 0) }
  clear() { this.lostAt.clear(); this.out.clear(); this.lastLeft = 0 }
}
