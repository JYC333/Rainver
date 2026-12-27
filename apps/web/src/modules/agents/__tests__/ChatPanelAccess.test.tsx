import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunTurn } from '@rainver/protocol'
import { ApiRequestError, agentAttentionApi, agentsApi, runsApi, sessionsApi } from '../../../api/client'
import type { Run } from '../../../types/api'
import { AgentAttentionProvider } from '../../agent_work/AgentAttentionProvider'
import { deferred, run, turn } from '../../agent_work/fixtures.test-support'
import { useLocalActivities } from '../../agent_work/useLocalActivity'
import { VIEW_REPORT_DELAY_MS } from '../../agent_work/viewReports'
import { ConversationInputPartsView } from '../../conversation/ConversationInputComposer'
import { ConversationRunControls } from '../../conversation/ConversationRunControls'
import { useConversationScope } from '../../conversation/ConversationScope'
import { ConversationTurn } from '../../conversation/ConversationTurn'
import { useShownRuns, type ShownRuns } from '../../runs/shownRuns'
import { clearConversationPageCache } from '../../../lib/conversationPageCache'
import ChatPanel from '../ChatPanel'

// A direct conversation beside a card of one of its Runs, as Agent Work shows them: whichever of the two is refused the
// Run first, the other has none of it left, and the conversation's own messages and other Runs go on.
vi.mock('../../conversation/ConversationInputComposer', { spy: true })
vi.mock('../../conversation/ConversationTurn', { spy: true })
vi.mock('../../../api/client', async original => ({
  ...await original<typeof import('../../../api/client')>(),
  queryOperation: vi.fn(async () => ({ status: 'succeeded', data: { items: [], has_more: false } })),
  agentsApi: { chat: vi.fn(), retryConversation: vi.fn(), conversationBackends: vi.fn() },
  sessionsApi: { messages: vi.fn() },
  hostsApi: { list: vi.fn(async () => ({ items: [] })) },
  runsApi: { get: vi.fn(), turn: vi.fn(), followTurn: vi.fn(), artifacts: vi.fn(async () => ({ items: [], total: 0 })), authorizationRequests: vi.fn(async () => []) },
  runtimeContextApi: { retrievalSwitch: vi.fn(async (id: string) => ({ work_context_scope_id: id, enabled: false, preferred_domains: [], setup_version: null })), setRetrievalSwitch: vi.fn() },
  agentAttentionApi: { conversationStatuses: vi.fn(() => new Promise(() => {})), stream: vi.fn(() => new Promise(() => {})), snapshot: vi.fn(() => new Promise(() => {})), list: vi.fn(() => new Promise(() => {})),
    setReadState: vi.fn(), recordViews: vi.fn(async () => ({ read_count: 0, read_states: [] })) },
}))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 'space-b', preferredSpaceId: 'space-b', userId: 'user', spaces: [{ id: 'space-b', name: 'Team', role: 'owner' }] }) }))

