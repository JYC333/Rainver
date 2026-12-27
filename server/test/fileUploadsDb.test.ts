import { randomUUID } from "node:crypto";
import { appendFile, readdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileUploadState } from "@rainver/protocol";
import type { Pool } from "../src/db/pool.js";
import { InstanceOperationsSettingsService } from "../src/modules/settings/instanceOperations.js";
import { DISK_RESERVE_BYTES, storageUsage } from "../src/modules/files/admission.js";
import { __setFileObjectStoreForTests, fileObjectStore, StoreFullError, type FileObjectStore } from "../src/modules/files/store/index.js";
import { receiveUploadBytes, WRITER_TIMING } from "../src/modules/files/uploadWriter.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { INGEST_VERIFY_JOB, verifyIngest } from "../src/modules/files/verification.js";
import { JobDeferredError } from "../src/modules/jobs/handlerRegistry.js";
import { claimJobForHandler } from "./support/jobClaim.js";
import { createFileWorld, pdf, READING, SAFE_HEADERS, sha256, TUS, useTestSites, type FileWorld } from "./support/fileWorld.js";
import { rollBackAndRelease, waitForLockWaiter } from "./support/lockWait.js";
import { useTestDatabase } from "./support/testDatabase.js";

const database = useTestDatabase(import.meta.filename, { max: 8 });
let world: FileWorld;

beforeAll(useTestSites);
beforeEach(async () => { if (database.available) world = await createFileWorld(database); });
afterEach(async () => {
  __setFileObjectStoreForTests(null);
  if (database.available) await world.close();
});

const url = (id: string) => `/api/v1/files/uploads/${id}`;
const head = (id: string, headers: Record<string, string> = { "tus-resumable": "1.0.0" }) =>
  world.app.inject({ method: "HEAD", url: url(id), headers });
const state = async (id: string) => (await world.app.inject({ url: url(id) })).json() as FileUploadState;
const row = async (id: string) => (await database.pool.query("SELECT * FROM file_ingests WHERE id = $1", [id])).rows[0];
const objectPath = async (id: string) => join(world.config.rainverHome, "storage", "files", (await row(id)).object_key);

/** The test's pool, with something happening before each statement sent through `pool.query`. */
function poolWith(before: (sql: string) => Promise<void>): Pool {
  return new Proxy(database.pool, {
    get(pool, name) {
      if (name === "query") return async (sql: string, values: unknown[]) => { await before(sql); return pool.query(sql, values); };
      const value: unknown = Reflect.get(pool, name);
      return typeof value === "function" ? value.bind(pool) : value;
    },
  }) as Pool;
}

/** A PATCH over a real socket whose body the test sends piece by piece. */
async function openPatch(id: string, headers: Record<string, string | number>): Promise<{ request: ClientRequest; response: Promise<IncomingMessage> }> {
  if (!world.app.server.listening) await world.app.listen({ port: 0, host: "127.0.0.1" });
  const request = httpRequest({ port: (world.app.server.address() as AddressInfo).port, method: "PATCH", path: url(id), headers: { ...TUS, ...headers } });
  const response = new Promise<IncomingMessage>((resolve, reject) => request.on("response", resolve).on("error", reject));
  response.catch(() => undefined);
  request.flushHeaders();
  return { request, response };
}

