import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runsApi } from '../../../api/client'
import i18n from '../../../i18n'
import { run, turn } from '../../agent_work/fixtures.test-support'
import { ChatTranscript, type ChatFrame, type ChatMessage } from '../ChatTranscript'

vi.mock('../../../api/client', async original => ({
  ...await original<typeof import('../../../api/client')>(),
  runsApi: { get: vi.fn(), authorizationRequests: vi.fn(async () => []) },
}))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 'space', userId: 'ann', spaces: [] }) }))

// The messages keep their objects throughout: only what the rows share changes.
const messages: ChatMessage[] = [
  { id: 'ask', role: 'user', content: 'Write it', runId: 'first', runIds: ['first', 'second'] },
  { id: 'reply', role: 'assistant', content: 'Half of it', artifactRefs: ['file'], actionPreviews: [
    { action_id: 'project.propose_definition', status: 'failed', title: 'Only for Ann', decidable_by_user_id: 'ann' } as never,
  ] },
]
const frame: ChatFrame = { spaceId: 'space', viewerUserId: 'ann', clock: '2026-12-24 UTC', runControls: true, onRetry: async () => {} }
const show = (given: ChatFrame, shown = messages) => <MemoryRouter><ChatTranscript messages={shown} unrepliedFailedTurns={[]} frame={given} /></MemoryRouter>

beforeEach(() => { vi.mocked(runsApi.get).mockImplementation(async id => run({ id, status: 'failed' })) })
afterEach(async () => { cleanup(); await act(async () => { await i18n.changeLanguage('en') }) })

it('gives every row the command, viewer and permission that hold now, though no message changed', async () => {
  const first = vi.fn(async () => {}), second = vi.fn(async () => {})
  const view = render(show({ ...frame, onRetry: first }))
  // Only the newest Run of a message can be run again.
  expect(await screen.findAllByRole('button', { name: 'Retry turn' })).toHaveLength(1)
  view.rerender(show({ ...frame, onRetry: second }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry turn' })) })
  expect([first.mock.calls, second.mock.calls]).toEqual([[], [['second']]])
  expect(screen.getByText('Only for Ann')).toBeVisible()
  view.rerender(show({ ...frame, viewerUserId: 'ben' }))
  expect(screen.queryByText('Only for Ann')).toBeNull()
  view.rerender(show({ ...frame, runControls: false }))
  expect(screen.queryByRole('button', { name: 'Retry turn' })).toBeNull()
})

it('is reworded when the language changes, though nothing it was given did', async () => {
  render(show(frame))
  expect(await screen.findByRole('button', { name: 'Retry turn' })).toBeVisible()
  const link = screen.getByRole('link').textContent
  await act(async () => { await i18n.changeLanguage('zh-CN') })
  expect(screen.getByRole('button', { name: '重试回合' })).toBeVisible()
  expect(screen.getByRole('link').textContent).not.toBe(link)
})

it('offers the decision of a blocked reply under the message that asked for it, and under the reply while that is not loaded', () => {
  const blocked: ChatMessage = { id: 'blocked', role: 'assistant', content: '', turn: turn({ run_id: 'second', state: 'blocked', blocked_on: 'authorization', parts: [] }) }
  const controls = () => screen.getAllByTestId(/^conversation-run-controls-second/).map(node => node.closest('[data-message-id]')!.getAttribute('data-message-id'))
  const view = render(show(frame, [blocked]))
  expect(controls()).toEqual(['blocked'])
  view.rerender(show(frame, [messages[0]!, blocked]))
  expect(controls()).toEqual(['ask'])
})
