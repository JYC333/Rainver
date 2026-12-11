import { FOCUS_AREA_NAME_MAX_LENGTH, isFocusAreaNameTooLong } from '@rainver/protocol';
import {lockActivePerson} from '../access/activePerson.js';
import {lockSourceRetrievalRelease} from '../sources/retrievalReleaseLocks.js';
import { randomUUID } from "node:crypto";
import { contentReadSql, projectListAccessSql } from "../access/contentAccessSql.js";
import { assertProjectWriter } from "../projects/access.js";
import {
  isUniqueViolation,
  withQueryableTransaction,
  HttpError,
  optionalString,
  requiredString,
  type Queryable,
  type SpaceUserIdentity,
} from "../routeUtils/common.js";

/**
 * Focus areas classify existing rows. The contents page uses the Project list's
 * metadata predicate and the object's own content predicate. See ADR 0015.
 */

export interface FocusArea {
  id: string;
  space_id: string;
  owner_user_id: string | null;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export interface FocusAreaContents {
  projects: Array<{ id: string; name: string; status: string }>;
  objects: Array<{ id: string; object_type: string; title: string | null }>;
  /** Continue each list on its own; `null` once that list is complete. */
  projects_next_cursor: string | null;
  objects_next_cursor: string | null;
}

export interface FocusAreaContentsQuery {
  projectsCursor?: string;
  objectsCursor?: string;
  limit?: number;
}

export const FOCUS_AREA_CONTENTS_PAGE_SIZE = 100;
export const FOCUS_AREA_CONTENTS_MAX_PAGE_SIZE = 200;

type ProjectCursor = { area: string; list: "projects"; name: string; id: string };
type ObjectCursor = { area: string; list: "objects"; at: string; id: string };

type FocusAreaObjectRow = FocusAreaContents["objects"][number] & { cursor_at: string };

const FOCUS_AREA_MODEL_SCAN_BATCH = 50;
const FOCUS_AREA_MODEL_SCAN_LIMIT = 4 * FOCUS_AREA_CONTENTS_MAX_PAGE_SIZE;

function objectOut({ id, object_type, title }: FocusAreaObjectRow): FocusAreaContents["objects"][number] {
  return { id, object_type, title };
}

function objectCursor(area: string, row: FocusAreaObjectRow): ObjectCursor {
  return { area, list: "objects", at: row.cursor_at, id: row.id };
}

function encodeCursor(cursor: ProjectCursor | ObjectCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

/**
 * A malformed or foreign cursor is refused rather than read as "first page":
 * silently restarting would make "load more" repeat page one forever.
 */
function decodeCursor<T extends ProjectCursor | ObjectCursor>(
  value: string | undefined,
  area: string,
  list: T["list"],
): T | null {
  if (value === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new HttpError(422, "Invalid contents cursor");
  }
  const cursor = parsed as Record<string, unknown> | null;
  const key = list === "projects" ? "name" : "at";
  if (
    typeof cursor !== "object" || cursor === null
    || typeof cursor.id !== "string" || typeof cursor[key] !== "string"
  ) {
    throw new HttpError(422, "Invalid contents cursor");
  }
  if (cursor.area !== area || cursor.list !== list) {
    throw new HttpError(422, "Cursor belongs to another contents list");
  }
  return cursor as T;
}

interface FocusAreaRow {
  id: string;
  space_id: string;
  owner_user_id: string | null;
  name: string;
  description: string | null;
  created_at: unknown;
  updated_at: unknown;
  archived_at: unknown;
}

const COLUMNS = "id, space_id, owner_user_id, name, description, created_at, updated_at, archived_at";

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value ?? "");
}

function toOut(row: FocusAreaRow): FocusArea {
  return {
    id: row.id,
    space_id: row.space_id,
    owner_user_id: row.owner_user_id,
    name: row.name,
    description: row.description,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    archived_at: row.archived_at === null ? null : iso(row.archived_at),
  };
}

export class FocusAreaArchivedError extends HttpError {}

export class FocusAreaService {
  constructor(private readonly db: Queryable) {}

