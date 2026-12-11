import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { withTransaction } from "../src/db/tx.js";
import { ensureProjectNotesFolder } from "../src/modules/knowledge/noteProjectFolders.js";
import { persistNotesTreeReorder } from "../src/modules/knowledge/notesTreeReorder.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { removeNotePlacement } from "../src/modules/knowledge/noteWriter.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { waitForLockWaiter } from "./support/lockWait.js";
import { resetTables } from "./support/resetTables.js";
import { seedMainlineRoomsForAllProjects } from "./support/domainSeeds.js";

/**
 * `contentAccessSql` evaluates the Project scope as a hard AND
 * *before* visibility and grants, so a note owned by Project A is unreadable to
 * a non-member of A no matter what per-user grant exists. Cross-Project
 * placement is a term in that predicate, not a grant. These tests pin what
 * that term may and may not do.
 *
 * The Space is a **team** space: a `personal` space grants project access to
 * every member unconditionally (see `projectReadAccessSql`), which would make
 * every assertion here vacuous.
 */

const SPACE = "11111111-1111-4111-8111-111111111111";
/**
 * Owns Project A and is a member of Project B. Sharing needs write access to
 * both — the Project giving access up and the one receiving it — so the sharer
 * has to be someone who is in both to begin with.
 */
const ALPHA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
/** Owns Project B and is in no other Project. The one who must not see A's notes. */
const BETA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
/** Member of Project A only; must not learn which other Projects receive its notes. */
const GAMMA = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";


// Three: the concurrency test holds two clients open and still has to ask
// `pg_stat_activity` whether the second is waiting.
const db = useTestDatabase(import.meta.filename, { max: 3 });

let projectA = "";
let projectB = "";
let folderA = "";
let folderB = "";

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["notes", "note_collections", "note_collection_items", "space_object_project_shares", "space_objects", "project_members", "projects", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  const now = new Date().toISOString();
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Team','team',$2,$2)`, [SPACE, now]);
  for (const [user, name] of [[ALPHA, "Alpha"], [BETA, "Beta"], [GAMMA, "Gamma"]] as const) {
    await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at, email, registration_source) VALUES ($1,$2,'active',$3,$3, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [user, name, now]);
    await db.pool.query(
      `INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'member','active',$4,$4)`,
      [randomUUID(), SPACE, user, now],
    );
  }
  projectA = await makeProject("Project A", ALPHA);
  projectB = await makeProject("Project B", BETA);
  await addProjectMember(projectB, ALPHA);
  await addProjectMember(projectA, GAMMA);
  folderA = await withTransaction(db.pool, (tx) => ensureProjectNotesFolder(tx, SPACE, projectA));
  folderB = await withTransaction(db.pool, (tx) => ensureProjectNotesFolder(tx, SPACE, projectB));
});

async function makeProject(name: string, ownerUserId: string): Promise<string> {
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO projects (id,space_id,name,status,owner_user_id,created_at,updated_at)
     VALUES ($1,$2,$3,'active',$4,$5,$5)`,
    [id, SPACE, name, ownerUserId, now],
  );
  await seedMainlineRoomsForAllProjects(db.pool);
  await db.pool.query(
    `INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'owner','active',$5,$5)`,
    [randomUUID(), SPACE, id, ownerUserId, now],
  );
  return id;
}

async function addProjectMember(projectId: string, userId: string): Promise<void> {
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'member','active',$5,$5)`,
    [randomUUID(), SPACE, projectId, userId, now],
  );
}

const alpha = { spaceId: SPACE, userId: ALPHA };
const beta = { spaceId: SPACE, userId: BETA };
const gamma = { spaceId: SPACE, userId: GAMMA };

async function noteInProjectA(): Promise<string> {
  const repository = new PgKnowledgeRepository(db.pool);
  const note = await repository.createNote(alpha, {
    title: "Alpha finding",
    collection_id: folderA,
  }) as { id: string };
  // Space-shared: the share must be what lets Beta in, not the visibility.
  await db.pool.query(`UPDATE space_objects SET visibility = 'space_shared' WHERE id = $1`, [note.id]);
  return note.id;
}

function placements(note: unknown): Array<{ collection_id: string }> {
  return (note as { placements: Array<{ collection_id: string }> }).placements;
}

