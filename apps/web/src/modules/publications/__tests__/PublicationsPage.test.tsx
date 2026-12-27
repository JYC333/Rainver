import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import i18n from '../../../i18n'
import { formatDateTime } from '../../../i18n/format'

const { listPublications, importPublication } = vi.hoisted(() => ({
  listPublications: vi.fn(),
  importPublication: vi.fn(),
}))

vi.mock('../../../api/client', () => ({
  publicationsApi: {
    list: listPublications,
    import: importPublication,
    revoke: vi.fn(),
  },
}))

let activeSpaceId: string | null = 'space-2'
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    activeSpaceId,
    spaces: [{ id: 'space-2', name: 'Target space', type: 'team', role: 'member' }, { id: 'space-3', name: 'Family', type: 'household', role: 'member' }],
  }),
}))

import PublicationsPage from '../PublicationsPage'

const publication = {
  id: 'publication-1',
  source_space_id: 'space-1',
  source_resource_type: 'artifact' as const,
  source_resource_id: 'artifact-1',
  version: 1,
  snapshot_schema_version: 1,
  snapshot_hash: 'a'.repeat(64),
  title: 'Shared report',
  snapshot: {
    schema_version: 1,
    resource_type: 'artifact' as const,
    title: 'Shared report',
    payload: { content: '# Report' },
  },
  published_by_user_id: 'user-1',
  target_space_ids: ['space-2'],
  status: 'active' as const,
  created_at: '2026-07-10T10:00:00.000Z',
  updated_at: '2026-07-10T10:00:00.000Z',
  revoked_at: null,
  revoked_by_user_id: null,
  import: null,
}

describe('PublicationsPage', () => {
  it('lists what every Space received and imports into the row’s own Space', async () => {
    activeSpaceId = null
    listPublications.mockResolvedValue({ items: [publication] })
    importPublication.mockResolvedValue({ imported_resource_id: 'artifact-copy' })
    render(<MemoryRouter><PublicationsPage /></MemoryRouter>)
    // Sent to two of the person's Spaces: one row of each, not one of them dropped.
    const imports = await screen.findAllByRole('button', { name: 'Import' })
    expect(imports).toHaveLength(2)
    fireEvent.click(imports[1]!)
    await waitFor(() => expect(importPublication).toHaveBeenCalledWith('publication-1', undefined, { spaceId: 'space-3' }))
    activeSpaceId = 'space-2'
  })

  it('imports a received snapshot without linking to the source resource', async () => {
    listPublications
      .mockResolvedValueOnce({ items: [publication] })
      .mockResolvedValueOnce({
        items: [{
          ...publication,
          import: {
            id: 'import-1',
            imported_resource_type: 'artifact',
            imported_resource_id: 'artifact-copy',
            imported_by_user_id: 'user-2',
            created_at: '2026-07-10T11:00:00.000Z',
          },
        }],
      })
    importPublication.mockResolvedValue({ imported_resource_id: 'artifact-copy' })

    render(
      <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <PublicationsPage />
      </MemoryRouter>,
    )

    expect(await screen.findByText('Shared report')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open source' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))

    await waitFor(() => expect(importPublication).toHaveBeenCalledWith('publication-1', undefined, { spaceId: 'space-2' }))
    expect(await screen.findByRole('link', { name: 'Open copy' })).toHaveAttribute(
      'href',
      '/spaces/space-2/artifacts/artifact-copy',
    )
  })

  it('ignores a delayed Received result after switching to Published', async () => {
    let resolveReceived!: (response: { items: typeof publication[] }) => void
    listPublications
      .mockReturnValueOnce(new Promise(resolve => { resolveReceived = resolve }))
      .mockResolvedValueOnce({ items: [{ ...publication, title: 'Published report' }] })
    render(<MemoryRouter><PublicationsPage /></MemoryRouter>)

    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Published' }), { button: 0 })
    expect(await screen.findByText('Published report')).toBeInTheDocument()
    await act(async () => resolveReceived({ items: [publication] }))
    expect(screen.getByText('Published report')).toBeInTheDocument()
    expect(screen.queryByText('Shared report')).not.toBeInTheDocument()
  })

  it('offers retry after a list error without showing an empty state', async () => {
    listPublications.mockRejectedValueOnce(new Error('Publications unavailable'))
      .mockResolvedValueOnce({ items: [publication] })
    render(<MemoryRouter><PublicationsPage /></MemoryRouter>)

    expect(await screen.findByRole('alert')).toHaveTextContent('Publications unavailable')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Shared report')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  describe('in Chinese', () => {
    afterEach(async () => { await i18n.changeLanguage('en') })

    it('labels the page, the resource type and status, and writes dates in the locale', async () => {
      await i18n.changeLanguage('zh-CN')
      listPublications.mockResolvedValue({ items: [publication] })
      render(<MemoryRouter><PublicationsPage /></MemoryRouter>)
      expect(await screen.findByRole('heading', { name: '共享内容' })).toBeInTheDocument()
      expect(screen.getByText('工件')).toBeInTheDocument()
      expect(screen.getByText('生效中')).toBeInTheDocument()
      expect(screen.getByText(formatDateTime(publication.created_at))).toBeInTheDocument()
      expect(formatDateTime(publication.created_at)).toMatch(/年/)
    })

    it('words the session reflection count by plural rule', async () => {
      await i18n.changeLanguage('zh-CN')
      expect(i18n.t('sessions_ui.sessions.reflected', { count: 0 })).toBe('已创建 0 个提案')
      expect(i18n.t('sessions_ui.sessions.reflected', { count: 1 })).toBe('已创建 1 个提案')
      await i18n.changeLanguage('en')
      expect(i18n.t('sessions_ui.sessions.reflected', { count: 0 })).toBe('0 proposals created')
      expect(i18n.t('sessions_ui.sessions.reflected', { count: 1 })).toBe('1 proposal created')
      expect(i18n.t('sessions_ui.sessions.reflected', { count: 4 })).toBe('4 proposals created')
    })
  })
})