const agent = { id: 'agent-b', space_id: 'space-b', name: 'Agent B', project_id: null, access_level: 'full', status: 'active' } as never
const refusal = () => new ApiRequestError('Forbidden', 403)
const asks = (id: string, runId: string) => ({ id, role: 'user', content: `Ask ${id}`, metadata_json: null, run_id: runId })
const says = (id: string, runId: string, content: string) => ({ id, role: 'assistant', content, metadata_json: null, run_id: runId })
const words = (id: string, text: string, more: Partial<RunTurn> = {}) => turn({ run_id: id, state: 'working', parts: [{ type: 'text', index: 0, text }], ...more })
const version = (id: string) => ({ attempt_id: `${id}-1`, revision: 'v1' })
/** The card's own read of the Run, answered by hand. */
let gate: ReturnType<typeof deferred<Run>>
const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
const refuseAtCard = async () => { await act(async () => gate.reject(refusal())); await pass() }
const composer = () => screen.getByPlaceholderText(/ask your assistant/i)
const type = (text: string) => { fireEvent.change(composer(), { target: { value: text } }); fireEvent.keyDown(composer(), { key: 'Enter' }) }
const reported = () => vi.mocked(agentAttentionApi.recordViews).mock.calls.map(([body]) => ({ messages: body.message_ids, results: (body.run_results ?? []).map(result => result.run_id) }))
const reportedRuns = () => reported().flatMap(report => report.results)
function Hints() { return <output aria-label="Row hints">{useLocalActivities().map(hint => `${hint.kind}:${hint.phase}:${hint.runIds.join('+')}`).join(' ')}</output> }
/** The Runs of the page the panel is on, to be refused at an exact moment. */
let page: ShownRuns
function Page() { page = useShownRuns(useConversationScope()); return null }
const open = async (session: string | undefined = 'session-b', card = 'secret') => {
  render(<MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}><AgentAttentionProvider userId="user">
    <ChatPanel agent={agent} initialSessionId={session} pendingControls={<div data-testid="card"><ConversationRunControls runId={card} reviewOnly /><Page /></div>} /><Hints />
  </AgentAttentionProvider></MemoryRouter>)
  await pass()
}
/** The messages drawn since last asked: each draws its turn, or its text beside what was attached to it. */
const drawn = () => {
  const texts = vi.mocked(ConversationInputPartsView), turns = vi.mocked(ConversationTurn)
  // The composer draws its own attachments with the same component, and names no text.
  const names = [...texts.mock.calls.flatMap(([{ text }]) => text === undefined ? [] : [text]), ...turns.mock.calls.map(([{ turn }]) => `turn ${turn.run_id}`)]
  texts.mockClear(); turns.mockClear()
  return names
}
/** Follows held open: what is given to each, and its signal. */
let follows: Map<string, { onTurn: (turn: RunTurn) => void; signal: AbortSignal; end: ReturnType<typeof deferred<RunTurn>> }>

beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks(); clearConversationPageCache(); sessionStorage.clear(); localStorage.clear()
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  Element.prototype.scrollTo = vi.fn() as never
  gate = deferred<Run>(); follows = new Map()
  gate.promise.catch(() => undefined)
  vi.mocked(runsApi.get).mockImplementation(async id => id === 'secret' ? gate.promise : run({ id, status: 'running', ended_at: null }))
  vi.mocked(runsApi.followTurn).mockImplementation((id, options) => {
    const end = deferred<RunTurn>()
    follows.set(id, { onTurn: options!.onTurn as never, signal: options!.signal!, end })
    return end.promise as never
  })
  vi.mocked(agentsApi.conversationBackends).mockResolvedValue({ options: [{ runtime_profile_id: 'runtime-1', name: 'Managed', runtime_key: 'opencode', model_name: 'm' }], binding: null } as never)
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('opening a conversation while its Run is refused beside it', () => {
  it('shows and reports nothing of a turn that arrives after the refusal, keeps the saved reply, and frees the composer', async () => {
    const late = deferred<RunTurn>()
    vi.mocked(sessionsApi.messages).mockResolvedValue([asks('m1', 'secret'), says('m2', 'secret', 'Saved words'), asks('m3', 'other'), says('m4', 'other', 'Other words')] as never)
    vi.mocked(runsApi.turn).mockImplementation(async id => id === 'secret' ? late.promise : words(id, 'Other words', { state: 'done', result_version: version(id) } as never))
    await open()
    await refuseAtCard()
    await act(async () => late.resolve(words('secret', 'Saved words', { state: 'blocked', blocked_on: 'authorization', result_version: version('secret') } as never)))
    await pass(VIEW_REPORT_DELAY_MS + 50)
    expect(screen.getByText('Saved words')).toBeVisible()
    expect(screen.queryByText('approval needed')).toBeNull()
    expect(screen.queryByText(/waiting for your decision/i)).toBeNull()
    expect(reportedRuns()).toEqual(['other'])
    expect(reported().flatMap(report => report.messages)).toContain('m2')
    vi.mocked(agentsApi.chat).mockReturnValue(new Promise(() => {}))
    type('Next')
    expect(agentsApi.chat).toHaveBeenCalledTimes(1)
  })

  it('takes away a decision and a result shown already', async () => {
    vi.mocked(sessionsApi.messages).mockResolvedValue([asks('m1', 'secret'), says('m2', 'secret', 'Saved words')] as never)
    vi.mocked(runsApi.turn).mockResolvedValue(words('secret', 'Saved words', { state: 'blocked', blocked_on: 'authorization' }))
    await open()
    expect(screen.getByText('approval needed')).toBeVisible()
    expect(screen.getByText(/waiting for your decision/i)).toBeVisible()
    await refuseAtCard()
    expect(screen.queryByText('approval needed')).toBeNull()
    expect(screen.queryByText(/waiting for your decision/i)).toBeNull()
    expect(screen.getByText('Saved words')).toBeVisible()
  })

  it('does not follow an unanswered Run whose turn arrives after the refusal, and follows the other', async () => {
    const late = deferred<RunTurn>()
    vi.mocked(sessionsApi.messages).mockResolvedValue([asks('m1', 'secret'), asks('m2', 'other')] as never)
    vi.mocked(runsApi.turn).mockImplementation(async id => id === 'secret' ? late.promise : words(id, 'Other so far'))
    await open()
    await refuseAtCard()
    await act(async () => late.resolve(words('secret', 'Secret so far')))
    await pass()
    expect([...follows.keys()]).toEqual(['other'])
    expect(screen.queryByText('Secret so far')).toBeNull()
    expect(screen.getByText('Other so far')).toBeVisible()
  })

  it('does not follow one refused while the turn of another was still being read', async () => {
    const late = deferred<RunTurn>()
    vi.mocked(sessionsApi.messages).mockResolvedValue([asks('m1', 'secret'), asks('m2', 'other')] as never)
    vi.mocked(runsApi.turn).mockImplementation(async id => id === 'other' ? late.promise : words(id, 'Secret so far', { state: 'failed', result_version: version(id) } as never))
    await open()
    await refuseAtCard()
    await act(async () => late.resolve(words('other', 'Other so far')))
    await pass(VIEW_REPORT_DELAY_MS + 50)
    expect([...follows.keys()]).toEqual(['other'])
    expect(reportedRuns()).toEqual([])
  })

  it('still follows a Run whose turn only failed to load', async () => {
    vi.mocked(sessionsApi.messages).mockResolvedValue([asks('m1', 'secret')] as never)
    vi.mocked(runsApi.turn).mockRejectedValue(new ApiRequestError('busy', 503))
    await open()
    expect([...follows.keys()]).toEqual(['secret'])
    await act(async () => follows.get('secret')!.onTurn(words('secret', 'Back again')))
    expect(screen.getByText('Back again')).toBeVisible()
  })
})

