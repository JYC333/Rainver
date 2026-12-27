import { z } from "zod";
import { IdSchema } from "./common.js";
import { AccountVerificationUrlSchema } from "./hosts.js";
import { NativeAccountIdSchema } from "./nativeAccounts.js";
import { ConversationQuotaDisplayWindowSchema } from "./quotaDisplayWindow.js";

/**
 * Which account of one CLI copy a conversation's Agent runs on (server
 * `modules/rooms.md`, "Conversation accounts").
 *
 * An account is named by its id, or `default` for the copy's own login, never
 * by an installation id: a managed copy's upgrade changes the installation id
 * and must not lose the choice.
 */
export const CLI_ACCOUNT_DEFAULT = "default";
export const CliAccountRefSchema = z.union([z.literal(CLI_ACCOUNT_DEFAULT), NativeAccountIdSchema]);
export type CliAccountRef = z.infer<typeof CliAccountRefSchema>;

/**
 * How automatic choice picks among the accounts the person ticked.
 * - `balanced`: new work goes where there is most room; a conversation stays
 *   while its prompt cache is warm;
 * - `saver`: a conversation stays until its account is nearly used up;
 * - `soonest_reset`: new work goes to the account that resets first;
 * - `ordered`: the first account in the person's order that has room;
 * - `rotate`: another account every turn, which rebuilds the cache each time.
 */
export const CLI_ACCOUNT_STRATEGIES = ["balanced", "saver", "soonest_reset", "ordered", "rotate"] as const;
export const CliAccountStrategySchema = z.enum(CLI_ACCOUNT_STRATEGIES);
export type CliAccountStrategy = z.infer<typeof CliAccountStrategySchema>;

export const CLI_ACCOUNT_AUTO_DEFAULTS = { strategy: "balanced", new_max_pct: 90, keep_max_pct: 98 } as const;

const AutoAccountChoiceSchema = z.object({
  mode: z.literal("auto"),
  /** The accounts the person ticked, in their order. No other account is ever used. */
  accounts: z.array(CliAccountRefSchema).min(1).max(9)
    .refine(accounts => new Set(accounts).size === accounts.length, { message: "An account may be listed once" }),
  strategy: CliAccountStrategySchema,
  /** New work avoids an account at or above this share of its quota. */
  new_max_pct: z.number().int().min(1).max(100),
  /** A conversation leaves an account at or above this share. */
  keep_max_pct: z.number().int().min(1).max(100),
}).strict();
export type CliAutoAccountChoice = z.infer<typeof AutoAccountChoiceSchema>;

/** `fixed` uses one account only: when it is used up the conversation waits, never moves. */
export const CliAccountChoiceSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("fixed"), account: CliAccountRefSchema }).strict(),
  AutoAccountChoiceSchema,
]);
export type CliAccountChoice = z.infer<typeof CliAccountChoiceSchema>;

export const CliAccountChoiceSaveSchema = z.object({
  /**
   * `cli`: every Agent of the conversation on this Agent's Host and copy of the
   * CLI, now or later. Otherwise this Agent alone, as an exception to that.
   */
  scope: z.enum(["cli", "agent"]).optional(),
  /** Null: for `cli`, each Agent uses the account its runtime names; for one Agent, it follows the CLI's choice again. */
  choice: CliAccountChoiceSchema.nullable(),
  /** Also use an automatic choice in the person's other conversations that have none of their own. */
  save_as_default: z.boolean().optional(),
}).strict().refine(body => !body.save_as_default || (body.scope === "cli" && body.choice?.mode !== "fixed"), {
  message: "Only an automatic choice for the whole CLI can be the default for other conversations", path: ["save_as_default"],
});
export type CliAccountChoiceSave = z.infer<typeof CliAccountChoiceSaveSchema>;

export const IDLE_SUMMARY_MIN_TOKENS_DEFAULT = 200_000;
/**
 * Summarizing a long idle conversation before its prompt cache expires. The
 * summary is Rainver's own Artifact, so it survives an account, CLI session or
 * Host change; the messages stay as they are.
 */
export const IdleSummarySettingSchema = z.object({
  enabled: z.boolean(),
  /** Only a session at least this long is worth a summary turn. */
  min_tokens: z.number().int().min(10_000).max(2_000_000),
}).strict();
export type IdleSummarySetting = z.infer<typeof IdleSummarySettingSchema>;

/** Saved for every Agent of the conversation on the same Host and copy of the CLI. */
export const IdleSummarySaveSchema = z.object({
  /** Null returns this conversation to the person's default. */
  setting: IdleSummarySettingSchema.nullable(),
  save_as_default: z.boolean().optional(),
}).strict();
export type IdleSummarySave = z.infer<typeof IdleSummarySaveSchema>;

