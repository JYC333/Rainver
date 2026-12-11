import type { GmailDigest } from '@rainver/protocol'

const failureLabels = new Map([
  ['gmail_reauth_required', 'reauth_required'],
  ['gmail_digest_consent_ended', 'consent_ended'],
  ['gmail_digest_read_limit', 'read_limit'],
  ['gmail_digest_audience_outside_project', 'audience_outside_project'],
  ['gmail_digest_audience_not_owner', 'audience_not_owner'],
  ['gmail_digest_model_fallback', 'model_fallback'],
  ['gmail_digest_model_handoff_required', 'model_handoff_required'],
  ['gmail_digest_launch_reconfirm_required', 'launch_reconfirm_required'],
  ['gmail_digest_model_unavailable', 'model_unavailable'],
  ['gmail_digest_agent_not_in_project', 'agent_removed'],
])

export function gmailDigestFailureLabel({ kind, last_error_code: code }: GmailDigest): string | null {
  if (!code || code === 'gmail_digest_reconfirm_required') return null
  if (code === 'gmail_digest_window_incomplete') return kind === 'application' ? 'application_incomplete' : 'incomplete'
  if (code === 'gmail_digest_runtime_changed') return kind === 'application' ? 'runtime_changed' : 'runtime_changed_paused'
  return failureLabels.get(code) ?? 'delivery_issue'
}
