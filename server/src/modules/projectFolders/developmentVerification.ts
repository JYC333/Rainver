import {
  DEVELOPMENT_VERIFICATION_JOB, DevelopmentVerificationGetSchema, DevelopmentVerificationRequestSchema,
  DevelopmentVerificationResultSchema, HostDevelopmentVerificationSchema,
  type DevelopmentVerificationResult, type OperationActor, type RegisteredSystemActionDefinition,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { sharedHostConnectionRegistry } from "../hosts/connectionRegistry.js";
import type { JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { wakeJobWorkers } from "../jobs/wakeSignal.js";
import { lockAgentRunProjectBeforeActor } from "../projects/access.js";
import type { Queryable } from "../routeUtils/common.js";
import { hasEgressRestrictedPluginRead, readRunContextTaint } from "../runs/contextTaint.js";
import { redactEvidenceText } from "../runs/evidenceRedaction.js";
import { PgRunRepository } from "../runs/repository.js";
import { assertCurrentActor, assertDirectInstructionActor, assertOperationGrant, runActor } from "../systemActions/operations/actor.js";
import { hidden, OperationRefusal } from "../systemActions/operations/errors.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import { authorizedWorkspaceChange } from "./workspaceOperations.js";
import { workspacePublicationNeedsReview } from "./workspacePublication.js";

const JOB = DEVELOPMENT_VERIFICATION_JOB;
const REQUEST = "workspace.development_verification.request";
const GET = "workspace.development_verification.get";

async function liveWorkspace(db: Queryable, actor: OperationActor, changeId: string, mutation = false) {
  if (actor.principal.kind !== "agent" || !actor.run_id || !actor.on_behalf_of_user_id) throw hidden();
  await assertDirectInstructionActor(db, actor);
  const change = await authorizedWorkspaceChange(db, changeId, actor, false, false, !mutation);
  if (change.access !== "own" || change.owner_kind !== "conversation" || change.host_kind !== "remote") throw hidden();
  const launch = (await db.query<{ launch_id: string; enabled: boolean }>(
    `SELECT a.launch_id, (
         h.capabilities_json->'development_verification'->'version' = '1'::jsonb
         AND (h.capabilities_json->'development_verification'->'workspace_location_ids') ? w.workspace_location_id
       ) AS enabled
       FROM runs r
       JOIN execution_workspaces w ON w.id=$3 AND w.space_id=r.space_id AND w.project_id=r.project_id
         AND w.session_id=r.session_id AND w.workspace_location_id=r.workspace_location_id AND w.state='ready'
       JOIN execution_workspace_runs binding ON binding.run_id=r.id AND binding.workspace_id=w.id AND binding.space_id=r.space_id
         AND binding.change_set_id=$4 AND binding.access_mode='write'
         AND NULLIF(binding.launch_reference_json->>'cwd_subpath', '') IS NULL
         AND binding.launch_reference_json->>'integration_id' IS NULL
       JOIN hosts h ON h.id=w.execution_host_id AND h.kind='remote' AND h.owner_user_id=r.instructed_by_user_id
         AND h.status IN ('online','offline')
       JOIN LATERAL (
         SELECT status, launch_id, launch_isolation_json, cancel_requested_at
         FROM run_attempts WHERE run_id=r.id AND space_id=r.space_id
         ORDER BY attempt_number DESC LIMIT 1
       ) a ON a.status='running' AND a.launch_id IS NOT NULL AND a.cancel_requested_at IS NULL
       WHERE r.id=$1 AND r.space_id=$2 AND r.status='running'
         AND a.launch_isolation_json->>'launch_id'=a.launch_id
         AND a.launch_isolation_json->>'host_id'=w.execution_host_id
         AND a.launch_isolation_json->>'host_kind'='remote'
         AND a.launch_isolation_json->>'sandbox_mode'='read_write'`,
    [actor.run_id, actor.space_id, change.workspace_id, changeId],
  )).rows[0];
  if (!launch) throw hidden();
  if (hasEgressRestrictedPluginRead(await readRunContextTaint(db, actor.space_id, actor.run_id))
    || await workspacePublicationNeedsReview(db, {
    spaceId: actor.space_id, changeSetId: changeId, requesterId: actor.on_behalf_of_user_id,
    repairRunId: null, instructionRunId: actor.run_id,
  })) throw hidden();
  return { ...change, launchId: launch.launch_id, enabled: launch.enabled === true };
}

type LiveWorkspace = Awaited<ReturnType<typeof liveWorkspace>>;

function scope(workspace: LiveWorkspace, jobId?: string) {
  return {
    authority: `workspace:${workspace.workspace_id}`,
    targets: { workspace_id: workspace.workspace_id, change_set_id: workspace.id, ...(jobId ? { job_id: jobId } : {}) },
    resourceType: "project", resourceId: workspace.project_id,
  };
}

async function readJob(db: Queryable, raw: unknown, actor: OperationActor, jobGrant = false) {
  const { job_id } = DevelopmentVerificationGetSchema.parse(raw);
  const job = await new PgJobQueueRepository(db).getJob(job_id);
  if (!job || job.job_type !== JOB || job.space_id !== actor.space_id || job.user_id !== actor.on_behalf_of_user_id
    || job.payload_json.run_id !== actor.run_id) throw hidden();
  const input = DevelopmentVerificationRequestSchema.parse(job.payload_json.input);
  const workspace = await liveWorkspace(db, actor, input.change_set_id);
  if (workspace.launchId !== job.payload_json.launch_id) throw hidden();
  if (jobGrant) await assertOperationGrant(db, actor, REQUEST);
  return { job, workspace };
}

export function developmentVerificationRegistrations(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration[] {
  return [
    {
      definition: definitions.get(REQUEST)!,
      successStatus: 202,
      async resolve(db, raw, actor) {
        return scope(await liveWorkspace(db, actor, DevelopmentVerificationRequestSchema.parse(raw).change_set_id));
      },
      async lockBeforeActor(db, _raw, actor) { await lockAgentRunProjectBeforeActor(db, actor); },
      async authorize(db, raw, actor) {
        const workspace = await liveWorkspace(db, actor, DevelopmentVerificationRequestSchema.parse(raw).change_set_id, true);
        if (!workspace.enabled) throw new OperationRefusal(409, "workspaces", "Verification is unavailable on this Host.", { code: "verification_not_enabled" });
      },
      async execute(db, raw, actor) {
        const input = DevelopmentVerificationRequestSchema.parse(raw);
        const workspace = await liveWorkspace(db, actor, input.change_set_id);
        await db.query("SELECT pg_advisory_xact_lock(hashtextextended('rainver:development-verification:' || $1, 0))", [actor.run_id]);
        const existing = await db.query(
          `SELECT 1 FROM jobs WHERE space_id=$1 AND job_type=$2 AND payload_json->>'run_id'=$3
           AND status IN ('pending','claimed','running') LIMIT 1`, [actor.space_id, JOB, actor.run_id],
        );
        if (existing.rows.length) throw new OperationRefusal(409, "workspaces", "This Run already has a verification job in progress.", { code: "verification_job_active" });
        const job = await new PgJobQueueRepository(db).enqueue({
          space_id: actor.space_id, user_id: actor.on_behalf_of_user_id, agent_id: actor.agent_id,
          job_type: JOB, max_attempts: 1, payload: { input, run_id: actor.run_id, launch_id: workspace.launchId },
        });
        return { job_id: job.id };
      },
      async authorizeResult(db, output, actor) { await readJob(db, output, actor, true); },
      async afterCommit() { wakeJobWorkers(); },
    },
    {
      definition: definitions.get(GET)!,
      readKind: "metadata",
      async resolve(db, raw, actor) { const { job, workspace } = await readJob(db, raw, actor); return scope(workspace, job.id); },
      async authorize(db, raw, actor) { await readJob(db, raw, actor); },
      async releaseGate(db, { input, actor }) { await readJob(db, input, actor); },
      async execute(db, raw, actor) {
        const { job } = await readJob(db, raw, actor);
        const parsed = DevelopmentVerificationResultSchema.safeParse(job.result_json);
        return {
          job_id: job.id,
          state: job.status === "claimed" ? "running" : job.status,
          result: parsed.success ? parsed.data : null,
        };
      },
    },
  ];
}

function unavailable(reason: string): DevelopmentVerificationResult {
  return { status: "unavailable", tree: null, screenshots: [], output: "", reason };
}

export function registerDevelopmentVerificationJob(registry: JobHandlerRegistry, config: ServerConfig, hosts = sharedHostConnectionRegistry) {
  if (!config.databaseUrl) return;
  const db = getDbPool(config.databaseUrl);
  registry.register(JOB, async job => {
    const input = DevelopmentVerificationRequestSchema.parse(job.payload.input);
    const authorize = async () => {
      const runId = job.payload.run_id;
      if (typeof runId !== "string") throw hidden();
      const run = await new PgRunRepository(db).getRun(job.space_id, runId);
      if (!run || run.instructed_by_user_id !== job.user_id) throw hidden();
      const actor = await runActor(db, run);
      await assertCurrentActor(db, actor);
      await assertOperationGrant(db, actor, REQUEST);
      const workspace = await liveWorkspace(db, actor, input.change_set_id);
      if (workspace.launchId !== job.payload.launch_id) throw hidden();
      return { runId, workspace };
    };
    let current: Awaited<ReturnType<typeof authorize>>;
    try { current = await authorize(); } catch { return unavailable("verification_authority_changed"); }
    const { runId, workspace } = current;
    if (!workspace.enabled) return unavailable("verification_not_enabled");
    const result = await hosts.runHostCommand(workspace.execution_host_id, {
      run_id: runId, timeout_seconds: 565,
      // An older Host strips the optional typed field. No executable fallback.
      command: ["/dev/null"],
      development_verification: HostDevelopmentVerificationSchema.parse({
        job_id: job.job_id, launch_id: workspace.launchId, workspace_location_id: workspace.workspace_location_id,
        workspace_id: workspace.workspace_id, check: input.check,
      }),
    });
    try { await authorize(); } catch { return unavailable("verification_authority_changed"); }
    const parsed = DevelopmentVerificationResultSchema.safeParse(result.development_verification);
    if (!parsed.success) return unavailable(result.timed_out ? "verification_host_timeout" : "verification_host_unavailable");
    const permittedNames = parsed.data.screenshots.filter(name => name.startsWith(`verification-${job.job_id}-`));
    return { ...parsed.data, screenshots: permittedNames, output: (redactEvidenceText(parsed.data.output) ?? "").slice(-5000) };
  });
}
