import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import MemoriesPage from '../MemoriesPage'
import type { Memory } from '../../../types/api'
import { agentsApi, allSpacesApi, knowledgeApi, memoryApi, spacesApi } from '../../../api/client'
import i18n from '../../../i18n'

let activeSpaceId: string | null = 'space-1'
const toastCalls: string[] = []
vi.mock('sonner', () => {
  const toast = Object.assign(
    (message: string) => { toastCalls.push(message) },
    { success: vi.fn(), error: vi.fn(), message: vi.fn() },
  )
  return { toast }
})

// ADR 0003 §2/§3: the Agent writes without asking, so the page is where that
// is read afterwards — and archiving your own entry is one request, not a
// proposal you file with yourself.
describe('MemoriesPage, memory an Agent wrote', () => {
  beforeEach(() => {
    activeSpaceId = 'space-1'
    vi.clearAllMocks()
    toastCalls.length = 0
    vi.mocked(memoryApi.list).mockResolvedValue({ items: [memoryRow()], limit: 50, offset: 0, total: 1 })
    vi.mocked(spacesApi.getRetrievalSettings).mockResolvedValue(baseSettings)
    vi.mocked(agentsApi.list).mockResolvedValue([{ id: 'agent-1', name: 'Research Agent' }] as never)
  })

  it('over all Spaces changes, searches and proposes in the Space of each entry or the one chosen', async () => {
    activeSpaceId = null
    vi.mocked(allSpacesApi.list).mockResolvedValue({ items: [memoryRow({ id: 'theirs', space_id: 'space-2', title: 'Lab rule' })], total: 1, limit: 50, offset: 0, has_more: false,
      spaces: [{ space_id: 'space-1', status: 'ok', total: 0 }, { space_id: 'space-2', status: 'ok', total: 1 }] })
    vi.mocked(memoryApi.delete).mockResolvedValue(memoryRow({ id: 'theirs', space_id: 'space-2', status: 'archived' }))
    renderPage()
    expect(await screen.findByText('Lab rule')).toBeInTheDocument()
    expect(memoryApi.list).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Archive Lab rule' }))
    await waitFor(() => expect(memoryApi.delete).toHaveBeenCalledWith('theirs', undefined, { spaceId: 'space-2' }))

    type Result = Awaited<ReturnType<typeof memoryApi.retrievalSearch>>
    vi.mocked(memoryApi.retrievalSearch).mockImplementation(async (_query, options) => {
      if (options?.spaceId === 'space-1') throw new Error('offline')
      return { items: [{ object_type: 'memory_entry', object_id: 'found', title: 'Found in Lab', score: 0.5, matched_fields: [], evidence: { kind: 'text' } }] } as unknown as Result
    })
    fireEvent.change(screen.getByPlaceholderText('Search memory…'), { target: { value: 'rule' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(await screen.findByText('Found in Lab')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Mine')

    // Nothing is proposed until a Space is named.
    expect(screen.getByRole('button', { name: 'Submit proposal' })).toBeDisabled()
  })

  it('shows loading before reporting an empty memory list', async () => {
    type Page = Awaited<ReturnType<typeof memoryApi.list>>
    let finish!: (page: Page) => void
    vi.mocked(memoryApi.list).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    renderPage()

    expect(screen.getByText('Loading memories…')).toBeInTheDocument()
    expect(screen.queryByText('No active memories.')).not.toBeInTheDocument()
    await act(async () => finish({ items: [], limit: 50, offset: 0, total: 0 }))
    expect(screen.queryByText('Loading memories…')).not.toBeInTheDocument()
    expect(screen.getByText('No active memories.')).toBeInTheDocument()
  })

  it('keeps search cleared when a pending result arrives', async () => {
    type Result = Awaited<ReturnType<typeof memoryApi.retrievalSearch>>
    const empty = { items: [], total: 0 } as Result
    let finish!: (result: Result) => void
    vi.mocked(memoryApi.retrievalSearch).mockResolvedValueOnce(empty)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    renderPage()
    const input = await screen.findByPlaceholderText('Search memory…')
    fireEvent.change(input, { target: { value: 'first' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    const clear = await screen.findByRole('button', { name: 'Clear' })
    fireEvent.change(input, { target: { value: 'second' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    fireEvent.click(clear)

    await act(async () => finish(empty))
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
    expect(input).toHaveValue('')
    expect(screen.getByText('Meeting times')).toBeInTheDocument()
  })

  it('discards the previous space’s search when the space changes', async () => {
    type Result = Awaited<ReturnType<typeof memoryApi.retrievalSearch>>
    const empty = { items: [], total: 0 } as Result
    let finish!: (result: Result) => void
    vi.mocked(memoryApi.retrievalSearch).mockResolvedValueOnce(empty)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const page = <MemoryRouter><MemoriesPage /></MemoryRouter>
    const { rerender } = render(page)
    const input = await screen.findByPlaceholderText('Search memory…')
    fireEvent.change(input, { target: { value: 'first' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    await screen.findByRole('button', { name: 'Clear' })
    fireEvent.change(input, { target: { value: 'second' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))

    activeSpaceId = 'space-2'
    rerender(<MemoryRouter><MemoriesPage /></MemoryRouter>)
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
    await act(async () => finish(empty))
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
    expect(screen.getByPlaceholderText('Search memory…')).toHaveValue('')
    expect(await screen.findByText('Meeting times')).toBeInTheDocument()
  })

  it('asks for what the Agents wrote, and marks those rows', async () => {
    renderPage()

    expect(await screen.findByText('Meeting times')).toBeInTheDocument()
    expect(await screen.findByText('Research Agent')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Written by an Agent' }))
    await waitFor(() => {
      expect(memoryApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ created_by: 'agent' }), expect.objectContaining({ spaceId: 'space-1' }))
    })
  })

  it('filters Agent memory by the selected Agent', async () => {
    renderPage('/memory?scope=agent')

    fireEvent.click(await screen.findByRole('button', { name: 'Filter memory by Agent' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Research Agent' }))

    await waitFor(() => {
      expect(memoryApi.list).toHaveBeenLastCalledWith(expect.objectContaining({
        scope: 'agent',
        agent_id: 'agent-1',
      }), expect.objectContaining({ spaceId: 'space-1' }))
    })
  })

  it('pages through more than one page of entries and starts again from the first page on a new filter', async () => {
    vi.mocked(memoryApi.list).mockResolvedValue({ items: [memoryRow()], limit: 50, offset: 0, total: 120 })
    renderPage()

    expect(await screen.findByText('1–50 of 120')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await waitFor(() => {
      expect(memoryApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 50, offset: 50 }), expect.objectContaining({ spaceId: 'space-1' }))
    })

    fireEvent.click(screen.getByRole('button', { name: 'Written by an Agent' }))
    await waitFor(() => {
      expect(memoryApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ created_by: 'agent', offset: 0 }), expect.objectContaining({ spaceId: 'space-1' }))
    })
  })

  it('retries the first page when a filter change fails from a later page', async () => {
    const page = { items: [memoryRow()], limit: 50, offset: 0, total: 120 }
    let finish!: (result: typeof page) => void
    vi.mocked(memoryApi.list)
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ ...page, offset: 50 })
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    renderPage()
    await screen.findByText('1–50 of 120')
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await screen.findByText('51–100 of 120')
    fireEvent.click(screen.getByRole('button', { name: 'Written by an Agent' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(screen.getByText('Loading memories…')).toBeInTheDocument()
    expect(screen.queryByText('No active memories.')).not.toBeInTheDocument()
    await act(async () => finish(page))
    expect(await screen.findByText('1–50 of 120')).toBeInTheDocument()
    expect(memoryApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ created_by: 'agent', offset: 0 }), expect.objectContaining({ spaceId: 'space-1' }))
  })

  it('refreshes the current filter after an archive finishes', async () => {
    type Result = Awaited<ReturnType<typeof memoryApi.delete>>
    let finish!: (result: Result) => void
    vi.mocked(memoryApi.delete).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    type Page = Awaited<ReturnType<typeof memoryApi.list>>
    let finishRefresh!: (page: Page) => void
    renderPage()
    const archive = await screen.findByRole('button', { name: 'Archive Meeting times' })
    fireEvent.click(archive)
    expect(archive).toBeDisabled()
    fireEvent.click(archive)
    expect(memoryApi.delete).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Written by an Agent' }))
    await waitFor(() => expect(memoryApi.list).toHaveBeenCalledTimes(2))

    vi.mocked(memoryApi.list).mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve }))
    await act(async () => finish(memoryRow({ status: 'archived' })))
    expect(memoryApi.list).toHaveBeenCalledTimes(3)
    expect(memoryApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ created_by: 'agent' }), expect.objectContaining({ spaceId: 'space-1' }))
    const refreshingArchive = screen.getByRole('button', { name: 'Archive Meeting times' })
    expect(refreshingArchive).toBeDisabled()
    fireEvent.click(refreshingArchive)
    expect(memoryApi.delete).toHaveBeenCalledTimes(1)
    await act(async () => finishRefresh({ items: [memoryRow()], limit: 50, offset: 0, total: 1 }))
    expect(await screen.findByRole('button', { name: 'Archive Meeting times' })).toBeEnabled()
  })

  it('carries a paused session straight into the list', async () => {
    renderPage('/memory?session=session-1')

    await waitFor(() => {
      expect(memoryApi.list).toHaveBeenCalledWith(expect.objectContaining({ session: 'session-1' }), expect.objectContaining({ spaceId: 'space-1' }))
    })
    expect(await screen.findByText('One conversation')).toBeInTheDocument()
  })

  it('carries a paused turn into the list', async () => {
    renderPage('/memory?run=run-1')

    await waitFor(() => {
      expect(memoryApi.list).toHaveBeenCalledWith(expect.objectContaining({ run: 'run-1' }), expect.objectContaining({ spaceId: 'space-1' }))
    })
    expect(await screen.findByText('One Agent turn')).toBeInTheDocument()
  })

  it('archives the caller\'s own entry outright and restores an archived one', async () => {
    vi.mocked(memoryApi.delete).mockResolvedValue(memoryRow({ status: 'archived' }) as never)
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Archive Meeting times' }))
    await waitFor(() => { expect(memoryApi.delete).toHaveBeenCalledWith('memory-1', undefined, { spaceId: 'space-1' }) })
    // Not "proposal submitted": the server archived it.
    expect(toastCalls).toContain('Archived')

    vi.mocked(memoryApi.list).mockResolvedValue({
      items: [memoryRow({ status: 'archived' })], limit: 50, offset: 0, total: 1,
    })
    renderPage('/memory?status=archived')
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }))
    await waitFor(() => { expect(memoryApi.restore).toHaveBeenCalledWith('memory-1', undefined, { spaceId: 'space-1' }) })
  })

  it('ignores a slower answer for a filter that is no longer selected', async () => {
    let finishFirst!: (page: Awaited<ReturnType<typeof memoryApi.list>>) => void
    vi.mocked(memoryApi.list)
      .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve }))
      .mockResolvedValueOnce({ items: [memoryRow({ id: 'memory-2', title: 'Agent note' })], limit: 50, offset: 0, total: 1 })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Written by an Agent' }))
    expect(await screen.findByText('Agent note')).toBeInTheDocument()

    await act(async () => { finishFirst({ items: [memoryRow({ title: 'Stale note' })], limit: 50, offset: 0, total: 1 }) })
    expect(screen.queryByText('Stale note')).not.toBeInTheDocument()
    expect(screen.getByText('Agent note')).toBeInTheDocument()
  })

  it('reads in Chinese, keeping the entry itself as written', async () => {
    await i18n.changeLanguage('zh-CN')
    try {
      renderPage()

      expect(await screen.findByRole('heading', { name: '记忆' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '由智能体写入' })).toBeInTheDocument()
      expect(await screen.findByText('Meeting times')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '归档《Meeting times》' })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: '创建时间' })).toBeInTheDocument()
      expect(screen.getByText(/2026年8月2[56]日/)).toBeInTheDocument()
      expect(screen.getByText('0.5')).toBeInTheDocument()
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('still says a proposal was submitted for someone else\'s entry', async () => {
    vi.mocked(memoryApi.delete).mockResolvedValue({ id: 'proposal-1', proposal_type: 'memory_archive' } as never)
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Archive Meeting times' }))
    await waitFor(() => { expect(toastCalls).toContain('Archive proposal submitted') })
  })
})

