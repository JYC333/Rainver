import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { NOTE_QUERY_RESULT_LIMIT } from "@rainver/protocol";
import { loadConfig } from "../src/config.js";
import { withTransaction } from "../src/db/tx.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { knowledgeModule } from "../src/modules/knowledge/index.js";
import { writeNote } from "../src/modules/knowledge/noteRevisionService.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);

afterEach(() => __setAuthIdentityForTests(null));

it("stores a definition only and evaluates bounded results with the current viewer's access", async () => {
  const space = randomUUID();
  const owner = randomUUID();
  const project = randomUUID();
  const reader = randomUUID();
  const host = randomUUID();
  const privateNote = randomUUID();
  const sharedNote = randomUUID();
  const bodyMatchNote = randomUUID();
  const projectNote = randomUUID();
  const archivedNote = randomUUID();
  const folder = randomUUID();
  const otherSpace = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceOwnerProject(db.pool, { space: otherSpace, owner: randomUUID(), project: randomUUID() });
  await seedSpaceMember(db.pool, { space, user: reader, role: "member" });
  const seedNote = async (id: string, visibility: string, status = "active") => {
    await db.pool.query(
      `INSERT INTO space_objects (id, space_id, object_type, title, summary, visibility, owner_user_id, created_at, updated_at)
       VALUES ($1,$2,'note',$3,'allowed excerpt',$4,$5,now(),now())`,
      [id, space, id === host ? "Query host" : "needle", visibility, owner],
    );
    await db.pool.query(
      `INSERT INTO notes (object_id, space_id, status, version, content_format, content_schema_version, content_json)
       VALUES ($1,$2,$3,1,'prosemirror_json',1,'{"type":"doc","content":[{"type":"paragraph"}]}')`,
      [id, space, status],
    );
  };
  await seedNote(host, "space_shared");
  await seedNote(privateNote, "private");
  await seedNote(sharedNote, "space_shared");
  await seedNote(projectNote, "space_shared");
  await seedNote(archivedNote, "space_shared", "archived");
  await db.pool.query(
    `INSERT INTO note_collections (id, space_id, name, system_role, sort_order, is_system, is_hidden, created_at, updated_at)
     VALUES ($1,$2,'Selected folder','normal',0,false,false,now(),now())`, [folder, space],
  );
  await db.pool.query(
    `INSERT INTO note_collection_items (note_id, space_id, collection_id, sort_order, created_at, id)
     VALUES ($1,$2,$3,0,now(),gen_random_uuid()::text)`, [sharedNote, space, folder],
  );
  await db.pool.query("UPDATE space_objects SET primary_project_id=$1 WHERE id=ANY($2::varchar[])", [project, [projectNote, privateNote]]);

  const definition = { project_id: null, collection_id: null, status: "active", q: "needle" };
  const attrs = { ...definition, view: "table", blockId: "query" };
  await withTransaction(db.pool, client => writeNote(client, {
    spaceId: space, noteId: host, userId: owner, source: "user_edit",
    content: { kind: "doc", doc: { type: "doc", content: [{
      type: "noteQuery", attrs: { ...attrs, items: [privateNote] },
      content: [{ type: "text", text: "stale result" }],
    }] } },
  }));
  const stored = await db.pool.query("SELECT content_json, plain_text FROM notes WHERE object_id=$1", [host]);
  expect(stored.rows[0]?.content_json?.content).toEqual([{ type: "noteQuery", attrs }]);
  expect(stored.rows[0]?.plain_text).toBe("");

  const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [knowledgeModule]);
  const query = (overrides: Record<string, unknown> = {}) => app.inject({
    method: "POST", url: "/api/v1/knowledge/notes/query",
    payload: { ...definition, host_note_id: host, ...overrides },
  });
  const read = async (overrides?: Record<string, unknown>) => {
    const response = await query(overrides);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toContain("private");
    expect(response.headers["cache-control"]).toContain("no-store");
    return response.json();
  };

  try {
    __setAuthIdentityForTests({ spaceId: space, userId: owner });
    expect((await read()).items.map((row: { id: string }) => row.id)).toEqual(expect.arrayContaining([sharedNote, privateNote]));
    expect((await read({ project_id: project })).items.map((row: { id: string }) => row.id))
      .toEqual(expect.arrayContaining([projectNote, privateNote]));
    expect((await read({ host_note_id: undefined, project_id: project })).items.map((row: { id: string }) => row.id))
      .toEqual([projectNote]);
    expect((await query({ host_note_id: undefined })).statusCode).toBe(422);
    expect(await read({ collection_id: folder, project_id: project })).toEqual({ items: [], has_more: false });
    __setAuthIdentityForTests({ spaceId: space, userId: reader });
    expect(await read()).toEqual({ items: [{ id: sharedNote, title: "needle", excerpt: "allowed excerpt", status: "active" }], has_more: false });
    await seedNote(bodyMatchNote, "space_shared");
    await db.pool.query("UPDATE space_objects SET title='Different title' WHERE id=$1", [bodyMatchNote]);
    await db.pool.query("UPDATE notes SET plain_text='needle in the body' WHERE object_id=$1", [bodyMatchNote]);
    expect((await read()).items.map((row: { id: string }) => row.id)).toEqual(
      expect.arrayContaining([sharedNote, bodyMatchNote]),
    );
    const inaccessibleSource = randomUUID();
    for (const note of [sharedNote, bodyMatchNote]) {
      await db.pool.query(
        `INSERT INTO provenance_links (id,space_id,target_type,target_id,source_type,source_id,evidence_json,created_at)
         VALUES ($1,$2,'note',$3,'source_item',$4,$5::jsonb,now())`,
        [randomUUID(), space, note, randomUUID(), JSON.stringify({ source_connection_ids: [inaccessibleSource] })],
      );
    }
    expect(await read()).toEqual({
      items: [{ id: sharedNote, title: "needle", excerpt: null, status: "active" }], has_more: false,
    });
    expect(await read({ q: "in the body" })).toEqual({ items: [], has_more: false });
    expect((await read({ status: "archived" })).items[0]?.id).toBe(archivedNote);
    expect((await read({ collection_id: folder })).items[0]?.id).toBe(sharedNote);
    expect(await read({ project_id: project })).toEqual({ items: [], has_more: false });
    await db.pool.query(
      `INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'member','active',now(),now())`,
      [randomUUID(), space, project, reader],
    );
    expect((await read({ project_id: project })).items[0]?.id).toBe(projectNote);
    const review = { host_note_id: undefined, project_id: project };
    expect((await read(review)).items[0]?.id).toBe(projectNote);
    await db.pool.query(
      `INSERT INTO provenance_links (id,space_id,target_type,target_id,source_type,source_id,evidence_json,created_at)
       VALUES ($1,$2,'note',$3,'source_item',$4,$5::jsonb,now())`,
      [randomUUID(), space, projectNote, randomUUID(), JSON.stringify({ source_connection_ids: [inaccessibleSource] })],
    );
    expect((await read(review)).items[0]).toMatchObject({ id: projectNote, excerpt: null });
    await db.pool.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [project, reader]);
    expect(await read({ project_id: project })).toEqual({ items: [], has_more: false });
    expect(await read(review)).toEqual({ items: [], has_more: false });
    expect(await read({ q: "%" })).toEqual({ items: [], has_more: false });
    expect((await query({ q: "x".repeat(201) })).statusCode).toBe(422);
    expect((await query({ limit: 1000 })).statusCode).toBe(422);
    expect((await query({ status: "deleted" })).statusCode).toBe(422);
    await db.pool.query("UPDATE space_objects SET visibility='private' WHERE id=$1", [sharedNote]);
    expect(await read()).toEqual({ items: [], has_more: false });
    for (let i = 0; i <= NOTE_QUERY_RESULT_LIMIT; i++) await seedNote(randomUUID(), "space_shared");
    const bounded = await read();
    expect(bounded.items).toHaveLength(NOTE_QUERY_RESULT_LIMIT);
    expect(bounded.has_more).toBe(true);
    __setAuthIdentityForTests({ spaceId: otherSpace, userId: reader });
    expect((await query()).statusCode).toBe(404);
    __setAuthIdentityForTests({ spaceId: space, userId: reader });
    await db.pool.query("UPDATE space_objects SET visibility='private' WHERE id=$1", [host]);
    expect((await query()).statusCode).toBe(404);
  } finally {
    __setAuthIdentityForTests(null);
    await app.close();
  }
});
