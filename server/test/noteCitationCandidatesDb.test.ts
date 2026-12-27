import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { NOTE_CITATION_TOKENS_SQL, NOTE_HAS_REFERENCES_SQL } from "../src/db/schema/noteCitationTokens.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { backlinksByFullScan } from "./support/noteBacklinksFullScan.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
const origin = "https://rainver.example";
const space = randomUUID(), owner = randomUUID(), reader = randomUUID(), project = randomUUID(), folder = randomUUID();
const own = { spaceId: space, userId: owner }, read = { spaceId: space, userId: reader };
const note = randomUUID(), wiki = randomUUID(), thread = randomUUID(), task = randomUUID(), item = randomUUID(), artifact = randomUUID();
/** Ids the index cannot hold as one word. */
const dotted = "report.v2~final";
const file = "notes/first draft & más.md";

interface Seed { title: string; hrefs: string[]; status?: string; visibility?: string; access?: string; restricted?: boolean; at?: number; nested?: boolean }

async function seedNotes(notes: (Seed & { id?: string })[]) {
  const link = (href: string, i: number, nested = false) => {
    const paragraph = { type: "paragraph", attrs: { blockId: `b${i}` }, content: [{ type: "text", text: `Cited ${i}`, marks: [{ type: "bold" }, { type: "link", attrs: { href } }] }] };
    return nested ? { type: "bulletList", attrs: { blockId: `list${i}` }, content: [{ type: "listItem", content: [paragraph] }] } : paragraph;
  };
  const rows = notes.map(seed => ({ access: "full", visibility: "space_shared", status: "active", at: 0, restricted: false, id: randomUUID(), ...seed,
    body: { type: "doc", content: seed.hrefs.map((href, i) => link(href, i, seed.nested)) } }));
  const seeded = JSON.stringify(rows);
  const from = `FROM jsonb_to_recordset($2::jsonb) AS s(id text, title text, visibility text, access text, status text, at int, restricted boolean, body jsonb)`;
  await db.pool.query(
    `INSERT INTO space_objects (id,space_id,object_type,title,visibility,access_level,owner_user_id,created_at,updated_at)
     SELECT s.id,$1,'note',s.title,s.visibility,s.access,$3,now(),'2026-12-01T00:00:00Z'::timestamptz + s.at * interval '1 minute' ${from}`, [space, seeded, owner]);
  await db.pool.query(
    `INSERT INTO notes (object_id,space_id,status,version,content_format,content_schema_version,content_json)
     SELECT s.id,$1,s.status,1,'prosemirror_json',1,s.body ${from}`, [space, seeded]);
  await db.pool.query(
    `INSERT INTO provenance_links (id,space_id,target_type,target_id,source_type,source_id,evidence_json,created_at)
     SELECT gen_random_uuid()::text,$1,'note',s.id,'source_item',gen_random_uuid()::text,
            jsonb_build_object('source_connection_ids', jsonb_build_array(gen_random_uuid()::text)),now() ${from} WHERE s.restricted`, [space, seeded]);
}

/** What a reader of the backlinks is told, beside what the old reading says of the same target and pattern, and the candidates it was read from. */
async function compared(target: string, backlinks: (repo: PgKnowledgeRepository) => Promise<{ title: string }[]>) {
  const query = pg.Client.prototype.query;
  let pattern: unknown, candidates: unknown;
  let found: { title: string }[];
  {
    using _trace = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      if (typeof args[0] === "string" && args[0].includes("jsonb_path_query(block.value")) {
        const [, , , ...rest] = args[1] as unknown[];
        pattern = rest.at(-2);
        candidates = rest.length > 2 ? rest[0] : null;
      }
      return Reflect.apply(query, this, args);
    } as typeof query);
    found = await backlinks(new PgKnowledgeRepository(db.pool));
  }
  expect(found).toEqual(await backlinksByFullScan(db.pool, read, target, String(pattern)));
  return { titles: found.map(row => row.title), candidates: candidates as string[] | null };
}

const encoded = (id: string) => `%${id.charCodeAt(0).toString(16)}${id.slice(1)}`;

let conversation = "", targets: Record<string, { id: string; path: string; read: (repo: PgKnowledgeRepository) => Promise<{ title: string }[]> }>;

