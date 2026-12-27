import {isOperationTransaction} from "../../db/operationTransaction.js";
import { queryableState } from "../../db/transactionState.js";
import { closeCommitBoundary, openCommitBoundary, runCommitBoundary } from "../../db/tx.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import type { ServerConfig } from "../../config.js";
import { getDbPool, type Pool, type PoolClient } from "../../db/pool.js";
import { errorEnvelope, sendErrorEnvelope } from "../../gateway/errorEnvelope.js";
import { REQUEST_ID_HEADER, resolveRequestId } from "../../gateway/requestContext.js";
import { introspectIdentity, introspectSessionPerson } from "../auth/identity.js";
import { redactSecretPatterns } from "../runs/evidenceRedaction.js";
import { numberValue, optionalString } from "./values.js";

export type { Pool };
export { numberValue, objectValue, optionalObject, optionalString, stringArray } from "./values.js";

export interface QueryResult<Row> {
  rows: Row[];
  rowCount: number | null;
}

export interface Queryable {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
}

export interface SpaceUserIdentity {
  spaceId: string;
  userId: string;
}

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly responseBody?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function dbPool(config: ServerConfig): Pool {
  if (!config.databaseUrl) {
    throw new HttpError(502, "SERVER_DATABASE_URL is required");
  }
  return getDbPool(config.databaseUrl);
}

