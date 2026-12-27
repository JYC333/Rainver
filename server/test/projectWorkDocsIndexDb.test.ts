import { randomUUID } from "node:crypto";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { workDocsHarness } from "./support/workDocsHarness.js";
import { editWorkDocs } from "../src/modules/projectWorkDocs/agentEdits.js";
import { captureWorkDocEntries } from "../src/modules/projectWorkDocs/agentTools.js";
import { holdDocuments } from "../src/modules/projectWorkDocs/documentSources.js";
import { runWorkDocsUpkeep } from "../src/modules/projectWorkDocs/upkeep.js";
import { withNoteWrites } from "../src/modules/knowledge/noteWriter.js";

/** The lists everybody reads, and the structure every document stands in: what they may name, and that they are there. */
const db = useTestDatabase(import.meta.filename, { max: 6 });
const h = workDocsHarness(db);
const { at, one, organise, say, turn, state, member, mailbox, readMail, noteOf, textOf, documents, ok, command, shared, inShared } = h;
beforeEach(h.setup);
afterEach(h.teardown);

type Run = Awaited<ReturnType<typeof turn>>;
const act = (run: Run, input: object) => editWorkDocs(db.pool, run, input, randomUUID()) as Promise<Record<string, any>>;
const upkeep = async () => { await db.pool.query(`UPDATE project_work_doc_settings SET upkeep_checked_at=NULL WHERE space_id=$1`, [at.space]); await runWorkDocsUpkeep(db.pool); };
const visibility = async (note: string) => (await one(`SELECT visibility FROM space_objects WHERE id=$1`, [note])).visibility;
const everything = async (user: string) => {
  const seen = await state(user);
  return JSON.stringify([seen, await Promise.all(seen.documents.map((doc: any) => textOf(doc.note_id)))]);
};
/** Only this person is left in the Project, as its owner. */
const handOver = async (user: string) => {
  await db.pool.query(`UPDATE projects SET owner_user_id=$2 WHERE id=$1`, [at.project, user]);
  await db.pool.query(`DELETE FROM project_members WHERE project_id=$1`, [at.project]);
  await db.pool.query(`UPDATE space_memberships SET role='owner' WHERE space_id=$1 AND user_id=$2`, [at.space, user]);
  await db.pool.query(`DELETE FROM space_memberships WHERE space_id=$1 AND user_id=$2`, [at.space, at.owner]);
};
/** A turn of theirs that read their own mail. */
const mailTurn = async (user = at.owner) => { const run = await turn({ user, message: "按来信整理" }); await readMail(run.id, await mailbox(user)); return run; };

