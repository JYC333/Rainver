import {AGENT_WRITE_BASIS_CHANGED} from '@rainver/protocol';
import {HttpError} from '../routeUtils/common.js';
/** A deterministic Agent definition/Runtime Profile validation failure or state
 * conflict. Only these sites are classified by the operation core; any other
 * HttpError remains an uncached internal or hidden failure. */
export class AgentMutationError extends HttpError {
  constructor(statusCode:400|409|422,message:string,responseBody?:unknown){super(statusCode,message,responseBody);this.name='AgentMutationError';}
}
/** The write's `expected` basis no longer matches what is stored: nothing was
 * written; the caller rereads. Carries a stable code so a client can tell it
 * from a business-rule 409 whose own message says what to do. */
export function basisChanged(message:string):AgentMutationError{
  return new AgentMutationError(409,message,{code:AGENT_WRITE_BASIS_CHANGED});
}
