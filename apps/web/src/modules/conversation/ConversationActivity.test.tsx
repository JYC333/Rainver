import i18n from '../../i18n'
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Run, RunTurn } from '../../types/api'

const { runsApiMock } = vi.hoisted(() => ({
  runsApiMock: {
    get: vi.fn(),
    requestStop: vi.fn(),
    quotaRecovery: vi.fn(),
  },
}))

vi.mock('../../api/client', () => ({
  authorizationRequestsApi: { approve: vi.fn(), reject: vi.fn() },
  runsApi: runsApiMock,
}))

import { ConversationActivity } from './ConversationActivity'
import { ConversationScope } from './ConversationScope'

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    space_id: 'space-1',
    agent_id: 'agent-1',
    agent_version_id: 'ver-1',
    execution_kind: 'agent',
    run_role: 'execution',
    project_folder_id: null,
    session_id: 'session-1',
    parent_run_id: null,
    run_type: 'conversation',
    trigger_origin: 'user',
    status: 'running',
    mode: 'live',
    owner_user_id: 'owner',
    instructed_by_user_id: 'owner',
    prompt: null,
    instruction: null,
    scheduled_at: null,
    started_at: null,
    ended_at: null,
    created_at: '2026-12-14T00:00:00Z',
    updated_at: '2026-12-14T00:00:00Z',
    error_message: null,
    error_json: null,
    output_json: null,
    usage: null,
    ...overrides,
  }
}

function quotaRun(overrides: Partial<Run> = {}): Run {
  return makeRun({
    status: 'queued',
    output_json: {
      waiting_for_quota: {
        resets_at: '2026-12-14T02:00:00Z',
        recovery: {
          auto_continue: true,
          refused_at: '2026-12-14T00:00:00Z',
          intent_at: '2026-12-14T00:00:00Z',
          next_check_at: '2026-12-14T02:00:00Z',
          expires_at: '2026-12-21T00:00:00Z',
          pause_reason: null,
        },
      },
    },
    ...overrides,
  })
}

function mousePointer(kind: 'pointerOver' | 'pointerOut', target: HTMLElement) {
  const event = createEvent[kind](target)
  Object.defineProperty(event, 'pointerType', { value: 'mouse' })
  fireEvent(target, event)
}

const NAMES: Record<string, string> = {
  'run-claude': 'Claude',
  'run-codex': 'Codex',
  'run-gemini': 'Gemini',
  'run-new': 'NewAgent',
}

