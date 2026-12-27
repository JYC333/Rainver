import { readBodyUpTo } from "./body.js";
import { OutboundGuardError } from "./errors.js";
import { parseOutboundHttpUrl, type OutboundGuard, type PinnedAddress } from "./guard.js";
import { pinnedAddressLookup } from "./pinnedLookup.js";
import { Agent, ProxyAgent } from "undici";

/**
 * How long a whole fetch — name resolution, every redirect hop, and the body —
 * may take when the caller names no budget of its own.
 *
 * Sized against what this is allowed to download rather than against a page
 * load: a Source's ceiling is 5 MiB by default, and two minutes for that is
 * ~43 KB/s, below any link a scan would otherwise succeed on. The paths that
 * take the default are a connection scan and the manual-URL / arXiv extract
 * that may pull a whole PDF. Do not leave them without a ceiling. Backfill
 * passes its own, smaller budget.
 */
export const DEFAULT_OUTBOUND_DEADLINE_MS = 120_000;
export const DEFAULT_MAX_REDIRECTS = 5;
/** Largest request body a guarded request may carry (form-encoded OAuth exchanges are far smaller). */
export const MAX_GUARDED_REQUEST_BODY_BYTES = 64 * 1024;

/**
 * Request headers that are credentials whatever a caller calls them. They are
 * dropped on a cross-origin hop even when they arrive in `headers`, so a caller
 * that puts a bearer in the wrong field still does not hand it to a redirect
 * target.
 */
const ALWAYS_CREDENTIAL_HEADERS = new Set(["authorization", "cookie", "proxy-authorization"]);

export interface PinnedFetchInit {
  method: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  redirect: "manual";
  /** Present only on a single-hop request (`maxRedirects: 0`); never replayed on a redirect. */
  body?: Uint8Array;
}

/**
 * Performs one guarded hop. Direct transports connect only to `pinned`;
 * an explicitly selected upstream proxy owns final target resolution.
 *
 * Supplied by the consumer because the guard owns which destinations may be
 * attempted while the HTTP transport owns how the socket is opened.
 */
export type PinnedFetch = (
  url: string,
  init: PinnedFetchInit,
  pinned: readonly PinnedAddress[],
) => Promise<Response>;

/**
 * `RequestInit` names the dispatcher of the undici that `@types/node` describes, not the installed one. The two only have
 * to work together at run time: Node 24 and 26 both accept a dispatcher of undici 7; 26 refuses one of undici 6, and 24
 * one of undici 8. `fetch.test.ts` sends through the real pair.
 */
type DispatchedRequestInit = Omit<RequestInit, "dispatcher"> & { dispatcher: unknown };

/**
 * Shared Node/undici transport for an address the guard has already approved.
 *
 * `globalThis.fetch` reads `dispatcher` from its init, so pinning needs no
 * second HTTP client — and a test that replaces `globalThis.fetch` still
 * intercepts this.
 *
 * `pipelining: 0` is doing two jobs and both are load-bearing. It stops a
 * connection kept alive for one pinned address from being handed to the next
 * request for the same name, whose pin may legitimately differ. And because
 * this dispatcher is per request and nothing closes it — the response body is
 * read after this returns — it is also what releases the socket: with
 * keep-alive left on, twenty sequential fetches leave twenty sockets open for
 * the Agent's idle timeout. Do not remove it as tidying.
 */
export const undiciPinnedFetch: PinnedFetch = (url, init, pinned) => {
  const request: DispatchedRequestInit = {
    method: init.method,
    headers: init.headers,
    signal: init.signal,
    redirect: init.redirect,
    ...(init.body ? { body: init.body } : {}),
    dispatcher: new Agent({ connect: { lookup: pinnedAddressLookup(pinned) }, pipelining: 0 }),
  };
  return globalThis.fetch(url, request as RequestInit);
};

/**
 * Explicit admin-selected HTTP CONNECT route. The proxy, not this process,
 * resolves the final target, so its destination policy is a separate trust
 * boundary; guardedFetch still validates each URL before handing it over.
 */
