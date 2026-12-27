import { IMPORTED_SESSION_DELETE_LIMIT } from '@rainver/protocol'
import i18n from '../../i18n'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ambientSessionsApi } from '../../api/client'
import type { AmbientSyncReport, WorkspaceLocation } from '../../types/api'
import { AmbientSessionImportPanel } from './AmbientSessionImportPanel'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }))
vi.mock('../../api/client', async importOriginal => {
  const original = await importOriginal<typeof import('../../api/client')>()
  return {
    ...original,
    ambientSessionsApi: {
      ...original.ambientSessionsApi,
      offer: vi.fn(async () => ({
        policy: { entries: [] },
        counts: [{ location_id: 'loc', runtime_key: 'claude_code', installation: 'own', session_count: 2, oldest_updated_at: null, newest_updated_at: null, error: null }],
      })),
      list: vi.fn(async () => ({ sessions: [] })),
      candidates: vi.fn(),
      sync: vi.fn(),
      remove: vi.fn(),
      setPolicy: vi.fn(),
    },
  }
})

const location = { id: 'loc', execution_host_kind: 'remote' } as unknown as WorkspaceLocation
const report = (overrides: Partial<AmbientSyncReport>): AmbientSyncReport => ({
  location_id: 'loc', runtime_key: 'claude_code', installation: 'own', sessions_seen: 2, sessions_written: 2, records_inserted: 2,
  records_unchanged: 0, records_conflicted: 0, marked_gone: 0, usage_events: 0, usage_failures: 0, malformed_sessions: 0,
  failed_sessions: 0, partial_sessions: 0, error: null, ...overrides,
})

// An answer one case did not use must not reach the next one.
beforeEach(() => { vi.resetAllMocks() })

async function importNow(answer: AmbientSyncReport) {
  vi.mocked(toast.success).mockClear()
  vi.mocked(toast.error).mockClear()
  vi.mocked(ambientSessionsApi.sync).mockResolvedValueOnce(answer)
  const view = render(<AmbientSessionImportPanel location={location} />)
  await userEvent.click(await screen.findByRole('button', { name: /Import recent/ }))
  await waitFor(() => expect(vi.mocked(toast.success).mock.calls.length + vi.mocked(toast.error).mock.calls.length).toBe(1))
  view.unmount()
}

describe('AmbientSessionImportPanel import outcome', () => {
  it('never shows a sync with a session read only in part as a success, and says what it kept', async () => {
    await importNow(report({ partial_sessions: 1, error: "a session's history could only be read in part; the next sync retries it" }))
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/^2 sessions, 2 new records \(1 only in part\) saved, then the import stopped: a session's history/))
  })

  it('shows a whole import as a success', async () => {
    await importNow(report({}))
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalledWith('2 sessions, 2 new records')
  })
})

