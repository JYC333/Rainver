import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { landSavedChange, seedProjectRepository, seedSavedChange } from "./support/savedChangeSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { performQueuedProviderTaskJob, providerTaskTestConfig, replyWithStructuredOutput, replyWithStructuredOutputAfter, resetProviderReplies, seedTestModelProvider } from "./support/providerTaskFixture.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { withNoteWrites } from "../src/modules/knowledge/noteWriter.js";
import { captureWorkDocEntries, readWorkDocs } from "../src/modules/projectWorkDocs/agentTools.js";
import { pmBlockText } from "../src/modules/knowledge/noteDocument.js";
import { appendToSection, blockHash, documentText } from "../src/modules/projectWorkDocs/documents.js";
import { ENTRY_COLUMNS } from "../src/modules/projectWorkDocs/entries.js";
import { entryFingerprint } from "../src/modules/projectWorkDocs/jobAuthority.js";
import { projectWorkDocsModule } from "../src/modules/projectWorkDocs/index.js";
import { workDocsHandoff } from "../src/modules/projectWorkDocs/handoffContext.js";
import { workProgress } from "../src/modules/projectWorkDocs/liveProgress.js";
import { reconcileWorkDocsRun } from "../src/modules/projectWorkDocs/reconcile.js";
import { pm } from "../src/modules/projectWorkDocs/method/betterNotesMethod.js";
import { __setProviderCommandStoreForTests } from "../src/modules/providers/commands/store.js";
import { PgRunRepository, type RunRecord } from "../src/modules/runs/repository.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { organiserAnswer } from "./support/workDocsAnswers.js";

/** Group leads that follow their documents, and progress looked up instead of written down. */
const db = useTestDatabase(import.meta.filename, { max: 6 });
let space: string, owner: string, project: string, host: string, location: string, config: ReturnType<typeof providerTaskTestConfig>, app: ReturnType<typeof buildModuleServer>;
type Block = { type: string; attrs?: Record<string, unknown>; content?: Block[]; text?: string };

const state = async (user = owner) => {
  __setAuthIdentityForTests({ spaceId: space, userId: user });
  const response = await app.inject({ method: "GET", url: `/api/v1/projects/${project}/work-docs` });
  __setAuthIdentityForTests({ spaceId: space, userId: owner });
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
const ok = async (method: "POST" | "PATCH", path: string, payload: object = {}) => {
  const response = await app.inject({ method, url: `/api/v1/projects/${project}/work-docs${path}`, payload, headers: { "idempotency-key": randomUUID() } });
  expect(response.statusCode, response.body).toBeLessThan(300);
  return response.json().data;
};
const one = async (sql: string, params: unknown[] = []) => (await db.pool.query(sql, params)).rows[0];
const noteOf = async (slot: string) => (await one(`SELECT note_id FROM project_work_doc_documents WHERE space_id=$1 AND slot_code=$2`, [space, slot]))?.note_id as string;
const contentOf = async (note: string) => (await one(`SELECT content_json FROM notes WHERE object_id=$1`, [note])).content_json as Block & { content: Block[] };
/** What a reader sees under one heading. */
const section = async (note: string, name: string) => {
  const text = documentText(await contentOf(note) as never), at = text.indexOf(`## ${name}`);
  const rest = text.slice(at + name.length + 3), next = rest.indexOf("\n## ");
  return at < 0 ? null : (next < 0 ? rest : rest.slice(0, next)).trim();
};
/** The rows of a lead's overview table: number, name, line and state. */
const overview = async (lead: string) => ((await contentOf(lead)).content.find(block => block.type === "table")?.content ?? []).slice(1).map(row => (row.content as Block[]).map(cell => pmBlockText(cell)));
/** What the editor adds to every link on any save (`noteEditorDefaults.test.ts` in the web app holds it to that). */
const LINK_DEFAULTS = { target: "_blank", rel: "noopener noreferrer nofollow", class: null, title: null };
const throughEditor = (value: unknown): unknown => Array.isArray(value) ? value.map(throughEditor) : value && typeof value === "object"
  ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "attrs" && (value as Block).type === "link" ? { ...LINK_DEFAULTS, ...item as object } : throughEditor(item)])) : value;
