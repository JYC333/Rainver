import { randomUUID } from "node:crypto";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FileReceipt, FileTarget, FileUseRef } from "@rainver/protocol";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { artifactsModule } from "../src/modules/artifacts/index.js";
import { __setArtifactIdentityForTests } from "../src/modules/artifacts/routes.js";
import { storageUsage } from "../src/modules/files/admission.js";
import { FILE_COPY_JOB, runCopy } from "../src/modules/files/copies.js";
import { verifyContent } from "../src/modules/files/contentVerification.js";
import { storeOriginal } from "../src/modules/files/originals.js";
import { readableVersions, readVersion } from "../src/modules/files/reads.js";
import { removeEndedIngests } from "../src/modules/files/removals.js";
import { fileObjectStore } from "../src/modules/files/store/index.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { readerModule } from "../src/modules/reader/routeModule.js";
import { SourceExtractionWorker } from "../src/modules/sources/extractionWorker.js";
import { PgSourcesRepository } from "../src/modules/sources/repository.js";
import { withTransaction } from "../src/db/tx.js";
import { itemFilePlace, lockItemFiles, placeItemPdfs, registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { lockSourceRetrievalRelease } from "../src/modules/sources/retrievalReleaseLocks.js";
import { simplePdfBytes } from "./fixtures/simplePdf.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { createFileWorld, pdf, READING, type FileWorld } from "./support/fileWorld.js";
import { claimJobForHandler } from "./support/jobClaim.js";
import { startInLockOrder } from "./support/lockWait.js";
import { fixtureServerGuard } from "./support/outboundGuard.js";
import { seedArxivSourceChain } from "./support/researchSeeds.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** The rules for files in Projects through the operations and the real owners of Source items and Project documents. */
const database = useTestDatabase(import.meta.filename, { max: 10 });
let world: FileWorld, editor: string, viewer: string;

const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const documents = (project = world.project): FileTarget => ({ kind: "project_document", project_id: project });
const reading = (visibility: "private" | "space_shared" = "space_shared", project = world.project): FileTarget => ({ kind: "reading", project_id: project, visibility });
const addTo = (file: FileReceipt, target: FileTarget) => world.act("file.add", { file_id: file.file_id, target });
const remove = (use: FileUseRef) => world.act("file.use.remove", { use });
const restore = (file: FileReceipt) => world.act("file.restore", { file_id: file.file_id });
const code = (answer: { status: number; error: any }) => [answer.status, answer.error?.metadata?.code];
const as = (user: string, space = world.space) => { world.as(user, space); __setArtifactIdentityForTests({ spaceId: space, userId: user }); };
/** The bytes behind an address that a receipt or a list gave, through the route its page uses. */
async function openPath(path: string) {
  const url = new URL(path, "http://rainver"), [, first, second, third] = url.pathname.split("/");
  return first === "artifacts"
    ? world.app.inject({ url: `/api/v1/artifacts/${second}/export`, query: { version_id: url.searchParams.get("version")! } })
    : world.app.inject({ url: `/api/v1/reader/source-items/${third}/original/${url.searchParams.get("pdf")}/content` });
}
async function projectOf(owner: string, members: string[] = []): Promise<string> {
  const id = randomUUID();
  await rows("INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at) VALUES ($1, $2, $3, 'Other ' || $1::varchar, 'active', now(), now())", [id, world.space, owner]);
  for (const user of members) await joinProject(id, user, "member");
  return id;
}
const joinProject = (project: string, user: string, role: string) => rows(
  "INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'active', now(), now())",
  [randomUUID(), world.space, project, user, role]);
async function person(role: string): Promise<string> {
  const id = randomUUID();
  await seedSpaceMember(database.pool, { space: world.space, user: id });
  await joinProject(world.project, id, role);
  return id;
}
/** A list describes many objects at once, and must answer as the gate that opens one of them does. */
async function listsWhatOpens(): Promise<number> {
  const shown = await rows(
    `SELECT DISTINCT ON (u.id) u.use_kind AS kind, COALESCE(u.source_item_id, u.artifact_id) AS "endpointId", v.id AS "versionId", v.ordinal
       FROM file_uses u JOIN file_versions v ON v.file_id = u.file_id WHERE u.removed_at IS NULL ORDER BY u.id, v.ordinal DESC`);
  let granted = 0;
  for (const userId of [world.owner, editor, viewer]) {
    for (const includeOversight of [false, true]) {
      const reader = { spaceId: world.space, userId, includeOversight };
      for (const kind of ["source_item", "project_document"] as const) {
        const of = shown.filter((each) => each.kind === kind), site = fileUseSites.get(kind);
        const described = new Map((await site.describe(database.pool, reader, of)).map(({ endpointId, versionId: _version, title: _title, ...grant }) => [endpointId, grant]));
        for (const { endpointId, ...version } of of) {
          const opens = await site.authorizeRead(database.pool, reader, endpointId, version);
          expect(described.get(endpointId) ?? null).toEqual(opens);
          if (opens) granted++;
        }
      }
    }
  }
  return granted;
}
/** Narrows an object to its owner, or to its owner and the named people; for an item its captures and their Artifacts too. */
async function narrow(use: FileUseRef, people: string[] = []): Promise<void> {
  const parts = use.kind === "project_document" ? [["artifact", "artifacts", [use.id]]] as const : [
    ["source_item", "source_items", [use.id]],
    ["source_snapshot", "source_snapshots", (await rows("SELECT id FROM source_snapshots WHERE source_item_id = $1", [use.id])).map((row) => row.id)],
    ["artifact", "artifacts", (await rows("SELECT artifact_id FROM source_snapshots WHERE source_item_id = $1", [use.id])).map((row) => row.artifact_id)],
  ] as const;
  for (const [type, table, ids] of parts) {
    await rows(`UPDATE ${table} SET visibility = $2 WHERE id = ANY($1)`, [ids, people.length ? "selected_users" : "private"]);
    for (const id of ids) for (const user of people) await rows(
      `INSERT INTO content_access_grants (id, space_id, resource_type, resource_id, grantee_user_id, granted_by_user_id, access_level, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'full', now(), now())`, [randomUUID(), world.space, type, id, user, world.owner]);
  }
}
/** Makes an uploaded item one that was saved from an address, which the server can fetch again. */
const linked = (use: FileUseRef) => rows("UPDATE source_items SET source_uri = 'https://example.org/' || id WHERE id = $1", [use.id]);
/** What a later fetch of the item's address leaves. */
async function fetched(use: FileUseRef, bytes: Buffer) {
  const place = await itemFilePlace(database.pool, world.space, use.id);
  const original = await storeOriginal(world.config, database.pool, {
    spaceId: world.space, kind: "link", chargedUserId: place.payerUserId, fileName: place.fileName, byteSize: bytes.length, bytes: [bytes],
  });
  return withTransaction(database.pool, async (tx) => {
    const [placed] = await placeItemPdfs(tx, world.space, await lockItemFiles(tx, world.space, [place]), [{ place, original, originUri: null }]);
    // The capture that the extraction records with it.
    await fileUseSites.writes(use.kind).versionAdded(tx, { spaceId: world.space, userId: place.holderUserId }, use.id, {
      file_id: placed!.fileId, version_id: placed!.versionId, ordinal: placed!.ordinal, file_name: place.fileName, title: null,
      media_type: original.mediaType, byte_size: original.byteSize, sha256: original.sha256,
    });
    return placed!;
  });
}
/** Project documents of the owner as many uploads would leave them, all with the content of `like` or, for `other`, one of their own. */
async function manyDocuments(like: FileReceipt, count: number, { visibility = "space_shared", fileName = "'f' || n || '.pdf'", at = "now() - n * interval '1 minute'", blob = "same" } = {}): Promise<void> {
  const content = blob === "same" ? like : await world.add(pdf(randomUUID()), { target: documents(), name: "content.pdf" });
  await rows(
    `WITH made AS (SELECT gen_random_uuid()::varchar AS file, gen_random_uuid()::varchar AS version, gen_random_uuid()::varchar AS artifact, n FROM generate_series(1, ${count}) n),
      f AS (INSERT INTO files (id, space_id, project_id, created_at, updated_at) SELECT file, $1, $2, ${at}, now() FROM made),
      v AS (INSERT INTO file_versions (id, space_id, file_id, ordinal, blob_id, file_name, origin_kind, created_at)
            SELECT version, $1, file, 1, (SELECT blob_id FROM file_versions WHERE id = $3), ${fileName}, 'upload', now() FROM made),
      a AS (INSERT INTO artifacts (id, space_id, artifact_type, title, export_formats_json, owner_user_id, project_id, visibility, file_version_id, created_at, updated_at)
            SELECT artifact, $1, 'project_document', 'f' || n, '[]', $4, $2, '${visibility}', version, now(), now() FROM made)
     INSERT INTO file_uses (id, space_id, file_id, use_kind, artifact_id, first_ordinal, created_at) SELECT gen_random_uuid()::varchar, $1, file, 'project_document', artifact, 1, now() FROM made`,
    [world.space, world.project, content.version_id, world.owner]);
}
const chargedTo = async (file: FileReceipt) => (await rows("SELECT charged_user_id, blob_id FROM file_versions WHERE id = $1", [file.version_id]))[0];
const exported = async (use: FileUseRef) => (await world.app.inject({ url: `/api/v1/artifacts/${use.id}/export` })).rawPayload;
const itemRow = async (use: FileUseRef) => (await rows("SELECT * FROM source_items WHERE id = $1", [use.id]))[0];

beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterAll(() => fileUseSites.__resetForTests());
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database, { modules: [artifactsModule, readerModule] });
  editor = await person("member");
  viewer = await person("viewer");
  as(world.owner);
});
afterEach(async () => {
  __setArtifactIdentityForTests(null);
  if (!database.available) return;
  expect(await rows(
    `SELECT v.id FROM file_versions v WHERE v.purged_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM file_blob_locations l WHERE l.blob_id = v.blob_id AND l.state = 'available')`)).toEqual([]);
  // In the recycle bin exactly when no use is left, and then all of the last ones ended with it.
  expect(await rows(
    `SELECT f.id FROM files f WHERE (f.trashed_at IS NULL) <> EXISTS (SELECT 1 FROM file_uses u WHERE u.file_id = f.id AND u.removed_at IS NULL)
         OR (f.trashed_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM file_uses u WHERE u.file_id = f.id AND u.removed_at = f.trashed_at))`)).toEqual([]);
  await world.close();
});

