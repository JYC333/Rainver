import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FileReceipt, FileTarget, FileUseRef } from "@rainver/protocol";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { artifactsModule } from "../src/modules/artifacts/index.js";
import { sweepObjects } from "../src/modules/files/removals.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { readerModule } from "../src/modules/reader/routeModule.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { createFileWorld, pdf, type FileWorld } from "./support/fileWorld.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** What a person sees of their own storage, and the instance admin of everybody's. */
const database = useTestDatabase(import.meta.filename, { max: 10 });
let world: FileWorld;

const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const documents = (): FileTarget => ({ kind: "project_document", project_id: world.project });
const reading = (): FileTarget => ({ kind: "reading", project_id: world.project, visibility: "space_shared" });
const addTo = async (file: FileReceipt, target: FileTarget) => (await world.act("file.add", { file_id: file.file_id, target })).data as FileReceipt;
const remove = (use: FileUseRef) => world.act("file.use.remove", { use });
const storage = async (view: "files" | "recycle_bin" = "files", cursor?: string) =>
  (await world.ask("file.storage.usage", { view, ...(cursor ? { cursor } : {}) })).data;
const accounts = async (input: object = {}) => (await world.ask("file.storage.accounts", input)).data;
const setQuota = (user: string, quota: number | null) => world.act("file.storage.quota.set", { user_id: user, quota_bytes: quota });
const code = (answer: { status: number; error: any }) => [answer.status, answer.error?.metadata?.code];
/** The sum that must always hold, taken from the rows alone. */
const summed = async (user: string) => Number((await rows(
  `SELECT COALESCE(sum(byte_size), 0) AS bytes FROM (SELECT DISTINCT b.sha256, b.byte_size FROM file_versions v JOIN file_blobs b ON b.id = v.blob_id
    WHERE v.charged_user_id = $1 AND v.purged_at IS NULL) held`, [user]))[0].bytes);
async function anotherSpace(user: string): Promise<string> {
  const id = randomUUID();
  await rows("INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Elsewhere', 'team', now(), now())", [id]);
  await rows("INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, 'owner', 'active', now(), now())", [randomUUID(), id, user]);
  return id;
}

beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterAll(() => fileUseSites.__resetForTests());
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database, { modules: [artifactsModule, readerModule], quotaBytes: 100_000 });
});
afterEach(async () => { if (database.available) await world.close(); });

