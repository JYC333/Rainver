import { z } from "zod";
import { IdSchema } from "./common.js";
import { InformationTopicRefSchema, InformationTopicRelationKindSchema } from "./informationCenter.js";
import { InformationAlertRuleCreateSchema, InformationAlertRuleSchema, InformationAlertRuleStatusSchema, InformationAlertSettingsSchema, INFORMATION_ALERT_OPERATION_SCHEMAS } from "./informationAlerts.js";

/**
 * The Web personal Assistant's Information Center tools (`.agent/modules/information-center.md`, "Assistant tools").
 * Only the signed-in person's own Web personal Assistant turn has them; each executor rechecks that Run.
 *
 * - `information.center.read`: the person's follows and collected items, each item released to the model only
 *   through the personal model channel (the item's Space model egress, its own read as the person alone at summary
 *   level and its Source release), recorded as model context and Agent reads. Titles and addresses only: no body,
 *   judgment text, notes, reading state or Source credentials.
 * - `information.follow.propose`: an owner-only card that starts following something new, reuses a matching topic the
 *   person already follows in this Space, or adjusts one of their topics. Nothing is collected until they accept it.
 * - `information.topic_relation.manage`: the Assistant relates, nests, merges or splits the person's readable topics
 *   within a daily budget; every change is recorded as the Agent's and the person can undo it.
 * - `information.alert.manage`: the person's own alert rules and settings (`informationAlerts.ts`): list them, add,
 *   pause, resume, change or cancel a rule, or change proactive alerts, quiet hours and WeChat, through the same
 *   writers as their own page. The model sees rules, settings and counts only, never an alerted result.
 */

export const INFORMATION_ASSISTANT_READ_LIMIT = 20;
/** Agent relation changes (creations and undos together) one person's Assistant may make per rolling day. */
export const INFORMATION_AGENT_RELATION_DAILY_BUDGET = 20;

export const InformationCenterReadInputSchema = z.object({
  show: z.enum(["recommended", "all", "follows"]).default("recommended")
    .describe("recommended: items judged important or newly published; all: every collected item, newest first; follows: the topics the person follows and their state."),
  goal_id: IdSchema.optional().describe("Only items of this topic (and topics the person merged into it). Copy it from a follows result."),
  limit: z.number().int().min(1).max(INFORMATION_ASSISTANT_READ_LIMIT).default(10),
}).strict();
export type InformationCenterReadInput = z.infer<typeof InformationCenterReadInputSchema>;

const copy = z.object({
  space_id: IdSchema,
  goal_id: IdSchema,
  source_item_id: IdSchema,
  collected_at: z.string(),
  /** The in-app Reader route of a copy the person reads in full, else null. */
  reader_path: z.string().max(512).nullable(),
}).strict();

export const InformationAssistantItemSchema = z.object({
  title: z.string().max(1024).nullable(),
  url: z.string().max(4000).nullable(),
  published_at: z.string().nullable(),
  first_collected_at: z.string(),
  recommended: z.boolean(),
  /** Why it is recommended, as a kind only (the judgment's text is not given). */
  reason: z.enum(["important", "new_publication", "evidenced_change"]).nullable(),
  factors: z.array(z.enum(["important", "new_or_changed", "several_topics", "your_topic"])),
  copies: z.array(copy).min(1),
}).strict();
export type InformationAssistantItem = z.infer<typeof InformationAssistantItemSchema>;

export const InformationAssistantFollowSchema = z.object({
  goal_id: IdSchema,
  space_id: IdSchema,
  /** The topic's own title, as the person reads it on the topic page; null for a Channel topic whose Source names do not release to this model. */
  title: z.string().max(200).nullable(),
  scope: z.enum(["personal", "project"]),
  project_id: IdSchema.nullable(),
  managed_by_you: z.boolean(),
  status: z.string().max(40),
  interval_seconds: z.number().int().nullable(),
  phase: z.string().max(40).nullable(),
  health: z.string().max(40).nullable(),
  last_outcome: z.string().max(40).nullable(),
  next_check_at: z.string().nullable(),
  items_total: z.number().int().nonnegative(),
  important_total: z.number().int().nonnegative(),
  merged: z.boolean(),
  relations: z.array(z.object({
    relation_id: IdSchema, kind: InformationTopicRelationKindSchema, from_goal_id: IdSchema, to_goal_id: IdSchema,
    created_by: z.enum(["person", "agent"]),
  }).strict()),
  /**
   * The topic's Sources the person reads themselves and whose name releases to this model (live, consenting to this
   * destination, recorded as read); copy `source_connection_id` from here for a Source alert rule.
   */
  sources: z.array(z.object({ source_connection_id: IdSchema, name: z.string().max(200) }).strict()).max(50),
  /** Sources of this topic not given here (not read by the person, or not released to this model): not none. */
  sources_withheld: z.number().int().nonnegative(),
}).strict();
export type InformationAssistantFollow = z.infer<typeof InformationAssistantFollowSchema>;

