import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import SpaceSettingsPage from '../SpaceSettingsPage'
import { sourcesApi, spaceEgressApi, spacesApi } from '../../../api/client'

const scope = { activeSpaceId: 'space-1' }
const reloadSpaces = vi.fn()
const space = {
  id: 'space-1',
  name: 'Team Space',
  type: 'team' as const,
  role: 'owner' as const,
  oversight_mode: 'none' as const,
  egress_notifications_enabled: true,
  created_at: '2026-08-07T00:00:00.000Z',
  updated_at: '2026-08-07T00:00:00.000Z',
}

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('../../../core/spaceNav', () => ({ SpaceLink: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
vi.mock('../../../contexts/AuthContext', () => ({ useAuth: () => ({ currentUser: { id: 'user-1' } }) }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    activeSpaceId: scope.activeSpaceId,
    activeSpaceName: scope.activeSpaceId === space.id ? space.name : 'Second Space',
    spaces: [space, { ...space, id: 'space-2', name: 'Second Space' }],
    reloadSpaces,
  }),
}))
vi.mock('../../../api/client', () => ({
  spacesApi: {
    members: vi.fn().mockResolvedValue([]),
    getSnapshotDefaults: vi.fn().mockResolvedValue({
      snapshot_retention_days_default: null,
      snapshot_max_count_default: null,
    }),
    updateSnapshotDefaults: vi.fn(),
    invite: vi.fn(),
  },
  sourcesApi: { customSourceSpacePolicy: vi.fn(), updateCustomSourceSpacePolicy: vi.fn() },
  spaceEgressApi: { updateNotifications: vi.fn() },
}))
vi.mock('../ObjectSchemaPanel', () => ({ ObjectSchemaPanel: () => null }))

const sourcePolicy = {
  space_id: space.id,
  creator_roles: ['owner', 'admin'] as ('owner' | 'admin')[],
  default_capture_policy: 'reference_only' as const,
  default_retention_policy: 'metadata_only' as const,
  allowed_domains: ['old.example'],
  download_bytes_max: 5_000_000,
  credentialed_sources_allowed: false,
  same_envelope_repair_auto_apply: false,
  created_at: space.created_at,
  updated_at: space.updated_at,
}

beforeEach(() => {
  vi.clearAllMocks()
  scope.activeSpaceId = space.id
  vi.mocked(spacesApi.getSnapshotDefaults).mockResolvedValue({ snapshot_retention_days_default: null, snapshot_max_count_default: null })
  vi.mocked(sourcesApi.customSourceSpacePolicy).mockResolvedValue(sourcePolicy)
  vi.mocked(spaceEgressApi.updateNotifications).mockResolvedValue({
    space_id: 'space-1',
    egress_notifications_enabled: false,
    updated_at: '2026-08-07T01:00:00.000Z',
  })
  reloadSpaces.mockResolvedValue(undefined)
})

describe('SpaceSettingsPage snapshot defaults', () => {
  it('saves both defaults once they have been read', async () => {
    vi.mocked(spacesApi.getSnapshotDefaults).mockResolvedValue({
      snapshot_retention_days_default: 14,
      snapshot_max_count_default: 50,
    })
    vi.mocked(spacesApi.updateSnapshotDefaults).mockResolvedValue({
      snapshot_retention_days_default: 30,
      snapshot_max_count_default: 50,
    })
    render(<SpaceSettingsPage />)

    const save = screen.getByRole('button', { name: 'Save defaults' })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.change(screen.getByPlaceholderText('7'), { target: { value: '30' } })
    fireEvent.click(save)

    await waitFor(() => expect(spacesApi.updateSnapshotDefaults).toHaveBeenCalledWith('space-1', {
      snapshot_retention_days_default: 30,
      snapshot_max_count_default: 50,
    }))
  })

  it('saves the full value of an exponent and preserves a blank default', async () => {
    render(<SpaceSettingsPage />)
    const save = screen.getByRole('button', { name: 'Save defaults' })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.change(screen.getByPlaceholderText('7'), { target: { value: '1e3' } })
    fireEvent.click(save)

    await waitFor(() => expect(spacesApi.updateSnapshotDefaults).toHaveBeenCalledWith('space-1', {
      snapshot_retention_days_default: 1000,
      snapshot_max_count_default: null,
    }))
  })

  it('rejects a fractional retention period before saving', async () => {
    render(<SpaceSettingsPage />)
    const save = screen.getByRole('button', { name: 'Save defaults' })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.change(screen.getByPlaceholderText('7'), { target: { value: '2.9' } })
    fireEvent.click(save)

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Retention days must be a positive integer'))
    expect(spacesApi.updateSnapshotDefaults).not.toHaveBeenCalled()
  })

  it('reports a failed read and does not offer to save over unread defaults', async () => {
    vi.mocked(spacesApi.getSnapshotDefaults).mockRejectedValue(new Error('502 Bad Gateway'))
    render(<SpaceSettingsPage />)

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('502 Bad Gateway'))
    const save = screen.getByRole('button', { name: 'Save defaults' })
    expect(save).toBeDisabled()
    fireEvent.click(save)
    expect(spacesApi.updateSnapshotDefaults).not.toHaveBeenCalled()
  })
})

describe('SpaceSettingsPage egress notification setting', () => {
  it('discloses pointer-only semantics and lets an admin change future notifications', async () => {
    render(<SpaceSettingsPage />)

    expect(screen.getByText(/the content itself is never included/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Disable notifications' }))

    await waitFor(() => expect(spaceEgressApi.updateNotifications).toHaveBeenCalledWith('space-1', false))
    await waitFor(() => expect(reloadSpaces).toHaveBeenCalled())
  })
})

it('ignores a member request that fails after switching Spaces', async () => {
  let rejectEarlier!: (error: Error) => void
  vi.mocked(spacesApi.members).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectEarlier = reject }))
    .mockResolvedValueOnce([])
  const view = render(<SpaceSettingsPage />)
  scope.activeSpaceId = 'space-2'
  view.rerender(<SpaceSettingsPage />)
  expect(await screen.findByText('No members found.')).toBeInTheDocument()
  await act(async () => rejectEarlier(new Error('Earlier Space unavailable')))
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(spacesApi.members).toHaveBeenLastCalledWith('space-2')
})

it('shows a member load failure and retries the same Space', async () => {
  vi.mocked(spacesApi.members).mockRejectedValueOnce(new Error('Service unavailable')).mockResolvedValueOnce([])
  render(<SpaceSettingsPage />)
  expect(await screen.findByRole('alert')).toHaveTextContent('Service unavailable')
  expect(screen.queryByText('No members found.')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByText('No members found.')).toBeInTheDocument()
  expect(spacesApi.members).toHaveBeenNthCalledWith(2, 'space-1')
})

it('preserves the exact Custom Source download limit when saving a domain change', async () => {
  const updated = { ...sourcePolicy, allowed_domains: ['new.example'] }
  vi.mocked(sourcesApi.updateCustomSourceSpacePolicy).mockResolvedValue(updated)
  render(<SpaceSettingsPage />)

  const domains = await screen.findByLabelText('Allowed domains')
  fireEvent.change(domains, { target: { value: 'new.example' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save policy' }))

  await waitFor(() => expect(sourcesApi.updateCustomSourceSpacePolicy).toHaveBeenCalledWith(
    expect.objectContaining({ allowed_domains: ['new.example'], download_bytes_max: 5_000_000 }),
  ))
})
