/**
 * Personal Information Center reads (`/me/information-center/*`).
 *
 * A person-scoped reader (SECURITY_AND_ACCESS_BOUNDARIES §8b): the browsed Space
 * is ignored; each Space the person is an active member of is read on its own,
 * through the owning goal read (`SourceGoalService.list`, `goalVisibleSql`) and
 * the SourceItem's own read gate (`goalItemReadableSql`). Nothing is copied
 * between Spaces: rows are merged in this response only, each keeping its own
 * Space, topic and Source. Writes nothing (no read state, no Knowledge Base).
 */
import {
  InformationFollowsQuerySchema, InformationItemsQuerySchema,
  type InformationFollow, type InformationFollowList, type InformationItem, type InformationItemList,
  type InformationSimilarList, type InformationSupplyGrant, type InformationTopicRelation, type SourceGoalBudget,
  type SourceGoalFollow, type SourceGoalFollowState,
} from "@rainver/protocol";
import { libraryLinkReaderPath } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { listReadableSpaces } from "../access/readableSpaces.js";
import type { Pool, Queryable } from "../routeUtils/common.js";
import { HttpError } from "../routeUtils/common.js";
import { canReadProject, writableProjectIds } from "../projects/access.js";
import { SourceGoalService, type GoalExecutionPort } from "../sources/goals/service.js";
import { goalItemReadableSql, goalVisibleSql } from "../sources/goals/itemVisibility.js";
import { GOAL_MEMBERSHIP_SQL } from "../sources/goals/membership.js";
import { goalChannelAvailableSql, goalSourceAvailableSql } from "../sources/goals/access.js";
import { goalPresentationTitleSql } from "../sources/goals/presentation.js";
import { relationRows, shareableSourceSql, supplyGrantsFor, supplyStatus } from "./repository.js";
import { createHash } from "node:crypto";
import { addressKeySql, cursorText, strictTimestamp } from "./keys.js";
import { KEY_HASH_SQL, PERSONAL_WEIGHTS, personalOf, rankingPreferences, readableSourceSql, recommendationState, type RankingPreference } from "./recommendation/preferences.js";

/** Reads never execute a Source. */
const NO_EXECUTION: GoalExecutionPort = { async execute() { throw new Error("Information Center reads never execute a Source"); } };

type ListedGoal = {
  id: string; space_id: string; owner_user_id: string; project_id: string | null; status: string;
  intent_json: { intent?: string }; budget_json: SourceGoalBudget; agent_attempts: number;
  follow_json?: SourceGoalFollow | null; follow_state?: SourceGoalFollowState | null;
  display?: { title: string | null; summary: string | null };
  unavailable_source_ids?: string[];
};

export interface ReadableTopic { goal: ListedGoal; space: { id: string; name: string; type: string }; canManage: boolean }

/**
 * A Project (or Space) view's scope, checked on the server before anything is read: the Space must be one the person
 * is an active member of and the Project one they read now, else `information_scope_unavailable` (404, naming
 * nothing). A Project view is then read only from that Space, so no other Space's or Project's follow or result is
 * fetched to be filtered in the browser.
 */
export async function assertInformationScope(db: Queryable, userId: string, spaceId: string | undefined, projectId: string | undefined) {
  if (!spaceId) return;
  const unavailable = () => new HttpError(404, "information_scope_unavailable", { error: "information_scope_unavailable", code: "information_scope_unavailable" });
  if (!(await listReadableSpaces(db, userId)).some(s => s.id === spaceId)) throw unavailable();
  if (projectId && !(await canReadProject(db, spaceId, projectId, userId))) throw unavailable();
}

