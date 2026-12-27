import { randomUUID } from "node:crypto";
import { mkdir, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONTENT_VERIFY_JOB, enqueueContentVerification, registerContentVerificationJob, verifyContent } from "../src/modules/files/contentVerification.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { pdf, sha256 } from "./support/fileWorld.js";
import { claimJobForHandler } from "./support/jobClaim.js";
import { startRacing, waitForBlockedBy, waitForLockWaiter } from "./support/lockWait.js";
import { resetTables } from "./support/resetTables.js";
import { savedOriginals, type SavedOriginals } from "./support/savedOriginals.js";
import { useTestDatabase } from "./support/testDatabase.js";

const database = useTestDatabase(import.meta.filename, { max: 6 });
const db = () => database.pool;
let world: SavedOriginals;

beforeEach(async () => {
  await resetTables(db(), ["file_uses", "file_versions", "files", "file_blob_locations", "file_blobs", "file_ingests", "jobs", "artifacts", "source_items"], { cascade: true });
  world = await savedOriginals(database);
  await world.seedPeople();
});
afterEach(() => world.close());

/** A content with copies of it, as its rows; the first copy has the last id. Without `verified` nothing has read it yet. */
async function content(copies: { bucket: "files" | "artifacts"; key: string; state?: string; checkedDaysAgo?: number }[], verified = true): Promise<string> {
  const blob = randomUUID();
  await db().query(
    `INSERT INTO file_blobs (id, space_id, sha256, byte_size, media_type, verified_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, now())`,
    [blob, world.space, ...(verified ? [sha256(Buffer.from(blob)), 1, "application/pdf", new Date()] : [null, null, null, null])]);
  for (const [index, { bucket, key, state = "available", checkedDaysAgo }] of copies.entries()) {
    await db().query(
      `INSERT INTO file_blob_locations (id, space_id, blob_id, backend, bucket, object_key, state, checked_at, delete_after, created_at)
       VALUES ($1, $2, $3, 'server_local', $4, $5, $6::text, now() - make_interval(days => $7), CASE WHEN $6::text = 'deleting' THEN now() END, now())`,
      [`${9 - index}${randomUUID().slice(1)}`, world.space, blob, bucket, key, state, checkedDaysAgo ?? null]);
  }
  return blob;
}

async function verifyAll(): Promise<unknown> {
  const { rows, space, config } = world;
  await enqueueContentVerification(db());
  const job = (await rows("SELECT id FROM jobs WHERE job_type = $1 AND status = 'pending' AND space_id = $2", [CONTENT_VERIFY_JOB, space]))[0];
  const registry = new JobHandlerRegistry();
  registerContentVerificationJob(registry, config);
  return registry.dispatch(await claimJobForHandler(db(), job.id));
}

