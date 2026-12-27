import type { WorkDocEntryDto, WorkDocsStateDto } from '@rainver/protocol'
import { formatDateTime } from '../../../i18n/format'
import { modelRefusal } from './workDocsModelRefusal'

type Translate = (key: string, options?: Record<string, unknown>) => string

/** Something the person decides: every entry one suggestion was written from is one decision. */
export interface Decision { entry: WorkDocEntryDto; entries: WorkDocEntryDto[] }

/** `opened`: a record nobody is asked to decide (`unplaced`) that the person chose to settle themselves. */
export function decisions(state: Pick<WorkDocsStateDto, 'entries' | 'can_write'> | null, opened: string | null = null): Decision[] {
  if (!state?.can_write) return []
  const found = new Map<string, Decision>()
  for (const entry of state.entries) {
    if (entry.audience !== 'project' || entry.status !== 'needs_review' && !(entry.status === 'unplaced' && opened !== null && (entry.id === opened || entry.suggestion?.entry_ids.includes(opened)))) continue
    const key = [...new Set([entry.id, ...entry.suggestion?.entry_ids ?? []])].sort().join()
    const known = found.get(key)
    if (known) known.entries.push(entry)
    else found.set(key, { entry, entries: [entry] })
  }
  return [...found.values()]
}

/** The question in the Project's own terms; what was recorded when nothing better was asked. */
export const question = (entry: WorkDocEntryDto) => entry.suggestion?.reason.trim() || entry.summary

/** Records still to be organised into the Project documents. A private one never is. */
export const waitingCount = (state: WorkDocsStateDto | null) =>
  state?.entries.filter(entry => entry.audience === 'project' && entry.status === 'pending').length ?? 0

export interface OrganisingStatus { tone: 'warning' | 'muted'; text: string; action: 'settings' | 'organise' | 'retry' | null }

/**
 * What stands in the way of organising, or what the system will do about it by
 * itself, in one sentence with the one thing the person can do. Null while all
 * is well, or while it is running.
 */
export function organisingStatus(state: WorkDocsStateDto | null, t: Translate): OrganisingStatus | null {
  if (!state) return null
  const { settings, can_write } = state
  if (!settings.enabled) return { tone: 'muted', text: t(can_write ? 'work_docs.off' : 'work_docs.off_reader'), action: can_write ? 'settings' : null }
  if (!can_write || state.jobs.some(job => job.status === 'queued' || job.status === 'running')) return null
  const waiting = waitingCount(state)
  const said = (text: string) => waiting > 0 ? t('work_docs.sentences', { first: t('work_docs.waiting', { count: waiting }), second: text }) : text
  const problem = settings.executor_problem ?? modelRefusal(state)
  if (problem) return { tone: 'warning', text: said(t(`work_docs.${problem}`)), action: 'settings' }
  const { recovery } = settings
  if (!recovery) return null
  if (recovery.state === 'scheduled') {
    const at = recovery.next_at ? formatDateTime(recovery.next_at) : null
    return { tone: 'muted', text: said(at ? t(`work_docs.recovery.${recovery.reason === 'settings_changed' ? 'starting' : 'scheduled'}`, { at }) : t('work_docs.recovery.soon')), action: 'retry' }
  }
  return { tone: 'warning', text: said(t(`work_docs.recovery.${recovery.reason}`)), action: recovery.reason === 'unavailable' ? 'settings' : 'organise' }
}

const KNOWN_JOB_ERRORS = new Set([
  'work_docs_disabled', 'batch_changed', 'rules_changed', 'invalid_output', 'tool_use_refused', 'work_docs_rejected', 'agent_runtime_changed', 'agent_account_changed', 'agent_unavailable', 'agent_offline',
  'agent_host_owner_only', 'agent_runtime_unavailable', 'agent_login_required', 'agent_isolation_unsupported', 'agent_egress_disabled', 'agent_model_unavailable', 'agent_model_refused', 'agent_model_replaced',
])
/** What happened, in words; an error this page has no words for says that nothing was written, never its code. */
export const jobErrorText = (code: string, t: Translate) => t(`work_docs.job_error.${KNOWN_JOB_ERRORS.has(code) ? code : 'other'}`)
