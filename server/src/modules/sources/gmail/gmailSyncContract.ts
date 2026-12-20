/**
 * Gmail V2 background sync — fixed Google endpoints and the exact per-hop URL
 * allowlist for mailbox sync, kept apart from the owner-read allowlist in
 * `gmailReadContract.ts` (which stays unchanged). Pure rules only.
 *
 * The sync may send only:
 *   GET  /users/me/profile                                   (baseline / recovery position)
 *   GET  /users/me/history?startHistoryId&historyTypes=messageAdded&maxResults=100[&pageToken]
 *   GET  /users/me/messages?q=after:<epoch>&maxResults=40[&pageToken]   (bounded cursor recovery)
 *   GET  /users/me/messages?q=after:<epoch>&maxResults=100[&pageToken]  (an application rule's daily catch-up check)
 *   GET  /users/me/messages/{id}?format=metadata&metadataHeaders=Subject|From|To  (headers only)
 *   POST /users/me/watch                                     (fixed body; `gmailWatch.ts`)
 * Never a message body (`format=full|raw`), an attachment, a label/settings
 * write or another mailbox. `gmail.readonly` covers all of them.
 */
import type { SourceRequestGrant, SourceRequestRoute } from "../sourceRequestBroker.js";
import { GMAIL_API_ORIGIN, GmailContractError, gmailProfileUrl } from "./gmailReadContract.js";

const USER = "/gmail/v1/users/me";
export const GMAIL_WATCH_URL = `${GMAIL_API_ORIGIN}${USER}/watch` as const;

export const GMAIL_SYNC_LIMITS = Object.freeze({
  historyPageSize: 100,
  historyPagesPerSync: 5,
  /** One recovery page, sized to the per-sync message bound; a further page is reported as partial. */
  recoveryPageSize: 40,
  /** One listing page of an application rule's daily catch-up check (`gmailApplicationCatchUp.ts`). */
  catchUpPageSize: 100,
  /** Listing pages one daily catch-up check reads; more mail than they hold is reported as partial. */
  catchUpPagesPerCheck: 5,
  /** A cursor gap older than this is not scanned; the remainder is reported as partial. */
  recoveryMaxDays: 7,
  /** Header-only message reads per sync; the rest waits for the next sync (cursor not advanced past it). */
  messagesPerSync: 40,
  /** Physical sends per sync: profile + history/recovery pages + message metadata. */
  sendsPerSync: 50,
  responseBytes: 1024 * 1024,
  perSendDeadlineMs: 15_000,
  /** A crashed sync's lease expires after this; a live one finishes well inside it (one page deadline). */
  leaseMs: 180_000,
  /**
   * The scheduled incremental check while push is not configured, not proven or failing. One check without new mail is
   * one `history.list`. Multiplied by the number of monitored connections of the same Google account, which share one
   * quota, and lengthened when the day's sync quota runs low (`gmailSyncPace.ts`).
   */
  pollIntervalMs: 3 * 60_000,
  /** While pushes provably arrive, the same check catches a lost or late one. */
  pushedPollIntervalMs: 5 * 60_000,
  /** The longest a check waits for pace, a failure's backoff or a parked cursor; only a Google or quota retry time is longer. */
  maxPollIntervalMs: 30 * 60_000,
  /** `users.watch` lasts 7 days; renew once it has less than this left. */
  watchRenewBeforeMs: 24 * 60 * 60_000,
  /** Google recommends one watch call a day; each also proves delivery, as Google pushes at once after it. */
  watchRefreshMs: 24 * 60 * 60_000,
  /** While no push answers the watch, ask again at most this often. */
  watchReprobeMs: 60 * 60_000,
  /** How long a push may take after a watch, or after new mail arrived, before its absence counts. */
  pushGraceMs: 10 * 60_000,
  /** New mail at least this old that a check finds before any push: that push was missed. */
  pushMissedAfterMs: 2 * 60_000,
  /** A push published longer ago than this (a replay, a queue draining) still wakes a sync but proves no timely delivery. */
  pushFreshMs: 10 * 60_000,
  /** Follow-up syncs one Job runs itself for mail or pushes that arrived meanwhile; the rest waits for the heartbeat. */
  followUpsPerJob: 3,
  matchRetentionDays: 30,
  finishedJobRetentionDays: 7,
});

