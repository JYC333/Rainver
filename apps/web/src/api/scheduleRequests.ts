import { ScheduleRequestChosenSchema, ScheduleRequestOptionsSchema, type ScheduleRequestChosen, type ScheduleRequestOptions } from '@rainver/protocol'
import { callOperation, queryOperation } from './operations'

/**
 * The signed-in person's own schedule request card (`schedule.request.options` / `.choose`): the items of theirs it can
 * apply to, read live for this browser only, and their choice. Accepting goes through the Proposal accept with the
 * card revision the choice returned.
 */
export const scheduleRequestsApi = {
  options: async (proposalId: string, o: { spaceId?: string; signal?: AbortSignal }): Promise<ScheduleRequestOptions> => {
    const outcome = await queryOperation('schedule.request.options', { proposal_id: proposalId }, o)
    if (!('status' in outcome) || outcome.status !== 'succeeded') throw new Error('Could not load your items')
    return ScheduleRequestOptionsSchema.parse(outcome.data)
  },
  choose: async (proposalId: string, target: { category: ScheduleRequestOptions['choices'][number]['category']; id: string }, key: string, o: { spaceId?: string; signal?: AbortSignal }): Promise<ScheduleRequestChosen> => {
    const outcome = await callOperation('schedule.request.choose', { proposal_id: proposalId, ...target }, key, o)
    if (!('status' in outcome) || outcome.status !== 'succeeded') throw new Error('Could not save your choice')
    return ScheduleRequestChosenSchema.parse(outcome.data)
  },
}
