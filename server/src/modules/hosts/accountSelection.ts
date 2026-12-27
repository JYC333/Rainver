import {
  ACCOUNT_VERIFICATION_REQUIRED, baseInstallation, HostUsageQuotaSchema,
  type CliAutoAccountChoice, type ConversationAccountProblem, type ConversationQuotaDisplayWindow, type HostUsageQuota, type RuntimeInstallation,
} from "@rainver/protocol";
import { objectValue, type Queryable } from "../routeUtils/common.js";
import { runModelSelection } from "../runs/runModelSelection.js";
import { SUBSCRIPTION_QUOTA_EXHAUSTED } from "../runs/retryPolicy.js";
import { getRuntimeAdapterSpec } from "../runtimeAdapters/specs.js";
import { namedQuotaResetAt } from "../runtimeAdapters/quotaReset.js";
import { hostInstallationAvailability } from "../sessions/executionRuntimeAvailability.js";
import { accountRef, type ConversationAgent } from "../sessions/accountChoice.js";
import { hostInstallationOptions, listedNativeModels, nativeAccountProblemCode, normalizeHostCapabilities } from "./capabilities.js";
import { accountQuota, quotaDisplayWindows } from "./subscriptionUsage.js";

/**
 * Which of the accounts a person ticked a conversation's next turn uses
 * (`modules/rooms.md`, "Conversation accounts"). A prompt cache belongs to one
 * account, so a move buys the whole context again: a conversation stays while
 * its cache is warm, and accounts are evened out by where new and cooled
 * conversations go. Only recorded readings are used; nothing probes a Host.
 */
export type PoolGroup = "account" | "native" | "third_party";

/** Used share assumed for an account nothing has been read of. */
const UNKNOWN_USED_PCT = 50;
/** A cooled conversation moves only for this much more room, so two similar accounts do not alternate. */
const BALANCE_GAP_PCT = 20;
/** What one more conversation already working on an account counts for, while its reading lags behind. */
const BUSY_PCT = 5;
/** A runtime whose cache lifetime is unknown is taken to stay warm this long: a needless move costs more than a late one. */
const UNKNOWN_CACHE_MS = 60 * 60_000;
/** How long a refusal that named no reset is believed. */
const REFUSAL_MS = 5 * 3600_000;

/** Which separately metered allowance a model spends on this runtime. */
export function modelPoolGroup(runtimeKey: string, model: string | null | undefined): PoolGroup {
  if (runtimeKey === "acp_antigravity_acp") return /claude|gpt|opus|sonnet|haiku/iu.test(model ?? "") ? "third_party" : "native";
  if (runtimeKey === "acp_cursor") return !model || /^(default|auto|composer|cursor)/iu.test(model) ? "native" : "third_party";
  return "account";
}

function poolOfWindow(id: string): PoolGroup {
  if (/^gemini-/u.test(id) || id === "cursor_own_models") return "native";
  return /^3p-/u.test(id) || id === "cursor_other_models" ? "third_party" : "account";
}

const resetMs = (text: string | null | undefined) => Date.parse((text ?? "").replace(/^\s*resets\s+/iu, "").trim());

interface PoolWindow { group: PoolGroup; model: string | null; used: number; resets_at: string | null; reset: boolean; checked_at: string | null }

function poolWindows(quota: HostUsageQuota | null, checkedAt: string | null, now: Date): PoolWindow[] {
  if (!quota?.available) return [];
  const account = accountQuota(quota);
  const clock = (...ids: string[]) => ids.map(id => quota.window_checked_at?.[id]).find(Boolean) ?? checkedAt;
  const window = (group: PoolGroup, used: number | null, resets: string | null, checked: string | null, model: string | null = null): PoolWindow[] => {
    if (used === null) return [];
    const at = resetMs(resets);
    return [{ group, model, used: Math.max(0, Math.min(100, used)), checked_at: checked,
      resets_at: Number.isFinite(at) ? new Date(at).toISOString() : null, reset: Number.isFinite(at) && at <= now.getTime() }];
  };
  const named = quota.windows ?? [];
  const pools = named.filter(entry => poolOfWindow(entry.id) !== "account")
    .flatMap(entry => window(poolOfWindow(entry.id), entry.used_pct, entry.resets, clock(entry.id)));
  return [
    ...pools,
    // A runtime that reports its allowances apart is not judged by their sum as well.
    ...(pools.length ? [] : [
      ...window("account", account.session_pct, account.session_resets, clock("five_hour", "session")),
      ...window("account", account.week_pct, account.week_resets, clock("seven_day", "week")),
      ...named.filter(entry => entry.scope !== "model" && entry.scope !== "family" && !/^(five_hour|session|seven_day|week)(_|$)/u.test(entry.id))
        .flatMap(entry => window("account", entry.used_pct, entry.resets, clock(entry.id))),
    ]),
    // `seven_day_opus` is spent by that model alone.
    ...named.flatMap(entry => {
      const model = /^seven_day_(?!oauth_apps$)(.+)$/u.exec(entry.id)?.[1];
      return model ? window("account", entry.used_pct, entry.resets, clock(entry.id), model) : [];
    }),
  ];
}

