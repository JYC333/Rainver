import { createHash } from "node:crypto";
import { HostUsageQuotaSchema, subscriptionUsageProbe, type HostUsageQuota, type SubscriptionQuotaWindow, type SubscriptionUsageLine, type ConversationQuotaDisplayWindow } from "@rainver/protocol";
import { accountQuota, quotaWindows, subscriptionPoolId } from "../hosts/subscriptionUsage.js";
import type { Pool } from "../../db/pool.js";
import { hasSubscriptionQuota, hasSubscriptionQuotaAdmission, hasSubscriptionRefusalAdmission } from "../hosts/capabilities.js";
import { refreshHostUsage } from "../hosts/usageService.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { SUBSCRIPTION_QUOTA_EXHAUSTED } from "../runs/retryPolicy.js";
import { getRuntimeAdapterSpec } from "../runtimeAdapters/specs.js";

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
  agent_ids?: string[];
}

export interface QuotaReading {
  window: SubscriptionQuotaWindow | null;
  checked_at: string | null;
  /** A refusal can concern one model; it is not evidence that all models are full. */
  model_scoped?: boolean;
  refusal?: boolean;
}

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
  return `${runtime} · ${login.host_name}${login.installation === "own" ? "" : ` (${login.installation})`}`;
}

/**
 * The native login eligible for quota admission and recovery. Returns null
 * for display-only runtimes, provider-bound Runs and Runs without a host thread.
 */
export async function subscriptionLoginOfRun(db: Queryable, spaceId: string, runId: string): Promise<SubscriptionLogin | null> {
  const row = (await db.query<SubscriptionLogin & { provider_bound: boolean }>(
    `SELECT thread.execution_host_id AS host_id, host.name AS host_name, thread.runtime_key,
            thread.runtime_installation AS installation,
            (NULLIF(run.model_override_json->'conversation_backend'->>'model_provider_id', '') IS NOT NULL
              OR run.model_provider_id IS NOT NULL) AS provider_bound
       FROM runs run
       JOIN host_threads thread ON thread.id = run.host_task_thread_id
       JOIN hosts host ON host.id = thread.execution_host_id
      WHERE run.space_id = $1 AND run.id = $2`,
    [spaceId, runId],
  )).rows[0];
  if (!row || row.provider_bound || !hasSubscriptionQuotaAdmission(row.runtime_key)) return null;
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
  const antigravity=account?.product==='antigravity'||subscriptionUsageProbe(login.runtime_key)?.billing_product==='antigravity';
  const display_windows:ConversationQuotaDisplayWindow[] = cached?.quota_json.available ? quotaWindows(cached.quota_json).filter(window=>window.id.length>0).slice(0,64).map(window => ({
    id:window.id, label:window.label||window.id,
    ...(window.starts_at ? { starts_at: window.starts_at } : {}),
    group:antigravity&&/^gemini-/.test(window.id)?'native':antigravity&&/^3p-/.test(window.id)?'third_party':window.scope==='model'||window.scope==='family'?'other':'account',
    utilization:window.used_pct===null?null:clampPct(window.used_pct), resets:window.resets?.slice(0,512)??null,
    checked_at:cached.quota_json.window_checked_at?.[window.id]??iso(cached.checked_at),
  })) : [];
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
  return { window: fullerWindow(row.quota_json, now), checked_at: iso(row.checked_at),
    ...(row.quota_json.windows?.some(w => w.scope === "model" || w.scope === "family" || /^(gemini|3p)-|^seven_day_(?!oauth_apps$)/.test(w.id)) ? { model_scoped: true } : {}),
  };
}

/** A vendor's shorter window: how long a refusal is taken to last when no reading says when it resets. */
const SESSION_WINDOW_MS = 5 * 3600_000;

/**
 * When the CLI last refused a Run on this login for an exhausted
 * subscription, after `since` (the reading's time) and within a week.
 */
