import { z } from "zod";
import { IdSchema, ISODateTimeSchema, SecretResponseGuards } from "./common.js";
import { ConversationAgentAccountsSchema } from "./conversationAccounts.js";
import { ConversationQuotaDisplayWindowSchema } from "./quotaDisplayWindow.js";

/** Persisted recovery choice for an interrupted Run; cancellation survives reconnects. */
export const QuotaRecoverySchema = z.object({
  auto_continue: z.boolean(),
  can_switch_model: z.boolean().optional(),
  settings_model_switch: z.boolean().optional(),
  settings_auto_continue: z.boolean().optional(),
  switched_model: z.string().min(1).max(512).optional(),
  /** The interrupted work goes on with another account the person allowed; this names it. */
  switched_account: z.string().min(1).max(512).optional(),
  /** Continues because the person allows other accounts; withdrawn when they no longer do. */
  settings_account_switch: z.boolean().optional(),
  refused_at: ISODateTimeSchema,
  intent_at: ISODateTimeSchema,
  next_check_at: ISODateTimeSchema,
  expires_at: ISODateTimeSchema,
  pause_reason: z.enum(["user", "conversation_changed", "authority_changed", "expired"]).nullable(),
  /**
   * When this marker was last judged against a reading. A reading newer than
   * this re-judges the marker, so a wait stored with a wrong far-flung check
   * time is not stranded once the account's real state is known again.
   */
  evaluated_at: ISODateTimeSchema.optional(),
  /**
   * The quota recovered but another turn of this same conversation is under
   * way: the work goes on after it. Other conversations never hold it back.
   */
  turn_busy: z.boolean().optional(),
  /** Written by versions that queued per account; accepted on stored markers, never acted on. */
  account_busy: z.boolean().optional(),
  /**
   * The reset the refusal itself named, kept apart from the window's own
   * reset. It is the floor on when the account may run again: a later
   * reading of another window never moves it.
   */
  refusal_resets_at: ISODateTimeSchema.optional(),
  /** `resets_at` is one short window counted from a refusal that named no time: a retry time, not a known reset. */
  resets_estimated: z.boolean().optional(),
}).strict();
export type QuotaRecovery = z.infer<typeof QuotaRecoverySchema>;
export const QuotaRecoveryUpdateSchema = z.object({ auto_continue: z.boolean(), switch_model: z.boolean().optional() }).strict();

/**
 * Subscription quota as the conversation surface sees it (server
 * `modules/rooms.md`, "Cost lines, by funding source" and "Subscription quota gate").
 *
 * A subscription is an account-level window — Claude's five-hour and weekly
 * limits, Codex's equivalents — read per CLI login on the host that holds it
 * (`HostUsageQuota`). Its percentage belongs to the account, never to one
 * discussion; what a discussion spent on it is counted in tokens.
 */

/** Space policy: where the warning line and the reserve line sit, in percent of the window. */
export const SubscriptionQuotaPolicySchema = z.object({
  /** At or above this the composer and the discussion header show the utilization line. */
  warn_pct: z.number().int().min(1).max(100),
  /** At or above this Agent-triggered turns are held until the window resets or a person continues anyway. */
  reserve_pct: z.number().int().min(1).max(100),
  ...SecretResponseGuards,
}).strict().refine((policy) => policy.warn_pct <= policy.reserve_pct, {
  message: "warn_pct must not be above reserve_pct",
  path: ["warn_pct"],
});
export type SubscriptionQuotaPolicy = z.infer<typeof SubscriptionQuotaPolicySchema>;

export const SUBSCRIPTION_QUOTA_POLICY_DEFAULTS = { warn_pct: 70, reserve_pct: 100 } as const;

export const SubscriptionQuotaPolicyUpdateSchema = z.object({
  warn_pct: z.number().int().min(1).max(100),
  reserve_pct: z.number().int().min(1).max(100),
}).strict().refine((policy) => policy.warn_pct <= policy.reserve_pct, {
  message: "warn_pct must not be above reserve_pct",
  path: ["warn_pct"],
});
export type SubscriptionQuotaPolicyUpdate = z.infer<typeof SubscriptionQuotaPolicyUpdateSchema>;

/**
 * The fuller of a login's windows: the one that decides whether an
 * Agent-triggered turn may start. `resets_at` is null when the vendor gave a
 * reset time that is not a date.
 */
export const SubscriptionQuotaWindowSchema = z.object({
  kind: z.enum(["session", "week"]),
  utilization: z.number().min(0).max(100),
  resets_at: ISODateTimeSchema.nullable(),
}).strict();
export type SubscriptionQuotaWindow = z.infer<typeof SubscriptionQuotaWindowSchema>;