/** Every followed topic the person reads, per Space through the goal domain's own list (only `onlySpace` when given). */
async function readableTopics(db: Pool, config: ServerConfig, userId: string, onlySpace?: string) {
  const spaces = (await listReadableSpaces(db, userId)).filter(s => !onlySpace || s.id === onlySpace);
  const types = new Map((await db.query<{ id: string; type: string }>("SELECT id,type FROM spaces WHERE id=ANY($1::varchar[])", [spaces.map(s => s.id)])).rows.map(r => [r.id, r.type]));
  const service = new SourceGoalService(db, config, NO_EXECUTION);
  const topics: ReadableTopic[] = [];
  const unavailable: string[] = [];
  for (const space of spaces) {
    try {
      const { goals } = await service.list({ spaceId: space.id, userId }, undefined, { pageSize: 500, withUnavailable: true });
      const projectIds = [...new Set((goals as ListedGoal[]).flatMap(g => g.project_id && g.owner_user_id === userId ? [g.project_id] : []))];
      const writable = await writableProjectIds(db, space.id, userId, projectIds);
      for (const goal of goals as ListedGoal[]) {
        const owns = goal.owner_user_id === userId;
        topics.push({ goal, space: { ...space, type: types.get(space.id) ?? "unknown" }, canManage: owns && (!goal.project_id || writable.has(goal.project_id)) });
      }
    } catch {
      unavailable.push(space.id);
    }
  }
  return { topics, unavailable, spaces };
}

export async function readFollows(db: Pool, config: ServerConfig, userId: string, rawQuery: unknown = {}): Promise<InformationFollowList> {
  const parsed = InformationFollowsQuerySchema.safeParse(rawQuery ?? {});
  if (!parsed.success) throw new HttpError(422, "Invalid Information Center filter");
  const scope = parsed.data;
  await assertInformationScope(db, userId, scope.space_id, scope.project_id);
  const read = await readableTopics(db, config, userId, scope.space_id);
  const unavailable = read.unavailable;
  const topics = read.topics.filter(t => !scope.project_id || t.goal.project_id === scope.project_id);
  const byGoal = new Map(topics.map(t => [t.goal.id, t]));
  const projectIds = [...new Set(topics.flatMap(t => t.goal.project_id ? [t.goal.project_id] : []))];
  const projects = new Map((await db.query<{ id: string; name: string }>("SELECT id,name FROM projects WHERE id=ANY($1::varchar[])", [projectIds])).rows.map(r => [r.id, r.name]));
  const ownerIds = [...new Set(topics.map(t => t.goal.owner_user_id))];
  const owners = new Map((await db.query<{ id: string; display_name: string | null }>("SELECT id,display_name FROM users WHERE id=ANY($1::varchar[])", [ownerIds])).rows.map(r => [r.id, r.display_name]));
  const relations = (await relationRows(db, userId)).map(row => toRelation(row, byGoal));
  const grants = await supplyGrantsFor(db, userId, topics.filter(t => t.canManage).map(t => t.goal.id));
  const { states, counts } = await supplyStatus(db, grants);
  const grantProjects = new Map((await db.query<{ id: string; name: string }>("SELECT id,name FROM projects WHERE id=ANY($1::varchar[])", [grants.map(g => g.target_project_id)])).rows.map(r => [r.id, r.name]));
  const supplies: InformationSupplyGrant[] = grants.map(g => ({
    id: g.id, space_id: g.space_id, goal_id: g.goal_id, target_project_id: g.target_project_id,
    target_project_name: grantProjects.get(g.target_project_id) ?? null, conditions: g.conditions_json,
    status: g.status, created_at: g.created_at, revoked_at: g.revoked_at, supplied_count: counts.get(g.id) ?? 0, state: states.get(g.id) ?? "stopped",
  }));
  const sourceIds = [...new Set(topics.flatMap(t => (t.goal.follow_state?.sources ?? []).map(src => src.source_connection_id)))];
  // A Source is named only to a person who reads it themselves: a shared Project's topic can use a member's private
  // Source, whose name, choice or alert the other readers never get (the same gate as preferences and alert rules).
  const sourceRows = (await db.query<{ id: string; name: string; shareable: boolean }>(
    `SELECT sc.id, sc.name, ${shareableSourceSql("sc", "$2")} AS shareable FROM source_connections sc
      WHERE sc.id=ANY($1::varchar[]) AND ${readableSourceSql("sc", "$2")}`, [sourceIds, userId])).rows;
  const sourceInfo = new Map(sourceRows.map(r => [r.id, r]));
  const follows: InformationFollow[] = topics.map(({ goal, space, canManage }) => {
    const hidden = new Set(goal.unavailable_source_ids ?? []);
    const mine = relations.filter(r => r.status === "active" && r.readable && (r.from?.goal_id === goal.id || r.to?.goal_id === goal.id));
    return {
      goal_id: goal.id, space, project: goal.project_id ? { id: goal.project_id, name: projects.get(goal.project_id) ?? "" } : null,
      title: goal.display?.title ?? null, summary: goal.display?.summary ?? null,
      manager: goal.owner_user_id === userId ? { kind: "you", name: null } : { kind: "other", name: owners.get(goal.owner_user_id) ?? null },
      scope: goal.project_id ? "project" : "personal", status: goal.status, can_manage: canManage,
      sources: (goal.follow_state?.sources ?? []).map(src => {
        const info = hidden.has(src.source_connection_id) ? undefined : sourceInfo.get(src.source_connection_id);
        return { source_connection_id: src.source_connection_id, name: info?.name ?? null, shareable: canManage && !!info?.shareable, health: src.health, error: src.error };
      }),
      interval_seconds: goal.follow_json?.interval_seconds ?? null,
      budget: goal.budget_json,
      usage: { planning_attempts: goal.agent_attempts ?? 0, planning_attempt_limit: goal.budget_json?.agent_attempts ?? 0 },
      follow_state: goal.follow_state ?? null,
      relations: mine,
      supplies: supplies.filter(s => s.goal_id === goal.id),
      merged: mine.some(r => r.kind === "merged_into" && r.from?.goal_id === goal.id),
    };
  });
  return { follows, unavailable_spaces: unavailable };
}

