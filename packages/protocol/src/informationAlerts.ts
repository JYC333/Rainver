import { z } from "zod";
import { IdSchema } from "./common.js";

/**
 * Information Center alerts: the person's own explicit alert conditions and the Agent's proactive urgency alerts.
 *
 * - A **rule** is the person's explicit condition: a followed topic, a Source, a keyword (in a result's title or
 *   summary, across everything they follow or one topic), or an important change (a cited release or update, across
 *   everything or one topic). A matching new result of a collection alerts them; explicit rules come first.
 * - **Proactive** alerts: without a matching rule, a result the collection judged urgent (the collecting Agent's
 *   urgency signal, a stated deadline within a week, or a cited change to an important result) alerts only when its
 *   priority is high; everything else stays in Recommended.
 *
 * Recommendation preferences (lowering, "Not interested", reset) never change alerts, and a backfill or a topic's
 * first-collection baseline never alerts. A result alerts each person at most once (an important change once per
 * change). Before sending, the person, the result, its topic and Source, the Project, and the rule are all checked
 * again; a lost permission, a stopped follow or a paused rule withdraws it. Delivery is in-app by default; WeChat is
 * only for a person who turned it on, and carries no title, address or text.
 */

export const INFORMATION_ALERT_RULE_KINDS = ["topic", "source", "keyword", "important_change"] as const;
export const InformationAlertRuleKindSchema = z.enum(INFORMATION_ALERT_RULE_KINDS);
export type InformationAlertRuleKind = z.infer<typeof InformationAlertRuleKindSchema>;
export const InformationAlertRuleStatusSchema = z.enum(["active", "paused"]);
export const InformationAlertPrioritySchema = z.enum(["high", "normal"]);
/** Why an alert was raised: the rule's kind, or the proactive judgment. */
export const InformationAlertReasonSchema = z.enum(["topic", "source", "keyword", "important_change", "agent_urgent", "deadline", "changed_important"]);
export const InformationAlertDeliveryStatusSchema = z.enum(["queued", "held", "sent", "withdrawn"]);

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM");
const KeywordSchema = z.string().trim().min(2).max(100);

