import {performJobEffect} from '../jobs/effectAuthority.js';
import {
  createOutboundGuard,
  guardedFetch,
  OutboundAddressRefusedError,
  OutboundGuardError,
  undiciPinnedFetch,
  type GuardedRequest,
  type GuardedResponse,
  type GuardedStreamSink,
  type OutboundGuard,
} from "@rainver/outbound-guard";
import { HttpError } from "../routeUtils/common.js";

/**
 * The control plane's side of the one outbound boundary.
 *
 * The address policy, redirect rules, byte ceiling and pinned undici transport
 * live in `@rainver/outbound-guard`, shared with the host daemon. This adapter
 * translates guard failures into the gateway's own error type.
 */
export { isBlockedAddress } from "@rainver/outbound-guard";
export type { GuardedResponse, OutboundGuard } from "@rainver/outbound-guard";

/** This instance's boundary. One instance: it holds no per-request state. */
export const outboundGuard: OutboundGuard = createOutboundGuard();

/** What the boundary itself answers about an address or where it leads, never what a caller's sink or throttle throws. */
export class OutboundBoundaryError extends HttpError {
  constructor(status: number, message: string) {
    super(status, message);
    this.name = "OutboundBoundaryError";
  }
}

/**
 * The boundary refused the address, rather than the URL being malformed.
 *
 * Carried as its own class so a scan can decide whether retrying is sensible
 * without reading the message — which is deliberately the same whether the name
 * resolved into this instance's network or resolved nowhere at all. That choice
 * must be the same for every refusal.
 */
export class OutboundRefusedError extends OutboundBoundaryError {
  constructor(message: string) {
    super(422, message);
    this.name = "OutboundRefusedError";
  }
}

/**
 * Fetches a user-influenced URL through the boundary.
 *
 * Every server outbound call that takes a URL from a Source, a Recipe, a
 * handler or a redirect goes through here. Provider API calls do not.
 * `base_url` may name a private address, because a local Ollama is a real
 * deployment.
 */
export async function fetchGuarded(
  request: GuardedRequest,
  guard: OutboundGuard = outboundGuard,
  /** Takes the body as it arrives instead of collecting it. */
  stream?: GuardedStreamSink,
): Promise<GuardedResponse> {
  try {
    return await guardedFetch(request, { guard, fetch: (url,init,pinned)=>performJobEffect(()=>undiciPinnedFetch(url,init,pinned)) }, stream);
  } catch (error) {
    if (error instanceof OutboundAddressRefusedError) throw new OutboundRefusedError(error.message);
    if (error instanceof OutboundGuardError) throw new OutboundBoundaryError(error.status, error.message);
    throw error;
  }
}
