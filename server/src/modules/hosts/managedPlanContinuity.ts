import { randomUUID } from "node:crypto";
import { accountInstallation, baseInstallation, installationAccountId, type RuntimeInstallation } from "@rainver/protocol";
import { accountsScopeHash } from "../sessions/observedSessionOptions.js";
import type { Queryable } from "../routeUtils/common.js";
import { normalizeHostCapabilities } from "./capabilities.js";

/**
 * Managed versions share a HOME. Keep a separate boundary for plan links:
 * the per-installation generation still rotates for every binary replacement.
 * This server-only map contains no plan or credential and covers only live
 * managed runtimes. An existing installation starts with a legacy null epoch.
 */
type Boundary = { epoch: string | null; accounts: string; loggedIn: boolean | null };

export function managedPlanBoundaries(raw: unknown): Map<string, Boundary> {
  if (!raw || typeof raw !== "object" || !("managed_plan_boundaries" in raw)) return new Map();
  return new Map(Object.entries((raw.managed_plan_boundaries ?? {}) as Record<string, Boundary>));
}

/** Each login of the one managed copy has its own boundary: the runtime key, or `<runtime>~<account>` for an added account. */
export const managedPlanBoundaryKey = (runtimeKey: string, installation: string) => accountInstallation(runtimeKey, installationAccountId(installation));

/** The one managed copy with its added accounts; none while several versions, or a pending one, are reported. */
function singleManaged(copies: RuntimeInstallation[]): RuntimeInstallation[] {
  const managed = copies.filter(copy => copy.id.startsWith("managed:"));
  const versions = new Set(managed.map(copy => baseInstallation(copy.id)));
  return versions.size === 1 && !versions.has("managed:pending") ? managed : [];
}

function snapshot(copy: RuntimeInstallation, epoch: string | null): Boundary {
  return { epoch, accounts: accountsScopeHash(copy.accounts), loggedIn: copy.logged_in };
}

/** Called under the Host row lock. Never take a continuity marker from the wire. */
export function withManagedPlanBoundaries(next: Record<string, unknown>, previous: unknown, unprobed: boolean) {
  const old = managedPlanBoundaries(previous);
  const before = old.size ? [] : Object.entries(normalizeHostCapabilities(previous).installations);
  const boundaries = new Map<string, Boundary>();
  // Cold hellos carry no auth facts. Preserve the last comparison baseline,
  // including on the first restart after updating the server.
  for (const [runtime, copies] of before) {
    for (const copy of singleManaged(copies)) old.set(managedPlanBoundaryKey(runtime, copy.id), snapshot(copy, null));
  }
  if (!unprobed) {
    for (const [runtime, copies] of Object.entries(normalizeHostCapabilities(next).installations)) {
      for (const copy of singleManaged(copies)) {
        const key = managedPlanBoundaryKey(runtime, copy.id);
        const prior = old.get(key);
        const current = snapshot(copy, prior?.epoch ?? null);
        // A login that could not be read is no change of login: the last known state stays the baseline.
        current.loggedIn ??= prior?.loggedIn ?? null;
        if (!prior || prior.accounts !== current.accounts || (prior.loggedIn !== null && prior.loggedIn !== current.loggedIn)) {
          current.epoch = randomUUID();
        }
        boundaries.set(key, current);
      }
    }
  }
  const { managed_plan_boundaries: _ignored, ...clean } = next;
  const retained = unprobed ? old : boundaries;
  return retained.size ? { ...clean, managed_plan_boundaries: Object.fromEntries(retained) } : clean;
}

type PlanOrigin = { host_id: string; runtime_key: string; installation: string; linked_at: string };

/**
 * Fold successful managed package commands since each link in one batch.
 * Runtime change history alone also includes updates to PATH executables.
 * Only managed commands carry both the frozen prior version and the actual
 * resulting installation. Removal, fresh install and broken chains stop here.
 */
export async function managedPlanSuccessors(db: Queryable, origins: PlanOrigin[]): Promise<Map<PlanOrigin, string | null>> {
  const result = new Map<PlanOrigin, string | null>();
  if (!origins.length) return result;
  const rows = await db.query<{ idx: number; prior: string | null; target: string | null; in_flight: boolean }>(
    `SELECT o.idx, c.created_at <= o.linked_at AS in_flight, c.frozen_json->>'before_version' AS prior,
            CASE WHEN c.status = 'succeeded' AND c.kind <> 'runtime_uninstall' THEN c.result_json->>'installation' END AS target
       FROM jsonb_to_recordset($1::jsonb) AS o(idx int, host_id text, runtime_key text, linked_at timestamptz)
       JOIN host_command_intents c ON c.host_id = o.host_id AND c.frozen_json->>'runtime_key' = o.runtime_key
      WHERE c.status IN ('succeeded', 'needs_attention') AND c.updated_at > o.linked_at
        AND (c.kind IN ('runtime_install','runtime_uninstall')
          OR (c.kind = 'runtime_rollback' AND c.frozen_json->>'variant' = 'tool'))
      ORDER BY o.idx, c.created_at, c.id`,
    [JSON.stringify(origins.map(({ host_id, runtime_key, linked_at }, idx) => ({ idx, host_id, runtime_key, linked_at })))]);
  for (const { idx, prior, target: replaced, in_flight } of rows.rows) {
    const origin = origins[idx]!;
    // A package command replaces the copy's program; an account of it follows with its own login.
    const target = replaced && accountInstallation(replaced, installationAccountId(origin.installation));
    // The new copy may be visible before its command settles. A person
    // linking that new copy in the meantime has already chosen its source.
    if (in_flight && !result.has(origin) && target === origin.installation && replaced !== `managed:${prior}`) continue;
    if (result.get(origin) === null) continue;
    const from = result.get(origin) ?? origin.installation;
    if (!prior || baseInstallation(from) !== `managed:${prior}` || !target?.startsWith("managed:") || target === from || replaced === "managed:pending") {
      result.set(origin, null);
    } else {
      result.set(origin, target);
    }
  }
  return result;
}
