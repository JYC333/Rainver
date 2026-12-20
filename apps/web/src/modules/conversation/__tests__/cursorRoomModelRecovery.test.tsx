import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import { agentsApi, ApiRequestError, roomsApi, sessionsApi } from '../../../api/client'
import type { AgentOut, ConversationBackendCatalog, RoomDetail } from '../../../types/api'
import { ConversationScope } from '../ConversationScope'
import { ConversationSurface } from '../ConversationSurface'
import { MODEL_LIST_RECOVERY_DELAYS_MS } from '../useModelListRecovery'
import ChatPanel from '../../agents/ChatPanel'
import { deferred } from '../../agent_work/fixtures.test-support'

vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    userId: 'user-1',
    activeSpaceId: 'space-a',
    spaces: [{ id: 'space-a', name: 'Space A', role: 'owner' }],
  }),
}))

vi.mock('../../../api/client', async original => ({
  ...await original<typeof import('../../../api/client')>(),
  agentsApi: {
    conversationBackends: vi.fn(),
    saveConversationSessionConfig: vi.fn(),
    saveConversationQuotaAutoContinue: vi.fn(),
    adoptConversationBackend: vi.fn(),
    switchConversationModelSource: vi.fn(),
  },
  hostsApi: {
    list: vi.fn(async () => ({ items: [] })),
  },
  roomsApi: {
    messages: vi.fn(async () => ({ items: [], task_group_ids: [], limit: 50, offset: 0, conversation: { id: 'conv-1', room_id: 'room-1', title: null } })),
    conversationQuota: vi.fn(async () => null),
    summary: vi.fn(async () => null),
    discussions: vi.fn(async () => ({ items: [] })),
  },
  sessionsApi: {
    messages: vi.fn(async () => []),
    retrieval: vi.fn(async () => ({ enabled: false, preferred_domains: [] })),
    setRetrieval: vi.fn(async () => ({ enabled: false, preferred_domains: [] })),
  },
  skillsApi: {
    available: vi.fn(async () => []),
  },
  runsApi: {
    get: vi.fn(),
    turn: vi.fn(),
    streamTurn: vi.fn(),
  },
}))

const modeOption = {
  id: 'mode',
  name: 'Mode',
  description: null,
  category: 'mode' as const,
  type: 'select' as const,
  current_value: 'agent',
  options: [
    { value: 'agent', name: 'Agent', description: null, group: null },
    { value: 'plan', name: 'Plan', description: null, group: null },
  ],
}

const defaultOnlyModelOption = {
  id: 'model',
  name: 'Model',
  description: null,
  category: 'model' as const,
  type: 'select' as const,
  current_value: 'default',
  options: [
    { value: 'default', name: 'Auto', description: null, group: null },
  ],
}

const emptyModelOption = {
  id: 'model',
  name: 'Model',
  description: null,
  category: 'model' as const,
  type: 'select' as const,
  current_value: 'default',
  options: [],
}

const recoveredModelOption = {
  id: 'model',
  name: 'Model',
  description: null,
  category: 'model' as const,
  type: 'select' as const,
  current_value: 'default',
  options: [
    { value: 'default', name: 'Auto', description: null, group: null },
    { value: 'claude-4.5-sonnet', name: 'Claude 4.5 Sonnet', description: null, group: null },
    { value: 'gpt-5.2', name: 'GPT-5.2', description: null, group: null },
  ],
}

function cursorCatalog(options: ConversationBackendCatalog['options'][number]['session_config_options']): ConversationBackendCatalog {
  return {
    options: [{
      runtime_profile_id: 'profile-cursor',
      name: 'Cursor Native',
      runtime_key: 'acp_cursor',
      runtime_name: 'Cursor',
      runtime_installation: 'managed:2026.12.15',
      model_name: null,
      usable: true,
      reason: null,
      host_bound: true,
      host_id: 'host-1',
      host_name: 'Personal Host',
      host_online: true,
      host_owner_is_me: true,
      workspace_mode: 'managed',
      session_config_options: options,
    }],
    binding: { runtime_profile_id: 'profile-cursor', runtime_key: 'acp_cursor' },
    session_config: [{ id: 'model', type: 'select', category: 'model', value: 'default[]' }],
    allow_quota_model_switch: false,
    allow_quota_auto_continue: false,
  }
}