export const InformationCenterReadOutputSchema = z.object({
  ok: z.literal(true),
  show: z.enum(["recommended", "all", "follows"]),
  follows: z.array(InformationAssistantFollowSchema).optional(),
  items: z.array(InformationAssistantItemSchema).optional(),
  /** Some rows exist that this model may not receive here (a Space's model switch, a Source's consent): not empty. */
  withheld: z.boolean(),
  /** Spaces that could not be read now: their results are unknown, not empty. */
  unknown_spaces: z.number().int().nonnegative(),
  more: z.boolean(),
  next_step: z.string().max(1200),
}).strict();
export type InformationCenterReadOutput = z.infer<typeof InformationCenterReadOutputSchema>;

const ASSISTANT_REQUIRED = "information_personal_assistant_required";

export const InformationCenterReadToolOutputSchema = z.object({
  modelResult: z.discriminatedUnion("ok", [
    InformationCenterReadOutputSchema,
    z.object({ ok: z.literal(false), error: z.enum([ASSISTANT_REQUIRED]), message: z.string().max(600) }).strict(),
  ]),
  summary: z.object({ tool_name: z.literal("information.center.read"), ok: z.boolean(), error: z.string().max(64).optional(), rows: z.number().int().min(0).optional() }).strict(),
}).strict();

export const InformationFollowProposeInputSchema = z.object({
  request: z.string().trim().min(3).max(2000)
    .describe("What to follow, or for goal_id how to change it, in the person's own words from this conversation."),
  goal_id: IdSchema.optional()
    .describe("Only to adjust a topic the person manages in this conversation's Space: copy it from information.center.read show follows (managed_by_you true)."),
  interval_hours: z.number().int().min(1).max(168).optional()
    .describe("How often to check, in hours (1-168), only when the person said so. Default daily."),
  use_goal_id: IdSchema.optional()
    .describe("Only when the person chose to use one of their similar topics (named on their own card) and its results instead of a separate new topic: copy its goal_id from information.center.read show follows. Never because the wording looks alike."),
}).strict();
export type InformationFollowProposeInput = z.infer<typeof InformationFollowProposeInputSchema>;

export const INFORMATION_FOLLOW_PROPOSAL = "information_follow";

/**
 * Who plans and collects for the card's topic, chosen when the card is drafted and shown on it: the person's own active
 * Agent with an enabled runtime configuration (never the managed Assistant). Accepting re-checks this exact pair and
 * refuses rather than switching to another one.
 */
export const InformationFollowExecutorSchema = z.object({
  agent_id: IdSchema,
  agent_name: z.string().max(256),
  runtime_profile_id: IdSchema,
  profile_name: z.string().max(128),
  model_name: z.string().max(256).nullable(),
  /** agent: the Agent's own search; api: an API binding. */
  search_path: z.enum(["agent", "api"]),
}).strict();
export type InformationFollowExecutor = z.infer<typeof InformationFollowExecutorSchema>;

/** A similar (not equivalent) personal topic of the person's in the card's Space: a hint, never treated as the same. */
export const InformationFollowSimilarTopicSchema = z.object({ goal_id: IdSchema, title: z.string().max(200).nullable() }).strict();
export type InformationFollowSimilarTopic = z.infer<typeof InformationFollowSimilarTopicSchema>;