vi.mock('../../../contexts/AuthContext', () => ({
  useAuth: () => ({ currentUser: { id: 'user-1' } }),
}))

vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    activeSpaceId,
    activeSpaceName: 'Space One',
    userId: 'user-1',
    spaces: [{ id: 'space-1', name: 'Mine', type: 'personal' }, { id: 'space-2', name: 'Lab', type: 'team' }],
  }),
}))

vi.mock('../../../core/spaceNav', () => ({
  SpaceLink: ({ to, children, ...props }: { to: string; children: ReactNode }) => (
    <a href={to} {...props}>{children}</a>
  ),
}))

vi.mock('../../../api/client', () => ({
  allSpacesApi: { list: vi.fn() },
  memoryApi: {
    list: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
    restore: vi.fn(),
    versions: vi.fn(),
    retrievalSearch: vi.fn(),
    feedback: vi.fn(),
    maintenanceScan: vi.fn(),
    accessLogs: vi.fn(),
  },
  spacesApi: {
    getRetrievalSettings: vi.fn(),
  },
  knowledgeApi: {
    claimCandidatePacket: vi.fn(),
  },
  agentsApi: {
    list: vi.fn(),
  },
}))

const disabledRankingMechanic = {
  state: 'disabled',
  calibration_artifact_id: null,
  shipped_at: null,
  eval_gate: {
    status: 'not_run',
    metric: null,
    value: null,
    threshold: 0,
    checked_at: null,
  },
} as const

