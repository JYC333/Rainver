/** Whether a provider's answer says anything about what it used, at any depth. */
export function hasUsage(value: Record<string, unknown>): boolean {
  return Object.values(value).some(hasUsageValue);
}

function hasUsageValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.some(hasUsageValue);
  if (typeof value === "object") return Object.values(value).some(hasUsageValue);
  return false;
}
