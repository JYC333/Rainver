import {commandAttachmentMounts,identifyWorkspaceAttachments,type IdentifiedAttachment} from './workspaceAttachments.js';
import { workspaceWorktreeKey } from "./worktreeIdentity.js";
import {sendReadOnlyIpcFilter} from './readOnlyIpc.js';
import {needsReadOnlyNamespace,probeReadOnlyWorkspace,readOnlyBinary,assertReadOnlyBinds,workspaceGitDirectory} from './readOnlyWorkspace.js';
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { isOwnInstallation, type HostLaunchIsolation } from "@rainver/protocol";
import { configDir, requireConfig, type HostTrustMode } from "./config.js";
import { buildStrictNamespaceCommand, onNamespaceReport } from "./strictNamespace.js";
import { isRuntimeKeyBeingReplaced, daemonRuntimeRoot, withRuntimeKeyHeld, managedToolTreeForLaunch, registrationRevoked, REGISTRATION_REVOKED_ERROR, resolveAcpLaunch, strictBindsForRun } from "./execution.js";
import { OWN_INSTALLATION, readToolManifestSync } from "./tools.js";
import { ensureManagedWorkspace, type ManagedWorkspaceContainer } from "./managedWorkspaces.js";
import { commandLocation, confirmCommandPlaces, findCommandPlaces, type CommandPlace, type CommandPlaces, type HeldLocation } from "./commandPlace.js";
import { enterLocations } from "./locationLease.js";
import { identifyLocation, registeredWorkspaces } from "./locationPlace.js";
import { killProcessGroup, settleProcessGroup } from "./processGroup.js";
import { holdRepositories } from "./repositoryGate.js";
import { taskLeaseKey, useTaskWorktrees } from "./taskWorktree.js";

/**
 * A fixed command the control plane runs in a workspace on this host.
 *
 * The Verification Engine asks a question about a workspace — did the tests
 * pass — on the host that holds that workspace, including a paired one.
 *
 * It is not a `launch`: no runtime, no session, no provider binding, no work
 * surface, and one answer instead of a stream.
 *
 * A strict host still wraps every command in a namespace: a question about a
 * Run's workspace has no more right to the machine than the Run did. A trusted
 * host runs it natively, unless `isolation.sandbox_mode` is `read_only` or a
 * resolved attachment is `read`. That command gets a namespace there too, or an
 * error when the host cannot provide one, never a native run. Where there is a
 * namespace, a request without `isolation` has a writable workspace and no
 * network.
 */
interface CommandRunRequest {
  request_id: string;
  workspace?: { kind: "location"; workspace_location_id?: string; workspace_relative_path?: string; execution_workspace?: import("@rainver/protocol").ExecutionWorkspaceRef; worktree?: { task_id: string; merge_id?: string } } | { kind: "managed"; agent_id?: string; container?: ManagedWorkspaceContainer };
  workspace_location_id?: string;
  run_id?: string;
  scratch_workspace?: boolean;
  runtime_key?: string;
  installation?: string;
  /** A managed runtime whose tree is visible to this direct command, without changing its argv. */
  runtime_tree_key?: string;
  runtime_installation?: string;
  command: string[];
  stdin?: string | null;
  report_entries?: boolean;
  timeout_seconds: number;
  isolation?: HostLaunchIsolation;
  workspace_access?:import("@rainver/protocol").HostLaunchWorkspaceAccess[];
}

interface CommandRunResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  error: string | null;
  entries?: string[];
}

/**
 * Output is bounded because nothing downstream streams it: a recipe that
 * prints a gigabyte would otherwise be held whole in memory here and then
 * again in the frame. A command that prints more is stopped (`followCommand`).
 */
const MAX_OUTPUT_BYTES = 256 * 1024;
/** The server knows it: such a command ran, and did not pass (`hostCommandExecutor.ts`). */
const COMMAND_OUTPUT_LIMIT_EXCEEDED = "command_output_limit_exceeded";
/** The command was never executed. What the namespace's setup wrote is in the answer's output. */
const NAMESPACE_NOT_BUILT = "This command's isolation namespace failed to start.";

