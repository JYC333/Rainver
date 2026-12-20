import { randomUUID } from "node:crypto";
import type { Queryable } from "../../routeUtils/common.js";
import { PgJobQueueRepository } from "../../jobs/repository.js";
import { personalReceiptSpace } from "../../access/personalSpace.js";
import type { TopicSignals } from "../../sources/goals/topicJudgment.js";
import { addressKeySql } from "../keys.js";
import { readableCopies } from "../readModel.js";
import { keyHash, readablePreferenceTarget } from "../recommendation/preferences.js";
import { GOAL_MEMBERSHIP_SQL } from "../../sources/goals/membership.js";
import { channelScanSucceededSql, channelTopicSql } from "../../sources/sourceConnectionScheduler.js";
import { alertPriority, ruleMatches, urgencyOf, viewOf, type AlertFacts } from "./assess.js";

export const ALERT_DISPATCH_JOB = "information_alert_dispatch";

type Candidate = Omit<AlertFacts, "agent_urgent"> & { source_item_id: string; source_connection_id: string; url: string | null; source_uri: string | null; key: string };
type RuleRow = {
  id: string; user_id: string; kind: "topic" | "source" | "keyword" | "important_change"; urgent: boolean; goal_id: string | null;
  source_connection_id: string | null; target_space_id: string | null; keyword: string | null;
};
type Settings = { proactive: boolean };

/**
 * Queues the alerts one topic collection raises, inside that collection's transaction (`materialization.ts`), so a
 * replay or a failed batch never alerts and nothing alerts before its material is committed. Called only for a
 * collection outside its first-collection baseline and never for a backfill or history read: earlier material never
 * alerts. Candidates are this collection's new memberships and cited changes newly recorded on existing members;
 * whether one is fresh is decided per person (`viewOf`).
 */
export async function queueCollectionAlerts(tx: Queryable, input: {
  spaceId: string; goalId: string; goalRunId: string; insertedIds: readonly string[]; signals: TopicSignals | null | undefined;
}): Promise<number> {
  const changed = (await tx.query<{ source_item_id: string; evidence_url: string }>(
    `SELECT source_item_id, evidence_url FROM source_goal_item_changes
      WHERE goal_id=$1 AND space_id=$2 AND goal_run_id=$3 AND delivered_at IS NOT NULL AND delivery_kind='evidenced_change'`,
    [input.goalId, input.spaceId, input.goalRunId])).rows;
  const ids = [...new Set([...input.insertedIds, ...changed.map(c => c.source_item_id)])];
  if (!ids.length) return 0;
  const inserted = new Set(input.insertedIds);
  const changeOf = new Map(changed.map(c => [c.source_item_id, c.evidence_url]));
  const candidates = (await tx.query<Omit<Candidate, "is_new" | "change_evidence" | "channel">>(
    `SELECT gi.source_item_id, gi.source_connection_id, gi.selection_status, gi.delivery_kind, si.title, si.excerpt, si.source_uri,
            COALESCE(si.canonical_uri, si.source_uri) AS url, ${KEY_SQL} AS key
       FROM source_goal_items gi JOIN source_items si ON si.id=gi.source_item_id AND si.space_id=gi.space_id
      WHERE gi.goal_id=$1 AND gi.space_id=$2 AND gi.source_item_id=ANY($3::varchar[])
        AND gi.delivery_kind IN ('new_publication','evidenced_change','unknown_freshness') AND gi.selection_status<>'not_selected'`,
    [input.goalId, input.spaceId, ids])).rows
    .map(c => ({ ...c, is_new: inserted.has(c.source_item_id), change_evidence: changeOf.get(c.source_item_id) ?? null, channel: false }))
    .filter(c => c.is_new || c.change_evidence);
  return queueCandidates(tx, { spaceId: input.spaceId, goalId: input.goalId, goalRunId: input.goalRunId, candidates, signals: input.signals });
}

const KEY_SQL = `CASE WHEN COALESCE(si.canonical_uri, si.source_uri) IS NOT NULL THEN ${addressKeySql("COALESCE(si.canonical_uri, si.source_uri)")}
                 ELSE 'item:' || si.space_id || ':' || si.id END`;

/**
 * A Channel scan linked an item to its Channel for the first time (`extractionWorker.ts`, in the scan's transaction):
 * each running Channel topic of that Channel is a collection of it. Never for a backfill or the Channel's first scan
 * (its baseline: no completed scan yet), and never for a link that already existed. Its members carry no judgment, so
 * only explicit rules (topic, Source, keyword in the title — or summary with full access) and a proactive deadline or
 * collector urgency read from what the person may see alert; an important change never comes from a Channel.
 */
