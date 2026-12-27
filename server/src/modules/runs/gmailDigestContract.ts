/**
 * The digest a Run delivers, from its immutable contract. An application Run also names the accepted card,
 * chosen model and conversation launch mode. A contract naming a model channel cannot prove that mode.
 */
export function gmailDigestRunContext(run: { contract_snapshot_json?: unknown }): {
  digest_id: string; delivery_id: string; application: boolean; rule_version: string | null; pinned_model: string | null;
  conversation_launch: boolean;
} | null {
  const value = (run.contract_snapshot_json as { workflow_input_json?: { gmail_digest?: unknown } } | null)?.workflow_input_json?.gmail_digest;
  if (!value || typeof value !== "object") return null;
  const { digest_id: digestId, delivery_id: deliveryId, kind, rule_version: ruleVersion, pinned_model: pinnedModel, model_channel: modelChannel,
    conversation_launch: conversationLaunch } = value as Record<string, unknown>;
  return typeof digestId === "string" && typeof deliveryId === "string"
    ? { digest_id: digestId, delivery_id: deliveryId, application: kind === "application", rule_version: typeof ruleVersion === "string" ? ruleVersion : null,
        pinned_model: typeof pinnedModel === "string" && pinnedModel ? pinnedModel : null,
        conversation_launch: conversationLaunch === true && modelChannel === undefined }
    : null;
}
