import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PERSONAL_ACCOUNT_READ_ACTION, type FileReceipt, type FileTarget } from "@rainver/protocol";
import { __resetContentPolicyGuardsForTests } from "../src/modules/access/contentPolicyGuards.js";
import { directContentRootGrants } from "../src/modules/agents/directContentRoots.js";
import { entryDelivery } from "../src/modules/agents/personalAccountDelivery.js";
import { legacyProjectedReadsDelivered } from "../src/modules/agents/personalModelSources.js";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { artifactsModule } from "../src/modules/artifacts/index.js";
import { __setArtifactIdentityForTests } from "../src/modules/artifacts/routes.js";
import { __resetVersionDependentsForTests } from "../src/modules/files/purge.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { searchLibrary } from "../src/modules/informationCenter/library/search.js";
import { ReaderDocumentNotes } from "../src/modules/reader/documentNotes.js";
import { readerModule } from "../src/modules/reader/routeModule.js";
import { readerAnnotationThreadsPersonRead } from "../src/modules/reader/personReads.js";
import { readerPositionWithheld } from "../src/modules/reader/modelReadPolicy.js";
import { readingProgress, ReaderPositionStore } from "../src/modules/reader/positions.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { readAccount } from "../src/modules/systemActions/moduleReads.js";
import { seedRun, seedSpaceMember } from "./support/domainSeeds.js";
import { createFileWorld, makeOwnerAdmin, pdf, type FileWorld } from "./support/fileWorld.js";
import { annotating, joinProject, textAnchor } from "./support/pdfAnnotations.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** How far a person is in a PDF, the one note of a document, and what of it a model gets. */
const database = useTestDatabase(import.meta.filename, { max: 10 });
let world: FileWorld;
const { call, mark } = annotating(() => world);

const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const shared = (): FileTarget => ({ kind: "reading", project_id: world.project, visibility: "space_shared" });
const again = (file: FileReceipt, name: string) => world.add(pdf(name), { name, target: shared(), resolution: { kind: "new_version", use: file.use } });
const start = Date.now() - 60_000;
const at = (second: number) => new Date(start + second * 1_000).toISOString();
const place = (page_index: number, progress: number) => ({ page_index, x: 0, y: 700.5, progress });
const read = async (version: string) => (await call("GET", `/file-versions/${version}/position`)).body;
const report = (version: string, second: number, current: object, more: object = {}, key?: string) =>
  call("PUT", `/file-versions/${version}/position`, { current, client_at: at(second), ...more }, key);

beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterAll(() => { fileUseSites.__resetForTests(); __resetContentPolicyGuardsForTests(); __resetVersionDependentsForTests(); });
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database, { modules: [artifactsModule, readerModule] });
  await makeOwnerAdmin(world);
  __setArtifactIdentityForTests({ spaceId: world.space, userId: world.owner });
});
afterEach(async () => {
  __setArtifactIdentityForTests(null);
  if (database.available) await world.close();
});