describe('a turn being followed when its Run is refused beside it', () => {
  it('ends with its placeholder and its hold; no frame, ending or reply that still comes is shown, and another goes on', async () => {
    vi.mocked(sessionsApi.messages).mockResolvedValue([asks('m1', 'secret'), asks('m2', 'other')] as never)
    vi.mocked(runsApi.turn).mockImplementation(async id => words(id, `${id} so far`))
    await open()
    expect(screen.getByText('secret so far')).toBeVisible()
    await refuseAtCard()
    const { signal, onTurn, end } = follows.get('secret')!
    expect(signal.aborted).toBe(true)
    expect(follows.get('other')!.signal.aborted).toBe(false)
    expect(screen.queryByText('secret so far')).toBeNull()
    const reads = vi.mocked(sessionsApi.messages).mock.calls.length
    await act(async () => { onTurn(words('secret', 'Late frame')); end.resolve(words('secret', 'Late ending', { state: 'done', result_version: version('secret') } as never)) })
    await pass(VIEW_REPORT_DELAY_MS + 50)
    expect(screen.queryByText(/^Late/)).toBeNull()
    expect(reportedRuns()).toEqual([])
    expect(vi.mocked(sessionsApi.messages).mock.calls.filter(([, , filter]) => (filter as { replyToRun?: string } | undefined)?.replyToRun === 'secret')).toEqual([])
    expect(vi.mocked(sessionsApi.messages).mock.calls.length).toBe(reads)
    // The other one still holds the composer, and gives it back when it ends.
    await act(async () => follows.get('other')!.onTurn(words('other', 'other goes on')))
    expect(screen.getByText('other goes on')).toBeVisible()
    type('Too early')
    expect(agentsApi.chat).not.toHaveBeenCalled()
    vi.mocked(sessionsApi.messages).mockResolvedValue([says('m3', 'other', 'Other is done')] as never)
    await act(async () => follows.get('other')!.end.resolve(words('other', 'other goes on', { state: 'done' })))
    await pass()
    expect(screen.getByText('Other is done')).toBeVisible()
    vi.mocked(agentsApi.chat).mockReturnValue(new Promise(() => {}))
    type('Now')
    expect(agentsApi.chat).toHaveBeenCalledTimes(1)
  })

  it('does not show a saved reply that was being read when it was refused', async () => {
    const reply = deferred<never>()
    vi.mocked(sessionsApi.messages).mockImplementation(((_id: string, _options: unknown, filter?: { replyToRun?: string }) => filter?.replyToRun ? reply.promise : Promise.resolve([asks('m1', 'secret')])) as never)
    vi.mocked(runsApi.turn).mockResolvedValue(words('secret', 'So far'))
    await open()
    await act(async () => follows.get('secret')!.end.resolve(words('secret', 'So far', { state: 'done' })))
    await refuseAtCard()
    await act(async () => reply.resolve([says('m2', 'secret', 'Late reply')] as never))
    await pass()
    expect(screen.queryByText('So far')).toBeNull()
    expect(screen.queryByText('Late reply')).toBeNull()
    expect(screen.queryByText(/Thinking/)).toBeNull()
  })

  it.each([['ending', 'done'], ['saved reply', 'done'], ['saved reply', 'failed']] as const)('does not show a %s that had arrived, of a turn that is %s, when the refusal comes before it is given', async (what, state) => {
    const reply = deferred<never>()
    const rows = [{ ...says('m2', 'secret', 'Late reply'), metadata_json: { artifact_refs: ['late-file'], gmail_result: true } }]
    vi.mocked(sessionsApi.messages).mockImplementation(((_id: string, _options: unknown, filter?: { replyToRun?: string }) => filter?.replyToRun ? reply.promise
      : Promise.resolve([asks('m1', 'secret'), asks('m3', 'other')])) as never)
    vi.mocked(runsApi.turn).mockImplementation(async id => words(id, `${id} so far`))
    await open()
    const ended = words('secret', 'Late ending', { state, result_version: version('secret'), ...(state === 'failed' ? { parts: [{ type: 'text', index: 0, text: 'Late ending' }] } : {}) } as never)
    const refuse = () => page.refuse(['secret'])
    const { end } = follows.get('secret')!
    await act(async () => { end.resolve(ended); if (what === 'ending') void end.promise.then(refuse) })
    if (what === 'saved reply') await act(async () => { void reply.promise.then(refuse); reply.resolve(rows as never) })
    else await act(async () => reply.resolve(rows as never))
    await pass(VIEW_REPORT_DELAY_MS + 50)
    expect(page.refused('secret')).toBe(true)
    expect(screen.queryByText(/^Late|secret so far/)).toBeNull()
    expect(document.body.innerHTML).not.toContain('late-file')
    expect(reportedRuns()).toEqual([])
    expect(reported().flatMap(report => report.messages)).not.toContain('m2')
    expect(screen.getByText('Ask m1')).toBeVisible()
    expect(screen.getByText('other so far')).toBeVisible()
    // Only the other one still holds the composer.
    vi.mocked(sessionsApi.messages).mockResolvedValue([says('m4', 'other', 'Other is done')] as never)
    await act(async () => follows.get('other')!.end.resolve(words('other', 'other so far', { state: 'done' })))
    await pass()
    vi.mocked(agentsApi.chat).mockReturnValue(new Promise(() => {}))
    type('Now')
    expect(agentsApi.chat).toHaveBeenCalledTimes(1)
  })
})

