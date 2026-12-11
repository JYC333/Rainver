import { commandReceipt } from '../../api/operations'
import { roomsApi, roomSendWasRefused } from '../../api/rooms'
import { spacePath } from '../../core/navigation'
import type { VoiceDestination } from './VoiceContinuation'

export function roomVoiceDestination(spaceId: string, roomId: string, sessionId: string, title: string): VoiceDestination {
  return {
    spaceId, title,
    draftKey: `room:${roomId}:${sessionId}`,
    href: spacePath(spaceId, `/rooms/${encodeURIComponent(roomId)}?conversation=${encodeURIComponent(sessionId)}`),
    verifyWritable: async signal => (await roomsApi.get(roomId, { spaceId, signal })).viewer_can_write,
    send: (content, key, signal) => commandReceipt('room.message.send', {
      room_id: roomId, session_id: sessionId, content, queue: true,
    }, key, { spaceId, signal }),
    sendWasRefused: roomSendWasRefused,
  }
}
