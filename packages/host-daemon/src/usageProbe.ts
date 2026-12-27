import { probeAntigravity } from "./antigravityUsage.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { helperProcessEnv } from "./providerBinding.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { installationAccountId, isOwnInstallation, subscriptionUsageProbe, type HostUsageQuota, type RuntimeLoginSpec, type RuntimeStateBoundary } from "@rainver/protocol";
import { installationHome, readToolManifestSync, type ToolManifest } from "./tools.js";
import { AccountNotProbed, withAccountProbe } from "./accountProbe.js";
import { sanitizeFailure } from "./ambientRedaction.js";
import { claudeSubscriptionIdentity, codexRpcSubscriptionIdentity, claudeSubscriptionDisplay, codexSubscriptionDisplay, loginFileFingerprint } from "./subscriptionIdentity.js";

/**
 * What one copy's subscription has left, read on the host that holds it.
 *
 * Credentials live with the copy (ADR 0016 §7), so the control plane cannot
 * read the quota itself. Vendor-specific by necessity. What crosses back is
 * opaque account scope, whitelisted login email/workspace, percentages and reset times; the token is read here, spent against the
 * vendor's own endpoint, and never returned, logged, or written anywhere else.
 */
const CLAUDE_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_OAUTH_BETA_HEADER = "oauth-2025-04-20";
/**
 * Codex's own machine-readable endpoint, read-only and never-approve so the
 * probe cannot act. Codex rejects `-a untrusted` ("possible values: on-request,
 * never"); `never` is the value that keeps the probe from acting.
 */
const CODEX_APP_SERVER_ARGS = ["-s", "read-only", "-a", "never", "app-server"];

function emptyQuota(): HostUsageQuota {
  return { available: false, session_pct: null, session_resets: null, week_pct: null, week_resets: null, error: null };
}

/**
 * Every failure text leaves this host through here. Vendor stderr and spawn
 * errors name this machine's paths (the managed copy, its `auth.json`), and
 * ADR 0016 keeps a host's real paths on the host — the same `sanitizeFailure`
 * the folder and ambient frames apply, bounded to 512 characters.
 */
