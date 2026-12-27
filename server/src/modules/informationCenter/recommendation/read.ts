import { InformationRecommendationPreferencesQuerySchema, type InformationRecommendationPreferences } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { HttpError, type Pool } from "../../routeUtils/common.js";
import { assertInformationScope, readableTopics, weightTopics } from "../readModel.js";
import { readableCopies } from "../resultCopies.js";
import { keyHash, recommendationState, type PreferenceEntry } from "./preferences.js";

/**
 * `GET /me/information-center/recommendations/preferences`: the person's own, over every topic they read now. With a
 * Project scope (its Information tab) the Project read is checked first and only that Project's topics, the Sources
 * they use and results marked through them are listed — nothing from personal or other Projects' material is read
 * into the answer, and weights come from that Project's evidence alone, exactly as its Recommended list applies them.
 */
export async function readRecommendationPreferences(db: Pool, config: ServerConfig, userId: string, rawQuery: unknown = {}): Promise<InformationRecommendationPreferences> {
  const parsed = InformationRecommendationPreferencesQuerySchema.safeParse(Object.fromEntries(Object.entries((rawQuery ?? {}) as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== "")));
  if (!parsed.success) throw new HttpError(422, "Invalid preferences scope", { error: "information_scope_invalid", code: "information_scope_invalid" });
  const scope = parsed.data.space_id && parsed.data.project_id ? { space_id: parsed.data.space_id, project_id: parsed.data.project_id } : null;
  if (parsed.data.space_id && !scope) throw new HttpError(422, "A preferences scope names a Space and a Project", { error: "information_scope_invalid", code: "information_scope_invalid" });
  await assertInformationScope(db, userId, scope?.space_id, scope?.project_id);
  const { topics } = await readableTopics(db, config, userId);
  // The same basis as the Recommended ranking (`weightTopics`): a Project's own topics in its scope, else all.
  const inScope = await weightTopics(db, config, userId, topics, scope?.space_id, scope?.project_id);
  const state = await recommendationState(db, userId, inScope);
  const scopedGoals = new Set(inScope.map(t => t.goal.id));
  const scopedSources = new Set(inScope.flatMap(t => {
    const hidden = new Set(t.goal.unavailable_source_ids ?? []);
    return (t.goal.follow_state?.sources ?? []).map(src => src.source_connection_id).filter(id => !hidden.has(id));
  }));
  const spaceNames = new Map(topics.map(t => [t.space.id, t.space.name]));
  const projectIds = [...new Set(topics.flatMap(t => t.goal.project_id ? [t.goal.project_id] : []))];
  const projects = new Map((await db.query<{ id: string; name: string }>("SELECT id,name FROM projects WHERE id=ANY($1::varchar[])", [projectIds])).rows.map(r => [r.id, r.name]));
  const byGoal = new Map(topics.map(t => [t.goal.id, t]));
  const base = (e: PreferenceEntry) => ({ space_id: e.space_id, space_name: spaceNames.get(e.space_id) ?? "", setting: e.setting, learned_weight: e.learned, effective_weight: e.effective, evidence: e.evidence });
  const feedbackRows = (await db.query<{ key_hash: string; signal: "not_interested" | "more_like_this"; created_at: string }>(
    `SELECT key_hash, signal, created_at::text AS created_at FROM information_recommendation_feedback WHERE user_id=$1 ORDER BY created_at DESC LIMIT 200`, [userId])).rows;
  // A marked result is named only while the person still reads one of its copies; the rest are only counted.
  const copies = (await readableCopies(db, userId, { hashes: feedbackRows.map(r => r.key_hash) })).filter(c => !scope || scopedGoals.has(c.goal_id));
  const byHash = new Map<string, { key: string; title: string | null }>();
  for (const c of copies) {
    const hash = keyHash(c.key);
    const known = byHash.get(hash);
    if (!known || (!known.title && c.title)) byHash.set(hash, { key: c.key, title: known?.title ?? c.title });
  }
  const feedback = feedbackRows.flatMap(r => {
    const hit = byHash.get(r.key_hash);
    return hit ? [{ key: hit.key, title: hit.title, signal: r.signal, created_at: r.created_at }] : [];
  });
  const total = Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM information_recommendation_feedback WHERE user_id=$1`, [userId])).rows[0]?.n ?? 0);
  return {
    scope,
    reset_at: state.resetAt,
    topics: state.entries.filter(e => e.target === "topic" && scopedGoals.has(e.id)).map(e => {
      const goal = byGoal.get(e.id)!.goal;
      return { ...base(e), goal_id: e.id, title: e.name, project: goal.project_id ? { id: goal.project_id, name: projects.get(goal.project_id) ?? "" } : null };
    }),
    sources: state.entries.filter(e => e.target === "source" && scopedSources.has(e.id)).map(e => ({ ...base(e), source_connection_id: e.id, name: e.name })),
    feedback,
    hidden_feedback: Math.max(0, total - feedback.length),
  };
}