beforeAll(async () => {
  if (!db.available) return;
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: reader, role: "member" });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, reader]);
  const room = (await db.pool.query("SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline", [space, project])).rows[0]!.id as string;
  conversation = (await new PgSessionRepository(db.pool).createRoomConversation({ space_id: space, project_id: project, room_id: room })).id;
  await db.pool.query(
    `INSERT INTO space_objects (id,space_id,object_type,title,visibility,access_level,owner_user_id,primary_project_id,created_at,updated_at)
     VALUES ($1,$3,'knowledge_item','Wiki','space_shared','full',$4,NULL,now(),now()),
            ($2,$3,'inquiry_thread','Thread','space_shared','full',$4,$5,now(),now())`, [wiki, thread, space, owner, project]);
  await db.pool.query(`INSERT INTO inquiry_threads (object_id,space_id,project_id,kind,statement,lifecycle_status)
     VALUES ($1,$2,$3,'question','Thread','active')`, [thread, space, project]);
  await db.pool.query(
    `INSERT INTO tasks (id,space_id,project_id,title,status,visibility,access_level,created_by_user_id,owner_user_id,created_at,updated_at)
     VALUES ($1,$2,$3,'Task','ready','space_shared','full',$4,$4,now(),now())`, [task, space, project, owner]);
  await db.pool.query(
    `INSERT INTO artifacts (id,space_id,owner_user_id,artifact_type,title,export_formats_json,visibility,access_level,created_at,updated_at)
     SELECT id,$2,$3,'markdown','Artifact','[]','space_shared','full',now(),now() FROM unnest($1::varchar[]) AS seed(id)`, [[artifact, dotted], space, owner]);
  await db.pool.query(
    `INSERT INTO source_items (id,space_id,owner_user_id,visibility,access_level,item_type,title,first_seen_at,last_seen_at,content_state,retention_policy,created_at,updated_at)
     VALUES ($1,$2,$3,'space_shared','full','external_url','Item',now(),now(),'metadata_only','full_text',now(),now())`, [item, space, owner]);
  const inFile = (first: string, second: string) => `projects/${project}/files?tab=tree&${first}&line=3&${second}`;
  const inFolder = new URLSearchParams({ folder }).toString(), atPath = new URLSearchParams({ path: file }).toString();
  targets = {
    note: { id: note, path: `knowledge/notes/${note}`, read: repo => repo.noteBlockBacklinks(read, note, origin) },
    wiki: { id: wiki, path: `knowledge/wiki/${wiki}`, read: repo => repo.objectBlockBacklinks(read, wiki, origin) },
    inquiry: { id: thread, path: `projects/${project}/inquiry?thread=${thread}`, read: repo => repo.objectBlockBacklinks(read, thread, origin) },
    task: { id: task, path: `projects/${project}/tasks/${task}`, read: repo => repo.taskBlockBacklinks(read, task, origin) },
    artifact: { id: artifact, path: `artifacts/${artifact}`, read: repo => repo.artifactBlockBacklinks(read, artifact, origin) },
    "artifact with an id the index cannot hold": { id: dotted, path: `artifacts/${dotted}`, read: repo => repo.artifactBlockBacklinks(read, dotted, origin) },
    conversation: { id: conversation, path: `projects/${project}/rooms?room=${room}&conversation=${conversation}`, read: repo => repo.conversationBlockBacklinks(read, conversation, origin) },
    "source item": { id: item, path: `library/items/${item}`, read: repo => repo.sourceItemBlockBacklinks(read, item, origin) },
    file: { id: folder, path: inFile(inFolder, atPath), read: repo => repo.projectFileBlockBacklinks(read, project, folder, file, origin) },
    "file, folder last": { id: folder, path: inFile(atPath, inFolder), read: repo => repo.projectFileBlockBacklinks(read, project, folder, file, origin) },
  };
  const local = `/spaces/${space}/`;
  await seedNotes([
    { id: note, title: "Itself", hrefs: [local + targets.note!.path] },
    ...Object.entries(targets).flatMap(([kind, { id, path }], group): Seed[] => {
      const href = local + path, at = group * 20;
      // The item's own page takes no more than its Project after it.
      const more = kind === "source item" ? `?projectId=${project}` : path.includes("?") ? "&x=1#tail" : "?x=1#tail";
      return [
        { title: `${kind}: plain`, hrefs: ["https://other.example/", href], at },
        { title: `${kind}: absolute`, hrefs: [origin + href], at },
        { title: `${kind}: more, nested and twice`, hrefs: [href + more, href], nested: true, at: at + 1 },
        { title: `${kind}: beside a long word`, hrefs: [`https://other.example/${randomBytes(3000).toString("base64url")}`, href], at: at + 2 },
        { title: `${kind}: also encoded elsewhere`, hrefs: ["/a%20b", href], at: at + 2 },
        { title: `${kind}: encoded id`, hrefs: [href.replace(id, encoded(id))], at: at + 3 },
        { title: `${kind}: old form`, hrefs: [`/${path}`], at: at + 3 },
        { title: `${kind}: elsewhere`, hrefs: [`https://other.example${href}`, href.replace(space, randomUUID()), href.replace(id, `${id}0`), href.replace(id, `0${id}`)], at: at + 3 },
        { title: `${kind}: private`, hrefs: [href], visibility: "private", at: at + 4 },
        { title: `${kind}: summary only`, hrefs: [href], access: "summary", at: at + 4 },
        { title: `${kind}: source restricted`, hrefs: [href], restricted: true, at: at + 4 },
        { title: `${kind}: archived`, hrefs: [href], status: "archived", at: at + 4 },
        { title: `${kind}: deleted`, hrefs: [href], status: "deleted", at: at + 4 },
      ];
    }),
    // What a Space also holds: Notes that cite nothing here.
    ...Array.from({ length: 1500 }, (_, i) => ({ title: `Other ${i}`, hrefs: [`${local}knowledge/notes/${randomUUID()}`, `https://example.org/${i}`] })),
  ]);
  await db.pool.query("ANALYZE notes");
});

