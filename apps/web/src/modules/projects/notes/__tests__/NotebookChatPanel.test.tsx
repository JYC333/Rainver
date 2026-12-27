import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { scopedUserStorageKey } from '../../../../lib/sessionResidue'

vi.mock('../../../conversation/ConversationInputComposer', { spy: true })
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../../../contexts/AuthContext', () => ({ useAuth: () => ({ currentUser: { id: 'user-1' } }), useCurrentUserId: () => 'user-1' }))

const mocked = vi.hoisted(() => ({ messages: vi.fn(), rollback: vi.fn() }))
vi.mock('../../../../api/client', () => ({
  notesApi: { rollback: mocked.rollback },
  sessionsApi: { messages: mocked.messages },
  projectNotebookChatApi: { send: vi.fn() },
}))

import { NotebookChatPanel } from '../NotebookChatPanel'
import { ConversationInputPartsView } from '../../../conversation/ConversationInputComposer'

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.setItem(scopedUserStorageKey('notebook-chat-session', 'user-1', 'project-1'), 'session-1')
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo
  mocked.messages.mockResolvedValue([{
    id: 'message-1', role: 'assistant', content: 'Updated the log.',
    metadata_json: { notebook_edit: { note_id: 'note-1', version: 5, conflict: false } },
  }])
  mocked.rollback.mockResolvedValue({})
})

describe('NotebookChatPanel', () => {
  it('restores the requested notebook session ahead of the saved one', async () => {
    render(<NotebookChatPanel projectId="project-1" spaceId="space-1" initialSession="chosen"
      providers={[]} noteTitleById={new Map()} onNotebookChanged={vi.fn()} />)
    await waitFor(() => expect(mocked.messages).toHaveBeenCalledWith('chosen', {spaceId:'space-1'}))
  })

  it('shows a review notice without Undo for declined edits on reopening', async () => {
    mocked.messages.mockResolvedValueOnce([{id:'declined',role:'assistant',content:'A change',metadata_json:{notebook_review:true}}])
    render(<NotebookChatPanel projectId="project-1" providers={[]} noteTitleById={new Map()} onNotebookChanged={vi.fn()} />)
    expect(await screen.findByText(/No edit was applied/)).toBeTruthy()
    expect(screen.queryByRole('button',{name:'Undo'})).toBeNull()
  })

  it('leaves the messages as they are drawn while a question is typed, and follows a renamed note', async () => {
    const providers: never[] = [], changed = vi.fn()
    const panel = (title: string) => <NotebookChatPanel projectId="project-1" providers={providers} noteTitleById={new Map([['note-1', title]])} onNotebookChanged={changed} />
    const view = render(panel('Log'))
    await screen.findByText('Updated the log.')
    /** Each message draws its text beside what was attached to it. */
    const drawn = () => { const count = vi.mocked(ConversationInputPartsView).mock.calls.filter(([props]) => props.text !== undefined).length; vi.mocked(ConversationInputPartsView).mockClear(); return count }
    expect(drawn()).toBeGreaterThan(0)
    const editor = screen.getByRole('textbox')
    for (const value of ['W', 'Wh', 'What']) fireEvent.change(editor, { target: { value } })
    expect(editor).toHaveValue('What')
    expect(drawn()).toBe(0)
    view.rerender(panel('Field journal'))
    expect(screen.getByText(/Field journal/)).toBeVisible()
    expect(editor).toHaveValue('What')
  })

  it('undoes an edit only while the note is still at the version that edit wrote', async () => {
    render(
      <NotebookChatPanel
        projectId="project-1"
        providers={[]}
        noteTitleById={new Map([['note-1', 'Log']])}
        onNotebookChanged={vi.fn()}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(mocked.rollback).toHaveBeenCalledWith('note-1', 4, 5))
  })
})