  async list(identity: SpaceUserIdentity, includeArchived: boolean): Promise<FocusArea[]> {
    const rows = await this.db.query<FocusAreaRow>(
      `SELECT ${COLUMNS} FROM focus_areas
        WHERE space_id = $1 ${includeArchived ? "" : "AND archived_at IS NULL"}
        ORDER BY name ASC`,
      [identity.spaceId],
    );
    return rows.rows.map(toOut);
  }

  async get(identity: SpaceUserIdentity, id: string): Promise<FocusArea> {
    const rows = await this.db.query<FocusAreaRow>(
      `SELECT ${COLUMNS} FROM focus_areas WHERE space_id = $1 AND id = $2`,
      [identity.spaceId, id],
    );
    const row = rows.rows[0];
    if (!row) throw new HttpError(404, "Focus area not found");
    return toOut(row);
  }

  async create(identity: SpaceUserIdentity, body: Record<string, unknown>): Promise<FocusArea> {
    return withQueryableTransaction(this.db,db=>new FocusAreaService(db).createIn(identity,body));
  }

  private async createIn(identity: SpaceUserIdentity, body: Record<string, unknown>): Promise<FocusArea> {
    await lockActivePerson(this.db,identity.spaceId,identity.userId);
    const name = requiredString(body.name, "name");
    if (isFocusAreaNameTooLong(name)) {
      throw new HttpError(422, `Name must be at most ${FOCUS_AREA_NAME_MAX_LENGTH} characters`);
    }
    const now = new Date().toISOString();
    try {
      const rows = await this.db.query<FocusAreaRow>(
        `INSERT INTO focus_areas (id, space_id, owner_user_id, name, description, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6)
         RETURNING ${COLUMNS}`,
        [randomUUID(), identity.spaceId, identity.userId, name, optionalString(body.description), now],
      );
      return toOut(rows.rows[0]!);
    } catch (error) {
      if (isUniqueViolation(error)) throw new HttpError(409, "A focus area with that name already exists");
      throw error;
    }
  }

  async update(identity: SpaceUserIdentity, id: string, body: Record<string, unknown>): Promise<FocusArea> {
    return withQueryableTransaction(this.db,db=>new FocusAreaService(db).updateIn(identity,id,body));
  }

  private async updateIn(identity: SpaceUserIdentity, id: string, body: Record<string, unknown>): Promise<FocusArea> {
    await lockActivePerson(this.db,identity.spaceId,identity.userId);
    await this.db.query("SELECT id FROM focus_areas WHERE space_id=$1 AND id=$2 FOR UPDATE",[identity.spaceId,id]);
    const current = await this.get(identity, id);
    // Anyone in the Space may read an area; only whoever created it may rename
    // it. Do not let another member rename it. They could take the name they
    // wanted, because the active-name index is unique per Space.
    if (current.owner_user_id !== null && current.owner_user_id !== identity.userId) {
      throw new HttpError(403, "Only the focus area's owner can change it");
    }
    const name = body.name === undefined ? current.name : requiredString(body.name, "name");
    if (isFocusAreaNameTooLong(name)) {
      throw new HttpError(422, `Name must be at most ${FOCUS_AREA_NAME_MAX_LENGTH} characters`);
    }
    const description = body.description === undefined ? current.description : optionalString(body.description);
    try {
      const rows = await this.db.query<FocusAreaRow>(
        `UPDATE focus_areas SET name = $3, description = $4, updated_at = $5
          WHERE space_id = $1 AND id = $2
          RETURNING ${COLUMNS}`,
        [identity.spaceId, id, name, description, new Date().toISOString()],
      );
      return toOut(rows.rows[0]!);
    } catch (error) {
      if (isUniqueViolation(error)) throw new HttpError(409, "A focus area with that name already exists");
      throw error;
    }
  }

  /** Filing into an archived area would hide the content behind a hidden bucket. */
  private async requireActive(identity: SpaceUserIdentity, id: string): Promise<void> {
    const area = await this.get(identity, id);
    if (area.archived_at !== null) throw new HttpError(409, "Focus area is archived");
  }

