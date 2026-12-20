import {BrowserLifecycle} from './browserLifecycle.js';
import type { BrowserRequest, BrowserReply } from "@rainver/protocol";
import {performJobEffect,bindJobEffectAuthority,hasJobEffectAuthority} from '../jobs/effectAuthority.js';
import type { ManagedWorkspaceErrorCode, OrdinaryAccountResult, OrdinaryAccountSessionEvent, OrdinaryToolAction, OrdinaryToolId, OrdinaryToolResult, SourceExecution, SourceExecutionResult, SourceRequest, SourceResponse } from "@rainver/protocol";
import { randomUUID } from "node:crypto";
import type { FileContent, FileNode, GitDiff, GitStatus } from "@rainver/folder-read";
import type { FolderWriteDaemonError, GuidedLoginOutcome, GuidedLoginPrompt, HostDaemonFrameOf, HostLaunchFrame, HostLaunchPayload, HostServerFrame, HostServerFrameOf, HostUsageQuota } from "@rainver/protocol";

/** A request frame's payload: everything but the tag and the id the registry assigns. */
/** The daemon's answer to one journaled Host command send. `outcome: null`: no receipt reached this process. */
export interface HostCommandAnswer {
  sent: boolean;
  outcome: HostDaemonFrameOf<"host_command_result">["outcome"] | null;
  replayed: boolean;
  result: Record<string, unknown> | null;
  error: string | null;
}
export type HostRequestPayload<T extends HostServerFrame["type"]> = Omit<HostServerFrameOf<T>, "type" | "request_id">;

/**
 * What a host says when a Run ends. `egress` is present only for a strict
 * host, and only when the Run reached (or was refused) something: a paired
 * machine runs no proxy, and a Run that touched no network has nothing to
 * report.
 */
export type HostRunCompletion = Omit<HostDaemonFrameOf<"complete">, "type" | "run_id" | "launch_id">;
/** A launch's completion; `not_sent` when its frame never left this server (no Host knows the launch). */
export type HostLaunchCompletion = HostRunCompletion & { not_sent?: true };
/**
 * A Task branch request (settle, branch delete, the merge steps) and the reply
 * frame that answers it, whole. Prepare and continue share one reply shape.
 */
const TASK_BRANCH_REPLIES = {
  workspace_scope:"workspace_scope_result",
  workspace_integration: "workspace_integration_result",
  git_branch_align: "git_branch_align_result",
  execution_workspace_command: "execution_workspace_result",
  task_run_settle: "task_run_settle_result",
  task_branch_delete: "task_branch_delete_result",
  task_merge_prepare: "task_merge_step_result",
  task_merge_continue: "task_merge_step_result",
  task_merge_abort: "task_merge_abort_result",
  task_merge_finish: "task_merge_finish_result",
} as const;
type TaskBranchRequestType = keyof typeof TASK_BRANCH_REPLIES;
type TaskBranchReplyType = (typeof TASK_BRANCH_REPLIES)[TaskBranchRequestType];
export type TaskBranchReply<T extends TaskBranchRequestType> =
  Omit<HostDaemonFrameOf<(typeof TASK_BRANCH_REPLIES)[T]>, "type" | "request_id">;
type ReplyOf<F> = F extends unknown ? Omit<F, "type" | "request_id"> : never;
type AnyTaskBranchReply = ReplyOf<HostDaemonFrameOf<TaskBranchReplyType>>;
/** A transport failure, reported in the reply's own shape. */
function failedTaskBranchRequest(type: TaskBranchRequestType, error: string): AnyTaskBranchReply {
  switch (TASK_BRANCH_REPLIES[type]) {
    case "workspace_scope_result":return {ok:false,error,root_location_id:null,cwd_subpath:null};
    case "workspace_integration_result": return {ok:false,outcome:null,main_branch:null,onto_commit:null,candidate_commit:null,conflicted_files:[],error};
    case "git_branch_align_result": return {ok:false,error,outcome:null,previous_commit:null,aligned_commit:null,backup_ref:null,worktree_updated:false};
    case "execution_workspace_result": return {ok:false,branch:null,commit:null,error};
    case "task_run_settle_result": return { ok: false, branch: null, commit: null, error };
    case "task_branch_delete_result": return { ok: false, deleted: false, error };
    case "task_merge_step_result":
      return { ok: false, outcome: null, main_branch: null, onto_commit: null, task_commit: null, conflicted_files: [], error };
    case "task_merge_abort_result": return { ok: false, error };
    case "task_merge_finish_result":
      return { ok: false, outcome: null, merged_commit: null, overlapping_files: [], error };
  }
}
/**
 * A settle commits and removes a worktree, a branch delete removes one, and a
 * merge step squashes, rebases or fast-forwards: local git on a checkout the
 * size of the person's repository, each with its own ten-minute budget on the
 * host. A daemon that never answers must still fail.
 */
const TASK_BRANCH_REQUEST_TIMEOUT_MS = 15 * 60_000;
/** A `list_dirs` / `workspace_register` / `workspace_forget` reply, whole. */
type HostActionType = "list_dirs" | "workspace_register" | "workspace_forget" | "skill_scan" | "skill_read";
type HostActionResult<T extends HostActionType> = Omit<HostDaemonFrameOf<`${T}_result`>, "type" | "request_id">;
type AnyHostActionResult = { [T in HostActionType]: HostActionResult<T> }[HostActionType];
/** A transport failure, reported in the reply's own shape. */
function failedHostAction(type: HostActionType, error: string): AnyHostActionResult {
  if (type === "skill_scan") return { ok: false, result: null, error };
  if (type === "skill_read") return { ok: false, files: null, candidate: null, error };
  return type === "list_dirs"
    ? { ok: false, path: null, parent: null, dirs: [], truncated: false, error }
    : type === "workspace_register"
      ? { ok: false, workspace_id: null, display_path: null, error }
      : { ok: false, changed: false, error };
}
/**
 * Tracks which hosts currently hold a live WebSocket connection and lets
 * server code push job frames to a specific daemon and correlate its replies
 * back to the run that triggered them. One instance for this process: the
 * connection lives only in this process's memory, so every request path must
 * share it.
 *
 * Pending runs are tracked by run_id, not nested inside the connection
 * object, and survive a reconnect within `RECONNECT_GRACE_MS`. A brief
 * disconnect must not fail a run whose daemon-side process is still running
 * and will report its real outcome once reconnected.
 *
 * A disconnect that outlasts the grace window resolves the pending run as
 * `host_disconnected`. Do not add a distinct `interrupted` run status for
 * that. Retry policy, the supervisor, and finalization key off the existing
 * terminal statuses.
 */

export interface HostFrameSink {
  /** Typed against the wire contract: a frame that is not on it cannot be sent. */
  send(frame: HostServerFrame): void;
  close(code?: number, reason?: string): void;
}

const RECONNECT_GRACE_MS = 60_000;
const MAX_UNDELIVERED_STOPS_PER_HOST = 500;

interface PendingRun {
  hostId: string;
  /** This dispatch's nonce; a run frame carrying a different one is a previous attempt's. */
  launchId: string;
  onOutput?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  /**
   * Fires once the daemon confirms the run is registered and its child
   * process spawned. A bidirectional-protocol caller must wait for this
   * before sending the first `stdin` frame.
   */
  onLaunched?: () => void;
  resolveComplete: (result: HostLaunchCompletion) => void;
  /**
   * Whether `sink.send` was called with this launch's frame. Until then no
   * Host can know the launch, so every way this dispatch ends is `not_sent`;
   * after it, the frame may have left even when the call threw.
   */
  sent: boolean;
  graceTimer: ReturnType<typeof setTimeout> | null;
  /**
   * A controller-driven run needs live `stdin` / `stdin_close` for the whole
   * run. A frame sent while the host is briefly offline is queued and
   * redelivered in order when it reconnects. Do not drop it: the daemon and
   * the controller would each wait on a message that never arrives.
   */
  pendingStdin: Array<{ type: "stdin"; value: string } | { type: "stdin_close"; launch_id?: string }>;
  /**
   * The daemon queued this launch behind another Run writing the same
   * WorkspaceLocation (`waiting_for_workspace`) and has not started it yet.
   * Cleared by `launched`; gone with the entry on `complete`.
   */
  waitingForWorkspace: boolean;
}

interface HostConnection {
  sink: HostFrameSink | null;
  sourcesEnabled?:boolean;
}

/** What the daemon reports back for one `install_tool` / `uninstall_tool` request. */
/** Terminal report of one ambient-session import; sessions arrive before it, one frame each. */
type AmbientImportResult = Omit<HostDaemonFrameOf<"ambient_import_result">, "type" | "request_id">;

/**
 * What one `command_run` produced, plus whether the host answered at all —
 * a command that failed and a host that never replied are different facts and
 * a verifier has to be able to say which.
 */
interface HostCommandOutcome {
  development_verification?: import("@rainver/protocol").DevelopmentVerificationResult;
  ok: boolean;
  exit_code: number;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  error: string | null;
  /** The workspace's top-level names, when the request asked for them. */
  entries?: string[];
}

interface ToolInstallResult {
  ok: boolean;
  error: string | null;
  /** The installation id (`managed:<version>`) the action produced or removed. */
  installation: string | null;
  /** Native CLI version before and after an update or rollback. */
  from_version?: string | null;
  to_version?: string | null;
}

