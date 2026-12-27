import type { ProviderDeployment } from "../deployment.js";
import type { ProviderFailureClass } from "../invocation/resilience.js";
import type { CredentialSpendAuthorization, CredentialSpendBasis } from "../../policy/credentialSpend.js";
import type { UsageAttribution, UsageObservation } from "../../usage/index.js";
import type { Queryable } from "../../routeUtils/common.js";

export type RotationStrategy = "fill_first" | "round_robin" | "least_used" | "random";

export class ProviderCommandValidationError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "ProviderCommandValidationError";
  }
}

export class ProviderCommandNotFoundError extends Error {
  readonly statusCode = 404;

  constructor(message: string) {
    super(message);
    this.name = "ProviderCommandNotFoundError";
  }
}

export class ProviderCommandForbiddenError extends Error {
  readonly statusCode = 403;

  constructor(message: string) {
    super(message);
    this.name = "ProviderCommandForbiddenError";
  }
}

/** A send refused because the Provider no longer resolves to the target it was admitted for (`resolveProviderApiKey`). */
export class ProviderSendBindingChangedError extends ProviderCommandForbiddenError {
  constructor(message: string) {
    super(message);
    this.name = "ProviderSendBindingChangedError";
  }
}

/**
 * One send's admission, run by `resolveProviderApiKey` inside its one short transaction: `beforeProvider` can
 * hold the owning Run before taking Provider locks. `holds` judges the Provider
 * as it stands (its row and grant held `FOR SHARE`), then `route` — on the same transaction, after those locks, in the
 * send gates' order Provider → grant → network profile — reads and holds the route the send will take (refusing by
 * throwing). The credential is chosen only after both, under the same holds.
 */
export interface ProviderSendAdmission {
  beforeProvider?(tx: Queryable): Promise<void>;
  holds(provider: Record<string, unknown>): boolean;
  route(tx: Queryable): Promise<void>;
}

export interface ModelProviderCreateInput {
  name: string;
  provider_type: string;
  base_url: string;
  deployment?: ProviderDeployment;
  network_profile_id?: string | null;
  claude_compatible_base_url?: string | null;
  openai_compatible_base_url?: string | null;
  api_key?: string | null;
  default_model?: string | null;
  available_models?: string[];
  enabled?: boolean;
  is_default?: boolean;
}

export interface ModelProviderUpdateInput {
  name?: string;
  provider_type?: string;
  base_url?: string | null;
  deployment?: ProviderDeployment;
  network_profile_id?: string | null;
  claude_compatible_base_url?: string | null;
  openai_compatible_base_url?: string | null;
  api_key?: string | null;
  default_model?: string | null;
  available_models?: string[];
  enabled?: boolean;
  is_default?: boolean;
}

export interface ProviderInfo {
  id: string;
  /** The Space this invocation uses the Provider in (its grant). */
  space_id: string;
  /** The Space that owns the Provider, where its `trusted_local` declaration was vouched. */
  home_space_id: string;
  owner_user_id?: string | null;
  name: string;
  provider_type: string;
  base_url: string | null;
  deployment: ProviderDeployment;
  network_profile_id: string | null;
  claude_compatible_base_url?: string | null;
  openai_compatible_base_url?: string | null;
  default_model: string | null;
  available_models: string[];
  enabled: boolean;
  is_default: boolean;
}

export interface PoolKeyCandidate {
  member_id: string | null;
  credential_id: string | null;
  api_key: string | null;
  credential_kind?: "api_key" | "subscription_oauth" | "none";
}

export interface InvocationTarget {
  provider: ProviderInfo;
  network_profile: import("../../networkProfiles/index.js").ResolvedNetworkProfile | null;
  rotation_strategy: RotationStrategy;
  fallback_provider_ids: string[];
  candidates: PoolKeyCandidate[];
}

export type PoolOutcome =
  | { kind: "success" }
  | { kind: "failure"; failure_class: ProviderFailureClass; cooldown_seconds?: number; unhealthy?: boolean };

export interface ProviderPoolCredentialAddInput {
  api_key: string;
  name?: string;
  position?: number;
}

export interface ProviderPoolConfigUpdateInput {
  rotation_strategy?: RotationStrategy;
  fallback_provider_ids?: string[];
}

export interface ProviderTaskChainEntry {
  provider_id: string;
  model?: string | null;
}

export interface ProviderTaskAttemptRefs {
  invocation_id: string;
  control_id: string;
  delivery_id: string;
  invocation_snapshot_id: string;
  usage_source_id: string;
  attempt: number;
  provider_id: string;
  model: string | null;
  run_id?: string;
}

