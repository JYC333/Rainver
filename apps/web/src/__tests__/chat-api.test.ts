// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { agentsApi, followTurn, setSpaceContext, streamTurnParts } from '../api/client'
import { isCommandOutcomeUnknown } from '../api/conversation'
import { ApiRequestError } from '../api/transport'
import type { RunTurn, TurnStreamFrame } from '../types/api'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/**
 * The frames a stream sends, typed as the contract types them.
 *
 * Do not type this `unknown`. A fixture could omit `blocked_on` while the
 * schema requires it, and the tests would still compile. The turn and the
 * frame both carry the field.
 */
function sse(frames: Array<{ event: string; data: TurnStreamFrame }>): Response {
  return new Response(
    `${frames.map(frame => `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n`).join('\n')}\n`,
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )
}

/**
 * A stream that delivers its frames and then breaks before the server's close
 * arrives: the body errors on the read after them, as a dropped connection does.
 */
function sseThenBreak(frames: Array<{ event: string; data: TurnStreamFrame }>): Response {
  let sent = false
  return new Response(new ReadableStream({
    pull(controller) {
      if (sent) { controller.error(new TypeError('network error')); return }
      sent = true
      controller.enqueue(new TextEncoder().encode(frames.map(frame => `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`).join('')))
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

describe('agentsApi.chat', () => {
  beforeEach(() => {
    setSpaceContext('space-default')
  })

  it('queues one Run, follows its turn, and reads the durable assistant message', async () => {
    const turns: RunTurn[] = []
    const accepted = vi.fn()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'succeeded', data: {
        space_id: 'space-1',
        schema_version: 'chat_turn_accepted.v1',
        session_id: 'session-1',
        run_id: 'run-1',
        user_message_id: 'message-user-1',
        status: 'queued',
        event_stream_url: '/api/v1/runs/run-1/turn/stream',
        backend: {
          runtime_profile_id: 'runtime-profile-1',
          runtime_key: 'opencode',
        },
      } }, 202))
      .mockResolvedValueOnce(sse([
        {
          event: 'turn.snapshot',
          data: {
            type: 'turn.snapshot',
            turn: {
              schema_version: 'run_turn.v1',
              run_id: 'run-1',
              state: 'working',
              source: 'run_events',
              parts: [{
                type: 'tool_call', index: 0, call_id: 'c1', name: 'search',
                kind: null, status: 'running', input: null, output: null,
              }],
              blocked_on: null,
              cursor: 0,
              updated_at: null,
            },
          },
        },
        // The tool finishing lands on the part that started it, not beside it.
        {
          event: 'turn.part_updated',
          data: {
            type: 'turn.part_updated', run_id: 'run-1', cursor: 1,
            part: {
              type: 'tool_call', index: 0, call_id: 'c1', name: 'search',
              kind: null, status: 'succeeded', input: null, output: null,
            },
          },
        },
        {
          event: 'turn.part_appended',
          data: {
            type: 'turn.part_appended', run_id: 'run-1', cursor: 1,
            part: { type: 'text', index: 1, text: 'Live reply' },
          },
        },
        { event: 'turn.model_changed', data: { type: 'turn.model_changed', run_id: 'run-1', model_selection: { requested: 'ops', reported: 'canonical-ops', status: 'reported' } } },
        { event: 'turn.state_changed', data: { type: 'turn.state_changed', run_id: 'run-1', state: 'done', blocked_on: null,
          outputs: [{ ref: 'a'.repeat(32), state: 'delivered', files: ['chart.png'] }] } },
      ]))
      .mockResolvedValueOnce(jsonResponse([{
        id: 'message-assistant-1',
        session_id: 'session-1',
        space_id: 'space-1',
        user_id: 'user-1',
        role: 'assistant',
        content: 'Durable reply.',
        metadata_json: { artifact_refs: ['artifact-1'], output_ref: 'a'.repeat(32) },
        parent_message_id: 'message-user-1',
        run_id: 'run-1',
        created_at: '2026-07-26T10:00:02.000Z',
      }]))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await expect(agentsApi.chat(
      'agent-1',
      { message: 'Hello' },
      { spaceId: 'space-1', onAccepted: accepted, onTurn: turn => { turns.push(turn) } },
    )).resolves.toMatchObject({
      schema_version: 'chat_turn_completion.v1',
      session_id: 'session-1',
      run_id: 'run-1',
      ok: true,
      // The stream is what the person watched; the message is what the
      // conversation keeps, and it is the reply.
      reply: 'Durable reply.',
      assistant_message: { id: 'message-assistant-1', artifact_refs: ['artifact-1'], output_ref: 'a'.repeat(32) },
    })

    // One keyed core command; the turn stream and messages are reads.
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/actions/agent.chat.send')
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ message: 'Hello', agent_id: 'agent-1' })
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get('Idempotency-Key')).toEqual(expect.any(String))
    expect(fetchMock.mock.calls[1][0]).toBe('/api/v1/runs/run-1/turn/stream')
    expect(fetchMock.mock.calls[2][0]).toBe('/api/v1/sessions/session-1/messages?reply_to_run=run-1')
    expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ run_id: 'run-1' }))

    // Each frame hands the caller the whole turn as it now stands.
    expect(turns.map(turn => turn.parts.map(part => part.type))).toEqual([
      ['tool_call'],
      ['tool_call'],
      ['tool_call', 'text'],
      ['tool_call', 'text'],
      ['tool_call', 'text'],
    ])
    expect(turns[turns.length - 1]).toMatchObject({ state: 'done', model_selection: { requested: 'ops', reported: 'canonical-ops', status: 'reported' },
      // What the launch delivered arrives with the state, so its links become openable.
      outputs: [{ ref: 'a'.repeat(32), state: 'delivered', files: ['chart.png'] }] })
    expect(turns[1]!.parts[0]).toMatchObject({ status: 'succeeded' })
  })

  it('shows live prose once, not twice, when the persisted reply lands', async () => {
    const turns: RunTurn[] = []
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'succeeded', data: {
        space_id: 'space-1',
        schema_version: 'chat_turn_accepted.v1',
        session_id: 'session-3',
        run_id: 'run-3',
        user_message_id: 'message-user-3',
        status: 'queued',
        event_stream_url: '/api/v1/runs/run-3/turn/stream',
        backend: { runtime_profile_id: 'p', runtime_key: 'opencode' },
      } }, 202))
      .mockResolvedValueOnce(sse([
        {
          event: 'turn.snapshot',
          data: {
            type: 'turn.snapshot',
            turn: {
              schema_version: 'run_turn.v1', run_id: 'run-3', state: 'working',
              source: 'run_events', parts: [], blocked_on: null, cursor: 0, updated_at: null,
            },
          },
        },
        // Live prose: it has no place in the projection, so it is marked and
        // kept beside it.
        {
          event: 'turn.part_updated',
          data: {
            type: 'turn.part_updated', run_id: 'run-3', cursor: 0,
            part: { type: 'text', index: Number.MAX_SAFE_INTEGER, text: 'Live reply.', streamed: true },
          },
        },
        // The persisted reply arrives as a projected part...
        {
          event: 'turn.part_appended',
          data: {
            type: 'turn.part_appended', run_id: 'run-3', cursor: 1,
            part: { type: 'text', index: 0, text: 'Live reply.' },
          },
        },
        // ...and the server retracts the live copy, which is now a duplicate.
        {
          event: 'turn.part_updated',
          data: {
            type: 'turn.part_updated', run_id: 'run-3', cursor: 1,
            part: { type: 'text', index: Number.MAX_SAFE_INTEGER, text: '', streamed: true },
          },
        },
        { event: 'turn.state_changed', data: { type: 'turn.state_changed', run_id: 'run-3', state: 'done', blocked_on: null } },
      ]))
      .mockResolvedValueOnce(jsonResponse([{
        id: 'message-assistant-3', session_id: 'session-3', space_id: 'space-1', user_id: 'user-1',
        role: 'assistant', content: 'Live reply.', metadata_json: null,
        parent_message_id: 'message-user-3', run_id: 'run-3', created_at: '2026-07-26T10:00:02.000Z',
      }]))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await agentsApi.chat('agent-1', { message: 'Hello' },
      { spaceId: 'space-1', onTurn: turn => { turns.push(turn) } })

    // Every consumer joins all text parts, so a surviving live copy would
    // read the reply out twice.
    for (const turn of turns) {
      const prose = turn.parts.filter(part => part.type === 'text').map(part => part.text).join('')
      expect(prose).not.toBe('Live reply.Live reply.')
    }
    const final = turns[turns.length - 1]!
    expect(final.parts.filter(part => part.type === 'text')).toHaveLength(1)
  })

  it('carries what a turn is waiting for, not just that it is waiting', async () => {
    const turns: RunTurn[] = []
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'succeeded', data: {
        space_id: 'space-1',
        schema_version: 'chat_turn_accepted.v1',
        session_id: 'session-4',
        run_id: 'run-4',
        user_message_id: 'message-user-4',
        status: 'queued',
        event_stream_url: '/api/v1/runs/run-4/turn/stream',
        backend: { runtime_profile_id: 'p', runtime_key: 'opencode' },
      } }, 202))
      .mockResolvedValueOnce(sse([
        {
          event: 'turn.snapshot',
          data: {
            type: 'turn.snapshot',
            turn: {
              schema_version: 'run_turn.v1', run_id: 'run-4', state: 'working',
              source: 'run_events', parts: [], blocked_on: null, cursor: 0, updated_at: null,
            },
          },
        },
        // A Run is streamed from queued, so it blocks *during* the stream —
        // this frame, not the snapshot, is where the reader learns of it. A
        // state without its reason would render "waiting for a decision" and
        // link to the wrong place for an approval the person could grant.
        {
          event: 'turn.state_changed',
          data: {
            type: 'turn.state_changed', run_id: 'run-4',
            state: 'blocked', blocked_on: 'authorization',
          },
        },
      ]))
      // A blocked turn is not over: a connection that ends while it waits is
      // reopened, and the turn is followed on to its reply.
      .mockResolvedValueOnce(sse([{
        event: 'turn.snapshot',
        data: {
          type: 'turn.snapshot',
          turn: {
            schema_version: 'run_turn.v1', run_id: 'run-4', state: 'done',
            source: 'run_events', parts: [], blocked_on: null, cursor: 1, updated_at: null,
          },
        },
      }]))
      .mockResolvedValueOnce(jsonResponse([{
        id: 'message-assistant-4', session_id: 'session-4', space_id: 'space-1', user_id: 'user-1',
        role: 'assistant', content: 'Approved and done.', metadata_json: null,
        parent_message_id: 'message-user-4', run_id: 'run-4', created_at: '2026-07-26T10:00:02.000Z',
      }]))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    vi.useFakeTimers()
    try {
      const result = agentsApi.chat('agent-1', { message: 'Hello' },
        { spaceId: 'space-1', onTurn: turn => { turns.push(turn) } })
      await vi.advanceTimersByTimeAsync(10_000)
      await expect(result).resolves.toMatchObject({ ok: true, reply: 'Approved and done.' })
    } finally {
      vi.useRealTimers()
    }

    const blocked = turns.find(turn => turn.state === 'blocked')!
    expect(blocked.blocked_on).toBe('authorization')
  })

  it.each([false, true])('keeps the failure diagnostic and reads the saved reply for verification failure (%s)', async verificationFailed => {
    const errorCode = verificationFailed ? 'verification_failed' : 'provider_unavailable'
    const outputRef = 'b'.repeat(32)
    const content = '[Report](/__run_output__/report.txt)\n\nRun verification did not pass.'
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'succeeded', data: {
        space_id: 'space-1',
        schema_version: 'chat_turn_accepted.v1',
        session_id: 'session-1',
        run_id: 'run-2',
        user_message_id: 'message-user-2',
        status: 'queued',
        event_stream_url: '/api/v1/runs/run-2/turn/stream',
        backend: { runtime_profile_id: 'p', runtime_key: 'opencode' },
      } }, 202))
      .mockResolvedValueOnce(sse([{
        event: 'turn.snapshot',
        data: {
          type: 'turn.snapshot',
          turn: {
            schema_version: 'run_turn.v1',
            run_id: 'run-2',
            state: 'failed',
            source: 'run_events',
            parts: [{
              type: 'diagnostic', index: 0, level: 'error',
              text: 'Upstream refused.', error_code: errorCode,
            }],
            blocked_on: null,
            cursor: 0,
            updated_at: null,
          },
        },
      }]))
    if (verificationFailed) fetchMock.mockResolvedValueOnce(jsonResponse([{
      id: 'assistant-2', session_id: 'session-1', run_id: 'run-2', role: 'assistant',
      content: 'Waiting for review.', metadata_json: { status: 'waiting_for_review' },
    }])).mockResolvedValueOnce(jsonResponse([{
      id: 'assistant-2', session_id: 'session-1', run_id: 'run-2', role: 'assistant',
      content, metadata_json: { output_ref: outputRef }, created_at: '2026-07-26T10:00:02.000Z',
    }]))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await expect(agentsApi.chat('agent-1', { message: 'Hello' }, { spaceId: 'space-1' }))
      .resolves.toMatchObject({
        ok: false,
        error: 'Upstream refused.',
        error_code: errorCode,
        assistant_message: verificationFailed ? { content, output_ref: outputRef } : null,
      })
    expect(fetchMock).toHaveBeenCalledTimes(verificationFailed ? 4 : 2)
  })
})

