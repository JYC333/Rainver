import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FileTarget, PdfAnchor } from "@rainver/protocol";
import { pdfPageText, pdfQuoteOf } from "@rainver/reader-document";
import { withTransaction } from "../src/db/tx.js";
import { __resetContentPolicyGuardsForTests } from "../src/modules/access/contentPolicyGuards.js";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { contentAccessModule } from "../src/modules/contentAccess/index.js";
import { PAGE_ENGINE, readPdfPages } from "../src/modules/files/pageText.js";
import { __resetVersionDependentsForTests } from "../src/modules/files/purge.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { annotationsForModel, proveForModel, releaseAnnotations, type ModelReader } from "../src/modules/reader/agentReading.js";
import { readerModule } from "../src/modules/reader/routeModule.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { seedRun, seedSpaceMember } from "./support/domainSeeds.js";
import { createFileWorld, makeOwnerAdmin, type FileWorld } from "./support/fileWorld.js";
import { startRacing, waitForLockWaiter } from "./support/lockWait.js";
import { linesPdf } from "./support/pagePdf.js";
import { annotating, areaAnchor, joinProject, overPages, pageAnchor, textAnchor } from "./support/pdfAnnotations.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** A quote reaches a model only when the server found it in the PDF, and a share that a Run has read is taken back only knowingly. */
const database = useTestDatabase(import.meta.filename, { max: 10 });
let world: FileWorld, colleague: string;
const { mark, policy, disclose, detail } = annotating(() => world);
const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const shared = (): FileTarget => ({ kind: "reading", project_id: world.project, visibility: "space_shared" });
const owner = () => ({ spaceId: world.space, userId: world.owner });
const ALL = { shared: false }, SHARED = { shared: true };
const PAGES = [["Attention is all you need", "The dominant models", "end of one"], ["start of two", "Attention again"], []];
const TEXT = PAGES.map((lines) => lines.join("\n"));

/** The anchor that the reader makes for these words. */
const found = (words: string, page = 0) => textAnchor(words, { page, on: TEXT[page]! });
const stateOf = async (id: string) => (await rows("SELECT anchor_state FROM reader_annotations WHERE id = $1", [id]))[0].anchor_state;
const forModel = async (version: string, who = owner(), reads = ALL) => {
  await proveForModel(world.config, who, version, undefined, reads);
  return annotationsForModel(database.pool, world.config, who, version, undefined, reads);
};
/** A Run of the Space, and the release of annotations to it. */
async function reading(): Promise<{ run: string; give: (db: Queryable, ids: string[], reads?: { shared: boolean }) => Promise<void> }> {
  const run = randomUUID();
  await seedRun(database.pool, { id: run, space: world.space, owner: world.owner, agent: randomUUID(), version: randomUUID() });
  const reader: ModelReader = { identity: owner(), runId: run, agentId: null, operation: "reader.annotation.list", personal: false };
  return { run, give: (db, ids, reads = ALL) => releaseAnnotations(db, reader, ids, reads) };
}
const giving = (ids: string[], give: (db: Queryable, ids: string[]) => Promise<void>) => withTransaction(database.pool, (tx) => give(tx, ids));

beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterAll(() => { fileUseSites.__resetForTests(); __resetContentPolicyGuardsForTests(); __resetVersionDependentsForTests(); });
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database, { modules: [contentAccessModule, readerModule] });
  await makeOwnerAdmin(world);
  colleague = randomUUID();
  await seedSpaceMember(database.pool, { space: world.space, user: colleague });
  await joinProject(world, colleague);
});
afterEach(async () => { if (database.available) await world.close(); });

