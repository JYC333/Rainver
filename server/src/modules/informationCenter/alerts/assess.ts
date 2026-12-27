import type { Queryable } from "../../routeUtils/common.js";
import { GOAL_MEMBERSHIP_SQL } from "../../sources/goals/membership.js";
import { readableCopies, type ReadableCopy } from "../resultCopies.js";
import { keyHash, readablePreferenceTarget } from "../recommendation/preferences.js";
import { settingsRow } from "./settingsRead.js";
import { assessUrgency, type Urgency } from "./urgency.js";

/**
 * One basis for whether an alert may reach a person and at what priority, shared by every stage: queueing
 * (`queue.ts`), each dispatch and quiet-hours retry and the WeChat send (`dispatch.ts`), a rule or settings edit
 * (`store.ts`) and the history (`read.ts`). Everything is judged from what the person may see of the result now.
 */

/** What a candidate carries; the excerpt, judgment, cited change and collector urgency are body-derived. */
export type AlertFacts = {
  title: string; excerpt: string | null; selection_status: string; delivery_kind: string;
  /** A new membership (`new:` alert) rather than a cited change on an existing one. */
  is_new: boolean;
  change_evidence: string | null;
  /** A Channel topic's newly linked item: fresh by collection (a scan after its first), carrying no judgment. */
  channel: boolean;
  /** The collecting Agent's own `urgency.level='high'` for this item (recorded only for a full-access reader). */
  agent_urgent: boolean;
};

export type AlertRuleFacts = { id: string; kind: "topic" | "source" | "keyword" | "important_change"; urgent: boolean; keyword: string | null; source_connection_id: string | null };

/**
 * What one person may know of a result. A reader of the summary alone sees `unjudged`, `unknown_freshness` for an
 * evidenced change, no change, no excerpt and no collector urgency, exactly as `items` shows it to them.
 */
export function viewOf(f: AlertFacts, fullAccess: boolean) {
  const selection = fullAccess ? f.selection_status : "unjudged";
  const delivery = fullAccess ? f.delivery_kind : f.delivery_kind === "evidenced_change" ? "unknown_freshness" : f.delivery_kind;
  const change = fullAccess ? f.change_evidence : null;
  // Fresh to this person: a stated new publication, a cited change they may see, an important result of unknown
  // freshness they may see as important, or a Channel's new collection (a fact of collection, not of the body).
  const fresh = f.channel ? f.is_new
    : f.is_new ? delivery === "new_publication" || delivery === "evidenced_change" || (delivery === "unknown_freshness" && selection === "important")
      : !!change;
  return { selection, delivery, change, fresh, excerpt: fullAccess ? f.excerpt : null, agentUrgent: fullAccess && f.agent_urgent, changeOnly: !f.is_new };
}
export type AlertView = ReturnType<typeof viewOf>;

/** Whether a rule (its latest keyword and kind) covers this result as the person sees it. */
export function ruleMatches(rule: AlertRuleFacts, f: AlertFacts, view: AlertView, sourceConnectionId: string): boolean {
  if (rule.kind === "important_change") return !!view.change || view.delivery === "evidenced_change";
  if (rule.kind === "keyword") {
    const word = (rule.keyword ?? "").toLowerCase();
    return !!word && (f.title.toLowerCase().includes(word) || (view.excerpt ?? "").toLowerCase().includes(word));
  }
  // A Source rule matches only this result's own Source: a batch can carry several Sources.
  if (rule.kind === "source") return rule.source_connection_id === sourceConnectionId;
  return true;
}

export function urgencyOf(f: AlertFacts, view: AlertView, now?: Date): Urgency {
  return assessUrgency({
    title: f.title, excerpt: view.excerpt, selectionStatus: view.selection, deliveryKind: view.delivery,
    agent: view.agentUrgent ? { level: "high", reason: "collector" } : null, ...(now ? { now } : {}),
  });
}

/** An urgent rule, or a high urgency read from what the person may see. */
export const alertPriority = (rule: { urgent: boolean } | null, urgency: Urgency): "high" | "normal" =>
  rule?.urgent || urgency.priority === "high" ? "high" : "normal";

export type DeliveryRow = {
  id: string; user_id: string; space_id: string; basis: "rule" | "proactive"; rule_id: string | null; reason: string; priority: "high" | "normal";
  item_space_id: string; source_item_id: string; goal_id: string; source_connection_id: string; goal_run_id: string | null; result_key_hash: string;
  status: string; dedupe_key: string; agent_urgent: boolean; wechat_status?: string | null;
};

export type AlertJudgment =
  | { ok: false; blocker: string }
  | { ok: true; priority: "high" | "normal"; reason: string; copy: ReadableCopy };

/**
 * Whether the person may still be told about this alert now, and at what priority, else why not. Read again: the person
 * is active; the rule still exists and is active (a proactive alert: proactive alerts still on); the topic still runs
 * and a Channel topic's Channel is not archived; the person still reads the result through that topic, item and Source
 * (`readableCopies`); a Source rule's Source is still one they read; the result is still fresh to them, the rule's
 * latest condition still matches it, and the priority is recomputed from the rule's latest `urgent` and what they may
 * see. `history` (the person's own list) skips only the "still waiting" checks — rule and follow status, proactive
 * setting, account status. `copies` are the person's `readableCopies` already read in the same transaction.
 * Recommendation preferences are never consulted.
 */
