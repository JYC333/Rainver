import { describe, expect, it } from "vitest";
import { HostUsageQuotaSchema, SubscriptionAccountIdentitySchema } from "../src/hosts.js";
import { RoomDiscussionDetailSchema, RoomDiscussionNoticeSchema } from "../src/roomDiscussions.js";
import { ConversationPlanSourceSchema, ConversationSubscriptionLoginSchema, QuotaRecoverySchema, RoomConversationQuotaSchema, QuotaRecoveryUpdateSchema, SUBSCRIPTION_QUOTA_POLICY_DEFAULTS, SubscriptionQuotaPolicyUpdateSchema } from "../src/subscriptionQuota.js";

describe("subscription quota contracts", () => {
  it("carries a conversation's plan sources as display-only rows without copy or account identity", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const source = { key: `provider:${id}`, state: "available", provider_id: id, label: "Token Plan", agent_ids: [id], via: ["model_provider"] };
    expect(RoomConversationQuotaSchema.parse({ warn_pct: 70, reserve_pct: 100, logins: [], holds: [], plan_sources: [source] }).plan_sources).toEqual([source]);
    // Older servers omit the field.
    expect(RoomConversationQuotaSchema.parse({ warn_pct: 70, reserve_pct: 100, logins: [], holds: [] }).plan_sources).toBeUndefined();
    expect(ConversationPlanSourceSchema.safeParse({ ...source, host_id: id }).success).toBe(false);
    expect(ConversationPlanSourceSchema.safeParse({ ...source, state: "guessed" }).success).toBe(false);
    // `revision` is optional (older servers) and bounded.
    expect(ConversationPlanSourceSchema.parse({ ...source, revision: "rev:0123" }).revision).toBe("rev:0123");
    expect(ConversationPlanSourceSchema.safeParse({ ...source, revision: "" }).success).toBe(false);
    expect(ConversationPlanSourceSchema.safeParse({ ...source, revision: "x".repeat(81) }).success).toBe(false);
    expect(ConversationPlanSourceSchema.safeParse({ ...source, via: ["env_var"] }).success).toBe(false);
  });
  it("keeps the continuation choice explicit and rejects caller-supplied scheduling authority", () => {
    expect(QuotaRecoveryUpdateSchema.parse({ auto_continue: true, switch_model: true })).toEqual({ auto_continue: true, switch_model: true });
    expect(QuotaRecoveryUpdateSchema.parse({ auto_continue: false })).toEqual({ auto_continue: false });
    expect(QuotaRecoveryUpdateSchema.safeParse({ auto_continue: true, next_check_at: "tomorrow" }).success).toBe(false);
    expect(QuotaRecoveryUpdateSchema.safeParse({ auto_continue: "false" }).success).toBe(false);
    expect(QuotaRecoverySchema.safeParse({ auto_continue: true }).success).toBe(false);
  });
  it("allows automation to use the full subscription window by default", () => {
    expect(SUBSCRIPTION_QUOTA_POLICY_DEFAULTS.reserve_pct).toBe(100);
    expect(SubscriptionQuotaPolicyUpdateSchema.parse(SUBSCRIPTION_QUOTA_POLICY_DEFAULTS).reserve_pct).toBe(100);
  });

  it("keeps the warning line at or below the reserve line", () => {
    expect(SubscriptionQuotaPolicyUpdateSchema.safeParse({ warn_pct: 70, reserve_pct: 85 }).success).toBe(true);
    expect(SubscriptionQuotaPolicyUpdateSchema.safeParse({ warn_pct: 90, reserve_pct: 85 }).success).toBe(false);
    expect(SubscriptionQuotaPolicyUpdateSchema.safeParse({ warn_pct: 0, reserve_pct: 85 }).success).toBe(false);
  });

  it("reports a discussion's cost one line per funding source, and what it holds", () => {
    const detail = {
      discussion: {
        id: "d-1", room_id: "r-1", session_id: "s-1", kind: "explicit", shape: "open", status: "active",
        stop_reason: null, topic: "t", opened_by_user_id: "u-1", origin_message_id: "m-1", participant_agent_ids: [],
        round_cap: 3, rounds_used: 1, round_base: 0, turns_used: 0, spend_cap_usd: 2, spend_usd: 0,
        held_mentions: [], conclusion_message_id: null, quota_override_by_user_id: null,
        created_at: "2026-09-24T00:00:00Z", updated_at: "2026-09-24T00:00:00Z",
      },
      waves: [],
      usage: {
        priced_usd: 0.42,
        subscription: [{
          account_label: "Claude Code · Server",
          tokens: 1200,
          window: { kind: "session", utilization: 87, resets_at: "2026-09-24T19:40:00.000Z" },
        }],
      },
      quota_hold: { account_label: "Claude Code · Server", window: "session", resets_at: null, run_ids: ["run-1"], can_continue: false },
    };
    expect(RoomDiscussionDetailSchema.parse(detail).usage.subscription[0]!.tokens).toBe(1200);
    // Usage has no single token total. Do not accept `tokens` on the usage object.
    expect(RoomDiscussionDetailSchema.safeParse({ ...detail, usage: { ...detail.usage, tokens: 3 } }).success).toBe(false);
  });

  it("carries a quota hold's reset time on its notice", () => {
    expect(RoomDiscussionNoticeSchema.parse({
      discussion_id: "d-1", kind: "quota_hold", reason: "waiting", agent_ids: [], resets_at: "2026-09-24T19:40:00.000Z",
    }).kind).toBe("quota_hold");
  });
});

describe("subscription identity wire contract", () => {
  const account = { provider: "google", product: "antigravity", identity_kind: "email", account_id: "a".repeat(64), organization_id: null };
  it("keeps old daemon quota responses valid while preserving a new opaque identity", () => {
    const quota = { available: true, session_pct: 0, session_resets: null, week_pct: null, week_resets: null, error: null };
    expect(HostUsageQuotaSchema.parse(quota).account).toBeUndefined();
    expect(HostUsageQuotaSchema.parse({ ...quota, account }).account).toEqual(account);
  });
  it("rejects credentials and raw email as a grouping identifier", () => {
    expect(SubscriptionAccountIdentitySchema.safeParse({ ...account, access_token: "secret" }).success).toBe(false);
    expect(SubscriptionAccountIdentitySchema.safeParse({ ...account, account_id: "private@example.test" }).success).toBe(false);
  });
});

it("allows bounded login display metadata without accepting credentials", () => {
  const quota = { available: true, session_pct: 42, session_resets: null, week_pct: null, week_resets: null, error: null };
  const account_display = { email: "person@example.test", workspace_name: "Team" };
  expect(HostUsageQuotaSchema.parse({ ...quota, account_display }).account_display).toEqual(account_display);
  expect(HostUsageQuotaSchema.safeParse({ ...quota, account_display: { ...account_display, access_token: "secret" } }).success).toBe(false);
  expect(HostUsageQuotaSchema.safeParse({ ...quota, account_display: { email: "invalid" } }).success).toBe(false);
});

it("accepts independent display buckets but does not widen admission windows", () => {
  const window={id:'3p-weekly',label:'Claude / GPT weekly',group:'third_party',utilization:null,resets:null,checked_at:null};
  expect(ConversationSubscriptionLoginSchema.safeParse({account_label:'Antigravity',login_key:'login',window:null,checked_at:null,display_windows:[window]}).success).toBe(true);
  expect(ConversationSubscriptionLoginSchema.safeParse({account_label:'Antigravity',login_key:'login',window:{kind:'third_party',utilization:99,resets_at:null},checked_at:null}).success).toBe(false);
});