/** The owner-only card's payload. `goal_id` is a topic of the card's own Space the person manages. */
export const InformationFollowProposalPayloadSchema = z.object({
  proposal_type: z.literal(INFORMATION_FOLLOW_PROPOSAL),
  action_id: z.literal("information.follow.propose"),
  /** create: a new topic; reuse: keep (or resume) the matching topic instead of a second schedule; adjust: refine one. */
  mode: z.enum(["create", "reuse", "adjust"]),
  request: z.string().trim().min(3).max(2000),
  goal_id: IdSchema.nullable(),
  /** The reused topic's state when the card was drafted: a pause made after it is never undone by accepting. */
  goal_status: z.string().max(40).nullable(),
  interval_seconds: z.number().int().min(3600).max(604800),
  requests_per_run: z.number().int().min(1).max(20),
  items_per_source: z.number().int().min(1).max(100),
  /** Similar topics the person reads in other Spaces; never named on the card or to the Agent. */
  similar_elsewhere: z.number().int().nonnegative(),
  /** The executor bound when drafted. A card drafted before executors were bound has none and is refused on acceptance. */
  executor: InformationFollowExecutorSchema.nullable().optional(),
  /** The reused or adjusted topic's own title (create: null, the request names it). */
  topic_title: z.string().max(200).nullable().optional(),
  /** The reused or adjusted topic's confirmed check interval when drafted, if it is followed. */
  current_interval_seconds: z.number().int().positive().nullable().optional(),
  /**
   * A frequency the person asked for that accepting this card does not apply (the topic keeps its own schedule):
   * shown on the card with the way to change it (`schedule.update`), never silently dropped.
   */
  requested_interval_seconds: z.number().int().min(3600).max(604800).nullable().optional(),
  /**
   * reuse: why the topic is reused. `equivalent`: the same normalized request; `chosen`: the person chose this similar
   * topic and its results instead of a separate one (it keeps looking for what it already describes).
   */
  reuse_basis: z.enum(["equivalent", "chosen"]).nullable().optional(),
  /**
   * create: similar personal topics of the person's in this Space when drafted, the first 20 shown on the owner's card
   * only (never in a model result). Accepting adds a separate topic and leaves them as they are.
   */
  similar_here: z.array(InformationFollowSimilarTopicSchema).max(20).optional(),
  /** create: how many similar topics there were when drafted (the card names at most 20 and counts the rest). */
  similar_here_count: z.number().int().nonnegative().optional(),
  /**
   * create: server-only digest of the whole similar set when drafted (not only the shown 20). Acceptance refuses as
   * outdated when the set is no longer the same; never shown on the card or to the model.
   */
  similar_here_digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /**
   * Server-only keyed digest of the bound executor's runtime configuration (model, provider, runtime, host, workspace,
   * config and policy) when drafted. Acceptance refuses when it differs; never shown on the card or to the model.
   */
  executor_binding: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
}).strict();
export type InformationFollowProposalPayload = z.infer<typeof InformationFollowProposalPayloadSchema>;

/** What the owner's card shows (`information_follow` on their own Proposal read): the payload without its type tags. */
export const InformationFollowCardSchema = InformationFollowProposalPayloadSchema.omit({ proposal_type: true, action_id: true, executor_binding: true, similar_here_digest: true });
export type InformationFollowCard = z.infer<typeof InformationFollowCardSchema>;

/**
 * Whether accepting the card starts a follow with its frequency and limits: a new topic, or a reused one that was
 * neither followed nor paused when drafted. Any other card only keeps the topic as it is (a paused one stays paused)
 * and never starts a follow, even when the topic's state changes before it is accepted.
 */
export function informationFollowCardStarts(card: Pick<InformationFollowCard, "mode" | "goal_status" | "current_interval_seconds">): boolean {
  return card.mode === "create" || (card.mode === "reuse" && card.current_interval_seconds == null && card.goal_status !== "paused");
}

/** What accepting did. `already_following`: an equivalent topic was followed first; nothing new was scheduled. */
export const InformationFollowResultModeSchema = z.enum(["created", "reused", "adjusted", "already_following"]);

export const InformationFollowProposeToolOutputSchema = z.object({
  modelResult: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true), proposal_id: IdSchema, status: z.string(), mode: z.enum(["create", "reuse", "adjust"]),
      next_step: z.string().max(1200),
      /**
       * create: how many similar topics of the person's here the card names (titles only on their own card). To use one,
       * its goal_id comes from information.center.read show follows (`use_goal_id`).
       */
      similar_here_count: z.number().int().positive().optional(),
    }).strict(),
    z.object({
      ok: z.literal(false),
      error: z.enum([ASSISTANT_REQUIRED, "information_follow_not_adjustable", "information_follow_already_following", "information_follow_executor_required", "information_follow_not_reusable", "information_follow_frequency_differs"]),
      message: z.string().max(600),
    }).strict(),
  ]),
  summary: z.object({ tool_name: z.literal("information.follow.propose"), ok: z.boolean(), error: z.string().max(64).optional() }).strict(),
}).strict();

