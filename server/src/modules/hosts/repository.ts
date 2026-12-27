import { HOST_RUN_DIFF_MAX_CHARS, OUTPUT_MAX_TOTAL_BYTES, rasterImageMime } from "@rainver/protocol";
import { recordReviewObservation } from "../projectFolders/delegatedWorkspaceReview.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { isUniqueViolation, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { applyRunArtifactDeclarations } from "../projectWork/artifactDeclarations.js";
import { HOST_RUN_OUTPUT_ROW, attemptAcceptsOutputs, attemptEndedSql, recordOutputDelivery } from "./runOutputDelivery.js";
import { PgMachineRepository } from "./machineRepository.js";
import type { AmbientSessionCount, HostRunDiffReceipt, HostRunDiffUpload, HostRunOutputsReceipt, HostRunGitAfter, HostRunOutputsUpload, ManagedWorkspaceHeartbeat } from "@rainver/protocol";
import { PgWorkspaceLocationRepository, type WorkspaceLocationHeartbeat } from "../projectFolders/workspaceLocations.js";
import { isStale } from "./liveness.js";
import { wakeTaskMergesForLocations } from "./taskMergeWake.js";
import { withManagedPlanBoundaries } from "./managedPlanContinuity.js";
import { rotateCliCopyGenerationsIn, withPreviousCopyIds } from "./managedCliCopies.js";
import { syncManagedRuntimeBindings } from "./managedRuntimeBindings.js";
import { stripServerOnlyHostCapabilities, withCopyAuthChangeWatermarks } from "../sessions/observedSessionOptions.js";

/**
 * ADR 0016: an execution host is the server host (exactly one row, seeded,
 * `owner_user_id` NULL, never authenticates over the daemon protocol) or a
 * personal machine a user has paired in trusted-host mode. Heartbeat
 * staleness is computed at read time (`liveness.ts`), never by a sweep.
 */
const PAIRING_CODE_TTL_MS = 10 * 60_000;

export interface HostRow {
  id: string;
  owner_user_id: string | null;
  machine_id: string;
  machine_name?: string | null;
  environment_kind: string;
  name: string;
  kind: string;
  status: string;
  token_hash: string | null;
  pairing_code_expires_at: string | null;
  last_heartbeat_at: string | null;
  platform: string | null;
  arch: string | null;
  daemon_version: string | null;
  provider_proxy_base_url?: string | null;
  capabilities_json: Record<string, unknown> | null;
  managed_workspaces_json: ManagedWorkspaceHeartbeat[] | null;
  created_at: string;
  updated_at: string;
}

export interface HostOut {
  id: string;
  owner_user_id: string | null;
  machine_id: string;
  machine_name: string | null;
  environment_kind: string;
  name: string;
  kind: string;
  status: string;
  last_heartbeat_at: string | null;
  platform: string | null;
  arch: string | null;
  daemon_version: string | null;
  /** Explicit per-host proxy address; null means it is derived. */
  provider_proxy_base_url: string | null;
  capabilities_json: Record<string, unknown> | null;
  managed_workspaces_json: ManagedWorkspaceHeartbeat[] | null;
  created_at: string;
  updated_at: string;
}

export interface HostFailure {
  statusCode: number;
  detail: string;
}

export interface DaemonHelloInfo {
  platform?: string | null;
  arch?: string | null;
  daemon_version?: string | null;
  capabilities_json?: Record<string, unknown> | null;
  /**
   * Which execution environment this is, distinct from `platform`
   * (Node's `process.platform`, which cannot tell WSL apart from native
   * Linux — both report `"linux"`). The daemon reports that same mapping.
   * `environmentKindFromPlatform` is the default when the field is absent.
   */
  environment_kind?: string | null;
  workspace_reports?: WorkspaceLocationHeartbeat[] | null;
  /** Counts and date ranges of this machine's own ambient CLI history, per Location. */
  ambient_sessions?: AmbientSessionCount[] | null;
  managed_workspaces?: ManagedWorkspaceHeartbeat[] | null;
  /** Explicitly false before receiving the catalog. Direct repository callers report complete inventories. */
  runtime_probes_applied?: boolean;
}

/** Default when a daemon does not report `environment_kind`. */
function environmentKindFromPlatform(platform: string | null): string {
  if (platform === "win32") return "windows_native";
  if (platform === "darwin") return "macos_native";
  return "linux_native";
}

function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function rawToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Crockford base32 without I/L/O/U — 13 characters is 65 bits, still retypeable. */
const PAIRING_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PAIRING_CODE_LENGTH = 13;

