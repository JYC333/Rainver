import { afterEach, expect, it, vi } from "vitest";
import { providerPresetById } from "../src/modules/providers/presets/index.js";
import { normalizeBaseUrl, storedBaseUrl } from "../src/modules/providers/commands/helpers.js";
import type { ProviderCommandStore } from "../src/modules/providers/commands/store.js";
import { __setProviderHttpClientForTests, listProviderModels } from "../src/modules/providers/invocation/invocation.js";

afterEach(() => __setProviderHttpClientForTests(null));

function discover(baseUrl: string) {
  const store = {
    listConfiguredModels: async () => ["MiniMax-M3"],
    authorizeCredentialSpend: vi.fn(),
    getInvocationTarget: async () => ({
      provider: { provider_type: "minimax", base_url: baseUrl },
      candidates: [{ api_key: "test-key" }],
    }),
  } as unknown as ProviderCommandStore;
  return listProviderModels(store, "space", "mini", "owner", { kind: "person", user_id: "owner" }, true);
}

it.each([
  ["minimax", "MiniMax (CN)", "https://api.minimax.cn"],
  ["minimax_global", "MiniMax (Global)", "https://api.minimax.io"],
])("routes all three %s endpoints to the selected region", (id, label, origin) => {
  expect(providerPresetById(id)).toMatchObject({
    label, name: label, provider_type: "minimax",
    base_url: origin + "/anthropic", claude_compatible_base_url: origin + "/anthropic", openai_compatible_base_url: origin + "/v1",
    available_models: expect.arrayContaining(["MiniMax-M4"]),
  });
});

it("requires an explicit custom destination without moving saved credentials", () => {
  expect(() => normalizeBaseUrl("minimax", undefined)).toThrow(/base_url is required/);
  expect(() => normalizeBaseUrl("minimax", "  ")).toThrow(/base_url is required/);
  expect(normalizeBaseUrl("minimax", " https://gateway.example/anthropic ")).toBe("https://gateway.example/anthropic");
  expect(storedBaseUrl("minimax", null)).toBe("https://api.minimaxi.com/anthropic");
  expect(storedBaseUrl("minimax", "https://custom.example/v1")).toBe("https://custom.example/v1");
});

it.each([
  ["api.minimax.cn", "/anthropic"], ["api.minimax.cn", "/anthropic/v1/"],
  ["api.minimax.cn", "/v1"], ["api.minimaxi.com", "/anthropic"], ["api.minimax.io", "/anthropic"],
])("uses only the regional catalog for %s%s", async (host, path) => {
  const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [
    { id: "MiniMax-M3.1-Flash" }, { id: "speech-2.8" }, { id: "MiniMax-M3.1-Flash" }, null,
  ] })));
  __setProviderHttpClientForTests({ fetch });
  await expect(discover(`https://${host}${path}`)).resolves.toEqual({ models: ["MiniMax-M3.1-Flash"], source: "live" });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`https://${host}/v1/models`, expect.objectContaining({
    redirect: "error",
    headers: expect.objectContaining({ authorization: "Bearer test-key" }),
  }));
});

it("preserves the configured catalog on failed discovery and never calls custom origins", async () => {
  const fetch = vi.fn(async () => new Response("{}", { status: 404 }));
  __setProviderHttpClientForTests({ fetch });
  const configured = { models: ["MiniMax-M3"], source: "configured" };
  await expect(discover("https://proxy.example/anthropic")).resolves.toEqual(configured);
  await expect(discover("https://api.minimax.cn.evil.test/anthropic")).resolves.toEqual(configured);
  await expect(discover("https://api.minimax.cn/custom")).resolves.toEqual(configured);
  expect(fetch).not.toHaveBeenCalled();
  await expect(discover("https://api.minimax.io/anthropic")).resolves.toEqual(configured);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("refreshes an OpenAI-compatible catalog that already has configured models", async () => {
  const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "new-model" }] })));
  __setProviderHttpClientForTests({ fetch });
  const store = {
    listConfiguredModels: async () => ["old-model"],
    authorizeCredentialSpend: vi.fn(),
    getInvocationTarget: async () => ({
      provider: { provider_type: "openai_compatible", base_url: "https://models.example/v1" },
      candidates: [],
    }),
  } as unknown as ProviderCommandStore;
  await expect(listProviderModels(store, "space", "provider", "owner", { kind: "person", user_id: "owner" }, true))
    .resolves.toEqual({ models: ["new-model"], source: "live" });
  expect(fetch).toHaveBeenCalledExactlyOnceWith("https://models.example/v1/models", expect.objectContaining({ redirect: "error" }));
});
