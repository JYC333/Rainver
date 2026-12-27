import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InformationLibraryEntrySummary, InformationLibraryList } from '@rainver/protocol'
import { LibraryPanel } from '../LibraryPanel'
import { informationCenterApi } from '../../../api/informationCenter'

const people = vi.hoisted(() => ({ spaces: [] as { id: string; name: string; type: string }[] }))
vi.mock('../ReaderSearchResults', () => ({ ReaderSearchResults: () => null }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ spaces: people.spaces }) }))
vi.mock('../../../api/informationCenter', () => ({
  informationCenterApi: {
    library: vi.fn(), librarySearch: vi.fn(), libraryEntry: vi.fn(), libraryRemove: vi.fn(), libraryBlock: vi.fn(), libraryUnblock: vi.fn(),
    libraryBackfillPreview: vi.fn(), libraryBackfill: vi.fn(), libraryExport: vi.fn(),
  },
}))

const entry: InformationLibraryEntrySummary = {
  id: 'e1', space_id: 'personal', space_name: 'Mine', space_kind: 'personal', title: 'CFP 2027', url: 'https://paper.test/cfp', status: 'retained',
  basis: 'follow', published_at: null, first_retained_at: '2026-12-17T08:00:00Z', last_collected_at: '2026-12-18T08:00:00Z',
  recollected_at: '2026-12-18T08:00:00Z', version_count: 2, byte_size: 120, excerpt: 'Deadline: 15 March 2027.', read_status: 'unread', favorite: false,
  origins: [{ source_item_id: 'i1', basis: 'follow', goal_id: 'g1', project_id: 'p1', project_name: 'Applications', source_name: 'Conference feed', source_url: null, first_collected_at: '2026-12-17T08:00:00Z', last_collected_at: '2026-12-18T08:00:00Z' }],
  same_text_entry_ids: ['e2'], scope_partial: false,
}
const list: InformationLibraryList = { entries: [entry], next_cursor: null, usage: { entries: 1, versions: 2, text_bytes: 4096, stored_bytes: 1024 } }