it('shows the Codex prerequisite beside Import recent and explains the saved lock failure', async () => {
  vi.mocked(ambientSessionsApi.offer).mockResolvedValueOnce({ policy: { entries: [] }, counts: [
    { location_id: 'loc', runtime_key: 'codex_cli', installation: 'own', session_count: 1, oldest_updated_at: null, newest_updated_at: null, error: null },
  ] } as never)
  vi.mocked(ambientSessionsApi.list).mockResolvedValueOnce({ sessions: [
    { id: 'busy', title: 'Parser review', runtime_key: 'codex_cli', load_state: 'partial', record_count: 12,
      last_error: '{"data":{"reason":"thread_active_writer"}}', visibility: 'private', source_state: 'present' },
    { id: 'limited', title: 'Limited review', runtime_key: 'codex_cli', load_state: 'partial', record_count: 2,
      last_error: 'Fixture vendor diagnostic', visibility: 'selected_users', source_state: 'gone' },
  ] } as never)
  render(<AmbientSessionImportPanel location={location} />)
  expect(await screen.findByText(/Codex may require you to close/)).toBeVisible()
  expect(screen.getByRole('alert')).toHaveTextContent('new history could not be read')
  expect(screen.getByRole('alert')).toHaveTextContent('keep any history already imported')
  expect(screen.getByText('Session in use', { exact: true })).toBeVisible()
  const privateRow = within(screen.getByRole('checkbox', { name: 'Select Parser review' }).parentElement!)
  expect(privateRow.getByText('Only you', { exact: true })).toBeVisible()
  const limitedRow = within(screen.getByRole('checkbox', { name: 'Select Limited review' }).parentElement!)
  expect(limitedRow.queryByText('Only you', { exact: true })).not.toBeInTheDocument()
  expect(screen.getByText('Partial import', { exact: true })).not.toHaveAttribute('title')
  expect(screen.queryByText('Fixture vendor diagnostic', { exact: false })).not.toBeInTheDocument()
  expect(screen.getByText('No longer on host', { exact: true })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Import recent' })).toBeEnabled()
  expect(screen.getByText('12 records', { exact: false })).toBeVisible()
})

it('keeps selections across history pages and sends only the checked sessions', async () => {
  const user = userEvent.setup({ delay: null })
  vi.mocked(ambientSessionsApi.sync).mockClear()
  vi.mocked(ambientSessionsApi.sync).mockResolvedValueOnce(report({}))
  const next = { vendor_cursor: 'older', offset: 0 }
  vi.mocked(ambientSessionsApi.candidates)
    .mockResolvedValueOnce({ sessions: [
      { session_id: 'parser', title: 'Parser review', updated_at: '2026-11-10T09:00:00Z' },
      { session_id: 'docs', title: 'Update documentation', updated_at: null },
    ], next_cursor: next })
    .mockResolvedValueOnce({ sessions: [
      { session_id: 'old', title: 'Initial design', updated_at: '2024-01-10T09:00:00Z' },
    ], next_cursor: null })
  render(<AmbientSessionImportPanel location={location} />)
  const browse = await screen.findByRole('button', { name: 'Browse local conversations' })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  await user.click(browse)
  expect(screen.getByRole('dialog', { name: 'Browse local conversations' })).toBeVisible()
  const parser = await screen.findByRole('checkbox', { name: /Parser review/ })
  expect(screen.getByRole('button', { name: 'Import selected (0)' })).toBeDisabled()
  await user.click(parser)
  await user.click(screen.getByRole('button', { name: 'Load more' }))
  await user.click(await screen.findByRole('checkbox', { name: /Initial design/ }))
  expect(parser).toBeChecked()
  expect(ambientSessionsApi.candidates).toHaveBeenLastCalledWith('loc', 'claude_code', 'own', next, expect.any(Object))
  expect(ambientSessionsApi.sync).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Import selected (2)' }))
  expect(ambientSessionsApi.sync).toHaveBeenCalledExactlyOnceWith('loc', {
    runtime_key: 'claude_code', installation: 'own', expected_visibility: 'space_shared', session_ids: ['parser', 'old'],
  })
  await waitFor(() => expect(parser).not.toBeChecked())
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(browse).toHaveFocus()
})

it('keeps cancellation local, confirms the selected batch and retains selection on failure', async () => {
  const user = userEvent.setup({ delay: null })
  vi.mocked(ambientSessionsApi.remove).mockReset().mockRejectedValueOnce(new Error('Fixture deletion failed'))
    .mockResolvedValueOnce({ deleted: 2 })
  const retained = { id: 'session-3', title: 'Unselected review', runtime_key: 'codex_cli', record_count: 3 }
  vi.mocked(ambientSessionsApi.list)
    .mockResolvedValueOnce({ sessions: [
      { id: 'session-1', title: 'Parser review', runtime_key: 'codex_cli', record_count: 2 },
      { id: 'session-2', title: 'Second review', runtime_key: 'codex_cli', record_count: 3 },
      retained,
    ] } as never)
    .mockResolvedValueOnce({ sessions: [retained] } as never)
  render(<AmbientSessionImportPanel location={location} />)
  await user.click(await screen.findByRole('checkbox', { name: 'Select Parser review' }))
  await user.click(screen.getByRole('checkbox', { name: 'Select Second review' }))
  const trigger = screen.getByRole('button', { name: 'Delete 2' })
  await user.click(trigger)
  const prompt = await screen.findByRole('dialog', { name: 'Delete 2 imported sessions?' })
  expect(prompt).toHaveTextContent('the only copy')
  expect(ambientSessionsApi.remove).not.toHaveBeenCalled()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
  expect(ambientSessionsApi.remove).not.toHaveBeenCalled()

  await user.click(trigger)
  await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Fixture deletion failed'))
  expect(screen.getByRole('checkbox', { name: 'Select Parser review' })).toBeChecked()
  await waitFor(() => expect(trigger).toHaveFocus())
  await user.click(trigger)
  await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(ambientSessionsApi.remove).toHaveBeenLastCalledWith(['session-1', 'session-2']))
  expect(screen.getByText('Unselected review')).toBeVisible()
  expect(screen.queryByText('Second review')).not.toBeInTheDocument()
  await waitFor(() => expect(screen.getByText('Imported CLI history').parentElement).toHaveFocus())
})