const fullest = (windows: PoolWindow[]) => windows.filter(window => !window.reset).sort((a, b) => b.used - a.used)[0] ?? null;

/** What the allowance this model spends stands at. Every window reset since the reading means it starts again at zero. */
export function modelUsage(
  runtimeKey: string, quota: HostUsageQuota | null, model: string | null, now: Date, checkedAt: string | null = null,
): { used: number | null; resets_at: string | null; checked_at: string | null } {
  const group = modelPoolGroup(runtimeKey, model);
  const all = poolWindows(quota, checkedAt, now);
  const pool = all.some(window => window.group === group) ? group : "account";
  const windows = all.filter(window => window.group === pool && (window.model === null || (model ?? "").toLowerCase().includes(window.model)));
  const window = fullest(windows);
  // The oldest clock: a reading answers for the pool only as far back as its stalest window.
  const checked = windows.map(entry => entry.checked_at).filter((at): at is string => Boolean(at)).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
  return { used: window ? window.used : windows.length ? 0 : null, resets_at: window?.resets_at ?? null, checked_at: checked };
}

export interface AccountState {
  ref: string;
  installation: string;
  usable: boolean;
  /** Lists the model the person chose here; true where that cannot be told. */
  offers_model: boolean;
  used: number | null;
  resets_at: string | null;
  /** Other conversations that ran on it within the hour. */
  busy: number;
  /** When this conversation's Agent last ran on it. */
  last_used_at: string | null;
}

/**
 * The account the next turn uses. `current` when nothing speaks for a move.
 * An account without the chosen model is no candidate, however much room it
 * has, and a warm cache does not hold a conversation on it. An account that is
 * no longer ticked is never the answer: where no ticked one offers the model,
 * the turn goes to a ticked one and says there that it cannot run it.
 */
export function decideAccount(input: {
  choice: CliAutoAccountChoice; accounts: readonly AccountState[]; current: string; warm: boolean;
}): string {
  const { choice, current } = input;
  const newMax = Math.min(choice.new_max_pct, choice.keep_max_pct);
  const used = (account: AccountState) => account.used ?? UNKNOWN_USED_PCT;
  const load = (account: AccountState) => used(account) + BUSY_PCT * account.busy;
  const usedAt = (account: AccountState) => account.last_used_at ? Date.parse(account.last_used_at) : 0;
  const ticked = choice.accounts.flatMap(ref => input.accounts.find(account => account.ref === ref && account.usable) ?? []);
  const offering = ticked.filter(account => account.offers_model);
  if (!offering.length && (choice.accounts as string[]).includes(current)) return current;
  const open = offering.length ? offering : ticked;
  if (!open.length) return choice.accounts[0]!;
  const own = open.find(account => account.ref === current);
  const latest = [...input.accounts].sort((a, b) => usedAt(b) - usedAt(a))[0];
  const started = Boolean(latest?.last_used_at);
  // Ties keep the current account, then the person's order.
  const pick = (accounts: AccountState[]): AccountState | undefined => {
    const resets = (account: AccountState) => account.resets_at ? Date.parse(account.resets_at) : Infinity;
    const order: Record<CliAutoAccountChoice["strategy"], (a: AccountState, b: AccountState) => number> = {
      balanced: (a, b) => load(a) - load(b),
      saver: (a, b) => load(a) - load(b),
      soonest_reset: (a, b) => resets(a) === resets(b) ? 0 : resets(a) - resets(b),
      ordered: () => 0,
      rotate: (a, b) => usedAt(a) - usedAt(b),
    };
    return [...accounts].sort((a, b) => order[choice.strategy](a, b)
      || (choice.strategy === "ordered" ? 0 : Number(b === own) - Number(a === own)))[0];
  };
  const below = (limit: number, accounts = open) => accounts.filter(account => used(account) < limit);
  if (started && own && used(own) < choice.keep_max_pct) {
    if (choice.strategy === "rotate") {
      // Already moved, and the turn it moved for has not run yet.
      if (latest!.ref !== current) return current;
      return pick(below(newMax, open.filter(account => account !== own)))?.ref ?? current;
    }
    if (choice.strategy !== "balanced" || input.warm) return current;
    const best = pick(below(newMax));
    return best && used(own) - used(best) >= BALANCE_GAP_PCT ? best.ref : current;
  }
  const best = pick(below(newMax)) ?? pick(below(choice.keep_max_pct));
  if (best) return best.ref;
  return own ? current : [...open].sort((a, b) => used(a) - used(b))[0]!.ref;
}

