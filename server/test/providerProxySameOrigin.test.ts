import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { CredentialSpendAuthorization } from "../src/modules/policy/credentialSpend.js";
import { loadConfig } from "../src/config.js";
import { ProviderProxyLeaseRegistry } from "../src/modules/providers/proxy/lease.js";
import { __setSameOriginProviderProxyDepsForTests } from "../src/modules/providers/proxy/sameOriginRoute.js";
import { buildModuleServer } from "./support/moduleServer.js";
import type { ProviderSendAdmission } from "../src/modules/providers/commands/types.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import type { UsageAttribution, UsageObservation } from "../src/modules/usage/index.js";

const NO_PROFILE_TX = { async query() { return { rows: [] }; } } as unknown as Queryable;

function admittingStore(key = "sk-synthetic-fixture") {
  return {
    async resolveProviderApiKey(_spaceId: string, _providerId: string, admission?: ProviderSendAdmission) {
      await admission?.route(NO_PROFILE_TX);
      return key;
    },
  };
}

function authorizedFor(spaceId: string, runId: string, providerId: string): CredentialSpendAuthorization {
  return {
    space_id: spaceId,
    run_id: runId,
    provider_id: providerId,
    trigger_origin: "manual",
    policy_decision_record_id: null,
  } as unknown as CredentialSpendAuthorization;
}

async function attribution(input: UsageObservation): Promise<UsageAttribution> {
  return {
    owner_user_id: "user-1",
    visibility: "private",
    access_level: "full",
    source_resource_type: input.source_resource_type ?? null,
    source_resource_id: input.source_resource_id ?? null,
    project_folder_id: null,
    project_id: null,
    grant_snapshots: [],
  };
}

