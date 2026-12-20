import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectSupplySection, traceableNoteText } from '../ProjectSupplySection'
import { informationCenterApi } from '../../../api/informationCenter'

vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 'team', userId: 'u' }) }))
vi.mock('../../../api/informationCenter', () => ({ informationCenterApi: { projectSupply: vi.fn() } }))

const supplied = {
  source_item_id: 'i1', title: 'MemGPT', url: 'https://paper.test/memgpt', published_at: null, collected_at: '2026-12-17T08:00:00Z',
  supplied_by: 'Owner', supplied_by_all: ['Owner'], grant_id: 'g1', grant_ids: ['g1'],
}
const show = (props: { showMaterialsLink?: boolean } = {}) => render(<MemoryRouter><ProjectSupplySection space="team" project="p1" {...props} /></MemoryRouter>)

describe('ProjectSupplySection', () => {
  beforeEach(() => { vi.mocked(informationCenterApi.projectSupply).mockReset() })

  it('shows each supply’s state and points to the one material list instead of listing the items again', async () => {
    vi.mocked(informationCenterApi.projectSupply).mockResolvedValue({
      items: [supplied, { ...supplied, source_item_id: 'i2', title: 'Other', url: 'https://paper.test/other' }], truncated: false,
      supplies: [{ grant_id: 'g1', supplied_by: 'Owner', selection: 'important', state: 'supplying', supplied_count: 2 }, { grant_id: 'g2', supplied_by: 'Member', selection: 'all', state: 'paused_access', supplied_count: 0 }],
    })
    show()
    expect(await screen.findByText(/From Owner · 2 items/)).toBeInTheDocument()
    expect(screen.getByText(/From Member · paused/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /MemGPT/ })).toBeNull()
    expect(screen.getByRole('link', { name: 'Open supplied items in Materials' })).toHaveAttribute('href', expect.stringContaining('/projects/p1/sources?tab=materials&view=all&origin=supply'))
  })

  it('inside Materials shows states only, and says when nothing is supplied', async () => {
    vi.mocked(informationCenterApi.projectSupply).mockResolvedValue({ items: [], truncated: false, supplies: [{ grant_id: 'g1', supplied_by: 'Owner', selection: 'important', state: 'needs_sources', supplied_count: 0 }] })
    show({ showMaterialsLink: false })
    expect(await screen.findByText(/waiting for Sources to be chosen/)).toBeInTheDocument()
    expect(screen.getByText('Nothing is supplied right now.')).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('renders nothing when the Project has no supply', async () => {
    vi.mocked(informationCenterApi.projectSupply).mockResolvedValue({ items: [], truncated: false, supplies: [] })
    const { container } = show()
    await vi.waitFor(() => expect(informationCenterApi.projectSupply).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it('keeps note lines traceable without breaking Markdown links', () => {
    expect(traceableNoteText('Heading', [{ title: 'A [draft]', url: 'https://paper.test/a', line: 'Project topic · now' }, { title: null, url: null, line: 'x' }]))
      .toBe('Heading\n- [A draft](https://paper.test/a) — Project topic · now\n- — — x')
  })
})