describe('streamTurnParts — how a stream is allowed to end', () => {
  beforeEach(() => {
    setSpaceContext('space-default')
  })

  const turn = (state: RunTurn['state'], blockedOn: RunTurn['blocked_on'] = null): RunTurn => ({
    schema_version: 'run_turn.v1',
    run_id: 'run-1',
    state,
    source: 'run_events',
    parts: [{ type: 'tool_call', index: 0, call_id: 'c1', name: 'search', kind: null, status: 'succeeded', input: null, output: null }],
    blocked_on: blockedOn,
    cursor: 1,
    updated_at: null,
  })

  it('reports a stream that ended while the turn was still working', async () => {
    // The server sends the settled state before it closes, so an ending on
    // `working` means the stream died — a database error on the poll, a
    // dropped connection, a proxy timeout. Resolving quietly would leave the
    // caller holding a turn that says the Agent is still going, with nothing
    // able to correct it.
    globalThis.fetch = vi.fn().mockResolvedValue(
      sse([{ event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: turn('working') } }]),
    ) as unknown as typeof fetch

    await expect(streamTurnParts('run-1', { onTurn: () => {} }))
      .rejects.toThrow(/stopped before the reply was finished/)
  })

  it('accepts a stream that ended while the turn was blocked', async () => {
    // The one state the server keeps open on purpose: the turn resumes when
    // somebody decides, so it waits at human pace and an idle timeout on that
    // connection is the ordinary ending. Reporting it would make the caller
    // drop the only turn carrying the approval link.
    const seen: RunTurn[] = []
    globalThis.fetch = vi.fn().mockResolvedValue(
      sse([{ event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: turn('blocked', 'authorization') } }]),
    ) as unknown as typeof fetch

    await expect(streamTurnParts('run-1', { onTurn: next => seen.push(next) })).resolves.toBeUndefined()
    const last = seen[seen.length - 1]
    expect(last?.state).toBe('blocked')
    expect(last?.blocked_on).toBe('authorization')
  })

  it('accepts a stream that settled before it closed', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      sse([
        { event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: turn('working') } },
        { event: 'turn.state_changed', data: { type: 'turn.state_changed', run_id: 'run-1', state: 'done', blocked_on: null } },
      ]),
    ) as unknown as typeof fetch

    await expect(streamTurnParts('run-1', { onTurn: () => {} })).resolves.toBeUndefined()
  })

  it('keeps the settled state when the connection breaks after it', async () => {
    // The Room surface, Source progress and Topic collection read this way:
    // a break after `done` is not a stream that ended before the turn settled.
    const seen: RunTurn['state'][] = []
    globalThis.fetch = vi.fn().mockResolvedValue(sseThenBreak([
      { event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: turn('working') } },
      { event: 'turn.state_changed', data: { type: 'turn.state_changed', run_id: 'run-1', state: 'done', blocked_on: null } },
    ])) as unknown as typeof fetch

    await expect(streamTurnParts('run-1', { onTurn: next => seen.push(next.state) })).resolves.toBeUndefined()
    expect(seen).toEqual(['working', 'done'])
  })

  it('reports a stream that closed without a single frame', async () => {
    // An empty 200 — a proxy that cut the response — says nothing about the
    // turn. Resolving would tell the caller the turn had ended.
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('', { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    ) as unknown as typeof fetch

    await expect(streamTurnParts('run-1', { onTurn: () => {} }))
      .rejects.toMatchObject({ status: 502, code: 'turn_stream_interrupted' })
  })
})

