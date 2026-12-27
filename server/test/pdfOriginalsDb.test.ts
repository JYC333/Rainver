import { randomUUID } from "node:crypto";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { artifactsModule } from "../src/modules/artifacts/index.js";
import { __setArtifactIdentityForTests } from "../src/modules/artifacts/routes.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { readerModule } from "../src/modules/reader/routeModule.js";
import { versionsWithSameContent } from "../src/modules/files/originals.js";
import { ReaderPdfOriginals } from "../src/modules/reader/originals.js";
import { PgReaderRepository } from "../src/modules/reader/repository.js";
import { SourceExtractionWorker } from "../src/modules/sources/extractionWorker.js";
import { saveSourceReadingDocument } from "../src/modules/sources/materialProcessing/documents.js";
import * as pdfExtract from "../src/modules/sources/pdfExtract.js";
import * as pdfOriginals from "../src/modules/sources/pdfOriginals.js";
import { referenceLevel } from "../src/modules/knowledge/claimEvidenceAccess.js";
import { ReaderSourceVersions } from "../src/modules/reader/sourceVersions.js";
import { ensureCurrentPdfText } from "../src/modules/sources/pdfText.js";
import { sharedOriginalVersions } from "../src/modules/sources/retainedOriginals.js";
import { PgSourcePostProcessingRepository } from "../src/modules/sources/postProcessing/repository.js";
import { PgSourcesRepository } from "../src/modules/sources/repository.js";
import { simplePdfBytes } from "./fixtures/simplePdf.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { startMockUpstream, type MockUpstream } from "./support/mockUpstream.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { fixtureServerGuard } from "./support/outboundGuard.js";
import { startRacing, waitForLockWaiter } from "./support/lockWait.js";
import { openedBytes } from "./support/openedPdf.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

const { currentPdfOriginal } = pdfOriginals;
const db = useTestDatabase(import.meta.filename);
const space = randomUUID(), owner = randomUUID(), project = randomUUID(), peer = randomUUID();
const me = { spaceId: space, userId: owner };
let root: string | undefined, config: ReturnType<typeof loadConfig>, upstream: MockUpstream;
let served: { type: string; body: Uint8Array | string };

beforeEach(async () => {
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  root ??= await mkdtemp(join(tmpdir(), "pdf-originals-"));
  config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: root, ARTIFACT_STORAGE_ROOT: join(root, "artifacts") });
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: peer });
  served = { type: "application/pdf", body: simplePdfBytes("First edition") };
  upstream = await startMockUpstream((_request, response) => { response.writeHead(200, { "content-type": served.type }); response.end(served.body); });
});
afterEach(async () => { await upstream.close(); vi.restoreAllMocks(); __setAuthIdentityForTests(null); __setArtifactIdentityForTests(null); });
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

const repo = () => new PgSourcesRepository(db.pool, config);
const originals = () => new ReaderPdfOriginals(db.pool, config);
const bytesOf = async (...named: Parameters<ReaderPdfOriginals["open"]>) => openedBytes(config, db.pool, await originals().open(...named));
const save = async () => (await repo().createManualUrl(me, { url: `${upstream.baseUrl}/${randomUUID()}.pdf`, visibility: "space_shared", queue_content: true })).id as string;
const ask = (item: string, action: string) => repo().itemAction(me, item, { action });
async function work(item: string) {
  const { rows: [job] } = await db.pool.query<{ id: string }>("SELECT id FROM extraction_jobs WHERE source_item_id=$1 AND status='pending' ORDER BY created_at DESC LIMIT 1", [item]);
  return new SourceExtractionWorker(db.pool, config, fixtureServerGuard).runPendingJob(job!.id, space);
}
const row = async (item: string) => (await db.pool.query("SELECT content_state,raw_artifact_id,extracted_artifact_id FROM source_items WHERE id=$1", [item])).rows[0];
const texts = async (item: string) => (await db.pool.query("SELECT id,metadata_json FROM source_snapshots WHERE source_item_id=$1 AND snapshot_type='extracted' ORDER BY captured_at,id", [item])).rows;
/** Where the bytes of an Artifact's version are on the disk. */
const file = async (artifact: string) => join(config.rainverHome, "storage", "files", (await db.pool.query(
  `SELECT l.object_key FROM artifacts a JOIN file_versions v ON v.id=a.file_version_id JOIN file_blob_locations l ON l.blob_id=v.blob_id AND l.state<>'deleting'
    WHERE a.id=$1 ORDER BY l.created_at DESC LIMIT 1`, [artifact])).rows[0].object_key);

it.each(["save", "queue_content", "archive_snapshot"])("%s keeps the PDF original, readable at once, and extracts no text", async (action) => {
  const parse = vi.spyOn(pdfExtract, "extractPdfReaderContent");
  const item = await save();
  if (action !== "save") { await work(item); await ask(item, action); }
  expect((await work(item)).status).toBe("succeeded");
  expect(parse).not.toHaveBeenCalled();
  expect(await row(item)).toMatchObject({ content_state: "snapshot_saved", extracted_artifact_id: null });
  expect(await texts(item)).toEqual([]);

  const { original, text } = await originals().describe(me, item, null);
  expect({ text, current: original?.is_current }).toEqual({ text: "none", current: true });
  expect(await bytesOf(me, item, original!.snapshot_id)).toEqual(Buffer.from(served.body as Uint8Array));
  // The document opens without text instead of being refused, and opening it queues nothing.
  expect(await new PgReaderRepository(db.pool, config).getDocument(me, "source_item", item)).toMatchObject({ plain_text: "" });
  expect((await db.pool.query("SELECT 1 FROM extraction_jobs WHERE source_item_id=$1 AND status='pending'", [item])).rowCount).toBe(0);
  // Fetching the same bytes again keeps the version, so its page links stay good.
  await ask(item, "queue_content"); await work(item);
  expect((await originals().describe(me, item, null)).original?.snapshot_id).toBe(original!.snapshot_id);
});

it("extracts text only when asked, from the saved version without fetching, and once", async () => {
  const parse = vi.spyOn(pdfExtract, "extractPdfReaderContent");
  const item = await save(); await work(item);
  const fetched = upstream.requests.length;
  const { original } = await originals().describe(me, item, null);
  await ask(item, "extract_text");
  expect((await originals().describe(me, item, null)).text).toBe("pending");
  expect((await work(item)).status).toBe("succeeded");
  expect(upstream.requests).toHaveLength(fetched);
  expect(await row(item)).toMatchObject({ content_state: "content_saved" });
  const [saved] = await texts(item);
  expect(saved.metadata_json).toMatchObject({ raw_source_snapshot_id: original!.snapshot_id, fetched_url: expect.stringContaining(upstream.baseUrl) });
  expect(await originals().describe(me, item, null)).toMatchObject({ text: "current", original: { snapshot_id: original!.snapshot_id } });

  await ask(item, "extract_text"); await work(item);
  expect(parse).toHaveBeenCalledTimes(1);
  expect(await texts(item)).toHaveLength(1);
});

