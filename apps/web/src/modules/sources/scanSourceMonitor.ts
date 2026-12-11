import { toast } from 'sonner'
import { sessionEpoch } from '../../lib/sessionResidue'
import { sourcesApi } from '../../api/client'
import { waitForJobResult } from '../../api/jobReads'
import type { useAppTranslation } from '../../i18n'
import type { SourceChannel } from '../../types/api'

export async function scanSourceMonitor(
  monitor: Pick<SourceChannel, 'id' | 'space_id'>,
  isCurrent: () => boolean,
  t: ReturnType<typeof useAppTranslation>['t'],
  signal?: AbortSignal,
) {
  const epoch = sessionEpoch()
  const scope = { spaceId: monitor.space_id }
  const job = await sourcesApi.scanChannel(monitor.id, scope)
  if (epoch !== sessionEpoch()) return
  const dispatch = await sourcesApi.runJob(job.id, scope)
  if (!isCurrent()) return
  if (dispatch.status === 'pending') toast.success(t('sources_ui.dispatch.queued'))
  let extractionStatus = dispatch.extraction_status
  if (dispatch.status === 'pending' && dispatch.job_id) {
    const result = await waitForJobResult<{ status: string }>({ job_id: dispatch.job_id, space_id: monitor.space_id }, 'Monitor scan', { signal })
    extractionStatus = result.status
  }
  if (!isCurrent() || signal?.aborted) return
  if (extractionStatus === 'failed') toast.error(t('sources_ui.dispatch.failed'))
  else if (dispatch.status === 'noop') toast.success(t('sources_ui.dispatch.ended'))
}
