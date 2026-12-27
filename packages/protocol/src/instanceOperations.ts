import { z } from "zod";

export const ManagedHostEgressModeSchema = z.enum(["direct", "system_tun", "http_proxy"]);
export type ManagedHostEgressMode = z.infer<typeof ManagedHostEgressModeSchema>;

const VoiceCleanupSelectionSchema = z.object({
  provider_id: z.string().min(1).max(36),
  model: z.string().trim().min(1).max(160),
}).strict();

/** Instance-admin-adjustable operating policy; deployment secrets and paths stay out of this DTO. */
export const InstanceOperationsSettingsSchema = z.object({
  backup_service_enabled: z.boolean(),
  backup_interval_hours: z.number().int().min(1).max(168),
  backup_retention_count: z.number().int().min(1).max(365),
  backup_include_logs: z.boolean(),
  backup_on_startup: z.boolean(),
  content_access_log_retention_enabled: z.boolean(),
  content_access_log_retention_days: z.number().int().min(1).max(3650),
  managed_host_egress_mode: ManagedHostEgressModeSchema,
  managed_host_proxy_url: z.string().nullable(),
  managed_host_no_proxy: z.string().nullable(),
  voice_transcription: z.object({
    enabled: z.boolean(),
    has_api_key: z.boolean(),
    cleanup_enabled: z.boolean().optional(),
    cleanup_selection: VoiceCleanupSelectionSchema.nullable().optional(),
    cleanup_providers: z.array(z.object({
      id: z.string(), name: z.string(), space_name: z.string(), models: z.array(z.string()),
    })).optional(),
    provider: z.string().optional(),
    model: z.string().optional(),
    providers: z.array(z.object({
      id: z.string(),
      label: z.string(),
      models: z.array(z.object({ id: z.string(), label: z.string() })),
    })).optional(),
  }).optional(),
  /** Storage a person has when their account names no quota of its own. */
  file_storage_default_quota_bytes: z.number().int().min(0),
  updated_at: z.string().datetime().nullable(),
}).passthrough();
export type InstanceOperationsSettings = z.infer<typeof InstanceOperationsSettingsSchema>;

export const InstanceOperationsSettingsUpdateSchema = z.object({
  voice_transcription_provider: z.string().trim().min(1).max(80).optional(),
  voice_transcription_model: z.string().trim().min(1).max(160).optional(),
  voice_transcription_cleanup_selection: VoiceCleanupSelectionSchema.nullable().optional(),
  voice_transcription_cleanup_enabled: z.boolean().optional(),
  voice_transcription_enabled: z.boolean().optional(),
  voice_transcription_api_key: z.string().trim().min(1).max(4096).regex(/^[!-~]+$/).optional(),
  backup_interval_hours: z.number().int().min(1).max(168).optional(),
  backup_retention_count: z.number().int().min(1).max(365).optional(),
  backup_include_logs: z.boolean().optional(),
  backup_on_startup: z.boolean().optional(),
  content_access_log_retention_enabled: z.boolean().optional(),
  content_access_log_retention_days: z.number().int().min(1).max(3650).optional(),
  managed_host_egress_mode: ManagedHostEgressModeSchema.optional(),
  managed_host_proxy_url: z.string().nullable().optional(),
  managed_host_no_proxy: z.string().nullable().optional(),
  file_storage_default_quota_bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
}).strict();
export type InstanceOperationsSettingsUpdate = z.infer<typeof InstanceOperationsSettingsUpdateSchema>;
