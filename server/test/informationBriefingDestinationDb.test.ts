import { runtimeConfig } from "./support/runtimeConfig.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InvocationDelivery } from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { AGENT, CONNECTION, HOST, OWNER, PROFILE, SPACE, briefingWorld, manual } from "./support/briefingFixture.js";
import { executeRemoteHostCliAdapter, type RemoteBindingPort } from "../src/modules/runs/remoteHostCliAdapter.js";
import { HostConnectionRegistry, type HostFrameSink } from "../src/modules/hosts/connectionRegistry.js";
import { ProviderProxyLeaseRegistry, providerProxyLeaseUrl, setProviderProxyBaseUrlForProcess } from "../src/modules/providers/proxy/lease.js";
import { startProviderProxyServer } from "../src/modules/providers/proxy/server.js";
import { resolveProviderCommandStore } from "../src/modules/providers/commands/store.js";
import { updateRetrievalSettings } from "../src/modules/spaces/writers.js";
import { waitForBlockedBy } from "./support/lockWait.js";
import { PgAgentRepository } from "../src/modules/agents/repository.js";
import { RuntimeContextPolicyRepository } from "../src/modules/policy/runtimeContextPolicyRepository.js";
import { buildRunOrchestration } from "../src/modules/runs/orchestrationFactory.js";
import { assertBriefingDispatch } from "../src/modules/informationDigest/briefing/settlement.js";
import { createProductionRuntimeContextInvocationGateway } from "../src/modules/runtimeContext/gateway.js";

// A briefing Run's material may reach only the model its Run is bound to.
// The production orchestrator's dispatch guard and the Invocation Delivery of
// the Run's request both judge the Source's consent on that fixed binding,
// never on the runtime Profile the Run was routed from, which a canonical
// edit may change afterwards. The Host and upstream receive only synthetic
// frames and requests through test transports.
const db = useTestDatabase(import.meta.filename, { max: 10 });
const w = briefingWorld(db);
const owner = { spaceId: SPACE, userId: OWNER };
const SECRET = "BRIEFING_SOURCE_PRIVATE_TEXT";
const LOCAL_ONLY = `'{"allow_external_model_egress":false,"allow_local_provider_egress":true}'::jsonb`;
const ALLOW_ALL = `'{"allow_external_model_egress":true,"allow_local_provider_egress":true}'::jsonb`;

beforeEach(async () => {
  if (!db.available) return;
  await w.seed();
  await db.pool.query(`UPDATE space_memberships SET role='admin' WHERE space_id=$1 AND user_id=$2`, [SPACE, OWNER]);
  await new RuntimeContextPolicyRepository(db.pool).write(owner, "space", SPACE, { base_version_id: null, policy: { constraints: {}, preferences: {} }, reason: "Isolated synthetic default policy" });
});

/** A trusted local model server granted to the Space, and the fixture Host able to run opencode too. */
async function localProvider() {
  const provider = randomUUID();
  await db.pool.query(
    `INSERT INTO model_providers (id,space_id,owner_user_id,name,provider_type,base_url,default_model,enabled,capabilities_json,config_json,created_at,updated_at)
     VALUES ($1,$2,$3,'Local','openai_compatible','http://127.0.0.1:11434/v1','llama3',true,'{}'::jsonb,$4::jsonb,now(),now())`,
    [provider, SPACE, OWNER, JSON.stringify({ deployment: "trusted_local", openai_compatible_base_url: "http://127.0.0.1:11434/v1" })],
  );
  await db.pool.query(
    `INSERT INTO model_provider_space_grants (id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$4,true,false,now(),now())`,
    [randomUUID(), provider, SPACE, OWNER],
  );
  const host = (await db.pool.query(`SELECT id, capabilities_json FROM hosts WHERE owner_user_id=$1`, [OWNER])).rows[0];
  const capabilities = host.capabilities_json;
  capabilities.runtimes.push("opencode");
  capabilities.versions.opencode = "fixture";
  capabilities.installations.opencode = [{ id: "own", version: "fixture", logged_in: true, options: { session_available: true, config_options: [] }, health_check_protocol: "acp" }];
  await db.pool.query(`UPDATE hosts SET capabilities_json=$2 WHERE id=$1`, [host.id, capabilities]);
  return provider;
}

/** The canonical Profile edit: the same id now describes opencode on the local provider. */
const profileToLocal = (provider: string) =>
  new PgAgentRepository(db.pool).updateRuntimeProfile(SPACE, AGENT, PROFILE, { runtimeKey: "opencode", backendMode: "model_provider", modelProviderId: provider, modelName: "llama3", actorUserId: OWNER });

/**
 * Requests a Project briefing over the secret material and binds its Run as
 * orchestration does — onto the native external CLI on the Host, or onto the
 * Host CLI bound to the local provider through its proxy lease — then writes
 * the production execution control. `deliver()` prepares the Run's request
 * Delivery.
 */
