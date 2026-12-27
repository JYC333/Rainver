import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { workDocsHarness } from "./support/workDocsHarness.js";
import { captureWorkDocEntries, readWorkDocs } from "../src/modules/projectWorkDocs/agentTools.js";
import { confidentialWorkDocs } from "../src/modules/projectWorkDocs/confidential.js";
import { releaseOnAuthorization } from "../src/modules/projectWorkDocs/documentSources.js";
import { recheckPrivateEntries, recheckSkippedConversations } from "../src/modules/projectWorkDocs/recheck.js";
import { loadWorkDocSettings } from "../src/modules/projectWorkDocs/settings.js";
import { performQueuedProviderTaskJob, replyWithStructuredOutput } from "./support/providerTaskFixture.js";
import { runWorkDocsUpkeep } from "../src/modules/projectWorkDocs/upkeep.js";
import { allowProjectResults } from "../src/modules/sources/gmail/gmailProjectResults.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";

/** What a turn's own sources allow of what it says: by what the server recorded was read, whose it is and who reads the Project. */
const db = useTestDatabase(import.meta.filename, { max: 6 });
const h = workDocsHarness(db);
const { at, one, organise, turn, state, member, mailbox, consent, taint, readMail, message, noteOf, textOf, documents, command, shared, inShared } = h;
beforeEach(h.setup);
afterEach(h.teardown);

const capture = (run: Awaited<ReturnType<typeof turn>>, ...summaries: string[]) => captureWorkDocEntries(db.pool, run, { entries: summaries.map(summary => ({ kind: "rationale" as const, summary })) }, null) as Promise<Record<string, any>>;
const entries = async () => (await db.pool.query(`SELECT id, summary, audience, status, restriction, owner_user_id, held_sources_json, source_entry_id FROM project_work_doc_entries WHERE space_id=$1 ORDER BY created_at`, [at.space])).rows;
const visibility = async (note: string) => (await one(`SELECT visibility FROM space_objects WHERE id=$1`, [note])).visibility;
const topic = (id: string, title: string, markdown: string) => ({ entry_ids: [id], new_document_title: title, section: "结论", markdown });

