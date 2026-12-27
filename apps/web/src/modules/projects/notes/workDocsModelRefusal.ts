import type { WorkDocsStateDto } from '@rainver/protocol'

export type WorkDocsModelRefusal = 'agent_model_refused' | 'agent_model_replaced'

/**
 * The runtime refused, or itself replaced, the model that is still the Project's choice when it last organised.
 * Only the job says so: the runtime goes on listing that model. A later job, or another choice, ends it.
 */
export function modelRefusal(state: WorkDocsStateDto | null): WorkDocsModelRefusal | null {
  const executor = state?.settings.executor
  const last = state?.jobs.find(job => job.status !== 'queued' && job.status !== 'running')
  if (executor?.kind !== 'agent' || !executor.model || last?.agent_model !== executor.model) return null
  return last.error_code === 'agent_model_refused' || last.error_code === 'agent_model_replaced' ? last.error_code : null
}