async function boundBriefingRun(binding: { local: string } | "native") {
  await w.material(SECRET);
  const requested = await w.service().request(w.adapter(), OWNER, manual);
  const run = await w.runOf(requested.briefing.id);
  const local = binding === "native" ? null : binding.local;
  await db.pool.query(
    `UPDATE runs SET runtime_profile_id=$2, runtime_profile_selection_source='explicit', runtime_key=$3, model_provider_id=$4, runtime_profile_snapshot_json=$5::jsonb WHERE id=$1`,
    [run.id, PROFILE, local ? "opencode" : "claude_code", local, JSON.stringify(local ? { backend_mode: "model_provider", model_provider_id: local, model_name: "llama3" } : { backend_mode: "runtime_native" })],
  );
  const routed = (await w.runs().getRun(SPACE, run.id))!;
  const orchestration = buildRunOrchestration(w.config()).orchestration as unknown as { executionControlSnapshotWriter: (run: unknown, inputs: unknown) => Promise<{ id: string; work_context_setup_ref: { id: string } }> };
  const control = await orchestration.executionControlSnapshotWriter(routed, {});
  const setup = (await db.pool.query(`SELECT * FROM work_context_setups WHERE id=$1`, [control.work_context_setup_ref.id])).rows[0];
  return {
    routed,
    deliver: () => createProductionRuntimeContextInvocationGateway(db.pool).prepareInvocation({
      identity: owner, invocationId: routed.id, executionControlSnapshotId: control.id,
      runtimeKey: local ? "opencode" : "claude_code", providerId: local, usageSourceId: `run:${routed.id}:briefing`,
      turn: { work_context_scope_id: setup.work_context_scope_id, expected_setup_version: Number(setup.version), current_message_ref: { type: "run_request", id: routed.id }, one_off_refs: [], invocation_purpose: "agent_task" },
    }).then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error })),
    accepted: async () => (await db.pool.query(`SELECT count(*)::int n FROM invocation_deliveries WHERE invocation_id=$1`, [routed.id])).rows[0].n as number,
  };
}

const refused = { ok: false, error: { statusCode: 403, code: "briefing_access_changed" } };

describe("A briefing Run's Source egress is judged on the destination its Run is bound to", () => {
  it("generates on a Run legitimately bound to a trusted local provider the Source admits", async (ctx) => {
    if (!db.available) return ctx.skip();
    const provider = await localProvider();
    await profileToLocal(provider);
    const run = await boundBriefingRun({ local: provider });
    await db.pool.query(`UPDATE source_connections SET consent_json=${LOCAL_ONLY} WHERE id=$1`, [CONNECTION]);
    await expect(assertBriefingDispatch(w.config(), run.routed, db.pool)).resolves.toBeUndefined();
    const delivery = await run.deliver();
    expect(delivery.ok).toBe(true);
    if (delivery.ok) {
      expect(delivery.value.runtime_key).toBe("opencode");
      expect(JSON.stringify(delivery.value.message_blocks)).toContain(SECRET);
    }
    expect(await run.accepted()).toBe(1);
  });

  it("refuses a Run bound to the external native CLI after its Profile was canonically edited to the local provider, with nothing accepted", async (ctx) => {
    if (!db.available) return ctx.skip();
    const run = await boundBriefingRun("native");
    const provider = await localProvider();
    await profileToLocal(provider);
    await db.pool.query(`UPDATE source_connections SET consent_json=${LOCAL_ONLY} WHERE id=$1`, [CONNECTION]);
    await expect(assertBriefingDispatch(w.config(), run.routed, db.pool)).rejects.toMatchObject({ statusCode: 403, code: "briefing_access_changed" });
    expect(await run.deliver()).toMatchObject(refused);
    expect(await run.accepted()).toBe(0);
  });

  it("delivers the same external Run once its Source consents to external models: the refusal was the Source's, on the fixed destination", async (ctx) => {
    if (!db.available) return ctx.skip();
    const run = await boundBriefingRun("native");
    const provider = await localProvider();
    await profileToLocal(provider);
    await db.pool.query(`UPDATE source_connections SET consent_json=${ALLOW_ALL} WHERE id=$1`, [CONNECTION]);
    await expect(assertBriefingDispatch(w.config(), run.routed, db.pool)).resolves.toBeUndefined();
    const delivery = await run.deliver();
    expect(delivery.ok).toBe(true);
    if (delivery.ok) {
      expect(delivery.value.runtime_key).toBe("claude_code");
      expect(JSON.stringify(delivery.value.message_blocks)).toContain(SECRET);
    }
    expect(await run.accepted()).toBe(1);
  });
});

