import {AGENT_OPERATION_SCHEMAS} from '@rainver/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import { flushSync } from 'react-dom'
import { ConversationSurface } from '../../conversation/ConversationSurface'
import AgentGroupsPage from '../AgentGroupsPage'
import {
  ApiRequestError,
  agentsApi,
  conversationInputApi,
  hostsApi,
  projectFoldersApi,
  projectsApi,
  proposalsApi,
  roomsApi,
  runsApi,
  sessionsApi,
  spacesApi, runtimeContextApi } from '../../../api/client'
import type { AgentOut, Project, Room, RoomConversation, RoomDetail, RoomDiscussion, RoomMessage, Run, RunTurn, TurnPart } from '../../../types/api'

/** A turn in progress, for the stream mock. */
async function openEnvironmentSettings() {
  fireEvent.click(await screen.findByRole('button', { name: /Conversation settings ·/ }))
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Runtime environment' }), { button: 0, ctrlKey: false })
}
async function configureConversation() {
  await openEnvironmentSettings()
  const configure=screen.getByRole('button', { name: 'Configure conversation' })
  await waitFor(()=>expect(configure).toBeEnabled())
  fireEvent.click(configure)
  await waitFor(() => expect(roomsApi.createConversation).toHaveBeenCalled())
  // Setup stays open after creation so the person can continue configuring it.
  fireEvent.click(await screen.findByRole('button', { name: 'Close' }))
}

function workingTurn(runId: string, parts: TurnPart[]): RunTurn {
  return {
    schema_version: 'run_turn.v1',
    run_id: runId,
    state: 'working',
    source: 'run_events',
    parts,
    blocked_on: null,
    cursor: parts.length,
    updated_at: null,
  }
}

/** A turn as read back, for the read-once mock. */
function doneTurn(runId: string, parts: TurnPart[]): RunTurn {
  return { ...workingTurn(runId, parts), state: 'done' }
}

const mockedSpaceContext = vi.hoisted(() => ({ activeSpaceId: 'space-1', userId: 'user-1' }))

vi.mock('../../../api/client', async () => {
  const { ApiRequestError } = await import('../../../test/apiClientMock')
  return {
  ApiRequestError,
  conversationInputApi: { imageBlob: vi.fn() },
  // One shared knowledge retrieval switch per Conversation, initially off.
  runtimeContextApi: {
    retrievalSwitch: vi.fn(async () => ({ work_context_scope_id: 'scope-1', enabled: false, preferred_domains: [], setup_version: null })),
    setRetrievalSwitch: vi.fn(),
  },
  agentsApi: { saveConversationSessionConfig: vi.fn(async (_agent, data) => ({ session_config: data.session_config })), list: vi.fn(), conversationBackends: vi.fn(), listRuntimeProfiles: vi.fn() },
  projectsApi: { list: vi.fn(), getOverview: vi.fn(), readers: vi.fn(), hostExecutionTargets: vi.fn(), rooms: vi.fn(), conversations: vi.fn() },
  hostsApi: { listRuntimeDefinitions: vi.fn() },
  projectFoldersApi: { list: vi.fn(), listExecutionReady: vi.fn() },
  roomsApi: {
    list: vi.fn(),
    get: vi.fn(),
    attachReferences: vi.fn(),
    conversations: vi.fn(),
    createConversation: vi.fn(),
    deleteConversation: vi.fn(),
    restoreDeletedConversation: vi.fn(),
    setConversationArchived: vi.fn(),
    messages: vi.fn(),
    create: vi.fn(),
    sendMessage: vi.fn(),
    retryMessage: vi.fn(),
    withdrawQueuedMessage: vi.fn(),
    continueAfterProposal: vi.fn(),
    openDiscussion: vi.fn(),
    discussions: vi.fn(),
    stopDiscussion: vi.fn(),
    extendDiscussion: vi.fn(),
    discussion: vi.fn(),
    conversationQuota: vi.fn(),
    continuePastQuota: vi.fn(),
    agentCandidates: vi.fn(),
    addAgent: vi.fn(),
    addAgentPreset: vi.fn(),
    removeAgent: vi.fn(),
    invitations: vi.fn(),
    inviteUser: vi.fn(),
    decideInvitation: vi.fn(),
    removeUser: vi.fn(),
    transferOwner: vi.fn(),
    claimOwner: vi.fn(),
    resetAgentContext: vi.fn(),
    summarizeAgentContext: vi.fn(),
    restartFromSummary: vi.fn(),
  },
  sessionsApi: {
    executionContext: vi.fn(),
    initializeExecution: vi.fn(),
    mutateExecutionAttachments: vi.fn(),
  },
  runsApi: { get: vi.fn(), streamTurn: vi.fn(), turn: vi.fn(), liveInputOutcome: vi.fn(async () => 'pending'), authorizationRequests: vi.fn().mockResolvedValue([]), artifacts: vi.fn(async () => ({ items: [], total: 0, limit: 50, offset: 0 })) },
  // Conversation pending workspace work: none unless a test says otherwise.
  agentWorkspacesApi: { conversationChanges: vi.fn(async () => ({ items: [] })) },
  spacesApi: { members: vi.fn() },
  proposalsApi: { get: vi.fn(), accept: vi.fn(), reject: vi.fn() },
  }
})

// The editor itself is covered by `RoomMessageComposer.test.tsx`. jsdom cannot
// type into TipTap. This stand-in is what lets a send be exercised here.
vi.mock('../RoomMessageComposer', async () => {
  const { useEffect, useRef } = await import('react')
  // The real value shape and route helpers; only the editor is stood in for.
  const actual = await vi.importActual<typeof import('../RoomMessageComposer')>('../RoomMessageComposer')
  type Value = ReturnType<typeof actual.emptyRoomMessageComposerValue>
  const textValue = (text: string): Value => ({ ...actual.emptyRoomMessageComposerValue(), text })
  return {
    emptyRoomMessageComposerValue: actual.emptyRoomMessageComposerValue,
    roomMessageRoute: actual.roomMessageRoute,
    roomMessageRecipientIds: actual.roomMessageRecipientIds,
    // Reflects `value` as well as reporting changes: a seeded draft arrives
    // through that prop, so a write-only stand-in could not see one. Clears on
    // a new `resetToken` and fills from `restore`, as the editor does.
    RoomMessageComposer: ({ value, onChange, resetToken, restore }: {
      value: { text: string }
      onChange: (value: Value) => void
      resetToken: number
      restore?: { token: number; text: string } | null
    }) => {
      const firstReset = useRef(resetToken)
      useEffect(() => {
        if (resetToken !== firstReset.current) onChange(actual.emptyRoomMessageComposerValue())
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [resetToken])
      useEffect(() => {
        if (restore) onChange(textValue(restore.text))
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [restore?.token])
      return (
        <textarea
          aria-label="Room message"
          value={value.text}
          onChange={event => onChange(textValue(event.target.value))}
        />
      )
    },
  }
})
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: mockedSpaceContext.activeSpaceId, userId: mockedSpaceContext.userId }),
}))

const room: Room = {
  id: 'room-1',
  space_id: 'space-1',
  project_id: 'project-1',
  project_folder_id: null,
  created_by_user_id: 'user-1',
  title: 'Research Room',
  status: 'active',
  created_at: '2026-07-26T00:00:00.000Z',
  updated_at: '2026-07-26T00:00:00.000Z',
  archived_at: null,
      is_mainline: false,
}

const initialConversation = {
  id: 'session-1',
  space_id: 'space-1',
  room_id: room.id,
  project_id: room.project_id,
  project_folder_id: null,
  title: 'Conversation',
  status: 'active',
  created_at: room.created_at,
  updated_at: room.updated_at,
} as RoomConversation

const detail: RoomDetail = {
  room,
  viewer_can_write: true,
  other_member_names: ['Member'],
  agent_count: 1,
  user_members: [
    {
      id: 'member-1',
      space_id: 'space-1',
      room_id: room.id,
      user_id: 'user-1',
      role: 'owner',
      status: 'active',
      created_at: room.created_at,
      updated_at: room.updated_at,
    },
    {
      id: 'member-2',
      space_id: 'space-1',
      room_id: room.id,
      user_id: 'user-2',
      role: 'member',
      status: 'active',
      created_at: room.created_at,
      updated_at: room.updated_at,
    },
  ],
  agent_members: [{
    id: 'agent-member-1',
    space_id: 'space-1',
    room_id: room.id,
    agent_id: 'agent-1',
    agent_name: 'Space Assistant',
    agent_kind: 'system_assistant',
    role: 'manager',
    status: 'active',
    trigger_policy: 'owner_only',
    created_at: room.created_at,
    updated_at: room.updated_at,
  }],
}


/** The Project's Rooms index as the server returns it for these Rooms. */
function roomsIndex(rooms: Room[]) {
  return {
    items: rooms.map(item => ({ room: item, other_member_names: ['Member'], person_count: 2, agent_count: 1, conversation_count: 1, last_activity_at: null })),
    total: rooms.length, limit: 50, offset: 0, viewer_can_write: true,
  }
}

/** The page at `path`, inside the Project shell's route when the path names one. */
function roomsAt(path: string) {
  return (
    <MemoryRouter initialEntries={[path]}>
      {path.startsWith('/spaces/') ? (
        <Routes>
          <Route path="/spaces/:spaceId/projects/:projectId/rooms" element={<AgentGroupsPage />} />
        </Routes>
      ) : <AgentGroupsPage />}
    </MemoryRouter>
  )
}
function renderRooms(path: string) {
  return render(roomsAt(path))
}

/** Open a limited Room by choosing `name` in the shared dialog. */
async function openLimitedRoomWith(name: string) {
  fireEvent.click(await screen.findByRole('button', { name: 'New Room' }))
  fireEvent.click(await screen.findByLabelText('People who can see this'))
  fireEvent.click(await screen.findByRole('option', { name }))
  fireEvent.click(screen.getByRole('button', { name: 'Create' }))
}

/** The Room with a second, specialist Agent on its roster. */
const detailWithReviewer: RoomDetail = {
  ...detail,
  agent_members: [
    ...detail.agent_members,
    { ...detail.agent_members[0]!, id: 'agent-member-2', agent_id: 'agent-2', agent_name: 'Critical Reviewer', agent_kind: 'standard', role: 'member' },
  ],
}

const activeDiscussion: RoomDiscussion = {
  id: 'disc-1',
  room_id: 'room-1',
  session_id: 'session-1',
  kind: 'explicit',
  shape: 'open',
  status: 'active',
  stop_reason: null,
  topic: 'Pick a database',
  opened_by_user_id: 'user-1',
  origin_message_id: 'm-topic',
  participant_agent_ids: ['agent-1', 'agent-2'],
  round_cap: 3,
  rounds_used: 1,
  round_base: 0,
  turns_used: 2,
  spend_cap_usd: null,
  spend_usd: 0,
  held_mentions: [],
  conclusion_message_id: null,
  quota_override_by_user_id: null,
  created_at: '2026-09-24T10:00:00.000Z',
  updated_at: '2026-09-24T10:00:00.000Z',
}

/** One user message in `session-1`, to be picked. */
const polarsMessages = {
  items: [{
    id: 'm-1', space_id: 'space-1', session_id: 'session-1', role: 'user',
    user_id: 'user-1', content: 'We ruled out polars', metadata_json: {},
    created_at: '2026-08-29T09:00:00.000Z',
  }],
  total: 1, limit: 50, offset: 0,
}

