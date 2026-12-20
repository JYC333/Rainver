import type { ServerConfig } from "../../config.js";
import { hostControlPlaneUrl } from "../hosts/controlPlaneUrl.js";
import type { Queryable } from "../routeUtils/common.js";
import {
  providerProxyExternalBaseUrl,
  providerProxyInNetworkBaseUrl,
  providerProxyLeaseUrl,
  type ProviderProxyRoute,
} from "../providers/proxy/lease.js";

/** Preflight, settings and trial share this code when no safe proxy address exists. */
export const PROVIDER_PROXY_UNREACHABLE = "provider_proxy_unreachable";

/**
 * Authenticated provider-proxy mount on the API. A paired host already reaches
 * this origin; the lease token is the credential. Not a guessed port.
 */
export const SAME_ORIGIN_PROVIDER_PROXY_PATH = "/api/v1/provider-proxy";

/** The lease URL a dispatched Run on this host is handed; null when no address applies. */
export async function resolveHostLeaseUrl(input: {
  db: Queryable;
  config: ServerConfig;
  hostId: string;
  route: ProviderProxyRoute;
  leaseId: string;
}): Promise<string | null> {
  const row = await input.db.query<{ provider_proxy_base_url: string | null; kind: string }>(
    `SELECT provider_proxy_base_url, kind FROM hosts WHERE id = $1 LIMIT 1`,
    [input.hostId],
  );
  const host = row.rows[0];
  if (!host) return null;
  const base = hostProviderProxyBaseUrl(host, input.config);
  return base ? providerProxyLeaseUrl(base, input.route, input.leaseId) : null;
}

/**
 * The provider-proxy address for one host, in order of authority:
 *
 * 1. its explicit per-host override, for a reverse proxy in front of the API
 *    or a proxy published somewhere other than the API's host;
 * 2. for the built-in host, the in-network listener — never an address
 *    published for machines outside, which would take the lease token off the
 *    internal network;
 * 3. for a paired host, the instance-wide `PROVIDER_PROXY_EXTERNAL_BASE_URL`;
 * 4. for a paired host whose control plane is `http:` and whose proxy port is
 *    fixed, that host with `PROVIDER_PROXY_PORT` (deployments that publish the
 *    plaintext listener);
 * 5. otherwise, for a paired host, the control-plane origin plus
 *    {@link SAME_ORIGIN_PROVIDER_PROXY_PATH} when that origin is `http:` or
 *    `https:` and has no extra path. The host already connects there. The
 *    lease token authenticates the request. This is not a port guess and does
 *    not relabel the plaintext listener as HTTPS.
 *
 * Configuration outranks derivation. A control-plane URL with a non-root path
 * does not get a same-origin address: Rainver will not guess whether the API
 * lives at `/api` or under that path. Null when nothing applies.
 *
 * Exported so the Command Center can show the *same* answer a dispatched run
 * will get. A second derivation in the UI would be free to disagree, and the
 * disagreement would only surface as a run failing on someone's laptop.
 */
export function hostProviderProxyBaseUrl(
  host: { provider_proxy_base_url?: string | null; kind: string },
  /** Needed only to derive a paired Host's address; without it (`null`) a paired Host derives none. */
  config: ServerConfig | null,
): string | null {
  const override = stringValue(host.provider_proxy_base_url);
  if (override) return override.replace(/\/+$/, "");
  if (host.kind === "server") return providerProxyInNetworkBaseUrl();
  const external = stringValue(providerProxyExternalBaseUrl());
  if (external) return external.replace(/\/+$/, "");
  if (!config) return null;
  let declared: URL;
  try {
    declared = new URL(config.frontendUrl);
  } catch {
    return null;
  }
  if (declared.username || declared.password) return null;
  let url: URL;
  try {
    url = new URL(hostControlPlaneUrl(config, host.kind));
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  // A published plaintext listener keeps its fixed port. Do not invent one
  // when the port is OS-assigned, and do not move an https origin onto it.
  if (url.protocol === "http:" && config.providerProxyPort > 0) {
    url.port = String(config.providerProxyPort);
    url.pathname = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/+$/, "");
  }
  if (url.pathname.replace(/\/+$/, "")) return null;
  url.pathname = SAME_ORIGIN_PROVIDER_PROXY_PATH;
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
