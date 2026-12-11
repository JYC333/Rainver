import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import DecisionAreaPage from '../DecisionAreaPage'
import KnowledgeReviewPage from '../KnowledgeReviewPage'
import { toast } from 'sonner'
import { agentsApi, decisionCasesApi, experimentsApi, inquiryApi, knowledgeApi, knowledgePromotionApi, notesApi } from '../../../api/client'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

vi.mock('../../../api/client', () => ({
  decisionCasesApi: {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    addOption: vi.fn(),
    addCriterion: vi.fn(),
    score: vi.fn(),
    decide: vi.fn(),
    addCommitment: vi.fn(),
    createDelivery: vi.fn(),
  },
  inquiryApi: {
    listOpenSteps: vi.fn().mockResolvedValue([]), listThreads: vi.fn() },
  agentsApi: { list: vi.fn() },
  experimentsApi: { listDefinitions: vi.fn(), listInterpretations: vi.fn() },
  knowledgeApi: { list: vi.fn() },
  notesApi: { list: vi.fn() },
  knowledgePromotionApi: {
    list: vi.fn(),
    summary: vi.fn(),
    decide: vi.fn(),
    reopen: vi.fn(),
    openPacket: vi.fn(),
    closePacket: vi.fn(),
  },
}))

function renderPage(path: string, element: ReactNode) {
  return render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/projects/:projectId/*" element={element} />
  </Routes></MemoryRouter>)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(decisionCasesApi.list).mockResolvedValue([])
  vi.mocked(inquiryApi.listThreads).mockResolvedValue([])
  vi.mocked(agentsApi.list).mockResolvedValue([])
  vi.mocked(experimentsApi.listDefinitions).mockResolvedValue([])
  vi.mocked(knowledgeApi.list).mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 })
  vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 })
  vi.mocked(knowledgePromotionApi.summary).mockResolvedValue({
    pending: 0, promotion: 0, revalidation: 0, no_impact: 3,
    summary: '3 revalidation results needed no review.',
  })
  vi.mocked(knowledgePromotionApi.openPacket).mockResolvedValue({
    id: 'packet-1', status: 'open', created_at: new Date(0).toISOString(), candidates: [],
  })
})

describe('Decision and Knowledge Review Project surfaces', () => {
  it('renders the Decision Area as a reachable Project route', async () => {
    renderPage('/projects/project-1/decisions', <DecisionAreaPage />)
    expect(await screen.findByRole('heading', { name: 'Decisions' })).toBeInTheDocument()
    await waitFor(() => expect(decisionCasesApi.list).toHaveBeenCalledWith('project-1'))
  })

  it('creates a Decision with selected Inquiry context instead of an entered ID', async () => {
    vi.mocked(inquiryApi.listThreads).mockResolvedValue([{ id: 'thread-1', statement: 'Which market should we enter?' } as never])
    vi.mocked(decisionCasesApi.create).mockResolvedValue({ id: 'decision-1' } as never)
    vi.mocked(decisionCasesApi.get).mockResolvedValue({ id: 'decision-1', source_thread_ids: ['thread-1'] } as never)
    renderPage('/projects/project-1/decisions', <DecisionAreaPage />)

    fireEvent.change(await screen.findByPlaceholderText('Decision title'), { target: { value: 'Market choice' } })
    fireEvent.click(screen.getByLabelText('Which market should we enter?'))
    fireEvent.click(screen.getByRole('button', { name: /New case/ }))

    await waitFor(() => expect(decisionCasesApi.create).toHaveBeenCalledWith('project-1', {
      title: 'Market choice',
      framing: '',
      source_thread_ids: ['thread-1'],
    }))
  })

  it('keeps the latest Case selection when an older request completes late', async () => {
    const first = { id: 'case-x', title: 'Case X', status: 'open' } as never
    const second = { id: 'case-y', title: 'Case Y', status: 'open' } as never
    let resolveFirst!: (row: never) => void
    vi.mocked(decisionCasesApi.list).mockResolvedValue([first, second])
    vi.mocked(decisionCasesApi.get).mockImplementation((_projectId, id) => id === 'case-x'
      ? new Promise(resolve => { resolveFirst = resolve })
      : Promise.resolve(second))
    renderPage('/projects/project-1/decisions', <DecisionAreaPage />)

    fireEvent.click(await screen.findByRole('button', { name: /Case Y/ }))
    await screen.findByRole('heading', { name: 'Case Y' })
    await act(async () => resolveFirst(first))
    expect(screen.getByRole('heading', { name: 'Case Y' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Case X' })).toBeNull()
  })

  it('refreshes the latest selection when a save on another Case completes', async () => {
    const first = { id: 'case-x', title: 'Case X', status: 'open' } as never
    const second = { id: 'case-y', title: 'Case Y', status: 'open' } as never
    let finishSave!: (value: never) => void
    vi.mocked(decisionCasesApi.list).mockResolvedValue([first, second])
    vi.mocked(decisionCasesApi.get).mockImplementation(async (_projectId, id) => id === 'case-x' ? first : second)
    vi.mocked(decisionCasesApi.addOption).mockImplementation(() => new Promise(resolve => { finishSave = resolve }))
    renderPage('/projects/project-1/decisions', <DecisionAreaPage />)

    fireEvent.change(await screen.findByPlaceholderText('Add option'), { target: { value: 'New option' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add option' }))
    fireEvent.click(screen.getByRole('button', { name: /Case Y/ }))
    await screen.findByRole('heading', { name: 'Case Y' })
    await act(async () => finishSave({} as never))
    expect(decisionCasesApi.get).toHaveBeenLastCalledWith('project-1', 'case-y')
    expect(screen.getByRole('heading', { name: 'Case Y' })).toBeInTheDocument()
  })

  it('stays on the Case the person switched to after acting on it, even when ?open= named another', async () => {
    const caseRow = (id: string, title: string) => ({
      id, title, framing: '', status: 'open', options: [], criteria: [], scores: [], commitments: [], source_thread_ids: [],
    })
    vi.mocked(decisionCasesApi.list).mockResolvedValue([caseRow('case-x', 'Case X'), caseRow('case-y', 'Case Y')] as never)
    vi.mocked(decisionCasesApi.get).mockImplementation(async (_projectId, id) => caseRow(id, id === 'case-x' ? 'Case X' : 'Case Y') as never)
    vi.mocked(decisionCasesApi.addOption).mockResolvedValue({} as never)
    renderPage('/projects/project-1/decisions?open=case-x', <DecisionAreaPage />)

    expect(await screen.findByRole('heading', { name: 'Case X' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Case Y/ }))
    expect(await screen.findByRole('heading', { name: 'Case Y' })).toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText('Add option'), { target: { value: 'Option one' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add option' }))
    await waitFor(() => expect(decisionCasesApi.addOption).toHaveBeenCalledWith('project-1', 'case-y', { title: 'Option one' }))
    // The reload after the action follows the selection, not the deep link.
    await waitFor(() => expect(decisionCasesApi.get).toHaveBeenLastCalledWith('project-1', 'case-y'))
    expect(screen.getByRole('heading', { name: 'Case Y' })).toBeInTheDocument()
  })

  it('reports a Next checkpoint that could not be closed instead of doing nothing', async () => {
    vi.mocked(knowledgePromotionApi.closePacket).mockRejectedValue(new Error('This checkpoint was already closed'))
    renderPage('/projects/project-1/knowledge-review', <KnowledgeReviewPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Next checkpoint' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This checkpoint was already closed'))
  })

  it('opens a bounded Knowledge review checkpoint and renders its summary', async () => {
    renderPage('/projects/project-1/knowledge-review', <KnowledgeReviewPage />)
    expect(await screen.findByText('3 revalidation results needed no review.')).toBeInTheDocument()
    expect(knowledgePromotionApi.openPacket).toHaveBeenCalledWith('project-1', 10)
  })

  it('selects Knowledge extraction source and Agent by name', async () => {
    vi.mocked(inquiryApi.listThreads).mockResolvedValue([{ id: 'thread-1', kind: 'question', statement: 'What changed?' } as never])
    vi.mocked(agentsApi.list).mockResolvedValue([{ id: 'agent-1', name: 'Knowledge curator', status: 'active', current_version_id: 'v1', runtime_key: 'opencode' } as never])
    renderPage('/projects/project-1/knowledge-review', <KnowledgeReviewPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Extraction source' }))
    expect(await screen.findByRole('option', { name: 'Question · What changed?' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Extraction agent' }))
    expect(await screen.findByRole('option', { name: 'Knowledge curator · opencode' })).toBeInTheDocument()
    expect(screen.queryByPlaceholderText(/Source ID|Agent ID/i)).not.toBeInTheDocument()
  })
})
