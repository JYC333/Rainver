import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { seedSourceConnection } from "./support/sourceConnectionSeed.js";
import { markdownToPm } from "../src/modules/knowledge/noteDocument.js";
import { insertInitialNoteRevision } from "../src/modules/knowledge/noteRevisionService.js";
import { writeProvenanceLinks } from "../src/modules/memory/memoryApplyProvenance.js";
import { inheritNoteSourceLineage } from "../src/modules/knowledge/noteSourceLineage.js";
import { lineageConnectionIds, objectSourceConnections } from "../src/modules/retrieval/objectSourceConnections.js";
import { discoverNotebookChat } from "../src/modules/projectResearch/notebookChatAdmission.js";
import { lineageRelease } from "../src/modules/retrieval/lineageRelease.js";
import { knowledgeRetrievalAdapter } from "../src/modules/knowledge/retrievalAdapter.js";
import { PgArtifactRepository } from "../src/modules/artifacts/repository.js";
import { setSourceConnectionPolicy } from "./support/sourceConnectionSeed.js";

// A Note or Artifact carries every Source its lineage reaches, not only its
// own `source_item` / `source_snapshot` / `extracted_evidence` provenance rows:
// a Note drawn from an Artifact carries the Artifact's Sources, and a Note
// derived from that Note carries them too. Egress, audience and inheritance
// all read that whole lineage.

const db = useTestDatabase(import.meta.filename);
let space: string, owner: string, project: string, connection: string;

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  connection = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: owner });
});

async function note(title: string): Promise<string> {
  const id = randomUUID(), at = new Date().toISOString(), doc = markdownToPm(title);
  await db.pool.query(
    `INSERT INTO space_objects(id,space_id,object_type,title,visibility,owner_user_id,primary_project_id,created_at,updated_at)
     VALUES($1,$2,'note',$3,'private',$4,$5,now(),now())`,
    [id, space, title, owner, project],
  );
  await db.pool.query(
    `INSERT INTO notes(object_id,space_id,content_json,content_format,content_schema_version,plain_text) VALUES($1,$2,$3::jsonb,'prosemirror_json',1,$4)`,
    [id, space, JSON.stringify(doc), title],
  );
  await insertInitialNoteRevision(db.pool, { spaceId: space, noteId: id, doc, at, userId: owner });
  return id;
}

