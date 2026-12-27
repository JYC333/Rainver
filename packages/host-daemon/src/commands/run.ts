import { browserBindings, browserRequest, interruptBrowserRequests, stopBrowsers } from "../browserHost.js";
import {onWorkspaceSweepContinuation,takeWorkspaceSweepContinuation} from '../workspaceFilePages.js';
import {acquireDaemonLease} from '../daemonLease.js';
import {publicWorkspaceError,resolveWorkspaceScope} from '../workspaceScope.js';
import {executeGitBranchAlign,recoverBranchAlignments} from '../gitBranchAlign.js';
import {executeWorkspaceIntegration} from '../workspaceIntegration.js';
import { executeWorkspaceCommand } from "../executionWorkspace.js";
import { ensurePackagedAdapter } from "../adapterInstallation.js";
import {blockSourceExecution,sourceExecutionLocallyEnabled} from "../sourceCapability.js";
import { recoverSourceExecutions } from "../sourceOwnership.js";
import { SourceExecutionChannel } from "../sourceExecutionChannel.js";
import { scanGlobalSkills, readGlobalSkill } from "../globalSkills.js";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  HostServerFrameSchema,
  type HostDaemonFrame,
  type HostServerFrame,
  type HostServerFrameOf,
  type RuntimeProbe,
} from "@rainver/protocol";
import { helloInfo } from "../api.js";
import { builtinCredentialPath, configDir, loadConfig, removeConfig, workspacesRoot } from "../config.js";
import { adoptBuiltinCredential } from "../builtinRegistration.js";
import { runHostCommand } from "../commandRun.js";
import { cleanInterruptedDevelopmentVerifications, runDevelopmentVerification } from "../developmentVerification.js";
import { deleteTaskBranch, settleTaskRun, sweepTaskWorktrees } from "../taskWorktree.js";
import { abortTaskMerge, continueTaskMerge, finishTaskMerge, prepareTaskMerge } from "../taskMerge.js";
import { probeUsage } from "../usageProbe.js";
import { startEgressProxy } from "../egressProxy.js";

import {
  isRuntimeKeyBeingReplaced,
  withRuntimeKeyHeld,
  withRuntimeKeyDrained,
  setEgressProxy,
  handleLaunch,
  handleStdin,
  handleStdinClose,
  handleTerminate,
  hasInFlightRuns,
  resolveAcpLaunch,
  resolveLocationCwd,
  stopAllRunsForRevocation,
  sweepStaleRunProfiles,
  type LaunchFrame,
  type LaunchWorkspace,
} from "../execution.js";
import { ReconnectableFrameSink } from "../reconnectableFrameSink.js";
import { RunToolChannel } from "../runToolChannel.js";
import { changeNativeAccount } from "../nativeAccounts.js";
import { OWN_INSTALLATION, installTool, managedInstallationId, rollbackTool, uninstallTool } from "../tools.js";
import { manageCli } from "../managedCli.js";
import { invalidateOwnCopy } from "../ownCopies.js";
import { updateOwnAntigravity, updateOwnTool } from "../ownToolUpdate.js";
import { handleOrdinaryToolAction } from "../ordinaryTools.js";
import { closeAllOrdinaryAccountSessions, closeOrdinaryAccountSession, handleOrdinaryAccountRequest, openOrdinaryAccountSession } from "../ordinaryToolAccounts.js";
import { closeTerminalLoginSessions, loginSession, openLoginSession, refusedLoginExit } from "../login.js";
import { refreshAmbientSessionCounts } from "../ambientCounts.js";
import { browseAmbientSessions, countAmbientSessions, importAmbientSessions, sanitizeFailure, type AmbientImportRequest } from "../ambientSessions.js";
import { FolderReadFrameError, performFolderRead, resolveFolderReadRequest } from "../folderRead.js";
import { FolderWriteFrameError, performFolderWrite, resolveFolderWriteRequest } from "../folderWrite.js";
import { forgetWorkspace, listDirectories, registerWorkspace } from "../remoteWorkspaceOps.js";
import { archiveAgentProfiles, archiveLegacyProfileTree, sweepManagedWorkspaceArchives } from "../managedWorkspaces.js";
import { executeManagedWorkspaceOperation } from "../managedWorkspaceOperations.js";
import { admitLegacyArchive, drainLegacyArchives } from "../legacyArchiveDrain.js";
import { journaledFrames, runJournaledHostCommand } from "../hostCommandJournal.js";
import { clearFailedRuntimeOptionsCache, clearRuntimeOptionsCache } from "../capabilities.js";
import { retryDeliveryRecoveryOnce } from "../deliveryRecovery.js";
import { disableInstalledService } from "../service.js";
import { augmentProcessPath } from "../userPath.js";
import { UPDATE_RESTART_POLL_MS, waitForReconnectOrUpdate } from "../updateRestart.js";
/**
 * How long an upgrade waits for the copy's Runs to finish before giving up.
 *
 * A Run has its own timeout well under this, so a drain that has not converged
 * in five minutes means something is stuck rather than busy — and the answer
 * is to abandon the upgrade, not to kill the Run.
 */
const TOOL_DRAIN_TIMEOUT_MS = 5 * 60 * 1000;


const HEARTBEAT_INTERVAL_MS = 15_000;
/** Unsettled Task worktrees are swept on connect and then this often (`taskWorktree.ts`). */
const TASK_WORKTREE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const RECONNECT_BASE_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 30_000;
/**
 * How long to wait between attempts once the control plane has refused this
 * daemon as outdated.
 *
 * Reconnecting cannot change that answer — only an update can — and every
 * refused `hello` makes the server record this daemon's version again, so the
 * ordinary ≤30s backoff turns one operator problem into a permanent write
 * loop. The installed-update marker is polled during this wait, so an update
 * can restart an idle daemon without waiting for the next network attempt.
 */
const OUTDATED_RECONNECT_DELAY_MS = 15 * 60_000;
/** How often the built-in host looks for a credential the control plane has not published yet. */
const BUILTIN_CREDENTIAL_POLL_MS = 3_000;
// The installed unit uses Restart=on-failure: update is an intentional
// restart, while a revoked/unregistered daemon returns zero and stays down.
const UPDATE_RESTART_EXIT_CODE = 75;
/** What the latest control-plane acknowledgement said about runtimes; see `helloInfo`. */
let lastRuntimeProbes: RuntimeProbe[] | undefined;

function wsUrl(serverUrl: string): string {
  return `${serverUrl.replace(/^http/, "ws")}/internal/hosts/ws`;
}

function openHostSocket(endpoint: string, token: string): WebSocket {
  return new (WebSocket as unknown as {
    new (url: string, init: { headers: Record<string, string> }): WebSocket;
  })(endpoint, { headers: { Authorization: `Bearer ${token}` } });
}

/**
 * One inbound frame, parsed against the shared wire contract.
 *
 * This is the only place a control-plane frame becomes a typed value. There
 * is no field-by-field rebuild after it: a handler receives the parsed frame
 * itself, so a field the contract carries cannot be left behind. Do not
 * copy a frame field by field.
 *
 * A frame that does not parse is reported, not thrown: throwing inside the
 * socket listener would take the whole daemon down, losing the reporting
 * channel for every other run.
 */
