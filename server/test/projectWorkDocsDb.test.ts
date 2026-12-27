import { developerMigrationSql } from "./support/projectWorkDocsReleaseMigration.js";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedConversationMessages, seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { performQueuedProviderTaskJob, providerTaskTestConfig, replyWithProviderFailure, replyWithStructuredOutput as replyStructured, replyWithStructuredOutputAfter as replyStructuredAfter, resetProviderReplies, seedTestModelProvider } from "./support/providerTaskFixture.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { projectWorkDocsModule } from "../src/modules/projectWorkDocs/index.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { CliAgentToolTransport } from "../src/modules/runs/cliToolTransport.js";
import { PgRunRepository, type RunRecord } from "../src/modules/runs/repository.js";
import { __setProviderCommandStoreForTests } from "../src/modules/providers/commands/store.js";
import { projectReaderIds } from "../src/modules/projects/access.js";
import { captureWorkDocEntries, readWorkDocs } from "../src/modules/projectWorkDocs/agentTools.js";
import { CONSOLIDATION_CAPABILITY } from "../src/modules/projectWorkDocs/consolidation.js";
import { projectConversation, runReaders } from "../src/modules/projectWorkDocs/audience.js";
import { persistRunContextTaint } from "../src/modules/runs/contextTaint.js";
import { carryOutRecovery, reconcileWorkDocsRun } from "../src/modules/projectWorkDocs/reconcile.js";
import { carryTaskLinks, workDocBlocks } from "../src/modules/projectWorkDocs/taskReferences.js";
import { blockHash, documentText } from "../src/modules/projectWorkDocs/documents.js";
import { ENTRY_COLUMNS } from "../src/modules/projectWorkDocs/entries.js";
import { entryFingerprint } from "../src/modules/projectWorkDocs/jobAuthority.js";
import { METHOD_RELEASE, parseWorkDocTitle } from "../src/modules/projectWorkDocs/method/betterNotesMethod.js";
import { groupChange, organiserAnswer } from "./support/workDocsAnswers.js";

/** An answer to the organiser's contract, with the fields a case says nothing about left empty. */
const answer = (output: object) => "operations" in output
  ? organiserAnswer(output as { operations: object[] }) : output;
const replyWithStructuredOutput = (output: object) => replyStructured(answer(output));
const replyWithStructuredOutputAfter = (output: object, before: () => Promise<unknown>) => replyStructuredAfter(answer(output), before);

const db = useTestDatabase(import.meta.filename, { max: 6 });
let space: string, owner: string, project: string, config: ReturnType<typeof providerTaskTestConfig>, app: ReturnType<typeof buildModuleServer>;

const as = (userId: string) => __setAuthIdentityForTests({ spaceId: space, userId });
const state = async () => {
  const response = await app.inject({ method: "GET", url: `/api/v1/projects/${project}/work-docs` });
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
const command = (method: "POST" | "PATCH", path: string, payload: object = {}, key = randomUUID()) =>
  app.inject({ method, url: `/api/v1/projects/${project}/work-docs${path}`, payload, headers: { "idempotency-key": key } });
const ok = async (method: "POST" | "PATCH", path: string, payload: object = {}) => {
  const response = await command(method, path, payload);
  expect(response.statusCode, response.body).toBeLessThan(300);
  return response.json().data;
};
const useProvider = async (provider: string) => {
  const current = await state();
  await ok("PATCH", "/settings", { expected_revision: current.settings.revision, consolidation_provider_id: provider });
};

/** A change an earlier release left for a person to confirm: these words instead of the named blocks as they stand now. */
const legacySuggestion = async (ids: string[], at: { note: string; section: string; text: string; blocks: string[] }) => {
  const rows = (await db.pool.query(`SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.id=ANY($1::varchar[])`, [ids])).rows;
  const content = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [at.note])).rows[0].content_json.content as Array<{ attrs?: { blockId?: string } }>;
  const suggestion = { id: randomUUID(), note_id: at.note, section: at.section, text: at.text, reason: "以哪个为准？", entry_ids: ids, fingerprints: Object.fromEntries(rows.map(row => [row.id, entryFingerprint(row)])),
    block_hashes: Object.fromEntries(at.blocks.map(id => [id, blockHash(content.find(block => block.attrs?.blockId === id) as never)])) };
  await db.pool.query(`UPDATE project_work_doc_entries SET status='needs_review', review_reason='suggestion', job_id=NULL, suggestion_json=$2::jsonb WHERE id=ANY($1::varchar[])`, [ids, JSON.stringify(suggestion)]);
};

/** A conversation of the Project and the Agent Run answering in it, acting for `user`. */
async function conversationRun(user: string, options: { sessionOwner?: string; capability?: string } = {}): Promise<RunRecord> {
  const session = randomUUID();
  await db.pool.query(
    `INSERT INTO sessions (id, space_id, project_id, user_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'Chat','active',now(),now())`,
    [session, space, project, options.sessionOwner ?? user],
  );
  const run = randomUUID();
  await seedRun(db.pool, { id: run, space, owner: user, agent: randomUUID(), version: randomUUID() });
  await db.pool.query(
    `UPDATE runs SET project_id=$2, session_id=$3, instructed_by_user_id=$4, owner_user_id=$4, visibility='private', capability_id=$5 WHERE id=$1`,
    [run, project, session, user, options.capability ?? null],
  );
  return (await new PgRunRepository(db.pool).getRun(space, run))!;
}

/** A limited Room of the Project with these members, and `user`'s Agent Run answering in one of its conversations. */
async function limitedRoomRun(user: string, members: readonly string[]): Promise<{ run: RunRecord; room: string }> {
  const room = randomUUID();
  await db.pool.query(
    `INSERT INTO rooms (id, space_id, project_id, created_by_user_id, title, status, created_at, updated_at, is_mainline) VALUES ($1,$2,$3,$4,'Small','active',now(),now(),false)`,
    [room, space, project, user],
  );
  for (const member of members) {
    await db.pool.query(
      `INSERT INTO room_user_members (id, space_id, room_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'active',now(),now())`,
      [randomUUID(), space, room, member, member === user ? "owner" : "member"],
    );
  }
  const run = await conversationRun(user);
  await db.pool.query(`UPDATE sessions SET room_id=$2, user_id=NULL WHERE id=$1`, [run.session_id, room]);
  return { run, room };
}

/** Enrols a person in a Room's roster, as opening the mainline or an invitation does. */
const enrol = (room: string, user: string) => db.pool.query(
  `INSERT INTO room_user_members (id, space_id, room_id, user_id, role, status, created_at, updated_at)
   SELECT $1,$2,$3::varchar,$4::varchar,'member','active',now(),now() WHERE NOT EXISTS (SELECT 1 FROM room_user_members WHERE room_id=$3::varchar AND user_id=$4::varchar)`,
  [randomUUID(), space, room, user],
);
const mainlineRoom = async () => (await db.pool.query(`SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline`, [space, project])).rows[0]!.id as string;

/**
 * `user`'s turn in one of a Room's conversations, as `agentGroups` starts it: a `selected_users` Run granted to the
 * Room's active roster at that moment, and the context it recorded — only its own Room turn (`baseline`), or more
 * (a history message: Run-only content as far as the audience is concerned).
 */
async function roomTurn(user: string, room: string, options: { baseline?: boolean; sessionId?: string } = {}): Promise<RunRecord> {
  const run = await conversationRun(user);
  let session = run.session_id!;
  if (options.sessionId) {
    await db.pool.query(`UPDATE runs SET session_id=$2 WHERE id=$1`, [run.id, options.sessionId]);
    await db.pool.query(`DELETE FROM sessions WHERE id=$1`, [session]);
    session = options.sessionId;
  } else {
    await db.pool.query(`UPDATE sessions SET room_id=$2, user_id=NULL WHERE id=$1`, [session, room]);
  }
  await db.pool.query(`UPDATE runs SET visibility='selected_users' WHERE id=$1`, [run.id]);
  await db.pool.query(
    `INSERT INTO content_access_grants (id, space_id, resource_type, resource_id, grantee_user_id, granted_by_user_id, access_level, created_at, updated_at)
     SELECT gen_random_uuid(), $1, 'run', $2, m.user_id, $3, 'full', now(), now() FROM room_user_members m WHERE m.room_id=$4 AND m.status='active'`,
    [space, run.id, user, room],
  );
  await persistRunContextTaint(db.pool, { runId: run.id, spaceId: space, instructingUserId: user, runVisibility: "selected_users",
    items: options.baseline === false
      ? [{ ownerUserId: user, visibility: "space_shared", turnFraming: true }]
      : [{ ownerUserId: user, visibility: "private", turnFraming: true, roomTurnBaseline: true }] });
  return (await new PgRunRepository(db.pool).getRun(space, run.id))!;
}

/** `user`'s turn in a mainline conversation (they opened it), holding only its own Room turn unless `baseline: false`. */
async function mainlineRun(user: string, options: { baseline?: boolean } = {}): Promise<RunRecord> {
  const room = await mainlineRoom();
  await enrol(room, user);
  return roomTurn(user, room, options);
}

/** A Project member: reads (and, as `member`, edits) the Project. */
const projectMember = (user: string, role = "member") => db.pool.query(
  `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'active',now(),now())`,
  [randomUUID(), space, project, user, role],
);
const entries = async () => (await db.pool.query(
  `SELECT id, kind, summary, audience, owner_user_id, status, review_reason, job_id, attempt_count, applied_note_id, restriction FROM project_work_doc_entries WHERE space_id=$1 ORDER BY created_at, summary`, [space],
)).rows;
const jobs = async () => (await db.pool.query(`SELECT id, kind, status, run_id, trigger, error_code, result_json FROM project_work_doc_jobs WHERE space_id=$1 ORDER BY created_at`, [space])).rows;
const noteText = async (noteId: string) => documentText((await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [noteId])).rows[0].content_json);
const docBySlot = async (slot: string) => (await db.pool.query(`SELECT note_id FROM project_work_doc_documents WHERE space_id=$1 AND slot_code=$2`, [space, slot])).rows[0]?.note_id as string | undefined;

beforeEach(async () => {
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team", projectName: "Aster" });
  config = providerTaskTestConfig(db.connectionUri, "/tmp/rainver-work-docs-tests");
  app = buildModuleServer(config, [systemActionsModule, projectWorkDocsModule]);
  as(owner);
});
afterEach(async () => {
  __setAuthIdentityForTests(null);
  __setProviderCommandStoreForTests(null);
  resetProviderReplies();
  await app?.close();
});

describe("Project documents in Global Notes", () => {
  it("marks only the registered folder, following a rename and respecting Project access", async () => {
    const repo = new PgKnowledgeRepository(db.pool);
    const outsider = randomUUID();
    await seedSpaceMember(db.pool, { space, user: outsider });
    await ok("POST", "/structure");
    const id = (await state()).settings.folder_id;
    const marked = async (user: string) => (await repo.myNotesOrganizer(user)).folders.filter(row => row.work_docs);
    expect(await marked(owner)).toMatchObject([{ id, project_id: project, name: "项目文档" }]);
    await db.pool.query(`UPDATE note_collections SET name='Design' WHERE space_id=$1 AND id=$2`, [space, id]);
    const identity = { spaceId: space, userId: owner };
    const root = await repo.ensureProjectNotesCollection(identity, project);
    await repo.createNoteCollection(identity, { parent_id: root.id, name: "项目文档" });
    expect(await marked(owner)).toMatchObject([{ id, name: "Design" }]);
    expect((await repo.myNotesOrganizer(outsider)).folders.some(row => row.project_id === project)).toBe(false);
    await db.pool.query(`UPDATE note_collections SET is_hidden=true WHERE space_id=$1 AND id=$2`, [space, id]);
    expect(await marked(owner)).toEqual([]);
  });
});

describe("settings and history boundary", () => {
  it("is on by default; a new Project starts at its creation, a migrated one at the upgrade", async () => {
    const created = (await db.pool.query(`SELECT created_at FROM projects WHERE id=$1`, [project])).rows[0].created_at as Date;
    const first = await state();
    expect(first.settings).toMatchObject({ enabled: true, initialized: false, method_release: METHOD_RELEASE, structure_version: "wd-structure-1", upstream: { body_version: "1.0.1", catalog_tag: "1.0.0" } });
    expect(new Date(first.settings.history_boundary_at).getTime()).toBe(created.getTime());

    // The migration's data step: an existing Project processes only content from the upgrade on.
    await db.pool.query(`DELETE FROM project_work_doc_settings WHERE space_id=$1`, [space]);
    const migration = developerMigrationSql("0033_project_work_docs.sql");
    const backfill = migration.slice(migration.lastIndexOf("INSERT INTO project_work_doc_settings")).split("--> statement-breakpoint")[0]!;
    const before = Date.now();
    await db.pool.query(backfill);
    const migrated = await state();
    expect(migrated.settings.enabled).toBe(true);
    expect(new Date(migrated.settings.history_boundary_at).getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it("refuses a stale revision and lets only Project writers change settings", async () => {
    const current = await state();
    expect((await command("PATCH", "/settings", { expected_revision: current.settings.revision + 5, enabled: false })).statusCode).toBe(409);
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    as(peer);
    const denied = await command("PATCH", "/settings", { expected_revision: current.settings.revision, enabled: false });
    expect(denied.statusCode).toBe(404);
    as(owner);
    expect((await state()).settings.enabled).toBe(true);
  });
});

describe("capture from the conversation's Agent", () => {
  it("records, dedupes, refuses inside its own Runs and records nothing while off", async () => {
    const run = await conversationRun(owner);
    const audience = (await projectReaderIds(db.pool, space, project)).length === 1 ? "project" : "private";
    const capture = { entries: [{ kind: "rationale", summary: "选择 BM25 是因为语料短且无需训练。" }, { kind: "open_question", summary: "是否需要中文分词器仍待定。" }] };
    await expect(captureWorkDocEntries(db.pool, run, capture, null)).resolves.toMatchObject({ recorded: 2, duplicates: 0, audience });
    await expect(captureWorkDocEntries(db.pool, run, capture, null)).resolves.toMatchObject({ recorded: 0, duplicates: 2 });

    const own = await conversationRun(owner, { capability: CONSOLIDATION_CAPABILITY });
    await expect(captureWorkDocEntries(db.pool, own, capture, null)).resolves.toEqual({ recorded: 0, reason: "work_docs_run" });

    const current = await state();
    await ok("PATCH", "/settings", { expected_revision: current.settings.revision, enabled: false });
    await expect(captureWorkDocEntries(db.pool, run, { entries: [{ kind: "decision", summary: "关闭后不应记录这条决定。" }] }, null)).resolves.toEqual({ recorded: 0, reason: "disabled" });
    expect((await entries()).map(entry => entry.summary).sort()).toEqual(["是否需要中文分词器仍待定。", "选择 BM25 是因为语料短且无需训练。"].sort());
  });

  it("keeps a direct chat private when other people read the Project, and never shows it to them", async () => {
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await projectMember(peer, "viewer");
    const readers = await projectReaderIds(db.pool, space, project);
    expect(readers).toContain(peer);
    const run = await conversationRun(owner);
    await expect(captureWorkDocEntries(db.pool, run, { entries: [{ kind: "decision", summary: "私下决定先不公开实验结果。" }] }, null)).resolves.toMatchObject({ recorded: 1, audience: "private", organisation: "none" });
    expect((await state()).entries).toEqual([expect.objectContaining({ audience: "private", shareable: true })]);
    as(peer);
    expect((await state()).entries).toEqual([]);
    // Read back in the peer's own conversation: the owner's private item is not there.
    const peerRun = await conversationRun(peer);
    expect((await readWorkDocs(db.pool, peerRun, {})).not_yet_organised).toEqual([]);
    // Only the owner may widen it, with the words they confirm.
    const entryId = (await entries())[0]!.id;
    expect((await command("POST", `/entries/${entryId}/share`, { text: "先不公开实验结果。", confirm: true })).statusCode).toBe(404);
    as(owner);
    expect((await command("POST", `/entries/${entryId}/share`, { text: "先不公开实验结果。" })).statusCode).toBe(422);
    const shared = await ok("POST", `/entries/${entryId}/share`, { text: "团队决定：先不公开实验结果。", confirm: true });
    const rows = await entries();
    expect(rows.find(row => row.id === entryId)).toMatchObject({ status: "discarded" });
    expect(rows.find(row => row.id === shared.shared_entry_id)).toMatchObject({ audience: "project", summary: "团队决定：先不公开实验结果。", status: "pending" });
    as(peer);
    expect((await state()).entries.map((entry: { summary: string }) => entry.summary)).toEqual(["团队决定：先不公开实验结果。"]);
  });

  it("a Room left with one member is still not that person's own conversation", async () => {
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await projectMember(peer);
    const { run, room } = await limitedRoomRun(owner, [owner, peer]);
    await seedConversationMessages(db.pool, { space, session: run.session_id!, messages: [{ id: randomUUID(), role: "user", userId: peer, content: "同事在小组里说的话。", createdAt: "2026-03-02T00:00:00Z" }] });
    // The peer leaves: the owner is the Room's only reader now, but the history is not only theirs.
    await db.pool.query(`UPDATE room_user_members SET status='removed' WHERE room_id=$1 AND user_id=$2`, [room, peer]);
    expect(await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "decision", summary: "小范围讨论里的决定。" }] }, null)).toMatchObject({ recorded: 1, audience: "private" });
    const entry = (await entries())[0]!;
    expect((await state()).entries[0]).toMatchObject({ id: entry.id, audience: "private", shareable: false });
    expect((await command("POST", `/entries/${entry.id}/share`, { text: "小范围讨论里的决定。", confirm: true })).statusCode).toBe(409);
    expect((await readWorkDocs(db.pool, run, {})).not_yet_organised).toEqual([]);
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    // Nor is it backfilled as their own: it is left out and counted, and its words reach no prompt.
    expect(await ok("POST", "/backfill", { from: "2026-03-01T00:00:00Z", to: "2026-04-01T00:00:00Z", scope: "own" })).toMatchObject({ outcome: "nothing_found", skipped_conversations: 1 });
  });

  it("refuses a turn in a conversation its person does not read", async () => {
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await projectMember(peer);
    // The owner's Run placed in the peer's direct chat: no audience is taken from the Run alone.
    const run = await conversationRun(owner, { sessionOwner: peer });
    await expect(captureWorkDocEntries(db.pool, run, { entries: [{ kind: "decision", summary: "别人的直聊里的决定。" }] }, null)).resolves.toEqual({ recorded: 0, reason: "not_conversation_reader" });
    expect(await entries()).toEqual([]);
  });

  it("a direct Project chat on a Space-shared Run: private on capture, nothing private read into the shared Run, no one outside the Project counted", async () => {
    const peer = randomUUID(), outsider = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await seedSpaceMember(db.pool, { space, user: outsider });
    await projectMember(peer, "viewer");
    await ok("POST", "/structure");
    const top = (await docBySlot("00"))!;
    const direct = await conversationRun(owner);
    await db.pool.query(`UPDATE runs SET visibility='space_shared' WHERE id=$1`, [direct.id]);
    const shared = (await new PgRunRepository(db.pool).getRun(space, direct.id))!;
    // The Run is Space-shared, but the conversation is the owner's alone: never a Project entry.
    expect(await captureWorkDocEntries(db.pool, shared, { entries: [{ kind: "decision", summary: "直聊里的私下决定。" }] }, null)).toMatchObject({ recorded: 1, audience: "private" });
    expect((await state()).entries[0]).toMatchObject({ audience: "private", shareable: true });
    // Read back into that Run: the Project readers who read it see the answer, so no private item; the outsider, who
    // reads neither the Run nor the Project, neither withholds the documents nor is audited.
    const read = await readWorkDocs(db.pool, shared, {});
    expect(read).toMatchObject({ available: true, not_yet_organised: [] });
    expect((read.document as { document_id: string }).document_id).toBe(top);
    const logged = (await db.pool.query(`SELECT viewer_user_id FROM content_access_logs WHERE space_id=$1 AND resource_id=$2`, [space, top])).rows.map(row => row.viewer_user_id);
    expect(logged).toContain(peer);
    expect(logged).not.toContain(outsider);
    // The same chat on a Run only the owner reads: their private item is read back to them.
    await db.pool.query(`UPDATE runs SET visibility='private' WHERE id=$1`, [direct.id]);
    const own = await readWorkDocs(db.pool, (await new PgRunRepository(db.pool).getRun(space, direct.id))!, {});
    expect(own.not_yet_organised).toEqual([expect.objectContaining({ summary: "直聊里的私下决定。", audience: "private" })]);
  });

  it("shares only the confirmed words: no private topic, detail, conversation, message or time reaches the Project or the model", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await projectMember(peer);
    const run = await conversationRun(owner);
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "decision", summary: "私下决定换评测集。", detail: "细节：因为客户甲的数据。", topic: "客户甲专项" }] }, null);
    const entryId = (await entries())[0]!.id;
    const shared = await ok("POST", `/entries/${entryId}/share`, { text: "团队决定：换评测集。", confirm: true });
    const stored = (await db.pool.query(`SELECT topic, detail, source_session_id, source_run_id, source_message_id, source_entry_id FROM project_work_doc_entries WHERE id=$1`, [shared.shared_entry_id])).rows[0];
    expect(stored).toEqual({ topic: null, detail: null, source_session_id: null, source_run_id: null, source_message_id: null, source_entry_id: entryId });
    as(peer);
    const dto = (await state()).entries.find((entry: { id: string }) => entry.id === shared.shared_entry_id);
    expect(dto).toMatchObject({ summary: "团队决定：换评测集。", topic: null, detail: null, source: { kind: "shared", session_id: null, message_id: null } });
    expect(JSON.stringify((await state()).entries)).not.toContain(run.session_id!);
    const [job] = await jobs();
    const instruction = (await db.pool.query(`SELECT instruction FROM runs WHERE id=$1`, [job.run_id])).rows[0].instruction as string;
    expect(instruction).toContain("团队决定：换评测集。");
    for (const secret of ["客户甲", run.session_id!, run.id]) expect(instruction).not.toContain(secret);
  });
});

