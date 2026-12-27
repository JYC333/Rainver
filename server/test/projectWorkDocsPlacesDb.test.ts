import { randomUUID } from "node:crypto";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { workDocsHarness } from "./support/workDocsHarness.js";
import { editWorkDocs } from "../src/modules/projectWorkDocs/agentEdits.js";
import { captureWorkDocEntries, readWorkDocs } from "../src/modules/projectWorkDocs/agentTools.js";
import { holdDocuments, releaseOnAuthorization } from "../src/modules/projectWorkDocs/documentSources.js";
import { workDocsHandoff } from "../src/modules/projectWorkDocs/handoffContext.js";
import { runWorkDocsUpkeep } from "../src/modules/projectWorkDocs/upkeep.js";
import { withNoteWrites } from "../src/modules/knowledge/noteWriter.js";

/** What is one person's outlives the documents it stood in, and each number has one present document whichever are open. */
const db = useTestDatabase(import.meta.filename, { max: 6 });
const h = workDocsHarness(db);
const { at, one, organise, say, turn, state, member, mailbox, readMail, noteOf, textOf, documents, ok, command, shared, inShared } = h;
beforeEach(h.setup);
afterEach(h.teardown);

type Run = Awaited<ReturnType<typeof turn>>;
type Doc = { note_id: string; title: string; slot_code: string; superseded: boolean; collection_id: string | null };
const NAMED = /蓝鲸|(?<![\da-f.-])4200(?![\da-f-])/;
const act = (run: Run, input: object) => editWorkDocs(db.pool, run, input, randomUUID()) as Promise<Record<string, any>>;
/** The organisation asked for meanwhile is not run here. */
const idle = async () => {
  await db.pool.query(`UPDATE project_work_doc_jobs SET status='cancelled', finished_at=now() WHERE space_id=$1 AND status IN ('queued','running')`, [at.space]);
  await db.pool.query(`UPDATE project_work_doc_entries SET status='pending', job_id=NULL WHERE space_id=$1 AND status='claimed'`, [at.space]);
};
const upkeep = async () => { await idle(); await db.pool.query(`UPDATE project_work_doc_settings SET upkeep_checked_at=NULL WHERE space_id=$1`, [at.space]); await runWorkDocsUpkeep(db.pool); };
const visibility = async (note: string) => (await one(`SELECT visibility FROM space_objects WHERE id=$1`, [note])).visibility;
const purge = (...ids: string[]) => db.pool.query(`DELETE FROM space_objects WHERE id=ANY($1::varchar[])`, [ids]);
const trash = (...ids: string[]) => db.pool.query(`WITH n AS (UPDATE notes SET status='deleted' WHERE object_id=ANY($1::varchar[])) UPDATE space_objects SET deleted_at=now() WHERE id=ANY($1::varchar[])`, [ids]);
const untrash = (...ids: string[]) => db.pool.query(`WITH n AS (UPDATE notes SET status='active' WHERE object_id=ANY($1::varchar[])) UPDATE space_objects SET deleted_at=NULL WHERE id=ANY($1::varchar[])`, [ids]);
const release = async (note_ids?: string[]) => expect((await command("POST", "/documents/release", { confirm: true, ...(note_ids ? { note_ids } : {}) })).statusCode).toBe(200);
const mailTurn = async (user = at.owner, box?: Awaited<ReturnType<typeof mailbox>>) => { const run = await turn({ user, message: "按来信整理" }); await readMail(run.id, box ?? await mailbox(user)); return run; };
const hold = (...ids: string[]) => withNoteWrites(db.pool, scope => holdDocuments(scope.db, { spaceId: at.space, projectId: at.project, noteIds: ids, sources: [{ kind: "mail", owner_user_id: at.owner, connection_id: randomUUID() }] }));
const folder = async () => (await one(`SELECT f.name FROM note_collections f JOIN project_work_doc_collections c ON c.folder_id=f.id WHERE c.space_id=$1`, [at.space])).name as string;
const exported = async (user: string) => {
  h.as(user);
  const zip = await h.app().inject({ method: "GET", url: `/api/v1/projects/${at.project}/work-docs/export` });
  h.as(at.owner);
  expect(zip.statusCode).toBe(200);
  const files = unzipSync(new Uint8Array(zip.rawPayload));
  return Object.entries(files).map(([name, data]) => `${name}\n${new TextDecoder().decode(data)}`).join("\n");
};
/** Everything somebody is told: the panel, the documents, the export, an Agent's handoff. */
const told = async (user: string) => {
  const seen = await state(user), run = await inShared(await shared(), user);
  return [JSON.stringify(seen), ...await Promise.all(seen.documents.map((doc: Doc) => textOf(doc.note_id))), await exported(user), (await workDocsHandoff(db.pool, at.space, run.id))?.text ?? ""].join("\n");
};
const decide = async (summary: string, run?: Run) => {
  const id = await say("decision", summary, { run: run ?? await inShared(await shared()) });
  await idle();
  return organise({ operations: [{ entry_ids: [id], new_document_title: "召回：召回基线方案选择", section: "结论", markdown: summary }] });
};

