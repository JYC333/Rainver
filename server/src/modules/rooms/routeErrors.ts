import { sendRouteError } from "../routeUtils/common.js";

/** A refused Room request: a body of the wrong shape is 422 with what is wrong with it. */
export function sendRoomError(reply: Parameters<typeof sendRouteError>[0], error: unknown) {
  if (error instanceof Error && error.name === "ZodError") {
    return reply.code(422).send({ detail: error.message });
  }
  return sendRouteError(reply, error);
}
