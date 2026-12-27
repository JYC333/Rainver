import { pathBoundMounts, preparePathBoundLogin, type PathBoundLogin } from "./pathBoundLogin.js";
import {publicWorkspaceError,publicWorkspaceLaunchError} from './workspaceScope.js';
import {ownedWorktree,refusedUse,type WorktreePlace} from './worktreePlace.js';
import {identifyWorkspaceAttachments,prepareWorkspaceAttachments,attachmentReports,attachmentGitBinds,readGrants,repositoryBinds,unlessRead,type AttachmentMount,type NamespaceBind,type PreparedAttachment} from './workspaceAttachments.js';
import { identifyDirectory, identifyLocation, lookAgain, registeredWorkspaces, LOCATION_CHANGED, type IdentifiedPlace, type PlaceMount } from "./locationPlace.js";
import { prepareExecutionWorkspace,prepareExecutionWorkspaceResolution } from "./executionWorkspace.js";
import { workspaceRunKey,workspaceWorktreeKey } from "./worktreeIdentity.js";
import { LAUNCH_PLANS, planLaunch, type LaunchPlan } from "./launchPlan.js";
import { isWorkspaceReview, REVIEW_UNAVAILABLE, verifyWorkspaceReviewBasis, workspaceReviewLeaseKey, workspaceReviewPaths, type WorkspaceReview } from "./workspaceReview.js";
import {sendReadOnlyIpcFilter} from './readOnlyIpc.js';
import {needsReadOnlyNamespace,probeReadOnlyWorkspace,readOnlyBinary,assertReadOnlyBinds,inside,sharedFile,readOnlyRootGuard,captureReadOnlyBasis} from './readOnlyWorkspace.js';
import { executableRoots, launchRoots, type ReadOnlyPlace } from './readOnlyExecutables.js';
import { REMOTE_CWD_PLACEHOLDER, baseInstallation, installationAccountId, isOwnInstallation, WORK_SKILL_PATH_PLACEHOLDER, type HostDaemonFrame, type HostEgressTransport, type HostLaunchFrame, type HostLaunchIsolation, type HostLaunchProviderBinding, type HostLaunchWorkSurface, type HostServerFrameOf } from "@rainver/protocol";
import { spawn, type ChildProcess } from "node:child_process";
import { endBeforeDaemon } from "./memoryLimit.js";
import { killProcessGroup, settleProcessGroup } from "./processGroup.js";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { configDir, requireConfig, workspacesRoot } from "./config.js";
import { buildStrictNamespaceCommand, onNamespaceReport, type StrictBind } from "./strictNamespace.js";
import { uploadRunDiff, uploadRunOutputs } from "./api.js";
import { deliverWithRetry, diffConfirmed, listOutputFiles, recoveryRoot as deliveryRecoveryRoot, recoveryVerdict, saveRecoveryReceipt, unconfirmedFiles } from "./deliveryRecovery.js";
import { captureGitHead, captureWorkspaceDiff, captureWorkspaceTree } from "./gitDiff.js";
import { admitRepositories, REPOSITORY_RECOVERY_REQUIRED } from "./branchAlignState.js";
import { acquireLocationLeases, cancelAllLeaseWaits, hasLeaseWaiters, releaseLocationLeases, type LeaseAttempt } from "./locationLease.js";
import { hasTaskWorktreeMaintenance, prepareTaskWorktree, taskLeaseKey, touchTaskRecord, type TaskWorktree } from "./taskWorktree.js";
import { mergeResolutionWorktree } from "./taskMerge.js";
import { fsyncDirectory, writeJsonDurable } from "./durableFile.js";
import { collectOutputFiles } from "./outputFiles.js";
import { clearStateRootEnv, clearVendorCredentialEnv, filterAmbientEnv, materializeProviderBinding, sweepOrphanedRunDirectories } from "./providerBinding.js";
import { applyRunOrdinaryToolsEnv, prepareRunOrdinaryTools, type RunOrdinaryTools } from "./ordinaryToolRunAccess.js";
import { accountIsolationProblem, accountLoginProblem, holdAccountForRun, nativeAccountLogin, requireNativeAccount } from "./nativeAccounts.js";
import { loginFilesOf } from "./antigravityLogin.js";
import { accountProcessEnv, managedNativeExecutable, managedToolTree, OWN_INSTALLATION, installationHome, loggedIn, readToolManifestSync } from "./tools.js";
import { ensureManagedWorkspace, holdProfileCaches, runtimeProfileContainerPath, type ManagedWorkspaceContainer } from "./managedWorkspaces.js";
import { isPackagedAdapter, resolvePackagedAdapter } from "./adapterInstallation.js";
import { prepareAntigravityProfile } from "./antigravity.js";
import { grantWorkspaceTrust, workspaceTrustArgs, type WorkspaceTrustSource } from "./workspaceTrust.js";
import { ownLaunchFor } from "./ownCopies.js";
import { probeVersion } from "./capabilities.js";
import { copyLoginEmbedded } from "./embeddedLogin.js";
import { egressProxyEnv, proxyBypassHosts, type EgressProfile, type EgressProxyHandle } from "./egressProxy.js";
import { startModelChannel, type ModelChannelHandle } from "./modelChannel.js";
import { ensureCodexStrictSandboxConfig } from "./codexStrictSandbox.js";
import { claudeLoginStorage, holdClaudeAccess, prepareClaudeLogin, type ClaudeLoginReporter } from "./claudeLogin.js";
import { startLocalToolBridge, type LocalToolBridge } from "@rainver/agent-cli/local-bridge";
import { runToolImageFiles } from "./runToolImages.js";
import type { RunToolChannel } from "./runToolChannel.js";

export interface LaunchWorkspace {
  kind: "location" | "managed";
  workspace_location_id?: string;
  /** Set only for a built-in-host Location; see the wire contract for why that is the one case. */
  workspace_relative_path?: string;
  /**
   * Run in the Task's own worktree (a write-capable execution Task Run;
   * `taskWorktree.ts`) — or, with `merge_id`, resolve that merge's conflict
   * in it as the merge left it (`taskMerge.ts`).
   */
  execution_workspace?: import("@rainver/protocol").ExecutionWorkspaceRef;
  worktree?: { task_id: string; merge_id?: string };
  agent_id?: string;
  container?: ManagedWorkspaceContainer;
}

function isWithinPath(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${sep}`);
}

/** Resolve a server-issued Location path without allowing lexical or symlink escapes. */
function resolveSharedLocationRoot(sharedRoot: string, relativePath: string): string {
  const lexicalSharedRoot = resolve(sharedRoot);
  const lexicalLocationRoot = resolve(lexicalSharedRoot, relativePath);
  if (!isWithinPath(lexicalSharedRoot, lexicalLocationRoot)) {
    throw new Error("conversation input Location escapes the shared workspace root");
  }
  const canonicalSharedRoot = realpathSync.native(lexicalSharedRoot);
  const canonicalLocationRoot = realpathSync.native(lexicalLocationRoot);
  if (!isWithinPath(canonicalSharedRoot, canonicalLocationRoot)) {
    throw new Error("conversation input Location escapes the shared workspace root");
  }
  return canonicalLocationRoot;
}

/**
 * A Location's directory on this machine.
 *
 * A registered path from this daemon's own config first: that is how a paired
 * host resolves every Location, and it is the only place such a path is ever
 * written down. Failing that, a path the control plane named relative to the
 * instance workspace root — which exists only on the built-in host, whose
 * Locations the control plane created there and which never runs
 * `workspace add`. Refused if it escapes that root; the daemon does not take a
 * path from a frame, it takes a name and resolves it.
 */
export function resolveLocationCwd(
  workspaces: Record<string, string>,
  locationId: string | undefined,
  relativePath: string | undefined,
  root: string | null,
): string | null {
  const registered = locationId ? workspaces[locationId] : undefined;
  if (registered) return registered;
  if (!relativePath || !root) return null;
  try {
    return resolveSharedLocationRoot(root, relativePath);
  } catch {
    return null;
  }
}

/**
 * Each input's path as the Run is to open it.
 *
 * It is always looked up, and held to its Location, by physical path on this
 * machine. That is also what the Run gets, unless its Location is one mounted
 * in a namespace (a `PlaceMount`): there the physical path need not exist, so
 * the Run gets the same file below the path the mount is at.
 */
export function resolveInputResourcePaths(
  resources: NonNullable<HostLaunchFrame["input_resources"]> | undefined,
  workspaces: Record<string, string | PlaceMount>,
  allowedLocationIds: ReadonlySet<string>,
  sharedWorkspaceRoot: string | null = null,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const resource of resources ?? []) {
    if (!allowedLocationIds.has(resource.workspace_location_id)) {
      throw new Error(`conversation input ${resource.input_id} names a Location outside this Run's access set`);
    }
    const workspace = workspaces[resource.workspace_location_id];
    const mount = typeof workspace === "object" ? workspace : null;
    const configuredRoot = typeof workspace === "object" ? workspace.directory : workspace;
    const root = configuredRoot ?? (
      sharedWorkspaceRoot && resource.workspace_relative_path
        ? resolveSharedLocationRoot(sharedWorkspaceRoot, resource.workspace_relative_path)
        : undefined
    );
    if (!root) throw new Error(`This daemon has no local path registered for input Location ${resource.workspace_location_id}.`);
    const canonicalRoot = configuredRoot ? realpathSync.native(root) : root;
    const asSeen = (path: string) => mount ? join(mount.path, relative(canonicalRoot, path)) : path;
    const target = resolve(canonicalRoot, resource.relative_path);
    if (!isWithinPath(canonicalRoot, target)) {
      throw new Error(`conversation input ${resource.input_id} escapes its registered Location`);
    }
    if (!existsSync(target)) {
      resolved[resource.input_id] = asSeen(target);
      continue;
    }
    const canonicalTarget = realpathSync.native(target);
    if (!isWithinPath(canonicalRoot, canonicalTarget)) {
      throw new Error(`conversation input ${resource.input_id} escapes its registered Location`);
    }
    resolved[resource.input_id] = asSeen(canonicalTarget);
  }
  return resolved;
}

/**
 * The wire's `launch` frame (`HostLaunchFrameSchema` in `@rainver/protocol`)
 * as this daemon executes it. Every field is the contract's own — nothing is
 * declared here that the server does not send — and the only difference is
 * the managed-workspace container, mapped to this daemon's `{ kind, id }`
 * form by `commands/run.ts`. See the contract for what each field means.
 */
export type LaunchFrame = Omit<HostLaunchFrame, "type" | "workspace"> & { workspace?: LaunchWorkspace };
export type WorkSurfaceFrame = HostLaunchWorkSurface;
export type ProviderBindingFrame = HostLaunchProviderBinding;
type StdinFrame = Pick<HostServerFrameOf<"stdin">, "run_id" | "value">;
type StdinCloseFrame = Pick<HostServerFrameOf<"stdin_close">, "run_id" | "launch_id">;
type TerminateFrame = Pick<HostServerFrameOf<"terminate">, "run_id"> & Partial<Pick<HostServerFrameOf<"terminate">, "launch_id">> & { force?: boolean };

interface ActiveRun {
  child: ChildProcess;
  toolBridgeDirectory?: string;
  cwd: string;
  /** The control plane's nonce for this dispatch, echoed on every frame this run sends. */
  launchId: string;
  /** What the control plane wrote where a value only this machine knows belongs. */
  placeholders: Record<string, string>;
  /** Server-authorized logical conversation resources resolved by this daemon. */
  inputResourcePaths: Record<string, string>;
  /** Which runtime this run is executing, so an upgrade of that copy can drain it. */
  runtimeKey: string | null;
  timedOut: boolean;
  /** Whether something asked this run to stop, as opposed to it stopping on its own. */
  terminationRequested: boolean;
  cursorEof?: { timer: ReturnType<typeof setTimeout>; signalled: boolean };
  verificationWorkspace?: { locationId: string; workspaceId: string };
}

/**
 * What a `complete` frame says went wrong, when anything did.
 *
 * A strict run reports on fd 3 the moment its namespace is built, so a run
 * that never reported is a namespace that never came up — and saying so is
 * the only way to tell that apart from a runtime that exited immediately,
 * which produces the same exit code. But a run killed before that chunk was
 * read never reported either, and blaming its namespace would be a plain
 * misattribution: a cancel and a timeout are both something that happened
 * *to* a working run.
 */
export function launchFailureMessage(input: {
  namespaceReady: boolean;
  timedOut: boolean;
  terminationRequested: boolean;
  exitCode: number;
  stderrTail: string;
}): string | null {
  if (!input.namespaceReady && !input.timedOut && !input.terminationRequested) {
    return `This run's isolation namespace failed to start.${input.stderrTail ? ` ${input.stderrTail}` : ""}`;
  }
  return input.exitCode !== 0 && !input.timedOut ? (input.stderrTail || null) : null;
}

/**
 * The daemon must not become a vendor
 * protocol translator. Argv and non-ACP values use raw placeholder
 * substitution; structured ACP JSON goes through `substituteAcpInput`,
 * which changes only the protocol's `cwd` fields and server-issued resource
 * links, never user text, filenames, or snapshot bodies.
 */
export { REMOTE_CWD_PLACEHOLDER };

/** Substitute placeholders in an argv value or a non-ACP payload. */
export function substituteCwd(value: string, cwd: string): string {
  return substitutePlaceholders(value, { [REMOTE_CWD_PLACEHOLDER]: cwd });
}

/** Every placeholder the control plane may have written, in argv, stdin, or a prompt. */
function substitutePlaceholders(value: string, placeholders: Record<string, string>): string {
  let result = value;
  for (const [placeholder, replacement] of Object.entries(placeholders)) {
    result = result.split(placeholder).join(replacement);
  }
  return result;
}

/**
 * Translate an ACP frame without touching user-owned text. The only runtime
 * placeholder inside an ACP JSON payload is `cwd`; resource links are replaced
 * by the logical input id. Snapshot bodies and filenames remain opaque text.
 */
export function substituteAcpInput(
  value: string,
  placeholders: Record<string, string>,
  paths: Record<string, string>,
  toolBridgeDirectory?: string,
): string {
  // Plain-text stdin uses the placeholder contract. Only parsed ACP JSON
  // is field-scoped, so user-owned text stays opaque.
  if (!value.trim().startsWith("{")) return substitutePlaceholders(value, placeholders);
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return substitutePlaceholders(value, placeholders); }
  let changed = false;
  const frame = parsed as { method?: string; params?: { additionalDirectories?: unknown } };
  const extraDirectories = [toolBridgeDirectory, placeholders["rainver:skill-root"]].filter((value): value is string => !!value);
  if (extraDirectories.length && ["session/new", "session/load", "session/resume"].includes(frame.method ?? "")
    && Array.isArray(frame.params?.additionalDirectories)) {
    frame.params.additionalDirectories = [...new Set([...frame.params.additionalDirectories, ...extraDirectories])];
    changed = true;
  }
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    const object = node as Record<string, unknown>;
    if (object.type === "resource_link" && typeof object.uri === "string") {
      const prefix = "rainver:conversation-input:";
      if (object.uri.startsWith(prefix)) {
        const path = paths[object.uri.slice(prefix.length)];
        if (path) {
          object.uri = pathToFileURL(path).href;
          changed = true;
        }
      } else if (object.uri.startsWith("rainver:skill-root/")) {
        const path = paths[object.uri];
        if (path) { object.uri = pathToFileURL(path).href; changed = true; }
      }
    }
    for (const [key, child] of Object.entries(object)) {
      if (key === "cwd" && typeof child === "string") {
        const translated = substitutePlaceholders(child, placeholders);
        if (translated !== child) {
          object[key] = translated;
          changed = true;
        }
      } else {
        visit(child);
      }
    }
  };
  visit(parsed);
  if (!changed) return value;
  const serialized = JSON.stringify(parsed);
  return value.endsWith("\n") ? `${serialized}\n` : serialized;
}

