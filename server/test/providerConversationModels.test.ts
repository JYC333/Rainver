import { afterEach, beforeEach, assert, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { __setProviderCommandStoreForTests, type ProviderCommandStore } from "../src/modules/providers/commands/store.js";
import type { listProviderModels as readProviderModels } from "../src/modules/providers/invocation/invocation.js";
import {
  __setConversationModelCatalogForTests,
  liveMiniMaxConversationModels,
  providerConversationModels,
  resolveConversationModelChoice,
  sessionOptionsForBackend,
  installationFreeModels,
  trustedOpenCodeFreeModels,
} from "../src/modules/sessions/providerConversationModels.js";
import { reconcileSavedSessionConfig } from "../src/modules/sessions/sessionConfig.js";

const listProviderModels = vi.fn<typeof readProviderModels>();

const allowed = new Set(providerConversationModels({
  fixed: "vendor-a",
  defaultModel: "vendor-default",
  configured: ["vendor-b"],
  live: ["MiniMax-M4"],
}));

const config = loadConfig({
  SERVER_DATABASE_URL: "postgresql://server@db:5432/rainver",
  PUBLIC_BASE_URL: "https://space.example.com",
});
const spend = { spaceId: "space-1", providerId: "provider-1", spend: { kind: "person" as const, user_id: "user-1" } };

describe("conversation model choice within one service", () => {
  beforeEach(() => {
    listProviderModels.mockReset();
    __setProviderCommandStoreForTests({} as ProviderCommandStore);
    __setConversationModelCatalogForTests(listProviderModels);
  });
  afterEach(() => {
    __setConversationModelCatalogForTests(null);
    __setProviderCommandStoreForTests(null);
  });

  it("keeps the profile model for default and accepts only that service's models", () => {
    expect(allowed.has("vendor-a")).toBe(true);
    expect(allowed.has("vendor-b")).toBe(true);
    expect(allowed.has("MiniMax-M4")).toBe(true);
    expect(resolveConversationModelChoice("default", allowed)).toEqual({ keepProfile: true });
    expect(resolveConversationModelChoice("vendor-b", allowed)).toEqual({ model: "vendor-b" });
    expect(resolveConversationModelChoice("rainver_provider/vendor-b", allowed)).toEqual({ model: "vendor-b" });
    expect(resolveConversationModelChoice("openai/vendor-b", allowed)).toEqual({ rejected: true });
    expect(resolveConversationModelChoice("gpt-4o", allowed)).toEqual({ rejected: true });
    expect(resolveConversationModelChoice("opencode/free", allowed)).toEqual({ rejected: true });
    // A built-in provider id is unwrapped only when the binding can declare it.
    expect(resolveConversationModelChoice("minimax-cn/vendor-b", allowed)).toEqual({ rejected: true });
    const minimaxCn = ["rainver_provider", "minimax-cn"];
    expect(resolveConversationModelChoice("minimax-cn/vendor-b", allowed, minimaxCn)).toEqual({ model: "vendor-b" });
    expect(resolveConversationModelChoice("rainver_provider/vendor-b", allowed, minimaxCn)).toEqual({ model: "vendor-b" });
    expect(resolveConversationModelChoice("minimax/vendor-b", allowed, minimaxCn)).toEqual({ rejected: true });
  });

  it("does not request a live catalog from a service that is not MiniMax", async () => {
    const models = await liveMiniMaxConversationModels(config, { ...spend, providerType: "openai" });
    expect(models).toEqual({ models: [], verified: true });
    expect(listProviderModels).not.toHaveBeenCalled();
  });

  it("keeps only official MiniMax ids from a live catalog and marks a failed read unverified", async () => {
    listProviderModels.mockResolvedValueOnce({ source: "live", models: ["MiniMax-M4", "gpt-4o", "MiniMax-M2.5"] });
    await expect(liveMiniMaxConversationModels(config, { ...spend, providerType: "minimax" })).resolves.toEqual({
      models: ["MiniMax-M4", "MiniMax-M2.5"], verified: true,
    });
    expect(listProviderModels.mock.calls[0]?.[5]).toBe(true);

    listProviderModels.mockResolvedValueOnce({ source: "configured", models: ["MiniMax-M4"] });
    await expect(liveMiniMaxConversationModels(config, { ...spend, providerType: "minimax" })).resolves.toEqual({ models: [], verified: false });

    listProviderModels.mockRejectedValueOnce(new Error("catalog unavailable"));
    await expect(liveMiniMaxConversationModels(config, { ...spend, providerType: "minimax" })).resolves.toEqual({ models: [], verified: false });
  });

  it("keeps a bound service's saved model when the advertised list omits it", () => {
    const advertised = [{
      id: "model", name: "Model", description: null, category: "model" as const, type: "select" as const,
      current_value: "vendor-a", options: [{ value: "vendor-a", name: "vendor-a", description: null, group: null }],
    }];
    const saved = [{ id: "model", type: "select" as const, category: "model" as const, value: "MiniMax-M2.7" }];
    expect(reconcileSavedSessionConfig(saved, advertised).dropped.map(item => item.value)).toEqual(["MiniMax-M2.7"]);
    expect(reconcileSavedSessionConfig(saved, advertised, undefined, true).selections.map(item => item.value)).toEqual(["MiniMax-M2.7"]);
    expect(reconcileSavedSessionConfig(saved, advertised, "claude_code").selections.map(item => item.value)).toEqual(["MiniMax-M2.7"]);
  });
});

describe("saved toggles the current model does not offer", () => {
  const toggle = (value: boolean) => ({ id: "fast", type: "boolean" as const, category: "model_config", value });
  const asSelect = [{ id: "fast", name: "Fast mode", description: null, category: "model_config", type: "select" as const,
    current_value: "off", options: [{ value: "off", name: "Off", description: null, group: null }] }];

  it("keeps one that is off without reporting it, so the live session can still turn it off", () => {
    expect(reconcileSavedSessionConfig([toggle(false)], [])).toEqual({ selections: [toggle(false)], dropped: [] });
  });

  it("still reports one that was on, and one whose option changed shape", () => {
    const dropped = (value: boolean) => [{ id: "fast", category: "model_config", value, reason: "option_unavailable" }];
    expect(reconcileSavedSessionConfig([toggle(true)], [])).toEqual({ selections: [], dropped: dropped(true) });
    expect(reconcileSavedSessionConfig([toggle(false)], asSelect)).toEqual({ selections: [], dropped: dropped(false) });
  });
});

describe("trusted OpenCode free models", () => {
  const probe = (options: Array<{ value: string; name: string }>) => [{
    id: "model", name: "Model", description: null, category: "model" as const, type: "select" as const,
    current_value: options[0]?.value ?? "", options: options.map(option => ({ ...option, description: null, group: null })),
  }];

  it("keeps the probe entries the copy itself priced at zero, including models no bundled catalog knows, once each", () => {
    const free = trustedOpenCodeFreeModels(probe([
      { value: "opencode/big-pickle", name: "Big Pickle" },
      { value: "opencode/big-pickle", name: "Duplicate row" },
      { value: "opencode/tidepool-alpha-free", name: "Big Pickle" },
      { value: "opencode/nemotron-3.5-lightning-free", name: "Nemotron 3.5 Lightning Free" },
      { value: "opencode/claude-haiku-4-5", name: "Haiku" },
      { value: "opencode/sounds-free", name: "Named free, priced" },
      { value: "minimax/account-model", name: "Account model" },
      { value: "default", name: "Default" },
    ]), [
      "opencode/big-pickle", "opencode/tidepool-alpha-free", "opencode/nemotron-3.5-lightning-free",
      // Priced free by the copy but not offered by this probe: not added.
      "opencode/not-offered-free",
    ]);
    expect(free).toEqual({
      verified: true,
      models: [
        { value: "opencode/big-pickle", name: "Big Pickle" },
        { value: "opencode/tidepool-alpha-free", name: "Big Pickle" },
        { value: "opencode/nemotron-3.5-lightning-free", name: "Nemotron 3.5 Lightning Free" },
      ],
    });
  });

  it("offers nothing without the copy's own prices, and nothing when none is priced free", () => {
    const listed = probe([{ value: "opencode/big-pickle", name: "Big Pickle" }, { value: "opencode/x-free", name: "X Free" }]);
    // An older Host daemon or a failed read: names and a bundled catalog do not stand in.
    expect(trustedOpenCodeFreeModels(listed, null)).toEqual({ models: [], verified: false });
    expect(trustedOpenCodeFreeModels(listed, [])).toEqual({ models: [], verified: true });
    expect(trustedOpenCodeFreeModels([], ["opencode/big-pickle"])).toEqual({ models: [], verified: true });
  });

  it("reads the prices from the Host's last report of that installation only", () => {
    const capabilities = (freeModels: unknown) => ({ installations: { opencode: [
      { id: "managed-2.5.1", options: { config_options: listedOptions, ...(freeModels === undefined ? {} : { native_free_models: freeModels }) } },
      { id: "own", options: { config_options: listedOptions, native_free_models: ["opencode/x-free"] } },
    ] } });
    const listedOptions = probe([{ value: "opencode/big-pickle", name: "Big Pickle" }, { value: "opencode/x-free", name: "X Free" }]);
    expect(installationFreeModels(capabilities(["opencode/big-pickle"]), "managed-2.5.1").models.map(model => model.value)).toEqual(["opencode/big-pickle"]);
    expect(installationFreeModels(capabilities(undefined), "managed-2.5.1")).toEqual({ models: [], verified: false });
    expect(installationFreeModels(capabilities(null), "managed-2.5.1")).toEqual({ models: [], verified: false });
    expect(installationFreeModels(capabilities([7, "", "opencode/big-pickle"]), "managed-2.5.1").models.map(model => model.value)).toEqual(["opencode/big-pickle"]);
    expect(installationFreeModels(capabilities(["opencode/big-pickle"]), "missing")).toEqual({ models: [], verified: false });
  });

  it("does not merge free ids into a service select", () => {
    const options = sessionOptionsForBackend(
      probe([{ value: "opencode/big-pickle", name: "Big Pickle" }]),
      ["vendor-a"],
      "vendor-a",
    );
    const model = options.find(option => option.category === "model");
    assert(model?.type === "select");
    expect(model.options.map(choice => choice.value)).toEqual(["vendor-a"]);
  });
});