describe('followTurn — a dropped connection is not the turn ending', () => {
  beforeEach(() => {
    setSpaceContext('space-default')
  })

  const turn = (state: RunTurn['state']): RunTurn => ({
    schema_version: 'run_turn.v1',
    run_id: 'run-1',
    state,
    source: 'run_events',
    parts: [{ type: 'tool_call', index: 0, call_id: 'c1', name: 'search', kind: null, status: 'succeeded', input: null, output: null }],
    blocked_on: null,
    cursor: 1,
    updated_at: null,
  })

  it('reopens a chat turn whose stream dropped mid-work and returns its saved reply', async () => {
    // The Run keeps working on the server when the connection breaks. Showing
    // the break as the turn failing would mark a finished reply as failed.
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(jsonResponse({ status: 'succeeded', data: {
          space_id: 'space-1', schema_version: 'chat_turn_accepted.v1', session_id: 'session-1',
          run_id: 'run-1', user_message_id: 'message-user-1', status: 'queued',
          event_stream_url: '/api/v1/runs/run-1/turn/stream',
          backend: { runtime_profile_id: 'runtime-profile-1', runtime_key: 'opencode' },
        } }, 202))
        .mockResolvedValueOnce(sse([{ event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: turn('working') } }]))
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce(sse([{ event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: turn('done') } }]))
        .mockResolvedValueOnce(jsonResponse([{
          id: 'message-assistant-1', session_id: 'session-1', space_id: 'space-1', user_id: 'user-1',
          role: 'assistant', content: 'Durable reply.', metadata_json: null,
          parent_message_id: 'message-user-1', run_id: 'run-1', created_at: '2026-07-26T10:00:02.000Z',
        }]))
      globalThis.fetch = fetchMock as unknown as typeof fetch

      const result = agentsApi.chat('agent-1', { message: 'Hello' }, { spaceId: 'space-1' })
      await vi.advanceTimersByTimeAsync(10_000)
      await expect(result).resolves.toMatchObject({ ok: true, reply: 'Durable reply.' })
      expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
        '/api/v1/actions/agent.chat.send',
        '/api/v1/runs/run-1/turn/stream',
        '/api/v1/runs/run-1/turn/stream',
        '/api/v1/runs/run-1/turn/stream',
        '/api/v1/sessions/session-1/messages?reply_to_run=run-1',
      ])
      // The turn command itself is never sent twice.
      expect(fetchMock.mock.calls.filter(call => String(call[0]).includes('agent.chat.send'))).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('opens the stream again when text goes on from what it does not have, instead of putting it together wrong', async () => {
    vi.useFakeTimers()
    try {
      const frame = (data: TurnStreamFrame) => ({ event: data.type, data })
      const index = Number.MAX_SAFE_INTEGER, at = { run_id: 'run-1', cursor: 1 }
      const opening = frame({ type: 'turn.snapshot', turn: turn('working') })
      const live = (text: string) => frame({ type: 'turn.part_updated', ...at, part: { type: 'text', index, text, streamed: true } })
      const goesOn = (from: number, text: string) => frame({ type: 'turn.text_appended', ...at, index, streamed: true, from, text })
      const fetchMock = vi.fn()
        // ' three' never arrived.
        .mockResolvedValueOnce(sse([opening, live('One'), goesOn(3, ' two'), goesOn(13, ' four'), goesOn(18, ' five')]))
        .mockResolvedValueOnce(sse([opening, live('One two three four'), goesOn(18, ' five'),
          frame({ type: 'turn.state_changed', run_id: 'run-1', state: 'done', blocked_on: null })]))
      globalThis.fetch = fetchMock as unknown as typeof fetch
      const shown: string[] = []
      const result = followTurn('run-1', { onTurn: next => {
        const text = next.parts.map(part => part.type === 'text' ? part.text : '').join('')
        if (text !== shown[shown.length - 1]) shown.push(text)
      } })
      await vi.advanceTimersByTimeAsync(5_000)
      await expect(result).resolves.toMatchObject({ state: 'done' })
      expect(shown).toEqual(['', 'One', 'One two', '', 'One two three four', 'One two three four five'])
      expect(fetchMock.mock.calls.map(([url, init]) => [url, new Headers(init.headers).get('x-rainver-turn-text-appended')]))
        .toEqual([['/api/v1/runs/run-1/turn/stream', '1'], ['/api/v1/runs/run-1/turn/stream', '1']])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['done', 'failed'] as const)('ends on a %s frame even when the connection breaks after it', async state => {
    // The settled frame is the server's last word. A reconnect after it could
    // only be refused (the reader lost the Run) or repeat it, and a refusal
    // would end a finished follow as a failure.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sseThenBreak([
        { event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: turn('working') } },
        { event: 'turn.state_changed', data: { type: 'turn.state_changed', run_id: 'run-1', state, blocked_on: null } },
      ]))
      .mockResolvedValue(jsonResponse({ detail: 'Run not found' }, 404))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await expect(followTurn('run-1', { onTurn: () => {} })).resolves.toMatchObject({ state })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('ends on a settled opening snapshot without waiting for the close', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sseThenBreak([{ event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: turn('done') } }]))
      .mockResolvedValue(jsonResponse({ detail: 'Run not found' }, 404))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await expect(followTurn('run-1', { onTurn: () => {} })).resolves.toMatchObject({ state: 'done' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not retry a refusal', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ detail: 'Run not found' }, 404))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await expect(followTurn('run-1', { onTurn: () => {} })).rejects.toMatchObject({ status: 404 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps following through broken connections until the server settles the turn', async () => {
    // No number of broken connections makes the turn failed: only the server
    // says how it ended. A person shown a failure would send it again.
    vi.useFakeTimers()
    try {
      let failures = 12
      const fetchMock = vi.fn().mockImplementation(async () => {
        if (failures-- > 0) throw new TypeError('Failed to fetch')
        return sse([{ event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: turn('done') } }])
      })
      globalThis.fetch = fetchMock as unknown as typeof fetch
      const interruptions: number[] = []

      const result = followTurn('run-1', { onTurn: () => {}, onInterrupted: count => interruptions.push(count) })
      await vi.advanceTimersByTimeAsync(200_000)
      await expect(result).resolves.toMatchObject({ state: 'done' })
      expect(fetchMock).toHaveBeenCalledTimes(13)
      // Counted up while nothing arrived, and cleared by the connection that did.
      expect(interruptions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 0])
    } finally {
      vi.useRealTimers()
    }
  })

  it('backs off when every connection breaks right after its opening snapshot', async () => {
    // Every connection opens with a snapshot, so a snapshot alone is not
    // progress. Counting it as such reopened a stream that kept breaking
    // once a second for as long as it kept breaking.
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn().mockImplementation(async () => new Response(
        `event: turn.snapshot\ndata: ${JSON.stringify({ type: 'turn.snapshot', turn: turn('working') })}\n\n`
          + `event: server.error\ndata: ${JSON.stringify({ error: 'turn_stream_unavailable', message: 'Turn stream unavailable' })}\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ))
      globalThis.fetch = fetchMock as unknown as typeof fetch
      const controller = new AbortController()

      const result = followTurn('run-1', { onTurn: () => {}, signal: controller.signal })
      const ended = expect(result).rejects.toMatchObject({ name: 'AbortError' })
      await vi.advanceTimersByTimeAsync(60_000)
      // Waits of 1, 2, 4, 8 and then 10 seconds: nine connections in a minute, not sixty.
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(8)
      expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(10)
      // Cancelling ends the follow at once, during a wait.
      const before = fetchMock.mock.calls.length
      controller.abort()
      await ended
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fetchMock).toHaveBeenCalledTimes(before)
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts the wait over once a connection brings something new', async () => {
    vi.useFakeTimers()
    try {
      const snapshot = (cursor: number) => sse([{ event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: { ...turn('working'), cursor } } }])
      const starts: number[] = []
      const responses = [
        () => { throw new TypeError('Failed to fetch') },
        () => { throw new TypeError('Failed to fetch') },
        () => { throw new TypeError('Failed to fetch') },
        // The turn moved on while the connection was down: this one is news.
        () => snapshot(2),
        () => sse([{ event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: turn('done') } }]),
      ]
      const fetchMock = vi.fn().mockImplementation(async () => { starts.push(Date.now()); return responses[starts.length - 1]!() })
      globalThis.fetch = fetchMock as unknown as typeof fetch

      const result = followTurn('run-1', { onTurn: () => {} })
      await vi.advanceTimersByTimeAsync(60_000)
      await expect(result).resolves.toMatchObject({ state: 'done' })
      const waits = starts.slice(1).map((at, index) => at - starts[index]!)
      // 1s, 2s, 4s while nothing arrived, then back to 1s after the news.
      expect(waits).toEqual([1_000, 2_000, 4_000, 1_000])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the reply of a turn the server settled as done', () => {
  beforeEach(() => {
    setSpaceContext('space-default')
  })

  const done: RunTurn = {
    schema_version: 'run_turn.v1', run_id: 'run-1', state: 'done', source: 'run_events',
    parts: [], blocked_on: null, cursor: 1, updated_at: null,
  }
  const accepted = () => jsonResponse({ status: 'succeeded', data: {
    space_id: 'space-1', schema_version: 'chat_turn_accepted.v1', session_id: 'session-1',
    run_id: 'run-1', user_message_id: 'message-user-1', status: 'queued',
    event_stream_url: '/api/v1/runs/run-1/turn/stream',
    backend: { runtime_profile_id: 'runtime-profile-1', runtime_key: 'opencode' },
  } }, 202)
  const settled = () => sse([{ event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: done } }])
  const reply = {
    id: 'message-assistant-1', session_id: 'session-1', space_id: 'space-1', user_id: 'user-1',
    role: 'assistant', content: 'Durable reply.', metadata_json: null,
    parent_message_id: 'message-user-1', run_id: 'run-1', created_at: '2026-07-26T10:00:02.000Z',
  }

  it('reads the reply again after a broken connection and a 5xx, without sending the turn again', async () => {
    // The turn is already done on the server. A failed read of what it wrote
    // must not turn it into a failed turn.
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(accepted())
        .mockResolvedValueOnce(settled())
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce(jsonResponse({ detail: 'Bad gateway' }, 502))
        .mockResolvedValueOnce(jsonResponse([reply]))
      globalThis.fetch = fetchMock as unknown as typeof fetch

      const result = agentsApi.chat('agent-1', { message: 'Hello' }, { spaceId: 'space-1' })
      await vi.advanceTimersByTimeAsync(30_000)
      await expect(result).resolves.toMatchObject({ ok: true, reply: 'Durable reply.' })
      expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
        '/api/v1/actions/agent.chat.send',
        '/api/v1/runs/run-1/turn/stream',
        '/api/v1/sessions/session-1/messages?reply_to_run=run-1',
        '/api/v1/sessions/session-1/messages?reply_to_run=run-1',
        '/api/v1/sessions/session-1/messages?reply_to_run=run-1',
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a refused read as a refused read of a finished turn', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(accepted())
      .mockResolvedValueOnce(settled())
      .mockResolvedValueOnce(jsonResponse({ detail: 'Session not found' }, 404))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await expect(agentsApi.chat('agent-1', { message: 'Hello' }, { spaceId: 'space-1' }))
      .rejects.toMatchObject({ name: 'TurnReplyRefusedError', status: 404, runId: 'run-1' })
    // A refusal is not read again.
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('keeps the server\'s failed verdict on a refused read of a verification failure\'s reply', async () => {
    const failed: RunTurn = { ...done, state: 'failed', parts: [
      { type: 'diagnostic', index: 0, level: 'error', text: 'Checks failed.', error_code: 'verification_failed' },
    ] }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(accepted())
      .mockResolvedValueOnce(sse([{ event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: failed } }]))
      .mockResolvedValueOnce(jsonResponse({ detail: 'Session not found' }, 404))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await expect(agentsApi.chat('agent-1', { message: 'Hello' }, { spaceId: 'space-1' }))
      .rejects.toMatchObject({ name: 'TurnReplyRefusedError', status: 404, runId: 'run-1', state: 'failed' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('reads a verification failure\'s reply once the server settles it, however long finalization took', async () => {
    // The server holds the turn `working` until `chat_completed`; the reply,
    // with its output ref, is there on the first read after `failed`.
    const outputRef = 'c'.repeat(32)
    const working: RunTurn = { ...done, state: 'working', cursor: 1 }
    const failed: RunTurn = { ...done, state: 'failed', cursor: 2, parts: [
      { type: 'diagnostic', index: 0, level: 'error', text: 'Checks failed.', error_code: 'verification_failed' },
    ] }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(accepted())
      .mockResolvedValueOnce(sse([
        { event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: working } },
        { event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: failed } },
      ]))
      .mockResolvedValueOnce(jsonResponse([{ ...reply, content: 'Report.', metadata_json: { status: 'failed', output_ref: outputRef } }]))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await expect(agentsApi.chat('agent-1', { message: 'Hello' }, { spaceId: 'space-1' })).resolves.toMatchObject({
      ok: false, error_code: 'verification_failed',
      assistant_message: { content: 'Report.', output_ref: outputRef },
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('stays a finished turn when no saved reply is found', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(accepted())
        .mockResolvedValueOnce(settled())
        .mockImplementation(async () => jsonResponse([]))
      globalThis.fetch = fetchMock as unknown as typeof fetch

      const result = agentsApi.chat('agent-1', { message: 'Hello' }, { spaceId: 'space-1' })
      await vi.advanceTimersByTimeAsync(30_000)
      await expect(result).resolves.toMatchObject({ ok: true, assistant_message: null, run_id: 'run-1' })
      // A bounded number of reads, then the turn is reported as it stands.
      expect(fetchMock).toHaveBeenCalledTimes(6)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('whether a keyed command may have been recorded', () => {
  it('is unknown without an answer, on a 5xx, and while the first attempt still runs', () => {
    expect(isCommandOutcomeUnknown(new TypeError('Failed to fetch'))).toBe(true)
    expect(isCommandOutcomeUnknown(new Error('Command did not complete'))).toBe(true)
    expect(isCommandOutcomeUnknown(new ApiRequestError('Bad gateway', 502))).toBe(true)
    expect(isCommandOutcomeUnknown(new ApiRequestError('In progress', 409, 'idempotency_in_progress'))).toBe(true)
  })

  it('is known once the server refused it', () => {
    // A refusal is kept against its key, so the next attempt needs a new one.
    expect(isCommandOutcomeUnknown(new ApiRequestError('Turn in progress', 409, 'operation_conflict'))).toBe(false)
    expect(isCommandOutcomeUnknown(new ApiRequestError('Not found', 404))).toBe(false)
    expect(isCommandOutcomeUnknown(new ApiRequestError('Invalid', 422, 'operation_invalid_input'))).toBe(false)
  })
})