describe("a hold does not end with the document it was on", () => {
  /** 「蓝鲸谈判」 opened from own mail, with its four required documents. */
  const directory = async (box?: Awaited<ReturnType<typeof mailbox>>) => {
    await ok("POST", "/structure");
    expect(await act(await mailTurn(at.owner, box), { operation: "open_directory", name: "蓝鲸谈判", goal: "把每吨价格谈到 4200 元以下", acceptance: "蓝鲸签字" })).toMatchObject({ ok: true });
    const { id } = await one(`SELECT id FROM project_work_doc_collections WHERE space_id=$1`, [at.space]);
    return { id: id as string, notes: (await documents(id)).map(doc => doc.note_id) };
  };
  const nobodyElse = async (joined: string) => {
    expect(await told(joined)).not.toMatch(NAMED);
    expect((await state(joined)).directories).toEqual([]);
    expect(await textOf(await noteOf("00"))).not.toMatch(NAMED);
    expect(await folder()).not.toMatch(NAMED);
    expect(JSON.stringify((await decide("召回先用 BM25。")).asked)).not.toMatch(NAMED);
  };

  it("an empty directory from own mail whose four documents are deleted for good, before or after somebody joins: made again for its owner alone", async () => {
    const { id, notes } = await directory();
    expect(notes).toHaveLength(4);
    await purge(...notes);
    const joined = await member();
    await upkeep();
    await nobodyElse(joined);
    // Its owner has it, with a new set of documents and its goal.
    expect((await state()).directories).toMatchObject([{ name: "蓝鲸谈判", goal: "把每吨价格谈到 4200 元以下" }]);
    const again = await noteOf("00", id);
    expect(notes).not.toContain(again);
    expect(await visibility(again)).toBe("private");
    expect(await textOf(again)).toMatch(/目标：把每吨价格谈到 4200 元以下[\s\S]*01\. 背景/);
    // Deleted once more, still theirs.
    await purge(...(await documents(id)).map(doc => doc.note_id));
    await upkeep();
    await nobodyElse(joined);
    // Said to be everybody's, it is.
    await release();
    expect((await state(joined)).directories).toMatchObject([{ name: "蓝鲸谈判" }]);
    expect(await folder()).toBe("蓝鲸谈判");
    expect(await textOf(await noteOf("00"))).toContain("蓝鲸谈判");
  });

  it("the same with a document of it opened before the four go, which is all the others have of it", async () => {
    const { id, notes } = await directory();
    expect(await act(await mailTurn(), { operation: "write", directory: "蓝鲸谈判", new_title: "交付：交付安排与分工", mode: "replace", text: "九月交付。" })).toMatchObject({ ok: true });
    const open = await noteOf("11", id);
    await release([open]);
    await db.pool.query(`UPDATE project_work_doc_collections SET groups_json=(SELECT jsonb_agg(g - 'held_by') FROM jsonb_array_elements(groups_json) g) WHERE id=$1`, [id]);
    await purge(...notes);
    const joined = await member();
    await upkeep();
    const theirs = await state(joined);
    expect(theirs.documents.map((doc: Doc) => doc.note_id)).toContain(open);
    await nobodyElse(joined);
  });

  it("the same when its 00 alone was kept and the rest never was", async () => {
    await ok("POST", "/structure");
    await act(await turn({}), { operation: "open_directory", name: "蓝鲸谈判", goal: "把每吨价格谈到 4200 元以下", acceptance: "蓝鲸签字" });
    const { id } = await one(`SELECT id FROM project_work_doc_collections WHERE space_id=$1`, [at.space]), top = await noteOf("00", id);
    await db.pool.query(`UPDATE space_objects SET title=regexp_replace(title, '蓝鲸谈判', '此目录') WHERE space_id=$1`, [at.space]);
    await hold(top);
    await purge(top);
    const joined = await member();
    await upkeep();
    expect((await state(joined)).directories).toEqual([]);
    expect(await visibility(await noteOf("00", id))).toBe("private");
    expect(await folder()).not.toMatch(NAMED);
    expect((await state()).directories).toMatchObject([{ name: "蓝鲸谈判" }]);
  });

  it("one in the trash is a hold too, and comes back as its owner's", async () => {
    const { id, notes } = await directory(), top = await noteOf("00", id);
    await trash(...notes);
    const joined = await member();
    await upkeep();
    await nobodyElse(joined);
    await untrash(...notes);
    await upkeep();
    await nobodyElse(joined);
    expect(await visibility(top)).toBe("private");
  });

  it("allowing the mailbox for the Project's results opens what rested on it, deleted or not; another mailbox opens nothing", async () => {
    const box = await mailbox(), other = await mailbox();
    const { notes } = await directory(box);
    await purge(...notes);
    const joined = await member();
    const allow = (connection: string) => releaseOnAuthorization(db.pool, { spaceId: at.space, projectId: at.project, ownerUserId: at.owner, connectionIds: [connection] });
    await allow(other.connection);
    await upkeep();
    await nobodyElse(joined);
    await allow(box.connection);
    await upkeep();
    expect((await state(joined)).directories).toMatchObject([{ name: "蓝鲸谈判" }]);
  });

  it("releasing what the panel offers names the deleted ones with it, and not those made since", async () => {
    const { notes } = await directory();
    await purge(...notes);
    const joined = await member();
    const held = (await state()).held;
    expect(held.note_ids).toEqual(expect.arrayContaining(notes));
    // Somebody else has no say in it, and is not told there is anything.
    expect(JSON.stringify((await state(joined)).held ?? null)).not.toMatch(new RegExp(notes.join("|")));
    h.as(joined);
    await command("POST", "/documents/release", { confirm: true });
    h.as(at.owner);
    await upkeep();
    await nobodyElse(joined);
    // Only the deleted ones released, the ones made since are not.
    await release(held.note_ids);
    await nobodyElse(joined);
    await release((await state()).held.note_ids);
    await upkeep();
    expect((await state(joined)).directories).toMatchObject([{ name: "蓝鲸谈判" }]);
  });

  it("a group two documents of theirs stand in is told when both are released; one deleted for good is no release", async () => {
    await ok("POST", "/structure");
    const run = await mailTurn();
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "蓝鲸报价每吨 4200 元。" }, { kind: "rationale", summary: "九月交付。" }] }, null);
    const rows = (await db.pool.query(`SELECT id, summary FROM project_work_doc_entries WHERE space_id=$1`, [at.space])).rows, entry = (words: string) => rows.find(row => row.summary.includes(words)).id;
    await organise({ operations: [
      { entry_ids: [entry("蓝鲸")], new_document_title: "蓝鲸：蓝鲸供应商的报价", section: "结论", markdown: "蓝鲸每吨 4200 元。" },
      { entry_ids: [entry("九月")], new_document_title: "交付：交付安排与分工", section: "结论", markdown: "九月交付。" }] });
    const quote = (await documents()).find(doc => doc.title.includes("供应商"))!.note_id, delivery = (await documents()).find(doc => doc.title.includes("交付安排"))!.note_id, lead = await noteOf("10");
    expect((await state()).settings.groups).toMatchObject([{ title: "蓝鲸" }]);
    // What it was closed on is kept the same way.
    await db.pool.query(`UPDATE project_work_doc_settings SET groups_json=jsonb_set(groups_json,'{0,closing}',$2::jsonb) WHERE space_id=$1`, [at.space, JSON.stringify({ at: new Date().toISOString(), core_conclusions: "蓝鲸已报 4200 元。", open_questions: "", next_depends: "", lead_ready: "", entry_ids: [], held_by: at.owner })]);
    await purge(quote, lead);
    const joined = await member();
    await release([delivery]);
    await upkeep();
    const theirs = await state(joined);
    expect(theirs.settings.groups[0].title).not.toMatch(NAMED);
    expect(theirs.documents.map((doc: Doc) => doc.note_id)).toContain(delivery);
    expect(await told(joined)).not.toMatch(NAMED);
    expect((await state()).settings.groups[0].title).toBe("蓝鲸");
    expect(JSON.stringify((await one(`SELECT groups_json FROM project_work_doc_settings WHERE space_id=$1`, [at.space])).groups_json)).toContain("held_by");
    await release();
    expect((await state(joined)).settings.groups[0].title).toBe("蓝鲸");
  });
});