/** One subscription a discussion ran on: its tokens there, and the account's window. */
export const SubscriptionUsageLineSchema = z.object({
  account_label: z.string(),
  tokens: z.number().int().nonnegative(),
  window: SubscriptionQuotaWindowSchema.nullable(),
}).strict();
export type SubscriptionUsageLine = z.infer<typeof SubscriptionUsageLineSchema>;

/** Agent-triggered turns waiting for a subscription window, and until when. */
export const SubscriptionQuotaHoldSchema = z.object({
  account_label: z.string(),
  window: z.enum(["session", "week"]),
  resets_at: ISODateTimeSchema.nullable(),
  run_ids: z.array(IdSchema),
  /**
   * Whether the viewer may continue these Runs anyway: only whoever may spend
   * the login — its host's owner, or for the built-in host a Space owner or
   * admin — is offered to spend its reserve.
   */
  can_continue: z.boolean(),
}).strict();
export type SubscriptionQuotaHold = z.infer<typeof SubscriptionQuotaHoldSchema>;

/** A CLI login a conversation's Agents run on, with its latest reading. */
export const ConversationSubscriptionLoginSchema = z.object({
  account_label: z.string(),
  /**
   * Opaque, Host-scoped key of this login and the account it currently reads;
   * it changes when the copy is signed in to another account. Carries no
   * account identity. Used only to key a person's own dismissal of a warning.
   */
  login_key: z.string().min(1).max(64),
  pool_key: z.string().min(1).max(64).optional(),
  agent_ids: z.array(IdSchema).optional(),
  windows: z.array(SubscriptionQuotaWindowSchema.extend({checked_at:ISODateTimeSchema.nullable()}).strict()).max(2).optional(),
  display_windows: z.array(ConversationQuotaDisplayWindowSchema).max(64).optional(),
  refresh_target: z.object({host_id:IdSchema,runtime_key:z.string().min(1).max(64),installation:z.string().min(1).max(64)}).strict().optional(),
  window: SubscriptionQuotaWindowSchema.nullable(),
  checked_at: ISODateTimeSchema.nullable(),
}).strict();
export type ConversationSubscriptionLogin = z.infer<typeof ConversationSubscriptionLoginSchema>;

/**
 * An API plan quota source of the conversation's Agents, resolved for the
 * viewer only (`providers/planUsage/conversationSources.ts`). `available`
 * names one of the viewer's own usable plan connections in this Space —
 * the connection the Agents' latest Run actually used (`via: model_provider`),
 * or the one the viewer linked to the native CLI copy it ran on
 * (`via: cli_link`). `unavailable`: the viewer's link points at a connection
 * no longer usable (its id withheld). `unlinked`: a copy the viewer manages
 * whose login has no quota reader and no link — a manual-link hint only.
 * Never derived from another person's connection or link. Display-only: no
 * admission, dispatch or login reads it. `revision` (available only): an
 * opaque digest of the connection's key, Provider, grant and network profile
 * row revisions — never of a key — so a reading taken with another key or
 * grant is not shown for this one. Absent from older servers.
 */
export const ConversationPlanSourceSchema = z.object({
  key: z.string().min(1).max(128),
  state: z.enum(["available", "unavailable", "unlinked"]),
  provider_id: IdSchema.nullable(),
  label: z.string().max(512),
  agent_ids: z.array(IdSchema).max(200),
  via: z.array(z.enum(["model_provider", "cli_link"])).max(2),
  revision: z.string().min(1).max(80).optional(),
}).strict();
export type ConversationPlanSource = z.infer<typeof ConversationPlanSourceSchema>;

/**
 * `GET /api/v1/rooms/:roomId/conversations/:sessionId/quota`: the Space's
 * lines, the logins the conversation's Agents use, and what is held.
 */
export const RoomConversationQuotaSchema = z.object({
  warn_pct: z.number().int(),
  reserve_pct: z.number().int(),
  logins: z.array(ConversationSubscriptionLoginSchema),
  holds: z.array(SubscriptionQuotaHoldSchema),
  plan_sources: z.array(ConversationPlanSourceSchema).max(64).optional(),
  /** Only the viewer's own Hosts. Absent from older servers. */
  agent_accounts: z.array(ConversationAgentAccountsSchema).max(200).optional(),
  ...SecretResponseGuards,
}).strict();
export type RoomConversationQuota = z.infer<typeof RoomConversationQuotaSchema>;
