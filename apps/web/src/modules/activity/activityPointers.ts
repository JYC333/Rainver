import type { ActivityInboxRecord } from '../../types/api'
import { gmailDigestReason } from '../sources/gmail/gmailDigestStatus'
import { gmailApplicationRulesLink, gmailConnectorLink } from '../sources/gmail/navigation'

interface BriefingPointer {
  channelId: string | null
  date: string
  counts: { relevant: number; maybe: number; not_relevant: number }
  runCount: number
}

interface SourceRecommendationPointer {
  connectionName: string | null
}

interface ProjectSourceCollectionPointer {
  projectId: string
  date: string | null
}

interface AgentPersonaPointer {
  memoryId: string
  revision: boolean
}

function recordValue(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function numberValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function briefingPointer(record: ActivityInboxRecord): BriefingPointer | null {
  if (record.source_type !== 'source' || !record.aggregate_key?.startsWith('source:briefing:')) return null
  const metadata = recordValue(record.metadata_json)
  const date = stringValue(metadata?.briefing_date)
  const channelId = stringValue(metadata?.source_channel_id)
  if (!date || (!channelId && !stringValue(metadata?.source_connection_id))) return null
  const counts = recordValue(metadata?.decision_counts)
  const runIds = Array.isArray(metadata?.post_processing_run_ids) ? metadata?.post_processing_run_ids : []
  return {
    channelId,
    date,
    counts: {
      relevant: numberValue(counts?.relevant),
      maybe: numberValue(counts?.maybe),
      not_relevant: numberValue(counts?.not_relevant),
    },
    runCount: numberValue(metadata?.run_count) || runIds.length,
  }
}

function sourceRecommendationPointer(record: ActivityInboxRecord): SourceRecommendationPointer | null {
  if (record.source_type !== 'source') return null
  const metadata = recordValue(record.metadata_json)
  const current = record.aggregate_key?.startsWith('source:recommendation:') && stringValue(metadata?.source_channel_id)
  const legacy = metadata?.pointer_type === 'source_recommendation' && stringValue(metadata?.source_connection_id)
  if (!current && !legacy) return null
  return { connectionName: stringValue(metadata?.source_connection_name) }
}

function projectSourceCollectionPointer(record: ActivityInboxRecord): ProjectSourceCollectionPointer | null {
  const metadata = recordValue(record.metadata_json)
  const pointerType = stringValue(metadata?.pointer_type)
  const projectId = stringValue(metadata?.project_id)
  if (pointerType !== 'project_source_collection' || !projectId) return null
  return { projectId, date: stringValue(metadata?.local_date) }
}

/** Update notices link to their owning surface, which re-authorizes on open. */
function updateDestination(record: ActivityInboxRecord) {
  const metadata = recordValue(record.metadata_json)
  const kind = stringValue(metadata?.pointer_type)
  if (kind === 'following_updates' || kind === 'following_source_failed') {
    const goalId = stringValue(metadata?.goal_id)
    if (!goalId) return null
    const projectId = stringValue(metadata?.project_id)
    const path = projectId ? `/projects/${encodeURIComponent(projectId)}/sources/goals/${encodeURIComponent(goalId)}` : `/library/reading/goals/${encodeURIComponent(goalId)}`
    return { path, label: 'activity_ui.queue.open_reading' }
  }
  // A Gmail monitor reminder: no subject or Project on it; the owner's Gmail page re-reads what matched.
  // A notice about application updates opens those that need attention, not the mailbox's own status.
  if (kind === 'gmail_monitoring_health' && gmailApplicationProblem(metadata) && record.space_id) return { path: gmailApplicationRulesLink(record.space_id), label: 'activity_ui.queue.open_gmail_rules' }
  if (kind === 'gmail_monitor_matches' || kind === 'gmail_monitoring_health') return { path: gmailConnectorLink(record.space_id), label: 'activity_ui.queue.open_gmail_connector' }
  // A supply that stopped because its giver lost access: the giver manages it from their follows; a Project manager
  // sees the Project's supplies (giver, rule and state only).
  if (kind === 'information_supply_stopped') {
    const projectId = stringValue(metadata?.project_id)
    if (stringValue(metadata?.audience) === 'giver') return { path: '/information?tab=follows', label: 'activity_ui.queue.open_reading' }
    return projectId ? { path: `/projects/${encodeURIComponent(projectId)}/sources?tab=overview`, label: 'activity_ui.queue.open_reading' } : null
  }
  // An Information Center alert carries no result: Alerts re-reads the person's own recent alerts (and hides lost ones).
  if (kind === 'information_alert') return { path: '/information?alerts=open', label: 'activity_ui.queue.open_reading' }
  if (kind === 'project_daily_digest') {
    const projectId = stringValue(metadata?.project_id)
    return projectId ? { path: `/projects/${encodeURIComponent(projectId)}/sources?tab=overview`, label: 'activity_ui.queue.open_reading' } : null
  }
  if (kind !== 'briefing_changes') return null
  const projectId = stringValue(metadata?.project_id)
  return {
    path: projectId ? `/projects/${encodeURIComponent(projectId)}/sources?tab=digest` : '/library/reading',
    label: 'activity_ui.queue.open_reading',
  }
}

function agentPersonaPointer(record: ActivityInboxRecord): AgentPersonaPointer | null {
  const metadata = recordValue(record.metadata_json)
  if (stringValue(metadata?.pointer_type) !== 'agent_persona_revision') return null
  const memoryId = stringValue(metadata?.memory_id)
  if (!memoryId) return null
  return { memoryId, revision: metadata?.revision === true }
}

const GMAIL_HEALTH = /^gmail_(push_unconfirmed|monitoring_delayed|reauth_required|application_updates_delayed|application_updates_paused)$/

function gmailApplicationProblem(metadata: Record<string, unknown> | null): 'paused' | 'stuck' | null {
  const problem = stringValue(metadata?.problem)
  return problem === 'gmail_application_updates_paused' ? 'paused' : problem === 'gmail_application_updates_delayed' ? 'stuck' : null
}

/** The reader's language for a notice the server writes itself; anything else keeps its own words. */
export function activityText(record: ActivityInboxRecord, t: (key: string, values?: Record<string, string>) => string): { title: string | null; content: string } {
  const metadata = recordValue(record.metadata_json)
  const problem = record.source_type === 'operational_alert' && stringValue(metadata?.pointer_type) === 'gmail_monitoring_health' && stringValue(metadata?.problem)?.match(GMAIL_HEALTH)?.[1]
  if (!problem) return { title: record.title ?? null, content: record.content }
  const key = `gmail_ui.monitoring.alert.${problem}.${metadata?.state === 'recovered' ? 'recovered' : 'problem'}`
  // Its fixed reason code, never anything of the mail, in the words the rule itself uses.
  const rule = metadata?.state === 'recovered' ? null : gmailApplicationProblem(metadata)
  const reason = rule && stringValue(metadata?.error_code) ? gmailDigestReason({ last_error_code: stringValue(metadata?.error_code), attention: rule }).text : null
  return { title: t(`${key}_title`), content: t(key) + (reason ? t('gmail_ui.monitoring.alert.reason', { reason: t(reason) }) : '') + (rule ? t(`gmail_ui.monitoring.alert.${problem}.next`) : '') + (metadata?.state === 'recovered' && metadata.new_card_needed === true ? t('gmail_ui.monitoring.alert.new_card') : '') }
}

export function isActivityPointer(record: ActivityInboxRecord) {
  return Boolean(record.aggregate_key)
}

export function readActivityPointers(record: ActivityInboxRecord) {
  const pointer = isActivityPointer(record)
  return {
    briefing: pointer ? briefingPointer(record) : null,
    recommendation: pointer ? sourceRecommendationPointer(record) : null,
    projectCollection: pointer ? projectSourceCollectionPointer(record) : null,
    persona: pointer ? agentPersonaPointer(record) : null,
    update: pointer ? updateDestination(record) : null,
  }
}

export function hasOperationalAlertTarget(record: ActivityInboxRecord) {
  return record.source_type === 'operational_alert' && record.target_path !== undefined
}

export function activityDestination(record: ActivityInboxRecord, { briefing, recommendation, projectCollection, persona, update }: ReturnType<typeof readActivityPointers>) {
  if (hasOperationalAlertTarget(record) && record.target_path) {
    return { path: record.target_path, label: 'activity_ui.queue.open_destination' }
  }
  if (update) return update
  if (briefing) {
    const date = encodeURIComponent(briefing.date)
    // Older rows record a connection ID, which does not identify a Library channel.
    const path = briefing.channelId ? `/library/digests/${encodeURIComponent(briefing.channelId)}/${date}` : `/library/digests?briefing_date=${date}`
    return { path, label: 'activity_ui.queue.open_digest' }
  }
  if (recommendation) {
    return { path: '/sources', label: 'activity_ui.queue.review_source' }
  }
  if (projectCollection) {
    const query = projectCollection.date ? `?date=${encodeURIComponent(projectCollection.date)}&date_zone=UTC` : ''
    return { path: `/projects/${encodeURIComponent(projectCollection.projectId)}/sources${query}`, label: 'activity_ui.queue.open_sources' }
  }
  if (persona) {
    return { path: `/memory/${encodeURIComponent(persona.memoryId)}`, label: 'activity_ui.queue.review_persona' }
  }
  return null
}
