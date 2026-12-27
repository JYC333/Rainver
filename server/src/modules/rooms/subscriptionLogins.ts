import { createHash } from "node:crypto";
import { HostUsageQuotaSchema, type HostUsageQuota, type SubscriptionQuotaWindow, type SubscriptionUsageLine, type ConversationQuotaDisplayWindow } from "@rainver/protocol";
import { contentWithheldSql } from "../access/contentAccessSql.js";
import { accountQuota, quotaDisplayWindows, subscriptionPoolId } from "../hosts/subscriptionUsage.js";
import type { Pool } from "../../db/pool.js";
import { accountLabelSql, installationNote, hasSubscriptionQuota, hasSubscriptionQuotaAdmission, hasSubscriptionRefusalAdmission } from "../hosts/capabilities.js";
import { refreshHostUsage } from "../hosts/usageService.js";
import { HttpError, objectValue, type Queryable } from "../routeUtils/common.js";
import { SUBSCRIPTION_QUOTA_EXHAUSTED } from "../runs/retryPolicy.js";
import { getRuntimeAdapterSpec } from "../runtimeAdapters/specs.js";
import { namedQuotaResetAt } from "../runtimeAdapters/quotaReset.js";

/**
 * Which subscription a Room Run spends, and what is known of its window
 * (`modules/rooms.md`, "Cost lines, by funding source" and "Subscription
 * quota gate").
 *
 * A subscription is a CLI login: one copy of a runtime on one host
 * (`host_runtime_usage`'s key). A Run spends it when it executes on that
 * copy's own login — not bound to a ModelProvider, which is priced instead —
 * and its host thread names the copy.
 */
export interface SubscriptionLogin {
  host_id: string;
  host_name: string;
  runtime_key: string;
  installation: string;
  /** The name of an added account; null for the copy's own login. */
  native_account_label?: string | null;
  agent_ids?: string[];
}

export interface QuotaReading {
  window: SubscriptionQuotaWindow | null;
  /** When this account was last read: the row's clock. */
  checked_at: string | null;
  /**
   * When the window above was measured. The row's clock is not the window's:
   * a finished Run reports the one window it was refused on and moves the
   * row (`mergeRunQuota`), so the row says "read now" while the other window
   * is as old as it was. Judging a window by the row's clock is how a stale
   * week looks freshly measured.
   */
  window_checked_at?: string | null;
  /** Every account window the reading holds, each with its own clock (`accountMeasuredSince`). */
  account_windows?: Array<{ resets_at: string | null; checked_at: string }>;
  /** Behind a refusal: the clock and the unreset window of the cached reading it overrules. */
  cache_checked_at?: string | null;
  measured?: SubscriptionQuotaWindow | null;
  /** A refusal can concern one model; it is not evidence that all models are full. */
  model_scoped?: boolean;
  refusal?: boolean;
  /**
   * The reset the refusal itself named, when it named one. It is the trusted
   * time, and a reading of another window never moves it.
   */
  refusal_resets_at?: string | null;
  /** The refusal's window ends at an estimate (`SESSION_WINDOW_MS`), not at a known reset. */
  reset_estimated?: boolean;
}

const ACCOUNT_LABEL = accountLabelSql("host.capabilities_json", "thread.runtime_key", "thread.runtime_installation");

/** A reading younger than this is used as it is; an older one is probed first. */
const QUOTA_READING_MAX_AGE_MS = 60_000;
/**
 * How long an admission waits for a probe. A probe can take the host's full
 * timeout (45 s), and an admission runs inside the transaction that commits
 * the turn: past this the cached reading decides, and the probe still lands
 * in the cache for the next one.
 */
const PROBE_DEADLINE_MS = 5_000;

export function loginKey(login: Pick<SubscriptionLogin, "host_id" | "runtime_key" | "installation">): string {
  return `${login.host_id}\u0000${login.runtime_key}\u0000${login.installation}`;
}

