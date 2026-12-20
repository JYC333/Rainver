import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { personalAssistantApi } from '../../api/personalAssistant'
import { clearConversationDraft, readConversationDraft } from '../conversation/conversationDraft'
import AssistantThreads from './AssistantThreads'

vi.mock('../../contexts/SpaceContext', () => ({
  useSpace: () => ({ userId: 'owner', personalSpaceId: 'personal', spaces: [] }),
}))

const host = document.createElement('div')
const destination = 'personal:owner:main'

afterEach(() => {
  cleanup()
  host.remove()
  localStorage.removeItem('rainver:private-thread:owner')
  clearConversationDraft(destination)
  vi.restoreAllMocks()
})

it.each(['accepted', 'lost'])('keeps a main send across creation while the directory is pending (receipt %s)', async outcome => {
  const primary = { session_id: 'primary', created_at: 'today', primary: true }
  const chat = { session_id: 'new', created_at: 'today' }
  let refresh!: () => void
  vi.spyOn(personalAssistantApi, 'threads').mockResolvedValueOnce({ primary, items: [] })
    .mockImplementationOnce(() => new Promise(resolve => {
      refresh = () => resolve({ primary, items: outcome === 'accepted' ? [chat] : [] })
    }))
  vi.spyOn(personalAssistantApi, 'createThread').mockResolvedValue(chat)
  const conversation = vi.spyOn(personalAssistantApi, 'conversation')
    .mockResolvedValue({ messages: [], busy: false, failed: false, has_older: false })
  let settle!: () => void
  const send = vi.spyOn(personalAssistantApi, 'send').mockImplementationOnce(() => new Promise((resolve, reject) => {
    settle = () => outcome === 'accepted' ? resolve({ run_id: 'run' }) : reject(new Error('Lost receipt'))
  })).mockResolvedValue({ run_id: 'run' })
  document.body.appendChild(host)
  render(<MemoryRouter><AssistantThreads host={host} open desktop close={vi.fn()} markSeen={vi.fn()}
    launcher={{ current: null }} /></MemoryRouter>)
  const editor = await screen.findByPlaceholderText('Write a message')
  fireEvent.change(editor, { target: { value: 'Send once' } })
  fireEvent.keyDown(editor, { key: 'Enter' })
  expect(send).toHaveBeenCalledTimes(1)
  expect(editor).toBeDisabled()
  expect(readConversationDraft(destination)?.text).toBe('Send once')
  fireEvent.click(screen.getByText('New chat'))
  await waitFor(() => expect(conversation.mock.calls.at(-1)?.[3]).toBe(chat.session_id))
  expect(screen.getByPlaceholderText('Write a message')).toHaveValue('')
  await act(async () => refresh())
  if (outcome === 'lost') expect(screen.queryByPlaceholderText('Write a message')).toBeNull()
  await act(async () => settle())
  fireEvent.click(screen.getByLabelText('Choose private conversation'))
  await act(async () => { fireEvent.click(screen.getByRole('option', { name: 'Main conversation' })) })
  const restored = screen.getByPlaceholderText('Write a message')
  if (outcome === 'accepted') {
    expect(restored).toHaveValue('')
    expect(readConversationDraft(destination)).toBeNull()
    expect(send).toHaveBeenCalledTimes(1)
  } else {
    expect(restored).toHaveValue('Send once')
    expect(conversation.mock.calls.at(-1)?.[2]).toBe(send.mock.calls[0]![1])
    fireEvent.keyDown(restored, { key: 'Enter' })
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0])
    await waitFor(() => expect(restored).toHaveValue(''))
  }
})
