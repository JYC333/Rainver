import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { once } from "node:events";
import { connect, type AddressInfo, type Socket } from "node:net";
import { Duplex, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ServerConfig } from "../../../config.js";
import {
  ProviderCommandValidationError,
  ProviderSendBindingChangedError,
  resolveProviderCommandStore,
  type ProviderCommandStore,
} from "../commands/store.js";
import {
  leaseSendBindingHolds,
  providerProxyLeases,
  setProviderProxyBaseUrlForProcess,
  type ResolvedProviderProxyLease,
  type ProviderProxyLeaseRegistry,
  type ProviderProxyRoute,
} from "./lease.js";
import { subscriptionEgressLeases } from "./subscriptionEgress.js";
import { modelOnlyRequestRefusal, parseRequestJson } from "./modelOnlyPolicy.js";
import {
  directFetch,
  fetchWithNetworkProfile,
  providerNetworkBinding,
  type NetworkRoute,
  type ResolvedNetworkProfile,
} from "../../networkProfiles/index.js";
import type { Queryable } from "../../routeUtils/common.js";
import { CredentialSpendDeniedError, lockAutomationCredentialSpend } from "../../policy/credentialSpend.js";
import { SpaceExternalEgressDenied } from "../../retrieval/egress/egressPolicy.js";
import { readSpaceRetrievalSettings } from "../../retrieval/settings.js";
import {
  recordAttributedUsageObservation as recordUsage,
  resolveUsageObservationAttribution as resolveUsageAttribution,
  type UsageAttribution,
  type UsageObservation,
} from "../../usage/index.js";

const MAX_PROXY_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_PROXY_USAGE_PARSE_BYTES = 2 * 1024 * 1024;
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
// The fetch implementation used for the upstream request transparently
// decodes content-encoding. These headers describe the encoded representation,
// not the decoded body that this proxy sends to the client.
const DECODED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
]);

export interface ProviderProxyServerHandle {
  baseUrl: string;
  close(): Promise<void>;
}

interface ProviderProxyServerDeps {
  leaseRegistry?: ProviderProxyLeaseRegistry;
  commandStore?: Pick<ProviderCommandStore, "resolveProviderApiKey">;
  resolveUsageAttribution?: (observation: UsageObservation) => Promise<UsageAttribution>;
  recordUsageObservation?: (
    observation: UsageObservation,
    attribution: UsageAttribution,
  ) => Promise<void>;
  fetch?: typeof fetch;
  /** The Provider's network binding now (`providerNetworkBinding`); a test may supply its own. */
  networkBinding?: NetworkBindingReader;
  connectSubscription?: (options: { host: string; port: number }) => ReturnType<typeof connect>;
}

export async function startProviderProxyServer(
  config: ServerConfig,
  deps: ProviderProxyServerDeps = {},
): Promise<ProviderProxyServerHandle> {
  const leaseRegistry = deps.leaseRegistry ?? providerProxyLeases;
  const server = createServer((request, response) => {
    void handleProviderProxyRequest(config, request, response, {
      leaseRegistry,
      commandStore: deps.commandStore,
      resolveUsageAttribution: deps.resolveUsageAttribution,
      recordUsageObservation: deps.recordUsageObservation,
      fetch: deps.fetch,
      networkBinding: deps.networkBinding,
    }).catch(() => {
      if (response.destroyed) return;
      if (!response.headersSent) {
        sendJson(response, 502, { error: "provider_proxy_failed" });
      } else {
        response.destroy();
      }
    });
  });
  const clients = new Set<Socket>();
  server.on("connection", (client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
  });
  server.on("connect", (request, client, head) => handleSubscriptionConnect(request, client, head, deps.connectSubscription ?? connect));

  const host = config.providerProxyListenHost;
  // Port 0 is the OS-assigned port. A published, therefore
  // fixed, port is what makes the proxy reachable from a paired execution
  // host, so the deployment opts in rather than the port moving on restart.
  await listen(server, host, config.providerProxyPort);
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  setProviderProxyBaseUrlForProcess(
    `http://${config.sandboxRunnerServerHost}:${address.port}`,
    config.providerProxyExternalBaseUrl,
  );
  subscriptionEgressLeases.setBaseUrl(`http://${config.sandboxRunnerServerHost}:${address.port}`);
  let closing: Promise<void> | undefined;
  return {
    baseUrl,
    close: () => closing ??= new Promise<void>((resolve, reject) => {
      server.close((err) => {
        setProviderProxyBaseUrlForProcess(null, null);
        subscriptionEgressLeases.setBaseUrl(null);
        return err ? reject(err) : resolve();
      });
      // Includes CONNECT sockets, which HTTP's closeAllConnections skips.
      for (const client of clients) client.destroy();
    }),
  };
}

