import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rename, rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { DeploymentRepository } from "../src/modules/deployment/repository.js";
import { storageUsage } from "../src/modules/files/admission.js";
import { findUpload } from "../src/modules/files/ingests.js";
import { LINK_DOWNLOAD_JOB, LINK_TIMING, linkArrivingSql, receiveLink } from "../src/modules/files/linkDownload.js";
import { expireIngests, removeEndedIngests } from "../src/modules/files/removals.js";
import { fileObjectStore } from "../src/modules/files/store/index.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { JobClaimLostError, JobDeferredError, JobRetryError, workerStopping } from "../src/modules/jobs/handlerRegistry.js";
import { ReaderPdfOriginals } from "../src/modules/reader/originals.js";
import { buildSourceSchedulerTasks } from "../src/modules/scheduler/sourceTasks.js";
import { __setArxivThrottleForTests } from "../src/modules/sources/connectors/arxivThrottle.js";
import { SourceExtractionWorker } from "../src/modules/sources/extractionWorker.js";
import { fetchLargePdf, placeRetryWaitsSql } from "../src/modules/sources/linkDownload.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { PgSourcesRepository } from "../src/modules/sources/repository.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { pdf } from "./support/fileWorld.js";
import { claimJobForHandler } from "./support/jobClaim.js";
import { startMockUpstream, type MockUpstream } from "./support/mockUpstream.js";
import { openedBytes } from "./support/openedPdf.js";
import { fixtureServerGuard, publicAddressGuard } from "./support/outboundGuard.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
const MIB = 1024 * 1024;
const space = randomUUID(), owner = randomUUID(), peer = randomUUID(), project = randomUUID();
/** Over the 5 MiB a Space allows a fetch by default. */
const LARGE = pdf("x".repeat(6 * MIB));

let home: string, config: ReturnType<typeof loadConfig>, upstream: MockUpstream, answer: (response: ServerResponse, visit: number) => void;
/** Every answer given, some of which never end by themselves. */
let open: ServerResponse[];

const whole = (body = LARGE, type = "application/pdf") => (response: ServerResponse) => {
  response.writeHead(200, { "content-type": type, "content-length": body.byteLength });
  response.end(body);
};
/** Shows more than the fetch limit to the first visit, and `then` to the download. */
const firstLarge = (then: typeof answer): typeof answer => (response, visit) => (visit === 1 ? whole()(response) : then(response, visit));
const stalls = (bytes: Buffer): typeof answer => (response) => {
  response.writeHead(200, { "content-type": "application/pdf" });
  response.write(bytes);
};

beforeEach(async () => {
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  home = await mkdtemp(join(tmpdir(), "link-download-"));
  config = loadConfig({
    SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: home, ARTIFACT_STORAGE_ROOT: join(home, "artifacts"),
    FILE_STORAGE_DEFAULT_QUOTA_BYTES: String(40 * MIB),
  });
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: peer });
  open = [];
  answer = whole();
  registerSourceItemFiles();
  const visits = new Map<string, number>();
  upstream = await startMockUpstream((request, response) => {
    const visit = (visits.get(request.url) ?? 0) + 1;
    visits.set(request.url, visit);
    open.push(response);
    // An idle connection would hold the server open for seconds.
    response.setHeader("connection", "close");
    answer(response, visit);
  });
});
afterEach(async () => {
  for (const response of open) response.destroy();
  await upstream.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  __setArxivThrottleForTests(null);
  await rm(home, { recursive: true, force: true });
});

const repo = () => new PgSourcesRepository(db.pool, config);
const save = async (userId = owner, url = `${upstream.baseUrl}/${randomUUID()}`) =>
  (await repo().createManualUrl({ spaceId: space, userId }, { url, visibility: "space_shared", queue_content: true })).id as string;
const extraction = async (item: string) => (await db.pool.query(
  "SELECT id, status, error_code, metadata_json FROM extraction_jobs WHERE source_item_id = $1 ORDER BY created_at DESC, id LIMIT 1", [item])).rows[0];
