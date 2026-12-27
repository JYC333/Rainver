import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FileTarget, SearchableText } from "@rainver/protocol";
import { __resetContentPolicyGuardsForTests } from "../src/modules/access/contentPolicyGuards.js";
import { __setContentCreationContextResolverForTests } from "../src/modules/access/creationContext.js";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { __resetVersionDependentsForTests } from "../src/modules/files/purge.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { knowledgeModule } from "../src/modules/knowledge/index.js";
import { readerModule } from "../src/modules/reader/routeModule.js";
import { SourceExtractionWorker } from "../src/modules/sources/extractionWorker.js";
import { sourcesModule } from "../src/modules/sources/routeModule.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { createFileWorld, makeOwnerAdmin, pdf, type FileWorld } from "./support/fileWorld.js";
import { linesPdf } from "./support/pagePdf.js";
import { annotating, joinProject, pageAnchor, textAnchor } from "./support/pdfAnnotations.js";
import { fixtureServerGuard } from "./support/outboundGuard.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** Words found in annotations and Notes, and the PDFs whose text the Library's search can know. */
const database = useTestDatabase(import.meta.filename, { max: 10 });
let world: FileWorld;
const { call, mark, policy } = annotating(() => world);
const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const shared = (): FileTarget => ({ kind: "reading", project_id: world.project, visibility: "space_shared" });
const search = async (q: string, more = "") => (await call("GET", `/search?q=${encodeURIComponent(q)}${more}`)).body;
const found = async (q: string) => (await search(q)).annotations.map((each: { id: string }) => each.id);
const texts = async (query = ""): Promise<SearchableText[]> => (await call("GET", `/searchable-texts${query}`)).body.items;
const take = (item: string) => call("POST", `/api/v1/sources/items/${item}/actions`, { action: "extract_text" });
async function work(item: string): Promise<void> {
  const [job] = await rows("SELECT id FROM extraction_jobs WHERE source_item_id = $1 AND status = 'pending'", [item]);
  await new SourceExtractionWorker(database.pool, world.config, fixtureServerGuard).runPendingJob(job.id, world.space).catch(() => undefined);
}

beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterAll(() => { fileUseSites.__resetForTests(); __resetContentPolicyGuardsForTests(); __resetVersionDependentsForTests(); });
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database, { modules: [readerModule, knowledgeModule, sourcesModule] });
  await makeOwnerAdmin(world);
  __setContentCreationContextResolverForTests(async () => ({ spaceId: world.space, projectId: null, visibility: "private" }));
});
afterEach(async () => {
  __setContentCreationContextResolverForTests(null);
  if (database.available) await world.close();
});

describe("words in annotations", () => {
  it("are found in the quote, the label and a comment, and open at the annotation", async () => {
    const file = await world.add(pdf("one"), { target: shared() });
    const quoted = await mark(file.version_id, textAnchor("the 100% Attention mechanism")), said = await mark(file.version_id, textAnchor("other", { start: 90 }), { comment: { body: "Compare this ATTENTION span" } });
    const page = await mark(file.version_id, pageAnchor(3), { label: "attention, start here" });
    const { annotations, next_cursor } = await search("attention");
    expect([annotations.map((each: any) => each.id), next_cursor]).toEqual([[page, said, quoted], null]);
    expect(annotations[1]).toMatchObject({ matched_comment: "Compare this ATTENTION span", quote: "other", document_title: expect.any(String) });
    expect(annotations[2].matched_comment).toBeNull();
    for (const each of annotations) expect(each.open_path).toContain(`annotation=${each.id}`);
    // The words are words, not a pattern.
    expect(await found("100%")).toEqual([quoted]);
    expect(await found("a%n")).toEqual([]);
    await rows("UPDATE reader_comments SET status = 'archived'");
    expect(await found("attention")).toEqual([page, quoted]);
    await rows("UPDATE reader_annotations SET status = 'archived' WHERE id = $1", [page]);
    expect(await found("attention")).toEqual([quoted]);
    for (const query of ["", "?q=a", `?q=${"x".repeat(201)}`, "?q=words&cursor=nonsense", "?q=words&q=more", "?q=words&project_id="]) {
      expect((await call("GET", `/search${query}`)).status, query).toBe(422);
    }
  });

  it("are found only by who may read the annotation and its document now, and in no other Space", async () => {
    const file = await world.add(pdf("team"), { target: shared() });
    const mine = await mark(file.version_id, textAnchor("secret words")), ours = await mark(file.version_id, textAnchor("shared words", { start: 60 }));
    expect((await policy(ours, "space_shared", world.project)).status).toBe(200);
    expect(await found("words")).toEqual([ours, mine]);
    world.as(world.member);
    expect(await search("words")).toEqual({ annotations: [], notes: [], more_notes: false, next_cursor: null });
    await joinProject(world, world.member);
    expect(await found("words")).toEqual([ours]);
    expect((await search("words", `&project_id=${world.project}`)).annotations).toHaveLength(1);
    expect((await search("words", `&project_id=${randomUUID()}`)).annotations).toEqual([]);
    await rows("UPDATE source_items SET visibility = 'private' WHERE id = $1", [file.use.id]);
    expect(await found("words")).toEqual([]);
    // Another Space of the same person knows nothing of it.
    const elsewhere = randomUUID();
    await rows("INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at) VALUES ($1, 'Other', 'team', $2, now(), now())", [elsewhere, world.owner]);
    await rows("INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, 'owner', 'active', now(), now())", [randomUUID(), elsewhere, world.owner]);
    world.as(world.owner, elsewhere);
    expect(await search("words")).toEqual({ annotations: [], notes: [], more_notes: false, next_cursor: null });
    expect(await texts(`?ids=${file.use.id}`)).toEqual([]);
  });

  it("come page by page, each once", async () => {
    const { version_id: version } = await world.add(pdf("many"), { target: shared() }), ids: string[] = [];
    for (let at = 0; at < 23; at += 1) ids.push(await mark(version, textAnchor(`words ${at}`, { start: at * 20 })));
    const first = await search("words"), second = await search("words", `&cursor=${first.next_cursor}`);
    expect([...first.annotations, ...second.annotations].map((each: any) => each.id)).toEqual(ids.reverse());
    expect([first.annotations.length, second.next_cursor]).toEqual([20, null]);
    // The place may be one that was left out, so it tells nothing, and holds for these words and this person alone.
    expect(Buffer.from(first.next_cursor, "base64url").toString("latin1")).not.toContain(String(new Date().getFullYear()));
    for (const id of ids) expect(Buffer.from(first.next_cursor, "base64url").toString("latin1")).not.toContain(id);
    expect((await call("GET", `/search?q=other&cursor=${first.next_cursor}`)).status).toBe(422);
    world.as(world.member);
    expect((await call("GET", `/search?q=words&cursor=${first.next_cursor}`)).status).toBe(422);
  });

  it("stand beside the Notes that hold them; a quote that a Note refers to is found as the annotation alone", async () => {
    const { version_id: version } = await world.add(pdf("noted"), { target: shared() });
    const quoted = await mark(version, textAnchor("zebrafish quotation"));
    const note = (await call("POST", `/annotations/${quoted}/note`, {})).body.data;
    expect(await search("zebrafish")).toMatchObject({ annotations: [{ id: quoted }], notes: [] });
    await rows("UPDATE notes SET plain_text = 'I saw a zebrafish.' WHERE object_id = $1", [note.id]);
    expect((await search("zebrafish")).notes).toMatchObject([{ id: note.id, open_path: `/knowledge/notes/${note.id}` }]);
    world.as(world.member);
    await joinProject(world, world.member);
    expect((await search("zebrafish")).notes).toEqual([]);
  });
});