it("serves a text request that joins a fetch already pending", async () => {
  const item = await save(); await work(item);
  await ask(item, "queue_content"); await ask(item, "extract_text");
  expect((await db.pool.query("SELECT 1 FROM extraction_jobs WHERE source_item_id=$1 AND status='pending'", [item])).rowCount).toBe(1);
  await work(item);
  expect(await texts(item)).toHaveLength(1);
});

it("keeps the original readable when its text cannot be extracted", async () => {
  const item = await save(); await work(item);
  vi.spyOn(pdfExtract, "extractPdfReaderContent").mockRejectedValue(new Error("no text layer"));
  await ask(item, "extract_text");
  expect((await work(item)).status).toBe("failed");
  expect(await row(item)).toMatchObject({ content_state: "snapshot_saved" });
  const { original, text } = await originals().describe(me, item, null);
  expect(text).toBe("failed");
  expect((await bytesOf(me, item, original!.snapshot_id)).subarray(0, 5).toString()).toBe("%PDF-");
});

it("does not call an item failed when an Agent's reading stands beside a PDF whose text cannot be extracted", async () => {
  const item = await save(); await work(item);
  await saveSourceReadingDocument(db.pool, { spaceId: space, itemId: item, agentProvided: true, document: { ...await pdfExtract.extractPdfReaderContent(simplePdfBytes("Summary"), null), extraction_method: "agent_provided_v1" } });
  const { original } = await originals().describe(me, item, null);
  expect(original).toMatchObject({ is_current: true });
  vi.spyOn(pdfExtract, "extractPdfReaderContent").mockRejectedValue(new Error("no text layer"));
  await ask(item, "extract_text");
  expect((await work(item)).status).toBe("failed");
  expect(await row(item)).toMatchObject({ content_state: "content_saved" });
  expect((await originals().describe(me, item, null)).original).toEqual(original);
});

it("binds a link and an older text to their own version, and never opens a PDF that a newer page replaced", async () => {
  const item = await save(); await work(item);
  await ask(item, "extract_text"); await work(item);
  const first = (await originals().describe(me, item, null)).original!, [text] = await texts(item);
  served.body = simplePdfBytes("Second edition");
  await ask(item, "queue_content"); await work(item);
  const second = await originals().describe(me, item, null);
  expect(second.original!.snapshot_id).not.toBe(first.snapshot_id);
  expect(second.text).toBe("other_version");
  for (const named of [first.snapshot_id, text.id])
    expect((await originals().describe(me, item, named)).original).toMatchObject({ snapshot_id: first.snapshot_id, is_current: false });
  expect(await bytesOf(me, item, first.snapshot_id)).toEqual(Buffer.from(simplePdfBytes("First edition")));

  served = { type: "text/html", body: "<html><body><article><p>The page is now an article.</p></article></body></html>" };
  await ask(item, "queue_content"); expect((await work(item)).status).toBe("succeeded");
  expect((await row(item)).raw_artifact_id).not.toBeNull();
  expect(await currentPdfOriginal(db.pool, space, item)).toBeNull();
  expect((await originals().describe(me, item, null)).original).toBeNull();
  expect((await new PgReaderRepository(db.pool, config).getDocument(me, "source_item", item))?.plain_text).toContain("now an article");
});

it("keeps extracting an ordinary page's text when it is saved, and refuses a response that only claims to be a PDF", async () => {
  served = { type: "text/html", body: "<html><body><article><p>Tide pools at dusk.</p></article></body></html>" };
  const page = await save(); await work(page);
  expect(await row(page)).toMatchObject({ content_state: "content_saved" });
  expect((await originals().describe(me, page, null)).original).toBeNull();
  served = { type: "application/pdf", body: "<html>login</html>" };
  const fake = await save();
  expect((await work(fake)).status).toBe("failed");
  expect(await row(fake)).toMatchObject({ content_state: "extraction_failed", raw_artifact_id: null });
});

it("checks the item, the version and its file on every request, and says when the file is missing or damaged", async () => {
  const item = await save(); await work(item);
  const other = await save(); await work(other);
  const version = (await originals().describe(me, item, null)).original!.snapshot_id;
  const foreign = (await originals().describe(me, other, null)).original!.snapshot_id;
  const app = buildModuleServer(config, [readerModule, artifactsModule]);
  const read = (user: string, at = version, of = item, inSpace = space) => {
    __setAuthIdentityForTests({ userId: user, spaceId: inSpace });
    return app.inject({ url: `/api/v1/reader/source-items/${of}/original/${at}/content` });
  };
  try {
    const ok = await read(peer);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers).toMatchObject({ "content-type": "application/pdf", "cache-control": expect.stringContaining("no-store"), "x-content-type-options": "nosniff" });
    expect((await read(peer, foreign)).statusCode).toBe(404);
    expect((await read(peer, version, item, randomUUID())).statusCode).toBe(404);
    const artifact = (await row(item)).raw_artifact_id as string;
    // Reading in place grants no export of the archived file.
    expect((await db.pool.query("SELECT exportable FROM artifacts WHERE id=$1", [artifact])).rows[0].exportable).toBe(false);

    await db.pool.query("UPDATE source_snapshots SET visibility='private' WHERE id=$1", [version]);
    expect((await read(peer)).statusCode).toBe(404);
    expect((await originals().describe({ spaceId: space, userId: peer }, item, null)).original).toBeNull();
    await db.pool.query("UPDATE source_snapshots SET visibility='space_shared' WHERE id=$1", [version]);
    await db.pool.query("UPDATE source_items SET visibility='private' WHERE id=$1", [item]);
    expect((await read(peer)).statusCode).toBe(404);

    await writeFile(await file(artifact), "%PDF-1.4 truncated");
    expect((await read(owner)).statusCode).toBe(422);
    __setArtifactIdentityForTests({ spaceId: space, userId: owner });
    await writeFile(await file(artifact), "not a pdf");
    expect((await app.inject({ url: `/api/v1/artifacts/${artifact}/content` })).statusCode).toBe(422);
    await unlink(await file(artifact));
    expect((await read(owner)).statusCode).toBe(410);
    expect((await app.inject({ url: `/api/v1/artifacts/${artifact}/content` })).statusCode).toBe(410);
    // Fetching the same bytes again repairs a lost file and keeps its version, so its page links stay good.
    await ask(item, "queue_content"); await work(item);
    expect((await originals().describe(me, item, null)).original!.snapshot_id).toBe(version);
    expect((await read(owner)).rawPayload).toEqual(Buffer.from(served.body as Uint8Array));
  } finally { await app.close(); }
});

