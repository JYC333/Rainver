import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { READER_QUESTION_LIMITS, type FileReceipt, type FileTarget, type PdfAnchor } from "@rainver/protocol";
import { __resetContentPolicyGuardsForTests } from "../src/modules/access/contentPolicyGuards.js";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { contentAccessModule } from "../src/modules/contentAccess/index.js";
import { __resetVersionDependentsForTests } from "../src/modules/files/purge.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { jobsModule } from "../src/modules/jobs/index.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import type { JobWorker } from "../src/modules/jobs/worker.js";
import { knowledgeModule } from "../src/modules/knowledge/index.js";
import { readerModule } from "../src/modules/reader/routeModule.js";
import { QUESTION_FORGET_JOB } from "../src/modules/reader/questionContract.js";
import { reopenQuestionForgetting } from "../src/modules/reader/questionRun.js";
import { updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import { sessionsModule } from "../src/modules/sessions/index.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { bufferedChatText } from "../src/modules/streaming/conversationDeltaBus.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { createFileWorld, type FileWorld } from "./support/fileWorld.js";
import { linesPdf } from "./support/pagePdf.js";
import { annotating, areaAnchor, joinProject, pageAnchor, textAnchor } from "./support/pdfAnnotations.js";
import { ASSISTANT_MODELS as MODELS, seedReaderAssistant } from "./support/readerAssistant.js";
import { seedSourceConnection, setSourceConnectionPolicy } from "./support/sourceConnectionSeed.js";
import type { SyntheticAcpHost } from "./support/syntheticAcpHost.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * Questions about a PDF through the production chain: the panel's routes, the `agent_run` handler with its Gateway and
 * adapter, and the reconciling job. Only the Host and the runtime behind it are a stand-in, which calls no model and
 * records exactly what it was sent.
 */
const database = useTestDatabase(import.meta.filename, { max: 10 });
let world: FileWorld, person: string, home: string, assistant: string, profile: string, hostId: string, host: SyntheticAcpHost, worker: JobWorker;
const { call, detail } = annotating(() => world);
const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const answer = ({ status, code }: { status: number; code: string | undefined }) => [status, code];

const PERSONA = "PERSONA-of-the-standing-assistant";
const PAGES = [["The dominant models are based on", "recurrent networks and attention"], ["Attention is all you need"], []];
const TEXT = PAGES.map((lines) => lines.join("\n"));
const found = (words: string, page = 0) => textAnchor(words, { page, on: TEXT[page]! });
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

const inProject = (): FileTarget => ({ kind: "reading", project_id: world.project, visibility: "space_shared" });
/** A real PDF of the Project, or of the person's own Reading. */
async function document(target: FileTarget = inProject(), pages: string[][] = PAGES, space = target.project_id ? world.space : home): Promise<FileReceipt> {
  world.as(person, space);
  return world.add(linesPdf([...pages, [randomUUID()]]), { target });
}
const selected = (file: FileReceipt, more: object = {}) => ({ version_id: file.version_id, kind: "explain", anchor: found("The dominant"), language: "en", ...more });
const preview = (body: object) => call("POST", "/questions/preview", body);
const ask = (body: object, key?: string) => call("POST", "/questions", body, key);
const read = (id: string) => call("GET", `/questions/${id}`);
const forget = (id: string) => call("POST", `/questions/${id}/forget`, {});
const save = (id: string, body: object, key?: string) => call("POST", `/questions/${id}/save`, body, key);
const drain = async () => { for (let i = 0; i < 20; i += 1) if ((await worker.processOne()).status === "idle") return; throw new Error("Jobs did not settle"); };
/** Asks, lets the stand-in answer, and returns the question with what the Host was sent. */
async function asked(body: object, text = "It says so [[p:1]].") {
  host.answer = () => ({ text });
  const made = await ask(body);
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  await drain();
  const id = made.body.data.question_id as string, prompts = host.promptsFor(id);
  return { id, prompts, sent: prompts.flatMap(({ prompt }) => prompt).map((block) => String(block.text ?? "")).join("\n") };
}
const material = (sent: string) => JSON.parse(/<material>([\s\S]*?)<\/material>/.exec(sent)![1]!);
const egress = (space: string, on: boolean) => updateSpaceRetrievalSettings(database.pool, space, { external_egress_enabled: on });
const runtimeTakesImages = (image: boolean | null) => rows(
  "UPDATE hosts SET capabilities_json = jsonb_set(capabilities_json, '{installations,opencode,0,options,prompt_capabilities}', $2::jsonb) WHERE id = $1", [hostId, JSON.stringify(image === null ? {} : { image })]);
/** Hands the picture in as the browser does, in the person's Personal Space. */
async function picture(bytes = PNG, type = "image/png"): Promise<string> {
  world.as(person, home);
  const line = `--x\r\ncontent-disposition: form-data; name="file"; filename="area.png"\r\ncontent-type: ${type}\r\n\r\n`;
  const response = await world.app.inject({ method: "POST", url: "/api/v1/conversation-inputs/media", headers: { "content-type": "multipart/form-data; boundary=x" },
    payload: Buffer.concat([Buffer.from(line), bytes, Buffer.from("\r\n--x--\r\n")]) });
  world.as(person);
  expect(response.statusCode, response.body).toBe(201);
  return response.json().media_id;
}

beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterAll(() => { fileUseSites.__resetForTests(); __resetContentPolicyGuardsForTests(); __resetVersionDependentsForTests(); });
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database, { modules: [contentAccessModule, knowledgeModule, readerModule, sessionsModule, runsModule, jobsModule] });
  [person, home] = [randomUUID(), randomUUID()];
  await seedSpaceMember(database.pool, { space: world.space, user: person });
  await joinProject(world, person);
  await rows("UPDATE project_members SET role = 'member' WHERE project_id = $1 AND user_id = $2", [world.project, person]);
  await rows("INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at) VALUES ($1, 'Home', 'personal', $2, now(), now())", [home, person]);
  await rows("INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, 'owner', 'active', now(), now())", [randomUUID(), home, person]);
  ({ assistant, profile, hostId, host, worker } = await seedReaderAssistant(database.pool, world.config, { person, home, persona: PERSONA, spaces: [{ id: world.space, owner: world.owner }] }));
});
afterEach(async () => { host?.disconnect(); if (database.available) await world.close(); });

