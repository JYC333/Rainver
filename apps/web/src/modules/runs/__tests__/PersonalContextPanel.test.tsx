import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PersonalContextPanel } from '../PersonalContextPanel'
import { personalMemoryGrantsApi } from '../../../api/client'
import type { PersonalMemoryGrantResponse, Run, SpaceWithMembership } from '../../../types/api'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../../api/client', () => ({
  personalMemoryGrantsApi: {
    listPersonalMemoryGrants: vi.fn(),
    previewPersonalMemoryGrant: vi.fn(),
    createPersonalMemoryGrant: vi.fn(),
    revokePersonalMemoryGrant: vi.fn(),
    getPersonalMemoryGrantAudit: vi.fn(),
  },
}))

const run = {
  id: 'run-1', space_id: 'team-1', status: 'running', instructed_by_user_id: 'user-1',
} as unknown as Run
const spaces = [{ id: 'team-1', name: 'Team', type: 'team', role: 'member' }] as unknown as SpaceWithMembership[]

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(personalMemoryGrantsApi.listPersonalMemoryGrants).mockResolvedValue([])
  vi.mocked(personalMemoryGrantsApi.previewPersonalMemoryGrant).mockResolvedValue({
    eligible: true, access_mode: 'summary_only', target_run_id: 'run-1', target_space_id: 'team-1',
    proposed_read_expires_at: '2026-10-03T11:00:00.000Z', max_items: 20, excluded_sensitivity_levels: [], warnings: [],
  } as never)
})

// The preview is what the person reads before pressing Allow; a grant must
// not be created with parameters the preview never showed.
describe('PersonalContextPanel preview', () => {
  it('previews the full value of an expiry entered in exponent notation', async () => {
    render(<PersonalContextPanel run={run} currentUserId="user-1" personalSpaceId="personal-1" spaces={spaces} />)

    const preview = await screen.findByRole('button', { name: 'Preview personal context' })
    const expiry = screen.getAllByRole('spinbutton')[1]!
    fireEvent.change(expiry, { target: { value: '7.2e3' } })
    fireEvent.click(preview)

    expect(await screen.findByRole('button', { name: 'Allow personal context for this work' })).toBeInTheDocument()
    expect(personalMemoryGrantsApi.previewPersonalMemoryGrant).toHaveBeenCalledWith(
      expect.objectContaining({ read_expires_in_seconds: 7200 }),
    )
    expect(personalMemoryGrantsApi.createPersonalMemoryGrant).not.toHaveBeenCalled()
  })

  it('discards a pending preview after a parameter changes', async () => {
    const previewApi = vi.mocked(personalMemoryGrantsApi.previewPersonalMemoryGrant)
    const result = await previewApi.getMockImplementation()!({} as never)
    let finishPreview!: (value: typeof result) => void
    previewApi.mockImplementationOnce(() => new Promise(resolve => { finishPreview = resolve }))
    render(<PersonalContextPanel run={run} currentUserId="user-1" personalSpaceId="personal-1" spaces={spaces} />)

    const preview = await screen.findByRole('button', { name: 'Preview personal context' })
    fireEvent.click(preview)
    fireEvent.change(screen.getAllByRole('spinbutton')[0]!, { target: { value: '5' } })
    await act(async () => finishPreview(result))
    expect(screen.queryByRole('button', { name: 'Allow personal context for this work' })).not.toBeInTheDocument()

    fireEvent.click(preview)
    expect(await screen.findByRole('button', { name: 'Allow personal context for this work' })).toBeInTheDocument()
    expect(previewApi).toHaveBeenLastCalledWith(expect.objectContaining({ memory_filter: { max_items: 5 } }))
  })

  it('withdraws the preview, and Allow with it, when the parameters change afterwards', async () => {
    render(<PersonalContextPanel run={run} currentUserId="user-1" personalSpaceId="personal-1" spaces={spaces} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Preview personal context' }))
    expect(await screen.findByRole('button', { name: 'Allow personal context for this work' })).toBeInTheDocument()

    // Max items is the first of the two number fields.
    fireEvent.change(screen.getAllByRole('spinbutton')[0]!, { target: { value: '5' } })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Allow personal context for this work' })).not.toBeInTheDocument())
    expect(personalMemoryGrantsApi.createPersonalMemoryGrant).not.toHaveBeenCalled()
  })
})

const latest: PersonalMemoryGrantResponse = {
  id: 'grant-latest-first',
  granting_user_id: 'user-1',
  personal_space_id: 'personal-1',
  target_space_id: 'team-1',
  target_run_id: 'run-1',
  target_agent_id: null,
  grant_scope: 'run',
  access_mode: 'summary_only',
  status: 'active',
  memory_filter_json: null,
  read_expires_at: '2026-10-03T11:00:00.000Z',
  revoked_at: null,
  used_at: null,
  created_at: '2026-10-03T10:00:00.000Z',
  updated_at: '2026-10-03T10:00:00.000Z',
}

it('shows the first of the newest grants for the current Run', async () => {
  vi.mocked(personalMemoryGrantsApi.listPersonalMemoryGrants).mockResolvedValue([
    { ...latest, id: 'grant-older', status: 'expired', created_at: '2026-10-03T09:00:00.000Z' },
    latest,
    { ...latest, id: 'grant-latest-second', status: 'expired' },
    { ...latest, id: 'grant-other-run', target_run_id: 'run-2', created_at: '2026-10-03T10:30:00.000Z' },
  ])

  render(<PersonalContextPanel run={run} currentUserId="user-1" personalSpaceId="personal-1" spaces={spaces} />)

  fireEvent.click(await screen.findByRole('button', { name: 'View access history' }))
  await waitFor(() => expect(personalMemoryGrantsApi.getPersonalMemoryGrantAudit).toHaveBeenCalledWith('grant-latest-first'))
  expect(document.body.textContent).not.toMatch(/grant-|run-1/)
})

it('hides the previous Run grant when loading the next Run fails', async () => {
  vi.mocked(personalMemoryGrantsApi.listPersonalMemoryGrants)
    .mockResolvedValueOnce([latest])
    .mockRejectedValueOnce(new Error('Could not load grants'))
  const { rerender } = render(
    <PersonalContextPanel run={run} currentUserId="user-1" personalSpaceId="personal-1" spaces={spaces} />,
  )
  expect(await screen.findByRole('button', { name: 'Revoke personal context access' })).toBeInTheDocument()

  rerender(
    <PersonalContextPanel run={{ ...run, id: 'run-2' }} currentUserId="user-1" personalSpaceId="personal-1" spaces={spaces} />,
  )

  expect(await screen.findByRole('button', { name: 'Preview personal context' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Revoke personal context access' })).not.toBeInTheDocument()
})
