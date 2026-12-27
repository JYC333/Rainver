import type { ReactNode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import ArtifactsPage from '../ArtifactsPage'
import { allSpacesApi, artifactsApi, knowledgeApi } from '../../../api/client'
import type { Artifact } from '../../../types/api'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
let activeSpaceId: string | null = 'space-1'
const spaces = [{ id: 'space-1', name: 'Research Space', type: 'team' }, { id: 'space-2', name: 'Family', type: 'household' }]
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId, activeSpaceName: 'Research Space', spaces }) }))
vi.mock('../../../core/spaceNav', async () => {
  const { Link } = await import('react-router-dom')
  return { SpaceLink: ({ to, spaceId, children, ...props }: { to: string; spaceId?: string; children: ReactNode }) => <Link to={activeSpaceId ? to : `/spaces/${spaceId}${to}`} {...props}>{children}</Link> }
})
vi.mock('../../../components/ProjectFolderSelectors', () => ({ ProjectFolderSelectors: () => null }))
vi.mock('../../../api/client', () => ({
  allSpacesApi: { list: vi.fn() },
  artifactsApi: { list: vi.fn(), export: vi.fn() },
  knowledgeApi: { diagnosticsReport: vi.fn(), explain: vi.fn(), calibrationDecision: vi.fn() },
}))

function artifact(id: string, title: string, artifact_type: string): Artifact {
  return {
    id, space_id: 'space-1', run_id: null, proposal_id: null, artifact_type, surface_role: 'operational', title,
    mime_type: 'application/json', exportable: true, preview: false, storage_ref: null, storage_path: null,
    has_inline_content: true, has_file: false, created_at: '2026-07-19T00:00:00.000Z', updated_at: '2026-07-19T00:00:00.000Z',
  }
}