describe("background organisation", () => {
  async function capturedKeyChange(summary = "决定采用 BM25 作为召回基线。") {
    const run = await conversationRun(owner);
    return captureWorkDocEntries(db.pool, run, { entries: [{ kind: "decision", summary, detail: "依据：语料短，无需训练。" }] }, null);
  }

  it("a key change starts one organisation; its result is appended and a person's edit survives", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    await ok("POST", "/structure");
    const top = (await docBySlot("00"))!;
    // A person edits 00 before the organiser writes.
    const before = (await db.pool.query(`SELECT content_json, version FROM notes WHERE object_id=$1`, [top])).rows[0];
    const edited = { ...before.content_json, content: [...before.content_json.content, { type: "paragraph", content: [{ type: "text", text: "人写的备注：保留我。" }] }] };
    await db.pool.query(`UPDATE notes SET content_json=$2::jsonb, version=version+1 WHERE object_id=$1`, [top, JSON.stringify(edited)]);

    const turn = await conversationRun(owner);
    const first = await captureWorkDocEntries(db.pool, turn, { entries: [{ kind: "decision", summary: "决定采用 BM25 作为召回基线。", detail: "依据：语料短，无需训练。" }] }, null);
    expect(first).toMatchObject({ recorded: 1, audience: "project", organisation: "queued" });
    const laterTurn = await conversationRun(owner);
    // A second key change while one runs is kept for exactly one follow-up after it.
    expect(await captureWorkDocEntries(db.pool, laterTurn, { entries: [{ kind: "decision", summary: "决定先做离线评测再上线。" }] }, null)).toMatchObject({ recorded: 1, organisation: "deferred" });
    const [job] = await jobs();
    expect(job).toMatchObject({ kind: "consolidate", status: "queued", trigger: "key_change" });
    // The organisation is a child of the turn that asked for it (credential policy decides by that turn's root), on the
    // provider resolved and frozen at admission, never the Space default.
    const organising = (await db.pool.query(`SELECT parent_run_id, root_run_id, trigger_origin, contract_snapshot_json FROM runs WHERE id=$1`, [job.run_id])).rows[0];
    expect(organising).toMatchObject({ parent_run_id: turn.id, root_run_id: turn.id, trigger_origin: "system" });
    expect(organising.contract_snapshot_json.workflow_input_json.project_work_docs).toMatchObject({ provider_id: provider, model: expect.any(String) });
    const claimed = (await entries()).filter(entry => entry.status === "claimed");
    expect(claimed).toHaveLength(1);

    replyWithStructuredOutput({ operations: [
      { type: "append", entry_ids: [claimed[0]!.id], document_id: null, new_document_title: "10. 检索：召回与排序方案总览", new_document_positioning: "检索方案的统领文档。", section: "决定", markdown: "**决定**：采用 BM25 作为召回基线。\n\n依据：语料短，无需训练。", block_ids: [], suggestion: null, question: null, dropped_task_ids: [], confidence: 0.95 },
    ] });
    await expect(performQueuedProviderTaskJob(db.pool, config, job.run_id)).resolves.toMatchObject({ status: "completed" });
    expect((await jobs())[0]).toMatchObject({ status: "succeeded" });
    const lead = (await docBySlot("10"))!;
    expect(await noteText(lead)).toContain("采用 BM25 作为召回基线");
    expect(await noteText(lead)).toContain("来源：项目会话");
    const topText = await noteText(top);
    expect(topText).toContain("人写的备注：保留我。");
    expect(topText).toContain("10. 检索：召回与排序方案总览");
    expect(topText).toContain("第 1 组：检索");
    expect((await state()).settings.groups).toMatchObject([{ number: 1, title: "检索", status: "open" }]);
    expect((await db.pool.query(`SELECT source FROM note_revisions WHERE note_id=$1 ORDER BY version DESC LIMIT 1`, [lead])).rows[0]?.source).toBe("ai_work_docs");
    expect((await db.pool.query(`SELECT source FROM note_revisions WHERE note_id=$1 ORDER BY version ASC LIMIT 1`, [lead])).rows[0]?.source).toBe("ai_work_docs");

    // The waiting entry gets one follow-up, once.
    const followUp = await reconcileWorkDocsRun(db.pool, space, job.run_id);
    expect(followUp).toMatchObject({ follow_up: expect.any(String) });
    const followUpRun = (await db.pool.query(`SELECT r.parent_run_id, r.trigger_origin FROM runs r JOIN project_work_doc_jobs j ON j.run_id=r.id WHERE j.trigger='follow_up'`)).rows[0];
    expect(followUpRun).toMatchObject({ parent_run_id: laterTurn.id, trigger_origin: "system" });
    expect(await reconcileWorkDocsRun(db.pool, space, job.run_id)).toMatchObject({ job_id: job.id });
    expect((await jobs()).filter(row => row.trigger === "follow_up")).toHaveLength(1);
  });

  it("leaves only what has no certain home waiting, with its question; everything else is written, a bad name corrected and its number assigned", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const run = await conversationRun(owner);
    await captureWorkDocEntries(db.pool, run, { entries: [
      { kind: "rationale", summary: "依据一：数据量小。" }, { kind: "insight", summary: "认知：评测集偏向长文本。" }, { kind: "research", summary: "调研：先对齐指标定义。" },
    ] }, null);
    const queued = await ok("POST", "/consolidate");
    expect(queued.outcome).toBe("queued");
    const byKind = Object.fromEntries((await entries()).map(entry => [entry.kind, entry.id as string]));
    const [a, b, c] = [byKind.rationale!, byKind.insight!, byKind.research!];
    const top = (await docBySlot("00"))!;
    replyWithStructuredOutput({ operations: [
      { type: "suggest", entry_ids: [a], document_id: top, new_document_title: null, new_document_positioning: null, section: "定位", markdown: null, block_ids: [], suggestion: "把定位改为：……", question: null, dropped_task_ids: [], confidence: 0.97 },
      { type: "confirm", entry_ids: [b], document_id: null, new_document_title: "评测：离线评测集的构成", new_document_positioning: null, section: "记录", markdown: "评测集偏向长文本。", block_ids: [], suggestion: null, question: "评测集偏向长文本，是已确认的结论还是一次观察？", dropped_task_ids: [], confidence: 0.5 },
      { type: "append", entry_ids: [c], document_id: null, new_document_title: "30. 教🚀：教训", new_document_positioning: null, section: null, markdown: "先对齐指标定义。", block_ids: [], suggestion: null, question: null, dropped_task_ids: [], confidence: 0.99 },
    ] });
    await performQueuedProviderTaskJob(db.pool, config, queued.run_id);
    const rows = new Map((await entries()).map(row => [row.id, row]));
    expect(rows.get(a)).toMatchObject({ status: "applied", applied_note_id: top });
    // Not into what the system keeps up of 00 itself.
    expect(await noteText(top)).toMatch(/## 记录\n\n把定位改为：……/u);
    expect(rows.get(b)).toMatchObject({ status: "unplaced", review_reason: "low_confidence" });
    expect(rows.get(c)).toMatchObject({ status: "applied", review_reason: null });
    // No group was open: the first one begins; the number the model made up is not used.
    const created = (await state()).documents.find((doc: { note_id: string }) => doc.note_id === rows.get(c)!.applied_note_id);
    expect(created).toMatchObject({ slot_code: "11", group_number: 1, status: "active" });
    expect(parseWorkDocTitle(created.title)).toMatchObject({ ok: true, slot: "11" });
    // The question comes with where the text would go, before anything of it exists.
    const item = (await state()).entries.find((entry: { id: string }) => entry.id === b);
    expect(item.suggestion).toMatchObject({ note_id: null, reason: "评测集偏向长文本，是已确认的结论还是一次观察？", target: { note_id: null, title: "11. 评测：离线评测集的构成", section: "记录", is_new: true, group_number: 1 }, entry_ids: [b] });
    const topBefore = await noteText(top);
    const applied = await ok("POST", `/entries/${b}/resolve`, { decision: "apply", text: "人确认：评测集偏向长文本。" });
    expect(applied).toMatchObject({ status: "applied", settled_entry_ids: [b] });
    // Confirmed, it lands in the document it named (its number is assigned then), not in a holding place in 00.
    expect(await noteText(applied.note_id)).toContain("人确认：评测集偏向长文本。");
    expect((await state()).documents.find((doc: { note_id: string }) => doc.note_id === applied.note_id)).toMatchObject({ title: "12. 评测：离线评测集的构成", group_number: 1 });
    expect(await noteText(top)).not.toContain("待归档");
    expect(await noteText(top)).not.toBe(topBefore); // the index lists the new document
    expect((await db.pool.query(`SELECT source FROM note_revisions WHERE note_id=$1 ORDER BY version DESC LIMIT 1`, [applied.note_id])).rows[0]?.source).toBe("user_edit");
    expect((await command("POST", `/entries/${a}/resolve`, { decision: "discard" })).statusCode).toBe(409);
  });

  it("turning it off releases the claim and the finished Run writes nothing", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    await capturedKeyChange();
    const [job] = await jobs();
    const current = await state();
    expect(await ok("PATCH", "/settings", { expected_revision: current.settings.revision, enabled: false })).toMatchObject({ enabled: false, released_entries: 1 });
    // The Run is ended in the same transaction, so no provider call is made for it afterwards.
    expect((await db.pool.query(`SELECT status FROM runs WHERE id=$1`, [job.run_id])).rows[0].status).toBe("cancelled");
    replyWithStructuredOutput({ operations: [] });
    await performQueuedProviderTaskJob(db.pool, config, job.run_id);
    expect((await jobs())[0]).toMatchObject({ status: "cancelled", error_code: "work_docs_disabled" });
    expect(await entries()).toEqual([expect.objectContaining({ status: "pending", job_id: null, attempt_count: 0 })]);
    expect(await docBySlot("10")).toBeUndefined();
    expect((await ok("POST", "/consolidate")).outcome).toBe("disabled");
  });

  it("a failed organisation gives entries back and is retried by itself, later each time, never handed to a person", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    await capturedKeyChange();
    replyWithProviderFailure();
    const failed = async () => {
      const job = (await jobs()).at(-1)!;
      await performQueuedProviderTaskJob(db.pool, config, job.run_id);
      await reconcileWorkDocsRun(db.pool, space, job.run_id);
      expect((await jobs()).at(-1)).toMatchObject({ status: "failed" });
      return (await jobs()).at(-1)!;
    };
    const retries = async () => (await db.pool.query(`SELECT payload_json, extract(epoch FROM scheduled_at - created_at) / 60 AS minutes FROM jobs WHERE space_id=$1 AND job_type='project_work_docs_retry' ORDER BY created_at`, [space])).rows;
    const first = await failed();
    expect(first.result_json.retry_at).toEqual(expect.any(String));
    expect(await retries()).toEqual([expect.objectContaining({ payload_json: { project_id: project } })]);
    // Observed again, it is not scheduled twice; another automatic trigger waits, and so does a retry that comes early.
    await reconcileWorkDocsRun(db.pool, space, first.run_id);
    expect(await retries()).toHaveLength(1);
    expect(await capturedKeyChange("决定第一次重试。")).toMatchObject({ organisation: "cooling_down" });
    expect(await carryOutRecovery(db.pool, space, project)).toEqual({ skipped: "not_due" });
    const turn = (await db.pool.query(`SELECT parent_run_id FROM runs WHERE id=$1`, [first.run_id])).rows[0].parent_run_id;
    const waitOut = () => db.pool.query(`UPDATE project_work_doc_jobs SET finished_at=finished_at - interval '2 days' WHERE space_id=$1`, [space])
      .then(() => db.pool.query(`UPDATE project_work_doc_settings SET recovery_json=recovery_json || jsonb_build_object('due_at', now()) WHERE space_id=$1`, [space]))
      .then(() => db.pool.query(`UPDATE project_work_doc_entries SET retry_after=now() - interval '1 second' WHERE space_id=$1 AND retry_after IS NOT NULL`, [space]));
    for (let attempt = 2; attempt <= 6; attempt += 1) {
      await waitOut();
      expect((await state()).settings.recovery).toMatchObject({ state: "scheduled", reason: "failed" });
      expect(await carryOutRecovery(db.pool, space, project)).toMatchObject({ outcome: "queued" });
      // A retry is an ordinary child of the turn the first job was: same person, same chain, however many there are.
      expect((await db.pool.query(`SELECT parent_run_id, instructed_by_user_id FROM runs WHERE id=$1`, [(await jobs()).at(-1)!.run_id])).rows[0]).toEqual({ parent_run_id: turn, instructed_by_user_id: owner });
      await failed();
    }
    // Later and later, and not for ever: after five retries without a success it waits for a change or a request.
    expect((await state()).settings.recovery).toEqual({ state: "stopped", reason: "attempts_exhausted", next_at: null });
    expect(await carryOutRecovery(db.pool, space, project)).toEqual({ skipped: "nothing_planned" });
    const minutes = (await retries()).map(row => Math.round(Number(row.minutes)));
    expect(minutes).toHaveLength(5);
    expect(minutes.map(value => Math.round(value / 10) * 10)).toEqual([10, 60, 360, 1440, 1440]);
    expect(minutes[4]! / minutes[0]!).toBeGreaterThan(100);
    const waiting = (await entries()).find(entry => entry.summary === "决定采用 BM25 作为召回基线。")!;
    expect(waiting).toMatchObject({ status: "pending", review_reason: null, attempt_count: 6 });
    expect((await state()).entries.some((entry: { status: string }) => entry.status === "needs_review")).toBe(false);
    // A person's request does not wait, and what was left is written then.
    resetProviderReplies();
    const queued = await ok("POST", "/consolidate");
    expect(queued.outcome).toBe("queued");
    const claimed = (await entries()).filter(entry => entry.status === "claimed").map(entry => entry.id);
    replyWithStructuredOutput({ operations: [{ type: "append", entry_ids: claimed, document_id: null, block_ids: [], new_document_title: "检索：召回基线的选择", new_document_positioning: null, section: "决定", markdown: "采用 BM25 作为召回基线。", suggestion: null, question: null, dropped_task_ids: [], confidence: 0.96 }] });
    await performQueuedProviderTaskJob(db.pool, config, queued.run_id);
    expect((await entries()).every(entry => entry.status === "applied")).toBe(true);
  });
});

