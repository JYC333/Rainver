import { MonitoringStatusListResultSchema, type MonitoringStatusListResult, type ScheduleControlResult, type WorkCenterControlInput } from '@rainver/protocol'
import { callOperation, completedCommandData, queryOperation } from './operations'

/**
 * The signed-in person's own monitoring, schedules and automatic follow-ups (`monitoring.status.mine`): the owner-only
 * panel a conversation others read shows its person in place. Content-free; the answer goes to this browser only.
 */
export const monitoringStatusApi = {
  /** `scope: 'project'` with `project_id`: only that Project's work (the automation center's Project view). */
  mine: async (input: { project_id?: string; scope?: 'project'; limit?: number; cursor?: string }, o: { spaceId?: string; signal?: AbortSignal }): Promise<MonitoringStatusListResult> => {
    const outcome = await queryOperation('monitoring.status.mine', input, o)
    if (!('status' in outcome) || outcome.status !== 'succeeded') throw new Error('Could not load your monitoring status')
    return MonitoringStatusListResultSchema.parse(outcome.data)
  },
  /**
   * The automation center's control of one listed item (`work.center.control`): the same adapters and work decision as
   * the conversation's schedule tools. One attempt per explicit key; never retried.
   */
  control: async (input: WorkCenterControlInput, key: string, o: { spaceId?: string } = {}): Promise<ScheduleControlResult> =>
    completedCommandData(await callOperation('work.center.control', input, key, o)),
}
