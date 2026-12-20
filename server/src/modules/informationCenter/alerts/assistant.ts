/**
 * `information.alert.manage`: the person's own Web personal Assistant manages their Information Center alerts.
 *
 * The same writers as the person's own commands (`store.ts`), in the person's own personal Assistant turn alone
 * (`libraryLinkReader`) while its launch is current. A rule names only a topic or Source the person reads now. A rule
 * the Assistant adds is stored as the Agent's (`created_by` `agent`, with this Run) and listed with the others, where
 * the person can pause, change or cancel it. The model receives rules, settings and counts only, never an alerted
 * result. Budget: at most `INFORMATION_AGENT_ALERT_DAILY_BUDGET` Agent changes per person in any rolling day, counted
 * under the person's alert-writer fence (`lockAlertWriter`, shared with their page); `list` is free.
 */
import { INFORMATION_AGENT_ALERT_DAILY_BUDGET, InformationAlertManageInputSchema, type InformationAlertRule, type SystemActionId } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { lockPersonalReceiptSpace } from "../../access/personalSpace.js";
import { launchReads } from "../../agents/personalAccountRead.js";
import { dbPool, HttpError, withQueryableTransaction, type Queryable } from "../../routeUtils/common.js";
import type { AgentRunRecord, RunRecord } from "../../runs/repository.js";
import { runToolRequest } from "../../runs/runToolRequest.js";
import type { SystemActionExecutor } from "../../systemActions/gateway.js";
import { libraryLinkReader } from "../../sources/libraryLinks/turn.js";
import { cancelRule, createRule, lockAlertWriter, readRules, readSettings, updateRule, writeSettings } from "./store.js";

const TOOL = "information.alert.manage";
type Refusal = "information_personal_assistant_required" | "information_alert_budget_exhausted" | "information_alert_refused";
const refusal = (error: Refusal, message: string) => ({ modelResult: { ok: false as const, error, message }, summary: { tool_name: TOOL, ok: false, error } });

/**
 * Agent changes in the last day: rules it added, and rules (cancelled ones included) and settings it last changed
 * (`agent_changed_at`). A rule changed again the same day counts once, so changes stay bounded by the rule limit.
 */
async function agentChangesToday(db: Queryable, person: string): Promise<number> {
  return (await db.query<{ n: number }>(
    `SELECT ((SELECT count(*) FROM information_alert_rules WHERE user_id=$1 AND ((created_by='agent' AND created_at > now() - interval '1 day') OR agent_changed_at > now() - interval '1 day'))
           + (SELECT count(*) FROM information_alert_settings WHERE user_id=$1 AND agent_changed_at > now() - interval '1 day'))::int AS n`,
    [person])).rows[0]!.n;
}

/**
 * Rules as this model may receive them: ids, kinds, states and the person's own keyword, never a topic's or Source's
 * name. A name would have to pass the Space's egress switch, the Source's release to this destination and be
 * recorded as read (`information.center.read` does that for follows and their Sources); this tool proves none of it.
 */
const modelRules = (rules: InformationAlertRule[]) => rules.map(rule => ({ ...rule, target_name: null }));

async function recentCounts(db: Queryable, person: string) {
  const row = (await db.query<{ sent: number; waiting: number }>(
    `SELECT count(*) FILTER (WHERE status='sent')::int AS sent, count(*) FILTER (WHERE status IN ('queued','held'))::int AS waiting
       FROM information_alert_deliveries WHERE user_id=$1 AND created_at > now() - interval '7 days'`, [person])).rows[0]!;
  return { sent: row.sent, waiting: row.waiting };
}

export async function manageAlertsForAssistant(config: ServerConfig, run: RunRecord, rawInput: unknown) {
  const input = InformationAlertManageInputSchema.parse(rawInput);
  const caller = runToolRequest();
  const pool = dbPool(config);
  const person = caller?.launchId && !caller.signal?.aborted ? await libraryLinkReader(pool, run) : null;
  if (!person || !caller) return refusal("information_personal_assistant_required", "Alerts are managed only in the person's own personal Assistant conversation. Say so, and that they can ask there or use Information → Alerts in the app.");
  return withQueryableTransaction(pool, async tx => {
    const personalSpaceId = await lockPersonalReceiptSpace(tx, person);
    if (await launchReads(tx, run as AgentRunRecord, caller, true) === null) throw new HttpError(403, "The alert launch is no longer authorized.");
    await lockAlertWriter(tx, person);
    const used = await agentChangesToday(tx, person);
    if (input.action !== "list" && used >= INFORMATION_AGENT_ALERT_DAILY_BUDGET) {
      return refusal("information_alert_budget_exhausted", `The Assistant has made ${used} alert changes for this person in the last day, its daily limit. Nothing changed: tell them they can change alerts themselves under Information → Alerts, or ask again tomorrow.`);
    }
    try {
      if (input.action === "create") await createRule(tx, person, personalSpaceId, input.rule, { createdBy: "agent", runId: run.id });
      else if (input.action === "update") await updateRule(tx, person, { rule_id: input.rule_id, status: input.status, urgent: input.urgent, keyword: input.keyword }, "agent");
      else if (input.action === "cancel") await cancelRule(tx, person, input.rule_id, "agent");
      else if (input.action === "settings") await writeSettings(tx, person, personalSpaceId, input.settings, "agent");
    } catch (error) {
      if (error instanceof HttpError && error.statusCode < 500) {
        // A topic or Source the person does not read and a rule that is not theirs read the same: nothing names either.
        const body = error.responseBody as { code?: unknown } | undefined;
        const code = typeof body?.code === "string" ? body.code : null;
        return refusal("information_alert_refused", code ? `Refused (${code}): ${error.message}. Nothing changed; read action list or information.center.read show follows again and copy the ids exactly.` : "Refused. Nothing changed.");
      }
      throw error;
    }
    const after = await agentChangesToday(tx, person);
    return {
      modelResult: {
        ok: true as const,
        rules: modelRules(await readRules(tx, person)), settings: await readSettings(tx, person), recent_alerts: await recentCounts(tx, person),
        budget_remaining: Math.max(0, INFORMATION_AGENT_ALERT_DAILY_BUDGET - after),
        next_step: input.action === "list"
          ? "Answer from these rules and settings; they carry ids, not names: match a rule's goal_id or source_connection_id to information.center.read show follows to say what it is about. To change one, call this tool again with its rule_id."
          : "Tell the person what changed. They can see, pause, change or cancel every rule under Information → Alerts. Explicit rules always alert; without one only urgent results do, the rest stay in Recommended.",
      },
      summary: { tool_name: TOOL, ok: true },
    };
  });
}

export function registerInformationAlertExecutor(executors: Map<SystemActionId, SystemActionExecutor>, config: ServerConfig, run: RunRecord): void {
  executors.set(TOOL as SystemActionId, async input => manageAlertsForAssistant(config, run, input));
}
