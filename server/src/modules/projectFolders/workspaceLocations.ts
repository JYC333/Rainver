import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { HttpError, requiredDateIso } from "../routeUtils/common.js";
import { isStale } from "../hosts/liveness.js";
import type { AmbientSessionCount, HostExecutionTarget, HostExecutionTargetRuntime } from "@rainver/protocol";
import { isGitRepo, runLocationGit } from "@rainver/folder-read";
import { listedNativeModels, normalizeHostCapabilities } from "../hosts/capabilities.js";
import { getLocalCliRuntimeAdapterSpec, listRuntimeAdapterSpecs } from "../runtimeAdapters/index.js";

/**
 * One physical checkout of a logical `project_folders` row. See
 * `server/src/db/schema/workspaceLocations.ts` for the persisted runtime
 * readiness fact reported by the owning execution host.
 */
export interface WorkspaceLocationRow {
  id: string;
  space_id: string;
  project_folder_id: string;
  execution_host_id: string;
  execution_host_kind: string;
  display_path: string | null;
  root_path: string | null;
  branch: string | null;
  git_head: string | null;
  dirty: boolean | null;
  execution_ready: boolean;
  status: string;
  last_seen_at: string | null;
  created_at: unknown;
  updated_at: unknown;
}

export interface WorkspaceLocationOut {
  id: string;
  project_folder_id: string;
  execution_host_id: string;
  execution_host_kind: string;
  display_path: string | null;
  root_path: string | null;
  branch: string | null;
  git_head: string | null;
  dirty: boolean | null;
  status: string;
  execution_ready: boolean;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
  host_name: string | null;
  host_online: boolean;
  host_owner_is_me: boolean;
}

export interface ActiveLocationWithHost extends WorkspaceLocationRow {
  host_name: string;
  host_owner_user_id: string | null;
  host_status: string;
  last_heartbeat_at: string | null;
  host_online: boolean;
}

/**
 * The host daemon's workspace-list contract. A daemon lists logical workspace
 * registrations. Execution is a Location row. The wire keeps the daemon's
 * field names; Folder identity is joined here. Do not put Location vocabulary
 * on the daemon wire.
 */
interface HostWorkspaceOut {
  id: string;
  project_id: string;
  name: string;
  display_path: string | null;
  host_kind: string;
  root_path: string | null;
  created_at: string;
}

const COLUMNS = `id, space_id, project_folder_id, execution_host_id, execution_host_kind,
  display_path, root_path, branch, git_head, dirty, execution_ready, status, last_seen_at,
  created_at, updated_at`;

/** How far `last_seen_at` of a Location that is reported unchanged may lag behind. */
const SEEN_AGAIN_AFTER = "5 minutes";

export class PgWorkspaceLocationRepository {
  constructor(private readonly db: Queryable) {}

