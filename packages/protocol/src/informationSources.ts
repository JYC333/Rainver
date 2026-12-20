import { z } from "zod";
import { IdSchema } from "./common.js";

/**
 * "All Sources" in the personal Information Center (`GET /me/information-center/sources`):
 * every Source connection the person reads in each Space they are an active member of,
 * used by a follow or not, active, paused or failing. Person-scoped like the rest of the
 * Information Center: each Space is read through the Source's own read gate (no Space
 * oversight), and another person's account, credential or private follow is never named.
 *
 * A follow's own choice of its Sources (`source_goal_source_changes`) is changed through the
 * Goal commands `source.goal.source_preference.set` / `.undo`; see sourceGoalOperations.ts.
 */

export const SOURCE_GOAL_SOURCE_PREFERENCES = ["pinned", "excluded", "none"] as const;
export const SourceGoalSourcePreferenceSchema = z.enum(SOURCE_GOAL_SOURCE_PREFERENCES);
export type SourceGoalSourcePreference = z.infer<typeof SourceGoalSourcePreferenceSchema>;

/** Why a Source needs attention, and who can resolve it. */
export const INFORMATION_SOURCE_PROBLEMS = ["archived", "paused", "repair", "access", "failing", "needs_confirmation"] as const;

export const InformationSourceFollowSchema = z.object({
  goal_id: IdSchema,
  title: z.string().nullable(),
  /** The follow's own Project (null: personal). Its topic link is built from this, never from the Source's Project. */
  project_id: IdSchema.nullable(),
  /** `channel`: a Source monitor's own topic (no plan binding; its state comes from the Channel's scans and rule). */
  collector: z.enum(["plan", "channel"]),
  status: z.string(),
  can_manage: z.boolean(),
  /** The follow's binding of this Source: null while the Source is only chosen (pinned) but not in the active plan. */
  binding_status: z.string().nullable(),
  health: z.string().nullable(),
  error: z.string().nullable(),
  preference: SourceGoalSourcePreferenceSchema,
  /** Who made the current choice: a person (outranks an Agent) or an Agent within its scope. */
  preference_by: z.enum(["person", "agent"]).nullable(),
  /** Latest change id for this follow and Source; a new choice must name it (`expected_change_id`). */
  latest_change_id: IdSchema.nullable(),
}).strict();
export type InformationSourceFollow = z.infer<typeof InformationSourceFollowSchema>;

export const InformationSourceChangeSchema = z.object({
  id: IdSchema,
  goal_id: IdSchema,
  preference: SourceGoalSourcePreferenceSchema,
  previous_preference: SourceGoalSourcePreferenceSchema,
  actor: z.enum(["you", "agent", "other"]),
  reason: z.string(),
  created_at: z.string(),
  undone: z.boolean(),
  undo_of_change_id: IdSchema.nullable(),
  /** Only the latest, not yet undone change of a follow the viewer manages can be undone. */
  can_undo: z.boolean(),
}).strict();
export type InformationSourceChange = z.infer<typeof InformationSourceChangeSchema>;

