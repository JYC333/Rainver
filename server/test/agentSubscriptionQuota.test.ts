import { expect, it, vi } from "vitest";
import type { ServerConfig } from "../src/config.js";
import { readAgentQuotaOverview, readAgentSubscriptionQuotas } from "../src/modules/hosts/agentSubscriptionQuota.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";

import * as planUsage from "../src/modules/providers/planUsage/service.js";

const run = { id: "run", space_id: "space", instructed_by_user_id: "owner" };
const config = {} as ServerConfig;

it("refuses a conversation that fails the private owner gate before querying accounts", async () => {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  await expect(readAgentSubscriptionQuotas({ query } as Queryable, config, run)).rejects.toMatchObject({ statusCode: 403 });
  expect(query).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledWith(expect.stringContaining("s.room_id IS NULL"), ["run", "space", "owner"]);
});

it("returns remaining quota from the owner's cache without account identifiers or probe errors", async () => {
  const query = vi.fn().mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [{
    host_id: "desk", host_name: "Desk", status: "online", last_heartbeat_at: new Date().toISOString(),
    capabilities_json: { installations: { codex_cli: [{ id: "own", logged_in: true }] } },
    runtime_key: "codex_cli", installation: "own", checked_at: new Date().toISOString(),
    quota_json: { available: true, session_pct: 25, session_resets: null, week_pct: null, week_resets: null, error: "raw probe error" },
  }] });
  const accounts = await readAgentSubscriptionQuotas({ query } as Queryable, config, run);
  expect(query).toHaveBeenLastCalledWith(expect.stringContaining("host.owner_user_id = $1"), ["owner", false]);
  expect(accounts).toMatchObject([{ windows: [{ used_pct: 25, remaining_pct: 75 }], connections: [{ status: "refresh_failed" }] }]);
  expect(JSON.stringify(accounts)).not.toContain("raw probe error");
});

it("returns live API plan reset times alongside cached CLI accounts and omits revoked providers", async () => {
  const mini = { provider_id: "mini", vendor: "minimax" as const, name: "MiniMax" };
  const gone = { provider_id: "gone", vendor: "kimi" as const, name: "Revoked" };
  using listProviders = vi.spyOn(planUsage, "listApiPlanUsageProviders")
    .mockResolvedValueOnce([mini, gone]).mockResolvedValueOnce([mini]);
  const reset = "2026-11-27T23:00:00Z";
  using refresh = vi.spyOn(planUsage, "refreshApiPlanUsage")
    .mockResolvedValueOnce({ provider_id: "mini", checked_at: "2026-11-27T22:00:00Z",
      windows: [{ id: "week", label: "Weekly", used_pct: 20, resets_at: reset }] })
    .mockRejectedValueOnce(new Error("private vendor detail"));
  const query = vi.fn().mockResolvedValueOnce({ rows: [{}] })
    .mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [] });

  const result = await readAgentQuotaOverview({ query } as Queryable, config, run);
  expect(listProviders).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledWith(config, "space", "owner", "mini");
  expect(result).toMatchObject({ accounts: [], apiPlans: [{
    name: "MiniMax", windows: [{ used_pct: 20, remaining_pct: 80, resets_at: reset }],
  }] });
  expect(result.apiPlans).toHaveLength(1);
});

it("does not query API accounts without private conversation access", async () => {
  using listProviders = vi.spyOn(planUsage, "listApiPlanUsageProviders");
  const query = vi.fn().mockResolvedValue({ rows: [] });
  await expect(readAgentQuotaOverview({ query } as Queryable, config, run)).rejects.toMatchObject({ statusCode: 403 });
  expect(listProviders).not.toHaveBeenCalled();
});