describe("read-back, deprecation and export", () => {
  it("says where work stands from 00's continuation section, only to someone who reads 00, and keeps the latest of a long one", async () => {
    expect((await state()).current).toBeNull();
    await ok("POST", "/structure");
    expect((await state()).current).toBeNull();
    const top = (await docBySlot("00"))!;
    const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
    const write = async (blocks: object[]) => {
      const { content_json: doc } = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [top])).rows[0];
      const at = doc.content.findIndex((block: { type: string; content?: Array<{ text: string }> }) => block.type === "heading" && block.content?.[0]?.text === "当前接续点");
      await db.pool.query(`UPDATE notes SET content_json=$2::jsonb, version=version+1 WHERE object_id=$1`, [top, JSON.stringify({ ...doc, content: [...doc.content.slice(0, at + 1), ...blocks] })]);
    };
    await write([p("先灰度 5%，等 [上线检查](/tasks/t1)。"), p("来源：项目会话 · 2026-08-01"), { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "人写的一节" }] }, p("不属于接续。")]);
    expect((await state()).current).toMatchObject({ note_id: top, text: "先灰度 5%，等 [上线检查](/tasks/t1)。", truncated: false });
    await write([p("旧".repeat(1000)), p("新".repeat(900)), p("最近一步。")]);
    expect((await state()).current).toMatchObject({ text: `${"新".repeat(900)}\n\n最近一步。`, truncated: true });
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await projectMember(peer, "viewer");
    as(peer);
    expect((await state()).current).toMatchObject({ note_id: top });
    await db.pool.query(`UPDATE space_objects SET visibility='private' WHERE id=$1`, [top]);
    expect((await state()).current).toBeNull();
  });

  it("reads 00 first with the reading protocol, continues long text by offset and withholds what a reader cannot read", async () => {
    await ok("POST", "/structure");
    const run = await conversationRun(owner);
    const read = await readWorkDocs(db.pool, run, {});
    expect(read).toMatchObject({ available: true, enabled: true });
    expect((read.reading_protocol as string[])[0]).toContain("00");
    expect(read.index).toHaveLength(4);
    expect((read.document as { title: string }).title).toBe("00. 顶层：项目索引与阅读协议");
    const background = (await docBySlot("01"))!;
    const long = { type: "doc", content: Array.from({ length: 400 }, (_, i) => ({ type: "paragraph", content: [{ type: "text", text: `第 ${i} 段背景说明，内容足够长以便分页。` }] })) };
    await db.pool.query(`UPDATE notes SET content_json=$2::jsonb WHERE object_id=$1`, [background, JSON.stringify(long)]);
    const page = await readWorkDocs(db.pool, run, { document_id: background });
    const next = (page.document as { next_offset: number | null }).next_offset;
    expect(next).toBeGreaterThan(0);
    expect(((await readWorkDocs(db.pool, run, { document_id: background, offset: next! })).document as { offset: number }).offset).toBe(next);
    // A document made private to its owner is not read into a conversation others read.
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await projectMember(peer, "viewer");
    await db.pool.query(`UPDATE space_objects SET visibility='private', owner_user_id=$2 WHERE id=$1`, [background, owner]);
    const room = await conversationRun(owner);
    await db.pool.query(`UPDATE runs SET visibility='space_shared' WHERE id=$1`, [room.id]);
    const shared = await readWorkDocs(db.pool, (await new PgRunRepository(db.pool).getRun(space, room.id))!, { document_id: background });
    expect(shared).toMatchObject({ document: null, reason: "document_not_readable" });
    expect((shared.index as Array<{ document_id: string }>).map(item => item.document_id)).not.toContain(background);
  });

  it("deprecates into 95+ without deleting, keeps required documents, and exports relative links", async () => {
    await ok("POST", "/structure");
    const background = (await docBySlot("01"))!;
    expect((await command("POST", `/documents/${background}/deprecate`)).statusCode).toBe(409);
    expect((await command("POST", "/structure")).statusCode).toBeLessThan(300);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM project_work_doc_documents WHERE space_id=$1`, [space])).rows[0].n).toBe(4);
    const response = await app.inject({ method: "GET", url: `/api/v1/projects/${project}/work-docs/export` });
    expect(response.statusCode).toBe(200);
    const files = unzipSync(new Uint8Array(response.rawPayload));
    expect(Object.keys(files).sort()).toEqual(["00-顶层-项目索引与阅读协议.md", "01-背景-项目起因与目标.md", "02-边界-范围约束与不做事项.md", "90-复盘-全局复盘与教训.md"]);
    const top = strFromU8(files["00-顶层-项目索引与阅读协议.md"]!);
    expect(top).toContain("](./01-背景-项目起因与目标.md)");
    expect(top).not.toContain("/knowledge/notes/");
  });
});

describe("backfill", () => {
  it("keeps each scope apart: Project conversations to the Project, the requester's own to their private entries", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await projectMember(peer, "viewer");
    const mainline = (await db.pool.query(`SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline`, [space, project])).rows[0]?.id as string;
    const roomSession = randomUUID(), direct = randomUUID(), peers = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, room_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'Room','active',now(),now())`, [roomSession, space, project, mainline]);
    await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, user_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'Direct','active',now(),now())`, [direct, space, project, owner]);
    await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, user_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'Peer','active',now(),now())`, [peers, space, project, peer]);
    const [early, inRoom] = await seedConversationMessages(db.pool, { space, session: roomSession, messages: [
      { id: randomUUID(), role: "user", userId: owner, content: "很早的讨论", createdAt: "2026-01-01T00:00:00Z" },
      { id: randomUUID(), role: "user", userId: owner, content: "我们决定用 BM25。", createdAt: "2026-03-02T00:00:00Z" },
    ] });
    const [inDirect] = await seedConversationMessages(db.pool, { space, session: direct, messages: [{ id: randomUUID(), role: "user", userId: owner, content: "私下：我想换方案。", createdAt: "2026-03-03T00:00:00Z" }] });
    const [inPeers] = await seedConversationMessages(db.pool, { space, session: peers, messages: [{ id: randomUUID(), role: "user", userId: peer, content: "同事的私下想法。", createdAt: "2026-03-04T00:00:00Z" }] });
    const range = { from: "2026-03-01T00:00:00Z", to: "2026-04-01T00:00:00Z" };
    const shared = await ok("POST", "/backfill", range);
    // The owner's direct chat belongs to the other scope; the peer's they cannot read, so it is not even counted.
    expect(shared).toMatchObject({ outcome: "queued", message_count: 1, skipped_conversations: 0 });
    const instruction = (await db.pool.query(`SELECT instruction FROM runs WHERE id=$1`, [shared.run_id])).rows[0].instruction as string;
    expect(instruction).toContain(inRoom);
    for (const absent of [early, inDirect, inPeers]) expect(instruction).not.toContain(absent);
    replyWithStructuredOutput({ entries: [
      { message_id: inRoom, kind: "decision", summary: "决定使用 BM25。", detail: null, topic: "检索" },
      { message_id: inDirect, kind: "decision", summary: "不在冻结范围的消息。", detail: null, topic: null },
    ] });
    await performQueuedProviderTaskJob(db.pool, config, shared.run_id);
    expect(await entries()).toEqual([expect.objectContaining({ summary: "决定使用 BM25。", audience: "project" })]);

    // The requester's own conversations, alone in their own batch: never mixed into a Project prompt, never another's.
    const own = await ok("POST", "/backfill", { ...range, scope: "own" });
    expect(own.message_count).toBe(1);
    const ownInstruction = (await db.pool.query(`SELECT instruction FROM runs WHERE id=$1`, [own.run_id])).rows[0].instruction as string;
    expect(ownInstruction).toContain(inDirect);
    expect(ownInstruction).not.toContain(inRoom);
    expect(ownInstruction).not.toContain(inPeers);
    replyWithStructuredOutput({ entries: [{ message_id: inDirect, kind: "open_question", summary: "是否换方案仍待定。", detail: null, topic: null }] });
    await performQueuedProviderTaskJob(db.pool, config, own.run_id);
    expect((await entries()).find(entry => entry.summary === "是否换方案仍待定。")).toMatchObject({ audience: "private", owner_user_id: owner });
    as(peer);
    expect((await state()).entries.map((entry: { summary: string }) => entry.summary)).toEqual(["决定使用 BM25。"]);
  });

  it("writes nothing when a frozen message changed or left the visible path before the result came back", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const mainline = (await db.pool.query(`SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline`, [space, project])).rows[0]?.id as string;
    const roomSession = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, room_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'Room','active',now(),now())`, [roomSession, space, project, mainline]);
    const [message] = await seedConversationMessages(db.pool, { space, session: roomSession, messages: [{ id: randomUUID(), role: "user", userId: owner, content: "我们决定用 BM25。", createdAt: "2026-03-02T00:00:00Z" }] });
    const queued = await ok("POST", "/backfill", { from: "2026-03-01T00:00:00Z", to: "2026-04-01T00:00:00Z" });
    await db.pool.query(`UPDATE messages SET content='改过的内容。' WHERE id=$1`, [message]);
    replyWithStructuredOutput({ entries: [{ message_id: message, kind: "decision", summary: "决定使用 BM25。", detail: null, topic: null }] });
    await performQueuedProviderTaskJob(db.pool, config, queued.run_id);
    await reconcileWorkDocsRun(db.pool, space, queued.run_id);
    expect(await entries()).toEqual([]);
    expect((await jobs())[0]).toMatchObject({ kind: "backfill", status: "failed" });
  });
});

describe("review regressions", () => {
  const blockOf = async (noteId: string, needle: string) => {
    const content = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [noteId])).rows[0].content_json.content as Array<{ attrs?: { blockId?: string }; content?: unknown }>;
    const block = content.find(item => JSON.stringify(item).includes(needle));
    return { id: block?.attrs?.blockId as string, block };
  };
  const organise = async (operations: object[]) => {
    const queued = await ok("POST", "/consolidate");
    expect(queued.outcome).toBe("queued");
    const claimed = (await entries()).filter(entry => entry.status === "claimed").map(entry => entry.id);
    replyWithStructuredOutput({ operations: operations.map(op => ({ entry_ids: claimed, document_id: null, new_document_title: null, new_document_positioning: null, section: null, markdown: null, block_ids: [], suggestion: null, question: null, dropped_task_ids: [], confidence: 0.95, ...op })) });
    await expect(performQueuedProviderTaskJob(db.pool, config, queued.run_id)).resolves.toMatchObject({ status: "completed" });
    await reconcileWorkDocsRun(db.pool, space, queued.run_id);
    return claimed;
  };

  it("never runs on a provider nobody chose: no Project provider and no task policy is a visible problem", async () => {
    await seedTestModelProvider(db.pool, { space, owner, config });
    const current = await state();
    expect(current.settings).toMatchObject({ provider_configured: false, provider_source: null, provider_problem: "provider_required" });
    const run = await conversationRun(owner);
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "依据：只用已配置的模型。" }] }, null);
    expect((await ok("POST", "/consolidate")).outcome).toBe("provider_required");
    expect(await jobs()).toEqual([]);
  });

  it("the state read writes nothing", async () => {
    await db.pool.query(`DELETE FROM project_work_doc_settings WHERE space_id=$1`, [space]);
    expect((await state()).settings).toMatchObject({ enabled: true, initialized: false });
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM project_work_doc_settings WHERE space_id=$1`, [space])).rows[0].n).toBe(0);
  });

  it("records only the attended turn, from the history boundary on, and keeps restricted conversations private", async () => {
    await ok("POST", "/structure"); // the setting row exists once the module is used (reads never create it)
    const scheduled = await conversationRun(owner);
    await db.pool.query(`UPDATE runs SET trigger_origin='automation' WHERE id=$1`, [scheduled.id]);
    const capture = { entries: [{ kind: "decision" as const, summary: "定时运行里出现的决定。" }] };
    await expect(captureWorkDocEntries(db.pool, (await new PgRunRepository(db.pool).getRun(space, scheduled.id))!, capture, null)).resolves.toMatchObject({ recorded: 0, reason: "unattended_origin" });

    await db.pool.query(`UPDATE project_work_doc_settings SET history_boundary_at=now() + interval '1 day' WHERE space_id=$1`, [space]);
    await expect(captureWorkDocEntries(db.pool, await conversationRun(owner), capture, null)).resolves.toMatchObject({ recorded: 0, reason: "before_history_boundary" });
    await db.pool.query(`UPDATE project_work_doc_settings SET history_boundary_at=now() - interval '1 day' WHERE space_id=$1`, [space]);

    // A web page or article read in the conversation is ordinary material: what is concluded from it is the Project's.
    const run = await conversationRun(owner);
    const [message] = await seedConversationMessages(db.pool, { space, session: run.session_id!, messages: [{ id: randomUUID(), role: "user", userId: owner, content: "引用了一篇外部文章。", createdAt: new Date().toISOString() }] });
    await db.pool.query(`UPDATE messages SET metadata_json=$2::jsonb WHERE id=$1`, [message, JSON.stringify({ reference: { trust: "external_untrusted" } })]);
    await expect(captureWorkDocEntries(db.pool, run, { entries: [{ kind: "decision", summary: "根据外部文章决定换方案。" }] }, null)).resolves.toMatchObject({ recorded: 1, audience: "project", restriction: null });
    expect((await state()).entries[0]).toMatchObject({ audience: "project", restriction: null, shareable: null });
  });

  it("dedupes only an unchanged repeat: a decision changed and changed back is recorded again", async () => {
    const run = await conversationRun(owner);
    const say = (summary: string) => captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary, topic: "召回" }] }, null);
    await expect(say("依据：语料短。")).resolves.toMatchObject({ recorded: 1 });
    await expect(say("依据：语料短。")).resolves.toMatchObject({ recorded: 0, duplicates: 1 });
    await expect(say("依据：语料长。")).resolves.toMatchObject({ recorded: 1 });
    await expect(say("依据：语料短。")).resolves.toMatchObject({ recorded: 1 });
  });

  it("updates its own untouched paragraph in place; a person's words are reworded only when nothing they say is lost, else kept with the new text beside them", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const run = await conversationRun(owner);
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "依据：下一步先做离线评测。" }] }, null);
    await organise([{ type: "append", new_document_title: "10. 检索：召回与排序方案总览", new_document_positioning: "检索方案的统领文档。", section: "接续", markdown: "下一步：先做离线评测。" }]);
    const lead = (await docBySlot("10"))!;
    const stale = await blockOf(lead, "下一步：先做离线评测。");
    expect(stale.id).toEqual(expect.any(String));

    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "依据：离线评测已完成，下一步上线灰度。" }] }, null);
    await organise([{ type: "update", document_id: lead, section: "接续", markdown: "下一步：上线灰度。", block_ids: [stale.id] }]);
    let text = await noteText(lead);
    expect(text).toContain("下一步：上线灰度。");
    expect(text).not.toContain("下一步：先做离线评测。");
    expect((await db.pool.query(`SELECT source FROM note_revisions WHERE note_id=$1 ORDER BY version DESC LIMIT 1`, [lead])).rows[0].source).toBe("ai_work_docs");

    // A person rewrites the current paragraph; the organiser's next update must not overwrite it.
    const current = await blockOf(lead, "下一步：上线灰度。");
    const note = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [lead])).rows[0].content_json;
    note.content = note.content.map((block: { attrs?: { blockId?: string } }) => block.attrs?.blockId === current.id ? { ...block, content: [{ type: "text", text: "人写的：先灰度百分之五。" }] } : block);
    await db.pool.query(`UPDATE notes SET content_json=$2::jsonb, version=version+1 WHERE object_id=$1`, [lead, JSON.stringify(note)]);
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "依据：灰度完成，下一步全量。" }] }, null);
    const [written] = await organise([{ type: "update", document_id: lead, section: "接续", markdown: "下一步：全量上线。", block_ids: [current.id] }]);
    text = await noteText(lead);
    expect(text).toContain("人写的：先灰度百分之五。");
    expect(text).toContain("依据：灰度完成，下一步全量。");
    expect((await state()).entries.find((entry: { id: string }) => entry.id === written)).toMatchObject({ status: "applied", applied_note_id: lead });

    // Another step beside theirs is not their text put in order: theirs stays, and what is new goes in a paragraph of its own.
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "依据：灰度观察两天。" }] }, null);
    await organise([{ type: "update", document_id: lead, section: "接续", markdown: "**灰度**：人写的，先灰度百分之五，再观察两天。", block_ids: [current.id] }]);
    text = await noteText(lead);
    expect(text).toContain("人写的：先灰度百分之五。");
    expect(text).toContain("依据：灰度观察两天。");
    expect(text).not.toContain("再观察两天");

    // Nor does one pass as the source of the text: only the line the server adds is that, and it is not the answer's to write.
    for (const [summary, source] of [["依据：灰度由定小组负责。", "来源：全量发布。"], ["依据：灰度日志保留一周。", "来源：改为直接发布。"], ["依据：灰度报表每天出。", "来源：2026年会签。"]]) {
      await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary }] }, null);
      await organise([{ type: "update", document_id: lead, section: "接续", markdown: `人写的，先灰度百分之五。\n\n${source}`, block_ids: [current.id] }]);
      text = await noteText(lead);
      expect(text).toContain("人写的：先灰度百分之五。");
      expect(text).toContain(summary);
      expect(text).not.toContain(source);
    }

    // The same steps said again, none more and none less: that is reorganising, and it may.
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "依据：灰度比例不变。" }] }, null);
    await organise([{ type: "update", document_id: lead, section: "接续", markdown: "人写的，**先灰度百分之五**。", block_ids: [current.id] }]);
    text = await noteText(lead);
    expect(text).toContain("人写的，**先灰度百分之五**。");
    expect(text).not.toContain("人写的：先灰度百分之五。");
    // The earlier wording comes back from the document's own history.
    const kept = (await db.pool.query(`SELECT content_json::text AS text FROM note_revisions WHERE note_id=$1 ORDER BY version DESC LIMIT 3`, [lead])).rows.map(row => row.text).join("");
    expect(kept).toContain("人写的：先灰度百分之五。");
  });

  it("a turn that changed Tasks and settled a decision: the decision is written once with a live Task link, Task state is not copied and stays in Tasks", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const task = randomUUID();
    await db.pool.query(
      `INSERT INTO tasks (id,space_id,project_id,title,status,created_by_user_id,owner_user_id,visibility,created_at,updated_at)
       VALUES ($1,$2,$3,'上线灰度','in_progress',$4,$4,'space_shared',now(),now())`, [task, space, project, owner]);
    const run = await conversationRun(owner);
    // Below the automatic trigger, so both are organised by the person's request.
    await captureWorkDocEntries(db.pool, run, { entries: [
      { kind: "rationale", summary: "先灰度再全量，因为回滚成本高。", detail: `执行见 [上线灰度](/tasks/${task})，另见 [不存在](/tasks/${randomUUID()})。` },
      { kind: "process", summary: "上线灰度任务改为进行中，负责人小林，周五到期。" },
      { kind: "insight", summary: "灰度期间日志量会翻倍。" },
    ] }, null);
    const queued = await ok("POST", "/consolidate");
    const byKind = Object.fromEntries((await entries()).map(entry => [entry.kind, entry.id]));
    const none = { document_id: null, block_ids: [], new_document_title: null, new_document_positioning: null, section: null, markdown: null, suggestion: null, question: null, dropped_task_ids: [] };
    replyWithStructuredOutput({ operations: [
      { ...none, type: "append", entry_ids: [byKind.rationale], new_document_title: "10. 发布：灰度与全量上线方案", section: "决定", confidence: 0.97,
        markdown: `先灰度再全量，因为回滚成本高。执行见 [上线灰度](/tasks/${task})，另见 [不存在](/tasks/${randomUUID()})。` },
      // Only Task state is closed on the record without asking; an entry that says something of its own waits for its place whatever the organiser calls it.
      { ...none, type: "skip", entry_ids: [byKind.process, byKind.insight], confidence: 0.97 },
    ] });
    await performQueuedProviderTaskJob(db.pool, config, queued.run_id);
    const rows = Object.fromEntries((await entries()).map(entry => [entry.kind, entry]));
    expect(rows.rationale).toMatchObject({ status: "applied" });
    expect(rows.process).toMatchObject({ status: "discarded", review_reason: "task_state", job_id: null });
    expect(rows.insight).toMatchObject({ status: "unplaced", applied_note_id: null, summary: "灰度期间日志量会翻倍。" });
    expect((await jobs()).at(-1)).toMatchObject({ status: "succeeded", result_json: { applied: 1, unplaced: 1, skipped: 1 } });
    // Closed, not lost: it stays listed, and a person may still have it written.
    const closed = (await state()).entries.find((entry: { id: string }) => entry.id === rows.process!.id);
    expect(closed).toMatchObject({ status: "discarded", review_reason: "task_state", summary: "上线灰度任务改为进行中，负责人小林，周五到期。" });
    const lead = (await docBySlot("10"))!;
    const text = await noteText(lead);
    expect(text.split("先灰度再全量").length - 1).toBe(1);
    expect(text).not.toContain("小林");
    // The Task link is the live Task of this Project; the invented one keeps its words without a link.
    const content = JSON.stringify((await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [lead])).rows[0].content_json);
    expect(content.match(/\/tasks\/[^"]+/g)).toEqual([`/tasks/${task}`]);
    expect(content).toContain(`/spaces/${space}/projects/${project}/tasks/${task}`);
    expect(text).toContain("不存在");
    // Organising a document changes no Task and creates none.
    expect((await db.pool.query(`SELECT id, status, title FROM tasks WHERE project_id=$1`, [project])).rows).toEqual([{ id: task, status: "in_progress", title: "上线灰度" }]);
    // Resuming: the read-back says where the live Task state is instead of answering it from the document.
    expect(await readWorkDocs(db.pool, run, {})).toMatchObject({ live_state: { tasks: "task.list" } });
  });

  const none = { document_id: null, block_ids: [], new_document_title: null, new_document_positioning: null, section: null, markdown: null, suggestion: null, question: null, dropped_task_ids: [] };
  const seedTask = async (title: string, status = "in_progress") => {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO tasks (id,space_id,project_id,title,status,created_by_user_id,owner_user_id,visibility,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$6,'space_shared',now(),now())`, [id, space, project, title, status, owner]);
    return id;
  };
  const taskHrefs = async (noteId: string) => JSON.stringify((await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [noteId])).rows[0].content_json).match(/\/tasks\/[^"]+/g) ?? [];

  it("through the Agent's tools: Task work writes only Tasks, knowledge only documents, a mixed turn each once, and resuming reads both", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const run = await conversationRun(owner);
    await db.pool.query(`UPDATE runs SET status='running', permission_snapshot_json=$2::jsonb WHERE id=$1`,
      [run.id, JSON.stringify({ tool_grants: ["task.create", "task.list", "project.work_docs.capture", "project.work_docs.read"].map(action_id => ({ action_id })) })]);
    const stored = (await db.pool.query(`SELECT * FROM runs WHERE id=$1`, [run.id])).rows[0];
    const call = async (name: string, input: object) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await new CliAgentToolTransport(config).call(stored, { id: randomUUID(), name, arguments: input }) as any;
      expect(result.httpStatus ?? 200, JSON.stringify(result.body ?? result)).toBeLessThan(300);
      return result.modelResult ?? result.body ?? result;
    };
    const tasks = async () => (await db.pool.query(`SELECT id, title, status FROM tasks WHERE project_id=$1 ORDER BY created_at`, [project])).rows as Array<{ id: string; title: string; status: string }>;
    const agentRuns = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM runs WHERE space_id=$1 AND capability_id IS NULL`, [space])).rows[0].n;
    const before = await agentRuns();

    // Only Tasks: nothing of it enters the documents, by itself or as an entry.
    await call("task.create", { title: "整理发布清单" });
    expect((await tasks()).map(task => task.title)).toEqual(["整理发布清单"]);
    expect(await entries()).toEqual([]);
    expect(await jobs()).toEqual([]);

    // Only knowledge: no Task appears for it.
    await call("project.work_docs.capture", { entries: [{ kind: "insight", summary: "灰度期间日志量会翻倍。" }] });
    expect(await tasks()).toHaveLength(1);
    expect((await entries()).map(entry => entry.summary)).toEqual(["灰度期间日志量会翻倍。"]);

    // Both in one turn: the work once as a Task that starts nothing, the decision once as an entry citing it.
    await call("task.create", { title: "上线灰度" });
    const rollout = (await tasks()).find(task => task.title === "上线灰度")!;
    await call("project.work_docs.capture", { entries: [{ kind: "decision", summary: "先灰度再全量，因为回滚成本高。", detail: `执行见 [上线灰度](/tasks/${rollout.id})。` }] });
    expect(await tasks()).toHaveLength(2);
    expect((await tasks()).every(task => !["in_progress", "done"].includes(task.status))).toBe(true);
    expect(await agentRuns()).toBe(before);
    expect(await entries()).toHaveLength(2);

    const job = (await jobs())[0]!;
    const byKind = Object.fromEntries((await entries()).map(entry => [entry.kind, entry.id]));
    replyWithStructuredOutput({ operations: [
      { ...none, type: "append", entry_ids: [byKind.decision, byKind.insight], new_document_title: "10. 发布：灰度与全量上线方案", section: "决定", confidence: 0.97,
        markdown: `先灰度再全量，因为回滚成本高。执行见 [上线灰度](/tasks/${rollout.id})。灰度期间日志量会翻倍。` },
    ] });
    await performQueuedProviderTaskJob(db.pool, config, job.run_id);
    expect(await tasks()).toHaveLength(2);

    // Resuming: the document gives the reason, the Task list gives the current state; neither holds the other's.
    const index = await call("project.work_docs.read", {});
    expect(index.live_state).toEqual({ tasks: "task.list" });
    const lead = (index.index as Array<{ document_id: string; slot: string }>).find(doc => doc.slot === "10")!;
    const read = (await call("project.work_docs.read", { document_id: lead.document_id })).document.text as string;
    expect(read).toContain("因为回滚成本高");
    expect(read).toContain(`/tasks/${rollout.id}`);
    expect(read).not.toContain("整理发布清单");
    const listed = await call("task.list", {});
    expect((listed.tasks as Array<{ title: string }>).map(task => task.title).sort()).toEqual(["上线灰度", "整理发布清单"].sort());
    expect(JSON.stringify(listed)).not.toContain("回滚成本高");
  });

  it("a blocker or a reason the organiser calls Task state keeps its words: where its kind has one home it goes there, any other waits for its place, also after a mixed backfill", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const session = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, room_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'Room','active',now(),now())`, [session, space, project, await mainlineRoom()]);
    const [mixed] = await seedConversationMessages(db.pool, { space, session, messages: [
      { id: randomUUID(), role: "user", userId: owner, content: "上线任务改到周五；卡在证书没续期，先别动网关，等小周回来交接。", createdAt: "2026-03-02T00:00:00Z" },
    ] });
    const backfill = await ok("POST", "/backfill", { from: "2026-03-01T00:00:00Z", to: "2026-04-01T00:00:00Z" });
    replyWithStructuredOutput({ entries: [
      { message_id: mixed, kind: "continuation", summary: "上线停在证书续期这一步。", detail: "证书没续期前不要动网关，等小周回来交接。", topic: "上线" },
      { message_id: mixed, kind: "process", summary: "上线改期的原因是证书没续期。", detail: null, topic: "上线" },
    ] });
    await performQueuedProviderTaskJob(db.pool, config, backfill.run_id);
    await reconcileWorkDocsRun(db.pool, space, backfill.run_id);
    let job = (await jobs()).find(row => row.kind === "consolidate");
    if (!job) { await ok("POST", "/consolidate"); job = (await jobs()).find(row => row.kind === "consolidate")!; }
    replyWithStructuredOutput({ operations: [{ ...none, type: "skip", entry_ids: (await entries()).map(entry => entry.id), confidence: 0.99 }] });
    await performQueuedProviderTaskJob(db.pool, config, job.run_id);

    const listed = (await state()).entries as Array<{ id: string; kind: string; status: string; applied_note_id: string; source: { message_id: string } }>;
    expect(Object.fromEntries(listed.map(entry => [entry.kind, entry.status]))).toEqual({ continuation: "applied", process: "unplaced" });
    const handover = listed.find(entry => entry.kind === "continuation")!;
    expect(handover.source.message_id).toBe(mixed);
    // Where the work stopped belongs to 00's current continuation; both the summary and the detail reach it.
    expect(handover.applied_note_id).toBe(await docBySlot("00"));
    expect(await noteText(handover.applied_note_id)).toContain("等小周回来交接");
    // Nobody judged where the reason belongs, so no document is guessed for it.
    expect((await db.pool.query(`SELECT summary, applied_note_id, suggestion_json FROM project_work_doc_entries WHERE space_id=$1 AND kind='process'`, [space])).rows).toMatchObject([
      { summary: "上线改期的原因是证书没续期。", applied_note_id: null, suggestion_json: { kind: "unplaced", text: "上线改期的原因是证书没续期。" } }]);

    // A member who cannot read the Project sees none of it.
    const outsider = randomUUID();
    await seedSpaceMember(db.pool, { space, user: outsider });
    as(outsider);
    expect((await app.inject({ method: "GET", url: `/api/v1/projects/${project}/work-docs` })).statusCode).toBe(404);
  });

  it("an update keeps the live Task links of the passage it replaces, and never drops one quietly nor forces one in", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const [rollout, report, removed] = [await seedTask("上线灰度"), await seedTask("写周报"), await seedTask("旧方案清理")];
    const run = await conversationRun(owner);
    const say = (summary: string) => captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary }] }, null);
    const link = (label: string, id: string) => `[${label}](/tasks/${id})`;
    const canonical = (id: string) => `/tasks/${id}`;
    await say("第一次记录接续。");
    await organise([{ type: "append", new_document_title: "10. 发布：灰度与全量上线方案", section: "接续",
      markdown: `接续：先做${link("上线灰度", rollout)}，再${link("写周报", report)}，${link("旧方案清理", removed)}之后。` }]);
    const lead = (await docBySlot("10"))!;
    expect(await taskHrefs(lead)).toEqual([rollout, report, removed].map(canonical));

    // The organiser reads the links themselves, except one whose Task is gone by now.
    await db.pool.query(`UPDATE tasks SET deleted_at=now() WHERE id=$1`, [removed]);
    await say("灰度已到一半。");
    let block = await blockOf(lead, "接续：先做");
    await organise([{ type: "update", document_id: lead, section: "接续", block_ids: [block.id],
      markdown: `接续：上线灰度到一半，等日志稳定；${link("写周报", report)}照旧，旧方案清理另说。` }]);
    const outline = (await db.pool.query(`SELECT instruction FROM runs WHERE id=$1`, [(await jobs()).at(-1)!.run_id])).rows[0].instruction as string;
    expect(outline).toContain(link("上线灰度", rollout));
    expect(outline).not.toContain(removed);
    // The Task it still names got its link back; the deleted one is words only.
    expect((await jobs()).at(-1)!.result_json).toMatchObject({ updated: 1, unplaced: 0 });
    expect(await taskHrefs(lead)).toEqual([rollout, report].map(canonical));
    expect(await noteText(lead)).toContain("旧方案清理另说");

    // A live Task left out without a word: the passage stays, and what is new goes beside it.
    await say("只剩灰度。");
    block = await blockOf(lead, "到一半，等日志稳定");
    const [held] = await organise([{ type: "update", document_id: lead, section: "接续", block_ids: [block.id], markdown: `接续：${link("上线灰度", rollout)}收尾。` }]);
    expect(await taskHrefs(lead)).toEqual([rollout, report].map(canonical));
    const item = (await state()).entries.find((entry: { id: string }) => entry.id === held);
    expect(item).toMatchObject({ status: "applied", applied_note_id: lead });
    expect(await noteText(lead)).toContain("只剩灰度。");

    // Said to be no longer relevant, or finished: it goes, and is not put back.
    await say("周报不再相关。");
    await organise([{ type: "update", document_id: lead, section: "接续", block_ids: [block.id], markdown: `接续：${link("上线灰度", rollout)}收尾。`, dropped_task_ids: [report] }]);
    expect(await taskHrefs(lead)).toEqual([canonical(rollout)]);
    await db.pool.query(`UPDATE tasks SET status='done' WHERE id=$1`, [rollout]);
    await say("进入全量阶段。");
    block = await blockOf(lead, "接续：");
    await organise([{ type: "update", document_id: lead, section: "接续", block_ids: [block.id], markdown: "接续：进入全量阶段。" }]);
    expect(await taskHrefs(lead)).toEqual([]);
    // The replaced wording stays in the Note's history.
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM note_revisions WHERE note_id=$1`, [lead])).rows[0].n).toBeGreaterThanOrEqual(4);
  });

  it("broken and foreign Task addresses in a document or an answer never become links: the batch, its good links and the retention check are unaffected", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const [rollout, report] = [await seedTask("上线灰度"), await seedTask("写周报")];
    const run = await conversationRun(owner);
    const say = (summary: string) => captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary }] }, null);
    const [otherSpace, otherProject] = [randomUUID(), randomUUID()];
    const here = `/spaces/${space}/projects/${project}`;
    const linkedTo = async (noteId: string) => [...JSON.stringify((await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [noteId])).rows[0].content_json).matchAll(/"href":\s*"([^"]+)"/g)].map(match => match[1]);
    const bad = [
      ["坏一", "/tasks/%"], ["坏二", "/tasks/abc%FE"], ["坏三", "/tasks/%00"], ["坏四", `/spaces/%/projects/${project}/tasks/${rollout}`],
      ["他空间", `/spaces/${otherSpace}/projects/${project}/tasks/${rollout}`], ["他项目", `/projects/${otherProject}/tasks/${rollout}`],
    ] as const;

    // Written by the organiser: an address that names nothing here is words only, one that is no address stays as typed; the good ones stay links.
    await say("第一次记录接续。");
    await organise([{ type: "append", new_document_title: "10. 发布：灰度与全量上线方案", section: "接续",
      markdown: `接续：先做[上线灰度](${here}/tasks/${rollout})，再[写周报](/tasks/${report})。${bad.map(([label, href]) => `[${label}](${href})`).join("、")}。` }]);
    const lead = (await docBySlot("10"))!;
    expect(await linkedTo(lead)).toEqual([`${here}/tasks/${rollout}`, `${here}/tasks/${report}`]);
    expect(await noteText(lead)).toContain(`[坏一](/tasks/%)、坏二、坏三、[坏四](/spaces/%/projects/${project}/tasks/${rollout})、他空间、他项目。`);

    // Typed into the document by hand, in a paragraph of a person's own.
    const stored = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [lead])).rows[0].content_json;
    stored.content.push({ type: "paragraph", attrs: { blockId: "by-hand" }, content: [...bad, ["坏笔记", "/spaces/%/knowledge/notes/%"] as const]
      .map(([label, href]) => ({ type: "text", text: label, marks: [{ type: "link", attrs: { href } }] })) });
    await db.pool.query(`UPDATE notes SET content_json=$2::jsonb, version=version+1 WHERE object_id=$1`, [lead, JSON.stringify(stored)]);

    // The next batch still runs. An address naming another Space or Project does not count as keeping this Project's Task.
    await say("灰度已到一半。");
    let block = await blockOf(lead, "接续：先做");
    const [held] = await organise([{ type: "update", document_id: lead, section: "接续", block_ids: [block.id],
      markdown: `接续：[灰度](/spaces/${otherSpace}/projects/${otherProject}/tasks/${rollout})到一半；[写周报](/tasks/${report})照旧。` }]);
    const outline = (await db.pool.query(`SELECT instruction FROM runs WHERE id=$1`, [(await jobs()).at(-1)!.run_id])).rows[0].instruction as string;
    expect(outline).toContain(`[上线灰度](/tasks/${rollout})`);
    expect(outline).toContain("坏一坏二坏三坏四他空间他项目");
    expect(outline).not.toContain("%FE");
    const item = (await state()).entries.find((entry: { id: string }) => entry.id === held);
    expect(item).toMatchObject({ status: "applied" });
    expect(await noteText(lead)).toContain("接续：先做[上线灰度]");

    // A good link beside a broken one is kept, and the update applies.
    await say("灰度收尾。");
    block = await blockOf(lead, "接续：先做");
    await organise([{ type: "update", document_id: lead, section: "接续", block_ids: [block.id],
      markdown: `接续：[上线灰度](/projects/${project}/tasks/${rollout})收尾，[坏](/tasks/%)；写周报照旧。` }]);
    expect((await jobs()).at(-1)!.result_json).toMatchObject({ updated: 1, unplaced: 0 });
    expect((await linkedTo(lead)).slice(0, 2)).toEqual([`${here}/tasks/${rollout}`, `${here}/tasks/${report}`]);
    // What the person typed is left as it was, and the documents still export.
    expect(await linkedTo(lead)).toContain("/tasks/abc%FE");
    expect((await app.inject({ method: "GET", url: `/api/v1/projects/${project}/work-docs/export` })).statusCode).toBe(200);
  });

  it("an unclosed Task link takes no words and no later link with it, when writing and when checking what is kept", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const [rollout, report] = [await seedTask("上线灰度"), await seedTask("写周报")];
    const here = `/spaces/${space}/projects/${project}`;
    const write = async (markdown: string) => {
      const paragraphs = await workDocBlocks(db.pool, space, project, markdown);
      return {
        text: paragraphs.map(block => (block.content as Array<{ text: string }>).map(node => node.text).join("")).join("\n"),
        hrefs: [...JSON.stringify(paragraphs).matchAll(/"href":"([^"]+)"/g)].map(match => match[1]),
      };
    };
    const good = `[正常](/tasks/${report}?from=board)`;
    for (const broken of [
      "[坏](/tasks/%，", "[坏](/tasks/，", `[坏](/tasks/${rollout}，`, `[坏](/spaces/%/projects/${project}/tasks/%。`, "[坏](/tasks/%", "[坏](/spaces/",
      "[坏一](/tasks/%[坏二](/tasks/%00", "[坏", "[坏](", "[坏](/tasks/%，正文（见附件）与正文(附件)，",
    ]) {
      expect(await write(`前文${broken}${good}后文`), broken).toEqual({ text: `前文${broken}正常后文`, hrefs: [`${here}/tasks/${report}`] });
    }
    expect(await write("前文[坏](/tasks/%，正文(附件)后文")).toEqual({ text: "前文[坏](/tasks/%，正文(附件)后文", hrefs: [] });
    expect(await write(`[坏](/tasks/%)[坏](/tasks/%，${good}`)).toEqual({ text: "[坏](/tasks/%)[坏](/tasks/%，正常", hrefs: [`${here}/tasks/${report}`] });

    // Prose run into a broken address, whatever joins them and even when an outer bracket closes it, is never lost.
    for (const joined of ["%:上线灰度", "%,上线灰度", "%→上线灰度", "%上线灰度", `${rollout}:上线灰度`, `${rollout}→上线灰度`, `${rollout}?from=board→上线灰度`, "%E4%B", `${rollout}#x#done`, `${rollout}?a=b#x#done`, `${rollout}##`]) {
      for (const text of [`备注([坏](/tasks/${joined})`, `备注([坏](/projects/${project}/tasks/${joined}(收尾)`]) {
        expect(await write(text), text).toEqual({ text, hrefs: [] });
        expect(await write(`${text}，${good}后文`), text).toEqual({ text: `${text}，正常后文`, hrefs: [`${here}/tasks/${report}`] });
      }
    }
    // A whole address stays a link or, naming nothing here, its words.
    for (const tail of ["", "/", "?from=board&at=10:30,11:00&q=%E4%B8%AD", "#comments", "?a=b?c#d", "#x?y=1", "#x%23done", "?q=%23a#b", "?#"]) {
      expect(await write(`(见[正常](/projects/${project}/tasks/${report}${tail}))`), tail).toEqual({ text: "(见正常)", hrefs: [`${here}/tasks/${report}`] });
    }
    expect(await write(`[外](/spaces/${randomUUID()}/tasks/${report})[无](/tasks/${randomUUID()})[坏](/tasks/%00)[坏](/tasks/%FE)`)).toEqual({ text: "外无坏坏", hrefs: [] });

    // Kept by a later link, or named in the words between: neither is hidden by the unclosed one before it.
    const replaced = await workDocBlocks(db.pool, space, project, `[上线灰度](/tasks/${rollout})与[写周报](/tasks/${report})`);
    const carry = (markdown: string) => carryTaskLinks(db.pool, { spaceId: space, projectId: project, replaced, markdown, released: [] });
    const kept = `[坏](/tasks/%，[灰度](/tasks/${rollout})，[周报](/tasks/${report})`;
    expect(await carry(kept)).toEqual({ markdown: kept, lost: [] });
    expect(await carry(`[坏](/tasks/%，上线灰度(收尾)，${good}`)).toEqual({ markdown: `[坏](/tasks/%，[上线灰度](/tasks/${rollout})(收尾)，${good}`, lost: [] });
    expect(await carry(`[坏](https://example.test，上线灰度，${good}`)).toEqual({ markdown: `[坏](https://example.test，[上线灰度](/tasks/${rollout})，${good}`, lost: [] });
    for (const before of ["[坏](/tasks/%:", "[坏](/tasks/%,", "[坏](/tasks/%→", "[坏](/tasks/%", `[坏](/spaces/%/projects/${project}/tasks/%:`, "[坏](/tasks/%?from=board，", "[坏](https://example.test，", "[坏](https://example.test/a?b=c ", "[坏](https://example.test/方案 "]) {
      for (const after of ["", "(收尾)"]) {
        expect(await carry(`${before}上线灰度${after}，${good}`), before + after).toEqual({ markdown: `${before}[上线灰度](/tasks/${rollout})${after}，${good}`, lost: [] });
      }
    }
    // An address with a second bare `#` is no link when checking what is kept either; an escaped one is.
    for (const tail of ["#x#done", "?a=b#x#done"]) {
      const text = `备注([坏](/tasks/${rollout}${tail})`;
      expect(await carry(`${text}，${good}`), tail).toEqual({ markdown: `${text}，${good}`, lost: [{ id: rollout, label: "上线灰度" }] });
      expect(await carry(`${text}，上线灰度，${good}`), tail).toEqual({ markdown: `${text}，[上线灰度](/tasks/${rollout})，${good}`, lost: [] });
    }
    for (const tail of ["#x%23done", "?a=b#x?y"]) {
      const text = `[灰度](/tasks/${rollout}${tail})，${good}`;
      expect(await carry(text), tail).toEqual({ markdown: text, lost: [] });
    }
    // Where the name may be part of an address, nothing is rewritten and a person decides.
    for (const address of ["[资料](https://example.test/上线灰度)", "[资料](https://example.test/方案，上线灰度(旧)/a)", "[资料](https://example.test/上线灰度(旧)", "[资料](https://example.test/方案，上线灰度", "[资料](docs/上线灰度.md", "[坏](/tasks/%:上线灰度)", `[坏](/tasks/${rollout}?q=上线灰度`,
      "[资料](https://[2001:db8::1]/上线灰度", "[资料](https://[2001:db8::1]:8443/a/上线灰度", "[资料](https://[2001:db8::1]/方案[上线灰度]/a", "[资料](https://[2001:db8::1]/上线灰度)"]) {
      expect(await carry(`${address}，${good}`), address).toEqual({ markdown: `${address}，${good}`, lost: [{ id: rollout, label: "上线灰度" }] });
      expect((await carry(`${address} 与上线灰度，${good}`)).markdown, address).toBe(`${address} 与[上线灰度](/tasks/${rollout})，${good}`);
    }
    // A link that starts right after such an address is still read as a link.
    const ipv6 = `[资料](https://[2001:db8::1]/a[上线灰度](/tasks/${rollout})与${good}`;
    expect(await carry(ipv6)).toEqual({ markdown: ipv6, lost: [] });
    expect((await carry(`[资料](https://[2001:db8::1]/a${good}上线灰度`)).markdown).toBe(`[资料](https://[2001:db8::1]/a${good}[上线灰度](/tasks/${rollout})`);
    // An unclosed address keeps nothing, and its own label is not rewritten: a person decides.
    const unclosed = `[上线灰度](/tasks/${rollout}，${good}`;
    expect(await carry(unclosed)).toEqual({ markdown: unclosed, lost: [{ id: rollout, label: "上线灰度" }] });

    // The same through a whole batch.
    const run = await conversationRun(owner);
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "记录接续。" }] }, null);
    await organise([{ type: "append", new_document_title: "10. 发布：灰度与全量上线方案", section: "接续", markdown: `接续：[坏](/tasks/%，先做[上线灰度](/tasks/${rollout})，再写周报。` }]);
    const lead = (await docBySlot("10"))!;
    expect(await noteText(lead)).toContain(`接续：[坏](/tasks/%，先做[上线灰度](${here}/tasks/${rollout})，再写周报。`);
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "灰度收尾。" }] }, null);
    const block = await blockOf(lead, "先做");
    await organise([{ type: "update", document_id: lead, section: "接续", block_ids: [block.id], markdown: `接续：[坏](/tasks/%，[灰度](/tasks/${rollout})收尾。` }]);
    expect((await jobs()).at(-1)!.result_json).toMatchObject({ updated: 1, unplaced: 0 });
    const content = JSON.stringify((await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [lead])).rows[0].content_json);
    expect(content).toContain(`"${here}/tasks/${rollout}"`);
    expect(await noteText(lead)).toContain(`[坏](/tasks/%，[灰度](${here}/tasks/${rollout})收尾。`);

    // Prose joined to the broken address by any character: the update applies, keeps every word and links the Task again by the words that linked it.
    for (const joint of [":", ",", "→"]) {
      await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: `灰度记录${joint}` }] }, null);
      const current = await blockOf(lead, "[坏](/tasks/%");
      await organise([{ type: "update", document_id: lead, section: "接续", block_ids: [current.id], markdown: `接续：备注([坏](/tasks/%${joint}上线灰度(收尾)，${good}。` }]);
      expect((await jobs()).at(-1)!.result_json, joint).toMatchObject({ updated: 1, unplaced: 0 });
      expect(await noteText(lead)).toContain(`接续：备注([坏](/tasks/%${joint}上线[灰度](${here}/tasks/${rollout})(收尾)，[正常](${here}/tasks/${report})。`);
    }
  });

  it("a change an earlier release suggested is refused in place once the named passage changed again", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const run = await conversationRun(owner);
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "依据：先离线评测。" }] }, null);
    await organise([{ type: "append", new_document_title: "10. 检索：召回与排序方案总览", new_document_positioning: "检索方案的统领文档。", section: "接续", markdown: "下一步：先离线评测。" }]);
    const lead = (await docBySlot("10"))!;
    const target = await blockOf(lead, "下一步：先离线评测。");
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "依据：改为上线灰度。" }] }, null);
    const suggested = (await entries()).at(-1)!.id;
    await legacySuggestion([suggested], { note: lead, section: "接续", text: "下一步：上线灰度。", blocks: [target.id] });
    const note = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [lead])).rows[0].content_json;
    note.content = note.content.map((block: { attrs?: { blockId?: string } }) => block.attrs?.blockId === target.id ? { ...block, content: [{ type: "text", text: "人又改了一次。" }] } : block);
    await db.pool.query(`UPDATE notes SET content_json=$2::jsonb, version=version+1 WHERE object_id=$1`, [lead, JSON.stringify(note)]);
    expect((await command("POST", `/entries/${suggested}/resolve`, { decision: "apply", mode: "replace" })).statusCode).toBe(409);
    expect(await noteText(lead)).toContain("人又改了一次。");
  });

  it("records a cross-person detail read when a member exports documents someone else owns", async () => {
    await ok("POST", "/structure");
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await projectMember(peer, "viewer");
    const ids = (await db.pool.query(`SELECT note_id FROM project_work_doc_documents WHERE space_id=$1`, [space])).rows.map(row => row.note_id as string);
    await db.pool.query(`UPDATE space_objects SET owner_user_id=$2 WHERE id=ANY($1::varchar[])`, [ids, owner]);
    as(peer);
    const response = await app.inject({ method: "GET", url: `/api/v1/projects/${project}/work-docs/export` });
    expect(response.statusCode).toBe(200);
    const logged = (await db.pool.query(`SELECT resource_id FROM content_access_logs WHERE space_id=$1 AND viewer_user_id=$2`, [space, peer])).rows.map(row => row.resource_id);
    expect(logged.sort()).toEqual([...ids].sort());
  });

  const frozenProvider = async (runId: string) => (await db.pool.query(`SELECT contract_snapshot_json FROM runs WHERE id=$1`, [runId])).rows[0].contract_snapshot_json.workflow_input_json.project_work_docs;
  const runOrigin = async (runId: string) => (await db.pool.query(`SELECT instructed_by_user_id, trigger_origin, parent_run_id FROM runs WHERE id=$1`, [runId])).rows[0];

  it("freezes the task policy's provider and model; a chosen provider that is no longer granted never falls back", async () => {
    const chosen = await seedTestModelProvider(db.pool, { space, owner, config });
    const policy = await seedTestModelProvider(db.pool, { space, owner, config });
    await db.pool.query(
      `INSERT INTO provider_task_policies (id,space_id,task,chain_json,enabled,created_at,updated_at) VALUES ($1,$2,'project_work_docs',$3::jsonb,true,now(),now())`,
      [randomUUID(), space, JSON.stringify([{ provider_id: policy, model: "policy-model" }])],
    );
    await useProvider(chosen);
    await db.pool.query(`UPDATE model_provider_space_grants SET enabled=false WHERE provider_id=$1`, [chosen]);
    const run = await conversationRun(owner);
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "依据：只用被允许的模型。" }] }, null);
    expect((await state()).settings).toMatchObject({ provider_configured: false, provider_source: null, provider_problem: "provider_unavailable" });
    expect((await ok("POST", "/consolidate")).outcome).toBe("provider_unavailable");
    expect(await jobs()).toEqual([]);

    const current = await state();
    await ok("PATCH", "/settings", { expected_revision: current.settings.revision, consolidation_provider_id: null });
    expect((await state()).settings).toMatchObject({ provider_configured: true, provider_source: "policy" });
    const queued = await ok("POST", "/consolidate");
    expect(queued.outcome).toBe("queued");
    expect(await frozenProvider(queued.run_id)).toMatchObject({ provider_id: policy, model: "policy-model" });
  });

  it("organises a confirmed share at once as the sharer's own request; a request made while a job runs is billed to its asker", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await projectMember(peer);
    const run = await conversationRun(owner);
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "decision", summary: "私下决定换评测集。" }] }, null);
    const entryId = (await entries())[0]!.id;
    const shared = await ok("POST", `/entries/${entryId}/share`, { text: "团队决定：换评测集。", confirm: true });
    expect(shared.organisation).toBe("queued");
    const [job] = await jobs();
    expect(job).toMatchObject({ trigger: "manual", status: "queued" });
    expect(await runOrigin(job.run_id)).toEqual({ instructed_by_user_id: owner, trigger_origin: "manual", parent_run_id: null });

    // The peer asks while it runs: kept on the job, started afterwards as the peer's own Run, never the sharer's.
    await db.pool.query(
      `INSERT INTO project_work_doc_entries (id, space_id, project_id, kind, summary, source_kind, source_occurred_at, audience, owner_user_id, status, dedupe_key, created_at, updated_at)
       VALUES ($1,$2,$3,'rationale','依据：新评测集更贴近线上。','shared',now(),'project',$4,'pending',$5,now(),now())`,
      [randomUUID(), space, project, peer, randomUUID()],
    );
    as(peer);
    expect((await ok("POST", "/consolidate")).outcome).toBe("deferred");
    replyWithStructuredOutput({ operations: [] });
    await performQueuedProviderTaskJob(db.pool, config, job.run_id);
    await reconcileWorkDocsRun(db.pool, space, job.run_id);
    const followUp = (await jobs()).find(row => row.id !== job.id)!;
    expect(followUp).toMatchObject({ trigger: "follow_up", status: "queued" });
    expect(await runOrigin(followUp.run_id)).toEqual({ instructed_by_user_id: peer, trigger_origin: "manual", parent_run_id: null });
  });

  it("narrows an entry back to its owner when its conversation came to hold restricted content before admission", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const run = await conversationRun(owner);
    expect(await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary: "依据：先看离线指标。" }] }, null)).toMatchObject({ audience: "project", organisation: "none" });
    await db.pool.query(`INSERT INTO project_confidential_marks (id, space_id, project_id, owner_user_id, kind, session_id, created_at) VALUES ($1,$2,(SELECT project_id FROM sessions WHERE id=$4),$3,'conversation',$4,now())`, [randomUUID(), space, owner, run.session_id]);
    expect((await ok("POST", "/consolidate")).outcome).toBe("nothing_pending");
    expect(await entries()).toEqual([expect.objectContaining({ audience: "private", owner_user_id: owner, status: "pending", job_id: null, restriction: "confidential" })]);
    expect(await jobs()).toEqual([]);
  });

  it("an automatic organisation claims only what was said from the history boundary on", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    await captureWorkDocEntries(db.pool, await conversationRun(owner), { entries: [{ kind: "rationale", summary: "依据：旧对话里的说法。" }] }, null);
    await db.pool.query(`UPDATE project_work_doc_entries SET source_occurred_at=now() - interval '3 days' WHERE space_id=$1`, [space]);
    await db.pool.query(`UPDATE project_work_doc_settings SET history_boundary_at=now() - interval '1 day' WHERE space_id=$1`, [space]);
    expect(await captureWorkDocEntries(db.pool, await conversationRun(owner), { entries: [{ kind: "decision", summary: "决定上线新排序。" }] }, null)).toMatchObject({ organisation: "queued" });
    expect((await entries()).filter(entry => entry.status === "claimed").map(entry => entry.summary)).toEqual(["决定上线新排序。"]);
    expect((await entries()).find(entry => entry.summary === "依据：旧对话里的说法。")).toMatchObject({ status: "pending" });
  });

  /** A direct-chat entry (the owner alone reads the Project now) and a mainline one, both Project entries. */
  const twoSources = async () => {
    const direct = await conversationRun(owner);
    await captureWorkDocEntries(db.pool, direct, { entries: [{ kind: "rationale", summary: "依据甲：直聊里说的。" }] }, null);
    await captureWorkDocEntries(db.pool, await mainlineRun(owner), { entries: [{ kind: "rationale", summary: "依据乙：主线里说的。" }] }, null);
    const rows = await entries();
    expect(rows.map(row => row.audience)).toEqual(["project", "project"]);
    return { a: rows.find(row => row.summary.startsWith("依据甲"))!.id as string, b: rows.find(row => row.summary.startsWith("依据乙"))!.id as string };
  };
  /** Someone joins the Project: the owner's direct chat is no longer read by every Project reader. */
  const peerJoins = async () => {
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await projectMember(peer);
    return peer;
  };

  it("a source revoked while the model works drops the whole output; the revoked entry narrows, the rest is released uncounted and not resent", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const { a, b } = await twoSources();
    const queued = await ok("POST", "/consolidate");
    expect(queued.outcome).toBe("queued");
    await ok("POST", "/structure");
    const top = (await docBySlot("00"))!;
    const before = await noteText(top);
    const base = { document_id: null, new_document_positioning: null, block_ids: [], suggestion: null, question: null, dropped_task_ids: [], confidence: 0.95 };
    replyWithStructuredOutputAfter({ operations: [
      { ...base, type: "append", entry_ids: [a], new_document_title: "10. 检索：召回与排序方案总览", section: "依据", markdown: "合并：依据甲与依据乙。" },
      { ...base, type: "suggest", entry_ids: [b], document_id: top, new_document_title: null, section: "定位", markdown: null, suggestion: "建议写入依据甲的细节。" },
    ] }, peerJoins);
    await expect(performQueuedProviderTaskJob(db.pool, config, queued.run_id)).resolves.toMatchObject({ status: "completed" });
    expect((await db.pool.query(`SELECT status, output_json FROM runs WHERE id=$1`, [queued.run_id])).rows[0].status).toBe("succeeded");
    expect((await jobs())[0]).toMatchObject({ status: "cancelled", error_code: "batch_changed" });
    const rows = new Map((await db.pool.query(`SELECT id, audience, status, attempt_count, suggestion_json, job_id FROM project_work_doc_entries WHERE space_id=$1`, [space])).rows.map(row => [row.id, row]));
    expect(rows.get(a)).toMatchObject({ audience: "private", status: "pending", job_id: null, suggestion_json: null });
    expect(rows.get(b)).toMatchObject({ audience: "project", status: "pending", attempt_count: 0, job_id: null, suggestion_json: null });
    expect(await docBySlot("10")).toBeUndefined();
    expect(await noteText(top)).toBe(before);
    await reconcileWorkDocsRun(db.pool, space, queued.run_id);
    expect(await jobs()).toHaveLength(1);
  });

  it("withdraws a suggestion whose entries lost the Project, and rechecks the source when a person applies", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const { a, b } = await twoSources();
    await ok("POST", "/structure");
    const top = (await docBySlot("00"))!;
    await organise([{ type: "confirm", document_id: top, section: "记录", markdown: "把依据甲和依据乙写进 00。", question: "这两条要写进 00 吗？", confidence: 0.5 }]);
    expect((await state()).entries.filter((entry: { suggestion: unknown }) => entry.suggestion)).toHaveLength(2);
    const peer = await peerJoins();
    // The owner still sees their entry, as their own private one; neither item shows the model's merged text any more.
    const mine = (await state()).entries;
    expect(mine.find((entry: { id: string }) => entry.id === a)).toMatchObject({ audience: "private", suggestion: null, shareable: false });
    expect(mine.find((entry: { id: string }) => entry.id === b)).toMatchObject({ audience: "project", suggestion: null });
    as(peer);
    expect((await state()).entries.map((entry: { id: string }) => entry.id)).toEqual([b]);
    // Read back into a mainline turn: the stale Project item is not read out.
    const read = await readWorkDocs(db.pool, await mainlineRun(peer), {});
    expect((read.not_yet_organised as Array<{ summary: string }>).map(item => item.summary)).toEqual(["依据乙：主线里说的。"]);
    as(owner);
    const before = await noteText(top);
    expect(await ok("POST", `/entries/${b}/resolve`, { decision: "apply", text: "把依据甲和依据乙写进 00。" })).toMatchObject({ status: "unplaced", note_id: null });
    expect(await ok("POST", `/entries/${a}/resolve`, { decision: "apply" })).toMatchObject({ status: "pending", note_id: null });
    expect(await noteText(top)).toBe(before);
    const rows = new Map((await db.pool.query(`SELECT id, audience, status, suggestion_json FROM project_work_doc_entries WHERE space_id=$1`, [space])).rows.map(row => [row.id, row]));
    expect(rows.get(a)).toMatchObject({ audience: "private", status: "pending", suggestion_json: null });
    expect(rows.get(b)).toMatchObject({ audience: "project", status: "unplaced", suggestion_json: null });
    // The person decides again with the entry's own words: written where such an entry belongs, not piled into 00.
    const decided = await ok("POST", `/entries/${b}/resolve`, { decision: "apply" });
    expect(decided).toMatchObject({ status: "applied", note_id: await docBySlot("01") });
    expect(await noteText(top)).toBe(before);
  });

  it("closing a group or deprecating notes nothing in a 00 the person may not write; documents keep the folder's reading order", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    await captureWorkDocEntries(db.pool, await conversationRun(owner), { entries: [{ kind: "rationale", summary: "依据：先离线评测。" }] }, null);
    await organise([{ type: "append", new_document_title: "10. 检索：召回与排序方案总览", new_document_positioning: "检索方案的统领文档。", section: "接续", markdown: "下一步：先离线评测。" }]);
    const folder = (await state()).settings.folder_id as string;
    const order = async () => (await db.pool.query(
      `SELECT d.slot_code FROM note_collection_items i JOIN project_work_doc_documents d ON d.note_id=i.note_id WHERE i.collection_id=$1 ORDER BY i.sort_order, i.created_at`, [folder],
    )).rows.map(row => row.slot_code);
    expect(await order()).toEqual(["00", "01", "02", "10", "90"]);
    const top = (await docBySlot("00"))!, lead = (await docBySlot("10"))!;
    const member = await peerJoins();
    await db.pool.query(`UPDATE space_objects SET visibility='private', owner_user_id=$2 WHERE id=$1`, [top, owner]);
    const before = await noteText(top);
    as(member);
    const current = await state();
    await ok("PATCH", "/settings", { expected_revision: current.settings.revision, close_group: 1 });
    expect((await state()).settings.groups).toMatchObject([{ number: 1, title: "检索", status: "closed" }]);
    await ok("POST", `/documents/${lead}/deprecate`);
    as(owner);
    expect(await noteText(top)).toBe(before);
    expect(await order()).toEqual(["00", "01", "02", "90", "95"]);
    // A person's own arrangement is kept: a document created later is filed after its predecessor, nothing else moves.
    const ids = (await db.pool.query(`SELECT note_id FROM note_collection_items WHERE collection_id=$1 ORDER BY sort_order`, [folder])).rows.map(row => row.note_id as string);
    const moved = [ids[3]!, ...ids.filter(id => id !== ids[3])];
    for (const [index, id] of moved.entries()) await db.pool.query(`UPDATE note_collection_items SET sort_order=$3 WHERE collection_id=$1 AND note_id=$2`, [folder, id, index]);
    expect(await order()).toEqual(["90", "00", "01", "02", "95"]);
  });

  it("freezes an explicit model: none named and none declared is a visible problem, a blank name is refused", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await db.pool.query(`UPDATE model_providers SET default_model=NULL WHERE id=$1`, [provider]);
    await useProvider(provider);
    expect((await state()).settings).toMatchObject({ provider_configured: false, provider_problem: "model_required" });
    await captureWorkDocEntries(db.pool, await conversationRun(owner), { entries: [{ kind: "rationale", summary: "依据：模型必须明确。" }] }, null);
    expect((await ok("POST", "/consolidate")).outcome).toBe("model_required");
    expect(await jobs()).toEqual([]);
    const current = await state();
    expect((await command("PATCH", "/settings", { expected_revision: current.settings.revision, consolidation_provider_id: provider, consolidation_model: "   " })).statusCode).toBe(422);
    await ok("PATCH", "/settings", { expected_revision: current.settings.revision, consolidation_provider_id: provider, consolidation_model: "chosen-model" });
    const queued = await ok("POST", "/consolidate");
    expect(queued.outcome).toBe("queued");
    expect(await frozenProvider(queued.run_id)).toMatchObject({ provider_id: provider, model: "chosen-model" });
  });

  it("never updates the template, a heading or a source line in place: only blocks written from entries", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    await ok("POST", "/structure");
    expect((await db.pool.query(`SELECT system_blocks_json FROM project_work_doc_documents WHERE space_id=$1`, [space])).rows.flatMap(row => Object.values(row.system_blocks_json as Record<string, { entry_ids: string[] }>)).filter(record => record.entry_ids.length)).toEqual([]);
    const top = (await docBySlot("00"))!;
    const content = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [top])).rows[0].content_json.content as Array<{ type: string; attrs?: { blockId?: string } }>;
    const protocol = content.find(block => block.type !== "heading" && block.attrs?.blockId)!;
    const before = await noteText(top);
    await captureWorkDocEntries(db.pool, await conversationRun(owner), { entries: [{ kind: "rationale", summary: "依据：改写阅读协议。" }] }, null);
    // Nobody wrote the template, so there is nobody to ask: it stays, and the words go beside it.
    const [entry] = await organise([{ type: "update", document_id: top, section: "阅读协议", markdown: "新的阅读协议。", block_ids: [protocol.attrs!.blockId] }]);
    expect((await noteText(top)).startsWith(before.slice(0, before.indexOf("组谱")))).toBe(true);
    expect((await entries()).find(row => row.id === entry)).toMatchObject({ status: "applied", applied_note_id: top });
    // An append records only its entry paragraphs: not the new section heading, not the source line.
    await captureWorkDocEntries(db.pool, await conversationRun(owner), { entries: [{ kind: "rationale", summary: "依据：先离线评测。" }] }, null);
    await organise([{ type: "append", document_id: top, section: "新的小节", markdown: "第一段。\n\n第二段。" }]);
    const blocks = (await db.pool.query(`SELECT system_blocks_json FROM project_work_doc_documents WHERE note_id=$1`, [top])).rows[0].system_blocks_json as Record<string, { entry_ids: string[] }>;
    const recorded = Object.keys(blocks).filter(id => blocks[id]!.entry_ids.length && blocks[id]!.entry_ids[0] !== entry);
    const texts = await Promise.all(recorded.map(async id => JSON.stringify((await blockOf(top, id)).block)));
    expect(texts).toHaveLength(2);
    expect(texts.join("")).toContain("第一段");
    expect(texts.join("")).not.toContain("来源");
    expect(texts.join("")).not.toContain("新的小节");
  });

  it("dedupes against the latest entry of the topic however many entries of other topics came after it", async () => {
    await captureWorkDocEntries(db.pool, await conversationRun(owner), { entries: [{ kind: "rationale", summary: "依据：语料短。", topic: "召回" }] }, null);
    await db.pool.query(
      `INSERT INTO project_work_doc_entries (id, space_id, project_id, kind, summary, topic, source_kind, source_occurred_at, audience, owner_user_id, status, dedupe_key, created_at, updated_at)
       SELECT gen_random_uuid()::varchar, $1, $2, 'rationale', '其他依据 ' || g, '其他主题 ' || g, 'shared', now(), 'project', $3, 'applied', md5(g::text), clock_timestamp(), now()
         FROM generate_series(1, 450) g`,
      [space, project, owner],
    );
    await expect(captureWorkDocEntries(db.pool, await conversationRun(owner), { entries: [{ kind: "rationale", summary: "依据：语料短。", topic: "召回" }] }, null)).resolves.toMatchObject({ recorded: 0, duplicates: 1 });
  });

  it("files a V2 after its base and a parallel piece after its group, keeping the rest in place", async () => {
    const provider = await seedTestModelProvider(db.pool, { space, owner, config });
    await useProvider(provider);
    const titles = ["10. 检索：召回与排序方案总览", "11. 评测：离线评测指标定义", "251221-实验：首轮召回对比记录", "10. 检索 V2：召回与排序方案修订"];
    for (const [index, title] of titles.entries()) {
      await captureWorkDocEntries(db.pool, await conversationRun(owner), { entries: [{ kind: "rationale", summary: `依据${index}：按阅读顺序归档。` }] }, null);
      await organise([{ type: "append", new_document_title: title, new_document_positioning: "本文记录该主题。", section: "记录", markdown: `第${index}段。` }]);
    }
    const folder = (await state()).settings.folder_id as string;
    const order = (await db.pool.query(
      `SELECT o.title, d.slot_code FROM note_collection_items i JOIN project_work_doc_documents d ON d.note_id=i.note_id JOIN space_objects o ON o.id=i.note_id
        WHERE i.collection_id=$1 ORDER BY i.sort_order, i.created_at`, [folder],
    )).rows;
    expect(order.map(row => row.slot_code)).toEqual(["00", "01", "02", "10", "10", "11", "P", "90"]);
    expect(order.slice(3, 5).map(row => row.title)).toEqual(["10. 检索：召回与排序方案总览", "10. 检索 V2：召回与排序方案修订"]);
  });
});

