import type { Queryable } from "../routeUtils/common.js";
import { projectReadAccessSql, roomConversationReadAccessSql, roomRunReadAccessSql } from "./contentAccessSql.js";

/**
 * What one person read in one Space through its Projects and Rooms when its
 * rows reached someone else (a model), each read by its **grant generation**:
 *
 * - `space`: the person's Space membership row (`id`, `updated_at`).
 * - `projects`: every Project they read, by how — their `project_members` row
 *   (`id`, `created_at`: removal deletes it, so a later re-add is a new row),
 *   ownership, or a Personal Space.
 * - `rooms`: every Room they read in those Projects — the mainline (read
 *   through its Project) or a limited Room by their roster row (`id`,
 *   `updated_at`: removal and re-invitation both change it).
 * - `runs`: the Room-backed Runs whose outputs were actually released. Each is
 *   rechecked by its own gate (`roomRunReadAccessSql`), which includes the
 *   conversation's frozen audience: a re-invitation without history keeps an
 *   earlier conversation out of reach even where the Room is readable again.
 *
 * Equality, not mere readability, is what a resume requires: a revocation
 * followed by a re-grant changes the generation, so a vendor session holding
 * rows released under the earlier grant is retired rather than continued.
 */
export interface ReaderAuthority {
  space: string;
  projects: Record<string, string>;
  rooms: Record<string, string>;
  runs: string[];
}

/** The stored form's version; an authority without it (ids only) was written before generations and is never resumed. */
const VERSION = 2;

/** Pointer types whose own Run (by column) gates their content as a Room-backed Run output. */
const RUN_OUTPUT: Readonly<Record<string, { table: string; column: string }>> = {
  run: { table: "runs", column: "id" },
  proposal: { table: "proposals", column: "created_by_run_id" },
  artifact: { table: "artifacts", column: "run_id" },
  task_evaluation: { table: "task_evaluations", column: "run_id" },
  run_evaluation: { table: "run_evaluations", column: "run_id" },
};

/**
 * Pins what a person reads in one Space through its Projects and Rooms, for a
 * decision that hands content of that Space to someone else (a model): every
 * Project the person reads (`projectReadAccessSql`) and every Room they read
 * in those Projects (`roomConversationReadAccessSql`: the mainline, or a
 * limited Room's active roster), with their generations, and the Room-backed
 * Runs behind `released` (the released rows' pointers). Locked `FOR SHARE` in
 * the Room lock order — Project rows, then the person's `project_members`
 * rows, then Room rows, then their `room_user_members` rows — until the
 * caller's transaction ends. Only the person's own readable Projects and
 * Rooms are locked: no other Room, conversation or person's row of the Space.
 *
 * A Project membership writer takes the Project `FOR NO KEY UPDATE`
 * (`lockProjectAudienceForChange`) and a Room roster or status writer the Room
 * row, so a revocation either committed before these locks or waits for the
 * caller's commit. Under `REPEATABLE READ` a revocation committed after the
 * caller's snapshot changed one of these rows, so the lock fails with `40001`
 * and the caller's read runs again on a snapshot that sees it.
 */
export async function pinReaderAuthority(
  db: Queryable, spaceId: string, userId: string, released: ReadonlyArray<{ resource_type: string; id: string }> = [],
  scope?: { projectId: string | null; roomId: string | null },
): Promise<ReaderAuthority> {
  const projectIds = scope ? (scope.projectId ? [scope.projectId] : []) : (await readableProjects(db, spaceId, userId)).map(row => row.id);
  await lockProjects(db, spaceId, userId, projectIds);
  const roomIds = scope ? (scope.roomId ? [scope.roomId] : []) : (await readableRooms(db, spaceId, userId, projectIds)).map(row => row.id);
  await lockRooms(db, spaceId, userId, roomIds);
  // Read again under the locks: a row locked after the snapshot changed has already failed the lock.
  return {
    space: await spaceGeneration(db, spaceId, userId) ?? "",
    projects: generations(await readableProjects(db, spaceId, userId, projectIds)),
    rooms: generations(await readableRooms(db, spaceId, userId, projectIds, roomIds)),
    runs: await releasedRoomRuns(db, spaceId, released),
  };
}

/**
 * The Projects of one Space the person reads (`projectReadAccessSql`), by id: those `pinReaderAuthority` locks. A model
 * release in a Space whose authority it pins later takes them first (`lockReaderProjectMembers` after them), before any
 * Source row, as a Project writer that goes on to write Source rows takes its Project first (the Project triage writer's
 * `lockActiveProjectForMutation`, then a materialized document's `sources` record): neither then waits on the other's
 * second lock while holding its first.
 */
export async function readableProjectIds(db: Queryable, spaceId: string, userId: string): Promise<string[]> {
  return (await readableProjects(db, spaceId, userId)).map(row => row.id).sort();
}

