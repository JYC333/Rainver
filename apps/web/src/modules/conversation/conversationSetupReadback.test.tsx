import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ConversationScope } from './ConversationScope'
import { ConversationExecutionPreflight } from './ConversationExecutionPreflight'
import { DRAFT_SETUP_REPLAY_WINDOW_MS } from './draftSetupKey'
import type { RoomDetail } from '../../types/api'

// The real Web API client (`roomsApi.createConversation`) over a stubbed HTTP
// server: the create command and the read of what it created are two requests.
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user-1' }) }))

const detail = {
  viewer_can_write: true,
  room: { id: 'room-1', project_id: 'project-1' },
  agent_members: [{ role: 'manager', agent_id: 'agent-1', agent_name: 'Project Agent', agent_kind: 'system_assistant' }],
} as unknown as RoomDetail

/** `drop`: the connection fails before the server sees the request; `lost`: the server does what was asked, and its answer is lost. */
type Answer = number | 'drop' | 'lost'
type ReadAnswer = number | 'drop'
/**
 * The server: `room.conversation.create` makes one conversation per
 * idempotency key and answers a repeated key with the one it made; the read
 * of a conversation answers as the person's access says.
 */
function server() {
  const sessions = new Map<string, string>()
  const posts: Array<string | null> = []
  const reads: string[] = []
  const unexpected: string[] = []
  const create: Answer[] = []
  const read: ReadAnswer[] = []
  /** One-shot gates: the next create command, or the next read of the Room's roster, waits until its gate opens. */
  const hold: { create?: Promise<void>; roster?: Promise<void> } = {}
  const rosterReads: number[] = []
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const refusal = (status: number) => json(status, { error: { code: status === 503 ? 'unavailable' : 'not_found', message: `Answered ${status}` } })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = String(url)
    if (init.method === 'POST' && path === '/api/v1/actions/room.conversation.create') {
      const key = new Headers(init.headers).get('Idempotency-Key')
      posts.push(key)
      const answer = create.shift() ?? 200
      const gate = hold.create
      delete hold.create
      if (gate) await gate
      if (answer === 'drop') throw new TypeError('Failed to fetch')
      if (answer !== 200 && answer !== 'lost') return refusal(answer)
      let session = sessions.get(key!)
      if (!session) { session = `conv-${sessions.size + 1}`; sessions.set(key!, session) }
      if (answer === 'lost') throw new TypeError('Failed to fetch')
      return json(200, { status: 'succeeded', data: { id: 'room-1', space_id: 'space-b', room_id: 'room-1', session_id: session } })
    }
    const conversation = /^\/api\/v1\/rooms\/room-1\/conversations\/([^/]+)\/messages\?/.exec(path)
    if (init.method === 'GET' && conversation) {
      reads.push(conversation[1]!)
      const answer = read.shift() ?? 200
      if (answer === 'drop') throw new TypeError('Failed to fetch')
      if (answer !== 200) return refusal(answer)
      return json(200, { items: [], task_group_ids: [], limit: 1, offset: 0, conversation: { id: conversation[1], room_id: 'room-1', title: null } })
    }
    if (init.method === 'GET' && path === '/api/v1/rooms/room-1') {
      rosterReads.push(1)
      const gate = hold.roster
      delete hold.roster
      if (gate) await gate
      return json(200, detail)
    }
    unexpected.push(`${init.method} ${path}`)
    return refusal(404)
  }))
  return { sessions, posts, reads, unexpected, create, read, hold, rosterReads }
}

let now: ReturnType<typeof vi.spyOn>
const t0 = Date.UTC(2026, 11, 1)
beforeEach(() => {
  sessionStorage.clear()
  now = vi.spyOn(Date, 'now').mockReturnValue(t0)
})
afterEach(() => {
  now.mockRestore()
  vi.unstubAllGlobals()
})

function panel(created: (conversation: { id: string }) => void, draftId = 'draft-1') {
  return <MemoryRouter><ConversationScope spaceId="space-b" actionUserId="user-1"><ConversationExecutionPreflight
    projectId="project-1" roomId="room-1" sessionId={null} draftId={draftId} detail={detail} onConversationCreated={created} /></ConversationScope></MemoryRouter>
}
async function open(created: (conversation: { id: string }) => void, draftId?: string) {
  const view = render(panel(created, draftId))
  fireEvent.click(await screen.findByRole('button', { name: /Conversation settings ·/ }))
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Runtime environment' }), { button: 0, ctrlKey: false })
  return view
}
async function configure(button = 'Configure conversation') {
  const target = screen.getByRole('button', { name: button })
  await waitFor(() => expect(target).toBeEnabled())
  fireEvent.click(target)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  await waitFor(() => expect(screen.getByRole('button', { name: 'Configure conversation' })).toBeEnabled())
}