describe("one present document for each number", () => {
  /** A 00 with words of its own kept to its owner, the one everybody was given instead, then the first opened. */
  const reopened = async () => {
    await ok("POST", "/structure");
    const old = await noteOf("00");
    await act(await turn({}), { operation: "write", document: "00", mode: "append", section: "使用方式", text: "旧首页自己的说明。" });
    await hold(old);
    const joined = await member();
    await decide("召回先用 BM25。");
    const now = (await state(joined)).documents.find((doc: Doc) => doc.slot_code === "00").note_id as string;
    expect(now).not.toBe(old);
    await release([old]);
    await upkeep();
    return { joined, old, now };
  };
  const marks = async (user: string) => Object.fromEntries((await state(user)).documents.filter((doc: Doc) => doc.slot_code === "00").map((doc: Doc) => [doc.note_id, doc.superseded]));

  it("an earlier 00 opened beside the one made since is read as it was, and everything goes on with the other", async () => {
    const { joined, old, now } = await reopened();
    const before = await textOf(old), versions = async () => (await one(`SELECT version FROM notes WHERE object_id=$1`, [old])).version;
    const at0 = await versions();
    for (const user of [joined, at.owner]) expect(await marks(user)).toEqual({ [old]: true, [now]: false });
    expect(await visibility(old)).toBe("space_shared");
    expect(before).toContain("旧首页自己的说明。");
    expect((await one(`SELECT slot_code, status FROM project_work_doc_documents WHERE note_id=$1`, [old]))).toEqual({ slot_code: "00", status: "active" });
    expect((await one(`SELECT title FROM space_objects WHERE id=$1`, [old])).title).toMatch(/^00\./);

    // An Agent that says 00 means the present one, to read and to write; the other by its id.
    const run = await inShared(await shared(), joined);
    expect(await readWorkDocs(db.pool, run, { document_id: old })).toMatchObject({ document: { document_id: old } });
    expect(await act(run, { operation: "write", document: "00", mode: "append", section: "使用方式", text: "新首页的说明。" })).toMatchObject({ ok: true, document_id: now });
    expect(await textOf(now)).toContain("新首页的说明。");

    // So does the organiser, the continuation and what the next one is given.
    const next = await say("continuation", "下一步：比较两种切分。", { run: await inShared(await shared()) });
    await idle();
    const { asked } = await organise({ operations: [{ entry_ids: [next], document_id: now, section: "当前接续点", markdown: "下一步：比较两种切分。" }] });
    expect(asked.documents.map((doc: { document_id: string }) => doc.document_id)).not.toContain(old);
    expect(JSON.stringify(asked)).not.toContain("旧首页自己的说明");
    expect(await textOf(now)).toContain("下一步：比较两种切分。");
    const { text } = (await workDocsHandoff(db.pool, at.space, (await inShared(await shared(), joined)).id))!;
    expect(text).toContain("下一步：比较两种切分。");
    expect(text).not.toContain("旧首页自己的说明");
    expect(text.split("\n").filter(line => line.includes(old)).join()).toContain("earlier version");

    // Kept, not written, and the present one does not list it as itself, nor it the present one.
    await decide("排序先不动。");
    await upkeep();
    expect(await textOf(old)).not.toMatch(/比较两种切分|新首页的说明/);
    expect(await textOf(old)).not.toContain(now);
    expect(await versions()).toBeGreaterThanOrEqual(at0);
    expect(await textOf(old)).toContain("旧首页自己的说明。");
    expect((await textOf(now)).split("\n").filter(line => line.includes(old) && !line.includes("旧版"))).toEqual([]);
    expect(await marks(joined)).toEqual({ [old]: true, [now]: false });
    expect((await state(joined)).missing_required ?? []).toEqual([]);
    expect(await exported(joined)).toMatch(/earlier\/[^\n]*\n[\s\S]*旧首页自己的说明/);
  });

  it("the present 00 in the trash comes back as itself; deleted for good, the earlier one has the place again", async () => {
    const { joined, old, now } = await reopened();
    await trash(now);
    await upkeep();
    expect(await marks(joined)).toEqual({ [old]: true, [now]: false });
    await purge(now);
    await upkeep();
    expect(await marks(joined)).toEqual({ [old]: false });
    expect(await textOf(old)).toContain("旧首页自己的说明。");
    expect(await textOf(old)).toContain("召回基线方案选择");
  });

  it("an earlier 00 still kept is no 00 for the others when theirs is deleted for good", async () => {
    await ok("POST", "/structure");
    const old = await noteOf("00");
    await hold(old);
    const joined = await member();
    await upkeep();
    const now = (await state(joined)).documents.find((doc: Doc) => doc.slot_code === "00").note_id;
    await purge(now);
    await upkeep();
    const next = await marks(joined);
    expect(Object.values(next)).toEqual([false]);
    expect(next).not.toHaveProperty(old);
    expect(await visibility(old)).toBe("private");
  });

  it("the same for a group's lead: its earlier synthesis stays in it, and what follows is summed up in the present one", async () => {
    await decide("召回先用 BM25。", await turn({}));
    const old = await noteOf("10");
    await act(await turn({}), { operation: "write", document: "10", mode: "append", section: "综述", text: "旧统领的综述。" });
    await hold(old);
    const joined = await member();
    await decide("切分按段落。");
    const now = (await state(joined)).documents.find((doc: Doc) => doc.slot_code === "10").note_id as string;
    expect(now).not.toBe(old);
    await release([old]);
    await upkeep();
    expect(await act(await inShared(await shared()), { operation: "write", document: "10", mode: "append", section: "综述", text: "新统领的综述。" })).toMatchObject({ ok: true, document_id: now });
    const leads = (await state(joined)).documents.filter((doc: Doc) => doc.slot_code === "10");
    expect(leads.map((doc: Doc) => [doc.note_id, doc.superseded]).sort()).toEqual([[old, true], [now, false]].sort());
    expect(await textOf(old)).toContain("旧统领的综述。");
    expect(await textOf(old)).not.toContain("新统领的综述。");
    const { text } = (await workDocsHandoff(db.pool, at.space, (await inShared(await shared(), joined)).id))!;
    expect(text).not.toContain("旧统领的综述。");
    // It may be put away by whoever wants to; the present one may not.
    expect(await act(await inShared(await shared()), { operation: "deprecate", document: old, reason: "已有新的统领。" })).toMatchObject({ ok: true });
    expect((await state(joined)).documents.find((doc: Doc) => doc.note_id === now)).toMatchObject({ status: "active" });
  });

  const rename = (note: string, title: string) => db.pool.query(`UPDATE space_objects SET title=$2 WHERE id=$1`, [note, title]);
  const versionOf = async (note: string) => (await one(`SELECT version FROM notes WHERE object_id=$1`, [note])).version;
  const count = async () => Number((await one(`SELECT count(*) AS n FROM project_work_doc_documents WHERE space_id=$1`, [at.space])).n);
  const writes = (over: object) => ({ operation: "write", mode: "append", section: "使用方式", text: "补充一句。", ...over });

  it("the earlier one's own name reaches neither it, a like one, one of another directory nor a new one; its id does, with the same rights as before", async () => {
    const { joined, old, now } = await reopened(), run = await inShared(await shared());
    await rename(old, "00. 顶层：旧版索引与协议");
    expect(await act(run, { operation: "write", new_title: "记录：旧版索引与协议的变更", mode: "append", text: "改了首页。" })).toMatchObject({ ok: true });
    expect(await act(run, { operation: "open_directory", name: "评测平台", goal: "做一个独立可用的评测平台", acceptance: "三个团队都接入" })).toMatchObject({ ok: true });
    await rename(await noteOf("01", (await one(`SELECT id FROM project_work_doc_collections WHERE space_id=$1`, [at.space])).id), "01. 背景：旧版索引与协议");
    const before = [await count(), await versionOf(old)];
    for (const name of ["00. 顶层：旧版索引与协议", "旧版索引与协议", "顶层：旧版索引与协议"]) for (const over of [{}, { new_title: "补充：另起一篇说明文档" }]) {
      expect(await act(run, writes({ document: name, ...over }))).toMatchObject({ ok: false, reason: "document_superseded", candidates: [{ document_id: now }, { document_id: old, earlier_version: true }] });
    }
    for (const operation of [{ operation: "rename", new_title: "顶层：新的名字与说明" }, { operation: "deprecate" }]) expect(await act(run, { document: "00. 顶层：旧版索引与协议", ...operation })).toMatchObject({ ok: false, reason: "document_superseded" });
    expect([await count(), await versionOf(old)]).toEqual(before);
    expect(await readWorkDocs(db.pool, run, { documents: ["00. 顶层：旧版索引与协议", "00"] })).toMatchObject({ documents: [{ document_id: now }], not_found: [{ reason: "document_superseded" }] });

    // The link to it holds its id. A reader who may not write it still may not.
    expect(await act(run, writes({ document: old }))).toMatchObject({ ok: true, document_id: old });
    expect(await textOf(old)).toContain("补充一句。");
    const reader = await member("reader");
    expect(await act(await inShared(await shared(), reader), writes({ document: old }))).toMatchObject({ ok: false });
    expect(await readWorkDocs(db.pool, await inShared(await shared(), joined), { document_id: old })).toMatchObject({ document: { document_id: old } });
  });

  it("a document called exactly that in another directory is read and written, though an earlier 00 has the word in its title", async () => {
    const { old, now } = await reopened(), run = await inShared(await shared());
    await rename(old, "00. 顶层：蓝鲸项目的旧索引");
    expect(await act(run, { operation: "open_directory", name: "蓝鲸谈判", goal: "谈成蓝鲸的供应合同", acceptance: "双方签字" })).toMatchObject({ ok: true });
    const exact = await noteOf("01", (await one(`SELECT id FROM project_work_doc_collections WHERE space_id=$1`, [at.space])).id);
    await rename(exact, "01. 蓝鲸：谈判目标与底线");
    const before = await versionOf(old);
    expect(await readWorkDocs(db.pool, run, { documents: ["蓝鲸"] })).toMatchObject({ documents: [{ document_id: exact }] });
    expect(await act(run, writes({ document: "蓝鲸" }))).toMatchObject({ ok: true, document_id: exact });
    // Within the main documents it only resembles the earlier one, whose whole title means nothing else either.
    for (const named of [{ document: "蓝鲸", directory: "主目录" }, { document: "00. 顶层：蓝鲸项目的旧索引" }, { document: "蓝鲸项目的旧索引", new_title: "蓝鲸：另起一篇说明文档" }]) {
      expect(await act(run, writes(named))).toMatchObject({ ok: false, reason: "document_superseded", candidates: [{ document_id: now }, { document_id: old }] });
    }
    expect(await versionOf(old)).toBe(before);
  });

  it("the earlier one's whole title is not a present one's that quotes it, to read or to write, and theirs is not the earlier one's", async () => {
    const { old, now } = await reopened(), run = await inShared(await shared());
    await rename(old, "00. 顶层：旧版索引与协议");
    const quoting = (await act(run, { operation: "write", new_title: "记录：首页变更的记录", mode: "append", text: "改了首页。" })).document_id as string;
    const number = (await one(`SELECT slot_code FROM project_work_doc_documents WHERE note_id=$1`, [quoting])).slot_code, title = `${number}. 记录：00. 顶层：旧版索引与协议`;
    await rename(quoting, title);
    const before = [await count(), await versionOf(old), await versionOf(quoting), await versionOf(now)];
    for (const over of [{}, { new_title: "补充：另起一篇说明文档" }, { directory: "主目录" }]) {
      expect(await act(run, writes({ document: "00. 顶层：旧版索引与协议", ...over }))).toMatchObject({ ok: false, reason: "document_superseded", candidates: [{ document_id: now }, { document_id: old, earlier_version: true }] });
    }
    expect(await readWorkDocs(db.pool, run, { documents: ["00. 顶层：旧版索引与协议", title] })).toMatchObject({ documents: [{ document_id: quoting }], not_found: [{ reason: "document_superseded" }] });
    expect([await count(), await versionOf(old), await versionOf(quoting), await versionOf(now)]).toEqual(before);
    expect(await act(run, writes({ document: title }))).toMatchObject({ ok: true, document_id: quoting });
    expect(await versionOf(old)).toBe(before[1]);
  });

  it("the present one in the trash is not stood in for: 00 comes back and is written, a lead is asked about", async () => {
    const { old, now } = await reopened(), kept = await versionOf(old);
    await trash(now);
    expect(await readWorkDocs(db.pool, await inShared(await shared()), { documents: ["00"] })).toMatchObject({ document: null, not_found: [{ reason: "document_superseded", candidates: [{ document_id: old }] }] });
    expect(await act(await inShared(await shared()), writes({ document: "00" }))).toMatchObject({ ok: true, document_id: now });
    expect(await versionOf(old)).toBe(kept);
    const lead = await noteOf("10");
    await hold(lead);
    await decide("切分按段落。");
    const next = (await documents()).find(doc => doc.slot_code === "10" && doc.note_id !== lead)!.note_id;
    await release([lead]);
    await upkeep();
    await trash(next);
    const [all, version] = [await count(), await versionOf(lead)];
    for (const over of [{}, { new_title: "补充：另起一篇说明文档" }]) expect(await act(await inShared(await shared()), writes({ document: "10", ...over }))).toMatchObject({ ok: false, reason: "document_superseded" });
    expect([await count(), await versionOf(lead)]).toEqual([all, version]);
  });

  it("a directory whose present 00 is away is named alike in the panel and to an Agent, by what they still read of it", async () => {
    await ok("POST", "/structure");
    const run = await inShared(await shared());
    expect(await act(run, { operation: "open_directory", name: "评测平台", goal: "做一个独立可用的评测平台", acceptance: "三个团队都接入" })).toMatchObject({ ok: true });
    const { id } = await one(`SELECT id FROM project_work_doc_collections WHERE space_id=$1`, [at.space]), old = await noteOf("00", id), now = randomUUID();
    await twin(old, now);
    await db.pool.query(`UPDATE project_work_doc_documents SET superseded_at=now() WHERE note_id=$1`, [old]);
    const listed = async () => [(await state()).directories.map((set: { name: string }) => set.name), ((await readWorkDocs(db.pool, run, { directory: "评测平台" })) as Record<string, any>)];
    expect(await listed()).toMatchObject([["评测平台"], { document: { document_id: now } }]);
    await trash(now);
    expect(await listed()).toMatchObject([["评测平台"], { document: null }]);
    await trash(old);
    expect(await listed()).toMatchObject([[], { reason: "directory_not_found" }]);
  });

  const twin = async (first: string, second: string) => {
    await db.pool.query(`INSERT INTO space_objects SELECT (jsonb_populate_record(so, jsonb_build_object('id',$2::text))).* FROM space_objects so WHERE id=$1`, [first, second]);
    await db.pool.query(`INSERT INTO notes SELECT (jsonb_populate_record(n, jsonb_build_object('object_id',$2::text))).* FROM notes n WHERE object_id=$1`, [first, second]);
    await db.pool.query(`INSERT INTO project_work_doc_documents SELECT (jsonb_populate_record(d, jsonb_build_object('note_id',$2::text))).* FROM project_work_doc_documents d WHERE note_id=$1`, [first, second]);
  };

  it("two that were never kept to anybody are still nobody's to choose between", async () => {
    await ok("POST", "/structure");
    const first = await noteOf("01"), second = randomUUID();
    await twin(first, second);
    await upkeep();
    expect((await state()).documents.filter((doc: Doc) => doc.slot_code === "01").map((doc: Doc) => doc.superseded)).toEqual([false, false]);
    expect(await act(await turn({}), { operation: "write", document: "01", mode: "append", text: "补充一句。" })).toMatchObject({ ok: false, reason: "document_ambiguous" });
  });
});