const work = async (item: string, guard = fixtureServerGuard) =>
  new SourceExtractionWorker(db.pool, config, guard).runPendingJob((await extraction(item)).id, space);
const ingests = async () => (await db.pool.query("SELECT * FROM file_ingests ORDER BY created_at, id")).rows;
const itemState = async (item: string) => (await db.pool.query("SELECT content_state FROM source_items WHERE id = $1", [item])).rows[0].content_state;
const queued = async (type: string) => (await db.pool.query("SELECT * FROM jobs WHERE job_type = $1 ORDER BY created_at, id", [type])).rows;
const root = () => join(home, "storage", "files");
const objects = async () => readdir(join(root(), space)).catch(() => [] as string[]);
/** What an ended download leaves goes with the scheduled removal. */
const cleaned = async () => {
  expect((await removeEndedIngests(config, db.pool)).failures).toEqual([]);
  expect((await ingests()).filter((row) => row.object_key && ["failed", "cancelled", "expired"].includes(row.state))).toEqual([]);
};

interface Attempt { signal?: AbortSignal; timing?: Partial<typeof LINK_TIMING>; guard?: typeof fixtureServerGuard }
/** One worker's attempt at the queued download of an ingest. */
async function download(ingestId?: string, { signal = new AbortController().signal, timing = {}, guard = fixtureServerGuard }: Attempt = {}) {
  const job = (await queued(LINK_DOWNLOAD_JOB)).find((row) => !ingestId || row.payload_json.ingest_id === ingestId)!;
  await db.pool.query("UPDATE jobs SET status = 'pending', claimed_by = NULL, attempts = 0 WHERE id = $1 AND status <> 'pending'", [job.id]);
  return receiveLink(config, await claimJobForHandler(db.pool, job.id), signal, fetchLargePdf(guard), { ...LINK_TIMING, ...timing });
}
async function eventually(check: () => Promise<boolean>) {
  for (let tries = 0; !await check(); tries += 1) {
    if (tries > 400) throw new Error("It did not happen");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const receiving = (ingestId: string) => eventually(async () =>
  Number((await db.pool.query("SELECT received_bytes FROM file_ingests WHERE id = $1", [ingestId])).rows[0].received_bytes) > 0);

it("saves a PDF above the Space's limit that a person asked for, through a download of its own", async () => {
  const item = await save();
  expect((await work(item)).status).toBe("pending");
  const [waiting] = await ingests();
  expect(waiting).toMatchObject({ kind: "link", state: "receiving", user_id: owner, reserved_bytes: "0", declared_bytes: null });
  expect(await itemState(item)).toBe("content_queued");
  // The item's own download is no upload of the person who pays for it.
  expect(await findUpload(db.pool, { spaceId: space, userId: owner }, waiting.id)).toBeNull();
  expect((await storageUsage(db.pool, config, owner)).openIngests).toBe(0);
  // A dispatch meanwhile parks the job again, and the scheduler does not look at it.
  expect((await work(item)).status).toBe("pending");
  expect(await ingests()).toEqual([waiting]);
  expect(upstream.requests).toHaveLength(1);
  const arriving = async () => (await db.pool.query(`SELECT 1 FROM extraction_jobs WHERE ${linkArrivingSql("extraction_jobs.metadata_json->>'link_ingest_id'")}`)).rowCount;
  expect(await arriving()).toBe(1);

  expect(await download()).toEqual({ state: "received" });
  expect((await ingests())[0]).toMatchObject({ state: "received", received_bytes: String(LARGE.byteLength), reserved_bytes: String(LARGE.byteLength), writer_lease_id: null, media_type: "application/pdf" });
  expect(await arriving()).toBe(0);
  const [again] = await queued("source_extraction");
  expect(again.payload_json).toEqual({ extraction_job_id: (await extraction(item)).id });

  expect((await work(item)).status).toBe("succeeded");
  expect(upstream.requests).toHaveLength(2);
  expect((await ingests())[0]).toMatchObject({ state: "committed", reserved_bytes: "0", object_key: null });
  expect(await itemState(item)).toBe("snapshot_saved");
  const originals = new ReaderPdfOriginals(db.pool, config), me = { spaceId: space, userId: owner };
  const { original } = await originals.describe(me, item, null);
  expect((await openedBytes(config, db.pool, await originals.open(me, item, original!.snapshot_id))).equals(LARGE)).toBe(true);
  // The capture is of the moment the address first answered.
  const { rows: [capture] } = await db.pool.query("SELECT captured_at, metadata_json FROM source_snapshots WHERE id = $1", [original!.snapshot_id]);
  expect(new Date(capture.captured_at).toISOString()).toBe(waiting.intent_json.capture.capturedAt);
  expect(capture.metadata_json.fetched_url).toContain(upstream.baseUrl);
});

it("finishes a download that an earlier build began in the Artifact storage, and leaves its file there", async () => {
  const item = await save();
  await work(item);
  await fileObjectStore(config).createBucket("artifacts");
  await db.pool.query("UPDATE file_ingests SET bucket = 'artifacts', object_key = object_key || '.pdf'");
  expect(await download()).toEqual({ state: "received" });
  expect((await work(item)).status).toBe("succeeded");
  expect((await db.pool.query("SELECT bucket, state FROM file_blob_locations")).rows).toEqual([{ bucket: "artifacts", state: "available" }]);
  expect(await objects()).toEqual([]);
  const originals = new ReaderPdfOriginals(db.pool, config), me = { spaceId: space, userId: owner };
  const { original } = await originals.describe(me, item, null);
  expect((await openedBytes(config, db.pool, await originals.open(me, item, original!.snapshot_id))).equals(LARGE)).toBe(true);
});

it("charges whoever asked, not the item's owner", async () => {
  answer = whole(pdf("small"));
  const item = await save();
  await work(item);
  answer = whole();
  await repo().itemAction({ spaceId: space, userId: peer }, item, { action: "queue_content" });
  await work(item);
  await download();
  expect((await work(item)).status).toBe("succeeded");
  expect((await db.pool.query("SELECT ordinal, charged_user_id FROM file_versions ORDER BY ordinal")).rows).toEqual([
    { ordinal: 1, charged_user_id: owner }, { ordinal: 2, charged_user_id: peer }]);
});

it("keeps the Space's limit for what nobody asked for and for anything but a PDF", async () => {
  const collected = await save();
  await db.pool.query("UPDATE extraction_jobs SET metadata_json = metadata_json - 'requested_by_user_id' WHERE source_item_id = $1", [collected]);
  expect(await work(collected)).toMatchObject({ status: "failed" });
  answer = whole(Buffer.alloc(6 * MIB, "a"), "text/plain");
  const page = await save();
  expect(await work(page)).toMatchObject({ status: "failed" });
  for (const item of [collected, page]) expect((await extraction(item)).error_code).toBe("413");
  expect(await ingests()).toEqual([]);
});

it("stops at the quota when the sender does not say how much there is, leaves no object and keeps the link", async () => {
  answer = firstLarge((response) => {
    response.writeHead(200, { "content-type": "application/pdf" });
    response.write(pdf());
    const more = () => { while (!response.destroyed && response.write(Buffer.alloc(MIB))); };
    response.on("drain", more);
    more();
  });
  const item = await save();
  await work(item);
  expect(await download()).toEqual({ state: "failed", failure_code: "storage_quota_exceeded" });
  expect((await ingests())[0]).toMatchObject({ state: "failed", reserved_bytes: "0", object_key: expect.any(String) });
  await cleaned();
  expect(await objects()).toEqual([]);
  expect((await work(item)).status).toBe("failed");
  expect(await extraction(item)).toMatchObject({ error_code: "storage_quota_exceeded" });
  expect(await itemState(item)).toBe("extraction_failed");

  // The link stays and can be asked for again.
  answer = whole();
  await repo().itemAction({ spaceId: space, userId: owner }, item, { action: "queue_content" });
  await work(item);
  await download((await extraction(item)).metadata_json.link_ingest_id);
  expect((await work(item)).status).toBe("succeeded");
});

it("counts itself once while it reserves in steps beside a person's other open uploads", async () => {
  const much = pdf("y".repeat(20 * MIB));
  answer = firstLarge((response) => {
    // Without a length it reserves 16 MiB at a time.
    response.writeHead(200, { "content-type": "application/pdf" });
    response.end(much);
  });
  await work(await save());
  await db.pool.query(
    `INSERT INTO file_ingests (id, space_id, user_id, kind, file_name, declared_bytes, reserved_bytes, received_bytes, object_key, state, intent_json, expires_at, created_at, updated_at)
     SELECT gen_random_uuid(), $1, $2, 'upload', 'x', 1, 1, 0, 'other-' || n, 'receiving', '{}', now() + interval '1 day', now() + interval '1 hour', now()
       FROM generate_series(1, 99) n`, [space, owner]);
  expect(await download()).toEqual({ state: "received" });
  expect((await ingests())[0]).toMatchObject({ received_bytes: String(much.byteLength), reserved_bytes: String(much.byteLength) });
});

it("refuses an encoded body instead of unpacking it", async () => {
  answer = firstLarge((response) => {
    response.writeHead(200, { "content-type": "application/pdf", "content-encoding": "gzip" });
    response.end(gzipSync(LARGE));
  });
  await work(await save());
  expect(await download()).toEqual({ state: "failed", failure_code: "link_not_pdf" });
  expect((await ingests())[0]).toMatchObject({ received_bytes: "0", reserved_bytes: "0" });
  await cleaned();
});

it("fetches again for who asked meanwhile, also after a worker that died in between", async () => {
  const item = await save();
  await work(item);
  await download();
  await db.pool.query("UPDATE extraction_jobs SET metadata_json = metadata_json || '{\"refetch_again\": true}' WHERE source_item_id = $1", [item]);
  // What the job says while its second fetch is on the way is all that another worker would have.
  let left: Record<string, unknown> | null = null;
  answer = (response, visit) => {
    void extraction(item).then((job) => { left ??= job.metadata_json; whole(pdf(`edition ${visit}`))(response); });
  };
  expect((await work(item)).status).toBe("succeeded");
  expect(upstream.requests).toHaveLength(3);
  expect(left).toMatchObject({ refetch: true });
  expect(left).not.toHaveProperty("link_ingest_id");
  await db.pool.query("UPDATE extraction_jobs SET status = 'running', completed_at = NULL, metadata_json = $2 WHERE source_item_id = $1", [item, JSON.stringify(left)]);
  expect((await work(item)).status).toBe("succeeded");
  expect(upstream.requests).toHaveLength(4);
  expect((await db.pool.query("SELECT ordinal FROM file_versions ORDER BY ordinal")).rows).toEqual([{ ordinal: 1 }, { ordinal: 2 }, { ordinal: 3 }]);
});

it("keeps a file that arrived through a fault of the storage or the database, and gives it back when the item refuses it", async () => {
  const received = async () => {
    const item = await save();
    await work(item);
    const { link_ingest_id: id } = (await extraction(item)).metadata_json;
    expect(await download(id)).toEqual({ state: "received" });
    return { item, state: async () => (await ingests()).find((row) => row.id === id) };
  };
  const first = await received();
  await work(first.item);

  // The same bytes are known by now, so placing them looks for the copy that is there.
  const second = await received(), away = `${root()}.away`;
  await rename(root(), away);
  expect((await work(second.item)).status).toBe("pending");
  expect(await second.state()).toMatchObject({ state: "received", object_key: expect.any(String), reserved_bytes: String(LARGE.byteLength) });
  await rename(away, root());
  await db.pool.query(`CREATE FUNCTION refuse_version() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END $$;
    CREATE TRIGGER refuse_version BEFORE INSERT ON file_versions FOR EACH ROW EXECUTE FUNCTION refuse_version()`);
  try {
    expect((await work(second.item)).status).toBe("pending");
    expect(await second.state()).toMatchObject({ state: "received", object_key: expect.any(String) });
  } finally {
    await db.pool.query("DROP TRIGGER refuse_version ON file_versions; DROP FUNCTION refuse_version()");
  }
  // The second wait is longer than the first, and neither keeps the scheduler busy.
  const { rows: [waits] } = await db.pool.query(
    `SELECT (metadata_json->'link_place_retry'->>'times')::int AS times, extract(epoch FROM (metadata_json->'link_place_retry'->>'at')::timestamptz - now())::int AS seconds,
            ${placeRetryWaitsSql("metadata_json")} AS waits FROM extraction_jobs WHERE source_item_id = $1`, [second.item]);
  expect(waits).toMatchObject({ times: 2, waits: true });
  expect(waits.seconds).toBeGreaterThan(90);
  const asked = upstream.requests.length;
  expect((await work(second.item)).status).toBe("succeeded");
  expect(await second.state()).toMatchObject({ state: "committed" });

  const third = await received();
  await db.pool.query("UPDATE source_items SET deleted_at = now() WHERE id = $1", [third.item]);
  expect((await work(third.item)).status).toBe("failed");
  expect(await third.state()).toMatchObject({ state: "cancelled", reserved_bytes: "0" });
  const kept = await objects();
  await cleaned();
  expect(await objects()).toHaveLength(kept.length - 1);
  // One look and one download for the third; the second was never fetched again.
  expect(upstream.requests).toHaveLength(asked + 2);
});

it("gives a file back whose placing fails for a reason that stays", async () => {
  const item = await save();
  await work(item);
  expect(await download()).toEqual({ state: "received" });
  await db.pool.query(`CREATE FUNCTION refuse_version() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no such row' USING ERRCODE = '23503'; END $$;
    CREATE TRIGGER refuse_version BEFORE INSERT ON file_versions FOR EACH ROW EXECUTE FUNCTION refuse_version()`);
  try {
    expect((await work(item)).status).toBe("failed");
  } finally {
    await db.pool.query("DROP TRIGGER refuse_version ON file_versions; DROP FUNCTION refuse_version()");
  }
  expect((await ingests())[0]).toMatchObject({ state: "cancelled", reserved_bytes: "0" });
  await cleaned();
  expect(await objects()).toEqual([]);
});

it("tells the item when its download ran out of time, and removes what had arrived", async () => {
  const settled = vi.spyOn(fileUseSites.find("source_item")!, "ingestSettled"), item = await save();
  await work(item);
  await download();
  settled.mockClear();
  const [waiting] = await ingests();
  await db.pool.query("DELETE FROM jobs WHERE job_type = 'source_extraction'");
  await db.pool.query("UPDATE file_ingests SET expires_at = now()");
  expect(await expireIngests(db.pool)).toEqual({ expired: 1, failures: [] });
  expect(settled).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    ingestId: waiting.id, spaceId: space, userId: owner, use: { kind: "source_item", id: item }, state: "expired", intent: waiting.intent_json,
  });
  expect(await queued("source_extraction")).toHaveLength(1);
  expect((await work(item)).status).toBe("failed");
  await cleaned();
  expect(await objects()).toEqual([]);
});