/**
 * The models of the accounts this conversation may use, where they differ
 * (server `modules/rooms.md`, "Conversation accounts"). `session_config_options`
 * stays what the account in use offers. Under `auto` any of these may be saved:
 * the turn runs on an account that offers it. Otherwise another account's model
 * needs the person's confirmed move (`ConversationAccountModelSchema`).
 */
export const ConversationAccountModelsSchema = z.object({
  mode: z.enum(["auto", "fixed", "agent"]),
  /** The accounts compared; null names the copy's own login. */
  accounts: z.array(z.object({ account: CliAccountRefSchema, label: z.string().nullable() }).strict()).min(1).max(16),
  /** Each model once, with the accounts that list it. */
  models: z.array(z.object({
    value: z.string().min(1),
    name: z.string().nullable(),
    description: z.string().nullable(),
    group: z.string().nullable(),
    accounts: z.array(CliAccountRefSchema).min(1).max(16),
  }).strict()),
}).strict();
export type ConversationAccountModels = z.infer<typeof ConversationAccountModelsSchema>;

/** A person's confirmed move to one account together with a model it offers; both are saved or neither. */
export const ConversationAccountModelSchema = z.object({
  account: CliAccountRefSchema,
  model: z.string().trim().min(1).max(200),
}).strict();
export type ConversationAccountModel = z.infer<typeof ConversationAccountModelSchema>;

/** Why an account cannot take new work; the client words it. */
export const ConversationAccountProblemSchema = z.enum(["signed_out", "disabled", "other_account", "unconfirmed", "needs_verification"]);
export type ConversationAccountProblem = z.infer<typeof ConversationAccountProblemSchema>;

/** Why a change to a conversation's accounts or summaries was refused, as the response's `code`; the client words it. */
export const CONVERSATION_ACCOUNT_REFUSALS = [
  "account_no_cli", "account_not_owner", "account_gone", "account_unusable", "summary_not_owner", "summary_busy", "summary_empty",
] as const;
export type ConversationAccountRefusal = (typeof CONVERSATION_ACCOUNT_REFUSALS)[number];

export const ConversationAccountOptionSchema = z.object({
  account: CliAccountRefSchema,
  installation: z.string().min(1).max(64),
  /** Null for the copy's own login, which has no name. */
  label: z.string().nullable(),
  /** Null when it can be used. */
  problem: ConversationAccountProblemSchema.nullable(),
  /** With `needs_verification`: the vendor's page where its owner confirms the account. */
  verification_url: AccountVerificationUrlSchema.optional(),
  in_use: z.boolean(),
  /** Its latest reading, window by window; empty when nothing was read. */
  windows: z.array(ConversationQuotaDisplayWindowSchema).max(64),
}).strict();
export type ConversationAccountOption = z.infer<typeof ConversationAccountOptionSchema>;

/** The accounts one Agent of a conversation may use, for the person who owns the Host they live on. */
export const ConversationAgentAccountsSchema = z.object({
  agent_id: IdSchema,
  host_id: IdSchema,
  host_name: z.string(),
  runtime_key: z.string().min(1).max(64),
  runtime_name: z.string(),
  /** Whose copy of the CLI: the machine's own and Rainver's managed one hold different logins. */
  copy: z.enum(["own", "managed"]),
  choice: CliAccountChoiceSchema.nullable(),
  /** Whose choice applies: this Agent's own here, the conversation's for its CLI, the person's default, or the Agent's runtime. */
  source: z.enum(["conversation", "cli", "default", "agent"]),
  /** What the conversation's Agents on this Host and copy of the CLI use unless one has its own choice. */
  cli_choice: CliAccountChoiceSchema.nullable(),
  cli_source: z.enum(["cli", "default", "agent"]),
  accounts: z.array(ConversationAccountOptionSchema).max(16),
  idle_summary: IdleSummarySettingSchema,
  idle_summary_source: z.enum(["conversation", "default"]),
  /** False while this runtime's cache lifetime is unknown, so nothing can be timed against it. */
  idle_summary_available: z.boolean(),
  /** Whether the viewer may ask the Host for a new reading of these accounts; false for a CLI whose quota no Host can read. */
  can_refresh: z.boolean(),
  /** Whether the current session can be summarized now. */
  can_summarize: z.boolean(),
}).strict();
export type ConversationAgentAccounts = z.infer<typeof ConversationAgentAccountsSchema>;
