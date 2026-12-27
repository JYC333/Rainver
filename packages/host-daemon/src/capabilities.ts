import { statSync } from "node:fs";
import { join } from "node:path";
import { isOwnCliUpdateRuntimeKey, type RuntimeNativeAccount, loginEmbeddedInState } from "@rainver/protocol";
import {probeReadOnlyWorkspace} from './readOnlyWorkspace.js';
import { spawn } from "node:child_process";
import { resolvePackagedAdapter } from "./adapterInstallation.js";
import { helperProcessEnv } from "./providerBinding.js";
import { heldAccounts, installedTools, loggedIn, managedInstallationId, OWN_INSTALLATION, rollbackTargetFor, type ToolLoginSpec, type ToolManifest, type ToolStateBoundary } from "./tools.js";
import { inspectAccount } from "./accountProbe.js";
import { antigravityLogoutAvailable, loginFilesOf } from "./antigravityLogin.js";
import { nativeAccountsCapability, nativeAccountsOf, reportedAccount } from "./nativeAccounts.js";
import type { OwnCopyCandidate, RuntimeOptions, RuntimeAccount } from "@rainver/protocol";
import { homedir } from "node:os";
import { terminalAuthAvailable } from "./terminalAuth.js";
import { findOwnCopy } from "./ownCopies.js";

/**
 * The daemon discovers whatever the machine already has installed — it
 * never installs or manages an own CLI's version tree on its own initiative (that would make it
 * a second `runtimeTools` service; ADR 0016 keeps execution-host capability
 * discovery to "what is on PATH right now").
 *
 * *Which* runtimes to look for is the control plane's knowledge, not this
 * daemon's: the adapter specs name them and `hello_ack` passes them down
 * (`runtime_probes`). The daemon itself only ever looks for `git`.
 */
const ALWAYS_PROBED = ["git"] as const;

/** A binary name the capability probe reports, as the adapter spec names it. */
export type ProbedBinary = string;

/** One copy of a runtime on this machine. */
export interface RuntimeInstallation {
  /** `own` or `managed:<version>`, with `~<account id>` for an added account. */
  id: string;
  native_account?: RuntimeNativeAccount;
  version: string | null;
  /** Vendor CLI version, when the managed adapter bundles a separate CLI. */
  runtime_version: string | null;
  health_check_protocol?: "acp" | null;
  /** Whether its native login state exists; ACP session availability lives in options. */
  logged_in: boolean | null;
  /** What this copy reports through ACP; null when it could not be asked. */
  options: RuntimeOptions | null;
  /** The accounts a multi-account CLI holds; absent for single-account runtimes. */
  accounts?: RuntimeAccount[];
  /** The login lives inside this copy's state store, so Agents cannot use it (`embeddedLogin.ts`). */
  login_unshareable?: true;
  /** This copy's own logout can be run although its adapter declares no login command. */
  logout_available?: true;
  /** The version this copy can be rolled back to; null when there is none. */
  rollback_version?: string | null;
}

/** What the server says to look for, per runtime key (`hello_ack.runtime_probes`). */
export interface RuntimeLookup {
  argv?: string[];
  runtime_key: string;
  /** The PATH binary of the machine's own install; null for a managed-only runtime. */
  runtime: string | null;
  /** For a runtime with no fixed PATH binary: where its own copy might be, verified by ACP handshake (`ownCopies.ts`). */
  own_candidates?: readonly OwnCopyCandidate[];
  /** The CLI login command, when the runtime has one. */
  login: ToolLoginSpec | null;
  /** Where its credential lives, by which a login is recognised; null for a runtime with no declared boundary. The catalog is the one source: no copy records it. */
  state?: ToolStateBoundary | null;
}

/**
 * What this machine can run. One identity for a runtime on a host — the
 * runtime key and the copy — and everything about a copy lives on the
 * copy. `runtimes`/`versions` are the plain PATH inventory (vendor
 * binaries and git), for display and for readers that do not know
 * installations.
 */
