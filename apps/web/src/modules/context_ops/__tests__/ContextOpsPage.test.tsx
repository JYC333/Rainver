import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { ContextOpsArtifactSummary, ContextOpsDrilldown, ContextOpsSummary } from '@rainver/protocol'
import ContextOpsPage from '../ContextOpsPage'
import { contextOpsApi, knowledgeApi } from '../../../api/client'

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

let activeSpaceId = 'space-1'
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    activeSpaceId,
    activeSpaceName: 'Space One',
    spaces: [{ id: activeSpaceId, name: 'Test Space', role: 'owner' }],
  }),
}))

vi.mock('../../../core/spaceNav', () => ({
  SpaceLink: ({ to, children, ...props }: { to: string; children: ReactNode }) => (
    <a href={to} {...props}>{children}</a>
  ),
}))

vi.mock('../../../api/client', () => ({
  contextOpsApi: { summary: vi.fn(), drilldown: vi.fn(), reviewCycleRun: vi.fn() },
  knowledgeApi: {
    maintenanceScan: vi.fn(),
    diagnosticsReport: vi.fn(),
    contradictionScan: vi.fn(),
    relationDiscoveryScan: vi.fn(),
    claimCandidatePacket: vi.fn(),
    explain: vi.fn(),
  },
  objectSchemaApi: { suggestionScan: vi.fn() },
}))

const summary: ContextOpsSummary = {
  generated_at: '2026-09-01T00:00:00.000Z',
  space_id: 'space-1',
  owner_user_id: 'user-1',
  window_days: 14,
  index_freshness: {
    object_counts: { note: 2 },
    stale_projection_count: 0,
    source_connected_object_count: 0,
    oldest_indexed_at: null,
    newest_indexed_at: null,
    newest_source_updated_at: null,
  },
  embedding_backlog: {
    total_chunks: 4,
    embedded_chunks: 4,
    missing_embedding_chunks: 0,
    claimed_chunks: 0,
    attempted_chunks: 0,
    missing_by_object_type: {},
  },
  source_policy_warnings: {
    active_source_connections: 0,
    missing_consent_version_count: 0,
    reader_restricted_source_count: 0,
    external_egress_disabled_source_count: 0,
    derived_writes_disabled_source_count: 0,
    warning_counts: {},
  },
  maintenance: { recent_report_count: 1, finding_counts: {}, pending_packet_count: 0, recent_packets: [] },
  diagnostics: {
    recent_report_count: 0,
    diagnostic_code_counts: {},
    latest_report_artifact_id: null,
    latest_generated_at: null,
    trend_metric_deltas: {},
    insufficient_trend_sample: true,
  },
  recent_context_briefs: [],
  retrieval_feedback: { recent_event_count: 0, signal_counts: {}, surface_counts: {}, window_days: 14 },
  memory_provenance: { recent_access_count: 0, context_injection_count: 0, maintenance_scan_count: 0, inspector_available: false },
}

function report(id: string, title: string): ContextOpsArtifactSummary {
  return {
    artifact_id: id,
    artifact_type: 'memory_maintenance_report',
    title,
    created_at: '2026-09-01T00:00:00.000Z',
    surface: null,
    diagnostic_codes: [],
    finding_count: 0,
  }
}

function drilldown(artifacts: ContextOpsArtifactSummary[]): ContextOpsDrilldown {
  return {
    generated_at: '2026-09-01T00:00:00.000Z',
    space_id: 'space-1',
    section: 'maintenance_reports',
    limit: 25,
    truncated: false,
    objects: [],
    sources: [],
    artifacts,
    packets: [],
  }
}