export function createUndiciProxyFetch(proxyUrl: string): { fetch: PinnedFetch; close: () => Promise<void> } {
  const parsed = new URL(proxyUrl);
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:")
    || !parsed.hostname || parsed.username || parsed.password || parsed.pathname !== "/"
    || parsed.search || parsed.hash) {
    throw new Error("Invalid managed-host HTTP proxy URL");
  }
  const agent = new ProxyAgent({ uri: parsed.toString(), pipelining: 0 });
  return {
    fetch: (url, init) => {
      const request: DispatchedRequestInit = {
        method: init.method,
        headers: init.headers,
        signal: init.signal,
        redirect: init.redirect,
        ...(init.body ? { body: init.body } : {}),
        dispatcher: agent,
      };
      return globalThis.fetch(url, request as RequestInit);
    },
    close: () => agent.close(),
  };
}

export interface GuardedRequest {
  url: string;
  /** Reject both a non-HTTPS initial URL and any redirect hop that downgrades to HTTP. */
  requireHttps?: boolean;
  method?: string;
  /** Sent on every hop, including after a redirect to another origin. */
  headers?: Record<string, string>;
  /**
   * Dropped the moment the chain leaves the first origin: an API key, a
   * bearer, a cookie. Separate from `headers` so a credential cannot leak by a
   * caller forgetting to name it in a list.
   */
  credentialHeaders?: Record<string, string>;
  /** Hard ceiling on the body read; the remainder is cancelled. */
  maxDownloadBytes: number;
  /** Whole-chain budget, name resolution included. */
  deadlineMs?: number;
  /** Maximum wait between body chunks. Renewed whenever more bytes arrive. */
  bodyIdleTimeoutMs?: number;
  signal?: AbortSignal;
  maxRedirects?: number;
  /** Admission immediately before each physical send, redirects included. Refusals propagate unchanged. */
  beforeSend?: (url: URL, signal: AbortSignal) => Promise<void>;
  /** Server-owned per-hop header resolution, after destination pinning. */
  headersForHop?: (url: URL, signal: AbortSignal) => Promise<{ headers?: Record<string,string>; credentialHeaders?: Record<string,string> }>;
  /** Opt-in bounded error bodies for Sources API diagnostics. */
  readErrorBody?: boolean;
  /**
   * Request body, at most {@link MAX_GUARDED_REQUEST_BODY_BYTES}. Accepted only
   * with an explicit `maxRedirects: 0`: a body (an OAuth code, a refresh token)
   * is never replayed to a redirect target, so a 3xx answers without a second send.
   */
  body?: Uint8Array | string;
}

export interface GuardedResponse {
  /** The URL the body came from, after every redirect. */
  url: string;
  status: number;
  ok: boolean;
  headers: Headers;
  /** Never longer than `maxDownloadBytes`. Empty for stream sinks and (by default) non-OK status; readErrorBody opts in. */
  bytes: Uint8Array;
  /** The body was longer than `maxDownloadBytes`, or the upstream declared that it was. */
  truncated: boolean;
}

/**
 * Streams a large guarded response without buffering it in this package.
 * Redirect, address, HTTPS and byte-limit checks still apply.
 */
export interface GuardedStreamSink {
  onResponse?: (response: { url: string; status: number; headers: Headers }) => void | Promise<void>;
  onChunk: (chunk: Uint8Array) => void | Promise<void>;
}

/**
 * Header names are folded to lower case so one spelling of a credential cannot
 * survive a strip that matched another. Two spellings of the same header
 * therefore collapse to the last one rather than combining into a list; no
 * caller sends a header twice, and reliable stripping is worth more than
 * multi-value support this has no use for.
 */
function lowerCaseHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) out[name.toLowerCase()] = value;
  return out;
}

/**
 * Fetches a URL through the guard: every hop's address is checked and then
 * connected to, credentials stop at the first origin, and the body is capped.
 */
