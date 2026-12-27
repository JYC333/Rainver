import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FileTarget } from "@rainver/protocol";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { ReadingPreferences } from "../src/modules/informationDigest/readingPreferences.js";
import { ReadingService } from "../src/modules/informationDigest/readingService.js";
import { openSubscriptionWindow } from "../src/modules/sources/channels/subscriptionWindows.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { PgSourcesRepository } from "../src/modules/sources/repository.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { createFileWorld, pdf, type FileWorld } from "./support/fileWorld.js";
import { seedArxivSourceChain } from "./support/researchSeeds.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** Deleting from the reading lists what somebody added themselves: what the lists announce, and the way of a page without a file. */
const database = useTestDatabase(import.meta.filename, { max: 10 });
const ADDRESS = "https://example.org/article";
let world: FileWorld, editor: string, viewer: string;

const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const inProject = (): FileTarget => ({ kind: "reading", project_id: world.project, visibility: "space_shared" });
const remove = (id: string, key?: string) => world.act("source.item.remove", { source_item_id: id }, key);
const restore = (id: string) => world.act("source.item.restore", { source_item_id: id });
/** Saves a page by hand, as the save commands do, for this person alone or for a Project. */
const savePage = async ({ url = ADDRESS, by = world.owner, shared = false } = {}): Promise<string> => (await new PgSourcesRepository(database.pool, world.config)
  .createManualUrl({ spaceId: world.space, userId: by }, { url, title: "Article", ...(shared ? { project_id: world.project, visibility: "space_shared" } : { visibility: "private" }) })).id;
async function person(role: string): Promise<string> {
  const id = randomUUID();
  await seedSpaceMember(database.pool, { space: world.space, user: id });
  await rows("INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'active', now(), now())",
    [randomUUID(), world.space, world.project, id, role]);
  return id;
}
const NO_FILTER = { readStatus: null, contentState: null, connectionId: null, itemType: null, libraryType: null, sourceDomain: null, createdAfter: null, occurredAfter: null, q: null, limit: 30, offset: 0 };
/** What each list says about every item in it: by type, all material, the Project's materials. */
async function announced(userId: string) {
  const who = { spaceId: world.space, userId }, reading = new ReadingService(database.pool);
  const byType = (await new PgSourcesRepository(database.pool, world.config).listItems(who, NO_FILTER)).items.map((item) => [item.id, item.deletion]);
  const [all, project] = await Promise.all([undefined, world.project].map(async (id) =>
    (await reading.list(who, { view: "all" }, id, { privateLinks: true })).items.map((item) => [item.source_item_id, item.deletion])));
  return { byType: Object.fromEntries(byType), all: Object.fromEntries(all!), project: Object.fromEntries(project!) };
}

beforeAll(() => registerSourceItemFiles());
afterAll(() => fileUseSites.__resetForTests());
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database);
  editor = await person("member");
  viewer = await person("viewer");
  world.as(world.owner);
});
afterEach(async () => { if (database.available) await world.close(); });

describe("one's own reading", () => {
  it("offers to delete the PDFs and pages a person added, and nothing that came another way", async () => {
    const paper = await world.add(pdf("mine")), page = await savePage();
    // One a Source delivered, one an Agent found and one saved by hand that was put under a Source since.
    const connection = randomUUID(), channel = randomUUID();
    await seedArxivSourceChain(database.pool, { connector: randomUUID(), connection, channel, space: world.space, owner: world.owner, now: new Date().toISOString() });
    await rows(`INSERT INTO source_channel_user_subscriptions (id, space_id, source_channel_id, user_id, status, library_enabled, digest_enabled, created_at, updated_at)
                VALUES ($1, $2, $3, $4, 'subscribed', true, true, now(), now())`, [randomUUID(), world.space, channel, world.owner]);
    await openSubscriptionWindow(database.pool, { spaceId: world.space, channelId: channel, userId: world.owner, at: new Date(Date.now() - 1000).toISOString() });
    const [delivered, found, filed] = [await savePage({ url: `${ADDRESS}/1` }), await savePage({ url: `${ADDRESS}/2` }), await savePage({ url: `${ADDRESS}/3` })];
    await rows(`UPDATE source_items SET connection_id = $2, metadata_json = '{"created_by": "connection_scan"}' WHERE id = $1`, [delivered, connection]);
    await rows(`UPDATE source_items SET metadata_json = '{"discovered_externally": true}' WHERE id = $1`, [found]);
    await rows("UPDATE source_items SET connection_id = $2 WHERE id = $1", [filed, connection]);

    const lists = await announced(world.owner);
    const expected = { [paper.use.id]: { kind: "file", project_name: null }, [page]: { kind: "page", project_name: null }, [found]: null };
    expect(lists.all).toMatchObject(expected);
    expect(lists.byType).toMatchObject({ ...expected, [delivered]: null, [filed]: null });
    for (const id of [delivered, found, filed]) {
      expect((await remove(id)).status).toBe(404);
      expect((await rows("SELECT deleted_at FROM source_items WHERE id = $1", [id]))[0].deleted_at).toBeNull();
    }
  });

  it("takes a saved page away, tells the same again, and brings it back as it was", async () => {
    const page = await savePage(), key = randomUUID();
    await rows("INSERT INTO source_item_user_states (id, space_id, source_item_id, user_id, read_status, created_at, updated_at) VALUES ($1, $2, $3, $4, 'read', now(), now())",
      [randomUUID(), world.space, page, world.owner]);
    const gone = await remove(page, key);
    expect([gone.status, gone.data]).toEqual([200, { id: page, space_id: world.space }]);
    expect(await announced(world.owner)).toEqual({ byType: {}, all: {}, project: {} });
    expect(await remove(page, key)).toEqual(gone);
    expect((await remove(page)).status).toBe(200);

    expect((await restore(page)).status).toBe(200);
    expect((await restore(page)).status).toBe(200);
    const { items: [back] } = await new ReadingService(database.pool).list({ spaceId: world.space, userId: world.owner }, { view: "all" });
    expect(back).toMatchObject({ source_item_id: page, title: "Article", read_status: "read", deletion: { kind: "page", project_name: null } });
  });

  it("does not bring a page back over the same address saved again", async () => {
    const first = await savePage();
    await remove(first);
    const again = await savePage();
    expect(again).not.toBe(first);
    const refused = await restore(first);
    expect([refused.status, refused.error.metadata]).toEqual([409, { code: "file_restore_conflict", use: { kind: "source_item", id: again } }]);
    await remove(again);
    expect((await restore(first)).status).toBe(200);
  });

  it("leaves an item with a file to the recycle bin, whether it is there or already in it", async () => {
    const paper = await world.add(pdf("mine"));
    expect((await remove(paper.use.id)).status).toBe(409);
    expect((await world.act("file.use.remove", { use: paper.use })).data).toMatchObject({ trashed: true, kept: [] });
    expect((await announced(world.owner)).byType).toEqual({});
    expect((await restore(paper.use.id)).status).toBe(409);
    expect((await world.act("file.restore", { file_id: paper.file_id })).status).toBe(200);
    expect((await announced(world.owner)).byType).toEqual({ [paper.use.id]: { kind: "file", project_name: null } });
  });

  it("tells nobody else of a private page", async () => {
    const page = await savePage();
    world.as(editor);
    const [asked, unknown] = [await remove(page), await remove(randomUUID())];
    expect([asked.status, { ...asked.error, request_id: null }]).toEqual([unknown.status, { ...unknown.error, request_id: null }]);
    expect(asked.status).toBe(404);
    expect((await announced(editor)).byType).toEqual({});
  });
});

