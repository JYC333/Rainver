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

/** What a Project held under 0060, when a hold went with its document: what is left of it is taken over closed, and stays so until its owner opens it. */
it("takes over directories, groups and replaced documents of 0060 without opening what a deleted document may have kept", async () => {
  await migrateBeforeDeveloperStep(db.pool, "0061_work_docs_lasting_holds.sql");
  const [space, owner, project, joined] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string];
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: joined });
  await db.pool.query(`INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, joined]);
  const identity = { spaceId: space, userId: owner }, repo = new PgKnowledgeRepository(db.pool), parent = await repo.ensureProjectNotesCollection(identity, project);
  const folderOf = async (name: string, under: string) => { const id = randomUUID(); await db.pool.query(`INSERT INTO note_collections (id, space_id, parent_id, name, system_role, sort_order, is_system, is_hidden, created_at, updated_at) VALUES ($1,$2,$3,$4,'normal',0,false,false,now(),now())`, [id, space, under, name]); return id; };
  const folder = await folderOf("项目文档", String(parent.id));
  await db.pool.query(`INSERT INTO project_work_doc_settings (project_id, space_id, structure_version, method_release, history_boundary_at, folder_id, groups_json, initialized_at, created_at, updated_at)
    VALUES ($1,$2,'wd-structure-1','wd-method-2.0.0',now(),$3,$4::jsonb,now(),now(),now())`, [project, space, folder, JSON.stringify([{ number: 1, title: "蓝鲸", status: "open", held_by: owner }])]);
  const document = async (slot: string, title: string, over: { group?: number; directory?: string; held?: boolean } = {}) => {
    const id = String((await repo.createNote(identity, { title, collection_id: folder, content_format: "prosemirror_json", content_json: { type: "doc", content: [{ type: "paragraph", attrs: { blockId: randomUUID() }, content: [{ type: "text", text: "原文。" }] }] } })).id);
    await db.pool.query(`INSERT INTO project_work_doc_documents (space_id, note_id, project_id, collection_id, slot_code, group_number, status, structure_version, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,'active','wd-structure-1',now(),now())`, [space, id, project, over.directory ?? null, slot, over.group ?? null]);
    await db.pool.query(`UPDATE space_objects SET visibility=$2, owner_user_id=$3 WHERE id=$1`, [id, over.held ? "private" : "space_shared", owner]);
    if (over.held) await db.pool.query(`INSERT INTO project_work_doc_sources (id, space_id, project_id, note_id, owner_user_id, kind, previous_visibility, created_at) VALUES ($1,$2,$3,$4,$5,'private','space_shared',now())`, [randomUUID(), space, project, id, owner]);
    return id;
  };
  const directory = async (name: string) => { const id = randomUUID(); await db.pool.query(`INSERT INTO project_work_doc_collections (id, space_id, project_id, name, goal, acceptance, groups_json, evidence_json, created_by_user_id, folder_id, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'签字','[]','{}',$6,$7,now(),now())`, [id, space, project, name, `${name}的目标`, owner, await folderOf(name, folder)]); return id; };
  // One emptied for good, one everybody has, one kept with its 00 there; and a group whose held document is gone while another is left.
  const emptied = await directory("蓝鲸谈判"), open = await directory("评测平台"), kept = await directory("白鹭合同");
  await document("00", "00. 顶层：评测平台索引", { directory: open });
  const keptTop = await document("00", "00. 顶层：白鹭合同索引", { directory: kept, held: true });
  const oldTop = await document("00", "00. 顶层：项目索引与阅读协议", { held: true }), newTop = await document("00", "00. 顶层：项目索引与阅读协议");
  // Two of one number that were never kept to anybody: not for a migration to choose between.
  await document("01", "01. 背景：甲"); await document("01", "01. 背景：乙");
  const left = await document("11", "11. 交付：交付安排与分工", { group: 1, held: true });

  expect((await convertDeveloperMigrationPrefix(db.pool)).pending).toContain("0061_work_docs_lasting_holds");
  const rows = (await db.pool.query(`SELECT note_id, collection_id, slot_code, group_number FROM project_work_doc_sources WHERE project_id=$1 AND released_at IS NULL`, [project])).rows;
  const real = [keptTop, oldTop, left], ghosts = rows.filter(row => !real.includes(row.note_id));
  expect(rows.filter(row => real.includes(row.note_id)).map(row => [row.note_id, row.collection_id, row.slot_code, row.group_number]).sort()).toEqual([[keptTop, kept, "00", null], [oldTop, null, "00", null], [left, null, "11", 1]].sort());
  expect(ghosts.map(({ collection_id, slot_code, group_number }) => [collection_id, slot_code, group_number]).sort()).toEqual([[emptied, "00", null], [null, null, 1]].sort());
  expect((await db.pool.query(`SELECT note_id FROM project_work_doc_documents WHERE project_id=$1 AND superseded_at IS NOT NULL`, [project])).rows).toEqual([{ note_id: oldTop }]);

  const refresh = () => withQueryableTransaction(db.pool, tx => withNoteWrites(tx, async scope => {
    await ensureStructure(scope, (await readWorkDocSettings(scope.db, space, project))!);
    for (const set of (await loadSets(scope.db, (await readWorkDocSettings(scope.db, space, project))!)).reverse()) await syncNavigation(scope, set, { runId: null, ensureLeads: true });
  }));
  const release = (noteIds?: string[]) => withQueryableTransaction(db.pool, tx => releaseDocuments(tx, { spaceId: space, projectId: project, ownerUserId: owner, ...(noteIds && { noteIds }) }));
  const told = async () => { const seen = await workDocsState(db.pool, space, project, joined); return { directories: seen.directories.map(item => item.name).sort(), group: seen.settings.groups[0]!.title }; };
  await refresh();
  expect(await told()).toEqual({ directories: ["评测平台"], group: "（内容未向项目开放）" });
  expect((await workDocsState(db.pool, space, project, owner)).directories.map(item => item.name).sort()).toEqual(["白鹭合同", "蓝鲸谈判", "评测平台"].sort());
  // The document that is left does not speak for the one that is gone.
  await release([left]);
  await refresh();
  expect((await told()).group).toBe("（内容未向项目开放）");
  await release();
  await refresh();
  expect(await told()).toEqual({ directories: ["白鹭合同", "蓝鲸谈判", "评测平台"].sort(), group: "蓝鲸" });
  expect((await workDocsState(db.pool, space, project, joined)).documents.filter(doc => doc.slot_code === "00" && doc.collection_id === null).map(doc => [doc.note_id, doc.superseded]).sort()).toEqual([[oldTop, true], [newTop, false]].sort());
});
