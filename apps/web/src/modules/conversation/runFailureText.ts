import { causeOfCode } from '../runs/runtimeFailure'
import type { RunTurn, TurnPart } from '../../types/api'

type Translate = (key: string) => string

/** Outcomes of the conversation itself, beside the runtime's own causes. */
const OUTCOME_CAUSES: Record<string, string> = {
  verification_failed: 'verification',
  chat_finalization_failed: 'unpublished', finalization_failed: 'unpublished', assistant_reply_missing: 'unpublished',
  orphaned: 'interrupted', job_exhausted: 'interrupted', job_claim_lost: 'interrupted', run_abandoned: 'interrupted',
  run_execution_authorization_revoked: 'access', agent_not_active: 'access', project_not_active: 'access',
  run_contract_dispatch_denied: 'access', delegation_policy_denied: 'access', policy_denied_runtime_use_credential: 'access',
  conversation_workspace_access_unavailable: 'access', conversation_workspace_access_invalid: 'access', conversation_workspace_access_unsupported: 'access',
  // Each of these has a setting or a computer the person can put right.
  route_no_candidate: 'configuration', route_selected_profile_unavailable: 'configuration', provider_binding_unavailable: 'configuration',
  model_provider_not_found: 'configuration', model_channel_unavailable: 'configuration',
  execution_host_unavailable: 'host_unavailable', gmail_digest_not_delivered: 'gmail_digest',
  provider_network_error: 'transient', provider_send_admission_failed: 'transient', runtime_adapter_transport_failed: 'transient',
  run_cancelled: 'stopped', cancelled: 'stopped', run_cancel_requested: 'stopped',
}

/**
 * A failed Run in words a person can act on. `detail` is the recorded text: it
 * stays in the Run's record and is only read for the server's own Host tokens.
 */
export function runFailureText(t: Translate, code: string | null | undefined, detail?: string | null): string {
  const outcome = code && Object.prototype.hasOwnProperty.call(OUTCOME_CAUSES, code) ? OUTCOME_CAUSES[code] : null
  return t(`conversation_ui.turn.failure.${outcome ?? causeOfCode(code ?? '', detail) ?? 'unknown'}`)
}

export function turnFailure(turn: RunTurn | null | undefined): Extract<TurnPart, { type: 'diagnostic' }> | undefined {
  return turn?.parts.find((part): part is Extract<TurnPart, { type: 'diagnostic' }> => part.type === 'diagnostic' && part.level === 'error')
}

/** The same for a turn, from the failure it recorded. */
export function turnFailureNote(t: Translate, turn: RunTurn | null | undefined): string {
  const failure = turnFailure(turn)
  return failure ? runFailureText(t, failure.error_code, failure.text) : t('conversation_ui.chat.turn_failed')
}