export async function resolveIdentity(
  config: ServerConfig,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<SpaceUserIdentity | null> {
  const requestId = resolveRequestId(request);
  reply.header(REQUEST_ID_HEADER, requestId);
  // Better Auth may have refreshed the session while validating it; passing
  // the reply puts the refreshed cookie on this response.
  const identity = await introspectIdentity(config, request, reply);
  if (identity.ok) return { spaceId: identity.spaceId, userId: identity.userId };
  return sendIdentityFailure(reply, identity, requestId);
}

/**
 * The signed-in person for a person-scoped (cross-Space) reader. The browsed
 * Space header/query is ignored entirely and no active Space is required, so a
 * stale or left Space, or none at all, never refuses it; a missing or invalid
 * session is refused exactly as `resolveIdentity` refuses it.
 */
export async function resolvePerson(
  config: ServerConfig,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<{ userId: string } | null> {
  const requestId = resolveRequestId(request);
  reply.header(REQUEST_ID_HEADER, requestId);
  const person = await introspectSessionPerson(config, request, reply);
  if (person.ok) return { userId: person.userId };
  return sendIdentityFailure(reply, person, requestId);
}

async function sendIdentityFailure(
  reply: FastifyReply,
  identity: { reason: "denied" | "unavailable" | "contract_violation"; statusCode: number; body: string },
  requestId: string,
): Promise<null> {
  if (identity.reason === "denied") {
    reply.code(identity.statusCode);
    reply.header("content-type", "application/json");
    reply.send(identity.body);
    return null;
  }
  await sendErrorEnvelope(
    reply,
    502,
    errorEnvelope(
      identity.reason === "contract_violation"
        ? "introspect_contract_violation"
        : "identity_unavailable",
      "Identity introspection failed",
      requestId,
    ),
  );
  return null;
}

/**
 * Parse a request body with a protocol schema, answering a validation failure
 * as 422 with the first issue. `schema.parse` alone throws a ZodError, which
 * `sendRouteError` does not recognise and the global handler turns into 500.
 */
export function parseBody<T>(schema: { safeParse(value: unknown): z.SafeParseReturnType<unknown, T> }, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
  throw new HttpError(422, `${path}${issue?.message ?? "Invalid request body"}`);
}

export function sendRouteError(reply: FastifyReply, error: unknown): FastifyReply {
  logServerRouteError(reply, error);
  if (error instanceof HttpError) {
    if (error.responseBody !== undefined || error.statusCode < 500) {
      return reply.code(error.statusCode).send(error.responseBody ?? { detail: error.message });
    }
    return reply.code(error.statusCode).send(serverFailureBody(reply, error));
  }
  if (
    error instanceof Error &&
    "statusCode" in error &&
    typeof (error as { statusCode?: unknown }).statusCode === "number"
  ) {
    const statusCode = (error as { statusCode: number }).statusCode;
    return reply.code(statusCode).send(statusCode < 500 ? { detail: error.message } : serverFailureBody(reply, error));
  }
  throw error;
}

/** A failure class a provider or transport error may announce; anything else is withheld. */
const FAILURE_CLASSES = new Set(["transient", "rate_limit", "quota", "permanent", "auth", "timeout"]);

/**
 * The body of a 5xx that the server did not author as a structured response:
 * a fixed explanation, the request id the log line carries, and only
 * allowlisted structure — a stable error code and a failure class that says
 * whether retrying is sensible. Never the exception's message: a provider's
 * error text, a URL with a credential in it, a path on this machine, or
 * another Space's content would otherwise reach whoever made the request.
 */
function serverFailureBody(reply: FastifyReply, error: Error): Record<string, unknown> {
  const code = (error as { code?: unknown }).code;
  const failureClass = (error as { resilience?: { failure_class?: unknown } }).resilience?.failure_class;
  const requestId = reply.getHeader(REQUEST_ID_HEADER);
  return {
    detail: "The request could not be completed; the server log has the details under this request id.",
    request_id: typeof requestId === "string" ? requestId : null,
    ...(typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? { code } : {}),
    ...(typeof failureClass === "string" && FAILURE_CLASSES.has(failureClass)
      ? { failure_class: failureClass, retryable: failureClass === "transient" || failureClass === "rate_limit" || failureClass === "timeout" }
      : {}),
  };
}

/**
 * 5xx responses carry only `detail` to the client; the server log keeps the
 * full picture, including any provider response text a ProviderInvocationError
 * retained for failure triage.
 */
function logServerRouteError(reply: FastifyReply, error: unknown): void {
  if (!(error instanceof Error)) return;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  if (typeof statusCode !== "number" || statusCode < 500) return;
  const responseText = (error as { responseText?: unknown }).responseText;
  reply.log.error({
    status_code: statusCode,
    error_code: (error as { code?: unknown }).code ?? null,
    reason: error.message,
    diagnostics: (error as { diagnostics?: unknown }).diagnostics ?? null,
    provider_response_text: typeof responseText === "string"
      ? redactSecretPatterns(responseText).slice(0, 8000)
      : null,
  }, "route request failed");
}

export function params(request: FastifyRequest): Record<string, string | undefined> {
  return request.params as Record<string, string | undefined>;
}

/** A path parameter the route declares. */
export function requireParam(request: FastifyRequest, name: string): string {
  const value = params(request)[name];
  if (!value) throw new HttpError(422, `${name} is required`);
  return value;
}

export function query(request: FastifyRequest): Record<string, string | undefined> {
  return request.query as Record<string, string | undefined>;
}

export function bodyText(request: FastifyRequest): string {
  return request.body instanceof Buffer ? request.body.toString("utf8") : "";
}

export function jsonBody(request: FastifyRequest): Record<string, unknown> {
  const text = bodyText(request);
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    // The app shell hands every body over as a raw buffer, so a body that is
    // not JSON reaches here rather than Fastify's own parser: it is the
    // client's error, not a server fault.
    throw new HttpError(422, "Invalid JSON body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(422, "JSON object body is required");
  }
  return parsed as Record<string, unknown>;
}

export function parsePage(
  q: Record<string, string | undefined>,
  fallbackLimit = 50,
): { limit: number; offset: number } {
  const limit = intQuery(q.limit, fallbackLimit);
  const offset = intQuery(q.offset, 0);
  if (limit === null || limit < 1 || limit > 200) {
    throw new HttpError(422, "limit must be between 1 and 200");
  }
  if (offset === null || offset < 0) {
    throw new HttpError(422, "offset must be non-negative");
  }
  return { limit, offset };
}

export function intQuery(value: string | undefined, fallback: number): number | null {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

export function boolQuery(value: string | undefined, fallback = false): boolean {
  if (value === undefined || value === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new HttpError(422, `Invalid boolean value ${JSON.stringify(value)}`);
}

/**
 * A comma-separated query-string list (`?collection_ids=a,b,c`), de-duplicated,
 * or null when the parameter is absent or carries nothing.
 *
 * Bounded on purpose: these values go into an `= ANY(...)` predicate, and an
 * unbounded list is a cheap way to make the database do unbounded work.
 */
export function csvQuery(value: string | undefined, max = 200): string[] | null {
  if (value === undefined) return null;
  const items = [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))];
  if (items.length === 0) return null;
  if (items.length > max) throw new HttpError(422, `at most ${max} comma-separated values are allowed`);
  return items;
}

export function requiredString(value: unknown, field: string): string {
  const normalized = optionalString(value);
  if (!normalized) throw new HttpError(422, `${field} is required`);
  return normalized;
}

// A confidence is a probability: any module that records one validates it the
// same way, so this lives beside the other shared parsers rather than inside
// whichever module happened to need it first.
export function confidence(value: unknown): number | null {
  const parsed = numberValue(value);
  if (parsed === null) return null;
  if (parsed < 0 || parsed > 1) throw new HttpError(422, "confidence must be between 0 and 1");
  return parsed;
}

export function dateIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return new Date(value).toISOString();
  return new Date(value as string | number | Date).toISOString();
}

/** `dateIso` for a column that always holds a time; the epoch says it did not. */
export function requiredDateIso(value: unknown): string {
  return dateIso(value) ?? new Date(0).toISOString();
}

export function toDbDate(value: unknown): string | null {
  const text = optionalString(value);
  if (!text) return null;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new HttpError(422, "invalid datetime");
  return date.toISOString();
}

export async function withDbTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    try {
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    client.release();
  }
}

