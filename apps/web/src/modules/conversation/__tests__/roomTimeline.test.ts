// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { currentRoomActivity, delegatedChildren, roomLiveRunAnchors, roomTurnGroups, retryBatchRunIds, roomRetryBlock, cloneNumbers } from '../roomTimeline'
import type { RoomMessage, Run } from '../../../types/api'
const request = (id: string, roots: string[], children: string[] = []) => ({ id, role: 'user', metadata_json: { run_ids: roots, delegated_run_ids: children } }) as RoomMessage
const reply = (id: string, run_id: string) => ({ id, role: 'assistant', run_id }) as RoomMessage
const runs = { parent: { parent_run_id: null }, a: { parent_run_id: 'parent' }, b: { parent_run_id: 'parent' }, c: { parent_run_id: 'b' } }
describe('live delegation groups on the visible timeline', () => {
  it('places unfinished siblings and their parent after each new result without moving unrelated work', () => {
    const initial = [request('start', ['parent', 'other'], ['a', 'b'])]
    expect(roomLiveRunAnchors(initial, runs).get('start')).toEqual(['parent', 'other', 'a', 'b'])
    const messages = [...initial, reply('result-a', 'a'), request('interjection', ['separate'])]
    expect([...roomLiveRunAnchors(messages, runs)]).toEqual([
      ['result-a', ['parent', 'b']], ['start', ['other']], ['interjection', ['separate']],
    ])
    const completed = [...messages, reply('result-b', 'b'), reply('final', 'parent')]
    expect([...roomLiveRunAnchors(completed, runs)]).toEqual([['start', ['other']], ['interjection', ['separate']]])
    expect(completed.map(m => m.id)).toEqual(['start', 'result-a', 'interjection', 'result-b', 'final'])
  })
  it('uses explicit edges transitively for delegated work, regardless of which member replies', () => {
    const messages = [request('start', ['parent'], ['a', 'b', 'c']), reply('nested-result', 'c'), reply('parent-result', 'parent')]
    expect([...roomLiveRunAnchors(messages, runs)]).toEqual([['parent-result', ['a', 'b']]])
  })
  it('does not infer delegation from workspace scheduling or co-location on one request', () => {
    expect([...roomLiveRunAnchors([request('start', ['parent', 'a']), reply('a-result', 'a')], runs)])
      .toEqual([['start', ['parent']]])
  })
  it('leaves unknown relationships at their own anchor until Run data arrives', () => {
    const messages = [request('start', ['parent'], ['a', 'b']), reply('a-result', 'a')]
    expect([...roomLiveRunAnchors(messages, {})]).toEqual([['start', ['parent', 'b']]])
    expect([...roomLiveRunAnchors(messages, runs)]).toEqual([['a-result', ['parent', 'b']]])
  })
  it('includes children announced after an earlier result without using stale anchors', () => {
    const messages = [request('start', ['parent'], ['a']), reply('a-result', 'a'), request('next-wave', [], ['b'])]
    expect([...roomLiveRunAnchors(messages, runs)]).toEqual([['next-wave', ['parent', 'b']]])
  })
  it('places live Runs from older pages and hands each turn off to its reply', () => {
    const linked = {
      ...runs,
      a: { ...runs.a, delegation_id: 'del-a' },
      b: { ...runs.b, delegation_id: 'del-b' },
    }
    const messages = [reply('a-result', 'a'), reply('unrelated-result', 'other')]
    const active = ['parent', 'a', 'b', 'unanchored']
    expect([...roomLiveRunAnchors(messages, linked, active)]).toEqual([
      ['a-result', ['parent', 'b']], [null, ['unanchored']],
    ])
    expect([...roomLiveRunAnchors([...messages, reply('b-result', 'b')], linked, active)]).toEqual([
      ['b-result', ['parent']], [null, ['unanchored']],
    ])
  })
  it('keeps separate delegation groups independent', () => {
    const messages = [request('one', ['parent'], ['a']), request('two', ['second'], ['d']), reply('a-result', 'a')]
    expect([...roomLiveRunAnchors(messages, { ...runs, d: { parent_run_id: 'second' } })])
      .toEqual([['a-result', ['parent']], ['two', ['second', 'd']]])
  })
  it('only treats an assistant message as the reply of its producing Run', () => {
    const announcement = { ...reply('parent-reply', 'parent'), metadata_json: { delegated_run_ids: ['a', 'b'] } } as RoomMessage
    expect([...roomLiveRunAnchors([request('start', ['parent']), announcement], runs)])
      .toEqual([['parent-reply', ['a', 'b']]])
  })
})