export const InformationTopicRelationManageInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    kind: InformationTopicRelationKindSchema.describe("related: two topics belong together; subtopic: from is part of to; merged_into: read from as part of to (split later by revoking)."),
    from: InformationTopicRefSchema,
    to: InformationTopicRefSchema,
    reason: z.string().trim().min(1).max(500).describe("Why, in a short sentence the person can read in the relation history."),
  }).strict(),
  z.object({
    action: z.literal("revoke"),
    relation_id: IdSchema.describe("Copy it from information.center.read show follows (relations)."),
  }).strict(),
]);
export type InformationTopicRelationManageInput = z.infer<typeof InformationTopicRelationManageInputSchema>;

export const InformationTopicRelationManageToolOutputSchema = z.object({
  modelResult: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      relation: z.object({
        relation_id: IdSchema, kind: InformationTopicRelationKindSchema, status: z.enum(["active", "revoked"]),
        from_goal_id: IdSchema.nullable(), to_goal_id: IdSchema.nullable(),
        created_by: z.enum(["person", "agent"]), revoked_by: z.enum(["person", "agent"]).nullable(),
      }).strict(),
      budget_remaining: z.number().int().nonnegative(),
      next_step: z.string().max(600),
    }).strict(),
    z.object({
      ok: z.literal(false),
      error: z.enum([ASSISTANT_REQUIRED, "information_relation_budget_exhausted", "information_relation_refused"]),
      message: z.string().max(600),
    }).strict(),
  ]),
  summary: z.object({ tool_name: z.literal("information.topic_relation.manage"), ok: z.boolean(), error: z.string().max(64).optional() }).strict(),
}).strict();

/** Agent alert changes (rules and settings together) one person's Assistant may make per rolling day. */
export const INFORMATION_AGENT_ALERT_DAILY_BUDGET = 30;

export const InformationAlertManageInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }).strict(),
  z.object({ action: z.literal("create"), rule: InformationAlertRuleCreateSchema.describe("kind topic needs space_id and goal_id, kind source space_id and source_connection_id (copy them from a follow's sources in information.center.read show follows; a Source not listed there cannot be named here, so send the person to Information → Alerts), kind keyword a keyword (goal_id optional to limit it to one topic), kind important_change optionally one topic. urgent true only when the person says it may break quiet hours.") }).strict(),
  z.object({
    action: z.literal("update"), rule_id: IdSchema.describe("Copy it from action list."),
    status: InformationAlertRuleStatusSchema.optional().describe("paused stops the rule (nothing queued from it is sent); active resumes it."),
    urgent: z.boolean().optional(), keyword: z.string().trim().min(2).max(100).optional(),
  }).strict(),
  z.object({ action: z.literal("cancel"), rule_id: IdSchema.describe("Copy it from action list.") }).strict(),
  z.object({ action: z.literal("settings"), settings: INFORMATION_ALERT_OPERATION_SCHEMAS["information.alert.settings.set"].input.describe("Only the fields the person asked to change. wechat true only when they ask for WeChat reminders; email is not available.") }).strict(),
]);
export type InformationAlertManageInput = z.infer<typeof InformationAlertManageInputSchema>;

export const InformationAlertManageToolOutputSchema = z.object({
  modelResult: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      rules: z.array(InformationAlertRuleSchema),
      settings: InformationAlertSettingsSchema,
      /** Alerts sent or waiting in the last week (counts only; the results themselves are never given to you). */
      recent_alerts: z.object({ sent: z.number().int().nonnegative(), waiting: z.number().int().nonnegative() }).strict(),
      budget_remaining: z.number().int().nonnegative(),
      next_step: z.string().max(600),
    }).strict(),
    z.object({
      ok: z.literal(false),
      error: z.enum([ASSISTANT_REQUIRED, "information_alert_budget_exhausted", "information_alert_refused"]),
      message: z.string().max(600),
    }).strict(),
  ]),
  summary: z.object({ tool_name: z.literal("information.alert.manage"), ok: z.boolean(), error: z.string().max(64).optional() }).strict(),
}).strict();
