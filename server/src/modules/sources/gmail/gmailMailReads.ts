/**
 * The shared Gmail mail-read transport used by every consented reader (the
 * Agent read, `gmailAgentReads.ts`; the digest read, `gmailDigestReads.ts`):
 * admission under the read authority (`gmailReadAuthority.ts`) and the page's
 * Sources broker built from `gmailSourceRequestPolicy` (exact URL per hop, no
 * redirects, per-physical-send budget, size/time limits, stable-subject quota),
 * which reruns the authority check before each send and resolves the access
 * token per hop. Every failure maps to a fixed `gmail_*` code. No Job,
 * operation result, cache table, file, SourceItem or shared context holds mail.
 */
import type { ServerConfig } from "../../../config.js";
import type { TransactionRunner } from "../../../db/tx.js";
import type { Queryable } from "../../routeUtils/common.js";
import { createSourceRequestBroker, SourceRequestError, type SourceRequestBroker } from "../sourceRequestBroker.js";
import type { OutboundGuard } from "../outboundUrlSafety.js";
import { createGmailSendBudget, GMAIL_READ_LIMITS, gmailSourceRequestPolicy, type GmailSendBudget } from "./gmailReadContract.js";
import { GMAIL_ACCOUNT_QUOTA, GMAIL_OWNER_QUOTA, gmailQuotaGroups } from "./gmailQuota.js";
import { GmailTokenError, resolveGmailAccessToken } from "./gmailTokenRefresh.js";
import { admitGmailRead, authorizeGmailSend, GmailReadError, type GmailReadSnapshot } from "./gmailReadAuthority.js";
import { gmailPageRunner, withGmailReadTransaction, type GmailPageScope } from "./gmailReadDeadline.js";
import { objectValue } from "../../routeUtils/values.js";

let guardOverride: OutboundGuard | undefined;
/** Tests inject a DNS-stubbed guard; production uses the strict instance guard. */
export function __setGmailReadGuardForTests(guard: OutboundGuard | null): void { guardOverride = guard ?? undefined; }

/** What a reader changes in the transport (the Agent read, ADR 0032; the digest read). */
export interface GmailTransportOptions {
  scopeId?: string;
  upstreamCooldownOnly?: boolean;
  policy?: typeof gmailSourceRequestPolicy;
  budget?: GmailSendBudget;
  /** A further check before every physical send, after the authority recheck; its refusal is kept as the failure. */
  authorizeSend?: (db: Queryable) => Promise<void>;
}

