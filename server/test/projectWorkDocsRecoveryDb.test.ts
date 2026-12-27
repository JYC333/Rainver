import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedConversationMessages, seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { openAiChatResponse } from "./support/piAiHttp.js";
import { performQueuedProviderTaskJob, providerTaskTestConfig, seedTestModelProvider } from "./support/providerTaskFixture.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { __setProviderCommandStoreForTests, resolveProviderCommandStore } from "../src/modules/providers/commands/store.js";
import { __setProviderHttpClientForTests } from "../src/modules/providers/invocation/invocation.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { PgRunRepository, type RunRecord } from "../src/modules/runs/repository.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { captureWorkDocEntries } from "../src/modules/projectWorkDocs/agentTools.js";
import { pieceEnd } from "../src/modules/projectWorkDocs/backfill.js";
import { documentText } from "../src/modules/projectWorkDocs/documents.js";
import { insertEntries, type NewEntry } from "../src/modules/projectWorkDocs/entries.js";
import { projectWorkDocsModule } from "../src/modules/projectWorkDocs/index.js";
import { registerProjectWorkDocsJobs } from "../src/modules/projectWorkDocs/reconcile.js";
import { organiserAnswer } from "./support/workDocsAnswers.js";

/**
 * What goes on by itself: the plan for records that wait, and a backfill's
 * batches. Everything runs through the queue, the way the worker does it; only
 * the provider's HTTP reply and the clock (`elapse`) are the test's.
 */
const db = useTestDatabase(import.meta.filename, { max: 6 });
let space: string, owner: string, project: string, config: ReturnType<typeof providerTaskTestConfig>, app: ReturnType<typeof buildModuleServer>, worker: JobWorker;
/** Every prompt batch that was really sent, and the model it went to. */
let sent: Array<{ model: string; batch: Record<string, any> }>;
/** What the provider answers; null fails the call. */
let reply: (batch: Record<string, any>) => object | null | Promise<object | null>;

const as = (userId: string) => __setAuthIdentityForTests({ spaceId: space, userId });
const state = async () => (await app.inject({ method: "GET", url: `/api/v1/projects/${project}/work-docs` })).json();
const recovery = async () => (await state()).settings.recovery;
const command = (method: "POST" | "PATCH", path: string, payload: object = {}) =>
  app.inject({ method, url: `/api/v1/projects/${project}/work-docs${path}`, payload, headers: { "idempotency-key": randomUUID() } });
const ok = async (method: "POST" | "PATCH", path: string, payload: object = {}) => {
  const response = await command(method, path, payload);
  expect(response.statusCode, response.body).toBeLessThan(300);
  return response.json().data;
};
const settings = async (change: object) => ok("PATCH", "/settings", { expected_revision: (await state()).settings.revision, ...change });
const rows = async (sql: string, params: unknown[] = []) => (await db.pool.query(sql, params)).rows;
const jobs = () => rows(`SELECT j.id, j.kind, j.status, j.run_id, j.error_code, j.entry_count, j.result_json, r.parent_run_id, r.instructed_by_user_id, r.trigger_origin
  FROM project_work_doc_jobs j LEFT JOIN runs r ON r.id=j.run_id WHERE j.space_id=$1 ORDER BY j.created_at, j.id`, [space]);
const entries = () => rows(`SELECT id, kind, summary, topic, status, source_kind, source_message_id, audience, applied_note_id FROM project_work_doc_entries WHERE space_id=$1 ORDER BY created_at, id`, [space]);
const docBySlot = async (slot: string) => (await rows(`SELECT note_id FROM project_work_doc_documents d JOIN notes n ON n.object_id=d.note_id WHERE d.space_id=$1 AND slot_code=$2 AND n.status='active'`, [space, slot]))[0]?.note_id as string | undefined;
const noteText = async (noteId: string) => documentText((await rows(`SELECT content_json FROM notes WHERE object_id=$1`, [noteId]))[0].content_json);
const backfill = async () => (await state()).backfills[0];

/** Works every job that is due — provider calls, reconciles and alarms — until none is left. */
const drain = async () => { for (let i = 0; i < 80; i += 1) { if ((await worker.processOne()).status === "idle") return; } throw new Error("Jobs did not settle"); };
/** Lets this much time pass for everything the module waits for. */
const elapse = async (hours: number) => {
  const by = `${hours} hours`;
  await db.pool.query(`UPDATE jobs SET scheduled_at=scheduled_at - $2::interval WHERE space_id=$1 AND status='pending'`, [space, by]);
  await db.pool.query(`UPDATE project_work_doc_entries SET retry_after=retry_after - $2::interval WHERE space_id=$1`, [space, by]);
  await db.pool.query(`UPDATE project_work_doc_jobs SET finished_at=finished_at - $2::interval WHERE space_id=$1`, [space, by]);
  await db.pool.query(`UPDATE project_work_doc_backfills SET next_attempt_at=next_attempt_at - $2::interval WHERE space_id=$1`, [space, by]);
  await db.pool.query(`UPDATE project_work_doc_settings SET recovery_json=jsonb_set(recovery_json, '{due_at}', to_jsonb((recovery_json->>'due_at')::timestamptz - $2::interval)) WHERE space_id=$1 AND recovery_json->>'state'='scheduled'`, [space, by]);
};

