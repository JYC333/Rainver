import type { ProjectOperation } from '../../types/api'

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function operationStage(operation: ProjectOperation): string {
  const value = operation.status === 'failed'
    ? operation.progress_json.failed_stage ?? operation.progress_json.current_stage
    : operation.progress_json.current_stage
  return typeof value === 'string' ? value.replace(/_/g, ' ') : 'research'
}

export function researchFailurePresentation(operation: ProjectOperation): { conclusion: string; suggestion: string; technical: string } {
  const error = objectValue(operation.progress_json.error)
  const code = typeof error.code === 'string' ? error.code : ''
  const message = typeof error.message === 'string' ? error.message : 'The operation failed before the server returned an error message.'
  const searchable = `${code} ${message}`.toLowerCase()
  const diagnostics = objectValue(error.diagnostics)
  let conclusion = `The ${operationStage(operation)} step did not complete.`
  let suggestion = 'Retry the operation. If it fails again, review the technical details before changing the research setup.'
  if (code === 'source_history_backfill_failed') {
    const failedSources = Array.isArray(diagnostics.failed_sources)
      ? diagnostics.failed_sources.map(objectValue)
      : []
    const providers = [...new Set(failedSources
      .map(source => typeof source.provider_display_name === 'string'
        ? source.provider_display_name
        : typeof source.provider_key === 'string' ? source.provider_key : null)
      .filter((value): value is string => Boolean(value)))]
    const rateLimited = failedSources.some(source => source.upstream_status === 429)
    conclusion = providers.length > 0
      ? `History import from ${providers.join(', ')} did not complete.`
      : 'The material history import did not complete.'
    suggestion = rateLimited
      ? 'The source provider temporarily rate-limited the import. Retry the research operation; another 429 will move this source into background backoff while completed material is kept.'
      : diagnostics.retryable === true
      ? 'The provider request was already retried automatically. Retry the research operation now; completed material and results will be kept.'
      : 'Review the provider response in Technical details, correct the source setup if needed, then retry the research operation.'
  } else if (/quota|rate.limit|429/.test(searchable)) {
    conclusion = 'The research provider temporarily reached its request limit.'
    suggestion = 'Wait for the quota window to reset, then retry. No completed research data was changed.'
  } else if (/query|syntax|date.range|validation/.test(searchable)) {
    conclusion = 'The saved evidence search could not be accepted.'
    suggestion = 'Review the monitor query and date range, save the correction, then retry.'
  } else if (/credential|unauthori|forbidden|api.key|authentication/.test(searchable)) {
    conclusion = 'The configured provider could not authenticate this research run.'
    suggestion = 'Check the provider credential in Settings, then retry the operation.'
  } else if (/strict.json|schema|invalid.json|output.invalid|synthesis_output_invalid/.test(searchable)) {
    conclusion = 'The model returned an unusable structured research result.'
    suggestion = 'Use a model that reliably follows strict JSON output, then retry synthesis.'
  } else if (/timeout|timed.out|network|connection|unavailable|503/.test(searchable)) {
    conclusion = diagnostics.automatic_retry_exhausted === true
      ? 'The model provider did not respond after the automatic retries were exhausted.'
      : 'A research service stopped responding before this step completed.'
    suggestion = diagnostics.automatic_retry_exhausted === true
      ? 'The completed research data was kept. Retry the operation now, or wait and try again if the provider is still unavailable.'
      : 'Retry now. If the service remains unavailable, wait and try again later.'
  }
  const technical = JSON.stringify({ code: code || null, message, diagnostics }, null, 2)
  return { conclusion, suggestion, technical }
}