const SUBSCRIPTION_CONNECT_TIMEOUT_MS = 15_000;

function handleSubscriptionConnect(
  request: IncomingMessage,
  client: Duplex,
  head: Buffer,
  dial: NonNullable<ProviderProxyServerDeps["connectSubscription"]>,
): void {
  // The HTTP server hands ownership of the socket to the CONNECT handler.
  client.on("error", () => client.destroy());
  const auth = basicProxyAuth(request.headers["proxy-authorization"]);
  const target = connectTarget(request.url);
  if (!auth || !target || !subscriptionEgressLeases.authorize(auth.id, auth.token, target.host, target.port)) {
    client.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=subscription-egress\r\n\r\n");
    return;
  }
  const upstream = dial({ host: target.host, port: target.port });
  const connectDeadline = setTimeout(() => upstream.destroy(), SUBSCRIPTION_CONNECT_TIMEOUT_MS);
  connectDeadline.unref();
  upstream.once("connect", () => {
    clearTimeout(connectDeadline);
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    client.pipe(upstream); upstream.pipe(client);
  });
  upstream.once("error", () => client.destroy());
  client.once("close", () => upstream.destroy());
  upstream.once("close", () => {
    clearTimeout(connectDeadline);
    if (!upstream.readableEnded) client.destroy();
  });
}

