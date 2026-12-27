import { convertDeveloperMigrationPrefix, migrateBeforeDeveloperStep } from "./support/projectWorkDocsReleaseMigration.js";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { pdf, sha256 } from "./support/fileWorld.js";
import { savedOriginals, type SavedOriginals } from "./support/savedOriginals.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** Joins the first originals; the other joins the rest and takes their paths away (`fileOlderOriginalsDb.test.ts` has more of it). */
const JOINING = "0044_existing_originals_join.sql", CONTRACT = "0049_stored_originals_without_path.sql";

const database = useTestDatabase(import.meta.filename, { empty: true });
const db = () => database.pool;
let world: SavedOriginals;

beforeEach(async () => {
  await db().query("DROP SCHEMA public CASCADE; CREATE SCHEMA public; RESET search_path");
  world = await savedOriginals(database);
});
afterEach(() => world.close());

describe("the migrations on a database with originals", () => {
  it("join links, collections and Project documents in place, leave every revision and take the path of what joined", async () => {
    const { space, owner, member, project, rows, seedPeople, put, item, artifact, capture, savedPdf, versionsOf } = world;
    await migrateBeforeDeveloperStep(db(), JOINING);
    await seedPeople();
    const first = pdf("first"), second = pdf("second"), inProject = pdf("project");
    const mine = await item({ title: "Paper.PDF" }), shared = await item({ project, title: "Shared" });
    const older = await savedPdf(mine, first), newer = await savedPdf(mine, second), kept = await savedPdf(shared, inProject);
    // One Artifact that two captures of the same item name is one version.
    await capture(mine, older.artifact, sha256(first));
    // A page captured after the PDF stays an Artifact body.
    const page = await artifact(`${space}/page.raw`, { mime: "text/html" });
    await capture(mine, page, null);
    const collected = await item({ owner: null, createdBy: member });
    await put(`${space}/run/x.pdf`, pdf("collected"));
    const fromHandler = await artifact(`${space}/run/x.pdf`, { type: "source_custom_source_snapshot" });
    await capture(collected, fromHandler, createHash("sha256").update(pdf("collected").toString("base64")).digest("hex"));
    const gone = await item({ deleted: true }), goneOne = await savedPdf(gone, pdf("gone 1")), goneTwo = await savedPdf(gone, pdf("gone 2"));
    await put("project-documents/notes.docx", Buffer.from("PK"));
    const document = await artifact("project-documents/notes.docx", { type: "project_document", mime: "application/docx", project, title: "Notes" });
    const loose = await artifact("project-documents/loose.pdf", { type: "project_document", title: "Loose.pdf" });
    const state = () => rows("SELECT id, access_revision, updated_at, storage_path FROM artifacts ORDER BY id"), before = await state();

    await convertDeveloperMigrationPrefix(db());

    expect(await state()).toEqual(before.map((row) => ({ ...row, storage_path: row.id === page ? `${space}/page.raw` : null })));
    expect(await versionsOf(mine)).toMatchObject([
      { artifact: older.artifact, ordinal: 1, charged_user_id: owner, holder_user_id: owner, project_id: null, file_name: "Paper.PDF", origin_kind: "existing",
        sha256: sha256(first), verified_at: null, removed_at: null, first_ordinal: 1 },
      { artifact: newer.artifact, ordinal: 2, sha256: sha256(second) },
    ]);
    expect(await versionsOf(shared)).toMatchObject([{ artifact: kept.artifact, holder_user_id: null, project_id: project, file_name: "Shared.pdf" }]);
    // The hash a collection recorded is not of the bytes.
    expect(await versionsOf(collected)).toMatchObject([{ artifact: fromHandler, holder_user_id: member, charged_user_id: null, sha256: null }]);
    const trashed = await versionsOf(gone);
    expect(trashed).toMatchObject([{ artifact: goneOne.artifact, ordinal: 1 }, { artifact: goneTwo.artifact, ordinal: 2 }]);
    expect(new Set(trashed.map((version) => version.file_id)).size).toBe(1);
    expect(trashed[0].removed_at && trashed[0].trashed_at).toBeTruthy();
    expect(await rows(
      `SELECT a.id, f.project_id, f.holder_user_id, v.charged_user_id, v.file_name, b.sha256 FROM file_uses u JOIN artifacts a ON a.id = u.artifact_id
         JOIN file_versions v ON v.id = a.file_version_id JOIN files f ON f.id = v.file_id AND f.id = u.file_id JOIN file_blobs b ON b.id = v.blob_id ORDER BY v.file_name DESC`))
      .toEqual([
        { id: document, project_id: project, holder_user_id: null, charged_user_id: owner, file_name: "Notes.docx", sha256: null },
        { id: loose, project_id: null, holder_user_id: owner, charged_user_id: owner, file_name: "Loose.pdf", sha256: null },
      ]);
    // What the path said is what the file tables say now.
    expect((await rows("SELECT object_key FROM file_blob_locations WHERE bucket = 'artifacts' AND state = 'available'")).map((row) => row.object_key).sort())
      .toEqual(before.filter((row) => row.id !== page).map((row) => row.storage_path).sort());
    expect((await rows("SELECT count(*)::int AS n FROM file_versions"))[0].n).toBe(8);
  });

  it("leave what they cannot place to its path and join the rest", async () => {
    const { space, rows, seedPeople, item, artifact, capture, savedPdf, blobOf } = world;
    await migrateBeforeDeveloperStep(db(), JOINING);
    await seedPeople();
    const other = randomUUID();
    await seedSpaceOwnerProject(db(), { space: other, owner: randomUUID(), project: randomUUID() });
    const both = await artifact("both.pdf"), theirs = await artifact("both.pdf", { space: other });
    await capture(await item(), both, null);
    await capture(await item({ space: other }), theirs, null, other);
    const twice = await artifact(`${space}/twice.pdf`);
    await capture(await item(), twice, null);
    await capture(await item(), twice, null);
    const outside = await artifact("../outside.pdf", { type: "project_document" });
    const promised = await artifact(`${space}/promised.pdf`);
    await capture(await item(), promised, null);
    const blob = randomUUID();
    await rows("INSERT INTO file_blobs (id, space_id, created_at) VALUES ($1, $2, now())", [blob, space]);
    await rows(`INSERT INTO file_blob_locations (id, space_id, blob_id, backend, bucket, object_key, state, delete_after, created_at)
      VALUES ($1, $2, $3, 'server_local', 'artifacts', $4, 'deleting', now(), now())`, [randomUUID(), space, blob, `${space}/promised.pdf`]);
    // Two Artifacts with one path and different claims about it are one content, and its bytes decide.
    const path = `${space}/shared.pdf`, claims = [{ artifact: await artifact(path), path }, { artifact: await artifact(path), path }] as const;
    await capture(await item(), claims[0].artifact, "a".repeat(64));
    await capture(await item(), claims[1].artifact, "b".repeat(64));
    const plain = await savedPdf(await item(), pdf("plain"));

    await convertDeveloperMigrationPrefix(db());

    expect(Object.fromEntries((await rows("SELECT id, storage_path FROM artifacts WHERE file_version_id IS NULL")).map((row) => [row.id, row.storage_path])))
      .toEqual({ [both]: "both.pdf", [theirs]: "both.pdf", [twice]: `${space}/twice.pdf`, [outside]: "../outside.pdf", [promised]: `${space}/promised.pdf` });
    const [a, b] = [await blobOf(claims[0]), await blobOf(claims[1])];
    expect(a.id).toBe(b.id);
    expect(a.sha256).toBeNull();
    expect((await blobOf(plain)).sha256).toBe(sha256(pdf("plain")));
  });

  it("join more than the first of them takes, the originals of one object always in order", async () => {
    const { rows, space, owner, seedPeople, item, artifact, capture, versionsOf } = world;
    await migrateBeforeDeveloperStep(db(), JOINING);
    await seedPeople();
    const first = await item(), pair = [await artifact(`${space}/first.pdf`), await artifact(`${space}/second.pdf`)];
    for (const each of pair) await capture(first, each, null);
    await db().query(
      `INSERT INTO artifacts (id, space_id, artifact_type, title, storage_path, mime_type, exportable, export_formats_json, owner_user_id, visibility, created_at, updated_at)
       SELECT gen_random_uuid(), $1, 'project_document', 'Notes', 'documents/' || n || '.pdf', 'application/pdf', false, '[]', $2, 'private', now(), now()
         FROM generate_series(1, 450) n`, [space, owner]);
    await migrateBeforeDeveloperStep(db(), CONTRACT);
    expect(await rows("SELECT count(*)::int AS n FROM artifacts WHERE file_version_id IS NOT NULL")).toEqual([{ n: 201 }]);
    await convertDeveloperMigrationPrefix(db());
    expect(await rows("SELECT count(*)::int AS n FROM artifacts WHERE file_version_id IS NOT NULL AND storage_path IS NULL")).toEqual([{ n: 452 }]);
    expect(await versionsOf(first)).toMatchObject([{ artifact: pair[0], ordinal: 1 }, { artifact: pair[1], ordinal: 2 }]);
    expect((await rows("SELECT (SELECT count(*)::int FROM files) AS files, (SELECT count(*)::int FROM file_uses) AS uses, (SELECT count(*)::int FROM file_versions) AS versions"))[0])
      .toEqual({ files: 451, uses: 451, versions: 452 });
  });
});

