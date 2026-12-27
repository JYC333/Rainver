import { ConversationMessageInputPartSchema, type MessageOut } from "@rainver/protocol";

export interface MessageRow {
  id: string;
  session_id: string;
  space_id: string;
  user_id: string | null;
  sender_agent_id: string | null;
  role: string;
  content: string;
  metadata_json: unknown;
  parent_message_id: string | null;
  run_id: string | null;
  discussion_id?: string | null;
  created_at: unknown;
  input_parts?: unknown;
}


export function messageToOut(row: MessageRow): MessageOut {
  return {
    id: row.id,
    session_id: row.session_id,
    space_id: row.space_id,
    user_id: row.user_id,
    sender_agent_id: row.sender_agent_id,
    role: row.role,
    content: row.content,
    metadata_json: readableMessageMetadata(recordOrNull(row.metadata_json)),
    parent_message_id: row.parent_message_id,
    run_id: row.run_id,
    discussion_id: row.discussion_id ?? null,
    // Each attachment is independently usable when reading older messages.
    input_parts: Array.isArray(row.input_parts) ? row.input_parts.flatMap((part: unknown) => {
      const parsed = ConversationMessageInputPartSchema.safeParse(part);
      return parsed.success ? [parsed.data] : [];
    }) : [],
    created_at: dateValue(row.created_at) ?? new Date(0).toISOString(),
  };
}

/**
 * The inheritance record a copy keeps for the server (`runs/contextTaint.ts` reads it from the column): whose private
 * data, which personal Memory grants and plugin reads its source conversation held, and that conversation's Project.
 * It names people and grants the copy's readers were never shown, so no message read returns it — the copy's own
 * text and its source link are what they see.
 */
const SERVER_ONLY_INHERITANCE_KEYS = ["sensitive_reads", "sensitive_reads_version", "source_facts", "source_facts_version", "source_project_id"] as const;

function withoutInheritance(record: Record<string, unknown>): Record<string, unknown> {
  if (!SERVER_ONLY_INHERITANCE_KEYS.some((key) => key in record)) return record;
  const readable = { ...record };
  for (const key of SERVER_ONLY_INHERITANCE_KEYS) delete readable[key];
  return readable;
}

/** Stored message metadata as every message read returns it: shared Gmail text and Room references without their inheritance record. */
function readableMessageMetadata(metadata: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!metadata) return metadata;
  const readable = withoutInheritance(metadata), reference = metadata.reference;
  return reference && typeof reference === "object" && !Array.isArray(reference)
    ? { ...readable, reference: withoutInheritance(reference as Record<string, unknown>) }
    : readable;
}

function recordOrNull(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function dateValue(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}
