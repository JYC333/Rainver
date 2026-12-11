import { beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { scanObjectSchemaSuggestions } from "../src/modules/ontology/objectSchemaSuggestions.js";
import { insertKnowledgeItem } from "./support/knowledgeFixtures.js";
import { writeProvenanceLinks } from "../src/modules/memory/memoryApplyProvenance.js";

// Real-PostgreSQL coverage for the object-schema suggestion scan's Source
// gate: a usage row counts only when the viewer reads its whole lineage,
// indirect Note and Artifact hops included.

const SPACE = "11111111-1111-4111-8111-111111111111";
const VIEWER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONNECTION = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const CONNECTOR = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

const db = useTestDatabase(import.meta.filename);

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["provenance_links", "artifacts", "source_connections", "source_provider_connectors", "source_providers", "source_connectors", "knowledge_items", "space_objects", "users", "spaces"],
    { cascade: true },
  );
  for (const id of [VIEWER, OTHER]) {
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
       VALUES ($1, 'User', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
      [id],
    );
  }
  await db.pool.query(
    `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at)
     VALUES ($1, 'Schema Space', 'household', $2, now(), now())`,
    [SPACE, VIEWER],
  );
  await db.pool.query(
    `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
     VALUES (gen_random_uuid()::varchar, $1, $2, 'owner', 'active', now(), now())`,
    [SPACE, VIEWER],
  );
  await db.pool.query(
    `INSERT INTO source_connectors (id, connector_key, display_name, connector_type, ingestion_mode, status, capabilities_json, created_at, updated_at)
     VALUES ($1, 'test-schema', 'Test connector', 'external_url', 'manual', 'active', '{}'::jsonb, now(), now())`,
    [CONNECTOR],
  );
  await db.pool.query(
    `INSERT INTO source_providers (id, provider_key, display_name, provider_kind, category, status, capabilities_json, created_at, updated_at)
     VALUES ($1, 'test-schema', 'Test provider', 'generic', 'test', 'active', '{}'::jsonb, now(), now())`,
    [CONNECTOR],
  );
  await db.pool.query(
    `INSERT INTO source_provider_connectors (id, provider_id, connector_id, status, priority, capabilities_json, created_at, updated_at)
     VALUES ($1,$1,$1,'active',0,'{}'::jsonb,now(),now())`,
    [CONNECTOR],
  );
  const consent = {
    schema_version: 1, owner_user_id: OTHER, allowed_reader_user_ids: [], allowed_agent_ids: [],
    allow_space_admins: false, allow_local_provider_egress: true, allow_external_model_egress: true,
  };
  await db.pool.query(
    `INSERT INTO source_connections (
       id, space_id, provider_connector_id, owner_user_id, name, status, capture_policy, trust_level,
       topic_hints_json, consent_json, policy_json, config_json, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, 'Denied source', 'active', 'reference_only', 'normal',
       '[]'::jsonb, $5::jsonb, '{"schema_version":1,"source_egress_class":"external_provider_allowed"}'::jsonb, '{}'::jsonb, now(), now())`,
    [CONNECTION, SPACE, CONNECTOR, OTHER, JSON.stringify(consent)],
  );
});

describe("object-schema suggestion scan Source gate (real Postgres)", () => {
  it("counts a usage row only when the viewer reads its whole lineage, through a Note drawn from an Artifact", async () => {
    if (!db.available) return;
    // The Artifact names the denied Source; the Note was drawn from it, and the item from the Note.
    await db.pool.query(
      `INSERT INTO artifacts (id, space_id, artifact_type, title, content, mime_type, export_formats_json, created_at, updated_at, metadata_json, visibility, owner_user_id)
       VALUES ('artifact-denied', $1, 'test_artifact', 'Denied report', 'Body', 'text/plain', '[]'::jsonb, now(), now(), $2::jsonb, 'space_shared', $3)`,
      [SPACE, JSON.stringify({ source_connection_ids: [CONNECTION] }), OTHER],
    );
    await db.pool.query(
      `WITH obj AS (
         INSERT INTO space_objects (id, space_id, object_type, title, summary, visibility, owner_user_id, created_by_user_id, created_at, updated_at)
         VALUES ('note-drawn', $1, 'note', 'Drawn note', 'Drawn', 'space_shared', $2, $2, now(), now())
       )
       INSERT INTO notes (object_id, space_id, content_json, content_format, content_schema_version, plain_text)
       VALUES ('note-drawn', $1, '{}'::jsonb, 'markdown', 1, 'Drawn')`,
      [SPACE, VIEWER],
    );
    await writeProvenanceLinks(db.pool, { spaceId: SPACE, targetType: "note", targetId: "note-drawn", entries: [{ source_type: "artifact", source_id: "artifact-denied", evidence_json: {} }] });
    for (const id of ["item-direct", "item-drawn"]) {
      await insertKnowledgeItem(db.pool, { id, spaceId: SPACE, title: id, content: "Steps.", knowledgeKind: "procedure", ownerUserId: VIEWER, createdByUserId: VIEWER });
    }
    await writeProvenanceLinks(db.pool, { spaceId: SPACE, targetType: "knowledge", targetId: "item-drawn", entries: [{ source_type: "note", source_id: "note-drawn", evidence_json: {} }] });

    const usage = async () => {
      const report = await scanObjectSchemaSuggestions(db.pool, {
        spaceId: SPACE, userId: VIEWER,
        request: { base_object_types: ["knowledge_item", "note"], limit: 100, persist_artifact: false, review_scope: "private" },
      });
      const refs = report.findings.flatMap((finding) => finding.evidence_refs.map((ref) => ref.object_id));
      const procedure = report.findings.find((finding) => finding.object_profile === "procedure");
      return { refs, count: Number(procedure?.visible_usage_count ?? 0) };
    };

    // Denied: neither the drawn Note nor the item drawn from it is counted or named.
    const denied = await usage();
    expect(denied.refs).toContain("item-direct");
    expect(denied.refs).not.toContain("item-drawn");
    expect(denied.refs).not.toContain("note-drawn");
    expect(denied.count).toBe(1);

    // Once the viewer reads the Source, both are counted.
    await db.pool.query(
      `UPDATE source_connections SET consent_json = jsonb_set(consent_json, '{allowed_reader_user_ids}', $2::jsonb) WHERE id=$1`,
      [CONNECTION, JSON.stringify([VIEWER])],
    );
    const allowed = await usage();
    expect(allowed.refs).toEqual(expect.arrayContaining(["item-direct", "item-drawn", "note-drawn"]));
    expect(allowed.count).toBe(2);

    // A broken link (the Artifact gone) cannot be verified, so it is not counted either.
    await db.pool.query("DELETE FROM artifacts WHERE id='artifact-denied'");
    const broken = await usage();
    expect(broken.refs).not.toContain("item-drawn");
    expect(broken.count).toBe(1);
  });
});