describe('a message sent when its Run is refused beside it', () => {
  type Options = NonNullable<Parameters<typeof agentsApi.chat>[2]>
  const accepted = { schema_version: 'chat_turn_accepted.v1', session_id: 'session-b', run_id: 'secret', user_message_id: 'm9', status: 'queued', event_stream_url: '/x', backend: { runtime_profile_id: 'runtime-1', runtime_key: 'opencode' } } as never
  const sent = () => {
    const end = deferred<never>()
    const call = { end } as { end: typeof end; options: Options }
    vi.mocked(agentsApi.chat).mockImplementationOnce((_id, _body, options) => { call.options = options!; return end.promise })
    return call
  }

  it.each(['answers', 'fails'])('was accepted and stays so; only what followed it goes, and the next can be sent, when the request then %s', async then => {
    vi.mocked(sessionsApi.messages).mockResolvedValue([])
    await open()
    const call = sent()
    type('Do it')
    expect(screen.getByLabelText('Row hints')).toHaveTextContent('sending:pending:')
    await act(async () => { call.options.onAccepted!(accepted); call.options.onTurn!(words('secret', 'Half of it', { state: 'blocked', blocked_on: 'authorization' })) })
    expect(screen.getByText('Half of it')).toBeVisible()
    expect(screen.getByText(/waiting for your decision/i)).toBeVisible()
    await refuseAtCard()
    // The follow ended, not the command: its receipt stands, and the message is not offered again.
    expect(call.options.signal!.aborted).toBe(true)
    expect(screen.getByLabelText('Row hints')).toHaveTextContent('sending:confirmed:secret')
    expect(screen.getByText('Do it')).toBeVisible()
    expect(screen.queryByText('Half of it')).toBeNull()
    expect(screen.queryByText(/waiting for your decision/i)).toBeNull()
    expect(screen.queryByText(/Thinking/)).toBeNull()
    expect(composer()).toHaveValue('')
    await act(async () => {
      call.options.onTurn!(words('secret', 'Late frame'))
      if (then === 'answers') call.end.resolve({ ok: true, session_id: 'session-b', run_id: 'secret', reply: 'Late reply', assistant_message: { id: 'm10', content: 'Late reply' } } as never)
      else call.end.reject(new ApiRequestError('gone', 500))
    })
    await pass(VIEW_REPORT_DELAY_MS + 50)
    expect(screen.queryByText(/^Late/)).toBeNull()
    expect(screen.queryByText('gone')).toBeNull()
    expect(reportedRuns()).toEqual([])
    const next = sent()
    type('And this')
    expect(agentsApi.chat).toHaveBeenCalledTimes(2)
    const keys = vi.mocked(agentsApi.chat).mock.calls.map(([, , options]) => options!.idempotencyKey)
    expect(new Set(keys).size).toBe(2)
    expect(next.options.signal!.aborted).toBe(false)
  })

  it.each(['succeeded', 'failed'])('shows and reports nothing of a request that had %s when the refusal comes before its answer is given', async kind => {
    vi.mocked(sessionsApi.messages).mockResolvedValue([asks('m1', 'other')] as never)
    vi.mocked(runsApi.turn).mockImplementation(async id => words(id, `${id} so far`, { state: 'blocked', blocked_on: 'quota' }))
    await open()
    const call = {} as { options: Options }, end = deferred<never>()
    vi.mocked(agentsApi.chat).mockImplementationOnce((_id, _body, options) => {
      call.options = options!
      // The first to hear of the answer: it has settled, and the panel has not been given it.
      void end.promise.then(() => page.refuse(['secret']))
      return end.promise
    })
    type('Do it')
    await act(async () => { call.options.onAccepted!(accepted); call.options.onTurn!(words('secret', 'Half of it', { result_version: version('secret') } as never)) })
    expect(screen.getByText('Half of it')).toBeVisible()
    await act(async () => end.resolve({ ok: kind === 'succeeded', session_id: 'session-b', run_id: 'secret', reply: 'Late reply', ...(kind === 'failed' ? { error: 'Late error', error_code: 'run_failed' } : {}),
      action_previews: [], assistant_message: { id: 'm10', content: 'Late reply', artifact_refs: ['late-file'] } } as never))
    await pass(VIEW_REPORT_DELAY_MS + 50)
    expect(screen.queryByText(/Late|Half of it|Thinking/)).toBeNull()
    expect(document.body.innerHTML).not.toContain('late-file')
    expect(reportedRuns()).toEqual([])
    expect(reported().flatMap(report => report.messages)).not.toContain('m10')
    // The message was accepted and stands, as does the other Run; the next one can be sent.
    expect(screen.getByText('Do it')).toBeVisible()
    expect(screen.getByText('other so far')).toBeVisible()
    expect(screen.getByLabelText('Row hints')).toHaveTextContent('sending:confirmed:secret')
    expect(composer()).toHaveValue('')
    sent()
    type('And this')
    expect(agentsApi.chat).toHaveBeenCalledTimes(2)
  })

  it('is untouched by the refusal of another Run, also before it is accepted', async () => {
    vi.mocked(sessionsApi.messages).mockResolvedValue([])
    await open()
    const call = sent()
    type('Do it')
    await refuseAtCard()
    expect(call.options.signal!.aborted).toBe(false)
    expect(screen.getByLabelText('Row hints')).toHaveTextContent('sending:pending:')
    await act(async () => {
      call.options.onAccepted!({ ...(accepted as object), run_id: 'mine' } as never)
      call.options.onTurn!(words('mine', 'On it'))
    })
    expect(screen.getByText('On it')).toBeVisible()
    await act(async () => call.end.resolve({ ok: true, session_id: 'session-b', run_id: 'mine', reply: 'Done', assistant_message: { id: 'm10', content: 'Done' } } as never))
    expect(screen.getByText('Done')).toBeVisible()
  })

  it('keeps its reply once that is saved, without the Run it came from', async () => {
    vi.mocked(sessionsApi.messages).mockResolvedValue([])
    await open()
    const call = sent()
    type('Do it')
    await act(async () => {
      call.options.onAccepted!(accepted)
      call.options.onTurn!(words('secret', 'Done', { state: 'done', result_version: version('secret') } as never))
      call.end.resolve({ ok: true, session_id: 'session-b', run_id: 'secret', reply: 'Done', assistant_message: { id: 'm10', content: 'Done' } } as never)
    })
    await refuseAtCard()
    await pass(VIEW_REPORT_DELAY_MS + 50)
    expect(screen.getByText('Done')).toBeVisible()
    expect(reportedRuns()).toEqual([])
    expect(reported().flatMap(report => report.messages)).toContain('m10')
  })
})