/**
 * Runs a step whose failure the caller handles in `onFailure` (by logging, or
 * by rethrowing). On a transaction client a database error would otherwise
 * leave the whole transaction aborted even when it is caught, so there the
 * step runs behind a savepoint and a failure rolls back only the step.
 */
export async function bestEffortStep(
  db: Queryable,
  savepoint: string,
  step: () => Promise<unknown>,
  onFailure: (error: unknown) => void,
): Promise<void> {
  // Only an open, healthy transaction takes a savepoint; the connection says so without a failing probe.
  const state = queryableState(db), contained = state === "transaction";
  // Nothing the step sends could succeed any more, and what it does beside the database must not happen for nothing.
  if (state === "aborted") { onFailure(new Error(`${savepoint}: the surrounding transaction has already failed`)); return; }
  if (contained) {
    try { await db.query(`SAVEPOINT ${savepoint}`); } catch (error) { onFailure(error); return; }
  }
  try {
    await step();
    if (contained) await db.query(`RELEASE SAVEPOINT ${savepoint}`);
  } catch (error) {
    if (contained) {
      await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => undefined);
      await db.query(`RELEASE SAVEPOINT ${savepoint}`).catch(() => undefined);
    }
    onFailure(error);
  }
}

/**
 * Same transaction semantics as `withDbTransaction`, but for application
 * services that are constructed with a `Queryable` that may already be a
 * transaction client (nested inside a caller's transaction). Opens a real
 * transaction only when `db` is a connectable `Pool`; otherwise runs `fn`
 * directly against the given client so nested calls join the existing
 * transaction instead of starting a new one.
 */
/**
 * The independent Pool a worker-only step needs (its own per-item
 * transactions, or work that must outlive the caller). A service constructed
 * on a caller's transaction never reaches these steps; if it does, this fails
 * closed rather than opening a second connection or joining the caller.
 */
export function independentPool(db: Queryable, purpose: string): Pool {
  const pool = independentPoolOrNull(db);
  if (!pool) throw new Error(`${purpose} requires an independent pool`);
  return pool;
}

/** `db` as an independent Pool, or null when it is a caller's client or core transaction port. */
export function independentPoolOrNull(db: Queryable): Pool | null {
  const candidate = db as Queryable & { connect?: unknown; release?: unknown };
  if (isOperationTransaction(db) || typeof candidate.connect !== "function" || typeof candidate.release === "function") return null;
  return db as unknown as Pool;
}

/**
 * Runs a multi-statement read in one `REPEATABLE READ, READ ONLY` snapshot
 * when `db` is a pool, so a page, its `total` and the gates judged on it see
 * one state. Inside a caller's transaction (a checked-out client) the read
 * joins it and its snapshot is the caller's to choose.
 */
export async function withReadSnapshot<T>(db: Queryable, read: (db: Queryable) => Promise<T>): Promise<T> {
  if (!independentPoolOrNull(db)) return read(db);
  return withQueryableTransaction(db, async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    return read(tx);
  });
}

/**
 * Runs one read under planner or index `settings` that neither the session nor the database is tuned for. They hold for
 * `read` alone, also inside a caller's transaction, where `read` must not write: what it did is rolled back with them.
 */
