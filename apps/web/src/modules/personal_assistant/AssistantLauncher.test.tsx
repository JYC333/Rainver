import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { personalAssistantApi } from '../../api/personalAssistant'
import { AssistantDock } from './AssistantDock'
import { AssistantLauncher } from './AssistantLauncher'

vi.mock('../../api/personalAssistant', () => ({ personalAssistantApi: { latestReply: vi.fn() } }))
vi.mock('./AssistantThreads', () => ({ default: ({ open, close }: { open: boolean; close: () => void }) => open ? <button onClick={close}>Close panel</button> : null }))

let visibility: string
const show = (state: string) => act(async () => { visibility = state; document.dispatchEvent(new Event('visibilitychange')) })
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const reads = () => vi.mocked(personalAssistantApi.latestReply).mock.calls.length
beforeEach(() => {
  vi.useFakeTimers(); visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  vi.mocked(personalAssistantApi.latestReply).mockReset().mockResolvedValue({ reply_id: 'first' })
})
afterEach(() => { vi.useRealTimers(); Reflect.deleteProperty(document, 'visibilityState') })

it('looks for an answer often only after the panel was used, and never from a hidden tab', async () => {
  render(<MemoryRouter><AssistantDock><AssistantLauncher /></AssistantDock></MemoryRouter>)
  await pass(0); expect(reads()).toBe(1)
  await pass(29_000); expect(reads()).toBe(1)
  await pass(1_500); expect(reads()).toBe(2)

  fireEvent.click(screen.getByRole('button', { name: 'Personal assistant' }))
  await pass(100)
  fireEvent.click(await vi.waitFor(() => screen.getByText('Close panel')))
  await pass(0); const closed = reads()
  await pass(9_500); expect(reads()).toBe(closed + 3)
  vi.mocked(personalAssistantApi.latestReply).mockResolvedValue({ reply_id: 'answer' })
  await pass(3_100); expect(screen.getByText('New assistant reply')).toBeInTheDocument()

  await show('hidden'); const hidden = reads()
  await pass(300_000); expect(reads()).toBe(hidden)
  await show('visible'); expect(reads()).toBe(hidden + 1)
  // Long after, now and then is enough.
  await pass(29_000); expect(reads()).toBe(hidden + 1)
})
