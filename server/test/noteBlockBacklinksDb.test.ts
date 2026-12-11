import { GraphProjectionSchema } from "@rainver/protocol";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { knowledgeModule } from "../src/modules/knowledge/index.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { seedArxivSourceChain } from "./support/researchSeeds.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);

afterEach(() => __setAuthIdentityForTests(null));

it("returns one backlink per current referenced block and withholds private excerpts", async (test) => {
  if (!db.available) test.skip();
  const space = randomUUID();
  const owner = randomUUID();
  const reader = randomUUID();
  const target = randomUUID();
  const publicNote = randomUUID();
  const privateNote = randomUUID();
  const lineageNote = randomUUID();
  const href = `/spaces/${space}/knowledge/notes/${target}`;
  await seedSpaceOwnerProject(db.pool, { space, owner, project: randomUUID(), spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: reader, role: "member" });

  const reference = (blockId: string, text: string) => ({
    type: "paragraph",
    attrs: { blockId },
    content: [{ type: "text", text, marks: [{ type: "link", attrs: { href } }] }],
  });
  const first = reference("first", "Read this");
  const origin = "https://rainver.example";
  const second = reference("second", "Next step");
  second.content[0]!.marks[0]!.attrs.href = `${origin}/spaces/${space}/projects/project/notes/${target}#note-block-id`;
  const foreign = reference("foreign", "External link");
  foreign.content[0]!.marks[0]!.attrs.href = `https://other.example${href}`;
  const doc = (content: unknown[]) => JSON.stringify({ type: "doc", content });
  for (const [id, visibility, blocks] of [
    [target, "space_shared", []],
    [publicNote, "space_shared", [first, second, foreign]],
    [privateNote, "private", [reference("private", "Private content")]],
    [lineageNote, "space_shared", Array.from({ length: 101 }, (_, i) => reference(`denied-${i}`, "Restricted Source text"))],
  ] as const) {
    await db.pool.query(
      `INSERT INTO space_objects (id, space_id, object_type, title, visibility, owner_user_id, created_at, updated_at)
       VALUES ($1, $2, 'note', 'Notes', $3, $4, now(), now())`,
      [id, space, visibility, owner],
    );
    await db.pool.query(
      `INSERT INTO notes (object_id, space_id, status, version, content_format, content_schema_version, content_json)
       VALUES ($1, $2, 'active', 1, 'prosemirror_json', 1, $3::jsonb)`,
      [id, space, doc([...blocks])],
    );
  }

  const outgoing = [publicNote, privateNote, lineageNote].map((id, index) => {
    const block = reference(`out-${index}`, "Reference");
    block.content[0]!.marks[0]!.attrs.href = `/spaces/${space}/knowledge/notes/${id}#note-block-first`;
    return block;
  });
  await db.pool.query("UPDATE notes SET content_json=$2::jsonb WHERE object_id=$1", [target, doc(outgoing)]);
  await db.pool.query(
    `INSERT INTO provenance_links(id,space_id,target_type,target_id,source_type,source_id,evidence_json,created_at)
     VALUES($1,$2,'note',$3,'source_item',$4,$5::jsonb,now())`,
    [randomUUID(), space, lineageNote, randomUUID(), JSON.stringify({ source_connection_ids: [randomUUID()] })],
  );
  for (const [from, to] of [
    [target, publicNote],
    [publicNote, target],
    [target, privateNote],
    [lineageNote, target],
  ]) {
    await db.pool.query(
      `INSERT INTO note_links(id,space_id,from_object_id,from_object_type,to_object_id,to_object_type,link_type,created_at,updated_at)
       VALUES($1,$2,$3,'note',$4,'note','related_to',now(),now())`,
      [randomUUID(), space, from, to],
    );
  }
  await db.pool.query("UPDATE space_objects SET updated_at = now() + interval '1 second' WHERE id = $1", [lineageNote]);

  const repo = new PgKnowledgeRepository(db.pool);
  const identity = { spaceId: space, userId: reader };
  const expected = [
    { note_id: publicNote, title: "Notes", block_id: "first", excerpt: "Read this" },
    { note_id: publicNote, title: "Notes", block_id: "second", excerpt: "Next step" },
  ];
  const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri, PUBLIC_BASE_URL: origin }), [knowledgeModule]);
  __setAuthIdentityForTests(identity);
  const query = pg.Client.prototype.query;
  const scans: { isolation: string; read_only: string }[] = [];
  try {
    using _trace = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      if (typeof args[0] !== "string" || !args[0].includes("jsonb_path_query(block.value")) {
        return Reflect.apply(query, this, args);
      }
      return this.query<{ isolation: string; read_only: string }>(
        "SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only",
      ).then(({ rows }) => {
        scans.push(rows[0]!);
        return Reflect.apply(query, this, args);
      });
    } as typeof query);
    const response = await app.inject({ method: "GET", url: `/api/v1/knowledge/notes/${target}/block-backlinks` });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual(expected);
    expect(scans).toEqual([{ isolation: "repeatable read", read_only: "on" }]);
    const graph = await app.inject({ method: "GET", url: `/api/v1/knowledge/notes/${target}/relation-graph` });
    expect(graph.statusCode, graph.body).toBe(200);
    expect(graph.headers["cache-control"]).toMatch(/no-store/);
    const projection = GraphProjectionSchema.parse(graph.json());
    expect(projection.view).toMatchObject({ mode: "local", rootId: target, depth: 1 });
    expect(projection.edges.map(edge => [edge.kind, edge.target === target])).toEqual([
      ["references", true], ["references", false], ["references", true],
      ["related_to", false], ["related_to", true],
    ]);
    expect(projection.nodes.slice(1).map(node => node.metadata?.path)).toEqual([
      `/knowledge/notes/${publicNote}#note-block-first`,
      `/knowledge/notes/${publicNote}#note-block-second`,
      `/knowledge/notes/${publicNote}#note-block-first`,
      `/knowledge/notes/${publicNote}`,
    ]);
    expect(graph.body).not.toContain(privateNote);
    expect(graph.body).not.toContain(lineageNote);
    expect(scans).toEqual(Array.from({ length: 2 }, () => ({ isolation: "repeatable read", read_only: "on" })));

  } finally {
    __setAuthIdentityForTests(null);
    await app.close();
  }
  await db.pool.query("UPDATE notes SET content_json = $2::jsonb WHERE object_id = $1", [publicNote, doc([second, first])]);
  expect(await repo.noteBlockBacklinks(identity, target, origin)).toEqual([...expected].reverse());
  await db.pool.query("UPDATE space_objects SET visibility = 'private' WHERE id = $1", [publicNote]);
  expect(await repo.noteBlockBacklinks(identity, target, origin)).toEqual([]);
  expect((await repo.noteRelationGraph(identity, target, origin)).edges).toEqual([]);
});