function basicProxyAuth(value: string | undefined): { id: string; token: string } | null {
  if (!value?.startsWith("Basic ")) return null;
  try {
    const decoded = Buffer.from(value.slice(6), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    return separator > 0 ? { id: decoded.slice(0, separator), token: decoded.slice(separator + 1) } : null;
  } catch { return null; }
}

function connectTarget(value: string | undefined): { host: string; port: number } | null {
  if (!value) return null;
  const separator = value.lastIndexOf(":");
  if (separator <= 0) return null;
  const host = value.slice(0, separator).replace(/^\[|\]$/g, "");
  const port = Number(value.slice(separator + 1));
  return host && Number.isInteger(port) ? { host, port } : null;
}

async function handleProviderProxyRequest(
  config: ServerConfig,
  request: IncomingMessage,
  response: ServerResponse,
  deps: {
    leaseRegistry: ProviderProxyLeaseRegistry;
    commandStore?: Pick<ProviderCommandStore, "resolveProviderApiKey">;
    resolveUsageAttribution?: (observation: UsageObservation) => Promise<UsageAttribution>;
    recordUsageObservation?: (
      observation: UsageObservation,
      attribution: UsageAttribution,
    ) => Promise<void>;
    fetch?: typeof fetch;
    networkBinding?: NetworkBindingReader;
  },
): Promise<void> {
  const parsed = new URL(request.url ?? "/", "http://provider-proxy.local");
  const parts = parsed.pathname.split("/").filter(Boolean);
  const route = providerProxyRoute(parts[0]);
  if (!route || !parts[1]) {
    sendJson(response, 404, { error: "provider_proxy_route_not_found" });
    return;
  }

  const token = requestLeaseToken(request);
  if (!token) {
    sendJson(response, 401, { error: "provider_proxy_token_required" });
    return;
  }

  const lease = deps.leaseRegistry.resolve(decodeURIComponent(parts[1]), token);
  if (!lease || lease.route !== route) {
    sendJson(response, 401, { error: "provider_proxy_token_invalid" });
    return;
  }
  const usageSequence = ++lease.usage_sequence;

  // The body first: a client may hold it back for as long as it likes, so nothing that authorizes the send is
  // read before it is complete. The send admission below runs after it and after every check of the request.
  const body = await readBody(request);
  const upstreamPath = `/${parts.slice(2).join("/")}`;
  // Parsed once, only for a lease that judges the body; an ordinary lease forwards it untouched.
  const json = lease.request_policy === "model_only" || lease.pinned_model ? parseRequestJson(body) : null;
  if (lease.request_policy === "model_only") {
    // Judged on the lease, so the same token is held to it on every path.
    const refusal = modelOnlyRequestRefusal({
      route,
      method: request.method,
      path: upstreamPath,
      search: parsed.search,
      contentType: firstHeader(request.headers["content-type"]) ?? undefined,
      json,
      model: lease.model,
    });
    if (refusal) {
      sendJson(response, 403, { error: "provider_proxy_request_not_leased", reason: refusal });
      return;
    }
  }
  if (lease.pinned_model && methodMayHaveBody(request.method)) {
    // A request that names no model would let the local server pick one —
    // possibly a cloud-forwarded one — so the pin needs the model named.
    if (stringValue(recordValue(json?.value).model) !== lease.pinned_model) {
      sendJson(response, 403, { error: "provider_proxy_model_not_leased" });
      return;
    }
  }
  const attributionObservation = providerProxyUsageObservation(lease, null);
  const attribution = deps.resolveUsageAttribution
    ? await deps.resolveUsageAttribution(attributionObservation)
    : await resolveUsageAttribution(config, attributionObservation);
  const upstreamUrl = upstreamRequestUrl(lease.upstream_base_url, upstreamPath, parsed.search);
  // The lease itself, first: revoked (its Host, its Run, by id) or expired while the body was awaited, nothing is sent.
  if (!deps.leaseRegistry.isLive(lease)) {
    sendJson(response, 401, { error: "provider_proxy_token_invalid" });
    return;
  }
  // The send admission, read last before the request leaves and after the body and every check of it, in one short
  // transaction (`resolveProviderApiKey` with an admission): the Provider and its grant in the lease's Space held as
  // they stand now and still resolving to the lease's own target (`leaseSendBindingHolds`), then — on the same
  // transaction, in the send gates' order Provider → grant → profile — the network profile the grant names held and
  // the transport the send takes chosen from it (`leaseSendTransport`), then the credential. The request leaves on
  // that transport alone, after the commit, with the lease live once more. A change of the endpoint, model, route or
  // key committed while the body was awaited is seen here and nothing is sent; one committed after this admission
  // does not recall a send already admitted. No transaction is held across the upstream wait.
  const readBinding = deps.networkBinding ?? ((tx, spaceId, providerId, url) => providerNetworkBinding(tx, spaceId, providerId, url, { lock: true }));
  const launchId = lease.launch_id;
  let transport: typeof fetch | null = null;
  let apiKey: string;
  try {
    const commandStore = deps.commandStore ?? resolveProviderCommandStore(config);
    apiKey = await commandStore.resolveProviderApiKey(lease.space_id, lease.provider_id, {
      ...(launchId !== null && {
        beforeProvider: async tx => {
          // Use Delivery's lock order so the Space settings writer and this
          // admission are ordered before any Run or Provider rows are held.
          await tx.query("SELECT pg_advisory_xact_lock_shared(hashtext($1))", [`runtime-egress-settings:${lease.space_id}`]);
          // Claim, cancellation and settlement change the Run before the attempt. Hold the Run
          // before Provider and route rows, as reads that hold both already do.
          const { rows } = await tx.query<{ status: string }>(
            "SELECT status FROM runs WHERE space_id = $1 AND id = $2 FOR SHARE",
            [lease.space_id, lease.run_id],
          );
          if (rows[0]?.status !== "running") throw new ProviderProxyLaunchInactiveError();
          // Automation archive/fire take the exclusive settings lock before
          // their Automation and grant rows. Hold only the qualifying grant
          // here, before any Provider rows, for the rest of this admission.
          if (lease.automation_grant_root_run_id !== null) {
            await lockAutomationCredentialSpend(tx, lease.space_id, lease.automation_grant_root_run_id);
          }
        },
      }),
      holds: provider => leaseSendBindingHolds(lease, provider),
      route: async tx => {
        const selected = leaseSendTransport(lease, await readBinding(tx, lease.space_id, lease.provider_id, lease.upstream_base_url));
        if (launchId !== null) {
          // Resume bind can hold Provider rows before writing the attempt. Read the latest committed
          // binding here without an attempt row lock. This read admits the launch as of its snapshot.
          const { rows } = await tx.query<{ launch_id: string | null; status: string; cancel_requested_at: Date | null }>(
            `SELECT launch_id, status, cancel_requested_at FROM run_attempts
              WHERE space_id = $1 AND run_id = $2 ORDER BY attempt_number DESC LIMIT 1`,
            [lease.space_id, lease.run_id],
          );
          const attempt = rows[0];
          if (attempt?.launch_id !== launchId || attempt.status !== "running" || attempt.cancel_requested_at !== null) {
            throw new ProviderProxyLaunchInactiveError();
          }
          // leaseSendTransport already proved a local lease still takes its
          // bound direct route. An external lease lacks the local model and
          // redirect guarantees even if its current profile sends directly.
          if (!lease.local_destination && !(await readSpaceRetrievalSettings(tx, lease.space_id)).externalEgressEnabled) {
            throw new SpaceExternalEgressDenied();
          }
        }
        transport = selected;
      },
    });
  } catch (error) {
    if (error instanceof CredentialSpendDeniedError) {
      sendJson(response, 403, { error: "provider_proxy_automation_grant_missing" });
      return;
    }
    if (error instanceof ProviderProxyLaunchInactiveError) {
      sendJson(response, 403, { error: "provider_proxy_launch_inactive" });
      return;
    }
    if (error instanceof SpaceExternalEgressDenied) {
      sendJson(response, 403, { error: "provider_proxy_external_egress_disabled" });
      return;
    }
    if (error instanceof ProviderSendRouteChangedError) {
      sendJson(response, 403, { error: "provider_proxy_route_changed" });
      return;
    }
    if (error instanceof ProviderSendBindingChangedError) {
      sendJson(response, 403, { error: "provider_proxy_binding_changed" });
      return;
    }
    const status = error instanceof ProviderCommandValidationError ? 400 : 404;
    sendJson(response, status, { error: "provider_proxy_credential_unavailable" });
    return;
  }
  // No route was admitted with the credential (a store that did not run the admission): nothing is sent.
  const admitted = transport as typeof fetch | null;
  if (!admitted) {
    sendJson(response, 403, { error: "provider_proxy_binding_changed" });
    return;
  }
  const fetchImpl = deps.fetch ?? admitted;
  const client = new AbortController();
  const onClose = () => {
    if (!response.writableFinished) client.abort();
  };
  response.once("close", onClose);
  try {
    if (response.destroyed) return;
    // The last check before the request leaves, with no await between it and the send: a lease revoked or expired
    // while the credential was being resolved sends nothing.
    if (!deps.leaseRegistry.isLive(lease)) {
      sendJson(response, 401, { error: "provider_proxy_token_invalid" });
      return;
    }
    const upstream = await fetchImpl(upstreamUrl, {
      signal: client.signal,
      method: request.method ?? "GET",
      headers: upstreamHeaders(route, request, apiKey),
      body: methodMayHaveBody(request.method) ? body : undefined,
      // A local destination is the upstream it names: a redirect elsewhere is not followed, nor passed on.
      ...(lease.local_destination ? { redirect: "manual" as const } : {}),
    });
    if (lease.local_destination && (upstream.type === "opaqueredirect" || (upstream.status >= 300 && upstream.status < 400))) {
      await upstream.body?.cancel().catch(() => undefined);
      sendJson(response, 502, { error: "provider_proxy_redirect_refused" });
      return;
    }

    await forwardUpstreamResponse(
      config,
      response,
      upstream,
      lease,
      usageSequence,
      attribution,
      deps.recordUsageObservation,
    );
  } finally {
    response.off("close", onClose);
  }
}

class ProviderProxyLaunchInactiveError extends Error {}

type NetworkBindingReader = (db: Queryable, spaceId: string, providerId: string, url: string) => Promise<{
  profileId: string | null; digest: string | null; route: NetworkRoute; profile: ResolvedNetworkProfile | null;
}>;

/** A send refused because the route its lease was admitted on no longer holds (`leaseSendTransport`). */
class ProviderSendRouteChangedError extends Error {
  constructor() {
    super("The Provider's network route changed since this lease was minted");
    this.name = "ProviderSendRouteChangedError";
  }
}

/**
 * The transport one send takes, chosen from the network binding read (and held) in the send's own admission
 * transaction. A lease judged local holds only on the route it was judged on: the profile the Provider's grant names
 * still the one it was minted on, with the same values, reaching the upstream directly — and it then goes over an
 * explicit direct connection (`directFetch`), never a proxy the process environment sets. Rerouted since (another
 * profile, a changed proxy or bypass list, a deleted profile) it is refused, never sent over the new route under the
 * old local authorization; a local lease is never turned into a proxied send. Any other lease takes the route its
 * grant's profile gives now (`fetchWithNetworkProfile` on the values just held), never one read before the admission;
 * a profile named but no longer readable vouches for no route and is refused.
 */
function leaseSendTransport(
  lease: Pick<ResolvedProviderProxyLease, "local_destination" | "network_profile_id" | "network_profile_digest">,
  network: Awaited<ReturnType<NetworkBindingReader>>,
): typeof fetch {
  if (lease.local_destination) {
    if (network.route !== "direct" || network.profileId !== lease.network_profile_id || network.digest !== lease.network_profile_digest) {
      throw new ProviderSendRouteChangedError();
    }
    return directFetch;
  }
  if (network.profileId && !network.profile) throw new ProviderSendRouteChangedError();
  return fetchWithNetworkProfile(network.profile);
}

function providerProxyRoute(value: string | undefined): ProviderProxyRoute | null {
  return value === "anthropic" || value === "openai" ? value : null;
}

async function forwardUpstreamResponse(
  config: ServerConfig,
  response: ServerResponse,
  upstream: Response,
  lease: ResolvedProviderProxyLease,
  usageSequence: number,
  attribution: UsageAttribution,
  recordUsageObservation?: (
    observation: UsageObservation,
    attribution: UsageAttribution,
  ) => Promise<void>,
): Promise<void> {
  response.statusCode = upstream.status;
  upstream.headers.forEach((value, key) => {
    const normalized = key.toLowerCase();
    if (!HOP_BY_HOP_HEADERS.has(normalized) && !DECODED_RESPONSE_HEADERS.has(normalized)) {
      response.setHeader(key, value);
    }
  });

  if (!upstream.body) {
    await recordProviderProxyUsage(config, lease, usageSequence, upstream, null, attribution, recordUsageObservation);
    response.end();
    return;
  }

  if (shouldInspectJsonUsage(upstream)) {
    const inspected = await readResponseBodyForUsage(upstream.body, MAX_PROXY_USAGE_PARSE_BYTES);
    if (inspected.complete) {
      await recordProviderProxyUsage(
        config,
        lease,
        usageSequence,
        upstream,
        proxyUsageMetadata(inspected.body),
        attribution,
        recordUsageObservation,
      );
      response.end(inspected.body);
      return;
    }

    await recordProviderProxyUsage(config, lease, usageSequence, upstream, null, attribution, recordUsageObservation);
    await pipeReaderToResponse(inspected.reader, response, inspected.chunks);
    return;
  }

  await recordProviderProxyUsage(config, lease, usageSequence, upstream, null, attribution, recordUsageObservation);
  // Awaited, so a stream the provider breaks mid-generation rejects this
  // request instead of raising an unhandled 'error' that ends the process;
  // a client that disconnects cancels the upstream body the same way.
  await pipeline(Readable.fromWeb(upstream.body), response);
}

function shouldInspectJsonUsage(upstream: Response): boolean {
  if (!upstream.ok) return false;
  if (upstream.headers.has("content-encoding")) return false;
  const contentType = upstream.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("json")) return false;
  const contentLength = upstream.headers.get("content-length");
  if (contentLength) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > MAX_PROXY_USAGE_PARSE_BYTES) return false;
  }
  return true;
}

