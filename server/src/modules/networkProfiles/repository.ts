import { randomUUID } from "node:crypto";
import { getDbPool } from "../../db/pool.js";
import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { providerRouteHoldOf } from "../providers/routeHold.js";
import type { ServerConfig } from "../../config.js";
import {
  networkProfileDigest,
  networkProfileRoute,
  validateNetworkProfileInput,
  type NetworkProfileMode,
  type NetworkRoute,
  type ResolvedNetworkProfile,
} from "./transport.js";

export interface NetworkProfileCreateInput {
  name: string;
  mode?: NetworkProfileMode;
  proxy_url?: string | null;
  no_proxy?: string | null;
  enabled?: boolean;
}

export interface NetworkProfileUpdateInput {
  name?: string;
  mode?: NetworkProfileMode;
  proxy_url?: string | null;
  no_proxy?: string | null;
  enabled?: boolean;
}

interface NetworkProfileRow {
  id: string;
  space_id: string;
  name: string;
  mode: NetworkProfileMode;
  proxy_url: string | null;
  no_proxy: string | null;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

export class NetworkProfileError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = "NetworkProfileError";
  }
}

/** A refused profile is the person's input error (400), with the validator's message. */
function validated(input: Parameters<typeof validateNetworkProfileInput>[0]): ReturnType<typeof validateNetworkProfileInput> {
  try {
    return validateNetworkProfileInput(input);
  } catch (error) {
    throw new NetworkProfileError(400, error instanceof Error ? error.message : "Invalid network profile");
  }
}

class NetworkProfileRepository {
  private pool: Queryable;

  constructor(config: ServerConfig | null, db?: Queryable) {
    if (db) {
      this.pool = db;
      return;
    }
    if (!config?.databaseUrl) {
      throw new Error("Network profiles require SERVER_DATABASE_URL");
    }
    this.pool = getDbPool(config.databaseUrl);
  }

  async list(spaceId: string): Promise<Record<string, unknown>[]> {
    const result = await this.pool.query<NetworkProfileRow>(
      `SELECT id, space_id, name, mode, proxy_url, no_proxy, enabled, created_at, updated_at
         FROM network_profiles
        WHERE space_id = $1
        ORDER BY created_at DESC`,
      [spaceId],
    );
    return result.rows.map(mapNetworkProfileRow);
  }

  async get(spaceId: string, id: string): Promise<Record<string, unknown> | null> {
    const row = await this.getRow(spaceId, id, false);
    return row ? mapNetworkProfileRow(row) : null;
  }

  async create(spaceId: string, input: NetworkProfileCreateInput): Promise<Record<string, unknown>> {
    const name = input.name.trim();
    if (!name) throw new NetworkProfileError(400, "name must not be empty");
    const normalized = validated({
      mode: input.mode ?? "http_proxy",
      proxy_url: input.proxy_url,
      no_proxy: input.no_proxy,
    });
    const id = randomUUID();
    const now = new Date();
    const result = await this.pool.query<NetworkProfileRow>(
      `INSERT INTO network_profiles
        (id, space_id, name, mode, proxy_url, no_proxy, enabled, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
       RETURNING id, space_id, name, mode, proxy_url, no_proxy, enabled, created_at, updated_at`,
      [
        id,
        spaceId,
        name,
        normalized.mode,
        normalized.proxy_url,
        normalized.no_proxy,
        input.enabled ?? true,
        now,
      ],
    );
    return mapNetworkProfileRow(result.rows[0]);
  }

  async update(
    spaceId: string,
    id: string,
    input: NetworkProfileUpdateInput,
  ): Promise<Record<string, unknown>> {
    const current = await this.getRow(spaceId, id, true);
    const name = input.name === undefined ? current.name : input.name.trim();
    if (!name) throw new NetworkProfileError(400, "name must not be empty");
    const normalized = validated({
      mode: input.mode ?? current.mode,
      proxy_url: input.proxy_url === undefined ? current.proxy_url : input.proxy_url,
      no_proxy: input.no_proxy === undefined ? current.no_proxy : input.no_proxy,
    });
    const result = await this.pool.query<NetworkProfileRow>(
      `UPDATE network_profiles
          SET name = $3,
              mode = $4,
              proxy_url = $5,
              no_proxy = $6,
              enabled = $7,
              updated_at = $8
        WHERE id = $1 AND space_id = $2
        RETURNING id, space_id, name, mode, proxy_url, no_proxy, enabled, created_at, updated_at`,
      [
        id,
        spaceId,
        name,
        normalized.mode,
        normalized.proxy_url,
        normalized.no_proxy,
        input.enabled ?? current.enabled,
        new Date(),
      ],
    );
    return mapNetworkProfileRow(result.rows[0]);
  }

