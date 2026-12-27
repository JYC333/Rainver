import type { Queryable } from "../routeUtils/common.js";
import { goalItemReadableSql, goalVisibleSql } from "../sources/goals/itemVisibility.js";
import { GOAL_MEMBERSHIP_SQL } from "../sources/goals/membership.js";
import { goalPresentationTitleSql } from "../sources/goals/presentation.js";
import { goalChannelAvailableSql, goalSourceAvailableSql } from "../sources/goals/sourceAvailabilitySql.js";
import { addressKeySql } from "./keys.js";
import { KEY_HASH_SQL } from "./recommendation/preferences.js";

const RECOMMENDED = `(r.selection_status='important' OR (r.delivery_kind IN ('new_publication','evidenced_change') AND r.selection_status IN ('unjudged','important')))`;

/**
 * Readable copies of collected material for the given topics. A topic's Sources that `SourceGoalService.list` found
 * unavailable to the viewer (ownership, Project or consent drift) are withheld as on its own page. A copy the viewer
 * reads only in summary keeps no body-derived signal: no selection judgment or reason and no evidenced change.
 */
export const ROWS_SQL = `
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
