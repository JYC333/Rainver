/**
 * Provider-egress policy for retrieval content.
 *
 * Sending a retrieval object's text to a model provider (for embedding, rerank,
 * or synthesis) is egress. A per-space switch (`external_egress_enabled`) lets a space mark
 * its content "do not send to external providers". Local providers and internal
 * processing can still be allowed without enabling external API egress. What
 * makes a Provider local is its declared deployment, its endpoint, and the
 * model it runs — see `providerEgressDestination`.
 *
 * The seam is a single, domain-neutral, per-row predicate. Source-derived rows
 * carry source connection ids from the retrieval projection; provider calls also
 * attach the payload's source ids so this same predicate can fail closed against
 * the actual provider destination.
 *
 * Query rewriting does NOT consult this seam: it sends only the query string,
 * never candidate content.
 */
import { isIP } from "node:net";
import { isBlockedAddress, isLoopbackAddress, isSyntheticDnsAddress } from "@rainver/outbound-guard";
import { adapterProviderApi, adapterProviderRequirement } from "../../runs/adapterProviderRequirement.js";
import { providerDeployment, type ProviderDeployment } from "../../providers/deployment.js";
import { HttpError } from "../../routeUtils/common.js";

/** The current Space setting excludes this route as a candidate. */
export class SpaceExternalEgressDenied extends HttpError {
  constructor() {
    super(403, "This Space does not allow requests to an external provider for this content");
  }
}

/** The current Source consent excludes this route as a candidate. */
export class SourceProviderEgressDenied extends HttpError {
  constructor() {
    super(403, "The Sources for this request do not allow this provider destination");
  }
}

interface RetrievalEgressRef {
  object_type: string;
  object_id: string;
  source_connection_ids?: readonly string[];
}

export type RetrievalEgressDestination =
  | "external_provider"
  | "local_provider"
  | "internal_process";

/** Server-only physical-send authority; never serialized as a grant. */
export type RetrievalSendCandidate = {
  objectType: import('@rainver/protocol').RetrievalObjectType;
  objectId: string;
  title: string;
  text: string | null;
  sourceConnectionIds?: readonly string[];
  summaryPublication?: import('../types.js').RevalidatedObject['summaryPublication'];
};
export type RetrievalSendAuthority = (candidates: readonly RetrievalSendCandidate[]) => (destination: RetrievalEgressDestination) => Promise<void>;
/**
 * The Provider target one physical send actually reaches: the `InvocationTarget` the call holds,
 * the endpoint it is about to fetch and the model its request carries (after the Provider's and
 * the transport's defaults). Credential-free by construction: no key, credential id or pool member.
 */
export interface ProviderSendTarget {
  provider_id: string;
  /** The Provider's home Space, where its deployment was declared. */
  home_space_id: string;
  provider_type: string;
  /** The Provider's normalized base URL as the target was resolved. */
  base_url: string | null;
  deployment: ProviderDeployment;
  network_profile_id: string | null;
  /** `networkProfileDigest` of the network profile the call resolved and its fetch uses; `null` for none. */
  network_profile_digest: string | null;
  /** The model this request carries; for a send that names none, the Provider's default. */
  model: string | null;
  /** The physical request URL without credentials or query. */
  endpoint: string;
  /**
   * How the transport reaches `endpoint` under that profile (`networkProfileRoute`): through its proxy,
   * or directly (no proxy, or a `NO_PROXY` match).
   */
  route: "direct" | "proxy";
}

export interface RetrievalEgressPolicy {
  /**
   * Runs right before each physical send with its destination, judged on `target` — the
   * endpoint and model that send actually uses.
   */
  authorizeSend?: (destination: RetrievalEgressDestination, target: ProviderSendTarget) => Promise<void>;
  /**
   * Whether this space permits sending indexed content to an external model
   * provider. Default `true`.
   */
  externalEgressEnabled: boolean;
  /**
   * Destination class for the current operation. Omitted means external
   * provider. Do not treat a missing class as local.
   */
  destination?: RetrievalEgressDestination;
  /**
   * Source policy snapshots keyed by source_connections.id. When a ref/payload
   * names a source id that is missing here, egress fails closed.
   */
  sourcePolicies?: Readonly<Record<string, RetrievalSourceEgressPolicy>>;
  /** Source ids for the whole provider payload, used once the provider target is known. */
  payloadSourceConnectionIds?: readonly string[];
}