/** A person's own edit of a document, as the editor saves it. */
const edit = async (note: string, change: (blocks: Block[]) => Block[]) => {
  const doc = throughEditor(await contentOf(note)) as Block & { content: Block[] };
  await db.pool.query(`UPDATE notes SET content_json=$2::jsonb, version=version+1 WHERE object_id=$1`, [note, JSON.stringify({ ...doc, content: change(doc.content) })]);
};
const reword = (from: string, to: string) => (blocks: Block[]) => JSON.parse(JSON.stringify(blocks).replaceAll(from, to)) as Block[];

async function turn(user = owner): Promise<RunRecord> {
  const session = randomUUID(), run = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, user_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'检索改造','active',now(),now())`, [session, space, project, user]);
  await seedRun(db.pool, { id: run, space, owner: user, agent: randomUUID(), version: randomUUID() });
  await db.pool.query(`UPDATE runs SET project_id=$2, session_id=$3, instructed_by_user_id=$4, owner_user_id=$4, visibility='private' WHERE id=$1`, [run, project, session, user]);
  return (await new PgRunRepository(db.pool).getRun(space, run))!;
}
const say = async (kind: string, summary: string, run?: RunRecord) => {
  expect(await captureWorkDocEntries(db.pool, run ?? await turn(), { entries: [{ kind: "rationale", summary }] }, null)).toMatchObject({ recorded: 1, audience: "project" });
  const id = (await one(`SELECT id FROM project_work_doc_entries WHERE space_id=$1 ORDER BY created_at DESC LIMIT 1`, [space])).id as string;
  await db.pool.query(`UPDATE project_work_doc_entries SET kind=$2 WHERE id=$1`, [id, kind]);
  return id;
};
/** Organises what waits with this answer; returns what the organiser was given. */
const organise = async (over: { operations: object[]; gists?: object[]; group_summaries?: object[]; refreshed?: object[] }, meanwhile?: () => Promise<unknown>) => {
  expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
  const job = await one(`SELECT id, run_id FROM project_work_doc_jobs WHERE space_id=$1 ORDER BY created_at DESC LIMIT 1`, [space]);
  const output = organiserAnswer(over);
  if (meanwhile) replyWithStructuredOutputAfter(output, meanwhile); else replyWithStructuredOutput(output);
  await expect(performQueuedProviderTaskJob(db.pool, config, job.run_id)).resolves.toMatchObject({ status: "completed" });
  return JSON.parse((await one(`SELECT instruction FROM runs WHERE id=$1`, [job.run_id])).instruction);
};
const about = (entry: string, title: string, markdown: string) => ({ entry_ids: [entry], new_document_title: title, section: "结论", markdown });
const gist = (title: string, text: string) => ({ document_id: null, new_document_title: title, text });
const RECALL = "召回：召回基线方案选择", RANK = "排序：排序模型方案选择";

const saved = (run: RunRecord, generation = 1) => seedSavedChange(db.pool, { space, project, host, location, run: run.id, session: run.session_id!, generation });
const land = (change: string, ago = "0") => landSavedChange(db.pool, { change, user: owner, ago });
const task = (status: string, title: string, visibility = "space_shared", by = owner) => db.pool.query(
  `INSERT INTO tasks (id, space_id, project_id, title, description, status, task_type, visibility, owner_user_id, created_by_user_id, created_at, updated_at) VALUES ($1,$2,$3,$4,'',$5,'general',$6,$7,$7,now(),now())`, [randomUUID(), space, project, title, status, visibility, by]);

beforeEach(async () => {
  await resetTables(db.pool, ["spaces", "users", "hosts", "machines"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team", projectName: "Aster" });
  ({ host, location } = await seedProjectRepository(db.pool, { space, project }));
  config = providerTaskTestConfig(db.connectionUri, "/tmp/rainver-work-docs-leads-tests");
  app = buildModuleServer(config, [systemActionsModule, projectWorkDocsModule]);
  __setAuthIdentityForTests({ spaceId: space, userId: owner });
  const provider = await seedTestModelProvider(db.pool, { space, owner, config });
  await ok("PATCH", "/settings", { expected_revision: (await state()).settings.revision, consolidation_provider_id: provider });
});
afterEach(async () => { __setAuthIdentityForTests(null); __setProviderCommandStoreForTests(null); resetProviderReplies(); await app?.close(); });

/** Two documents in the first stage, each with its line, and the lead's synthesis of them. */
const twoDocuments = async () => {
  await organise({ operations: [about(await say("conclusion", "召回用 BM25。"), RECALL, "召回用 BM25。"), about(await say("conclusion", "排序用交叉编码器。"), RANK, "排序用交叉编码器。")],
    gists: [gist(RECALL, "召回以 **BM25** 为基线"), gist(RANK, "排序用交叉编码器")], group_summaries: [{ group: 1, markdown: "本组确定了检索方案：先召回，再排序。" }] });
  return { lead: await noteOf("10"), recall: await noteOf("11"), rank: await noteOf("12") };
};

describe("a group's lead follows its documents", () => {
  it("keeps the existing revision for an identical list synthesis after item IDs are assigned", async () => {
    const { lead } = await twoDocuments();
    const markdown = "- 比对召回方案\n- 核验排序证据";
    const refresh = async (text: string) => organise({
      operations: [{ entry_ids: [await say("lesson", text)], document_id: await noteOf("90"), section: "教训", markdown: text }],
      group_summaries: [{ group: 1, markdown }],
    });
    await refresh("逐项核验。");
    const count = async () => (await one(`SELECT count(*) AS count FROM note_revisions
      WHERE note_id=$1 AND diff_json->'work_docs'->>'lead'='summary'`, [lead])).count;
    const before = await count();
    expect(Number(before)).toBe(2);
    await refresh("复看结论。");
    expect(await count()).toBe(before);
  });

  it("lists a new document with its line and writes the synthesis in the same organisation; a changed one updates both, and nothing else is asked again", async () => {
    const { lead, recall, rank } = await twoDocuments();
    expect(await overview(lead)).toEqual([["11", RECALL, "召回以 BM25 为基线", "有内容"], ["12", RANK, "排序用交叉编码器", "有内容"]]);
    expect(await section(lead, "综述")).toBe("本组确定了检索方案：先召回，再排序。");
    // Nothing is behind: the next organisation is asked for nothing beyond what it writes.
    const asked = await organise({ operations: [{ entry_ids: [await say("conclusion", "召回改用混合检索。")], document_id: recall, section: "结论", markdown: "召回改用混合检索。" }],
      gists: [{ document_id: recall, new_document_title: null, text: "召回改用混合检索" }], group_summaries: [{ group: 1, markdown: "本组方案改为混合召回加排序。" }] });
    expect(asked).toMatchObject({ gists_due: [], summaries_due: [] });
    expect((await overview(lead)).map(row => row[2])).toEqual(["召回改用混合检索", "排序用交叉编码器"]);
    expect(await section(lead, "综述")).toBe("本组方案改为混合召回加排序。");
    // A person's own change to a document makes just that one due, and its group.
    await edit(rank, reword("排序用交叉编码器。", "排序改用轻量模型。"));
    expect(await organise({ operations: [{ entry_ids: [await say("lesson", "先测再改。")], document_id: await noteOf("90"), section: "教训", markdown: "先测再改。" }] })).toMatchObject({ gists_due: [rank], summaries_due: [{ collection_id: null, group: 1 }] });
    // The answer left them out, so they are asked for again.
    expect(await organise({ operations: [{ entry_ids: [await say("lesson", "再测一次。")], document_id: await noteOf("90"), section: "教训", markdown: "再测一次。" }] })).toMatchObject({ gists_due: [rank], summaries_due: [{ collection_id: null, group: 1 }] });
  });

  it("a document changed while the organiser worked stays due, and organised text never lands in the lead's kept sections", async () => {
    const { lead, recall } = await twoDocuments();
    await organise({ operations: [{ entry_ids: [await say("conclusion", "组内另有一条结论。")], document_id: lead, section: "速览与导读", markdown: "组内另有一条结论。" }],
      gists: [{ document_id: recall, new_document_title: null, text: "按旧内容写的一句话" }], group_summaries: [{ group: 1, markdown: "按旧内容写的综述。" }] }, () => edit(recall, reword("召回用 BM25。", "人改成了混合检索。")));
    expect(await section(lead, "记录")).toContain("组内另有一条结论。");
    expect(await section(lead, "速览与导读")).toBeNull();
    expect(await organise({ operations: [{ entry_ids: [await say("lesson", "先测再改。")], document_id: await noteOf("90"), section: "教训", markdown: "先测再改。" }] })).toMatchObject({ gists_due: [recall], summaries_due: [{ collection_id: null, group: 1 }] });
  });

  it("keeps a synthesis a person changed and the system's own after it; one that loses nothing of theirs takes its place; one they took out stays out", async () => {
    const { lead, recall } = await twoDocuments();
    await edit(lead, reword("本组确定了检索方案：先召回，再排序。", "我自己写的综述：至少保留 3 条基线。"));
    const again = async (text: string) => organise({ operations: [{ entry_ids: [await say("conclusion", `新结论：${text}`)], document_id: recall, section: "结论", markdown: `新结论：${text}` }],
      gists: [{ document_id: recall, new_document_title: null, text }], group_summaries: [{ group: 1, markdown: text }] });
    await again("第一版综述。"); await again("第二版综述。");
    // Nobody is asked about it, and theirs is neither dropped nor pushed down.
    expect(await section(lead, "综述")).toBe("我自己写的综述：至少保留 3 条基线。\n\n第二版综述。");
    expect((await state()).entries.filter((entry: { status: string }) => ["needs_review", "unplaced"].includes(entry.status))).toEqual([]);
    // The system's own after it is still kept up; once that is changed too, both are theirs.
    await edit(lead, blocks => blocks.filter(block => !JSON.stringify(block).includes("第二版综述")));
    await again("第三版综述。");
    expect(await section(lead, "综述")).toBe("我自己写的综述：至少保留 3 条基线。");
  });

  it.each([
    ["我自己写的综述：保留 3 条基线。", "我自己写的综述：保留 3 条基线；召回现在改用混合检索。", true],
    // A limit takes nothing beside it that could be read into it: theirs stays, and the new one follows.
    ["我自己写的综述：至少保留 3 条基线。", "我自己写的综述：至少保留 3 条基线；召回现在改用混合检索。", false],
    ["先审批。再会签。最后发布。", "先审批；再会签；最后发布。", true],
    // What an answer calls a source is its own text like any other: no step passes behind it, and it stands in for nothing.
    ["先审批。再会签。最后发布。", "先审批。再会签。最后发布。\n\n来源：会签。", false],
    ["先审批。再会签。最后发布。", "先审批。再会签。最后发布。\n\n来源：改为直接发布。", false],
    ["召回用 BM25。预算 10 万。", "召回用 BM25。\n\n来源：预算 10 万。", false],
    ["召回用 BM25。", "召回用 BM25。\n\n来源：2026年会签。", false],
    ["召回用 BM25。来源：2026年评审。", "召回就用 BM25。来源：2026年评审。", true],
  ])("rewords a synthesis a person changed only when nothing they said is lost or widened: %s", async (theirs, wanted, taken) => {
    const { lead, recall } = await twoDocuments();
    // As an editor saves it, with its own version in the history.
    const read = await one(`SELECT version, content_json FROM notes WHERE object_id=$1`, [lead]);
    const content = { kind: "doc" as const, doc: { ...read.content_json, content: reword("本组确定了检索方案：先召回，再排序。", theirs)(read.content_json.content) } };
    expect(await withNoteWrites(db.pool, scope => scope.write({ spaceId: space, noteId: lead, expectVersion: read.version, source: "user_edit", userId: owner, content }))).toMatchObject({ outcome: "written" });
    await organise({ operations: [{ entry_ids: [await say("conclusion", "召回改用混合检索。")], document_id: recall, section: "结论", markdown: "召回改用混合检索。" }],
      group_summaries: [{ group: 1, markdown: wanted }] });
    expect(await section(lead, "综述")).toBe(taken ? wanted : `${theirs}\n\n${wanted}`);
    // Either way the words before are in the document's own history.
    expect((await one(`SELECT string_agg(content_json::text, '') AS text FROM note_revisions WHERE note_id=$1`, [lead])).text).toContain(theirs);
  });

  it("catches up a lead an earlier release left behind: every document gets its line, the old pseudo table goes, and what it was written from still holds", async () => {
    const { lead, recall, rank } = await twoDocuments();
    const decided = await say("decision", "本组以召回和排序两篇为准。");
    await db.pool.query(`UPDATE project_work_doc_documents SET system_blocks_json='{}'::jsonb WHERE note_id=ANY($1::varchar[])`, [[lead, recall, rank]]);
    await edit(lead, blocks => blocks.filter(block => block.type !== "bulletList" && block.type !== "table" && !JSON.stringify(block).includes("先召回，再排序")));
    await withNoteWrites(db.pool, scope => appendToSection(scope, { spaceId: space, noteId: lead, section: "速览与导读", runId: null, entryIds: [decided], entryBlocks: 1,
      blocks: [pm.paragraph("| 文档 | 核心问题 | 进展 | | --- | --- | --- | | 11 | 召回 | 已完成 |"), pm.paragraph("来源：项目会话 · 2026-12-20 · 决定（1 条记录）")] }));
    await db.pool.query(`UPDATE project_work_doc_entries SET status='applied', applied_note_id=$2, applied_version=1 WHERE id=$1`, [decided, lead]);
    const asked = await organise({ operations: [{ entry_ids: [await say("lesson", "先测再改。")], document_id: await noteOf("90"), section: "教训", markdown: "先测再改。" }],
      gists: [{ document_id: recall, new_document_title: null, text: "召回以 BM25 为基线" }], group_summaries: [{ group: 1, markdown: "补上的综述。" }] });
    expect(asked.gists_due.sort()).toEqual([recall, rank].sort());
    const text = documentText(await contentOf(lead) as never);
    expect(text).not.toContain("| 文档 |");
    expect(text).not.toContain("速览与导读");
    expect(await section(lead, "综述")).toBe("补上的综述。");
    // One without a line yet is listed by its name.
    expect(await overview(lead)).toEqual([["11", RECALL, "召回以 BM25 为基线", "有内容"], ["12", RANK, "", "有内容"]]);
    expect((await one(`SELECT system_blocks_json->'nav:retired'->'items' AS items FROM project_work_doc_documents WHERE note_id=$1`, [lead])).items).toEqual([decided]);
  });
});

describe("what a person arranged in a lead", () => {
  it("a line they reworded stays, and the lines beside it, new ones and removed ones are still kept up in the same list", async () => {
    const { lead, rank } = await twoDocuments();
    await edit(lead, reword("召回以 BM25 为基线", "我写的召回说明"));
    const THIRD = "语料：语料规模与特点";
    await organise({ operations: [{ entry_ids: [await say("conclusion", "排序改用轻量模型。")], document_id: rank, section: "结论", markdown: "排序改用轻量模型。" }, about(await say("conclusion", "语料短。"), THIRD, "语料短。")],
      gists: [{ document_id: rank, new_document_title: null, text: "排序改用轻量模型" }, gist(THIRD, "语料短")] });
    const lines = [["11", RECALL, "我写的召回说明", "有内容"], ["12", RANK, "排序改用轻量模型", "有内容"], ["13", THIRD, "语料短", "有内容"]];
    expect(await overview(lead)).toEqual(lines);
    // Theirs stays theirs at the next change too, and a line they take out stays out.
    await edit(lead, blocks => blocks.map(block => block.type === "table" ? { ...block, content: block.content!.filter(row => !JSON.stringify(row).includes("语料短")) } : block));
    await organise({ operations: [{ entry_ids: [await say("conclusion", "排序再改。")], document_id: rank, section: "结论", markdown: "排序再改。" }], gists: [{ document_id: rank, new_document_title: null, text: "排序再次调整" }] });
    expect(await overview(lead)).toEqual([lines[0], ["12", RANK, "排序再次调整", "有内容"]]);
  });

  it("a save that changed nothing of ours takes no line from us, and a line they copied or added stays beside ours", async () => {
    const { lead, recall } = await twoDocuments();
    await edit(lead, blocks => blocks);
    const again = async (text: string) => organise({ operations: [{ entry_ids: [await say("conclusion", text)], document_id: recall, section: "结论", markdown: text }], gists: [{ document_id: recall, new_document_title: null, text }] });
    await again("召回改用混合检索");
    const rows = async () => (await overview(lead)).map(row => row[2]);
    expect(await rows()).toEqual(["召回改用混合检索", "排序用交叉编码器"]);
    await edit(lead, blocks => blocks.map(block => block.type === "table" ? { ...block, content: [block.content![0]!, block.content![2]!, block.content![1]!, block.content![1]!] } : block));
    await again("召回再次调整");
    expect(await rows()).toEqual(["排序用交叉编码器", "召回再次调整", "召回改用混合检索"]);
  });

  it("an old table goes only from an overview section of the system's: not from under a heading they renamed, nor from another section", async () => {
    const { lead } = await twoDocuments();
    const table = async (name: string, topic: string) => {
      const from = await say("decision", `关于${topic}的决定。`);
      await withNoteWrites(db.pool, scope => appendToSection(scope, { spaceId: space, noteId: lead, section: name, runId: null, entryIds: [from], entryBlocks: 1, blocks: [pm.paragraph(`| ${topic} | 进展 | | --- | --- | | 11 | 完成 |`)] }));
      await db.pool.query(`UPDATE project_work_doc_entries SET status='applied', applied_note_id=$2, applied_version=1 WHERE id=$1`, [from, lead]);
    };
    await table("速览与导读", "甲表"); await table("记录", "乙表"); await table("旧速览", "丙表");
    await edit(lead, reword("速览与导读", "我的速览"));
    await organise({ operations: [{ entry_ids: [await say("lesson", "先测再改。")], document_id: await noteOf("90"), section: "教训", markdown: "先测再改。" }] });
    expect(await section(lead, "我的速览")).toContain("甲表");
    expect(await section(lead, "记录")).toContain("乙表");
    expect(await section(lead, "旧速览")).toBeNull();
  });
});

describe("an organisation queued by an earlier release", () => {
  const fromEarlier = async () => {
    await say("conclusion", "召回用 BM25。");
    expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    const job = await one(`SELECT id, run_id FROM project_work_doc_jobs WHERE space_id=$1`, [space]);
    return { job, age: () => db.pool.query(`UPDATE runs SET contract_snapshot_json=jsonb_set(contract_snapshot_json, '{workflow_input_json,project_work_docs,method_release}', '"wd-method-1.3.0"') WHERE id=$1`, [job.run_id]) };
  };
  const settled = async (job: { id: string; run_id: string }) => {
    await performQueuedProviderTaskJob(db.pool, config, job.run_id).catch(() => null);
    await reconcileWorkDocsRun(db.pool, space, job.run_id);
    return { job: await one(`SELECT status, error_code FROM project_work_doc_jobs WHERE id=$1`, [job.id]), entry: await one(`SELECT status, attempt_count FROM project_work_doc_entries WHERE space_id=$1`, [space]) };
  };

  it("is an ordinary failure, counted, when it had been sent before it failed", async () => {
    const { job, age } = await fromEarlier();
    // The new release takes over while the provider works, and the answer is unusable.
    replyWithStructuredOutputAfter("not an answer", age);
    const after = await settled(job);
    expect(after.job.status).toBe("failed");
    expect(after.job.error_code).not.toBe("rules_changed");
    expect(after.entry).toEqual({ status: "pending", attempt_count: 1 });
  });

  it("is refused unsent without an attempt counted against its records", async () => {
    const { job, age } = await fromEarlier();
    await age();
    expect(await settled(job)).toEqual({ job: { status: "failed", error_code: "rules_changed" }, entry: { status: "pending", attempt_count: 0 } });
    // It goes on by itself, and the next key change does not wait for it.
    expect((await one(`SELECT recovery_json FROM project_work_doc_settings WHERE space_id=$1`, [space])).recovery_json).toMatchObject({ state: "scheduled" });
    expect(await captureWorkDocEntries(db.pool, await turn(), { entries: [{ kind: "decision", summary: "召回改用混合检索。" }] }, null)).toMatchObject({ organisation: "queued" });
  });
});

describe("a suggestion made by an earlier release", () => {
  it("still replaces, for someone who confirms it, a passage whose link the editor had saved with its defaults, and nothing changed since", async () => {
    const run = await turn();
    await organise({ operations: [{ entry_ids: [await say("conclusion", "召回用 BM25。", run)], document_id: null, new_document_title: "11. 召回：方案", section: "结论", markdown: "召回用 BM25。" }] });
    const note = await noteOf("11");
    const link = { type: "text", text: "说明", marks: [{ type: "link", attrs: { ...LINK_DEFAULTS, href: "https://example.com/a" } }] };
    await edit(note, blocks => reword("召回用 BM25", "我改的：召回用 BM25")(blocks).map(block => JSON.stringify(block).includes("我改的") ? { ...block, content: [...block.content!, link] } : block));
    const passage = (await contentOf(note)).content.find(block => JSON.stringify(block).includes("我改的"))!, id = passage.attrs!.blockId as string;
    expect(JSON.stringify(passage)).toContain("noopener");
    const entry = await say("conclusion", "召回改用混合检索。");
    // As that release hashed it: everything but the block's identity.
    const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([key, item]) => [key, sorted(item)])) : value;
    const { blockId: _identity, ...attrs } = passage.attrs!;
    const earlier = createHash("sha256").update(JSON.stringify(sorted({ ...passage, attrs }))).digest("hex");
    expect(blockHash(passage)).not.toBe(earlier);
    const print = entryFingerprint(await one(`SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.id=$1`, [entry]));
    await db.pool.query(`UPDATE project_work_doc_entries SET status='needs_review', review_reason='suggestion', suggestion_json=$2::jsonb WHERE id=$1`,
      [entry, JSON.stringify({ id: randomUUID(), note_id: note, section: "结论", text: "召回改用混合检索。", reason: "这一段被人改过。", entry_ids: [entry], fingerprints: { [entry]: print }, block_hashes: { [id]: earlier } })]);
    expect(await ok("POST", `/entries/${entry}/resolve`, { decision: "apply", mode: "replace" })).toMatchObject({ status: "applied", note_id: note });
    expect(await section(note, "结论")).toMatch(/^召回改用混合检索。/u);
    expect(await section(note, "结论")).not.toContain("我改的");
  });
});

describe("progress is looked up", () => {
  const NEXT = "账号切换已完成，待合并；下一步补自动选择。";
  /** The continuation point recorded beside a change that was saved, not merged. */
  const recorded = async (run: RunRecord) => {
    const entry = await say("continuation", NEXT, run);
    await organise({ operations: [{ entry_ids: [entry], document_id: null, new_document_title: "00. 顶层", section: "当前接续点", markdown: NEXT }] });
    return noteOf("00");
  };
  const other = async () => ({ operations: [{ entry_ids: [await say("lesson", `教训 ${randomUUID()}`)], document_id: await noteOf("90"), section: "教训", markdown: "一条教训。" }] });

  it("marks a continuation paragraph only once its own change has landed; the next organisation rewrites just that one, once", async () => {
    const run = await turn(), change = await saved(run);
    const top = await recorded(run);
    expect((await state()).current).toMatchObject({ text: NEXT, outdated: [] });
    expect((await organise(await other())).needs_review).toEqual([]);
    await land(change);
    expect((await state()).current.outdated).toEqual([{ text: NEXT, target: "dev", landed_at: expect.any(String) }]);
    expect((await readWorkDocs(db.pool, await turn(), {})).live_state).toMatchObject({ tasks: "task.list", check_first: [{ passage: NEXT, because: expect.stringContaining("merged into dev") }] });
    // Left out of an answer it waits; a block the organiser was not offered is not touched.
    const asked = await organise({ ...await other(), refreshed: [{ block_ids: [(await contentOf(top)).content.at(0)!.attrs!.blockId], markdown: "不该写入。" }] });
    expect(asked.needs_review).toMatchObject([{ text: NEXT, fact: expect.stringMatching(/^这段所说的改动已于 \d{4}-\d\d-\d\d 合入 dev$/u) }]);
    expect(documentText(await contentOf(top) as never)).not.toContain("不该写入。");
    await organise({ ...await other(), refreshed: [{ block_ids: asked.needs_review[0].block_ids, markdown: "账号切换已完成；下一步补自动选择。" }] });
    expect(await section(top, "当前接续点")).toMatch(/^账号切换已完成；下一步补自动选择。\n\n来源：/u);
    expect((await state()).current.outdated).toEqual([]);
    expect((await organise(await other())).needs_review).toEqual([]);
  });

  it("says nothing it does not know: a paragraph recorded after the landing, one a person changed, work still open, or a change its reader may not see", async () => {
    const after = await turn(), done = await saved(after);
    await land(done, "1 hour");
    await recorded(after);
    expect((await state()).current.outdated).toEqual([]);
    const run = await turn(), change = await saved(run);
    const top = await recorded(run);
    await land(change);
    expect((await state()).current.outdated).toHaveLength(1);
    // Another of its turn's changes is still open.
    const second = await saved(run, 2);
    expect((await state()).current.outdated).toEqual([]);
    await db.pool.query(`UPDATE workspace_change_sets SET state='abandoned' WHERE id=$1`, [second]);
    // Someone who reads the Project but not that private turn learns nothing of its change.
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await db.pool.query(`INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, peer]);
    expect(await state(peer)).toMatchObject({ current: { outdated: [] }, progress: { merged: [], unmerged: { count: 0 } } });
    expect((await state()).current.outdated).toHaveLength(1);
    await edit(top, reword(NEXT, "我改过的接续说明。"));
    expect((await state()).current.outdated).toEqual([]);
  });

  it("does not mark a paragraph that also rests on a record beside no known change", async () => {
    const run = await turn(), change = await saved(run);
    const known = await say("continuation", NEXT, run), unknown = await say("continuation", "另一件事还没有开始。");
    await organise({ operations: [{ entry_ids: [known, unknown], document_id: null, new_document_title: "00. 顶层", section: "当前接续点", markdown: `${NEXT}另一件事还没有开始。` }] });
    await land(change);
    expect((await state()).current).toMatchObject({ text: expect.stringContaining(NEXT), outdated: [] });
  });

  it("writes nothing of an answer told of a landed change some reader may no longer see", async () => {
    const run = await turn(), change = await saved(run);
    const top = await recorded(run);
    await land(change);
    const other = randomUUID();
    await seedSpaceMember(db.pool, { space, user: other });
    const block = (await contentOf(top)).content.find(item => JSON.stringify(item).includes(NEXT))!.attrs!.blockId;
    await say("lesson", "先测再改。");
    await organise({ operations: [], refreshed: [{ block_ids: [block], markdown: "不该写入。" }] }, () => db.pool.query(`UPDATE runs SET owner_user_id=$2, instructed_by_user_id=$2 WHERE id=$1`, [run.id, other]));
    expect(await one(`SELECT status, error_code, result_json->>'reason' AS reason FROM project_work_doc_jobs WHERE space_id=$1 ORDER BY created_at DESC LIMIT 1`, [space])).toEqual({ status: "cancelled", error_code: "batch_changed", reason: "change_unreadable" });
    expect(await section(top, "当前接续点")).toContain(NEXT);
  });

  it("holds a handoff to the merges it really told of, not to one whose paragraph had no room", async () => {
    const run = await turn(), change = await saved(run);
    const top = await recorded(run);
    await land(change, "2 hours");
    await db.pool.query(`UPDATE project_work_doc_entries SET created_at=now() - interval '3 hours' WHERE source_run_id=$1`, [run.id]);
    for (let n = 0; n < 3; n += 1) await land(await saved(await turn()));
    const asks = await turn();
    const given = async () => (await workDocsHandoff(db.pool, space, asks.id))!;
    expect((await given()).text).toContain("check first");
    expect((await given()).delivery.change_ids).toContain(change);
    for (const words of ["后来的接续。", "再后来的接续。"]) {
      const later = await say("continuation", words);
      await withNoteWrites(db.pool, scope => appendToSection(scope, { spaceId: space, noteId: top, section: "当前接续点", runId: null, entryIds: [later], entryBlocks: 1, blocks: [pm.paragraph(words.repeat(150))] }));
    }
    expect((await given()).text).not.toContain("check first");
    expect((await given()).delivery.change_ids).toHaveLength(3);
    expect((await given()).delivery.change_ids).not.toContain(change);
  });

  it("shows Tasks under way and what is saved or merged as the viewer may see them", async () => {
    await ok("POST", "/structure");
    const open = await turn(), merged = await turn();
    // Saved work counts while its conversation is still at it, and every one of them however few are listed.
    await saved(open); await land(await saved(merged));
    await db.pool.query(`UPDATE runs SET status='running' WHERE id=$1`, [open.id]);
    for (let n = 0; n < 6; n += 1) await saved(await turn());
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await db.pool.query(`INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, peer]);
    await task("in_progress", "改造召回"); await task("blocked", "等评测集"); await task("done", "旧任务"); await task("in_progress", "别人的私事", "private", peer);
    expect((await state()).progress).toMatchObject({
      tasks: { in_progress: 1, waiting_for_review: 0, blocked: 1, items: [{ title: "等评测集", status: "blocked" }, { title: "改造召回", status: "in_progress" }] },
      unmerged: { count: 7, items: Array(5).fill({ title: "检索改造", state: "saved" }) },
      merged: [{ title: "检索改造", target: "dev" }],
    });
    // For several readers only what each of them may see is counted, as in a shared conversation.
    const both = (await workProgress(db.pool, { spaceId: space, projectId: project, readers: [owner, peer] })).progress;
    expect(both).toMatchObject({ tasks: { in_progress: 1, blocked: 1 }, unmerged: { count: 0 }, merged: [] });
    expect((await workProgress(db.pool, { spaceId: space, projectId: project, readers: [peer] })).progress.tasks.in_progress).toBe(2);
    expect((await readWorkDocs(db.pool, await turn(), {})).live_state).toEqual({ tasks: "task.list", under_way_now: expect.stringMatching(/^Tasks: 1 in progress, 1 blocked; changes saved but not merged: 7; latest merges: “检索改造” into dev on \d{4}-\d\d-\d\d$/u) });
  });
});
