import { inheritDatabaseReadAuthority } from "../src/db/readAuthority.js";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FileReceipt, FileTarget, PdfAnchor } from "@rainver/protocol";
import { withTransaction } from "../src/db/tx.js";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { artifactsModule } from "../src/modules/artifacts/index.js";
import { __setArtifactIdentityForTests } from "../src/modules/artifacts/routes.js";
import { __resetContentPolicyGuardsForTests } from "../src/modules/access/contentPolicyGuards.js";
import { contentDecisionFromDb, contentOwnerFromDb } from "../src/modules/access/contentAccessQuery.js";
import { contentAccessModule } from "../src/modules/contentAccess/index.js";
import { ContentAccessService } from "../src/modules/contentAccess/service.js";
import { __resetVersionDependentsForTests, purgeFiles } from "../src/modules/files/purge.js";
import { enterLockRank } from "../src/modules/files/locks.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { linkTaskEntities } from "../src/modules/projectWork/taskLinks.js";
import { PgFileAnnotationRepository } from "../src/modules/reader/fileAnnotations.js";
import { holdFileVersion } from "../src/modules/reader/fileVersions.js";
import { readerModule } from "../src/modules/reader/routeModule.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { seedRun, seedSpaceMember } from "./support/domainSeeds.js";
import { createFileWorld, makeOwnerAdmin, pdf, type FileWorld } from "./support/fileWorld.js";
import { startRacing, waitForLockWaiter } from "./support/lockWait.js";
import { annotating, areaAnchor, joinProject, overPages, pageAnchor, part, textAnchor } from "./support/pdfAnnotations.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** Annotations on the pages of one version of a PDF: what is kept, who sees it, and what changes it. */
const database = useTestDatabase(import.meta.filename, { max: 10 });
let world: FileWorld, colleague: string;
const { call, create, mark, list, detail, change, policy, disclose } = annotating(() => world);

const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const count = async (table: string) => (await rows(`SELECT count(*)::int AS n FROM ${table}`))[0].n;
const inProject = (visibility: "private" | "space_shared" = "space_shared"): FileTarget => ({ kind: "reading", project_id: world.project, visibility });
const documents = (): FileTarget => ({ kind: "project_document", project_id: world.project });
const again = (file: FileReceipt, name: string, target = file.use.kind === "source_item" ? inProject() : documents()) =>
  world.add(pdf(name), { name, target, resolution: { kind: "new_version", use: file.use } });
const show = (file: FileReceipt, visibility: string) =>
  rows(`UPDATE ${file.use.kind === "source_item" ? "source_items" : "artifacts"} SET visibility = $2 WHERE id = $1`, [file.use.id, visibility]);
const oversight = (mode: string) => rows("UPDATE spaces SET oversight_mode = $2 WHERE id = $1", [world.space, mode]);
/** A PDF everybody in the Project reads, with a shared annotation of the owner. */
async function sharedAnnotation(target = inProject()) {
  const file = await world.add(pdf(randomUUID()), { target });
  await show(file, "space_shared");
  const id = await mark(file.version_id, textAnchor(), { comment: { body: "Look at this" } });
  expect((await policy(id, "space_shared", world.project)).status).toBe(200);
  return { file, id, version: file.version_id };
}
const publish = (id: string) => world.act("content.publication.request",
  { resource_type: "reader_annotation", resource_id: id, visibility: "space_shared", access_level: "full", project_id: world.project, grants: [] });
async function takeBack(id: string) {
  const told = await disclose(id);
  if (told.status !== 201) return told;
  return policy(id, "private", world.project, { demotion_confirmation_id: told.data.confirmation_id });
}

beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterAll(() => { fileUseSites.__resetForTests(); __resetContentPolicyGuardsForTests(); __resetVersionDependentsForTests(); });
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database, { modules: [artifactsModule, contentAccessModule, readerModule] });
  colleague = randomUUID();
  await seedSpaceMember(database.pool, { space: world.space, user: colleague });
  await joinProject(world, colleague);
  __setArtifactIdentityForTests({ spaceId: world.space, userId: world.owner });
});
afterEach(async () => {
  __setArtifactIdentityForTests(null);
  if (database.available) await world.close();
});