export async function queueChannelLinkAlerts(tx: Queryable, input: { spaceId: string; channelId: string; sourceItemId: string }): Promise<number> {
  // The Channel's baseline lasts until its first successful scan: a failed scan records a run, never the end of it.
  const scanned = (await tx.query(`SELECT ${channelScanSucceededSql("$1")} AS scanned`, [input.channelId])).rows[0]?.scanned === true;
  if (!scanned) return 0;
  const topics = (await tx.query<{ id: string }>(
    `SELECT g.id FROM source_goals g WHERE g.legacy_channel_id=$1 AND g.space_id=$2 AND ${channelTopicSql("g")} AND g.status='running' ORDER BY g.created_at, g.id`,
    [input.channelId, input.spaceId])).rows;
  let queued = 0;
  for (const topic of topics) {
    const candidates = (await tx.query<Omit<Candidate, "is_new" | "change_evidence" | "channel">>(
      `SELECT gi.source_item_id, gi.source_connection_id, gi.selection_status, gi.delivery_kind, si.title, si.excerpt, si.source_uri,
              COALESCE(si.canonical_uri, si.source_uri) AS url, ${KEY_SQL} AS key
         FROM ${GOAL_MEMBERSHIP_SQL} gi JOIN source_items si ON si.id=gi.source_item_id AND si.space_id=gi.space_id
        WHERE gi.goal_id=$1 AND gi.space_id=$2 AND gi.source_item_id=$3`, [topic.id, input.spaceId, input.sourceItemId])).rows
      .map(c => ({ ...c, is_new: true, change_evidence: null, channel: true }));
    queued += await queueCandidates(tx, { spaceId: input.spaceId, goalId: topic.id, goalRunId: null, candidates, signals: null });
  }
  return queued;
}

/**
 * Recipients are the people with an active rule this result matches (topic, Source, keyword, important change) and,
 * for proactive alerts, the topic's owner. Each must read the result through this topic now (`readableCopies`, the
 * Information Center's own gate), and a Source rule's Source itself (`readablePreferenceTarget`); a body-derived match
 * (keyword in the summary, urgency, importance, change) needs full access. Explicit rules come first and always alert;
 * without one only a proactive `high` priority alerts. Recommendation preferences are never read. One alert per person
 * and result, and one per cited change: a later collection, another topic, another Source or another rule finding it
 * again adds nothing, while a genuinely different change alerts again.
 */
