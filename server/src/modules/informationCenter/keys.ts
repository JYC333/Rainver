/**
 * Shared bounds for Information Center keys and keyset cursors.
 *
 * A merged result is keyed by its address. An address longer than `ADDRESS_KEY_MAX_BYTES` is keyed by its MD5 instead
 * (`urlh:`), so every key — and every cursor carrying one — stays bounded however long a collected URL is; the same
 * address always yields the same key.
 */
export const ADDRESS_KEY_MAX_BYTES = 1000;

export const addressKeySql = (address: string) =>
  `(CASE WHEN octet_length(${address}) > ${ADDRESS_KEY_MAX_BYTES} THEN 'urlh:' || md5(${address}) ELSE 'url:' || ${address} END)`;

/** An ISO-8601 timestamp exactly as PostgreSQL's `timestamptz::text` or `toISOString()` writes it, within a sane range. */
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?(?:Z|[+-](\d{2})(?::?(\d{2}))?)$/;
export function strictTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 40) return false;
  const m = TIMESTAMP.exec(value);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  // A real calendar day (no 31 April), checked without trusting Date.parse's leniency.
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  // A real UTC offset (−14:00…+14:00, minutes < 60): PostgreSQL refuses `+99:99` with an error, never a 422.
  const offsetHours = m[8] === undefined ? 0 : Number(m[8]);
  const offsetMinutes = m[9] === undefined ? 0 : Number(m[9]);
  const offsetOk = offsetHours <= 14 && offsetMinutes <= 59 && (offsetHours < 14 || offsetMinutes === 0);
  return year >= 1970 && year <= 9999 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth && hour <= 23 && minute <= 59 && second <= 59 && offsetOk;
}

/** A cursor's text part: a non-empty string within `max` characters that PostgreSQL can bind (no NUL character). */
export const cursorText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= max && !value.includes("\u0000");
