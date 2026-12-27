import { StrictMode } from 'react'
import ChatPanel from '../modules/agents/ChatPanel'
import { ConversationRunControls } from '../modules/conversation/ConversationRunControls'
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import { toast } from 'sonner'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'

// vi.mock factories are hoisted above the module body, so anything they reference
// must be created via vi.hoisted (which runs first) to avoid a TDZ error.
const { agent, getMock, messagesMock, backendsMock, hostsMock, turnMock, followMock, runGetMock, authorizationsMock, proposalGetMock } = vi.hoisted(() => ({
  agent: {
    id: 'a1', space_id: 'personal-1', created_by_user_id: 'u1', name: 'Assistant',
    description: null, visibility: 'private', role_instruction: null, status: 'active',
    agent_kind: 'system_assistant', current_version_id: 'v1', source_role_id: null,
    source_role_version_id: null, model: null, runtime_key: 'opencode',
    system_prompt: null, created_at: '', updated_at: '',
  },
  getMock: vi.fn(),
  messagesMock: vi.fn(),
  backendsMock: vi.fn(),
  hostsMock: vi.fn(),
  turnMock: vi.fn(),
  followMock: vi.fn(),
  runGetMock: vi.fn(),
  authorizationsMock: vi.fn(),
  proposalGetMock: vi.fn(),
}))

vi.mock('../api/client', () => ({
  agentsApi: { get: getMock, chat: vi.fn(), retryConversation: vi.fn(), saveConversationSessionConfig: vi.fn(), conversationBackends: backendsMock, resetContext: vi.fn() },
  sessionsApi: { messages: messagesMock },
  hostsApi: { list: hostsMock },
  runsApi: { get: runGetMock, turn: turnMock, followTurn: followMock, authorizationRequests: authorizationsMock },
  proposalsApi: { get: proposalGetMock },
  conversationInputApi: { uploadImage: vi.fn(), imageBlob: vi.fn(), deletePendingImage: vi.fn() },
  // Only for the Agent Work provider: a quiet stream and accepted view reports.
  agentAttentionApi: {
    stream: vi.fn(async (_sink: unknown, options?: { signal?: AbortSignal }) => { await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true })) }),
    snapshot: vi.fn(), recordViews: vi.fn(async () => ({ read_count: 0, read_states: [] })), list: vi.fn(),
  },
  // The composer's knowledge-retrieval switch: off, as for a new conversation.
  runtimeContextApi: {
    retrievalSwitch: vi.fn(async (scopeId: string) => ({ work_context_scope_id: scopeId, enabled: false, preferred_domains: [], setup_version: null })),
    setRetrievalSwitch: vi.fn(),
  },
}))

vi.mock('../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: 'personal-1', preferredSpaceId: 'personal-1', userId: 'u1', spaces: [{id:'personal-1',name:'Personal',role:'owner'}] }),
}))

import AssistantChatPage from '../modules/agents/AssistantChatPage'
import { agentsApi, conversationInputApi } from '../api/client'
import { ApiRequestError } from '../api/transport'
import { TurnReplyRefusedError } from '../api/conversation'
import { readConversationDraft, writeConversationDraft } from '../modules/conversation/conversationDraft'
import { AgentAttentionProvider } from '../modules/agent_work/AgentAttentionProvider'
import { useLocalActivities } from '../modules/agent_work/useLocalActivity'

/** What the Agent Work rows are told about this tab's in-flight commands. */
function Hints() {
  const hints = useLocalActivities()
  return <output aria-label="Row hints">{hints.map(hint => `${hint.kind}:${hint.spaceId}:${hint.sessionId}:${hint.phase}:${hint.runIds.join('+')}`).join(' ')}</output>
}

const routerFuture = { v7_relativeSplatPath: true, v7_startTransition: true } as const

const acceptedDraftTurn = {
  schema_version: 'chat_turn_accepted.v1', session_id: 'draft-session', run_id: 'draft-run',
  user_message_id: 'draft-message', status: 'queued', event_stream_url: '/api/v1/runs/draft-run/turn/stream',
  backend: { runtime_profile_id: 'runtime-1', runtime_key: 'opencode' },
} as const