/**
 * The bundled ACP adapter commands are not
 * binaries a trusted host has on PATH — they are pinned dependencies of THIS
 * package (an ACP adapter is our client, not the vendor runtime). The daemon
 * resolves its own installed copy and spawns it through `node` rather than
 * relying on PATH lookup.
 */
/** Exported for direct testing; not part of this package's public API surface. */
export function resolveAcpEntrypoint(command: string): string | null {
  return resolvePackagedAdapter(command);
}

/** What actually gets spawned for an ACP argv: the vendor CLI as-is, or a bundled adapter through `node`. */
interface AcpLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * One place for the bundled-vs-vendor distinction, used both to run a job and
 * to ask a runtime for its options. Throws when the argv names a bundled
 * adapter this daemon does not have; a vendor CLI is spawned as named and
 * resolves via the child's own PATH, same as the capability probe's lookup.
 */
export function resolveAcpLaunch(
  rawCommand: string,
  args: string[],
  installation: string = OWN_INSTALLATION,
  /** Required for a managed copy: the tools directory is keyed by runtime key, not command name (`claude-agent-acp`). */
  runtimeKey: string = rawCommand,
): AcpLaunch {
  if (isOwnInstallation(installation) && installationAccountId(installation)) {
    // The machine's own program, signed in from the account's directory.
    const own = resolveAcpLaunch(rawCommand, args, OWN_INSTALLATION, runtimeKey);
    return { ...own, env: { ...own.env, ...accountProcessEnv(runtimeKey), HOME: installationHome(runtimeKey, installation) } };
  }
  if (installation !== OWN_INSTALLATION) {
    // A managed copy: launched from its manifest with its own HOME, never
    // looked up on PATH (`tools.ts`).
    const tool = readToolManifestSync(runtimeKey, installation);
    if (!tool) throw new Error(`This daemon does not have ${runtimeKey} ${installation} installed.`);
    if (runtimeKey === "codex_cli" || runtimeKey === "claude_code") {
      const bridge = resolveAcpEntrypoint(runtimeKey === "codex_cli" ? "codex-acp" : "claude-agent-acp");
      if (!bridge) throw new Error("Update this Host to install its ACP adapter pack");
      const nativeKey = runtimeKey === "codex_cli" ? "CODEX_PATH" : "CLAUDE_CODE_EXECUTABLE";
      const executable = managedNativeExecutable(tool);
      if (!executable) throw new Error("This managed CLI has no executable");
      return { command: process.execPath, args: [bridge, ...args], env: { ...tool.env, [nativeKey]: executable, HOME: tool.home } };
    }
    // The managed manifest names the Agent entrypoint. A builtin's
    // server-authored launch template can name the same prefix for the own
    // copy; keep it once, then append only the template's extra arguments.
    let shared = 0;
    for (let length = Math.min(tool.args.length, args.length); length > 0; length -= 1) {
      if (tool.args.slice(-length).every((value, index) => value === args[index])) {
        shared = length;
        break;
      }
    }
    return { command: tool.command, args: [...tool.args, ...args.slice(shared)], env: { ...tool.env, HOME: tool.home } };
  }
  // A registry agent's launch template names its runtime key, which is no
  // executable; its own copy is whatever the capability probe verified on
  // PATH, launched with the registry's arguments plus the template's.
  const own = ownLaunchFor(runtimeKey);
  if (own) return { command: own.command, args: [...own.args, ...args], env: {} };
  if (!isPackagedAdapter(rawCommand)) return { command: rawCommand, args, env: {} };
  const entrypoint = resolveAcpEntrypoint(rawCommand);
  if (!entrypoint) throw new Error(`This daemon does not have the ${rawCommand} adapter installed.`);
  const env: Record<string, string> = {};
  if (rawCommand === "codex-acp") {
    // NO_BROWSER: this daemon has no browser to open for ChatGPT login.
    // CODEX_PATH: drive the trusted host's own installed `codex` (found by
    // this same daemon's capability probe) rather than codex-acp's bundled
    // copy — hosts.md's rule is that a trusted host runs whatever it already
    // has, and running two divergent codex installs on one machine invites
    // confusing drift.
    env.CODEX_PATH = "codex";
    env.NO_BROWSER = "1";
  } else if (rawCommand === "claude-agent-acp") {
    // Bundle the ACP bridge, not a second vendor runtime. Capability probing
    // already finds the trusted host's own Claude installation on PATH.
    env.CLAUDE_CODE_EXECUTABLE = "claude";
  }
  return { command: process.execPath, args: [entrypoint, ...args], env };
}

/** Resolve the separate read-only binary tree needed by a managed strict launch. */
export function managedToolTreeForLaunch(runtimeKey: string | undefined, installation: string | undefined): string | null {
  if (!runtimeKey || !installation || isOwnInstallation(installation)) return null;
  return managedToolTree(runtimeKey, installation);
}

/**
 * Keyed by run_id, not by connection: a run outlives a WebSocket reconnect.
 * An interrupted connection while a run is active keeps the process alive.
 * Same reasoning as `sharedHostConnectionRegistry` on the server side — one
 * instance for the daemon process's lifetime.
 */
const activeRuns = new Map<string, ActiveRun>();

/** Work and output paths are recovered from the live launch, never the tool's arguments. */
export function activeDevelopmentWorkspace(runId: string, launchId: string) {
  const run = activeRuns.get(runId);
  if (!run?.verificationWorkspace || run.launchId !== launchId || run.terminationRequested || run.timedOut
    || run.child.exitCode !== null || run.child.signalCode !== null) return null;
  return { cwd: run.cwd, ...run.verificationWorkspace, outputs: runOutputsDir(runId) };
}
/**
 * Every running attempt, by launch id → run id and attempt: `activeRuns`
 * holds only a run's newest, and an earlier attempt that takes no lease (a
 * Task worktree, a read-only Run) can still be running beside it.
 */
const activeLaunches = new Map<string, { runId: string; active: ActiveRun }>();
/** A launch whose frame has arrived but whose child is not registered yet. */
interface LaunchAttempt extends Required<LeaseAttempt> {
  /**
   * Stops it: a `terminate`, or a revocation. Every wait for a lease it takes
   * part in, whenever that begins, is given `stopped` and ends with it. Looked
   * at once more right before it spawns, so a stop at any moment is not lost.
   */
  stop: () => void;
  /** It waits for the leases it is decided on, and has not chosen a copy of its runtime yet. */
  waiting: boolean;
}
/**
 * By launch id, because a retry reuses the run id and one attempt ending must
 * not make an earlier one look finished.
 */
const launchAttempts = new Map<string, LaunchAttempt>();

function isLaunching(runId: string): boolean {
  return [...launchAttempts.values()].some((attempt) => attempt.runId === runId);
}
/**
 * Runs whose child has exited but whose directory is still being read.
 *
 * The diff and output uploads happen after the child is gone and take as long
 * as the network does. A reconnect in that window must not let
 * `sweepStaleRunProfiles` — which removes the whole run directory — delete
 * the outputs out from under `collectOutputFiles`. The deliverables would be
 * lost, and every `artifact.submit` declaration would read "declared but
 * not delivered".
 */
const finishingRuns = new Map<string, string>();
/**
 * Attempts whose leftover processes could not be confirmed stopped
 * (`settleProcessGroup` failed), by launch id. Their run directory, Location
 * leases, tool lease and account use are kept for this daemon's lifetime:
 * nothing sweeps or removes the directory, and no update restart happens
 * behind them. Recovery is local — stop the processes, then restart the
 * daemon.
 */
const unsettledRuns = new Map<string, { runId: string; runtimeKey: string | null; pgid: number | null }>();

/** Whether an attempt of this Run is kept for recovery (`unsettledRuns`). */
function runKeptForRecovery(runId: string): boolean {
  return [...unsettledRuns.values()].some((kept) => kept.runId === runId);
}

/**
 * Revokes a Run's egress grant — unless an attempt of the same Run is kept for
 * recovery. Grants are keyed by Run id, so a later attempt finishing or failing
 * to prepare would otherwise cut off processes the kept attempt still has.
 */
function revokeRunEgress(runId: string): void {
  if (!runKeptForRecovery(runId)) egressProxy?.revoke(runId);
}
const revocation = new AbortController();
/**
 * Aborts when this paired Host is revoked, for the rest of the process. Neither
 * a lost connection nor a built-in Host's replaced token aborts it.
 */
export const registrationRevoked: AbortSignal = revocation.signal;
export const REGISTRATION_REVOKED_ERROR = "This host registration was revoked.";

/** A release updater may restart the daemon only after all Run work is settled. */
export function hasInFlightRuns(): boolean {
  return activeLaunches.size > 0 || launchAttempts.size > 0 || finishingRuns.size > 0 || unsettledRuns.size > 0 || hasLeaseWaiters() || hasTaskWorktreeMaintenance();
}

/**
 * Runtime keys whose managed copy is being replaced right now.
 *
 * Draining is only half of it: a drain that reports "quiet" and then spends a
 * minute downloading is a window in which a new dispatch starts against the
 * copy about to be deleted. So the replacement holds this for its whole
 * duration and every launch of that runtime is refused while it does — a
 * refusal the control plane can retry, rather than a binary pulled out from
 * under a running session.
 */
const replacingRuntimeKeys = new Set<string>();

/** Whether a launch of this runtime must be refused because its copy is being replaced. */
export function isRuntimeKeyBeingReplaced(runtimeKey: string | null | undefined): boolean {
  return typeof runtimeKey === "string" && replacingRuntimeKeys.has(runtimeKey);
}

/**
 * Work that runs a copy without being a Run: a verification recipe, a usage
 * probe, or an open login terminal.
 *
 * They are in neither run registry. Count them. A drain that only counted
 * Runs would report "quiet" and then delete the directory one of them is
 * executing from. The closed door only orders replacement before work, and
 * this is the other order. Counted per runtime key, because that is what a
 * replacement holds.
 */
const runtimeKeyHolders = new Map<string, number>();

/**
 * Marks one copy as in use until the returned function is called, so a
 * replacement waits for it. Used directly by work with no single call to wrap
 * — an open login terminal, which ends on its own child's exit.
 */
export function holdRuntimeKey(runtimeKey: string): () => void {
  runtimeKeyHolders.set(runtimeKey, (runtimeKeyHolders.get(runtimeKey) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (runtimeKeyHolders.get(runtimeKey) ?? 1) - 1;
    if (remaining > 0) runtimeKeyHolders.set(runtimeKey, remaining);
    else runtimeKeyHolders.delete(runtimeKey);
  };
}

/**
 * Marks one copy as in use for the duration of `work`, so a replacement waits
 * for it. Returns `work`'s result; the count is released even if it throws.
 */
export async function withRuntimeKeyHeld<T>(runtimeKey: string | null | undefined, work: () => Promise<T>): Promise<T> {
  if (typeof runtimeKey !== "string") return work();
  const release = holdRuntimeKey(runtimeKey);
  try {
    return await work();
  } finally {
    release();
  }
}

/**
 * Holds one runtime key closed, drains its Runs, and runs `replace` with nothing
 * able to start against it.
 *
 * Nothing is killed: a drain that does not converge abandons the replacement,
 * which loses an upgrade rather than someone's work. A launch that is not
 * `waiting` counts as busy across all runtimes — a dispatch whose child is not
 * registered yet is a Run about to use some copy, and which one is not known
 * until it is.
 * Work that is not a Run — verification recipes, usage probes, an open login
 * terminal — registers through `withRuntimeKeyHeld`, so it is drained for as
 * well as refused afterwards.
 */
export async function withRuntimeKeyDrained<T>(
  runtimeKey: string,
  timeoutMs: number,
  replace: () => Promise<T>,
): Promise<T> {
  if (replacingRuntimeKeys.has(runtimeKey)) {
    throw new Error(`Another change to ${runtimeKey} is already in progress on this host`);
  }
  replacingRuntimeKeys.add(runtimeKey);
  try {
    const deadline = Date.now() + timeoutMs;
    // Processes of a Run on this runtime that could not be confirmed stopped
    // may still be executing its copy: no replacement until the operator has
    // recovered them (a daemon restart clears the record). A kept attempt
    // whose runtime is not known blocks every replacement. Checked again after
    // every wait and immediately before `replace`: an attempt can become kept
    // while this drain waits, and stop counting as busy in the same step.
    const refuseIfKept = () => {
      if ([...unsettledRuns.values()].some((kept) => kept.runtimeKey === runtimeKey || kept.runtimeKey === null)) {
        throw new Error(`Processes of an earlier ${runtimeKey} Run could not be confirmed stopped; stop them and restart rainver-host before changing ${runtimeKey}`);
      }
    };
    refuseIfKept();
    const busy = () => [...launchAttempts.values()].some(({ waiting }) => !waiting)
      || (runtimeKeyHolders.get(runtimeKey) ?? 0) > 0
      || [...activeLaunches.values()].some(({ active }) => active.runtimeKey === runtimeKey);
    while (busy()) {
      if (Date.now() >= deadline) {
        throw new Error(`Runs are still using ${runtimeKey}; try again once they finish`);
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 500);
        timer.unref?.();
      });
      refuseIfKept();
    }
    refuseIfKept();
    return await replace();
  } finally {
    replacingRuntimeKeys.delete(runtimeKey);
  }
}

/** A revoked host must stop every trusted-host process, including its process group, immediately. */
export function stopAllRunsForRevocation(log: (line: string) => void = () => {}): void {
  // A host command listens for this and stops itself (`commandRun.ts`).
  revocation.abort();
  // A launch has no process yet, queued for its Location or still preparing
  // (capturing a large workspace): it ends its wait, or never spawns.
  for (const attempt of launchAttempts.values()) attempt.stop();
  // Whatever else waits for a lease: a command, a registration.
  cancelAllLeaseWaits();
  for (const { runId, active } of activeLaunches.values()) {
    log(`run ${runId}: terminating because this host was revoked`);
    // Like every other deliberate stop. Do not omit this: a strict run killed
    // here before its namespace reported would be blamed on the namespace.
    // A strict daemon re-adopts its credential and is not revoked. Set this
    // before a revoke path can reach a strict run.
    active.terminationRequested = true;
    terminateWithEscalation(active.child, true, log);
  }
}

/**
 * Removes run directories left behind by a daemon that was killed mid-run.
 * Each holds that run's outputs and work surface, including its tool token.
 * Nothing else removes one, because the same run id never comes back.
 */
export async function sweepStaleRunProfiles(): Promise<number> {
  // `launchAttempts` as well as `activeRuns`: a reconnect can land between a
  // launch frame arriving and its child being registered. Do not delete that
  // run's directory mid-launch.
  return sweepOrphanedRunDirectories(
    join(configDir(), "runs"),
    new Set([...[...activeLaunches.values()].map(({ runId }) => runId), ...[...launchAttempts.values()].map(({ runId }) => runId), ...finishingRuns.values(),
      ...[...unsettledRuns.values()].map(({ runId }) => runId)]),
  );
}

function runOutputsDir(runId: string): string {
  return join(runDir(runId), "outputs");
}

/**
 * This run's own directory. Already swept for orphans by
 * `sweepOrphanedRunDirectories`, so anything materialized here is removed with
 * the run — including a work surface carrying its tool token.
 */