describe("upload transport", () => {
  it("resumes after a cut connection and stores identical bytes", async () => {
    const bytes = pdf("x".repeat(300_000)), id = await world.begin(bytes.length);
    expect((await world.patch(id, 0, bytes.subarray(0, 100_000))).headers["upload-offset"]).toBe("100000");
    const cut = await openPatch(id, { "upload-offset": 100_000, "content-length": 200_000 });
    cut.request.write(bytes.subarray(100_000, 150_000));
    await vi.waitUntil(async () => (await readFile(await objectPath(id))).length >= 150_000, { interval: 10 });
    cut.request.destroy();
    await vi.waitUntil(async () => (await row(id)).received_bytes === "150000", { interval: 10 });
    await vi.waitUntil(async () => (await row(id)).writer_lease_id === null, { interval: 10 });

    const resumed = await head(id);
    expect(resumed.statusCode).toBe(200);
    expect(resumed.headers).toMatchObject({
      "upload-offset": "150000", "upload-length": String(bytes.length), "tus-resumable": "1.0.0", "cache-control": expect.stringContaining("no-store"),
    });
    const last = await world.patch(id, 150_000, bytes.subarray(150_000));
    expect([last.statusCode, last.headers["upload-offset"], last.body]).toEqual([204, String(bytes.length), ""]);
    expect((await state(id)).state).toBe("verifying");
    await world.verify(id);
    expect(await state(id)).toMatchObject({ state: "received", media_type: "application/pdf", received_bytes: bytes.length, receipt: null });
    expect((await row(id)).sha256).toBe(sha256(bytes));
    expect(await readFile(await objectPath(id))).toEqual(bytes);
  });

  it("answers a wrong offset 409, a wrong type 415 and another tus version 412, always as tus", async () => {
    const id = await world.begin(10);
    const answers = [
      [await world.patch(id, 3, Buffer.from("abc")), 409],
      [await world.patch(id, 0, Buffer.from("abc"), { "content-type": "application/octet-stream" }), 415],
      [await world.patch(id, 0, Buffer.from("abc"), { "tus-resumable": "0.2.2" }), 412],
      [await world.patch(id, 0, Buffer.from("abc"), { "upload-offset": "x" }), 400],
      [await world.patch(id, 0, Buffer.from("x".repeat(11))), 413],
      [await head(id, {}), 412],
    ] as const;
    for (const [answer, status] of answers) {
      expect(answer.statusCode, answer.body).toBe(status);
      expect(answer.headers["tus-resumable"]).toBe("1.0.0");
      if (status === 412) expect(answer.headers["tus-version"]).toBe("1.0.0");
    }
    expect((await row(id)).received_bytes).toBe("0");
    const override = await world.app.inject({ method: "POST", url: url(id), headers: { ...TUS, "upload-offset": "0", "x-http-method-override": "PATCH" }, payload: "abc" });
    expect(override.statusCode).toBe(404);
  });

  it("refuses 15 MiB of a wrong type without waiting for it", async () => {
    const id = await world.begin(20 * 1024 * 1024);
    const { request, response } = await openPatch(id, { "content-type": "application/json", "upload-offset": 0, "content-length": 15 * 1024 * 1024 });
    request.write("{");
    const answer = await response;
    expect([answer.statusCode, answer.headers["tus-resumable"]]).toEqual([415, "1.0.0"]);
    request.destroy();
  });

  it("closes the connection of a refused body instead of reading it, and never takes the body for a request", async () => {
    const id = await world.begin(20 * 1024 * 1024), size = 8 * 1024 * 1024;
    await world.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = world.app.server.address() as AddressInfo;
    let taken = 0;
    world.app.server.on("connection", (socket) => socket.on("close", () => { taken = socket.bytesRead; }));
    for (const [status, path, headers] of [
      [409, id, { "upload-offset": "3" }], [404, randomUUID(), { "upload-offset": "0" }], [412, id, { "upload-offset": "0", "tus-resumable": "0.2.2" }],
    ] as const) {
      taken = 0;
      const sent = { host: "localhost", ...TUS, "content-length": String(size), ...headers };
      const received = await new Promise<string>((resolve) => {
        let text = "";
        // Writing after the server has closed fails; the answer is there by then.
        const socket = connect(port, "127.0.0.1").on("data", (data) => { text += data.toString(); }).on("error", () => undefined).on("close", () => resolve(text));
        socket.write(`PATCH ${url(path)} HTTP/1.1\r\n${Object.entries(sent).map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n`);
        socket.write(Buffer.alloc(size, "GET /smuggled HTTP/1.1\r\nhost: localhost\r\n\r\n"));
        socket.write(`GET ${url(id)} HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n`);
      });
      expect(received.match(/HTTP\/1\.1 \d+/g)).toEqual([`HTTP/1.1 ${status}`]);
      expect(received.toLowerCase()).toContain("\r\nconnection: close\r\n");
      await vi.waitUntil(() => taken > 0, { interval: 10 });
      expect(taken).toBeLessThan(size);
    }
    expect((await world.patch(id, 0, Buffer.from("abc"))).headers.connection).not.toBe("close");
    // Without a body there is nothing left unread, and the connection stays usable.
    const refused = await fetch(`http://127.0.0.1:${port}${url(randomUUID())}`, { method: "PATCH", headers: { ...TUS, "upload-offset": "0" } });
    expect([refused.status, refused.headers.get("connection")]).toEqual([404, "keep-alive"]);
  });

  it("looks the same for another member, another Space, no upload and an ended one", async () => {
    const id = await world.begin(10), ended = await world.begin(10), late = await world.begin(10);
    expect((await world.act("file.upload.cancel", { upload_id: ended })).data).toEqual({ upload_id: ended, state: "cancelled" });
    await database.pool.query("UPDATE file_ingests SET expires_at = now() - interval '1 second' WHERE id = $1", [late]);
    const other = randomUUID();
    await database.pool.query("INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Other', 'team', now(), now())", [other]);
    const refused = async (uploadId: string) => {
      for (const answer of [await head(uploadId), await world.patch(uploadId, 0, Buffer.from("abc"))]) {
        expect([answer.statusCode, answer.headers["tus-resumable"], answer.headers["upload-offset"]]).toEqual([404, "1.0.0", undefined]);
      }
      expect((await world.app.inject({ url: `${url(uploadId)}/content` })).statusCode).toBe(404);
    };
    for (const uploadId of [randomUUID(), ended, late]) await refused(uploadId);
    world.as(world.member);
    await refused(id);
    expect((await world.app.inject({ url: url(id) })).statusCode).toBe(404);
    expect((await world.act("file.upload.cancel", { upload_id: id })).status).toBe(404);
    expect((await world.commit(id)).status).toBe(404);
    world.as(world.owner, other);
    await refused(id);
    world.as(world.owner);
    expect((await head(id)).statusCode).toBe(200);
  });

  it("lets one request write at a time and frees the upload when it ends", async () => {
    const id = await world.begin(10);
    const first = await openPatch(id, { "upload-offset": 0, "content-length": 6 });
    first.request.write("abc");
    await vi.waitUntil(async () => (await row(id)).writer_lease_id !== null, { interval: 10 });
    const second = await world.patch(id, 0, Buffer.from("xyz"));
    expect([second.statusCode, second.headers["tus-resumable"]]).toEqual([423, "1.0.0"]);
    first.request.end("def");
    expect((await first.response).statusCode).toBe(204);
    expect((await world.patch(id, 6, Buffer.from("ghij"))).statusCode).toBe(204);
    expect((await readFile(await objectPath(id))).toString()).toBe("abcdefghij");

    // Another process holds the row until its lease runs out.
    const held = await world.begin(3);
    await database.pool.query("UPDATE file_ingests SET writer_lease_id = 'elsewhere', writer_lease_expires_at = now() + interval '30 seconds' WHERE id = $1", [held]);
    expect((await world.patch(held, 0, Buffer.from("abc"))).statusCode).toBe(423);
    await database.pool.query("UPDATE file_ingests SET writer_lease_expires_at = now() - interval '1 second' WHERE id = $1", [held]);
    expect((await world.patch(held, 0, Buffer.from("abc"))).statusCode).toBe(204);
  });

  it("stops a writer that lost its lease before it changes a byte someone else acknowledged", async () => {
    const id = await world.begin(9), body = new Readable({ read() {} });
    const deps = { pool: database.pool, store: fileObjectStore(world.config), timing: { ...WRITER_TIMING, confirmEveryMs: 0 } };
    const writing = receiveUploadBytes(deps, { spaceId: world.space, userId: world.owner }, id, 0, body, 9);
    body.push("abc");
    await vi.waitUntil(async () => (await readFile(await objectPath(id)).catch(() => "")).length === 3, { interval: 10 });
    // Another process took over, wrote from the start and was acknowledged.
    await database.pool.query("UPDATE file_ingests SET writer_lease_id = 'newer', received_bytes = 6 WHERE id = $1", [id]);
    await writeFile(await objectPath(id), "ABCDEF");
    body.push("def");
    await expect(writing).rejects.toMatchObject({ statusCode: 409, responseBody: { offset: 6 } });
    expect((await readFile(await objectPath(id))).toString()).toBe("ABCDEF");
    expect(await row(id)).toMatchObject({ received_bytes: "6", writer_lease_id: "newer" });
  });

  it("acknowledges nothing for a writer whose lease went to someone else after its last write", async () => {
    const id = await world.begin(9), body = new Readable({ read() {} });
    const deps = { pool: database.pool, store: fileObjectStore(world.config) };
    const writing = receiveUploadBytes(deps, { spaceId: world.space, userId: world.owner }, id, 0, body, 9);
    body.push("abcdefghi");
    await vi.waitUntil(async () => (await readFile(await objectPath(id)).catch(() => "")).length === 9, { interval: 10 });
    await database.pool.query("UPDATE file_ingests SET writer_lease_id = 'newer' WHERE id = $1", [id]);
    body.push(null);
    await expect(writing).rejects.toMatchObject({ statusCode: 423 });
    expect(await row(id)).toMatchObject({ state: "receiving", received_bytes: "0", writer_lease_id: "newer" });
  });

  it("takes nothing for an upload whose time runs out before the lease or while bytes arrive", async () => {
    const actor = { spaceId: world.space, userId: world.owner }, store = fileObjectStore(world.config);
    const expire = (id: string) => database.pool.query("UPDATE file_ingests SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
    const untouched = async (id: string) => {
      const now = await row(id);
      expect(now).toMatchObject({ state: "receiving", received_bytes: "0", writer_lease_id: null });
      expect(now.expires_at.getTime()).toBeLessThan(Date.now());
    };

    const early = await world.begin(3);
    const atLease = poolWith(async (sql) => { if (sql.includes("SET writer_lease_id = $2")) await expire(early); });
    await expect(receiveUploadBytes({ pool: atLease, store }, actor, early, 0, Readable.from([Buffer.from("abc")]), 3)).rejects.toMatchObject({ statusCode: 404 });
    await untouched(early);
    await expect(readFile(await objectPath(early))).rejects.toThrow("ENOENT");

    // Found when the lease is confirmed, and at the latest when the bytes would count.
    for (const confirmEveryMs of [0, WRITER_TIMING.confirmEveryMs]) {
      const id = await world.begin(6), body = new Readable({ read() {} });
      const writing = receiveUploadBytes({ pool: database.pool, store, timing: { ...WRITER_TIMING, confirmEveryMs } }, actor, id, 0, body, 6);
      writing.catch(() => undefined);
      body.push("abc");
      await vi.waitUntil(async () => (await readFile(await objectPath(id)).catch(() => "")).length === 3, { interval: 10 });
      await expire(id);
      body.push("def");
      body.push(null);
      await expect(writing).rejects.toMatchObject({ statusCode: 404 });
      expect((await readFile(await objectPath(id))).length).toBe(confirmEveryMs === 0 ? 3 : 6);
      await untouched(id);
    }
  });

  it("answers what became of the bytes even when the lease cannot be released", async () => {
    const actor = { spaceId: world.space, userId: world.owner }, store = fileObjectStore(world.config);
    const pool = poolWith(async (sql) => { if (sql.includes("SET writer_lease_id = NULL")) throw new Error("connection lost"); });
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const refused = await world.begin(3), kept = await world.begin(3);
      await expect(receiveUploadBytes({ pool, store }, actor, refused, 0, Readable.from([Buffer.from("abcdef")]), null)).rejects.toMatchObject({ statusCode: 413 });
      expect(await receiveUploadBytes({ pool, store }, actor, kept, 0, Readable.from([Buffer.from("abc")]), 3)).toEqual({ offset: 3, connected: true });
      expect(warned.mock.calls.map(([line]) => line)).toEqual([refused, kept].map((id) => expect.stringContaining(`upload=${id} connection lost`)));
    } finally {
      warned.mockRestore();
    }
  });

  it("gives up a silent connection and keeps what arrived", async () => {
    const id = await world.begin(9), body = new Readable({ read() {} });
    body.push("abc");
    const deps = { pool: database.pool, store: fileObjectStore(world.config), timing: { ...WRITER_TIMING, silentMs: 40 } };
    expect(await receiveUploadBytes(deps, { spaceId: world.space, userId: world.owner }, id, 0, body, 9)).toEqual({ offset: 3, connected: false });
    expect(await row(id)).toMatchObject({ received_bytes: "3", writer_lease_id: null });
  });

  it("counts a body without a length itself and acknowledges nothing of one that is too long", async () => {
    const id = await world.begin(200_000);
    await world.patch(id, 0, Buffer.alloc(100_000, "a"));
    const { request, response } = await openPatch(id, { "upload-offset": 100_000, "transfer-encoding": "chunked" });
    request.write(Buffer.alloc(60_000, "b"));
    request.write(Buffer.alloc(60_000, "b"));
    const answer = await response;
    expect([answer.statusCode, answer.headers["tus-resumable"], answer.headers.connection]).toEqual([413, "1.0.0", "close"]);
    request.destroy();
    expect(await row(id)).toMatchObject({ received_bytes: "100000", state: "receiving", writer_lease_id: null });
    expect((await world.patch(id, 100_000, Buffer.alloc(100_000, "c"))).statusCode).toBe(204);
    expect((await readFile(await objectPath(id))).equals(Buffer.concat([Buffer.alloc(100_000, "a"), Buffer.alloc(100_000, "c")]))).toBe(true);
  });

  it("refuses more than 16 MiB in one request", async () => {
    const id = await world.begin(40 * 1024 * 1024);
    const { request, response } = await openPatch(id, { "upload-offset": 0, "content-length": 16 * 1024 * 1024 + 1 });
    expect((await response).statusCode).toBe(413);
    request.destroy();
  });

  it("overwrites bytes that were synced but not acknowledged before a crash", async () => {
    const id = await world.begin(9);
    await world.patch(id, 0, Buffer.from("abc"));
    await appendFile(await objectPath(id), "synced, never acknowledged");
    expect((await head(id)).headers["upload-offset"]).toBe("3");
    expect((await world.patch(id, 3, Buffer.from("defghi"))).statusCode).toBe(204);
    expect((await readFile(await objectPath(id))).toString()).toBe("abcdefghi");
  });

  it("answers a full disk 507 and keeps what was synced", async () => {
    const id = await world.begin(9), real = fileObjectStore(world.config);
    __setFileObjectStoreForTests(Object.assign(Object.create(real) as FileObjectStore, {
      append: async (...[key, offset, bytes, limit]: Parameters<FileObjectStore["append"]>) => {
        await real.append(key, offset, bytes, limit);
        throw new StoreFullError(offset + 3);
      },
    }));
    const answer = await world.patch(id, 0, Buffer.from("abcdef"));
    expect([answer.statusCode, answer.json().code]).toEqual([507, "instance_storage_full"]);
    __setFileObjectStoreForTests(null);
    expect((await head(id)).headers["upload-offset"]).toBe("3");
  });

  it("ends an upload whose acknowledged bytes are gone", async () => {
    const id = await world.begin(9);
    await world.patch(id, 0, Buffer.from("abcdef"));
    await truncate(await objectPath(id), 2);
    expect((await world.patch(id, 6, Buffer.from("ghi"))).statusCode).toBe(404);
    expect(await state(id)).toMatchObject({ state: "failed", failure_code: "file_upload_lost" });
    expect((await row(id)).reserved_bytes).toBe("0");
  });

  it("leaves an upload that ended meanwhile as it is, also when its bytes are gone", async () => {
    const id = await world.begin(9);
    await world.patch(id, 0, Buffer.from("abcdef"));
    await truncate(await objectPath(id), 2);
    const pool = poolWith(async (sql) => {
      if (sql.includes("'file_upload_lost'")) await database.pool.query("UPDATE file_ingests SET expires_at = now() WHERE id = $1", [id]);
    });
    await expect(receiveUploadBytes({ pool, store: fileObjectStore(world.config) }, { spaceId: world.space, userId: world.owner }, id, 6,
      Readable.from([Buffer.from("ghi")]), 3)).rejects.toMatchObject({ statusCode: 404 });
    expect(await row(id)).toMatchObject({ state: "receiving", failure_code: null });
  });
});