describe("a question about a passage", () => {
  it("sends what the preview shows to the Assistant's model, as one closed Run, and nothing else", async () => {
    const file = await document(), body = selected(file, { kind: "ask", question: "Which models?", anchor: found("recurrent networks") });
    const shown = await preview(body);
    expect(shown.status, JSON.stringify(shown.body)).toBe(200);
    expect(shown.body).toMatchObject({
      pages: [{ page_index: 0, label: "1" }], passage: "recurrent networks", before: "The dominant models are based on", after: "and attention", image: "none", answer_space_id: home,
      responder: { runtime_profile_id: profile, model: MODELS[0], model_name: "FAST/ONE", takes_images: true }, responders: [{ runtime_profile_id: profile, models: [{ id: MODELS[0] }, { id: MODELS[1] }] }],
    });
    expect(await rows("SELECT id FROM runs")).toEqual([]);
    const { id, prompts, sent } = await asked(body, "Recurrent ones [[p:1]], not those of [[p:2]].");
    expect(prompts).toHaveLength(1);
    expect(material(sent)).toMatchObject({ pages: [{ page: 1, printed_as: "1" }], passage: shown.body.passage, text_before: shown.body.before, text_after: shown.body.after });
    expect(sent).toContain('The reader\'s question: "Which models?"');
    for (const other of [PERSONA, "Attention is all you need", "work_surface"]) expect(sent).not.toContain(other);
    const frame = host.launchFrames.get(id)!;
    expect(frame).toMatchObject({ isolation: { sandbox_mode: "read_only" }, ordinary_tools: { accounts: [] } });
    expect(JSON.stringify(frame)).not.toContain("run_tool_token");
    expect((await rows("SELECT space_id, agent_id, session_id, project_id, visibility, trigger_origin, status FROM runs WHERE id = $1", [id]))[0])
      .toEqual({ space_id: home, agent_id: assistant, session_id: null, project_id: null, visibility: "private", trigger_origin: "manual", status: "succeeded" });
    // Only the page that was sent is a citation.
    expect((await read(id)).body).toMatchObject({ status: "answered", text: "Recurrent ones [[p:1]], not those of [[p:2]].", citations: [{ version_id: file.version_id, page_index: 0, open_path: expect.stringContaining("page=1") }] });
    // What left a shared Space for a model in the Personal one is in its ledger.
    expect(await rows("SELECT source_space_id, target_run_id FROM content_egress_records")).toEqual([{ source_space_id: world.space, target_run_id: id }]);
    expect(await rows("SELECT space_id, action_id, resource_type, resource_ids_json FROM agent_data_read_logs WHERE run_id = $1", [id]))
      .toEqual([{ space_id: world.space, action_id: "reader.question.ask", resource_type: "file", resource_ids_json: [file.file_id] }]);
  });

  it("does not meet the same question asked at the same time, and takes no character that cannot be stored", async () => {
    const file = await document(), body = selected(file, { kind: "ask", question: "Which?" });
    expect((await Promise.all([ask(body), ask(body), ask(body)])).map(answer)).toEqual([[200, undefined], [200, undefined], [200, undefined]]);
    for (const earlier of [{ question: "a\u0000b", answer: "c" }, { question: "a", answer: "c\ud800d" }]) for (const send of [preview, ask]) {
      expect((await send({ ...body, history: [earlier] })).status).toBe(422);
    }
  });

  it("is answered by the model that is chosen in the panel, without changing the Assistant", async () => {
    const file = await document(), responder = { runtime_profile_id: profile, model: MODELS[1] };
    const { id } = await asked(selected(file, { responder }));
    expect(host.configRequests.filter((request) => request.runId === id)).toMatchObject([{ id: "model", value: MODELS[1] }]);
    expect((await rows("SELECT metadata_json #>> '{personal_reply_model,model}' AS model FROM sessions"))[0].model).toBe(MODELS[0]);
    const gone = selected(file, { responder: { ...responder, model: "gone/three" } });
    expect((await preview(gone)).body).toMatchObject({ responder: null, responders: [{ runtime_profile_id: profile }] });
    expect(answer(await ask(gone))).toEqual([409, "reader_no_responder"]);
  });

  it("is refused where the words are not, for a bookmark, without a question and above the limits, and then nothing is sent", async () => {
    const file = await document(), long = "x".repeat(READER_QUESTION_LIMITS.history_characters);
    for (const [body, code] of [
      [selected(file, { anchor: textAnchor("Invented") }), "reader_quote_unproven"], [selected(file, { anchor: pageAnchor() }), "reader_question_invalid"], [selected(file, { kind: "ask" }), "reader_question_invalid"],
      [selected(file, { anchor: areaAnchor(), kind: "translate" }), "reader_question_invalid"], [selected(file, { history: [{ question: "?", answer: long }] }), "reader_question_invalid"],
    ] as const) for (const send of [preview, ask]) expect(answer(await send(body)), JSON.stringify(body)).toEqual([422, code]);
    expect(await rows("SELECT id FROM runs")).toEqual([]);
  });

  it("is one Run for one request", async () => {
    const file = await document(), key = randomUUID(), body = selected(file);
    const first = await ask(body, key), again = await ask(body, key);
    expect([first.status, again.status, again.body.data]).toEqual([200, 200, first.body.data]);
    expect(await rows("SELECT count(*)::int AS n FROM runs")).toEqual([{ n: 1 }]);
  });
});

