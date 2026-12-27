import { randomUUID } from "node:crypto";
import { DEVELOPMENT_VERIFICATION_JOB, type HostServerFrame } from "@rainver/protocol";
import { beforeEach, expect, it } from "vitest";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { HostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { jobToOut } from "../src/modules/jobs/routes.js";
import { registerDevelopmentVerificationJob } from "../src/modules/projectFolders/developmentVerification.js";
import { ensurePrimaryExecutionWorkspace } from "../src/modules/projectFolders/executionWorkspaces.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { runActor } from "../src/modules/systemActions/operations/actor.js";
import { operationRuntime } from "../src/modules/systemActions/operations/runtime.js";
import { seedRun, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
const requestAction = "workspace.development_verification.request";
const getAction = "workspace.development_verification.get";
const grants = { tool_grants: [requestAction, getAction].map(action_id => ({ action_id })) };

let ids: ReturnType<typeof fixtureIds>;

function fixtureIds() {
  return {
    space: randomUUID(), owner: randomUUID(), project: randomUUID(), session: randomUUID(),
    folder: randomUUID(), location: randomUUID(), machine: randomUUID(), host: randomUUID(),
    run: randomUUID(), agent: randomUUID(), version: randomUUID(), launch: randomUUID(),
  };
}

beforeEach(async () => {
  if (!db.available) return;
  ids = fixtureIds();
  const { space, owner, project, session, folder, location, machine, host } = ids;
  await seedSpaceOwnerProject(db.pool, { space, owner, project });
  const room = (await db.pool.query("SELECT id FROM rooms WHERE space_id=$1 AND is_mainline", [space])).rows[0].id;
  await db.pool.query("INSERT INTO sessions(id,space_id,project_id,room_id,status,created_at,updated_at) VALUES($1,$2,$3,$4,'active',now(),now())", [session, space, project, room]);
  await db.pool.query("INSERT INTO project_folders(id,space_id,project_id,name,kind,status,protected,system_managed,created_at,updated_at) VALUES($1,$2,$3,'Repo','code','active',false,false,now(),now())", [folder, space, project]);
  await db.pool.query("INSERT INTO machines(id,owner_user_id,display_name,device_kind,created_at,updated_at) VALUES($1,$2,'Machine','desktop',now(),now())", [machine, owner]);
  await db.pool.query("INSERT INTO hosts(id,owner_user_id,machine_id,name,kind,environment_kind,status,capabilities_json,created_at,updated_at) VALUES($1,$2,$3,'Host','remote','linux_native','online',$4::jsonb,now(),now())", [host, owner, machine, {
    execution_workspaces: { version: 2 }, development_verification: { version: 1, workspace_location_ids: [location] },
  }]);
  await db.pool.query("INSERT INTO workspace_locations(id,space_id,project_folder_id,execution_host_id,execution_host_kind,display_path,execution_ready,status,created_at,updated_at) VALUES($1,$2,$3,$4,'remote','/repo',true,'active',now(),now())", [location, space, folder, host]);
});

async function openRun(runId = ids.run, launch = ids.launch, existingAgent = false) {
  const { agent, owner, project, session, location, host, space, version } = ids;
  await seedRun(db.pool, { id: runId, space, owner, agent, version, existingAgent });
  await db.pool.query(`UPDATE runs SET project_id=$2,session_id=$3,workspace_location_id=$4,
    instructed_by_user_id=$5,status='running',permission_snapshot_json=$6::jsonb WHERE id=$1`, [runId, project, session, location, owner, grants]);
  await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,launch_id,launch_isolation_json,created_at,updated_at)
    VALUES($1,$2,$3,1,'running',$4,$5::jsonb,now(),now())`, [randomUUID(), space, runId, launch, {
    launch_id: launch, host_id: host, host_kind: "remote", sandbox_mode: "read_write",
  }]);
  const run = (await new PgRunRepository(db.pool).getRun(space, runId))!;
  const binding = await ensurePrimaryExecutionWorkspace(db.pool, run, host, location);
  await db.pool.query("UPDATE execution_workspaces SET state='ready' WHERE id=$1", [binding.workspace.id]);
  return { binding, actor: await runActor(db.pool, run) };
}

it("uses the current Host and launch, keeps job evidence private, and fences old launches", async context => {
  if (!db.available) return context.skip();
  const { actor, binding } = await openRun();
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  const operation = await operationRuntime(config);
  const input = { change_set_id: binding.changeSetId, check: { kind: "postgres", test: "test/restoreDatabase.test.ts" } };
  const accepted = await operation.execute(requestAction, input, actor, randomUUID(), "request");
  expect(accepted.http_status, JSON.stringify(accepted.body)).toBe(202);
  const { job_id } = (accepted.body as { data: { job_id: string } }).data;
  expect((await operation.execute(requestAction, input, actor, randomUUID(), "request")).body).toEqual(accepted.body);
  expect((await operation.execute(requestAction, input, actor, randomUUID(), "additional")).http_status).toBe(409);
  expect((await operation.execute(getAction, { job_id }, actor, randomUUID())).body).toMatchObject({ data: { state: "pending", result: null } });

  const hosts = new HostConnectionRegistry();
  let sent: HostServerFrame | undefined;
  hosts.registerConnection(ids.host, { close() {}, send(frame) {
    sent = frame;
    if (frame.type === "command_run") hosts.receiveCommandResult(ids.host, frame.request_id, {
      exit_code: 0, stdout: "", stderr: "", timed_out: false, error: null,
      development_verification: { status: "passed", tree: "a".repeat(40), screenshots: [], output: "verified", reason: null },
    });
  } });
  const registry = new JobHandlerRegistry();
  registerDevelopmentVerificationJob(registry, config, hosts);
  const queue = new PgJobQueueRepository(db.pool);
  const job = (await queue.getJob(job_id))!;
  expect(jobToOut(job)).toMatchObject({ payload: null, result: null });
  const worker = new JobWorker(queue, registry, "verification-test", [DEVELOPMENT_VERIFICATION_JOB]);
  expect(await worker.processOne()).toEqual({ status: "completed", job_id });
  expect(sent).toMatchObject({ type: "command_run", run_id: ids.run, development_verification: {
    job_id, launch_id: ids.launch, workspace_id: binding.workspace.id, workspace_location_id: ids.location, check: input.check,
  } });
  expect((await operation.execute(getAction, { job_id }, actor, randomUUID())).body).toMatchObject({ data: { state: "completed", result: { status: "passed", output: "verified" } } });
  expect(jobToOut((await queue.getJob(job_id))!).result).toBeNull();

  const nextLaunch = randomUUID();
  await db.pool.query("UPDATE run_attempts SET launch_id=$2::text,launch_isolation_json=jsonb_set(launch_isolation_json,'{launch_id}',to_jsonb($2::text)) WHERE run_id=$1", [ids.run, nextLaunch]);
  expect((await operation.execute(getAction, { job_id }, actor, randomUUID())).http_status).toBe(404);
  sent = undefined;
  expect(await registry.dispatch({
    job_id, space_id: job.space_id, user_id: job.user_id, job_type: DEVELOPMENT_VERIFICATION_JOB,
    attempts: 1, max_attempts: 1, worker_id: "test", payload: job.payload_json,
  })).toMatchObject({ status: "unavailable", reason: "verification_authority_changed" });
  expect(sent).toBeUndefined();
});

it("requires location opt-in and a write-capable attempt on the owning Host", async context => {
  if (!db.available) return context.skip();
  const { actor, binding } = await openRun();
  const operation = await operationRuntime(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
  const input = { change_set_id: binding.changeSetId, check: { kind: "browser" } };
  await db.pool.query("UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json,'{development_verification,workspace_location_ids}','[]') WHERE id=$1", [ids.host]);
  const denied = await operation.execute(requestAction, input, actor, randomUUID(), "disabled");
  expect(denied.body).toMatchObject({ error: { metadata: { code: "verification_not_enabled" } } });
  await db.pool.query("UPDATE run_attempts SET launch_isolation_json=jsonb_set(launch_isolation_json,'{sandbox_mode}','\"read_only\"') WHERE run_id=$1", [ids.run]);
  expect((await operation.execute(requestAction, input, actor, randomUUID(), "read-only")).http_status).toBe(404);
  expect((await db.pool.query("SELECT id FROM jobs WHERE space_id=$1 AND job_type=$2", [ids.space, DEVELOPMENT_VERIFICATION_JOB])).rowCount).toBe(0);
});