function failed(error: string): HostUsageQuota {
  return { ...emptyQuota(), error: sanitizeFailure(error) };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Consumed capacity, rounded. Deliberately not clamped at 100: an account past
 * its limit reports more than that, and showing it as exactly 100 hides the
 * one state a person most needs to see.
 */
function pct(value: number): number {
  return Math.max(0, Math.round(value));
}

/** Where this copy keeps its login: machine HOME for `own`, stable managed HOME otherwise. */
function copyHome(runtimeKey: string, installation: string): { home: string; manifest: ToolManifest | null } | null {
  if (isOwnInstallation(installation)) return { home: installationHome(runtimeKey, installation), manifest: null };
  const manifest = readToolManifestSync(runtimeKey, installation);
  return manifest ? { home: manifest.home, manifest } : null;
}

// --- Claude Code -----------------------------------------------------------

interface OAuthWindow {
  utilization: number;
  resetsAt: string | null;
}

function parseOAuthWindow(value: unknown): OAuthWindow | null {
  const obj = asRecord(value);
  const utilization = num(obj?.utilization);
  if (utilization === null) return null;
  return { utilization, resetsAt: typeof obj?.resets_at === "string" ? obj.resets_at : null };
}

function oauthResetText(window: OAuthWindow | null): string | null {
  if (!window?.resetsAt) return null;
  const parsed = Date.parse(window.resetsAt);
  return `Resets ${Number.isFinite(parsed) ? new Date(parsed).toISOString() : window.resetsAt}`;
}

function claudeScopeKey(name: string): string {
  const key = name.toLowerCase();
  return /^[a-z0-9_]{1,96}$/.test(key) ? key : createHash("sha256").update(key).digest("hex").slice(0, 24);
}

/** Only measured quota windows leave the Host, never the vendor response body. */
export function parseClaudeOAuthUsage(value: unknown): HostUsageQuota {
  const root = asRecord(value);
  const result = emptyQuota();
  if (!root || root.rate_limits_available === false) return result;
  const payload = asRecord(root.rate_limits) ?? root;
  // SDKUsageReport documents limits[] as the server's authoritative meter rows.
  const nativeRows = Array.isArray(payload.limits) ? payload.limits : null;
  const windows: NonNullable<HostUsageQuota["windows"]> = nativeRows
    ? nativeRows.slice(0, 64).flatMap(value => {
      const row = asRecord(value);
      const used = num(row?.percent);
      const kind = typeof row?.kind === "string" ? row.kind.trim() : "";
      if (used === null || used < 0 || !kind) return [];
      const scope = asRecord(row?.scope);
      const model = asRecord(scope?.model);
      const surface = asRecord(scope?.surface);
      const rawName = model?.display_name ?? surface?.display_name;
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (kind === "weekly_scoped" && !name) return [];
      const scopeKey = name ? `${model ? "" : "surface_"}${claudeScopeKey(name)}` : "";
      const id = kind === "session" ? "five_hour" : kind === "weekly_all" ? "seven_day"
        : kind === "weekly_scoped" ? `seven_day_${scopeKey}`
        : `native_${claudeScopeKey(kind)}${scopeKey ? `_${scopeKey}` : ""}`;
      const label = kind === "session" ? "Session" : kind === "weekly_all" ? "Weekly"
        : kind === "weekly_scoped" ? `${name} weekly`
        : `${name ? `${name} · ` : ""}${kind.replaceAll("_", " ")}`;
      return [{ id, scope: kind === "session" || kind === "weekly_all" ? "account" as const : "model" as const, label: label.slice(0, 256), used_pct: pct(used), resets: oauthResetText({
        utilization: used, resetsAt: typeof row?.resets_at === "string" ? row.resets_at : null,
      }) }];
    })
    : Object.entries(payload).filter(([key]) => /^(five_hour|seven_day)(_|$)/.test(key))
      .flatMap(([key, value]) => {
        const window = parseOAuthWindow(value);
        return window ? [{ id: key, scope: key === "five_hour" || key === "seven_day" || key === "seven_day_oauth_apps" ? "account" as const : "model" as const, label: key === "five_hour" ? "Session" : key === "seven_day" ? "Weekly" : key.startsWith("seven_day_") ? `${key.slice(10).replaceAll("_", " ")} weekly` : key.replaceAll("_", " "), used_pct: pct(window.utilization), resets: oauthResetText(window) }] : [];
      });
  if (!nativeRows && Array.isArray(payload.model_scoped)) {
    for (const value of payload.model_scoped.slice(0, 64)) {
      const model = asRecord(value);
      const name = typeof model?.display_name === "string" ? model.display_name.trim() : "";
      const window = parseOAuthWindow(model);
      if (!name || !window || window.utilization < 0) continue;
      windows.push({ id: `seven_day_${claudeScopeKey(name)}`, scope: "model", label: `${name} weekly`.slice(0, 256), used_pct: pct(window.utilization), resets: oauthResetText(window) });
    }
  }
  const measured = [...new Map(windows.map(window => [window.id, window])).values()].slice(0, 64);
  const session = measured.find(window => window.id === "five_hour");
  const week = measured.find(window => window.id === "seven_day") ?? measured.find(window => window.id === "seven_day_oauth_apps");
  if (session) {
    result.session_pct = session.used_pct;
    result.session_resets = session.resets;
  }
  if (week) {
    result.week_pct = week.used_pct;
    result.week_resets = week.resets;
  }
  if (measured.length) result.windows = measured;
  result.available = measured.length > 0;
  return result;
}

interface ClaudeQuotaCheck {
  outcome: "measured" | "copy_missing" | "login_missing" | "login_expired" | "renewal_pending" | "credential_unreadable"
    | "missing_profile_scope" | "timeout" | "unreachable" | "http_error" | "invalid_response" | "no_windows" | "credentials_changed";
  http_status?: number;
  profile_http_status?: number;
}

// Like Orca, retain a vendor rejection only for the same expired access token.
const rejectedClaudeTokens = new Map<string, { fingerprint: string; until: number; revoked: boolean }>();

async function probeClaude(credentialPath: string, timeoutSeconds: number, check: ClaudeQuotaCheck, force: boolean): Promise<HostUsageQuota> {
  const unavailable = (outcome: ClaudeQuotaCheck["outcome"], message: string) => {
    check.outcome = outcome;
    return failed(message);
  };
  let accessToken: string;
  let accessExpiresAt: number | null;
  let refreshExpiresAt: number | null;
  let hasRefreshToken: boolean;
  try {
    const oauth = asRecord(asRecord(JSON.parse(await readFile(credentialPath, "utf8")))?.claudeAiOauth);
    accessToken = typeof oauth?.accessToken === "string" ? oauth.accessToken.trim() : "";
    accessExpiresAt = num(oauth?.expiresAt);
    refreshExpiresAt = num(oauth?.refreshTokenExpiresAt);
    hasRefreshToken = typeof oauth?.refreshToken === "string" && oauth.refreshToken.length > 0;
    if (!accessToken) return unavailable("login_missing", "Log in to Claude Code on this host before reading usage.");
    const scopes = Array.isArray(oauth?.scopes) ? oauth.scopes.filter((item): item is string => typeof item === "string") : [];
    if (scopes.length > 0 && !scopes.includes("user:profile")) {
      return unavailable("missing_profile_scope", "This copy's Claude login cannot read usage (missing user:profile scope).");
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? unavailable("login_missing", "Log in to Claude Code on this host before reading usage.")
      : unavailable("credential_unreadable", "Claude credentials could not be read. Retry in a moment.");
  }
  const rejectedLogin = (revoked: boolean) => {
    if (!revoked && hasRefreshToken && (refreshExpiresAt === null || refreshExpiresAt > Date.now())) {
      return unavailable("renewal_pending", "Claude usage updates the next time Claude runs.");
    }
    return unavailable("login_expired", "This copy's Claude login has expired; log in again.");
  };
  const fingerprint = createHash("sha256").update(accessToken).digest("hex");
  const held = rejectedClaudeTokens.get(credentialPath);
  if (!force && held?.fingerprint === fingerprint && held.until > Date.now() && accessExpiresAt !== null && accessExpiresAt <= Date.now()) {
    return rejectedLogin(held.revoked);
  }
  rejectedClaudeTokens.delete(credentialPath);
  // The control plane budgets its own wait on the host giving up first, so a
  // bare fetch — which would hang to the HTTP client's own multi-minute
  // default — would leave the daemon answering a request nobody is holding.
  // The deadline covers the body as well as the headers: a response that
  // starts and then stalls is the same wait, and the same held runtime key.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), Math.max(1, timeoutSeconds) * 1000);
  timer.unref?.();
  try {
    let response: Response;
    try {
      response = await fetch(CLAUDE_OAUTH_USAGE_URL, {
        // Not followed: this carries the owner's OAuth access token, and a
        // redirect is the upstream asking for it to be sent somewhere else.
        redirect: "error",
        method: "GET",
        signal: abort.signal,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          "anthropic-beta": CLAUDE_OAUTH_BETA_HEADER,
          "User-Agent": "claude-code/2.1.0",
        },
      });
    } catch {
      return abort.signal.aborted
        ? unavailable("timeout", "Claude usage API did not answer in time.")
        : unavailable("unreachable", "Claude usage API was unreachable.");
    }
    check.http_status = response.status;
    if (response.status === 401 || response.status === 403) {
      const body = asRecord(await response.json().catch(() => null));
      const detail = asRecord(body?.error)?.message;
      const message = typeof detail === "string" ? detail : "";
      if (response.status === 403 && message.includes("user:profile")) {
        return unavailable("missing_profile_scope", "This copy's Claude login cannot read usage (missing user:profile scope).");
      }
      const revoked = /revoked/i.test(message);
      if (accessExpiresAt !== null && accessExpiresAt <= Date.now()) {
        rejectedClaudeTokens.set(credentialPath, { fingerprint, revoked, until: Date.now() + 3_600_000 });
      }
      return rejectedLogin(revoked);
    }
    if (!response.ok) return unavailable("http_error", `Claude usage API returned HTTP ${response.status}.`);
    let quota: HostUsageQuota;
    try {
      quota = parseClaudeOAuthUsage(await response.json());
    } catch {
      return abort.signal.aborted
        ? unavailable("timeout", "Claude usage API did not answer in time.")
        : unavailable("invalid_response", "Claude usage API returned a response this host could not read.");
    }
    // Optional identity enrichment shares this token and deadline. A profile
    // failure must not discard valid quota or guess from an unrelated config.
    quota.account = null;
    if (quota.available) {
      try {
        const profile = await fetch("https://api.anthropic.com/api/oauth/profile", {
          redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2000)]),
          headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
        });
        check.profile_http_status = profile.status;
        if (profile.ok) {
          const value = await profile.json();
          quota.account = claudeSubscriptionIdentity(value);
          quota.account_display = claudeSubscriptionDisplay(value);
        }
      } catch { /* Keep the measured quota, unidentified and unmerged. */ }
    }
    return quota.available ? quota : unavailable("no_windows", "Claude usage API returned no quota windows.");
  } finally {
    clearTimeout(timer);
  }
}

