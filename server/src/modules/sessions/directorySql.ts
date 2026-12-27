import { visibleRoomTranscriptSql } from "./messagePath.js";
import { roomConversationAudienceSql } from "../access/contentAccessSql.js";

/** Both the Project list and Recent require an existing Room membership.
 * $1 is the Space, $2 the viewer. Callers also restrict to readable Projects. */
export function roomDirectorySql() {
  const fromRooms = `
       FROM sessions s
       JOIN rooms room ON room.id = s.room_id AND room.space_id = s.space_id
       JOIN room_user_members member
         ON member.room_id = room.id AND member.space_id = room.space_id
        AND member.user_id = $2 AND member.status = 'active'`;
  const visible = `
      WHERE s.space_id = $1 AND s.status = 'active'
        AND room.status = 'active'
        AND ${roomConversationAudienceSql("s.space_id", "s.id", "$2")}`;
  const latestMessage = `
    FROM messages m
    WHERE m.space_id=s.space_id AND m.session_id=s.id AND m.role IN ('user','assistant')
      AND ${visibleRoomTranscriptSql({ alias: "m", spaceParam: "s.space_id", sessionParam: "s.id" })}
    ORDER BY m.created_at DESC, m.id DESC LIMIT 1`;
  return { fromRooms, visible, latestMessage };
}
