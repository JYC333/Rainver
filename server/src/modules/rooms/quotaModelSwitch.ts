import type { RuntimeSessionConfigSelection } from "@rainver/protocol";
import type { RunRecord } from "../runs/repository.js";
import { modelPoolGroup, modelUsage } from "../hosts/accountSelection.js";
import { hostInstallationOptions } from "../hosts/capabilities.js";
import { objectValue, type Queryable } from "../routeUtils/common.js";
import { fullerWindow } from "./subscriptionLogins.js";
import { readSubscriptionQuotaPolicy } from "../providers/subscriptionQuotaPolicy.js";
import { HostUsageQuotaSchema } from "@rainver/protocol";
import { acpModelChoiceNamesAlias, runModelSelection } from "../runs/runModelSelection.js";
import { canSwitchRetainedSessionModel } from "../runs/retainedModelSwitch.js";
import { runInterruption } from "../runs/runInterruption.js";
import { dropInterruptedSession } from "./interruptedSession.js";
import { hostThreadDispatchInputs } from "../hosts/threadDispatchInputs.js";
import { getRuntimeAdapterSpec } from "../runtimeAdapters/specs.js";

/**
 * Use the same resume id and occupancy rule as the eventual native dispatch.
 * A session the interrupted Run opened itself does not stand in the way: the
 * switch gives it up (`applyQuotaModelSwitch`) and the retry starts fresh.
 */
export async function quotaModelSwitchReady(db: Queryable, run: RunRecord): Promise<boolean> {
  const dispatch = hostThreadDispatchInputs(run);
  return !run.session_id || !dispatch.resume_session_id
    || runInterruption(run.model_override_json)?.started_session === true
    || await canSwitchRetainedSessionModel(db, dispatch.thread_id, dispatch.resume_session_id);
}

/** Same installed runtime and native login only; never a Provider/Host fallback. */
export async function quotaModelAlternative(db: Queryable, run: RunRecord): Promise<RuntimeSessionConfigSelection | null> {
  if (run.model_provider_id || objectValue(run.runtime_profile_snapshot_json).backend_mode !== "runtime_native"
    || objectValue(objectValue(run.model_override_json).conversation_backend).model_provider_id) return null;
  const row = (await db.query<{ capabilities_json: unknown; runtime_key: string; installation: string; quota_json: unknown }>(
    `SELECT host.capabilities_json, thread.runtime_key, thread.runtime_installation AS installation, usage.quota_json
       FROM host_threads thread JOIN hosts host ON host.id = thread.execution_host_id
       LEFT JOIN host_runtime_usage usage ON usage.host_id = host.id
         AND usage.runtime_key = thread.runtime_key AND usage.installation = thread.runtime_installation
      WHERE thread.id = $1 AND thread.space_id = $2 AND host.status <> 'revoked'`, [run.host_task_thread_id, run.space_id],
  )).rows[0];
  if (!row || row.runtime_key !== run.runtime_key || !await quotaModelSwitchReady(db, run)) return null;
  const quota = HostUsageQuotaSchema.safeParse(row.quota_json);
  // Separately metered allowances: only a model of another one is of use, and only while that one has room.
  const pooled = modelPoolGroup(row.runtime_key, null) !== "account";
  if (!pooled && quota.success && quota.data.available) {
    const window = fullerWindow(quota.data, new Date());
    const policy = await readSubscriptionQuotaPolicy(db, run.space_id);
    // A model change cannot recover a genuinely exhausted shared account.
    if (window && window.utilization >= policy.reserve_pct) return null;
  }
  const option = hostInstallationOptions(row.capabilities_json, row.runtime_key, row.installation)
    .find(option => option.category === "model" && option.type === "select");
  if (!option || option.type !== "select") return null;
  const selection = runModelSelection(run.model_override_json, "failed");
  const current = [selection.reported, selection.requested, option.current_value]
    .find(value => value && value !== "default");
  if (!current) return null;
  const usesAliases = getRuntimeAdapterSpec(row.runtime_key)?.model.acp_model_aliases === true;
  const currentChoice = option.options.find(choice => choice.value === current) ?? {value: current};
  const reserve = pooled ? (await readSubscriptionQuotaPolicy(db, run.space_id)).reserve_pct : 100;
  const usable = (model: string) => !pooled || (modelPoolGroup(row.runtime_key, model) !== modelPoolGroup(row.runtime_key, current)
    && (modelUsage(row.runtime_key, quota.data ?? null, model, new Date()).used ?? 0) < reserve);
  const choice = option.options.find(choice => choice.value !== "default" && choice.value !== current && usable(choice.value)
    && !(usesAliases && (acpModelChoiceNamesAlias(currentChoice, choice.value) || acpModelChoiceNamesAlias(choice, current))));
  return choice ? { id: option.id, type: "select", category: "model", value: choice.value } : null;
}

/**
 * Applies only the model choice, preserving the native thread and other
 * options. A session this Run opened on the exhausted model is not carried to
 * the new one: its cache is worthless there, and its context would be bought
 * again in full. A session the Run joined stays, within the occupancy rule.
 */
export async function applyQuotaModelSwitch(db: Queryable, run: RunRecord, alternative: RuntimeSessionConfigSelection): Promise<string> {
  const override = objectValue(run.model_override_json);
  const selections = (Array.isArray(override.acp_session_config) ? override.acp_session_config : [])
    .filter(entry => objectValue(entry).category !== "model");
  override.acp_session_config = [...selections, alternative];
  override.acp_session_config_source = "request";
  delete override.runtime_reported_model;
  await db.query(`UPDATE runs SET model_override_json = $3::jsonb WHERE space_id = $1 AND id = $2`,
    [run.space_id, run.id, JSON.stringify(override)]);
  await dropInterruptedSession(db, run);
  return String(alternative.value);
}