describe("the text of a PDF", () => {
  it("is taken when asked for, tells how far it is, and says plainly that a scan has none", async () => {
    const paper = await world.add(linesPdf([["Words of the paper"]]), { name: "paper.pdf" }), scan = await world.add(linesPdf([[]]), { name: "scan.pdf" });
    const state = async (id: string) => (await texts(`?ids=${id}`))[0]?.state;
    expect((await texts()).map(({ source_item_id, state: each }) => [source_item_id, each])).toEqual([[scan.use.id, "none"], [paper.use.id, "none"]]);
    for (const id of [paper.use.id, scan.use.id]) expect((await take(id)).status).toBe(200);
    expect([await state(paper.use.id), await state(scan.use.id)]).toEqual(["queued", "queued"]);
    // Asked for twice, it is one job.
    await take(paper.use.id);
    expect(await rows("SELECT id FROM extraction_jobs WHERE source_item_id = $1", [paper.use.id])).toHaveLength(1);
    await rows("UPDATE extraction_jobs SET status = 'running' WHERE source_item_id = $1", [paper.use.id]);
    expect(await state(paper.use.id)).toBe("running");
    await rows("UPDATE extraction_jobs SET status = 'pending' WHERE source_item_id = $1", [paper.use.id]);
    await work(paper.use.id); await work(scan.use.id);
    expect([await state(paper.use.id), await state(scan.use.id)]).toEqual(["ready", "no_text"]);
    // Neither is anybody else's to know of, or to ask for.
    world.as(world.member);
    expect(await texts(`?ids=${paper.use.id},${scan.use.id}`)).toEqual([]);
    expect((await take(paper.use.id)).status).toBe(404);
    expect((await call("GET", `/searchable-texts?ids=${Array.from({ length: 51 }, () => randomUUID()).join(",")}`)).status).toBe(422);
  });

  it("is listed for one Project alone when it is named, and never tells of a Project that the person cannot read", async () => {
    const own = await world.add(linesPdf([["Mine alone"]]), { name: "own.pdf" }), ours = await world.add(linesPdf([["Of the Project"]]), { name: "ours.pdf", target: shared() });
    const ids = async (query = "") => (await texts(query)).map((each) => each.source_item_id);
    expect(await ids()).toEqual([ours.use.id, own.use.id]);
    expect(await ids(`?project_id=${world.project}`)).toEqual([ours.use.id]);
    expect(await ids(`?project_id=${world.project}&ids=${own.use.id},${ours.use.id}`)).toEqual([ours.use.id]);
    world.as(world.member);
    expect((await call("GET", `/searchable-texts?project_id=${world.project}`)).status).toBe(404);
    expect((await call("GET", "/searchable-texts?project_id=")).status).toBe(422);
  });
});