/** The command is not started, or did not get to run. */
const refused = (error: string): CommandRunResult => ({ exit_code: 1, stdout: "", stderr: "", timed_out: false, error });
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Where a command runs that names no Location. The control plane names a
 * Location or a managed container and never a path (B64), the same as a launch.
 */
async function ownPlace(request: CommandRunRequest, scratch: string): Promise<CommandPlace> {
  const own = async (path: string): Promise<CommandPlace> => ({ path, directory: path, gitCommonDir: await workspaceGitDirectory(path), worktree: null });
  // A question about an installed copy rather than about anyone's work gets a
  // directory of its own, removed with the request.
  if (request.scratch_workspace) {
    await mkdir(scratch, { recursive: true, mode: 0o700 });
    return own(scratch);
  }
  if (request.workspace?.kind === "managed") {
    if (!request.workspace.agent_id || !request.workspace.container) {
      throw new Error("managed command workspace is incomplete");
    }
    return own(await ensureManagedWorkspace(request.workspace.agent_id, request.workspace.container));
  }
  throw new Error("command_run names no workspace");
}

/** One path segment, the same shape a run id is held to and for the same reason. */
const REQUEST_ID_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;

/**
 * The runtime a request names for its tree alone (`runtime_tree_key`), when
 * this command's namespace binds that tree. A native command, `own` and an
 * incomplete binding have none bound, so a replacement of the runtime they
 * name neither waits for them nor refuses them.
 */
function boundRuntimeKey(request: CommandRunRequest, trust: HostTrustMode): string | undefined {
  const namespaced = trust === "strict" || needsReadOnlyNamespace(request);
  return namespaced && managedToolTreeForLaunch(request.runtime_tree_key, request.runtime_installation)
    ? request.runtime_tree_key
    : undefined;
}

export async function runHostCommand(
  request: CommandRunRequest,
  log: (line: string) => void = () => {},
): Promise<CommandRunResult> {
  // Held for the whole command, not merely checked at the door: a verification
  // recipe runs for minutes and is in neither run registry. Do not report the
  // drain quiet. A replacement would delete the tree it is executing from, or
  // the one its namespace binds. A command about a Task or a workspace keeps its
  // worktree as it is for as long: a launch waits to prepare it, and the sweep
  // and a settle leave it alone.
  const location = commandLocation(request);
  const access = request.workspace_access ?? [];
  const { trust } = await requireConfig();
  const boundKey = boundRuntimeKey(request, trust);
  const releases: Array<() => void> = [];
  try {
    // A command in a Location (its checkout or a worktree) waits out a branch
    // alignment of it and keeps a new one out while it runs.
    releases.push(await enterLocations([...(location ? [location.workspace_location_id] : []), ...access.map((a) => a.workspace_location_id)]));
    // And its repositories by canonical identity (`repositoryGate.ts`), however
    // the Location was registered: an alignment reached through another Location
    // of the same repository is waited out too, and a quarantined one refuses.
    // Found once it is let in, from what is registered by then: where it runs is
    // held to this one look (`commandPlace.ts`), as each attachment is to its own.
    const workspaces = await registeredWorkspaces();
    const [place, attached] = await Promise.all([
      location ? identifyLocation(location, workspaces) : null,
      identifyWorkspaceAttachments(access, workspaces),
    ]);
    // A revocation cancels the waits for a repository that have begun (`cancelAllLeaseWaits`). One that has not must
    // not begin after it. Do not await anything between this and `holdRepositories`.
    if (registrationRevoked.aborted) return refused(REGISTRATION_REVOKED_ERROR);
    if (attached.refused) return refused(attached.refused);
    const repositories = await holdRepositories([place?.repository, ...attached.attachments.map((a) => a.repository)]);
    if ("refused" in repositories) return refused(repositories.refused);
    releases.push(repositories.release);
    // Before any worktree is looked for: one that is just being prepared is waited for, and so is one that is being
    // removed. Only a revocation cancels that wait, so as above for one that has not begun.
    if (registrationRevoked.aborted) return refused(REGISTRATION_REVOKED_ERROR);
    const worktrees = await useTaskWorktrees([
      ...access.flatMap(({ workspace_location_id, execution_workspace: ref }) => ref ? [taskLeaseKey(workspace_location_id, workspaceWorktreeKey(ref))] : []),
      ...(location?.worktree ? [taskLeaseKey(location.workspace_location_id, location.worktree.key)] : []),
    ]);
    if (!worktrees) return refused(REGISTRATION_REVOKED_ERROR);
    releases.push(worktrees);
    const held = location && place && { location, place };
    return await withRuntimeKeyHeld(request.runtime_key, () => withRuntimeKeyHeld(boundKey, () => runHostCommandInner(request, trust, boundKey, held, attached.attachments, log)));
  } finally {
    for (const release of releases.reverse()) release();
  }
}

