import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { strFromU8, unzipSync } from "fflate";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { workDocsHarness } from "./support/workDocsHarness.js";
import { groupChange } from "./support/workDocsAnswers.js";
import { pmBlockText } from "../src/modules/knowledge/noteDocument.js";
import { authorizeWorkDocsHandoff, workDocsHandoff } from "../src/modules/projectWorkDocs/handoffContext.js";

/** Groups that close on grounds, records whose home is not settled, documents tidied as a whole, and directories of their own. */
const db = useTestDatabase(import.meta.filename, { max: 6 });
const h = workDocsHarness(db);
const { at, one, say, entry, organise, noteOf, section, textOf, documents, blockWith, edit, state } = h;
beforeEach(h.setup);
afterEach(h.teardown);

const RECALL = "召回：召回基线方案选择", RANK = "排序：排序模型方案选择";
const about = (id: string, title: string, markdown: string, over: object = {}) => ({ entry_ids: [id], new_document_title: title, section: "结论", markdown, ...over });
const recall = async (days = 10) => organise({ operations: [about(await say("conclusion", "召回用 BM25。", { days }), RECALL, "召回用 BM25。")], group_summaries: [{ group: 1, markdown: "召回以 BM25 为基线。" }] });
const groups = async () => (await state()).settings.groups as Array<Record<string, any>>;

describe("a group closes only on grounds", () => {
  it("needs all four conditions, each with what shows it, and a lead that can be taken over; the grounds are kept and shown", async () => {
    await recall();
    const holds = (change: object) => groupChange({ title: "灰度发布", reason: "发布依赖召回的验收结果。", ...change });
    const { closing } = holds({}) as { closing: Record<string, object> };
    const without = Object.keys(closing).flatMap(key => [
      { closing: { ...closing, [key]: { met: false, evidence: "还差一步。" } } },
      { closing: { ...closing, [key]: { met: true, evidence: "" } } },
    ]);
    for (const [index, change] of [...without, { closing: null }, { confidence: 0.89 }].entries()) {
      const id = await say("conclusion", `第 ${index} 次说要进入发布。`);
      const { result } = await organise({ group_change: holds({ ...change, entry_ids: [id] }), operations: [{ entry_ids: [id], document_id: await noteOf("11"), section: "结论", markdown: `第 ${index} 次。` }], group_summaries: [{ group: 1, markdown: "召回已验收。" }] });
      expect(result.group_change, JSON.stringify(change)).toBeUndefined();
    }
    expect(await groups()).toMatchObject([{ number: 1, status: "open" }]);
    const id = await say("conclusion", "召回验收通过，开始灰度发布。");
    await organise({ group_change: holds({ entry_ids: [id] }), operations: [about(id, "发布：灰度发布的步骤", "开始灰度发布。", { new_document_stage: "new" })] });
    const [first, second] = await groups();
    expect(first).toMatchObject({ number: 1, status: "closed", closing: { core_conclusions: "召回与排序的核心结论已写明。", next_depends: "发布依赖召回方案的验收结果。", entry_ids: [id] } });
    expect(second).toMatchObject({ number: 2, title: "灰度发布", status: "open", basis: "process", mode: "summarise", depends_on: [1] });
    expect(await section(await noteOf("00"), "组谱与依赖")).toContain("收束依据：召回与排序的核心结论已写明。");
    // Closed is not sealed: a later finding still goes into it.
    await organise({ operations: [{ entry_ids: [await say("research", "召回补充：短查询更准。")], document_id: await noteOf("11"), section: "记录", markdown: "短查询更准。" }] });
    expect(await textOf(await noteOf("11"))).toContain("短查询更准。");
    expect((await groups())[0]!.status).toBe("closed");
  });

  it("does not close a group whose lead has no synthesis yet", async () => {
    await organise({ operations: [about(await say("conclusion", "召回用 BM25。", { days: 3 }), RECALL, "召回用 BM25。")] });
    const id = await say("conclusion", "召回验收通过，开始发布。");
    const change = groupChange({ title: "发布", entry_ids: [id] }), operations = [about(id, "发布：灰度发布的步骤", "开始发布。", { new_document_stage: "new" })];
    // A synthesis that is only a heading leaves nothing to take over from, whatever the answer calls it.
    expect((await organise({ group_change: change, operations, group_summaries: [{ group: 1, markdown: "## 综述\n\n### 结论" }] })).result.group_change).toBeUndefined();
    expect(await groups()).toMatchObject([{ number: 1, status: "open" }]);
    expect(await section(await noteOf("10"), "综述")).toBe("");
    // One with a body, in the same answer, is written and read before the group is closed on it.
    const next = await say("conclusion", "召回再次验收通过，开始发布。");
    const { result } = await organise({ group_change: groupChange({ title: "发布", entry_ids: [next] }), operations: [about(next, "灰度：灰度发布的步骤", "开始发布。", { new_document_stage: "new" })], group_summaries: [{ group: 1, markdown: "召回以 BM25 为基线，已验收。" }] });
    expect(result.group_change).toMatchObject({ number: 2 });
    expect(await groups()).toMatchObject([{ number: 1, status: "closed" }, { number: 2, status: "open" }]);
    expect(await section(await noteOf("10"), "综述")).toContain("已验收");
  });

  it("opens a group of another kind beside an unfinished one, closing nothing; one that builds on unfinished work does not open beside it", async () => {
    await recall();
    const blocked = await say("decision", "决定同时整理竞品材料。");
    await organise({ group_change: groupChange({ kind: "parallel", title: "竞品", basis: "content", mode: "expand", depends_on: [1], closes: null, closing: null, entry_ids: [blocked] }), operations: [about(blocked, "竞品：竞品检索能力对比", "整理竞品材料。", { new_document_stage: "new" })] });
    expect(await groups()).toHaveLength(1);
    const id = await say("decision", "竞品材料单独成组。");
    await organise({ group_change: groupChange({ kind: "parallel", title: "竞品", basis: "content", mode: "expand", depends_on: [], closes: null, closing: null, entry_ids: [id] }), operations: [about(id, "对照：竞品检索能力对照", "竞品材料单独成组。", { new_document_stage: "new" })] });
    expect(await groups()).toMatchObject([{ number: 1, status: "open" }, { number: 2, title: "竞品", status: "open", basis: "content", mode: "expand", depends_on: [] }]);
    expect(await noteOf("21")).toBeTruthy();
    expect(await section(await noteOf("00"), "组谱与依赖")).toMatch(/第 2 组：竞品（进行中，内容，展开：先统领后细节，与其他组并行）/u);
  });
});