const baseSettings = {
  space_id: 'space-1',
  default_search_mode: 'hybrid',
  rerank_enabled: false,
  query_rewrite_enabled: false,
  query_rewrite_default: false,
  use_query_cache: true,
  include_trace: false,
  external_egress_enabled: true,
  retrieval_tool_mode: 'off',
  context_ops_review_mode: 'admins',
  context_ops_scan_mode: 'admins',
  embedding_dimensions: 2560,
  max_results_default: 50,
  ranking_config: {
    version: 1,
    eval_gate: {
      min_primary_metric_delta: 0,
      required_evidence_artifacts: 1,
    },
    mechanics: {
      visible_edge_backlink: disabledRankingMechanic,
      candidate_owned_salience: disabledRankingMechanic,
      richer_dedup: disabledRankingMechanic,
      autocut: disabledRankingMechanic,
      semantic_results_cache: disabledRankingMechanic,
    },
  },
  created_at: '2026-06-26T00:00:00.000Z',
  updated_at: '2026-06-26T00:00:00.000Z',
} as const

function renderPage(entry = '/memory?project_id=project-1') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <MemoriesPage />
    </MemoryRouter>,
  )
}

function memoryRow(over: Record<string, unknown> = {}) {
  return {
    id: 'memory-1',
    space_id: 'space-1',
    owner_user_id: 'user-1',
    title: 'Meeting times',
    content: 'Prefers morning meetings',
    type: 'semantic',
    scope: 'user',
    namespace: 'user.default',
    status: 'active',
    visibility: 'private',
    access_level: 'full',
    confidence: 1,
    importance: 0.5,
    created_by: 'agent:agent-1',
    agent_id: 'agent-1',
    version: 1,
    tags: null,
    created_at: '2026-08-26T00:00:00.000Z',
    updated_at: '2026-08-26T00:00:00.000Z',
    deleted_at: null,
    ...over,
  } as Memory
}

