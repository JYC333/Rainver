import { providerNetworkProfileSql } from "../../networkProfiles/repository.js";
import type { Queryable } from "../../routeUtils/common.js";
/**
 * Provider command persistence, credential pools, and credential resolution.
 *
 * This store is used by provider commands and the provider credential channel.
 *
 * Credential pools: a provider holds 1→N encrypted Credentials
 * through `model_provider_credentials` rows. The primary credential
 * (`model_providers.credential_id`) is lazily enrolled as the position-0 pool
 * member, so a provider that only has `credential_id` keeps resolving, and all
 * rotation/health state lives in one place. Failure state is self-healing:
 * a failed key gets `cooldown_until` (never a permanent dead flag), and
 * selection simply skips cooling keys. `healthy=false` marks auth-class
 * failures for operators but does not outlive its cooldown.
 *
 * Rotation strategy and the provider fallback chain are provider-level
 * configuration in `config_json` (same pattern as `is_default`), so no
 * provider-table schema change is needed.
 */

import { randomUUID } from "node:crypto";
import { getDbPool, type Pool } from "../db.js";
import { withQueryableTransaction } from "../../routeUtils/common.js";
import type { ServerConfig } from "../../../config.js";
import {
  decryptModelProviderApiKeySecretRefV1,
  encryptModelProviderApiKeySecretRefV1,
  loadOrCreateModelProviderApiKeyMasterKey,
} from "../secretRefCrypto.js";
import { mapProviderRowToDto, providersDbPortIn, resolveProvidersDbPort } from "../dbReader.js";
import { providerVendor, type VendorDescriptor } from "../vendors.js";
import { resolveManagedSubscriptionCredential } from "../subscriptionOAuth.js";
import { lockNetworkProfileAttach, networkProfileRepositoryIn, resolveNetworkProfileRepository } from "../../networkProfiles/index.js";
import { isSpaceOwnerOrAdmin } from "../../access/roles.js";
import { providerDeployment } from "../deployment.js";
import {
  authorizeCredentialSpend,
  type CredentialSpendAuthorization,
  type CredentialSpendBasis,
} from "../../policy/credentialSpend.js";
import {
  recordAttributedUsageObservation,
  resolveUsageObservationAttribution,
  type UsageAttribution,
  type UsageObservation,
} from "../../usage/index.js";
import {
  ROTATION_STRATEGIES,
  configRecord,
  configuredModelsFromRow,
  fallbackProviderIdsFromRow,
  isDefaultFromRow,
  json,
  mapPoolMember,
  modelList,
  normalizeBaseUrl,
  storedBaseUrl,
  orderPoolMembers,
  providerInfoFromRow,
  rotationStrategyFromRow,
  validateBaseUrl,
  validateCreateFields,
  validateDeployment,
  validateProviderType,
  type PoolMemberRow,
  type ProviderRow,
} from "./helpers.js";
import {
  ProviderCommandForbiddenError,
  ProviderCommandNotFoundError,
  ProviderCommandValidationError,
  ProviderSendBindingChangedError,
  type InvocationTarget,
  type ManagedSubscriptionAdmission,
  type ModelProviderCreateInput,
  type ModelProviderUpdateInput,
  type PoolKeyCandidate,
  type PoolOutcome,
  type ProviderCommandStore,
  type ProviderInfo,
  type ProviderPoolConfigUpdateInput,
  type ProviderPoolCredentialAddInput,
  type ProviderSendAdmission,
  type ProviderSpaceGrantInput,
  type ProviderTaskChainEntry,
  type ProviderTaskAttemptRefs,
  type ProviderTaskAttemptStart,
} from "./types.js";
import { optionalString } from "../../routeUtils/values.js";

export {
  ProviderCommandForbiddenError,
  ProviderCommandNotFoundError,
  ProviderCommandValidationError,
  ProviderSendBindingChangedError,
  type InvocationTarget,
  type ModelProviderCreateInput,
  type ModelProviderUpdateInput,
  type PoolKeyCandidate,
  type PoolOutcome,
  type ProviderCommandStore,
  type ProviderInfo,
  type ProviderPoolConfigUpdateInput,
  type ProviderPoolCredentialAddInput,
  type ProviderTaskChainEntry,
  type ProviderTaskAttemptRefs,
  type RotationStrategy,
} from "./types.js";
export { orderPoolMembers } from "./helpers.js";

