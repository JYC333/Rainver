import { z } from "zod";
import { IdSchema } from "./common.js";

export const DEVELOPMENT_VERIFICATION_JOB = "workspace_development_verification";
export const DevelopmentVerificationHostCapabilitySchema = z.object({
  version: z.literal(1),
  workspace_location_ids: z.array(z.string().uuid()).min(1).max(100),
}).strict();

export const DevelopmentVerificationCheckSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("browser"),
    path: z.string().max(512).regex(/^\/(?!\/)[A-Za-z0-9_.~!$&'()*+,;=:@%/?-]*$/).default("/"),
    fixture: z.string().regex(/^src\/__tests__\/[A-Za-z0-9_-]+\.browser\.mjs$/).optional(),
  }).strict(),
  z.object({
    kind: z.literal("postgres"),
    test: z.string().regex(/^test\/[A-Za-z0-9_.-]+\.test\.ts$/).max(160),
  }).strict(),
]);
export type DevelopmentVerificationCheck = z.infer<typeof DevelopmentVerificationCheckSchema>;

export const DevelopmentVerificationRequestSchema = z.object({
  change_set_id: IdSchema,
  check: DevelopmentVerificationCheckSchema,
}).strict();
export const DevelopmentVerificationGetSchema = z.object({ job_id: IdSchema }).strict();
export const DevelopmentVerificationReceiptSchema = z.object({ job_id: IdSchema }).strict();
export const DevelopmentVerificationResultSchema = z.object({
  status: z.enum(["passed", "failed", "unavailable", "cancelled"]),
  tree: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).nullable(),
  screenshots: z.array(z.string().regex(/^verification-[0-9a-f-]{36}-[a-z0-9_-]+\.png$/)).max(4),
  output: z.string().max(5000),
  reason: z.string().max(200).nullable(),
}).strict();
export type DevelopmentVerificationResult = z.infer<typeof DevelopmentVerificationResultSchema>;
export const DevelopmentVerificationStatusSchema = DevelopmentVerificationReceiptSchema.extend({
  state: z.enum(["pending", "running", "completed", "failed", "cancelled"]),
  result: DevelopmentVerificationResultSchema.nullable(),
});

/** The claim names the current dispatch; the Host supplies its own config and paths. */
export const HostDevelopmentVerificationSchema = z.object({
  job_id: z.string().uuid(),
  launch_id: IdSchema,
  workspace_location_id: IdSchema,
  workspace_id: IdSchema,
  check: DevelopmentVerificationCheckSchema,
}).strict();
export type HostDevelopmentVerification = z.infer<typeof HostDevelopmentVerificationSchema>;
