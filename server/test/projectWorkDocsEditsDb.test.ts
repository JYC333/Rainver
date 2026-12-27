import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { workDocsHarness } from "./support/workDocsHarness.js";
import { editWorkDocs, settleWorkDocEntry } from "../src/modules/projectWorkDocs/agentEdits.js";
import { readWorkDocs } from "../src/modules/projectWorkDocs/agentTools.js";
import { runWorkDocsUpkeep } from "../src/modules/projectWorkDocs/upkeep.js";

/** Documents an Agent writes because the person named them, answers it records, and what the background brings up to date. */
const db = useTestDatabase(import.meta.filename, { max: 6 });
const h = workDocsHarness(db);
const { at, one, organise, say, turn, state, member, mailbox, readMail, taint, noteOf, textOf, section, documents, entry, edit, ok, shared, inShared } = h;
beforeEach(h.setup);
afterEach(h.teardown);

type Run = Awaited<ReturnType<typeof turn>>;
const act = (run: Run, input: object, key: string | null = randomUUID()) => editWorkDocs(db.pool, run, input, key) as Promise<Record<string, any>>;
const read = (run: Run, input: object = {}) => readWorkDocs(db.pool, run, input) as Promise<Record<string, any>>;
const versionOf = async (note: string) => (await one(`SELECT version FROM notes WHERE object_id=$1`, [note])).version as number;
/** Group 1 with 11, 12 and 13, as organised. */
const three = async () => {
  await ok("POST", "/structure");
  const run = await turn({ message: "把三份材料各写一篇" });
  for (const [title, text] of [["召回：召回基线方案选择", "召回用 BM25。"], ["排序：排序模型方案选择", "排序用交叉编码。"], ["评测：离线评测方法选择", "评测看 nDCG。"]]) {
    expect(await act(run, { operation: "write", new_title: title, group_number: 1, mode: "replace", text: `## 结论\n\n${text}` })).toMatchObject({ ok: true, created: true });
  }
  return run;
};