export type FolderReadKind = "tree" | "file" | "git_status" | "git_diff";
export type FolderReadFailureCode = "host_offline" | "host_timeout" | "location_unknown" | "path_forbidden" | "not_found" | "is_directory" | "too_large" | "read_failed" | "unsupported_platform";
/** What each `folder_read` kind returns, so callers keep the type the daemon produced. */
export interface FolderReadPayload {
  tree: FileNode;
  file: FileContent;
  git_status: GitStatus;
  git_diff: GitDiff;
}
export type FolderReadSuccess<K extends FolderReadKind = FolderReadKind> =
  { [Kind in K]: { ok: true; kind: Kind; result: FolderReadPayload[Kind] } }[K];
export type FolderReadFailure = { ok: false; error: FolderReadFailureCode; message?: string };
export type FolderReadResult<K extends FolderReadKind = FolderReadKind> = FolderReadSuccess<K> | FolderReadFailure;

export type FolderWriteFailureCode = "host_offline" | "host_timeout" | FolderWriteDaemonError;
export type FolderWriteSuccess = {
  ok: true;
  path: string;
  exists: boolean;
  sha256: string | null;
  size: number;
  line_count: number;
};
export type FolderWriteResult = FolderWriteSuccess | { ok: false; error: FolderWriteFailureCode; message?: string };

export interface ManagedWorkspaceResult {
  ok: boolean;
  changed: boolean;
  error: string | null;
  /** Journaled operations only (`managedWorkspaceOperations.ts`). */
  error_code?: ManagedWorkspaceErrorCode;
}

interface HostDirectoryListing {
  ok: boolean;
  path: string | null;
  parent: string | null;
  dirs: string[];
  truncated: boolean;
  error: string | null;
}

interface HostWorkspaceRegistration {
  ok: boolean;
  workspace_id: string | null;
  display_path: string | null;
  error: string | null;
}

/** What a daemon's login terminal sends back, frame by frame. */
type LoginSessionEvent =
  | { type: "output"; data: string }
  | { type: "callback_wanted"; port: number; authorize_url: string }
  | { type: "prompt"; prompt: GuidedLoginPrompt }
  | { type: "exit"; exit_code: number; logged_in: boolean | null; outcome?: GuidedLoginOutcome; detail?: string | null };

interface PendingLogin {
  hostId: string;
  onEvent: (event: LoginSessionEvent) => void;
}

/** Includes the artifact's 15-minute download budget and its health check. */
const TOOL_INSTALL_TIMEOUT_MS = 20 * 60 * 1000;
/** A status read, a server-verified status, or the official logout plus a fresh read. */
const ORDINARY_ACCOUNT_TIMEOUT_MS = 60 * 1000;
/** How much longer than the command's own budget the server waits, for the round trip and the daemon's own kill. */
const HOST_COMMAND_GRACE_MS = 30 * 1000;
/**
 * An import replays every changed session, and each replay starts an agent
 * process on the host. A folder with a month of history can take minutes; the
 * ceiling exists so a wedged runtime eventually frees the request, not to
 * bound normal work.
 */
const AMBIENT_IMPORT_TIMEOUT_MS = 20 * 60 * 1000;
const FOLDER_READ_TIMEOUT_MS = 15_000;
const FOLDER_WRITE_TIMEOUT_MS = 15_000;
const HOST_ACTION_TIMEOUT_MS = 15_000;
const MANAGED_WORKSPACE_TIMEOUT_MS = 15_000;
/**
 * Long enough for Codex to start its app-server and answer, short enough that
 * a refresh sweep over several copies does not stall behind one wedged CLI.
 */
const USAGE_PROBE_TIMEOUT_MS = 45_000;

function unavailableQuota(error: string): HostUsageQuota {
  return { available: false, session_pct: null, session_resets: null, week_pct: null, week_resets: null, error };
}

export class HostConnectionRegistry {
  private readonly stoppingAttempts = new Map<string, {
    hostId: string; runId: string; settle: (confirmed: boolean) => void;
  }>();
  private readonly sourceExecutions = new Map<string, {
    hostId: string; execution: SourceExecution; abort: AbortController;
    broker: (request: SourceRequest, signal: AbortSignal) => Promise<SourceResponse>;
    authorize?: (signal:AbortSignal)=>Promise<void>;
    settle: (result: SourceExecutionResult) => void; sequence: number; busy: boolean;
  }>();
  private readonly connections = new Map<string, HostConnection>();
  private readonly pending = new Map<string, PendingRun>();
  /** Journaled Host commands awaiting `host_command_result`; one per send. */
  private readonly pendingHostCommands = new Map<string, { hostId: string; resolve: (answer: HostCommandAnswer) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly pendingInstalls = new Map<string, { hostId: string; runtimeKey: string; action: string; resolve: (result: ToolInstallResult) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly pendingOrdinaryAccounts = new Map<string, { hostId: string; resolve: (result: OrdinaryAccountResult) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly ordinaryAccountSessions = new Map<string, { hostId: string; onEvent: (event: OrdinaryAccountSessionEvent) => void }>();
  private readonly pendingOrdinaryTools = new Map<string, { hostId: string; toolId: OrdinaryToolId; action: OrdinaryToolAction["action"]; resolve: (result: OrdinaryToolResult) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly launchWaiters = new Map<string, Array<{ runId: string; start: () => void; cancel: () => void }>>();
  private readonly pendingCommands = new Map<string, { hostId: string; resolve: (result: HostCommandOutcome) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly pendingImports = new Map<string, {
    hostId: string;
    onSession: (session: unknown) => void;
    resolve: (result: AmbientImportResult) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly pendingUsageProbes = new Map<string, {
    hostId: string;
    resolve: (quota: HostUsageQuota) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly pendingFolderReads = new Map<string, {
    hostId: string;
    kind: FolderReadKind;
    resolve: (result: FolderReadResult) => void;
    timer: ReturnType<typeof setTimeout>;
    onAbort?: () => void;
    signal?: AbortSignal;
  }>();
  private readonly pendingFolderWrites = new Map<string, {
    hostId: string;
    path: string;
    resolve: (result: FolderWriteResult) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  /** Generic single-frame host requests (list_dirs, workspace_register, workspace_forget). */
  private readonly pendingHostActions = new Map<string, {
    hostId: string;
    type: HostActionType;
    resolve: (result: AnyHostActionResult) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly pendingManagedWorkspaces = new Map<string, {
    hostId: string;
    resolve: (result: ManagedWorkspaceResult) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly pendingTaskBranchRequests = new Map<string, {
    hostId: string;
    type: TaskBranchRequestType;
    replyType: TaskBranchReplyType;
    resolve: (result: AnyTaskBranchReply) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  readonly browserPages=new BrowserLifecycle();
  private readonly browserCalls = new Map<string, {host: string; finish: (result: BrowserReply) => void}>();

  browser(request: BrowserRequest, signal?: AbortSignal, timeoutMs = 35_000): Promise<BrowserReply> {
    const sink = this.connections.get(request.host)?.sink;
    if (!sink || signal?.aborted) return Promise.resolve({status:"waiting_for_browser"});
    const id = randomUUID();
    return new Promise(resolve => {
      const cancel = (status: "disconnected" | "timed_out") => {
        if (!this.browserCalls.has(id)) return;
        finish({status});
        if(request.kind==='execute') void this.browser({kind:'pause',host:request.host,grant:request.grant,
          task:request.task,launch:request.launch,revision:request.revision}, undefined, 4500);
      };
      const abort = () => cancel("disconnected");
      const timer = setTimeout(() => cancel("timed_out"), timeoutMs);
      const finish = (result: BrowserReply) => {
        clearTimeout(timer);
        if(!this.browserCalls.delete(id)) return;
        if(request.kind==='stop' && !request.task && result.status==='released')
          this.browserPages.forget(request.host,request.grant);
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      this.browserCalls.set(id, {host:request.host, finish});
      signal?.addEventListener("abort", abort, {once:true});
      try {
        if(request.kind==='execute') {
          this.browserPages.track(request);
          if (request.parent_grant) this.browserPages.track({...request, grant:request.parent_grant});
        }
        sink.send({type:"browser_request", request_id:id, request});
      }
      catch { abort(); }
    });
  }

  browserReply(host: string, id: string, result: BrowserReply) {
    const call = this.browserCalls.get(id);
    if (call?.host === host) call.finish(result);
  }

  /**
   * Settles everything waiting on a host that has gone.
   *
   * Unlike a run, an import and an install have no reconnect grace: the
   * request behind them is an HTTP call someone is waiting on, and holding it
   * open for the full timeout after the host is already known to be gone is
   * a hang, not patience.
   */
  private failPendingRequests(hostId: string): void {
    for (const call of this.browserCalls.values()) if (call.host === hostId) call.finish({status:"disconnected"});
    for (const pending of this.sourceExecutions.values()) {
      if (pending.hostId === hostId) pending.settle({ status: "failed", output_json: null, error: "source_host_disconnected" });
    }
    for (const [requestId, pending] of this.pendingCommands) {
      if (pending.hostId !== hostId) continue;
      this.pendingCommands.delete(requestId);
      clearTimeout(pending.timer);
      // A verification recipe may have a five-minute budget; waiting it out
      // against a host that is known gone is a hang, not patience.
      pending.resolve({ ok: false, error: "host_disconnected", exit_code: 1, stdout: "", stderr: "", timed_out: false });
    }
    for (const [requestId, pending] of this.pendingHostCommands) {
      if (pending.hostId !== hostId) continue;
      this.pendingHostCommands.delete(requestId);
      clearTimeout(pending.timer);
      // Sent, and now unanswerable on this connection: the journal still knows.
      pending.resolve({ sent: true, outcome: null, replayed: false, result: null, error: "host_disconnected" });
    }
    for (const [requestId, pending] of this.pendingInstalls) {
      if (pending.hostId !== hostId) continue;
      this.pendingInstalls.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "host_disconnected", installation: null });
    }
    for (const [requestId, pending] of this.pendingOrdinaryAccounts) {
      if (pending.hostId !== hostId) continue;
      this.pendingOrdinaryAccounts.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "host_disconnected", status: null });
    }
    this.endHostLogins(hostId);
    this.endHostOrdinaryAccountSessions(hostId);
    for (const [requestId, pending] of this.pendingOrdinaryTools) {
      if (pending.hostId !== hostId) continue;
      this.pendingOrdinaryTools.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "host_disconnected", tool: null });
    }
    for (const [requestId, pending] of this.pendingImports) {
      if (pending.hostId !== hostId) continue;
      this.pendingImports.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "host_disconnected", session_count: 0, listed_session_ids: null });
    }
    for (const [requestId, pending] of this.pendingFolderReads) {
      if (pending.hostId !== hostId) continue;
      this.pendingFolderReads.delete(requestId);
      clearTimeout(pending.timer);
      pending.onAbort && pending.signal?.removeEventListener("abort", pending.onAbort);
      pending.resolve({ ok: false, error: "host_offline" });
    }
    for (const [requestId, pending] of this.pendingFolderWrites) {
      if (pending.hostId !== hostId) continue;
      this.pendingFolderWrites.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "host_offline" });
    }
    for (const [requestId, pending] of this.pendingUsageProbes) {
      if (pending.hostId !== hostId) continue;
      this.pendingUsageProbes.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve(unavailableQuota("This host went offline before it answered."));
    }
    for (const [requestId, pending] of this.pendingManagedWorkspaces) {
      if (pending.hostId !== hostId) continue;
      this.pendingManagedWorkspaces.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, changed: false, error: "host_offline" });
    }
    for (const [requestId, pending] of this.pendingHostActions) {
      if (pending.hostId !== hostId) continue;
      this.pendingHostActions.delete(requestId);
      clearTimeout(pending.timer);
      // The frame already left: whether the Host acted is unknown, which `host_offline` ("never sent") would deny.
      pending.resolve(failedHostAction(pending.type, "host_disconnected"));
    }
    for (const [requestId, pending] of this.pendingTaskBranchRequests) {
      if (pending.hostId !== hostId) continue;
      this.pendingTaskBranchRequests.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve(failedTaskBranchRequest(pending.type, "host_offline"));
    }
  }
  private readonly logins = new Map<string, PendingLogin>();
  /**
   * Undelivered stops this process owes a host that was offline when they were due, one per
   * launch attempt: a `terminate` that could not be sent, and every dispatch
   * given up as `host_disconnected` after the reconnect grace window. The
   * daemon may still be running such an attempt — or still have it queued
   * for its Location, which would start it long after this process reported
   * it failed — so they are sent the moment the host is back, each naming
   * its launch so a retry of the same run id is untouched. Bounded per host;
   * a daemon that restarts in between has lost those attempts anyway.
   */
  private readonly undeliveredStops = new Map<string, Map<string, { runId: string; force: boolean }>>();

