import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileStorageUsage, StoredFile } from '@rainver/protocol'
import { fileStorageApi } from '../../../api/fileStorage'
import * as operations from '../../../api/operations'
import { ApiRequestError } from '../../../api/transport'
import { setLocale } from '../../../i18n'
import StoragePage from '../StoragePage'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: null, preferredSpaceId: 'home', spaces: [{ id: 'home', name: 'Home', type: 'personal' }, { id: 'lab', name: 'Lab', type: 'team' }] }),
}))
vi.mock('../../../api/fileStorage', async original => ({
  ...await original<typeof import('../../../api/fileStorage')>(),
  fileStorageApi: { usage: vi.fn(), remove: vi.fn(), restore: vi.fn(), purge: vi.fn(), empty: vi.fn() },
}))

const MB = 1024 ** 2
const place = (kind: 'source_item' | 'project_document', label: string | null, more: object = {}) =>
  ({ kind, label, open_path: label && `/open/${label}`, can_remove: true, ...more })
const file = (id: string, more: Partial<StoredFile> = {}): StoredFile => ({
  file_id: id, space_id: 'lab', space_name: 'Lab', title: `${id}.pdf`, charged_bytes: 2 * MB, version_count: 1, media_type: 'application/pdf',
  uses: [place('source_item', id)], trashed_at: null, purge_after: null, can_restore: false, can_purge: false, ...more,
})
const gone = (id: string, more: Partial<StoredFile> = {}) =>
  file(id, { uses: [], trashed_at: '2026-07-01T00:00:00Z', purge_after: '2026-07-31T00:00:00Z', can_restore: true, can_purge: true, ...more })
const usage = (files: StoredFile[], more: Partial<FileStorageUsage> = {}): FileStorageUsage => ({
  quota_bytes: 100 * MB, used_bytes: 40 * MB, older_versions_bytes: 5 * MB, recycle_bin_bytes: 10 * MB, reserved_bytes: 0, unfinished_uploads: 0,
  recycle_bin_space_ids: ['home', 'lab'], files, next_cursor: null, ...more,
})
const answers = (files: FileStorageUsage, bin: FileStorageUsage = usage([])) =>
  vi.mocked(fileStorageApi.usage).mockImplementation(async ({ view }) => view === 'files' ? files : bin)
const page = () => render(<MemoryRouter><StoragePage /></MemoryRouter>)
const user = userEvent.setup({ delay: null })

beforeEach(() => {
  setLocale('en')
  vi.clearAllMocks()
})