  /**
   * The formal delete. Its `ON DELETE SET NULL` foreign keys update every Provider and grant naming
   * the profile; a send gate holds the Provider, then its grant, then the profile `FOR SHARE`
   * (`lockGrantedProviderInfo`, `lockResolvedNetworkProfile`), and a formal Provider writer
   * (`provider.update` / `provider.grant.set`) holds the Provider, then the reference keys of the
   * profiles it attaches or replaces (`holdNetworkProfileReferences`), then its grants. The delete takes
   * the same order: the Providers naming the profile (`FOR NO KEY UPDATE`, by id), then the profile's
   * reference key exclusively, then the grants (by id), then the profile — so none of them waits on
   * another in a cycle. Holding the key before the grant scan means no writer attaches the profile to
   * another grant between that scan and the delete (`lockNetworkProfileAttach`). A Provider row that
   * came to name the profile after the first scan (a create committed before the key was taken) would
   * be locked out of order, so the delete is refused as a conflict instead, to be retried.
   */
  async delete(spaceId: string, id: string): Promise<void> {
    const result = await withQueryableTransaction(this.pool, async (tx) => {
      const providersNaming = async (lock: boolean) => (await tx.query<{ id: string }>(
        `SELECT id FROM model_providers WHERE network_profile_id = $1 ORDER BY id${lock ? " FOR NO KEY UPDATE" : ""}`, [id])).rows.map(row => row.id);
      const locked = await providersNaming(true);
      // A reference attached after the grant scan would be nulled by the FK without having been locked in
      // order: attaching writers hold the same key shared (`lockNetworkProfileAttach`) until they commit.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [networkProfileReferenceKey(id)]);
      if ((await providersNaming(false)).some(provider => !locked.includes(provider))) {
        throw new NetworkProfileError(409, `NetworkProfile '${id}' was attached to a Provider while it was being deleted; try again`);
      }
      await tx.query(`SELECT id FROM model_provider_space_grants WHERE network_profile_id = $1 ORDER BY id FOR NO KEY UPDATE`, [id]);
      return tx.query(`DELETE FROM network_profiles WHERE id = $1 AND space_id = $2`, [id, spaceId]);
    });
    if (result.rowCount === 0) {
      throw new NetworkProfileError(404, `NetworkProfile '${id}' not found`);
    }
  }

  async resolve(spaceId: string, id: string | null | undefined): Promise<ResolvedNetworkProfile | null> {
    if (!id) return null;
    return this.getRow(spaceId, id, false);
  }

  private async getRow(
    spaceId: string,
    id: string,
    required: true,
  ): Promise<NetworkProfileRow>;
  private async getRow(
    spaceId: string,
    id: string,
    required: false,
  ): Promise<NetworkProfileRow | null>;
  private async getRow(
    spaceId: string,
    id: string,
    required: boolean,
  ): Promise<NetworkProfileRow | null> {
    const result = await this.pool.query<NetworkProfileRow>(
      `SELECT id, space_id, name, mode, proxy_url, no_proxy, enabled, created_at, updated_at
         FROM network_profiles
        WHERE space_id = $1 AND id = $2
        LIMIT 1`,
      [spaceId, id],
    );
    const row = result.rows[0] ?? null;
    if (!row && required) {
      throw new NetworkProfileError(404, `NetworkProfile '${id}' not found`);
    }
    return row;
  }
}

/**
 * The profile `resolve(spaceId, id)` gives now, with its row held `FOR SHARE` to the caller's
 * commit: a same-id update or delete either commits first (and is seen) or waits for the caller.
 */
export async function lockResolvedNetworkProfile(
  db: Queryable, spaceId: string, id: string | null | undefined,
): Promise<ResolvedNetworkProfile | null> {
  if (!id) return null;
  return (await db.query<ResolvedNetworkProfile>(
    `SELECT id, space_id, name, mode, proxy_url, no_proxy, enabled
       FROM network_profiles
      WHERE space_id = $1 AND id = $2
      FOR SHARE`,
    [spaceId, id],
  )).rows[0] ?? null;
}

/** Effective profile ID in queries with aliases p (Provider), g (grant), and $1 as the target Space. */
export const providerNetworkProfileSql = `COALESCE(g.network_profile_id, CASE WHEN EXISTS (
              SELECT 1 FROM network_profiles home WHERE home.id = p.network_profile_id AND home.space_id = $1)
            THEN p.network_profile_id END)`;