/** An Evidence Matrix as project research writes it: its Sources named in `metadata.source_connection_ids`. */
async function evidenceMatrix(metadata: Record<string, unknown> = { schema_version: "evidence_matrix.v1", source_connection_ids: [connection] }): Promise<string> {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO artifacts(id,space_id,owner_user_id,artifact_type,title,visibility,metadata_json,export_formats_json,created_at,updated_at)
     VALUES($1,$2,$3,'evidence_matrix','Evidence Matrix','private',$4::jsonb,'[]'::jsonb,now(),now())`,
    [id, space, owner, JSON.stringify(metadata)],
  );
  return id;
}

const fromArtifact = (noteId: string, artifactId: string) => writeProvenanceLinks(db.pool, {
  spaceId: space, targetType: "note", targetId: noteId,
  entries: [{ source_type: "artifact", source_id: artifactId, evidence_json: {} }],
});
const noteRef = (id: string) => ({ resource_type: "space_object", id });

describe("derived Source lineage (real PostgreSQL)", () => {
  it("an Artifact carries the Sources its metadata names", async () => {
    if (!db.available) return;
    const artifact = await evidenceMatrix();
    expect((await objectSourceConnections(db.pool, space, [{ resource_type: "artifact", id: artifact }])).get(`artifact:${artifact}`))
      .toEqual([connection]);
    const malformed = await evidenceMatrix({ source_connection_ids: [42] });
    expect((await objectSourceConnections(db.pool, space, [{ resource_type: "artifact", id: malformed }])).get(`artifact:${malformed}`))
      .toBeNull();
  });

  it("a Note drawn from an Artifact passes the Artifact's Sources to every gate and to a Note derived from it", async () => {
    if (!db.available) return;
    const drawn = await note("Drawn from the matrix");
    await fromArtifact(drawn, await evidenceMatrix());
    expect(await lineageConnectionIds(db.pool, space, [noteRef(drawn)])).toEqual([connection]);

    // Notebook chat context names the Note's Sources, so its admission holds and egress-checks them.
    const discovered = await discoverNotebookChat(db.pool, { spaceId: space, userId: owner }, project, [], [drawn]);
    expect(discovered.notes.map((row) => row.id)).toEqual([drawn]);
    expect(discovered.noteConnections.map((row) => row.id)).toEqual([connection]);

    // A Note written from it keeps the whole lineage, not only Source-row provenance.
    const derived = await note("Derived summary");
    await inheritNoteSourceLineage(db.pool, { spaceId: space, noteId: derived, fromNoteIds: [drawn] });
    expect((await objectSourceConnections(db.pool, space, [noteRef(derived)])).get(`space_object:${derived}`)).toEqual([connection]);
  });

  it("refuses a lineage that cannot be verified instead of treating it as Source-free", async () => {
    if (!db.available) return;
    const broken = await note("Drawn from a missing Artifact");
    await fromArtifact(broken, randomUUID());
    await expect(lineageConnectionIds(db.pool, space, [noteRef(broken)])).rejects.toMatchObject({ statusCode: 403 });
  });

  it("delivers a derived Note to a model only as its whole lineage's Sources allow", async () => {
    if (!db.available) return;
    const internalOnly = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: owner, egress: "internal_only" });
    const derivedFrom = async (metadata: Record<string, unknown>) => {
      const drawn = await note("Drawn");
      await fromArtifact(drawn, await evidenceMatrix(metadata));
      const derived = await note("Derived");
      await inheritNoteSourceLineage(db.pool, { spaceId: space, noteId: derived, fromNoteIds: [drawn] });
      return derived;
    };
    const allowed = await derivedFrom({ source_connection_ids: [connection] });
    const restricted = await derivedFrom({ source_connection_id: internalOnly });
    const unknown = await note("Drawn from a missing Artifact");
    await fromArtifact(unknown, randomUUID());
    const refs = [noteRef(allowed), noteRef(restricted), noteRef(unknown)];
    const verdicts = async (destination: "local_provider" | "internal_process") =>
      [...(await lineageRelease(db.pool, space, refs, { viewerUserId: owner, agentId: null, destination })).values()];

    // A local model call: the allowed lineage is delivered; the internal-only Source two hops up withholds; unknown is restricted.
    expect(await verdicts("local_provider")).toEqual([null, "source_not_released", "unverifiable_source"]);
    // Inside the instance the internal-only Source may be read, but an unverifiable lineage still is not.
    expect(await verdicts("internal_process")).toEqual([null, null, "unverifiable_source"]);
    // The derived Notes' pins name the Source two hops up, not only Source-record rows.
    expect(await lineageConnectionIds(db.pool, space, [noteRef(restricted)])).toEqual([internalOnly]);
  });

  it("projects, delivers and embeds a derived Note with its whole lineage, and not at all when unverifiable", async () => {
    if (!db.available) return;
    const drawn = await note("Drawn from the matrix");
    await fromArtifact(drawn, await evidenceMatrix());
    const derived = await note("Derived");
    await inheritNoteSourceLineage(db.pool, { spaceId: space, noteId: derived, fromNoteIds: [drawn] });
    for (const id of [drawn, derived]) {
      expect((await knowledgeRetrievalAdapter.loadCanonical(db.pool, space, "note", id))?.sourceConnectionIds).toEqual([connection]);
    }
    const broken = await note("Drawn from a missing Artifact");
    await fromArtifact(broken, randomUUID());
    expect(await knowledgeRetrievalAdapter.loadCanonical(db.pool, space, "note", broken)).toBeNull();
  });

  it("serves an Artifact naming Sources in its metadata to a person only while they read those Sources", async () => {
    if (!db.available) return;
    const peer = randomUUID();
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
       VALUES ($1, 'Peer', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [peer]);
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $1, 'member', 'active', now(), now())`, [peer, space]);
    const artifact = await evidenceMatrix();
    await db.pool.query("UPDATE artifacts SET visibility='space_shared', content='Matrix body' WHERE id=$1", [artifact]);
    const artifacts = new PgArtifactRepository(db.pool, { artifactStorageRoot: "/nonexistent", sandboxRoot: "/nonexistent" });
    const read = (userId: string) => artifacts.getVisible(space, userId, artifact, true, null, false);

    expect(await read(owner)).toMatchObject({ title: "Evidence Matrix", content: "Matrix body" });
    // The Source does not name the peer as a reader: the Artifact is listed but its fields are withheld.
    expect(await read(peer)).toMatchObject({ title: "Source-derived artifact", content: null, metadata_json: null });
    await setSourceConnectionPolicy(db.pool, connection, { spaceId: space, ownerUserId: owner, readers: [peer] });
    expect(await read(peer)).toMatchObject({ title: "Evidence Matrix", content: "Matrix body" });
  });
});
