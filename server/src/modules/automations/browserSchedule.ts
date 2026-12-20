import { BrowserSettingsSchema, type BrowserReply, type BrowserSettings } from '@rainver/protocol';
import { sharedHostConnectionRegistry as hosts } from '../hosts/connectionRegistry.js';
import type { Queryable } from '../routeUtils/common.js';
import type { AutomationRow } from './repository.js';
import { computePreviousRunAt } from './schedule.js';

export async function scheduledBrowser(db: Queryable, auto: AutomationRow, lock = false) {
  if ((auto.config_json?.target_type ?? 'agent_run') !== 'agent_run') return;
  const row = (
    await db.query(
      `SELECT g.id,g.settings,g.host_id,g.paused,g.control_revision,h.status FROM browser_grants g
    LEFT JOIN hosts h ON h.id=g.host_id AND h.owner_user_id=g.user_id AND h.kind='remote'
    WHERE g.user_id=$1 AND g.agent_id=$2 AND g.task_key='*'
      AND g.settings @> '{"scheduled":true,"share_counts":true}'
      ${lock ? 'FOR SHARE OF g' : ''}`,
      [auto.owner_user_id, auto.agent_id],
    )
  ).rows[0];
  if (!row) return;
  const settings = BrowserSettingsSchema.parse(row.settings);
  if (settings.automation_id && settings.automation_id !== auto.id) return;
  return {
    id: String(row.id),
    host: String(row.host_id),
    paused: !!row.paused,
    revision: Number(row.control_revision),
    online: row.status === 'online',
    settings,
  };
}

type Grant = Awaited<ReturnType<typeof scheduledBrowser>>;
type Monitor = (host: string, browser: BrowserSettings['browser']) => Promise<BrowserReply>;

export function browserScheduleMonitor(): Monitor {
  const calls = new Map<string, Promise<BrowserReply>>();
  return (host, browser) => {
    const key = JSON.stringify([host, browser]);
    let call = calls.get(key);
    if (!call) {
      call = hosts.browser({ kind: 'monitor', host, browser }, undefined, 1200);
      calls.set(key, call);
    }
    return call;
  };
}

// The probe is advisory and never runs inside the schedule lock.
export async function probeBrowserSchedule(grant: Grant, monitor: Monitor) {
  if (!grant?.settings.catch_up_minutes || grant.paused || !grant.online || !hosts.isOnline(grant.host))
    return false;
  const browsers = [...new Set([grant.settings, ...(grant.settings.sites ?? [])].map(site => site.browser))];
  const replies = await Promise.all(browsers.map(browser => monitor(grant.host, browser)));
  return replies.every(reply => reply.status === 'connected' ||
    (reply.status === 'disconnected' && grant.settings.launch_browser));
}

// Keep the cursor due while offline. Once ready, one locked sweep consumes
// all elapsed slots against the same live grant and schedule configuration.
export function browserSlot(auto: AutomationRow, grant: Grant, ready: boolean, now: Date) {
  const minutes = grant?.settings.catch_up_minutes;
  if (!grant || !minutes || !auto.next_run_at) return { state: 'normal' } as const;
  const latest = Math.max(
    Date.parse(auto.next_run_at),
    computePreviousRunAt(auto.config_json, now).getTime(),
  );
  const slot = new Date(latest).toISOString();
  if (now.getTime() - latest > minutes * 60_000) return { state: 'expired', slot } as const;
  if (!ready || grant.paused || !grant.online || !hosts.isOnline(grant.host))
    return { state: 'waiting', slot } as const;
  return { state: 'ready', slot } as const;
}
