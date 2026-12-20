import {workspaceScopedCwd} from './workspaceScope.js';
import {existingWorkspaceAttachments} from './workspaceAttachments.js';
import { workspaceWorktreeKey } from "./worktreeIdentity.js";
import {readOnlyIpcFilter} from './readOnlyIpc.js';
import {probeReadOnlyWorkspace,readOnlyBinary,assertReadOnlyBinds,workspaceGitDirectory} from './readOnlyWorkspace.js';
import { spawn } from "node:child_process";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { HostLaunchIsolation } from "@rainver/protocol";
import { configDir, requireConfig, workspacesRoot } from "./config.js";
import { buildStrictNamespaceCommand } from "./strictNamespace.js";
import { isRuntimeKeyBeingReplaced, daemonRuntimeRoot, withRuntimeKeyHeld, managedToolTreeForLaunch, resolveAcpLaunch, resolveLocationCwd, launchRepositoryDirectories, strictBindsForRun } from "./execution.js";
import { OWN_INSTALLATION, readToolManifestSync } from "./tools.js";
import { ensureManagedWorkspace, type ManagedWorkspaceContainer } from "./managedWorkspaces.js";
import { enterLocations } from "./locationLease.js";
import { holdRepositories } from "./repositoryGate.js";
import { ownEntry,checkLocationRepository,existingTaskWorktree, taskLeaseKey, useTaskWorktree } from "./taskWorktree.js";

/**
 * A fixed command the control plane runs in a workspace on this host.
 *
 * The Verification Engine asks a question about a workspace — did the tests
 * pass — on the host that holds that workspace, including a paired one.
 *
 * It is not a `launch`: no runtime, no session, no provider binding, no work
 * surface, and one answer instead of a stream. A strict host still wraps it in
 * the same namespace a Run gets — a question about a Run's workspace has no
 * more right to the machine than the Run did — while a trusted host runs it
 * natively, exactly as it runs that owner's Runs.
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
 * again in the frame. The tail is what a failing command explains itself with.
 */
const MAX_OUTPUT_BYTES = 256 * 1024;

function boundedTail(value: string): string {
  return value.length > MAX_OUTPUT_BYTES ? value.slice(-MAX_OUTPUT_BYTES) : value;
}

/**
 * Where this command runs. The control plane names a Location or a managed
 * container and never a path (B64), the same as a launch.
 */
async function resolveCwd(request: CommandRunRequest, scratch: string): Promise<{ cwd: string; gitCommonDir: string | null }> {
  // A question about an installed copy rather than about anyone's work gets a
  // directory of its own, removed with the request.
  if (request.scratch_workspace) {
    await mkdir(scratch, { recursive: true, mode: 0o700 });
    return { cwd: scratch, gitCommonDir: null };
  }
  if (request.workspace?.kind === "managed") {
    if (!request.workspace.agent_id || !request.workspace.container) {
      throw new Error("managed command workspace is incomplete");
    }
    return { cwd: await ensureManagedWorkspace(request.workspace.agent_id, request.workspace.container), gitCommonDir: null };
  }
  const locationId = request.workspace?.kind === "location"
    ? request.workspace.workspace_location_id
    : request.workspace_location_id;
  if (!locationId) throw new Error("command_run names no workspace");
  const config = await requireConfig();
  const cwd = resolveLocationCwd(
    config.workspaces,
    locationId,
    request.workspace?.kind === "location" ? request.workspace.workspace_relative_path : undefined,
    workspacesRoot(),
  );
  if (!cwd) throw new Error(`This daemon has no local path registered for workspace ${locationId}.`);
  // A Task Run that worked in its Task's worktree left its change there, not
  // in the checkout; a question about it is asked where it is.
  const ref=request.workspace?.kind === "location"?request.workspace.execution_workspace:undefined;
  const taskId = ref?workspaceWorktreeKey(ref):request.workspace?.kind === "location" ? request.workspace.worktree?.task_id : undefined;
  if (taskId) {
    // Throws for a worktree that is there but broken: the command fails
    // rather than checking the person's checkout instead.
    const worktree = await existingTaskWorktree(cwd, locationId, taskId);
    if (worktree) return { cwd: await workspaceScopedCwd(worktree.root,ref?.cwd_subpath), gitCommonDir: worktree.gitCommonDir };
    if(ref)throw new Error("execution_workspace_missing");
  }
  return { cwd, gitCommonDir: null };
}

/** One path segment, the same shape a run id is held to and for the same reason. */
const REQUEST_ID_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;

