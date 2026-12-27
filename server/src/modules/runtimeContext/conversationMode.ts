import { objectValue } from "../routeUtils/values.js";

export function isRoomConversation(value: unknown): boolean {
  return objectValue(value).execution_mode === "room_conversation.v1";
}