const job = async (item: string) => (await db.pool.query("SELECT status,error_message,metadata_json,source_snapshot_id FROM extraction_jobs WHERE source_item_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1", [item])).rows[0];
const runJob = (id: string) => new SourceExtractionWorker(db.pool, config, fixtureServerGuard).runPendingJob(id, space);
const pendingId = async (item: string) => (await db.pool.query("SELECT id FROM extraction_jobs WHERE source_item_id=$1 AND status='pending' ORDER BY created_at DESC LIMIT 1", [item])).rows[0].id as string;
const given = async (item: string) => (await new PgSourcePostProcessingRepository(db.pool).loadExtractedTextInputs(space, [item], 500)).snippets.get(item);
/** Holds one PDF's parsing until released: the text of a version is under way while something else happens. */
function heldParse() {
  const real = pdfExtract.extractPdfReaderContent;
  let release!: () => void, reached!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), entered = new Promise<void>(resolve => { reached = resolve; });
  const spy = vi.spyOn(pdfExtract, "extractPdfReaderContent").mockImplementationOnce(async (...input) => { reached(); await gate; return real(...input); });
  return { entered, release, spy };
}

it("keeps V1's late text as V1's history when V2 was saved while it was being read, and goes on to V2", async () => {
  const item = await save(); await work(item);
  const first = (await originals().describe(me, item, null)).original!.snapshot_id;
  await ask(item, "extract_text");
  const held = heldParse(), reading = runJob(await pendingId(item));
  await held.entered;
  // V2 is archived by another worker, on its own connection, before V1's text commits.
  served.body = simplePdfBytes("Second edition");
  await ask(item, "archive_snapshot");
  const archive = (await db.pool.query("SELECT id FROM extraction_jobs WHERE source_item_id=$1 AND job_type='snapshot'", [item])).rows[0]?.id as string | undefined;
  // One user's archive is its own request even while text is under way.
  expect(archive).toBeDefined();
  expect((await runJob(archive!)).status).toBe("succeeded");
  const second = (await originals().describe(me, item, null)).original!.snapshot_id;
  expect(second).not.toBe(first);
  // Between the two, no reader of "current" gets V1's words.
  expect(await sharedOriginalVersions(db.pool, space, [owner], { itemIds: [item] })).toEqual([]);
  held.release();
  expect((await reading).status).toBe("succeeded");

  const current = await row(item), saved = await texts(item);
  expect(saved.map(text => text.metadata_json.raw_source_snapshot_id)).toEqual([first, second]);
  expect(current.raw_artifact_id).toBe((await currentPdfOriginal(db.pool, space, item))!.artifact_id);
  expect((await currentPdfOriginal(db.pool, space, item))!.snapshot_id).toBe(second);
  expect((await new PgReaderRepository(db.pool, config).getDocument(me, "source_item", item))?.plain_text).toContain("Second edition");
  expect((await sharedOriginalVersions(db.pool, space, [owner], { itemIds: [item] }))[0]).toMatchObject({ snapshot_id: saved[1].id, plain_text: expect.stringContaining("Second edition") });
  expect((await sharedOriginalVersions(db.pool, space, [owner], { snapshotIds: [saved[0].id] }))[0]?.plain_text).toContain("First edition");
  expect(await given(item)).toContain("Second edition");
});