export async function withScanSettings<T>(db: Queryable, settings: Record<string, string>, read: (db: Queryable) => Promise<T>): Promise<T> {
  const configure = (tx: Queryable) => tx.query(
    "SELECT set_config(name, value, true) FROM unnest($1::text[], $2::text[]) AS setting(name, value)",
    [Object.keys(settings), Object.values(settings)],
  );
  const state = queryableState(db);
  // A pool gets its own short transaction; the settings end with it.
  if (state === "pool") {
    return withQueryableTransaction(db, async (tx) => { await configure(tx); return read(tx); });
  }
  // A checked-out client may be idle in autocommit, where a transaction-local
  // setting would not reach the next statement: open a transaction only then.
  const [open, keep, undo] = state === "idle_client"
    ? ["BEGIN", ["COMMIT"], ["ROLLBACK"]] as const
    : ["SAVEPOINT scan_settings", SCAN_SETTINGS_UNDONE, SCAN_SETTINGS_UNDONE] as const;
  await db.query(open);
  let result: T;
  try {
    await configure(db);
    result = await read(db);
  } catch (error) {
    // The read's own failure is what the caller hears, also when the connection takes nothing more.
    try { for (const sql of undo) await db.query(sql); } catch { /* the transaction is gone, and its settings with it */ }
    throw error;
  }
  for (const sql of keep) await db.query(sql);
  return result;
}

const SCAN_SETTINGS_UNDONE = ["ROLLBACK TO SAVEPOINT scan_settings", "RELEASE SAVEPOINT scan_settings"] as const;

/** A `withRepeatableRead` attempt needed a fence it was not opened under; it runs again with its fences read anew. */
export class SnapshotFenceMissed extends Error {
  constructor(key: string) { super(`The read's snapshot was not fenced by ${key}`); }
}

/**
 * The error a failed content-read audit becomes: 503, the content withheld.
 * A serialization failure stays itself, so a `withRepeatableRead` read whose
 * audit met it runs again on a fresh snapshot rather than failing.
 */
export function contentAuditFailure(error: unknown): unknown {
  return isSerializationFailure(error) ? error : new HttpError(503, "Content audit unavailable");
}

/** PostgreSQL `unique_violation`, optionally on a specific constraint. */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  const failure = error as { code?: unknown; constraint?: unknown };
  return failure.code === "23505" && (constraint === undefined || failure.constraint === constraint);
}

/** PostgreSQL `serialization_failure`: a REPEATABLE READ transaction locked or wrote a row changed after its snapshot. */
export function isSerializationFailure(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "40001";
}

/**
 * Runs `fn` in one `REPEATABLE READ` transaction on its own connection, so
 * every statement of a gated read (its rows, page and `total`, the lineage
 * judged on them, and the receipt written with them) sees one snapshot
 * within the same transaction that holds the caller's row and advisory locks.
 *
 * With `lockKey`, the connection first holds that advisory lock as a session
 * lock (it conflicts with `pg_advisory_xact_lock` of the same key, which the
 * session may still take again inside), and only then opens the transaction:
 * its snapshot starts after every earlier holder committed, never while it
 * waited. A lock `fn` takes on a row changed after the snapshot fails with
 * `40001`; the whole transaction is rolled back and `fn` runs again on a fresh
 * snapshot, up to `attempts` times (the advisory lock held throughout), then
 * `onExhausted` is thrown. Nothing of a failed attempt is kept.
 *
 * A writer that fences its change with an advisory lock and updates no row
 * the reader locks (a Space's egress setting) cannot fail the reader's lock
 * with `40001`: committed after the snapshot, it would go unseen. `fences`
 * names such locks for each attempt, read on the connection before its
 * transaction; each is held shared as a session lock (`pg_advisory_lock_shared`
 * of `hashtext(key)`) from before the snapshot until the attempt ends, so a
 * fenced writer commits before the snapshot or after the attempt. `fn` gets
 * the keys held; a key it needs that is not held (the set it was derived from
 * changed before the snapshot) is {@link SnapshotFenceMissed}, and the attempt
 * runs again with fences read anew. `retryOn` adds an error the caller knows
 * a fresh snapshot resolves.
 */
