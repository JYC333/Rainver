import { randomUUID } from "node:crypto";
import type { Queryable } from "../routeUtils/common.js";
import { managedPlanBoundaries, managedPlanBoundaryKey } from "./managedPlanContinuity.js";
import { normalizeHostCapabilities } from "./capabilities.js";
import { getRuntimeAdapterSpec } from "../runtimeAdapters/specs.js";

/**
 * One installed CLI copy on a Host the viewer manages. `generation` is the
 * copy's lifecycle marker (`host_cli_copy_generations`): `null` while the copy
 * has been reported since registration, a fresh id each time a report brings
 * it back after a report that did not include it.
 */
export interface ManagedCliCopy {
  host_id: string; host_name: string; runtime_key: string; runtime_name: string; installation: string; generation: string | null;
  planEpoch: string | null;
  /** The name of an added account; null for the copy's own login. */
  accountLabel: string | null;
}

/**
 * The Host management gate the subscription quota read uses
 * (`subscriptionUsage.ts`): the owner of a remote Host, or an instance admin
 * for the built-in server Host; revoked Hosts are never managed.
 */
const MANAGED_HOST_SQL = `host.status <> 'revoked'
  AND ((host.kind = 'remote' AND host.owner_user_id = $1) OR (host.kind = 'server' AND $2))`;

type Generation = { runtime_key: string; installation: string; generation: string };
type HostCopiesRow = { id: string; name: string; capabilities_json: unknown; generations: Generation[] | null };
const copyKey = (runtimeKey: string, installation: string) => JSON.stringify([runtimeKey, installation]);
const GENERATIONS_SQL = `(SELECT jsonb_agg(jsonb_build_object('runtime_key', g.runtime_key, 'installation', g.installation, 'generation', g.generation))
  FROM host_cli_copy_generations g WHERE g.host_id = host.id) AS generations`;

/**
 * A copy identifier a link can name: what the link write accepts
 * (`provider.plan_usage.link.*`: trimmed, 1–64 characters) and what
 * `host_cli_copy_generations` stores. Host capabilities accept any string;
 * other identifiers stay usable elsewhere but are never linkable copies here.
 */
const linkableId = (value: string) => value.length > 0 && value.length <= 64 && value.trim() === value;

/**
 * Only the plan-link lifecycle uses this server-owned snapshot. Wire input is
 * normalized before storage, so a daemon cannot supply the saved snapshot.
 * Never carry login, model options or runnable capabilities over a cold hello.
 */
function copyInventory(capabilities: unknown) {
  const source = capabilities && typeof capabilities === "object" && "last_probed_cli_ids" in capabilities
    ? { installations: capabilities.last_probed_cli_ids } : capabilities;
  return normalizeHostCapabilities(source).installations;
}

export function withPreviousCopyIds(next: Record<string, unknown>, previous: unknown) {
  const ids = Object.fromEntries(Object.entries(copyInventory(previous))
    .map(([key, copies]) => [key, copies.map(({ id }) => ({ id }))]));
  return { ...next, last_probed_cli_ids: ids };
}

/** One entry per linkable runtime and installation, shared by snapshots, lists and locked reads. */
function reportedCopies(capabilities: unknown): Array<{ runtime_key: string; installation: string }> {
  const seen = new Set<string>();
  return Object.entries(copyInventory(capabilities))
    .filter(([runtime_key]) => linkableId(runtime_key))
    .flatMap(([runtime_key, copies]) => copies.flatMap(copy => {
      const key = copyKey(runtime_key, copy.id);
      if (!linkableId(copy.id) || seen.has(key)) return [];
      seen.add(key);
      return [{ runtime_key, installation: copy.id }];
    }));
}

function copiesOf(host: HostCopiesRow): ManagedCliCopy[] {
  const boundaries = managedPlanBoundaries(host.capabilities_json);
  const live = normalizeHostCapabilities(host.capabilities_json).installations;
  return reportedCopies(host.capabilities_json).map(({ runtime_key, installation }) => ({
    host_id: host.id, host_name: host.name, runtime_key,
    runtime_name: getRuntimeAdapterSpec(runtime_key)?.display_name ?? runtime_key, installation,
    planEpoch: installation.startsWith("managed:") ? boundaries.get(managedPlanBoundaryKey(runtime_key, installation))?.epoch ?? null : null,
    accountLabel: live[runtime_key]?.find(copy => copy.id === installation)?.native_account?.label ?? null,
    generation: host.generations?.find(g => g.runtime_key === runtime_key && g.installation === installation)?.generation ?? null,
  }));
}