function grantOut(row: {
  id: string;
  provider_id: string;
  space_id: string;
  owner_user_id: string | null;
  granted_by_user_id: string | null;
  enabled: boolean;
  is_default: boolean;
  network_profile_id: string | null;
  created_at: Date;
  updated_at: Date;
}): Record<string, unknown> {
  return {
    id: row.id,
    provider_id: row.provider_id,
    space_id: row.space_id,
    owner_user_id: row.owner_user_id,
    granted_by_user_id: row.granted_by_user_id,
    enabled: row.enabled,
    is_default: row.is_default,
    network_profile_id: row.network_profile_id,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/**
 * Which vendor capability each retrieval task needs. The capability itself is
 * the vendor registry's, read here rather than restated. Do not repeat the
 * per-vendor lists: `VendorDescriptor` already answers this, and a second
 * copy diverges the moment a vendor changes.
 *
 * Query rewrite and synthesis are chat calls, and exclude a vendor reachable
 * only through a managed subscription. That exclusion is about the credential
 * channel, not about ownership: every provider of such a vendor is created by
 * the subscription flow and carries an owner, so a space-wide task chain built
 * from one would be spending an individual's subscription on the whole Space's
 * background work. Note this is not a general owner-scoping rule — an
 * API-key Anthropic provider and a managed Claude subscription share the
 * `anthropic` vendor, and only the credential distinguishes them.
 */
const TASK_REQUIRED_CAPABILITY: Record<string, (vendor: VendorDescriptor) => boolean> = {
  retrieval_embedding: (vendor) => vendor.supportsEmbedding,
  retrieval_rerank: (vendor) => vendor.supportsRerank,
  voice_transcript_cleanup: (vendor) => vendor.supportsChat && !vendor.subscriptionOnly,
  retrieval_query_rewrite: (vendor) => vendor.supportsChat && !vendor.subscriptionOnly,
  retrieval_synthesis: (vendor) => vendor.supportsChat && !vendor.subscriptionOnly,
  prompt_revision: (vendor) => vendor.supportsChat && !vendor.subscriptionOnly,
  room_conversation_title: (vendor) => vendor.supportsChat && !vendor.subscriptionOnly,
};

export function providerSupportsTask(task: string, providerType: string): boolean {
  const required = TASK_REQUIRED_CAPABILITY[task];
  if (!required) return true;
  const vendor = providerVendor(providerType);
  return vendor ? required(vendor) : false;
}

function validateTaskProviderCompatibility(
  task: string,
  provider: ProviderRow,
): void {
  if (providerSupportsTask(task, provider.provider_type)
    && (task !== "voice_transcript_cleanup" || configRecord(provider).credential_channel !== "managed_subscription_oauth")) return;
  throw new ProviderCommandValidationError(
    `Provider '${provider.id}' (${provider.provider_type}) is not compatible with task '${task}'`,
  );
}

/** The enabled fallback chain for one task, through any query port (pool or transaction). */
export async function readProviderTaskChain(db: Queryable, spaceId: string, task: string): Promise<ProviderTaskChainEntry[] | null> {
  const result = await db.query<{ chain_json: unknown }>(
    `SELECT chain_json FROM provider_task_policies
      WHERE space_id = $1 AND task = $2 AND enabled = true
      LIMIT 1`,
    [spaceId, task],
  );
  const chain = result.rows[0]?.chain_json;
  if (!Array.isArray(chain)) return null;
  const entries = chain
    .filter((e): e is { provider_id: string; model?: string | null } =>
      e !== null && typeof e === "object" && typeof (e as { provider_id?: unknown }).provider_id === "string",
    )
    .map((e) => ({ provider_id: e.provider_id, model: e.model ?? null }));
  return entries.length > 0 ? entries : null;
}

/** The enabled Provider granted to `spaceId`, as `getInvocationTarget` resolves it. */
async function grantedProviderRow(
  db: Queryable, spaceId: string, providerId: string, options: { lock?: boolean } = {},
): Promise<ProviderRow | null> {
  const result = await db.query<ProviderRow>(
    `SELECT p.id,
              g.space_id AS space_id,
              p.space_id AS home_space_id,
              p.owner_user_id,
              p.name,
              p.provider_type,
              p.base_url,
              p.default_model,
              ${providerNetworkProfileSql} AS network_profile_id,
              p.enabled,
              p.credential_id,
              p.capabilities_json,
              p.config_json,
              g.is_default AS grant_is_default,
              p.created_at,
              p.updated_at
         FROM model_provider_space_grants g
         JOIN model_providers p ON p.id = g.provider_id
        WHERE g.space_id = $1
          AND g.provider_id = $2
          AND g.enabled = true
          AND p.enabled = true
        LIMIT 1${options.lock ? "\n        FOR SHARE OF g, p" : ""}`,
    [spaceId, providerId],
  );
  return result.rows[0] ?? null;
}

/**
 * The Provider `getInvocationTarget` would resolve for `spaceId` now, with its grant and row held
 * `FOR SHARE` to the caller's commit: a send gate compares it with the target a call already holds,
 * so a same-id configuration change either commits first (and is seen) or waits. No credential.
 */
export async function lockGrantedProviderInfo(db: Queryable, spaceId: string, providerId: string): Promise<ProviderInfo | null> {
  const row = await lockGrantedProviderRow(db, spaceId, providerId);
  return row ? providerInfoFromRow(row) : null;
}

async function lockGrantedProviderRow(db: Queryable, spaceId: string, providerId: string): Promise<ProviderRow | null> {
  // The Provider row before its grant: the formal writers (update, delete) write the Provider and
  // then its grants in one transaction, so taking them in the other order could wait on each other.
  await db.query("SELECT id FROM model_providers WHERE id = $1 FOR SHARE", [providerId]);
  return grantedProviderRow(db, spaceId, providerId, { lock: true });
}

class PgProviderCommandStore implements ProviderCommandStore {
  /** The shared pool; absent when bound to a transaction, whose port is all it may use. */
  private readonly sharedPool: Pool | null;
  /**
   * Every statement runs here: the shared pool, or the caller's transaction
   * (an operation-core command binds the store to its transaction port, so the
   * provider, grant, key and pool writes commit with its audit and receipt).
   */
  private db: Queryable;

  constructor(private config: ServerConfig, db?: Queryable) {
    if (!config.databaseUrl) {
      throw new Error("Provider command store requires SERVER_DATABASE_URL");
    }
    this.sharedPool = db ? null : getDbPool(config.databaseUrl);
    this.db = db ?? this.sharedPool!;
  }

  private bound(): boolean {
    return this.sharedPool === null;
  }

  /** Runtime credential paths (resolution, spend, attempts) use the shared pool only. */
  private get pool(): Pool {
    if (!this.sharedPool) throw new Error("Provider runtime paths are not available inside a command transaction");
    return this.sharedPool;
  }

  private async masterKey(): Promise<Buffer> {
    return loadOrCreateModelProviderApiKeyMasterKey(this.config.rainverHome);
  }

  private async providerById(spaceId: string, providerId: string): Promise<ProviderRow | null> {
    return grantedProviderRow(this.db, spaceId, providerId);
  }

  private async defaultProvider(spaceId: string): Promise<ProviderRow | null> {
    const result = await this.db.query<ProviderRow>(
      `SELECT p.id,
              g.space_id AS space_id,
              p.space_id AS home_space_id,
              p.owner_user_id,
              p.name,
              p.provider_type,
              p.base_url,
              p.default_model,
              ${providerNetworkProfileSql} AS network_profile_id,
              p.enabled,
              p.credential_id,
              p.capabilities_json,
              p.config_json,
              g.is_default AS grant_is_default,
              p.created_at,
              p.updated_at
         FROM model_provider_space_grants g
         JOIN model_providers p ON p.id = g.provider_id
        WHERE g.space_id = $1
          AND g.enabled = true
          AND p.enabled = true
          AND g.is_default = true
        ORDER BY p.created_at DESC
        LIMIT 1`,
      [spaceId],
    );
    return result.rows[0] ?? null;
  }

  private async providerOwnedBy(userId: string, providerId: string): Promise<ProviderRow | null> {
    const result = await this.db.query<ProviderRow>(
      `SELECT id, space_id, space_id AS home_space_id, owner_user_id, name, provider_type,
              base_url, default_model, network_profile_id, enabled, credential_id,
              capabilities_json, config_json, created_at, updated_at
         FROM model_providers
        WHERE id = $1 AND owner_user_id = $2
        LIMIT 1`,
      [providerId, userId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * A trusted-local declaration is a statement about the Space's own
   * network, so the person making it must run the Space, not merely own the
   * Provider row.
   */
  private async requireSpaceOwnerOrAdmin(spaceId: string, userId: string): Promise<void> {
    const result = await this.db.query<{ role: string }>(
      `SELECT role FROM space_memberships WHERE space_id = $1 AND user_id = $2 AND status = 'active' LIMIT 1`,
      [spaceId, userId],
    );
    if (!isSpaceOwnerOrAdmin(result.rows[0]?.role ?? null)) {
      throw new ProviderCommandForbiddenError("Only a Space owner or admin can declare a Provider a trusted local deployment");
    }
  }

  private async requireOwnedProvider(userId: string, providerId: string): Promise<ProviderRow> {
    const row = await this.providerOwnedBy(userId, providerId);
    if (!row) {
      throw new ProviderCommandNotFoundError(`ModelProvider '${providerId}' not found`);
    }
    return row;
  }

  private async requireProvider(spaceId: string, providerId: string): Promise<ProviderRow> {
    const row = await this.providerById(spaceId, providerId);
    if (!row) {
      throw new ProviderCommandNotFoundError(`ModelProvider '${providerId}' not found`);
    }
    return row;
  }

  private assertPoolSupported(row: ProviderRow): void {
    if (configRecord(row).credential_channel === "managed_subscription_oauth") {
      throw new ProviderCommandValidationError(
        "Managed subscription providers do not support credential pools",
      );
    }
  }

  /**
   * Clears the Space's default before another grant becomes it. Every default switch of one Space — a create, an
   * update or a grant set making a Provider the default — is serialized on that Space (`model-provider-default:`,
   * held to the caller's commit) before it writes any grant row, and this is each path's first grant write: two
   * switches to different Providers of the same Space then never hold one grant each while clearing the other's.
   * Only the grants still marked default are written.
   */
  private async clearDefault(
    spaceId: string,
    exceptId?: string,
    db: Queryable = this.db,
  ): Promise<void> {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`model-provider-default:${spaceId}`]);
    await db.query(
      `UPDATE model_provider_space_grants
          SET is_default = false,
              updated_at = $2
        WHERE space_id = $1
          AND is_default = true
          AND ($3::text IS NULL OR provider_id <> $3)`,
      [spaceId, new Date(), exceptId ?? null],
    );
  }

  private async validateNetworkProfileId(
    spaceId: string,
    value: string | null | undefined,
  ): Promise<string | null> {
    const networkProfileId = optionalString(value);
    if (!networkProfileId) return null;
    const profile = await (this.bound() ? networkProfileRepositoryIn(this.db) : resolveNetworkProfileRepository(this.config)).resolve(
      spaceId,
      networkProfileId,
    );
    if (!profile) {
      throw new ProviderCommandValidationError(
        `NetworkProfile '${networkProfileId}' not found`,
      );
    }
    return networkProfileId;
  }

  /**
   * Ensure the primary credential (`model_providers.credential_id`)
   * has a position-0 pool row, so a provider that only has `credential_id`
   * keeps resolving and all
   * health state is tracked uniformly.
   */
  private async enrollPrimaryCredential(row: ProviderRow): Promise<void> {
    if (!row.credential_id) return;
    const now = new Date();
    const homeSpaceId = typeof row.home_space_id === "string" && row.home_space_id
      ? row.home_space_id
      : row.space_id;
    await this.db.query(
      `INSERT INTO model_provider_credentials
        (id, space_id, provider_id, credential_id, position, enabled, healthy,
         request_count, failure_count, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 0, true, true, 0, 0, $5, $5)
       ON CONFLICT ON CONSTRAINT uq_model_provider_credentials_provider_credential
       DO NOTHING`,
      [randomUUID(), homeSpaceId, row.id, row.credential_id, now],
    );
  }

  private async poolMembers(
    _spaceId: string,
    providerId: string,
    withSecrets: boolean,
  ): Promise<PoolMemberRow[]> {
    const secretColumn = withSecrets ? ", c.secret_ref" : "";
    const result = await this.db.query<PoolMemberRow>(
      `SELECT m.id, m.credential_id, c.name, m.position, m.enabled, m.healthy,
              m.cooldown_until, m.last_failure_class, m.request_count,
              m.failure_count, m.last_used_at, m.created_at, m.updated_at${secretColumn}
         FROM model_provider_credentials m
         JOIN credentials c ON c.id = m.credential_id AND c.credential_type = 'api_key'
        WHERE m.provider_id = $1
        ORDER BY m.position ASC, m.created_at ASC`,
      [providerId],
    );
    return result.rows;
  }

  private async attachApiKeyCredential(
    homeSpaceId: string,
    ownerUserId: string,
    providerId: string,
    providerName: string,
    existingCredentialId: string | null | undefined,
    apiKey: string,
    db: Queryable = this.db,
    masterKey?: Buffer,
  ): Promise<string> {
    const secretRef = encryptModelProviderApiKeySecretRefV1(apiKey, masterKey ?? await this.masterKey());
    const now = new Date();
    if (existingCredentialId) {
      const updated = await db.query<{ id: string }>(
        `UPDATE credentials
            SET secret_ref = $3, owner_user_id = COALESCE(owner_user_id, $5), updated_at = $4
          WHERE id = $1 AND space_id = $2 AND credential_type = 'api_key'
          RETURNING id`,
        [existingCredentialId, homeSpaceId, secretRef, now, ownerUserId],
      );
      if (updated.rows[0]) {
        // A re-keyed credential is healthy again until proven otherwise.
        await db.query(
          `UPDATE model_provider_credentials
              SET healthy = true, cooldown_until = NULL, last_failure_class = NULL, updated_at = $3
            WHERE space_id = $1 AND credential_id = $2`,
          [homeSpaceId, existingCredentialId, now],
        );
        return updated.rows[0].id;
      }
    }

    const credentialId = randomUUID();
    await db.query(
      `INSERT INTO credentials
        (id, space_id, owner_user_id, name, credential_type, secret_ref, scopes_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'api_key', $5, $6::jsonb, $7, $7)`,
      [credentialId, homeSpaceId, ownerUserId, `${providerName} API key`, secretRef, json([]), now],
    );
    await db.query(
      `UPDATE model_providers SET credential_id = $3, updated_at = $4
        WHERE id = $1 AND space_id = $2`,
      [providerId, homeSpaceId, credentialId, now],
    );
    await db.query(
      `INSERT INTO model_provider_credentials
        (id, space_id, provider_id, credential_id, position, enabled, healthy,
         request_count, failure_count, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 0, true, true, 0, 0, $5, $5)
       ON CONFLICT ON CONSTRAINT uq_model_provider_credentials_provider_credential
       DO NOTHING`,
      [randomUUID(), homeSpaceId, providerId, credentialId, now],
    );
    return credentialId;
  }

  async createProvider(
    spaceId: string,
    userId: string,
    input: ModelProviderCreateInput,
  ): Promise<unknown> {
    validateCreateFields(input);
    const deployment = input.deployment ?? "cloud";
    validateDeployment(input.provider_type, deployment);
    if (deployment === "trusted_local") await this.requireSpaceOwnerOrAdmin(spaceId, userId);
    const isDefault = Boolean(input.is_default);
    const networkProfileId = await this.validateNetworkProfileId(
      spaceId,
      input.network_profile_id,
    );
    const apiKey = input.api_key?.trim() ? input.api_key : null;
    const masterKey = apiKey ? await this.masterKey() : undefined;

    const providerId = randomUUID();
    const now = new Date();
    const models = modelList(input.default_model, input.available_models ?? []);
    const name = input.name.trim();
    const baseUrl = normalizeBaseUrl(input.provider_type, input.base_url);
    // The new default replaces the old one only together with the provider,
    // grant, and key writes, so a failed create leaves the Space default intact.
    await withQueryableTransaction(this.db, async (client) => {
      if (networkProfileId && !(await lockNetworkProfileAttach(client, spaceId, networkProfileId))) {
        throw new ProviderCommandValidationError(`NetworkProfile '${networkProfileId}' not found`);
      }
      if (isDefault) await this.clearDefault(spaceId, undefined, client);
      await client.query(
        `INSERT INTO model_providers
          (id, space_id, owner_user_id, name, provider_type, base_url, default_model, enabled,
           credential_id, network_profile_id, capabilities_json, config_json, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL, $9::jsonb, $10::jsonb, $11, $11)`,
        [
          providerId,
          spaceId,
          userId,
          name,
          input.provider_type,
          baseUrl,
          input.default_model || (models[0] ?? null),
          input.enabled ?? true,
          json({ models }),
          json({
            ...(deployment === "trusted_local" ? { deployment } : {}),
            ...(optionalString(input.claude_compatible_base_url)
              ? { claude_compatible_base_url: optionalString(input.claude_compatible_base_url) }
              : {}),
            ...(optionalString(input.openai_compatible_base_url)
              ? { openai_compatible_base_url: optionalString(input.openai_compatible_base_url) }
              : {}),
          }),
          now,
        ],
      );
      await client.query(
        `INSERT INTO model_provider_space_grants
          (id, provider_id, space_id, owner_user_id, granted_by_user_id, enabled,
           is_default, network_profile_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $4, true, $5, $6, $7, $7)`,
        [randomUUID(), providerId, spaceId, userId, isDefault, networkProfileId, now],
      );
      if (apiKey) {
        await this.attachApiKeyCredential(spaceId, userId, providerId, name, null, apiKey, client, masterKey);
      }
    });
    const row = await this.providerById(spaceId, providerId);
    if (!row) throw new Error("created provider was not readable");
    return this.providerResponse(spaceId, userId, providerId, { ...row, manageable: true });
  }

  /**
   * A command answers with the provider as the list shows it — key and
   * subscription state, grant and ownership — so the page can place the card
   * without reloading. `fallback` covers a provider the list no longer shows.
   */
  private async providerResponse(
    spaceId: string,
    userId: string,
    providerId: string,
    fallback: ProviderRow,
  ): Promise<ReturnType<typeof mapProviderRowToDto>> {
    const listed = await (this.bound() ? providersDbPortIn(this.db) : resolveProvidersDbPort(this.config))?.getProvider(spaceId, userId, providerId);
    if (listed) return listed as ReturnType<typeof mapProviderRowToDto>;
    const { rows } = await this.db.query<{
      credential_type: string;
      credential_metadata_json: unknown;
    }>(
      `SELECT credential_type, metadata_json AS credential_metadata_json
         FROM credentials WHERE id=$1 AND space_id=$2 AND owner_user_id=$3`,
      [fallback.credential_id, fallback.home_space_id ?? fallback.space_id, userId],
    );
    return mapProviderRowToDto({
      ...fallback,
      ...rows[0],
      owner_user_id: userId,
      grant_id: null,
      enabled: false,
      grant_enabled: false,
      grant_is_default: false,
      network_profile_id: null,
    });
  }

  async updateProvider(
    spaceId: string,
    userId: string,
    providerId: string,
    input: ModelProviderUpdateInput,
  ): Promise<unknown> {
    const current = await this.requireOwnedProvider(userId, providerId);
    const currentConfig = configRecord(current);
    const isManagedSubscription = currentConfig.credential_channel === "managed_subscription_oauth";
    if (isManagedSubscription && (input.api_key !== undefined || (
      input.provider_type !== undefined && input.provider_type !== current.provider_type
    ))) {
      throw new ProviderCommandValidationError(
        "Managed subscription providers cannot replace credentials or change provider type",
      );
    }

    const providerType = input.provider_type ?? current.provider_type;
    validateProviderType(providerType);
    if (!isManagedSubscription && providerType === "openai_codex") {
      throw new ProviderCommandValidationError(
        "OpenAI Codex providers must be connected through managed subscription OAuth",
      );
    }
    const previousBase = storedBaseUrl(current.provider_type, current.base_url);
    const baseUrl =
      input.base_url === undefined
        ? normalizeBaseUrl(providerType, previousBase)
        : normalizeBaseUrl(providerType, input.base_url);
    validateBaseUrl(providerType, baseUrl);
    const networkProfileId =
      input.network_profile_id === undefined
        ? current.network_profile_id ?? null
        : await this.validateNetworkProfileId(spaceId, input.network_profile_id);
    if (input.is_default === true && !isDefaultFromRow(current)) {
      await this.clearDefault(spaceId, providerId);
    }

    let credentialId = current.credential_id ?? null;
    const name = input.name === undefined ? current.name : input.name.trim();
    const apiKey = input.api_key?.trim();
    if (apiKey) {
      credentialId = await this.attachApiKeyCredential(
        current.space_id,
        userId,
        providerId,
        name,
        credentialId,
        apiKey,
      );
    }

    const available =
      input.available_models === undefined
        ? configuredModelsFromRow(current)
        : input.available_models;
    const defaultModel =
      input.default_model === undefined ? current.default_model : input.default_model || null;
    const configJson = currentConfig;
    delete configJson.is_default;
    const deployment = input.deployment ?? providerDeployment(currentConfig);
    validateDeployment(providerType, deployment);
    if (deployment === "trusted_local") {
      // Declared, kept declared under a changed vendor, or pointed at another
      // endpoint: each time the actor is vouching anew that the service it
      // reaches is local, on the Space's behalf.
      const endpointChanged = baseUrl !== normalizeBaseUrl(current.provider_type, previousBase)
        || (input.claude_compatible_base_url !== undefined
          && (optionalString(input.claude_compatible_base_url) ?? null) !== (optionalString(currentConfig.claude_compatible_base_url) ?? null))
        || (input.openai_compatible_base_url !== undefined
          && (optionalString(input.openai_compatible_base_url) ?? null) !== (optionalString(currentConfig.openai_compatible_base_url) ?? null));
      if (input.deployment !== undefined || providerType !== current.provider_type || endpointChanged) {
        await this.requireSpaceOwnerOrAdmin(current.space_id, userId);
      }
      configJson.deployment = deployment;
    } else {
      delete configJson.deployment;
    }
    if (input.claude_compatible_base_url !== undefined) {
      const claudeUrl = optionalString(input.claude_compatible_base_url);
      if (claudeUrl) configJson.claude_compatible_base_url = claudeUrl;
      else delete configJson.claude_compatible_base_url;
    }
    if (input.openai_compatible_base_url !== undefined) {
      const openAiUrl = optionalString(input.openai_compatible_base_url);
      if (openAiUrl) configJson.openai_compatible_base_url = openAiUrl;
      else delete configJson.openai_compatible_base_url;
    }

    const updated = await this.db.query<ProviderRow>(
      `UPDATE model_providers
          SET name = $3,
              provider_type = $4,
              base_url = $5,
              default_model = $6,
              enabled = $7,
              credential_id = $8,
              network_profile_id = $9,
              capabilities_json = $10::jsonb,
              config_json = $11::jsonb,
              updated_at = $12
          WHERE id = $1 AND space_id = $2
        RETURNING id, space_id, name, provider_type, base_url, default_model,
                  network_profile_id, enabled, credential_id, capabilities_json, config_json,
                  created_at, updated_at`,
      [
        providerId,
        current.space_id,
        name,
        providerType,
        baseUrl,
        defaultModel,
        input.enabled ?? current.enabled,
        credentialId,
        spaceId === current.space_id && input.network_profile_id !== undefined ? null : current.network_profile_id,
        json({ models: modelList(defaultModel, available) }),
        json(configJson),
        new Date(),
      ],
    );
    if (input.network_profile_id !== undefined || input.is_default !== undefined) {
      await this.grantProviderToSpace(spaceId, userId, providerId, {
        space_id: spaceId,
        network_profile_id: input.network_profile_id === undefined ? undefined : networkProfileId,
        is_default: input.is_default,
      });
    }
    return this.providerResponse(spaceId, userId, providerId, {
      ...updated.rows[0],
      space_id: spaceId,
      home_space_id: current.space_id,
      network_profile_id: spaceId === current.space_id ? updated.rows[0].network_profile_id : null,
      manageable: true,
    });
  }

  async deleteProvider(spaceId: string, userId: string, providerId: string): Promise<void> {
    const current = await this.requireOwnedProvider(userId, providerId);
    const cfg = configRecord(current);
    cfg.is_default = false;
    await this.db.query(
      `UPDATE model_providers
          SET enabled = false, config_json = $3::jsonb, updated_at = $4
        WHERE id = $1 AND space_id = $2`,
      [providerId, current.space_id, json(cfg), new Date()],
    );
    await this.db.query(
      `UPDATE model_provider_space_grants
          SET enabled = false, is_default = false, updated_at = $2
        WHERE provider_id = $1`,
      [providerId, new Date()],
    );
  }

  private async userSpaceRole(userId: string, spaceId: string): Promise<string | null> {
    const result = await this.db.query<{ role: string }>(
      `SELECT role
         FROM space_memberships
        WHERE user_id = $1 AND space_id = $2 AND status = 'active'
        LIMIT 1`,
      [userId, spaceId],
    );
    return result.rows[0]?.role ?? null;
  }

  private async requireSpaceMembership(userId: string, spaceId: string): Promise<void> {
    if (await this.userSpaceRole(userId, spaceId)) return;
    throw new ProviderCommandNotFoundError(`Space '${spaceId}' not found`);
  }

  private async canAdminSpace(userId: string, spaceId: string): Promise<boolean> {
    const role = await this.userSpaceRole(userId, spaceId);
    return isSpaceOwnerOrAdmin(role);
  }

  async grantProviderToSpace(
    activeSpaceId: string,
    userId: string,
    providerId: string,
    input: ProviderSpaceGrantInput,
  ): Promise<unknown> {
    const provider = await this.requireOwnedProvider(userId, providerId);
    const targetSpaceId = input.space_id || activeSpaceId;
    if (
      configRecord(provider).credential_channel === "managed_subscription_oauth"
      && targetSpaceId !== provider.space_id
    ) {
      throw new ProviderCommandForbiddenError(
        "Managed subscription providers cannot be granted to another space",
      );
    }
    if (provider.credential_id) {
      const credential = await this.db.query<{ credential_type: string }>(
        `SELECT credential_type FROM credentials WHERE id=$1 LIMIT 1`,
        [provider.credential_id],
      );
      if (
        credential.rows[0]?.credential_type === "subscription_oauth"
        && targetSpaceId !== provider.space_id
      ) {
        throw new ProviderCommandForbiddenError(
          "Managed subscription providers cannot be granted to another space",
        );
      }
    }
    await this.requireSpaceMembership(userId, targetSpaceId);
    const networkProfileId =
      input.network_profile_id === undefined
        ? undefined
        : await this.validateNetworkProfileId(targetSpaceId, input.network_profile_id);
    const existingGrant = await this.db.query<{ is_default: boolean }>(
      `SELECT is_default
         FROM model_provider_space_grants
        WHERE provider_id = $1 AND space_id = $2
        LIMIT 1`,
      [providerId, targetSpaceId],
    );
    const isDefault =
      input.is_default === undefined
        ? Boolean(existingGrant.rows[0]?.is_default)
        : Boolean(input.is_default);
    // The default switch and the grant commit together; attaching a profile holds it against its delete.
    const result = await withQueryableTransaction(this.db, async (client) => {
      if (networkProfileId && !(await lockNetworkProfileAttach(client, targetSpaceId, networkProfileId))) {
        throw new ProviderCommandValidationError(`NetworkProfile '${networkProfileId}' not found`);
      }
      if (isDefault) await this.clearDefault(targetSpaceId, providerId, client);
      const now = new Date();
      return client.query<{
        id: string;
        provider_id: string;
        space_id: string;
        owner_user_id: string | null;
        granted_by_user_id: string | null;
        enabled: boolean;
        is_default: boolean;
        network_profile_id: string | null;
        created_at: Date;
        updated_at: Date;
      }>(
        `INSERT INTO model_provider_space_grants
          (id, provider_id, space_id, owner_user_id, granted_by_user_id, enabled,
           is_default, network_profile_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
         ON CONFLICT ON CONSTRAINT uq_model_provider_space_grants_provider_space
         DO UPDATE SET enabled = EXCLUDED.enabled,
                       is_default = EXCLUDED.is_default,
                       network_profile_id = CASE
                         WHEN $10::boolean THEN EXCLUDED.network_profile_id
                         ELSE model_provider_space_grants.network_profile_id
                       END,
                       granted_by_user_id = EXCLUDED.granted_by_user_id,
                       owner_user_id = EXCLUDED.owner_user_id,
                       updated_at = EXCLUDED.updated_at
         RETURNING id, provider_id, space_id, owner_user_id, granted_by_user_id,
                   enabled, is_default, network_profile_id, created_at, updated_at`,
        [
          randomUUID(),
          providerId,
          targetSpaceId,
          provider.owner_user_id ?? userId,
          userId,
          input.enabled ?? true,
          isDefault,
          networkProfileId ?? null,
          now,
          input.network_profile_id !== undefined,
        ],
      );
    });
    return grantOut(result.rows[0]);
  }

  async revokeProviderGrant(
    _activeSpaceId: string,
    userId: string,
    providerId: string,
    grantSpaceId: string,
  ): Promise<void> {
    const owned = await this.providerOwnedBy(userId, providerId);
    if (!owned && !(await this.canAdminSpace(userId, grantSpaceId))) {
      throw new ProviderCommandNotFoundError(`ModelProvider '${providerId}' not found`);
    }
    const result = await this.db.query(
      `UPDATE model_provider_space_grants
          SET enabled = false,
              is_default = false,
              updated_at = $3
        WHERE provider_id = $1 AND space_id = $2 AND enabled = true
        RETURNING id`,
      [providerId, grantSpaceId, new Date()],
    );
    if (result.rowCount === 0) {
      throw new ProviderCommandNotFoundError(`ModelProvider grant not found`);
    }
  }

  async getInvocationTarget(
    spaceId: string,
    providerId?: string | null,
    subjectUserId?: string | null,
    admitSubscription?: ManagedSubscriptionAdmission,
  ): Promise<InvocationTarget> {
    const row = providerId
      ? await this.providerById(spaceId, providerId)
      : await this.defaultProvider(spaceId);
    if (!row) {
      throw new ProviderCommandNotFoundError(
        providerId ? `ModelProvider '${providerId}' not found` : "No default provider configured",
      );
    }
    if (!row.enabled) {
      throw new ProviderCommandNotFoundError(`ModelProvider '${row.id}' is disabled`);
    }
    if (row.credential_id) {
      const credentialClass = await this.db.query<{ credential_type: string }>(
        `SELECT credential_type FROM credentials WHERE id=$1 LIMIT 1`,
        [row.credential_id],
      );
      if (credentialClass.rows[0]?.credential_type === "subscription_oauth") {
        if (!subjectUserId || subjectUserId !== row.owner_user_id) {
          throw new ProviderCommandForbiddenError(
            "Managed subscription credentials can only be used by their owner",
          );
        }
        admitSubscription?.({ provider_id: row.id, provider_type: row.provider_type });
        const resolved = await resolveManagedSubscriptionCredential(
          this.config,
          this.pool,
          spaceId,
          row.id,
          subjectUserId,
        );
        return {
          provider: providerInfoFromRow(row),
          network_profile: await (this.bound() ? networkProfileRepositoryIn(this.db) : resolveNetworkProfileRepository(this.config)).resolve(
            spaceId,
            row.network_profile_id,
          ),
          rotation_strategy: "fill_first",
          fallback_provider_ids: fallbackProviderIdsFromRow(row),
          candidates: [{
            member_id: null,
            credential_id: resolved.credentialId,
            api_key: resolved.credential.access,
            credential_kind: "subscription_oauth",
          }],
        };
      }
    }
    await this.enrollPrimaryCredential(row);

    const strategy = rotationStrategyFromRow(row);
    const members = await this.poolMembers(spaceId, row.id, true);
    const now = Date.now();
    const available = members.filter(
      (m) => m.enabled && (!m.cooldown_until || m.cooldown_until.getTime() <= now),
    );
    const masterKey = members.length > 0 ? await this.masterKey() : null;
    const candidates: PoolKeyCandidate[] = orderPoolMembers(available, strategy).map((m) => ({
      member_id: m.id,
      credential_id: m.credential_id,
      api_key: masterKey && m.secret_ref
        ? decryptModelProviderApiKeySecretRefV1(m.secret_ref, masterKey)
        : null,
      credential_kind: "api_key",
    }));
    // Key-less providers (e.g. ollama) still get one attempt slot.
    if (candidates.length === 0 && members.length === 0) {
      candidates.push({ member_id: null, credential_id: null, api_key: null, credential_kind: "none" });
    }
    return {
      provider: providerInfoFromRow(row),
      network_profile: await (this.bound() ? networkProfileRepositoryIn(this.db) : resolveNetworkProfileRepository(this.config)).resolve(
        spaceId,
        row.network_profile_id,
      ),
      rotation_strategy: strategy,
      fallback_provider_ids: fallbackProviderIdsFromRow(row),
      candidates,
    };
  }

  async authorizeCredentialSpend(
    spaceId: string,
    providerId: string | null,
    basis: CredentialSpendBasis,
  ): Promise<CredentialSpendAuthorization> {
    return authorizeCredentialSpend(
      this.config,
      { space_id: spaceId, provider_id: providerId, basis },
      { db: this.pool },
    );
  }

  async recordPoolOutcome(memberId: string, outcome: PoolOutcome): Promise<void> {
    const now = new Date();
    if (outcome.kind === "success") {
      await this.db.query(
        `UPDATE model_provider_credentials
            SET request_count = request_count + 1,
                last_used_at = $2,
                healthy = true,
                cooldown_until = NULL,
                last_failure_class = NULL,
                updated_at = $2
          WHERE id = $1`,
        [memberId, now],
      );
      return;
    }
    const cooldownUntil = outcome.cooldown_seconds
      ? new Date(now.getTime() + outcome.cooldown_seconds * 1_000)
      : null;
    await this.db.query(
      `UPDATE model_provider_credentials
          SET request_count = request_count + 1,
              failure_count = failure_count + 1,
              last_used_at = $2,
              healthy = $3,
              cooldown_until = COALESCE($4, cooldown_until),
              last_failure_class = $5,
              updated_at = $2
        WHERE id = $1`,
      [memberId, now, !outcome.unhealthy, cooldownUntil, outcome.failure_class],
    );
  }

  async resolveUsageAttribution(input: UsageObservation): Promise<UsageAttribution> {
    return resolveUsageObservationAttribution(this.config, input);
  }

  async recordUsageObservation(
    input: UsageObservation,
    attribution: UsageAttribution,
  ): Promise<void> {
    await recordAttributedUsageObservation(this.config, input, attribution);
  }

  async beginProviderTaskAttempt(input: ProviderTaskAttemptStart): Promise<ProviderTaskAttemptRefs> {
    const invocationId = randomUUID();
    const controlId = randomUUID();
    const deliveryId = randomUUID();
    const snapshotId = randomUUID();
    const usageSourceId = `provider-task:${deliveryId}`;
    const now = new Date().toISOString();
    const refs: ProviderTaskAttemptRefs = {
      invocation_id: invocationId,
      control_id: controlId,
      delivery_id: deliveryId,
      invocation_snapshot_id: snapshotId,
      usage_source_id: usageSourceId,
      attempt: 1,
      provider_id: input.provider_id,
      model: input.model,
    };
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO provider_task_controls
           (id,space_id,task,owner_domain,control_json,created_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6)`,
        [controlId, input.space_id, input.task, input.owner_domain, JSON.stringify({
          task: input.task,
          owner_domain: input.owner_domain,
          provider_id: input.provider_id,
          model: input.model,
          source_resource_type: input.metering.source_resource_type ?? null,
          source_resource_id: input.metering.source_resource_id ?? null,
          subject_user_id: input.metering.subject_user_id ?? null,
        }), now],
      );
      await client.query(
        `INSERT INTO provider_task_deliveries
           (id,space_id,invocation_id,attempt,control_id,provider_id,model,
            input_fingerprint,usage_source_id,delivery_metadata_json,created_at)
         VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
        [deliveryId, input.space_id, invocationId, controlId, input.provider_id,
          input.model, input.input_fingerprint, usageSourceId, JSON.stringify({
            delivery_kind: "provider_task",
            task: input.task,
            owner_domain: input.owner_domain,
          }), now],
      );
      await client.query(
        `INSERT INTO provider_task_snapshots
           (id,space_id,delivery_id,safe_snapshot_json,status,created_at,updated_at)
         VALUES ($1,$2,$3,$4::jsonb,'draft',$5,$5)`,
        [snapshotId, input.space_id, deliveryId, JSON.stringify({
          ...refs,
          task: input.task,
          owner_domain: input.owner_domain,
          provider_id: input.provider_id,
          model: input.model,
          input_fingerprint: input.input_fingerprint,
        }), now],
      );
      const runId = await input.on_started?.(client, refs);
      if (runId) {
        refs.run_id = runId;
        const runLink = JSON.stringify({ run_id: runId, source_resource_type: "run", source_resource_id: runId });
        await client.query(
          `UPDATE provider_task_controls SET control_json=control_json || $2::jsonb WHERE id=$1`,
          [controlId, runLink],
        );
        await client.query(
          `UPDATE provider_task_deliveries SET delivery_metadata_json=delivery_metadata_json || $2::jsonb WHERE id=$1`,
          [deliveryId, runLink],
        );
        await client.query(
          `UPDATE provider_task_snapshots SET safe_snapshot_json=safe_snapshot_json || $2::jsonb WHERE id=$1`,
          [snapshotId, runLink],
        );
      }
      await client.query("COMMIT");
      return refs;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async completeProviderTaskAttempt(
    refs: ProviderTaskAttemptRefs,
    result: { status: "accepted" | "failed"; error_code?: string | null },
  ): Promise<void> {
    await this.db.query(
      `UPDATE provider_task_snapshots
          SET status=$2,error_code=$3,updated_at=$4,
              safe_snapshot_json=safe_snapshot_json || $5::jsonb
        WHERE id=$1 AND status='draft'`,
      [refs.invocation_snapshot_id, result.status, result.error_code ?? null,
        new Date().toISOString(), JSON.stringify({ status: result.status, error_code: result.error_code ?? null })],
    );
  }

  async resolveProviderApiKey(
    spaceId: string, providerId: string, admission?: ProviderSendAdmission,
  ): Promise<string> {
    if (admission) {
      // One short transaction, no network inside it: the Provider row and its grant held `FOR SHARE`
      // (`lockGrantedProviderInfo`'s order), the caller's judgement of them (the Proxy's: still the target its
      // lease was minted on), then the route it takes on the same transaction (the network profile the grant names,
      // held after them), then the credential selected under those same holds — so an edit of the endpoint, the
      // route or the key either committed before (and is judged) or waits until the key is chosen.
      return withQueryableTransaction(this.pool, async (tx) => {
        await admission.beforeProvider?.(tx);
        const row = await lockGrantedProviderRow(tx, spaceId, providerId);
        if (!row) throw new ProviderCommandNotFoundError(`ModelProvider '${providerId}' not found`);
        if (!admission.holds(mapProviderRowToDto(row))) {
          throw new ProviderSendBindingChangedError(`ModelProvider '${providerId}' no longer resolves to the target this send was admitted for`);
        }
        await admission.route(tx);
        return new PgProviderCommandStore(this.config, tx).resolveProviderApiKey(spaceId, providerId);
      });
    }
    const target = await this.getInvocationTarget(spaceId, providerId);
    const candidate = target.candidates.find((c) => c.api_key);
    if (!candidate?.api_key || candidate.credential_kind === "subscription_oauth") {
      throw new ProviderCommandValidationError(
        `ModelProvider '${providerId}' has no available API key credential`,
      );
    }
    if (candidate.member_id) {
      await this.recordPoolOutcome(candidate.member_id, { kind: "success" });
    }
    return candidate.api_key;
  }

  async resolveCredentialApiKey(spaceId: string, credentialId: string): Promise<string> {
    const result = await this.db.query<{ secret_ref: string }>(
      `SELECT secret_ref
         FROM credentials
        WHERE id = $1 AND space_id = $2 AND credential_type = 'api_key'
        LIMIT 1`,
      [credentialId, spaceId],
    );
    const secretRef = result.rows[0]?.secret_ref;
    if (!secretRef) {
      throw new ProviderCommandNotFoundError(`Credential '${credentialId}' not found`);
    }
    const apiKey = decryptModelProviderApiKeySecretRefV1(secretRef, await this.masterKey());
    if (!apiKey) {
      throw new ProviderCommandValidationError(
        `Credential '${credentialId}' resolved to an empty API key`,
      );
    }
    return apiKey;
  }

  async listConfiguredModels(spaceId: string, providerId: string): Promise<string[]> {
    const row = await this.requireProvider(spaceId, providerId);
    const configured = configuredModelsFromRow(row);
    if (configured.length > 0) return configured;
    return row.default_model ? [row.default_model] : [];
  }

  // -------------------------------------------------------------------------
  // Credential pool management
  // -------------------------------------------------------------------------

  async listPool(spaceId: string, providerId: string): Promise<unknown> {
    const row = await this.requireProvider(spaceId, providerId);
    this.assertPoolSupported(row);
    await this.enrollPrimaryCredential(row);
    const members = await this.poolMembers(spaceId, providerId, false);
    return {
      provider_id: providerId,
      rotation_strategy: rotationStrategyFromRow(row),
      fallback_provider_ids: fallbackProviderIdsFromRow(row),
      members: members.map(mapPoolMember),
    };
  }

  async addPoolCredential(
    spaceId: string,
    userId: string,
    providerId: string,
    input: ProviderPoolCredentialAddInput,
  ): Promise<unknown> {
    const row = await this.requireOwnedProvider(userId, providerId);
    this.assertPoolSupported(row);
    if (!input.api_key.trim()) {
      throw new ProviderCommandValidationError("api_key must not be empty");
    }
    await this.enrollPrimaryCredential(row);

    const secretRef = encryptModelProviderApiKeySecretRefV1(input.api_key, await this.masterKey());
    const now = new Date();
    const credentialId = randomUUID();
    const memberId = randomUUID();
    const name = input.name?.trim() || `${row.name} pool key`;
    let position = input.position;
    if (position === undefined) {
      const result = await this.db.query<{ max: number | null }>(
        `SELECT MAX(position) AS max FROM model_provider_credentials
          WHERE provider_id = $1`,
        [providerId],
      );
      position = (result.rows[0]?.max ?? -1) + 1;
    }

    await this.db.query(
      `INSERT INTO credentials
        (id, space_id, owner_user_id, name, credential_type, secret_ref, scopes_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'api_key', $5, $6::jsonb, $7, $7)`,
      [credentialId, row.space_id, userId, name, secretRef, json([]), now],
    );
    await this.db.query(
      `INSERT INTO model_provider_credentials
        (id, space_id, provider_id, credential_id, position, enabled, healthy,
         request_count, failure_count, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, true, true, 0, 0, $6, $6)`,
      [memberId, row.space_id, providerId, credentialId, position, now],
    );
    // A provider that previously had no key at all gains this one as primary.
    if (!row.credential_id) {
      await this.db.query(
        `UPDATE model_providers SET credential_id = $3, updated_at = $4
          WHERE id = $1 AND space_id = $2`,
        [providerId, row.space_id, credentialId, now],
      );
    }
    const members = await this.poolMembers(spaceId, providerId, false);
    const created = members.find((m) => m.id === memberId);
    if (!created) throw new Error("created pool member was not readable");
    return mapPoolMember(created);
  }

  async removePoolCredential(
    spaceId: string,
    userId: string,
    providerId: string,
    memberId: string,
  ): Promise<void> {
    const row = await this.requireOwnedProvider(userId, providerId);
    this.assertPoolSupported(row);
    const member = await this.db.query<{ credential_id: string }>(
      `DELETE FROM model_provider_credentials
        WHERE id = $1 AND provider_id = $2
        RETURNING credential_id`,
      [memberId, providerId],
    );
    const credentialId = member.rows[0]?.credential_id;
    if (!credentialId) {
      throw new ProviderCommandNotFoundError(`Pool credential '${memberId}' not found`);
    }
    const now = new Date();
    if (row.credential_id === credentialId) {
      // Primary removed: promote the lowest-position remaining member.
      const remaining = await this.poolMembers(spaceId, providerId, false);
      const next = remaining[0]?.credential_id ?? null;
      await this.db.query(
        `UPDATE model_providers SET credential_id = $3, updated_at = $4
          WHERE id = $1 AND space_id = $2`,
        [providerId, row.space_id, next, now],
      );
    }
    // Drop the credential row itself unless any other pool still references it.
    const stillUsed = await this.db.query(
      `SELECT 1 FROM model_provider_credentials WHERE credential_id = $1
        UNION ALL
       SELECT 1 FROM model_providers WHERE credential_id = $1
        LIMIT 1`,
      [credentialId],
    );
    if (stillUsed.rows.length === 0) {
      await this.db.query(`DELETE FROM credentials WHERE id = $1 AND space_id = $2`, [
        credentialId,
        row.space_id,
      ]);
    }
  }

  async updatePoolConfig(
    spaceId: string,
    userId: string,
    providerId: string,
    input: ProviderPoolConfigUpdateInput,
  ): Promise<unknown> {
    const row = await this.requireOwnedProvider(userId, providerId);
    this.assertPoolSupported(row);
    const cfg = configRecord(row);
    if (input.rotation_strategy !== undefined) {
      if (!ROTATION_STRATEGIES.has(input.rotation_strategy)) {
        throw new ProviderCommandValidationError(
          `Invalid rotation_strategy '${input.rotation_strategy}'`,
        );
      }
      cfg.rotation_strategy = input.rotation_strategy;
    }
    if (input.fallback_provider_ids !== undefined) {
      for (const id of input.fallback_provider_ids) {
        if (id === providerId) {
          throw new ProviderCommandValidationError(
            "fallback_provider_ids must not contain the provider itself",
          );
        }
        await this.requireProvider(spaceId, id);
      }
      cfg.fallback_provider_ids = input.fallback_provider_ids;
    }
    await this.db.query(
      `UPDATE model_providers SET config_json = $3::jsonb, updated_at = $4
        WHERE id = $1 AND space_id = $2`,
      [providerId, row.space_id, json(cfg), new Date()],
    );
    return this.listPool(spaceId, providerId);
  }

  // -------------------------------------------------------------------------
  // Per-auxiliary-task provider chains
  // -------------------------------------------------------------------------

  async getTaskChain(spaceId: string, task: string): Promise<ProviderTaskChainEntry[] | null> {
    return readProviderTaskChain(this.db, spaceId, task);
  }

  async listTaskPolicies(spaceId: string): Promise<unknown[]> {
    const result = await this.db.query<{
      task: string;
      chain_json: unknown;
      enabled: boolean;
      updated_at: Date;
    }>(
      `SELECT task, chain_json, enabled, updated_at
         FROM provider_task_policies
        WHERE space_id = $1
        ORDER BY task ASC`,
      [spaceId],
    );
    return result.rows.map((row) => ({
      task: row.task,
      chain: Array.isArray(row.chain_json) ? row.chain_json : [],
      enabled: row.enabled,
      updated_at: row.updated_at.toISOString(),
    }));
  }

  async putTaskPolicy(
    spaceId: string,
    userId: string,
    task: string,
    chain: ProviderTaskChainEntry[],
    enabled = true,
  ): Promise<unknown> {
    if (!(await this.canAdminSpace(userId, spaceId))) {
      throw new ProviderCommandForbiddenError("Requires space owner or admin role");
    }
    for (const entry of chain) {
      const provider = await this.requireProvider(spaceId, entry.provider_id);
      validateTaskProviderCompatibility(task, provider);
    }
    const now = new Date();
    await this.db.query(
      `INSERT INTO provider_task_policies
        (id, space_id, task, chain_json, enabled, created_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $6)
       ON CONFLICT ON CONSTRAINT uq_provider_task_policies_space_task
       DO UPDATE SET chain_json = EXCLUDED.chain_json,
                     enabled = EXCLUDED.enabled,
                     updated_at = EXCLUDED.updated_at`,
      [randomUUID(), spaceId, task, json(chain), enabled, now],
    );
    return {
      task,
      chain: chain.map((e) => ({ provider_id: e.provider_id, model: e.model ?? null })),
      enabled,
      updated_at: now.toISOString(),
    };
  }

  async deleteTaskPolicy(spaceId: string, userId: string, task: string): Promise<void> {
    if (!(await this.canAdminSpace(userId, spaceId))) {
      throw new ProviderCommandForbiddenError("Requires space owner or admin role");
    }
    const result = await this.db.query(
      `DELETE FROM provider_task_policies WHERE space_id = $1 AND task = $2`,
      [spaceId, task],
    );
    if (result.rowCount === 0) {
      throw new ProviderCommandNotFoundError(`Task policy '${task}' not found`);
    }
  }
}

let testOverride: ProviderCommandStore | null = null;
let pgStore: PgProviderCommandStore | null = null;
let pgStoreKey: string | null = null;

export function __setProviderCommandStoreForTests(
  store: ProviderCommandStore | null,
): void {
  testOverride = store;
}

export function resolveProviderCommandStore(config: ServerConfig): ProviderCommandStore {
  if (testOverride) return testOverride;
  if (!config.databaseUrl) {
    throw new Error("Provider command store requires SERVER_DATABASE_URL");
  }
  const key = `${config.databaseUrl}|${config.rainverHome}`;
  if (!pgStore || pgStoreKey !== key) {
    pgStore = new PgProviderCommandStore(config);
    pgStoreKey = key;
  }
  return pgStore;
}

/**
 * The store bound to one caller's transaction: an operation-core command's
 * port. Only the command methods are used through it; runtime credential
 * resolution and task attempts keep the shared pool.
 */
export function providerCommandStoreIn(config: ServerConfig, db: Queryable): ProviderCommandStore {
  if (testOverride) return testOverride;
  return new PgProviderCommandStore(config, db);
}