describe('ContextOpsPage drill-down', () => {
  beforeEach(() => {
    activeSpaceId = 'space-1'
    vi.clearAllMocks()
    vi.mocked(contextOpsApi.summary).mockResolvedValue(summary)
  })

  it('ignores a late summary from the previous space', async () => {
    let resolveOld!: (value: ContextOpsSummary) => void
    vi.mocked(contextOpsApi.summary).mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve }))
    const { rerender } = render(<ContextOpsPage />)

    activeSpaceId = 'space-2'
    vi.mocked(contextOpsApi.summary).mockResolvedValue({ ...summary, space_id: activeSpaceId })
    rerender(<ContextOpsPage />)
    expect(await screen.findByText('stale projections')).toBeVisible()
    await act(async () => {
      resolveOld({
        ...summary,
        index_freshness: { ...summary.index_freshness, stale_projection_count: 12345 },
      })
    })
    expect(screen.queryByText('12345')).not.toBeInTheDocument()
  })

  it('uses a valid result count for fractional input in presets and comparisons', async () => {
    const storageKey = 'context_ops.explain_presets.space-1'
    vi.mocked(knowledgeApi.explain).mockResolvedValue({ artifact_id: null } as never)
    render(<ContextOpsPage />)
    fireEvent.change(await screen.findByPlaceholderText('query'), { target: { value: 'test query' } })
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '0.5' } })
    const [targetA, targetB] = screen.getAllByPlaceholderText('Paste an internal identifier')
    fireEvent.change(targetA!, { target: { value: 'target-a' } })
    fireEvent.change(targetB!, { target: { value: 'target-b' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save preset' }))
    const presets = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    localStorage.removeItem(storageKey)
    expect(presets).toEqual([expect.objectContaining({ maxResults: 1 })])

    fireEvent.click(screen.getByRole('button', { name: 'Compare' }))
    await waitFor(() => expect(knowledgeApi.explain).toHaveBeenCalledTimes(2))
    expect(knowledgeApi.explain).toHaveBeenNthCalledWith(1, expect.objectContaining({ max_results: 1 }))
    expect(knowledgeApi.explain).toHaveBeenNthCalledWith(2, expect.objectContaining({ max_results: 1 }))
  })

  it('refreshes the expanded report list after saving an Explain comparison', async () => {
    const reports: ContextOpsArtifactSummary[] = []
    vi.mocked(contextOpsApi.drilldown).mockImplementation(async () => ({
      ...drilldown([...reports]), section: 'explain_reports',
    }))
    vi.mocked(knowledgeApi.explain).mockImplementation(async () => {
      const id = String(reports.length + 1)
      reports.push({ ...report(id, `Explain result ${id}`), artifact_type: 'retrieval_explain_report' })
      return { artifact_id: id } as never
    })
    render(<ContextOpsPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'View saved explain reports' }))
    await waitFor(() => expect(contextOpsApi.drilldown).toHaveBeenCalledTimes(1))
    fireEvent.change(screen.getByPlaceholderText('query'), { target: { value: 'test query' } })
    const [targetA, targetB] = screen.getAllByPlaceholderText('Paste an internal identifier')
    fireEvent.change(targetA!, { target: { value: 'target-a' } })
    fireEvent.change(targetB!, { target: { value: 'target-b' } })
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }))

    expect(await screen.findByText('Explain result 1')).toBeVisible()
    expect(screen.getByText('Explain result 2')).toBeVisible()
    expect(contextOpsApi.drilldown).toHaveBeenCalledTimes(2)
  })

  it('lists the report a scan just created in an already expanded drill-down', async () => {
    const reports = [report('artifact-1', 'Older maintenance report')]
    vi.mocked(contextOpsApi.drilldown).mockImplementation(async () => drilldown([...reports]))
    vi.mocked(knowledgeApi.maintenanceScan).mockImplementation(async () => {
      reports.push(report('artifact-2', 'Fresh maintenance report'))
      return { artifact_id: 'artifact-2', proposal_id: null } as never
    })
    render(<ContextOpsPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Triage maintenance reports & packets' }))
    expect(await screen.findByText('Older maintenance report')).toBeInTheDocument()
    expect(contextOpsApi.drilldown).toHaveBeenCalledWith('maintenance_reports', { limit: 25 })

    fireEvent.click(screen.getByRole('button', { name: 'Run scan' }))

    await waitFor(() => expect(knowledgeApi.maintenanceScan).toHaveBeenCalled())
    expect(await screen.findByText('Fresh maintenance report')).toBeInTheDocument()
    expect(screen.getByText('Older maintenance report')).toBeInTheDocument()
  })
})
