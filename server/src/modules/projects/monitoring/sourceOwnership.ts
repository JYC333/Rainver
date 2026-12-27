import type { Queryable } from '../../routeUtils/common.js';
import { lockSourceChannelReference } from '../../sources/sourceMonitorParent.js';
import { hasGoalSchedulingOwner } from '../../sources/goals/scheduleOwnership.js';
import { MonitoringControlError } from './operationErrors.js';

export const TOPIC_OWNS_SOURCE = 'A collection topic already schedules this Source; use its results or ask its owner to supply this Project';

/**
 * The one ownership check of every Project monitoring path that can install, change or resume a schedule (propose,
 * activation approval, resume, start). Callers hold the Project row lock; the Source Channel lock taken here (share)
 * conflicts with a topic's takeover (`takeGoalSchedulingOwnership`, update), so the two serialize and exactly one
 * of them owns the Source. Refuses without naming the topic; a missing Channel is left to the Source check.
 */
export async function assertMonitoringOwnsSource(db: Queryable, spaceId: string, channelId: string): Promise<void> {
  await lockSourceChannelReference(db, spaceId, channelId);
  if (await hasGoalSchedulingOwner(db, spaceId, channelId)) throw new MonitoringControlError(409, TOPIC_OWNS_SOURCE);
}