describe("verification", () => {
  it("fails an upload whose stored bytes are not what arrived, and waits for storage that is not mounted", async () => {
    const id = await world.begin(6);
    await world.patch(id, 0, Buffer.from("abcdef"));
    const marker = join(world.config.rainverHome, "storage", "files", ".rainver-file-store");
    const saved = await readFile(marker);
    await rm(marker);
    const job = (await database.pool.query("SELECT id FROM jobs WHERE job_type = $1 AND payload_json->>'ingest_id' = $2", [INGEST_VERIFY_JOB, id])).rows[0].id;
    const claimed = await claimJobForHandler(database.pool, job);
    await expect(verifyIngest(world.config, claimed)).rejects.toBeInstanceOf(JobDeferredError);
    expect((await state(id)).state).toBe("verifying");
    await writeFile(marker, saved);
    await truncate(await objectPath(id), 5);
    expect(await verifyIngest(world.config, claimed)).toEqual({ state: "failed" });
    expect(await state(id)).toMatchObject({ state: "failed", failure_code: "file_verification_failed", media_type: null });
    expect((await row(id)).reserved_bytes).toBe("0");
  });

  it("writes nothing once its job was taken away or the upload was cancelled", async () => {
    const id = await world.begin(3);
    await world.patch(id, 0, Buffer.from("abc"));
    const job = (await database.pool.query("SELECT id FROM jobs WHERE job_type = $1 AND payload_json->>'ingest_id' = $2", [INGEST_VERIFY_JOB, id])).rows[0].id;
    const claimed = await claimJobForHandler(database.pool, job);
    await expect(verifyIngest(world.config, { ...claimed, attempts: claimed.attempts + 1 })).rejects.toThrow("lost its claim");
    expect((await state(id)).state).toBe("verifying");
    await world.act("file.upload.cancel", { upload_id: id });
    expect(await verifyIngest(world.config, claimed)).toEqual({ state: "skipped" });
    expect((await state(id)).state).toBe("cancelled");
  });
});