it("lets newer work pass ten files that cannot be placed now", async () => {
  await db.pool.query(
    `INSERT INTO extraction_jobs (id, space_id, job_type, status, metadata_json, created_at)
     SELECT gen_random_uuid(), $1, 'extract_text', 'pending',
            jsonb_build_object('link_ingest_id', gen_random_uuid()::text, 'link_place_retry', jsonb_build_object('times', 1, 'at', now() + interval '1 minute')), now() - interval '1 day'
       FROM generate_series(1, 10)`, [space]);
  answer = (response) => response.writeHead(200, { "content-type": "text/plain" }).end("A short page");
  const item = await save();
  await buildSourceSchedulerTasks(config).find((task) => task.name === "source_extraction_scheduler")!.run();
  expect((await extraction(item)).status).not.toBe("pending");
});

it("refuses an announced size that cannot fit before it stores a byte", async () => {
  answer = firstLarge((response) => {
    response.writeHead(200, { "content-type": "application/pdf", "content-length": 1024 * MIB });
    response.write(pdf());
  });
  const item = await save();
  await work(item);
  expect(await download()).toEqual({ state: "failed", failure_code: "storage_quota_exceeded" });
  expect((await ingests())[0]).toMatchObject({ received_bytes: "0" });
});

it("ends a slow trickle, and one that falls silent once the attempts are used up", async () => {
  answer = firstLarge((response) => {
    response.writeHead(200, { "content-type": "application/pdf" });
    const drip = setInterval(() => (response.destroyed ? clearInterval(drip) : response.write(pdf())), 10);
  });
  await work(await save());
  expect(await download(undefined, { timing: { tickMs: 20, windowMs: 200 } })).toEqual({ state: "failed", failure_code: "link_too_slow" });

  answer = firstLarge(stalls(LARGE.subarray(0, 2 * MIB)));
  const silent = await save();
  await work(silent);
  const ingestId = (await extraction(silent)).metadata_json.link_ingest_id, timing = { tickMs: 20, silentMs: 150 };
  await expect(download(ingestId, { timing })).rejects.toBeInstanceOf(JobRetryError);
  expect((await ingests()).find((row) => row.id === ingestId)).toMatchObject({ state: "receiving", writer_lease_id: null });
  await db.pool.query("UPDATE jobs SET max_attempts = 1 WHERE payload_json->>'ingest_id' = $1", [ingestId]);
  expect(await download(ingestId, { timing })).toEqual({ state: "failed", failure_code: "link_unavailable" });
});