describe('ConversationActivity multi-agent status and stop controls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    runsApiMock.requestStop.mockResolvedValue({})
    runsApiMock.get.mockImplementation(async (id: string) => makeRun({ id, status: 'cancelled' }))
  })

  afterEach(async () => {
    if (i18n.language !== 'en') await i18n.changeLanguage('en')
  })

  it('renders a single active item left-aligned with an adjacent stop button and hides when all finish', () => {
    const { rerender, container } = render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={[makeRun({ id: 'run-claude', agent_id: 'claude' })]}
          turns={{}}
          agentName={id => NAMES[id]}
        />
      </ConversationScope>,
    )
    const chip = screen.getByRole('button', { name: /^Claude/ })
    expect(chip).toHaveAccessibleName('Claude · Working…')
    expect(screen.getByRole('button', { name: 'Stop Claude' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Stop all/ })).not.toBeInTheDocument()

    rerender(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={[makeRun({ id: 'run-claude', agent_id: 'claude', status: 'succeeded' })]}
          turns={{}}
          agentName={id => NAMES[id]}
        />
      </ConversationScope>,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('shows every active run as its own tag with a one-click stop for just that run, in zh-CN', async () => {
    const changed = vi.fn()
    const threeRuns = [
      makeRun({ id: 'run-claude', agent_id: 'claude', status: 'running' }),
      makeRun({ id: 'run-codex', agent_id: 'codex', status: 'waiting_for_dependency' }),
      makeRun({ id: 'run-gemini', agent_id: 'gemini', status: 'queued' }),
    ]
    await act(async () => { await i18n.changeLanguage('zh-CN') })

    render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={threeRuns}
          turns={{}}
          agentName={id => NAMES[id]}
          onChanged={changed}
        />
      </ConversationScope>,
    )

    // No summary menu: each run is directly visible with its own stop control.
    expect(screen.queryByRole('button', { name: /个 Agent 工作中/ })).not.toBeInTheDocument()
    const list = document.querySelector('[data-activity-list]') as HTMLElement
    expect(within(list).getAllByRole('listitem')).toHaveLength(3)
    for (const name of ['Claude', 'Codex', 'Gemini']) {
      expect(within(list).getByRole('button', { name: `停止 ${name}` })).toBeVisible()
    }
    expect(screen.getByRole('button', { name: '全部停止' })).toBeInTheDocument()

    // Tapping a name opens its detail and never stops anything.
    fireEvent.click(within(list).getByRole('button', { name: /^Codex/ }))
    const detail = await screen.findByText('等待其他 Agent 返回…', { selector: '[data-activity-detail] span' })
    expect(detail).toBeVisible()
    expect(runsApiMock.requestStop).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '停止 Codex' }))
    await waitFor(() => expect(runsApiMock.requestStop).toHaveBeenCalledWith('run-codex', expect.objectContaining({ spaceId: 'space-1' })))
    expect(runsApiMock.requestStop).toHaveBeenCalledTimes(1)
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ id: 'run-codex', status: 'cancelled' }))
  })

  it('opens a name detail on mouse hover and keyboard activation without stealing focus', async () => {
    render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={[makeRun({ id: 'run-claude', agent_id: 'claude' })]}
          turns={{}}
          agentName={() => 'A very long specialist name that would not fit on a phone'}
        />
      </ConversationScope>,
    )
    const chip = screen.getByRole('button', { name: /^A very long specialist name/ })
    mousePointer('pointerOver', chip)
    const detail = await screen.findByText('Working…', { selector: '[data-activity-detail] span' })
    expect(detail.closest('[data-activity-detail]')).toHaveTextContent('A very long specialist name that would not fit on a phone')
    mousePointer('pointerOut', chip)
    await waitFor(() => expect(document.querySelector('[data-activity-detail]')).toBeNull())

    chip.focus()
    fireEvent.keyDown(chip, { key: 'Enter' })
    fireEvent.click(chip)
    expect(await screen.findByText('Working…', { selector: '[data-activity-detail] span' })).toBeVisible()
    expect(chip).toHaveFocus()
    expect(runsApiMock.requestStop).not.toHaveBeenCalled()
  })

  it('avoids misreporting agent headcount and distinguishes multiple runs of the same Agent', () => {
    const duplicateRuns = [
      makeRun({ id: 'run-a', agent_id: 'claude', status: 'running' }),
      makeRun({ id: 'run-b', agent_id: 'claude', status: 'queued' }),
    ]
    render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={duplicateRuns}
          turns={{}}
          agentName={() => 'Claude'}
        />
      </ConversationScope>,
    )

    expect(screen.queryByText(/2 Agents working/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Claude #1 · / })).toBeVisible()
    expect(screen.getByRole('button', { name: /^Claude #2 · / })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Stop Claude #1' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Stop Claude #2' })).toBeVisible()
  })

  it('keeps the ordinal outside a truncating long name and names tag, detail and Stop alike', async () => {
    const longName = 'Comparative literature and long-form evidence review specialist'
    render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={[makeRun({ id: 'run-a', agent_id: 'long' }), makeRun({ id: 'run-b', agent_id: 'long' })]}
          turns={{}}
          agentName={() => longName}
        />
      </ConversationScope>,
    )
    const tags = screen.getAllByRole('listitem')
    tags.forEach((tag, index) => {
      const name = tag.querySelector('[data-activity-name]')!
      const ordinal = tag.querySelector('[data-activity-ordinal]')!
      expect(name).toHaveTextContent(longName)
      expect(name.className).toMatch(/truncate/)
      // The ordinal is its own non-shrinking sibling, never inside the truncated text.
      expect(name.contains(ordinal)).toBe(false)
      expect(ordinal).toHaveTextContent(`#${index + 1}`)
      expect(ordinal.className).toMatch(/shrink-0/)
    })
    const second = screen.getByRole('button', { name: `${longName} #2 · Working…` })
    expect(screen.getByRole('button', { name: `Stop ${longName} #2` })).toBeVisible()
    fireEvent.click(second)
    expect(await screen.findByRole('dialog', { name: `${longName} #2` })).toBeVisible()
  })

  it('keeps pending authorization and quota recovery controls visible even while collapsed', () => {
    const turns: Record<string, RunTurn> = {
      'run-codex': {
        schema_version: 'run_turn.v1',
        run_id: 'run-codex',
        source: 'run_events',
        state: 'blocked',
        blocked_on: 'authorization',
        cursor: 1,
        updated_at: '2026-12-14T00:00:00Z',
        parts: [],
      },
    }
    render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={[
            makeRun({ id: 'run-claude', agent_id: 'claude', status: 'running' }),
            makeRun({ id: 'run-codex', agent_id: 'codex', status: 'waiting_for_review' }),
            quotaRun({ id: 'run-gemini', agent_id: 'gemini' }),
          ]}
          turns={turns}
          agentName={id => NAMES[id]}
        />
      </ConversationScope>,
    )

    // Attention items carry a short visible status and quota recovery controls stay on the strip.
    expect(screen.getByRole('button', { name: /^Codex/ })).toHaveTextContent('approval needed')
    expect(screen.getByRole('button', { name: /^Gemini/ })).toHaveTextContent('quota wait')
    expect(screen.getByRole('button', { name: /^Claude/ })).not.toHaveTextContent('approval needed')
    // The tag speaks its name and full status once, not the short word as well.
    expect(screen.getByRole('button', { name: /^Codex/ }).getAttribute('aria-label')?.match(/approval needed/g)).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Cancel automatic continuation' })).toBeVisible()
    expect(screen.getAllByTestId('quota-recovery-run-gemini')).toHaveLength(1)
  })

  it('requires confirmation showing exact targets, cancels cleanly, and freezes targets against newly arrived runs', async () => {
    const initialRuns = [
      makeRun({ id: 'run-claude', agent_id: 'claude' }),
      makeRun({ id: 'run-codex', agent_id: 'codex' }),
    ]
    const { rerender } = render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={initialRuns}
          turns={{}}
          agentName={id => NAMES[id]}
        />
      </ConversationScope>,
    )

    // Open confirm dialog and cancel -> nothing stopped.
    fireEvent.click(screen.getByRole('button', { name: 'Stop all' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Stop all 2 active runs?')).toBeVisible()
    expect(within(dialog).getByText(/Claude and Codex in this conversation will stop/)).toBeVisible()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(runsApiMock.requestStop).not.toHaveBeenCalled()

    // Open confirm again; while open, a 3rd run arrives AND one confirmed run ends.
    fireEvent.click(screen.getByRole('button', { name: 'Stop all' }))
    await screen.findByRole('dialog')
    rerender(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={[
            makeRun({ id: 'run-claude', agent_id: 'claude' }),
            makeRun({ id: 'run-codex', agent_id: 'codex', status: 'succeeded' }),
            makeRun({ id: 'run-new', agent_id: 'new-agent' }),
          ]}
          turns={{}}
          agentName={id => NAMES[id]}
        />
      </ConversationScope>,
    )

    // Dialog now targets ONLY the remaining confirmed run (Claude), NOT NewAgent and NOT finished Codex.
    const updatedDialog = screen.getByRole('dialog')
    expect(within(updatedDialog).getByText('Stop 1 controllable run?')).toBeVisible()
    expect(within(updatedDialog).getByText(/Work for Claude in this conversation will stop/)).toBeVisible()
    expect(within(updatedDialog).getByText(/1 other active run in this conversation is outside your confirmed control scope/)).toBeVisible()

    fireEvent.click(within(updatedDialog).getByRole('button', { name: 'Stop controllable (1)' }))
    await waitFor(() => expect(runsApiMock.requestStop).toHaveBeenCalledTimes(1))
    expect(runsApiMock.requestStop).toHaveBeenCalledWith('run-claude', expect.objectContaining({ spaceId: 'space-1' }))
  })

  it('prevents cross-session stops and aborts pending confirmation when switching conversations', async () => {
    const runs = [
      makeRun({ id: 'run-claude', agent_id: 'claude', session_id: 'session-1' }),
      makeRun({ id: 'run-codex', agent_id: 'codex', session_id: 'session-1' }),
      makeRun({ id: 'run-other-session', agent_id: 'gemini', session_id: 'session-2' }),
    ]
    const { rerender } = render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={runs}
          turns={{}}
          agentName={id => NAMES[id] ?? 'Other'}
        />
      </ConversationScope>,
    )

    // Cross-session run is ignored completely.
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.queryByText('Gemini')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Stop all' }))
    expect(await screen.findByRole('dialog')).toBeVisible()

    // Switching conversation closes the confirmation dialog without stopping anything.
    rerender(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-2"
          runs={[makeRun({ id: 'run-other-session', agent_id: 'gemini', session_id: 'session-2' })]}
          turns={{}}
          agentName={() => 'Gemini'}
        />
      </ConversationScope>,
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(runsApiMock.requestStop).not.toHaveBeenCalled()
  })

  it('enforces restricted control and read-only mode without offering unauthorized stops', async () => {
    const mixedRuns = [
      makeRun({ id: 'run-claude', agent_id: 'claude', owner_user_id: 'owner', instructed_by_user_id: 'owner' }),
      makeRun({ id: 'run-codex', agent_id: 'codex', owner_user_id: 'other-user', instructed_by_user_id: 'other-user' }),
      makeRun({ id: 'run-gemini', agent_id: 'gemini', owner_user_id: 'owner', instructed_by_user_id: 'owner' }),
    ]
    const { rerender } = render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={mixedRuns}
          turns={{}}
          agentName={id => NAMES[id]}
        />
      </ConversationScope>,
    )

    // Mixed permissions: only owned runs get a stop control; Stop All states the controllable count.
    expect(screen.queryByRole('button', { name: 'Stop Codex' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Codex/ }))
    expect(await screen.findByText('View only')).toBeVisible()
    // A narrow strip may show the scope as 2/3, but the button keeps its full name.
    const stopControllable = screen.getByRole('button', { name: 'Stop controllable (2)' })
    expect(stopControllable.querySelector('[data-activity-stop-all-compact]')).toHaveTextContent('2/3')
    fireEvent.click(stopControllable)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Stop 2 controllable runs?')).toBeVisible()
    expect(within(dialog).getByText(/Claude and Gemini/)).toBeVisible()
    expect(within(dialog).queryByText(/Codex/)).not.toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop controllable (2)' }))
    await waitFor(() => expect(runsApiMock.requestStop).toHaveBeenCalledTimes(2))
    expect(runsApiMock.requestStop.mock.calls.map(call => call[0]).sort()).toEqual(['run-claude', 'run-gemini'])

    // Read-only mode: no Stop All and no individual Stop buttons.
    rerender(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={mixedRuns}
          turns={{}}
          agentName={id => NAMES[id]}
          allowCommands={false}
        />
      </ConversationScope>,
    )
    expect(screen.queryByRole('button', { name: /Stop/ })).not.toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
  })

  it('stops parent coordinators before delegated children, keeps active child visible after parent ends, and avoids self-lock skips', async () => {
    const order: string[] = []
    let releaseParent!: () => void
    let releaseChild!: () => void
    runsApiMock.requestStop.mockImplementation((id: string) => {
      order.push(id)
      if (id === 'run-claude') {
        return new Promise<Record<string, never>>(resolve => { releaseParent = () => resolve({}) })
      }
      if (id === 'run-codex') {
        return new Promise<Record<string, never>>(resolve => { releaseChild = () => resolve({}) })
      }
      return Promise.resolve({})
    })

    const initialRuns = [
      makeRun({ id: 'run-codex', agent_id: 'codex', status: 'running', parent_run_id: 'run-claude' }),
      makeRun({ id: 'run-claude', agent_id: 'claude', status: 'waiting_for_dependency', parent_run_id: null }),
    ]

    let currentRuns = initialRuns
    const view = render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={currentRuns}
          turns={{}}
          agentName={id => NAMES[id]}
          onChanged={updated => {
            currentRuns = currentRuns.map(r => (r.id === updated.id ? updated : r))
            view.rerender(
              <ConversationScope spaceId="space-1" actionUserId="owner">
                <ConversationActivity
                  sessionId="session-1"
                  runs={currentRuns}
                  turns={{}}
                  agentName={id => NAMES[id]}
                />
              </ConversationScope>,
            )
          }}
        />
      </ConversationScope>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Stop all' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop all' }))

    // Parent must be requested first; child waits until parent stop settles.
    await waitFor(() => expect(order).toEqual(['run-claude']))
    // While in flight, Stop All is disabled (cannot double-trigger).
    expect(screen.getByRole('button', { name: 'Stopping…' })).toBeDisabled()

    // Parent ends first (onChanged marks parent cancelled), while child stays visible and Wave 2 proceeds.
    await act(async () => { releaseParent() })
    await waitFor(() => expect(order).toEqual(['run-claude', 'run-codex']))
    expect(screen.getByText('Codex')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Stop Codex' })).toBeDisabled()
    expect(screen.getByRole('button', { name: /^Codex/ })).toHaveTextContent('Stopping…')

    await act(async () => { releaseChild() })
    expect(runsApiMock.requestStop).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['changed to another owner', { owner_user_id: 'other', instructed_by_user_id: 'other' }],
    ['already ended', { status: 'succeeded' as const }],
    ['already cancelling', { status: 'cancelling' as const }],
  ])('revalidates later waves before sending and skips a child that became %s while parent stopped', async (_label, childPatch) => {
    const order: string[] = []
    let releaseParent!: () => void
    runsApiMock.requestStop.mockImplementation((id: string) => {
      order.push(id)
      if (id === 'run-claude') {
        return new Promise<Record<string, never>>(resolve => { releaseParent = () => resolve({}) })
      }
      return Promise.resolve({})
    })

    const delegatedRuns = [
      makeRun({ id: 'run-codex', agent_id: 'codex', status: 'running', parent_run_id: 'run-claude' }),
      makeRun({ id: 'run-claude', agent_id: 'claude', status: 'waiting_for_dependency', parent_run_id: null }),
    ]

    const { rerender } = render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={delegatedRuns}
          turns={{}}
          agentName={id => NAMES[id]}
        />
      </ConversationScope>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Stop all' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop all' }))
    await waitFor(() => expect(order).toEqual(['run-claude']))

    // While Wave 1 is in flight, child mutates AND a newly arrived run appears.
    rerender(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={[
            { ...delegatedRuns[0]!, ...childPatch },
            delegatedRuns[1]!,
            makeRun({ id: 'run-new', agent_id: 'new-agent', status: 'running' }),
          ]}
          turns={{}}
          agentName={id => NAMES[id]}
        />
      </ConversationScope>,
    )

    await act(async () => { releaseParent() })
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(order).toEqual(['run-claude'])
    expect(runsApiMock.requestStop).toHaveBeenCalledTimes(1)

    // When the parent is removed/cancelled and child is still active (e.g. another owner or cancelling),
    // the active child remains visible in the activity strip.
    if (!('status' in childPatch) || childPatch.status !== 'succeeded') {
      rerender(
        <ConversationScope spaceId="space-1" actionUserId="owner">
          <ConversationActivity
            sessionId="session-1"
            runs={[
              { ...delegatedRuns[0]!, ...childPatch },
              { ...delegatedRuns[1]!, status: 'cancelled' },
            ]}
            turns={{}}
            agentName={id => NAMES[id]}
          />
        </ConversationScope>,
      )
      expect(screen.getByText('Codex')).toBeVisible()
    }
  })

  it('reports partial stop failures as stop-requested (not already stopped) and retains the alert when stopped runs finish', async () => {
    runsApiMock.requestStop.mockImplementation(async (id: string) => {
      if (id === 'run-codex') throw new Error('Host unreachable')
      return {}
    })
    runsApiMock.get.mockImplementation(async (id: string) => makeRun({ id, status: 'cancelling' }))

    const runs = [
      makeRun({ id: 'run-claude', agent_id: 'claude' }),
      makeRun({ id: 'run-codex', agent_id: 'codex' }),
    ]
    const { rerender } = render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={runs}
          turns={{}}
          agentName={id => NAMES[id]}
        />
      </ConversationScope>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Stop all' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop all' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Stop requested for 1, failed to stop 1 (Codex): Host unreachable')
    expect(alert).not.toHaveTextContent('Stopped 1')

    // Even when Claude transitions to cancelled and disappears (leaving only 1 active run),
    // the partial-failure notice remains visible until dismissed or retried.
    rerender(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={[
            makeRun({ id: 'run-claude', agent_id: 'claude', status: 'cancelled' }),
            makeRun({ id: 'run-codex', agent_id: 'codex', status: 'running' }),
          ]}
          turns={{}}
          agentName={id => NAMES[id]}
        />
      </ConversationScope>,
    )
    expect(screen.getByRole('alert')).toHaveTextContent('Stop requested for 1, failed to stop 1 (Codex): Host unreachable')
  })

  it('explains stop was requested on single-item reread failure and blocks duplicate stop sends', async () => {
    runsApiMock.requestStop.mockResolvedValue({})
    runsApiMock.get.mockRejectedValue(new Error('Read timeout'))

    render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={[makeRun({ id: 'run-claude', agent_id: 'claude', status: 'running' })]}
          turns={{}}
          agentName={id => NAMES[id]}
        />
      </ConversationScope>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Stop Claude' }))
    await waitFor(() => expect(screen.getByText(/Stop requested, but the latest state could not be loaded\. Do not repeat the action\./)).toBeVisible())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Stop stays disabled even though the reread failed and props still show running.
    const stopBtn = screen.getByRole('button', { name: 'Stop Claude' })
    expect(stopBtn).toBeDisabled()
    expect(screen.getByRole('button', { name: /^Claude/ })).toHaveTextContent('Stopping…')
    fireEvent.click(stopBtn)
    expect(runsApiMock.requestStop).toHaveBeenCalledTimes(1)
  })

  it('uses stop-requested wording in zh-CN for partial failure + reread failure and prevents re-stopping accepted runs', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN') })
    runsApiMock.requestStop.mockImplementation(async (id: string) => {
      if (id === 'run-codex') throw new Error('Host unreachable')
      return {}
    })
    runsApiMock.get.mockRejectedValue(new Error('Read timeout'))

    render(
      <ConversationScope spaceId="space-1" actionUserId="owner">
        <ConversationActivity
          sessionId="session-1"
          runs={[
            makeRun({ id: 'run-claude', agent_id: 'claude', status: 'running' }),
            makeRun({ id: 'run-codex', agent_id: 'codex', status: 'running' }),
          ]}
          turns={{}}
          agentName={id => NAMES[id]}
        />
      </ConversationScope>,
    )

    fireEvent.click(screen.getByRole('button', { name: '全部停止' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '全部停止' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('已请求停止 1 项（其中 1 项未能读取最新状态，请勿重复操作），1 项停止失败（Codex）：Host unreachable')
    expect(alert).not.toHaveTextContent('已停止 1 项')

    // Claude is locked as Stopping… while only Codex can still be stopped.
    expect(screen.getByRole('button', { name: '停止 Claude' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '停止 Codex' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: /^Claude/ }))
    expect(await screen.findByText(/已请求停止，但未能读取最新状态，请勿重复操作。/)).toBeVisible()

    // Re-running Stop All only targets Codex, never re-sending Claude's already-accepted stop.
    runsApiMock.requestStop.mockClear()
    runsApiMock.requestStop.mockResolvedValue({})
    runsApiMock.get.mockResolvedValue(makeRun({ id: 'run-codex', status: 'cancelled' }))
    fireEvent.click(screen.getByRole('button', { name: '全部停止' }))
    const secondDialog = await screen.findByRole('dialog')
    fireEvent.click(within(secondDialog).getByRole('button', { name: /停止可控制项 \(1\)/ }))
    await waitFor(() => expect(runsApiMock.requestStop).toHaveBeenCalledTimes(1))
    expect(runsApiMock.requestStop).toHaveBeenCalledWith('run-codex', expect.objectContaining({ spaceId: 'space-1' }))
  })
})
