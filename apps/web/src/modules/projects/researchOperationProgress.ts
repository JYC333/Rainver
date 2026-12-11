import type { ProjectOperation } from '../../types/api'

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function researchStageLabel(value: unknown): string {
  switch (value) {
    case 'monitor_setup': return 'Preparing source monitors'
    case 'backfill': return 'Importing source history'
    case 'screening': return 'Screening materials'
    case 'comparison': return 'Comparing new evidence'
    case 'synthesis': return 'Generating synthesis'
    case 'idea_review': return 'Recording idea candidates'
    case 'complete': return 'Research complete'
    case 'failed': return 'Research failed'
    default: return 'Preparing research'
  }
}

function isEmptySearchOperation(operation: ProjectOperation | null): boolean {
  if (!operation) return false
  const emptyResult = objectValue(operation.progress_json.empty_result)
  return emptyResult.kind === 'no_source_items'
}

/**
 * Whether a source failed to contribute at all. The operation records this.
 * "No relevant evidence" after every provider was read is a different claim
 * from the same words when one of them never answered. The reader has to
 * tell them apart before acting on a suggestion to broaden the query.
 */
function coverageIncomplete(operation: ProjectOperation): boolean {
  if (operation.progress_json.coverage_degraded === true) return true
  const backfill = objectValue(operation.progress_json.backfill_progress)
  return numberValue(backfill.deferred_segments) > 0 || numberValue(backfill.failed_segments) > 0
}

function deferredProviderNames(operation: ProjectOperation): string[] {
  const backfill = objectValue(operation.progress_json.backfill_progress)
  const deferred = Array.isArray(backfill.deferred_sources) ? backfill.deferred_sources : []
  return deferred
    .map(entry => {
      const source = objectValue(entry)
      const name = source.provider_display_name ?? source.provider_key
      return typeof name === 'string' && name.trim() ? name.trim() : null
    })
    .filter((name): name is string => name !== null)
}

function noReportOutcome(operation: ProjectOperation | null): Record<string, unknown> | null {
  if (!operation) return null
  const outcome = objectValue(operation.progress_json.empty_result)
  return outcome.kind === 'no_relevant_sources' || outcome.kind === 'no_coherent_synthesis' ? outcome : null
}

// Mirrors the backend's canonical stage-index table (operationProjection.ts's
// researchStageIndex) — comparison and synthesis share one visual step
// ("Compare or synthesize evidence").
export function researchStageIndex(value: unknown): number {
  switch (value) {
    case 'monitor_setup': return 0
    case 'backfill': return 1
    case 'screening': return 2
    case 'comparison': case 'synthesis': return 3
    case 'idea_review': return 4
    default: return 0
  }
}

function numberValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export function researchOperationStage(operation: ProjectOperation): unknown {
  if (operation.status === 'failed' && typeof operation.progress_json.failed_stage === 'string') {
    return operation.progress_json.failed_stage
  }
  return operation.progress_json.current_stage
}

/**
 * Comparison has no dedicated progress read model (unlike screening_progress
 * / synthesis_progress) — everything here is derived from the pending/
 * failed/results pools already on progress_json (see
 * ProjectResearchMonitoringCoordinator.queueComparison) plus the
 * remaining-batch count the backend already computes into
 * steps[3].detail_json on every dispatch.
 */
function comparisonProgress(operation: ProjectOperation): { done: number; total: number; remainingBatches: number | null } {
  const progress = operation.progress_json
  const results = Array.isArray(progress.comparison_results_json) ? progress.comparison_results_json.length : 0
  const pending = Array.isArray(progress.comparison_pending_source_item_ids) ? progress.comparison_pending_source_item_ids.length : 0
  const failed = Array.isArray(progress.comparison_failed_source_item_ids) ? progress.comparison_failed_source_item_ids.length : 0
  const inFlight = typeof progress.comparison_run_id === 'string' && Array.isArray(progress.comparison_source_item_ids)
    ? progress.comparison_source_item_ids.length
    : 0
  const detail = operation.steps?.find(step => step.seq === 3)?.detail_json
  const remainingBatches = typeof detail?.remaining_batches === 'number' ? detail.remaining_batches : null
  return { done: results, total: results + pending + failed + inFlight, remainingBatches }
}

