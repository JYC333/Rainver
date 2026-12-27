import type { MonitoringCategory, WorkRunHistoryEntry, WorkRunTrigger, WorkVerification } from '@rainver/protocol';
import type { Queryable } from '../routeUtils/common.js';
import type { WorkRunOutcome } from './workRuns.js';

/**
 * The item's configuration version: what its runs ran, so a change of what it does starts its verification afresh
 * (`access/workRuns.ts`). When or whether it runs (its time rule, a pause) is not part of it. A Gmail rule's version is
 * its recorded version (`proposal_id`, ADR 0040 §3); other kinds hash the stored configuration columns that decide what
 * a run does. Null: no such item.
 */
const CONFIG_VERSION_SQL: Record<MonitoringCategory, string> = {
  automation: `SELECT md5(COALESCE((config_json - 'schedule' - 'cron' - 'timezone')::text,'')||'|'||agent_id||'|'||COALESCE(project_id,'')||'|'||COALESCE(project_folder_id,'')) AS v FROM automations WHERE id=$1 AND space_id=$2`,
  gmail_mailbox: `SELECT md5(id||'|'||generation::text) AS v FROM gmail_connections WHERE id=$1 AND space_id=$2`,
  gmail_monitor: `SELECT md5(COALESCE(criteria::text,'')||'|'||COALESCE(proposal_id,'')) AS v FROM gmail_monitor_rules WHERE id=$1 AND space_id=$2`,
  gmail_digest: `SELECT COALESCE(proposal_id,id) AS v FROM gmail_digests WHERE id=$1 AND space_id=$2`,
  gmail_application_update: `SELECT COALESCE(proposal_id,id) AS v FROM gmail_digests WHERE id=$1 AND space_id=$2`,
  project_monitoring: `SELECT COALESCE(active_version_id,id) AS v FROM project_information_monitorings WHERE id=$1 AND space_id=$2`,
  source_goal: `SELECT COALESCE(active_version_id,current_version_id,id) AS v FROM source_goals WHERE id=$1 AND space_id=$2`,
  source_channel: `SELECT md5(COALESCE(provider_query_json::text,'')||'|'||COALESCE(endpoint_url,'')||'|'||channel_type) AS v FROM source_channels WHERE id=$1 AND space_id=$2`,
  source_processing_rule: `SELECT md5(COALESCE((trigger_config_json - 'schedule' - 'cron' - 'timezone')::text,'')||'|'||COALESCE(input_config_json::text,'')||'|'||COALESCE(actions_json::text,'')||'|'||COALESCE(agent_id,'')) AS v FROM source_post_processing_rules WHERE id=$1 AND space_id=$2`,
  daily_capture_report: `SELECT md5(COALESCE((settings_json - 'enabled' - 'local_time' - 'timezone' - 'schedule')::text,'')) AS v FROM settings WHERE id=$1 AND settings_key='daily_capture_report.settings' AND $2::text IS NOT NULL`,
  phd_opportunity_search: `SELECT md5(COALESCE((metadata_json - 'schedule')::text,'')) AS v FROM scheduler_tasks WHERE id::text=$1 AND space_id=$2`,
  phd_reminders: `SELECT md5($1::text||'|'||$2::text) AS v`,
};

export async function workConfigVersion(db: Queryable, category: MonitoringCategory, spaceId: string, id: string): Promise<string | null> {
  try {
    return (await db.query<{ v: string | null }>(CONFIG_VERSION_SQL[category], [id, spaceId])).rows[0]?.v ?? null;
  } catch {
    return null;
  }
}

/** The item's latest runs, newest first (content-free; at most `limit`). */
export async function workRunHistory(db: Queryable, input: { spaceId: string; category: MonitoringCategory; itemId: string; currentVersion: string | null; limit?: number }): Promise<WorkRunHistoryEntry[]> {
  const rows = (await db.query<{ started_at: Date; finished_at: Date | null; trigger_source: WorkRunTrigger; outcome: WorkRunOutcome | null; failure_code: string | null; config_version: string }>(
    `SELECT started_at,finished_at,trigger_source,outcome,failure_code,config_version FROM work_run_records
      WHERE space_id=$1 AND category=$2 AND item_id=$3 ORDER BY started_at DESC, id DESC LIMIT $4`,
    [input.spaceId, input.category, input.itemId, Math.min(input.limit ?? 10, 20)])).rows;
  return rows.map((row) => ({
    started_at: new Date(row.started_at).toISOString(), finished_at: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    trigger: row.trigger_source, outcome: row.outcome ?? "running", failure_code: row.failure_code,
    current_version: input.currentVersion !== null && row.config_version === input.currentVersion,
  }));
}

/**
 * The item's verification from its runs of the current version only: the latest finished one's outcome, `running`
 * while a later one is under way, `unverified` with none. An older version's run, a policy decision or a proposal proves
 * nothing about this version. `by` is what triggered the proving run.
 */
export function workVerificationFrom(history: readonly WorkRunHistoryEntry[]): { verification: WorkVerification; by: WorkRunTrigger | null } {
  const current = history.filter((entry) => entry.current_version);
  const latest = current[0];
  if (!latest) return { verification: "unverified", by: null };
  if (latest.outcome === "running") return { verification: "running", by: latest.trigger };
  const verification: WorkVerification = latest.outcome === "wrote" ? "wrote" : latest.outcome === "no_match" ? "checked_no_match" : latest.outcome === "failed" ? "failed" : "unverified";
  return { verification, by: latest.trigger };
}
