import { SUBSCRIPTION_QUOTA_POLICY_DEFAULTS, SUBSCRIPTION_USAGE_PROBES, subscriptionBillingName, subscriptionUsageProbe } from "@rainver/protocol";
import { describe, expect, it, vi } from "vitest";
import { classifyRuntimeFailure, isRetryableRunErrorCode, SUBSCRIPTION_QUOTA_EXHAUSTED } from "../src/modules/runs/retryPolicy.js";
import { quotaVerdict } from "../src/modules/rooms/quotaGate.js";
import { fullerWindow, liveQuotaSource, refusedWindow, resetsAtOf } from "../src/modules/rooms/subscriptionLogins.js";
import { namedQuotaResetAt, runtimeQuotaResetAt } from "../src/modules/runtimeAdapters/quotaReset.js";
import { nextQuotaRecoveryCheck } from "../src/modules/rooms/quotaRecovery.js";

import { hasSubscriptionQuota, hasSubscriptionQuotaAdmission, hasSubscriptionRefusalAdmission, normalizeHostCapabilities } from "../src/modules/hosts/capabilities.js";
import { refreshHostUsage } from "../src/modules/hosts/usageService.js";
import { usageFailureEndsReading } from "../src/modules/hosts/usageService.js";

describe("subscription quota capabilities", () => {
  it.each(["claude_code", "codex_cli", "acp_antigravity_acp"])("keeps %s eligible for display and admission", runtime => {
    expect(hasSubscriptionQuota(runtime)).toBe(true);
    expect(hasSubscriptionQuotaAdmission(runtime)).toBe(true);
  });

  it("keeps Cursor's meter for display only", () => {
    expect(hasSubscriptionQuota("acp_cursor")).toBe(true);
    expect(hasSubscriptionQuotaAdmission("acp_cursor")).toBe(false);
    expect(hasSubscriptionRefusalAdmission("acp_cursor")).toBe(false);
  });

  it("declares exactly four readers, each with its own probe and billing account", () => {
    expect(Object.keys(SUBSCRIPTION_USAGE_PROBES).sort()).toEqual(["acp_antigravity_acp", "acp_cursor", "claude_code", "codex_cli"]);
    const probes = Object.values(SUBSCRIPTION_USAGE_PROBES).map(spec => spec.probe);
    const products = Object.values(SUBSCRIPTION_USAGE_PROBES).map(spec => spec.billing_product);
    expect(new Set(probes).size).toBe(4);
    expect(new Set(products).size).toBe(4);
    expect(subscriptionBillingName("claude")).toBe("Claude");
    expect(subscriptionBillingName("minimax")).toBeNull();
    // Only Claude rechecks a rejected login on an explicit refresh and keeps model windows.
    expect(Object.entries(SUBSCRIPTION_USAGE_PROBES).filter(([, spec]) => "force_refresh" in spec).map(([key]) => key)).toEqual(["claude_code"]);
    expect(Object.entries(SUBSCRIPTION_USAGE_PROBES).filter(([, spec]) => "model_windows" in spec).map(([key]) => key)).toEqual(["claude_code"]);
  });

  it("admits on refusals only where the CLI's refusal concerns the whole account", () => {
    expect(hasSubscriptionRefusalAdmission("claude_code")).toBe(true);
    expect(hasSubscriptionRefusalAdmission("codex_cli")).toBe(true);
    expect(hasSubscriptionRefusalAdmission("acp_antigravity_acp")).toBe(false);
  });

  it("does not mistake an inherited property for a reader", () => {
    expect(subscriptionUsageProbe("__proto__")).toBeNull();
    expect(subscriptionUsageProbe("toString")).toBeNull();
  });

  it.each(["acp_minimax_code", "opencode", "constructor"])("gives %s no reader, admission or installation quota flag", runtime => {
    expect(subscriptionUsageProbe(runtime)).toBeNull();
    expect(hasSubscriptionQuota(runtime)).toBe(false);
    expect(hasSubscriptionQuotaAdmission(runtime)).toBe(false);
    const caps = normalizeHostCapabilities({ runtimes: [], installations: { [runtime]: [{ id: "own", logged_in: true }] } });
    expect(caps.installations[runtime]?.[0]?.reports_subscription_quota).toBe(false);
  });

  it("refuses to probe a runtime without a reader, before asking its Host", async () => {
    const requestUsageProbe = vi.fn();
    const pool = { query: vi.fn() };
    await expect(refreshHostUsage(pool as never, "host", "acp_minimax_code", "managed:0.8.8", { requestUsageProbe } as never))
      .rejects.toMatchObject({ statusCode: 422 });
    expect(requestUsageProbe).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
  });

  it("does not consult refusal history for a display-only Cursor reading", async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const reading = await liveQuotaSource(null).read({ query }, {
      host_id: "host", host_name: "Host", runtime_key: "acp_cursor", installation: "own",
    });
    expect(reading).toEqual({ window: null, checked_at: null });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("FROM host_runtime_usage"), ["host", "acp_cursor", "own"]);
  });

  it("preserves the prior reading while Cursor refreshes its access token", () => {
    expect(usageFailureEndsReading({
      error: "Cursor quota is temporarily unavailable until the CLI refreshes its expiring or expired access token.",
    })).toBe(false);
    expect(usageFailureEndsReading({ error: "Cursor CLI login is missing or unreadable for this installation." })).toBe(true);
  });
});