describe("one person's own content and what everybody reads", () => {
  it("a directory opened from own mail, empty or not, is named to nobody else: not in 00, not in what the organiser is asked", async () => {
    await ok("POST", "/structure");
    const opened = await act(await mailTurn(), { operation: "open_directory", name: "蓝鲸谈判", goal: "把每吨价格谈到 4200 元以下", acceptance: "蓝鲸签字" });
    expect(opened).toMatchObject({ ok: true, directory: "蓝鲸谈判" });
    const top = await noteOf("00");
    expect([await visibility(top), await visibility(opened.document_id)]).toEqual(["space_shared", "private"]);
    expect(await textOf(top)).not.toMatch(/蓝鲸|(?<![\da-f-])4200(?![\da-f-])/);
    // Its owner has it, with its goal in its own 00.
    expect((await state()).directories).toMatchObject([{ name: "蓝鲸谈判" }]);
    expect(await textOf(opened.document_id)).toContain("把每吨价格谈到 4200 元以下");
    const id = await say("decision", "召回先用 BM25。");
    const { asked } = await organise({ operations: [{ entry_ids: [id], new_document_title: "召回：召回基线方案选择", section: "结论", markdown: "召回先用 BM25。" }] });
    expect(JSON.stringify(asked)).not.toMatch(/蓝鲸|(?<![\da-f-])4200(?![\da-f-])/);
    const joined = await member();
    await upkeep();
    expect(await everything(joined)).not.toMatch(/蓝鲸|(?<![\da-f-])4200(?![\da-f-])/);
    expect((await state(joined)).documents.map((doc: any) => doc.slot_code)).toEqual(expect.arrayContaining(["00", "01", "02", "90"]));
    // Opened by its owner, 00 names it from then on.
    expect((await command("POST", "/documents/release", { confirm: true })).statusCode).toBe(200);
    expect(await textOf(top)).toMatch(/蓝鲸谈判[\s\S]*把每吨价格谈到 4200 元以下/);
    expect((await state(joined)).directories).toMatchObject([{ name: "蓝鲸谈判" }]);
  });

  it("a group begun from own mail keeps its title and grounds from the others; they get a lead that says nothing of it, and its owner goes on with theirs", async () => {
    await ok("POST", "/structure");
    const run = await mailTurn();
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "蓝鲸报价每吨 4200 元。" }] }, null);
    const [mail] = (await db.pool.query(`SELECT id FROM project_work_doc_entries WHERE space_id=$1`, [at.space])).rows;
    await organise({ operations: [{ entry_ids: [mail.id], new_document_title: "蓝鲸：蓝鲸供应商的报价", section: "结论", markdown: "蓝鲸每吨 4200 元。" }], group_summaries: [{ collection_id: null, group: 1, markdown: "蓝鲸每吨 4200 元，可以接受。" }] });
    const lead = await noteOf("10"), top = await noteOf("00");
    expect(await textOf(lead)).toMatch(/可以接受[\s\S]*蓝鲸/);
    expect([await visibility(lead), await visibility(top)]).toEqual(["private", "space_shared"]);
    expect(await textOf(top)).not.toMatch(/蓝鲸|(?<![\da-f-])4200(?![\da-f-])/);
    expect((await state()).settings.groups).toMatchObject([{ number: 1, title: "蓝鲸" }]);
    // Somebody joins, and something of everybody's is written into the group.
    const joined = await member(), id = await say("decision", "召回先用 BM25。", { run: await inShared(await shared()) });
    const { asked } = await organise({ operations: [{ entry_ids: [id], new_document_title: "召回：召回基线方案选择", section: "结论", markdown: "召回先用 BM25。" }], group_summaries: [{ collection_id: null, group: 1, markdown: "召回以 BM25 为基线。" }] });
    expect(JSON.stringify(asked)).not.toMatch(/蓝鲸|(?<![\da-f-])4200(?![\da-f-])/);
    const theirs = await state(joined);
    expect(theirs.settings.groups).toEqual([{ number: 1, title: "（内容未向项目开放）", status: "open" }]);
    const shown = theirs.documents.find((doc: any) => doc.slot_code === "10");
    expect(shown.note_id).not.toBe(lead);
    expect(await textOf(shown.note_id)).toMatch(/召回以 BM25 为基线。[\s\S]*召回基线方案选择/);
    expect(await everything(joined)).not.toMatch(/蓝鲸|(?<![\da-f-])4200(?![\da-f-])/);
    expect(await textOf(lead)).toContain("可以接受");
  });

  it("two people one after the other alone in the Project: neither's own documents lock the lists or stop the other, and neither sees the other's", async () => {
    await ok("POST", "/structure");
    expect(await act(await mailTurn(), { operation: "write", new_title: "报价：蓝鲸供应商的报价", mode: "replace", text: "蓝鲸每吨 4200 元。" })).toMatchObject({ ok: true });
    const next = await member(), before = at.owner;
    await handOver(next);
    at.owner = next;
    h.as(next);
    expect(await act(await mailTurn(next), { operation: "write", new_title: "合同：白鹭合同的条款", mode: "replace", text: "白鹭合同两年。" })).toMatchObject({ ok: true });
    await upkeep();
    const top = await noteOf("00");
    expect(await visibility(top)).toBe("space_shared");
    expect(await textOf(top)).not.toMatch(/蓝鲸|白鹭/);
    const seen = await everything(next);
    expect(seen).toContain("白鹭");
    expect(seen).not.toMatch(/蓝鲸|(?<![\da-f-])4200(?![\da-f-])/);
    expect((await db.pool.query(`SELECT DISTINCT owner_user_id FROM project_work_doc_sources WHERE space_id=$1`, [at.space])).rows).toHaveLength(2);
    expect(before).not.toBe(next);
  });

  it("a 00 that was itself kept to one person stays theirs with its history; the others get one of their own", async () => {
    await ok("POST", "/structure");
    const old = await noteOf("00");
    await withNoteWrites(db.pool, scope => holdDocuments(scope.db, { spaceId: at.space, projectId: at.project, noteIds: [old], sources: [{ kind: "mail", owner_user_id: at.owner, connection_id: randomUUID() }] }));
    const joined = await member();
    await upkeep();
    const tops = (await state(joined)).documents.filter((doc: any) => doc.slot_code === "00");
    expect(tops).toHaveLength(1);
    expect(tops[0].note_id).not.toBe(old);
    expect([await visibility(old), await visibility(tops[0].note_id)]).toEqual(["private", "space_shared"]);
    await upkeep();
    expect((await state(joined)).documents.filter((doc: any) => doc.slot_code === "00")).toHaveLength(1);
  });
});