// --- Codex CLI -------------------------------------------------------------

interface RpcWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

function parseRpcWindow(value: unknown): RpcWindow | null {
  const obj = asRecord(value);
  const usedPercent = num(obj?.usedPercent);
  if (usedPercent === null) return null;
  return { usedPercent, windowDurationMins: num(obj?.windowDurationMins), resetsAt: num(obj?.resetsAt) };
}

/** The same numbers as they appear in a refusal's echoed API body, which uses the HTTP field names. */
function parseApiWindow(value: unknown): RpcWindow | null {
  const obj = asRecord(value);
  const usedPercent = num(obj?.used_percent);
  if (usedPercent === null) return null;
  const windowSeconds = num(obj?.limit_window_seconds);
  return {
    usedPercent,
    resetsAt: num(obj?.reset_at),
    windowDurationMins: windowSeconds === null ? null : Math.round(windowSeconds / 60),
  };
}

/**
 * Codex names its two windows `primary` and `secondary` without saying which
 * is which, and the order is not stable across versions. The durations are:
 * five hours is the session, a week is the week.
 */
function windowRole(window: RpcWindow): "session" | "week" | "unknown" {
  if (window.windowDurationMins === 300) return "session";
  if (window.windowDurationMins === 10_080) return "week";
  return "unknown";
}