function runDir(runId: string): string {
  // A run id is one path segment. Do not join a value that escapes the run
  // directory: `join` turns `../..` into a parent directory that `resolve()`
  // then treats as normal, and in strict mode that directory becomes a
  // read-write bind carrying this daemon's own registration.
  if (!RUN_ID_SEGMENT.test(runId)) throw new Error(`run id is not a usable directory name: ${runId}`);
  return join(configDir(), "runs", runId);
}

/** Run and scope ids are one path segment of this shape. */
const RUN_ID_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;

/** Exported for the containment test; not part of this package's public API. */
export const runDirForTests = runDir;

/**
 * Writes the run's work surface and returns the environment it contributes.
 *
 * `RAINVER_CLI` is resolved here, not sent by the control plane: it is a path
 * on this machine, and the command ships with this daemon so the two versions
 * cannot disagree. It is passed by absolute path rather than installed onto
 * `PATH` — the daemon puts nothing into the machine's global tool space
 * (ADR 0016 §7).
 */
async function materializeWorkSurface(
  surface: WorkSurfaceFrame,
  runId: string,
): Promise<Record<string, string>> {
  const root = runDir(runId);
  for (const file of surface.files) {
    const target = resolveInsideDir(root, file.relative_path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const bytes = Buffer.from(file.contents, file.encoding === "base64" ? "base64" : "utf8");
    if (file.encoding === "base64" && bytes.toString("base64") !== file.contents) throw new Error("Invalid Skill file encoding");
    if (file.content_hash && createHash("sha256").update(bytes).digest("hex") !== file.content_hash) throw new Error("Skill file hash mismatch");
    await writeFile(target, bytes, { mode: 0o600 });
  }
  const env: Record<string, string> = {};
  for (const [key, relativePath] of Object.entries(surface.dir_env)) {
    env[key] = relativePath === "." ? root : resolveInsideDir(root, relativePath);
  }
  env.RAINVER_CLI = await writeCliLauncher(root);
  return env;
}

/**
 * A launcher for the `rainver` command, written into this run's directory.
 *
 * The command itself is a `.js` file inside this package, and `tsc` emits it
 * without an executable bit — so pointing `RAINVER_CLI` straight at it makes
 * `$RAINVER_CLI list` fail with `EACCES` on any host running the daemon from a
 * checkout, and fail on Windows regardless. A generated launcher settles both:
 * it runs under the same Node that runs this daemon, needs nothing on `PATH`
 * (ADR 0016 §7), and is removed with the run.
 */
async function writeCliLauncher(root: string): Promise<string> {
  const cli = rainverCliPath();
  const windows = process.platform === "win32";
  // Inside `rainver/`, beside the Skill: the run directory also holds
  // `outputs/`, and a launcher named for the directory it sits next to would
  // collide with it.
  const target = join(root, "rainver", windows ? "rainver.cmd" : "rainver");
  const contents = windows
    ? `@echo off\r\n"${process.execPath}" "${cli}" %*\r\n`
    : `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(cli)} "$@"\n`;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, contents, { encoding: "utf8", mode: 0o700 });
  return target;
}