export async function guardedFetch(
  request: GuardedRequest,
  deps: { guard: OutboundGuard; fetch: PinnedFetch },
  stream?: GuardedStreamSink,
): Promise<GuardedResponse> {
  const start = parseOutboundHttpUrl(request.url);
  if (request.requireHttps && start.protocol !== "https:") {
    throw new OutboundGuardError(422, "Outbound URL must use HTTPS");
  }
  const safeHeaders = lowerCaseHeaders(request.headers);
  const credentialHeaders = lowerCaseHeaders(request.credentialHeaders);
  const carriesCredentials = Object.keys(credentialHeaders).length > 0
    || Object.keys(safeHeaders).some((name) => ALWAYS_CREDENTIAL_HEADERS.has(name));
  const maxRedirects = request.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const body = request.body === undefined ? undefined
    : typeof request.body === "string" ? new TextEncoder().encode(request.body) : request.body;
  if (body !== undefined) {
    if (request.maxRedirects !== 0) throw new OutboundGuardError(422, "Outbound request body requires maxRedirects: 0");
    if (body.byteLength > MAX_GUARDED_REQUEST_BODY_BYTES) throw new OutboundGuardError(422, "Outbound request body is too large");
    if (["GET", "HEAD"].includes((request.method ?? "GET").toUpperCase())) {
      throw new OutboundGuardError(422, "Outbound GET/HEAD request cannot carry a body");
    }
  }

  const deadline = AbortSignal.timeout(request.deadlineMs ?? DEFAULT_OUTBOUND_DEADLINE_MS);
  const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;

  let current = start;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (request.requireHttps && current.protocol !== "https:") {
      throw new OutboundGuardError(422, "Outbound redirect must use HTTPS");
    }
    const sameOrigin = current.origin === start.origin;
    if (carriesCredentials && !sameOrigin && start.protocol === "https:" && current.protocol === "http:") {
      // The path and query of a credentialed request are as sensitive as the
      // credential; handing them to cleartext because an upstream asked is the
      // downgrade, whether or not the credential itself still travels.
      throw new OutboundGuardError(502, "Outbound URL redirected from https to http");
    }
    let headers = sameOrigin
      ? { ...safeHeaders, ...credentialHeaders }
      : Object.fromEntries(Object.entries(safeHeaders).filter(([name]) => !ALWAYS_CREDENTIAL_HEADERS.has(name)));

    const pinned = await deps.guard.pin(current, signal);
    const hopHeaders = await request.headersForHop?.(current, signal);
    if (hopHeaders) headers = { ...headers, ...lowerCaseHeaders(hopHeaders.headers), ...lowerCaseHeaders(hopHeaders.credentialHeaders) };
    signal.throwIfAborted();
    await request.beforeSend?.(current, signal);
    signal.throwIfAborted();
    const response = await deps.fetch(
      current.toString(),
      { method: request.method ?? "GET", headers, signal, redirect: "manual", ...(body ? { body } : {}) },
      pinned,
    );

    // 304 sits inside the redirect range but is an answer, not a hop: a
    // conditional request that is told "unchanged" has arrived.
    if (response.status === 304 || response.status < 300 || response.status >= 400) {
      return await readGuardedBody(
        current.toString(),
        response,
        request.maxDownloadBytes,
        request.bodyIdleTimeoutMs,
        stream,
        request.readErrorBody,
      );
    }
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location) {
      return { url: current.toString(), status: response.status, ok: false, headers: response.headers, bytes: new Uint8Array(0), truncated: false };
    }
    current = parseOutboundHttpUrl(new URL(location, current).toString());
  }
  throw new OutboundGuardError(502, "Outbound URL redirected too many times");
}

async function readGuardedBody(
  url: string,
  response: Response,
  maxDownloadBytes: number,
  bodyIdleTimeoutMs: number | undefined,
  stream: GuardedStreamSink | undefined,
  readErrorBody = false,
): Promise<GuardedResponse> {
  // A body nobody is going to read is still a transfer this process pays for,
  // and an upstream that answers an error with megabytes of HTML is ordinary.
  if (!response.ok && !readErrorBody) {
    await response.body?.cancel().catch(() => undefined);
    return { url, status: response.status, ok: false, headers: response.headers, bytes: new Uint8Array(0), truncated: false };
  }
  try {
    await stream?.onResponse?.({ url, status: response.status, headers: response.headers });
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }
  const { bytes, truncated } = await readBodyUpTo(response, maxDownloadBytes, {
    idleTimeoutMs: bodyIdleTimeoutMs,
    onChunk: stream?.onChunk,
    collectBytes: !stream,
  });
  return { url, status: response.status, ok: response.ok, headers: response.headers, bytes, truncated };
}