/**
 * How long this runtime keeps a prompt cache, in seconds. A runtime that does
 * not document it is measured from this Host's own turns: the longest pause
 * after which most of the prompt was still read from the cache. Null while
 * there are too few turns to tell.
 */
export async function promptCacheTtl(db: Queryable, runtimeKey: string, hostId: string): Promise<number | null> {
  const known = getRuntimeAdapterSpec(runtimeKey)?.usage.prompt_cache_ttl_seconds;
  if (known) return known;
  const rows = (await db.query<{ gap: number; hit: boolean }>(
    `WITH turns AS (
       SELECT run.host_task_thread_id AS thread_id, min(event.occurred_at) AS at,
              sum(event.cache_read_input_tokens) AS cached,
              sum(event.cache_read_input_tokens + event.input_tokens + event.cache_creation_input_tokens) AS total
         FROM token_usage_events event
         JOIN runs run ON run.id = event.run_id AND run.space_id = event.space_id
         JOIN host_threads thread ON thread.id = run.host_task_thread_id
        WHERE event.runtime_key = $1 AND thread.execution_host_id = $2 AND event.occurred_at > now() - interval '30 days'
          AND run.model_override_json->'host_thread'->>'runtime_session_id' IS NOT NULL
        GROUP BY run.host_task_thread_id, run.id
     ), pauses AS (
       SELECT extract(epoch FROM at - lag(at) OVER (PARTITION BY thread_id ORDER BY at))::float8 AS gap, cached, total FROM turns
     )
     SELECT gap, cached::float8 / total >= 0.5 AS hit FROM pauses WHERE gap > 0 AND total > 0 ORDER BY gap LIMIT 5000`,
    [runtimeKey, hostId],
  )).rows;
  return learnedCacheTtl(rows);
}

const TTL_STEPS_SECONDS = [300, 600, 1200, 1800, 3600, 7200] as const;
const TTL_MIN_SAMPLES = 8;
export function learnedCacheTtl(pauses: ReadonlyArray<{ gap: number; hit: boolean }>): number | null {
  let learned: number | null = null;
  let from = 0;
  for (const step of TTL_STEPS_SECONDS) {
    const bucket = pauses.filter(pause => pause.gap > from && pause.gap <= step);
    if (bucket.length < TTL_MIN_SAMPLES || bucket.filter(pause => pause.hit).length / bucket.length < 0.8) break;
    learned = step;
    from = step;
  }
  return learned;
}

export function cacheIsWarm(lastRunEndedAt: string | Date | null, ttlSeconds: number | null, now: Date): boolean {
  if (!lastRunEndedAt) return false;
  return now.getTime() - new Date(lastRunEndedAt).getTime() < (ttlSeconds === null ? UNKNOWN_CACHE_MS : ttlSeconds * 1000);
}

/**
 * The model the conversation's next turn asks for: its saved setting, else the
 * copy's own current one. `chosen` is null in the second case: every account
 * can run its own default.
 */