async function readResponseBodyForUsage(
  body: ReadableStream<Uint8Array>,
  limitBytes: number,
): Promise<
  | { complete: true; body: Buffer }
  | { complete: false; chunks: Buffer[]; reader: ReadableStreamDefaultReader<Uint8Array> }
> {
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { complete: true, body: Buffer.concat(chunks, total) };
    const chunk = Buffer.from(value);
    chunks.push(chunk);
    total += chunk.length;
    if (total > limitBytes) return { complete: false, chunks, reader };
  }
}

/**
 * Replays the chunks already read for usage inspection, then streams the rest
 * of the upstream body. Whichever side stops first, the upstream body is
 * released: a client that hangs up mid-stream must not leave the upstream
 * connection and its buffered chunks held until the process restarts.
 */
export async function pipeReaderToResponse(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  response: ServerResponse,
  replay: readonly Buffer[],
): Promise<void> {
  try {
    for (const chunk of replay) {
      if (!(await writeResponseChunk(response, chunk))) return;
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        response.end();
        return;
      }
      if (!(await writeResponseChunk(response, Buffer.from(value)))) return;
    }
  } finally {
    if (!response.writableEnded) await reader.cancel().catch(() => undefined);
  }
}

/** False once the client has gone: a socket that closed emits 'close', never 'drain'. */
async function writeResponseChunk(response: ServerResponse, chunk: Buffer): Promise<boolean> {
  if (response.destroyed) return false;
  if (response.write(chunk)) return true;
  const gone = new AbortController();
  const onClose = () => gone.abort();
  response.once("close", onClose);
  try {
    await once(response, "drain", { signal: gone.signal });
    return true;
  } catch (error) {
    if (gone.signal.aborted) return false;
    throw error;
  } finally {
    response.off("close", onClose);
  }
}

