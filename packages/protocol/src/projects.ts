import { z } from "zod";
import { IdSchema, ISODateTimeSchema, SecretResponseGuards } from "./common.js";

// ---------------------------------------------------------------------------
// Project public summary contracts
//
// The Project Public Summary is the deliberately sanitized, space-public
// discovery layer for a project (see PROJECTS.md / SECURITY_AND_ACCESS_BOUNDARIES.md).
// It is intentionally separate from concrete project memory: it carries only
// high-level redacted fields and pointer-only source refs. These contracts are
// the wire shape for the `/api/v1/projects/.../public-summary*` routes.
// ---------------------------------------------------------------------------

/** Pointer-only provenance ref. Must never embed raw source content. */
export const ProjectPublicSummarySourceRefSchema = z
  .object({
    source_type: z.string().min(1),
    source_id: z.string().min(1),
    label: z.string().optional(),
    trust_level: z.string().optional(),
  })
  .passthrough();

const ProjectPublicSummaryContentShape = {
  project_id: IdSchema,
  project_name: z.string(),
  summary_text: z.string(),
  topics: z.array(z.string()).default([]),
  highlights: z.array(z.string()).default([]),
  source_refs: z.array(z.record(z.unknown())).default([]),
  redaction_version: z.string(),
} as const;

/**
 * The approved, space-public snapshot: what `GET /projects/{id}/public-summary`,
 * the public list, search and the assistant serve. It carries who approved
 * which draft version and when; a later draft edit never changes it.
 */
export const ProjectPublicSummarySchema = z
  .object({
    id: IdSchema,
    space_id: IdSchema,
    ...ProjectPublicSummaryContentShape,
    source_draft_version: z.number().int().positive(),
    published_by_user_id: IdSchema.nullable(),
    published_at: ISODateTimeSchema,
    /** Set when the reader does not read the publication's whole Source lineage: text, topics, highlights and citations are empty. */
    content_withheld: z.literal(true).optional(),
    ...SecretResponseGuards,
  })
  .passthrough();
export type ProjectPublicSummary = z.infer<typeof ProjectPublicSummarySchema>;

/** The working draft Project writers edit. Never served to readers of other Projects. */
export const ProjectPublicSummaryDraftSchema = z
  .object({
    id: IdSchema,
    space_id: IdSchema,
    ...ProjectPublicSummaryContentShape,
    draft_version: z.number().int().positive(),
    updated_by_user_id: IdSchema.nullable(),
    generated_by_run_id: IdSchema.nullable(),
    created_at: ISODateTimeSchema,
    updated_at: ISODateTimeSchema,
    ...SecretResponseGuards,
  })
  .passthrough();
export type ProjectPublicSummaryDraft = z.infer<typeof ProjectPublicSummaryDraftSchema>;

/**
 * `GET /projects/{id}/public-summary/editor` — both sides at once, for the
 * Project writers who edit the draft. `can_publish` is the caller's
 * owner-level authority over this Project, so the client offers publish and
 * revoke only where the server will accept them.
 */
export const ProjectPublicSummaryEditorStateSchema = z
  .object({
    project_id: IdSchema,
    draft: ProjectPublicSummaryDraftSchema.nullable(),
    published: ProjectPublicSummarySchema.nullable(),
    can_publish: z.boolean(),
    ...SecretResponseGuards,
  })
  .passthrough();
export type ProjectPublicSummaryEditorState = z.infer<typeof ProjectPublicSummaryEditorStateSchema>;

export const ProjectPublicSummaryListResponseSchema = z
  .object({
    items: z.array(ProjectPublicSummarySchema).default([]),
    total: z.number().int().nonnegative(),
    limit: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    ...SecretResponseGuards,
  })
  .passthrough();

/**
 * PUT body: saves the draft (project writer authority) and bumps its
 * `draft_version`. Publishing is a separate owner-level action
 * (`POST .../public-summary/publish`); there is no status field here to flip.
 * Older `*_json` aliases are accepted and pass through.
 */
export const ProjectPublicSummaryUpsertRequestSchema = z
  .object({
    summary_text: z.string().trim().min(1).max(4000),
    topics: z.array(z.string()).optional(),
    highlights: z.array(z.string()).optional(),
    source_refs: z.array(ProjectPublicSummarySourceRefSchema).optional(),
    redaction_version: z.string().optional(),
    generated_by_run_id: IdSchema.optional(),
  })
  .passthrough();
export type ProjectPublicSummaryUpsertRequest = z.infer<
  typeof ProjectPublicSummaryUpsertRequestSchema
>;

/**
 * POST .../public-summary/publish body. The approver names the draft version
 * they reviewed; a draft saved in between is refused (409) rather than
 * published under the earlier approval.
 */
export const ProjectPublicSummaryPublishRequestSchema = z
  .object({
    draft_version: z.number().int().positive(),
  })
  .strict();