describe("a question about an area or the whole document", () => {
  const lines: PdfAnchor = { ...areaAnchor(), parts: [{ ...areaAnchor().parts[0]!, rects: [[50, 700, 400, 760]] }] };

  it("sends the picture that was handed in with the words that lie in the area, and only its words to a model without pictures", async () => {
    const file = await document(), body = { version_id: file.version_id, kind: "explain", anchor: lines, language: "en" };
    const shown = (await preview(body)).body;
    expect(shown).toMatchObject({ image: "sent", before: "", after: "" });
    expect(shown.passage).toMatch(/\w/);
    expect(answer(await ask(body))).toEqual([422, "reader_image_missing"]);
    expect(answer(await ask({ ...body, image_id: randomUUID() }))).toEqual([422, "reader_image_missing"]);
    const image_id = await picture(), { prompts, sent } = await asked({ ...body, image_id });
    expect(prompts[0]!.prompt.filter((block) => block.type === "image")).toEqual([{ type: "image", mimeType: "image/png", data: PNG.toString("base64") }]);
    expect(material(sent).words_in_the_area).toBe(shown.passage);
    for (const says of [false, null]) {
      await runtimeTakesImages(says);
      expect((await preview(body)).body).toMatchObject({ image: "not_taken", responder: { takes_images: false } });
      const without = await asked(body);
      expect(without.prompts[0]!.prompt.some((block) => block.type === "image")).toBe(false);
      expect(without.sent).toContain("without its picture");
    }
    expect(answer(await ask({ ...body, anchor: { ...lines, parts: [{ ...lines.parts[0]!, rects: [[500, 10, 550, 20]] }] } }))).toEqual([422, "reader_no_text"]);
  });

  it("reads the pages in order for the document, and says when there is no text or too much of it", async () => {
    const file = await document(), whole = (of: FileReceipt) => ({ version_id: of.version_id, kind: "summarise", anchor: null, language: "zh" });
    const shown = (await preview(whole(file))).body, { sent } = await asked(whole(file));
    expect(shown).toMatchObject({ passage: null, characters: material(sent).text.reduce((sum: number, page: { text: string }) => sum + page.text.length, 0) });
    // The empty page has nothing to say.
    expect(material(sent).text.map((page: { page: number }) => page.page)).toEqual([1, 2, 4]);
    expect(sent).toContain("Simplified Chinese");
    world.as(person);
    const scan = await world.add(linesPdf([[], []]), { target: inProject() });
    expect(answer(await ask(whole(scan)))).toEqual([422, "reader_no_text"]);
    const long = await world.add(linesPdf(Array.from({ length: READER_QUESTION_LIMITS.pages + 1 }, () => ["x"])), { target: inProject() });
    expect(answer(await ask(whole(long)))).toEqual([422, "reader_document_too_long"]);
    const broken = await world.add(Buffer.from("%PDF-1.4\nnothing\n%%EOF\n"), { name: "broken.pdf", target: inProject() });
    expect(answer(await ask(whole(broken)))).toEqual([422, "reader_document_unreadable"]);
  });
});