export function parseServerFrame(raw: unknown):
  | { ok: true; frame: HostServerFrame }
  | { ok: false; type: string | null; run_id: string | null; launch_id: string | null; request_id: string | null; detail: string } {
  const parsed = HostServerFrameSchema.safeParse(raw);
  if (parsed.success) return { ok: true, frame: parsed.data };
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const issue = parsed.error.issues[0];
  const detail = issue
    ? `${issue.path.length > 0 ? issue.path.join(".") : "frame"}: ${issue.message}`
    : "malformed frame";
  return {
    ok: false,
    type: typeof record.type === "string" ? record.type : null,
    run_id: typeof record.run_id === "string" ? record.run_id : null,
    launch_id: typeof record.launch_id === "string" ? record.launch_id : null,
    request_id: typeof record.request_id === "string" ? record.request_id : null,
    detail,
  };
}

/**
 * The answer to a frame that failed validation, when the server is waiting on
 * one: a launch is completed as failed, and a failable request is answered with
 * its failure result, so the server records a definite refusal instead of
 * retrying a timeout. Anything else can only be logged.
 */
export function rejectedFrameReply(
  rejected: Extract<ReturnType<typeof parseServerFrame>, { ok: false }>,
): HostDaemonFrame | null {
  const error = `${rejected.type ?? "unknown"} frame rejected: ${rejected.detail}`;
  if (rejected.type === "launch" && rejected.run_id && rejected.launch_id) {
    return { type: "complete", run_id: rejected.run_id, launch_id: rejected.launch_id, exit_code: 1, timed_out: false, error };
  }
  if (rejected.request_id && FAILABLE_REQUEST_TYPES.has(rejected.type ?? "")) {
    return requestFailureFrame({ type: rejected.type as FailableRequestFrame["type"], request_id: rejected.request_id }, error);
  }
  return null;
}

/**
 * The wire's `launch` frame as `execution.ts` consumes it. Everything is
 * carried over by spread; only the managed-workspace container is renamed
 * from its wire form (`user_id` / `conversation_id`) to the daemon's `id`.
 */
export function toLaunchFrame(frame: HostServerFrameOf<"launch">): LaunchFrame {
  const { type: _type, workspace, ...rest } = frame;
  return { ...rest, workspace: toLaunchWorkspace(workspace) };
}

function toLaunchWorkspace(workspace: HostServerFrameOf<"launch">["workspace"]): LaunchWorkspace | undefined {
  if (!workspace) return undefined;
  if (workspace.kind === "location") {
    return {...workspace};
  }
  return {
    kind: "managed",
    agent_id: workspace.agent_id,
    container: workspace.container.kind === "direct"
      ? { kind: "direct", id: workspace.container.user_id }
      : { kind: "conversation", id: workspace.container.conversation_id },
  };
}

/**
 * Resolves an `ambient_import` frame to the runtime it names.
 *
 * The argv comes from the server's own runtime probes, cached from
 * `hello_ack`, never from anything in the frame: which binary implements an
 * adapter is the server's knowledge (ADR 0016 §6), and a frame that could
 * name its own command would make this daemon spawn whatever it was told to.
 * The workspace's real path is resolved here and never sent (ADR 0016).
 */
function toAmbientImportRequest(
  frame: HostServerFrameOf<"ambient_import">,
  probes: readonly RuntimeProbe[],
  workspaces: Record<string, string>,
): AmbientImportRequest {
  const cwd = workspaces[frame.workspace_location_id];
  if (!cwd) throw new Error(`This host has no registered directory for location ${frame.workspace_location_id}`);
  const probe = probes.find((candidate) => candidate.runtime_key === frame.runtime_key);
  if (!probe) throw new Error(`This host has no probe for ${frame.runtime_key}; reconnect to refresh them.`);
  return {
    cwd,
    target: {
      runtime_key: frame.runtime_key,
      installation: frame.installation || OWN_INSTALLATION,
      argv: probe.argv,
    },
    session_ids: frame.session_ids,
    retry_session_ids: frame.retry_session_ids,
    unchanged: new Map(frame.unchanged.map((entry) => [entry.session_id, entry.updated_at])),
    window_days: frame.window_days,
    max_sessions: frame.max_sessions,
    limits: frame.limits,
  };
}

/**
 * Persistent outbound connection: register/hello, heartbeat, and job
 * dispatch — launch/stream/terminate/upload/complete, delegated to
 * `execution.ts`. This function does not return; it runs until the process
 * is killed, the way a service managed by systemd or launchd does.
 */
