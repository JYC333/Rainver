import { HttpError, type Queryable } from "../routeUtils/common.js";

/**
 * A route row judged under {@link withProviderRouteHold} changed before the phased hold took it: the judgement read a
 * state that no longer stands, and the caller's transaction must not commit on it. A 409 like any other refusal to a
 * request; a caller that can judge again from scratch rolls its transaction back and does so in a new one (a launch's
 * bind, `bindAttemptLaunchAfterResumeCheck`).
 */
export class ProviderRouteChangedError extends HttpError {
  constructor() {
    super(409, "A model Provider's grant or network route changed while it was being judged; try again.");
    this.name = "ProviderRouteChangedError";
  }
}

/**
 * One transaction's Provider route holds, taken together in the global phased order instead of route by route.
 *
 * A caller that commits on a judgement of several ModelProviders' routes — the personal Assistant's model-channel
 * release (the receiving launch's Provider and every upstream reading Run's, in every Space the read drew on) and its
 * continuations — cannot hold them Provider by Provider (each row, its grant, its profile): the formal NetworkProfile
 * delete takes every Provider naming the profile, then its reference key, then every grant naming it, then the
 * profile, so a release holding one Provider's grant while it waits for another Provider's row would wait on a delete
 * waiting for that grant. Inside {@link withProviderRouteHold} the locked route reads (`loadRunProvider`,
 * `providerNetworkBinding` with `lock`) take no lock: each records the row versions it judged by (the Provider, its
 * grant in the Space, the profile the binding names) before it reads them, and the scope ends with one phased hold —
 * every Provider row, then every grant, then every network profile, `FOR SHARE`, each phase in id order across all
 * Spaces — the order the delete, the formal Provider writers (Provider row, profile keys, grants) and a send gate
 * (one Provider: its row, grant, profile) take. A version that changed since it was judged refuses the commit (409,
 * {@link ProviderRouteChangedError}); under REPEATABLE READ the hold itself already fails with 40001 on a row changed
 * since the snapshot. The final grants and the actual network profiles stay held to the caller's commit.
 */
class ProviderRouteHold {
  private readonly routes = new Map<string, { spaceId: string; providerId: string }>();
  private readonly profiles = new Set<string>();
  /** The version each held row had when first judged (`-`: absent), by `provider:` / `grant:` / `profile:` key. */
  private readonly seen = new Map<string, string>();

  /** Records the Provider row and its grant in `spaceId` as they are before the caller reads them. */
  async route(db: Queryable, spaceId: string, providerId: string): Promise<void> {
    const key = `${spaceId}|${providerId}`;
    if (this.routes.has(key)) return;
    this.routes.set(key, { spaceId, providerId });
    const { rows: [row] } = await db.query<{ provider: string | null; grant: string | null }>(
      `SELECT (SELECT xmin::text FROM model_providers WHERE id=$2) AS provider,
              (SELECT id || '@' || xmin::text FROM model_provider_space_grants WHERE space_id=$1 AND provider_id=$2) AS "grant"`,
      [spaceId, providerId]);
    this.note(`provider:${providerId}`, row?.provider);
    this.note(`grant:${key}`, row?.grant);
  }

  /** Records a network profile a judged binding names, as it is before the caller reads it. */
  async profile(db: Queryable, profileId: string): Promise<void> {
    if (this.profiles.has(profileId)) return;
    this.profiles.add(profileId);
    const { rows: [row] } = await db.query<{ version: string }>("SELECT xmin::text AS version FROM network_profiles WHERE id=$1", [profileId]);
    this.note(`profile:${profileId}`, row?.version);
  }

  /** The phased hold: Provider rows, then grants, then profiles, each `FOR SHARE` in id order; then the versions compared. */
  async hold(db: Queryable): Promise<void> {
    if (!this.routes.size) return;
    const routes = [...this.routes.values()];
    const now = new Map<string, string>();
    for (const row of (await db.query<{ id: string; version: string }>(
      "SELECT id, xmin::text AS version FROM model_providers WHERE id=ANY($1::varchar[]) ORDER BY id FOR SHARE",
      [[...new Set(routes.map(route => route.providerId))]])).rows) now.set(`provider:${row.id}`, row.version);
    for (const row of (await db.query<{ space_id: string; provider_id: string; version: string }>(
      `SELECT g.space_id, g.provider_id, g.id || '@' || g.xmin::text AS version
         FROM model_provider_space_grants g
         JOIN unnest($1::varchar[], $2::varchar[]) AS wanted(space_id, provider_id)
           ON g.space_id=wanted.space_id AND g.provider_id=wanted.provider_id
        ORDER BY g.id FOR SHARE OF g`,
      [routes.map(route => route.spaceId), routes.map(route => route.providerId)])).rows) {
      now.set(`grant:${row.space_id}|${row.provider_id}`, row.version);
    }
    if (this.profiles.size) {
      for (const row of (await db.query<{ id: string; version: string }>(
        "SELECT id, xmin::text AS version FROM network_profiles WHERE id=ANY($1::varchar[]) ORDER BY id FOR SHARE",
        [[...this.profiles]])).rows) now.set(`profile:${row.id}`, row.version);
    }
    for (const [key, version] of this.seen) {
      if ((now.get(key) ?? "-") !== version) throw new ProviderRouteChangedError();
    }
  }

  private note(key: string, version: string | null | undefined) {
    if (!this.seen.has(key)) this.seen.set(key, version ?? "-");
  }
}

const holds = new WeakMap<object, ProviderRouteHold>();

/** The phased hold `db`'s locked route reads defer to (`withProviderRouteHold`), if one is open. */
export function providerRouteHoldOf(db: Queryable): ProviderRouteHold | null {
  return holds.get(db) ?? null;
}

/**
 * Runs `judge` with `db`'s locked Provider route reads deferred to one phased hold taken when it returns
 * ({@link ProviderRouteHold}). Inside an open hold of the same transaction it joins that one, which holds its routes too.
 */
export async function withProviderRouteHold<T>(db: Queryable, judge: () => Promise<T>): Promise<T> {
  if (holds.has(db)) return judge();
  const hold = new ProviderRouteHold();
  holds.set(db, hold);
  try {
    const result = await judge();
    await hold.hold(db);
    return result;
  } finally {
    holds.delete(db);
  }
}