async function runHostCommandInner(
  request: CommandRunRequest,
  trust: HostTrustMode,
  boundKey: string | undefined,
  /** The workspace's own Location, whose repository is held; null when it names none. */
  held: HeldLocation | null,
  /** The attachments, each with the repository held for it. */
  attached: readonly IdentifiedAttachment[],
  log: (line: string) => void,
): Promise<CommandRunResult> {
  if (!REQUEST_ID_SEGMENT.test(request.request_id)) {
    // `join` would turn `../..` into a real parent directory that `resolve()`
    // then considers perfectly normal — and in strict mode that directory
    // becomes a read-write bind. The same guard the run directory already has.
    return refused(`command request id is not a usable directory name: ${request.request_id}`);
  }
  // A verification recipe launches the same copy a Run does, or has its tree
  // bound, and it is in neither run registry — so the drain cannot see it and
  // the closed door has to. Refused, not queued: the caller is waiting on an
  // HTTP request.
  const replaced = [request.runtime_key, boundKey].find(isRuntimeKeyBeingReplaced);
  if (replaced) return refused(`${replaced} is being upgraded on this host; retry in a moment.`);
  const scratch = join(configDir(), "commands", request.request_id);
  const personalRead = trust !== "strict" && needsReadOnlyNamespace(request);
  const strict = trust === "strict" || personalRead;
  /** A revocation comes before anything else that keeps it from starting; it may well be the reason. */
  const notStarted = (error: string) => refused(registrationRevoked.aborted ? REGISTRATION_REVOKED_ERROR : error);
  try {
    // A Task Run that worked in its Task's worktree left its change there, not
    // in the checkout; a question about it is asked where it is.
    const found = await findCommandPlaces(held, attached, () => ownPlace(request, scratch));
    if ("refused" in found) return notStarted(found.refused);

    // Either a command on PATH, or the installed copy of an adapter with these
    // as its arguments — the executable then comes from the manifest the daemon
    // itself wrote, never from the frame.
    let resolved: { command: string; args: string[]; env: Record<string, string> };
    let tool: ReturnType<typeof readToolManifestSync> = null;
    let runtimeTool: ReturnType<typeof readToolManifestSync> = null;
    const runtimeBindingRequested = Boolean(request.runtime_tree_key || request.runtime_installation);
    try {
      const [first, ...rest] = request.command;
      if (request.runtime_key) {
        const installation = request.installation ?? OWN_INSTALLATION;
        // The manifest's own `env` is not optional decoration: for a managed copy
        // it carries `HOME`, which is that copy's login home. Dropping it ran the
        // copy as though it had never been logged in.
        resolved = resolveAcpLaunch(request.runtime_key, request.command, installation, request.runtime_key);
        tool = isOwnInstallation(installation) ? null : readToolManifestSync(request.runtime_key, installation);
      } else {
        resolved = { command: first!, args: rest, env: {} };
      }
      if (request.runtime_tree_key || request.runtime_installation) {
        if (!request.runtime_tree_key || !request.runtime_installation) {
          throw new Error("Managed runtime binding requires both runtime key and installation.");
        }
        runtimeTool = isOwnInstallation(request.runtime_installation)
          ? null
          : readToolManifestSync(request.runtime_tree_key, request.runtime_installation);
        if (!isOwnInstallation(request.runtime_installation) && !runtimeTool) {
          throw new Error(`This daemon does not have ${request.runtime_tree_key} ${request.runtime_installation} installed.`);
        }
      }
    } catch (error) {
      return notStarted(messageOf(error));
    }
    let spawnCommand = resolved.command;
    let spawnArgs = resolved.args;
    // A fixed, minimal environment either way. A verification recipe is not an
    // Agent run: it carries no credential, no provider and no tool token, so
    // there is nothing for the machine's environment to contribute and every
    // reason for it not to.
    // HOME is the request's own scratch directory, never the workspace: a probe
    // or a recipe that writes caches belongs in a directory that is removed with
    // it, not in someone's checkout. A managed copy's manifest `HOME` overrides
    // it. A managed copy's login lives in that manifest `HOME`.
    let spawnEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: scratch,
      LANG: "C.UTF-8",
      ...resolved.env,
    };
    if (personalRead && !(await probeReadOnlyWorkspace()).supported) return notStarted("Read-only workspace requires Linux bubblewrap mount/PID namespace support on this Host");
    try {
      await mkdir(scratch, { recursive: true, mode: 0o700 });
      // The last wait. A Location, a worktree or the Host's registration may have
      // changed while the command waited or was prepared; where it runs, what it is
      // told of its attachments and what is mounted come from this look. Do not
      // await anything between this and `followCommand`, which listens for a
      // revocation from then on.
      let places: CommandPlaces | { refused: string };
      try { places = await confirmCommandPlaces(held, attached, found); } catch (error) { return notStarted(messageOf(error)); }
      if (registrationRevoked.aborted) return refused(REGISTRATION_REVOKED_ERROR);
      if ("refused" in places) return refused(places.refused);
      const place = places.own, attachments = commandAttachmentMounts(places.attachments);
      if (attachments.entries.length) spawnEnv.RAINVER_WORKSPACE_ACCESS = JSON.stringify(attachments.entries);
      const own = request.isolation?.sandbox_mode === "read_only" ? "read_only" as const : "read_write" as const;
      const isolated = held?.location.worktree?.isolated ? place.worktree : null;
      // In a checkout only a paired Host's read-only namespace mounts it by itself.
      const gitCommonDir = place.worktree || personalRead ? place.gitCommonDir : null;
      if (personalRead) {
        try {
          assertReadOnlyBinds([...(own === "read_only" ? [place.directory] : []), ...attachments.entries.filter((a) => a.access_mode === "read").map((a) => a.path)], [{ path: scratch, access: "read_write" }]);
        } catch (error) {
          log(`Read-only command preparation failed: ${String(error)}`);
          return refused("Read-only workspace preparation failed; inspect local Host log.");
        }
      }
      if (strict) {
        // A verification command remains a direct command even when its Run
        // uses a managed runtime. The runtime identity is a namespace input,
        // not the command selector used by resolveAcpLaunch above.
        const namespaceTool = runtimeBindingRequested ? runtimeTool : tool;
        const namespaceRuntimeKey = runtimeBindingRequested ? request.runtime_tree_key : request.runtime_key;
        const namespaceInstallation = runtimeBindingRequested ? request.runtime_installation : request.installation;
        const namespace = buildStrictNamespaceCommand({
          command: resolved.command,
          args: resolved.args,
          cwd: place.path,
          home: scratch,
          binds: strictBindsForRun({
            runDir: scratch,
            profileDir: null,
            // A managed copy lives under the daemon's own config directory, not
            // under its install root, so the namespace has neither the
            // executable nor its login home unless the tree is bound in. A
            // verification command names a runtime for its tree alone: it runs
            // code the Agent wrote and returns the output, so no login.
            loginHome: runtimeBindingRequested ? null : namespaceTool?.home ?? null,
            toolTree: namespaceTool ? managedToolTreeForLaunch(namespaceRuntimeKey, namespaceInstallation) : null,
            runtimeRoot: daemonRuntimeRoot(undefined, personalRead ? spawnEnv : null),
            // A Task worktree's history is in the repository's git directory,
            // outside the worktree; git inside the namespace needs it. Bound as
            // the workspace itself is, but only to read for an execution
            // workspace, which has its own entry there to write.
            workspaceBinds: [
              // At the path the command is told, the directory that was found there and no other.
              { path: place.path, source: place.directory, access: own },
              ...(isolated ? [{ path: isolated.root, access: own }] : []),
              ...[...attachments.entries, ...attachments.binds].map((a) => ({ path: a.path, access: a.access_mode === "read" ? "read_only" as const : "read_write" as const })),
              ...(gitCommonDir ? [{ path: gitCommonDir, access: isolated ? "read_only" as const : own }] : []),
              ...(isolated ? [{ path: isolated.entry, access: own }] : []),
            ],
          }),
          // Read-write because a verification recipe builds and tests; no
          // network because it has no upstream to reach — the recipe's inputs
          // are the workspace, and a build that wants the Internet is a
          // dependency problem, not something to open a hole for.
          isolation: request.isolation ?? { sandbox_mode: "read_write", egress_profile: "none" },
          env: spawnEnv,
        });
        spawnCommand = personalRead?readOnlyBinary():namespace.command;
        spawnArgs = personalRead?["--seccomp","4",...namespace.args]:namespace.args;
        spawnEnv = namespace.env;
      }
      // A namespace takes a fourth stream: it reports readiness on fd 3 before
      // `exec` (`followCommand` reads it), and without a descriptor there the
      // redirection fails and its error lands in the command's own stderr —
      // which a verifier records as evidence and the credential-leakage probe
      // scans. `personalRead` also takes its seccomp filter on fd 4.
      const child = spawn(spawnCommand, spawnArgs, {
        cwd: place.directory,
        env: spawnEnv,
        stdio: personalRead ? ["pipe", "pipe", "pipe", "pipe", "pipe"] : strict ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
        detached: true,
      });
      if (personalRead) sendReadOnlyIpcFilter(child, (error) => log(`Local IPC filter pipe closed: ${String(error)}`));
      // As for a Run: a command killed before it has read its whole stdin fails
      // this write (EPIPE), and unheard that ends the daemon.
      child.stdin?.on("error", (error) => log(`command ${request.request_id}: stdin write failed: ${error.message}`));
      if (request.stdin) child.stdin?.write(request.stdin);
      child.stdin?.end();
      const result = await followCommand(child, strict, request.timeout_seconds * 1000, (line) => log(`command ${request.request_id}: ${line}`));
      // Of the directory it ran in, wherever its Location leads by now.
      const entries = request.report_entries
        ? await readdir(place.directory).catch(() => [] as string[])
        : undefined;
      return { ...result, ...(entries ? { entries } : {}) };
    } catch (error) {
      return notStarted(personalRead ? "Read-only command preparation failed; inspect local Host log." : `Could not run this command in an isolated namespace: ${messageOf(error)}`);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch((error: unknown) => {
      log(`command ${request.request_id}: scratch cleanup failed: ${messageOf(error)}`);
    });
  }
}