export const InformationAlertRuleSchema = z.object({
  id: IdSchema,
  kind: InformationAlertRuleKindSchema,
  status: InformationAlertRuleStatusSchema,
  /** A high-priority rule may also alert during quiet hours, when the person allows urgent alerts there. */
  urgent: z.boolean(),
  /** The topic (topic rules; optional scope of keyword and important-change rules). */
  goal_id: IdSchema.nullable(),
  source_connection_id: IdSchema.nullable(),
  space_id: IdSchema.nullable(),
  keyword: z.string().nullable(),
  /** The topic's or Source's name while the person still reads it; null once they do not (the rule then never fires). */
  target_name: z.string().nullable(),
  available: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict();
export type InformationAlertRule = z.infer<typeof InformationAlertRuleSchema>;

export const InformationAlertSettingsSchema = z.object({
  /** Proactive (Agent-judged) alerts; explicit rules are unaffected. */
  proactive: z.boolean(),
  quiet_hours: z.object({ enabled: z.boolean(), start: HHMM, end: HHMM, time_zone: z.string().min(1).max(64) }).strict(),
  /** High-priority alerts (urgent rules and proactive high priority) still arrive during quiet hours. */
  urgent_during_quiet: z.boolean(),
  channels: z.object({
    in_app: z.literal(true),
    /** The person turned WeChat on for alerts (it then carries only a content-free reminder). */
    wechat: z.boolean(),
    wechat_connected: z.boolean(),
    /** No mail transport exists on this instance: email is never offered and never sent. */
    email_available: z.literal(false),
  }).strict(),
}).strict();
export type InformationAlertSettings = z.infer<typeof InformationAlertSettingsSchema>;

export const InformationAlertSchema = z.object({
  id: IdSchema,
  basis: z.enum(["rule", "proactive"]),
  rule_id: IdSchema.nullable(),
  reason: InformationAlertReasonSchema,
  priority: InformationAlertPrioritySchema,
  status: InformationAlertDeliveryStatusSchema,
  /** The result key (as `items`), its title and a copy to open: only while the person still reads it. */
  key: z.string(),
  title: z.string().nullable(),
  space_id: IdSchema,
  goal_id: IdSchema,
  created_at: z.string(),
  due_at: z.string().nullable(),
  sent_at: z.string().nullable(),
}).strict();
export type InformationAlert = z.infer<typeof InformationAlertSchema>;

/** `GET /me/information-center/alerts`: the person's own settings, rules and recent alerts, re-checked now. */
export const InformationAlertOverviewSchema = z.object({
  settings: InformationAlertSettingsSchema,
  rules: z.array(InformationAlertRuleSchema),
  alerts: z.array(InformationAlertSchema),
  /** Recent alerts on results the person no longer reads: only counted, never named. */
  hidden_alerts: z.number().int().nonnegative(),
}).strict();
export type InformationAlertOverview = z.infer<typeof InformationAlertOverviewSchema>;

/** A rule's target. Topic rules name a topic; Source rules a Source; keyword rules a keyword (topic optional). */
export const InformationAlertRuleCreateSchema = z.object({
  kind: InformationAlertRuleKindSchema,
  space_id: IdSchema.optional(),
  goal_id: IdSchema.optional(),
  source_connection_id: IdSchema.optional(),
  keyword: KeywordSchema.optional(),
  urgent: z.boolean().default(false),
}).strict().superRefine((v, ctx) => {
  const need = (ok: boolean, path: string, message: string) => { if (!ok) ctx.addIssue({ code: "custom", path: [path], message }); };
  need(!(v.goal_id || v.source_connection_id) || !!v.space_id, "space_id", "A topic or Source is named with its Space");
  if (v.kind === "topic") need(!!v.goal_id && !v.source_connection_id && !v.keyword, "goal_id", "A topic rule names one topic");
  if (v.kind === "source") need(!!v.source_connection_id && !v.goal_id && !v.keyword, "source_connection_id", "A Source rule names one Source");
  if (v.kind === "keyword") need(!!v.keyword && !v.source_connection_id, "keyword", "A keyword rule names a keyword (and optionally one topic)");
  if (v.kind === "important_change") need(!v.keyword && !v.source_connection_id, "kind", "An important-change rule may name only a topic");
});

export const INFORMATION_ALERT_OPERATION_SCHEMAS = {
  "information.alert.rule.create": {
    input: InformationAlertRuleCreateSchema,
    output: z.object({ rule: InformationAlertRuleSchema }).strict(),
  },
  "information.alert.rule.update": {
    /** Pause or resume, mark urgent, or change a keyword rule's keyword. */
    input: z.object({
      rule_id: IdSchema, status: InformationAlertRuleStatusSchema.optional(), urgent: z.boolean().optional(), keyword: KeywordSchema.optional(),
    }).strict().refine(v => v.status !== undefined || v.urgent !== undefined || v.keyword !== undefined, { message: "Nothing to change" }),
    output: z.object({ rule: InformationAlertRuleSchema }).strict(),
  },
  "information.alert.rule.cancel": {
    input: z.object({ rule_id: IdSchema }).strict(),
    output: z.object({ rule_id: IdSchema, cancelled: z.literal(true) }).strict(),
  },
  "information.alert.settings.set": {
    input: z.object({
      proactive: z.boolean().optional(),
      quiet_hours: z.object({ enabled: z.boolean(), start: HHMM, end: HHMM, time_zone: z.string().min(1).max(64) }).strict().optional(),
      urgent_during_quiet: z.boolean().optional(),
      wechat: z.boolean().optional(),
    }).strict(),
    output: z.object({ settings: InformationAlertSettingsSchema }).strict(),
  },
} as const;
