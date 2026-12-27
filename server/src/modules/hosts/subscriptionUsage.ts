import { createHash } from "node:crypto";
import { HostUsageQuotaSchema, subscriptionBillingName, subscriptionUsageProbe, type ConversationQuotaDisplayWindow, type HostUsageQuota, type SubscriptionAccountIdentity, type SubscriptionQuotaPool, type SubscriptionUsageList } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { installationNote, normalizeHostCapabilities, hasSubscriptionQuota } from "./capabilities.js";
import { isStale } from "./liveness.js";
import { getRuntimeAdapterSpec } from "../runtimeAdapters/specs.js";

/** Unknown logins remain connection-scoped, even on the same Rainver user. */
export function subscriptionPoolId(hostId: string, runtimeKey: string, installation: string, account?: SubscriptionAccountIdentity | null): string {
  const scope = account
    ? [account.provider, account.product, account.identity_kind ?? "vendor_id", account.account_id, account.organization_id]
    : [hostId, runtimeKey, installation];
  return createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}

/** Old Antigravity daemons stored the fullest independent bucket as a total. */
export function accountQuota(quota: HostUsageQuota): HostUsageQuota {
  if (quota.account?.product === "antigravity" || quota.windows?.some(w => /^(gemini|3p)-/.test(w.id))
    || (quota.windows?.length && quota.windows.every(w => w.scope === "model" || w.scope === "family"))) {
    return { ...quota, session_pct: null, session_resets: null, week_pct: null, week_resets: null };
  }
  // Named account meters take precedence over legacy summaries; scoped meters
  // such as seven_day_opus never replace seven_day.
  const session = quota.windows?.find(w => w.id === "five_hour" || w.id === "session");
  const week = quota.windows?.find(w => w.id === "seven_day" || w.id === "week");
  return { ...quota,
    ...(session ? { session_pct: session.used_pct, session_resets: session.resets } : {}),
    ...(week ? { week_pct: week.used_pct, week_resets: week.resets } : {}),
  };
}

export function quotaWindows(quota: HostUsageQuota): NonNullable<HostUsageQuota["windows"]> {
  quota = accountQuota(quota);
  const named = quota.windows ?? [];
  const includeAccount = !named.length || quota.account?.product === "claude" || named.some(w => /^(five_hour|seven_day)(_|$)/.test(w.id));
  return [
    ...(includeAccount && quota.session_pct !== null && !named.some(w => w.id === "five_hour" || w.id === "session")
      ? [{ id: "session", label: "Session", used_pct: quota.session_pct, resets: quota.session_resets }] : []),
    ...(includeAccount && quota.week_pct !== null && !named.some(w => w.id === "seven_day" || w.id === "week")
      ? [{ id: "week", label: "Weekly", used_pct: quota.week_pct, resets: quota.week_resets }] : []),
    ...named,
  ];
}

/** The windows of one login as a conversation shows them, each in the allowance it belongs to. */
export function quotaDisplayWindows(runtimeKey: string, quota: HostUsageQuota, checkedAt: string): ConversationQuotaDisplayWindow[] {
  if (!quota.available) return [];
  const antigravity = quota.account?.product === "antigravity" || subscriptionUsageProbe(runtimeKey)?.billing_product === "antigravity";
  const group = (window: { id: string; scope?: string }): ConversationQuotaDisplayWindow["group"] =>
    window.id === "cursor_own_models" || (antigravity && /^gemini-/.test(window.id)) ? "native"
      : window.id === "cursor_other_models" || (antigravity && /^3p-/.test(window.id)) ? "third_party"
        : window.scope === "model" || window.scope === "family" ? "other" : "account";
  return quotaWindows(quota).filter(window => window.id.length > 0).slice(0, 64).map(window => ({
    id: window.id, label: window.label || window.id,
    ...(window.starts_at ? { starts_at: window.starts_at } : {}),
    group: group(window),
    utilization: window.used_pct === null ? null : Math.max(0, Math.min(100, window.used_pct)),
    resets: window.resets?.slice(0, 512) ?? null,
    checked_at: quota.window_checked_at?.[window.id] ?? checkedAt,
  }));
}

interface SourceRow {
  host_id: string; host_name: string; kind: string; status: string; last_heartbeat_at: string | null;
  capabilities_json: unknown; runtime_key: string | null; installation: string | null;
  quota_json: unknown; checked_at: string | null;
}

export async function readSubscriptionQuotaPools(db: Queryable, userId: string, instanceAdmin: boolean, now = new Date()): Promise<SubscriptionQuotaPool[]> {
  return (await readSubscriptionUsage(db, userId, instanceAdmin, now)).items;
}

/**
 * Apply the existing Host quota read gate BEFORE any account grouping. Copies
 * of runtimes without a declared reader are listed as unsupported under the
 * same gate; they are never probed and never join a pool.
 */
