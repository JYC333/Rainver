/**
 * Text the server itself saves as a Room Agent's message when a Run produced
 * no reply: its failure, or the pause waiting for a person. The stored text is
 * the background record (it carries the raw error); readers show it in words.
 */
export type RunNotice = { kind: "failed" | "review"; error_code: string | null; detail: string };

/** Set by the finalizer, never by an Agent or a person. */
export const RUN_NOTICE_KEY = "run_notice";

export const roomFailurePrefix = (code: string) => `Room task failed (${code}): `;

/**
 * Recognizes such a message from its server-written metadata. Text alone never
 * decides: an Agent or a person may quote the same words, and a failed Run may
 * still have saved a useful reply. Messages stored before the marker existed
 * need the metadata's own code in the exact text the server composed.
 * `recordedCode` is the failed Run's code, for rows without metadata.
 */
export function runNotice(
  message: { role?: string; content: string; metadata_json?: unknown },
  recordedCode?: string | null,
): RunNotice | null {
  if (message.role !== undefined && message.role !== "assistant") return null;
  const metadata = message.metadata_json && typeof message.metadata_json === "object" && !Array.isArray(message.metadata_json)
    ? message.metadata_json as Record<string, unknown> : {};
  const code = typeof metadata.error_code === "string" && metadata.error_code ? metadata.error_code : null;
  if (metadata.status === "waiting_for_review" && (metadata.attention_kind === "run_decision" || metadata.attention_kind === "authorization")) {
    return { kind: "review", error_code: code, detail: "" };
  }
  if (metadata.status === "succeeded" || metadata.status === "degraded") return null;
  for (const trusted of [code, metadata.status === undefined ? recordedCode : null]) {
    const prefix = trusted ? roomFailurePrefix(trusted) : null;
    if (prefix && message.content.startsWith(prefix)) return { kind: "failed", error_code: trusted!, detail: message.content.slice(prefix.length) };
  }
  return metadata[RUN_NOTICE_KEY] === "failed" ? { kind: "failed", error_code: code, detail: message.content } : null;
}