export interface ProviderTaskRunLifecycle {
  onAttemptStarted(db: Queryable, refs: ProviderTaskAttemptRefs): Promise<string | null | void>;
  onAttemptCompleted(
    refs: ProviderTaskAttemptRefs,
    result: { status: "accepted" | "failed"; error_code: string | null },
  ): Promise<void>;
}

export interface ProviderTaskAttemptStart {
  space_id: string;
  task: string;
  owner_domain: string;
  provider_id: string;
  model: string | null;
  input_fingerprint: string;
  metering: UsageObservation;
  on_started?: (db: Queryable, refs: ProviderTaskAttemptRefs) => Promise<string | null | void>;
}

export interface ProviderSpaceGrantInput {
  space_id: string;
  enabled?: boolean;
  is_default?: boolean;
  network_profile_id?: string | null;
}

export type ManagedSubscriptionAdmission = (account: { provider_id: string; provider_type: string }) => void;

export interface ProviderCommandStore {
  createProvider(spaceId: string, userId: string, input: ModelProviderCreateInput): Promise<unknown>;
  updateProvider(
    spaceId: string,
    userId: string,
    providerId: string,
    input: ModelProviderUpdateInput,
  ): Promise<unknown>;
  deleteProvider(spaceId: string, userId: string, providerId: string): Promise<void>;
  grantProviderToSpace(
    activeSpaceId: string,
    userId: string,
    providerId: string,
    input: ProviderSpaceGrantInput,
  ): Promise<unknown>;
  revokeProviderGrant(
    activeSpaceId: string,
    userId: string,
    providerId: string,
    grantSpaceId: string,
  ): Promise<void>;
  /**
   * Decides a spend before any key is resolved. Throws
   * `CredentialSpendDeniedError` when the basis does not authorize it.
   */
  authorizeCredentialSpend(
    spaceId: string,
    providerId: string | null,
    basis: CredentialSpendBasis,
  ): Promise<CredentialSpendAuthorization>;
  /**
   * `admitSubscription` hears of a managed subscription once its owner check
   * passed and before its sign-in is read or renewed; what it throws ends the
   * resolution there, with that account untouched.
   */
  getInvocationTarget(
    spaceId: string,
    providerId?: string | null,
    subjectUserId?: string | null,
    admitSubscription?: ManagedSubscriptionAdmission,
  ): Promise<InvocationTarget>;
  recordPoolOutcome(memberId: string, outcome: PoolOutcome): Promise<void>;
  resolveUsageAttribution(input: UsageObservation): Promise<UsageAttribution>;
  recordUsageObservation(input: UsageObservation, attribution: UsageAttribution): Promise<void>;
  beginProviderTaskAttempt?(input: ProviderTaskAttemptStart): Promise<ProviderTaskAttemptRefs>;
  completeProviderTaskAttempt?(
    refs: ProviderTaskAttemptRefs,
    result: { status: "accepted" | "failed"; error_code?: string | null },
  ): Promise<void>;
  /**
   * The Provider's API key for one send. With `admission`, resolved in one short transaction holding the Provider and
   * its grant, after `admission.holds` accepted them as they stand (else `ProviderSendBindingChangedError`) and
   * `admission.route` took the send's route on that same transaction.
   */
  resolveProviderApiKey(
    spaceId: string, providerId: string, admission?: ProviderSendAdmission,
  ): Promise<string>;
  resolveCredentialApiKey(spaceId: string, credentialId: string): Promise<string>;
  listConfiguredModels(spaceId: string, providerId: string): Promise<string[]>;
  listPool(spaceId: string, providerId: string): Promise<unknown>;
  addPoolCredential(
    spaceId: string,
    userId: string,
    providerId: string,
    input: ProviderPoolCredentialAddInput,
  ): Promise<unknown>;
  removePoolCredential(
    spaceId: string,
    userId: string,
    providerId: string,
    memberId: string,
  ): Promise<void>;
  updatePoolConfig(
    spaceId: string,
    userId: string,
    providerId: string,
    input: ProviderPoolConfigUpdateInput,
  ): Promise<unknown>;
  getTaskChain(spaceId: string, task: string): Promise<ProviderTaskChainEntry[] | null>;
  listTaskPolicies(spaceId: string): Promise<unknown[]>;
  putTaskPolicy(
    spaceId: string,
    userId: string,
    task: string,
    chain: ProviderTaskChainEntry[],
    enabled?: boolean,
  ): Promise<unknown>;
  deleteTaskPolicy(spaceId: string, userId: string, task: string): Promise<void>;
}