const roomDetail = {
  room: { id: 'room-1', project_id: 'project-1', project_folder_id: null },
  viewer_can_write: true,
  agent_members: [{
    role: 'member',
    agent_id: 'agent-cursor',
    agent_name: 'Cursor',
    agent_kind: 'standard',
    status: 'active',
  }],
} as unknown as RoomDetail

const cursorAgent = {
  id: 'agent-cursor',
  space_id: 'space-a',
  name: 'Cursor',
  status: 'active',
  agent_kind: 'standard',
  created_at: '2026-12-20T00:00:00.000Z',
  updated_at: '2026-12-20T00:00:00.000Z',
} as unknown as AgentOut

function RoomView({
  spaceId = 'space-a',
  actionUserId = 'user-1',
  roomId = 'room-1',
  conversationId = 'conv-1',
}: {
  spaceId?: string
  actionUserId?: string
  roomId?: string
  conversationId?: string
}) {
  return (
    <MemoryRouter>
      <ConversationScope spaceId={spaceId} actionUserId={actionUserId} actionRole="owner">
        <ConversationSurface
          roomId={roomId}
          conversationId={conversationId}
          spaceId={spaceId}
          variant="panel"
          detail={roomDetail}
        />
      </ConversationScope>
    </MemoryRouter>
  )
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(agentsApi.conversationBackends).mockReset()
  vi.useFakeTimers()
  vi.spyOn(toast, 'error').mockImplementation(() => 'toast-err')
  vi.spyOn(toast, 'success').mockImplementation(() => 'toast-ok')
  vi.mocked(roomsApi.messages).mockResolvedValue({
    items: [], task_group_ids: [], limit: 50, offset: 0,
    conversation: { id: 'conv-1', room_id: 'room-1', title: null } as never,
  })
  vi.mocked(sessionsApi.messages).mockResolvedValue([])
})

afterEach(() => {
  vi.useRealTimers()
  vi.mocked(toast.error).mockRestore()
  vi.mocked(toast.success).mockRestore()
})

