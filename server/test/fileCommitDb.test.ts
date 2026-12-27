import { randomUUID } from "node:crypto";
import { readFile, rm, truncate } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileReceipt, FileTarget } from "@rainver/protocol";
import { withTransaction } from "../src/db/tx.js";
import { storageUsage } from "../src/modules/files/admission.js";
import { enterLockRank, lockForWrite } from "../src/modules/files/locks.js";
import { __setFileObjectStoreForTests, fileObjectStore, type FileObjectStore } from "../src/modules/files/store/index.js";
import { authorizedVersion, authorizeFileUse, fileUseSites, type AuthorizedFileUse } from "../src/modules/files/useSites.js";
import { lockSourceRetrievalRelease } from "../src/modules/sources/retrievalReleaseLocks.js";
import { createFileWorld, pdf, READING, SAFE_HEADERS, sha256, useTestSites, type FileWorld } from "./support/fileWorld.js";
import { rollBackAndRelease, startInLockOrder, waitForLockWaiter } from "./support/lockWait.js";
import { useTestDatabase } from "./support/testDatabase.js";

const database = useTestDatabase(import.meta.filename, { max: 8 });
let world: FileWorld;

beforeAll(useTestSites);
beforeEach(async () => { if (database.available) world = await createFileWorld(database); });
afterEach(async () => {
  vi.restoreAllMocks();
  __setFileObjectStoreForTests(null);
  if (!database.available) return;
  // Whatever a test did: every live version still has a good copy, and usage is what the rows add up to.
  const orphaned = await database.pool.query(
    `SELECT v.id FROM file_versions v WHERE v.purged_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM file_blob_locations l WHERE l.blob_id = v.blob_id AND l.state = 'available')`);
  expect(orphaned.rows).toEqual([]);
  for (const person of [world.owner, world.member]) {
    const live = (await database.pool.query<{ sha256: string; byte_size: string }>(
      "SELECT b.sha256, b.byte_size FROM file_versions v JOIN file_blobs b ON b.id = v.blob_id WHERE v.charged_user_id = $1 AND v.purged_at IS NULL", [person])).rows;
    const fresh = [...new Map(live.map((row) => [row.sha256, Number(row.byte_size)])).values()].reduce((sum, size) => sum + size, 0);
    expect((await storageUsage(database.pool, world.config, person)).usedBytes).toBe(fresh);
  }
  await world.close();
});

const documents = (): FileTarget => ({ kind: "project_document", project_id: world.project });
const projectReading = (visibility: "private" | "space_shared" = "space_shared"): FileTarget => ({ kind: "reading", project_id: world.project, visibility });
const locations = (receipt: FileReceipt) => locationsOf(receipt.version_id);
const locationsOf = async (versionId: string) => (await database.pool.query(
  `SELECT l.id, l.state, l.object_key, l.delete_after FROM file_versions v JOIN file_blob_locations l ON l.blob_id = v.blob_id
    WHERE v.id = $1 ORDER BY l.created_at`, [versionId])).rows;
const objectPath = (key: string) => join(world.config.rainverHome, "storage", "files", key);