describe('turn groups for one workspace summary per request', () => {
  it('anchors a request and its explicit delegations under the main Agent final reply, never a child result', () => {
    const messages = [request('start', ['parent'], ['a', 'b', 'c']), reply('a-result', 'a'), reply('progress', 'parent'), reply('c-result', 'c'), reply('final', 'parent')]
    expect(roomTurnGroups(messages, runs)).toEqual([{ anchorMessageId: 'final', runIds: ['parent', 'a', 'b', 'c'] }])
  })
  it('keeps serially queued turns apart: parent_run_id without an explicit delegation is not a group', () => {
    const serial = { first: { parent_run_id: null }, second: { parent_run_id: 'first' } }
    const messages = [request('one', ['first']), reply('first-reply', 'first'), request('two', ['second']), reply('second-reply', 'second')]
    expect(roomTurnGroups(messages, serial)).toEqual([
      { anchorMessageId: 'first-reply', runIds: ['first'] },
      { anchorMessageId: 'second-reply', runIds: ['second'] },
    ])
  })
  it('falls back to the latest touched message when the turn wrote no reply, and keeps fan-out recipients together', () => {
    const messages = [request('ask', ['x', 'y']), reply('y-reply', 'y'), request('later', ['z'])]
    expect(roomTurnGroups(messages, {})).toEqual([
      { anchorMessageId: 'y-reply', runIds: ['x', 'y'] },
      { anchorMessageId: 'later', runIds: ['z'] },
    ])
    expect(roomTurnGroups([request('failed', ['f'])], {})).toEqual([{ anchorMessageId: 'failed', runIds: ['f'] }])
  })
})

describe('explicit delegation recorded by the server', () => {
  it('groups a child reply with the parent final reply when the announcing message is on an earlier page', () => {
    const loaded = { parent: { parent_run_id: null }, child: { parent_run_id: 'parent', delegation_id: 'd1' } }
    // Only the child's reply and the parent's final reply are on this page.
    const messages = [reply('child-result', 'child'), reply('final', 'parent')]
    expect(roomTurnGroups(messages, loaded)).toEqual([{ anchorMessageId: 'final', runIds: ['child', 'parent'] }])
    expect([...roomLiveRunAnchors(messages, loaded)]).toEqual([])
  })
  it('still keeps a serially queued Run apart: parent_run_id without a delegation record', () => {
    const serial = { first: { parent_run_id: null }, second: { parent_run_id: 'first', delegation_id: null } }
    expect(roomTurnGroups([reply('first-reply', 'first'), reply('second-reply', 'second')], serial)).toEqual([
      { anchorMessageId: 'first-reply', runIds: ['first'] },
      { anchorMessageId: 'second-reply', runIds: ['second'] },
    ])
  })
  it('gives no turn to a Run the viewer was refused, while the message that names it stays', () => {
    const messages = [
      { id: 'ask', session_id: 's', role: 'user', content: 'Do it', metadata_json: { run_ids: ['kept', 'withheld'] }, created_at: '2026-01-01T00:00:00Z' },
    ] as never
    expect([...roomLiveRunAnchors(messages, {}, ['withheld', 'live'], new Set(['withheld']))])
      .toEqual([['ask', ['kept']], [null, ['live']]])
  })
})