/** Single-quoted for `sh`, so a path containing spaces survives. */
function shellQuote(value: string): string {
  return `'${value.split("'").join(`'\\''`)}'`;
}

/** Refuses a control-plane path that would write outside the run directory. */
function resolveInsideDir(root: string, relativePath: string): string {
  const target = resolve(root, relativePath);
  const prefix = resolve(root) + sep;
  if (target !== resolve(root) && !target.startsWith(prefix)) {
    throw new Error(`work surface path escapes the run directory: ${relativePath}`);
  }
  return target;
}

/**
 * The `rainver` command, from the package that owns it.
 *
 * `@rainver/agent-cli` is a workspace package with no runtime dependencies,
 * consumed by whoever has to put the command in front of a runtime — this
 * daemon for a paired machine, the server for a sandboxed run. One copy, so
 * the two paths cannot hand an agent different commands.
 *
 * The built entry is preferred; the source is the fallback for running this
 * daemon from a checkout under a TypeScript loader, where nothing is built.
 */
function rainverCliPath(): string {
  // `createRequire`, not `import.meta.resolve`: the ESM resolver maps the
  // export without checking the file is there, so a checkout with nothing
  // built would get a `dist/` path that does not exist — and Vitest's module
  // runner does not implement it at all. `require.resolve` honours the same
  // `exports` map and fails when the target is missing, which is what makes
  // the fallback correct. Same choice, same reason, as the ACP entrypoint
  // resolution above.
  const require = createRequire(import.meta.url);
  try {
    return require.resolve("@rainver/agent-cli");
  } catch {
    return require.resolve("@rainver/agent-cli/source");
  }
}

/**
 * Where a run's runtime keeps its profile: its login, the conversation state
 * it will resume next turn, and whatever the vendor CLI remembers on its own.
 *
 * The key is
 * `agents/<agent_id>/<container_kind>/<container_id>/<runtime_key>/<provider|ambient>`,
 * and the directory follows it with a `profiles/` level inserted so it sits
 * beside — not inside — the Agent's managed workspaces. It is not under
 * `runs/`: a profile deleted when its run exits takes with it the session the
 * next turn is about to resume.
 *
 * Every segment is validated before a path is built from it. The daemon runs
 * unsandboxed on a machine the user owns, so the control plane is not trusted
 * to have sent a key that stays inside the config directory.
 */
function providerProfileDir(profileKey: string, runId: string): string {
  const segments = profileKey.split("/");
  const [agents, agentId, containerKind, containerId, runtimeKey, providerId] = segments;
  if (segments.length !== 6 || agents !== "agents") {
    throw new Error(`runtime profile key has an unusable shape: ${profileKey}`);
  }
  if (containerKind !== "direct" && containerKind !== "conversation" && containerKind !== "location" && containerKind !== "agent" && containerKind !== "workspace" && containerKind !== "run") {
    throw new Error(`runtime profile key has an unusable container kind: ${profileKey}`);
  }
  for (const segment of [agentId, containerId, runtimeKey, providerId]) {
    if (!segment || !/^[A-Za-z0-9._-]+$/.test(segment) || segment.startsWith(".")) {
      throw new Error(`runtime profile key has an unusable segment: ${profileKey}`);
    }
  }
  // A one-time Run's own profile (a private Gmail check, ADR 0033 §6): only
  // this Run's, kept inside its run directory, so the vendor session and
  // anything the CLI remembers are deleted with the Run directory and no later
  // Run can resume or read them.
  if (containerKind === "run") {
    if (containerId !== runId) throw new Error(`runtime profile key names another Run: ${profileKey}`);
    return join(runDir(runId), "profile", runtimeKey!, providerId!);
  }
  // Derived from the container path rather than rebuilt. Archive, restore and
  // reset all move the container level. Do not construct the same five
  // segments a second time: a drift leaves launches working while every
  // archive moves nothing.
  return join(
    runtimeProfileContainerPath(agentId!, containerKind, containerId!),
    runtimeKey!,
    providerId!,
  );
}

/**
 * The HOME whose login state this installation uses.
 *
 * One login per host × installation. Link the credential. Do not log in per
 * profile: an Agent × container profile
 * per Room would otherwise multiply logins by Agents × Rooms. `own` is the
 * machine's own home directory — the CLI the user already logged into — and a
 * managed runtime has a stable private HOME so its login never mixes with the
 * machine's. An added account is a login of its own, with its own home; when
 * this Host does not have it, the launch fails here.
 */
function loginHomeFor(runtimeKey: string, installation: string): string | null {
  if (isOwnInstallation(installation) || installationAccountId(installation)) return installationHome(runtimeKey, installation);
  return readToolManifestSync(runtimeKey, installation)?.home ?? null;
}

/**
 * What a strict namespace applies when the dispatch stated no policy.
 *
 * Fail-closed on both axes: a read-only workspace and no network at all. A
 * request that names no channel gets no network. The daemon has no typed
 * channels to cross-check against, so an unpolicied Run gets nothing. A Run
 * that needs either says so. A control plane that forgets to say anything
 * must fail visibly rather than quietly hand a shared host the container's
 * network.
 */
const DEFAULT_STRICT_ISOLATION = { sandbox_mode: "read_only", egress_profile: "none" } as const;

/**
 * The host's egress proxy, once per daemon.
 *
 * Held here rather than passed down every call: it is a listening socket the
 * whole daemon shares, and a Run's launch needs only the environment that
 * points at it. Absent on a paired host — a trusted machine's Runs use the
 * machine's own network, which is the trust its owner already extends (ADR
 * 0016 §2).
 */
let egressProxy: EgressProxyHandle | null = null;
/** This daemon's own control plane, which no Run should ever reach through the proxy. */
let controlPlaneUrl: string | null = null;

export function setEgressProxy(handle: EgressProxyHandle | null, serverUrl: string | null = null): void {
  egressProxy = handle;
  controlPlaneUrl = serverUrl;
}

/** What a Run reached, and what it was refused; empty when this host runs no proxy. */
function runEgressLog(runId: string) {
  return egressProxy?.log(runId) ?? [];
}

/**
 * Registers this Run's egress policy and returns the environment that points
 * it at the proxy.
 *
 * `none` gets nothing: its namespace is unshared, so there is no proxy to
 * reach and no policy to register. A host with no proxy — every paired
 * machine — also gets nothing, and the Run uses the machine's own network.
 */
function grantRunEgress(
  runId: string,
  profile: EgressProfile,
  transport: HostEgressTransport,
  /**
   * Everything the control plane is handing this Run that could name one of
   * its own addresses: the environment, and the config files a provider
   * binding writes — which is where two of the three CLI adapters receive
   * their lease URL.
   */
  sources: readonly string[],
): Record<string, string> {
  if (!egressProxy || profile === "none") return {};
  const grant = egressProxy.grant(runId, profile, transport);
  const bypass = proxyBypassHosts([...sources, ...(controlPlaneUrl ? [controlPlaneUrl] : [])]);
  return egressProxyEnv(egressProxy.address, grant.token, bypass);
}

/**
 * The directory tree this daemon and everything it launches live in.
 *
 * A strict namespace starts from an empty root, so the ACP adapter this daemon
 * spawns through `node` — and the `rainver` command it points a Run at — have
 * to be bound in explicitly. Resolving the *install* root rather than this
 * package's own directory is what makes it work under pnpm: the adapter and
 * `@rainver/agent-cli` are siblings under the same `node_modules`, not files
 * inside this package.
 */
export function daemonRuntimeRoot(moduleUrl: string = import.meta.url, protectedEnvironment: NodeJS.ProcessEnv | null = process.env): string {
  // Personal read roots share the same lexical/physical HOME bound as binaries.
  // Strict callers explicitly pass null to retain their existing /app layout.
  const safe = protectedEnvironment ? readOnlyRootGuard(protectedEnvironment) : () => true;
  const dir = dirname(fileURLToPath(moduleUrl));
  const segments = dir.split(sep);
  // `.../<install root>/node_modules/@rainver/host-daemon/dist` → the install
  // root. The *first* `node_modules`, because a nested one is inside it.
  const index = segments.indexOf("node_modules");
  if (index > 0) {
    const install = segments.slice(0, index).join(sep) || sep;
    if (safe(install)) return install;
  }
  // Otherwise this daemon runs from a directory layout — the container puts it
  // at `/app/packages/host-daemon/dist` with dependency trees at both
  // `/app/packages/host-daemon/node_modules` and `/app/node_modules`. The
  // highest ancestor that has one is the root that contains them all; stopping
  // at the package's own parent would leave the ACP adapter and the `rainver`
  // command outside the namespace.
  let root = safe(resolve(dir, "..")) ? resolve(dir, "..") : dir;
  if (!safe(root)) throw new Error('Runtime installation would expose a login HOME; use a dedicated installation directory');
  for (let candidate = root; candidate !== dirname(candidate); candidate = dirname(candidate)) {
    if (!safe(candidate)) break;
    if (existsSync(join(candidate, "node_modules"))) root = candidate;
  }
  return root;
}

/**
 * Everything besides the workspace and HOME that a strict Run must be able to
 * see. Anything absent from this list is absent from the namespace.
 */
export function strictBindsForRun(input: {
  runDir: string;
  profileDir: string | null;
  loginHome: string | null;
  toolTree: string | null;
  runtimeRoot: string;
  /** Authorized Workspace Locations that must be visible inside the namespace. */
  workspaceBinds?: ReadonlyArray<StrictBind>;
}): StrictBind[] {
  const binds: StrictBind[] = [
    // Its outputs, its work surface, and the `rainver` launcher written there.
    { path: input.runDir, access: "read_write" },
    // The adapter this daemon spawns and the CLI it hands the Run.
    { path: input.runtimeRoot, access: "read_only" },
  ];
  // The Agent's own sessions and vendor memory (B68) — read-write, because
  // that is where this runtime keeps the conversation the next turn resumes.
  if (input.profileDir) binds.push({ path: input.profileDir, access: "read_write" });
  // The profile references the login home's native credential store or links
  // its credential file. Either reference must resolve inside the namespace.
  //
  // Read-only, and it stays read-only even though a runtime may want to
  // refresh its own token through that link: on a shared host this is the
  // instance's single subscription login, and a Run that could rewrite it
  // could point every other member's Runs at an account of its own choosing.
  // Claude mounts its access-only directory instead of this login home.
  if (input.loginHome) binds.push({ path: input.loginHome, access: "read_only" });
  // A managed copy's versioned executable tree is separate from its stable
  // login HOME, which is bound above on its own.
  if (input.toolTree) binds.push({ path: input.toolTree, access: "read_only" });
  // Conversation attachments are resolved and authorized before this point.
  // Keep their physical roots as explicit binds rather than exposing the
  // shared workspace parent, which would make sibling Locations visible.
  if (input.workspaceBinds) binds.push(...input.workspaceBinds);
  return binds;
}

/**
 * Everything a strict launch decides, as one value.
 *
 * Extracted rather than written inline in `launchRun` because this is where a
 * shared host's isolation is actually determined — which environment the agent
 * process receives, which HOME it writes into, and what is bound — and none of
 * that is reachable by a test that has to spawn `bwrap` to observe it.
 */
interface StrictLaunch {
  command: string;
  args: string[];
  home: string;
  env: Record<string, string>;
}

export function planStrictLaunch(input: {
  runId: string;
  runDir: string;
  command: string;
  args: string[];
  cwd: string;
  /** What the daemon itself built for this Run: its output dir, binding, work surface. */
  derivedEnv: Record<string, string>;
  /** This container's own environment; never passed through as-is. */
  ambient: NodeJS.ProcessEnv;
  isolation: HostLaunchIsolation | undefined;
  /** Where this Run's egress is pointed, when its profile has any. */
  egress: Record<string, string>;
  profileDir: string | null;
  loginHome: string | null;
  toolTree: string | null;
  runtimeRoot: string;
  /** Authorized Workspace Locations materialized by launchRun on this host; `source` as in `StrictBind`. */
  workspaceBinds?: readonly NamespaceBind[];
  /** Executables, the way to them, and CA files. */
  readOnlyExecutables?: ReadOnlyPlace[];
  personalAmbient?: Record<string,string>;
  loginFiles?:string[];
  pathBoundLogin?: PathBoundLogin;
  /** Ordinary tools and the instructing person's account directories (`ordinaryToolRunAccess.ts`). */
  ordinaryToolBinds?: StrictBind[];
  /** An egress-`none` Run's model channel relay (`modelChannel.ts`), already listening. */
  modelChannel?: Pick<ModelChannelHandle, "directory" | "socketPath" | "loopbackPort">;
  /** The Node binary the in-namespace forwarder runs on; this daemon's own by default. */
  nodeBinary?: string;
}): StrictLaunch {
  const places = input.readOnlyExecutables ?? [];
  const executables = places.filter(({ link, empty, needed }) => link === undefined && !empty && !needed).map(({ path }) => path);
  // **The container contributes nothing.** A trusted host keeps the machine's
  // environment because it is the owner's machine; a strict host is not
  // anyone's machine, and its environment is the instance's. This filter is
  // not what stops a control-plane token reaching a Run. It stops the next
  // variable to land in the container's environment from doing so: this
  // namespace shares the instance's network, every Space's Runs pass through
  // it, and none of them has any claim on what the instance configured itself
  // with. The allowlist is the one the bound-run path already applies for
  // B67. Do not pass the container environment through.
  if (input.personalAmbient) {
    const safe = readOnlyRootGuard(input.personalAmbient);
    for (const root of [input.runtimeRoot, ...executables, ...(input.toolTree ? [input.toolTree] : [])]) {
      if (!safe(root)) throw new Error('Read-only runtime/CA binding would expose a login HOME; configure a dedicated path');
    }
  }
  const home = join(input.runDir, "home");
  const env: Record<string, string> = {
    ...filterAmbientEnv(input.ambient),
    // Before `derivedEnv`, so a provider binding's own proxy variables — which
    // point at the provider proxy for one upstream — win over the general
    // egress proxy rather than being overwritten by it.
    ...input.egress,
    ...(input.personalAmbient??{}),
    ...input.derivedEnv,
    // Last, and per Run. A managed copy's launch env points HOME at that
    // copy's shared login home, and an unbound run would otherwise inherit
    // the container's — one directory that every Run of every Space writes
    // its vendor history and scratch files into, read-write. The runtime
    // reaches its own state through the profile's state-root variables, which
    // is what B68 keys by Agent × container.
    HOME: home,
  };
  const isolation = input.isolation ?? DEFAULT_STRICT_ISOLATION;
  const workspaceBinds = (input.workspaceBinds ?? []).map(({ path, source, access_mode }) => ({
    path,
    ...(source === undefined ? {} : { source }),
    // The Run's isolation policy is the upper bound. An attachment grant can
    // never turn a read-only namespace into a writable one.
    access: isolation.sandbox_mode === "read_write" && access_mode === "write"
      ? "read_write" as const
      : "read_only" as const,
  }));
  const namespace = buildStrictNamespaceCommand({
    pathBoundLogin: input.pathBoundLogin,
    command: input.command,
    args: input.args,
    cwd: input.cwd,
    home,
    binds: [...[...executables,...(input.loginFiles??[])].map(path=>({path,access:"read_only" as const})),...(input.ordinaryToolBinds ?? []),...strictBindsForRun({
      runDir: input.runDir,
      profileDir: input.pathBoundLogin ? null : input.profileDir,
      loginHome: input.loginFiles || input.pathBoundLogin ? null : input.loginHome,
      toolTree: input.toolTree,
      runtimeRoot: input.runtimeRoot,
      workspaceBinds,
    })],
    links: places.flatMap(({ path, link }) => link === undefined ? [] : [{ path, target: link }]),
    directories: places.filter(({ empty }) => empty).map(({ path }) => path),
    needed: places.flatMap(({ needed }) => needed ?? []),
    isolation,
    env,
    ...(input.modelChannel ? { modelChannel: {
      node: input.nodeBinary ?? process.execPath,
      directory: input.modelChannel.directory,
      socketPath: input.modelChannel.socketPath,
      port: input.modelChannel.loopbackPort,
    } } : {}),
  });
  return { command:namespace.command, args:namespace.args, home, env:namespace.env };
}

/**
 * Spawns the rendered command, streams stdout back as `output` frames, and
 * on exit uploads the workspace diff and output-directory contents before
 * sending `complete`. `send` is the frame sink for whichever connection is
 * live when a frame needs to go out — if the socket has since closed,
 * run.ts's wrapper drops the frame rather than throwing; the process is
 * still tracked and its artifacts still uploaded over plain HTTP.
 */
export async function handleLaunch(
  frame: LaunchFrame,
  send: (frame: HostDaemonFrame) => void,
  log: (line: string) => void,
  runTools?: RunToolChannel,
): Promise<void> {
  if (registrationRevoked.aborted) {
    send({ type: "complete", run_id: frame.run_id, launch_id: frame.launch_id, exit_code: 1, timed_out: false, error: REGISTRATION_REVOKED_ERROR });
    return;
  }
  // Replayed frames are idempotent. A different physical execution of the
  // same logical Run must not queue behind itself or replace its process map.
  if (activeLaunches.get(frame.launch_id)?.runId === frame.run_id
    || launchAttempts.get(frame.launch_id)?.runId === frame.run_id
    || finishingRuns.get(frame.launch_id) === frame.run_id) return;
  if ([...activeLaunches.values()].some(entry => entry.runId === frame.run_id)
    || isLaunching(frame.run_id) || [...finishingRuns.values()].includes(frame.run_id)) {
    send({ type: 'complete', run_id: frame.run_id, launch_id: frame.launch_id, exit_code: 1, timed_out: false,
      error: 'run_previous_launch_active: the previous execution of this Run has not exited; no second execution was started.' });
    return;
  }
  // Refused rather than raced. Do not start against a directory that is about
  // to be renamed away (ADR 0016 §9).
  if (isRuntimeKeyBeingReplaced(frame.runtime_key)) {
    send({
      type: "complete",
      run_id: frame.run_id,
      launch_id: frame.launch_id,
      exit_code: 1,
      timed_out: false,
      error: `${frame.runtime_key} is being upgraded on this host; retry in a moment.`,
    });
    return;
  }
  const stopping = new AbortController();
  const attempt: LaunchAttempt = { runId: frame.run_id, launchId: frame.launch_id, stopped: stopping.signal, stop: () => stopping.abort(), waiting: false };
  launchAttempts.set(frame.launch_id, attempt);
  const hold: LaunchHold = { leases: [], attachedWorktrees: [], worktree: null, resolution: null, spawned: false, toolBridge: null, ordinaryTools: null };
  const complete = completionOf(frame, hold, send);
  try {
    await launchRun(frame, attempt, send, complete, log, hold, runTools);
  } catch(error){
    log(`Launch preparation failed: ${String(error)}`);
    if(hold.spawned)handleTerminate({run_id:frame.run_id,launch_id:frame.launch_id,force:true},log);
    else complete({error:frame.isolation?.sandbox_mode==='read_only'?'Read-only launch preparation failed; inspect local Host log.':'Host launch preparation failed; inspect local Host log.'});
  } finally {
    launchAttempts.delete(frame.launch_id);
    // A launch that never spawned gives back what it took on the way; one
    // that did leaves that to its child's close handler. A Task worktree
    // stays either way: it is the Task's, and settle removes it.
    if (!hold.spawned) {
      try {
        await hold.claudeAccess?.release().catch(() => log("Claude sandbox access cleanup failed"));
        await hold.modelChannel?.close();
        await hold.toolBridge?.close();
      }
      finally {
        releaseHeldLeases(frame, hold);
        hold.ordinaryTools?.release();
      }
    }
  }
}

/**
 * What a launch holds between deciding where to run and its diff being
 * captured: the execution leases of the Locations it may write (or of its
 * Task worktree), and that worktree. The leases are released exactly once, by
 * whichever of `handleLaunch` (no child) and the child's close handler owns
 * the Run at that point.
 */
interface LaunchHold {
  claudeAccess?: Awaited<ReturnType<typeof holdClaudeAccess>>;
  releaseProfile?: () => void;
  /** The added account this Run signs in with; it cannot be removed or signed out meanwhile. */
  releaseAccount?: () => void;
  leases: string[];
  /** Of its isolated attachments, each from when it is prepared, whatever becomes of the launch after that. */
  attachedWorktrees: PreparedAttachment[];
  worktree: (TaskWorktree & {targetRef?:string|null;baselineKind?:string;snapshotHead?:string|null;baselineTree?:string|null;launchSequence?:number;firstLaunch?:import('@rainver/protocol').HostWorkspaceLaunchReport['first_launch']}) | null;
  /** A merge's conflict resolution: the Task worktree as the merge left it, neither prepared nor settled. */
  resolution: { root: string; gitCommonDir: string } | null;
  spawned: boolean;
  toolBridge: LocalToolBridge | null;
  /** An egress-`none` Run's model channel relay; closed with the tool bridge. */
  modelChannel?: ModelChannelHandle | null;
  /** Ordinary tool lease and account use, held until the Run's process exits. */
  ordinaryTools: RunOrdinaryTools | null;
}

type CompleteFrame = Extract<HostDaemonFrame, { type: "complete" }>;
/** Sends how a launch ended. What is not given is as for one that did not start. */
type CompleteLaunch = (outcome: Partial<Omit<CompleteFrame, "type" | "run_id" | "launch_id" | "execution_workspace_reports">> & Pick<CompleteFrame, "error">) => void;
/**
 * The one way a launch answers `complete`, from when it has a `hold` to its
 * child's exit. The attachments prepared by then are bound to the Run however
 * it ends, so their receipts are added here and not by who says how it did.
 */
function completionOf(frame: Pick<LaunchFrame, "run_id" | "launch_id">, hold: LaunchHold, send: (frame: HostDaemonFrame) => void): CompleteLaunch {
  return (outcome) => send({
    type: "complete",
    run_id: frame.run_id,
    launch_id: frame.launch_id,
    exit_code: 1,
    timed_out: false,
    ...(hold.attachedWorktrees.length > 0 ? { execution_workspace_reports: attachmentReports(hold.attachedWorktrees) } : {}),
    ...outcome,
  });
}
const STOPPED_BEFORE_START = "This run was stopped before it started.";
/** The worktree a Run works in is not its repository's own by a Git entry there. */
const ENTRY_UNVERIFIED = "execution_workspace_git_entry_unverified";

/**
 * Holds the selected account for this launch, or says why it cannot run.
 *
 * Every refusal ends the launch: another login of the same CLI may be right
 * there, but whose subscription and history a Run uses is its owner's choice.
 */
async function admitAccountLaunch(
  frame: LaunchFrame,
  installation: string,
  hold: LaunchHold,
): Promise<{ error: string; startup_failure?: "login_required" } | null> {
  const runtimeKey = frame.runtime_key ?? "";
  const binding = frame.provider_binding;
  try {
    const { record, home } = requireNativeAccount(runtimeKey, installation);
    if (record.disabled) return { error: `The selected account "${record.label}" is disabled on this Host.` };
    const shared = accountIsolationProblem(runtimeKey);
    if (shared) return { error: shared };
    // The profile holds this account's sessions. A control plane that names another one must not mix them.
    if (binding?.credential_source !== "host_login" || !binding.login_link || !binding.profile_key.endsWith(`/ambient.${record.id}`)) {
      return { error: "This launch does not name the selected account's own profile." };
    }
    hold.releaseAccount = holdAccountForRun(runtimeKey, installation);
    const login = await nativeAccountLogin(runtimeKey, installation, await loggedIn(runtimeKey, home, binding.login_link), true);
    return login === "signed_in" ? null
      : { startup_failure: "login_required", error: accountLoginProblem(login, `the account "${record.label}"`) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function releaseHeldLeases(frame: Pick<LaunchFrame, "launch_id">, hold: LaunchHold): void {
  hold.releaseProfile?.();
  hold.releaseAccount?.();
  const leases = hold.leases;
  hold.leases = [];
  releaseLocationLeases(leases, frame.launch_id);
}

/**
 * Whether a Run may write its workspace, which is what its Location's lease
 * serializes. An enforced namespace can make a workspace read-only
 * (`--ro-bind`): there the dispatch's `sandbox_mode` decides, and a dispatch
 * that says nothing is read-only (`DEFAULT_STRICT_ISOLATION`). A paired host
 * uses shared leases only after its read-only capability check succeeds and
 * the actual launch is committed to the same namespace protection. Native
 * writes retain exclusive leases. The boolean means namespace enforcement.
 */
export function launchMayWrite(isolation: HostLaunchIsolation | undefined, strict: boolean): boolean {
  if (!strict) return true;
  return (isolation?.sandbox_mode ?? DEFAULT_STRICT_ISOLATION.sandbox_mode) !== "read_only";
}

/**
 * The leases one launch takes. A writer holds exclusively its Task worktree
 * key, or else its Location, and each attachment granted `write`. A reader
 * (strict, read-only namespace) holds its Location and every attachment
 * shared — each is bound read-only, a `write` grant included — so readers run
 * together and no writer runs beside them.
 */
export function launchLeasePlan(
  frame: Pick<LaunchFrame, "isolation" | "workspace_access">,
  strict: boolean,
  locationId: string | null,
  taskKey: string | null,
): { exclusive: string[]; shared: string[] } {
  if (!launchMayWrite(frame.isolation, strict)) {
    return {
      exclusive: [...(taskKey?[taskKey]:[]),...(frame.workspace_access??[]).filter(a=>a.execution_workspace).map(a=>taskLeaseKey(a.workspace_location_id,workspaceWorktreeKey(a.execution_workspace!)))],
      shared: [
        ...(locationId && !taskKey ? [locationId] : []),
        ...(frame.workspace_access ?? []).filter(a=>!a.execution_workspace).map((attachment) => attachment.execution_workspace?taskLeaseKey(attachment.workspace_location_id,workspaceWorktreeKey(attachment.execution_workspace)):attachment.workspace_location_id),
      ],
    };
  }
  return {
    exclusive: [
      ...(taskKey ? [taskKey] : []),
      ...(locationId && !taskKey ? [locationId] : []),
      ...(frame.workspace_access ?? [])
        .filter((attachment) => attachment.execution_workspace||attachment.access_mode === "write")
        .map((attachment) => attachment.execution_workspace?taskLeaseKey(attachment.workspace_location_id,workspaceWorktreeKey(attachment.execution_workspace)):attachment.workspace_location_id),
    ],
    shared: [],
  };
}

async function launchRun(
  frame: LaunchFrame,
  attempt: LaunchAttempt,
  send: (frame: HostDaemonFrame) => void,
  complete: CompleteLaunch,
  log: (line: string) => void,
  hold: LaunchHold,
  runTools?: RunToolChannel,
): Promise<void> {
  const { stopped } = attempt;
  const refuse = (error: string) => complete({ error });
  const config = await requireConfig();
  const personalRead=config.trust!=='strict'&&frame.isolation?.sandbox_mode==='read_only';
  const personalNamespace=config.trust!=='strict'&&needsReadOnlyNamespace(frame);
  if(personalNamespace&&!(await probeReadOnlyWorkspace()).supported){refuse((frame.workspace?.kind==='location' && isWorkspaceReview(frame.workspace.execution_workspace))?'execution_workspace_review_namespace_unavailable':'Read-only workspace unavailable: install bubblewrap and allow mount/PID namespaces on this Linux Host; update/reconnect both sides. No writable fallback.');return;}
  // Beside the workspace's writers: reads only, claims nothing (`HostLaunchIsolation.observe`).
  const observing=frame.isolation?.observe===true;
  if(observing&&(frame.isolation?.sandbox_mode!=='read_only'||config.trust!=='strict'&&!personalRead)){refuse('workspace_observe_requires_read_only');return;}
  const locationId = frame.workspace?.kind === "managed"
    ? null
    : frame.workspace?.workspace_location_id ?? frame.workspace_location_id ?? null;
  const executionRef = frame.workspace?.kind === "location" ? frame.workspace.execution_workspace : undefined;
  if(executionRef && frame.workspace?.kind === "location" && frame.workspace.worktree)throw new Error("Ambiguous execution workspace");
  // A review prepares nothing: it holds the worktree's lease shared (below).
  const reviewRef = isWorkspaceReview(executionRef) ? executionRef : undefined;
  const taskId = observing ? null : executionRef && !reviewRef ? workspaceWorktreeKey(executionRef) : !personalRead&&frame.workspace?.kind === "location" ? frame.workspace.worktree?.task_id ?? null : null;
  const getsWorktree = locationId !== null && taskId !== null;
  // Where the Run works, looked up once. All that follows comes from this one
  // look — leases, preparation, mounts, inputs, baseline and what is delivered
  // — and it must still hold when the Run starts (`refusedUse`).
  let place: IdentifiedPlace;
  // For a review also the Location its worktree is of, held to the same, and the worktree's paths.
  let review: WorkspaceReview | null = null;
  // The worktree an observing Run looks into, while its Agents work there: it
  // is there already, and this Run neither prepares nor changes it.
  let observed: Pick<WorktreePlace, "root" | "gitCommonDir"> | null = null;
  try {
    if (frame.workspace?.kind === "managed") {
      if (!frame.workspace.agent_id || !frame.workspace.container) {
        throw new Error("managed launch workspace is incomplete");
      }
      place = await identifyDirectory(await ensureManagedWorkspace(frame.workspace.agent_id, frame.workspace.container));
    } else if (frame.workspace?.kind === "location" && isWorkspaceReview(frame.workspace.execution_workspace)) {
      // A read-only delegated review reads its coordinator's existing worktree,
      // never a writable checkout: only inside a verified read-only namespace.
      if (!personalRead) throw new Error("execution_workspace_review_requires_read_only");
      const { workspace_location_id: reviewLocation, execution_workspace: ref } = frame.workspace;
      if (!reviewLocation || !config.workspaces[reviewLocation]) throw new Error(REVIEW_UNAVAILABLE);
      const source = await identifyLocation({ workspace_location_id: reviewLocation }, config.workspaces);
      if (!source.directory) throw new Error(REVIEW_UNAVAILABLE);
      review = { ref, locationId: reviewLocation, source, ...await workspaceReviewPaths(source.directory, reviewLocation, ref) };
      place = await identifyDirectory(review.cwd);
    } else if (observing && frame.workspace?.kind === "location" && frame.workspace.execution_workspace) {
      const { workspace_location_id: observedLocation, execution_workspace: ref } = frame.workspace;
      if (!observedLocation || !config.workspaces[observedLocation]) throw new Error("execution_workspace_unavailable");
      const source = await identifyLocation({ workspace_location_id: observedLocation }, config.workspaces);
      if (!source.directory || !source.repository) throw new Error("execution_workspace_unavailable");
      const { root } = await workspaceReviewPaths(source.directory, observedLocation, ref);
      observed = { root, gitCommonDir: source.repository };
      // The gate is of the repository that is mounted, the worktree's: a
      // subdirectory to work in can be a repository of its own by now.
      place = await identifyDirectory(root);
    } else {
      place = await identifyLocation({
        workspace_location_id: frame.workspace?.workspace_location_id ?? frame.workspace_location_id,
        workspace_relative_path: frame.workspace?.workspace_relative_path,
      }, config.workspaces, getsWorktree);
    }
  } catch (error) {
    refuse(error instanceof Error ? error.message : String(error));
    return;
  }
  if (!place.path && !frame.workspace && !frame.workspace_location_id) {
    // A Server Agent Run may have neither a Conversation thread nor a
    // WorkspaceLocation. Give it a private, Run-scoped cwd and let the
    // existing orphan sweeper remove it with the rest of the Run directory.
    const scratch = join(runDir(frame.run_id), "workspace");
    await mkdir(scratch, { recursive: true, mode: 0o700 });
    place = await identifyDirectory(scratch);
  }
  if (!place.path) {
    refuse("This daemon has no local path registered for that workspace.");
    return;
  }
  // What the Run is told, and what is at that path (`PlaceMount`): the Host
  // itself never goes through a link in `cwd` again.
  let cwd = place.path, directory = place.directory ?? place.path;
  // Each attachment is looked up once too, before anything is prepared, and keeps its own.
  const attached=await identifyWorkspaceAttachments(frame.workspace_access??[],config.workspaces,review);
  if(attached.refused){refuse(attached.refused);return;}
  let attachments = attached.attachments;
  const reviewKey = reviewRef && locationId ? workspaceReviewLeaseKey(locationId, reviewRef) : null;
  // Who else may be writing there (hosts.md, "Location lease"): what to hold is
  // decided, waited for, and then compared with what is there by now. Only what
  // Git says of the same directory is ever decided on again.
  let plan: LaunchPlan, workspaces = config.workspaces, waitingSent = false;
  for (let round = 1; ; round++) {
    if(personalRead){
      try{assertReadOnlyBinds([review?.root??directory,...attachments.flatMap(a=>a.attachment.execution_workspace?[]:[a.directory??a.path,a.repository]),place.repository].filter((p):p is string=>!!p),[{path:runDir(frame.run_id),access:'read_write'},...(frame.provider_binding?[{path:providerProfileDir(frame.provider_binding.profile_key,frame.run_id),access:'read_write' as const}]:[])]);}
      catch(error){refuse('Read-only workspace preparation failed; inspect local Host log.');log(String(error));return;}
    }
    const planned = planLaunch({ frame, namespaced: config.trust === "strict" || personalRead, locationId, taskId, reviewKey, place, directory, attachments, workspaces });
    if ("refused" in planned) { refuse(planned.refused); return; }
    plan = planned;
    if (stopped.aborted) {
      refuse(STOPPED_BEFORE_START);
      return;
    }
    if (plan.exclusive.length + plan.shared.length > 0) {
      // An upgrade drain would otherwise stall behind a Run that has not chosen
      // a copy and may not for a long time.
      attempt.waiting = true;
      const outcome = await acquireLocationLeases(plan.exclusive, attempt, () => {
        if (waitingSent) return;
        waitingSent = true;
        send({ type: "waiting_for_workspace", run_id: frame.run_id, launch_id: frame.launch_id });
      }, plan.shared);
      attempt.waiting = false;
      if (outcome === "cancelled") { refuse("This run was stopped while it waited for its workspace."); return; }
      hold.leases = [...new Set([...plan.exclusive, ...plan.shared])];
      // Asked once its repositories are held: a quarantine is only recorded under
      // an alignment's exclusive hold, so none can appear from here on.
      const quarantined = await admitRepositories(plan.repositories).catch(() => REPOSITORY_RECOVERY_REQUIRED);
      if (quarantined) {
        refuse(`${quarantined}: an earlier branch alignment of this repository did not finish cleanly. Make the aligned branch and its checkout consistent (clean, at its recorded commit), then start again.`);
        return;
      }
      // Checked again: both can change during a wait.
      if (registrationRevoked.aborted || isRuntimeKeyBeingReplaced(frame.runtime_key)) {
        refuse(registrationRevoked.aborted ? REGISTRATION_REVOKED_ERROR : `${frame.runtime_key} is being upgraded on this host; retry in a moment.`);
        return;
      }
    }
    // The waits are over and nothing is prepared yet: is this still what the
    // leases were decided for?
    const looks = await lookAgain(review ? [place, review.source] : [place]);
    if (stopped.aborted) {
      refuse(STOPPED_BEFORE_START);
      return;
    }
    if (!looks.some(({ changed }) => changed)) break;
    if (review) { refuse(REVIEW_UNAVAILABLE); return; }
    if (looks[0]!.elsewhere || round === LAUNCH_PLANS) { refuse(publicWorkspaceLaunchError(LOCATION_CHANGED)); return; }
    // The same directory, but not the same to Git: say the Run it waited for
    // made it a repository, or its first commit. The repository to hold, and
    // whether a Task gets a worktree, are decided anew; nothing is taken yet
    // but the leases. They go to who waits for them, and this launch queues
    // behind: taking more beside those held could have two wait for each other.
    releaseHeldLeases(frame, hold);
    const was = place.repository;
    place = { ...place, ...looks[0]!.git };
    // An ordinary attachment that was in the same repository, or like it in
    // none, and is again, went with it. Any other keeps what it was admitted
    // with, and is refused before the start if that is not so any more.
    const now = await lookAgain(attachments);
    attachments = attachments.map((attachment, index) => !attachment.attachment.execution_workspace && attachment.repository === was
      && now[index]!.git.repository === place.repository ? { ...attachment, repository: place.repository } : attachment);
    workspaces = await registeredWorkspaces();
  }
  const { taskRepository, taskKey, worktreeKey } = plan;
  /** A host command may be in the Run's worktree again, or for the first time: it is there, and as the Run is to find it. */
  const letCommandsIn = () => {
    if (!worktreeKey) return;
    hold.leases = hold.leases.filter((key) => key !== worktreeKey);
    releaseLocationLeases([worktreeKey], frame.launch_id);
  };
  const commonGit = place.repository;
  const attachedGit = attachments.flatMap(a => a.attachment.execution_workspace ? [] : a.repository ?? []);
  // The directory this Host prepared or verified for the Run's execution
  // workspace grant; the only kind a CLI may trust (`workspaceTrust.ts`).
  let trustRoot: { source: WorkspaceTrustSource; root: string } | null = null;
  // The worktree the Run works in instead of its Location, prepared or as a
  // merge left it, or the one it reviews or observes. What is mounted of it, where the Run
  // works and what must still be so when it starts are all of this one look.
  let worktree: WorktreePlace | null = null;
  if (review) {
    let refusal = await verifyWorkspaceReviewBasis(review.source.directory!, review.locationId, review.ref, commonGit).catch(() => REVIEW_UNAVAILABLE);
    if (!refusal) try { worktree = ownedWorktree({ root: review.root, gitCommonDir: commonGit! }, review.ref.cwd_subpath, REVIEW_UNAVAILABLE); } catch { refusal = REVIEW_UNAVAILABLE; }
    if (refusal) {
      log(`run ${frame.run_id}: workspace review refused: ${refusal}`);
      refuse(refusal);
      return;
    }
    trustRoot = { source: "execution_workspace_review", root: review.root };
    letCommandsIn();
  }
  if (observed) try {
    worktree = ownedWorktree(observed, executionRef?.cwd_subpath, ENTRY_UNVERIFIED);
  } catch (error) {
    refuse(publicWorkspaceLaunchError(error));
    return;
  }
  if (taskKey && locationId && taskId && taskRepository) {
    // With the Task's lease held: nothing else touches its worktree now.
    const mergeId = frame.workspace?.kind === "location" ? frame.workspace.worktree?.merge_id ?? executionRef?.integration_id : undefined;
    try {
      if (mergeId) {
        hold.resolution = executionRef?await prepareExecutionWorkspaceResolution(taskRepository,locationId,executionRef):await mergeResolutionWorktree(taskRepository, locationId, taskId, mergeId);
        worktree = ownedWorktree(hold.resolution, undefined, ENTRY_UNVERIFIED);
      } else {
        hold.worktree = executionRef ? await prepareExecutionWorkspace(taskRepository,locationId,executionRef,frame.run_id,{launchId:frame.launch_id,stopped,worktreeHeld:true,onQueued:()=>send({type:'waiting_for_workspace',run_id:frame.run_id,launch_id:frame.launch_id})}) : await prepareTaskWorktree(taskRepository, locationId, taskId, frame.run_id);
        worktree = ownedWorktree(hold.worktree, executionRef?.cwd_subpath, ENTRY_UNVERIFIED);
      }
    } catch (error) {
      if(executionRef)log(`run ${frame.run_id}: workspace preparation failed: ${publicWorkspaceLaunchError(error)}`);
      if (stopped.aborted) {
        refuse(STOPPED_BEFORE_START);
        return;
      }
      complete({
        ...(executionRef&&!mergeId&&publicWorkspaceError(error)==='workspace_checkout_symlink_unsupported'
          ? {workspace_checkout_refusal:'workspace_checkout_symlink_unsupported' as const}:{}),
        error: executionRef?publicWorkspaceLaunchError(error):`Could not prepare this Task's worktree: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
  }
  letCommandsIn();
  const ownWorktree = review ? null : worktree;
  if (ownWorktree) {
    directory = cwd = ownWorktree.directory;
    place = { ...await identifyDirectory(cwd), directory };
    trustRoot = { source: executionRef ? "execution_workspace" : "task_worktree", root: ownWorktree.root };
  }
  // What the Run is told of its attachments, what is mounted of them and where
  // its inputs in them are all come from these.
  let attachmentMounts: AttachmentMount[] = [];
  if(frame.workspace_access?.length){
    // Looked at right before, and again when it fails: a review whose Location is no longer what it was is
    // refused as that, and not by what could not be prepared for it. A failure where nothing moved keeps its name.
    const reviewPlaces=review?[place,review.source]:[];
    const reviewMoved=async()=>review!==null&&await lookAgain(reviewPlaces).then(looks=>looks.some(({changed})=>changed),()=>true);
    let refusal=await reviewMoved()?REVIEW_UNAVAILABLE:null;
    if(!refusal)try{
      const result=await prepareWorkspaceAttachments({attachments,workspaces:await registeredWorkspaces(),sharedRoot:workspacesRoot(),runId:frame.run_id,launchId:frame.launch_id,
        onQueued:()=>send({type:'waiting_for_workspace',run_id:frame.run_id,launch_id:frame.launch_id}),
        primary:executionRef&&hold.worktree&&locationId?{ref:executionRef,locationId,worktree:hold.worktree}:null,review:review&&worktree&&{...review,worktree},
        reviewPlaces,stopped,prepared:hold.attachedWorktrees});
      attachmentMounts=result.mounts;
      refusal=result.refused;
      for(const {id,error} of result.failures)log(`run ${frame.run_id}: fork ${id} of the refused review was not launched: ${publicWorkspaceLaunchError(error)}`);
    }catch(error){
      const isolated=frame.workspace_access.some(a=>a.execution_workspace);
      refusal=isolated?publicWorkspaceLaunchError(error):String(error);
      if(isolated)log(`run ${frame.run_id}: workspace attachment preparation failed: ${refusal}`);
      if(await reviewMoved())refusal=REVIEW_UNAVAILABLE;
    }
    if(refusal){
      refuse(stopped.aborted?STOPPED_BEFORE_START:refusal);
      return;
    }
  }
  const attachedWorkspaceEnv: Record<string, string> = attachmentMounts.length
    ? { RAINVER_WORKSPACE_ACCESS: JSON.stringify(attachmentMounts.map(({ workspace_location_id, access_mode, path }) => ({ workspace_location_id, access_mode, path }))) } : {};
  const attachedWorkspaceBinds = attachmentMounts.map(({ path, directory, access_mode }) => ({ path, source: directory, access_mode }));
  const [rawCommand, ...args] = frame.argv.map((arg) => substituteCwd(arg, cwd));
  if (!rawCommand) {
    refuse("Empty command.");
    return;
  }

  // A provider-bound Run spends no login of this Host, so an added account has no part in it.
  const installation = frame.provider_binding?.credential_source === "provider_lease"
    ? baseInstallation(frame.installation ?? OWN_INSTALLATION)
    : frame.installation ?? OWN_INSTALLATION;
  if (installationAccountId(installation)) {
    const refusal = await admitAccountLaunch(frame, installation, hold);
    if (refusal) {
      complete({ ...refusal });
      return;
    }
  }

  let launch: AcpLaunch;
  try {
    launch = resolveAcpLaunch(rawCommand, args, installation, frame.runtime_key ?? rawCommand);
  } catch (error) {
    refuse(error instanceof Error ? error.message : String(error));
    return;
  }
  const { command, args: spawnArgs } = launch;
  const acpAdapterEnv = { ...launch.env };
  const nativeRuntimeVersion = !isOwnInstallation(installation)
    ? readToolManifestSync(frame.runtime_key ?? rawCommand, installation)?.runtime_version ?? null
    : launch.env.CODEX_PATH ? await probeVersion(launch.env.CODEX_PATH)
    : launch.env.CLAUDE_CODE_EXECUTABLE ? await probeVersion(launch.env.CLAUDE_CODE_EXECUTABLE)
    : null;

  const outputsDir = runOutputsDir(frame.run_id);
  await mkdir(outputsDir, { recursive: true });
  if ((await readdir(outputsDir)).length > 0) {
    refuse("An earlier attempt has undelivered output on this Host. Recover those files before retrying.");
    return;
  }

  // Two different rules, told apart by `credential_source`.
  //
  // B67, for a run bound to a ModelProvider: the executing machine contributes
  // nothing to which backend, credential or upstream the runtime reaches, so
  // the ambient environment is filtered to an allowlist rather than merged
  // over, and the runtime is pointed at a control-plane-provided profile.
  //
  // For a run on this machine's own login, B67's closing rule stands — it is
  // "not affected" — so the machine's environment is kept and only the
  // runtime's *state root* moves into the Agent's profile. Do not filter
  // this run. It would take `~/.gitconfig`, `~/.ssh/config` and the proxy
  // variables away from every Task run on a paired machine.
  //
  // The default is the credential-cleared environment, not `process.env` whole.
  // Every branch below narrows, so the bare spread applies only when a
  // frame carries no `provider_binding` — which the wire contract allows.
  // Do not hand that case an ambient `ANTHROPIC_API_KEY`. This keeps
  // `~/.gitconfig`, `~/.ssh/config` and the proxy variables: it drops vendor
  // prefixes only.
  // `?? ""` means "drop every vendor prefix", which is the right answer for a
  // frame that does not say what it is running — and the wrong one to arrive at
  // by accident, since it also takes `GOOGLE_APPLICATION_CREDENTIALS` from a
  // Task run that needs gcloud. The wire contract allows the adapter type
  // to be absent, and this is what that case gets.
  let baseEnv: Record<string, string> = clearVendorCredentialEnv(process.env, frame.runtime_key ?? "");
  let bindingEnv: Record<string, string> = {};
  let workSurfaceEnv: Record<string, string> = {};
  // Kept out of the binding block so the strict namespace below can bind them:
  // a profile that is not in the namespace is a runtime with no login.
  let profileDir: string | null = null;
  let pathBoundLogin: PathBoundLogin | undefined;
  let loginHome: string | null = null;
  if (frame.work_surface) {
    try {
      workSurfaceEnv = await materializeWorkSurface(frame.work_surface, frame.run_id);
    } catch (error) {
      // Without its work surface the agent cannot report anything back, and a
      // run whose result never reaches Rainver is worse than one that did not
      // start: it looks finished and advanced nothing.
      refuse(`Could not prepare this run's Rainver work surface: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
  }
  if (frame.provider_binding) {
    try {
      const runtimeKey = frame.runtime_key ?? rawCommand;
      const binding = frame.provider_binding;
      // A frame that writes nothing, points at nothing and links nothing is
      // the credential half alone — a runtime whose state root cannot move
      // (a registry agent, logged in inside its managed tree). It gets no
      // profile directory and keeps its `HOME`; only the ambient vendor keys
      // go.
      const relocatesState = Object.keys(binding.profile_env).length > 0
        || binding.files.length > 0 || binding.login_link !== null;
      if(personalNamespace&&binding.credential_source==='host_login'&&!relocatesState)throw new Error('This runtime requires a declared login/state boundary for read-only execution; update its runtime definition, not its login.');
      if (relocatesState) {
        profileDir = providerProfileDir(binding.profile_key, frame.run_id);
        if (binding.profile_key.split("/")[2] === "workspace") {
          hold.releaseProfile = await holdProfileCaches(profileDir);
        }
        // Only a frame that shares the installation's login needs its HOME: a
        // strict namespace mounts the whole directory, with every session and
        // account in it. A provider-bound Run carries no link and gets none.
        if (binding.login_link) loginHome = loginHomeFor(runtimeKey, installation);
      }
      const loginEmbedded = relocatesState && await copyLoginEmbedded(binding.login_link, runtimeKey, installation, rawCommand);
      if (binding.login_link?.path_bound_login) {
        pathBoundLogin = preparePathBoundLogin(runtimeKey, binding, profileDir!, loginHome);
        bindingEnv = pathBoundLogin.env;
      } else if (relocatesState) {
        bindingEnv = await materializeProviderBinding(binding, profileDir!, loginHome, log, loginEmbedded);
      }
      // The whole store is sessions and accounts together, so a namespace
      // must not be able to read it either.
      if (loginEmbedded) loginHome = null;
      if (binding.credential_source === "provider_lease") {
        baseEnv = filterAmbientEnv(process.env);
      } else if (relocatesState) {
        baseEnv = clearStateRootEnv(process.env, runtimeKey);
        // A managed copy is launched with `HOME` pointing inside its own tree
        // so its login never mixes with the machine's. Do not leave `HOME`
        // set once the credential is linked into the profile and the state
        // root is the profile's own variable. Leaving it would take
        // `~/.gitconfig` and `~/.ssh/config` away from exactly the runs this
        // branch keeps them for.
        delete acpAdapterEnv.HOME;
      } else {
        baseEnv = clearVendorCredentialEnv(process.env, runtimeKey);
      }
    } catch (error) {
      refuse(`Could not prepare the selected model backend: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
  }

  if (registrationRevoked.aborted) {
    // Not a directory an earlier attempt of this Run is kept for recovery in.
    if (!runKeptForRecovery(frame.run_id)) await rm(runDir(frame.run_id), { recursive: true, force: true });
    refuse(REGISTRATION_REVOKED_ERROR);
    return;
  }

  const strict = config.trust === "strict" || personalNamespace;
  const claudeExecutable = launch.env.CLAUDE_CODE_EXECUTABLE;
  const login = frame.provider_binding?.login_link;
  const claudeStorage = frame.runtime_key === "claude_code" && frame.provider_binding?.credential_source === "host_login"
    && loginHome && login?.shared_credential_env === "CLAUDE_SECURESTORAGE_CONFIG_DIR"
    ? claudeLoginStorage(loginHome, login) : null;
  const egressProfile = frame.isolation?.egress_profile ?? (strict ? DEFAULT_STRICT_ISOLATION.egress_profile : "default");
  // The native Claude process owns rotation in its writable store. Only a
  // namespace with a read-only credential mount needs preparation on the Host.
  if (strict && process.platform === "linux" && egressProfile !== "none" && claudeStorage) {
    if (!claudeExecutable) throw new Error("Claude sandbox requires the native executable");
    if (stopped.aborted) {
      refuse(STOPPED_BEFORE_START);
      return;
    }
    const report: ClaudeLoginReporter = check => {
      log(`claude_oauth_preflight ${JSON.stringify({
        installation,
        run_id: frame.run_id,
        launch_id: frame.launch_id,
        ...check,
      })}`);
    };
    const readiness = await prepareClaudeLogin(claudeStorage, claudeExecutable, report);
    if (stopped.aborted) {
      refuse(STOPPED_BEFORE_START);
      return;
    }
    if (readiness === "ready") {
      hold.claudeAccess = await holdClaudeAccess(claudeStorage, claudeExecutable, check => {
        log(`claude_oauth_renewal ${JSON.stringify({ installation, ...check })}`);
      });
      bindingEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR = hold.claudeAccess.directory;
    } else {
      complete({
        startup_failure: readiness,
        error: readiness === "login_required"
          ? "Sign in to this Claude Code installation on its Execution Host, then retry."
          : "The Execution Host could not renew this Claude Code login. Retry in a moment.",
      });
      return;
    }
  }

  // Never inherit another Run's tool channel from the daemon's shell/profile.
  for (const environment of [baseEnv, bindingEnv, acpAdapterEnv]) {
    for (const name of ["RAINVER_TOOL_TOKEN", "RAINVER_TOOL_BRIDGE", "RAINVER_CLI", "RAINVER_SKILL_PATH", "RAINVER_SKILL_ROOT"]) {
      delete environment[name];
    }
  }
  const toolToken = frame.work_surface?.run_tool_token;
  if (toolToken) {
    try {
      if (!runTools) throw new Error("The Host tool channel is unavailable");
      const launch = { run_id: frame.run_id, launch_id: frame.launch_id, token: toolToken };
      hold.toolBridge = await startLocalToolBridge(runDir(frame.run_id),
        (request, signal) => runTools.invoke(launch, request, signal), { transform: runToolImageFiles() });
      workSurfaceEnv.RAINVER_TOOL_BRIDGE = hold.toolBridge.endpoint;
    } catch (error) {
      refuse(`Could not prepare this Run's local tool bridge: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
  }

  // The work surface is applied after the binding for the same reason the
  // binding is applied after the ambient environment: it is control-plane
  // authority, and this machine does not get to override which Rainver a run
  // reports to.
  const derivedEnv: Record<string, string> = { RAINVER_OUTPUT_DIR: outputsDir, ...attachedWorkspaceEnv, ...acpAdapterEnv, ...bindingEnv, ...workSurfaceEnv };
  // Trust only the Host-resolved launch directory of the CLI's own ACP
  // server, persisted only in this Run's own profile (`workspaceTrust.ts`).
  const trusted = await workspaceTrustArgs({
    runtimeKey: frame.runtime_key,
    command,
    args: spawnArgs,
    grant: trustRoot ? await grantWorkspaceTrust({ ...trustRoot, cwd }) : null,
    cwd,
    env: { ...baseEnv, ...derivedEnv },
    profileDir,
  });
  spawnArgs.push(...trusted.slice(spawnArgs.length));
  if (frame.runtime_key === "acp_antigravity_acp") {
    try {
      spawnArgs.push(...await prepareAntigravityProfile(bindingEnv.RAINVER_ANTIGRAVITY_STATE_DIR, workSurfaceEnv.RAINVER_SKILL_ROOT));
    } catch (error) {
      refuse(`Could not prepare the Antigravity profile: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
  }

  let spawnCommand = command;
  let spawnCommandArgs = spawnArgs;
  let spawnEnv: Record<string, string> = { ...baseEnv, ...derivedEnv };
  if (frame.model_channel) {
    // Served only where it is the Run's sole network: a strict namespace with
    // egress `none`, for a Run whose model backend is the control plane's
    // lease. Anything else is a frame this daemon will not half-honour.
    const consistent = config.trust === "strict" && !personalNamespace
      && frame.isolation?.egress_profile === "none"
      && frame.provider_binding?.credential_source === "provider_lease";
    try {
      if (!consistent) throw new Error("a model channel needs a strict, egress-none, provider-bound launch");
      hold.modelChannel = await startModelChannel(runDir(frame.run_id), frame.model_channel, (line) => log(`run ${frame.run_id}: ${line}`));
    } catch (error) {
      refuse(`Could not prepare this Run's model channel: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
  }
  // Ordinary tools and the instructing person's own account, only when the
  // control plane sent the field. Held on `hold` until the process exits.
  try {
    hold.ordinaryTools = await prepareRunOrdinaryTools(frame.ordinary_tools, strict, { scratchParent: runDir(frame.run_id) });
  } catch (error) {
    refuse(`Could not prepare this Run's ordinary CLI tools: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (config.trust === "strict" && frame.runtime_key === "codex_cli") {
    // This Run's own profile — the Agent × container one (`profileDir`), never
    // the login home. Writing the login home would rewrite the config the
    // managed login shares across every Agent and every Room on this
    // installation.
    const codexHome = derivedEnv.CODEX_HOME
      ?? (profileDir ? join(profileDir, ".codex") : null);
    if (codexHome) {
      try {
        await ensureCodexStrictSandboxConfig(codexHome);
      } catch (error) {
        refuse(`Could not relax Codex's vendor sandbox inside this host's namespace: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
  }
  // fd 3 carries a namespace's readiness handshake, a paired host's
  // `personalNamespace` included; that one also takes its seccomp filter on
  // fd 4. Any other launch keeps the three streams it always had.
  let stdio: Array<"pipe"> = ["pipe", "pipe", "pipe"];
  let namespaceReady = !strict;
  if (strict) {
    try {
      const tool = !isOwnInstallation(installation)
        ? readToolManifestSync(frame.runtime_key ?? rawCommand, installation)
        : null;
      const attachedGitBinds=attachmentGitBinds(attachmentMounts,worktree,frame.isolation?.sandbox_mode==='read_only');
      // A worktree's history lives in the repository's own git directory,
      // outside the worktree; without it git inside the namespace fails.
      const grants=personalNamespace?readGrants(attachments,attachedWorkspaceBinds):{sources:[],repositories:[]};
      // `cwd` itself is mounted as the isolation says; without a worktree of its own this says what is mounted there.
      // A review has the whole worktree it verified: its Git entry and the inputs in it are above a subdirectory it works in.
      const givenBinds: NamespaceBind[] = [...(ownWorktree
        ? [{path:ownWorktree.root,access_mode:frame.isolation?.sandbox_mode==='read_only'?'read' as const:'write' as const},{path:ownWorktree.gitCommonDir,access_mode:executionRef?"read" as const:unlessRead("write",ownWorktree.gitCommonDir,grants)},...(executionRef?[{path:ownWorktree.entry,access_mode:frame.isolation?.sandbox_mode==='read_only'?"read" as const:"write" as const}]:[])]
        : [{path:cwd,source:directory,access_mode:'read' as const},...(review?[{path:review.root,access_mode:'read' as const}]:[])]),...attachedWorkspaceBinds,...attachedGitBinds];
      const workspaceBinds = personalNamespace
        ? [...givenBinds,...repositoryBinds({own:ownWorktree?null:place,attachments,mounted:givenBinds,grants,readOnly:personalRead})]
        : givenBinds;
      let loginFiles: string[] | undefined;
      if (claudeStorage) {
        // No network means no credential and no renewal on behalf of this Run.
        loginFiles = hold.claudeAccess ? [hold.claudeAccess.directory] : [];
      } else if (personalNamespace && profileDir) {
        loginFiles = login && !login.path_bound_login && loginHome ? loginFilesOf(login).map((file) => join(loginHome!, file)).filter(existsSync) : [];
      }
      const plan = planStrictLaunch({
        personalAmbient:personalNamespace?baseEnv:undefined,
        loginFiles,
        pathBoundLogin,
        readOnlyExecutables: personalNamespace ? [
          ...executableRoots(fileURLToPath(import.meta.url), spawnEnv),
          ...launchRoots(command, spawnArgs, spawnEnv),
          ...(isOwnInstallation(installation) && frame.runtime_key === "codex_cli" ? executableRoots("codex", spawnEnv) : []),
          ...(isOwnInstallation(installation) && frame.runtime_key === "claude_code" ? executableRoots("claude", spawnEnv) : []),
          ...["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"]
            .map((key) => baseEnv[key]).filter((path): path is string => !!path && existsSync(path)).map((path) => ({ path })),
        ] : undefined,
        runId: frame.run_id,
        runDir: runDir(frame.run_id),
        command,
        args: spawnArgs,
        cwd,
        derivedEnv,
        ambient: process.env,
        isolation: frame.isolation,
        egress: grantRunEgress(frame.run_id, frame.isolation?.egress_profile ?? "none", frame.egress_transport ?? { mode: "direct" }, [
          ...Object.values(derivedEnv),
          ...(frame.provider_binding?.files ?? []).map((file) => file.contents),
        ]),
        profileDir,
        loginHome,
        toolTree: tool ? managedToolTreeForLaunch(frame.runtime_key ?? rawCommand, installation) : null,
        runtimeRoot: daemonRuntimeRoot(undefined, personalNamespace ? baseEnv : null),
        ordinaryToolBinds: hold.ordinaryTools?.binds,
        modelChannel: hold.modelChannel ?? undefined,
        workspaceBinds,
      });
      await mkdir(plan.home, { recursive: true, mode: 0o700 });
      if(personalNamespace){
        const binds:StrictBind[]=[];for(let i=0;i<plan.args.length;i++)if(plan.args[i]==='--bind')binds.push({path:plan.args[i+1]!,access:'read_write'});
        assertReadOnlyBinds(personalRead?[review?.root??directory,...attachedWorkspaceBinds.map(b=>b.source),...(commonGit?[commonGit]:[]),...attachedGit]:grants.sources,binds,workspaceBinds.map(b=>b.source??b.path));
        // A mount over it would not do: it can be the same directory, or be reached through the path of the other.
        const written=launchMayWrite(frame.isolation,strict)?[ownWorktree?.root??directory,...attachedWorkspaceBinds.filter(b=>b.access_mode==='write').map(b=>b.source)]:[];
        if(grants.repositories.some(repository=>written.some(path=>inside(path,repository)||inside(repository,path))))throw new Error('A workspace this Run may write in overlaps the Git directory of a checkout attached to be read. Attach only one of them, or both with the same access.');
        // Of the Run's own state nothing has another name: that was just looked for.
        const shared=await sharedFile(grants.sources,binds.map(b=>b.path));
        if(shared)throw new Error(`A workspace this Run may write in has a file that is, by hard link, also one of a workspace attached to be read: ${shared}. Install or copy it anew in one of them.`);
      }
      spawnCommand = personalNamespace?readOnlyBinary():plan.command;
      spawnCommandArgs = personalNamespace?["--seccomp","4",...plan.args]:plan.args;
      // Environment values stay in the inherited environment, never public argv.
      spawnEnv = plan.env;
      stdio = personalNamespace?["pipe", "pipe", "pipe", "pipe", "pipe"]:["pipe", "pipe", "pipe", "pipe"];
    } catch (error) {
      log(`Namespace preparation failed: ${String(error)}`);
      // The grant was registered while building the plan; a Run that never
      // starts still has to give it back, or the daemon accumulates one entry
      // per failed launch for its whole lifetime.
      revokeRunEgress(frame.run_id);
      refuse(personalRead?'Read-only namespace preparation failed; inspect local Host log.':`Could not build this run's isolation namespace: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
  } else if (pathBoundLogin) {
    // Native trusted writes already see the owner's filesystem. Add only
    // a mount namespace, never this root bind to a strict/read-only Run.
    spawnCommand = readOnlyBinary();
    spawnCommandArgs = ["--die-with-parent", "--dev-bind", "/", "/", ...pathBoundMounts(pathBoundLogin),
      "--chdir", directory, "--", command, ...spawnArgs];
  }

  if (hold.ordinaryTools) spawnEnv = applyRunOrdinaryToolsEnv(spawnEnv, hold.ordinaryTools);
  const taskWorktree = hold.worktree;
  const inTaskWorktree = Boolean(ownWorktree);
  // Where HEAD stands with this Run's leases held and before it runs: what
  // lets the control plane tell whether the HEAD at exit is one this Run
  // moved or one it merely found (`git_before`). Not for a Task worktree.
  const gitBefore = inTaskWorktree || observing ? null : await captureGitHead(directory).catch(() => null);
  // What the `remote_diff` uploaded at exit compares the workspace with.
  // - `observing`: nothing. Whatever changes meanwhile is the writers' own.
  // - `personalRead`: the starting tree, in a worktree of its own too. It
  //   compares tree ids, and a commit id would always read as a change. A
  //   failed capture leaves the result null: unknown, not unchanged.
  // - Otherwise in a worktree (`taskWorktree`): the Run's start commit, so the
  //   diff also holds the commits the Agent made, and everything since a retry
  //   or resumption of the same Run first started.
  // - Otherwise the starting tree, so a later recipient in the same
  //   Conversation reports its own edits and not every earlier Agent's. After a
  //   failed capture `captureWorkspaceDiff` falls back to HEAD.
  // - `readBasis`: where a read-only Run's tree is read. Git needs the top of a
  //   worktree, not only the subdirectory the Run works in.
  const readBasis = trustRoot?.root ?? directory;
  const baselineTree = observing ? null : personalRead
    ? await captureReadOnlyBasis(readBasis,commonGit).catch(error=>{log(`Read-only baseline unavailable: ${String(error)}`);return null;})
    : taskWorktree ? taskWorktree.startCommit : await captureWorkspaceTree(directory).catch((error: unknown) => {
      log(`run ${frame.run_id}: workspace baseline capture failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    });
  // The last wait of every launch, native or in a namespace: whatever the
  // preparation above took, its workspace and all it is given are used as they
  // are now. A refused review is told of before anything else: the server
  // records it only by that name.
  const reviewed = (mount: AttachmentMount) => review !== null && mount.worktree?.root === review.root;
  const startRefusal = await refusedUse([
    { places: review ? [place, review.source] : [place], worktree, ...(review ? { refusal: REVIEW_UNAVAILABLE } : { refusal: LOCATION_CHANGED, entryRefusal: ENTRY_UNVERIFIED }) },
    ...attachmentMounts.filter(reviewed), ...attachmentMounts.filter((mount) => !reviewed(mount)),
  ]).catch((error: unknown) => review ? REVIEW_UNAVAILABLE : String(error));
  // The last point a stop can arrive without a process to signal; past this
  // line one exists and the stop reaches it through `activeRuns`. Do not await
  // anything between this and `spawn`.
  if (stopped.aborted) {
    if (strict) revokeRunEgress(frame.run_id);
    refuse(STOPPED_BEFORE_START);
    return;
  }
  let inputResourcePaths: Record<string, string>;
  try {
    if (startRefusal) throw new Error(publicWorkspaceLaunchError(startRefusal));
    const allowedLocationIds = new Set([
      frame.workspace_location_id,
      frame.workspace?.kind === "location" ? frame.workspace.workspace_location_id : undefined,
      ...(frame.workspace_access?.flatMap((item) => [item.workspace_location_id,...(item.mount_location_id?[item.mount_location_id]:[])]) ?? []),
    ].filter((value): value is string => Boolean(value)));
    const executionRoots:Parameters<typeof resolveInputResourcePaths>[1]={...config.workspaces};
    if(ownWorktree){
      // A worktree, never the checkout it was made from.
      if(locationId)executionRoots[locationId]=ownWorktree.root;
      if(frame.workspace_location_id)executionRoots[frame.workspace_location_id]=cwd;
    }else if(locationId)executionRoots[locationId]=strict?{path:cwd,directory}:directory;
    for(const attachment of hold.attachedWorktrees)executionRoots[attachment.locationId]=attachment.worktree.root;
    // A native Run sees this machine as it is; only a namespace has nothing but its mounts.
    for(const mount of attachmentMounts)executionRoots[mount.workspace_location_id]=strict?mount:mount.directory;
    // Last: a fork that is prepared for the repository under review is not what the Run gets.
    if(review){
      executionRoots[review.locationId]=review.root;
      if(frame.workspace_location_id)executionRoots[frame.workspace_location_id]=review.cwd;
    }
    // Only now: a path found earlier could be of a place an attachment has led to in between.
    inputResourcePaths = resolveInputResourcePaths(frame.input_resources, executionRoots, allowedLocationIds, workspacesRoot());
  } catch (error) {
    if (strict) revokeRunEgress(frame.run_id);
    if (startRefusal) log(`run ${frame.run_id}: not started: ${startRefusal}`);
    refuse(error instanceof Error ? error.message : String(error));
    return;
  }
  // Pin the CLI's clock zone as well as reporting it: a daemon's TZ may
  // otherwise be filtered out of a strict Run's environment.
  const executionTimeZone = spawnEnv.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
  spawnEnv.TZ = executionTimeZone;
  const child: ChildProcess = spawn(spawnCommand, spawnCommandArgs, {
    cwd: directory,
    env: spawnEnv,
    stdio,
    detached: true,
  });
  endBeforeDaemon(child.pid);
  if (personalNamespace) sendReadOnlyIpcFilter(child, (error) => log(`Local IPC filter pipe closed: ${String(error)}`));
  // From here the close handler below releases the leases.
  hold.spawned = true;
  // A `stdin` frame that lands as the agent exits fails asynchronously (EPIPE)
  // on the stream's own 'error' event; unheard, it ends the daemon and every
  // Run it supervises. The exit that follows is the report.
  child.stdin?.on("error", (error) => log(`run ${frame.run_id}: stdin write failed: ${error.message}`));
  if (strict) {
    // "The namespace could not be built" and "the runtime exited immediately"
    // are the same exit code; this handshake is what tells them apart, and it
    // is the reason the run is started through `sh -c` at all.
    onNamespaceReport(child, (built) => {
      namespaceReady = built;
      // Anything other than the readiness report is not the launch handshake.
      // Kill it. Letting it run would report a namespace failure about a
      // process that ran.
      if (!namespaceReady) terminateWithEscalation(child, true, log);
      else if(personalNamespace)send({type:"launched",run_id:frame.run_id,launch_id:frame.launch_id});
    });
  }
  const active: ActiveRun = {
    child,
    toolBridgeDirectory: hold.toolBridge?.mountDirectory,
    cwd,
    launchId: frame.launch_id,
    placeholders: {
      [REMOTE_CWD_PLACEHOLDER]: cwd,
      ...(workSurfaceEnv.RAINVER_SKILL_PATH ? { [WORK_SKILL_PATH_PLACEHOLDER]: workSurfaceEnv.RAINVER_SKILL_PATH } : {}),
      ...(workSurfaceEnv.RAINVER_SKILL_ROOT ? { "rainver:skill-root": workSurfaceEnv.RAINVER_SKILL_ROOT } : {}),
    },
    inputResourcePaths: { ...inputResourcePaths, ...Object.fromEntries((frame.work_surface?.files ?? [])
      .filter(file => /^rainver\/skills\/[^/]+\/SKILL\.md$/.test(file.relative_path))
      .map(file => [`rainver:skill-root/${file.relative_path.slice("rainver/skills/".length)}`, resolveInsideDir(runDir(frame.run_id), file.relative_path)])) },
    runtimeKey: frame.runtime_key ?? null,
    timedOut: false,
    terminationRequested: false,
    ...(config.trust === "trusted" && !personalNamespace && frame.isolation?.sandbox_mode === "read_write"
      && frame.workspace?.kind === "location" && frame.workspace.workspace_location_id && frame.workspace.execution_workspace
      && !frame.workspace.execution_workspace.review_commit && !frame.workspace.execution_workspace.cwd_subpath && !frame.workspace.workspace_relative_path
      ? { verificationWorkspace: { locationId: frame.workspace.workspace_location_id, workspaceId: frame.workspace.execution_workspace.id } } : {}),
  };
  // A retry of the same run id may arrive while the previous attempt's child
  // is still being torn down; the newest dispatch owns the id from here.
  activeRuns.set(frame.run_id, active);
  activeLaunches.set(active.launchId, { runId: frame.run_id, active });
  // The server must not write a `stdin` frame
  // (e.g. a controller's `initialize` request) until it knows this run is
  // actually registered here — `launch` and any immediately-following
  // `stdin` frame are two separate WS messages, and this handler reaches
  // this point only after two `await`s, so a same-tick follow-up `stdin`
  // frame's handler could otherwise run first and find no active run.
  if(!personalNamespace)send({ type: "launched", run_id: frame.run_id, launch_id: frame.launch_id });

  if (frame.stdin) {
    const translated = substituteAcpInput(frame.stdin, active.placeholders, active.inputResourcePaths, hold.toolBridge?.mountDirectory);
    child.stdin?.write(translated);
  }
  if (!frame.keep_stdin_open) child.stdin?.end();

  // Decoded by the stream, not per chunk: a pipe splits output at arbitrary
  // bytes, and a character cut in two decodes to U+FFFD on both sides.
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    send({ type: "output", run_id: frame.run_id, launch_id: frame.launch_id, chunk });
  });
  let stderrTail = "";
  child.on("error", (error) => {
    stderrTail = error.message.slice(-4000);
  });
  child.stderr?.on("data", (text: string) => {
    stderrTail = (stderrTail + text).slice(-4000);
    // The full live stream, not only the failure tail the `complete` frame
    // still carries. Normalized into diagnostic conversation events on the
    // server.
    send({ type: "stderr", run_id: frame.run_id, launch_id: frame.launch_id, chunk: text });
  });

  child.on("close", (code, signal) => {
    if (active.cursorEof) clearTimeout(active.cursorEof.timer);
    // A namespace wrapper can report a signal as an exit status.
    const reapedAfterEof = active.cursorEof?.signalled && !active.terminationRequested && !active.timedOut
      && (signal === "SIGTERM" || signal === "SIGKILL" || code === 143 || code === 137);
    // A Run given ordinary tools may have left a background command with
    // redirected stdio running after its runtime exited. Nothing below — the
    // diff, handing the Location to the next writer, the uploads, removing the
    // run directory, `complete`, and freeing the tool and the account — may
    // happen until the rest of its process group is confirmed gone. Unconfirmed
    // is not gone: the Locations, the tool and the account stay held.
    let groupSettled = !hold.ordinaryTools;
    void (async () => {
      // The runtime has exited: its model channel closes now, whether or not
      // the rest of its process group is confirmed gone, so nothing left
      // behind keeps the Run's one network path.
      await hold.claudeAccess?.release().catch(() => log("Claude sandbox access cleanup failed"));
      await hold.modelChannel?.close().catch((error: unknown) => {
        log(`run ${frame.run_id}: model channel cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      if (hold.ordinaryTools) {
        groupSettled = await settleProcessGroup(child, log).then(() => true, (error: unknown) => {
          log(`run ${frame.run_id}: could not confirm its remaining processes stopped; keeping its Locations, tool and account held: ${error instanceof Error ? error.message : String(error)}`);
          return false;
        });
        if (groupSettled) hold.ordinaryTools.release();
      }
      if (!groupSettled) {
        // Not a completion: processes of this Run may still be writing the
        // workspace and using the tool and the account. Take no snapshot,
        // upload nothing, hand nothing to the next writer, remove nothing —
        // and say so with a failure the control plane cannot read as success.
        unsettledRuns.set(frame.launch_id, { runId: frame.run_id, runtimeKey: active.runtimeKey, pgid: child.pid ?? null });
        if (activeRuns.get(frame.run_id) === active) activeRuns.delete(frame.run_id);
        if (activeLaunches.get(active.launchId)?.active === active) activeLaunches.delete(active.launchId);
        log(`run ${frame.run_id}: kept for recovery — process group ${child.pid ?? "unknown"}, run directory ${runDir(frame.run_id)}; stop those processes, then restart rainver-host`);
        complete({
          exit_code: 1,
          timed_out: active.timedOut,
          error: "Processes this Run started could not be confirmed stopped. Its workspace changes were not captured; its run directory, Locations and tools stay held on the Host. Inspect the local Host log.",
        });
        return;
      }
      await hold.toolBridge?.close().catch((error: unknown) => {
        log(`run ${frame.run_id}: tool bridge cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      // Only this attempt's own entry: a retry that took the run id over
      // while this child was dying must keep its registration.
      if (activeRuns.get(frame.run_id) === active) activeRuns.delete(frame.run_id);
      if (activeLaunches.get(active.launchId)?.active === active) activeLaunches.delete(active.launchId);
      // Held until the directory is gone, so a reconnect mid-upload cannot
      // sweep the outputs this block is still reading.
      finishingRuns.set(frame.launch_id, frame.run_id);

      let diff: string | null = null;
      let gitAfter: Awaited<ReturnType<typeof captureGitHead>> = null;
      try {
        const readAfter=personalRead&&!observing?await captureReadOnlyBasis(readBasis,commonGit).catch(error=>{log(`Read-only exit basis unavailable: ${String(error)}`);return null;}):null;
        diff = observing?null:personalRead?(baselineTree&&readAfter?(baselineTree===readAfter?'':'External workspace change during read-only review'):null):await captureWorkspaceDiff(directory, baselineTree).catch((error: unknown) => {
          log(`run ${frame.run_id}: diff capture failed: ${error instanceof Error ? error.message : String(error)}`);
          return null;
        });
        // Where the checkout stands now, so the control plane can tell a HEAD
        // this Run moved from one somebody else moved. Not for a Task
        // worktree: its HEAD is the Task branch, never the Location's.
        gitAfter = inTaskWorktree || observing ? null : await captureGitHead(directory).catch(() => null);
        // Its sweep counts a day from the Run's end, not its start.
        if (taskWorktree) {
          await touchTaskRecord(taskWorktree, executionRef?workspaceRunKey(frame.run_id,executionRef,taskWorktree.launchSequence):frame.run_id).catch((error: unknown) => {
            log(`run ${frame.run_id}: task worktree record update failed: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      } finally {
        // Once the diff and HEAD are read the directory is the next writer's;
        // nothing after this reads it. In a `finally` so no path keeps it.
        releaseHeldLeases(frame, hold);
      }
      let deliveryFailed = false;
      let failedDiff: Parameters<typeof uploadRunDiff>[3] | null = null;
      let outputFailed = false;
      let unconfirmedDiff = false;
      let unconfirmedOutputs: string[] = [];
      let outputFileCount = 0;
      let outputFiles: Awaited<ReturnType<typeof collectOutputFiles>> | null = null;
      try {
        if ((!reviewRef || namespaceReady) && (diff !== null || gitAfter)) {
          failedDiff = {
            launch_id: frame.launch_id,
            diff,
            truncated: false,
            ...(gitBefore ? { git_before: gitBefore } : {}),
            ...(gitAfter ? { git_after: gitAfter } : {}),
            // The version a review read: the whole directory as it started.
            ...(!taskWorktree && baselineTree && /^[0-9a-f]{40,64}$/.test(baselineTree) ? { workspace_tree_before: baselineTree } : {}),
          };
          const diffUpload = failedDiff;
          const outcome = await deliverWithRetry(() => uploadRunDiff(config.server_url, config.token, frame.run_id, diffUpload));
          if (outcome.kind !== "delivered") throw new Error(outcome.kind === "refused" ? `refused (${outcome.reason})` : outcome.error);
          // Landed, but kept here until its receipt says the whole diff was
          // stored (a truncated or unconfirmed diff is still only here).
          if (diffConfirmed(diffUpload, outcome.receipt)) failedDiff = null;
          else {
            unconfirmedDiff = true;
            log(`run ${frame.run_id}: diff upload landed without confirming the whole diff was kept; keeping a recovery copy`);
          }
        }
      } catch (error) {
        deliveryFailed = true;
        log(`run ${frame.run_id}: diff upload failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        outputFiles = await collectOutputFiles(outputsDir);
        const files = outputFiles;
        // Retried here, while the attempt is still open, for a transient
        // failure only (`deliveryRecovery.ts`).
        const outcome = await deliverWithRetry(() => uploadRunOutputs(config.server_url, config.token, frame.run_id, { launch_id: frame.launch_id, files }));
        if (outcome.kind !== "delivered") throw new Error(outcome.kind === "refused" ? `refused (${outcome.reason})` : outcome.error);
        // Every file the directory holds, not just what was collected: the
        // collector leaves out what it cannot send, and the control plane may
        // skip some. Those, and everything without a receipt naming it, are
        // still only here.
        // Each is compared by its exact path and current bytes with the
        // digest the control plane computed from what it stored.
        const keptFiles = await listOutputFiles(outputsDir);
        outputFileCount = keptFiles.length;
        unconfirmedOutputs = await unconfirmedFiles(keptFiles, outcome.receipt);
        if (unconfirmedOutputs.length > 0) log(`run ${frame.run_id}: ${unconfirmedOutputs.length} output file(s) not confirmed kept; keeping a recovery copy`);
      } catch (error) {
        deliveryFailed = outputFailed = true;
        log(`run ${frame.run_id}: output upload failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      // The whole directory: its work surface carried this run's Skill. The
      // run id does come back — a supervisor retry reuses it within seconds —
      // and when a newer attempt already owns it, its work surface is in this
      // same directory, so this attempt leaves the cleanup to that one. A
      // failure here must not swallow the `complete` frame or pin the run id
      // in `finishingRuns` for this daemon's lifetime.
      const superseded = activeRuns.has(frame.run_id) || isLaunching(frame.run_id);
      const keptForRecovery = runKeptForRecovery(frame.run_id);
      let recoveryFailed = false;
      const keepOutputs = outputFailed || unconfirmedOutputs.length > 0;
      if (deliveryFailed || unconfirmedDiff || keepOutputs) {
        try {
          const recoveryRoot = deliveryRecoveryRoot();
          await mkdir(recoveryRoot, { recursive: true, mode: 0o700 });
          const recovery = await mkdtemp(join(recoveryRoot, "attempt-"));
          await saveRecoveryReceipt(recovery, { run_id: frame.run_id, launch_id: frame.launch_id, diff: failedDiff, files: outputFailed ? outputFiles : null });
          if (keepOutputs && !activeRuns.has(frame.run_id) && !isLaunching(frame.run_id)) {
            await rename(outputsDir, join(recovery, "outputs")).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
            });
            await fsyncDirectory(recovery);
            await fsyncDirectory(runDir(frame.run_id));
          }
          // Everything that failed is delivered again by the recovery pass.
          // What landed unconfirmed would only be answered the same way, so
          // it is judged now and kept, not retried.
          const verdict = deliveryFailed ? null : recoveryVerdict({ state: "unconfirmed", reasons: ["not_confirmed"],
            pendingDiff: unconfirmedDiff, pendingFiles: unconfirmedOutputs, outputFiles: outputFileCount, now: Date.now() });
          if (verdict) await writeJsonDurable(join(recovery, "verdict.json"), verdict);
          log(`run ${frame.run_id}: delivery recovery data saved in ${recovery}`);
        } catch (error) {
          recoveryFailed = true;
          log(`run ${frame.run_id}: could not preserve delivery recovery data: ${String(error)}`);
        }
      }
      if (superseded || activeRuns.has(frame.run_id) || isLaunching(frame.run_id)) {
        log(`run ${frame.run_id}: a newer attempt owns the run directory; leaving it in place`);
      } else if (recoveryFailed) {
        log(`run ${frame.run_id}: leaving the run directory after failed delivery recovery`);
      } else if (keptForRecovery) {
        log(`run ${frame.run_id}: an earlier attempt's directory is kept for recovery; leaving it in place`);
      } else {
        await rm(runDir(frame.run_id), { recursive: true, force: true }).catch((error: unknown) => {
          log(`run ${frame.run_id}: run directory cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      finishingRuns.delete(frame.launch_id);
      // Read before revoking, and revoked here rather than on the child's exit:
      // a connection opened just before the process ended is still this Run's.
      // Not revoked at all when a newer attempt owns the id — the same
      // condition the run directory uses above. This close handler runs after
      // seconds of diff capture and upload, by which time a supervisor retry
      // may already hold the grant, and revoking then would 407 every request
      // the live attempt makes.
      const egress = runEgressLog(frame.run_id);
      // A superseded attempt keeps the grant (the live one holds it now) but
      // still gives up its entries, or the retry would report them again.
      if (superseded) egressProxy?.clearLog(frame.run_id);
      else revokeRunEgress(frame.run_id);
      const exitCode = code ?? 1;
      const launchError = reviewRef && !namespaceReady && !active.timedOut && !active.terminationRequested
        ? "execution_workspace_review_namespace_unavailable"
        : launchFailureMessage({ namespaceReady, timedOut: active.timedOut,
          terminationRequested: active.terminationRequested, exitCode, stderrTail });
      // A Task worktree stays: verification runs in it next, and
      // `task_run_settle` commits and removes it.
      complete({
        exit_code: deliveryFailed ? 1 : exitCode,
        timed_out: active.timedOut,
        ...(reapedAfterEof && !deliveryFailed ? { eof_reaped: true } : {}),
        ...(executionTimeZone.length <= 128 ? { time_zone: executionTimeZone } : {}),
        ...(nativeRuntimeVersion ? { native_runtime_version: nativeRuntimeVersion } : {}),
        ...(egress.length > 0 ? { egress } : {}),
        ...(taskWorktree && !executionRef ? { task_worktree: { branch: taskWorktree.branch, start_commit: taskWorktree.startCommit } } : {}),
        ...(taskWorktree && executionRef ? {execution_workspace:{id:executionRef.id,generation:executionRef.generation,workspace_location_id:taskWorktree.locationId,branch:taskWorktree.branch,start_commit:taskWorktree.startCommit,target_ref:taskWorktree.targetRef??executionRef.target_ref??null,baseline_kind:taskWorktree.baselineKind as "committed"|"snapshot"|undefined,snapshot_head:taskWorktree.snapshotHead??null,baseline_tree:taskWorktree.baselineTree??null,launch_sequence:taskWorktree.launchSequence,first_launch:taskWorktree.firstLaunch}}:{}),
        error: deliveryFailed ? "Run output or diff delivery failed; check the Host recovery log."
          : reapedAfterEof ? null : launchError,
      });
    })().catch(error=>{
      log(`Run exit bookkeeping failed: ${String(error)}`);
      // Unconfirmed processes keep everything they hold, here as above.
      if (groupSettled) releaseHeldLeases(frame,hold);
      else unsettledRuns.set(frame.launch_id, { runId: frame.run_id, runtimeKey: active.runtimeKey, pgid: child.pid ?? null });
      finishingRuns.delete(frame.launch_id);
      if(activeRuns.get(frame.run_id)===active)activeRuns.delete(frame.run_id);
      if(activeLaunches.get(frame.launch_id)?.active===active)activeLaunches.delete(frame.launch_id);
      if(groupSettled&&!activeRuns.has(frame.run_id)&&!isLaunching(frame.run_id))revokeRunEgress(frame.run_id);
      try{complete({exit_code:1,timed_out:active.timedOut,error:'Host exit bookkeeping failed; inspect local Host log.'});}catch(sendError){log(`Completion transport unavailable: ${String(sendError)}`);}
    });
  });
}

export function handleTerminate(frame: TerminateFrame, log: (line: string) => void = () => {}, send?: (frame: HostDaemonFrame) => void): void {
  // A stop that names its attempt reaches only that attempt; one that does not
  // reaches every attempt of the run, queued and running alike.
  let found = false;
  // One without a process to signal is taken out of the queue it is in, and
  // from then on neither waits nor spawns.
  for (const attempt of launchAttempts.values()) {
    if (attempt.runId !== frame.run_id || (frame.launch_id && attempt.launchId !== frame.launch_id)) continue;
    found = true;
    attempt.stop();
  }
  for (const { runId, active } of activeLaunches.values()) {
    if (runId !== frame.run_id || (frame.launch_id && active.launchId !== frame.launch_id)) continue;
    found = true;
    active.terminationRequested = true;
    terminateWithEscalation(active.child, frame.force === true, log);
  }
  // A daemon restart may already have removed this attempt. Confirm absence
  // only for an exact nonce, and never while its exit cleanup still holds leases.
  if (!found && frame.launch_id && finishingRuns.get(frame.launch_id) !== frame.run_id) {
    send?.({ type: "complete", run_id: frame.run_id, launch_id: frame.launch_id,
      exit_code: 1, timed_out: false, error: "This Run attempt is no longer present on this host." });
  }
}

/** Writes a `stdin` frame's value to the run's child process, translating the cwd placeholder first. */
export function handleStdin(frame: StdinFrame): void {
  const active = activeRuns.get(frame.run_id);
  if (!active) return;
  active.child.stdin?.write(substituteAcpInput(frame.value, active.placeholders, active.inputResourcePaths, active.toolBridgeDirectory));
}

/** Ends the run's child process stdin, mirroring the default (non-`keep_stdin_open`) behavior in `handleLaunch`. */
export function handleStdinClose(frame: StdinCloseFrame, log: (line: string) => void = () => {}): void {
  const active = activeRuns.get(frame.run_id);
  if (!active || (frame.launch_id && frame.launch_id !== active.launchId)) return;
  active.child.stdin?.end();
  // The new controller gives the nonce when it closes a Cursor ACP turn.
  // Older EOF frames still close the pipe, and an active prompt has no timer.
  if (!frame.launch_id || active.runtimeKey !== "acp_cursor" || active.cursorEof || active.terminationRequested) return;
  const eof = {
    signalled: false,
    timer: setTimeout(() => {
      if (activeRuns.get(frame.run_id) !== active || active.terminationRequested || active.timedOut
        || active.child.exitCode !== null || active.child.signalCode !== null) return;
      log(`run ${frame.run_id}: Cursor ACP did not exit after stdin closed; stopping its process group`);
      terminateWithEscalation(active.child, false, log, () => { eof.signalled = true; });
    }, CURSOR_EOF_GRACE_MS),
  };
  eof.timer.unref?.();
  active.cursorEof = eof;
}

const CURSOR_EOF_GRACE_MS = 5_000;
const KILL_ESCALATION_GRACE_MS = 5000;

/**
 * A CLI that ignores SIGTERM (or a process group SIGTERM that failed to
 * reach a wayward child) would otherwise run forever with nothing watching
 * it — this is the daemon's only backstop, since the server's own timeout
 * needs the WS connection up to deliver a forced-terminate frame at all.
 * Force-terminate skips straight to SIGKILL; a graceful one escalates only
 * if the process is still alive after the grace window.
 */
function terminateWithEscalation(child: ChildProcess, force: boolean, log: (line: string) => void, onSignal?: () => void): void {
  const sent = killProcessGroup(child, force ? "SIGKILL" : "SIGTERM");
  if (sent) onSignal?.();
  else log(`could not signal process group for pid ${child.pid ?? "unknown"}`);
  if (force) return;
  const timer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    log(`process for pid ${child.pid ?? "unknown"} ignored SIGTERM after ${KILL_ESCALATION_GRACE_MS}ms — escalating to SIGKILL`);
    if (killProcessGroup(child, "SIGKILL")) onSignal?.();
    else log(`could not deliver escalated SIGKILL for pid ${child.pid ?? "unknown"}`);
  }, KILL_ESCALATION_GRACE_MS);
  timer.unref?.();
}
