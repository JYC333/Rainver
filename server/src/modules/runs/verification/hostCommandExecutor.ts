import { sharedHostConnectionRegistry } from "../../hosts/connectionRegistry.js";
import { createHash } from "node:crypto";
import { HostDaemonFrameSchema, type HostServerFrameOf } from "@rainver/protocol";
import { canonical } from "../../systemActions/operations/requestIdentity.js";
import type { VerificationCommandExecutor, VerificationCommandResult } from "./engine.js";
import type { VerificationTarget } from "./types.js";

/** What the daemon reports when a command outran the output cap and was killed. */
const COMMAND_OUTPUT_LIMIT_EXCEEDED = "command_output_limit_exceeded";
/** Past the command's own time limit: starting it, and getting its answer back. */
const RECEIPT_GRACE_MS = 30_000;
/** The registry's words for "no answer". Anything else in `error` is the Host's own statement about the command. */
const NO_ANSWER = new Set(["host_offline", "host_disconnected", "host_timeout"]);
type CommandRunFrame = Omit<HostServerFrameOf<"command_run">, "type" | "request_id">;
type HostAnswer = Pick<VerificationCommandResult, "unanswered" | "stdout" | "stderr" | "timed_out"> & { ok: boolean; error: string | null; exit_code: number };

/**
 * Verification, asked of the host that holds the workspace.
 *
 * One frame for both host kinds, and it states no `isolation`. A strict host
 * wraps the command in a namespace with the daemon's default for a command: a
 * writable workspace and no network. A trusted host runs it natively, which is
 * the trust its owner already extends to that machine, unless an attachment in
 * `workspace_access` is `read`: then it does the same as a strict host, or
 * answers with an error (`commandRun.ts`). Do not speak a private protocol to
 * a Runner beside the server, and do not limit verification to the server
 * host.
 *
 * The command comes from a server-side verification recipe and nowhere else.
 * That is the boundary — the daemon executes what the control plane hands it
 * — so a recipe is the thing that must be reviewed, not the frame.
 */
export class HostCommandVerificationExecutor implements VerificationCommandExecutor {
  async run(input: {
    runId: string;
    target: VerificationTarget;
    command: string[];
    timeoutSeconds: number;
    commandId?: string;
  }): Promise<VerificationCommandResult> {
    // Verification commands stay direct argv. The runtime identity is a
    // namespace-only hint so a managed ACP tree is visible without turning
    // `pnpm test` or `test -e ...` into ACP arguments.
    const frame: CommandRunFrame = {
      ...(input.target.workspace ? { workspace: input.target.workspace } : {}),
      ...(input.target.workspace_location_id ? { workspace_location_id: input.target.workspace_location_id } : {}),
      ...(input.target.runtime_tree_key ? { runtime_tree_key: input.target.runtime_tree_key } : {}),
      ...(input.target.installation ? { runtime_installation: input.target.installation } : {}),
      run_id: input.runId,
      ...(input.target.workspace_access?{workspace_access:input.target.workspace_access}:{}),
      command: input.command,
      timeout_seconds: input.timeoutSeconds,
    };
    const outcome = await (input.commandId ? askOnce(input.target.host_id, input.commandId, frame) : askBare(input.target.host_id, frame));
    // A host that never answered is not a verifier that failed: the engine
    // reports the first as `error` (nothing was learned) and the second as
    // `failed` (the recipe's question got a no), and losing that distinction
    // would turn an offline machine into a failing build.
    //
    // An output-cap kill is the other case. Do not report it as unreachable.
    // A recipe could turn its own failure into "inconclusive" by printing
    // 256 KiB. It ran, and it did not pass.
    const unreachable = !outcome.ok && outcome.error !== COMMAND_OUTPUT_LIMIT_EXCEEDED;
    return {
      returncode: outcome.exit_code,
      stdout: outcome.stdout,
      stderr: outcome.stderr || (outcome.error ?? ""),
      timed_out: outcome.timed_out,
      ...(outcome.unanswered ? { unanswered: outcome.unanswered } : {}),
      ...(unreachable ? { failure_code: "sandbox_runner_unavailable" as const } : {}),
    };
  }
}

async function askBare(hostId: string, frame: CommandRunFrame): Promise<HostAnswer> {
  // A socket that throws while sending may have sent.
  const outcome = await sharedHostConnectionRegistry.runHostCommand(hostId, frame).catch(() => ({ ok: false, error: "host_disconnected", exit_code: 1, stdout: "", stderr: "", timed_out: false }));
  return { ...outcome, error: outcome.error ?? null, ...(!outcome.ok && NO_ANSWER.has(outcome.error ?? "") ? { unanswered: "lost" as const } : {}) };
}

/**
 * The Host records this command before it starts and its result before it
 * answers (`hostCommandJournal.ts`). Asking again, also from another server
 * process, therefore returns the same result, waits for the command that is
 * still running, or runs one that never arrived. It never runs it twice.
 */
async function askOnce(hostId: string, commandId: string, frame: CommandRunFrame): Promise<HostAnswer> {
  const command = { type: "command_run" as const, ...frame };
  const answer = await sharedHostConnectionRegistry.requestHostCommand(hostId, {
    command_id: commandId, fingerprint: createHash("sha256").update(canonical(command)).digest("hex"), command,
  } as never, frame.timeout_seconds * 1000 + RECEIPT_GRACE_MS);
  const none = (unanswered: "waiting" | "lost", error: string): HostAnswer => ({ ok: false, exit_code: 1, stdout: "", stderr: "", timed_out: false, error, unanswered });
  if (!answer.sent || answer.outcome === null || answer.outcome === "unrecorded") return none("waiting", answer.error ?? "host_offline");
  // The daemon stopped while it ran, or holds another command under this id.
  if (answer.outcome !== "completed") return none("lost", `host_command_${answer.outcome}`);
  const parsed = HostDaemonFrameSchema.safeParse(answer.result);
  if (!parsed.success || parsed.data.type !== "command_result") return none("lost", "host_command_result_invalid");
  const { exit_code, stdout, stderr, timed_out, error } = parsed.data;
  return { ok: error === null, exit_code, stdout, stderr, timed_out, error };
}