describe("one's own Reading and a Project's copy", () => {
  it("opens an uploaded PDF in Reading without any text or address", async () => {
    const bytes = pdf("mine"), mine = await world.add(bytes, { name: "论文.pdf" });
    expect(mine.open_path).toMatch(new RegExp(`^/library/items/${mine.use.id}\\?pdf=`));
    expect((await openPath(mine.open_path)).rawPayload).toEqual(bytes);
    const document = await world.app.inject({ url: `/api/v1/reader/documents/source_item/${mine.use.id}` });
    expect([document.statusCode, document.json().title]).toEqual([200, "论文.pdf"]);
    const original = await world.app.inject({ url: `/api/v1/reader/source-items/${mine.use.id}/original` });
    expect(original.json()).toMatchObject({ original: { is_current: true }, text: "none" });
    expect(await itemRow(mine.use)).toMatchObject({
      item_type: "file", visibility: "private", project_id: null, content_state: "snapshot_saved", owner_user_id: world.owner,
    });
    as(editor);
    expect((await openPath(mine.open_path)).statusCode).toBe(404);
    expect((await world.ask("file.get", { file_id: mine.file_id })).status).toBe(404);
  });

  it("takes the text of an uploaded PDF from the stored file, and never tries to fetch it", async () => {
    const mine = await world.add(Buffer.from(simplePdfBytes("Words of the upload")), { name: "paper.pdf" });
    const items = new PgSourcesRepository(database.pool, world.config), me = { spaceId: world.space, userId: world.owner };
    await expect(items.itemAction(me, mine.use.id, { action: "queue_content" })).rejects.toMatchObject({ statusCode: 422 });
    await items.itemAction(me, mine.use.id, { action: "extract_text" });
    const [job] = await rows("SELECT id FROM extraction_jobs WHERE source_item_id = $1 AND status = 'pending'", [mine.use.id]);
    expect((await new SourceExtractionWorker(database.pool, world.config, fixtureServerGuard).runPendingJob(job.id, world.space)).status).toBe("succeeded");
    expect(await itemRow(mine.use)).toMatchObject({ content_state: "content_saved", source_uri: null });
    const original = await world.app.inject({ url: `/api/v1/reader/source-items/${mine.use.id}/original` });
    expect(original.json()).toMatchObject({ original: { is_current: true }, text: "current" });
    const document = await world.app.inject({ url: `/api/v1/reader/documents/source_item/${mine.use.id}` });
    expect(JSON.stringify(document.json())).toContain("Words of the upload");
  });

  it("keeps the text of the older version when a new one comes in through the Project document", async () => {
    const document = await world.add(Buffer.from(simplePdfBytes("First words")), { target: documents() }), item = (await addTo(document, reading())).data as FileReceipt;
    await new PgSourcesRepository(database.pool, world.config).itemAction({ spaceId: world.space, userId: world.owner }, item.use.id, { action: "extract_text" });
    const [job] = await rows("SELECT id FROM extraction_jobs WHERE source_item_id = $1 AND status = 'pending'", [item.use.id]);
    expect((await new SourceExtractionWorker(database.pool, world.config, fixtureServerGuard).runPendingJob(job.id, world.space)).status).toBe("succeeded");
    const before = await itemRow(item.use);
    const second = await world.add(Buffer.from(simplePdfBytes("Second words")), { target: documents(), resolution: { kind: "new_version", use: document.use } });
    const after = await itemRow(item.use);
    expect(await rows("SELECT file_version_id FROM artifacts WHERE id = $1", [after.raw_artifact_id])).toEqual([{ file_version_id: second.version_id }]);
    expect([after.extracted_artifact_id, after.content_state, after.content_hash]).toEqual([before.extracted_artifact_id, "content_saved", before.content_hash]);
    const original = await world.app.inject({ url: `/api/v1/reader/source-items/${item.use.id}/original` });
    expect(original.json()).toMatchObject({ original: { is_current: true }, text: "other_version" });
    expect(JSON.stringify((await world.app.inject({ url: `/api/v1/reader/documents/source_item/${item.use.id}` })).json())).toContain("First words");
  });

  it("gives the Project a file of its own that names the same content and outlives the person's", async () => {
    const bytes = pdf("shared"), mine = await world.add(bytes, { name: "cv.pdf" });
    const copy = (await addTo(mine, reading())).data as FileReceipt;
    expect(copy.file_id).not.toBe(mine.file_id);
    expect(await rows("SELECT holder_user_id, project_id FROM files WHERE id = $1", [copy.file_id])).toEqual([{ holder_user_id: null, project_id: world.project }]);
    expect(await rows("SELECT origin_kind, origin_version_id, charged_user_id, file_name FROM file_versions WHERE id = $1", [copy.version_id]))
      .toEqual([{ origin_kind: "copy", origin_version_id: mine.version_id, charged_user_id: world.owner, file_name: "cv.pdf" }]);
    expect(await rows("SELECT count(*)::int AS blobs, (SELECT count(*)::int FROM file_blob_locations) AS places FROM file_blobs")).toEqual([{ blobs: 1, places: 1 }]);
    expect((await storageUsage(database.pool, world.config, world.owner)).usedBytes).toBe(bytes.length);

    expect((await remove(mine.use)).data).toMatchObject({ file_id: mine.file_id, trashed: true, purge_after: expect.any(String) });
    expect((await openPath(mine.open_path)).statusCode).toBe(404);
    as(viewer);
    expect((await openPath(copy.open_path)).rawPayload).toEqual(bytes);
    // Two Projects are two files too.
    as(world.owner);
    const other = await projectOf(world.owner), elsewhere = (await addTo(copy, documents(other))).data as FileReceipt;
    expect(new Set([mine.file_id, copy.file_id, elsewhere.file_id]).size).toBe(3);
    const second = await world.add(pdf("newer"), { target: documents(other), resolution: { kind: "new_version", use: elsewhere.use } });
    expect((await world.ask("file.get", { file_id: copy.file_id })).data).toMatchObject({ version_count: 1 });
    expect(second.ordinal).toBe(2);
  });

  it("shows one Project file as a document and in Project Reading, and opens each version at both by its address", async () => {
    const one = pdf("v1"), two = pdf("v2"), three = pdf("v3");
    const document = await world.add(one, { target: documents(), name: "plan.pdf" });
    const second = await world.add(two, { target: documents(), resolution: { kind: "new_version", use: document.use } });
    const shown = (await addTo(document, reading())).data as FileReceipt;
    expect(shown).toMatchObject({ file_id: document.file_id, version_id: second.version_id, ordinal: 2, use: { kind: "source_item" } });
    // Asking again finds the place that is there.
    expect((await addTo(document, reading())).data).toEqual(shown);

    const third = await world.add(three, { target: documents(), resolution: { kind: "new_version", use: document.use } });
    expect((await itemRow(shown.use)).content_hash).toBe((await rows("SELECT sha256 FROM file_blobs b JOIN file_versions v ON v.blob_id = b.id WHERE v.id = $1", [third.version_id]))[0].sha256);
    expect(await rows("SELECT a.file_version_id FROM source_items i JOIN artifacts a ON a.id = i.raw_artifact_id WHERE i.id = $1", [shown.use.id])).toEqual([{ file_version_id: third.version_id }]);
    const reader = { spaceId: world.space, userId: world.owner, includeOversight: false };
    const versions = await readableVersions(database.pool, reader, document.file_id);
    expect(versions.map((version) => version.ordinal)).toEqual([3, 2, 1]);
    // An item is preferred, but it never shows what was there before it.
    expect(versions.map((version) => version.open_path.split("/")[1])).toEqual(["library", "library", "artifacts"]);
    for (const [index, bytes] of [three, two, one].entries()) expect((await openPath(versions[index]!.open_path)).rawPayload).toEqual(bytes);
    for (const [receipt, bytes] of [[document, one], [second, two], [third, three]] as const) expect((await openPath(receipt.open_path)).rawPayload).toEqual(bytes);
    expect((await world.app.inject({ url: `/api/v1/artifacts/${document.use.id}/export` })).rawPayload).toEqual(three);

    expect(await readVersion(database.pool, reader, second.version_id)).toMatchObject({
      file_id: document.file_id, ordinal: 2, is_latest: false, project_id: world.project,
      uses: [{ use: shown.use, visibility: "space_shared", access_level: "full" }, { use: document.use, visibility: "private" }],
    });
    expect(await readVersion(database.pool, { ...reader, userId: viewer }, document.version_id)).toBeNull();
    expect((await readVersion(database.pool, { ...reader, userId: viewer }, third.version_id))!.uses.map((use) => use.use)).toEqual([shown.use]);
    as(viewer);
    expect((await world.ask("file.get", { file_id: document.file_id })).data).toMatchObject({
      version_count: 2, can_manage: false, uses: [{ use: shown.use, can_manage: false }], versions: [{ ordinal: 3 }, { ordinal: 2 }], can_restore: false,
    });
  });

  it("gives a place beside an item the server fetches a file of its own, so that no fetch decides who reads what", async () => {
    const item = await world.add(pdf("v1"), { target: reading("private") });
    await linked(item.use);
    // Both places are the same person's; the second one all of the Project reads.
    const shared = (await addTo(item, reading())).data as FileReceipt, document = (await addTo(item, documents())).data as FileReceipt;
    expect(new Set([item.file_id, shared.file_id, document.file_id]).size).toBe(3);
    expect(await fetched(item.use, pdf("fetched"))).toMatchObject({ fileId: item.file_id, ordinal: 2, newFile: false });
    expect(await exported(document.use)).toEqual(pdf("v1"));
    as(viewer);
    expect((await world.ask("file.get", { file_id: shared.file_id })).data).toMatchObject({ version_count: 1 });
    expect((await world.ask("file.get", { file_id: item.file_id })).status).toBe(404);
  });

  it("takes any type as a document and names a Word file by its type", async () => {
    const notes = await world.add(Buffer.from("plain words"), { target: documents(), name: "notes.md" });
    const listed = async () => (await world.app.inject({ url: `/api/v1/artifacts?project_id=${world.project}&documents_only=true` })).json().items;
    expect(await listed()).toMatchObject([{ id: notes.use.id, title: "notes.md", mime_type: "text/plain", exportable: true }]);
    const exported = await world.app.inject({ url: `/api/v1/artifacts/${notes.use.id}/export?project_id=${world.project}` });
    expect([exported.statusCode, exported.body]).toEqual([200, "plain words"]);
    expect(code(await addTo(notes, reading()))).toEqual([422, "file_type_not_allowed"]);
    await remove(notes.use);
    expect(await listed()).toEqual([]);
    expect((await world.app.inject({ url: `/api/v1/artifacts/${notes.use.id}` })).statusCode).toBe(404);
  });
});