function pasteDraftImage(input: HTMLElement, name: string) {
  fireEvent.paste(input, { clipboardData: {
    files: [new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' })],
    types: ['Files'], getData: () => '',
  } })
}

function renderPage(entry = '/agents/a1/chat') {
  render(
    <MemoryRouter initialEntries={[entry]} future={routerFuture}>
      <Routes>
        <Route path="/agents/:agentId/chat" element={<AssistantChatPage />} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
  )
}

/**
 * The composer stays disabled until the backend catalog resolves, and `send`
 * drops anything typed before then — as it does for a person, who cannot type
 * into a disabled box at all. Wait for it. Sending before the catalog
 * resolves races the component's own guard.
 */
async function enabledComposer(): Promise<HTMLElement> {
  const input = await screen.findByPlaceholderText(/ask your assistant/i)
  await waitFor(() => expect(input).not.toBeDisabled())
  return input
}

function LocationProbe() {
  const location = useLocation()
  return <span data-testid="location">{location.pathname}{location.search}</span>
}

describe('AssistantChatPage conversation backends', () => {
  beforeEach(() => {
    sessionStorage.clear()
    getMock.mockReset()
    messagesMock.mockReset()
    backendsMock.mockReset()
    vi.mocked(agentsApi.chat).mockReset()
    vi.mocked(agentsApi.retryConversation).mockReset()
    getMock.mockResolvedValue(agent)
    messagesMock.mockResolvedValue([])
    backendsMock.mockResolvedValue({ options: [{
      runtime_profile_id: 'runtime-1',
      name: 'Managed',
      runtime_key: 'opencode',
      model_name: 'gpt-test',
    }], binding: null })
    hostsMock.mockResolvedValue({ items: [] })
    turnMock.mockReset()
    turnMock.mockRejectedValue(new Error('no turn'))
    followMock.mockReset()
    runGetMock.mockReset()
    runGetMock.mockRejectedValue(new Error('no run'))
    proposalGetMock.mockReset()
    proposalGetMock.mockResolvedValue({ status: 'pending' })
    vi.mocked(conversationInputApi.uploadImage).mockImplementation(async file => ({
      media_id: file.name, filename: file.name, media_type: 'image/png', byte_size: file.size,
      sha256: 'a'.repeat(64), expires_at: new Date().toISOString(),
    }))
    vi.mocked(conversationInputApi.imageBlob).mockResolvedValue(new Blob())
    vi.mocked(conversationInputApi.deletePendingImage).mockResolvedValue(null as never)
    if (!URL.createObjectURL) Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:test' })
    if (!URL.revokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', { value: () => undefined })
    // jsdom doesn't implement Element.scrollTo, which ChatPanel calls on mount.
    Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo
  })

  it('accepts first-message select/boolean drafts and permits the second message without a URL remount or catalog reload', async () => {
    const options = [
      {id:'model',name:'Model',description:null,type:'select',category:'model',current_value:'current',options:[{value:'current',name:'Current'},{value:'next',name:'Next'}]},
      {id:'fast',name:'Fast mode',description:null,type:'boolean',category:'model_config',current_value:false},
    ]
    backendsMock.mockResolvedValue({options:[{runtime_profile_id:'runtime-1',runtime_key:'opencode',usable:true,session_config_options:options}],binding:{runtime_profile_id:'runtime-1'},session_config:[]})
    vi.mocked(agentsApi.chat).mockImplementation(async (_id, _body, callbacks) => {
      callbacks?.onAccepted?.(acceptedDraftTurn)
      return {session_id:'draft-session',run_id:'draft-run',ok:true,reply:'Done',assistant_message:null} as never
    })
    render(<MemoryRouter future={routerFuture}><ChatPanel agent={{...agent, project_id: null, access_level: 'full'}} /></MemoryRouter>)
    const input = await enabledComposer()
    fireEvent.click(screen.getByRole('button',{name:'Conversation settings · 1'}))
    fireEvent.click(screen.getByRole('button',{name:'Model'}))
    fireEvent.click(screen.getByRole('option',{name:'Next'}))
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch',{name:'Fast mode'}))
    fireEvent.click(screen.getByRole('button',{name:'Close'}))
    // One read for the page and one for opening the settings, which refreshes the model list.
    expect(backendsMock).toHaveBeenCalledTimes(2)
    fireEvent.change(input,{target:{value:'First'}})
    fireEvent.keyDown(input,{key:'Enter'})
    await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledOnce())
    expect(vi.mocked(agentsApi.chat).mock.calls[0][1].session_config).toEqual([
      {id:'model',type:'select',category:'model',value:'next'},
      {id:'fast',type:'boolean',category:'model_config',value:true},
    ])
    fireEvent.change(input,{target:{value:'Second'}})
    await waitFor(() => expect(screen.getByRole('button',{name:'Send'})).not.toBeDisabled())
    fireEvent.keyDown(input,{key:'Enter'})
    await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(2))
    expect(vi.mocked(agentsApi.chat).mock.calls[1][1]).toMatchObject({session_id:'draft-session',message:'Second'})
    expect(vi.mocked(agentsApi.chat).mock.calls[1][1].session_config).toBeUndefined()
    // Neither message reads the catalog again.
    expect(backendsMock).toHaveBeenCalledTimes(2)
  })

  it('applies a model with the first message and switches to persisted-session settings after acceptance', async () => {
    const options = [{id:'model',name:'Model',description:null,type:'select',category:'model',current_value:'current',
      options:[{value:'current',name:'Current'},{value:'next',name:'Next'}]}]
    backendsMock.mockResolvedValue({options:[{runtime_profile_id:'runtime-1',runtime_key:'opencode',usable:true,session_config_options:options}],binding:{runtime_profile_id:'runtime-1'},session_config:[]})
    vi.mocked(agentsApi.saveConversationSessionConfig).mockClear()
    vi.mocked(agentsApi.chat).mockImplementation(async (_id, body, callbacks) => {
      expect(body.session_id).toBeUndefined()
      expect(body.session_config).toEqual([{id:'model',type:'select',category:'model',value:'next'}])
      backendsMock.mockResolvedValue({options:[{runtime_profile_id:'runtime-1',runtime_key:'opencode',usable:true,session_config_options:options}],binding:{runtime_profile_id:'runtime-1'},session_config:body.session_config})
      callbacks?.onAccepted?.(acceptedDraftTurn)
      return {schema_version:'chat_turn_completion.v1', session_id:'draft-session', run_id:'draft-run', ok:true, reply:'Done', assistant_message:null, action_previews:[]} as never
    })
    renderPage()
    const input = await enabledComposer()
    fireEvent.click(screen.getByRole('button',{name:'Conversation settings · 1'}))
    expect(screen.getByRole('button',{name:'Other parameters · Assistant'})).toHaveAttribute('aria-expanded','true')
    fireEvent.click(screen.getByRole('button',{name:'Model'}))
    fireEvent.click(screen.getByRole('option',{name:'Next'}))
    expect(agentsApi.saveConversationSessionConfig).not.toHaveBeenCalled()
    expect(within(screen.getByRole('dialog')).getByText('Choices apply with your first message.')).toBeVisible()
    fireEvent.click(screen.getByRole('button',{name:'Close'}))
    fireEvent.change(input,{target:{value:'Use selected model'}})
    fireEvent.keyDown(input,{key:'Enter',shiftKey:false})
    await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledOnce())
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('session=draft-session'))
    expect(agentsApi.saveConversationSessionConfig).not.toHaveBeenCalled()
  })

  it('blocks an existing direct conversation send until model drafts are saved or discarded', async () => {
    const options = [{ id: 'model', name: 'Model', description: null, type: 'select', category: 'model', current_value: 'current', options: [{value:'current',name:'Current'}, {value:'next',name:'Next'}] }]
    backendsMock.mockResolvedValue({ options: [{ runtime_profile_id: 'runtime-1', name:'Managed', runtime_key:'opencode', usable:true, session_config_options:options }], binding:{runtime_profile_id:'runtime-1'}, session_config:[] })
    vi.mocked(agentsApi.saveConversationSessionConfig).mockRejectedValue(new Error('Permission changed'))
    renderPage('/agents/a1/chat?session=s1')
    const input = await enabledComposer()
    fireEvent.change(input, {target:{value:'Keep this message'}})
    fireEvent.click(screen.getByRole('button',{name:'Conversation settings · 1'}))
    fireEvent.click(screen.getByRole('button',{name:'Model'}))
    fireEvent.click(screen.getByRole('option',{name:'Next'}))
    await screen.findByRole('alert')
    fireEvent.keyDown(screen.getByRole('dialog'),{key:'Escape'})
    await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByRole('button',{name:/Conversation settings · 1.*Save failed/})).toBeVisible()
    fireEvent.keyDown(input,{key:'Enter',shiftKey:false})
    await screen.findByRole('dialog')
    expect(agentsApi.chat).not.toHaveBeenCalled()
    expect(input).toHaveValue('Keep this message')
    fireEvent.click(screen.getByRole('button',{name:'Discard changes'}))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
  it('receives the background integration result in an open direct conversation through the shared visible-surface refresh',async()=>{
    render(<MemoryRouter><ChatPanel agent={agent as never} initialSessionId="session-outcome"/></MemoryRouter>)
    await waitFor(()=>expect(messagesMock).toHaveBeenCalledWith('session-outcome',expect.objectContaining({spaceId:'personal-1'})))
    await screen.findByRole('textbox')
    messagesMock.mockResolvedValue([{id:'integration-result',space_id:'personal-1',session_id:'session-outcome',role:'system',content:'The isolated change is preserved.',created_at:'2026-11-07T16:28:51Z',metadata_json:{room_display:'system_notice',execution_event:'workspace_integration',execution_event_key:'integration:attempt:verification_failed',execution_details:{schema_version:'workspace_integration_notice.v1',run_id:'origin',integration_id:'integration',attempt_id:'attempt',change_set_id:'change',target_ref:'refs/heads/dev',outcome:'verification_failed',reason:'verification_unconfigured',repair_status:'succeeded',verification_status:'unconfigured',checks_passed:0,checks_failed:0,candidate_ready:true,preserved:true}}}])
    await act(async()=>{document.dispatchEvent(new Event('visibilitychange'))})
    expect(messagesMock).toHaveBeenCalledWith('session-outcome', expect.objectContaining({ spaceId: 'personal-1' }), 'workspace_integration')
    expect(await screen.findByText('Verification incomplete · not integrated into dev')).toBeVisible()
    expect(screen.getByText(/No verification checks ran/)).toBeVisible()
    await act(async()=>{document.dispatchEvent(new Event('visibilitychange'))})
    expect(screen.getAllByText('Verification incomplete · not integrated into dev')).toHaveLength(1)
    expect(agentsApi.chat).not.toHaveBeenCalled()
  })

  it('shows the saved Agent reply when verification fails after execution', async () => {
    const reply = 'The investigation is complete.\n\nRun verification did not pass: Host unavailable.'
    vi.mocked(agentsApi.chat).mockResolvedValue({ ok: false, session_id: 's1', run_id: 'r1', reply,
      error: 'Host unavailable', error_code: 'verification_failed',
      assistant_message: { id: 'saved-failed-reply', content: reply }, action_previews: [],
    } as never)
    renderPage()
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'Check the current status' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByText('The investigation is complete.')).toBeVisible()
    expect(screen.getByText(/Run verification did not pass: Host unavailable/)).toBeVisible()
    await waitFor(() => expect(input).not.toBeDisabled())
  })

  it('reads and sends direct chat in the Agent Space B while the URL belongs to A', async () => {
    vi.mocked(agentsApi.chat).mockResolvedValue({ ok: true, session_id: 'session-b', run_id: null, reply: 'Done', assistant_message: null, action_previews: [] } as never)
    render(<MemoryRouter initialEntries={['/spaces/space-a/agents/a1/chat']}>
      <ChatPanel agent={{ ...agent, space_id: 'space-b' } as never} initialSessionId="session-b" />
    </MemoryRouter>)
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'hello B' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledWith('a1', expect.any(Object), expect.objectContaining({ spaceId: 'space-b' })))
    expect(messagesMock).toHaveBeenCalledWith('session-b', expect.objectContaining({ spaceId: 'space-b' }))
    expect(backendsMock).toHaveBeenCalledWith('a1', expect.objectContaining({ spaceId: 'space-b' }))
  })

  it('holds a sending hint on the Agent Space and conversation until the slow direct send is accepted, and drops it when refused', async () => {
    let refuse!: (reason: unknown) => void
    vi.mocked(agentsApi.chat).mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject }))
    render(<MemoryRouter><AgentAttentionProvider userId="u1">
      <ChatPanel agent={{ ...agent, space_id: 'space-b' } as never} initialSessionId="session-b" /><Hints />
    </AgentAttentionProvider></MemoryRouter>)
    const hints = screen.getByLabelText('Row hints')
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'hello B' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(hints).toHaveTextContent('sending:space-b:session-b:pending:'))
    await act(async () => refuse(new ApiRequestError('Refused', 400)))
    await waitFor(() => expect(hints).toHaveTextContent(/^$/))
    let accept!: () => void
    vi.mocked(agentsApi.chat).mockImplementationOnce(async (_id, _body, options) => {
      accept = () => options?.onAccepted?.({ session_id: 'session-b', run_id: 'run-b2' } as never)
      return new Promise(() => {})
    })
    fireEvent.change(input, { target: { value: 'hello again' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(hints).toHaveTextContent('sending:space-b:session-b:pending:'))
    await act(async () => accept())
    await waitFor(() => expect(hints).toHaveTextContent('sending:space-b:session-b:confirmed:run-b2'))
  })

  it.each([false, true])('cancels B when returning to self-accepted A (StrictMode=%s)', async strict => {
    const changed = vi.fn()
    vi.mocked(agentsApi.chat).mockImplementation(async (_id, _body, options) => {
      options?.onAccepted?.({ session_id: 'session-a', run_id: 'run-a' } as never)
      return new Promise(() => {})
    })
    const content = (session?: string) => <MemoryRouter><ChatPanel
      agent={agent as never} initialSessionId={session} onSessionChange={changed}
    /></MemoryRouter>
    const panel = (session?: string) => strict ? <StrictMode>{content(session)}</StrictMode> : content(session)
    const view = render(panel())
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'start A' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(changed).toHaveBeenCalledWith('session-a'))
    view.rerender(panel('session-a'))
    const sendSignal = vi.mocked(agentsApi.chat).mock.calls[0]![2]!.signal!
    expect(sendSignal.aborted).toBe(false)
    view.rerender(panel('session-b'))
    await waitFor(() => expect(messagesMock).toHaveBeenCalledWith('session-b', expect.any(Object)))
    const bCall = messagesMock.mock.calls.filter(call => call[0] === 'session-b').slice(-1)[0]!
    const bSignal = bCall[1].signal as AbortSignal
    expect(sendSignal.aborted).toBe(true)
    expect(bSignal.aborted).toBe(false)
    view.rerender(panel('session-a'))
    await waitFor(() => expect(bSignal.aborted).toBe(true))
  })

  it('shows saved prose while turn details are pending and guards sending until the check finishes', async () => {
    messagesMock.mockResolvedValue([{ id: 'm2', role: 'assistant', content: 'Saved response', run_id: 'slow' }])
    let finish!: (turn: unknown) => void
    turnMock.mockReturnValue(new Promise(resolve => { finish = resolve }))
    renderPage('/agents/a1/chat?session=slow-history')
    expect(await screen.findByText('Saved response')).toBeVisible()
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'New request' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(agentsApi.chat).not.toHaveBeenCalled()
    await act(async () => finish({ run_id: 'slow', state: 'blocked', blocked_on: 'authorization', parts: [] }))
    expect(await screen.findByText('approval needed')).toBeVisible()
  })

  it('reads a reply\'s turn on reload without exposing completed tools', async () => {
    // The panel reads each saved reply's turn back exactly as the Room does,
    // while the conversation projection keeps successful tools out of view.
    messagesMock.mockResolvedValue([
      {
        id: 'm1', role: 'user', content: 'Do the thing.',
        metadata_json: null, run_id: null,
      },
      {
        id: 'm2', role: 'assistant', content: 'Here is what I found.',
        metadata_json: null, run_id: 'run-past',
      },
    ])
    turnMock.mockResolvedValue({
      schema_version: 'run_turn.v1', run_id: 'run-past', state: 'done',
      source: 'run_events', blocked_on: null, cursor: 1, updated_at: null,
      parts: [{
        type: 'tool_call', index: 0, call_id: 'c1', name: 'search',
        kind: null, status: 'succeeded', input: null, output: null,
      }],
    })

    renderPage('/agents/a1/chat?session=session-past')

    expect(await screen.findByText('Here is what I found.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /show work/ })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('search')).not.toBeInTheDocument()
    expect(turnMock).toHaveBeenCalledWith('run-past', expect.any(Object))
  })

  it('still says a reloaded turn is blocked, with somewhere to go', async () => {
    // The decision is made beside the turn, at the existing controls.
    runGetMock.mockResolvedValue({ id: 'run-paused', space_id: 'personal-1', status: 'waiting_for_review', owner_user_id: 'u1', instructed_by_user_id: 'u1', error_json: { authorization_request_id: 'authorization-1' } })
    authorizationsMock.mockResolvedValue([{ id: 'authorization-1', run_id: 'run-paused', reason: 'Read the calendar', status: 'pending', instructed_by_user_id: 'u1' }])
    // A paused turn keeps its state across a reload. Do not read a saved
    // reply as proof the turn finished. That drops the approval link.
    messagesMock.mockResolvedValue([{
      id: 'm2', role: 'assistant', content: 'I need your approval to continue.',
      metadata_json: null, run_id: 'run-paused',
    }])
    turnMock.mockResolvedValue({
      schema_version: 'run_turn.v1', run_id: 'run-paused', state: 'blocked',
      source: 'run_events', blocked_on: 'authorization', cursor: 0, updated_at: null,
      parts: [],
    })

    renderPage('/agents/a1/chat?session=session-paused')

    expect(await screen.findByText('approval needed')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Approve authorization' })).toBeEnabled()
  })

  it('does not send while a reloaded turn is still waiting for a decision', async () => {
    // The note above the composer says the message is held. The guard covers
    // a turn blocked before this session too. A reload must not show the note
    // and then send.
    messagesMock.mockResolvedValue([{
      id: 'm2', role: 'assistant', content: 'I need your approval to continue.',
      metadata_json: null, run_id: 'run-paused',
    }])
    turnMock.mockResolvedValue({
      schema_version: 'run_turn.v1', run_id: 'run-paused', state: 'blocked',
      source: 'run_events', blocked_on: 'authorization', cursor: 0, updated_at: null,
      parts: [],
    })

    renderPage('/agents/a1/chat?session=session-paused')
    await screen.findByText('approval needed')
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'never mind, do something else' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(screen.getByText(/waiting for your decision/i)).toBeInTheDocument())
    expect(agentsApi.chat).not.toHaveBeenCalled()
  })

  it('does not leave a reloaded reply saying the Agent is still working', async () => {
    // `chatTurnFinalizer` writes the reply before it appends `chat_completed`,
    // so a turn read back can legitimately still say `working` beside a
    // finished answer. Nothing here streams history, so it would sit as a
    // permanent "Working…" beside a completed answer.
    messagesMock.mockResolvedValue([{
      id: 'm2', role: 'assistant', content: 'The answer is 42.',
      metadata_json: null, run_id: 'run-lagging',
    }])
    turnMock.mockResolvedValue({
      schema_version: 'run_turn.v1', run_id: 'run-lagging', state: 'working',
      source: 'run_events', blocked_on: null, cursor: 1, updated_at: null,
      parts: [{
        type: 'tool_call', index: 0, call_id: 'c1', name: 'search',
        kind: null, status: 'succeeded', input: null, output: null,
      }],
    })

    renderPage('/agents/a1/chat?session=session-lagging')

    expect(await screen.findByText('The answer is 42.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /show work/ })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('search')).not.toBeInTheDocument()
    expect(screen.queryByText('Working…')).not.toBeInTheDocument()
  })

  it('follows a turn still running when the conversation is reopened, then shows its saved reply', async () => {
    // The person's message has a Run and no reply yet. Nothing else on the
    // page would show that work or ever bring its reply in.
    const userMessage = { id: 'm1', role: 'user', content: 'Do the long thing.', metadata_json: null, run_id: 'run-live' }
    messagesMock
      .mockResolvedValueOnce([userMessage])
      .mockResolvedValue([userMessage, {
        id: 'm2', role: 'assistant', content: 'All done.', metadata_json: null, run_id: 'run-live',
      }])
    const working = {
      schema_version: 'run_turn.v1', run_id: 'run-live', state: 'working',
      source: 'run_events', blocked_on: null, cursor: 1, updated_at: null,
      parts: [{ type: 'text', index: 0, text: 'Still going', streamed: true }],
    }
    turnMock.mockResolvedValue(working)
    let finish!: () => void
    followMock.mockImplementation((_runId: string, options: { onTurn: (turn: unknown) => void }) => {
      options.onTurn(working)
      return new Promise(resolve => { finish = () => resolve({ ...working, state: 'done' }) })
    })

    renderPage('/agents/a1/chat?session=session-live')

    expect(await screen.findByText('Still going')).toBeInTheDocument()
    expect(followMock).toHaveBeenCalledWith('run-live', expect.objectContaining({ spaceId: 'personal-1' }))
    // The composer is held while that turn runs, as it is for one sent here.
    const input = await screen.findByPlaceholderText(/ask your assistant/i)
    fireEvent.change(input, { target: { value: 'another thing' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(agentsApi.chat).not.toHaveBeenCalled()

    await act(async () => { finish() })
    expect(await screen.findByText('All done.')).toBeInTheDocument()
    expect(screen.queryByText('Still going')).not.toBeInTheDocument()
  })

  it('does not follow a reopened conversation whose last message already has its reply', async () => {
    messagesMock.mockResolvedValue([
      { id: 'm1', role: 'user', content: 'Hi.', metadata_json: null, run_id: 'run-done' },
      { id: 'm2', role: 'assistant', content: 'Hello.', metadata_json: null, run_id: 'run-done' },
    ])
    turnMock.mockResolvedValue({
      schema_version: 'run_turn.v1', run_id: 'run-done', state: 'done',
      source: 'run_events', blocked_on: null, cursor: 0, updated_at: null, parts: [],
    })

    renderPage('/agents/a1/chat?session=session-done')

    expect(await screen.findByText('Hello.')).toBeInTheDocument()
    await enabledComposer()
    expect(followMock).not.toHaveBeenCalled()
  })

  it('reads turns for the tail of a long conversation, not for every reply', async () => {
    // One read per reply is one `loadRunTurn` per reply. A long conversation
    // would fan out uncapped on every reload.
    messagesMock.mockResolvedValue(Array.from({ length: 60 }, (_, index) => ({
      id: `m${index}`, role: 'assistant', content: `Reply ${index}`,
      metadata_json: null, run_id: `run-${index}`,
    })))
    turnMock.mockResolvedValue({
      schema_version: 'run_turn.v1', run_id: 'run-x', state: 'done',
      source: 'run_events', blocked_on: null, cursor: 0, updated_at: null, parts: [],
    })

    renderPage('/agents/a1/chat?session=session-long')

    expect(await screen.findByText('Reply 59')).toBeInTheDocument()
    expect(turnMock.mock.calls.length).toBeLessThanOrEqual(20)
    // The tail is what gets read, not an arbitrary slice.
    expect(turnMock).toHaveBeenCalledWith('run-59', expect.any(Object))
    expect(turnMock).not.toHaveBeenCalledWith('run-0', expect.any(Object))
  })

  describe('recovering turns this panel did not watch end', () => {
    const turnOf = (runId: string, state: string, text = '') => ({
      schema_version: 'run_turn.v1', run_id: runId, state,
      source: 'run_events', blocked_on: null, cursor: 1, updated_at: null,
      parts: text ? [{ type: 'text', index: 0, text, streamed: true }] : [],
    })
    const failedRun = (id: string) => ({
      id, space_id: 'personal-1', agent_id: 'a1', status: 'failed', owner_user_id: 'u1', instructed_by_user_id: 'u1',
      session_id: 's1', parent_run_id: null, error_json: null, contract_snapshot_json: null, effective_access_level: 'full',
    })
    /** The follows opened in a request lifetime that is still live — a development replay cancels the first. */
    const liveFollows = () => followMock.mock.calls.filter(call => !(call[1] as { signal?: AbortSignal }).signal?.aborted)
    /** Ends the wait before the next read of a reply, as the browser coming back online does. */
    const backOnline = () => act(async () => { window.dispatchEvent(new Event('online')) })

    it('follows a retry of an earlier turn that was still running when the conversation is reopened', async () => {
      // A failed, B was sent and answered, then A was retried. The retry is
      // recorded on A, so looking only at the last message — B, answered —
      // would leave it unwatched with the composer open beside it.
      const rows = [
        { id: 'a', role: 'user', content: 'First ask.', metadata_json: { retry_run_ids: ['run-a2'] }, run_id: 'run-a1' },
        { id: 'b', role: 'user', content: 'Second ask.', metadata_json: null, run_id: 'run-b' },
        { id: 'b-reply', role: 'assistant', content: 'Second answer.', metadata_json: null, run_id: 'run-b' },
      ]
      messagesMock.mockResolvedValueOnce(rows).mockResolvedValue([...rows, {
        id: 'a-reply', role: 'assistant', content: 'First answer, at last.', run_id: 'run-a2',
        metadata_json: { artifact_refs: ['artifact-1'] },
      }])
      turnMock.mockImplementation(async (runId: string) => turnOf(runId, runId === 'run-a2' ? 'working' : 'done', runId === 'run-a2' ? 'Retrying the first' : ''))
      let finish!: () => void
      followMock.mockImplementation((runId: string, options: { onTurn: (turn: unknown) => void }) => {
        options.onTurn(turnOf(runId, 'working', 'Retrying the first'))
        return new Promise(resolve => { finish = () => resolve(turnOf(runId, 'done')) })
      })

      renderPage('/agents/a1/chat?session=session-history')

      expect(await screen.findByText('Retrying the first')).toBeInTheDocument()
      expect(followMock).toHaveBeenCalledTimes(1)
      expect(followMock).toHaveBeenCalledWith('run-a2', expect.any(Object))
      // The Run the retry replaced is settled history: it is neither read nor followed.
      expect(turnMock).not.toHaveBeenCalledWith('run-a1', expect.any(Object))
      const input = await screen.findByPlaceholderText(/ask your assistant/i)
      fireEvent.change(input, { target: { value: 'another thing' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(agentsApi.chat).not.toHaveBeenCalled()

      await act(async () => { finish() })
      expect(await screen.findByText('First answer, at last.')).toBeInTheDocument()
      // The saved reply arrives whole, not only as text.
      expect(await screen.findByRole('link', { name: /artifact/i })).toHaveAttribute('href', expect.stringContaining('/artifacts/artifact-1'))
      await enabledComposer()
    })

    it('holds the composer until every turn found running has settled', async () => {
      const rows = [
        { id: 'a', role: 'user', content: 'Held on quota.', metadata_json: null, run_id: 'run-a' },
        { id: 'b', role: 'user', content: 'Running.', metadata_json: null, run_id: 'run-b' },
      ]
      messagesMock.mockResolvedValueOnce(rows).mockResolvedValue([...rows,
        { id: 'a-reply', role: 'assistant', content: 'A is done.', metadata_json: null, run_id: 'run-a' },
        { id: 'b-reply', role: 'assistant', content: 'B is done.', metadata_json: null, run_id: 'run-b' },
      ])
      turnMock.mockImplementation(async (runId: string) => turnOf(runId, 'working', `${runId} working`))
      const finish = new Map<string, () => void>()
      followMock.mockImplementation((runId: string, options: { onTurn: (turn: unknown) => void }) => {
        options.onTurn(turnOf(runId, 'working', `${runId} working`))
        return new Promise(resolve => finish.set(runId, () => resolve(turnOf(runId, 'done'))))
      })

      renderPage('/agents/a1/chat?session=session-two')

      expect(await screen.findByText('run-a working')).toBeInTheDocument()
      expect(await screen.findByText('run-b working')).toBeInTheDocument()
      expect(followMock.mock.calls.map(call => call[0])).toEqual(['run-a', 'run-b'])
      const input = await screen.findByPlaceholderText(/ask your assistant/i)
      const trySend = () => {
        fireEvent.change(input, { target: { value: 'another thing' } })
        fireEvent.keyDown(input, { key: 'Enter' })
      }

      // One settling does not release what the other still holds.
      await act(async () => { finish.get('run-b')!() })
      expect(await screen.findByText('B is done.')).toBeInTheDocument()
      trySend()
      expect(agentsApi.chat).not.toHaveBeenCalled()

      await act(async () => { finish.get('run-a')!() })
      expect(await screen.findByText('A is done.')).toBeInTheDocument()
      vi.mocked(agentsApi.chat).mockImplementation(() => new Promise(() => {}))
      await waitFor(() => { trySend(); expect(agentsApi.chat).toHaveBeenCalledTimes(1) })
    })

    it('follows a reopened turn once when its effects are replayed', async () => {
      const userMessage = { id: 'm1', role: 'user', content: 'Do the long thing.', metadata_json: null, run_id: 'run-live' }
      messagesMock.mockResolvedValue([userMessage])
      turnMock.mockResolvedValue(turnOf('run-live', 'working', 'Still going'))
      followMock.mockImplementation((runId: string, options: { onTurn: (turn: unknown) => void }) => {
        options.onTurn(turnOf(runId, 'working', 'Still going'))
        return new Promise(() => {})
      })

      render(
        <StrictMode>
          <MemoryRouter initialEntries={['/agents/a1/chat?session=session-strict']} future={routerFuture}>
            <Routes><Route path="/agents/:agentId/chat" element={<AssistantChatPage />} /></Routes>
          </MemoryRouter>
        </StrictMode>,
      )

      await waitFor(() => expect(liveFollows()).toHaveLength(1))
      // One placeholder, one stream.
      expect(await screen.findAllByText('Still going')).toHaveLength(1)
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
      expect(liveFollows()).toHaveLength(1)
      expect(screen.getAllByText('Still going')).toHaveLength(1)
    })

    it('keeps a finished turn finished while the read of its reply fails, and reads it again', async () => {
      // The server settled the turn as done. A failed read of what it wrote
      // is a failed read: shown as a failed turn, the person sends it again
      // and it runs twice.
      const userMessage = { id: 'm1', role: 'user', content: 'Do the long thing.', metadata_json: null, run_id: 'run-live' }
      messagesMock
        .mockResolvedValueOnce([userMessage])
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockRejectedValueOnce(new ApiRequestError('Bad gateway', 502))
        .mockResolvedValue([userMessage, { id: 'm2', role: 'assistant', content: 'All done.', metadata_json: null, run_id: 'run-live' }])
      turnMock.mockResolvedValue(turnOf('run-live', 'working', 'Still going'))
      let finish!: () => void
      followMock.mockImplementation((runId: string, options: { onTurn: (turn: unknown) => void }) => {
        options.onTurn(turnOf(runId, 'working', 'Still going'))
        return new Promise(resolve => { finish = () => resolve(turnOf(runId, 'done')) })
      })

      renderPage('/agents/a1/chat?session=session-reply')
      expect(await screen.findByText('Still going')).toBeInTheDocument()
      await act(async () => { finish() })

      // Both failed reads have happened; the turn is neither failed nor released.
      await waitFor(() => expect(messagesMock).toHaveBeenCalledTimes(2))
      await backOnline()
      await waitFor(() => expect(messagesMock).toHaveBeenCalledTimes(3))
      expect(screen.queryByText('Could not complete')).not.toBeInTheDocument()
      expect(screen.getByText('Still going')).toBeInTheDocument()
      const input = await screen.findByPlaceholderText(/ask your assistant/i)
      fireEvent.change(input, { target: { value: 'again' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(agentsApi.chat).not.toHaveBeenCalled()

      await backOnline()
      expect(await screen.findByText('All done.')).toBeInTheDocument()
      expect(screen.queryByText('Could not complete')).not.toBeInTheDocument()
    })

    it('does not show a finished turn as failed when its reply can no longer be read', async () => {
      const userMessage = { id: 'm1', role: 'user', content: 'Do the long thing.', metadata_json: null, run_id: 'run-live' }
      messagesMock
        .mockResolvedValueOnce([userMessage])
        .mockRejectedValue(new ApiRequestError('Session not found', 404))
      turnMock.mockResolvedValue(turnOf('run-live', 'working', 'What was streamed'))
      followMock.mockImplementation(async (runId: string, options: { onTurn: (turn: unknown) => void }) => {
        options.onTurn(turnOf(runId, 'working', 'What was streamed'))
        return turnOf(runId, 'done', 'What was streamed')
      })

      renderPage('/agents/a1/chat?session=session-refused')

      await enabledComposer()
      // Refused once, not read again; the streamed text stays as a finished turn.
      expect(messagesMock).toHaveBeenCalledTimes(2)
      expect(screen.getByText('What was streamed')).toBeInTheDocument()
      expect(screen.queryByText('Could not complete')).not.toBeInTheDocument()
    })

    /** A live turn whose words and steps its reader has on screen. */
    const watched = (runId: string) => ({ ...turnOf(runId, 'working'), parts: [
      { type: 'tool_call', index: 0, call_id: 'c0', name: 'Look up the private plan', kind: 'search', status: 'running', input: null, output: null },
      { type: 'text', index: 1, text: 'The private plan says', streamed: true },
    ] })
    it.each([401, 403, 404])('keeps nothing of a turn it is refused while following it (%d)', async status => {
      messagesMock.mockResolvedValue([{ id: 'm1', role: 'user', content: 'Do the long thing.', metadata_json: null, run_id: 'run-live' }])
      turnMock.mockResolvedValue(watched('run-live'))
      let refuse!: () => void
      followMock.mockImplementation((runId: string, options: { onTurn: (turn: unknown) => void }) => {
        options.onTurn(watched(runId))
        return new Promise((_resolve, reject) => { refuse = () => reject(new ApiRequestError('No longer yours to read', status)) })
      })
      renderPage('/agents/a1/chat?session=session-revoked')
      expect(await screen.findByText('The private plan says')).toBeInTheDocument()
      expect(document.body).toHaveTextContent('Look up the private plan')
      await act(async () => refuse())
      expect(await screen.findByText('No longer yours to read')).toBeInTheDocument()
      expect(document.body).not.toHaveTextContent(/private plan/)
      // What the person wrote is theirs.
      expect(screen.getByText('Do the long thing.')).toBeInTheDocument()
    })

    afterEach(() => { vi.useRealTimers() })
    it.each(['when the conversation opens', 'while following it'])('lets no control follow a Run whose turn it was refused %s, though the Run could be read', async when => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      messagesMock.mockResolvedValue([{ id: 'm1', role: 'user', content: 'Do the long thing.', metadata_json: null, run_id: 'run-live' }])
      runGetMock.mockImplementation(async (id: string) => ({ ...failedRun(id), status: 'running' }))
      const refusal = new ApiRequestError('No longer yours to read', 403)
      if (when === 'while following it') turnMock.mockResolvedValue(watched('run-live'))
      else turnMock.mockRejectedValue(refusal)
      followMock.mockRejectedValue(refusal)
      renderPage('/agents/a1/chat?session=session-withheld')
      expect(await screen.findByTestId('conversation-run-refused-run-live')).toBeVisible()
      expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
      const reads = runGetMock.mock.calls.length
      await act(() => vi.advanceTimersByTimeAsync(20_000))
      expect(runGetMock).toHaveBeenCalledTimes(reads)
      expect(screen.getByText('Do the long thing.')).toBeInTheDocument()
    })

    it('asks for no Run of a conversation that was refused, not even for the decision card beside it', async () => {
      messagesMock.mockRejectedValue(new ApiRequestError('Session not found', 404))
      runGetMock.mockImplementation(async (id: string) => ({ ...failedRun(id), status: 'running' }))
      render(<MemoryRouter><ChatPanel agent={agent as never} initialSessionId="session-gone" pendingControls={<ConversationRunControls runId="run-card" reviewOnly />} /></MemoryRouter>)
      expect(await screen.findByTestId('conversation-run-refused-run-card')).toBeVisible()
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
      expect(runGetMock).not.toHaveBeenCalled()
    })

    it('keeps nothing of a turn it sent and is then refused', async () => {
      let refuse!: () => void
      vi.mocked(agentsApi.chat).mockImplementation((_agent, _body, options) => {
        options?.onAccepted?.({ ...acceptedDraftTurn, session_id: 'session-live', run_id: 'run-sent' } as never)
        options?.onTurn?.(watched('run-sent') as never)
        return new Promise((_resolve, reject) => { refuse = () => reject(new ApiRequestError('No longer yours to read', 404)) })
      })
      renderPage()
      const input = await enabledComposer()
      fireEvent.change(input, { target: { value: 'hello' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(await screen.findByText('The private plan says')).toBeInTheDocument()
      await act(async () => refuse())
      expect(await screen.findByText('No longer yours to read')).toBeInTheDocument()
      expect(document.body).not.toHaveTextContent(/private plan/)
      expect(screen.getByText('hello')).toBeInTheDocument()
    })

    /** A turn the server settled as failed by verification, after the runtime wrote its reply. */
    const verificationFailed = (runId: string, text: string) => ({
      ...turnOf(runId, 'failed', text),
      parts: [
        { type: 'text', index: 0, text, streamed: true },
        { type: 'diagnostic', index: 1, level: 'error', text: 'Checks failed.', error_code: 'verification_failed' },
      ],
    })

    it('keeps a reopened verification failure failed when its saved reply can no longer be read', async () => {
      const userMessage = { id: 'm1', role: 'user', content: 'Check it.', metadata_json: null, run_id: 'run-verify' }
      messagesMock
        .mockResolvedValueOnce([userMessage])
        .mockRejectedValue(new ApiRequestError('Session not found', 404))
      turnMock.mockResolvedValue(turnOf('run-verify', 'working', 'Report written'))
      followMock.mockImplementation(async (runId: string, options: { onTurn: (turn: unknown) => void }) => {
        options.onTurn(turnOf(runId, 'working', 'Report written'))
        return verificationFailed(runId, 'Report written')
      })

      renderPage('/agents/a1/chat?session=session-verify-refused')

      await enabledComposer()
      // Refused once, not read again; the server's failed verdict stands, with its reason.
      expect(messagesMock).toHaveBeenCalledTimes(2)
      expect(await screen.findByText('Could not complete')).toBeInTheDocument()
      expect(screen.getAllByText(/its checks did not pass/)).toHaveLength(1)
      expect(screen.queryByText(/Checks failed\./)).not.toBeInTheDocument()
      expect(screen.getByText('Report written')).toBeInTheDocument()
    })

    it('keeps a sent verification failure failed when its saved reply can no longer be read', async () => {
      vi.mocked(agentsApi.chat).mockImplementationOnce(async (_agentId, _body, options) => {
        options?.onAccepted?.({ ...acceptedDraftTurn, session_id: 'live-session', run_id: 'run-sent-verify' } as never)
        options?.onTurn?.(verificationFailed('run-sent-verify', 'Report written') as never)
        throw new TurnReplyRefusedError(new ApiRequestError('Session not found', 404), 'run-sent-verify', 'failed')
      })
      renderPage()
      const input = await enabledComposer()
      fireEvent.change(input, { target: { value: 'Check it' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      // The accepted session re-renders the list; wait for the settled message rather than the first frame.
      await waitFor(() => expect(screen.getByText('Could not complete')).toBeInTheDocument())
      // The reason is said once, in words; the reply keeps what was streamed.
      expect(screen.getAllByText(/its checks did not pass/)).toHaveLength(1)
      expect(screen.queryByText(/Checks failed\./)).not.toBeInTheDocument()
      expect(screen.getByText('Report written')).toBeInTheDocument()
      await waitFor(() => expect(input).not.toBeDisabled())
    })

    it.each(['succeeded', 'degraded'] as const)('says, after a reload, why a %s Run whose reply was not delivered is not retried', async status => {
      messagesMock.mockResolvedValue([
        { id: 'm1', role: 'user', content: 'Do it once.', metadata_json: null, run_id: 'run-done' },
      ])
      // The Run carried its instruction out; publishing its reply failed, so its turn reads failed.
      turnMock.mockImplementation(async (runId: string) => turnOf(runId, 'failed'))
      runGetMock.mockImplementation(async (runId: string) => ({ ...failedRun(runId), status }))

      renderPage('/agents/a1/chat?session=session-undelivered')

      const controls = await screen.findByTestId('conversation-run-controls-run-done')
      expect(await within(controls).findByText(/reply could not be delivered/i)).toBeVisible()
      expect(within(controls).queryByRole('button', { name: /retry turn/i })).not.toBeInTheDocument()
      expect(followMock).not.toHaveBeenCalled()
    })

    it('says so on the person\'s message when a completed Run\'s reply is not delivered live', async () => {
      runGetMock.mockImplementation(async (runId: string) => ({ ...failedRun(runId), status: 'succeeded' }))
      vi.mocked(agentsApi.chat).mockImplementationOnce(async (_agentId, _body, options) => {
        options?.onAccepted?.({ ...acceptedDraftTurn, session_id: 'live-session', run_id: 'run-live-done' } as never)
        return { ok: false, session_id: 'live-session', run_id: 'run-live-done', error: 'The reply could not be published', assistant_message: null, action_previews: [] } as never
      })
      renderPage()
      const input = await enabledComposer()
      fireEvent.change(input, { target: { value: 'Do it once.' } })
      fireEvent.keyDown(input, { key: 'Enter' })

      const controls = await screen.findByTestId('conversation-run-controls-run-live-done')
      expect(await within(controls).findByText(/reply could not be delivered/i)).toBeVisible()
      expect(within(controls).queryByRole('button', { name: /retry turn/i })).not.toBeInTheDocument()
    })

    it('offers a retry only on the newest Run of a message', async () => {
      // run-1 failed and was retried as run-2, which failed too. Retrying
      // run-1 again would run an instruction its retry already replaced.
      messagesMock.mockResolvedValue([
        { id: 'm1', role: 'user', content: 'Try this.', metadata_json: { retry_run_ids: ['run-2'] }, run_id: 'run-1' },
      ])
      turnMock.mockImplementation(async (runId: string) => turnOf(runId, 'failed'))
      runGetMock.mockImplementation(async (runId: string) => failedRun(runId))

      renderPage('/agents/a1/chat?session=session-chain')

      await waitFor(() => expect(runGetMock).toHaveBeenCalledWith('run-2', expect.any(Object)))
      const retries = await screen.findAllByRole('button', { name: /retry turn/i })
      expect(retries).toHaveLength(1)
      expect(within(screen.getByTestId('conversation-run-controls-run-2')).getByRole('button', { name: /retry turn/i })).toBe(retries[0])
      expect(followMock).not.toHaveBeenCalled()
    })

    it('sends a retry whose receipt was lost again under the same key', async () => {
      messagesMock.mockResolvedValue([
        { id: 'm1', role: 'user', content: 'Try this.', metadata_json: null, run_id: 'run-1' },
      ])
      turnMock.mockImplementation(async (runId: string) => turnOf(runId, 'failed'))
      runGetMock.mockImplementation(async (runId: string) => failedRun(runId))
      followMock.mockImplementation(() => new Promise(() => {}))
      vi.mocked(agentsApi.retryConversation)
        // The request reached the server or it did not: the client cannot tell.
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        // The server refused: nothing was recorded, and the refusal is kept against that key.
        .mockRejectedValueOnce(new ApiRequestError('A turn is in progress', 409, 'operation_conflict'))
        .mockResolvedValue({ schema_version: 'conversation_retry.v1', session_id: 'session-retry', run_id: 'run-2', run_ids: ['run-2'], retry_of_run_id: 'run-1', user_message_id: 'm1', status: 'queued', event_stream_url: '/api/v1/runs/run-2/turn/stream' } as never)

      renderPage('/agents/a1/chat?session=session-retry')
      const retry = await screen.findByRole('button', { name: /retry turn/i })
      const keyOf = (call: number) => (vi.mocked(agentsApi.retryConversation).mock.calls[call]![2] as { idempotencyKey: string }).idempotencyKey

      fireEvent.click(retry)
      await waitFor(() => expect(agentsApi.retryConversation).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(retry).not.toBeDisabled())
      fireEvent.click(retry)
      await waitFor(() => expect(agentsApi.retryConversation).toHaveBeenCalledTimes(2))
      expect(keyOf(1)).toBe(keyOf(0))

      // After a refusal the next attempt is a new command.
      await waitFor(() => expect(retry).not.toBeDisabled())
      fireEvent.click(retry)
      await waitFor(() => expect(agentsApi.retryConversation).toHaveBeenCalledTimes(3))
      expect(keyOf(2)).not.toBe(keyOf(1))
      await waitFor(() => expect(followMock).toHaveBeenCalledWith('run-2', expect.any(Object)))
      // The Run the retry replaced no longer offers one.
      await waitFor(() => expect(within(screen.getByTestId('conversation-run-controls-run-1')).queryByRole('button', { name: /retry turn/i })).not.toBeInTheDocument())
    })

    it('sends a message whose receipt was lost again under the same key, as one message', async () => {
      const keyOf = (call: number) => (vi.mocked(agentsApi.chat).mock.calls[call]![2] as { idempotencyKey: string }).idempotencyKey
      vi.mocked(agentsApi.chat)
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockImplementationOnce(async (_agentId, _body, options) => {
          options?.onAccepted?.({ ...acceptedDraftTurn, session_id: 'lost-session', run_id: 'lost-run' } as never)
          return { ok: true, session_id: 'lost-session', run_id: 'lost-run', reply: 'Answered once.', assistant_message: null, action_previews: [] } as never
        })
        .mockRejectedValueOnce(new ApiRequestError('A turn is in progress', 409, 'operation_conflict'))
        .mockImplementation(() => new Promise(() => {}))

      renderPage()
      const input = await enabledComposer()
      const submit = async (text: string, calls: number) => {
        fireEvent.change(input, { target: { value: text } })
        fireEvent.keyDown(input, { key: 'Enter' })
        await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(calls))
      }

      // The first message may or may not have reached the server. The draft is kept.
      await submit('Only once, please', 1)
      await screen.findByText('Could not complete')
      await waitFor(() => expect(input).toHaveValue('Only once, please'))
      // Sending it again replays that submission rather than adding a second
      // Run — or, for a first message, a second conversation.
      await submit('Only once, please', 2)
      expect(keyOf(1)).toBe(keyOf(0))
      expect(vi.mocked(agentsApi.chat).mock.calls[1]![1]).toEqual(vi.mocked(agentsApi.chat).mock.calls[0]![1])
      expect(await screen.findByText('Answered once.')).toBeInTheDocument()
      // What the unconfirmed attempt left is replaced, not repeated.
      expect(screen.getAllByText('Only once, please')).toHaveLength(1)
      expect(screen.queryByText('Could not complete')).not.toBeInTheDocument()

      // A refused send recorded nothing: sending the same words again is a new command.
      await submit('And another', 3)
      await screen.findByText('Could not complete')
      await submit('And another', 4)
      expect(keyOf(3)).not.toBe(keyOf(2))
      expect(keyOf(2)).not.toBe(keyOf(1))
    })

    it('keeps the key of each unconfirmed draft when another draft is tried in between', async () => {
      const keyOf = (call: number) => (vi.mocked(agentsApi.chat).mock.calls[call]![2] as { idempotencyKey: string }).idempotencyKey
      const lost = () => new TypeError('Failed to fetch')
      vi.mocked(agentsApi.chat)
        .mockRejectedValueOnce(lost())                                                         // A: outcome unknown
        .mockRejectedValueOnce(lost())                                                         // B: outcome unknown
        .mockRejectedValueOnce(new ApiRequestError('A turn is in progress', 409, 'operation_conflict')) // C: refused
        .mockRejectedValueOnce(lost())                                                         // A again: still unknown
        .mockImplementation(() => new Promise(() => {}))                                       // B again
      // In an existing conversation: a first message admits no other draft until it is confirmed (below).
      renderPage('/agents/a1/chat?session=session-drafts')
      const input = await enabledComposer()
      const submit = async (text: string, calls: number) => {
        await waitFor(() => expect(input).not.toBeDisabled())
        fireEvent.change(input, { target: { value: text } })
        fireEvent.keyDown(input, { key: 'Enter' })
        await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(calls))
      }

      await submit('Draft A', 1)
      await submit('Draft B', 2)
      await submit('Draft C', 3)
      // A was possibly recorded before B and C were tried: sending A again replays A, it does not run A twice.
      await submit('Draft A', 4)
      expect(keyOf(3)).toBe(keyOf(0))
      // And B, possibly recorded too, keeps its own key through all of that.
      await submit('Draft B', 5)
      expect(keyOf(4)).toBe(keyOf(1))
      expect(new Set([keyOf(0), keyOf(1), keyOf(2)]).size).toBe(3)
      // Each resend replaces what its earlier attempt left on screen.
      // (The composer still holds B, whose resend has not been answered.)
      const bubbles = (text: string) => screen.getAllByText(text, { ignore: 'textarea, script, style' })
      expect(bubbles('Draft A')).toHaveLength(1)
      expect(bubbles('Draft B')).toHaveLength(1)
    })

    it('recovers an unconfirmed first message only by sending it again, before any other draft', async () => {
      // A first message whose receipt was lost may have started a conversation. Were another draft accepted
      // meanwhile, the panel would move into that draft's conversation, where the first one no longer matches
      // its key and would run a second time. So nothing else is sent until the first is confirmed.
      const toastError = vi.spyOn(toast, 'error')
      const keyOf = (call: number) => (vi.mocked(agentsApi.chat).mock.calls[call]![2] as { idempotencyKey: string }).idempotencyKey
      vi.mocked(agentsApi.chat)
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockImplementationOnce(async (_agentId, _body, options) => {
          options?.onAccepted?.({ ...acceptedDraftTurn, session_id: 'first-session', run_id: 'first-run' } as never)
          return { ok: true, session_id: 'first-session', run_id: 'first-run', reply: 'Answered A once.', assistant_message: null, action_previews: [] } as never
        })
        .mockImplementation(() => new Promise(() => {}))
      renderPage()
      const input = await enabledComposer()
      const submit = async (text: string) => {
        await waitFor(() => expect(input).not.toBeDisabled())
        fireEvent.change(input, { target: { value: text } })
        fireEvent.keyDown(input, { key: 'Enter' })
      }

      await submit('First A')
      await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(1))
      // The page says what happened and the one way forward.
      expect(await screen.findByText(/without us hearing back/i)).toBeInTheDocument()
      toastError.mockClear()
      await submit('Other B')
      await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/without us hearing back/i)))
      expect(agentsApi.chat).toHaveBeenCalledTimes(1)
      expect(input).toHaveValue('Other B')

      // The same request again, under its key: the server replays A rather than running it twice.
      await submit('First A')
      await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(2))
      expect(keyOf(1)).toBe(keyOf(0))
      expect(vi.mocked(agentsApi.chat).mock.calls[1]![1]).toEqual(vi.mocked(agentsApi.chat).mock.calls[0]![1])
      expect(await screen.findByText('Answered A once.')).toBeInTheDocument()
      await waitFor(() => expect(screen.queryByText(/without us hearing back/i)).not.toBeInTheDocument())

      // Confirmed: B is now sent, into A's conversation, as a new submission.
      await submit('Other B')
      await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(3))
      expect(vi.mocked(agentsApi.chat).mock.calls[2]![1]).toMatchObject({ message: 'Other B', session_id: 'first-session' })
      expect(keyOf(2)).not.toBe(keyOf(0))
      toastError.mockRestore()
    })

    it('refuses a new draft rather than forget an unconfirmed one once the panel holds its limit', async () => {
      const toastError = vi.spyOn(toast, 'error')
      const keyOf = (call: number) => (vi.mocked(agentsApi.chat).mock.calls[call]![2] as { idempotencyKey: string }).idempotencyKey
      vi.mocked(agentsApi.chat).mockRejectedValue(new TypeError('Failed to fetch'))
      renderPage('/agents/a1/chat?session=session-drafts')
      const input = await enabledComposer()
      const submit = async (text: string) => {
        await waitFor(() => expect(input).not.toBeDisabled())
        fireEvent.change(input, { target: { value: text } })
        fireEvent.keyDown(input, { key: 'Enter' })
      }
      for (let index = 0; index < 8; index += 1) {
        await submit(`Unconfirmed ${index}`)
        await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(index + 1))
      }

      // A ninth different submission would need a ninth key: it is not sent, and the draft stays.
      toastError.mockClear()
      await submit('One more')
      await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/may not have arrived/i)))
      expect(agentsApi.chat).toHaveBeenCalledTimes(8)
      expect(input).toHaveValue('One more')
      // None of the eight was forgotten: the oldest is still replayed under its key.
      await submit('Unconfirmed 0')
      await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(9))
      expect(keyOf(8)).toBe(keyOf(0))
      toastError.mockRestore()
    })
  })

  describe('through the real turn stream', () => {
    // `agentsApi.chat` and `runsApi.followTurn` are the API's own code here; only `fetch` is a double.
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    const turnFrame = (runId: string, state: string, text: string) => ({
      schema_version: 'run_turn.v1', run_id: runId, state, source: 'run_events', blocked_on: null, cursor: 1, updated_at: null,
      parts: [{ type: 'text', index: 0, text }],
    })
    /** Sends its frames, then the connection breaks before the server's close arrives. */
    const framesThenBreak = (frames: Array<{ event: string; data: unknown }>) => {
      let sent = false
      return new Response(new ReadableStream({
        pull(controller) {
          if (sent) { controller.error(new TypeError('network error')); return }
          sent = true
          controller.enqueue(new TextEncoder().encode(frames.map(frame => `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`).join('')))
        },
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    const reply = (runId: string, content: string) => ({
      id: `${runId}-reply`, session_id: 'session-live', space_id: 'personal-1', user_id: 'u1', role: 'assistant',
      content, metadata_json: null, parent_message_id: null, run_id: runId, created_at: '2026-11-26T10:00:00.000Z',
    })
    let streams = 0
    const realFetch = globalThis.fetch

    beforeEach(async () => {
      streams = 0
      const conversation = await import('../api/conversation')
      vi.mocked(agentsApi.chat).mockImplementation((agentId, body, options) => conversation.postChatTurn(agentId, body, options))
      followMock.mockImplementation((runId: string, options: Parameters<typeof conversation.followTurn>[1]) => conversation.followTurn(runId, options))
    })
    afterEach(() => { globalThis.fetch = realFetch })

    /**
     * A stream for each Run: the first connection delivers the settled state and then breaks; any
     * further connection is refused, as for a reader who has since lost the Run. Before the fix, that
     * refusal on the reconnect turned the finished turn into a failed one.
     */
    const stubStream = (runId: string, text: string, messages: () => Response) => {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/actions/agent.chat.send')) return json({ status: 'succeeded', data: { ...acceptedDraftTurn, space_id: 'personal-1', session_id: 'session-live', run_id: runId, event_stream_url: `/api/v1/runs/${runId}/turn/stream` } }, 202)
        if (url.endsWith(`/runs/${runId}/turn/stream`)) {
          streams += 1
          return streams > 1
            ? json({ error: { code: 'run_not_found', message: 'Run not found' } }, 404)
            : framesThenBreak([
              { event: 'turn.snapshot', data: { type: 'turn.snapshot', turn: turnFrame(runId, 'working', text) } },
              { event: 'turn.state_changed', data: { type: 'turn.state_changed', run_id: runId, state: 'done', blocked_on: null } },
            ])
        }
        if (url.endsWith(`/sessions/session-live/messages?reply_to_run=${runId}`)) return messages()
        return json({ error: { code: 'not_found', message: 'Not found' } }, 404)
      }) as typeof fetch
    }

    it('keeps a sent turn finished when its stream breaks after the settled frame', async () => {
      stubStream('run-sent', 'Streamed answer', () => json([reply('run-sent', 'Saved answer.')]))
      renderPage()
      const input = await enabledComposer()
      fireEvent.change(input, { target: { value: 'hello' } })
      fireEvent.keyDown(input, { key: 'Enter' })

      expect(await screen.findByText('Saved answer.')).toBeInTheDocument()
      expect(streams).toBe(1)
      expect(screen.queryByText(/could not complete/i)).not.toBeInTheDocument()
      expect(screen.queryByText(/run not found/i)).not.toBeInTheDocument()
    })

    it('keeps a reopened turn finished when its stream breaks after the settled frame', async () => {
      const userMessage = { id: 'm1', role: 'user', content: 'Do the long thing.', metadata_json: null, run_id: 'run-open' }
      messagesMock.mockResolvedValueOnce([userMessage]).mockResolvedValue([userMessage, reply('run-open', 'Saved at last.')])
      turnMock.mockResolvedValue(turnFrame('run-open', 'working', 'Still going'))
      stubStream('run-open', 'Still going', () => json([]))
      renderPage('/agents/a1/chat?session=session-live')

      expect(await screen.findByText('Saved at last.')).toBeInTheDocument()
      expect(streams).toBe(1)
      expect(screen.queryByText(/could not complete/i)).not.toBeInTheDocument()
      expect(screen.queryByText(/run not found/i)).not.toBeInTheDocument()
    })
  })

  it('still shows Thinking after a reload of a conversation whose history has turns', async () => {
    // The indicator asks about *this* turn, not any turn. Once history reads
    // its turns back, an older reply carrying one would otherwise suppress it
    // for every new message — nothing at all between the send and the first
    // frame.
    messagesMock.mockResolvedValue([{
      id: 'm1', role: 'assistant', content: 'Earlier answer.',
      metadata_json: null, run_id: 'run-earlier',
    }])
    turnMock.mockResolvedValue({
      schema_version: 'run_turn.v1', run_id: 'run-earlier', state: 'done',
      source: 'run_events', blocked_on: null, cursor: 0, updated_at: null, parts: [],
    })
    vi.mocked(agentsApi.chat).mockImplementation(() => new Promise(() => {}))

    renderPage('/agents/a1/chat?session=session-with-turns')
    await screen.findByText('Earlier answer.')
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'and now this' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(await screen.findByText('Thinking…')).toBeInTheDocument()
  })

  it('disables the composer when no eligible backend is configured', async () => {
    backendsMock.mockResolvedValue({ options: [], binding: null })
    renderPage()
    expect(await screen.findByText(/no eligible conversation backend/i)).toBeInTheDocument()
    expect(screen.getByPlaceholderText(/ask your assistant/i)).toBeDisabled()
  })

  it('shows the selected eligible backend and enables chat', async () => {
    renderPage()
    expect(await enabledComposer()).toBeEnabled()
    // The backend picker is the shared `Select` (a listbox trigger), so what
    // is selected is what the trigger shows.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /conversation backend/i })).toHaveTextContent('Managed · OpenCode · gpt-test')
    })
  })

  it('restores the session\'s persisted CLI backend binding', async () => {
    backendsMock.mockResolvedValue({ options: [{
      runtime_profile_id: 'runtime-managed',
      name: 'Managed',
      runtime_key: 'opencode',
      model_name: 'gpt-test',
    }, {
      runtime_profile_id: 'runtime-cli',
      name: 'Subscription',
      runtime_key: 'claude_code',
      model_name: null,
    }], binding: {
      runtime_profile_id: 'runtime-cli',
      runtime_key: 'claude_code',
    } })
    renderPage('/agents/a1/chat?session=s1')
    expect(await screen.findByPlaceholderText(/ask your assistant/i)).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /conversation backend/i })).toHaveTextContent('Subscription · Claude Code')
    })
    expect(backendsMock).toHaveBeenCalledWith('a1', expect.objectContaining({
      spaceId: 'personal-1',
      sessionId: 's1',
    }))
  })

  it('waits for backend discovery before auto-sending a Home draft', async () => {
    let resolveBackends!: (value: Awaited<ReturnType<typeof agentsApi.conversationBackends>>) => void
    backendsMock.mockReturnValue(new Promise(resolve => {
      resolveBackends = resolve
    }))
    vi.mocked(agentsApi.chat).mockResolvedValue({
      ok: true,
      session_id: 'session-new',
      run_id: 'run-1',
      reply: 'done',
      assistant_message: null,
      action_previews: [],
    } as never)

    renderPage('/agents/a1/chat?draft=hello')
    expect(agentsApi.chat).not.toHaveBeenCalled()
    resolveBackends({
      options: [{
        runtime_profile_id: 'runtime-1',
        name: 'Managed',
        runtime_key: 'opencode',
        model_name: 'gpt-test',
      }],
      binding: null,
    })

    await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(1))
    expect(agentsApi.chat).toHaveBeenCalledWith(
      'a1',
      expect.objectContaining({
        message: 'hello',
        backend: {
          runtime_profile_id: 'runtime-1',
        },
      }),
      expect.any(Object),
    )
  })

  it('shows an error bubble on ok:false and does not reload history', async () => {
    vi.mocked(agentsApi.chat).mockResolvedValue({
      ok: false,
      error: 'The run failed.',
      error_code: 'run_failed',
      session_id: 'session-new',
      run_id: 'run-1',
    } as never)

    renderPage()
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false })

    // Error bubble must appear.
    expect(await screen.findByText(/could not complete/i)).toBeInTheDocument()
    expect(await screen.findByText(/This request did not finish/)).toBeInTheDocument()
    expect(screen.queryByText(/The run failed\.|run_failed/)).not.toBeInTheDocument()
    // History must NOT be reloaded for a session created during this chat.
    expect(messagesMock).not.toHaveBeenCalledWith('session-new', expect.any(Object))
  })

  it('marks an in-flight partial reply as failed when the stream disconnects', async () => {
    vi.mocked(agentsApi.chat).mockImplementation(async (_agentId, _body, options) => {
      options?.onAccepted?.({
        schema_version: 'chat_turn_accepted.v1',
        session_id: 'session-new',
        run_id: 'run-1',
        user_message_id: 'message-1',
        status: 'queued',
        event_stream_url: '/api/v1/runs/run-1/turn/stream',
        backend: {
          runtime_profile_id: 'runtime-1',
          runtime_key: 'opencode',
        },
      })
      options?.onTurn?.({
        schema_version: 'run_turn.v1',
        run_id: 'run-1',
        state: 'working',
        source: 'run_events',
        parts: [
          { type: 'tool_call', index: 0, call_id: 'c1', name: 'probe_tool',
            kind: null, status: 'succeeded', input: null, output: null },
          { type: 'text', index: 1, text: 'partial reply' },
        ],
        blocked_on: null,
        cursor: 1,
        updated_at: null,
      })
      throw new Error('stream disconnected')
    })

    renderPage()
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false })

    await screen.findByText(/could not complete/i)
    expect(screen.getByText(/partial reply/)).toBeInTheDocument()
    expect(screen.getAllByText(/stream disconnected/)).toHaveLength(1)
    // A break is the third way a turn settles. The partial reply and error
    // remain visible; failed turns retain their steps for diagnosis.
    expect(screen.queryByText(/tool call completed/)).not.toBeInTheDocument()
    expect(screen.getByText('probe_tool')).toBeInTheDocument()
    expect(screen.getByTestId('location')).toHaveTextContent('session=session-new')
  })

  it('keeps completed tools out of a finished reply', async () => {
    vi.mocked(agentsApi.chat).mockImplementation(async (_agentId, _body, options) => {
      options?.onAccepted?.({
        schema_version: 'chat_turn_accepted.v1',
        session_id: 'session-new',
        run_id: 'run-done',
        user_message_id: 'message-1',
        status: 'queued',
        event_stream_url: '/api/v1/runs/run-done/turn/stream',
        backend: { runtime_profile_id: 'runtime-1', runtime_key: 'opencode' },
      })
      options?.onTurn?.({
        schema_version: 'run_turn.v1',
        run_id: 'run-done',
        state: 'working',
        source: 'run_events',
        parts: [{
          type: 'tool_call', index: 0, call_id: 'c1', name: 'search',
          kind: null, status: 'succeeded', input: null, output: null,
        }],
        blocked_on: null,
        cursor: 1,
        updated_at: null,
      })
      return {
        schema_version: 'chat_turn_completion.v1',
        session_id: 'session-new',
        run_id: 'run-done',
        ok: true,
        reply: 'Found three.',
        assistant_message: {
          schema_version: 'assistant_message.v1',
          id: 'message-assistant',
          session_id: 'session-new',
          run_id: 'run-done',
          content: 'Found three.',
          artifact_refs: [],
          tool_call_refs: [],
          created_at: '2026-07-26T10:00:02.000Z',
        },
      }
    })

    renderPage()
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false })

    expect(await screen.findByText('Found three.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /show work/ })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('search')).not.toBeInTheDocument()
  })

  it('keeps the steps on a failed turn, because they are the explanation', async () => {
    vi.mocked(agentsApi.chat).mockImplementation(async (_agentId, _body, options) => {
      options?.onAccepted?.({
        schema_version: 'chat_turn_accepted.v1',
        session_id: 'session-new',
        run_id: 'run-fail',
        user_message_id: 'message-1',
        status: 'queued',
        event_stream_url: '/api/v1/runs/run-fail/turn/stream',
        backend: { runtime_profile_id: 'runtime-1', runtime_key: 'opencode' },
      })
      options?.onTurn?.({
        schema_version: 'run_turn.v1',
        run_id: 'run-fail',
        state: 'working',
        source: 'run_events',
        parts: [{
          type: 'tool_call', index: 0, call_id: 'c1', name: 'write_file',
          kind: null, status: 'failed', input: null, output: null,
        }],
        blocked_on: null,
        cursor: 1,
        updated_at: null,
      })
      return {
        schema_version: 'chat_turn_completion.v1',
        session_id: 'session-new',
        run_id: 'run-fail',
        ok: false,
        error: 'Upstream refused.',
        error_code: 'provider_unavailable',
        assistant_message: null,
      }
    })

    renderPage()
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false })

    // The same bubble carries the failure, and the steps stay — a turn
    // that failed is the one where they matter most.
    expect(await screen.findByText(/This request did not finish/)).toBeInTheDocument()
    expect(screen.queryByText(/Upstream refused|provider_unavailable/)).not.toBeInTheDocument()
    expect(screen.getByText('write_file')).toBeInTheDocument()
    // Still marked as a failure. The badge stays when the turn is kept.
    expect(screen.getByText(/could not complete/i)).toBeInTheDocument()
  })

  it('hands the composer back when a turn blocks, and says where to act', async () => {
    // The decision is made beside the turn, at the existing controls.
    runGetMock.mockResolvedValue({ id: 'run-blocked', space_id: 'personal-1', status: 'waiting_for_review', owner_user_id: 'u1', instructed_by_user_id: 'u1', error_json: { authorization_request_id: 'authorization-1' } })
    authorizationsMock.mockResolvedValue([{ id: 'authorization-1', run_id: 'run-blocked', reason: 'Read the calendar', status: 'pending', instructed_by_user_id: 'u1' }])
    // A blocked turn is waiting on the person. Its request is still open — so
    // the panel cannot resolve it — but the person has to be able to go and
    // approve the thing it is waiting for, which means the composer comes
    // back and the turn says where to go.
    let resume: (() => void) | undefined
    vi.mocked(agentsApi.chat).mockImplementation(async (_agentId, _body, options) => {
      options?.onAccepted?.({
        schema_version: 'chat_turn_accepted.v1',
        session_id: 'session-new',
        run_id: 'run-blocked',
        user_message_id: 'message-1',
        status: 'queued',
        event_stream_url: '/api/v1/runs/run-blocked/turn/stream',
        backend: { runtime_profile_id: 'runtime-1', runtime_key: 'opencode' },
      })
      options?.onTurn?.({
        schema_version: 'run_turn.v1',
        run_id: 'run-blocked',
        state: 'blocked',
        source: 'run_events',
        parts: [],
        blocked_on: 'authorization',
        cursor: 0,
        updated_at: null,
      })
      resume = () => options?.onTurn?.({
        schema_version: 'run_turn.v1',
        run_id: 'run-blocked',
        state: 'working',
        source: 'run_events',
        parts: [{ type: 'text', index: 0, text: 'Carrying on.' }],
        blocked_on: null,
        cursor: 1,
        updated_at: null,
      })
      // Still open: the turn resumes when they decide.
      return new Promise(() => {}) as never
    })

    renderPage()
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false })

    expect(await screen.findByText('approval needed')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Approve authorization' })).toBeEnabled()

    // The turn's request is still open, so a second message would be a second
    // turn against the same conversation. Refused, and said — not silently
    // swallowed at the send guard.
    expect(await screen.findByText(/waiting for your decision/i)).toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText(/ask your assistant/i), { target: { value: 'and another' } })
    fireEvent.keyDown(screen.getByPlaceholderText(/ask your assistant/i), { key: 'Enter', shiftKey: false })
    expect(agentsApi.chat).toHaveBeenCalledTimes(1)
    // No spinner beside it: the turn says for itself that it has stopped,
    // and a "Thinking…" bubble next to that would say the opposite.
    await waitFor(() => {
      expect(screen.queryByText(/thinking/i)).not.toBeInTheDocument()
    })

    // And once it resumes, the composer is still held — the request is open
    // again, so a second message would still be a second turn. Do not treat
    // "open and not blocked" as idle. The note is gone, so only the guard
    // refuses, and a guard the person cannot see is a message that vanishes.
    act(() => { resume?.() })
    await waitFor(() => {
      expect(screen.queryByText(/waiting for your decision/i)).not.toBeInTheDocument()
    })
    fireEvent.change(screen.getByPlaceholderText(/ask your assistant/i), { target: { value: 'once more' } })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  })

  it.each(['done', 'quota', 'failed', 'disconnected'] as const)('preserves the next draft and attachments when the accepted turn is %s', async outcome => {
    let options: Parameters<typeof agentsApi.chat>[2]
    let finish!: (value: unknown) => void
    let fail!: (error: Error) => void
    vi.mocked(agentsApi.chat).mockImplementationOnce((_agentId, _body, callbacks) => {
      options = callbacks
      callbacks?.onAccepted?.(acceptedDraftTurn)
      return new Promise((resolve, reject) => { finish = resolve; fail = reject }) as never
    })
    renderPage()
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'original task' } })
    pasteDraftImage(input, 'submitted.png')
    await screen.findByRole('button', { name: 'Remove submitted.png' })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(1))
    expect(input).toHaveValue('')
    expect(screen.queryByRole('button', { name: 'Remove submitted.png' })).not.toBeInTheDocument()
    expect(vi.mocked(agentsApi.chat).mock.calls[0]?.[1]).toMatchObject({
      message: 'original task', input_parts: [{ media_id: 'submitted.png' }],
    })
    fireEvent.change(input, { target: { value: 'next instruction' } })
    expect(screen.getByRole('button', { name: 'Attach image' })).toBeEnabled()
    pasteDraftImage(input, 'next.png')
    await screen.findByRole('button', { name: 'Remove next.png' })
    await waitFor(() => expect(readConversationDraft('direct:a1::draft-session')).toMatchObject({
      text: 'next instruction', input_parts: [{ media_id: 'next.png' }],
    }))
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()

    await act(async () => {
      if (outcome === 'quota') options?.onTurn?.({
        schema_version: 'run_turn.v1', run_id: 'draft-run', state: 'blocked', blocked_on: 'quota',
        source: 'run_events', cursor: 0, updated_at: null, parts: [],
      })
      else if (outcome === 'disconnected') fail(new Error('connection lost'))
      else finish({ ok: outcome === 'done', session_id: 'draft-session', run_id: 'draft-run',
        reply: 'Finished', error: outcome === 'failed' ? 'Run failed' : undefined, assistant_message: null })
    })
    expect(input).toHaveValue('next instruction')
    expect(screen.getByRole('button', { name: 'Remove next.png' })).toBeInTheDocument()
    expect(readConversationDraft('direct:a1::draft-session')).toMatchObject({
      text: 'next instruction', input_parts: [{ media_id: 'next.png' }],
    })
    expect(readConversationDraft('direct:a1::new')).toBeNull()
  })

  it('recovers an unconfirmed first message from its note after its attachment was removed, keeping the edited draft', async () => {
    // Re-uploading a removed image makes a new reference, so the person could not rebuild the request by hand.
    const keyOf = (call: number) => (vi.mocked(agentsApi.chat).mock.calls[call]![2] as { idempotencyKey: string }).idempotencyKey
    vi.mocked(agentsApi.chat)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockImplementationOnce(async (_agentId, _body, options) => {
        options?.onAccepted?.(acceptedDraftTurn)
        return { ok: true, session_id: 'draft-session', run_id: 'draft-run', reply: 'Answered once.', assistant_message: null, action_previews: [] } as never
      })
    renderPage()
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'original task' } })
    pasteDraftImage(input, 'submitted.png')
    await screen.findByRole('button', { name: 'Remove submitted.png' })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(1))
    const recover = await screen.findByRole('button', { name: 'Send first message again' })

    await waitFor(() => expect(input).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Remove submitted.png' }))
    fireEvent.change(input, { target: { value: 'edited meanwhile' } })
    fireEvent.change(input, { target: { value: 'original task' } })
    pasteDraftImage(input, 'later.png')
    await screen.findByRole('button', { name: 'Remove later.png' })

    fireEvent.click(recover)
    await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(2))
    expect(keyOf(1)).toBe(keyOf(0))
    expect(vi.mocked(agentsApi.chat).mock.calls[1]![1]).toEqual(vi.mocked(agentsApi.chat).mock.calls[0]![1])
    expect(vi.mocked(agentsApi.chat).mock.calls[1]![1]).toMatchObject({ message: 'original task', input_parts: [{ media_id: 'submitted.png' }] })
    expect(await screen.findByText('Answered once.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Send first message again' })).not.toBeInTheDocument())
    // The newer draft keeps even text edited back to the same value.
    expect(input).toHaveValue('original task')
    expect(screen.getByRole('button', { name: 'Remove later.png' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove submitted.png' })).not.toBeInTheDocument()
  })

  it('preserves edits made before acceptance when binding a new Session', async () => {
    let accept!: () => void
    vi.mocked(agentsApi.chat).mockImplementationOnce((_agentId, _body, options) => {
      accept = () => options?.onAccepted?.(acceptedDraftTurn)
      return new Promise(() => {}) as never
    })
    // Binding a Session must not restore an older stored draft over current edits.
    writeConversationDraft({ destination: 'direct:a1::draft-session', text: 'stale draft', input_parts: [] })
    renderPage()
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'original task' } })
    pasteDraftImage(input, 'submitted.png')
    await screen.findByRole('button', { name: 'Remove submitted.png' })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.change(input, { target: { value: 'edited while sending' } })
    pasteDraftImage(input, 'later.png')
    await screen.findByRole('button', { name: 'Remove later.png' })
    expect(screen.getByText(/^sending/i)).toBeVisible()
    act(() => accept())
    expect(screen.queryByText(/^sending/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(screen.getByText('Thinking…')).toBeVisible()
    expect(input).toHaveValue('edited while sending')
    expect(screen.queryByRole('button', { name: 'Remove submitted.png' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove later.png' })).toBeInTheDocument()
    await waitFor(() => expect(readConversationDraft('direct:a1::draft-session')).toMatchObject({
      text: 'edited while sending', input_parts: [{ media_id: 'later.png' }],
    }))
    expect(readConversationDraft('direct:a1::new')).toBeNull()
    expect(screen.getByTestId('location')).toHaveTextContent('session=draft-session')
  })

  it('retains the submitted draft and attachments if admission fails', async () => {
    vi.mocked(agentsApi.chat).mockRejectedValueOnce(new Error('Admission refused'))
    renderPage()
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'retry this draft' } })
    pasteDraftImage(input, 'retry.png')
    await screen.findByRole('button', { name: 'Remove retry.png' })
    fireEvent.keyDown(input, { key: 'Enter' })
    await screen.findByText('Admission refused')
    expect(input).toHaveValue('retry this draft')
    expect(screen.getByRole('button', { name: 'Remove retry.png' })).toBeInTheDocument()
    await waitFor(() => expect(readConversationDraft('direct:a1::new')).toMatchObject({
      text: 'retry this draft', input_parts: [{ media_id: 'retry.png' }],
    }))
  })

  it('keeps a next-draft upload in flight when the submitted message is accepted', async () => {
    let accept!: () => void
    let finishUpload!: (media: Awaited<ReturnType<typeof conversationInputApi.uploadImage>>) => void
    vi.mocked(agentsApi.chat).mockImplementationOnce((_agentId, _body, options) => {
      accept = () => options?.onAccepted?.(acceptedDraftTurn)
      return new Promise(() => {}) as never
    })
    renderPage()
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'original task' } })
    pasteDraftImage(input, 'submitted.png')
    await screen.findByRole('button', { name: 'Remove submitted.png' })
    fireEvent.keyDown(input, { key: 'Enter' })
    vi.mocked(conversationInputApi.uploadImage).mockImplementationOnce(() => new Promise(resolve => { finishUpload = resolve }))
    pasteDraftImage(input, 'uploading.png')
    await screen.findByRole('progressbar', { name: 'Uploading uploading.png' })
    act(() => accept())
    expect(input).toHaveValue('')
    expect(screen.queryByRole('button', { name: 'Remove submitted.png' })).not.toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Uploading uploading.png' })).toBeInTheDocument()
    await act(async () => finishUpload({
      media_id: 'uploading.png', filename: 'uploading.png', media_type: 'image/png', byte_size: 4,
      sha256: 'a'.repeat(64), expires_at: new Date().toISOString(),
    }))
    expect(screen.getByRole('button', { name: 'Remove uploading.png' })).toBeInTheDocument()
    await waitFor(() => expect(readConversationDraft('direct:a1::draft-session')).toMatchObject({
      input_parts: [{ media_id: 'uploading.png' }],
    }))
  })

  it('restores the saved next draft with its validated attachments', async () => {
    writeConversationDraft({ destination: 'direct:a1::draft-session', text: 'recovered draft', input_parts: [{
      kind: 'image', media_id: 'saved-image', filename: 'saved.png', media_type: 'image/png', byte_size: 4, sha256: 'a'.repeat(64),
    }] })
    renderPage('/agents/a1/chat?session=draft-session')
    const input = await enabledComposer()
    await waitFor(() => expect(input).toHaveValue('recovered draft'))
    expect(screen.getByRole('button', { name: 'Remove saved.png' })).toBeInTheDocument()
  })

  it.each(['text', 'attachments', 'both'] as const)('preserves edits to %s while saved attachments are being validated', async edited => {
    let validate!: (blob: Blob) => void
    vi.mocked(conversationInputApi.imageBlob).mockImplementationOnce(() => new Promise(resolve => { validate = resolve }))
    writeConversationDraft({ destination: 'direct:a1::draft-session', text: 'saved draft', input_parts: [{
      kind: 'image', media_id: 'saved-image', filename: 'saved.png', media_type: 'image/png', byte_size: 4, sha256: 'a'.repeat(64),
    }] })
    renderPage('/agents/a1/chat?session=draft-session')
    const input = await enabledComposer()
    if (edited !== 'attachments') fireEvent.change(input, { target: { value: 'new draft' } })
    if (edited !== 'text') {
      pasteDraftImage(input, 'new.png')
      await screen.findByRole('button', { name: 'Remove new.png' })
    }
    await act(async () => validate(new Blob()))
    expect(input).toHaveValue(edited === 'attachments' ? 'saved draft' : 'new draft')
    expect(screen.getByRole('button', { name: edited === 'text' ? 'Remove saved.png' : 'Remove new.png' })).toBeInTheDocument()
    if (edited !== 'text') expect(screen.queryByRole('button', { name: 'Remove saved.png' })).not.toBeInTheDocument()
    await waitFor(() => expect(readConversationDraft('direct:a1::draft-session')).toMatchObject({
      text: edited === 'attachments' ? 'saved draft' : 'new draft',
      input_parts: [{ media_id: edited === 'text' ? 'saved-image' : 'new.png' }],
    }))
  })

  it.each([false, true])('preserves the draft and send guard after a quota hold, with a newer send: %s', async sendDuringWait => {
    let finishOld: ((value: unknown) => void) | undefined
    let reportQuota: (() => void) | undefined
    vi.mocked(agentsApi.chat).mockImplementationOnce(async (_agentId, _body, options) => {
      options?.onAccepted?.({ schema_version: 'chat_turn_accepted.v1', session_id: 'quota-session', run_id: 'quota-run',
        user_message_id: 'quota-message', status: 'queued', event_stream_url: '/api/v1/runs/quota-run/turn/stream',
        backend: { runtime_profile_id: 'runtime-1', runtime_key: 'opencode' } })
      reportQuota = () => options?.onTurn?.({ schema_version: 'run_turn.v1', run_id: 'quota-run', state: 'blocked',
        source: 'run_events', blocked_on: 'quota', cursor: 0, updated_at: null, parts: [] })
      reportQuota()
      return new Promise(resolve => { finishOld = resolve as typeof finishOld }) as never
    }).mockImplementationOnce(async () => new Promise(() => {}) as never)
    renderPage()
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'original task' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false })
    expect(await screen.findByText('waiting for quota or a continuation choice')).toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText(/ask your assistant/i), { target: { value: 'new draft' } })
    act(() => reportQuota?.())
    expect(screen.getByPlaceholderText(/ask your assistant/i)).toHaveValue('new draft')
    if (sendDuringWait) {
      fireEvent.keyDown(screen.getByPlaceholderText(/ask your assistant/i), { key: 'Enter', shiftKey: false })
      await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(2))
      fireEvent.change(screen.getByPlaceholderText(/ask your assistant/i), { target: { value: 'newer unsent draft' } })
    }
    await act(async () => finishOld?.({ ok: true, session_id: 'quota-session', run_id: 'quota-run', reply: 'Old work finished', assistant_message: null }))
    expect(screen.getByPlaceholderText(/ask your assistant/i)).toHaveValue(sendDuringWait ? 'newer unsent draft' : 'new draft')
    if (!sendDuringWait) fireEvent.keyDown(screen.getByPlaceholderText(/ask your assistant/i), { key: 'Enter', shiftKey: false })
    await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledTimes(2))
    expect(vi.mocked(agentsApi.chat).mock.calls[1]?.[1]).toMatchObject({ message: 'new draft', session_id: 'quota-session' })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  })

  it('loads persisted messages when opened with a session query param', async () => {
    messagesMock.mockResolvedValue([
      {
        id: 'm1',
        session_id: 's1',
        space_id: 'personal-1',
        user_id: 'u1',
        role: 'user',
        content: 'What did we decide?',
        metadata_json: null,
        created_at: '',
      },
      {
        id: 'm2',
        session_id: 's1',
        space_id: 'personal-1',
        user_id: 'u1',
        role: 'assistant',
        content: 'We moved chat turns to TS.',
        metadata_json: null,
        created_at: '',
      },
    ])

    renderPage('/agents/a1/chat?session=s1')

    expect(await screen.findByText('What did we decide?')).toBeInTheDocument()
    expect(screen.getByText('We moved chat turns to TS.')).toBeInTheDocument()
    expect(messagesMock).toHaveBeenCalledWith('s1', expect.any(Object))
  })

  it('does not show a direct-chat card that names somebody else as its decider', async () => {
    // An Agent's persona is its owner's alone (ADR 0003 §5), and direct chat
    // is the other surface that renders these cards. A card whose Accept can
    // only refuse is worse than no card.
    messagesMock.mockResolvedValue([
      {
        id: 'm1',
        session_id: 's1',
        space_id: 'personal-1',
        user_id: null,
        role: 'assistant',
        content: 'I would change how I answer.',
        metadata_json: {
          action_previews: [
            {
              action_id: 'memory.remember',
              status: 'proposed',
              proposal_id: 'proposal-persona',
              proposal_type: 'memory_create',
              title: 'Change what I have become',
              summary: null,
              risk_level: 'low',
              decidable_by_user_id: 'someone-else',
            },
            {
              action_id: 'inquiry.create_thread',
              status: 'proposed',
              proposal_id: 'proposal-open',
              proposal_type: 'inquiry_thread_create',
              title: 'Open a question about caching',
              summary: null,
              risk_level: 'low',
            },
          ],
        },
        created_at: '',
      },
    ])

    renderPage('/agents/a1/chat?session=s1')

    expect(await screen.findByText('I would change how I answer.')).toBeInTheDocument()
    // The one anybody may decide is still there.
    expect(screen.getByText('Open a question about caching')).toBeInTheDocument()
    expect(screen.queryByText('Change what I have become')).not.toBeInTheDocument()
  })

  it('keeps an accepted proposal visible in direct chat through the shared card', async () => {
    messagesMock.mockResolvedValue([{
      id: 'm-accepted', session_id: 's1', space_id: 'personal-1', user_id: null,
      role: 'assistant', content: 'The proposal was accepted.',
      metadata_json: { action_previews: [{
        action_id: 'project.propose_definition', status: 'proposed',
        proposal_id: 'proposal-accepted', title: 'Project definition',
      }] },
      created_at: '',
    }])
    proposalGetMock.mockResolvedValue({ status: 'accepted' })

    renderPage('/agents/a1/chat?session=s1')

    expect(await screen.findByText('Accepted')).toBeInTheDocument()
    expect(screen.getByText('Project definition')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Review proposal' })).toBeInTheDocument()
    expect(proposalGetMock).toHaveBeenCalledWith('proposal-accepted', expect.any(Object))
  })

  it.each(['off','read','write'])('offers direct workspace restore only when Notes are off (%s)', async mode => {
    getMock.mockResolvedValue({...agent,agent_kind:'standard',note_grant:{mode,folder_id:null,revision:1}})
    backendsMock.mockResolvedValue({ options: [{
      runtime_profile_id: 'runtime-host',
      name: 'Host runtime',
      runtime_key: 'claude_code',
      model_name: null,
      usable: true,
      host_bound: true,
      host_id: 'host-1',
      workspace_mode: 'managed',
      host_name: 'Workstation',
      host_online: true,
      host_owner_is_me: true,
    }], binding: null })
    hostsMock.mockResolvedValue({ items: [{ id: 'host-1', owner_user_id: 'u1', name: 'Workstation', status: 'online', managed_workspaces_json: [{
      agent_id: 'a1', container_kind: 'direct', container_id: 'u1', archived_available: true,
    }] }] })
    vi.mocked(agentsApi.chat).mockResolvedValue({ ok: true, session_id: 's2', run_id: 'r2', reply: 'restored', assistant_message: null, action_previews: [] } as never)

    renderPage()
    if (mode !== 'off') {
      await enabledComposer()
      expect(screen.queryByLabelText(/restore previous managed workspace/i)).toBeNull()
      return
    }
    const restore = await screen.findByLabelText(/restore previous managed workspace/i)
    fireEvent.click(restore)
    const input = await enabledComposer()
    fireEvent.change(input, { target: { value: 'continue' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false })
    await waitFor(() => expect(agentsApi.chat).toHaveBeenCalledWith('a1', expect.objectContaining({ restore_workspace: true }), expect.any(Object)))
    expect(screen.getByText(/Managed workspace on Workstation/)).toBeInTheDocument()
  })
  it('in a Project conversation, offers no restore of the person\'s direct workspace and resets only that conversation', async () => {
    backendsMock.mockResolvedValue({ options: [{
      runtime_profile_id: 'runtime-host', name: 'Host runtime', runtime_key: 'claude_code', model_name: null, usable: true,
      host_bound: true, host_id: 'host-1', workspace_mode: 'managed', host_name: 'Workstation', host_online: true, host_owner_is_me: true,
    }], binding: null })
    // The person's own direct container has an archive; a Project conversation is not that container.
    hostsMock.mockResolvedValue({ items: [{ id: 'host-1', owner_user_id: 'u1', name: 'Workstation', status: 'online', managed_workspaces_json: [{
      agent_id: 'a1', container_kind: 'direct', container_id: 'u1', archived_available: true,
    }] }] })
    messagesMock.mockResolvedValue([])
    vi.mocked(agentsApi.resetContext).mockResolvedValue({ agent_id: 'a1', session_reset: true, thread_id: 't1', workspace_mode: 'managed' } as never)
    getMock.mockResolvedValue(agent)
    render(
      <MemoryRouter future={routerFuture}>
        <ChatPanel agent={agent as never} projectId="project-1" initialSessionId="s-project" />
      </MemoryRouter>,
    )
    expect(await screen.findByText(/Managed workspace on Workstation/)).toBeInTheDocument()
    expect(screen.queryByLabelText(/restore previous managed workspace/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reset context' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Reset context' }))
    await waitFor(() => expect(agentsApi.resetContext).toHaveBeenCalledWith('a1', expect.objectContaining({ sessionId: 's-project' })))
  })
  it('outside a Project, resets the open conversation by its Session so the server picks the Host thread its turns use', async () => {
    backendsMock.mockResolvedValue({ options: [{
      runtime_profile_id: 'runtime-host', name: 'Host runtime', runtime_key: 'claude_code', model_name: null, usable: true,
      host_bound: true, host_id: 'host-1', workspace_mode: 'managed', host_name: 'Workstation', host_online: true, host_owner_is_me: true,
    }], binding: null })
    hostsMock.mockResolvedValue({ items: [{ id: 'host-1', owner_user_id: 'u1', name: 'Workstation', status: 'online', managed_workspaces_json: [] }] })
    messagesMock.mockResolvedValue([])
    vi.mocked(agentsApi.resetContext).mockResolvedValue({ agent_id: 'a1', session_reset: true, thread_id: 't-own', workspace_mode: 'managed' } as never)
    getMock.mockResolvedValue(agent)
    render(
      <MemoryRouter future={routerFuture}>
        <ChatPanel agent={agent as never} initialSessionId="s-direct" />
      </MemoryRouter>,
    )
    expect(await screen.findByText(/Managed workspace on Workstation/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reset context' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Reset context' }))
    await waitFor(() => expect(agentsApi.resetContext).toHaveBeenCalledWith('a1', expect.objectContaining({ sessionId: 's-direct' })))
  })
  it('outside a Project with no conversation open yet, resets the person\'s direct Host thread', async () => {
    backendsMock.mockResolvedValue({ options: [{
      runtime_profile_id: 'runtime-host', name: 'Host runtime', runtime_key: 'claude_code', model_name: null, usable: true,
      host_bound: true, host_id: 'host-1', workspace_mode: 'managed', host_name: 'Workstation', host_online: true, host_owner_is_me: true,
    }], binding: null })
    hostsMock.mockResolvedValue({ items: [{ id: 'host-1', owner_user_id: 'u1', name: 'Workstation', status: 'online', managed_workspaces_json: [] }] })
    vi.mocked(agentsApi.resetContext).mockResolvedValue({ agent_id: 'a1', session_reset: true, thread_id: 't-direct', workspace_mode: 'managed' } as never)
    getMock.mockResolvedValue(agent)
    render(
      <MemoryRouter future={routerFuture}>
        <ChatPanel agent={agent as never} />
      </MemoryRouter>,
    )
    expect(await screen.findByText(/Managed workspace on Workstation/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reset context' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Reset context' }))
    await waitFor(() => expect(agentsApi.resetContext).toHaveBeenCalled())
    const calls = vi.mocked(agentsApi.resetContext).mock.calls
    expect(calls[calls.length - 1]?.[1]).not.toHaveProperty('sessionId')
  })
})