export async function withRepeatableRead<T>(
  db: Queryable,
  fn: (tx: Queryable, attempt: number, fenced: ReadonlySet<string>) => Promise<T>,
  options: {
    lockKey?: string;
    attempts?: number;
    onExhausted?: () => Error;
    fences?: (db: Queryable) => Promise<readonly string[]>;
    /**
     * Work no transaction may hold, run before every attempt — before its fences and snapshot, outside any transaction,
     * on this call's own connection (`db`: no transaction open on it, holding only `lockKey`; never a second connection
     * of the pool, which a full pool would never give while every holder waits for this lock): an attempt run again
     * prepares again for the snapshot it will open, rather than reuse what an earlier attempt prepared. A throw ends
     * the call.
     */
    beforeAttempt?: (attempt: number, db: Queryable) => Promise<void>;
    /** Fences whose writers use hashtextextended(key, 0). Acquired after hashtext fences. */
    extendedFences?: readonly string[];
    retryOn?: (error: unknown) => boolean;
  } = {},
): Promise<T> {
  const pool = independentPoolOrNull(db);
  if (!pool) throw new Error("A repeatable-read transaction requires an independent pool");
  const attempts = options.attempts ?? 4;
  const client = await pool.connect();
  let locked = false;
  let broken: Error | undefined;
  try {
    if (options.lockKey) {
      await client.query("SELECT pg_advisory_lock(hashtext($1))", [options.lockKey]);
      locked = true;
    }
    for (let attempt = 1; ; attempt++) {
      let boundary = false;
      let begun = false;
      const fenced: string[] = [];
      const extended: string[] = [];
      try {
        // Outside the transaction, before this attempt's fences: preparation for the snapshot it opens.
        await options.beforeAttempt?.(attempt, client);
        // Outside the transaction: a fence waits for its writer before the snapshot exists.
        for (const key of [...new Set(options.fences ? await options.fences(client) : [])].sort()) {
          await client.query("SELECT pg_advisory_lock_shared(hashtext($1))", [key]);
          fenced.push(key);
        }
        for (const key of [...new Set(options.extendedFences)].sort()) {
          await client.query("SELECT pg_advisory_lock_shared(hashtextextended($1, 0))", [key]);
          extended.push(key);
        }
        begun = true;
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        boundary = openCommitBoundary(client);
        const result = await fn(client, attempt, new Set(fenced));
        runCommitBoundary(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        // Only a transaction this attempt opened is rolled back: a preparation or fence that failed opened none.
        if (begun) await client.query("ROLLBACK").catch((rollback: Error) => { broken = rollback; });
        const retry = isSerializationFailure(error) || error instanceof SnapshotFenceMissed || options.retryOn?.(error) === true;
        if (broken || !retry) throw error;
        if (attempt >= attempts) throw options.onExhausted?.() ?? error;
      } finally {
        if (boundary) closeCommitBoundary(client);
        for (const key of extended.reverse()) {
          if (broken) break;
          await client.query("SELECT pg_advisory_unlock_shared(hashtextextended($1, 0))", [key]).catch((error: Error) => { broken = error; });
        }
        for (const key of fenced) {
          if (broken) break;
          await client.query("SELECT pg_advisory_unlock_shared(hashtext($1))", [key]).catch((error: Error) => { broken = error; });
        }
      }
    }
  } finally {
    if (locked && !broken) {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [options.lockKey]).catch((error: Error) => { broken = error; });
    }
    // A connection that may still hold the session lock never returns to the pool.
    client.release(broken);
  }
}