export interface DaemonCapabilities {
  execution_workspaces?: {version:1|2;reclaim?:1|2|3|4|5|6|7;shared_review?:1;preserve_source?:1;lifecycle?:1};
  native_workspace_integration?:true;
  /** The native integration replays a batch's commits onto the target (publication strategy `rebase`). */
  native_workspace_rebase?:true;
  /** The controlled `prepare` replays a rebase plan into its isolated candidate. */
  controlled_workspace_rebase?:true;
  workspace_merge_preview?:true;
  workspace_read_only?:{supported:boolean;mechanism:"bwrap-v1";reason:string|null;observe?:1};
  runtimes: ProbedBinary[];
  versions: Partial<Record<ProbedBinary, string>>;
  /** Every copy of every runtime, keyed by runtime key. */
  installations: Record<string, RuntimeInstallation[]>;
}

/** Logical workspace keys currently become filenames containing colons. Native
 * Windows cannot represent those resources, so it must refuse this capability. */
export function executionWorkspaceCapability(platform:NodeJS.Platform=process.platform):DaemonCapabilities['execution_workspaces']{
  // reclaim:1 = proof-checked branch release, owned-ref release, epoch and sequence-floor fences.
  // reclaim:2 = journaled ref operations (a reply proves the operation ended), Run-history
  // keeper epochs (renewal fence) and paged history inventory. The server releases only with 2.
  // reclaim:3 = settling earlier ref operations (finished result, or cancelled for good) under the
  // Task lease; the server resumes a deletion claimed before its source fence only through it.
  // reclaim:4 = that settle first keeps every dependent commit under an independent keeper ref
  // (refs/rainver/source-keepers/, which no release list can name), then settles and restores the
  // shared name in the same operation; a shared `sources` ref is deleted only by a fence-marked request.
  // reclaim:5 = explicitly reviewed exact-tip discard through the same release fences.
  // shared_review:1 = a read-only delegated review mounts an existing workspace
  // read-only at a frozen `review_commit` under a shared lease (workspaceReview.ts).
  // reclaim:6 = durable adopting-parent checkpoint before child release.
  // reclaim:7 = later pages release owner recovery refs backed by the completed
  // release's exact durable Run-history keepers, including rewritten versions.
  return platform==='win32'?undefined:{version:2,reclaim:7,shared_review:1,preserve_source:1,lifecycle:1};
}

export function probeVersion(bin: string, timeoutMs = 4000, options: { args?: string[]; env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    // The version probe gets the same helper environment every other probe
    // does. Do not spawn it with the machine's whole environment. That
    // includes vendor keys.
    const child = spawn(bin, options.args ?? ["--version"], {
      env: helperProcessEnv(options.env ?? process.env),
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      resolve(null);
    }, timeoutMs);
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString("utf8")).slice(-4000);
    });
    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code === 0 ? stdout.trim().split("\n")[0]!.slice(0, 200) : null);
    });
  });
}

/**
 * How long a set of ACP-probed options stays usable. The answer changes only
 * when a CLI is reconfigured or upgraded, while the capability probe itself
 * runs every heartbeat — so this is cached rather than re-asked, because each
 * ask starts an agent process.
 */
const OPTIONS_TTL_MS = 15 * 60 * 1000;
const TRANSIENT_RETRY_BASE_MS = 15 * 1000;
const TRANSIENT_RETRY_MAX_MS = 60 * 1000;
/** Upper bound for keeping the last good option list across transient probe failures in the same scope. */
const LAST_GOOD_MAX_AGE_MS = 60 * 60 * 1000;
const MAX_OPTIONS_CACHE_ENTRIES = 64;

interface OptionsCacheEntry {
  scope: string;
  at: number;
  nextRetryAt: number;
  transientFailures: number;
  value: RuntimeOptions | null;
  lastGood: { at: number; value: RuntimeOptions } | null;
}

const optionsCache = new Map<string, OptionsCacheEntry>();
const optionsInFlight = new Map<string, { scope: string; pending: Promise<RuntimeOptions | null> }>();