function normalizeWindows(primary: RpcWindow | null, secondary: RpcWindow | null): { session: RpcWindow | null; week: RpcWindow | null } {
  if (primary && secondary) {
    const primaryRole = windowRole(primary);
    const secondaryRole = windowRole(secondary);
    if ((primaryRole === "session" && secondaryRole !== "session") || (primaryRole === "unknown" && secondaryRole === "week")) {
      return { session: primary, week: secondary };
    }
    if ((primaryRole === "week" && secondaryRole !== "week") || (primaryRole === "unknown" && secondaryRole === "session")) {
      return { session: secondary, week: primary };
    }
    return { session: primary, week: secondary };
  }
  if (primary) return windowRole(primary) === "week" ? { session: null, week: primary } : { session: primary, week: null };
  if (secondary) return windowRole(secondary) === "week" ? { session: null, week: secondary } : { session: secondary, week: null };
  return { session: null, week: null };
}

function rpcResetText(window: RpcWindow | null): string | null {
  if (!window?.resetsAt) return null;
  return `Resets ${new Date(window.resetsAt * 1000).toISOString()}`;
}

function quotaFromWindows(primary: RpcWindow | null, secondary: RpcWindow | null): HostUsageQuota {
  const result = emptyQuota();
  const { session, week } = normalizeWindows(primary, secondary);
  if (session) {
    result.session_pct = pct(session.usedPercent);
    result.session_resets = rpcResetText(session);
  }
  if (week) {
    result.week_pct = pct(week.usedPercent);
    result.week_resets = rpcResetText(week);
  }
  result.available = result.session_pct !== null || result.week_pct !== null;
  return result;
}

