import { commandReceipt } from '../../api/operations'
import { roomsApi, roomSendWasRefused } from '../../api/rooms'
import { roomConversationPath, spacePath } from '../../core/spacePath'
import type { VoiceDestination } from './VoiceContinuation'

export function roomVoiceDestination(spaceId: string, projectId: string | null | undefined, roomId: string, sessionId: string, title: string): VoiceDestination {
  return {
    spaceId, title,
    draftKey: `room:${roomId}:${sessionId}`,
    href: spacePath(spaceId, roomConversationPath(projectId, roomId, sessionId) ?? '/agent-work'),
    verifyWritable: async signal => (await roomsApi.get(roomId, { spaceId, signal })).viewer_can_write,
    send: (content, key, signal) => commandReceipt('room.message.send', {
      room_id: roomId, session_id: sessionId, content, queue: true,
    }, key, { spaceId, signal }),
    sendWasRefused: roomSendWasRefused,
  }
}