describe("an annotation in a PDF", () => {
  it("is kept privately with its place, changed, removed and brought back", async () => {
    const { version_id: version, file_id } = await world.add(pdf("one"), { target: inProject() });
    for (const [anchor, type, quote, order] of [
      [textAnchor("some words"), "highlight", "some words", [0, 10, 110_000]], [areaAnchor(), "area", "", [0, 40, 500_000]], [pageAnchor(2), "bookmark", "", [2, 0, 0]],
    ] as const) {
      const id = await mark(version, anchor, { color: "green", label: " mine " });
      const { body } = await detail(version, id);
      expect(body, type).toMatchObject({
        id, revision: 0, annotation_type: type, color: "green", label: "mine", quote, quote_text: quote, quote_truncated: false, shared: false, is_mine: true,
        author: { user_id: world.owner }, comments: { count: 0, open: false }, anchor, order: order.slice(1),
      });
      expect((await rows("SELECT visibility, access_level, project_id, file_version_id, body_version_json, anchor_state FROM reader_annotations WHERE id = $1", [id]))[0])
        .toEqual({ visibility: "private", access_level: "full", project_id: world.project, file_version_id: version, body_version_json: null, anchor_state: "unverified" });
      expect(Object.values((await rows("SELECT page_index, sort_offset, sort_top FROM reader_annotations WHERE id = $1", [id]))[0]), type).toEqual(order);
      expect((await change(id, { color: "red", expected_revision: 0 })).status, type).toBe(200);
      const red = (await detail(version, id)).body;
      expect(red, type).toMatchObject({ revision: 1, color: "red" });
      // The same again changes nothing, also not when it was changed.
      expect((await change(id, { color: "red", label: "mine", expected_revision: 1 })).status, type).toBe(200);
      expect((await detail(version, id)).body, type).toEqual(red);
      // It names the revision to bring it back from, also when it was removed already.
      for (const again of [false, true]) expect(await call("DELETE", `/annotations/${id}`), `${type} ${again}`).toMatchObject({ status: 200, body: { data: { revision: 2 } } });
      expect((await detail(version, id)).status, type).toBe(404);
      expect((await change(id, { status: "active", expected_revision: 2 })).status, type).toBe(200);
      expect((await detail(version, id)).body, type).toMatchObject({ revision: 3 });
    }
    expect((await list(version)).body).toMatchObject({
      document: { file_id, version_id: version, ordinal: 1, is_latest: true, can_share: true, open_path: expect.stringContaining("/library/items/") },
      items: [{ annotation_type: "highlight" }, { annotation_type: "area" }, { annotation_type: "bookmark" }],
      next_cursor: null, summary: { total: 3, withheld_count: 0, other_versions: [] },
    });
  });

  it("refuses a place that does not hold together, by its field", async () => {
    const { version_id: version } = await world.add(pdf("rules"));
    const text = textAnchor(), [first] = text.parts, two = overPages("first", "second");
    const parts = (more: object): PdfAnchor => ({ ...text, parts: [{ ...first!, ...more }] });
    const refused: [string, PdfAnchor, string][] = [
      ["length", { ...text, quote: { ...text.quote!, exact: "some word" } }, "quote.exact"],
      ["blank", { ...textAnchor("   ") }, "quote.exact"],
      ["no quote", { ...text, quote: null }, "quote"],
      ["no source", { ...text, text_source: null }, "text_source"],
      ["quote of an area", { ...areaAnchor(), quote: text.quote }, "quote"],
      ["source of a page", { ...pageAnchor(), text_source: text.text_source }, "text_source"],
      ["pages apart", { ...two, parts: [two.parts[0]!, { ...two.parts[1]!, page_index: 5 }] }, "parts.1.page_index"],
      ["pages the wrong way", { ...two, parts: [two.parts[1]!, two.parts[0]!] }, "parts.1.page_index"],
      ["pages not joined", { ...two, quote: { ...two.quote!, exact: "first second" } }, "quote.exact"],
      ["area on two pages", { ...areaAnchor(), parts: [areaAnchor(0).parts[0]!, areaAnchor(1).parts[0]!] }, "parts"],
      ["outside", parts({ rects: [[50, 700, 700, 712]] }), "parts.0.rects.0"],
      ["empty after clamping", parts({ rects: [[600, 700, 600.5, 712]] }), "parts.0.rects.0"],
      ["upside down", parts({ rects: [[200, 712, 50, 700]] }), "parts.0.rects.0"],
      ["no page", parts({ page_box: { ...first!.page_box, view: [0, 0, 0, 800] } }), "parts.0.page_box.view"],
      ["no line", parts({ rects: [] }), "parts.0.rects"],
      ["two areas", { ...areaAnchor(), parts: [part(0, { rects: [[1, 1, 2, 2], [3, 3, 4, 4]] })] }, "parts.0.rects"],
      ["bookmark with a rectangle", { ...pageAnchor(), parts: [part(0, { rects: [[1, 1, 2, 2]] })] }, "parts.0.rects"],
      ["no range", parts({ text_range: null }), "parts.0.text_range"],
      ["empty range", parts({ text_range: { start: 10, end: 10 } }), "parts.0.text_range"],
      ["range of an area", { ...areaAnchor(), parts: [{ ...areaAnchor().parts[0]!, text_range: { start: 0, end: 1 } }] }, "parts.0.text_range"],
      ["text beside text", parts({ near_offset: 3 }), "parts.0.near_offset"],
    ];
    for (const [name, anchor, field] of refused) {
      const answer = await create(version, anchor);
      expect([answer.status, answer.code, answer.body.error.metadata.field], name).toEqual([422, "anchor_invalid", field]);
    }
    expect(await create(version, text, { annotation_type: "area" })).toMatchObject({ status: 422, code: "anchor_invalid", body: { error: { metadata: { field: "target" } } } });
    // Within the tolerance it is brought back onto the page.
    const kept = await mark(version, parts({ rects: [[-0.5, 700, 200.00049, 800.9]] }));
    expect((await detail(version, kept)).body.parts[0].rects).toEqual([[0, 700, 200, 800]]);
  });

  it("takes a place at its limits and nothing beyond them", async () => {
    const { version_id: version } = await world.add(pdf("limits"));
    const text = textAnchor(), [first] = text.parts, box = first!.page_box, lines = (count: number) => Array.from({ length: count }, () => first!.rects[0]!);
    const parts = (more: object): PdfAnchor => ({ ...text, parts: [{ ...first!, ...more }] });
    const quoted = (more: object): PdfAnchor => ({ ...text, quote: { ...text.quote!, ...more } });
    const over = overPages("first", "second"), split = (one: number, two: number): PdfAnchor =>
      ({ ...over, parts: [{ ...over.parts[0]!, rects: lines(one) }, { ...over.parts[1]!, rects: lines(two) }] });
    const area = areaAnchor().parts[0]!, near = (near_offset: number): PdfAnchor => ({ ...areaAnchor(), parts: [{ ...area, near_offset }] });
    const LAST = 100_000_000, unit = (user_unit: number) => ({ page_box: { ...box, user_unit } });
    const taken: [string, PdfAnchor, object?][] = [
      ["500 lines", split(300, 200)], ["the last page", parts({ page_index: 99_999 })], ["the smallest unit", parts(unit(0.0001))], ["the largest unit", parts(unit(75_000))],
      ["the last offset", parts({ text_range: { start: LAST - 10, end: LAST } })], ["the last place beside an area", near(LAST)],
      ["the longest quote", textAnchor("a".repeat(20_000))], ["the longest context", quoted({ prefix: "a".repeat(80), suffix: "b".repeat(80) })],
      ["the longest source", { ...text, text_source: { ...text.text_source!, version: "1".repeat(32) } }], ["the longest page label", parts({ page_label: "x".repeat(64) })],
      ["the longest label", text, { label: "l".repeat(128) }],
    ];
    for (const [name, anchor, more] of taken) expect((await create(version, anchor, more)).status, name).toBe(201);
    // One rule of these is about the whole anchor; the others are the request's own.
    expect(await create(version, split(300, 201))).toMatchObject({ status: 422, code: "anchor_invalid", body: { error: { metadata: { field: "parts" } } } });
    const refused: [string, PdfAnchor, object?][] = [
      ["501 lines on a page", parts({ rects: lines(501) })], ["a page before the first", parts({ page_index: -1 })], ["a page after the last", parts({ page_index: 100_000 })],
      ["half a page", parts({ page_index: 0.5 })], ["no unit", parts(unit(0))], ["a negative unit", parts(unit(-1))], ["too large a unit", parts(unit(75_001))],
      ["a range past the end", parts({ text_range: { start: LAST - 9, end: LAST + 1 } })], ["a range before the start", parts({ text_range: { start: -1, end: 9 } })],
      ["a place past the end", near(LAST + 1)], ["a place before the start", near(-1)], ["too long a quote", textAnchor("a".repeat(20_001))],
      ["too long a prefix", quoted({ prefix: "a".repeat(81) })], ["too long a suffix", quoted({ suffix: "a".repeat(81) })],
      ["no source version", { ...text, text_source: { ...text.text_source!, version: "" } }], ["too long a source version", { ...text, text_source: { ...text.text_source!, version: "1".repeat(33) } }],
      ["too long a page label", parts({ page_label: "x".repeat(65) })], ["too long a label", text, { label: "l".repeat(129) }],
      // JSON has no NaN and no infinity: they arrive as null.
      ["NaN", parts({ rects: [[NaN, 700, 200, 712]] })], ["infinity", parts({ rects: [[50, 700, Infinity, 712]] })],
      ["a huge number", parts({ rects: [[50, 700, 1e300, 712]] })], ["a huge page", parts({ page_box: { ...box, view: [0, 0, 1_000_001, 800] } })],
      ["a page without an end", parts({ page_box: { ...box, view: [0, 0, Infinity, 800] } })],
    ];
    for (const [name, anchor, more] of refused) expect((await create(version, anchor, more)).status, name).toBe(422);
    expect(await count("reader_annotations")).toBe(taken.length);
  });

  it("refuses text that cannot be stored, wherever it is", async () => {
    const { version_id: version } = await world.add(pdf("characters"));
    const id = await mark(version), text = textAnchor("ab");
    // A comment has the same rule in a text and when it is changed.
    const inText = randomUUID(), item = await world.add(pdf("beside a text"), { name: "text.pdf" });
    await rows(`INSERT INTO reader_annotations (id, space_id, document_type, document_id, annotation_type, quote_text, anchor_json, color, visibility, access_level, status,
                                                anchor_state, created_by_user_id, owner_user_id, created_at, updated_at)
                VALUES ($1, $2, 'source_item', $3, 'highlight', 'words', '{}', 'yellow', 'private', 'full', 'active', 'unverified', $4, $4, now(), now())`,
      [inText, world.space, item.use.id, world.owner]);
    expect((await call("POST", `/annotations/${inText}/comments`, { body: "Kept" })).status).toBe(201);
    const { comment } = (await rows("SELECT id AS comment FROM reader_comments"))[0];
    for (const bad of ["\u0000", "\ud800"]) {
      const quote = { ...text.quote! };
      const sent: [string, Promise<{ status: number }>][] = [
        ["exact", create(version, { ...text, quote: { ...quote, exact: `a${bad}` } })],
        ["prefix", create(version, { ...text, quote: { ...quote, prefix: bad } })],
        ["suffix", create(version, { ...text, quote: { ...quote, suffix: bad } })],
        ["page label", create(version, { ...text, parts: [{ ...text.parts[0]!, page_label: bad }] })],
        ["engine version", create(version, { ...text, text_source: { ...text.text_source!, version: bad } })],
        ["label", create(version, text, { label: bad })],
        ["first comment", create(version, text, { comment: { body: `x${bad}` } })],
        ["changed label", change(id, { label: bad, expected_revision: 0 })],
        ["comment", call("POST", `/annotations/${id}/comments`, { body: `x${bad}` })],
        ["comment on a text", call("POST", `/annotations/${inText}/comments`, { body: `x${bad}` })],
        ["changed comment", call("PATCH", `/comments/${comment}`, { body: `x${bad}` })],
      ];
      for (const [name, answer] of sent) expect((await answer).status, `${name} ${JSON.stringify(bad)}`).toBe(422);
    }
    expect(await count("reader_annotations")).toBe(2);
    expect(await rows("SELECT body FROM reader_comments")).toEqual([{ body: "Kept" }]);
  });

  it("is written with its first comment or not at all", async () => {
    const { version_id: version } = await world.add(pdf("comment"));
    const made = await create(version, textAnchor(), { comment: { body: "First" } });
    expect(made).toMatchObject({ status: 201, body: { data: { kind: "annotation", id: made.body.data.annotation_id, document_type: "file_version", document_id: version } } });
    const id = made.body.data.id;
    expect((await list(version)).body.items).toMatchObject([{ id, comments: { count: 1, open: true } }]);
    const { body: { items: [thread] } } = await call("GET", `/annotations/${id}/threads`);
    expect(thread.comments).toMatchObject([{ body: "First" }]);
    expect((await call("PATCH", `/comment-threads/${thread.id}`, { status: "resolved" })).status).toBe(200);
    expect((await detail(version, id)).body.comments).toEqual({ count: 1, open: false });
    await rows(`CREATE FUNCTION refuse_comment() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no comments today'; END $$`);
    await rows("CREATE TRIGGER refuse_comment BEFORE INSERT ON reader_comments FOR EACH ROW EXECUTE FUNCTION refuse_comment()");
    try {
      expect((await create(version, areaAnchor(), { comment: { body: "Second" } })).status).toBe(500);
    } finally {
      await rows("DROP FUNCTION refuse_comment() CASCADE");
    }
    expect([await count("reader_annotations"), await count("reader_comment_threads")]).toEqual([1, 1]);
  });
});