describe("a record whose home is not settled", () => {
  const doubtful = async (affects = true) => {
    await recall();
    const id = await say("insight", "离线评测口径可能要改成线上点击率。", { topic: "评测口径" });
    await organise({ operations: [about(id, "口径：评测口径的选择", "评测口径改成线上点击率。", { type: "confirm", question: "评测口径以离线为准还是线上为准？", confidence: 0.6, affects_next: affects })] });
    expect(await entry(id)).toMatchObject({ status: "unplaced", summary: "离线评测口径可能要改成线上点击率。" });
    return id;
  };
  /** What an Agent is given for a turn, taken over by it. */
  const given = async (message: string, user = at.owner) => {
    const run = await h.turn({ user, message });
    const context = await workDocsHandoff(db.pool, at.space, run.id);
    if (context) await authorizeWorkDocsHandoff(db.pool, { spaceId: at.space, runId: run.id, agentId: null, mode: "delivery", item: { source_ref: { id: at.project, version: context.version }, payload: { work_docs: context.delivery } } });
    return context?.text ?? "";
  };

  it("holds up nothing else, keeps its words, and makes no Task, notice or Attention item", async () => {
    await recall();
    const [doubt, sure] = [await say("insight", "也许评测集偏长。"), await say("conclusion", "排序用交叉编码器。")];
    const { result } = await organise({ operations: [
      about(doubt, "语料：语料规模与特点", "评测集偏长。", { confidence: 0.89 }), about(sure, RANK, "排序用交叉编码器。", { confidence: 0.9 })] });
    expect(result).toMatchObject({ applied: 1, unplaced: 1 });
    expect(await entry(sure)).toMatchObject({ status: "applied" });
    expect((await state()).entries.find((item: { id: string }) => item.id === doubt)).toMatchObject({ status: "unplaced", summary: "也许评测集偏长。" });
    expect((await documents()).map(doc => doc.title).join()).not.toContain("语料");
    for (const table of ["tasks", "proposals", "agent_attention_read_states"]) expect((await one(`SELECT count(*)::int AS n FROM ${table} WHERE space_id=$1`, [at.space])).n, table).toBe(0);
  });

  it("is judged again beside new evidence that bears on it, with its earlier question, and not beside anything else", async () => {
    const id = await doubtful();
    const other = await say("conclusion", "排序用交叉编码器。");
    let { asked } = await organise({ operations: [about(other, RANK, "排序用交叉编码器。")] });
    expect(asked.entries.map((item: { entry_id: string }) => item.entry_id)).toEqual([other]);
    const settled = await say("decision", "评测口径定为线上点击率。", { topic: "评测口径" });
    ({ asked } = await organise({ operations: [about(settled, "口径：评测口径的选择", "评测口径定为线上点击率。", { entry_ids: [id, settled] })] }));
    expect(asked.entries.find((item: { entry_id: string }) => item.entry_id === id)).toMatchObject({ undecided: true, earlier_question: "评测口径以离线为准还是线上为准？" });
    expect(await entry(id)).toMatchObject({ status: "applied", suggestion_json: null });
    // Offered again and left out of the answer, it stays where it was.
    const again = await doubtfulAgain();
    await say("decision", "索引分片数定为 8。", { topic: "索引分片" });
    await organise({ operations: [] });
    expect(await entry(again)).toMatchObject({ status: "unplaced" });
  });
  const doubtfulAgain = async () => {
    const id = await say("insight", "索引分片数可能是 4。", { topic: "索引分片" });
    await organise({ operations: [about(id, "索引：索引分片的设置", "分片数是 4。", { type: "confirm", question: "分片数是 4 吗？", confidence: 0.4 })] });
    return id;
  };

  it("is raised once, with the suggestion, in a turn about it by someone who may answer; not elsewhere, and not again soon", async () => {
    const id = await doubtful();
    expect(await given("帮我看看登录页的按钮颜色。")).not.toContain("end your reply with one short question");
    // Shared by its owner, so it stays the Project's whoever joins.
    await db.pool.query(`UPDATE project_work_doc_entries SET source_kind='shared' WHERE id=$1`, [id]);
    const viewer = randomUUID();
    await seedSpaceMember(db.pool, { space: at.space, user: viewer });
    await db.pool.query(`INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), at.space, at.project, viewer]);
    expect(await given("按评测口径把线上点击率的看板做出来。", viewer)).not.toContain("end your reply with one short question");
    const text = await given("按评测口径把线上点击率的看板做出来。");
    expect(text).toContain("end your reply with one short question");
    expect(text).toContain("评测口径以离线为准还是线上为准？");
    expect(text).toContain(`entry_id ${id}`);
    expect((await entry(id)).suggestion_json.asked_at).toEqual(expect.any(String));
    const later = await given("评测口径用线上点击率。");
    expect(later).toContain("do not ask again");
    expect(later).toContain("project.work_docs.settle");
    await db.pool.query(`UPDATE project_work_doc_entries SET suggestion_json=jsonb_set(suggestion_json,'{asked_at}','"2020-01-01T00:00:00.000Z"') WHERE id=$1`, [id]);
    expect(await given("按评测口径把线上点击率的看板做出来。")).toContain("end your reply with one short question");
  });

  it("is never raised when nothing that follows depends on it", async () => {
    await doubtful(false);
    const text = await given("按评测口径把线上点击率的看板做出来。");
    expect(text).toContain("not settled where it belongs");
    expect(text).not.toContain("project.work_docs.settle");
  });
});

describe("what the documents say of their sources and themselves", () => {
  it("names each section's sources once, over every record behind it, and keeps which paragraph came from which", async () => {
    await recall();
    const note = await noteOf("11");
    const second = await say("conclusion", "召回阈值取 0.4。", { days: 2 }), third = await say("rationale", "阈值更高会漏掉短查询。");
    await organise({ operations: [{ entry_ids: [second], document_id: note, section: "结论", markdown: "召回阈值取 0.4。" }, { entry_ids: [third], document_id: note, section: "结论", markdown: "阈值更高会漏掉短查询。" }] });
    const text = (await section(note, "结论"))!;
    expect(text.match(/来源：/gu)).toHaveLength(1);
    expect(text).toContain("3 条记录");
    expect(text.indexOf("来源：")).toBeGreaterThan(text.indexOf("漏掉短查询"));
    const records = (await one(`SELECT system_blocks_json FROM project_work_doc_documents WHERE note_id=$1`, [note])).system_blocks_json as Record<string, { entry_ids: string[] }>;
    expect(records[(await blockWith(note, "阈值取")).attrs!.blockId as string]!.entry_ids).toEqual([second]);
    // A source line somebody changed is theirs.
    await edit(note, blocks => JSON.parse(JSON.stringify(blocks).replace("来源：", "来源：评审会；")));
    await organise({ operations: [{ entry_ids: [await say("conclusion", "先不做重排。")], document_id: note, section: "结论", markdown: "先不做重排。" }] });
    expect(await section(note, "结论")).toContain("来源：评审会；");
  });

  it("gives each document its own use, 00 the Project's goal from its Brief, and brings an earlier release's frame up to it without touching a person's", async () => {
    const brief = randomUUID();
    await db.pool.query(`INSERT INTO project_brief_versions (id, space_id, project_id, version, goal, project_status, status, created_at) VALUES ($1,$2,$3,'1','让检索在 200 毫秒内返回。','active','published',now())`, [brief, at.space, at.project]);
    await db.pool.query(`UPDATE projects SET active_brief_version_id=$2 WHERE id=$1`, [at.project, brief]);
    await recall();
    expect(await section(await noteOf("00"), "项目目标")).toContain("让检索在 200 毫秒内返回。");
    const uses = await Promise.all(["00", "01", "02", "90", "10", "11"].map(async slot => section(await noteOf(slot), "使用方式")));
    expect(new Set(uses).size).toBe(6);
    const titles = (await documents()).map(doc => doc.title);
    expect(titles).toContain("10. 召回：全局召回汇总与导读");
    // As the release before named and numbered it: the id, the number and every link stay.
    const lead = await noteOf("10");
    await db.pool.query(`UPDATE space_objects SET title='10. 召回：阶段统领与文档导读' WHERE id=$1`, [lead]);
    await db.pool.query(`UPDATE project_work_doc_documents SET title='10. 召回：阶段统领与文档导读' WHERE note_id=$1`, [lead]).catch(() => undefined);
    await organise({ operations: [about(await say("conclusion", "排序用交叉编码器。"), RANK, "排序用交叉编码器。")] });
    expect(await noteOf("10")).toBe(lead);
    expect((await documents()).find(doc => doc.note_id === lead)!.title).toBe("10. 召回：全局召回汇总与导读");
    expect(await section(await noteOf("00"), "文档索引")).toContain("10. 召回：全局召回汇总与导读");
  });
});

describe("tidying documents as a whole", () => {
  const two = async () => {
    await organise({ operations: [about(await say("conclusion", "召回用 BM25。", { days: 9 }), RECALL, "召回用 BM25。"), about(await say("conclusion", "排序用交叉编码器。", { days: 8 }), RANK, "排序用交叉编码器。")], group_summaries: [{ group: 1, markdown: "先召回后排序。" }] });
    return { a: await noteOf("11"), b: await noteOf("12") };
  };
  const tidy = async (change: object) => organise({ operations: [{ entry_ids: [await say("lesson", `教训 ${randomUUID()}`)], document_id: await noteOf("90"), section: "教训", markdown: "一条教训。" }],
    document_changes: [{ into_document_id: null, new_document_title: null, block_ids: [], reason: "两篇讲同一件事。", confidence: 0.95, ...change }] });

  it("merges with every word, record and link kept: the one left behind says where, keeps its history and is filed as a trace", async () => {
    const { a, b } = await two();
    await edit(b, blocks => [...blocks, { type: "paragraph", attrs: { blockId: randomUUID() }, content: [{ type: "text", text: "人补的一句：至多三层。" }] }]);
    const from = (await entry((await one(`SELECT id FROM project_work_doc_entries WHERE applied_note_id=$1`, [b])).id));
    expect((await tidy({ type: "merge", document_id: b, into_document_id: a })).result).toMatchObject({ restructured: 1 });
    const merged = await textOf(a);
    for (const words of ["召回用 BM25。", "排序用交叉编码器。", "人补的一句：至多三层。"]) expect(merged).toContain(words);
    const left = (await documents()).find(doc => doc.note_id === b)!;
    expect(left).toMatchObject({ status: "deprecated", slot_code: "95" });
    expect(await textOf(b)).toContain("本文内容已并入");
    expect(await entry(from.id)).toMatchObject({ applied_note_id: a });
    expect((await db.pool.query(`SELECT content_json::text AS text FROM note_revisions WHERE note_id=$1`, [b])).rows.map(row => row.text).join()).toContain("至多三层");
    expect((await db.pool.query(`SELECT action, reason FROM project_work_doc_changes WHERE space_id=$1 ORDER BY created_at`, [at.space])).rows).toEqual(expect.arrayContaining([{ action: "merge", reason: "两篇讲同一件事。" }, { action: "deprecate", reason: "两篇讲同一件事。" }]));
    // The group's lead and the index follow in the same write.
    expect(await section(await noteOf("10"), "速览表")).not.toContain("排序模型方案选择");
    expect(await section(await noteOf("00"), "文档索引")).toContain("已废弃：95. 排序");
  });

  it("splits a part out into the same group, each naming the other, and renames without a new number", async () => {
    const { a } = await two();
    const extra = await say("conclusion", "阈值取 0.4，只在短查询生效。");
    await organise({ operations: [{ entry_ids: [extra], document_id: a, section: "阈值", markdown: "阈值取 0.4，只在短查询生效。" }] });
    const block = await blockWith(a, "阈值取 0.4");
    await tidy({ type: "split", document_id: a, new_document_title: "阈值：召回阈值的取值", block_ids: [block.attrs!.blockId] });
    const made = (await documents()).find(doc => doc.title.includes("召回阈值的取值"))!;
    expect(made).toMatchObject({ group_number: 1, status: "active" });
    expect(await textOf(made.note_id)).toContain("阈值取 0.4，只在短查询生效。");
    expect(await textOf(a)).not.toContain("阈值取 0.4，只在短查询生效。");
    expect(await textOf(a)).toContain("这部分内容已拆分到");
    expect(await textOf(made.note_id)).toContain("拆自");
    expect(await entry(extra)).toMatchObject({ applied_note_id: made.note_id });
    await tidy({ type: "rename", document_id: a, new_document_title: "召回：BM25 召回基线与依据" });
    expect((await documents()).find(doc => doc.note_id === a)!.title).toMatch(/^11\. 召回：BM25 召回基线与依据$/u);
  });

  it("leaves everything as it is without confidence, without a reason, for a required document, or for one it was not given", async () => {
    const { a, b } = await two();
    const before = [await textOf(a), await textOf(b)];
    for (const change of [{ type: "merge", document_id: b, into_document_id: a, confidence: 0.8 }, { type: "merge", document_id: b, into_document_id: a, reason: "" }, { type: "deprecate", document_id: await noteOf("00") },
      { type: "merge", document_id: await noteOf("10"), into_document_id: a }, { type: "deprecate", document_id: randomUUID() }, { type: "split", document_id: a, new_document_title: "空：没有这一段", block_ids: [randomUUID()] }]) {
      expect((await tidy(change)).result, JSON.stringify(change)).toMatchObject({ restructured: 0 });
    }
    expect([await textOf(a), await textOf(b)]).toEqual(before);
  });
});

describe("a directory of its own", () => {
  const CONDITIONS = { own_goal: { met: true, evidence: "移动端有自己的交付目标与验收标准。" }, sustained: { met: true, evidence: "后一轮的分片依赖前一轮的索引格式。", refs: [] }, outgrown: { met: true, evidence: "索引、分片与同步在一篇里已无法分清。" } };
  /** One document that several turns wrote into, the later ones on what the earlier said. */
  const long = async (days = [2, 2, 2], size = 300, topic = "移动端") => {
    let note = "";
    for (const [index, ago] of days.entries()) {
      const id = await say("design", index ? `${topic}第 ${index} 轮设计，沿用上一轮的索引格式。` : `${topic}离线检索可用，断网时 200 毫秒内返回。`, { days: ago, topic });
      const markdown = `第 ${index} 轮：${"离线索引分片与同步的设计细节。".repeat(Math.ceil(size / days.length / 15)).slice(0, 3900)}`;
      await organise({ operations: [note ? { entry_ids: [id], document_id: note, section: "设计", markdown } : about(id, `${topic}：离线检索的设计`, markdown, { section: "设计" })] });
      note ||= (await documents()).find(doc => doc.title.endsWith(`${topic}：离线检索的设计`))!.note_id;
    }
    return note;
  };
  const passage = async (note: string, starts: string) => (await blockWith(note, starts)).attrs!.blockId as string;
  /** The answer that asks for the directory, with where each condition is shown. */
  const wanted = async (note: string, over: Record<string, unknown> = {}) => {
    const first = await passage(note, "第 0 轮："), later = await passage(note, "第 1 轮：");
    return { name: "移动端", goal: "移动端离线检索可用。", acceptance: "断网时 200 毫秒内返回。", ...CONDITIONS, own_goal: { ...CONDITIONS.own_goal, refs: [first] }, outgrown: { ...CONDITIONS.outgrown, refs: [first, later] },
      rests_on: [{ ref: later, on_ref: first }], documents: [{ document_id: note, overview: "移动端离线检索单独推进，要点见其目录。" }], confidence: 0.95, ...over };
  };
  const ask = async (collection: object) => organise({ operations: [{ entry_ids: [await say("lesson", `教训 ${randomUUID()}`)], document_id: await noteOf("90"), section: "教训", markdown: "一条教训。" }], new_collection: collection });
  const open = async (note: string, over: Record<string, unknown> = {}) => ask(await wanted(note, over));

  it("opens inside the same Project when all three conditions hold and the records bear them out: same structure, own numbers, both ways linked, the old document kept as an overview", async () => {
    const note = await long();
    const before = (await documents()).find(doc => doc.note_id === note)!;
    expect((await open(note)).result).toMatchObject({ new_directory: "移动端" });
    const [directory] = (await state()).directories as Array<{ id: string; name: string; goal: string; acceptance: string }>;
    expect(directory).toMatchObject({ name: "移动端", goal: "移动端离线检索可用。", acceptance: "断网时 200 毫秒内返回。" });
    const own = await documents(directory!.id);
    expect(own.map(doc => doc.slot_code).sort()).toEqual(["00", "01", "02", "10", "11", "90"]);
    // The old one keeps its id, number and history, and leads on.
    expect((await documents()).find(doc => doc.note_id === note)).toMatchObject({ title: before.title, slot_code: before.slot_code, group_number: before.group_number, status: "active" });
    const overview = await textOf(note);
    expect(overview).toContain("移动端离线检索单独推进，要点见其目录。");
    expect(overview).not.toContain("第 1 轮：");
    expect(overview).toContain(own.find(doc => doc.slot_code === "11")!.note_id);
    const detail = await textOf(await noteOf("11", directory!.id));
    for (const round of ["第 0 轮：", "第 1 轮：", "第 2 轮："]) expect(detail).toContain(round);
    expect(detail).toContain(note);
    expect(await section(await noteOf("00", directory!.id), "项目目标")).toContain("断网时 200 毫秒内返回。");
    expect(await textOf(await noteOf("00"))).toContain("移动端离线检索可用。");
    expect(await textOf(await noteOf("00", directory!.id))).toContain(await noteOf("00"));
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM note_revisions WHERE note_id=$1 AND content_json::text LIKE '%第 1 轮：%'`, [note])).rows[0].n).toBeGreaterThan(0);
    // No Rainver Project was made for it.
    expect((await one(`SELECT count(*)::int AS n FROM projects WHERE space_id=$1`, [at.space])).n).toBe(1);

    // Later work goes to the directory it is about, by its own numbers; the same number in the main documents is another document.
    const mobile = await say("conclusion", "移动端同步间隔取 5 分钟。"), main = await say("conclusion", "服务端缓存取 10 分钟。");
    await organise({ operations: [about(mobile, "同步：移动端同步间隔", "同步间隔取 5 分钟。", { collection_id: directory!.id }), about(main, "缓存：服务端缓存时长", "缓存取 10 分钟。")] });
    expect(await noteOf("12", directory!.id)).not.toBe(await noteOf("12"));
    expect(await textOf(await noteOf("12", directory!.id))).toContain("同步间隔取 5 分钟。");
    expect(await textOf(await noteOf("12"))).toContain("缓存取 10 分钟。");
    // Taking over names it as its own and gives a way in.
    const run = await h.turn({ message: "继续做移动端离线检索。" });
    const context = (await workDocsHandoff(db.pool, at.space, run.id))!.text;
    expect(context).toContain("移动端 / 00. ");
    const zip = await h.app().inject({ method: "GET", url: `/api/v1/projects/${at.project}/work-docs/export` });
    expect(zip.statusCode).toBe(200);
    const files = unzipSync(new Uint8Array(zip.rawPayload)), names = Object.keys(files);
    expect(names.filter(name => name.startsWith("移动端/"))).toHaveLength(7);
    const kept = names.find(name => !name.includes("/") && name.startsWith("11-"))!;
    expect(strFromU8(files[kept]!)).toContain("](./移动端/11-");
  });

  it("does not open on two of the three, nor when the records do not bear them out, nor twice under one name", async () => {
    const note = await long();
    const first = await passage(note, "第 0 轮："), later = await passage(note, "第 1 轮：");
    const refused: Array<[string, Record<string, unknown>]> = [
      ...Object.keys(CONDITIONS).map(key => [key, { [key]: { met: false, evidence: "还不成立。", refs: [first] } }] as [string, Record<string, unknown>]),
      ["no acceptance", { acceptance: "" }], ["unsure", { confidence: 0.5 }],
      ["a figure nobody said", { acceptance: "断网时 50 毫秒内返回。" }],
      ["a goal shown nowhere", { own_goal: { ...CONDITIONS.own_goal, refs: [] } }], ["a passage that is not there", { outgrown: { ...CONDITIONS.outgrown, refs: [randomUUID()] } }],
      ["nothing builds on anything", { rests_on: [] }], ["one turn on itself", { rests_on: [{ ref: first, on_ref: first }] }], ["the earlier on the later", { rests_on: [{ ref: first, on_ref: later }] }],
      ["a document that is not there", { documents: [{ document_id: note, overview: "概述。" }, { document_id: randomUUID(), overview: "概述。" }] }],
    ];
    for (const [why, over] of refused) expect((await open(note, over)).result.new_directory, why).toBeUndefined();
    expect((await state()).directories).toEqual([]);
    const again = await wanted(note);
    expect((await open(note)).result.new_directory).toBe("移动端");
    expect((await ask(again)).result.new_directory).toBeUndefined();
    expect((await state()).directories).toHaveLength(1);
  });

  it("opens on what the work rests on, whether it took one day or many, short or long; much written over many days opens nothing by itself", async () => {
    const much = await long([12, 9, 7, 5, 3], 9000, "桌面端");
    expect((await open(much, { name: "桌面端", rests_on: [] })).result.new_directory).toBeUndefined();
    const day = await long([2, 2], 60);
    expect((await open(day)).result.new_directory).toBe("移动端");
  });

  it("needs the later passage said wholly after the earlier, and every document that moves to show itself what of it no longer fits", async () => {
    const note = await long([4, 2]), other = await long([4, 2], 60, "素材库");
    const first = await passage(note, "第 0 轮："), later = await passage(note, "第 1 轮："), beside = [await passage(other, "第 0 轮："), await passage(other, "第 1 轮：")];
    // The passage it builds on goes on into the time of the later one: which came first of the two cannot be told.
    const more = await say("design", "移动端离线检索补充说明。", { topic: "移动端" });
    await db.pool.query(`UPDATE project_work_doc_documents SET system_blocks_json=jsonb_set(system_blocks_json, ARRAY[$2::text,'entry_ids'], system_blocks_json->$2->'entry_ids' || to_jsonb($3::text)) WHERE note_id=$1`, [note, first, more]);
    expect((await open(note)).result.new_directory).toBeUndefined();
    await db.pool.query(`UPDATE project_work_doc_entries SET source_occurred_at=now() - interval '3 days' WHERE id=$1`, [more]);
    // Said at the very same moment is not after it.
    const at_ = (await one(`SELECT source_occurred_at FROM project_work_doc_entries WHERE id=(SELECT system_blocks_json->$2->'entry_ids'->>0 FROM project_work_doc_documents WHERE note_id=$1)`, [note, later])).source_occurred_at;
    await db.pool.query(`UPDATE project_work_doc_entries SET source_occurred_at=$2 WHERE id=$1`, [more, at_]);
    expect((await open(note)).result.new_directory).toBeUndefined();
    await db.pool.query(`UPDATE project_work_doc_entries SET source_occurred_at=now() - interval '3 days' WHERE id=$1`, [more]);
    // A second document that only stands in the chain of what builds on what has not been shown to be too much.
    const both = { rests_on: [{ ref: later, on_ref: first }, { ref: beside[1], on_ref: beside[0] }], documents: [note, other].map(id => ({ document_id: id, overview: "单独推进。" })) };
    expect((await open(note, both)).result.new_directory).toBeUndefined();
    expect((await open(note, { ...both, outgrown: { ...CONDITIONS.outgrown, refs: [first, beside[0]] } })).result.new_directory).toBe("移动端");
  });

  it("carries the groups over as they stood, builds one on another only where it did, and takes the name as given", async () => {
    const note = await long([2, 2]);
    // The first group ended on its grounds; the second runs beside it, the third used the first. The numbers of an older Project stay readable.
    const closing = { core_conclusions: "索引格式已定。", open_questions: "无碍后续。", next_depends: "分片要用索引格式。", lead_ready: "统领可接手。", entry_ids: [], at: new Date().toISOString() };
    const groups = [{ number: 1, title: "格式", status: "closed", basis: "process", mode: "expand", closing }, { number: 2, title: "素材", status: "open", depends_on: [], basis: "content" }, { number: 3, title: "分片", status: "closed", depends_on: [1] }, { number: 12, title: "旧十二", status: "open" }];
    const others: string[] = [];
    for (const topic of ["素材库", "分片策略", "同步协议"]) others.push(await long([2, 2], 60, topic));
    const place = async (id: string, group: number) => db.pool.query(`UPDATE project_work_doc_documents SET group_number=$2, slot_code=$3 WHERE note_id=$1`, [id, group, `${group}5`]);
    await place(others[0]!, 2); await place(others[1]!, 3); await place(others[2]!, 12);
    await db.pool.query(`UPDATE project_work_doc_settings SET groups_json=$2::jsonb WHERE project_id=$1`, [at.project, JSON.stringify(groups)]);
    const asked = await wanted(note), all = [note, ...others];
    const ids = await Promise.all(all.map(async id => ({ first: await passage(id, "第 0 轮："), later: await passage(id, "第 1 轮：") })));
    const { result } = await ask({ ...asked, name: "离线：2.0 (Beta)", rests_on: ids.map(item => ({ ref: item.later, on_ref: item.first })), outgrown: { ...CONDITIONS.outgrown, refs: ids.map(item => item.first) }, documents: all.map(id => ({ document_id: id, overview: "单独推进。" })) });
    expect(result.new_directory).toBe("离线 2.0 (Beta)");
    const kept = (await one(`SELECT groups_json FROM project_work_doc_collections WHERE space_id=$1`, [at.space])).groups_json;
    expect(kept).toEqual([
      { ...groups[0], number: 1, depends_on: [] }, { ...groups[1], number: 2 }, { ...groups[2], number: 3, depends_on: [1] }, { ...groups[3], number: 4, depends_on: [3] },
    ]);
  });
});