/** A relation as its owner sees it now: an end they no longer read is null, so history never names it. */
export function toRelation(row: Awaited<ReturnType<typeof relationRows>>[number], readable: { has(goalId: string): boolean }): InformationTopicRelation {
  const from = readable.has(row.from_goal_id), to = readable.has(row.to_goal_id);
  return {
    id: row.id, kind: row.kind, status: row.status, reason: from && to ? row.reason : null, created_by: row.created_by,
    from: from ? { space_id: row.from_space_id, goal_id: row.from_goal_id } : null, to: to ? { space_id: row.to_space_id, goal_id: row.to_goal_id } : null,
    created_at: row.created_at, revoked_at: row.revoked_at, revoked_by: row.revoked_by,
    readable: from && to,
  };
}

/** The owner's whole relation history, newest first; a row naming a topic they no longer read stays, marked unreadable. */
export async function readRelationHistory(db: Pool, config: ServerConfig, userId: string) {
  const { topics } = await readableTopics(db, config, userId);
  const byGoal = new Map(topics.map(t => [t.goal.id, t]));
  return { relations: (await relationRows(db, userId, true)).map(row => toRelation(row, byGoal)) };
}

type ItemRow = {
  key: string; space_id: string; goal_id: string; source_item_id: string; source_connection_id: string; owned: boolean; full_access: boolean;
  selection_status: InformationItem["provenance"][number]["selection_status"]; selection_reason: string | null;
  delivery_kind: InformationItem["provenance"][number]["delivery_kind"]; associated_at: string;
  title: string | null; url: string | null; published_at: string | null; source_name: string | null; external_model_allowed: boolean;
  project_id: string | null; goal_title: string | null;
};
type PageKey = {
  key: string; latest: string; score: number; order_score: number; important: boolean; fresh: boolean; topic_count: number; owned: boolean;
  goal_ids: string[]; source_ids: string[]; topic_adj: number; source_adj: number; feedback: "not_interested" | "more_like_this" | null; ignored: boolean;
};

const RECOMMENDED = `(r.selection_status='important' OR (r.delivery_kind IN ('new_publication','evidenced_change') AND r.selection_status IN ('unjudged','important')))`;