describe('MemoriesPage maintenance UI', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(memoryApi.list).mockResolvedValue({ items: [], limit: 50, offset: 0, total: 0 })
    vi.mocked(memoryApi.create).mockResolvedValue({ id: 'proposal-1' } as never)
    vi.mocked(memoryApi.maintenanceScan).mockResolvedValue({
      findings: [],
      counts: { duplicate: 0, stale: 0, thin: 0, contradiction: 0 },
      candidate_limit: 500,
      candidates_examined: 0,
      scanned: 0,
      truncated: false,
      artifact_id: 'report-artifact-1',
      proposal_id: 'maintenance-proposal-1',
      access_safety: {},
    })
    vi.mocked(knowledgeApi.claimCandidatePacket).mockResolvedValue({
      artifact_id: 'claim-packet-artifact-1',
      proposal_id: 'claim-packet-proposal-1',
      candidate_count: 1,
      source_artifact_count: 1,
      generated_child_proposal_count: 0,
    })
    vi.mocked(spacesApi.getRetrievalSettings).mockResolvedValue(baseSettings)
    vi.mocked(agentsApi.list).mockResolvedValue([])
  })

  it('keeps space_ops unavailable when shared review is private_only', async () => {
    vi.mocked(spacesApi.getRetrievalSettings).mockResolvedValue({
      ...baseSettings,
      context_ops_review_mode: 'private_only',
    })

    renderPage()

    expect(await screen.findByText(/space_ops review is disabled/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'private' }))

    expect(screen.queryByRole('button', { name: 'space_ops' })).not.toBeInTheDocument()
  })

  it('prevents duplicate proposal submissions and keeps the draft available after failure', async () => {
    let fail!: (error: Error) => void
    vi.mocked(memoryApi.create).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    renderPage()
    const title = screen.getByPlaceholderText('Short title…')
    fireEvent.change(title, { target: { value: 'Project convention' } })
    fireEvent.change(screen.getByPlaceholderText('Memory content…'), { target: { value: 'Use the checklist.' } })
    const submit = screen.getByRole('button', { name: 'Submit proposal' })
    fireEvent.click(submit)
    expect(submit).toBeDisabled()
    fireEvent.click(submit)
    expect(memoryApi.create).toHaveBeenCalledTimes(1)

    await act(async () => fail(new Error('Unavailable')))
    expect(submit).toBeEnabled()
    expect(title).toHaveValue('Project convention')
    fireEvent.click(submit)
    await waitFor(() => expect(title).toHaveValue(''))
    expect(memoryApi.create).toHaveBeenCalledTimes(2)
  })

  it('derives Memory scope from the project context instead of exposing a scope picker', async () => {
    renderPage()

    expect(screen.queryByText('Scope')).not.toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText('Short title…'), { target: { value: 'Project convention' } })
    fireEvent.change(screen.getByPlaceholderText('Memory content…'), { target: { value: 'Use the shared review checklist.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit proposal' }))

    await waitFor(() => {
      expect(memoryApi.create).toHaveBeenCalledWith({
        title: 'Project convention',
        content: 'Use the shared review checklist.',
        type: 'semantic',
        namespace: 'user.default',
        project_id: 'project-1',
      }, undefined, { spaceId: 'space-1' })
    })
  })

  it('counts a scan in Chinese', async () => {
    vi.mocked(memoryApi.maintenanceScan).mockResolvedValueOnce({
      findings: [],
      counts: { duplicate: 0, stale: 0, thin: 0, contradiction: 0 },
      candidate_limit: 500,
      candidates_examined: 3,
      scanned: 3,
      truncated: false,
      artifact_id: 'report-artifact-1',
      proposal_id: null,
      access_safety: {},
    } as never)
    await i18n.changeLanguage('zh-CN')
    try {
      renderPage()
      fireEvent.click(await screen.findByRole('button', { name: '扫描' }))
      expect(await screen.findByText('已扫描 3 条')).toBeInTheDocument()
      expect(screen.getByText('已完成')).toBeInTheDocument()
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('runs a project-filtered maintenance scan and creates a claim candidate packet from the report', async () => {
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: /scan/i }))

    await waitFor(() => {
      expect(memoryApi.maintenanceScan).toHaveBeenCalledWith(expect.objectContaining({
        project_id: 'project-1',
        review_scope: 'private',
      }), expect.objectContaining({ spaceId: 'space-1' }))
    })
    fireEvent.click(await screen.findByRole('button', { name: /claim packet/i }))

    await waitFor(() => {
      expect(knowledgeApi.claimCandidatePacket).toHaveBeenCalledWith({
        source_artifact_ids: ['report-artifact-1'],
        review_scope: 'private',
      }, expect.objectContaining({ spaceId: 'space-1' }))
    })
    expect(await screen.findByText('Open claim packet proposal')).toBeInTheDocument()
  })

})
