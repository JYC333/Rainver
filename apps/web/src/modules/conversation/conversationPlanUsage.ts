import type { ApiPlanUsageSnapshot, ConversationQuotaDisplayWindow } from '@rainver/protocol'
import { providersApi } from '../../api/client'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'

/**
 * Entering a conversation reuses a plan reading this young instead of asking
 * the vendor again (moving between conversations, or A → B → A); the
 * conversation's own five-minute quota re-read never queries a plan.
 */
export const PLAN_READING_REUSE_MS = 5 * 60_000
/** "Refresh" pressed again within this reuses the reading just taken. */
export const PLAN_MANUAL_REFRESH_FLOOR_MS = 15_000

type Entry = { snapshot?: ApiPlanUsageSnapshot; at?: number; inflight?: Promise<ApiPlanUsageSnapshot> }
/**
 * This tab's plan readings, keyed by viewer, Space, connection and the
 * connection's revision (`ConversationPlanSource.revision`: another key,
 * grant or profile is another revision) — the scope the server authorized the
 * reading in (`provider.plan_usage.refresh`). Never persisted; a logout clears
 * it, and an answer from an earlier session is not stored.
 */
const readings = new Map<string, Entry>()
registerInMemoryResidue(() => readings.clear())

const keyOf = (userId: string, spaceId: string, providerId: string, revision: string) => [String(sessionEpoch()), userId, spaceId, providerId, revision].join('\u0000')

/** Whether a reading was taken with this revision of the connection (an older server sends none). */
export function readingMatches(snapshot: ApiPlanUsageSnapshot, revision: string | undefined): boolean {
  return !snapshot.source_revision || !revision || snapshot.source_revision === revision
}

/**
 * One reading of the viewer's plan connection, at `revision`, in the
 * conversation's Space. Concurrent callers share one request; a young reading
 * of the same revision is reused (`force` only shortens how young). The
 * answer is kept under the revision it was taken with, so a reading of a key
 * replaced meanwhile is never reused for the new one. A failure clears only
 * this revision's kept reading. A command of the person's joined while it
 * still read an earlier revision is followed by one read of this revision
 * (`providersApi.refreshPlanUsage`).
 */
export function readPlanUsage(input: { userId: string; spaceId: string; providerId: string; revision?: string; force?: boolean; now?: number }): Promise<ApiPlanUsageSnapshot> {
  const revision = input.revision ?? ''
  const key = keyOf(input.userId, input.spaceId, input.providerId, revision)
  const entry = readings.get(key) ?? {}
  if (entry.inflight) return entry.inflight
  const now = input.now ?? Date.now()
  const reuse = input.force ? PLAN_MANUAL_REFRESH_FLOOR_MS : PLAN_READING_REUSE_MS
  if (entry.snapshot && entry.at !== undefined && now - entry.at < reuse) return Promise.resolve(entry.snapshot)
  const epoch = sessionEpoch()
  const inflight = providersApi.refreshPlanUsage(input.providerId, undefined, { spaceId: input.spaceId }, input.revision).then(snapshot => {
    if (sessionEpoch() === epoch) {
      const taken = snapshot.source_revision && revision ? keyOf(input.userId, input.spaceId, input.providerId, snapshot.source_revision) : key
      if (taken !== key) readings.delete(key)
      const kept = readings.get(taken)?.snapshot
      // A late answer never replaces a newer reading of the same revision.
      if (!kept || Date.parse(kept.checked_at) <= Date.parse(snapshot.checked_at)) readings.set(taken, { snapshot, at: Date.now() })
    }
    return snapshot
  }, error => {
    if (sessionEpoch() === epoch) readings.delete(key)
    throw error
  })
  readings.set(key, { ...entry, inflight })
  return inflight
}

/** The kept reading, if any, for a first render before any request settles. */
export function keptPlanUsage(userId: string, spaceId: string, providerId: string, revision?: string): ApiPlanUsageSnapshot | undefined {
  return readings.get(keyOf(userId, spaceId, providerId, revision ?? ''))?.snapshot
}

export function __clearPlanUsageForTests() { readings.clear() }

/**
 * A plan snapshot as the conversation's account windows: a plain `5h`/`7d`
 * window takes the shared ids, so it is labelled and timed like a native one;
 * model-prefixed windows keep their own label.
 */
export function planWindows(snapshot: ApiPlanUsageSnapshot): ConversationQuotaDisplayWindow[] {
  return snapshot.windows.map(window => ({
    id: window.label === '5h' ? 'five_hour' : window.label === '7d' ? 'seven_day' : `plan:${window.id}`,
    label: window.label, group: 'account' as const, utilization: window.used_pct,
    resets: window.resets_at, checked_at: snapshot.checked_at,
  }))
}