async function queueCandidates(tx: Queryable, input: {
  spaceId: string; goalId: string; goalRunId: string | null; candidates: Candidate[]; signals: TopicSignals | null | undefined;
}): Promise<number> {
  const { candidates } = input;
  if (!candidates.length) return 0;
  const goal = (await tx.query<{ owner_user_id: string }>(
    `SELECT owner_user_id FROM source_goals WHERE id=$1 AND space_id=$2 AND status NOT IN ('paused','deleted')`, [input.goalId, input.spaceId])).rows[0];
  if (!goal) return 0;
  const sources = [...new Set(candidates.map(c => c.source_connection_id))];
  const rules = (await tx.query<RuleRow>(
    `SELECT r.id, r.user_id, r.kind, r.urgent, r.goal_id, r.source_connection_id, r.target_space_id, r.keyword
       FROM information_alert_rules r JOIN users u ON u.id=r.user_id AND u.status='active'
      WHERE r.status='active' AND ((r.kind='topic' AND r.goal_id=$1 AND r.target_space_id=$3)
         OR (r.kind='source' AND r.source_connection_id=ANY($2::varchar[]) AND r.target_space_id=$3)
         OR (r.kind IN ('keyword','important_change') AND (r.goal_id IS NULL OR (r.goal_id=$1 AND r.target_space_id=$3))))
      ORDER BY r.urgent DESC, r.created_at, r.id`, [input.goalId, sources, input.spaceId])).rows;
  const people = new Set([goal.owner_user_id, ...rules.map(r => r.user_id)]);
  const settings = new Map((await tx.query<Settings & { user_id: string }>(
    `SELECT user_id, proactive FROM information_alert_settings WHERE user_id=ANY($1::varchar[])`, [[...people]])).rows.map(r => [r.user_id, r]));
  const jobs = new PgJobQueueRepository(tx);
  let queued = 0;
  for (const person of people) {
    const copies = await readableCopies(tx, person, { keys: [...new Set(candidates.map(c => c.key))] });
    // A Source rule names a Source the person must still read themselves, not merely one a readable topic uses.
    const mine: RuleRow[] = [];
    for (const r of rules.filter(x => x.user_id === person)) {
      if (r.kind === "source" && !await readablePreferenceTarget(tx, person, "source", r.target_space_id!, r.source_connection_id!)) continue;
      mine.push(r);
    }
    let personalSpace: string | null = null;
    for (const c of candidates) {
      // The copy through this topic, of this item, from this candidate's own Source.
      const copy = copies.find(x => x.goal_id === input.goalId && x.space_id === input.spaceId && x.source_item_id === c.source_item_id && x.source_connection_id === c.source_connection_id);
      if (!copy) continue;
      const signal = copy.full_access && c.source_uri ? input.signals?.items[canonicalUrl(c.source_uri)] : undefined;
      const facts: AlertFacts = { ...c, agent_urgent: copy.full_access && signal?.urgency?.level === "high" };
      const view = viewOf(facts, copy.full_access);
      if (!view.fresh) continue;
      const urgency = urgencyOf(facts, view);
      const rule = mine.find(r => ruleMatches(r, facts, view, c.source_connection_id));
      const proactive = !rule && person === goal.owner_user_id && (settings.get(person)?.proactive ?? true) && urgency.priority === "high";
      if (!rule && !proactive) continue;
      personalSpace ??= await personalReceiptSpace(tx, person).catch(() => null);
      if (!personalSpace) break;
      const hash = keyHash(c.key);
      // One alert per result and one per distinct cited change, whichever topic, Source or rule finds it; concurrent
      // collections of the same result for the same person are serialized here.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [`information-alert:${person}:${hash}`]);
      const changeKey = view.change ? `change:${hash}:${keyHash(view.change).slice(0, 32)}` : null;
      const seen = (await tx.query(
        `SELECT 1 FROM information_alert_deliveries WHERE user_id=$1 AND result_key_hash=$2
            AND (dedupe_key=$3 OR ($4 AND (dedupe_key='new:' || $2 OR dedupe_key LIKE 'change:' || $2 || ':%'))) LIMIT 1`,
        [person, hash, changeKey ?? `new:${hash}`, !view.changeOnly])).rows.length > 0;
      if (seen) continue;
      const id = randomUUID();
      const inserted = await tx.query(
        `INSERT INTO information_alert_deliveries (id,user_id,space_id,dedupe_key,basis,rule_id,reason,priority,item_space_id,source_item_id,goal_id,source_connection_id,goal_run_id,result_key_hash,agent_urgent,status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'queued',now(),now()) ON CONFLICT (user_id,dedupe_key) DO NOTHING`,
        [id, person, personalSpace, changeKey ?? `new:${hash}`, rule ? "rule" : "proactive", rule?.id ?? null, rule ? rule.kind : urgency.reason,
          alertPriority(rule ?? null, urgency), input.spaceId, c.source_item_id, input.goalId, c.source_connection_id, input.goalRunId, hash, facts.agent_urgent]);
      if (!inserted.rowCount) continue;
      await jobs.enqueue({ job_type: ALERT_DISPATCH_JOB, space_id: personalSpace, user_id: person, payload: { delivery_id: id }, max_attempts: 3 });
      queued++;
    }
  }
  return queued;
}

function canonicalUrl(url: string) { try { return new URL(url).href; } catch { return url; } }

/** Alerts never fail or roll back the collection that raises them (a failure only loses those alerts). */
export async function queueCollectionAlertsSafely(tx: Queryable, input: Parameters<typeof queueCollectionAlerts>[1]): Promise<number> {
  return queueSafely(tx, () => queueCollectionAlerts(tx, input));
}

/** As above, for a Channel scan's new link. */
export async function queueChannelLinkAlertsSafely(tx: Queryable, input: Parameters<typeof queueChannelLinkAlerts>[1]): Promise<number> {
  return queueSafely(tx, () => queueChannelLinkAlerts(tx, input));
}

async function queueSafely(tx: Queryable, run: () => Promise<number>): Promise<number> {
  await tx.query("SAVEPOINT information_alerts_queue");
  try {
    const n = await run();
    await tx.query("RELEASE SAVEPOINT information_alerts_queue");
    return n;
  } catch {
    await tx.query("ROLLBACK TO SAVEPOINT information_alerts_queue");
    await tx.query("RELEASE SAVEPOINT information_alerts_queue");
    return 0;
  }
}