describe("a person's storage", () => {
  it("shows what takes the space, largest first, and where each file is", async () => {
    const small = await world.add(pdf("small"), { name: "small.pdf" });
    const large = await world.add(pdf("l".repeat(500)), { name: "large.pdf", target: documents() });
    const item = await addTo(large, reading());
    await world.add(pdf("l".repeat(100)), { name: "larger.pdf", target: documents(), resolution: { kind: "new_version", use: large.use } });
    await world.begin(77);
    const shown = await storage();
    expect(shown).toMatchObject({ quota_bytes: 100_000, used_bytes: await summed(world.owner), reserved_bytes: 77, unfinished_uploads: 1,
      recycle_bin_bytes: 0, recycle_bin_space_ids: [], next_cursor: null, older_versions_bytes: pdf("l".repeat(500)).length });
    expect(shown.files.map((file: any) => [file.file_id, file.version_count, file.charged_bytes])).toEqual([
      [large.file_id, 2, pdf("l".repeat(500)).length + pdf("l".repeat(100)).length], [small.file_id, 1, pdf("small").length]]);
    expect(shown.files[0]).toMatchObject({ space_id: world.space, space_name: "Main", media_type: "application/pdf", trashed_at: null, can_purge: false });
    expect(shown.files[0].uses).toHaveLength(2);
    expect(shown.files[0].uses).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "project_document", can_remove: true, open_path: expect.stringContaining(large.use.id) }),
      expect.objectContaining({ kind: "source_item", can_remove: true, open_path: expect.stringContaining(item.use.id) }),
    ]));
  });

  it("counts equal content once, and what is only older or only in the recycle bin apart", async () => {
    const bytes = pdf("the same"), first = await world.add(bytes), second = await world.add(bytes, { target: documents() });
    expect(await storage()).toMatchObject({ used_bytes: bytes.length, older_versions_bytes: 0 });
    await remove(first.use);
    // The document still holds the content, so emptying the bin would free nothing.
    expect(await storage()).toMatchObject({ used_bytes: bytes.length, recycle_bin_bytes: 0, recycle_bin_space_ids: [world.space] });
    await remove(second.use);
    expect(await storage()).toMatchObject({ used_bytes: bytes.length, recycle_bin_bytes: bytes.length, files: [] });
    const bin = await storage("recycle_bin");
    expect(bin.files).toHaveLength(2);
    expect(bin.files[0]).toMatchObject({ title: "paper.pdf", can_restore: true, can_purge: true, uses: [], purge_after: expect.any(String) });
  });

  it("frees space from the page: takes a file from every place, brings it back, and purges it", async () => {
    const file = await world.add(pdf("to free"), { target: documents() });
    await addTo(file, reading());
    expect((await world.act("file.use.remove", { file_id: file.file_id })).data).toEqual({ file_id: file.file_id, trashed: true, purge_after: expect.any(String), kept: [] });
    expect((await world.act("file.restore", { file_id: file.file_id })).data.uses).toHaveLength(2);
    expect((await storage()).files).toHaveLength(1);
    await world.act("file.use.remove", { file_id: file.file_id });
    expect((await world.act("file.purge", { all: true })).data).toEqual({ purged: 1, more: false });
    expect(await storage()).toMatchObject({ used_bytes: 0, recycle_bin_bytes: 0, recycle_bin_space_ids: [], files: [] });
  });

  it("names the places it could not take a file from", async () => {
    await rows("INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, $4, 'member', 'active', now(), now())",
      [randomUUID(), world.space, world.project, world.member]);
    world.as(world.member);
    const file = await world.add(pdf("two owners"), { target: documents() }), item = await addTo(file, reading());
    await rows("UPDATE source_items SET owner_user_id = $2, created_by_user_id = $2, title = 'Theirs' WHERE id = $1", [item.use.id, world.owner]);
    expect((await storage()).files[0].uses.map((use: any) => [use.kind, use.can_remove]).sort()).toEqual([["project_document", true], ["source_item", false]]);
    const removed = await world.act("file.use.remove", { file_id: file.file_id });
    expect(removed.data).toMatchObject({ trashed: false, purge_after: null, kept: [{ kind: "source_item", label: "Theirs" }] });
    expect(code(await world.act("file.use.remove", { file_id: file.file_id }))).toEqual([403, "file_not_yours"]);
  });

  it("tells no title of a file the person pays for and cannot read, nor the name of a Space they left", async () => {
    const elsewhere = await anotherSpace(world.owner);
    world.as(world.owner, elsewhere);
    const left = await world.add(pdf("left behind"));
    await rows("UPDATE space_memberships SET status = 'removed' WHERE space_id = $1", [elsewhere]);
    world.as(world.owner);
    const taken = await world.add(pdf("taken over"));
    await rows("UPDATE source_items SET owner_user_id = $2, created_by_user_id = $2, visibility = 'private' WHERE id = $1", [taken.use.id, world.member]);
    const files = new Map((await storage()).files.map((file: any) => [file.file_id, file]));
    expect(files.get(left.file_id)).toMatchObject({ space_name: null, title: null, uses: [], charged_bytes: pdf("left behind").length });
    expect(files.get(taken.file_id)).toMatchObject({ space_name: "Main", title: null, uses: [{ kind: "source_item", label: null, open_path: null, can_remove: false }] });
    expect(JSON.stringify([...files.values()])).not.toContain("paper.pdf");
    expect((await world.act("file.use.remove", { file_id: taken.file_id })).status).toBe(404);
  });

  it("covers every Space whichever is open, and nobody else's files", async () => {
    const here = await world.add(pdf("here")), elsewhere = await anotherSpace(world.owner);
    world.as(world.owner, elsewhere);
    const there = await world.add(pdf("there"));
    expect((await storage()).files.map((file: any) => file.file_id).sort()).toEqual([here.file_id, there.file_id].sort());
    await remove(there.use);
    world.as(world.owner);
    await remove(here.use);
    expect((await storage()).recycle_bin_space_ids).toEqual([world.space, elsewhere].sort());
    // Each Space's bin is emptied from that Space.
    expect((await world.act("file.purge", { all: true })).data.purged).toBe(1);
    expect((await storage()).recycle_bin_space_ids).toEqual([elsewhere]);
    world.as(world.member);
    expect(await storage()).toMatchObject({ used_bytes: 0, files: [], recycle_bin_space_ids: [] });
  });

  it("goes on where a page ended", async () => {
    const like = await world.add(pdf("many"));
    await rows(
      `WITH made AS (SELECT gen_random_uuid()::varchar AS file, gen_random_uuid()::varchar AS version, n FROM generate_series(1, 55) n),
         f AS (INSERT INTO files (id, space_id, holder_user_id, created_at, updated_at, trashed_at, purge_after) SELECT file, $1, $2, now(), now(), now(), now() FROM made)
       INSERT INTO file_versions (id, space_id, file_id, ordinal, blob_id, file_name, charged_user_id, origin_kind, created_at)
       SELECT version, $1, file, 1, (SELECT blob_id FROM file_versions WHERE id = $3), 'f.pdf', $2, 'upload', now() FROM made`, [world.space, world.owner, like.version_id]);
    const first = await storage("recycle_bin"), second = await storage("recycle_bin", first.next_cursor);
    expect([first.files.length, second.files.length, second.next_cursor]).toEqual([50, 5, null]);
    expect(new Set([...first.files, ...second.files].map((file: any) => file.file_id)).size).toBe(55);
    expect(code(await world.ask("file.storage.usage", { view: "files", cursor: "bm90IG9uZQ" }))).toEqual([422, "file_list_cursor"]);
  });

  it("counts for each of two people what they pay for, across two Spaces and with an upload under way", async () => {
    await rows("INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, $4, 'member', 'active', now(), now())",
      [randomUUID(), world.space, world.project, world.member]);
    const same = pdf("held by both"), more = pdf("a version by the other"), elsewhere = await anotherSpace(world.owner);
    const shows = async (user: string, used: number, reserved: number, files: number) => {
      world.as(user);
      const shown = await storage();
      expect(shown).toMatchObject({ used_bytes: used, reserved_bytes: reserved, unfinished_uploads: reserved ? 1 : 0 });
      expect(shown.files).toHaveLength(files);
      expect(await summed(user)).toBe(used);
    };
    const mine = await world.add(same);
    await world.begin(77);
    // The same content again costs nothing: as another file, and in another Space.
    const copy = await addTo(mine, documents());
    expect(copy.file_id).not.toBe(mine.file_id);
    world.as(world.owner, elsewhere);
    const there = await world.add(same);
    await shows(world.owner, same.length, 77, 3);
    // Somebody else pays for the same content as well, and not for the version that another person adds to their file.
    world.as(world.member);
    const theirs = await world.add(same, { target: reading() });
    world.as(world.owner);
    await world.add(more, { target: reading(), resolution: { kind: "new_version", use: theirs.use } });
    await shows(world.member, same.length, 0, 1);
    await shows(world.owner, same.length + more.length, 77, 4);
    // It costs until the last file that holds it is gone, wherever that is.
    for (const file of [mine, copy]) await remove(file.use);
    await world.act("file.purge", { all: true });
    await shows(world.owner, same.length + more.length, 77, 2);
    world.as(world.owner, elsewhere);
    await remove(there.use);
    await world.act("file.purge", { all: true });
    await shows(world.owner, more.length, 77, 1);
    await shows(world.member, same.length, 0, 1);
  });

  it("equals the sum of the rows after any sequence of acts", async () => {
    let seed = 7;
    const pick = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const live: FileReceipt[] = [], bin: FileReceipt[] = [];
    for (let step = 0; step < 24; step += 1) {
      const act = pick(6), file = live[pick(Math.max(live.length, 1))], gone = bin[pick(Math.max(bin.length, 1))];
      const bytes = pdf(`content ${pick(4)}`);
      if (act <= 1 || (!file && !gone)) live.push(await world.add(bytes));
      else if (act === 2 && file) await world.add(bytes, { resolution: { kind: "new_version", use: file.use } });
      else if (act === 3 && file) { await remove(file.use); bin.push(...live.splice(live.indexOf(file), 1)); }
      else if (act === 4 && gone) { await world.act("file.restore", { file_id: gone.file_id }); live.push(...bin.splice(bin.indexOf(gone), 1)); }
      else if (act === 5 && gone) { await world.act("file.purge", { file_id: gone.file_id }); bin.splice(bin.indexOf(gone), 1); }
      const shown = await storage();
      expect(shown.used_bytes, `after step ${step}`).toBe(await summed(world.owner));
      expect(shown.files).toHaveLength(live.length);
    }
    await rows("UPDATE file_blob_locations SET delete_after = now() WHERE state = 'deleting'");
    expect((await sweepObjects(world.config, database.pool)).failures).toEqual([]);
    for (const file of live) expect((await world.open(file.use)).statusCode).toBe(200);
  });
});

