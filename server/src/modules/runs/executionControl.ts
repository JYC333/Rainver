import type { CliProcessRegistry } from "./localCliExecution.js";
import type { LaunchIsolationRecord, LaunchResumeGuard, RunAttemptRecord, RunRecord } from "./repository.js";
import type { PgRunRepository } from "./repository.js";
import type { RuntimeStopOutcome } from "./runTimeLimit.js";
import { sharedHostConnectionRegistry, type HostConnectionRegistry } from "../hosts/connectionRegistry.js";

interface ExecutionControlRepository {
  getLatestRunAttempt?(spaceId: string, runId: string): Promise<RunAttemptRecord | null>;
}

export interface ExecutionStopResult extends RuntimeStopOutcome {
  attempt_number: number | null;
  confirmed_host_launch_id: string | null;
}

/** A parked/resumed Run still names its previous physical launch. Confirm that
 * launch has finished before replacing its nonce; a missing controller after
 * server restart is not evidence that its Host process exited. */
export async function bindHostAttemptLaunch<R = never>(
  repository: Pick<PgRunRepository, 'getLatestRunAttempt' | 'bindAttemptLaunch' | 'bindAttemptLaunchAfterResumeCheck'>,
  hosts: HostConnectionRegistry,
  input: { space_id: string; run_id: string; host_id: string; launch_id: string; isolation?: LaunchIsolationRecord },
  /** What the bind judges (a resumed vendor session, again under the thread's lock) and records, in its own transaction. */
  resumeGuard?: LaunchResumeGuard<R>,
): Promise<'bound' | 'closed' | 'previous_launch_unconfirmed' | { resume_refused: R }> {
  const previous = await repository.getLatestRunAttempt(input.space_id, input.run_id);
  if (!previous || !['queued', 'running'].includes(previous.status)) return 'closed';
  if (previous?.launch_id && previous.launch_id !== input.launch_id) {
    const stopped = await stopHostAttempt(hosts, input.host_id, input.run_id, previous.launch_id, false);
    if (!stopped.confirmed_exit) return 'previous_launch_unconfirmed';
  }
  const bind = { space_id: input.space_id, run_id: input.run_id, launch_id: input.launch_id, isolation: input.isolation,
    expected_launch_id: previous.launch_id, expected_attempt_id: previous.id };
  if (!resumeGuard) return await repository.bindAttemptLaunch(bind) ? 'bound' : 'closed';
  const result = await repository.bindAttemptLaunchAfterResumeCheck(bind, resumeGuard);
  if (result.refusal !== null) return { resume_refused: result.refusal };
  return result.bound ? 'bound' : 'closed';
}

/**
 * Asks the Host to stop `launchId`, escalating to a forced stop when a graceful
 * one is not confirmed. `released`, read before escalating, says the launch was
 * given back unsent meanwhile: no Host has it, so nothing is forced.
 */
export async function stopHostAttempt(
  hosts: HostConnectionRegistry, hostId: string, runId: string, launchId: string, force: boolean,
  released?: () => Promise<boolean>,
) {
  let confirmed_exit = await hosts.stopAttempt(hostId, runId, launchId, force ? 2_000 : 5_000, force);
  let force_kill_escalated = force;
  if (!confirmed_exit && !force) {
    if (await released?.()) return { confirmed_exit: true, force_kill_escalated, released: true };
    force_kill_escalated = true;
    confirmed_exit = await hosts.stopAttempt(hostId, runId, launchId, 2_000, true);
  }
  return { confirmed_exit, force_kill_escalated, released: false };
}

/** How long a stop waits for an in-process launch still being prepared to leave or be given back. */
const PREPARED_LAUNCH_WAIT_MS = 5_000;

/** One stop protocol for cancellation, explicit deadlines and lost-worker recovery. */
export class RunExecutionControl {
  constructor(
    private readonly repository: ExecutionControlRepository,
    private readonly resolveHostId: (run: RunRecord) => Promise<string>,
    private readonly processes?: CliProcessRegistry,
    private readonly hosts: HostConnectionRegistry = sharedHostConnectionRegistry,
  ) {}

  async stop(run: RunRecord, force = false): Promise<ExecutionStopResult> {
    const result: ExecutionStopResult = {
      attempt_number: null,
      confirmed_host_launch_id: null,
      process_terminated: false,
      confirmed_exit: false,
      force_kill_escalated: force,
    };
    // Abort an invocation that has not registered its process yet as well.
    // This prevents a stop during preparation from being followed by a launch.
    try {
      const registered = force && this.processes?.forceTerminate
        ? this.processes.forceTerminate(run.id)
        : this.processes?.terminate(run.id) ?? false;
      // An invocation of this process still preparing its launch sees the abort: it either hands its frame to the
      // Host connection or returns, giving back a launch it bound but never sent. Waited for, so the launch read
      // next is one a Host may hold.
      await this.processes?.settledBeforeDispatch?.(run.id, PREPARED_LAUNCH_WAIT_MS);
      // Read after aborting preparation so a just-bound launch is visible.
      const attempt = await this.repository.getLatestRunAttempt?.(run.space_id, run.id);
      result.attempt_number = attempt?.attempt_number ?? null;
      if (attempt?.launch_id) {
        // Controller unwind (including disconnect) is not physical exit.
        // A persisted dispatch always requires the Host's exact nonce ack.
        const hostId = attempt.launch_host_id ?? await this.resolveHostId(run);
        if (!hostId) return result;
        // A launch given back unsent (`releaseUnsentLaunch`) never reached the Host: read again before escalating
        // and after an unconfirmed stop, it is confirmed without the Host.
        const released = async () => {
          const latest = await this.repository.getLatestRunAttempt?.(run.space_id, run.id);
          return latest?.id === attempt.id && latest.launch_id === null;
        };
        result.process_terminated = this.hosts.isOnline(hostId);
        const stopped = await stopHostAttempt(this.hosts, hostId, run.id, attempt.launch_id, force, released);
        result.confirmed_exit = stopped.confirmed_exit;
        result.force_kill_escalated = stopped.force_kill_escalated;
        if (stopped.confirmed_exit && !stopped.released && attempt.launch_host_id) result.confirmed_host_launch_id = attempt.launch_id;
        if (!result.confirmed_exit && await released()) result.confirmed_exit = true;
        return result;
      }
      if (registered) {
        result.process_terminated = true;
        result.confirmed_exit = this.processes?.waitForExit
          ? await this.processes.waitForExit(run.id, force ? 2_000 : 5_000)
          : true;
        if (!result.confirmed_exit) {
          result.force_kill_escalated = this.processes?.forceTerminate?.(run.id) ?? false;
          result.confirmed_exit = await this.processes?.waitForExit?.(run.id, 2_000) ?? false;
        }
        return result;
      }
      // Dispatch records its nonce before launch. With preparation aborted
      // and no recorded dispatch, there is no remote process to confirm.
      result.confirmed_exit = true;
      return result;
    } catch {
      // Failure to reach or confirm the process is not proof of exit.
      return result;
    }
  }
}
