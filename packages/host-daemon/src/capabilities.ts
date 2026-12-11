import { isOwnCliUpdateRuntimeKey } from "@rainver/protocol";
import {probeReadOnlyWorkspace} from './readOnlyWorkspace.js';
import { spawn } from "node:child_process";
import { resolvePackagedAdapter } from "./adapterInstallation.js";
import { helperProcessEnv } from "./providerBinding.js";
import { heldAccounts, installedTools, loggedIn, managedInstallationId, OWN_INSTALLATION, rollbackTargetFor, type ToolLoginSpec, type ToolManifest, type ToolStateBoundary } from "./tools.js";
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
  /** `own` or `managed:<version>`. */
  id: string;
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
  workspace_read_only?:{supported:boolean;mechanism:"bwrap-v1";reason:string|null};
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
const FAILED_OPTIONS_TTL_MS = 60 * 1000;
const optionsCache = new Map<string, { at: number; value: RuntimeOptions | null }>();
const optionsInFlight = new Map<string, Promise<RuntimeOptions | null>>();

/** Exported for tests: the next `detectCapabilities` re-asks every runtime. */
export function __clearRuntimeOptionsCache(): void {
  optionsCache.clear();
  optionsInFlight.clear();
  cliLoginSupport.clear();
}

/** A reconnect is a useful retry boundary, without throwing away valid catalogs. */
export function clearFailedRuntimeOptionsCache(): void {
  for (const [key, cached] of optionsCache) {
    if (cached.value === null) optionsCache.delete(key);
  }
}

/** Authentication changes this copy's session probe immediately. */
export function clearRuntimeOptionsCache(runtimeKey: string, installation: string): void {
  const copy = `${runtimeKey}@${installation}`;
  for (const key of new Set([...optionsCache.keys(), ...optionsInFlight.keys()])) {
    if (key !== copy && !key.startsWith(`${copy}:`)) continue;
    optionsCache.delete(key);
    optionsInFlight.delete(key);
  }
}

async function loginState(runtimeKey: string, home: string, state: ToolStateBoundary | null | undefined, options: RuntimeOptions | null): Promise<boolean | null> {
  if (state) return loggedIn(runtimeKey, home, state);
  return options?.auth_methods?.length ? options.session_available ?? null : null;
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
  ask: () => Promise<RuntimeOptions | null | undefined>,
): Promise<RuntimeOptions | null> {
  const cached = optionsCache.get(key);
  const ttl = cached?.value === null ? FAILED_OPTIONS_TTL_MS : OPTIONS_TTL_MS;
  if (cached && Date.now() - cached.at < ttl) return cached.value;
  const prior = optionsInFlight.get(key);
  if (prior) return prior;
  const pending = Promise.resolve().then(ask).then((value) => {
    if (optionsInFlight.get(key) !== pending) return optionsCache.get(key)?.value ?? null;
    if (value === undefined) return cached?.value ?? null;
    optionsCache.set(key, { at: Date.now(), value });
    return value;
  }).finally(() => {
    if (optionsInFlight.get(key) === pending) optionsInFlight.delete(key);
  });
  optionsInFlight.set(key, pending);
  return pending;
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
        const asked = askOptions ? await runtimeOptions(`${lookup.runtime_key}@${OWN_INSTALLATION}:${version}:${entry ?? "native"}`, () => askOptions(lookup, OWN_INSTALLATION)) : null;
        const ownAccounts = heldAccounts(homedir(), lookup.state);
        found.push({
          id: OWN_INSTALLATION,
          version,
          runtime_version: version,
          logged_in: await loginState(lookup.runtime_key, homedir(), lookup.state, asked),
          options: reportedOptions(lookup.login, asked),
          ...(ownAccounts ? { accounts: ownAccounts } : {}),
        });
      }
    } else if (lookup.own_candidates?.length) {
      // A registry agent: no fixed binary name, so the candidates the
      // server derived from its distribution are looked for and the one that
      // answers ACP initialize is this machine's own copy. Its version is
      // what it said in the handshake; `--version` is not a flag ACP defines.
      const copy = await findOwnCopy(lookup.runtime_key, lookup.own_candidates, log);
      if (copy) {
        const asked = askOptions ? await runtimeOptions(`${lookup.runtime_key}@${OWN_INSTALLATION}`, () => askOptions(lookup, OWN_INSTALLATION)) : null;
        found.push({
          id: OWN_INSTALLATION,
          version: copy.version,
          runtime_version: copy.version,
          health_check_protocol: "acp",
          logged_in: await loginState(lookup.runtime_key, homedir(), lookup.state, asked),
          options: reportedOptions(lookup.login, asked),
        });
      }
    }
    if ((managed.get(lookup.runtime_key)?.length ?? 0) > 0 && ensureRuntime) await ensureRuntime(lookup);
    const rollbackTarget = isOwnCliUpdateRuntimeKey(lookup.runtime_key) ? null : rollbackTargetFor(lookup.runtime_key);
    for (const manifest of managed.get(lookup.runtime_key) ?? []) {
      const id = managedInstallationId(manifest.version);
      const asked = askOptions ? await runtimeOptions(`${lookup.runtime_key}@${id}`, () => askOptions(lookup, id)) : null;
      const managedAccounts = heldAccounts(manifest.home, lookup.state);
      found.push({
        id,
        version: manifest.version,
        runtime_version: manifest.runtime_version ?? null,
        health_check_protocol: manifest.health_check_protocol ?? null,
        logged_in: await loginState(lookup.runtime_key, manifest.home, lookup.state, asked),
        options: reportedOptions(manifest.login, await withManagedCliLogin(manifest, asked)),
        ...(managedAccounts ? { accounts: managedAccounts } : {}),
        // Only the current copy offers a rollback; the target itself is not one.
        rollback_version: isOwnCliUpdateRuntimeKey(lookup.runtime_key) ? manifest.previous_cli?.version ?? null : rollbackTarget && rollbackTarget.version !== manifest.version
          ? rollbackTarget.version
          : null,
      });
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
  return { runtimes, versions, installations, ...(workspaceCapability?{execution_workspaces:workspaceCapability,native_workspace_integration:true,native_workspace_rebase:true}:{}), workspace_read_only:await probeReadOnlyWorkspace() };
}
