// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { ProjectOperation } from '../../types/api'
import { researchFailurePresentation } from './researchFailurePresentation'

const operation = (status: ProjectOperation['status'], createdAt: string, progress: Record<string, unknown> = {}): ProjectOperation => ({
  id: `${status}-${createdAt}`, project_id: 'project-1', kind: 'research', title: 'Research', status,
  progress_json: { current_stage: 'screening', ...progress }, created_at: createdAt, updated_at: createdAt,
})

describe('research failure presentation', () => {
  it('maps structured-output failures to a plain-language action without codes or diagnostics', () => {
    const failed = operation('failed', '2026-07-18T10:00:00Z', {
      failed_stage: 'synthesis',
      error: { code: 'synthesis_output_invalid', message: 'strict JSON schema mismatch', diagnostics: { path: '$.findings' } },
    })
    const presentation = researchFailurePresentation(failed)
    expect(presentation.conclusion).toContain('unusable structured research result')
    expect(presentation.suggestion).toContain('strict JSON')
    expect(JSON.stringify(presentation)).not.toMatch(/findings|synthesis_output_invalid/)
  })

  it('explains exhausted source backfill retries in words', () => {
    const failed = operation('failed', '2026-07-30T20:25:55Z', {
      failed_stage: 'backfill',
      error: {
        code: 'source_history_backfill_failed',
        message: 'History import from arXiv failed after 2 automatic attempts because the provider returned HTTP 500.',
        diagnostics: {
          retryable: true,
          failed_sources: [{
            provider_key: 'arxiv',
            provider_display_name: 'arXiv',
            upstream_status: 500,
            automatic_attempts: 2,
          }],
        },
      },
    })
    const presentation = researchFailurePresentation(failed)
    expect(presentation.conclusion).toBe('History import from arXiv did not complete.')
    expect(presentation.suggestion).toContain('already retried automatically')
    expect(presentation.suggestion).toContain('completed material and results will be kept')
    expect(presentation.detail).toBeNull()
  })

  it('treats a legacy source 429 as transient even when its stored retryable flag is false', () => {
    const failed = operation('failed', '2026-08-03T10:00:00Z', {
      failed_stage: 'backfill',
      error: {
        code: 'source_history_backfill_failed',
        message: 'History import from Semantic Scholar failed because the provider returned HTTP 429.',
        diagnostics: {
          retryable: false,
          failed_sources: [{ provider_display_name: 'Semantic Scholar', upstream_status: 429 }],
        },
      },
    })

    const presentation = researchFailurePresentation(failed)
    expect(presentation.conclusion).toBe('History import from Semantic Scholar did not complete.')
    expect(presentation.suggestion).toContain('background backoff')
    expect(presentation.suggestion).not.toContain('correct the source setup')
  })

  it('explains exhausted model-provider retries without naming internal records', () => {
    const failed = operation('failed', '2026-07-30T21:28:13Z', {
      failed_stage: 'synthesis',
      error: {
        code: 'provider_network_error',
        message: 'MiniMax request failed: Connect Timeout Error',
        diagnostics: {
          execution_id: 'execution-1',
          run_id: 'run-1',
          stage: 'synthesis_critique',
          retryable: true,
          automatic_retry_exhausted: true,
        },
      },
    })
    const presentation = researchFailurePresentation(failed)
    expect(presentation.conclusion).toContain('automatic retries were exhausted')
    expect(presentation.suggestion).toContain('completed research data was kept')
    expect(JSON.stringify(presentation)).not.toMatch(/run-1|execution-1|synthesis_critique|provider_network_error/)
  })

  it('passes on the provider sentence only when nothing else explains the failure', () => {
    const failed = operation('failed', '2026-07-30T21:28:13Z', { failed_stage: 'comparison', error: { code: 'unexpected_x', message: 'The comparison stopped early.' } })
    const presentation = researchFailurePresentation(failed)
    expect(presentation.conclusion).toBe('The comparison step did not complete.')
    expect(presentation.detail).toBe('The comparison stopped early.')
  })
})
