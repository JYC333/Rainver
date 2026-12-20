import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { InvocationAuditRefs } from "@rainver/protocol";
import type { CredentialSpendAuthorization } from "../../policy/credentialSpend.js";
import type { ProviderProxyTrialEvent } from "./generationEvidence.js";

export interface ProviderProxyLeaseInput {
  run_id: string;
  space_id: string;
  provider_id: string;
  provider_type?: string | null;
  provider_name_snapshot?: string | null;
  network_profile_id?: string | null;
  /**
   * `networkProfileDigest` of that profile when the lease was minted (null without one). A local lease was
   * judged on the route the transport took under exactly these values; the proxy and a launch's release
   * refuse it once the Provider's binding names another profile or these values change.
   */
  network_profile_digest?: string | null;
  route?: ProviderProxyRoute;
  upstream_base_url: string;
  launch_id?: string;
  local_destination?: boolean;
  model?: string | null;
  /**
   * Set on a lease whose destination was judged local for this model: the
   * proxy then refuses a request for any other model, which the same local
   * server could forward to its vendor's cloud.
   */
  pinned_model?: string | null;
  /**
   * `model_only`: the lease of a network-isolated Run's model channel, or of
   * a person's trial. The proxy then admits only the inference requests
   * `modelOnlyPolicy.ts` allows, on the lease's own model (ADR 0030 §4a).
   * Null: an ordinary lease.
   */
  request_policy?: ProviderProxyRequestPolicy | null;
  runtime_key?: string | null;
  session_id?: string | null;
  parent_run_id?: string | null;
  root_run_id?: string | null;
  run_group_id?: string | null;
  agent_id?: string | null;
  project_id?: string | null;
  project_folder_id?: string | null;
  trigger_origin?: string | null;
  /**
   * The execution host this lease was issued for, when it is not the server.
   * Recorded so revoking a host also revokes its live leases — otherwise a
   * machine that was just cut off keeps spending the space's provider
   * credential until every in-flight lease expires on its own.
   */
  host_id?: string | null;
  invocation_audit_refs?: InvocationAuditRefs | null;
  /**
   * What the lease's target was resolved from when it was minted (`buildRemoteProviderBinding`): the model the
   * Run's binding named (null when the Provider's default or first listed model was taken) and the Provider's
   * deployment. Each proxied send is admitted only while the Provider, as it stands then, still resolves to the
   * same endpoint, model, deployment and route (`leaseSendBindingHolds`). A lease minted without it sends nothing.
   */
  send_binding?: ProviderProxyLeaseSendBinding | null;
  /**
   * Set on the lease of a person's own trial (`runs/runtimeTrial.ts`), which is no Run: the spend was authorized
   * for this person, and its usage is theirs. `run_id` is then the trial's id, known to no `runs` row, and no Agent,
   * Run, conversation or Project is named: their usage visibility would decide who sees this person's spend.
   */
  person_user_id?: string | null;
  /** Told what became of each generation request, for such a trial. Never a header or a key. */
  on_trial_event?: ((event: ProviderProxyTrialEvent) => void) | null;
  ttl_ms: number;
}

export interface ProviderProxyLeaseSendBinding {
  binding_model: string | null;
  deployment: "cloud" | "trusted_local";
}

export type ProviderProxyRoute = "anthropic" | "openai";
export type ProviderProxyRequestPolicy = "model_only";

interface ProviderProxyLease {
  id: string;
  token: string;
  run_id: string;
  space_id: string;
  provider_id: string;
  provider_type: string | null;
  provider_name_snapshot: string | null;
  network_profile_id: string | null;
  host_id: string | null;
  route: ProviderProxyRoute;
  upstream_base_url: string;
  model: string | null;
  runtime_key: string | null;
  session_id: string | null;
  parent_run_id: string | null;
  root_run_id: string | null;
  run_group_id: string | null;
  agent_id: string | null;
  project_id: string | null;
  project_folder_id: string | null;
  trigger_origin: string | null;
  invocation_audit_refs: InvocationAuditRefs | null;
  expires_at: string;
}

export interface ResolvedProviderProxyLease {
  launch_id: string | null;
  automation_grant_root_run_id: string | null;
  local_destination: boolean;
  network_profile_digest: string | null;
  pinned_model: string | null;
  request_policy: ProviderProxyRequestPolicy | null;
  id: string;
  token_hash: Buffer;
  run_id: string;
  space_id: string;
  provider_id: string;
  provider_type: string | null;
  provider_name_snapshot: string | null;
  network_profile_id: string | null;
  host_id: string | null;
  route: ProviderProxyRoute;
  upstream_base_url: string;
  model: string | null;
  runtime_key: string | null;
  session_id: string | null;
  parent_run_id: string | null;
  root_run_id: string | null;
  run_group_id: string | null;
  agent_id: string | null;
  project_id: string | null;
  project_folder_id: string | null;
  trigger_origin: string | null;
  invocation_audit_refs: InvocationAuditRefs | null;
  send_binding: ProviderProxyLeaseSendBinding | null;
  person_user_id: string | null;
  on_trial_event: ((event: ProviderProxyTrialEvent) => void) | null;
  usage_sequence: number;
  expires_at_ms: number;
}

function hashToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

let processProviderProxyBaseUrl: string | null = null;
/**
 * How a *remote* execution host reaches the same proxy. Separate from the
 * in-network URL above because that one names a Compose service, which a
 * paired machine cannot resolve. Null means remote provider binding is not
 * configured, and callers say so rather than handing out an unusable URL.
 */
let processProviderProxyExternalBaseUrl: string | null = null;

export function setProviderProxyBaseUrlForProcess(
  baseUrl: string | null,
  externalBaseUrl: string | null = null,
): void {
  processProviderProxyBaseUrl = baseUrl ? baseUrl.replace(/\/+$/, "") : null;
  processProviderProxyExternalBaseUrl = externalBaseUrl ? externalBaseUrl.replace(/\/+$/, "") : null;
}

/** The proxy's published base for remote hosts; null when this deployment has not published one. */
export function providerProxyExternalBaseUrl(): string | null {
  return processProviderProxyExternalBaseUrl;
}

/**
 * Where one lease lives under a proxy base URL. The shape is the proxy's own
 * routing contract (`server.ts` splits the path back into route and lease id).
 * Every caller that builds such a URL goes through here. Do not copy the path
 * format at a call site.
 */
export function providerProxyLeaseUrl(baseUrl: string, route: ProviderProxyRoute, leaseId: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${route}/${encodeURIComponent(leaseId)}`;
}

/** The proxy's in-network listener, as the built-in host reaches it; null before it starts. */
export function providerProxyInNetworkBaseUrl(): string | null {
  return processProviderProxyBaseUrl;
}


export class ProviderProxyLeaseRegistry {
  private readonly leases = new Map<string, ResolvedProviderProxyLease>();

  /**
   * A lease lets the proxy spend a server-held key on its holder's behalf, so
   * one is only minted from the spend `authorizeCredentialSpend` decided for
   * this Run on this provider.
   */
  create(authorization: CredentialSpendAuthorization, input: ProviderProxyLeaseInput): ProviderProxyLease {
    if (input.request_policy === "model_only" && !input.model) {
      throw new Error("A model-only lease is issued for one named model.");
    }
    if (
      authorization.space_id !== input.space_id
      // A person's own spend names no Run; only a lease that says so is minted on it.
      || authorization.run_id !== (input.person_user_id ? null : input.run_id)
      || authorization.provider_id !== input.provider_id
    ) {
      throw new Error("A credential authorization covers one Run's spend on one provider; it cannot mint this lease.");
    }
    this.pruneExpired();
    const token = randomBytes(32).toString("base64url");
    const record: ResolvedProviderProxyLease = {
      id: randomUUID(),
      launch_id: input.launch_id ?? null,
      automation_grant_root_run_id: authorization.automation_grant_root_run_id ?? null,
      local_destination: input.local_destination === true,
      network_profile_digest: input.network_profile_digest ?? null,
      token_hash: hashToken(token),
      run_id: input.run_id,
      space_id: input.space_id,
      provider_id: input.provider_id,
      provider_type: input.provider_type ?? null,
      host_id: input.host_id ?? null,
      provider_name_snapshot: input.provider_name_snapshot ?? null,
      network_profile_id: input.network_profile_id ?? null,
      route: input.route ?? "anthropic",
      upstream_base_url: normalizeBaseUrl(input.upstream_base_url),
      model: input.model ?? null,
      pinned_model: input.pinned_model ?? null,
      request_policy: input.request_policy ?? null,
      runtime_key: input.runtime_key ?? null,
      session_id: input.session_id ?? null,
      parent_run_id: input.parent_run_id ?? null,
      root_run_id: input.root_run_id ?? null,
      run_group_id: input.run_group_id ?? null,
      agent_id: input.agent_id ?? null,
      project_id: input.project_id ?? null,
      project_folder_id: input.project_folder_id ?? null,
      trigger_origin: input.trigger_origin ?? null,
      invocation_audit_refs: input.invocation_audit_refs ?? null,
      send_binding: input.send_binding ?? null,
      person_user_id: input.person_user_id ?? null,
      on_trial_event: input.on_trial_event ?? null,
      usage_sequence: 0,
      expires_at_ms: Date.now() + Math.max(input.ttl_ms, 1_000),
    };
    this.leases.set(record.id, record);
    return {
      id: record.id,
      token,
      run_id: record.run_id,
      space_id: record.space_id,
      provider_id: record.provider_id,
      provider_type: record.provider_type,
      host_id: record.host_id,
      provider_name_snapshot: record.provider_name_snapshot,
      network_profile_id: record.network_profile_id,
      route: record.route,
      upstream_base_url: record.upstream_base_url,
      model: record.model,
      runtime_key: record.runtime_key,
      session_id: record.session_id,
      parent_run_id: record.parent_run_id,
      root_run_id: record.root_run_id,
      run_group_id: record.run_group_id,
      agent_id: record.agent_id,
      project_id: record.project_id,
      project_folder_id: record.project_folder_id,
      trigger_origin: record.trigger_origin,
      invocation_audit_refs: record.invocation_audit_refs,
      expires_at: new Date(record.expires_at_ms).toISOString(),
    };
  }

  resolve(id: string, token: string): ResolvedProviderProxyLease | null {
    const lease = this.leases.get(id);
    if (!lease) return null;
    if (lease.expires_at_ms <= Date.now()) {
      this.leases.delete(id);
      return null;
    }
    const presented = hashToken(token);
    if (
      presented.length !== lease.token_hash.length ||
      !timingSafeEqual(presented, lease.token_hash)
    ) {
      return null;
    }
    return lease;
  }

  /**
   * Whether this very lease is still live: not revoked (by id, its Run or its Host), not replaced, not expired.
   * The Proxy asks it again immediately before a send leaves, after the request body and every await of its
   * admission: a lease resolved when the request arrived is not authority for a send after it was cut off.
   */
  isLive(lease: ResolvedProviderProxyLease): boolean {
    return this.leases.get(lease.id) === lease && lease.expires_at_ms > Date.now();
  }

  /** The upstream class pinned when this exact launch received its lease. */
  launchDestination(spaceId: string, runId: string, launchId: string) {
    this.pruneExpired();
    for (const lease of this.leases.values()) {
      if (lease.space_id === spaceId && lease.run_id === runId && lease.launch_id === launchId) {
        return {
          id: lease.id, providerId: lease.provider_id, runtimeKey: lease.runtime_key, local: lease.local_destination,
          upstreamBaseUrl: lease.upstream_base_url, networkProfileId: lease.network_profile_id, networkProfileDigest: lease.network_profile_digest,
        };
      }
    }
    return null;
  }

  /** Extend an existing live lease without reissuing or reviving it. */
  renew(id: string, ttlMs: number): void {
    const lease = this.leases.get(id);
    if (lease && lease.expires_at_ms > Date.now()) {
      lease.expires_at_ms = Date.now() + Math.max(ttlMs, 1_000);
    }
  }

  revoke(id: string): void {
    this.leases.delete(id);
  }

  revokeRun(runId: string): void {
    for (const [id, lease] of this.leases) {
      if (lease.run_id === runId) this.leases.delete(id);
    }
  }

  /** Cuts off a revoked execution host's in-flight leases immediately. */
  revokeHost(hostId: string): number {
    let revoked = 0;
    for (const [id, lease] of this.leases) {
      if (lease.host_id === hostId) {
        this.leases.delete(id);
        revoked += 1;
      }
    }
    return revoked;
  }

  size(): number {
    this.pruneExpired();
    return this.leases.size;
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, lease] of this.leases) {
      if (lease.expires_at_ms <= now) this.leases.delete(id);
    }
  }
}

export const providerProxyLeases = new ProviderProxyLeaseRegistry();

/**
 * The model a lease resolves on a Provider when its binding names none (`bindingModel` null): the Provider's default,
 * else its first listed model — the list read as the formal writer stores it and the runtimes receive it (each entry
 * trimmed, blank entries skipped). The one resolution the mint (`providerLeaseTarget`, `effectiveRunProviderModel`)
 * and each send (`leaseSendBindingHolds`) share, so a Provider unchanged since the mint resolves to the same model.
 */
export function providerLeaseModel(
  bindingModel: string | null, provider: { default_model?: unknown; available_models?: unknown },
): string | null {
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value : null;
  const listed = Array.isArray(provider.available_models)
    ? provider.available_models.flatMap(value => typeof value === "string" && value.trim() ? [value.trim()] : [])[0] ?? null
    : null;
  return bindingModel ?? text(provider.default_model) ?? listed;
}

/**
 * Whether the Provider as it stands now (as `mapProviderRowToDto` gives it) still resolves to the target this lease
 * was minted on: the same vendor type (hence the same route for the lease's runtime), deployment, compatible
 * endpoint for the lease's route and model (`providerLeaseModel`, the mint's own resolution). Any difference (an
 * endpoint edited, a default model switched, a deployment re-declared) refuses the send: the credential the Provider
 * holds now is never sent to the endpoint the lease was minted on, or vice versa.
 */
export function leaseSendBindingHolds(lease: ResolvedProviderProxyLease, provider: Record<string, unknown>): boolean {
  const binding = lease.send_binding;
  if (!binding) return false;
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value : null;
  const endpoint = text(lease.route === "openai" ? provider.openai_compatible_base_url : provider.claude_compatible_base_url);
  return !!endpoint && normalizeBaseUrl(endpoint) === lease.upstream_base_url
    && provider.provider_type === lease.provider_type
    && provider.deployment === binding.deployment
    && providerLeaseModel(binding.binding_model, provider) === lease.model;
}