describe("the only person of a Project", () => {
  it("has what is concluded from their mail recorded and organised, held for them, apart from what rests on nothing of theirs", async () => {
    const box = await mailbox(), run = await turn({ message: "看看供应商的来信" });
    await readMail(run.id, box);
    expect(await capture(run, "蓝鲸供应商报价每吨 4200 元，含运费。")).toMatchObject({ recorded: 1, audience: "project", restriction: null });
    const plain = await turn({ message: "召回先用 BM25" });
    expect(await capture(plain, "召回先用 BM25。")).toMatchObject({ audience: "project" });
    const [mail, other] = await entries();
    expect(mail.held_sources_json).toEqual([expect.objectContaining({ kind: "mail", owner_user_id: at.owner, connection_id: box.connection })]);
    expect(other.held_sources_json).toEqual([]);

    // What rests on nothing of anybody's goes first, and alone.
    const first = await organise({ operations: [topic(other.id, "召回：召回基线方案选择", "召回先用 BM25。")] });
    expect(first.asked.entries.map((item: any) => item.entry_id)).toEqual([other.id]);
    const second = await organise({ operations: [topic(mail.id, "报价：供应商报价比较", "蓝鲸供应商每吨 4200 元，含运费。")] });
    expect(second.asked.entries.map((item: any) => item.entry_id)).toEqual([mail.id]);
    const recall = (await documents()).find(doc => doc.title.includes("召回基线"))!, quote = (await documents()).find(doc => doc.title.includes("报价"))!;
    expect([await visibility(recall.note_id), await visibility(quote.note_id)]).toEqual(["space_shared", "private"]);
    expect((await state()).held).toMatchObject({ mail: true, others_read_project: false, note_ids: expect.arrayContaining([quote.note_id]) });

    // Somebody joins: they read the rest, and neither the held document nor a list or a title that names it.
    const joined = await member();
    const theirs = await state(joined);
    expect(JSON.stringify(theirs)).not.toMatch(/4200|报价|蓝鲸/);
    expect(theirs.documents.map((doc: any) => doc.note_id)).toContain(recall.note_id);
    expect(theirs.withheld_documents).toBeGreaterThan(0);
    // And a later turn of the conversation that read the mail says nothing of it to them.
    const later = await turn({ session: run.session_id! });
    expect(await capture(later, "每吨 4200 元的报价可以接受。")).toMatchObject({ audience: "private", restriction: "mail_not_shared", kept_private: expect.stringContaining("Say so once") });

    // The owner allows the mailbox's results once: what was held opens, and what was kept back is recorded by itself.
    await withQueryableTransaction(db.pool, tx => allowProjectResults(tx, { spaceId: at.space, projectId: at.project, ownerUserId: at.owner, connectionId: box.connection }, async purpose => { const id = randomUUID(); await consent(at.owner, box.connection, purpose, id); return id; }));
    await withQueryableTransaction(db.pool, tx => releaseOnAuthorization(tx, { spaceId: at.space, projectId: at.project, ownerUserId: at.owner, connectionIds: [box.connection] }));
    expect(await visibility(quote.note_id)).toBe("space_shared");
    expect((await state(joined)).documents.map((doc: any) => doc.note_id)).toContain(quote.note_id);
    expect((await state(joined)).withheld_documents).toBe(0);
    expect(await withQueryableTransaction(db.pool, tx => recheckPrivateEntries(tx, at.space, at.project))).toMatchObject({ admitted: 0 });
  });

  it("goes on reading a held document in later turns, and what is said from it stays held; an unrelated turn elsewhere is not touched", async () => {
    const box = await mailbox(), run = await turn({});
    await readMail(run.id, box);
    await capture(run, "蓝鲸供应商报价每吨 4200 元。");
    const [mail] = await entries();
    await organise({ operations: [topic(mail.id, "报价：供应商报价比较", "蓝鲸供应商每吨 4200 元。")] });
    const reading = await turn({ message: "打开报价那篇" });
    const read = await readWorkDocs(db.pool, reading, { documents: ["供应商报价比较"] });
    expect(JSON.stringify(read.documents)).toContain("4200");
    await capture(reading, "据此选蓝鲸。");
    const unrelated = await turn({ message: "下周做验收" });
    await capture(unrelated, "验收流程先写检查单。");
    const [, second, third] = await entries();
    expect(second.held_sources_json).toEqual([expect.objectContaining({ kind: "mail" })]);
    expect(third.held_sources_json).toEqual([]);
  });
});