  /** Hosts revoked in this process's lifetime: they never reconnect, so nothing is owed to them. */
  private readonly revokedHosts = new Set<string>();

  /**
   * Drops what this process would otherwise keep for a revoked host until it
   * reconnected — which it never will. Its daemon stops its own Runs on the
   * revocation close (`stopAllRunsForRevocation`).
   */
  forgetRevokedHost(hostId: string): void {
    this.revokedHosts.add(hostId);
    this.undeliveredStops.delete(hostId);
  }

  private owedStop(hostId: string, runId: string, launchId: string, force: boolean): void {
    if (this.revokedHosts.has(hostId)) return;
    const stops = this.undeliveredStops.get(hostId) ?? new Map<string, { runId: string; force: boolean }>();
    const previous = stops.get(launchId);
    stops.set(launchId, { runId, force: force || previous?.force === true });
    while (stops.size > MAX_UNDELIVERED_STOPS_PER_HOST) stops.delete(stops.keys().next().value!);
    this.undeliveredStops.set(hostId, stops);
  }

  registerConnection(hostId: string, sink: HostFrameSink, sourcesEnabled=false, reconcileRuns=false): boolean {
    // Revoked after its hello authenticated but before it got here: the
    // revoke's `closeConnection` found nothing to close, and the token is
    // already gone, so this socket must not become the host's live
    // connection — `isOnline` would otherwise dispatch Runs to a revoked host.
    if (this.revokedHosts.has(hostId)) {
      sink.close(1008, "host_revoked");
      return false;
    }
    // A second connection from the same host (e.g. daemon restart racing its
    // own reconnect) replaces the stale one rather than stacking silently.
    // Sources have no reconnect grace: the broker grant belongs to this connection.
    for (const pending of this.sourceExecutions.values()) {
      if (pending.hostId === hostId) pending.settle({status:"failed",output_json:null,error:"source_host_disconnected"});
    }
    const previousSink = this.connections.get(hostId)?.sink;
    if (previousSink && previousSink !== sink) {
      this.endHostLogins(hostId);
      this.endHostOrdinaryAccountSessions(hostId);
      previousSink.close(1000, "superseded_by_new_connection");
    }
    this.connections.set(hostId, { sink, sourcesEnabled });
    for (const [runId, pendingRun] of this.pending) {
      if (pendingRun.hostId !== hostId) continue;
      // Still waiting for its Job admission on the connection this one replaced: its frame never
      // left and never will (the admission's send finds the socket changed), so no Host can report it.
      if (!pendingRun.sent && previousSink !== sink) { this.settleUnsent(hostId, runId, pendingRun.launchId, "host_offline"); continue; }
      if (reconcileRuns) this.awaitReconnectedRun(runId, pendingRun);
      else this.resumePendingRun(sink, runId, pendingRun);
    }
    const stops = this.undeliveredStops.get(hostId);
    this.undeliveredStops.delete(hostId);
    for (const [launchId, stop] of stops ?? []) {
      sink.send({ type: "terminate", run_id: stop.runId, launch_id: launchId, force: stop.force });
    }
    return true;
  }

  /** Sent after hello_ack, when the daemon has rebound its retained frames. */
  probeReconnectedRuns(hostId: string, sink: HostFrameSink): void {
    if (this.connections.get(hostId)?.sink !== sink) return;
    for (const [runId, pending] of this.pending) {
      if (pending.hostId === hostId && pending.graceTimer) {
        sink.send({ type: "run_reconnect_probe", run_id: runId, launch_id: pending.launchId });
      }
    }
  }

  receiveReconnectedRun(hostId: string, sink: HostFrameSink, frame: HostDaemonFrameOf<"run_reconnect_state">): void {
    if (this.connections.get(hostId)?.sink !== sink) return;
    const pending = this.currentDispatch(hostId, frame.run_id, frame.launch_id);
    if (!pending?.graceTimer) return;
    if (frame.phase === "missing") {
      // `missing` means unknown for a frame that was handed over, but certain for one that never was.
      this.finishPendingRun(frame.run_id, pending, {exit_code: -1, timed_out: false, error: "host_disconnected", ...(!pending.sent && { not_sent: true as const })});
      return;
    }
    if (frame.phase === "launched") this.receiveLaunched(hostId, frame.run_id, frame.launch_id);
    if (frame.phase === "waiting_for_workspace") pending.waitingForWorkspace = true;
    this.resumePendingRun(sink, frame.run_id, pending);
  }

  private resumePendingRun(sink: HostFrameSink, runId: string, pending: PendingRun): void {
    if (pending.graceTimer) clearTimeout(pending.graceTimer);
    pending.graceTimer = null;
    const queued = pending.pendingStdin;
    pending.pendingStdin = [];
    for (const frame of queued) sink.send({ ...frame, run_id: runId });
  }

  private awaitReconnectedRun(runId: string, pending: PendingRun): void {
    if (pending.graceTimer) return;
    pending.graceTimer = setTimeout(() => {
      if (this.pending.get(runId) !== pending) return;
      try { this.sendTerminate(pending.hostId, runId, true); }
      catch { this.owedStop(pending.hostId, runId, pending.launchId, true); }
      this.finishPendingRun(runId, pending, { exit_code: -1, timed_out: false, error: "host_disconnected", ...(!pending.sent && { not_sent: true as const }) });
    }, RECONNECT_GRACE_MS);
    pending.graceTimer.unref?.();
  }

