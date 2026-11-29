import { describe, expect, it } from 'vitest'
import { mergeMessages } from '../ConversationSurface'
import { delegatedRunIds, messageRunIds, roomLiveRunAnchors } from '../roomTimeline'
import { decidableByViewer } from '../ActionPreviewCard'
import type { RoomMessage } from '../../../types/api'
import type { ChatActionPreview } from '../../../types/api'

/**
 * Which of a turn's cards this person is shown.
 *
 * Almost every proposal is decided by whoever has the role for it, so almost
 * every card is shown to everyone in the Room. One is not: an Agent's persona
 * is its owner's alone, by identity rather than by role (ADR 0003 §5). The
 * member who asked for the change cannot accept it, so they get no card — a
 * card whose buttons refuse is worse than nothing.
 */

const OWNER = 'owner-1'
const MEMBER = 'member-1'

function preview(overrides: Partial<ChatActionPreview> = {}): ChatActionPreview {
  return {
    action_id: 'memory.remember',
    status: 'proposed',
    proposal_id: 'proposal-1',
    proposal_type: 'memory_create',
    title: 'Remember this',
    ...overrides,
  }
}

describe('which cards a person is shown', () => {
  it('shows an ordinary card to everyone', () => {
    const cards = [preview()]
    expect(decidableByViewer(cards, MEMBER)).toEqual(cards)
    expect(decidableByViewer(cards, null)).toEqual(cards)
  })

  it('shows a card that names one decider to that person and to nobody else', () => {
    const cards = [preview({ decidable_by_user_id: OWNER, title: 'Change what I have become' })]
    expect(decidableByViewer(cards, OWNER)).toEqual(cards)
    // The member who asked for it, who cannot accept it.
    expect(decidableByViewer(cards, MEMBER)).toEqual([])
    // And an unauthenticated render, which is nobody.
    expect(decidableByViewer(cards, null)).toEqual([])
  })

  it('hides completed action records while keeping proposals and failed actions', () => {
    const proposed = preview({ proposal_id: 'proposal-2' })
    const completed = preview({ action_id: 'task.list', title: 'task.list', status: 'completed', proposal_id: null })
    const failed = preview({ action_id: 'task.create', title: 'task.create', status: 'failed', proposal_id: null })
    expect(decidableByViewer([completed, proposed, failed], MEMBER)).toEqual([proposed, failed])
  })

  it('leaves the rest of the turn cards alone', () => {
    const shared = preview({ proposal_id: 'proposal-2', title: 'Split this question' })
    const owned = preview({ proposal_id: 'proposal-3', decidable_by_user_id: OWNER })
    expect(decidableByViewer([shared, owned], MEMBER)).toEqual([shared])
    expect(decidableByViewer([shared, owned], OWNER)).toEqual([shared, owned])
  })

  it('keeps original and retry Runs attached to one Room message', () => {
    expect(messageRunIds({
      run_id: 'run-original',
      metadata_json: { run_ids: ['run-original', 'run-recipient'], retry_run_ids: ['run-retry'] },
    })).toEqual(['run-original', 'run-recipient', 'run-retry'])
  })

  it('drops superseded Runs from the visible controls while keeping their metadata', () => {
    expect(messageRunIds({
      metadata_json: {
        run_ids: ['run-original', 'run-recipient'],
        retry_run_ids: ['run-retry'],
        retry_superseded_run_ids: ['run-original', 'run-recipient'],
      },
    })).toEqual(['run-retry'])
  })
})

describe('a polled page merged into the held transcript', () => {
  const message = (id: string, extra: Partial<RoomMessage> = {}): RoomMessage => ({
    id,
    space_id: 'space-1',
    session_id: 'session-1',
    user_id: 'user-1',
    role: 'user',
    content: id,
    created_at: '2026-09-24T00:00:00.000Z',
    ...extra,
  }) as RoomMessage

  it('keeps older history and takes the server\'s revision of an overlapping message', () => {
    const merged = mergeMessages(
      [message('m-1'), message('m-2')],
      [message('m-2', { discussion_id: 'discussion-1' }), message('m-3')],
    )
    expect(merged.map(item => item.id)).toEqual(['m-1', 'm-2', 'm-3'])
    expect(merged[1]!.discussion_id).toBe('discussion-1')
  })

  it('places a backfilled reply before the shared page and drops the superseded failure', () => {
    const request = message('m-original-request')
    const failed = message('m-failed', { role: 'assistant', run_id: 'run-failed' })
    const historical = message('m-delegated', { role: 'assistant', run_id: 'run-child' })
    expect(mergeMessages([request, failed], [historical, request])).toEqual([historical, request])
  })

  it('starts a new window for a disjoint page so loading older can fill the gap', () => {
    const latest = [message('m-100'), message('m-101')]
    expect(mergeMessages([message('m-1')], latest)).toEqual(latest)
  })

  it('lists a delegated child Run as live but apart from the recipients', () => {
    const held = { run_id: null, metadata_json: { run_ids: ['run-recipient'], delegated_run_ids: ['run-child'] } }
    expect(messageRunIds(held)).toEqual(['run-recipient', 'run-child'])
    expect(delegatedRunIds(held)).toEqual(['run-child'])
  })

  it('places the continuing parent after its latest child reply, leaving unrelated work anchored', () => {
    const messages = [
      message('request', { metadata_json: { run_ids: ['parent', 'other'], delegated_run_ids: ['child-a', 'child-b'] } }),
      message('reply-a', { role: 'assistant', run_id: 'child-a' }),
      message('reply-b', { role: 'assistant', run_id: 'child-b' }),
      message('unrelated'),
    ]
    const runs = { parent: { parent_run_id: null }, other: { parent_run_id: null }, 'child-a': { parent_run_id: 'parent' }, 'child-b': { parent_run_id: 'parent' } }
    expect([...roomLiveRunAnchors(messages, runs)]).toEqual([['reply-b', ['parent']], ['request', ['other']]])
    // Once the parent answers, its reply owns the turn; no duplicate live row remains.
    expect([...roomLiveRunAnchors([...messages, message('final', { role: 'assistant', run_id: 'parent' })], runs)])
      .toEqual([['request', ['other']]])
  })

  it('keeps pending children visible and handles a cyclic parent chain without hanging', () => {
    const messages = [
      message('request', { metadata_json: { run_ids: ['parent'], delegated_run_ids: ['child-a', 'child-b'] } }),
      message('reply-a', { role: 'assistant', run_id: 'child-a' }),
    ]
    expect([...roomLiveRunAnchors(messages, {
      parent: { parent_run_id: 'child-a' }, 'child-a': { parent_run_id: 'parent' }, 'child-b': { parent_run_id: 'parent' },
    })]).toEqual([['reply-a', ['parent', 'child-b']]])
  })

  it('does not treat a serial recipient dependency as delegation', () => {
    expect([...roomLiveRunAnchors([
      message('request', { metadata_json: { run_ids: ['parent', 'recipient'] } }),
      message('reply', { role: 'assistant', run_id: 'recipient' }),
    ], { parent: { parent_run_id: null }, recipient: { parent_run_id: 'parent' } })])
      .toEqual([['request', ['parent']]])
  })
})