describe("subscription quota exhaustion is a runtime refusal, not a retryable failure", () => {
  it("classifies each runtime's own refusal text", () => {
    expect(classifyRuntimeFailure("claude_code", "Claude AI usage limit reached|1790000000", { providerBound: false }))
      .toBe(SUBSCRIPTION_QUOTA_EXHAUSTED);
    expect(classifyRuntimeFailure("claude_code", "5-hour limit reached ∙ resets 3pm", { providerBound: false }))
      .toBe(SUBSCRIPTION_QUOTA_EXHAUSTED);
    expect(classifyRuntimeFailure("claude_code", "You've hit your limit · resets 7pm (Europe/Berlin)", { providerBound: false }))
      .toBe(SUBSCRIPTION_QUOTA_EXHAUSTED);
    expect(classifyRuntimeFailure("claude_code", "Claude Code ACP RPC failed: Internal error: You've hit your session limit · resets 11:40pm (Europe/London)", { providerBound: false }))
      .toBe(SUBSCRIPTION_QUOTA_EXHAUSTED);
    expect(classifyRuntimeFailure("codex_cli", "error: usage_limit_reached", { providerBound: false }))
      .toBe(SUBSCRIPTION_QUOTA_EXHAUSTED);
    expect(classifyRuntimeFailure("codex_cli", "You've hit your usage limit. Try again in 2 hours 3 minutes.", { providerBound: false }))
      .toBe(SUBSCRIPTION_QUOTA_EXHAUSTED);
    expect(classifyRuntimeFailure("opencode", "You have exhausted your capacity on this model. Your quota will reset later.", { providerBound: false }))
      .toBe(SUBSCRIPTION_QUOTA_EXHAUSTED);
    expect(classifyRuntimeFailure("claude_code", "Model quota exhausted", { providerBound: false }))
      .toBe(SUBSCRIPTION_QUOTA_EXHAUSTED);
    expect(classifyRuntimeFailure("opencode", "Model quota exhausted", { providerBound: true })).toBeNull();
    expect(isRetryableRunErrorCode(SUBSCRIPTION_QUOTA_EXHAUSTED)).toBe(false);
  });

  it("leaves other failures, other runtimes and priced Runs to their own codes", () => {
    expect(classifyRuntimeFailure("claude_code", "Process exited with code 1: ENOENT", { providerBound: false })).toBeNull();
    // A provider's rate limit on a priced Run is the provider's, and retryable.
    expect(classifyRuntimeFailure("claude_code", "Claude AI usage limit reached", { providerBound: true })).toBeNull();
    // A runtime that declares no refusal text is never guessed at.
    expect(classifyRuntimeFailure("opencode", "usage limit reached", { providerBound: false })).toBeNull();
    expect(classifyRuntimeFailure("claude_code", null, { providerBound: false })).toBeNull();
    // Falling back from Opus is a notice, not a refusal.
    expect(classifyRuntimeFailure("claude_code", "Opus limit reached · now using Sonnet", { providerBound: false })).toBeNull();
  });
});