describe("a Project several people read", () => {
  it("keeps what rests on unshared mail with its owner, records the rest of the same turn, and says so only to them", async () => {
    await member();
    const box = await mailbox(), session = await shared();
    await message(session, "user", "会议定在周五下午，地点改到 302 室。");
    const run = await inShared(session);
    await readMail(run.id, box);
    const told = await capture(run, "会议定在周五下午。", "对方在信里接受了 9 月交付。");
    expect(told).toMatchObject({ recorded: 2, audience: "mixed", restriction: "mail_not_shared" });
    // Others hear this conversation: they are not told that something was kept from them.
    expect(told.kept_private).toContain("do not mention it here");
    expect((await entries()).map(row => [row.summary, row.audience, row.restriction])).toEqual([["会议定在周五下午。", "project", null], ["对方在信里接受了 9 月交付。", "private", "mail_not_shared"]]);
  });

  it("does not take a later turn's word that something came from elsewhere, nor lose the mail behind a copied conversation", async () => {
    await member();
    const box = await mailbox(), session = await shared(), run = await inShared(session);
    await readMail(run.id, box);
    // The Agent put it in the conversation; a turn that read nothing repeats it.
    await message(session, "assistant", "对方接受了 9 月交付。");
    expect(await capture(await inShared(session), "对方接受了 9 月交付。")).toMatchObject({ audience: "private", restriction: "mail_not_shared" });
    // Copied into another conversation, it is still that mail.
    const other = await shared();
    const copied = await message(other, "user", "对方接受了 9 月交付。");
    await db.pool.query(`UPDATE messages SET role='system', metadata_json=$2::jsonb WHERE id=$1`, [copied, JSON.stringify({ room_display: "reference", reference: { kind: "thread", source_id: session } })]);
    expect(await capture(await inShared(other), "对方接受了 9 月交付。")).toMatchObject({ audience: "private" });
  });

  it("weighs whose content it is: another person's stays protected, an ordinary web page does not count", async () => {
    const other = await member(), session = await shared();
    const run = await inShared(session);
    await taint(run.id, { ordinary_source_owner_user_ids: [other], ordinary_owner_user_ids: [other], non_instructing_owner_user_ids: [other] });
    expect(await capture(run, "对方笔记里的估算是三周。")).toMatchObject({ audience: "private", restriction: "private_source" });
    const page = await shared(), quoted = await message(page, "user", "网页写明规格是 5 伏。");
    await db.pool.query(`UPDATE messages SET metadata_json=$2::jsonb WHERE id=$1`, [quoted, JSON.stringify({ reference: { trust: "external_untrusted" } })]);
    expect(await capture(await inShared(page), "公开规格是 5 伏。")).toMatchObject({ audience: "project", restriction: null });
  });

  it("the owner's authorization covers every Agent, conversation and background pass; an earlier read consent alone never does", async () => {
    await member();
    const box = await mailbox(), session = await shared(), run = await inShared(session);
    await readMail(run.id, box);
    expect(await capture(run, "对方接受了 9 月交付。")).toMatchObject({ audience: "private" });
    await consent(at.owner, box.connection, "project_results");
    const again = await inShared(session);
    await readMail(again.id, box);
    expect(await capture(again, "首批数量定为 40 台。")).toMatchObject({ audience: "project", restriction: null });
    // What was kept back before is judged again and recorded as an entry of its own; the private one is closed, not turned public.
    expect(await withQueryableTransaction(db.pool, tx => recheckPrivateEntries(tx, at.space, at.project))).toMatchObject({ admitted: 1, kept: 0 });
    const rows = await entries(), old = rows.find(row => row.audience === "private")!;
    expect(old.status).toBe("discarded");
    expect(rows.find(row => row.source_entry_id === old.id)).toMatchObject({ audience: "project", summary: "对方接受了 9 月交付。" });
    // Looked at again, nothing is recorded twice.
    expect(await withQueryableTransaction(db.pool, tx => recheckPrivateEntries(tx, at.space, at.project))).toMatchObject({ admitted: 0 });
    // Taken back, new results stop.
    await db.pool.query(`UPDATE plugin_data_grants SET status='revoked', revoked_at=now() WHERE connection_id=$1 AND purpose='project_results'`, [box.connection]);
    const after = await inShared(session);
    await readMail(after.id, box);
    expect(await capture(after, "二批数量定为 60 台。")).toMatchObject({ audience: "private", restriction: "mail_not_shared" });
  });

  it("another person's mailbox and one whose owner is unknown stay protected whoever allowed theirs", async () => {
    const other = await member(), session = await shared();
    const mine = await mailbox(), theirs = await mailbox(other);
    await consent(at.owner, mine.connection, "project_results");
    const run = await inShared(session);
    await readMail(run.id, theirs);
    expect(await capture(run, "甲方预算上限三十万。")).toMatchObject({ audience: "private", restriction: "mail_not_shared" });
    const unknown = await inShared(await shared());
    await taint(unknown.id, { plugin_reads: [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: null }] });
    expect(await capture(unknown, "乙方预算上限二十万。")).toMatchObject({ audience: "private", restriction: "source_unresolved" });
  });

  it("lets the owner confirm their own kept record for the Project, never one resting on somebody else's", async () => {
    const other = await member(), session = await shared(), box = await mailbox();
    const run = await inShared(session);
    await readMail(run.id, box);
    await capture(run, "对方接受了 9 月交付。");
    const [kept] = await entries();
    expect((await state()).entries.find((entry: any) => entry.id === kept.id)).toMatchObject({ shareable: true, restriction: "mail_not_shared" });
    expect((await state(other)).entries).toEqual([]);
    expect((await command("POST", `/entries/${kept.id}/share`, { text: "交付时间：9 月。", confirm: true })).statusCode).toBe(200);
    const mixed = await inShared(session);
    await taint(mixed.id, { ordinary_source_owner_user_ids: [other], ordinary_owner_user_ids: [other], non_instructing_owner_user_ids: [other] });
    await capture(mixed, "对方笔记里的估算是三周。");
    const second = (await entries()).find(row => row.summary.includes("三周"))!;
    expect((await command("POST", `/entries/${second.id}/share`, { text: "估算三周。", confirm: true })).statusCode).toBe(409);
  });
});