export async function runHostCommand(
  request: CommandRunRequest,
  log: (line: string) => void = () => {},
): Promise<CommandRunResult> {
  // Held for the whole command, not merely checked at the door: a verification
  // recipe runs for minutes and is in neither run registry. Do not report the
  // drain quiet. A replacement would delete the tree it is executing
  // from. A command in a Task worktree marks it in use for as long, so the
  // sweep and a settle leave it alone.
  const workspace = request.workspace?.kind === "location" ? request.workspace : undefined;
  // A command in a Location (its checkout or a worktree) waits out a branch
  // alignment of it and keeps a new one out while it runs.
  const locationIds = [...(workspace?.workspace_location_id ? [workspace.workspace_location_id] : []), ...(request.workspace_access ?? []).map((a) => a.workspace_location_id)];
  // Resolved from the actual paths (registered or shared-root), attachments
  // with isolated execution workspaces included.
  const workspaces = (await requireConfig()).workspaces;
  const primaryPath = workspace?.workspace_location_id ? resolveLocationCwd(workspaces, workspace.workspace_location_id, workspace.workspace_relative_path, workspacesRoot()) : null;
  const reached = await launchRepositoryDirectories(workspaces, workspacesRoot(), request.workspace_access ?? []);
  const leaveLocations = await enterLocations(locationIds);
  // And its repositories by canonical identity (`repositoryGate.ts`), however
  // the Location was registered: an alignment reached through another Location
  // of the same repository is waited out too, and a quarantined one refuses.
  const repositories = "refused" in reached ? reached : await holdRepositories([primaryPath ? await workspaceGitDirectory(primaryPath) : null, ...reached.dirs]);
  if ("refused" in repositories) {
    leaveLocations();
    return { exit_code: 1, stdout: "", stderr: "", timed_out: false, error: repositories.refused };
  }
  const key=workspace?.execution_workspace?workspaceWorktreeKey(workspace.execution_workspace):workspace?.worktree?.task_id;
  const attachmentReleases=(request.workspace_access??[]).filter(a=>a.execution_workspace).map(a=>useTaskWorktree(taskLeaseKey(a.workspace_location_id,workspaceWorktreeKey(a.execution_workspace!))));
  const release = key && workspace?.workspace_location_id
    ? useTaskWorktree(taskLeaseKey(workspace.workspace_location_id, key))
    : null;
  try {
    return await withRuntimeKeyHeld(request.runtime_key, () => runHostCommandInner(request, log));
  } finally {
    release?.();
    for(const releaseAttachment of attachmentReleases)releaseAttachment();
    repositories.release();
    leaveLocations();
  }
}

