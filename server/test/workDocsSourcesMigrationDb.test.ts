import { convertDeveloperMigrationPrefix, migrateBeforeDeveloperStep } from "./support/projectWorkDocsReleaseMigration.js";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { migrate } from "../src/db/migrator.js";
import { withNoteWrites } from "../src/modules/knowledge/noteWriter.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { recoverInternalReviews } from "../src/modules/projectWorkDocs/consolidation.js";
import { ensureStructure } from "../src/modules/projectWorkDocs/navigation.js";
import { listWorkDocuments } from "../src/modules/projectWorkDocs/documents.js";
import { openDirectory } from "../src/modules/projectWorkDocs/restructure.js";
import { mainSet } from "../src/modules/projectWorkDocs/sets.js";
import { readWorkDocSettings } from "../src/modules/projectWorkDocs/settings.js";
import { workDocsState } from "../src/modules/projectWorkDocs/state.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { mailboxesSharingResults } from "../src/modules/sources/gmail/gmailProjectResults.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename, { empty: true });

/** What a Project held before 0058–0059: its documents, waiting records and mailbox permission, taken over as they are. */
it("keeps documents, numbers, records and narrow permissions as they were, and widens none of them", async () => {
  await migrateBeforeDeveloperStep(db.pool, "0058_project_work_doc_directories.sql");
  const [space, owner, project, session] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string];
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  const identity = { spaceId: space, userId: owner }, repo = new PgKnowledgeRepository(db.pool);
  const parent = await repo.ensureProjectNotesCollection(identity, project);
  const folder = randomUUID();
  await db.pool.query(`INSERT INTO note_collections (id, space_id, parent_id, name, system_role, sort_order, is_system, is_hidden, created_at, updated_at) VALUES ($1,$2,$3,'项目文档','normal',0,false,false,now(),now())`, [folder, space, parent.id]);
  const groups = [...Array.from({ length: 8 }, (_, i) => ({ number: i + 1, title: `阶段${i + 1}`, status: "closed" })), { number: 10, title: "阶段十", status: "open" }];
  await db.pool.query(`INSERT INTO project_work_doc_settings (project_id, space_id, structure_version, method_release, history_boundary_at, folder_id, groups_json, initialized_at, created_at, updated_at)
    VALUES ($1,$2,'wd-structure-1','wd-method-1.4.0',now(),$3,$4::jsonb,now(),now(),now())`, [project, space, folder, JSON.stringify(groups)]);
  const document = async (slot: string, title: string, group: number | null, text: string) => {
    const id = String((await repo.createNote(identity, { title, collection_id: folder, content_format: "prosemirror_json", content_json: { type: "doc", content: [{ type: "paragraph", attrs: { blockId: randomUUID() }, content: [{ type: "text", text }] }] } })).id);
    await db.pool.query(`INSERT INTO project_work_doc_documents (space_id, note_id, project_id, slot_code, group_number, status, structure_version, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'active','wd-structure-1',now(),now())`, [space, id, project, slot, group]);
    return id;
  };
  const top = await document("00", "00. 顶层：项目索引与阅读协议", null, "原有的顶层说明。");
  const late = await document("101", "101. 召回：召回基线方案选择", 10, "召回先用 BM25。");
  await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, user_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'旧对话','active',now(),now())`, [session, space, project, owner]);
  const record = async (summary: string, audience: string, status: string, reason: string | null) => {
    const id = randomUUID();
    await db.pool.query(`INSERT INTO project_work_doc_entries (id, space_id, project_id, kind, summary, source_kind, source_session_id, source_occurred_at, audience, owner_user_id, status, review_reason, suggestion_json, dedupe_key, created_at, updated_at)
      VALUES ($1,$2,$3,'decision',$4,'shared',$5,now(),$6,$7,$8,$9,$10::jsonb,$11,now(),now())`, [id, space, project, summary, session, audience, owner, status, reason, reason && JSON.stringify({ note_id: late, text: summary, reason: "怎么写？" }), randomUUID().replaceAll("-", "")]);
    return id;
  };
  const suggested = await record("改成混合召回。", "project", "needs_review", "suggestion"), doubtful = await record("首批 40 还是 60。", "project", "needs_review", "low_confidence"), kept = await record("只给自己看的结论。", "private", "pending", null);
  // A mailbox allowed for reading only, and one whose owner had Agent reads off.
  const connection = async (on: boolean) => {
    const id = randomUUID(), credential = randomUUID();
    await db.pool.query(`INSERT INTO credentials (id,space_id,owner_user_id,name,credential_type,secret_ref,scopes_json,created_at,updated_at) VALUES ($1,$2,$3,'Gmail','gmail_oauth','enc:test','[]',now(),now())`, [credential, space, owner]);
    await db.pool.query(`INSERT INTO gmail_connections (id,space_id,owner_user_id,google_subject,mailbox_email,credential_id,status,generation,granted_scopes,connected_at,agent_read_enabled,created_at,updated_at)
      VALUES ($1::varchar,$2,$3,$1::text,$1::text || '@example.test',$4,'active',1,'[]',now(),$5,now(),now())`, [id, space, owner, credential, on]);
    return id;
  };
  const reading = await connection(true), off = await connection(false);
  await db.pool.query(`INSERT INTO plugin_data_grants (id,space_id,plugin_id,toolset,data_class,scope,data_owner_user_id,granted_by_user_id,plugin_version,authority_hash,expanded_json,status,project_id,connection_id,connection_generation,purpose,created_at,updated_at)
    VALUES ($1,$2,'core:gmail','read','sensitive','project',$3,$3,'1','test','[]','active',$4,$5,1,'on_demand_read',now(),now())`, [randomUUID(), space, owner, project, reading]);
  const notes = async () => (await db.pool.query(`SELECT so.id, so.title, so.visibility, n.version, n.content_json, d.slot_code, d.group_number FROM space_objects so JOIN notes n ON n.object_id=so.id JOIN project_work_doc_documents d ON d.note_id=so.id ORDER BY d.slot_code`)).rows;
  const before = await notes();

  expect((await convertDeveloperMigrationPrefix(db.pool)).pending).toEqual(expect.arrayContaining(["0058_project_work_doc_directories", "0059_project_work_doc_sources", "0060_work_docs_shared_index"]));
  expect((await migrate(db.pool, new URL("../migrations/", import.meta.url).pathname)).applied).toEqual([]);
  expect(await notes()).toEqual(before);
  // Reading was allowed, keeping results was not, and nothing turns the one into the other or a mailbox on.
  expect((await db.pool.query(`SELECT purpose, status FROM plugin_data_grants`)).rows).toEqual([{ purpose: "on_demand_read", status: "active" }]);
  expect([...await mailboxesSharingResults(db.pool, { spaceId: space, projectId: project, ownerUserId: owner })]).toEqual([]);
  expect((await db.pool.query(`SELECT id, agent_read_enabled, agent_read_enabled_at FROM gmail_connections ORDER BY agent_read_enabled`)).rows).toEqual([{ id: off, agent_read_enabled: false, agent_read_enabled_at: null }, { id: reading, agent_read_enabled: true, agent_read_enabled_at: null }]);

  // What waited is taken up by the organiser's own rules; what was private stays its owner's.
  await withQueryableTransaction(db.pool, tx => recoverInternalReviews(tx, space, project));
  const status = Object.fromEntries((await db.pool.query(`SELECT id, status, audience FROM project_work_doc_entries`)).rows.map(row => [row.id, `${row.audience} ${row.status}`]));
  expect(status).toEqual({ [suggested]: "project pending", [doubtful]: "project unplaced", [kept]: "private pending" });
  // The three-digit stage is still the present one, and the rest of the structure is made around what is there.
  await withQueryableTransaction(db.pool, tx => withNoteWrites(tx, async scope => ensureStructure(scope, (await readWorkDocSettings(scope.db, space, project))!)));
  const state = await workDocsState(db.pool, space, project, owner);
  expect(state.documents.map(doc => doc.slot_code).sort()).toEqual(["00", "01", "02", "101", "90"].sort());
  expect(state.documents.find(doc => doc.slot_code === "101")).toMatchObject({ note_id: late, group_number: 10, collection_id: null });
  expect(state.documents.find(doc => doc.slot_code === "00")!.note_id).toBe(top);
  expect(state).toMatchObject({ directories: [], confidential_marks: [], withheld_documents: 0 });

  // A directory made since takes a detail of the three-digit stage, which it numbers as its own first group; the old one stays.
  const moved = await withQueryableTransaction(db.pool, tx => withNoteWrites(tx, async scope => {
    const settings = (await readWorkDocSettings(scope.db, space, project))!, doc = (await listWorkDocuments(scope.db, space, project)).find(item => item.note_id === late)!;
    return openDirectory(scope, { spaceId: space, projectId: project, userId: owner, runId: null, source: "ai_adhoc" }, mainSet(settings), { name: "召回", goal: "召回可用。", acceptance: "首屏命中。", documents: [{ doc, overview: null }] });
  }));
  expect(moved!.groups).toMatchObject([{ number: 1, title: "阶段十", status: "open" }]);
  const filed = (await db.pool.query(`SELECT slot_code, group_number, collection_id FROM project_work_doc_documents WHERE project_id=$1 AND (note_id=$2 OR (collection_id IS NOT NULL AND slot_code='11')) ORDER BY slot_code DESC`, [project, late])).rows;
  expect(filed).toEqual([{ slot_code: "11", group_number: 1, collection_id: moved!.id }, { slot_code: "101", group_number: 10, collection_id: null }]);
  // Who is kept what, and what was called confidential, goes with the Project: nothing it owns stands in the way of its deletion or is left behind.
  await db.pool.query(`INSERT INTO project_confidential_marks (id, space_id, project_id, owner_user_id, kind, session_id, created_at) VALUES ($1,$2,$3,$4,'conversation',$5,now())`, [randomUUID(), space, project, owner, session]);
  await db.pool.query(`INSERT INTO project_work_doc_sources (id, space_id, project_id, note_id, owner_user_id, kind, connection_id, previous_visibility, created_at) VALUES ($1,$2,$3,$4,$5,'mail',$6,'space_shared',now())`, [randomUUID(), space, project, late, owner, reading]);
  // The Notes and the conversations are never taken by it: they go first, or the Project stays.
  await expect(db.pool.query(`DELETE FROM projects WHERE id=$1`, [project])).rejects.toMatchObject({ constraint: "space_objects_primary_project_id_fkey" });
  expect((await notes()).length).toBeGreaterThan(before.length);
  await db.pool.query(`DELETE FROM space_objects WHERE primary_project_id=$1`, [project]);
  await db.pool.query(`UPDATE sessions SET project_id=NULL WHERE project_id=$1`, [project]);
  await db.pool.query(`DELETE FROM projects WHERE id=$1`, [project]);
  for (const table of ["project_work_doc_settings", "project_work_doc_documents", "project_work_doc_collections", "project_work_doc_entries", "project_work_doc_changes", "project_work_doc_sources", "project_confidential_marks"]) {
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, table).toBe(0);
  }
});
