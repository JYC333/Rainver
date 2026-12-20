import { z } from "zod";
import { IdSchema } from "./common.js";
import { SourceGoalBudgetSchema, SourceGoalFollowStateSchema } from "./sourceGoals.js";
import { INFORMATION_LIBRARY_OPERATION_SCHEMAS } from "./informationLibrary.js";
import { INFORMATION_ALERT_OPERATION_SCHEMAS } from "./informationAlerts.js";
import { INFORMATION_RECOMMENDATION_OPERATION_SCHEMAS, InformationRecommendationPersonalSchema } from "./informationRecommendation.js";

/**
 * Personal Information Center (`/me/information-center`): one person's view
 * over the Following topics (`source_goals`) and the material they collected,
 * across every Space and Project the person currently reads. It is a
 * person-scoped reader (SECURITY_AND_ACCESS_BOUNDARIES §8b): each Space is read
 * through its own membership and the owning goal/item read gates, nothing is
 * copied between Spaces, and nothing is written to the Knowledge Base.
 */

export const INFORMATION_TOPIC_RELATION_KINDS = ["related", "subtopic", "merged_into"] as const;
export const InformationTopicRelationKindSchema = z.enum(INFORMATION_TOPIC_RELATION_KINDS);
export type InformationTopicRelationKind = z.infer<typeof InformationTopicRelationKindSchema>;

export const InformationTopicRefSchema = z.object({ space_id: IdSchema, goal_id: IdSchema }).strict();
export type InformationTopicRef = z.infer<typeof InformationTopicRefSchema>;

/** One relation as the owner sees it; history keeps revoked rows. An end the owner no longer reads is null, never named. */
export const InformationTopicRelationSchema = z.object({
  id: IdSchema,
  kind: InformationTopicRelationKindSchema,
  from: InformationTopicRefSchema.nullable(),
  to: InformationTopicRefSchema.nullable(),
  status: z.enum(["active", "revoked"]),
  reason: z.string().nullable(),
  created_by: z.enum(["person", "agent"]),
  created_at: z.string(),
  revoked_at: z.string().nullable(),
  revoked_by: z.enum(["person", "agent"]).nullable(),
  /** False when either topic is no longer readable: the row stays in history, but names nothing. */
  readable: z.boolean(),
}).strict();
export type InformationTopicRelation = z.infer<typeof InformationTopicRelationSchema>;

export const INFORMATION_SUPPLY_SELECTIONS = ["important", "all"] as const;
export const InformationSupplyConditionsSchema = z.object({
  /** `important`: only material the topic judged important; `all`: every collected material except owner-excluded ones. */
  selection: z.enum(INFORMATION_SUPPLY_SELECTIONS).default("important"),
  /**
   * The topic's own Sources the owner explicitly lets supply the Project. Each must be theirs, hold no credential
   * and name no other data subject. A grant without this list (made before it existed) supplies nothing.
   */
  source_connection_ids: z.array(IdSchema).max(20).optional(),
}).strict();
export type InformationSupplyConditions = z.infer<typeof InformationSupplyConditionsSchema>;

export const INFORMATION_SUPPLY_STATES = ["supplying", "paused_access", "needs_sources", "stopped"] as const;

export const InformationSupplyGrantSchema = z.object({
  id: IdSchema,
  space_id: IdSchema,
  goal_id: IdSchema,
  target_project_id: IdSchema,
  target_project_name: z.string().nullable(),
  conditions: InformationSupplyConditionsSchema,
  status: z.enum(["active", "revoked"]),
  created_at: z.string(),
  revoked_at: z.string().nullable(),
  /** Items the grant currently supplies under its conditions and current authority. */
  supplied_count: z.number().int().nonnegative(),
  /**
   * `supplying`: authority holds now; `paused_access`: the owner no longer manages the topic or writes the Project;
   * `needs_sources`: an older grant that names no Sources and supplies nothing until made again; `stopped`: revoked.
   */
  state: z.enum(INFORMATION_SUPPLY_STATES),
}).strict();
export type InformationSupplyGrant = z.infer<typeof InformationSupplyGrantSchema>;

