import { z } from "zod";
import { IdSchema } from "./common.js";

/**
 * Personal recommendation preferences (Information Center Recommended view).
 *
 * One person's own feedback reorders only their Recommended list: reading and starring a result count for its topics
 * and Sources, "More like this" and "Not interested" are explicit, and a result shown on several days but never opened
 * counts as ignored only when the page recorded that it was really shown. Preferences live in their own owner-only
 * tables (never general memory); they never filter collection, storage, search, All results or reminders, and only
 * topics, Sources and results the person reads now are applied or named. Resetting clears every feedback, setting and
 * shown record and ignores reading before the reset, so earlier activity cannot rebuild the old preference.
 */

export const INFORMATION_RECOMMENDATION_SIGNALS = ["not_interested", "more_like_this"] as const;
export const InformationRecommendationSignalSchema = z.enum(INFORMATION_RECOMMENDATION_SIGNALS);
/** A person's explicit setting for a topic or Source; `learned` (no row) follows their feedback. */
export const INFORMATION_RECOMMENDATION_SETTINGS = ["more", "less", "neutral", "learned"] as const;
export const InformationRecommendationSettingSchema = z.enum(INFORMATION_RECOMMENDATION_SETTINGS);
export type InformationRecommendationSetting = z.infer<typeof InformationRecommendationSettingSchema>;

/** A result key as listed by `items` (bounded, see `keys.ts`). */
const ResultKeySchema = z.string().min(1).max(1100);

/** Why the person's own preferences moved a result (Recommended only). */
export const InformationRecommendationReasonSchema = z.object({
  target: z.enum(["topic", "source", "result"]),
  /** The topic goal id or Source connection id; null for the result itself. */
  id: IdSchema.nullable(),
  name: z.string().nullable(),
  /** `setting`: the person's explicit choice; `learned`: from their feedback; the rest are this result's own signals. */
  basis: z.enum(["setting", "learned", "not_interested", "more_like_this", "ignored"]),
  weight: z.number().int(),
}).strict();
export type InformationRecommendationReason = z.infer<typeof InformationRecommendationReasonSchema>;

export const InformationRecommendationPersonalSchema = z.object({
  /** Added to the stable score; 0 outside Recommended. */
  adjustment: z.number().int(),
  reasons: z.array(InformationRecommendationReasonSchema),
  /** The person's own explicit signal on this result, if any. */
  feedback: InformationRecommendationSignalSchema.nullable(),
}).strict();
export type InformationRecommendationPersonal = z.infer<typeof InformationRecommendationPersonalSchema>;

const EvidenceSchema = z.object({
  read: z.number().int().nonnegative(),
  starred: z.number().int().nonnegative(),
  more_like_this: z.number().int().nonnegative(),
  not_interested: z.number().int().nonnegative(),
  ignored: z.number().int().nonnegative(),
}).strict();
export type InformationRecommendationEvidence = z.infer<typeof EvidenceSchema>;

const PreferenceBase = {
  space_id: IdSchema,
  space_name: z.string(),
  /** `learned` when no explicit setting exists. */
  setting: InformationRecommendationSettingSchema,
  learned_weight: z.number().int(),
  effective_weight: z.number().int(),
  evidence: EvidenceSchema,
};

/**
 * Query of the preferences read. With `space_id` + `project_id` (the Project's Information tab) only that Project's
 * topics, their Sources and results marked through them are listed; the preferences themselves stay person-wide.
 */
export const InformationRecommendationPreferencesQuerySchema = z.object({
  space_id: IdSchema.optional(),
  project_id: IdSchema.optional(),
}).strict().refine(q => !q.project_id || q.space_id, { message: "project_id needs space_id", path: ["space_id"] });

/** `GET /me/information-center/recommendations/preferences`: the person's own, re-checked against what they read now. */
export const InformationRecommendationPreferencesSchema = z.object({
  /** The Project the list was narrowed to, else null (everything the person reads). A reset is always person-wide. */
  scope: z.object({ space_id: IdSchema, project_id: IdSchema }).nullable(),
  reset_at: z.string().nullable(),
  topics: z.array(z.object({
    ...PreferenceBase, goal_id: IdSchema, title: z.string().nullable(), project: z.object({ id: IdSchema, name: z.string() }).nullable(),
  }).strict()),
  sources: z.array(z.object({ ...PreferenceBase, source_connection_id: IdSchema, name: z.string().nullable() }).strict()),
  /** Results the person marked; only those still readable (in a Project scope: through that Project's topics) are
   * named, others are only counted in `hidden_feedback`. */
  feedback: z.array(z.object({ key: z.string(), title: z.string().nullable(), signal: InformationRecommendationSignalSchema, created_at: z.string() }).strict()),
  hidden_feedback: z.number().int().nonnegative(),
}).strict();
export type InformationRecommendationPreferences = z.infer<typeof InformationRecommendationPreferencesSchema>;

export const INFORMATION_RECOMMENDATION_OPERATION_SCHEMAS = {
  "information.recommendation.feedback": {
    /** `signal: null` clears the person's feedback on that result. The result must be one they read now. */
    input: z.object({ key: ResultKeySchema, signal: InformationRecommendationSignalSchema.nullable() }).strict(),
    output: z.object({ key: z.string(), signal: InformationRecommendationSignalSchema.nullable() }).strict(),
  },
  "information.recommendation.shown": {
    /** Results the Recommended page actually showed on screen; unreadable or non-recommended keys are skipped. */
    input: z.object({ keys: z.array(ResultKeySchema).min(1).max(50) }).strict(),
    output: z.object({ recorded: z.number().int().nonnegative() }).strict(),
  },
  "information.recommendation.preference.set": {
    input: z.object({
      target: z.enum(["topic", "source"]), space_id: IdSchema, id: IdSchema, setting: InformationRecommendationSettingSchema,
    }).strict(),
    output: z.object({ target: z.enum(["topic", "source"]), id: IdSchema, setting: InformationRecommendationSettingSchema }).strict(),
  },
  "information.recommendation.reset": {
    input: z.object({ confirm: z.literal(true) }).strict(),
    output: z.object({ reset_at: z.string() }).strict(),
  },
} as const;
