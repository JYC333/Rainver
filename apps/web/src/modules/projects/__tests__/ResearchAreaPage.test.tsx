import { type ReactNode } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ResearchAreaPage from '../DeepResearchAreaPage'
import i18n from '../../../i18n'
import { deferred } from './deferred.test-support'
import { toast } from 'sonner'
import { ApiRequestError, projectResearchApi, projectsApi } from '../../../api/client'
import type { Project, ResearchReadingList, ResearchArea } from '../../../types/api'

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), dismiss: vi.fn() },
}))
vi.mock('../../../core/spaceNav', async () => {
  const { Link } = await import('react-router-dom')
  return {
    useSpaceNavigate: () => vi.fn(),
    SpaceLink: ({ to, children, ...props }: { to: string; children: ReactNode }) => <Link to={to} {...props}>{children}</Link>,
  }
})

vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: 'space-1', activeSpaceName: 'Space One' }),
}))
vi.mock('../../../contexts/AuthContext', () => ({
  useAuth: () => ({ currentUser: { id: 'user-1' } }),
}))

vi.mock('../ProjectResearchStandingPanel', () => ({
  ProjectResearchStandingPanel: () => <div>Standing overview</div>,
}))
vi.mock('../../../api/client', () => ({
  ApiRequestError: class ApiRequestError extends Error {
    constructor(message: string, readonly status: number) { super(message) }
  },
  projectResearchApi: {
    reportPage:vi.fn(),initializeArea: vi.fn(), area: vi.fn(), readingList: vi.fn(),
    updateEvidenceCard: vi.fn(), createChecklistItem: vi.fn(), updateChecklistItem: vi.fn(), deleteChecklistItem: vi.fn(),
    askAi: vi.fn(), generateReportSnapshot: vi.fn(),
    workflows: vi.fn(), evidenceMatrix: vi.fn(), reports: vi.fn(), scanSummaries: vi.fn(),
    checkpoints: vi.fn(),
  },
  notesApi: { list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), jot: vi.fn(), linkingTo: vi.fn() },
  projectsApi: { get: vi.fn(), updateCorpusItem: vi.fn(), operations: vi.fn() },
  inquiryApi: {
    listOpenSteps: vi.fn().mockResolvedValue([]), listThreads: vi.fn() },
  sourcesApi: { channels: vi.fn(), projectSourceBindings: vi.fn(), projectItems: vi.fn() },
  providersApi: { usable: vi.fn(), vendors: vi.fn() },
}))

const area = {
  notes_collection_id: 'col-1',
  notes: [],
  checklist: [{ id: 'task-1', text: 'Check evidence', status: 'open', sort_order: 0, origin: 'agent', origin_run_id: 'run-1', created_at: '2026-07-19T00:00:00.000Z', updated_at: '2026-07-19T00:00:00.000Z' }],
  reports: [{ id: 'report-1', research_question: 'How?', research_question_version: 1, status: 'awaiting_review', run_kind: 'baseline', created_at: '2026-07-19T00:00:00.000Z' }],
} as ResearchArea
const reading = {
  items: [{ id: 'corpus-1', source_item_id: 'source-1', triage_status: 'relevant', read_status: 'unread', source_item: { title: 'Paper one', excerpt: 'Evidence excerpt' }, evidence_card: { why_md: 'Relevant', how_md: 'Trial', what_md: 'Result', stance: null } }],
  total: 1, limit: 50, offset: 0,
} as unknown as ResearchReadingList

