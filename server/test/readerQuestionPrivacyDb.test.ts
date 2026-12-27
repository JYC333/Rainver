import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import { randomUUID } from "node:crypto";
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { InvocationSnapshotSafeSchema, type FileReceipt } from "@rainver/protocol";
import * as coreTables from "../src/db/schema/coreSchemaTables.js";
import { policyDecisionRecords } from "../src/db/schema/policy.js";
import { routeDecisions } from "../src/db/schema/routeDecisions.js";
import { defineRuns } from "../src/db/schema/runs.js";
import { executionControlSnapshots } from "../src/db/schema/runtimeContext.js";
import { tokenUsageEvents } from "../src/db/schema/usage.js";
import { SERVER_MODULES } from "../src/gateway/routeRegistry.js";
import { __resetContentPolicyGuardsForTests } from "../src/modules/access/contentPolicyGuards.js";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { filesModule } from "../src/modules/files/index.js";
import { __resetVersionDependentsForTests } from "../src/modules/files/purge.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { forgetQuestionText } from "../src/modules/reader/questionForgetting.js";
import { InvocationSnapshotService } from "../src/modules/runtimeContext/invocationSnapshotService.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { recordUsageObservation } from "../src/modules/usage/service.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { personReadCatalog, readPersonEntry } from "../src/modules/systemActions/personReads.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { createFileWorld, type FileWorld } from "./support/fileWorld.js";
import { linesPdf } from "./support/pagePdf.js";
import { annotating, joinProject, textAnchor } from "./support/pdfAnnotations.js";
import { ASSISTANT_MODELS, seedReaderAssistant } from "./support/readerAssistant.js";
import type { SyntheticAcpHost } from "./support/syntheticAcpHost.js";
import { useTestDatabase } from "./support/testDatabase.js";

const { jobEvents, jobs } = coreTables;
// Every table `runs.ts` declares, so one added there later is checked too. This call only yields their names, which
// needs no reference to another table; the tables themselves are the ones the schema exports.
const runTables = Object.fromEntries(Object.keys(defineRuns({} as Parameters<typeof defineRuns>[0]))
  .map((name) => [name, coreTables[name as keyof typeof coreTables]])) as ReturnType<typeof defineRuns>;

/**
 * The words of a question about a PDF, against everything the server can be asked for and everything its Run can hold:
 * they reach nobody but the person who asked, through the question's own reads, and nothing of them stays.
 */
const database = useTestDatabase(import.meta.filename, { max: 10 });
let world: FileWorld, person: string, home: string, assistant: string, host: SyntheticAcpHost, worker: JobWorker;
const routes = new Set<string>();
const { call } = annotating(() => world);
const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const drain = async () => { for (let i = 0; i < 20; i += 1) if ((await worker.processOne()).status === "idle") return; throw new Error("Jobs did not settle"); };

const [QUESTION, ANSWER] = ["QUESTION-of-mine-7f3a", "ANSWER-of-the-model-9c1b"];
async function asked(file: FileReceipt, answer: Awaited<ReturnType<SyntheticAcpHost["answer"]>>): Promise<string> {
  world.as(person);
  host.answer = () => answer;
  const made = await call("POST", "/questions", { version_id: file.version_id, kind: "ask", question: QUESTION, anchor: textAnchor("The dominant", { on: "The dominant models are based on" }), language: "en" });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  await drain();
  return made.body.data.question_id;
}

beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterAll(() => { fileUseSites.__resetForTests(); __resetContentPolicyGuardsForTests(); __resetVersionDependentsForTests(); });
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database, { modules: [
    { name: "seesRoutes", registerRoutes: (app) => { app.addHook("onRoute", (route) => { if ([route.method].flat().includes("GET")) routes.add(route.url); }); } },
    ...SERVER_MODULES.filter((module) => module !== systemActionsModule && module !== filesModule),
  ] });
  [person, home] = [randomUUID(), randomUUID()];
  await seedSpaceMember(database.pool, { space: world.space, user: person });
  await joinProject(world, person);
  await rows("UPDATE project_members SET role = 'member' WHERE project_id = $1 AND user_id = $2", [world.project, person]);
  await rows("INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at) VALUES ($1, 'Home', 'personal', $2, now(), now())", [home, person]);
  await rows("INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, 'owner', 'active', now(), now())", [randomUUID(), home, person]);
  ({ assistant, host, worker } = await seedReaderAssistant(database.pool, world.config, { person, home, spaces: [{ id: world.space, owner: world.owner }] }));
});
afterEach(async () => { host?.disconnect(); if (database.available) await world.close(); });
const document = async () => {
  world.as(person);
  return world.add(linesPdf([["The dominant models are based on"], [randomUUID()]]), { target: { kind: "reading", project_id: world.project, visibility: "space_shared" } });
};