describe('real Room ConversationSurface Cursor model-list recovery', () => {
  it('survives 503 on automatic retry from a mode-only catalog, preserves unsaved mode edits, and recovers to 200 in place without closing', async () => {
    const modeOnly = cursorCatalog([modeOption])
    const recovered = cursorCatalog([modeOption, recoveredModelOption])
    vi.mocked(agentsApi.conversationBackends)
      .mockResolvedValueOnce(modeOnly) // initial local load
      .mockResolvedValueOnce(modeOnly) // live load when dialog opens
      .mockRejectedValueOnce(new ApiRequestError('Service unavailable', 503)) // automatic retry #1
      .mockResolvedValueOnce(recovered) // automatic retry #2

    render(<RoomView />)
    await flushMicrotasks()

    // Open Conversation settings dialog.
    fireEvent.click(screen.getByRole('button', { name: /Conversation settings/ }))
    await flushMicrotasks()

    expect(screen.getByRole('dialog', { name: 'Conversation settings' })).toBeVisible()
    expect(screen.getByRole('note')).toHaveTextContent('Model list is temporarily unavailable. Saved model “default[]” is kept')
    expect(screen.getByRole('note')).not.toHaveTextContent('absent from the latest model list')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()

    // Edit Mode from Agent -> Plan (unsaved!). Single-agent dialog opens expanded by default.
    fireEvent.click(screen.getByRole('button', { name: 'Mode' }))
    fireEvent.click(screen.getByRole('option', { name: 'Plan' }))
    expect(screen.getByRole('button', { name: 'Mode' })).toHaveTextContent('Plan')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()

    // Automatic retry #1 fires after 1500ms and hits transient 503.
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    await flushMicrotasks()
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(3)

    // Catalog, unsaved Mode=Plan, unavailable note, and Retry button MUST all survive the 503!
    expect(screen.getByRole('button', { name: 'Mode' })).toHaveTextContent('Plan')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    const notesDuring503 = screen.getAllByRole('note').map(el => el.textContent).join('\n')
    expect(notesDuring503).toContain('Model list is temporarily unavailable. Saved model “default[]” is kept')
    expect(notesDuring503).not.toContain('absent from the latest model list')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()

    // Automatic retry #2 fires after 3000ms and succeeds with 200 OK — WITHOUT closing the dialog!
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    await flushMicrotasks()
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(4)

    // Model menu recovers in place with default[] kept under calm compatibility note, AND unsaved Mode=Plan is intact!
    expect(screen.getByRole('button', { name: 'Mode' })).toHaveTextContent('Plan')
    expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('default[]')
    const notesAfterRecovery = screen.getAllByRole('note').map(el => el.textContent).join('\n')
    expect(notesAfterRecovery).toContain('Saved legacy model format “default[]” is kept for compatibility')
    expect(notesAfterRecovery).not.toContain('absent from the latest model list')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()

    // Backoff stops completely once switchable models are present.
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(4)
  })

  it('treats a real default-only model catalog as unavailable, survives 503, and recovers on window focus', async () => {
    const defaultOnly = cursorCatalog([modeOption, defaultOnlyModelOption])
    const recovered = cursorCatalog([modeOption, recoveredModelOption])
    vi.mocked(agentsApi.conversationBackends)
      .mockResolvedValueOnce(defaultOnly)
      .mockResolvedValueOnce(defaultOnly)
      .mockRejectedValueOnce(new ApiRequestError('Service unavailable', 503))
      .mockResolvedValueOnce(recovered)

    render(<RoomView />)
    await flushMicrotasks()

    fireEvent.click(screen.getByRole('button', { name: /Conversation settings/ }))
    await flushMicrotasks()
    expect(screen.getByRole('note')).toHaveTextContent('Model list is temporarily unavailable. Saved model “default[]” is kept')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()

    // First backoff retry returns 503.
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    await flushMicrotasks()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()

    // Returning focus from login tab triggers recovery immediately after cooldown.
    await act(async () => { await vi.advanceTimersByTimeAsync(1600) })
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await flushMicrotasks()

    expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('default[]')
    expect(screen.getByRole('note')).toHaveTextContent('Saved legacy model format “default[]” is kept for compatibility')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('clears held catalog and unsaved edits and stops recovery immediately on permission refusal (403)', async () => {
    const modeOnly = cursorCatalog([modeOption])
    vi.mocked(agentsApi.conversationBackends)
      .mockResolvedValueOnce(modeOnly)
      .mockResolvedValueOnce(modeOnly)
      .mockRejectedValueOnce(new ApiRequestError('Forbidden', 403))

    render(<RoomView />)
    await flushMicrotasks()

    fireEvent.click(screen.getByRole('button', { name: /Conversation settings/ }))
    await flushMicrotasks()
    fireEvent.click(screen.getByRole('button', { name: 'Mode' }))
    fireEvent.click(screen.getByRole('option', { name: 'Plan' }))
    expect(screen.getByRole('button', { name: 'Mode' })).toHaveTextContent('Plan')

    // Retry returns 403 permission refusal -> MUST clear catalog, clear unsaved edits, hide Retry, and stop backoff & focus.
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    await flushMicrotasks()
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('button', { name: 'Mode' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(screen.getByRole('note')).toHaveTextContent('Forbidden')

    // Neither subsequent timers nor focus events may keep polling after refusal.
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await flushMicrotasks()
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(3)
  })

  it('never leaks transient-retained catalog or late responses across conversation, space, or identity switches', async () => {
    const modeOnly = cursorCatalog([modeOption])
    const lateOldResponse = deferred<ConversationBackendCatalog>()
    vi.mocked(agentsApi.conversationBackends)
      .mockResolvedValueOnce(modeOnly) // conv-1 initial local load
      .mockImplementationOnce((_id, opts) => {
        // conv-1 live load when dialog opens — stays in flight until scope changes.
        void opts
        return lateOldResponse.promise
      })
      .mockRejectedValueOnce(new ApiRequestError('Service unavailable', 503)) // conv-2 initial load fails 503

    const { rerender } = render(<RoomView spaceId="space-a" actionUserId="user-1" conversationId="conv-1" />)
    await flushMicrotasks()
    fireEvent.click(screen.getByRole('button', { name: /Conversation settings/ }))
    await flushMicrotasks()
    const inFlightSignal = vi.mocked(agentsApi.conversationBackends).mock.calls[1]?.[1]?.signal
    expect(inFlightSignal?.aborted).toBe(false)

    // Switch conversation & identity; conv-2 gets 503 and MUST NOT inherit conv-1's catalog!
    rerender(<RoomView spaceId="space-b" actionUserId="user-2" conversationId="conv-2" />)
    await flushMicrotasks()
    expect(inFlightSignal?.aborted).toBe(true)

    // Late 200 from conv-1 must be ignored.
    lateOldResponse.resolve(cursorCatalog([modeOption, recoveredModelOption]))
    await flushMicrotasks()

    fireEvent.click(screen.getByRole('button', { name: /Conversation settings/ }))
    await flushMicrotasks()
    expect(screen.queryByRole('button', { name: 'Model' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mode' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('preserves saved default[] verbatim when saving Mode-only edits before and after 503->200 recovery from an empty-options model partial catalog, and still allows explicit model switching', async () => {
    const partialEmptyModel = cursorCatalog([emptyModelOption, modeOption])
    const recovered = cursorCatalog([modeOption, recoveredModelOption])

    // Phase 1: Save Mode-only edit BEFORE recovery while catalog has same-id model options: [] and mode.
    vi.mocked(agentsApi.conversationBackends)
      .mockResolvedValueOnce(partialEmptyModel) // initial local load
      .mockResolvedValueOnce(partialEmptyModel) // live load on open
      .mockResolvedValue(partialEmptyModel) // post-save refresh
    vi.mocked(agentsApi.saveConversationSessionConfig).mockImplementation(async (_agentId, body) => ({
      session_config: body.session_config,
      allow_quota_model_switch: body.allow_quota_model_switch ?? false,
    }))

    const first = render(<RoomView />)
    await flushMicrotasks()

    fireEvent.click(screen.getByRole('button', { name: /Conversation settings/ }))
    await flushMicrotasks()
    expect(screen.getByRole('note')).toHaveTextContent('Model list is temporarily unavailable. Saved model “default[]” is kept')

    fireEvent.click(screen.getByRole('button', { name: 'Mode' }))
    fireEvent.click(screen.getByRole('option', { name: 'Plan' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flushMicrotasks()

    expect(agentsApi.saveConversationSessionConfig).toHaveBeenCalledTimes(1)
    const beforeRecoveryPayload = vi.mocked(agentsApi.saveConversationSessionConfig).mock.calls[0]?.[1]
    expect(beforeRecoveryPayload?.session_config).toEqual(expect.arrayContaining([
      { id: 'model', type: 'select', category: 'model', value: 'default[]' },
      { id: 'mode', type: 'select', category: 'mode', value: 'plan' },
    ]))
    expect(beforeRecoveryPayload?.session_config).toHaveLength(2)
    first.unmount()

    // Phase 2: Dirty Mode across partial (model options: []) -> 503 -> 200 full catalog -> save Mode-only, then explicitly switch model.
    vi.mocked(agentsApi.conversationBackends).mockReset()
    vi.mocked(agentsApi.saveConversationSessionConfig).mockClear()
    let serverSavedConfig = recovered.session_config
    vi.mocked(agentsApi.saveConversationSessionConfig).mockImplementation(async (_agentId, body) => {
      serverSavedConfig = body.session_config
      return {
        session_config: body.session_config,
        allow_quota_model_switch: body.allow_quota_model_switch ?? false,
      }
    })
    vi.mocked(agentsApi.conversationBackends)
      .mockResolvedValueOnce(partialEmptyModel) // initial local load
      .mockResolvedValueOnce(partialEmptyModel) // live load on open
      .mockRejectedValueOnce(new ApiRequestError('Service unavailable', 503)) // automatic retry #1
      .mockResolvedValueOnce(recovered) // automatic retry #2
      .mockImplementation(async () => ({ ...recovered, session_config: serverSavedConfig })) // post-save refreshes

    render(<RoomView conversationId="conv-2" />)
    await flushMicrotasks()

    fireEvent.click(screen.getByRole('button', { name: /Conversation settings/ }))
    await flushMicrotasks()

    // Edit ONLY Mode before 503.
    fireEvent.click(screen.getByRole('button', { name: 'Mode' }))
    fireEvent.click(screen.getByRole('option', { name: 'Plan' }))

    // Retry #1 hits 503 -> dirty Mode stays intact.
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    await flushMicrotasks()
    expect(screen.getByRole('button', { name: 'Mode' })).toHaveTextContent('Plan')

    // Retry #2 recovers full catalog -> Mode stays Plan AND Model stays default[] (never overwritten to default).
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    await flushMicrotasks()
    expect(screen.getByRole('button', { name: 'Mode' })).toHaveTextContent('Plan')
    expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('default[]')

    // Click Save with only Mode changed -> payload preserves default[] verbatim!
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flushMicrotasks()
    expect(agentsApi.saveConversationSessionConfig).toHaveBeenCalledTimes(1)
    const afterRecoveryPayload = vi.mocked(agentsApi.saveConversationSessionConfig).mock.calls[0]?.[1]
    expect(afterRecoveryPayload?.session_config).toEqual(expect.arrayContaining([
      { id: 'model', type: 'select', category: 'model', value: 'default[]' },
      { id: 'mode', type: 'select', category: 'mode', value: 'plan' },
    ]))
    expect(afterRecoveryPayload?.session_config).toHaveLength(2)

    // Explicitly switching Model afterwards still succeeds and saves the chosen concrete model.
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    fireEvent.click(screen.getByRole('option', { name: 'Claude 4.5 Sonnet' }))
    await flushMicrotasks()
    expect(agentsApi.saveConversationSessionConfig).toHaveBeenCalledTimes(2)
    const explicitModelPayload = vi.mocked(agentsApi.saveConversationSessionConfig).mock.calls[1]?.[1]
    expect(explicitModelPayload?.session_config).toEqual(expect.arrayContaining([
      { id: 'model', type: 'select', category: 'model', value: 'claude-4.5-sonnet' },
      { id: 'mode', type: 'select', category: 'mode', value: 'plan' },
    ]))
    expect(explicitModelPayload?.session_config).toHaveLength(2)
  })

  it('keeps bounded backoff open past 30s (and >45s) after an initial 503 so Host sampling can recover automatically, and stops at the cap', async () => {
    const partialEmptyModel = cursorCatalog([emptyModelOption, modeOption])
    const recovered = cursorCatalog([modeOption, recoveredModelOption])

    // Case A: 503 on first retry, still partial through 22.5s, only complete after 30s (at retry #5 = 37.5s).
    vi.mocked(agentsApi.conversationBackends)
      .mockResolvedValueOnce(partialEmptyModel) // initial local load
      .mockResolvedValueOnce(partialEmptyModel) // live load on open
      .mockRejectedValueOnce(new ApiRequestError('Service unavailable', 503)) // retry #1 at 1.5s
      .mockResolvedValueOnce(partialEmptyModel) // retry #2 at 4.5s
      .mockResolvedValueOnce(partialEmptyModel) // retry #3 at 10.5s
      .mockResolvedValueOnce(partialEmptyModel) // retry #4 at 22.5s
      .mockResolvedValueOnce(recovered) // retry #5 at 37.5s (>30s Host sample!)

    const first = render(<RoomView />)
    await flushMicrotasks()

    fireEvent.click(screen.getByRole('button', { name: /Conversation settings/ }))
    await flushMicrotasks()
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(2)

    // Advance 30s: first 4 retries ran (up to 22.5s), still partial, Retry button still visible.
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    await flushMicrotasks()
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(6)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Model' })).not.toBeInTheDocument()

    // Advance another 8s (total 38s, past 37.5s retry #5): catalog recovers automatically!
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000) })
    await flushMicrotasks()
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(7)
    expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('default[]')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()

    // No further polling after recovery.
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(7)
    first.unmount()

    // Case B: Never recovers — automatic backoff runs up to the bounded cap (>45s) then stops, while manual Retry still works.
    vi.mocked(agentsApi.conversationBackends).mockReset()
    vi.mocked(agentsApi.conversationBackends)
      .mockResolvedValueOnce(partialEmptyModel) // initial local load
      .mockResolvedValueOnce(partialEmptyModel) // live load on open
      .mockRejectedValueOnce(new ApiRequestError('Service unavailable', 503)) // retry #1
      .mockResolvedValue(partialEmptyModel) // retries #2..cap stay partial

    render(<RoomView conversationId="conv-cap" />)
    await flushMicrotasks()

    fireEvent.click(screen.getByRole('button', { name: /Conversation settings/ }))
    await flushMicrotasks()
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(2)

    const totalBackoffMs = MODEL_LIST_RECOVERY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0)
    expect(totalBackoffMs).toBeGreaterThan(45_000)
    await act(async () => { await vi.advanceTimersByTimeAsync(totalBackoffMs + 1000) })
    await flushMicrotasks()
    const callsAtCap = 2 + MODEL_LIST_RECOVERY_DELAYS_MS.length
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(callsAtCap)

    // Upper bound enforced: waiting another 120s triggers zero automatic requests.
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    await flushMicrotasks()
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(callsAtCap)

    // Manual Retry remains usable after automatic backoff is exhausted.
    vi.mocked(agentsApi.conversationBackends).mockResolvedValueOnce(recovered)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await flushMicrotasks()
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(callsAtCap + 1)
    expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('default[]')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })
})

describe('real ChatPanel Cursor model-list recovery', () => {
  it('preserves recoverable state and unsaved mode across 503, recovers on 200, and clears on 403 refusal', async () => {
    const modeOnly = cursorCatalog([modeOption])
    const recovered = cursorCatalog([modeOption, recoveredModelOption])
    vi.mocked(agentsApi.conversationBackends)
      .mockResolvedValueOnce(modeOnly) // initial local load
      .mockResolvedValueOnce(modeOnly) // live load on open
      .mockRejectedValueOnce(new ApiRequestError('Service unavailable', 503)) // automatic retry #1
      .mockResolvedValueOnce(recovered) // automatic retry #2

    const { unmount } = render(
      <MemoryRouter>
        <ChatPanel agent={cursorAgent} initialSessionId="sess-1" />
      </MemoryRouter>,
    )
    await flushMicrotasks()

    fireEvent.click(screen.getByRole('button', { name: /Conversation settings/ }))
    await flushMicrotasks()
    expect(screen.getByRole('note')).toHaveTextContent('Model list is temporarily unavailable. Saved model “default[]” is kept')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()

    // Make an unsaved mode edit before 503.
    fireEvent.click(screen.getByRole('button', { name: 'Mode' }))
    fireEvent.click(screen.getByRole('option', { name: 'Plan' }))

    // Retry #1 returns 503: keeps catalog, unsaved mode, and Retry button.
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    await flushMicrotasks()
    expect(screen.getByRole('button', { name: 'Mode' })).toHaveTextContent('Plan')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()

    // Retry #2 returns 200: recovers in place while keeping unsaved Mode=Plan and default[] compatibility note.
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    await flushMicrotasks()
    expect(screen.getByRole('button', { name: 'Mode' })).toHaveTextContent('Plan')
    expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('default[]')
    const chatNotesAfterRecovery = screen.getAllByRole('note').map(el => el.textContent).join('\n')
    expect(chatNotesAfterRecovery).toContain('Saved legacy model format “default[]” is kept for compatibility')
    expect(chatNotesAfterRecovery).not.toContain('absent from the latest model list')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    unmount()

    // Permission refusal (403) in ChatPanel clears catalog and stops further retries.
    vi.mocked(agentsApi.conversationBackends).mockReset()
    vi.mocked(sessionsApi.messages).mockResolvedValue([])
    vi.mocked(agentsApi.conversationBackends)
      .mockResolvedValueOnce(modeOnly)
      .mockResolvedValueOnce(modeOnly)
      .mockRejectedValueOnce(new ApiRequestError('Forbidden', 403))

    render(
      <MemoryRouter>
        <ChatPanel agent={cursorAgent} initialSessionId="sess-2" />
      </MemoryRouter>,
    )
    await flushMicrotasks()
    fireEvent.click(screen.getByRole('button', { name: /Conversation settings/ }))
    await flushMicrotasks()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()

    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    await flushMicrotasks()
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('button', { name: 'Mode' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(screen.getByRole('note')).toHaveTextContent('Forbidden')

    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await flushMicrotasks()
    expect(agentsApi.conversationBackends).toHaveBeenCalledTimes(3)
  })

  it('preserves saved default[] verbatim on Mode-only save in ChatPanel across empty-options partial catalog and 503->200 recovery', async () => {
    const partialEmptyModel = cursorCatalog([emptyModelOption, modeOption])
    const recovered = cursorCatalog([modeOption, recoveredModelOption])
    vi.mocked(agentsApi.conversationBackends)
      .mockResolvedValueOnce(partialEmptyModel) // initial local load
      .mockResolvedValueOnce(partialEmptyModel) // live load on open
      .mockRejectedValueOnce(new ApiRequestError('Service unavailable', 503)) // retry #1
      .mockResolvedValueOnce(recovered) // retry #2
    vi.mocked(agentsApi.saveConversationSessionConfig).mockImplementation(async (_agentId, body) => ({
      session_config: body.session_config,
      allow_quota_model_switch: body.allow_quota_model_switch ?? false,
    }))

    render(
      <MemoryRouter>
        <ChatPanel agent={cursorAgent} initialSessionId="sess-empty-model" />
      </MemoryRouter>,
    )
    await flushMicrotasks()

    fireEvent.click(screen.getByRole('button', { name: /Conversation settings/ }))
    await flushMicrotasks()
    fireEvent.click(screen.getByRole('button', { name: 'Mode' }))
    fireEvent.click(screen.getByRole('option', { name: 'Plan' }))

    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    await flushMicrotasks()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    await flushMicrotasks()

    expect(screen.getByRole('button', { name: 'Mode' })).toHaveTextContent('Plan')
    expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('default[]')

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flushMicrotasks()
    expect(agentsApi.saveConversationSessionConfig).toHaveBeenCalledTimes(1)
    expect(vi.mocked(agentsApi.saveConversationSessionConfig).mock.calls[0]?.[1]?.session_config).toEqual(expect.arrayContaining([
      { id: 'model', type: 'select', category: 'model', value: 'default[]' },
      { id: 'mode', type: 'select', category: 'mode', value: 'plan' },
    ]))

    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    fireEvent.click(screen.getByRole('option', { name: 'Claude 4.5 Sonnet' }))
    await flushMicrotasks()
    expect(agentsApi.saveConversationSessionConfig).toHaveBeenCalledTimes(2)
    expect(vi.mocked(agentsApi.saveConversationSessionConfig).mock.calls[1]?.[1]?.session_config).toEqual(expect.arrayContaining([
      { id: 'model', type: 'select', category: 'model', value: 'claude-4.5-sonnet' },
      { id: 'mode', type: 'select', category: 'mode', value: 'plan' },
    ]))
  })
})
