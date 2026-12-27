import {z} from 'zod';

/**
 * One permission decision for Project work (ADR 0040): what a person — and, when an Agent acts for them, that Agent —
 * may do with one piece of work now. Every surface (page, API, Agent tool, queue, plugin) asks the server's
 * `decideWorkAuthority` and shows its answer; none composes its own rule.
 *
 * - `view`: read the work's content-free state.
 * - `manage`: create, change, reschedule, pause, resume, stop or check it now.
 * - `execute`: an unattended run may start on its recorded basis (the work's own authorization, never the person who
 *   last touched it).
 * - `write`: a run's result may be written to the work's owner (the Project) within its authorized outputs.
 * - `notify`: a result may be posted to the work's notification conversation for its current audience.
 */
export const WORK_CAPABILITIES = ['view', 'manage', 'execute', 'write', 'notify'] as const;
export const WorkCapabilitySchema = z.enum(WORK_CAPABILITIES);
export type WorkCapability = z.infer<typeof WorkCapabilitySchema>;

/** Whose work it is: explicit, never inferred from where it was set up or where it notifies. */
export const WorkOwnershipSchema = z.enum(['project', 'personal', 'system']);
export type WorkOwnership = z.infer<typeof WorkOwnershipSchema>;

/** Fixed, content-free reasons a decision refuses. */
export const WORK_DENY_REASONS = [
  'not_visible',
  'project_read_required',
  'project_write_required',
  'manager_restricted',
  'personal_owner_only',
  'agent_not_admitted',
  'resource_authorization_missing',
  'resource_authorization_ended',
  'resource_authorization_expired',
  'resource_unavailable',
  'resource_owner_left',
  'outside_authorized_scope',
  'execution_unavailable',
  'paused',
  'stopped',
  'notice_conversation_unavailable',
  'project_not_active',
] as const;
export const WorkDenyReasonSchema = z.enum(WORK_DENY_REASONS);
export type WorkDenyReason = z.infer<typeof WorkDenyReasonSchema>;

/** Who has to act next, and how (no address, time or count). */
export const WORK_NEXT_STEPS = [
  'none',
  'wait',
  'ask_project_editor',
  'ask_project_owner',
  'ask_resource_owner',
  'resource_owner_reconnects',
  'resource_owner_offers_again',
  'request_scope_from_resource_owner',
  'editor_resumes',
  'editor_chooses_notice_conversation',
] as const;
export const WorkNextStepSchema = z.enum(WORK_NEXT_STEPS);
export type WorkNextStep = z.infer<typeof WorkNextStepSchema>;

export const WorkAuthorityDecisionSchema = z.object({
  capability: WorkCapabilitySchema,
  allowed: z.boolean(),
  reason: WorkDenyReasonSchema.nullable(),
  next_step: WorkNextStepSchema,
}).strict();
export type WorkAuthorityDecision = z.infer<typeof WorkAuthorityDecisionSchema>;

/** The caller's decisions for one work item, as list reads return them. */
export const WorkAuthorityViewSchema = z.object({
  ownership: WorkOwnershipSchema,
  manage: WorkAuthorityDecisionSchema,
  execute: WorkAuthorityDecisionSchema,
  notify: WorkAuthorityDecisionSchema,
}).strict();
export type WorkAuthorityView = z.infer<typeof WorkAuthorityViewSchema>;