  /**
   * Creates a Location for a Folder that already exists. The first Location
   * is the Folder's sole active execution checkout. Further checkouts are
   * recorded as stale candidates until an explicit migration promotes one.
   */
  async create(input: {
    spaceId: string;
    projectFolderId: string;
    executionHostId: string;
    executionHostKind: "server" | "remote";
    rootPath?: string | null;
    displayPath?: string | null;
    status?: "active" | "archived" | "stale";
  }): Promise<WorkspaceLocationRow> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const existing = await this.db.query<{ active_count: string }>(
      `SELECT count(*) FILTER (WHERE status = 'active')::text AS active_count
         FROM workspace_locations WHERE project_folder_id = $1`,
      [input.projectFolderId],
    );
    const status = input.status ?? (Number(existing.rows[0]?.active_count ?? "0") === 0 ? "active" : "stale");
    if (status === "active" && Number(existing.rows[0]?.active_count ?? "0") > 0) {
      throw new HttpError(409, "Project Folder already has an active Workspace Location; migrate it explicitly first");
    }
    const row = await this.db.query<WorkspaceLocationRow>(
      `INSERT INTO workspace_locations (
         id, space_id, project_folder_id, execution_host_id, execution_host_kind,
         root_path, display_path, execution_ready, status, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8, $9, $9)
       RETURNING ${COLUMNS}`,
      [id, input.spaceId, input.projectFolderId, input.executionHostId, input.executionHostKind, input.rootPath ?? null, input.displayPath ?? null, status, now],
    );
    return row.rows[0]!;
  }

  async listForFolder(identity: SpaceUserIdentity, folderId: string): Promise<WorkspaceLocationOut[]> {
    const result = await this.db.query<WorkspaceLocationRow & { host_status: string; last_heartbeat_at: string | null; host_name: string; host_owner_user_id: string | null }>(
      `SELECT wl.*, h.status AS host_status, h.last_heartbeat_at, h.name AS host_name, h.owner_user_id AS host_owner_user_id
         FROM workspace_locations wl
         JOIN hosts h ON h.id = wl.execution_host_id
        WHERE wl.project_folder_id = $1 AND wl.space_id = $2
        ORDER BY CASE wl.status WHEN 'active' THEN 0 WHEN 'stale' THEN 1 ELSE 2 END,
                 wl.created_at ASC`,
      [folderId, identity.spaceId],
    );
    return result.rows.map((row) => locationToOut(row, identity.userId));
  }

  /** Selector read model: only the caller's live remote hosts and this Project's registered Locations. */
  async listHostExecutionTargets(
    spaceId: string,
    projectId: string | null,
    userId: string,
  ): Promise<HostExecutionTarget[]> {
    const result = await this.db.query<{
      host_id: string;
      host_name: string;
      host_kind: "server" | "remote";
      host_status: string;
      last_heartbeat_at: string | null;
      capabilities_json: unknown;
      location_id: string | null;
      project_folder_id: string | null;
      folder_name: string | null;
      display_path: string | null;
      execution_ready: boolean | null;
    }>(
      `SELECT host.id AS host_id, host.name AS host_name, host.kind AS host_kind,
              host.status AS host_status,
              host.last_heartbeat_at, host.capabilities_json,
              location.id AS location_id, location.project_folder_id,
              folder.name AS folder_name, location.display_path,
              location.execution_ready
         FROM hosts host
         LEFT JOIN workspace_locations location
           ON location.execution_host_id = host.id
          AND location.status = 'active'
          AND $3::varchar IS NOT NULL
         LEFT JOIN project_folders folder
           ON folder.id = location.project_folder_id
          AND folder.status = 'active'
          AND folder.space_id = $2
          AND folder.project_id = $3
        WHERE (host.owner_user_id = $1 OR host.kind = 'server')
          AND host.status <> 'revoked'
        ORDER BY (host.kind = 'server') DESC, host.name ASC, folder.name ASC NULLS LAST, location.created_at ASC NULLS LAST`,
      [userId, spaceId, projectId],
    );
    const grouped = new Map<string, HostExecutionTarget & { capabilities_json: unknown }>();
    for (const row of result.rows) {
      let target = grouped.get(row.host_id);
      if (!target) {
        const created = {
          host_id: row.host_id,
          host_name: row.host_kind === "server" ? "Server Runtime" : row.host_name,
          host_kind: row.host_kind === "server" ? "server" as const : "remote" as const,
          host_online: row.host_status === "online" && !isStale(row.last_heartbeat_at),
          locations: [],
          runtimes: [],
          managed_workspace_available: true,
          capabilities_json: row.capabilities_json,
        };
        grouped.set(row.host_id, created);
        target = created;
      }
      if (row.location_id && row.project_folder_id && row.folder_name && row.execution_ready !== null) {
        target.locations.push({
          id: row.location_id,
          project_folder_id: row.project_folder_id,
          folder_name: row.folder_name,
          display_path: row.display_path,
          execution_ready: row.execution_ready,
        });
      }
    }
    const adapters = listRuntimeAdapterSpecs()
      .map((spec) => getLocalCliRuntimeAdapterSpec(spec.runtime_key))
      .filter((spec): spec is NonNullable<typeof spec> => Boolean(spec))
      .filter((spec) => spec.implementation_status === "implemented" && spec.invocation.protocol === "acp");
    for (const target of grouped.values()) {
      const capabilities = normalizeHostCapabilities(target.capabilities_json);
      target.runtimes = adapters.flatMap<HostExecutionTargetRuntime>((spec) => {
        const installations = capabilities.installations[spec.runtime_key];
        if (!installations?.length) return [];
        return [{
          runtime_key: spec.runtime_key,
          display_name: spec.display_name,
          installations: installations.map(({ id, version, logged_in, runtime_version, login_unshareable, native_account, options }) => ({
            id, version, logged_in,
            ...(runtime_version ? { runtime_version } : {}),
            ...(login_unshareable ? { login_unshareable } : {}),
            ...(native_account ? { native_account } : {}),
            native_model_count: options ? listedNativeModels(options).length : null,
          })),
        }];
      }).sort((a, b) => a.display_name.localeCompare(b.display_name) || a.runtime_key.localeCompare(b.runtime_key));
    }
    return [...grouped.values()]
      .filter((target) => target.host_online || target.host_kind === "server")
      .map(({ capabilities_json: _capabilities, ...target }) => target);
  }

  async get(identity: SpaceUserIdentity, folderId: string, locationId: string): Promise<WorkspaceLocationOut | null> {
    const result = await this.db.query<WorkspaceLocationRow & { host_status: string; last_heartbeat_at: string | null; host_name: string; host_owner_user_id: string | null }>(
      `SELECT wl.*, h.status AS host_status, h.last_heartbeat_at, h.name AS host_name, h.owner_user_id AS host_owner_user_id
         FROM workspace_locations wl
         JOIN hosts h ON h.id = wl.execution_host_id
        WHERE wl.id = $1 AND wl.project_folder_id = $2 AND wl.space_id = $3
        LIMIT 1`,
      [locationId, folderId, identity.spaceId],
    );
    const row = result.rows[0];
    return row ? locationToOut(row, identity.userId) : null;
  }

  /** Row-level lookup for internal callers that already hold a checked folder/space id (dispatch, orchestration). */
  async getRow(locationId: string): Promise<WorkspaceLocationRow | null> {
    const result = await this.db.query<WorkspaceLocationRow>(`SELECT ${COLUMNS} FROM workspace_locations WHERE id = $1 LIMIT 1`, [locationId]);
    return result.rows[0] ?? null;
  }

  async getActive(folderId: string): Promise<WorkspaceLocationRow | null> {
    const result = await this.db.query<WorkspaceLocationRow>(
      `SELECT ${COLUMNS} FROM workspace_locations WHERE project_folder_id = $1 AND status = 'active' LIMIT 1`,
      [folderId],
    );
    return result.rows[0] ?? null;
  }

  /** `workspace list`: every non-archived checkout the host may still need to serve. */
  async listForHost(hostId: string): Promise<HostWorkspaceOut[]> {
    const result = await this.db.query<HostWorkspaceOut & { created_at: unknown }>(
      `SELECT wl.id, pf.project_id, pf.name, wl.display_path,
              wl.execution_host_kind AS host_kind, wl.root_path, wl.created_at
         FROM workspace_locations wl
         JOIN project_folders pf ON pf.id = wl.project_folder_id AND pf.space_id = wl.space_id
         JOIN hosts h ON h.id = wl.execution_host_id
        WHERE wl.execution_host_id = $1 AND wl.status <> 'archived' AND pf.status = 'active'
        ORDER BY wl.created_at ASC`,
      [hostId],
    );
    return result.rows.map((row) => ({ ...row, created_at: requiredDateIso(row.created_at) }));
  }

  /** `workspace remove`: scoped to the calling host's own token. */
  async unregisterForHost(hostId: string, locationId: string): Promise<boolean> {
    const result = await this.db.query(
      `DELETE FROM workspace_locations WHERE id = $1 AND execution_host_id = $2 AND execution_host_kind = 'remote'`,
      [locationId, hostId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Everything the dispatch endpoint (and any authorization check keyed off
   * "where does this Run execute") needs, in one query. A Location determines
   * the host. Do not key this on a Folder.
   */
  async resolveDispatchTarget(locationId: string, options: { allowStale?: boolean } = {}): Promise<{
    location_id: string;
    project_folder_id: string;
    space_id: string;
    project_id: string;
    execution_host_kind: string;
    host_id: string;
    host_owner_user_id: string | null;
    host_online: boolean;
    execution_ready: boolean;
    capabilities_json: Record<string, unknown> | null;
  } | null> {
    const result = await this.db.query<{
      location_id: string;
      project_folder_id: string;
      space_id: string;
      project_id: string;
      execution_host_kind: string;
      host_id: string;
      host_owner_user_id: string | null;
      host_status: string;
      last_heartbeat_at: string | null;
      execution_ready: boolean;
      capabilities_json: Record<string, unknown> | null;
    }>(
      `SELECT wl.id AS location_id, wl.project_folder_id, wl.space_id, pf.project_id,
              wl.execution_host_kind, h.id AS host_id, h.owner_user_id AS host_owner_user_id,
              h.status AS host_status, h.last_heartbeat_at, h.capabilities_json,
              wl.execution_ready
         FROM workspace_locations wl
         JOIN project_folders pf ON pf.id = wl.project_folder_id
         JOIN hosts h ON h.id = wl.execution_host_id
        WHERE wl.id = $1
          AND (wl.status = 'active' OR ($2::boolean AND wl.status = 'stale'))
        LIMIT 1`,
      [locationId, options.allowStale === true],
    );
    const row = result.rows[0];
    if (!row) return null;
    const hostOnline = row.host_status === "online" && !isStale(row.last_heartbeat_at);
    return { ...row, host_online: hostOnline };
  }

  /**
   * Server-host only. The directory is shared with the built-in host, where
   * Runs write it, so git here runs through `runLocationGit`: nothing a Run
   * planted in `.git/` (hook, fsmonitor, filter driver) executes in the server.
   */
  async refreshGitStatus(
    location: Pick<WorkspaceLocationRow, "id" | "root_path" | "execution_host_kind">,
    workspaceRoot: string,
  ): Promise<{ changed: boolean; headMoved: boolean }> {
    const unchanged = { changed: false, headMoved: false };
    if (location.execution_host_kind !== "server") return unchanged;
    const root = locationAbsoluteRoot(location, workspaceRoot);
    const info = await stat(root).catch(() => null);
    if (!info?.isDirectory()) {
      await this.db.query(
        `UPDATE workspace_locations SET execution_ready = false, branch = NULL, git_head = NULL,
                dirty = NULL, last_seen_at = $2, updated_at = $2 WHERE id = $1`,
        [location.id, new Date().toISOString()],
      );
      return unchanged;
    }
    if (!(await isGitRepo(root))) {
      await this.db.query(
        `UPDATE workspace_locations SET execution_ready = true, branch = NULL, git_head = NULL,
                dirty = NULL, last_seen_at = $2, updated_at = $2 WHERE id = $1`,
        [location.id, new Date().toISOString()],
      );
      return unchanged;
    }
    // Only a successful command's output is a fact, as the host daemon reads
    // it: an unborn repository (`git init`, no commit yet) prints the literal
    // "HEAD" before failing, and a timed-out status is not a clean one.
    const branchResult = await runLocationGit(["rev-parse", "--abbrev-ref", "HEAD"], root, 10_000);
    const branch = branchResult.code === 0 ? branchResult.stdout.trim() || null : null;
    const headResult = await runLocationGit(["rev-parse", "HEAD"], root, 10_000);
    const head = headResult.code === 0 ? headResult.stdout.trim() || null : null;
    const status = await runLocationGit(["status", "--porcelain"], root, 10_000);
    const dirty = status.code === 0 ? status.stdout.trim().length > 0 : null;
    const updated = await this.db.query<{ changed: boolean; head_moved: boolean }>(
      `WITH previous AS (SELECT git_head, dirty FROM workspace_locations WHERE id = $1)
       UPDATE workspace_locations SET branch = $2, git_head = $3, dirty = $4, execution_ready = true,
              last_seen_at = $5, updated_at = $5 WHERE id = $1
       RETURNING ((SELECT git_head FROM previous) IS DISTINCT FROM $3::varchar
                  OR (SELECT dirty FROM previous) IS DISTINCT FROM $4::boolean) AS changed,
                 ((SELECT git_head FROM previous) IS DISTINCT FROM $3::varchar) AS head_moved`,
      [location.id, storableBranch(branch), head, dirty, new Date().toISOString()],
    );
    const row = updated.rows[0];
    return { changed: Boolean(row?.changed), headMoved: Boolean(row?.head_moved) };
  }

  /** Refresh every non-archived server Location's git status at startup. */
  async refreshServerLocations(workspaceRoot: string): Promise<void> {
    const result = await this.db.query<WorkspaceLocationRow>(
      `SELECT ${COLUMNS}
         FROM workspace_locations
        WHERE execution_host_kind = 'server' AND status <> 'archived'
        ORDER BY created_at ASC`,
    );
    for (const location of result.rows) {
      await this.refreshGitStatus(location, workspaceRoot);
    }
  }

  /**
   * Records what the daemon observed about each Location's ambient CLI
   * history. Counts only — no content ever reaches this path, and nothing
   * here decides whether an import may happen; that is the Location's
   * `ambient_import_policy_json`, which only a person writes.
   */
  async recordAmbientSessionCounts(hostId: string, counts: readonly AmbientSessionCount[]): Promise<void> {
    const byLocation = new Map<string, AmbientSessionCount[]>();
    for (const count of counts) {
      const existing = byLocation.get(count.location_id);
      if (existing) existing.push(count);
      else byLocation.set(count.location_id, [count]);
    }
    if (!byLocation.size) return;
    await this.db.query(
      `UPDATE workspace_locations location
          SET ambient_session_counts_json = report.counts, updated_at = now()
         FROM jsonb_to_recordset($2::jsonb) AS report(id varchar, counts jsonb)
        WHERE location.id = report.id AND location.execution_host_id = $1
          AND location.execution_host_kind = 'remote' AND location.status <> 'archived'
          AND location.ambient_session_counts_json IS DISTINCT FROM report.counts`,
      [hostId, JSON.stringify(Array.from(byLocation, ([id, counts]) => ({ id, counts })))],
    );
  }

  /**
   * Applies the complete location report from one remote daemon heartbeat,
   * and returns the Locations whose HEAD or dirty state changed (`changed`)
   * and those whose HEAD moved (`headMoved`) — a merge waiting on the
   * checkout is worth trying again for those. A Location reported as it was
   * is not written, but for `last_seen_at` once in `SEEN_AGAIN_AFTER`: whether
   * its Host is there is read from the Host's own heartbeat.
   */
  async recordDaemonHeartbeat(hostId: string, reports: WorkspaceLocationHeartbeat[]): Promise<{ changed: string[]; headMoved: string[] }> {
    const seen = reports.map((report) => report.location_id);
    if (seen.length === 0) {
      await this.db.query(
        `UPDATE workspace_locations
            SET execution_ready = false, updated_at = now()
          WHERE execution_host_id = $1 AND execution_host_kind = 'remote' AND status <> 'archived' AND execution_ready`,
        [hostId],
      );
      return { changed: [], headMoved: [] };
    }
    // One snapshot supplies the previous HEAD/dirty values for merge wakeups.
    const batch = new Map(reports.map(report => [report.location_id, {
      ...report, branch: storableBranch(report.branch ?? null),
    }]));
    const updated = await this.db.query<{ id: string; changed: boolean; head_moved: boolean }>(
      `WITH reports AS (
         SELECT * FROM jsonb_to_recordset($2::jsonb) AS r(location_id varchar, branch varchar,
           git_head varchar, dirty boolean, execution_ready boolean)
       ), previous AS MATERIALIZED (
         SELECT l.id, l.git_head, l.dirty FROM workspace_locations l JOIN reports r ON r.location_id=l.id
          WHERE l.execution_host_id=$1 AND l.execution_host_kind='remote' AND l.status<>'archived'
            AND ((l.branch,l.git_head,l.dirty,l.execution_ready) IS DISTINCT FROM (r.branch,r.git_head,r.dirty,r.execution_ready)
              OR l.last_seen_at IS NULL OR l.last_seen_at < now() - interval '${SEEN_AGAIN_AFTER}')
          ORDER BY l.id FOR UPDATE OF l
       )
       UPDATE workspace_locations l
          SET branch=r.branch, git_head=r.git_head, dirty=r.dirty, execution_ready=r.execution_ready,
              last_seen_at=now(), updated_at=now()
         FROM reports r JOIN previous p ON p.id=r.location_id
        WHERE l.id=p.id
        RETURNING l.id, (p.git_head IS DISTINCT FROM r.git_head OR p.dirty IS DISTINCT FROM r.dirty) AS changed,
                  (p.git_head IS DISTINCT FROM r.git_head) AS head_moved`,
      [hostId, JSON.stringify([...batch.values()])],
    );
    const changed = updated.rows.filter(row => row.changed).map(row => row.id);
    const headMoved = updated.rows.filter(row => row.head_moved).map(row => row.id);
    await this.db.query(
      `UPDATE workspace_locations
          SET execution_ready = false, updated_at = now()
        WHERE execution_host_id = $1 AND execution_host_kind = 'remote' AND status <> 'archived'
          AND execution_ready AND NOT (id = ANY($2::varchar[]))`,
      [hostId, seen],
    );
    return { changed, headMoved };
  }
}

function locationToOut(
  row: WorkspaceLocationRow & { host_status: string; last_heartbeat_at: string | null; host_name?: string | null; host_owner_user_id?: string | null },
  userId: string,
): WorkspaceLocationOut {
  const hostOwner = row.host_owner_user_id ?? null;
  const hostName = row.host_name ?? null;
  const hostOnline = row.host_status === "online" && !isStale(row.last_heartbeat_at);
  return {
    id: row.id,
    project_folder_id: row.project_folder_id,
    execution_host_id: row.execution_host_id,
    execution_host_kind: row.execution_host_kind,
    display_path: row.display_path,
    root_path: row.root_path,
    branch: row.branch,
    git_head: row.git_head,
    dirty: row.dirty,
    status: row.status,
    execution_ready: row.execution_ready,
    last_seen_at: row.last_seen_at,
    created_at: requiredDateIso(row.created_at),
    updated_at: requiredDateIso(row.updated_at),
    host_name: hostName,
    host_online: hostOnline,
    host_owner_is_me: hostOwner === userId,
  };
}

export interface WorkspaceLocationHeartbeat {
  location_id: string;
  branch?: string | null;
  git_head?: string | null;
  dirty?: boolean | null;
  execution_ready: boolean;
}

/**
 * ADR 0016 / B62-B64. A remote Location has no server-side path. `root_path`
 * is always NULL for it (schema-enforced,
 * `ck_workspace_locations_remote_no_root_path`).
 */
export function assertServerHostLocation(location: Pick<WorkspaceLocationRow, "execution_host_kind">): void {
  if (location.execution_host_kind !== "server") {
    throw new HttpError(409, "This Workspace Location is bound to a remote execution host; the server holds no local path for it.");
  }
}

/**
 * Resolves a Folder's single active host-bound path for sandbox, code-patch,
 * and proposal-apply. `allow_external_root` and other logical-repo policy
 * fields still come from the Folder row; this returns only the physical path.
 */
export async function resolveActiveServerHostLocation(
  db: Queryable,
  spaceId: string,
  projectFolderId: string,
): Promise<WorkspaceLocationRow> {
  const location = await new PgWorkspaceLocationRepository(db).getActive(projectFolderId);
  if (!location || location.space_id !== spaceId) {
    throw new HttpError(404, "Project Folder not found");
  }
  assertServerHostLocation(location);
  return location;
}

/** Resolves the Folder's single active Location together with the host facts used
 * by live remote reads. Unlike the server-host helper this deliberately keeps
 * remote Locations, because the daemon is the path authority for them. */
export async function resolveActiveLocationWithHost(
  db: Queryable,
  spaceId: string,
  projectFolderId: string,
): Promise<ActiveLocationWithHost> {
  const result = await db.query<WorkspaceLocationRow & {
    host_name: string;
    host_owner_user_id: string | null;
    host_status: string;
    last_heartbeat_at: string | null;
  }>(
    `SELECT wl.*, h.name AS host_name, h.owner_user_id AS host_owner_user_id,
            h.status AS host_status, h.last_heartbeat_at
       FROM workspace_locations wl
       JOIN hosts h ON h.id = wl.execution_host_id
      WHERE wl.project_folder_id = $1 AND wl.space_id = $2
        AND wl.status = 'active'
      LIMIT 1`,
    [projectFolderId, spaceId],
  );
  const row = result.rows[0];
  if (!row) throw new HttpError(404, "Project Folder not found");
  return {
    ...row,
    host_online: row.host_status === "online" && !isStale(row.last_heartbeat_at),
  };
}

/** Resolve the exact active Location pinned by an execution context. Callers
 * must never fall back to the Folder's current active Location after a
 * conversation has been initialized. */
export async function resolveLocationWithHost(
  db: Queryable,
  spaceId: string,
  projectFolderId: string,
  locationId: string,
): Promise<ActiveLocationWithHost> {
  const result = await db.query<WorkspaceLocationRow & {
    host_name: string;
    host_owner_user_id: string | null;
    host_status: string;
    last_heartbeat_at: string | null;
  }>(
    `SELECT wl.*, h.name AS host_name, h.owner_user_id AS host_owner_user_id,
            h.status AS host_status, h.last_heartbeat_at
       FROM workspace_locations wl
       JOIN hosts h ON h.id = wl.execution_host_id
      WHERE wl.id = $1 AND wl.project_folder_id = $2 AND wl.space_id = $3
        AND wl.status = 'active'
      LIMIT 1`,
    [locationId, projectFolderId, spaceId],
  );
  const row = result.rows[0];
  if (!row) throw new HttpError(409, "The pinned Workspace Location is no longer active");
  return {
    ...row,
    host_online: row.host_status === "online" && !isStale(row.last_heartbeat_at),
  };
}

/** Resolve the physical server checkout selected by a Run. A Run may target
 * a non-primary Location, so provisioning must honor its immutable binding
 * rather than falling back to the Folder's active Location. */
export async function resolveServerHostLocationForRun(
  db: Queryable,
  run: Pick<WorkspaceLocationRow, "space_id" | "project_folder_id"> & { workspace_location_id?: string | null },
): Promise<WorkspaceLocationRow> {
  const location = run.workspace_location_id
    ? await new PgWorkspaceLocationRepository(db).getRow(run.workspace_location_id)
    : await new PgWorkspaceLocationRepository(db).getActive(run.project_folder_id);
  if (
    !location
    || location.space_id !== run.space_id
    || location.project_folder_id !== run.project_folder_id
    || location.status !== "active"
  ) {
    throw new HttpError(404, "Project Folder not found");
  }
  assertServerHostLocation(location);
  return location;
}

export function locationAbsoluteRoot(
  location: Pick<WorkspaceLocationRow, "id" | "root_path">,
  workspaceRoot: string,
): string {
  if (location.root_path) {
    return isAbsolute(location.root_path)
      ? resolve(location.root_path)
      : resolve(workspaceRoot, location.root_path);
  }
  return resolve(workspaceRoot, location.id);
}

/**
 * A branch name as `workspace_locations.branch` (`varchar(256)`) can hold it:
 * git takes longer ones, and a status report must not fail on one — it is
 * recorded as unknown instead.
 */
function storableBranch(branch: string | null): string | null {
  return branch !== null && branch.length <= 256 ? branch : null;
}
