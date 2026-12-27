import { createHash } from "node:crypto";
import type { Queryable } from "../../routeUtils/common.js";
import { OperationError } from "./errors.js";

export function canonical(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  throw new OperationError('operation_invalid_input', 422);
}

export function fingerprint(version: number, input: unknown, targets: unknown): string {
  return createHash('sha256').update(canonical({
    encoding: 1,
    version,
    input,
    targets
  })).digest('hex');
}

export async function lockRequestKey(db: Queryable, scope: readonly string[]): Promise<void> {
  const digest = createHash('sha256').update(canonical(scope)).digest();
  const lock = await db.query<{
    locked: boolean;
  }>('SELECT pg_try_advisory_xact_lock($1::integer,$2::integer) AS locked', [digest.readInt32BE(0), digest.readInt32BE(4)]);
  if (!lock.rows[0]?.locked) throw new OperationError('idempotency_in_progress', 409, true);
}