describe("who may put a file where others read it", () => {
  it("lets a reader add only what every reader of the Project already has, and the manager add anything", async () => {
    const document = await world.add(pdf("private"), { target: documents() });
    as(editor);
    expect((await addTo(document, reading())).status).toBe(404);
    // Readable by the editor alone: sharing it on would widen it to the viewer.
    await rows("UPDATE artifacts SET visibility = 'selected_users' WHERE id = $1", [document.use.id]);
    await rows(
      `INSERT INTO content_access_grants (id, space_id, resource_type, resource_id, grantee_user_id, granted_by_user_id, access_level, created_at, updated_at)
       VALUES ($1, $2, 'artifact', $3, $4, $5, 'full', now(), now())`, [randomUUID(), world.space, document.use.id, editor, world.owner]);
    expect(code(await addTo(document, reading()))).toEqual([403, "file_share_not_yours"]);
    const upload = await world.receive(pdf("private"), { target: reading() });
    expect(code(await world.commit(upload, reading(), { kind: "use_existing", use: document.use }))).toEqual([403, "file_share_not_yours"]);
    // For oneself alone it shows nothing to anyone.
    const own = (await addTo(document, reading("private"))).data as FileReceipt;
    expect(own.use.kind).toBe("source_item");
    expect(own.file_id).not.toBe(document.file_id);
    // Not taken out of the Project into one's own Reading: it is read there. Nor through a private copy, also in another Project.
    const elsewhere = (await addTo(own, documents(await projectOf(editor)))).data as FileReceipt;
    for (const file of [document, own, elsewhere]) expect(code(await addTo(file, READING))).toEqual([403, "file_share_not_yours"]);
    as(world.owner);
    expect((await addTo(document, READING)).status).toBe(200);
    as(editor);
    // Everybody reads it already.
    await rows("UPDATE artifacts SET visibility = 'space_shared' WHERE id = $1", [document.use.id]);
    const covered = await addTo(document, reading());
    expect(covered.status).toBe(200);
    expect(await listsWhatOpens()).toBeGreaterThan(0);
    await remove(covered.data.use);
    // Another Project has other readers, one of whom is not in this one.
    const other = await projectOf(editor, [world.member]);
    expect(code(await addTo(document, reading("space_shared", other)))).toEqual([403, "file_share_not_yours"]);
    expect((await addTo(document, documents(other))).status).toBe(200);
    as(world.owner);
    await joinProject(other, world.owner, "member");
    expect((await addTo(document, reading("space_shared", other))).status).toBe(200);
  });

  it("gives whoever does not own it a file of their own, which the owner's later acts and access leave alone", async () => {
    for (const kind of ["document", "reading"] as const) {
      as(world.owner);
      const v1 = pdf(`v1 ${kind}`), item = await world.add(v1, { target: reading() });
      await linked(item.use);
      as(editor);
      const own = (await addTo(item, kind === "document" ? documents() : reading("private"))).data as FileReceipt;
      expect(own.file_id).not.toBe(item.file_id);
      expect(await chargedTo(own)).toEqual({ charged_user_id: editor, blob_id: (await chargedTo(item)).blob_id });

      // The owner keeps it to themselves from now on, and the server fetches a newer version.
      await narrow(item.use);
      const newer = await fetched(item.use, pdf(`v2 ${kind}`)), alone = { spaceId: world.space, userId: editor, includeOversight: false };
      expect(await readVersion(database.pool, alone, newer.versionId)).toBeNull();
      expect((await world.ask("file.get", { file_id: item.file_id })).status).toBe(404);
      expect((await world.ask("file.get", { file_id: own.file_id })).data).toMatchObject({ version_count: 1, can_manage: true });
      expect((await openPath(own.open_path)).rawPayload).toEqual(v1);

      // The owner still adds versions and throws their file away, which nobody else's place keeps.
      as(world.owner);
      const third = await world.add(pdf(`v3 ${kind}`), { target: reading(), resolution: { kind: "new_version", use: item.use } });
      expect(third).toMatchObject({ file_id: item.file_id, ordinal: 3 });
      expect((await remove(item.use)).data).toMatchObject({ file_id: item.file_id, trashed: true });
      as(editor);
      expect((await openPath(own.open_path)).rawPayload).toEqual(v1);
      expect((await remove(own.use)).data).toMatchObject({ trashed: true });
      as(world.owner);
      expect((await restore(item)).data).toEqual({ file_id: item.file_id, uses: [item.use] });
    }
  });

  it("does not take managing as a Project owner for owning, and keeps two places of one person together", async () => {
    as(editor);
    const theirs = await world.add(pdf("theirs"), { target: reading() });
    as(world.owner);
    const own = (await addTo(theirs, documents())).data as FileReceipt;
    expect(own.file_id).not.toBe(theirs.file_id);
    // What they upload for a use that is there gets a file of their own too.
    const upload = await world.receive(pdf("theirs"), { target: documents() });
    const placed = (await world.commit(upload, documents(), { kind: "use_existing", use: theirs.use })).data;
    expect([theirs.file_id, own.file_id]).not.toContain(placed.file_id);
    expect(await chargedTo(placed)).toMatchObject({ charged_user_id: world.owner });
    as(editor);
    expect((await world.add(pdf("theirs 2"), { target: reading(), resolution: { kind: "new_version", use: theirs.use } })).ordinal).toBe(2);
    expect((await addTo(theirs, documents())).data).toMatchObject({ file_id: theirs.file_id, ordinal: 2 });
    as(world.owner);
    expect(await exported(own.use)).toEqual(pdf("theirs"));
  });

  it("keeps a shared place only when every reader of the Project can read it there", async () => {
    const item = await world.add(pdf("shown"), { target: reading() });
    expect((await addTo(item, reading())).data).toMatchObject({ use: item.use });
    await rows("UPDATE source_snapshots SET visibility = 'private' WHERE source_item_id = $1", [item.use.id]);
    const again = (await addTo(item, reading())).data as FileReceipt;
    expect(again.use.id).not.toBe(item.use.id);
    as(viewer);
    expect((await openPath(again.open_path)).statusCode).toBe(200);
    // Another member gets the place that everybody reads.
    as(editor);
    expect((await addTo(again, reading())).data).toMatchObject({ use: again.use });
  });

  it("gives what an upload is committed to with a named place only a place that serves the target", async () => {
    const commit = async (body: string, target: FileTarget, use: FileUseRef) => {
      const answer = await world.commit(await world.receive(pdf(body), { target }), target, { kind: "use_existing", use });
      expect(answer.status, JSON.stringify(answer.error)).toBe(200);
      return answer.data;
    };
    const item = await world.add(pdf("shown"), { target: reading() });
    expect((await commit("shown", reading(), item.use)).use).toEqual(item.use);
    // Shared with the Project: a place that not every reader can open does not serve.
    await rows("UPDATE source_snapshots SET visibility = 'private' WHERE source_item_id = $1", [item.use.id]);
    const shared = await commit("shown", reading(), item.use);
    expect(shared.use).not.toEqual(item.use);
    as(viewer);
    expect((await openPath(shared.open_path)).statusCode).toBe(200);
    // Private in the Project, and a Project document: another member's object is not the person's own.
    as(editor);
    const own = await commit("shown", reading("private"), shared.use);
    expect([own.use, own.file_id]).not.toContainEqual(shared.use);
    expect(own.file_id).not.toBe(shared.file_id);
    as(world.owner);
    const document = await world.add(pdf("document"), { target: documents() });
    expect((await commit("document", documents(), document.use)).use).toEqual(document.use);
    await rows("UPDATE artifacts SET visibility = 'space_shared' WHERE id = $1", [document.use.id]);
    as(editor);
    const theirs = await commit("document", documents(), document.use);
    expect(theirs.use).not.toEqual(document.use);
    expect(await chargedTo(theirs)).toMatchObject({ charged_user_id: editor });
  });

  it("keeps the place the person named when several of their own serve", async () => {
    const first = await world.add(pdf("two places"), { target: documents() });
    const [{ id: second }] = await rows(
      `WITH copy AS (INSERT INTO artifacts (id, space_id, artifact_type, title, export_formats_json, owner_user_id, project_id, visibility, file_version_id, created_at, updated_at)
         SELECT gen_random_uuid()::varchar, space_id, artifact_type, title, export_formats_json, owner_user_id, project_id, visibility, file_version_id, now(), now()
           FROM artifacts WHERE id = $1 RETURNING id, space_id)
       INSERT INTO file_uses (id, space_id, file_id, use_kind, artifact_id, first_ordinal, created_at)
         SELECT gen_random_uuid()::varchar, space_id, $2, 'project_document', id, 1, now() FROM copy RETURNING artifact_id AS id`, [first.use.id, first.file_id]);
    for (const id of [first.use.id, second]) {
      const upload = await world.receive(pdf("two places"), { target: documents() });
      expect((await world.commit(upload, documents(), { kind: "use_existing", use: { kind: "project_document", id } })).data.use.id).toBe(id);
    }
  });

  it("decides taking a file out of a Project with every place it was copied from held still", async () => {
    // Someone who runs another Project copies its file here, and from here into their own Reading.
    const theirs = await projectOf(world.owner);
    await joinProject(theirs, editor, "owner");
    const origin = await world.add(pdf("origin"), { target: documents(theirs) });
    await rows("UPDATE artifacts SET visibility = 'space_shared' WHERE id = $1", [origin.use.id]);
    as(editor);
    const copy = (await addTo(origin, documents())).data as FileReceipt;
    const holder = await database.pool.connect();
    try {
      // The origin's owner narrows it; the copy waits for that and then sees it.
      await holder.query("BEGIN");
      await holder.query("UPDATE artifacts SET visibility = 'private' WHERE id = $1", [origin.use.id]);
      const [racing] = await startInLockOrder(database.pool, [() => addTo(copy, READING)]);
      expect(racing!.settled()).toBe(false);
      await holder.query("COMMIT");
      expect(code(await racing!.outcome)).toEqual([403, "file_share_not_yours"]);
      // Likewise a role that ends.
      await rows("UPDATE artifacts SET visibility = 'space_shared' WHERE id = $1", [origin.use.id]);
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [theirs]);
      await holder.query("UPDATE project_members SET role = 'viewer' WHERE project_id = $1 AND user_id = $2", [theirs, editor]);
      const [again] = await startInLockOrder(database.pool, [() => addTo(copy, READING)]);
      expect(again!.settled()).toBe(false);
      await holder.query("COMMIT");
      expect(code(await again!.outcome)).toEqual([403, "file_share_not_yours"]);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
    await rows("UPDATE project_members SET role = 'owner' WHERE project_id = $1 AND user_id = $2", [theirs, editor]);
    const uses = await rows("DELETE FROM file_uses WHERE file_id = $1 RETURNING *", [origin.file_id]);
    // An origin that no place shows is nobody's to manage.
    expect(code(await addTo(copy, READING))).toEqual([403, "file_share_not_yours"]);
    await rows("INSERT INTO file_uses SELECT * FROM jsonb_populate_recordset(NULL::file_uses, $1::jsonb)", [JSON.stringify(uses)]);
    expect((await addTo(copy, READING)).status).toBe(200);
  });

  it("counts two places as covering the Project when each reader has one of them", async () => {
    const document = await world.add(pdf("both"), { target: documents() }), item = (await addTo(document, reading("private"))).data as FileReceipt;
    expect(item.file_id).toBe(document.file_id);
    await narrow(document.use, [editor]);
    as(editor);
    expect(code(await addTo(document, reading()))).toEqual([403, "file_share_not_yours"]);
    await narrow(item.use, [viewer]);
    expect((await addTo(document, reading())).status).toBe(200);
  });

  it("reads through oversight only when it is asked to", async () => {
    await rows("UPDATE spaces SET oversight_mode = 'content' WHERE id = $1", [world.space]);
    as(editor);
    const document = await world.add(pdf("watched"), { target: documents() }), reader = { spaceId: world.space, userId: world.owner };
    expect(await readVersion(database.pool, { ...reader, includeOversight: false }, document.version_id)).toBeNull();
    expect(await readVersion(database.pool, { ...reader, includeOversight: true }, document.version_id)).toMatchObject({ uses: [{ use: document.use, visibility: "private" }] });
    as(world.owner);
    expect((await addTo(document, documents())).status).toBe(404);
  });

  it("needs Project write access and never reveals a Project or file the person cannot read", async () => {
    const mine = await world.add(pdf("x"));
    as(viewer);
    const theirs = await world.add(pdf("viewer's"));
    expect((await addTo(theirs, documents())).status).toBe(404);
    expect((await addTo(mine, READING)).status).toBe(404);
    expect((await world.act("file.add", { file_id: randomUUID(), target: READING })).status).toBe(404);
    as(world.member);
    expect((await world.ask("file.list", { scope: { project_id: world.project } })).status).toBe(404);
    expect((await world.ask("file.upload.matches", { upload_ids: [randomUUID()], target: documents() })).status).toBe(404);
  });

  it.each(["source_snapshots", "artifacts"])("does not count an item as readable whose %s row is narrower", async (table) => {
    const item = await world.add(pdf("n"), { target: reading() });
    await rows(`UPDATE ${table} SET visibility = 'private' WHERE ${table === "artifacts" ? "file_version_id = $1" : "artifact_id = (SELECT id FROM artifacts WHERE file_version_id = $1)"}`, [item.version_id]);
    as(editor);
    expect((await addTo(item, documents())).status).toBe(404);
    expect(await listsWhatOpens()).toBeGreaterThan(0);
    const site = fileUseSites.get("source_item");
    expect((await site.uncoveredReaders(database.pool, world.space, item.use.id, item.version_id, world.project)).sort()).toEqual([editor, viewer].sort());
  });

  it("neither shows nor counts a version in between that the reader cannot open", async () => {
    const item = await world.add(pdf("1"), { target: reading() }), next = (body: string) => world.add(pdf(body), { target: reading(), resolution: { kind: "new_version", use: item.use } });
    const second = await next("2");
    await next("3");
    await rows("UPDATE artifacts SET visibility = 'private' WHERE file_version_id = $1", [second.version_id]);
    for (const [user, ordinals] of [[world.owner, [3, 2, 1]], [viewer, [3, 1]]] as const) {
      as(user);
      const { data } = await world.ask("file.get", { file_id: item.file_id });
      expect([data.version_count, data.versions.map((version: any) => version.ordinal)]).toEqual([ordinals.length, ordinals]);
      expect((await world.ask("file.list", { scope: { project_id: world.project } })).data.files).toMatchObject([{ version_count: ordinals.length }]);
      expect((await readableVersions(database.pool, { spaceId: world.space, userId: user, includeOversight: false }, item.file_id)).map((version) => version.ordinal)).toEqual(ordinals);
    }
  });

  it("gives a new version only from someone who manages every use, naming those the person can read", async () => {
    const item = await world.add(pdf("v1"), { target: reading() });
    as(editor);
    const upload = await world.receive(pdf("v2"), { target: reading() });
    const refused = await world.commit(upload, reading(), { kind: "new_version", use: item.use });
    expect([refused.status, refused.error.metadata]).toEqual([409, { code: "file_version_not_allowed", uses: [item.use] }]);
    expect((await world.commit(upload, reading())).status).toBe(200);
    // A Project owner may, for another member's item they can read.
    const theirs = await world.add(pdf("theirs"), { target: reading() });
    as(world.owner);
    expect((await world.add(pdf("theirs 2"), { target: reading(), resolution: { kind: "new_version", use: theirs.use } })).ordinal).toBe(2);
    as(viewer);
    expect(code(await remove(theirs.use))).toEqual([403, "file_not_yours"]);
  });

  it("takes only a PDF where a place is in Reading, and does not tell of a place the person cannot read", async () => {
    as(editor);
    const document = await world.add(pdf("both"), { target: documents() });
    await addTo(document, reading("private"));
    const words = (await world.receive(Buffer.from("words"), { target: documents(), name: "words.txt" }));
    expect(code(await world.commit(words, documents(), { kind: "new_version", use: document.use }))).toEqual([422, "file_type_not_allowed"]);
    await rows("UPDATE artifacts SET visibility = 'space_shared' WHERE id = $1", [document.use.id]);
    as(world.owner);
    const theirs = await world.receive(Buffer.from("words"), { target: documents(), name: "words.txt" });
    const refused = await world.commit(theirs, documents(), { kind: "new_version", use: document.use });
    expect([refused.status, refused.error.metadata]).toEqual([409, { code: "file_version_not_allowed", uses: [] }]);
  });

  it("leaves the Project's copy to the Project when the person who added it is gone", async () => {
    as(editor);
    const mine = await world.add(pdf("left behind")), copy = (await addTo(mine, reading())).data as FileReceipt;
    await rows("UPDATE project_members SET status = 'revoked' WHERE user_id = $1", [editor]);
    expect((await openPath(copy.open_path)).statusCode).toBe(404);
    expect((await remove(copy.use)).status).toBe(404);
    expect((await openPath(mine.open_path)).statusCode).toBe(200);
    as(viewer);
    expect((await openPath(copy.open_path)).rawPayload).toEqual(pdf("left behind"));
    as(world.owner);
    expect((await remove(copy.use)).data.trashed).toBe(true);
  });
});

