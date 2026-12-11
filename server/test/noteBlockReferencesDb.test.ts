import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { withTransaction } from "../src/db/tx.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { knowledgeModule } from "../src/modules/knowledge/index.js";
import { insertInitialNoteRevision, writeNote } from "../src/modules/knowledge/noteRevisionService.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);

afterEach(() => __setAuthIdentityForTests(null));
const doc = (...content: Record<string, unknown>[]) => ({ type: "doc", content });
const paragraph = (blockId: string, text: string) => ({
  type: "paragraph", attrs: { blockId }, content: [{ type: "text", text }],
});

it("reads live and pinned blocks under current authority and stores pointer-only nodes", async () => {
  const space = randomUUID();
  const otherSpace = randomUUID();
  const owner = randomUUID();
  const reader = randomUUID();
  const note = randomUUID();
  const original = paragraph("stable", "version one");
  await seedSpaceOwnerProject(db.pool, { space, owner, project: randomUUID(), spaceType: "team" });
  await seedSpaceOwnerProject(db.pool, { space: otherSpace, owner: randomUUID(), project: randomUUID() });
  await seedSpaceMember(db.pool, { space, user: reader, role: "member" });
  await db.pool.query(
    `INSERT INTO space_objects (id, space_id, object_type, title, visibility, owner_user_id, created_at, updated_at)
     VALUES ($1,$2,'note','Restricted title','space_shared',$3,now(),now())`, [note, space, owner],
  );
  await db.pool.query(
    `INSERT INTO notes (object_id, space_id, status, version, content_format, content_schema_version, content_json)
     VALUES ($1,$2,'active',1,'prosemirror_json',1,$3)`, [note, space, JSON.stringify(doc(original))],
  );
  await insertInitialNoteRevision(db.pool, { spaceId: space, noteId: note, doc: doc(original), at: new Date().toISOString() });

  const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [knowledgeModule]);
  __setAuthIdentityForTests({ spaceId: space, userId: reader });
  const read = (block: string, version?: number, validator?: string, extra = "") => app.inject({
    method: "GET",
    url: `/api/v1/knowledge/notes/${note}/block-reference?block_id=${block}${version === undefined ? "" : `&version=${version}`}${extra}`,
    headers: validator ? { "if-none-match": validator } : {},
  });
  const auditCount = async () => (await db.pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM content_access_logs
      WHERE space_id=$1 AND resource_id=$2 AND viewer_user_id=$3 AND access_type='detail_read'`,
    [space, note, reader],
  )).rows[0]?.count;
  const unavailable = async (block = "stable", version?: number, validator?: string) => {
    const response = await read(block, version, validator);
    expect(response.statusCode, response.body).toBe(404);
    expect(response.body).not.toContain("Restricted title");
    expect(response.body).not.toContain("version one");
  };
  const save = (content: Record<string, unknown>) => withTransaction(db.pool, client => writeNote(client, {
    spaceId: space, noteId: note, source: "user_edit", userId: owner, content: { kind: "doc", doc: content },
  }));

  try {
    const first = await read("stable");
    expect(first.statusCode, first.body).toBe(200);
    expect(first.headers["cache-control"]).toContain("no-store");
    expect(first.headers["cache-control"]).toContain("private");
    expect(first.json()).toEqual({ version: 1, content_json: doc(original) });
    const etag = String(first.headers.etag);
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    expect(await auditCount()).toBe(1);
    for (let i = 0; i < 3; i++) {
      const unchanged = await read("stable", undefined, etag);
      expect(unchanged.statusCode).toBe(304);
      expect(unchanged.body).toBe("");
    }
    expect(await auditCount()).toBe(1);
    const bypass = await read("stable", undefined, '"nonmatching"', "&skip_audit=true");
    expect(bypass.statusCode).toBe(200);
    expect(await auditCount()).toBe(2);
    expect((await read("stable", 0)).statusCode).toBe(400);
    expect(await auditCount()).toBe(2);
    const updated = paragraph("stable", "version two");
    const pointer = { noteId: note, sourceBlockId: "stable", version: 1 };
    const embed = { type: "noteBlockReference", attrs: { blockId: "embed", ...pointer } };
    await save(doc(updated, {
      ...embed, attrs: { ...embed.attrs, title: "forged payload" }, content: [original],
    }));
    const written = await db.pool.query("SELECT content_json FROM note_revisions WHERE note_id=$1 AND version=2", [note]);
    expect(written.rows[0]?.content_json).toEqual(doc(updated, embed));
    expect((await read("stable", undefined, etag)).json()).toEqual({ version: 2, content_json: doc(updated) });
    const fixed = await read("stable", 1);
    expect(fixed.json()).toEqual({ version: 1, content_json: doc(original) });
    const pinnedEtag = String(fixed.headers.etag);
    expect(await auditCount()).toBe(4);
    expect((await read("stable", 1, pinnedEtag)).statusCode).toBe(304);
    expect(await auditCount()).toBe(4);
    await unavailable("embed");
    await unavailable("stable", 100);
    __setAuthIdentityForTests({ spaceId: otherSpace, userId: reader });
    await unavailable("stable", 1, pinnedEtag);
    __setAuthIdentityForTests({ spaceId: space, userId: reader });

    await save(doc(paragraph("another", "replacement"), { type: "paragraph", content: [{ type: "text", text: "unaddressed" }] }));
    await unavailable();
    expect((await read("stable", 1)).statusCode).toBe(200);

    await db.pool.query("UPDATE space_objects SET access_level='summary' WHERE id=$1", [note]);
    await unavailable("stable", 1, pinnedEtag);
    await db.pool.query("UPDATE space_objects SET access_level='full', visibility='private' WHERE id=$1", [note]);
    await unavailable("stable", 1, pinnedEtag);
    await db.pool.query("UPDATE space_objects SET visibility='space_shared', deleted_at=now() WHERE id=$1", [note]);
    await unavailable("stable", 1, pinnedEtag);
    await db.pool.query("UPDATE space_objects SET deleted_at=NULL WHERE id=$1", [note]);
    expect((await read("stable", 1)).statusCode).toBe(200);

    await db.pool.query(
      `INSERT INTO provenance_links(id,space_id,target_type,target_id,source_type,source_id,evidence_json,created_at)
       VALUES($1,$2,'note',$3,'source_item',$4,$5::jsonb,now())`,
      [randomUUID(), space, note, randomUUID(), JSON.stringify({ source_connection_ids: [randomUUID()] })],
    );
    await unavailable("stable", 1, pinnedEtag);
    await unavailable("another");
    expect(await auditCount()).toBe(6);
  } finally {
    __setAuthIdentityForTests(null);
    await app.close();
  }
});