export type RetrievalSourceEgressClass =
  | "internal_only"
  | "local_provider_allowed"
  | "external_provider_allowed";

export interface RetrievalSourceEgressPolicy {
  source_egress_class: RetrievalSourceEgressClass;
  allow_local_provider_egress: boolean;
  allow_external_model_egress: boolean;
}

/** Default policy when the caller names none: egress permitted. */
export const ALLOW_ALL_EGRESS: RetrievalEgressPolicy = { externalEgressEnabled: true };

export function retrievalEgressAllowed(
  ref: RetrievalEgressRef,
  policy: RetrievalEgressPolicy = ALLOW_ALL_EGRESS,
): boolean {
  const destination = policy.destination ?? "external_provider";
  if (destination === "internal_process") return true;
  if (destination === "external_provider" && !policy.externalEgressEnabled) return false;
  const sourceIds = uniqueIds([
    ...(ref.source_connection_ids ?? []),
    ...(policy.payloadSourceConnectionIds ?? []),
  ]);
  if (sourceIds.length === 0) return true;
  const sourcePolicies = policy.sourcePolicies;
  if (!sourcePolicies) return false;
  return sourceIds.every((sourceId) => sourceEgressAllowed(sourceId, destination, sourcePolicies));
}

/** The Provider facts the destination is judged on; `model` is the one the call will actually use. */
export interface ProviderEgressSubject {
  /** The Provider's home Space, where its deployment was declared. */
  space_id: string;
  provider_type: string;
  base_url?: string | null;
  /** The declaration, when the caller has it resolved; otherwise read from `config_json`. */
  deployment?: ProviderDeployment;
  config_json?: unknown;
  default_model?: string | null;
  model?: string | null;
}

/**
 * Whether sending content to this Provider is a local or an external egress.
 *
 * Local needs all three: the Provider is declared a trusted local deployment,
 * the endpoint it will be reached at is inside this instance's own network
 * (loopback, a private range, a single-label container name, or a
 * non-public suffix), and the model it will run is not one its vendor serves
 * from the cloud. A vendor name (`ollama`) proves nothing: the same server
 * forwards `-cloud` models to the vendor's hosted service. A loopback URL
 * proves nothing: a local gateway may forward anywhere. Unknown is external.
 */
export function providerEgressDestination(
  subject: ProviderEgressSubject,
  /** The Space whose content the call would carry. */
  usingSpaceId: string,
): RetrievalEgressDestination {
  const deployment = subject.deployment ?? providerDeployment(subject.config_json);
  if (deployment !== "trusted_local") return "external_provider";
  // `trusted_local` is a vouch an owner or admin of the Provider's own Space
  // made about where it runs. It says nothing to another Space the Provider
  // is granted to: no one there vouched, so there it is a cloud service.
  if (subject.space_id !== usingSpaceId) return "external_provider";
  if (!isInstanceNetworkUrl(subject.base_url)) return "external_provider";
  const model = subject.model ?? subject.default_model ?? null;
  if (isCloudServedModel(subject.provider_type, model)) return "external_provider";
  return "local_provider";
}

/**
 * The destination one send actually reaches over its transport route (`networkProfileRoute`). A
 * proxied send is an external destination whatever its URL names: the proxy resolves that target and
 * connects from its own network, and nothing vouches that this is the instance's network — a loopback
 * or private address there only names the target the proxy is asked for. A direct send is classified
 * by its Provider (`providerEgressDestination`).
 */
export function providerRouteDestination(
  subject: ProviderEgressSubject,
  usingSpaceId: string,
  route: "direct" | "proxy",
): RetrievalEgressDestination {
  return route === "proxy" ? "external_provider" : providerEgressDestination(subject, usingSpaceId);
}

/**
 * The endpoint a provider-bound runtime adapter reaches (its vendor protocol's compatible URL), or the
 * Provider's own base URL for an in-process call: the URL `runtimeProviderEgressDestination` classifies,
 * and so the one whose network route (`networkProfileRoute`) the classification must hold on.
 */
