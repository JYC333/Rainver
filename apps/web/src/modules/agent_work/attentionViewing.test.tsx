import { StrictMode } from 'react'
import { act, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { agentAttentionApi } from '../../api/client'
import { AgentAttentionProvider, useAttentionViewing, type DisplayedMessage } from './AgentAttentionProvider'
import { shownVersion, VIEW_REPORT_DELAY_MS } from './viewReports'

vi.mock('./viewReports', { spy: true })
vi.mock('../../api/client', async original => ({ ...await original<typeof import('../../api/client')>(), agentAttentionApi: {
  conversationStatuses: vi.fn(async () => ({ as_of: '2026-10-20T12:00:00Z', items: [] })), stream: vi.fn(() => new Promise(() => {})), snapshot: vi.fn(() => new Promise(() => {})),
  list: vi.fn(() => new Promise(() => {})), setReadState: vi.fn(), recordViews: vi.fn(async () => ({ read_count: 0, read_states: [] })) } }))

/** Describes its display anew on every render, as a surface being typed in does. */
function Surface({ session, bodies, ready }: { session: string; bodies: Record<string, string>; ready: boolean }) {
  useAttentionViewing('space', session, { ready, messages: Object.entries(bodies).map(([id, content]): DisplayedMessage => ({ id, content })) })
  return null
}
const view = (bodies: Record<string, string>, { session = 'one', ready = true } = {}) => <StrictMode><MemoryRouter><AgentAttentionProvider userId="user">
  <Surface session={session} bodies={bodies} ready={ready} /></AgentAttentionProvider></MemoryRouter></StrictMode>
/** The bodies fingerprinted since last asked. */
const hashed = () => { const { calls } = vi.mocked(shownVersion).mock; const bodies = calls.map(([content]) => content); vi.mocked(shownVersion).mockClear(); return bodies }
const reported = async () => {
  await act(() => vi.advanceTimersByTimeAsync(VIEW_REPORT_DELAY_MS + 50))
  const { calls } = vi.mocked(agentAttentionApi.recordViews).mock
  const sent = calls.map(([body]) => [body.session_id, body.message_ids])
  vi.mocked(agentAttentionApi.recordViews).mockClear()
  return sent
}
beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); vi.spyOn(document, 'hasFocus').mockReturnValue(true) })
afterEach(() => { vi.useRealTimers(); vi.mocked(document.hasFocus).mockRestore() })

it('fingerprints a body when it is first displayed or changes, not on every render', async () => {
  const { rerender } = render(view({ a: 'First', b: 'Second' }))
  expect(await reported()).toEqual([['one', ['a', 'b']]])
  hashed()
  for (let key = 0; key < 3; key++) rerender(view({ a: 'First', b: 'Second' }))
  expect(hashed()).toEqual([])
  expect(await reported()).toEqual([])
  rerender(view({ a: 'First', b: 'Second, longer' }))
  expect(hashed()).toEqual(['Second, longer'])
  expect(await reported()).toEqual([['one', ['b']]])
})

it('holds only the bodies displayed now, and reports none of them twice', async () => {
  const { rerender } = render(view({ a: 'First', b: 'Second' }))
  await reported()
  rerender(view({ b: 'Second' }))
  hashed()
  // `a` was let go with the page it was on: it is read anew, and is still the view already reported.
  rerender(view({ a: 'First', b: 'Second' }))
  expect(hashed()).toEqual(['First'])
  expect(await reported()).toEqual([])
  rerender(view({ a: 'First', b: 'Second' }, { ready: false }))
  rerender(view({ a: 'First', b: 'Second' }))
  expect(hashed()).toEqual(['First', 'Second'])
  expect(await reported()).toEqual([])
})

it('starts anew in another conversation and carries nothing over', async () => {
  const { rerender } = render(view({ a: 'First' }))
  await reported()
  hashed()
  rerender(view({ a: 'First' }, { session: 'two' }))
  expect(hashed()).toEqual(['First'])
  expect(await reported()).toEqual([['two', ['a']]])
})
