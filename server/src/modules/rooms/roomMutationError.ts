import { RoomMutationError } from "../routeUtils/roomMutationError.js";
import { HttpError } from "../routeUtils/common.js";
export { RoomMutationError };

/** Carries a typed lower-level refusal into the Room vocabulary: 409/422 stay
 * marked and readable; any other status keeps its plain (unclassified) HttpError. */
export function roomRefusal(statusCode:number,message:string,body?:unknown):HttpError{
  return statusCode===409||statusCode===422?new RoomMutationError(statusCode,message,body):new HttpError(statusCode,message,body);
}