describe("the text of pages on the server", () => {
  it("is what the offsets of the reader count in, and nothing for what is no PDF", async () => {
    const file = await world.add(linesPdf(PAGES), { target: shared() }), of = { space_id: world.space, id: file.version_id };
    const read = (await readPdfPages(database.pool, world.config, of, [1, 0, 7]))!;
    // An upgrade of the reader changes this constant with it: what could not be proven is then tried again.
    expect(read.engine).toBe(PAGE_ENGINE);
    expect(read.page_count).toBe(3);
    expect(read.pages.map((page) => [page.page_index, pdfPageText(page.items).text])).toEqual([[0, TEXT[0]], [1, TEXT[1]]]);
    expect(read.pages[0]).toMatchObject({ view: [0, 0, 600, 800], rotate: 0, user_unit: 1, page_label: "1" });
    expect((await readPdfPages(database.pool, world.config, of, { all: 2 }))).toMatchObject({ page_count: 3, pages: [] });
    expect((await readPdfPages(database.pool, world.config, of, { all: 3 }))!.pages.map((page) => page.items.length > 0)).toEqual([true, true, false]);
    const broken = await world.add(Buffer.from("%PDF-1.4\nnothing\n%%EOF\n"), { name: "broken.pdf", target: shared() });
    expect(await readPdfPages(database.pool, world.config, { space_id: world.space, id: broken.version_id }, [0])).toBeNull();
  });
});