describe("A launch's model lease is never wider than the Delivery it carries (real gateway Delivery, real Host adapter)", () => {
  class Sink implements HostFrameSink { sent: Record<string, unknown>[] = []; send(frame: Record<string, unknown>) { this.sent.push(frame); } close() {} }

  /** The Provider's grant reaches it through a proxy profile; `bypass` exempts the local upstream (a direct route). */
  async function routedGrant(provider: string) {
    const profile = randomUUID();
    await db.pool.query(
      `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
       VALUES ($1,$2,'Office proxy','http_proxy','http://127.0.0.1:9','',true,now(),now())`, [profile, SPACE]);
    await db.pool.query("UPDATE model_provider_space_grants SET network_profile_id=$2 WHERE provider_id=$1", [provider, profile]);
    return (bypass: boolean) => db.pool.query("UPDATE network_profiles SET no_proxy=$2 WHERE id=$1", [profile, bypass ? "127.0.0.1" : ""]);
  }

  /** The prepared Delivery dispatched through the production Host adapter; the Host only receives frames. */
  async function launch(
    run: { id: string }, provider: string, delivery: InvocationDelivery, leases: ProviderProxyLeaseRegistry,
    whileRunning?: () => Promise<void>,
  ) {
    const registry = new HostConnectionRegistry(), sink = new Sink();
    registry.registerConnection(HOST, sink);
    const bindings: RemoteBindingPort = {
      async resolve() { return { provider_id: provider, model: "llama3" }; },
      async record() {},
      async profileScope() { return { agent_id: AGENT, container_kind: "agent" as const, container_id: AGENT }; },
    };
    const execution = executeRemoteHostCliAdapter({ run, prompt: "", model: null, invocation_delivery: delivery } as never, HOST, null,
      { connectionRegistry: registry, bindings, config: runtimeConfig(w.config()), db: db.pool, leaseRegistry: leases, policyEnforcer: async () => ({ status: "allow" as const, policy_decision_record_id: null }) });
    const launched = await Promise.race([
      vi.waitUntil(() => sink.sent.some(frame => frame.type === "launch"), { timeout: 30_000 }).then(() => true),
      execution.then(() => false),
    ]);
    const frame = sink.sent.find(f => f.type === "launch") as Record<string, unknown> | undefined;
    if (launched) {
      try {
        await whileRunning?.();
      } finally {
        registry.receiveComplete(HOST, run.id, { exit_code: 0, timed_out: false, error: null }, String(frame!.launch_id));
        await execution;
      }
    }
    return { launched, result: await execution };
  }

  it("refuses the round trip external admission → local Delivery → external lease; a direct route at launch is leased locally", async (ctx) => {
    if (!db.available) return ctx.skip();
    setProviderProxyBaseUrlForProcess("http://server:8790", "http://proxy.example.invalid:8790");
    const minted = vi.spyOn(ProviderProxyLeaseRegistry.prototype, "create");
    try {
      const provider = await localProvider();
      await profileToLocal(provider);
      const bypass = await routedGrant(provider);
      await db.pool.query(`UPDATE source_connections SET consent_json=${LOCAL_ONLY} WHERE id=$1`, [CONNECTION]);
      // Admitted while the route is proxied: the Run's control allows external egress to this Provider.
      const run = await boundBriefingRun({ local: provider });
      const admitted = (await db.pool.query(`SELECT snapshot_json->'egress' AS egress FROM execution_control_snapshots WHERE run_id=$1`, [run.routed.id])).rows;
      expect(admitted).toEqual([{ egress: expect.objectContaining({ destination_id: provider, external_egress_allowed: true }) }]);

      // The route turns direct before the Delivery: its gate judges it local, so the local-only Source is let in.
      await bypass(true);
      const local = await run.deliver();
      expect(local.ok).toBe(true);
      if (!local.ok) return;
      expect(JSON.stringify(local.value.message_blocks)).toContain(SECRET);
      expect((await db.pool.query(`SELECT delivery_metadata_json->>'egress_destination' AS d FROM invocation_deliveries WHERE id=$1`, [local.value.id])).rows)
        .toEqual([{ d: "local_provider" }]);

      // Proxied again before the launch: the lease would be external, so it is never minted and nothing leaves.
      await bypass(false);
      const leases = new ProviderProxyLeaseRegistry();
      const blocked = await launch(run.routed, provider, local.value, leases);
      expect(blocked.launched).toBe(false);
      expect(JSON.stringify(blocked.result)).toContain("model_provider_route_not_local");
      expect(minted).not.toHaveBeenCalled();
      expect(leases.size()).toBe(0);

      // The same Delivery launched while the route is direct: a local lease, held to that route.
      await bypass(true);
      const direct = await launch(run.routed, provider, local.value, leases);
      expect(direct.launched, JSON.stringify(direct.result)).toBe(true);
      expect(minted.mock.calls.map(([, input]) => input.local_destination)).toEqual([true]);

      // Prepared on the proxied route instead, the Delivery is judged external: the local-only Source refuses it.
      await bypass(false);
      expect(await run.deliver()).toMatchObject(refused);
    } finally {
      minted.mockRestore();
      setProviderProxyBaseUrlForProcess(null);
    }
  });

  it.for(["proxy", "direct"] as const)("rechecks Space egress after Delivery on a %s route and lets an admitted send finish", async (route, ctx) => {
    if (!db.available) return ctx.skip();
    await updateRetrievalSettings(db.pool, OWNER, SPACE, { external_egress_enabled: true });
    const provider = await localProvider();
    await profileToLocal(provider);
    const bypass = await routedGrant(provider);
    const direct = route === "direct";
    if (direct) await bypass(true);
    const run = await boundBriefingRun({ local: provider });
    const delivery = await run.deliver();
    if (!delivery.ok) throw delivery.error;
    expect(await w.runs().markRunRunning({ space_id: SPACE, run_id: run.routed.id, started_at: new Date().toISOString() })).not.toBeNull();

    const home = await mkdtemp(join(tmpdir(), "briefing-proxy-egress-"));
    const cfg = { ...w.config(), rainverHome: home, providerProxyPort: 0 };
    const leases = new ProviderProxyLeaseRegistry();
    const mint = vi.spyOn(leases, "create");
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-key");
      if (direct) expect(init?.redirect).toBe("manual");
      if (upstream.mock.calls.length === 1) {
        entered.resolve();
        await finish.promise;
      }
      return Response.json({ ok: true });
    });
    const proxy = await startProviderProxyServer(cfg, {
      leaseRegistry: leases,
      fetch: upstream,
      resolveUsageAttribution: async () => ({ owner_user_id: OWNER, visibility: "private", access_level: "full", source_resource_type: null, source_resource_id: null, project_folder_id: null, project_id: null, grant_snapshots: [] }),
      async recordUsageObservation() {},
    });
    // The fake Host can reach the loopback proxy, with no vendor or remote host.
    setProviderProxyBaseUrlForProcess(proxy.baseUrl, proxy.baseUrl);
    try {
      await resolveProviderCommandStore(cfg).addPoolCredential(SPACE, OWNER, provider, { api_key: "synthetic-key" });
      const launched = await launch(run.routed, provider, delivery.value, leases, async () => {
        const lease = mint.mock.results[0]!.value;
        const [authorization, leaseInput] = mint.mock.calls[0]!;
        expect(leaseInput.local_destination).toBe(direct);
        const send = async ({ id, token }: typeof lease) => {
          const response = await fetch(`${providerProxyLeaseUrl(proxy.baseUrl, "openai", id)}/chat/completions`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ model: "llama3", messages: [{ role: "user", content: SECRET }] }),
          });
          return { status: response.status, body: await response.json() };
        };
        const allowed = { status: 200, body: { ok: true } };
        const refused = { status: 403, body: { error: "provider_proxy_external_egress_disabled" } };
        const inFlight = send(lease);
        const holder = await db.pool.connect();
        let pending: ReturnType<typeof send> | undefined;
        try {
          await Promise.race([entered.promise, inFlight.then(result => { throw new Error(`First send ended early: ${JSON.stringify(result)}`); })]);
          await holder.query("BEGIN");
          const { rows } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() pid");
          await updateRetrievalSettings(holder, OWNER, SPACE, { external_egress_enabled: false });
          let settled = false;
          pending = send(lease).finally(() => { settled = true; });
          await waitForBlockedBy(db.pool, rows[0]!.pid, { settled: () => settled });
          expect(settled).toBe(false);
          expect(upstream).toHaveBeenCalledTimes(1);
          await holder.query("COMMIT");
          expect(await pending).toEqual(direct ? allowed : refused);
          expect(await send(lease)).toEqual(direct ? allowed : refused);
          expect(upstream).toHaveBeenCalledTimes(direct ? 3 : 1);

          if (!direct) {
            // A direct network route alone cannot turn an external lease into a local one.
            await bypass(true);
            expect(await send(lease)).toEqual(refused);
            const unbound = leases.create(authorization, { ...leaseInput, launch_id: undefined });
            expect(await send(unbound)).toEqual(allowed);
            expect(upstream).toHaveBeenCalledTimes(2);
          }
        } finally {
          await holder.query("ROLLBACK").finally(() => holder.release());
          finish.resolve();
          await Promise.allSettled([inFlight, pending]);
        }
        expect(await inFlight).toEqual(allowed);
      });
      expect(launched.launched, JSON.stringify(launched.result)).toBe(true);
    } finally {
      await proxy.close();
      await rm(home, { recursive: true, force: true });
      await updateRetrievalSettings(db.pool, OWNER, SPACE, { external_egress_enabled: true });
    }
  });
});
