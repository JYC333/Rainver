import { randomUUID } from "node:crypto";
import { readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FileReceipt, FileTarget } from "@rainver/protocol";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { artifactsModule } from "../src/modules/artifacts/index.js";
import { __setArtifactIdentityForTests } from "../src/modules/artifacts/routes.js";
import { storageUsage } from "../src/modules/files/admission.js";
import * as drawing from "../src/modules/files/coverDrawing.js";
import { drawCovers, FILE_COVER_JOB, requestMissingCovers } from "../src/modules/files/covers.js";
import { sweepObjects } from "../src/modules/files/removals.js";
import { SCRUB_LIMITS, scrubContents } from "../src/modules/files/scrub.js";
import { ReadingService } from "../src/modules/informationDigest/readingService.js";
import { readerModule } from "../src/modules/reader/routeModule.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { createFileWorld, READING, SAFE_HEADERS, type FileWorld } from "./support/fileWorld.js";
import { claimJobForHandler } from "./support/jobClaim.js";
import { encryptedPdf, pagePdf } from "./support/pagePdf.js";
import { startRacing, waitForBlockedBy } from "./support/lockWait.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** Covers of PDFs in one's own Reading and in Projects, drawn by the real process and shown by the real routes. */
const database = useTestDatabase(import.meta.filename);
let world: FileWorld;

beforeEach(async () => {
  world = await createFileWorld(database, { modules: [readerModule, artifactsModule] });
  registerSourceItemFiles();
  registerProjectDocumentFiles();
  as(world.owner);
});
afterEach(async () => {
  vi.restoreAllMocks();
  __setArtifactIdentityForTests(null);
  await world.close();
});

const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const as = (user: string, space = world.space) => { world.as(user, space); __setArtifactIdentityForTests({ spaceId: space, userId: user }); };
const documents = (): FileTarget => ({ kind: "project_document", project_id: world.project });
const covers = () => rows("SELECT d.version_id, d.state, d.object_key, d.media_type, d.width, d.height FROM file_derivatives d LEFT JOIN file_versions v ON v.id = d.version_id ORDER BY v.created_at");
const waiting = async () => (await rows("SELECT id FROM jobs WHERE job_type = $1 AND status = 'pending' ORDER BY created_at", [FILE_COVER_JOB])).map((row) => row.id as string);
const picture = (key: string) => join(world.config.rainverHome, "storage", "files", key);
/** Runs every waiting job as its lane would, and says what each did. */
async function run(signal = new AbortController().signal) {
  const done: Record<string, number>[] = [];
  for (const id of await waiting()) {
    done.push(await drawCovers(world.config, await claimJobForHandler(database.pool, id), signal));
    await rows("UPDATE jobs SET status = 'completed' WHERE id = $1", [id]);
  }
  return done;
}
/** The address of a file's cover, from the address its receipt gave. */
function coverOf(file: FileReceipt): string {
  const url = new URL(file.open_path, "http://rainver"), [, , second, third] = url.pathname.split("/");
  return file.use.kind === "project_document" ? `/api/v1/artifacts/${second}/cover?version_id=${url.searchParams.get("version")}`
    : `/api/v1/reader/source-items/${third}/original/${url.searchParams.get("pdf")}/cover`;
}
const show = (file: FileReceipt) => world.app.inject({ url: coverOf(file) });

it("draws a cover after a PDF was added, outside everybody's quota, and shows it to who reads the file", async () => {
  const before = await waiting();
  const paper = await world.add(pagePdf("paper"), { target: READING }), doc = await world.add(pagePdf("doc"), { target: documents() });
  await world.add(Buffer.from("a text"), { target: documents() });
  // One job waits for all of them.
  expect(await waiting()).toHaveLength(before.length + 1);
  const usage = await storageUsage(world.db, world.config, world.owner);
  for (const file of [paper, doc]) expect((await show(file)).statusCode).toBe(404);
  expect(await run()).toEqual([{ drawn: 2 }]);
  expect(await covers()).toEqual([paper, doc].map((file) => expect.objectContaining({ version_id: file.version_id, state: "ready", media_type: "image/webp", width: 320, height: 453 })));
  expect(await storageUsage(world.db, world.config, world.owner)).toEqual(usage);

  for (const file of [paper, doc]) {
    const shown = await show(file), row = (await covers()).find((each) => each.version_id === file.version_id);
    expect(shown.statusCode).toBe(200);
    expect(shown.rawPayload).toEqual(await readFile(picture(row.object_key)));
    expect(shown.headers).toMatchObject({ ...SAFE_HEADERS, "content-type": "image/webp", "content-disposition": "inline" });
  }
  // What a list is told, so that it asks for no cover that is not there.
  const listed = (await world.app.inject({ url: "/api/v1/artifacts", query: { documents_only: "true", project_id: world.project } })).json();
  expect(listed.items.map((item: any) => [item.id === doc.use.id, item.has_cover]).sort()).toEqual([[false, false], [true, true]]);
  const reading = await new ReadingService(database.pool).list({ spaceId: world.space, userId: world.owner }, { view: "all" }, undefined, { privateLinks: true });
  expect(reading.items.map((item) => [item.source_item_id, item.cover_snapshot_id])).toEqual([[paper.use.id, coverOf(paper).split("/").at(-2)]]);
  // Nothing is left to draw.
  await requestMissingCovers(database.pool);
  expect(await waiting()).toEqual([]);
});