/**
 * Readable copies of collected material for the given topics. A topic's Sources that `SourceGoalService.list` found
 * unavailable to the viewer (ownership, Project or consent drift) are withheld as on its own page. A copy the viewer
 * reads only in summary keeps no body-derived signal: no selection judgment or reason and no evidenced change.
 */
const ROWS_SQL = `
  WITH topics AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS t(goal_id varchar, space_id varchar, owned boolean, unavailable jsonb)),
  raw AS (
    SELECT gi.space_id, gi.goal_id, gi.source_item_id, gi.source_connection_id, t.owned,
           COALESCE((${goalItemReadableSql("si", "$2", true)}), false) AS full_access,
           gi.selection_status AS raw_selection, gi.selection_reason AS raw_reason, gi.delivery_kind AS raw_delivery,
           gi.associated_at, si.title, COALESCE(si.canonical_uri, si.source_uri) AS url, si.occurred_at::text AS published_at, sc.name AS source_name,
           COALESCE((sc.consent_json->>'allow_external_model_egress')::boolean, false) AS external_model_allowed,
           g.project_id, ${goalPresentationTitleSql("g")} AS goal_title
      FROM topics t
      JOIN ${GOAL_MEMBERSHIP_SQL} gi ON gi.goal_id=t.goal_id AND gi.space_id=t.space_id
      JOIN source_goals g ON g.id=gi.goal_id AND g.space_id=gi.space_id
      JOIN users owner ON owner.id=g.owner_user_id AND owner.status='active'
      JOIN space_memberships member ON member.space_id=gi.space_id AND member.user_id=$2 AND member.status='active'
      JOIN source_items si ON si.id=gi.source_item_id AND si.space_id=gi.space_id
      JOIN source_connections sc ON sc.id=si.connection_id AND sc.space_id=si.space_id
     WHERE NOT COALESCE(t.unavailable ? gi.source_connection_id, false)
       AND ${goalVisibleSql("g", "$2")} AND ${goalItemReadableSql("si", "$2")}
       AND ($3::varchar IS NULL OR gi.source_connection_id=$3)),
  r AS (
    SELECT raw.*,
           CASE WHEN raw.url IS NOT NULL THEN ${addressKeySql("raw.url")} ELSE 'item:' || raw.space_id || ':' || raw.source_item_id END AS key,
           CASE WHEN full_access THEN raw_selection ELSE 'unjudged' END AS selection_status,
           CASE WHEN full_access THEN raw_reason ELSE NULL END AS selection_reason,
           CASE WHEN full_access OR raw_delivery<>'evidenced_change' THEN raw_delivery ELSE 'unknown_freshness' END AS delivery_kind
      FROM raw),
  rows AS (SELECT r.* FROM r WHERE ($4::boolean = false OR ${RECOMMENDED}))`;

/**
 * Pages merged results. In Recommended (`$4`) the stable score is adjusted by the person's own preferences: `$10` holds
 * their effective topic and Source weights (only what they read now, see `recommendation/preferences.ts`); the strongest
 * boost of any of a result's topics (else its strongest reduction) applies, likewise for Sources; their own "Not
 * interested" / "More like this" on the result and an ignored result (really shown on several days, never opened,
 * starred or marked) add their item weight. All results (`$4` false) keeps the stable order and reads none of it.
 */