/** Exported for testing: `account/rateLimits/read`'s result. */
export function quotaFromRateLimitsResult(result: unknown): HostUsageQuota {
  const limits = asRecord(asRecord(result)?.rateLimits);
  if (!limits) return emptyQuota();
  return quotaFromWindows(parseRpcWindow(limits.primary), parseRpcWindow(limits.secondary));
}

function extractJSONObject(after: string, text: string): string | null {
  const marker = text.indexOf(after);
  if (marker < 0) return null;
  const start = text.indexOf("{", marker + after.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * An account over its limit gets its rate-limit call refused — with the
 * numbers in the refusal. Reading only successful results reported "quota
 * unavailable" for exactly the accounts whose quota mattered most.
 */
export function quotaFromRefusal(message: string): HostUsageQuota {
  const json = extractJSONObject("body=", message);
  if (!json) return emptyQuota();
  try {
    const rateLimit = asRecord((JSON.parse(json) as Record<string, unknown>).rate_limit);
    if (!rateLimit) return emptyQuota();
    return quotaFromWindows(parseApiWindow(rateLimit.primary_window), parseApiWindow(rateLimit.secondary_window));
  } catch {
    return emptyQuota();
  }
}

/**
 * How to enter this copy's **vendor CLI**, before any subcommand.
 *
 * Not `manifest.entry_args`: that is the ACP adapter this copy launches for a
 * Run (`codex-acp`), which is a different program and answers an app-server
 * request with `-32600 Invalid request`. The vendor CLI is the one the login
 * command enters, so it is derived from the login spec — `command` and
 * `managed_command` describe the same invocation and differ only in how many
 * elements name the CLI itself, so dropping the subcommand `command` carries
 * leaves exactly the managed entry (`["codex","login","--device-auth"]` has
 * two trailing subcommand arguments, so Codex's four-element managed command
 * enters with its first two).
 */
export function managedCliEntry(manifest: ToolManifest | null): { command: string; args: string[] } | null {
  if (!manifest) return { command: "codex", args: [] };
  const managed = manifest.login_command;
  const subcommand = (manifest.login?.command?.length ?? 0) - 1;
  if (!managed || subcommand < 0 || managed.length - subcommand < 1) return null;
  const entry = managed.slice(0, managed.length - subcommand);
  return { command: entry[0]!, args: entry.slice(1) };
}

/**
 * The environment Codex's app-server reads its own login from. Drop the whole
 * `CODEX_` prefix so the machine's shell cannot redirect the probe at a
 * different profile than the one the copy runs with, and the whole `OPENAI_`
 * prefix because an API key answers with the key's quota, not the
 * subscription's — a silently wrong number is worse than none. Both by prefix,
 * through the daemon's one helper rule. Do not name `OPENAI_API_KEY` alone.
 * Every other spelling of it would stay.
 */
function codexEnv(home: string, extra: Record<string, string>): Record<string, string> {
  // The daemon's one helper rule. `codex_cli` drops `OPENAI_`/`CODEX_`.
  // Do not keep a second list here.
  const env: Record<string, string> = helperProcessEnv(process.env, "codex_cli");
  Object.assign(env, extra);
  env.HOME = home;
  env.CODEX_HOME = join(home, ".codex");
  env.TERM = "dumb";
  return env;
}

function probeCodex(home: string, manifest: ToolManifest | null, timeoutSeconds: number): Promise<HostUsageQuota> {
  const entry = managedCliEntry(manifest);
  if (!entry) return Promise.resolve(failed("Reinstall this managed copy of Codex before reading usage."));
  return new Promise((resolve) => {
    const child = spawn(entry.command, [...entry.args, ...CODEX_APP_SERVER_ARGS], {
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
      env: codexEnv(home, manifest?.env ?? {}),
    });
    let settled = false;
    let buffer = "";
    let stderr = "";
    let account: HostUsageQuota["account"] = null;
    let accountDisplay: HostUsageQuota["account_display"] = null;
    let identityRead = false;
    let accountChanged = false;
    let pendingQuota: HostUsageQuota | null = null;
    const finish = (quota: HostUsageQuota) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      resolve(quota);
    };
    /** A refusal carries the numbers; fall back to it before reporting the error text. */
    const finishWithFailure = (message: string) => {
      const recovered = quotaFromRefusal(message);
      finish(recovered.available ? recovered : failed(message));
    };
    const timer = setTimeout(
      () => finishWithFailure(stderr.trim() || "Codex did not answer its rate-limit request in time."),
      Math.max(1, timeoutSeconds) * 1000,
    );
    timer.unref?.();
    child.on("error", (error) => finish(failed(`Codex could not be started: ${error.message}`)));
    child.on("close", () => finishWithFailure(stderr.trim() || "Codex exited before reporting its rate limits."));
    child.stderr?.on("data", (chunk: Buffer) => {
      // Bounded: a refusal body is small, and a chatty CLI must not grow this
      // without limit while the probe waits out its timeout.
      if (stderr.length < 65_536) stderr += chunk.toString("utf8");
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      // A line this long is not a JSON-RPC message; keeping only the tail
      // stops a child that emits carriage-return progress from growing this
      // without bound while the probe waits out its timeout.
      buffer = (lines.pop() ?? "").slice(-65_536);
      for (const line of lines) {
        if (!line.trim()) continue;
        let message: Record<string, unknown> | null;
        try {
          message = asRecord(JSON.parse(line));
        } catch {
          continue;
        }
        // A JSON-RPC error for an unparseable or unrecognised request carries
        // `id: null`. Do not filter on the ids we sent. That throws away the
        // message that said what was wrong, and the probe times out naming
        // nothing. Errors are read whatever id they carry.
        if (!message) continue;
        if (message.method === "account/updated" && identityRead) {
          accountChanged = true;
          continue;
        }
        const error = asRecord(message.error);
        if (message.id === 4 && pendingQuota) {
          const after = error ? null : codexRpcSubscriptionIdentity(message.result);
          const display = error ? null : codexSubscriptionDisplay(message.result);
          if (JSON.stringify(account) !== JSON.stringify(after) || accountDisplay?.email !== display?.email || (accountChanged && !after)) {
            finish({ ...failed("The Codex account changed during this check. Refresh usage again."), account: null });
          } else {
            pendingQuota.account = after;
            pendingQuota.account_display = display;
            finish(pendingQuota);
          }
          return;
        }
        if (message.id === 3) {
          // Older servers may lack routing/identity fields or reject this
          // read. Quota remains useful but cannot be assigned a guessed identity.
          if (!error) {
            account = codexRpcSubscriptionIdentity(message.result);
            accountDisplay = codexSubscriptionDisplay(message.result);
          }
          identityRead = true;
          child.stdin?.write(`${JSON.stringify({ id: 2, method: "account/rateLimits/read", params: {} })}\n`);
          continue;
        }
        if (!error && message.id !== 1 && message.id !== 2) continue;
        if (error) {
          if (message.id === 2 && typeof error.message === "string") {
            const recovered = quotaFromRefusal(error.message);
            if (recovered.available) {
              pendingQuota = recovered;
              child.stdin?.write(`${JSON.stringify({ id: 4, method: "account/read", params: { refreshToken: false } })}\n`);
              continue;
            }
          }
          // Checked before the handshake branch. An `initialize` that fails is
          // the real reason. Do not continue past it. The probe times out
          // naming the wrong thing.
          finishWithFailure(typeof error.message === "string"
            ? error.message
            : message.id === 1 ? "Codex refused to start its app-server." : "Codex refused the rate-limit request.");
          return;
        }
        if (message.id === 1) {
          child.stdin?.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
          child.stdin?.write(`${JSON.stringify({ id: 3, method: "account/read", params: { refreshToken: false } })}\n`);
          continue;
        }
        const quota = quotaFromRateLimitsResult(message.result);
        if (!quota.available) { finish(failed("Codex reported no rate-limit windows.")); return; }
        pendingQuota = quota;
        child.stdin?.write(`${JSON.stringify({ id: 4, method: "account/read", params: { refreshToken: false } })}\n`);
      }
    });
    child.stdin?.on("error", () => finish(failed("Codex closed its input before the rate-limit request was sent.")));
    child.stdin?.write(`${JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "rainver", version: "0.0.0" }, capabilities: { experimentalApi: true } } })}\n`);
  });
}

// --- Cursor CLI ------------------------------------------------------------

const CURSOR_USAGE_URL = "https://cursor.com/api/usage-summary";

// Billing boundaries are absolute instants. Never interpret a local clock in the Host timezone.
function cursorBillingTime(value: unknown): number {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(value)
    ? Date.parse(value) : NaN;
}

function cursorSession(value: unknown): { cookie: string; expires: number } | null {
  const token = asRecord(value)?.accessToken;
  if (typeof token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
  const payload = asRecord(JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")));
  const user = typeof payload?.sub === "string" ? payload.sub.split("|").at(-1) : null;
  const expires = num(payload?.exp);
  if (!user || !/^[A-Za-z0-9._-]{1,256}$/.test(user) || expires === null) return null;
  return { cookie: `WorkosCursorSessionToken=${user}%3A%3A${token}`, expires };
}

function cursorPlanPercent(value: unknown): number | null {
  const meter = asRecord(value);
  const reported = num(meter?.totalPercentUsed);
  if (reported !== null && reported >= 0) return reported;
  const used = num(meter?.used);
  const limit = num(meter?.limit);
  if (used === null || used < 0 || limit === null || limit <= 0) return null;
  return num(used / limit * 100);
}

/** Cursor's own models and the others spend separate allowances; a plan that merged them reports neither. */
function cursorPools(value: unknown, resets: string | null): NonNullable<HostUsageQuota["windows"]> {
  const meter = asRecord(value);
  return ([["cursor_own_models", "Cursor models", meter?.autoPercentUsed], ["cursor_other_models", "Other models", meter?.apiPercentUsed]] as const)
    .flatMap(([id, label, raw]) => {
      const used = num(raw);
      return used === null || used < 0 ? [] : [{ id, scope: "family" as const, label, used_pct: pct(used), resets }];
    });
}

async function probeCursor(home: string, state: RuntimeStateBoundary | null, timeoutSeconds: number): Promise<HostUsageQuota> {
  if (process.platform !== "linux") return failed("Cursor subscription quota is only supported with a Linux CLI login.");
  if (!state) return failed("Cursor credential location is unavailable for this installation.");
  const path = join(home, state.home_subdir, state.credential_file);
  let session: ReturnType<typeof cursorSession>;
  let fingerprint: string;
  try {
    const login = await readFile(path, "utf8");
    session = cursorSession(JSON.parse(login));
    fingerprint = createHash("sha256").update(login).digest("hex");
  } catch {
    return failed("Cursor CLI login is missing or unreadable for this installation.");
  }
  if (!session) return failed("Cursor CLI login is invalid for this installation.");
  if (session.expires <= Date.now() / 1000 + 60) {
    return failed("Cursor quota is temporarily unavailable until the CLI refreshes its expiring or expired access token.");
  }

  const signal = AbortSignal.timeout(Math.max(1, timeoutSeconds) * 1000);
  try {
    const response = await fetch(CURSOR_USAGE_URL, {
      redirect: "error",
      signal,
      headers: { Accept: "application/json", Cookie: session.cookie },
    });
    const summary = response.ok ? asRecord(await response.json()) : null;
    if (fingerprint !== await loginFileFingerprint(path)) {
      return { ...failed("The Cursor login changed during this check. Refresh usage again."), account: null };
    }
    if (!response.ok) return failed(`Cursor usage API returned HTTP ${response.status}.`);
    const individual = asRecord(summary?.individualUsage);
    const used = cursorPlanPercent(individual?.plan);
    if (used === null) return failed("Cursor usage API did not report a measured individual plan quota.");
    const start = cursorBillingTime(summary?.billingCycleStart);
    const reset = cursorBillingTime(summary?.billingCycleEnd);
    if (Number.isFinite(reset) && reset <= Date.now()) return failed("Cursor usage API reported a billing cycle that has already ended.");
    return {
      ...emptyQuota(),
      available: true,
      windows: [{
        id: "cursor_billing_cycle",
        scope: "account",
        label: "Billing cycle",
        used_pct: pct(used),
        ...(start <= Date.now() && start < reset ? { starts_at: new Date(start).toISOString() } : {}),
        resets: Number.isFinite(reset) ? `Resets ${new Date(reset).toISOString()}` : null,
      }, ...cursorPools(individual?.plan, Number.isFinite(reset) ? `Resets ${new Date(reset).toISOString()}` : null)],
    };
  } catch {
    return failed(signal.aborted
      ? "Cursor usage API did not answer in time."
      : "Cursor usage API was unreachable or returned an unreadable response.");
  }
}

// --- Entry point -----------------------------------------------------------

type UsageProbeFrame = {
  force?: boolean;
  runtime_key: string;
  installation: string;
  login: RuntimeLoginSpec | null;
  state?: RuntimeStateBoundary | null;
  timeout_seconds: number;
};

/**
 * An added account is asked only while its login is known to be its own; the
 * numbers of any other login must not be filed under it.
 */
export async function probeUsage(
  frame: UsageProbeFrame,
  reportClaude?: (check: ClaudeQuotaCheck & { elapsed_ms: number }) => void,
): Promise<HostUsageQuota> {
  try {
    return await withAccountProbe(frame.runtime_key, frame.installation, frame.state, {}, () => probeCopyUsage(frame, reportClaude));
  } catch (error) {
    if (!(error instanceof AccountNotProbed)) throw error;
    // `account: null` ends the reading the control plane still holds.
    return { ...failed(error.message), ...(error.foreign ? { account: null } : {}) };
  }
}

async function probeCopyUsage(
  frame: UsageProbeFrame,
  reportClaude?: (check: ClaudeQuotaCheck & { elapsed_ms: number }) => void,
): Promise<HostUsageQuota> {
  const started = performance.now();
  // The shared declaration decides which reader, if any, a runtime has. A
  // runtime without one (OpenCode bills through whichever provider it is
  // pointed at; MiniMax Code's login exposes no documented quota) is answered
  // without launching its CLI or reading its login.
  const reader = subscriptionUsageProbe(frame.runtime_key);
  if (!reader) return { ...emptyQuota(), error: `${frame.runtime_key} reports no subscription quota.` };
  const copy = copyHome(frame.runtime_key, frame.installation);
  if (!copy) {
    if (reader.probe === "claude_oauth_usage") reportClaude?.({ outcome: "copy_missing", elapsed_ms: Math.round(performance.now() - started) });
    return failed(`This host does not have ${frame.runtime_key} ${frame.installation} installed.`);
  }
  switch (reader.probe) {
    case "cursor_usage_summary":
      return probeCursor(copy.home, frame.state ?? null, frame.timeout_seconds);
    case "antigravity_status_line":
      return probeAntigravity(copy.home, frame.timeout_seconds, copy.manifest?.command ?? "agy", copy.manifest?.entry_args ?? [], installationAccountId(frame.installation) !== null);
    case "claude_oauth_usage": {
      const path = join(copy.home, frame.state?.home_subdir ?? ".claude", frame.state?.credential_file ?? ".credentials.json");
      const before = await loginFileFingerprint(path);
      const check: ClaudeQuotaCheck = { outcome: "measured" };
      const quota = await probeClaude(path, frame.timeout_seconds, check, frame.force === true && reader.force_refresh === true);
      const changed = before !== await loginFileFingerprint(path);
      if (changed) check.outcome = "credentials_changed";
      reportClaude?.({ ...check, elapsed_ms: Math.round(performance.now() - started) });
      if (changed) return { ...failed("The Claude login changed during this check. Refresh usage again."), account: null };
      return quota;
    }
    case "codex_app_server": {
      const path = join(copy.home, ".codex", "auth.json");
      const before = await loginFileFingerprint(path);
      const quota = await probeCodex(copy.home, copy.manifest, frame.timeout_seconds);
      const after = await loginFileFingerprint(path);
      // A login/token replacement during the RPC makes its account ambiguous.
      if (before !== after) return { ...failed("The Codex login changed during this check. Refresh usage again."), account: null };
      return quota;
    }
  }
}