export const InformationSourceSchema = z.object({
  source_connection_id: IdSchema,
  name: z.string(),
  provider: z.string().nullable(),
  space: z.object({ id: IdSchema, name: z.string(), type: z.string() }).strict(),
  project: z.object({ id: IdSchema, name: z.string() }).strict().nullable(),
  scope: z.enum(["personal", "project"]),
  owner: z.object({ kind: z.enum(["you", "other"]), name: z.string().nullable() }).strict(),
  status: z.string(),
  repair_status: z.string(),
  access_level: z.enum(["full", "summary"]),
  /** Account use is told only to the Source's owner: `connected` (uses a stored credential) or `none`; null for others. */
  account: z.enum(["connected", "none"]).nullable(),
  used: z.boolean(),
  state: z.enum(["collecting", "healthy", "unused", "paused", "failing", "attention", "archived"]),
  problem: z.object({
    kind: z.enum(INFORMATION_SOURCE_PROBLEMS),
    code: z.string().nullable(),
    resolvable_by: z.enum(["you", "source_owner", "topic_owner"]),
    /** In-app path where it is resolved (Source settings, the topic, or account access); null when the viewer cannot act. */
    repair_path: z.string().nullable(),
  }).strict().nullable(),
  stats: z.object({
    items: z.number().int().nonnegative(),
    channels: z.number().int().nonnegative(),
    last_collected_at: z.string().nullable(),
    last_success_at: z.string().nullable(),
    failures: z.number().int().nonnegative(),
    next_check_at: z.string().nullable(),
  }).strict(),
  follows: z.array(InformationSourceFollowSchema),
  changes: z.array(InformationSourceChangeSchema),
  /** Other listed Sources reading the same address or query (reuse one instead of adding another). */
  duplicates: z.array(IdSchema),
  /** Source settings (advanced options, account) — only for its owner or a Space owner/admin who also reads it. */
  manage_path: z.string().nullable(),
}).strict();
export type InformationSource = z.infer<typeof InformationSourceSchema>;

export const InformationSourceListSchema = z.object({
  sources: z.array(InformationSourceSchema),
  counts: z.object({
    total: z.number().int().nonnegative(),
    used: z.number().int().nonnegative(),
    unused: z.number().int().nonnegative(),
    paused: z.number().int().nonnegative(),
    attention: z.number().int().nonnegative(),
  }).strict(),
  /** More Sources exist past this page (`next_cursor` reads them). `counts` describe this page only. */
  truncated: z.boolean(),
  /** Opaque keyset cursor of the next page in the same scope; null on the last page. */
  next_cursor: z.string().nullable(),
  unavailable_spaces: z.array(IdSchema),
}).strict();
export type InformationSourceList = z.infer<typeof InformationSourceListSchema>;
export const INFORMATION_SOURCE_LIMIT = 500;

/**
 * Scope and paging of the All Sources read, applied on the server before paging: `project_id` (with its `space_id`)
 * lists only that Project's Sources and needs the person's own read of the Project; `source_connection_id` reads one
 * Source (a detail). `cursor` is the previous page's `next_cursor` in the same scope; `limit` ≤ 500.
 */
export const InformationSourceQuerySchema = z.object({
  space_id: IdSchema.optional(),
  project_id: IdSchema.optional(),
  source_connection_id: IdSchema.optional(),
  cursor: z.string().max(2000).optional(),
  limit: z.coerce.number().int().min(1).max(INFORMATION_SOURCE_LIMIT).optional(),
}).strict().refine(q => !q.project_id || !!q.space_id, { message: "project_id needs its space_id", path: ["space_id"] });
export type InformationSourceQuery = z.infer<typeof InformationSourceQuerySchema>;

/** Person command input: one follow's choice of one Source, guarded by the change the page showed. */
export const SourceGoalSourcePreferenceSetSchema = z.object({
  source_connection_id: IdSchema,
  preference: SourceGoalSourcePreferenceSchema,
  reason: z.string().trim().min(1).max(500).optional(),
  expected_change_id: IdSchema.nullable(),
}).strict();
export const SourceGoalSourceChangeReceiptSchema = z.object({
  id: IdSchema,
  space_id: IdSchema,
  change_id: IdSchema.nullable(),
  preference: SourceGoalSourcePreferenceSchema,
  previous_preference: SourceGoalSourcePreferenceSchema,
  status: z.enum(["applied", "unchanged", "undone"]),
}).strict();

/** Agent action input (bound goal Run): exclude or restore a public Source of this follow, always with a reason. */
export const SourceGoalSourceAdjustSchema = z.object({
  goal_id: z.string().min(1),
  source_connection_id: z.string().min(1),
  action: z.enum(["exclude", "restore"]),
  reason: z.string().trim().min(1).max(500),
}).strict();
