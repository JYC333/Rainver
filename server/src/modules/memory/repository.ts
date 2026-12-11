import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import type {
  MemoryOut,
  MemoryPage,
  MemoryVersionsResponse,
} from "@rainver/protocol";
import {
  canReadMemory,
  shouldRedactMemoryContent,
  type MemoryAuthFields,
} from "./memoryReadAuth.js";
import { accessibleProjectIds, canAccessProject } from "./projectAccess.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";
import type { WithAccessLevel } from "../access/contentAccessTypes.js";
import { resolveOversightLevel } from "../access/oversightResolver.js";
import { memoryAgentScopeReadSql, memorySensitivityReadSql } from "./memorySensitivitySql.js";
import { ContentAccessAuditService } from "../contentAccess/audit.js";
import { escapeLikePattern, HttpError } from "../routeUtils/common.js";
import { runBodyReadableSql } from "../runs/runBodyReadSql.js";

export interface QueryResult<Row> {
  rows: Row[];
  rowCount: number | null;
}

export interface Queryable {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
}

interface MemoryListFilters {
  scope?: string | null;
  namespace?: string | null;
  memoryType?: string | null;
  status?: string | null;
  projectId?: string | null;
  /** One Agent's own scope; the normal read gate still proves ownership. */
  agentId?: string | null;
  /**
   * Who wrote it. Reading what the Agents have been remembering is the
   * after-the-fact review ADR 0003 §2 put in place of approving each write,
   * so it is a filter on the list rather than a separate page.
   */
  writtenBy?: "agent" | "user" | null;
  /** Only entries written at or after this instant. */
  since?: string | null;
  /** Only entries a single session wrote — the paused-session attention link. */
  sessionId?: string | null;
  /** The same, for a conversation with no session: one Run's writes. */
  runId?: string | null;
  limit: number;
  offset: number;
}

interface MemorySearchFilters {
  query: string;
  scope?: string | null;
  namespace?: string | null;
  memoryType?: string | null;
  limit: number;
}

/** Raised when a filter references a project that is not in the space. */
export class MemoryReadValidationError extends Error {}

// All columns the read model needs: the MemoryOut wire fields plus the columns
// canReadMemory inspects.
export const MEMORY_COLUMNS = `id, space_id, subject_user_id, owner_user_id,
  scope_type, namespace, memory_type, title, content, status, visibility, access_level,
  sensitivity_level, last_confirmed_at, confidence, importance,
  source_id, created_by, created_at, updated_at, deleted_at, version, tags,
  memory_layer, source_trust, created_from_proposal_id,
  root_memory_id, supersedes_memory_id, project_id, agent_id, origin_room_id,
  approved_by, access_count, last_accessed_at`;

export interface MemoryRow extends MemoryAuthFields {
  id: string;
  subject_user_id: string | null;
  namespace: string | null;
  memory_type: string;
  title: string | null;
  content: string | null;
  status: string;
  last_confirmed_at: unknown;
  confidence: number | string;
  importance: number | string;
  source_id: string | null;
  created_by: string | null;
  created_at: unknown;
  updated_at: unknown;
  version: number | string;
  tags: unknown;
  memory_layer: string | null;
  source_trust: string | null;
  created_from_proposal_id: string | null;
  root_memory_id: string | null;
  supersedes_memory_id: string | null;
  project_id: string | null;
  agent_id: string | null;
  origin_room_id: string | null;
  /** Who accepted the write; null for an automatic write nobody approved. */
  approved_by: string | null;
  /** Kept by the read audit (`contentAccess/audit.ts`), never by a content write. */
  access_count: number | string | null;
  last_accessed_at: unknown;
}

const MEMORY_DEFINITION = contentResourceDefinition("memory")!;

/** Viewer-facing memory SELECT over alias `me`: includes the effective access level. */
export function memoryColumnsWithAccess(userExpr: string): string {
  return `${MEMORY_COLUMNS},
    ${contentAccessLevelSql({ definition: MEMORY_DEFINITION, alias: "me", userExpr })} AS effective_access_level`;
}

/**
 * server memory **read** model. A scoped SQL query loads candidate rows, then
 * `canReadMemory` filters them in app code (so pagination is applied to the
 * readable set, not the raw rows), then rows are serialized with summary-only
 * redaction.
 *
 * Read-access logging: `get` writes one `explicit_read` trace and `search`
 * writes one `search_hit` trace per
 * returned cross-person row into `content_access_logs`, and bumps the accessed memory's
 * `access_count` / `last_accessed_at` (column-scoped UPDATE; the read role never
 * gets table-wide `memory_entries` write). `list` is never logged.
 */