it("shows a cover to nobody who cannot read the file", async () => {
  const other = { space: randomUUID(), owner: randomUUID(), project: randomUUID() }, colleague = randomUUID();
  await seedSpaceOwnerProject(database.pool, { ...other, spaceType: "team" });
  await seedSpaceMember(database.pool, { space: world.space, user: colleague });
  await rows("INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, $4, 'member', 'active', now(), now())",
    [randomUUID(), world.space, world.project, colleague]);
  const own = await world.add(pagePdf("own"), { target: READING }), doc = await world.add(pagePdf("doc"), { target: documents() });
  const shared = await world.add(pagePdf("shared"), { target: { kind: "reading", project_id: world.project, visibility: "space_shared" } });
  await run();
  const seen = async (user: string, space = world.space) => {
    as(user, space);
    return Promise.all([own, doc, shared].map(async (file) => (await show(file)).statusCode));
  };
  expect(await seen(world.owner)).toEqual([200, 200, 200]);
  expect(await seen(colleague)).toEqual([404, 404, 200]);
  expect(await seen(other.owner, other.space)).toEqual([404, 404, 404]);
  await rows("DELETE FROM project_members WHERE user_id = $1", [colleague]);
  const lost = await seen(colleague);
  expect(lost.slice(0, 2)).toEqual([404, 404]);

  as(world.owner);
  for (const file of [own, doc]) {
    expect((await world.act("file.use.remove", { use: file.use })).status).toBe(200);
    expect((await show(file)).statusCode).toBe(404);
  }
  // Out of the recycle bin the same picture is there again.
  expect((await world.act("file.restore", { file_id: own.file_id })).status).toBe(200);
  expect((await show(own)).statusCode).toBe(200);
});

it("records a file that cannot be drawn and goes on with the others", async () => {
  const locked = await world.add(encryptedPdf(), { target: READING }), fine = await world.add(pagePdf("fine"), { target: READING });
  expect(await run()).toEqual([{ failed: 1, drawn: 1 }]);
  const states = new Map((await covers()).map((row) => [row.version_id, row]));
  expect(states.get(locked.version_id)).toMatchObject({ state: "failed", object_key: null, width: null });
  expect(states.get(fine.version_id)).toMatchObject({ state: "ready" });
  expect((await show(locked)).statusCode).toBe(404);
  // It is not tried again every hour.
  await requestMissingCovers(database.pool);
  expect(await waiting()).toEqual([]);
});

it("draws again a cover whose picture was lost, and those of PDFs from before covers", async () => {
  const file = await world.add(pagePdf("lost"), { target: READING });
  await run();
  const [{ object_key: key }] = await covers();
  await rm(picture(key));
  expect((await show(file)).statusCode).toBe(404);
  await rows("UPDATE file_derivatives SET checked_at = NULL");
  await scrubContents(world.config, database.pool, SCRUB_LIMITS);
  expect(await covers()).toEqual([expect.objectContaining({ state: "pending" })]);
  expect(await run()).toEqual([{ drawn: 1 }]);
  expect((await show(file)).statusCode).toBe(200);
  expect((await covers())[0].object_key).not.toBe(key);

  await rows("DELETE FROM file_derivatives");
  await requestMissingCovers(database.pool);
  await requestMissingCovers(database.pool);
  expect(await waiting()).toHaveLength(1);
  expect(await run()).toEqual([{ drawn: 1 }]);
});

