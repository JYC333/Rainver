/** Readers for values whose shape is not known yet, such as stored or received JSON. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The record itself, or an empty one for anything else. */
export function objectValue(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}