  /**
   * What points at this area, filtered by the reader's own access. A focus area
   * grants nothing: content the reader could not otherwise see does not appear
   * here, and content they can see is listed whoever classified it.
   *
   * Each list is keyset-paged inside its unchanged read predicate, so a page
   * boundary never decides visibility; `id` breaks ties so no row is skipped
   * or repeated between pages.
   */
  async contents(
    identity: SpaceUserIdentity,
    id: string,
    query: FocusAreaContentsQuery = {},
  ): Promise<FocusAreaContents> {
    await this.get(identity, id);
    const limit = query.limit ?? FOCUS_AREA_CONTENTS_PAGE_SIZE;
    if (!Number.isInteger(limit) || limit < 1 || limit > FOCUS_AREA_CONTENTS_MAX_PAGE_SIZE) {
      throw new HttpError(422, `limit must be between 1 and ${FOCUS_AREA_CONTENTS_MAX_PAGE_SIZE}`);
    }
    const projectsAfter = decodeCursor<ProjectCursor>(query.projectsCursor, id, "projects");
    const objectsAfter = decodeCursor<ObjectCursor>(query.objectsCursor, id, "objects");
    const projects = await this.db.query<{ id: string; name: string; status: string }>(
      `SELECT p.id, p.name, p.status
         FROM projects p
        WHERE p.space_id = $1 AND p.focus_area_id = $2 AND p.deleted_at IS NULL
          AND ${projectListAccessSql("p.space_id", "p.id", "$3")}
          AND ($4::text IS NULL OR (p.name::text, p.id::text) > ($4::text, $5::text))
        ORDER BY p.name::text ASC, p.id::text ASC
        LIMIT $6::int`,
      [identity.spaceId, id, identity.userId, projectsAfter?.name ?? null, projectsAfter?.id ?? null, limit + 1],
    );
    const objects = await this.objectRows(identity, id, objectsAfter, limit + 1);
    const projectPage = projects.rows.slice(0, limit);
    const objectPage = objects.slice(0, limit);
    const lastProject = projectPage.at(-1);
    const lastObject = objectPage.at(-1);
    return {
      projects: projectPage,
      objects: objectPage.map(objectOut),
      projects_next_cursor: projects.rows.length > limit && lastProject
        ? encodeCursor({ area: id, list: "projects", name: lastProject.name, id: lastProject.id })
        : null,
      objects_next_cursor: objects.length > limit && lastObject
        ? encodeCursor(objectCursor(id, lastObject))
        : null,
    };
  }
  /**
   * Model pagination uses the same object ACL and ordering as the browser.
   * The release callback judges candidates in the launch's snapshot; judging
   * delivers nothing, so a candidate it skips and the probe row read past the
   * page (`limit + 1`) are not logged, attributed or recorded as a Source
   * dependency of the model context — only the delivered page is, when the
   * whole result is released. The cursor is the probe's only trace: it says
   * that a releasable successor exists in this same Space (already consulted
   * by the page), and is anchored at the last delivered object, so it never
   * identifies a skipped or probed row.
   */
  async modelObjects(
    identity: SpaceUserIdentity,
    id: string,
    query: FocusAreaContentsQuery,
    canRelease: (rows: FocusAreaContents["objects"]) => Promise<readonly boolean[]>,
  ): Promise<Pick<FocusAreaContents, "objects" | "objects_next_cursor">> {
    const limit = query.limit ?? FOCUS_AREA_CONTENTS_PAGE_SIZE;
    let after = decodeCursor<ObjectCursor>(query.objectsCursor, id, "objects");
    const released: FocusAreaObjectRow[] = [];
    for (let remaining = FOCUS_AREA_MODEL_SCAN_LIMIT; remaining > 0;) {
      const batchSize = Math.min(FOCUS_AREA_MODEL_SCAN_BATCH, remaining);
      const batch = await this.objectRows(identity, id, after, batchSize);
      const last = batch.at(-1);
      if (!last) break;
      const allowed = await canRelease(batch.map(objectOut));
      for (const [index, row] of batch.entries()) {
        if (allowed[index]) released.push(row);
        if (released.length > limit) {
          return {
            objects: released.slice(0, limit).map(objectOut),
            objects_next_cursor: encodeCursor(objectCursor(id, released[limit - 1]!)),
          };
        }
      }
      if (batch.length < batchSize) break;
      remaining -= batch.length;
      after = objectCursor(id, last);
    }
    return { objects: released.map(objectOut), objects_next_cursor: null };
  }

