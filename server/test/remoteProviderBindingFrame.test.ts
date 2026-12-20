import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { __setProvidersDbPortForTests } from "../src/modules/providers/dbReader.js";
import {
  ProviderProxyLeaseRegistry,
  setProviderProxyBaseUrlForProcess,
} from "../src/modules/providers/proxy/lease.js";
import {
  buildRemoteProviderBinding,
  PROFILE_ROOT_PLACEHOLDER,
  RemoteProviderBindingError,
  type RuntimeProfileScope,
} from "../src/modules/runs/remoteProviderBinding.js";
import type { AgentRunRecord } from "../src/modules/runs/repository.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";

/**
 * The provider binding frame is what a bound Run's runtime actually reads on
 * the execution host. Two of its invariants are live — a wrong value produces
 * a runtime that silently ignores the bound provider rather than an error:
 *
 *  - Codex's `config.toml` must point `model_catalog_json` at the catalog file
 *    the same frame writes. They are two entries in one `files` array, related
 *    only by a shared path string.
 *  - A bound Codex or OpenCode Run refuses without a model, *before* a lease
 *    is minted, so a Run the runtime would have executed on a built-in default
 *    never gets a token that can spend the server-held key. Claude is exempt:
 *    its model comes from the environment the frame sets.
 */

/** The Run executor's policy seam, allowing: these tests cover the frame. */
const allowCredentialSpend = async () => ({ status: "allow" as const, policy_decision_record_id: null });

const hostRow = {
  query: async () => ({ rows: [{ provider_proxy_base_url: null, kind: "remote" }], rowCount: 1 }),
} as unknown as Queryable;

const scope: RuntimeProfileScope = {
  agent_id: "agent-1",
  container_kind: "agent",
  container_id: "agent-1",
};

function run(): AgentRunRecord {
  return {
    id: "run-1",
    space_id: "space-1",
    agent_id: "agent-1",
    agent_version_id: "agent-version-1",
    execution_kind: "agent",
    status: "queued",
    mode: "live",
    prompt: "do the thing",
    instruction: null,
    project_folder_id: null,
    session_id: null,
    project_id: null,
    model_provider_id: null,
    required_sandbox_level: "none",
    trigger_origin: "manual",
    instructed_by_user_id: "user-1",
    owner_user_id: "user-1",
    started_at: null,
    ended_at: null,
  } as AgentRunRecord;
}

function bind(input: {
  runtimeKey: string;
  model: string | null;
  provider: Record<string, unknown>;
  leaseRegistry: ProviderProxyLeaseRegistry;
  modelChannel?: { loopback_port: number };
  run?: Partial<AgentRunRecord>;
}) {
  __setProvidersDbPortForTests({ async getProvider() { return input.provider; } } as never);
  return buildRemoteProviderBinding({
    config: loadConfig({ PROVIDER_PROXY_PORT: "8021", PUBLIC_BASE_URL: "http://192.168.1.5:3000" }),
    run: { ...run(), ...input.run } as AgentRunRecord,
    hostId: "host-1",
    runtimeKey: input.runtimeKey,
    binding: { provider_id: "prov-1", model: input.model },
    scope,
    ttlSeconds: 60,
    leaseRegistry: input.leaseRegistry,
    db: hostRow,
    enforcer: allowCredentialSpend,
    ...(input.modelChannel ? { modelChannel: input.modelChannel } : {}),
  });
}

afterEach(() => {
  __setProvidersDbPortForTests(null);
});

