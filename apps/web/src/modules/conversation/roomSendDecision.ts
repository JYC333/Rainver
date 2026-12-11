import type { RoomMessageRoute, RoomMessageRoutingSegment } from '../agent_groups/RoomMessageComposer'
import { withPastedText } from './ConversationDraftEditor'

/**
 * Where one Room message goes, decided once from the draft's route, the
 * recipient chosen before it was written and the discussion choice. The send
 * builds its request from this, and the composer's recipient line describes
 * this same decision, so what the line says is what the send does.
 */
export interface RoomSendDecision {
  /** The active discussion the person chose to join; the message is still dispatched as it is addressed, then joins it. */
  discussionId: string | null
  routing_mode: RoomMessageRoute['routing_mode']
  /** Direct sends: the segments, with the appended text on the last one; empty segments dropped. */
  segments: RoomMessageRoutingSegment[]
  coordination_target_agent_ids: string[]
  /** Who is asked as the draft stands: the segments' Agents, otherwise the manager. */
  addressedAgentIds: string[]
  /** The draft names its Agents by an opening address, rather than the chosen one or the manager taking it. */
  named: boolean
  /** Who the send runs: as `addressedAgentIds`, after empty segments are dropped. */
  recipientAgentIds: string[]
  /** The chosen recipient would take the message but is not a participant: the send is held. */
  held: boolean
  /**
   * What happens to the chosen recipient, for the line that says so; null
   * without one. `addressed`: the message reaches it (alone or with others it
   * names). `bypassed`: it goes to the Agents it names (or, naming nobody,
   * the manager) instead. `coordination`: the manager arranges it first.
   * `held`: as above. A joined discussion does not change who receives the
   * message — the server dispatches it as it is addressed and then makes it
   * part of the discussion — so the line says `discussionId` beside this.
   */
  preset: null | 'addressed' | 'bypassed' | 'coordination' | 'held'
}

export function roomSendDecision(input: {
  route: RoomMessageRoute
  /** The composer text a preset recipient's single segment carries. */
  text: string
  /** Pasted text or a voice transcript, appended to the last segment. */
  appendedText?: string
  /** Attachments or a current file: a segment without text still carries them. */
  hasInput?: boolean
  managerAgentId?: string | null
  /** The recipient chosen before the message was written, and whether it takes part. */
  preset?: { agentId: string; participant: boolean } | null
  /** The active discussion the person chose to join, or null. */
  joinDiscussionId?: string | null
}): RoomSendDecision {
  const { route, managerAgentId, preset } = input
  const discussionId = input.joinDiscussionId ?? null
  const coordination = route.routing_mode === 'agent_coordination'
  // A preset is a direct message to its Agent only while the draft names nobody and joins no
  // discussion. A joined message goes where it is addressed — the Agents an opening address
  // names, the manager otherwise — exactly as the server dispatches `discussion_id` with it.
  const presetTakes = !!preset && !discussionId && !coordination && route.recipient_segments.length === 0
  const held = presetTakes && !preset.participant
  const raw = presetTakes && preset.participant
    ? [{ recipient_agent_ids: [preset.agentId], content: input.text }]
    : coordination ? [] : route.recipient_segments
  const manager = managerAgentId ? [managerAgentId] : []
  const appended = input.appendedText ?? ''
  const segments = raw
    .map((segment, index, all) => ({
      recipient_agent_ids: uniqueIds(segment.recipient_agent_ids),
      content: withPastedText(segment.content, index === all.length - 1 ? appended : ''),
    }))
    .filter(segment => segment.recipient_agent_ids.length > 0 && (segment.content || input.hasInput))
  const addressedAgentIds = raw.length > 0 ? uniqueIds(raw.flatMap(segment => segment.recipient_agent_ids)) : manager
  const recipientAgentIds = segments.length > 0 ? uniqueIds(segments.flatMap(segment => segment.recipient_agent_ids)) : manager
  return {
    discussionId,
    routing_mode: route.routing_mode,
    segments,
    coordination_target_agent_ids: coordination ? route.coordination_target_agent_ids : [],
    addressedAgentIds,
    named: !coordination && route.recipient_segments.length > 0,
    recipientAgentIds,
    held,
    preset: !preset ? null
      : held ? 'held'
      : addressedAgentIds.includes(preset.agentId) ? 'addressed'
      : coordination ? 'coordination'
      : 'bypassed',
  }
}

function uniqueIds(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))]
}