export class PgMemoryReadRepository {
  constructor(private readonly db: Queryable) {}

  static fromConfig(config: ServerConfig): PgMemoryReadRepository {
    if (!config.databaseUrl) {
      throw new Error("Memory read repository requires SERVER_DATABASE_URL");
    }
    return new PgMemoryReadRepository(getDbPool(config.databaseUrl));
  }

  async list(
    spaceId: string,
    userId: string,
    filters: MemoryListFilters,
  ): Promise<MemoryPage> {
    if (filters.projectId) {
      await this.assertProjectInSpace(spaceId, filters.projectId);
    }
    const where = [`space_id = $1`, `deleted_at IS NULL`];
    const params: unknown[] = [spaceId];
    const status = filters.status ?? "active";
    if (status) {
      params.push(status);
      where.push(`status = $${params.length}`);
    }
    if (filters.scope) {
      params.push(filters.scope);
      where.push(`scope_type = $${params.length}`);
    }
    if (filters.namespace) {
      params.push(filters.namespace);
      where.push(`namespace = $${params.length}`);
    }
    if (filters.memoryType) {
      params.push(filters.memoryType);
      where.push(`memory_type = $${params.length}`);
    }
    if (filters.projectId) {
      params.push(filters.projectId);
      where.push(`project_id = $${params.length}`);
    }
    if (filters.agentId) {
      params.push(filters.agentId);
      where.push(`agent_id = $${params.length}`);
      where.push(`scope_type = 'agent'`);
    }
    if (filters.writtenBy === "agent") {
      where.push(`created_by LIKE 'agent:%'`);
    } else if (filters.writtenBy === "user") {
      // `NULL NOT LIKE …` is NULL, so an entry with no recorded author would
      // fall out of both halves and "everyone" would not be their sum.
      where.push(`(created_by IS NULL OR created_by NOT LIKE 'agent:%')`);
    }
    if (filters.since) {
      // Checked before the query, so an invalid value is the client's error (400, PostgreSQL's own
      // message, as the route always answered) and never aborts the caller's transaction.
      const invalid = (await this.db.query<{ message: string | null }>(
        "SELECT message FROM pg_input_error_info($1, 'timestamptz')", [filters.since],
      )).rows[0]?.message;
      if (invalid) throw new HttpError(400, invalid);
      params.push(filters.since);
      where.push(`created_at >= $${params.length}::timestamptz`);
    }
    if (filters.sessionId) {
      params.push(filters.sessionId);
      where.push(`EXISTS (SELECT 1 FROM provenance_links pl
                           WHERE pl.space_id = me.space_id AND pl.target_type = 'memory'
                             AND pl.target_id = me.id
                             AND pl.evidence_json->>'session_id' = $${params.length})`);
    }
    if (filters.runId) {
      params.push(filters.runId);
      where.push(`EXISTS (SELECT 1 FROM provenance_links pl
                           WHERE pl.space_id = me.space_id AND pl.target_type = 'memory'
                             AND pl.target_id = me.id
                             AND pl.source_type = 'run' AND pl.source_id = $${params.length})`);
    }
    params.push(userId);
    const userExpr = `$${params.length}`;
    where.push(contentReadSql("memory", "me", userExpr));
    where.push(memorySensitivityReadSql("me", userExpr));
    where.push(memoryAgentScopeReadSql("me", userExpr));
    const result = await this.db.query<WithAccessLevel<MemoryRow>>(
      `SELECT ${MEMORY_COLUMNS},
              ${contentAccessLevelSql({ definition: MEMORY_DEFINITION, alias: "me", userExpr })} AS effective_access_level
         FROM memory_entries me
        WHERE ${where.join(" AND ")}
        ORDER BY importance DESC, updated_at DESC`,
      params,
    );
    const oversightLevel = await resolveOversightLevel(this.db, spaceId, userId);
    const readable = result.rows.filter((row) =>
      canReadMemory(row, {
        userId,
        spaceId,
        oversightLevel,
      }),
    );
    // Project gating: a memory tied to a project is only visible to viewers who
    // can access that project. Applied to the readable set before pagination so
    // counts and pages reflect what the viewer may actually see.
    const visible = await this.filterByProjectAccess(readable, spaceId, userId);
    const items = visible
      .slice(filters.offset, filters.offset + filters.limit)
      .map((row) => this.serialize(row, userId));
    return {
      items,
      total: visible.length,
      limit: filters.limit,
      offset: filters.offset,
    };
  }