describe('what a change draws again', () => {
  const earlier = Array.from({ length: 30 }, (_, index) => [asks(`q${index}`, ''), says(`a${index}`, '', `Answer ${index}`)]).flat()

  it('leaves the conversation as it is drawn while a draft is typed, and draws the one reply a frame is of, to its saved end', async () => {
    vi.mocked(sessionsApi.messages).mockImplementation((async (_id: string, _options: unknown, filter?: { replyToRun?: string }) =>
      filter?.replyToRun ? [says('m2', 'current', 'All written')] : [...earlier, asks('m1', 'current')]) as never)
    vi.mocked(runsApi.turn).mockImplementation(async id => words(id, 'Writing'))
    await open()
    expect(drawn()).toEqual(expect.arrayContaining(['Ask q0', 'Answer 29', 'turn current']))
    const editor = composer() as HTMLTextAreaElement
    editor.focus()
    for (const text of ['N', 'Ne', 'Next']) fireEvent.change(editor, { target: { value: text } })
    expect(drawn()).toEqual([])
    for (const text of ['Writing more', 'Writing more still']) {
      await act(async () => follows.get('current')!.onTurn(words('current', text)))
      expect(drawn()).toEqual(['turn current'])
      expect(screen.getByText(text)).toBeVisible()
    }
    await act(async () => follows.get('current')!.end.resolve(words('current', 'Writing more still', { state: 'done' })))
    await pass()
    expect(drawn().filter(name => /q\d|Answer/.test(name))).toEqual([])
    expect(screen.getByText('All written')).toBeVisible()
    expect(screen.queryByText('Writing more still')).toBeNull()
    expect(composer()).toBe(editor)
    expect(editor).toHaveFocus()
    expect(editor).toHaveValue('Next')
  })

  it('takes the turn of a refused Run away at once, and its saved words are drawn no more with the frames of another', async () => {
    vi.mocked(sessionsApi.messages).mockResolvedValue([asks('m1', 'secret'), says('m2', 'secret', 'Saved words'), asks('m3', 'other')] as never)
    vi.mocked(runsApi.turn).mockImplementation(async id => id === 'secret' ? words(id, 'Saved words', { state: 'blocked', blocked_on: 'authorization' }) : words(id, 'Other so far'))
    await open()
    expect(screen.getByText('approval needed')).toBeVisible()
    await refuseAtCard()
    expect(screen.queryByText('approval needed')).toBeNull()
    expect(screen.getByText('Saved words')).toBeVisible()
    drawn()
    await act(async () => follows.get('other')!.onTurn(words('other', 'Other goes on')))
    expect(drawn()).toEqual(['turn other'])
    expect(screen.getByText('Saved words')).toBeVisible()
  })

  it('still retries the right message after typing and frames, and moves its controls to the new Run', async () => {
    vi.mocked(sessionsApi.messages).mockResolvedValue([asks('m1', 'broken'), asks('m2', 'other')] as never)
    vi.mocked(runsApi.get).mockImplementation(async id => id === 'secret' ? gate.promise : run({ id, ...(id === 'broken' ? { status: 'failed' } : { status: 'running', ended_at: null }) }))
    vi.mocked(runsApi.turn).mockImplementation(async id => id === 'broken' ? words(id, '', { state: 'failed', parts: [] }) : words(id, 'Other so far'))
    vi.mocked(agentsApi.retryConversation).mockResolvedValue({ run_id: 'again', session_id: 'session-b' } as never)
    await open()
    fireEvent.change(composer(), { target: { value: 'Next' } })
    await act(async () => follows.get('other')!.onTurn(words('other', 'Other goes on')))
    drawn()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry turn' })) })
    await pass()
    expect(vi.mocked(agentsApi.retryConversation).mock.calls.map(([, runId]) => runId)).toEqual(['broken'])
    expect(screen.getByTestId('conversation-run-controls-again').closest('[data-message-id]')).toHaveAttribute('data-message-id', 'm1')
    expect(screen.queryByRole('button', { name: 'Retry turn' })).toBeNull()
    expect(drawn()).not.toContain('Ask m2')
    expect(composer()).toHaveValue('Next')
  })
})
