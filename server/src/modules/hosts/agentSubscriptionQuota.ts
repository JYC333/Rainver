import type { SystemActionId } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { isInstanceAdminIn } from "../routeUtils/access.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import type { AgentRunRecord } from "../runs/repository.js";
import type { SystemActionExecutor } from "../systemActions/gateway.js";
import { listApiPlanUsageProviders, refreshApiPlanUsage } from "../providers/planUsage/service.js";
import { readSubscriptionQuotaPools } from "./subscriptionUsage.js";

const ACTION = "host.subscription_quota.read";

type QuotaRun = Pick<AgentRunRecord, "id" | "space_id" | "instructed_by_user_id">;

async function requirePrivateQuotaReader(db: Queryable, run: QuotaRun): Promise<string> {
  const userId = run.instructed_by_user_id;
  // Direct private chats only, even when a Room currently has just one reader.
  // A Room can later admit someone else to its recorded conversation.
  const allowed = userId && (await db.query(
    `SELECT 1 FROM runs r
       JOIN sessions s ON s.id = r.session_id AND s.space_id = r.space_id
       JOIN users u ON u.id = s.user_id AND u.status = 'active'
       JOIN space_memberships m ON m.space_id = s.space_id AND m.user_id = u.id AND m.status = 'active'
      WHERE r.id = $1 AND r.space_id = $2 AND r.instructed_by_user_id = $3
        AND r.status = 'running' AND r.visibility = 'private' AND r.owner_user_id = $3
        AND r.trigger_origin = 'manual' AND r.parent_run_id IS NULL
        AND s.user_id = $3 AND s.room_id IS NULL AND s.status = 'active'`,
    [run.id, run.space_id, userId],
  )).rows.length;
  if (!userId || !allowed) throw new HttpError(403, "Account quotas can be read only in your own private conversation");
  return userId;
}

export async function readAgentSubscriptionQuotas(db: Queryable, config: ServerConfig, run: QuotaRun) {
  const userId = await requirePrivateQuotaReader(db, run);
  const pools = await readSubscriptionQuotaPools(db, userId, await isInstanceAdminIn(db, config, userId));
  return pools.map(pool => ({
    label: pool.label,
    windows: pool.windows.map(window => ({
      label: window.label,
      used_pct: window.used_pct,
      remaining_pct: window.used_pct === null ? null : Math.max(0, 100 - window.used_pct),
      resets: window.resets,
      checked_at: window.checked_at,
    })),
    connections: pool.connections.map(connection => ({
      host: connection.host_name,
      runtime: connection.runtime_name,
      installation: connection.installation,
      online: connection.online,
      checked_at: connection.checked_at,
      status: connection.error === "not_logged_in" ? "not_logged_in"
        : connection.error ? "refresh_failed" : connection.checked_at ? "checked" : "unavailable",
    })),
  }));
}

export async function readAgentQuotaOverview(db: Queryable, config: ServerConfig, run: QuotaRun) {
  const userId = await requirePrivateQuotaReader(db, run);
  const providers = await listApiPlanUsageProviders(config, run.space_id, userId);
  const apiPlans = [];
  for (let start = 0; start < providers.length; start += 3) {
    const batch = await Promise.all(providers.slice(start, start + 3).map(async provider => {
      const label = { name: provider.name, vendor: provider.vendor };
      try {
        const snapshot = await refreshApiPlanUsage(config, run.space_id, userId, provider.provider_id);
        return {
          ...label, status: "measured" as const, checked_at: snapshot.checked_at,
          windows: snapshot.windows.map(window => ({
            label: window.label, used_pct: window.used_pct,
            remaining_pct: window.used_pct === null ? null : Math.max(0, 100 - window.used_pct),
            resets_at: window.resets_at,
          })),
        };
      } catch {
        return { ...label, status: "unavailable" as const, checked_at: null, windows: [] };
      }
    }));
    apiPlans.push(...batch);
  }
  // A provider can be revoked during the network wait. Recheck the list and
  // the private conversation before releasing the results.
  const visible = providers.length ? await listApiPlanUsageProviders(config, run.space_id, userId) : providers;
  const visibleIds = new Set(visible.map(provider => provider.provider_id));
  const accounts = await readAgentSubscriptionQuotas(db, config, run);
  return { accounts, apiPlans: apiPlans.filter((_, index) => visibleIds.has(providers[index]!.provider_id)) };
}

export function registerAgentSubscriptionQuotaExecutor(
  executors: Map<SystemActionId, SystemActionExecutor>, config: ServerConfig, run: AgentRunRecord,
): void {
  if (!config.databaseUrl || !run.session_id || !run.instructed_by_user_id || run.visibility !== "private") return;
  const db = getDbPool(config.databaseUrl);
  executors.set(ACTION, async () => {
    const { accounts, apiPlans } = await readAgentQuotaOverview(db, config, run);
    return {
      modelResult: { ok: true, tool: ACTION, source: "cached", accounts, api_plan_source: "live", api_plans: apiPlans },
      summary: { tool_name: ACTION, ok: true, account_count: accounts.length, api_plan_count: apiPlans.length },
    };
  });
}