function LocationProbe() {
  const location = useLocation()
  return <output data-testid="location">{location.search}</output>
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/artifacts']}>
      <Routes>
        <Route path="/artifacts" element={<><ArtifactsPage /><LocationProbe /></>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('ArtifactsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    activeSpaceId = 'space-1'
    vi.mocked(artifactsApi.list).mockResolvedValue({ items: [artifact('a-1', 'Context brief', 'context_brief')], total: 1, limit: 100, offset: 0 })
  })

  it('lists the artifacts of every Space, and reports only in the Space the person names', async () => {
    activeSpaceId = null
    vi.mocked(allSpacesApi.list).mockResolvedValue({
      items: [{ ...artifact('a-2', 'Family plan', 'report'), space_id: 'space-2' }], total: 101, limit: 100, offset: 0, has_more: true, spaces: [],
    } as never)
    vi.mocked(knowledgeApi.diagnosticsReport).mockResolvedValue({ artifact_id: 'r-1', diagnostic_codes: [] } as never)
    renderPage()
    expect(await screen.findByRole('link', { name: 'Family plan' })).toHaveAttribute('href', '/spaces/space-2/artifacts/a-2')
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    expect(artifactsApi.export).toHaveBeenCalledWith('a-2', { project_folder_id: undefined }, { spaceId: 'space-2' })
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(allSpacesApi.list).toHaveBeenLastCalledWith('artifacts', expect.objectContaining({ offset: 100 })))

    const generate = screen.getByRole('button', { name: 'Generate' })
    expect(generate).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Space' }))
    fireEvent.click(screen.getByRole('option', { name: 'Research Space' }))
    fireEvent.click(generate)
    await waitFor(() => expect(knowledgeApi.diagnosticsReport).toHaveBeenCalledWith(expect.anything(), { spaceId: 'space-1' }))
    expect(await screen.findByRole('link', { name: 'Open generated diagnostics report' })).toHaveAttribute('href', '/spaces/space-1/artifacts/r-1')
    expect(artifactsApi.list).not.toHaveBeenCalled()
  })

  it('keeps known artifact types available after applying a filter', async () => {
    const report = artifact('a-1', 'Research report', 'report')
    const notes = artifact('a-2', 'Meeting notes', 'notes')
    vi.mocked(artifactsApi.list).mockImplementation(async params => {
      const items = [report, notes].filter(item => !params?.artifact_type || item.artifact_type === params.artifact_type)
      return { items, total: items.length, limit: 100, offset: 0 }
    })
    renderPage()
    await screen.findByText('Research report')
    fireEvent.click(screen.getByRole('button', { name: 'All types' }))
    fireEvent.click(screen.getByRole('option', { name: 'report' }))
    await waitFor(() => expect(screen.queryByText('Meeting notes')).not.toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'report' }))
    fireEvent.click(screen.getByRole('option', { name: 'notes' }))
    expect(await screen.findByText('Meeting notes')).toBeInTheDocument()
  })

  it('loads older artifacts and returns to the first page when the type changes', async () => {
    vi.mocked(artifactsApi.list).mockImplementation(async params => {
      const offset = params?.offset ?? 0
      const item = offset
        ? artifact('old', 'Older report', 'report')
        : artifact('recent', 'Recent report', 'report')
      return { items: [item], total: params?.artifact_type ? 1 : 101, limit: 100, offset }
    })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('Older report')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'All types' }))
    fireEvent.click(screen.getByRole('option', { name: 'report' }))
    expect(await screen.findByText('Recent report')).toBeInTheDocument()
    expect(artifactsApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0, artifact_type: 'report' }), { spaceId: 'space-1' })
  })

  it('tells the person when the eval delta cannot be parsed instead of failing silently', async () => {
    const { container } = renderPage()
    expect(await screen.findByText('Context brief')).toBeInTheDocument()

    fireEvent.change(container.querySelector('textarea')!, { target: { value: 'No private content crosses the boundary.' } })
    fireEvent.change(screen.getByPlaceholderText('recall_10=0.03'), { target: { value: 'recall_10:0.03' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(toast.error).toHaveBeenCalledWith('eval delta must be JSON or comma-separated key=value pairs')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('does not offer export for an artifact whose body is withheld', async () => {
    vi.mocked(artifactsApi.list).mockResolvedValue({ items: [{ ...artifact('summary', 'Summary only', 'context_brief'), exportable: false }], total: 1, limit: 100, offset: 0 })
    renderPage()
    const button = await screen.findByRole('button', { name: 'Export' })
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(artifactsApi.export).not.toHaveBeenCalled()
  })

  it('explains the export failure and removes the stale artifact when access is revoked', async () => {
    vi.mocked(artifactsApi.export).mockRejectedValue(Object.assign(new Error('Access denied'), { status: 404 }))
    renderPage()
    const button = await screen.findByRole('button', { name: 'Export' })
    vi.mocked(artifactsApi.list).mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 })
    fireEvent.click(button)
    await waitFor(() => expect(screen.queryByText('Context brief')).not.toBeInTheDocument())
    expect(artifactsApi.list).toHaveBeenCalledTimes(2)
    expect(toast.error).toHaveBeenCalledWith('This artifact is no longer available to export.')
  })

  it('refreshes a downgraded row to readable summary metadata with export disabled', async () => {
    vi.mocked(artifactsApi.export).mockRejectedValue(Object.assign(new Error('Access denied'), { status: 404 }))
    renderPage()
    const button = await screen.findByRole('button', { name: 'Export' })
    vi.mocked(artifactsApi.list).mockResolvedValue({ items: [{ ...artifact('a-1', 'Context brief', 'context_brief'), exportable: false }], total: 1, limit: 100, offset: 0 })
    fireEvent.click(button)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Export' })).toBeDisabled())
    expect(toast.error).toHaveBeenCalledWith('This artifact is no longer available to export.')
    expect(screen.getByText('Context brief')).toBeInTheDocument()
  })

  it('prevents adding an eleventh calibration draft', async () => {
    renderPage()
    fireEvent.change(await screen.findByLabelText('access_safety_proof'), { target: { value: 'Reviewed' } })
    const add = screen.getByRole('button', { name: 'Add' })
    for (let index = 0; index < 10; index += 1) fireEvent.click(add)

    expect(add).toBeDisabled()
    fireEvent.click(add)
    expect(toast.success).toHaveBeenCalledTimes(10)
    expect(screen.getByRole('button', { name: 'Save (10)' })).toBeEnabled()
  })

  it('filters the list to the generated report type, writes it to the URL, and ignores the stale unfiltered reload', async () => {
    let answerUnfiltered: (value: unknown) => void = () => {}
    let unfilteredCalls = 0
    vi.mocked(artifactsApi.list).mockImplementation(async params => {
      if (params?.artifact_type === 'retrieval_eval_report') {
        return { items: [artifact('r-1', 'Eval report', 'retrieval_eval_report')], total: 1, limit: 100, offset: 0 }
      }
      unfilteredCalls += 1
      if (unfilteredCalls === 1) return { items: [artifact('a-1', 'Context brief', 'context_brief')], total: 1, limit: 100, offset: 0 }
      return new Promise(resolve => { answerUnfiltered = resolve }) as never
    })
    vi.mocked(knowledgeApi.diagnosticsReport).mockResolvedValue({ artifact_id: 'r-1', proposal_id: null, diagnostic_codes: [] } as never)
    renderPage()
    expect(await screen.findByText('Context brief')).toBeInTheDocument()

    fireEvent.change(screen.getByDisplayValue('30'), { target: { value: '0.5' } })
    fireEvent.change(screen.getByDisplayValue('200'), { target: { value: '2000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }))
    expect(knowledgeApi.diagnosticsReport).toHaveBeenCalledWith(expect.objectContaining({ window_days: 1, limit: 1000 }), { spaceId: 'space-1' })

    expect(await screen.findByText('Eval report')).toBeInTheDocument()
    expect(screen.getByTestId('location')).toHaveTextContent('artifact_type=retrieval_eval_report')
    await waitFor(() => expect(unfilteredCalls).toBe(2))

    await act(async () => {
      answerUnfiltered({ items: [artifact('a-1', 'Context brief', 'context_brief'), artifact('r-1', 'Eval report', 'retrieval_eval_report')], total: 2, limit: 100, offset: 0 })
    })
    expect(screen.queryByText('Context brief')).not.toBeInTheDocument()
    expect(screen.getByText('Eval report')).toBeInTheDocument()
  })
})