describe("a dated piece no longer in use", () => {
  it("keeps the day it is of in its title and its record", async () => {
    const id = await say("conclusion", "评审认为召回需要复核。");
    await organise({ operations: [about(id, "251203-评审：第一轮评审意见汇总", "召回需要复核。")] });
    const doc = (await documents()).find(item => item.title.startsWith("251203-"))!;
    await organise({ operations: [{ entry_ids: [await say("lesson", "教训一条。")], document_id: await noteOf("90"), section: "教训", markdown: "一条教训。" }],
      document_changes: [{ type: "deprecate", document_id: doc.note_id, into_document_id: null, new_document_title: null, block_ids: [], reason: "已被第二轮评审取代。", confidence: 0.95 }] });
    expect((await documents()).find(item => item.note_id === doc.note_id)).toMatchObject({ slot_code: "95", status: "deprecated", title: "95. 评审：251203 第一轮评审意见汇总" });
    expect((await one(`SELECT detail_json FROM project_work_doc_changes WHERE note_id=$1 AND action='deprecate'`, [doc.note_id])).detail_json).toMatchObject({ date: "251203", from: "251203-评审：第一轮评审意见汇总" });
  });
});

describe("what a person writes while the organiser works", () => {
  it("is not overwritten, and the new record goes beside it", async () => {
    await recall();
    const note = await noteOf("11"), block = await blockWith(note, "召回用 BM25。");
    const id = await say("conclusion", "召回改用混合检索。");
    await organise({ operations: [{ type: "update", entry_ids: [id], document_id: note, section: "结论", markdown: "召回改用混合检索。", block_ids: [block.attrs!.blockId] }] },
      () => edit(note, blocks => blocks.map(item => pmBlockText(item) === "召回用 BM25。" ? { ...item, content: [{ type: "text", text: "人同时改成：召回用 BM25，阈值待定。" }] } : item)));
    const text = await textOf(note);
    expect(text).toContain("人同时改成：召回用 BM25，阈值待定。");
    expect(text).toContain("召回改用混合检索。");
  });
});
