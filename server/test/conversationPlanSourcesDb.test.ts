import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { RoomConversationQuotaSchema } from "@rainver/protocol";
import type { ServerConfig } from "../src/config.js";
import { resolveProviderCommandStore } from "../src/modules/providers/commands/store.js";
import { __setPlanUsageFetchForTests, refreshApiPlanUsage } from "../src/modules/providers/planUsage/service.js";
import { setCliPlanLinkIn } from "../src/modules/providers/planUsage/links.js";
import { conversationPlanSources } from "../src/modules/providers/planUsage/conversationSources.js";
import { conversationQuota } from "../src/modules/rooms/quotaGate.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";

/**
 * A conversation's API plan quota sources (`providers/planUsage/conversationSources.ts`):
 * derived for the viewer alone from the Provider each Agent's newest Run
 * actually used, or the viewer's own link on the native copy it ran on.
 */
const db = useTestDatabase(import.meta.filename);
const space = randomUUID(), owner = randomUUID(), other = randomUUID(), project = randomUUID(), session = randomUUID(), host = randomUUID();
let home: string, config: ServerConfig, minimax: string, kimi: string, othersPlan: string;
const vendorFetch = vi.fn<typeof fetch>();
const agents: Record<string, string> = {}, versions: Record<string, string> = {};
const copies = { installations: { acp_minimax_code: [{ id: "own" }], claude_code: [{ id: "own" }] } };
const sources = (viewer = owner) => conversationPlanSources(db.pool, config, space, session, viewer);
const copy = (runtime_key: string) => ({ host_id: host, runtime_key, installation: "own" });

/** One Agent with one Run in the conversation: Provider-bound (recorded or only planned) or native on a Host thread. */
async function agentRun(name: string, backend: { recorded?: string; planned?: string; native?: string }, at = new Date().toISOString()) {
  const agent = agents[name] ?? randomUUID(), run = randomUUID();
  const version = versions[name] ?? randomUUID();
  await seedRun(db.pool, { id: run, space, owner, agent, version, existingAgent: Boolean(agents[name]), now: at });
  agents[name] = agent; versions[name] = version;
  let thread: string | null = null;
  if (backend.native) {
    thread = randomUUID();
    await db.pool.query(`INSERT INTO host_threads (id, space_id, execution_host_id, workspace_mode, session_id, agent_id,
      container_kind, runtime_key, runtime_installation, created_by_user_id, created_at, updated_at)
      VALUES ($1,$2,$3,'managed',$4,$5,'conversation',$6,'own',$7,now(),now())`, [thread, space, host, session, agent, backend.native, owner]);
  }
  await db.pool.query(`UPDATE runs SET session_id=$2, model_provider_id=$3, host_task_thread_id=$4, model_override_json=$5::jsonb WHERE id=$1`,
    [run, session, backend.recorded ?? null, thread,
      JSON.stringify({ conversation_backend: { schema_version: "conversation_backend.v1", model_provider_id: backend.planned ?? backend.recorded ?? null } })]);
  return agent;
}

