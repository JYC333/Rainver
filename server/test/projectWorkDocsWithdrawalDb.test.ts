import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { confidentialWorkDocs } from "../src/modules/projectWorkDocs/confidential.js";
import { captureWorkDocEntries, readWorkDocs } from "../src/modules/projectWorkDocs/agentTools.js";
import { editWorkDocs } from "../src/modules/projectWorkDocs/agentEdits.js";
import { liftConfidentialMark } from "../src/modules/projectWorkDocs/confidential.js";
import { runWorkDocsUpkeep } from "../src/modules/projectWorkDocs/upkeep.js";
import { withdrawnSince } from "../src/modules/projectWorkDocs/withdrawal.js";
import { holdDocuments } from "../src/modules/projectWorkDocs/documentSources.js";
import { withNoteWrites } from "../src/modules/knowledge/noteWriter.js";
import { workDocsHarness } from "./support/workDocsHarness.js";

/** What a person calls confidential after it was recorded: followed wherever the server recorded it went, on real PostgreSQL. */
const db = useTestDatabase(import.meta.filename, { max: 6 });
const h = workDocsHarness(db);
const { at, one, organise, state, member, mailbox, consent, readMail, taint, ok, documents, message, noteOf, textOf, blockWith, edit, shared, inShared, turn } = h;
beforeEach(h.setup);
afterEach(h.teardown);

type Run = Awaited<ReturnType<typeof turn>>;
const capture = (run: Run, ...summaries: string[]) => captureWorkDocEntries(db.pool, run, { entries: summaries.map(summary => ({ kind: "rationale" as const, summary })) }, null) as Promise<Record<string, any>>;
const mark = (run: Run, input: object) => confidentialWorkDocs(db.pool, run, { operation: "mark", ...input }, null) as Promise<Record<string, any>>;
const write = (run: Run, input: object) => editWorkDocs(db.pool, run, input, null) as Promise<Record<string, any>>;
const entries = async () => (await db.pool.query(`SELECT id, summary, audience, status, restriction FROM project_work_doc_entries WHERE space_id=$1 ORDER BY created_at, id`, [at.space])).rows;
const entryOf = async (summary: string) => (await entries()).find(row => row.summary === summary)!;
/** Everything a reader of the documents sees now. */
const everything = async (reader: string) => {
  const docs = (await db.pool.query(`SELECT note_id FROM project_work_doc_documents WHERE space_id=$1`, [at.space])).rows;
  return `${(await Promise.all(docs.map(doc => textOf(doc.note_id)))).join("\n")}\n${JSON.stringify(await state(reader))}`;
};
const title = "合同：合同条款与价格";
/** The figure, and not digits of an id. */
const PRICE = /(?<![\da-f.-])380(?![\da-f-])/;

/** 「底价」 said in one conversation and organised with other facts, a synthesis over it, a document written from it. */
async function spread() {
  const reader = await member(), session = await shared();
  await message(session, "user", "底价是 380 万。付款分两期。验收人选定小组轮值。");
  const run = await inShared(session);
  await capture(run, "底价是 380 万。", "付款分两期。", "验收人选定小组轮值。");
  const [price, pay, who] = await entries();
  await organise({
    operations: [
      { entry_ids: [price.id], new_document_title: title, section: "价格", markdown: "底价是 380 万。" },
      { entry_ids: [price.id, pay.id], new_document_title: title, section: "付款", markdown: "底价 380 万，付款分两期。" },
      { entry_ids: [who.id], new_document_title: title, section: "验收", markdown: "验收人选定小组轮值。" },
    ],
    group_summaries: [{ collection_id: null, group: 1, markdown: "合同谈到底价 380 万，验收人轮值。" }],
    gists: [{ document_id: null, new_document_title: title, text: "底价 380 万与付款、验收" }],
  });
  return { reader, session, run, note: await noteOf("11"), lead: await noteOf("10") };
}