it("downloads one link per person at a time and holds no lock or connection while bytes arrive", async () => {
  answer = firstLarge(stalls(LARGE.subarray(0, 2 * MIB)));
  const ids: string[] = [];
  for (const user of [owner, owner, peer]) {
    const item = await save(user);
    await work(item);
    ids.push((await extraction(item)).metadata_json.link_ingest_id);
  }
  const stop = new AbortController(), timing = { tickMs: 20 };
  const first = download(ids[0], { signal: stop.signal, timing }).catch((error: unknown) => error);
  await receiving(ids[0]!);
  await expect(download(ids[1])).rejects.toMatchObject({ name: "JobDeferredError", message: "link_download_waiting" });
  const others = download(ids[2], { signal: stop.signal, timing }).catch((error: unknown) => error);
  await receiving(ids[2]!);
  const { rows } = await db.pool.query(
    "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
  expect(rows).toEqual([]);
  // Two downloads tick, each with a short statement at a time.
  const { rows: held } = await db.pool.query(
    "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND state_change < now() - interval '1 second'");
  expect(held).toEqual([]);
  stop.abort(workerStopping());
  expect(await first).toBeInstanceOf(JobDeferredError);
  expect(await others).toBeInstanceOf(JobDeferredError);
});

it("ends within seconds when its worker stops, and the next attempt starts at the first byte", async () => {
  answer = (response, visit) => (visit === 2 ? stalls(Buffer.alloc(3 * MIB, "%PDF-other"))(response, visit) : whole()(response));
  const item = await save();
  await work(item);
  const { link_ingest_id: id } = (await extraction(item)).metadata_json, stop = new AbortController();
  const running = download(id, { signal: stop.signal, timing: { tickMs: 20 } }).catch((error: unknown) => error);
  await receiving(id);
  const asked = performance.now();
  stop.abort(workerStopping());
  expect(await running).toMatchObject({ name: "JobDeferredError", message: "worker_stopping" });
  expect(performance.now() - asked).toBeLessThan(2_000);
  const [left] = await ingests();
  expect(left).toMatchObject({ state: "receiving", writer_lease_id: null });
  expect(Number(left.reserved_bytes)).toBeGreaterThanOrEqual(Number(left.received_bytes));

  expect(await download(id)).toEqual({ state: "received" });
  const [now] = await ingests();
  expect(now).toMatchObject({ object_key: left.object_key, received_bytes: String(LARGE.byteLength), sha256: expect.any(String) });
  expect((await work(item)).status).toBe("succeeded");
});

it("waits while an update of the instance is pending", async () => {
  answer = firstLarge(stalls(LARGE.subarray(0, MIB)));
  await work(await save());
  const pending = vi.spyOn(DeploymentRepository.prototype, "updatePending").mockResolvedValue(false);
  const running = download(undefined, { timing: { tickMs: 20, updateAskMs: 40 } }).catch((error: unknown) => error);
  await receiving((await ingests())[0].id);
  pending.mockResolvedValue(true);
  expect(await running).toMatchObject({ name: "JobDeferredError", message: "instance_update_pending" });
  expect((await ingests())[0]).toMatchObject({ state: "receiving", writer_lease_id: null });
});

it("writes nothing once its claim is lost, while bytes arrive or when they are all there", async () => {
  answer = firstLarge(stalls(LARGE.subarray(0, 2 * MIB)));
  await work(await save());
  const [{ id }] = await ingests(), lost = new AbortController();
  const running = download(id, { signal: lost.signal, timing: { tickMs: 20 } }).catch((error: unknown) => error);
  await receiving(id);
  lost.abort(new JobClaimLostError());
  expect(await running).toBeInstanceOf(JobClaimLostError);
  // Not even the lease: it runs out by itself.
  expect((await ingests())[0]).toMatchObject({ state: "receiving", writer_lease_id: expect.any(String) });

  // Another worker took the job over while the last bytes came in.
  await db.pool.query("UPDATE file_ingests SET writer_lease_id = NULL, writer_lease_expires_at = NULL");
  answer = (response) => {
    void db.pool.query("UPDATE jobs SET attempts = attempts + 1, claimed_by = 'other' WHERE job_type = $1", [LINK_DOWNLOAD_JOB]).then(() => whole()(response));
  };
  await expect(download(id)).rejects.toMatchObject({ name: "JobEffectLeaseLost" });
  expect((await ingests())[0]).toMatchObject({ state: "receiving", sha256: null });
  expect(await queued("source_extraction")).toEqual([]);
});

it("fails the waiting job by name when the address gives something else, or nothing in time", async () => {
  answer = firstLarge(whole(Buffer.from("<html>Sign in</html>"), "text/html"));
  const changed = await save();
  await work(changed);
  expect(await download()).toEqual({ state: "failed", failure_code: "link_not_pdf" });
  await work(changed);
  expect(await extraction(changed)).toMatchObject({ status: "failed", error_code: "link_not_pdf" });

  answer = whole();
  const forgotten = await save();
  await work(forgotten);
  const { link_ingest_id: id } = (await extraction(forgotten)).metadata_json;
  await db.pool.query("UPDATE file_ingests SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
  expect(await download(id)).toEqual({ state: "skipped" });
  await work(forgotten);
  expect(await extraction(forgotten)).toMatchObject({ status: "failed", error_code: "link_download_ended" });
});

it("downloads one candidate of an arXiv paper and refuses another version than the one named", async () => {
  __setArxivThrottleForTests({ minIntervalMs: 0 });
  const asked: string[] = [];
  let moved = false;
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = String(input);
    asked.push(url);
    if (url.includes("/html/")) return new Response("none", { status: 404 });
    if (moved && url.endsWith("v2")) return new Response(null, { status: 302, headers: { location: "https://arxiv.org/pdf/2401.00001v3" } });
    return new Response(new Uint8Array(LARGE), { status: 200, headers: { "content-type": "application/pdf" } });
  });
  const item = await save(owner, "https://arxiv.org/abs/2401.00001v2");
  expect((await work(item, publicAddressGuard)).status).toBe("pending");
  expect(asked).toEqual(["https://arxiv.org/html/2401.00001v2", "https://arxiv.org/pdf/2401.00001v2"]);
  const rows = await ingests();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ origin_uri: "https://arxiv.org/pdf/2401.00001v2", intent_json: { arxiv: { base_id: "2401.00001", version: "v2" } } });
  moved = true;
  expect(await download(undefined, { guard: publicAddressGuard })).toEqual({ state: "failed", failure_code: "link_version_changed" });
});
