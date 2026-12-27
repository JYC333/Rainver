import { z } from "zod";
import { ISODateTimeSchema } from "./common.js";

/** Display-only named allowances; never used as account admission meters. */
export const ConversationQuotaDisplayWindowSchema = z.object({
  id: z.string().min(1).max(256),
  label: z.string().min(1).max(256),
  group: z.enum(["account", "native", "third_party", "other"]),
  utilization: z.number().min(0).max(100).nullable(),
  starts_at: z.string().datetime().optional(),
  resets: z.string().max(512).nullable(),
  checked_at: ISODateTimeSchema.nullable(),
}).strict();
export type ConversationQuotaDisplayWindow = z.infer<typeof ConversationQuotaDisplayWindowSchema>;