describe("the proof of a quote", () => {
  it("holds for what the PDF says at that place, and for nothing else", async () => {
    const { version_id: version } = await world.add(linesPdf(PAGES), { target: shared() });
    const wrongBox: PdfAnchor = { ...found("dominant"), parts: [{ ...found("dominant").parts[0]!, page_box: { view: [0, 0, 600, 900], rotate: 0, user_unit: 1 } }] };
    const over = overPages("of one", "start of two");
    over.parts[0]!.text_range = { start: TEXT[0]!.length - 6, end: TEXT[0]!.length };
    over.quote = pdfQuoteOf([{ text: TEXT[0]!, ...over.parts[0]!.text_range }, { text: TEXT[1]!, start: 0, end: 12 }]);
    const around = (more: object): PdfAnchor => ({ ...found("dominant"), quote: { ...found("dominant").quote!, ...more } });
    const changed = async (path: string, value: unknown) => {
      const id = await mark(version, found("dominant"));
      await rows("UPDATE reader_annotations SET anchor_json = jsonb_set(anchor_json, $2::text[], $3::jsonb) WHERE id = $1", [id, path, JSON.stringify(value)]);
      return id;
    };
    const good = [await mark(version, found("Attention is all")), await mark(version, over), await mark(version, areaAnchor(2)), await mark(version, pageAnchor(1))];
    const bad = [await mark(version, textAnchor("Invented wo", { start: 0 })), await mark(version, around({ prefix: "Not the " })), await mark(version, around({ suffix: "" })),
      await changed("{text_source}", null), await changed("{parts,0,text_range}", null), await mark(version, textAnchor("Attention", { start: 1 })), await mark(version, wrongBox),
      await changed("{parts,0,page_index}", 9)];
    const given = await forModel(version);
    expect(await Promise.all(good.map(stateOf))).toEqual(good.map(() => "verified"));
    expect(await Promise.all(bad.map(stateOf))).toEqual(bad.map(() => "unverified"));
    // What is left out is counted and not described.
    expect(new Set(given.annotations.map((each) => each.annotation_id))).toEqual(new Set(good));
    expect(given.unproven).toBe(bad.length);
    expect(JSON.stringify(given)).not.toContain("Invented");
    expect(given.annotations.find((each) => each.annotation_id === good[1])).toMatchObject({ quote: "of one start of two", page: 1, author: "me", origin: "person" });
    // The person goes on using them.
    expect((await detail(version, bad[0]!)).status).toBe(200);
  });

  it("is tried once for a rule and an engine, and again on another day for a PDF that could not be read", async () => {
    const { version_id: version } = await world.add(linesPdf(PAGES), { target: shared() }), id = await mark(version, textAnchor("Invented"));
    const tried = async () => (await rows("SELECT anchor_tried FROM reader_annotations WHERE id = $1", [id]))[0].anchor_tried;
    expect((await forModel(version)).unproven).toBe(1);
    expect(await tried()).toBe(`v2 ${PAGE_ENGINE}`);
    // Now it would hold, but nobody looks: whether it is asked for shows by this.
    await rows("UPDATE reader_annotations SET anchor_json = $2 WHERE id = $1", [id, JSON.stringify(found("dominant"))]);
    expect(await forModel(version)).toMatchObject({ unproven: 1, provable: false });
    for (const [before, provable] of [["v2 5.0.0", true], [`v2 ${PAGE_ENGINE} unread 2026-01-01`, true], [`v2 ${PAGE_ENGINE} unread ${new Date().toISOString().slice(0, 10)}`, false]] as const) {
      await rows("UPDATE reader_annotations SET anchor_tried = $2, anchor_state = 'unverified' WHERE id = $1", [id, before]);
      expect((await annotationsForModel(database.pool, world.config, owner(), version, undefined, ALL)).provable).toBe(provable);
      expect((await forModel(version)).unproven).toBe(provable ? 0 : 1);
    }
    const broken = await world.add(Buffer.from("%PDF-1.4\nnothing\n%%EOF\n"), { name: "broken.pdf", target: shared() });
    await mark(broken.version_id, pageAnchor());
    expect(await forModel(broken.version_id)).toMatchObject({ unproven: 1, provable: false });
    expect((await rows("SELECT anchor_tried FROM reader_annotations WHERE file_version_id = $1", [broken.version_id]))[0].anchor_tried).toMatch(/ unread \d{4}-\d\d-\d\d$/);
  });

  it("is tried once a day while another engine reads the PDF than the one that is expected", async () => {
    const { version_id: version } = await world.add(linesPdf(PAGES), { target: shared() }), id = await mark(version, textAnchor("Invented"));
    // The program that reads a PDF, which answers as the next engine would.
    const programs = await mkdtemp(join(tmpdir(), "next-engine-")), path = process.env.PATH, real = path!.split(":").map((folder) => join(folder, "prlimit")).find(existsSync);
    await writeFile(join(programs, "prlimit"), `#!/bin/sh\necho >> "${programs}/opened"\n"${real}" "$@" | sed 's/"engine":"${PAGE_ENGINE}"/"engine":"99.0.0"/'\n`, { mode: 0o755 });
    process.env.PATH = `${programs}:${path}`;
    try {
      const opened = async () => (await readFile(join(programs, "opened"), "utf8")).length;
      expect(await forModel(version)).toMatchObject({ unproven: 1, provable: false });
      expect(await opened()).toBe(1);
      expect((await forModel(version)).unproven).toBe(1);
      expect(await opened()).toBe(1);
      // The expected engine has not tried it, so it is not given up.
      await rows("UPDATE reader_annotations SET anchor_tried = regexp_replace(anchor_tried, '\\d{4}-\\d\\d-\\d\\d$', '2026-01-01') WHERE id = $1", [id]);
      expect((await forModel(version)).unproven).toBe(1);
      expect(await opened()).toBe(2);
    } finally { process.env.PATH = path; await rm(programs, { recursive: true }); }
  });

  it("gives a model what the person reads, and in a shared conversation only what the Project reads", async () => {
    const { version_id: version } = await world.add(linesPdf(PAGES), { target: shared() });
    const mine = await mark(version, found("dominant")), open = await mark(version, found("Attention is"), { comment: { body: "Central" } });
    expect((await policy(open, "space_shared", world.project)).status).toBe(200);
    world.as(colleague);
    const theirs = await mark(version, textAnchor("not there", { page: 1, start: 0 }));
    world.as(world.owner);
    const all = await forModel(version);
    expect(all.annotations.map((each) => each.annotation_id).sort()).toEqual([mine, open].sort());
    // Not even the count tells of what somebody else marked for themselves.
    expect(all.unproven).toBe(0);
    const theirView = await forModel(version, { spaceId: world.space, userId: colleague }, SHARED);
    expect(theirView).toMatchObject({ annotations: [{ annotation_id: open, author: expect.stringMatching(/^(?!me$)/), comments: [{ text: "Central", origin: "person" }], comment_count: 1 }], unproven: 0 });
    expect((await forModel(version, { spaceId: world.space, userId: colleague })).unproven).toBe(1);
    expect(await stateOf(theirs)).toBe("unverified");
    await expect(annotationsForModel(database.pool, world.config, { spaceId: world.space, userId: randomUUID() }, version, undefined, ALL)).rejects.toMatchObject({ statusCode: 404 });
  });

  it("is asked for again when the annotation leaves", async () => {
    const { version_id: version, use } = await world.add(linesPdf(PAGES), { target: shared() });
    const id = await mark(version, found("dominant")), wrong = await mark(version, textAnchor("invented"));
    await forModel(version);
    const { run, give } = await reading();
    await expect(giving([id, wrong], give)).rejects.toThrow("operation_release_refused");
    await expect(withTransaction(database.pool, (tx) => give(tx, [id], SHARED))).rejects.toThrow("operation_release_refused");
    expect(await rows("SELECT 1 FROM agent_data_read_logs")).toEqual([]);
    await giving([id], give);
    expect(await rows("SELECT run_id, resource_type, resource_ids_json, action_id FROM agent_data_read_logs")).toEqual([
      { run_id: run, resource_type: "reader_annotation", resource_ids_json: [id], action_id: "reader.annotation.list" }]);
    await world.act("file.use.remove", { use });
    await expect(giving([id], give)).rejects.toThrow("operation_release_refused");
  });
});

