/**
 * Information Center writers and the live Project supply projection.
 *
 * Topic relations are the person's own organisation: pointer pairs re-checked on
 * every read, never authority over either topic. A supply grant is the topic
 * owner's explicit, revocable authorization; what it supplies is computed at
 * read time from current goal membership, the grant's conditions and current
 * authority, so nothing is copied and revocation stops supply at once. A grant
 * never carries bodies, annotations, reading state or credentials.
 */
import { randomUUID } from "node:crypto";
import type { InformationProjectSupplyList, InformationSupplyConditions, InformationSupplyGrant, InformationTopicRef, InformationTopicRelationKind } from "@rainver/protocol";
import { projectReadAccessSql } from "../access/contentAccessSql.js";
import { canReadProject, canWriteProject } from "../projects/access.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { goalItemReadableSql, goalVisibleSql } from "../sources/goals/itemVisibility.js";
import { GOAL_MEMBERSHIP_SQL } from "../sources/goals/membership.js";

export interface RelationRow {
  id: string; kind: InformationTopicRelationKind; status: "active" | "revoked"; reason: string | null;
  created_by: "person" | "agent"; revoked_by: "person" | "agent" | null;
  from_space_id: string; from_goal_id: string; to_space_id: string; to_goal_id: string;
  created_at: string; revoked_at: string | null; owner_user_id: string;
}
const RELATION_COLUMNS = `id,kind,status,reason,created_by,revoked_by,from_space_id,from_goal_id,to_space_id,to_goal_id,owner_user_id,created_at::text AS created_at,revoked_at::text AS revoked_at`;

export async function relationRows(db: Queryable, userId: string, history = false): Promise<RelationRow[]> {
  return (await db.query<RelationRow>(
    `SELECT ${RELATION_COLUMNS} FROM information_topic_relations WHERE owner_user_id=$1 AND ($2::boolean OR status='active') ORDER BY created_at DESC, id DESC LIMIT 500`,
    [userId, history])).rows;
}

const err = (status: number, code: string, message: string) => new HttpError(status, message, { error: code, code });

/** The goal when the person currently reads it in its Space (active membership and the goal's own read rule). */
export async function readableGoal(db: Queryable, userId: string, ref: InformationTopicRef, lock = false) {
  return (await db.query<{ id: string; space_id: string; owner_user_id: string; project_id: string | null; status: string }>(
    `SELECT g.id,g.space_id,g.owner_user_id,g.project_id,g.status FROM source_goals g
       JOIN space_memberships m ON m.space_id=g.space_id AND m.user_id=$3 AND m.status='active'
       JOIN users owner ON owner.id=g.owner_user_id AND owner.status='active'
      WHERE g.space_id=$1 AND g.id=$2 AND ${goalVisibleSql("g", "$3")} ${lock ? "FOR SHARE OF g" : ""}`,
    [ref.space_id, ref.goal_id, userId])).rows[0];
}

