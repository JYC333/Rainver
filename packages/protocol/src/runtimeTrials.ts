import { z } from "zod";

/**
 * Trying the model source an Agent is being set up with, before relying on it.
 *
 * Two separate answers. The check reads what Rainver already knows and spends
 * nothing. The trial is a person's explicit request: one short message through
 * the chosen Host, runtime copy and model, with no Project material, Rainver
 * tool or conversation. It can be charged by whoever runs the model.
 */

/** The draft being tried: exactly the execution fields a Runtime Profile would save. */
export const RuntimeTrialTargetSchema = z.object({
  execution_host_id: z.string().trim().min(1).max(64),
  runtime_key: z.string().trim().min(1).max(128),
  runtime_installation: z.string().trim().min(1).max(128),
  /** Null: the copy's own account, or what it offers without one. */
  model_provider_id: z.string().trim().min(1).max(64).nullable(),
  /** The service's model; for a native source a model the copy itself listed, or null for the one it picks. */
  model: z.string().trim().min(1).max(512).nullable(),
}).strict().refine((target) => target.model_provider_id === null || target.model !== null, {
  message: "A model service needs an explicit model", path: ["model"],
});
export type RuntimeTrialTarget = z.infer<typeof RuntimeTrialTargetSchema>;

/** Where to look when something is wrong, and so which settings to open. */
export const RuntimeTrialStageSchema = z.enum(["host", "authorization", "model", "request"]);
export type RuntimeTrialStage = z.infer<typeof RuntimeTrialStageSchema>;

export const RuntimeTrialReasonSchema = z.enum([
  // host
  "host_offline", "installation_missing", "runtime_unsupported", "proxy_unreachable", "host_start_failed", "host_connection_lost",
  // authorization
  "not_signed_in", "login_unshareable", "login_unknown", "sign_in_refused", "service_missing", "service_incompatible", "service_key_missing",
  "service_key_refused", "egress_disabled", "spend_denied",
  // model
  "model_not_listed", "model_refused", "model_replaced", "model_unconfirmed", "no_free_model",
  // request
  "quota_or_rate_limit", "service_unreachable", "service_error", "empty_reply", "used_tools", "request_not_allowed", "timed_out", "protocol_error",
]);
export type RuntimeTrialReason = z.infer<typeof RuntimeTrialReasonSchema>;

export const RuntimeTrialCheckItemSchema = z.object({
  stage: RuntimeTrialStageSchema,
  /** `unknown`: nothing known is wrong, but only a trial can tell. */
  status: z.enum(["ok", "unknown", "failed"]),
  reason: RuntimeTrialReasonSchema.nullable(),
}).strict();
export type RuntimeTrialCheckItem = z.infer<typeof RuntimeTrialCheckItemSchema>;

export const RuntimeTrialCheckSchema = z.object({
  /** Identifies every fact this check read. A trial is only accepted, and only stays valid, for the same one. */
  fingerprint: z.string().min(1),
  /** Nothing known prevents a trial. */
  ready: z.boolean(),
  items: z.array(RuntimeTrialCheckItemSchema),
  source: z.object({
    host_id: z.string(),
    host_name: z.string(),
    host_kind: z.enum(["server", "remote"]),
    runtime_key: z.string(),
    runtime_name: z.string(),
    runtime_version: z.string().nullable(),
    service_name: z.string().nullable(),
    service_owned: z.boolean().nullable(),
    model: z.string().nullable(),
  }).strict(),
  /** Who may charge for a trial. `no_sign_in`: the copy offers these models without an account; their vendor sets the terms. */
  cost: z.enum(["service_key", "local_service", "host_account", "no_sign_in"]),
  /** Models the copy itself listed, when the source is native. */
  native_models: z.array(z.object({ value: z.string(), name: z.string() }).strict()),
}).strict();
export type RuntimeTrialCheck = z.infer<typeof RuntimeTrialCheckSchema>;

export const RuntimeTrialStartSchema = z.object({
  target: RuntimeTrialTargetSchema,
  fingerprint: z.string().min(1).max(128),
  /**
   * The form that asks, under a name it made up. One trial may be joined from
   * two forms of the same person; a form that is left gives up only its own
   * part (`DELETE ...?holder=`), and the trial is stopped with the last one.
   */
  holder: z.string().min(1).max(64).optional(),
}).strict();

/** Answer to leaving a trial that another form of the same person is still waiting for: it goes on. */
export const RuntimeTrialLeftSchema = z.object({ still_held: z.literal(true) }).strict();
export type RuntimeTrialLeft = z.infer<typeof RuntimeTrialLeftSchema>;

export const RuntimeTrialSchema = z.object({
  id: z.string(),
  /** `unverified`: a reply came back, but neither the service nor the runtime showed that the chosen model wrote it. */
  state: z.enum(["running", "passed", "unverified", "failed", "cancelled"]),
  fingerprint: z.string(),
  model: z.string().nullable(),
  /** The model named in the answer itself by the service, or by the runtime's vendor; never the configured one. */
  answered_model: z.string().nullable(),
  reply: z.string().nullable(),
  stage: RuntimeTrialStageSchema.nullable(),
  reason: RuntimeTrialReasonSchema.nullable(),
  /** The vendor's own explanation, shortened and redacted. */
  detail: z.string().nullable(),
  /** Whether the message may have left the Host, so a failed or stopped trial may still be charged. */
  may_have_spent: z.boolean(),
  started_at: z.string(),
  finished_at: z.string().nullable(),
}).strict();
export type RuntimeTrial = z.infer<typeof RuntimeTrialSchema>;