export function runtimeProviderEndpoint(
  runtimeKey: string | null | undefined,
  provider: Pick<ProviderEgressSubject, "provider_type" | "base_url" | "config_json">,
): string | null {
  if (!adapterProviderApi(runtimeKey)) return provider.base_url ?? null;
  const compatibleUrlKey = adapterProviderRequirement(runtimeKey, provider.provider_type)?.base_url_field ?? null;
  const config = provider.config_json !== null
    && typeof provider.config_json === "object"
    && !Array.isArray(provider.config_json)
    ? provider.config_json as Record<string, unknown>
    : {};
  const compatibleUrl = compatibleUrlKey && typeof config[compatibleUrlKey] === "string"
    ? config[compatibleUrlKey].trim()
    : "";
  return compatibleUrl || null;
}

/** Classify the actual upstream used by a provider-bound runtime adapter. */
export function runtimeProviderEgressDestination(
  runtimeKey: string | null | undefined,
  provider: ProviderEgressSubject,
  usingSpaceId: string,
): RetrievalEgressDestination {
  if (!adapterProviderApi(runtimeKey)) return providerEgressDestination(provider, usingSpaceId);
  // The same resolution the binding uses, so a runtime that follows its
  // vendor's protocol (OpenCode) is classified by the endpoint it will reach.
  // The deployment declaration and the model are the Provider's own: a
  // runtime cannot be configured into a "local" classification the Provider
  // was never declared to have. Missing or malformed compatible endpoints,
  // and a vendor protocol the runtime cannot bind, fail conservatively as
  // external; the runtime binding will independently reject them before invocation.
  return providerEgressDestination({ ...provider, base_url: runtimeProviderEndpoint(runtimeKey, provider) }, usingSpaceId);
}

/**
 * Models a self-hosted server hands to its vendor's cloud. Ollama names them
 * with a `-cloud` suffix or a `:cloud` tag (`gpt-oss:120b-cloud`,
 * `deepseek-v3.1:671b-cloud`); running one through a local daemon is still
 * an external egress.
 */
export function isCloudServedModel(providerType: string, model: string | null | undefined): boolean {
  if (!model) return false;
  if (providerType !== "ollama") return false;
  const name = model.trim().toLowerCase();
  return name.endsWith("-cloud") || name.endsWith(":cloud") || name.includes("-cloud:");
}

const NON_PUBLIC_SUFFIXES = [".local", ".localhost", ".localdomain", ".lan", ".internal", ".home", ".home.arpa", ".intranet"];

/**
 * Whether a URL names something inside this instance's own network: the
 * machine (`localhost`, loopback), a private or link-local address, a
 * single-label name (a Compose service), or a non-public DNS suffix. A public
 * address or a public-looking name is not local even when declared so.
 */
export function isInstanceNetworkUrl(value: string | null | undefined): boolean {
  if (!value) return false;
  let host: string;
  try {
    // `hostname` keeps an IPv6 literal's brackets; strip them before judging
    // it as an address. Judged as an address, never as a name prefix:
    // `127.evil.com` is a hostname somebody else controls.
    host = new URL(value).hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  } catch {
    return false;
  }
  if (!host) return false;
  if (host === "localhost" || isLoopbackAddress(host)) return true;
  if (isIP(host) !== 0) return isBlockedAddress(host) && !isSyntheticDnsAddress(host);
  if (!host.includes(".")) return true;
  return NON_PUBLIC_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function sourceEgressAllowed(
  sourceId: string,
  destination: RetrievalEgressDestination,
  sourcePolicies: Readonly<Record<string, RetrievalSourceEgressPolicy>>,
): boolean {
  const policy = sourcePolicies[sourceId];
  if (!policy) return false;
  if (destination === "local_provider") {
    return (
      policy.source_egress_class === "local_provider_allowed" ||
      policy.source_egress_class === "external_provider_allowed"
    ) && (policy.allow_local_provider_egress || policy.allow_external_model_egress);
  }
  if (destination === "external_provider") {
    return (
      policy.source_egress_class === "external_provider_allowed" &&
      policy.allow_external_model_egress
    );
  }
  return true;
}

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => typeof id === "string" && id.trim().length > 0))];
}