it("matches a Wiki citation only in the target Space and under current object and Note access", async () => {
  const space = randomUUID(), owner = randomUUID(), viewer = randomUUID(), target = randomUUID();
  const origin = "https://rainver.example";
  await seedSpaceOwnerProject(db.pool, { space, owner, project: randomUUID(), spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: viewer, role: "member" });
  await db.pool.query(
    `INSERT INTO space_objects (id, space_id, object_type, title, visibility, owner_user_id, created_at, updated_at)
     VALUES ($1, $2, 'knowledge_item', 'Wiki target', 'space_shared', $3, now(), now())`, [target, space, owner],
  );
  const citation = (spaceId: string, text: string) => ({
    type: "paragraph", content: [{
      type: "text", text, marks: [{ type: "link", attrs: { href: `${origin}/spaces/${spaceId}/knowledge/wiki/${target}` } }],
    }],
  });
  const repo = new PgKnowledgeRepository(db.pool);
  const created = await repo.createNote({ spaceId: space, userId: owner }, {
    title: "Wiki citations", content_format: "prosemirror_json",
    content_json: { type: "doc", content: [citation(randomUUID(), "Foreign Space"), citation(space, "Local citation")] },
  });
  const identity = { spaceId: space, userId: viewer };
  expect(await repo.objectBlockBacklinks(identity, target, origin)).toEqual([
    { note_id: created.id, title: "Wiki citations", block_id: expect.any(String), excerpt: "Local citation" },
  ]);
  await db.pool.query("UPDATE space_objects SET visibility='private' WHERE id=$1", [target]);
  await expect(repo.objectBlockBacklinks(identity, target, origin)).rejects.toMatchObject({ statusCode: 404 });
});