/** What a runtime reports of a Run that used tokens. */
const spent = (runId: string, more: object = {}) => recordUsageObservation(world.config, {
  space_id: home, event_type: "llm.generation", source_type: "local_run", source_resource_type: "run", source_resource_id: runId, execution_channel: "local_cli", runtime_key: "opencode", model: ASSISTANT_MODELS[0],
  run_id: runId, root_run_id: runId, agent_id: assistant, external_session_id: `of-${runId}`, usage_details: { input: 30, output: 12 }, request_count: 2, usage_accuracy: "provider_reported", dedupe_confidence: "high",
  idempotency_key: `runtime-context:${runId}:${randomUUID()}:0`, metadata: { acp: { said: runId } }, dimensions: { runtime_profile_id: runId, run_attempt_number: 1 }, ...more,
});

/** A value that this schema takes, with the words wherever it takes a text: also in a field that is added later. Of the kinds of an actor it has the one with this number. */
function saying(schema: z.ZodTypeAny, words: string, actor = 0): unknown {
  const of = (inner: z.ZodTypeAny) => saying(inner, words, actor);
  if (schema instanceof z.ZodEffects) return of(schema.innerType());
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return of(schema.unwrap());
  if (schema instanceof z.ZodDiscriminatedUnion) return of(schema.options[actor]);
  if (schema instanceof z.ZodObject) return Object.fromEntries(Object.entries<z.ZodTypeAny>(schema.shape).map(([key, inner]) => [key, of(inner)]).filter(([, value]) => value !== undefined));
  if (schema instanceof z.ZodArray) return [of(schema.element)];
  if (schema instanceof z.ZodString) return words;
  if (schema instanceof z.ZodNumber) return schema.safeParse(0).success ? 0 : 1;
  if (schema instanceof z.ZodEnum) return schema.options.at(-1);
  if (schema instanceof z.ZodLiteral) return schema.value;
  if (schema instanceof z.ZodNever) return undefined;
  throw new Error(`Say here what a ${schema.constructor.name} may hold`);
}