describe("the place in a PDF", () => {
  it("follows the latest report, and grows only after a stay", async () => {
    const { version_id: version } = await world.add(pdf("place"), { target: shared() });
    expect(await read(version)).toEqual({ position: null, earlier: null });
    const key = randomUUID(), first = await report(version, 10, place(4, 0.4), { dwelled: true }, key);
    expect(first).toMatchObject({ status: 200, body: { data: { kind: "position", id: version, document_type: "file_version", document_id: version, accepted: true } } });
    expect(await read(version)).toEqual({ position: { current: place(4, 0.4), furthest: place(4, 0.4), updated_at: expect.any(String), revision: 1 }, earlier: null });
    // Jumped ahead without staying, then a late report from before it.
    expect((await report(version, 20, place(8, 0.8))).body.data.accepted).toBe(true);
    expect((await report(version, 15, place(5, 0.5), { dwelled: true })).body.data.accepted).toBe(false);
    expect((await read(version)).position).toMatchObject({ current: place(8, 0.8), furthest: place(5, 0.5), revision: 3 });
    expect((await report(version, 12, place(1, 0.1))).body.data.accepted).toBe(false);
    expect((await read(version)).position.revision).toBe(3);
    await report(version, 30, place(0, 0), { reset_furthest: true });
    expect((await read(version)).position).toMatchObject({ current: place(0, 0), furthest: place(0, 0) });
    expect((await report(version, 10, place(4, 0.4), { dwelled: true }, key)).body.data).toEqual(first.body.data);
    expect((await report(version, 3_600, place(1, 0.1))).status).toBe(422);
    for (const [name, current] of [["page", place(-1, 0)], ["progress", place(0, 1.1)], ["point", { ...place(0, 0), x: 2_000_000 }]] as const) {
      expect((await report(version, 40, current)).status, name).toBe(422);
    }
    expect(await rows("SELECT content_hash, structure_hash FROM reader_positions")).toEqual([{ content_hash: null, structure_hash: null }]);
    expect(await rows("SELECT id FROM jobs WHERE job_type LIKE 'reader%'")).toEqual([]);
    // Everybody has their own, and a receipt is repeated only to who can still read the version.
    await joinProject(world, world.member);
    world.as(world.member);
    expect(await read(version)).toEqual({ position: null, earlier: null });
    const theirs = randomUUID();
    expect((await report(version, 1, place(2, 0.2), {}, theirs)).status).toBe(200);
    await rows("UPDATE source_items SET visibility = 'private'");
    expect((await report(version, 1, place(2, 0.2), {}, theirs)).status).toBe(404);
  });

  it("offers the page of the newest earlier version that has one", async () => {
    const first = await world.add(pdf("v1"), { target: shared() });
    await report(first.version_id, 1, place(3, 0.3));
    const second = await again(first, "v2");
    await report(second.version_id, 2, place(6, 0.6));
    const third = await again(first, "v3"), fourth = await again(first, "v4");
    expect(await read(fourth.version_id)).toEqual({ position: null, earlier: { version_id: second.version_id, page_index: 6 } });
    await rows("DELETE FROM reader_positions WHERE document_id = $1", [second.version_id]);
    expect((await read(third.version_id)).earlier).toEqual({ version_id: first.version_id, page_index: 3 });
    await report(fourth.version_id, 5, place(1, 0.1));
    expect((await read(third.version_id)).earlier).toEqual({ version_id: first.version_id, page_index: 3 });
    // Not one from before the place showed the file.
    await rows("UPDATE file_uses SET first_ordinal = 2");
    expect((await read(third.version_id)).earlier).toBeNull();
  });

  it("counts for the item in the Reading list and the Library, whichever was read last", async () => {
    const file = await world.add(pdf("progress"), { name: "Synthetic progress.pdf", target: shared() }), item = file.use.id;
    const shown = async () => {
      const list = (await new ReaderPositionStore(database.pool).progressForSourceItems({ spaceId: world.space, userId: world.owner }, [item, randomUUID()])).get(item);
      const { results } = await searchLibrary(database.pool, world.owner, { q: "Synthetic progress" });
      expect(results).toHaveLength(1);
      expect(results[0]!.progress).toBe(list?.furthest ?? 0);
      return list;
    };
    expect(await shown()).toBeUndefined();
    await rows(`INSERT INTO reader_positions (id, space_id, user_id, document_type, document_id, content_hash, structure_hash, current_json, current_progress, current_client_at,
                                              furthest_progress, created_at, updated_at)
                VALUES ($1, $2, $3, 'source_item', $4, 'h', 's', '{}', 0.7, now(), 0.9, now(), now() - interval '1 hour')`, [randomUUID(), world.space, world.owner, item]);
    expect(await shown()).toEqual({ current: 0.7, furthest: 0.9 });
    await report(file.version_id, 1, place(1, 0.25), { dwelled: true });
    expect(await shown()).toEqual({ current: 0.25, furthest: 0.25 });
    const next = await again(file, "progress 2");
    expect(await shown()).toEqual({ current: 0.25, furthest: 0.25 });
    await report(next.version_id, 2, place(2, 0.5), { dwelled: true });
    expect(await shown()).toEqual({ current: 0.5, furthest: 0.5 });
    await rows("UPDATE reader_positions SET updated_at = now() + interval '1 minute' WHERE document_type = 'source_item'");
    expect(await shown()).toEqual({ current: 0.7, furthest: 0.9 });
    // Nobody else's, and across Spaces.
    expect((await new ReaderPositionStore(database.pool).progressForSourceItems({ spaceId: world.space, userId: world.member }, [item])).size).toBe(0);
    const personal = (await rows("SELECT s.id FROM spaces s JOIN space_memberships m ON m.space_id = s.id WHERE s.type = 'personal' AND m.user_id = $1", [world.owner]))[0].id;
    world.as(world.owner, personal);
    const own = await world.add(pdf("elsewhere"));
    expect((await report(own.version_id, 3, place(1, 0.6), { dwelled: true })).status).toBe(200);
    // The search goes over the Spaces of the person, and shows the progress of each.
    await rows("UPDATE source_items SET title = 'Synthetic elsewhere.pdf' WHERE id = $1", [own.use.id]);
    const { results } = await searchLibrary(database.pool, world.owner, { q: "Synthetic" });
    expect(results.map((result) => result.progress).sort()).toEqual([0.6, 0.9]);
    expect((await searchLibrary(database.pool, world.owner, { q: "Synthetic", space_id: personal })).results.map((result) => result.progress)).toEqual([0.6]);
    expect(await readingProgress(database.pool, world.owner, [{ space_id: world.space, source_item_id: item }, { space_id: personal, source_item_id: own.use.id }]))
      .toEqual(new Map([[item, { current: 0.7, furthest: 0.9 }], [own.use.id, { current: 0.6, furthest: 0.6 }]]));
  });
});