export function researchOperationPercent(operation: ProjectOperation): number {
  if (isEmptySearchOperation(operation)) return 40
  if (operation.status === 'completed') return 100
  const stage = researchOperationStage(operation)
  const index = researchStageIndex(stage)
  const backfill = objectValue(operation.progress_json.backfill_progress)
  const totalSegments = numberValue(backfill.total_segments)
  const completedSegments = numberValue(backfill.completed_segments)
  const runningSegments = numberValue(backfill.running_segments)
  const screening = objectValue(operation.progress_json.screening_progress)
  const totalScreeningItems = numberValue(screening.total_items)
  const classifiedScreeningItems = numberValue(screening.classified_items)
  const totalBatches = numberValue(screening.total_batches)
  const completedBatches = numberValue(screening.completed_batches)
  const screeningFraction = screening.phase === 'ready_for_review'
    ? 0.98
    : totalScreeningItems > 0
      ? Math.min(0.94, 0.08 + (classifiedScreeningItems / totalScreeningItems) * 0.86)
      : totalBatches > 0
        ? Math.min(0.94, 0.08 + (completedBatches / totalBatches) * 0.86)
        : 0.08
  const comparison = comparisonProgress(operation)
  const comparisonFraction = comparison.total > 0
    ? Math.min(0.94, 0.08 + (comparison.done / comparison.total) * 0.86)
    : 0.08
  const stageFraction = stage === 'backfill'
    ? totalSegments > 0 ? Math.min(0.98, (completedSegments + runningSegments * 0.35) / totalSegments) : 0.08
    : stage === 'screening'
      ? screeningFraction
    : stage === 'comparison'
      ? comparisonFraction
    : operation.status === 'waiting_review' ? 0.9 : 0.15
  return Math.min(99, Math.max(3, Math.round(((index + stageFraction) / 5) * 100)))
}

export function researchOperationDetail(operation: ProjectOperation): string {
  if(operation.progress_json.content_withheld===true)return "Research content unavailable · status only"
  if (isEmptySearchOperation(operation)) return 'Search returned 0 materials · setup required'
  const outcome = noReportOutcome(operation)
  if (outcome) {
    const base = outcome.kind === 'no_relevant_sources'
      ? 'Screening complete · no relevant evidence for synthesis'
      : 'Research complete · no coherent citation-backed report'
    return coverageIncomplete(operation) ? `${base} · incomplete source coverage` : base
  }
  const stage = researchOperationStage(operation)
  const backfill = objectValue(operation.progress_json.backfill_progress)
  const total = numberValue(backfill.total_segments)
  const completed = numberValue(backfill.completed_segments)
  const deferred = numberValue(backfill.deferred_segments)
  const ingestionRecords = numberValue(backfill.items_ingested)
  const sourceItemIds = Array.isArray(operation.progress_json.source_item_ids)
    ? operation.progress_json.source_item_ids.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : []
  const uniqueItems = new Set(sourceItemIds).size
  const screening = objectValue(operation.progress_json.screening_progress)
  const screeningTotal = numberValue(screening.total_items)
  if (stage === 'screening' && screeningTotal === 0 && operation.status === 'waiting_review') {
    return 'No materials matched this search window · rescan required'
  }
  if (stage === 'screening' && screeningTotal > 0) {
    const classified = numberValue(screening.classified_items)
    const totalBatches = numberValue(screening.total_batches)
    const completedBatches = numberValue(screening.completed_batches)
    const queuedBatches = numberValue(screening.queued_batches)
    const runningBatches = numberValue(screening.running_batches)
    const batchDetail = totalBatches > 0
      ? runningBatches > 0
        ? `${completedBatches}/${totalBatches} screening batches · model processing`
        : queuedBatches > 0
          ? `${completedBatches}/${totalBatches} screening batches · queued`
          : `${completedBatches}/${totalBatches} screening batches`
      : screening.phase === 'ready_for_review' ? 'Screening complete' : 'Preparing screening batches'
    return `${batchDetail} · ${classified}/${screeningTotal} materials classified${deferred > 0 ? ` · ${deferred} source window${deferred === 1 ? '' : 's'} retrying in background` : ''}`
  }
  if (stage === 'comparison') {
    const { done, total: comparisonTotal, remainingBatches } = comparisonProgress(operation)
    const batchDetail = remainingBatches === null
      ? 'Preparing comparison batches'
      : remainingBatches === 0 ? 'Finishing comparison' : `${remainingBatches} batch${remainingBatches === 1 ? '' : 'es'} remaining`
    return comparisonTotal > 0 ? `${batchDetail} · ${done}/${comparisonTotal} materials compared` : batchDetail
  }
  const synthesis = objectValue(operation.progress_json.synthesis_progress)
  if (stage === 'synthesis' && typeof synthesis.run_status === 'string') {
    const since = typeof synthesis.started_at === 'string'
      ? ` · started ${relativeTime(synthesis.started_at)}`
      : typeof synthesis.queued_at === 'string' ? ` · queued ${relativeTime(synthesis.queued_at)}` : ''
    return `Synthesis run ${synthesis.run_status}${since}`
  }
  return stage === 'backfill' && total > 0
    ? `${completed}/${total} history windows · ${uniqueItems > 0 ? `${uniqueItems.toLocaleString()} unique materials · ` : ''}${ingestionRecords.toLocaleString()} ingestion records${deferred > 0 ? ` · ${deferred} retrying in background` : ''}`
    : `Stage ${researchStageIndex(stage) + 1} of 5`
}