it("orders versions by when they were captured, not by which save committed last", async () => {
  const item = await save();
  await work(item);
  served.body = simplePdfBytes("Between editions"); await ask(item, "queue_content");
  const slowJob = await pendingId(item);
  const client = await db.pool.connect();
  let slow!: ReturnType<typeof runJob>;
  const artifact = randomUUID(), snapshot = randomUUID();
  try {
  await client.query("BEGIN"); await client.query("SELECT id FROM source_items WHERE id=$1 FOR UPDATE", [item]);
  slow = runJob(slowJob);
  await vi.waitFor(async () => expect((await db.pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%source_items%FOR UPDATE%'")).rows[0].n).toBeGreaterThan(0));
  // The newer capture lands under the lock the slow save is waiting for.
  await client.query(`INSERT INTO artifacts(id,space_id,artifact_type,title,storage_path,mime_type,exportable,export_formats_json,canonical_format,preview,created_at,updated_at,visibility,access_level,owner_user_id,trust_level)
    SELECT $1,space_id,'source_raw_snapshot','later',$3,'application/pdf',false,'[]','pdf',false,now(),now(),visibility,access_level,owner_user_id,'medium' FROM source_items WHERE id=$2`, [artifact, item, `${space}/${artifact}.pdf`]);
  await client.query(`INSERT INTO source_snapshots(id,space_id,source_item_id,snapshot_type,artifact_id,content_hash,capture_method,trust_level,metadata_json,captured_at,created_at,updated_at,owner_user_id,visibility,access_level)
    SELECT $1,space_id,id,'raw',$3,'later','snapshot','normal','{}',clock_timestamp()+interval '1 second',now(),now(),owner_user_id,visibility,access_level FROM source_items WHERE id=$2`, [snapshot, item, artifact]);
  await client.query("UPDATE source_items SET raw_artifact_id=$2 WHERE id=$1", [item, artifact]);
  await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  expect((await slow).status).toBe("succeeded");
  expect((await currentPdfOriginal(db.pool, space, item))!.snapshot_id).toBe(snapshot);
  expect((await row(item)).raw_artifact_id).toBe(artifact);
  expect((await db.pool.query("SELECT 1 FROM source_snapshots WHERE source_item_id=$1 AND snapshot_type='raw'", [item])).rowCount).toBe(3);
});

it.each(["before the claim", "while fetching"])("gives one result when text is asked for %s, without a second fetch", async when => {
  const item = await save(), id = await pendingId(item);
  const parse = vi.spyOn(pdfExtract, "extractPdfReaderContent");
  if (when === "before the claim") { await ask(item, "extract_text"); expect((await runJob(id)).status).toBe("succeeded"); }
  else {
    const answer = served; let asked: Promise<unknown> | undefined;
    await upstream.close();
    upstream = await startMockUpstream(async (_request, response) => { asked ??= ask(item, "extract_text"); await asked; response.writeHead(200, { "content-type": answer.type }); response.end(answer.body); });
    await db.pool.query("UPDATE source_items SET source_uri=$2 WHERE id=$1", [item, `${upstream.baseUrl}/paper.pdf`]);
    expect((await runJob(id)).status).toBe("succeeded");
  }
  expect((await db.pool.query("SELECT 1 FROM extraction_jobs WHERE source_item_id=$1", [item])).rowCount).toBe(1);
  expect(upstream.requests).toHaveLength(1); expect(parse).toHaveBeenCalledTimes(1);
  expect(await originals().describe(me, item, null)).toMatchObject({ text: "current", original: { is_current: true } });
});

it("never loses a refetch that joins a fetch already running", async () => {
  const item = await save(); await work(item); await ask(item, "queue_content");
  const id = await pendingId(item); let asked: Promise<unknown> | undefined;
  await upstream.close();
  upstream = await startMockUpstream(async (_request, response) => {
    const body = simplePdfBytes(asked ? "Changed edition" : "First edition");
    asked ??= repo().itemAction(me, item, { action: "extract_text", refetch: true }); await asked;
    response.writeHead(200, { "content-type": "application/pdf" }); response.end(body);
  });
  await db.pool.query("UPDATE source_items SET source_uri=$2 WHERE id=$1", [item, `${upstream.baseUrl}/paper.pdf`]);
  expect((await runJob(id)).status).toBe("succeeded");
  expect(upstream.requests).toHaveLength(2);
  expect(await given(item)).toContain("Changed edition");
  expect((await job(item)).metadata_json).not.toHaveProperty("refetch_again");
});

it("keeps an archive that text was joined to a success, with the text's failure on record and no text passed off", async () => {
  const item = await save(); await work(item);
  await ask(item, "archive_snapshot"); await ask(item, "extract_text");
  vi.spyOn(pdfExtract, "extractPdfReaderContent").mockRejectedValue(new Error("no text layer"));
  expect((await work(item)).status).toBe("succeeded");
  const { original, text } = await originals().describe(me, item, null);
  expect(text).toBe("failed");
  expect(await job(item)).toMatchObject({ error_message: "no text layer", metadata_json: { text_error: { snapshot_id: original!.snapshot_id, message: "no text layer" } } });
  expect(await bytesOf(me, item, original!.snapshot_id)).toEqual(Buffer.from(served.body as Uint8Array));
});

it("fails the job, and says so, when the text of a just saved PDF cannot be stored", async () => {
  const item = await save(); await ask(item, "extract_text");
  await db.pool.query(`CREATE FUNCTION refuse_text() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'storage fault'; END $$;
    CREATE TRIGGER refuse_text BEFORE INSERT ON source_snapshots FOR EACH ROW WHEN (NEW.snapshot_type='extracted') EXECUTE FUNCTION refuse_text()`);
  try { expect((await work(item)).status).toBe("failed"); }
  finally { await db.pool.query("DROP TRIGGER refuse_text ON source_snapshots; DROP FUNCTION refuse_text()"); }
  expect((await job(item)).error_message).toContain("storage fault");
  expect(await row(item)).toMatchObject({ content_state: "snapshot_saved" });
  expect((await originals().describe(me, item, null)).text).toBe("failed");
});

it.each(["missing", "damaged"])("does not call a %s original saved when its text is asked for, and never turns to the address", async state => {
  const item = await save(); await work(item);
  const fetched = upstream.requests.length, path = await file((await row(item)).raw_artifact_id);
  if (state === "missing") await unlink(path); else await writeFile(path, "%PDF-1.4 other bytes");
  await ask(item, "extract_text");
  expect((await work(item)).status).toBe("failed");
  expect(upstream.requests).toHaveLength(fetched);
  expect(await row(item)).toMatchObject({ content_state: "extraction_failed" });
});

it("binds a failed text to its version: V2 does not inherit V1's failure, and older text stays in reach", async () => {
  const item = await save(); await work(item);
  const first = (await originals().describe(me, item, null)).original!.snapshot_id;
  vi.spyOn(pdfExtract, "extractPdfReaderContent").mockRejectedValueOnce(new Error("no text layer"));
  await ask(item, "extract_text"); await work(item);
  expect((await originals().describe(me, item, null)).text).toBe("failed");
  served.body = simplePdfBytes("Second edition"); await ask(item, "queue_content"); await work(item);
  expect(await originals().describe(me, item, null)).toMatchObject({ text: "none", other_text: false });
  expect((await originals().describe(me, item, first)).text).toBe("failed");
  await ask(item, "extract_text"); await work(item);
  const second = await originals().describe(me, item, null);
  expect(second).toMatchObject({ text: "current", other_text: false });
  served.body = simplePdfBytes("Third edition"); await ask(item, "queue_content"); await work(item);
  vi.mocked(pdfExtract.extractPdfReaderContent).mockRejectedValueOnce(new Error("no text layer"));
  await ask(item, "extract_text"); await work(item);
  expect(await originals().describe(me, item, null)).toMatchObject({ text: "failed", other_text: true, text_snapshot_id: null });
  expect(await originals().describe(me, item, second.original!.snapshot_id)).toMatchObject({ text: "current", text_snapshot_id: second.text_snapshot_id });
});

it("prepares the saved version's text for an authorized analysis without the address, once, and refuses by name when it cannot", async () => {
  const item = await save(); await work(item); await ask(item, "extract_text"); await work(item);
  served.body = simplePdfBytes("Second edition"); await ask(item, "queue_content"); await work(item);
  expect(await given(item)).toBeUndefined();
  const fetched = upstream.requests.length, parse = vi.spyOn(pdfExtract, "extractPdfReaderContent");
  const input = { identity: me, itemId: item, source: "test" };
  expect(await Promise.all([ensureCurrentPdfText(db.pool, config, input), ensureCurrentPdfText(db.pool, config, input)])).toEqual(["ready", "ready"]);
  expect(await given(item)).toContain("Second edition");
  expect(await ensureCurrentPdfText(db.pool, config, input)).toBe("ready");
  expect(await texts(item)).toHaveLength(2); expect(upstream.requests).toHaveLength(fetched);

  served.body = simplePdfBytes("A scan"); await ask(item, "queue_content"); await work(item);
  parse.mockResolvedValueOnce({ ...await pdfExtract.extractPdfReaderContent(simplePdfBytes("x"), null), plain_text: "  " });
  await expect(ensureCurrentPdfText(db.pool, config, input)).rejects.toMatchObject({ statusCode: 422, reason: expect.stringContaining("scan") });
  expect(await given(item)).toBeUndefined();
  expect(await texts(item)).toHaveLength(2);
  expect((await originals().describe(me, item, null)).original?.is_current).toBe(true);
  // Text taken for one person never reaches further than the file: the narrowest of item, version and Artifact.
  served.body = simplePdfBytes("Private edition"); await ask(item, "queue_content"); await work(item);
  const version = (await originals().describe(me, item, null)).original!.snapshot_id;
  await db.pool.query("UPDATE source_snapshots SET visibility='private' WHERE id=$1", [version]);
  await expect(ensureCurrentPdfText(db.pool, config, { ...input, identity: { spaceId: space, userId: peer } })).rejects.toMatchObject({ statusCode: 404 });
  expect(await ensureCurrentPdfText(db.pool, config, input)).toBe("ready");
  expect(await sharedOriginalVersions(db.pool, space, [peer], { itemIds: [item] })).toEqual([]);
  expect((await sharedOriginalVersions(db.pool, space, [owner], { itemIds: [item] }))[0]?.plain_text).toContain("Private edition");
});

it("does not take an Agent's report on V1 for the content of a PDF saved as V2", async () => {
  const item = await save(); await work(item); await ask(item, "extract_text"); await work(item);
  served.body = simplePdfBytes("Second edition"); await ask(item, "queue_content"); await work(item);
  await saveSourceReadingDocument(db.pool, { spaceId: space, itemId: item, agentProvided: true, document: { ...await pdfExtract.extractPdfReaderContent(simplePdfBytes("Report on the first edition"), null), extraction_method: "agent_provided_v1" } });
  expect(await given(item)).toBeUndefined();
});

it("opens a Source's raw PDF as an Artifact only through its exact version: revoked access, another file and another Project are refused", async () => {
  const item = await save(); await work(item);
  const version = (await originals().describe(me, item, null)).original!.snapshot_id, artifact = (await row(item)).raw_artifact_id as string;
  const app = buildModuleServer(config, [artifactsModule]);
  const read = (user: string, query = "") => { __setArtifactIdentityForTests({ spaceId: space, userId: user }); return app.inject({ url: `/api/v1/artifacts/${artifact}/content${query}` }).then(reply => reply.statusCode); };
  try {
    expect(await read(peer)).toBe(200);
    for (const [table, id] of [["source_snapshots", version], ["source_items", item], ["artifacts", artifact]] as const) {
      await db.pool.query(`UPDATE ${table} SET visibility='private' WHERE id=$1`, [id]);
      expect(await read(peer), table).toBe(404); expect(await read(owner), table).toBe(200);
      await db.pool.query(`UPDATE ${table} SET visibility='space_shared' WHERE id=$1`, [id]);
    }
    // A whole PDF, only not this version's: the plain Artifact path has no hash to tell.
    const path = await file(artifact), bytes = Buffer.from(served.body as Uint8Array);
    await writeFile(path, simplePdfBytes("Somebody else's file")); expect(await read(owner)).toBe(422); await writeFile(path, bytes);

    // Reading in its Project needs the association and admission to that Project, not permission to export.
    expect(await read(owner, `?project_id=${project}`)).toBe(404);
    await db.pool.query("UPDATE artifacts SET project_id=$2 WHERE id=$1", [artifact, project]);
    expect(await read(owner, `?project_id=${project}`)).toBe(200);
    expect(await read(owner, `?project_id=${randomUUID()}`)).toBe(404);
    expect((await db.pool.query("SELECT exportable FROM artifacts WHERE id=$1", [artifact])).rows[0].exportable).toBe(false);
    expect((await app.inject({ url: `/api/v1/artifacts/${artifact}/export?project_id=${project}` })).statusCode).toBe(404);
    await db.pool.query("UPDATE extraction_jobs SET source_snapshot_id=NULL WHERE source_snapshot_id=$1", [version]);
    await db.pool.query("DELETE FROM source_snapshots WHERE id=$1", [version]);
    expect(await read(owner)).toBe(404);
  } finally { await app.close(); }
});

const local = async (item: string) => (await db.pool.query("SELECT id,status,error_message,metadata_json FROM extraction_jobs WHERE source_item_id=$1 AND metadata_json->'stored_original'='true'::jsonb ORDER BY created_at,id", [item])).rows;
const everyJob = async (item: string) => (await db.pool.query("SELECT 1 FROM extraction_jobs WHERE source_item_id=$1 AND status='pending'", [item])).rowCount;
const as = (userId: string) => ({ spaceId: space, userId });
const grant = (type: string, id: string, ...users: string[]) => Promise.all([
  db.pool.query(`UPDATE ${({ source_item: "source_items", source_snapshot: "source_snapshots", artifact: "artifacts" } as Record<string, string>)[type]} SET visibility='selected_users' WHERE id=$1`, [id]),
  ...users.map(user => db.pool.query(`INSERT INTO content_access_grants(id,space_id,resource_type,resource_id,grantee_user_id,granted_by_user_id,access_level,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,'full',now(),now())`, [randomUUID(), space, type, id, user, owner])),
]);

it("never turns work on a saved PDF into a fetch: saving the content again queues its own", async () => {
  const item = await save(); await work(item);
  const fetched = upstream.requests.length;
  await ask(item, "extract_text");
  const [taking] = await local(item);
  expect(taking.metadata_json).toMatchObject({ original_snapshot_id: (await currentPdfOriginal(db.pool, space, item))!.snapshot_id, text_requesters: [owner] });
  await ask(item, "queue_content");
  expect(await everyJob(item)).toBe(2);
  expect((await local(item))[0].metadata_json).toEqual(taking.metadata_json);
  expect((await originals().describe(me, item, null)).text).toBe("pending");
  // Not even a row that says so sends it to the address.
  await db.pool.query(`UPDATE extraction_jobs SET metadata_json=metadata_json||'{"refetch":true,"refetch_again":true}' WHERE id=$1`, [taking.id]);
  expect((await runJob(taking.id)).status).toBe("succeeded");
  expect(upstream.requests).toHaveLength(fetched);
  expect(await given(item)).toContain("First edition");
});

it("gives concurrent requests for one version's text one job that names everyone who asked", async () => {
  const item = await save(); await work(item);
  const parse = vi.spyOn(pdfExtract, "extractPdfReaderContent");
  await Promise.all([owner, peer, owner, peer].map(user => repo().itemAction(as(user), item, { action: "extract_text" })));
  const jobs = await local(item);
  expect(jobs).toHaveLength(1);
  expect([...jobs[0].metadata_json.text_requesters].sort()).toEqual([owner, peer].sort());
  expect((await runJob(jobs[0].id)).status).toBe("succeeded");
  expect(parse).toHaveBeenCalledTimes(1);
});

it("does not read V2 for someone who was only given V1, and does not tell them of it", async () => {
  const item = await save(); await work(item);
  await repo().itemAction(as(peer), item, { action: "extract_text" });
  const [asked] = await local(item);
  served.body = simplePdfBytes("Second edition");
  await ask(item, "queue_content"); await work(item);
  const second = (await currentPdfOriginal(db.pool, space, item))!;
  await db.pool.query("UPDATE source_snapshots SET visibility='private' WHERE id=$1", [second.snapshot_id]);
  // Not even through the item's state: V2's file, damaged here, is never opened for them.
  const path = await file(second.artifact_id), before = await row(item);
  await writeFile(path, "damaged");
  const parse = vi.spyOn(pdfExtract, "extractPdfReaderContent"), opened = vi.spyOn(pdfOriginals, "readStoredPdf");
  expect((await runJob(asked.id)).status).toBe("failed");
  expect(opened).not.toHaveBeenCalled(); expect(await row(item)).toEqual(before);
  await writeFile(path, simplePdfBytes("Second edition"));
  const [ended] = await local(item);
  expect(ended.error_message).toContain("was replaced");
  expect(JSON.stringify(ended)).not.toContain(second.snapshot_id);
  expect(parse).not.toHaveBeenCalled(); expect(await texts(item)).toEqual([]);
  await expect(repo().itemAction(as(peer), item, { action: "extract_text" })).rejects.toMatchObject({ statusCode: 404 });
  // With someone who may read V2 asking too, the same job goes on to it.
  await ask(item, "extract_text"); expect((await runJob((await local(item))[1].id)).status).toBe("succeeded");
  expect((await texts(item))[0].metadata_json.raw_source_snapshot_id).toBe(second.snapshot_id);
});

it("moves to V2 when the one who asked may read it, and keeps no text when access is withdrawn while it is parsed", async () => {
  const item = await save(); await work(item); await ask(item, "extract_text");
  const [asked] = await local(item);
  served.body = simplePdfBytes("Second edition"); await ask(item, "queue_content"); await work(item);
  const second = (await currentPdfOriginal(db.pool, space, item))!.snapshot_id;
  expect((await runJob(asked.id)).status).toBe("succeeded");
  expect((await local(item))[0].metadata_json.original_snapshot_id).toBe(second);
  expect(await given(item)).toContain("Second edition");

  const other = await save(); await work(other);
  await repo().itemAction(as(peer), other, { action: "extract_text" });
  const held = heldParse(), reading = runJob((await local(other))[0].id);
  await held.entered;
  await db.pool.query("UPDATE source_snapshots SET visibility='private' WHERE source_item_id=$1", [other]);
  held.release();
  expect((await reading).status).toBe("failed");
  expect(await texts(other)).toEqual([]);
});

it("gives a PDF's text only to people the item, that version and its file all admit, wherever it is copied", async () => {
  const third = randomUUID(), fourth = randomUUID();
  for (const user of [third, fourth]) await seedSpaceMember(db.pool, { space, user });
  const item = await save(); await work(item);
  const saved = (await currentPdfOriginal(db.pool, space, item))!;
  await grant("source_item", item, peer, third); await grant("source_snapshot", saved.snapshot_id, peer, fourth); await grant("artifact", saved.artifact_id, peer, third, fourth);
  await ask(item, "extract_text"); expect((await work(item)).status).toBe("succeeded");
  const [text] = await texts(item), post = new PgSourcePostProcessingRepository(db.pool);
  const evidence = (await db.pool.query("SELECT id,artifact_id FROM extracted_evidence WHERE source_item_id=$1", [item])).rows;
  expect(evidence).toHaveLength(1);
  const readers = async (type: string, id: string) => (await db.pool.query("SELECT grantee_user_id AS id FROM content_access_grants WHERE resource_type=$1 AND resource_id=$2 AND revoked_at IS NULL", [type, id])).rows.map(r => r.id);
  for (const [type, id] of [["source_snapshot", text.id], ["artifact", (await row(item)).extracted_artifact_id], ["extracted_evidence", evidence[0].id]] as const) expect(await readers(type, id), type).toEqual([peer]);
  for (const [user, sees] of [[owner, true], [peer, true], [third, false], [fourth, false]] as const) {
    expect((await sharedOriginalVersions(db.pool, space, [user], { itemIds: [item] })).length > 0).toBe(sees);
    expect((await post.loadExtractedTextInputs(space, [item], 500, user)).snippets.has(item)).toBe(sees);
  }
  // Narrowing the version afterwards takes its text along.
  await db.pool.query("UPDATE source_snapshots SET visibility='private' WHERE id=$1", [saved.snapshot_id]);
  expect((await post.loadExtractedTextInputs(space, [item], 500, peer)).snippets.has(item)).toBe(false);
  expect(await sharedOriginalVersions(db.pool, space, [peer], { itemIds: [item] })).toEqual([]);
});

it("offers another version's text only to someone who may open it", async () => {
  const item = await save(); await work(item); await ask(item, "extract_text"); await work(item);
  served.body = simplePdfBytes("Second edition"); await ask(item, "queue_content"); await work(item);
  const [text] = await texts(item);
  expect(await originals().describe(as(peer), item, null)).toMatchObject({ text: "other_version", other_text: true });
  await db.pool.query("UPDATE source_snapshots SET visibility='private' WHERE id=$1", [text.id]);
  expect(await originals().describe(as(peer), item, null)).toMatchObject({ text: "none", other_text: false });
  expect(await originals().describe(me, item, null)).toMatchObject({ other_text: true });
});

it("tells a version from another of the same instant as the current one is told: by its id", async () => {
  const item = await save(); await work(item); await ask(item, "extract_text"); await work(item);
  const first = (await currentPdfOriginal(db.pool, space, item))!.snapshot_id;
  expect(await given(item)).toContain("First edition");
  served.body = simplePdfBytes("Second edition"); await ask(item, "queue_content"); await work(item);
  const second = (await currentPdfOriginal(db.pool, space, item))!.snapshot_id;
  await db.pool.query("UPDATE source_snapshots SET captured_at='2026-12-01T00:00:00.123Z' WHERE source_item_id=$1", [item]);
  const current = (await currentPdfOriginal(db.pool, space, item))!.snapshot_id;
  expect(current).toBe([first, second].sort().at(-1));
  if (current === second) expect(await given(item)).toBeUndefined();
  else expect(await given(item)).toContain("First edition");
  // And with the ids the other way round.
  const [low, high] = ["00000000-0000-4000-8000-000000000000", "ffffffff-ffff-4fff-bfff-ffffffffffff"];
  const copy = (from: string, id: string) => db.pool.query("INSERT INTO source_snapshots SELECT (jsonb_populate_record(s,jsonb_build_object('id',$2::text))).* FROM source_snapshots s WHERE id=$1", [from, id]);
  await copy(second, low);
  await db.pool.query("UPDATE extraction_jobs SET source_snapshot_id=NULL WHERE source_snapshot_id=$1", [second]);
  await db.pool.query("DELETE FROM source_snapshots WHERE id=$1", [second]);
  expect((await currentPdfOriginal(db.pool, space, item))!.snapshot_id).toBe(first);
  expect(await given(item)).toContain("First edition");
  await copy(low, high);
  expect((await currentPdfOriginal(db.pool, space, item))!.snapshot_id).toBe(high);
  expect(await given(item)).toBeUndefined();
});

it("answers an Artifact's detail for a Project only when it belongs to that Project", async () => {
  const item = await save(); await work(item);
  const artifact = (await row(item)).raw_artifact_id as string, app = buildModuleServer(config, [artifactsModule]);
  __setArtifactIdentityForTests({ spaceId: space, userId: owner });
  const detail = (query = "") => app.inject({ url: `/api/v1/artifacts/${artifact}${query}` }).then(reply => reply.statusCode);
  try {
    expect(await detail()).toBe(200);
    expect(await detail(`?project_id=${project}`)).toBe(404);
    await db.pool.query("UPDATE artifacts SET project_id=$2 WHERE id=$1", [artifact, project]);
    expect(await detail(`?project_id=${project}`)).toBe(200);
    expect(await detail(`?project_id=${randomUUID()}`)).toBe(404);
  } finally { await app.close(); }
});

it.each(["source_snapshots", "artifacts"] as const)("takes a PDF's text, its history and its evidence back when the saved version is narrowed in %s afterwards", async (table) => {
  const item = await save(); await work(item); await ask(item, "extract_text"); await work(item);
  const saved = (await currentPdfOriginal(db.pool, space, item))!, [text] = await texts(item), artifact = (await row(item)).extracted_artifact_id as string;
  const evidence = (await db.pool.query("SELECT id FROM extracted_evidence WHERE source_item_id=$1", [item])).rows[0].id as string;
  const app = buildModuleServer(config, [artifactsModule, readerModule]), reader = new PgReaderRepository(db.pool, config);
  const post = new PgSourcePostProcessingRepository(db.pool) as unknown as { findEvidenceForItems(space: string, items: string[], user: string): Promise<Array<{ content_excerpt: string }>> };
  const sees = async (user: string) => {
    __setArtifactIdentityForTests({ spaceId: space, userId: user });
    const http = async (url: string) => { const reply = await app.inject({ url }); return reply.statusCode === 200 && reply.body.includes("First edition"); };
    return {
      item: (await reader.getDocument(as(user), "source_item", item))?.plain_text.includes("First edition") ?? false,
      snapshot: await reader.getDocument(as(user), "source_snapshot", text.id).then(doc => doc?.plain_text.includes("First edition") ?? false),
      versions: (await new ReaderSourceVersions(db.pool, config).list(as(user), item, 0)).items.length > 0,
      detail: await http(`/api/v1/artifacts/${artifact}`), export: await http(`/api/v1/artifacts/${artifact}/export`),
      shared: (await sharedOriginalVersions(db.pool, space, [user], { snapshotIds: [text.id] })).length > 0,
      evidence: (await repo().getEvidence(as(user), evidence).then(found => JSON.stringify(found), () => "")).includes("First edition"),
      prompt: (await post.findEvidenceForItems(space, [item], user)).some(row => row.content_excerpt.includes("First edition")),
      cited: await referenceLevel(db.pool, as(user), "source_snapshot", text.id) === "full",
    };
  };
  const every = (value: boolean) => Object.fromEntries(["item", "snapshot", "versions", "detail", "export", "shared", "evidence", "prompt", "cited"].map(key => [key, value]));
  const narrow = (visibility: string, level = "full") => db.pool.query(`UPDATE ${table} SET visibility=$2,access_level=$3 WHERE id=$1`, [table === "artifacts" ? saved.artifact_id : saved.snapshot_id, visibility, level]);
  try {
    expect(await sees(peer)).toEqual(every(true));
    await narrow("private");
    expect(await sees(peer)).toEqual(every(false)); expect(await sees(owner)).toEqual(every(true));
    await narrow("space_shared", "summary");
    expect(await sees(peer)).toEqual(every(false));
    // Older captures name their raw version only by the job that wrote both.
    await narrow("private");
    await db.pool.query("UPDATE source_snapshots SET metadata_json=(metadata_json-'raw_source_snapshot_id')||'{\"job_id\":\"legacy\"}' WHERE source_item_id=$1", [item]);
    expect(await sees(peer)).toEqual(every(false)); expect(await sees(owner)).toEqual(every(true));
    // As history beside a newer version it is not offered either.
    served.body = simplePdfBytes("Second edition"); await ask(item, "queue_content"); await work(item);
    expect(await originals().describe(as(peer), item, null)).toMatchObject({ text: "none", other_text: false });
    expect(await originals().describe(me, item, null)).toMatchObject({ text: "other_version", other_text: true });
    expect((await sees(peer)).snapshot).toBe(false);
  } finally { await app.close(); }
});

it("leaves an archived page's text as readable as it is itself, whatever its raw file is", async () => {
  served = { type: "text/html", body: "<html><body><article><p>Tide pools at dusk.</p></article></body></html>" };
  const item = await save(); await work(item); await ask(item, "archive_snapshot"); await work(item);
  const [raw] = (await db.pool.query("SELECT id FROM source_snapshots WHERE source_item_id=$1 AND snapshot_type='raw'", [item])).rows;
  await db.pool.query("UPDATE source_snapshots SET visibility='private' WHERE id=$1", [raw.id]);
  expect((await new PgReaderRepository(db.pool, config).getDocument(as(peer), "source_item", item))?.plain_text).toContain("Tide pools");
});

it("reuses the text of the same bytes only for a file that still is that version and for someone who may read it", async () => {
  const item = await save(); await work(item); await ask(item, "extract_text"); await work(item);
  const first = (await currentPdfOriginal(db.pool, space, item))!, bytes = Buffer.from(served.body as Uint8Array), firstText = (await row(item)).extracted_artifact_id;
  const recapture = async () => {
    // The address had other bytes in between.
    for (const edition of ["Second edition", "First edition"]) { served.body = simplePdfBytes(edition); await ask(item, "queue_content"); await work(item); }
    return (await currentPdfOriginal(db.pool, space, item))!;
  };
  // The same bytes, captured again as a version of their own.
  const second = await recapture();
  expect(second.snapshot_id).not.toBe(first.snapshot_id); expect(second.content_hash).toBe(first.content_hash);
  const parse = vi.spyOn(pdfExtract, "extractPdfReaderContent"), path = await file(second.artifact_id);
  for (const damage of [() => writeFile(path, "%PDF-1.4 other bytes"), () => unlink(path)]) {
    await damage(); await ask(item, "extract_text");
    expect((await work(item)).status).toBe("failed");
    expect(await texts(item)).toHaveLength(1);
  }
  await writeFile(path, bytes); await ask(item, "extract_text");
  expect((await work(item)).status).toBe("succeeded");
  expect(parse).not.toHaveBeenCalled(); expect(await texts(item)).toHaveLength(2);

  const third = await recapture();
  await db.pool.query("UPDATE artifacts SET content=jsonb_set(content::jsonb,'{plain_text}','\"Withheld words\"')::text WHERE id=$1 OR id=$2", [firstText, (await row(item)).extracted_artifact_id]);
  await db.pool.query("UPDATE source_snapshots SET visibility='private' WHERE id=ANY($1)", [[first.snapshot_id, second.snapshot_id]]);
  await repo().itemAction(as(peer), item, { action: "extract_text" });
  expect((await work(item)).status).toBe("succeeded");
  expect(parse).toHaveBeenCalledTimes(1);
  expect((await originals().describe(as(peer), item, null))).toMatchObject({ text: "current", original: { snapshot_id: third.snapshot_id } });
  expect((await new PgReaderRepository(db.pool, config).getDocument(as(peer), "source_item", item))?.plain_text).toContain("First edition");
});

it.each(["queue_content", "archive_snapshot"])("leaves the page that replaced a PDF as saved when the PDF's queued text work fails (%s)", async save_page => {
  const item = await save(); await work(item);
  await ask(item, "extract_text"); const old = await pendingId(item);
  served = { type: "text/html", body: "<html><body><article><p>Tide pools at dusk.</p></article></body></html>" };
  await ask(item, save_page);
  const page = (await db.pool.query("SELECT id FROM extraction_jobs WHERE source_item_id=$1 AND status='pending' AND id<>$2", [item, old])).rows[0].id;
  expect((await runJob(page)).status).toBe("succeeded");
  const before = await row(item); expect(before.content_state).toBe("content_saved");
  expect((await runJob(old)).status).toBe("failed");
  expect((await db.pool.query("SELECT error_message FROM extraction_jobs WHERE id=$1", [old])).rows[0].error_message).toContain("was replaced");
  expect(await row(item)).toEqual(before);
  expect((await new PgReaderRepository(db.pool, config).getDocument(me, "source_item", item))?.plain_text).toContain("Tide pools");
});

it.each([["local work", true], ["a fetch that found the PDF saved", false]] as const)("leaves the page as saved when it replaced the PDF while %s was parsing it", async (_kind, stored) => {
  const item = await save(); await work(item);
  await ask(item, "extract_text"); const old = await pendingId(item);
  if (!stored) await db.pool.query("UPDATE extraction_jobs SET metadata_json=metadata_json-'stored_original'-'original_snapshot_id' WHERE id=$1", [old]);
  const parse = vi.spyOn(pdfExtract, "extractPdfReaderContent").mockImplementationOnce(async () => {
    served = { type: "text/html", body: "<html><body><article><p>Tide pools at dusk.</p></article></body></html>" };
    await ask(item, "archive_snapshot");
    const page = (await db.pool.query("SELECT id FROM extraction_jobs WHERE source_item_id=$1 AND job_type='snapshot'", [item])).rows[0].id;
    expect((await runJob(page)).status).toBe("succeeded");
    throw new Error("no text layer");
  });
  expect((await runJob(old)).status).toBe("failed"); expect(parse).toHaveBeenCalledTimes(1);
  expect(await row(item)).toMatchObject({ content_state: "content_saved" });
});

it("reads no body of another version before its reader is admitted, and then only the admitted one", async () => {
  const item = await save(); await work(item); await ask(item, "extract_text"); await work(item);
  const original = (await currentPdfOriginal(db.pool, space, item))!, [first] = await texts(item);
  // The address went back to the same bytes after others: a capture of its own, whose text is the newer candidate.
  for (const edition of ["Second edition", "First edition"]) { served.body = simplePdfBytes(edition); await ask(item, "queue_content"); await work(item); }
  await ask(item, "extract_text"); await work(item);
  const [, second] = await texts(item);
  await db.pool.query("UPDATE artifacts SET content=jsonb_set(content::jsonb,'{plain_text}','\"Withheld words\"')::text WHERE id=(SELECT artifact_id FROM source_snapshots WHERE id=$1)", [second.id]);
  const reuse = async (admitted: string[]) => {
    const seen: string[] = [], asked: string[] = [];
    const recording = { query: async (sql: string, params?: unknown[]) => { const result = await db.pool.query(sql, params); seen.push(JSON.stringify(result.rows)); return result; } };
    const text = await pdfOriginals.extractedTextOfSameBytes(recording as never, space, item, { versionIds: await versionsWithSameContent(db.pool, space, original.file_version_id!), contentHash: null }, async id => {
      expect(seen.join()).not.toContain("plain_text"); asked.push(id); return admitted.includes(id);
    });
    return { text: text?.plain_text ?? null, seen: seen.join(), asked };
  };
  const kept = await reuse([first.id]);
  expect(kept.asked).toEqual([second.id, first.id]); expect(kept.text).toContain("First edition"); expect(kept.seen).not.toContain("Withheld words");
  const none = await reuse([]);
  expect(none.text).toBeNull(); expect(none.seen).not.toContain("plain_text");
});

it("keeps an archived PDF archived when its content is saved again or its text is taken, and leaves pages as they were", async () => {
  const retention = async (item: string) => (await db.pool.query("SELECT retention_policy FROM source_items WHERE id=$1", [item])).rows[0].retention_policy;
  const item = await save(); await work(item);
  expect(await retention(item)).toBe("full_text");
  await ask(item, "archive_snapshot"); await work(item);
  for (const body of [served.body, simplePdfBytes("Second edition")]) {
    served.body = body; await ask(item, "queue_content");
    expect(await retention(item)).toBe("full_snapshot");
    await work(item); expect(await retention(item)).toBe("full_snapshot");
  }
  await ask(item, "extract_text"); await work(item);
  await repo().itemAction(me, item, { action: "extract_text", refetch: true }); await work(item);
  expect(await retention(item)).toBe("full_snapshot");
  served = { type: "text/html", body: "<html><body><article><p>Tide pools at dusk.</p></article></body></html>" };
  const page = await save(); await work(page); await ask(page, "archive_snapshot"); await work(page);
  expect(await retention(page)).toBe("full_snapshot");
  await ask(page, "queue_content"); await work(page);
  expect(await retention(page)).toBe("full_text");
});

it.each(["queue_content", "extract_text"])("does not take a first archive back when %s was asked for as it was being saved", async (action) => {
  const item = (await repo().createManualUrl(me, { url: `${upstream.baseUrl}/${randomUUID()}.pdf` })).id as string;
  await ask(item, "archive_snapshot");
  // The archive holds the item with its first version written and not yet committed: nobody else sees a PDF.
  const real = pdfOriginals.currentPdfOriginal;
  let release!: () => void, reached!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), written = new Promise<void>(resolve => { reached = resolve; });
  let held = false;
  vi.spyOn(pdfOriginals, "currentPdfOriginal").mockImplementation(async (...input) => {
    const found = await real(...input);
    if (found && !held) { held = true; reached(); await gate; }
    return found;
  });
  const archiving = startRacing(runJob(await pendingId(item)));
  await written;
  expect(await real(db.pool, space, item)).toBeNull();
  const asking = startRacing(repo().itemAction(me, item, { action, refetch: true }));
  try { await waitForLockWaiter(db.pool, { settled: asking.settled }); expect(asking.settled()).toBe(false); }
  finally { release(); await Promise.all([archiving.done, asking.done]); }
  expect((await archiving.outcome).status).toBe("succeeded"); await asking.outcome;
  const retention = async () => (await db.pool.query("SELECT retention_policy FROM source_items WHERE id=$1", [item])).rows[0].retention_policy;
  expect(await retention()).toBe("full_snapshot");
  if ((await db.pool.query("SELECT 1 FROM extraction_jobs WHERE source_item_id=$1 AND status='pending'", [item])).rowCount) await work(item);
  expect(await retention()).toBe("full_snapshot");
});

it("judges the right to save an item again after waiting for it, not before", async () => {
  const item = await save(); await work(item);
  const client = await db.pool.connect();
  let asking!: ReturnType<typeof startRacing>;
  try {
    await client.query("BEGIN"); await client.query("UPDATE source_items SET visibility='private' WHERE id=$1", [item]);
    asking = startRacing(repo().itemAction({ spaceId: space, userId: peer }, item, { action: "queue_content" }));
    await waitForLockWaiter(db.pool, { settled: asking.settled });
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); await asking?.done; }
  await expect(asking.outcome).rejects.toMatchObject({ statusCode: 404 });
  expect((await db.pool.query("SELECT 1 FROM extraction_jobs WHERE source_item_id=$1 AND status='pending'", [item])).rowCount).toBe(0);
});