describe("a share that a Run has read", () => {
  async function sharedOne() {
    const { version_id: version } = await world.add(linesPdf(PAGES), { target: shared() }), id = await mark(version, found("dominant"));
    expect((await policy(id, "space_shared", world.project)).status).toBe(200);
    await forModel(version);
    return { id, version };
  }
  const narrow = (id: string, confirmation: string) => policy(id, "private", world.project, { demotion_confirmation_id: confirmation });

  it("is taken back once the person has seen that Run", async () => {
    const { id, version } = await sharedOne(), { run, give } = await reading();
    const before = await disclose(id);
    await giving([id], give);
    // What was shown before the Run read it confirms nothing any more.
    expect(await narrow(id, before.data.confirmation_id)).toMatchObject({ status: 409, error: { metadata: { code: "demotion_exposure_changed" } } });
    expect((await detail(version, id)).body.shared).toBe(true);
    const told = await disclose(id);
    expect(told.status, JSON.stringify(told)).toBe(201);
    const shown = await world.app.inject({ method: "GET", url: `/api/v1/content-access/reader_annotation/${id}/demotion-disclosures/${told.data.confirmation_id}` });
    expect(shown.statusCode, shown.body).toBe(200);
    expect(shown.json().exposure.consuming_runs).toMatchObject([{ run_id: run }]);
    expect((await narrow(id, told.data.confirmation_id)).status).toBe(200);
    expect((await detail(version, id)).body.shared).toBe(false);
  });

  it("meets a release that is under way: the record is counted, or the release sees the narrower annotation", async () => {
    const { id, version } = await sharedOne(), told = await disclose(id), { give } = await reading();
    const racing = await withTransaction(database.pool, async (tx) => {
      await give(tx, [id], SHARED);
      const narrowing = startRacing(narrow(id, told.data.confirmation_id));
      await waitForLockWaiter(database.pool, { settled: narrowing.settled });
      return narrowing;
    });
    expect(await racing.outcome).toMatchObject({ status: 409, error: { metadata: { code: "demotion_exposure_changed" } } });
    expect((await narrow(id, (await disclose(id)).data.confirmation_id)).status).toBe(200);
    expect((await detail(version, id)).body.shared).toBe(false);
    await expect(withTransaction(database.pool, (tx) => give(tx, [id], SHARED))).rejects.toThrow("operation_release_refused");
  });
});
