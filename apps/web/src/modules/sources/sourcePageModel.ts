import i18n from '../../i18n'
import { scheduleRuleText } from '../../i18n/scheduleRuleText'
import type { ScheduleSpec } from '@rainver/protocol'
import type { SourceChannel, SourceItem, SourceCapturePolicy, SourceScheduleRule } from '../../types/api'

export type ItemFilter = 'open' | 'new' | 'triaged' | 'selected' | 'ignored'

export const CAPTURE_POLICIES: Array<{ value: SourceCapturePolicy; label: string }> = [
  { value: 'reference_only', label: 'Save reference' },
  { value: 'extract_text', label: 'Extract text' },
  { value: 'archive_original', label: 'Archive original' },
]

export const FREQUENCIES = [
  { value: 'manual', label: 'Manual' },
  { value: 'hourly', label: 'Hourly' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
]

/**
 * How often a monitor is collected: its own time rule when it has one (`schedule_rule.schedule`, e.g. every 17 minutes —
 * its `fetch_frequency` is then only the nearest label), else its frequency.
 */
export function monitorFrequencyLabel(frequency: SourceChannel['fetch_frequency'], scheduleRule?: SourceChannel['schedule_rule']): string {
  const rule = scheduleRule?.schedule as ScheduleSpec | undefined
  if (frequency !== 'manual' && rule && typeof rule === 'object' && 'kind' in rule) return `${i18n.t('schedule_rule.label')}: ${scheduleRuleText(rule, i18n.t.bind(i18n) as Parameters<typeof scheduleRuleText>[1])}`
  return frequency === 'manual' ? 'Manual updates' : `Updates ${frequency}`
}

export function monitorLastScanLabel(value: string | null): string {
  return value ? new Date(value).toLocaleString() : 'Not yet scanned'
}

export const WEEKDAY_OPTIONS = [
  { value: '1', label: 'Monday' },
  { value: '2', label: 'Tuesday' },
  { value: '3', label: 'Wednesday' },
  { value: '4', label: 'Thursday' },
  { value: '5', label: 'Friday' },
  { value: '6', label: 'Saturday' },
  { value: '7', label: 'Sunday' },
]

export interface ScheduleFormValue {
  minute: string
  hour: string
  weekday: string
}

export function isScheduledFrequency(fetchFrequency: string) {
  return fetchFrequency === 'hourly' || fetchFrequency === 'daily' || fetchFrequency === 'weekly'
}

function isScheduleFormComplete(fetchFrequency: string, value: ScheduleFormValue) {
  if (fetchFrequency === 'manual') return true
  if (fetchFrequency === 'hourly') return validMinute(value.minute)
  if (fetchFrequency === 'daily') return validHour(value.hour) && validMinute(value.minute)
  if (fetchFrequency === 'weekly') return validWeekday(value.weekday) && validHour(value.hour) && validMinute(value.minute)
  return false
}

export function scheduleRuleFromForm(fetchFrequency: string, value: ScheduleFormValue, now = new Date()): SourceScheduleRule | null | undefined {
  if (!isScheduledFrequency(fetchFrequency)) return null
  if (!isScheduleFormComplete(fetchFrequency, value)) return undefined
  if (fetchFrequency === 'hourly') {
    // The server runs the rule at a UTC minute; the form holds the local
    // one, which differs in a zone offset by a part of an hour.
    const candidate = new Date(now)
    candidate.setMinutes(Number(value.minute), 0, 0)
    return { frequency: 'hourly', minute: candidate.getUTCMinutes() }
  }
  if (fetchFrequency === 'daily') {
    return utcRuleFromLocalCandidate('daily', nextDailyLocalOccurrence(Number(value.hour), Number(value.minute), now))
  }
  return utcRuleFromLocalCandidate('weekly', nextWeeklyLocalOccurrence(Number(value.weekday), Number(value.hour), Number(value.minute), now))
}

/** The local minute the form shows for an hourly rule's UTC minute. */
export function hourlyFormMinuteFromRule(utcMinute: number, now = new Date()): string {
  const candidate = new Date(now)
  candidate.setUTCMinutes(utcMinute, 0, 0)
  return String(candidate.getMinutes())
}

function nextDailyLocalOccurrence(hour: number, minute: number, now: Date) {
  const candidate = new Date(now)
  candidate.setHours(hour, minute, 0, 0)
  if (candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 1)
  return candidate
}

function nextWeeklyLocalOccurrence(weekday: number, hour: number, minute: number, now: Date) {
  const candidate = new Date(now)
  let daysToAdd = weekday - isoLocalWeekday(candidate)
  if (daysToAdd < 0) daysToAdd += 7
  candidate.setDate(candidate.getDate() + daysToAdd)
  candidate.setHours(hour, minute, 0, 0)
  if (candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 7)
  return candidate
}

function utcRuleFromLocalCandidate(frequency: 'daily' | 'weekly', candidate: Date): SourceScheduleRule {
  const hour = candidate.getUTCHours()
  const minute = candidate.getUTCMinutes()
  if (frequency === 'daily') return { frequency, hour, minute }
  return { frequency, weekday: isoUtcWeekday(candidate), hour, minute }
}

function validMinute(value: string) {
  return validIntegerRange(value, 0, 59)
}

function validHour(value: string) {
  return validIntegerRange(value, 0, 23)
}

function validWeekday(value: string) {
  return validIntegerRange(value, 1, 7)
}

function validIntegerRange(value: string, min: number, max: number) {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= min && parsed <= max
}

function isoLocalWeekday(date: Date) {
  const day = date.getDay()
  return day === 0 ? 7 : day
}

function isoUtcWeekday(date: Date) {
  const day = date.getUTCDay()
  return day === 0 ? 7 : day
}

const TEXT_EXTRACTION_READY_STATES = new Set(['metadata_only', 'excerpt_saved', 'content_saved', 'extraction_failed'])

export function textExtractionDisabledReason(item: Pick<SourceItem, 'content_state' | 'source_uri'>) {
  if (!item.source_uri) return i18n.t('reading.extractNoUrl')
  if (TEXT_EXTRACTION_READY_STATES.has(item.content_state)) return null
  if (item.content_state === 'content_queued') return i18n.t('reading.extractAlreadyQueued')
  if (item.content_state === 'snapshot_queued') return i18n.t('reading.snapshotAlreadyQueued')
  if (item.content_state === 'snapshot_saved') return i18n.t('reading.snapshotSaved')
  return i18n.t('reading.extractUnavailable', { state: i18n.t(`reading.content_${item.content_state}`, { defaultValue: item.content_state }) })
}

export function fmt(dt: string | null) {
  return dt ? new Date(dt).toLocaleString() : 'never'
}

export function short(id: string | null | undefined) {
  return id ? `${id.slice(0, 8)}...` : ''
}

export function preview(text: string | null | undefined, fallback = 'No excerpt') {
  const raw = (text || '').trim()
  if (!raw) return fallback
  return raw.length > 280 ? `${raw.slice(0, 280)}...` : raw
}


export function sourceStatus(channels: readonly Pick<SourceChannel, 'status' | 'connection_status'>[]): SourceChannel['status'] | 'mixed' {
  if (channels.length === 0) return 'paused'
  if (channels[0]?.connection_status === 'archived' || channels.every(channel => channel.status === 'archived')) {
    return 'archived'
  }
  if (channels[0]?.connection_status === 'paused') return 'paused'
  const active = channels.filter(channel => channel.status === 'active').length
  if (active === channels.length) return 'active'
  return active === 0 ? 'paused' : 'mixed'
}

export function sourceStatusLabel(status: SourceChannel['status'] | 'mixed') {
  if (status === 'active') return 'Running'
  if (status === 'paused') return 'Paused'
  if (status === 'mixed') return 'Mixed'
  return 'Archived'
}

export function isSourceConnectionUnavailable(channel: Pick<SourceChannel, 'connection_status'>) {
  return channel.connection_status === 'paused' || channel.connection_status === 'archived'
}