describe("what is kept opens on its owner's release and on nothing else", () => {
  const NAMED = /蓝鲸|(?<![\da-f-])4200(?![\da-f-])/;
  const release = (note_ids?: string[]) => command("POST", "/documents/release", { confirm: true, ...(note_ids ? { note_ids } : {}) });
  const folder = async (): Promise<string> => { const row = await one(`SELECT f.name FROM note_collections f JOIN project_work_doc_collections c ON c.folder_id=f.id WHERE c.space_id=$1`, [at.space]); return row.name as string; };
  /** The first group, named after own mail, with its one document. */
  const group = async () => {
    await ok("POST", "/structure");
    const run = await mailTurn();
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "蓝鲸报价每吨 4200 元。" }] }, null);
    const [mail] = (await db.pool.query(`SELECT id FROM project_work_doc_entries WHERE space_id=$1`, [at.space])).rows;
    await organise({ operations: [{ entry_ids: [mail.id], new_document_title: "蓝鲸：蓝鲸供应商的报价", section: "结论", markdown: "蓝鲸每吨 4200 元。" }] });
    return [await noteOf("11"), await noteOf("10")];
  };
  const gone: Record<string, (ids: string[]) => Promise<unknown>> = {
    "deleted for good": ids => db.pool.query(`DELETE FROM space_objects WHERE id=ANY($1::varchar[])`, [ids]),
    "in the trash": ids => db.pool.query(`WITH n AS (UPDATE notes SET status='deleted' WHERE object_id=ANY($1::varchar[])) UPDATE space_objects SET deleted_at=now() WHERE id=ANY($1::varchar[])`, [ids]),
    "deprecated": ids => db.pool.query(`WITH c AS (INSERT INTO project_work_doc_changes (id, space_id, project_id, note_id, action, detail_json, created_at) SELECT gen_random_uuid(), space_id, project_id, note_id, 'deprecate', jsonb_build_object('group', group_number), now() FROM project_work_doc_documents WHERE note_id=ANY($1::varchar[]))
      UPDATE project_work_doc_documents SET status='deprecated', group_number=NULL, slot_code='95' WHERE note_id=ANY($1::varchar[])`, [ids]),
  };

  it.each(Object.keys(gone))("a group whose own-mail documents are %s keeps its title from the lead made next, its owner there alone or not", async how => {
    await gone[how]!(await group());
    const id = await say("decision", "召回先用 BM25。");
    await organise({ operations: [{ entry_ids: [id], new_document_title: "召回：召回基线方案选择", section: "结论", markdown: "召回先用 BM25。" }] });
    await upkeep();
    const joined = await member();
    await upkeep();
    const theirs = await state(joined);
    expect(theirs.settings.groups[0].title).not.toMatch(/蓝鲸/);
    expect(await everything(joined)).not.toMatch(NAMED);
    expect((await db.pool.query(`SELECT so.title FROM space_objects so JOIN project_work_doc_documents d ON d.note_id=so.id WHERE so.space_id=$1 AND so.visibility<>'private'`, [at.space])).rows.map(row => row.title).join()).not.toMatch(NAMED);
    // Its owner still finds it, and releasing all they hold is what tells it.
    expect((await state()).settings.groups[0].title).toBe("蓝鲸");
    expect((await release()).statusCode).toBe(200);
    expect((await state(joined)).settings.groups[0].title).toBe("蓝鲸");
  });

  it("a group's title is told once what it came from is released, by the release of that alone", async () => {
    const [note, lead] = await group();
    const joined = await member();
    expect((await release([lead!])).statusCode).toBe(200);
    expect((await state(joined)).settings.groups[0].title).not.toMatch(/蓝鲸/);
    expect((await release([note!])).statusCode).toBe(200);
    expect((await state(joined)).settings.groups[0].title).toBe("蓝鲸");
  });

  it.each<[string, (id: string) => Promise<unknown>]>([["still there", async () => null], ["in the trash", id => gone["in the trash"]!([id])], ["deleted for good", id => gone["deleted for good"]!([id])]])(
    "a directory some of whose documents are released stays its owner's while its 00, %s, is not: no name, goal or acceptance is told", async (_how, lose) => {
      await ok("POST", "/structure");
      const opened = await act(await mailTurn(), { operation: "open_directory", name: "蓝鲸谈判", goal: "把每吨价格谈到 4200 元以下", acceptance: "蓝鲸签字" });
      const { id } = await one(`SELECT id FROM project_work_doc_collections WHERE space_id=$1`, [at.space]);
      const top = opened.document_id as string, others = (await documents(id)).filter(doc => doc.slot_code !== "00");
      // A title their owner releases with the document is theirs to tell; here it says nothing.
      await db.pool.query(`UPDATE space_objects SET title='01. 背景：起因与目标' WHERE id=$1`, [others.find(doc => doc.slot_code === "01")!.note_id]);
      expect((await release([others.find(doc => doc.slot_code === "01")!.note_id])).statusCode).toBe(200);
      await lose(top);
      await upkeep();
      const joined = await member();
      await upkeep();
      expect(await everything(joined)).not.toMatch(NAMED);
      expect((await state(joined)).directories).toEqual([]);
      expect(await textOf(await noteOf("00"))).not.toMatch(NAMED);
      expect(await folder()).not.toMatch(NAMED);
      expect(await visibility(await noteOf("00", id))).toBe("private");
      // They read the released one in it, and are told of no directory by the export either.
      h.as(joined);
      const zip = await h.app().inject({ method: "GET", url: `/api/v1/projects/${at.project}/work-docs/export` });
      expect(zip.statusCode).toBe(200);
      const files = Object.keys(unzipSync(new Uint8Array(zip.rawPayload)));
      expect(files.filter(name => name.includes("/"))).toEqual([expect.stringMatching(/^独立目录/)]);
      expect(files.join()).not.toMatch(NAMED);
      // Released as a whole, it is everybody's under its name.
      h.as(at.owner);
      expect((await release()).statusCode).toBe(200);
      expect((await state(joined)).directories).toMatchObject([{ name: "蓝鲸谈判", goal: "把每吨价格谈到 4200 元以下" }]);
      expect(await folder()).toBe("蓝鲸谈判");
      expect(await textOf(await noteOf("00"))).toMatch(/蓝鲸谈判/);
    });

  it("a directory everybody has gets its 00 back for everybody, also when one of its documents is somebody's own", async () => {
    await ok("POST", "/structure");
    await act(await turn({}), { operation: "open_directory", name: "评测平台", goal: "三个团队都能用", acceptance: "三个团队签字" });
    const { id } = await one(`SELECT id FROM project_work_doc_collections WHERE space_id=$1`, [at.space]);
    expect(await folder()).toBe("评测平台");
    await withNoteWrites(db.pool, async scope => holdDocuments(scope.db, { spaceId: at.space, projectId: at.project, noteIds: [await noteOf("02", id)], sources: [{ kind: "private", owner_user_id: at.owner }] }));
    await gone["deleted for good"]!([await noteOf("00", id)]);
    await upkeep();
    expect(await visibility(await noteOf("00", id))).toBe("space_shared");
    expect((await state(await member())).directories).toMatchObject([{ name: "评测平台" }]);
  });
});