describe("history read back", () => {
  it("reads what a conversation said apart from its mail, counts it as left out in part, and reads the rest once by itself when allowed", async () => {
    await member();
    const box = await mailbox(), session = await shared(), day = 24 * 3_600_000;
    const said = async (role: "user" | "assistant", content: string, ago: number) => {
      const id = await message(session, role, content);
      await db.pool.query(`UPDATE messages SET created_at=now() - make_interval(secs => $2) WHERE id=$1`, [id, ago * day / 1000]);
      return id;
    };
    const before = await said("user", "召回先用 BM25。", 20);
    const run = await inShared(session);
    await readMail(run.id, box);
    await db.pool.query(`UPDATE runs SET created_at=now() - interval '15 days' WHERE id=$1`, [run.id]);
    const from = await said("assistant", "来信说每吨 4200 元。", 14);
    const range = { from: new Date(Date.now() - 30 * day).toISOString(), to: new Date().toISOString() };
    const settled = async (runId: string, summary: string, source: string) => {
      const sent = JSON.parse((await one(`SELECT instruction FROM runs WHERE id=$1`, [runId])).instruction);
      replyWithStructuredOutput({ entries: [{ kind: "decision", summary, detail: null, topic: null, message_id: source }] });
      await expect(performQueuedProviderTaskJob(db.pool, h.config(), runId)).resolves.toMatchObject({ status: "completed" });
      return sent.messages.map((item: { message_id: string }) => item.message_id);
    };
    const queued = await h.ok("POST", "/backfill", range);
    expect(queued).toMatchObject({ outcome: "queued", message_count: 1, skipped_conversations: 1 });
    expect(await settled(queued.run_id, "召回先用 BM25。", before)).toEqual([before]);
    const reread = () => withQueryableTransaction(db.pool, async tx => recheckSkippedConversations(tx, (await loadWorkDocSettings(tx, at.space, at.project, { lock: "update" }))!));
    // Nothing changed: nothing is read again.
    expect(await reread()).toBeNull();
    await db.pool.query(`UPDATE project_work_doc_jobs SET status='cancelled', finished_at=now() WHERE space_id=$1 AND status IN ('queued','running')`, [at.space]);
    await consent(at.owner, box.connection, "project_results");
    const job = await reread();
    expect(job).toEqual(expect.any(String));
    const again = await one(`SELECT run_id, requested_by_user_id FROM project_work_doc_jobs WHERE id=$1`, [job]);
    expect(again.requested_by_user_id).toBe(at.owner);
    expect(await settled(again.run_id, "供应商报价每吨 4200 元。", from)).toEqual([before, from]);
    expect((await entries()).map(row => [row.summary, row.audience])).toEqual([["召回先用 BM25。", "project"], ["供应商报价每吨 4200 元。", "project"]]);
    await db.pool.query(`UPDATE project_work_doc_jobs SET status='cancelled', finished_at=now() WHERE space_id=$1 AND status IN ('queued','running')`, [at.space]);
    expect(await reread()).toBeNull();
  });

  it("keeps a range nothing of which could be read yet, however many came after it, and reads it by itself once it may be", async () => {
    await member();
    const box = await mailbox(), session = await shared(), day = 24 * 3_600_000;
    const run = await inShared(session);
    await readMail(run.id, box);
    await db.pool.query(`UPDATE runs SET created_at=now() - interval '15 days' WHERE id=$1`, [run.id]);
    const id = await message(session, "assistant", "来信说每吨 4200 元。");
    await db.pool.query(`UPDATE messages SET created_at=now() - interval '14 days' WHERE id=$1`, [id]);
    const range = { from: new Date(Date.now() - 30 * day).toISOString(), to: new Date().toISOString() };
    const asked = await h.ok("POST", "/backfill", range);
    expect(asked).toMatchObject({ outcome: "nothing_found", skipped_conversations: 1 });
    expect((await state()).backfills).toMatchObject([{ status: "completed", skipped_conversations: 1, messages_done: 0 }]);
    // Asked again, it is the same request.
    await h.ok("POST", "/backfill", { ...range, to: new Date().toISOString() });
    expect((await state()).backfills).toHaveLength(1);
    // Many later ones that also left something out that stays out.
    await db.pool.query(`INSERT INTO project_work_doc_backfills (id, space_id, project_id, requested_by_user_id, scope, range_from, range_to, status, route_hash, credential_hash, skipped_sessions_json, created_at, updated_at)
      SELECT gen_random_uuid()::text, b.space_id, b.project_id, b.requested_by_user_id, b.scope, b.range_from - make_interval(days => n), b.range_from, 'completed', b.route_hash, b.credential_hash, jsonb_build_array(gen_random_uuid()::text), now() + make_interval(secs => n), now()
        FROM project_work_doc_backfills b, generate_series(1,30) n WHERE b.space_id=$1`, [at.space]);
    const upkeep = async () => { await db.pool.query(`UPDATE project_work_doc_settings SET upkeep_checked_at=NULL WHERE space_id=$1`, [at.space]); await runWorkDocsUpkeep(db.pool); return one(`SELECT kind, requested_by_user_id, run_id FROM project_work_doc_jobs WHERE space_id=$1`, [at.space]); };
    expect(await upkeep()).toBeUndefined();
    await consent(at.owner, box.connection, "project_results");
    // The Project had no document and no organisation yet: the range is reason enough to look.
    const job = await upkeep();
    expect(job).toMatchObject({ kind: "backfill", requested_by_user_id: at.owner });
    expect(JSON.parse((await one(`SELECT instruction FROM runs WHERE id=$1`, [job.run_id])).instruction).messages.map((item: any) => item.message_id)).toEqual([id]);
  });

  it("passes over somebody who may no longer ask, holding neither the others' ranges nor the rest of the upkeep back; another failure is still one", async () => {
    const left = await member(), box = await mailbox(), session = await shared(), day = 24 * 3_600_000;
    const run = await inShared(session);
    await readMail(run.id, box);
    await db.pool.query(`UPDATE runs SET created_at=now() - interval '15 days' WHERE id=$1`, [run.id]);
    const id = await message(session, "assistant", "来信说每吨 4200 元。");
    await db.pool.query(`UPDATE messages SET created_at=now() - interval '14 days' WHERE id=$1`, [id]);
    expect(await h.ok("POST", "/backfill", { from: new Date(Date.now() - 30 * day).toISOString(), to: new Date().toISOString() })).toMatchObject({ outcome: "nothing_found", skipped_conversations: 1 });
    // The one who left asked first, and theirs is looked at first whatever the order of ids.
    for (const first of [true, false]) await db.pool.query(`INSERT INTO project_work_doc_backfills SELECT (jsonb_populate_record(b, jsonb_build_object('id', gen_random_uuid()::text, 'requested_by_user_id', $2::text, 'created_at', now() - make_interval(days => $3)))).* FROM project_work_doc_backfills b WHERE b.space_id=$1 AND b.requested_by_user_id=$4`, [at.space, left, first ? 9 : 8, at.owner]);
    await db.pool.query(`UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2`, [at.project, left]);
    await capture(await turn({ message: "先记一条。" }), "先记一条。");
    await consent(at.owner, box.connection, "project_results");
    const theirs = async () => (await db.pool.query(`SELECT status, jsonb_array_length(skipped_sessions_json) AS skipped FROM project_work_doc_backfills WHERE space_id=$1 AND requested_by_user_id=$2`, [at.space, left])).rows;
    // Not a refusal but a fault: it is not swallowed with it.
    await expect(withQueryableTransaction(db.pool, async tx => {
      const settings = (await loadWorkDocSettings(tx, at.space, at.project, { lock: "update" }))!;
      const query = (sql: string, params?: unknown[]) => sql.includes("INSERT INTO project_work_doc_backfills") ? Promise.reject(new Error("the store failed")) : tx.query(sql, params);
      return recheckSkippedConversations({ query } as typeof tx, settings);
    })).rejects.toThrow("the store failed");
    await db.pool.query(`UPDATE project_work_doc_settings SET upkeep_checked_at=NULL WHERE space_id=$1`, [at.space]);
    await runWorkDocsUpkeep(db.pool);
    expect((await db.pool.query(`SELECT kind, requested_by_user_id FROM project_work_doc_jobs WHERE space_id=$1 AND kind='backfill'`, [at.space])).rows).toEqual([{ kind: "backfill", requested_by_user_id: at.owner }]);
    expect((await one(`SELECT upkeep_checked_at FROM project_work_doc_settings WHERE space_id=$1`, [at.space])).upkeep_checked_at).not.toBeNull();
    expect(await theirs()).toEqual([{ status: "completed", skipped: 1 }, { status: "completed", skipped: 1 }]);
  });

  it("judges every record kept back in one look, however many there are, and looks at none twice", async () => {
    await member();
    const box = await mailbox(), session = await shared(), run = await inShared(session);
    await readMail(run.id, box);
    await capture(run, "对方接受了 9 月交付。");
    await db.pool.query(`INSERT INTO project_work_doc_entries SELECT (jsonb_populate_record(e, jsonb_build_object('id', gen_random_uuid()::text, 'summary', '第 ' || n || ' 条', 'content_hash', md5(n::text), 'updated_at', now() - interval '1 day'))).* FROM project_work_doc_entries e, generate_series(1,449) n WHERE e.space_id=$1`, [at.space]);
    const look = () => withQueryableTransaction(db.pool, tx => recheckPrivateEntries(tx, at.space, at.project));
    expect(await look()).toMatchObject({ admitted: 0, kept: 450 });
    // The last ones too: allowed, all of them come in at the next look.
    await consent(at.owner, box.connection, "project_results");
    expect(await look()).toMatchObject({ admitted: 450, kept: 0 });
    expect(await look()).toMatchObject({ admitted: 0, duplicates: 0, kept: 0 });
  });
});