export async function createRelation(db: Queryable, input: {
  userId: string; personalSpaceId: string; kind: InformationTopicRelationKind; from: InformationTopicRef; to: InformationTopicRef;
  reason?: string; createdBy: "person" | "agent"; runId?: string | null;
}): Promise<RelationRow> {
  if (input.from.goal_id === input.to.goal_id) throw err(422, "information_relation_same_topic", "A topic cannot be related to itself");
  // Lock in a stable order so two concurrent relations of the same pair serialize.
  const [first, second] = [input.from, input.to].sort((a, b) => (a.goal_id < b.goal_id ? -1 : 1));
  const a = await readableGoal(db, input.userId, first!, true);
  const b = await readableGoal(db, input.userId, second!, true);
  if (!a || !b) throw new HttpError(404, "Followed topic not found");
  await db.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [input.userId]);
  const active = await relationRows(db, input.userId);
  const same = active.find(r => r.kind === input.kind && r.from_goal_id === input.from.goal_id && r.to_goal_id === input.to.goal_id);
  if (same) return same;
  if (input.kind !== "related" && active.some(r => r.kind === input.kind && r.from_goal_id === input.to.goal_id && r.to_goal_id === input.from.goal_id)) {
    throw err(409, "information_relation_cycle", "The opposite relation already exists");
  }
  if (input.kind === "merged_into") {
    if (active.some(r => r.kind === "merged_into" && r.from_goal_id === input.from.goal_id)) throw err(409, "information_relation_already_merged", "This topic is already merged into another; undo that merge first");
    if (active.some(r => r.kind === "merged_into" && r.from_goal_id === input.to.goal_id)) throw err(409, "information_relation_target_merged", "The target topic is itself merged into another");
  }
  if (input.kind === "subtopic" && hasPath(active.filter(r => r.kind === "subtopic"), input.to.goal_id, input.from.goal_id)) {
    throw err(409, "information_relation_cycle", "That would make a topic its own subtopic");
  }
  const row = (await db.query<RelationRow>(
    `INSERT INTO information_topic_relations (id,space_id,owner_user_id,kind,from_space_id,from_goal_id,to_space_id,to_goal_id,reason,created_by,created_run_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${RELATION_COLUMNS}`,
    [randomUUID(), input.personalSpaceId, input.userId, input.kind, input.from.space_id, input.from.goal_id, input.to.space_id, input.to.goal_id,
      input.reason ?? null, input.createdBy, input.runId ?? null])).rows[0]!;
  return row;
}

/** Is `to` reachable from `from` over the given edges (child -> parent)? */
function hasPath(edges: RelationRow[], from: string, to: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const node = stack.pop()!;
    if (node === to) return true;
    if (seen.has(node)) continue;
    seen.add(node);
    for (const edge of edges) if (edge.from_goal_id === node) stack.push(edge.to_goal_id);
  }
  return false;
}

/** Undo: the row stays as history. Only the owner; the topics need not be readable any more (undo is always allowed). */
export async function revokeRelation(db: Queryable, userId: string, relationId: string, revokedBy: "person" | "agent"): Promise<RelationRow> {
  const row = (await db.query<RelationRow>(`SELECT ${RELATION_COLUMNS} FROM information_topic_relations WHERE id=$1 AND owner_user_id=$2 FOR UPDATE`, [relationId, userId])).rows[0];
  if (!row) throw new HttpError(404, "Relation not found");
  if (row.status === "revoked") return row;
  return (await db.query<RelationRow>(
    `UPDATE information_topic_relations SET status='revoked',revoked_at=now(),revoked_by=$2 WHERE id=$1 RETURNING ${RELATION_COLUMNS}`,
    [relationId, revokedBy])).rows[0]!;
}

export interface SupplyGrantRow {
  id: string; space_id: string; owner_user_id: string; goal_id: string; target_project_id: string;
  conditions_json: InformationSupplyConditions; status: "active" | "revoked"; created_at: string; revoked_at: string | null;
}
const GRANT_COLUMNS = `id,space_id,owner_user_id,goal_id,target_project_id,conditions_json,status,created_at::text AS created_at,revoked_at::text AS revoked_at`;

export async function supplyGrantsFor(db: Queryable, userId: string, goalIds: string[]): Promise<SupplyGrantRow[]> {
  if (!goalIds.length) return [];
  return (await db.query<SupplyGrantRow>(
    `SELECT ${GRANT_COLUMNS} FROM information_supply_grants WHERE owner_user_id=$1 AND goal_id=ANY($2::varchar[]) ORDER BY created_at DESC, id DESC LIMIT 200`,
    [userId, goalIds])).rows;
}

/**
 * A Source whose material its owner may explicitly let a topic supply: the
 * grant owner owns it and is its consent owner, it holds no credential, it is
 * live, and its consent names its data subjects (a missing or malformed list
 * proves nothing and refuses) with nobody but the owner among them. Having no
 * credential alone never makes a Source shareable: the owner must also list it
 * in the grant, and every current Project reader must already read each item.
 */
