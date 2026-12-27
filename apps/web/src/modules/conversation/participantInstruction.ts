import { installationText } from '../../lib/installationText'
import type { ConversationExecutionPreflightResponse, ConversationExecutionSummary, ConversationExecutionInitializeRequest, RoomDetail } from '@rainver/protocol'
import { runtimeChoice } from './runtimeChoice'

import { participantInstruction } from '@rainver/protocol'
export { participantInstruction }

type Choice = { value: string; label: string }
export type ParticipantChoices = { choices: Choice[]; selected?: string; text: string; sessionId: string }

/** What every participant change restates about an initialized conversation; null while it cannot be changed. */
function boundRequest(members: RoomDetail['agent_members'], summary: ConversationExecutionSummary) {
  const manager = members.find(m => m.role === 'manager')
  const pinned = summary.runtimes?.find(p => p.agent_id === manager?.agent_id) ?? summary.runtime
  if (!pinned || !summary.host || !summary.primary || !summary.participants_revision ||
    summary.state !== 'initialized' || !summary.participant_agent_ids || summary.dispatch_locked) return null
  return {
    selection: { execution_host_id: summary.host.host_id, primary: summary.primary.kind === 'managed'
      ? { kind: 'managed' as const } : { kind: 'location' as const, workspace_location_id: summary.primary.workspace_location_id } },
    runtime: runtimeChoice(pinned), participants_revision: summary.participants_revision,
  }
}

export function chairRequest(
  members: RoomDetail['agent_members'], summary: ConversationExecutionSummary, chairAgentId: string,
): ConversationExecutionInitializeRequest | null {
  const bound = boundRequest(members, summary)
  return bound && summary.participant_agent_ids!.includes(chairAgentId) ? { ...bound, chair_agent_id: chairAgentId } : null
}

export function prepareParticipantInstruction(
  command: NonNullable<ReturnType<typeof participantInstruction>>,
  members: RoomDetail['agent_members'], preview: ConversationExecutionPreflightResponse, selection?: string,
): { choices: Choice[] } | { request: ConversationExecutionInitializeRequest } | null {
  const { summary, available_participant_agents: allowed, available_runtime_profiles: profiles } = preview
  const bound = boundRequest(members, summary)
  if (!bound) return null
  const matches = members.filter(m => m.agent_name === command.name && allowed?.some(a => a.agent_id === m.agent_id))
  const candidates = matches.flatMap<Choice & { id: string; profile?: typeof profiles[number] }>(m => {
    const id = m.agent_id
    const active = summary.participant_agent_ids!.includes(id)
    if (command.action === 'join' && !active && !allowed?.some(a => a.agent_id === id && a.retained_thread)) {
      return profiles.filter(p => p.agent_id === id && p.usable && p.runtime_installation &&
        p.execution_host_id === summary.host?.host_id && p.runtime_profile_id).map(profile => ({
          id, profile, value: JSON.stringify([id, profile.runtime_profile_id]),
          label: [m.agent_name, profile.profile_name, profile.runtime_key, installationText(profile.runtime_installation, profile.account_label)].filter(Boolean).join(' · '),
        }))
    }
    return [{ id, profile: undefined, value: JSON.stringify([id]), label: m.agent_name }]
  })
  if (!candidates.length) return null
  const chosen = selection ? candidates.find(c => c.value === selection)
    : matches.length === 1 && candidates.length === 1 ? candidates[0] : undefined
  if (!chosen) return { choices: candidates.map(({ value, label }) => ({ value, label })) }
  const { id, profile } = chosen
  if (command.action !== 'join' && !summary.participant_agent_ids!.includes(id)) return null
  return { request: {
    ...bound,
    ...(command.action === 'chair' ? { chair_agent_id: id } : {
      participant_changes: [{ agent_id: id, participating: command.action === 'join' }],
      additional_runtimes: profile ? [runtimeChoice({ ...profile, runtime_installation: profile.runtime_installation! })] : [],
    }),
  } }
}