describe("what a person calls confidential", () => {
  it("is exactly the passage they named, and what is said from it; the rest of the conversation is recorded", async () => {
    const run = await turn({ message: "底价是 380 万。验收标准改成三轮。" }), session = run.session_id!;
    await capture(run, "底价是 380 万。", "验收标准改成三轮。");
    const marked = await confidentialWorkDocs(db.pool, run, { operation: "mark", scope: "excerpt", excerpt: "底价是 380 万" }, null);
    expect(marked).toMatchObject({ ok: true, marked: 1, withdrawn_records: 1 });
    expect((await entries()).map(row => [row.audience, row.restriction])).toEqual([["private", "confidential"], ["project", null]]);
    // A later turn restates it; another says something unrelated.
    const later = await turn({ session, message: "继续" });
    expect(await capture(later, "谈判不低于 380 万。")).toMatchObject({ audience: "private", restriction: "confidential" });
    const typed = await turn({ session, message: "验收人选定小组轮值。" });
    expect(await capture(typed, "验收人选定小组轮值。")).toMatchObject({ audience: "project" });
    // Lifted by its owner, it may be recorded again.
    const [mark] = (await state()).confidential_marks;
    expect(mark).toMatchObject({ kind: "excerpt", preview: "底价是 380 万" });
    expect((await command("POST", `/confidential/${mark.id}/lift`)).statusCode).toBe(200);
    expect(await withQueryableTransaction(db.pool, tx => recheckPrivateEntries(tx, at.space, at.project))).toMatchObject({ admitted: 2 });
  });

  it("takes back what was already organised from it, leaves everything else in the document, and is nobody else's to lift", async () => {
    const other = await member(), session = await shared();
    await message(session, "user", "底价是 380 万。");
    const run = await inShared(session);
    await capture(run, "底价是 380 万。");
    await message(session, "user", "付款分两期。");
    await capture(await inShared(session), "付款分两期。");
    const [price, pay] = await entries();
    await organise({ operations: [topic(price.id, "合同：合同条款与价格", "底价是 380 万。"), { entry_ids: [pay.id], new_document_title: "合同：合同条款与价格", section: "付款", markdown: "付款分两期。" }] });
    const note = await noteOf("11");
    expect(await textOf(note)).toContain("380");
    expect(await confidentialWorkDocs(db.pool, run, { operation: "mark", scope: "excerpt", excerpt: "底价是 380 万" }, null)).toMatchObject({ ok: true, removed_passages: 1, history: expect.any(String) });
    expect(await textOf(note)).not.toContain("380");
    expect(await textOf(note)).toContain("付款分两期。");
    const mark = await one(`SELECT id FROM project_confidential_marks WHERE session_id=$1`, [session]);
    const theirRun = await inShared(session, other);
    expect(await confidentialWorkDocs(db.pool, theirRun, { operation: "lift", mark_id: mark.id }, null)).toMatchObject({ ok: false, reason: "mark_not_found" });
    expect(await confidentialWorkDocs(db.pool, theirRun, { operation: "mark", scope: "excerpt", excerpt: "底价是 380 万" }, null)).toMatchObject({ ok: false, reason: "not_theirs" });
  });

  it("is lifted by whoever made it, a reader who cannot write the Project included, and by nobody else", async () => {
    const reader = await member("reader"), run = await turn({ user: reader, message: "我们的底价是 380 万。" });
    expect(await confidentialWorkDocs(db.pool, run, { operation: "mark", scope: "conversation" }, null)).toMatchObject({ ok: true });
    const [mark] = (await state(reader)).confidential_marks;
    expect((await state()).confidential_marks).toEqual([]);
    expect((await command("POST", `/confidential/${mark.id}/lift`)).statusCode).toBe(404);
    h.as(reader);
    expect((await command("POST", `/confidential/${mark.id}/lift`)).statusCode).toBe(200);
    expect((await command("POST", "/structure")).statusCode).toBe(404);
    expect((await state(reader)).confidential_marks).toEqual([]);
  });

  it("covers one mail by name, or a whole conversation, and never an unattended turn's say", async () => {
    const box = await mailbox();
    await consent(at.owner, box.connection, "project_results");
    const run = await turn({}), session = run.session_id!;
    await readMail(run.id, box, "mail-1");
    expect(await confidentialWorkDocs(db.pool, run, { operation: "mark", scope: "mail", mail_id: "mail-2" }, null)).toMatchObject({ ok: false, reason: "mail_not_read_here" });
    expect(await confidentialWorkDocs(db.pool, run, { operation: "mark", scope: "mail", mail_id: "mail-1" }, null)).toMatchObject({ ok: true });
    expect(await capture(run, "对方只肯出 20 万。")).toMatchObject({ audience: "private", restriction: "confidential" });
    const whole = await turn({ message: "我们先随便聊聊预算。" });
    expect(await confidentialWorkDocs(db.pool, whole, { operation: "mark", scope: "conversation" }, null)).toMatchObject({ ok: true });
    expect(await capture(whole, "我们先随便聊聊预算。")).toMatchObject({ audience: "private", restriction: "confidential" });
    expect(await capture(await turn({ message: "预算另议。" }), "预算另议。")).toMatchObject({ audience: "project" });
    const nightly = await turn({ session });
    await db.pool.query(`UPDATE runs SET trigger_origin='automation' WHERE id=$1`, [nightly.id]);
    expect(await confidentialWorkDocs(db.pool, { ...nightly, trigger_origin: "automation" } as never, { operation: "list" }, null)).toMatchObject({ ok: false, reason: "unattended_origin" });
  });
});
