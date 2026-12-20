import type { ProjectMonitoringConfig } from '@rainver/protocol';
import { fingerprintOf } from '../projectOperationIdempotency.js';
/** The server computes the diff; a client cannot classify a scope expansion as presentation. */
export function monitoringDetailsOnly(current: ProjectMonitoringConfig, next: ProjectMonitoringConfig): boolean {
  const {
    language: _a,
    recommendation_count: _b,
    batch: _c,
    daily: _d,
    ...before
  } = current;
  const {
    language: _e,
    recommendation_count: _f,
    batch: _g,
    daily: _h,
    ...after
  } = next;
  if (fingerprintOf(before) !== fingerprintOf(after)) return false;
  for (const group of ['batch', 'daily'] as const) for (const key of ['candidates', 'pages', 'source_requests', 'model_runs'] as const) if (next[group][key] > current[group][key]) return false;
  return true;
}
/**
 * Only when it collects (the schedule, its collection rule in whatever zone the rule names) differs: the approved Source,
 * scope, limits, relevance and the Project's day boundary (`timezone`: local days, daily totals, digest) stay.
 */
export function monitoringScheduleOnly(current: ProjectMonitoringConfig, next: ProjectMonitoringConfig): boolean {
  const { schedule: _a, ...before } = current;
  const { schedule: _c, ...after } = next;
  return fingerprintOf(before) === fingerprintOf(after);
}
