import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ProjectUpdatesPage from '../ProjectUpdatesPage'
import { projectsApi } from '../../../api/client'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: 'space-1', userId: 'user-1' }),
}))
vi.mock('../../../api/client', () => ({
  projectsApi: { updates: vi.fn(), postUpdate: vi.fn(), undoUpdate: vi.fn() },
}))

function page(overrides: Record<string, unknown> = {}) {
  return {
    items: [{
      id: 'event-1', event_kind: 'task.reported', occurred_at: '2026-08-27T09:00:00.000Z',
      actor: { kind: 'agent', id: 'agent-1', display_name: 'Research specialist' },
      summary: 'Repaired the depth estimate', outcome: 'progress',
      subject: { type: 'task', id: 'task-1', title: 'Run the depth repair' },
      undo: null,
      undone_by_event_id: null,
      members: null,
    }],
    next_cursor: null,
    viewer_can_write: true,
    ...overrides,
  }
}

function TaskDestination() {
  const navigate = useNavigate()
  return <button onClick={() => navigate(-1)}>Browser back</button>
}

function renderUpdates() {
  return render(
    <MemoryRouter initialEntries={[{ pathname: '/spaces/space-1/projects/project-1/updates', key: crypto.randomUUID() }]}>
      <Routes>
        <Route path="/spaces/:spaceId/projects/:projectId/tasks/:taskId" element={<TaskDestination />} />
        <Route path="/spaces/:spaceId/projects/:projectId/updates" element={<ProjectUpdatesPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(projectsApi.updates).mockResolvedValue(page() as never)
})

describe('Project updates', () => {
  it('lists what has been reported and links the Task inside the Project', async () => {
    renderUpdates()
    expect(await screen.findByText('Repaired the depth estimate')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Run the depth repair' }))
      .toHaveAttribute('href', '/spaces/space-1/projects/project-1/tasks/task-1')
  })

  it('reads the previously loaded range again on browser back from a Task', async () => {
    const recent = page({ next_cursor: 'older' })
    const older = page({ items: [{ ...recent.items[0], id: 'older-event', summary: 'Older update',
      subject: { type: 'task', id: 'older-task', title: 'Older Task' } }] })
    vi.mocked(projectsApi.updates)
      .mockResolvedValueOnce(recent as never).mockResolvedValueOnce(older as never)
      .mockResolvedValueOnce(page({ next_cursor: 'fresh-cursor' }) as never).mockResolvedValueOnce(older as never)
    renderUpdates()
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    fireEvent.click(await screen.findByRole('link', { name: 'Older Task' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Browser back' }))
    expect(await screen.findByText('Older update')).toBeVisible()
    expect(screen.getByText('Repaired the depth estimate')).toBeVisible()
    expect(projectsApi.updates).toHaveBeenLastCalledWith('project-1', { cursor: 'fresh-cursor' })
  })

  it('says why a page is empty while there are older ones, and lists what those hold', async () => {
    vi.mocked(projectsApi.updates).mockResolvedValueOnce(page({ items: [], next_cursor: 'older' }) as never).mockResolvedValueOnce(page() as never)
    renderUpdates()
    expect(await screen.findByRole('status')).toHaveTextContent('None of the most recent updates can be shown to you')
    expect(screen.queryByText('Nothing reported yet')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('Repaired the depth estimate')).toBeVisible()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('shows an informational PhD match with a link to the batch', async () => {
    const target = '/projects/project-1/plugins/phd_application/opportunities?batch=batch-1'
    const fixture = page()
    vi.mocked(projectsApi.updates).mockResolvedValue(page({items: [{
      ...fixture.items[0], event_kind: 'opportunity.matched', summary: 'New PhD opportunities (1)',
      outcome: null, subject: {type: 'activity', id: 'notice-1', title: ''}, target_path: target,
    }]}) as never)
    renderUpdates()
    const update = await screen.findByTestId('update-event-1')
    expect(within(update).getByText('New PhD opportunities (1)')).toBeInTheDocument()
    expect(within(update).getByRole('link', {name: 'View opportunities'})).toHaveAttribute('href', `/spaces/space-1${target}`)
    expect(within(update).queryByRole('button')).not.toBeInTheDocument()
  })

  it('expands one turn\'s decomposition and undoes a single member of it', async () => {
    // ADR 0017 §4: the Agent created these without asking, so this is where a
    // person sees what it did and puts one back. The fold keeps it one thing
    // that happened while each member stays individually reversible.
    vi.mocked(projectsApi.updates).mockResolvedValue(page({
      items: [{
        id: 'fold-1', event_kind: 'thread.created', occurred_at: '2026-08-27T09:00:00.000Z',
        actor: { kind: 'agent', id: 'agent-1', display_name: 'Assistant' },
        summary: 'Opened 3 questions', outcome: null, subject: null,
        undo: null, undone_by_event_id: null,
        members: [1, 2, 3].map(n => ({
          id: `member-${n}`, event_kind: 'thread.created', occurred_at: '2026-08-27T09:00:00.000Z',
          actor: { kind: 'agent', id: 'agent-1', display_name: 'Assistant' },
          summary: `Question opened`, outcome: null,
          subject: { type: 'inquiry_thread', id: `thread-${n}`, title: `Axis ${n}` },
          undo: { action: 'archive_thread', target_id: `thread-${n}` },
          undone_by_event_id: null,
        })),
      }],
    }) as never)
    let finishUndo!: () => void
    vi.mocked(projectsApi.undoUpdate).mockImplementationOnce(() => new Promise(resolve => {
      finishUndo = () => resolve({ undone_event_id: 'member-2', action: 'archive_thread' } as never)
    }))
    renderUpdates()

    // The fold itself offers no undo: "undo all of it" is a different
    // decision from "that one was wrong".
    const fold = await screen.findByTestId('update-fold-1')
    expect(within(fold).queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('update-member-2')).not.toBeInTheDocument()

    fireEvent.click(screen.getByText('Opened 3 questions'))
    const member = await screen.findByTestId('update-member-2')
    fireEvent.click(within(member).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(projectsApi.undoUpdate).toHaveBeenCalledWith('project-1', 'member-2'))
    const anotherUndo = within(screen.getByTestId('update-member-1')).getByRole('button', { name: 'Undo' })
    expect(anotherUndo).toBeDisabled()
    fireEvent.click(anotherUndo)
    expect(projectsApi.undoUpdate).toHaveBeenCalledTimes(1)
    await act(async () => finishUndo())
    // Reloaded rather than patched: the reversal is its own update.
    await waitFor(() => expect(projectsApi.updates).toHaveBeenCalledTimes(2))
  })

  it('shows an already-undone update as undone and offers no second undo', async () => {
    vi.mocked(projectsApi.updates).mockResolvedValue(page({
      items: [{
        id: 'event-9', event_kind: 'thread.created', occurred_at: '2026-08-27T09:00:00.000Z',
        actor: { kind: 'agent', id: 'agent-1', display_name: 'Assistant' },
        summary: 'Question opened', outcome: null,
        subject: { type: 'inquiry_thread', id: 'thread-9', title: 'A question' },
        undo: null, undone_by_event_id: 'event-10', members: null,
      }],
    }) as never)
    renderUpdates()

    const row = await screen.findByTestId('update-event-9')
    expect(within(row).getByText(/undone/)).toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  it('discards a history page that arrives after a post reloads the feed', async () => {
    let finishHistory!: (value: ReturnType<typeof page>) => void
    const original = page({ next_cursor: 'older' })
    vi.mocked(projectsApi.updates)
      .mockResolvedValueOnce(original as never)
      .mockImplementationOnce(() => new Promise(resolve => { finishHistory = value => resolve(value as never) }))
      .mockResolvedValueOnce(page({ items: [{ ...original.items[0]!, summary: 'Fresh project update' }] }) as never)
    vi.mocked(projectsApi.postUpdate).mockResolvedValue({ id: 'event-2' } as never)
    renderUpdates()
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Fresh project update' } })
    fireEvent.click(screen.getByRole('button', { name: 'Post update' }))
    expect(await screen.findByText('Fresh project update')).toBeVisible()
    await act(async () => finishHistory(page({
      next_cursor: 'stale-cursor',
      items: [{ ...original.items[0]!, id: 'old-event', summary: 'Stale history' }],
    })))
    expect(screen.queryByText('Stale history')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
  })

  it('does not report a post error after leaving the Project', async () => {
    const { toast } = await import('sonner')
    let rejectPost!: (error: Error) => void
    vi.mocked(projectsApi.postUpdate).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPost = reject }))
    const mountedPage = renderUpdates()
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Pending update' } })
    fireEvent.click(screen.getByRole('button', { name: 'Post update' }))
    mountedPage.unmount()
    await act(async () => rejectPost(new Error('old update failed')))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('retries a failed history request with the same cursor', async () => {
    vi.mocked(projectsApi.updates)
      .mockResolvedValueOnce(page({ next_cursor: 'older' }) as never)
      .mockRejectedValueOnce(new Error('temporarily unavailable'))
      .mockResolvedValueOnce(page({ items: [], next_cursor: null }) as never)
    renderUpdates()
    const more = await screen.findByRole('button', { name: 'Load more' })
    await act(async () => { fireEvent.click(more) })
    const { toast } = await import('sonner')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('temporarily unavailable'))
    expect(screen.getByText('Repaired the depth estimate')).toBeVisible()
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument())
    expect(vi.mocked(projectsApi.updates).mock.calls.slice(1)).toEqual([
      ['project-1', { cursor: 'older' }], ['project-1', { cursor: 'older' }],
    ])
  })

  it('keeps new draft text typed while a post is pending', async () => {
    let finishPost!: () => void
    vi.mocked(projectsApi.postUpdate).mockImplementationOnce(() =>
      new Promise(resolve => { finishPost = () => resolve({ id: 'event-2' } as never) }))
    renderUpdates()
    const composer = await screen.findByRole('textbox')
    fireEvent.change(composer, { target: { value: 'First update' } })
    fireEvent.click(screen.getByRole('button', { name: 'Post update' }))
    fireEvent.change(composer, { target: { value: 'Next draft' } })
    await act(async () => finishPost())
    expect(composer).toHaveValue('Next draft')
    expect(projectsApi.postUpdate).toHaveBeenCalledWith('project-1', { summary: 'First update' })
  })

  it('posts an update and reloads, so the list and the record cannot drift', async () => {
    vi.mocked(projectsApi.postUpdate).mockResolvedValue({ id: 'event-2' } as never)
    renderUpdates()
    await screen.findByText('Repaired the depth estimate')

    fireEvent.change(screen.getByPlaceholderText('Where does this Project stand?'), {
      target: { value: 'On track for the review' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Post update' }))

    await waitFor(() => expect(projectsApi.postUpdate)
      .toHaveBeenCalledWith('project-1', { summary: 'On track for the review' }))
    await waitFor(() => expect(projectsApi.updates).toHaveBeenCalledTimes(2))
  })

  it('carries the cursor forward and appends the next page', async () => {
    vi.mocked(projectsApi.updates)
      .mockResolvedValueOnce(page({ next_cursor: '2026-08-27T09:00:00.000Z|event-1' }) as never)
      .mockResolvedValueOnce(page({
        items: [{
          id: 'event-0', event_kind: 'project.reported', occurred_at: '2026-08-26T09:00:00.000Z',
          actor: { kind: 'user', id: 'user-1', display_name: 'Test User' },
          summary: 'Kicked the Project off', outcome: null, task: null,
        }],
        next_cursor: null,
      }) as never)
    renderUpdates()
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))

    await waitFor(() => expect(projectsApi.updates)
      .toHaveBeenLastCalledWith('project-1', { cursor: '2026-08-27T09:00:00.000Z|event-1' }))
    expect(await screen.findByText('Kicked the Project off')).toBeInTheDocument()
    // Appended, not replaced.
    expect(screen.getByText('Repaired the depth estimate')).toBeInTheDocument()
  })

  it('offers no composer to someone who may only read', async () => {
    // Reading the account and adding to it are different permissions; a box
    // that always 403s on submit is worse than no box.
    vi.mocked(projectsApi.updates).mockResolvedValue(page({ viewer_can_write: false }) as never)
    renderUpdates()
    await screen.findByText('Repaired the depth estimate')
    expect(screen.queryByPlaceholderText('Where does this Project stand?')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Post update' })).not.toBeInTheDocument()
  })

  it('offers a reader no Undo either, except on their own memory', async () => {
    vi.mocked(projectsApi.updates).mockResolvedValue(page({
      viewer_can_write: false,
      items: [
        {
          id: 'event-thread', event_kind: 'thread.created', occurred_at: '2026-08-27T09:00:00.000Z',
          actor: { kind: 'agent', id: 'agent-1', display_name: 'Research specialist' },
          summary: 'Question opened', outcome: null,
          subject: { type: 'inquiry_thread', id: 'thread-1', title: 'How deep is it?' },
          // Undoing this is a Project write, and a reader would only get a 403.
          undo: { action: 'archive_thread', target_id: 'thread-1' },
          undone_by_event_id: null, members: null,
        },
        {
          id: 'event-memory', event_kind: 'memory.remembered', occurred_at: '2026-08-27T09:01:00.000Z',
          actor: { kind: 'agent', id: 'agent-1', display_name: 'Research specialist' },
          summary: 'Remembered something', outcome: null,
          subject: { type: 'memory_entry', id: 'memory-1', title: 'Prefers mornings' },
          // Archiving your own memory is not a Project write, and the read
          // model shows a viewer only their own memory rows.
          undo: { action: 'archive_memory', target_id: 'memory-1' },
          undone_by_event_id: null, members: null,
        },
      ],
    }) as never)
    renderUpdates()

    await screen.findByText('Question opened')
    expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(1)
    expect(screen.getByText('Remembered something')).toBeInTheDocument()
  })

  it('shows what a persona replaced, and lets a reader put it back', async () => {
    // An Agent must always have some persona, so the reversal is one action
    // that retires the new version and restores the previous one — and
    // deciding whether to take it needs both sides in front of the person.
    vi.mocked(projectsApi.updates).mockResolvedValue(page({
      viewer_can_write: false,
      items: [
        {
          id: 'event-persona', event_kind: 'agent.persona_revised', occurred_at: '2026-09-06T09:00:00.000Z',
          actor: { kind: 'agent', id: 'agent-1', display_name: 'Research specialist' },
          summary: 'I answer at length and explore tangents', outcome: null,
          previous_summary: 'I answer briefly and ask before expanding scope',
          subject: { type: 'memory_entry', id: 'memory-1', title: 'Persona' },
          undo: { action: 'restore_memory', target_id: 'memory-1' },
          undone_by_event_id: null, members: null,
        },
      ],
    }) as never)
    renderUpdates()

    expect(await screen.findByText('I answer at length and explore tangents')).toBeInTheDocument()
    expect(screen.getByText(/was: I answer briefly and ask before expanding scope/)).toBeInTheDocument()
    // Offered to a reader: this is the owner's own memory, not a Project write.
    expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(1)
  })

  it('goes on from a page that held nothing for this reader, instead of saying there is nothing', async () => {
    vi.mocked(projectsApi.updates).mockResolvedValueOnce(page({ items: [], next_cursor: 'further-back' }) as never)
    renderUpdates()
    const more = await screen.findByRole('button', { name: 'Load more' })
    expect(screen.queryByText('Nothing reported yet')).not.toBeInTheDocument()
    fireEvent.click(more)
    expect(await screen.findByText('Repaired the depth estimate')).toBeInTheDocument()
    expect(projectsApi.updates).toHaveBeenLastCalledWith('project-1', { cursor: 'further-back' })
  })

  it('says it could not load rather than that nothing was reported', async () => {
    vi.mocked(projectsApi.updates).mockRejectedValue(new Error('boom'))
    renderUpdates()
    expect(await screen.findByText(/Could not load/)).toBeInTheDocument()
    expect(screen.queryByText('Nothing reported yet')).not.toBeInTheDocument()
  })
})
