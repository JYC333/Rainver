import { deferred } from './deferred.test-support'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ResearchRunsTab from '../researchArea/ResearchRunsTab'
import { inquiryApi, projectResearchApi, projectsApi } from '../../../api/client'
import { clearTabResidue } from '../../../lib/sessionResidue'
import { REVIEW_ATTENTION_CHANGED_EVENT } from '../../../core/reviewAttention'
import { toast } from 'sonner'
import i18n from '../../../i18n'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user-1' }) }))
vi.mock('../../../api/client', () => ({
  projectsApi: { operations: vi.fn() },
  projectResearchApi: {
    workflows: vi.fn().mockResolvedValue([]),
    checkpoints: vi.fn().mockResolvedValue([]),
    decideCheckpoint: vi.fn(),
    retryOperation: vi.fn(),
    reconcileOperation: vi.fn(),
    cancelOperation: vi.fn(),
  },
  inquiryApi: { listOpenSteps: vi.fn().mockResolvedValue([]), listThreads: vi.fn().mockResolvedValue([]) },
}))

const workflow = {
  id: 'workflow-1', project_id: 'project-1', current_stage: 'screening',
  status: 'active', state_json: { research_question: 'Does batching improve throughput?' },
  primary_thread_id: 'thread-1', started_by_user_id: null, started_run_id: null,
  created_at: '', updated_at: '',
}
const checkpoint = {
  id: 'checkpoint-1', project_id: 'project-1', workflow_id: 'workflow-1', stage_key: 'screening',
  checkpoint_type: 'screening_gate', status: 'pending',
  machine_result_json: { operation_id: 'operation-1', total: 4, relevant: 3, maybe: 1 },
  review: null, user_decision: null, decision_reason: null, decided_by_user_id: null, decided_at: null,
  created_at: '', updated_at: '',
}

function recordsRoute(path: string, revision: number, projectId = 'project-1') {
  return (
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/projects/:projectId/inquiry/records" element={<ResearchRunsTab projectId={projectId} revision={revision} />} />
      </Routes>
    </MemoryRouter>
  )
}

function renderTab(path = '/projects/project-1/inquiry/records?tab=runs') {
  return render(recordsRoute(path, 0))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(projectResearchApi.workflows).mockResolvedValue([workflow] as never)
  vi.mocked(projectResearchApi.checkpoints).mockResolvedValue([checkpoint] as never)
  vi.mocked(inquiryApi.listThreads).mockResolvedValue([{
    id: 'thread-1', space_id: 'space-1', project_id: 'project-1', kind: 'hypothesis', statement: 'Does batching improve throughput?',
    lifecycle_status: 'active', attention_state: 'focused', priority: 0, primary_parent_id: null,
    owner_user_id: null, blocked_reason: null,
    version: 1, created_from: 'user', created_by_user_id: 'user-1', created_at: '', updated_at: '',
  }] as never)
})

/**
 * These rows belong to Research. Do not put them on an Operations page beside
 * Automations, Runs, and alerts.
 */
