import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runsApi } from '../../api/client'
import type { Run } from '../../types/api'
import { MessageDeliveryState, messageDelivery, runsDelivery } from './MessageDeliveryState'

const scope = { spaceId: 'space-a' }
vi.mock('../../api/client', () => ({ runsApi: { liveInputOutcome: vi.fn() } }))
vi.mock('./ConversationScope', () => ({ useConversationScope: () => scope }))
const run = (extra: Partial<Run>) => ({ id: 'run', status: 'queued', started_at: null, error_json: null, error_message: null, ...extra }) as Run

beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe("whether the person's message arrived", () => {
  it('says so in words for every state of a message added to running work', () => {
    const { rerender } = render(<MessageDeliveryState messageId="m" delivery={messageDelivery('pending')} />)
    expect(screen.getByRole('status')).toHaveTextContent('Delivering')
    for (const [state, words] of [['deferred', 'at the latest with the results'], ['injected', 'Delivered'], ['not_injected', 'Not delivered'], ['unconfirmed', 'not confirmed']] as const) {
      rerender(<MessageDeliveryState messageId="m" delivery={messageDelivery(state)} />)
      expect(screen.getByRole('status')).toHaveTextContent(words)
    }
  })

  it('follows the Runs an ordinary message started, with the reason when none began', () => {
    const { rerender } = render(<MessageDeliveryState messageId="m" delivery={runsDelivery([run({})])} />)
    expect(screen.getByRole('status')).toHaveTextContent('Delivering')
    rerender(<MessageDeliveryState messageId="m" delivery={runsDelivery([run({ status: 'running', started_at: '2026-12-24T10:00:00Z' })])} />)
    expect(screen.getByRole('status')).toHaveTextContent('Delivered')
    rerender(<MessageDeliveryState messageId="m" delivery={runsDelivery([run({ status: 'failed', error_json: { error_code: 'host_unavailable' } })])} />)
    expect(screen.getByRole('status')).toHaveTextContent(/^Not delivered · .+/)
  })

  it('reads the outcome of an addition made before the page was opened until it is settled', async () => {
    vi.mocked(runsApi.liveInputOutcome).mockResolvedValueOnce('pending').mockResolvedValue('injected')
    render(<MessageDeliveryState messageId="m" delivery={runsDelivery([], 'run')} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByRole('status')).toHaveTextContent('Delivering')
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(screen.getByRole('status')).toHaveTextContent('Delivered')
    await act(async () => { await vi.advanceTimersByTimeAsync(9000) })
    expect(runsApi.liveInputOutcome).toHaveBeenCalledTimes(2)
  })
})