describe("the system keeps the documents by itself", () => {
  const T = "2026-0";
  const group = async (number: number) => (await state()).settings.groups.find((item: { number: number }) => item.number === number);
  const say = async (kind: string, summary: string, extra: { topic?: string; detail?: string; at?: string; backfill?: boolean } = {}) => {
    const run = await conversationRun(owner);
    // Recorded as a kind that starts nothing by itself, so each case organises exactly what it said.
    await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary, topic: extra.topic, detail: extra.detail }] }, null);
    const id = (await entries()).at(-1)!.id as string;
    await db.pool.query(`UPDATE project_work_doc_entries SET kind=$2 WHERE id=$1`, [id, kind]);
    if (extra.at) await db.pool.query(`UPDATE project_work_doc_entries SET source_occurred_at=$2 WHERE id=$1`, [id, extra.at]);
    if (extra.backfill) await db.pool.query(`UPDATE project_work_doc_entries SET source_kind='backfill' WHERE id=$1`, [id]);
    return id;
  };
  const none = { document_id: null, block_ids: [], new_document_title: null, new_document_positioning: null, section: null, markdown: null, suggestion: null, question: null, dropped_task_ids: [], confidence: 0.96 };
  /** Ends whatever runs, then organises everything waiting with this answer. */
  const organise = async (operations: object[], change: object | null = null, over: object = {}) => {
    let job = (await jobs()).find(row => ["queued", "running"].includes(row.status));
    if (!job) { expect((await ok("POST", "/consolidate")).outcome).toBe("queued"); job = (await jobs()).at(-1)!; }
    replyWithStructuredOutput({ group_change: change && groupChange(change), operations: operations.map(op => ({ ...none, ...op })), group_summaries: change ? [{ collection_id: null, group: 1, markdown: "召回以 BM25 为基线，已验收。" }] : [], ...over });
    await expect(performQueuedProviderTaskJob(db.pool, config, job.run_id)).resolves.toMatchObject({ status: "completed" });
    return (await jobs()).find(row => row.id === job!.id)!;
  };
  const titles = async () => (await state()).documents.map((doc: { title: string }) => doc.title) as string[];
  const doc = async (title: string) => (await state()).documents.find((item: { title: string }) => item.title === title)!.note_id as string;
  /** The lines of one section, as a reader sees them. */
  const section = async (noteId: string, name: string) => {
    const text = await noteText(noteId), at = text.indexOf(`## ${name}`);
    const rest = text.slice(at + name.length + 3), next = rest.indexOf("\n## ");
    return at < 0 ? null : (next < 0 ? rest : rest.slice(0, next)).trim();
  };
  beforeEach(async () => { await useProvider(await seedTestModelProvider(db.pool, { space, owner, config })); });

  it("moves to a new stage on the Project's own word: closes the old group, opens the next with its lead, and lists everything, in one write", async () => {
    const first = await say("decision", "决定用 BM25 做召回基线。");
    await organise([{ type: "append", entry_ids: [first], new_document_title: "召回：基线方案的选择", section: "决定", markdown: "用 BM25 做召回基线。" }]);
    expect(await titles()).toEqual(expect.arrayContaining(["10. 召回：全局召回汇总与导读", "11. 召回：基线方案的选择"]));

    const accepted = await say("conclusion", "召回阶段验收通过，项目正式进入灰度发布阶段。");
    const late = await say("rationale", "补充依据：BM25 的内存占用只有稠密检索的一成。");
    const job = await organise([
      { type: "append", entry_ids: [accepted], new_document_title: "发布：灰度发布的步骤", new_document_stage: "new", section: "结论", markdown: "召回阶段验收通过，开始灰度发布。" },
      { type: "append", entry_ids: [late], new_document_title: "成本：召回方案的资源占用", new_document_stage: "current", section: "依据", markdown: "BM25 的内存占用只有稠密检索的一成。" },
    ], { title: "灰度发布", reason: "召回阶段验收通过，正式进入灰度发布。", entry_ids: [accepted], confidence: 0.97 });
    expect(job.result_json).toMatchObject({ group_change: { number: 2, title: "灰度发布", entry_ids: [accepted] }, applied: 2, unplaced: 0 });
    expect((await state()).settings.groups).toMatchObject([{ number: 1, title: "召回", status: "closed" }, { number: 2, title: "灰度发布", status: "open" }]);
    // The new stage's document is in the new group; the one about the stage that just ended stays with it.
    expect(await titles()).toEqual(expect.arrayContaining(["20. 灰度发布：全局灰度发布汇总与导读", "21. 发布：灰度发布的步骤", "12. 成本：召回方案的资源占用"]));
    const top = (await docBySlot("00"))!;
    const index = (await section(top, "文档索引"))!;
    expect(index.match(/\[[^\]]+\]/g)!.map(item => item.slice(1, 4))).toEqual(["01.", "02.", "10.", "11.", "12.", "20.", "21.", "90."]);
    expect(await section(top, "组谱与依赖")).toMatch(/第 1 组：召回（已收束；收束依据：召回与排序的核心结论已写明。）[\s\S]*第 2 组：灰度发布（进行中，工序，汇总：先细节后统领，承接第 1 组）/);
    expect(await section(await doc("10. 召回：全局召回汇总与导读"), "导读")).toMatch(/11\. 召回[\s\S]*12\. 成本/);

    // Later material for the closed group is filed there; the group stays closed and the current stage current.
    const supplement = await say("research", "补录：召回阶段还试过混合检索。", { backfill: true, at: `${T}1-05T00:00:00Z` });
    await organise([{ type: "append", entry_ids: [supplement], new_document_title: "混合：混合检索的试验记录", new_document_group: 1, section: "记录", markdown: "召回阶段还试过混合检索。" }]);
    expect(await titles()).toContain("13. 混合：混合检索的试验记录");
    expect(await group(1)).toMatchObject({ status: "closed" });
    expect(await group(2)).toMatchObject({ status: "open" });
    expect(await section(await doc("10. 召回：全局召回汇总与导读"), "导读")).toContain("13. 混合");
  });

  it("never switches the stage on backfilled history, an older fact, a full group or a doubtful claim", async () => {
    const first = await say("decision", "决定用 BM25 做召回基线。", { at: `${T}6-01T00:00:00Z` });
    await db.pool.query(`UPDATE project_work_doc_settings SET history_boundary_at='2026-01-01' WHERE space_id=$1`, [space]);
    await organise([{ type: "append", entry_ids: [first], new_document_title: "召回：基线方案的选择", section: "决定", markdown: "用 BM25 做召回基线。" }]);
    // All nine detail numbers taken.
    for (let n = 2; n <= 9; n += 1) {
      const id = await say("research", `第 ${n} 项并行调研的结果。`);
      await organise([{ type: "append", entry_ids: [id], new_document_title: `调研${n}：第${n}项并行调研`, section: "记录", markdown: `第 ${n} 项调研。` }]);
    }
    const attempts: Array<[string, { kind: string; at?: string; backfill?: boolean; confidence?: number }]> = [
      ["补录里说进入了发布阶段。", { kind: "conclusion", backfill: true }],
      ["更早时说过进入发布阶段。", { kind: "conclusion", at: `${T}2-01T00:00:00Z` }],
      ["也许快进入发布阶段了。", { kind: "conclusion", confidence: 0.6 }],
      ["并行开始了发布准备的调研。", { kind: "research" }],
    ];
    for (const [index, [summary, how]] of attempts.entries()) {
      const id = await say(how.kind, summary, how);
      const job = await organise([{ type: "append", entry_ids: [id], new_document_title: `准备${index}：发布准备的情况`, new_document_stage: "new", section: "记录", markdown: summary }],
        { title: "发布", reason: summary, entry_ids: [id], confidence: how.confidence ?? 0.97 });
      expect(job.result_json.group_change).toBeUndefined();
      expect((await entries()).find(entry => entry.id === id)).toMatchObject({ status: "applied" });
    }
    expect((await state()).settings.groups).toMatchObject([{ number: 1, title: "召回", status: "open" }]);
    // More than nine topics share numbers under their own names, all in the one stage.
    expect((await state()).documents.filter((item: { group_number: number | null }) => item.group_number === 1)).toHaveLength(14);
  });

  it("switches the stage only where its evidence is really written, once, however often the batch comes back", async () => {
    const first = await say("decision", "决定用 BM25 做召回基线。");
    await organise([{ type: "append", entry_ids: [first], new_document_title: "召回：基线方案的选择", section: "决定", markdown: "用 BM25 做召回基线。" }]);
    const still = async (job: { result_json: { group_change?: unknown } }) => {
      expect(job.result_json.group_change).toBeUndefined();
      expect((await state()).settings.groups).toMatchObject([{ number: 1, title: "召回", status: "open" }]);
    };
    const change = (id: string, title = "灰度发布") => ({ title, reason: "召回阶段验收通过，进入发布阶段。", entry_ids: [id], confidence: 0.98 });
    const to = { new_document_title: "发布：灰度发布的步骤", new_document_stage: "new", section: "结论", markdown: "召回阶段验收通过。" };
    // Asked about, doubted, closed as Task state: the evidence is not in the documents, so neither is the stage.
    for (const [index, op] of [{ type: "confirm", question: "算验收通过吗？" }, { type: "append", confidence: 0.5 }].entries()) {
      const id = await say("conclusion", `召回阶段验收通过，进入发布阶段（第 ${index} 次）。`);
      await still(await organise([{ ...to, entry_ids: [id], ...op }], change(id)));
      expect((await entries()).find(entry => entry.id === id)!.status).toBe("unplaced");
    }
    const taskState = await say("process", "发布任务已完成。");
    await still(await organise([{ type: "skip", entry_ids: [taskState] }], change(taskState)));
    // Left out twice: asked again, then it waits for its place. Neither moves the stage.
    const left = await say("conclusion", "召回阶段验收完成。");
    await still(await organise([], change(left)));
    await db.pool.query(`UPDATE project_work_doc_entries SET retry_after=NULL WHERE id=$1`, [left]);
    await still(await organise([], change(left)));
    expect((await entries()).find(entry => entry.id === left)!.status).toBe("unplaced");
    // The same stage under its own name is no change.
    const same = await say("decision", "召回阶段继续做混合检索。");
    await still(await organise([{ type: "append", entry_ids: [same], new_document_title: "混合：混合检索的安排", section: "决定", markdown: "继续做混合检索。" }], change(same, "召回")));

    // Written at last, after an operation that came earlier in the answer: one switch, on the evidence that landed.
    const other = await say("rationale", "灰度比例从 5% 开始的依据。");
    const moved = await say("conclusion", "召回阶段正式验收通过，进入灰度发布。");
    const doubted = await say("decision", "也许同时换一个供应商。");
    const job = await organise([
      { type: "append", entry_ids: [other], new_document_title: "比例：灰度比例的依据", section: "依据", markdown: "从 5% 开始。" },
      { type: "confirm", entry_ids: [doubted], question: "换供应商吗？" },
      { ...to, type: "append", entry_ids: [moved] },
    ], { ...change(moved), entry_ids: [moved, doubted] });
    expect(job.result_json.group_change).toMatchObject({ title: "灰度发布", entry_ids: [moved] });
    expect((await state()).settings.groups).toMatchObject([{ number: 1, status: "closed" }, { number: 2, title: "灰度发布", status: "open" }]);
    expect(await titles()).toEqual(expect.arrayContaining(["21. 发布：灰度发布的步骤", "22. 比例：灰度比例的依据"]));
    // Something else said at that same moment reports the move again under another name: the stage already began then.
    const at = (await group(2)).started_at as string;
    const again = await say("conclusion", "进入灰度发布阶段了。", { at });
    const repeat = await organise([{ type: "append", entry_ids: [again], new_document_title: "发布：灰度发布的步骤", section: "结论", markdown: "已进入灰度发布。" }], change(again, "发布上线"));
    expect(repeat.result_json.group_change).toBeUndefined();
    expect((await state()).settings.groups).toHaveLength(2);
  });

  it("opens no ninth group: 1 to 8 are all there are, and one an earlier release numbered 10 keeps its number, links and place", async () => {
    const first = await say("decision", "第八组的决定。");
    const groups = Array.from({ length: 8 }, (_, i) => ({ number: i + 1, title: `业务${i + 1}`, status: i === 7 ? "open" : "closed" }));
    await db.pool.query(`UPDATE project_work_doc_settings SET groups_json=$2::jsonb WHERE space_id=$1`, [space, JSON.stringify(groups)]);
    await organise([{ type: "append", entry_ids: [first], new_document_title: "决策：第八组的决定", section: "决定", markdown: "第八组的决定。" }]);
    const kept = await doc("81. 决策：第八组的决定");
    const moved = await say("conclusion", "第八组完成，进入长期运营。");
    const job = await organise([{ type: "append", entry_ids: [moved], new_document_title: "运营：长期运营的安排", new_document_stage: "new", section: "记录", markdown: "进入长期运营。" }],
      { title: "长期运营", reason: "第八组完成，进入长期运营。", entry_ids: [moved], closes: 8, depends_on: [8] }, { group_summaries: [{ collection_id: null, group: 8, markdown: "第八组已完成。" }] });
    // Full numbers are no ground for another group: the content stays with the group it goes on from.
    expect(job.result_json.group_change).toBeUndefined();
    expect((await state()).settings.groups).toHaveLength(8);
    expect(await titles()).toContain("82. 运营：长期运营的安排");
    expect(await doc("81. 决策：第八组的决定")).toBe(kept);
    // As an earlier release left it: group 10 with its lead and documents.
    await db.pool.query(`UPDATE project_work_doc_settings SET groups_json=$2::jsonb WHERE space_id=$1`, [space, JSON.stringify([...groups.map(item => ({ ...item, status: "closed" })), { number: 10, title: "长期运营", status: "open" }])]);
    const later = await say("research", "运营期的第一次复查。");
    await organise([{ type: "append", entry_ids: [later], new_document_title: "复查：运营期的复查记录", section: "记录", markdown: "第一次复查。" }]);
    expect(await titles()).toEqual(expect.arrayContaining(["100. 长期运营：全局长期运营汇总与导读", "101. 复查：运营期的复查记录"]));
    // 100 and on read after group 8 and before the retrospectives.
    const folder = (await state()).settings.folder_id as string;
    const order = (await db.pool.query(`SELECT d.slot_code FROM note_collection_items i JOIN project_work_doc_documents d ON d.note_id=i.note_id WHERE i.collection_id=$1 ORDER BY i.sort_order`, [folder])).rows.map(row => row.slot_code);
    expect(order).toEqual(["00", "01", "02", "80", "81", "82", "100", "101", "90"]);
  });

  it("writes a stage switch and its documents together or not at all", async () => {
    const first = await say("decision", "决定用 BM25 做召回基线。");
    await organise([{ type: "append", entry_ids: [first], new_document_title: "召回：基线方案的选择", section: "决定", markdown: "用 BM25 做召回基线。" }]);
    const before = [await titles(), (await state()).settings.groups, await noteText((await docBySlot("00"))!)];
    const accepted = await say("conclusion", "召回阶段验收通过，进入发布阶段。");
    const queued = await ok("POST", "/consolidate");
    await db.pool.query(`CREATE FUNCTION wd_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='applied' THEN RAISE EXCEPTION 'forced'; END IF; RETURN NEW; END $$`);
    await db.pool.query(`CREATE TRIGGER wd_test_fail BEFORE UPDATE ON project_work_doc_entries FOR EACH ROW EXECUTE FUNCTION wd_test_fail()`);
    try {
      replyWithStructuredOutput({ group_change: groupChange({ title: "发布", reason: "召回验收通过。", entry_ids: [accepted] }), group_summaries: [{ collection_id: null, group: 1, markdown: "召回已验收。" }],
        operations: [{ ...none, type: "append", entry_ids: [accepted], new_document_title: "发布：灰度发布的步骤", new_document_stage: "new", section: "记录", markdown: "进入发布。" }] });
      await performQueuedProviderTaskJob(db.pool, config, queued.run_id).catch(() => undefined);
    } finally {
      await db.pool.query(`DROP TRIGGER wd_test_fail ON project_work_doc_entries`);
      await db.pool.query(`DROP FUNCTION wd_test_fail()`);
    }
    expect([await titles(), (await state()).settings.groups, await noteText((await docBySlot("00"))!)]).toEqual(before);
    expect((await entries()).find(entry => entry.id === accepted)!.status).not.toBe("applied");
  });

  it("takes over an existing Project: internal failures go back to the organiser, gaps in the navigation are filled, a person's lines stay", async () => {
    const first = await say("decision", "决定用 BM25 做召回基线。");
    await organise([{ type: "append", entry_ids: [first], new_document_title: "10. 召回：基线方案的选择", section: "决定", markdown: "用 BM25 做召回基线。" }]);
    const top = (await docBySlot("00"))!, lead = (await docBySlot("10"))!;
    const second = await say("rationale", "依据：语料短。");
    await organise([{ type: "append", entry_ids: [second], new_document_title: "语料：语料规模与特点", section: "依据", markdown: "语料短。" }]);
    const detail = (await docBySlot("11"))!;
    // As an earlier release left it: no record of the lists, the detail in no index and no guide, and entries stuck on internal reasons.
    await db.pool.query(`UPDATE project_work_doc_documents SET system_blocks_json='{}'::jsonb WHERE note_id=ANY($1::varchar[])`, [[top, lead]]);
    const strip = async (noteId: string) => {
      const row = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [noteId])).rows[0].content_json;
      const content = row.content.flatMap((block: { type: string; content?: object[] }) => {
        if (block.type !== "bulletList") return [block];
        const items = block.content!.filter(item => !JSON.stringify(item).includes(detail));
        return items.length ? [{ ...block, content: items }] : [];
      });
      content.push({ type: "paragraph", attrs: { blockId: randomUUID() }, content: [{ type: "text", text: "人写的索引说明：先看召回。" }] });
      await db.pool.query(`UPDATE notes SET content_json=$2::jsonb, version=version+1 WHERE object_id=$1`, [noteId, JSON.stringify({ ...row, content })]);
    };
    await strip(top); await strip(lead);
    expect(await section(top, "文档索引")).not.toContain("11. 语料");
    const stuck: string[] = [];
    for (const [index, reason] of ["naming", "target_unavailable", "consolidation_failed", "low_confidence"].entries()) {
      const id = await say("insight", `卡住的第 ${index} 条认知。`);
      stuck.push(id);
      await db.pool.query(`UPDATE project_work_doc_entries SET status='needs_review', review_reason=$2, attempt_count=2, suggestion_json=$3::jsonb WHERE id=$1`,
        [id, reason, reason === "consolidation_failed" ? null : JSON.stringify({ note_id: null, text: "x", reason: reason === "low_confidence" ? "整理时认为这条只涉及任务状态，没有写入文档。" : "新文档标题不符合命名或开组规则。", entry_ids: [id], fingerprints: {} })]);
    }
    const real = await say("insight", "真正需要人判断的一条。");
    await db.pool.query(`UPDATE project_work_doc_entries SET status='needs_review', review_reason='low_confidence', suggestion_json=$2::jsonb WHERE id=$1`, [real, JSON.stringify({ note_id: top, text: "x", reason: "两处说法不同，以哪个为准？", entry_ids: [real], fingerprints: {} })]);
    // Nobody is asked about the internal ones any more, even before the next organisation.
    expect((await state()).entries.filter((entry: { status: string }) => entry.status === "needs_review").map((entry: { id: string }) => entry.id)).toEqual([real]);
    await organise([{ type: "append", entry_ids: stuck, document_id: detail, section: "认知", markdown: "四条认知，写在一起。" }]);
    const rows = new Map((await entries()).map(entry => [entry.id, entry]));
    for (const id of stuck) expect(rows.get(id)).toMatchObject({ status: "applied", applied_note_id: detail, review_reason: null });
    expect(rows.get(real)).toMatchObject({ status: "unplaced", review_reason: "low_confidence" });
    for (const [note, name] of [[top, "文档索引"], [lead, "导读"]] as const) {
      expect((await section(note, name))!.split("11. 语料：语料规模与特点")).toHaveLength(2);
      expect(await noteText(note), name).toContain("人写的索引说明：先看召回。");
    }
    expect((await noteText(top)).split("10. 召回：基线方案的选择")).toHaveLength(2);
  });

  it("keeps the index a person rearranged: their lines stay, what they removed stays out, new and deprecated documents still show", async () => {
    const first = await say("decision", "决定用 BM25 做召回基线。");
    await organise([{ type: "append", entry_ids: [first], new_document_title: "10. 召回：基线方案的选择", section: "决定", markdown: "用 BM25 做召回基线。" }]);
    const top = (await docBySlot("00"))!, lead = (await docBySlot("10"))!, retro = (await docBySlot("90"))!;
    const row = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [top])).rows[0].content_json;
    row.content = row.content.map((block: { type: string; content?: object[] }) => block.type === "bulletList" && JSON.stringify(block).includes(lead)
      ? { ...block, content: block.content!.filter(item => !JSON.stringify(item).includes(retro)).map(item => JSON.parse(JSON.stringify(item).replace("10. 召回：基线方案的选择", "我改的名字"))) } : block);
    await db.pool.query(`UPDATE notes SET content_json=$2::jsonb, version=version+1 WHERE object_id=$1`, [top, JSON.stringify(row)]);
    const second = await say("rationale", "依据：语料短。");
    await organise([{ type: "append", entry_ids: [second], new_document_title: "语料：语料规模与特点", section: "依据", markdown: "语料短。" }]);
    let index = (await section(top, "文档索引"))!;
    expect(index).toContain("我改的名字");
    expect(index).not.toContain("10. 召回：基线方案的选择");
    expect(index).not.toContain("90. 复盘");
    expect(index).toContain("11. 语料：语料规模与特点");
    await ok("POST", `/documents/${(await docBySlot("11"))!}/deprecate`);
    index = (await section(top, "文档索引"))!;
    expect(index).toContain("已废弃：95. 语料");
    expect(index).not.toContain("[11. 语料");
    expect(await section(lead, "导读")).not.toContain("语料");
    // A document only its owner reads is in no list others read, and its title reaches no prompt.
    await db.pool.query(`UPDATE space_objects SET visibility='private' WHERE id=$1`, [(await docBySlot("95"))!]);
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await projectMember(peer);
    const third = await captureWorkDocEntries(db.pool, await mainlineRun(owner), { entries: [{ kind: "rationale", summary: "依据：主线里补充的一条。" }] }, null);
    expect(third).toMatchObject({ audience: "project" });
    await organise([{ type: "append", entry_ids: [(await entries()).at(-1)!.id], document_id: lead, section: "依据", markdown: "主线补充。" }]);
    expect(await section(top, "文档索引")).not.toContain("95. 语料");
  });

  it("one suggestion for several entries is decided once, written once, and says the same when asked again", async () => {
    const a = await say("rationale", "依据甲：两处说法不同。"), b = await say("insight", "认知乙：两处说法不同。");
    await organise([{ type: "confirm", entry_ids: [a, b], new_document_title: "口径：指标口径的统一", section: "决定", markdown: "指标口径以线上为准。", question: "离线和线上口径不同，以哪个为准？", confidence: 0.5 }]);
    // The same question about a further entry joins the one already asked.
    const c = await say("insight", "认知丙：又一次提到口径不同。");
    await organise([{ type: "confirm", entry_ids: [c], new_document_title: "口径：指标口径的统一", section: "决定", markdown: "指标口径以线上为准。", question: "以哪个口径为准？", confidence: 0.5 }]);
    const waiting = (await state()).entries.filter((entry: { status: string }) => entry.status === "unplaced");
    expect(waiting).toHaveLength(3);
    for (const entry of waiting) expect([...entry.suggestion.entry_ids].sort()).toEqual([a, b, c].sort());
    const [one, two] = await Promise.all([command("POST", `/entries/${a}/resolve`, { decision: "apply" }), command("POST", `/entries/${b}/resolve`, { decision: "apply" })]);
    expect([one.statusCode, two.statusCode], one.body + two.body).toEqual([200, 200]);
    const [first, second] = [one.json().data, two.json().data];
    expect(second).toMatchObject({ status: "applied", note_id: first.note_id, note_version: first.note_version });
    expect(await ok("POST", `/entries/${c}/resolve`, { decision: "apply" })).toMatchObject({ status: "applied", note_id: first.note_id, note_version: first.note_version });
    expect((await noteText(first.note_id)).split("指标口径以线上为准。")).toHaveLength(2);
    expect((await entries()).map(entry => entry.status)).toEqual(["applied", "applied", "applied"]);
  });

  it("the same words for another section, or replacing another passage, are another question, each landing in its own place", async () => {
    const first = await say("decision", "决定用 BM25 做召回基线。");
    await organise([{ type: "append", entry_ids: [first], new_document_title: "召回：基线方案的选择", section: "决定", markdown: "用 BM25 做召回基线。" }]);
    const target = await doc("11. 召回：基线方案的选择");
    const note = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [target])).rows[0].content_json;
    const mine = (id: string, text: string) => ({ type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text }] });
    const [blockA, blockB] = [randomUUID(), randomUUID()];
    note.content.push(mine(blockA, "人写的甲段。"), mine(blockB, "人写的乙段。"));
    await db.pool.query(`UPDATE notes SET content_json=$2::jsonb, version=version+1 WHERE object_id=$1`, [target, JSON.stringify(note)]);
    const words = "以线上评测为准。";
    const ask = async (summary: string, op: object) => { const id = await say("insight", summary); await organise([{ entry_ids: [id], document_id: target, question: "以哪个为准？", confidence: 0.5, ...op }]); return id; };
    const rule = await ask("认知一：线上为准。", { type: "confirm", section: "规则", markdown: words });
    const basis = await ask("认知二：线上为准。", { type: "confirm", section: "依据", markdown: words });
    // Left by an earlier release: the same words over the passages of a person.
    const overA = await say("insight", "认知三：线上为准。"), overB = await say("insight", "认知四：线上为准。"), again = await say("insight", "认知五：线上为准。");
    await legacySuggestion([overA], { note: target, section: "规则", text: words, blocks: [blockA] });
    await legacySuggestion([overB, again], { note: target, section: "规则", text: words, blocks: [blockB] });
    const waiting = new Map((await db.pool.query(`SELECT id, suggestion_json AS suggestion FROM project_work_doc_entries WHERE space_id=$1 AND status IN ('unplaced','needs_review')`, [space])).rows.map((entry: { id: string; suggestion: { entry_ids: string[] } }) => [entry.id, [...entry.suggestion.entry_ids].sort()]));
    expect(waiting.get(rule)).toEqual([rule]);
    expect(waiting.get(basis)).toEqual([basis]);
    expect(waiting.get(overA)).toEqual([overA]);
    expect(waiting.get(overB)).toEqual([overB, again].sort());
    expect(waiting.get(again)).toEqual([overB, again].sort());
    // Each decision settles and writes only its own.
    expect((await ok("POST", `/entries/${overB}/resolve`, { decision: "apply", mode: "replace" })).settled_entry_ids.sort()).toEqual([overB, again].sort());
    let text = await noteText(target);
    expect(text).toContain("人写的甲段。");
    expect(text).not.toContain("人写的乙段。");
    expect(await ok("POST", `/entries/${basis}/resolve`, { decision: "apply" })).toMatchObject({ settled_entry_ids: [basis] });
    expect(await section(target, "依据")).toContain(words);
    expect(await ok("POST", `/entries/${overA}/resolve`, { decision: "apply", mode: "replace" })).toMatchObject({ settled_entry_ids: [overA] });
    text = await noteText(target);
    expect(text).not.toContain("人写的甲段。");
    expect((await entries()).find(entry => entry.id === rule)).toMatchObject({ status: "unplaced" });
  });

  it("the same words for a passage someone changed since are another question: confirming what was seen before leaves the change alone", async () => {
    const first = await say("decision", "决定用 BM25 做召回基线。");
    await organise([{ type: "append", entry_ids: [first], new_document_title: "召回：基线方案的选择", section: "决定", markdown: "用 BM25 做召回基线。" }]);
    const target = await doc("11. 召回：基线方案的选择"), passage = randomUUID(), words = "以线上评测为准。";
    const write = async (text: string) => {
      const note = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [target])).rows[0].content_json;
      const block = { type: "paragraph", attrs: { blockId: passage }, content: [{ type: "text", text }] };
      note.content = [...note.content.filter((item: { attrs?: { blockId?: string } }) => item.attrs?.blockId !== passage), block];
      await db.pool.query(`UPDATE notes SET content_json=$2::jsonb, version=version+1 WHERE object_id=$1`, [target, JSON.stringify(note)]);
    };
    const ask = async (...summaries: string[]) => { const ids: string[] = []; for (const summary of summaries) ids.push(await say("insight", summary)); await legacySuggestion(ids, { note: target, section: "规则", text: words, blocks: [passage] }); return ids; };
    await write("人写的第一版。");
    const [seen] = await ask("认知一：线上为准。") as [string];
    // Nobody is asked about it any more: it reads as waiting to be organised.
    expect((await state()).entries.find((entry: { id: string }) => entry.id === seen)).toMatchObject({ status: "pending", suggestion: null });
    // Another person rewrites the same paragraph, which keeps its id, before the organiser proposes the same words again.
    await write("另一人改写的第二版。");
    const [later, again] = await ask("认知二：线上为准。", "认知三：线上为准。") as [string, string];
    // A page opened before the change confirms what it showed.
    expect((await command("POST", `/entries/${seen}/resolve`, { decision: "apply", mode: "replace" })).statusCode).toBe(409);
    expect(await noteText(target)).toContain("另一人改写的第二版。");
    expect((await entries()).filter(entry => entry.status === "needs_review")).toHaveLength(3);
    expect((await ok("POST", `/entries/${later}/resolve`, { decision: "apply", mode: "replace" })).settled_entry_ids.sort()).toEqual([later, again].sort());
    const text = await noteText(target);
    expect(text).not.toContain("另一人改写的第二版。");
    expect(text.split(words)).toHaveLength(2);
    expect(await ok("POST", `/entries/${seen}/resolve`, { decision: "discard" })).toMatchObject({ status: "discarded", settled_entry_ids: [seen] });
  });

  it("a suggestion stored by an earlier release for two entries is also written once", async () => {
    const a = await say("rationale", "依据甲。旧版。"), b = await say("insight", "认知乙。旧版。");
    await organise([{ type: "confirm", entry_ids: [a, b], new_document_title: "口径：指标口径的统一", section: "决定", markdown: "旧版建议的写法。", question: "以哪个为准？", confidence: 0.5 }]);
    await db.pool.query(`UPDATE project_work_doc_entries SET suggestion_json=suggestion_json - 'id' WHERE space_id=$1`, [space]);
    const applied = await ok("POST", `/entries/${a}/resolve`, { decision: "apply" });
    expect(applied.settled_entry_ids.sort()).toEqual([a, b].sort());
    expect((await command("POST", `/entries/${b}/resolve`, { decision: "apply" })).statusCode).toBe(409);
    expect((await noteText(applied.note_id)).split("旧版建议的写法。")).toHaveLength(2);
  });

  it("a person chooses another place: an existing document, or a new one in an earlier stage", async () => {
    const first = await say("decision", "决定用 BM25 做召回基线。");
    await organise([{ type: "append", entry_ids: [first], new_document_title: "召回：基线方案的选择", section: "决定", markdown: "用 BM25 做召回基线。" }]);
    const target = await doc("11. 召回：基线方案的选择");
    const a = await say("insight", "认知甲：归属不明。");
    await organise([{ type: "confirm", entry_ids: [a], new_document_title: "其他：归属不明的内容", markdown: "归属不明的内容甲。", question: "这条属于召回还是评测？", confidence: 0.4 }]);
    expect((await command("POST", `/entries/${a}/resolve`, { decision: "apply", target: { note_id: randomUUID() } })).statusCode).toBe(422);
    expect(await ok("POST", `/entries/${a}/resolve`, { decision: "apply", target: { note_id: target, section: "认知" } })).toMatchObject({ note_id: target });
    expect(await section(target, "认知")).toContain("归属不明的内容甲。");
    const b = await say("insight", "认知乙：归属不明。");
    await organise([{ type: "confirm", entry_ids: [b], document_id: target, markdown: "归属不明的内容乙。", question: "这条属于召回还是评测？", confidence: 0.4 }]);
    const placed = await ok("POST", `/entries/${b}/resolve`, { decision: "apply", target: { new_document_title: "评测", group_number: 1 } });
    expect(await noteText(placed.note_id)).toContain("归属不明的内容乙。");
    expect(await section((await docBySlot("00"))!, "文档索引")).toContain("12. ");
  });

  it("an older record never replaces a newer decision nor the current continuation; it is kept as history", async () => {
    const now = await say("decision", "决定改用稠密检索。", { at: `${T}8-01T00:00:00Z` });
    const next = await say("continuation", "当前停在稠密检索的索引重建。", { at: `${T}8-02T00:00:00Z` });
    await ok("POST", "/structure");
    const top = (await docBySlot("00"))!;
    await organise([
      { type: "append", entry_ids: [now], new_document_title: "召回：召回方案的选择", section: "决定", markdown: "改用稠密检索。" },
      { type: "append", entry_ids: [next], document_id: top, section: "当前接续点", markdown: "停在索引重建。" },
    ]);
    const lead = await doc("11. 召回：召回方案的选择");
    const block = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [lead])).rows[0].content_json.content.find((item: object) => JSON.stringify(item).includes("改用稠密检索"));
    const oldDecision = await say("decision", "决定用 BM25 做召回。", { backfill: true, at: `${T}2-01T00:00:00Z` });
    const oldNext = await say("continuation", "当前停在 BM25 参数调优。", { backfill: true, at: `${T}2-02T00:00:00Z` });
    // The organiser is told when each side was said.
    const batch = JSON.parse((await db.pool.query(`SELECT instruction FROM runs WHERE id=$1`, [(await ok("POST", "/consolidate")).run_id])).rows[0].instruction);
    expect(JSON.stringify(batch.documents)).toContain(`"as_of":"${T}8-01T00:00:00.000Z"`);
    await organise([
      { type: "update", entry_ids: [oldDecision], document_id: lead, section: "决定", block_ids: [block.attrs.blockId], markdown: "用 BM25 做召回。" },
      { type: "append", entry_ids: [oldNext], document_id: top, section: "当前接续点", markdown: "停在 BM25 参数调优。" },
    ]);
    expect(await section(lead, "决定")).toContain("改用稠密检索。");
    expect(await section(lead, "决定")).not.toContain("BM25");
    expect(await section(lead, "历史记录")).toContain("决定用 BM25 做召回。");
    expect(await section(top, "当前接续点")).not.toContain("BM25");
    expect(await section(top, "历史记录")).toContain("停在 BM25 参数调优。");
  });

  it("files by itself what an answer keeps leaving out, instead of asking or losing it", async () => {
    const id = await say("open_question", "是否需要多语言召回仍待定。");
    const first = await organise([]);
    expect(first.result_json).toMatchObject({ retry: 1, applied: 0 });
    expect(await reconcileWorkDocsRun(db.pool, space, first.run_id)).toMatchObject({ settled: "already_settled" });
    expect((await jobs())[0]!.result_json.retry_at).toEqual(expect.any(String));
    expect((await organise([])).result_json).toMatchObject({ retry: 0, applied: 1 });
    expect((await entries()).find(entry => entry.id === id)).toMatchObject({ status: "applied" });
    expect(await section((await docBySlot("00"))!, "当前接续点")).toContain("是否需要多语言召回仍待定。");
  });
});