describe('Research Runs tab', () => {
  const path = '/projects/project-1/inquiry/records?tab=runs'
  const operation = {
    id: 'operation-1', kind: 'research', title: 'Evidence search', status: 'waiting_review',
    progress_json: { workflow_id: 'workflow-1' }, created_at: '', updated_at: '', steps: [], links: [],
  }

  it('reads checkpoints only for the selected workflow', async () => {
    vi.mocked(projectsApi.operations).mockResolvedValue([
      operation,
      { ...operation, id: 'operation-2', progress_json: { workflow_id: 'workflow-2' } },
    ] as never)
    renderTab(path + '&workflow_id=workflow-1')
    expect(await screen.findByText('Does batching improve throughput?')).toBeVisible()
    expect(projectsApi.operations).toHaveBeenCalledExactlyOnceWith('project-1', 'research')
    expect(projectResearchApi.checkpoints).toHaveBeenCalledExactlyOnceWith('project-1', 'workflow-1')
  })

  it('localizes checkpoint usage in the research run', async () => {
    vi.mocked(projectsApi.operations).mockResolvedValue([operation] as never)
    vi.mocked(projectResearchApi.checkpoints).mockResolvedValue([{
      ...checkpoint,
      review: {
        type: 'screening', title: 'Screening results', description: '', decision_scope: 'batch',
        decision_help: '', summary: {}, items: [], item_count: 0, displayed_item_count: 0, truncated: false,
        usage: {
          agent_run_count: 2, completed_agent_run_count: 1, input_tokens: 1234, output_tokens: null,
          total_tokens: null, estimated_cost_usd: 0.0123, cost_known: true, model_names: ['test-model'],
        },
      },
    }] as never)
    await i18n.changeLanguage('zh-CN')
    try {
      const view = renderTab()
      expect(await screen.findByText('处理用量')).toBeVisible()
      expect(screen.getByText('输入词元：1,234')).toBeVisible()
      expect(screen.getByText('输出词元：未上报')).toBeVisible()
      expect(screen.getByText('预计费用：US$0.0123')).toBeVisible()
      view.unmount()
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('shows loading and read failure before retrying the batch', async () => {
    vi.mocked(projectsApi.operations)
      .mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValue([operation] as never)
    renderTab()
    expect(screen.getByText('Loading evidence searches…')).toBeVisible()
    expect(await screen.findByRole('alert')).toHaveTextContent('Network unavailable')
    expect(screen.queryByText('No evidence searches yet.')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Approve screening' })).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('preserves an expanded row and its focus through refresh failure and retry', async () => {
    const refresh = deferred<Awaited<ReturnType<typeof projectsApi.operations>>>()
    vi.mocked(projectsApi.operations).mockResolvedValue([operation] as never)
    vi.mocked(projectResearchApi.checkpoints).mockResolvedValue([])
    const view = renderTab()
    const row = await screen.findByRole('button', { name: /Does batching improve throughput/ })
    row.focus()
    fireEvent.click(row)
    expect(screen.getByRole('button', { name: 'Stop' })).toBeVisible()

    vi.mocked(projectsApi.operations).mockReturnValueOnce(refresh.promise)
    view.rerender(recordsRoute(path, 1))
    expect(screen.getByRole('status')).toHaveTextContent('Loading evidence searches')
    expect(row).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeVisible()

    await act(async () => refresh.reject(new Error('Network unavailable')))
    expect(screen.getByRole('alert')).toHaveTextContent('Network unavailable')
    expect(row).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
    expect(row).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeVisible()
  })

  it.each([401, 403, 404])('discards the previous batch after an Operations %s', async status => {
    vi.mocked(projectsApi.operations).mockResolvedValue([operation] as never)
    const view = renderTab()
    await screen.findByRole('button', { name: 'Approve screening' })
    vi.mocked(projectsApi.operations).mockRejectedValueOnce(Object.assign(new Error('Access unavailable'), { status }))
    view.rerender(recordsRoute(path, 1))

    expect(await screen.findByRole('alert')).toHaveTextContent('Access unavailable')
    expect(screen.queryByText('Does batching improve throughput?')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approve screening' })).not.toBeInTheDocument()
  })

  it('clears the old Project immediately and ignores its pending refresh', async () => {
    const old = deferred<Awaited<ReturnType<typeof projectsApi.operations>>>()
    const next = deferred<Awaited<ReturnType<typeof projectsApi.operations>>>()
    vi.mocked(projectsApi.operations).mockResolvedValueOnce([operation] as never)
      .mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
    const view = renderTab()
    await screen.findByRole('button', { name: 'Approve screening' })
    view.rerender(recordsRoute(path, 1))
    view.rerender(recordsRoute(path, 1, 'project-2'))

    expect(screen.queryByText('Does batching improve throughput?')).not.toBeInTheDocument()
    await act(async () => old.resolve([operation] as never))
    expect(screen.queryByText('Does batching improve throughput?')).not.toBeInTheDocument()
    await act(async () => next.resolve([]))
    expect(screen.getByText('No evidence searches yet.')).toBeVisible()
  })

  it('drops the loaded batch and ignores a pending read when the session is cleared', async () => {
    const refresh = deferred<Awaited<ReturnType<typeof projectsApi.operations>>>()
    vi.mocked(projectsApi.operations).mockResolvedValueOnce([operation] as never)
      .mockReturnValueOnce(refresh.promise)
    const view = renderTab()
    await screen.findByRole('button', { name: 'Approve screening' })
    view.rerender(recordsRoute(path, 1))

    act(() => clearTabResidue())
    expect(screen.queryByText('Does batching improve throughput?')).not.toBeInTheDocument()
    await act(async () => refresh.resolve([operation] as never))
    expect(screen.queryByText('Does batching improve throughput?')).not.toBeInTheDocument()
  })

  it('keeps the row mounted while reading back a checkpoint decision and after review is cleared', async () => {
    const readback = deferred<Awaited<ReturnType<typeof projectResearchApi.checkpoints>>>()
    vi.mocked(projectsApi.operations).mockResolvedValue([operation] as never)
    vi.mocked(projectResearchApi.decideCheckpoint).mockResolvedValue({} as never)
    vi.mocked(projectResearchApi.checkpoints).mockResolvedValueOnce([checkpoint] as never)
      .mockReturnValueOnce(readback.promise)
    renderTab()
    const approve = await screen.findByRole('button', { name: 'Approve screening' })
    const row = screen.getByRole('button', { name: /Does batching improve throughput/ })
    approve.focus()
    fireEvent.click(approve)

    expect(await screen.findByRole('status')).toHaveTextContent('Loading evidence searches')
    expect(approve).toHaveFocus()
    row.focus()
    await act(async () => readback.resolve([]))
    expect(approve).not.toBeInTheDocument()
    expect(row).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeVisible()
  })

  it('keeps the authorized operation visible when a checkpoint read temporarily fails', async () => {
    vi.mocked(projectsApi.operations).mockResolvedValue([operation] as never)
    vi.mocked(projectResearchApi.checkpoints).mockRejectedValueOnce(new Error('Checkpoint unavailable'))
    renderTab()
    expect(await screen.findByRole('alert')).toHaveTextContent('Checkpoint unavailable')
    expect(screen.getByText('Does batching improve throughput?')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Approve screening' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Approve screening' })).toBeVisible()
  })

  it('commits operations and checkpoints together and ignores an older checkpoint batch', async () => {
    const old = deferred<Awaited<ReturnType<typeof projectResearchApi.checkpoints>>>()
    vi.mocked(projectsApi.operations).mockResolvedValue([operation] as never)
    vi.mocked(projectResearchApi.checkpoints).mockReturnValueOnce(old.promise).mockResolvedValue([])
    const view = renderTab()
    await waitFor(() => expect(projectResearchApi.checkpoints).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('Does batching improve throughput?')).not.toBeInTheDocument()

    view.rerender(recordsRoute(path, 1))
    expect(await screen.findByText('Does batching improve throughput?')).toBeVisible()
    await act(async () => old.resolve([checkpoint] as never))
    expect(screen.queryByRole('button', { name: 'Approve screening' })).not.toBeInTheDocument()
  })

  it('keeps a redacted active invocation visible and stoppable without a cached Workflow title', async () => {
    vi.mocked(projectsApi.operations).mockResolvedValue([{
      id: 'redacted-call', kind: 'research', title: 'Research invocation', status: 'active',
      progress_json: { content_withheld: true }, created_at: '', updated_at: '', steps: [], links: [],
    }] as never)
    vi.mocked(projectResearchApi.cancelOperation).mockResolvedValue({ already_terminal: false } as never)
    renderTab()
    fireEvent.click(await screen.findByText('Research invocation'))
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(projectResearchApi.cancelOperation).toHaveBeenCalledWith('project-1', 'redacted-call'))
    expect(screen.queryByText('Does batching improve throughput?')).not.toBeInTheDocument()
    expect(projectResearchApi.checkpoints).not.toHaveBeenCalled()
  })

  it('lists every research Workflow as its own row and lets a pending Checkpoint be decided there', async () => {
    vi.mocked(projectsApi.operations).mockResolvedValue([
      {
        id: 'operation-1', project_id: 'project-1', kind: 'research', title: 'Incremental literature search',
        status: 'waiting_review', progress_json: { workflow_id: 'workflow-1', current_stage: 'screening' },
        created_at: '2026-07-30T22:57:05.000Z', updated_at: '', steps: [],
      },
      {
        id: 'operation-baseline', project_id: 'project-1', kind: 'research', title: 'Initial literature search',
        status: 'completed', progress_json: { workflow_id: 'workflow-1', current_stage: 'complete' },
        created_at: '2026-07-30T20:24:33.000Z', updated_at: '', steps: [],
      },
    ] as never)
    vi.mocked(projectResearchApi.decideCheckpoint).mockResolvedValue({} as never)
    const reviewAttentionChanged = vi.fn()
    window.addEventListener(REVIEW_ATTENTION_CHANGED_EVENT, reviewAttentionChanged)

    renderTab()

    expect(await screen.findAllByText('Does batching improve throughput?')).toHaveLength(2)
    expect(screen.getAllByText('Review needed')).toHaveLength(1)
    // Question/Hypothesis definition lives on the Inquiry page — "New search"
    // routes there first instead of opening a dialog with no Thread to target.
    expect(screen.getByRole('link', { name: /New search/ })).toHaveAttribute('href', '/projects/project-1/inquiry?section=research')

    fireEvent.click(screen.getByRole('button', { name: 'Approve screening' }))
    await waitFor(() => expect(projectResearchApi.decideCheckpoint).toHaveBeenCalledWith(
      'project-1', 'workflow-1', 'checkpoint-1', { decision: 'approved' },
    ))
    expect(toast.dismiss).toHaveBeenCalledWith('research-review:project-1:checkpoint-1')
    await waitFor(() => expect(reviewAttentionChanged).toHaveBeenCalled())
    window.removeEventListener(REVIEW_ATTENTION_CHANGED_EVENT, reviewAttentionChanged)
  })

  it('keeps the research review toast when the checkpoint decision fails', async () => {
    vi.mocked(projectsApi.operations).mockResolvedValue([{
      id: 'operation-1', project_id: 'project-1', kind: 'research', title: 'Initial literature search',
      status: 'waiting_review', progress_json: { workflow_id: 'workflow-1', current_stage: 'screening' },
      created_at: '', updated_at: '', steps: [],
    }] as never)
    vi.mocked(projectResearchApi.decideCheckpoint).mockRejectedValueOnce(new Error('Decision failed'))

    renderTab()

    fireEvent.click(await screen.findByRole('button', { name: 'Approve screening' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Decision failed'))
    expect(toast.dismiss).not.toHaveBeenCalled()
  })

  it('marks the operation an attention item opened', async () => {
    vi.mocked(projectsApi.operations).mockResolvedValue([{
      id: 'operation-1', project_id: 'project-1', kind: 'research', title: 'Initial literature search',
      status: 'waiting_review', progress_json: { workflow_id: 'workflow-1', current_stage: 'screening' },
      created_at: '', updated_at: '', steps: [],
    }] as never)
    renderTab('/projects/project-1/inquiry/records?tab=runs&open=operation-1')
    await screen.findByRole('button', { name: 'Approve screening' })
    expect(document.getElementById('operation-operation-1')?.className).toContain('ring-2')
  })
})