describe("everybody's storage", () => {
  beforeEach(async () => {
    if (!database.available) return;
    const [{ email }] = await rows("SELECT email FROM users WHERE id = $1", [world.owner]);
    Object.assign(world.config, { instanceAdminEmail: email });
  });

  it("shows the instance admin sums and counts, and nothing about a file", async () => {
    world.as(world.member);
    const file = await world.add(pdf("a member's paper"), { name: "secret-name.pdf" }), gone = await world.add(pdf("gone"));
    await remove(gone.use);
    expect((await world.ask("file.storage.accounts", {})).status).toBe(404);
    world.as(world.owner);
    const shown = await accounts();
    expect(shown.default_quota_bytes).toBe(100_000);
    const member = shown.accounts.find((account: any) => account.user_id === world.member);
    expect(Object.keys(member).sort()).toEqual(["display_name", "email", "file_count", "is_default_quota", "quota_bytes", "recycle_bin_bytes", "used_bytes", "user_id"]);
    expect(member).toMatchObject({ used_bytes: await summed(world.member), recycle_bin_bytes: pdf("gone").length, file_count: 2, quota_bytes: 100_000, is_default_quota: true });
    expect(shown.accounts[0].user_id).toBe(world.member);
    expect(JSON.stringify(shown)).not.toContain("secret-name");
    expect(JSON.stringify(shown)).not.toContain(file.file_id);
    expect((await accounts({ q: world.config.instanceAdminEmail!.toUpperCase() })).accounts.map((account: any) => account.user_id)).toEqual([world.owner]);
  });

  it("pages through people by what they take", async () => {
    for (let n = 0; n < 52; n += 1) await seedSpaceMember(database.pool, { space: world.space, user: randomUUID() });
    const first = await accounts(), all = [...first.accounts];
    for (let next = first.next_cursor; next;) {
      const page = await accounts({ cursor: next });
      all.push(...page.accounts);
      next = page.next_cursor;
    }
    expect(first.accounts).toHaveLength(50);
    expect(all).toHaveLength((await rows("SELECT count(*)::int AS n FROM users WHERE status = 'active'"))[0].n);
    expect(new Set(all.map((account) => account.user_id)).size).toBe(all.length);
  });

  it("changes a quota at once, and only for the instance admin", async () => {
    world.as(world.member);
    expect((await setQuota(world.member, 1_000_000)).status).toBe(404);
    expect((await world.act("file.upload.begin", { file_name: "big.pdf", byte_size: 60_000, target: { kind: "reading", project_id: null } })).status).toBe(200);
    world.as(world.owner);
    expect((await setQuota(world.member, 50_000)).data).toMatchObject({ user_id: world.member, quota_bytes: 50_000, is_default_quota: false });
    expect(await rows("SELECT quota_bytes, updated_by_user_id FROM file_storage_accounts WHERE user_id = $1", [world.member])).toEqual([{ quota_bytes: expect.anything(), updated_by_user_id: world.owner }]);
    world.as(world.member);
    const refused = await world.act("file.upload.begin", { file_name: "next.pdf", byte_size: 10, target: { kind: "reading", project_id: null } });
    expect(refused.error.metadata).toMatchObject({ code: "storage_quota_exceeded", quota_bytes: 50_000, reserved_bytes: 60_000 });
    expect(await storage()).toMatchObject({ quota_bytes: 50_000 });
    world.as(world.owner);
    expect((await setQuota(world.member, null)).data).toMatchObject({ quota_bytes: 100_000, is_default_quota: true });
    expect((await setQuota(randomUUID(), 5)).status).toBe(404);
    expect((await setQuota(world.member, -1)).status).toBe(422);
    world.as(world.member);
    expect((await world.act("file.upload.begin", { file_name: "next.pdf", byte_size: 10, target: { kind: "reading", project_id: null } })).status).toBe(200);
  });

  it("keeps what a person has when their quota falls below it", async () => {
    const file = await world.add(pdf("already here"));
    await setQuota(world.owner, 0);
    expect((await world.open(file.use)).statusCode).toBe(200);
    expect(await storage()).toMatchObject({ quota_bytes: 0, used_bytes: pdf("already here").length });
    expect((await world.act("file.use.remove", { file_id: file.file_id })).status).toBe(200);
    expect((await world.act("file.restore", { file_id: file.file_id })).status).toBe(200);
  });
});