/** What stops a command or shows that it failed, other than its own exit code. */
type Incident =
  | { kind: "time_limit" | "output_limit" | "revocation" | "namespace_not_built" }
  /** It could not be started or signalled. */
  | { kind: "error"; message: string };

/**
 * What the answer says of the incidents, given in the order they happened. The
 * time limit is `timed_out`, which a command can meet besides anything else. The
 * `error` is the first of the others, except that
 * - too much output from a namespace that was not built is not the command's: it
 *   shows only that the namespace failed; and
 * - neither that failure nor a revocation is the reason once the time limit had
 *   stopped it.
 */
function verdict(incidents: readonly Incident[], built: boolean): Pick<CommandRunResult, "timed_out" | "error"> {
  let timed_out = false;
  let error: string | null = null;
  for (const incident of incidents) {
    if (incident.kind === "time_limit") timed_out = true;
    else if (incident.kind === "error") error ??= incident.message;
    else if (incident.kind === "output_limit" && built) error ??= COMMAND_OUTPUT_LIMIT_EXCEEDED;
    else if (!timed_out) error ??= incident.kind === "revocation" ? REGISTRATION_REVOKED_ERROR : NAMESPACE_NOT_BUILT;
  }
  return { timed_out, error };
}

/**
 * Follows a started command until it is over, and stops it when it must. It only
 * records what happens, in that order; `verdict` says what that means, once it
 * is over. Before that it is not known: the namespace reports on a stream of its
 * own, so that it is built may be read after what the command printed, and after
 * what stopped it.
 *
 * A revocation closes the record: nothing that happens after it counts. What the
 * namespace had reported still does, whenever it is read.
 *
 * It is over once nothing of its process group runs any more. Until that is
 * confirmed there is no answer.
 */