it('caps the deletion selection at the protocol limit', async () => {
  vi.mocked(ambientSessionsApi.list).mockResolvedValueOnce({ sessions: Array.from(
    { length: IMPORTED_SESSION_DELETE_LIMIT + 1 },
    (_, i) => ({ id: `s-${i}`, title: `Review ${i}`, record_count: 1 }),
  ) } as never)
  render(<AmbientSessionImportPanel location={location} />)
  await screen.findByRole('checkbox', { name: 'Select Review 0' })
  const boxes = screen.getAllByRole('checkbox', { name: /^Select Review / })
  for (const box of boxes.slice(0, IMPORTED_SESSION_DELETE_LIMIT)) fireEvent.click(box)
  expect(boxes.at(-1)).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent(`Delete up to ${IMPORTED_SESSION_DELETE_LIMIT} sessions at a time.`)
  fireEvent.click(boxes[0]!)
  expect(boxes.at(-1)).toBeEnabled()
})

it('describes import consent and extraction in Chinese', async () => {
  await i18n.changeLanguage('zh-CN')
  try {
    render(<AmbientSessionImportPanel location={location} />)
    const visibility = await screen.findByRole('button', { name: /^谁可以阅读/ })
    expect(visibility).toHaveTextContent('供审核')
    expect(screen.getByRole('checkbox', { name: '保持同步' })).toBeVisible()
    expect(screen.getByRole('checkbox', { name: '自动提取' })).toBeVisible()
  } finally {
    await act(() => i18n.changeLanguage('en'))
  }
})

it('does not let an older folder refresh replace newly saved private consent', async () => {
  const user = userEvent.setup({ delay: null })
  const shared = { entries: [{ runtime_key: 'claude_code', installation: 'own', sync: false, default_visibility: 'space_shared', auto_extract: false }] }
  const offer = { policy: shared, counts: [{ location_id: 'loc', runtime_key: 'claude_code', installation: 'own', session_count: 2, error: null }] }
  let finishStale!: () => void
  vi.mocked(ambientSessionsApi.offer)
    .mockResolvedValueOnce(offer as never)
    .mockImplementationOnce(() => new Promise(resolve => { finishStale = () => resolve(offer as never) }))
  vi.mocked(ambientSessionsApi.setPolicy).mockResolvedValueOnce({
    entries: [{ ...shared.entries[0], default_visibility: 'private' }],
  } as never)
  vi.mocked(ambientSessionsApi.sync).mockResolvedValueOnce(report({}))
  render(<AmbientSessionImportPanel location={location} />)

  // The button is there, disabled, while the folder is first read.
  const refresh = await screen.findByRole('button', { name: 'Refresh' })
  await waitFor(() => expect(refresh).toBeEnabled())
  await user.click(refresh)
  const visibility = screen.getByRole('button', { name: /^Who can read it/ })
  await user.click(visibility)
  await user.click(await screen.findByRole('option', { name: /^Only me/ }))
  await waitFor(() => expect(ambientSessionsApi.setPolicy).toHaveBeenCalledWith(
    location.id, expect.objectContaining({ default_visibility: 'private' }),
  ))
  await act(async () => finishStale())
  expect(visibility).toHaveTextContent('Only me')
  await user.click(screen.getByRole('button', { name: 'Import recent' }))
  expect(ambientSessionsApi.sync).toHaveBeenLastCalledWith(location.id, { runtime_key: 'claude_code', installation: 'own', expected_visibility: 'private' })
})