async function runServiceHeld(options: { log?: (line: string) => void } = {}): Promise<void> {
  const log = options.log ?? ((line: string) => console.log(`[rainver-host] ${line}`));
  // A service's PATH is not the owner's shell's: the CLIs they installed
  // themselves live in directories it never sees (`userPath.ts`).
  augmentProcessPath();
  // The built-in host has no pairing step: the control plane publishes its
  // credential into the mount both containers share and this adopts it. A
  // paired machine short-circuits here (`not_builtin`) and keeps the
  // registered-or-exit behaviour below.
  const builtin = builtinCredentialPath() !== null;
  if (builtin) {
    while ((await adoptBuiltinCredential(log)) === "unavailable") {
      // The container can start before the server has written the file. Waiting
      // is the whole recovery: exiting would need a manual restart to come up.
      log(`waiting for the control plane to publish the built-in host credential (${builtinCredentialPath()})`);
      await sleep(BUILTIN_CREDENTIAL_POLL_MS);
    }
  }
  let config = await loadConfig();
  if (!config) {
    log("not registered; exiting without reconnecting");
    return;
  }
  // Strict mode only. A trusted host is its owner's machine and its Runs use
  // the machine's own network — the trust its owner already extends (ADR 0016
  // §2). A strict host is not anyone's machine, so its Runs are pointed at a
  // proxy that says what they may reach and records what they did.
  if (config.trust === "strict") {
    setEgressProxy(await startEgressProxy(log), config.server_url);
  }
  if (config.trust === "trusted") {
    await cleanInterruptedDevelopmentVerifications().catch(() => log("Development verification container cleanup could not reach Docker"));
  }
  let reconnectDelay = RECONNECT_BASE_DELAY_MS;
  let reconnectCeiling = RECONNECT_MAX_DELAY_MS;
  let reportedOutdated = false;
  // A run outlives a single WebSocket connection. See
  // `ReconnectableFrameSink`: this cannot be a plain per-connection closure.
  if(sourceExecutionLocallyEnabled()) {
    try{await recoverSourceExecutions({root:join(configDir(),"source-executions"),cgroupRoot:process.env.RAINVER_SOURCE_CGROUP_ROOT});}
    catch{blockSourceExecution();log("Sources execution disabled: source_recovery_refused");}
  }
  // Before any Run can be accepted: an alignment cut short by a restart is
  // closed from Git facts under its Location gate (hosts.md).
  {
    const workspaces = config.workspaces;
    await recoverBranchAlignments(async (meaning) => resolveLocationCwd(workspaces, meaning.workspace.workspace_location_id, meaning.workspace.workspace_relative_path, workspacesRoot()), { workspaces }, log)
      .catch((error) => log(`branch align recovery failed: ${errorMessage(error)}`));
  }
  const sink = new ReconnectableFrameSink();
  const runTools = new RunToolChannel();

  for (;;) {
    try {
      const result = await connectOnce(config.server_url, config.token, log, sink, runTools, config.workspaces, config);
      if (result === "update") {
        log("latest release is installed and the host is idle; restarting into it");
        process.exit(UPDATE_RESTART_EXIT_CODE);
      }
      if (result === "outdated") {
        // Say it once. The daemon is refused on every attempt, and repeating
        // the instruction every quarter hour buries the log it appears in.
        if (!reportedOutdated) {
          log("this host is older than the control plane admits; it stays offline and runs nothing until `rainver-host update` (or automatic updates) installs a newer build");
          reportedOutdated = true;
        }
        reconnectDelay = OUTDATED_RECONNECT_DELAY_MS;
        reconnectCeiling = OUTDATED_RECONNECT_DELAY_MS;
      } else if (result === "revoked") {
        // The built-in host cannot be revoked (the control plane refuses), so
        // this can only be a token the server rotated after losing its
        // published copy. Re-adopt and reconnect: disabling the service here
        // would take the instance's own execution host down permanently, and
        // there is no operator with a pairing code to bring it back.
        if (builtin) {
          log("the control plane rejected this built-in host's token; re-reading the published credential");
        } else {
          stopAllRunsForRevocation(log);
          await disableInstalledService().catch((error) => {
            log(`could not disable the revoked service: ${error instanceof Error ? error.message : String(error)}`);
          });
          await removeConfig();
          log("registration revoked by the control plane; removed local credentials and stopped reconnecting");
          return;
        }
      } else {
        reconnectDelay = RECONNECT_BASE_DELAY_MS;
        reconnectCeiling = RECONNECT_MAX_DELAY_MS;
        reportedOutdated = false;
      }
    } catch (error) {
      log(`connection lost: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (builtin) {
      await adoptBuiltinCredential(log);
      config = (await loadConfig()) ?? config;
    }
    log(`reconnecting in ${Math.round(reconnectDelay / 1000)}s`);
    const next = await waitForReconnectOrUpdate(reconnectDelay,
      join(configDir(), "update-restart-requested"), hasInFlightRuns, log);
    if (next === "update") {
      log("latest release is installed and the host is idle; restarting into it");
      process.exit(UPDATE_RESTART_EXIT_CODE);
    }
    reconnectDelay = Math.min(reconnectDelay * 2, reconnectCeiling);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isRevocationClose(code: number, reason: string): boolean {
  return code === 1008 && (reason === "host_revoked" || reason === "invalid_token");
}

/**
 * The control plane refused this daemon's `hello` because its version is below
 * the minimum it admits. The registration is still valid. Update the daemon.
 * Do not re-pair. The daemon holds instead of removing its credentials.
 */
export function isOutdatedDaemonClose(code: number, reason: string): boolean {
  return code === 1008 && reason === "daemon_outdated";
}

function connectOnce(serverUrl: string, token: string, log: (line: string) => void, sink: ReconnectableFrameSink, runTools: RunToolChannel, workspaces: Record<string, string>, registration: { trust: string; host_id: string }): Promise<"disconnected" | "update" | "revoked" | "outdated"> {
  return new Promise((resolve, reject) => {
    const endpoint = wsUrl(serverUrl);
    log(`connecting to ${endpoint}`);
    const socket = openHostSocket(endpoint, token);
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let archiveSweepTimer: ReturnType<typeof setInterval> | null = null;
    let taskWorktreeSweepTimer: ReturnType<typeof setInterval> | null = null;
    let helloAcked = false;
    let updateRestartTimer: ReturnType<typeof setInterval> | null = null;
    let restartForUpdate = false;
    const folderReadControllers = new Map<string, AbortController>();
    const sourceChannel = new SourceExecutionChannel({ root: join(configDir(), "source-executions"), node: process.execPath, maxConcurrent: 1,enabled:sourceExecutionLocallyEnabled(),cgroupRoot:process.env.RAINVER_SOURCE_CGROUP_ROOT }, frame => sendOnThisConnection(frame));
    const updateRequestPath = join(configDir(), "update-restart-requested");
    // Bound into `sink` only once hello succeeds (below), matching when the
    // server actually registers this connection in
    // `sharedHostConnectionRegistry` — a frame sent on this socket before
    // that would be rejected server-side as unauthenticated anyway.
    const sendOnThisConnection = (payload: HostDaemonFrame) => {
      if (socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(payload));
      return true;
    };
    const currentWorkspaces = async () => (await loadConfig())?.workspaces ?? workspaces;
    let sweepRunning=false;
    let sweepContinuation:ReturnType<typeof setTimeout>|undefined;
    const sweepWorktrees = () => {
      if(sweepRunning)return;
      sweepRunning=true;
      void currentWorkspaces()
        .then((ws) => sweepTaskWorktrees({ workspaces: ws, workspacesRoot: workspacesRoot(), log }))
        .then((removed) => {
          if (removed > 0) log(`removed ${removed} unsettled Task worktree${removed === 1 ? "" : "s"}`);
        })
        .catch((error) => log(`task worktree sweep failed: ${error instanceof Error ? error.message : String(error)}`))
        .finally(()=>{sweepRunning=false;if(helloAcked&&takeWorkspaceSweepContinuation()){sweepContinuation=setTimeout(()=>{sweepContinuation=undefined;sweepWorktrees();},1000);sweepContinuation.unref?.();}});
    };
    // RPC releases can add work between hourly ticks. Wake the same bounded
    // scanner promptly, rather than only setting a flag for the next hour.
    const stopSweepWake=onWorkspaceSweepContinuation(()=>{
      if(!helloAcked||sweepRunning||sweepContinuation)return;
      sweepContinuation=setTimeout(()=>{sweepContinuation=undefined;sweepWorktrees();},1000);sweepContinuation.unref?.();
    });
    /** A Task workspace's Location on this machine, the same resolution a launch uses. */
    const taskLocationRoot = async (workspace: { workspace_location_id: string; workspace_relative_path?: string }) => resolveLocationCwd(
      await currentWorkspaces(),
      workspace.workspace_location_id,
      workspace.workspace_relative_path,
      workspacesRoot(),
    );
    /**
     * A fire-and-forget request whose handler threw before it could answer —
     * most often the config read under `currentWorkspaces`. The server gets
     * the request's failure frame instead of waiting out its timeout, and the
     * daemon is not ended by an unhandled rejection.
     */
    const failRequest = (frame: FailableRequestFrame, error: unknown, to: Pick<ReconnectableFrameSink, "send"> = sink) => {
      log(`${frame.type} ${frame.request_id} failed: ${errorMessage(error)}`);
      to.send(requestFailureFrame(frame, errorMessage(error)));
    };
    // Carried across reconnects so a reconnecting daemon's first hello
    // already names its runtimes rather than only git for one heartbeat.
    let runtimeProbes: RuntimeProbe[] | undefined = lastRuntimeProbes;
    let sampling = false;
    let refreshAgain = false;
    let lastSample = 0;
    const sendHeartbeat = (periodic = false) => {
      if (sampling) {
        if (!periodic) refreshAgain = true;
        return;
      }
      sampling = true;
      lastSample = Date.now();
      const snapshot = currentWorkspaces();
      void snapshot
        .then((ws) => helloInfo(ws, runtimeProbes, log))
        .then((info) => sendOnThisConnection({ type: "heartbeat", ...info, browser_bindings: browserBindings() }))
        .catch((error) => log(`heartbeat failed: ${errorMessage(error)}`))
        .finally(() => {
          sampling = false;
          if (refreshAgain && socket.readyState === WebSocket.OPEN) {
            refreshAgain = false;
            sendHeartbeat();
          }
        });
      void snapshot.then((ws) => refreshAmbientSessionCounts(ws, runtimeProbes ?? [], resolveAcpLaunch))
        .catch(() => undefined);
    };

    socket.addEventListener("open", () => {
      void currentWorkspaces().then((ws) => helloInfo(ws, runtimeProbes, log)).then((info) => {
        // Reclaims the directories of runs this daemon is not executing:
        // their outputs and their work surface. A run still launching,
        // running, or uploading is held out of the sweep by `execution.ts`.
        // A vendor profile is shared per adapter and provider and lives
        // elsewhere.
        void sweepStaleRunProfiles().then((removed) => {
          if (removed > 0) log(`removed ${removed} finished run director${removed === 1 ? "y" : "ies"}`);
        }).catch(() => {});
        void archiveLegacyProfileTree().then((moved) => {
          if (moved) log("archived the pre-Agent-keyed profiles/ tree; it is swept after the retention window");
        }).catch((error) => log(`legacy profile tree archive failed: ${error instanceof Error ? error.message : String(error)}`));
        void sweepManagedWorkspaceArchives().catch((error) => log(`managed workspace sweep failed: ${error instanceof Error ? error.message : String(error)}`));
        sendOnThisConnection({ type: "hello", token, ...info, browser_bindings: browserBindings() });
      }).catch((error) => {
        // Without a hello this connection can never be acknowledged; closing
        // it hands the retry to the reconnect loop.
        log(`hello failed: ${errorMessage(error)}`);
        socket.close(1011, "hello failed");
      });
    });

    updateRestartTimer = setInterval(() => {
      if (restartForUpdate || hasInFlightRuns()) return;
      void stat(updateRequestPath).then(() => {
        // A launch may have arrived while stat was in flight.
        if (hasInFlightRuns()) return;
        restartForUpdate = true;
        socket.close(1000, "update installed");
      }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") log(`could not inspect update request: ${error.message}`);
      });
    }, UPDATE_RESTART_POLL_MS);
    updateRestartTimer.unref?.();

    socket.addEventListener("message", (event) => {
      let raw: unknown;
      try {
        raw = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const parsed = parseServerFrame(raw);
      if (!parsed.ok) {
        log(`rejected ${parsed.type ?? "unknown"} frame: ${parsed.detail}`);
        // A run or request the server is waiting on must be told, or it hangs
        // until its timeout (and may retry the same refused frame).
        const reply = rejectedFrameReply(parsed);
        if (reply) sink.send(reply);
        return;
      }
      dispatchFrame(parsed.frame, sink);
    });

    /**
     * Every server frame's handler. A journaled `host_command` runs its inner
     * frame through this same switch with a capturing sink, so the effect a
     * receipt records is exactly the ordinary one.
     */
    const liveSink = sink;
    const dispatchFrame = (frame: HostServerFrame, sink: Pick<ReconnectableFrameSink, "send" | "bind" | "unbindIfCurrent">): void => {
      switch (frame.type) {
        case "host_command": {
          void runJournaledHostCommand(frame, (inner, capturing) => dispatchFrame(inner as HostServerFrame, {
            send: (out) => capturing.send(out), bind: (fn) => sink.bind(fn), unbindIfCurrent: (fn) => sink.unbindIfCurrent(fn),
          }), sink).then((answer) => sink.send(answer), (error: unknown) => sink.send({
            // The journal answers its own refusals; a rejection means the effect started after its
            // `in_progress` receipt was written and then threw, so what it changed is unknown.
            type: "host_command_result", request_id: frame.request_id, command_id: frame.command_id, outcome: "interrupted", replayed: false, result: null,
            error: `host_command_failed: ${errorMessage(error)}`.slice(0, 1000),
          }));
          return;
        }
        case "source_execute":
        case "source_response":
        case "source_cancel":
          sourceChannel.handle(frame); return;
        case "run_tool_result":
          runTools.receive(sendOnThisConnection, frame);
          return;
        case "hello_ack": {
          helloAcked = true;
          sink.bind(sendOnThisConnection, frame.run_completion_ack === true);
          runTools.bind(sendOnThisConnection);
          log(`connected as host ${frame.host_id}`);
          // The hello went out before the server could say how to ask each
          // runtime for its options, so report them now rather than a
          // heartbeat interval later.
          runtimeProbes = frame.runtime_probes;
          lastRuntimeProbes = runtimeProbes;
          // A failed ACP option probe must not survive a control-plane
          // restart for fifteen minutes. Keep successful catalogs cached,
          // but retry failures at this fresh connection boundary.
          clearFailedRuntimeOptionsCache();
          sendHeartbeat();
          heartbeatTimer = setInterval(() => {
            if (frame.host_liveness) {
              sendOnThisConnection({ type: "host_liveness" });
              if (Date.now() - lastSample < HEARTBEAT_INTERVAL_MS * 2) return;
            }
            sendHeartbeat(true);
          }, HEARTBEAT_INTERVAL_MS);
          sweepWorktrees();
          // Undelivered Run outputs kept on this Host: deliver them now that
          // the control plane is reachable, or record that it refuses them.
          retryDeliveryRecoveryOnce(serverUrl, token, log);
          taskWorktreeSweepTimer = setInterval(sweepWorktrees, TASK_WORKTREE_SWEEP_INTERVAL_MS);
          taskWorktreeSweepTimer.unref?.();
          archiveSweepTimer = setInterval(() => {
            void sweepManagedWorkspaceArchives().catch((error) =>
              log(`managed workspace sweep failed: ${errorMessage(error)}`));
          }, TASK_WORKTREE_SWEEP_INTERVAL_MS);
          archiveSweepTimer.unref?.();
          return;
        }
        case "heartbeat_ack":
          // ACP registry agents may be enabled while this connection stays
          // open. Refresh the server-owned probe catalog and immediately
          // report again when it changed, so a just-installed runtime appears
          // without restarting the daemon or waiting another interval.
          if (frame.runtime_probes && JSON.stringify(runtimeProbes) !== JSON.stringify(frame.runtime_probes)) {
            runtimeProbes = frame.runtime_probes;
            lastRuntimeProbes = runtimeProbes;
            clearFailedRuntimeOptionsCache();
            sendHeartbeat();
          }
          return;
        case "error":
          log(`server error: ${frame.detail}`);
          return;
        case "run_completion_ack":
          liveSink.acknowledgeCompletion(frame.run_id, frame.launch_id);
          return;
        case "run_reconnect_probe":
          liveSink.reconcileLaunch(frame.run_id, frame.launch_id);
          return;
        case "launch": {
          const launchFrame = toLaunchFrame(frame);
          liveSink.beginLaunch(launchFrame.run_id, launchFrame.launch_id);
          log(`launch run ${launchFrame.run_id}`);
          // Always routed through `sink`, never `sendOnThisConnection`
          // directly — this run's `complete` frame may need to go out on a
          // later reconnect, not this connection.
          void handleLaunch(launchFrame, (payload) => sink.send(payload), log, runTools).catch((error) => {
            log(`run ${launchFrame.run_id}: launch failed: ${error instanceof Error ? error.message : String(error)}`);
            sink.send({
              type: "complete",
              run_id: launchFrame.run_id,
              launch_id: launchFrame.launch_id,
              exit_code: 1,
              timed_out: false,
              error: error instanceof Error ? error.message : String(error),
            });
          });
          return;
        }
        case "terminate":
          handleTerminate(frame, log, sink.send.bind(sink));
          return;
        case "stdin":
          handleStdin(frame);
          return;
        case "stdin_close":
          handleStdinClose(frame, log);
          return;
        case "skill_scan": {
          void scanGlobalSkills().then(result => sink.send({ type: "skill_scan_result", request_id: frame.request_id, ok: true, result, error: null }))
            .catch(() => sink.send({ type: "skill_scan_result", request_id: frame.request_id, ok: false, result: null, error: "skill_scan_failed" }));
          return;
        }
        case "skill_read": {
          void readGlobalSkill(frame.skill_id).then(result => sink.send({ type: "skill_read_result", request_id: frame.request_id, ok: true, ...result, error: null }))
            .catch(() => sink.send({ type: "skill_read_result", request_id: frame.request_id, ok: false, files: null, candidate: null, error: "skill_read_failed_or_changed" }));
          return;
        }
        case "list_dirs": {
          void listDirectories(frame.path).then((result) => {
            sink.send({ type: "list_dirs_result", request_id: frame.request_id, ...result });
          });
          return;
        }
        case "workspace_register": {
          void registerWorkspace({ path: frame.path, project_id: frame.project_id, name: frame.name }).then((result) => {
            sink.send({ type: "workspace_register_result", request_id: frame.request_id, ...result });
            if (result.ok) sendHeartbeat();
          });
          return;
        }
        case "workspace_forget": {
          void forgetWorkspace(frame.workspace_id).then((result) => {
            sink.send({ type: "workspace_forget_result", request_id: frame.request_id, ...result });
          }).catch((error) => {
            sink.send({ type: "workspace_forget_result", request_id: frame.request_id, ok: false, changed: false, error: error instanceof Error ? error.message : String(error) });
          });
          return;
        }
        case "managed_workspace_archive":
        case "managed_workspace_restore": {
          const action = frame.type === "managed_workspace_archive" ? "archive" : "restore";
          void (async () => {
            const result = await executeManagedWorkspaceOperation({
              action, agent_id: frame.agent_id, container_kind: frame.container_kind, container_id: frame.container_id,
              include_workspace: frame.include_workspace, operation_id: frame.operation_id, generation: frame.generation,
            });
            sink.send({ type: "managed_workspace_result", request_id: frame.request_id, action, ...result });
            if (result.ok) sendHeartbeat();
          })();
          return;
        }
        case "managed_workspace_legacy_drain": {
          // Closes identity-less archives for good, then answers once every one this process admitted finished.
          void drainLegacyArchives().then(
            () => sink.send({ type: "managed_workspace_result", request_id: frame.request_id, action: "drain", ok: true, changed: false, error: null }),
            (error: unknown) => sink.send({ type: "managed_workspace_result", request_id: frame.request_id, action: "drain", ok: false, changed: false,
              error: error instanceof Error ? error.message : String(error), error_code: "io_error" }));
          return;
        }
        case "agent_profiles_reset": {
          const reset = async () => {
            try {
              const changed = await archiveAgentProfiles(frame.agent_id);
              sink.send({ type: "managed_workspace_result", request_id: frame.request_id, action: "reset", ok: true, changed, error: null });
              sendHeartbeat();
            } catch (error) {
              sink.send({ type: "managed_workspace_result", request_id: frame.request_id, action: "reset", ok: false, changed: false, error: error instanceof Error ? error.message : String(error) });
            }
          };
          // A reset without a command identity moves profiles with nothing to fence a late copy: it is an
          // identity-less archive the drain covers, and refused once identity-less archives are closed.
          if (journaledFrames.has(frame)) void reset();
          else if (!admitLegacyArchive(reset)) {
            sink.send({ type: "managed_workspace_result", request_id: frame.request_id, action: "reset", ok: false, changed: false, error: "Identity-less archives are closed on this Host", error_code: "legacy_closed" });
          }
          return;
        }
        case "command_run": {
          // Fire-and-forget like every other request frame: a verification
          // recipe can run for minutes, and the socket must keep carrying
          // heartbeats and Run frames while it does.
          void (async () => {
            if (frame.development_verification) {
              const result = await runDevelopmentVerification(frame.run_id, frame.development_verification);
              sink.send({
                type: "command_result", request_id: frame.request_id,
                exit_code: result.status === "passed" ? 0 : 1, stdout: "", stderr: "",
                timed_out: result.reason === "verification_timed_out", error: result.reason,
                development_verification: result,
              });
              return;
            }
            const result = await runHostCommand(
              {
                request_id: frame.request_id,
                workspace: toLaunchWorkspace(frame.workspace),
                workspace_access: frame.workspace_access,
                ...(frame.workspace_location_id ? { workspace_location_id: frame.workspace_location_id } : {}),
                ...(frame.run_id ? { run_id: frame.run_id } : {}),
                ...(frame.scratch_workspace ? { scratch_workspace: true } : {}),
                ...(frame.runtime_key ? { runtime_key: frame.runtime_key } : {}),
                ...(frame.installation ? { installation: frame.installation } : {}),
                ...(frame.runtime_tree_key ? { runtime_tree_key: frame.runtime_tree_key } : {}),
                ...(frame.runtime_installation ? { runtime_installation: frame.runtime_installation } : {}),
                ...(frame.stdin !== undefined ? { stdin: frame.stdin } : {}),
                command: frame.command,
                timeout_seconds: frame.timeout_seconds,
                ...(frame.isolation ? { isolation: frame.isolation } : {}),
              },
              log,
            );
            sink.send({ type: "command_result", request_id: frame.request_id, ...result });
          })().catch((error) => failRequest(frame, error, sink)); // A journaled command waits for its answer on this sink.
          return;
        }
        case "workspace_scope": {
          void currentWorkspaces().then(ws=>resolveWorkspaceScope(frame,ws,workspacesRoot()))
            .then(reply=>sink.send({type:'workspace_scope_result',request_id:frame.request_id,...reply}))
            .catch(error=>{log(`workspace scope ${frame.request_id}: ${String(error)}`);sink.send({type:'workspace_scope_result',request_id:frame.request_id,ok:false,error:publicWorkspaceError(error),root_location_id:null,cwd_subpath:null});});
          return;
        }
        case "workspace_integration": {
          void (async()=>{
            const result=await executeWorkspaceIntegration(await taskLocationRoot(frame.workspace)??null,frame);
            if(result.error)log(`workspace integration ${frame.request_id}: ${result.error}`);
            sink.send({type:'workspace_integration_result',request_id:frame.request_id,...result,error:result.error?publicWorkspaceError(result.error):null});
          })().catch(error=>sink.send({type:'workspace_integration_result',request_id:frame.request_id,ok:false,outcome:null,main_branch:null,onto_commit:null,candidate_commit:null,conflicted_files:[],error:publicWorkspaceError(error)}));
          return;
        }
        case "git_branch_align": {
          void (async()=>{
            const result=await executeGitBranchAlign(await taskLocationRoot(frame.workspace)??null,frame,{workspaces:await currentWorkspaces()});
            if(result.error)log(`branch align ${frame.request_id}: ${result.error}`);
            sink.send({type:'git_branch_align_result',request_id:frame.request_id,...result,error:result.error?publicWorkspaceError(result.error):null});
          })().catch(error=>sink.send({type:'git_branch_align_result',request_id:frame.request_id,ok:false,error:publicWorkspaceError(error),outcome:null,previous_commit:null,aligned_commit:null,backup_ref:null,worktree_updated:false}));
          return;
        }
        case "execution_workspace_command": {
          void (async()=>{
            // A profile archive is dispatched in this tick (no await first): the legacy drain must see it.
            const result=frame.action==='archive_profiles'?await executeWorkspaceCommand(null,frame)
              :await executeWorkspaceCommand(await taskLocationRoot(frame.workspace)??null,frame);
            if(result.error)log(`workspace command ${frame.request_id}: ${result.error}`);
            sink.send({type:"execution_workspace_result",request_id:frame.request_id,...result,error:result.error?publicWorkspaceError(result.error):null});
          })().catch(error=>sink.send({type:"execution_workspace_result",request_id:frame.request_id,ok:false,branch:null,commit:null,error:publicWorkspaceError(error)}));
          return;
        }
        case "task_run_settle": {
          // Fire-and-forget: a large worktree takes a while to capture.
          void (async () => {
            const result = await settleTaskRun({
              locationRoot: await taskLocationRoot(frame.workspace),
              locationId: frame.workspace.workspace_location_id,
              taskId: frame.workspace.worktree.task_id,
              runId: frame.run_id,
              author: frame.author,
              message: frame.message,
              log,
            }).catch((error: unknown) => ({
              ok: false, branch: null, commit: null, error: error instanceof Error ? error.message : String(error),
            }));
            if (!result.ok) log(`task_run_settle for run ${frame.run_id} failed: ${result.error}`);
            sink.send({ type: "task_run_settle_result", request_id: frame.request_id, ...result });
          })().catch((error) => failRequest(frame, error));
          return;
        }
        case "task_branch_delete": {
          void (async () => {
            const result = await deleteTaskBranch({
              locationRoot: await taskLocationRoot(frame.workspace),
              locationId: frame.workspace.workspace_location_id,
              taskId: frame.workspace.worktree.task_id,
            }).catch((error: unknown) => ({
              ok: false, deleted: false, error: error instanceof Error ? error.message : String(error),
            }));
            if (!result.ok) log(`task_branch_delete for task ${frame.workspace.worktree.task_id} failed: ${result.error}`);
            sink.send({ type: "task_branch_delete_result", request_id: frame.request_id, ...result });
          })().catch((error) => failRequest(frame, error));
          return;
        }
        case "task_merge_prepare":
        case "task_merge_continue": {
          // Fire-and-forget: a rebase of a large Task takes a while.
          void (async () => {
            const target = {
              locationRoot: await taskLocationRoot(frame.workspace),
              locationId: frame.workspace.workspace_location_id,
              taskId: frame.workspace.worktree.task_id,
              mergeId: frame.merge_id,
            };
            const result = frame.type === "task_merge_prepare"
              ? await prepareTaskMerge({ ...target, author: frame.author, message: frame.message })
              : await continueTaskMerge(target);
            if (!result.ok) log(`${frame.type} for task ${target.taskId} failed: ${result.error}`);
            sink.send({ type: "task_merge_step_result", request_id: frame.request_id, ...result });
          })().catch((error) => failRequest(frame, error));
          return;
        }
        case "task_merge_abort": {
          void (async () => {
            const result = await abortTaskMerge({
              locationRoot: await taskLocationRoot(frame.workspace),
              locationId: frame.workspace.workspace_location_id,
              taskId: frame.workspace.worktree.task_id,
              mergeId: frame.merge_id,
            });
            if (!result.ok) log(`task_merge_abort for task ${frame.workspace.worktree.task_id} failed: ${result.error}`);
            sink.send({ type: "task_merge_abort_result", request_id: frame.request_id, ...result });
          })().catch((error) => failRequest(frame, error));
          return;
        }
        case "task_merge_finish": {
          void (async () => {
            const result = await finishTaskMerge({
              locationRoot: await taskLocationRoot(frame.workspace),
              locationId: frame.workspace.workspace_location_id,
              taskId: frame.workspace.worktree.task_id,
              mergeId: frame.merge_id,
              mainBranch: frame.main_branch,
              ontoCommit: frame.onto_commit,
              taskCommit: frame.task_commit,
              log,
            });
            if (!result.ok) log(`task_merge_finish for task ${frame.workspace.worktree.task_id} failed: ${result.error}`);
            sink.send({ type: "task_merge_finish_result", request_id: frame.request_id, ...result });
          })().catch((error) => failRequest(frame, error));
          return;
        }
        case "usage_probe": {
          // Fire-and-forget: reading a quota means a network round trip or a
          // short-lived subprocess, and neither may hold up Run frames.
          void (async () => {
            // Every other request handler contains its own failure; without
            // this a synchronous throw inside `probeUsage` becomes an
            // unhandled rejection and takes the daemon — and every in-flight
            // Run's `complete` frame — with it.
            try {
              // A probe launches the copy, so it takes the same closed door a
              // Run does — otherwise it reads a directory a replacement is
              // deleting, or two concurrent Codex app-servers rewrite one
              // `auth.json` between them.
              if (isRuntimeKeyBeingReplaced(frame.runtime_key)) {
                throw new Error(`${frame.runtime_key} is being upgraded on this host; retry in a moment.`);
              }
              const quota = await withRuntimeKeyHeld(frame.runtime_key, () => probeUsage({
                force: frame.force,
                runtime_key: frame.runtime_key,
                installation: frame.installation,
                login: frame.login,
                state: frame.state ?? null,
                timeout_seconds: frame.timeout_seconds,
              }, check => log(`claude_oauth_usage ${JSON.stringify({
                installation: frame.installation,
                request_id: frame.request_id,
                ...check,
              })}`)));
              sink.send({ type: "usage_probe_result", request_id: frame.request_id, quota });
            } catch (error) {
              const message = sanitizeFailure(error);
              log(`usage_probe failed: ${message}`);
              sink.send({
                type: "usage_probe_result",
                request_id: frame.request_id,
                quota: { available: false, session_pct: null, session_resets: null, week_pct: null, week_resets: null, error: message },
              });
            }
          })();
          return;
        }
        case "native_account": {
          const state = runtimeProbes?.find((probe) => probe.runtime_key === frame.runtime_key)?.state;
          const credential = state?.credential_file && !state.path_bound_login ? state : null;
          void changeNativeAccount(frame.runtime_key, frame.installation, frame.operation, credential).then((installation) => {
            log(`account ${frame.operation.action} ${frame.runtime_key} ${installation}`);
            clearRuntimeOptionsCache(frame.runtime_key, installation);
            sendHeartbeat();
            sink.send({ type: "tool_result", request_id: frame.request_id, ok: true, error: null, installation });
          }, (error) => {
            log(`account ${frame.operation.action} failed: ${sanitizeFailure(error)}`);
            sink.send({ type: "tool_result", request_id: frame.request_id, ok: false, error: sanitizeFailure(error), installation: null });
          });
          return;
        }
        case "managed_cli": {
          void withRuntimeKeyDrained(frame.runtime_key, TOOL_DRAIN_TIMEOUT_MS, () => manageCli(frame, log)).then(outcome => {
            clearRuntimeOptionsCache(frame.runtime_key, outcome.installation);
            sendHeartbeat();
            sink.send({ type: "tool_result", request_id: frame.request_id, ok: true, error: null, ...outcome });
          }, error => sink.send({ type: "tool_result", request_id: frame.request_id, ok: false, error: sanitizeFailure(error), installation: null }));
          return;
        }
        case "update_own_tool": {
          void withRuntimeKeyDrained(frame.runtime_key, TOOL_DRAIN_TIMEOUT_MS, async () => {
            const config = await loadConfig();
            if (config?.trust !== "trusted") throw new Error("Own CLI updates require a trusted paired Host");
            if (frame.runtime_key === "acp_antigravity_acp") {
              if (!frame.release) throw new Error("Missing verified Antigravity release");
              return updateOwnAntigravity(frame.release);
            }
            return updateOwnTool(frame.runtime_key);
          }).then((outcome) => {
            invalidateOwnCopy(frame.runtime_key);
            clearRuntimeOptionsCache(frame.runtime_key, OWN_INSTALLATION);
            sendHeartbeat();
            sink.send({ type: "tool_result", request_id: frame.request_id, ok: true, error: null, installation: OWN_INSTALLATION, ...outcome });
          }, error => {
            sink.send({ type: "tool_result", request_id: frame.request_id, ok: false, error: sanitizeFailure(error), installation: null });
          });
          return;
        }
        case "rollback_tool": {
          void (async () => {
            try {
              // Held closed for the whole promotion, same as an upgrade:
              // promoting the previous copy deletes the directory a live
              // session would be running out of.
              const promoted = await withRuntimeKeyDrained(
                frame.runtime_key,
                TOOL_DRAIN_TIMEOUT_MS,
                () => rollbackTool(frame.runtime_key),
              );
              if (!promoted) throw new Error(`No previous version of ${frame.runtime_key} is kept on this host`);
              log(`rolled ${frame.runtime_key} back to ${promoted.version}`);
              clearRuntimeOptionsCache(frame.runtime_key, managedInstallationId(promoted.version));
              sendHeartbeat();
              sink.send({
                type: "tool_result",
                request_id: frame.request_id,
                ok: true,
                error: null,
                installation: managedInstallationId(promoted.version),
              });
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              log(`rollback_tool failed: ${message}`);
              sink.send({ type: "tool_result", request_id: frame.request_id, ok: false, error: message, installation: null });
            }
          })();
          return;
        }
        case "install_tool":
        case "uninstall_tool": {
          const fail = (error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            log(`${frame.type} failed: ${message}`);
            sink.send({ type: "tool_result", request_id: frame.request_id, ok: false, error: message, installation: null });
          };
          const action = frame.type === "install_tool"
            ? withRuntimeKeyDrained(frame.runtime_key, TOOL_DRAIN_TIMEOUT_MS, async () => {
                // Held closed across the download too, not merely drained
                // before it: swapping the binary under a live ACP session is
                // how an upgrade breaks a Run someone is watching (ADR 0016 §9),
                // and a materialize takes long enough for a new dispatch to
                // arrive. A drain that does not converge aborts the upgrade
                // rather than killing the Run.
                log(`install ${frame.runtime_key} ${managedInstallationId(frame.version)}`);
                const bridge = frame.runtime_key === "codex_cli" ? "codex-acp" : frame.runtime_key === "claude_code" ? "claude-agent-acp" : null;
                if (bridge && !(await ensurePackagedAdapter(bridge))) throw new Error("The Host adapter pack is unavailable");
                const manifest = await installTool(frame, log, undefined, journaledFrames.get(frame));
                log(`installed ${frame.runtime_key} ${managedInstallationId(frame.version)} → ${manifest.command}`);
                return managedInstallationId(frame.version);
              })
            // Removal takes the same door: it deletes a directory a Run could
            // be running out of, exactly like a replacement.
            : withRuntimeKeyDrained(frame.runtime_key, TOOL_DRAIN_TIMEOUT_MS, async () => {
                if (!(await uninstallTool(frame))) throw new Error(`${frame.runtime_key} ${managedInstallationId(frame.version)} is not installed`);
                log(`removed ${frame.runtime_key} ${managedInstallationId(frame.version)}`);
                return managedInstallationId(frame.version);
              });
          void action.then((installation) => {
            clearRuntimeOptionsCache(frame.runtime_key, installation);
            // Report the new capability now rather than on the next interval.
            sendHeartbeat();
            sink.send({ type: "tool_result", request_id: frame.request_id, ok: true, error: null, installation });
          }, fail);
          return;
        }
        case "ordinary_tool_request": {
          // Ordinary CLIs are not Runtimes: no drain or Runtime hold applies,
          // and a failure answers this request without touching any copy in use.
          void handleOrdinaryToolAction(frame.operation, log, frame.egress_transport ?? { mode: "direct" })
            .then((result) => {
              if (result.ok) sendHeartbeat();
              sink.send({ type: "ordinary_tool_result", request_id: frame.request_id, ...result });
            }, (error) => {
              sink.send({ type: "ordinary_tool_result", request_id: frame.request_id, ok: false, error: sanitizeFailure(error), tool: null });
            });
          return;
        }
        case "ordinary_account_request": {
          // Personal ordinary-tool account actions: fixed official commands in
          // this account's own directories; only the safe status returns.
          const { type: _type, request_id, ...request } = frame;
          void handleOrdinaryAccountRequest(request).then(
            (result) => sink.send({ type: "ordinary_account_result", request_id, ...result }),
            () => sink.send({ type: "ordinary_account_result", request_id, ok: false, error: "account_request_failed", status: null }),
          );
          return;
        }
        case "ordinary_account_session_open": {
          const { type: _type, ...session } = frame;
          void openOrdinaryAccountSession(session, (event) => {
            sink.send({ type: "ordinary_account_session_event", session_id: frame.session_id, event });
          }, log);
          return;
        }
        case "ordinary_account_session_close":
          closeOrdinaryAccountSession(frame.session_id);
          return;
        case "login_open": {
          try {
            // The login process executes versioned binaries even though its
            // state lives in the stable managed HOME. Refuse replacement while
            // that process is active, like a launch.
            if (isRuntimeKeyBeingReplaced(frame.runtime_key)) {
              throw new Error(`${frame.runtime_key} is being upgraded on this host; retry in a moment.`);
            }
            openLoginSession(frame, (payload) => {
              sink.send(payload);
              // A finished login changes what this host reports.
              if (payload.type === "login_exit") {
                clearRuntimeOptionsCache(frame.runtime_key, frame.installation);
                sendHeartbeat();
              }
            }, log);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            log(`login_open rejected: ${message}`);
            sink.send({ type: "login_output", session_id: frame.session_id, data: `${message}\n` });
            sink.send(refusedLoginExit(frame, message));
          }
          return;
        }
        case "login_input":
          loginSession(frame.session_id)?.write(frame.data);
          return;
        case "login_callback":
          loginSession(frame.session_id)?.callback?.(frame.url);
          return;
        case "login_close":
          loginSession(frame.session_id)?.close();
          return;
        case "ambient_import": {
          void (async () => {
            try {
              const request = toAmbientImportRequest(frame, runtimeProbes ?? [], await currentWorkspaces());
              if (frame.preview && frame.preview_cursor !== undefined) {
                const page = await browseAmbientSessions(request.target, request.cwd, frame.preview_cursor, resolveAcpLaunch);
                sink.send({
                  type: "ambient_import_result", request_id: frame.request_id, ok: true, error: null,
                  session_count: 0, listed_session_ids: null, candidates: page.sessions, next_cursor: page.next_cursor,
                });
                return;
              }
              if (frame.preview) {
                const preview = await countAmbientSessions(request.target, request.cwd, request.window_days, request.max_sessions, resolveAcpLaunch);
                if (!preview) throw new Error("This runtime does not support listing and loading sessions");
                const candidates = preview.sessions.map(({ session_id, title, updated_at }) => ({ session_id, title, updated_at }));
                sink.send({
                  type: "ambient_import_result", request_id: frame.request_id, ok: true, error: null,
                  session_count: 0, listed_session_ids: null, candidates,
                });
                return;
              }
              log(`ambient import ${request.target.runtime_key} in ${request.cwd}`);
              const { sessions, enumeration } = await importAmbientSessions(request, resolveAcpLaunch, log);
              for (const session of sessions) {
                // One frame per session rather than one for the whole import:
                // a folder's history is megabytes even after trimming, and a
                // single frame would have to be buffered whole on both ends.
                sink.send({ type: "ambient_import_session", request_id: frame.request_id, session });
              }
              // What the runtime still holds for this folder, before any
              // Rainver-side narrowing — the server needs it to decide which of
              // its own imports the machine no longer has, a question its own
              // records cannot answer. Null when the enumeration was
              // inconclusive, because "I found nothing" and "I could not tell"
              // must not both read as "everything here is gone".
              sink.send({
                type: "ambient_import_result",
                request_id: frame.request_id,
                ok: true,
                error: null,
                session_count: sessions.length,
                listed_session_ids: enumeration.conclusive ? enumeration.held : null,
              });
            } catch (error) {
              const message = sanitizeFailure(error);
              log(`ambient import failed: ${message}`);
              sink.send({ type: "ambient_import_result", request_id: frame.request_id, ok: false, error: message, session_count: 0, listed_session_ids: null });
            }
          })();
          return;
        }
        case "browser_request": {
          if (!helloAcked || registration.trust !== "trusted" || registration.host_id !== frame.request.host) return;
          // Apply control frames in arrival order using this authenticated
          // registration. Async config reloads could reorder them.
          void browserRequest(frame.request).catch(() => ({status:"unavailable" as const}))
            .then(reply => sendOnThisConnection({type:"browser_reply", request_id:frame.request_id, reply}))
            .catch(() => {});

          return;
        }
        case "folder_read": {
          const controller = new AbortController();
          folderReadControllers.set(frame.request_id, controller);
          void (async () => {
            try {
              const request = resolveFolderReadRequest(frame, await currentWorkspaces());
              const result = await performFolderRead(request, controller.signal);
              if (!controller.signal.aborted) sink.send(result);
            } catch (error) {
              if (controller.signal.aborted) return;
              const code = error instanceof FolderReadFrameError ? error.code : "read_failed";
              sink.send({
                type: "folder_read_result",
                request_id: frame.request_id,
                ok: false,
                error: code,
                message: sanitizeFailure(error),
              });
            } finally {
              if (folderReadControllers.get(frame.request_id) === controller) folderReadControllers.delete(frame.request_id);
            }
          })();
          return;
        }
        case "folder_read_cancel":
          folderReadControllers.get(frame.request_id)?.abort();
          return;
        case "folder_write": {
          void (async () => {
            try {
              const request = resolveFolderWriteRequest(frame, await currentWorkspaces());
              sink.send(await performFolderWrite(request));
            } catch (error) {
              const code = error instanceof FolderWriteFrameError ? error.code : "write_failed";
              sink.send({
                type: "folder_write_result",
                request_id: frame.request_id,
                ok: false,
                error: code,
                message: sanitizeFailure(error),
              });
            }
          })();
          return;
        }
      }
    };

    socket.addEventListener("close", (event) => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (archiveSweepTimer) clearInterval(archiveSweepTimer);
      if (taskWorktreeSweepTimer) clearInterval(taskWorktreeSweepTimer);
      stopSweepWake();
      if(sweepContinuation)clearTimeout(sweepContinuation);
      const wasAcked = helloAcked;
      helloAcked = false;
      if (updateRestartTimer) clearInterval(updateRestartTimer);
      sourceChannel.disconnect();
      runTools.disconnect(sendOnThisConnection);
      for (const controller of folderReadControllers.values()) controller.abort();
      folderReadControllers.clear();
      // A device-flow login nobody can see any more must not stay pending.
      closeAllOrdinaryAccountSessions();
      closeTerminalLoginSessions();
      interruptBrowserRequests();
      sink.unbindIfCurrent(sendOnThisConnection);
      if (isRevocationClose(event.code, event.reason)) {
        stopBrowsers();
        resolve("revoked");
        return;
      }
      // Settled here rather than left to the `helloAcked` rejection below:
      // that path reports it as an ordinary lost connection and retries on the
      // ≤30s backoff, which no update ever arrives during.
      if (isOutdatedDaemonClose(event.code, event.reason)) {
        resolve("outdated");
        return;
      }
      // A launch message already queued when close() was requested may have
      // registered a child before this event. Reconnect and retry later in
      // that case; the marker stays in place and no Run is interrupted.
      if (restartForUpdate && !hasInFlightRuns()) {
        void rm(updateRequestPath, { force: true }).then(() => resolve("update"), reject);
      }
      else if (wasAcked) resolve("disconnected");
      else {
        const reason = event.reason ? `, reason ${event.reason}` : "";
        reject(new Error(`connection closed before hello was acknowledged (code ${event.code}${reason})`));
      }
    });

    socket.addEventListener("error", () => {
      // "close" always follows "error" for the WebSocket standard's
      // connection-failure path; let that handler settle the promise.
    });
  });
}

type FailableRequestFrame = HostServerFrameOf<
  "command_run" | "task_run_settle" | "task_branch_delete"
  | "task_merge_prepare" | "task_merge_continue" | "task_merge_abort" | "task_merge_finish"
>;

const FAILABLE_REQUEST_TYPES: ReadonlySet<string> = new Set<FailableRequestFrame["type"]>([
  "command_run", "task_run_settle", "task_branch_delete",
  "task_merge_prepare", "task_merge_continue", "task_merge_abort", "task_merge_finish",
]);

/** The failure answer to a request whose handler threw before answering. */
export function requestFailureFrame(
  frame: Pick<FailableRequestFrame, "type" | "request_id">,
  error: string,
): HostDaemonFrame {
  const request_id = frame.request_id;
  switch (frame.type) {
    case "command_run":
      return { type: "command_result", request_id, exit_code: 1, stdout: "", stderr: "", timed_out: false, error };
    case "task_run_settle":
      return { type: "task_run_settle_result", request_id, ok: false, branch: null, commit: null, error };
    case "task_branch_delete":
      return { type: "task_branch_delete_result", request_id, ok: false, deleted: false, error };
    case "task_merge_prepare":
    case "task_merge_continue":
      return {
        type: "task_merge_step_result", request_id, ok: false, outcome: null, main_branch: null,
        onto_commit: null, task_commit: null, conflicted_files: [], error,
      };
    case "task_merge_abort":
      return { type: "task_merge_abort_result", request_id, ok: false, error };
    case "task_merge_finish":
      return { type: "task_merge_finish_result", request_id, ok: false, outcome: null, merged_commit: null, overlapping_files: [], error };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Hold the same kernel lease as local recovery for the daemon's full lifetime. */
export async function runService(options:{log?:(line:string)=>void}={}):Promise<void>{
 const release=process.platform==='linux'?await acquireDaemonLease(configDir()):async()=>{};
 try{await runServiceHeld(options);}finally{await release();}
}