describe("what may not leave", () => {
  it("stops every kind of question while the Space or the Personal Space keeps its content from models", async () => {
    const file = await document(), of = { version_id: file.version_id, language: "en" };
    for (const space of [world.space, home]) {
      await egress(space, false);
      for (const body of [...["explain", "translate", "summarise"].map((kind) => ({ ...of, kind, anchor: found("The dominant") })), { ...of, kind: "ask", question: "?", anchor: areaAnchor() }, { ...of, kind: "summarise", anchor: null }]) {
        for (const send of [preview, ask]) expect(answer(await send(body))).toEqual([409, "reader_model_withheld"]);
      }
      await egress(space, true);
    }
    expect(await rows("SELECT id FROM runs")).toEqual([]);
  });

  it.each([
    ["the setting was turned off", async () => { await egress(world.space, false); }, "reader_model_withheld"],
    ["the person left the Project", async (file: FileReceipt) => { await rows("UPDATE source_items SET visibility = 'private', owner_user_id = $2 WHERE id = $1", [file.use.id, world.owner]); }, "reader_question_refused"],
    ["the request was changed", async () => { await rows("UPDATE runs SET prompt = prompt || ' more'"); }, "reader_question_refused"],
    ["the runtime was changed", async () => { await rows("UPDATE agent_runtime_profiles SET runtime_config_json = '{\"changed\":true}'::jsonb WHERE id = $1", [profile]); }, "reader_no_responder"],
  ])("sends nothing when, after it was queued, %s", async (_what, change, code) => {
    const file = await document(), made = await ask(selected(file));
    await change(file);
    await drain();
    expect(host.prompts).toEqual([]);
    expect((await rows("SELECT status, error_json->>'error_code' AS code FROM runs WHERE id = $1", [made.body.data.question_id]))[0]).toEqual({ status: "failed", code });
  });

  it("asks the consent of the source that alone brought the document", async () => {
    const file = await document(), of = { spaceId: world.space, ownerUserId: person };
    const connection = await seedSourceConnection(database.pool, { ...of, egress: "internal_only" });
    await rows("UPDATE source_items SET connection_id = $2 WHERE id = $1", [file.use.id, connection]);
    for (const send of [preview, ask]) expect(answer(await send(selected(file)))).toEqual([409, "reader_source_withheld"]);
    await setSourceConnectionPolicy(database.pool, connection, { ...of, egress: "external_provider_allowed" });
    expect((await preview(selected(file))).status).toBe(200);
  });

  it("is nobody else's to read, save or forget", async () => {
    const file = await document(), { id } = await asked(selected(file));
    world.as(world.owner);
    expect([(await read(id)).status, (await forget(id)).status, (await save(id, { as: "note", question: "?", text: "x" })).status]).toEqual([404, 404, 404]);
    world.as(person, home);
    expect((await read(id)).status).toBe(404);
  });
});