export async function readSubscriptionUsage(db: Queryable, userId: string, instanceAdmin: boolean, now = new Date()): Promise<Required<SubscriptionUsageList>> {
  const result = await db.query<SourceRow>(
    `SELECT host.id AS host_id, host.name AS host_name, host.kind, host.status, host.last_heartbeat_at,
            host.capabilities_json, usage.runtime_key, usage.installation, usage.quota_json, usage.checked_at
       FROM hosts host LEFT JOIN host_runtime_usage usage ON usage.host_id = host.id
      WHERE host.status <> 'revoked'
        AND ((host.kind = 'remote' AND host.owner_user_id = $1) OR (host.kind = 'server' AND $2))
      ORDER BY host.id, usage.runtime_key, usage.installation`, [userId, instanceAdmin],
  );
  const pools = new Map<string, SubscriptionQuotaPool>();
  const unsupported: Required<SubscriptionUsageList>["unsupported"] = [];
  const latestCheckedAtByPool = new Map<string, number>();
  const windowIndexesByPool = new Map<string, Map<string, number>>();
  const hosts = new Map<string, SourceRow[]>();
  for (const row of result.rows) {
    const rows = hosts.get(row.host_id);
    if (rows) rows.push(row);
    else hosts.set(row.host_id, [row]);
  }
  for (const rows of hosts.values()) {
    const host = rows[0]!;
    const usageByRuntime = new Map<string, Map<string, SourceRow>>();
    for (const row of rows) {
      if (row.runtime_key === null || row.installation === null) continue;
      let installations = usageByRuntime.get(row.runtime_key);
      if (!installations) {
        installations = new Map();
        usageByRuntime.set(row.runtime_key, installations);
      }
      if (!installations.has(row.installation)) installations.set(row.installation, row);
    }
    const capabilities = normalizeHostCapabilities(host.capabilities_json);
    for (const [runtimeKey, copies] of Object.entries(capabilities.installations)) {
      const runtimeName = getRuntimeAdapterSpec(runtimeKey)?.display_name ?? runtimeKey;
      if (!hasSubscriptionQuota(runtimeKey)) {
        for (const copy of copies) unsupported.push({ host_id: host.host_id, host_name: host.host_name, runtime_key: runtimeKey, runtime_name: runtimeName, installation: copy.id, ...(copy.native_account ? { account_label: copy.native_account.label } : {}) });
        continue;
      }
      const usageByInstallation = usageByRuntime.get(runtimeKey);
      for (const copy of copies) {
        const row = usageByInstallation?.get(copy.id);
        const parsed = HostUsageQuotaSchema.safeParse(row?.quota_json);
        const quota = copy.logged_in === false ? null : parsed.success ? parsed.data : null;
        const account = quota?.account ?? null;
        const id = subscriptionPoolId(host.host_id, runtimeKey, copy.id, account);
        const productName = subscriptionBillingName(account?.product) ?? runtimeName;
        const pool: SubscriptionQuotaPool = pools.get(id) ?? { id, account, label: account ? `${productName} · ${account.account_id.slice(0, 8)}${account.organization_id ? ` / ${account.organization_id.slice(0, 6)}` : ''}` : `${runtimeName} · ${host.host_name} · ${installationNote(copy.id, copy.native_account?.label) ?? copy.id}`, windows: [], connections: [] };
        const measurement = row?.checked_at ? new Date(row.checked_at) : null;
        const measuredAtMs = measurement?.getTime() ?? NaN;
        const latestCheckedAt = latestCheckedAtByPool.get(id) ?? -Infinity;
        if (quota?.account_display && (!pool.account_display || !pool.connections.length ||
          measuredAtMs > latestCheckedAt)) {
          pool.account_display = quota.account_display;
        }
        const checkedAt = measurement?.toISOString() ?? null;
        latestCheckedAtByPool.set(id, Math.max(latestCheckedAt, measuredAtMs || 0));
        pool.connections.push({ host_id: host.host_id, host_name: host.host_name, runtime_key: runtimeKey, runtime_name: runtimeName,
          installation: copy.id, ...(copy.native_account ? { account_label: copy.native_account.label } : {}), online: host.status === "online" && !isStale(host.last_heartbeat_at), can_refresh: true,
          checked_at: checkedAt, error: copy.logged_in === false ? "not_logged_in" : quota?.error ?? null,
          ...(quota?.verification_url ? { verification_url: quota.verification_url } : {}) });
        if (quota?.available && checkedAt) {
          let windowIndexes = windowIndexesByPool.get(id);
          if (!windowIndexes) {
            windowIndexes = new Map();
            windowIndexesByPool.set(id, windowIndexes);
          }
          for (const window of quotaWindows(quota)) {
            const resetsAt = window.resets ? Date.parse(window.resets.replace(/^Resets\s+/i, "")) : NaN;
            if (Number.isFinite(resetsAt) && resetsAt <= now.getTime()) continue;
            const measuredAt = quota.window_checked_at?.[window.id] ?? checkedAt;
            const previous = windowIndexes.get(window.id);
            const snapshot = { ...window, checked_at: measuredAt };
            if (previous === undefined) {
              windowIndexes.set(window.id, pool.windows.length);
              pool.windows.push(snapshot);
            } else if (Date.parse(measuredAt) > Date.parse(pool.windows[previous]!.checked_at)) {
              pool.windows[previous] = snapshot;
            }
          }
        }
        pools.set(id, pool);
      }
    }
  }
  return {
    items: [...pools.values()].sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id)),
    unsupported: unsupported.sort((a, b) => a.host_name.localeCompare(b.host_name) || a.runtime_name.localeCompare(b.runtime_name) || a.installation.localeCompare(b.installation)),
  };
}