describe('Rooms page', () => {
  beforeEach(() => {
    // Reset queued one-shot implementations as well as call history. Several
    // catalog race tests intentionally install response sequences, and a
    // leftover sequence must not change the next test's page state.
    vi.resetAllMocks()
    vi.mocked(runsApi.authorizationRequests).mockResolvedValue([])
    sessionStorage.clear()
    mockedSpaceContext.activeSpaceId = 'space-1'
    mockedSpaceContext.userId = 'user-1'
    // A terminal Run with no reply has its turn read once; tests that do not
    // care still need the call to return something.
    vi.mocked(runsApi.turn).mockResolvedValue(workingTurn('run-default', []))
    vi.mocked(roomsApi.list).mockResolvedValue({ items: [room], total: 1, limit: 50, offset: 0 })
    vi.mocked(projectsApi.rooms).mockResolvedValue(roomsIndex([room]))
    vi.mocked(projectsApi.conversations).mockResolvedValue({ items: [], empty_rooms: [], total: 0, limit: 3, offset: 0, viewer_can_write: true })
    vi.mocked(roomsApi.get).mockResolvedValue(detail)
    vi.mocked(roomsApi.conversations).mockResolvedValue({
      items: [{
        id: 'session-1',
        space_id: 'space-1',
        room_id: room.id,
        project_id: room.project_id,
        project_folder_id: null,
        title: 'Evidence review',
        status: 'active',
        created_at: room.created_at,
        updated_at: room.updated_at,
      }],
      total: 1,
      limit: 50,
      offset: 0,
    })
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [],
      task_group_ids: [],
      limit: 200,
      offset: 0,
    })
    vi.mocked(roomsApi.conversationQuota).mockResolvedValue({ warn_pct: 70, reserve_pct: 85, logins: [], holds: [] })
    vi.mocked(roomsApi.agentCandidates).mockResolvedValue({ agents: [], presets: [], total: 0, limit: 100, offset: 0 })
    vi.mocked(roomsApi.invitations).mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 })
    vi.mocked(projectsApi.readers).mockResolvedValue({
      readers: [{ user_id: 'user-3', display_name: 'Reader', email: null, avatar_url: null }],
    })
    vi.mocked(projectsApi.list).mockResolvedValue({
      items: [{ id: 'project-1', name: 'Project One' } as Project],
      total: 1,
      limit: 100,
      offset: 0,
    })
    vi.mocked(projectsApi.hostExecutionTargets).mockResolvedValue({ targets: [] })
    vi.mocked(hostsApi.listRuntimeDefinitions).mockResolvedValue({ items: [] })
    vi.mocked(projectsApi.getOverview).mockResolvedValue({
      project: { id: 'project-1', name: 'Project One', status: 'active' },
      brief: null,
      definition_status: { status: 'initialized', basis: 'published_brief_goal', goal_or_problem: 'Understand memory quality' },
      attention: [],
    } as unknown as Awaited<ReturnType<typeof projectsApi.getOverview>>)
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [],
      total: 0,
      limit: 100,
      offset: 0,
    })
    vi.mocked(projectFoldersApi.listExecutionReady).mockResolvedValue({
      items: [],
      total: 0,
      limit: 100,
      offset: 0,
    } as never)
    vi.mocked(agentsApi.list).mockResolvedValue([{
      id: 'agent-1',
      name: 'Researcher',
      status: 'active',
      agent_kind: 'standard',
    } as AgentOut])
    vi.mocked(agentsApi.conversationBackends).mockResolvedValue({
      options: [{
        runtime_profile_id: 'runtime-cli',
        name: 'Codex subscription',
        runtime_key: 'codex_cli',
        model_name: null,
      }],
      binding: null,
    })
    vi.mocked(agentsApi.listRuntimeProfiles).mockResolvedValue([])
    vi.mocked(sessionsApi.executionContext).mockResolvedValue({
      summary: {
        session_id: 'session-1', state: 'initialized',
        host: { host_id: 'host-1', host_name: 'Local Host', host_kind: 'server', online: true, managed_workspace_available: true, daemon_last_heartbeat_at: null },
        runtime: { agent_id: 'agent-1', runtime_profile_id: 'runtime-1', runtime_key: 'codex_cli', runtime_installation: 'codex' },
        primary: { kind: 'managed', managed_workspace_id: 'session-1', display_path: null }, attachments: [],
        dispatch_locked: false, queue_paused_at: null, can_send: true, blocked_reason: null,
      },
      available_hosts: [], available_runtime_profiles: [], available_primary_locations: [],
    } as never)
    vi.mocked(spacesApi.members).mockResolvedValue([
      { user_id: 'user-1', display_name: 'Owner', email: 'owner@example.test' },
      { user_id: 'user-2', display_name: 'Member', email: 'member@example.test' },
      // In the Space, not on this Project. Do not offer them: the server
      // refuses a candidate who is not on the Project.
      { user_id: 'user-9', display_name: 'Outsider', email: 'outsider@example.test' },
    ] as Awaited<ReturnType<typeof spacesApi.members>>)
    vi.mocked(runsApi.streamTurn).mockResolvedValue(undefined)
  })

  it('opens a limited Room by choosing who is in it, and invites them', async () => {
    // The audience is what a Room *is* (ADR 0018), so it is what opening one
    // asks for; the name is optional and comes after. Same dialog as the
    // conversation list uses — one act, one implementation.
    vi.mocked(projectsApi.readers).mockResolvedValue({
      readers: [{ user_id: 'user-2', display_name: 'Dana', email: null, avatar_url: null }],
    })
    vi.mocked(roomsApi.create).mockResolvedValue({
      room: { ...room, id: 'room-2', title: 'Dana' }, user_members: [], agent_members: [],
    } as never)
    vi.mocked(roomsApi.inviteUser).mockResolvedValue({} as never)
    // "New Room" lives on the Rooms index, beside the Rooms it adds to.
    renderRooms('/spaces/space-1/projects/project-1/rooms')
    await openLimitedRoomWith('Dana')

    await waitFor(() => expect(roomsApi.create).toHaveBeenCalledWith(
      { project_id: 'project-1', title: 'Limited group' },
      expect.any(String),
    ))
    await waitFor(() => expect(roomsApi.inviteUser).toHaveBeenCalledWith('room-2', {
      user_id: 'user-2',
      confirm_owned_private_agent_shares: false,
      share_history: false,
    }))
    // It lands in the new Room's conversation list, not inside a conversation.
    await waitFor(() => expect(roomsApi.get).toHaveBeenCalledWith('room-2'))
  })

  it('offers Project readers as invite candidates, not every Space member', async () => {
    // A Space member who cannot read the Project is somebody the server
    // refuses to invite, so offering them is offering a control that only
    // ever fails. `spacesApi.members` returns two people here; only the one
    // who reads the Project may be offered.
    vi.mocked(projectsApi.readers).mockResolvedValue({
      readers: [
        { user_id: 'user-3', display_name: 'Reader', email: null, avatar_url: null },
        { user_id: 'user-1', display_name: 'Already in Room', email: null, avatar_url: null },
      ],
    })
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&view=members')
    fireEvent.click(await screen.findByLabelText('Invite a person'))
    const offered = (await screen.findAllByRole('option')).map(option => option.textContent)
    expect(offered).toContain('Reader')
    expect(offered).not.toContain('Already in Room')
    // Not merely absent because they are already in the Room — `Outsider` is
    // in the Space and not in this Room, so only the candidate *source*
    // decides. Under `spacesApi.members` they would be offered and the server
    // would then refuse them.
    expect(offered).not.toContain('Outsider')
  })

  it('keeps the person and the history choice when a confirmed invitation does not go through', async () => {
    const { ApiRequestError } = await import('../../../test/apiClientMock')
    vi.mocked(projectsApi.readers).mockResolvedValue({
      readers: [{ user_id: 'user-3', display_name: 'Reader', email: null, avatar_url: null }],
    })
    vi.mocked(roomsApi.inviteUser)
      .mockRejectedValueOnce(new ApiRequestError('Confirm', 409, 'operation_conflict', {
        error: { code: 'operation_conflict', metadata: { code: 'private_agent_share_confirmation_required' } },
      }))
      .mockRejectedValueOnce(new Error('The Room changed'))
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&view=members')
    fireEvent.click(await screen.findByLabelText('Invite a person'))
    fireEvent.click(await screen.findByRole('option', { name: 'Reader' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Share earlier conversations/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Invite' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Share and invite' }))
    await waitFor(() => expect(roomsApi.inviteUser).toHaveBeenLastCalledWith('room-1', {
      user_id: 'user-3', confirm_owned_private_agent_shares: true, share_history: true,
    }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Invite' })).toBeEnabled())
    expect(screen.getByLabelText('Invite a person')).toHaveTextContent('Reader')
    expect(screen.getByRole('checkbox', { name: /Share earlier conversations/ })).toBeChecked()
  })

  it('tells an approving Agent owner whether the invitee is given the earlier conversations', async () => {
    const api = roomsApi as unknown as { pendingApprovals?: unknown }
    api.pendingApprovals = vi.fn().mockResolvedValue({ items: [
      { invitation_id: 'inv-1', room_id: 'room-1', room_title: 'Design', project_id: 'project-1', project_name: 'Project', invitee_user_id: 'user-3', invitee_display_name: 'Reader', agent_id: 'agent-2', agent_name: 'Critical Reviewer', share_history: true, expires_at: '2026-12-01T00:00:00Z' },
    ], total: 1, limit: 100, offset: 0 })
    try {
      renderRooms('/spaces/space-1/projects/project-1/rooms')
      expect(await screen.findByText('They will also read the Room’s earlier conversations.')).toBeInTheDocument()
    } finally {
      delete api.pendingApprovals
    }
  })

  it('tells the Agent owner in the Members view whether a pending invitee is given the earlier conversations', async () => {
    const invitation = (share_history: boolean) => ({
      id: `inv-${share_history}`, space_id: 'space-1', room_id: 'room-1', invitee_user_id: 'user-3', invited_by_user_id: 'user-2',
      status: 'pending', required_roster_revision: 1, share_history, expires_at: '2026-12-01T00:00:00Z',
      created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z', can_decide: true,
      approvals: [{ agent_id: 'agent-2', owner_user_id: 'user-1', status: 'pending' }],
    })
    vi.mocked(roomsApi.invitations).mockResolvedValue({ items: [invitation(true), invitation(false)], total: 2, limit: 100, offset: 0 } as never)
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&view=members')
    expect(await screen.findByText('They will also read the Room’s earlier conversations.')).toBeInTheDocument()
    expect(screen.getByText('Earlier conversations stay with the current members; a new shared conversation opens.')).toBeInTheDocument()
  })

  it('shows a reader the roster and none of the controls that would 403', async () => {
    // Every roster mutation goes through the server's `withRoomWriter`, which
    // requires Project write authority. Reading the roster does not — so the
    // panel stays, and only the controls go.
    // A member, not the Room's owner: `claimOwner` is for exactly this person
    // when the owner has been suspended.
    vi.mocked(roomsApi.get).mockResolvedValue({
      ...detail,
      viewer_can_write: false,
      user_members: detail.user_members.map(member => member.user_id === 'user-1'
        ? { ...member, role: 'member' }
        : member),
    } as never)
    vi.mocked(projectsApi.readers).mockResolvedValue({
      readers: [{ user_id: 'user-3', display_name: 'Reader', email: null, avatar_url: null }],
    })
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&view=members')
    expect(await screen.findByText('Manager · locked')).toBeInTheDocument()
    expect(screen.getByText('Owner')).toBeInTheDocument()
    expect(screen.queryByLabelText('Invite a person')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add Agent' })).not.toBeInTheDocument()
    expect(screen.queryByText('Transfer Room ownership')).not.toBeInTheDocument()
    // But not everything on this panel answers to Project write. Claiming a
    // suspended Room needs the Project owner or a Space owner/admin, and
    // deciding a private-Agent share needs the Agent's owner — who may be a
    // reader, and is exactly who a blocked invitation is waiting on. Folding
    // these under the same flag is what left an invitation stuck.
    expect(screen.getByRole('button', { name: /Claim ownership if suspended/ })).toBeInTheDocument()
  })

  it('removes a specialist through the shared confirm dialog, not the browser prompt', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue({
      ...detail,
      agent_members: [
        ...detail.agent_members,
        { ...detail.agent_members[0]!, id: 'agent-member-2', agent_id: 'agent-2', agent_name: 'Critical Reviewer', agent_kind: 'standard', role: 'member' },
      ],
    })
    vi.mocked(roomsApi.agentCandidates).mockResolvedValue({agents:[{agent_id:'agent-2',name:'Critical Reviewer',agent_kind:'standard',owner_user_id:'user-1',visibility:'space_shared',in_room:true,in_project:true,private:false,shared_with_user_ids:[]}],presets:[],total:1,limit:100,offset:0})
    const browserConfirm = vi.spyOn(window, 'confirm')
    renderRooms('/rooms?room=room-1&view=members')

    expect(await screen.findByRole('link', { name: 'Configure Critical Reviewer' })).toHaveAttribute('href', expect.stringContaining('/agents/agent-2'))
    // Creating an Agent from here comes back to these members to finish the add.
    fireEvent.click(screen.getByRole('button', { name: 'Add Agent' }))
    const create = await screen.findByRole('link', { name: /Create a new Agent/ })
    expect(create).toHaveAttribute('href', expect.stringContaining('/agents/new'))
    expect(decodeURIComponent(create.getAttribute('href') ?? '')).toContain('return_to=/projects/project-1/rooms?room=room-1&view=members')
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Remove Critical Reviewer from this Room' }))
    expect(await screen.findByRole('dialog')).toHaveTextContent('Remove Critical Reviewer from this Room?')
    expect(roomsApi.removeAgent).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(roomsApi.removeAgent).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Remove Critical Reviewer from this Room' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(roomsApi.removeAgent).toHaveBeenCalledWith('room-1', 'agent-2'))
    expect(browserConfirm).not.toHaveBeenCalled()
  })

  it('lets an Agent owner who is an ordinary Room writer authorize newly enrolled members', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue({ ...detailWithReviewer, user_members: detailWithReviewer.user_members.map(member => ({ ...member, role: member.user_id === 'user-1' ? 'member' : 'owner' })) })
    vi.mocked(roomsApi.agentCandidates).mockResolvedValue({agents:[{agent_id:'agent-2',name:'Critical Reviewer',agent_kind:'standard',owner_user_id:'user-1',visibility:'space_shared',in_room:true,in_project:true,private:true,shared_with_user_ids:['user-1']}],presets:[],total:1,limit:100,offset:0})
    vi.mocked(roomsApi.addAgent).mockResolvedValue({...detailWithReviewer,revoked_grant_count:0})
    renderRooms('/rooms?room=room-1&view=members')
    fireEvent.click(await screen.findByRole('button',{name:'Authorize members'}))
    expect(await screen.findByRole('dialog')).toHaveTextContent('does not grant access to its original Project')
    expect(roomsApi.addAgent).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
    await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button',{name:'Authorize members'}))
    fireEvent.click(await screen.findByRole('button',{name:'Share and add'}))
    await waitFor(()=>expect(roomsApi.addAgent).toHaveBeenCalledWith('room-1',{agent_id:'agent-2',share_private_with_member_ids:['user-2'],confirm_room_share:true,restore_workspace:false}))
  })

  it('keeps the Room switched to when a roster change in the previous Room finishes late', async () => {
    const secondRoom = { ...room, id: 'room-2', title: 'Second Room' }
    vi.mocked(roomsApi.list).mockResolvedValue({ items: [room, secondRoom], total: 2, limit: 50, offset: 0 })
    vi.mocked(roomsApi.get).mockImplementation(async id => (id === 'room-2'
      ? { ...detail, room: secondRoom }
      : {
          ...detail,
          agent_members: [
            ...detail.agent_members,
            { ...detail.agent_members[0]!, id: 'agent-member-2', agent_id: 'agent-2', agent_name: 'Critical Reviewer', agent_kind: 'standard', role: 'member' },
          ],
        }) as never)
    vi.mocked(projectsApi.rooms).mockResolvedValue(roomsIndex([room, secondRoom]))
    let finishRemoval!: () => void
    vi.mocked(roomsApi.removeAgent).mockImplementation(() => new Promise(resolve => { finishRemoval = () => resolve({} as never) }))
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&view=members')

    fireEvent.click(await screen.findByRole('button', { name: 'Remove Critical Reviewer from this Room' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(roomsApi.removeAgent).toHaveBeenCalledWith('room-1', 'agent-2'))

    // Switching Rooms goes through the Rooms index.
    fireEvent.click(screen.getByRole('link', { name: 'All Rooms' }))
    fireEvent.click(within(await screen.findByTestId('room-card-room-2')).getByRole('link', { name: 'Open' }))
    await waitFor(() => expect(roomsApi.get).toHaveBeenCalledWith('room-2'))
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Configure Critical Reviewer' })).not.toBeInTheDocument())

    await act(async () => { finishRemoval() })
    for (let i = 0; i < 3; i += 1) await act(() => new Promise(resolve => setTimeout(resolve, 0)))
    expect(screen.queryByRole('link', { name: 'Configure Critical Reviewer' })).not.toBeInTheDocument()
    expect(roomsApi.get).toHaveBeenLastCalledWith('room-2')
  })

  it('does not bind a conversation from the previous Room when its send finishes late', async () => {
    const secondRoom = { ...room, id: 'room-2', title: 'Second Room' }
    const secondConversation = { ...initialConversation, id: 'session-2', room_id: 'room-2', title: 'Second thread' }
    vi.mocked(roomsApi.list).mockResolvedValue({ items: [room, secondRoom], total: 2, limit: 50, offset: 0 })
    vi.mocked(roomsApi.get).mockImplementation(async id => (id === 'room-2' ? { ...detail, room: secondRoom } : detail) as never)
    vi.mocked(roomsApi.conversations).mockImplementation(async roomId => ({
      items: [roomId === 'room-2' ? secondConversation : { ...initialConversation, title: 'Evidence review' }],
      total: 1, limit: 50, offset: 0,
    }) as never)
    vi.mocked(projectsApi.rooms).mockResolvedValue(roomsIndex([room, secondRoom]))
    let finishSend!: () => void
    vi.mocked(roomsApi.sendMessage).mockImplementation(() => new Promise(resolve => {
      finishSend = () => resolve({
        message: { id: 'm-late', session_id: 'session-1', role: 'user', content: 'late', metadata_json: {} },
        conversation: initialConversation, task_group_ids: [], run_ids: [],
      } as never)
    }))
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&conversation=session-1')

    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'late' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledWith('room-1', 'session-1', expect.anything(), expect.any(Object)))

    // Back to this Room's list, to the Rooms index, into the other Room and its thread.
    fireEvent.click(screen.getByRole('link', { name: 'Conversations in Research Room' }))
    fireEvent.click(await screen.findByRole('link', { name: 'All Rooms' }))
    fireEvent.click(within(await screen.findByTestId('room-card-room-2')).getByRole('link', { name: 'Open' }))
    fireEvent.click(await screen.findByRole('button', { name: /Second thread/ }))
    await waitFor(() => expect(screen.getAllByText('Second thread').length).toBeGreaterThan(0))

    await act(async () => { finishSend() })
    for (let i = 0; i < 3; i += 1) await act(() => new Promise(resolve => setTimeout(resolve, 0)))
    expect(screen.queryByText('Evidence review')).not.toBeInTheDocument()
    expect(vi.mocked(roomsApi.messages).mock.calls.some(([roomId, conversationId]) => roomId === 'room-2' && conversationId === 'session-1')).toBe(false)
  })

  it('retries a preset add under the same idempotency key until the add is confirmed', async () => {
    vi.mocked(roomsApi.agentCandidates).mockResolvedValue({
      agents: [], presets: [{ preset_id: 'preset-reviewer', name: 'Reviewer', description: 'Reviews the work' }],
      total: 0, limit: 100, offset: 0,
    })
    vi.mocked(roomsApi.addAgentPreset).mockResolvedValue(detailWithReviewer as never)
    let failNextRoomRead = false
    vi.mocked(roomsApi.get).mockImplementation(async () => {
      if (failNextRoomRead) {
        failNextRoomRead = false
        throw new Error('room unavailable')
      }
      return detail
    })
    renderRooms('/rooms?room=room-1&view=members')
    fireEvent.click(await screen.findByRole('button', { name: 'Add Agent' }))
    const preset = await screen.findByRole('button', { name: 'Reviewer' })

    // The add lands, then the refresh after it fails: the person sees an error.
    failNextRoomRead = true
    fireEvent.click(preset)
    await waitFor(() => expect(roomsApi.addAgentPreset).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reviewer' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Reviewer' }))
    await waitFor(() => expect(roomsApi.addAgentPreset).toHaveBeenCalledTimes(2))
    // A confirmed add closes the dialog; the next add is a new request.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Add Agent' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Reviewer' }))
    await waitFor(() => expect(roomsApi.addAgentPreset).toHaveBeenCalledTimes(3))

    const keys = vi.mocked(roomsApi.addAgentPreset).mock.calls.map(call => call[2])
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[0])
  })

  it('reports a failed retry of a Room that could not be loaded', async () => {
    const toastError = vi.spyOn(toast, 'error')
    vi.mocked(roomsApi.get).mockRejectedValue(new Error('room unavailable'))
    renderRooms('/rooms?room=room-1')
    expect(await screen.findByText(/Room details could not be loaded/)).toBeInTheDocument()
    expect(toastError).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(roomsApi.get).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(2))
    expect(screen.getByText(/Room details could not be loaded/)).toBeInTheDocument()
    toastError.mockRestore()
  })

  it('asks the server to restore a re-added specialist\'s host state when the person chooses it', async () => {
    vi.mocked(roomsApi.agentCandidates).mockResolvedValue({
      agents: [{
        agent_id: 'agent-2', name: 'Critical Reviewer', agent_kind: 'standard', visibility: 'space_shared',
        in_room: false, in_project: true, member_status: 'removed', private: false, shared_with_user_ids: [], host_state_archive_available: true,
      }],
      presets: [], total: 1, limit: 100, offset: 0,
    })
    vi.mocked(roomsApi.addAgent).mockResolvedValue({ ...detailWithReviewer, revoked_grant_count: 0 })
    renderRooms('/rooms?room=room-1&view=members')

    fireEvent.click(await screen.findByRole('button', { name: 'Add Agent' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('In this Project')).toBeInTheDocument()
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Add' }))
    await waitFor(() => expect(screen.getAllByRole('dialog').some(item => item.textContent?.includes('Re-add Critical Reviewer to this Room?'))).toBe(true))
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Add to Room' }))

    // The outcome is the server's after commit (a conversation notice when nothing came back), not this response's.
    await waitFor(() => expect(roomsApi.addAgent).toHaveBeenCalledWith('room-1', expect.objectContaining({ agent_id: 'agent-2', restore_workspace: true })))
  })

  it('shows host-bound specialist facts and lets the host owner reset context', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue({
      ...detail,
      agent_members: [{
        ...detail.agent_members[0]!,
        agent_id: 'agent-host',
        agent_name: 'Remote Reviewer',
        agent_kind: 'standard',
        role: 'member',
        host_name: 'Workstation',
        host_online: false,
        host_owner_is_me: true,
      }],
    })
    vi.mocked(roomsApi.resetAgentContext).mockResolvedValue(detail as never)
    renderRooms('/rooms?room=room-1&view=members')

    expect(await screen.findByText(/on Workstation · owner-only/)).toBeInTheDocument()
    expect(screen.getByText('offline')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reset context for Remote Reviewer' }))
    expect(await screen.findByRole('dialog')).toHaveTextContent('Reset Remote Reviewer\'s context?')
    fireEvent.click(screen.getByRole('button', { name: 'Reset context' }))
    await waitFor(() => expect(roomsApi.resetAgentContext).toHaveBeenCalledWith('room-1', 'agent-host'))
  })

  it('lets the host owner ask a specialist for a summary and restart it from that summary', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue({
      ...detail,
      agent_members: [{
        ...detail.agent_members[0]!,
        agent_id: 'agent-host',
        agent_name: 'Remote Reviewer',
        agent_kind: 'standard',
        role: 'member',
        host_name: 'Workstation',
        host_online: true,
        host_owner_is_me: true,
      }],
    })
    vi.mocked(roomsApi.summarizeAgentContext).mockResolvedValue(detail as never)
    vi.mocked(roomsApi.restartFromSummary).mockResolvedValue(detail as never)
    renderRooms('/rooms?room=room-1&view=members')

    fireEvent.click(await screen.findByRole('button', { name: 'Summarize context for Remote Reviewer' }))
    expect(await screen.findByRole('dialog')).toHaveTextContent('Ask Remote Reviewer for a summary?')
    fireEvent.click(screen.getByRole('button', { name: 'Write summary' }))
    await waitFor(() => expect(roomsApi.summarizeAgentContext).toHaveBeenCalledWith('room-1', 'agent-host'))

    fireEvent.click(screen.getByRole('button', { name: 'Restart Remote Reviewer from its summary' }))
    expect(await screen.findByRole('dialog')).toHaveTextContent('Restart Remote Reviewer from its summary?')
    fireEvent.click(screen.getByRole('button', { name: 'Restart from summary' }))
    await waitFor(() => expect(roomsApi.restartFromSummary).toHaveBeenCalledWith('room-1', 'agent-host'))
  })

  it('shows a project-bound Room with persistent conversations and human/agent rosters', async () => {
    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect((await screen.findAllByText('Research Room')).length).toBeGreaterThan(0)
    expect(screen.getByText('2 people · 1 agent')).toBeInTheDocument()
    expect(screen.getAllByText('Evidence review').length).toBeGreaterThan(0)
    expect(screen.getByRole('main', { name: 'Conversation' })).toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'Conversations' })).toBeInTheDocument()
    expect(screen.getByRole('complementary', { name: 'Room and conversation navigation' })).toBeInTheDocument()
    // The conversation names its Room and the way back to that Room's list,
    // and keeps who can see apart from who is asked.
    expect(screen.getByRole('link', { name: 'Conversations in Research Room' })).toHaveAttribute('href', expect.stringContaining('rooms?room=room-1'))
    expect(screen.getByRole('link', { name: 'Members' })).toHaveAttribute('href', expect.stringContaining('view=members'))
    expect(screen.getByText(/In Research Room · With Member · 1 agent/)).toBeInTheDocument()
    expect(screen.getByText(/Who answers is chosen per message below/)).toBeInTheDocument()
    // The Room list and roster are their own pages now, not this rail.
    expect(screen.queryByRole('button', { name: 'New Room' })).not.toBeInTheDocument()
    expect(screen.queryByText('Manager · locked')).not.toBeInTheDocument()
    expect(roomsApi.agentCandidates).not.toHaveBeenCalled()
    expect(screen.queryByText('Codex subscription · My Codex login')).not.toBeInTheDocument()
  })

  it('opens the Rooms index without entering any Room or conversation', async () => {
    // A Room is a visibility boundary, so entering Rooms lists them with who
    // can see each; nothing is opened on the person's behalf.
    const limited = { ...room, id: 'room-2', title: 'Owners only' }
    vi.mocked(projectsApi.rooms).mockResolvedValue({
      items: [
        { room: { ...room, is_mainline: true, title: 'Project conversation' }, other_member_names: ['Member'], person_count: 2, agent_count: 1, conversation_count: 4, last_activity_at: null },
        { room: limited, other_member_names: [], person_count: 1, agent_count: 0, conversation_count: 0, last_activity_at: null },
      ],
      total: 2, limit: 50, offset: 0, viewer_can_write: true,
    })
    renderRooms('/spaces/space-1/projects/project-1/rooms')

    const mainline = await screen.findByTestId('room-card-room-1')
    expect(within(mainline).getByText('Project One Room')).toBeInTheDocument()
    expect(within(mainline).getByText('Default')).toBeInTheDocument()
    expect(within(mainline).getByText(/Everyone in this Project/)).toBeInTheDocument()
    expect(within(mainline).getByText(/2 people · 1 agent\b/)).toBeInTheDocument()
    expect(within(mainline).getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/rooms?room=room-1')
    expect(within(mainline).getByRole('link', { name: 'Members' })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/rooms?room=room-1&view=members')
    const limitedCard = screen.getByTestId('room-card-room-2')
    expect(within(limitedCard).getByText('Limited')).toBeInTheDocument()
    expect(within(limitedCard).getByText(/Just you/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /All conversations/ })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/conversations')
    expect(roomsApi.get).not.toHaveBeenCalled()
    expect(roomsApi.messages).not.toHaveBeenCalled()
  })

  it('opens a Room on its conversation list, not inside its newest conversation', async () => {
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1')
    expect(await screen.findByRole('tab', { name: 'Conversations', selected: true })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'All Rooms' })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/rooms')
    fireEvent.click(await screen.findByRole('button', { name: /Evidence review/ }))
    await waitFor(() => expect(roomsApi.messages).toHaveBeenCalledWith('room-1', 'session-1', expect.any(Object), expect.any(Object)))
    expect(screen.getByRole('main', { name: 'Conversation' })).toBeInTheDocument()
  })

  it('composes into a Room with no conversation, creating nothing to get there', async () => {
    // Where "with a limited group…" lands: the Room exists, nothing has been
    // said in it, and creating a conversation up front is exactly what ADR
    // 0018 decision 5 removes.
    vi.mocked(roomsApi.conversations).mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 } as never)
    renderRooms('/rooms?room=room-1')
    expect(await screen.findByText('No conversations yet')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: 'New conversation' })[0]!)
    expect(await screen.findByLabelText('Room message')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'New conversation' })).toBeInTheDocument()
    // Nothing to read, so nothing was asked for.
    expect(roomsApi.messages).not.toHaveBeenCalled()
  })

  it('offers one knowledge retrieval switch for the Conversation', async () => {
    renderRooms('/rooms?room=room-1&conversation=session-1')
    // The switch belongs to the Conversation even when the manager answers.
    expect(await screen.findByRole('button', { name: 'Knowledge: off' })).toBeInTheDocument()
    expect(runtimeContextApi.retrievalSwitch).toHaveBeenCalledWith(
      { sessionId: 'session-1' },
      expect.any(Object),
    )
  })

  it('puts an unsent message back when the conversation is opened again', async () => {
    const destination = 'room:room-1:session-1'
    sessionStorage.setItem(`rainver:conversation-draft:v1:${encodeURIComponent(destination)}`, JSON.stringify({
      version: 1, destination, text: 'Unsent words', input_parts: [], saved_at: new Date().toISOString(),
    }))
    renderRooms('/rooms?room=room-1&conversation=session-1')
    const composer = await screen.findByLabelText('Room message')

    await waitFor(() => expect(composer).toHaveValue('Unsent words'))
    for (let i = 0; i < 3; i += 1) await act(() => new Promise(resolve => setTimeout(resolve, 0)))
    expect(composer).toHaveValue('Unsent words')
  })

  it.each(['late receipt', 'late receipt with new typing', 'read-back failure'])('consumes the accepted Room draft on %s', async mode => {
    const destination = 'room:room-1:session-1'
    const storageKey = `rainver:conversation-draft:v1:${encodeURIComponent(destination)}`
    let accept!: () => void
    let failRead!: (error: Error) => void
    vi.mocked(roomsApi.sendMessage).mockImplementationOnce((_room, _session, _body, options) => {
      accept = () => options?.onAccepted?.()
      return new Promise((_resolve, reject) => { failRead = reject })
    })
    const surface = () => <MemoryRouter><ConversationSurface roomId="room-1" conversationId="session-1"
      spaceId="space-1" detail={detail} variant="panel" /></MemoryRouter>
    const view = render(surface())
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Send these words once' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledOnce())
    expect(sessionStorage.getItem(storageKey)).toContain('Send these words once')
    if (mode.startsWith('late receipt')) {
      view.rerender(<MemoryRouter />)
      view.rerender(surface())
      expect(await screen.findByLabelText('Room message')).toHaveValue('')
    }
    const newText = mode === 'late receipt with new typing' ? 'My next message' : ''
    if (newText) fireEvent.change(screen.getByLabelText('Room message'), { target: { value: newText } })
    await act(async () => accept())
    if (mode === 'read-back failure') {
      expect(screen.getByLabelText('Room message')).toBeEnabled()
      expect(screen.getByLabelText('Room message')).toHaveValue('')
    }
    await act(async () => failRead(new Error('Message read failed after acceptance')))
    if (newText) expect(sessionStorage.getItem(storageKey)).toContain(newText)
    else expect(sessionStorage.getItem(storageKey)).toBeNull()
    expect(screen.getByLabelText('Room message')).toHaveValue(newText)
    expect(roomsApi.sendMessage).toHaveBeenCalledOnce()
  })

  it('keeps an accepted Room message when a pre-send poll returns an older page', async () => {
    const message = { id: 'accepted', session_id: 'session-1', role: 'user', content: 'Accepted message' }
    vi.mocked(roomsApi.sendMessage).mockResolvedValueOnce({
      message, conversation: initialConversation, run_ids: [], task_group_ids: [],
    } as never)
    render(<MemoryRouter><ConversationSurface roomId="room-1" conversationId="session-1"
      spaceId="space-1" detail={detail} variant="panel" /></MemoryRouter>)
    const composer = await screen.findByLabelText('Room message')
    await waitFor(() => expect(roomsApi.messages).toHaveBeenCalled())
    await act(async () => {})
    let finishPoll!: (value: Awaited<ReturnType<typeof roomsApi.messages>>) => void
    vi.mocked(roomsApi.messages).mockReturnValueOnce(new Promise(resolve => { finishPoll = resolve }))
    const calls = vi.mocked(roomsApi.messages).mock.calls.length
    const clock = vi.spyOn(performance, 'now').mockReturnValue(60_000)
    try {
      act(() => document.dispatchEvent(new Event('visibilitychange')))
      expect(roomsApi.messages).toHaveBeenCalledTimes(calls + 1)
      fireEvent.change(composer, { target: { value: message.content } })
      const send = screen.getByRole('button', { name: 'Send' })
      await waitFor(() => expect(send).toBeEnabled())
      fireEvent.click(send)
      expect(await screen.findByText(message.content)).toBeVisible()
      await act(async () => finishPoll({ items: [], task_group_ids: [], limit: 50, offset: 0 }))
      expect(screen.getByText(message.content)).toBeVisible()
    } finally {
      clock.mockRestore()
    }
  })

  it('does not restore an accepted Room draft after the send callback closes the composer', async () => {
    const destination = 'room:room-1:session-1'
    const storageKey = `rainver:conversation-draft:v1:${encodeURIComponent(destination)}`
    sessionStorage.setItem(storageKey, JSON.stringify({
      version: 1, destination, text: 'Send these words once', input_parts: [], saved_at: new Date().toISOString(),
    }))
    vi.mocked(roomsApi.sendMessage).mockResolvedValueOnce({
      message: { id: 'accepted-draft', session_id: 'session-1', role: 'user', content: 'Send these words once' },
      conversation: initialConversation, run_ids: [], task_group_ids: [],
    } as never)
    const onSent = vi.fn(() => {
      flushSync(() => view.rerender(<MemoryRouter />))
      return sessionStorage.getItem(storageKey)
    })
    const surface = () => <MemoryRouter><ConversationSurface roomId="room-1" conversationId="session-1"
      spaceId="space-1" detail={detail} variant="panel" onSent={onSent} /></MemoryRouter>
    const view = render(surface())
    await waitFor(() => expect(screen.getByLabelText('Room message')).toHaveValue('Send these words once'))
    const send = screen.getByRole('button', { name: 'Send' })
    await waitFor(() => expect(send).toBeEnabled())
    fireEvent.click(send)
    await waitFor(() => expect(onSent).toHaveBeenCalledOnce())
    expect(onSent).toHaveReturnedWith(null)
    expect(sessionStorage.getItem(storageKey)).toBeNull()
    view.rerender(surface())
    expect(await screen.findByLabelText('Room message')).toHaveValue('')
    await act(() => Promise.resolve())
    expect(screen.getByLabelText('Room message')).toHaveValue('')
  })

  it('does not save restored Room text again when another surface has sent it', async () => {
    const destination = 'room:room-1:session-1'
    const storageKey = `rainver:conversation-draft:v1:${encodeURIComponent(destination)}`
    sessionStorage.setItem(storageKey, JSON.stringify({
      version: 1, destination, text: 'Send this from the other panel', input_parts: [], saved_at: new Date().toISOString(),
    }))
    vi.mocked(roomsApi.sendMessage).mockResolvedValueOnce({
      message: { id: 'sent-once', session_id: 'session-1', role: 'user', content: 'Send this from the other panel' },
      conversation: initialConversation, run_ids: [], task_group_ids: [],
    } as never)
    const surface = () => <MemoryRouter><ConversationSurface roomId="room-1" conversationId="session-1"
      spaceId="space-1" detail={detail} variant="panel" /></MemoryRouter>
    const first = render(surface())
    const second = render(surface())
    const firstComposer = await within(first.container).findByLabelText('Room message')
    const secondComposer = await within(second.container).findByLabelText('Room message')
    await waitFor(() => {
      expect(firstComposer).toHaveValue('Send this from the other panel')
      expect(secondComposer).toHaveValue('Send this from the other panel')
    })
    fireEvent.click(within(second.container).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(secondComposer).toHaveValue(''))
    expect(sessionStorage.getItem(storageKey)).toBeNull()

    first.unmount()
    second.unmount()
    expect(sessionStorage.getItem(storageKey)).toBeNull()
    expect(await within(render(surface()).container).findByLabelText('Room message')).toHaveValue('')
  })

  it('starts a separate thread by deselecting, and does not snap back to the newest', async () => {
    // "Nothing selected" is also what a fresh arrival looks like, so the
    // auto-select would otherwise reopen the newest conversation the moment
    // this button cleared it.
    renderRooms('/rooms?room=room-1&conversation=session-1')
    await waitFor(() => expect(roomsApi.messages).toHaveBeenCalledWith('room-1', 'session-1', expect.anything(), expect.any(Object)))

    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    // The transcript header names the unwritten conversation, not the one
    // that was open a moment ago.
    await waitFor(() => expect(screen.getByRole('heading', { level: 3, name: 'New conversation' })).toBeInTheDocument())
    expect(await screen.findByLabelText('Room message')).toBeInTheDocument()
  })

  it('restores a deleted conversation from the Recycle bin', async () => {
    let deleted = true
    const conversation = {
      ...initialConversation, title: 'Trip budget', status: 'deleted',
      deleted_at: '2026-07-20T10:00:00.000Z', purge_after: '2026-08-19T10:00:00.000Z',
    }
    vi.mocked(roomsApi.conversations).mockImplementation(async (_roomId, params) => {
      const items = (params?.status === 'deleted') === deleted ? [{ ...conversation, status: deleted ? 'deleted' : 'active' }] : []
      return { items, total: items.length, limit: 50, offset: 0 }
    })
    vi.mocked(roomsApi.restoreDeletedConversation).mockImplementation(async () => { deleted = false })
    renderRooms('/rooms?room=room-1')
    fireEvent.keyDown(await screen.findByRole('tab', { name: 'Recycle bin' }), { key: 'Enter' })
    expect(await screen.findByText('Trip budget')).toBeInTheDocument()
    expect(screen.getByText(/restorable until/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Restore conversation' }))
    await waitFor(() => expect(roomsApi.restoreDeletedConversation).toHaveBeenCalledWith('room-1', 'session-1', { spaceId: 'space-1' }))
    expect(await screen.findByText('The Recycle bin is empty.')).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Conversations' }), { key: 'Enter' })
    expect(await screen.findByText('Trip budget')).toBeInTheDocument()
  })

  it('offers the Recycle bin only to people who can delete in the Room', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue({ ...detail, viewer_can_write: false })
    vi.mocked(roomsApi.conversations).mockResolvedValue({ items: [initialConversation], total: 1, limit: 50, offset: 0 })
    renderRooms('/rooms?room=room-1&view=trash')
    expect(await screen.findByText('Conversation')).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Recycle bin' })).not.toBeInTheDocument()
    expect(roomsApi.conversations).not.toHaveBeenCalledWith('room-1', expect.objectContaining({ status: 'deleted' }))
  })

  it('archives a conversation and restores it from the Archived tab', async () => {
    let archived = false
    const conversation = { ...initialConversation, title: 'Family plans' }
    vi.mocked(roomsApi.conversations).mockImplementation(async (_roomId, params) => {
      const items = (params?.status === 'archived') === archived
        ? [{ ...conversation, status: archived ? 'archived' : 'active' }]
        : []
      return { items, total: items.length, limit: 50, offset: 0 }
    })
    vi.mocked(roomsApi.setConversationArchived).mockImplementation(async (_roomId, _sessionId, value) => { archived = value })
    renderRooms('/rooms?room=room-1')
    fireEvent.click(await screen.findByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(screen.queryByText('Family plans')).not.toBeInTheDocument())
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Archived' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(screen.getByText('No archived conversations.')).toBeInTheDocument())
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Conversations' }), { key: 'Enter' })
    expect(await screen.findByText('Family plans')).toBeInTheDocument()
  })

  it('confirms deletion of a conversation with history', async () => {
    vi.mocked(roomsApi.conversations).mockResolvedValue({
      items: [
        { ...initialConversation, title: 'Unused conversation', can_delete_empty: true },
        { ...initialConversation, id: 'session-used', title: 'Used conversation', can_delete_empty: false },
      ],
      total: 2, limit: 50, offset: 0,
    })
    vi.mocked(roomsApi.deleteConversation).mockResolvedValue(undefined)
    renderRooms('/rooms?room=room-1')
    const row = (await screen.findByText('Used conversation')).closest('button')!.parentElement!
    fireEvent.click(within(row).getByRole('button', { name: 'Delete conversation' }))
    expect(roomsApi.deleteConversation).not.toHaveBeenCalled()
    const confirmation = screen.getByRole('dialog', { name: 'Delete conversation' })
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Delete conversation' }))
    await waitFor(() => expect(roomsApi.deleteConversation).toHaveBeenCalledWith('room-1', 'session-used', { spaceId: 'space-1' }))
    await waitFor(() => expect(screen.queryByText('Used conversation')).not.toBeInTheDocument())
    expect(screen.getByText('Unused conversation')).toBeInTheDocument()
  })

  it('keeps conversations in creation-time descending order', async () => {
    vi.mocked(roomsApi.conversations).mockResolvedValue({
      items: [
        { ...initialConversation, id: 'session-old', title: 'Old conversation', created_at: '2026-07-24T00:00:00.000Z', updated_at: '2026-07-29T00:00:00.000Z' },
        { ...initialConversation, id: 'session-new', title: 'New conversation', created_at: '2026-07-26T00:00:00.000Z', updated_at: '2026-07-26T00:00:00.000Z' },
        { ...initialConversation, id: 'session-middle', title: 'Middle conversation', created_at: '2026-07-25T00:00:00.000Z', updated_at: '2026-07-28T00:00:00.000Z' },
      ],
      total: 3,
      limit: 50,
      offset: 0,
    })

    renderRooms('/rooms?room=room-1&conversation=session-old')

    const navigation = await screen.findByRole('navigation', { name: 'Conversations' })
    await waitFor(() => expect(within(navigation).getAllByRole('button').map(button => button.textContent)).toEqual([
      'New conversation',
      'Middle conversation',
      'Old conversation',
    ]))
  })

  it('shows a Room titled Project conversation as the project Room name', async () => {
    const legacyRoom = { ...room, title: 'Project conversation' }
    vi.mocked(roomsApi.list).mockResolvedValue({ items: [legacyRoom], total: 1, limit: 50, offset: 0 })
    vi.mocked(roomsApi.get).mockResolvedValue({ ...detail, room: legacyRoom })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect((await screen.findAllByText('Project One Room')).length).toBeGreaterThan(0)
    expect(screen.queryByText('Project conversation')).not.toBeInTheDocument()
  })

  it('switches conversations with a local message loader instead of reloading the Rooms page', async () => {
    vi.mocked(roomsApi.conversations).mockResolvedValue({
      items: [
        { ...initialConversation, title: 'First conversation' },
        { ...initialConversation, id: 'session-2', title: 'Second conversation' },
      ],
      total: 2,
      limit: 50,
      offset: 0,
    })
    let resolveSecondMessages!: (value: Awaited<ReturnType<typeof roomsApi.messages>>) => void
    const secondMessages = new Promise<Awaited<ReturnType<typeof roomsApi.messages>>>(resolve => {
      resolveSecondMessages = resolve
    })
    vi.mocked(roomsApi.messages)
      .mockResolvedValueOnce({
        items: [{
          id: 'message-first',
          session_id: 'session-1',
          space_id: 'space-1',
          user_id: 'user-1',
          sender_agent_id: null,
          role: 'user',
          content: 'First conversation message',
          metadata_json: null,
          created_at: '2026-07-26T00:00:01.000Z',
        }],
        task_group_ids: [],
        limit: 50,
        offset: 0,
      })
      .mockImplementationOnce(() => secondMessages)

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('First conversation message')).toBeInTheDocument()
    expect(roomsApi.get).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Second conversation' }))

    expect(screen.getByRole('complementary', { name: 'Room and conversation navigation' })).toBeInTheDocument()
    expect(screen.queryByText('Loading Room…')).not.toBeInTheDocument()
    expect(await screen.findByText('Loading conversation…')).toBeInTheDocument()
    expect(roomsApi.get).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveSecondMessages({
        items: [{
          id: 'message-second',
          session_id: 'session-2',
          space_id: 'space-1',
          user_id: 'user-1',
          sender_agent_id: null,
          role: 'user',
          content: 'Second conversation message',
          metadata_json: null,
          created_at: '2026-07-26T00:00:02.000Z',
        }],
        task_group_ids: [],
        limit: 50,
        offset: 0,
      })
    })
    expect(await screen.findByText('Second conversation message')).toBeInTheDocument()
  })

  it('updates a generated conversation title without reloading the Room', async () => {
    vi.mocked(roomsApi.conversations).mockResolvedValue({
      items: [{ ...initialConversation, title: 'New conversation' }],
      total: 1,
      limit: 50,
      offset: 0,
    })
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [],
      conversation: {
        ...initialConversation,
        title: 'Personal Agent Memory',
        updated_at: '2026-07-26T00:00:01.000Z',
      },
      task_group_ids: [],
      limit: 200,
      offset: 0,
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByRole('button', { name: 'Personal Agent Memory' })).toBeInTheDocument()
    expect(roomsApi.get).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('New conversation')).not.toBeInTheDocument()
  })

  it('a poll delivers a newer reply without pulling back a reader scrolled up', async () => {
    // The subject is the conversation poll, not a Refresh click and not a
    // five-second real sleep. The clock is faked and advanced past it.
    let resolveMessages!: (value: Awaited<ReturnType<typeof roomsApi.messages>>) => void
    vi.mocked(roomsApi.messages).mockImplementationOnce(() =>
      new Promise(resolve => { resolveMessages = resolve }))
    vi.useFakeTimers()
    try {
      renderRooms('/rooms?room=room-1&conversation=session-1')
      await act(async () => { await Promise.resolve() })
      const conversation = screen.getByRole('log', { name: 'Conversation messages' }).querySelector('[style*="scrollbar-gutter"]') as HTMLElement
      expect(conversation).not.toBeNull()
      Object.defineProperties(conversation, {
        scrollHeight: { configurable: true, value: 1_000 },
        clientHeight: { configurable: true, value: 400 },
        scrollTop: { configurable: true, writable: true, value: 600 },
      })
      await act(async () => {
        resolveMessages({
          items: [{
            id: 'message-latest', session_id: 'session-1', space_id: 'space-1', user_id: null,
            sender_agent_id: 'agent-1', role: 'assistant', content: 'Latest reply', metadata_json: null,
            created_at: '2026-07-26T00:00:03.000Z',
          }],
          task_group_ids: [], limit: 200, offset: 0,
        })
      })
      // The follow-the-tail scroll is scheduled on an animation frame, which
      // the faked clock holds until advanced.
      await act(async () => { await vi.advanceTimersByTimeAsync(16) })
      expect(screen.getByText('Latest reply')).toBeInTheDocument()

      // The reader scrolls up to read history; the next poll brings a reply.
      conversation.style.overflow = 'auto'
      fireEvent.wheel(conversation, { deltaY: -100 })
      conversation.scrollTop = 100
      fireEvent.scroll(conversation)
      vi.mocked(roomsApi.messages).mockResolvedValue({
        items: [{
          id: 'message-newer', session_id: 'session-1', space_id: 'space-1', user_id: null,
          sender_agent_id: 'agent-1', role: 'assistant', content: 'A newer reply', metadata_json: null,
          created_at: '2026-07-26T00:00:04.000Z',
        }],
        task_group_ids: [], limit: 200, offset: 0,
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(screen.getByText('A newer reply')).toBeInTheDocument()
      expect(conversation.scrollTop).toBe(100)
      expect(roomsApi.messages).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses the Project route as the Room scope without rendering a Project picker', async () => {
    render(
      <MemoryRouter
        initialEntries={[
          '/spaces/space-1/projects/project-1/rooms?room=room-1&conversation=session-1',
        ]}
      >
        <Routes>
          <Route
            path="/spaces/:spaceId/projects/:projectId/rooms"
            element={<AgentGroupsPage />}
          />
        </Routes>
      </MemoryRouter>,
    )

    expect((await screen.findAllByText('Research Room')).length).toBeGreaterThan(0)
    await waitFor(() => expect(projectsApi.readers).toHaveBeenCalledWith('project-1'))
    expect(screen.queryByText('Choose Project')).not.toBeInTheDocument()
  })

  it('attributes human messages by name and shows streamed Run lifecycle progress', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [
        {
          id: 'message-owner',
          session_id: 'session-1',
          space_id: 'space-1',
          user_id: 'user-1',
          sender_agent_id: null,
          role: 'user',
          content: 'Owner contribution',
          metadata_json: null,
          created_at: '2026-07-26T00:00:01.000Z',
        },
        {
          id: 'message-member',
          session_id: 'session-1',
          space_id: 'space-1',
          user_id: 'user-2',
          sender_agent_id: null,
          role: 'user',
          content: 'Member contribution',
          metadata_json: { run_ids: ['run-1'] },
          created_at: '2026-07-26T00:00:02.000Z',
        },
  ],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get).mockResolvedValue({
      id: 'run-1',
      status: 'running',
    } as Run)
    vi.mocked(runsApi.streamTurn).mockImplementation(async (_runId, options) => {
      options.onTurn(workingTurn('run-1', [
        { type: 'tool_call', index: 0, call_id: 'c1', name: 'Agent started',
          kind: null, status: 'running', input: null, output: null },
      ]))
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('Owner contribution')).toBeInTheDocument()
    expect(screen.getByText('Member contribution')).toBeInTheDocument()
    expect(screen.getAllByText('Owner').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Member').length).toBeGreaterThan(0)
    expect(await screen.findByText('Agent started')).toBeInTheDocument()
  })

  it('renders one live turn per recipient when a message fans out to several Agents, each named', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue({
      ...detail,
      agent_members: [
        ...detail.agent_members,
        { ...detail.agent_members[0]!, id: 'agent-member-2', agent_id: 'agent-2', agent_name: 'Critical Reviewer', agent_kind: 'standard', role: 'member' },
      ],
    })
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-fanout',
        session_id: 'session-1',
        space_id: 'space-1',
        user_id: 'user-1',
        sender_agent_id: null,
        role: 'user',
        content: '@Manager @Reviewer compare notes',
        metadata_json: { run_ids: ['run-manager', 'run-reviewer'] },
        created_at: '2026-07-26T00:00:01.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get).mockImplementation(async runId => ({
      id: runId,
      status: runId === 'run-reviewer' ? 'waiting_for_dependency' : 'running',
      agent_id: runId === 'run-reviewer' ? 'agent-2' : 'agent-1',
      // Fan-out recipients share a technical root for serialization; that is
      // not an Agent delegation and must not be labelled as one.
      parent_run_id: runId === 'run-reviewer' ? 'run-manager' : null,
    }) as Run)
    vi.mocked(runsApi.streamTurn).mockImplementation(async (runId, options) => {
      options.onTurn(workingTurn(runId, [
        { type: 'tool_call', index: 0, call_id: `${runId}-c1`, name: `${runId} started`,
          kind: null, status: 'running', input: null, output: null },
      ]))
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('@Manager @Reviewer compare notes')).toBeInTheDocument()
    // Both recipients have a place in the timeline, but the serialized
    // second recipient is waiting rather than falsely shown as working.
    expect(await screen.findByText('run-manager started')).toBeInTheDocument()
    expect(screen.queryByText('run-reviewer started')).not.toBeInTheDocument()
    expect(runsApi.streamTurn).toHaveBeenCalledWith('run-manager', expect.anything())
    expect(runsApi.streamTurn).toHaveBeenCalledWith('run-reviewer', expect.anything())
    // Status and Stop belong beside each Agent, never duplicated under the
    // person's message.
    await waitFor(() => expect(within(screen.getByTestId('turn-run-reviewer')).getByText('Critical Reviewer')).toBeInTheDocument())
    expect(within(screen.getByTestId('turn-run-manager')).getByText('Space Assistant')).toBeInTheDocument()
    expect(within(screen.getByTestId('turn-run-reviewer')).queryByText(/delegated by/)).not.toBeInTheDocument()
    expect(within(screen.getByTestId('turn-run-reviewer')).getByText('Waiting for previous Agent…')).toBeInTheDocument()
    expect(within(screen.getByTestId('turn-run-manager')).getByText('Working…')).toBeInTheDocument()
    expect(within(screen.getByTestId('turn-run-reviewer')).getByTestId('conversation-run-controls-run-reviewer')).toBeInTheDocument()
    expect(within(screen.getByTestId('turn-run-manager')).getByTestId('conversation-run-controls-run-manager')).toBeInTheDocument()
    expect(screen.getAllByText('Working…')).toHaveLength(1)
  })

  it('keeps a failed turn on screen, because nothing else says what went wrong', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-failed',
        session_id: 'session-1',
        space_id: 'space-1',
        user_id: 'user-1',
        sender_agent_id: null,
        role: 'user',
        content: 'Do the thing.',
        metadata_json: { run_ids: ['run-failed'] },
        created_at: '2026-07-26T00:00:02.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    // A failed Run writes no assistant message, so its turn is the only
    // account of the failure. Dropping it when the Run goes terminal would
    // take that away and leave an empty conversation.
    vi.mocked(runsApi.get).mockResolvedValue({ id: 'run-failed', status: 'failed' } as unknown as Run)
    // Already terminal when this surface first sees it, so there is nothing
    // to stream: the turn is read once.
    vi.mocked(runsApi.turn).mockResolvedValue({
      ...workingTurn('run-failed', [{
        type: 'diagnostic', index: 0, level: 'error',
        text: 'No credential profile is available for this runtime.',
        error_code: 'cli_credential_unavailable',
      }]),
      state: 'failed',
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('No credential profile is available for this runtime.')).toBeInTheDocument()
  })

  it.each([true, false])('removes the superseded failure after Retry regardless of Project writer status (%s)', async writable => {
    vi.mocked(roomsApi.get).mockResolvedValue({ ...detail, viewer_can_write: writable })
    let retried = false
    vi.mocked(roomsApi.messages).mockImplementation(async () => retried ? {
      items: [{
        id: 'message-user', session_id: 'session-1', space_id: 'space-1',
        user_id: 'user-1', sender_agent_id: null, role: 'user', content: 'Try this.',
        metadata_json: {
          run_ids: ['run-old'], retry_run_ids: ['run-new'],
          retry_superseded_run_ids: ['run-old'],
        },
        created_at: '2026-07-26T00:00:01.000Z',
      }],
      task_group_ids: ['group-1'], limit: 200, offset: 0,
    } : {
      items: [
        {
          id: 'message-user', session_id: 'session-1', space_id: 'space-1',
          user_id: 'user-1', sender_agent_id: null, role: 'user', content: 'Try this.',
          metadata_json: { run_ids: ['run-old'] }, created_at: '2026-07-26T00:00:01.000Z',
        },
        {
          id: 'message-error', session_id: 'session-1', space_id: 'space-1',
          user_id: null, sender_agent_id: 'agent-1', role: 'assistant',
          content: 'Room task failed: upstream refused.', run_id: 'run-old',
          metadata_json: { status: 'failed', error_code: 'runtime_nonzero_exit' },
          created_at: '2026-07-26T00:00:02.000Z',
        },
      ],
      task_group_ids: ['group-1'], limit: 200, offset: 0,
    })
    vi.mocked(runsApi.get).mockImplementation(async runId => ({
      id: runId,
      status: runId === 'run-old' ? 'failed' : 'queued',
    }) as Run)
    vi.mocked(runsApi.turn).mockResolvedValue({
      ...workingTurn('run-old', []), state: 'failed',
    })
    vi.mocked(roomsApi.retryMessage).mockImplementation(async () => {
      retried = true
      return {
        schema_version: 'conversation_retry.v1', session_id: 'session-1',
        run_id: 'run-new', run_ids: ['run-new'], retry_of_run_id: 'run-old',
        user_message_id: 'message-user', status: 'queued',
        event_stream_url: '/api/v1/runs/run-new/turn/stream', reused: false,
      }
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    await waitFor(() => expect(screen.getByText('Room task failed: upstream refused.')).toBeInTheDocument())
    fireEvent.click(await screen.findByRole('button', { name: 'Retry turn' }))

    await waitFor(() => expect(roomsApi.retryMessage).toHaveBeenCalledWith(
      'room-1', 'session-1', 'run-old', expect.any(Object),
    ))
    await waitFor(() => expect(screen.queryByText('Room task failed: upstream refused.')).not.toBeInTheDocument())
    expect(screen.queryByTestId('conversation-run-controls-run-old')).not.toBeInTheDocument()
    expect(screen.getByTestId('conversation-run-controls-run-new')).toBeInTheDocument()
  })

  it('puts a backfilled delegated reply above the newest request when a poll overtakes Retry', async () => {
    const request: RoomMessage = {
      id: 'message-user', session_id: 'session-1', space_id: 'space-1',
      user_id: 'user-1', sender_agent_id: null, role: 'user', content: 'Retry this merge.',
      metadata_json: { run_ids: ['run-failed'] }, created_at: '2026-11-27T13:33:00.000Z',
    }
    const history = Array.from({ length: 48 }, (_, index) => ({
      ...request, id: `message-history-${index}`, content: `History ${index}`,
      metadata_json: null, created_at: '2026-11-27T11:00:00.000Z',
    }))
    const failed: RoomMessage = {
      ...request, id: 'message-failure', user_id: null, sender_agent_id: 'agent-1', role: 'assistant',
      content: 'Room task failed: checkout is busy.', run_id: 'run-failed', metadata_json: null,
      created_at: '2026-11-27T13:34:00.000Z',
    }
    const historical: RoomMessage = {
      ...failed, id: 'message-delegation', run_id: 'run-child', content: 'Yesterday’s delegation.',
      created_at: '2026-11-26T20:38:00.000Z',
    }
    const initial = { items: [...history, request, failed], task_group_ids: ['group-1'], limit: 50, offset: 0 }
    const refreshed = {
      ...initial,
      items: [historical, ...history, { ...request, metadata_json: {
        run_ids: ['run-failed'], retry_run_ids: ['run-new'], retry_superseded_run_ids: ['run-failed'],
      } }],
    }
    let finishRetryRead!: (page: typeof refreshed) => void
    const retryRead = new Promise<typeof refreshed>(resolve => { finishRetryRead = resolve })
    let finishOlderRead!: (page: typeof initial) => void
    const olderRead = new Promise<typeof initial>(resolve => { finishOlderRead = resolve })
    let latestReads = 0
    vi.mocked(roomsApi.messages).mockImplementation(async (_room, _session, paging) => {
      if (paging?.offset === 50) return olderRead
      latestReads += 1
      if (latestReads === 1) return initial
      return latestReads === 2 ? retryRead : refreshed
    })
    vi.mocked(roomsApi.retryMessage).mockResolvedValue({
      schema_version: 'conversation_retry.v1', session_id: 'session-1',
      run_id: 'run-new', run_ids: ['run-new'], retry_of_run_id: 'run-failed',
      user_message_id: request.id, status: 'queued', event_stream_url: '/api/v1/runs/run-new/turn/stream',
    })
    vi.mocked(runsApi.get).mockImplementation(async id => ({
      id, agent_id: 'agent-1', status: id === 'run-new' ? 'running' : id === 'run-child' ? 'succeeded' : 'failed',
      ...(id === 'run-child' ? { parent_run_id: 'run-yesterday', delegation_id: 'delegation-1' } : {}),
    }) as Run)
    vi.mocked(runsApi.turn).mockImplementation(async id => id === 'run-failed'
      ? { ...workingTurn(id, []), state: 'failed' } : doneTurn(id, []))
    vi.mocked(runsApi.streamTurn).mockImplementation(() => new Promise(() => {}))

    vi.useFakeTimers()
    try {
      renderRooms('/rooms?room=room-1&conversation=session-1')
      await act(async () => { await Promise.resolve() })
      fireEvent.click(screen.getByRole('button', { name: 'Load older' }))
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry turn' })))
      expect(latestReads).toBe(2)
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(screen.queryByText(failed.content)).not.toBeInTheDocument()
      const result = screen.getByText('Delegated result · expand to read')
      const current = screen.getByText(request.content)
      expect(result.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(screen.getByTestId('conversation-run-controls-run-new')).toBeInTheDocument()
      // The older offset and overtaken Retry read both belong to earlier windows.
      await act(async () => {
        finishOlderRead({ ...initial, offset: 50, items: [{ ...historical, content: 'Stale version from the earlier page.' }] })
        finishRetryRead(refreshed)
      })
      expect(screen.queryByText('Stale version from the earlier page.')).not.toBeInTheDocument()
      expect(screen.getAllByText('Delegated result · expand to read')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['succeeded', 'degraded', 'failed', 'missing-origin'] as const)('offers Retry on a multi-recipient message only for a known, fully failed batch (%s)', async other => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [
        ...(other === 'missing-origin' ? [] : [{
          id: 'message-user', session_id: 'session-1', space_id: 'space-1',
          user_id: 'user-1', sender_agent_id: null, role: 'user' as const, content: 'Two tasks.',
          metadata_json: { run_ids: ['run-a', 'run-b'] }, created_at: '2026-07-26T00:00:01.000Z',
        }]),
        {
          id: 'message-a', session_id: 'session-1', space_id: 'space-1',
          user_id: null, sender_agent_id: 'agent-1', role: 'assistant',
          content: 'Room task failed: upstream refused.', run_id: 'run-a',
          metadata_json: { status: 'failed', error_code: 'runtime_nonzero_exit' },
          created_at: '2026-07-26T00:00:02.000Z',
        },
        {
          id: 'message-b', session_id: 'session-1', space_id: 'space-1',
          user_id: null, sender_agent_id: 'agent-1', role: 'assistant',
          content: other === 'failed' ? 'Room task failed: also refused.' : 'Checked the numbers.', run_id: 'run-b',
          metadata_json: other === 'failed' ? { status: 'failed', error_code: 'runtime_nonzero_exit' } : {},
          created_at: '2026-07-26T00:00:03.000Z',
        },
      ],
      task_group_ids: ['group-1'], limit: 200, offset: 0,
    })
    vi.mocked(runsApi.get).mockImplementation(async runId => ({
      id: runId, status: runId === 'run-a' || other === 'missing-origin' ? 'failed' : other,
    }) as Run)
    vi.mocked(runsApi.turn).mockImplementation(async runId => ({
      ...workingTurn(runId, []), state: runId === 'run-a' || other === 'failed' ? 'failed' : 'done',
    }))

    renderRooms('/rooms?room=room-1&conversation=session-1')

    const controls = await screen.findByTestId('conversation-run-controls-run-a')
    if (other === 'failed') {
      expect(await within(controls).findByRole('button', { name: 'Retry turn' })).toBeVisible()
      return
    }
    // Retrying run-a would dispatch the whole message again, run-b's completed work included.
    if (other !== 'missing-origin') {
      expect(await within(controls).findByText(/Another Agent of this message finished its work/)).toBeVisible()
    }
    expect(within(controls).queryByRole('button', { name: 'Retry turn' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry turn' })).not.toBeInTheDocument()
  })

  it('asks once for a terminal Run\'s turn, and tries again if that ask fails', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-retry',
        session_id: 'session-1',
        space_id: 'space-1',
        user_id: 'user-1',
        sender_agent_id: null,
        role: 'user',
        content: 'Do the thing.',
        metadata_json: { run_ids: ['run-retry'] },
        created_at: '2026-07-26T00:00:02.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get).mockResolvedValue({ id: 'run-retry', status: 'failed' } as unknown as Run)
    // One blip, then it works. Holding the "already asked" mark through a
    // failure would make that blip permanent — and this Run's turn is the
    // only account of why it failed.
    vi.mocked(runsApi.turn)
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValue({
        ...workingTurn('run-retry', [{
          type: 'diagnostic', index: 0, level: 'error',
          text: 'Upstream refused.', error_code: 'provider_unavailable',
        }]),
        state: 'failed',
      })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('Upstream refused.')).toBeInTheDocument()
    // Twice: the blip, then the retry. The in-flight mark this asserts is
    // released on failure — held, it would make one blip permanent, and this
    // Run's turn is the only account of why it failed.
    expect(runsApi.turn).toHaveBeenCalledTimes(2)
  })

  it('asks for a terminal turn once, not once per poll', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-once',
        session_id: 'session-1',
        space_id: 'space-1',
        user_id: 'user-1',
        sender_agent_id: null,
        role: 'user',
        content: 'Do the thing.',
        metadata_json: { run_ids: ['run-once'] },
        created_at: '2026-07-26T00:00:02.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get).mockResolvedValue({ id: 'run-once', status: 'failed' } as unknown as Run)
    // Never resolving: the window this guards is the one before the first
    // answer lands, when `liveTurns` cannot yet absorb a repeat. Only a
    // driven poll opens it — a `waitFor` does not.
    vi.mocked(runsApi.turn).mockReturnValue(new Promise(() => {}))

    vi.useFakeTimers()
    try {
      renderRooms('/rooms?room=room-1&conversation=session-1')
      await act(async () => { await vi.advanceTimersByTimeAsync(16) })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(runsApi.turn).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('hides a finished turn\'s successful tools beside its reply', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [
        {
          id: 'message-ask', session_id: 'session-1', space_id: 'space-1',
          user_id: 'user-1', sender_agent_id: null, role: 'user',
          content: 'Find it.', metadata_json: { run_ids: ['run-fold'] },
          created_at: '2026-07-26T00:00:02.000Z',
        },
        {
          id: 'message-reply', session_id: 'session-1', space_id: 'space-1',
          user_id: null, sender_agent_id: 'agent-1', role: 'assistant',
          content: 'Found three.', metadata_json: null, run_id: 'run-fold',
          created_at: '2026-07-26T00:00:03.000Z',
        },
      ],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get).mockResolvedValue({ id: 'run-fold', status: 'running' } as unknown as Run)
    // As the server streams it: the steps, then the state it settled in
    // before the stream closes. The turn's own state is what the surface
    // renders — the server decides it with facts a client does not have.
    vi.mocked(runsApi.streamTurn).mockImplementation(async (_runId, options) => {
      const parts: TurnPart[] = [{
        type: 'tool_call', index: 0, call_id: 'c1', name: 'search',
        kind: null, status: 'succeeded', input: null, output: null,
      }]
      options.onTurn(workingTurn('run-fold', parts))
      options.onTurn(doneTurn('run-fold', parts))
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('Found three.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /show work/ })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('search')).not.toBeInTheDocument()
  })

  it('keeps saying it is blocked once the pause notice arrives as a reply', async () => {
    // The server writes an assistant row at the pause, not only at the end
    // (`chatTurnFinalizer` posts the waiting-for-review notice under the
    // Agent's name). So a paused Run reaches a steady state where a reply and
    // a blocked turn coexist. Do not read "there is a reply" as "the turn is
    // over". That drops the approval link a paused turn shows.
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [
        {
          id: 'message-ask', session_id: 'session-1', space_id: 'space-1',
          user_id: 'user-1', sender_agent_id: null, role: 'user',
          content: 'Do the protected thing.', metadata_json: { run_ids: ['run-paused'] },
          created_at: '2026-07-26T00:00:02.000Z',
        },
        {
          id: 'message-notice', session_id: 'session-1', space_id: 'space-1',
          user_id: null, sender_agent_id: 'agent-1', role: 'assistant',
          content: 'Waiting for approval before continuing.', metadata_json: null,
          run_id: 'run-paused', created_at: '2026-07-26T00:00:03.000Z',
        },
      ],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get).mockResolvedValue({
      id: 'run-paused', status: 'waiting_for_review',
      error_json: { authorization_request_id: 'authorization-1' },
    } as unknown as Run)
    vi.mocked(runsApi.streamTurn).mockImplementation((_runId, options) => {
      options.onTurn({ ...workingTurn('run-paused', []), state: 'blocked', blocked_on: 'authorization' })
      return new Promise(() => {})
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('Waiting for approval before continuing.')).toBeInTheDocument()
    expect(screen.getByText('approval needed')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Review request' })).toBeInTheDocument()
  })

  it('re-watches a paused Run whose stream went away, keeping the approval link', async () => {
    // The server keeps a blocked stream open on purpose — the turn resumes
    // when somebody decides — so it waits at human pace and a proxy idle
    // timeout on that connection is the ordinary ending. The Room's own
    // recovery is to watch it again: a paused Run stays in the watch set, so
    // the next poll re-opens the stream and the link comes back.
    //
    // What must NOT happen is the read-once path claiming it: a paused Run is
    // skipped there by design, so a turn released to it would be lost for
    // good.
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-notice', session_id: 'session-1', space_id: 'space-1',
        user_id: null, sender_agent_id: 'agent-1', role: 'assistant',
        content: 'Waiting for approval before continuing.', metadata_json: null,
        run_id: 'run-timeout', created_at: '2026-07-26T00:00:03.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get).mockResolvedValue({
      id: 'run-timeout', status: 'waiting_for_review',
      error_json: { authorization_request_id: 'authorization-1' },
    } as unknown as Run)
    let endStream!: () => void
    vi.mocked(runsApi.streamTurn).mockImplementation((_runId, options) => {
      options.onTurn({ ...workingTurn('run-timeout', []), state: 'blocked', blocked_on: 'authorization' })
      return new Promise((_resolve, rejectStream) => {
        endStream = () => rejectStream(new ApiRequestError('Run turn stream ended before the turn settled', 502))
      })
    })

    vi.useFakeTimers()
    try {
      renderRooms('/rooms?room=room-1&conversation=session-1')
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(screen.getByText('approval needed')).toBeInTheDocument()

      await act(async () => { endStream() })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })

      // Watched again rather than abandoned.
      expect(vi.mocked(runsApi.streamTurn).mock.calls.length).toBeGreaterThan(1)
      expect(screen.getByText('approval needed')).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Review request' })).toBeInTheDocument()
      // Never handed to the read-once path, which skips a paused Run.
      expect(vi.mocked(runsApi.turn)).not.toHaveBeenCalledWith('run-timeout', expect.any(Object))
    } finally {
      vi.useRealTimers()
    }
  })

  it('forgets a paused Run whose turn this viewer may no longer read, without asking every poll', async () => {
    // A refusal is not a dropped connection: the Run was made private, the
    // viewer removed. The approval link and the turn go, and the next poll
    // must not reopen the same refused stream with a notice each time.
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-ask', session_id: 'session-1', space_id: 'space-1',
        user_id: 'user-1', sender_agent_id: null, role: 'user',
        content: 'Do the protected thing.', metadata_json: { run_ids: ['run-revoked'] },
        created_at: '2026-07-26T00:00:02.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get)
      .mockResolvedValueOnce({
        id: 'run-revoked', status: 'waiting_for_review', agent_id: 'agent-1',
        error_json: { authorization_request_id: 'authorization-1' },
      } as unknown as Run)
      .mockRejectedValue(new ApiRequestError('Run not found', 404))
    let refuse!: () => void
    vi.mocked(runsApi.streamTurn).mockImplementation((_runId, options) => {
      options.onTurn({ ...workingTurn('run-revoked', []), state: 'blocked', blocked_on: 'authorization' })
      return new Promise((_resolve, reject) => {
        refuse = () => reject(new ApiRequestError('Run not found', 404))
      })
    })
    const toastError = vi.spyOn(toast, 'error')

    vi.useFakeTimers()
    try {
      renderRooms('/rooms?room=room-1&conversation=session-1')
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(screen.getByText('approval needed')).toBeInTheDocument()

      await act(async () => { refuse() })
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })

      expect(screen.queryByText('approval needed')).not.toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'Review request' })).not.toBeInTheDocument()
      expect(runsApi.streamTurn).toHaveBeenCalledTimes(1)
      expect(toastError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      toastError.mockRestore()
    }
  })

  it('leaves a conversation the viewer is refused and shows the Room without it', async () => {
    // The conversation was deleted, or its audience no longer includes this
    // viewer, while the page had it open. Nothing read under the earlier
    // access stays on the page, and the Room is read again as the viewer now is.
    const protectedPage = {
      items: [{
        id: 'message-protected', session_id: 'session-1', space_id: 'space-1',
        user_id: 'user-1', sender_agent_id: null, role: 'user',
        content: 'Protected words.', metadata_json: null,
        created_at: '2026-07-26T00:00:02.000Z',
      }],
      task_group_ids: [], limit: 200, offset: 0,
    }
    let refused = false
    vi.mocked(roomsApi.messages).mockImplementation((async () => {
      if (refused) throw new ApiRequestError('Conversation not found', 404)
      return protectedPage
    }) as never)
    const listed = await roomsApi.conversations('room-1', { limit: 100, offset: 0 })
    vi.mocked(roomsApi.conversations).mockClear()
    vi.mocked(roomsApi.conversations).mockImplementation((async () => refused ? { items: [], total: 0, limit: 100, offset: 0 } : listed) as never)

    vi.useFakeTimers()
    try {
      renderRooms('/rooms?room=room-1&conversation=session-1')
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(screen.getByText('Protected words.')).toBeInTheDocument()
      const roomReads = vi.mocked(roomsApi.get).mock.calls.length

      refused = true
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })

      expect(screen.queryByText('Protected words.')).not.toBeInTheDocument()
      expect(vi.mocked(roomsApi.get).mock.calls.length).toBeGreaterThan(roomReads)
      // Back on the Room's list, which no longer has the conversation.
      expect(screen.queryByRole('main', { name: 'Conversation' })).not.toBeInTheDocument()
      expect(screen.getByText('No conversations yet')).toBeInTheDocument()
      // The refused conversation is not read again.
      const reads = vi.mocked(roomsApi.messages).mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      expect(roomsApi.messages).toHaveBeenCalledTimes(reads)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a late refusal of the Room it left off the Room switched to', async () => {
    // The conversation was refused, so the page reads its Room again; the person
    // moves to another Room before that read answers. Its late refusal is the
    // previous Room's news, not a failure of the Room now on screen.
    const secondRoom = { ...room, id: 'room-2', title: 'Second Room' }
    let refused = false
    vi.mocked(roomsApi.messages).mockImplementation((async () => {
      if (refused) throw new ApiRequestError('Conversation not found', 404)
      return { items: [], task_group_ids: [], limit: 200, offset: 0 }
    }) as never)
    const reread = { first: null as null | ((error: unknown) => void), second: null as null | ((value: unknown) => void) }
    vi.mocked(roomsApi.get).mockImplementation((async (id: string) => {
      if (!refused) return detail
      return new Promise((resolve, reject) => {
        if (id === 'room-1') reread.first = reject
        else reread.second = resolve
      })
    }) as never)
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 'test-toast')
    let go!: (path: string) => void
    function Navigator() { go = useNavigate(); return null }
    vi.useFakeTimers()
    try {
      render(<MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/rooms?room=room-1&conversation=session-1']}>
        <Routes><Route path="/spaces/:spaceId/projects/:projectId/rooms" element={<><AgentGroupsPage /><Navigator /></>} /></Routes>
      </MemoryRouter>)
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      refused = true
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
      expect(reread.first).not.toBeNull()

      await act(async () => { go('/spaces/space-1/projects/project-1/rooms?room=room-2') })
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(reread.second).not.toBeNull()
      await act(async () => { reread.first!(new ApiRequestError('Room not found', 404)) })
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(screen.queryByText(/Room details could not be loaded/)).not.toBeInTheDocument()
      expect(toastError).not.toHaveBeenCalled()

      await act(async () => { reread.second!({ ...detail, room: secondRoom }) })
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(screen.getAllByText('Second Room').length).toBeGreaterThan(0)
      expect(screen.queryByText(/Room details could not be loaded/)).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
      toastError.mockRestore()
    }
  })

  it('reports nothing of a Room read still out once the person has left the Rooms page', async () => {
    // A refusal started a read of the Room; the person goes to another page before it answers.
    let refused = false
    vi.mocked(roomsApi.messages).mockImplementation((async () => {
      if (refused) throw new ApiRequestError('Conversation not found', 404)
      return { items: [], task_group_ids: [], limit: 200, offset: 0 }
    }) as never)
    let rejectReread: null | ((error: unknown) => void) = null
    vi.mocked(roomsApi.get).mockImplementation((async () => {
      if (!refused) return detail
      return new Promise((_resolve, reject) => { rejectReread = reject })
    }) as never)
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 'test-toast')
    let go!: (path: string) => void
    function Navigator() { go = useNavigate(); return null }
    vi.useFakeTimers()
    try {
      render(<MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/rooms?room=room-1&conversation=session-1']}>
        <Navigator />
        <Routes>
          <Route path="/spaces/:spaceId/projects/:projectId/rooms" element={<AgentGroupsPage />} />
          <Route path="/spaces/:spaceId/projects/:projectId/board" element={<p>Board page</p>} />
        </Routes>
      </MemoryRouter>)
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      refused = true
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
      expect(rejectReread).not.toBeNull()

      await act(async () => { go('/spaces/space-1/projects/project-1/board') })
      expect(screen.getByText('Board page')).toBeInTheDocument()
      await act(async () => { rejectReread!(new ApiRequestError('Room not found', 404)) })
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(toastError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      toastError.mockRestore()
    }
  })

  it('drops the Room and stops listing it once the Room itself is refused', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-protected', session_id: 'session-1', space_id: 'space-1',
        user_id: 'user-1', sender_agent_id: null, role: 'user',
        content: 'Protected words.', metadata_json: null,
        created_at: '2026-07-26T00:00:02.000Z',
      }],
      task_group_ids: [], limit: 200, offset: 0,
    })
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 'test-toast')
    vi.useFakeTimers()
    try {
      renderRooms('/rooms?room=room-1&conversation=session-1')
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(screen.getByText('Protected words.')).toBeInTheDocument()

      // The viewer was removed from the Room: every read of it is refused from here on.
      const refusal = () => new ApiRequestError('Room not found', 404)
      vi.mocked(roomsApi.messages).mockImplementation((async () => { throw refusal() }) as never)
      vi.mocked(roomsApi.conversations).mockImplementation((async () => { throw refusal() }) as never)
      vi.mocked(roomsApi.get).mockImplementation((async () => { throw refusal() }) as never)
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })

      expect(screen.queryByText('Protected words.')).not.toBeInTheDocument()
      expect(screen.getByText(/Room details could not be loaded/)).toBeInTheDocument()
      // Both polls lost access at once; the person is told once.
      expect(toastError).toHaveBeenCalledTimes(1)
      // Neither the conversation nor the Room's list is asked for again.
      const messageReads = vi.mocked(roomsApi.messages).mock.calls.length
      const listReads = vi.mocked(roomsApi.conversations).mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(roomsApi.messages).toHaveBeenCalledTimes(messageReads)
      expect(roomsApi.conversations).toHaveBeenCalledTimes(listReads)
    } finally {
      vi.useRealTimers()
      toastError.mockRestore()
    }
  })

  it('does not stream or read the turn of a Run shown only as a summary', async () => {
    // Its body is withheld from this viewer, so both reads would be refused.
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-ask', session_id: 'session-1', space_id: 'space-1',
        user_id: 'user-1', sender_agent_id: null, role: 'user',
        content: 'Check the private inbox.', metadata_json: { run_ids: ['run-summary'] },
        created_at: '2026-07-26T00:00:02.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get).mockResolvedValue({
      id: 'run-summary', status: 'running', agent_id: 'agent-1', effective_access_level: 'summary',
    } as unknown as Run)

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('Check the private inbox.')).toBeInTheDocument()
    await waitFor(() => expect(runsApi.get).toHaveBeenCalledWith('run-summary', expect.anything()))
    expect(runsApi.streamTurn).not.toHaveBeenCalled()
    expect(runsApi.turn).not.toHaveBeenCalledWith('run-summary', expect.anything())
  })

  it('does not leave a cold-loaded Room reply saying the Agent is still working', async () => {
    // Same race as the chat panel's: the reply is written before
    // `chat_completed`, so a turn read back can still say `working` on
    // finished work — and a read is not a stream, so nothing corrects it.
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-lagging', session_id: 'session-1', space_id: 'space-1',
        user_id: null, sender_agent_id: 'agent-1', role: 'assistant',
        content: 'The answer is 42.', metadata_json: null, run_id: 'run-lagging',
        created_at: '2026-07-26T00:00:03.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get).mockResolvedValue({ id: 'run-lagging', status: 'succeeded' } as unknown as Run)
    vi.mocked(runsApi.turn).mockResolvedValue(workingTurn('run-lagging', [{
      type: 'tool_call', index: 0, call_id: 'c1', name: 'search',
      kind: null, status: 'succeeded', input: null, output: null,
    }]))

    renderRooms('/rooms?room=room-1&conversation=session-1')

    await waitFor(() => {
      expect(screen.getByText('The answer is 42.')).toBeInTheDocument()
      expect(screen.queryByText(/show work/)).not.toBeInTheDocument()
    }, { timeout: 3000 })
    expect(screen.queryByText('Working…')).not.toBeInTheDocument()
  })

  it('recovers a turn stranded by a broken stream, rather than saying "working" forever', async () => {
    // A stream that dies before the turn settles — a database error on the
    // poll, a dropped connection, a proxy timeout — leaves a turn on screen
    // saying the Agent is still working. Nothing else corrects it: the stream
    // is gone and the read-once effect skips any run a turn is held for.
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-stranded', session_id: 'session-1', space_id: 'space-1',
        user_id: null, sender_agent_id: 'agent-1', role: 'assistant',
        content: 'Done here.', metadata_json: null, run_id: 'run-stranded',
        created_at: '2026-07-26T00:00:03.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    // Running while the stream is alive — so the only turn on screen is the
    // streamed one, and the read-once effect cannot reach it. It goes
    // terminal once the stream has died, which is what makes recovery
    // possible. A stale hold must not keep the turn non-terminal.
    let streamDied = false
    vi.mocked(runsApi.get).mockImplementation(async () => ({
      id: 'run-stranded',
      status: streamDied ? 'succeeded' : 'running',
    } as unknown as Run))
    // The stranding, exactly as it happens: the working turn lands and is
    // held, and only then does the stream die. A mock that threw before
    // delivering anything would leave nothing held — and would pass whether
    // or not the surface recovers.
    let killStream!: () => void
    vi.mocked(runsApi.streamTurn).mockImplementation((_runId, options) => {
      options.onTurn(workingTurn('run-stranded', [{
        type: 'tool_call', index: 0, call_id: 'c1', name: 'search',
        kind: null, status: 'succeeded', input: null, output: null,
      }]))
      return new Promise((_resolve, rejectStream) => {
        killStream = () => {
          streamDied = true
          rejectStream(new Error('Run turn stream ended before the turn settled'))
        }
      })
    })
    vi.mocked(runsApi.turn).mockResolvedValue(doneTurn('run-stranded', [{
      type: 'tool_call', index: 0, call_id: 'c1', name: 'search',
      kind: null, status: 'succeeded', input: null, output: null,
    }]))

    // Recovery arrives on the next poll, and the poll slows to 5 s once no
    // Run is active — which is exactly the moment this test creates. The
    // clock is faked and advanced past it rather than waited out: a real 5 s
    // wait makes the test's runtime hostage to the surface's poll cadence.
    vi.useFakeTimers()
    try {
      renderRooms('/rooms?room=room-1&conversation=session-1')
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      // Stranded: the turn says the Agent is working, on a finished reply.
      expect(screen.getByText('Working…')).toBeInTheDocument()

      await act(async () => { killStream() })
      // Past the idle poll, so the released turn can be read back settled.
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })

      expect(screen.getByText('Done here.')).toBeInTheDocument()
      // Settled: successful tools stay hidden, and nothing claims the Agent is still going.
      expect(screen.getByRole('button', { name: /show work/ })).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByText('search')).not.toBeInTheDocument()
      expect(screen.queryByText('Working…')).not.toBeInTheDocument()
      expect(vi.mocked(runsApi.turn)).toHaveBeenCalledWith('run-stranded', expect.any(Object))
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not call a degraded Run failed — the server already decided it did not', async () => {
    // `degraded` records a non-blocking warning; the reply is complete.
    // `turnReadModel.turnState` maps it to `done` for exactly that reason, so
    // a surface that re-derives the state from the Run status stamps "Could
    // not complete" on a correct answer.
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-degraded', session_id: 'session-1', space_id: 'space-1',
        user_id: null, sender_agent_id: 'agent-1', role: 'assistant',
        content: 'Here is the answer you asked for.', metadata_json: null,
        run_id: 'run-degraded', created_at: '2026-07-26T00:00:03.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get).mockResolvedValue({ id: 'run-degraded', status: 'degraded' } as unknown as Run)
    vi.mocked(runsApi.turn).mockResolvedValue(doneTurn('run-degraded', [{
      type: 'tool_call', index: 0, call_id: 'c1', name: 'search',
      kind: null, status: 'succeeded', input: null, output: null,
    }]))

    renderRooms('/rooms?room=room-1&conversation=session-1')

    await waitFor(() => {
      expect(screen.getByText('Here is the answer you asked for.')).toBeInTheDocument()
      expect(screen.queryByText(/show work/)).not.toBeInTheDocument()
      expect(screen.queryByText('search')).not.toBeInTheDocument()
    })
    expect(screen.queryByText('Could not complete')).not.toBeInTheDocument()
  })

  it('reads a replied turn back on reload, so its work is still there', async () => {
    // Nothing streams on a reloaded page: the Run is already terminal. The
    // turn is still read for failure and diagnostic facts. Successful tools
    // stay hidden.
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-reply', session_id: 'session-1', space_id: 'space-1',
        user_id: null, sender_agent_id: 'agent-1', role: 'assistant',
        content: 'Found three.', metadata_json: null, run_id: 'run-old',
        created_at: '2026-07-26T00:00:03.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get).mockResolvedValue({ id: 'run-old', status: 'succeeded' } as unknown as Run)
    vi.mocked(runsApi.turn).mockResolvedValue(doneTurn('run-old', [{
      type: 'tool_call', index: 0, call_id: 'c1', name: 'search',
      kind: null, status: 'succeeded', input: null, output: null,
    }]))

    renderRooms('/rooms?room=room-1&conversation=session-1')

    await waitFor(() => {
      expect(screen.getByText('Found three.')).toBeInTheDocument()
      expect(vi.mocked(runsApi.turn)).toHaveBeenCalledWith('run-old', expect.any(Object))
    })
    expect(await screen.findByRole('button', { name: /show work/ })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('search')).not.toBeInTheDocument()
    expect(vi.mocked(runsApi.turn)).toHaveBeenCalledWith('run-old', expect.any(Object))
  })

  it('a Run that failed after writing its reply still says so, with its steps', async () => {
    // A failed Room Run writes `Room task failed (...)` as an assistant row.
    // Reading that reply as a finished turn would show the failure text with
    // no failure marker and no account of what went wrong.
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-fail', session_id: 'session-1', space_id: 'space-1',
        user_id: null, sender_agent_id: 'agent-1', role: 'assistant',
        content: 'Room task failed (provider_unavailable): upstream refused.',
        metadata_json: null, run_id: 'run-broken',
        created_at: '2026-07-26T00:00:03.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get).mockResolvedValue({ id: 'run-broken', status: 'failed' } as unknown as Run)
    vi.mocked(runsApi.turn).mockResolvedValue({
      ...doneTurn('run-broken', [{
        type: 'tool_call', index: 0, call_id: 'c1', name: 'write',
        kind: null, status: 'failed', input: null, output: null,
      }]),
      state: 'failed',
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('Could not complete')).toBeInTheDocument()
    // Failed work does not fold: the steps are the explanation.
    expect(await screen.findByText('write')).toBeInTheDocument()
  })

  it('shows a human action label instead of the internal review status', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-member',
        session_id: 'session-1',
        space_id: 'space-1',
        user_id: 'user-1',
        sender_agent_id: null,
        role: 'user',
        content: 'Continue with the protected action.',
        metadata_json: { run_ids: ['run-review'] },
        created_at: '2026-07-26T00:00:02.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(runsApi.get).mockResolvedValue({
      id: 'run-review',
      status: 'waiting_for_review',
      error_json: {
        authorization_request_id: 'authorization-1',
        error_text: 'Project file access requires approval.',
      },
    } as unknown as Run)
    // A paused turn keeps its stream: it is waiting on a person, not
    // finished, and the rest of it arrives once they decide. The stream is
    // left open here, as the server leaves it — a mock that resolves would
    // clear the controller for the surface and hide whether it handles a
    // still-open blocked stream at all.
    let opened = 0
    vi.mocked(runsApi.streamTurn).mockImplementation((_runId, options) => {
      opened += 1
      options.onTurn({ ...workingTurn('run-review', []), state: 'blocked', blocked_on: 'authorization' })
      return new Promise(() => {})
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('approval needed')).toBeInTheDocument()
    expect(screen.getByText('Review request')).toBeInTheDocument()
    expect(screen.queryByText('waiting_for_review')).not.toBeInTheDocument()
    // One stream, not one per render. Treating a blocked turn as finished
    // drops its controller while the stream is still open, and the watch
    // effect opens another on the next pass — thousands within a second.
    await new Promise(resolve => { setTimeout(resolve, 50) })
    expect(opened).toBe(1)
  })

  it.each(['disjoint', 'short', 'denied'] as const)('settles an older page after a Room history window changes (%s)', async scenario => {
    const page = (prefix: string) => ({
      items: Array.from({ length: 50 }, (_, index) => ({
        id: `${prefix}-${index}`, session_id: 'session-1', space_id: 'space-1', user_id: 'user-1',
        sender_agent_id: null, role: 'user' as const, content: `${prefix} message ${index}`,
        metadata_json: null, created_at: `2026-07-26T00:00:${String(index).padStart(2, '0')}.000Z`,
      })),
      task_group_ids: [], limit: 50, offset: 0,
    })
    const initial = page('Initial')
    const latest = scenario === 'short' ? { ...initial, items: initial.items.slice(1) } : page('Latest')
    let finishOlder!: (result: typeof initial) => void
    let rejectOlder!: (error: Error) => void
    const older = new Promise<typeof initial>((resolve, reject) => { finishOlder = resolve; rejectOlder = reject })
    vi.mocked(roomsApi.messages).mockResolvedValueOnce(initial).mockReturnValueOnce(older).mockResolvedValue(latest)

    vi.useFakeTimers()
    try {
      renderRooms('/rooms?room=room-1&conversation=session-1')
      await act(async () => { await Promise.resolve() })
      fireEvent.click(screen.getByRole('button', { name: 'Load older' }))
      await act(() => vi.advanceTimersByTimeAsync(5_000))
      const refreshedText = latest.items[0]!.content
      expect(screen.getByText(refreshedText)).toBeInTheDocument()

      if (scenario === 'denied') {
        await act(async () => rejectOlder(new ApiRequestError('Conversation forbidden', 403)))
        expect(screen.queryByText(refreshedText)).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Load older' })).not.toBeInTheDocument()
        return
      }

      await act(async () => finishOlder({ ...initial, offset: 50, items: [
        { ...initial.items[0]!, id: 'stale-older', content: 'Stale older page' },
      ] }))
      expect(screen.queryByText('Stale older page')).not.toBeInTheDocument()
      const button = screen.queryByRole('button', { name: 'Load older' })
      if (scenario === 'short') expect(button).not.toBeInTheDocument()
      else expect(button).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('loads older Room history, and a later poll does not refetch terminal Runs', async () => {
    // The third `messages` call this test counts is the poll.
    const recent = Array.from({ length: 50 }, (_, index) => ({
      id: `message-${index}`, session_id: 'session-1', space_id: 'space-1', user_id: 'user-1',
      sender_agent_id: null, role: 'user' as const, content: `Recent ${index}`,
      metadata_json: index === 0 ? { run_ids: ['run-terminal'] } : null,
      created_at: `2026-07-26T00:00:${String(index).padStart(2, '0')}.000Z`,
    }))
    vi.mocked(roomsApi.messages)
      .mockResolvedValueOnce({ items: recent, task_group_ids: ['group-1'], limit: 50, offset: 0 })
      .mockResolvedValueOnce({
        items: [
          { ...recent[0], id: 'message-older', content: 'Oldest message' },
          { ...recent[0], content: 'Older copy of a loaded message' },
        ],
        task_group_ids: ['group-1'], limit: 50, offset: 50,
      })
      .mockResolvedValue({ items: recent, task_group_ids: ['group-1'], limit: 50, offset: 0 })
    vi.mocked(runsApi.get).mockResolvedValue({ id: 'run-terminal', status: 'succeeded' } as Run)

    vi.useFakeTimers()
    try {
      renderRooms('/rooms?room=room-1&conversation=session-1')
      await act(async () => { await Promise.resolve() })
      fireEvent.click(screen.getByRole('button', { name: 'Load older' }))
      fireEvent.click(screen.getByRole('button', { name: 'Load older' }))
      await act(async () => { await Promise.resolve() })
      expect(screen.getByText('Oldest message')).toBeInTheDocument()
      expect(screen.getByText('Recent 0')).toBeInTheDocument()
      expect(screen.queryByText('Older copy of a loaded message')).not.toBeInTheDocument()
      expect(roomsApi.messages).toHaveBeenCalledWith('room-1', 'session-1', { limit: 50, offset: 50 }, expect.any(Object))

      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(roomsApi.messages).toHaveBeenCalledTimes(3)
      expect(screen.queryByRole('button', { name: 'Load older' })).not.toBeInTheDocument()
      // A terminal Run was fetched once and is not asked about again.
      expect(runsApi.get).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders an inline Proposal card on an agent-drafted conclusion and accepts it without leaving the Room', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-conclusion',
        session_id: 'session-1',
        space_id: 'space-1',
        user_id: null,
        sender_agent_id: 'agent-1',
        role: 'assistant',
        content: 'I drafted a conclusion for this Thread.',
        metadata_json: {
          action_previews: [{
            action_id: 'inquiry.promote_knowledge',
            status: 'proposed',
            proposal_id: 'proposal-1',
            proposal_type: 'knowledge_create',
            title: 'Record conclusion: Does caching help?',
            summary: null,
            risk_level: 'medium',
          }],
        },
        created_at: '2026-07-26T00:00:03.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(proposalsApi.get).mockResolvedValue({ status: 'pending' } as Awaited<ReturnType<typeof proposalsApi.get>>)
    vi.mocked(proposalsApi.accept).mockResolvedValue({} as Awaited<ReturnType<typeof proposalsApi.accept>>)
    vi.mocked(roomsApi.continueAfterProposal).mockResolvedValue({
      id: 'message-continue',
      room_id: 'room-1',
      session_id: 'session-1',
      space_id: 'space-1',
      message_id: 'message-continue',
      task_group_ids: ['group-continue'],
      run_ids: ['run-continue'],
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('Record conclusion: Does caching help?')).toBeInTheDocument()
    expect(await screen.findByText('Needs confirmation')).toBeInTheDocument()
    expect(proposalsApi.get).toHaveBeenCalledWith('proposal-1', expect.any(Object))

    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(proposalsApi.accept).toHaveBeenCalledWith('proposal-1', expect.any(Object)))
    await waitFor(() => expect(roomsApi.continueAfterProposal).toHaveBeenCalledWith(
      'room-1',
      'session-1',
      expect.objectContaining({
        proposal_id: 'proposal-1',
      }), expect.any(Object),
    ))
    expect(await screen.findByText('Accepted')).toBeInTheDocument()
    expect(await screen.findByText('Promoted to Space knowledge. The assistant is continuing below.')).toBeInTheDocument()
    expect(runsApi.streamTurn).toHaveBeenCalledWith('run-continue', expect.any(Object))
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
  })

  it('shows a card that names one decider only to that person', async () => {
    // An Agent's persona is its owner's alone, by identity and not by role
    // (ADR 0003 §5). The member who asked for the change cannot accept it, so
    // they get no card — buttons that refuse are worse than nothing. The card
    // stays in the shared snapshot because that snapshot *is* the card; the
    // surface is what filters it.
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-persona',
        session_id: 'session-1',
        space_id: 'space-1',
        user_id: null,
        sender_agent_id: 'agent-1',
        role: 'assistant',
        content: 'I would change how I answer.',
        metadata_json: {
          action_previews: [{
            action_id: 'memory.remember',
            status: 'proposed',
            proposal_id: 'proposal-persona',
            proposal_type: 'memory_create',
            title: 'Change what I have become',
            summary: null,
            risk_level: 'low',
            decidable_by_user_id: 'user-2',
          }],
        },
        created_at: '2026-09-06T00:00:03.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    } as never)
    vi.mocked(proposalsApi.get).mockResolvedValue({ status: 'pending' } as Awaited<ReturnType<typeof proposalsApi.get>>)

    // `user-1` asked; `user-2` owns the Agent.
    renderRooms('/rooms?room=room-1&conversation=session-1')
    expect(await screen.findByText('I would change how I answer.')).toBeInTheDocument()
    expect(screen.queryByText('Change what I have become')).not.toBeInTheDocument()

    cleanup()
    mockedSpaceContext.userId = 'user-2'
    renderRooms('/rooms?room=room-1&conversation=session-1')
    expect(await screen.findByText('Change what I have become')).toBeInTheDocument()
  })

  it('refreshes a stale action-preview snapshot against the live Proposal on mount (already decided elsewhere)', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-conclusion',
        session_id: 'session-1',
        space_id: 'space-1',
        user_id: null,
        sender_agent_id: 'agent-1',
        role: 'assistant',
        content: 'I drafted a conclusion for this Thread.',
        // The stored snapshot is stale — the finalizer wrote 'proposed' once
        // and it is never updated after the Proposal is later decided.
        metadata_json: {
          action_previews: [{
            action_id: 'inquiry.promote_knowledge',
            status: 'proposed',
            proposal_id: 'proposal-2',
            proposal_type: 'knowledge_create',
            title: 'Record conclusion: Does caching help?',
            summary: null,
            risk_level: 'medium',
          }],
        },
        created_at: '2026-07-26T00:00:03.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(proposalsApi.get).mockResolvedValue({ status: 'rejected' } as Awaited<ReturnType<typeof proposalsApi.get>>)

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('Record conclusion: Does caching help?')).toBeInTheDocument()
    expect(await screen.findByText('Rejected')).toBeInTheDocument()
    expect(screen.queryByText('Needs confirmation')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
  })

  it('keeps superseded duplicate Proposal cards visible and non-interactive', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-duplicate-question',
        session_id: 'session-1',
        space_id: 'space-1',
        user_id: null,
        sender_agent_id: 'agent-1',
        role: 'assistant',
        content: 'A recovery attempted the same question again.',
        metadata_json: {
          action_previews: [{
            action_id: 'inquiry.promote_knowledge',
            status: 'proposed',
            proposal_id: 'proposal-duplicate',
            proposal_type: 'knowledge_create',
            title: 'Duplicate research question',
            summary: null,
            risk_level: 'medium',
          }],
        },
        created_at: '2026-07-26T00:00:03.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(proposalsApi.get).mockResolvedValue({ status: 'superseded' } as Awaited<ReturnType<typeof proposalsApi.get>>)

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('A recovery attempted the same question again.')).toBeInTheDocument()
    expect(await screen.findByText('Duplicate research question')).toBeInTheDocument()
    expect(await screen.findByText('Duplicate · merged')).toBeInTheDocument()
    expect(screen.getByText('This duplicate proposal was merged with an existing research question. No further confirmation is needed.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument()
  })

  it('lets an already accepted proposal resume the conversation visibly', async () => {
    const continuationResult = {
      id: 'message-resume',
      room_id: 'room-1',
      session_id: 'session-1',
      space_id: 'space-1',
      message_id: 'message-resume',
      task_group_ids: ['group-resume'],
      run_ids: ['run-resume'],
    }
    let resolveContinuation!: (value: typeof continuationResult) => void
    const continuationRequest = new Promise<typeof continuationResult>(resolve => {
      resolveContinuation = resolve
    })
    let finalizeRun: (() => void) | null = null
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-definition',
        session_id: 'session-1',
        space_id: 'space-1',
        user_id: null,
        sender_agent_id: 'agent-1',
        role: 'assistant',
        content: 'I drafted the Project definition.',
        metadata_json: {
          action_previews: [{
            action_id: 'project.propose_definition',
            status: 'proposed',
            proposal_id: 'proposal-definition',
            proposal_type: 'project_brief_publish',
            title: 'Define Project: Agent memory research',
            summary: null,
            risk_level: 'medium',
          }],
        },
        created_at: '2026-07-26T00:00:03.000Z',
      }],
      task_group_ids: ['group-1'],
      limit: 200,
      offset: 0,
    })
    vi.mocked(proposalsApi.get).mockResolvedValue({ status: 'accepted' } as Awaited<ReturnType<typeof proposalsApi.get>>)
    vi.mocked(roomsApi.continueAfterProposal).mockReturnValue(continuationRequest)
    vi.mocked(runsApi.streamTurn).mockImplementation(async (_runId, options) => {
      finalizeRun = () => options.onTurn({ ...workingTurn('run-1', []), state: 'done' })
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('Accepted')).toBeInTheDocument()
    expect(screen.getByText('Project goal, scope, and success criteria saved.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Continue to next step' }))
    expect(await screen.findByText('Accepted. Starting the next step…')).toBeInTheDocument()
    await waitFor(() => expect(roomsApi.continueAfterProposal).toHaveBeenCalledWith(
      'room-1',
      'session-1',
      expect.objectContaining({
        proposal_id: 'proposal-definition',
      }), expect.any(Object),
    ))
    await act(async () => resolveContinuation(continuationResult))
    expect(await screen.findByText('Accepted. The assistant is working…')).toBeInTheDocument()
    expect(await screen.findByText('Project goal, scope, and success criteria saved. The assistant is continuing below.')).toBeInTheDocument()

    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'message-finished',
        session_id: 'session-1',
        space_id: 'space-1',
        user_id: null,
        sender_agent_id: 'agent-1',
        role: 'assistant',
        content: '下一步已经准备好了。',
        run_id: 'run-resume',
        created_at: '2026-07-26T00:00:05.000Z',
      }],
      task_group_ids: ['group-resume'],
      limit: 200,
      offset: 0,
    })
    await waitFor(() => expect(finalizeRun).not.toBeNull())
    act(() => finalizeRun?.())
    expect(await screen.findByText('下一步已经准备好了。')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText('Accepted. The assistant is working…')).not.toBeInTheDocument())
  })

  it('surfaces the canonical Host recovery link before the first message', async () => {
    // A missing Host or CLI blocks the composer and keeps the draft. The
    // recovery link is the command center.
    vi.mocked(roomsApi.conversations).mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 } as never)
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&new=1')
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Anyone there?' } })
    await openEnvironmentSettings()
    expect(screen.getByRole('button', { name: 'Configure conversation' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /configure or reconnect host/i })).toHaveAttribute('href', '/spaces/space-1/command-center')
    expect(screen.queryByRole('link', { name: /configure cli/i })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', {name:'Close'}))
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(screen.getByLabelText('Room message')).toHaveValue('Anyone there?')
  })

  it('explicitly saves ACP controls before sending with the Room backend', async () => {
    vi.mocked(agentsApi.conversationBackends).mockResolvedValue({
      options: [{
        runtime_profile_id: 'runtime-cli', name: 'Codex', runtime_key: 'codex_cli', model_name: null,
        session_config_options: [{
          id: 'model', name: 'Model', description: null, category: 'model', type: 'select',
          current_value: 'gpt-5', options: [
            { value: 'gpt-5', name: 'GPT-5', description: null, group: null },
            { value: 'gpt-5.1', name: 'GPT-5.1', description: null, group: null },
          ],
        }, {
          id: 'fast', name: 'Fast mode', description: null, category: 'model_config',
          type: 'boolean', current_value: false,
        }],
      }],
      binding: { runtime_profile_id: 'runtime-cli', runtime_key: 'codex_cli' },
      session_config: [],
    })
    vi.mocked(roomsApi.sendMessage).mockResolvedValue({
      message: { id: 'm-new', session_id: 'session-1', role: 'user', content: 'Use this model', metadata_json: {} },
      conversation: initialConversation, task_group_ids: ['group-1'], run_ids: [],
    } as never)

    vi.mocked(agentsApi.saveConversationSessionConfig).mockImplementation(async (_id, data) => {
      const catalog = await agentsApi.conversationBackends('agent-1', {sessionId:'session-1'})
      vi.mocked(agentsApi.conversationBackends).mockResolvedValue({...catalog, session_config:data.session_config, allow_quota_model_switch:data.allow_quota_model_switch ?? false})
      return {session_config:data.session_config, allow_quota_model_switch:data.allow_quota_model_switch ?? false}
    })
    renderRooms('/rooms?room=room-1&conversation=session-1')
    fireEvent.click(await screen.findByRole('button', { name: 'Conversation settings · 1' }))
    await screen.findAllByText('GPT-5')
    fireEvent.click(screen.getByRole('switch', { name: 'Fast mode' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Automatically switch models when quota runs out/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-5.1' }))
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Fast mode' })).toBeEnabled())
    expect(vi.mocked(agentsApi.saveConversationSessionConfig).mock.calls[0]![1]).toEqual({
      session_id: 'session-1', runtime_profile_id: 'runtime-cli', session_config: [
        { id: 'fast', type: 'boolean', value: false, category: 'model_config' },
        { id: 'model', type: 'select', value: 'gpt-5.1', category: 'model' },
      ],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(agentsApi.saveConversationSessionConfig).toHaveBeenCalledWith('agent-1', {
      session_id: 'session-1', runtime_profile_id: 'runtime-cli', allow_quota_model_switch: true, session_config: [
        { id: 'model', type: 'select', value: 'gpt-5.1', category: 'model' },
        { id: 'fast', type: 'boolean', value: true, category: 'model_config' },
      ],
    }, expect.any(Object)))
    AGENT_OPERATION_SCHEMAS['conversation.session_config.save'].input.parse({agent_id:'agent-1',...vi.mocked(agentsApi.saveConversationSessionConfig).mock.calls[0]![1]})
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.change(screen.getByLabelText('Room message'), { target: { value: 'Use this model' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledWith('room-1', 'session-1', expect.objectContaining({
      backends: [{
        agent_id: 'agent-1', runtime_profile_id: 'runtime-cli',

      }],
    }), expect.any(Object)))
  })

  it('sends the full paste and keeps its transcript preview collapsed until opened', async () => {
    const pasted = 'Example text '.repeat(100).trim()
    const content = `Please summarize this\n\n${pasted}`
    vi.mocked(roomsApi.sendMessage).mockResolvedValueOnce({
      message: { id: 'm-pasted', session_id: 'session-1', role: 'user', content },
      conversation: initialConversation, run_ids: [], task_group_ids: [],
    } as never)
    renderRooms('/rooms?room=room-1&conversation=session-1')
    const editor = await screen.findByLabelText('Room message')
    const shortPaste = 'A short line\n'.repeat(10).trim()
    expect(fireEvent.paste(editor, { clipboardData: { getData: () => shortPaste, files: [] } })).toBe(true)
    expect(screen.queryByRole('button', { name: 'Edit message draft' })).not.toBeInTheDocument()
    fireEvent.paste(editor, { clipboardData: { getData: () => pasted, files: [] } })
    fireEvent.change(editor, { target: { value: 'Please summarize this' } })
    expect(screen.getByRole('button', { name: 'Edit message draft' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledWith('room-1', 'session-1',
      expect.objectContaining({ content }), expect.any(Object)))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Edit message draft' })).not.toBeInTheDocument())
    const preview = await screen.findByRole('button', { name: 'View full message' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByText(pasted)).not.toBeInTheDocument()
    fireEvent.click(preview)
    const dialog = screen.getByRole('dialog', { name: 'View full message' })
    expect(within(dialog).getByRole('textbox')).toHaveValue(content)
    expect(within(dialog).getByRole('textbox')).toHaveAttribute('readonly')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows a saved image when reopening a Room conversation', async () => {
    const originalURL = URL
    vi.stubGlobal('URL', class extends originalURL {
      static createObjectURL() { return 'blob:history-image' }
      static revokeObjectURL() {}
    })
    try {
      vi.mocked(conversationInputApi.imageBlob).mockResolvedValueOnce(new Blob(['image'], { type: 'image/png' }))
      vi.mocked(roomsApi.messages).mockResolvedValue({
        items: [{ id: 'm-image', session_id: 'session-1', role: 'user', content: '', input_parts: [{
          kind: 'image', media_id: 'media-history', filename: 'history.png', media_type: 'image/png', byte_size: 5,
        }] }],
        conversation: initialConversation, limit: 20, offset: 0, task_group_ids: [],
      } as never)
      renderRooms('/rooms?room=room-1&conversation=session-1')
      expect(await screen.findByAltText('history.png')).toHaveAttribute('src', 'blob:history-image')
      expect(conversationInputApi.imageBlob).toHaveBeenCalledWith('media-history', expect.objectContaining({ spaceId: 'space-1' }))
    } finally {
      cleanup()
      vi.unstubAllGlobals()
    }
  })

  it('asks which active Run takes an ordinary send when several could, keeping the draft, then shows its delivery', async () => {
    const candidates = [
      { run_id: 'run-live', agent_id: 'agent-1', agent_name: 'Manager', status: 'running', delivery: 'live', delegated: false, started_at: null },
      { run_id: 'run-parked', agent_id: 'agent-1', agent_name: 'Manager', status: 'waiting_for_dependency', delivery: 'with_results', delegated: true, started_at: null },
    ]
    vi.mocked(roomsApi.sendMessage)
      .mockRejectedValueOnce(new ApiRequestError('choose', 409, 'live_input_target_choice_required', { candidates }))
      .mockResolvedValueOnce({
        message: { id: 'm-live', session_id: 'session-1', role: 'user', content: 'Also check the migration', run_id: 'run-parked', metadata_json: {} },
        conversation: initialConversation, live: { run_id: 'run-parked', message_id: 'm-live', state: 'deferred' },
      } as never)
    renderRooms('/rooms?room=room-1&conversation=session-1')
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Also check the migration' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledWith('room-1', 'session-1',
      expect.objectContaining({ content: 'Also check the migration', live_target: 'auto', queue: true }), expect.any(Object)))
    fireEvent.click(await screen.findByRole('button', { name: 'Manager · waiting for results · delegated' }))
    expect(screen.getByLabelText('Room message')).toHaveTextContent('Also check the migration')
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenLastCalledWith('room-1', 'session-1',
      expect.objectContaining({ live_target: { run_id: 'run-parked' } }), expect.any(Object)))
    // Named as the person chose it, with what was sent, so several additions can be told apart.
    expect(await screen.findByText('Saved for Manager. It is delivered with the results it is waiting for.')).toBeInTheDocument()
    expect(screen.getByTestId('live-input-m-live')).toHaveTextContent('Also check the migration')
    expect(screen.queryByRole('button', { name: 'Manager · running now' })).not.toBeInTheDocument()
    expect(roomsApi.sendMessage).toHaveBeenCalledTimes(2)
  })

  it('refuses a chosen Run that can no longer take the draft instead of sending it ordinarily, and drops a choice the draft outgrew', async () => {
    const candidates = [
      { run_id: 'run-live', agent_id: 'agent-1', agent_name: 'Manager', status: 'running', delivery: 'live', delegated: false, started_at: null },
      { run_id: 'run-parked', agent_id: 'agent-1', agent_name: 'Manager', status: 'waiting_for_dependency', delivery: 'with_results', delegated: true, started_at: null },
    ]
    vi.mocked(roomsApi.sendMessage)
      .mockRejectedValueOnce(new ApiRequestError('choose', 409, 'live_input_target_choice_required', { candidates }))
      .mockRejectedValueOnce(new ApiRequestError('gone', 409, 'live_input_target_unavailable', { candidates: [] }))
      .mockRejectedValueOnce(new ApiRequestError('choose', 409, 'live_input_target_choice_required', { candidates }))
    renderRooms('/rooms?room=room-1&conversation=session-1')
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Also check the migration' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Manager · running now' }))
    // Refused: said so, nothing sent in its place, the draft kept for the person's next decision.
    expect(await screen.findByText('The run you chose can no longer take this message. Nothing was sent; send it again to post it as a new message.')).toBeInTheDocument()
    expect(roomsApi.sendMessage).toHaveBeenCalledTimes(2)
    expect(vi.mocked(roomsApi.sendMessage).mock.calls[1]![2]).toMatchObject({ live_target: { run_id: 'run-live' } })
    expect(screen.getByLabelText('Room message')).toHaveTextContent('Also check the migration')
    // A choice offered for one draft never applies to another.
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByRole('button', { name: 'Manager · running now' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Room message'), { target: { value: 'Something else entirely' } })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Manager · running now' })).not.toBeInTheDocument())
    expect(roomsApi.sendMessage).toHaveBeenCalledTimes(3)
  })

  it.each([
    new TypeError('Failed to fetch'),
    new ApiRequestError('in progress', 409, 'idempotency_in_progress'),
    Object.assign(new Error('read-back failed'), { cause: new ApiRequestError('not found', 404) }),
  ])('keeps the ordinary send key after %s', async firstFailure => {
    vi.mocked(roomsApi.sendMessage)
      .mockRejectedValueOnce(firstFailure)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    renderRooms('/rooms?room=room-1&conversation=session-1')
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Also check the migration' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledTimes(2))
    const [first, second] = vi.mocked(roomsApi.sendMessage).mock.calls.map(call => (call[3] as { idempotencyKey?: string }).idempotencyKey)
    expect(first).toEqual(expect.any(String))
    expect(second).toBe(first)
  })

  it('keeps the resend key and body until the ordinary replacement outcome is known', async () => {
    vi.mocked(roomsApi.sendMessage)
      .mockResolvedValueOnce({
        message: { id: 'm-live', session_id: 'session-1', role: 'user', content: 'Also check the migration', run_id: 'run-live', metadata_json: {} },
        conversation: initialConversation, live: { run_id: 'run-live', message_id: 'm-live', state: 'not_injected' },
      } as never)
      .mockRejectedValueOnce(new ApiRequestError('in progress', 409, 'idempotency_in_progress'))
      .mockRejectedValueOnce(Object.assign(new Error('read-back failed'), { cause: new ApiRequestError('not found', 404) }))
      .mockRejectedValueOnce(new ApiRequestError('conflict', 409, 'operation_conflict'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    renderRooms('/rooms?room=room-1&conversation=session-1')
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Also check the migration' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    const button = await screen.findByRole('button', { name: 'Send as a new message' })
    for (const calls of [2, 3, 4, 5]) {
      await waitFor(() => expect(button).toBeEnabled())
      fireEvent.click(button)
      await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledTimes(calls))
    }
    const [original, first, inProgress, unread, refused] = vi.mocked(roomsApi.sendMessage).mock.calls
    expect(first![2]).toMatchObject({ content: 'Also check the migration' })
    expect(first![2]).not.toHaveProperty('live_target')
    expect(inProgress![2]).toEqual(first![2])
    expect(unread![2]).toEqual(first![2])
    expect(first![3]!.idempotencyKey).not.toBe(original![3]!.idempotencyKey)
    expect(inProgress![3]!.idempotencyKey).toBe(first![3]!.idempotencyKey)
    expect(unread![3]!.idempotencyKey).toBe(first![3]!.idempotencyKey)
    expect(refused![3]!.idempotencyKey).not.toBe(first![3]!.idempotencyKey)
  })

  it('discards model and quota drafts and sends the original Room message without settings writes', async () => {
    vi.mocked(agentsApi.conversationBackends).mockResolvedValue({
      options: [{
        runtime_profile_id: 'runtime-cli', name: 'Codex', runtime_key: 'codex_cli', model_name: null,
        session_config_options: [{
          id: 'model', name: 'Model', description: null, category: 'model', type: 'select',
          current_value: 'gpt-5', options: [
            { value: 'gpt-5', name: 'GPT-5', description: null, group: null },
            { value: 'gpt-5.1', name: 'GPT-5.1', description: null, group: null },
          ],
        }, {
          id: 'fast', name: 'Fast mode', description: null, category: 'model_config',
          type: 'boolean', current_value: false,
        }],
      }],
      binding: { runtime_profile_id: 'runtime-cli', runtime_key: 'codex_cli' },
      session_config: [],
    })
    vi.mocked(roomsApi.sendMessage).mockResolvedValue({
      message: { id: 'm-new', session_id: 'session-1', role: 'user', content: 'Use this model', metadata_json: {} },
      conversation: initialConversation, task_group_ids: ['group-1'], run_ids: [],
    } as never)

    renderRooms('/rooms?room=room-1&conversation=session-1')
    fireEvent.click(await screen.findByRole('button', { name: 'Conversation settings · 1' }))
    await screen.findAllByText('GPT-5')
    fireEvent.click(screen.getByRole('switch', { name: 'Fast mode' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Automatically switch models when quota runs out/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.change(screen.getByLabelText('Room message'), { target: { value: 'Use this model' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByRole('dialog', { name: 'Conversation settings' })).toBeVisible()
    expect(roomsApi.sendMessage).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.getByLabelText('Room message')).toHaveValue('Use this model')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledWith('room-1', 'session-1', expect.objectContaining({ content: 'Use this model' }), expect.any(Object)))
    expect(agentsApi.saveConversationSessionConfig).not.toHaveBeenCalled()
  })

  it('keeps multi-Agent model controls behind one labelled settings entry', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue(detailWithReviewer)
    const preflight = await sessionsApi.executionContext('session-1')
    vi.mocked(sessionsApi.executionContext).mockResolvedValue({...preflight,summary:{...preflight.summary,runtimes:detailWithReviewer.agent_members.map(member=>({...preflight.summary.runtime!,agent_id:member.agent_id,runtime_profile_id:`runtime-${member.agent_id}`}))}})
    vi.mocked(agentsApi.conversationBackends).mockImplementation(async agentId => ({
      options: [{
        runtime_profile_id: `runtime-${agentId}`, name: 'Codex', runtime_key: 'codex_cli', model_name: null,
        session_config_options: [{
          id: 'model', name: 'Model', description: null, category: 'model', type: 'select' as const,
          current_value: `${agentId}-default`, options: [{
            value: `${agentId}-default`, name: `${agentId} model`, description: null, group: null,
          }],
        }],
      }],
      binding: { runtime_profile_id: `runtime-${agentId}`, runtime_key: 'codex_cli' },
      session_config: [],
    }))

    renderRooms('/rooms?room=room-1&conversation=session-1')

    const settings = await screen.findByRole('button', { name: 'Conversation settings · 2' })
    expect(screen.queryByRole('button', { name: 'Model' })).not.toBeInTheDocument()
    fireEvent.click(settings)

    const dialog = await screen.findByRole('dialog', { name: 'Conversation settings' })
    expect(within(dialog).getByText('Space Assistant')).toBeInTheDocument()
    expect(within(dialog).getByText('Critical Reviewer')).toBeInTheDocument()
    expect(within(dialog).getAllByRole('button', { name: 'Model' })).toHaveLength(2)
    expect(within(dialog).getByRole('button', { name: 'Other parameters · Space Assistant' })).toHaveAttribute('aria-expanded', 'false')
  })

  it('refreshes composer options from the CLI pinned during execution setup', async () => {
    let initialized = false
    const openCodeCatalog = {
      options: [{
        runtime_profile_id: 'runtime-opencode', name: 'OpenCode', runtime_key: 'opencode', model_name: null,
        session_config_options: [{
          id: 'model', name: 'Model', description: null, category: 'model', type: 'select' as const,
          current_value: 'openai/gpt-5', options: [{ value: 'openai/gpt-5', name: 'OpenCode GPT-5', description: null, group: 'OpenCode' }],
        }],
      }],
      binding: null,
      session_config: [],
    }
    const codexCatalog = {
      options: [{
        runtime_profile_id: 'runtime-codex', name: 'Codex', runtime_key: 'codex_cli', model_name: null,
        session_config_options: [{
          id: 'model', name: 'Model', description: null, category: 'model', type: 'select' as const,
          current_value: 'gpt-5.2-codex', options: [{ value: 'gpt-5.2-codex', name: 'GPT-5.2 Codex', description: null, group: 'Codex' }],
        }],
      }],
      binding: { runtime_profile_id: 'runtime-codex', runtime_key: 'codex_cli' },
      session_config: [],
    }
    vi.mocked(agentsApi.conversationBackends).mockImplementation(async () => (
      initialized ? codexCatalog : openCodeCatalog
    ))
    vi.mocked(sessionsApi.executionContext).mockImplementation(async () => ({
      summary: initialized ? {
        session_id: 'session-1', state: 'initialized',
        host: { host_id: 'host-1', host_name: 'Laptop', host_kind: 'remote', online: true, managed_workspace_available: true, daemon_last_heartbeat_at: '2026-09-04T10:00:00.000Z' },
        runtime: { agent_id: 'agent-1', runtime_profile_id: 'runtime-codex', runtime_key: 'codex_cli', runtime_installation: 'own' },
        primary: { kind: 'managed', managed_workspace_id: 'session-1', display_path: null },
        attachments: [], dispatch_locked: false, queue_paused_at: null, can_send: true, blocked_reason: null,
      } : {
        session_id: 'session-1', state: 'draft', host: null, runtime: null, primary: null,
        attachments: [], dispatch_locked: false, queue_paused_at: null, can_send: false,
        blocked_reason: 'Confirm the execution context',
      },
      available_hosts: [{
        host_id: 'host-1', host_name: 'Laptop', host_kind: 'remote', online: true,
        managed_workspace_available: true, daemon_last_heartbeat_at: '2026-09-04T10:00:00.000Z',
      }],
      available_runtime_profiles: [{
        agent_id: 'agent-1', agent_name: 'Space Assistant', runtime_profile_id: 'runtime-codex',
        runtime_key: 'codex_cli', runtime_installation: 'own', execution_host_id: 'host-1',
        workspace_mode: 'managed', workspace_location_id: null, preferred: true, usable: true, reason: null,
      }],
      available_primary_locations: [],
    } as never))
    vi.mocked(sessionsApi.initializeExecution).mockImplementation(async () => {
      initialized = true
      return {} as never
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')
    expect(screen.queryByRole('button', { name: 'OpenCode GPT-5 · Run settings' })).not.toBeInTheDocument()
    expect(agentsApi.conversationBackends).not.toHaveBeenCalled()
    await openEnvironmentSettings()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm execution context' })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Confirm execution context' }))

    await waitFor(() => expect(sessionsApi.initializeExecution).toHaveBeenCalled())
    fireEvent.mouseDown(screen.getByRole('tab', {name:'Agents'}),{button:0})
    await screen.findByText('Codex · GPT-5.2 Codex')
    expect(screen.queryByRole('button', { name: 'OpenCode GPT-5 · Run settings' })).not.toBeInTheDocument()
  })

  it('opens a Room it just created directly, without waiting on a Rooms list refresh', async () => {
    // The created Room is opened by its id; a failing or stale index refresh
    // cannot hide it and invite a duplicate.
    vi.mocked(projectsApi.rooms)
      .mockResolvedValueOnce(roomsIndex([room]))
      .mockRejectedValue(new Error('Refresh failed'))
    const created = { ...room, id: 'room-2', title: 'Second Room' }
    vi.mocked(roomsApi.create).mockResolvedValue({ room: created, user_members: [], agent_members: [] } as never)
    vi.mocked(roomsApi.get).mockImplementation(async id => (id === 'room-2' ? { ...detail, room: created } : detail) as never)

    renderRooms('/spaces/space-1/projects/project-1/rooms')
    await openLimitedRoomWith('Reader')

    expect((await screen.findAllByText('Second Room')).length).toBeGreaterThan(0)
    expect(roomsApi.get).toHaveBeenCalledWith('room-2')
    expect(roomsApi.create).toHaveBeenCalledTimes(1)
  })

  it('keeps a Room-keyed reference through explicit conversation setup', async () => {
    // The consuming half of the import continuation handoff. The pick is
    // stored under the Room until the user opens a draft, then attached to
    // that explicitly selected Conversation before its first message.
    sessionStorage.setItem(
      'rainver.reference.room.room-1',
      JSON.stringify([{ kind: 'imported_session', id: 'imported-1' }]),
    )
    vi.mocked(roomsApi.conversations).mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 } as never)
    vi.mocked(roomsApi.sendMessage).mockResolvedValue({
      message: { id: 'm-1', session_id: 'session-new', role: 'user', content: 'Picking this up', metadata_json: {} },
      conversation: { ...initialConversation, id: 'session-new' },
      task_group_ids: [], run_ids: [],
    } as never)
    vi.mocked(roomsApi.createConversation).mockResolvedValue({ ...initialConversation, id: 'session-new' } as never)
    renderRooms('/rooms?room=room-1&new=1&reference=1')
    const composer = await screen.findByLabelText('Room message')
    // Read once: a reload must not resurrect a pick the person abandoned.
    expect(sessionStorage.getItem('rainver.reference.room.room-1')).toBeNull()

    fireEvent.change(composer, { target: { value: 'Picking this up' } })
    await configureConversation()
    await waitFor(() => expect(roomsApi.createConversation).toHaveBeenCalledWith('room-1', expect.any(Object)))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.attachReferences).toHaveBeenCalledWith('room-1', 'session-new', {
      references: [{ kind: 'imported_session', id: 'imported-1' }],
    }, expect.any(Object)))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledWith('room-1', 'session-new', expect.not.objectContaining({ references: expect.anything() }), expect.any(Object)))
  })

  it('forwards disclosure confirmation when attaching a picked reference to a new draft', async () => {
    sessionStorage.setItem(
      'rainver.reference.room.room-1',
      JSON.stringify([{ kind: 'imported_session', id: 'imported-1' }]),
    )
    vi.mocked(roomsApi.conversations).mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 } as never)
    vi.mocked(roomsApi.createConversation).mockResolvedValue({ ...initialConversation, id: 'session-new' } as never)
    vi.mocked(roomsApi.attachReferences).mockRejectedValueOnce(
      new ApiRequestError('refused', 409, 'reference_disclosure_confirmation_required', {
        detail: 'Dana could not read this before.',
        gains_access_user_ids: ['user-2'],
      }),
    )
    vi.mocked(roomsApi.sendMessage).mockResolvedValue({
      message: { id: 'm-disclosure', session_id: 'session-new', role: 'user', content: 'Share this', metadata_json: {} },
      conversation: { ...initialConversation, id: 'session-new' }, task_group_ids: [], run_ids: [],
    } as never)

    renderRooms('/rooms?room=room-1&new=1&reference=1')
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Share this' } })
    await configureConversation()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('Member')).toBeInTheDocument()
    vi.mocked(roomsApi.attachReferences).mockResolvedValue({ messages: [] } as never)
    fireEvent.click(screen.getByRole('button', { name: 'Share it with them' }))

    await waitFor(() => expect(roomsApi.attachReferences).toHaveBeenLastCalledWith('room-1', 'session-new', {
      references: [{ kind: 'imported_session', id: 'imported-1' }],
      confirm_disclosure: ['user-2'],
    }, expect.any(Object)))
  })

  it('picks messages at the source and attaches them to another thread', async () => {
    // Picking happens where the content can be read, not in a browser opened
    // from the destination. What travels is a `messages` pick naming the
    // conversation it came from.
    vi.mocked(roomsApi.messages).mockResolvedValue(polarsMessages as never)
    vi.mocked(roomsApi.conversations).mockResolvedValue({
      items: [initialConversation, { ...initialConversation, id: 'session-2', title: 'Other thread' }],
      total: 2, limit: 50, offset: 0,
    } as never)
    vi.mocked(roomsApi.attachReferences).mockResolvedValue({ messages: [] } as never)
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&conversation=session-1')
    const checkboxes = await screen.findAllByLabelText('Pick this message')
    fireEvent.click(checkboxes[0]!)
    expect(await screen.findByText('1 message picked')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Attach to a thread'))
    fireEvent.click(await screen.findByRole('option', { name: 'Other thread' }))

    await waitFor(() => expect(roomsApi.attachReferences).toHaveBeenCalledWith('room-1', 'session-2', {
      references: [{ kind: 'messages', id: 'session-1', item_ids: [expect.any(String)] }],
    }, expect.any(Object)))
  })

  it('holds a pick until explicit conversation setup', async () => {
    // Preflight opens a visible draft before any message can run. The pick is
    // still held in the composer and is attached only to that selected draft.
    vi.mocked(roomsApi.messages).mockResolvedValue(polarsMessages as never)
    vi.mocked(roomsApi.sendMessage).mockResolvedValue({
      message: { id: 'm-2', session_id: 'session-new', role: 'user', content: 'Following up', metadata_json: {} },
      conversation: { ...initialConversation, id: 'session-new' },
      task_group_ids: [], run_ids: [],
    } as never)
    vi.mocked(roomsApi.createConversation).mockResolvedValue({ ...initialConversation, id: 'session-new' } as never)
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&conversation=session-1')
    fireEvent.click((await screen.findAllByLabelText('Pick this message'))[0]!)
    fireEvent.click(await screen.findByRole('button', { name: /Use in a new thread/ }))

    // Held, not sent: no conversation was created to hold it.
    expect(roomsApi.attachReferences).not.toHaveBeenCalled()
    expect(roomsApi.sendMessage).not.toHaveBeenCalled()

    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Following up' } })
    await configureConversation()
    await waitFor(() => expect(roomsApi.createConversation).toHaveBeenCalledWith('room-1', expect.any(Object)))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.attachReferences).toHaveBeenCalledWith('room-1', 'session-new', {
      references: [{ kind: 'messages', id: 'session-1', item_ids: ['m-1'] }],
    }, expect.any(Object)))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledWith('room-1', 'session-new', expect.anything(), expect.any(Object)))
  })

  it('does not send a picked draft until execution is configured', async () => {
    // The preflight gate owns the send boundary. A missing execution context
    // must not make the message or the picked content disappear.
    sessionStorage.setItem(
      'rainver.reference.room.room-1',
      JSON.stringify([{ kind: 'thread', id: 'session-9' }]),
    )
    vi.mocked(roomsApi.conversations).mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 } as never)
    renderRooms('/rooms?room=room-1&new=1&reference=1')
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Following up' } })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(roomsApi.sendMessage).not.toHaveBeenCalled()
    expect(screen.getByText(/will be attached to this conversation/i)).toBeInTheDocument()
  })

  it('names who would gain access before copying across an audience boundary', async () => {
    // A confirmation that cannot say who is being let in is not informed
    // consent. Declining attaches nothing; confirming sends back the ids the
    // refusal named, never a bare `true`.
    vi.mocked(roomsApi.messages).mockResolvedValue(polarsMessages as never)
    vi.mocked(roomsApi.conversations).mockResolvedValue({
      items: [initialConversation, { ...initialConversation, id: 'session-2', title: 'Other thread' }],
      total: 2, limit: 50, offset: 0,
    } as never)
    vi.mocked(roomsApi.attachReferences).mockRejectedValueOnce(
      new ApiRequestError('refused', 409, 'reference_disclosure_confirmation_required', {
        detail: 'Dana could not read this before.',
        gains_access_user_ids: ['user-2'],
      }),
    )
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&conversation=session-1')
    fireEvent.click((await screen.findAllByLabelText('Pick this message'))[0]!)
    fireEvent.click(await screen.findByLabelText('Attach to a thread'))
    fireEvent.click(await screen.findByRole('option', { name: 'Other thread' }))

    // Named, not counted.
    expect(await screen.findByText('Member')).toBeInTheDocument()
    vi.mocked(roomsApi.attachReferences).mockResolvedValue({ messages: [] } as never)
    fireEvent.click(screen.getByRole('button', { name: 'Share it with them' }))

    await waitFor(() => expect(roomsApi.attachReferences).toHaveBeenLastCalledWith('room-1', 'session-2', {
      references: [{ kind: 'messages', id: 'session-1', item_ids: [expect.any(String)] }],
      confirm_disclosure: ['user-2'],
    }, expect.any(Object)))
  })

  it('links a conversation reference back to the thread it came from', async () => {
    // `source_room_id` is what this link needs. Do not hand-build the path.
    // It misses the Space prefix every route lives under, and "open the
    // source" navigates to Home.
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'm-ref', space_id: 'space-1', session_id: 'session-1', role: 'system',
        content: 'We ruled out polars.', created_at: '2026-08-29T10:00:00.000Z',
        metadata_json: {
          room_display: 'reference',
          reference: {
            kind: 'messages', source_id: 'session-7', source_room_id: 'room-7',
            source_title: 'Storage options', item_ids: ['m-9'], trust: 'domain_approved',
            clipped: false, attached_by_user_id: 'user-1',
            attached_at: '2026-08-29T10:00:00.000Z',
          },
        },
      }],
      total: 1, limit: 50, offset: 0,
    } as never)
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&conversation=session-1')
    expect(await screen.findByRole('link', { name: 'Storage options' }))
      .toHaveAttribute('href', '/spaces/space-1/projects/project-1/rooms?room=room-7&conversation=session-7')
    // Rainver's own record of what a colleague said, so it is not fenced off.
    expect(screen.queryByText('outside Rainver')).not.toBeInTheDocument()
  })

  it('carries a whole thread into a new one, shows the draft, and lets it be dropped', async () => {
    // The header action holds a `thread` pick for the next thread. A draft
    // has to be visible to be a draft, and droppable. Do not leave the pick
    // invisible or without a way to drop it.
    vi.mocked(roomsApi.messages).mockResolvedValue(polarsMessages as never)
    vi.mocked(roomsApi.sendMessage).mockResolvedValue({
      message: { id: 'm-2', session_id: 'session-new', role: 'user', content: 'Next', metadata_json: {} },
      conversation: { ...initialConversation, id: 'session-new' },
      task_group_ids: [], run_ids: [],
    } as never)
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&conversation=session-1')

    fireEvent.click(await screen.findByRole('button', { name: /Carry into a new thread/ }))
    expect(await screen.findByText(/will be attached to this conversation before the message/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Do not carry this in' }))
    await waitFor(() => expect(screen.queryByText(/will be attached to this conversation before the message/)).not.toBeInTheDocument())
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Next' } })
    vi.mocked(roomsApi.createConversation).mockResolvedValue({ ...initialConversation, id: 'session-new' } as never)
    await configureConversation()
    await waitFor(() => expect(roomsApi.createConversation).toHaveBeenCalledWith('room-1', expect.any(Object)))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledTimes(1))
    expect(vi.mocked(roomsApi.sendMessage).mock.calls[0]![2]).not.toHaveProperty('references')
  })

  it('carries the selected whole thread from the mobile drawer with the exact reference', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width'), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    }))
    try {
      vi.mocked(roomsApi.messages).mockResolvedValue(polarsMessages as never)
      vi.mocked(roomsApi.attachReferences).mockResolvedValue({ messages: [] } as never)
      vi.mocked(roomsApi.createConversation).mockResolvedValue({ ...initialConversation, id: 'session-new' } as never)
      vi.mocked(roomsApi.sendMessage).mockResolvedValue({
        message: { id: 'm-2', session_id: 'session-new', role: 'user', content: 'Next', metadata_json: {} },
        conversation: { ...initialConversation, id: 'session-new' }, task_group_ids: [], run_ids: [],
      } as never)
      renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&conversation=session-1')
      fireEvent.click(await screen.findByRole('button', { name: 'Conversations and Room details' }))
      const drawer = await screen.findByRole('dialog')
      expect(within(drawer).getByText('With Member')).toBeInTheDocument()
      fireEvent.click(within(drawer).getByRole('button', { name: 'Carry into a new thread' }))
      expect(await screen.findByText(/will be attached to this conversation before the message/)).toBeInTheDocument()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Next' } })
      await configureConversation()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled())
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(roomsApi.attachReferences).toHaveBeenCalledWith('room-1', 'session-new', {
        references: [{ kind: 'thread', id: 'session-1' }],
      }, expect.any(Object)))
    } finally { cleanup(); vi.unstubAllGlobals() }
  })

  it('attaches nothing when the disclosure is declined', async () => {
    // Declining is a real answer, not a dismissal: no partial attach, because
    // the picks are resolved and written in one transaction on the server.
    vi.mocked(roomsApi.messages).mockResolvedValue(polarsMessages as never)
    vi.mocked(roomsApi.conversations).mockResolvedValue({
      items: [initialConversation, { ...initialConversation, id: 'session-2', title: 'Other thread' }],
      total: 2, limit: 50, offset: 0,
    } as never)
    vi.mocked(roomsApi.attachReferences).mockRejectedValue(
      new ApiRequestError('refused', 409, 'reference_disclosure_confirmation_required', {
        detail: 'Member could not read this before.',
        gains_access_user_ids: ['user-2'],
      }),
    )
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&conversation=session-1')
    fireEvent.click((await screen.findAllByLabelText('Pick this message'))[0]!)
    fireEvent.click(await screen.findByLabelText('Attach to a thread'))
    fireEvent.click(await screen.findByRole('option', { name: 'Other thread' }))

    fireEvent.click(await screen.findByRole('button', { name: /Don't attach/ }))
    await waitFor(() => expect(screen.queryByText(/could not read this before/)).not.toBeInTheDocument())
    // One call — the refused one. Declining sent nothing further.
    expect(roomsApi.attachReferences).toHaveBeenCalledTimes(1)
  })

  it('renders a reference as its origin, not as somebody speaking', async () => {
    // A reference is `role: 'system'` and has no speaker. Do not render it as
    // a bubble. It would read as the Agent having said a colleague's words,
    // or a vendor transcript's.
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'm-ref', space_id: 'space-1', session_id: 'session-1', role: 'system',
        content: 'Quoted transcript.', created_at: '2026-08-29T10:00:00.000Z',
        metadata_json: {
          room_display: 'reference',
          reference: {
            kind: 'imported_session', source_id: 'imported-1', source_room_id: null,
            source_title: 'Branch review', item_ids: [], trust: 'external_untrusted',
            clipped: false, attached_by_user_id: 'user-1',
            attached_at: '2026-08-29T10:00:00.000Z',
          },
        },
      }],
      total: 1, limit: 50, offset: 0,
    } as never)
    renderRooms('/spaces/space-1/projects/project-1/rooms?room=room-1&conversation=session-1')
    expect(await screen.findByTestId('reference-m-ref')).toBeInTheDocument()
    expect(screen.getByText(/brought in an imported session/)).toBeInTheDocument()
    expect(screen.getByText('outside Rainver')).toBeInTheDocument()
    // Its origin is reachable, and it is the session's own page.
    expect(screen.getByRole('link', { name: 'Branch review' }))
      .toHaveAttribute('href', '/spaces/space-1/projects/project-1/imported-sessions/imported-1')
  })

  it('folds a discussion into one group in the timeline and stops it from its header', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue(detailWithReviewer)
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [
        {
          id: 'm-before', space_id: 'space-1', session_id: 'session-1', user_id: 'user-1', sender_agent_id: null,
          role: 'user', content: 'Before the discussion', metadata_json: {}, created_at: '2026-09-24T09:59:00.000Z',
        },
        {
          id: 'm-topic', space_id: 'space-1', session_id: 'session-1', user_id: 'user-1', sender_agent_id: null,
          role: 'user', content: 'Pick a database', discussion_id: 'disc-1', metadata_json: { wave: 0 },
          created_at: '2026-09-24T10:00:00.000Z',
        },
        {
          id: 'm-reply', space_id: 'space-1', session_id: 'session-1', user_id: null, sender_agent_id: 'agent-2',
          role: 'assistant', content: 'Postgres, with pgvector.', discussion_id: 'disc-1', metadata_json: { wave: 0 },
          created_at: '2026-09-24T10:00:05.000Z',
        },
      ],
      task_group_ids: [], limit: 50, offset: 0,
    })
    vi.mocked(roomsApi.discussions).mockResolvedValue({ items: [activeDiscussion] })
    const stopped: RoomDiscussion = { ...activeDiscussion, status: 'stopped', updated_at: '2026-09-24T10:01:00.000Z' }
    vi.mocked(roomsApi.stopDiscussion).mockImplementation(async () => {
      vi.mocked(roomsApi.discussions).mockResolvedValue({ items: [stopped] })
      return stopped
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    const group = await screen.findByTestId('discussion-disc-1')
    expect(await within(group).findByText(/Space Assistant, Critical Reviewer · Round 1\/3 · In progress/)).toBeInTheDocument()
    expect(within(group).getByText('Postgres, with pgvector.')).toBeInTheDocument()
    // A message outside the discussion stays where it was, outside the group.
    expect(within(group).queryByText('Before the discussion')).not.toBeInTheDocument()
    expect(screen.getByText('Before the discussion')).toBeInTheDocument()
    expect(roomsApi.discussions).toHaveBeenCalledWith('room-1', 'session-1', expect.any(Object))

    fireEvent.click(within(group).getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(roomsApi.stopDiscussion).toHaveBeenCalledWith('room-1', 'session-1', 'disc-1', expect.any(Object)))
    expect(await within(group).findByText(/Round 1\/3 · Stopped/)).toBeInTheDocument()
  })

  it('does not show completed action cards on an older discussion reply', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue(detailWithReviewer)
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [
        {
          id: 'm-topic', space_id: 'space-1', session_id: 'session-1', user_id: 'user-1', sender_agent_id: null,
          role: 'user', content: 'Discuss the Project', discussion_id: 'disc-1', metadata_json: { wave: 0 },
          created_at: '2026-09-24T10:00:00.000Z',
        },
        {
          id: 'm-conclusion', space_id: 'space-1', session_id: 'session-1', user_id: null,
          sender_agent_id: 'agent-1', role: 'assistant', discussion_id: 'disc-1',
          content: '本轮我创建了 0 个任务、0 个问题。',
          metadata_json: {
            wave: 0,
            action_previews: ['task.list', 'inquiry.list_threads', 'proposal.list_pending'].map(action_id => ({
              action_id, title: action_id, status: 'completed', proposal_id: null,
            })),
          },
          created_at: '2026-09-24T10:00:05.000Z',
        },
      ],
      task_group_ids: [], limit: 50, offset: 0,
    })
    vi.mocked(roomsApi.discussions).mockResolvedValue({ items: [activeDiscussion] })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    const group = await screen.findByTestId('discussion-disc-1')
    expect(within(group).getByText('本轮我创建了 0 个任务、0 个问题。')).toBeInTheDocument()
    for (const name of ['task.list', 'inquiry.list_threads', 'proposal.list_pending']) {
      expect(within(group).queryByText(name)).not.toBeInTheDocument()
    }
    expect(within(group).queryByText('Completed')).not.toBeInTheDocument()
  })

  it('shows a later discussion round working before its hidden trigger gets a reply', async () => {
    const roundTwo = {
      ...activeDiscussion,
      rounds_used: 2,
      updated_at: '2026-09-24T10:01:00.000Z',
    }
    vi.mocked(roomsApi.get).mockResolvedValue(detailWithReviewer)
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [
        {
          id: 'm-topic', space_id: 'space-1', session_id: 'session-1', user_id: 'user-1', sender_agent_id: null,
          role: 'user', content: 'Pick a database', discussion_id: 'disc-1', metadata_json: { wave: 0 },
          created_at: '2026-09-24T10:00:00.000Z',
        },
        {
          id: 'm-interjection', space_id: 'space-1', session_id: 'session-1', user_id: 'user-1', sender_agent_id: null,
          role: 'user', content: 'Separate interjection', metadata_json: {},
          created_at: '2026-09-24T10:00:03.000Z',
        },
        {
          id: 'm-later', space_id: 'space-1', session_id: 'session-1', user_id: null, sender_agent_id: 'agent-1',
          role: 'assistant', content: 'Back to the discussion', discussion_id: 'disc-1', metadata_json: { wave: 1 },
          created_at: '2026-09-24T10:00:05.000Z',
        },
      ],
      active_run_ids: ['run-round-2'],
      task_group_ids: [], limit: 50, offset: 0,
    })
    vi.mocked(roomsApi.discussions).mockResolvedValue({ items: [roundTwo] })
    vi.mocked(roomsApi.discussion).mockResolvedValue({
      discussion: roundTwo,
      waves: [{
        wave: 1,
        group_id: 'group-round-2',
        trigger_message_id: 'hidden-round-2',
        run_ids: ['run-round-2'],
        closing: false,
      }],
      usage: { priced_usd: 0, subscription: [] },
      quota_hold: null,
    })
    vi.mocked(runsApi.get).mockResolvedValue({
      id: 'run-round-2', status: 'running', agent_id: 'agent-2', parent_run_id: null,
    } as Run)
    vi.mocked(runsApi.streamTurn).mockImplementation(async (runId, options) => {
      options.onTurn(workingTurn(runId, [{
        type: 'tool_call', index: 0, call_id: 'round-2-c1', name: 'round 2 started',
        kind: null, status: 'running', input: null, output: null,
      }]))
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    const first = await screen.findByTestId('discussion-disc-1')
    const later = await screen.findByTestId('discussion-disc-1-1')
    expect(await within(later).findByText(/Round 2\/3 · In progress/)).toBeInTheDocument()
    expect(within(later).getByText('Discussion continues · Pick a database')).toBeInTheDocument()
    expect(screen.getByText('Separate interjection')).toBeInTheDocument()
    expect(within(first).queryByText('Separate interjection')).not.toBeInTheDocument()
    expect(await within(later).findByText('round 2 started')).toBeInTheDocument()
    expect(screen.getAllByTestId('turn-run-round-2')).toHaveLength(1)
    expect(within(first).queryByTestId('turn-run-round-2')).not.toBeInTheDocument()
    expect(within(later).getByTestId('turn-run-round-2')).toHaveTextContent('Critical Reviewer')
    expect(runsApi.streamTurn).toHaveBeenCalledWith('run-round-2', expect.anything())
  })

  it('opens an emergent discussion held at its cap from the notice card', async () => {
    const held: RoomDiscussion = {
      ...activeDiscussion, kind: 'emergent', topic: null, status: 'cap_reached', round_cap: 1, origin_message_id: 'm-origin',
      held_mentions: [{ agent_id: 'agent-2', from_agent_ids: ['agent-1'], content: 'Should we cache this?' }],
    }
    vi.mocked(roomsApi.get).mockResolvedValue(detailWithReviewer)
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [
        {
          id: 'm-origin', space_id: 'space-1', session_id: 'session-1', user_id: 'user-1', sender_agent_id: null,
          role: 'user', content: 'Should we cache this?', metadata_json: {}, created_at: '2026-09-24T10:00:00.000Z',
        },
        {
          id: 'm-notice', space_id: 'space-1', session_id: 'session-1', user_id: null, sender_agent_id: null,
          role: 'system', content: 'This turn has used its Agent turns. Critical Reviewer is waiting to take part.', discussion_id: 'disc-1',
          metadata_json: {
            room_display: 'system_notice',
            discussion_notice: {
              discussion_id: 'disc-1', kind: 'cap_reached', reason: 'fanout_budget', agent_ids: ['agent-2'],
            },
          },
          created_at: '2026-09-24T10:00:05.000Z',
        },
      ],
      task_group_ids: [], limit: 50, offset: 0,
    })
    vi.mocked(roomsApi.discussions).mockResolvedValue({ items: [held] })
    const opened: RoomDiscussion = { ...held, kind: 'explicit', status: 'active', round_cap: 4, updated_at: '2026-09-24T10:01:00.000Z' }
    vi.mocked(roomsApi.extendDiscussion).mockImplementation(async () => {
      vi.mocked(roomsApi.discussions).mockResolvedValue({ items: [opened] })
      return opened
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    const group = await screen.findByTestId('discussion-disc-1')
    // Emergent: no topic of its own, so the person's message names it.
    expect(within(group).getAllByText('Should we cache this?').length).toBeGreaterThan(0)
    const notice = within(group).getByTestId('discussion-notice-m-notice')
    expect(notice).toHaveTextContent('Turn budget reached')
    expect(notice).toHaveTextContent('This turn has used its Agent turns.')
    fireEvent.click(await within(notice).findByRole('button', { name: 'Open a discussion' }))
    await waitFor(() => expect(roomsApi.extendDiscussion).toHaveBeenCalledWith('room-1', 'session-1', 'disc-1', { rounds: 3 }, expect.any(Object)))
    await waitFor(() => expect(within(notice).queryByRole('button')).not.toBeInTheDocument())
  })

  it('shows a delegated child Run live as its own named turn, delegated by the Manager', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue(detailWithReviewer)
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'm-ask', space_id: 'space-1', session_id: 'session-1', user_id: 'user-1', sender_agent_id: null,
        role: 'user', content: 'Review the schema',
        // The server lists a delegated child apart from the recipients.
        metadata_json: { run_ids: ['run-manager'], delegated_run_ids: ['run-child'] },
        created_at: '2026-09-24T10:00:00.000Z',
      }],
      task_group_ids: [], limit: 50, offset: 0,
    })
    vi.mocked(runsApi.get).mockImplementation(async runId => ({
      id: runId,
      status: 'running',
      agent_id: runId === 'run-child' ? 'agent-2' : 'agent-1',
      parent_run_id: runId === 'run-child' ? 'run-manager' : null,
    }) as Run)
    vi.mocked(runsApi.streamTurn).mockImplementation(async (runId, options) => {
      options.onTurn(workingTurn(runId, [
        { type: 'tool_call', index: 0, call_id: `${runId}-c1`, name: `${runId} started`,
          kind: null, status: 'running', input: null, output: null },
      ]))
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect(await screen.findByText('run-child started')).toBeInTheDocument()
    await waitFor(() => expect(within(screen.getByTestId('turn-run-child')).getByText('Critical Reviewer')).toBeInTheDocument())
    expect(within(screen.getByTestId('turn-run-child')).getByText('delegated by Space Assistant')).toBeInTheDocument()
    expect(within(screen.getByTestId('turn-run-manager')).queryByText(/delegated by/)).not.toBeInTheDocument()
    expect(roomsApi.discussions).not.toHaveBeenCalled()
  })

  it('keeps current work below a late cancellation and never restores the previous wait', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue(detailWithReviewer)
    const message = (id: string, runId: string) => ({
      id, space_id: 'space-1', session_id: 'session-1', user_id: 'user-1', sender_agent_id: null,
      role: 'user' as const, content: id, metadata_json: { run_ids: [runId] }, created_at: '2026-09-24T10:00:00.000Z',
    })
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [message('old-request', 'old-wait'), message('latest-request', 'latest'), {
        ...message('old-cancellation', 'old-wait'),
        role: 'assistant' as const, run_id: 'old-wait', content: 'Previous execution was cancelled',
      }], task_group_ids: [], limit: 50, offset: 0,
    })
    vi.mocked(runsApi.get).mockImplementation(async id => ({
      id, agent_id: 'agent-1', status: id === 'old-wait' ? 'waiting_for_dependency' : 'running',
    }) as Run)
    let finish: (() => void) | undefined
    vi.mocked(runsApi.streamTurn).mockImplementation((id, options) => {
      options.onTurn(workingTurn(id, []))
      if (id === 'latest') finish = () => options.onTurn(doneTurn(id, []))
      return new Promise(() => {})
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')
    const activity = await screen.findByRole('status', { name: 'Current activity' })
    expect(activity).toHaveTextContent('Working')
    expect(activity).not.toHaveTextContent('Waiting for other Agents')
    const cancelled = screen.getByText('Previous execution was cancelled')
    const current = await screen.findByTestId('turn-latest')
    expect(cancelled.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getAllByTestId('turn-latest')).toHaveLength(1)
    await waitFor(() => expect(finish).toBeDefined())
    act(() => finish?.())
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Current activity' })).not.toBeInTheDocument())
    expect(screen.getByText('old-request')).toBeVisible()
  })

  it('reconciles an old waiting run even after its message leaves the latest page', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue(detailWithReviewer)
    const message = (id: string, runId: string) => ({
      id, space_id: 'space-1', session_id: 'session-1', user_id: 'user-1', sender_agent_id: null,
      role: 'user' as const, content: id, metadata_json: { run_ids: [runId] }, created_at: '2026-09-24T10:00:00.000Z',
    })
    vi.mocked(roomsApi.messages).mockResolvedValueOnce({ items: [message('old-request', 'old-wait')], task_group_ids: [], limit: 50, offset: 0 })
      .mockResolvedValue({ items: [message('replacement-request', 'replacement')], task_group_ids: [], limit: 50, offset: 0 })
    let oldReads = 0
    vi.mocked(runsApi.get).mockImplementation(async id => ({
      id, agent_id: 'agent-1', status: id === 'old-wait' ? (++oldReads === 1 ? 'waiting_for_dependency' : 'cancelled') : 'running',
    }) as Run)
    vi.mocked(runsApi.streamTurn).mockImplementation(() => new Promise(() => {}))
    renderRooms('/rooms?room=room-1&conversation=session-1')
    expect(await screen.findByRole('status', { name: 'Current activity' })).toHaveTextContent('Waiting for other Agents')
    await waitFor(() => {
      const activity = screen.getByRole('status', { name: 'Current activity' })
      expect(activity).toHaveTextContent('Working')
      expect(activity).not.toHaveTextContent('Waiting for other Agents')
      expect(oldReads).toBeGreaterThan(1)
    }, { timeout: 6500 })
  })

  it('groups consecutive settled delegation results with live work and phase boundaries outside', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue(detailWithReviewer)
    const children = ['first', 'middle', 'second', 'single', 'question', 'live']
    const message = (id: string, content: string, metadata_json: RoomMessage['metadata_json'] = {}) => ({
      id: `message-${id}`, space_id: 'space-1', session_id: 'session-1', user_id: null,
      sender_agent_id: id === 'parent' ? 'agent-1' : 'agent-2', role: 'assistant' as const,
      run_id: id, content, metadata_json, created_at: '2026-09-24T10:00:00.000Z',
    })
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [
        { ...message('request', 'Please review'), role: 'user', run_id: null,
          metadata_json: { run_ids: ['parent'], delegated_run_ids: children.slice(3) } },
        message('first', 'First result'),
        message('middle', 'Middle result', { action_previews: [
          { action_id: 'task.list', title: 'Completed lookup', status: 'completed' },
          { action_id: 'workspace.change.get', title: 'Workspace lookup failed', status: 'failed' },
          { action_id: 'proposal.create', title: 'Private proposal', status: 'proposed', decidable_by_user_id: 'other-user' },
        ] }),
        message('second', 'Second result'),
        message('parent', 'Phase summary'),
        message('single', 'Another result'),
        message('question', 'Question for you', { awaiting_answer: true }),
      ], task_group_ids: [], limit: 50, offset: 0,
    })
    vi.mocked(runsApi.get).mockImplementation(async id => ({
      id, status: id === 'live' ? 'running' : 'succeeded', agent_id: id === 'parent' ? 'agent-1' : 'agent-2',
      parent_run_id: children.slice(0, 3).includes(id) ? 'older-parent' : children.includes(id) ? 'parent' : null,
      delegation_id: children.includes(id) ? `delegation-${id}` : null,
    }) as Run)
    vi.mocked(runsApi.streamTurn).mockImplementation((id, options) => {
      options.onTurn(id === 'live' ? workingTurn(id, []) : doneTurn(id, []))
      return new Promise(() => {})
    })
    renderRooms('/rooms?room=room-1&conversation=session-1')

    const summary = await screen.findByText('3 delegated results · expand')
    const group = summary.closest('details')!
    expect(group).not.toHaveAttribute('open')
    expect(group).not.toContainElement(screen.getByText('Phase summary'))
    expect(group).not.toContainElement(screen.getByText('Question for you'))
    expect(group).not.toContainElement(await screen.findByTestId('turn-live'))
    expect(within(group).getAllByText('Delegated result · expand to read')).toHaveLength(3)
    expect(screen.getAllByText('Delegated result · expand to read')).toHaveLength(4)
    expect(screen.queryByText('Completed lookup')).not.toBeInTheDocument()
    expect(screen.queryByText('Private proposal')).not.toBeInTheDocument()
    const diagnostic = within(group).getByText('Workspace lookup failed')
    expect(diagnostic.closest('details')).not.toBe(group)
    expect(diagnostic.closest('details')).not.toHaveAttribute('open')
    expect(diagnostic).not.toBeVisible()
    fireEvent.click(summary)
    expect(group).toHaveAttribute('open')
  })

  it('clears Stop when a saved final reply arrives before the cached Run state settles', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue(detailWithReviewer)
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'm-finished', space_id: 'space-1', session_id: 'session-1', user_id: null, sender_agent_id: 'agent-1',
        role: 'assistant', content: 'Finished even though the Run snapshot is stale', run_id: 'run-manager',
        metadata_json: { status: 'succeeded' }, created_at: '2026-09-24T10:01:00.000Z',
      }], task_group_ids: [], limit: 50, offset: 0,
    })
    vi.mocked(runsApi.get).mockResolvedValue({ id: 'run-manager', status: 'running', agent_id: 'agent-1' } as Run)
    vi.mocked(runsApi.streamTurn).mockImplementation((runId, options) => {
      options.onTurn(workingTurn(runId, []))
      return new Promise(() => {})
    })
    renderRooms('/rooms?room=room-1&conversation=session-1')
    expect(await screen.findByText('Finished even though the Run snapshot is stale')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('conversation-run-controls-run-manager')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /^Stop$/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Current activity' })).not.toBeInTheDocument()
  })

  it.each([
    { childStatus: 'succeeded', childState: 'done', awaitingAnswer: false, folded: true },
    { childStatus: 'failed', childState: 'failed', awaitingAnswer: false, folded: false },
    { childStatus: 'failed', childState: 'done', awaitingAnswer: false, folded: false },
    { childStatus: 'cancelled', childState: 'done', awaitingAnswer: false, folded: false },
    { childStatus: 'waiting_for_review', childState: 'blocked', awaitingAnswer: false, folded: false },
    { childStatus: 'running', childState: 'working', awaitingAnswer: false, folded: false },
    { childStatus: 'queued', childState: 'working', awaitingAnswer: false, folded: false },
    { childStatus: 'waiting_for_dependency', childState: 'working', awaitingAnswer: false, folded: false },
    { childStatus: 'cancelling', childState: 'working', awaitingAnswer: false, folded: false },
    { childStatus: 'succeeded', childState: 'done', awaitingAnswer: true, folded: false },
  ] as const)('keeps activity below delegated replies ($childStatus, question=$awaitingAnswer)', async ({ childStatus, childState, awaitingAnswer, folded }) => {
    vi.mocked(roomsApi.get).mockResolvedValue(detailWithReviewer)
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'm-ask', space_id: 'space-1', session_id: 'session-1', user_id: 'user-1', sender_agent_id: null,
        role: 'user', content: 'Review the schema',
        metadata_json: { run_ids: ['run-manager'], delegated_run_ids: ['run-child'] },
        created_at: '2026-09-24T10:00:00.000Z',
      }, {
        id: 'm-child', space_id: 'space-1', session_id: 'session-1', user_id: null, sender_agent_id: 'agent-2',
        role: 'assistant', content: 'Specialist findings', run_id: 'run-child',
        metadata_json: { awaiting_answer: awaitingAnswer }, created_at: '2026-09-24T10:01:00.000Z',
      }], task_group_ids: [], limit: 50, offset: 0,
    })
    vi.mocked(runsApi.get).mockImplementation(async runId => ({
      id: runId, status: runId === 'run-child' ? childStatus : 'running',
      agent_id: runId === 'run-child' ? 'agent-2' : 'agent-1',
      parent_run_id: runId === 'run-child' ? 'run-manager' : null,
    }) as Run)
    const childTurn: RunTurn = { ...workingTurn('run-child', []), state: childState,
      blocked_on: childState === 'blocked' ? 'authorization' : null }
    vi.mocked(runsApi.turn).mockResolvedValue(childTurn)
    let updateManager: ((turn: RunTurn) => void) | undefined
    vi.mocked(runsApi.streamTurn).mockImplementation((runId, options) => {
      if (runId === 'run-manager') updateManager = options.onTurn
      options.onTurn(runId === 'run-child' ? childTurn : workingTurn(runId, []))
      return new Promise(() => {})
    })

    renderRooms('/rooms?room=room-1&conversation=session-1')

    const activity = await screen.findByRole('status', { name: 'Current activity' })
    await waitFor(() => expect(activity).toHaveTextContent('Space Assistant · Working…'))
    const transcript = screen.getByRole('log', { name: 'Conversation messages' })
    expect(transcript).not.toContainElement(activity)
    expect(transcript.compareDocumentPosition(activity) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const findings = await screen.findByText('Specialist findings')
    await waitFor(() => expect(Boolean(findings.closest('details'))).toBe(folded))
    if (folded) {
      const disclosure = findings.closest('details')!
      expect(disclosure.open).toBe(false)
      fireEvent.click(within(disclosure).getByText('Delegated result · expand to read'))
      expect(disclosure.open).toBe(true)
      expect(activity).not.toHaveTextContent('Critical Reviewer')
    }
    if (childState === 'blocked') expect(activity).toHaveTextContent('Critical Reviewer · approval needed')
    if (childStatus === 'queued') expect(activity).toHaveTextContent('Critical Reviewer · Queued…')
    if (childStatus === 'waiting_for_dependency') expect(activity).toHaveTextContent('Critical Reviewer · Waiting for other Agents…')
    if (childStatus === 'cancelling') expect(activity).toHaveTextContent('Critical Reviewer · Stopping…')
    act(() => updateManager?.(doneTurn('run-manager', [])))
    await waitFor(() => {
      const remaining = screen.queryByRole('status', { name: 'Current activity' })
      if (childState === 'done' || childState === 'failed') expect(remaining).not.toBeInTheDocument()
      else {
        expect(remaining).toHaveTextContent('Critical Reviewer')
        expect(remaining).not.toHaveTextContent('Space Assistant')
      }
    })
  })

  it('lets a message wait for the running turn, and takes it back on Cancel', async () => {
    vi.mocked(roomsApi.sendMessage).mockResolvedValue({
      queued: {
        id: 'q-1', room_id: 'room-1', session_id: 'session-1', user_id: 'user-1', content: 'Also check the indexes',
        status: 'queued', released_message_id: null, failure_reason: null, created_at: '2026-09-24T10:00:00.000Z',
      },
    } as never)
    vi.mocked(roomsApi.withdrawQueuedMessage).mockResolvedValue({} as never)

    renderRooms('/rooms?room=room-1&conversation=session-1')
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Also check the indexes' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledWith('room-1', 'session-1', expect.objectContaining({ queue: true }), expect.any(Object)))
    const waiting = await screen.findByTestId('queued-q-1')
    expect(waiting).toHaveTextContent('Also check the indexes')
    expect(waiting).toHaveTextContent('will be sent when the current turn ends')
    fireEvent.click(within(waiting).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(roomsApi.withdrawQueuedMessage).toHaveBeenCalledWith('room-1', 'session-1', 'q-1', expect.any(Object)))
    await waitFor(() => expect(screen.queryByTestId('queued-q-1')).not.toBeInTheDocument())
  })

  it('shows a waiting message that could not be sent, with the reason, until its sender dismisses it', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [],
      total: 0,
      limit: 50,
      offset: 0,
      queued: [{
        id: 'q-2', room_id: 'room-1', session_id: 'session-1', user_id: 'user-1', content: 'Run it again',
        status: 'failed', released_message_id: null, failure_reason: 'Host is offline', created_at: '2026-09-24T10:00:00.000Z',
      }],
    } as never)
    vi.mocked(roomsApi.withdrawQueuedMessage).mockResolvedValue({} as never)

    renderRooms('/rooms?room=room-1&conversation=session-1')
    const failed = await screen.findByTestId('queued-q-2')
    expect(failed).toHaveTextContent('could not be sent: Host is offline')
    fireEvent.click(within(failed).getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(roomsApi.withdrawQueuedMessage).toHaveBeenCalledWith('room-1', 'session-1', 'q-2', expect.any(Object)))
  })

  it('offers opening a discussion only to a Project writer', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue({ ...detailWithReviewer, viewer_can_write: false })
    renderRooms('/rooms?room=room-1&conversation=session-1')
    await screen.findByLabelText('Room message')
    await waitFor(() => expect(roomsApi.get).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: 'Open a discussion' })).not.toBeInTheDocument()
  })

  it('offers only live conversation participants in discussion choices even when the Room roster contains another Agent',async()=>{
    vi.mocked(roomsApi.get).mockResolvedValue(detailWithReviewer)
    const preflight=await sessionsApi.executionContext('session-1')
    vi.mocked(sessionsApi.executionContext).mockResolvedValue({...preflight,summary:{...preflight.summary,participant_agent_ids:['agent-1']}})
    renderRooms('/rooms?room=room-1&conversation=session-1')
    const open=await screen.findByRole('button',{name:'Open a discussion'})
    await waitFor(()=>expect(open).toBeEnabled())
    fireEvent.click(open)
    const dialog=await screen.findByRole('dialog')
    expect(within(dialog).getByLabelText('Space Assistant')).toBeInTheDocument()
    expect(within(dialog).queryByLabelText('Critical Reviewer')).not.toBeInTheDocument()
  })

  it('opens a discussion from the composer and shows its topic as the person\'s message', async () => {
    vi.mocked(roomsApi.get).mockResolvedValue(detailWithReviewer)
    const preflight=await sessionsApi.executionContext('session-1')
    vi.mocked(sessionsApi.executionContext).mockResolvedValue({...preflight,summary:{...preflight.summary,participant_agent_ids:['agent-1','agent-2'],runtimes:detailWithReviewer.agent_members.map(member=>({...preflight.summary.runtime!,agent_id:member.agent_id,runtime_profile_id:`runtime-${member.agent_id}`}))}})
    vi.mocked(roomsApi.openDiscussion).mockResolvedValue({
      message: {
        id: 'm-topic', space_id: 'space-1', session_id: 'session-1', user_id: 'user-1', sender_agent_id: null,
        role: 'user', content: 'Pick a database', discussion_id: 'disc-1', metadata_json: { wave: 0 },
        created_at: '2026-09-24T10:00:00.000Z',
      },
      discussion: activeDiscussion,
      conversation: initialConversation,
      task_group_ids: ['group-1'],
      run_ids: [],
    } as never)

    renderRooms('/rooms?room=room-1&conversation=session-1')

    const open = await screen.findByRole('button', { name: 'Open a discussion' })
    await waitFor(() => expect(open).toBeEnabled())
    fireEvent.click(open)
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Topic'), { target: { value: 'Pick a database' } })
    fireEvent.click(within(dialog).getByLabelText('Space Assistant'))
    fireEvent.click(within(dialog).getByLabelText('Critical Reviewer'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open discussion' }))

    await waitFor(() => expect(roomsApi.openDiscussion).toHaveBeenCalledWith('room-1', 'session-1', {
      topic: 'Pick a database', participant_agent_ids: ['agent-1', 'agent-2'], shape: 'open', round_cap: 3,
    }, expect.any(Object)))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const group = await screen.findByTestId('discussion-disc-1')
    expect(within(group).getByText(/Round 1\/3 · In progress/)).toBeInTheDocument()
  })

  it('sends an explicit discussion reply or an ordinary message from one composer', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'm-topic', space_id: 'space-1', session_id: 'session-1', user_id: 'user-1', sender_agent_id: null,
        role: 'user', content: 'Pick a database', discussion_id: 'disc-1', metadata_json: { wave: 0 },
        created_at: '2026-09-24T10:00:00.000Z',
      }], task_group_ids: [], limit: 50, offset: 0,
    })
    vi.mocked(roomsApi.discussions).mockResolvedValue({ items: [activeDiscussion] })
    vi.mocked(roomsApi.sendMessage).mockResolvedValue({
      message: { id: 'm-sent', session_id: 'session-1', role: 'user', content: 'Reply', metadata_json: {} },
      conversation: initialConversation, task_group_ids: [], run_ids: [],
    } as never)

    renderRooms('/rooms?room=room-1&conversation=session-1')
    const destination = await screen.findByRole('group', { name: 'Message destination' })
    expect(within(destination).getByRole('button', { name: 'Current discussion' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.change(screen.getByLabelText('Room message'), { target: { value: 'Reply to the discussion' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledWith('room-1', 'session-1',
      expect.objectContaining({ discussion_id: 'disc-1', content: 'Reply to the discussion' }), expect.any(Object)))

    await waitFor(() => expect(screen.getByLabelText('Room message')).toHaveValue(''))
    fireEvent.click(within(destination).getByRole('button', { name: 'Ordinary message' }))
    fireEvent.change(screen.getByLabelText('Room message'), { target: { value: 'Separate note' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledTimes(2))
    expect(vi.mocked(roomsApi.sendMessage).mock.calls[1]![2]).not.toHaveProperty('discussion_id')
  })

  it('renders execution system events as labeled timeline entries', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [{
        id: 'm-execution',
        space_id: 'space-1',
        session_id: 'session-1',
        user_id: null,
        sender_agent_id: null,
        role: 'system',
        content: 'Execution context initialized on Local Host.',
        metadata_json: { event_type: 'execution_context_initialized' },
        created_at: '2026-08-29T10:00:00.000Z',
      }],
      total: 1,
      limit: 50,
      offset: 0,
    } as never)
    renderRooms('/rooms?room=room-1&conversation=session-1')
    const entry = await screen.findByText('Execution context initialized on Local Host.')
    expect(entry.closest('[data-role="system"]')).toBeInTheDocument()
    expect(within(entry.closest('[data-role="system"]')!).getByText('Execution')).toBeInTheDocument()
  })

  it('does not carry a used reference into the next thread', async () => {
    // The pick outlives every conversation switch on the page, so consuming it
    // has to be explicit. Pressing "New" after sending puts the page back into
    // the same state the pick was read in — without clearing it, the same
    // content silently attaches to a second thread nobody picked it for.
    sessionStorage.setItem(
      'rainver.reference.room.room-1',
      JSON.stringify([{ kind: 'imported_session', id: 'imported-1' }]),
    )
    vi.mocked(roomsApi.conversations).mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 } as never)
    vi.mocked(roomsApi.sendMessage).mockResolvedValue({
      message: { id: 'm-1', session_id: 'session-new', role: 'user', content: 'First', metadata_json: {} },
      conversation: { ...initialConversation, id: 'session-new' },
      task_group_ids: [], run_ids: [],
    } as never)
    vi.mocked(roomsApi.createConversation)
      .mockResolvedValueOnce({ ...initialConversation, id: 'session-new' } as never)
      .mockResolvedValueOnce({ ...initialConversation, id: 'session-second' } as never)
    renderRooms('/rooms?room=room-1&new=1&reference=1')
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'First' } })
    await configureConversation()
    await waitFor(() => expect(roomsApi.createConversation).toHaveBeenCalledWith('room-1', expect.any(Object)))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.attachReferences).toHaveBeenCalledWith('room-1', 'session-new', {
      references: [{ kind: 'imported_session', id: 'imported-1' }],
    }, expect.any(Object)))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledWith('room-1', 'session-new', expect.not.objectContaining({ references: expect.anything() }), expect.any(Object)))

    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Second' } })
    await configureConversation()
    await waitFor(() => expect(roomsApi.createConversation).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledTimes(2))
    expect(vi.mocked(roomsApi.sendMessage).mock.calls[1]![2]).not.toHaveProperty('references')
  })

  it('does not attach a reference onto a conversation that already exists', async () => {
    sessionStorage.setItem(
      'rainver.reference.room.room-1',
      JSON.stringify([{ kind: 'imported_session', id: 'imported-1' }]),
    )
    vi.mocked(roomsApi.sendMessage).mockResolvedValue({
      message: { id: 'm-1', session_id: 'session-1', role: 'user', content: 'Hello', metadata_json: {} },
      conversation: initialConversation, task_group_ids: [], run_ids: [],
    } as never)
    renderRooms('/rooms?room=room-1&conversation=session-1&reference=1')
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Hello' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    // The server refuses references on an addressed send, so the client must
    // not offer them there either.
    await waitFor(() => expect(roomsApi.sendMessage).toHaveBeenCalledWith(
      'room-1', 'session-1', expect.not.objectContaining({ references: expect.anything() }), expect.any(Object),
    ))
  })

  it('renders the Project state panel beside the conversation, deep-linking into the owning Area', async () => {
    vi.mocked(projectsApi.getOverview).mockResolvedValue({
      project: { id: 'project-1', name: 'Project One', status: 'active' },
      brief: null,
      definition_status: { status: 'initialized', basis: 'published_brief_goal', goal_or_problem: 'Understand memory quality' },
      attention: [{ id: 'attention-1', title: 'Candidate awaiting review', summary: null, href: '/projects/project-1/inquiry?candidate=candidate-1' }],
    } as unknown as Awaited<ReturnType<typeof projectsApi.getOverview>>)

    renderRooms('/rooms?room=room-1&conversation=session-1')

    expect((await screen.findAllByText('Project initialized')).length).toBeGreaterThan(0)
    // The panel shows the same attention list Pulse and the shell show.
    // Do not add a per-Mode "next actions" list: those Areas are in the sidebar.
    expect(screen.queryByText('Next')).toBeNull()
    const attentionItems = await screen.findAllByRole('link', { name: 'Candidate awaiting review' })
    for (const attentionItem of attentionItems) expect(attentionItem).toHaveAttribute('href', expect.stringContaining('candidate=candidate-1'))
  })
})