/** "Claude Code · Server", with the copy when it is not the machine's own. */
export function accountLabel(login: SubscriptionLogin): string {
  const runtime = getRuntimeAdapterSpec(login.runtime_key)?.display_name ?? login.runtime_key;
  const note = installationNote(login.installation, login.native_account_label);
  return `${runtime} · ${login.host_name}${note ? ` (${note})` : ""}`;
}

/**
 * The native login eligible for quota admission and recovery. Returns null
 * for display-only runtimes, provider-bound Runs and Runs without a host thread.
 */
export async function subscriptionLoginOfRun(db: Queryable, spaceId: string, runId: string): Promise<SubscriptionLogin | null> {
  const login = await nativeLoginOfRun(db, spaceId, runId);
  return login && hasSubscriptionQuotaAdmission(login.runtime_key) ? login : null;
}

/** The native login a Run spends, on any runtime; null for provider-bound Runs and Runs without a host thread. */
export async function nativeLoginOfRun(db: Queryable, spaceId: string, runId: string): Promise<SubscriptionLogin | null> {
  const row = (await db.query<SubscriptionLogin & { provider_bound: boolean }>(
    `SELECT thread.execution_host_id AS host_id, host.name AS host_name, thread.runtime_key,
            thread.runtime_installation AS installation, ${ACCOUNT_LABEL} AS native_account_label,
            (NULLIF(run.model_override_json->'conversation_backend'->>'model_provider_id', '') IS NOT NULL
              OR run.model_provider_id IS NOT NULL) AS provider_bound
       FROM runs run
       JOIN host_threads thread ON thread.id = run.host_task_thread_id
       JOIN hosts host ON host.id = thread.execution_host_id
      WHERE run.space_id = $1 AND run.id = $2`,
    [spaceId, runId],
  )).rows[0];
  if (!row || row.provider_bound) return null;
  const { provider_bound: _bound, ...login } = row;
  return login;
}