function hasSwitchableModelOptions(options: RuntimeOptions["config_options"]): boolean {
  return options.some(
    (option) =>
      option.category === "model"
      && option.type === "select"
      && option.options.some((choice) => choice.value !== "default" && choice.value !== "default[]"),
  );
}

function runtimeKeyFromCacheKey(key: string): string {
  const at = key.indexOf("@");
  return at === -1 ? key : key.slice(0, at);
}

function isTransientOptionsFailure(value: RuntimeOptions | null, runtimeKey?: string): boolean {
  if (value === null) return true;
  if (value.session_available === false) return false;
  if (runtimeKey === "acp_cursor" && !hasSwitchableModelOptions(value.config_options)) return true;
  return value.session_available === null && value.config_options.length === 0;
}

function hasRetainableOptions(value: RuntimeOptions | null, runtimeKey?: string): value is RuntimeOptions {
  if (value === null || value.session_available === false) return false;
  if (runtimeKey === "acp_cursor") return hasSwitchableModelOptions(value.config_options);
  return value.config_options.length > 0 || value.session_available === true;
}

function setOptionsCacheEntry(key: string, entry: OptionsCacheEntry): void {
  if (optionsCache.has(key)) optionsCache.delete(key);
  optionsCache.set(key, entry);
  while (optionsCache.size > MAX_OPTIONS_CACHE_ENTRIES) {
    const oldest = optionsCache.keys().next().value;
    if (oldest === undefined) break;
    optionsCache.delete(oldest);
  }
}

/**
 * Metadata-only credential scope token (never reads secret bytes — ADR 0008).
 * Any logout, re-login, credential replacement, or account change alters this
 * token and immediately invalidates cached and retained option lists.
 */