describe("removing and restoring", () => {
  it("keeps the file while another place shows it, and brings back exactly the places of the last removal", async () => {
    const document = await world.add(pdf("two places"), { target: documents() }), item = (await addTo(document, reading())).data as FileReceipt;
    expect((await remove(item.use)).data).toEqual({
      file_id: document.file_id, trashed: false, purge_after: null, kept: [{ kind: "project_document", label: "paper.pdf" }],
    });
    expect((await itemRow(item.use)).deleted_at).not.toBeNull();
    expect((await openPath(item.open_path)).statusCode).toBe(404);
    expect((await openPath(document.open_path)).statusCode).toBe(200);
    expect((await restore(document)).status).toBe(404);
    const last = await remove(document.use);
    expect(last.data.trashed).toBe(true);
    const days = (Date.parse(last.data.purge_after) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
    expect((await openPath(document.open_path)).statusCode).toBe(404);
    expect((await remove(document.use)).status).toBe(404);
    expect((await addTo(document, reading())).status).toBe(404);
    expect((await world.ask("file.list", { scope: { project_id: world.project } })).data.files).toEqual([]);
    expect((await world.ask("file.get", { file_id: document.file_id })).data).toMatchObject({
      uses: [], can_restore: true, trashed_at: expect.any(String), versions: [{ ordinal: 1, open_path: null }],
    });
    as(viewer);
    expect((await world.ask("file.get", { file_id: document.file_id })).status).toBe(404);
    expect((await restore(document)).status).toBe(404);
    as(world.owner);
    expect((await restore(document)).data).toEqual({ file_id: document.file_id, uses: [document.use] });
    expect((await openPath(document.open_path)).statusCode).toBe(200);
    expect((await openPath(item.open_path)).statusCode).toBe(404);
  });

  it("brings a file back only for someone who manages every place it had", async () => {
    const document = await world.add(pdf("shared bin"), { target: documents() }), item = (await addTo(document, reading())).data as FileReceipt;
    await remove(item.use);
    await remove(document.use);
    // As when all places go in one step; one of them is the editor's.
    await rows("UPDATE file_uses SET removed_at = (SELECT trashed_at FROM files WHERE id = $1) WHERE file_id = $1", [document.file_id]);
    await rows("UPDATE source_items SET owner_user_id = $2, created_by_user_id = $2 WHERE id = $1", [item.use.id, editor]);
    as(editor);
    expect(code(await restore(document))).toEqual([403, "file_not_yours"]);
    expect((await world.ask("file.get", { file_id: document.file_id })).status).toBe(404);
    as(viewer);
    expect((await restore(document)).status).toBe(404);
  });

  it("takes an item of its own away with its file and returns it as it was", async () => {
    const item = await world.add(pdf("v1"));
    const second = await world.add(pdf("v2"), { resolution: { kind: "new_version", use: item.use } });
    const before = await itemRow(item.use);
    await remove(item.use);
    expect((await world.app.inject({ url: `/api/v1/reader/documents/source_item/${item.use.id}` })).statusCode).toBe(404);
    expect((await restore(item)).status).toBe(200);
    expect({ ...await itemRow(item.use), updated_at: 0, access_revision: 0 }).toEqual({ ...before, updated_at: 0, access_revision: 0 });
    for (const receipt of [item, second]) expect((await openPath(receipt.open_path)).statusCode).toBe(200);
  });

  it("leaves an item of a connection as a link, lets a later fetch bring a new file, and then refuses the old one", async () => {
    const connection = randomUUID();
    await seedArxivSourceChain(database.pool, { connector: randomUUID(), connection, channel: randomUUID(), space: world.space, owner: world.owner, now: new Date().toISOString() });
    const item = await world.add(pdf("delivered"));
    await rows("UPDATE source_items SET connection_id = $2, source_uri = 'https://example.org/a.pdf' WHERE id = $1", [item.use.id, connection]);
    await rows("UPDATE source_snapshots SET connection_id = $2 WHERE source_item_id = $1", [item.use.id, connection]);
    expect((await remove(item.use)).status).toBe(200);
    expect(await itemRow(item.use)).toMatchObject({ deleted_at: null, raw_artifact_id: null, content_state: "metadata_only" });
    const original = async () => (await world.app.inject({ url: `/api/v1/reader/source-items/${item.use.id}/original` })).json();
    expect(await original()).toMatchObject({ original: null });
    expect((await openPath(item.open_path)).statusCode).toBe(404);
    expect((await restore(item)).status).toBe(200);
    expect(await original()).toMatchObject({ original: { is_current: true } });
    expect(await listsWhatOpens()).toBeGreaterThan(0);

    await remove(item.use);
    const newer = await world.receive(pdf("fetched again"));
    const made = (await world.commit(newer)).data;
    // As a later fetch leaves it: another file at the same item.
    await rows("UPDATE file_uses SET source_item_id = $2 WHERE file_id = $1", [made.file_id, item.use.id]);
    const refused = await restore(item);
    expect([refused.status, refused.error.metadata]).toEqual([409, { code: "file_restore_conflict", use: item.use }]);
  });

  it("names a newer item at the same address instead of restoring over it", async () => {
    const item = await world.add(pdf("a")), address = "https://example.org/paper";
    await rows("UPDATE source_items SET source_uri = $2, canonical_uri = $2 WHERE id = $1", [item.use.id, address]);
    await remove(item.use);
    const again = await world.add(pdf("b"));
    await rows("UPDATE source_items SET source_uri = $2, canonical_uri = $2 WHERE id = $1", [again.use.id, address]);
    const refused = await restore(item);
    expect([refused.status, refused.error.metadata]).toEqual([409, { code: "file_restore_conflict", use: again.use }]);
    expect((await itemRow(item.use)).deleted_at).not.toBeNull();
    await remove(again.use);
    expect((await restore(item)).status).toBe(200);
  });

  it("answers a repeated removal with its first receipt", async () => {
    const item = await world.add(pdf("once")), key = randomUUID();
    const first = await world.act("file.use.remove", { use: item.use }, key);
    expect(await world.act("file.use.remove", { use: item.use }, key)).toEqual(first);
  });
});

describe("finding files", () => {
  it("tells what is already there for this holder only, by content or name", async () => {
    const shared = await world.add(pdf("same"), { target: reading(), name: "Shared.pdf" });
    const hidden = await world.add(pdf("same"), { target: documents(), name: "hidden.pdf" });
    as(editor);
    const own = await world.add(pdf("same"), { name: "own.pdf" });
    const [same, named, neither] = [await world.receive(pdf("same"), { name: "x.pdf" }), await world.receive(pdf("else"), { name: "SHARED.pdf" }), await world.receive(pdf("new"), { name: "n.pdf" })];
    const matches = async (target: FileTarget) => Object.fromEntries((await world.ask("file.upload.matches", { upload_ids: [same, named, neither, randomUUID()], target })).data.uploads
      .map((upload: any) => [upload.upload_id, upload.matches]));
    const inProject = await matches(documents());
    // Someone else's file: the person sees its place and may give it no new version.
    const theirs = { use: shared.use, title: "Shared.pdf", can_version: false,
      uses: [{ use: shared.use, title: "Shared.pdf", visibility: "space_shared", access_level: "full", open_path: shared.open_path, can_manage: false }] };
    expect(inProject[same]).toEqual([{ relation: "same_content", ...theirs }]);
    expect(inProject[named]).toEqual([{ relation: "same_name", ...theirs }]);
    expect(inProject[neither]).toEqual([]);
    expect(Object.keys(inProject)).toHaveLength(4);
    expect((await matches(READING))[same]).toMatchObject([{ relation: "same_content", use: own.use, title: "own.pdf", can_version: true, uses: [{ visibility: "private", can_manage: true }] }]);
    // Nobody else's upload is described.
    as(world.owner);
    expect((await matches(documents()))[same]).toEqual([]);
    await remove(hidden.use);
  });

  it("names every place of a match, and allows a new version only to who manages each, also one they cannot see", async () => {
    const draft = await world.add(pdf("draft"), { target: documents(), name: "draft.pdf" });
    const shown = await addTo(draft, reading()), match = async () => (await world.ask("file.upload.matches",
      { upload_ids: [await world.receive(pdf(randomUUID()), { name: "draft.pdf", target: documents() })], target: documents() })).data.uploads[0].matches;
    expect(await match()).toMatchObject([{ can_version: true, uses: [
      { use: shown.data.use, visibility: "space_shared" }, { use: draft.use, visibility: "private" }] }]);
    as(editor);
    expect(await match()).toMatchObject([{ can_version: false, uses: [{ use: shown.data.use }] }]);
  });

  it("lists a holder's readable files in pages, by type and words", async () => {
    const own = await world.add(pdf("own"), { name: "own.pdf" });
    const visible: string[] = [];
    for (let index = 0; index < 4; index++) visible.push((await world.add(pdf(`p${index}`), { target: reading(), name: `paper ${index}.pdf` })).file_id);
    const text = await world.add(Buffer.from("words"), { target: documents(), name: "Notes.txt" });
    const list = async (input: object = {}) => (await world.ask("file.list", { scope: { project_id: world.project }, ...input })).data;
    expect((await list()).files.map((file: any) => file.file_id)).toEqual([text.file_id, ...[...visible].reverse()]);
    expect((await list({ media: "application/pdf" })).files).toHaveLength(4);
    expect((await list({ media: "text" })).files).toMatchObject([{ file_id: text.file_id, title: "Notes.txt", media_type: "text/plain", can_manage: true, origin: { kind: "upload" } }]);
    expect((await list({ q: "PAPER 2" })).files).toMatchObject([{ file_id: visible[2] }]);
    expect((await world.ask("file.list", { scope: "mine" })).data).toMatchObject({ files: [{ file_id: own.file_id }], next_cursor: null });
    as(viewer);
    expect((await list()).files.map((file: any) => file.file_id)).toEqual([...visible].reverse());
    // Only a place that this server gave out; that it is bound to its list is in fileAgentActionsDb.
    for (const bad of ["nonsense", Buffer.from("2026-02-28 00:00:00.123+00|x").toString("base64url"), Buffer.alloc(108).toString("base64url")]) {
      expect(code(await world.ask("file.list", { scope: "mine", cursor: bad })), bad).toEqual([422, "file_list_cursor"]);
    }
  });

  it("looks at a bounded number of files for a name, those with the same content first", async () => {
    const same = await world.add(pdf("wanted"), { target: reading(), name: "report.pdf" });
    await manyDocuments(same, 40, { fileName: "'report.pdf'", at: "now() + n * interval '1 minute'", blob: "other" });
    const [upload] = [await world.receive(pdf("wanted"), { target: reading(), name: "report.pdf" })];
    const [{ matches }] = (await world.ask("file.upload.matches", { upload_ids: [upload], target: reading() })).data.uploads;
    expect(matches).toHaveLength(10);
    expect(matches[0]).toMatchObject({ relation: "same_content", use: same.use, title: "report.pdf" });
  });

  it("ends a page after 1,000 files that the reader cannot open, and goes on from there", async () => {
    const shown = await world.add(pdf("last"), { target: reading() });
    await rows("UPDATE files SET created_at = now() - interval '30 days' WHERE id = $1", [shown.file_id]);
    await manyDocuments(shown, 1_010, { visibility: "private" });
    as(viewer);
    const page = (await world.ask("file.list", { scope: { project_id: world.project } })).data;
    expect(page).toEqual({ files: [], next_cursor: expect.any(String) });
    expect((await world.ask("file.list", { scope: { project_id: world.project }, cursor: page.next_cursor })).data).toMatchObject({ files: [{ file_id: shown.file_id }], next_cursor: null });
  });

  it("opens the version of a document that is named, from the first one its place shows", async () => {
    const file = await world.add(pdf("one"), { target: documents() });
    const next = await world.add(pdf("two"), { target: documents(), resolution: { kind: "new_version", use: file.use } });
    const other = await world.add(pdf("three"), { target: documents() });
    const open = (route: string, version?: string) => world.app.inject({ url: `/api/v1/artifacts/${file.use.id}/${route}`, query: version ? { version_id: version } : {} });
    for (const route of ["content", "export"]) {
      expect((await open(route)).rawPayload, route).toEqual(pdf("two"));
      expect((await open(route, file.version_id)).rawPayload, route).toEqual(pdf("one"));
      expect((await open(route, other.version_id)).statusCode, route).toBe(404);
    }
    await rows("UPDATE file_uses SET first_ordinal = 2 WHERE file_id = $1", [file.file_id]);
    for (const route of ["content", "export"]) expect([(await open(route, file.version_id)).statusCode, (await open(route, next.version_id)).statusCode], route).toEqual([404, 200]);
  });

  it("serves an older version by its own type, whatever the newest one is", async () => {
    const file = await world.add(pdf("one"), { target: documents(), name: "plan.pdf" });
    const words = await world.add(Buffer.from("PK\u0003\u0004 not a real one \u0000", "latin1"), { target: documents(), name: "plan.docx", resolution: { kind: "new_version", use: file.use } });
    const third = await world.add(Buffer.from("plain"), { target: documents(), name: "plan.txt", resolution: { kind: "new_version", use: file.use } });
    const open = async (route: string, version: string, query = {}) => {
      const answer = await world.app.inject({ url: `/api/v1/artifacts/${file.use.id}/${route}`, query: { version_id: version, ...query } });
      return [answer.statusCode, answer.headers["content-type"]];
    };
    const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    expect(await open("export", file.version_id, { project_id: world.project })).toEqual([200, "application/pdf"]);
    expect(await open("export", words.version_id)).toEqual([200, docx]);
    expect(await open("export", third.version_id)).toEqual([200, "text/plain; charset=utf-8"]);
    // Reading in place is for a PDF; every other version is a download, which this document does not allow.
    await rows("UPDATE artifacts SET exportable = false WHERE id = $1", [file.use.id]);
    expect(await open("content", file.version_id)).toEqual([200, "application/pdf"]);
    for (const version of [words, third]) expect((await open("content", version.version_id))[0]).toBe(404);
    await world.add(pdf("four"), { target: documents(), name: "plan.pdf", resolution: { kind: "new_version", use: file.use } });
    expect((await open("content", words.version_id))[0]).toBe(404);
  });

  it("gives nobody a download of what is only named a PDF when the document may only be looked at", async () => {
    const file = await world.add(Buffer.from([0, 1, 2, 3, 250]), { target: documents(), name: "secret.pdf" });
    const open = async (route: string) => (await world.app.inject({ url: `/api/v1/artifacts/${file.use.id}/${route}` })).statusCode;
    expect(await rows("SELECT mime_type, canonical_format FROM artifacts WHERE id = $1", [file.use.id])).toEqual([{ mime_type: "application/octet-stream", canonical_format: "pdf" }]);
    expect(await open("content")).toBe(200);
    await rows("UPDATE artifacts SET exportable = false WHERE id = $1", [file.use.id]);
    expect(await open("content")).toBe(404);
    // Also when the row says PDF, or when nothing has read the content yet.
    await rows("UPDATE artifacts SET mime_type = 'application/pdf' WHERE id = $1", [file.use.id]);
    expect(await open("content")).toBe(404);
    await rows("UPDATE file_blobs SET verified_at = NULL, sha256 = NULL, byte_size = NULL, media_type = NULL WHERE id = (SELECT blob_id FROM file_versions WHERE id = $1)", [file.version_id]);
    expect(await open("content")).toBe(404);
  });

  it("continues a long list where its page ended", async () => {
    const first = await world.add(pdf("many"), { target: reading() });
    await manyDocuments(first, 60);
    const page = (await world.ask("file.list", { scope: { project_id: world.project } })).data;
    expect(page.files).toHaveLength(50);
    const rest = (await world.ask("file.list", { scope: { project_id: world.project }, cursor: page.next_cursor })).data;
    expect([rest.files.length, rest.next_cursor]).toEqual([11, null]);
    expect(new Set([...page.files, ...rest.files].map((file: any) => file.file_id)).size).toBe(61);
  });
});

describe("a copy into another Space", () => {
  let personal: string;
  beforeEach(async () => {
    if (!database.available) return;
    personal = randomUUID();
    await rows("INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Me', 'personal', now(), now())", [personal]);
    await rows("INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, 'owner', 'active', now(), now())", [randomUUID(), personal, editor]);
    as(editor, personal);
  });
  const ask = (file: FileReceipt, target: FileTarget = reading(), space = world.space, key = randomUUID()) => world.app.inject({
    method: "POST", url: `/api/v1/me/files/${file.file_id}/copies`, payload: { target_space_id: space, target }, headers: { "idempotency-key": key },
  });
  const work = async (upload: string) => {
    const [job] = await rows("SELECT id FROM jobs WHERE job_type = $1 AND payload_json->>'ingest_id' = $2 AND status = 'pending'", [FILE_COPY_JOB, upload]);
    return runCopy(world.config, await claimJobForHandler(database.pool, job.id), new AbortController().signal, lockSourceRetrievalRelease);
  };
  const state = async (upload: string) => (await world.app.inject({ url: `/api/v1/files/uploads/${upload}` })).json();

  it("writes the content again there and gives it to the Project as that person", async () => {
    const bytes = pdf("carried"), mine = await world.add(bytes, { name: "carried.pdf" }), key = randomUUID();
    const begun = await ask(mine, reading(), world.space, key);
    expect(begun.statusCode, begun.body).toBe(200);
    const { data } = begun.json();
    expect(data).toEqual({ upload_id: expect.any(String), target_space_id: world.space, state_path: `/api/v1/files/uploads/${data.upload_id}`, state: "receiving" });
    expect((await ask(mine, reading(), world.space, key)).json().data).toEqual(data);
    // Room on the disk, and none of the quota: the person pays for this content already.
    expect(await rows("SELECT reserved_bytes FROM file_ingests WHERE id = $1", [data.upload_id])).toEqual([{ reserved_bytes: String(bytes.length) }]);
    expect(await storageUsage(database.pool, world.config, editor)).toMatchObject({ usedBytes: bytes.length, reservedBytes: 0, openIngests: 1 });
    expect((await state(data.upload_id)).code ?? "hidden").toBeDefined();
    as(editor);
    expect(await state(data.upload_id)).toMatchObject({ state: "receiving", receipt: null });
    expect(await work(data.upload_id)).toEqual({ state: "committed" });
    const { state: done, receipt } = await state(data.upload_id);
    expect(done).toBe("committed");
    expect((await openPath(receipt.open_path)).rawPayload).toEqual(bytes);
    expect(await rows("SELECT space_id, project_id FROM files WHERE id = $1", [receipt.file_id])).toEqual([{ space_id: world.space, project_id: world.project }]);
    expect(await rows("SELECT origin_kind, origin_version_id, charged_user_id FROM file_versions WHERE id = $1", [receipt.version_id])).toEqual([{ origin_kind: "copy", origin_version_id: null, charged_user_id: editor }]);
    expect((await rows("SELECT intent_json FROM file_ingests WHERE id = $1", [data.upload_id]))[0].intent_json.source).toBeUndefined();
    expect((await rows("SELECT count(DISTINCT space_id)::int AS spaces, count(*)::int AS n FROM file_blobs"))[0]).toEqual({ spaces: 2, n: 2 });
    // Counted once: it is the same content of the same person.
    expect((await storageUsage(database.pool, world.config, editor))).toMatchObject({ usedBytes: bytes.length, reservedBytes: 0 });
    as(viewer);
    expect((await openPath(receipt.open_path)).statusCode).toBe(200);
  });

  it("makes a Project document that no later version at home reaches", async () => {
    const mine = await world.add(pdf("letter"), { name: "letter.pdf" }), { upload_id: upload } = (await ask(mine, documents())).json().data;
    expect(await work(upload)).toEqual({ state: "committed" });
    await world.add(pdf("letter 2"), { resolution: { kind: "new_version", use: mine.use } });
    as(editor);
    const { receipt } = await state(upload);
    expect(receipt.use.kind).toBe("project_document");
    expect((await world.ask("file.get", { file_id: receipt.file_id })).data).toMatchObject({ version_count: 1, uses: [{ visibility: "private" }] });
    expect((await openPath(receipt.open_path)).rawPayload).toEqual(pdf("letter"));
    as(viewer);
    expect((await openPath(receipt.open_path)).statusCode).toBe(404);
  });

  it("asks both rights again when it places the copy", async () => {
    const mine = await world.add(pdf("lost right")), first = (await ask(mine)).json().data.upload_id;
    await rows("UPDATE project_members SET role = 'viewer' WHERE user_id = $1", [editor]);
    expect(await work(first)).toMatchObject({ state: "failed" });
    await rows("UPDATE project_members SET role = 'member' WHERE user_id = $1", [editor]);
    const second = (await ask(mine)).json().data.upload_id;
    await remove(mine.use);
    expect(await work(second)).toEqual({ state: "failed", failure_code: "file_not_found" });
    as(editor);
    expect(await state(second)).toMatchObject({ state: "failed", failure_code: "file_not_found", receipt: null });
    expect(await rows("SELECT DISTINCT reserved_bytes FROM file_ingests WHERE kind = 'copy'")).toEqual([{ reserved_bytes: "0" }]);
    expect(await removeEndedIngests(world.config, database.pool)).toEqual({ removed: 2, failures: [] });
    expect(await rows("SELECT object_key, reserved_bytes FROM file_ingests WHERE kind = 'copy'")).toEqual([{ object_key: null, reserved_bytes: "0" }, { object_key: null, reserved_bytes: "0" }]);
    expect(await rows("SELECT id FROM files WHERE space_id = $1", [world.space])).toEqual([]);
  });

  it("places what an earlier attempt already received", async () => {
    const mine = await world.add(pdf("twice")), upload = (await ask(mine)).json().data.upload_id;
    await rows("CREATE FUNCTION refuse_copy() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'not now'; END $$");
    await rows(`CREATE TRIGGER refuse_copy BEFORE INSERT ON files FOR EACH ROW WHEN (NEW.space_id = '${world.space}') EXECUTE FUNCTION refuse_copy()`);
    try {
      await expect(work(upload)).rejects.toThrow("not now");
    } finally {
      await rows("DROP TRIGGER refuse_copy ON files");
      await rows("DROP FUNCTION refuse_copy");
    }
    expect(await rows("SELECT state FROM file_ingests WHERE id = $1", [upload])).toEqual([{ state: "received" }]);
    await rows("UPDATE jobs SET status = 'pending', claimed_by = NULL WHERE job_type = $1", [FILE_COPY_JOB]);
    expect(await work(upload)).toEqual({ state: "committed" });
  });

  it("takes only the person's own personal file, to a Project of another Space they may write to", async () => {
    const mine = await world.add(pdf("m"));
    expect((await ask(mine, documents(), personal)).json().error.metadata).toEqual({ code: "file_target_same_space" });
    expect((await ask(mine, documents(await projectOf(world.owner)))).statusCode).toBe(404);
    expect((await ask(mine, READING)).statusCode).toBe(422);
    as(editor);
    const project = await world.add(pdf("p"), { target: reading() });
    const team = await world.add(pdf("t"));
    for (const file of [project, team]) expect((await ask(file)).statusCode).toBe(404);
    as(world.owner);
    expect((await ask(mine)).statusCode).toBe(404);
  });
});

describe("what counts, and what happens at once", () => {
  it("charges older versions and the recycle bin, and refuses what no longer fits", async () => {
    await world.close();
    const [one, two, three] = [pdf("1".repeat(400)), pdf("2".repeat(400)), pdf("3".repeat(400))];
    world = await createFileWorld(database, { quotaBytes: one.length * 2 + 10, modules: [artifactsModule, readerModule] });
    as(world.owner);
    const used = async () => (await storageUsage(database.pool, world.config, world.owner)).usedBytes;
    const file = await world.add(one);
    await world.add(two, { resolution: { kind: "new_version", use: file.use } });
    expect(await used()).toBe(one.length + two.length);
    await remove(file.use);
    expect(await used()).toBe(one.length + two.length);
    expect(code(await world.act("file.upload.begin", { file_name: "c.pdf", byte_size: three.length, target: READING }))).toEqual([409, "storage_quota_exceeded"]);
    await restore(file);
    // The same content in a Project costs nothing more; somebody else's does.
    expect((await addTo(file, documents())).status).toBe(200);
    expect(await used()).toBe(one.length + two.length);
    const other = await person("member");
    as(other);
    const theirs = await world.add(three, { target: reading() });
    await world.add(pdf("4".repeat(400)));
    as(world.owner);
    expect(code(await addTo(theirs, documents(await projectOf(world.owner))))).toEqual([409, "storage_quota_exceeded"]);
  });

  it("copies into another Space what fills more than half of the quota, and counts a copy of what somebody else pays for", async () => {
    await world.close();
    const bytes = pdf("5".repeat(600));
    world = await createFileWorld(database, { quotaBytes: bytes.length + 100, modules: [artifactsModule, readerModule] });
    const personal = randomUUID();
    await rows("INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Me', 'personal', now(), now())", [personal]);
    await rows("INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, 'owner', 'active', now(), now())", [randomUUID(), personal, world.owner]);
    as(world.owner, personal);
    const mine = await world.add(bytes);
    const copy = () => world.app.inject({
      method: "POST", url: `/api/v1/me/files/${mine.file_id}/copies`, payload: { target_space_id: world.space, target: documents() }, headers: { "idempotency-key": randomUUID() },
    });
    expect((await copy()).statusCode).toBe(200);
    await rows("UPDATE file_versions SET charged_user_id = $2 WHERE id = $1", [mine.version_id, world.member]);
    // What was reserved before counts from now on too.
    expect(await storageUsage(database.pool, world.config, world.owner)).toMatchObject({ usedBytes: 0, reservedBytes: bytes.length });
    const refused = await copy();
    expect([refused.statusCode, refused.json().error.metadata.code]).toEqual([409, "storage_quota_exceeded"]);
  });

  /** As an original from before files that nothing has read: no hash, size or type. */
  const unread = (file: FileReceipt) => rows(
    `UPDATE file_blobs SET verified_at = NULL, sha256 = NULL, byte_size = NULL, media_type = NULL WHERE id = (SELECT blob_id FROM file_versions WHERE id = $1) RETURNING id`, [file.version_id]);

  it("reads content that nothing has read yet before it is added, outside the command's transaction", async () => {
    const bytes = pdf("unread"), mine = await world.add(bytes);
    await unread(mine);
    const added = (await addTo(mine, reading())).data as FileReceipt;
    expect(await rows("SELECT byte_size, media_type, verified_at IS NOT NULL AS verified FROM file_blobs")).toEqual([{ byte_size: String(bytes.length), media_type: "application/pdf", verified: true }]);
    expect((await openPath(added.open_path)).rawPayload).toEqual(bytes);
    // Storage that is not mounted is told as that, not as bytes that could not be checked.
    const away = await world.add(pdf("away")), marker = join(world.config.rainverHome, "storage", "files", ".rainver-file-store");
    await unread(away);
    await rename(marker, `${marker}.away`);
    expect(code(await addTo(away, reading()))).toEqual([503, "file_store_unavailable"]);
    await rename(`${marker}.away`, marker);
    expect((await addTo(away, reading())).status).toBe(200);
    // Nothing is added of bytes that are gone.
    const lost = await world.add(pdf("lost"));
    await unread(lost);
    const [place] = await rows("SELECT l.id, l.bucket, l.object_key FROM file_blob_locations l JOIN file_versions v ON v.blob_id = l.blob_id WHERE v.id = $1", [lost.version_id]);
    await fileObjectStore(world.config).remove({ bucket: place.bucket, key: place.object_key });
    expect(code(await addTo(lost, reading()))).toEqual([409, "file_missing"]);
    await rows("UPDATE file_blob_locations SET state = 'available' WHERE id = $1", [place.id]);
  });

  it("lets an addition and the merge of its content follow one another in both orders", async () => {
    for (const order of [0, 1]) {
      const known = await world.add(pdf(`merged ${order}`)), mine = await world.add(pdf(`own ${order}`));
      // Two contents that turn out to be the same: the second has the bytes of the first and nobody has read it.
      const [{ id: blob }] = await unread(mine);
      await rows(`UPDATE file_blob_locations SET object_key = object_key || '.old' WHERE blob_id = $1`, [blob]);
      const [{ bucket, object_key: key }] = await rows("SELECT bucket, object_key FROM file_blob_locations WHERE blob_id = $1", [blob]), bytes = pdf(`merged ${order}`);
      await fileObjectStore(world.config).append({ bucket, key }, 0, (async function* () { yield bytes; })(), bytes.length);
      const holder = await database.pool.connect();
      try {
        // Both wait for the file, in this order.
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM files WHERE id = $1 FOR UPDATE", [mine.file_id]);
        const calls: (() => Promise<unknown>)[] = [() => addTo(mine, documents()), () => verifyContent(world.config, database.pool, blob)];
        const racing = await startInLockOrder(database.pool, order ? calls.reverse() : calls);
        await holder.query("COMMIT");
        const answers = await Promise.all(racing.map((call) => call.outcome)), added = (order ? answers[1] : answers[0]) as Awaited<ReturnType<typeof addTo>>;
        expect(added.status, JSON.stringify(added.error)).toBe(200);
        expect((await openPath(added.data.open_path)).rawPayload).toEqual(bytes);
        expect(await rows("SELECT count(DISTINCT blob_id)::int AS n FROM file_versions WHERE id = ANY($1)", [[known.version_id, mine.version_id, added.data.version_id]])).toEqual([{ n: 1 }]);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
      }
    }
  });

  it("lets opposite acts at the two places of a file follow one another", async () => {
    for (const order of [0, 1]) {
      const document = await world.add(pdf(`two ${order}`), { target: documents() }), item = (await addTo(document, reading())).data as FileReceipt;
      const upload = await world.receive(pdf(`next ${order}`), { target: documents() });
      const calls = [() => remove(item.use), () => world.commit(upload, documents(), { kind: "new_version", use: document.use })];
      const answers = await Promise.all((order ? calls.reverse() : calls).map((call) => call()));
      const [removed, committed] = order ? [answers[1]!, answers[0]!] : [answers[0]!, answers[1]!];
      // The one that waited may find the file changed; then nothing of it is done.
      expect([200, 409]).toContain(removed.status);
      expect([200, 409]).toContain(committed.status);
      expect([removed.status, committed.status]).toContain(200);
      expect((await openPath(document.open_path)).statusCode).toBe(200);
      expect(await rows("SELECT count(*)::int AS n FROM file_versions WHERE file_id = $1", [document.file_id])).toEqual([{ n: committed.status === 200 ? 2 : 1 }]);
    }
  });

  it("gives two versions committed at once their own numbers", async () => {
    const file = await world.add(pdf("base"), { target: documents() });
    await addTo(file, reading());
    const uploads = await Promise.all(["a", "b"].map((body) => world.receive(pdf(body), { target: documents() })));
    const answers = await Promise.all(uploads.map((upload) => world.commit(upload, documents(), { kind: "new_version", use: file.use })));
    // Both are placed, or the loser is told to try again and can.
    for (const [index, answer] of answers.entries()) {
      if (answer.status !== 200) {
        expect(answer.error.metadata.code).toBe("operation_conflict");
        expect((await world.commit(uploads[index]!, documents(), { kind: "new_version", use: file.use })).status).toBe(200);
      }
    }
    expect((await rows("SELECT ordinal FROM file_versions WHERE file_id = $1 ORDER BY ordinal", [file.file_id])).map((row) => row.ordinal)).toEqual([1, 2, 3]);
    const latest = (await rows("SELECT id FROM file_versions WHERE file_id = $1 ORDER BY ordinal DESC LIMIT 1", [file.file_id]))[0].id;
    expect(await rows("SELECT file_version_id FROM artifacts WHERE id = $1", [file.use.id])).toEqual([{ file_version_id: latest }]);
    expect(await rows("SELECT a.file_version_id FROM source_items i JOIN artifacts a ON a.id = i.raw_artifact_id")).toEqual([{ file_version_id: latest }]);
  });

  it("lets a removal and a commit at the same file follow one another", async () => {
    for (const order of [0, 1]) {
      const file = await world.add(pdf(`base ${order}`)), upload = await world.receive(pdf(`next ${order}`));
      const calls = [() => remove(file.use), () => world.commit(upload, READING, { kind: "new_version", use: file.use })];
      const [first, second] = await Promise.all((order ? calls.reverse() : calls).map((call) => call()));
      const [removed, committed] = order ? [second!, first!] : [first!, second!];
      // Whoever comes second finds the file changed or gone; nothing is half done (checked after every test).
      expect([200, 404, 409]).toContain(committed.status);
      expect([200, 409]).toContain(removed.status);
      expect([removed.status, committed.status]).toContain(200);
    }
  });
});
