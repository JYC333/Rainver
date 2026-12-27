import {HttpError} from './common.js';
/** A deterministic Room refusal written for the person; the operation core may
 * reflect its message and structured body. Any other HttpError stays internal or hidden. */
export class RoomMutationError extends HttpError {
  constructor(statusCode:409|422,message:string,body?:unknown){super(statusCode,message,body);this.name='RoomMutationError';}
}
