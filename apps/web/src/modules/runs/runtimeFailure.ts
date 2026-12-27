import { RuntimeFailureEvidenceSchema, RuntimeFailureTargetSchema } from '@rainver/protocol'
import type { Run } from '../../types/api'

const CODE_CAUSES = {
  runtime_auth_required: 'auth', runtime_account_verification_required: 'account_verification', subscription_quota_exhausted: 'quota',
  provider_rate_limit: 'rate_limit', adapter_runtime_error: 'transient',
  sandbox_runner_unavailable: 'host_unavailable', runtime_timeout: 'timeout',
  runtime_stall_timeout: 'timeout', run_timed_out: 'timeout',
  runtime_session_invalid: 'session_invalid', runtime_input_too_large: 'configuration',
  runtime_nonzero_exit: 'unknown', runtime_adapter_not_found: 'configuration',
  runtime_adapter_not_implemented: 'configuration',
} as const

/** A Host connection token the server records inside a generic failure; never matched as prose. */
const HOST_LOSS = /\bhost_(?:disconnected|offline|timeout)\b/

/** The cause a Run's recorded code proves, with the Host token narrowing a generic one. */
export function causeOfCode(code: string, detail?: string | null) {
  const mapped = Object.prototype.hasOwnProperty.call(CODE_CAUSES, code) ? CODE_CAUSES[code as keyof typeof CODE_CAUSES] : null
  if (HOST_LOSS.test(code)) return 'host_unavailable' as const
  return (mapped === 'unknown' || mapped === 'transient') && detail && HOST_LOSS.test(detail) ? 'host_unavailable' as const : mapped
}

/** Read only server-classified evidence, never infer auth/quota from prose. */
export function runtimeFailure(run: Run) {
  if (run.execution_kind !== 'agent' || !run.error_json || (!['failed', 'orphaned'].includes(run.status) && !(run.status === 'waiting_for_review' && run.error_json.supervisor_review === true))) return null
  const held = run.error_json.supervisor_failure
  const details = held && typeof held === 'object' && !Array.isArray(held) ? held as Record<string, unknown> : run.error_json
  const evidence = RuntimeFailureEvidenceSchema.safeParse(details.runtime_failure)
  const target = RuntimeFailureTargetSchema.safeParse(details.runtime_target)
  const code = typeof details.error_code === 'string' ? details.error_code : ''
  const mapped = causeOfCode(code, run.error_message)
  // A generic process exit adds no diagnosis. Keep typed evidence when the
  // server has it, while specific outcomes (timeout/session loss) still win.
  const cause = mapped && mapped !== 'unknown' ? mapped : evidence.success ? evidence.data.category : mapped
  if (!cause) return null
  return { cause: cause === 'auth' && target.success && target.data.backend_mode === 'model_provider' ? 'auth_provider' : cause,
    evidence: evidence.success ? evidence.data : null, target: target.success ? target.data : null }
}