describe("taking back what was already recorded", () => {
  it("follows it into the synthesis, the overview, a document written from it and a record made where that was read; the rest stays or is written again", async () => {
    const { reader: member_, run, note, lead } = await spread();
    expect(await textOf(lead)).toMatch(PRICE);
    // Another conversation is given the document, writes a second one from it, and records something from it and something of its own.
    const elsewhere = await shared(), reader = await inShared(elsewhere);
    expect(await readWorkDocs(db.pool, reader, { document_id: note })).toMatchObject({ document: { document_id: note } });
    const made = await write(reader, { operation: "write", new_title: "谈判：谈判口径与分工", mode: "append", text: "对外口径：不低于 380 万。\n\n会前先对一遍分工。", based_on: [note] });
    expect(made).toMatchObject({ ok: true });
    expect(await capture(reader, "谈判时不低于 380 万。")).toMatchObject({ audience: "project" });
    await message(elsewhere, "user", "召回基线用 BM25。");
    await capture(await inShared(elsewhere), "召回基线用 BM25。");
    // A third one writes from the second: two documents away from where it was said.
    const third = await shared(), far = await inShared(third);
    await readWorkDocs(db.pool, far, { document_id: made.document_id });
    const last = await write(far, { operation: "write", new_title: "日程：谈判日程与提醒", mode: "append", text: "周五前确认 380 万这条线。\n\n周五下午开会。", based_on: [made.document_id] });
    expect(await everything(member_)).toMatch(PRICE);

    const marked = await mark(run, { scope: "excerpt", excerpt: "底价是 380 万" });
    expect(marked).toMatchObject({ ok: true, history: expect.any(String) });
    expect(marked).not.toHaveProperty("still_in_documents");
    // Written from an affected document without visibly saying it: named to look at, not claimed either way.
    expect(marked.written_from_it.documents).toEqual([expect.stringContaining("谈判口径"), expect.stringContaining("谈判日程")]);
    const now = await everything(member_);
    expect(now).not.toMatch(PRICE);
    for (const kept of ["验收人选定小组轮值。", "会前先对一遍分工。", "周五下午开会。"]) expect(now).toContain(kept);
    expect(await textOf(last.document_id)).toContain("周五下午开会。");
    // One that stood in the same passage is not lost: it waits to be written again without it.
    expect(await entryOf("付款分两期。")).toMatchObject({ audience: "project", status: "pending" });
    expect(await entryOf("底价是 380 万。")).toMatchObject({ audience: "private", restriction: "confidential" });
    expect(await entryOf("谈判时不低于 380 万。")).toMatchObject({ audience: "private", restriction: "confidential" });
    expect(await entryOf("召回基线用 BM25。")).toMatchObject({ audience: "project" });
    // A document's own history is not touched, and a session that had the passage does not go on with it.
    expect((await one(`SELECT string_agg(content_json::text,'') AS all_text FROM note_revisions WHERE note_id=$1`, [note])).all_text).toMatch(PRICE);
    expect(await withdrawnSince(db.pool, at.space, [reader.id])).toBe(true);
    expect(await withdrawnSince(db.pool, at.space, [run.id])).toBe(false);
    // What is said there later from what it had been given stays back; what is not, is recorded.
    expect(await capture(await inShared(elsewhere), "别忘了 380 万这条线。")).toMatchObject({ audience: "private", restriction: "confidential" });
    expect(await capture(await inShared(elsewhere), "排序先不动。")).toMatchObject({ audience: "project" });
  });

  it("leaves a passage somebody edited and says where, and never says it is gone", async () => {
    const { run, note } = await spread();
    const block = await blockWith(note, "底价是 380 万。");
    await edit(note, blocks => blocks.map(item => item.attrs?.blockId === block.attrs?.blockId ? { ...item, content: [{ type: "text", text: "底价是 380 万，已和法务核对。" }] } : item));
    const marked = await mark(run, { scope: "excerpt", excerpt: "底价是 380 万" });
    expect(marked.still_in_documents).toMatchObject({ documents: [expect.stringContaining("合同")] });
    expect(await textOf(note)).toContain("底价是 380 万，已和法务核对。");
    expect(await textOf(note)).not.toContain("底价 380 万，付款分两期");
  });

  it("an organisation under way that had read it writes nothing of it", async () => {
    const { reader, run, session, note } = await spread();
    await message(session, "user", "交付走灰度。");
    await capture(await inShared(session), "交付走灰度。");
    const fresh = await entryOf("交付走灰度。");
    await expect(organise({ operations: [{ entry_ids: [fresh.id], document_id: note, section: "交付", markdown: "交付走灰度，底价仍是 380 万。" }] }, () => mark(run, { scope: "excerpt", excerpt: "底价是 380 万" }))).rejects.toThrow();
    expect(await everything(reader)).not.toMatch(PRICE);
    expect(await entryOf("交付走灰度。")).toMatchObject({ audience: "project", status: "pending" });
  });
});

