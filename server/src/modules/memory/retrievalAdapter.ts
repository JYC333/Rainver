import {
  type CanonicalObject,
  type RetrievalDomainAdapter,
  type RetrievalObjectRef,
  type RetrievalObjectType,
  type RevalidatedObject,
} from "../retrieval/index.js";
// Runtime imports name their own files, not the retrieval barrel: registries register this adapter at
// module load, so this module must stay outside the import cycle the barrel belongs to.
import { RetrievalRegistry } from "../retrieval/registry.js";
import { noteCaptureReadableTargets } from "../retrieval/sourcePolicy.js";
import { lineageConnectionsById } from "../retrieval/objectSourceConnections.js";
import { objectSourceLineage } from "../retrieval/objectSourceConnections.js";
import { independentPoolOrNull, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import {
  shouldRedactMemoryContent,
  type MemoryAuthFields,
} from "./memoryReadAuth.js";
import { memorySensitivityReadSql } from "./memorySensitivitySql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { isContentAccessLevel, isContentVisibility, type WithAccessLevel } from "../access/contentAccessTypes.js";
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";

const MEMORY_OBJECT_TYPES = ["memory_entry"] as const;

interface MemoryProjectionRow {
  id: string;
  owner_user_id: string | null;
  sensitivity_level: string | null;
  visibility: string | null;
  access_level: string | null;
  status: string;
  scope_type: string | null;
  memory_type: string;
  title: string | null;
  content: string | null;
  updated_at: Date | string | null;
}

interface MemoryVisibilityRow extends MemoryAuthFields {
  id: string;
  project_id: string | null;
  title: string | null;
  content: string | null;
}

type MemoryProjectableFields = Pick<
  MemoryAuthFields,
  "scope_type" | "visibility" | "access_level" | "owner_user_id" | "sensitivity_level"
>;

/**
 * Scope validity is enforced by the canonical table CHECK; what this excludes
 * is the `agent` scope.
 *
 * Those entries are private and owned by the Agent's owner, so the canonical
 * read gate would happily return them to that person — and memory retrieval is
 * run *as* the instructing person from inside a turn. A note learned in a
 * limited Room would come back in a search made from any other Room and be
 * spoken there, walking straight past the audience filter. The Agent's own
 * memory reaches the Agent through one door only,
 * `memory/agentMemoryDelivery.ts`, which applies that filter in its own
 * candidate query ([ADR 0003](../../../../.agent/decisions/0003-memory-proposal-flow.md) §4).
 */
const memoryRetrievalProjectableSql = (alias?: string) =>
  `${alias ? `${alias}.` : ""}scope_type <> 'agent'`;
const MEMORY_RETRIEVAL_PROJECTABLE_SQL = memoryRetrievalProjectableSql();

const MEMORY_DEFINITION = contentResourceDefinition("memory")!;

/**
 * Memory domain adapter for the shared zero-LLM retrieval engine. It owns all
 * Memory-specific SQL — loading `memory_entries` for projection and the live
 * read-access gate. The engine stays domain-agnostic; this is the only place
 * that touches Memory tables.
 *
 * Boundaries this adapter must preserve:
 * - The single read-access gate is `revalidate`, which reuses the canonical
 *   content rules plus summary-access content redaction. The derived
 *   `retrieval_*` projection is never trusted for read access.
 * - This adapter never writes `memory_entries`. Memory create/update/archive
 *   stay proposal-gated; the projection is derived index data only.
 * - `revalidate` applies the canonical Space, scope, visibility, and grant SQL
 *   predicate. System memory stays excluded from user retrieval.
 */
export const memoryRetrievalAdapter: RetrievalDomainAdapter = {
  objectTypes: MEMORY_OBJECT_TYPES,

  async loadCanonical(db, spaceId, _objectType, objectId): Promise<CanonicalObject | null> {
    const result = await db.query<MemoryProjectionRow>(
      `SELECT id, owner_user_id, visibility, status, memory_type,
              title, content, sensitivity_level, scope_type, access_level, updated_at
         FROM memory_entries
        WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [spaceId, objectId],
    );
    const row = result.rows[0];
    if (!row || row.status !== "active" || !isMemoryRetrievalProjectable(row)) return null;
    const title = row.title ?? "";
    // The entry's whole Source lineage; one that cannot be verified is not projected, delivered or embedded.
    const sourceConnectionIds = (await lineageConnectionsById(db, spaceId, "memory", [row.id])).get(row.id);
    if (!sourceConnectionIds) return null;
    return {
      objectType: "memory_entry",
      objectId: row.id,
      title,
      slug: null,
      ownerUserId: row.owner_user_id,
      projectFolderId: null,
      visibility: row.visibility,
      status: row.status,
      objectProfile: row.memory_type,
      aliases: [],
      text: joinText([title, row.content]),
      sourceConnectionIds,
      updatedAt: memoryIsoOrNull(row.updated_at),
    };
  },

  async revalidate(db, spaceId, _objectType, objectId, viewerUserId): Promise<RevalidatedObject | null> {
    return (await revalidateMemoryMany(db, spaceId, [objectId], viewerUserId)).get(objectId) ?? null;
  },

  async revalidateMany(db, spaceId, _objectType, objectIds, viewerUserId): Promise<Map<string, RevalidatedObject>> {
    return revalidateMemoryMany(db, spaceId, objectIds, viewerUserId);
  },

  async listObjectIds(db, spaceId): Promise<RetrievalObjectRef[]> {
    const result = await db.query<{ id: string }>(
      `SELECT id FROM memory_entries
        WHERE space_id = $1
          AND status = 'active'
          AND deleted_at IS NULL
          AND ${MEMORY_RETRIEVAL_PROJECTABLE_SQL}`,
      [spaceId],
    );
    return result.rows.map((row) => ({ objectType: "memory_entry" as RetrievalObjectType, objectId: row.id }));
  },
};

/**
 * The live entries this viewer reads, each with its Source lineage now
 * (`objectSourceLineage` on the `memory` entry): later gates judge those
 * connections, not the projected ones, and an entry whose lineage cannot be
 * verified or crosses a Note the viewer does not read is dropped. On its own
 * pool the entry and its lineage are read in one snapshot, so a concurrent
 * edit never pairs the old content with the new lineage.
 */
async function revalidateMemoryMany(
  db: Queryable,
  spaceId: string,
  objectIds: readonly string[],
  viewerUserId: string,
): Promise<Map<string, RevalidatedObject>> {
  const pool = independentPoolOrNull(db);
  if (!pool) return revalidateMemorySnapshot(db, spaceId, objectIds, viewerUserId);
  return withQueryableTransaction(pool, async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    return revalidateMemorySnapshot(tx, spaceId, objectIds, viewerUserId);
  });
}

async function revalidateMemorySnapshot(
  db: Queryable,
  spaceId: string,
  objectIds: readonly string[],
  viewerUserId: string,
): Promise<Map<string, RevalidatedObject>> {
  const ids = uniqueIds(objectIds);
  if (ids.length === 0) return new Map();
  const result = await db.query<WithAccessLevel<MemoryVisibilityRow>>(
    `SELECT me.id, me.space_id, me.deleted_at, me.sensitivity_level, me.visibility,
            me.access_level, ${contentAccessLevelSql({ definition: MEMORY_DEFINITION, alias: "me", userExpr: "$3" })} AS effective_access_level,
            me.owner_user_id, me.scope_type, me.project_id, me.title, me.content
       FROM memory_entries me
      WHERE me.space_id = $1
        AND me.id = ANY($2::varchar[])
        AND me.status = 'active'
        AND me.deleted_at IS NULL
        AND ${memoryRetrievalProjectableSql("me")}
        AND ${contentReadSql("memory", "me", "$3")}
        AND ${memorySensitivityReadSql("me", "$3")}`,
    [spaceId, ids, viewerUserId],
  );
  if (!result.rows.length) return new Map();
  const lineage = await objectSourceLineage(db, spaceId, result.rows.map(row => ({ resource_type: "memory", id: row.id })));
  const notes = [...new Set([...lineage.values()].flatMap(found => found?.notes ?? []))];
  const readableNotes = notes.length ? await noteCaptureReadableTargets(db, spaceId, "note", notes, { viewerUserId }) : new Set<string>();
  const rows = new Map<string, RevalidatedObject>();
  for (const row of result.rows) {
    const found = lineage.get(`memory:${row.id}`);
    if (!found || !found.notes.every(note => readableNotes.has(note))) continue;
    rows.set(row.id, {
      title: row.title ?? "",
      text: shouldRedactMemoryContent(row, viewerUserId) ? null : row.content,
      sourceConnectionIds: found.connections,
    });
  }
  return rows;
}

/**
 * Process-wide registry with only the Memory adapter registered. Memory keeps a
 * separate registry from Knowledge so the memory retrieval surface (create-safety,
 * reindex) can never resolve Knowledge objects, and vice versa.
 */
export const memoryRetrievalRegistry = new RetrievalRegistry();
memoryRetrievalRegistry.register(memoryRetrievalAdapter);

function joinText(parts: Array<string | null>): string {
  return parts
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .join("\n");
}

/** Normalize a pg timestamptz (Date or string) to an ISO string, or null. */
function memoryIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function isMemoryRetrievalProjectable(row: MemoryProjectableFields): boolean {
  return row.scope_type !== "agent"
    && isContentVisibility(row.visibility)
    && isContentAccessLevel(row.access_level);
}

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => id.length > 0))];
}
