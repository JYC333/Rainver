/**
 * The person's own recommendation preferences (Information Center Recommended view).
 *
 * Evidence, all the person's own and all re-checked against what they read now:
 * - reading: a copy they opened in the Reader after the last reset (an open from the digest's serendipity section is
 *   not interest evidence, as B54 keeps it for the interest profile), and a copy whose current star was set after it
 *   (`favorited_at`, the star's own time: a later progress or status write never makes an old star count again);
 * - explicit feedback on a result ("More like this", "Not interested"), with the topics and Sources it came from;
 * - ignoring: a result the Recommended page recorded as really shown on several days that was never opened, starred
 *   or marked. Merely being listed is never evidence.
 * A topic's or Source's learned weight comes from that evidence; the person's explicit setting replaces it. Weights only
 * reorder their Recommended list (`readModel.ts` PAGE_SQL); collection, storage, search, All results and reminders
 * never read them, and nothing here is general memory or visible to anyone else.
 */
import { createHash } from "node:crypto";
import type {
  InformationRecommendationEvidence, InformationRecommendationPersonal, InformationRecommendationSetting,
} from "@rainver/protocol";
import type { Queryable } from "../../routeUtils/common.js";
import { goalItemReadableSql, goalVisibleSql } from "../../sources/goals/itemVisibility.js";
import { GOAL_MEMBERSHIP_SQL } from "../../sources/goals/membership.js";
import { sourceConnectionReaderConsentClause } from "../../sources/sourceItemAccess.js";
import { contentReadSql } from "../../access/contentAccessSql.js";
import { channelTopicSql } from "../../sources/sourceConnectionScheduler.js";
import { goalChannelAvailableSql, goalSourceAvailableSql } from "../../sources/goals/sourceAvailabilitySql.js";
import type { ReadableTopic } from "../readModel.js";

/** Item-level and setting weights, added to the stable score (important +4, new +2, several topics ≤ +2, yours +1). */
export const PERSONAL_WEIGHTS = {
  notInterested: -8, moreLikeThis: 1, ignored: -1, ignoredAfterDays: 3,
  setting: { more: 2, less: -2, neutral: 0 } as Record<"more" | "less" | "neutral", number>,
} as const;

/** A result is named in preference rows only by this digest of its key: no address or title is stored. */
export const keyHash = (key: string) => createHash("sha256").update(key, "utf8").digest("hex");
export const KEY_HASH_SQL = (key: string) => `encode(sha256(convert_to(${key},'UTF8')),'hex')`;

type Target = "topic" | "source";
type Origin = { space_id: string; goal_id: string; source_connection_id: string };
const emptyEvidence = (): InformationRecommendationEvidence => ({ read: 0, starred: 0, more_like_this: 0, not_interested: 0, ignored: 0 });

/** Learned weight: each read +1, star +2, "More like this" +2, "Not interested" −3, ignored −1; then −2…+2. */
export function learnedWeight(e: InformationRecommendationEvidence): number {
  const net = e.read + 2 * e.starred + 2 * e.more_like_this - 3 * e.not_interested - e.ignored;
  return net >= 4 ? 2 : net >= 2 ? 1 : net <= -4 ? -2 : net <= -2 ? -1 : 0;
}

export interface PreferenceEntry {
  target: Target; id: string; space_id: string; name: string | null;
  setting: InformationRecommendationSetting; learned: number; effective: number; evidence: InformationRecommendationEvidence;
}
export interface RecommendationState { resetAt: string | null; entries: PreferenceEntry[] }
export type RankingPreference = { target: Target; id: string; weight: number; basis: "setting" | "learned"; name: string | null };

/** Sources a topic the person reads uses and does not withhold from them (the goal domain's own view). */
function readableSourcesOf(topics: ReadableTopic[]) {
  const sources = new Map<string, string>();
  for (const t of topics) {
    const hidden = new Set(t.goal.unavailable_source_ids ?? []);
    for (const src of t.goal.follow_state?.sources ?? []) if (!hidden.has(src.source_connection_id)) sources.set(src.source_connection_id, t.space.id);
  }
  return sources;
}

/**
 * Every topic and Source the person reads in `topics`, with their evidence since the last reset, learned weight and
 * explicit setting. Settings and feedback about anything they no longer read are neither applied nor named.
 */