describe("backlinks read from the citation index", () => {
  it.each(["note", "wiki", "inquiry", "task", "artifact", "artifact with an id the index cannot hold", "conversation", "source item", "file", "file, folder last"])(
    "names the same blocks in the same order as opening every Note: %s", async (kind) => {
      const { id, read } = targets[kind]!;
      const { titles, candidates } = await compared(id, read);
      // Both orders of a file's address are one target.
      const said = titles.filter(title => title.startsWith(`${kind}: `));
      expect(new Set(said)).toEqual(new Set(["plain", "absolute", "more, nested and twice", "beside a long word", "also encoded elsewhere"].map(title => `${kind}: ${title}`)));
      expect(said).toHaveLength(6);
      expect(titles.some(title => /private|summary|restricted|archived|deleted|elsewhere$|old form/.test(title.replace("encoded elsewhere", "")))).toBe(false);
      if (kind.includes("cannot hold")) expect(candidates).toBeNull();
      else expect(candidates!.length).toBeLessThan(80);
    });

  it("keeps the first hundred, equal times included", async () => {
    const popular = randomUUID();
    await seedNotes([{ id: popular, title: "Popular", hrefs: [] },
      ...Array.from({ length: 130 }, (_, i) => ({ title: `Fan ${i}`, hrefs: [`/spaces/${space}/knowledge/notes/${popular}`], at: 500 + i % 3, restricted: i % 10 === 0 }))]);
    const { titles } = await compared(popular, repo => repo.noteBlockBacklinks(read, popular, origin));
    expect(titles).toHaveLength(100);
  });

  /** Runs `work`; returns the plan of each statement it sent that holds `part`. `other` is told of the rest. */
  async function plansOf(part: string, work: () => Promise<unknown>, other: (sql: string, params?: unknown[]) => void = () => {}): Promise<string[]> {
    const query = pg.Client.prototype.query;
    const plans: string[] = [];
    using _trace = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      if (typeof args[0] !== "string" || !args[0].includes(part)) {
        if (typeof args[0] === "string") other(args[0], args[1] as unknown[] | undefined);
        return Reflect.apply(query, this, args);
      }
      return (Reflect.apply(query, this, [`EXPLAIN ${args[0]}`, args[1]]) as unknown as Promise<pg.QueryResult>).then(({ rows }) => {
        plans.push(rows.map(row => row["QUERY PLAN"]).join("\n"));
        return Reflect.apply(query, this, args);
      });
    } as typeof query);
    await work();
    return plans;
  }

  it("finds its candidates by the index the schema declares", async () => {
    const repo = new PgKnowledgeRepository(db.pool);
    const plans = await plansOf(NOTE_CITATION_TOKENS_SQL, async () => {
      await repo.noteBlockBacklinks(own, note, origin);
      await repo.personalGraph(owner, { root: note, depth: 1, citations: "only" });
    });
    expect(plans).toHaveLength(2);
    for (const each of plans) expect(each).toContain("ix_notes_citation_candidates");
  });

  it("opens for the relation graph only the bodies that hold a reference, by their own index", async () => {
    const home = randomUUID(), person = randomUUID(), repo = new PgKnowledgeRepository(db.pool), identity = { spaceId: home, userId: person };
    await seedSpaceOwnerProject(db.pool, { space: home, owner: person, project: randomUUID() });
    const text = (value: string, marks?: unknown[]) => ({ type: "paragraph", attrs: { blockId: randomUUID() }, content: [{ type: "text", text: value, ...marks && { marks } }] });
    const save = async (title: string, content: unknown[]) => String((await repo.createNote(identity, { title, content_json: { type: "doc", content } })).id);
    const target = await save("Target", [text("Cited")]);
    const block = ((await repo.getNote(identity, target))!.content_json as { content: { attrs: { blockId: string } }[] }).content[0]!.attrs.blockId;
    const link = text("a link", [{ type: "bold" }, { type: "link", attrs: { href: `/spaces/${home}/knowledge/notes/${target}` } }]);
    const pointer = { type: "notePointer", attrs: { spaceId: home, noteId: target, sourceBlockId: null, version: null } };
    const citing = {
      link: await save("By a link", [link]), nested: await save("In a list", [{ type: "bulletList", content: [{ type: "listItem", content: [link] }] }]),
      pointer: await save("By a pointer", [{ type: "paragraph", content: [pointer] }]),
      block: await save("By a block", [{ type: "noteBlockReference", attrs: { blockId: randomUUID(), noteId: target, sourceBlockId: block, version: 1 } }]),
    };
    // Prose that only talks of links, in as many Notes as make a scan of them all the dearer way.
    await db.pool.query(
      `WITH prose AS (SELECT gen_random_uuid()::text AS id, i FROM generate_series(1, 600) i), objects AS (
         INSERT INTO space_objects (id,space_id,object_type,title,visibility,owner_user_id,created_at,updated_at) SELECT id,$1,'note','Prose '||i,'space_shared',$2,now(),now() FROM prose
       ) INSERT INTO notes (object_id,space_id,status,version,content_format,content_schema_version,content_json) SELECT id,$1,'active',1,'prosemirror_json',1,$3::jsonb||jsonb_build_object('attrs',jsonb_build_object('nr',i)) FROM prose`,
      [home, person, { type: "doc", content: Array.from({ length: 20 }, () => text("type link notePointer noteBlockReference marks")) }],
    );
    await db.pool.query("ANALYZE notes, space_objects");
    const edges = async () => ((await repo.personalGraph(person, { root: target, depth: 1 })) as { graph: { edges: { source: string; target: string }[] } }).graph.edges.map(edge => [edge.source, edge.target]).sort();
    let whole: string[][] = [];
    const opened: string[][] = [];
    const plans = await plansOf(NOTE_HAS_REFERENCES_SQL, async () => { whole = await edges(); },
      (sql, params) => { if (sql.includes("content_json->'content'")) opened.push([...params![0] as string[]].sort()); });
    expect(whole).toEqual(Object.values(citing).map(id => [id, target]).sort());
    // One question for all of them, answered by the index, and the bodies of those four alone.
    expect(plans).toHaveLength(1);
    expect(plans[0]).toContain("ix_notes_with_references");
    expect(plans[0]).not.toContain("Seq Scan");
    expect(opened).toEqual([Object.values(citing).sort()]);
    // A reference written away, or in, moves the Note out of the index or into it.
    const [prose] = (await db.pool.query<{ object_id: string }>("SELECT object_id FROM notes WHERE space_id=$1 AND object_id<>ALL($2) LIMIT 1", [home, [target, ...Object.values(citing)]])).rows;
    await repo.updateNote(identity, citing.link, { content_json: { type: "doc", content: [text("nothing cited")] } });
    await repo.updateNote(identity, prose!.object_id, { content_json: { type: "doc", content: [link] } });
    expect(await edges()).toEqual([prose!.object_id, citing.nested, citing.pointer, citing.block].map(id => [id, target]).sort());
  });
});
