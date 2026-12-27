import { type Queryable } from "../../routeUtils/common.js";

const DEFAULT_SETTINGS = { proactive: true, quiet_enabled: false, quiet_start: "22:00", quiet_end: "07:00", time_zone: "UTC", urgent_during_quiet: true, wechat: false };

export type SettingsRow = typeof DEFAULT_SETTINGS;

export async function settingsRow(db: Queryable, userId: string): Promise<SettingsRow> {
  return (await db.query<SettingsRow>(
    `SELECT proactive, quiet_enabled, quiet_start, quiet_end, time_zone, urgent_during_quiet, wechat FROM information_alert_settings WHERE user_id=$1`, [userId])).rows[0] ?? DEFAULT_SETTINGS;
}