describe("an answer", () => {
  it("is forgotten in every table and file, and the Run stays as a record", async () => {
    const file = await document(), secrets = ["QUESTION-of-mine-7f3a", "ANSWER-of-the-model-9c1b", "The dominant models"], image_id = await picture();
    const lines = { ...areaAnchor(), parts: [{ ...areaAnchor().parts[0]!, rects: [[50, 700, 400, 760]] }] } as PdfAnchor;
    const { id } = await asked({ version_id: file.version_id, kind: "ask", question: secrets[0], anchor: lines, language: "en", image_id }, `${secrets[1]} [[p:1]]`);
    const passage = await asked(selected(file, { anchor: found("recurrent"), kind: "ask", question: secrets[0] }), secrets[1]);
    // What a runtime says when it fails can repeat what it was sent.
    host.answer = () => ({ error: `Too long: ${secrets[0]}` });
    const failed = (await ask(selected(file, { kind: "ask", question: secrets[0] }))).body.data.question_id;
    await drain();
    const holding = async () => {
      const { rows: tables } = await database.pool.query<{ name: string }>("SELECT quote_ident(table_name) AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'");
      const named: string[] = [];
      for (const { name } of tables) for (const secret of secrets) {
        if ((await rows(`SELECT 1 FROM ${name} t WHERE strpos(t::text, $1) > 0 LIMIT 1`, [secret])).length) named.push(`${name}: ${secret}`);
      }
      return named;
    };
    expect(await holding()).toContain(`runs: ${secrets[0]}`);
    // Its live text is only in memory, for whoever follows the answer.
    expect(bufferedChatText(id)).toBe(`${secrets[1]} [[p:1]]`);
    for (const question of [id, passage.id, failed]) expect((await forget(question)).status).toBe(200);
    expect(await holding()).toEqual([]);
    expect(bufferedChatText(id)).toBeNull();
    expect(await rows("SELECT id FROM conversation_input_media WHERE id = $1", [image_id])).toEqual([]);
    expect((await read(id)).body).toEqual({ question_id: id, status: "forgotten", text: null, citations: [], error_code: null });
    expect((await rows("SELECT status, prompt FROM runs WHERE id = $1", [id]))[0]).toEqual({ status: "succeeded", prompt: null });
    // Again is the same, and it cannot be sent again.
    expect((await forget(id)).status).toBe(200);
  });

  it("is forgotten by itself an hour later, but not while it is being answered", async () => {
    const file = await document(), made = await ask(selected(file)), id = made.body.data.question_id;
    expect(answer(await forget(id))).toEqual([409, "reader_question_working"]);
    const [job] = await rows("SELECT scheduled_at - created_at AS after FROM jobs WHERE job_type = $1", [QUESTION_FORGET_JOB]);
    expect((job.after.hours ?? 0) * 60 + (job.after.minutes ?? 0)).toBeGreaterThanOrEqual(59);
    await rows("UPDATE jobs SET scheduled_at = now() - interval '1 minute' WHERE job_type = $1", [QUESTION_FORGET_JOB]);
    await rows("UPDATE jobs SET scheduled_at = now() + interval '1 day' WHERE job_type = 'agent_run'");
    await drain();
    expect((await rows("SELECT prompt IS NOT NULL AS kept FROM runs WHERE id = $1", [id]))[0].kept).toBe(true);
    // It looks again soon and not an hour later, so the words do not outlive the answer.
    const again = async () => (await rows("SELECT status, extract(epoch FROM scheduled_at - now())::int AS wait FROM jobs WHERE job_type = $1", [QUESTION_FORGET_JOB]))[0];
    expect(await again()).toMatchObject({ status: "pending", wait: expect.toSatisfy((wait: number) => wait <= 60) });
    await rows("UPDATE jobs SET scheduled_at = now() - interval '1 minute' WHERE job_type = 'agent_run'");
    await drain();
    await rows("UPDATE jobs SET scheduled_at = now() - interval '1 minute' WHERE job_type = $1", [QUESTION_FORGET_JOB]);
    await drain();
    expect((await read(id)).body.status).toBe("forgotten");
    // What the end of the Run wrote a moment later goes too.
    expect(await again()).toMatchObject({ status: "pending", wait: expect.toSatisfy((wait: number) => wait <= 60) });
    await rows("UPDATE runs SET ended_at = now() - interval '2 minutes', output_json = '{\"summary\":\"late words\"}' WHERE id = $1", [id]);
    await rows("UPDATE jobs SET scheduled_at = now() - interval '1 minute' WHERE job_type = $1", [QUESTION_FORGET_JOB]);
    await drain();
    expect(await again()).toMatchObject({ status: "completed" });
    expect(await rows("SELECT id FROM runs WHERE output_json::text LIKE '%late words%'")).toEqual([]);
  });

  it("cannot be kept by ending the job that forgets it, by nobody", async () => {
    await asked(selected(await document()));
    const [job] = await rows("SELECT id FROM jobs WHERE job_type = $1", [QUESTION_FORGET_JOB]), queue = new PgJobQueueRepository(database.pool, settleRunBehindJob);
    const cancel = async (space: string) => { world.as(person, space); return (await world.app.inject({ method: "POST", url: `/api/v1/jobs/${job.id}/cancel`, headers: { "idempotency-key": randomUUID() }, payload: {} })).statusCode; };
    expect([await cancel(home), await cancel(world.space)]).toEqual([409, 404]);
    const status = async () => (await rows("SELECT status FROM jobs WHERE id = $1", [job.id]))[0].status;
    expect([await queue.cancelJob(job.id, null), await status()]).toEqual([false, "pending"]);
    await rows("UPDATE jobs SET status = 'running', claimed_by = 'a worker' WHERE id = $1", [job.id]);
    expect([await queue.cancelJob(job.id, "a worker"), await status()]).toEqual([false, "running"]);
  });

  it.each(["failed", "cancelled"])("is forgotten by the next sweep when the job that does it %s for good", async (ended) => {
    const { id } = await asked(selected(await document()));
    await rows("UPDATE runs SET ended_at = now() - interval '1 hour' WHERE id = $1", [id]);
    await rows("UPDATE jobs SET scheduled_at = now() - interval '1 minute' WHERE job_type = $1", [QUESTION_FORGET_JOB]);
    const job = async () => (await rows("SELECT status, attempts FROM jobs WHERE job_type = $1", [QUESTION_FORGET_JOB]))[0];
    if (ended === "cancelled") await rows("UPDATE jobs SET status = 'cancelled', completed_at = now() WHERE job_type = $1", [QUESTION_FORGET_JOB]);
    else {
      await rows("CREATE FUNCTION no_forgetting() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'not now'; END $$");
      await rows("CREATE TRIGGER no_forgetting BEFORE UPDATE ON runs FOR EACH ROW EXECUTE FUNCTION no_forgetting()");
      try { await drain(); } finally { await rows("DROP FUNCTION no_forgetting CASCADE"); }
      expect(await job()).toEqual({ status: "failed", attempts: 3 });
    }
    expect((await read(id)).body.status).toBe("answered");
    expect(await reopenQuestionForgetting(database.pool)).toBe(1);
    await drain();
    expect([(await read(id)).body.status, (await job()).status]).toEqual(["forgotten", "completed"]);
    // One that is done stays done.
    expect(await reopenQuestionForgetting(database.pool)).toBe(0);
  });

  it("becomes an annotation of the person with the answer as a comment that a model wrote, on that place only", async () => {
    const file = await document(), anchor = found("The dominant"), { id } = await asked(selected(file)), key = randomUUID();
    expect(answer(await save(id, { as: "annotation", text: "Mine now", anchor: found("recurrent") }))).toEqual([422, "reader_answer_place"]);
    expect(answer(await save(id, { as: "annotation", text: "Mine now", anchor: { ...anchor, quote: { ...anchor.quote!, exact: "Tho dominant" } } }))).toEqual([422, "reader_answer_place"]);
    expect(answer(await save(id, { as: "annotation", text: "Mine now", anchor: { ...anchor, quote: { ...anchor.quote!, suffix: " of another page" } } }))).toEqual([422, "reader_answer_place"]);
    await forget(id);
    const saved = await save(id, { as: "annotation", text: "Corrected by me", anchor, color: "blue" }, key), annotation = saved.body.data.annotation_id;
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await save(id, { as: "annotation", text: "Corrected by me", anchor, color: "blue" }, key)).body.data).toEqual(saved.body.data);
    expect((await detail(file.version_id, annotation)).body).toMatchObject({ quote_text: "The dominant", origin: "person", is_mine: true, shared: false, color: "blue", comments: { count: 1 } });
    expect(await rows("SELECT body, origin, origin_run_id FROM reader_comments")).toEqual([{ body: "Corrected by me", origin: "agent", origin_run_id: id }]);
    expect((await rows("SELECT anchor_state FROM reader_annotations"))[0].anchor_state).toBe("verified");
  });

  it("goes into the note of the document as a reference that says a model wrote it", async () => {
    const file = await document(), { id } = await asked({ version_id: file.version_id, kind: "summarise", anchor: null, language: "en" });
    const saved = await save(id, { as: "note", question: "Summary", text: "Short.", pages: [0, 1, 77] });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data).toMatchObject({ annotation_id: null, note: { space_id: home } });
    expect(await rows("SELECT annotation_type, question, quote_text, cited_pages, origin, origin_run_id, shared FROM reader_note_excerpts"))
      .toEqual([{ annotation_type: "answer", question: "Summary", quote_text: "Short.", cited_pages: [0, 1], origin: "agent", origin_run_id: id, shared: false }]);
    expect(answer(await save(id, { as: "annotation", text: "x", anchor: found("The dominant") }))).toEqual([422, "reader_answer_place"]);
  });

  it("is not there when the model failed, and then nothing can be saved in its name", async () => {
    const file = await document();
    host.answer = () => ({ error: "out of quota" });
    const id = (await ask(selected(file))).body.data.question_id;
    await drain();
    expect((await read(id)).body).toMatchObject({ status: "failed", text: null, error_code: expect.any(String) });
    expect(answer(await save(id, { as: "note", question: "?", text: "x" }))).toEqual([409, "reader_no_answer"]);
    // A tool that the runtime reaches for ends it.
    host.answer = () => ({ sends: { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "ls", kind: "execute", status: "pending" } } } });
    const tool = (await ask(selected(file))).body.data.question_id;
    await drain();
    expect((await read(tool)).body).toMatchObject({ status: "failed", error_code: "tool_use_refused" });
  });
});