const PAGE_SQL = `${ROWS_SQL},
  keys AS (
    SELECT key, max(associated_at) AS latest, bool_or(selection_status='important') AS important,
           bool_or(delivery_kind IN ('new_publication','evidenced_change') AND selection_status IN ('unjudged','important')) AS fresh,
           count(DISTINCT goal_id)::int AS topic_count, bool_or(owned) AS owned,
           array_agg(DISTINCT goal_id) AS goal_ids, array_agg(DISTINCT source_connection_id) AS source_ids,
           array_agg(DISTINCT space_id || ':' || source_item_id) AS item_refs
      FROM rows GROUP BY key),
  prefs AS (SELECT * FROM jsonb_to_recordset($10::jsonb) AS p(target text, id varchar, weight int)),
  personal AS (
    SELECT keys.*,
           (CASE WHEN important THEN 4 ELSE 0 END) + (CASE WHEN fresh THEN 2 ELSE 0 END)
             + LEAST(topic_count - 1, 2) + (CASE WHEN owned THEN 1 ELSE 0 END) AS base_score,
           COALESCE((SELECT CASE WHEN max(p.weight) > 0 THEN max(p.weight) ELSE min(p.weight) END FROM prefs p WHERE p.target='topic' AND p.id = ANY(keys.goal_ids)), 0) AS topic_adj,
           COALESCE((SELECT CASE WHEN max(p.weight) > 0 THEN max(p.weight) ELSE min(p.weight) END FROM prefs p WHERE p.target='source' AND p.id = ANY(keys.source_ids)), 0) AS source_adj,
           f.signal AS feedback,
           (f.signal IS NULL AND sh.key_hash IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM source_item_user_states st
               WHERE st.user_id=$2 AND st.space_id || ':' || st.source_item_id = ANY(keys.item_refs)
                 AND (st.last_opened_at IS NOT NULL OR st.favorite OR st.read_status <> 'unread'))) AS ignored
      FROM keys
      LEFT JOIN information_recommendation_feedback f ON $4::boolean AND f.user_id=$2 AND f.key_hash = ${KEY_HASH_SQL("keys.key")}
      LEFT JOIN information_recommendation_shown sh ON $4::boolean AND sh.user_id=$2 AND sh.shown_days >= ${PERSONAL_WEIGHTS.ignoredAfterDays}
            AND sh.key_hash = ${KEY_HASH_SQL("keys.key")}),
  ranked AS (
    SELECT personal.*, base_score + CASE WHEN $4::boolean THEN topic_adj + source_adj
             + (CASE feedback WHEN 'not_interested' THEN ${PERSONAL_WEIGHTS.notInterested} WHEN 'more_like_this' THEN ${PERSONAL_WEIGHTS.moreLikeThis} ELSE 0 END)
             + (CASE WHEN ignored THEN ${PERSONAL_WEIGHTS.ignored} ELSE 0 END) ELSE 0 END AS score
      FROM personal),
  ordered AS (SELECT ranked.*, CASE WHEN $4::boolean THEN score ELSE 0 END AS order_score FROM ranked)
  SELECT key, latest::text AS latest, score, order_score, important, fresh, topic_count, owned,
         goal_ids, source_ids, topic_adj, source_adj, feedback, ignored FROM ordered
   WHERE ($9::text IS NULL OR key = $9)
     AND ($5::int IS NULL OR order_score < $5 OR (order_score = $5 AND (latest < $6::timestamptz OR (latest = $6::timestamptz AND key > $7))))
   ORDER BY order_score DESC, latest DESC, key ASC LIMIT $8`;

/**
 * A page position: score, latest collection and key of the last result, plus `f`, the fingerprint of the view and
 * scope it was issued for. Every field is checked before it reaches SQL (an altered or foreign cursor is 422, never a
 * 500), and a cursor from another view, Space, Project, topic or Source filter is refused rather than continuing a
 * different list.
 */
type Cursor = { s: number; t: string; k: string; f: string };
const MAX_CURSOR_KEY = 1100;
const scopeFingerprint = (q: { view: string; space_id?: string; project_id?: string; goal_id?: string; source_connection_id?: string }) =>
  createHash("sha256").update(JSON.stringify([q.view, q.space_id ?? null, q.project_id ?? null, q.goal_id ?? null, q.source_connection_id ?? null])).digest("base64url").slice(0, 16);
const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString("base64url");
function decodeCursor(raw: string | undefined, fingerprint: string): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Cursor;
    if (c && typeof c === "object" && Number.isInteger(c.s) && Math.abs(c.s) <= 1000 && strictTimestamp(c.t)
      && cursorText(c.k, MAX_CURSOR_KEY) && c.f === fingerprint) return c;
  } catch { /* fall through */ }
  throw new HttpError(422, "Invalid Information Center page cursor", { error: "information_cursor_invalid", code: "information_cursor_invalid" });
}

