export function briefingRunContext(run: { contract_snapshot_json?: unknown }): { id: string; attempt: number; scope_key: string } | null {
  const value = (run.contract_snapshot_json as { workflow_input_json?: { information_briefing?: unknown } } | null)?.workflow_input_json?.information_briefing;
  if (!value || typeof value !== "object") return null;
  const { id, attempt, scope_key: scopeKey } = value as Record<string, unknown>;
  return typeof id === "string" && typeof attempt === "number" && typeof scopeKey === "string" ? { id, attempt, scope_key: scopeKey } : null;
}
