import { agentMentionRoute, type AgentMentionRoute } from '@rainver/protocol'

// What a Room draft holds and where it goes. Apart from the editor
// (RoomMessageComposer), so reading a conversation does not wait for it.

export type RoomRoutingMode = 'direct' | 'agent_coordination'

export interface RoomMessageComposerValue {
  text: string
  mentionIds: string[]
  /** Where the mentions send the message by default: an opening `@` addresses, any other refers. */
  mentionRoute: AgentMentionRoute
  /** The person's choice of route for this draft; it holds while the mentions (`mentionRoute.key`) stay the same. */
  routeChoice: RoomRoutingMode | null
}

/** Where a draft goes: the person's choice, else what its mentions say, else the manager. */
export interface RoomMessageRoute {
  routing_mode: RoomRoutingMode
  /** Direct sends only: who receives which part. Empty means the manager. */
  recipient_segments: RoomMessageRoutingSegment[]
  /** Coordination only: the Agents the manager is asked to arrange the work with. */
  coordination_target_agent_ids: string[]
}

export interface RoomMessageRoutingSegment {
  recipient_agent_ids: string[]
  content: string
}

export function emptyRoomMessageComposerValue(): RoomMessageComposerValue {
  return { text: '', mentionIds: [], mentionRoute: agentMentionRoute([]), routeChoice: null }
}

export function roomMessageRoute(value: RoomMessageComposerValue, managerAgentId?: string | null): RoomMessageRoute {
  const mode = value.routeChoice ?? value.mentionRoute.default_route ?? 'direct'
  return mode === 'agent_coordination'
    ? {
        routing_mode: mode,
        recipient_segments: [],
        coordination_target_agent_ids: value.mentionRoute.mentioned_agent_ids.filter(id => id !== managerAgentId),
      }
    : { routing_mode: 'direct', recipient_segments: value.mentionRoute.direct_segments, coordination_target_agent_ids: [] }
}

/** Who a draft reaches: the named Agents of a direct send, otherwise the manager. */
export function roomMessageRecipientIds(route: RoomMessageRoute, managerAgentId?: string | null): string[] {
  return route.recipient_segments.length > 0
    ? uniqueIds(route.recipient_segments.flatMap(segment => segment.recipient_agent_ids))
    : managerAgentId ? [managerAgentId] : []
}

export function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids.map(id => id.trim()).filter(Boolean))]
}