describe("commit", () => {
  it("gives an upload its place once and returns the same receipt on replay", async () => {
    const bytes = pdf("one"), id = await world.receive(bytes, { name: "论文.pdf" }), key = randomUUID();
    const committed = await world.commit(id, READING, { kind: "new_file" }, key);
    expect(committed.data).toMatchObject({ ordinal: 1, use: { kind: "source_item" }, open_path: expect.stringContaining(committed.data.version_id) });
    expect((await world.commit(id, READING, { kind: "new_file" }, key)).data).toEqual(committed.data);
    const again = await world.commit(id);
    expect([again.status, again.error.metadata]).toEqual([409, { code: "file_upload_not_ready", state: "committed" }]);

    const file = (await database.pool.query("SELECT * FROM files")).rows;
    expect(file).toHaveLength(1);
    expect(file[0]).toMatchObject({ id: committed.data.file_id, holder_user_id: world.owner, project_id: null, trashed_at: null });
    const version = (await database.pool.query("SELECT v.*, b.sha256, b.media_type FROM file_versions v JOIN file_blobs b ON b.id = v.blob_id")).rows;
    expect(version).toHaveLength(1);
    expect(version[0]).toMatchObject({ file_name: "论文.pdf", charged_user_id: world.owner, origin_kind: "upload", sha256: sha256(bytes), media_type: "application/pdf" });
    expect((await database.pool.query("SELECT state, object_key, reserved_bytes FROM file_ingests")).rows)
      .toEqual([{ state: "committed", object_key: null, reserved_bytes: "0" }]);
    expect(await locations(committed.data)).toMatchObject([{ state: "available", delete_after: null }]);
    expect((await world.open(committed.data.use)).rawPayload).toEqual(bytes);
  });

  it("does not show a replayed receipt to a person who can no longer open the file", async () => {
    const id = await world.receive(pdf()), key = randomUUID(), { data } = await world.commit(id, READING, { kind: "new_file" }, key);
    await database.pool.query("UPDATE source_items SET owner_user_id = $2 WHERE id = $1", [data.use.id, world.member]);
    expect((await world.commit(id, READING, { kind: "new_file" }, key)).status).toBe(404);
    expect((await world.app.inject({ url: `/api/v1/files/uploads/${id}` })).json()).toMatchObject({ state: "committed", receipt: null });
  });

  it("waits for verification and refuses an upload that has ended", async () => {
    const id = await world.begin(5);
    expect((await world.commit(id)).error.metadata).toEqual({ code: "file_upload_not_ready", state: "receiving" });
    await world.act("file.upload.cancel", { upload_id: id });
    expect((await world.commit(id)).status).toBe(404);
  });

  it("keeps an upload whose type does not suit its place, so another place can take it", async () => {
    const bytes = Buffer.from("plain notes\n"), id = await world.receive(bytes, { name: "notes.txt" });
    const refused = await world.commit(id);
    expect([refused.status, refused.error.metadata]).toEqual([422, { code: "file_type_not_allowed", media_type: "text/plain" }]);
    const receipt = (await world.commit(id, documents())).data;
    expect((await world.open(receipt.use)).rawPayload).toEqual(bytes);
    expect((await database.pool.query("SELECT holder_user_id, project_id FROM files")).rows).toEqual([{ holder_user_id: null, project_id: world.project }]);
  });

  it("decides the place again when it commits", async () => {
    const id = await world.receive(pdf(), { target: projectReading() });
    await database.pool.query("UPDATE projects SET status = 'archived' WHERE id = $1", [world.project]);
    expect((await world.commit(id, projectReading())).status).toBe(409);
    await database.pool.query("UPDATE projects SET status = 'active', owner_user_id = $2 WHERE id = $1", [world.project, world.member]);
    await database.pool.query("UPDATE space_memberships SET role = 'member' WHERE user_id = $1", [world.owner]);
    expect((await world.commit(id, projectReading())).status).toBe(404);
    expect((await world.commit(id)).status).toBe(200);
  });

  it("runs the same statements for new and for known content, answers the same and touches no file", async () => {
    const bytes = pdf("shared"), first = await world.receive(bytes);
    world.as(world.member);
    const second = await world.receive(bytes), third = await world.receive(pdf("other"));
    const store = fileObjectStore(world.config), touched: string[] = [];
    __setFileObjectStoreForTests(new Proxy(store, { get(target, name) { touched.push(String(name)); return Reflect.get(target, name); } }) as FileObjectStore);
    const statements: string[] = [], query = pg.Client.prototype.query;
    vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      statements.push(typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text);
      return query.apply(this, args as never);
    } as never);
    const record = async (person: string, id: string) => {
      world.as(person);
      statements.length = 0;
      const answer = await world.commit(id);
      return { answer, statements: [...statements] };
    };
    const fresh = await record(world.owner, first), known = await record(world.member, second), other = await record(world.member, third);
    expect(fresh.answer.status).toBe(200);
    expect(Object.keys(known.answer.data).sort()).toEqual(Object.keys(fresh.answer.data).sort());
    expect(known.answer.status).toBe(200);
    expect(known.statements).toEqual(other.statements);
    expect(known.statements.filter((sql) => /file_|\bfiles\b/.test(sql))).toEqual(fresh.statements.filter((sql) => /file_|\bfiles\b/.test(sql)));
    expect(touched).toEqual([]);

    vi.restoreAllMocks();
    expect((await database.pool.query("SELECT count(*)::int AS n FROM file_blobs")).rows[0].n).toBe(2);
    const copies = await locations(known.answer.data);
    expect(copies.map((copy) => copy.state)).toEqual(["available", "deleting"]);
    expect(copies[1].delete_after.getTime()).toBeGreaterThan(Date.now());
    expect((await world.open(known.answer.data.use)).rawPayload).toEqual(bytes);
    expect((await world.open(fresh.answer.data.use)).statusCode).toBe(404);
  });

  it.each(["missing", "damaged"])("replaces the only copy of known content when it is %s", async (lost) => {
    const bytes = pdf("again"), first = await world.add(bytes);
    const [copy] = await locations(first);
    if (lost === "missing") await rm(objectPath(copy.object_key));
    else await truncate(objectPath(copy.object_key), 5);
    const broken = await world.open(first.use);
    expect([broken.statusCode, broken.json().code]).toEqual(lost === "missing" ? [410, "file_missing"] : [422, "file_damaged"]);
    for (const refused of [broken, await world.open(first.use, { method: "HEAD" })]) expect(refused.headers).toMatchObject(SAFE_HEADERS);
    await database.pool.query("UPDATE file_blob_locations SET state = $2 WHERE id = $1", [copy.id, lost]);
    expect((await world.open(first.use)).statusCode).toBe(broken.statusCode);
    const second = await world.add(bytes);
    expect((await locations(second)).map((location) => location.state)).toEqual([lost, "available"]);
    for (const receipt of [first, second]) expect((await world.open(receipt.use)).rawPayload).toEqual(bytes);
  });

  it("opens the next good copy when the first is gone", async () => {
    const bytes = pdf("twice"), receipt = await world.add(bytes);
    const [copy] = await locations(receipt);
    await database.pool.query("UPDATE file_blob_locations SET state = 'missing' WHERE id = $1", [copy.id]);
    await world.add(bytes);
    await database.pool.query("UPDATE file_blob_locations SET state = 'available' WHERE id = $1", [copy.id]);
    await rm(objectPath(copy.object_key));
    expect((await world.open(receipt.use)).rawPayload).toEqual(bytes);
  });

  it("stores content committed twice at once a single time", async () => {
    const bytes = pdf("race"), ids = [await world.receive(bytes), await world.receive(bytes)];
    const holder = await database.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM file_storage_accounts WHERE user_id = $1 FOR UPDATE", [world.owner]);
      const racing = Promise.all(ids.map((id) => world.commit(id)));
      await waitForLockWaiter(database.pool, { waiters: 2 });
      await holder.query("COMMIT");
      expect((await racing).map((answer) => answer.status)).toEqual([200, 200]);
    } finally {
      await rollBackAndRelease(holder);
    }
    expect((await database.pool.query("SELECT count(*)::int AS n FROM file_blobs")).rows[0].n).toBe(1);
    expect((await database.pool.query("SELECT state FROM file_blob_locations ORDER BY state")).rows).toEqual([{ state: "available" }, { state: "deleting" }]);
  });

  it("charges equal content once per person across Spaces and keeps one copy in each", async () => {
    const bytes = pdf("everywhere"), first = await world.add(bytes), other = randomUUID();
    await database.pool.query("INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Other', 'team', now(), now())", [other]);
    await database.pool.query(
      "INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, 'owner', 'active', now(), now())",
      [randomUUID(), other, world.owner]);
    world.as(world.owner, other);
    const second = await world.add(bytes);
    expect((await locations(second)).map((location) => location.state)).toEqual(["available"]);
    expect(await storageUsage(database.pool, world.config, world.owner)).toMatchObject({ usedBytes: bytes.length, reservedBytes: 0 });
    expect((await world.open(first.use)).statusCode).toBe(404);
    world.as(world.owner);
    expect((await world.open(second.use)).statusCode).toBe(404);

    // Content that only has a recorded hash counts nothing, and does not stand in for the verified one either.
    await database.pool.query("UPDATE file_blobs SET verified_at = NULL, byte_size = NULL WHERE space_id = $1", [world.space]);
    expect(await storageUsage(database.pool, world.config, world.owner)).toMatchObject({ usedBytes: bytes.length });
    await database.pool.query("UPDATE file_blobs SET verified_at = NULL, byte_size = 5");
    expect(await storageUsage(database.pool, world.config, world.owner)).toMatchObject({ usedBytes: 0 });
    await database.pool.query("UPDATE file_blobs SET verified_at = now(), byte_size = $1", [bytes.length]);
  });
});

