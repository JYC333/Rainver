import type {SourceGoalDetail} from '@rainver/protocol'

/** Only an authored, version-bound label names a topic; conversation text is input. */
export function topicTitle(goal:SourceGoalDetail['goal'],empty=''):string {
 return goal.display?.title?.trim()||empty
}

/** A Channel topic (its collection is its Source monitor's own scan; no plan of its own). Its stored intent is only the
 * "Source — Monitor" label the scheduler wrote, never a person's request, so it is never shown as one. */
export function isChannelTopic(goal:SourceGoalDetail['goal']):boolean {
 return goal.follow_state?.collector==='channel'||(!goal.active_version_id&&goal.compatibility_json?.collector==='channel')
}
