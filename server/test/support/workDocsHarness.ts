import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import type { TestDatabase } from "./testDatabase.js";
import { resetTables } from "./resetTables.js";
import { seedConversationMessages, seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./domainSeeds.js";
import { buildModuleServer } from "./moduleServer.js";
import { performQueuedProviderTaskJob, providerTaskTestConfig, replyWithStructuredOutput, replyWithStructuredOutputAfter, resetProviderReplies, seedTestModelProvider } from "./providerTaskFixture.js";
import { organiserAnswer } from "./workDocsAnswers.js";
import { __setAuthIdentityForTests } from "../../src/modules/auth/identity.js";
import { __setProviderCommandStoreForTests } from "../../src/modules/providers/commands/store.js";
import { withNoteWrites } from "../../src/modules/knowledge/noteWriter.js";
import { pmBlockText } from "../../src/modules/knowledge/noteDocument.js";
import { captureWorkDocEntries } from "../../src/modules/projectWorkDocs/agentTools.js";
import { documentText } from "../../src/modules/projectWorkDocs/documents.js";
import { projectWorkDocsModule } from "../../src/modules/projectWorkDocs/index.js";
import { PgRunRepository, type RunRecord } from "../../src/modules/runs/repository.js";
import { systemActionsModule } from "../../src/modules/systemActions/index.js";

export type Block = { type: string; attrs?: Record<string, unknown>; content?: Block[]; text?: string };

/** One Project whose work documents an answered model organises: real rows, real writers, a stand-in for the model alone. */
export function workDocsHarness(db: TestDatabase) {
  const at = { space: "", owner: "", project: "" };
  let app: ReturnType<typeof buildModuleServer>, config: ReturnType<typeof providerTaskTestConfig>;
  const one = async (sql: string, params: unknown[] = []) => (await db.pool.query(sql, params)).rows[0];
  const as = (user: string) => __setAuthIdentityForTests({ spaceId: at.space, userId: user });
  const state = async (user = at.owner) => {
    as(user);
    const response = await app.inject({ method: "GET", url: `/api/v1/projects/${at.project}/work-docs` });
    as(at.owner);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const command = (method: "POST" | "PATCH", path: string, payload: object = {}) =>
    app.inject({ method, url: `/api/v1/projects/${at.project}/work-docs${path}`, payload, headers: { "idempotency-key": randomUUID() } });
  const ok = async (method: "POST" | "PATCH", path: string, payload: object = {}) => {
    const response = await command(method, path, payload);
    expect(response.statusCode, response.body).toBeLessThan(300);
    return response.json().data;
  };
  /** A turn of `user`'s own chat in the Project; `message` is what they wrote. */
  const turn = async (options: { user?: string; message?: string; session?: string } = {}): Promise<RunRecord> => {
    const user = options.user ?? at.owner, run = randomUUID(), session = options.session ?? randomUUID();
    if (!options.session) await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, user_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'检索改造','active',now(),now())`, [session, at.space, at.project, user]);
    await seedRun(db.pool, { id: run, space: at.space, owner: user, agent: randomUUID(), version: randomUUID() });
    await db.pool.query(`UPDATE runs SET project_id=$2, session_id=$3, instructed_by_user_id=$4, owner_user_id=$4, visibility='private' WHERE id=$1`, [run, at.project, session, user]);
    if (options.message) {
      const [message] = await seedConversationMessages(db.pool, { space: at.space, session, messages: [{ id: randomUUID(), role: "user", userId: user, content: options.message, createdAt: new Date().toISOString() }] });
      await db.pool.query(`UPDATE runs SET model_override_json=jsonb_build_object('chat_turn', jsonb_build_object('user_message_id',$2::text)) WHERE id=$1`, [run, message]);
    }
    return (await new PgRunRepository(db.pool).getRun(at.space, run))!;
  };
  /** Records one entry of this kind, said `days` ago, without starting an organisation. */
  const say = async (kind: string, summary: string, options: { days?: number; topic?: string; detail?: string; run?: RunRecord; user?: string } = {}) => {
    expect(await captureWorkDocEntries(db.pool, options.run ?? await turn({ user: options.user }), { entries: [{ kind: "rationale", summary, ...(options.topic && { topic: options.topic }), ...(options.detail && { detail: options.detail }) }] }, null)).toMatchObject({ recorded: 1, audience: "project" });
    const id = (await one(`SELECT id FROM project_work_doc_entries WHERE space_id=$1 ORDER BY created_at DESC LIMIT 1`, [at.space])).id as string;
    await db.pool.query(`UPDATE project_work_doc_entries SET kind=$2, source_occurred_at=source_occurred_at - make_interval(days => $3) WHERE id=$1`, [id, kind, options.days ?? 0]);
    return id;
  };
  const entry = (id: string) => one(`SELECT * FROM project_work_doc_entries WHERE id=$1`, [id]);
  /** Organises what waits with this answer; `asked` is what the organiser was given, `result` what came of it. */
  const organise = async (over: { operations: object[] } & Record<string, unknown>, meanwhile?: () => Promise<unknown>) => {
    expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    const job = await one(`SELECT id, run_id FROM project_work_doc_jobs WHERE space_id=$1 ORDER BY created_at DESC LIMIT 1`, [at.space]);
    const output = organiserAnswer(over);
    if (meanwhile) replyWithStructuredOutputAfter(output, meanwhile); else replyWithStructuredOutput(output);
    await expect(performQueuedProviderTaskJob(db.pool, config, job.run_id)).resolves.toMatchObject({ status: "completed" });
    const done = await one(`SELECT status, error_code, result_json FROM project_work_doc_jobs WHERE id=$1`, [job.id]);
    expect(done, JSON.stringify([done, await one(`SELECT status, error_json FROM runs WHERE id=$1`, [job.run_id])])).toMatchObject({ status: "succeeded" });
    return { asked: JSON.parse((await one(`SELECT instruction FROM runs WHERE id=$1`, [job.run_id])).instruction), result: done.result_json as Record<string, any> };
  };
  const contentOf = async (note: string) => (await one(`SELECT content_json FROM notes WHERE object_id=$1`, [note])).content_json as Block & { content: Block[] };
  const textOf = async (note: string) => documentText(await contentOf(note) as never);
  const documents = async (directory: string | null = null) => ((await state()).documents as Array<{ note_id: string; title: string; slot_code: string; status: string; collection_id: string | null; group_number: number | null }>).filter(doc => doc.collection_id === directory);
  const noteOf = async (slot: string, directory: string | null = null) => (await documents(directory)).find(doc => doc.slot_code === slot)?.note_id as string;
  /** What a reader sees under one heading; null when there is no such section. */
  const section = async (note: string, name: string) => {
    const text = await textOf(note), start = text.indexOf(`## ${name}`);
    const rest = text.slice(start + name.length + 3), next = rest.indexOf("\n## ");
    return start < 0 ? null : (next < 0 ? rest : rest.slice(0, next)).trim();
  };
  const blockWith = async (note: string, words: string) => (await contentOf(note)).content.find(block => pmBlockText(block).includes(words))!;
  /** A person's own edit, as the editor saves it. */
  const edit = async (note: string, change: (blocks: Block[]) => Block[]) => {
    const doc = await contentOf(note);
    await withNoteWrites(db.pool, scope => scope.write({ spaceId: at.space, noteId: note, source: "user_edit", userId: at.owner, content: { kind: "doc", doc: { ...doc, content: change(doc.content) } } }));
  };
  /** Another person who may write the Project; with `reader`, one who only reads it. */
  const member = async (role: "writer" | "reader" = "writer") => {
    const user = randomUUID();
    await seedSpaceMember(db.pool, { space: at.space, user });
    await db.pool.query(`INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'active',now(),now())`, [randomUUID(), at.space, at.project, user, role === "writer" ? "member" : "viewer"]);
    return user;
  };
  /** A connected mailbox of this person's, with the consent its reads were made under. */
  const mailbox = async (user = at.owner) => {
    const [credential, connection, grant] = [randomUUID(), randomUUID(), randomUUID()];
    await db.pool.query(`INSERT INTO credentials (id,space_id,owner_user_id,name,credential_type,secret_ref,scopes_json,created_at,updated_at) VALUES ($1,$2,$3,'Gmail','gmail_oauth','enc:test','[]',now(),now())`, [credential, at.space, user]);
    await db.pool.query(`INSERT INTO gmail_connections (id,space_id,owner_user_id,google_subject,mailbox_email,credential_id,status,generation,granted_scopes,connected_at,agent_read_enabled,created_at,updated_at)
      VALUES ($1::varchar,$2,$3,$1::text,$1::text || '@example.test',$4,'active',1,'[]',now(),true,now(),now())`, [connection, at.space, user, credential]);
    await consent(user, connection, "on_demand_read", grant);
    return { connection, grant, user };
  };
  const consent = (user: string, connection: string, purpose: string, id = randomUUID()) => db.pool.query(
    `INSERT INTO plugin_data_grants (id,space_id,plugin_id,toolset,data_class,scope,data_owner_user_id,granted_by_user_id,plugin_version,authority_hash,expanded_json,status,project_id,connection_id,connection_generation,purpose,created_at,updated_at)
     VALUES ($1,$2,'core:gmail','read','sensitive','project',$3,$3,'1','test','[]','active',$4,$5,1,$6,now(),now())`, [id, at.space, user, at.project, connection, purpose]);
  const taint = (run: string, over: object) => db.pool.query(`UPDATE runs SET context_taint_json=$2::jsonb WHERE id=$1`, [run, JSON.stringify({
    schema_version: 1, narrowest_visibility: "private", input_owner_user_ids: [], non_instructing_owner_user_ids: [], ordinary_owner_user_ids: [], ordinary_source_owner_user_ids: [], ordinary_source_owners_version: 2, personal_memory_grant_ids: [], ...over })]);
  /** This Run read mail of that mailbox, as the server records it at release; `mail` names the message. */
  const readMail = async (run: string, box: { user: string; grant: string }, mail?: string) => {
    await taint(run, { plugin_reads: [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: box.user, gmail_scope: { project_id: at.project, grant_id: box.grant } }] });
    if (mail) await db.pool.query(`INSERT INTO agent_data_read_logs (id,space_id,owner_user_id,run_id,action_id,resource_type,resource_ids_json,data_class,grant_id,accessed_at) VALUES ($1,$2,$3,$4,'source.gmail.mail.read','gmail_message',$5::jsonb,'sensitive',$6,now())`,
      [randomUUID(), at.space, box.user, run, JSON.stringify([mail]), box.grant]);
  };
  const message = async (session: string, role: "user" | "assistant", content: string, user = at.owner) =>
    (await seedConversationMessages(db.pool, { space: at.space, session, messages: [{ id: randomUUID(), role, userId: role === "user" ? user : null, content, createdAt: new Date().toISOString() } as never] }))[0]!;
  /** A conversation of the Project's main Room: every Project reader reads it. */
  const shared = async () => {
    const room = await one(`SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline`, [at.space, at.project]), session = randomUUID();
    await db.pool.query(`INSERT INTO room_user_members (id, space_id, room_id, user_id, role, status, created_at, updated_at)
      SELECT gen_random_uuid(), $1, $2::varchar, u.id, 'member', 'active', now(), now() FROM users u WHERE NOT EXISTS (SELECT 1 FROM room_user_members m WHERE m.room_id=$2::varchar AND m.user_id=u.id)`, [at.space, room.id]);
    await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, room_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'Main','active',now(),now())`, [session, at.space, at.project, room.id]);
    return session;
  };
  const inShared = async (session: string, user = at.owner) => {
    const run = await turn({ user, session });
    await db.pool.query(`UPDATE runs SET visibility='selected_users' WHERE id=$1`, [run.id]);
    await db.pool.query(`INSERT INTO content_access_grants (id, space_id, resource_type, resource_id, grantee_user_id, granted_by_user_id, access_level, created_at, updated_at)
      SELECT gen_random_uuid(), $1, 'run', $2, m.user_id, $3, 'full', now(), now() FROM room_user_members m JOIN sessions s ON s.room_id=m.room_id WHERE s.id=$4`, [at.space, run.id, user, session]);
    return { ...run, visibility: "selected_users" } as typeof run;
  };
  const setup = async () => {
    await resetTables(db.pool, ["spaces", "users", "hosts", "machines"], { cascade: true });
    Object.assign(at, { space: randomUUID(), owner: randomUUID(), project: randomUUID() });
    await seedSpaceOwnerProject(db.pool, { ...at, spaceType: "team", projectName: "Aster" });
    // Earlier days count as the Project's own history too.
    config = providerTaskTestConfig(db.connectionUri, "/tmp/rainver-work-docs-harness-tests");
    app = buildModuleServer(config, [systemActionsModule, projectWorkDocsModule]);
    as(at.owner);
    const provider = await seedTestModelProvider(db.pool, { space: at.space, owner: at.owner, config });
    await ok("PATCH", "/settings", { expected_revision: (await state()).settings.revision, consolidation_provider_id: provider });
    await db.pool.query(`UPDATE project_work_doc_settings SET history_boundary_at=now() - interval '60 days' WHERE space_id=$1`, [at.space]);
  };
  const teardown = async () => { __setAuthIdentityForTests(null); __setProviderCommandStoreForTests(null); resetProviderReplies(); await app?.close(); };
  return { shared, inShared, at, one, as, state, command, ok, turn, say, entry, organise, contentOf, textOf, documents, member, mailbox, consent, taint, readMail, message, noteOf, section, blockWith, edit, setup, teardown, app: () => app, config: () => config };
}