/** "Resets 2026-09-24T19:40:00.000Z" → the ISO time; null for a reset the vendor gave as prose. */
export function resetsAtOf(text: string | null | undefined): string | null {
  if (!text) return null;
  const parsed = Date.parse(text.replace(/^\s*resets\s+/i, "").trim());
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * The fuller of a login's windows. On a tie the later (or unknown) reset
 * decides. Admission supplies its clock to ignore windows already reset;
 * the cached display and refusal evidence retain the original reading.
 */
export function fullerWindow(quota: HostUsageQuota | null | undefined, now?: Date): SubscriptionQuotaWindow | null {
  if (!quota?.available) return null;
  quota = accountQuota(quota);
  let session = quota.session_pct === null
    ? null
    : { kind: "session" as const, utilization: clampPct(quota.session_pct), resets_at: resetsAtOf(quota.session_resets) };
  let week = quota.week_pct === null
    ? null
    : { kind: "week" as const, utilization: clampPct(quota.week_pct), resets_at: resetsAtOf(quota.week_resets) };
  if (now) {
    if (session?.resets_at && Date.parse(session.resets_at) <= now.getTime()) session = null;
    if (week?.resets_at && Date.parse(week.resets_at) <= now.getTime()) week = null;
  }
  if (!session) return week;
  if (!week) return session;
  if (week.utilization === session.utilization) {
    const resetTime = (window: SubscriptionQuotaWindow) => window.resets_at ? Date.parse(window.resets_at) : Infinity;
    return resetTime(week) >= resetTime(session) ? week : session;
  }
  return week.utilization >= session.utilization ? week : session;
}

/** The latest cached reading of a login; nothing is asked of the host. */
export async function cachedQuotaReading(db: Queryable, login: SubscriptionLogin): Promise<QuotaReading> {
  return quotaReading(await cachedQuota(db, login));
}

/**
 * The latest cached reading of a login, with an opaque key for the login and
 * the account it currently reads (the Usage page's pool identity). A
 * conversation's client keys a person's dismissal of a warning by it, so a
 * different account on the same copy is a different key. Host-scoped and
 * hashed: it names no account and does not match the same account on another
 * Host. pool_key separately allows grouping only inside the given Space and
 * conversation; without that scope it stays copy-local. Nothing probes the host.
 */
export async function cachedLoginReading(db: Queryable, login: SubscriptionLogin, groupScope?:{spaceId:string;sessionId:string}): Promise<QuotaReading & { login_key: string; pool_key:string; windows:Array<SubscriptionQuotaWindow & {checked_at:string|null}>; display_windows:ConversationQuotaDisplayWindow[] }> {
  const cached = await cachedQuota(db, login);
  const account = HostUsageQuotaSchema.shape.account.safeParse(cached?.quota_json?.account).data ?? null;
  const pool = subscriptionPoolId(login.host_id, login.runtime_key, login.installation, account);
  const key = createHash("sha256")
    .update(JSON.stringify(["conversation-quota-login", login.host_id, login.runtime_key, login.installation, pool]))
    .digest("hex").slice(0, 24);
  const quota=cached ? accountQuota(cached.quota_json) : null;
  const windows:Array<SubscriptionQuotaWindow & {checked_at:string|null}>=[];
  for(const kind of ['session','week'] as const){
    const pct=kind==='session'?quota?.session_pct:quota?.week_pct;
    if(typeof pct!=='number')continue;
    const id=kind==='session'?'five_hour':'seven_day';
    windows.push({kind,utilization:clampPct(pct),resets_at:resetsAtOf(kind==='session'?quota?.session_resets:quota?.week_resets),checked_at:cached?quota?.window_checked_at?.[id]??iso(cached.checked_at):null});
  }
  const display_windows = cached ? quotaDisplayWindows(login.runtime_key, cached.quota_json, iso(cached.checked_at)) : [];
  return { display_windows, ...quotaReading(cached), login_key: key, pool_key:createHash('sha256').update(JSON.stringify(['conversation-quota-pool',groupScope?.spaceId??key,groupScope?.sessionId??key,pool])).digest('hex').slice(0,24), windows };
}

interface CachedQuota {
  quota_json: HostUsageQuota;
  checked_at: unknown;
}

async function cachedQuota(db: Queryable, login: SubscriptionLogin): Promise<CachedQuota | undefined> {
  return (await db.query<CachedQuota>(
    `SELECT quota_json, checked_at FROM host_runtime_usage
      WHERE host_id = $1 AND runtime_key = $2 AND installation = $3`,
    [login.host_id, login.runtime_key, login.installation],
  )).rows[0];
}

function quotaReading(row: CachedQuota | undefined, now?: Date): QuotaReading {
  if (!row) return { window: null, checked_at: null };
  const window = fullerWindow(row.quota_json, now);
  const rowCheckedAt = iso(row.checked_at);
  const quota = accountQuota(row.quota_json);
  return { window, checked_at: rowCheckedAt,
    ...(window ? {
      window_checked_at: windowClock(quota, window.kind, rowCheckedAt),
      account_windows: ([["session", quota.session_pct, quota.session_resets], ["week", quota.week_pct, quota.week_resets]] as const)
        .filter(([, pct]) => pct !== null)
        .map(([kind, , resets]) => ({ resets_at: resetsAtOf(resets), checked_at: windowClock(quota, kind, rowCheckedAt) })),
    } : {}),
    ...(row.quota_json.windows?.some(w => w.scope === "model" || w.scope === "family" || /^(gemini|3p)-|^seven_day_(?!oauth_apps$)/.test(w.id)) ? { model_scoped: true } : {}),
  };
}

/**
 * The clock of one account window. The row's clock is not the window's: a
 * finished Run reports the window it was refused on and moves the row
 * (`mergeRunQuota`), so the row says "read now" while the other window is
 * still as old as it was.
 */
function windowClock(quota: HostUsageQuota, kind: SubscriptionQuotaWindow["kind"], fallback: string): string {
  const clocks = quota.window_checked_at;
  if (clocks) {
    for (const id of kind === "session" ? ["five_hour", "session"] : ["seven_day", "week"]) {
      const at = clocks[id];
      if (at) return iso(at);
    }
  }
  return fallback;
}

/**
 * Whether a reading speaks for the whole account since a refusal at `since`:
 * each window was measured after it, or has reset after it. A refusal seldom
 * says which window it meant, so one window's newer number (`mergeRunQuota`)
 * proves nothing about the other.
 */
export function accountMeasuredSince(reading: QuotaReading, since: string, now: Date): boolean {
  if (!reading.window) return false;
  const refused = Date.parse(since);
  return (reading.account_windows ?? [{ resets_at: null, checked_at: reading.window_checked_at ?? reading.checked_at ?? "" }])
    .every(({ resets_at, checked_at }) => {
      const resets = resets_at ? Date.parse(resets_at) : Number.NaN;
      return Date.parse(checked_at) > refused || (resets > refused && resets <= now.getTime());
    });
}

/** A vendor's shorter window: how long a refusal is taken to last when no reading says when it resets. */
const SESSION_WINDOW_MS = 5 * 3600_000;

/**
 * A CLI refusal: when it happened, and the reset time the refusal itself
 * named. The named time is the trusted one — it is what that very attempt
 * was told — while a reading only says how much of an account window is used.
 */
export interface RefusalEvidence {
  /** When the refusal happened: the attempt that refused, and its own end. */
  refused_at: string;
  /** The reset time the refusal named, when it named a parsable one. */
  resets_at: string | null;
  /** The vendor's own words, kept so a record with only text can still be read. */
  message: string | null;
}

interface RefusalRow {
  refused_at: unknown;
  attempt_error_json: unknown;
  run_error_json: unknown;
  run_error_message: string | null;
  /** Of a Run that nobody is shown: what the CLI said may repeat what it was sent, so only its times are given. */
  withheld?: boolean;
}

/**
 * The refusal a row records.
 *
 * The attempt carries it, not the Run. A Run the Supervisor requeued says
 * only that a retry was scheduled (`runs/repository.ts`, `requeueRunForRetry`)
 * — its own `error_json` and `error_message` no longer hold the refusal —
 * while the attempt that was refused still holds what the CLI said and when
 * it said it. A record written before attempts carried the failure (or a Run
 * that never got one) is read from the Run row instead.
 */
function refusalEvidenceOf(row: RefusalRow, runtimeKey: string | null): RefusalEvidence | null {
  if (!row.refused_at) return null;
  const attempt = objectValue(objectValue(row.attempt_error_json).runtime_failure);
  const runFailure = objectValue(objectValue(row.run_error_json).runtime_failure);
  const failure = Object.keys(attempt).length > 0 ? attempt : runFailure;
  const message = typeof failure.message === "string" && failure.message.trim()
    ? failure.message
    : (row.run_error_message?.trim() ? row.run_error_message : null);
  const refusedAt = iso(row.refused_at);
  return {
    refused_at: refusedAt,
    // The refusal's own words are read against the refusal's own clock: a
    // vendor that said "resets 3pm" named that afternoon, and reading it
    // again tomorrow must not name tomorrow afternoon.
    resets_at: namedQuotaResetAt(runtimeKey, message, failure.resets_at, new Date(refusedAt)),
    message: row.withheld ? null : message,
  };
}

/** The CLI's latest refusal on this login for an exhausted subscription, within a week. */
async function latestRefusalEvidence(
  db: Queryable,
  login: SubscriptionLogin,
): Promise<RefusalEvidence | null> {
  const row = (await db.query<RefusalRow>(
    `SELECT COALESCE(refusal.ended_at, run.ended_at, run.updated_at) AS refused_at,
            refusal.error_json AS attempt_error_json,
            run.error_json AS run_error_json,
            run.error_message AS run_error_message, ${contentWithheldSql("run", "run")} AS withheld
       FROM host_threads thread
       JOIN runs run ON run.host_task_thread_id = thread.id
       LEFT JOIN LATERAL (
         SELECT attempt.ended_at, attempt.error_json
           FROM run_attempts attempt
          WHERE attempt.space_id = run.space_id AND attempt.run_id = run.id
            AND attempt.error_code = $4
            AND attempt.ended_at IS NOT NULL
            -- A Run moved to another account was refused on the one it left.
            AND COALESCE(attempt.error_json->'quota_login'->>'installation', thread.runtime_installation) = $3
          ORDER BY attempt.ended_at DESC
          LIMIT 1
       ) refusal ON true
      WHERE thread.execution_host_id = $1 AND thread.runtime_key = $2
        AND (refusal.ended_at IS NOT NULL OR (run.status = 'failed' AND run.error_json->>'error_code' = $4 AND thread.runtime_installation = $3))
        AND COALESCE(refusal.ended_at, run.ended_at, run.updated_at) > now() - interval '7 days'
      ORDER BY COALESCE(refusal.ended_at, run.ended_at, run.updated_at) DESC
      LIMIT 1`,
    [login.host_id, login.runtime_key, login.installation, SUBSCRIPTION_QUOTA_EXHAUSTED],
  )).rows[0];
  return row ? refusalEvidenceOf(row, login.runtime_key) : null;
}

/**
 * The refusal one Run recorded, read from the attempt that refused. Used
 * where the Run itself is known: the Supervisor parking it, and a
 * discussion's close-out naming the window that was refused.
 */
export async function refusalEvidenceOfRun(db: Queryable, spaceId: string, runId: string): Promise<RefusalEvidence | null> {
  const row = (await db.query<RefusalRow & { runtime_key: string | null }>(
    `SELECT COALESCE(refusal.ended_at, run.ended_at, run.updated_at) AS refused_at,
            refusal.error_json AS attempt_error_json,
            run.error_json AS run_error_json,
            run.error_message AS run_error_message,
            run.runtime_key
       FROM runs run
       LEFT JOIN LATERAL (
         SELECT attempt.ended_at, attempt.error_json
           FROM run_attempts attempt
          WHERE attempt.space_id = run.space_id AND attempt.run_id = run.id
            AND attempt.error_code = $3
            AND attempt.ended_at IS NOT NULL
          ORDER BY attempt.ended_at DESC
          LIMIT 1
       ) refusal ON true
      WHERE run.space_id = $1 AND run.id = $2
        AND (refusal.ended_at IS NOT NULL OR run.error_json->>'error_code' = $3)`,
    [spaceId, runId, SUBSCRIPTION_QUOTA_EXHAUSTED],
  )).rows[0];
  return row ? refusalEvidenceOf(row, row.runtime_key) : null;
}

/**
 * The window a CLI refusal at `refusedAt` says is full, and until when.
 *
 * The refusal's own reset time (`refusalResetsAt`) is the trusted one: it
 * is what that very attempt was told. A reading's window reset counts only
 * when that window was itself full — a long window that is not exhausted
 * says nothing about when the refused short window recovers, and must not
 * postpone the recheck by days. With neither, the refusal holds one short
 * window, so a login nothing could read again is not held past the window
 * it was refused in. Null when a reading taken after the refusal shows the
 * window no longer full, or the refusal's window has since reset.
 */
export function refusedWindow(
  reading: QuotaReading,
  refusedAt: string,
  now: Date = new Date(),
  refusalResetsAt: string | null = null,
): SubscriptionQuotaWindow | null {
  const refused = Date.parse(refusedAt);
  // Only a readable reading can say the window is no longer full: an
  // unreadable probe is recorded too, and says nothing.
  if (reading.window && reading.window.utilization < 100 && accountMeasuredSince(reading, refusedAt, now)) return null;
  const measured = reading.window;
  // A measured window constrains the hold only when it is itself full.
  const measuredResets = measured && measured.utilization >= 100 && measured.resets_at
    && Date.parse(measured.resets_at) > refused ? measured.resets_at : null;
  const trusted = refusalResetsAt && Date.parse(refusalResetsAt) > refused ? refusalResetsAt : null;
  // Both are real limits: the later of them is when the account runs again.
  const resetsAt = trusted && measuredResets
    ? (Date.parse(trusted) > Date.parse(measuredResets) ? trusted : measuredResets)
    : trusted ?? measuredResets ?? new Date(refused + SESSION_WINDOW_MS).toISOString();
  if (Date.parse(resetsAt) <= now.getTime()) return null;
  return { kind: resetsAt === measuredResets ? measured!.kind : "session", utilization: 100, resets_at: resetsAt };
}

/** What is known of one login's window at an admission. */
export interface QuotaSource {
  read(db: Queryable, login: SubscriptionLogin, now?: Date): Promise<QuotaReading>;
}

/**
 * The cache, probed through the host (`usage_probe`) when the reading is
 * older than a minute, and overruled by a CLI refusal that came after it.
 * The probe writes through `pool`, never through the admission's own
 * transaction: it may outlive that transaction.
 */
export function liveQuotaSource(pool: Pool | null, options: { probeDeadlineMs?: number } = {}): QuotaSource {
  const deadline = options.probeDeadlineMs ?? PROBE_DEADLINE_MS;
  return {
    async read(db, login, now = new Date()) {
      let cached = await cachedQuota(db, login);
      const age = cached ? now.getTime() - Date.parse(iso(cached.checked_at)) : Number.POSITIVE_INFINITY;
      if (pool && age > QUOTA_READING_MAX_AGE_MS) {
        // A transient failure comes back as the readable cached number with
        // its original clock (`usageFailureEndsReading`); an unreadable row
        // only comes back when the login really ended (or nothing was ever
        // readable), and then the old number must not stand in for it. A
        // login change during the probe (409) superseded this cache: read
        // what is there now rather than the number from before it.
        const probe = refreshHostUsage(pool, login.host_id, login.runtime_key, login.installation)
          .then((row): CachedQuota | "superseded" => ({ quota_json: row.quota, checked_at: row.checked_at }))
          .catch((error: unknown) => error instanceof HttpError && error.statusCode === 409 ? "superseded" as const : null);
        const probed = await Promise.race([probe, sleep(deadline).then(() => null)]);
        // A probe past its deadline, or a host that failed outright, says
        // nothing about the window; the cached number stays the best there is.
        if (probed) cached = probed === "superseded" ? await cachedQuota(db, login) : probed;
      }
      return judgedReading(db, login, cached, now);
    },
  };
}

/** What is already on record for a login — the cached reading and the CLI's refusals. Never asks the host. */
export async function recordedQuotaReading(db: Queryable, login: SubscriptionLogin, now: Date): Promise<QuotaReading> {
  return judgedReading(db, login, await cachedQuota(db, login), now);
}

/** A cached reading, overruled by a CLI refusal it does not answer. */
async function judgedReading(db: Queryable, login: SubscriptionLogin, cached: CachedQuota | undefined, now: Date): Promise<QuotaReading> {
  const reading = quotaReading(cached);
  const current = quotaReading(cached, now);
  // Display-only meters report measured usage. Runtimes admitted on readings
  // only (Antigravity) and other model-scoped refusals stay with the
  // interrupted Run.
  const evidence = !hasSubscriptionRefusalAdmission(login.runtime_key) || reading.model_scoped
    ? null : await latestRefusalEvidence(db, login);
  // Measurements taken after the refusal answer it: a full window by its own
  // clock, anything lower only when it covers the whole account.
  if (!evidence || (current.window && (current.window.utilization >= 100
    ? Date.parse(current.window_checked_at!) > Date.parse(evidence.refused_at)
    : accountMeasuredSince(current, evidence.refused_at, now)))) return current;
  const refused = refusedWindow(reading, evidence.refused_at, now, evidence.resets_at);
  if (!refused) return current;
  // The refusal is the evidence behind this window, so its clock is the
  // reading's; the cached reading's own clock and window travel with it.
  return {
    window: refused, checked_at: evidence.refused_at, refusal: true, refusal_resets_at: evidence.resets_at,
    reset_estimated: Date.parse(refused.resets_at!) === Date.parse(evidence.refused_at) + SESSION_WINDOW_MS,
    measured: current.window,
    ...(reading.checked_at ? { cache_checked_at: reading.checked_at } : {}),
  };
}

/**
 * A discussion's cost lines by subscription: every login its Runs spent
 * (Runs bound to a ModelProvider are priced and counted in money instead),
 * the tokens spent there, and the account's latest window.
 */
export async function discussionSubscriptionUsage(db: Queryable, spaceId: string, discussionId: string): Promise<SubscriptionUsageLine[]> {
  const rows = (await db.query<SubscriptionLogin & { tokens: string }>(
    `SELECT thread.execution_host_id AS host_id, host.name AS host_name, thread.runtime_key,
            thread.runtime_installation AS installation, ${ACCOUNT_LABEL} AS native_account_label,
            COALESCE(sum(COALESCE(event.total_tokens, event.input_tokens + event.output_tokens + event.cache_creation_input_tokens
              + event.cache_read_input_tokens + event.reasoning_tokens)), 0)::text AS tokens
       FROM runs run
       JOIN agent_run_groups grp ON grp.space_id = run.space_id AND grp.id = run.run_group_id
       JOIN host_threads thread ON thread.id = run.host_task_thread_id
       JOIN hosts host ON host.id = thread.execution_host_id
       LEFT JOIN token_usage_events event
         ON event.space_id = run.space_id AND event.run_id = run.id AND event.provider_id IS NULL
      WHERE run.space_id = $1 AND grp.discussion_id = $2
        AND NULLIF(run.model_override_json->'conversation_backend'->>'model_provider_id', '') IS NULL
        AND run.model_provider_id IS NULL
      GROUP BY thread.execution_host_id, host.id, host.name, thread.runtime_key, thread.runtime_installation
      ORDER BY host.name, thread.runtime_key, thread.runtime_installation`,
    [spaceId, discussionId],
  )).rows;
  const lines: SubscriptionUsageLine[] = [];
  for (const row of rows) {
    if (!hasSubscriptionQuota(row.runtime_key)) continue;
    const { tokens, ...login } = row;
    lines.push({
      account_label: accountLabel(login),
      tokens: Number(tokens),
      window: (await cachedQuotaReading(db, login)).window,
    });
  }
  return lines;
}

/** Every login a conversation's Agents run on, from its host threads. */
export async function conversationSubscriptionLogins(db: Queryable, spaceId: string, sessionId: string): Promise<SubscriptionLogin[]> {
  const rows = (await db.query<SubscriptionLogin>(
    `SELECT thread.execution_host_id AS host_id, host.name AS host_name, thread.runtime_key,
            thread.runtime_installation AS installation, ${ACCOUNT_LABEL} AS native_account_label, COALESCE(array_agg(DISTINCT thread.agent_id) FILTER (WHERE thread.agent_id IS NOT NULL),ARRAY[]::varchar[]) AS agent_ids
       FROM host_threads thread
       JOIN hosts host ON host.id = thread.execution_host_id
      WHERE thread.space_id = $1 AND thread.session_id = $2 AND thread.container_kind = 'conversation'
        AND thread.status IN ('active', 'session_reset')
        AND NOT EXISTS (SELECT 1 FROM runs run WHERE run.id=thread.last_run_id AND (run.model_provider_id IS NOT NULL OR NULLIF(run.model_override_json->'conversation_backend'->>'model_provider_id','') IS NOT NULL))
      GROUP BY thread.execution_host_id,host.id,host.name,thread.runtime_key,thread.runtime_installation
      ORDER BY host.name, thread.runtime_key, thread.runtime_installation`,
    [spaceId, sessionId],
  )).rows;
  return rows.filter((row) => hasSubscriptionQuota(row.runtime_key));
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