  /** `recordRead: false` for a redisplay of a result already read: it is not traced again. */
  async get(
    spaceId: string,
    userId: string,
    memoryId: string,
    options: { recordRead?: boolean } = {},
  ): Promise<MemoryOut | null> {
    const result = await this.db.query<WithAccessLevel<MemoryRow>>(
      `SELECT ${MEMORY_COLUMNS},
              ${contentAccessLevelSql({ definition: MEMORY_DEFINITION, alias: "me", userExpr: "$3" })} AS effective_access_level
         FROM memory_entries me
        WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL
          AND ${contentReadSql("memory", "me", "$3")}
          AND ${memorySensitivityReadSql("me", "$3")}
          AND ${memoryAgentScopeReadSql("me", "$3")}`,
      [memoryId, spaceId, userId],
    );
    const row = result.rows[0];
    if (!row) return null;
    const oversightLevel = await resolveOversightLevel(this.db, spaceId, userId);
    if (
      !canReadMemory(row, { userId, spaceId, oversightLevel })
    ) {
      return null;
    }
    // Project gating: project-scoped memory requires project access. Checked
    // before logging the read so an inaccessible row is neither returned nor
    // traced. project_id IS NULL memory is not project-gated.
    if (row.project_id && !(await canAccessProject(this.db, spaceId, row.project_id, userId))) {
      return null;
    }
    if (options.recordRead !== false) await this.recordReads([row.id], spaceId, userId, "explicit_read", null);
    return this.serialize(row, userId);
  }

  async search(
    spaceId: string,
    userId: string,
    filters: MemorySearchFilters,
  ): Promise<MemoryOut[]> {
    const where = [
      `space_id = $1`,
      `status = 'active'`,
      `deleted_at IS NULL`,
    ];
    const params: unknown[] = [spaceId, `%${escapeLikePattern(filters.query)}%`];
    if (filters.scope) {
      params.push(filters.scope);
      where.push(`scope_type = $${params.length}`);
    }
    if (filters.namespace) {
      params.push(filters.namespace);
      where.push(`namespace = $${params.length}`);
    }
    if (filters.memoryType) {
      params.push(filters.memoryType);
      where.push(`memory_type = $${params.length}`);
    }
    params.push(userId);
    const userExpr = `$${params.length}`;
    const accessLevel = contentAccessLevelSql({ definition: MEMORY_DEFINITION, alias: "me", userExpr });
    where.push(`(title ILIKE $2 ESCAPE '\\' OR (${accessLevel} = 'full' AND content ILIKE $2 ESCAPE '\\'))`);
    where.push(contentReadSql("memory", "me", userExpr));
    where.push(memorySensitivityReadSql("me", userExpr));
    where.push(memoryAgentScopeReadSql("me", userExpr));
    const result = await this.db.query<WithAccessLevel<MemoryRow>>(
      `SELECT ${MEMORY_COLUMNS},
              ${accessLevel} AS effective_access_level
         FROM memory_entries me
        WHERE ${where.join(" AND ")}
        ORDER BY importance DESC, confidence DESC`,
      params,
    );
    const oversightLevel = await resolveOversightLevel(this.db, spaceId, userId);
    const readable = result.rows.filter((row) =>
      canReadMemory(row, {
        userId,
        spaceId,
        oversightLevel,
      }),
    );
    const visible = await this.filterByProjectAccess(readable, spaceId, userId);
    const returned = visible.slice(0, filters.limit);
    await this.recordReads(
      returned.map((row) => row.id),
      spaceId,
      userId,
      "search_hit",
      "memory search",
    );
    return returned.map((row) => this.serialize(row, userId));
  }

  /**
   * Log the memory revalidated while recording retrieval feedback. Feedback is
   * positive-only ranking metadata, but the visibility check still reads the
   * memory row and must remain auditable.
   */
  async recordRetrievalFeedbackReads(
    memoryIds: readonly string[],
    spaceId: string,
    userId: string,
  ): Promise<void> {
    await this.recordReads(memoryIds, spaceId, userId, "explicit_read", "memory retrieval feedback");
  }

  /**
   * Log memories that contributed to a private Memory maintenance report. Only
   * final findings are logged; filtered-out candidates are never traced.
   */
  async recordMaintenanceReads(
    memoryIds: readonly string[],
    spaceId: string,
    userId: string,
    reportArtifactId: string | null,
  ): Promise<void> {
    await this.recordReads(
      memoryIds,
      spaceId,
      userId,
      "maintenance_scan",
      reportArtifactId ? `memory maintenance report ${reportArtifactId}` : "memory maintenance scan",
    );
  }

