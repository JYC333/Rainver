import type { GmailDigest } from '@rainver/protocol'

const failureLabels = new Map([
  ['gmail_application_mailbox_conflict', 'application_mailbox_conflict'],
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

export function gmailDigestFailureLabel({ kind, last_error_code: code }: Pick<GmailDigest, 'kind' | 'last_error_code'>): string | null {
  if (!code || code === 'gmail_digest_reconfirm_required') return null
  if (code === 'gmail_digest_window_incomplete') return kind === 'application' ? 'application_incomplete' : 'incomplete'
  if (code === 'gmail_digest_runtime_changed') return kind === 'application' ? 'runtime_changed' : 'runtime_changed_paused'
  return failureLabels.get(code) ?? 'delivery_issue'
}

/** Reasons whose own words already say what to do. */
const SELF_EXPLAINING = new Set(['reauth_required', 'application_mailbox_conflict', 'runtime_changed', 'launch_reconfirm_required', 'agent_removed', 'model_unavailable'])

/** Why an application rule needs its owner, as a translation key, and whether the general next step has to be added. */
export function gmailDigestReason({ last_error_code, attention }: Pick<GmailDigest, 'last_error_code' | 'attention'>): { text: string | null; nextStep: boolean } {
  if (last_error_code === 'gmail_digest_reconfirm_required') return { text: 'gmail_ui.digests.reconfirm_required', nextStep: false }
  const label = gmailDigestFailureLabel({ kind: 'application', last_error_code })
  if (!label) return { text: null, nextStep: true }
  if (label === 'delivery_issue') return { text: `gmail_ui.attention.${attention === 'paused' ? 'rounds_failed' : 'round_failed'}`, nextStep: true }
  return { text: `gmail_ui.digests.${label}`, nextStep: !SELF_EXPLAINING.has(label) }
}

/**
 * Whether another task of the same kind runs for the same mailbox and Project (ADR 0039 §3): such tasks may be
 * identical, so each row says when it was set up to tell them apart. Ended ones are not counted.
 */
export function gmailDigestHasSiblings(digest: Pick<GmailDigest, 'id' | 'kind' | 'connection_id' | 'project_id' | 'status'>,
  all: readonly Pick<GmailDigest, 'id' | 'kind' | 'connection_id' | 'project_id' | 'status'>[]): boolean {
  return digest.status !== 'ended' && all.some(other => other.id !== digest.id && other.status !== 'ended' && other.kind === digest.kind
    && other.connection_id === digest.connection_id && other.project_id === digest.project_id)
}