  /**
   * Returns whether `sink` was the host's live connection. A superseded or
   * never-registered sink changes nothing and reports false, so the caller
   * can tell a host that went offline from a host that merely reconnected.
   */
  unregisterConnection(hostId: string, sink: HostFrameSink, sourcesEnabled=false): boolean {
    const connection = this.connections.get(hostId);
    if (!connection || connection.sink !== sink) return false;
    connection.sink = null;
    for (const [runId, pendingRun] of this.pending) {
      if (pendingRun.hostId !== hostId) continue;
      // A frame still waiting for its admission was never handed to this socket: it is settled as
      // not sent now, rather than probed after a reconnect that could only answer `missing`.
      if (!pendingRun.sent) this.settleUnsent(hostId, runId, pendingRun.launchId, "host_offline");
      else this.awaitReconnectedRun(runId, pendingRun);
    }
    this.failPendingRequests(hostId);
    return true;
  }

  isOnline(hostId: string): boolean {
    return this.connections.get(hostId)?.sink != null;
  }

  /**
   * Closes a host's live connection immediately, if it has one — used on
   * revoke so "revoke = cut off now" holds even for a daemon that was
   * already connected when its token was revoked (the WS `close` handler
   * calls `unregisterConnection`, which starts pending runs down the normal
   * grace-period path rather than failing them out instantly here).
   */
  closeConnection(hostId: string, code?: number, reason?: string): void {
    this.connections.get(hostId)?.sink?.close(code, reason);
  }

  /**
   * Sends the launch frame and returns a promise that resolves on the matching
   * `complete` frame. The payload is typed against the shared wire contract
   * (`HostLaunchFrameSchema`), which the daemon's parser is tested against:
   * a field that is not on the contract cannot be sent, and one that is
   * cannot be dropped on the other side unnoticed.
   */
  /**
   * How many Runs this host is already executing, by the dispatches this
   * process is still waiting on. It is the same number the cap is about: a
   * pending entry exists from the moment a `launch` is sent until the Run
   * settles, including across a reconnect grace window.
   */
  private inFlightFor(hostId: string): number {
    let count = 0;
    for (const entry of this.pending.values()) if (entry.hostId === hostId) count += 1;
    return count;
  }

  /** Starting a waiter reserves the slot synchronously in `pending`. */
  private releaseSlot(hostId: string): void {
    const waiters = this.launchWaiters.get(hostId);
    const next = waiters?.shift();
    if (waiters && waiters.length === 0) this.launchWaiters.delete(hostId);
    next?.start();
  }

  dispatchLaunch(
    hostId: string,
    runId: string,
    frame: HostLaunchPayload,
    onOutput?: (chunk: string) => void,
    onStderr?: (chunk: string) => void,
    onLaunched?: () => void,
    maxConcurrentRuns: number | null = null,
    /** The attempt's recorded launch nonce; the registry mints one only for callers that recorded none. */
    launchId: string = randomUUID(),
    /**
     * Called once the frame was handed to the Host connection (or that call
     * threw, so it may have left): from then on a stop must reach the Host.
     * Never called for a launch that ends `not_sent`.
     */
    onSent?: () => void,
  ): Promise<HostLaunchCompletion> {
    // A slot can become available on a different socket callback, long after
    // this worker lost its Job. Carry the credential into the actual send.
    const start=bindJobEffectAuthority(()=>this.sendLaunch(hostId,runId,frame,launchId,onOutput,onStderr,onLaunched,onSent));
    if (!maxConcurrentRuns || this.inFlightFor(hostId) < maxConcurrentRuns) {
      return start();
    }
    return new Promise((resolve) => {
      const waiters = this.launchWaiters.get(hostId) ?? [];
      waiters.push({
        runId,
        start: () => { resolve(start()); },
        cancel: () => resolve({ exit_code: -1, timed_out: false, error: "run_abandoned_before_launch", not_sent: true }),
      });
      this.launchWaiters.set(hostId, waiters);
    });
  }