  /**
   * Append cross-person `content_access_logs` traces for the returned rows and bump each
   * memory's `access_count` / `last_accessed_at`: one trace row per read,
   * viewer user only (no agent/run), and a column-scoped counter UPDATE.
   * `last_retrieved_at` is left untouched; context injection owns that field.
   */
  private async recordReads(
    memoryIds: readonly string[],
    spaceId: string,
    userId: string,
    accessType: "explicit_read" | "search_hit" | "create_safety_hit" | "maintenance_scan",
    reason: string | null,
  ): Promise<void> {
    if (memoryIds.length === 0) return;
    await new ContentAccessAuditService(this.db).recordReads({
      spaceId,
      resourceType: "memory",
      resourceIds: memoryIds,
      viewerUserId: userId,
      accessType,
      reason,
    });

  }

  /**
   * Drop rows whose `project_id` the viewer cannot access. Resolves accessible
   * projects in a fixed number of queries (see `accessibleProjectIds`); rows
   * with no `project_id` are kept.
   */
  private async filterByProjectAccess<Row extends MemoryRow>(
    rows: Row[],
    spaceId: string,
    userId: string,
  ): Promise<Row[]> {
    const accessible = await accessibleProjectIds(
      this.db,
      spaceId,
      userId,
      rows.map((row) => row.project_id),
    );
    return rows.filter((row) => !row.project_id || accessible.has(row.project_id));
  }

  private async assertProjectInSpace(spaceId: string, projectId: string): Promise<void> {
    const result = await this.db.query(
      `SELECT 1 FROM projects
        WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL`,
      [projectId, spaceId],
    );
    if ((result.rowCount ?? result.rows.length) === 0) {
      throw new MemoryReadValidationError(
        `project_id '${projectId}' not found in space '${spaceId}' or has been deleted`,
      );
    }
  }

  /**
   * Every version of one memory, oldest first, with the provenance of each.
   *
   * The chain is what makes a direct revision safe to allow: the person can
   * see what it said before and revise it back. Gated by the same read rules
   * as the list — a version the caller cannot read is not in the answer.
   */
  /** `recordRead: false` for a redisplay of a result already read: it is not traced again. */
  async versions(spaceId: string, userId: string, memoryId: string, options: { recordRead?: boolean } = {}): Promise<MemoryVersionsResponse> {
    const anchor = await this.db.query<WithAccessLevel<MemoryRow>>(
      `SELECT ${memoryColumnsWithAccess("$3")} FROM memory_entries me
        WHERE me.id = $1 AND me.space_id = $2 AND me.deleted_at IS NULL
          AND ${contentReadSql("memory", "me", "$3")}
          AND ${memorySensitivityReadSql("me", "$3")}
          AND ${memoryAgentScopeReadSql("me", "$3")}`,
      [memoryId, spaceId, userId],
    );
    const found = anchor.rows[0];
    if (!found) return { items: [] };
    const oversightLevel = await resolveOversightLevel(this.db, spaceId, userId);
    if (!canReadMemory(found, { userId, spaceId, oversightLevel })) return { items: [] };
    if (found.project_id && !await canAccessProject(this.db, spaceId, found.project_id, userId)) return { items: [] };
    const rootId = found.root_memory_id ?? found.id;
    const rows = await this.db.query<WithAccessLevel<MemoryRow> & {
      run_id: string | null; session_id: string | null; rationale: string | null; agent_id: string | null;
    }>(
      `SELECT ${memoryColumnsWithAccess("$3")}, me.agent_id,
              prov.prov_run_id AS run_id,
              prov.evidence_json->>'session_id' AS session_id,
              prov.evidence_json->>'rationale' AS rationale
         FROM memory_entries me
         LEFT JOIN LATERAL (
           -- Aliased because the memory column list selects an unqualified
           -- source_id, which an unaliased one here makes ambiguous.
           SELECT link.source_id AS prov_run_id, link.evidence_json
             FROM provenance_links link
             JOIN runs provenance_run ON provenance_run.id = link.source_id AND provenance_run.space_id = link.space_id
            WHERE link.space_id = me.space_id AND link.target_type = 'memory' AND link.target_id = me.id
              AND link.source_type = 'run' AND link.evidence_json->>'rationale' IS NOT NULL
              AND ${runBodyReadableSql("provenance_run", "$3")}
            ORDER BY link.created_at DESC LIMIT 1
         ) prov ON true
        WHERE me.space_id = $1 AND me.deleted_at IS NULL
          AND (me.id = $2 OR me.root_memory_id = $2)
          AND ${contentReadSql("memory", "me", "$3")}
          AND ${memorySensitivityReadSql("me", "$3")}
          AND ${memoryAgentScopeReadSql("me", "$3")}
        ORDER BY me.created_at ASC`,
      [spaceId, rootId, userId],
    );
    const readable = rows.rows.filter((row) => canReadMemory(row, { userId, spaceId, oversightLevel }));
    // The access filters carry MemoryRow through, so the provenance columns
    // are looked back up by id rather than cast onto the narrowed rows.
    const provenance = new Map(rows.rows.map((row) => [row.id, row]));
    const visible = await this.filterByProjectAccess(readable, spaceId, userId);
    const items = visible.map((row) => {
      const prov = shouldRedactMemoryContent(row, userId) ? undefined : provenance.get(row.id);
      return {
        memory: this.serialize(row, userId),
        written_by_agent_id: row.created_by?.startsWith("agent:") ? row.created_by.slice("agent:".length) : null,
        run_id: prov?.run_id ?? null,
        session_id: prov?.session_id ?? null,
        rationale: prov?.rationale ?? null,
      };
    });
    if (options.recordRead === false) return { items };
    await this.recordReads(visible.map((row) => row.id), spaceId, userId, "explicit_read", "memory version history");
    await new ContentAccessAuditService(this.db).recordReads({
      spaceId, viewerUserId: userId, resourceType: "run", resourceIds: items.flatMap((item) => item.run_id ? [item.run_id] : []),
      accessType: "explicit_read", reason: "memory version provenance",
    });
    return { items };
  }