describe("conflicts and repeated requests", () => {
  it("answers a change of an older state with a conflict that its key repeats, and takes it under a new one", async () => {
    const { version_id: version } = await world.add(pdf("conflict")), id = await mark(version);
    expect(await change(id, { color: "red" })).toMatchObject({ status: 422, code: "expected_revision_required" });
    expect(await change(id, { color: "beige", expected_revision: 0 })).toMatchObject({ status: 422 });
    expect((await change(id, { color: "red", expected_revision: 0 })).status).toBe(200);
    const key = randomUUID();
    for (let time = 0; time < 2; time++) expect(await change(id, { color: "blue", expected_revision: 0 }, key)).toMatchObject({ status: 409, code: "annotation_changed" });
    expect((await change(id, { color: "blue", expected_revision: 1 })).status).toBe(200);
    expect((await detail(version, id)).body).toMatchObject({ color: "blue", revision: 2 });
  });

  it("keeps one bookmark of a person on a page", async () => {
    const { file, version } = await sharedAnnotation();
    const both = await Promise.all([create(version, pageAnchor(3), { label: "a" }), create(version, pageAnchor(3), { label: "b" })]);
    expect(both.map((each) => each.status)).toEqual([201, 201]);
    const [{ id }] = await rows("SELECT id FROM reader_annotations WHERE annotation_type = 'bookmark'");
    expect(both.map((each) => each.body.data.id)).toEqual([id, id]);
    const kept = (await detail(version, id)).body;
    expect((await create(version, pageAnchor(3), { label: "c", color: "red" })).body.data.id).toBe(id);
    expect((await detail(version, id)).body).toEqual(kept);
    world.as(colleague);
    expect((await create(version, pageAnchor(3))).body.data.id).not.toBe(id);
    world.as(world.owner);
    // One that was removed cannot return beside the one that took its page.
    await call("DELETE", `/annotations/${id}`);
    const next = await mark(version, pageAnchor(3)), key = randomUUID();
    for (let time = 0; time < 2; time++) expect(await change(id, { status: "active", expected_revision: 1 }, key)).toMatchObject({ status: 409, code: "bookmark_exists" });
    await call("DELETE", `/annotations/${next}`);
    expect((await change(id, { status: "active", expected_revision: 1 })).status).toBe(200);
    expect(await create(version, pageAnchor(4), { comment: { body: "No" } })).toMatchObject({ status: 422, code: "bookmark_comment_unsupported" });
    expect(await call("POST", `/annotations/${id}/comments`, { body: "No" })).toMatchObject({ status: 422, code: "bookmark_comment_unsupported" });
    expect(file.file_id).toBeTruthy();
  });

  it("does nothing by the rules of a text, and queues no Job for it", async () => {
    const { version_id: version } = await world.add(pdf("text only")), id = await mark(version), jobs = await count("jobs");
    const range = { ...replacement(), expected_quote_text: "some words", expected_anchor_json: {} };
    const asked: [string, "POST" | "PATCH", string, object][] = [
      ["range", "PATCH", `/annotations/${id}/range`, range],
      ["evidence", "POST", `/annotations/${id}/evidence`, {}],
      ["memory", "POST", `/annotations/${id}/proposals`, { proposal_type: "memory_create" }],
      ["knowledge", "POST", `/annotations/${id}/proposals`, { proposal_type: "knowledge_create" }],
    ];
    for (const [name, method, path, body] of asked) {
      expect(await call(method, path, body), name).toMatchObject({ status: 422, code: "reader_document_unsupported" });
      world.as(world.member);
      expect((await call(method, path, body)).status, name).toBe(404);
      world.as(world.owner);
    }
    for (const path of ["", "/annotations", "/position"]) expect((await call("GET", `/documents/file_version/${version}${path}`)).status, path).toBe(400);
    expect((await call("PUT", `/documents/file_version/${version}/position`, {})).status).toBe(422);
    expect(await count("jobs")).toBe(jobs);
  });
});