  private sendLaunch(
    hostId: string,
    runId: string,
    frame: HostLaunchPayload,
    launchId: string,
    onOutput?: (chunk: string) => void,
    onStderr?: (chunk: string) => void,
    onLaunched?: () => void,
    onSent?: () => void,
  ): Promise<HostLaunchCompletion> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) {
      this.releaseSlot(hostId);
      return Promise.resolve({ exit_code: -1, timed_out: false, error: "host_offline", not_sent: true });
    }
    const sink = connection.sink;
    // A retry of the same Run before its earlier attempt reported (the
    // supervisor reuses the run id within seconds of a timed-out attempt's
    // kill). The earlier dispatch is settled here rather than replaced in
    // place: its promise is what releases the slot it held, and a slot whose
    // release never fires stays idle while other Runs wait for it.
    const previous = this.pending.get(runId);
    if (previous) {
      if (previous.graceTimer) clearTimeout(previous.graceTimer);
      // An earlier dispatch still waiting for its admission never left: no Host holds it.
      previous.resolveComplete({ exit_code: -1, timed_out: false, error: "superseded_by_retry", ...(!previous.sent && { not_sent: true as const }) });
    }
    const completion = new Promise<HostLaunchCompletion>((resolve) => {
      this.pending.set(runId, { hostId, launchId, onOutput, onStderr, onLaunched, resolveComplete: resolve, sent: false, graceTimer: null, pendingStdin: [], waitingForWorkspace: false });
    });
    const launch: HostLaunchFrame = { ...frame, type: "launch", run_id: runId, launch_id: launchId };
    const send=()=>{
      // A Run may have stopped while the Job admission write waited. The
      // reserved pending entry also preserves Host capacity during that wait.
      const pending=this.currentDispatch(hostId,runId,launchId);
      if(!pending)return;
      // The connection was replaced while admission waited: this frame was never handed to any socket.
      if(this.connections.get(hostId)?.sink!==sink){this.settleUnsent(hostId,runId,launchId,'host_offline');return;}
      pending.sent=true;
      // From here the frame may have left even if the call throws: the outcome is not known, so it is not `not_sent`.
      try {sink.send(launch);}catch{onSent?.();this.receiveComplete(hostId,runId,{exit_code:-1,timed_out:false,error:'host_offline'},launchId);return;}
      onSent?.();
    };
    // Admission refused before the effect ran: the frame was never handed over.
    if(hasJobEffectAuthority())void performJobEffect(send).catch(()=>{if(!this.currentDispatch(hostId,runId,launchId)?.sent)this.settleUnsent(hostId,runId,launchId,'job_execution_authority_lost');else this.receiveComplete(hostId,runId,{exit_code:-1,timed_out:false,error:'job_execution_authority_lost'},launchId);});
    else send();
    // Every path that resolves this promise is a Run that has stopped
    // executing — a `complete` frame, a host that was offline, a disconnect
    // that outlasted its grace window — so releasing here covers them all
    // without each having to remember to.
    return completion.finally(() => { this.releaseSlot(hostId); });
  }

  sendTerminate(hostId: string, runId: string, force: boolean): boolean {
    // A run still waiting for a slot has no process to signal and the daemon
    // has never heard of it — dropping the frame there and doing nothing else
    // would leave it to launch when a slot freed. Marking it abandoned is what
    // actually stops it.
    const waiters = this.launchWaiters.get(hostId);
    const queuedIndex = waiters?.findIndex((waiter) => waiter.runId === runId) ?? -1;
    if (waiters && queuedIndex >= 0) {
      const [queued] = waiters.splice(queuedIndex, 1);
      if (!waiters.length) this.launchWaiters.delete(hostId);
      queued!.cancel();
      return true;
    }
    // The attempt this process is waiting on, so the stop cannot reach a
    // different attempt of the same run id on the host.
    const pending = this.pending.get(runId);
    const launchId = pending?.hostId === hostId ? pending.launchId : undefined;
    // Its frame is still waiting for the Job admission write: no Host has heard of it, so it is abandoned here.
    if (pending && launchId && !pending.sent) {
      this.settleUnsent(hostId, runId, launchId, "run_abandoned_before_launch");
      return true;
    }
    const connection = this.connections.get(hostId);
    if (!connection?.sink) {
      if (launchId) this.owedStop(hostId, runId, launchId, force);
      return false;
    }
    connection.sink.send({ type: "terminate", run_id: runId, force, ...(launchId ? { launch_id: launchId } : {}) });
    return true;
  }

  /** Recover a persisted dispatch after this server lost its in-process registry. */
  stopAttempt(hostId: string, runId: string, launchId: string, timeoutMs = 10_000, force = true): Promise<boolean> {
    const sink = this.connections.get(hostId)?.sink;
    if (!sink) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle(false), timeoutMs);
      timer.unref?.();
      const settle = (confirmed: boolean) => {
        clearTimeout(timer);
        if (this.stoppingAttempts.get(launchId)?.settle === settle) this.stoppingAttempts.delete(launchId);
        resolve(confirmed);
      };
      this.stoppingAttempts.get(launchId)?.settle(false);
      this.stoppingAttempts.set(launchId, { hostId, runId, settle });
      try { sink.send({ type: "terminate", run_id: runId, launch_id: launchId, force }); }
      catch { settle(false); }
    });
  }

  /**
   * Drives a bidirectional-protocol run's child stdin across the run's
   * lifetime. If the host is briefly offline, the frame is queued on the
   * pending run (see `PendingRun.pendingStdin`) and redelivered once
   * `registerConnection` sees this host reconnect, rather than silently
   * dropped — the same reconnect tolerance `output`/`complete` already get.
   */
  sendStdin(hostId: string, runId: string, value: string): boolean {
    const connection = this.connections.get(hostId);
    const pending = this.pending.get(runId);
    if (connection?.sink && !(pending?.hostId === hostId && pending.graceTimer)) {
      connection.sink.send({ type: "stdin", run_id: runId, value });
      return true;
    }
    if (pending?.hostId === hostId) pending.pendingStdin.push({ type: "stdin", value });
    return false;
  }

  /** Signals the daemon to close the run's child stdin, ending an interactive protocol session's input stream. Queued and redelivered the same way `sendStdin` is if the host is briefly offline. */
  sendStdinClose(hostId: string, runId: string, launchId?: string): boolean {
    const connection = this.connections.get(hostId);
    const pending = this.pending.get(runId);
    if (launchId && (pending?.hostId !== hostId || pending.launchId !== launchId)) return false;
    const close = { type: "stdin_close" as const, ...(launchId ? { launch_id: launchId } : {}) };
    if (connection?.sink && !(pending?.hostId === hostId && pending.graceTimer)) {
      connection.sink.send({ ...close, run_id: runId });
      return true;
    }
    if (pending?.hostId === hostId) pending.pendingStdin.push(close);
    return false;
  }

  /**
   * Asks a daemon to install a tool into its managed tools directory and
   * resolves with its report. Unlike a run, an install has no reconnect
   * grace: a daemon that drops mid-install starts over on the next request,
   * and the operator sees the failure now rather than after a grace period.
   */
  toolOperations(hostId: string): Array<{ runtime_key: string; action: string }> {
    return [...this.pendingInstalls.values()].filter(item => item.hostId === hostId)
      .map(item => ({ runtime_key: item.runtimeKey, action: item.action }));
  }

  requestToolAction<T extends "install_tool" | "uninstall_tool" | "rollback_tool" | "update_own_tool" | "managed_cli">(hostId: string, type: T, frame: HostRequestPayload<T>): Promise<ToolInstallResult> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return Promise.resolve({ ok: false, error: "host_offline", installation: null });
    if (this.toolOperations(hostId).some(item => item.runtime_key === frame.runtime_key)) {
      return Promise.resolve({ ok: false, error: "A CLI operation is already in progress on this host.", installation: null });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingInstalls.delete(requestId);
        resolve({ ok: false, error: "install_timed_out", installation: null });
      }, TOOL_INSTALL_TIMEOUT_MS);
      timer.unref?.();
      this.pendingInstalls.set(requestId, { hostId, runtimeKey: frame.runtime_key, action: type === "managed_cli" && (frame as unknown as HostRequestPayload<"managed_cli">).operation.action === "rollback" ? "rollback_tool" : type, resolve, timer });
      connection.sink!.send({ ...frame, type, request_id: requestId } as HostServerFrameOf<T>);
    });
  }

  /**
   * Sends one journaled Host command (`host_command`) and resolves with the
   * daemon's receipt. `sent: false` only when no frame left (no connection,
   * or the socket refused it synchronously); every other answer — including a
   * timeout or a disconnect — means the Host may hold the command, and a
   * repeat of the same `command_id` is what resolves it.
   */
  requestHostCommand(hostId: string, frame: Omit<HostServerFrameOf<"host_command">, "type" | "request_id">, timeoutMs: number): Promise<HostCommandAnswer> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return Promise.resolve({ sent: false, outcome: null, replayed: false, result: null, error: "host_offline" });
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingHostCommands.delete(requestId);
        resolve({ sent: true, outcome: null, replayed: false, result: null, error: "host_timeout" });
      }, timeoutMs);
      timer.unref?.();
      this.pendingHostCommands.set(requestId, { hostId, resolve, timer });
      try {
        connection.sink!.send({ type: "host_command", request_id: requestId, ...frame, command: { ...frame.command, request_id: requestId } } as HostServerFrameOf<"host_command">);
      } catch {
        clearTimeout(timer);
        this.pendingHostCommands.delete(requestId);
        resolve({ sent: false, outcome: null, replayed: false, result: null, error: "host_send_failed" });
      }
    });
  }

  receiveHostCommandResult(hostId: string, frame: HostDaemonFrameOf<"host_command_result">): void {
    const pending = this.pendingHostCommands.get(frame.request_id);
    if (!pending || pending.hostId !== hostId) return;
    clearTimeout(pending.timer);
    this.pendingHostCommands.delete(frame.request_id);
    pending.resolve({ sent: true, outcome: frame.outcome, replayed: frame.replayed, result: frame.result, error: frame.error });
  }

  /** Ordinary CLI tool operations in flight on this host, one per tool at most. */
  ordinaryToolOperations(hostId: string): Array<{ tool_id: OrdinaryToolId; action: OrdinaryToolAction["action"] }> {
    return [...this.pendingOrdinaryTools.values()].filter(item => item.hostId === hostId)
      .map(item => ({ tool_id: item.toolId, action: item.action }));
  }

  /**
   * One ordinary CLI tool operation (`ordinaryTools.ts`). Callers check that
   * the daemon reports the ordinary-tools protocol first; this never retries
   * and never falls back to another path when the host is offline.
   */
  requestOrdinaryTool(hostId: string, frame: HostRequestPayload<"ordinary_tool_request">): Promise<OrdinaryToolResult> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return Promise.resolve({ ok: false, error: "host_offline", tool: null });
    if (this.ordinaryToolOperations(hostId).some(item => item.tool_id === frame.operation.tool_id)) {
      return Promise.resolve({ ok: false, error: "An operation on this tool is already in progress on this host.", tool: null });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingOrdinaryTools.delete(requestId);
        resolve({ ok: false, error: "tool_operation_timed_out", tool: null });
      }, TOOL_INSTALL_TIMEOUT_MS);
      timer.unref?.();
      this.pendingOrdinaryTools.set(requestId, { hostId, toolId: frame.operation.tool_id, action: frame.operation.action, resolve, timer });
      connection.sink!.send({ ...frame, type: "ordinary_tool_request", request_id: requestId });
    });
  }

  /** One personal account action; the account key is the caller's, derived by the route. */
  requestOrdinaryAccount(hostId: string, frame: HostRequestPayload<"ordinary_account_request">): Promise<OrdinaryAccountResult> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return Promise.resolve({ ok: false, error: "host_offline", status: null });
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingOrdinaryAccounts.delete(requestId);
        resolve({ ok: false, error: "account_request_timed_out", status: null });
      }, ORDINARY_ACCOUNT_TIMEOUT_MS);
      timer.unref?.();
      this.pendingOrdinaryAccounts.set(requestId, { hostId, resolve, timer });
      connection.sink!.send({ ...frame, type: "ordinary_account_request", request_id: requestId });
    });
  }

  receiveOrdinaryAccountResult(hostId: string, requestId: string, result: OrdinaryAccountResult): void {
    const pending = this.pendingOrdinaryAccounts.get(requestId);
    if (!pending || pending.hostId !== hostId) return;
    clearTimeout(pending.timer);
    this.pendingOrdinaryAccounts.delete(requestId);
    pending.resolve(result);
  }

  /**
   * Starts a personal setup/login session. The id is the registry's, never a
   * client's; events reach only `onEvent`, which the route binds to the
   * person who opened it. A disconnect ends it with `host_disconnected`.
   */
  openOrdinaryAccountSession(
    hostId: string,
    frame: Omit<HostServerFrameOf<"ordinary_account_session_open">, "type" | "session_id">,
    onEvent: (event: OrdinaryAccountSessionEvent) => void,
  ): string | null {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return null;
    const sessionId = randomUUID();
    this.ordinaryAccountSessions.set(sessionId, { hostId, onEvent });
    connection.sink.send({ ...frame, type: "ordinary_account_session_open", session_id: sessionId });
    return sessionId;
  }

  closeOrdinaryAccountSession(hostId: string, sessionId: string): void {
    const session = this.ordinaryAccountSessions.get(sessionId);
    if (!session || session.hostId !== hostId) return;
    this.ordinaryAccountSessions.delete(sessionId);
    this.connections.get(hostId)?.sink?.send({ type: "ordinary_account_session_close", session_id: sessionId });
  }

  /** Asks the daemon to stop a session but keeps listening, so its `exit` still reaches the stream. */
  cancelOrdinaryAccountSession(hostId: string, sessionId: string): void {
    if (this.ordinaryAccountSessions.get(sessionId)?.hostId !== hostId) return;
    this.connections.get(hostId)?.sink?.send({ type: "ordinary_account_session_close", session_id: sessionId });
  }

  private endHostOrdinaryAccountSessions(hostId: string): void {
    for (const [sessionId, session] of this.ordinaryAccountSessions) {
      if (session.hostId !== hostId) continue;
      this.receiveOrdinaryAccountSessionEvent(hostId, sessionId, {
        kind: "exit", outcome: "failed", error: "host_disconnected", status: null,
      });
    }
  }

  receiveOrdinaryAccountSessionEvent(hostId: string, sessionId: string, event: OrdinaryAccountSessionEvent): void {
    const session = this.ordinaryAccountSessions.get(sessionId);
    if (!session || session.hostId !== hostId) return;
    if (event.kind === "exit") this.ordinaryAccountSessions.delete(sessionId);
    session.onEvent(event);
  }

  receiveOrdinaryToolResult(hostId: string, requestId: string, result: OrdinaryToolResult): void {
    const pending = this.pendingOrdinaryTools.get(requestId);
    if (!pending || pending.hostId !== hostId) return;
    clearTimeout(pending.timer);
    this.pendingOrdinaryTools.delete(requestId);
    pending.resolve(result);
  }

  /**
   * Asks a daemon to replay a folder's ambient CLI sessions.
   *
   * Sessions stream back one frame each rather than as one reply: a folder's
   * history is megabytes even after trimming, and a single frame would have to
   * be buffered whole on both ends. The promise settles on the daemon's
   * terminal report, or on the timeout — replaying a session starts an agent
   * process, so the ceiling is minutes rather than the seconds an install gets.
   */
  requestAmbientImport(
    hostId: string,
    frame: HostRequestPayload<"ambient_import">,
    onSession: (session: unknown) => void,
  ): Promise<AmbientImportResult> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return Promise.resolve({ ok: false, error: "host_offline", session_count: 0, listed_session_ids: null });
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingImports.delete(requestId);
        resolve({ ok: false, error: "ambient_import_timed_out", session_count: 0, listed_session_ids: null });
      }, frame.preview ? 30_000 : AMBIENT_IMPORT_TIMEOUT_MS);
      timer.unref?.();
      this.pendingImports.set(requestId, { hostId, onSession, resolve, timer });
      connection.sink!.send({ ...frame, type: "ambient_import", request_id: requestId });
    });
  }

  receiveAmbientImportSession(hostId: string, requestId: string, session: unknown): void {
    const pending = this.pendingImports.get(requestId);
    if (!pending || pending.hostId !== hostId) return;
    pending.onSession(session);
  }

  receiveAmbientImportResult(hostId: string, requestId: string, result: AmbientImportResult): void {
    const pending = this.pendingImports.get(requestId);
    if (!pending || pending.hostId !== hostId) return;
    this.pendingImports.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  /**
   * Asks a host how much of one copy's subscription is left.
   *
   * The answer is always a quota, never a rejection: "unavailable, because …"
   * is what the host card shows, and a thrown error here would only turn one
   * unreadable copy into a failed page.
   */
  requestUsageProbe(hostId: string, frame: Omit<HostRequestPayload<"usage_probe">, "timeout_seconds">): Promise<HostUsageQuota> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return Promise.resolve(unavailableQuota("This host is offline."));
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingUsageProbes.delete(requestId);
        resolve(unavailableQuota("This host did not answer in time."));
      }, USAGE_PROBE_TIMEOUT_MS);
      timer.unref?.();
      this.pendingUsageProbes.set(requestId, { hostId, resolve, timer });
      try {
        connection.sink!.send({
          ...frame,
          type: "usage_probe",
          request_id: requestId,
          // The host gives up first, so a probe that hangs comes back with the
          // runtime's own reason rather than this timeout's.
          timeout_seconds: Math.floor(USAGE_PROBE_TIMEOUT_MS / 1000) - 5,
        });
      } catch {
        clearTimeout(timer);
        this.pendingUsageProbes.delete(requestId);
        resolve(unavailableQuota("This host is offline."));
      }
    });
  }

  receiveUsageProbeResult(hostId: string, requestId: string, quota: HostUsageQuota): void {
    const pending = this.pendingUsageProbes.get(requestId);
    if (!pending || pending.hostId !== hostId) return;
    clearTimeout(pending.timer);
    this.pendingUsageProbes.delete(requestId);
    pending.resolve(quota);
  }

  /** Asks a daemon for one bounded live tree/file/Git read. */
  requestFolderRead<K extends FolderReadKind>(hostId: string, frame: HostRequestPayload<"folder_read"> & { kind: K }, signal?: AbortSignal): Promise<FolderReadResult<K>> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return Promise.resolve({ ok: false, error: "host_offline" });
    const kind = frame.kind;
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const pending = this.pendingFolderReads.get(requestId);
        if (!pending) return;
        this.pendingFolderReads.delete(requestId);
        clearTimeout(pending.timer);
        try {
          connection.sink?.send({ type: "folder_read_cancel", request_id: requestId });
        } catch {
          // The host is already unavailable; rejecting the caller is enough.
        }
        const error = new Error("folder read cancelled");
        error.name = "AbortError";
        reject(error);
      };
      const timer = setTimeout(() => {
        this.pendingFolderReads.delete(requestId);
        signal?.removeEventListener("abort", onAbort);
        resolve({ ok: false, error: "host_timeout" });
      }, FOLDER_READ_TIMEOUT_MS);
      timer.unref?.();
      this.pendingFolderReads.set(requestId, { hostId, kind, resolve: resolve as (result: FolderReadResult) => void, timer, onAbort, signal });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        connection.sink!.send({ ...frame, type: "folder_read", request_id: requestId });
      } catch {
        clearTimeout(timer);
        this.pendingFolderReads.delete(requestId);
        signal?.removeEventListener("abort", onAbort);
        resolve({ ok: false, error: "host_offline" });
      }
    });
  }

  /** Routes a daemon's single-frame folder read response to its caller. */
  receiveFolderReadResult(hostId: string, requestId: string, result: FolderReadResult): void {
    const pending = this.pendingFolderReads.get(requestId);
    if (!pending || pending.hostId !== hostId) return;
    if (result.ok && result.kind !== pending.kind) return;
    clearTimeout(pending.timer);
    this.pendingFolderReads.delete(requestId);
    if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
    pending.resolve(result);
  }

  /** Sends one user-initiated File-page write to the daemon owning a Location. */
  requestFolderWrite(
    hostId: string,
    frame: HostRequestPayload<"folder_write">,
  ): Promise<FolderWriteResult> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return Promise.resolve({ ok: false, error: "host_offline" });
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingFolderWrites.delete(requestId);
        resolve({ ok: false, error: "host_timeout" });
      }, FOLDER_WRITE_TIMEOUT_MS);
      timer.unref?.();
      this.pendingFolderWrites.set(requestId, { hostId, path: frame.path, resolve, timer });
      try {
        connection.sink!.send({ ...frame, type: "folder_write", request_id: requestId });
      } catch {
        clearTimeout(timer);
        this.pendingFolderWrites.delete(requestId);
        resolve({ ok: false, error: "host_offline" });
      }
    });
  }

  receiveFolderWriteResult(hostId: string, requestId: string, result: FolderWriteResult): void {
    const pending = this.pendingFolderWrites.get(requestId);
    if (!pending || pending.hostId !== hostId) return;
    if (result.ok && result.path !== pending.path) {
      clearTimeout(pending.timer);
      this.pendingFolderWrites.delete(requestId);
      pending.resolve({ ok: false, error: "write_failed", message: "The host returned a different file path than requested." });
      return;
    }
    clearTimeout(pending.timer);
    this.pendingFolderWrites.delete(requestId);
    pending.resolve(result);
  }

  requestManagedWorkspaceAction(
    hostId: string,
    type: "managed_workspace_archive" | "managed_workspace_restore",
    frame: HostRequestPayload<"managed_workspace_archive">,
  ): Promise<ManagedWorkspaceResult> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return Promise.resolve({ ok: false, changed: false, error: "host_offline" });
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingManagedWorkspaces.delete(requestId);
        resolve({ ok: false, changed: false, error: "host_timeout" });
      }, MANAGED_WORKSPACE_TIMEOUT_MS);
      timer.unref?.();
      this.pendingManagedWorkspaces.set(requestId, { hostId, resolve, timer });
      try {
        connection.sink!.send({ ...frame, type, request_id: requestId });
      } catch {
        // Whether the frame left is unknown: the caller repeats the same operation.
        clearTimeout(timer);
        this.pendingManagedWorkspaces.delete(requestId);
        resolve({ ok: false, changed: false, error: "host_send_failed" });
      }
    });
  }

  /**
   * Asks the connected daemon to prove its identity-less archives drained
   * (`managed_workspace_legacy_drain`): it closes them for good, then answers
   * once none it admitted is still running. Shares the managed-workspace
   * request/reply channel; only an `ok` answer is the proof.
   */
  drainLegacyManagedWorkspaceArchives(hostId: string): Promise<ManagedWorkspaceResult> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return Promise.resolve({ ok: false, changed: false, error: "host_offline" });
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingManagedWorkspaces.delete(requestId);
        resolve({ ok: false, changed: false, error: "host_timeout" });
      }, MANAGED_WORKSPACE_TIMEOUT_MS);
      timer.unref?.();
      this.pendingManagedWorkspaces.set(requestId, { hostId, resolve, timer });
      try {
        connection.sink!.send({ type: "managed_workspace_legacy_drain", request_id: requestId });
      } catch {
        clearTimeout(timer);
        this.pendingManagedWorkspaces.delete(requestId);
        resolve({ ok: false, changed: false, error: "host_send_failed" });
      }
    });
  }

  /**
   * "Clear this Agent's CLI memory on this host": archives every runtime
   * profile the Agent has on the machine and touches no workspace. Shares the
   * managed-workspace request/reply channel because it is the same kind of
   * answer — moved or nothing to move.
   */
  resetAgentHostProfiles(hostId: string, agentId: string): Promise<ManagedWorkspaceResult> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return Promise.resolve({ ok: false, changed: false, error: "host_offline" });
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingManagedWorkspaces.delete(requestId);
        resolve({ ok: false, changed: false, error: "host_timeout" });
      }, MANAGED_WORKSPACE_TIMEOUT_MS);
      timer.unref?.();
      this.pendingManagedWorkspaces.set(requestId, { hostId, resolve, timer });
      connection.sink!.send({ type: "agent_profiles_reset", request_id: requestId, agent_id: agentId });
    });
  }

  /** Global CLI Skill candidates the owned host's daemon discovers in its own Skill roots. */
  scanHostSkills(hostId: string): Promise<HostActionResult<"skill_scan">> {
    return performJobEffect(()=>this.requestHostAction(hostId, "skill_scan", {}));
  }

  /** Original files of one discovered Skill, which the daemon rediscovers by its opaque id. */
  readHostSkill(hostId: string, skillId: string): Promise<HostActionResult<"skill_read">> {
    return performJobEffect(()=>this.requestHostAction(hostId, "skill_read", { skill_id: skillId }));
  }

  /** One level of an owned host's directory tree, answered by its daemon. */
  async listHostDirectories(hostId: string, path: string | null): Promise<HostDirectoryListing> {
    return this.requestHostAction(hostId, "list_dirs", { path });
  }

  async registerHostWorkspace(hostId: string, input: { path: string; projectId: string; name: string }): Promise<HostWorkspaceRegistration> {
    return this.requestHostAction(hostId, "workspace_register", {
      path: input.path,
      project_id: input.projectId,
      name: input.name,
    });
  }

  async forgetHostWorkspace(hostId: string, workspaceId: string): Promise<{ ok: boolean; error: string | null }> {
    return this.requestHostAction(hostId, "workspace_forget", { workspace_id: workspaceId });
  }

  /**
   * One request/reply pair over the socket, typed at both ends: the payload is
   * the contract's request and the reply is the contract's result, so neither
   * is rebuilt field by field here. A transport failure is reported in the
   * reply's own shape.
   */
  private requestHostAction<T extends HostActionType>(
    hostId: string,
    type: T,
    frame: HostRequestPayload<T>,
  ): Promise<HostActionResult<T>> {
    // The reply is correlated by request id, which is what ties its shape
    // back to `type`; the map holds every action's reply under one union, so
    // the generic is narrowed here once rather than at each caller.
    const failed = (error: string) => failedHostAction(type, error) as unknown as HostActionResult<T>;
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return Promise.resolve(failed("host_offline"));
    const requestId = randomUUID();
    return new Promise<HostActionResult<T>>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingHostActions.delete(requestId);
        resolve(failed("host_timeout"));
      }, HOST_ACTION_TIMEOUT_MS);
      timer.unref?.();
      this.pendingHostActions.set(requestId, { hostId, type, resolve: resolve as unknown as (result: AnyHostActionResult) => void, timer });
      try {
        connection.sink!.send({ ...frame, type, request_id: requestId } as HostServerFrameOf<T>);
      } catch {
        clearTimeout(timer);
        this.pendingHostActions.delete(requestId);
        resolve(failed("host_offline"));
      }
    });
  }

  receiveHostActionResult(hostId: string, requestId: string, result: AnyHostActionResult): void {
    const pending = this.pendingHostActions.get(requestId);
    if (!pending || pending.hostId !== hostId) return;
    clearTimeout(pending.timer);
    this.pendingHostActions.delete(requestId);
    pending.resolve(result);
  }

  receiveManagedWorkspaceResult(hostId: string, requestId: string, result: ManagedWorkspaceResult): void {
    const pending = this.pendingManagedWorkspaces.get(requestId);
    if (!pending || pending.hostId !== hostId) return;
    clearTimeout(pending.timer);
    this.pendingManagedWorkspaces.delete(requestId);
    pending.resolve(result);
  }

  /**
   * Opens an interactive login on the daemon and relays its terminal. The
   * person types through `sendLoginInput`; the session ends when the login
   * command exits or the caller closes it. Returns the session id, or null
   * when the host is offline.
   */
  openLoginSession(hostId: string, frame: Omit<HostServerFrameOf<"login_open">, "type" | "session_id">, onEvent: (event: LoginSessionEvent) => void): string | null {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return null;
    const sessionId = randomUUID();
    this.logins.set(sessionId, { hostId, onEvent });
    connection.sink.send({ ...frame, type: "login_open", session_id: sessionId });
    return sessionId;
  }

  sendLoginInput(hostId: string, sessionId: string, data: string): boolean {
    const connection = this.connections.get(hostId);
    if (!connection?.sink || this.logins.get(sessionId)?.hostId !== hostId) return false;
    connection.sink.send({ type: "login_input", session_id: sessionId, data });
    return true;
  }

  /** Hands the browser's OAuth redirect to the login on the host; the daemon checks it against the port it announced. */
  sendLoginCallback(hostId: string, sessionId: string, url: string): boolean {
    const connection = this.connections.get(hostId);
    if (!connection?.sink || this.logins.get(sessionId)?.hostId !== hostId) return false;
    connection.sink.send({ type: "login_callback", session_id: sessionId, url });
    return true;
  }

  closeLoginSession(hostId: string, sessionId: string): void {
    const pending = this.logins.get(sessionId);
    if (!pending || pending.hostId !== hostId) return;
    this.logins.delete(sessionId);
    this.connections.get(hostId)?.sink?.send({ type: "login_close", session_id: sessionId });
  }

  private endHostLogins(hostId: string): void {
    for (const [sessionId, session] of this.logins) {
      if (session.hostId !== hostId) continue;
      this.receiveLoginEvent(hostId, sessionId, { type: "exit", exit_code: -1, logged_in: null });
    }
  }

  /** Routes a daemon's `login_output` / `login_exit` frame to the stream that opened the session. */
  receiveLoginEvent(hostId: string, sessionId: string, event: LoginSessionEvent): void {
    const pending = this.logins.get(sessionId);
    if (!pending || pending.hostId !== hostId) return;
    if (event.type === "exit") this.logins.delete(sessionId);
    pending.onEvent(event);
  }

  /** Routes a daemon's `tool_result` frame to the request that asked. */
  /**
   * Runs one server-defined command in a workspace on this host and waits for
   * the whole answer.
   *
   * The timeout is the caller's, not a fixed one: one recipe lints and another
   * builds and tests, and a shared ceiling would either kill the slow one or
   * leave the quick one hanging. Its own budget is the command's plus a margin
   * for the round trip, so a daemon that never answers still fails.
   */
  /** Sources-only transport. Callers bind an authorized broker before dispatch;
   * there is no public route or automatic generated-code activation. */
  async executeSource(hostId: string, execution: SourceExecution,
    broker: ((request: SourceRequest, signal: AbortSignal) => Promise<SourceResponse>) & {readonly scopeSha256?:string;readonly authorizeExecution?:(signal:AbortSignal)=>Promise<void>}, signal: AbortSignal): Promise<SourceExecutionResult> {
    if(execution.collection && (!broker.scopeSha256 || !broker.authorizeExecution))return Promise.resolve({status:"refused",output_json:null,error:"source_checkpoint_scope_missing"});
    execution={...execution,execution_id:randomUUID(),...(execution.collection?{collection:{...execution.collection,authorization_sha256:broker.scopeSha256!}}:{})};
    const sink = this.connections.get(hostId)?.sink;
    if (!this.connections.get(hostId)?.sourcesEnabled || !sink || signal.aborted || this.sourceExecutions.has(execution.execution_id)) {
      return Promise.resolve({ status: "refused", output_json: null, error: "source_host_unavailable" });
    }
    if(execution.collection){
      try{await broker.authorizeExecution!(signal)}catch{return {status:"refused",output_json:null,error:"source_authority_revoked"};}
      if(signal.aborted || this.connections.get(hostId)?.sink!==sink)return {status:"refused",output_json:null,error:"source_host_unavailable"};
    }
    const requestBroker=broker;
    broker=Object.assign(bindJobEffectAuthority((...args:Parameters<typeof requestBroker>)=>requestBroker(...args)),{scopeSha256:broker.scopeSha256,authorizeExecution:broker.authorizeExecution});
    return performJobEffect(()=>{
      if(signal.aborted||this.connections.get(hostId)?.sink!==sink)return Promise.resolve<SourceExecutionResult>({status:'refused',output_json:null,error:'source_host_unavailable'});
      return new Promise<SourceExecutionResult>(resolve => {
      const abort = new AbortController();
      const cancel = () => settle({ status: "cancelled", output_json: null, error: "source_cancelled" });
      const timer = setTimeout(() => settle({ status: "timed_out", output_json: null, error: "source_timeout" }), execution.limits.wall_ms + 5000);
      const settle = (result: SourceExecutionResult) => {
        if (!this.sourceExecutions.has(execution.execution_id)) return;
        this.sourceExecutions.delete(execution.execution_id); clearTimeout(timer);
        signal.removeEventListener("abort", cancel); abort.abort();
        try { sink.send({ type: "source_cancel", execution_id: execution.execution_id }); } catch { /* offline */ }
        resolve(result);
      };
      this.sourceExecutions.set(execution.execution_id, { hostId, execution, abort, broker, authorize:broker.authorizeExecution, settle, sequence: 0, busy: false });
      signal.addEventListener("abort", cancel, { once: true });
      try { sink.send({ type: "source_execute", execution }); } catch { settle({ status: "failed", output_json: null, error: "source_host_unavailable" }); }
    });});
  }

  receiveSourceRequest(hostId: string, executionId: string, request: SourceRequest): void {
    const pending = this.sourceExecutions.get(executionId);
    if (!pending || pending.hostId !== hostId) return;
    if (pending.busy || request.sequence !== pending.sequence + 1 || request.sequence > pending.execution.limits.requests) {
      pending.settle({ status: "failed", output_json: null, error: "source_channel_refused" }); return;
    }
    pending.sequence = request.sequence; pending.busy = true;
    void pending.broker(request, pending.abort.signal).then(response => {
      if (pending.abort.signal.aborted) return;
      if (response.sequence !== request.sequence) throw new Error("source response mismatch");
      pending.busy = false;
      this.connections.get(hostId)?.sink?.send({ type: "source_response", execution_id: executionId, response });
    }).catch(error => pending.settle({ status: error?.code==="source_cancelled"?"cancelled":error?.code==="source_timeout"?"timed_out":"failed", output_json: null,
      error:typeof error?.code==="string" && /^source_[a-z_]+$/.test(error.code)?error.code:"source_request_refused", ...(error?.retryAt?{retry_at:error.retryAt}:{}) }));
  }

  receiveSourceResult(hostId: string, executionId: string, result: SourceExecutionResult): void {
    const pending = this.sourceExecutions.get(executionId);
    if (!pending || pending.hostId !== hostId) return;
    if (pending.busy || (result.status === "succeeded" && (result.output_json === null || result.error !== null)) || (result.status !== "succeeded" && result.output_json !== null) || (result.output_json !== null && Buffer.byteLength(result.output_json) > pending.execution.limits.output_bytes)) {
      pending.settle({ status: "failed", output_json: null, error: "source_output_refused" }); return;
    }
    if (result.output_json !== null) {
      try { JSON.parse(result.output_json); } catch { pending.settle({status:"failed",output_json:null,error:"source_output_refused"}); return; }
    }
    if(pending.authorize){
      pending.busy=true;
      void pending.authorize(pending.abort.signal).then(()=>pending.settle(result)).catch(()=>pending.settle({status:"failed",output_json:null,error:"source_authority_revoked"}));
    }else pending.settle(result);
  }

  runHostCommand(
    hostId: string,
    frame: Omit<HostServerFrameOf<"command_run">, "type" | "request_id">,
  ): Promise<HostCommandOutcome> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) {
      return Promise.resolve({ ok: false, error: "host_offline", exit_code: 1, stdout: "", stderr: "", timed_out: false });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(requestId);
        resolve({ ok: false, error: "host_timeout", exit_code: 1, stdout: "", stderr: "", timed_out: true });
      }, frame.timeout_seconds * 1000 + HOST_COMMAND_GRACE_MS);
      timer.unref?.();
      this.pendingCommands.set(requestId, { hostId, resolve, timer });
      connection.sink!.send({ ...frame, type: "command_run", request_id: requestId });
    });
  }

  receiveCommandResult(hostId: string, requestId: string, result: Omit<HostCommandOutcome, "ok">): void {
    const pending = this.pendingCommands.get(requestId);
    if (!pending || pending.hostId !== hostId) return;
    clearTimeout(pending.timer);
    this.pendingCommands.delete(requestId);
    pending.resolve({ ...result, ok: result.error === null });
  }

  /**
   * Asks a host to settle a Task Run onto its Task branch, delete a Task's
   * branch and worktree, or take one step of merging it (ADR 0016 §11). Always answers in the reply's
   * shape: an offline host or one that never replies is `ok: false` with
   * `host_offline` / `host_timeout`, which the callers retry or record.
   */
  requestTaskBranch<T extends TaskBranchRequestType>(
    hostId: string,
    type: T,
    frame: HostRequestPayload<T>,
  ): Promise<TaskBranchReply<T>> {
    const connection = this.connections.get(hostId);
    if (!connection?.sink) return Promise.resolve(failedTaskBranchRequest(type, "host_offline") as unknown as TaskBranchReply<T>);
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const settle = resolve as unknown as (result: AnyTaskBranchReply) => void;
      const timer = setTimeout(() => {
        this.pendingTaskBranchRequests.delete(requestId);
        settle(failedTaskBranchRequest(type, "host_timeout"));
      }, TASK_BRANCH_REQUEST_TIMEOUT_MS);
      timer.unref?.();
      this.pendingTaskBranchRequests.set(requestId, { hostId, type, replyType: TASK_BRANCH_REPLIES[type], resolve: settle, timer });
      try {
        connection.sink!.send({ ...frame, type, request_id: requestId } as HostServerFrame);
      } catch {
        clearTimeout(timer);
        this.pendingTaskBranchRequests.delete(requestId);
        settle(failedTaskBranchRequest(type, "host_offline"));
      }
    });
  }

  receiveTaskBranchResult(hostId: string, replyType: TaskBranchReplyType, requestId: string, result: AnyTaskBranchReply): void {
    const pending = this.pendingTaskBranchRequests.get(requestId);
    if (!pending || pending.hostId !== hostId || pending.replyType !== replyType) return;
    clearTimeout(pending.timer);
    this.pendingTaskBranchRequests.delete(requestId);
    pending.resolve(result);
  }

  receiveToolResult(hostId: string, requestId: string, result: ToolInstallResult): void {
    const pending = this.pendingInstalls.get(requestId);
    if (!pending || pending.hostId !== hostId) return;
    clearTimeout(pending.timer);
    this.pendingInstalls.delete(requestId);
    pending.resolve(result);
  }

  /** Routes a daemon's `launched` frame to whatever dispatched that run, so it knows the child process is registered before sending any `stdin` frame. */
  /**
   * The dispatch a run frame belongs to, or none: a frame carrying another
   * nonce is a previous attempt of the same run reporting late, and must not
   * resolve this attempt.
   */
  private currentDispatch(hostId: string, runId: string, launchId: string): PendingRun | null {
    const pending = this.pending.get(runId);
    if (!pending || pending.hostId !== hostId || pending.launchId !== launchId) return null;
    return pending;
  }

  acceptsRunToolRequest(hostId: string, sink: HostFrameSink, runId: string, launchId: string): boolean {
    return this.connections.get(hostId)?.sink === sink
      && this.currentDispatch(hostId, runId, launchId) !== null;
  }

  receiveLaunched(hostId: string, runId: string, launchId: string): void {
    const pending = this.currentDispatch(hostId, runId, launchId);
    if (!pending) return;
    pending.waitingForWorkspace = false;
    const onLaunched = pending.onLaunched;
    pending.onLaunched = undefined;
    onLaunched?.();
  }

  /** Routes a daemon's `waiting_for_workspace` frame: the launch is queued behind another writer of its Location. */
  receiveWaitingForWorkspace(hostId: string, runId: string, launchId: string): void {
    const pending = this.currentDispatch(hostId, runId, launchId);
    if (pending) pending.waitingForWorkspace = true;
  }

  /**
   * Whether this Run's launch is queued on its host for a directory another
   * Run is writing. In-process like the rest of this registry: it is a fact
   * about a live dispatch, and a server that restarts has no dispatch left to
   * be waiting.
   */
  isWaitingForWorkspace(runId: string): boolean {
    return this.pending.get(runId)?.waitingForWorkspace === true;
  }

  /** Routes a daemon's `output` frame to whatever is awaiting that run's stream. */
  receiveOutput(hostId: string, runId: string, chunk: string, launchId: string): void {
    this.currentDispatch(hostId, runId, launchId)?.onOutput?.(chunk);
  }

  /** Routes a daemon's `stderr` frame the same way `receiveOutput` routes `output`: the live stream, not only a failure tail. */
  receiveStderr(hostId: string, runId: string, chunk: string, launchId: string): void {
    this.currentDispatch(hostId, runId, launchId)?.onStderr?.(chunk);
  }

  /** Routes a daemon's `complete` frame and clears the pending entry. */
  receiveComplete(hostId: string, runId: string, result: HostRunCompletion, launchId: string): void {
    // Only this registry knows a frame never left; a completion from elsewhere never says so.
    const { not_sent: _claimed, ...completion } = result as HostLaunchCompletion;
    this.finishDispatch(hostId, runId, launchId, completion);
  }

  /** Ends a dispatch whose frame was never handed to a Host connection: the launch's nonce can be given back. */
  private settleUnsent(hostId: string, runId: string, launchId: string, error: string): void {
    this.finishDispatch(hostId, runId, launchId, { exit_code: -1, timed_out: false, error, not_sent: true });
  }

  private finishDispatch(hostId: string, runId: string, launchId: string, result: HostLaunchCompletion): void {
    const stopping = this.stoppingAttempts.get(launchId);
    if (stopping?.hostId === hostId && stopping.runId === runId) stopping.settle(true);
    const pending = this.currentDispatch(hostId, runId, launchId);
    if (!pending) return;
    this.finishPendingRun(runId, pending, result);
  }

  private finishPendingRun(runId: string, pending: PendingRun, result: HostLaunchCompletion): void {
    if (pending.graceTimer) clearTimeout(pending.graceTimer);
    this.pending.delete(runId);
    pending.resolveComplete(result);
  }
}

export const sharedHostConnectionRegistry = new HostConnectionRegistry();