describe('ResearchAreaPage', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
    vi.clearAllMocks()
    window.localStorage.clear()
    const api = await import('../../../api/client')
    vi.mocked(api.projectsApi.get).mockResolvedValue({ id: 'project-1', name: 'Study', current_focus: 'How?' } as Project)
    vi.mocked(projectResearchApi.initializeArea).mockResolvedValue(area)
    vi.mocked(projectResearchApi.area).mockResolvedValue(area)
    vi.mocked(projectResearchApi.reportPage).mockResolvedValue({items:area.reports,next_cursor:null} as never)
    vi.mocked(projectResearchApi.readingList).mockResolvedValue(reading)
    vi.mocked(projectResearchApi.updateChecklistItem).mockImplementation(async (_projectId, _itemId, body) => ({ ...area.checklist[0], ...body }))
    vi.mocked(projectResearchApi.generateReportSnapshot).mockResolvedValue({ id: 'operation-1' } as never)
    vi.mocked(api.providersApi.usable).mockResolvedValue([{ id: 'provider-1', name: 'Provider', enabled: true }] as never)
    vi.mocked(api.providersApi.vendors).mockResolvedValue([])
    vi.mocked(api.notesApi.linkingTo).mockResolvedValue([])
    vi.mocked(projectResearchApi.workflows).mockResolvedValue([])
    vi.mocked(projectResearchApi.evidenceMatrix).mockResolvedValue([])
    vi.mocked(projectResearchApi.reports).mockResolvedValue([])
    vi.mocked(projectResearchApi.scanSummaries).mockResolvedValue([])
    vi.mocked(projectResearchApi.checkpoints).mockResolvedValue([])
    vi.mocked(api.projectsApi.operations).mockResolvedValue([])
    vi.mocked(api.inquiryApi.listThreads).mockResolvedValue([])
    vi.mocked(api.sourcesApi.channels).mockResolvedValue([])
    vi.mocked(api.sourcesApi.projectSourceBindings).mockResolvedValue([])
    vi.mocked(api.sourcesApi.projectItems).mockResolvedValue({ items: [], total: 0, limit: 5, offset: 0 })
  })

  function renderPage(search = '?tab=reading') {
    render(
      <MemoryRouter initialEntries={[`/projects/project-1/inquiry/records${search}`]}>
        <Routes><Route path="/projects/:projectId/inquiry/records" element={<ResearchAreaPage />} /></Routes>
      </MemoryRouter>,
    )
  }

  /**
   * There is no Notebook tab. Notes are a Project-level surface. Do not add
   * a second door to them here.
   */
  it('has no Notebook tab and links to the Project notes surface instead', async () => {
    renderPage()
    expect(await screen.findByRole('tab', { name: /Reading List/ })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: /Notebook/ })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Notes/ })).toHaveAttribute('href', '/projects/project-1/notes')
  })

  it('keeps corpus review, checklist, and report snapshot actions in area tabs', async () => {
    renderPage()
    // Standing discovery is the Area's landing view; the documents sit beside
    // it in the same tab bar rather than on a page of their own.
    await userEvent.click(await screen.findByRole('tab', { name: /Reading List/ }))
    expect(await screen.findByText('Paper one')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('tab', { name: /Checklist/ }))
    expect(await screen.findByText('Check evidence')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('tab', { name: /Reports/ }))
    await userEvent.click(screen.getByRole('button', { name: /Generate new snapshot/ }))
    await waitFor(() => expect(projectResearchApi.generateReportSnapshot).toHaveBeenCalledWith('project-1'))
  })

  it('keeps both checklist items done when two toggles overlap', async () => {
    const api = await import('../../../api/client')
    const second = { ...area.checklist[0]!, id: 'task-2', text: 'Compare methods', sort_order: 1 }
    const twoItems = { ...area, checklist: [area.checklist[0]!, second] } as ResearchArea
    vi.mocked(api.projectResearchApi.area).mockResolvedValue(twoItems)
    vi.mocked(api.projectResearchApi.initializeArea).mockResolvedValue(twoItems)
    const answers: Array<() => void> = []
    vi.mocked(projectResearchApi.updateChecklistItem).mockImplementation((_projectId, itemId, body) => new Promise(resolve => {
      const item = twoItems.checklist.find(entry => entry.id === itemId)!
      answers.push(() => resolve({ ...item, ...body }))
    }))
    renderPage()

    await userEvent.click(await screen.findByRole('tab', { name: /Checklist/ }))
    await screen.findByText('Check evidence')
    const done = () => screen.getByRole('region', { name: 'Done checklist items' })
    fireEvent.click(screen.getByRole('button', { name: 'Mark Check evidence done' }))
    fireEvent.click(screen.getByRole('button', { name: 'Mark Compare methods done' }))
    await waitFor(() => expect(answers).toHaveLength(2))
    answers.forEach(answer => answer())

    // Each answer is applied to the list as it is then, not to the list each
    // request started from: the first one stays done when the second lands.
    await waitFor(() => expect(within(done()).getByText('Compare methods')).toBeInTheDocument())
    expect(within(done()).getByText('Check evidence')).toBeInTheDocument()
  })

  it.each([
    ['runs', projectsApi.operations, 'No evidence searches yet.'],
    ['reading', projectResearchApi.readingList, 'Paper one'],
    ['reports', projectResearchApi.reportPage, 'How?'],
    ['checklist', projectResearchApi.area, 'Check evidence'],
  ] as const)('refreshes the active %s tab', async (tab, read, content) => {
    renderPage(`?tab=${tab}`)
    await screen.findByText(content)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByText(content)
    expect(read).toHaveBeenCalledTimes(2)
    if (tab !== 'checklist') expect(projectResearchApi.area).not.toHaveBeenCalled()
  })

  it('requests the selected workflow before paginating and resets when clearing the filter', async () => {
    vi.mocked(projectResearchApi.reportPage).mockResolvedValueOnce({ items: [], next_cursor: null })
    renderPage('?tab=reports&workflow_id=workflow-1')
    expect(await screen.findByText('No report snapshots')).toBeVisible()
    expect(projectResearchApi.reportPage).toHaveBeenLastCalledWith('project-1', undefined, 'workflow-1')
    fireEvent.click(screen.getByRole('button', { name: 'Show all workflows' }))
    expect(await screen.findByText('How?')).toBeVisible()
    expect(projectResearchApi.reportPage).toHaveBeenLastCalledWith('project-1', undefined, undefined)
  })

  it('ignores a report page that arrives after a refresh replaced the list', async () => {
    const pending = deferred<Awaited<ReturnType<typeof projectResearchApi.reportPage>>>()
    const report = area.reports[0]!
    vi.mocked(projectResearchApi.reportPage)
      .mockResolvedValueOnce({ items: [report], next_cursor: 'next' } as never)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ items: [{ ...report, research_question: 'New reports' }], next_cursor: null } as never)
    renderPage('?tab=reports&workflow_id=workflow-1')
    fireEvent.click(await screen.findByRole('button', { name: 'More reports' }))
    expect(projectResearchApi.reportPage).toHaveBeenLastCalledWith('project-1', 'next', 'workflow-1')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText('New reports')).toBeVisible()
    await act(async () => pending.resolve({
      items: [{ ...report, id: 'stale-report', research_question: 'Old report page' }],
      next_cursor: null,
    } as never))
    expect(screen.queryByText('Old report page')).not.toBeInTheDocument()
  })

  it('uses the same missing-area behavior on first load and refresh', async () => {
    vi.mocked(projectResearchApi.area).mockRejectedValue(new ApiRequestError('Area missing', 404))
    renderPage('?tab=checklist')
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(projectResearchApi.area).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('tab', { name: 'Checklist' })).toBeVisible()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('does not disguise server failures as an uninitialized area', async () => {
    vi.mocked(projectResearchApi.area).mockRejectedValue(new ApiRequestError('service unavailable', 503))
    renderPage('?tab=checklist')
    expect(await screen.findByText('Research Area unavailable')).toBeInTheDocument()
    expect(screen.queryByText('Research Area not initialized')).not.toBeInTheDocument()
  })
})
