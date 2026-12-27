import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "../src/db/migrator.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename, { empty: true });
const token = () => randomBytes(9000).toString("base64url");
const link = (blockId: string, href: string) => ({
  type: "paragraph", attrs: { blockId }, content: [
    { type: "text", text: blockId, marks: [{ type: "link", attrs: { href } }] },
  ],
});

it("builds 0025 over long legacy href and noteId runs and indexes citations after long saves", async () => {
  const migrations = resolve(import.meta.dirname, "../migrations");
  const prefix = mkdtempSync(join(tmpdir(), "rainver-notes-prefix-"));
  try {
    for (const file of readdirSync(migrations)) {
      if (/^\d{4}_.*\.sql$/.test(file) && file < "0025") copyFileSync(join(migrations, file), join(prefix, file));
    }
    await migrate(db.pool, prefix);
  } finally {
    rmSync(prefix, { recursive: true });
  }
  const space = randomUUID(), owner = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project: randomUUID() });
  const repo = new PgKnowledgeRepository(db.pool);
  const identity = { userId: owner, spaceId: space };
  // Seed the published schema directly. The current repository reads status_before_trash added by 0025.
  const legacy = randomUUID();
  const old = { type: "doc", content: [link("old", "https://example.org/" + token()),
    { type: "notePointer", attrs: { noteId: token() } }] };
  await db.pool.query(`WITH seeded AS (
    INSERT INTO space_objects (id,space_id,object_type,title,owner_user_id,created_at,updated_at)
    VALUES ($1,$2,'note','Legacy',$3,now(),now()) RETURNING id,space_id
  ) INSERT INTO notes (object_id,space_id,content_json,content_format,content_schema_version,plain_text)
    SELECT id,space_id,$4,'prosemirror_json',1,'old' FROM seeded`, [legacy, space, owner, old]);
  expect((await migrate(db.pool, migrations)).applied[0]).toBe("0025");
  expect((await db.pool.query("SELECT content_json FROM notes WHERE object_id=$1", [legacy])).rows[0].content_json).toEqual(old);
  // 0042 takes the bodies that are there already.
  expect((await db.pool.query("SELECT object_id FROM notes WHERE rainver_note_has_references(content_json)")).rows).toEqual([{ object_id: legacy }]);

  const root = String((await repo.createNote(identity, { title: "Destination" })).id);
  const body = (encoded: boolean) => ({ type: "doc", content: [
    link("external", "https://example.org/" + token()),
    link("ordinary", "/knowledge/notes/" + root),
    ...(encoded ? [link("encoded", "/knowledge/notes/" + root.replaceAll("-", "%2D"))] : []),
  ] });
  const incoming = async () => (await repo.personalGraph(owner, { root, depth: 1, citations: "only" })).incoming;
  const initial = body(false);
  const saved = await repo.createNote(identity, { title: "Citing", content_json: initial });
  expect(saved.content_json).toMatchObject(initial);
  expect(await incoming()).toMatchObject([{ id: saved.id, path: expect.stringContaining("#note-block-ordinary") }]);
  const mixed = body(true);
  const updated = await repo.updateNote(identity, String(saved.id), { content_json: mixed });
  expect(updated.stored?.content_json).toMatchObject(mixed);
  expect(await incoming()).toMatchObject(["ordinary", "encoded"].map(id =>
    ({ id: saved.id, path: expect.stringContaining("#note-block-" + id) })));
  await repo.updateNote(identity, String(saved.id), { content_json: { type: "doc", content: [mixed.content[0], mixed.content[2]] } });
  expect(await incoming()).toMatchObject([{ id: saved.id, path: expect.stringContaining("#note-block-encoded") }]);
});