export async function conversationModel(
  db: Queryable, target: ConversationAgent, capabilities: unknown, runtimeKey: string, installation: string,
): Promise<{ model: string | null; chosen: string | null }> {
  const row = (await db.query<{ config: unknown }>(
    "SELECT session_config_json AS config FROM session_conversation_backends WHERE space_id=$1 AND session_id=$2 AND agent_id=$3 ORDER BY created_at, id LIMIT 1",
    [target.spaceId, target.sessionId, target.agentId],
  )).rows[0];
  const saved = (Array.isArray(row?.config) ? row.config : []).map(objectValue).find(entry => entry.category === "model" || entry.id === "model")?.value;
  if (typeof saved === "string" && saved !== "default") return { model: saved, chosen: saved };
  const option = hostInstallationOptions(capabilities, runtimeKey, installation).find(entry => entry.category === "model" && entry.type === "select");
  return { model: option && typeof option.current_value === "string" ? option.current_value : null, chosen: null };
}

/**
 * The accounts of one copy that list `model`. An account whose list is not
 * known, or a model no account lists, is not evidence of a difference between
 * accounts: the live session answers for those.
 */
export function installationsOffering(copies: readonly RuntimeInstallation[], model: string | null): (installation: string) => boolean {
  const listed = new Map(copies.map(copy => [copy.id, listedNativeModels(copy.options).filter(value => value !== "default")]));
  if (!model || model === "default" || ![...listed.values()].some(models => models.includes(model))) return () => true;
  return installation => {
    const models = listed.get(installation) ?? [];
    return !models.length || models.includes(model);
  };
}

/**
 * Until when the CLI's own refusal closes the allowance this model spends,
 * per account. A refusal recorded by a Run that has since moved to another
 * account still names the account it was refused on (`quota_login`).
 */
async function refusedUntil(
  db: Queryable, input: { hostId: string; runtimeKey: string; model: string | null }, now: Date,
): Promise<Map<string, { refused_at: number; until: number }>> {
  const rows = (await db.query<{ installation: string; ended_at: Date | string; failure: unknown; error_message: string | null; override: unknown }>(
    `SELECT COALESCE(attempt.error_json->'quota_login'->>'installation', thread.runtime_installation) AS installation,
            attempt.ended_at, attempt.error_json->'runtime_failure' AS failure, run.error_message,
            COALESCE(attempt.error_json->'quota_login'->'model_override', run.model_override_json) AS override
       FROM run_attempts attempt
       JOIN runs run ON run.space_id = attempt.space_id AND run.id = attempt.run_id
       JOIN host_threads thread ON thread.id = run.host_task_thread_id
      WHERE thread.execution_host_id = $1 AND thread.runtime_key = $2 AND attempt.error_code = $3
        AND attempt.ended_at > now() - interval '7 days'
      ORDER BY attempt.ended_at DESC LIMIT 100`,
    [input.hostId, input.runtimeKey, SUBSCRIPTION_QUOTA_EXHAUSTED],
  )).rows;
  const refused = new Map<string, { refused_at: number; until: number }>();
  const group = modelPoolGroup(input.runtimeKey, input.model);
  for (const row of rows) {
    if (refused.has(row.installation)) continue;
    const selection = runModelSelection(row.override as never, "failed");
    if (modelPoolGroup(input.runtimeKey, selection.reported ?? selection.requested) !== group) continue;
    const at = new Date(row.ended_at), failure = objectValue(row.failure);
    const message = typeof failure.message === "string" && failure.message ? failure.message : row.error_message;
    const named = Date.parse(namedQuotaResetAt(input.runtimeKey, message, failure.resets_at, at) ?? "");
    const until = Number.isFinite(named) && named > at.getTime() ? named : at.getTime() + REFUSAL_MS;
    if (until > now.getTime()) refused.set(row.installation, { refused_at: at.getTime(), until });
  }
  return refused;
}

/** The model id that an id or whole display name means among the ticked accounts that can run; null when none lists it, or a name means several. */
export function namedAccountModel(capabilities: unknown, runtimeKey: string, installation: string, accounts: readonly string[], requested: string): string | null {
  const base = baseInstallation(installation);
  const choices = (normalizeHostCapabilities(capabilities).installations[runtimeKey] ?? [])
    .filter(copy => baseInstallation(copy.id) === base && accounts.includes(accountRef(copy.id))
      && hostInstallationAvailability({ capabilities_json: capabilities } as never, runtimeKey, copy.id).usable)
    .flatMap(copy => copy.options?.config_options ?? [])
    .flatMap(option => option.category === "model" && option.type === "select" ? option.options : []);
  if (choices.some(choice => choice.value === requested)) return requested;
  const key = (text: string | null) => (text ?? "").trim().toLowerCase();
  const named = new Set(choices.filter(choice => key(choice.name) === key(requested)).map(choice => choice.value));
  return named.size === 1 ? [...named][0]! : null;
}