describe("the note of a document", () => {
  const noteOf = async (type: string, id: string) => (await call("GET", `/documents/${type}/${id}/note`)).body.note?.id ?? null;
  const make = (type: string, id: string, key?: string) => call("POST", `/documents/${type}/${id}/note`, {}, key);
  const bindings = async () => (await rows("SELECT document_type || ' ' || document_id AS bound FROM reader_document_notes ORDER BY 1")).map((row) => row.bound);
  const bind = (type: string, id: string, note: string, second: number) => rows(
    `INSERT INTO reader_document_notes (id, space_id, user_id, document_type, document_id, note_id, note_space_id, created_at)
     SELECT $1, $2, $3, $4, $5, id, space_id, $7 FROM space_objects WHERE id = $6`, [randomUUID(), world.space, world.owner, type, id, note, at(second)]);

  it("is one for the PDF and the text beside it, also when both ask at once", async () => {
    const file = await world.add(pdf("note"), { target: shared() });
    expect([await noteOf("file_version", file.version_id), await noteOf("source_item", file.use.id)]).toEqual([null, null]);
    const both = await Promise.all([make("file_version", file.version_id), make("source_item", file.use.id)]);
    expect(both.map((each) => each.status), JSON.stringify(both)).toEqual([both[0]!.status, both[0]!.status]);
    const id = both[0]!.body.data.id;
    expect(both[1]!.body.data.id).toBe(id);
    expect(await rows("SELECT id FROM space_objects WHERE object_type = 'note'")).toEqual([{ id }]);
    expect(await bindings()).toEqual([`file ${file.file_id}`, `source_item ${file.use.id}`]);
    expect((await call("GET", `/documents/file_version/${file.version_id}/note`)).body).toEqual({ note: { id, space_id: expect.any(String), status: "active" } });
    expect(await noteOf("file_version", (await again(file, "note 2")).version_id)).toBe(id);
  });

  it("stays with the file and with the item when they part", async () => {
    const file = await world.add(pdf("part"), { target: shared() }), other = await world.add(pdf("other"), { name: "other.pdf", target: shared() });
    const id = (await make("file_version", file.version_id)).body.data.id;
    // The item shows another file from now on, and the first file has a place of its own.
    const document = await world.add(pdf("document"), { target: { kind: "project_document", project_id: world.project } });
    await rows("UPDATE artifacts SET file_version_id = $2 WHERE id = $1", [document.use.id, file.version_id]);
    await rows("DELETE FROM file_uses WHERE file_id = $1", [other.file_id]);
    await rows("UPDATE file_uses SET file_id = $2 WHERE file_id = $1", [document.file_id, file.file_id]);
    await rows("UPDATE file_uses SET removed_at = now() WHERE source_item_id = $1", [file.use.id]);
    await rows("INSERT INTO file_uses (id, space_id, file_id, use_kind, source_item_id, first_ordinal, created_at) VALUES ($1, $2, $3, 'source_item', $4, 1, now())",
      [randomUUID(), world.space, other.file_id, file.use.id]);
    expect(await noteOf("file_version", file.version_id)).toBe(id);
    expect(await noteOf("source_item", file.use.id)).toBe(id);
  });

  it("is always the same of two that came first apart, and an unavailable one is not replaced by the other", async () => {
    const file = await world.add(pdf("two notes"), { target: shared() }), elsewhere = await world.add(pdf("elsewhere"), { name: "elsewhere.pdf", target: shared() });
    const older = (await make("source_item", elsewhere.use.id)).body.data.id;
    const text = randomUUID();
    await rows("DELETE FROM reader_document_notes");
    const newer = (await make("source_item", elsewhere.use.id)).body.data.id;
    await rows("DELETE FROM reader_document_notes");
    await rows("INSERT INTO source_items (id, space_id, item_type, title, visibility, owner_user_id, project_id, first_seen_at, last_seen_at, content_state, retention_policy, created_at, updated_at) SELECT $1, space_id, item_type, title, visibility, owner_user_id, project_id, now(), now(), content_state, retention_policy, now(), now() FROM source_items WHERE id = $2", [text, file.use.id]);
    await rows("INSERT INTO file_uses (id, space_id, file_id, use_kind, source_item_id, first_ordinal, created_at, removed_at) VALUES ($1, $2, $3, 'source_item', $4, 1, now(), now())",
      [randomUUID(), world.space, file.file_id, text]);
    await bind("source_item", file.use.id, newer, 2);
    await bind("source_item", text, older, 1);
    for (const [type, id] of [["file_version", file.version_id], ["source_item", file.use.id]] as const) expect(await noteOf(type, id), type).toBe(older);
    // Asking for a note keeps the one there is, and binds the file to it for good. The other binding is left alone.
    const key = randomUUID(), kept = (await make("file_version", file.version_id, key)).body.data;
    expect(kept.id).toBe(older);
    // The receipt names the Space of the note; the same id of another Space is not that note.
    const names = (noteSpace: string) => new ReaderDocumentNotes(database.pool).names({ spaceId: world.space, userId: world.owner }, "file_version", file.version_id,
      { note_id: older, note_space_id: noteSpace });
    expect([await names(kept.note_space_id), await names(world.space)]).toEqual([true, false]);
    expect(await rows("SELECT note_id FROM reader_document_notes WHERE document_id = $1", [file.use.id])).toEqual([{ note_id: newer }]);
    // A repeated request goes on naming its note after a place went and another note became the document's.
    await rows("UPDATE reader_document_notes SET note_id = $1 WHERE document_type = 'file'", [newer]);
    expect(await noteOf("file_version", file.version_id)).toBe(newer);
    expect((await make("file_version", file.version_id, key)).body.data.id).toBe(older);
    // Also after the use changed: the item shows the file from its next version on, and the document place this one.
    const document = await world.add(pdf("stays"), { name: "stays.pdf", target: { kind: "project_document", project_id: world.project } });
    await rows("UPDATE artifacts SET file_version_id = $2 WHERE id = $1", [document.use.id, file.version_id]);
    await rows("UPDATE file_uses SET file_id = $2 WHERE file_id = $1", [document.file_id, file.file_id]);
    await rows("UPDATE file_uses SET removed_at = now() WHERE source_item_id = $1", [file.use.id]);
    expect((await make("file_version", file.version_id, key)).body.data).toEqual(kept);
    await rows("UPDATE file_uses SET removed_at = NULL WHERE source_item_id = $1", [file.use.id]);
    await rows("DELETE FROM reader_document_notes WHERE note_id = $1", [older]);
    expect((await make("file_version", file.version_id, key)).status).toBe(404);
    await rows("UPDATE space_objects SET owner_user_id = $2, created_by_user_id = $2 WHERE id = $1", [newer, world.member]);
    await bind("source_item", text, older, 1);
    expect((await call("GET", `/documents/file_version/${file.version_id}/note`)).status).toBe(409);
    expect((await make("file_version", file.version_id)).status).toBe(409);
  });
});