/** Gmail labels whose messages are never "new mail" for a monitor. */
export const GMAIL_NON_INBOUND_LABELS: ReadonlySet<string> = new Set(["DRAFT", "SENT", "SPAM", "TRASH", "CHAT"]);

const HISTORY_ID = /^[0-9]{1,20}$/;
const GMAIL_ID = /^[0-9a-f]{1,64}$/;
const PAGE_TOKEN = /^[A-Za-z0-9_-]{1,512}$/;
const AFTER_QUERY = /^after:[0-9]{1,12}$/;
const SYNC_HEADERS = ["Subject", "From", "To"] as const;

export function gmailHistoryUrl(input: { startHistoryId: string; pageToken?: string | null }): string {
  if (!HISTORY_ID.test(input.startHistoryId)) throw new GmailContractError("gmail_id_invalid");
  const url = new URL(`${GMAIL_API_ORIGIN}${USER}/history`);
  url.searchParams.set("startHistoryId", input.startHistoryId);
  url.searchParams.set("historyTypes", "messageAdded");
  url.searchParams.set("maxResults", String(GMAIL_SYNC_LIMITS.historyPageSize));
  if (input.pageToken != null) {
    if (!PAGE_TOKEN.test(input.pageToken)) throw new GmailContractError("gmail_query_invalid");
    url.searchParams.set("pageToken", input.pageToken);
  }
  return url.toString();
}

/** Recovery listing: only `after:<epoch seconds>`, never a person's query text. */
export function gmailRecoveryListUrl(input: { afterEpochSeconds: number; pageToken?: string | null }): string {
  const after = Math.floor(input.afterEpochSeconds);
  if (!Number.isSafeInteger(after) || after < 0) throw new GmailContractError("gmail_query_invalid");
  const url = new URL(`${GMAIL_API_ORIGIN}${USER}/messages`);
  url.searchParams.set("q", `after:${after}`);
  url.searchParams.set("maxResults", String(GMAIL_SYNC_LIMITS.recoveryPageSize));
  if (input.pageToken != null) {
    if (!PAGE_TOKEN.test(input.pageToken)) throw new GmailContractError("gmail_query_invalid");
    url.searchParams.set("pageToken", input.pageToken);
  }
  return url.toString();
}

/** A daily catch-up check's listing: only `after:<epoch seconds>`, never a person's query text; `pageToken` continues it. */
export function gmailCatchUpListUrl(input: { afterEpochSeconds: number; pageToken?: string | null }): string {
  const url = new URL(gmailRecoveryListUrl({ afterEpochSeconds: input.afterEpochSeconds, pageToken: input.pageToken }));
  url.searchParams.set("maxResults", String(GMAIL_SYNC_LIMITS.catchUpPageSize));
  return url.toString();
}

/** Labels, internal date and three headers; no body part is returned for `format=metadata`. */
export function gmailMessageMetadataUrl(messageId: string): string {
  if (!GMAIL_ID.test(messageId)) throw new GmailContractError("gmail_id_invalid");
  const url = new URL(`${GMAIL_API_ORIGIN}${USER}/messages/${messageId}`);
  url.searchParams.set("format", "metadata");
  for (const header of SYNC_HEADERS) url.searchParams.append("metadataHeaders", header);
  return url.toString();
}

export { gmailProfileUrl };