export async function recommendationState(db: Queryable, userId: string, topics: ReadableTopic[]): Promise<RecommendationState> {
  const resetAt = (await db.query<{ reset_at: string | null }>(
    `SELECT reset_at::text AS reset_at FROM information_recommendation_profiles WHERE user_id=$1`, [userId])).rows[0]?.reset_at ?? null;
  const byGoal = new Map(topics.map(t => [t.goal.id, t]));
  const sourceSpaces = readableSourcesOf(topics);
  // A Source is listed, weighted and named only while the person reads it itself (the goal domain's view withholds
  // most drift; this is the same SQL gate the commands use, so the list never names one they cannot set).
  const sourceNames = new Map((await db.query<{ id: string; name: string }>(
    `SELECT sc.id, sc.name FROM source_connections sc WHERE sc.id = ANY($1::varchar[]) AND ${readableSourceSql("sc", "$2")}`,
    [[...sourceSpaces.keys()], userId])).rows.map(r => [r.id, r.name]));
  for (const id of [...sourceSpaces.keys()]) if (!sourceNames.has(id)) sourceSpaces.delete(id);
  const evidence = new Map<string, InformationRecommendationEvidence>();
  const add = (target: Target, id: string, field: keyof InformationRecommendationEvidence, n = 1) => {
    const e = evidence.get(`${target}:${id}`) ?? emptyEvidence();
    e[field] += n;
    evidence.set(`${target}:${id}`, e);
  };
  if (topics.length) {
    const topicJson = JSON.stringify(topics.map(t => ({ goal_id: t.goal.id, space_id: t.space.id, unavailable: t.goal.unavailable_source_ids ?? [] })));
    // Reading since the reset, on copies the person still reads through these topics.
    const reads = (await db.query<{ goal_id: string | null; source_connection_id: string | null; read: number; starred: number }>(`
      WITH topics AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS t(goal_id varchar, space_id varchar, unavailable jsonb)),
      c AS (
        SELECT gi.goal_id, gi.source_connection_id, gi.space_id || ':' || gi.source_item_id AS ref,
               (st.last_opened_at > $3::timestamptz AND COALESCE(st.read_origin, '') <> 'serendipity') AS opened,
               (st.favorite AND st.favorited_at > $3::timestamptz) AS starred
          FROM topics t
          JOIN ${GOAL_MEMBERSHIP_SQL} gi ON gi.goal_id=t.goal_id AND gi.space_id=t.space_id
          JOIN source_item_user_states st ON st.space_id=gi.space_id AND st.source_item_id=gi.source_item_id AND st.user_id=$2
          JOIN source_items si ON si.id=gi.source_item_id AND si.space_id=gi.space_id
         WHERE NOT COALESCE(t.unavailable ? gi.source_connection_id, false) AND ${goalItemReadableSql("si", "$2")}
           AND ((st.last_opened_at > $3::timestamptz AND COALESCE(st.read_origin, '') <> 'serendipity') OR (st.favorite AND st.favorited_at > $3::timestamptz)))
      SELECT goal_id, source_connection_id, (count(DISTINCT ref) FILTER (WHERE opened))::int AS read, (count(DISTINCT ref) FILTER (WHERE starred))::int AS starred
        FROM c GROUP BY GROUPING SETS ((goal_id), (source_connection_id))`, [topicJson, userId, resetAt ?? "-infinity"])).rows;
    for (const r of reads) {
      const [target, id] = r.goal_id ? ["topic" as const, r.goal_id] : ["source" as const, r.source_connection_id!];
      if (target === "source" && !sourceSpaces.has(id)) continue;
      add(target, id, "read", r.read);
      add(target, id, "starred", r.starred);
    }
  }
  // Explicit feedback and ignored results, counted once per result for each readable topic and Source they came from.
  const marked = (await db.query<{ signal: "not_interested" | "more_like_this" | "ignored"; origins: Origin[] }>(`
    SELECT signal, origins_json AS origins FROM information_recommendation_feedback WHERE user_id=$1
    UNION ALL
    SELECT 'ignored', sh.origins_json FROM information_recommendation_shown sh
     WHERE sh.user_id=$1 AND sh.shown_days >= $2
       AND NOT EXISTS (SELECT 1 FROM information_recommendation_feedback f WHERE f.user_id=$1 AND f.key_hash=sh.key_hash)
       AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(sh.items_json) AS i(space_id varchar, source_item_id varchar)
                         JOIN source_item_user_states st ON st.space_id=i.space_id AND st.source_item_id=i.source_item_id AND st.user_id=$1
                        WHERE st.last_opened_at IS NOT NULL OR st.favorite OR st.read_status <> 'unread')`,
    [userId, PERSONAL_WEIGHTS.ignoredAfterDays])).rows;
  for (const row of marked) {
    const field = row.signal === "ignored" ? "ignored" : row.signal;
    const goals = new Set<string>(), sources = new Set<string>();
    for (const o of row.origins ?? []) {
      const topic = byGoal.get(o.goal_id);
      if (!topic || topic.space.id !== o.space_id) continue;
      goals.add(o.goal_id);
      if (!(topic.goal.unavailable_source_ids ?? []).includes(o.source_connection_id) && sourceSpaces.has(o.source_connection_id)) sources.add(o.source_connection_id);
    }
    for (const id of goals) add("topic", id, field);
    for (const id of sources) add("source", id, field);
  }
  const settings = new Map((await db.query<{ target: Target; target_id: string; setting: "more" | "less" | "neutral" }>(
    `SELECT target, target_id, setting FROM information_recommendation_settings WHERE user_id=$1`, [userId])).rows.map(r => [`${r.target}:${r.target_id}`, r.setting]));
  const entry = (target: Target, id: string, spaceId: string, name: string | null): PreferenceEntry => {
    const e = evidence.get(`${target}:${id}`) ?? emptyEvidence();
    const learned = learnedWeight(e);
    const setting = settings.get(`${target}:${id}`);
    return { target, id, space_id: spaceId, name, setting: setting ?? "learned", learned, effective: setting ? PERSONAL_WEIGHTS.setting[setting] : learned, evidence: e };
  };
  return {
    resetAt,
    entries: [
      ...topics.map(t => entry("topic", t.goal.id, t.space.id, t.goal.display?.title ?? null)),
      ...[...sourceSpaces].map(([id, spaceId]) => entry("source", id, spaceId, sourceNames.get(id) ?? null)),
    ],
  };
}