interface ProxyUsageMetadata {
  model: string | null;
  providerUsage: Record<string, unknown>;
}

function proxyUsageMetadata(body: Buffer): ProxyUsageMetadata | null {
  const parsed = parseJsonObject(body);
  if (!parsed) return null;
  const usage = recordValue(parsed.usage);
  return {
    model: stringValue(parsed.model),
    providerUsage: usage,
  };
}

async function recordProviderProxyUsage(
  config: ServerConfig,
  lease: ResolvedProviderProxyLease,
  usageSequence: number,
  upstream: Response,
  metadata: ProxyUsageMetadata | null,
  attribution: UsageAttribution,
  recordUsageObservation?: (
    observation: UsageObservation,
    attribution: UsageAttribution,
  ) => Promise<void>,
): Promise<void> {
  if (!upstream.ok) return;
  const observation = providerProxyUsageObservation(lease, metadata, usageSequence);
  try {
    if (recordUsageObservation) await recordUsageObservation(observation, attribution);
    else await recordUsage(config, observation, attribution);
  } catch {
    console.warn("[provider-proxy] failed to record upstream usage");
  }
}

function providerProxyUsageObservation(
  lease: ResolvedProviderProxyLease,
  metadata: ProxyUsageMetadata | null,
  usageSequence?: number,
): UsageObservation {
  const providerUsage = metadata?.providerUsage ?? {};
  return {
    space_id: lease.space_id,
    event_type: "llm.generation",
    source_type: "provider_proxy",
    execution_channel: "provider_proxy",
    meter_subject_type: "run",
    meter_subject_id: lease.run_id,
    run_id: lease.run_id,
    source_resource_type: "run",
    source_resource_id: lease.run_id,
    space_system_task: true,
    root_run_id: lease.root_run_id,
    parent_run_id: lease.parent_run_id,
    run_group_id: lease.run_group_id,
    session_id: lease.session_id,
    agent_id: lease.agent_id,
    project_id: lease.project_id,
    project_folder_id: lease.project_folder_id,
    trigger_origin: lease.trigger_origin,
    runtime_key: lease.runtime_key,
    provider_id: lease.provider_id,
    provider_type: lease.provider_type ?? lease.route,
    provider_name_snapshot: lease.provider_name_snapshot,
    vendor: lease.route === "anthropic" ? "anthropic" : "openai",
    model: metadata?.model ?? lease.model,
    provider_usage: providerUsage,
    usage_accuracy: hasUsage(providerUsage) ? "proxy_observed" : "unknown",
    idempotency_key: lease.invocation_audit_refs
      ? `${lease.invocation_audit_refs.usage_source_id}:proxy:${usageSequence ?? 0}`
      : undefined,
    metadata: lease.invocation_audit_refs
      ? { runtime_context_audit_refs: lease.invocation_audit_refs }
      : {},
    dimensions: {
      provider_proxy_route: lease.route,
      ...(lease.invocation_audit_refs
        ? {
            delivery_id: lease.invocation_audit_refs.delivery_id,
            invocation_snapshot_id: lease.invocation_audit_refs.invocation_snapshot_id,
            execution_control_snapshot_id: lease.invocation_audit_refs.execution_control_snapshot_id,
            usage_source_id: lease.invocation_audit_refs.usage_source_id,
          }
        : {}),
    },
  };
}