function replacement() {
  const hash = "a".repeat(64), anchor = { schema_version: 1, normalizer: "plain_text_v1", quote_text: "beta", text_range: { start: 6, end: 10, unit: "utf16" }, before_context: "", after_context: "",
    document_ref: { document_type: "source_item", document_id: "x" }, content_hash: hash, structure_hash: hash };
  return { quote_text: "beta", anchor_json: anchor, content_hash: hash, structure_hash: hash };
}

describe("the list", () => {
  it("goes through thousands in order, each once, with the same number of queries for every page", async () => {
    const { version_id: version } = await world.add(pdf("long"));
    const id = await mark(version);
    await rows(
      `INSERT INTO reader_annotations (id, space_id, project_id, document_type, document_id, annotation_type, quote_text, anchor_json, color, visibility, access_level, status,
                                       anchor_state, created_by_user_id, owner_user_id, page_index, sort_offset, sort_top, created_at, updated_at)
       SELECT gen_random_uuid()::text, space_id, project_id, document_type, document_id, annotation_type, quote_text, anchor_json, color, visibility, access_level, status,
              anchor_state, created_by_user_id, owner_user_id, n % 37, n % 11, n % 3, now(), now()
         FROM reader_annotations, generate_series(1, 4999) n WHERE id = $1`, [id]);
    const order = (await rows("SELECT id FROM reader_annotations ORDER BY page_index, sort_offset, sort_top, id")).map((row) => row.id);
    const seen: string[] = [], summaries: unknown[] = [];
    let cursor: string | null = null;
    do {
      const { body }: { body: any } = await list(version, `?limit=500${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...body.items.map((item: { id: string }) => item.id));
      summaries.push(body.summary);
      cursor = body.next_cursor;
    } while (cursor);
    expect(seen).toEqual(order);
    expect(summaries).toEqual([{ total: 5_000, withheld_count: 0, other_versions: [] }, ...Array(9).fill(null)]);
    expect((await list(version)).body.items).toHaveLength(200);
    const queries = async (query: Record<string, string>) => {
      let asked = 0;
      const counting = inheritDatabaseReadAuthority(database.pool, {
        query: (...input: Parameters<typeof database.pool.query>) => {
          asked += 1;
          return database.pool.query(...input);
        },
      } as unknown as Queryable);
      const page = await new PgFileAnnotationRepository(counting).list({ spaceId: world.space, userId: world.owner }, version, query);
      return { asked, next: page.next_cursor! };
    };
    const small = await queries({ limit: "1" }), large = await queries({ limit: "500" });
    expect(large.asked).toBe(small.asked);
    expect((await queries({ limit: "500", cursor: large.next })).asked).toBe((await queries({ limit: "1", cursor: small.next })).asked);
  });

  it("finds what has any part in a range of pages, and refuses a question it does not understand", async () => {
    const { version_id: version } = await world.add(pdf("pages"));
    const over = await mark(version, overPages("first", "second", 1)), alone = await mark(version, textAnchor("words", { page: 1 })), later = await mark(version, areaAnchor(4));
    const found = async (pages: string) => (await list(version, `?pages=${pages}`)).body.items.map((item: { id: string }) => item.id);
    expect(await found("3-3")).toEqual([over]);
    expect(await found("2-2")).toEqual([alone, over]);
    expect(await found("4-100000")).toEqual([later]);
    expect(await found("50-60")).toEqual([]);
    expect((await detail(version, over)).body).toMatchObject({ quote: "first second", parts: [{ page_index: 1 }, { page_index: 2 }] });
    const first = await list(version, "?limit=1&pages=2-5");
    expect(first.body).toMatchObject({ items: [{ id: alone }], summary: { total: 3 } });
    expect((await list(version, `?limit=1&pages=2-5&cursor=${first.body.next_cursor}`)).body.items).toMatchObject([{ id: over }]);
    for (const [query, code] of [
      ["pages=0-1", "pages_invalid"], ["pages=3-2", "pages_invalid"], ["pages=1-100001", "pages_invalid"], ["pages=2", "pages_invalid"], ["pages=a-b", "pages_invalid"],
      ["pages=1-2&pages=2-3", "pages_invalid"], ["limit=0", "limit_invalid"], ["limit=501", "limit_invalid"], ["limit=ten", "limit_invalid"], ["limit=1.5", "limit_invalid"],
      ["cursor=nonsense", "cursor_invalid"], [`cursor=${first.body.next_cursor}`, "cursor_invalid"], [`pages=1-5&cursor=${first.body.next_cursor}`, "cursor_invalid"],
      [`cursor=${Buffer.from('["",1,2,3]').toString("base64url")}`, "cursor_invalid"],
      // Sent twice, also when the two put together would read as one.
      [`pages=2-5&cursor=${first.body.next_cursor}&cursor=`, "cursor_invalid"], [`pages=2-5&cursor=${first.body.next_cursor}&cursor=${first.body.next_cursor}`, "cursor_invalid"],
    ]) {
      expect(await list(version, `?${query}`), query).toMatchObject({ status: 422, code });
      world.as(world.member);
      expect((await list(version, `?${query}`)).status, query).toBe(404);
      world.as(world.owner);
    }
  });

  it("cuts a long quote without breaking a character, and tells of other versions the person can read", async () => {
    const first = await world.add(pdf("v1"), { target: inProject() }), long = `${"a".repeat(299)}😀 end`;
    const early = await mark(first.version_id, textAnchor(long));
    const second = await again(first, "v2");
    expect((await list(first.version_id)).body).toMatchObject({ document: { is_latest: false }, items: [{ quote: "a".repeat(299), quote_truncated: true }] });
    expect((await detail(first.version_id, early)).body.quote_text).toBe(long);
    expect((await list(second.version_id)).body).toMatchObject({
      items: [], summary: { total: 0, other_versions: [{ version_id: first.version_id, ordinal: 1, count: 1, open_path: expect.any(String) }] },
    });
    // They bind to their version, whose own list has them.
    expect((await detail(second.version_id, early)).status).toBe(404);
    world.as(colleague);
    expect((await list(second.version_id)).body.summary.other_versions).toEqual([]);
    world.as(world.owner);
    await rows("UPDATE file_uses SET first_ordinal = 2 WHERE file_id = $1", [first.file_id]);
    expect((await list(first.version_id)).status).toBe(404);
    expect((await list(second.version_id)).body.summary.other_versions).toEqual([]);
  });
});

describe("who sees and changes annotations", () => {
  /** What anybody could try with an annotation, its thread and its comment. */
  async function attempts(version: string, id: string, thread: string, comment: string) {
    return [
      ["list", await list(version)], ["detail", await detail(version, id)], ["threads", await call("GET", `/annotations/${id}/threads`)],
      ["place", await call("GET", `/file-versions/${version}/position`)], ["note", await call("GET", `/documents/file_version/${version}/note`)],
      ["policy", await call("GET", `/api/v1/content-access/reader_annotation/${id}`)],
      ["access log", await call("GET", `/api/v1/content-access/reader_annotation/${id}/access-logs`)],
      ["create", await create(version, areaAnchor())], ["change", await change(id, { color: "red", expected_revision: 0 })], ["remove", await call("DELETE", `/annotations/${id}`)],
      ["comment", await call("POST", `/annotations/${id}/comments`, { body: "Mine" })], ["edit comment", await call("PATCH", `/comments/${comment}`, { body: "Other" })],
      ["thread", await call("PATCH", `/comment-threads/${thread}`, { status: "resolved" })],
      ["write place", await call("PUT", `/file-versions/${version}/position`, { current: { page_index: 0, x: 0, y: 0, progress: 0.1 }, client_at: new Date().toISOString() })],
      ["write note", await call("POST", `/documents/file_version/${version}/note`, {})],
      ["share", await policy(id, "space_shared", world.project)], ["disclose", await disclose(id)], ["publish", await publish(id)],
      ["range", await call("PATCH", `/annotations/${id}/range`, { ...replacement(), expected_quote_text: "some words", expected_anchor_json: {} })],
      ["evidence", await call("POST", `/annotations/${id}/evidence`, {})],
      ["memory", await call("POST", `/annotations/${id}/proposals`, { proposal_type: "memory_create" })],
      ["knowledge", await call("POST", `/annotations/${id}/proposals`, { proposal_type: "knowledge_create" })],
    ].map(([name, answer]) => [name, (answer as { status: number }).status]);
  }
  const parties = async (id: string) => (await rows("SELECT t.id AS thread, c.id AS comment FROM reader_comment_threads t JOIN reader_comments c ON c.thread_id = t.id WHERE t.annotation_id = $1", [id]))[0];
  const nothing = async () => [await count("reader_annotations"), await count("reader_comments"), await count("reader_positions"), await count("reader_document_notes")];

  it.each(["Source item", "Project document"])("shows a shared one to who reads the version of a %s, who may comment and no more", async (kind) => {
    const { file, id, version } = await sharedAnnotation(kind === "Source item" ? inProject() : documents()), hidden = await mark(version, areaAnchor());
    const { thread } = await parties(id);
    world.as(colleague);
    const seen = (await list(version)).body;
    expect(seen).toMatchObject({ items: [{ id, shared: true, is_mine: false, author: { user_id: world.owner }, comments: { count: 1 } }], summary: { total: 1, withheld_count: 0 } });
    expect(JSON.stringify(seen)).not.toContain(hidden);
    expect((await detail(version, hidden)).status).toBe(404);
    expect((await detail(version, id)).body).toMatchObject({ quote_text: "some words" });
    expect((await call("POST", `/annotations/${id}/comments`, { body: "I agree" })).status).toBe(201);
    for (const [name, answer] of [
      ["change", await change(id, { color: "red", expected_revision: 0 })], ["remove", await call("DELETE", `/annotations/${id}`)],
      ["share", await policy(id, "space_shared", world.project)], ["disclose", await disclose(id)], ["comment on a hidden one", await call("POST", `/annotations/${hidden}/comments`, { body: "?" })],
    ] as const) expect(answer.status, name).toBe(404);
    expect((await call("GET", `/annotations/${id}/threads`)).body.items.map((each: { id: string }) => each.id)).toContain(thread);
    // The document becomes private: the annotation keeps its state and is hidden with it.
    await show(file, "private");
    expect((await list(version)).status).toBe(404);
    expect((await detail(version, id)).status).toBe(404);
    world.as(world.owner);
    expect((await detail(version, id)).body.shared).toBe(true);
    await show(file, "space_shared");
    world.as(colleague);
    expect((await detail(version, id)).status).toBe(200);
  });

  it.each(["Source item", "Project document"])("hides everything of a %s from who cannot read the version, and writes nothing", async (kind) => {
    const { file, id, version } = await sharedAnnotation(kind === "Source item" ? inProject() : documents()), { thread, comment } = await parties(id);
    const later = await again(file, "later"), before = await nothing();
    const none = async (who: string) => expect((await attempts(version, id, thread, comment)).filter(([, status]) => status !== 404), who).toEqual([]);
    world.as(world.member);
    await none("outside the Project");
    // Another place shows it from the later version on: the person reads that one only.
    await rows("UPDATE file_uses SET first_ordinal = 2 WHERE file_id = $1", [file.file_id]);
    world.as(colleague);
    await none("reads a later version");
    expect((await list(later.version_id)).status).toBe(200);
    world.as(world.owner);
    await none("the author, whose place no longer shows it");
    await rows("UPDATE file_uses SET first_ordinal = 1 WHERE file_id = $1", [file.file_id]);
    // The author loses the place to somebody else.
    await rows(`UPDATE ${file.use.kind === "source_item" ? "source_items" : "artifacts"} SET visibility = 'private', owner_user_id = $2 WHERE id = $1`, [file.use.id, colleague]);
    for (const mode of ["none", "summary", "content", "full"]) {
      await oversight(mode);
      await none(`the owner of the Space by oversight ${mode}`);
    }
    expect(await nothing()).toEqual(before);
  });

  it("is admitted by any one place that shows the version", async () => {
    const { file, version } = await sharedAnnotation(), hidden = await world.add(pdf("other"), { target: documents() });
    await rows("UPDATE artifacts SET file_version_id = $2 WHERE id = $1", [hidden.use.id, version]);
    await rows("UPDATE file_uses SET file_id = $2 WHERE file_id = $1", [hidden.file_id, file.file_id]);
    world.as(colleague);
    expect((await list(version)).body.document).toMatchObject({ can_share: true });
    await show(file, "private");
    expect((await list(version)).status).toBe(404);
    await show(hidden, "space_shared");
    expect((await list(version)).body.document).toMatchObject({ can_share: true, open_path: expect.stringContaining("/artifacts/") });
  });

  it("opens other people's by the oversight of the Space only to who reads the version", async () => {
    const { version } = await sharedAnnotation();
    world.as(colleague);
    const theirs = await mark(version, textAnchor("private thought", { page: 2 }));
    world.as(world.owner);
    const seen = async () => { const { body } = await list(version); return [body.items.map((item: { id: string }) => item.id).includes(theirs), body.summary.withheld_count]; };
    expect(await seen()).toEqual([false, 0]);
    await oversight("summary");
    expect(await seen()).toEqual([false, 1]);
    expect((await detail(version, theirs)).status).toBe(404);
    await oversight("content");
    expect(await seen()).toEqual([true, 0]);
    await oversight("full");
    expect(await seen()).toEqual([true, 0]);
    for (const [name, answer] of [
      ["change", await change(theirs, { color: "red", expected_revision: 0 })], ["remove", await call("DELETE", `/annotations/${theirs}`)], ["share", await policy(theirs, "space_shared", world.project)],
      ["disclose", await disclose(theirs)], ["comment", await call("POST", `/annotations/${theirs}/comments`, { body: "?" })],
      ["policy", await call("GET", `/api/v1/content-access/reader_annotation/${theirs}`)], ["access log", await call("GET", `/api/v1/content-access/reader_annotation/${theirs}/access-logs`)],
    ] as const) expect(answer.status, name).toBe(404);
  });
});

describe("sharing", () => {
  it("knows two states only, in the Project of the file", async () => {
    const { file, id } = await sharedAnnotation();
    expect((await takeBack(id)).status).toBe(200);
    const refused = async (name: string, visibility: string, project: string | null, more: object = {}, which = id) =>
      expect(await policy(which, visibility, project, more), name).toMatchObject({ status: 422, error: { metadata: { code: "annotation_sharing_not_allowed" } } });
    await refused("chosen people", "selected_users", world.project, { grants: [{ user_id: colleague, access_level: "full" }] });
    await refused("a summary", "space_shared", world.project, { access_level: "summary" });
    await refused("a grant beside it", "private", world.project, { grants: [{ user_id: colleague, access_level: "full" }] });
    await refused("no Project", "space_shared", null);
    await refused("another Project", "space_shared", randomUUID());
    await show(file, "private");
    await refused("a private document", "space_shared", world.project);
    await rows("UPDATE source_items SET visibility = 'space_shared', access_level = 'summary' WHERE id = $1", [file.use.id]);
    await refused("a document shared as a summary", "space_shared", world.project);
    const own = await world.add(pdf("own")), mine = await mark(own.version_id);
    await refused("a personal file", "space_shared", null, {}, mine);
    expect((await list(own.version_id)).body.document.can_share).toBe(false);
    // A place that is shared, but shows only later versions.
    const document = await world.add(pdf("kept"), { target: documents() });
    const early = await mark(document.version_id), next = await again(document, "kept 2");
    await rows("INSERT INTO file_uses (id, space_id, file_id, use_kind, source_item_id, first_ordinal, created_at) VALUES ($1, $2, $3, 'source_item', $4, 2, now())",
      [randomUUID(), world.space, document.file_id, await itemWithout(file)]);
    await refused("a shared place that does not show it", "space_shared", world.project, {}, early);
    expect(next.version_id).toBeTruthy();
    expect(await count("content_access_grants")).toBe(0);
    expect(await rows("SELECT visibility FROM reader_annotations")).toEqual(Array(3).fill({ visibility: "private" }));
  });
  /** The item of this file, free for another one. */
  async function itemWithout(file: FileReceipt): Promise<string> {
    await rows("UPDATE source_items SET visibility = 'space_shared', access_level = 'full' WHERE id = $1", [file.use.id]);
    await rows("DELETE FROM file_uses WHERE file_id = $1", [file.file_id]);
    return file.use.id;
  }

  it("is taken back after a look at what it reached, also when the document is private by then", async () => {
    const { file, id, version } = await sharedAnnotation();
    expect((await policy(id, "private", world.project)).status).toBe(409);
    await show(file, "private");
    const told = await disclose(id);
    expect(told.status, JSON.stringify(told)).toBe(201);
    expect((await call("GET", `/api/v1/content-access/reader_annotation/${id}/demotion-disclosures/${told.data.confirmation_id}`)).status).toBe(200);
    world.as(colleague);
    expect((await call("GET", `/api/v1/content-access/reader_annotation/${id}/demotion-disclosures/${told.data.confirmation_id}`)).status).toBe(404);
    world.as(world.owner);
    expect((await policy(id, "private", world.project, { demotion_confirmation_id: told.data.confirmation_id })).status).toBe(200);
    await show(file, "space_shared");
    expect((await detail(version, id)).body.shared).toBe(false);
    world.as(colleague);
    expect((await detail(version, id)).status).toBe(404);
  });

  it("asks the guard of the type at every entrance, and lets nobody through without one", async () => {
    const { file, id } = await sharedAnnotation(), service = new ContentAccessService(database.pool);
    const who = (userId: string) => ({ spaceId: world.space, userId });
    const decide = (userId: string) => contentDecisionFromDb(database.pool, who(userId), "reader_annotation", id);
    expect([await decide(world.owner), await decide(colleague), await decide(world.member)]).toEqual(["full", "full", "deny"]);
    expect([await service.manages(who(world.owner), "reader_annotation", id), await service.manages(who(colleague), "reader_annotation", id)]).toEqual([true, false]);
    const owns = (userId: string) => contentOwnerFromDb(database.pool, who(userId), "reader_annotation", id);
    expect([await owns(world.owner), await owns(colleague)]).toEqual([true, false]);
    // It cannot be published by a review, which only its author hears.
    expect((await publish(id)).status).toBe(422);
    for (const stranger of [colleague, world.member]) {
      world.as(stranger);
      expect((await publish(id)).status).toBe(404);
    }
    world.as(world.owner);
    const task = randomUUID(), actor = randomUUID();
    await rows("INSERT INTO actors (id, space_id, actor_type, user_id, status, metadata_json, created_at, updated_at) VALUES ($1, $2, 'user', $3, 'active', '{}', now(), now())", [actor, world.space, world.owner]);
    await rows("INSERT INTO tasks (id, space_id, project_id, title, status, created_by_user_id, owner_user_id, created_at, updated_at) VALUES ($1, $2, $3, 'Read it', 'ready', $4, $4, now(), now())",
      [task, world.space, world.project, world.owner]);
    const link = (userId: string) => linkTaskEntities(database.pool, { spaceId: world.space, actorId: actor, instructedByUserId: userId }, task,
      [{ entity_type: "reader_annotation", entity_id: id, role: "references" }]).then(() => 200, (error) => error.statusCode ?? error);
    expect(await link(world.owner)).toBe(200);
    // An admin of the Space is a reader like any other.
    const admin = randomUUID();
    await seedSpaceMember(database.pool, { space: world.space, user: admin, role: "admin" });
    await rows("DELETE FROM task_entity_links");
    expect([await link(admin), await decide(admin)]).toEqual([404, "deny"]);
    await joinProject(world, admin);
    expect([await link(admin), await decide(admin)]).toEqual([200, "full"]);
    await rows("UPDATE source_items SET visibility = 'private', owner_user_id = $2 WHERE id = $1", [file.use.id, colleague]);
    await rows("DELETE FROM task_entity_links");
    expect([await decide(world.owner), await link(world.owner), await service.manages(who(world.owner), "reader_annotation", id)]).toEqual(["deny", 404, false]);
    expect([await owns(world.owner), await link(admin)]).toEqual([false, 404]);
    await expect(service.getPolicy(who(world.owner), "reader_annotation", id)).rejects.toMatchObject({ statusCode: 404 });
    // What is wrong with a change is told to nobody who may not see the annotation.
    const wrong = { visibility: "space_shared", access_level: "nothing", project_id: world.project, grants: [] } as never;
    await expect(service.updatePolicy(who(world.owner), "reader_annotation", id, wrong)).rejects.toMatchObject({ statusCode: 404 });
    await show(file, "space_shared");
    expect(await decide(world.owner)).toBe("full");
    __resetContentPolicyGuardsForTests();
    expect([await decide(world.owner), await link(world.owner), await service.manages(who(world.owner), "reader_annotation", id)]).toEqual(["deny", 404, false]);
  });
});

describe("beside other writers", () => {
  it("holds one version in a transaction, and none that it did not find", async () => {
    const one = await world.add(pdf("held")), other = await world.add(pdf("beside"), { name: "beside.pdf" }), who = { spaceId: world.space, userId: world.owner };
    await withTransaction(database.pool, async (tx) => {
      expect((await holdFileVersion(tx, who, one.version_id)).version_id).toBe(one.version_id);
      expect((await holdFileVersion(tx, who, one.version_id)).version_id).toBe(one.version_id);
      await expect(holdFileVersion(tx, who, other.version_id)).rejects.toThrow("one version of a file only");
      // A file is the last that this locks: a Project after it is a defect.
      expect(() => enterLockRank(tx, "access")).toThrow("File lock order");
    });
    await withTransaction(database.pool, async (tx) => {
      await expect(holdFileVersion(tx, who, randomUUID())).rejects.toMatchObject({ statusCode: 404 });
      // That took the locks and holds no version, so the transaction is over.
      await expect(holdFileVersion(tx, who, one.version_id)).rejects.toThrow("File lock order");
    });
  });

  it("takes back a share once for one confirmation, and not when a Run named it since", async () => {
    const { id, version } = await sharedAnnotation(), told = await disclose(id);
    const both = await Promise.all([0, 1].map(() => policy(id, "private", world.project, { demotion_confirmation_id: told.data.confirmation_id })));
    // The second waits for the row, finds it private already and has nothing left to narrow or to confirm.
    expect(both.map((each) => each.status)).toEqual([200, 200]);
    expect(await rows("SELECT consumed_at IS NOT NULL AS used FROM content_demotion_disclosures WHERE resource_id = $1", [id])).toEqual([{ used: true }]);
    expect((await detail(version, id)).body.shared).toBe(false);
    expect((await policy(id, "space_shared", world.project)).status).toBe(200);
    expect(await policy(id, "private", world.project, { demotion_confirmation_id: told.data.confirmation_id })).toMatchObject({ status: 409, error: { message: "Demotion disclosure already consumed" } });
    // A Run that names it since then is a changed exposure. The next look tells of it, and then it can be taken back.
    const next = await disclose(id), run = randomUUID(), control = randomUUID(), delivery = randomUUID();
    expect(next.status).toBe(201);
    await seedRun(database.pool, { id: run, space: world.space, owner: world.owner, agent: randomUUID(), version: randomUUID() });
    await rows("INSERT INTO execution_control_snapshots (id, space_id, run_id, snapshot_json, created_at) VALUES ($1, $2, $3, '{}', now())", [control, world.space, run]);
    await rows(`INSERT INTO invocation_deliveries (id, space_id, invocation_id, attempt, execution_control_snapshot_id, runtime_key, renderer_version, delivery_metadata_json, created_at)
                VALUES ($1, $2, $3, 1, $4, 'opencode', 'test.v1', '{}', now())`, [delivery, world.space, run, control]);
    await rows(`INSERT INTO invocation_snapshots (id, space_id, invocation_id, delivery_id, attempt, safe_snapshot_json, status, created_at, updated_at)
                VALUES ($1, $2, $3, $4, 1, $5::jsonb, 'accepted', now(), now())`,
      [randomUUID(), world.space, run, delivery, JSON.stringify({ source_refs: [{ type: "reader_annotation", id }] })]);
    expect(await policy(id, "private", world.project, { demotion_confirmation_id: next.data.confirmation_id }))
      .toMatchObject({ status: 409, error: { metadata: { code: "demotion_exposure_changed" } } });
    expect((await detail(version, id)).body.shared).toBe(true);
    expect((await takeBack(id)).status).toBe(200);
    expect((await detail(version, id)).body.shared).toBe(false);
  });

  it("lets two people comment while neither waits, and a removal of the file wait for both", async () => {
    const { file, id, version } = await sharedAnnotation();
    const racing = await withTransaction(database.pool, async (tx) => {
      await tx.query("SELECT id FROM files WHERE id = $1 FOR SHARE", [file.file_id]);
      expect((await create(version, areaAnchor())).status).toBe(201);
      const removal = startRacing(world.act("file.use.remove", { use: file.use }));
      await waitForLockWaiter(database.pool, { settled: removal.settled });
      expect(removal.settled()).toBe(false);
      return removal;
    });
    expect(await racing.outcome).toMatchObject({ status: 200 });
    expect((await detail(version, id)).status).toBe(404);
  });

  it("ends in an answer when sharing, writing, commenting and removing meet", async () => {
    for (let round = 0; round < 3; round++) {
      const { file, id, version } = await sharedAnnotation();
      const revision = (await detail(version, id)).body.revision;
      const answers = await Promise.all([
        policy(id, "space_shared", world.project), change(id, { color: "red", expected_revision: revision }), change(id, { color: "blue", expected_revision: revision }),
        call("POST", `/annotations/${id}/comments`, { body: "Now" }), disclose(id), world.act("file.use.remove", { use: file.use }),
      ]);
      expect(answers.map((answer) => answer.status).filter((status) => ![200, 201, 404, 409].includes(status))).toEqual([]);
      const removed = answers.at(-1)!;
      if (removed.status !== 200) expect((await world.act("file.use.remove", { use: file.use })).status).toBe(200);
      expect((await detail(version, id)).status).toBe(404);
      expect((await rows("SELECT revision FROM reader_annotations WHERE id = $1", [id]))[0].revision).toBeLessThanOrEqual(revision + 1);
    }
  });
});

describe("the recycle bin", () => {
  it("hides annotations with their file, returns them unchanged, and destroys them with it", async () => {
    // A new note goes to the Personal Space.
    await makeOwnerAdmin(world);
    const { file, id, version } = await sharedAnnotation();
    await call("PUT", `/file-versions/${version}/position`, { current: { page_index: 1, x: 0, y: 5, progress: 0.4 }, client_at: new Date().toISOString() });
    const noted = await call("POST", `/documents/file_version/${version}/note`, { title: "Kept" });
    expect(noted.status, JSON.stringify(noted)).toBe(200);
    const note = noted.body.data;
    // What was removed, and a grant that no rule gives any more, go too.
    const removed = await mark(version, areaAnchor(), { comment: { body: "Removed" } });
    await call("DELETE", `/annotations/${removed}`);
    const elsewhere = await world.add(pdf("elsewhere")), other = await mark(elsewhere.version_id, textAnchor(), { comment: { body: "Stays" } });
    const before = (await list(version)).body, stored = await rows("SELECT * FROM reader_annotations ORDER BY id");
    expect((await world.act("file.use.remove", { use: file.use })).status).toBe(200);
    for (const path of ["annotations", `annotations/${id}`, "position"]) expect((await call("GET", `/file-versions/${version}/${path}`)).status, path).toBe(404);
    expect((await call("GET", `/annotations/${id}/threads`)).status).toBe(404);
    expect((await world.act("file.restore", { file_id: file.file_id })).status).toBe(200);
    expect((await list(version)).body).toEqual(before);
    expect(await rows("SELECT * FROM reader_annotations ORDER BY id")).toEqual(stored);
    await world.act("file.use.remove", { use: file.use });
    // An error of the purge leaves everything.
    await expect(withTransaction(database.pool, async (tx) => { await purgeFiles(tx, [file.file_id]); throw new Error("stop"); })).rejects.toThrow("stop");
    expect(await count("reader_annotations")).toBe(3);
    for (const each of [id, removed, other]) await rows(
      `INSERT INTO content_access_grants (id, space_id, resource_type, resource_id, grantee_user_id, granted_by_user_id, access_level, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'reader_annotation', $2, $3, $4, 'full', now(), now())`, [world.space, each, colleague, world.owner]);
    await withTransaction(database.pool, (tx) => purgeFiles(tx, [file.file_id]));
    expect(await rows("SELECT resource_id FROM content_access_grants WHERE resource_type = 'reader_annotation'")).toEqual([{ resource_id: other }]);
    expect(await rows("SELECT id FROM reader_annotations")).toEqual([{ id: other }]);
    expect([await count("reader_comment_threads"), await count("reader_comments"), await count("reader_positions")]).toEqual([1, 1, 0]);
    expect(await rows("SELECT document_type, note_id FROM reader_document_notes")).toEqual([{ document_type: "source_item", note_id: note.id }]);
    expect(await rows("SELECT id FROM space_objects WHERE id = $1", [note.id])).toHaveLength(1);
  });
});
