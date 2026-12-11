import { createHash } from "node:crypto";
import { Agent, ProxyAgent, fetch as undiciFetch } from "undici";

// undici's default 60s TCP keepalive initial delay can lose the race against a
// NAT/idle-connection timeout in front of a provider (observed with MiniMax:
// ECONNRESET on generations held open past ~60s) while a request is still in
// flight, direct or proxied; a shorter delay refreshes the mapping in time.
const KEEPALIVE_INITIAL_DELAY_MS = 15_000;

let directDispatcherInstance: Agent | null = null;

/**
 * The dispatcher of every send judged direct (`networkProfileRoute`, a local Provider proxy lease, the
 * default provider transport): an explicit connection to the target itself. Never the process's global
 * dispatcher, which a deployment may set to an environment proxy (`NODE_USE_ENV_PROXY`, `HTTP_PROXY`):
 * a send judged direct would otherwise leave through that proxy, outside the route it was judged on.
 */
function directDispatcher(): Agent {
  directDispatcherInstance ??= new Agent({
    connect: { keepAlive: true, keepAliveInitialDelay: KEEPALIVE_INITIAL_DELAY_MS },
  });
  return directDispatcherInstance;
}

/** A fetch that reaches its URL directly (`directDispatcher`), whatever the process's proxy environment. */
export const directFetch: typeof fetch = ((url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
  undiciFetch(url as Parameters<typeof undiciFetch>[0], {
    ...(init ?? {}),
    dispatcher: directDispatcher(),
  } as Parameters<typeof undiciFetch>[1])) as unknown as typeof fetch;

const MAX_PROXY_DISPATCHERS = 32;
const proxyDispatchers = new Map<string, ProxyAgent>();

function proxyDispatcher(uri: string): ProxyAgent {
  const cached = proxyDispatchers.get(uri);
  if (cached) {
    proxyDispatchers.delete(uri);
    proxyDispatchers.set(uri, cached);
    return cached;
  }

  const dispatcher = new ProxyAgent({
    uri,
    requestTls: { keepAlive: true, keepAliveInitialDelay: KEEPALIVE_INITIAL_DELAY_MS },
    proxyTls: { keepAlive: true, keepAliveInitialDelay: KEEPALIVE_INITIAL_DELAY_MS },
  });
  proxyDispatchers.set(uri, dispatcher);
  if (proxyDispatchers.size > MAX_PROXY_DISPATCHERS) {
    const oldest = proxyDispatchers.entries().next().value;
    if (oldest) {
      const [key, retired] = oldest;
      proxyDispatchers.delete(key);
      // Allow already dispatched requests to finish before releasing their connections.
      void retired.close().catch(() => retired.destroy()).catch(() => {});
    }
  }
  return dispatcher;
}

export type NetworkProfileMode = "direct" | "http_proxy";

export interface ResolvedNetworkProfile {
  id: string;
  space_id: string;
  name: string;
  mode: NetworkProfileMode;
  proxy_url: string | null;
  no_proxy: string | null;
  enabled: boolean;
}

/**
 * The resolved profile values a provider fetch's transport uses (`fetchWithNetworkProfile`), as a
 * digest a send gate can compare without carrying the proxy address: `null` when the call resolved
 * no profile. Any change to the same id's mode, proxy, bypass list or enabled flag changes it.
 */
export function networkProfileDigest(
  profile: Pick<ResolvedNetworkProfile, "id" | "mode" | "proxy_url" | "no_proxy" | "enabled"> | null | undefined,
): string | null {
  if (!profile) return null;
  return createHash("sha256")
    .update(JSON.stringify([profile.id, profile.mode, profile.proxy_url, profile.no_proxy, Boolean(profile.enabled)]))
    .digest("hex");
}

export function validateNetworkProfileInput(input: {
  mode: string;
  proxy_url?: string | null;
  no_proxy?: string | null;
}): { mode: NetworkProfileMode; proxy_url: string | null; no_proxy: string | null } {
  const mode = input.mode;
  if (mode !== "direct" && mode !== "http_proxy") {
    throw new Error("mode must be one of: direct, http_proxy");
  }
  const proxyUrl = trimmed(input.proxy_url);
  if (mode === "direct") {
    return { mode, proxy_url: null, no_proxy: trimmed(input.no_proxy) };
  }
  if (!proxyUrl) {
    throw new Error("proxy_url is required when mode is http_proxy");
  }
  const parsed = parseUrl(proxyUrl, "proxy_url must be a valid URL");
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("proxy_url must use http:// or https://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("proxy_url must not contain credentials");
  }
  return { mode, proxy_url: proxyUrl, no_proxy: trimmed(input.no_proxy) };
}

export function envForNetworkProfile(
  profile: ResolvedNetworkProfile | null | undefined,
): Record<string, string> {
  if (!profile?.enabled || profile.mode !== "http_proxy" || !profile.proxy_url) return {};
  const env: Record<string, string> = {
    HTTP_PROXY: profile.proxy_url,
    HTTPS_PROXY: profile.proxy_url,
    ALL_PROXY: profile.proxy_url,
    http_proxy: profile.proxy_url,
    https_proxy: profile.proxy_url,
    all_proxy: profile.proxy_url,
  };
  if (profile.no_proxy?.trim()) {
    env.NO_PROXY = profile.no_proxy.trim();
    env.no_proxy = profile.no_proxy.trim();
  }
  return env;
}

export function shouldBypassProxy(url: string, noProxy: string | null | undefined): boolean {
  const value = trimmed(noProxy);
  if (!value) return false;
  const target = tryParseUrl(url);
  if (!target?.hostname) return false;
  const host = splitHostPort(target.hostname).host.toLowerCase();
  const port = target.port || (target.protocol === "https:" ? "443" : target.protocol === "http:" ? "80" : "");
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .some((entry) => noProxyEntryMatches(host, port, entry));
}

/**
 * How a provider fetch reaches a URL under a network profile: `proxy` when the profile's HTTP proxy
 * carries it — the proxy then resolves the target and connects from its own network — or `direct`
 * (no profile, a disabled or direct one, or a `NO_PROXY` match). The one decision the transport
 * sends by (`fetchWithNetworkProfile`) and every destination judgement reads
 * (`providerRouteDestination`), so a gate never classifies a send by a route it does not take.
 */
export type NetworkRoute = "direct" | "proxy";

export function networkProfileRoute(profile: ResolvedNetworkProfile | null | undefined, url: string): NetworkRoute {
  if (!profile?.enabled || profile.mode !== "http_proxy" || !profile.proxy_url) return "direct";
  return shouldBypassProxy(url, profile.no_proxy) ? "direct" : "proxy";
}

export function fetchWithNetworkProfile(
  profile: ResolvedNetworkProfile | null | undefined,
  transport: typeof undiciFetch = undiciFetch,
): typeof fetch {
  // Every route names its dispatcher: the profile's proxy, or the explicit direct one — never the process's
  // global dispatcher, which an environment proxy may have replaced.
  const send = (url: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1], dispatcher: Agent | ProxyAgent) =>
    transport(url as Parameters<typeof undiciFetch>[0], { ...(init ?? {}), dispatcher } as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
  if (!profile?.enabled || profile.mode !== "http_proxy" || !profile.proxy_url) {
    return ((url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => send(url, init, directDispatcher())) as typeof fetch;
  }
  const proxyUrl = profile.proxy_url;
  return ((url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
    return send(url, init, networkProfileRoute(profile, target) === "direct" ? directDispatcher() : proxyDispatcher(proxyUrl));
  }) as typeof fetch;
}

function noProxyEntryMatches(host: string, port: string, rawEntry: string): boolean {
  if (rawEntry === "*") return true;
  const urlEntry = rawEntry.includes("://") ? tryParseUrl(rawEntry) : null;
  const authority = urlEntry ? rawEntry.split("://", 2)[1].split(/[/?#]/, 1)[0].split("@").at(-1)! : rawEntry;
  const entry = splitHostPort(authority);
  if (entry.port !== undefined && (!port || Number(entry.port) !== Number(port))) return false;
  const entryHost = (urlEntry ? splitHostPort(urlEntry.hostname).host : entry.host).toLowerCase();
  if (!entryHost) return false;
  if (entryHost.startsWith("*.")) {
    const suffix = entryHost.slice(1);
    return host.endsWith(suffix);
  }
  if (entryHost.startsWith(".")) {
    const suffix = entryHost.slice(1);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === entryHost;
}

function tryParseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function splitHostPort(value: string): { host: string; port?: string } {
  const match = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(value);
  return match ? { host: match[1] ?? match[2], port: match[3] } : { host: value };
}

function parseUrl(value: string, message: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new Error(message);
  }
}

function trimmed(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