/**
 * Rotates copy generations from one complete Host report to the next. The
 * caller holds the Host row lock and passes the capabilities it is replacing:
 * a copy the previous report lacked gets a fresh generation, a copy the new
 * report lacks loses its row. Copies in both reports, reports without
 * capabilities, liveness and offline transitions change nothing.
 */
export async function rotateCliCopyGenerationsIn(db: Queryable, hostId: string, previous: unknown, next: unknown): Promise<void> {
  const before = new Set(reportedCopies(previous).map(c => copyKey(c.runtime_key, c.installation)));
  const now = reportedCopies(next);
  const after = new Set(now.map(c => copyKey(c.runtime_key, c.installation)));
  const appeared = now.filter(c => !before.has(copyKey(c.runtime_key, c.installation)));
  const gone = [...before].filter(key => !after.has(key)).map(key => JSON.parse(key) as [string, string]);
  if (gone.length) {
    await db.query(`DELETE FROM host_cli_copy_generations g USING jsonb_to_recordset($2::jsonb) AS c(runtime_key text, installation text)
      WHERE g.host_id = $1 AND g.runtime_key = c.runtime_key AND g.installation = c.installation`,
    [hostId, JSON.stringify(gone.map(([runtime_key, installation]) => ({ runtime_key, installation })))]);
  }
  if (appeared.length) {
    await db.query(`INSERT INTO host_cli_copy_generations (host_id, runtime_key, installation, generation, appeared_at)
      SELECT $1, c.runtime_key, c.installation, c.generation, now() FROM jsonb_to_recordset($2::jsonb) AS c(runtime_key text, installation text, generation text)
      ON CONFLICT (host_id, runtime_key, installation) DO UPDATE SET generation = EXCLUDED.generation, appeared_at = EXCLUDED.appeared_at`,
    [hostId, JSON.stringify(appeared.map(c => ({ ...c, generation: randomUUID() })))]);
  }
}

/** Every copy the Host currently reports, on every Host this person manages. */
export async function readManagedCliCopies(db: Queryable, userId: string, instanceAdmin: boolean): Promise<ManagedCliCopy[]> {
  const hosts = await db.query<HostCopiesRow>(
    `SELECT host.id, host.name, host.capabilities_json, ${GENERATIONS_SQL} FROM hosts host WHERE ${MANAGED_HOST_SQL} ORDER BY host.name, host.id`,
    [userId, instanceAdmin]);
  const order = (copy: ManagedCliCopy) => [copy.host_name, copy.host_id, copy.runtime_key, copy.installation];
  return hosts.rows.flatMap(copiesOf).sort((a, b) => {
    const left = order(a), right = order(b);
    const index = left.findIndex((value, i) => value !== right[i]);
    return index < 0 ? 0 : left[index]!.localeCompare(right[index]!);
  });
}

/**
 * The managed Host, share-locked for the caller's transaction (so a report
 * rotating its generations waits or has committed), and the copy as it is
 * currently reported, or `null` when absent. `null` when the person does not manage the Host.
 */
export async function lockManagedCliCopyIn(db: Queryable, userId: string, instanceAdmin: boolean, hostId: string, runtimeKey: string, installation: string): Promise<{ copy: ManagedCliCopy | null } | null> {
  const host = (await db.query<{ id: string }>(
    `SELECT host.id FROM hosts host WHERE host.id = $3 AND ${MANAGED_HOST_SQL} FOR SHARE`, [userId, instanceAdmin, hostId])).rows[0];
  if (!host) return null;
  const row = (await db.query<HostCopiesRow>(`SELECT host.id, host.name, host.capabilities_json, ${GENERATIONS_SQL} FROM hosts host WHERE host.id = $1`, [hostId])).rows[0]!;
  return { copy: copiesOf(row).find(copy => copy.runtime_key === runtimeKey && copy.installation === installation) ?? null };
}