export async function readItems(db: Pool, config: ServerConfig, userId: string, rawQuery: unknown): Promise<InformationItemList> {
  const parsed = InformationItemsQuerySchema.safeParse(rawQuery ?? {});
  if (!parsed.success) throw new HttpError(422, "Invalid Information Center filter");
  const query = parsed.data;
  const fingerprint = scopeFingerprint(query);
  const cursor = decodeCursor(query.cursor, fingerprint);
  await assertInformationScope(db, userId, query.space_id, query.project_id);
  const { topics, unavailable } = await readableTopics(db, config, userId, query.space_id);
  // A goal filter also gathers the topics the person merged into it (their own organisation, both still readable).
  const family = query.goal_id ? new Set(await mergedFamily(db, userId, query.goal_id)) : null;
  const scope = topics.filter(t => (!query.space_id || t.space.id === query.space_id)
    && (!query.project_id || t.goal.project_id === query.project_id) && (!family || family.has(t.goal.id)));
  const empty = { items: [], unavailable_spaces: unavailable.filter(id => !query.space_id || id === query.space_id), truncated: false, next_cursor: null };
  if (!scope.length) return empty;
  const topicJson = topicJsonOf(scope, userId);
  const recommended = query.view === "recommended";
  // The person's own preferences reorder Recommended only. Their basis is `weightTopics`: every topic the person reads,
  // whatever the filter, or in a Project view that Project's topics alone (the Project tab never reflects reading
  // elsewhere). The preferences read uses the same basis, so the weights it shows are the ones applied here.
  const preferences = recommended
    ? rankingPreferences(await recommendationState(db, userId, await weightTopics(db, config, userId, topics, query.space_id, query.project_id)))
    : [];
  const page = (await db.query<PageKey>(PAGE_SQL, [topicJson, userId, query.source_connection_id ?? null, recommended,
    cursor?.s ?? null, cursor?.t ?? null, cursor?.k ?? null, query.limit + 1, query.key ?? null,
    JSON.stringify(preferences.map(p => ({ target: p.target, id: p.id, weight: p.weight })))])).rows;
  const keys = page.slice(0, query.limit);
  const more = page.length > query.limit;
  if (!keys.length) return empty;
  const rows = (await db.query<ItemRow>(`${ROWS_SQL} SELECT key, space_id, goal_id, source_item_id, source_connection_id, owned, full_access,
      selection_status, selection_reason, delivery_kind, associated_at::text AS associated_at, title, url, published_at, source_name,
      external_model_allowed, project_id, goal_title FROM rows WHERE key = ANY($5::text[]) ORDER BY associated_at DESC, goal_id, source_item_id`,
    [topicJson, userId, query.source_connection_id ?? null, recommended, keys.map(k => k.key)])).rows;
  const spaceNames = new Map(scope.map(t => [t.space.id, t.space.name]));
  const projectNames = new Map((await db.query<{ id: string; name: string }>("SELECT id,name FROM projects WHERE id=ANY($1::varchar[])", [[...new Set(rows.flatMap(r => r.project_id ? [r.project_id] : []))]])).rows.map(r => [r.id, r.name]));
  const byKey = new Map<string, ItemRow[]>();
  for (const row of rows) byKey.set(row.key, [...byKey.get(row.key) ?? [], row]);
  const items = keys.flatMap(k => {
    const copies = byKey.get(k.key);
    return copies?.length ? [mergeCopies(k, copies, spaceNames, projectNames, recommended ? preferences : null)] : [];
  });
  const last = keys[keys.length - 1]!;
  const next = more ? encodeCursor({ s: last.order_score, t: last.latest, k: last.key, f: fingerprint }) : null;
  return { items, unavailable_spaces: empty.unavailable_spaces, truncated: more, next_cursor: next };
}