it('rereads visibility after an import conflict and waits for the user to retry', async () => {
  const user = userEvent.setup({ delay: null })
  const entry = {
    runtime_key: 'claude_code', installation: 'own', sync: false, auto_extract: false,
    updated_at: '2026-12-08T00:00:00Z', updated_by_user_id: null,
  }
  const counts = [{
    location_id: location.id, runtime_key: 'claude_code', installation: 'own', session_count: 2,
    oldest_updated_at: null, newest_updated_at: null, error: null,
  }]
  const attention = { new_sessions: 2, updated_sessions: 0, incomplete_sessions: 0, uncertain: false }
  vi.mocked(ambientSessionsApi.offer)
    .mockResolvedValueOnce({ counts, attention, policy: { offered_at: null, entries: [{ ...entry, default_visibility: 'private' }] } })
    .mockResolvedValueOnce({ counts, attention, policy: { offered_at: null, entries: [{ ...entry, default_visibility: 'space_shared' }] } })
  vi.mocked(ambientSessionsApi.sync).mockClear()
  vi.mocked(ambientSessionsApi.sync)
    .mockRejectedValueOnce(new Error('Import visibility changed'))
    .mockResolvedValueOnce(report({}))
  render(<AmbientSessionImportPanel location={location} />)

  const visibility = await screen.findByRole('button', { name: /^Who can read it/ })
  expect(visibility).toHaveTextContent(/^Only me/)
  const importRecent = screen.getByRole('button', { name: 'Import recent' })
  await user.click(importRecent)
  await waitFor(() => expect(visibility).toHaveTextContent(/^Project shared/))
  await waitFor(() => expect(importRecent).toBeEnabled())
  expect(toast.error).toHaveBeenCalledWith('Import visibility changed')
  expect(ambientSessionsApi.sync).toHaveBeenCalledExactlyOnceWith(location.id, {
    runtime_key: 'claude_code', installation: 'own', expected_visibility: 'private',
  })

  await user.click(importRecent)
  expect(ambientSessionsApi.sync).toHaveBeenLastCalledWith(location.id, {
    runtime_key: 'claude_code', installation: 'own', expected_visibility: 'space_shared',
  })
  await waitFor(() => expect(importRecent).toBeEnabled())
})

it('only changes the requested policy field and keeps importing blocked after an ambiguous save and a failed reread', async () => {
  const user = userEvent.setup({ delay: null })
  vi.mocked(ambientSessionsApi.offer)
    .mockResolvedValueOnce({
      policy: { entries: [] },
      counts: [{ location_id: location.id, runtime_key: 'claude_code', installation: 'own', session_count: 1, error: null }],
    } as never)
    .mockRejectedValueOnce(new Error('Could not reread saved policy'))
  vi.mocked(ambientSessionsApi.setPolicy).mockRejectedValueOnce(new Error('Save response was lost'))
  render(<AmbientSessionImportPanel location={location} />)
  await user.click(await screen.findByRole('checkbox', { name: 'Keep syncing' }))
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not reread saved policy'))
  expect(ambientSessionsApi.setPolicy).toHaveBeenLastCalledWith(location.id, {
    runtime_key: 'claude_code', installation: 'own', sync: true,
  })
  expect(screen.getByRole('button', { name: 'Import recent' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled()
})