describe("the migration on a database with annotations", () => {
  const TYPES = ["source_item", "source_snapshot", "research_report", "research_notebook"];
  /** As the previous build inserts them, by its own list of columns. */
  const annotate = (type: string, count: number) => db().query(
    `INSERT INTO reader_annotations (id, space_id, project_id, document_type, document_id, annotation_type, quote_text, anchor_json, color, label, visibility, access_level,
                                     status, anchor_state, created_by_user_id, owner_user_id, created_at, updated_at)
     SELECT gen_random_uuid()::text, $1, NULL, $2, gen_random_uuid()::text, (ARRAY['highlight', 'comment', 'excerpt', 'bookmark'])[1 + n % 4], 'words', '{}', 'yellow', NULL,
            'private', 'full', 'active', 'unverified', $3, $3, now(), now() FROM generate_series(1, $4::int) n`, [world.space, type, world.owner, count]);
  const place = (type: string, hash: string | null) => db().query(
    `INSERT INTO reader_positions (id, space_id, user_id, document_type, document_id, content_hash, structure_hash, current_json, current_progress, current_client_at,
                                   furthest_progress, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $1, $5, $5, '{}', 0, now(), 0, now(), now())`, [randomUUID(), world.space, world.owner, type, hash]);

  it("keeps every row, takes what the previous build writes, and refuses what is neither of a text nor of a PDF", async () => {
    const { space, owner, rows, seedPeople, item, savedPdf, versionsOf, joinAll } = world;
    await migrateBeforeDeveloperStep(db(), "0045_pdf_annotations.sql");
    await seedPeople();
    for (const type of TYPES) {
      await annotate(type, 5_000);
      await place(type, "hash");
    }
    const state = async () => [
      await rows("SELECT id, document_type, document_id, annotation_type, access_revision, updated_at FROM reader_annotations ORDER BY id"),
      await rows("SELECT id, document_type, content_hash, updated_at FROM reader_positions ORDER BY id"),
    ];
    const before = await state(), started = performance.now();
    await convertDeveloperMigrationPrefix(db());
    console.info(`20,000 annotations migrated in ${Math.round(performance.now() - started)} ms`);
    expect(await state()).toEqual(before);
    expect(await rows("SELECT DISTINCT file_version_id, page_index, sort_offset, sort_top, revision FROM reader_annotations"))
      .toEqual([{ file_version_id: null, page_index: null, sort_offset: null, sort_top: null, revision: 0 }]);
    for (const type of TYPES) await annotate(type, 4);

    const paper = await item();
    await savedPdf(paper, pdf("annotated"));
    await joinAll();
    const version = (await rows("SELECT id FROM file_versions WHERE file_id = $1", [(await versionsOf(paper))[0].file_id]))[0].id;
    const inPdf = async (columns: Record<string, unknown> = {}): Promise<string | undefined> => {
      const row: Record<string, unknown> = {
        id: randomUUID(), space_id: space, document_type: "file_version", document_id: version, annotation_type: "highlight", quote_text: "words", anchor_json: "{}",
        visibility: "private", access_level: "full", status: "active", anchor_state: "unverified", created_by_user_id: owner, owner_user_id: owner,
        page_index: 0, sort_offset: 0, sort_top: 0, created_at: new Date(), updated_at: new Date(), ...columns,
      };
      const names = Object.keys(row);
      try {
        await db().query(`INSERT INTO reader_annotations (${names.join(", ")}) VALUES (${names.map((_, at) => `$${at + 1}`).join(", ")})`, Object.values(row));
        return "written";
      } catch (error) {
        return (error as { constraint?: string }).constraint;
      }
    };
    const unordered = { page_index: null, sort_offset: null, sort_top: null };
    for (const [expected, columns] of [
      ["written", {}],
      ["written", { annotation_type: "area", quote_text: "" }],
      ["written", { annotation_type: "bookmark", quote_text: "" }],
      ["uq_reader_annotations_file_bookmark", { annotation_type: "bookmark", quote_text: "" }],
      ["reader_annotations_file_version_fkey", { document_id: randomUUID() }],
      ["ck_reader_annotations_file_order", { sort_top: null }],
      ["ck_reader_annotations_file_order", { page_index: -1 }],
      ["ck_reader_annotations_file_order", { document_type: "source_item" }],
      ["ck_reader_annotations_file_kind", { annotation_type: "excerpt" }],
      ["ck_reader_annotations_file_kind", { quote_text: "" }],
      ["ck_reader_annotations_file_kind", { annotation_type: "area" }],
      ["ck_reader_annotations_file_kind", { ...unordered, document_type: "source_item", annotation_type: "area" }],
      ["ck_reader_annotations_document_type", { ...unordered, document_type: "file" }],
    ] as const) expect(await inPdf(columns), JSON.stringify(columns)).toBe(expected);
    await place("file_version", null);
    await expect(place("file_version", "hash")).rejects.toMatchObject({ constraint: "ck_reader_positions_hashes" });
    await expect(place("source_item", null)).rejects.toMatchObject({ constraint: "ck_reader_positions_hashes" });
  });
});