function followCommand(child: ChildProcess, namespaced: boolean, timeoutMs: number, log: (line: string) => void): Promise<Omit<CommandRunResult, "entries">> {
  return new Promise((resolve) => {
    const incidents: Incident[] = [];
    let revoked = false;
    const record = (incident: Incident) => { if (!revoked) incidents.push(incident); };
    const stopFor = (incident: Incident) => {
      if (revoked) return;
      record(incident);
      // Before the signal, which can fail: that comes after the revocation.
      revoked = incident.kind === "revocation";
      killProcessGroup(child, "SIGKILL");
    };

    const timer = setTimeout(() => stopFor({ kind: "time_limit" }), timeoutMs);
    timer.unref?.();
    const stopForRevocation = () => {
      log("terminating because this host was revoked");
      stopFor({ kind: "revocation" });
    };
    registrationRevoked.addEventListener("abort", stopForRevocation);

    let built = !namespaced;
    if (namespaced) onNamespaceReport(child, (report) => {
      built = report;
      // Whatever says something else there is not the namespace that was asked for.
      if (!built) stopFor({ kind: "namespace_not_built" });
    });

    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    // Read for as long as it comes, also after a stop, and kept only up to the limit.
    const capture = (chunk: Buffer, errorStream: boolean) => {
      const wasWithin = outputBytes <= MAX_OUTPUT_BYTES;
      outputBytes += chunk.length;
      if (outputBytes <= MAX_OUTPUT_BYTES) {
        if (errorStream) stderr += chunk.toString("utf8");
        else stdout += chunk.toString("utf8");
      } else if (wasWithin) {
        stopFor({ kind: "output_limit" });
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => capture(chunk, false));
    child.stderr?.on("data", (chunk: Buffer) => capture(chunk, true));

    // Not its end: `close` follows a failed start too, and a command that could not be signalled still runs.
    child.on("error", (error) => record({ kind: "error", message: error.message }));
    child.on("close", (code) => {
      // It ended in time. How long the rest takes does not count.
      clearTimeout(timer);
      // Only now is it certain that no report comes: all that was said on fd 3 has been read.
      if (!built) record({ kind: "namespace_not_built" });
      // `close` does not wait for a background process with redirected output. What is left of the process group is
      // ended as after a Run. Until then the command keeps what it holds, and a revocation still stops it, whatever
      // its main process exited with.
      settleProcessGroup(child, log).then(() => {
        registrationRevoked.removeEventListener("abort", stopForRevocation);
        const { timed_out, error } = verdict(incidents, built);
        resolve({ exit_code: error ? 1 : code ?? 1, stdout, stderr, timed_out, error });
      }, (error: unknown) => {
        // As for a Run, not confirmed gone is not gone: it keeps what it holds. Whoever asked has a limit of its own.
        log(`could not confirm that its remaining processes stopped; keeping what it holds: ${messageOf(error)}`);
      });
    });
  });
}
