import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import i18n from '../../i18n'
import { formatConversationTimestamp } from '../../i18n/format'
import type { RoomMessage } from '../../types/api'
import { run, turn } from '../agent_work/fixtures.test-support'
import { TranscriptRows, type TranscriptFrame } from './ConversationTranscript'
import { readTranscript, type TranscriptFacts } from './transcriptView'

vi.mock('../../i18n/format', { spy: true })

const message = (id: string, content: string, more: Partial<RoomMessage> = {}): RoomMessage => ({
  id, space_id: 'space', session_id: 'c1', user_id: 'me', role: 'user', content, metadata_json: {}, created_at: '2026-11-25T09:00:00Z', ...more,
})
const failure = 'The Agent could not finish.'
const facts: TranscriptFacts = {
  messages: [
    message('ask', 'Write the summary', { metadata_json: { run_ids: ['run-a'] } }),
    message('failed', failure, { role: 'assistant', user_id: null, sender_agent_id: 'writer', run_id: 'run-a', metadata_json: { status: 'failed' } }),
    message('later', 'Something else'),
  ],
  runs: { 'run-a': run({ id: 'run-a', agent_id: 'writer', status: 'failed' }) },
  turns: { 'run-a': turn({ run_id: 'run-a', state: 'failed', parts: [{ type: 'text', index: 0, text: failure }] }) },
  discussions: {}, discussionDetails: {}, discussionWaves: {}, refusedRuns: new Set(), withheldTurns: new Set(),
  clones: new Map(), agents: [{ id: 'writer', name: 'Writer' }], viewerUserId: 'me', t: key => key,
}
const frame: TranscriptFrame = {
  sessionId: 'c1', spaceId: 'space', projectId: null, compact: false, viewerUserId: 'me', agents: [{ id: 'writer', name: 'Writer' }], humans: [],
  clock: '2026-11-25 UTC', canPick: true, onPick: () => {}, onSummaryPresented: () => {}, onOpenRun: () => {}, onRetry: async () => {},
}
const rows = readTranscript(facts).rows
const none: ReadonlySet<string> = new Set()
const show = (given: TranscriptFrame, picked = none, shown = rows) => <MemoryRouter><TranscriptRows rows={shown} frame={given} picked={picked} /></MemoryRouter>
/** How many messages were drawn since last asked: each writes its time whenever it is. */
const drawn = () => { const count = vi.mocked(formatConversationTimestamp).mock.calls.length; vi.mocked(formatConversationTimestamp).mockClear(); return count }

beforeEach(() => { vi.clearAllMocks() })
afterEach(async () => { cleanup(); vi.unstubAllEnvs(); vi.useRealTimers(); await act(async () => { await i18n.changeLanguage('en') }) })

it('draws no row again when the transcript reads as before, and only the row that was picked or changed', () => {
  const view = render(show(frame))
  expect(drawn()).toBe(3)
  view.rerender(show(frame, none, readTranscript(facts).rows))
  expect(drawn()).toBe(0)
  const edited = facts.messages.map(item => item.id === 'ask' ? { ...item, content: 'Write a longer summary' } : item)
  view.rerender(show(frame, none, readTranscript({ ...facts, messages: edited }).rows))
  expect(drawn()).toBe(1)
  expect(screen.getByText('Write a longer summary')).toBeVisible()
  view.rerender(show(frame))
  expect(drawn()).toBe(1)
  view.rerender(show(frame, new Set(['later'])))
  expect(drawn()).toBe(1)
  expect(screen.getAllByRole('checkbox').map(box => (box as HTMLInputElement).checked)).toEqual([false, false, true])
})

it('uses the command it was given last, and drops one the viewer may no longer give', async () => {
  const first = vi.fn(async () => {}), second = vi.fn(async () => {})
  const picked = vi.fn()
  const view = render(show({ ...frame, onRetry: first }))
  view.rerender(show({ ...frame, onRetry: second, onPick: picked }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry turn' })) })
  expect([first.mock.calls, second.mock.calls]).toEqual([[], [['run-a']]])
  fireEvent.click(screen.getAllByRole('checkbox')[2]!)
  expect(picked).toHaveBeenCalledWith('later', true)
  view.rerender(show({ ...frame, onRetry: undefined, canPick: false }))
  expect(screen.queryByRole('button', { name: 'Retry turn' })).toBeNull()
  expect(screen.queryByRole('checkbox')).toBeNull()
})

it('rewrites its dates for a new day, another zone and another language, though no row changed', async () => {
  vi.stubEnv('TZ', 'UTC')
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-25T09:30:00Z') })
  const at = (clock: string) => show({ ...frame, clock })
  const time = () => screen.getByText('Something else').closest('[data-message-id]')!.querySelector('time')!.textContent
  const view = render(at('2026-11-25 UTC'))
  expect(time()).toBe('9:00 AM')
  vi.setSystemTime(new Date('2026-11-26T09:30:00Z'))
  view.rerender(at('2026-11-26 UTC'))
  expect(time()).toBe('yesterday · 9:00 AM')
  vi.stubEnv('TZ', 'Asia/Shanghai')
  view.rerender(at('2026-11-26 Asia/Shanghai'))
  expect(time()).toBe('yesterday · 5:00 PM')
  await act(async () => { await i18n.changeLanguage('zh-CN') })
  expect(time()).toBe('昨天 · 17:00')
  expect(screen.getByRole('button', { name: '重试回合' })).toBeVisible()
})