/** The person's `project_members` rows of these Projects, `FOR SHARE` in id order: `pinReaderAuthority`'s second lock. */
export async function lockReaderProjectMembers(db: Queryable, spaceId: string, userId: string, projects: readonly string[]) {
  if (!projects.length) return;
  await db.query(
    "SELECT id FROM project_members WHERE space_id=$1 AND project_id=ANY($2::varchar[]) AND user_id=$3 ORDER BY id FOR SHARE",
    [spaceId, projects, userId],
  );
}

/**
 * The Rooms the person reads in these Projects (`readableRooms`) and their own Room member rows, `FOR SHARE` in id
 * order: `pinReaderAuthority`'s third lock, taken by a model release right after its Projects
 * (`lockReaderProjectMembers`) and before any Run, so it takes Project → Room → Run as every Room writer does that
 * goes on to a Run ("Continue anyway": the Room, then every held Run of its conversation `FOR UPDATE`).
 */
export async function lockReaderRooms(db: Queryable, spaceId: string, userId: string, projects: readonly string[]) {
  await lockRooms(db, spaceId, userId, (await readableRooms(db, spaceId, userId, projects)).map(row => row.id));
}

/**
 * Whether the person still reads every Project, Room and Run of `held` under
 * the same grants. With `lock`, the same rows are pinned first in the same
 * order, so a revocation commits before the answer or after the caller's
 * commit; ask it in a later statement of a `READ COMMITTED` transaction, as
 * the bind does.
 */
export async function readerAuthorityHeld(
  db: Queryable, spaceId: string, userId: string, held: ReaderAuthority, lock: boolean,
): Promise<boolean> {
  const projectIds = Object.keys(held.projects).sort(), roomIds = Object.keys(held.rooms).sort();
  if (lock) {
    await lockProjects(db, spaceId, userId, projectIds);
    await lockRooms(db, spaceId, userId, roomIds);
  }
  if (await spaceGeneration(db, spaceId, userId) !== held.space) return false;
  const same = (current: Array<{ id: string; generation: string }>, pinned: Record<string, string>) =>
    current.length === Object.keys(pinned).length && current.every(row => pinned[row.id] === row.generation);
  if (!same(await readableProjects(db, spaceId, userId, projectIds), held.projects)) return false;
  if (!same(await readableRooms(db, spaceId, userId, projectIds, roomIds), held.rooms)) return false;
  if (!held.runs.length) return true;
  const runs = await db.query<{ id: string }>(
    `SELECT run.id FROM runs run WHERE run.space_id=$1 AND run.id=ANY($2::varchar[])
        AND ${roomRunReadAccessSql("run.id", "run.space_id", "$3")}`,
    [spaceId, held.runs, userId],
  );
  return runs.rows.length === new Set(held.runs).size;
}

/** The stored form of an authority. */
export function serializeReaderAuthority(authority: ReaderAuthority): Record<string, unknown> {
  return { version: VERSION, ...authority };
}

/**
 * A stored authority as written by {@link serializeReaderAuthority}, or null
 * when it is not one — including one written before generations were kept,
 * which can never be shown to rest on the grants that hold now.
 */
export function parseReaderAuthority(value: unknown): ReaderAuthority | null {
  const record = isRecord(value) ? value : null;
  if (record?.version !== VERSION || typeof record.space !== "string" || !record.space) return null;
  const map = (entry: unknown) => isRecord(entry) && Object.values(entry).every(item => typeof item === "string" && item.length > 0)
    ? entry as Record<string, string> : null;
  const projects = map(record.projects), rooms = map(record.rooms);
  const runs = Array.isArray(record.runs) && record.runs.every(id => typeof id === "string") ? record.runs as string[] : null;
  return projects && rooms && runs ? { space: record.space, projects, rooms, runs } : null;
}

/**
 * Two authorities of one Space together, or null when they disagree: a grant
 * pinned again under another generation (revoked and granted again while
 * the same context was kept) cannot be judged by either, so the context
 * that holds both is never resumed.
 */