describe("runtime-reported quota reset times", () => {
  it("reads the declared epoch and localized clock without using the server's timezone", () => {
    const now = new Date("2026-10-21T21:00:00Z");
    expect(runtimeQuotaResetAt("claude_code", "resets 11:40pm (Europe/London)", now)).toBe("2026-10-21T22:40:00.000Z");
    const epoch = Date.parse("2026-10-21T22:40:00Z") / 1000;
    expect(runtimeQuotaResetAt("claude_code", `Claude AI usage limit reached|${epoch}`, now)).toBe("2026-10-21T22:40:00.000Z");
    expect(runtimeQuotaResetAt("claude_code", "resets 1am (Asia/Tokyo)", now)).toBe("2026-10-22T16:00:00.000Z");
  });
  it("handles midnight and DST and leaves ambiguous or malformed prose unknown", () => {
    expect(runtimeQuotaResetAt("claude_code", "resets 12am (Europe/London)", new Date("2026-10-21T22:30:00Z"))).toBe("2026-10-21T23:00:00.000Z");
    expect(runtimeQuotaResetAt("claude_code", "resets 1:30am (Europe/London)", new Date("2026-10-25T00:40:00Z"))).toBe("2026-10-25T01:30:00.000Z");
    expect(runtimeQuotaResetAt("claude_code", "resets 11pm (Not/AZone)", new Date())).toBeNull();
    expect(runtimeQuotaResetAt("claude_code", "resets 13pm (Europe/London)", new Date())).toBeNull();
    expect(runtimeQuotaResetAt("claude_code", "resets 11pm", new Date())).toBeNull();
    expect(runtimeQuotaResetAt("opencode", "resets 11pm (Europe/London)", new Date())).toBeNull();
  });
  it("skips a London reset clock that falls in the spring DST gap", () => {
    const now = new Date("2026-03-29T00:10:00Z");
    expect(runtimeQuotaResetAt("claude_code", "resets 1:30am (Europe/London)", now))
      .toBe("2026-03-30T00:30:00.000Z");
  });
  it("reads Codex clocks only with a vendor or execution timezone, and accepts explicit relative delays", () => {
    const now = new Date("2026-11-05T18:53:32Z");
    expect(runtimeQuotaResetAt("codex_cli", "try again at 7:10 PM", now)).toBeNull();
    expect(runtimeQuotaResetAt("codex_cli", "try again at 7:10 PM", now, "Europe/London")).toBe("2026-11-05T19:10:00.000Z");
    expect(runtimeQuotaResetAt("codex_cli", "try again at 7:10 PM (Asia/Tokyo)", now, "Europe/London")).toBe("2026-11-06T10:10:00.000Z");
    expect(runtimeQuotaResetAt("codex_cli", "try again in 2 hours 3 minutes", now)).toBe("2026-11-05T20:56:32.000Z");
    expect(runtimeQuotaResetAt("codex_cli", "try again in 45 seconds", now)).toBe("2026-11-05T18:54:17.000Z");
    expect(runtimeQuotaResetAt("codex_cli", "try again in 999 hours", now)).toBeNull();
    expect(runtimeQuotaResetAt("codex_cli", "try again at 7:10 PM (Not/AZone)", now, "Europe/London")).toBeNull();
  });
});