/** The non-zero effective weights the page query applies. */
export const rankingPreferences = (state: RecommendationState): RankingPreference[] =>
  state.entries.filter(e => e.effective !== 0).map(e => ({ target: e.target, id: e.id, weight: e.effective, basis: e.setting === "learned" ? "learned" as const : "setting" as const, name: e.name }));

/** Why this result moved, matching the adjustment PAGE_SQL applied (strongest boost of its topics, else reduction). */
export function personalOf(key: { goal_ids: string[]; source_ids: string[]; topic_adj: number; source_adj: number; feedback: "not_interested" | "more_like_this" | null; ignored: boolean },
  preferences: RankingPreference[]): InformationRecommendationPersonal {
  const reasons: InformationRecommendationPersonal["reasons"] = [];
  for (const [target, ids, weight] of [["topic", key.goal_ids, key.topic_adj], ["source", key.source_ids, key.source_adj]] as const) {
    if (!weight) continue;
    const chosen = preferences.find(p => p.target === target && p.weight === weight && ids.includes(p.id));
    if (chosen) reasons.push({ target, id: chosen.id, name: chosen.name, basis: chosen.basis, weight });
  }
  if (key.feedback) reasons.push({ target: "result", id: null, name: null, basis: key.feedback, weight: key.feedback === "not_interested" ? PERSONAL_WEIGHTS.notInterested : PERSONAL_WEIGHTS.moreLikeThis });
  if (key.ignored) reasons.push({ target: "result", id: null, name: null, basis: "ignored", weight: PERSONAL_WEIGHTS.ignored });
  return { adjustment: reasons.reduce((sum, r) => sum + r.weight, 0), reasons, feedback: key.feedback };
}

/**
 * The person reads this Source connection itself now: not deleted or archived, admitted by its consent (owner,
 * consent owner, a listed reader or a subscription; oversight never counts) and its own content gate, which applies its
 * Project scope. A Source merely bound to a topic they read is not enough: a shared Project's topic can use a member's
 * private Source the others never read.
 */
export const readableSourceSql = (sc: string, user: string) =>
  `${sc}.deleted_at IS NULL AND ${sc}.status<>'archived' AND ${sourceConnectionReaderConsentClause(sc, user, "now()", { includeOversight: false })}
   AND ${contentReadSql("source_connection", sc, user, { includeOversight: false })}`;

/**
 * Whether `id` is a topic the person reads now in `spaceId`, or a Source they read that is bound to one (what a
 * setting or an alert rule may name). Plain SQL gates, so it runs inside the command's transaction; every read and
 * send re-checks it.
 */
export async function readablePreferenceTarget(db: Queryable, userId: string, target: Target, spaceId: string, id: string) {
  const visible = `JOIN space_memberships m ON m.space_id=g.space_id AND m.user_id=$3 AND m.status='active'
       JOIN users owner ON owner.id=g.owner_user_id AND owner.status='active'
      WHERE g.space_id=$1 AND ${goalVisibleSql("g", "$3")} AND ${goalChannelAvailableSql("g", "$3")}`;
  const sql = target === "topic"
    ? `SELECT 1 FROM source_goals g ${visible} AND g.id=$2`
    // Bound to a planned topic, or the Source of a Channel topic's own Channel (a monitor, which has no binding).
    : `SELECT 1 FROM source_connections sc JOIN source_goals g ON g.space_id=sc.space_id
       ${visible} AND sc.id=$2 AND ${readableSourceSql("sc", "$3")}
         AND (EXISTS (SELECT 1 FROM source_goal_bindings b WHERE b.goal_id=g.id AND b.space_id=g.space_id AND b.source_connection_id=sc.id)
           OR (${channelTopicSql("g")} AND EXISTS (SELECT 1 FROM source_channels ch WHERE ch.id=g.legacy_channel_id AND ch.space_id=g.space_id AND ch.source_connection_id=sc.id)
             AND ${goalSourceAvailableSql("g", "sc.id", "$3")}))
       LIMIT 1`;
  return (await db.query(sql, [spaceId, id, userId])).rows.length > 0;
}