/** The page's broker, budget and byte accounting; every failure is mapped to a fixed code. */
export function pageTransport(config: ServerConfig, scope: GmailPageScope, snapshot: GmailReadSnapshot, options: GmailTransportOptions = {}) {
  const signal = scope.signal;
  const pageRun = gmailPageRunner(scope);
  let refusal: GmailReadError | null = null;
  // Quota admission/cooldown and token refresh run here; the broker wraps their errors, so keep the refusal class.
  const run: TransactionRunner = async (work) => {
    try { return await pageRun(work); } catch (error) {
      if (error instanceof GmailReadError) refusal ??= error;
      throw error;
    }
  };
  let tokenError: GmailTokenError | null = null;
  const keys = gmailQuotaGroups({ googleSubject: snapshot.googleSubject, ownerUserId: snapshot.ownerUserId });
  const tokenSnapshot = { connectionId: snapshot.connectionId, ownerUserId: snapshot.ownerUserId, spaceId: snapshot.spaceId, generation: snapshot.generation };
  const broker: SourceRequestBroker = createSourceRequestBroker(run, {
    scopeId: options.scopeId ?? `gmail-read:${snapshot.connectionId}`,
    quotaGroup: keys.account,
    upstreamCooldownOnly: options.upstreamCooldownOnly,
    quota: GMAIL_ACCOUNT_QUOTA,
    endpointQuotas: [{ key: keys.owner, windows: GMAIL_OWNER_QUOTA }],
    authorize: async (sendSignal) => {
      try {
        await authorizeGmailSend(scope, snapshot, sendSignal ?? signal);
        if (options.authorizeSend) await withGmailReadTransaction(scope, options.authorizeSend, sendSignal ?? signal);
      } catch (error) {
        refusal = error instanceof GmailReadError ? error : new GmailReadError(503, "gmail_upstream_error", undefined, { cause: "authority_check_failed" });
        throw error;
      }
    },
    ...(options.policy ?? gmailSourceRequestPolicy)({
      credentialHeaders: async () => {
        try { return { authorization: `Bearer ${await resolveGmailAccessToken(config, run, tokenSnapshot, signal)}` }; } catch (error) {
          if (error instanceof GmailTokenError) tokenError = error;
          else if (error instanceof GmailReadError) refusal = error;
          throw error;
        }
      },
      budget: options.budget ?? createGmailSendBudget(),
    }),
  }, signal, guardOverride);
  let sequence = 0;
  let rawBytes = 0;
  const failure = (error: unknown): GmailReadError => {
    if (refusal) return refusal;
    if (tokenError) {
      const code = (tokenError as GmailTokenError).code;
      if (code === "gmail_authority_revoked") return new GmailReadError(404, "gmail_not_found");
      if (code === "gmail_connection_changed") return new GmailReadError(409, "gmail_connection_changed");
      if (code === "gmail_reauth_required") return new GmailReadError(409, "gmail_reauth_required");
      if (code === "gmail_not_configured") return new GmailReadError(503, "gmail_not_configured");
      return new GmailReadError(503, "gmail_refresh_unavailable");
    }
    if (error instanceof SourceRequestError) {
      if (error.code === "source_upstream_cooldown") return new GmailReadError(429, "gmail_rate_limited", error.retryAt);
      if (error.code === "source_quota_exhausted") return new GmailReadError(429, "gmail_quota_exhausted", error.retryAt);
      if (error.code === "source_timeout") return new GmailReadError(504, "gmail_upstream_timeout");
      if (error.code === "source_cancelled") return new GmailReadError(499, "gmail_cancelled");
      if (error.code === "source_network_failed") return new GmailReadError(502, "gmail_upstream_error", undefined, { cause: "network_failed" });
      if (error.code === "source_network_refused" || error.code === "source_scope_refused") {
        return new GmailReadError(502, "gmail_upstream_error", undefined, { cause: "request_refused" });
      }
    }
    return new GmailReadError(502, "gmail_upstream_error", undefined, { cause: "broker_failed" });
  };
  return {
    /** Bytes still allowed before the next send could pass the page's raw ceiling. */
    roomForAnotherSend: () => rawBytes + GMAIL_READ_LIMITS.responseBytes <= GMAIL_READ_LIMITS.pageRawBytes,
    /** One GET. `too_large` is a per-item outcome; Google 404 is `unavailable`; other failures throw a fixed code. */
    async get(url: string): Promise<{ kind: "ok"; json: unknown } | { kind: "too_large" } | { kind: "not_found" }> {
      sequence += 1;
      let response;
      try {
        response = await broker({ sequence, method: "GET", url });
      } catch (error) {
        if (error instanceof SourceRequestError && error.code === "source_response_too_large" && !refusal && !tokenError) {
          rawBytes += GMAIL_READ_LIMITS.responseBytes;
          return { kind: "too_large" };
        }
        throw failure(error);
      }
      const body = Buffer.from(response.body_base64, "base64");
      rawBytes += body.length;
      if (response.status === 404) return { kind: "not_found" };
      if (response.status !== 200) {
        const reason = googleErrorReason(body);
        const diagnostic = { cause: "upstream_http" as const, upstream_status: response.status, ...(reason ? { upstream_reason: reason } : {}) };
        if (response.status === 429 || response.status === 503) throw new GmailReadError(429, "gmail_rate_limited", response.retry_at, diagnostic);
        throw new GmailReadError(502, "gmail_upstream_error", undefined, diagnostic);
      }
      try { return { kind: "ok", json: JSON.parse(body.toString("utf8")) }; }
      catch { throw new GmailReadError(502, "gmail_upstream_error", undefined, { cause: "invalid_json", upstream_status: 200 }); }
    },
  };
}

const GOOGLE_READ_ERROR_REASONS = new Set([
  "authError", "backendError", "dailyLimitExceeded", "forbidden", "insufficientPermissions",
  "invalidArgument", "invalidParameter", "rateLimitExceeded", "userRateLimitExceeded",
]);

function googleErrorReason(body: Buffer): string | undefined {
  try {
    const errors = objectValue(objectValue(JSON.parse(body.toString("utf8"))).error).errors;
    const reason = Array.isArray(errors) ? objectValue(errors[0]).reason : undefined;
    if (typeof reason === "string" && GOOGLE_READ_ERROR_REASONS.has(reason)) return reason;
  } catch { /* An HTTP error may have no JSON body. */ }
}

export async function admit(scope: GmailPageScope, target: Parameters<typeof admitGmailRead>[1], verify: (db: Queryable, snapshot: GmailReadSnapshot) => Promise<void>): Promise<GmailReadSnapshot> {
  return withGmailReadTransaction(scope, async (tx) => {
    const snapshot = await admitGmailRead(tx, target);
    await verify(tx, snapshot);
    return snapshot;
  });
}