describe("same-origin provider proxy", () => {
  const leases = new ProviderProxyLeaseRegistry();
  const seen: Array<{ url: string; authorization: string | null }> = [];
  const app = buildModuleServer(loadConfig({
    SERVER_DATABASE_URL: "postgresql://server@db:5432/rainver",
    PUBLIC_BASE_URL: "https://space.example.com",
  }), []);

  afterEach(() => {
    seen.length = 0;
    __setSameOriginProviderProxyDepsForTests(null);
  });

  afterAll(async () => {
    await app.close();
  });

  it("forwards a lease through the API and keeps the provider key off the response", async () => {
    const upstream: typeof fetch = async (input, init) => {
      seen.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return Response.json({ id: "gen-1", output: "synthetic" });
    };
    __setSameOriginProviderProxyDepsForTests({
      leaseRegistry: leases,
      fetch: upstream,
      commandStore: admittingStore(),
      resolveUsageAttribution: attribution,
      async recordUsageObservation() {},
    });
    const lease = leases.create(authorizedFor("space-1", "run-1", "provider-1"), {
      run_id: "run-1",
      space_id: "space-1",
      provider_id: "provider-1",
      route: "openai",
      upstream_base_url: "https://models.invalid/v1",
      model: "vendor-b",
      ttl_ms: 60_000,
    });
    const missing = await app.inject({
      method: "POST",
      url: `/api/v1/provider-proxy/openai/${lease.id}/chat/completions`,
      payload: { model: "vendor-b", messages: [] },
    });
    expect(missing.statusCode).toBe(401);
    expect(missing.body).not.toContain("sk-synthetic-fixture");

    const response = await app.inject({
      method: "POST",
      url: `/api/v1/provider-proxy/openai/${lease.id}/chat/completions`,
      headers: { authorization: `Bearer ${lease.token}`, "content-type": "application/json" },
      payload: { model: "vendor-b", messages: [] },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["x-accel-buffering"]).toBe("no");
    expect(response.body).toContain("synthetic");
    expect(response.body).not.toContain("sk-synthetic-fixture");
    expect(seen).toEqual([{
      url: "https://models.invalid/v1/chat/completions",
      authorization: "Bearer sk-synthetic-fixture",
    }]);
  });

  it.each([
    ["https://api.minimax.cn/anthropic", "https://api.minimax.cn/anthropic/v1/messages"],
    ["https://api.minimax.cn/anthropic/v1/", "https://api.minimax.cn/anthropic/v1/messages"],
    ["https://custom.invalid/anthropic/v1", "https://custom.invalid/anthropic/v1/v1/messages"],
  ])("preserves the Anthropic stream for %s", async (base, expected) => {
    const body = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    __setSameOriginProviderProxyDepsForTests({
      leaseRegistry: leases,
      fetch: async (input, init) => {
        seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
      commandStore: admittingStore(), resolveUsageAttribution: attribution,
      async recordUsageObservation() {},
    });
    const lease = leases.create(authorizedFor("space-1", "run-stream", "provider-1"), {
      run_id: "run-stream", space_id: "space-1", provider_id: "provider-1", route: "anthropic",
      upstream_base_url: base, model: "MiniMax-M4", ttl_ms: 60_000,
    });
    const response = await app.inject({
      method: "POST", url: `/api/v1/provider-proxy/anthropic/${lease.id}/v1/messages?beta=true`,
      headers: { authorization: `Bearer ${lease.token}` },
      payload: { model: "MiniMax-M4", messages: [], stream: true },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(body);
    expect(seen).toEqual([{ url: expected + "?beta=true", authorization: "Bearer sk-synthetic-fixture" }]);
  });

  it("forwards only model-protocol headers and does not write upstream cookies or accel headers back", async () => {
    const forwarded: Headers[] = [];
    __setSameOriginProviderProxyDepsForTests({
      leaseRegistry: leases,
      fetch: async (_input, init) => {
        forwarded.push(new Headers(init?.headers));
        return new Response("data: synthetic\n\n", {
          headers: {
            "content-type": "text/event-stream",
            "set-cookie": "session=upstream-secret",
            "x-accel-redirect": "/internal",
            "x-accel-buffering": "yes",
            "cache-control": "public, max-age=60",
            "x-request-id": "req-synthetic",
            "x-ratelimit-remaining": "3",
          },
        });
      },
      commandStore: admittingStore(),
      resolveUsageAttribution: attribution,
      async recordUsageObservation() {},
    });
    const lease = leases.create(authorizedFor("space-1", "run-stream", "provider-1"), {
      run_id: "run-stream",
      space_id: "space-1",
      provider_id: "provider-1",
      route: "anthropic",
      upstream_base_url: "https://models.invalid/anthropic",
      model: "MiniMax-M2",
      ttl_ms: 60_000,
    });
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/provider-proxy/anthropic/${lease.id}/v1/messages`,
        headers: {
        authorization: `Bearer ${lease.token}`,
        cookie: "rainver_session=person",
        "x-api-key": "client-supplied",
        "x-forwarded-for": "203.0.113.5",
        "x-rainver-user": "owner",
        "anthropic-version": "2023-06-01",
        accept: "text/event-stream",
        "content-type": "application/json",
      },
      payload: { model: "MiniMax-M2", messages: [] },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain("data: synthetic");
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-accel-buffering"]).toBe("no");
    expect(response.headers["x-request-id"]).toBe("req-synthetic");
    expect(response.headers["x-ratelimit-remaining"]).toBe("3");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.headers["x-accel-redirect"]).toBeUndefined();
    expect(response.body).not.toContain("upstream-secret");
    const upstream = forwarded[0]!;
    expect(upstream.get("authorization")).toBe("Bearer sk-synthetic-fixture");
    expect(upstream.get("authorization")).not.toContain(lease.token);
    expect(upstream.get("x-api-key")).toBe("sk-synthetic-fixture");
    expect(upstream.get("anthropic-version")).toBe("2023-06-01");
    expect(upstream.get("accept")).toBe("text/event-stream");
    expect(upstream.get("content-type")).toContain("application/json");
    expect(upstream.get("cookie")).toBeNull();
    expect(upstream.get("x-forwarded-for")).toBeNull();
    expect(upstream.get("x-rainver-user")).toBeNull();
    expect(upstream.get("authorization")).not.toBe("Bearer client-token");
  });

  it("answers a failed upstream fetch with a detail-free 502 after the reply is hijacked", async () => {
    __setSameOriginProviderProxyDepsForTests({
      leaseRegistry: leases,
      fetch: async () => { throw new Error("sk-synthetic-fixture upstream blew up"); },
      commandStore: admittingStore(),
      resolveUsageAttribution: attribution,
      async recordUsageObservation() {},
    });
    const lease = leases.create(authorizedFor("space-1", "run-fail", "provider-1"), {
      run_id: "run-fail",
      space_id: "space-1",
      provider_id: "provider-1",
      route: "openai",
      upstream_base_url: "https://models.invalid/v1",
      model: "vendor-b",
      ttl_ms: 60_000,
    });
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/provider-proxy/openai/${lease.id}/chat/completions`,
      headers: { authorization: `Bearer ${lease.token}`, "content-type": "application/json" },
      payload: { model: "vendor-b", messages: [] },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: "provider_proxy_failed" });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).not.toContain("sk-synthetic-fixture");
    expect(response.body).not.toContain("blew up");
  });

  it("closes a stream that fails after headers instead of leaving the client waiting", async () => {
    __setSameOriginProviderProxyDepsForTests({
      leaseRegistry: leases,
      fetch: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: partial\n\n"));
          controller.error(new Error("sk-synthetic-fixture mid-stream"));
        },
      }), { headers: { "content-type": "text/event-stream" } }),
      commandStore: admittingStore(),
      resolveUsageAttribution: attribution,
      async recordUsageObservation() {},
    });
    const lease = leases.create(authorizedFor("space-1", "run-break", "provider-1"), {
      run_id: "run-break",
      space_id: "space-1",
      provider_id: "provider-1",
      route: "openai",
      upstream_base_url: "https://models.invalid/v1",
      model: "vendor-b",
      ttl_ms: 60_000,
    });
    const pending = app.inject({
      method: "POST",
      url: `/api/v1/provider-proxy/openai/${lease.id}/chat/completions`,
      headers: { authorization: `Bearer ${lease.token}`, "content-type": "application/json" },
      payload: { model: "vendor-b", messages: [] },
    }).then(
      (response) => ({ hung: false as const, body: response.body }),
      (error: unknown) => ({ hung: false as const, body: error instanceof Error ? error.message : String(error) }),
    );
    const result = await Promise.race([
      pending,
      new Promise<{ hung: true }>((resolve) => setTimeout(() => resolve({ hung: true }), 4_000)),
    ]);
    expect(result.hung).toBe(false);
    if (!result.hung) expect(result.body).not.toContain("sk-synthetic-fixture");
  });
});