export function mergeReaderAuthority(a: ReaderAuthority | null, b: ReaderAuthority): ReaderAuthority | null {
  if (!a) return b;
  if (a.space !== b.space) return null;
  const merged = (x: Record<string, string>, y: Record<string, string>) => {
    for (const [id, generation] of Object.entries(y)) if (x[id] !== undefined && x[id] !== generation) return null;
    return Object.fromEntries(Object.entries({ ...x, ...y }).sort(([p], [q]) => p.localeCompare(q)));
  };
  const projects = merged(a.projects, b.projects), rooms = merged(a.rooms, b.rooms);
  if (!projects || !rooms) return null;
  return { space: a.space, projects, rooms, runs: [...new Set([...a.runs, ...b.runs])].sort() };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const generations = (rows: Array<{ id: string; generation: string }>) =>
  Object.fromEntries(rows.map(row => [row.id, row.generation]));

async function spaceGeneration(db: Queryable, spaceId: string, userId: string) {
  return (await db.query<{ generation: string }>(
    `SELECT id || '@' || updated_at::text AS generation FROM space_memberships
      WHERE space_id=$1 AND user_id=$2 AND status='active' ORDER BY id LIMIT 1`,
    [spaceId, userId],
  )).rows[0]?.generation ?? null;
}

async function readableProjects(db: Queryable, spaceId: string, userId: string, only?: readonly string[]) {
  if (only && !only.length) return [];
  return (await db.query<{ id: string; generation: string }>(
    `SELECT project.id,
            concat_ws('|',
              CASE WHEN project_space.type='personal' THEN 'personal' END,
              CASE WHEN project.owner_user_id=$2 THEN 'owner' END,
              (SELECT member.id || '@' || member.created_at::text FROM project_members member
                WHERE member.space_id=project.space_id AND member.project_id=project.id
                  AND member.user_id=$2 AND member.status='active' ORDER BY member.id LIMIT 1)) AS generation
       FROM projects project JOIN spaces project_space ON project_space.id=project.space_id
      WHERE project.space_id=$1 AND ($3::varchar[] IS NULL OR project.id=ANY($3::varchar[]))
        AND ${projectReadAccessSql("project.space_id", "project.id", "$2")}
      ORDER BY project.id`,
    [spaceId, userId, only ?? null],
  )).rows;
}

async function readableRooms(db: Queryable, spaceId: string, userId: string, projects: readonly string[], only?: readonly string[]) {
  if (!projects.length || (only && !only.length)) return [];
  return (await db.query<{ id: string; generation: string }>(
    `SELECT room.id,
            CASE WHEN room.is_mainline THEN 'mainline' ELSE
              (SELECT member.id || '@' || member.updated_at::text FROM room_user_members member
                WHERE member.space_id=room.space_id AND member.room_id=room.id
                  AND member.user_id=$2 AND member.status='active' ORDER BY member.id LIMIT 1) END AS generation
       FROM rooms room
      WHERE room.space_id=$1 AND room.project_id=ANY($3::varchar[]) AND room.status='active'
        AND ($4::varchar[] IS NULL OR room.id=ANY($4::varchar[]))
        AND ${roomConversationReadAccessSql("room.space_id", "room.id", "$2")}
      ORDER BY room.id`,
    [spaceId, userId, projects, only ?? null],
  )).rows;
}

/** The Room-backed Runs (a Room conversation or a Room's Run group) whose outputs `released` names. */
async function releasedRoomRuns(db: Queryable, spaceId: string, released: ReadonlyArray<{ resource_type: string; id: string }>) {
  const runIds = new Set<string>();
  for (const [type, { table, column }] of Object.entries(RUN_OUTPUT)) {
    const ids = [...new Set(released.filter(pointer => pointer.resource_type === type).map(pointer => pointer.id))];
    if (!ids.length) continue;
    const rows = await db.query<{ run_id: string | null }>(
      `SELECT ${column} AS run_id FROM ${table} WHERE space_id=$1 AND id=ANY($2::varchar[])`, [spaceId, ids]);
    for (const row of rows.rows) if (row.run_id) runIds.add(row.run_id);
  }
  if (!runIds.size) return [];
  return (await db.query<{ id: string }>(
    `SELECT run.id FROM runs run
       LEFT JOIN agent_run_groups run_group ON run_group.id=run.run_group_id AND run_group.space_id=run.space_id
       LEFT JOIN sessions run_session ON run_session.id=run.session_id AND run_session.space_id=run.space_id
      WHERE run.space_id=$1 AND run.id=ANY($2::varchar[])
        AND COALESCE(run_group.room_id, run_session.room_id) IS NOT NULL
      ORDER BY run.id`,
    [spaceId, [...runIds]],
  )).rows.map(row => row.id);
}

async function lockProjects(db: Queryable, spaceId: string, userId: string, projects: readonly string[]) {
  if (!projects.length) return;
  await db.query("SELECT id FROM projects WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, projects]);
  await lockReaderProjectMembers(db, spaceId, userId, projects);
}

async function lockRooms(db: Queryable, spaceId: string, userId: string, rooms: readonly string[]) {
  if (!rooms.length) return;
  await db.query("SELECT id FROM rooms WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, rooms]);
  await db.query(
    "SELECT id FROM room_user_members WHERE space_id=$1 AND room_id=ANY($2::varchar[]) AND user_id=$3 ORDER BY id FOR SHARE",
    [spaceId, rooms, userId],
  );
}
