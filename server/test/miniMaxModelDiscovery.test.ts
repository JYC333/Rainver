import { afterEach, expect, it, vi } from "vitest";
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

it("uses the matching regional catalog and returns only unique chat models", async () => {
  const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [
    { id: "MiniMax-M3.1-Flash" }, { id: "speech-2.8" }, { id: "MiniMax-M3.1-Flash" }, null,
  ] })));
  __setProviderHttpClientForTests({ fetch });
  await expect(discover("https://api.minimaxi.com/anthropic")).resolves.toEqual({ models: ["MiniMax-M3.1-Flash"], source: "live" });
  expect(fetch).toHaveBeenCalledExactlyOnceWith("https://api.minimaxi.com/v1/models", expect.objectContaining({
    redirect: "error",
    headers: expect.objectContaining({ authorization: "Bearer test-key" }),
  }));
});

it("preserves the configured catalog on failed discovery and never calls custom origins", async () => {
  const fetch = vi.fn(async () => new Response("{}", { status: 404 }));
  __setProviderHttpClientForTests({ fetch });
  const configured = { models: ["MiniMax-M3"], source: "configured" };
  await expect(discover("https://proxy.example/anthropic")).resolves.toEqual(configured);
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