describe("what a release says it opens is what it opens", () => {
  it("one in the trash is offered as one that comes back whole; one deleted for good or moved out only by the names it left", async () => {
    await ok("POST", "/structure");
    const [away, purged, moved] = [await noteOf("01"), await noteOf("02"), await noteOf("90")];
    await act(await turn({}), { operation: "write", document: "01", mode: "append", section: "背景", text: "蓝鲸每吨 4200 元。" });
    await hold(away, purged, moved);
    const joined = await member(), elsewhere = randomUUID();
    await db.pool.query(`INSERT INTO projects SELECT (jsonb_populate_record(p, jsonb_build_object('id',$2::text,'name','Elsewhere'))).* FROM projects p WHERE id=$1`, [at.project, elsewhere]);
    await trash(away); await purge(purged);
    await db.pool.query(`UPDATE space_objects SET primary_project_id=$2 WHERE id=$1`, [moved, elsewhere]);
    const { held } = await state();
    expect([...held.note_ids].sort()).toEqual([away, purged, moved].sort());
    expect(held.restorable).toEqual([{ note_id: away, title: expect.stringContaining("背景"), slot_code: "01", superseded: false }]);
    expect((await state(joined)).held).toMatchObject({ note_ids: [], restorable: [] });
    expect((await state(joined)).withheld_documents).toBe(0);
    await release(held.note_ids);
    // Nobody's to read yet, and in full once it is back; the one that lies elsewhere stays its owner's.
    expect((await state(joined)).documents.map((doc: Doc) => doc.note_id)).not.toContain(away);
    await upkeep();
    expect((await state(joined)).documents.map((doc: Doc) => doc.note_id)).toContain(away);
    expect(await exported(joined)).toContain("蓝鲸每吨 4200 元");
    expect(await visibility(moved)).toBe("private");
  });

  it("a first authorization waits for whoever tends the documents before it takes any of them", async () => {
    await ok("POST", "/structure");
    const box = await mailbox(), note = await noteOf("01");
    await withNoteWrites(db.pool, scope => holdDocuments(scope.db, { spaceId: at.space, projectId: at.project, noteIds: [note], sources: [{ kind: "mail", owner_user_id: at.owner, connection_id: box.connection }] }));
    const tending = await db.pool.connect(), allowing = await db.pool.connect();
    try {
      // The upkeep has the setting row and goes on to a document; the authorization comes between.
      await tending.query("BEGIN");
      await tending.query(`SELECT 1 FROM project_work_doc_settings WHERE space_id=$1 FOR UPDATE`, [at.space]);
      await allowing.query("BEGIN");
      const pid = (await allowing.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid;
      const allowed = releaseOnAuthorization(allowing as never, { spaceId: at.space, projectId: at.project, ownerUserId: at.owner, connectionIds: [box.connection] }).then(() => allowing.query("COMMIT"));
      await expect.poll(async () => (await one(`SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1`, [pid])).wait_event_type).toBe("Lock");
      await tending.query(`UPDATE space_objects SET updated_at=now() WHERE id=$1`, [note]);
      await tending.query(`SELECT 1 FROM project_work_doc_sources WHERE note_id=$1 FOR UPDATE`, [note]);
      await tending.query("COMMIT");
      await allowed;
    } finally { tending.release(); allowing.release(); }
    expect(await visibility(note)).toBe("space_shared");
  });
});