export async function judgeAlert(db: Queryable, d: DeliveryRow, options: { history?: boolean; now?: Date; copies?: ReadableCopy[] } = {}): Promise<AlertJudgment> {
  const no = (blocker: string): AlertJudgment => ({ ok: false, blocker });
  const waiting = !options.history;
  if (waiting) {
    const person = (await db.query<{ status: string }>(`SELECT status FROM users WHERE id=$1`, [d.user_id])).rows[0];
    if (person?.status !== "active") return no("person_inactive");
  }
  let rule: (AlertRuleFacts & { status: string; goal_id: string | null; target_space_id: string | null }) | undefined;
  if (d.basis === "rule") {
    rule = (await db.query<NonNullable<typeof rule>>(
      `SELECT id, status, kind, urgent, goal_id, target_space_id, source_connection_id, keyword FROM information_alert_rules WHERE id=$1 AND user_id=$2`, [d.rule_id, d.user_id])).rows[0];
    if (!rule) return no("rule_cancelled");
    if (waiting && rule.status === "cancelled") return no("rule_cancelled");
    if (waiting && rule.status !== "active") return no("rule_paused");
    if (rule.goal_id && rule.goal_id !== d.goal_id) return no("access_lost");
    if (rule.kind === "source" && (rule.source_connection_id !== d.source_connection_id
      || !await readablePreferenceTarget(db, d.user_id, "source", rule.target_space_id!, rule.source_connection_id!))) return no("access_lost");
  } else if (waiting && !(await settingsRow(db, d.user_id)).proactive) return no("proactive_off");
  const goal = (await db.query<{ status: string; channel_status: string | null }>(
    `SELECT g.status, ch.status AS channel_status FROM source_goals g LEFT JOIN source_channels ch ON ch.id=g.legacy_channel_id AND ch.space_id=g.space_id
      WHERE g.id=$1 AND g.space_id=$2`, [d.goal_id, d.item_space_id])).rows[0];
  if (!goal || goal.status === "deleted") return no("follow_stopped");
  if (waiting && (goal.status === "paused" || goal.channel_status === "archived")) return no("follow_stopped");
  const copy = (options.copies ?? await readableCopies(db, d.user_id, { hashes: [d.result_key_hash] }))
    .find(c => c.goal_id === d.goal_id && c.space_id === d.item_space_id && c.source_item_id === d.source_item_id && c.source_connection_id === d.source_connection_id);
  if (!copy) return no("access_lost");
  const facts = await currentFacts(db, d);
  if (!facts) return no("access_lost");
  if (facts.selection_status === "not_selected") return no("evidence_unavailable");
  const view = viewOf(facts, copy.full_access);
  if (!view.fresh) return no("evidence_unavailable");
  // A past alert on a result the person still reads in full stays as it was sent; one now read in summary keeps only
  // what its title still shows. A waiting one must match the rule's latest condition and urgency.
  const asSent = !!options.history && copy.full_access;
  if (rule && !asSent && !ruleMatches(rule, facts, view, d.source_connection_id)) return no("rule_changed");
  const urgency = urgencyOf(facts, view, options.now);
  if (!rule && !asSent && urgency.priority !== "high") return no("no_longer_urgent");
  if (asSent) return { ok: true, priority: d.priority, reason: d.reason, copy };
  return { ok: true, priority: alertPriority(rule ?? null, urgency), reason: rule ? rule.kind : urgency.reason!, copy };
}

/**
 * The result as collected now: the topic membership's judgment and delivery, the item's title and excerpt, and for a
 * change alert the cited change it was raised for (gone or different: none).
 */
async function currentFacts(db: Queryable, d: DeliveryRow): Promise<AlertFacts | null> {
  const row = (await db.query<{ selection_status: string; delivery_kind: string; title: string | null; excerpt: string | null }>(
    `SELECT gi.selection_status, gi.delivery_kind, si.title, si.excerpt
       FROM ${GOAL_MEMBERSHIP_SQL} gi JOIN source_items si ON si.id=gi.source_item_id AND si.space_id=gi.space_id
      WHERE gi.goal_id=$1 AND gi.space_id=$2 AND gi.source_item_id=$3 LIMIT 1`, [d.goal_id, d.item_space_id, d.source_item_id])).rows[0];
  if (!row) return null;
  let change: string | null = null;
  if (d.dedupe_key.startsWith("change:")) {
    const evidence = (await db.query<{ evidence_url: string }>(
      `SELECT evidence_url FROM source_goal_item_changes WHERE goal_id=$1 AND space_id=$2 AND source_item_id=$3 AND goal_run_id IS NOT DISTINCT FROM $4
          AND delivered_at IS NOT NULL AND delivery_kind='evidenced_change'`, [d.goal_id, d.item_space_id, d.source_item_id, d.goal_run_id])).rows;
    const wanted = d.dedupe_key.split(":")[2];
    change = evidence.find(e => keyHash(e.evidence_url).slice(0, 32) === wanted)?.evidence_url ?? null;
  }
  return {
    title: row.title ?? "", excerpt: row.excerpt, selection_status: row.selection_status, delivery_kind: row.delivery_kind,
    is_new: d.dedupe_key.startsWith("new:"), change_evidence: change, channel: d.goal_run_id === null, agent_urgent: d.agent_urgent,
  };
}