async function latestRefusalAt(db: Queryable, login: SubscriptionLogin, since: string | null): Promise<string | null> {
  const row = (await db.query<{ refused_at: unknown }>(
    `SELECT max(COALESCE(refusal.refused_at, run.updated_at)) AS refused_at
       FROM host_threads thread
       JOIN runs run ON run.host_task_thread_id = thread.id
       LEFT JOIN LATERAL (
         SELECT max(attempt.ended_at) AS refused_at FROM run_attempts attempt
          WHERE attempt.space_id = run.space_id AND attempt.run_id = run.id AND attempt.error_code = $4
       ) refusal ON true
      WHERE thread.execution_host_id = $1 AND thread.runtime_key = $2 AND thread.runtime_installation = $3
        AND ((run.status = 'failed' AND run.error_json->>'error_code' = $4) OR refusal.refused_at IS NOT NULL)
        AND ($5::timestamptz IS NULL OR COALESCE(refusal.refused_at, run.updated_at) > $5::timestamptz)
        AND COALESCE(refusal.refused_at, run.updated_at) > now() - interval '7 days'`,
    [login.host_id, login.runtime_key, login.installation, SUBSCRIPTION_QUOTA_EXHAUSTED, since],
  )).rows[0];
  return row?.refused_at ? iso(row.refused_at) : null;
}

/**
 * The window a CLI refusal at `refusedAt` says is full, and until when: the
 * reading's own reset when it comes after the refusal, otherwise one
 * session window from the refusal — so a login nothing could read again is
 * not held past the window it was refused in. Null when a reading taken
 * after the refusal shows the window no longer full, or the refusal's
 * window has since reset.
 */
export function refusedWindow(reading: QuotaReading, refusedAt: string, now: Date = new Date()): SubscriptionQuotaWindow | null {
  const refused = Date.parse(refusedAt);
  // Only a readable reading can say the window is no longer full: an
  // unreadable probe is recorded too, and says nothing.
  const readAfter = reading.window !== null && reading.checked_at !== null && Date.parse(reading.checked_at) > refused;
  if (readAfter && reading.window!.utilization < 100) return null;
  const readingResets = reading.window?.resets_at && Date.parse(reading.window.resets_at) > refused ? reading.window.resets_at : null;
  const resetsAt = readingResets ?? new Date(refused + SESSION_WINDOW_MS).toISOString();
  if (Date.parse(resetsAt) <= now.getTime()) return null;
  return { kind: readingResets ? reading.window!.kind : "session", utilization: 100, resets_at: resetsAt };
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
      let reading = quotaReading(cached);
      const age = reading.checked_at ? now.getTime() - Date.parse(reading.checked_at) : Number.POSITIVE_INFINITY;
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
        if (probed) {
          cached = probed === "superseded" ? await cachedQuota(db, login) : probed;
          reading = quotaReading(cached);
        }
      }
      // Display-only meters report measured usage. Runtimes admitted on
      // readings only (Antigravity) and other model-scoped refusals stay
      // with the interrupted Run.
      const refusedAt = !hasSubscriptionRefusalAdmission(login.runtime_key) || reading.model_scoped
        ? null : await latestRefusalAt(db, login, reading.window ? reading.checked_at : null);
      const refused = refusedAt ? refusedWindow(reading, refusedAt, now) : null;
      // The refusal is the evidence behind this window. Keeping the older
      // probe's timestamp would make recovery ignore a later refusal when
      // deciding whether a previously reported reset is still trustworthy.
      return refused ? { window: refused, checked_at: refusedAt, refusal: true } : quotaReading(cached, now);
    },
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
            thread.runtime_installation AS installation,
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
      GROUP BY thread.execution_host_id, host.name, thread.runtime_key, thread.runtime_installation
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
            thread.runtime_installation AS installation, COALESCE(array_agg(DISTINCT thread.agent_id) FILTER (WHERE thread.agent_id IS NOT NULL),ARRAY[]::varchar[]) AS agent_ids
       FROM host_threads thread
       JOIN hosts host ON host.id = thread.execution_host_id
      WHERE thread.space_id = $1 AND thread.session_id = $2 AND thread.container_kind = 'conversation'
        AND thread.status IN ('active', 'session_reset')
        AND NOT EXISTS (SELECT 1 FROM runs run WHERE run.id=thread.last_run_id AND (run.model_provider_id IS NOT NULL OR NULLIF(run.model_override_json->'conversation_backend'->>'model_provider_id','') IS NOT NULL))
      GROUP BY thread.execution_host_id,host.name,thread.runtime_key,thread.runtime_installation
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