describe('current Room activity', () => {
  it('keeps the latest request and its newest status per Agent even after an older reply arrives', () => {
    const messages = [
      request('first', ['old']),
      request('second', ['current'], ['first-review', 'latest-review']),
      reply('late-old-reply', 'old'),
      request('not-dispatched', []),
    ]
    const run = (id: string, agent_id: string, minute: string, parent_run_id: string | null = null) =>
      ({ id, agent_id, created_at: `2026-11-26T10:${minute}:00Z`, parent_run_id, delegation_id: parent_run_id && id }) as Run
    const loaded = {
      old: run('old', 'assistant', '00'),
      current: run('current', 'assistant', '01'),
      'first-review': run('first-review', 'reviewer', '02', 'current'),
      'latest-review': run('latest-review', 'reviewer', '03', 'current'),
      nested: run('nested', 'specialist', '04', 'latest-review'),
    }
    expect(currentRoomActivity(messages, roomTurnGroups(messages, loaded), loaded, delegatedChildren(messages, loaded)).map(run => run.id))
      .toEqual(['nested', 'latest-review', 'current'])
  })

  it('keeps concurrent live runs for the same Agent and unanchored live runs visible', () => {
    const liveRun = (id: string, agent_id: string, minute: string, status: Run['status'], parent_run_id: string | null = null) =>
      ({ id, agent_id, status, created_at: `2026-11-26T10:${minute}:00Z`, parent_run_id, delegation_id: parent_run_id && id }) as Run
    const messages = [request('ask', ['coord'], ['rev-0', 'rev-1', 'rev-2'])]
    const loaded: Record<string, Run> = {
      coord: liveRun('coord', 'assistant', '01', 'waiting_for_dependency'),
      'rev-0': liveRun('rev-0', 'reviewer', '01', 'succeeded', 'coord'),
      'rev-1': liveRun('rev-1', 'reviewer', '02', 'running', 'coord'),
      'rev-2': liveRun('rev-2', 'reviewer', '03', 'running', 'coord'),
    }
    expect(currentRoomActivity(messages, roomTurnGroups(messages, loaded), loaded, delegatedChildren(messages, loaded)).map(r => r.id))
      .toEqual(['rev-2', 'rev-1', 'coord'])

    // Stopping the newer run for the same Agent must keep the still-running sibling visible
    // without reviving either the newly cancelled run or an earlier terminal run.
    loaded['rev-2'] = { ...loaded['rev-2'], status: 'cancelled' }
    expect(currentRoomActivity(messages, roomTurnGroups(messages, loaded), loaded, delegatedChildren(messages, loaded)).map(r => r.id))
      .toEqual(['rev-1', 'coord'])

    // Ending the parent coordinator still keeps its active delegated child visible.
    loaded.coord = { ...loaded.coord, status: 'cancelled' }
    expect(currentRoomActivity(messages, roomTurnGroups(messages, loaded), loaded, delegatedChildren(messages, loaded)).map(r => r.id))
      .toEqual(['rev-1', 'coord'])

    // Earlier turns and retry-superseded waits must not be revived even if still marked waiting.
    const twoTurnMessages = [
      request('first', ['old-wait']),
      {
        id: 'second',
        role: 'user',
        metadata_json: {
          run_ids: ['superseded-wait'],
          retry_run_ids: ['current'],
          retry_superseded_run_ids: ['superseded-wait'],
          delegated_run_ids: ['old-child'],
        },
      } as RoomMessage,
    ]
    const twoTurnRuns: Record<string, Run> = {
      'old-wait': liveRun('old-wait', 'assistant', '00', 'waiting_for_dependency'),
      'superseded-wait': liveRun('superseded-wait', 'assistant', '01', 'waiting_for_dependency'),
      'old-child': liveRun('old-child', 'reviewer', '02', 'succeeded', 'superseded-wait'),
      current: liveRun('current', 'assistant', '03', 'succeeded'),
    }
    expect(currentRoomActivity(
      twoTurnMessages,
      roomTurnGroups(twoTurnMessages, twoTurnRuns),
      twoTurnRuns,
      delegatedChildren(twoTurnMessages, twoTurnRuns),
    ).map(r => r.id)).toEqual(['current', 'old-child'])

    // Unanchored live runs discovered from active_run_ids stay together instead of collapsing to one.
    const unanchored = {
      a: liveRun('a', 'claude', '01', 'running'),
      b: liveRun('b', 'codex', '02', 'running'),
    }
    expect(currentRoomActivity([], [], unanchored, new Set()).map(r => r.id)).toEqual(['b', 'a'])

    // When the newest unanchored root has settled, an older unanchored wait is not revived,
    // while a still-live delegated child of that settled root stays visible.
    const settledUnanchored = {
      'old-wait': liveRun('old-wait', 'assistant', '00', 'waiting_for_dependency'),
      current: liveRun('current', 'assistant', '01', 'cancelled'),
      child: liveRun('child', 'reviewer', '02', 'running', 'current'),
    }
    expect(currentRoomActivity([], [], settledUnanchored, delegatedChildren([], settledUnanchored)).map(r => r.id))
      .toEqual(['child', 'current'])
  })
})

describe('a Room retry is judged for the whole message', () => {
  it('batches the current recipients, without replaced or delegated Runs', () => {
    const message = { id: 'ask', role: 'user', metadata_json: {
      run_ids: ['a1', 'b1'], retry_run_ids: ['a2', 'b2'], retry_superseded_run_ids: ['a1', 'b1'], delegated_run_ids: ['child'],
    } } as RoomMessage
    expect(retryBatchRunIds(message)).toEqual(['a2', 'b2'])
  })

  it('offers Retry only when every other recipient is seen failed', () => {
    const batch = ['a', 'b']
    expect(roomRetryBlock('a', batch, { a: { status: 'failed' }, b: { status: 'failed' } })).toBeUndefined()
    expect(roomRetryBlock('a', batch, { a: { status: 'failed' }, b: { status: 'degraded' } })).toBe('completed')
    expect(roomRetryBlock('a', batch, { a: { status: 'failed' }, b: { status: 'succeeded' } })).toBe('completed')
    expect(roomRetryBlock('a', batch, { a: { status: 'failed' }, b: { status: 'running' } })).toBe('unsettled')
    expect(roomRetryBlock('a', batch, { a: { status: 'failed' } })).toBe('unsettled')
    expect(roomRetryBlock('a', undefined, { a: { status: 'failed' } })).toBe('unsettled')
  })
})

describe('cloneNumbers', () => {
  it("numbers one turn's own clones in the order they were started, and nothing else", () => {
    const run = (id: string, minute: number, extra: Partial<Run> = {}) => ({ id, agent_id: 'claude', instructed_by_agent_id: 'claude', delegation_id: `d-${id}`,
      parent_run_id: 'turn', status: 'running', created_at: `2026-12-24T00:0${minute}:00.000Z`, ...extra }) as Run
    const runs = Object.fromEntries([run('later', 3), run('first', 1), run('codex', 2, { agent_id: 'codex' }), run('other-turn', 1, { parent_run_id: 'next' }),
      run('turn', 0, { delegation_id: null, parent_run_id: null, instructed_by_agent_id: null })].map(item => [item.id, item]))
    expect(Object.fromEntries(cloneNumbers(runs))).toEqual({ first: 1, later: 2, 'other-turn': 1 })
  })
})