type Shape = { path: RegExp; query: (p: URLSearchParams) => boolean };
const only = (p: URLSearchParams, keys: readonly string[]) => [...p.keys()].every((key) => keys.includes(key));
const single = (p: URLSearchParams, key: string) => p.getAll(key).length === 1;
const optionalToken = (p: URLSearchParams) => p.getAll("pageToken").length <= 1 && (!p.has("pageToken") || PAGE_TOKEN.test(p.get("pageToken")!));
const SHAPES: readonly Shape[] = [
  { path: /^\/gmail\/v1\/users\/me\/profile$/, query: (p) => [...p.keys()].length === 0 },
  {
    path: /^\/gmail\/v1\/users\/me\/history$/,
    query: (p) => only(p, ["startHistoryId", "historyTypes", "maxResults", "pageToken"])
      && single(p, "startHistoryId") && HISTORY_ID.test(p.get("startHistoryId")!)
      && single(p, "historyTypes") && p.get("historyTypes") === "messageAdded"
      && single(p, "maxResults") && p.get("maxResults") === String(GMAIL_SYNC_LIMITS.historyPageSize) && optionalToken(p),
  },
  {
    path: /^\/gmail\/v1\/users\/me\/messages$/,
    query: (p) => only(p, ["q", "maxResults", "pageToken"]) && single(p, "q") && AFTER_QUERY.test(p.get("q")!)
      && single(p, "maxResults") && [String(GMAIL_SYNC_LIMITS.recoveryPageSize), String(GMAIL_SYNC_LIMITS.catchUpPageSize)].includes(p.get("maxResults")!) && optionalToken(p),
  },
  {
    path: /^\/gmail\/v1\/users\/me\/messages\/[0-9a-f]{1,64}$/,
    query: (p) => {
      const headers = p.getAll("metadataHeaders");
      return only(p, ["format", "metadataHeaders"]) && single(p, "format") && p.get("format") === "metadata"
        && headers.length === SYNC_HEADERS.length && new Set(headers).size === headers.length
        && headers.every((h) => (SYNC_HEADERS as readonly string[]).includes(h));
    },
  },
];

/** The only GETs a background sync may send; everything else (bodies, attachments, writes) is refused. */
export function assertGmailSyncUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new GmailContractError("gmail_url_refused"); }
  if (url.origin !== GMAIL_API_ORIGIN || url.username || url.password || url.hash || url.port) throw new GmailContractError("gmail_url_refused");
  const shape = SHAPES.find((candidate) => candidate.path.test(url.pathname));
  if (!shape || !shape.query(url.searchParams)) throw new GmailContractError("gmail_url_refused");
  return url;
}

function syncRoutes(credentialHeaders: () => Promise<Record<string, string>>): SourceRequestRoute[] {
  return [
    { origin: GMAIL_API_ORIGIN, path_prefix: `${USER}/profile`, methods: ["GET"], query_keys: [], credentialHeaders },
    { origin: GMAIL_API_ORIGIN, path_prefix: `${USER}/history`, methods: ["GET"], query_keys: ["startHistoryId", "historyTypes", "maxResults", "pageToken"], credentialHeaders },
    { origin: GMAIL_API_ORIGIN, path_prefix: `${USER}/messages`, methods: ["GET"], query_keys: ["q", "maxResults", "pageToken", "format", "metadataHeaders"], credentialHeaders },
  ];
}

/** Physical-send budget for one sync, debited per send by the broker. */
export function createGmailSyncBudget(limit: number = GMAIL_SYNC_LIMITS.sendsPerSync): { readonly remaining: number; consume(): void } {
  let remaining = limit;
  return {
    get remaining() { return remaining; },
    consume() {
      if (remaining < 1) throw new GmailContractError("gmail_send_budget_exhausted");
      remaining -= 1;
    },
  };
}

/** Same transport discipline as the read policy: no redirects, the exact allowlist per hop, per-send budget. */
export function gmailSyncRequestPolicy(input: {
  credentialHeaders: () => Promise<Record<string, string>>;
  budget: { consume(): void };
}): Pick<SourceRequestGrant, "routes" | "maxRedirects" | "assertHopUrl" | "beforePhysicalSend" | "maxBytes" | "deadlineMs"> {
  return {
    routes: syncRoutes(input.credentialHeaders),
    maxRedirects: 0,
    assertHopUrl: (url) => { assertGmailSyncUrl(url.toString()); },
    beforePhysicalSend: () => input.budget.consume(),
    maxBytes: GMAIL_SYNC_LIMITS.responseBytes,
    deadlineMs: GMAIL_SYNC_LIMITS.perSendDeadlineMs,
  };
}

/** Numeric compare of Gmail history ids (uint64 decimal strings). */
export function historyIdGreater(a: string, b: string): boolean {
  return BigInt(a) > BigInt(b);
}
export function isHistoryId(value: unknown): value is string {
  return typeof value === "string" && HISTORY_ID.test(value);
}