/** One followed topic in "My follows". */
export const InformationFollowSchema = z.object({
  goal_id: IdSchema,
  space: z.object({ id: IdSchema, name: z.string(), type: z.string() }).strict(),
  project: z.object({ id: IdSchema, name: z.string() }).strict().nullable(),
  title: z.string().nullable(),
  summary: z.string().nullable(),
  /** Who manages it: the viewer, or another Project member (named). */
  manager: z.object({ kind: z.enum(["you", "other"]), name: z.string().nullable() }).strict(),
  /** Personal (only the owner reads results) or Project (the Project's readers do). */
  scope: z.enum(["personal", "project"]),
  status: z.string(),
  can_manage: z.boolean(),
  /** `name` only when the viewer may read the Source now; `shareable` only on the viewer's own topic (may it supply a Project). */
  sources: z.array(z.object({ source_connection_id: IdSchema, name: z.string().nullable(), shareable: z.boolean(), health: z.string(), error: z.string().nullable() }).strict()),
  interval_seconds: z.number().int().nullable(),
  budget: SourceGoalBudgetSchema,
  usage: z.object({ planning_attempts: z.number().int().nonnegative(), planning_attempt_limit: z.number().int().nonnegative() }).strict(),
  follow_state: SourceGoalFollowStateSchema.nullable(),
  /** Topic organisation: active relations naming this topic. */
  relations: z.array(InformationTopicRelationSchema),
  supplies: z.array(InformationSupplyGrantSchema),
  /** True while an active `merged_into` relation folds this topic into another. */
  merged: z.boolean(),
}).strict();
export type InformationFollow = z.infer<typeof InformationFollowSchema>;

export const InformationFollowListSchema = z.object({
  follows: z.array(InformationFollowSchema),
  /** Spaces whose follows could not be read now: unknown, never empty. */
  unavailable_spaces: z.array(IdSchema),
}).strict();
export type InformationFollowList = z.infer<typeof InformationFollowListSchema>;

export const InformationItemProvenanceSchema = z.object({
  space_id: IdSchema,
  space_name: z.string(),
  source_item_id: IdSchema,
  goal_id: IdSchema,
  goal_title: z.string().nullable(),
  project: z.object({ id: IdSchema, name: z.string() }).strict().nullable(),
  source_connection_id: IdSchema,
  source_name: z.string().nullable(),
  selection_status: z.enum(["unjudged", "important", "not_selected", "judgment_failed"]),
  delivery_kind: z.enum(["baseline", "new_publication", "evidenced_change", "unknown_freshness"]),
  collected_at: z.string(),
  /** Whether the viewer reads this copy in full; a summary copy never carries its selection reason or a Reader link. */
  full_access: z.boolean(),
  /** The Reader route of this copy in its own Space, only when the viewer reads it in full. */
  reader_path: z.string().nullable(),
}).strict();

/** One material, merged across topics and Spaces by its canonical address. */
export const InformationItemSchema = z.object({
  key: z.string(),
  title: z.string().nullable(),
  url: z.string().nullable(),
  published_at: z.string().nullable(),
  first_collected_at: z.string(),
  recommended: z.boolean(),
  /** Why it is recommended, from the topic's own judgment; null when not recommended. */
  reason: z.object({ kind: z.enum(["important", "new_publication", "evidenced_change"]), topic: z.string().nullable(), text: z.string().nullable() }).strict().nullable(),
  /** Whether every copy's Source allows sending it to an external model. */
  external_model_allowed: z.boolean(),
  /** The Reader route of a copy the viewer reads in full (preferring their own topics), or null: no Read button. */
  read_path: z.string().nullable(),
  /** Why the item sits where it does in this person's ordering. */
  ranking: z.object({
    /** The stable score, plus `personal.adjustment` in Recommended (so it can be negative). */
    score: z.number().int(),
    factors: z.array(z.enum(["important", "new_or_changed", "several_topics", "your_topic"])),
    /** The person's own preferences applied to this result (Recommended only; absent elsewhere). */
    personal: InformationRecommendationPersonalSchema.optional(),
  }).strict(),
  provenance: z.array(InformationItemProvenanceSchema).min(1),
}).strict();
export type InformationItem = z.infer<typeof InformationItemSchema>;

export const InformationItemsQuerySchema = z.object({
  view: z.enum(["recommended", "all"]).default("recommended"),
  space_id: IdSchema.optional(),
  project_id: IdSchema.optional(),
  goal_id: IdSchema.optional(),
  source_connection_id: IdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  /** `next_cursor` of the previous page; the order is stable across pages (a key in it is bounded, see `key`). */
  cursor: z.string().min(1).max(2000).optional(),
  /**
   * One merged result by its `key` (an in-place detail opened from its address), read through the same gates as the
   * list, so it never depends on which page of the list happens to be loaded.
   */
  key: z.string().min(1).max(4000).optional(),
}).strict().refine(q => !q.project_id || q.space_id, { message: "project_id requires space_id", path: ["project_id"] });
export type InformationItemsQuery = z.infer<typeof InformationItemsQuerySchema>;