describe("admission", () => {
  const start = (bytes: number) => world.act("file.upload.begin", { file_name: "a.pdf", byte_size: bytes, target: READING });
  const setQuota = (bytes: number) => new InstanceOperationsSettingsService(world.config).update(world.owner, { file_storage_default_quota_bytes: bytes });

  it("admits one of two uploads that only fit alone, by quota for one person", async () => {
    await setQuota(1000);
    const holder = await database.pool.connect();
    try {
      await start(1);
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM file_storage_accounts WHERE user_id = $1 FOR UPDATE", [world.owner]);
      const racing = Promise.all([start(600), start(600)]);
      await waitForLockWaiter(database.pool, { waiters: 2 });
      await holder.query("COMMIT");
      const answers = (await racing).sort((a, b) => a.status - b.status);
      expect(answers.map((answer) => answer.status)).toEqual([200, 409]);
      expect(answers[1]!.error.metadata).toEqual({ code: "storage_quota_exceeded", quota_bytes: 1000, used_bytes: 0, reserved_bytes: 601 });
    } finally {
      await rollBackAndRelease(holder);
    }
  });

  it("admits one of two uploads that only fit alone, by disk for two people", async () => {
    await start(1);
    const real = fileObjectStore(world.config);
    __setFileObjectStoreForTests(Object.assign(Object.create(real) as FileObjectStore, { freeBytes: async () => DISK_RESERVE_BYTES + 1000 }));
    const holder = await database.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('rainver.file_storage.disk', 0))");
      const first = start(600);
      await waitForLockWaiter(database.pool, { waiters: 1 });
      world.as(world.member);
      const second = start(600);
      await waitForLockWaiter(database.pool, { waiters: 2 });
      await holder.query("COMMIT");
      const answers = [await first, await second].sort((a, b) => a.status - b.status);
      expect(answers.map((answer) => answer.status)).toEqual([200, 507]);
      expect(answers[1]!.error).toMatchObject({ metadata: { code: "instance_storage_full" }, retryable: true });
    } finally {
      await rollBackAndRelease(holder);
    }
  });

  it("follows the Operations settings at once, and an account's own quota before them", async () => {
    expect((await start(2000)).status).toBe(200);
    expect((await setQuota(1500)).file_storage_default_quota_bytes).toBe(1500);
    expect((await start(1)).status).toBe(409);
    await setQuota(3000);
    expect((await start(1000)).status).toBe(200);
    await database.pool.query("UPDATE file_storage_accounts SET quota_bytes = 5000 WHERE user_id = $1", [world.owner]);
    expect((await start(2000)).status).toBe(200);
  });

  it("allows 100 unfinished uploads and frees a place and its bytes when one is cancelled", async () => {
    const first = await world.begin(10);
    await database.pool.query(
      `INSERT INTO file_ingests (id, space_id, user_id, kind, file_name, declared_bytes, reserved_bytes, received_bytes, object_key, state, intent_json, expires_at, created_at, updated_at)
       SELECT gen_random_uuid(), space_id, user_id, kind, file_name, 10, 10, 0, 'x/' || n, state, intent_json, expires_at, now(), now()
         FROM file_ingests, generate_series(1, 99) n WHERE id = $1`, [first]);
    const refused = await start(10);
    expect([refused.status, refused.error.metadata.code]).toEqual([429, "file_too_many_uploads"]);
    await world.act("file.upload.cancel", { upload_id: first });
    expect(await storageUsage(database.pool, world.config, world.owner)).toMatchObject({ reservedBytes: 990, openIngests: 99 });
    expect((await start(10)).status).toBe(200);
  });

  it("creates the storage once and never on top of missing objects", async () => {
    const root = join(world.config.rainverHome, "storage", "files");
    await world.begin(10);
    expect(await readdir(root)).toEqual([".rainver-file-store"]);
    await rm(root, { recursive: true });
    const refused = await start(10);
    expect([refused.status, refused.error.metadata.code]).toEqual([503, "file_store_unavailable"]);
    await expect(readdir(root)).rejects.toThrow("ENOENT");
  });

  it("refuses a place that cannot take the file before any byte is sent", async () => {
    const begin = (target: unknown, size = 10) => world.act("file.upload.begin", { file_name: "a.pdf", byte_size: size, target });
    const reading = { kind: "reading", project_id: world.project };
    for (const target of [
      { ...READING, visibility: "private" }, { kind: "project_document", project_id: world.project, visibility: "space_shared" },
      { kind: "project_document", project_id: null }, { kind: "elsewhere", project_id: null },
    ]) expect((await begin(target)).status).toBe(422);
    expect((await begin(READING, 0)).status).toBe(422);
    expect((await begin(reading)).status).toBe(200);
    world.as(world.member);
    expect((await begin(reading)).status).toBe(404);
    world.as(world.owner);
    await database.pool.query("UPDATE projects SET status = 'archived' WHERE id = $1", [world.project]);
    expect((await begin(reading)).status).toBe(409);
    const restore = fileUseSites.__detachForTests();
    try {
      const refused = await begin(READING);
      expect([refused.status, refused.error.metadata.code]).toEqual([422, "file_target_unavailable"]);
    } finally {
      restore();
    }
  });
});