it('reads the conversation a confirmed create made again, whatever its read answered, and never creates a second', async () => {
  const http = server()
  const created = vi.fn()
  await open(created)
  // The create answers; reading what it made is refused (404), then fails for the moment, then is dropped.
  http.read.push(404, 503, 'drop')
  await configure()
  expect(http.posts).toHaveLength(1)
  expect(http.reads).toEqual(['conv-1'])
  expect(screen.getByRole('alert')).toHaveTextContent('already created a conversation')
  // Nothing of it is shown or taken up while the person cannot read it.
  expect(created).not.toHaveBeenCalled()

  await configure()
  await configure()
  expect(http.posts).toHaveLength(1)
  expect(http.reads).toEqual(['conv-1', 'conv-1', 'conv-1'])
  expect(created).not.toHaveBeenCalled()

  // Long past the window the server replays a create in: still only the read, never the command again.
  now.mockReturnValue(t0 + DRAFT_SETUP_REPLAY_WINDOW_MS + 60_000)
  // Access is back: the ordinary setup opens the conversation it already made.
  await configure()
  await waitFor(() => expect(created).toHaveBeenCalledWith(expect.objectContaining({ id: 'conv-1' })))
  expect(http.posts).toHaveLength(1)
  expect(http.reads).toEqual(['conv-1', 'conv-1', 'conv-1', 'conv-1'])
  expect([...http.sessions.values()]).toEqual(['conv-1'])
  expect(http.unexpected).toEqual([])
})

it('asks anew only when the create itself was refused, and repeats its key when its answer was lost or failed for the moment', async () => {
  const http = server()
  const created = vi.fn()
  await open(created)
  // Refused outright: nothing was made under that key, so the next setup is a new request.
  http.create.push(403)
  await configure()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  // Its answer is lost, then the server fails for the moment: the same request under the same key.
  http.create.push('drop', 503)
  await configure()
  await configure()
  await configure()
  await waitFor(() => expect(created).toHaveBeenCalledWith(expect.objectContaining({ id: 'conv-1' })))
  expect(http.posts).toHaveLength(4)
  expect(http.posts[1]).not.toBe(http.posts[0])
  expect(http.posts[2]).toBe(http.posts[1])
  expect(http.posts[3]).toBe(http.posts[1])
  expect([...http.sessions.values()]).toEqual(['conv-1'])
  expect(http.reads).toEqual(['conv-1'])
})

