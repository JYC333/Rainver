import { z } from "zod";
import { isWechatGenericNavigation } from "./wechatNavigation.js";
import type { WechatIntent } from "./wechatNavigation.js";
import { WECHAT_QUERY_MAX_LENGTH } from "./wechatCommands.js";

const name = z.string().trim().max(WECHAT_QUERY_MAX_LENGTH);
const intentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("materials"), query: name.min(1) }).strict(),
  z.object({ kind: z.literal("history"), query: name.min(1) }).strict(),
  z.object({ kind: z.literal("projects") }).strict(),
  z.object({ kind: z.literal("spaces") }).strict(),
  z.object({ kind: z.literal("space_projects"), query: name.min(1) }).strict(),
  z.object({ kind: z.literal("conversations") }).strict(),
  z.object({ kind: z.literal("task_progress"), query: name.min(1), unfinished: z.boolean() }).strict(),
  z.object({ kind: z.literal("task_create"), query: name }).strict(),
  z.object({ kind: z.literal("project_request"), query: name.min(1) }).strict(),
  z.object({ kind: z.literal("switch"), query: name.min(1), target: z.enum(["project", "conversation", "either"]) }).strict(),
]);

const prefix = "RAINVER_WECHAT_INTENT ";

export function parseWechatIntent(reply: string, original: string): WechatIntent | Extract<z.infer<typeof intentSchema>, { kind: "materials" | "history" }> | null | undefined {
  const value = reply.trim();
  if (!value.startsWith(prefix)) return undefined;
  if (value.length > 512) return null;
  try {
    const parsed = intentSchema.safeParse(JSON.parse(value.slice(prefix.length)));
    if (!parsed.success) return null;
    const intent = parsed.data;
    const normalize = (name: string) => name.normalize("NFKC").toLowerCase();
    if ("query" in intent && !normalize(original).includes(normalize(intent.query))) return null;
    if (intent.kind === "switch") {
      if (isWechatGenericNavigation(original)) return null;
      return { kind: "switch", query: intent.query, project: intent.target === "project", inferred: intent.target === "either" };
    }
    return intent;
  } catch {
    return null;
  }
}