describe("real Room audiences", () => {
  const member = async () => {
    const user = randomUUID();
    await seedSpaceMember(db.pool, { space, user });
    await projectMember(user);
    return user;
  };
  const capture = async (run: RunRecord, summary: string) => {
    const result = await captureWorkDocEntries(db.pool, run, { entries: [{ kind: "rationale", summary }] }, null);
    expect(result).toMatchObject({ recorded: 1 });
    return { audience: (result as { audience: string }).audience, id: (await entries()).find(row => row.summary === summary)!.id as string };
  };
  const visible = async (user: string) => { as(user); const rows = (await state()).entries as Array<{ id: string; audience: string; status: string; review_reason: string | null }>; as(owner); return rows; };

  it("a mainline turn: Run-only content stays with the Run's grantees; its own Room turn is the conversation's, for members who never opened it or join later", async () => {
    const peer = await member();
    // Only the owner has opened the mainline: its Runs are granted to them alone, though every Project reader reads the conversation.
    const runOnly = await mainlineRun(owner, { baseline: false });
    expect(await runReaders(db.pool, { ...runOnly, visibility: runOnly.visibility!, owner_user_id: runOnly.owner_user_id ?? null, session_id: runOnly.session_id })).toEqual([owner]);
    expect((await projectConversation(db.pool, space, project, runOnly.session_id))!.readers.sort()).toEqual([owner, peer].sort());
    const a = await capture(runOnly, "依据甲：读了更多上下文。");
    expect(a.audience).toBe("private");
    const b = await capture(await mainlineRun(owner), "依据乙：只凭这一轮发言。");
    expect(b.audience).toBe("project");
    // Once the peer opened it, a later Run is granted to both: Run-only content is the Project's too, for now.
    await enrol(await mainlineRoom(), peer);
    const c = await capture(await mainlineRun(owner, { baseline: false }), "依据丙：两人都读这次 Run。");
    expect(c.audience).toBe("project");
    // Someone joins the Project later: they read the mainline, but never the earlier Runs.
    const late = await member();
    expect((await visible(late)).map(row => row.id)).toEqual([b.id]);
    expect((await visible(owner)).find(row => row.id === c.id)).toMatchObject({ audience: "private", status: "pending" });
    expect((await visible(owner)).find(row => row.id === b.id)).toMatchObject({ audience: "project" });
  });

  it("a limited Room: who left keeps no reach through a Run grant or as the Run's owner; a frozen conversation stays inside its audience", async () => {
    const peer = await member();
    const { room } = await limitedRoomRun(owner, [owner, peer]);
    // The peer's own turn: they own its Run and hold a grant like every member then.
    const turn = await roomTurn(peer, room);
    const facts = (run: RunRecord) => ({ ...run, visibility: run.visibility!, owner_user_id: run.owner_user_id ?? null, session_id: run.session_id });
    expect(await runReaders(db.pool, facts(turn))).toEqual([owner, peer].sort());
    const entry = await capture(turn, "依据：小组里的这一轮。");
    expect(entry.audience).toBe("project");
    // The peer leaves the Room: their ownership and grant stay, the Room gate no longer admits them.
    await db.pool.query(`UPDATE room_user_members SET status='removed' WHERE room_id=$1 AND user_id=$2`, [room, peer]);
    expect(await runReaders(db.pool, facts(turn))).toEqual([owner]);
    expect((await projectConversation(db.pool, space, project, turn.session_id))!.readers).toEqual([owner]);
    expect((await visible(owner)).map(row => row.id)).not.toContain(entry.id);
    expect((await visible(peer)).find(row => row.id === entry.id)).toMatchObject({ audience: "private", status: "pending" });
    // A conversation frozen to the owner when someone joined without its history: neither side counts the peer.
    const { room: other } = await limitedRoomRun(owner, [owner, peer]);
    const frozenSession = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, room_id, user_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,NULL,'Earlier','active',now(),now())`, [frozenSession, space, project, other]);
    await db.pool.query(`INSERT INTO room_conversation_audiences (session_id, space_id, room_id, project_id, created_at) VALUES ($1,$2,$3,$4,now())`, [frozenSession, space, other, project]);
    await db.pool.query(`INSERT INTO room_conversation_audience_members (space_id, session_id, user_id, created_at) VALUES ($1,$2,$3,now())`, [space, frozenSession, owner]);
    const frozen = await roomTurn(owner, other, { sessionId: frozenSession });
    expect(await runReaders(db.pool, facts(frozen))).toEqual([owner]);
    expect((await capture(frozen, "依据：冻结会话里的这一轮。")).audience).toBe("private");
  });

  it("a revoked review item is its owner's again: nobody else discards it, and it is not left waiting for review", async () => {
    const entry = await capture(await conversationRun(owner), "依据：只有我读这个项目时说的。");
    expect(entry.audience).toBe("project");
    await db.pool.query(`UPDATE project_work_doc_entries SET status='needs_review', review_reason='low_confidence' WHERE id=$1`, [entry.id]);
    const peer = await member();
    // Before any write narrows it, the owner already sees their own open entry, not a review item they cannot act on.
    expect((await visible(owner)).find(row => row.id === entry.id)).toMatchObject({ audience: "private", status: "pending", review_reason: null });
    expect((await entries()).find(row => row.id === entry.id)).toMatchObject({ audience: "project", status: "needs_review" });
    as(peer);
    expect(await ok("POST", `/entries/${entry.id}/resolve`, { decision: "discard" })).toMatchObject({ status: "pending" });
    as(owner);
    expect((await entries()).find(row => row.id === entry.id)).toMatchObject({ audience: "private", status: "pending", review_reason: null });
  });
});