/** Every account of the CLI copy `installation` belongs to, with what is on record about it. */
export async function loadAccountStates(db: Queryable, input: {
  target: ConversationAgent; hostId: string; runtimeKey: string; installation: string; capabilities: unknown;
  /** Whose allowance is judged. */
  model: string | null;
  /** The model the person chose, which an account must offer; absent or null when none was. */
  chosen?: string | null; now?: Date;
}): Promise<Array<AccountState & { label: string | null; problem: ConversationAccountProblem | null; verification_url: string | null; windows: ConversationQuotaDisplayWindow[] }>> {
  const now = input.now ?? new Date();
  const base = baseInstallation(input.installation);
  const copies = (normalizeHostCapabilities(input.capabilities).installations[input.runtimeKey] ?? []).filter(copy => baseInstallation(copy.id) === base);
  const offers = installationsOffering(copies, input.chosen ?? null);
  const usage = new Map((await db.query<{ installation: string; quota_json: unknown; checked_at: Date | string }>(
    "SELECT installation, quota_json, checked_at FROM host_runtime_usage WHERE host_id=$1 AND runtime_key=$2", [input.hostId, input.runtimeKey],
  )).rows.map(row => [row.installation, row]));
  const activity = new Map((await db.query<{ installation: string; busy: number; last_used_at: Date | null }>(
    `SELECT thread.runtime_installation AS installation,
            count(*) FILTER (WHERE thread.session_id IS DISTINCT FROM $3 AND thread.status <> 'closed' AND run.updated_at > now() - interval '1 hour')::int AS busy,
            max(COALESCE(run.ended_at, run.updated_at)) FILTER (WHERE thread.session_id = $3 AND thread.agent_id = $4 AND thread.space_id = $5 AND thread.delegation_id IS NULL) AS last_used_at
       FROM host_threads thread JOIN runs run ON run.id = thread.last_run_id
      WHERE thread.execution_host_id = $1 AND thread.runtime_key = $2
      GROUP BY thread.runtime_installation`,
    [input.hostId, input.runtimeKey, input.target.sessionId, input.target.agentId, input.target.spaceId],
  )).rows.map(row => [row.installation, row]));
  const refused = await refusedUntil(db, input, now);
  return copies.map(copy => {
    const row = usage.get(copy.id);
    const quota = HostUsageQuotaSchema.safeParse(row?.quota_json).data ?? null;
    const checkedAt = row ? new Date(row.checked_at).toISOString() : null;
    const spent = modelUsage(input.runtimeKey, quota, input.model, now, checkedAt);
    const refusal = refused.get(copy.id);
    // A later reading with room answers the refusal.
    const closed = refusal && !(spent.used !== null && spent.used < 100 && spent.checked_at && Date.parse(spent.checked_at) > refusal.refused_at);
    const availability = hostInstallationAvailability({ capabilities_json: input.capabilities } as never, input.runtimeKey, copy.id);
    const seen = activity.get(copy.id);
    // The login is good, but the vendor answers nothing until its owner confirms the account.
    const unverified = availability.usable && quota?.error === ACCOUNT_VERIFICATION_REQUIRED;
    return {
      ref: accountRef(copy.id), installation: copy.id, label: copy.native_account?.label ?? null,
      usable: availability.usable && !unverified, offers_model: offers(copy.id),
      problem: unverified ? "needs_verification" : availability.usable ? null : nativeAccountProblemCode(copy.native_account) ?? "signed_out",
      verification_url: unverified ? quota?.verification_url ?? null : null,
      used: closed ? 100 : spent.used, resets_at: closed ? new Date(refusal.until).toISOString() : spent.resets_at,
      busy: seen?.busy ?? 0, last_used_at: seen?.last_used_at ? new Date(seen.last_used_at).toISOString() : null,
      windows: quota ? quotaDisplayWindows(input.runtimeKey, quota, checkedAt!) : [],
    };
  });
}
