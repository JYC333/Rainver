import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FileReceipt, FileTarget } from "@rainver/protocol";
import { withTransaction } from "../src/db/tx.js";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { artifactsModule } from "../src/modules/artifacts/index.js";
import { __setArtifactIdentityForTests } from "../src/modules/artifacts/routes.js";
import { documentKeys, lockVersionForUse, versionsShown, VERSIONS_SHOWN_LIMIT } from "../src/modules/files/attachments.js";
import { readVersion } from "../src/modules/files/reads.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { readerModule } from "../src/modules/reader/routeModule.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { lockSourceRetrievalRelease } from "../src/modules/sources/retrievalReleaseLocks.js";
import { createFileWorld, pdf, READING, type FileWorld } from "./support/fileWorld.js";
import { startRacing, waitForLockWaiter } from "./support/lockWait.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** What other modules hold and ask before they keep rows of their own for a version. */
const database = useTestDatabase(import.meta.filename, { max: 10 });
let world: FileWorld;

const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const documents = (): FileTarget => ({ kind: "project_document", project_id: world.project });
const hold = (tx: Queryable, versionId: string, userId = world.owner) =>
  lockVersionForUse(tx, { spaceId: world.space, userId }, versionId, lockSourceRetrievalRelease);
const again = (file: FileReceipt, name: string) => world.add(pdf(name), { name, resolution: { kind: "new_version", use: file.use } });
const share = (id: string, visibility: string) => world.act("content.access.update",
  { resource_type: "source_item", resource_id: id, visibility, access_level: "full", project_id: null, grants: [] });

beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterAll(() => fileUseSites.__resetForTests());
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database, { modules: [artifactsModule, readerModule] });
  __setArtifactIdentityForTests({ spaceId: world.space, userId: world.owner });
});
afterEach(async () => {
  __setArtifactIdentityForTests(null);
  if (database.available) await world.close();
});

describe("holding a version", () => {
  it("answers as reading it alone does, and not at all for who cannot", async () => {
    const file = await world.add(pdf("held"));
    const read = await readVersion(database.pool, { spaceId: world.space, userId: world.owner, includeOversight: false }, file.version_id);
    expect(read).toMatchObject({ file_id: file.file_id, version_id: file.version_id, uses: [{ use: file.use }] });
    expect(await withTransaction(database.pool, (tx) => hold(tx, file.version_id))).toEqual(read);
    expect(await withTransaction(database.pool, (tx) => hold(tx, file.version_id, world.member))).toBeNull();
    expect(await withTransaction(database.pool, (tx) => hold(tx, randomUUID()))).toBeNull();
    await world.act("file.use.remove", { use: file.use });
    expect(await withTransaction(database.pool, (tx) => hold(tx, file.version_id))).toBeNull();
  });

  it("lets others hold it too, while a removal, a further version and a changed permission wait", async () => {
    const file = await world.add(pdf("busy"));
    const upload = await world.receive(pdf("busy 2"), { name: "second.pdf" });
    const changes: [string, () => Promise<{ status: number }>][] = [
      ["version", () => world.commit(upload, READING, { kind: "new_version", use: file.use })],
      ["permission", () => share(file.use.id, "space_shared")],
      ["removal", () => world.act("file.use.remove", { use: file.use })],
    ];
    for (const [name, change] of changes) {
      const racing = await withTransaction(database.pool, async (tx) => {
        expect(await hold(tx, file.version_id), name).not.toBeNull();
        // Beside the first: neither waits for the other.
        expect(await withTransaction(database.pool, (other) => hold(other, file.version_id)), name).not.toBeNull();
        const call = startRacing(change());
        await waitForLockWaiter(database.pool, { settled: call.settled });
        expect(call.settled(), name).toBe(false);
        expect(await readVersion(tx, { spaceId: world.space, userId: world.owner, includeOversight: false }, file.version_id), name).toMatchObject({ is_latest: name === "version" });
        return call;
      });
      expect(await racing.outcome, name).toMatchObject({ status: 200 });
    }
  });

  it("refuses when the places changed while it waited", async () => {
    const file = await world.add(pdf("moving"));
    const racing = await withTransaction(database.pool, async (tx) => {
      await tx.query("SELECT id FROM files WHERE id = $1 FOR UPDATE", [file.file_id]);
      const call = startRacing(withTransaction(database.pool, (other) => hold(other, file.version_id)));
      await waitForLockWaiter(database.pool, { settled: call.settled });
      await tx.query("UPDATE file_uses SET first_ordinal = first_ordinal + 1 WHERE file_id = $1", [file.file_id]);
      return call;
    });
    await expect(racing.outcome).rejects.toMatchObject({ statusCode: 409, responseBody: { code: "operation_conflict" } });
  });
});