describe("what a mark covers afterwards", () => {
  it("another member's unrelated words are recorded, whoever's mark it is; the same matter in other words is not", async () => {
    const other = await member(), session = await shared();
    await message(session, "user", "底价是 380 万。");
    const run = await inShared(session);
    await mark(run, { scope: "excerpt", excerpt: "底价是 380 万" });
    await message(session, "user", "项目文档下周补目录，API 说明 2026 年再写。", other);
    expect(await capture(await inShared(session, other), "项目文档下周补目录。")).toMatchObject({ audience: "project" });
    expect(await capture(await inShared(session, other), "API 说明 2026 年再写。")).toMatchObject({ audience: "project" });
    await message(session, "user", "那三百八十万就别再提了。", other);
    expect(await capture(await inShared(session, other), "三百八十万别再提。")).toMatchObject({ audience: "private", restriction: "confidential" });
    // An answer given after it cannot be told apart from it.
    await message(session, "assistant", "建议把价格谈判推到年底。");
    expect(await capture(await inShared(session), "价格谈判推到年底。")).toMatchObject({ audience: "private", restriction: "confidential" });
  });

  it("the same mail read in another conversation is as confidential there; ordinary words beside it are recorded", async () => {
    const other = await member(), box = await mailbox();
    await consent(at.owner, box.connection, "project_results");
    const first = await shared(), second = await shared();
    const run = await inShared(first), again = await inShared(second);
    await readMail(run.id, box, "mail-1");
    await readMail(again.id, box, "mail-1");
    expect(await capture(again, "对方预算十八万。")).toMatchObject({ audience: "project" });
    expect(await mark(run, { scope: "mail", mail_id: "mail-1" })).toMatchObject({ ok: true, withdrawn_records: 1 });
    expect(await entryOf("对方预算十八万。")).toMatchObject({ audience: "private", restriction: "confidential" });
    // The mail's text is not here to compare with: an amount nobody had named before it is not told apart, a plain sentence is.
    for (const [said, audience] of [["预算18万。", "private"], ["验收人选定小组轮值。", "project"], ["用 API 更新项目文档。", "project"]] as const) {
      await message(second, "user", said, other);
      expect(await capture(await inShared(second, other), said), said).toMatchObject({ audience });
    }
    // Another mail of the same mailbox, in a conversation that never read this one, is not touched.
    const third = await inShared(await shared());
    await readMail(third.id, box, "mail-2");
    expect(await capture(third, "对方预算二十万。")).toMatchObject({ audience: "project" });
  });

  it("a conversation that copied from a marked one is held only for what it takes from it", async () => {
    await member();
    const source = await shared(), copy = await shared();
    await message(source, "user", "我们打算收购甲公司的检索团队。");
    const copied = await message(copy, "user", "（引用）");
    await db.pool.query(`UPDATE messages SET role='system', metadata_json=$2::jsonb WHERE id=$1`, [copied, JSON.stringify({ room_display: "reference", reference: { kind: "thread", source_id: source } })]);
    await message(copy, "user", "召回基线用 BM25。");
    await message(copy, "user", "收购甲公司的事先放放。");
    await mark(await inShared(source), { scope: "conversation" });
    const run = await inShared(copy);
    expect(await capture(run, "召回基线用 BM25。")).toMatchObject({ audience: "project" });
    expect(await capture(run, "收购甲公司先放放。")).toMatchObject({ audience: "private", restriction: "confidential" });
  });
});

describe("ending a mailbox's authorization while its results are being written", () => {
  /** An organisation of a record that rests on mail, its answer ready to be settled. */
  async function waiting() {
    await member();
    const box = await mailbox();
    await consent(at.owner, box.connection, "project_results");
    const run = await inShared(await shared());
    await readMail(run.id, box, "mail-1");
    await capture(run, "对方接受九月交付。");
    return { box, entry: await entryOf("对方接受九月交付。") };
  }
  const revoke = (box: { connection: string }) => (client: { query: typeof db.pool.query }) => client.query(`UPDATE plugin_data_grants SET status='revoked', revoked_at=now() WHERE connection_id=$1 AND status='active'`, [box.connection]);

  it("ended first, nothing of the answer is written and the record goes back to its owner", async () => {
    const { box, entry } = await waiting();
    const client = await db.pool.connect();
    try {
      // The owner's transaction holds the consent when the answer arrives, and commits while the settlement waits for it.
      const settled = organise({ operations: [{ entry_ids: [entry.id], new_document_title: title, section: "交付", markdown: "对方接受九月交付。" }] }, async () => {
        await client.query("BEGIN"); await revoke(box)(client as never);
        setTimeout(() => void client.query("COMMIT"), 400);
      });
      await expect(settled).rejects.toThrow();
    } finally { client.release(); }
    expect(await entryOf("对方接受九月交付。")).toMatchObject({ audience: "private", restriction: "mail_not_shared" });
    expect((await one(`SELECT string_agg(content_json::text,'') AS text FROM notes WHERE space_id=$1`, [at.space])).text ?? "").not.toContain("九月交付");
  });

  it("settling first, the owner's change waits for it and then holds for everything after", async () => {
    const { box } = await waiting();
    const { lockProjectMailConsents } = await import("../src/modules/sources/gmail/gmailProjectResults.js");
    const settling = await db.pool.connect(), ending = await db.pool.connect();
    try {
      await settling.query("BEGIN"); await lockProjectMailConsents(settling as never, at.space, at.project);
      let ended = false;
      const change = revoke(box)(ending as never).then(() => { ended = true; });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(ended).toBe(false);
      await settling.query("COMMIT"); await change;
    } finally { settling.release(); ending.release(); }
    const run = await inShared(await shared());
    await readMail(run.id, box, "mail-1");
    expect(await capture(run, "对方又提到付款。")).toMatchObject({ audience: "private", restriction: "mail_not_shared" });
  });
});