beforeAll(async () => {
  if (!db.available) return;
  home = await mkdtemp(join(tmpdir(), "rainver-conversation-plan-"));
  config = { databaseUrl: db.connectionUri, rainverHome: home } as ServerConfig;
  await seedSpaceOwnerProject(db.pool, { space, owner, project });
  await seedSpaceMember(db.pool, { space, user: other });
  await db.pool.query(`INSERT INTO sessions (id, space_id, user_id, project_id, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, owner, project]);
  await db.pool.query(`INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at) VALUES ($1,$2,'m','laptop',now(),now())`, [host, owner]);
  await db.pool.query(`INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status, capabilities_json, created_at, updated_at)
    VALUES ($1,$2,$1,'Laptop','remote','linux_native','online',$3::jsonb,now(),now())`, [host, owner, JSON.stringify(copies)]);
  const store = resolveProviderCommandStore(config);
  const create = async (userId: string, name: string, base_url: string) =>
    (await store.createProvider(space, userId, { name, provider_type: "openai_compatible", base_url, api_key: `synthetic-${name}` }) as { id: string }).id;
  minimax = await create(owner, "My Token Plan", "https://api.minimaxi.com/anthropic");
  kimi = await create(owner, "My Kimi plan", "https://api.kimi.com/coding/v1");
  othersPlan = await create(other, "Their Token Plan", "https://api.minimaxi.com/anthropic");
  // Two Agents on my plan, one of them only planned (not yet dispatched); one on Kimi; one on someone else's plan.
  await agentRun("direct", { recorded: minimax });
  await agentRun("queued", { planned: minimax });
  await agentRun("kimi", { recorded: kimi });
  await agentRun("theirs", { recorded: othersPlan });
  // Native copies on my Host: MiniMax Code (linked below) and Claude Code (its own reader, never hinted).
  await agentRun("code", { native: "acp_minimax_code" });
  await agentRun("claude", { native: "claude_code" });
});
beforeEach(() => { __setPlanUsageFetchForTests(vendorFetch); });
afterEach(async () => {
  __setPlanUsageFetchForTests(null);
  if (db.available) await setCliPlanLinkIn(db.pool, config, space, owner, copy("acp_minimax_code"), null);
});
afterAll(async () => { if (home) await rm(home, { recursive: true, force: true }); });

it("resolves the viewer's own plan from the Provider each Agent's calls use, grouped across Agents, never another vendor or person", async ctx => {
  if (!db.available) return ctx.skip();
  expect(await sources()).toEqual([
    { key: `provider:${minimax}`, state: "available", provider_id: minimax, label: "My Token Plan", agent_ids: expect.arrayContaining([agents.direct, agents.queued]), via: ["model_provider"], revision: expect.stringMatching(/^rev:[0-9a-f]{32}$/) },
    { key: expect.stringMatching(/^copy:/), state: "unlinked", provider_id: null, label: expect.stringContaining("Laptop"), agent_ids: [agents.code], via: [] },
  ]);
  expect((await sources())[0]!.agent_ids).toHaveLength(2);
  // Another member sees only their own connection, for the Agent that runs on it — none of mine, no copy hints.
  expect(await sources(other)).toEqual([
    { key: `provider:${othersPlan}`, state: "available", provider_id: othersPlan, label: "Their Token Plan", agent_ids: [agents.theirs], via: ["model_provider"], revision: expect.any(String) },
  ]);
  expect(vendorFetch).not.toHaveBeenCalled();
});

it("adds a native copy through the viewer's own link, unavailable when the linked connection goes, and per person", async ctx => {
  if (!db.available) return ctx.skip();
  await setCliPlanLinkIn(db.pool, config, space, owner, copy("acp_minimax_code"), minimax);
  expect(await sources()).toEqual([expect.objectContaining({
    provider_id: minimax, agent_ids: expect.arrayContaining([agents.direct, agents.queued, agents.code]), via: ["cli_link", "model_provider"],
  })]);
  expect((await sources(other)).map(source => source.provider_id)).toEqual([othersPlan]);
  await db.pool.query("UPDATE model_provider_space_grants SET enabled=false WHERE provider_id=$1 AND space_id=$2", [minimax, space]);
  try {
    // No fallback to another plan: the Provider-bound Agents show nothing, the linked copy says its source is gone.
    expect(await sources()).toEqual([expect.objectContaining({ state: "unavailable", provider_id: null, agent_ids: [agents.code] })]);
  } finally { await db.pool.query("UPDATE model_provider_space_grants SET enabled=true WHERE provider_id=$1 AND space_id=$2", [minimax, space]); }
  await db.pool.query("UPDATE model_providers SET base_url='https://api.kimi.com/coding/v1' WHERE id=$1", [minimax]);
  try { expect((await sources()).every(source => source.provider_id === null)).toBe(true); }
  finally { await db.pool.query("UPDATE model_providers SET base_url='https://api.minimaxi.com/anthropic' WHERE id=$1", [minimax]); }
  // A copy the Host no longer reports is not a source, and the link writes nothing on read.
  await db.pool.query("UPDATE hosts SET capabilities_json=$2::jsonb WHERE id=$1", [host, JSON.stringify({ installations: { claude_code: [{ id: "own" }] } })]);
  try { expect((await sources()).some(source => source.agent_ids.includes(agents.code))).toBe(false); }
  finally { await db.pool.query("UPDATE hosts SET capabilities_json=$2::jsonb WHERE id=$1", [host, JSON.stringify(copies)]); }
});

it("follows the Agent's newest Run, and uses the conversation binding only before the first Run", async ctx => {
  if (!db.available) return ctx.skip();
  const later = new Date(Date.now() + 60_000).toISOString();
  await agentRun("direct", { native: "claude_code" }, later);
  try {
    expect((await sources()).find(source => source.provider_id === minimax)!.agent_ids).toEqual([agents.queued]);
  } finally { await db.pool.query("DELETE FROM runs WHERE agent_id=$1 AND created_at=$2::timestamptz", [agents.direct, later]); }
  const fresh = randomUUID();
  await seedRun(db.pool, { id: randomUUID(), space, owner, agent: fresh, version: randomUUID() });
  const profile = (await db.pool.query<{ id: string }>("SELECT id FROM agent_runtime_profiles WHERE agent_id=$1", [fresh])).rows[0]!.id;
  await db.pool.query(`INSERT INTO session_conversation_backends (id, space_id, session_id, bound_by_user_id, agent_id, runtime_profile_id,
    runtime_key_snapshot, backend_mode_snapshot, model_name_snapshot, model_provider_id_snapshot, created_at, updated_at)
    SELECT $1, $2, $3, $4, $5, id, runtime_key, 'model_provider', 'MiniMax-M2', $6, now(), now() FROM agent_runtime_profiles WHERE id=$7`,
  [randomUUID(), space, session, owner, fresh, minimax, profile]);
  expect((await sources()).find(source => source.provider_id === minimax)!.agent_ids).toEqual(expect.arrayContaining([agents.direct, agents.queued, fresh]));
});

it("names the linked plan of an Agent that has not run here yet, and lets its newest Run decide after that", async ctx => {
  if (!db.available) return ctx.skip();
  await setCliPlanLinkIn(db.pool, config, space, owner, copy("acp_minimax_code"), minimax);
  const fresh = randomUUID();
  const read = await conversationPlanSources(db.pool, config, space, session, owner,
    [{ agent_id: fresh, ...copy("acp_minimax_code") }, { agent_id: agents.kimi!, ...copy("acp_minimax_code") }]);
  expect(read).toHaveLength(1);
  expect(read[0]!.agent_ids).toContain(fresh);
  expect(read[0]!.agent_ids).not.toContain(agents.kimi);
});

it("rides on the conversation quota read for its viewer, inside the wire contract", async ctx => {
  if (!db.available) return ctx.skip();
  const quota = RoomConversationQuotaSchema.parse(await conversationQuota(db.pool, space, session, owner, config));
  expect(quota.plan_sources?.map(source => source.state)).toEqual(["available", "unlinked"]);
  // Native readers keep their own line: Claude Code stays a login, MiniMax Code is not one.
  expect(quota.logins).toHaveLength(1);
  expect(quota.logins[0]!.agent_ids).toContain(agents.claude);
  expect(quota.logins[0]!.account_label).toMatch(/^Claude Code/);
  expect((await conversationQuota(db.pool, space, session, other, config)).plan_sources?.map(source => source.provider_id)).toEqual([othersPlan]);
  expect(vendorFetch).not.toHaveBeenCalled();
});

it("moves the source revision with the key and with a revoked and restored grant, matching the reading taken, never from the key", async ctx => {
  if (!db.available) return ctx.skip();
  const store = resolveProviderCommandStore(config);
  const revision = async () => (await sources()).find(source => source.provider_id === minimax)!.revision!;
  vendorFetch.mockImplementation(async () => Response.json({ base_resp: { status_code: 0 }, model_remains: [{ model_name: "general", current_interval_remaining_percent: 75 }] }));
  const first = await revision();
  expect(await revision()).toBe(first);
  expect((await refreshApiPlanUsage(config, space, owner, minimax)).source_revision).toBe(first);
  await store.updateProvider(space, owner, minimax, { api_key: "synthetic-replaced-key" });
  const rekeyed = await revision();
  expect(rekeyed).not.toBe(first);
  expect((await refreshApiPlanUsage(config, space, owner, minimax)).source_revision).toBe(rekeyed);
  // Revoked, then restored: the grant row moves, so a reading kept from before is not this one.
  await db.pool.query("UPDATE model_provider_space_grants SET enabled=false, updated_at=now() WHERE provider_id=$1 AND space_id=$2", [minimax, space]);
  expect((await sources()).some(source => source.provider_id === minimax)).toBe(false);
  await db.pool.query("UPDATE model_provider_space_grants SET enabled=true, updated_at=now() + interval '1 second' WHERE provider_id=$1 AND space_id=$2", [minimax, space]);
  const restored = await revision();
  expect(restored).not.toBe(rekeyed);
  // Opaque: no key, fingerprint input or stored secret reference in what the viewer gets.
  const secretRef = (await db.pool.query<{ secret_ref: string }>("SELECT c.secret_ref FROM credentials c JOIN model_providers p ON p.credential_id=c.id WHERE p.id=$1", [minimax])).rows[0]!.secret_ref;
  const wire = JSON.stringify(await sources());
  expect(wire).not.toContain("synthetic-");
  expect(wire).not.toContain(secretRef);
});
