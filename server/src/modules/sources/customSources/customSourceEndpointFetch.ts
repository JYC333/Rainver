import { decodeTruncatedUtf8 } from "@rainver/outbound-guard";
import type { SourcePolicyEnvelope } from "@rainver/protocol";
import { HttpError } from "../../routeUtils/common.js";
import {
  fetchGuarded,
  outboundGuard,
  type GuardedResponse,
  type OutboundGuard,
} from "../outboundUrlSafety.js";
import { effectiveSourceExecutionLimits, type SourceExecutionSettings } from "../sourceExecutionPolicy.js";

/**
 * Shared by the create-flow test path and the scan worker's live path — both
 * need trusted server code to fetch `endpoint_url` and hand the HTML to the
 * sandboxed handler via `input.json` (the sandbox bootstrap blocks the
 * handler process's own network access unconditionally).
 *
 * Two checks run on every hop, the initial request and each redirect alike:
 * the handler policy envelope's `allowed_network_origins`, and the instance's
 * outbound boundary, which refuses an address inside this instance's own
 * network and then connects to the address it checked. They compose as one
 * guard rather than as a check followed by a fetch, so no caller can reach the
 * network having satisfied only one of them.
 */
export interface CustomSourceFetchCredential {
  header_name: string;
  header_value: string;
}

interface CustomSourceFetchOptions {
  signal?: AbortSignal;
  credential?: CustomSourceFetchCredential | null;
  /** Hard ceiling on the body; the rest is cancelled rather than buffered. */
  maxDownloadBytes: number;
  /** The outbound boundary; a test supplies one pinned at its fixture server. */
  guard?: OutboundGuard;
}

export function sourceStepFetchOptions(ctx: {
  deadlineAt: number;
  limits: { max_download_bytes: number };
  credential: CustomSourceFetchCredential | null;
  guard?: OutboundGuard;
}): CustomSourceFetchOptions {
  return {
    signal: AbortSignal.timeout(Math.max(1, ctx.deadlineAt - Date.now())),
    credential: ctx.credential,
    maxDownloadBytes: ctx.limits.max_download_bytes,
    ...(ctx.guard ? { guard: ctx.guard } : {}),
  };
}

export async function fetchCustomSourceEndpointHtml(
  endpointUrl: string | null,
  settings: SourceExecutionSettings,
  /** Shared envelope fields — both the Level 3 handler envelope and the Level 2 recipe envelope satisfy this. */
  policyEnvelope: SourcePolicyEnvelope,
  credential: CustomSourceFetchCredential | null = null,
  guard?: OutboundGuard,
): Promise<string> {
  if (!endpointUrl) return "";
  const maxBytes = effectiveSourceExecutionLimits(settings, policyEnvelope.limits).max_download_bytes;
  const response = await fetchAllowedOriginResponse(endpointUrl, policyEnvelope.allowed_network_origins, {
    credential,
    maxDownloadBytes: maxBytes,
    ...(guard ? { guard } : {}),
  });
  if (!response.ok) throw new HttpError(502, `Failed to fetch source endpoint (${response.status})`);
  return guardedResponseText(response);
}

/**
 * Shared live-fetch boundary for endpoint prefetch, declarative pipeline
 * fetch/follow/download/pagination steps, and the Recipe interpreter.
 */
export async function fetchAllowedOriginResponse(
  url: string,
  allowedNetworkOrigins: string[],
  options: CustomSourceFetchOptions,
): Promise<GuardedResponse> {
  return fetchGuarded({
    url,
    ...(options.credential
      ? { credentialHeaders: { [options.credential.header_name]: options.credential.header_value } }
      : {}),
    maxDownloadBytes: options.maxDownloadBytes,
    ...(options.signal ? { signal: options.signal } : {}),
  }, allowedOriginGuard(allowedNetworkOrigins, options.guard ?? outboundGuard));
}

/**
 * The envelope's origin allowlist, expressed as an outbound guard.
 *
 * A guard is consulted once per hop. This check belongs there. Wrapping it
 * here means a redirect cannot land on an origin the handler was never
 * allowed to reach. Do not keep a second path where one of the two checks
 * could be forgotten.
 */
function allowedOriginGuard(allowedNetworkOrigins: string[], inner: OutboundGuard): OutboundGuard {
  return {
    pin: async (url, signal) => {
      assertAllowedOrigin(url.toString(), allowedNetworkOrigins);
      return inner.pin(url, signal);
    },
  };
}

/** The body as text, already cut to the ceiling the fetch was given. */
export function guardedResponseText(response: GuardedResponse): string {
  return decodeTruncatedUtf8(response.bytes);
}

function assertAllowedOrigin(url: string, allowedNetworkOrigins: string[]): void {
  let origin: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("unsupported protocol");
    origin = parsed.origin;
  } catch {
    throw new HttpError(422, "endpoint_url must be a valid HTTP(S) URL");
  }

  const allowed = new Set(
    allowedNetworkOrigins.flatMap((candidate) => {
      try {
        const parsed = new URL(candidate);
        return parsed.protocol === "https:" || parsed.protocol === "http:" ? [parsed.origin] : [];
      } catch {
        return [];
      }
    }),
  );
  if (!allowed.has(origin)) {
    throw new HttpError(403, `Source endpoint origin is not allowed by the handler policy envelope: ${origin}`);
  }
}