describe("a CLI refusal as a reading", () => {
  const refusedAt = "2026-09-24T10:00:00.000Z";
  const at = (iso: string) => new Date(iso);

  it("reads the window full until the refusal's own reset, and never holds the account for a window that is not exhausted", () => {
    // A week at 60 % is not exhausted: it says nothing about when the refused
    // limit recovers, and must not hold the account for two more days.
    const notFull = { window: { kind: "week" as const, utilization: 60, resets_at: "2026-09-26T00:00:00.000Z" }, checked_at: "2026-09-24T09:00:00.000Z" };
    expect(refusedWindow(notFull, refusedAt, at("2026-09-24T11:00:00.000Z")))
      .toEqual({ kind: "session", utilization: 100, resets_at: "2026-09-24T15:00:00.000Z" });
    // A window that is itself full keeps its own reset.
    const full = { window: { kind: "week" as const, utilization: 100, resets_at: "2026-09-26T00:00:00.000Z" }, checked_at: "2026-09-24T09:00:00.000Z" };
    expect(refusedWindow(full, refusedAt, at("2026-09-24T11:00:00.000Z")))
      .toEqual({ kind: "week", utilization: 100, resets_at: "2026-09-26T00:00:00.000Z" });
    // The reset the refusal itself named is the trusted one.
    expect(refusedWindow(notFull, refusedAt, at("2026-09-24T11:00:00.000Z"), "2026-09-24T16:00:00.000Z"))
      .toEqual({ kind: "session", utilization: 100, resets_at: "2026-09-24T16:00:00.000Z" });
    // A named reset that has passed no longer holds the account.
    expect(refusedWindow(notFull, refusedAt, at("2026-09-24T17:00:00.000Z"), "2026-09-24T16:00:00.000Z")).toBeNull();
    const unreadable = { window: null, checked_at: null };
    expect(refusedWindow(unreadable, refusedAt, at("2026-09-24T11:00:00.000Z")))
      .toEqual({ kind: "session", utilization: 100, resets_at: "2026-09-24T15:00:00.000Z" });
    // A login nothing could read again is not held past that window.
    expect(refusedWindow(unreadable, refusedAt, at("2026-09-24T15:00:01.000Z"))).toBeNull();
  });

  it("gives way to a reading taken after the refusal that shows the window no longer full", () => {
    const later = { window: { kind: "session" as const, utilization: 20, resets_at: "2026-09-24T18:00:00.000Z" }, checked_at: "2026-09-24T12:00:00.000Z" };
    expect(refusedWindow(later, refusedAt, at("2026-09-24T12:30:00.000Z"))).toBeNull();
  });

  it("keeps the refusal when a probe after it could not read the window", () => {
    const unreadableLater = { window: null, checked_at: "2026-09-24T12:00:00.000Z" };
    expect(refusedWindow(unreadableLater, refusedAt, at("2026-09-24T12:30:00.000Z")))
      .toEqual({ kind: "session", utilization: 100, resets_at: "2026-09-24T15:00:00.000Z" });
  });
});

describe("when a refused account looks again", () => {
  const now = new Date("2026-09-24T10:00:00.000Z");

  it("does not postpone the next look to a window that is not exhausted", () => {
    // A week at 60 % must not push the next look two days out.
    const reading = { window: { kind: "week" as const, utilization: 60, resets_at: "2026-09-26T00:00:00.000Z" }, checked_at: "2026-09-24T09:00:00.000Z" };
    expect(nextQuotaRecoveryCheck(reading, now)).toBe("2026-09-24T10:15:00.000Z");
    // An exhausted window does.
    const full = { window: { kind: "week" as const, utilization: 100, resets_at: "2026-09-26T00:00:00.000Z" }, checked_at: "2026-09-24T09:00:00.000Z" };
    expect(nextQuotaRecoveryCheck(full, now)).toBe("2026-09-26T00:00:00.000Z");
  });

  it("keeps a refusal's named reset readable after it has passed", () => {
    const epoch = Date.parse("2026-09-24T12:00:00Z") / 1000;
    expect(namedQuotaResetAt("claude_code", `Claude AI usage limit reached|${epoch}`, null, now)).toBe("2026-09-24T12:00:00.000Z");
    // Already behind: still the named time, and what says the window has reset.
    expect(namedQuotaResetAt("claude_code", `Claude AI usage limit reached|${epoch}`, null, new Date("2026-09-24T13:00:00Z"))).toBe("2026-09-24T12:00:00.000Z");
    expect(namedQuotaResetAt("claude_code", "You've hit your session limit", null, now)).toBeNull();
  });
});