function credentialScopeToken(
  home: string,
  state: ToolStateBoundary | null | undefined,
  loggedInNow: boolean | null,
  accounts: RuntimeAccount[] | undefined,
): string {
  const accountsToken = accounts?.length
    ? accounts.map((account) => `${account.id}:${account.kind}`).sort().join(",")
    : "";
  if (!state) return `no-state:${loggedInNow ?? "null"}:${accountsToken}`;
  const fileToken = state.path_bound_login ? "path-bound" : loginFilesOf(state).map((file) => {
    try {
      const stat = statSync(join(home, file));
      return `${stat.dev}:${stat.ino}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    } catch {
      return "absent";
    }
  }).join("+");
  return `${loggedInNow ?? "null"}:${fileToken}:${accountsToken}`;
}

/** Exported for tests: the next `detectCapabilities` re-asks every runtime. */
export function __clearRuntimeOptionsCache(): void {
  optionsCache.clear();
  optionsInFlight.clear();
  cliLoginSupport.clear();
}

/** A reconnect is a useful retry boundary, without throwing away valid catalogs. */
export function clearFailedRuntimeOptionsCache(): void {
  for (const [key, cached] of optionsCache) {
    if (cached.transientFailures === 0 && !isTransientOptionsFailure(cached.value, runtimeKeyFromCacheKey(key))) continue;
    if (cached.lastGood) {
      cached.nextRetryAt = 0;
      cached.transientFailures = 0;
    } else {
      optionsCache.delete(key);
    }
  }
}

/** Authentication or installation changes invalidate this copy's cached and retained options immediately. */
export function clearRuntimeOptionsCache(runtimeKey: string, installation?: string): void {
  const prefix = installation !== undefined ? `${runtimeKey}@${installation}` : `${runtimeKey}@`;
  for (const key of new Set([...optionsCache.keys(), ...optionsInFlight.keys()])) {
    const matches = installation !== undefined
      ? key === prefix || key.startsWith(`${prefix}:`)
      : key.startsWith(prefix);
    if (!matches) continue;
    optionsCache.delete(key);
    optionsInFlight.delete(key);
  }
}

/**
 * Reads a copy's passive login state and multi-account inventory once per
 * heartbeat so capability scoping and reporting never duplicate filesystem or
 * keychain probes.
 */
async function readCopyAuthSnapshot(
  runtimeKey: string,
  home: string,
  state: ToolStateBoundary | null | undefined,
  version: string | null,
): Promise<{
  embedded: boolean;
  accounts: RuntimeAccount[] | undefined;
  stateLoggedIn: boolean | null;
}> {
  if (loginEmbeddedInState(state, version)) {
    return { embedded: true, accounts: undefined, stateLoggedIn: null };
  }
  const accounts = heldAccounts(home, state);
  const stateLoggedIn = state ? await loggedIn(runtimeKey, home, state) : null;
  return { embedded: false, accounts, stateLoggedIn };
}

function loginReportFromSnapshot(
  snapshot: { embedded: boolean; accounts: RuntimeAccount[] | undefined; stateLoggedIn: boolean | null },
  state: ToolStateBoundary | null | undefined,
  options: RuntimeOptions | null,
): Pick<RuntimeInstallation, "logged_in" | "accounts" | "login_unshareable"> {
  if (snapshot.embedded) return { logged_in: null, login_unshareable: true };
  const resolvedLoggedIn = state
    ? snapshot.stateLoggedIn
    : options?.auth_methods?.length
      ? options.session_available ?? null
      : null;
  return { logged_in: resolvedLoggedIn, ...(snapshot.accounts ? { accounts: snapshot.accounts } : {}) };
}

/** Built-ins with an explicit host login command keep that flow authoritative. */
function reportedOptions(login: ToolLoginSpec | null, options: RuntimeOptions | null): RuntimeOptions | null {
  if (!login || !options?.auth_methods?.length) return options;
  return { ...options, auth_methods: [] };
}

const cliLoginSupport = new Map<string, Promise<boolean>>();

function supportsManagedCliLogin(manifest: ToolManifest, entryArgs: string[]): Promise<boolean> {
  const key = `${manifest.command}\0${entryArgs.join("\0")}`;
  const cached = cliLoginSupport.get(key);
  if (cached) return cached;
  const result = new Promise<boolean>((resolve) => {
    let settled = false;
    // The denylist the rest of the daemon uses. A new vendor key is dropped
    // here too. Do not keep a second list of two names.
    const env: Record<string, string | undefined> = {
      ...helperProcessEnv(process.env, manifest.runtime_key ?? ""),
      ...manifest.env,
      HOME: manifest.home,
    };
    const child = spawn(manifest.command, [...entryArgs, "login", "--help"], {
      cwd: manifest.home,
      env,
      stdio: "ignore",
    });
    const finish = (supported: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(supported);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
      finish(false);
    }, 4_000);
    timer.unref?.();
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
  });
  cliLoginSupport.set(key, result);
  return result;
}

/**
 * Agents that advertise ACP auth but need their own top-level `login`
 * command first. This is a fixed managed command, not a remotely
 * programmable shell. A manifest that omits `entry_args` is probed with no
 * prefix when its command is not Node. A Node manifest that omits
 * `entry_args` is not probed. Reinstall that copy so the manifest carries
 * the prefix. Do not guess a Node prefix.
 */
async function withManagedCliLogin(manifest: ToolManifest, options: RuntimeOptions | null): Promise<RuntimeOptions | null> {
  if (manifest.login || !options || options.cli_login_available || !terminalAuthAvailable()
    || options.auth_methods?.some(method => method.type === "terminal")) return options;
  // Only Agents that advertised ACP Agent Auth but cannot complete it until
  // their own CLI has credentials.
  if (!options.auth_methods?.some((method) => method.type === "agent")) return options;
  const entryArgs = manifest.entry_args ?? (manifest.command === process.execPath ? null : []);
  if (!entryArgs) return options;
  if (!(await supportsManagedCliLogin(manifest, entryArgs))) return options;
  return {
    ...options,
    // ACP remains authoritative. This is a Rainver-owned fallback and does
    // not masquerade as an Agent-advertised authentication method.
    cli_login_available: true,
  };
}

async function runtimeOptions(
  key: string,
  scope: string,
  canRetainLastGood: boolean,
  ask: () => Promise<RuntimeOptions | null | undefined>,
): Promise<RuntimeOptions | null> {
  const now = Date.now();
  let cached = optionsCache.get(key);
  if (cached && cached.scope !== scope) {
    optionsCache.delete(key);
    optionsInFlight.delete(key);
    cached = undefined;
  }
  if (cached && !canRetainLastGood && cached.lastGood) {
    cached.lastGood = null;
  }
  if (cached && now < cached.nextRetryAt) {
    if (cached.transientFailures > 0) {
      if (canRetainLastGood && cached.lastGood && now - cached.lastGood.at <= LAST_GOOD_MAX_AGE_MS) {
        return cached.lastGood.value;
      }
      return cached.value;
    }
    return cached.value;
  }
  const prior = optionsInFlight.get(key);
  if (prior && prior.scope === scope) return prior.pending;
  const pending = Promise.resolve().then(ask).then((value) => {
    const active = optionsInFlight.get(key);
    if (active?.pending !== pending) {
      const latest = optionsCache.get(key);
      return latest?.scope === scope ? (latest.lastGood?.value ?? latest.value) : null;
    }
    const current = optionsCache.get(key);
    const sameScope = current?.scope === scope ? current : undefined;
    if (value === undefined) {
      if (!sameScope) return null;
      if (sameScope.transientFailures > 0 && canRetainLastGood && sameScope.lastGood && Date.now() - sameScope.lastGood.at <= LAST_GOOD_MAX_AGE_MS) {
        return sameScope.lastGood.value;
      }
      return sameScope.value;
    }
    const settledAt = Date.now();
    const runtimeKey = runtimeKeyFromCacheKey(key);
    if (isTransientOptionsFailure(value, runtimeKey)) {
      const failures = (sameScope?.transientFailures ?? 0) + 1;
      const delay = Math.min(TRANSIENT_RETRY_MAX_MS, TRANSIENT_RETRY_BASE_MS * (2 ** (failures - 1)));
      const retained = canRetainLastGood && sameScope?.lastGood && settledAt - sameScope.lastGood.at <= LAST_GOOD_MAX_AGE_MS
        ? sameScope.lastGood
        : null;
      setOptionsCacheEntry(key, {
        scope,
        at: settledAt,
        nextRetryAt: settledAt + delay,
        transientFailures: failures,
        value,
        lastGood: retained,
      });
      return retained ? retained.value : value;
    }
    if (value !== null && value.session_available === false) {
      setOptionsCacheEntry(key, {
        scope,
        at: settledAt,
        nextRetryAt: settledAt + OPTIONS_TTL_MS,
        transientFailures: 0,
        value,
        lastGood: null,
      });
      return value;
    }
    const lastGood = canRetainLastGood && hasRetainableOptions(value, runtimeKey)
      ? { at: settledAt, value }
      : null;
    setOptionsCacheEntry(key, {
      scope,
      at: settledAt,
      nextRetryAt: settledAt + OPTIONS_TTL_MS,
      transientFailures: 0,
      value,
      lastGood,
    });
    return value;
  }).finally(() => {
    if (optionsInFlight.get(key)?.pending === pending) optionsInFlight.delete(key);
  });
  optionsInFlight.set(key, { scope, pending });
  return pending;
}

/**
 * The added accounts of one copy, each reported as its own installation with
 * its own sign-in state and options: accounts can differ in models and plan.
 */
async function accountInstallations(
  lookup: RuntimeLookup,
  copy: RuntimeInstallation,
  program: string,
  login: ToolLoginSpec | null,
  askOptions: AskRuntimeOptions | undefined,
): Promise<RuntimeInstallation[]> {
  if (!lookup.state || copy.login_unshareable || !nativeAccountsCapability().supported) return [];
  const reported: RuntimeInstallation[] = [];
  for (const { record, home, installation } of nativeAccountsOf(lookup.runtime_key, copy.id)) {
    const status = await inspectAccount(lookup.runtime_key, installation, lookup.state).catch(() => "unconfirmed" as const);
    // Only a login a Run may use counts; `native_account` says when it is one that is there but not usable.
    const loggedInNow = status === "signed_in";
    // A disabled, foreign or unidentified login is not used, not even to list its models.
    const usable = status === "signed_in" || status === "signed_out";
    const asked = askOptions && !record.disabled && usable
      ? await runtimeOptions(`${lookup.runtime_key}@${installation}`,
          `${copy.version ?? "unknown"}:${copy.runtime_version ?? ""}:${program}:${credentialScopeToken(home, lookup.state, loggedInNow, undefined)}`,
          loggedInNow, () => askOptions(lookup, installation))
      // How this program is signed in to is the copy's to say, so the original account can still be signed in again.
      : !usable && copy.options
        ? { config_options: [], auth_methods: copy.options.auth_methods, cli_login_available: copy.options.cli_login_available, session_available: false }
        : null;
    reported.push({
      id: installation,
      version: copy.version,
      runtime_version: copy.runtime_version,
      ...(copy.health_check_protocol !== undefined ? { health_check_protocol: copy.health_check_protocol } : {}),
      logged_in: loggedInNow,
      ...(copy.logout_available ? { logout_available: true as const } : {}),
      options: reportedOptions(login, asked),
      native_account: reportedAccount(record, status),
    });
  }
  return reported;
}

/** Undefined defers the probe while retaining the copy's last options. */
export type AskRuntimeOptions = (lookup: RuntimeLookup, installation: string) => Promise<RuntimeOptions | null | undefined>;
type EnsureRuntime = (lookup: RuntimeLookup) => Promise<boolean>;

export async function detectCapabilities(
  askOptions?: AskRuntimeOptions,
  /** What the server can dispatch to; nothing until `hello_ack` says. */
  lookups: readonly RuntimeLookup[] = [],
  ensureRuntime?: EnsureRuntime,
  log: (line: string) => void = () => {},
): Promise<DaemonCapabilities> {
  const runtimes: ProbedBinary[] = [];
  const installations: Record<string, RuntimeInstallation[]> = {};
  const versions: Partial<Record<ProbedBinary, string>> = {};
  const managed = await installedTools();

  for (const lookup of lookups) {
    const found: RuntimeInstallation[] = [];
    if (lookup.runtime) {
      const version = await probeVersion(lookup.runtime);
      // Report installed copies independently of an unavailable bridge.
      if (version !== null && (!ensureRuntime || await ensureRuntime(lookup))) {
        runtimes.push(lookup.runtime);
        versions[lookup.runtime] = version;
        const entry = lookup.argv?.[0] ? resolvePackagedAdapter(lookup.argv[0]) : null;
        const ownHome = homedir();
        const auth = await readCopyAuthSnapshot(lookup.runtime_key, ownHome, lookup.state, version);
        const ownScope = askOptions
          ? `${version}:${entry ?? "native"}:${auth.embedded ? "embedded" : credentialScopeToken(ownHome, lookup.state, auth.stateLoggedIn, auth.accounts)}`
          : "";
        const asked = askOptions
          ? await runtimeOptions(`${lookup.runtime_key}@${OWN_INSTALLATION}`, ownScope, auth.stateLoggedIn !== false, () => askOptions(lookup, OWN_INSTALLATION))
          : null;
        found.push({
          id: OWN_INSTALLATION,
          version,
          runtime_version: version,
          ...loginReportFromSnapshot(auth, lookup.state, asked),
          options: reportedOptions(lookup.login, asked),
        });
        found.push(...await accountInstallations(lookup, found[0]!, entry ?? "native", lookup.login, askOptions));
      }
    } else if (lookup.own_candidates?.length) {
      // A registry agent: no fixed binary name, so the candidates the
      // server derived from its distribution are looked for and the one that
      // answers ACP initialize is this machine's own copy. Its version is
      // what it said in the handshake; `--version` is not a flag ACP defines.
      const copy = await findOwnCopy(lookup.runtime_key, lookup.own_candidates, log);
      if (copy) {
        const ownHome = homedir();
        const auth = await readCopyAuthSnapshot(lookup.runtime_key, ownHome, lookup.state, copy.version);
        const ownScope = askOptions
          ? `${copy.version ?? "unknown"}:${copy.command}:${auth.embedded ? "embedded" : credentialScopeToken(ownHome, lookup.state, auth.stateLoggedIn, auth.accounts)}`
          : "";
        const asked = askOptions
          ? await runtimeOptions(`${lookup.runtime_key}@${OWN_INSTALLATION}`, ownScope, auth.stateLoggedIn !== false, () => askOptions(lookup, OWN_INSTALLATION))
          : null;
        const report = loginReportFromSnapshot(auth, lookup.state, asked);
        found.push({
          id: OWN_INSTALLATION,
          version: copy.version,
          runtime_version: copy.version,
          health_check_protocol: "acp",
          logged_in: report.logged_in,
          ...(report.accounts ? { accounts: report.accounts } : {}),
          ...(report.login_unshareable ? { login_unshareable: true as const } : {}),
          ...(antigravityLogoutAvailable(lookup.runtime_key, copy.version) ? { logout_available: true as const } : {}),
          options: reportedOptions(lookup.login, asked),
        });
        found.push(...await accountInstallations(lookup, found[0]!, copy.command, lookup.login, askOptions));
      }
    }
    if ((managed.get(lookup.runtime_key)?.length ?? 0) > 0 && ensureRuntime) await ensureRuntime(lookup);
    const rollbackTarget = isOwnCliUpdateRuntimeKey(lookup.runtime_key) ? null : rollbackTargetFor(lookup.runtime_key);
    for (const manifest of managed.get(lookup.runtime_key) ?? []) {
      const id = managedInstallationId(manifest.version);
      const auth = await readCopyAuthSnapshot(lookup.runtime_key, manifest.home, lookup.state, manifest.version);
      const manifestScope = askOptions
        ? `${manifest.version}:${manifest.runtime_version ?? ""}:${manifest.command}:${manifest.home}:${auth.embedded ? "embedded" : credentialScopeToken(manifest.home, lookup.state, auth.stateLoggedIn, auth.accounts)}`
        : "";
      const asked = askOptions
        ? await runtimeOptions(`${lookup.runtime_key}@${id}`, manifestScope, auth.stateLoggedIn !== false, () => askOptions(lookup, id))
        : null;
      found.push({
        id,
        version: manifest.version,
        runtime_version: manifest.runtime_version ?? null,
        health_check_protocol: manifest.health_check_protocol ?? null,
        ...loginReportFromSnapshot(auth, lookup.state, asked),
        ...(antigravityLogoutAvailable(lookup.runtime_key, manifest.version) ? { logout_available: true as const } : {}),
        options: reportedOptions(manifest.login, await withManagedCliLogin(manifest, asked)),
        // Only the current copy offers a rollback; the target itself is not one.
        rollback_version: isOwnCliUpdateRuntimeKey(lookup.runtime_key) ? manifest.previous_cli?.version ?? null : rollbackTarget && rollbackTarget.version !== manifest.version
          ? rollbackTarget.version
          : null,
      });
      found.push(...await accountInstallations(lookup, found.at(-1)!, manifest.command, manifest.login, askOptions));
    }
    if (found.length > 0) installations[lookup.runtime_key] = found;
  }
  for (const bin of ALWAYS_PROBED) {
    const version = await probeVersion(bin);
    if (version === null) continue;
    runtimes.push(bin);
    versions[bin] = version;
  }
  const workspaceCapability=executionWorkspaceCapability();
  return { runtimes, versions, installations, ...(workspaceCapability?{execution_workspaces:workspaceCapability,native_workspace_integration:true,native_workspace_rebase:true,controlled_workspace_rebase:true,workspace_merge_preview:true}:{}), workspace_read_only:{...await probeReadOnlyWorkspace(),observe:1} };
}
