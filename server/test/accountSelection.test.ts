import { describe, expect, it } from "vitest";
import { CLI_ACCOUNT_AUTO_DEFAULTS, type CliAutoAccountChoice, type HostUsageQuota, type RuntimeInstallation } from "@rainver/protocol";
import { cacheIsWarm, decideAccount, installationsOffering, learnedCacheTtl, modelPoolGroup, modelUsage, type AccountState } from "../src/modules/hosts/accountSelection.js";
import { idleSummaryDue } from "../src/modules/rooms/idleSummary.js";
import { acpAgentRuntimeAdapterSpec } from "../src/modules/acpAgents/service.js";
import { acpFailureRunCode, refusalFromCompletedAcpReply } from "../src/modules/runtimeAdapters/acpFailure.js";
import { setDynamicRuntimeAdapterSpecs } from "../src/modules/runtimeAdapters/dynamicSpecs.js";
import { classifyRuntimeFailure } from "../src/modules/runs/retryPolicy.js";

const NOW = new Date("2026-12-23T12:00:00Z");
const account = (ref: string, used: number | null, over: Partial<AccountState> = {}): AccountState =>
  ({ ref, installation: ref, usable: true, offers_model: true, used, resets_at: null, busy: 0, last_used_at: null, ...over });
const RAN = { last_used_at: "2026-12-23T11:00:00Z" };
const pick = (accounts: AccountState[], over: Partial<CliAutoAccountChoice> = {}, warm = false, current = "a") =>
  decideAccount({ choice: { mode: "auto", accounts: accounts.map(entry => entry.ref), ...CLI_ACCOUNT_AUTO_DEFAULTS, ...over } as CliAutoAccountChoice, accounts, current, warm });

describe("the account an automatic choice gives the next turn", () => {
  it.each<[string, string, AccountState[], Partial<CliAutoAccountChoice>, boolean]>([
    ["new work goes where there is most room", "b", [account("a", 60), account("b", 10)], {}, false],
    ["conversations already at work on an account count against it", "b", [account("a", 10, { busy: 4 }), account("b", 20)], {}, false],
    ["a warm conversation stays, however uneven", "a", [account("a", 90, RAN), account("b", 0)], {}, true],
    ["a cooled one moves for clearly more room", "b", [account("a", 60, RAN), account("b", 10)], {}, false],
    ["and stays for a little more", "a", [account("a", 30, RAN), account("b", 20)], {}, false],
    ["a nearly spent account is left even while warm", "b", [account("a", 98, RAN), account("b", 50)], {}, true],
    ["saver stays after cooling", "a", [account("a", 80, RAN), account("b", 0)], { strategy: "saver" }, false],
    ["ordered takes the first with room", "a", [account("a", 80), account("b", 0)], { strategy: "ordered" }, false],
    ["ordered passes one too full for new work", "b", [account("a", 91), account("b", 0)], { strategy: "ordered" }, false],
    ["soonest reset spends what expires first", "b", [account("a", 0), account("b", 50, { resets_at: "2026-12-23T13:00:00Z" })], { strategy: "soonest_reset" }, false],
    ["rotate moves every turn", "b", [account("a", 0, RAN), account("b", 50)], { strategy: "rotate" }, true],
    ["an unusable account is never taken", "a", [account("a", 99, RAN), account("b", 0, { usable: false })], {}, false],
    ["an account without the chosen model is never taken, however roomy", "a", [account("a", 97, RAN), account("b", 0, { offers_model: false })], {}, false],
    ["and is left even while warm", "b", [account("a", 0, { ...RAN, offers_model: false }), account("b", 95)], {}, true],
    ["for the one that has it, even with no room left", "b", [account("a", 0, { ...RAN, offers_model: false }), account("b", 100)], {}, true],
    ["with none left the conversation stays where it is", "a", [account("a", 100, RAN), account("b", 100)], {}, false],
  ])("%s", (_name, expected, accounts, over, warm) => expect(pick(accounts, over, warm)).toBe(expected));

  it("never takes an account the person did not tick", () => {
    expect(decideAccount({ choice: { mode: "auto", accounts: ["a"], ...CLI_ACCOUNT_AUTO_DEFAULTS }, accounts: [account("a", 99, RAN), account("b", 0)], current: "a", warm: false })).toBe("a");
    // Nor stays on one no longer ticked, even when no ticked account has the model or can run.
    const only = (over: Partial<AccountState>) => decideAccount({ choice: { mode: "auto", accounts: ["b"], ...CLI_ACCOUNT_AUTO_DEFAULTS }, accounts: [account("a", 0, RAN), account("b", 0, over)], current: "a", warm: true });
    expect([only({}), only({ offers_model: false }), only({ usable: false })]).toEqual(["b", "b", "b"]);
  });
});