describe("versions and further uses", () => {
  it("adds a version to every use of a file and serves each from its first version on", async () => {
    const one = pdf("v1"), two = pdf("v2"), three = pdf("v3");
    const document = await world.add(one, { target: documents() });
    const second = await world.add(two, { target: documents(), resolution: { kind: "new_version", use: document.use } });
    expect(second).toMatchObject({ file_id: document.file_id, ordinal: 2, use: document.use });
    // The same content in the Project's Reading: one file, two uses.
    const reading = await world.add(two, { target: projectReading(), resolution: { kind: "use_existing", use: document.use } });
    expect(reading).toMatchObject({ file_id: document.file_id, version_id: second.version_id, ordinal: 2, use: { kind: "source_item" } });
    const third = await world.add(three, { target: projectReading(), resolution: { kind: "new_version", use: reading.use } });
    expect(third.ordinal).toBe(3);

    for (const use of [document.use, reading.use]) {
      expect((await world.open(use)).rawPayload).toEqual(three);
      expect((await world.open(use, { version: second.version_id })).rawPayload).toEqual(two);
    }
    expect((await world.open(document.use, { version: document.version_id })).rawPayload).toEqual(one);
    expect((await world.open(reading.use, { version: document.version_id })).statusCode).toBe(404);
    expect((await world.open(document.use, { version: randomUUID() })).statusCode).toBe(404);
    expect((await database.pool.query("SELECT file_version_id FROM artifacts WHERE id = $1", [document.use.id])).rows[0].file_version_id).toBe(third.version_id);
  });

  it("takes only a PDF once the file is in Reading", async () => {
    const receipt = await world.add(pdf("v1"));
    const id = await world.receive(Buffer.from("text"), { name: "a.txt" });
    const refused = await world.commit(id, READING, { kind: "new_version", use: receipt.use });
    expect([refused.status, refused.error.metadata.code]).toEqual([422, "file_type_not_allowed"]);
    const document = await world.add(pdf("doc"), { target: documents() });
    await world.add(pdf("doc"), { target: projectReading(), resolution: { kind: "use_existing", use: document.use } });
    expect((await world.commit(id, documents(), { kind: "new_version", use: document.use })).status).toBe(422);
    expect((await world.commit(id, documents())).status).toBe(200);
  });

  it("asks for the manage right on every use and names only the ones the person can read", async () => {
    const document = await world.add(pdf("v1"), { target: documents() });
    const reading = await world.add(pdf("v1"), { target: projectReading(), resolution: { kind: "use_existing", use: document.use } });
    // Someone else's now, and the document is private to them.
    await database.pool.query("UPDATE artifacts SET owner_user_id = $2 WHERE id = $1", [document.use.id, world.member]);
    const id = await world.receive(pdf("v2"), { target: projectReading() });
    const refused = await world.commit(id, projectReading(), { kind: "new_version", use: reading.use });
    expect([refused.status, refused.error.metadata]).toEqual([409, { code: "file_version_not_allowed", uses: [] }]);
    await database.pool.query("UPDATE artifacts SET visibility = 'space_shared' WHERE id = $1", [document.use.id]);
    expect((await world.commit(id, projectReading(), { kind: "new_version", use: reading.use })).error.metadata.uses).toEqual([document.use]);
    // It is in that Reading for the same people already, so nothing is added.
    const same = await world.receive(pdf("v1"), { target: projectReading() });
    expect((await world.commit(same, projectReading(), { kind: "use_existing", use: document.use })).data.use).toEqual(reading.use);
  });

  it("keeps the existing file only when its newest version is the same content in the same holder", async () => {
    const mine = await world.add(pdf("a")), kept = await world.add(pdf("a"), { resolution: { kind: "use_existing", use: mine.use } });
    expect(kept).toEqual(mine);
    expect((await database.pool.query("SELECT count(*)::int AS n FROM files")).rows[0].n).toBe(1);
    const other = await world.receive(pdf("b"));
    expect((await world.commit(other, READING, { kind: "use_existing", use: mine.use })).error.metadata).toEqual({ code: "file_content_differs" });
    expect((await world.commit(other, documents(), { kind: "new_version", use: mine.use })).error.metadata).toEqual({ code: "file_target_mismatch" });
    world.as(world.member);
    const theirs = await world.receive(pdf("a"));
    for (const kind of ["use_existing", "new_version"] as const) {
      expect((await world.commit(theirs, READING, { kind, use: mine.use })).status).toBe(404);
    }
  });

  it("gives two versions added at once two ordinals", async () => {
    const receipt = await world.add(pdf("v1"));
    const ids = [await world.receive(pdf("v2")), await world.receive(pdf("v3"))];
    const holder = await database.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM file_storage_accounts WHERE user_id = $1 FOR UPDATE", [world.owner]);
      const racing = await startInLockOrder(database.pool, ids.map((id) => () => world.commit(id, READING, { kind: "new_version", use: receipt.use })));
      await holder.query("COMMIT");
      const answers = await Promise.all(racing.map((race) => race.outcome));
      // The later one finds a version it did not see before it locked and is told to try again.
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
      const late = ids[answers.findIndex((answer) => answer.status === 409)]!;
      expect(answers.find((answer) => answer.status === 409)!.error.metadata).toEqual({ code: "operation_conflict" });
      expect((await world.commit(late, READING, { kind: "new_version", use: receipt.use })).data.ordinal).toBe(3);
    } finally {
      await rollBackAndRelease(holder);
    }
  });
});