describe("writing exactly the documents the person named", () => {
  it("reads 00, 11, 12 and 13 and writes the whole of 10 at once, linked to them; asked twice it is one change", async () => {
    await three();
    const run = await turn({ message: "读 00、11、12、13，汇成 10" });
    const given = await read(run, { documents: ["00", "11", "12", "13"] });
    expect(given.documents.map((doc: any) => doc.title.slice(0, 2))).toEqual(["00", "11", "12", "13"]);
    expect(given.documents.map((doc: any) => doc.text).join("\n")).toMatch(/BM25[\s\S]*交叉编码[\s\S]*nDCG/);
    const lead = (await read(run, { documents: ["10"] })).documents[0];
    const text = `三篇合起来：召回用 BM25，排序用交叉编码，评测看 nDCG。\n\n${"逐条依据写在下面，全文保留。".repeat(700)}\n\n末段：下一步做线上对照。`;
    const input = { operation: "write", document: "10", mode: "replace", text, based_on: ["11", "12", "13"], expected_version: lead.version };
    const first = await act(run, input, "one");
    expect(first).toMatchObject({ ok: true, section: "综述", chars: text.length });
    const written = await textOf(await noteOf("10"));
    expect(written).toContain("末段：下一步做线上对照。");
    expect(written.split("逐条依据写在下面，全文保留。")).toHaveLength(701);
    // The system's own guide and overview stand beside it, and it names what it was written from.
    expect(await section(await noteOf("10"), "导读")).toContain("11.");
    expect(await section(await noteOf("10"), "综述")).toMatch(/来源：按要求整理.*11\..*12\..*13\./);
    const version = await versionOf(await noteOf("10"));
    expect(await act(run, input, "one")).toMatchObject({ ok: true, already_done: true });
    expect(await versionOf(await noteOf("10"))).toBe(version);
    // The Note's own history holds the text before, one version per change.
    const history = (await db.pool.query(`SELECT source, created_by_run_id AS run_id FROM note_revisions WHERE note_id=$1 ORDER BY version`, [await noteOf("10")])).rows;
    expect(history.at(-1)).toBeDefined();
    expect(history.some(row => row.source.startsWith("ai_") && row.run_id === run.id)).toBe(true);
  });

  it("never picks between documents, never crosses into another directory, and says which there are", async () => {
    const run = await three();
    expect(await act(run, { operation: "open_directory", name: "评测平台", goal: "做一个独立可用的评测平台", acceptance: "三个团队都接入", documents: ["13"] })).toMatchObject({ ok: true, directory: "评测平台", moved: [expect.stringContaining("评测")] });
    const here = await act(run, { operation: "write", document: "11", mode: "append", text: "主目录补充。" });
    const there = await act(run, { operation: "write", document: "11", directory: "评测平台", mode: "append", text: "目录内补充。" });
    expect(here.document_id).not.toBe(there.document_id);
    expect([await textOf(here.document_id), await textOf(there.document_id)]).toEqual([expect.not.stringContaining("目录内补充"), expect.stringContaining("目录内补充")]);
    // What moved kept its number and name in the main directory, as the way there.
    expect(await textOf(await noteOf("13"))).toContain("完整内容、后续进展与依据见");
    expect(await textOf(there.document_id)).toMatch(/nDCG[\s\S]*|概述与原编号见/);
    expect(await act(run, { operation: "write", document: "方案选择", mode: "append", text: "x 补充" })).toMatchObject({ ok: false, reason: "document_ambiguous", candidates: [expect.any(Object), expect.any(Object)] });
    expect(await act(run, { operation: "write", document: "47", mode: "append", text: "补充" })).toMatchObject({ ok: false, reason: "document_not_found" });
    expect(await act(run, { operation: "write", document: "11", directory: "没有的目录", mode: "append", text: "补充" })).toMatchObject({ ok: false, reason: "directory_not_found", directories: ["评测平台"] });
    // An exact id does not reach past the directory named with it, nor a date that is no day.
    expect(await act(run, { operation: "write", document: here.document_id, directory: "评测平台", mode: "append", text: "补充" })).toMatchObject({ ok: false, reason: "document_elsewhere" });
    expect(await act(run, { operation: "write", new_title: "260231-评审：第一轮评审意见汇总", mode: "append", text: "补充" })).toMatchObject({ ok: false, reason: "invalid_title" });
    // A name that is there already is not a new document.
    expect(await act(run, { operation: "write", new_title: "召回：召回基线方案选择", mode: "replace", text: "另写一份" })).toMatchObject({ ok: false, reason: "title_taken" });
    expect(await textOf(await noteOf("11"))).toContain("召回用 BM25。");
  });

  it("an id of another directory than the one named is refused, also with a title for a new document, and leaves nothing behind", async () => {
    const run = await three();
    expect(await act(run, { operation: "open_directory", name: "评测平台", goal: "做一个独立可用的评测平台", acceptance: "三个团队都接入", documents: ["13"] })).toMatchObject({ ok: true });
    const here = await noteOf("11"), there = (await act(run, { operation: "write", document: "11", directory: "评测平台", mode: "append", text: "目录内补充。" })).document_id as string;
    const stored = async () => one(`SELECT (SELECT json_agg(json_build_array(n.object_id, n.version, so.title) ORDER BY n.object_id) FROM notes n JOIN space_objects so ON so.id=n.object_id WHERE n.space_id=$1) AS notes,
      (SELECT json_agg(json_build_array(note_id, slot_code, system_blocks_json::text) ORDER BY note_id) FROM project_work_doc_documents WHERE space_id=$1) AS documents,
      (SELECT count(*) FROM project_work_doc_changes WHERE space_id=$1) AS changes, (SELECT groups_json::text FROM project_work_doc_settings WHERE space_id=$1) AS groups,
      (SELECT count(*) FROM note_collections WHERE space_id=$1) AS folders, (SELECT count(*) FROM note_revisions WHERE space_id=$1) AS revisions`, [at.space]);
    const before = await stored();
    for (const [document, directory] of [[here, "评测平台"], [there, "主目录"]]) for (const new_title of [undefined, "接入：各团队接入步骤说明"]) for (const mode of ["append", "replace"]) {
      expect(await act(run, { operation: "write", document, directory, mode, text: "不该写入。", ...(new_title ? { new_title } : {}) })).toMatchObject({ ok: false, reason: "document_elsewhere", candidates: [{ document_id: document }] });
    }
    expect(await read(run, { documents: [here], directory: "评测平台" })).toMatchObject({ document: null, not_found: [{ reason: "document_elsewhere", candidates: [{ document_id: here }] }] });
    expect(await stored()).toEqual(before);
    // The same id with its own directory, or none, is written; a new document is made where it is asked for.
    expect(await act(run, { operation: "write", document: there, directory: "评测平台", mode: "append", text: "本目录补充。", new_title: "接入：各团队接入步骤说明" })).toMatchObject({ ok: true, document_id: there, created: false });
    expect(await act(run, { operation: "write", document: here, mode: "append", text: "主目录补充。" })).toMatchObject({ ok: true, document_id: here });
    const made = await act(run, { operation: "write", document: "接入", directory: "评测平台", new_title: "接入：各团队接入步骤说明", mode: "append", text: "先接入召回。" });
    expect(made).toMatchObject({ ok: true, created: true });
    expect(await textOf(made.document_id)).toContain("先接入召回。");
  });

  it("does not write over what somebody changed since it was read, nor what the system keeps up", async () => {
    await three();
    const run = await turn({}), note = await noteOf("11"), seen = await versionOf(note);
    await edit(note, blocks => [...blocks, { type: "paragraph", content: [{ type: "text", text: "人工补充的一句。" }] }]);
    expect(await act(run, { operation: "write", document: "11", mode: "replace", text: "全新内容" })).toMatchObject({ ok: false, reason: "version_required" });
    expect(await act(run, { operation: "write", document: "11", mode: "replace", text: "全新内容", expected_version: seen })).toMatchObject({ ok: false, reason: "changed_since_read" });
    expect(await textOf(note)).toContain("人工补充的一句。");
    expect(await act(run, { operation: "write", document: "00", mode: "replace_section", section: "文档索引", text: "手写索引", expected_version: await versionOf(await noteOf("00")) })).toMatchObject({ ok: false, reason: "section_kept_by_system" });
    expect(await act(run, { operation: "write", document: "11", mode: "replace_section", section: "结论", text: "召回改用混合检索。", expected_version: await versionOf(note) })).toMatchObject({ ok: true });
    expect(await section(note, "结论")).toContain("召回改用混合检索。");
    expect(await section(note, "结论")).not.toContain("BM25");
  });

  it("renames, merges, splits and deprecates by name; words, links and history stay", async () => {
    const run = await three(), recall = await noteOf("11"), rank = await noteOf("12");
    expect(await act(run, { operation: "rename", document: "排序", new_title: "重排：重排模型方案选择" })).toMatchObject({ ok: true, title: "12. 重排：重排模型方案选择", document_id: rank });
    await act(run, { operation: "write", document: "11", mode: "append", section: "数据", text: "语料共 12 万条。" });
    const split = await act(run, { operation: "split", document: "11", sections: ["数据"], new_title: "语料：语料构成与规模" });
    expect(split).toMatchObject({ ok: true, split_from: expect.stringContaining("召回") });
    expect(await textOf(split.document_id)).toContain("语料共 12 万条。");
    expect(await textOf(recall)).not.toContain("语料共 12 万条。");
    expect(await act(run, { operation: "merge", documents: ["12"], into: "11" })).toMatchObject({ ok: true, merged: [expect.stringContaining("重排")] });
    expect(await textOf(recall)).toContain("排序用交叉编码。");
    const trace = (await documents()).find(doc => doc.note_id === rank)!;
    expect(trace).toMatchObject({ status: "deprecated" });
    expect(Number(trace.slot_code)).toBeGreaterThanOrEqual(95);
    expect(await act(run, { operation: "deprecate", document: "00" })).toMatchObject({ ok: false, reason: "document_required" });
    expect(await section(await noteOf("00"), "文档索引")).toContain("语料");
  });
});