describe("the Source items of a file", () => {
  it("names those it ever had, found from the version or from an item that shows it, or showed it last", async () => {
    const first = await world.add(pdf("one"), { name: "one.pdf" }), other = await world.add(pdf("two"), { name: "two.pdf" });
    const document = await world.add(pdf("three"), { name: "three.pdf", target: documents() });
    const keys = { file_id: first.file_id, source_item_ids: [first.use.id] };
    expect(await documentKeys(database.pool, world.space, { version_id: first.version_id })).toEqual(keys);
    expect(await documentKeys(database.pool, world.space, { source_item_id: first.use.id })).toEqual(keys);
    expect(await documentKeys(database.pool, world.space, { version_id: document.version_id })).toEqual({ file_id: document.file_id, source_item_ids: [] });
    expect(await documentKeys(database.pool, randomUUID(), { version_id: first.version_id })).toBeNull();
    // The file goes and the item keeps it as its last one, until it shows another; the first file still names the item.
    await world.act("file.use.remove", { use: first.use });
    expect(await documentKeys(database.pool, world.space, { source_item_id: first.use.id })).toEqual(keys);
    expect(await documentKeys(database.pool, world.space, { source_item_id: randomUUID() })).toBeNull();
    expect(await documentKeys(database.pool, world.space, { version_id: first.version_id })).toEqual(keys);
    await rows("UPDATE file_uses SET source_item_id = $2 WHERE file_id = $1", [other.file_id, first.use.id]);
    expect(await documentKeys(database.pool, world.space, { source_item_id: first.use.id })).toEqual({ file_id: other.file_id, source_item_ids: [first.use.id] });
  });
});

describe("the versions that Source items show", () => {
  it("lists them from the first one on for each item, and leaves out an item without a file", async () => {
    const first = await world.add(pdf("one"), { name: "one.pdf" }), second = await again(first, "one again.pdf");
    const gone = await world.add(pdf("gone"), { name: "gone.pdf" }), plain = await world.add(pdf("plain"), { name: "plain.pdf" });
    await world.act("file.use.remove", { use: gone.use });
    const item = (id: string, space = world.space) => ({ space_id: space, source_item_id: id });
    const shown = async (...ids: { space_id: string; source_item_id: string }[]) =>
      new Map((await versionsShown(database.pool, ids)).map((each) => [each.source_item_id, each.version_ids]));
    expect(await shown(item(first.use.id), item(first.use.id), item(gone.use.id), item(plain.use.id), item(randomUUID()))).toEqual(new Map([
      [first.use.id, [second.version_id, first.version_id]], [plain.use.id, [plain.version_id]],
    ]));
    expect(await shown(item(first.use.id, randomUUID()))).toEqual(new Map());
    expect(await shown()).toEqual(new Map());
    await rows("UPDATE file_uses SET first_ordinal = 2 WHERE file_id = $1", [first.file_id]);
    expect(await shown(item(first.use.id))).toEqual(new Map([[first.use.id, [second.version_id]]]));
    await expect(versionsShown(database.pool, Array.from({ length: VERSIONS_SHOWN_LIMIT + 1 }, () => item(first.use.id)))).rejects.toThrow("At most 500");
  });
});