describe("write locks", () => {
  it("refuses to go back up the order, and forgets it with the transaction", async () => {
    await expect(withTransaction(database.pool, async (tx) => {
      enterLockRank(tx, "file");
      enterLockRank(tx, "ingest");
      enterLockRank(tx, "ingest");
      enterLockRank(tx, "account");
    })).rejects.toThrow("File lock order: account after rank 7");
    for (let i = 0; i < 8; i++) await withTransaction(database.pool, async (tx) => enterLockRank(tx, "job"));
    expect(() => enterLockRank(database.pool, "job")).toThrow("need a transaction");
  });

  it("holds the endpoint, the Project and the account until the write ends", async () => {
    const receipt = await world.add(pdf(), { target: documents() });
    await withTransaction(database.pool, async (tx) => {
      const [file] = await lockForWrite(tx, {
        spaceId: world.space, userId: world.owner, projects: [], chargedUserId: world.owner, uses: [receipt.use], changesEndpoints: true,
      }, lockSourceRetrievalRelease);
      expect(file).toMatchObject({ id: receipt.file_id, projectId: world.project, newest: { id: receipt.version_id, ordinal: 1 } });
      for (const [sql, id] of [
        ["SELECT 1 FROM artifacts WHERE id = $1 FOR SHARE NOWAIT", receipt.use.id],
        ["SELECT 1 FROM projects WHERE id = $1 FOR SHARE NOWAIT", world.project],
        ["SELECT 1 FROM file_storage_accounts WHERE user_id = $1 FOR SHARE NOWAIT", world.owner],
        ["SELECT 1 FROM files WHERE id = $1 FOR SHARE NOWAIT", receipt.file_id],
      ]) await expect(database.pool.query(sql!, [id])).rejects.toMatchObject({ code: "55P03" });
    });
  });
});