  private serialize(row: WithAccessLevel<MemoryRow>, viewerUserId: string): MemoryOut {
    return serializeMemoryRow(row, viewerUserId);
  }
}

/** Serialize a memory row to the `MemoryOut` wire shape with summary-only
 * redaction (shared by the read model and the apply accept-result builder). */
export function serializeMemoryRow(row: WithAccessLevel<MemoryRow>, viewerUserId: string): MemoryOut {
  const redact = shouldRedactMemoryContent(row, viewerUserId);
  if (row.scope_type !== "user" && row.scope_type !== "project" && row.scope_type !== "agent") {
    throw new MemoryReadValidationError("memory scope must be user, project or agent");
  }
  return {
    id: row.id,
      space_id: row.space_id,
      subject_user_id: row.subject_user_id,
      owner_user_id: row.owner_user_id,
      scope: row.scope_type,
      namespace: row.namespace,
      type: row.memory_type,
      title: row.title,
      content: redact ? null : row.content,
      status: row.status,
      visibility: row.visibility ?? "private",
      access_level: row.access_level ?? "full",
      sensitivity_level: row.sensitivity_level ?? "normal",
      last_confirmed_at: isoOrNull(row.last_confirmed_at),
      confidence: numeric(row.confidence),
      importance: numeric(row.importance),
      created_by: row.created_by,
      created_at: isoOrNull(row.created_at) ?? new Date(0).toISOString(),
      updated_at: isoOrNull(row.updated_at) ?? new Date(0).toISOString(),
      deleted_at: isoOrNull(row.deleted_at),
      version: Number(row.version),
      tags: normalizeArray(row.tags),
      memory_layer: row.memory_layer,
      source_trust: row.source_trust,
      created_from_proposal_id: row.created_from_proposal_id,
      root_memory_id: row.root_memory_id,
      supersedes_memory_id: row.supersedes_memory_id,
      // The Agent an `agent`-scope entry belongs to, and the Room a note was
      // learned in. The Memory page needs both to say whose memory this is and
      // where it came from; elsewhere they are provenance and null.
      agent_id: row.agent_id ?? null,
      origin_room_id: row.origin_room_id ?? null,
      project_id: row.project_id,
      approved_by: row.approved_by ?? null,
      // How often an entry is read says something about its readers: the
      // owner sees it, nobody else.
      access_count: row.owner_user_id === viewerUserId ? Number(row.access_count ?? 0) : null,
      last_accessed_at: row.owner_user_id === viewerUserId ? isoOrNull(row.last_accessed_at) : null,
    };
}

function numeric(value: number | string): number {
  return typeof value === "number" ? value : Number(value);
}

function normalizeArray(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function isoOrNull(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}