export async function withQueryableTransaction<T>(
  db: Queryable,
  fn: (db: Queryable) => Promise<T>,
): Promise<T> {
  if (isOperationTransaction(db)) return fn(db);
  const pool = db as Queryable & {
    connect?: () => Promise<PoolClient>;
    release?: () => void;
  };
  // pg PoolClient also exposes `connect` on its prototype. `release` is the
  // discriminator that identifies an already checked-out client; calling
  // connect() on it would throw and, when nested in proposal acceptance,
  // roll back the caller's transaction.
  if (typeof pool.release === "function" || typeof pool.connect !== "function") return fn(db);
  const client = await pool.connect();
  let boundary = false;
  try {
    await client.query("BEGIN");
    boundary = openCommitBoundary(client);
    const result = await fn(client);
    runCommitBoundary(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (boundary) closeCommitBoundary(client);
    client.release();
  }
}

/**
 * Escapes `\\`, `%` and `_` so a user's search text matches as the characters
 * typed inside a `LIKE`/`ILIKE` pattern; pair it with `ESCAPE '\\'` in the SQL.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/**
 * Wraps an async callback so every call chains strictly after the one
 * before it, instead of racing when called from synchronous, un-awaited
 * call sites (a live output-stream callback firing several times per
 * chunk, none of which its caller awaits). Do not let those calls race. Two calls whose
 * work reads-then-writes some shared "current max" state (an
 * `event_index`-style cursor) can both read the same starting point and
 * collide. A rejection from one call does not skip or block the next —
 * each call is attempted regardless of how the previous one settled — and
 * the returned function's own promise never rejects (a live/best-effort
 * callback must not crash its un-awaited caller via an unhandled
 * rejection); a caller that needs to know a batch actually landed should
 * `await` the returned promise and check separately, not rely on rejection.
 * Built for `host_thread_events` writes and the `run_events` semantic-event
 * sink, which have the same read-then-write race.
 */
export function serializeCalls<TArg>(
  fn: (arg: TArg) => Promise<unknown>,
): (arg: TArg) => Promise<void> {
  let chain: Promise<void> = Promise.resolve();
  return (arg) => {
    const attempt = () => fn(arg);
    const next = chain.then(attempt, attempt).then(() => undefined, () => undefined);
    chain = next;
    return next;
  };
}

export function page<T>(
  items: T[],
  total: number,
  limit: number,
  offset: number,
): { items: T[]; total: number; limit: number; offset: number } {
  return { items, total, limit, offset };
}

/**
 * One page of a filtered list together with the whole list's `total` and
 * `list_version`, all from a single statement and so one snapshot: the three
 * always describe the same list, also when it is empty or the page lies past
 * its end (the summary row is still returned, with no page row).
 *
 * `list` selects the whole filtered list and names every column `order` and
 * `versionKeys` use; `order` must be total (end on a unique key). The version
 * is an order-independent digest of every row, `count:sum` of a 64-bit hash of
 * its version keys; those keys determine the order, so equal versions mean the
 * same rows in the same order, and a client joins pages only of one version.
 * An empty list has none (null). Columns needed only for shown rows are
 * computed for the page alone: `pageColumns` / `pageJoins` see it as
 * `list_page`. Read the result with `listPageOf`.
 */
export function listPageSql(input: {
  list: string; order: string; versionKeys: readonly string[]; limit: string; offset: string;
  pageColumns?: string; pageJoins?: string;
}): string {
  const keys = input.versionKeys.map(key => `list_rows.${key}::text`).join(", ");
  return `WITH list_rows AS (${input.list}),
    list_summary AS (
      SELECT count(*)::text AS list_total,
             count(*)::text || ':' || sum(hashtextextended(concat_ws('@', ${keys}), 0)::numeric)::text AS list_version
        FROM list_rows),
    list_page AS (
      SELECT paged.*, row_number() OVER (ORDER BY ${input.order}) AS list_position
        FROM (SELECT * FROM list_rows ORDER BY ${input.order} LIMIT ${input.limit} OFFSET ${input.offset}) paged)
    SELECT list_summary.list_total, list_summary.list_version, list_page.*${input.pageColumns ? `, ${input.pageColumns}` : ""}
      FROM list_summary
      LEFT JOIN list_page ON true
      ${input.pageJoins ?? ""}
     ORDER BY list_page.list_position`;
}

/** The rows `listPageSql` paged (its summary columns removed) and the list's total and version. */
export type ListPageRow<Row> = Row & { list_total: string; list_version: string | null; list_position: string | number | null };
export function listPageOf<Row>(rows: readonly ListPageRow<Row>[]): { rows: Row[]; total: number; list_version: string | null } {
  return {
    rows: rows
      .filter(row => row.list_position !== null)
      .map(({ list_total: _total, list_version: _version, list_position: _position, ...row }) => row as unknown as Row),
    total: Number(rows[0]?.list_total ?? 0),
    list_version: rows[0]?.list_version ?? null,
  };
}

export function countFromRow(row: { total?: unknown } | undefined): number {
  const total = row?.total;
  if (typeof total === "number") return total;
  if (typeof total === "string") return Number(total);
  return 0;
}