/**
 * Scope of a follows read. `space_id` + `project_id` returns only that Project's follows, applied on the server after
 * the person's own Project read (`information_scope_unavailable` otherwise; `project_id` without `space_id` is 422), so
 * a Project view never receives the person's other follows to be filtered in the browser.
 */
export const InformationFollowsQuerySchema = z.object({
  space_id: IdSchema.optional(),
  project_id: IdSchema.optional(),
}).strict().refine(q => !q.project_id || q.space_id, { message: "project_id requires space_id", path: ["project_id"] });
export type InformationFollowsQuery = z.infer<typeof InformationFollowsQuerySchema>;

export const InformationItemListSchema = z.object({
  items: z.array(InformationItemSchema),
  unavailable_spaces: z.array(IdSchema),
  /** True while another page exists; follow `next_cursor`. */
  truncated: z.boolean(),
  next_cursor: z.string().nullable(),
}).strict();
export type InformationItemList = z.infer<typeof InformationItemListSchema>;

export const InformationSimilarQuerySchema = z.object({ q: z.string().trim().min(2).max(2000) }).strict();
export const InformationSimilarListSchema = z.object({
  matches: z.array(z.object({
    goal_id: IdSchema, space_id: IdSchema, title: z.string().nullable(), score: z.number().min(0).max(1),
    status: z.string(), scope: z.enum(["personal", "project"]), project_id: IdSchema.nullable(), can_manage: z.boolean(),
  }).strict()),
}).strict();
export type InformationSimilarList = z.infer<typeof InformationSimilarListSchema>;

/** Project-side read of what members' authorized supplies currently provide. Pointer metadata only. */
export const InformationProjectSupplyListSchema = z.object({
  items: z.array(z.object({
    source_item_id: IdSchema, title: z.string().nullable(), url: z.string().nullable(), published_at: z.string().nullable(),
    collected_at: z.string(), supplied_by: z.string().nullable(), supplied_by_all: z.array(z.string()), grant_id: IdSchema, grant_ids: z.array(IdSchema),
  }).strict()),
  truncated: z.boolean(),
  /** Active supplies into this Project: who gives them, their rule and state; never the topic or its Sources. */
  supplies: z.array(z.object({
    grant_id: IdSchema, supplied_by: z.string().nullable(), selection: z.enum(INFORMATION_SUPPLY_SELECTIONS),
    state: z.enum(INFORMATION_SUPPLY_STATES), supplied_count: z.number().int().nonnegative(),
  }).strict()),
}).strict();
export type InformationProjectSupplyList = z.infer<typeof InformationProjectSupplyListSchema>;

const RelationReceipt = z.object({ relation: InformationTopicRelationSchema }).strict();
const SupplyReceipt = z.object({ grant: InformationSupplyGrantSchema }).strict();

export const INFORMATION_CENTER_OPERATION_SCHEMAS = {
  "information.topic_relation.create": {
    input: z.object({
      kind: InformationTopicRelationKindSchema, from: InformationTopicRefSchema, to: InformationTopicRefSchema,
      reason: z.string().trim().min(1).max(400).optional(),
    }).strict(),
    output: RelationReceipt,
  },
  "information.topic_relation.revoke": {
    input: z.object({ relation_id: IdSchema }).strict(),
    output: RelationReceipt,
  },
  "information.supply.create": {
    input: z.object({
      goal_space_id: IdSchema, goal_id: IdSchema, target_project_id: IdSchema,
      conditions: z.object({
        selection: z.enum(INFORMATION_SUPPLY_SELECTIONS).default("important"),
        source_connection_ids: z.array(IdSchema).min(1).max(20),
      }).strict(),
    }).strict(),
    output: SupplyReceipt,
  },
  "information.supply.revoke": {
    input: z.object({ grant_id: IdSchema }).strict(),
    output: SupplyReceipt,
  },
  ...INFORMATION_LIBRARY_OPERATION_SCHEMAS,
  ...INFORMATION_RECOMMENDATION_OPERATION_SCHEMAS,
  ...INFORMATION_ALERT_OPERATION_SCHEMAS,
} as const;
export type InformationCenterOperationId = keyof typeof INFORMATION_CENTER_OPERATION_SCHEMAS;