describe("cross-project note sharing (real Postgres)", () => {
  it("hides an unshared note in Project A from a member of Project B", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();

    expect(await repository.getNote(beta, noteId)).toBeNull();
    const listed = await repository.listNotes(beta, {
      status: null, projectId: null, collectionId: null, collectionIds: null,
      q: null, limit: 50, offset: 0,
    });
    expect((listed as { items: Array<{ id: string }> }).items).toEqual([]);
    expect((listed as { total: number }).total).toBe(0);
    expect(await repository.listNoteTreeEntries(beta, null, null, noteId)).toEqual({ items: [], next_cursor: null });
  });

  it("refuses a cross-project placement until the share is confirmed, and names the case", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();

    await expect(repository.addNotePlacement(alpha, noteId, folderB))
      .rejects.toMatchObject({ statusCode: 409 });
    // Nothing happened: no placement, no share, and Beta still cannot see it.
    expect(placements(await repository.getNote(alpha, noteId))).toHaveLength(1);
    expect(await repository.listNoteProjectShares(alpha, noteId)).toEqual([]);
    expect(await repository.getNote(beta, noteId)).toBeNull();
  });

  it("makes the note readable by Project B once the share is confirmed", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();

    await repository.addNotePlacement(alpha, noteId, folderB, true);

    expect(await repository.getNote(beta, noteId)).toMatchObject({ id: noteId });
    expect(await repository.listNoteProjectShares(alpha, noteId)).toEqual([
      expect.objectContaining({ project_id: projectB, project_name: "Project B", shared_by_user_id: ALPHA }),
    ]);
    const entries = await repository.listNoteTreeEntries(beta, [folderB], null, noteId);
    expect(entries.items).toHaveLength(1);
    expect(entries.items[0].placements.map(p => p.collection_id)).toEqual([folderB]);
    expect(Object.keys(entries.items[0]).sort()).toEqual(["id", "placements", "status", "title", "updated_at"]);
    expect((await repository.listNoteTreeEntries(beta, [folderA], null, noteId)).items).toEqual([]);
    expect((await repository.listNoteTreeEntries(beta, [folderB], noteId, null)).items).toEqual([]);
    // Governance ownership does not move.
    const owner = await db.pool.query<{ primary_project_id: string }>(
      `SELECT primary_project_id FROM space_objects WHERE id = $1`, [noteId],
    );
    expect(owner.rows[0]?.primary_project_id).toBe(projectA);
  });

  it("refuses a declared link type that note links do not store, as 422", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();
    const other = await noteInProjectA();
    // `cites` is in the registry, for other relation tables; note_links'
    // check constraint would refuse it, which must surface as a 422 here.
    await expect(repository.createNoteLink(alpha, noteId, { target_type: "note", target_id: other, link_type: "cites" }))
      .rejects.toMatchObject({ statusCode: 422 });
    expect(await repository.createNoteLink(alpha, noteId, { target_type: "note", target_id: other, link_type: "supports" }))
      .toMatchObject({ link_type: "supports" });
  });

  it("keeps a shared note read-only for the receiving Project", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();
    await repository.updateNote(alpha, noteId, {
      content_json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Original" }] }] },
      plain_text: "Original",
    });
    await repository.addNotePlacement(alpha, noteId, folderB, true);

    await expect(repository.updateNote(beta, noteId, { title: "Taken" }))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(repository.rollbackNote(beta, noteId, 1))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(repository.deleteNote(beta, noteId))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(repository.createNoteLink(beta, noteId, {
      target_type: "note",
      target_id: noteId,
      link_type: "related_to",
    })).rejects.toMatchObject({ statusCode: 404 });

    expect(await repository.getNote(alpha, noteId)).toMatchObject({
      title: "Alpha finding",
      plain_text: "Original",
      status: "active",
    });
  });

  it("does not reveal receiving Project metadata to other owning-Project members", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();
    await repository.addNotePlacement(alpha, noteId, folderB, true);

    expect(await repository.getNote(gamma, noteId)).toMatchObject({ id: noteId });
    expect(await repository.listNoteProjectShares(gamma, noteId)).toEqual([]);
  });

  it("shares scope, not visibility — a private note stays private", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();
    await db.pool.query(`UPDATE space_objects SET visibility = 'private' WHERE id = $1`, [noteId]);

    await repository.addNotePlacement(alpha, noteId, folderB, true);

    // The share removed the Project barrier; the owner check is a separate
    // conjunct and still refuses.
    expect(await repository.getNote(beta, noteId)).toBeNull();
    expect(await repository.getNote(alpha, noteId)).toMatchObject({ id: noteId });
  });

  it("takes the note out of Project B's tree the moment the share is revoked", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();
    await repository.addNotePlacement(alpha, noteId, folderB, true);
    expect(await repository.getNote(beta, noteId)).toMatchObject({ id: noteId });

    await repository.revokeNoteProjectShare(alpha, noteId, projectB);

    expect(await repository.getNote(beta, noteId)).toBeNull();
    expect(await repository.listNoteProjectShares(alpha, noteId)).toEqual([]);
    // The placement goes with the share. Do not leave a tree with a hole in it.
    expect(placements(await repository.getNote(alpha, noteId)))
      .toEqual([{ collection_id: folderA, sort_order: 0 }]);
  });

  it("does not let the receiving side pass the note on to a third Project", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();
    const projectC = await makeProject("Project C", BETA);
    const folderC = await withTransaction(db.pool, (tx) => ensureProjectNotesFolder(tx, SPACE, projectC));

    // Alpha opens the note to Beta's Project B. Beta can now read it — and that
    // is the whole of what they gained. Sharing it onward into a Project of
    // their own is still a write to Project A, which Beta is not in, so a share
    // cannot be laundered into ownership.
    await repository.addNotePlacement(alpha, noteId, folderB, true);
    expect(await repository.getNote(beta, noteId)).toMatchObject({ id: noteId });

    await expect(repository.addNotePlacement(beta, noteId, folderC, true))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(await repository.listNoteProjectShares(alpha, noteId))
      .toEqual([expect.objectContaining({ project_id: projectB })]);
  });

  it("gives a caller who cannot see the note nothing to act on", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();

    // Not 403: telling Beta "you may not share this" would confirm it exists.
    await expect(repository.addNotePlacement(beta, noteId, folderB, true))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(repository.listNoteProjectShares(beta, noteId))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it("keeps the drag path refused — a share is never a side effect of a move", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();

    await expect(withTransaction(db.pool, (client) => persistNotesTreeReorder(client, alpha, {
      kind: "notes",
      updates: [{ noteId, fromCollectionId: folderA, collectionId: folderB, sortOrder: 0 }],
    }))).rejects.toMatchObject({ statusCode: 409 });

    expect(await repository.listNoteProjectShares(alpha, noteId)).toEqual([]);
    expect(placements(await repository.getNote(alpha, noteId)))
      .toEqual([{ collection_id: folderA, sort_order: 0 }]);
  });

  it("re-uses the row on re-share so the history survives a revoke cycle", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();

    await repository.addNotePlacement(alpha, noteId, folderB, true);
    await repository.revokeNoteProjectShare(alpha, noteId, projectB);
    await repository.addNotePlacement(alpha, noteId, folderB, true);

    const rows = await db.pool.query<{ revoked_at: string | null }>(
      `SELECT revoked_at FROM space_object_project_shares WHERE space_id = $1 AND object_id = $2`,
      [SPACE, noteId],
    );
    expect(rows.rows).toEqual([{ revoked_at: null }]);
    expect(await repository.getNote(beta, noteId)).toMatchObject({ id: noteId });
  });

  /**
   * The owning Project always keeps an entry. B's share is B's way in, not a
   * home for A's note: with only B's placement left, A's own tree could no
   * longer show a note A owns and governs. The refusal names the two things
   * that actually help — move it within A, or delete the note.
   */
  it("refuses to remove the owning Project's last entry while only a share's entry remains", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();
    await repository.addNotePlacement(alpha, noteId, folderB, true);

    await expect(repository.removeNotePlacement(alpha, noteId, folderA)).rejects.toMatchObject({
      statusCode: 422,
      responseBody: {
        code: "note_owning_entry_required",
        note_id: noteId,
        owning_project_id: projectA,
        actions: ["move_within_owning_project", "delete_note"],
        affected_note_count: 1,
      },
    });
    expect(placements(await repository.getNote(alpha, noteId)).map((p) => p.collection_id).sort())
      .toEqual([folderA, folderB].sort());
    // The drag path is the same removal with a different verb.
    const elsewhere = await repository.createNoteCollection(alpha, { name: "Loose" }) as { id: string };
    await expect(withTransaction(db.pool, (client) => persistNotesTreeReorder(client, alpha, {
      kind: "notes",
      updates: [{ noteId, fromCollectionId: folderA, collectionId: elsewhere.id, sortOrder: 0 }],
    }))).rejects.toMatchObject({ statusCode: 422, responseBody: { code: "note_owning_entry_required" } });
    // So is "file it here", which replaces every placement.
    await expect(repository.updateNote(alpha, noteId, { collection_id: elsewhere.id }))
      .rejects.toMatchObject({ statusCode: 422, responseBody: { code: "note_owning_entry_required" } });
    expect(placements(await repository.getNote(alpha, noteId))).toHaveLength(2);
  });

  it("lets A reorganize within its own subtree without touching B's entry", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();
    await repository.addNotePlacement(alpha, noteId, folderB, true);
    const subfolderA = await repository.createNoteCollection(alpha, { name: "Deeper", parent_id: folderA }) as { id: string };

    await withTransaction(db.pool, (client) => persistNotesTreeReorder(client, alpha, {
      kind: "notes",
      updates: [{ noteId, fromCollectionId: folderA, collectionId: subfolderA.id, sortOrder: 0 }],
    }));

    expect(placements(await repository.getNote(alpha, noteId)).map((p) => p.collection_id).sort())
      .toEqual([subfolderA.id, folderB].sort());
    expect(await repository.getNote(beta, noteId)).toMatchObject({ id: noteId });
    // Taking the subfolder away is refused for the same reason the explicit
    // removal is: it would leave A without an entry.
    await expect(withTransaction(db.pool, (client) =>
      new PgKnowledgeRepository(client).deleteNoteCollection(alpha, subfolderA.id),
    )).rejects.toMatchObject({ statusCode: 422, responseBody: { code: "note_owning_entry_required" } });
    expect(placements(await repository.getNote(alpha, noteId))).toHaveLength(2);
  });

  it("serializes concurrent removals on the note so they cannot together empty it", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();
    const subfolderA = await repository.createNoteCollection(alpha, { name: "Deeper", parent_id: folderA }) as { id: string };
    await repository.addNotePlacement(alpha, noteId, subfolderA.id);

    const first = await db.pool.connect();
    const second = await db.pool.connect();
    try {
      await first.query("BEGIN");
      await removeNotePlacement(first, SPACE, noteId, folderA, { userId: ALPHA });
      await second.query("BEGIN");
      let settled = false;
      const racing = removeNotePlacement(second, SPACE, noteId, subfolderA.id, { userId: ALPHA })
        .finally(() => { settled = true; });
      await waitForLockWaiter(db.pool, { settled: () => settled });
      await first.query("COMMIT");
      // Each remover saw "there is still another entry" at its start; only
      // the one that ran second sees the whole picture, and is refused.
      await expect(racing).rejects.toMatchObject({ statusCode: 422, responseBody: { code: "note_owning_entry_required" } });
      await second.query("ROLLBACK");
    } finally {
      first.release();
      second.release();
    }
    expect(placements(await repository.getNote(alpha, noteId))).toEqual([{ collection_id: subfolderA.id, sort_order: 0 }]);
  });

  it("counts in the knowledge summary only what the viewer can read", async () => {
    if (!db.available) return;
    const repository = new PgKnowledgeRepository(db.pool);
    const noteId = await noteInProjectA();

    // A count is a weaker leak than a list, but it is still an answer about
    // content the viewer cannot open — and it makes the number wrong.
    const before = await repository.summary(beta) as { notes: { total: number } };
    expect(before.notes.total).toBe(0);
    expect((await repository.summary(alpha) as { notes: { total: number } }).notes.total).toBe(1);

    await repository.addNotePlacement(alpha, noteId, folderB, true);

    const after = await repository.summary(beta) as { notes: { total: number } };
    expect(after.notes.total).toBe(1);
  });
});