it("goes with its file, also when the file is purged while its cover is drawn", async () => {
  const purge = async (file: FileReceipt) => {
    expect((await world.act("file.use.remove", { use: file.use })).status).toBe(200);
    expect((await world.act("file.purge", { file_id: file.file_id })).status).toBe(200);
  };
  const sweep = async () => {
    await rows("UPDATE file_derivatives SET delete_after = now() WHERE state = 'deleting'");
    await sweepObjects(world.config, database.pool);
  };
  const file = await world.add(pagePdf("purged"), { target: READING });
  await run();
  const [{ object_key: key }] = await covers();
  await purge(file);
  expect(await covers()).toEqual([expect.objectContaining({ state: "deleting" })]);
  await sweep();
  expect(await covers()).toEqual([]);
  await expect(readFile(picture(key))).rejects.toMatchObject({ code: "ENOENT" });

  const next = await world.add(pagePdf("purged meanwhile"), { target: READING }), draw = drawing.drawCover;
  let pending = "";
  vi.spyOn(drawing, "drawCover").mockImplementationOnce(async (...of) => {
    pending = (await covers())[0].object_key;
    await purge(next);
    return draw(...of);
  });
  await run();
  expect(await covers()).toEqual([expect.objectContaining({ state: "deleting", object_key: pending })]);
  await sweep();
  expect(await covers()).toEqual([]);
  await expect(readFile(picture(pending))).rejects.toMatchObject({ code: "ENOENT" });
});

it("announces and serves only covers of the present way of drawing", async () => {
  const paper = await world.add(pagePdf("paper"), { target: READING }), doc = await world.add(pagePdf("doc"), { target: documents() });
  await run();
  const announced = async () => {
    const listed = (await world.app.inject({ url: "/api/v1/artifacts", query: { documents_only: "true", project_id: world.project } })).json();
    const reading = await new ReadingService(database.pool).list({ spaceId: world.space, userId: world.owner }, { view: "all" }, undefined, { privateLinks: true });
    return [Boolean(reading.items[0]!.cover_snapshot_id), listed.items.find((item: any) => item.id === doc.use.id).has_cover];
  };
  const served = async () => [(await show(paper)).statusCode, (await show(doc)).statusCode];
  expect([await announced(), await served()]).toEqual([[true, true], [200, 200]]);
  await rows("UPDATE file_derivatives SET spec = spec + 1");
  expect([await announced(), await served()]).toEqual([[false, false], [404, 404]]);
  await requestMissingCovers(database.pool);
  expect(await run()).toEqual([{ drawn: 2 }]);
  expect([await announced(), await served()]).toEqual([[true, true], [200, 200]]);
});

it("lets only the attempt that is waited for publish, whichever ends last, and loses no picture out of sight", async () => {
  const file = await world.add(pagePdf("twice"), { target: READING }), [id] = await waiting(), draw = drawing.drawCover, { signal } = new AbortController();
  const attempts = () => rows("SELECT state, object_key FROM file_derivatives ORDER BY created_at");
  const lost = () => rows("UPDATE jobs SET status = 'pending', claimed_by = NULL WHERE id = $1", [id]);
  const sweep = async () => {
    await rows("UPDATE file_derivatives SET delete_after = now() WHERE state = 'deleting'");
    await sweepObjects(world.config, database.pool);
  };
  let later!: (value?: unknown) => void, begun!: (value?: unknown) => void;
  const goOn = new Promise((resolve) => { later = resolve; }), first = new Promise((resolve) => { begun = resolve; });
  vi.spyOn(drawing, "drawCover").mockImplementationOnce(async (...of) => {
    const drawn = await draw(...of);
    begun();
    await goOn;
    return drawn && { ...drawn, bytes: Buffer.concat([drawn.bytes, Buffer.from("late")]) };
  });
  // The first worker draws for so long that its job goes to another one, which finishes before it.
  const slow = drawCovers(world.config, await claimJobForHandler(database.pool, id!, "first"), signal);
  await first;
  await lost();
  expect(await drawCovers(world.config, await claimJobForHandler(database.pool, id!, "second"), signal)).toEqual({ drawn: 1 });
  const shown = (await show(file)).rawPayload;
  later();
  expect(await slow).toEqual({ superseded: 1 });
  expect((await show(file)).rawPayload).toEqual(shown);
  const [abandoned, published] = await attempts();
  expect([abandoned.state, published.state]).toEqual(["deleting", "ready"]);
  // The late picture was stored under its own key, which its row still names until the sweep has removed it.
  expect((await readFile(picture(abandoned.object_key))).toString("latin1")).toMatch(/late$/);
  await sweep();
  await expect(readFile(picture(abandoned.object_key))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await attempts()).toEqual([published]);
  expect((await show(file)).rawPayload).toEqual(shown);

  // A worker that ended between storing and publishing, after which the PDF cannot be drawn any more.
  await rows("UPDATE file_derivatives SET state = 'pending', width = NULL, height = NULL");
  await lost();
  vi.spyOn(drawing, "drawCover").mockResolvedValueOnce(null);
  expect(await drawCovers(world.config, await claimJobForHandler(database.pool, id!, "third"), signal)).toEqual({ failed: 1 });
  expect(await attempts()).toEqual([{ state: "deleting", object_key: published.object_key }, { state: "failed", object_key: null }]);
  await sweep();
  await expect(readFile(picture(published.object_key))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await attempts()).toEqual([{ state: "failed", object_key: null }]);
});