/** One material from all its readable copies: every legal provenance, the best title and reason, a full-access Reader link. */
function mergeCopies(key: PageKey, copies: ItemRow[], spaceNames: Map<string, string>, projectNames: Map<string, string>, preferences: RankingPreference[] | null): InformationItem {
  const provenance = copies.map(row => ({
    space_id: row.space_id, space_name: spaceNames.get(row.space_id) ?? "", source_item_id: row.source_item_id, goal_id: row.goal_id, goal_title: row.goal_title,
    project: row.project_id ? { id: row.project_id, name: projectNames.get(row.project_id) ?? "" } : null,
    source_connection_id: row.source_connection_id, source_name: row.source_name, selection_status: row.selection_status,
    delivery_kind: row.delivery_kind, collected_at: row.associated_at, full_access: row.full_access,
    reader_path: row.full_access ? libraryLinkReaderPath(row.space_id, row.source_item_id, null) : null,
  }));
  const reasons = copies.map(reasonOf).filter((r): r is NonNullable<InformationItem["reason"]> => r !== null);
  const reason = reasons.find(r => r.kind === "important" && r.text) ?? reasons.find(r => r.kind === "important") ?? reasons[0] ?? null;
  const readable = [...copies].sort((a, b) => Number(b.owned) - Number(a.owned)).find(row => row.full_access);
  const published = copies.map(r => r.published_at).filter((v): v is string => !!v).sort();
  const factors: InformationItem["ranking"]["factors"] = [];
  if (key.important) factors.push("important");
  if (key.fresh) factors.push("new_or_changed");
  if (key.topic_count > 1) factors.push("several_topics");
  if (key.owned) factors.push("your_topic");
  return {
    key: key.key, title: copies.find(r => r.full_access && r.title)?.title ?? copies.find(r => r.title)?.title ?? null, url: copies[0]!.url,
    published_at: published[0] ?? null, first_collected_at: copies.map(r => r.associated_at).sort()[0]!,
    recommended: reason !== null, reason, external_model_allowed: copies.every(r => r.external_model_allowed),
    read_path: readable ? libraryLinkReaderPath(readable.space_id, readable.source_item_id, null) : null,
    ranking: { score: key.score, factors, ...(preferences ? { personal: personalOf(key, preferences) } : {}) }, provenance,
  };
}

function reasonOf(row: ItemRow): InformationItem["reason"] {
  if (row.selection_status === "important") return { kind: "important", topic: row.goal_title, text: row.full_access ? row.selection_reason : null };
  if (row.selection_status === "not_selected" || row.selection_status === "judgment_failed") return null;
  if (row.delivery_kind === "new_publication" || row.delivery_kind === "evidenced_change") return { kind: row.delivery_kind, topic: row.goal_title, text: null };
  return null;
}

/**
 * The topics whose evidence and settings make the person's recommendation weights: in a Project scope only that
 * Project's topics, otherwise all they read (`readable` already holds them unless a Space filter narrowed the read).
 */
export async function weightTopics(db: Pool, config: ServerConfig, userId: string, readable: ReadableTopic[], spaceId?: string, projectId?: string) {
  if (spaceId && projectId) return readable.filter(t => t.space.id === spaceId && t.goal.project_id === projectId);
  return spaceId ? (await readableTopics(db, config, userId)).topics : readable;
}

/** The topics a read covers, as the row queries take them. */
export const topicJsonOf = (scope: ReadableTopic[], userId: string) =>
  JSON.stringify(scope.map(t => ({ goal_id: t.goal.id, space_id: t.space.id, owned: t.goal.owner_user_id === userId, unavailable: t.goal.unavailable_source_ids ?? [] })));

export type ReadableCopy = { key: string; space_id: string; goal_id: string; source_connection_id: string; source_item_id: string; title: string | null; full_access: boolean };

/**
 * The copies of the given results the person reads now, matched by key or by the SHA-256 of the key (Recommended's rule
 * when `recommendedOnly`). Topics are taken straight from the SQL gates every list query applies (active membership,
 * active owner, `goalVisibleSql`, then each item's own `goalItemReadableSql`), so it also runs inside a command's
 * transaction; anything recorded from it is a pointer re-checked by every later read.
 */