export function researchOperationNextStep(operation: ProjectOperation): string {
  if (operation.status === 'cancelled') return 'Stopped. No further work will run for this operation; collected material and completed reports remain available.'
  if (isEmptySearchOperation(operation)) return 'Next: adjust the saved setup, then start the initial research search again. Screening and synthesis were skipped.'
  const outcome = noReportOutcome(operation)
  if (outcome) {
    if (coverageIncomplete(operation)) {
      const names = deferredProviderNames(operation)
      const who = names.length > 0 ? names.join(', ') : 'At least one source'
      // Named before the advice, because "broaden the query" is the wrong move
      // when the real gap is a provider that contributed nothing.
      return `${who} did not finish importing, so this conclusion is drawn from an incomplete corpus. Next: let the background retry finish, or retry the import, before broadening the search settings.`
    }
    return 'Next: review the collected materials and adjust the research scope or search settings. This is a completed research outcome, not an execution failure.'
  }
  const stage = researchOperationStage(operation)
  const backfill = objectValue(operation.progress_json.backfill_progress)
  const deferred = numberValue(backfill.deferred_segments)
  const ingested = numberValue(backfill.items_ingested)
  const screening = objectValue(operation.progress_json.screening_progress)
  if (operation.status === 'failed') {
    return `Failed during ${researchStageLabel(stage).toLowerCase()}. Retry is available for this stage.`
  }
  if (stage === 'backfill' && deferred > 0) {
    return ingested > 0
      ? 'A source window is temporarily unavailable and will retry automatically. Other successful sources can continue without waiting.'
      : 'The source is temporarily unavailable and will retry automatically in the background. You can leave this page; research will continue when materials become available.'
  }
  if (stage === 'backfill') return 'Next: finish the history import, then screen the collected materials in batches.'
  if (stage === 'screening' && numberValue(screening.total_items) === 0) return 'Next: revise the search query or date range, then rescan the empty windows. Synthesis is paused until materials are found.'
  if (stage === 'screening' && operation.status === 'waiting_review') return 'Next: the screening result needs a decision — approve the checkpoint to synthesize anyway, or cancel the operation.'
  if (stage === 'screening' && screening.phase === 'ready_for_review') return 'Next: synthesis continues automatically over the screened corpus; the screening summary stays available for review.'
  if (stage === 'screening') return 'Next: finish all screening batches; synthesis continues automatically once every material is classified.'
  if (stage === 'comparison') return 'Next: finish comparing newly screened materials against the current understanding; synthesis starts automatically once done.'
  if (stage === 'synthesis') return 'Next: read the generated research report; its idea candidates are recorded for review as the run completes.'
  if (stage === 'idea_review') return 'Next: the run completes and activates monitoring automatically; the idea batch stays available for review on the report.'
  if (stage === 'monitor_setup') return 'Next: finish monitor setup, then import the selected history range.'
  return 'The research workflow is progressing automatically.'
}

export function researchOperationSteps(operation: ProjectOperation): Array<{ title: string; status: string }> {
  const fallback = ['Resolve source monitors', 'Import history or scan delta', 'Review screening', 'Synthesize approved corpus', 'Review idea candidates']
  const stage = researchOperationStage(operation)
  const currentIndex = researchStageIndex(stage)
  return fallback.map((fallbackTitle, index) => {
    const persisted = operation.steps?.find(step => step.seq === index)
    // The screening step is model work until a person is waiting to review.
    // A persisted title stays, except that live screening step, which reads
    // "Screen materials".
    const title = index === 2 && stage === 'screening' && operation.status !== 'waiting_review'
      ? 'Screen materials'
      : persisted?.title ?? fallbackTitle
    return {
      title,
      status: operation.status === 'cancelled'
        ? index < currentIndex ? 'done' : index === currentIndex ? 'cancelled' : 'skipped'
        : operation.status === 'failed' && index === currentIndex
        ? 'failed'
        : persisted?.status ?? (
          index < currentIndex ? 'done'
            : index === currentIndex ? operation.status === 'waiting_review' ? 'blocked' : 'active'
              : 'pending'
        ),
    }
  })
}

function relativeTime(value: string): string {
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return '—'
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ago`
}