describe("who may have it written, and what may not be", () => {
  it("needs the person's own attended turn and their write access", async () => {
    await three();
    const reader = await member("reader"), nightly = await turn({});
    await db.pool.query(`UPDATE runs SET trigger_origin='automation' WHERE id=$1`, [nightly.id]);
    const input = { operation: "write", document: "11", mode: "append", text: "补充一句。" };
    expect(await act({ ...nightly, trigger_origin: "automation" } as Run, input)).toMatchObject({ ok: false, reason: "unattended_origin" });
    expect(await act(await turn({ user: reader }), input)).toMatchObject({ ok: false, reason: "not_writer" });
    await ok("PATCH", "/settings", { expected_revision: (await state()).settings.revision, enabled: false });
    expect(await act(await turn({}), input)).toMatchObject({ ok: false, reason: "disabled" });
    expect(await textOf(await noteOf("11"))).not.toContain("补充一句");
  });

  it("puts the person's own chat there because they asked, never unshared mail or another person's content; what rests on neither is written", async () => {
    await three();
    const other = await member(), box = await mailbox();
    const run = await turn({ message: "把付款分三期写进 11" });
    await readMail(run.id, box);
    const write = (text: string, by = run) => act(by, { operation: "write", document: "11", mode: "append", text });
    expect(await write("对方在信里接受了九月交付。")).toMatchObject({ ok: false, reason: "mail_not_shared", message: expect.stringContaining("Connectors") });
    expect(await write("付款分三期。")).toMatchObject({ ok: true });
    const theirs = await turn({ message: "整理一下" });
    await taint(theirs.id, { ordinary_source_owner_user_ids: [other], ordinary_owner_user_ids: [other], non_instructing_owner_user_ids: [other] });
    expect(await write("对方估算三周。", theirs)).toMatchObject({ ok: false, reason: "private_source" });
    const mine = await turn({ message: "按我的笔记写" });
    await taint(mine.id, { ordinary_source_owner_user_ids: [at.owner] });
    expect(await write("笔记里的估算是两周。", mine)).toMatchObject({ ok: true });
    const text = await textOf(await noteOf("11"));
    expect(text).toMatch(/付款分三期。[\s\S]*两周/);
    expect(text).not.toMatch(/九月|三周/);
  });

  it("holds what is written from the only reader's own mail, and moving words out of a held document holds where they go", async () => {
    await three();
    const box = await mailbox(), run = await turn({ message: "把信里的价格写成一篇" });
    await readMail(run.id, box);
    const quote = await act(run, { operation: "write", new_title: "报价：供应商报价比较", group_number: 1, mode: "replace", text: "每吨 4200 元。" });
    expect(quote).toMatchObject({ ok: true, only_the_person_reads_it: expect.any(String) });
    const plain = await turn({ message: "把报价并进召回" });
    expect(await act(plain, { operation: "merge", documents: ["报价"], into: "11" })).toMatchObject({ ok: true });
    const joined = await member(), theirs = await state(joined);
    expect(JSON.stringify(theirs.documents)).not.toMatch(/报价|11\. 召回/);
    expect(theirs.documents.map((doc: any) => doc.slot_code)).toContain("12");
  });
});