describe("the migration that takes the paths away", () => {
  it("adds what a build before files saved since as the next version, also of content that is known by now", async () => {
    const { rows, item, artifact, capture, savedPdf, versionsOf, joinAll } = world;
    const paper = await item(), first = await savedPdf(paper, pdf("one"));
    await joinAll();
    const second = await savedPdf(paper, pdf("two")), other = await item(), further = await artifact(first.path);
    await capture(other, further, null);
    await joinAll();
    const versions = await versionsOf(paper);
    expect(versions).toMatchObject([{ artifact: first.artifact, ordinal: 1 }, { artifact: second.artifact, ordinal: 2 }]);
    expect(new Set(versions.map((version) => version.file_id)).size).toBe(1);
    expect(await versionsOf(other)).toMatchObject([{ artifact: further, ordinal: 1, blob_id: versions[0].blob_id }]);
    expect(await rows("SELECT id FROM artifacts WHERE storage_path IS NOT NULL")).toEqual([]);
  });

  it("gives up a second copy beside a good one, and no other", async () => {
    const { rows, artifact, joinAll } = world;
    // An Artifact that nothing captured did not join, so its path alone leads to its bytes.
    await artifact("named.pdf");
    await content([{ bucket: "files", key: "one", checkedDaysAgo: 5 }, { bucket: "artifacts", key: "beside.pdf", checkedDaysAgo: 1 }]);
    await content([{ bucket: "artifacts", key: "older.pdf", checkedDaysAgo: 5 }, { bucket: "artifacts", key: "newer.pdf", checkedDaysAgo: 1 }, { bucket: "artifacts", key: "never.pdf" }]);
    await content([{ bucket: "files", key: "two", checkedDaysAgo: 1 }, { bucket: "artifacts", key: "named.pdf", checkedDaysAgo: 1 }]);
    await content([{ bucket: "files", key: "three", state: "missing", checkedDaysAgo: 1 }, { bucket: "artifacts", key: "last.pdf", checkedDaysAgo: 1 }]);
    await content([{ bucket: "artifacts", key: "unread.pdf" }, { bucket: "artifacts", key: "unread too.pdf" }], false);
    await content([{ bucket: "artifacts", key: "alone.pdf", checkedDaysAgo: 1 }]);
    await joinAll();
    expect(await rows("SELECT object_key, delete_after BETWEEN now() + interval '23 hours' AND now() + interval '24 hours' AS in_a_day FROM file_blob_locations WHERE state = 'deleting' ORDER BY object_key"))
      .toEqual(["beside.pdf", "never.pdf", "older.pdf"].map((object_key) => ({ object_key, in_a_day: true })));
    expect(await rows("SELECT state, count(*)::int AS n FROM file_blob_locations GROUP BY state ORDER BY state"))
      .toEqual([{ state: "available", n: 8 }, { state: "deleting", n: 3 }, { state: "missing", n: 1 }]);
  });

  it("refuses a path beside a file, and takes that of a save which was under way", async () => {
    const { rows, space, artifact, savedPdf, item, joinAll } = world;
    const known = await savedPdf(await item(), pdf("known"));
    await joinAll();
    const [{ file_version_id: version }] = await rows("SELECT file_version_id FROM artifacts WHERE id = $1", [known.artifact]);
    // As the build before this migration saves: the version, and the path beside it.
    const saved = randomUUID(), both = (id: string): [string, unknown[]] => [
      `INSERT INTO artifacts (id, space_id, artifact_type, title, storage_path, mime_type, exportable, export_formats_json, file_version_id, created_at, updated_at)
       VALUES ($1, $2, 'source_raw_snapshot', 'Saved', 'its/path.pdf', 'application/pdf', false, '[]', $3, now(), now())`, [id, space, version]];
    await expect(db().query(...both(saved))).rejects.toMatchObject({ code: "23514", constraint: "ck_artifacts_file_or_path" });
    await expect(artifact("its/own.pdf")).resolves.toBeTruthy();
    await db().query("DELETE FROM artifacts WHERE storage_path IS NOT NULL; ALTER TABLE artifacts DROP CONSTRAINT ck_artifacts_file_or_path");
    const writer = await db().connect();
    try {
      await writer.query("BEGIN");
      await writer.query(...both(saved));
      const pid = (await writer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      const migrating = startRacing(joinAll());
      await waitForBlockedBy(db(), pid, { settled: migrating.settled });
      await writer.query("COMMIT");
      await migrating.outcome;
    } finally {
      await writer.query("ROLLBACK").catch(() => undefined);
      writer.release();
    }
    expect(await rows("SELECT id, file_version_id, storage_path, access_revision FROM artifacts ORDER BY id"))
      .toEqual([known.artifact, saved].sort().map((id) => ({ id, file_version_id: version, storage_path: null, access_revision: 0 })));
  });

  it("joins an original whose item moved to a Project while the migration waited for it", async () => {
    const { rows, project, item, savedPdf, versionsOf, joinAll } = world;
    const moving = await item(), saved = await savedPdf(moving, pdf("moving")), holder = await db().connect();
    try {
      await holder.query("BEGIN");
      await holder.query("UPDATE source_items SET project_id = $2 WHERE id = $1", [moving, project]);
      const pid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      const migrating = startRacing(joinAll());
      await waitForBlockedBy(db(), pid, { settled: migrating.settled });
      await holder.query("COMMIT");
      await migrating.outcome;
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
    expect(await versionsOf(moving)).toMatchObject([{ artifact: saved.artifact, ordinal: 1, project_id: project, holder_user_id: null }]);
    expect(await rows("SELECT id FROM artifacts WHERE storage_path IS NOT NULL")).toEqual([]);
  });

  it("leaves another body to raise the revision", async () => {
    const { rows, item, artifact, savedPdf, joinAll } = world;
    const revision = async (id: string) => (await rows("SELECT access_revision FROM artifacts WHERE id = $1", [id]))[0].access_revision;
    const { artifact: id } = await savedPdf(await item(), pdf("one")), other = await savedPdf(await item(), pdf("two"));
    await joinAll();
    expect(await revision(id)).toBe(0);
    const [{ file_version_id }] = await rows("SELECT file_version_id FROM artifacts WHERE id = $1", [other.artifact]);
    const inline = await artifact(null), replaced = await artifact("x/a.pdf"), rewritten = await artifact("x/b.pdf");
    for (const each of [id, inline]) await db().query("UPDATE artifacts SET file_version_id = $2 WHERE id = $1", [each, file_version_id]);
    await db().query("UPDATE artifacts SET file_version_id = $2, storage_path = NULL WHERE id = $1", [replaced, file_version_id]);
    await db().query("UPDATE artifacts SET storage_path = 'x/c.pdf' WHERE id = $1", [rewritten]);
    expect(await Promise.all([id, inline, replaced, rewritten].map(revision))).toEqual([1, 1, 1, 1]);
  });
});

describe("verification of joined originals", () => {
  it("records what is there and names what is missing, changed or not a PDF", async () => {
    const { config, put, item, savedPdf, blobOf, joinAll } = world;
    const good = await savedPdf(await item(), pdf("good")), lost = await savedPdf(await item(), pdf("lost"));
    const changed = await savedPdf(await item(), pdf("before")), empty = await savedPdf(await item(), Buffer.alloc(0), null);
    const notPdf = await savedPdf(await item(), Buffer.from("<html>"), null);
    await joinAll();
    await unlink(join(config.artifactStorageRoot, lost.path));
    await put(changed.path, pdf("after"));
    expect(await verifyAll()).toEqual({ verified: 1, missing: 1, damaged: 3 });
    expect(await blobOf(good)).toMatchObject({ sha256: sha256(pdf("good")), byte_size: String(pdf("good").length), media_type: "application/pdf", state: "available" });
    expect((await blobOf(good)).verified_at).not.toBeNull();
    expect((await blobOf(lost)).state).toBe("missing");
    for (const bad of [changed, empty, notPdf]) expect(await blobOf(bad)).toMatchObject({ state: "damaged", verified_at: null });
    // Nothing is left to read, so nothing is asked for again.
    expect(await enqueueContentVerification(db())).toBe(0);
  });

  it("merges identical originals, keeps one copy, and one more that an Artifact still opens by its path", async () => {
    const { rows, item, artifact, savedPdf, blobOf, joinAll } = world;
    const same = pdf("same"), saved = [await savedPdf(await item(), same), await savedPdf(await item(), same, null), await savedPdf(await item(), same, null)] as const;
    await joinAll();
    const kept = (await rows("SELECT object_key FROM file_blob_locations ORDER BY blob_id")).map((row) => row.object_key);
    // Nothing captured this one, so it did not join.
    await artifact(kept[1]);
    expect(await verifyAll()).toEqual({ verified: 1, merged: 2 });
    expect(new Set((await Promise.all(saved.map(blobOf))).map((blob) => blob.id)).size).toBe(1);
    expect((await rows("SELECT count(*)::int AS n FROM file_blobs"))[0].n).toBe(1);
    expect(Object.fromEntries((await rows("SELECT object_key, state FROM file_blob_locations")).map((row) => [row.object_key, row.state])))
      .toEqual({ [kept[0]]: "available", [kept[1]]: "available", [kept[2]]: "deleting" });
  });

  it("keeps the copy it read when the one that is recorded as good is gone", async () => {
    const { config, item, savedPdf, blobOf, joinAll } = world;
    const same = pdf("same"), lost = await savedPdf(await item(), same), here = await savedPdf(await item(), same);
    await joinAll();
    expect(await verifyContent(config, db(), (await blobOf(lost)).id)).toBe("verified");
    await unlink(join(config.artifactStorageRoot, lost.path));
    expect(await verifyContent(config, db(), (await blobOf(here)).id)).toBe("merged");
    expect([(await blobOf(lost)).state, (await blobOf(here)).state]).toEqual(["missing", "available"]);
  });

  it("starts again when a version appears while it waits, and leaves a content nobody uses alone", async () => {
    const { config, space, rows, put, item, savedPdf, blobOf, joinAll } = world;
    const same = pdf("same"), left = await savedPdf(await item(), same), right = await savedPdf(await item(), same);
    await joinAll();
    await verifyContent(config, db(), (await blobOf(left)).id);
    const waiting = await blobOf(right), [target] = await rows("SELECT file_id FROM file_versions WHERE blob_id = $1", [waiting.id]);
    const writer = await db().connect();
    await writer.query("BEGIN");
    await writer.query("SELECT id FROM files WHERE id = $1 FOR UPDATE", [target.file_id]);
    const merging = verifyContent(config, db(), waiting.id);
    await waitForLockWaiter(db(), { waiters: 1 });
    await writer.query(
      `INSERT INTO file_versions (id, space_id, file_id, ordinal, blob_id, file_name, origin_kind, created_at) VALUES ($1, $2, $3, 2, $4, 'x', 'existing', now())`,
      [randomUUID(), space, target.file_id, waiting.id]);
    await writer.query("COMMIT");
    writer.release();
    expect(await merging).toBe("merged");
    expect((await rows("SELECT DISTINCT blob_id FROM file_versions"))).toEqual([{ blob_id: (await blobOf(left)).id }]);

    const orphan = randomUUID();
    await put("orphan.pdf", same);
    await db().query("INSERT INTO file_blobs (id, space_id, created_at) VALUES ($1, $2, now())", [orphan, space]);
    await db().query(`INSERT INTO file_blob_locations (id, space_id, blob_id, backend, bucket, object_key, state, created_at)
      VALUES ($1, $2, $3, 'server_local', 'artifacts', 'orphan.pdf', 'available', now())`, [randomUUID(), space, orphan]);
    expect(await verifyContent(config, db(), orphan)).toBe("unused");
    expect((await rows("SELECT verified_at FROM file_blobs WHERE id = $1", [orphan]))).toEqual([{ verified_at: null }]);
  });

  it("concludes nothing from storage that is not there, and stops when its worker does", async () => {
    const { config, space, warnings, item, savedPdf, blobOf, joinAll } = world;
    const saved = await savedPdf(await item(), pdf("one"));
    await rm(config.artifactStorageRoot, { recursive: true });
    await mkdir(config.artifactStorageRoot, { recursive: true });
    await joinAll();
    expect(warnings).toEqual(["[files] saved originals cannot be read: file_store_unavailable"]);
    await expect(verifyAll()).rejects.toMatchObject({ name: "JobDeferredError", message: "file_store_unavailable" });
    expect((await blobOf(saved)).state).toBe("available");
    const registry = new JobHandlerRegistry(), stopped = new AbortController();
    registerContentVerificationJob(registry, config);
    stopped.abort(new Error("stopping"));
    await expect(registry.get(CONTENT_VERIFY_JOB)!({ job_id: "x", space_id: space, user_id: null, job_type: CONTENT_VERIFY_JOB, attempts: 1, max_attempts: 3, worker_id: "w", payload: {} },
      stopped.signal)).rejects.toThrow("stopping");
  });
});
