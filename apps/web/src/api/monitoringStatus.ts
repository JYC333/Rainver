import { MonitoringStatusListResultSchema, type MonitoringStatusListResult } from '@rainver/protocol'
import { queryOperation } from './operations'

/**
 * The signed-in person's own monitoring, schedules and automatic follow-ups (`monitoring.status.mine`): the owner-only
 * panel a conversation others read shows its person in place. Content-free; the answer goes to this browser only.
 */
export const monitoringStatusApi = {
  mine: async (input: { project_id?: string; cursor?: string }, o: { spaceId?: string; signal?: AbortSignal }): Promise<MonitoringStatusListResult> => {
    const outcome = await queryOperation('monitoring.status.mine', input, o)
    if (!('status' in outcome) || outcome.status !== 'succeeded') throw new Error('Could not load your monitoring status')
    return MonitoringStatusListResultSchema.parse(outcome.data)
  },
}