  private async objectRows(identity: SpaceUserIdentity, id: string, objectsAfter: ObjectCursor | null, limit: number) {
    const { rows } = await this.db.query<FocusAreaObjectRow>(
      // The cursor keeps the column's own precision; a JS Date would truncate
      // it to milliseconds and skip rows sharing that millisecond.
      `SELECT o.id, o.object_type, o.title, o.updated_at::text AS cursor_at
         FROM space_objects o
        WHERE o.space_id = $1 AND o.focus_area_id = $2 AND o.deleted_at IS NULL
          AND ${contentReadSql("space_object", "o", "$3")}
          AND ($4::timestamptz IS NULL OR (o.updated_at, o.id::text) < ($4::timestamptz, $5::text))
        ORDER BY o.updated_at DESC, o.id::text DESC
        LIMIT $6::int`,
      [identity.spaceId, id, identity.userId, objectsAfter?.at ?? null, objectsAfter?.id ?? null, limit],
    );
    return rows;
  }

  /**
   * Classifying content is an owner's act. There is no general write guard for
   * `space_objects`, and inventing one for a classification would be inventing
   * a permission model this concept explicitly does not have (ADR 0015) — so
   * the narrow, already-true rule applies: the owner classifies.
   */
  async setObjectFocusArea(
    identity: SpaceUserIdentity,
    objectId: string,
    focusAreaId: string | null,
  ): Promise<void> {
    return withQueryableTransaction(this.db,async db=>{
      const service=new FocusAreaService(db);
      await service.authorizeObjectClassification(identity,objectId,focusAreaId);
      await db.query(`UPDATE space_objects SET focus_area_id=$3 WHERE id=$1 AND space_id=$2`,[objectId,identity.spaceId,focusAreaId]);
    });
  }

  async authorizeObjectClassification(identity:SpaceUserIdentity,objectId:string,focusAreaId:string|null):Promise<void> {
    const refs=[{object_type:'space_object' as const,object_id:objectId}];
    await lockSourceRetrievalRelease(this.db,identity.spaceId,identity.userId,refs,[],undefined,[],[],refs);
    await this.authorizeProjectClassification(identity,focusAreaId);
    const writable=await this.db.query(`SELECT o.id FROM space_objects o
      WHERE o.id=$1 AND o.space_id=$2 AND o.deleted_at IS NULL
      AND (o.owner_user_id=$3 OR o.owner_user_id IS NULL)
      AND ${contentReadSql("space_object","o","$3",{includeOversight:false})}`,[objectId,identity.spaceId,identity.userId]);
    if(!writable.rows[0])throw new HttpError(404,'Object not found or not yours to classify');
  }

  /** Stable classification admission shared by mutation and receipt replay. */
  async authorizeProjectClassification(identity: SpaceUserIdentity, focusAreaId: string | null): Promise<void> {
    if (focusAreaId === null) return;
    const row = await this.db.query<{archived_at: unknown}>('SELECT archived_at FROM focus_areas WHERE id=$1 AND space_id=$2 FOR SHARE', [focusAreaId,identity.spaceId]);
    if (!row.rows[0]) throw new HttpError(404, 'Focus area not found');
    if (row.rows[0].archived_at !== null) throw new FocusAreaArchivedError(409, 'Focus area is archived');
  }

  async setProjectFocusArea(
    identity: SpaceUserIdentity,
    projectId: string,
    focusAreaId: string | null,
  ): Promise<void> {
    if (focusAreaId !== null) await this.requireActive(identity, focusAreaId);
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    await this.db.query(
      `UPDATE projects SET focus_area_id = $3 WHERE id = $1 AND space_id = $2`,
      [projectId, identity.spaceId, focusAreaId],
    );
  }
}