it("shares the canonical Inquiry and Room citation forms and rechecks Project membership", async (test) => {
  if (!db.available) return test.skip();
  const space = randomUUID(), owner = randomUUID(), viewer = randomUUID(), project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: viewer, role: "member" });
  const membership = randomUUID();
  await db.pool.query(
    `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [membership, space, project, viewer],
  );
  const room = (await db.pool.query("SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline", [space, project])).rows[0]!.id as string;
  const conversation = await new PgSessionRepository(db.pool).createRoomConversation({ space_id: space, project_id: project, room_id: room });
  const thread = randomUUID();
  await db.pool.query(
    `INSERT INTO space_objects (id,space_id,object_type,title,visibility,access_level,owner_user_id,primary_project_id,created_at,updated_at)
     VALUES ($1,$2,'inquiry_thread','Thread','space_shared','full',$3,$4,now(),now())`, [thread, space, owner, project],
  );
  await db.pool.query(
    `INSERT INTO inquiry_threads (object_id,space_id,project_id,kind,statement,lifecycle_status)
     VALUES ($1,$2,$3,'question','Thread','active')`, [thread, space, project],
  );
  const projectPath = `/spaces/${space}/projects/${project}`;
  const roomHref = `${projectPath}/rooms?room=${room}&conversation=${conversation.id}`;
  const threadHref = `${projectPath}/inquiry?thread=${thread}`;
  const encodedFirst = (id: string) => "%" + id.charCodeAt(0).toString(16) + id.slice(1);
  const repo = new PgKnowledgeRepository(db.pool);
  const note = await repo.createNote({ spaceId: space, userId: owner }, {
    title: "Project citations", content_format: "prosemirror_json",
    content_json: { type: "doc", content: [
      [roomHref + "&tab=history#tail", "Room canonical"],
      [`${projectPath}/rooms?conversation=${conversation.id}&room=${room}`, "Room reordered"],
      [`${projectPath}/rooms?room=${encodedFirst(room)}&conversation=${conversation.id}`, "Room encoded"],
      [threadHref + "&tab=map#tail", "Inquiry canonical"],
      [`${projectPath}/inquiry?tab=map&thread=${thread}`, "Inquiry reordered"],
      [`${projectPath}/inquiry?thread=${encodedFirst(thread)}`, "Inquiry encoded"],
    ].map(([href, text]) => ({ type: "paragraph", content: [
      { type: "text", text, marks: [{ type: "link", attrs: { href } }] },
    ] })) },
  });
  const identity = { spaceId: space, userId: viewer };
  expect(await repo.conversationBlockBacklinks(identity, conversation.id)).toEqual([
    { note_id: note.id, title: "Project citations", block_id: expect.any(String), excerpt: "Room canonical" },
  ]);
  expect(await repo.objectBlockBacklinks(identity, thread)).toEqual([
    { note_id: note.id, title: "Project citations", block_id: expect.any(String), excerpt: "Inquiry canonical" },
  ]);
  const graph = await repo.noteRelationGraph(identity, String(note.id));
  expect(graph.edges).toHaveLength(2);
  expect(graph.nodes[1]).toMatchObject({
    kind: "conversation",
    metadata: { path: `/projects/${project}/rooms?room=${room}&conversation=${conversation.id}` },
  });
  expect(graph.nodes[2]).toMatchObject({
    kind: "inquiry_thread", metadata: { path: `/projects/${project}/inquiry?thread=${thread}` },
  });
  // Strip the two canonical marks to prove the graph independently rejects
  // noncanonical forms, even though accepted forms collapse to the same node.
  await db.pool.query(`UPDATE notes SET content_json=content_json #- '{content,3}' #- '{content,0}' WHERE object_id=$1`, [note.id]);
  expect((await repo.noteRelationGraph(identity, String(note.id))).edges).toEqual([]);
  const canonicalBody = `{"type":"doc","content":[{"type":"paragraph","attrs":{"blockId":"room"},"content":[{"type":"text","text":"Citation","marks":[{"type":"link","attrs":{"href":"${roomHref}"}}]}]}]}`;
  await db.pool.query("UPDATE notes SET content_json=$2::jsonb WHERE object_id=$1", [note.id, canonicalBody]);
  expect((await repo.noteRelationGraph(identity, String(note.id))).edges).toHaveLength(1);
  await db.pool.query("DELETE FROM project_members WHERE id=$1", [membership]);
  expect((await repo.noteRelationGraph(identity, String(note.id))).edges).toEqual([]);
  await expect(repo.conversationBlockBacklinks(identity, conversation.id)).rejects.toMatchObject({ statusCode: 404 });
});