describe("what is taken back goes for the mark it rests on", () => {
  /** The organisation asked for meanwhile is not run here. */
  const idle = async () => {
    await db.pool.query(`UPDATE project_work_doc_jobs SET status='cancelled', finished_at=now() WHERE space_id=$1 AND status IN ('queued','running')`, [at.space]);
    await db.pool.query(`UPDATE project_work_doc_entries SET status='pending', job_id=NULL WHERE space_id=$1 AND status='claimed'`, [at.space]);
  };
  const upkeep = async () => { await idle(); await db.pool.query(`UPDATE project_work_doc_settings SET upkeep_checked_at=NULL WHERE space_id=$1`, [at.space]); await runWorkDocsUpkeep(db.pool); };
  const lift = async (excerpt: string) => {
    const { id } = await one(`SELECT id FROM project_confidential_marks WHERE space_id=$1 AND excerpt=$2 AND lifted_at IS NULL`, [at.space, excerpt]);
    expect(await liftConfidentialMark(db.pool, at.space, at.project, at.owner, id)).toBe(true);
  };

  it("lifting that one gives it back, while an unrelated one of the same person still stands", async () => {
    const { session, run, note } = await spread();
    const elsewhere = await shared();
    await readWorkDocs(db.pool, await inShared(elsewhere), { document_id: note });
    await message(session, "user", "工资表先别外传。");
    expect(await mark(await inShared(session), { scope: "excerpt", excerpt: "工资表先别外传" })).toMatchObject({ ok: true, withdrawn_records: 0 });
    const taken = await mark(run, { scope: "excerpt", excerpt: "底价是 380 万" });
    expect(taken.removed_passages).toBeGreaterThan(0);
    const price = (await one(`SELECT id FROM project_confidential_marks WHERE space_id=$1 AND excerpt='底价是 380 万'`, [at.space])).id;
    const kept = (await db.pool.query(`SELECT detail_json->'marks' AS marks FROM project_work_doc_changes WHERE space_id=$1 AND action='withdraw'`, [at.space])).rows;
    expect(kept.length).toBeGreaterThan(0);
    for (const row of kept) expect(row.marks).toEqual([price]);
    const say = async () => capture(await inShared(elsewhere), "底价 380 万，付款分两期。");
    expect(await say()).toMatchObject({ audience: "private", restriction: "confidential" });
    // The other one lifted changes nothing of it; its own does.
    await lift("工资表先别外传");
    await message(session, "user", "工资表还是别外传。");
    expect(await mark(await inShared(session), { scope: "excerpt", excerpt: "工资表还是别外传" })).toMatchObject({ ok: true });
    await upkeep();
    expect(await entryOf("底价是 380 万。")).toMatchObject({ audience: "private", restriction: "confidential" });
    await lift("底价是 380 万");
    await upkeep();
    expect((await entries()).filter(row => row.summary === "底价是 380 万。" && row.status !== "discarded")).toMatchObject([{ audience: "project" }]);
    expect((await entries()).filter(row => row.summary === "底价 380 万，付款分两期。" && row.status !== "discarded")).toMatchObject([{ audience: "project" }]);
  });

  it("text the conversation only had from a document it was taken out of is not written back on request; other text is", async () => {
    const { run, note } = await spread(), elsewhere = await shared();
    await readWorkDocs(db.pool, await inShared(elsewhere), { document_id: note });
    const add = async (text: string, over: object = {}) => write(await inShared(elsewhere), { operation: "write", new_title: "备忘：谈判备忘与提醒", mode: "append", text, ...over });
    await mark(run, { scope: "excerpt", excerpt: "底价是 380 万" });
    expect(await add("底价 380 万，付款分两期。")).toMatchObject({ ok: false, reason: "confidential", message: expect.stringContaining("lift the mark") });
    expect(await add("会前先对一遍分工。", { section: "底价 380 万" })).toMatchObject({ ok: false, reason: "confidential" });
    expect(await add("会前先对一遍分工。", { new_title: "备忘：底价 380 万" })).toMatchObject({ ok: false, reason: "confidential" });
    expect(await add("会前先对一遍分工。")).toMatchObject({ ok: true });
    await lift("底价是 380 万");
    expect(await write(await inShared(elsewhere), { operation: "write", document: "谈判备忘", mode: "append", text: "底价 380 万，付款分两期。" })).toMatchObject({ ok: true });
  });

  it("tells the reason that holds: own content beside what nobody can place is refused for the latter, in its own words", async () => {
    await member();
    const session = await shared(), run = await inShared(session);
    await taint(run.id, { ordinary_source_owner_user_ids: [at.owner], plugin_reads: [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: null }] });
    expect(await write(run, { operation: "write", new_title: "备忘：谈判备忘与提醒", mode: "append", text: "对方估算三周。" })).toMatchObject({ ok: false, reason: "source_unresolved", message: expect.stringContaining("cannot be determined") });
    // Their own notes alone they may put there by asking for it.
    const own = await inShared(await shared());
    await taint(own.id, { ordinary_source_owner_user_ids: [at.owner] });
    expect(await write(own, { operation: "write", new_title: "备忘：谈判备忘与提醒", mode: "append", text: "对方估算三周。" })).toMatchObject({ ok: true });
  });

  it("names whose document it is of as the reason, not a mark this text has nothing of", async () => {
    const other = await member(), session = await shared();
    // Somebody else's own document, known here by its name alone.
    const note = (await write(await turn({ user: other, message: "写一篇" }), { operation: "write", new_title: "报价：蓝鲸供应商的报价", mode: "append", text: "蓝鲸的报价待定。" })).document_id as string;
    await withNoteWrites(db.pool, scope => holdDocuments(scope.db, { spaceId: at.space, projectId: at.project, noteIds: [note], sources: [{ kind: "private", owner_user_id: other }] }));
    await message(session, "user", "工资表先别外传。看一下蓝鲸供应商的报价。验收人选定小组轮值。");
    const run = await inShared(session);
    await mark(run, { scope: "excerpt", excerpt: "工资表先别外传" });
    expect(await capture(run, "看一下蓝鲸供应商的报价。")).toMatchObject({ audience: "private", restriction: "private_source" });
    // Beside the mark's own words it is both, and unrelated words are neither.
    expect(await capture(run, "工资表先别外传。")).toMatchObject({ audience: "private", restriction: "confidential" });
    expect(await capture(run, "验收人选定小组轮值。")).toMatchObject({ audience: "project" });
    expect(await write(run, { operation: "write", document: "01", mode: "append", text: "看一下蓝鲸供应商的报价。" })).toMatchObject({ ok: false, reason: "private_source" });
  });

  it("one reader's own held document named beside a mark is no part of the mark: recorded, and held as that document is", async () => {
    const box = await mailbox();
    const from = await turn({ message: "整理报价" });
    await readMail(from.id, box);
    const note = (await write(from, { operation: "write", new_title: "报价：蓝鲸供应商的报价", mode: "append", text: "蓝鲸的报价待定。" })).document_id as string;
    expect((await one(`SELECT visibility FROM space_objects WHERE id=$1`, [note])).visibility).toBe("private");
    const run = await turn({ message: "工资表先别外传。看一下蓝鲸供应商的报价。验收人选定小组轮值。" });
    await mark(run, { scope: "excerpt", excerpt: "工资表先别外传" });
    const kept = async (words: string) => JSON.stringify((await one(`SELECT held_sources_json FROM project_work_doc_entries WHERE space_id=$1 AND summary=$2`, [at.space, words])).held_sources_json);
    expect(await capture(run, "看一下蓝鲸供应商的报价。")).toMatchObject({ audience: "project", restriction: null });
    expect(await kept("看一下蓝鲸供应商的报价。")).toContain(at.owner);
    expect(await kept("看一下蓝鲸供应商的报价。")).not.toContain("confidential");
    expect(await capture(run, "验收人选定小组轮值。")).toMatchObject({ audience: "project" });
    // What the mark is on stays back, also beside the document's name, and so does what nobody said before the mark.
    expect(await capture(run, "工资表先别外传。")).toMatchObject({ audience: "private", restriction: "confidential" });
    expect(await capture(run, "看一下蓝鲸供应商的报价，工资表先别外传。")).toMatchObject({ audience: "private", restriction: "confidential" });
    expect(await capture(run, "蓝鲸供应商的报价已经谈妥三成折扣。")).toMatchObject({ audience: "private", restriction: "confidential" });
    // Somebody joins: it is theirs no more than the document is.
    const joined = await member();
    expect(JSON.stringify(await h.state(joined))).not.toContain("蓝鲸");
  });

  it("a record shared from the person's own chat goes back with its passage; one of the same chat that says nothing of it stays, and who reads that chat is no part of it", async () => {
    const reader = await member();
    const chat = await turn({ message: "底价是 380 万。付款分两期。工位搬到三楼。" });
    expect(await capture(chat, "底价是 380 万。", "付款分两期。", "工位搬到三楼。")).toMatchObject({ audience: "private" });
    const share = async (summary: string, text = summary) => (await ok("POST", `/entries/${(await entryOf(summary)).id}/share`, { text, confirm: true })).shared_entry_id as string;
    const price = await share("底价是 380 万。"), pay = await share("付款分两期。");
    await idle();
    await organise({ operations: [{ entry_ids: [price], new_document_title: title, section: "价格", markdown: "底价是 380 万。" }, { entry_ids: [pay], new_document_title: title, section: "付款", markdown: "付款分两期。" }] });
    expect(await textOf(await noteOf("11"))).toMatch(PRICE);
    expect(await mark(chat, { scope: "excerpt", excerpt: "底价是 380 万" })).toMatchObject({ ok: true, withdrawn_records: 1, removed_passages: 1 });
    const now = await everything(reader);
    expect(now).not.toMatch(PRICE);
    expect(now).toContain("付款分两期。");
    const stands = async (id: string) => (await one(`SELECT status, review_reason FROM project_work_doc_entries WHERE id=$1`, [id]));
    expect(await stands(price)).toEqual({ status: "discarded", review_reason: "confidential" });
    expect((await stands(pay)).status).toBe("applied");
    // What was kept private for its chat's readers alone stays exactly that.
    expect(await entryOf("工位搬到三楼。")).toMatchObject({ audience: "private", status: "pending", restriction: "conversation_audience" });
  });

  it("what its owner shares after they marked it is given in spite of the mark: a later one of theirs does not take it back", async () => {
    await member();
    const chat = await turn({ message: "底价是 380 万。工资表先别外传。" });
    await capture(chat, "底价是 380 万。");
    await mark(chat, { scope: "excerpt", excerpt: "底价是 380 万" });
    const { shared_entry_id: copy } = await ok("POST", `/entries/${(await entryOf("底价是 380 万。")).id}/share`, { text: "底价是 380 万。", confirm: true });
    expect(await mark(chat, { scope: "excerpt", excerpt: "工资表先别外传" })).toMatchObject({ ok: true, withdrawn_records: 0 });
    expect((await one(`SELECT status FROM project_work_doc_entries WHERE id=$1`, [copy])).status).not.toBe("discarded");
    // Marked again after that, it goes back.
    expect(await mark(chat, { scope: "excerpt", excerpt: "底价是 380" })).toMatchObject({ ok: true, withdrawn_records: 1 });
  });

  const shareAs = async (summary: string, text: string) => (await ok("POST", `/entries/${(await entryOf(summary)).id}/share`, { text, confirm: true })).shared_entry_id as string;
  const statusOf = async (id: string) => (await one(`SELECT status FROM project_work_doc_entries WHERE id=$1`, [id])).status;
  /** The next turn of the same chat, in which this was said. */
  const next = (chat: Run, words: string) => turn({ session: (chat as any).session_id, message: words });

  it("what a later turn added to a record when it was shared goes back when that turn's words are marked, with all that came of it", async () => {
    const reader = await member();
    const first = await turn({ message: "合同分两期付款。" });
    await capture(first, "合同分两期付款。");
    const second = await next(first, "补充：底价是 380 万。");
    const copy = await shareAs("合同分两期付款。", "合同分两期付款，底价是 380 万。");
    // Shared from the same chat, of the first turn alone, and one said elsewhere by itself.
    await idle();
    const elsewhere = await shared();
    await message(elsewhere, "user", "验收人选定小组轮值。");
    await capture(await inShared(elsewhere), "验收人选定小组轮值。");
    const who = await entryOf("验收人选定小组轮值。");
    await organise({ operations: [{ entry_ids: [copy], new_document_title: title, section: "价格", markdown: "合同分两期付款，底价是 380 万。" }, { entry_ids: [who.id], new_document_title: title, section: "验收", markdown: "验收人选定小组轮值。" }] });
    const note = await noteOf("11"), far = await inShared(elsewhere);
    await readWorkDocs(db.pool, far, { document_id: note });
    expect(await write(far, { operation: "write", new_title: "谈判：谈判口径与分工", mode: "append", text: "对外口径：不低于 380 万。\n\n会前先对一遍分工。", based_on: [note] })).toMatchObject({ ok: true });
    expect(await everything(reader)).toMatch(PRICE);

    expect(await mark(second, { scope: "excerpt", excerpt: "底价是 380 万" })).toMatchObject({ ok: true, withdrawn_records: 1 });
    expect(await statusOf(copy)).toBe("discarded");
    const now = await everything(reader);
    expect(now).not.toMatch(PRICE);
    for (const kept of ["验收人选定小组轮值。", "会前先对一遍分工。"]) expect(now).toContain(kept);
  });

  it("what was shared of the first turn alone stays when a later turn's words are marked", async () => {
    await member();
    const first = await turn({ message: "合同分两期付款。" });
    await capture(first, "合同分两期付款。");
    const second = await next(first, "补充：底价是 380 万。");
    const copy = await shareAs("合同分两期付款。", "合同分两期付款。");
    expect(await mark(second, { scope: "excerpt", excerpt: "底价是 380 万" })).toMatchObject({ ok: true, withdrawn_records: 0 });
    expect(await statusOf(copy)).not.toBe("discarded");
    // Said only after it was shared: it cannot have come from there.
    const third = await next(first, "再补充：分两期付款的比例是三七。");
    expect(await mark(third, { scope: "excerpt", excerpt: "比例是三七" })).toMatchObject({ ok: true, withdrawn_records: 0 });
    expect(await statusOf(copy)).not.toBe("discarded");
  });

  it.each([["shared first", "100", "900", "discarded"], ["marked first", "900", "100", "kept"]])("within one millisecond the order is still the one it happened in: %s", async (_name, sharedAt, markedAt, outcome) => {
    await member();
    const chat = await turn({ message: "底价是 380 万。工资表先别外传。" });
    await capture(chat, "底价是 380 万。");
    const copy = await shareAs("底价是 380 万。", "底价是 380 万。");
    await mark(chat, { scope: "excerpt", excerpt: "底价是 380 万" });
    expect(await statusOf(copy)).toBe("discarded");
    // The same two again, some microseconds apart, looked at by the next mark of the person.
    const at_ = async (table: string, id: string, micros: string) => db.pool.query(`UPDATE ${table} SET created_at=date_trunc('milliseconds', $2::timestamptz) + make_interval(secs => $3::float8 / 1000000) WHERE id=$1`, [id, moment, micros]);
    const moment = (await one(`SELECT created_at::text AS at FROM project_confidential_marks WHERE space_id=$1`, [at.space])).at;
    await at_("project_work_doc_entries", copy, sharedAt);
    await at_("project_confidential_marks", (await one(`SELECT id FROM project_confidential_marks WHERE space_id=$1`, [at.space])).id, markedAt);
    await db.pool.query(`UPDATE project_work_doc_entries SET status='pending', review_reason=NULL WHERE id=$1`, [copy]);
    await mark(chat, { scope: "excerpt", excerpt: "工资表先别外传" });
    expect(await statusOf(copy)).toBe(outcome === "kept" ? "pending" : "discarded");
  });

  it("keeps back for whoever's mark it is what somebody else's next mark takes with it", async () => {
    const other = await member(), session = await shared();
    await message(session, "user", "底价是 380 万。");
    const mine = await inShared(session);
    await message(session, "user", "违约金是 95 万。", other);
    const theirs = await inShared(session, other);
    await capture(theirs, "底价是 380 万，违约金是 95 万。");
    const entry = (await entries())[0]!;
    expect(entry.audience).toBe("project");
    // The other person's mark stands, and the record is open as a release that did not look back at it left it.
    expect(await mark(theirs, { scope: "excerpt", excerpt: "违约金是 95 万" })).toMatchObject({ ok: true });
    await db.pool.query(`UPDATE project_work_doc_entries SET audience='project', status='pending', restriction=NULL WHERE id=$1`, [entry.id]);
    await mark(mine, { scope: "excerpt", excerpt: "底价是 380 万" });
    const marks = (await db.pool.query(`SELECT id, owner_user_id FROM project_confidential_marks WHERE space_id=$1`, [at.space])).rows;
    const held = (await one(`SELECT * FROM project_work_doc_entries WHERE id=$1`, [entry.id]));
    expect(held).toMatchObject({ audience: "private", restriction: "confidential" });
    const sources = Object.values(held).filter(Array.isArray).flat().filter((item: any) => item?.mark_id) as Array<{ mark_id: string; owner_user_id: string }>;
    for (const source of sources) expect(source.owner_user_id).toBe(marks.find(row => row.id === source.mark_id)!.owner_user_id);
    expect(sources.map(source => source.owner_user_id).sort()).toEqual([at.owner, other].sort());
  });
});