describe("remote provider binding frame", () => {
  it("points Codex's config at the catalog the same frame writes", async () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    const leases = new ProviderProxyLeaseRegistry();
    const binding = await bind({
      runtimeKey: "codex_cli",
      model: "MiniMax-M3",
      provider: {
        id: "prov-1",
        name: "MiniMax",
        provider_type: "openai",
        openai_compatible_base_url: "https://api.minimaxi.com/v1",
        available_models: ["MiniMax-M3", "MiniMax-M2"],
      },
      leaseRegistry: leases,
    });
    try {
      const files = binding.frame.files ?? [];
      const catalog = files.find((file) => file.relative_path.endsWith("rainver-provider.json"));
      const toml = files.find((file) => file.relative_path === ".codex/config.toml");
      expect(catalog).toBeTruthy();
      expect(toml).toBeTruthy();
      // The one relationship that cannot be checked by reading either file
      // alone: the path Codex is told to load is the path that was written.
      expect(toml!.contents).toContain(
        `model_catalog_json = "${PROFILE_ROOT_PLACEHOLDER}/${catalog!.relative_path}"`,
      );
      // Substituted by the daemon, which is the only side that knows the
      // profile root — so it must still be a placeholder here, not a path.
      expect(toml!.escape).toBe("toml_basic_string");
      expect(toml!.contents).toContain('model = "MiniMax-M3"');
      expect(toml!.contents).toContain('model_provider = "rainver_provider"');
      // Codex's OpenAI-compatible transport, on the lease the proxy minted.
      expect(toml!.contents).toContain('wire_api = "responses"');
      expect(toml!.contents).toMatch(/base_url = "http:\/\/192\.168\.1\.5:8021\/openai\/[^"]+"/);
      expect(toml!.contents).toContain(`experimental_bearer_token = "${leaseTokenOf(toml!.contents)}"`);
      // The selected model has to be in the catalog Codex resolves against.
      const models = (JSON.parse(catalog!.contents) as { models: Array<{ slug: string }> }).models;
      expect(models.map((model) => model.slug)).toContain("MiniMax-M3");
      // The upstream key never leaves the server.
      expect(JSON.stringify(binding.frame)).not.toContain("api.minimaxi.com");
      expect(binding.used_model).toBe("MiniMax-M3");
    } finally {
      binding.revoke();
    }
  });

  it("composed for a model channel, points Codex's own config at the namespace loopback and names the real lease URL only as the relay upstream", async () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    const leases = new ProviderProxyLeaseRegistry();
    const binding = await bind({
      runtimeKey: "codex_cli",
      model: "MiniMax-M3",
      provider: { id: "prov-1", name: "MiniMax", provider_type: "openai", openai_compatible_base_url: "https://api.minimaxi.com/v1", available_models: ["MiniMax-M3"] },
      leaseRegistry: leases,
      modelChannel: { loopback_port: 18790 },
    });
    try {
      const channel = binding.model_channel!;
      expect(channel).toEqual({ version: 1, upstream_base_url: "http://192.168.1.5:8021", route: "openai", lease_id: expect.any(String), loopback_port: 18790 });
      const toml = (binding.frame.files ?? []).find((file) => file.relative_path === ".codex/config.toml")!;
      expect(toml.contents).toContain(`base_url = "http://127.0.0.1:18790/openai/${channel.lease_id}"`);
      // The lease is model-only, held to the bound model, and Codex's hosted web search is off in its own config.
      expect(leases.resolve(channel.lease_id, leaseTokenOf(toml.contents))).toMatchObject({ request_policy: "model_only", model: "MiniMax-M3" });
      expect(toml.contents).toContain('web_search = "disabled"');
      expect(JSON.stringify(binding.frame)).not.toContain("192.168.1.5");
      expect(JSON.stringify(binding.frame)).not.toContain("api.minimaxi.com");
      expect(leases.size()).toBe(1);
    } finally {
      binding.revoke();
    }
    expect(leases.size()).toBe(0);
  });

  it("keeps an ordinary binding's lease and Codex config as they were, and refuses a model-only channel without a model", async () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    const leases = new ProviderProxyLeaseRegistry();
    const ordinary = await bind({
      runtimeKey: "codex_cli",
      model: "MiniMax-M3",
      provider: { id: "prov-1", name: "MiniMax", provider_type: "openai", openai_compatible_base_url: "https://api.minimaxi.com/v1", available_models: ["MiniMax-M3"] },
      leaseRegistry: leases,
    });
    try {
      const toml = (ordinary.frame.files ?? []).find((file) => file.relative_path === ".codex/config.toml")!;
      expect(toml.contents).not.toContain("web_search");
      const leaseId = /\/openai\/([^"]+)"/.exec(toml.contents)![1]!;
      expect(leases.resolve(leaseId, leaseTokenOf(toml.contents))).toMatchObject({ request_policy: null });
    } finally {
      ordinary.revoke();
    }
    // Claude may bind without a model; an isolated Claude Run may not, and no lease is minted.
    await expect(bind({
      runtimeKey: "claude_code",
      model: null,
      provider: { id: "prov-1", name: "Synthetic", provider_type: "anthropic", claude_compatible_base_url: "https://api.example.invalid" },
      leaseRegistry: leases,
      modelChannel: { loopback_port: 18790 },
    })).rejects.toMatchObject({ code: "model_channel_model_required" });
    expect(leases.size()).toBe(0);
  });

  it("refuses a bound Codex or OpenCode Run with no model, before minting a lease", async () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    for (const [runtimeKey, code] of [
      ["codex_cli", "codex_model_required"],
      ["opencode", "opencode_model_required"],
    ] as const) {
      const leases = new ProviderProxyLeaseRegistry();
      await expect(bind({
        runtimeKey,
        model: null,
        provider: {
          id: "prov-1",
          name: "MiniMax",
          provider_type: "openai",
          openai_compatible_base_url: "https://api.minimaxi.com/v1",
          // No default and no available models: nothing to fall back to.
        },
        leaseRegistry: leases,
      })).rejects.toMatchObject({ code } satisfies Partial<RemoteProviderBindingError>);
      // A lease is what lets the proxy spend the server-held key. A Run that
      // was refused must never have held one, not even briefly.
      expect(leases.size()).toBe(0);
    }
  });

  it("pins the ordinary WeChat OpenCode lease to the selected provider model", async () => {
    const leases = new ProviderProxyLeaseRegistry();
    const binding = await bind({
      runtimeKey: "opencode", model: "confirmed-model", leaseRegistry: leases,
      run: { model_override_json: { wechat_reply: true } },
      provider: { id: "prov-1", name: "Synthetic", provider_type: "openai",
        openai_compatible_base_url: "https://api.example.invalid/v1", available_models: ["confirmed-model", "other-model"] },
    });
    try {
      const config = binding.frame.files?.find(file => file.relative_path.endsWith("opencode.json"));
      const options = JSON.parse(config!.contents).provider.rainver_provider.options;
      const leaseId = new URL(options.baseURL).pathname.split("/")[2]!;
      expect(leases.resolve(leaseId, options.apiKey)).toMatchObject({ model: "confirmed-model", pinned_model: "confirmed-model" });
      expect(JSON.stringify(binding.frame)).not.toContain("api.example.invalid");
    } finally {
      binding.revoke();
    }
  });

  it("holds an automatic application-update Run's lease to its one confirmed model, and refuses any other or none before a lease", async () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    const leases = new ProviderProxyLeaseRegistry();
    const contract = (pinned?: string) => ({ trigger_origin: "automation", contract_snapshot_json: { workflow_input_json: { gmail_digest: {
      digest_id: "d1", delivery_id: "dl1", kind: "application", rule_version: "p1", ...(pinned ? { pinned_model: pinned } : {}) } } } }) as never;
    const automation = contract("synthetic-model-a");
    const provider = { id: "prov-1", name: "Synthetic", provider_type: "anthropic", claude_compatible_base_url: "https://api.example.invalid" };
    const binding = await bind({ runtimeKey: "claude_code", model: "synthetic-model-a", provider, leaseRegistry: leases, run: automation });
    try {
      const leaseId = new URL(binding.frame.env!.ANTHROPIC_BASE_URL!).pathname.split("/")[2]!;
      expect(leases.resolve(leaseId, binding.frame.env!.ANTHROPIC_AUTH_TOKEN ?? binding.frame.env!.ANTHROPIC_API_KEY!)).toMatchObject({ pinned_model: "synthetic-model-a" });
    } finally {
      binding.revoke();
    }
    // Claude may otherwise bind without a model; such an automation Run may not, and no lease is minted.
    await expect(bind({ runtimeKey: "claude_code", model: null, provider, leaseRegistry: leases, run: automation }))
      .rejects.toMatchObject({ code: "gmail_application_model_required" });
    // A model other than the one the owner confirmed (a Provider default that moved A→B), or a Run whose
    // contract names none (started before the model was frozen), is refused before a lease as well.
    await expect(bind({ runtimeKey: "claude_code", model: "synthetic-model-b", provider, leaseRegistry: leases, run: automation }))
      .rejects.toMatchObject({ code: "gmail_application_model_required" });
    await expect(bind({ runtimeKey: "claude_code", model: "synthetic-model-a", provider, leaseRegistry: leases, run: contract() }))
      .rejects.toMatchObject({ code: "gmail_application_model_required" });
    expect(leases.size()).toBe(0);
  });

  it("holds a daily or rule digest Run's whole lease to the model its card showed, so later inference over read mail cannot switch", async () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    const leases = new ProviderProxyLeaseRegistry();
    const contract = (kind: "daily" | "rule", pinned?: string) => ({ trigger_origin: "automation", contract_snapshot_json: { workflow_input_json: { gmail_digest: {
      digest_id: "d1", delivery_id: "dl1", kind, ...(pinned ? { pinned_model: pinned } : {}) } } } }) as never;
    const provider = { id: "prov-1", name: "Synthetic", provider_type: "anthropic", claude_compatible_base_url: "https://api.example.invalid" };
    for (const kind of ["daily", "rule"] as const) {
      const binding = await bind({ runtimeKey: "claude_code", model: "synthetic-model-a", provider, leaseRegistry: leases, run: contract(kind, "synthetic-model-a") });
      try {
        const leaseId = new URL(binding.frame.env!.ANTHROPIC_BASE_URL!).pathname.split("/")[2]!;
        // The pin is on the lease itself: the proxy refuses any request of this Run naming another model or none.
        expect(leases.resolve(leaseId, binding.frame.env!.ANTHROPIC_AUTH_TOKEN ?? binding.frame.env!.ANTHROPIC_API_KEY!)).toMatchObject({ pinned_model: "synthetic-model-a" });
      } finally {
        binding.revoke();
      }
    }
    // Another model (a Provider default that moved), none at all, or a contract that names none: refused before a lease.
    await expect(bind({ runtimeKey: "claude_code", model: "synthetic-model-b", provider, leaseRegistry: leases, run: contract("daily", "synthetic-model-a") }))
      .rejects.toMatchObject({ code: "gmail_digest_model_required" });
    await expect(bind({ runtimeKey: "claude_code", model: null, provider, leaseRegistry: leases, run: contract("rule", "synthetic-model-a") }))
      .rejects.toMatchObject({ code: "gmail_digest_model_required" });
    await expect(bind({ runtimeKey: "claude_code", model: "synthetic-model-a", provider, leaseRegistry: leases, run: contract("daily") }))
      .rejects.toMatchObject({ code: "gmail_digest_model_required" });
    expect(leases.size()).toBe(0);
  });

  it("exempts Claude, whose model comes from the environment the frame sets", async () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    const leases = new ProviderProxyLeaseRegistry();
    const binding = await bind({
      runtimeKey: "claude_code",
      model: null,
      provider: {
        id: "prov-1",
        name: "MiniMax",
        provider_type: "anthropic",
        claude_compatible_base_url: "https://api.minimaxi.com/anthropic",
      },
      leaseRegistry: leases,
    });
    try {
      expect(binding.used_model).toBeNull();
      expect(binding.frame.env?.ANTHROPIC_BASE_URL).toContain("/anthropic/");
      expect(binding.frame.env?.ANTHROPIC_MODEL).toBeUndefined();
      expect(binding.frame.files ?? []).toEqual([]);
      expect(leases.size()).toBe(1);
    } finally {
      binding.revoke();
    }
  });

  it("binds OpenCode with the bound vendor's own protocol", async () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    // Both MiniMax URLs are configured, so only the vendor decides the route.
    const urls = {
      claude_compatible_base_url: "https://api.minimaxi.com/anthropic",
      openai_compatible_base_url: "https://api.minimaxi.com/v1",
    };
    // An official MiniMax Anthropic URL selects OpenCode's built-in provider of its region (no `npm`);
    // the same URLs recorded as another vendor keep the custom provider.
    for (const [providerType, providerId, npm, route, upstream] of [
      ["minimax", "minimax-cn", undefined, "anthropic", urls.claude_compatible_base_url],
      ["openai", "rainver_provider", "@ai-sdk/openai-compatible", "openai", urls.openai_compatible_base_url],
    ] as const) {
      const leases = new ProviderProxyLeaseRegistry();
      const binding = await bind({
        runtimeKey: "opencode",
        model: "MiniMax-M3",
        provider: { id: "prov-1", name: "MiniMax", provider_type: providerType, ...urls },
        leaseRegistry: leases,
      });
      try {
        const file = (binding.frame.files ?? []).find((entry) => entry.relative_path === "opencode.json");
        const document = JSON.parse(file!.contents) as Record<string, any>;
        const provider = document.provider[providerId];
        expect(provider.npm).toBe(npm);
        expect(document.model).toBe(`${providerId}/MiniMax-M3`);
        expect(binding.runtime_model).toBe(document.model);
        // The lease OpenCode is pointed at is one the proxy accepts on that
        // route, and it forwards to the upstream of the same protocol.
        const leaseId = new URL(provider.options.baseURL).pathname.split("/")[2]!;
        expect(provider.options.baseURL).toContain(`/${route}/${leaseId}`);
        const lease = leases.resolve(leaseId, provider.options.apiKey);
        expect(lease).toMatchObject({ route, upstream_base_url: upstream });
      } finally {
        binding.revoke();
      }
    }
  });

  it("runs an official MiniMax connection on OpenCode's built-in provider of the same region, through its own lease", async () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    for (const [origin, providerId] of [["https://api.minimax.cn", "minimax-cn"], ["https://api.minimax.io", "minimax"]] as const) {
      const leases = new ProviderProxyLeaseRegistry();
      const upstream = `${origin}/anthropic`;
      const binding = await bind({
        runtimeKey: "opencode",
        model: "MiniMax-M4",
        provider: {
          id: "prov-1", name: "Any display name", provider_type: "minimax",
          claude_compatible_base_url: upstream, openai_compatible_base_url: `${origin}/v1`, available_models: ["MiniMax-M4", "MiniMax-M2.7"],
        },
        leaseRegistry: leases,
      });
      try {
        const file = (binding.frame.files ?? []).find((entry) => entry.relative_path === "opencode.json");
        const document = JSON.parse(file!.contents) as Record<string, any>;
        // Config, ACP selection and the trial's attributed model all name the same thing.
        expect(document.model).toBe(`${providerId}/MiniMax-M4`);
        expect(binding.runtime_model).toBe(`${providerId}/MiniMax-M4`);
        expect(binding.used_model).toBe("MiniMax-M4");
        expect(document.enabled_providers).toEqual([providerId]);
        expect(Object.keys(document.provider)).toEqual([providerId]);
        const provider = document.provider[providerId];
        expect(provider.npm).toBeUndefined();
        // Only the lease: the upstream it forwards to is the connection's own URL of that region.
        const leaseId = new URL(provider.options.baseURL).pathname.split("/")[2]!;
        expect(provider.options.baseURL).toMatch(new RegExp(`/anthropic/${leaseId}/v1$`));
        expect(leases.resolve(leaseId, provider.options.apiKey)).toMatchObject({ route: "anthropic", upstream_base_url: upstream });
        expect(file!.contents).not.toContain(origin);
      } finally {
        binding.revoke();
      }
    }
  });

  it("accepts a conversation's choice saved under the built-in provider id, and keeps the connection's model list authoritative", async () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    const provider = {
      id: "prov-1", name: "MiniMax", provider_type: "minimax",
      claude_compatible_base_url: "https://api.minimax.cn/anthropic", available_models: ["MiniMax-M4", "MiniMax-M2.7"],
    };
    const chosen = (value: string) => ({ session_id: "session-1", model_override_json: { acp_session_config: [{ id: "model", category: "model", value }] } });
    for (const value of ["minimax-cn/MiniMax-M2.7", "rainver_provider/MiniMax-M2.7"]) {
      const leases = new ProviderProxyLeaseRegistry();
      const binding = await bind({ runtimeKey: "opencode", model: "MiniMax-M4", provider, leaseRegistry: leases, run: chosen(value) });
      try {
        expect(binding.used_model).toBe("MiniMax-M2.7");
        expect(binding.runtime_model).toBe("minimax-cn/MiniMax-M2.7");
      } finally {
        binding.revoke();
      }
    }
    // Another region's id, or a built-in catalog model this connection does not offer, is refused before a lease.
    for (const value of ["minimax/MiniMax-M2.7", "minimax-cn/MiniMax-M3.1-Flash"]) {
      const leases = new ProviderProxyLeaseRegistry();
      await expect(bind({ runtimeKey: "opencode", model: "MiniMax-M4", provider, leaseRegistry: leases, run: chosen(value) }))
        .rejects.toBeInstanceOf(RemoteProviderBindingError);
      expect(leases.size()).toBe(0);
    }
  });

  it("refuses an OpenCode binding the vendor's protocol cannot serve, before minting a lease", async () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    for (const [provider, code] of [
      // An Anthropic-protocol vendor needs its Claude-compatible URL; the
      // OpenAI one it also has is not a fallback.
      [
        { provider_type: "anthropic", openai_compatible_base_url: "https://gateway.example.test/v1" },
        "claude_compatible_base_url_required",
      ],
      // Neither protocol: never guessed.
      [
        { provider_type: "cohere", openai_compatible_base_url: "https://gateway.example.test/v1" },
        "provider_protocol_unsupported",
      ],
    ] as const) {
      const leases = new ProviderProxyLeaseRegistry();
      await expect(bind({
        runtimeKey: "opencode",
        model: "some-model",
        provider: { id: "prov-1", name: "P", ...provider },
        leaseRegistry: leases,
      })).rejects.toMatchObject({ code } satisfies Partial<RemoteProviderBindingError>);
      expect(leases.size()).toBe(0);
    }
  });
});

function leaseTokenOf(toml: string): string {
  return toml.match(/experimental_bearer_token = "([^"]+)"/)?.[1] ?? "";
}