it("batches long mixed Notes before the visible cap and rechecks endpoint authority", async (test) => {
  if (!db.available) return test.skip();
  const space = randomUUID(), owner = randomUUID(), viewer = randomUUID(), project = randomUUID();
  const root = randomUUID(), wiki = randomUUID(), item = randomUUID(), task = randomUUID(), artifact = randomUUID();
  const hidden: string[] = Array.from({ length: 140 }, () => randomUUID());
  const visible = Array.from({ length: 70 }, () => randomUUID());
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: viewer, role: "member" });
  await db.pool.query(
    `INSERT INTO space_objects (id, space_id, object_type, title, visibility, access_level, owner_user_id, created_at, updated_at)
     SELECT id, $1, kind, id, visibility, 'full', $2, now(), now()
       FROM unnest($3::varchar[], $4::varchar[], $5::varchar[]) AS seed(id, kind, visibility)`,
    [space, owner, [wiki, root, ...hidden, ...visible],
      ["knowledge_item", ...[root, ...hidden, ...visible].map(() => "note")],
      ["space_shared", "space_shared", ...hidden.map(() => "private"), ...visible.map(() => "space_shared")]],
  );
  await db.pool.query(
    `INSERT INTO notes (object_id, space_id, status, version, content_format, content_schema_version, content_json)
     SELECT id, $1, 'active', 1, 'prosemirror_json', 1, '{"type":"doc","content":[]}'::jsonb
       FROM unnest($2::varchar[]) AS seed(id)`, [space, [root, ...hidden, ...visible]],
  );
  await db.pool.query(
    `INSERT INTO tasks (id, space_id, title, status, visibility, access_level, created_by_user_id, owner_user_id, created_at, updated_at)
     VALUES ($1,$2,'Task','ready','space_shared','full',$3,$3,now(),now())`, [task, space, owner],
  );
  await db.pool.query(
    `INSERT INTO artifacts (id, space_id, owner_user_id, artifact_type, title, export_formats_json, visibility, access_level, created_at, updated_at)
     VALUES ($1,$2,$3,'markdown','Artifact','[]','space_shared','full',now(),now())`, [artifact, space, owner],
  );
  await db.pool.query(
    `INSERT INTO source_items (id, space_id, owner_user_id, visibility, access_level, item_type, title,
      first_seen_at, last_seen_at, content_state, retention_policy, created_at, updated_at)
     VALUES ($1,$2,$3,'space_shared','full','external_url','Reader item',now(),now(),'metadata_only','full_text',now(),now())`, [item, space, owner],
  );
  const connection = randomUUID();
  await seedArxivSourceChain(db.pool, { space, owner, connection, connector: randomUUID(), channel: randomUUID(), now: new Date().toISOString() });
  await db.pool.query("UPDATE source_connections SET consent_json=$2::jsonb WHERE id=$1",
    [connection, JSON.stringify({ allowed_reader_user_ids: [viewer], allow_space_admins: false })]);
  await db.pool.query("UPDATE source_items SET connection_id=$2 WHERE id=$1", [item, connection]);
  const prefix = `/spaces/${space}`;
  const rootPath = `/knowledge/notes/${root}`;
  const doc = (paths: string[]) => JSON.stringify({ type: "doc", content: paths.map((path, i) => ({
    type: "paragraph", attrs: { blockId: `block-${i}` },
    content: [{ type: "text", text: "Citation", marks: [{ type: "link", attrs: { href: path } }] }],
  })) });
  const endpoints = [`/knowledge/wiki/${wiki}`, `/tasks/${task}`, `/artifacts/${artifact}`, `/library/items/${item}`];
  const notePaths = (ids: string[]) => ids.map(id => `/knowledge/notes/${id}`);
  const save = (id: string, paths: string[]) => db.pool.query("UPDATE notes SET content_json=$2::jsonb WHERE object_id=$1", [id, doc(paths)]);
  const local = (paths: string[]) => paths.map(path => prefix + path);
  await save(visible[0]!, local([rootPath]));
  const origin = "https://rainver.example";
  const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri, PUBLIC_BASE_URL: origin }), [knowledgeModule]);
  __setAuthIdentityForTests({ spaceId: space, userId: viewer });
  try {
    const read = async () => {
      const query = pg.Client.prototype.query;
      using trace = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
        return Reflect.apply(query, this, args);
      } as typeof query);
      const response = await app.inject({ method: "GET", url: `/api/v1/knowledge/notes/${root}/relation-graph` });
      expect(response.statusCode, response.body).toBe(200);
      return { graph: GraphProjectionSchema.parse(response.json()), queries: trace.mock.calls.length };
    };
    await save(root, [
      ...local([...endpoints, ...notePaths(visible.slice(0, 1))]),
      `https://foreign.example${prefix}/knowledge/notes/${visible[0]}#note-block-foreign`,
      `/spaces/${randomUUID()}/knowledge/notes/${visible[0]}#note-block-foreign`,
    ]);
    // One stored link too, so both reads pay the constant Source-lineage check of link ends (`lineageReadableLinks`).
    await db.pool.query(
      `INSERT INTO note_links (id,space_id,from_object_id,from_object_type,to_object_id,to_object_type,link_type,created_at,updated_at)
       VALUES (md5($2 || $3),$1,$2,'note',$3,'note','related_to',now(),now())`, [space, root, visible[0]],
    );
    const short = await read();
    expect(short.graph.nodes.slice(1).map(node => node.kind)).toEqual(["note", "knowledge_item", "task", "artifact", "source_item", "note"]);

    await save(root, [
      ...local([...notePaths(hidden), ...endpoints, ...notePaths(visible), ...endpoints]),
    ]);
    await db.pool.query(
      `INSERT INTO note_links (id,space_id,from_object_id,from_object_type,to_object_id,to_object_type,link_type,created_at,updated_at)
       SELECT md5($2 || id),$1,$2,'note',id,'note','related_to',now(),now()
         FROM unnest($3::varchar[]) AS seed(id) ON CONFLICT (id) DO NOTHING`, [space, root, [...hidden, ...visible]],
    );
    const long = await read();
    expect(long.queries).toBe(short.queries);
    expect(long.graph.edges).toHaveLength(60);
    expect(long.graph.view.truncated).toBe(true);
    expect(long.graph.edges.slice(0, 2).map(edge => edge.target === root)).toEqual([true, false]);
    expect(long.graph.nodes.some(node => node.id === wiki)).toBe(true);
    expect(long.graph.nodes.some(node => hidden.includes(node.id))).toBe(false);

    await db.pool.query("UPDATE space_objects SET access_level='summary' WHERE id=ANY($1::varchar[])", [[wiki, ...visible.slice(0, 69)]]);
    await db.pool.query("UPDATE tasks SET visibility='private' WHERE id=$1", [task]);
    await db.pool.query("UPDATE artifacts SET visibility='private' WHERE id=$1", [artifact]);
    await db.pool.query("UPDATE source_connections SET status='archived' WHERE id=$1", [connection]);
    const revoked = await read();
    expect(revoked.queries).toBeLessThanOrEqual(short.queries);
    expect(revoked.graph.nodes.map(node => node.id)).toEqual([root, visible.at(-1)]);
    expect(revoked.graph.edges.map(edge => edge.kind)).toEqual(["references", "related_to"]);
    expect(revoked.graph.view.truncated).toBe(false);
  } finally {
    __setAuthIdentityForTests(null);
    await app.close();
  }
});