async function runHostCommandInner(
  request: CommandRunRequest,
  log: (line: string) => void,
): Promise<CommandRunResult> {
  const config = await requireConfig();
  if (!REQUEST_ID_SEGMENT.test(request.request_id)) {
    // `join` would turn `../..` into a real parent directory that `resolve()`
    // then considers perfectly normal — and in strict mode that directory
    // becomes a read-write bind. The same guard the run directory already has.
    return { exit_code: 1, stdout: "", stderr: "", timed_out: false, error: `command request id is not a usable directory name: ${request.request_id}` };
  }
  // A verification recipe launches the same copy a Run does, and
  // it is in neither run registry — so the drain cannot see it and the closed
  // door has to. Refused, not queued: the caller is waiting on an HTTP request.
  if (isRuntimeKeyBeingReplaced(request.runtime_key)) {
    return {
      exit_code: 1, stdout: "", stderr: "", timed_out: false,
      error: `${request.runtime_key} is being upgraded on this host; retry in a moment.`,
    };
  }
  const scratch = join(configDir(), "commands", request.request_id);
  let cwd: string;
  let gitCommonDir: string | null;
  try {
    ({ cwd, gitCommonDir } = await resolveCwd(request, scratch));
  } catch (error) {
    return { exit_code: 1, stdout: "", stderr: "", timed_out: false, error: error instanceof Error ? error.message : String(error) };
  }

  let attachments:Awaited<ReturnType<typeof existingWorkspaceAttachments>>;
  try{attachments=await existingWorkspaceAttachments(request.workspace_access??[],config.workspaces,workspacesRoot());}catch(error){return {exit_code:1,stdout:"",stderr:"",timed_out:false,error:String(error)};}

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
      tool = installation === OWN_INSTALLATION ? null : readToolManifestSync(request.runtime_key, installation);
    } else {
      resolved = { command: first!, args: rest, env: {} };
    }
    if (request.runtime_tree_key || request.runtime_installation) {
      if (!request.runtime_tree_key || !request.runtime_installation) {
        throw new Error("Managed runtime binding requires both runtime key and installation.");
      }
      runtimeTool = request.runtime_installation === OWN_INSTALLATION
        ? null
        : readToolManifestSync(request.runtime_tree_key, request.runtime_installation);
      if (request.runtime_installation !== OWN_INSTALLATION && !runtimeTool) {
        throw new Error(`This daemon does not have ${request.runtime_tree_key} ${request.runtime_installation} installed.`);
      }
    }
  } catch (error) {
    return { exit_code: 1, stdout: "", stderr: "", timed_out: false, error: error instanceof Error ? error.message : String(error) };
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
    ...(attachments.entries.length?{RAINVER_WORKSPACE_ACCESS:JSON.stringify(attachments.entries)}:{}),
  };
  const personalRead=config.trust!=='strict'&&(request.isolation?.sandbox_mode==='read_only'||attachments.entries.some(a=>a.access_mode==='read'));
  let ownedGitEntry:string|null=null;
  let ownedRoot:string|null=null;
  if(gitCommonDir&&request.workspace?.kind==='location'&&request.workspace.execution_workspace){
    const source=resolveLocationCwd(config.workspaces,request.workspace.workspace_location_id!,request.workspace.workspace_relative_path,workspacesRoot());
    const check=source?await checkLocationRepository(source):null;
    ownedRoot=source?(await existingTaskWorktree(source,request.workspace.workspace_location_id!,workspaceWorktreeKey(request.workspace.execution_workspace)))?.root??null:null;
    ownedGitEntry=check?.kind==='repository'?await ownEntry(check.repo,(await existingTaskWorktree(source!,request.workspace.workspace_location_id!,workspaceWorktreeKey(request.workspace.execution_workspace)))!.root):null;
    if(!ownedGitEntry)return {exit_code:1,stdout:'',stderr:'',timed_out:false,error:'execution_workspace_git_entry_unverified'};
  }
  if(personalRead&&!(await probeReadOnlyWorkspace()).supported)return {exit_code:1,stdout:'',stderr:'',timed_out:false,error:'Read-only workspace requires Linux bubblewrap mount/PID namespace support on this Host'};
  const strict = config.trust === "strict"||personalRead;
  if(personalRead){gitCommonDir??=await workspaceGitDirectory(cwd);try{assertReadOnlyBinds([...(request.isolation?.sandbox_mode==='read_only'?[cwd]:[]),...attachments.entries.filter(a=>a.access_mode==='read').map(a=>a.path)],[{path:scratch,access:'read_write'}]);}catch(error){log(`Read-only command preparation failed: ${String(error)}`);return {exit_code:1,stdout:'',stderr:'',timed_out:false,error:'Read-only workspace preparation failed; inspect local Host log.'};}}
  try {
    await mkdir(scratch, { recursive: true, mode: 0o700 });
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
        cwd,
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
          // the workspace itself is.
          workspaceBinds: [
            ...(ownedRoot?[{path:ownedRoot,access:request.isolation?.sandbox_mode==='read_only'?'read_only' as const:'read_write' as const}]:[]),
            ...attachments.entries.map(a=>({path:a.path,access:a.access_mode==='read'?'read_only' as const:'read_write' as const})),
            ...attachments.binds.map(a=>({path:a.path,access:a.access_mode==='read'?'read_only' as const:'read_write' as const})),
            ...(gitCommonDir?[{path:gitCommonDir,access:ownedGitEntry||request.isolation?.sandbox_mode==='read_only'?'read_only' as const:'read_write' as const}]:[]),
            ...(ownedGitEntry?[{path:ownedGitEntry,access:request.isolation?.sandbox_mode==='read_only'?'read_only' as const:'read_write' as const}]:[]),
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
    return await new Promise<CommandRunResult>((resolve) => {
      // Four streams in strict mode: the namespace reports readiness on fd 3
      // before `exec`, and without a descriptor there the redirection fails and
      // its error lands in the command's own stderr — which a verifier records
      // as evidence and the credential-leakage probe scans.
      const child = spawn(spawnCommand, spawnArgs, {
        cwd,
        env: spawnEnv,
        stdio: personalRead ? ["pipe", "pipe", "pipe", "pipe", "pipe"] : strict ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
        detached: true,
      });
      if(personalRead){const filter=child.stdio[4] as import('node:stream').Writable;filter.on('error',error=>log(`Local IPC filter pipe closed: ${String(error)}`));filter.end(readOnlyIpcFilter());}
      if (request.stdin) child.stdin?.write(request.stdin);
      child.stdin?.end();
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let outputOverflow = false;
      let outputBytes = 0;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-(child.pid ?? 0), "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }, request.timeout_seconds * 1000);
      timer.unref?.();
      const capture = (chunk: Buffer, errorStream: boolean) => {
        outputBytes += chunk.length;
        if (outputBytes > MAX_OUTPUT_BYTES) {
          if (!outputOverflow) {
            outputOverflow = true;
            if (child.pid) {
              try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
            }
          }
          return;
        }
        if (errorStream) stderr = boundedTail(stderr + chunk.toString("utf8"));
        else stdout = boundedTail(stdout + chunk.toString("utf8"));
      };
      child.stdout?.on("data", (chunk: Buffer) => capture(chunk, false));
      child.stderr?.on("data", (chunk: Buffer) => capture(chunk, true));
      child.on("error", (error) => {
        clearTimeout(timer);
        resolve({ exit_code: 1, stdout, stderr, timed_out: false, error: error.message });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        void (async () => {
          const entries = request.report_entries
            ? await readdir(cwd).catch(() => [] as string[])
            : undefined;
          resolve({ exit_code: outputOverflow ? 1 : code ?? 1, stdout, stderr, timed_out: timedOut, error: outputOverflow ? "command_output_limit_exceeded" : null, ...(entries ? { entries } : {}) });
        })();
      });
    });
  } catch (error) {
    return {
      exit_code: 1,
      stdout: "",
      stderr: "",
      timed_out: false,
      error: personalRead?'Read-only command preparation failed; inspect local Host log.':`Could not run this command in an isolated namespace: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    {
      await rm(scratch, { recursive: true, force: true }).catch((error: unknown) => {
        log(`command ${request.request_id}: scratch cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }
}