describe("opening an unfinished upload", () => {
  it("serves its uploader the bytes that have arrived, as a part of the whole", async () => {
    const bytes = pdf("y".repeat(20_000)), id = await world.begin(bytes.length, { name: "论文.pdf" });
    const read = (range?: string, query = "") => world.app.inject({ url: `${url(id)}/content${query}`, headers: range ? { range } : {} });
    expect((await read("bytes=0-9")).statusCode).toBe(409);
    await world.patch(id, 0, bytes.subarray(0, 2000));
    const early = await read("bytes=0-99");
    expect([early.statusCode, early.headers["content-type"]]).toEqual([206, "application/octet-stream"]);
    await world.patch(id, 2000, bytes.subarray(2000, 10_000));
    const part = await read("bytes=100-9999", "?disposition=inline");
    expect(part.statusCode).toBe(206);
    expect(part.rawPayload).toEqual(bytes.subarray(100, 10_000));
    expect(part.headers).toMatchObject({
      "content-range": `bytes 100-9999/${bytes.length}`, "content-type": "application/pdf", "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'", "content-disposition": expect.stringMatching(/^inline;/),
    });
    for (const range of ["bytes=100-10000", "bytes=-10", "bytes=9000-", undefined]) {
      const refused = await read(range);
      expect([refused.statusCode, refused.json().code]).toEqual([409, "file_bytes_not_received"]);
      expect(refused.headers).toMatchObject(SAFE_HEADERS);
    }
    expect((await read(`bytes=${bytes.length}-`)).statusCode).toBe(416);
    await world.patch(id, 10_000, bytes.subarray(10_000));
    expect((await read()).rawPayload).toEqual(bytes);
    await world.verify(id);
    expect((await read("bytes=-6")).rawPayload).toEqual(bytes.subarray(-6));
    world.as(world.member);
    const foreign = await read("bytes=0-9");
    expect([foreign.statusCode, foreign.headers]).toEqual([404, expect.objectContaining(SAFE_HEADERS)]);
    world.as(world.owner);
    const receipt = (await world.commit(id)).data;
    expect((await read("bytes=0-9")).statusCode).toBe(404);
    expect(await state(id)).toMatchObject({ state: "committed", receipt });
  });

  it("never calls arriving markup anything but text", async () => {
    const bytes = Buffer.from(`<!doctype html><script>alert(1)</script>${"é".repeat(5000)}`);
    const id = await world.begin(bytes.length, { name: "page.html", target: { kind: "project_document", project_id: world.project } });
    await world.patch(id, 0, bytes.subarray(0, 6000));
    const answer = await world.app.inject({ url: `${url(id)}/content?disposition=inline`, headers: { range: "bytes=0-99" } });
    expect(answer.headers["content-type"]).toBe("text/plain; charset=utf-8");
  });
});
