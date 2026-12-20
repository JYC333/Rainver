import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeTrial, RuntimeTrialCheck, RuntimeTrialTarget } from '@rainver/protocol'
import { agentsApi } from '../../api/client'
import { ApiRequestError } from '../../api/transport'
import i18n from '../../i18n'
import { clearSessionResidue } from '../../lib/sessionResidue'
import RuntimeTrialPanel from './RuntimeTrialPanel'

const viewer = vi.hoisted(() => ({ instanceAdmin: true, role: 'owner', space: 'team-1' }))
const toast = vi.hoisted(() => ({ info: vi.fn(), warning: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
vi.mock('../../contexts/AuthContext', () => ({ useIsInstanceAdmin: () => viewer.instanceAdmin }))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: viewer.space, preferredSpaceId: 'team-1', spaces: [{ id: 'team-1', role: viewer.role }] }) }))

const bound: RuntimeTrialTarget = { execution_host_id: 'host-1', runtime_key: 'opencode', runtime_installation: 'managed:2.0.1', model_provider_id: 'minimax', model: 'MiniMax-M2' }

function checkOf(patch: Partial<RuntimeTrialCheck> = {}): RuntimeTrialCheck {
  return {
    fingerprint: 'print-1', ready: true, cost: 'service_key', native_models: [],
    items: [{ stage: 'host', status: 'ok', reason: null }, { stage: 'authorization', status: 'ok', reason: null }, { stage: 'model', status: 'ok', reason: null }],
    source: { host_id: 'host-1', host_name: 'Desk', host_kind: 'remote', runtime_key: 'opencode', runtime_name: 'OpenCode', runtime_version: '2.0.1', service_name: 'MiniMax', service_owned: true, model: 'MiniMax-M2' },
    ...patch,
  }
}
function trialOf(patch: Partial<RuntimeTrial> = {}): RuntimeTrial {
  return { id: 'trial-1', state: 'running', fingerprint: 'print-1', model: 'MiniMax-M2', answered_model: null, reply: null, stage: null, reason: null, detail: null, may_have_spent: false, started_at: '2026-01-01T00:00:00Z', finished_at: null, ...patch }
}

const check = vi.spyOn(agentsApi, 'checkRuntimeTrial')
const start = vi.spyOn(agentsApi, 'startRuntimeTrial')
const read = vi.spyOn(agentsApi, 'getRuntimeTrial')
const stop = vi.spyOn(agentsApi, 'stopRuntimeTrial')

beforeEach(() => {
  check.mockReset().mockResolvedValue(checkOf())
  start.mockReset().mockResolvedValue(trialOf())
  read.mockReset().mockResolvedValue(trialOf())
  stop.mockReset().mockResolvedValue(null)
  toast.info.mockReset()
  toast.warning.mockReset()
})
afterEach(async () => {
  // End outstanding trial polls before the next case replaces the read and toast mocks.
  clearSessionResidue()
  Object.assign(viewer, { instanceAdmin: true, role: 'owner', space: 'team-1' })
  await i18n.changeLanguage('en')
})

const AGENT = { spaceId: 'team-1', agentId: 'agent-1' }
const view = (draft: RuntimeTrialTarget | null) => <MemoryRouter><RuntimeTrialPanel agentId="agent-1" draft={draft} /></MemoryRouter>
const send = () => screen.findByRole('button', { name: /Send (the trial message|it again)/ })

