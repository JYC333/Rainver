import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyOpenCodeProviderConfig,
  openCodeModelId,
  openCodeProviderId,
  writeOpenCodeProviderConfig,
} from "../src/modules/runs/opencodeProviderConfig.js";

describe("OpenCode provider configuration", () => {
  it("writes a run-scoped OpenAI-compatible provider without exposing the upstream key", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "rainver-opencode-provider-"));
    try {
      const config = await writeOpenCodeProviderConfig({
        sandboxCwd: sandbox,
        route: "openai",
        providerType: "openai",
        upstreamBaseUrl: "https://gateway.example.test/v1",
        providerName: "Research Provider",
        proxyBaseUrl: "http://provider-proxy/openai/lease-1",
        leaseToken: "lease-token-1",
        model: "gpt-research",
        availableModels: ["gpt-research", "gpt-research-mini"],
      });
      const document = JSON.parse(await readFile(join(sandbox, "opencode.json"), "utf8")) as Record<string, any>;
      expect(config.model).toBe("rainver_provider/gpt-research");
      expect(document.provider.rainver_provider).toMatchObject({
        npm: "@ai-sdk/openai-compatible",
        options: {
          baseURL: "http://provider-proxy/openai/lease-1",
          apiKey: "lease-token-1",
        },
        models: {
          "gpt-research": { name: "gpt-research" },
          "gpt-research-mini": { name: "gpt-research-mini" },
        },
      });
      expect(JSON.stringify(document)).not.toContain("upstream-api-key");
      await config.restore();
      await expect(readFile(join(sandbox, "opencode.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("registers an Anthropic-protocol provider with the Anthropic SDK on the anthropic-route lease", () => {
    const document: Record<string, unknown> = {};
    applyOpenCodeProviderConfig(document, {
      route: "anthropic",
      providerType: "anthropic",
      upstreamBaseUrl: "https://api.anthropic.com",
      providerName: "Anthropic",
      proxyBaseUrl: "http://provider-proxy/anthropic/lease-2/",
      leaseToken: "lease-token-2",
      model: "claude-sonnet-4-6",
      availableModels: [],
    });
    const provider = (document.provider as Record<string, any>).rainver_provider;
    // The package that applies Anthropic prompt-cache breakpoints, not the
    // OpenAI-compatible bridge. It posts to `<baseURL>/messages`, so the lease
    // URL gains `/v1` and the proxy forwards `/v1/messages` upstream — the
    // same path Claude Code's `ANTHROPIC_BASE_URL` produces.
    expect(provider).toMatchObject({
      npm: "@ai-sdk/anthropic",
      options: { baseURL: "http://provider-proxy/anthropic/lease-2/v1", apiKey: "lease-token-2" },
      models: { "claude-sonnet-4-6": { name: "claude-sonnet-4-6" } },
    });
    // The provider id does not depend on the protocol, so the model id ACP is
    // told still names the provider this config declares.
    expect(openCodeModelId("claude-sonnet-4-6")).toBe("rainver_provider/claude-sonnet-4-6");
  });

  describe("official MiniMax connections", () => {
    const lease = { providerName: "MiniMax (CN)", proxyBaseUrl: "http://provider-proxy/anthropic/lease-3", leaseToken: "lease-token-3" };

    it("selects OpenCode's built-in provider of the connection's own region", () => {
      for (const [upstreamBaseUrl, providerId] of [
        ["https://api.minimax.io/anthropic", "minimax"],
        ["https://api.minimax.io/anthropic/v1", "minimax"],
        ["https://api.minimax.cn/anthropic", "minimax-cn"],
        ["https://api.minimax.cn/anthropic/v1/", "minimax-cn"],
        // The legacy mainland origin is the same region.
        ["https://api.minimaxi.com/anthropic", "minimax-cn"],
      ] as const) {
        expect(openCodeProviderId({ route: "anthropic", providerType: "minimax", upstreamBaseUrl, model: "MiniMax-M4" })).toBe(providerId);
      }
    });

    it("keeps rainver_provider for everything else", () => {
      const official = { route: "anthropic" as const, providerType: "minimax", upstreamBaseUrl: "https://api.minimax.cn/anthropic", model: "MiniMax-M4" };
      for (const other of [
        // Custom or gateway URLs never select a built-in provider, even when they mention MiniMax.
        { upstreamBaseUrl: "https://gateway.example.test/anthropic" },
        { upstreamBaseUrl: "https://api.minimax.cn.example.test/anthropic" },
        { upstreamBaseUrl: "http://api.minimax.cn/anthropic" },
        { upstreamBaseUrl: "https://api.minimax.cn/anthropic/extra" },
        // The OpenAI-compatible root of the same origin is another protocol.
        { upstreamBaseUrl: "https://api.minimax.cn/v1" },
        { route: "openai" as const },
        // Another vendor at the official URL, by recorded type only.
        { providerType: "anthropic" },
        { providerType: null },
        // A model that is not a MiniMax chat model.
        { model: "claude-sonnet-4-6" },
        { model: "my-minimax-finetune" },
      ]) {
        expect(openCodeProviderId({ ...official, ...other })).toBe("rainver_provider");
      }
    });

    it("points the built-in provider at the lease, adds no package and enables no other provider", () => {
      const document: Record<string, unknown> = {};
      const providerId = applyOpenCodeProviderConfig(document, {
        ...lease,
        route: "anthropic",
        providerType: "minimax",
        upstreamBaseUrl: "https://api.minimax.cn/anthropic",
        model: "MiniMax-M4",
        availableModels: ["MiniMax-M4", "MiniMax-M2.7"],
      });
      expect(providerId).toBe("minimax-cn");
      expect(document).toEqual({
        $schema: "https://opencode.ai/config.json",
        enabled_providers: ["minimax-cn"],
        provider: {
          "minimax-cn": {
            name: "MiniMax (CN)",
            // The same `/v1` lease URL as any Anthropic route; the upstream stays the connection's.
            options: { baseURL: "http://provider-proxy/anthropic/lease-3/v1", apiKey: "lease-token-3" },
            models: { "MiniMax-M4": { name: "MiniMax-M4" }, "MiniMax-M2.7": { name: "MiniMax-M2.7" } },
          },
        },
      });
      expect(JSON.stringify(document)).not.toContain("api.minimax");
      expect(openCodeModelId("MiniMax-M4", providerId)).toBe("minimax-cn/MiniMax-M4");
    });

    it("leaves a custom MiniMax URL on the custom provider with every other provider still enabled", () => {
      const document: Record<string, unknown> = {};
      const providerId = applyOpenCodeProviderConfig(document, {
        ...lease,
        route: "anthropic",
        providerType: "minimax",
        upstreamBaseUrl: "https://gateway.example.test/anthropic",
        model: "MiniMax-M4",
        availableModels: [],
      });
      expect(providerId).toBe("rainver_provider");
      expect(document.enabled_providers).toBeUndefined();
      expect((document.provider as Record<string, any>).rainver_provider.npm).toBe("@ai-sdk/anthropic");
    });

    it("returns the built-in model id from the local writer too", async () => {
      const sandbox = await mkdtemp(join(tmpdir(), "rainver-opencode-provider-"));
      try {
        const config = await writeOpenCodeProviderConfig({
          ...lease,
          sandboxCwd: sandbox,
          route: "anthropic",
          providerType: "minimax",
          upstreamBaseUrl: "https://api.minimax.io/anthropic",
          model: "MiniMax-M4",
          availableModels: [],
        });
        expect(config.model).toBe("minimax/MiniMax-M4");
        const document = JSON.parse(await readFile(join(sandbox, "opencode.json"), "utf8")) as Record<string, any>;
        expect(Object.keys(document.provider)).toEqual(["minimax"]);
        await config.restore();
      } finally {
        await rm(sandbox, { recursive: true, force: true });
      }
    });
  });
});