function parseJsonObject(body: Buffer): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(body.toString("utf8"));
    return recordValue(parsed);
  } catch {
    return null;
  }
}

function recordValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function hasUsage(value: Record<string, unknown>): boolean {
  return Object.values(value).some(hasUsageValue);
}

function hasUsageValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.some(hasUsageValue);
  if (typeof value === "object") return Object.values(value).some(hasUsageValue);
  return false;
}

function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function requestLeaseToken(request: IncomingMessage): string | null {
  const auth = firstHeader(request.headers.authorization);
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) return match[1].trim();
  }
  return (
    firstHeader(request.headers["anthropic-auth-token"]) ??
    firstHeader(request.headers["x-api-key"]) ??
    null
  );
}

function firstHeader(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  if (!methodMayHaveBody(request.method)) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_PROXY_REQUEST_BYTES) {
      throw new Error("provider proxy request body too large");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function methodMayHaveBody(method: string | undefined): boolean {
  const normalized = (method ?? "GET").toUpperCase();
  return normalized !== "GET" && normalized !== "HEAD";
}

function upstreamHeaders(
  route: ProviderProxyRoute,
  request: IncomingMessage,
  apiKey: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.headers)) {
    const normalized = key.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(normalized) ||
      normalized === "host" ||
      normalized === "content-length" ||
      normalized === "authorization" ||
      normalized === "x-api-key" ||
      normalized === "anthropic-auth-token"
    ) {
      continue;
    }
    const first = firstHeader(value);
    if (first !== null) headers[key] = first;
  }
  headers.authorization = `Bearer ${apiKey}`;
  // Do not ask the upstream for a compressed representation. The proxy uses
  // fetch, which may transparently decode compressed responses; requesting the
  // identity representation also avoids forwarding representation metadata
  // that cannot describe the body sent to the CLI client.
  headers["accept-encoding"] = "identity";
  if (route === "anthropic") headers["x-api-key"] = apiKey;
  return headers;
}

function upstreamRequestUrl(baseUrl: string, path: string, search: string): string {
  const suffix = path === "/" ? "" : path;
  return `${baseUrl.replace(/\/+$/, "")}${suffix}${search}`;
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
): void {
  response.writeHead(statusCode, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}