export function shareableSourceSql(sc: string, owner: string): string {
  return `(${sc}.credential_id IS NULL AND ${sc}.deleted_at IS NULL AND ${sc}.status<>'archived'
    AND ${sc}.owner_user_id=${owner} AND ${sc}.consent_json->>'owner_user_id'=${owner}
    AND jsonb_typeof(${sc}.consent_json->'subject_user_ids')='array'
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${sc}.consent_json->'subject_user_ids') subject(user_id) WHERE subject.user_id<>${owner}))`;
}

/** Every active reader of the Project reads the item itself through its own gates; one who does not stops it. */
function everyProjectReaderReadsSql(item: string, space: string, project: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM space_memberships project_reader
      JOIN users project_reader_user ON project_reader_user.id=project_reader.user_id AND project_reader_user.status='active'
     WHERE project_reader.space_id=${space} AND project_reader.status='active'
       AND ${projectReadAccessSql(space, project, "project_reader.user_id")}
       AND NOT COALESCE((${goalItemReadableSql(item, "project_reader.user_id")}), false))`;
}

const normalizedConditions = (c: InformationSupplyConditions): InformationSupplyConditions =>
  ({ selection: c.selection, source_connection_ids: [...new Set(c.source_connection_ids ?? [])].sort() });

/**
 * Lets a topic the person owns and manages supply a Project they write.
 * Supply stays within the topic's own Space: Space isolation (B4) enumerates
 * its cross-Space exceptions, and a standing supply from one Space's
 * collection into another Space's Project is not one of them.
 */
export async function createSupplyGrant(db: Queryable, input: {
  userId: string; goalSpaceId: string; goalId: string; targetProjectId: string; conditions: InformationSupplyConditions;
}): Promise<SupplyGrantRow> {
  const goal = (await db.query<{ id: string; owner_user_id: string; project_id: string | null; status: string }>(
    `SELECT g.id,g.owner_user_id,g.project_id,g.status FROM source_goals g
       JOIN space_memberships m ON m.space_id=g.space_id AND m.user_id=$3 AND m.status='active'
      WHERE g.space_id=$1 AND g.id=$2 AND g.status<>'deleted' FOR SHARE OF g`, [input.goalSpaceId, input.goalId, input.userId])).rows[0];
  if (!goal || goal.owner_user_id !== input.userId) throw new HttpError(404, "Followed topic not found");
  if (goal.project_id && !await canWriteProject(db, input.goalSpaceId, goal.project_id, input.userId)) throw new HttpError(404, "Followed topic not found");
  const sameSpace = await canReadProject(db, input.goalSpaceId, input.targetProjectId, input.userId);
  if (!sameSpace) {
    const elsewhere = (await db.query<{ space_id: string }>(
      `SELECT p.space_id FROM projects p JOIN space_memberships m ON m.space_id=p.space_id AND m.user_id=$2 AND m.status='active' WHERE p.id=$1`,
      [input.targetProjectId, input.userId])).rows[0];
    if (elsewhere && elsewhere.space_id !== input.goalSpaceId && await canReadProject(db, elsewhere.space_id, input.targetProjectId, input.userId)) {
      throw err(409, "information_supply_cross_space_unsupported", "A topic can supply only Projects of its own Space for now; follow the topic inside that Project instead");
    }
    throw new HttpError(404, "Project not found");
  }
  if (!await canWriteProject(db, input.goalSpaceId, input.targetProjectId, input.userId)) throw err(403, "information_supply_project_writer_required", "Only someone who can edit the Project can let a topic supply it");
  if (goal.project_id === input.targetProjectId) throw err(409, "information_supply_same_project", "This topic already belongs to that Project");
  const conditions = normalizedConditions(input.conditions);
  const sources = conditions.source_connection_ids ?? [];
  if (!sources.length) throw err(422, "information_supply_sources_required", "Choose which of the topic's Sources may supply the Project");
  // Each named Source must collect for this topic and be one its owner may share (see shareableSourceSql).
  const shareable = new Set((await db.query<{ id: string }>(
    `SELECT sc.id FROM source_connections sc
      WHERE sc.space_id=$1 AND sc.id=ANY($2::varchar[]) AND ${shareableSourceSql("sc", "$3")}
        AND EXISTS (SELECT 1 FROM source_goal_bindings b WHERE b.space_id=sc.space_id AND b.goal_id=$4 AND b.source_connection_id=sc.id)
      FOR SHARE OF sc`, [input.goalSpaceId, sources, input.userId, input.goalId])).rows.map(r => r.id));
  const refused = sources.filter(id => !shareable.has(id));
  if (refused.length) throw err(422, "information_supply_source_not_shareable", "Only your own Sources without a credential, private subject or other person's data can supply a Project");
  await db.query("SELECT id FROM projects WHERE id=$1 AND space_id=$2 FOR SHARE", [input.targetProjectId, input.goalSpaceId]);
  // Two requests with different keys may both find no active grant: the partial unique index serializes them, the
  // loser waits for the winner's commit and then reads its row instead of failing.
  const inserted = (await db.query<SupplyGrantRow>(
    `INSERT INTO information_supply_grants (id,space_id,owner_user_id,goal_id,target_project_id,conditions_json) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (goal_id,target_project_id) WHERE status='active' DO NOTHING RETURNING ${GRANT_COLUMNS}`,
    [randomUUID(), input.goalSpaceId, input.userId, input.goalId, input.targetProjectId, conditions])).rows[0];
  if (inserted) return inserted;
  const existing = (await db.query<SupplyGrantRow>(
    `SELECT ${GRANT_COLUMNS} FROM information_supply_grants WHERE goal_id=$1 AND target_project_id=$2 AND status='active' FOR UPDATE`,
    [input.goalId, input.targetProjectId])).rows[0];
  if (!existing) throw err(409, "information_supply_conflict", "The supply changed at the same time; try again");
  if (JSON.stringify(normalizedConditions(existing.conditions_json)) === JSON.stringify(conditions)) return existing;
  throw err(409, "information_supply_exists", "This topic already supplies that Project; stop it first to change its conditions");
}

/** Stopping is always open to the owner, also after losing the Project or the topic. History is kept. */
export async function revokeSupplyGrant(db: Queryable, userId: string, grantId: string): Promise<SupplyGrantRow> {
  const row = (await db.query<SupplyGrantRow>(`SELECT ${GRANT_COLUMNS} FROM information_supply_grants WHERE id=$1 AND owner_user_id=$2 FOR UPDATE`, [grantId, userId])).rows[0];
  if (!row) throw new HttpError(404, "Supply not found");
  if (row.status === "revoked") return row;
  return (await db.query<SupplyGrantRow>(`UPDATE information_supply_grants SET status='revoked',revoked_at=now() WHERE id=$1 RETURNING ${GRANT_COLUMNS}`, [grantId])).rows[0]!;
}

/**
 * The live supply of active grants into one Project. Every row needs, now: the grant active; its owner an active
 * member who owns the topic, manages it and reads the item in full; the item's Source explicitly listed in the grant
 * and still shareable (shareableSourceSql); and every current Project reader reading the item on their own. Only the
 * title, address and times leave the owner — never the body, the selection reason, notes or reading state.
 */
const SUPPLY_SQL = (grantFilter: string) => `
  SELECT sg.id AS grant_id, sg.owner_user_id, gi.source_item_id, si.title, COALESCE(si.canonical_uri, si.source_uri) AS url,
         si.occurred_at::text AS published_at, gi.associated_at::text AS collected_at, sg.target_project_id
    FROM information_supply_grants sg
    JOIN users owner ON owner.id=sg.owner_user_id AND owner.status='active'
    JOIN space_memberships om ON om.space_id=sg.space_id AND om.user_id=sg.owner_user_id AND om.status='active'
    JOIN source_goals g ON g.id=sg.goal_id AND g.space_id=sg.space_id AND g.owner_user_id=sg.owner_user_id AND g.status<>'deleted'
    JOIN ${GOAL_MEMBERSHIP_SQL} gi ON gi.goal_id=sg.goal_id AND gi.space_id=sg.space_id
    JOIN source_items si ON si.id=gi.source_item_id AND si.space_id=gi.space_id
    JOIN source_connections sc ON sc.id=si.connection_id AND sc.space_id=si.space_id AND sc.id=gi.source_connection_id
   WHERE sg.status='active' AND ${grantFilter}
     AND jsonb_typeof(sg.conditions_json->'source_connection_ids')='array'
     AND sg.conditions_json->'source_connection_ids' @> to_jsonb(sc.id::text)
     AND ${shareableSourceSql("sc", "sg.owner_user_id")}
     AND (gi.selection_status='important' OR (sg.conditions_json->>'selection'='all' AND gi.selection_status<>'not_selected'))
     AND ${goalItemReadableSql("si", "sg.owner_user_id", true)}
     AND ${everyProjectReaderReadsSql("si", "sg.space_id", "sg.target_project_id")}`;

type SupplyRow = { grant_id: string; owner_user_id: string; source_item_id: string; title: string | null; url: string | null; published_at: string | null; collected_at: string; target_project_id: string };

export type SupplyState = InformationSupplyGrant["state"];

/** Why an active grant does or does not supply now; never reveals what the owner lost access to. */
async function grantStates(db: Queryable, grants: SupplyGrantRow[]): Promise<Map<string, SupplyState>> {
  const states = new Map<string, SupplyState>();
  for (const grant of grants) {
    if (grant.status !== "active") { states.set(grant.id, "stopped"); continue; }
    if (!(grant.conditions_json.source_connection_ids ?? []).length) { states.set(grant.id, "needs_sources"); continue; }
    const owner = (await db.query("SELECT 1 FROM users u JOIN space_memberships m ON m.user_id=u.id AND m.space_id=$2 AND m.status='active' WHERE u.id=$1 AND u.status='active'", [grant.owner_user_id, grant.space_id])).rows[0];
    if (!owner || !await canWriteProject(db, grant.space_id, grant.target_project_id, grant.owner_user_id)) { states.set(grant.id, "paused_access"); continue; }
    const goal = (await db.query<{ project_id: string | null; owner_user_id: string; status: string }>("SELECT project_id,owner_user_id,status FROM source_goals WHERE id=$1 AND space_id=$2", [grant.goal_id, grant.space_id])).rows[0];
    if (!goal || goal.status === "deleted" || goal.owner_user_id !== grant.owner_user_id || (goal.project_id && !await canWriteProject(db, grant.space_id, goal.project_id, grant.owner_user_id))) { states.set(grant.id, "paused_access"); continue; }
    states.set(grant.id, "supplying");
  }
  return states;
}

const liveIds = (states: Map<string, SupplyState>) => [...states].flatMap(([id, state]) => (state === "supplying" ? [id] : []));

export async function supplyStatus(db: Queryable, grants: SupplyGrantRow[]): Promise<{ states: Map<string, SupplyState>; counts: Map<string, number> }> {
  const states = await grantStates(db, grants);
  const live = liveIds(states);
  if (!live.length) return { states, counts: new Map() };
  const rows = (await db.query<{ grant_id: string; n: string }>(
    `SELECT grant_id, count(*)::text AS n FROM (${SUPPLY_SQL("sg.id=ANY($1::varchar[])")}) supplied GROUP BY grant_id`, [live])).rows;
  return { states, counts: new Map(rows.map(r => [r.grant_id, Number(r.n)])) };
}

/**
 * Rows a Project's live grants supply now, as SQL over the same projection as `projectSupply` (`SUPPLY_SQL`), for the
 * Project Reading list to merge as `project_supply` deliveries. `grants` must name only grants whose state is
 * `supplying` for that Project (`liveProjectSupplyGrantIds`); the item rules are re-checked in this SQL on every read.
 */
export function projectSupplyRowsSql(grants: string, project: string): string {
  return `SELECT supplied.grant_id,supplied.source_item_id,supplied.collected_at::timestamptz AS collected_at,supplier.display_name AS supplied_by
    FROM (${SUPPLY_SQL(`sg.id=ANY(${grants}::varchar[]) AND sg.target_project_id=${project}`)}) supplied
    JOIN users supplier ON supplier.id=supplied.owner_user_id`;
}

/** The ids of a Project's active grants that supply now (`grantStates`: owner still writes the Project, owns and manages the topic). */
export async function liveProjectSupplyGrantIds(db: Queryable, spaceId: string, projectId: string): Promise<string[]> {
  const grants = (await db.query<SupplyGrantRow>(
    `SELECT ${GRANT_COLUMNS} FROM information_supply_grants WHERE space_id=$1 AND target_project_id=$2 AND status='active' ORDER BY created_at,id`,
    [spaceId, projectId])).rows;
  return liveIds(await grantStates(db, grants));
}

const PROJECT_SUPPLY_LIMIT = 200;

/** A Project reader's view of what its members' grants supply now, newest first, merged by address, with each grant's state. */
export async function projectSupply(db: Queryable, spaceId: string, projectId: string, readerId: string): Promise<InformationProjectSupplyList> {
  if (!await canReadProject(db, spaceId, projectId, readerId)) throw new HttpError(404, "Project not found");
  const grants = (await db.query<SupplyGrantRow & { supplied_by: string | null }>(
    `SELECT ${GRANT_COLUMNS.split(",").map(c => `sg.${c}`).join(",")}, u.display_name AS supplied_by FROM information_supply_grants sg JOIN users u ON u.id=sg.owner_user_id
      WHERE sg.space_id=$1 AND sg.target_project_id=$2 AND sg.status='active' ORDER BY sg.created_at, sg.id`, [spaceId, projectId])).rows;
  const { states, counts } = await supplyStatus(db, grants);
  const live = liveIds(states);
  const rows = live.length ? (await db.query<SupplyRow & { supplied_by: string | null }>(
    `SELECT supplied.*, u.display_name AS supplied_by FROM (${SUPPLY_SQL("sg.id=ANY($1::varchar[])")}) supplied
       JOIN users u ON u.id=supplied.owner_user_id ORDER BY supplied.collected_at DESC, supplied.source_item_id LIMIT $2`, [live, PROJECT_SUPPLY_LIMIT + 1])).rows : [];
  const seen = new Map<string, InformationProjectSupplyList["items"][number]>();
  for (const row of rows.slice(0, PROJECT_SUPPLY_LIMIT)) {
    const key = row.url ?? row.source_item_id;
    const existing = seen.get(key);
    if (existing) {
      if (!existing.title && row.title) existing.title = row.title;
      if (!existing.grant_ids.includes(row.grant_id)) existing.grant_ids.push(row.grant_id);
      if (row.supplied_by && !existing.supplied_by_all.includes(row.supplied_by)) existing.supplied_by_all.push(row.supplied_by);
      continue;
    }
    seen.set(key, {
      source_item_id: row.source_item_id, title: row.title, url: row.url, published_at: row.published_at, collected_at: row.collected_at,
      supplied_by: row.supplied_by, supplied_by_all: row.supplied_by ? [row.supplied_by] : [], grant_id: row.grant_id, grant_ids: [row.grant_id],
    });
  }
  return {
    items: [...seen.values()],
    truncated: rows.length > PROJECT_SUPPLY_LIMIT,
    // Members see that a supply exists, who gives it, its rule and state; never the topic, its Sources or reasons.
    supplies: grants.map(g => ({ grant_id: g.id, supplied_by: g.supplied_by, selection: g.conditions_json.selection, state: states.get(g.id) ?? "paused_access", supplied_count: counts.get(g.id) ?? 0 })),
  };
}