describe("a directory named after what is taken back", () => {
  const folderOf = async (directory: string) => (await one(`SELECT f.name FROM note_collections f JOIN project_work_doc_collections c ON c.folder_id=f.id WHERE c.id=$1`, [directory])).name;
  /** 「海棠收购」 as a directory with one document moved into it, opened in a conversation everybody reads. */
  const directory = async (name = "海棠收购") => {
    const reader = await member(), session = await shared();
    await message(session, "user", `${name}的安排：先谈团队去留。验收人选定小组轮值。双方签字就算完成。`);
    const run = await inShared(session);
    await capture(run, `${name}先谈团队去留。`, "验收人选定小组轮值。");
    const [plan, who] = await entries();
    await organise({ operations: [{ entry_ids: [plan.id], new_document_title: "安排：谈判安排与分工", section: "安排", markdown: `${name}先谈团队去留。` }, { entry_ids: [who.id], new_document_title: "安排：谈判安排与分工", section: "验收", markdown: "验收人选定小组轮值。" }] });
    const main = await noteOf("11");
    const opened = await write(await inShared(session), { operation: "open_directory", name, goal: `${name}谈成`, acceptance: "双方签字", documents: [main] });
    expect(opened).toMatchObject({ ok: true, directory: name });
    const { id } = await one(`SELECT id FROM project_work_doc_collections WHERE space_id=$1`, [at.space]);
    return { reader, session, run, main, id: id as string, top: opened.document_id as string };
  };

  it("takes the name back from the directory, its folder, its documents' titles, the main 00 and every link, and writes it into no new version", async () => {
    const { reader, run, main, id, top } = await directory();
    expect(await folderOf(id)).toBe("海棠收购");
    expect(await textOf(await noteOf("00"))).toContain("海棠收购");
    const versions = new Map((await db.pool.query(`SELECT n.object_id, n.version FROM notes n WHERE n.space_id=$1`, [at.space])).rows.map(row => [row.object_id, row.version]));
    expect(await mark(run, { scope: "excerpt", excerpt: "海棠收购的安排：先谈团队去留" })).toMatchObject({ ok: true });
    expect(await everything(reader)).not.toContain("海棠");
    expect(await folderOf(id)).toBe("独立目录");
    expect((await state(reader)).directories).toMatchObject([{ name: "独立目录", acceptance: "双方签字" }]);
    expect((await documents(id)).map(doc => doc.title).join()).not.toContain("海棠");
    expect(await textOf(await noteOf("00"))).toContain("独立目录");
    expect(await textOf(main)).toContain(await noteOf("11", id));
    expect(await textOf(top)).not.toContain("海棠");
    // The last version of each is the clean one; what was there before stays in its history alone.
    for (const row of (await db.pool.query(`SELECT DISTINCT ON (note_id) note_id, version, content_json::text AS said FROM note_revisions WHERE space_id=$1 ORDER BY note_id, version DESC`, [at.space])).rows) if (row.version > versions.get(row.note_id)!) expect(row.said).not.toContain("海棠");
  });

  it("keeps a name a passage that stands still says, and leaves a folder a person named, telling which", async () => {
    const { run, id } = await directory("评测平台");
    const note = await noteOf("11", id);
    await edit(note, blocks => [...blocks, { type: "paragraph", attrs: { blockId: "00000000-0000-7000-8000-000000000001" }, content: [{ type: "text", text: "评测平台由定小组维护。" }] }]);
    await message((run as any).session_id, "user", "评测平台的预算是 120 万。");
    await mark(await inShared((run as any).session_id), { scope: "excerpt", excerpt: "预算是 120 万" });
    expect((await state()).directories).toMatchObject([{ name: "评测平台" }]);
    expect(await folderOf(id)).toBe("评测平台");
  });

  it("a folder somebody renamed is theirs: it stays, and they are told", async () => {
    const { run, id } = await directory();
    // So is a line of the main list they worded themself.
    await edit(await noteOf("00"), blocks => JSON.parse(JSON.stringify(blocks).replace('"海棠收购"', '"海棠收购（重点看）"')));
    await db.pool.query(`UPDATE note_collections SET name='海棠收购资料' WHERE id=(SELECT folder_id FROM project_work_doc_collections WHERE id=$1)`, [id]);
    expect(await mark(run, { scope: "excerpt", excerpt: "海棠收购的安排：先谈团队去留" })).toMatchObject({ still_in_folder_names: { folders: ["海棠收购资料"] }, still_in_documents: { documents: [expect.stringContaining("索引")] } });
    expect(await folderOf(id)).toBe("海棠收购资料");
    expect((await state()).directories).toMatchObject([{ name: "独立目录" }]);
  });
});
