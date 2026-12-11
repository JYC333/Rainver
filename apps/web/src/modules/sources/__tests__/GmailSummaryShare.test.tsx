import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { roomsApi } from '../../../api/client'
import i18n from '../../../i18n'
import { GmailSummaryShare } from '../gmail/GmailSummaryShare'

vi.mock('../../../api/client', () => ({
  ApiRequestError: class extends Error {},
  roomsApi: { list: vi.fn(), conversations: vi.fn() },
}))
vi.mock('../../../api/gmail', () => ({ gmailApi: {} }))

it('updates the untitled conversation date when the interface language changes', async () => {
  const createdAt = '2026-10-31T18:00:00Z'
  vi.mocked(roomsApi.list).mockResolvedValue({ items: [{ id: 'room', title: 'Research' }] } as never)
  vi.mocked(roomsApi.conversations).mockResolvedValue({
    items: [{ id: 'thread', title: null, status: 'active', created_at: createdAt }],
  } as never)
  const view = render(<GmailSummaryShare spaceId="space" projectId="project" messageId="message" content="Excerpt" />)
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Share excerpt' }))
    const room = screen.getByRole('button', { name: 'Choose a Room or the Project conversation' })
    await waitFor(() => expect(room).toBeEnabled())
    fireEvent.click(room)
    fireEvent.click(await screen.findByRole('option', { name: 'Research' }))
    const thread = screen.getByRole('button', { name: 'Choose a conversation' })
    await waitFor(() => expect(thread).toBeEnabled())
    fireEvent.click(thread)

    const date = (locale: string) => new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium', timeStyle: 'short',
    }).format(new Date(createdAt))
    expect(await screen.findByRole('option', { name: `Conversation from ${date('en')}` })).toBeVisible()
    await act(async () => { await i18n.changeLanguage('zh-CN') })
    expect(screen.getByRole('option', { name: `${date('zh-CN')} 的对话` })).toBeVisible()
  } finally {
    view.unmount()
    await i18n.changeLanguage('en')
  }
})