describe("a record whose place was not settled", () => {
  it("goes where the person answers, in their words, or is dropped; the answer is taken once", async () => {
    await three();
    const id = await say("conclusion", "首批 40 台还是 60 台没有说清。"), other = await say("conclusion", "可能换供应商。");
    await organise({ operations: [
      { type: "confirm", entry_ids: [id], document_id: await noteOf("11"), section: "结论", markdown: "首批 40 台。", question: "首批数量是 40 还是 60？", affects_next: true, confidence: 0.4 },
      { type: "confirm", entry_ids: [other], document_id: await noteOf("12"), section: "结论", markdown: "换供应商。", question: "真的要换吗？", affects_next: false, confidence: 0.3 }] });
    expect(await entry(id)).toMatchObject({ status: "unplaced" });
    // Nobody is notified and no Task comes of it.
    expect((await one(`SELECT count(*)::int AS n FROM tasks WHERE space_id=$1`, [at.space])).n).toBe(0);
    const run = await turn({ message: "首批 60 台，写到评测那篇；供应商不换。" });
    expect(await settleWorkDocEntry(db.pool, run, { entry_id: id, decision: "place", document: "13", section: "结论", text: "首批 60 台。" }, null)).toMatchObject({ ok: true, title: expect.stringContaining("13.") });
    expect(await section(await noteOf("13"), "结论")).toContain("首批 60 台。");
    expect(await settleWorkDocEntry(db.pool, run, { entry_id: id, decision: "place", document: "13" }, null)).toMatchObject({ ok: true, already_done: true });
    expect(await settleWorkDocEntry(db.pool, run, { entry_id: other, decision: "discard" }, null)).toMatchObject({ ok: true, dropped: true });
    expect(await textOf(await noteOf("12"))).not.toContain("换供应商");
    expect(await settleWorkDocEntry(db.pool, run, { entry_id: randomUUID(), decision: "discard" }, null)).toMatchObject({ ok: false, reason: "entry_not_found" });
  });
});