/**
 * The network binding a Provider's sends in `spaceId` take now: the profile its grant there names, else the
 * Provider's own profile only while that profile belongs to `spaceId` — NetworkProfiles are Space-scoped, and every
 * other send path resolves the profile inside the sending Space (`resolve(spaceId, id)`), so a grant to another Space
 * without a profile of its own (the formal grant's default) goes direct there, never through the home Space's proxy —
 * that profile's digest (`networkProfileDigest`, null without one), the route the transport takes to `url` under it
 * (`networkProfileRoute`) and the profile values themselves (what `fetchWithNetworkProfile` sends by). A named profile
 * that cannot be read in `spaceId` cannot vouch for a direct route. With `lock`, the profile row is held `FOR SHARE`
 * (after the caller's Provider and grant locks: the send gates' order). The one reading the send gates, a launch's
 * lease and the Provider proxy compare.
 */
export async function providerNetworkBinding(
  db: Queryable, spaceId: string, providerId: string, url: string, options: { lock?: boolean } = {},
): Promise<{ profileId: string | null; digest: string | null; route: NetworkRoute; profile: ResolvedNetworkProfile | null }> {
  // Inside a phased Provider route hold the rows judged are recorded first and held with the rest (`withProviderRouteHold`).
  const deferred = options.lock ? providerRouteHoldOf(db) : null;
  if (deferred) await deferred.route(db, spaceId, providerId);
  const named = (await db.query<{ network_profile_id: string | null }>(
    `SELECT ${providerNetworkProfileSql} AS network_profile_id
       FROM model_providers p
       LEFT JOIN model_provider_space_grants g ON g.provider_id = p.id AND g.space_id = $1
      WHERE p.id = $2`,
    [spaceId, providerId],
  )).rows[0]?.network_profile_id ?? null;
  if (!named) return { profileId: null, digest: null, route: "direct", profile: null };
  if (deferred) await deferred.profile(db, named);
  const profile = (await db.query<ResolvedNetworkProfile>(
    `SELECT id, space_id, name, mode, proxy_url, no_proxy, enabled FROM network_profiles WHERE id = $1 AND space_id = $2${options.lock && !deferred ? " FOR SHARE" : ""}`,
    [named, spaceId],
  )).rows[0];
  return profile
    ? { profileId: named, digest: networkProfileDigest(profile), route: networkProfileRoute(profile, url), profile }
    : { profileId: named, digest: null, route: "proxy", profile: null };
}

/** The route of {@link providerNetworkBinding}. */
export async function providerNetworkRoute(
  db: Queryable, spaceId: string, providerId: string, url: string, options: { lock?: boolean } = {},
): Promise<NetworkRoute> {
  return (await providerNetworkBinding(db, spaceId, providerId, url, options)).route;
}

let repository: NetworkProfileRepository | null = null;
let repositoryKey: string | null = null;

/** The repository bound to a caller's transaction (an operation command's port). */
export function networkProfileRepositoryIn(db: Queryable): NetworkProfileRepository {
  return new NetworkProfileRepository(null, db);
}

export function resolveNetworkProfileRepository(config: ServerConfig): NetworkProfileRepository {
  const key = config.databaseUrl ?? "";
  if (!repository || repositoryKey !== key) {
    repository = new NetworkProfileRepository(config);
    repositoryKey = key;
  }
  return repository;
}

function mapNetworkProfileRow(row: NetworkProfileRow): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    name: row.name,
    mode: row.mode,
    proxy_url: row.proxy_url,
    no_proxy: row.no_proxy,
    enabled: Boolean(row.enabled),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

const networkProfileReferenceKey = (id: string) => `network-profile-ref:${id}`;

/**
 * The attach half of the profile delete's serialization, in the caller's write transaction before it
 * names `profileId` on a Provider or grant: the profile's reference key held shared to the caller's
 * commit, then the profile read again. A delete holding the key exclusively (before it scans the grants
 * naming the profile) either commits first — and the profile is gone here — or waits for the attach to
 * commit and then finds, locks and nulls the new reference in its own order (its Providers before the
 * key, its grants after it). Sends never take the key.
 */
export async function lockNetworkProfileAttach(db: Queryable, spaceId: string, profileId: string): Promise<boolean> {
  await holdNetworkProfileReferences(db, [profileId]);
  return (await db.query(`SELECT 1 FROM network_profiles WHERE id = $1 AND space_id = $2`, [profileId, spaceId])).rows.length > 0;
}

/**
 * The reference keys of these profiles held shared to the caller's commit, in id order. A formal
 * Provider writer takes them right after its Provider row and before any grant (`provider.update` /
 * `provider.grant.set` admission): the profiles it may attach and those its Provider and grant name
 * now, so a profile delete — which takes its Providers, then the key — waits for it or is waited on, in
 * one order.
 */
export async function holdNetworkProfileReferences(db: Queryable, profileIds: Iterable<string | null | undefined>): Promise<void> {
  for (const profileId of [...new Set([...profileIds].filter((value): value is string => !!value))].sort()) {
    await db.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [networkProfileReferenceKey(profileId)]);
  }
}