describe("the structure is there first and comes back", () => {
  it("the first document an Agent is asked for in an empty Project has its 00, its other required documents and its group's lead", async () => {
    expect(await documents()).toEqual([]);
    const made = await act(await turn({ message: "写一篇召回方案" }), { operation: "write", new_title: "召回：召回基线方案选择", mode: "replace", text: "召回用 BM25。" });
    expect(made).toMatchObject({ ok: true, created: true });
    expect((await documents()).map(doc => doc.slot_code)).toEqual(["00", "01", "02", "10", "11", "90"]);
    const top = await textOf(await noteOf("00"));
    expect(top).toMatch(/11\. 召回：召回基线方案选择/);
    expect(top).toMatch(/第 1 组：召回/);
    expect((await one(`SELECT initialized_at FROM project_work_doc_settings WHERE space_id=$1`, [at.space])).initialized_at).not.toBeNull();
    // Refused, nothing is left behind.
    expect(await act(await turn({}), { operation: "write", document: "没有这篇", mode: "append", text: "x" })).toMatchObject({ ok: false });
  });

  it("documents without a structure are given one by upkeep, with nothing new said", async () => {
    await act(await turn({}), { operation: "write", new_title: "召回：召回基线方案选择", mode: "replace", text: "召回用 BM25。" });
    // As a release that wrote before the structure was there left it.
    await db.pool.query(`UPDATE project_work_doc_settings SET initialized_at=NULL WHERE space_id=$1`, [at.space]);
    await db.pool.query(`DELETE FROM space_objects WHERE id IN (SELECT note_id FROM project_work_doc_documents WHERE space_id=$1 AND slot_code IN ('00','01','02','90'))`, [at.space]);
    await upkeep();
    expect((await documents()).map(doc => doc.slot_code)).toEqual(["00", "01", "02", "10", "11", "90"]);
    expect(await textOf(await noteOf("00"))).toContain("召回基线方案选择");
  });

  it("a lead in the trash comes back as it was; one deleted for good is made anew", async () => {
    await act(await turn({}), { operation: "write", new_title: "召回：召回基线方案选择", mode: "replace", text: "召回用 BM25。" });
    const lead = await noteOf("10");
    await act(await turn({}), { operation: "write", document: "10", mode: "append", section: "综述", text: "召回以 BM25 为基线。" });
    await db.pool.query(`UPDATE space_objects SET deleted_at=now() WHERE id=$1`, [lead]);
    await db.pool.query(`UPDATE notes SET status='deleted' WHERE object_id=$1`, [lead]);
    expect(await noteOf("10")).toBeUndefined();
    await upkeep();
    expect(await noteOf("10")).toBe(lead);
    expect(await textOf(lead)).toContain("召回以 BM25 为基线。");
    await db.pool.query(`DELETE FROM space_objects WHERE id=$1`, [lead]);
    await upkeep();
    expect(await noteOf("10")).toEqual(expect.any(String));
    expect(await textOf(await noteOf("10"))).toContain("召回基线方案选择");
  });
});