describe('RuntimeTrialPanel', () => {
  it('checks for free on its own and names the source and who may pay before anything is sent', async () => {
    render(view(bound))
    expect(await screen.findByText('OpenCode 2.0.1 on Desk, through MiniMax, model MiniMax-M2')).toBeInTheDocument()
    expect(screen.getByText(/May be charged to the API key of MiniMax/)).toBeInTheDocument()
    expect(start).not.toHaveBeenCalled()
  })

  it('passes on the reply, and stops standing for the source once the form names another', async () => {
    read.mockResolvedValue(trialOf({ state: 'passed', reply: 'OK', answered_model: 'MiniMax-M2', may_have_spent: true }))
    const { rerender } = render(view(bound))
    fireEvent.click(await send())
    expect(await screen.findByText('MiniMax-M2 answered: “OK”')).toBeInTheDocument()
    expect(start).toHaveBeenCalledExactlyOnceWith(AGENT, bound, 'print-1', expect.any(String))
    rerender(view({ ...bound, model: 'MiniMax-M1' }))
    expect(screen.getByText('No longer valid')).toBeInTheDocument()
    expect(screen.queryByText(/answered: “OK”/)).not.toBeInTheDocument()
  })

  it('drops a result when the same choice changed elsewhere', async () => {
    read.mockResolvedValue(trialOf({ state: 'passed', reply: 'OK', answered_model: 'MiniMax-M2' }))
    render(view(bound))
    fireEvent.click(await send())
    await screen.findByText('Passed')
    check.mockResolvedValue(checkOf({ fingerprint: 'print-2' }))
    act(() => { window.dispatchEvent(new Event('focus')) })
    expect(await screen.findByText('No longer valid')).toBeInTheDocument()
  })

  it.each([
    ['host', 'host_offline', 'Open Host settings', '/spaces/team-1/command-center?host=host-1&section=runtime'],
    ['host', 'proxy_unreachable', 'Open Host settings', '/spaces/team-1/command-center?host=host-1&section=connection'],
    ['authorization', 'service_key_refused', 'Open Model Services', '/spaces/team-1/providers'],
    ['request', 'quota_or_rate_limit', 'Open Model Services', '/spaces/team-1/providers'],
  ] as const)('leads a %s failure to the settings that can fix it', async (stage, reason, label, href) => {
    read.mockResolvedValue(trialOf({ state: 'failed', stage, reason, may_have_spent: true }))
    render(view(bound))
    fireEvent.click(await send())
    const link = await screen.findByRole('link', { name: new RegExp(label) })
    expect(link).toHaveAttribute('href', href)
    expect(link).toHaveAttribute('target', '_blank')
    expect(screen.getByText(/may still be charged/)).toBeInTheDocument()
  })

  it('cannot be sent while the check found something to fix', async () => {
    check.mockResolvedValue(checkOf({ ready: false, items: [{ stage: 'authorization', status: 'failed', reason: 'egress_disabled' }] }))
    render(view(bound))
    expect(await send()).toBeDisabled()
    expect(screen.getByRole('link', { name: /Open Retrieval Settings/ })).toHaveAttribute('href', '/spaces/team-1/retrieval-settings')
  })

  it.each([
    ['proxy_unreachable', 'host', /Ask an instance administrator/], ['host_offline', 'host', /Ask an instance administrator/], ['egress_disabled', 'authorization', /Ask a Space owner or admin/],
  ] as const)('names who can fix %s where this viewer cannot, instead of linking to a page that refuses them', async (reason, stage, hint) => {
    Object.assign(viewer, { instanceAdmin: false, role: 'member' })
    const failing = checkOf({ ready: false, items: [{ stage, status: 'failed', reason }], source: { ...checkOf().source, host_kind: 'server' } })
    check.mockResolvedValue(failing)
    render(view(bound))
    expect(await screen.findByText(hint)).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('still sends the owner of a paired Host to it, instance administrator or not', async () => {
    viewer.instanceAdmin = false
    check.mockResolvedValue(checkOf({ ready: false, items: [{ stage: 'host', status: 'failed', reason: 'host_offline' }] }))
    render(view(bound))
    expect(await screen.findByRole('link', { name: /Open Host settings/ })).toBeInTheDocument()
  })

  it('does not call a reply from an unnamed model a pass, a failure or a reason to change the service', async () => {
    read.mockResolvedValue(trialOf({ state: 'unverified', stage: 'model', reason: 'model_unconfirmed', reply: 'OK', may_have_spent: true }))
    render(view(bound))
    fireEvent.click(await send())
    expect(await screen.findByText('Answered, model not confirmed')).toBeInTheDocument()
    expect(screen.getByText('A reply came back: “OK”.')).toBeInTheDocument()
    expect(screen.queryByText('Passed')).toBeNull()
    expect(screen.queryByText('Did not pass')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('does not blame the service for a request Rainver itself stopped', async () => {
    read.mockResolvedValue(trialOf({ state: 'failed', stage: 'request', reason: 'request_not_allowed' }))
    render(view(bound))
    fireEvent.click(await send())
    expect(await screen.findByText(/says nothing about the service/)).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('tries a native model without choosing it for the Agent', async () => {
    const native = { ...bound, model_provider_id: null, model: null }
    check.mockImplementation(async (_agent, target) => checkOf({ cost: 'no_sign_in', native_models: [{ value: 'free/a', name: 'Free A' }], source: { ...checkOf().source, service_name: null, service_owned: null, model: target.model } }))
    render(view(native))
    fireEvent.click(await screen.findByRole('button', { name: 'Model to try' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Free A' }))
    await screen.findByText('OpenCode 2.0.1 on Desk, model free/a')
    fireEvent.click(await send())
    await waitFor(() => expect(start).toHaveBeenCalledWith(AGENT, { ...native, model: 'free/a' }, 'print-1', expect.any(String)))
  })

  it('stops on request, and says the message may have been sent', async () => {
    stop.mockImplementation(async () => { read.mockResolvedValue(trialOf({ state: 'cancelled', may_have_spent: true })); return null })
    render(view(bound))
    fireEvent.click(await send())
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    expect(await screen.findByText('You stopped this trial.', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.getByText(/may still be charged/)).toBeInTheDocument()
  })

  it('keeps Stop within reach while it runs, whatever the form or the check says by then', async () => {
    const { rerender } = render(view(bound))
    fireEvent.click(await send())
    await screen.findByRole('button', { name: 'Stop' })
    check.mockRejectedValue(new ApiRequestError('no', 500))
    act(() => { window.dispatchEvent(new Event('focus')) })
    expect(await screen.findByText(/Could not check/)).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Stop' })).toHaveLength(1)
    rerender(view(null))
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(stop).toHaveBeenCalledExactlyOnceWith(AGENT, 'trial-1')
  })

  it('does not claim nothing started when the answer to starting was lost', async () => {
    start.mockRejectedValue(new TypeError('Failed to fetch'))
    render(view(bound))
    fireEvent.click(await send())
    expect(await screen.findByRole('alert')).toHaveTextContent(/not known whether the trial started.*may be charged/)
  })

  describe('left while it runs', () => {
    const draftOf = (spaceId: string, projectId: string | null, draft: RuntimeTrialTarget | null = bound) =>
      <MemoryRouter><RuntimeTrialPanel placement={{ spaceId, projectId }} draft={draft} /></MemoryRouter>
    const holderOf = (call: number) => start.mock.calls[call]![3]
    const endsAs = (patch: Partial<RuntimeTrial>) => stop.mockImplementation(async () => { read.mockResolvedValue(trialOf({ state: 'cancelled', ...patch })); return null })
    async function running() {
      const button = await send()
      await waitFor(() => expect(button).toBeEnabled())
      fireEvent.click(button)
      await screen.findByRole('button', { name: 'Stop' })
    }

    it.each([
      [true, 'warning', /had already been sent, so it may still be charged/], [false, 'info', /nothing was charged/],
    ] as const)('is stopped, and says whether it may be charged (sent: %s)', async (may_have_spent, kind, said) => {
      endsAs({ may_have_spent })
      const { unmount } = render(view(bound))
      await running()
      unmount()
      await waitFor(() => expect(toast[kind]).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(said), expect.anything()))
      expect(stop).toHaveBeenCalledExactlyOnceWith(AGENT, 'trial-1', { holder: holderOf(0) })
    })

    it('before its start was answered is stopped once it is', async () => {
      let answer!: (trial: RuntimeTrial) => void
      start.mockReturnValue(new Promise(resolve => { answer = resolve }))
      endsAs({ may_have_spent: true })
      const { unmount } = render(draftOf('mine', null))
      fireEvent.click(await send())
      unmount()
      expect(stop).not.toHaveBeenCalled()
      await act(async () => answer(trialOf({ id: 'late' })))
      expect(stop).toHaveBeenCalledExactlyOnceWith({ spaceId: 'mine', projectId: null }, 'late', { holder: holderOf(0) })
      await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
    })

    it('before a start that was refused has nothing to stop, and before one that was lost says it may be charged', async () => {
      for (const [error, told] of [[new ApiRequestError('busy', 409, 'runtime_trial_busy'), 0], [new TypeError('Failed to fetch'), 1]] as const) {
        let fail!: (error: Error) => void
        start.mockReturnValue(new Promise((_resolve, reject) => { fail = reject }))
        const { unmount } = render(view(bound))
        fireEvent.click(await send())
        unmount()
        await act(async () => fail(error))
        expect(stop).not.toHaveBeenCalled()
        expect(toast.warning).toHaveBeenCalledTimes(told)
      }
      expect(toast.warning).toHaveBeenCalledWith(expect.stringMatching(/could not be confirmed.*may be charged/), expect.anything())
    })

    it('for another Space is stopped where it was started, and not the one started there meanwhile', async () => {
      endsAs({ may_have_spent: true })
      const { rerender } = render(draftOf('team-1', 'project-1'))
      await running()
      start.mockResolvedValue(trialOf({ id: 'trial-2' }))
      rerender(draftOf('mine', null))
      await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
      expect(stop).toHaveBeenCalledExactlyOnceWith({ spaceId: 'team-1', projectId: 'project-1' }, 'trial-1', { holder: holderOf(0) })
      expect(screen.queryByText('You stopped this trial.')).not.toBeInTheDocument()
      read.mockResolvedValue(trialOf({ id: 'trial-2' }))
      await running()
      expect(start).toHaveBeenLastCalledWith({ spaceId: 'mine', projectId: null }, bound, 'print-1', expect.any(String))
      expect(holderOf(1)).not.toBe(holderOf(0))
      expect(stop).toHaveBeenCalledTimes(1)
    })

    it('for another Space before its start was answered leaves the one started there alone', async () => {
      let answer!: (trial: RuntimeTrial) => void
      start.mockReturnValueOnce(new Promise(resolve => { answer = resolve })).mockResolvedValue(trialOf({ id: 'trial-2' }))
      const { rerender } = render(draftOf('team-1', 'project-1'))
      fireEvent.click(await send())
      rerender(draftOf('mine', null))
      await running()
      await act(async () => answer(trialOf({ id: 'trial-1' })))
      expect(stop).toHaveBeenCalledExactlyOnceWith({ spaceId: 'team-1', projectId: 'project-1' }, 'trial-1', { holder: holderOf(0) })
      expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
    })

    it('on an Agent page is stopped too when the Space on screen changes', async () => {
      endsAs({})
      const { rerender } = render(view(bound))
      await running()
      viewer.space = 'team-2'
      rerender(view({ ...bound }))
      await waitFor(() => expect(stop).toHaveBeenCalledExactlyOnceWith(AGENT, 'trial-1', { holder: holderOf(0) }))
    })

    it('for another Project of the same Space goes on, and Stop names it as it was started', async () => {
      const { rerender } = render(draftOf('team-1', 'project-1'))
      await running()
      rerender(draftOf('team-1', 'project-2'))
      expect(stop).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
      expect(stop).toHaveBeenCalledExactlyOnceWith({ spaceId: 'team-1', projectId: 'project-1' }, 'trial-1')
    })

    it('says nothing while another form of the same person still waits for it', async () => {
      stop.mockResolvedValue({ still_held: true })
      const { unmount } = render(view(bound))
      await running()
      unmount()
      const reads = read.mock.calls.length
      await act(async () => {})
      expect(stop).toHaveBeenCalledTimes(1)
      expect(read.mock.calls.length).toBe(reads)
      expect(toast.info.mock.calls.length + toast.warning.mock.calls.length).toBe(0)
    })

    it('right after Stop, when leaving itself fails, still says what is known', async () => {
      stop.mockResolvedValueOnce(null).mockRejectedValueOnce(new TypeError('Failed to fetch'))
      const { unmount } = render(view(bound))
      await running()
      fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
      unmount()
      await waitFor(() => expect(toast.warning).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/could not be confirmed/), expect.anything()))
    })

    it('has nothing left to stop once it ended', async () => {
      read.mockResolvedValue(trialOf({ state: 'passed', reply: 'OK', answered_model: 'MiniMax-M2', may_have_spent: true }))
      const { unmount } = render(view(bound))
      fireEvent.click(await send())
      await screen.findByText('Passed')
      unmount()
      expect(stop).not.toHaveBeenCalled()
    })

    it('is never stopped, or told of, as the next person on this browser', async () => {
      const { unmount } = render(view(bound))
      await running()
      clearSessionResidue()
      unmount()
      await act(async () => {})
      expect(stop).not.toHaveBeenCalled()
      expect(toast.warning).not.toHaveBeenCalled()
    })

    it('is stopped as the tab closes, by a request that outlives the page', async () => {
      render(view(bound))
      await running()
      act(() => { window.dispatchEvent(new Event('pagehide')) })
      expect(stop).toHaveBeenCalledExactlyOnceWith(AGENT, 'trial-1', { holder: holderOf(0), keepalive: true })
    })
  })

  it('sends nothing for a source that changed since it was shown, and checks again', async () => {
    start.mockRejectedValue(new ApiRequestError('changed', 409, 'runtime_trial_outdated'))
    render(view(bound))
    fireEvent.click(await send())
    expect(await screen.findByRole('alert')).toHaveTextContent('look at it before you send')
    await waitFor(() => expect(check).toHaveBeenCalledTimes(2))
  })

  it('waits for a complete draft, in either language', async () => {
    await i18n.changeLanguage('zh-CN')
    const { rerender } = render(view(null))
    expect(check).not.toHaveBeenCalled()
    rerender(view(bound))
    expect(await screen.findByText(/可能计入 MiniMax 的 API Key/)).toBeInTheDocument()
  })
})