describe("the quota gate's verdict", () => {
  const now = new Date("2026-09-24T18:00:00.000Z");
  const window = (utilization: number, resets_at: string | null = "2026-09-24T19:40:00.000Z") =>
    ({ kind: "session" as const, utilization, resets_at });

  it("admits automation at 85–99 percent with the default policy and waits at exhaustion", () => {
    for (const pct of [85, 90, 99]) {
      expect(quotaVerdict({ window: window(pct), reservePct: SUBSCRIPTION_QUOTA_POLICY_DEFAULTS.reserve_pct, override: false, now }).hold).toBe(false);
    }
    expect(quotaVerdict({ window: window(100), reservePct: SUBSCRIPTION_QUOTA_POLICY_DEFAULTS.reserve_pct, override: false, now }).hold).toBe(true);
  });

  it("holds an Agent-triggered turn at or past an explicitly chosen reserve line", () => {
    expect(quotaVerdict({ window: window(85), reservePct: 85, override: false, now })).toEqual({ hold: true, window: window(85) });
    expect(quotaVerdict({ window: window(100, null), reservePct: 85, override: false, now }).hold).toBe(true);
  });

  it("admits below the line, with nothing known, after the reset, or when a person continued anyway", () => {
    expect(quotaVerdict({ window: window(84), reservePct: 85, override: false, now }).hold).toBe(false);
    expect(quotaVerdict({ window: null, reservePct: 85, override: false, now }).hold).toBe(false);
    expect(quotaVerdict({ window: window(99, "2026-09-24T17:59:00.000Z"), reservePct: 85, override: false, now }).hold).toBe(false);
    expect(quotaVerdict({ window: window(99), reservePct: 85, override: true, now }).hold).toBe(false);
  });

  it("reads the fuller of a login's windows, and a reset time only when it is a date", () => {
    expect(fullerWindow({
      available: true,
      session_pct: 40,
      session_resets: "Resets 2026-09-24T19:40:00.000Z",
      week_pct: 91,
      week_resets: "Resets 2026-09-28T08:00:00Z",
      error: null,
    })).toEqual({ kind: "week", utilization: 91, resets_at: "2026-09-28T08:00:00.000Z" });
    expect(fullerWindow({ available: false, session_pct: null, session_resets: null, week_pct: null, week_resets: null, error: "offline" }))
      .toBeNull();
    expect(resetsAtOf("Resets 3pm")).toBeNull();
  });

  it("uses the last reset on equally full windows, including an unknown reset", () => {
    const quota = { available: true, session_pct: 100, session_resets: "2026-09-25T02:00:00Z",
      week_pct: 100, week_resets: "2026-09-25T00:00:00Z", error: null };
    expect(fullerWindow(quota)).toMatchObject({ kind: "session", resets_at: "2026-09-25T02:00:00.000Z" });
    expect(fullerWindow({ ...quota, week_resets: null })).toMatchObject({ kind: "week", resets_at: null });
  });

  it("keeps the cached display while admission selects a window that has not reset", () => {
    const quota = { available: true, session_pct: 90, session_resets: "2026-09-25T02:00:00Z",
      week_pct: 100, week_resets: "2026-09-25T00:00:00Z", error: null };
    expect(fullerWindow(quota)).toMatchObject({ kind: "week", utilization: 100 });
    expect(fullerWindow(quota, new Date("2026-09-25T01:00:00Z"))).toMatchObject({ kind: "session", utilization: 90 });
    expect(fullerWindow(quota, new Date("2026-09-25T02:00:00Z"))).toBeNull();
  });
});

describe("independent model allowances do not gate the account", () => {
  const base = { available: true, session_pct: 10, session_resets: null, week_pct: 100, week_resets: null, error: null };
  it("ignores an old Antigravity maximum while retaining named quotas", () => {
    expect(fullerWindow({ ...base, windows: [
      { id: "gemini-argon-wtu-weekly", label: "Argon", used_pct: 100, resets: null },
      { id: "gemini-weekly", label: "Gemini", used_pct: 20, resets: null },
    ] })).toBeNull();
  });
  it("uses Claude's shared weekly meter rather than the fullest model meter", () => {
    const window = fullerWindow({ ...base, windows: [
      { id: "seven_day", scope: "account", label: "Weekly", used_pct: 25, resets: null },
      { id: "seven_day_opus", scope: "model", label: "Opus weekly", used_pct: 100, resets: null },
    ] });
    expect(window?.utilization).toBe(25);
    expect(quotaVerdict({ window, reservePct: 100, override: false }).hold).toBe(false);
  });
  it("supports any runtime exposing independent scoped allowances", () => {
    expect(fullerWindow({ ...base, windows: [
      { id: "vendor-a", scope: "model", label: "A", used_pct: 100, resets: null },
      { id: "vendor-b", scope: "family", label: "B", used_pct: 12, resets: null },
    ] })).toBeNull();
    expect(quotaVerdict({ window: fullerWindow(base), reservePct: 100, override: false }).hold).toBe(true);
  });
});