describe('StoragePage', () => {
  it('says what takes the space, and where each file is', async () => {
    answers(usage([file('thesis', { version_count: 3, uses: [place('project_document', 'Thesis'), place('source_item', null, { can_remove: false })] })], { reserved_bytes: MB, unfinished_uploads: 2 }))
    page()
    const meter = await screen.findByRole('meter')
    expect(meter).toHaveAttribute('aria-valuetext', '41 MB of 100 MB used')
    expect(screen.getByText('Older versions').nextSibling).toHaveTextContent('5 MB')
    expect(screen.getByText('2 unfinished uploads').nextSibling).toHaveTextContent('1 MB')
    // What neither an older version nor the recycle bin holds.
    expect(screen.getByText('Files', { selector: 'dt' }).nextSibling).toHaveTextContent('25 MB')
    expect(screen.getByText('2 MB · 3 versions · Lab')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Project document · Thesis' })).toHaveAttribute('href', '/spaces/lab/open/Thesis')
    expect(screen.getByText('Reading · a place you cannot see')).toBeInTheDocument()
  })

  it('names what a deletion takes and what stays before it happens', async () => {
    const paper = file('paper', { uses: [place('project_document', 'Paper'), place('source_item', 'Shared list', { can_remove: false })] })
    answers(usage([paper]))
    vi.mocked(fileStorageApi.remove).mockResolvedValue({ file_id: 'paper', trashed: false, purge_after: null, kept: [{ kind: 'source_item', label: 'Shared list' }] })
    page()
    await user.click(await screen.findByRole('button', { name: 'Delete paper.pdf' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Project document · Paper')).toBeInTheDocument()
    expect(within(dialog).getByText('Reading · Shared list')).toBeInTheDocument()
    expect(fileStorageApi.remove).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Taken away. Still shown in: Reading · Shared list'))
    expect(fileStorageApi.remove).toHaveBeenCalledWith('lab', 'paper', expect.any(String))
    expect(fileStorageApi.usage).toHaveBeenCalledTimes(2)
  })

  it('offers nothing for a file the person cannot change, and shows no title it was not given', async () => {
    answers(usage([
      file('a', { title: null, uses: [place('source_item', null, { can_remove: false })] }),
      file('b', { title: null, space_name: null, space_id: 'left', uses: [] }),
    ]))
    page()
    expect(await screen.findAllByText('A file you can no longer open')).toHaveLength(2)
    expect(screen.getByText('Someone else manages this file.')).toBeInTheDocument()
    expect(screen.getByText('2 MB · A Space you are no longer in')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull()
  })

  it('restores from the recycle bin, and says when something newer is in the way', async () => {
    answers(usage([]), usage([gone('old')]))
    vi.mocked(fileStorageApi.restore).mockRejectedValueOnce(new ApiRequestError('no', 409, 'file_restore_conflict'))
    page()
    expect(await screen.findByText('No files yet')).toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'Recycle bin' }))
    const restore = await screen.findByRole('button', { name: 'Restore old.pdf' })
    expect(screen.getByText(/Removed for good on/)).toBeInTheDocument()
    await user.click(restore)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Something newer is in its place, so it cannot come back.'))
    await waitFor(() => expect(restore).toBeEnabled())
    await user.click(restore)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('“old.pdf” is back'))
    expect(fileStorageApi.restore).toHaveBeenLastCalledWith('lab', 'old', expect.any(String))
  })

  it('deletes for good only after a second word, one file or all of them in every Space', async () => {
    answers(usage([]), usage([gone('one'), gone('theirs', { can_restore: false, can_purge: false, title: null })]))
    vi.mocked(fileStorageApi.empty).mockResolvedValue({ purged: 3 })
    page()
    await user.click(await screen.findByRole('tab', { name: 'Recycle bin' }))
    await user.click(await screen.findByRole('button', { name: 'Delete one.pdf for good' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    expect(fileStorageApi.purge).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Delete one.pdf for good' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete for good' }))
    await waitFor(() => expect(fileStorageApi.purge).toHaveBeenCalledWith('lab', 'one', expect.any(String)))
    const empty = screen.getByRole('button', { name: 'Empty recycle bin' })
    await waitFor(() => expect(empty).toBeEnabled())
    await user.click(empty)
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Empty recycle bin' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('3 files deleted for good'))
    expect(fileStorageApi.empty).toHaveBeenCalledWith(['home', 'lab'])
  })

  it('offers to empty the recycle bin while there may be something to purge further down', async () => {
    const theirs = gone('theirs', { can_restore: false, can_purge: false, title: null })
    vi.mocked(fileStorageApi.usage).mockImplementation(async ({ view, cursor }) =>
      view === 'files' ? usage([]) : cursor ? usage([gone('theirs too', { can_restore: false, can_purge: false })]) : usage([theirs], { next_cursor: 'next' }))
    page()
    await user.click(await screen.findByRole('tab', { name: 'Recycle bin' }))
    expect(await screen.findByRole('button', { name: 'Empty recycle bin' })).toBeEnabled()
    // Now everything is on screen, and nothing of it is theirs to purge.
    await user.click(screen.getByRole('button', { name: 'Show more' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Empty recycle bin' })).toBeNull())
  })

  it('does not offer to empty the recycle bin when all of it is in Spaces the person left', async () => {
    const left = gone('left', { title: null, space_name: null, space_id: 'left', can_restore: false, can_purge: false })
    answers(usage([]), usage([left], { recycle_bin_space_ids: [], next_cursor: 'next' }))
    page()
    await user.click(await screen.findByRole('tab', { name: 'Recycle bin' }))
    expect(await screen.findByText('You are no longer in its Space, so you cannot change it here.')).toBeInTheDocument()
    expect(within(screen.getByRole('tabpanel')).getAllByRole('button').map(button => button.textContent)).toEqual(['Show more'])
    expect(screen.queryByRole('button', { name: 'Empty recycle bin' })).toBeNull()
  })

  it('says how many files went before emptying the recycle bin failed', async () => {
    answers(usage([]), usage([gone('one')]))
    const commands = vi.spyOn(operations, 'commandReceipt').mockResolvedValueOnce({ purged: 50, more: true }).mockResolvedValueOnce({ purged: 2, more: false })
      .mockRejectedValue(new Error('No connection'))
    const { fileStorageApi: real } = await vi.importActual<typeof import('../../../api/fileStorage')>('../../../api/fileStorage')
    vi.mocked(fileStorageApi.empty).mockImplementation(real.empty)
    page()
    await user.click(await screen.findByRole('tab', { name: 'Recycle bin' }))
    for (const said of ['52 files deleted for good, then it stopped: No connection', 'No connection']) {
      const empty = await screen.findByRole('button', { name: 'Empty recycle bin' })
      await waitFor(() => expect(empty).toBeEnabled())
      await user.click(empty)
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Empty recycle bin' }))
      await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith(said))
    }
    expect(commands.mock.calls.map((call) => call[3]?.spaceId)).toEqual(['home', 'home', 'lab', 'home'])
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('goes on where the list ended, and keeps that length when it reads again', async () => {
    vi.mocked(fileStorageApi.usage).mockImplementation(async ({ cursor }) => cursor ? usage([file('b')]) : usage([file('a')], { next_cursor: 'next' }))
    page()
    await user.click(await screen.findByRole('button', { name: 'Show more' }))
    expect(await screen.findByText('b.pdf')).toBeInTheDocument()
    expect(screen.getByText('a.pdf')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Delete a.pdf' }))
    vi.mocked(fileStorageApi.remove).mockResolvedValue({ file_id: 'a', trashed: true, purge_after: '2026-07-31T00:00:00Z', kept: [] })
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(screen.getByText('b.pdf')).toBeInTheDocument()
  })

  it('says that the person is over their limit, and offers another try after a failure', async () => {
    vi.mocked(fileStorageApi.usage).mockRejectedValueOnce(new Error('down'))
    page()
    const retry = await screen.findByRole('button', { name: 'Try again' })
    answers(usage([], { quota_bytes: 10 * MB }))
    await user.click(retry)
    expect(await screen.findByText(/You are over your limit/)).toBeInTheDocument()
    expect(screen.queryByText('Your files could not be loaded.')).toBeNull()
  })
})
