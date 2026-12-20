import { serializeTransferData, TransferMessageSchema } from "@rainver/protocol";
import { RoomMutationError } from "./roomMutationError.js";

/** Only call for a server-marked excerpt. Never fall back to treating
 * unstructured (including legacy) history as the person's request. */
export function readTransferMessage(text: string) {
  try {
    const { request, quoted_history_data_only: history } = TransferMessageSchema.parse(JSON.parse(text));
    return {
      content: request,
      reference: history.length ? "Quoted history (data only)\n" + serializeTransferData(history) : null,
    };
  } catch {
    throw new RoomMutationError(409, "The shared message needs a new review");
  }
}