const conversation = async (user = owner, room: string | null = null) => {
  const session = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, user_id, room_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'Chat','active',now(),now())`, [session, space, project, room ? null : user, room]);
  return session;
};
const roomConversation = async () => conversation(owner, (await rows(`SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline`, [space, project]))[0].id);
async function turn(user = owner): Promise<RunRecord> {
  const session = await conversation(user), run = randomUUID();
  await seedRun(db.pool, { id: run, space, owner: user, agent: randomUUID(), version: randomUUID() });
  await db.pool.query(`UPDATE runs SET project_id=$2, session_id=$3, instructed_by_user_id=$4, owner_user_id=$4, visibility='private' WHERE id=$1`, [run, project, session, user]);
  return (await new PgRunRepository(db.pool).getRun(space, run))!;
}
/** A key change recorded in a turn, which asks for an organisation. */
const decide = async (summary: string, user = owner) => captureWorkDocEntries(db.pool, await turn(user), { entries: [{ kind: "decision", summary }] } as never, null);
/** Records that wait without having asked for anything. */
const plant = async (count: number, extra: Partial<NewEntry> = {}) => {
  const source = await turn();
  await withQueryableTransaction(db.pool, tx => insertEntries(tx, space, project, Array.from({ length: count }, (_, n) => ({
    kind: "research" as const, summary: `调研记录第 ${n} 条。`, topic: `主题${n}`, sourceKind: "conversation" as const, sourceSessionId: source.session_id!, sourceRunId: source.id,
    sourceOccurredAt: new Date().toISOString(), audience: "project" as const, ownerUserId: owner, ...extra }))));
};
/** What a Room conversation gave: every reader of the Project reads it, however many there are. */
const plantShared = async (count: number) => plant(count, { sourceKind: "backfill", sourceSessionId: await roomConversation(), sourceRunId: null });
const operation = (entryIds: string[], markdown: string) => ({ entry_ids: entryIds, new_document_title: "检索：召回与排序方案", section: "决定", markdown });
const organise = (batch: Record<string, any>) => organiserAnswer({ operations: [operation(batch.entries.map((entry: { entry_id: string }) => entry.entry_id), `整理第 ${sent.length} 批。`)] });
/** One entry per piece of history sent, quoting where it starts. */
const extract = (batch: Record<string, any>) => ({ entries: batch.messages.slice(0, 40).map((message: { message_id: string; content: string; chars?: string }) => ({ message_id: message.message_id, kind: "research", summary: `摘录：${message.content.slice(0, 30)} ${message.chars ?? ""}`.trim(), detail: null, topic: message.content.slice(0, 12) })) });
const answerAll = (batch: Record<string, any>) => batch.messages ? extract(batch) : organise(batch);
const fail = () => null;
const memberOf = async (role = "member") => {
  const user = randomUUID();
  await seedSpaceMember(db.pool, { space, user });
  await db.pool.query(`INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'active',now(),now())`, [randomUUID(), space, project, user, role]);
  return user;
};
let provider: string;

beforeEach(async () => {
  await resetTables(db.pool, ["spaces", "users", "jobs"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); project = randomUUID(); sent = []; reply = answerAll;
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team", projectName: "Aster" });
  config = providerTaskTestConfig(db.connectionUri, "/tmp/rainver-work-docs-recovery-tests");
  app = buildModuleServer(config, [systemActionsModule, projectWorkDocsModule]);
  as(owner);
  __setProviderHttpClientForTests({ fetch: async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ role: string; content: unknown }> };
    const content = body.messages.filter(message => message.role === "user").at(-1)!.content;
    const batch = JSON.parse(typeof content === "string" ? content : (content as Array<{ text: string }>).map(part => part.text).join("")) as Record<string, any>;
    sent.push({ model: body.model, batch });
    const output = await reply(batch);
    return output ? openAiChatResponse({ choices: [{ message: { content: JSON.stringify(output) } }], model: body.model, usage: {} }) : new Response("{}", { status: 500 });
  } } as never);
  const registry = new JobHandlerRegistry();
  registerProjectWorkDocsJobs(registry, config);
  // Provider calls go through the production handler; its own registry performs them.
  registry.register("provider_task_run", async job => {
    const { buildJobHandlerRegistry } = await import("../src/composition/jobsWorker.js");
    return buildJobHandlerRegistry(config).dispatch(job);
  });
  worker = new JobWorker(new PgJobQueueRepository(db.pool, settleRunBehindJob), registry, "work-docs-recovery", ["provider_task_run", "project_work_docs_reconcile", "project_work_docs_retry"], 0);
  provider = await seedTestModelProvider(db.pool, { space, owner, config });
  await settings({ consolidation_provider_id: provider });
});
afterEach(async () => {
  __setAuthIdentityForTests(null);
  __setProviderCommandStoreForTests(null);
  __setProviderHttpClientForTests(null);
  await app?.close();
});

describe("a planned retry", () => {
  /** One organisation that failed, with its retry planned. */
  const failedOnce = async () => {
    reply = fail;
    expect(await decide("决定采用 BM25 作为召回基线。")).toMatchObject({ organisation: "queued" });
    await drain();
    expect(await recovery()).toMatchObject({ state: "scheduled", reason: "failed" });
    reply = answerAll;
    sent = [];
  };

  it("takes the records up again as the same turn, once, when nothing changed", async () => {
    await failedOnce();
    await drain();
    expect(sent).toEqual([]); // not before its time
    await elapse(1);
    await drain();
    expect(sent).toHaveLength(1);
    const [first, second] = await jobs();
    expect(second).toMatchObject({ status: "succeeded", parent_run_id: first.parent_run_id, instructed_by_user_id: owner, trigger_origin: "system" });
    expect((await entries())[0]).toMatchObject({ status: "applied" });
    expect(await recovery()).toBeNull();
    await elapse(48);
    await drain();
    expect(sent).toHaveLength(1);
  });

  it("is gone once organisation is turned off, and turning it on organises what waited as that person's request", async () => {
    const peer = await memberOf();
    await plantShared(1);
    reply = fail;
    await ok("POST", "/consolidate");
    await drain();
    expect(await recovery()).toMatchObject({ state: "scheduled", reason: "failed" });
    reply = answerAll;
    sent = [];
    await settings({ enabled: false });
    expect(await recovery()).toBeNull();
    await elapse(48);
    await drain();
    expect(sent).toEqual([]);
    as(peer);
    await settings({ enabled: true });
    expect(await recovery()).toMatchObject({ state: "scheduled", reason: "settings_changed" });
    await drain();
    expect(sent).toHaveLength(1);
    // The old turn's lineage is not billed for what somebody else turned on.
    expect((await jobs()).at(-1)).toMatchObject({ status: "succeeded", parent_run_id: null, instructed_by_user_id: peer });
    expect((await entries())[0]).toMatchObject({ status: "applied" });
  });

  it("never follows to another model: changing it drops the retry and organises on the new choice once", async () => {
    await failedOnce();
    await settings({ consolidation_provider_id: provider, consolidation_model: "other-model" });
    await drain();
    expect(sent.map(call => call.model)).toEqual(["other-model"]);
    await elapse(48);
    await drain();
    expect(sent).toHaveLength(1);
  });

  it.each([
    ["the provider's address", () => db.pool.query(`UPDATE model_providers SET base_url='https://elsewhere.invalid/v1' WHERE id=$1`, [provider])],
    ["the provider's default model", () => db.pool.query(`UPDATE model_providers SET default_model='dearer-model' WHERE id=$1`, [provider])],
    ["who owns and pays for the provider", async () => {
      const other = randomUUID();
      await seedSpaceMember(db.pool, { space, user: other });
      await db.pool.query(`DELETE FROM space_memberships WHERE user_id=$1`, [other]);
      await db.pool.query(`UPDATE model_providers SET owner_user_id=$2 WHERE id=$1`, [provider, other]);
    }],
  ])("stops, sending nothing, when %s changed under the same choice; a new key change starts again", async (_what, change) => {
    await failedOnce();
    await change();
    await elapse(1);
    await drain();
    expect(sent).toEqual([]);
    expect(await recovery()).toEqual({ state: "stopped", reason: "execution_changed", next_at: null });
    await elapse(48);
    await drain();
    expect(sent).toEqual([]);
    expect(await decide("决定先做离线评测。")).toMatchObject({ organisation: "queued" });
    expect(await recovery()).toBeNull();
  });

  const replaceKey = () => resolveProviderCommandStore(config).addPoolCredential(space, owner, provider, { api_key: "a-second-key" });

  it("never moves to another key by itself: the records wait, stated, until somebody asks again", async () => {
    await failedOnce();
    await replaceKey();
    await elapse(1);
    await drain();
    expect(await recovery()).toEqual({ state: "stopped", reason: "credential_changed", next_at: null });
    await elapse(48);
    await drain();
    expect(sent).toEqual([]);
    expect((await entries())[0]).toMatchObject({ status: "pending" });
    expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    await drain();
    expect(sent).toHaveLength(1);
    expect((await jobs()).at(-1)).toMatchObject({ status: "succeeded", parent_run_id: null, trigger_origin: "manual" });
    expect((await entries())[0]).toMatchObject({ status: "applied" });
    expect(await recovery()).toBeNull();
  });

  it("goes on by a new turn's own key change after the key was replaced", async () => {
    await failedOnce();
    await replaceKey();
    await elapse(1);
    await drain();
    expect(await decide("决定先做离线评测。")).toMatchObject({ organisation: "queued" });
    const [first] = await jobs();
    await drain();
    // As the new turn, never as a child of the old one.
    expect((await jobs()).at(-1)).toMatchObject({ status: "succeeded" });
    expect((await jobs()).at(-1).parent_run_id).not.toBe(first.parent_run_id);
    expect((await entries()).every(entry => entry.status === "applied")).toBe(true);
  });

  it("does not carry a request kept behind a running job over to a key that came meanwhile", async () => {
    await plant(1);
    let asked = false;
    reply = async batch => {
      if (!asked) { asked = true; await plant(1, { topic: "后来的主题" }); expect((await ok("POST", "/consolidate")).outcome).toBe("deferred"); await replaceKey(); }
      return answerAll(batch);
    };
    expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    await drain();
    await elapse(1);
    await drain();
    expect(sent).toHaveLength(1);
    expect(await recovery()).toEqual({ state: "stopped", reason: "credential_changed", next_at: null });
    expect((await entries()).map(entry => entry.status).sort()).toEqual(["applied", "pending"]);
  });

  it("a new request while the model is away replaces a plan made for an earlier key", async () => {
    await failedOnce();
    await replaceKey();
    await db.pool.query(`UPDATE model_provider_space_grants SET enabled=false WHERE provider_id=$1`, [provider]);
    expect((await ok("POST", "/consolidate")).outcome).toBe("provider_unavailable");
    await db.pool.query(`UPDATE model_provider_space_grants SET enabled=true WHERE provider_id=$1`, [provider]);
    await elapse(1);
    await drain();
    expect(sent).toHaveLength(1);
    expect((await jobs()).at(-1)).toMatchObject({ status: "succeeded", parent_run_id: null });
  });

  it("does not go on from a job that cannot say what it ran on", async () => {
    await decide("决定采用 BM25 作为召回基线。");
    await db.pool.query(`UPDATE project_work_doc_jobs SET route_hash=NULL, credential_hash=NULL WHERE space_id=$1`, [space]);
    reply = fail;
    await drain();
    expect(await recovery()).toEqual({ state: "stopped", reason: "execution_changed", next_at: null });
  });

  it("is not sent when the key is replaced between admission and the send", async () => {
    await decide("决定采用 BM25 作为召回基线。");
    await replaceKey();
    const [job] = await jobs();
    await performQueuedProviderTaskJob(db.pool, config, job.run_id);
    expect(sent).toEqual([]);
  });

  it("ends with the Run a person cancelled, until somebody records or asks again", async () => {
    await decide("决定采用 BM25 作为召回基线。");
    const [job] = await jobs();
    await new PgRunRepository(db.pool).markRunTerminal({ run_id: job.run_id, space_id: space, status: "cancelled", completed_at: new Date().toISOString(), error_json: { error_code: "user_cancelled" } });
    await db.pool.query(`UPDATE jobs SET status='cancelled' WHERE job_type='provider_task_run' AND space_id=$1`, [space]);
    await elapse(1); // the watch notices a Run whose own nudge was lost
    await drain();
    expect((await jobs())[0]).toMatchObject({ status: "cancelled", error_code: "run_cancelled" });
    expect(await recovery()).toEqual({ state: "stopped", reason: "cancelled", next_at: null });
    await elapse(48);
    await drain();
    expect(sent).toEqual([]);
    expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    await drain();
    expect((await entries())[0]).toMatchObject({ status: "applied" });
  });

  it("stops when its person no longer writes the Project", async () => {
    const peer = await memberOf();
    reply = fail;
    await plantShared(1);
    as(peer);
    expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    await drain();
    sent = [];
    await db.pool.query(`UPDATE project_members SET role='viewer' WHERE user_id=$1`, [peer]);
    await elapse(1);
    await drain();
    expect(sent).toEqual([]);
    as(owner);
    expect(await recovery()).toMatchObject({ state: "stopped", reason: "not_allowed" });
  });

  it("does nothing for an alarm an earlier release left, which cannot say what it was allowed on", async () => {
    await failedOnce();
    await db.pool.query(`UPDATE project_work_doc_settings SET recovery_json=NULL WHERE space_id=$1`, [space]);
    await new PgJobQueueRepository(db.pool, settleRunBehindJob).enqueue({ job_type: "project_work_docs_retry", space_id: space, user_id: owner, payload: { run_id: (await jobs())[0].run_id } });
    await elapse(48);
    await drain();
    expect(sent).toEqual([]);
  });
});

describe("a model that comes back", () => {
  const withdraw = (enabled: boolean) => db.pool.query(`UPDATE model_provider_space_grants SET enabled=$2 WHERE provider_id=$1`, [provider, enabled]);

  it("is looked for without sending anything, and the whole backlog is then organised batch by batch", async () => {
    await withdraw(false);
    await plant(90);
    expect(await decide("决定采用 BM25 作为召回基线。")).toMatchObject({ organisation: "provider_unavailable" });
    expect(await recovery()).toMatchObject({ state: "scheduled", reason: "unavailable" });
    const first = (await recovery()).next_at;
    await elapse(1);
    await drain();
    // Later each time, and nothing sent.
    const wait = async () => Date.parse((await recovery()).next_at) - Date.now();
    expect((await recovery()).next_at).not.toBe(first);
    expect(await wait()).toBeGreaterThan(20 * 60_000);
    expect(sent).toEqual([]);
    expect(await jobs()).toEqual([]);
    await withdraw(true);
    await elapse(1);
    await drain();
    expect((await jobs()).map(job => [job.status, job.entry_count])).toEqual([["succeeded", 40], ["succeeded", 40], ["succeeded", 11]]);
    expect(new Set((await jobs()).map(job => job.parent_run_id)).size).toBe(1);
    expect((await entries()).every(entry => entry.status === "applied")).toBe(true);
    expect(await recovery()).toBeNull();
  });

  it("does not carry a backlog over to a model or key that came up while its first batch ran", async () => {
    await plant(60);
    reply = async batch => { await db.pool.query(`UPDATE model_providers SET default_model='dearer-model' WHERE id=$1`, [provider]); return answerAll(batch); };
    expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    await drain();
    expect(sent.map(call => call.model)).toEqual(["test-model"]);
    expect(await recovery()).toMatchObject({ state: "scheduled", reason: "incomplete" });
    await elapse(1);
    await drain();
    expect(sent).toHaveLength(1);
    expect(await recovery()).toMatchObject({ state: "stopped", reason: "execution_changed" });
    expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    await drain();
    expect(sent.at(-1)!.model).toBe("dearer-model");
    expect((await entries()).every(entry => entry.status === "applied")).toBe(true);
  });

  it("stops looking after a bounded number of checks", async () => {
    await withdraw(false);
    await decide("决定采用 BM25 作为召回基线。");
    await db.pool.query(`UPDATE project_work_doc_settings SET recovery_json=jsonb_set(recovery_json,'{checks}','119') WHERE space_id=$1`, [space]);
    await elapse(24);
    await drain();
    expect(await recovery()).toEqual({ state: "stopped", reason: "unavailable", next_at: null });
  });

  it("does not go on by itself while each batch gets nowhere", async () => {
    await plant(90);
    reply = () => organiserAnswer({ operations: [] });
    expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    await drain();
    expect(sent).toHaveLength(1);
    expect(await recovery()).toMatchObject({ state: "scheduled", reason: "incomplete" });
  });

  it("changed while an organisation runs, it is used right after it for what that one gives back", async () => {
    reply = async () => { await settings({ consolidation_provider_id: provider, consolidation_model: "other-model" }); reply = answerAll; return null; };
    await decide("决定采用 BM25 作为召回基线。");
    await drain();
    await drain();
    expect(sent.map(call => call.model)).toEqual(["test-model", "other-model"]);
    expect((await entries())[0]).toMatchObject({ status: "applied" });
  });
});

describe("a missing required document", () => {
  it("comes back from the trash with a person's words, versions and place, and the navigation names it again", async () => {
    await ok("POST", "/structure");
    const knowledge = new PgKnowledgeRepository(db.pool), me = { spaceId: space, userId: owner };
    const background = (await docBySlot("01"))!, top = (await docBySlot("00"))!;
    const before = await noteText(background);
    const note = (await rows(`SELECT content_json, version FROM notes WHERE object_id=$1`, [background]))[0];
    note.content_json.content.push({ type: "paragraph", content: [{ type: "text", text: "人写的背景：来自客户访谈。" }] });
    await db.pool.query(`UPDATE notes SET content_json=$2::jsonb WHERE object_id=$1`, [background, JSON.stringify(note.content_json)]);
    for (const id of [background, top]) await knowledge.updateNote(me, id, { status: "deleted" });
    expect((await state()).missing_required).toEqual(["00", "01"]);
    await decide("决定采用 BM25 作为召回基线。");
    await drain();
    expect((await state()).missing_required).toEqual([]);
    expect(await docBySlot("01")).toBe(background);
    expect(await docBySlot("00")).toBe(top);
    expect(await noteText(background)).toContain(before.slice(0, 40));
    expect(await noteText(background)).toContain("人写的背景：来自客户访谈。");
    expect((await rows(`SELECT count(*)::int AS n FROM project_work_doc_documents WHERE space_id=$1 AND slot_code IN ('00','01')`, [space]))[0].n).toBe(2);
    const [shelf] = await rows(`SELECT count(*)::int AS n FROM note_collection_items WHERE note_id=$1`, [background]);
    expect(shelf.n).toBe(1);
  });

  it("is made anew only when it is gone for good, and named in 00", async () => {
    await ok("POST", "/structure");
    const background = (await docBySlot("01"))!;
    await db.pool.query(`DELETE FROM project_work_doc_documents WHERE note_id=$1`, [background]);
    await db.pool.query(`UPDATE space_objects SET deleted_at=now() WHERE id=$1`, [background]);
    await db.pool.query(`UPDATE notes SET status='deleted' WHERE object_id=$1`, [background]);
    expect(await ok("POST", "/structure")).toMatchObject({ created: 1, restored: 0 });
    const again = (await docBySlot("01"))!;
    expect(again).not.toBe(background);
    const top = JSON.stringify((await rows(`SELECT content_json FROM notes WHERE object_id=$1`, [await docBySlot("00")]))[0].content_json);
    expect(top).toContain(again);
    expect(await ok("POST", "/structure")).toMatchObject({ created: 0, restored: 0 });
  });
});

describe("a backfill of a whole range", () => {
  const range = { from: "2026-03-01T00:00:00Z", to: "2026-04-01T00:00:00Z" };
  const say = (session: string, items: Array<{ content: string; at: string; role?: string }>) =>
    seedConversationMessages(db.pool, { space, session, messages: items.map(item => ({ id: randomUUID(), role: item.role ?? "user", userId: item.role === "assistant" ? null : owner, content: item.content, createdAt: item.at })) });
  /** Everything sent of history, in order. */
  const pieces = () => sent.flatMap(call => (call.batch.messages ?? []) as Array<{ message_id: string; content: string; chars?: string; conversation: string }>);
  const textOf = (id: string) => pieces().filter(piece => piece.message_id === id).map(piece => piece.content).join("");

  it("reads every message once in order, over several conversations, one moment and any length, then organises it", async () => {
    const [a, b] = [await roomConversation(), await roomConversation()];
    // 100 messages in each at the very same millisecond, some apart only by microseconds, and two far longer than a batch.
    const long = `长文开头。${Array.from({ length: 4000 }, (_, n) => `第${n}句说明一件事😀。`).join("")}`;
    const crowd = (name: string) => Array.from({ length: 100 }, (_, n) => ({ content: `${name}${n} 同一时刻的讨论。`, at: `2026-03-05T08:00:00.123${String(n % 5).padStart(3, "0")}Z` }));
    const inA = await say(a, [...crowd("甲"), { content: long, at: "2026-03-05T09:00:00Z" }, { content: "  \n ", at: "2026-03-05T09:30:00Z" }]);
    const inB = await say(b, [...crowd("乙"), { content: "段".repeat(3100), at: "2026-03-05T09:00:00Z" }, { content: "最后一条。", at: "2026-03-31T23:59:59.999999Z" }]);
    await say(a, [{ content: "范围之外。", at: "2026-04-01T00:00:00Z" }]);
    const expected = [...inA.filter((_, n) => n !== 101), ...inB];
    const queued = await ok("POST", "/backfill", range);
    expect(queued).toMatchObject({ outcome: "queued", message_count: expected.length, truncated_at: null });
    expect(await backfill()).toMatchObject({ id: queued.backfill_id, status: "active", messages_total: expected.length, messages_done: 0, can_cancel: true, can_resume: false, current_job_id: queued.job_id });
    await drain();
    expect(await backfill()).toMatchObject({ status: "completed", messages_total: expected.length, messages_done: expected.length, batches_left: 0, reached_at: "2026-03-31T23:59:59.999Z", can_cancel: false, can_resume: false });

    const batches = sent.filter(call => call.batch.messages);
    expect((await backfill()).batches_done).toBe(batches.length);
    for (const { batch } of batches) {
      expect(batch.messages.length).toBeLessThanOrEqual(80);
      expect(batch.messages.reduce((sum: number, piece: { content: string }) => sum + piece.content.length, 0)).toBeLessThanOrEqual(30_000);
      expect(batch.messages.every((piece: { content: string }) => piece.content.length <= 1500)).toBe(true);
    }
    // Nothing missed, nothing twice: each message's pieces are exactly its text, and messages come in one order.
    const contents = new Map((await rows(`SELECT id, content FROM messages WHERE id=ANY($1)`, [expected])).map(row => [row.id, row.content]));
    for (const id of expected) expect(textOf(id) === contents.get(id), id).toBe(true);
    const order = [...new Set(pieces().map(piece => piece.message_id))];
    expect(order).toEqual((await rows(`SELECT id FROM messages WHERE id=ANY($1) ORDER BY created_at, id`, [expected])).map(row => row.id));
    expect(pieces().every(piece => !/[\uD800-\uDBFF]$/.test(piece.content))).toBe(true);

    // One authorisation: the first Run is the person's own, every later batch and the organisation its children.
    const all = await jobs(), root = all[0].run_id;
    expect(all[0]).toMatchObject({ run_id: queued.run_id, parent_run_id: null, trigger_origin: "manual" });
    expect(all.slice(1).every(job => job.parent_run_id === root && job.instructed_by_user_id === owner)).toBe(true);
    expect(all.map(job => job.kind).lastIndexOf("backfill")).toBeLessThan(all.map(job => job.kind).indexOf("consolidate"));
    expect((await entries()).every(entry => entry.status === "applied")).toBe(true);
    expect((await backfill()).entries_found).toBe((await entries()).length);
  });

  it("ends a piece at a line or a sentence, and never inside a character", () => {
    const cut = (text: string) => text.slice(0, pieceEnd(text, 0));
    expect(cut("短")).toBe("短");
    expect(cut(`${"a".repeat(1300)}\n${"b".repeat(900)}`)).toBe(`${"a".repeat(1300)}\n`);
    expect(cut(`${"甲".repeat(1400)}。${"乙".repeat(900)}`)).toBe(`${"甲".repeat(1400)}。`);
    expect(cut(`${"a".repeat(1499)}😀${"b".repeat(900)}`)).toBe("a".repeat(1499));
  });

  /** Three batches of 80, in one conversation. */
  const three = async () => { const session = await roomConversation(); return say(session, Array.from({ length: 240 }, (_, n) => ({ content: `记录${n} 说了一件事。`, at: `2026-03-02T00:00:${String(n % 60).padStart(2, "0")}Z` }))); };
  /** Stops the world after `n` more jobs of history were sent. */
  const afterBatch = (n: number, then: () => Promise<unknown>) => { let seen = 0; reply = async batch => { if (batch.messages && ++seen === n) await then(); return answerAll(batch); }; };
  const readOnce = (ids: string[]) => { expect(pieces().map(piece => piece.message_id).sort()).toEqual([...ids].sort()); };

  it("stops where it is when its person cancels, keeps what it found, and resumes right behind it", async () => {
    const ids = await three();
    const queued = await ok("POST", "/backfill", range);
    afterBatch(2, async () => { expect(await ok("POST", `/backfills/${queued.backfill_id}/cancel`)).toMatchObject({ status: "cancelled" }); });
    await drain();
    expect(await backfill()).toMatchObject({ status: "cancelled", reason: "run_cancelled", messages_done: 80, can_resume: true, current_job_id: null });
    expect((await entries()).length).toBe(40);
    await elapse(48);
    await drain();
    expect(sent).toHaveLength(2);
    // Cancelling again changes nothing.
    expect(await ok("POST", `/backfills/${queued.backfill_id}/cancel`)).toMatchObject({ status: "cancelled" });
    sent = sent.slice(0, 1); // the batch cancelled while it was sent wrote nothing, and is read again
    reply = answerAll;
    expect(await ok("POST", `/backfills/${queued.backfill_id}/resume`)).toMatchObject({ status: "active", reason: null });
    await drain();
    expect(await backfill()).toMatchObject({ status: "completed", messages_done: 240 });
    readOnce(ids);
    // Resuming is a new request: its Runs hang from a new one of the person's own.
    expect((await jobs()).filter(job => job.kind === "backfill" && job.parent_run_id === null)).toHaveLength(2);
    expect((await command("POST", `/backfills/${queued.backfill_id}/resume`)).statusCode).toBe(409);
  });

  it("tries a failed batch again later without moving on, and stops after a few failures", async () => {
    const ids = await three();
    await ok("POST", "/backfill", range);
    let calls = 0;
    reply = batch => batch.messages && ++calls === 2 ? null : answerAll(batch);
    await drain();
    expect(await backfill()).toMatchObject({ status: "waiting", reason: "batch_failed", messages_done: 80 });
    await elapse(1);
    await drain();
    expect(await backfill()).toMatchObject({ status: "completed", messages_done: 240, error_code: null });
    sent.splice(1, 1);
    readOnce(ids);

    const more = await say(await roomConversation(), [{ content: "另一段历史。", at: "2026-02-02T00:00:00Z" }]);
    sent = []; reply = fail;
    await ok("POST", "/backfill", { from: "2026-02-01T00:00:00Z", to: "2026-03-01T00:00:00Z" });
    for (let i = 0; i < 6; i += 1) { await drain(); await elapse(12); }
    expect(await backfill()).toMatchObject({ status: "stopped", reason: "batch_failed", messages_done: 0, can_resume: true });
    expect(sent).toHaveLength(4);
    expect(textOf(more[0]!)).toContain("另一段历史。");
  });

  it("goes on after a restart that lost every nudge", async () => {
    const ids = await three();
    await ok("POST", "/backfill", range);
    const [first] = await jobs();
    await performQueuedProviderTaskJob(db.pool, config, first.run_id);
    await db.pool.query(`DELETE FROM jobs WHERE job_type='project_work_docs_reconcile' AND scheduled_at <= now() + interval '1 minute'`);
    await drain();
    expect(sent).toHaveLength(1);
    expect(await backfill()).toMatchObject({ status: "active", messages_done: 80 });
    await elapse(1);
    await drain();
    expect(await backfill()).toMatchObject({ status: "completed", messages_done: 240 });
    readOnce(ids);
  });

  it("waits while organisation is off and goes on when it is on again", async () => {
    const ids = await three();
    await ok("POST", "/backfill", range);
    afterBatch(2, () => settings({ enabled: false }));
    await drain();
    expect(await backfill()).toMatchObject({ status: "waiting", reason: "disabled", messages_done: 80, next_attempt_at: null, can_resume: false });
    await elapse(48);
    await drain();
    expect(sent).toHaveLength(2);
    reply = answerAll;
    sent.splice(1, 1);
    await settings({ enabled: true });
    await drain();
    expect(await backfill()).toMatchObject({ status: "completed" });
    readOnce(ids);
  });

  it.each([
    ["another model is chosen", () => settings({ consolidation_provider_id: provider, consolidation_model: "other-model" }), "other-model"],
    ["another key is used", () => resolveProviderCommandStore(config).addPoolCredential(space, owner, provider, { api_key: "a-second-key" }), null],
  ])("never changes account or model by itself: it stops when %s, and its person may go on there", async (_what, change, model) => {
    await three();
    const queued = await ok("POST", "/backfill", range);
    // The change comes with the first batch's answer, so that batch still counts.
    afterBatch(1, async () => { await change(); });
    await drain();
    expect(await backfill()).toMatchObject({ status: "stopped", reason: "execution_changed", messages_done: 80, can_resume: true });
    expect(sent.filter(call => call.batch.messages)).toHaveLength(1);
    // Where a person chose the other model, what the first batch found is organised there as their request, never as the backfill's.
    const root = (await jobs())[0].run_id;
    expect((await jobs()).filter(job => job.kind === "consolidate" && job.parent_run_id === root)).toEqual([]);
    expect(sent.filter(call => call.batch.entries).map(call => call.model)).toEqual(model ? [model] : []);
    reply = answerAll;
    expect(await ok("POST", `/backfills/${queued.backfill_id}/resume`)).toMatchObject({ status: "active" });
    await drain();
    expect(await backfill()).toMatchObject({ status: "completed", messages_done: 240 });
  });

  it("asks before every batch who may read what: a conversation narrowed or restricted meanwhile is sent no further", async () => {
    const open = await roomConversation(), closing = await roomConversation();
    const at = (n: number) => `2026-03-02T00:${String(n % 60).padStart(2, "0")}:00Z`;
    await say(open, Array.from({ length: 60 }, (_, n) => ({ content: `公开${n}。`, at: at(n) })));
    await say(closing, Array.from({ length: 60 }, (_, n) => ({ content: `收回${n}。`, at: at(n) })));
    await ok("POST", "/backfill", range);
    // It becomes its owner's own chat once the first batch is stored.
    await performQueuedProviderTaskJob(db.pool, config, (await jobs())[0].run_id);
    const before = pieces().length;
    await memberOf("viewer");
    await db.pool.query(`UPDATE sessions SET room_id=NULL, user_id=$2 WHERE id=$1`, [closing, owner]);
    await drain();
    expect(pieces().slice(before).some(piece => piece.content.startsWith("收回"))).toBe(false);
    expect(pieces().filter(piece => piece.content.startsWith("公开"))).toHaveLength(60);
    expect(await backfill()).toMatchObject({ status: "completed" });
  });

  it("stops when its person no longer writes the Project, and is only ever theirs to see or steer", async () => {
    await three();
    const peer = await memberOf();
    as(peer);
    const queued = await ok("POST", "/backfill", range);
    as(owner);
    expect((await state()).backfills).toEqual([]);
    expect((await command("POST", `/backfills/${queued.backfill_id}/cancel`)).statusCode).toBe(404);
    expect((await command("POST", `/backfills/${queued.backfill_id}/resume`)).statusCode).toBe(404);
    await performQueuedProviderTaskJob(db.pool, config, queued.run_id);
    await db.pool.query(`UPDATE project_members SET role='viewer' WHERE user_id=$1`, [peer]);
    await drain();
    expect(sent.filter(call => call.batch.messages)).toHaveLength(1);
    as(peer);
    expect(await backfill()).toMatchObject({ status: "stopped", reason: "not_writer", messages_done: 80 });
  });

  it("lets a person's own request go between two batches, and allows one unfinished backfill each", async () => {
    await three();
    const queued = await ok("POST", "/backfill", range);
    expect(await ok("POST", "/backfill", range)).toMatchObject({ outcome: "already_active", backfill_id: queued.backfill_id, job_id: null });
    expect(await decide("决定采用 BM25 作为召回基线。")).toMatchObject({ organisation: "deferred" });
    await drain();
    expect((await jobs()).map(job => job.kind).slice(0, 4)).toEqual(["backfill", "consolidate", "backfill", "backfill"]);
    expect(await backfill()).toMatchObject({ status: "completed" });
  });

  it("reads a message again from its start when it changed after a part of it was read", async () => {
    const session = await roomConversation();
    const [id] = await say(session, [{ content: "原".repeat(40_000), at: "2026-03-02T00:00:00Z" }]);
    await ok("POST", "/backfill", range);
    await performQueuedProviderTaskJob(db.pool, config, (await jobs())[0].run_id);
    expect(await backfill()).toMatchObject({ messages_done: 0, batches_done: 1 });
    await db.pool.query(`UPDATE messages SET content=$2 WHERE id=$1`, [id, "新".repeat(2000)]);
    sent = [];
    await drain();
    expect(textOf(id!)).toBe("新".repeat(2000));
    expect(await backfill()).toMatchObject({ status: "completed", messages_done: 1 });
  });

  it("reaches no further than the moment it is asked for", async () => {
    const session = await roomConversation();
    await say(session, [{ content: "刚才说的。", at: new Date(Date.now() - 60_000).toISOString() }, { content: "以后才说的。", at: new Date(Date.now() + 3_600_000).toISOString() }]);
    const queued = await ok("POST", "/backfill", { from: new Date(Date.now() - 3_600_000).toISOString(), to: new Date(Date.now() + 86_400_000).toISOString() });
    expect(queued.message_count).toBe(1);
    expect(Date.parse((await backfill()).range_to)).toBeLessThanOrEqual(Date.now());
    await ok("POST", `/backfills/${queued.backfill_id}/cancel`);
    expect(await ok("POST", "/backfill", { from: new Date(Date.now() + 3_600_000).toISOString(), to: new Date(Date.now() + 7_200_000).toISOString() })).toMatchObject({ outcome: "nothing_found", backfill_id: null });
  });
});

describe("old records beside current ones", () => {
  const record = (summary: string, at: string, sourceKind: "conversation" | "backfill" = "conversation", message: string | null = null) => withQueryableTransaction(db.pool, tx => insertEntries(tx, space, project, [{
    kind: "decision", summary, topic: "召回", sourceKind, sourceMessageId: message, sourceOccurredAt: at, audience: "project", ownerUserId: owner }]));

  it("judges a repetition by when it was said, so history hides no current decision and is not recorded twice", async () => {
    await record("决定改用稠密检索。", "2026-06-01T00:00:00Z");
    // Older and different: recorded, as history.
    expect((await record("决定采用 BM25。", "2026-01-01T00:00:00Z", "backfill", "m1")).inserted).toHaveLength(1);
    // The current decision said again is still the current one, although the older entry was stored after it.
    expect(await record("决定改用稠密检索。", "2026-06-02T00:00:00Z")).toMatchObject({ inserted: [], duplicates: 1 });
    // The message the live record was made from, and a range read again, add nothing.
    expect(await record("决定改用稠密检索。", "2026-05-31T23:59:00Z", "backfill", "m2")).toMatchObject({ duplicates: 1 });
    expect(await record("决定采用 BM25。", "2026-01-01T00:00:00Z", "backfill", "m1")).toMatchObject({ duplicates: 1 });
    // Changed back afterwards, it is a new decision.
    expect((await record("决定采用 BM25。", "2026-07-01T00:00:00Z")).inserted).toHaveLength(1);
  });
});