describe("what a question cost", () => {
  it("is seen and counted by whoever oversees the spending, but only the person who asked learns which Run it was", async () => {
    const admin = randomUUID(), runId = await asked(await document(), { text: ANSWER });
    await seedSpaceMember(database.pool, { space: home, user: admin, role: "admin" });
    await rows("UPDATE spaces SET oversight_mode = 'full' WHERE id = $1", [home]);
    await spent(runId);
    const get = async (who: string, path: string) => {
      world.as(who, home);
      const response = await world.app.inject({ url: `/api/v1/usage/${path}${path.includes("?") ? "&" : "?"}view=all_visible` });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    const [mine, seen] = [(await get(person, "events")).items[0], (await get(admin, "events")).items[0]];
    expect(mine).toMatchObject({ run_id: runId, meter_subject_type: "run", source_resource_id: runId, dimensions: { run_attempt_number: 1 } });
    // Nothing else differs: tokens, model, time and Agent are those of the row.
    expect(seen).toEqual({ ...mine, run_id: null, external_session_id: null, source_resource_type: null, source_resource_id: null, meter_subject_type: "user", meter_subject_id: person, dimensions: {}, metadata: { request_count_known: true } });
    expect(seen).toMatchObject({ model: ASSISTANT_MODELS[0], input_tokens: 30, output_tokens: 12, request_count: 2 });
    for (const path of ["events", "sessions", "subjects", "budget-preview", "dashboard", "dimensions", "summary?group_by=subject", "summary?group_by=session", "summary?group_by=dimension:runtime_profile_id", "timeseries?group_by=subject"]) {
      expect(JSON.stringify(await get(admin, path)), path).not.toContain(runId);
    }
    expect((await get(person, "sessions")).items[0].run_ids).toEqual([runId]);
    expect((await get(admin, "summary")).totals).toEqual((await get(person, "summary")).totals);
    // A filter tells nothing either.
    expect((await get(admin, `events?subject_type=run&subject_id=${runId}`)).items).toEqual([]);
  });
});

describe("the words of a question", () => {
  it("are in no answer of any GET route but the question's own, for its owner, an overseeing admin and the owner of the document's Space", async () => {
    // Somebody who may look at everything of that Space.
    const admin = randomUUID();
    await seedSpaceMember(database.pool, { space: home, user: admin, role: "admin" });
    await rows("UPDATE spaces SET oversight_mode = 'full' WHERE id = ANY($1::varchar[])", [[home, world.space]]);
    const file = await document(), ids = [await asked(file, { text: `${ANSWER} [[p:1]]` }), await asked(file, { error: `Too long: ${QUESTION}` })];
    // The job that forgets the question belongs to it, and so does any other that names its Run: whatever they say is said to nobody.
    await rows("INSERT INTO jobs (id, space_id, user_id, job_type, status, priority, payload_json, attempts, max_attempts, scheduled_at, created_at, updated_at) SELECT gen_random_uuid(), space_id, user_id, 'another_of_the_run', 'failed', 0, payload_json, 1, 1, now(), now(), now() FROM jobs WHERE job_type = 'agent_run'");
    await rows("UPDATE jobs SET error = $1, result_json = jsonb_build_object('said', $1::text), payload_json = payload_json || jsonb_build_object('said', $1::text) WHERE payload_json ? 'run_id'", [QUESTION]);
    await rows("INSERT INTO job_events (id, job_id, event_type, message, data, created_at) SELECT gen_random_uuid(), id, 'log', $1, jsonb_build_object('said', $1::text), now() FROM jobs", [QUESTION]);
    const jobs = await rows("SELECT id, payload_json->>'run_id' AS run FROM jobs WHERE payload_json->>'run_id' = ANY($1::varchar[])", [ids]);
    expect(jobs).toHaveLength(3 * ids.length);
    const [session] = await rows("SELECT id FROM sessions"), address = await world.app.listen({ port: 0, host: "127.0.0.1" });
    const named = async (who: string, space: string) => {
      world.as(who, space);
      const asks = [...routes].flatMap((route) => jobs.flatMap(({ id: jobId, run: id }) => {
        const of: Record<string, string> = { jobId, agentId: assistant, spaceId: space, projectId: world.project, userId: person, sessionId: session.id, conversationId: session.id, versionId: file.version_id };
        const path = route.replace(/:(\w+)(\([^)]*\))?/g, (_all, name: string) => of[name] ?? id);
        // A list and a search are also asked for the Run and for its words.
        return ["", .../\/:|stream$/.test(route) ? [] : ["?q=QUESTION-of-mine&query=QUESTION-of-mine", `?run_id=${id}&limit=50`]].map((search) => ({ route, url: path + search }));
      }));
      const found = new Set<string>(), seen = new Set<string>();
      await Promise.all(Array.from({ length: 48 }, async () => {
        for (let next = asks.pop(); next; next = asks.pop()) {
          if (seen.has(next.url)) continue;
          seen.add(next.url);
          let text = "";
          // A stream does not end: what came until then counts.
          try {
            const response = await fetch(address + next.url, { redirect: "manual", signal: AbortSignal.timeout(3_000) });
            for await (const chunk of response.body ?? []) text += Buffer.from(chunk).toString("utf8");
          } catch (error) { if ((error as Error).name !== "TimeoutError") throw error; }
          if (text.includes(QUESTION) || text.includes(ANSWER)) found.add(next.route);
        }
      }));
      return [...found].sort();
    };
    expect(routes.size).toBeGreaterThan(400);
    // The panel follows the live text in the Personal Space, and reads the answer where the document is.
    expect(await named(person, home)).toEqual(["/api/v1/runs/:runId/turn", "/api/v1/runs/:runId/turn/stream"]);
    expect(await named(person, world.space)).toEqual(["/api/v1/reader/questions/:questionId"]);
    world.as(person, home);
    for (const { id } of jobs) {
      expect((await world.app.inject({ url: `/api/v1/jobs/${id}` })).json()).toMatchObject({ id, payload: null, result: null, error: null });
      expect((await world.app.inject({ url: `/api/v1/jobs/${id}/events` })).json().every((event: { data: unknown }) => event.data === null)).toBe(true);
    }
    expect(await named(admin, home)).toEqual([]);
    expect(await named(world.owner, world.space)).toEqual([]);
  }, 180_000);

  it("are in no notice of a job that failed for good", async () => {
    const runId = await asked(await document(), { text: ANSWER }), queue = new PgJobQueueRepository(database.pool, settleRunBehindJob), failing = new JobHandlerRegistry(), told: string[] = [];
    failing.register("another_job", async () => { throw new Error(`Too long: ${QUESTION}`); });
    const jobs = new JobWorker(queue, failing, "failing", ["another_job"], 0, { emit: async (notice) => { told.push(notice.message); } });
    // Also of a job in another Space than its Run.
    for (const [space, payload] of [[home, { run_id: runId }], [world.space, { run_id: runId }], [home, {}]] as const) {
      await queue.enqueue({ job_type: "another_job", space_id: space, user_id: person, payload, max_attempts: 1 });
      expect((await jobs.processOne()).status).toBe("failed");
    }
    expect(told).toEqual([expect.stringMatching(/reached max_attempts \(1\)$/), expect.stringMatching(/reached max_attempts \(1\)$/), expect.stringContaining(QUESTION)]);
  });

  it("are in no read of the personal Assistant", async () => {
    const file = await document(), ids = [await asked(file, { text: `${ANSWER} [[p:1]]` }), await asked(file, { error: `Too long: ${QUESTION}` })], read: string[] = [];
    for (const entry of personReadCatalog().filter(({ route }) => /\/runs\b|\/jobs\b/.test(route))) for (const runId of ids) {
      const params = Object.fromEntries([...entry.route.matchAll(/:(\w+)/g)].map(([, name]) => [name!, runId]));
      const result = JSON.stringify(await readPersonEntry(database.pool, person, { kind: "entry", read: entry.read, space_id: home, params } as never, world.config));
      expect(result, entry.read).not.toContain(QUESTION);
      expect(result, entry.read).not.toContain(ANSWER);
      read.push(entry.read);
    }
    expect(read).toEqual(expect.arrayContaining(["runs.list", "runs.get", "runs.attempts", "runs.evaluations", "runs.finalizations"]));
  });

  // A word without a space, as short as a word gets, looks like a code: nothing may stay because of how it looks.
  it.each([["a sentence", `why ${QUESTION}`], ["a single long word", `${QUESTION}/of:me@home`], ["a single short word", "Zq7x"]])("are gone from every text column and JSON key that a table of the Run has, also one that is added later, written as %s", async (_as, words) => {
    const file = await document(), runId = await asked(file, { error: `Too long: ${QUESTION}` }), [job] = await rows("SELECT id FROM jobs WHERE job_type = 'agent_run'"), [forgetting] = await rows("SELECT id FROM jobs WHERE job_type = 'reader_question_forget'");
    const [attempt] = await rows("SELECT id FROM run_attempts"), one = (sql: string, params: unknown[]) => rows(sql, [randomUUID(), ...params]);
    for (const { id } of [job, forgetting]) await one("INSERT INTO job_events (id, job_id, event_type, message, data, created_at) VALUES ($1, $2, 'log', 'x', '{}', now())", [id]);
    await one("INSERT INTO run_supervisor_decisions (id, space_id, run_id, attempt_id, decision, reason_code, created_at) VALUES ($1, $2, $3, $4, 'human_review', 'x', now())", [home, runId, attempt.id]);
    await one("INSERT INTO verification_results (id, space_id, run_id, attempt_number, verifier_type, status, started_at, completed_at, created_at) VALUES ($1, $2, $3, 1, 'x', 'failed', now(), now(), now())", [home, runId]);
    await one("INSERT INTO external_run_records (id, space_id, run_id, vendor, created_at) VALUES ($1, $2, $3, 'other', now())", [home, runId]);
    await one("INSERT INTO policy_decision_records (id, space_id, run_id, action, decision, risk_level, created_at) VALUES ($1, $2, $3, 'x', 'allow', 'low', now())", [home, runId]);
    await spent(runId);
    // Every table that says something of one Run. What belongs to a Task beside it, no question has.
    const says = (table: PgTable) => Object.values(getTableColumns(table)).some((column) => /^Pg(Text|Jsonb?)$/.test(column.columnType));
    const tables = [...new Set([...Object.values(runTables).filter((table) => is(table, PgTable) && says(table) && table !== runTables.taskEvaluations), routeDecisions, executionControlSnapshots, policyDecisionRecords, tokenUsageEvents, jobs, jobEvents])] as PgTable[];
    const unknown = { said: words, [words]: 1, inner: { said: [words, { said: words }] } };
    const filled = (value: unknown): unknown => Array.isArray(value) ? [...value.map(filled), QUESTION.repeat(12), words, unknown]
      : value !== null && typeof value === "object" ? { ...Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, /^(launch_id|run_id)$/.test(key) ? inner : filled(inner)])), ...unknown } : words;
    const refused: string[] = [], took: string[] = [];
    for (const table of tables) for (const column of Object.values(getTableColumns(table))) {
      const isJson = /^PgJsonb?$/.test(column.columnType), name = `${getTableName(table)}.${column.name}`;
      if (!isJson && !/^Pg(Varchar|Text|Char)$/.test(column.columnType) || /^(jobs\.job_type|\w+\.id)$/.test(name)) continue;
      const where = table === runTables.runs ? "id = $1" : table === jobs ? "payload_json->>'run_id' = $1" : table === jobEvents ? "job_id IN (SELECT id FROM jobs WHERE payload_json->>'run_id' = $1)" : "run_id = $1";
      const found = await rows(`SELECT id, ${column.name} AS value FROM ${getTableName(table)} WHERE ${where}`, [runId]);
      expect(found.length, name).toBeGreaterThanOrEqual(table === jobs || table === jobEvents ? 2 : 1);
      for (const { id, value } of found) {
        // By this column its row is found.
        if (column.name === "run_id") continue;
        try { await rows(`UPDATE ${getTableName(table)} SET ${column.name} = $2 WHERE id = $1`, [id, isJson ? JSON.stringify(filled(value ?? {})) : words]); took.push(name); }
        catch (error) { expect((error as { code: string }).code, name).toMatch(words.length > 4 ? /^(23503|23514|23505|22001)$/ : /^(23503|23514|23505)$/); refused.push(`${name} ${column.getSQLType()}`); }
      }
    }
    // The database itself refuses words only in short columns: a reference, one of a few states, or too small for them.
    expect(refused.filter((name) => / (text|jsonb?)$/.test(name))).toEqual([]);
    expect(took).toEqual(expect.arrayContaining(["runs.output_json", "runs.contract_snapshot_json", "runs.capabilities_json", "run_events.summary", "run_events.metadata_json", "run_evaluations.notes", "run_steps.title", "jobs.error", "job_events.data",
      "token_usage_events.metadata_json", "route_decisions.candidates_json", "policy_decision_records.policy_rule_id", "execution_control_snapshots.snapshot_json"]));
    // What was planned to be sent, of which the snapshot is one whole of its own schema.
    await rows("UPDATE invocation_deliveries SET delivery_metadata_json = delivery_metadata_json || jsonb_build_object('model', $1::text, 'said', $1::text) WHERE invocation_id = $2", [words, runId]);
    await rows("UPDATE context_window_reconciliations SET model = $1::text, plan_json = plan_json || jsonb_build_object('model', $1::text) WHERE invocation_id = $2", [words, runId]);
    await rows("UPDATE invocation_snapshots SET safe_snapshot_json = $1 WHERE invocation_id = $2", [saying(InvocationSnapshotSafeSchema, words), runId]);
    await withQueryableTransaction(database.pool, (tx) => forgetQuestionText(tx, runId));
    // In no table at all, of the Run or not. The ones that name the Run and are not filled above hold only ids, times and names that are in our code.
    const everywhere = await rows("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'"), left: string[] = [], naming: string[] = [];
    for (const { name } of everywhere) for (const { row } of await rows(`SELECT to_jsonb(t) AS row FROM "${name}" t WHERE strpos(t::text, $1) > 0 OR strpos(t::text, $2) > 0 OR strpos(t::text, $3) > 0`, [QUESTION, words, runId])) {
      left.push(...Object.entries(row).filter(([, value]) => [QUESTION, words].some((said) => JSON.stringify(value).includes(said))).map(([key]) => `${name}.${key}`));
      if (!tables.some((table) => getTableName(table) === name)) naming.push(name);
    }
    expect(left).toEqual([]);
    // A table that is new here has to be looked at first.
    expect([...new Set(naming)].sort()).toEqual(["agent_attention_source_revisions", "agent_data_read_logs", "content_egress_records", "context_event_scopes", "context_events", "context_micro_checkpoints", "context_window_reconciliations",
      "invocation_deliveries", "invocation_snapshots", "operation_idempotency", "work_context_setups"]);
    // What was to be sent can still be read as such.
    expect(await new InvocationSnapshotService(database.pool).safeSnapshotsFor(home, [runId]).then((of) => of(runId))).toEqual([expect.objectContaining({ invocation_id: runId, error_code: null })]);
  });

  it("are gone from every place that the snapshot of what was sent has for a text, and it can still be read with its counts", async () => {
    const runId = await asked(await document(), { text: ANSWER }), snapshots = new InvocationSnapshotService(database.pool);
    const read = async () => (await snapshots.safeSnapshotsFor(home, [runId]))(runId)[0]!, forget = () => withQueryableTransaction(database.pool, (tx) => forgetQuestionText(tx, runId));
    const real = await read(), { id, invocation_id, delivery_id, attempt, space_id, control_ref, actor } = real;
    expect(real.planned_tokens).toBeGreaterThan(0);
    await forget();
    const { planned_prompt_tokens, allocations, total_window_tokens, reserved_output_tokens } = real.budget;
    expect(await read()).toMatchObject({ id, invocation_id, delivery_id, attempt, space_id, control_ref, actor, agent_id: assistant, planned_tokens: real.planned_tokens, actual_tokens: real.actual_tokens, capture_status: real.capture_status,
      delivered_at: real.delivered_at, budget: { planned_prompt_tokens, allocations, total_window_tokens, reserved_output_tokens } });
    const actors = InvocationSnapshotSafeSchema.innerType().shape.actor.options.length;
    expect(actors).toBeGreaterThan(1);
    for (let kind = 0; kind < actors; kind += 1) {
      const full = saying(InvocationSnapshotSafeSchema, QUESTION, kind);
      expect(InvocationSnapshotSafeSchema.parse(full)).toEqual(full);
      await rows("UPDATE invocation_snapshots SET safe_snapshot_json = $1 WHERE invocation_id = $2", [full, runId]);
      await forget();
      const left = await read();
      expect(left).toMatchObject({ id, invocation_id, delivery_id, attempt, space_id, control_ref, actor });
      expect(JSON.stringify(left)).not.toContain(QUESTION);
    }
  });

  it("leave a record of who asked when, of which document, and what it cost", async () => {
    const file = await document(), runId = await asked(file, { error: `Too long: ${QUESTION}` });
    const kept = async () => (await rows(`SELECT status, agent_id, owner_user_id, runtime_key, ended_at, model_override_json - 'acp_session_config' - 'runtime_reported_model' AS override, runtime_profile_id, error_json - 'error_text' #- '{runtime_failure,message}' #- '{runtime_failure,vendor_code}' #- '{runtime_failure,phase_elapsed_ms}' #- '{runtime_target,installation}' AS error,
      contract_snapshot_json #- '{workflow_input_json,reader_question,forgotten}' #- '{workflow_input_json,reader_question,model}' #- '{workflow_input_json,reader_question,profile_hash}' #- '{workflow_input_json,reader_question,request_hash}' #> '{workflow_input_json}' AS question, contract_snapshot_json->'policy_context_json' AS policy, context_taint_json FROM runs WHERE id = $1`, [runId]))[0];
    const settled = () => rows("SELECT settlement_json, status FROM run_finalizations"), before = [await kept(), await settled()];
    expect((await call("POST", `/questions/${runId}/forget`, {})).status).toBe(200);
    expect([await kept(), await settled()]).toEqual(before);
    expect((await rows("SELECT summary, error_message, error_code FROM run_events WHERE event_type = 'adapter_completed'"))).toEqual([{ summary: null, error_message: null, error_code: "runtime_nonzero_exit" }]);
  });
});