describe('LibraryPanel', () => {
  beforeEach(() => {
    vi.mocked(informationCenterApi.library).mockReset().mockResolvedValue(list)
    vi.mocked(informationCenterApi.librarySearch).mockReset().mockResolvedValue({ next_cursor: null, results: [{
      key: 'item:team:i9', title: 'Grant call', url: null, published_at: null, first_seen_at: '2026-12-01T00:00:00Z', last_seen_at: '2026-12-02T00:00:00Z',
      retained: [], live: [{ space_id: 'team', space_name: 'Lab', project: { id: 'p1', name: 'Proposal' }, source_item_id: 'i9', item_type: 'file', full_access: true, reader_path: '/spaces/team/library/items/i9', collected_at: '2026-12-02T00:00:00Z', freshness: 'live', trust: 'original_permission' }],
      freshness: 'live', trust: 'original_permission', read_status: 'unread', progress: 0, favorite: true,
    }] })
    vi.mocked(informationCenterApi.libraryRemove).mockReset().mockResolvedValue({ removed: 1 })
    vi.mocked(informationCenterApi.libraryEntry).mockReset()
  })

  it('shows provenance, versions, capacity and the re-collection hint, and removes only after confirmation', async () => {
    const user = userEvent.setup({ delay: null })
    render(<MemoryRouter><LibraryPanel /></MemoryRouter>)
    expect(await screen.findByText('CFP 2027')).toBeInTheDocument()
    expect(screen.getByText('Project · Applications')).toBeInTheDocument()
    expect(screen.getByText('2 versions')).toBeInTheDocument()
    expect(screen.getByText('Same text at 2 addresses')).toBeInTheDocument()
    expect(screen.getByText('Collected again after you removed it')).toBeInTheDocument()
    expect(screen.getByText('1 kept · 2 versions · 4.0 KB of text, 1.0 KB stored')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Remove' }))
    expect(informationCenterApi.libraryRemove).not.toHaveBeenCalled()
    expect(screen.getByText(/Only your own copy, its versions and where it came from are deleted/)).toBeInTheDocument()
    // The merged result is removed whole, and the confirmation says so.
    expect(screen.getByText(/removing it removes all 2 copies/)).toBeInTheDocument()
    vi.mocked(informationCenterApi.libraryRemove).mockResolvedValue({ removed: 2 })
    await user.click(screen.getByRole('button', { name: 'Remove my copy' }))
    await waitFor(() => expect(informationCenterApi.libraryRemove).toHaveBeenCalledWith(['e1', 'e2']))
    // The count is what the server actually removed; the list is reloaded.
    expect(await screen.findByText('Removed 2 kept copies.')).toBeInTheDocument()
    expect(informationCenterApi.library).toHaveBeenCalledTimes(2)
  })

  it('lists and searches the Space the page is narrowed to, and its own Space filter changes the page', async () => {
    const user = userEvent.setup({ delay: null })
    const onSpaceChange = vi.fn()
    const spaceOptions = [{ value: '', label: 'Any Space' }, { value: 'team', label: 'Lab' }]
    const panel = (spaceId: string) => <MemoryRouter><LibraryPanel spaceId={spaceId} spaceOptions={spaceOptions} onSpaceChange={onSpaceChange} /></MemoryRouter>
    const { rerender } = render(panel(''))
    await screen.findByText('CFP 2027')
    await user.click(screen.getByRole('button', { name: 'Space' }))
    await user.click(screen.getByRole('option', { name: 'Lab' }))
    expect(onSpaceChange).toHaveBeenCalledWith('team')
    rerender(panel('team'))
    await waitFor(() => expect(informationCenterApi.library).toHaveBeenLastCalledWith(expect.objectContaining({ space_id: 'team' })))
    await user.type(screen.getByRole('textbox'), 'grant{Enter}')
    await waitFor(() => expect(informationCenterApi.librarySearch).toHaveBeenLastCalledWith({ q: 'grant', space_id: 'team' }))
  })

  it('confirms "Never keep" for the whole merged result and reports a changed scope', async () => {
    const user = userEvent.setup({ delay: null })
    const { ApiRequestError } = await import('../../../api/transport')
    vi.mocked(informationCenterApi.libraryBlock).mockReset().mockRejectedValue(Object.assign(Object.create(ApiRequestError.prototype), { code: 'information_library_scope_changed', message: 'x' }))
    render(<MemoryRouter><LibraryPanel /></MemoryRouter>)
    await screen.findByText('CFP 2027')
    await user.click(screen.getByRole('button', { name: 'Never keep' }))
    expect(informationCenterApi.libraryBlock).not.toHaveBeenCalled()
    expect(screen.getByText(/at all 2 addresses with this text are deleted/)).toBeInTheDocument()
    await user.click(screen.getAllByRole('button', { name: 'Never keep' }).at(-1)!)
    await waitFor(() => expect(informationCenterApi.libraryBlock).toHaveBeenCalledWith('e1', ['e1', 'e2']))
    expect(await screen.findByText('This result changed since you confirmed. Review it again.')).toBeInTheDocument()
  })

  it('reconfirms a stale scope with the current whole result instead of retrying the old one', async () => {
    const user = userEvent.setup({ delay: null })
    const { ApiRequestError } = await import('../../../api/transport')
    const stale = new ApiRequestError('x', 409, 'operation_conflict', { error: { metadata: { code: 'information_library_scope_changed', scope_entry_ids: ['e1', 'e2', 'e4'] } } })
    vi.mocked(informationCenterApi.libraryRemove).mockReset().mockRejectedValueOnce(stale).mockResolvedValueOnce({ removed: 3 })
    render(<MemoryRouter><LibraryPanel /></MemoryRouter>)
    await screen.findByText('CFP 2027')
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    await user.click(screen.getByRole('button', { name: 'Remove my copy' }))
    expect(await screen.findByText(/This result changed: it now covers 3 addresses/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Remove my copy' }))
    await waitFor(() => expect(informationCenterApi.libraryRemove).toHaveBeenLastCalledWith(['e1', 'e2', 'e4']))
    expect(await screen.findByText('Removed 3 kept copies.')).toBeInTheDocument()
  })

  it('moves past a backfill window with nothing to add, applies the previewed window and offers to continue', async () => {
    const user = userEvent.setup({ delay: null })
    const empty = { spaces: [{ space_id: 'personal', space_name: 'Mine', new_entries: 0, new_versions: 0, skipped_removed_or_blocked: 0, skipped_unproven: 0 }], complete: false, cursor: null, next_cursor: 'w2' }
    const second = { spaces: [{ space_id: 'personal', space_name: 'Mine', new_entries: 2, new_versions: 2, skipped_removed_or_blocked: 0, skipped_unproven: 3 }], complete: false, cursor: 'w2', next_cursor: 'w3' }
    vi.mocked(informationCenterApi.libraryBackfillPreview).mockReset().mockResolvedValueOnce(empty).mockResolvedValueOnce(second).mockResolvedValueOnce({ ...second, cursor: 'w3', next_cursor: null, complete: true })
    vi.mocked(informationCenterApi.libraryBackfill).mockReset().mockResolvedValue({ new_entries: 2, new_versions: 2, complete: false, next_cursor: 'w3' })
    render(<MemoryRouter><LibraryPanel /></MemoryRouter>)
    await screen.findByText('CFP 2027')
    await user.click(screen.getByRole('button', { name: 'Add earlier material' }))
    expect(await screen.findByText(/Nothing here can be added yet/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Check the next part' }))
    await waitFor(() => expect(informationCenterApi.libraryBackfillPreview).toHaveBeenLastCalledWith('w2'))
    // What cannot be proven public is named with what the person can do, and is never fetched again.
    expect(await screen.findByText(/3 earlier originals cannot be added/)).toHaveTextContent('nothing is fetched again or charged')
    await user.click(await screen.findByRole('button', { name: 'Add to my library' }))
    await waitFor(() => expect(informationCenterApi.libraryBackfill).toHaveBeenCalledWith('w2'))
    await user.click(await screen.findByRole('button', { name: 'Continue adding earlier material' }))
    await waitFor(() => expect(informationCenterApi.libraryBackfillPreview).toHaveBeenLastCalledWith('w3'))
  })

  it('clears the continuation once a run completes the walk, so no stale "Continue" is left', async () => {
    const user = userEvent.setup({ delay: null })
    const window = (cursor: string | null, next: string | null, complete: boolean) => ({ spaces: [{ space_id: 'personal', space_name: 'Mine', new_entries: 1, new_versions: 1, skipped_removed_or_blocked: 0, skipped_unproven: 0 }], complete, cursor, next_cursor: next })
    vi.mocked(informationCenterApi.libraryBackfillPreview).mockReset().mockResolvedValueOnce(window(null, 'w2', false)).mockResolvedValueOnce(window('w2', null, true))
    vi.mocked(informationCenterApi.libraryBackfill).mockReset()
      .mockResolvedValueOnce({ new_entries: 1, new_versions: 1, complete: false, next_cursor: 'w2' })
      .mockResolvedValueOnce({ new_entries: 1, new_versions: 1, complete: true, next_cursor: null })
    render(<MemoryRouter><LibraryPanel /></MemoryRouter>)
    await screen.findByText('CFP 2027')
    await user.click(screen.getByRole('button', { name: 'Add earlier material' }))
    await user.click(await screen.findByRole('button', { name: 'Add to my library' }))
    await user.click(await screen.findByRole('button', { name: 'Continue adding earlier material' }))
    await user.click(await screen.findByRole('button', { name: 'Add to my library' }))
    await waitFor(() => expect(informationCenterApi.libraryBackfill).toHaveBeenLastCalledWith('w2'))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Continue adding earlier material' })).toBeNull())
  })

  it('offers per-Space export when the whole library is over the export limit', async () => {
    const user = userEvent.setup({ delay: null })
    const { ApiRequestError } = await import('../../../api/transport')
    vi.mocked(informationCenterApi.libraryExport).mockReset()
      .mockRejectedValueOnce(new ApiRequestError('x', 413, 'information_library_export_too_large', { code: 'information_library_export_too_large', limit: 20000, spaces: [
        { space_id: 'personal', space_name: 'Mine', entries: 12000, exportable: true }, { space_id: 'team', space_name: 'Lab', entries: 25000, exportable: false }] }))
      .mockResolvedValueOnce({ entries: [], withheld_spaces: [] })
    const createObjectURL = vi.fn(() => 'blob:x'), revokeObjectURL = vi.fn()
    Object.assign(URL, { createObjectURL, revokeObjectURL })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    render(<MemoryRouter><LibraryPanel /></MemoryRouter>)
    await screen.findByText('CFP 2027')
    await user.click(screen.getByRole('button', { name: 'Export' }))
    expect(await screen.findByText(/too many for one export/)).toBeInTheDocument()
    expect(screen.getByText(/Lab \(25000\) is too large to export in one file/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Export Mine (12000)' }))
    await waitFor(() => expect(informationCenterApi.libraryExport).toHaveBeenLastCalledWith('personal'))
    expect(click).toHaveBeenCalledTimes(1)
    click.mockRestore()
  })

  it('keeps loaded entries when loading more fails, and never links a non-web address', async () => {
    const user = userEvent.setup({ delay: null })
    const unsafe = { ...entry, id: 'e3', title: 'Script', url: 'javascript:alert(1)', same_text_entry_ids: [] }
    vi.mocked(informationCenterApi.library).mockReset()
      .mockResolvedValueOnce({ ...list, entries: [entry, unsafe], next_cursor: 'next' })
      .mockRejectedValueOnce(new Error('offline'))
    render(<MemoryRouter><LibraryPanel /></MemoryRouter>)
    await screen.findByText('Script')
    expect(screen.getAllByRole('link')).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: /more/i }))
    expect(await screen.findByText('More could not be loaded. What is shown is kept; try again.')).toBeInTheDocument()
    expect(screen.getByText('CFP 2027')).toBeInTheDocument()
    expect(screen.getByText('Script')).toBeInTheDocument()
  })

  it('searches the server with the submitted text and filter, not a local filter', async () => {
    const user = userEvent.setup({ delay: null })
    render(<MemoryRouter><LibraryPanel /></MemoryRouter>)
    await screen.findByText('CFP 2027')
    await user.type(screen.getByRole('textbox', { name: 'Search' }), 'deadline')
    expect(informationCenterApi.library).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'Search' }))
    // The default search is the merged one (kept copies plus live material), read on the server; nothing local.
    await waitFor(() => expect(informationCenterApi.librarySearch).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'deadline' })))
    expect(informationCenterApi.library).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('Grant call')).toBeInTheDocument()
    // The result and each of its copies are marked: this live copy reads as current under its own permission.
    expect(screen.getAllByText('Current')).toHaveLength(2)
    expect(screen.getByText('Read under its own permission')).toBeInTheDocument()
    expect(screen.getByText((_, node) => node?.tagName === 'LI' && node.textContent === 'Current · Lab / Proposal · upload')).toBeInTheDocument()
    expect(screen.getByText('Starred')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Read' })).toHaveAttribute('href', '/spaces/team/library/items/i9?find=deadline')
  })

  it('searches a Project view within that Project on the server', async () => {
    const user = userEvent.setup({ delay: null })
    render(<MemoryRouter><LibraryPanel projectScope={{ spaceId: 'team', projectId: 'p1' }} /></MemoryRouter>)
    await user.type(await screen.findByRole('textbox', { name: 'Search' }), 'grant')
    await user.click(screen.getByRole('button', { name: 'Search' }))
    await waitFor(() => expect(informationCenterApi.librarySearch).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'grant', space_id: 'team', project_id: 'p1' })))
  })

  it('reads a kept copy through the Project in a Project view and leaves removing a wider result to My library', async () => {
    const user = userEvent.setup({ delay: null })
    const wider = { ...entry, id: 'e3', title: 'Also kept elsewhere', same_text_entry_ids: [], scope_partial: true }
    vi.mocked(informationCenterApi.library).mockResolvedValue({ ...list, entries: [{ ...entry, same_text_entry_ids: [] }, wider] })
    vi.mocked(informationCenterApi.libraryEntry).mockResolvedValue({ entry: wider, versions: [{ id: 'v1', captured_at: '2026-12-17T08:00:00Z', byte_size: 10, current: true }], version_id: 'v1', text: 'Kept text', compare: null, live_reader_path: null })
    render(<MemoryRouter><LibraryPanel projectScope={{ spaceId: 'team', projectId: 'p1' }} /></MemoryRouter>)
    const row = (await screen.findByText('Also kept elsewhere')).closest('li')!
    // Only the result wholly inside the Project can be removed or blocked here.
    expect(screen.getAllByRole('button', { name: 'Remove' })).toHaveLength(1)
    expect(row.textContent).toContain('Also kept from outside this Project')
    expect(screen.getByRole('link', { name: 'Manage in My library' })).toHaveAttribute('href', '/information?tab=library')
    await user.click(screen.getAllByRole('button', { name: 'Read' })[1]!)
    await waitFor(() => expect(informationCenterApi.libraryEntry).toHaveBeenCalledWith('e3', expect.objectContaining({ space_id: 'team', project_id: 'p1' })))
  })

  it('never links a search result address that is not http(s)', async () => {
    const user = userEvent.setup({ delay: null })
    vi.mocked(informationCenterApi.librarySearch).mockResolvedValue({ next_cursor: null, results: [{
      key: 'url:javascript:alert(1)', title: 'Odd address', url: 'javascript:alert(1)', published_at: null, first_seen_at: '2026-12-01T00:00:00Z', last_seen_at: '2026-12-02T00:00:00Z',
      retained: [{ entry_id: 'e1', space_id: 'personal', space_name: 'Mine', captured_at: '2026-12-01T00:00:00Z', version_count: 1, freshness: 'retained', trust: 'public_capture' }], live: [],
      freshness: 'retained', trust: 'public_capture', read_status: 'unread', progress: 0, favorite: false,
    }] })
    render(<MemoryRouter><LibraryPanel /></MemoryRouter>)
    await user.type(await screen.findByRole('textbox', { name: 'Search' }), 'odd')
    await user.click(screen.getByRole('button', { name: 'Search' }))
    expect(await screen.findByText('Odd address')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Original/ })).toBeNull()
    // A kept copy is labelled as kept, with its public-capture trust, on its own line.
    expect(screen.getByText((_, node) => node?.tagName === 'LI' && /^Kept copy · .+ · Kept in Mine/.test(node.textContent ?? ''))).toBeInTheDocument()
  })
})