describe("serving", () => {
  it("answers ranges, If-Range and HEAD", async () => {
    const bytes = pdf(Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n")), size = bytes.length;
    const { use, version_id } = await world.add(bytes, { name: "报告 \"x\".pdf" }), etag = `"${version_id}"`;
    const whole = await world.open(use);
    expect([whole.statusCode, whole.headers["content-range"], whole.rawPayload.equals(bytes)]).toEqual([200, undefined, true]);
    expect(whole.headers).toMatchObject({
      "accept-ranges": "bytes", etag, "content-length": String(size), "x-accel-buffering": "no", "content-type": "application/pdf",
      "content-disposition": expect.stringMatching(/^attachment; filename="__ _x_\.pdf"; filename\*=UTF-8''/),
      "cache-control": expect.stringContaining("no-store"),
    });
    for (const [range, start, end] of [
      ["bytes=0-99", 0, 99], ["bytes=500-999", 500, 999], ["bytes=-100", size - 100, size - 1],
      [`bytes=${size - 10}-`, size - 10, size - 1], [`bytes=${size - 5}-${size + 100}`, size - 5, size - 1], [`bytes=-${size + 5}`, 0, size - 1],
    ] as const) {
      const part = await world.open(use, { headers: { range } });
      expect([range, part.statusCode, part.headers["content-range"], part.headers["content-length"]])
        .toEqual([range, 206, `bytes ${start}-${end}/${size}`, String(end - start + 1)]);
      expect(part.rawPayload.equals(bytes.subarray(start, end + 1))).toBe(true);
    }
    for (const range of ["bytes=0-1,5-6", "items=0-1", "bytes=x-y"]) expect((await world.open(use, { headers: { range } })).statusCode).toBe(200);
    for (const range of [`bytes=${size}-`, "bytes=-0"]) {
      const refused = await world.open(use, { headers: { range } });
      expect([refused.statusCode, refused.headers["content-range"], refused.body]).toEqual([416, `bytes */${size}`, ""]);
    }
    expect((await world.open(use, { headers: { range: "bytes=0-9", "if-range": etag } })).statusCode).toBe(206);
    expect((await world.open(use, { headers: { range: "bytes=0-9", "if-range": '"another"' } })).rawPayload.length).toBe(size);
    const head = await world.open(use, { method: "HEAD" });
    expect([head.statusCode, head.headers["content-length"], head.body]).toEqual([200, String(size), ""]);
    expect(head.headers).toMatchObject(SAFE_HEADERS);
  });

  it("serves an empty file without reading it, and has no range of it", async () => {
    const { use, version_id } = await world.add(Buffer.from("x"), { target: documents() });
    // Uploads take at least one byte; an original saved earlier may be empty.
    await database.pool.query("UPDATE file_blobs SET byte_size = 0, sha256 = $1", [sha256(Buffer.alloc(0))]);
    await truncate(objectPath((await locationsOf(version_id))[0].object_key), 0);
    const real = fileObjectStore(world.config), openRange = vi.spyOn(real, "openRange");
    for (const range of ["bytes=0-", "bytes=0-0", "bytes=5-9", "bytes=-0", "bytes=-5"]) {
      for (const method of ["GET", "HEAD"] as const) {
        const refused = await world.open(use, { method, headers: { range } });
        expect([range, refused.statusCode, refused.headers["content-range"], refused.body]).toEqual([range, 416, "bytes */0", ""]);
        expect(refused.headers).toMatchObject(SAFE_HEADERS);
      }
    }
    for (const answer of [await world.open(use), await world.open(use, { method: "HEAD" }), await world.open(use, { headers: { range: "bytes=-5", "if-range": '"another"' } })]) {
      expect([answer.statusCode, answer.headers["content-length"], answer.headers["content-range"], answer.body]).toEqual([200, "0", undefined, ""]);
      expect(answer.headers).toMatchObject(SAFE_HEADERS);
    }
    expect(openRange).not.toHaveBeenCalled();
  });

  it.each([
    ["page.html", "<!doctype html><script>alert(1)</script>", "text/plain; charset=utf-8", "inline"],
    ["image.svg", '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', "text/plain; charset=utf-8", "inline"],
    ["page.html", "<script>alert(1)</script>\x01", "application/octet-stream", "attachment"],
    ["image.png", "\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89\0\0\0\nIDAT", "image/png", "inline"],
  ])("serves %s by its bytes, sandboxed, inline only on request", async (name, content, type, disposition) => {
    const { use } = await world.add(Buffer.from(content, "latin1"), { name, target: documents() });
    for (const inline of [true, false]) {
      const answer = await world.open(use, { inline });
      expect(answer.headers).toMatchObject({
        "content-type": type, ...SAFE_HEADERS,
        "content-disposition": expect.stringMatching(new RegExp(`^${inline ? disposition : "attachment"};`)),
      });
    }
  });

  it("asks the site on every request and opens nothing without its answer", async () => {
    const { use } = await world.add(pdf(), { target: projectReading("private") });
    world.as(world.member);
    expect((await world.open(use)).statusCode).toBe(404);
    await database.pool.query("UPDATE source_items SET visibility = 'space_shared' WHERE id = $1", [use.id]);
    expect((await world.open(use)).statusCode).toBe(200);
    await database.pool.query("UPDATE source_items SET access_level = 'summary' WHERE id = $1", [use.id]);
    expect((await world.open(use)).statusCode).toBe(404);
    world.as(world.owner);
    await database.pool.query("UPDATE files SET trashed_at = now(), purge_after = now() + interval '30 days'");
    expect((await world.open(use)).statusCode).toBe(404);
    expect(() => authorizedVersion({ versionId: "x", blobId: "y" } as unknown as AuthorizedFileUse)).toThrow(TypeError);
  });

  it("answers 503, not a lost file, while the storage is not mounted", async () => {
    const { use } = await world.add(pdf());
    const marker = objectPath(".rainver-file-store");
    await readFile(marker);
    await rm(marker);
    const answer = await world.open(use);
    expect([answer.statusCode, answer.json().code]).toEqual([503, "file_store_unavailable"]);
    expect(answer.headers).toMatchObject(SAFE_HEADERS);
  });

  it("grants nothing for a kind of use no module shows", async () => {
    const { use } = await world.add(pdf());
    const restore = fileUseSites.__detachForTests();
    try {
      const reader = { spaceId: world.space, userId: world.owner, includeOversight: false };
      expect(await authorizeFileUse(database.pool, reader, use)).toBeNull();
      fileUseSites.register("one", { kind: "source_item" } as never);
      fileUseSites.register("one", { kind: "source_item" } as never);
      expect(() => fileUseSites.register("two", { kind: "source_item" } as never)).toThrow("already registered by one");
    } finally {
      restore();
    }
  });
});