it('sets a draft up as a new conversation only on the person’s explicit choice after its created conversation could not be read', async () => {
  const http = server()
  const created = vi.fn()
  const view = await open(created)
  http.read.push(404)
  await configure()
  expect(http.posts).toHaveLength(1)
  // A reload of the same draft still knows what its setup made.
  view.unmount()
  await open(created)
  http.read.push(404)
  await configure()
  expect(http.posts).toHaveLength(1)
  expect(http.reads).toEqual(['conv-1', 'conv-1'])

  fireEvent.click(screen.getByRole('button', { name: 'Set up as a new conversation' }))
  await waitFor(() => expect(created).toHaveBeenCalledWith(expect.objectContaining({ id: 'conv-2' })))
  expect(http.posts).toHaveLength(2)
  expect(http.posts[1]).not.toBe(http.posts[0])
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('still asks nothing for an unconfirmed setup past the replay window until the person chooses', async () => {
  const http = server()
  const created = vi.fn()
  await open(created)
  http.create.push('drop')
  await configure()
  now.mockReturnValue(t0 + DRAFT_SETUP_REPLAY_WINDOW_MS)
  await configure()
  expect(screen.getByRole('alert')).toHaveTextContent('may already have become a conversation')
  expect(http.posts).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Set up as a new conversation' }))
  await waitFor(() => expect(created).toHaveBeenCalled())
  expect(http.posts).toHaveLength(2)
  expect(http.posts[1]).not.toBe(http.posts[0])
})

it('keeps the key of a setup whose answer was lost when asking again is refused, and answers with that conversation once access is back', async () => {
  const http = server()
  const created = vi.fn()
  await open(created)
  // The server made the conversation, but its answer was lost; asking again under the same key is refused meanwhile.
  http.create.push('lost', 404)
  await configure()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  await configure()
  // The refusal of the replay says nothing of what the first request made.
  expect(screen.getByRole('alert')).toHaveTextContent('may already have created a conversation, and asking again was refused')
  expect(created).not.toHaveBeenCalled()
  // Access is back: the ordinary setup asks under the same key and the server answers with what it made.
  await configure()
  await waitFor(() => expect(created).toHaveBeenCalledWith(expect.objectContaining({ id: 'conv-1' })))
  expect(http.posts).toHaveLength(3)
  expect(new Set(http.posts).size).toBe(1)
  expect([...http.sessions.values()]).toEqual(['conv-1'])
  expect(http.reads).toEqual(['conv-1'])
  expect(http.unexpected).toEqual([])
})

it('asks under a new key after a refused replay only on the person’s explicit choice, and asks nothing once the replay window is over', async () => {
  const http = server()
  const created = vi.fn()
  await open(created)
  http.create.push('lost', 403)
  await configure()
  await configure()
  expect(http.posts).toHaveLength(2)
  // The kept key still runs out like any other whose answer never arrived.
  now.mockReturnValue(t0 + DRAFT_SETUP_REPLAY_WINDOW_MS)
  await configure()
  expect(screen.getByRole('alert')).toHaveTextContent('may already have become a conversation')
  expect(http.posts).toHaveLength(2)
  fireEvent.click(screen.getByRole('button', { name: 'Set up as a new conversation' }))
  await waitFor(() => expect(created).toHaveBeenCalledWith(expect.objectContaining({ id: 'conv-2' })))
  expect(http.posts).toHaveLength(3)
  expect(http.posts[1]).toBe(http.posts[0])
  expect(http.posts[2]).not.toBe(http.posts[0])
})

it('keeps a create’s answer for the draft and key that asked the moment it arrives, whatever is left unfinished after it', async () => {
  const http = server()
  const created = vi.fn()
  const view = await open(created)
  // The command and the read of what it made answer; the roster read after them does not before the person leaves the draft.
  let releaseRoster!: () => void
  http.hold.roster = new Promise<void>(resolve => { releaseRoster = resolve })
  fireEvent.click(screen.getByRole('button', { name: 'Configure conversation' }))
  await waitFor(() => expect(http.rosterReads.length).toBeGreaterThan(0))
  expect(http.posts).toHaveLength(1)
  expect(http.reads).toEqual(['conv-1'])
  view.unmount()
  releaseRoster()
  expect(created).not.toHaveBeenCalled()

  // Back on the same draft, long past the window a lost answer is replayed in: only the read runs again.
  now.mockReturnValue(t0 + DRAFT_SETUP_REPLAY_WINDOW_MS + 60_000)
  await open(created)
  await configure()
  await waitFor(() => expect(created).toHaveBeenCalledWith(expect.objectContaining({ id: 'conv-1' })))
  expect(http.posts).toHaveLength(1)
  expect(http.reads).toEqual(['conv-1', 'conv-1'])
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(http.unexpected).toEqual([])
})

it('keeps a late answer for the draft that asked, never for the draft shown when it arrives', async () => {
  const http = server()
  const created = vi.fn()
  const view = await open(created, 'draft-1')
  let answer!: () => void
  http.hold.create = new Promise<void>(resolve => { answer = resolve })
  fireEvent.click(screen.getByRole('button', { name: 'Configure conversation' }))
  await waitFor(() => expect(http.posts).toHaveLength(1))
  view.unmount()

  // Another draft is shown when the first draft's answer arrives.
  const other = await open(created, 'draft-2')
  await act(async () => { answer(); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(created).not.toHaveBeenCalled()
  await configure()
  await waitFor(() => expect(created).toHaveBeenCalledWith(expect.objectContaining({ id: 'conv-2' })))
  expect(http.posts).toHaveLength(2)
  expect(http.posts[1]).not.toBe(http.posts[0])
  other.unmount()

  // The first draft only reads what its own setup made.
  created.mockClear()
  await open(created, 'draft-1')
  await configure()
  await waitFor(() => expect(created).toHaveBeenCalledWith(expect.objectContaining({ id: 'conv-1' })))
  expect(http.posts).toHaveLength(2)
  // The first read is the left draft's own, after its answer: nothing of it was opened.
  expect(http.reads).toEqual(['conv-1', 'conv-2', 'conv-1'])
  expect([...http.sessions.values()]).toEqual(['conv-1', 'conv-2'])
})
