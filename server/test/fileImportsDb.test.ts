import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ServerResponse } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createOutboundGuard, type OutboundGuard } from "@rainver/outbound-guard";
import type { FileTarget } from "@rainver/protocol";
import { importableArtifacts } from "../src/modules/artifacts/fileImport.js";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { FILE_IMPORT_JOB, runImport } from "../src/modules/files/imports.js";
import { ReadingService } from "../src/modules/informationDigest/readingService.js";
import { readableSourceItemsForDocument } from "../src/modules/reader/documentAccess.js";
import { removeEndedIngests } from "../src/modules/files/removals.js";
import { fileReaders } from "../src/modules/files/placement.js";
import { authorizeFileUse, fileUseSites } from "../src/modules/files/useSites.js";
import { fetchLargePdf } from "../src/modules/sources/linkDownload.js";
import { newVersionItemReaders } from "../src/modules/sources/itemFileUses.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { lockSourceRetrievalRelease } from "../src/modules/sources/retrievalReleaseLocks.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { createFileWorld, pdf, READING, type FileWorld } from "./support/fileWorld.js";
import { claimJobForHandler } from "./support/jobClaim.js";
import { rollBackAndRelease, startRacing, waitForBlockedBy } from "./support/lockWait.js";
import { startMockUpstream, type MockUpstream } from "./support/mockUpstream.js";
import { fixtureServerGuard } from "./support/outboundGuard.js";
import { seedSourceConnection } from "./support/sourceConnectionSeed.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** Imports through the operation and its job, with the real owners of Source items, Project documents and Artifacts. */
const database = useTestDatabase(import.meta.filename);
const KIB = 1024;
let world: FileWorld, editor: string, viewer: string, upstream: MockUpstream, answer: (response: ServerResponse) => void;

const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const reading = (visibility: "private" | "space_shared" = "space_shared"): FileTarget => ({ kind: "reading", project_id: world.project, visibility });
const documents = (): FileTarget => ({ kind: "project_document", project_id: world.project });
const code = (result: { status: number; error: any }) => [result.status, result.error?.metadata?.code];
const gives = (body: Buffer, type = "application/pdf") => (response: ServerResponse) => {
  response.writeHead(200, { "content-type": type, "content-length": body.byteLength });
  response.end(body);
};
const link = (path: string, target: FileTarget = READING, title?: string) =>
  world.act("file.import", { from: { url: `${upstream.baseUrl}${path}` }, target, ...(title ? { title } : {}) });