export type ProjectPublicSummaryPublishRequest = z.infer<
  typeof ProjectPublicSummaryPublishRequestSchema
>;

/** POST .../public-summary/draft body. All fields optional. */
export const ProjectPublicSummaryDraftRequestSchema = z
  .object({
    model_provider_id: IdSchema.optional(),
    provider_id: IdSchema.optional(),
    model: z.string().optional(),
    max_tokens: z.number().int().positive().max(8000).optional(),
    generated_by_run_id: IdSchema.optional(),
  })
  .passthrough();
export type ProjectPublicSummaryDraftRequest = z.infer<
  typeof ProjectPublicSummaryDraftRequestSchema
>;

// ---------------------------------------------------------------------------
// Project Kernel contracts: Project Brief, Primary Mode, Attention, and
// Overview. See `.agent/architecture/PROJECTS.md` and ADR 0011.
// ---------------------------------------------------------------------------

export const ProjectBriefVersionSchema = z
  .object({
    id: IdSchema,
    space_id: IdSchema,
    project_id: IdSchema,
    version: z.string(),
    goal: z.string().nullable(),
    scope_included: z.string().nullable(),
    scope_excluded: z.string().nullable(),
    success_definition: z.string().nullable(),
    constraints: z.string().nullable(),
    assumptions: z.string().nullable(),
    project_status: z.string().trim().min(1),
    current_focus: z.string().nullable(),
    confirmed_decisions: z.array(z.string()),
    workspace_identity: z.record(z.unknown()),
    workspace_boundary: z.record(z.unknown()),
    source_refs: z.array(z.record(z.unknown())),
    /**
     * Present (true) when the reader does not read this version's whole
     * Source lineage: every field it restates is withheld (null or empty).
     */
    content_withheld: z.literal(true).optional(),
    status: z.enum(["draft", "in_review", "published", "archived"]),
    expected_active_brief_version_id: IdSchema.optional(),
    reviewed_by_user_id: IdSchema.nullable(),
    reviewed_at: ISODateTimeSchema.nullable(),
    published_by_user_id: IdSchema.nullable(),
    published_at: ISODateTimeSchema.nullable(),
    created_by_user_id: IdSchema.nullable(),
    created_at: ISODateTimeSchema,
  })
  .strict();
export type ProjectBriefVersion = z.infer<typeof ProjectBriefVersionSchema>;

export const ProjectSummaryCitationVersionSchema = z.object({
  project_id: IdSchema.regex(/^[^\s:]+$/).max(36),
  publication_id: IdSchema.regex(/^[^\s:]+$/).max(36),
  source_draft_version: z.number().int().positive().safe(),
}).strict();
export const ProjectSummaryCitationVersionsSchema = z.array(ProjectSummaryCitationVersionSchema).refine(
  versions => new Set(versions.map(version => version.project_id)).size === versions.length,
  "Use one summary version per Project",
);

export const ProjectBriefVersionWriteRequestSchema = ProjectBriefVersionSchema.pick({
  goal: true,
  scope_included: true,
  scope_excluded: true,
  success_definition: true,
  constraints: true,
  assumptions: true,
  confirmed_decisions: true,
  workspace_identity: true,
  workspace_boundary: true,
  source_refs: true,
}).partial().extend({
  /** Copy the server-recorded bindings for retained citations from this Brief in the same Project. */
  base_brief_version_id: IdSchema.optional(),
  /** Keep this active Brief as the base through draft creation and publication. */
  expected_active_brief_version_id: IdSchema.optional(),
  /** The exact published versions the author selected for new summary citations. */
  summary_citation_expectations: ProjectSummaryCitationVersionsSchema.optional(),
}).strict();
export type ProjectBriefVersionWriteRequest = z.infer<typeof ProjectBriefVersionWriteRequestSchema>;

export const ProjectInstructionVersionSchema = z.object({
  id: IdSchema,
  space_id: IdSchema,
  project_id: IdSchema,
  version: z.string(),
  title: z.string(),
  instruction_text: z.string(),
  status: z.enum(["draft", "in_review", "published", "archived"]),
  reviewed_by_user_id: IdSchema.nullable(),
  reviewed_at: ISODateTimeSchema.nullable(),
  published_by_user_id: IdSchema.nullable(),
  published_at: ISODateTimeSchema.nullable(),
  created_by_user_id: IdSchema,
  created_at: ISODateTimeSchema,
}).strict();
export type ProjectInstructionVersion = z.infer<typeof ProjectInstructionVersionSchema>;

export const ProjectInstructionVersionWriteRequestSchema = z.object({
  title: z.string().trim().min(1).max(256),
  instruction_text: z.string().trim().min(1).max(50_000),
}).strict();

export const ProjectAttentionSeveritySchema = z.enum(["low", "normal", "high", "critical"]);
export type ProjectAttentionSeverity = z.infer<typeof ProjectAttentionSeveritySchema>;