describe("in a Project", () => {
  it("lets whoever added it and a Project owner delete it, and names the Project whose people lose it", async () => {
    world.as(editor);
    const page = await savePage({ by: editor, shared: true }), paper = await world.add(pdf("shared"), { target: inProject() });
    const { name } = (await rows("SELECT name FROM projects WHERE id = $1", [world.project]))[0];
    const offered = { [page]: { kind: "page", project_name: name }, [paper.use.id]: { kind: "file", project_name: name } };
    for (const [user, may] of [[editor, true], [world.owner, true], [viewer, false]] as const) {
      const lists = await announced(user), shown = may ? offered : { [page]: null, [paper.use.id]: null };
      expect(lists.byType, user).toEqual(shown);
      expect(lists.project, user).toEqual(shown);
    }
    world.as(viewer);
    expect((await remove(page)).status).toBe(404);
    world.as(world.owner);
    expect((await remove(page)).status).toBe(200);
    expect((await announced(viewer)).project).toEqual({ [paper.use.id]: null });
    // A receipt goes to nobody who could not do it now.
    world.as(editor);
    expect((await restore(page)).status).toBe(200);
  });

  it("offers in one's own reading only what is one's own, and not a row that stands for several copies", async () => {
    const [mine, theirs, shared] = [await savePage(), await savePage({ shared: true }), await savePage({ shared: true, url: `${ADDRESS}/shared` })];
    // The Project recommends its two, and the person has its reading among their own.
    const digest = randomUUID();
    await rows(`INSERT INTO information_digests (id, space_id, digest_type, project_id, digest_date, period_start_utc, period_end_utc, generated_at, created_at, updated_at)
                VALUES ($1, $2, 'project', $3, '2026-01-01', now() - interval '1 day', now(), now(), now(), now())`, [digest, world.space, world.project]);
    for (const [position, id] of [theirs, shared].entries()) {
      await rows(`INSERT INTO information_digest_items (id, space_id, digest_id, source_item_id, section, position, quota_slot, score, rationale, created_at)
                  VALUES ($1, $2, $3, $4, 'interest', $5, 'interest', 1, 'Reason', now())`, [randomUUID(), world.space, digest, id, position]);
    }
    await new ReadingPreferences(database.pool).set({ spaceId: world.space, userId: world.owner }, world.project, true);
    // As two copies whose saved text turned out to be the same.
    await rows("UPDATE source_items SET reading_initial_hash = 'same' WHERE id = ANY($1)", [[mine, theirs]]);
    const lists = await announced(world.owner);
    expect(lists.byType).toMatchObject({ [mine]: { kind: "page" }, [theirs]: { kind: "page" }, [shared]: { kind: "page" } });
    expect(Object.values(lists.all)).toEqual([null, null]);
    expect(lists.project).toMatchObject({ [shared]: { kind: "page" }, [theirs]: { kind: "page" } });
    // Alone again, the row is the item.
    await remove(theirs);
    expect((await announced(world.owner)).all).toMatchObject({ [mine]: { kind: "page", project_name: null } });
  });

  it("offers no Project item to whoever added it once they are out of the Project", async () => {
    world.as(editor);
    const page = await savePage({ by: editor, shared: true });
    await rows("UPDATE project_members SET status = 'revoked' WHERE project_id = $1 AND user_id = $2", [world.project, editor]);
    expect((await announcedByType(editor))[page] ?? null).toBeNull();
    expect((await remove(page)).status).toBe(404);
  });
});

const announcedByType = async (userId: string) => Object.fromEntries((await new PgSourcesRepository(database.pool, world.config)
  .listItems({ spaceId: world.space, userId }, NO_FILTER)).items.map((item) => [item.id, item.deletion]));
