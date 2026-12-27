import { convertDeveloperMigrationPrefix, migrateBeforeDeveloperStep } from "./support/projectWorkDocsReleaseMigration.js";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { withNoteWrites } from "../src/modules/knowledge/noteWriter.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { releaseDocuments } from "../src/modules/projectWorkDocs/documentSources.js";
import { ensureStructure, syncNavigation } from "../src/modules/projectWorkDocs/navigation.js";
import { loadSets } from "../src/modules/projectWorkDocs/sets.js";
import { readWorkDocSettings } from "../src/modules/projectWorkDocs/settings.js";
import { workDocsState } from "../src/modules/projectWorkDocs/state.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename, { empty: true });

/**
 * Where 0059 had run on its own, a `00` or a lead could be held only for the list it kept (`navigation`), and its
 * history says the held titles. 0060 drops that distinction: such a document stays held like any other.
 */
it("keeps what 0059 held only for its list held, with its history; everybody gets their own, and its owner's release is the way back", async () => {
  await migrateBeforeDeveloperStep(db.pool, "0060_work_docs_shared_index.sql");
  const [space, owner, project, joined] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string];
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: joined });
  const identity = { spaceId: space, userId: owner }, repo = new PgKnowledgeRepository(db.pool);
  const parent = await repo.ensureProjectNotesCollection(identity, project), folder = randomUUID();
  await db.pool.query(`INSERT INTO note_collections (id, space_id, parent_id, name, system_role, sort_order, is_system, is_hidden, created_at, updated_at) VALUES ($1,$2,$3,'项目文档','normal',0,false,false,now(),now())`, [folder, space, parent.id]);
  await db.pool.query(`INSERT INTO project_work_doc_settings (project_id, space_id, structure_version, method_release, history_boundary_at, folder_id, groups_json, initialized_at, created_at, updated_at)
    VALUES ($1,$2,'wd-structure-1','wd-method-1.4.0',now(),$3,$4::jsonb,now(),now(),now())`, [project, space, folder, JSON.stringify([{ number: 1, title: "召回", status: "open" }])]);
  const document = async (slot: string, title: string, group: number | null, text: string) => {
    const id = String((await repo.createNote(identity, { title, collection_id: folder, content_format: "prosemirror_json", content_json: { type: "doc", content: [{ type: "paragraph", attrs: { blockId: randomUUID() }, content: [{ type: "text", text }] }] } })).id);
    await db.pool.query(`INSERT INTO project_work_doc_documents (space_id, note_id, project_id, slot_code, group_number, status, structure_version, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'active','wd-structure-1',now(),now())`, [space, id, project, slot, group]);
    await db.pool.query(`UPDATE space_objects SET visibility='space_shared' WHERE id=$1`, [id]);
    return id;
  };
  const top = await document("00", "00. 顶层：项目索引与阅读协议", null, "索引：11. 报价：蓝鲸供应商的报价"), lead = await document("10", "10. 召回：全局召回汇总与导读", 1, "导读：11. 报价：蓝鲸供应商的报价");
  const held = await document("11", "11. 报价：蓝鲸供应商的报价", 1, "蓝鲸每吨 4200 元。"), open = await document("12", "12. 召回：召回基线方案选择", 1, "召回先用 BM25。");
  // As the release that wrote them left them: the lists are held for the document they name, and only for that.
  for (const [note, navigation] of [[top, true], [lead, true], [held, false]] as const) {
    await db.pool.query(`INSERT INTO project_work_doc_sources (id, space_id, project_id, note_id, owner_user_id, kind, connection_id, previous_visibility, navigation, created_at) VALUES ($1,$2,$3,$4,$5,'mail',$6,'space_shared',$7,now())`, [randomUUID(), space, project, note, owner, "mailbox", navigation]);
    await db.pool.query(`UPDATE space_objects SET visibility='private', owner_user_id=$2 WHERE id=$1`, [note, owner]);
  }
  const rows = async () => (await db.pool.query(`SELECT so.id, so.visibility, so.owner_user_id, n.version, n.content_json, s.kind, s.released_at FROM space_objects so JOIN notes n ON n.object_id=so.id LEFT JOIN project_work_doc_sources s ON s.note_id=so.id WHERE so.id=ANY($1::varchar[]) ORDER BY so.id`, [[top, lead, held, open]])).rows;
  const before = await rows(), revisions = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM note_revisions WHERE note_id=ANY($1::varchar[])`, [[top, lead, held, open]])).rows[0].n;
  const history = await revisions();

  expect((await convertDeveloperMigrationPrefix(db.pool)).pending).toContain("0060_work_docs_shared_index");
  expect(await rows()).toEqual(before);
  expect(await revisions()).toBe(history);

  // Somebody else reads the Project: they get a 00 and a lead of their own that name nothing held.
  await db.pool.query(`INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, joined]);
  const refresh = () => withQueryableTransaction(db.pool, tx => withNoteWrites(tx, async scope => {
    const settings = (await readWorkDocSettings(scope.db, space, project))!;
    await ensureStructure(scope, settings);
    for (const set of (await loadSets(scope.db, settings)).reverse()) await syncNavigation(scope, set, { runId: null, ensureLeads: true });
  }));
  await refresh();
  const seen = async (user: string) => (await workDocsState(db.pool, space, project, user)).documents;
  const theirs = await seen(joined);
  expect(theirs.map(doc => doc.slot_code).sort()).toEqual(["00", "01", "02", "10", "12", "90"]);
  for (const old of [top, lead, held]) expect(theirs.map(doc => doc.note_id)).not.toContain(old);
  const said = (await db.pool.query(`SELECT string_agg(r.content_json::text, '') AS text FROM note_revisions r WHERE r.note_id=ANY($1::varchar[])`, [theirs.map(doc => doc.note_id)])).rows[0].text;
  expect(said).not.toContain("蓝鲸");
  expect((await rows()).filter(row => row.id !== open)).toEqual(before.filter(row => row.id !== open));

  // Its owner still has them, and allowing them is what opens them, history and all.
  expect((await seen(owner)).map(doc => doc.note_id)).toEqual(expect.arrayContaining([top, lead, held]));
  expect((await withQueryableTransaction(db.pool, tx => releaseDocuments(tx, { spaceId: space, projectId: project, ownerUserId: owner }))).sort()).toEqual([top, lead, held].sort());
  await refresh();
  const opened = await seen(joined);
  expect(opened.map(doc => doc.note_id)).toEqual(expect.arrayContaining([top, lead, held]));
  // The ones made since stay the present 00 and lead; the old ones are there beside them, as they were.
  const placed = (slot: string) => opened.filter(doc => doc.slot_code === slot).map(doc => [doc.note_id, doc.superseded]).sort();
  const made = (slot: string) => theirs.find(doc => doc.slot_code === slot)!.note_id;
  expect(placed("00")).toEqual([[top, true], [made("00"), false]].sort());
  expect(placed("10")).toEqual([[lead, true], [made("10"), false]].sort());
  const words = async (note: string) => JSON.stringify((await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [note])).rows[0].content_json);
  expect(await words(top)).toContain("索引：11. 报价：蓝鲸供应商的报价");
  expect(await words(made("00"))).toContain(held);
  await refresh();
  expect((await seen(joined)).filter(doc => doc.slot_code === "00" && !doc.superseded).map(doc => doc.note_id)).toEqual([made("00")]);
});