/**
 * Why an item is asking for a person, from the four things that may
 * (ADR 0017 §4, ADR 0011 decision 6). An adapter that cannot name one is not
 * emitting attention: "confirm what I already did" is an Updates row, and one
 * item per element of a decomposition the person asked for is noise that
 * teaches them to stop reading the list.
 */
export const PROJECT_ATTENTION_CLASSES = ["gate", "remainder", "next_step", "uncertain"] as const;
export const ProjectAttentionClassSchema = z.enum(PROJECT_ATTENTION_CLASSES);
export type ProjectAttentionClass = z.infer<typeof ProjectAttentionClassSchema>;

export const ProjectAttentionItemSchema = z
  .object({
    id: z.string(),
    attention_class: ProjectAttentionClassSchema,
    project_id: IdSchema,
    area_kind: z.string(),
    source_type: z.string(),
    source_id: z.string(),
    severity: ProjectAttentionSeveritySchema,
    title: z.string(),
    summary: z.string().nullable(),
    reason: z.string().nullable(),
    due_at: ISODateTimeSchema.nullable(),
    /** Of a Task: its due is a date, the same everywhere, and not a moment. */
    due_date_only: z.boolean().optional(),
    /** Of a Task: how many of its Runs this reader can see are not over. */
    active_run_count: z.number().int().optional(),
    blocking_refs: z.array(z.string()).default([]),
    /**
     * Objects whose content the item carries besides its source, by entity
     * type and id: a blocked merge's Task (its title), a signal candidate's
     * Thread. A read that releases the item attributes these too.
     */
    subject_refs: z.array(z.object({ resource_type: z.string(), id: z.string() })).optional(),
    action_descriptors: z.array(z.object({ label: z.string(), href: z.string() })).default([]),
    href: z.string(),
    user_state: z
      .object({
        seen_at: ISODateTimeSchema.nullable(),
        snoozed_until: ISODateTimeSchema.nullable(),
        pinned_at: ISODateTimeSchema.nullable(),
      })
      .nullable()
      .optional(),
  })
  .passthrough();
export type ProjectAttentionItem = z.infer<typeof ProjectAttentionItemSchema>;


/**
 * A Project Operation that has not stopped, as the front page reads it.
 *
 * Pulse reads Operations as well as the Task board. An Operation is not a
 * Task. The fields are exactly what `researchOperationDetail` reads, so the
 * front page renders the same sentence the Research Area does. Do not compose
 * a second sentence, and do not fetch anything an Area owns.
 */
export const ProjectRunningOperationSchema = z.object({
  id: IdSchema,
  project_id: IdSchema,
  kind: z.string(),
  title: z.string(),
  status: z.string(),
  progress_json: z.record(z.string(), z.unknown()),
  created_at: z.string(),
  updated_at: z.string(),
});
export type ProjectRunningOperation = z.infer<typeof ProjectRunningOperationSchema>;

export const ProjectOverviewResponseSchema = z
  .object({
    project: z
      .object({
        id: IdSchema,
        name: z.string(),
        status: z.string(),
      })
      .passthrough(),
    brief: ProjectBriefVersionSchema.nullable(),
    definition_status: z.object({
      status: z.enum(["initialized", "needs_definition"]),
      basis: z.enum(["published_brief_goal", "missing_published_brief_goal"]),
      goal_or_problem: z.string().nullable(),
    }).strict(),
    /**
     * Whether any active Project Folder is connected. A Folder is optional —
     * chat and non-file work need none — but a Project with code or files and
     * no Folder has its Agents working in a managed workspace on the Host
     * rather than in that code, so the front page says so until one exists.
     */
    has_project_folder: z.boolean(),
    attention: z.array(ProjectAttentionItemSchema),
    in_progress: z.array(ProjectRunningOperationSchema),
  })
  .passthrough();

/** Shared Project metadata is discoverable; these flags describe internal access. */
export const ProjectAccessSchema = z.object({
  current_user_can_read: z.boolean(),
  current_user_grantable_member_role: z.enum(["member", "owner"]).nullable(),
});
export type ProjectAccess = z.infer<typeof ProjectAccessSchema>;
export const ProjectMemberRoleSchema = z.enum(["viewer", "member", "owner"]);
export const ProjectMemberInputSchema = z.object({
  user_id: IdSchema,
  role: ProjectMemberRoleSchema.default("member"),
}).strict();
export type ProjectMemberInput = z.input<typeof ProjectMemberInputSchema>;
export const ProjectMemberSchema = z.object({
  id: IdSchema, space_id: IdSchema, project_id: IdSchema, user_id: IdSchema,
  role: ProjectMemberRoleSchema, status: z.enum(["active", "invited", "revoked"]),
  created_at: ISODateTimeSchema, updated_at: ISODateTimeSchema,
});
export type ProjectMember = z.infer<typeof ProjectMemberSchema>;