describe("which accounts offer a model", () => {
  const copy = (id: string, models: string[]) => ({ id, version: "1", logged_in: true, options: { config_options: [
    { id: "model", name: "Model", description: null, category: "model", type: "select", current_value: "small", options: models.map(value => ({ value, name: value, description: null, group: null })) }] } }) as unknown as RuntimeInstallation;
  const copies = [copy("free", ["default", "small"]), copy("paid", ["default", "small", "large"]), copy("unread", [])];
  it.each([
    ["only those that list it, or whose list is unknown", "large", [false, true, true]],
    ["all of them for the runtime's default", "default", [true, true, true]],
    ["all of them where nobody lists it: the live session answers", "retired", [true, true, true]],
    ["all of them where nothing was chosen", null, [true, true, true]],
  ])("%s", (_name, model, expected) => expect(copies.map(entry => installationsOffering(copies, model)(entry.id))).toEqual(expected));
});

describe("the allowance a model spends", () => {
  const quota = { available: true, session_pct: null, session_resets: null, week_pct: null, week_resets: null, error: null, windows: [
    { id: "gemini-5h", scope: "family", label: "Gemini", used_pct: 100, resets: "2026-12-23T14:00:00Z" },
    { id: "3p-weekly", scope: "family", label: "Third party", used_pct: 20, resets: "2026-12-25T00:00:00Z" },
  ] } as unknown as HostUsageQuota;

  it("is read apart for each pool, and starts again at zero once its window has reset", () => {
    expect(modelUsage("acp_antigravity_acp", quota, "gemini-3-pro", NOW).used).toBe(100);
    expect(modelUsage("acp_antigravity_acp", quota, "claude-sonnet-4-6", NOW).used).toBe(20);
    expect(modelUsage("acp_antigravity_acp", quota, "gemini-3-pro", new Date("2026-12-23T15:00:00Z")).used).toBe(0);
    expect(modelUsage("acp_antigravity_acp", null, "gemini-3-pro", NOW).used).toBeNull();
    expect([modelPoolGroup("acp_cursor", "composer-2"), modelPoolGroup("acp_cursor", "gpt-5"), modelPoolGroup("codex_cli", "gpt-5")]).toEqual(["native", "third_party", "account"]);
  });
});

describe("cache timing", () => {
  it("learns a lifetime only from enough pauses that still hit the cache", () => {
    const pauses = (gap: number, hits: number, misses: number) => [...Array(hits).fill({ gap, hit: true }), ...Array(misses).fill({ gap, hit: false })];
    expect(learnedCacheTtl(pauses(200, 7, 0))).toBeNull();
    expect(learnedCacheTtl([...pauses(200, 10, 0), ...pauses(500, 9, 1), ...pauses(1000, 3, 7)])).toBe(600);
    expect(cacheIsWarm("2026-12-23T11:45:00Z", 1800, NOW)).toBe(true);
    expect(cacheIsWarm("2026-12-23T11:29:00Z", 1800, NOW)).toBe(false);
  });
  it("asks for an idle summary only near the end of the cache's life", () => {
    const due = (minutes: number) => idleSummaryDue(new Date(NOW.getTime() - minutes * 60_000), 1800, NOW);
    expect([20, 26, 29, 31].map(due)).toEqual([false, true, false, false]);
  });
});

describe("vendor refusals", () => {
  it("reads each Antigravity notice with its reset, and nothing that only quotes one", () => {
    const at = (text: string) => refusalFromCompletedAcpReply("acp_antigravity_acp", text, NOW)?.resets_at;
    expect(at("⚠ Third-party quota reached. Please switch to Gemini models to continue. Resets in 1h0m0s.")).toBe("2026-12-23T13:00:00.000Z");
    expect(at("⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in .")).toBeUndefined();
    expect(at("The log says: ⚠ Third-party quota reached.")).toBeUndefined();
  });
  it("tells an account its vendor wants verified from one that is signed out", () => {
    const read = (text: string, runtime = "acp_antigravity_acp") => refusalFromCompletedAcpReply(runtime, text, NOW);
    expect(acpFailureRunCode(read("⚠ Verification Required"), false)).toBe("runtime_account_verification_required");
    expect(read("It printed ⚠ Verification Required")).toBeUndefined();
    expect(read("⚠ Verification Required", "claude_code")).toBeUndefined();
  });
  it("recognizes a spent Cursor plan, not every request to upgrade", () => {
    setDynamicRuntimeAdapterSpecs([acpAgentRuntimeAdapterSpec({ id: "cursor", name: "Cursor", description: "", version: "1.0.0", license: null, icon: null, repository: null,
      distribution: { kind: "npx", package: "cursor-test", args: [], env: {} }, enabled_at: NOW.toISOString(), enabled_by_user_id: null })]);
    try {
      const read = (text: string) => classifyRuntimeFailure("acp_cursor", text, { providerBound: false });
      expect(read("You've hit your usage limit. Switch to Auto or set a Spend Limit.")).toBe("subscription_quota_exhausted");
      expect(read("ActionRequiredError: Total usage limit reached")).toBe("subscription_quota_exhausted");
      expect(read("Upgrade your plan to continue")).toBeNull();
    } finally { setDynamicRuntimeAdapterSpecs([]); }
  });
});