describe("what a model gets of it", () => {
  it("is nothing: no text, place, note, annotation or thread", async () => {
    const { version_id: version } = await world.add(pdf("withheld"), { target: shared() }), id = await mark(version, textAnchor("a private quote"), { comment: { body: "a private thought" } });
    for (const read of ["", "/position", "/note", "/annotations"]) expect(readerPositionWithheld({ params: { documentType: "file_version", documentId: version } }), read).toBe(true);
    const who = { spaceId: world.space, userId: world.owner };
    for (const lock of [false, true]) expect(await directContentRootGrants(database.pool, world.space, world.owner, "reader_annotation", [id], lock)).toEqual(new Map());
    const input = { params: { annotationId: id }, query: {} } as never, entry = readerAnnotationThreadsPersonRead as any;
    const body = await entry.modelBody(database.pool, who, await entry.read(entry.deps(database.pool), who, input), input);
    expect(body.items).toHaveLength(1);
    expect(entry.modelRowWithheld(body.items[0])).toBe("unverifiable_source");
  });

  const READS = ["reader.documents.get", "reader.documents.position", "reader.documents.note", "reader.documents.annotations"] as const;
  it.each(READS)("is nothing through %s, whether the version exists or not", async (read) => {
    const personal = (await rows("SELECT s.id FROM spaces s JOIN space_memberships m ON m.space_id = s.id WHERE s.type = 'personal' AND m.user_id = $1", [world.owner]))[0].id;
    world.as(world.owner, personal);
    const { version_id: version } = await world.add(pdf("own"));
    await mark(version, textAnchor("a private quote"));
    expect((await report(version, 1, place(3, 0.3))).status).toBe(200);
    const note = (await call("POST", `/documents/file_version/${version}/note`, {})).body.data.id;
    const asked: string[] = [], opens = async (spaces: readonly string[]) => { asked.push("gate", ...spaces); return new Map(spaces.map((space) => [space, null])); };
    const release = (async () => { asked.push("release"); throw new Error("nothing may be judged for release"); }) as never;
    // Of a version that is there, and of one that is not: the model cannot tell them apart.
    for (const documentId of [version, randomUUID()]) {
      const result = await readAccount(database.pool, { userId: world.owner, config: world.config }, { kind: "entry", read, space_id: personal, params: { documentType: "file_version", documentId } });
      // The card asks the routes that every kind of document has; a PDF's place and annotations have their own.
      if (read === "reader.documents.note" && documentId === version) expect(JSON.stringify(result)).toContain(note);
      expect(await entryDelivery(database.pool, world.owner, result as never, opens, release, world.config, personal)).toEqual({ delivered: false, reason: "snapshot_position" });
    }
    expect(asked).toEqual([]);
  });

  it("ends a context that an earlier build gave a place, a note or annotations of one", async () => {
    const run = randomUUID();
    await seedRun(database.pool, { id: run, space: world.space, owner: world.owner, agent: randomUUID(), version: randomUUID() });
    const given = async (read: string, documentType: string, delivered: boolean) => {
      await rows("DELETE FROM run_events WHERE run_id = $1", [run]);
      // As that build wrote it: with rows or none, and with today's projections, so that only the kind of document tells.
      await rows(`INSERT INTO run_events (id, space_id, run_id, event_index, event_type, status, metadata_json, created_at) VALUES ($1, $2, $3, 1, 'action_completed', 'succeeded', $4, now())`,
        [randomUUID(), world.space, run, JSON.stringify({
          action_id: PERSONAL_ACCOUNT_READ_ACTION, instructed_by_user_id: world.owner, model_delivery: { delivered, count: 0 },
          account_read: { kind: "entry", read, space_id: world.space, params: { documentType, documentId: randomUUID() } },
        })]);
      return legacyProjectedReadsDelivered(database.pool, world.space, world.owner, [run], world.space);
    };
    for (const read of READS.slice(1)) {
      expect([read, await given(read, "file_version", true), await given(read, "file_version", false), await given(read, "source_item", true)]).toEqual([read, true, false, false]);
    }
  });
});

it("gives a member of the Project who has no Space role the same place", async () => {
  const viewer = randomUUID();
  await seedSpaceMember(database.pool, { space: world.space, user: viewer });
  await joinProject(world, viewer);
  const { version_id: version, use } = await world.add(pdf("described"), { target: shared() });
  world.as(viewer);
  const described = (await call("GET", `/source-items/${use.id}/original`)).body;
  expect(described.original.file_version_id).toBe(version);
  expect((await report(version, 1, place(0, 0))).status).toBe(200);
});