function rawPairingCode(): string {
  // Short, easy to retype at a terminal prompt — this is a short-lived,
  // one-time credential, not the long-lived bearer token. Each character is
  // 5 uniform bits (the alphabet size divides 256). Case-folding and
  // stripping do not collapse the entropy. Do not switch to a short
  // uppercase base64url slice.
  const bytes = randomBytes(PAIRING_CODE_LENGTH);
  let code = "";
  for (const byte of bytes) {
    code += PAIRING_CODE_ALPHABET[byte % PAIRING_CODE_ALPHABET.length];
  }
  return code;
}

function hostOut(row: HostRow): HostOut {
  // The built-in host is a daemon connection like any other: the same
  // `rainver-host` process, in strict mode, inside `sandbox-runner`. Apply
  // the same staleness predicate. Do not report it permanently `online`:
  // that hides the instance's own execution host not being connected.
  const status = row.status === "online" && isStale(row.last_heartbeat_at)
    ? "offline"
    : row.status;
  return {
    id: row.id,
    owner_user_id: row.owner_user_id,
    machine_id: row.machine_id,
    machine_name: row.machine_name ?? null,
    environment_kind: row.environment_kind,
    name: row.name,
    kind: row.kind,
    status,
    last_heartbeat_at: row.last_heartbeat_at,
    platform: row.platform,
    arch: row.arch,
    daemon_version: row.daemon_version,
    provider_proxy_base_url: row.provider_proxy_base_url ?? null,
    capabilities_json: stripServerOnlyHostCapabilities(row.capabilities_json),
    managed_workspaces_json: row.managed_workspaces_json ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const HOST_COLUMNS = `id, owner_user_id, machine_id, environment_kind, name, kind, status, token_hash, pairing_code_expires_at,
  last_heartbeat_at, platform, arch, daemon_version, provider_proxy_base_url,
  capabilities_json, managed_workspaces_json, created_at, updated_at`;

/**
 * What a heartbeat sets a large JSON column to. A Host repeats its whole report every 15 seconds and it is nearly always
 * the same. The column's own value, unlike an equal one from the report, stays where it is stored instead of being
 * compressed and written again.
 */
const reportedOr = (column: string, reported: string): string =>
  `CASE WHEN ${reported}::jsonb IS NULL OR ${column} = ${reported}::jsonb THEN ${column} ELSE ${reported}::jsonb END`;

export class PgHostRepository {
  constructor(private readonly pool: Queryable) {}

  /** Idempotent bootstrap: at most one `kind = 'server'` row ever exists (`uq_hosts_single_server`). */
  async ensureServerHostId(): Promise<string> {
    const existing = await this.pool.query<{ id: string }>(`SELECT id FROM hosts WHERE kind = 'server' LIMIT 1`);
    if (existing.rows[0]) return existing.rows[0].id;
    const machineId = await new PgMachineRepository(this.pool).ensureServerMachineId();
    const id = randomUUID();
    const now = new Date().toISOString();
    const inserted = await this.pool.query<{ id: string }>(
      // `offline`, not `online`. The built-in host is a daemon connection,
      // the same `rainver-host` in strict mode inside `sandbox-runner`.
      // It is online once it has said hello, like every other host.
      `INSERT INTO hosts (id, owner_user_id, machine_id, environment_kind, name, kind, status, created_at, updated_at)
       VALUES ($1, NULL, $2, 'server', 'server', 'server', 'offline', $3, $3)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [id, machineId, now],
    );
    if (inserted.rows[0]) return inserted.rows[0].id;
    // Lost the race against a concurrent bootstrap; the winner's row exists now.
    const winner = await this.pool.query<{ id: string }>(`SELECT id FROM hosts WHERE kind = 'server' LIMIT 1`);
    if (!winner.rows[0]) throw new Error("Failed to bootstrap the server host");
    return winner.rows[0].id;
  }

  /**
   * The built-in host's bearer token, rotated because its published copy is
   * gone or no longer matches this row.
   *
   * `status = 'offline'` rather than leaving it: whatever daemon was
   * authenticated with the old token is about to be cut off, and a row still
   * claiming `online` would make the host card lie until the next heartbeat.
   */
  async rotateBuiltinHostToken(hostId: string): Promise<string> {
    const token = rawToken();
    const result = await this.pool.query(
      `UPDATE hosts SET token_hash = $2, status = 'offline', updated_at = now()
        WHERE id = $1 AND kind = 'server'`,
      [hostId, hashToken(token)],
    );
    if ((result.rowCount ?? 0) === 0) throw new Error("The built-in host row is missing; cannot issue its credential");
    return token;
  }

  /** Whether the published credential still authenticates as the built-in host. */
  async builtinHostTokenMatches(hostId: string, token: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM hosts WHERE id = $1 AND kind = 'server' AND token_hash = $2 LIMIT 1`,
      [hostId, hashToken(token)],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * `machineId` names an *existing* Machine this host should join (the
   * Windows-native + WSL case: two hosts, one physical device). Omitted,
   * a fresh Machine is created and named after the host. There is no
   * pick-or-create Machine UI.
   */
  async issuePairingCode(
    ownerUserId: string,
    name: string,
    machineId?: string | null,
  ): Promise<{ host_id: string; pairing_code: string; expires_at: string } | HostFailure> {
    const trimmed = name.trim();
    if (!trimmed) return { statusCode: 422, detail: "name is required" };
    const id = randomUUID();
    const code = rawPairingCode();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + PAIRING_CODE_TTL_MS).toISOString();
    // Keep the newly-created Machine available for cleanup if the Host insert
    // loses the owner/name uniqueness race. A caller-supplied Machine is not
    // ours to delete.
    const createdMachine = machineId
      ? null
      : await new PgMachineRepository(this.pool).create(ownerUserId, trimmed, null);
    const createdMachineId = createdMachine?.id ?? null;
    const hostMachineId = machineId ?? createdMachine!.id;
    try {
      await this.pool.query(
        `INSERT INTO hosts (id, owner_user_id, machine_id, environment_kind, name, kind, status, token_hash, pairing_code_expires_at, created_at, updated_at)
         VALUES ($1, $2, $3, 'linux_native', $4, 'remote', 'pending_pairing', $5, $6, $7, $7)`,
        [id, ownerUserId, hostMachineId, trimmed, hashToken(code), expiresAt, now.toISOString()],
      );
    } catch (error) {
      if (createdMachineId) {
        await this.pool.query(`DELETE FROM machines WHERE id = $1 AND owner_user_id = $2`, [createdMachineId, ownerUserId]);
      }
      if (isUniqueViolation(error)) {
        return { statusCode: 409, detail: `A host named '${trimmed}' already exists` };
      }
      throw error;
    }
    return { host_id: id, pairing_code: code, expires_at: expiresAt };
  }

  /**
   * One atomic UPDATE, not select-then-update: the WHERE clause re-checks
   * `status = 'pending_pairing'` at commit time, so two concurrent exchanges
   * of the same code cannot both succeed — Postgres serializes the UPDATEs
   * on the row, and the loser's WHERE clause no longer matches once the
   * winner has flipped `status` away from `pending_pairing`.
   */
  async registerViaPairingCode(
    code: string,
    info: DaemonHelloInfo,
  ): Promise<{ host_id: string; token: string; name: string } | HostFailure> {
    const codeHash = hashToken(code);
    const token = rawToken();
    const result = await this.pool.query<{ id: string; name: string }>(
      `UPDATE hosts
          SET token_hash = $2, pairing_code_expires_at = NULL, status = 'offline',
              platform = $3, arch = $4, daemon_version = $5, capabilities_json = $6::jsonb,
              managed_workspaces_json = $7::jsonb,
              environment_kind = $8,
              updated_at = $9
        WHERE token_hash = $1 AND status = 'pending_pairing' AND pairing_code_expires_at > now()
        RETURNING id, name`,
      [
        codeHash,
        hashToken(token),
        info.platform ?? null,
        info.arch ?? null,
        info.daemon_version ?? null,
        JSON.stringify(info.capabilities_json ?? {}),
        JSON.stringify(info.managed_workspaces ?? []),
        info.environment_kind ?? environmentKindFromPlatform(info.platform ?? null),
        new Date().toISOString(),
      ],
    );
    const registered = result.rows[0];
    if (!registered) return { statusCode: 401, detail: "Pairing code is invalid or has expired" };
    return { host_id: registered.id, token, name: registered.name };
  }

  /**
   * Bearer-token auth for the daemon's own calls (workspace routes, WS
   * hello/heartbeat). Only a completed registration authenticates —
   * `pending_pairing` is deliberately excluded alongside `revoked`: a
   * pairing code shares the `token_hash` column with the real bearer token
   * before `/register` runs, so accepting `pending_pairing` here would let
   * the short-lived, low-care pairing code itself act as a full host
   * credential for its whole TTL.
   */
  async authenticate(token: string): Promise<HostRow | null> {
    const result = await this.pool.query<HostRow>(
      `SELECT ${HOST_COLUMNS} FROM hosts WHERE token_hash = $1 AND status IN ('online', 'offline') LIMIT 1`,
      [hashToken(token)],
    );
    return result.rows[0] ?? null;
  }

  async recordLiveness(hostId: string): Promise<boolean> {
    const row = await this.pool.query(
      "UPDATE hosts SET status='online', last_heartbeat_at=now() WHERE id=$1 AND status<>'revoked'", [hostId],
    );
    return (row.rowCount ?? 0) > 0;
  }

  /** False when the row is revoked: the connection that sent this frame must be cut off. */
  async recordHeartbeat(hostId: string, info: DaemonHelloInfo): Promise<boolean> {
    const report = await withQueryableTransaction(this.pool, async db => {
      // Lock the row first so the replaced capabilities are the ones this report supersedes.
      const previous = info.capabilities_json
        ? (await db.query<{ capabilities_json: unknown }>("SELECT capabilities_json FROM hosts WHERE id = $1 AND status <> 'revoked' FOR UPDATE", [hostId])).rows[0]
        : undefined;
      // Keep the comparison baseline separate from live dispatch capabilities.
      const unprobed = info.runtime_probes_applied === false;
      const withBaseline = info.capabilities_json && previous && unprobed
        ? withPreviousCopyIds(info.capabilities_json, previous.capabilities_json)
        : info.capabilities_json;
      const capabilities = withBaseline && previous
        ? withManagedPlanBoundaries(withCopyAuthChangeWatermarks(withBaseline, previous.capabilities_json, unprobed),
            previous.capabilities_json, unprobed)
        : withBaseline;
      const updated = await db.query(
        `UPDATE hosts
            SET status = 'online', last_heartbeat_at = now(),
                platform = COALESCE($2, platform), arch = COALESCE($3, arch),
                daemon_version = COALESCE($4, daemon_version),
                capabilities_json = ${reportedOr("capabilities_json", "$5")},
                managed_workspaces_json = ${reportedOr("managed_workspaces_json", "$6")},
                updated_at = now()
          WHERE id = $1 AND status <> 'revoked'`,
        [
          hostId,
          info.platform ?? null,
          info.arch ?? null,
          info.daemon_version ?? null,
          capabilities ? JSON.stringify(capabilities) : null,
          info.managed_workspaces ? JSON.stringify(info.managed_workspaces) : null,
        ],
      );
      if (!updated.rowCount) return null;
      if (capabilities && previous && !unprobed) {
        await syncManagedRuntimeBindings(db, hostId, capabilities);
        await rotateCliCopyGenerationsIn(db, hostId, previous.capabilities_json, capabilities);
      }
      // The locked Host serializes complete reports, including omissions.
      const locations = new PgWorkspaceLocationRepository(db);
      const movement = info.workspace_reports ? await locations.recordDaemonHeartbeat(hostId, info.workspace_reports) : undefined;
      if (info.ambient_sessions) await locations.recordAmbientSessionCounts(hostId, info.ambient_sessions);
      return { movement };
    });
    if (!report) return false;
    if (report.movement?.changed.length) {
      await wakeTaskMergesForLocations(this.pool, report.movement.changed, report.movement.headMoved).catch(() => undefined);
    }
    return true;
  }

  async markOffline(hostId: string): Promise<void> {
    await this.pool.query(`UPDATE hosts SET status = 'offline', updated_at = now() WHERE id = $1 AND status = 'online'`, [hostId]);
  }

  /**
   * A daemon below `MIN_HOST_DAEMON_VERSION` is not admitted, so this is the
   * inverse of `recordHeartbeat`: the version it reported is written — it
   * is what names the reason beside the host in the Command Center — but
   * the host does not go online, keeps no fresh heartbeat, and is therefore
   * not a dispatch target anywhere `host_online` is read.
   */
  async recordIncompatibleDaemon(hostId: string, daemonVersion: string | null): Promise<void> {
    await this.pool.query(
      `UPDATE hosts
          SET status = CASE WHEN status = 'online' THEN 'offline' ELSE status END,
              daemon_version = COALESCE($2, daemon_version),
              updated_at = now()
        WHERE id = $1 AND status <> 'revoked'`,
      [hostId, daemonVersion],
    );
  }

  /**
   * The server host plus every remote host the caller owns. Bootstraps the
   * server host on first call rather than requiring some unrelated flow
   * (e.g. creating a Project Folder) to have run first — a fresh instance
   * must show its server host immediately.
   */
  async listVisibleTo(ownerUserId: string): Promise<HostOut[]> {
    await this.ensureServerHostId();
    const result = await this.pool.query<HostRow>(
      `SELECT h.*, m.display_name AS machine_name FROM hosts h
       JOIN machines m ON m.id = h.machine_id
        WHERE h.kind = 'server' OR h.owner_user_id = $1
        ORDER BY (h.kind = 'server') DESC, h.created_at ASC`,
      [ownerUserId],
    );
    return result.rows.map(hostOut);
  }

  async getOwned(ownerUserId: string, hostId: string): Promise<HostOut | null> {
    const result = await this.pool.query<HostRow>(
      `SELECT ${HOST_COLUMNS} FROM hosts WHERE id = $1 AND owner_user_id = $2 LIMIT 1`,
      [hostId, ownerUserId],
    );
    const row = result.rows[0];
    return row ? hostOut(row) : null;
  }

  async revoke(ownerUserId: string, hostId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE hosts SET status = 'revoked', token_hash = NULL, updated_at = now()
        WHERE id = $1 AND owner_user_id = $2 AND kind = 'remote'`,
      [hostId, ownerUserId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * A host may only upload artifacts for a Run bound to that same host — this
   * is the only authorization check the upload endpoints need (ADR 0016):
   * the bearer token already proves "this daemon", this proves "for one of
   * its own Runs". Managed profiles have no Workspace Location, so the
   * profile binding is the second authorization path below.
   */
  /**
   * A Run binds to a Location, not a Folder. The JOIN goes through
   * `workspace_locations` (a Location has exactly one host).
   * `project_folders` does not name a host. Managed runs use their selected
   * runtime profile's host binding instead.
   */
  /**
   * The Run and the attempt an upload belongs to, locked for the rest of the
   * transaction. The attempt row is what finalization updates when the Run
   * ends, so holding its lock here orders every upload against that
   * transition: either the upload lands before the attempt closed, or it sees
   * the closed attempt and is refused. The launch nonce ties the upload to
   * the one attempt whose frame carried it; a retry's uploads name a different
   * nonce and can never be mistaken for this attempt's.
   *
   * Lock order: the `runs` row, then its `run_attempts` row — the order
   * finalization, the dependency park, a resume and a supervisor hold take
   * them in (`PgRunRepository`). Taking the attempt first and then updating
   * `runs.output_json` would deadlock against any of those.
   */
  private async lockUploadAttempt(
    tx: Queryable,
    hostId: string,
    runId: string,
    launchId: string,
  ): Promise<{ ok: true; run: RunForUpload } | { ok: false; reason: HostUploadRefusal }> {
    const run = await tx.query<RunForUpload>(
      `SELECT r.id, r.space_id, r.owner_user_id, r.project_id, r.project_folder_id,
              r.workspace_location_id,
              (r.required_sandbox_level = 'read_only'
                OR r.contract_snapshot_json->>'workspace_access' = 'read') AS read_only
         FROM runs r
         LEFT JOIN workspace_locations wl ON wl.id = r.workspace_location_id
         LEFT JOIN agent_runtime_profiles arp
           ON arp.id = COALESCE(r.runtime_profile_id, r.requested_runtime_profile_id)
        WHERE r.id = $1
          AND (wl.execution_host_id = $2 OR arp.execution_host_id = $2
               OR r.runtime_profile_snapshot_json->>'execution_host_id' = $2)
        LIMIT 1
        FOR NO KEY UPDATE OF r`,
      [runId, hostId],
    );
    const row = run.rows[0];
    if (!row) return { ok: false, reason: "run_not_on_host" };
    const attempt = await tx.query<{ status: string; is_current: boolean; ended: boolean }>(
      `SELECT a.status,
              a.attempt_number = (SELECT max(c.attempt_number) FROM run_attempts c
                                   WHERE c.space_id = a.space_id AND c.run_id = a.run_id) AS is_current,
              ${attemptEndedSql("a")} AS ended
         FROM run_attempts a
        WHERE a.space_id = $1 AND a.run_id = $2 AND a.launch_id = $3
        FOR UPDATE`,
      [row.space_id, row.id, launchId],
    );
    const current = attempt.rows[0];
    if (!current || !current.is_current) return { ok: false, reason: "attempt_superseded" };
    if (!attemptAcceptsOutputs(current.status, current.ended)) return { ok: false, reason: "attempt_ended" };
    return { ok: true, run: row };
  }

  /**
   * A remote diff is a read-only run artifact, never a code-patch
   * proposal. Visibility is `space_shared` (project-scoped, since the row
   * also carries `project_id`/`project_folder_id` — see the `artifact`
   * ontology entity's `contentAccessible` declaration), not `private`: a
   * remote Run is visible to any Project reader, not just the host owner —
   * its visibility follows Project read access, not host ownership. Do not
   * store it `private`. A non-owner reader would see "Review diff" on a run
   * they can read, then get "no diff was uploaded" instead of an access denial.
   *
   * A second upload for the same launch answers with the artifact the first
   * one made: the daemon retries on a lost acknowledgement, and a retry must
   * neither duplicate the artifact nor rewrite the Run's recorded HEAD.
   */
  async recordDiffArtifact(
    hostId: string,
    /** The uploading host's owner; the built-in host has none and the Run's owner is used. */
    hostOwnerUserId: string | null,
    runId: string,
    input: HostRunDiffUpload,
  ): Promise<HostUploadOutcome<HostRunDiffReceipt>> {
    return withQueryableTransaction(this.pool, async (tx) => {
      const locked = await this.lockUploadAttempt(tx, hostId, runId, input.launch_id);
      if (!locked.ok) return locked;
      const run = locked.run;
      // The digest is of what the row holds, so a replay whose text differs
      // from the first delivery's is told what was kept, not that it was.
      const existing = await tx.query<{ id: string; truncated: boolean; sha256: string | null }>(
        `SELECT id, COALESCE((metadata_json->>'truncated')::boolean, false) AS truncated,
                ${STORED_TEXT_SHA256} AS sha256 FROM artifacts
          WHERE run_id = $1 AND artifact_type = 'remote_diff' AND metadata_json->>'launch_id' = $2
          ORDER BY created_at ASC, id ASC LIMIT 1`,
        [run.id, input.launch_id],
      );
      if (existing.rows[0]) {
        const row = existing.rows[0];
        return { ok: true, result: { artifact_id: row.id, diff_state: row.truncated ? "truncated" : "stored", diff_sha256: row.sha256 } };
      }
      // Recorded first and on its own: a Run whose diff could not be captured
      // still left its checkout somewhere.
      if (input.git_after) await this.recordGitAfter(tx, run, input.git_after);
      // A read-only review changed nothing it can own: any difference in its
      // directory is someone else's, so it is never stored as this Run's
      // change. What it records is the version it read.
      if (run.read_only) {
        await this.recordReviewBasis(tx, run, input);
        return { ok: true, result: { artifact_id: null, diff_state: "review_basis", diff_sha256: null } };
      }
      if (input.diff === null) return { ok: true, result: { artifact_id: null, diff_state: "absent", diff_sha256: null } };
      const id = randomUUID();
      const now = new Date().toISOString();
      const diff = input.diff.length > HOST_RUN_DIFF_MAX_CHARS ? input.diff.slice(0, HOST_RUN_DIFF_MAX_CHARS) : input.diff;
      const truncated = input.truncated === true || input.diff.length > HOST_RUN_DIFF_MAX_CHARS;
      const inserted = await tx.query<{ sha256: string | null }>(
        `INSERT INTO artifacts (
           id, space_id, run_id, artifact_type, title, content, mime_type,
           exportable, export_formats_json, preview, created_at, updated_at,
           metadata_json, visibility, owner_user_id, trust_level, project_id, project_folder_id
         ) VALUES (
           $1, $2, $3, 'remote_diff', $4, $5, 'text/x-diff',
           true, $6::jsonb, false, $7, $7,
           $8::jsonb, 'space_shared', $9, 'unknown', $10, $11
         ) RETURNING ${STORED_TEXT_SHA256} AS sha256`,
        [
          id,
          run.space_id,
          run.id,
          `Remote diff for run ${run.id}`,
          diff,
          JSON.stringify(["text/x-diff"]),
          now,
          JSON.stringify({ truncated, launch_id: input.launch_id }),
          hostOwnerUserId ?? run.owner_user_id,
          run.project_id,
          run.project_folder_id,
        ],
      );
      return { ok: true, result: { artifact_id: id, diff_state: truncated ? "truncated" : "stored", diff_sha256: inserted.rows[0]?.sha256 ?? null } };
    });
  }

  /**
   * The version a read-only review read, on the Run as `output_json.review_basis`:
   * the HEAD, branch and tree id when it started (null where not reported), and
   * `changed_during_review`, taken from the uploaded diff: null without one,
   * false when blank, else true. It is recorded rather than assumed false, on
   * the strict Host too: the lease a review shares keeps out writing Runs, not
   * a person's edit or a Files save. That Host diffs from the starting tree, or
   * from a prepared worktree's start commit. Without a baseline it tries HEAD,
   * then the empty tree if HEAD cannot be verified; that diff can include
   * changes made before the review.
   */
  private async recordReviewBasis(tx: Queryable, run: RunForUpload, input: HostRunDiffUpload): Promise<void> {
    const basis = {
      workspace_location_id: run.workspace_location_id ?? null,
      head: input.git_before?.head ?? null,
      branch: input.git_before?.branch ?? null,
      tree: input.workspace_tree_before ?? null,
      changed_during_review: input.diff === null ? null : input.diff.trim().length > 0,
      launch_id: input.launch_id,
      observed_at: new Date().toISOString(),
    };
    await tx.query(
      // Merged over what the server froze at binding (a delegated review's
      // workspace identity and review_commit), never replacing it.
      `UPDATE runs
          SET output_json = jsonb_set(
                CASE WHEN jsonb_typeof(output_json) = 'object' THEN output_json ELSE '{}'::jsonb END,
                '{review_basis}',
                COALESCE(CASE WHEN jsonb_typeof(output_json->'review_basis') = 'object' THEN output_json->'review_basis' END, '{}'::jsonb) || $3::jsonb,
                true),
              updated_at = now()
        WHERE space_id = $1 AND id = $2`,
      [run.space_id, run.id, JSON.stringify(basis)],
    );
    // A delegated review of a coordinator workspace is verified only by this
    // report of what the Host actually read (delegatedWorkspaceReview).
    await recordReviewObservation(tx, run.id, run.space_id, { head: basis.head, tree: basis.tree });
  }

  /**
   * Where a Run left its checkout, on the Run as `output_json.workspace_after`.
   * The Run's key is merged, not written over: this lands before the Run is
   * finalized, and finalization keeps it (`PgRunRepository`).
   */
  private async recordGitAfter(tx: Queryable, run: RunForUpload, gitAfter: HostRunGitAfter): Promise<void> {
    const workspaceAfter = {
      branch: gitAfter.branch,
      head: gitAfter.head,
      workspace_location_id: run.workspace_location_id ?? null,
      observed_at: new Date().toISOString(),
    };
    await tx.query(
      `UPDATE runs
          SET output_json = jsonb_set(
                CASE WHEN jsonb_typeof(output_json) = 'object' THEN output_json ELSE '{}'::jsonb END,
                '{workspace_after}', $3::jsonb, true),
              updated_at = now()
        WHERE space_id = $1 AND id = $2`,
      [run.space_id, run.id, JSON.stringify(workspaceAfter)],
    );
  }

  /**
   * One artifact per uploaded output file, capped in count and size (see
   * MAX_OUTPUT_FILES/MAX_OUTPUT_FILE_BYTES). Same `space_shared` visibility
   * reasoning as `recordDiffArtifact`, above, and the same idempotency: a
   * launch whose outputs already landed gets them back, and its artifact
   * declarations are not applied a second time.
   */
  async recordOutputArtifacts(
    hostId: string,
    hostOwnerUserId: string | null,
    runId: string,
    input: HostRunOutputsUpload,
  ): Promise<HostUploadOutcome<HostRunOutputsReceipt>> {
    return withQueryableTransaction(this.pool, async (tx) => {
      const locked = await this.lockUploadAttempt(tx, hostId, runId, input.launch_id);
      if (!locked.ok) return locked;
      const run = locked.run;
      // By the uploader's own record, not `artifact_type`: a declaration
      // retypes a delivered file, and a replay must still find it.
      const existing = await tx.query<{ id: string; name: string }>(
        `SELECT id, metadata_json->>'source_filename' AS name FROM artifacts
          WHERE run_id = $1 AND ${HOST_RUN_OUTPUT_ROW} AND metadata_json->>'launch_id' = $2
          ORDER BY metadata_json->>'source_filename' COLLATE "C" ASC, id ASC`,
        [run.id, input.launch_id],
      );
      const skipped: string[] = [];
      const accepted: Array<{ name: string; content: string; encoding?: "base64"; mime: string }> = [];
      let total = 0;
      for (const file of input.files.slice(0, MAX_OUTPUT_FILES)) {
        const bytes = Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8");
        // PostgreSQL text cannot store NUL. Reject a binary file decoded as
        // text before INSERT so it cannot roll back every valid sibling file.
        const mime = file.encoding === "base64" ? rasterImageMime(bytes) : file.content.includes("\0") ? null : "text/plain";
        const safeName = !file.name.startsWith("/") && !file.name.includes("\\") && !file.name.includes("\0") && !file.name.split("/").some(part => !part || part === "." || part === "..");
        if (!safeName || !mime || (file.encoding === "base64" && bytes.toString("base64") !== file.content) || bytes.length > MAX_OUTPUT_FILE_BYTES || total + bytes.length > OUTPUT_MAX_TOTAL_BYTES) skipped.push(file.name);
        else { accepted.push({ ...file, mime }); total += bytes.length; }
      }
      // Ids come back in file-name order on the first delivery and on a
      // replay alike, so a retry sees the same answer it would have seen.
      accepted.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      if (input.files.length > MAX_OUTPUT_FILES) skipped.push(...input.files.slice(MAX_OUTPUT_FILES).map((f) => f.name));
      if (existing.rows.length > 0) {
        return { ok: true, result: { artifact_ids: existing.rows.map((row) => row.id), skipped, persisted: existing.rows.map((row) => row.name),
          persisted_files: await persistedOutputDigests(tx, run.id, input.launch_id) } };
      }
      const artifactIds: string[] = [];
      const uploaded: Array<{ artifact_id: string; name: string }> = [];
      const now = new Date().toISOString();
      for (const file of accepted) {
        const id = randomUUID();
        await tx.query(
          `INSERT INTO artifacts (
             id, space_id, run_id, artifact_type, title, content, mime_type,
             exportable, export_formats_json, preview, created_at, updated_at,
             metadata_json, visibility, owner_user_id, trust_level, project_id, project_folder_id
           ) VALUES (
             $1, $2, $3, 'remote_output', $4, $5, $12,
             $13, $6::jsonb, false, $7, $7,
             $8::jsonb, 'space_shared', $9, 'unknown', $10, $11
           )`,
          [
            id,
            run.space_id,
            run.id,
            file.name,
            file.content,
            JSON.stringify(file.encoding ? [] : ["text/plain"]),
            now,
            JSON.stringify({ source_filename: file.name, launch_id: input.launch_id, ...(file.encoding ? { encoding: file.encoding } : {}) }),
            hostOwnerUserId ?? run.owner_user_id,
            run.project_id,
            run.project_folder_id,
            file.mime,
            !file.encoding,
          ],
        );
        artifactIds.push(id);
        uploaded.push({ artifact_id: id, name: file.name });
      }
      // What the Run said these files are. Without it every uploaded file stays
      // `remote_output` and belongs to no Task, so a Task with a declared
      // required output can never be satisfied by a dispatched agent. In the
      // same transaction as the files and the attempt check: a half-applied
      // batch is worse than an unapplied one.
      await applyRunArtifactDeclarations(tx, run, uploaded);
      await recordOutputDelivery(tx, run, input.launch_id, accepted.map((file) => file.name), skipped);
      return { ok: true, result: { artifact_ids: artifactIds, skipped, persisted: accepted.map((file) => file.name),
        persisted_files: await persistedOutputDigests(tx, run.id, input.launch_id) } };
    });
  }
}

/** Why an upload was not accepted, each a different thing for the daemon's log to say. */
export type HostUploadRefusal = "run_not_on_host" | "attempt_superseded" | "attempt_ended";
export type HostUploadOutcome<T> = { ok: true; result: T } | { ok: false; reason: HostUploadRefusal };

interface RunForUpload {
  id: string;
  space_id: string;
  owner_user_id: string | null;
  project_id: string | null;
  project_folder_id: string | null;
  /** The Location it executed in; null for a managed workspace. */
  workspace_location_id?: string | null;
  /** A read-only review: its upload records the version read, never a change of its own. */
  read_only?: boolean;
}

/**
 * SHA-256 (hex) of the bytes an artifact row actually holds: base64 content
 * decoded, text as its UTF-8 bytes. A Host compares it with the bytes it still
 * has before dropping its own copy, so it is computed from the stored row,
 * never from the request.
 */
const STORED_TEXT_SHA256 = "encode(sha256(convert_to(content, 'UTF8')), 'hex')";
const STORED_BYTES_SHA256 = `encode(sha256(CASE WHEN metadata_json->>'encoding' = 'base64'
  THEN decode(content, 'base64') ELSE convert_to(content, 'UTF8') END), 'hex')`;

/** Each file kept for a launch, by its exact source name, with the digest of its stored bytes. */
async function persistedOutputDigests(tx: Queryable, runId: string, launchId: string): Promise<Array<{ name: string; sha256: string }>> {
  const rows = await tx.query<{ name: string; sha256: string | null }>(
    `SELECT metadata_json->>'source_filename' AS name, ${STORED_BYTES_SHA256} AS sha256 FROM artifacts
      WHERE run_id = $1 AND ${HOST_RUN_OUTPUT_ROW} AND metadata_json->>'launch_id' = $2
      ORDER BY metadata_json->>'source_filename' COLLATE "C" ASC, id ASC`,
    [runId, launchId],
  );
  return rows.rows.flatMap((row) => row.sha256 ? [{ name: row.name, sha256: row.sha256 }] : []);
}

const MAX_OUTPUT_FILE_BYTES = 2_097_152;
const MAX_OUTPUT_FILES = 20;

let repositoryOverride: PgHostRepository | null = null;

export function __setHostRepositoryForTests(repository: PgHostRepository | null): void {
  repositoryOverride = repository;
}

export function hostRepositoryFromConfig(config: ServerConfig): PgHostRepository | null {
  if (repositoryOverride) return repositoryOverride;
  if (!config.databaseUrl) return null;
  return new PgHostRepository(getDbPool(config.databaseUrl));
}
