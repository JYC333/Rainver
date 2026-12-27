import { randomUUID } from "node:crypto";
import { access, mkdir, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { artifactsModule } from "../src/modules/artifacts/index.js";
import { __setArtifactIdentityForTests } from "../src/modules/artifacts/routes.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { verifyContent } from "../src/modules/files/contentVerification.js";
import { sweepObjects } from "../src/modules/files/removals.js";
import { authorizeFileUse } from "../src/modules/files/useSites.js";
import { readerModule } from "../src/modules/reader/routeModule.js";
import { admitToCapture, registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { pdf, SAFE_HEADERS, sha256 } from "./support/fileWorld.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { resetTables } from "./support/resetTables.js";
import { savedOriginals, type SavedOriginals } from "./support/savedOriginals.js";
import { useTestDatabase } from "./support/testDatabase.js";

const database = useTestDatabase(import.meta.filename);
let world: SavedOriginals, app: FastifyInstance;

beforeEach(async () => {
  await resetTables(database.pool, ["spaces", "users"], { cascade: true });
  world = await savedOriginals(database);
  await world.seedPeople();
  registerSourceItemFiles();
  registerProjectDocumentFiles();
  app = buildModuleServer(world.config, [readerModule, artifactsModule]);
});
afterEach(async () => {
  __setAuthIdentityForTests(null);
  __setArtifactIdentityForTests(null);
  await app.close();
  await world.close();
});

const get = (path: string, { user = world.owner, method = "GET" as "GET" | "HEAD", headers = {} } = {}) => {
  __setAuthIdentityForTests({ spaceId: world.space, userId: user });
  __setArtifactIdentityForTests({ spaceId: world.space, userId: user });
  return app.inject({ method, url: `/api/v1${path}`, headers });
};
const snapshotOf = async (artifact: string) => (await world.rows("SELECT id FROM source_snapshots WHERE artifact_id = $1", [artifact]))[0].id as string;
const captured = async (item: string, artifact: string) => `/reader/source-items/${item}/original/${await snapshotOf(artifact)}/content`;
const versionOf = async (artifact: string) => (await world.rows("SELECT file_version_id FROM artifacts WHERE id = $1", [artifact]))[0].file_version_id as string;
const document = async (bytes: Buffer) => {
  const path = `documents/${world.space}/${randomUUID()}.pdf`;
  await world.put(path, bytes);
  return { id: await world.artifact(path, { type: "project_document", project: world.project }), path };
};

async function joinProject(): Promise<string> {
  const id = randomUUID();
  await world.db.query(
    `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, $4, 'member', 'active', now(), now())`,
    [id, world.space, world.project, world.member]);
  return id;
}

it("opens what the build before files saved through its old route, before and after it is joined, a part of it too", async () => {
  const paper = pdf("a saved paper"), brief = pdf("a project brief");
  const item = await world.item(), saved = await world.savedPdf(item, paper), { id: doc } = await document(brief);
  const routes: [string, Buffer][] = [[await captured(item, saved.artifact), paper], [`/artifacts/${doc}/content`, brief], [`/artifacts/${saved.artifact}/content`, paper]];
  for (const [route, bytes] of routes) expect((await get(route)).rawPayload, route).toEqual(bytes);

  await world.joinAll();
  for (const [route, bytes] of routes) {
    const whole = await get(route);
    expect(whole.statusCode, route).toBe(200);
    expect(whole.rawPayload).toEqual(bytes);
    expect(whole.headers).toMatchObject({ ...SAFE_HEADERS, "content-type": "application/pdf", "accept-ranges": "bytes" });
    const part = await get(route, { headers: { range: "bytes=5-9" } });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 5-9/${bytes.byteLength}`);
    expect(part.rawPayload).toEqual(bytes.subarray(5, 10));
    const head = await get(route, { method: "HEAD" });
    expect([head.statusCode, head.headers["content-length"], head.rawPayload.byteLength]).toEqual([200, String(bytes.byteLength), 0]);
    expect((await get(route, { headers: { range: `bytes=${bytes.byteLength}-` } })).statusCode).toBe(416);
  }
});

it("says of a joined original that it is missing or damaged", async () => {
  for (const [spoil, status] of [
    [async (path: string) => unlink(join(world.config.artifactStorageRoot, path)), 410],
    [async (path: string) => world.put(path, Buffer.from("overwritten with something else")), 422],
  ] as const) {
    const item = await world.item(), saved = await world.savedPdf(item, pdf("one")), doc = await document(pdf("two"));
    await world.joinAll();
    await spoil(saved.path);
    await spoil(doc.path);
    // Known only once the bytes were read for the first time.
    for (const joined of [saved, { artifact: doc.id, path: doc.path }]) await verifyContent(world.config, world.db, (await world.blobOf(joined)).id);
    expect((await get(await captured(item, saved.artifact))).statusCode).toBe(status);
    expect((await get(`/artifacts/${doc.id}/content`)).statusCode).toBe(status);
  }
});

it("opens both of two originals that turned out to be the same, from the one copy that stays", async () => {
  const bytes = pdf("the same paper"), first = await world.item(), second = await world.item();
  const one = await world.savedPdf(first, bytes), two = await world.savedPdf(second, bytes);
  await world.joinAll();
  for (const saved of [one, two]) await verifyContent(world.config, world.db, (await world.blobOf(saved)).id);
  expect(await world.rows("SELECT DISTINCT blob_id FROM file_versions")).toHaveLength(1);
  await world.db.query("UPDATE file_blob_locations SET delete_after = now() WHERE state = 'deleting'");
  expect(await sweepObjects(world.config, world.db)).toMatchObject({ removed: 1, kept: 0, failures: [] });
  await expect(access(join(world.config.artifactStorageRoot, two.path))).rejects.toMatchObject({ code: "ENOENT" });
  for (const [item, saved] of [[first, one], [second, two]] as const) expect((await get(await captured(item, saved.artifact))).rawPayload).toEqual(bytes);
});

it("reads through both sites with a Space owner's oversight, and without it as that person alone", async () => {
  const item = await world.item({ owner: world.member }), saved = await world.savedPdf(item, pdf("a member's paper")), doc = await document(pdf("a member's brief"));
  await world.db.query("UPDATE artifacts SET owner_user_id = $1, visibility = 'private'", [world.member]);
  await joinProject();
  await world.joinAll();
  const uses = [[{ kind: "source_item", id: item }, await versionOf(saved.artifact)], [{ kind: "project_document", id: doc.id }, await versionOf(doc.id)]] as const;
  const read = async (userId: string, includeOversight: boolean) => Promise.all(uses.map(async ([use, version]) =>
    (await authorizeFileUse(world.db, { spaceId: world.space, userId, includeOversight }, use, version)) !== null));
  expect(await read(world.member, false)).toEqual([true, true]);
  expect(await read(world.owner, true)).toEqual([false, false]);
  await world.db.query("UPDATE spaces SET oversight_mode = 'content' WHERE id = $1", [world.space]);
  expect(await read(world.owner, true)).toEqual([true, true]);
  expect(await read(world.owner, false)).toEqual([false, false]);
  // The person's own routes keep the oversight they had.
  expect((await get(await captured(item, saved.artifact))).statusCode).toBe(200);
  expect((await get(`/artifacts/${doc.id}/content`)).statusCode).toBe(200);
});

it("takes the proof that somebody was let in to a capture for that person only, whatever becomes of the object that named them", async () => {
  const item = await world.item(), saved = await world.savedPdf(item, pdf("one's own"));
  await world.joinAll();
  const use = { kind: "source_item", id: item } as const, version = await versionOf(saved.artifact), snapshot = await snapshotOf(saved.artifact);
  const reader = { spaceId: world.space, userId: world.owner, includeOversight: true }, asked = { ...reader };
  const proof = await admitToCapture(world.db, asked, item, snapshot);
  expect(await authorizeFileUse(world.db, reader, use, version, proof)).not.toBeNull();
  asked.userId = world.member;
  expect(await authorizeFileUse(world.db, asked, use, version, proof)).toBeNull();
  // Neither does the object count that is changed while the gates are asked.
  const later = { ...reader }, asking = admitToCapture(world.db, later, item, snapshot);
  later.userId = world.member;
  expect(await authorizeFileUse(world.db, later, use, version, await asking)).toBeNull();
});

it("finds no version from before the use, nor one of a file the item no longer shows", async () => {
  const item = await world.item(), old = await world.savedPdf(item, pdf("first")), now = await world.savedPdf(item, pdf("second"));
  await world.joinAll();
  expect((await get(await captured(item, old.artifact))).statusCode).toBe(200);
  await world.db.query("UPDATE artifacts SET exportable = true WHERE id = ANY($1)", [[old.artifact, now.artifact]]);
  const routes = async (artifact: string) => [
    await captured(item, artifact), `/artifacts/${artifact}/content`, `/artifacts/${artifact}/export`,
    `/reader/source-items/${item}/original?snapshot_id=${await snapshotOf(artifact)}`,
  ];
  const statuses = async (artifact: string) => {
    const answers: number[] = [];
    for (const route of await routes(artifact)) answers.push((await get(route)).statusCode);
    return answers;
  };
  await world.db.query("UPDATE file_uses SET first_ordinal = 2 WHERE source_item_id = $1", [item]);
  expect((await statuses(old.artifact)).slice(0, 3)).toEqual([404, 404, 404]);
  expect(await statuses(now.artifact)).toEqual([200, 200, 200, 200]);
  await world.db.query("UPDATE file_uses SET removed_at = now() WHERE source_item_id = $1", [item]);
  expect((await statuses(now.artifact)).slice(0, 3)).toEqual([404, 404, 404]);
});

it("reads an original that could not join only for who reads its item, and behind no link", async () => {
  const bytes = pdf("one capture of two items"), saved = await world.savedPdf(await world.item({ owner: world.member }), bytes), second = await world.item({ owner: world.member });
  await world.capture(second, saved.artifact, sha256(bytes));
  await world.joinAll();
  expect(await versionOf(saved.artifact)).toBeNull();
  const routes = [`/reader/source-items/${second}/original/${(await world.rows("SELECT id FROM source_snapshots WHERE source_item_id = $1", [second]))[0].id}/content`,
    `/artifacts/${saved.artifact}/content`, `/artifacts/${saved.artifact}/export`];
  await world.db.query("UPDATE artifacts SET visibility = 'space_shared', exportable = true WHERE id = $1", [saved.artifact]);
  const statuses = async (user: typeof world.owner) => {
    const answers: number[] = [];
    for (const route of routes) answers.push((await get(route, { user })).statusCode);
    return answers;
  };
  for (const route of routes) expect((await get(route, { user: world.member })).rawPayload, route).toEqual(bytes);
  expect((await get(routes[1]!, { user: world.member })).headers).toMatchObject({ ...SAFE_HEADERS, "content-disposition": expect.stringMatching(/^inline;/) });
  // The Artifact alone would be readable to the whole Space.
  expect(await statuses(world.owner)).toEqual([404, 404, 404]);

  const root = world.config.artifactStorageRoot, path = join(root, saved.path), outside = join(world.config.rainverHome, "outside");
  await mkdir(outside);
  await writeFile(join(outside, basename(path)), bytes);
  await unlink(path);
  await symlink(join(outside, basename(path)), path);
  expect(await statuses(world.member)).toEqual([410, 410, 410]);
  await rename(join(root, world.space), join(root, "moved"));
  await symlink(outside, join(root, world.space));
  expect(await statuses(world.member)).toEqual([410, 410, 410]);
});

it("shows a page of a site only as text and only when asked, whatever the row calls it", async () => {
  const item = await world.item(), page = await world.savedPdf(item, Buffer.from("<html><script>alert(1)</script>"), null);
  await world.joinAll();
  const content = `/artifacts/${page.artifact}/content`, source = await captured(item, page.artifact), text = { ...SAFE_HEADERS, "content-type": "text/plain; charset=utf-8" };
  const shown = await get(`${content}?disposition=inline`);
  expect(shown.headers).toMatchObject(text);
  expect(shown.headers["content-disposition"]).toMatch(/^inline;/);
  // Without being asked it is a download, which this Artifact does not allow.
  expect((await get(content)).statusCode).toBe(404);
  await world.db.query("UPDATE artifacts SET exportable = true WHERE id = $1", [page.artifact]);
  for (const route of [source, content]) {
    const { headers } = await get(route);
    expect(headers).toMatchObject(text);
    expect(headers["content-disposition"]).toMatch(/^attachment;/);
  }
});

it("closes a Project's document to a member who left it", async () => {
  const doc = await document(pdf("for the Project"));
  await world.db.query("UPDATE artifacts SET visibility = 'space_shared' WHERE id = $1", [doc.id]);
  const member = await joinProject();
  await world.joinAll();
  const route = `/artifacts/${doc.id}/content?project_id=${world.project}`;
  expect((await get(route, { user: world.member })).statusCode).toBe(200);
  await world.db.query("DELETE FROM project_members WHERE id = $1", [member]);
  expect((await get(route, { user: world.member })).statusCode).toBe(404);
});

it("records one read of an Artifact's file in ten minutes, however many parts are asked for", async () => {
  // An owner's own reads are not recorded.
  const doc = await document(pdf("read in parts")), user = world.member;
  await joinProject();
  await world.db.query("UPDATE artifacts SET visibility = 'space_shared' WHERE id = $1", [doc.id]);
  await world.joinAll();
  const route = `/artifacts/${doc.id}/content`;
  const reads = async () => (await world.rows("SELECT id FROM content_access_logs WHERE resource_id = $1", [doc.id])).length;
  for (const range of ["bytes=0-3", "bytes=4-7", "bytes=8-9"]) expect((await get(route, { user, headers: { range } })).statusCode).toBe(206);
  expect(await reads()).toBe(1);
  await world.db.query("UPDATE content_access_logs SET accessed_at = accessed_at - interval '11 minutes'");
  await get(route, { user });
  expect(await reads()).toBe(2);
});
