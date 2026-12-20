import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { mkdtemp, open, realpath, rename, rm, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { filterAmbientEnv } from "./providerBinding.js";

const exec = promisify(execFile);
const REFRESH_WINDOW_MS = 5 * 60_000;
const PROBE_RENEWAL_MARGIN_MS = 10 * 60_000;
const REFRESH_TIMEOUT_MS = 35_000;
const RETRY_DELAY_MS = 30_000;
const MAX_FILE_BYTES = 128 * 1024;
const HOST_NETWORK_ENV = [
  "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY",
  "https_proxy", "http_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
] as const;

export type ClaudeLoginReadiness = "ready" | "login_required" | "login_refresh_unavailable";
type ReadinessFailure = Exclude<ClaudeLoginReadiness, "ready">;

type LoginMetadata = NonNullable<Awaited<ReturnType<typeof readLogin>>>;

interface RefreshDiagnostics {
  command: "completed" | "timed_out" | "output_limit" | "failed_to_start" | "exit_nonzero";
  exit_code?: number;
  http_status?: number;
  vendor_reason?: "invalid_grant" | "refresh_token_invalid";
}

interface LoginCheck {
  readiness: ClaudeLoginReadiness;
  reason: "missing_login" | "expired_login" | "valid_access" | "retry_delay" | "credentials_updated"
    | "credentials_removed" | "refresh_refused" | "refresh_unconfirmed" | "check_unavailable";
  prior_access_expires_in_ms?: number | null;
  credentials_changed?: boolean;
  refresh?: RefreshDiagnostics;
}

export type ClaudeLoginReporter = (check: LoginCheck & { joined: boolean; elapsed_ms: number }) => void;

const pending = new Map<string, Promise<LoginCheck>>();
const recentFailures = new Map<string, { generation: string; until: number; result: ReadinessFailure }>();

async function readLogin(storage: string) {
  let file;
  try {
    file = await open(join(storage, ".credentials.json"), constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error("Invalid Claude login file");
    const contents = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(contents, 0, contents.length, 0);
    const oauth = JSON.parse(contents.toString("utf8", 0, bytesRead))?.claudeAiOauth;
    const hasAccess = typeof oauth?.accessToken === "string" && oauth.accessToken.length > 0;
    const hasRefresh = typeof oauth?.refreshToken === "string" && oauth.refreshToken.length > 0;
    if (!hasAccess && !hasRefresh) return null;
    return {
      // Only these fields may cross the read-only namespace boundary.
      access: hasAccess ? { accessToken: oauth.accessToken, expiresAt: oauth.expiresAt,
        scopes: oauth.scopes, subscriptionType: oauth.subscriptionType, rateLimitTier: oauth.rateLimitTier } : null,
      generation: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`,
      accessExpiresAt: hasAccess && Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : 0,
      canRefresh: hasRefresh && (!Number.isFinite(oauth.refreshTokenExpiresAt) || oauth.refreshTokenExpiresAt > Date.now()),
    };
  } finally {
    await file.close();
  }
}

function hasUsableLogin(login: LoginMetadata | null, now: number): login is LoginMetadata {
  return login !== null && (login.accessExpiresAt > now || login.canRefresh);
}

export function claudeLoginStorage(
  home: string,
  state: { home_subdir: string; credential_file: string } | null | undefined,
): string | null {
  return state?.home_subdir === ".claude" && state.credential_file === ".credentials.json" ? join(home, ".claude") : null;
}

/** Passive status; an unreadable file leaves the login unconfirmed. */
export async function claudeLoginStatus(storage: string): Promise<boolean | null> {
  try {
    const login = await readLogin(storage);
    return hasUsableLogin(login, Date.now());
  } catch {
    return null;
  }
}

/** A catalog probe uses a fresh grant or waits for a Run to prepare it. */
export async function claudeProbeReadiness(storage: string): Promise<"ready" | "deferred" | "unavailable"> {
  try {
    const login = await readLogin(storage);
    const now = Date.now();
    if (!hasUsableLogin(login, now)) return "unavailable";
    return login.canRefresh && login.accessExpiresAt <= now + PROBE_RENEWAL_MARGIN_MS ? "deferred" : "ready";
  } catch {
    return "unavailable";
  }
}

async function readRefreshDiagnostics(path: string): Promise<Pick<RefreshDiagnostics, "http_status" | "vendor_reason">> {
  try {
    const file = await open(path, "r");
    try {
      const { size } = await file.stat();
      const tail = Buffer.alloc(Math.min(size, MAX_FILE_BYTES));
      const { bytesRead } = await file.read(tail, 0, tail.length, Math.max(0, size - tail.length));
      // Native auth status can exit zero even after a failed renewal.
      // Only recognize explicit rejection of the grant. A bare HTTP status
      // also occurs without a confirmed token rejection.
      const result: Pick<RefreshDiagnostics, "http_status" | "vendor_reason"> = {};
      for (const line of tail.toString("utf8", 0, bytesRead).split("\n")) {
        if (/OAuth refresh token is no longer valid/i.test(line)) result.vendor_reason ??= "refresh_token_invalid";
        if (!/OAuth refresh failed(?: \(expected\))?:/i.test(line)) continue;
        if (/\binvalid_grant\b/i.test(line)) result.vendor_reason = "invalid_grant";
        const status = /\b(?:status code |HTTP )([45]\d\d)\b/i.exec(line);
        if (status) result.http_status = Number(status[1]);
      }
      return result;
    } finally {
      await file.close();
    }
  } catch {
    return {};
  }
}

async function refreshWithClaude(executable: string, storage: string): Promise<RefreshDiagnostics> {
  const scratch = await mkdtemp(join(tmpdir(), "rainver-claude-auth-"));
  const diagnostics = join(scratch, "auth.log");
  const env = filterAmbientEnv(process.env);
  delete env.SSH_AUTH_SOCK;
  for (const key of HOST_NETWORK_ENV) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  try {
    // A fixed authentication command gets only its installation's credential
    // store. Agent settings, workspaces and tool channels are outside this call.
    const commandResult = await exec(executable, ["--setting-sources", "", "--debug-file", diagnostics, "auth", "status", "--json"], {
      cwd: scratch,
      env: {
        ...env,
        HOME: scratch,
        CLAUDE_CONFIG_DIR: scratch,
        CLAUDE_SECURESTORAGE_CONFIG_DIR: storage,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
      },
      timeout: REFRESH_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: MAX_FILE_BYTES,
    }).then<RefreshDiagnostics, RefreshDiagnostics>(() => ({ command: "completed", exit_code: 0 }), error => {
      if (typeof error.code === "number") return { command: "exit_nonzero", exit_code: error.code };
      if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { command: "output_limit" };
      if (error.killed && error.signal === "SIGKILL") return { command: "timed_out" };
      return { command: "failed_to_start" };
    });
    return { ...commandResult, ...await readRefreshDiagnostics(diagnostics) };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function ensureReady(storage: string, executable: string): Promise<LoginCheck> {
  const before = await readLogin(storage);
  const now = Date.now();
  const context = { prior_access_expires_in_ms: before?.accessExpiresAt ? before.accessExpiresAt - now : null };
  if (!before) return { ...context, readiness: "login_required", reason: "missing_login" };
  if (before.accessExpiresAt <= now && !before.canRefresh) return { ...context, readiness: "login_required", reason: "expired_login" };
  if (before.accessExpiresAt > now + REFRESH_WINDOW_MS || !before.canRefresh) {
    return { ...context, readiness: "ready", reason: "valid_access" };
  }

  const recent = recentFailures.get(storage);
  if (recent && recent.generation === before.generation && recent.until > now) {
    return { ...context, readiness: before.accessExpiresAt > now ? "ready" : recent.result, reason: "retry_delay" };
  }
  recentFailures.delete(storage);
  const refresh = await refreshWithClaude(executable, storage);
  // The canonical file is the authority, including when a native CLI or an
  // interactive sign-in updated it while this command held its native lock.
  let after: LoginMetadata | null;
  try {
    after = await readLogin(storage);
  } catch {
    return { ...context, readiness: "login_refresh_unavailable", reason: "check_unavailable", refresh };
  }
  if (!after) return { ...context, readiness: "login_required", reason: "credentials_removed", credentials_changed: true, refresh };
  const credentialsChanged = after.generation !== before.generation;
  const evidence = { ...context, credentials_changed: credentialsChanged, refresh };
  const validAccess = after.accessExpiresAt > Date.now();
  if (credentialsChanged && validAccess) return { ...evidence, readiness: "ready", reason: "credentials_updated" };
  const result = refresh.vendor_reason || !after.canRefresh ? "login_required" : "login_refresh_unavailable";
  recentFailures.set(storage, { generation: after.generation, until: Date.now() + RETRY_DELAY_MS, result });
  return {
    ...evidence,
    readiness: validAccess ? "ready" : result,
    reason: refresh.vendor_reason ? "refresh_refused" : after.canRefresh ? "refresh_unconfirmed" : "expired_login",
  };
}

/** One preparation per native credential directory, before any eligible Run. */
export async function prepareClaudeLogin(
  storage: string,
  executable: string,
  report?: ClaudeLoginReporter,
): Promise<ClaudeLoginReadiness> {
  const started = performance.now();
  const canonical = await realpath(storage).catch(() => storage);
  const prior = pending.get(canonical);
  const preparation = prior ?? ensureReady(canonical, executable)
    .catch((): LoginCheck => ({ readiness: "login_refresh_unavailable", reason: "check_unavailable" }))
    .finally(() => pending.delete(canonical));
  if (!prior) pending.set(canonical, preparation);
  const check = await preparation;
  report?.({ ...check, joined: !!prior, elapsed_ms: Math.round(performance.now() - started) });
  return check.readiness;
}

// One volatile, read-only view of an installation while its sandboxed clients
// are running. Bind the directory: a file bind would pin the first inode.
interface AccessView {
  directory: string;
  users: number;
  timer?: NodeJS.Timeout;
  generation?: string;
  updating?: Promise<void>;
}
const views = new Map<string, Promise<AccessView>>();

async function createView(): Promise<AccessView> {
  if ((await statfs("/dev/shm")).type !== 0x01021994) throw new Error("Claude sandbox requires a memory filesystem");
  return { directory: await mkdtemp("/dev/shm/rainver-claude-"), users: 0 };
}

export async function holdClaudeAccess(storage: string, executable: string,
  report: ClaudeLoginReporter) {
  const key = await realpath(storage);
  let creating = views.get(key);
  if (!creating) {
    creating = createView().catch(error => { views.delete(key); throw error; });
    views.set(key, creating);
  }
  const view = await creating;
  view.users++;
  const file = join(view.directory, ".credentials.json");
  const release = async () => {
    view.users--;
    if (view.users > 0) return;
    views.delete(key);
    clearTimeout(view.timer);
    await view.updating?.catch(() => {});
    await rm(view.directory, { recursive: true, force: true });
  };
  async function update(renew: boolean) {
    let delay = RETRY_DELAY_MS;
    try {
      if (renew) {
        await prepareClaudeLogin(key, executable, check => {
          if (check.reason !== "valid_access") report(check);
        });
      }
      const login = await readLogin(key);
      if (!login?.access || login.accessExpiresAt <= Date.now()) {
        await rm(file, { force: true });
        view.generation = undefined;
        throw new Error("Claude access unavailable");
      }
      if (view.generation !== login.generation) {
        await writeFile(file + ".tmp", JSON.stringify({ claudeAiOauth: login.access }), { mode: 0o600 });
        await rename(file + ".tmp", file);
        view.generation = login.generation;
      }
      const remaining = login.accessExpiresAt - Date.now() - REFRESH_WINDOW_MS;
      if (remaining > 0) delay = Math.min(remaining + 50, 60_000);
    } finally {
      if (view.users) {
        view.timer = setTimeout(() => {
          const started = performance.now();
          view.updating = update(true).finally(() => { view.updating = undefined; });
          void view.updating.catch(() => report({ readiness: "login_refresh_unavailable", reason: "check_unavailable", joined: false, elapsed_ms: Math.round(performance.now() - started) }));
        }, delay);
        view.timer.unref();
      }
    }
  }
  try {
    if (!view.updating) {
      clearTimeout(view.timer);
      view.updating = update(false).finally(() => { view.updating = undefined; });
    }
    await view.updating;
    return { directory: view.directory, release };
  } catch (error) {
    await release();
    throw error;
  }
}
