// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { ProjectResearchReport } from '../../types/api'
import { latestReadableResearchReport } from './researchReports'

const report = (overrides: Partial<ProjectResearchReport> = {}): ProjectResearchReport => ({
  id: 'report-1', project_id: 'project-1', workflow_id: 'workflow-1', operation_id: 'operation-1', synthesis_run_id: 'run-1',
  run_kind: 'baseline', research_question: 'Question A', research_question_version: 1, status: 'awaiting_review',
  created_at: '2026-07-18T10:00:00Z', updated_at: '2026-07-18T10:00:00Z', ...overrides,
})

describe('latestReadableResearchReport', () => {
  it('prefers the newest readable report and keeps the first on a tie', () => {
    const latest = report({ id: 'latest', status: 'complete' })
    expect(latestReadableResearchReport([
      report({ id: 'older', created_at: '2026-07-17T00:00:00Z' }),
      latest,
      report({ id: 'tied' }),
      report({ id: 'rejected', status: 'rejected', created_at: '2026-07-19T00:00:00Z' }),
    ])).toBe(latest)
  })

  it('uses the newest rejected report only when no readable report exists', () => {
    const latest = report({ id: 'newer', status: 'rejected', created_at: '2026-07-19T00:00:00Z' })
    expect(latestReadableResearchReport([
      report({ id: 'older', status: 'rejected', created_at: '2026-07-17T00:00:00Z' }),
      latest,
    ])).toBe(latest)
  })

  it('returns null when there are no reports', () => {
    expect(latestReadableResearchReport([])).toBeNull()
  })
})