export async function readableCopies(db: Queryable, userId: string, match: { keys?: string[]; hashes?: string[] }, recommendedOnly = false): Promise<ReadableCopy[]> {
  if (!match.keys?.length && !match.hashes?.length) return [];
  const topics = (await db.query<{ goal_id: string; space_id: string; owned: boolean }>(
    `SELECT g.id AS goal_id, g.space_id, g.owner_user_id=$1 AS owned FROM source_goals g
       JOIN space_memberships m ON m.space_id=g.space_id AND m.user_id=$1 AND m.status='active'
       JOIN users owner ON owner.id=g.owner_user_id AND owner.status='active'
      WHERE ${goalVisibleSql("g", "$1")} AND ${goalChannelAvailableSql("g", "$1")}`, [userId])).rows;
  if (!topics.length) return [];
  // A copy collected through a Source the topic's list withholds from this person (not read by them in full, or no
  // longer the owner's or Project's) is not theirs, as on the topic's own page.
  return (await db.query<ReadableCopy>(`${ROWS_SQL} SELECT key, space_id, goal_id, source_connection_id, source_item_id, title, full_access FROM rows
      WHERE (key = ANY($5::text[]) OR ${KEY_HASH_SQL("key")} = ANY($6::text[]))
        AND EXISTS (SELECT 1 FROM source_goals cg WHERE cg.id=rows.goal_id AND cg.space_id=rows.space_id AND ${goalSourceAvailableSql("cg", "rows.source_connection_id", "$2")})
      ORDER BY key, full_access DESC, associated_at DESC`,
    [JSON.stringify(topics.map(t => ({ ...t, unavailable: [] }))), userId, null, recommendedOnly, match.keys ?? [], match.hashes ?? []])).rows;
}

async function mergedFamily(db: Queryable, userId: string, goalId: string): Promise<string[]> {
  const merged = (await db.query<{ from_goal_id: string }>(
    `SELECT from_goal_id FROM information_topic_relations WHERE owner_user_id=$1 AND to_goal_id=$2 AND kind='merged_into' AND status='active'`, [userId, goalId])).rows;
  return [goalId, ...merged.map(r => r.from_goal_id)];
}

/** Word and CJK-bigram tokens, so "长期记忆" and "AI Agent memory" both compare. */
export function topicTokens(text: string): Set<string> {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();
  for (const word of lower.match(/[a-z0-9]{2,}/g) ?? []) tokens.add(word);
  for (const run of lower.match(/[㐀-鿿]+/g) ?? []) {
    if (run.length === 1) tokens.add(run);
    for (let i = 0; i + 1 < run.length; i++) tokens.add(run.slice(i, i + 2));
  }
  return tokens;
}

/** Dice overlap of two token sets, 0..1. */
export function topicSimilarity(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared++;
  return (2 * shared) / (a.size + b.size);
}

const SIMILAR_THRESHOLD = 0.3;

/** Existing topics the person reads that a new request would duplicate, best first. Reads no collected material. */
export async function readSimilar(db: Pool, config: ServerConfig, userId: string, q: string): Promise<InformationSimilarList> {
  const needle = topicTokens(q);
  const { topics } = await readableTopics(db, config, userId);
  const matches = topics
    .filter(t => t.goal.status !== "deleted")
    .map(t => {
      const text = [t.goal.display?.title, t.goal.display?.summary, t.goal.intent_json?.intent].filter(Boolean).join(" ");
      return { t, score: topicSimilarity(needle, topicTokens(text)) };
    })
    .filter(m => m.score >= SIMILAR_THRESHOLD)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
  return {
    matches: matches.map(({ t, score }) => ({
      goal_id: t.goal.id, space_id: t.space.id, title: t.goal.display?.title ?? null, score: Math.round(score * 100) / 100,
      status: t.goal.status, scope: t.goal.project_id ? "project" as const : "personal" as const, project_id: t.goal.project_id, can_manage: t.canManage,
    })),
  };
}

export { readableTopics };
