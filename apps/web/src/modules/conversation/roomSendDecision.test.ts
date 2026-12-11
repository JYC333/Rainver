import { describe, expect, it } from 'vitest'
import type { RoomMessageRoute } from '../agent_groups/RoomMessageComposer'
import { roomSendDecision } from './roomSendDecision'

const none: RoomMessageRoute = { routing_mode: 'direct', recipient_segments: [], coordination_target_agent_ids: [] }
const addressing = (...agentIds: string[]): RoomMessageRoute => ({
  routing_mode: 'direct', recipient_segments: [{ recipient_agent_ids: agentIds, content: '@x do it' }], coordination_target_agent_ids: [],
})
const coordinating = (...agentIds: string[]): RoomMessageRoute => ({
  routing_mode: 'agent_coordination', recipient_segments: [], coordination_target_agent_ids: agentIds,
})
const reviewer = { agentId: 'reviewer', participant: true }

describe('roomSendDecision', () => {
  it('sends a draft that names nobody to the chosen Agent, with the appended text, or holds it while that Agent is not a participant', () => {
    const decision = roomSendDecision({ route: none, text: 'Check this', appendedText: 'pasted', managerAgentId: 'manager', preset: reviewer })
    expect(decision).toMatchObject({ preset: 'addressed', held: false, discussionId: null, routing_mode: 'direct',
      segments: [{ recipient_agent_ids: ['reviewer'], content: 'Check this\n\npasted' }], recipientAgentIds: ['reviewer'] })
    expect(roomSendDecision({ route: none, text: 'Check this', managerAgentId: 'manager', preset: { ...reviewer, participant: false } }))
      .toMatchObject({ preset: 'held', held: true, segments: [], recipientAgentIds: ['manager'] })
    // An Agent the draft names is not held for the chosen one's absence.
    expect(roomSendDecision({ route: addressing('manager'), text: '', managerAgentId: 'manager', preset: { ...reviewer, participant: false } }))
      .toMatchObject({ preset: 'bypassed', held: false, recipientAgentIds: ['manager'] })
  })

  it('dispatches a joined message as it is addressed, as the server does with discussion_id, never to the chosen Agent by default', () => {
    const joined = (route: RoomMessageRoute, preset = reviewer) =>
      roomSendDecision({ route, text: 'x', managerAgentId: 'manager', preset, joinDiscussionId: 'disc-1' })
    // Naming nobody: the manager, not the chosen Agent, and never held for it.
    expect(joined(none, { ...reviewer, participant: false }))
      .toMatchObject({ discussionId: 'disc-1', preset: 'bypassed', named: false, held: false, segments: [], recipientAgentIds: ['manager'] })
    // An opening address naming the chosen Agent sends it there directly, in the discussion.
    expect(joined(addressing('reviewer'))).toMatchObject({ discussionId: 'disc-1', preset: 'addressed', named: true,
      segments: [{ recipient_agent_ids: ['reviewer'], content: '@x do it' }], recipientAgentIds: ['reviewer'] })
    expect(joined(addressing('manager'))).toMatchObject({ preset: 'bypassed', named: true, recipientAgentIds: ['manager'] })
    expect(joined(coordinating('reviewer'))).toMatchObject({ preset: 'coordination', named: false, segments: [], recipientAgentIds: ['manager'] })
  })

  it('says a mention inside a sentence goes to the manager first, unless the chosen Agent is the manager', () => {
    expect(roomSendDecision({ route: coordinating('reviewer'), text: 'ask @reviewer', managerAgentId: 'manager', preset: reviewer }))
      .toMatchObject({ preset: 'coordination', routing_mode: 'agent_coordination', segments: [], recipientAgentIds: ['manager'],
        coordination_target_agent_ids: ['reviewer'] })
    expect(roomSendDecision({ route: coordinating('reviewer'), text: 'ask @reviewer', managerAgentId: 'manager', preset: { agentId: 'manager', participant: true } }))
      .toMatchObject({ preset: 'addressed', recipientAgentIds: ['manager'] })
  })

  it('keeps the chosen Agent when the draft addresses it, alone or with others', () => {
    expect(roomSendDecision({ route: addressing('reviewer'), text: '', preset: reviewer })).toMatchObject({ preset: 'addressed', addressedAgentIds: ['reviewer'] })
    expect(roomSendDecision({ route: addressing('manager', 'reviewer'), text: '', preset: reviewer }))
      .toMatchObject({ preset: 'addressed', addressedAgentIds: ['manager', 'reviewer'] })
    expect(roomSendDecision({ route: addressing('manager'), text: '', preset: reviewer })).toMatchObject({ preset: 'bypassed' })
  })

  it('routes as before without a chosen Agent', () => {
    expect(roomSendDecision({ route: none, text: 'hi', managerAgentId: 'manager' }))
      .toMatchObject({ preset: null, segments: [], addressedAgentIds: ['manager'], recipientAgentIds: ['manager'] })
    // An empty segment is dropped from the send, which then goes to the manager.
    const empty: RoomMessageRoute = { ...addressing('reviewer'), recipient_segments: [{ recipient_agent_ids: ['reviewer'], content: ' ' }] }
    expect(roomSendDecision({ route: empty, text: '', managerAgentId: 'manager' }))
      .toMatchObject({ segments: [], addressedAgentIds: ['reviewer'], recipientAgentIds: ['manager'] })
    expect(roomSendDecision({ route: empty, text: '', managerAgentId: 'manager', hasInput: true }))
      .toMatchObject({ segments: [{ recipient_agent_ids: ['reviewer'], content: '' }], recipientAgentIds: ['reviewer'] })
  })
})