describe("upkeep without anything new", () => {
  it("asks for a synthesis that predates its documents as the last organisation's turn, once in a while, and only where a person had it organised", async () => {
    await three();
    // Nobody ever had this Project organised by a model: nothing is started.
    await runWorkDocsUpkeep(db.pool);
    expect((await one(`SELECT count(*)::int AS n FROM project_work_doc_jobs WHERE space_id=$1`, [at.space])).n).toBe(0);
    await organise({ operations: [{ entry_ids: [await say("conclusion", "评测加一项延迟。")], document_id: await noteOf("13"), section: "结论", markdown: "评测加一项延迟。" }] });
    await act(await turn({}), { operation: "write", document: "11", mode: "append", text: "召回加一路向量。" });
    await db.pool.query(`UPDATE project_work_doc_settings SET upkeep_checked_at=NULL WHERE space_id=$1`, [at.space]);
    expect(await runWorkDocsUpkeep(db.pool)).toBe(1);
    const job = await one(`SELECT j.trigger, j.entry_count, r.trigger_origin, r.parent_run_id, r.instruction FROM project_work_doc_jobs j JOIN runs r ON r.id=j.run_id WHERE j.space_id=$1 ORDER BY j.created_at DESC LIMIT 1`, [at.space]);
    expect(job).toMatchObject({ trigger: "upkeep", entry_count: 0, trigger_origin: "system", parent_run_id: expect.any(String) });
    expect(JSON.parse(job.instruction)).toMatchObject({ entries: [], summaries_due: [{ group: 1 }] });
    // Looked at just now: the next tick leaves it alone.
    expect(await runWorkDocsUpkeep(db.pool)).toBe(0);
  });

  it("says who is missing when the last requester may no longer write, and spends as nobody else", async () => {
    await three();
    const other = await member();
    await organise({ operations: [{ entry_ids: [await say("conclusion", "评测加一项延迟。", { run: await inShared(await shared()) })], document_id: await noteOf("13"), section: "结论", markdown: "评测加一项延迟。" }] });
    await db.pool.query(`UPDATE project_work_doc_jobs SET requested_by_user_id=$2 WHERE space_id=$1`, [at.space, other]);
    await db.pool.query(`UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2`, [at.project, other]);
    const look = async () => { await db.pool.query(`UPDATE project_work_doc_settings SET upkeep_checked_at=NULL WHERE space_id=$1`, [at.space]); await runWorkDocsUpkeep(db.pool); return (await state()).settings.recovery; };
    const jobs = async () => (await one(`SELECT count(*)::int AS n FROM project_work_doc_jobs WHERE space_id=$1`, [at.space])).n;
    const before = await jobs();
    expect(await look()).toMatchObject({ state: "stopped", reason: "not_allowed" });
    expect(await jobs()).toBe(before);
    // Somebody who may write asks: it goes on as theirs, and the reason is gone.
    expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    expect((await state()).settings.recovery).toBeNull();
  });
});