it("waits for an attempt of another way of drawing at the same PDF, and gives its own abandoned row the next number", async () => {
  await world.add(pagePdf("two builds"), { target: READING });
  const [id] = await waiting(), { signal } = new AbortController();
  vi.spyOn(drawing, "drawCover").mockRejectedValueOnce(new Error("The cover process did not start (127)"));
  await expect(drawCovers(world.config, await claimJobForHandler(database.pool, id!, "first"), signal)).rejects.toThrow("did not start");
  await rows("UPDATE jobs SET status = 'pending', claimed_by = NULL WHERE id = $1", [id]);
  // Another build, whose covers have another number, has an abandoned row too and moves that one out of the way first.
  await rows(`INSERT INTO file_derivatives (id, space_id, version_id, kind, spec, backend, bucket, object_key, media_type, state, created_at)
              SELECT $1, space_id, version_id, kind, spec + 1, backend, bucket, $2, media_type, 'pending', now() FROM file_derivatives`, [randomUUID(), `${world.space}/${randomUUID()}`]);
  const other = await database.pool.connect();
  try {
    await other.query("BEGIN");
    const { rows: [{ pid }] } = await other.query("SELECT pg_backend_pid() AS pid");
    await other.query("SELECT 1 FROM file_versions WHERE id IN (SELECT version_id FROM file_derivatives) FOR NO KEY UPDATE");
    await other.query("UPDATE file_derivatives SET state = 'deleting', delete_after = now() + interval '1 day', spec = -1 WHERE spec = (SELECT max(spec) FROM file_derivatives)");
    const ours = startRacing(drawCovers(world.config, await claimJobForHandler(database.pool, id!, "second"), signal));
    await waitForBlockedBy(database.pool, pid, ours);
    await other.query("COMMIT");
    expect(await ours.outcome).toEqual({ drawn: 1 });
  } finally {
    await other.query("ROLLBACK");
    other.release();
  }
  expect((await rows("SELECT spec, state FROM file_derivatives ORDER BY spec")).map((row) => [Math.min(row.spec, 0), row.state])).toEqual([[-2, "deleting"], [-1, "deleting"], [0, "ready"]]);
});

it("waits for storage that is not mounted, and decides nothing about a PDF it could not try", async () => {
  await world.add(pagePdf("waits"), { target: READING });
  const files = join(world.config.rainverHome, "storage", "files"), [id] = await waiting();
  const job = await claimJobForHandler(database.pool, id!), { signal } = new AbortController();
  await rename(files, `${files}-away`);
  await expect(drawCovers(world.config, job, signal)).rejects.toMatchObject({ name: "JobDeferredError" });
  await rename(`${files}-away`, files);
  // The process could not start, first as `prlimit` is missing and then as its program is: the machine's fault, so the cover still waits.
  vi.stubEnv("PATH", world.config.rainverHome);
  await expect(drawCovers(world.config, job, signal)).rejects.toMatchObject({ code: "ENOENT" });
  vi.unstubAllEnvs();
  vi.spyOn(drawing, "drawCover").mockRejectedValueOnce(new Error("The cover process did not start (127)"));
  await expect(drawCovers(world.config, job, signal)).rejects.toThrow("did not start");
  expect((await covers()).filter((cover) => cover.state !== "deleting")).toEqual([expect.objectContaining({ state: "pending" })]);
  const stopped = AbortSignal.abort(new Error("worker_stopping"));
  await expect(drawCovers(world.config, job, stopped)).rejects.toThrow("worker_stopping");
  expect(await drawCovers(world.config, job, signal)).toEqual({ drawn: 1 });
});