const fromArtifact = (artifact: string, target: FileTarget = READING) => world.act("file.import", { from: { artifact_id: artifact }, target });
const state = async (upload: string) => (await world.app.inject({ url: `/api/v1/files/uploads/${upload}` })).json();
async function work(upload: string, guard: OutboundGuard | null = fixtureServerGuard) {
  const [job] = await rows("SELECT id FROM jobs WHERE job_type = $1 AND payload_json->>'ingest_id' = $2 AND status = 'pending'", [FILE_IMPORT_JOB, upload]);
  return runImport(world.config, await claimJobForHandler(database.pool, job.id), new AbortController().signal, lockSourceRetrievalRelease,
    { fetchLink: fetchLargePdf(guard ?? undefined), artifacts: importableArtifacts });
}
const matches = async (upload: string, target: FileTarget = READING) => (await world.ask("file.upload.matches", { upload_ids: [upload], target })).data.uploads[0].matches;
async function person(role: string): Promise<string> {
  const id = randomUUID();
  await seedSpaceMember(database.pool, { space: world.space, user: id });
  await rows("INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'active', now(), now())",
    [randomUUID(), world.space, world.project, id, role]);
  return id;
}
/** An output of the owner's Task, as a file in Artifact storage. */
async function output(bytes: Buffer | null, { visibility = "private", project = world.project as string | null, exportable = true, title = "report.pdf" } = {}): Promise<string> {
  const id = randomUUID(), path = `${world.space}/${id}.pdf`;
  if (bytes) {
    const file = join(world.config.artifactStorageRoot, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await rows(
    `INSERT INTO artifacts (id, space_id, artifact_type, title, export_formats_json, owner_user_id, project_id, visibility, exportable, storage_path, mime_type, created_at, updated_at)
     VALUES ($1, $2, 'document', $3, '[]', $4, $5, $6, $7, $8, 'application/pdf', now(), now())`,
    [id, world.space, title, world.owner, project, visibility, exportable, path]);
  return id;
}

beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterAll(() => fileUseSites.__resetForTests());
beforeEach(async () => {
  world = await createFileWorld(database, { quotaBytes: 64 * KIB });
  editor = await person("member");
  viewer = await person("viewer");
  world.as(world.owner);
  answer = gives(pdf("linked"));
  upstream = await startMockUpstream((_request, response) => {
    response.setHeader("connection", "close");
    answer(response);
  });
});
afterEach(async () => {
  await upstream.close();
  await world.close();
});

describe("importing from an address", () => {
  it("puts the PDF into Reading under the name of its address, private to the person, and records where it came from", async () => {
    const begun = await link("/papers/A%20study.pdf?download=1");
    expect(begun).toMatchObject({ status: 200, data: { state: "receiving", state_path: `/api/v1/files/uploads/${begun.data.upload_id}` } });
    expect(await state(begun.data.upload_id)).toMatchObject({ state: "receiving", file_name: "A study.pdf", byte_size: null, receipt: null });
    expect(await work(begun.data.upload_id)).toEqual({ state: "committed" });
    const done = await state(begun.data.upload_id);
    expect(done).toMatchObject({ state: "committed", byte_size: pdf("linked").length, receipt: { use: { kind: "source_item" } } });
    expect(await rows("SELECT title, visibility, project_id, source_uri FROM source_items WHERE id = $1", [done.receipt.use.id]))
      .toEqual([{ title: "A study.pdf", visibility: "private", project_id: null, source_uri: null }]);
    expect((await world.ask("file.get", { file_id: done.receipt.file_id })).data.origin)
      .toEqual({ kind: "link", url: `${upstream.baseUrl}/papers/A%20study.pdf?download=1`, run_id: null });
    expect((await world.open(done.receipt.use)).rawPayload).toEqual(pdf("linked"));
  });

  it("puts what was imported or uploaded among all material and not among what is still to read", async () => {
    answer = gives(pdf("by link"));
    await work((await link("/by-link.pdf")).data.upload_id);
    await world.add(pdf("by upload"), { name: "by-upload.pdf" });
    const view = async (view: "all" | "pending") => (await new ReadingService(database.pool)
      .list({ spaceId: world.space, userId: world.owner }, { view }, undefined, { privateLinks: true })).items.map((item) => item.title).sort();
    expect(await view("all")).toEqual(["by-link.pdf", "by-upload.pdf"]);
    expect(await view("pending")).toEqual([]);
  });

  it("takes the person's title and shares with the Project only when the target says so", async () => {
    const [shared, own] = [(await link("/1234.5678", reading(), "A study")).data.upload_id, (await link("/other", reading("private"))).data.upload_id];
    answer = gives(pdf("one"));
    await work(shared);
    answer = gives(pdf("two"));
    await work(own);
    expect(await rows("SELECT title, visibility FROM source_items WHERE project_id = $1 ORDER BY title", [world.project]))
      .toEqual([{ title: "A study", visibility: "space_shared" }, { title: "other.pdf", visibility: "private" }]);
  });

  it("fails by name for what is no PDF or does not fit, and gives the reservation back", async () => {
    answer = gives(Buffer.from("<html></html>"), "text/html");
    const page = (await link("/page")).data.upload_id;
    expect(await work(page)).toEqual({ state: "failed", failure_code: "link_not_pdf" });
    expect(await state(page)).toMatchObject({ state: "failed", failure_code: "link_not_pdf" });
    answer = gives(pdf("x".repeat(70 * KIB)));
    const large = (await link("/large.pdf")).data.upload_id;
    expect(await work(large)).toEqual({ state: "failed", failure_code: "storage_quota_exceeded" });
    expect(await rows("SELECT DISTINCT reserved_bytes FROM file_ingests")).toEqual([{ reserved_bytes: "0" }]);
    expect((await removeEndedIngests(world.config, database.pool)).failures).toEqual([]);
    for (const url of ["ftp://example.test/a.pdf", "javascript:alert(1)", "paper.pdf"]) {
      expect((await world.act("file.import", { from: { url }, target: READING })).status).toBe(422);
    }
  });

  it("leaves what is already there to the person, who may decide in one step for all", async () => {
    const held = await world.add(pdf("linked"), { name: "mine.pdf" }), named = await world.add(pdf("older"), { name: "paper.pdf" });
    const same = (await link("/copy.pdf")).data.upload_id;
    expect(await work(same)).toEqual({ state: "received" });
    answer = gives(pdf("newer"));
    const newer = (await link("/paper.pdf", READING, "Paper")).data.upload_id;
    expect(await work(newer)).toEqual({ state: "received" });
    expect(await matches(same)).toMatchObject([{ relation: "same_content", use: held.use }]);
    expect(await matches(newer)).toMatchObject([{ relation: "same_name", use: named.use, can_version: true }]);
    expect((await world.commit(same, READING, { kind: "use_existing", use: held.use })).data).toMatchObject({ file_id: held.file_id });
    expect((await world.commit(newer, READING, { kind: "new_version", use: named.use })).data).toMatchObject({ file_id: named.file_id, ordinal: 2 });
    expect(await rows("SELECT origin_kind, origin_uri FROM file_versions WHERE file_id = $1 ORDER BY ordinal", [named.file_id]))
      .toEqual([{ origin_kind: "upload", origin_uri: null }, { origin_kind: "link", origin_uri: `${upstream.baseUrl}/paper.pdf` }]);
  });

  it("ends at once for an address the server may not ask, or one that only leads on", async () => {
    const inside = (await link("/inside.pdf")).data.upload_id;
    expect(await work(inside, null)).toEqual({ state: "failed", failure_code: "link_refused" });
    answer = (response) => response.writeHead(302, { location: "/again.pdf" }).end();
    expect(await work((await link("/again.pdf")).data.upload_id)).toEqual({ state: "failed", failure_code: "link_refused" });
  });

  it("ends alike after one attempt for a refused address and for a name that could not be looked up for now", async () => {
    const failing = (failure: string) => createOutboundGuard({ lookup: async () => { throw Object.assign(new Error("lookup"), { code: failure }); }, dnsTimeoutMs: 20 });
    const silent = createOutboundGuard({ lookup: () => new Promise(() => {}), dnsTimeoutMs: 20 });
    const inside = createOutboundGuard({ lookup: async () => [{ address: "10.0.0.8", family: 4 }] });
    const ends = [];
    for (const guard of [inside, failing("ENOTFOUND"), failing("EAI_AGAIN"), silent]) {
      const { upload_id: upload } = (await world.act("file.import", { from: { url: "https://name.test/paper.pdf" }, target: READING })).data;
      const result = await work(upload, guard);
      const { state: shown, failure_code, received_bytes } = await state(upload);
      const [job] = await rows("SELECT attempts, scheduled_at > now() AS later FROM jobs WHERE payload_json->>'ingest_id' = $1", [upload]);
      ends.push({ result, shown, failure_code, received_bytes, job });
    }
    expect(ends[0]).toMatchObject({ result: { state: "failed", failure_code: "link_refused" }, shown: "failed", failure_code: "link_refused", job: { attempts: 1 } });
    for (const end of ends) expect(end).toEqual(ends[0]);
  });

  it("says that an address is a web page also when the person's storage is full", async () => {
    await world.add(pdf("held"));
    await rows("UPDATE file_storage_accounts SET quota_bytes = 1 WHERE user_id = $1", [world.owner]);
    answer = gives(Buffer.from(`<!doctype html>${"text ".repeat(20 * KIB)}`), "text/html");
    expect(await work((await link("/article")).data.upload_id)).toEqual({ state: "failed", failure_code: "link_not_pdf" });
    answer = gives(pdf("no room"));
    expect(await work((await link("/paper.pdf")).data.upload_id)).toEqual({ state: "failed", failure_code: "storage_quota_exceeded" });
  });

  it("keeps the title for a separate file and can be cancelled", async () => {
    await world.add(pdf("linked"), { name: "mine.pdf" });
    const waiting = (await link("/copy.pdf", READING, "Second copy")).data.upload_id;
    await work(waiting);
    const kept = (await world.commit(waiting)).data;
    expect((await rows("SELECT title FROM source_items WHERE id = $1", [kept.use.id]))[0].title).toBe("Second copy");
    const dropped = (await link("/dropped.pdf")).data.upload_id;
    expect((await world.act("file.upload.cancel", { upload_id: dropped })).data.state).toBe("cancelled");
    expect(await work(dropped)).toEqual({ state: "cancelled" });
  });

  it("counts everything a person has unfinished together, up to 100, and stops nothing that is under way", async () => {
    const under = (await link("/under-way.pdf")).data.upload_id;
    await world.begin(10);
    // Imports whose size nobody knows yet reserve nothing.
    await rows(
      `INSERT INTO file_ingests (id, space_id, user_id, kind, file_name, reserved_bytes, received_bytes, state, intent_json, expires_at, created_at, updated_at)
       SELECT gen_random_uuid(), $1, $2, 'link', 'f', 0, 0, 'receiving', $3, now() + interval '1 hour', now(), now() FROM generate_series(1, 98)`,
      [world.space, world.owner, { target: READING }]);
    const artifact = await output(pdf("one more"));
    for (const more of [await link("/one-more.pdf"), await fromArtifact(artifact), await world.act("file.upload.begin", { file_name: "a.pdf", byte_size: 10, target: READING })]) {
      expect(code(more)).toEqual([429, "file_too_many_uploads"]);
    }
    expect(await work(under)).toEqual({ state: "committed" });
    expect((await fromArtifact(artifact)).status).toBe(200);
  });
});

describe("importing from an Artifact", () => {
  it("puts a Task's output into the person's Reading and leaves the Artifact as it is", async () => {
    const artifact = await output(pdf("result"), { title: "Findings" }), begun = await fromArtifact(artifact);
    expect(await state(begun.data.upload_id)).toMatchObject({ file_name: "Findings.pdf", byte_size: pdf("result").length });
    expect(await rows("SELECT reserved_bytes::int AS n FROM file_ingests WHERE id = $1", [begun.data.upload_id])).toEqual([{ n: pdf("result").length }]);
    expect(await work(begun.data.upload_id)).toEqual({ state: "committed" });
    const { receipt } = await state(begun.data.upload_id);
    expect((await world.open(receipt.use)).rawPayload).toEqual(pdf("result"));
    expect((await rows("SELECT origin_kind FROM file_versions WHERE id = $1", [receipt.version_id]))[0]).toEqual({ origin_kind: "run_output" });
    expect((await rows("SELECT file_version_id FROM artifacts WHERE id = $1", [artifact]))[0]).toEqual({ file_version_id: null });
  });

  it("lets others take only what they read, to where it shows nobody more", async () => {
    const hidden = await output(pdf("hidden")), shared = await output(pdf("shared"), { visibility: "space_shared" });
    world.as(editor);
    expect((await fromArtifact(hidden)).status).toBe(404);
    // Out of the Project into their own Reading: the owner's to decide.
    expect(code(await fromArtifact(shared))).toEqual([403, "file_share_not_yours"]);
    for (const target of [reading("private"), reading(), documents()]) expect((await fromArtifact(shared, target)).status).toBe(200);
    // One reader of the Project does not have it.
    const some = await output(pdf("some"));
    await rows("UPDATE artifacts SET visibility = 'selected_users' WHERE id = $1", [some]);
    await rows(
      `INSERT INTO content_access_grants (id, space_id, resource_type, resource_id, grantee_user_id, granted_by_user_id, access_level, created_at, updated_at)
       VALUES ($1, $2, 'artifact', $3, $4, $5, 'full', now(), now())`, [randomUUID(), world.space, some, editor, world.owner]);
    expect(code(await fromArtifact(some, reading()))).toEqual([403, "file_share_not_yours"]);
    expect((await fromArtifact(some, reading("private"))).status).toBe(200);
    world.as(viewer);
    // Only reads the Project.
    expect((await fromArtifact(shared, reading("private"))).status).toBe(404);
  });

  it("asks for the right again when it places the file, and when the person names another place", async () => {
    const shared = await output(pdf("shared"), { visibility: "space_shared" });
    world.as(editor);
    const withdrawn = (await fromArtifact(shared, reading("private"))).data.upload_id;
    await rows("UPDATE artifacts SET visibility = 'private' WHERE id = $1", [shared]);
    expect(await work(withdrawn)).toEqual({ state: "failed", failure_code: "file_not_found" });
    await rows("UPDATE artifacts SET visibility = 'space_shared' WHERE id = $1", [shared]);
    await world.add(pdf("shared"), { target: reading("private"), name: "held.pdf" });
    const waiting = (await fromArtifact(shared, reading("private"))).data.upload_id;
    expect(await work(waiting)).toEqual({ state: "received" });
    expect(code(await world.commit(waiting, READING))).toEqual([403, "file_share_not_yours"]);
    expect((await world.commit(waiting, reading("private"))).status).toBe(200);
  });

  /** An output of the owner's that the editor was given to read in full, and nobody else. */
  async function givenToEditor(bytes: Buffer, title = "report.pdf"): Promise<{ artifact: string; grant: string }> {
    const artifact = await output(bytes, { title }), grant = randomUUID();
    await rows("UPDATE artifacts SET visibility = 'selected_users' WHERE id = $1", [artifact]);
    await rows(
      `INSERT INTO content_access_grants (id, space_id, resource_type, resource_id, grantee_user_id, granted_by_user_id, access_level, created_at, updated_at)
       VALUES ($1, $2, 'artifact', $3, $4, $5, 'full', now(), now())`, [grant, world.space, artifact, editor, world.owner]);
    return { artifact, grant };
  }

  it("makes it a new version only of a file whose every reader has the Artifact already, whatever the target says", async () => {
    world.as(editor);
    const shown = await world.add(pdf("shown"), { target: reading(), name: "shown.pdf" });
    const widened = await world.add(pdf("widened"), { target: documents(), name: "widened.pdf" });
    await rows("UPDATE artifacts SET visibility = 'space_shared' WHERE id = $1", [widened.use.id]);
    const own = await world.add(pdf("own"), { target: reading("private"), name: "own.pdf" });
    const held = async (name: string, target: FileTarget) => {
      const { artifact } = await givenToEditor(pdf(`secret ${name}`), name), upload = (await fromArtifact(artifact, target)).data.upload_id;
      expect(await work(upload)).toEqual({ state: "received" });
      expect(await matches(upload, target)).toMatchObject([{ relation: "same_name", can_version: true }]);
      return { artifact, upload };
    };
    for (const [name, use] of [["shown.pdf", shown.use], ["widened.pdf", widened.use]] as const) for (const target of [reading("private"), documents()]) {
      const { upload } = await held(name, target);
      expect(code(await world.commit(upload, target, { kind: "new_version", use }))).toEqual([403, "file_share_not_yours"]);
      expect(await state(upload)).toMatchObject({ state: "received", receipt: null });
    }
    expect(await rows("SELECT max(ordinal) AS newest FROM file_versions")).toEqual([{ newest: 1 }]);
    // Nobody but the editor reads their own private file.
    const alone = await held("own.pdf", reading("private"));
    expect((await world.commit(alone.upload, reading("private"), { kind: "new_version", use: own.use })).data).toMatchObject({ file_id: own.file_id, ordinal: 2 });
    // Once everybody who reads the file reads the Artifact, nobody learns anything from it.
    const open = await held("shown.pdf", reading("private"));
    await rows("UPDATE artifacts SET visibility = 'space_shared' WHERE id = $1", [open.artifact]);
    expect((await world.commit(open.upload, reading("private"), { kind: "new_version", use: shown.use })).data).toMatchObject({ file_id: shown.file_id, ordinal: 2 });
  });

  it("counts among a file's readers whom the next version of a Source item will reach", async () => {
    world.as(editor);
    const shown = await world.add(pdf("shown"), { target: reading(), name: "shown.pdf" });
    // As after the item alone was opened up: its first capture and the original of it stayed the editor's.
    await rows("UPDATE source_snapshots SET visibility = 'private' WHERE source_item_id = $1", [shown.use.id]);
    await rows("UPDATE artifacts SET visibility = 'private' WHERE file_version_id = $1", [shown.version_id]);
    const { artifact } = await givenToEditor(pdf("secret"), "shown.pdf"), upload = (await fromArtifact(artifact, reading("private"))).data.upload_id;
    expect(await work(upload)).toEqual({ state: "received" });
    expect(code(await world.commit(upload, reading("private"), { kind: "new_version", use: shown.use }))).toEqual([403, "file_share_not_yours"]);
    await rows("UPDATE artifacts SET visibility = 'space_shared' WHERE id = $1", [artifact]);
    const placed = (await world.commit(upload, reading("private"), { kind: "new_version", use: shown.use })).data;
    // The viewer, who could not read the first version, reads this one.
    expect(await Promise.all([shown.version_id, placed.version_id].map(async (version) =>
      !!await authorizeFileUse(database.pool, { spaceId: world.space, userId: viewer, includeOversight: false }, shown.use, version)))).toEqual([false, true]);
  });

  it("names the same readers as asking each person", async () => {
    world.as(editor);
    const item = await world.add(pdf("item"), { target: reading("private"), name: "item.pdf" }), document = await world.add(pdf("document"), { target: documents(), name: "document.pdf" });
    const outsider = randomUUID(), removed = await person("member");
    await seedSpaceMember(database.pool, { space: world.space, user: outsider });
    await rows("UPDATE space_memberships SET status = 'removed' WHERE user_id = $1", [removed]);
    const everybody = [world.owner, world.member, editor, viewer, outsider, removed];
    await rows("UPDATE spaces SET oversight_mode = 'full' WHERE id = $1", [world.space]);
    const tables = { source_item: ["source_items", "source_snapshots", "artifacts"], project_document: ["artifacts"] } as const;
    const seen: number[] = [];
    for (const { use, version_id: version } of [item, document]) for (const [visibility, level, project] of [
      ["private", "full", true], ["space_shared", "full", true], ["space_shared", "summary", true], ["selected_users", "full", true],
      ...(use.kind === "source_item" ? [["space_shared", "full", false], ["selected_users", "full", false]] as const : []),
    ] as const) {
      if (use.kind === "note_attachment") throw new Error("Expected a Reading or Project document fixture");
      const where = { source_items: "id = $3", source_snapshots: "source_item_id = $3", artifacts: use.kind === "source_item" ? `file_version_id = '${version}'` : "id = $3" };
      for (const table of tables[use.kind]) {
        const changed = await rows(`UPDATE ${table} SET visibility = $1, access_level = $2, project_id = $4 WHERE ${where[table]} AND $3::text IS NOT NULL RETURNING id`,
          [visibility, level, use.id, project ? world.project : null]);
        const type = { source_items: "source_item", source_snapshots: "source_snapshot", artifacts: "artifact" }[table];
        for (const [person, granted] of [[viewer, "full"], [world.owner, "summary"]]) await rows(
          `INSERT INTO content_access_grants (id, space_id, resource_type, resource_id, grantee_user_id, granted_by_user_id, access_level, created_at, updated_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, now(), now()) ON CONFLICT (space_id, resource_type, resource_id, grantee_user_id) DO NOTHING`,
          [world.space, type, changed[0].id, person, editor, granted]);
      }
      const asked: string[] = [];
      for (const userId of everybody) if (userId !== removed
        && await authorizeFileUse(database.pool, { spaceId: world.space, userId, includeOversight: false }, use)) asked.push(userId);
      expect(await fileReaders(database.pool, world.space, use), `${use.kind} ${visibility} ${level}`).toEqual(asked.sort());
      seen.push(asked.length);
    }
    // Neither nobody nor everybody each time.
    expect(new Set(seen).size).toBeGreaterThan(2);
  });

  it("names the readers that a connection admits as its gate does, for all items of the file", async () => {
    const item = (await world.add(pdf("delivered"))).use.id, second = (await world.add(pdf("second"), { name: "second.pdf" })).use.id;
    const [feedOwner, listed, stale, subscriber, unsubscribed, before, late, stranger] = await Promise.all(Array.from({ length: 8 }, () => person("viewer"))) as [string, ...string[]];
    // The stored consent still names an owner from before.
    const connection = await seedSourceConnection(database.pool, { spaceId: world.space, ownerUserId: feedOwner, readers: [listed!], consent: { owner_user_id: stale, allow_space_admins: true } });
    await rows("UPDATE source_connections SET visibility = 'space_shared' WHERE id = $1", [connection]);
    const channel = randomUUID();
    await rows(`INSERT INTO source_channels (id, space_id, source_connection_id, created_by_user_id, name, channel_type, status, fetch_frequency, created_at, updated_at)
                VALUES ($1, $2, $3, $4, 'Channel', 'feed', 'active', 'daily', now(), now())`, [channel, world.space, connection, feedOwner]);
    await rows(`INSERT INTO source_channel_user_subscriptions (id, space_id, source_channel_id, user_id, status, created_at, updated_at) VALUES ($1, $2, $3, $4, 'subscribed', now(), now())`,
      [randomUUID(), world.space, channel, subscriber]);
    // The item came at .000700, which the gate reads as .000 of its second.
    await rows(`UPDATE source_items SET visibility = 'space_shared', connection_id = $2, first_seen_at = '2026-05-01T10:00:00.000700Z' WHERE id = $1`, [item, connection]);
    for (const [user, from, to] of [
      [unsubscribed, "2026-05-01T09:00:00Z", "2026-05-01T10:00:00.000500Z"], [before, "2026-05-01T08:00:00Z", "2026-05-01T10:00:00Z"], [late, "2026-05-01T10:00:00.000300Z", "2026-05-01T11:00:00Z"],
    ]) await rows("INSERT INTO source_channel_subscription_windows (id, space_id, source_channel_id, user_id, subscribed_at, unsubscribed_at) VALUES ($1, $2, $3, $4, $5, $6)",
      [randomUUID(), world.space, channel, user, from, to]);
    const named = async (ids: string[]) => (await newVersionItemReaders(database.pool, world.space, ids)).sort();
    const asked = async (ids: string[]) => {
      const readers: string[] = [];
      for (const userId of [world.owner, world.member, editor, viewer, feedOwner, listed!, stale!, subscriber!, unsubscribed!, before!, late!, stranger!]) {
        if ((await readableSourceItemsForDocument(database.pool, { spaceId: world.space, userId }, ids, { includeOversight: false })).length) readers.push(userId);
      }
      return readers.sort();
    };
    const admitted = [feedOwner, listed!, subscriber!, unsubscribed!].sort();
    expect(await asked([item])).toEqual(admitted);
    expect(await named([item])).toEqual(admitted);
    // Any one of the places is enough.
    expect(await asked([item, second])).toEqual([...admitted, world.owner].sort());
    expect(await named([item, second])).toEqual(await asked([item, second]));
    await rows("UPDATE source_connections SET status = 'archived' WHERE id = $1", [connection]);
    expect([await asked([item]), await named([item])]).toEqual([[], []]);
  });

  it("counts a person with a grant on an item shared in summary, though the new version will not be theirs", async () => {
    world.as(editor);
    const item = await world.add(pdf("summary"), { target: reading(), name: "summary.pdf" });
    await rows("UPDATE source_items SET access_level = 'summary' WHERE id = $1", [item.use.id]);
    await rows(`INSERT INTO content_access_grants (id, space_id, resource_type, resource_id, grantee_user_id, granted_by_user_id, access_level, created_at, updated_at)
                VALUES (gen_random_uuid(), $1, 'source_item', $2, $3, $4, 'full', now(), now())`, [world.space, item.use.id, viewer, editor]);
    expect(await fileReaders(database.pool, world.space, item.use)).toContain(viewer);
    const next = await world.add(pdf("summary 2"), { target: reading(), name: "summary.pdf", resolution: { kind: "new_version", use: item.use } });
    expect(await authorizeFileUse(database.pool, { spaceId: world.space, userId: viewer, includeOversight: false }, item.use, next.version_id)).toBeNull();
  });

  it("decides in its job under locks on everything that says who reads the Artifact", async () => {
    world.as(editor);
    const artifact = await output(pdf("given"));
    await rows("UPDATE artifacts SET visibility = 'selected_users' WHERE id = $1", [artifact]);
    const [grant] = (await rows(
      `INSERT INTO content_access_grants (id, space_id, resource_type, resource_id, grantee_user_id, granted_by_user_id, access_level, created_at, updated_at)
       SELECT gen_random_uuid(), $1, 'artifact', $2, grantee, $3, 'full', now(), now() FROM unnest($4::varchar[]) AS grantee RETURNING id, grantee_user_id`,
      [world.space, artifact, world.owner, [editor, viewer]])).filter((each) => each.grantee_user_id === viewer);
    // As the access settings write: the Artifact held, then what it says or a grant on it, here another reader's.
    for (const [withdraw, failure] of [
      [`UPDATE content_access_grants SET revoked_at = now() WHERE id = '${grant.id}'`, "file_share_not_yours"],
      [`UPDATE artifacts SET visibility = 'private' WHERE id = '${artifact}'`, "file_not_found"],
    ] as const) {
      const upload = (await fromArtifact(artifact, reading())).data.upload_id, holder = await database.pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM artifacts WHERE id = $1 FOR UPDATE", [artifact]);
        const { rows: [{ pid }] } = await holder.query("SELECT pg_backend_pid() AS pid");
        const racing = startRacing(work(upload));
        await waitForBlockedBy(database.pool, pid, racing);
        // The job holds nothing yet that comes after the Artifact.
        await holder.query("SELECT id FROM file_ingests WHERE id = $1 FOR UPDATE NOWAIT", [upload]);
        await holder.query(withdraw);
        await holder.query("COMMIT");
        expect(await racing.outcome).toEqual({ state: "failed", failure_code: failure });
      } finally {
        await rollBackAndRelease(holder);
      }
      await rows("UPDATE content_access_grants SET revoked_at = NULL WHERE id = $1", [grant.id]);
    }
    expect(await rows("SELECT id FROM file_versions")).toEqual([]);
  });

  it("waits for whoever changes who reads the Artifact before it holds the file", async () => {
    world.as(editor);
    const own = await world.add(pdf("own"), { target: reading("private"), name: "own.pdf" });
    const { artifact, grant } = await givenToEditor(pdf("given"), "own.pdf"), target = reading("private");
    const upload = (await fromArtifact(artifact, target)).data.upload_id;
    expect(await work(upload)).toEqual({ state: "received" });
    // As the access settings write: the Artifact, or a grant on it, which the commit then finds changed.
    for (const [table, id, withdraw, give, answer] of [
      ["artifacts", artifact, "visibility = 'private'", "visibility = 'selected_users'", [404, undefined]],
      ["content_access_grants", grant, "revoked_at = now()", "revoked_at = NULL", [409, "operation_conflict"]],
    ] as const) {
      const holder = await database.pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
        const { rows: [{ pid }] } = await holder.query("SELECT pg_backend_pid() AS pid");
        const racing = startRacing(world.commit(upload, target, { kind: "new_version", use: own.use }));
        await waitForBlockedBy(database.pool, pid, racing);
        // The other way round, this writer and the commit would wait for each other.
        await holder.query("SELECT id FROM files WHERE id = $1 FOR UPDATE NOWAIT", [own.file_id]);
        await holder.query(`UPDATE ${table} SET ${withdraw} WHERE id = $1`, [id]);
        await holder.query("COMMIT");
        expect(code(await racing.outcome)).toEqual(answer);
      } finally {
        await rollBackAndRelease(holder);
      }
      await rows(`UPDATE ${table} SET ${give} WHERE id = $1`, [id]);
    }
    expect((await world.commit(upload, target, { kind: "new_version", use: own.use })).data).toMatchObject({ file_id: own.file_id, ordinal: 2 });
  });

  it("refuses by name what has no file of its own to give", async () => {
    const file = await world.add(pdf("document"), { target: documents(), name: "document.pdf" });
    expect(code(await fromArtifact(file.use.id))).toEqual([422, "artifact_is_file"]);
    expect(code(await fromArtifact(await output(pdf("view"), { exportable: false })))).toEqual([403, "artifact_not_exportable"]);
    expect(code(await fromArtifact(await output(null)))).toEqual([409, "file_missing"]);
    expect(code(await fromArtifact(await output(pdf("x".repeat(70 * KIB)))))).toEqual([409, "storage_quota_exceeded"]);
    const inline = await output(null);
    await rows("UPDATE artifacts SET storage_path = NULL, content = 'text' WHERE id = $1", [inline]);
    expect(code(await fromArtifact(inline))).toEqual([422, "artifact_without_file"]);
    const gone = await output(pdf("gone")), begun = (await fromArtifact(gone)).data.upload_id;
    await rm(join(world.config.artifactStorageRoot, world.space, `${gone}.pdf`));
    expect(await work(begun)).toEqual({ state: "failed", failure_code: "file_missing" });
  });
});
