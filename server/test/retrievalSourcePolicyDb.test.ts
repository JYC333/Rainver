import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { ContextOpsService } from "../src/modules/contextOps/service.js";
import { RetrievalMaintenanceService } from "../src/modules/retrieval/maintenance/service.js";
import { RetrievalProjectionService } from "../src/modules/retrieval/projectionService.js";
import { RetrievalSearchService } from "../src/modules/retrieval/searchService.js";
import { knowledgeRetrievalRegistry } from "../src/modules/knowledge/retrievalAdapter.js";
import { memoryRetrievalAdapter, memoryRetrievalRegistry } from "../src/modules/memory/retrievalAdapter.js";
import { projectRetrievalAdapter } from "../src/modules/projects/retrievalAdapter.js";
import { insertKnowledgeItem } from "./support/knowledgeFixtures.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { noteCaptureReadableTargets, sourceLineageReadableTargets } from "../src/modules/retrieval/sourcePolicy.js";
import { objectSourceLineage } from "../src/modules/retrieval/objectSourceConnections.js";

// Source read policy over real Postgres:
//   a connector-ingested object lands a provenance_link → source_item →
//   source_connection, so the projection carries source_connection_ids and
//   search fails closed for a non-allowed reader.
//   The maintenance scan applies the same source read policy and never
//   surfaces a source-restricted object to a non-allowed operator.
//   Context Ops drill-down object lists apply the same source read policy.
// Both knowledge items are canonically space_shared, so ONLY the source policy
// differentiates the restricted object — isolating the gate under test.

const SPACE = "11111111-1111-4111-8111-111111111111";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; // source owner — allowed reader
const READER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"; // space member — NOT an allowed reader
const SOURCE = "source-restricted-1";
const CONNECTOR = "connector-1";
const LONG = "This page has more than enough searchable content to clear the thin threshold comfortably here.";


const db = useTestDatabase(import.meta.filename);

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["retrieval_objects", "retrieval_aliases", "retrieval_chunks", "retrieval_edges", "project_public_summary_publications", "projects", "memory_entries", "notes", "claim_sources", "claims", "knowledge_items", "space_object_profiles", "space_objects", "provenance_links", "source_items", "source_connections", "source_provider_connectors", "source_providers", "source_connectors", "users", "spaces"],
    { cascade: true },
  );
  await db.pool.query(`INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'SP', 'personal', now(), now())`, [SPACE]);
  for (const id of [OWNER, READER]) {
    await db.pool.query(`INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1, 'U', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [id]);
  }
  const memberships: Array<[string, string, string]> = [["mem-owner", OWNER, "owner"], ["mem-reader", READER, "member"]];
  for (const [id, user, role] of memberships) {
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'active', now(), now())`,
      [id, SPACE, user, role],
    );
  }
});

async function seedRestrictedAndOpen(): Promise<void> {
  // Restricted source: only OWNER may read (no allowed readers, admins denied).
  await db.pool.query(
    `INSERT INTO source_connectors (id, connector_key, display_name, connector_type, ingestion_mode, status, capabilities_json, created_at, updated_at)
     VALUES ($1, 'rss', 'RSS', 'external_feed', 'pull', 'active', '{}'::jsonb, now(), now())`,
    [CONNECTOR],
  );
  await db.pool.query(
    `INSERT INTO source_providers (id, provider_key, display_name, provider_kind, category, status, capabilities_json, created_at, updated_at)
     VALUES ($1, 'test-rss', 'RSS', 'generic', 'test', 'active', '{}'::jsonb, now(), now())`,
    [CONNECTOR],
  );
  await db.pool.query(
    `INSERT INTO source_provider_connectors (id, provider_id, connector_id, status, priority, capabilities_json, created_at, updated_at)
     VALUES ($1,$1,$1,'active',0,'{}'::jsonb,now(),now())`,
    [CONNECTOR],
  );
  await db.pool.query(
    `INSERT INTO source_connections (
       id, space_id, provider_connector_id, owner_user_id, name, status,
       capture_policy, trust_level, consent_json, policy_json, config_json, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, 'Private feed', 'active',
       'extract_text', 'normal', $5::jsonb, $6::jsonb, '{}'::jsonb, now(), now()
     )`,
    [
      SOURCE, SPACE, CONNECTOR, OWNER,
      JSON.stringify({
        schema_version: 1,
        owner_user_id: OWNER,
        allowed_reader_user_ids: [],
        allowed_agent_ids: [],
        allow_space_admins: false,
        allow_local_provider_egress: true,
        allow_external_model_egress: false,
      }),
      JSON.stringify({ schema_version: 1, source_egress_class: "local_provider_allowed" }),
    ],
  );

  await db.pool.query(
    `INSERT INTO space_object_profiles (
       id, space_id, key, label, base_object_type, status, created_at, updated_at
     ) VALUES
       ('kind-concept', $1, 'concept', 'Concept', 'knowledge_item', 'active', now(), now()),
       ('kind-decision', $1, 'decision', 'Decision', 'knowledge_item', 'active', now(), now())`,
    [SPACE],
  );

  await insertKnowledgeItem(db.pool, {
    id: "restricted-doc",
    spaceId: SPACE,
    title: "Alpha Restricted",
    content: `Restricted alpha. ${LONG}`,
    slug: "restricted-doc",
    knowledgeKind: "concept",
  });
  await insertKnowledgeItem(db.pool, {
    id: "open-doc",
    spaceId: SPACE,
    title: "Alpha Open",
    content: `Open alpha. ${LONG}`,
    slug: "open-doc",
    knowledgeKind: "decision",
  });

  // Connector linkage: source_item carries the connection id; a provenance_link
  // ties the knowledge object to it (source_type = source_item).
  await db.pool.query(
    `INSERT INTO source_items (
       id, space_id, owner_user_id, visibility, connection_id, item_type, title, first_seen_at, last_seen_at,
       content_state, retention_policy, created_at, updated_at
     ) VALUES (
       $1, $2, $3, 'space_shared', $4, 'feed_entry', 'Restricted alpha', now(), now(),
       'content_saved', 'full_text', now(), now()
     )`,
    [SOURCE, SPACE, OWNER, SOURCE],
  );
  await db.pool.query(
    `INSERT INTO provenance_links (id, space_id, target_type, target_id, source_type, source_id, source_trust, created_at)
     VALUES ($1, $2, 'knowledge', 'restricted-doc', 'source_item', $3, 'trusted_external', now())`,
    ["prov-1", SPACE, SOURCE],
  );

  await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);
}

describe("Retrieval source policy closure (real Postgres)", () => {
  it("G4: projects source_connection_ids from the connector provenance chain", async () => {
    if (!db.available) return;
    await seedRestrictedAndOpen();
    const row = await db.pool.query<{ source_connection_ids_json: unknown }>(
      `SELECT source_connection_ids_json FROM retrieval_objects WHERE space_id = $1 AND object_id = 'restricted-doc'`,
      [SPACE],
    );
    expect(row.rows[0]?.source_connection_ids_json).toEqual([SOURCE]);
  });

  it("G4: search fails closed for a non-allowed reader and open for the owner", async () => {
    if (!db.available) return;
    await seedRestrictedAndOpen();
    const service = new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry);

    const ownerResults = await service.search({ spaceId: SPACE, viewerUserId: OWNER, query: "alpha" });
    expect(ownerResults.items.map((i) => i.object_id).sort()).toEqual(["open-doc", "restricted-doc"]);

    const readerResults = await service.search({ spaceId: SPACE, viewerUserId: READER, query: "alpha", includeTrace: true });
    const readerIds = readerResults.items.map((i) => i.object_id);
    expect(readerIds).toContain("open-doc");
    expect(readerIds).not.toContain("restricted-doc");
    expect(JSON.stringify(readerResults.trace)).not.toContain("source_policy_denied");
  });

  it("requires personal Source consent when releasing a shared derivative without oversight", async () => {
    await seedRestrictedAndOpen();
    await db.pool.query("UPDATE space_memberships SET role='admin' WHERE space_id=$1 AND user_id=$2", [SPACE, READER]);
    await db.pool.query(`UPDATE source_connections SET consent_json=consent_json||'{"allow_space_admins":true}'::jsonb WHERE id=$1`, [SOURCE]);
    const service = new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry);
    const viewer = { spaceId: SPACE, viewerUserId: READER };
    const refs = [{ object_type: "knowledge_item" as const, object_id: "restricted-doc" }];
    const own = { includeOversight: false };
    const released = new Set(["knowledge_item:restricted-doc"]);

    expect(await service.revalidateForRelease(viewer, refs, null)).toEqual(released);
    expect(await service.revalidateCanonicalForRelease(viewer, refs)).toEqual(released);
    expect(await service.revalidateForRelease(viewer, refs, null, own)).toEqual(new Set());
    expect(await service.revalidateCanonicalForRelease(viewer, refs, own)).toEqual(new Set());
    expect(await service.revalidateCanonicalForRelease({ ...viewer, viewerUserId: OWNER }, refs, own)).toEqual(released);

    await db.pool.query("UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allowed_reader_user_ids}',to_jsonb(ARRAY[$2::text])) WHERE id=$1", [SOURCE, READER]);
    expect(await service.revalidateForRelease(viewer, refs, null, own)).toEqual(released);
    expect(await service.revalidateCanonicalForRelease(viewer, refs, own)).toEqual(released);
  });

  it("G4: judges an indexed claim by its live Source lineage, not the projection written before the lineage changed", async () => {
    if (!db.available) return;
    await seedRestrictedAndOpen();
    // A shared claim cites the open item as evidence: it is indexed with no Source connection.
    await db.pool.query(
      `INSERT INTO space_objects (id,space_id,object_type,title,visibility,owner_user_id,created_by_user_id,created_at,updated_at)
       VALUES ('claim-1',$1,'claim','Alpha claim','space_shared',$2,$2,now(),now())`, [SPACE, OWNER],
    );
    await db.pool.query(
      `INSERT INTO claims (object_id,space_id,status,subject_text,claim_kind,claim_text,normalized_claim_hash,confidence,confidence_method,resolution_state,metadata_json)
       VALUES ('claim-1',$1,'active','Alpha','fact',$2,md5($2::text),0.5,'human_confirmed','unreviewed','{}'::jsonb)`, [SPACE, `Alpha claim text. ${LONG}`],
    );
    const cite = (id: string, object: string) => db.pool.query(
      `INSERT INTO claim_sources (id,space_id,claim_id,source_object_id,quote_excerpt,evidence_role,created_by_user_id,created_at)
       VALUES ($1,$2,'claim-1',$3,'Quote','supports',$4,now())`, [id, SPACE, object, OWNER],
    );
    await cite("evidence-open", "open-doc");
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);
    const projected = async () => (await db.pool.query<{ ids: unknown }>(
      "SELECT source_connection_ids_json AS ids FROM retrieval_objects WHERE space_id=$1 AND object_id='claim-1'", [SPACE],
    )).rows[0]?.ids;
    expect(await projected()).toEqual([]);
    const reranked: Array<{ objectId: string; sourceConnectionIds?: string[] }> = [];
    const service = new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, {
      reranker: { rerank: async (_space, _viewer, _query, candidates) => { reranked.push(...candidates); return null; } },
    });
    const claim = (response: { items: Array<{ object_id: string; source_refs?: unknown }> }) => response.items.find(item => item.object_id === "claim-1");
    expect(claim(await service.search({ spaceId: SPACE, viewerUserId: READER, query: "alpha claim" }))).toBeDefined();

    // Its evidence now also cites the restricted item's Knowledge object; the projection is not rewritten.
    await cite("evidence-restricted", "restricted-doc");
    expect(await projected()).toEqual([]);
    // The reader no longer finds it, by lexical search, rerank or create safety; the owner does, delivered and
    // reranked with the restricted connection it now carries.
    for (const mode of ["lexical", "hybrid_rerank"] as const) {
      expect(claim(await service.search({ spaceId: SPACE, viewerUserId: READER, query: "alpha claim", mode })), mode).toBeUndefined();
    }
    expect(reranked.filter(candidate => candidate.objectId === "claim-1")).toEqual([]);
    const owner = claim(await service.search({ spaceId: SPACE, viewerUserId: OWNER, query: "alpha claim", mode: "hybrid_rerank" }));
    expect(owner).toMatchObject({ source_refs: [{ source_connection_id: SOURCE }] });
    expect(reranked.find(candidate => candidate.objectId === "claim-1")).toMatchObject({ sourceConnectionIds: [SOURCE] });
    // Before it changes back, a cited item whose provenance link is broken leaves the claim unverifiable for everyone.
    await db.pool.query("UPDATE provenance_links SET source_id='missing-item' WHERE id='prov-1'");
    expect(claim(await service.search({ spaceId: SPACE, viewerUserId: OWNER, query: "alpha claim" }))).toBeUndefined();
    // So does a link of a type no writer records, even one an object inherits by name.
    for (const type of ["knowledge", "constructor"]) {
      await db.pool.query("UPDATE provenance_links SET source_id=$2, source_type=$1 WHERE id='prov-1'", [type, SOURCE]);
      expect(claim(await service.search({ spaceId: SPACE, viewerUserId: OWNER, query: "alpha claim" })), type).toBeUndefined();
    }
  });

  /**
   * A pool whose claim-text read (`revalidateKnowledgeRows`) runs `between` right after it returns — on a
   * connection of its own, committed — before the caller reads anything else: a concurrent edit landing in
   * the window between a claim's text and its evidence.
   */
  function racingPool(between: () => Promise<void>,
    trigger = (sql: string) => sql.includes("c.claim_text") && sql.includes("FROM claims c")) {
    let fired = false;
    const intercept = <T extends { query: (...args: never[]) => Promise<unknown> }>(target: T): T => new Proxy(target, {
      get(object, key, receiver) {
        const value = Reflect.get(object, key, receiver);
        if (key === "query") {
          return async (...args: unknown[]) => {
            const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(object, args);
            if (!fired && typeof args[0] === "string" && trigger(args[0])) {
              fired = true;
              await between();
            }
            return result;
          };
        }
        if (key === "connect") {
          return async () => intercept(await (value as () => Promise<T>).apply(object));
        }
        return typeof value === "function" ? value.bind(object) : value;
      },
    });
    return { pool: intercept(db.pool), fired: () => fired };
  }

  async function seedClaim(text: string, evidenceObject: string): Promise<void> {
    await db.pool.query(
      `INSERT INTO space_objects (id,space_id,object_type,title,visibility,owner_user_id,created_by_user_id,created_at,updated_at)
       VALUES ('claim-1',$1,'claim','Alpha claim','space_shared',$2,$2,now(),now())`, [SPACE, OWNER],
    );
    await db.pool.query(
      `INSERT INTO claims (object_id,space_id,status,subject_text,claim_kind,claim_text,normalized_claim_hash,confidence,confidence_method,resolution_state,metadata_json)
       VALUES ('claim-1',$1,'active','Alpha','fact',$2,md5($2::text),0.5,'human_confirmed','unreviewed','{}'::jsonb)`, [SPACE, text],
    );
    await db.pool.query(
      `INSERT INTO claim_sources (id,space_id,claim_id,source_object_id,quote_excerpt,evidence_role,created_by_user_id,created_at)
       VALUES ('evidence-1',$1,'claim-1',$2,'Quote','supports',$3,now())`, [SPACE, evidenceObject, OWNER],
    );
  }

  /** The claim applier's edit: the claim row first, then its evidence replaced, in one transaction. */
  async function replaceClaim(text: string, evidenceObject: string): Promise<void> {
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE space_objects SET updated_at=now() WHERE id='claim-1'");
      await client.query("UPDATE claims SET claim_text=$1, normalized_claim_hash=md5($1::text) WHERE object_id='claim-1'", [text]);
      await client.query("DELETE FROM claim_sources WHERE claim_id='claim-1'");
      await client.query(
        `INSERT INTO claim_sources (id,space_id,claim_id,source_object_id,quote_excerpt,evidence_role,created_by_user_id,created_at)
         VALUES ($1,$2,'claim-1',$3,'Quote','supports',$4,now())`, [randomUUID(), SPACE, evidenceObject, OWNER],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  it("G4: reads a claim's text and its evidence lineage from one snapshot, so an edit committed between them never pairs old text with new Sources", async () => {
    if (!db.available) return;
    await seedRestrictedAndOpen();
    // The claim's text restates the restricted item; the edit replaces both with open text and open evidence.
    await seedClaim(`SECRET alpha claim. ${LONG}`, "restricted-doc");
    const race = racingPool(() => replaceClaim(`Open alpha claim. ${LONG}`, "open-doc"));
    const revalidated = await knowledgeRetrievalRegistry.adapterFor("claim")!.revalidateMany!(race.pool as never, SPACE, "claim", ["claim-1"], READER);
    expect(race.fired()).toBe(true);
    // The snapshot the text came from: the restricted lineage it had then, never the open one committed after.
    expect(revalidated.get("claim-1")).toMatchObject({ text: expect.stringContaining("SECRET"), sourceConnectionIds: [SOURCE] });
    // Through search, the reader therefore never receives the old text, in the window or after it.
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);
    await db.pool.query("DELETE FROM claim_sources WHERE claim_id='claim-1'");
    await db.pool.query("UPDATE claims SET claim_text=$1 WHERE object_id='claim-1'", [`SECRET alpha claim. ${LONG}`]);
    await db.pool.query(
      `INSERT INTO claim_sources (id,space_id,claim_id,source_object_id,quote_excerpt,evidence_role,created_by_user_id,created_at)
       VALUES ('evidence-again',$1,'claim-1','restricted-doc','Quote','supports',$2,now())`, [SPACE, OWNER],
    );
    const searchRace = racingPool(() => replaceClaim(`Open alpha claim. ${LONG}`, "open-doc"));
    const found = (await new RetrievalSearchService(searchRace.pool as never, knowledgeRetrievalRegistry)
      .search({ spaceId: SPACE, viewerUserId: READER, query: "alpha claim" })).items.find(item => item.object_id === "claim-1");
    expect(searchRace.fired()).toBe(true);
    expect(JSON.stringify(found ?? null)).not.toContain("SECRET");
  });

  it("G4: sends the reranker only candidates that still read the same, rechecked live just before the send", async () => {
    if (!db.available) return;
    await seedRestrictedAndOpen();
    await seedClaim(`Open alpha claim. ${LONG}`, "open-doc");
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);
    const reranked: Array<{ objectId: string; text: string | null }> = [];
    const reranker = { rerank: async (_space: string, _viewer: string, _query: string, candidates: Array<{ objectId: string; text: string | null }>) => { reranked.push(...candidates); return null; } };
    // Unchanged: sent.
    await new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, { reranker: reranker as never })
      .search({ spaceId: SPACE, viewerUserId: READER, query: "alpha claim", mode: "hybrid_rerank" });
    expect(reranked.map(candidate => candidate.objectId)).toContain("claim-1");
    // Replaced by restricted text and evidence after the search revalidated it and before the send: not sent.
    reranked.length = 0;
    const race = racingPool(() => replaceClaim(`SECRET alpha claim. ${LONG}`, "restricted-doc"));
    await new RetrievalSearchService(race.pool as never, knowledgeRetrievalRegistry, { reranker: reranker as never })
      .search({ spaceId: SPACE, viewerUserId: READER, query: "alpha claim", mode: "hybrid_rerank" });
    expect(race.fired()).toBe(true);
    expect(reranked.map(candidate => candidate.objectId)).not.toContain("claim-1");
    expect(JSON.stringify(reranked)).not.toContain("SECRET");
    // Revised and still readable in that window: the text revalidated before is no longer the claim's, so not sent.
    await replaceClaim(`Open alpha claim. ${LONG}`, "open-doc");
    reranked.length = 0;
    const revision = racingPool(() => replaceClaim(`Revised alpha claim. ${LONG}`, "open-doc"));
    await new RetrievalSearchService(revision.pool as never, knowledgeRetrievalRegistry, { reranker: reranker as never })
      .search({ spaceId: SPACE, viewerUserId: READER, query: "alpha claim", mode: "hybrid_rerank" });
    expect(revision.fired()).toBe(true);
    expect(reranked.map(candidate => candidate.objectId)).not.toContain("claim-1");
  });

  it("G4: Memory and Project summary revalidation returns the live Source lineage, so a stale projection never decides", async () => {
    if (!db.available) return;
    await seedRestrictedAndOpen();
    await db.pool.query(
      `INSERT INTO memory_entries (id,space_id,scope_type,memory_type,status,visibility,access_level,sensitivity_level,confidence,importance,version,access_count,title,content,owner_user_id,created_at,updated_at)
       VALUES ('mem-1',$1,'user','fact','active','space_shared','full','normal',1,0.5,1,0,'Alpha memory',$2,NULL,now(),now())`,
      [SPACE, `Alpha memory text. ${LONG}`],
    );
    await new RetrievalProjectionService(db.pool, memoryRetrievalRegistry).reindexAll(SPACE);
    const memory = () => memoryRetrievalAdapter.revalidateMany!(db.pool, SPACE, "memory_entry", ["mem-1"], READER);
    expect((await memory()).get("mem-1")).toMatchObject({ sourceConnectionIds: [] });
    const search = new RetrievalSearchService(db.pool, memoryRetrievalRegistry);
    const found = async (viewer: string) => (await search.search({ spaceId: SPACE, viewerUserId: viewer, query: "alpha memory" })).items
      .some(item => item.object_id === "mem-1");
    expect(await found(READER)).toBe(true);
    // Derived from the restricted item since it was indexed: judged by that, the projection not rewritten.
    await db.pool.query(
      `INSERT INTO provenance_links (id,space_id,target_type,target_id,source_type,source_id,source_trust,created_at)
       VALUES ('prov-mem',$1,'memory','mem-1','source_item',$2,'trusted_external',now())`, [SPACE, SOURCE]);
    expect((await memory()).get("mem-1")).toMatchObject({ sourceConnectionIds: [SOURCE] });
    expect(await found(READER)).toBe(false);
    expect(await found(OWNER)).toBe(true);
    // A provenance edge of a type the lineage does not know cannot be verified: dropped for everyone.
    await db.pool.query("UPDATE provenance_links SET source_type='unrecognized_edge' WHERE id='prov-mem'");
    expect((await memory()).has("mem-1")).toBe(false);
    expect(await found(OWNER)).toBe(false);

    await db.pool.query(
      `INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ('project-1',$1,$2,'Alpha project','active',now(),now())`,
      [SPACE, OWNER],
    );
    const publish = (refs: unknown) => db.pool.query(
      `INSERT INTO project_public_summary_publications (id,space_id,project_id,summary_text,topics_json,highlights_json,source_refs_json,redaction_version,source_draft_version,published_by_user_id,published_at)
       VALUES ($1,$2,'project-1','Alpha summary','[]'::jsonb,'[]'::jsonb,$3::jsonb,'project_public_summary.v1',1,$4,now())
       ON CONFLICT (project_id) DO UPDATE SET source_refs_json=EXCLUDED.source_refs_json`,
      [randomUUID(), SPACE, JSON.stringify(refs), OWNER],
    );
    const summary = () => projectRetrievalAdapter.revalidateMany!(db.pool, SPACE, "project_public_summary", ["project-1"], READER);
    await publish([]);
    expect((await summary()).get("project-1")).toMatchObject({ sourceConnectionIds: [], text: expect.stringContaining("Alpha summary") });
    await publish([{ source_type: "source_connection", source_id: SOURCE }]);
    expect((await summary()).get("project-1")).toMatchObject({ sourceConnectionIds: [SOURCE] });
  });

  it("a batch of roots past the node bound together is split: only a root past it alone stays unverifiable", async () => {
    // Three summaries citing 900 connections each (2,703 nodes together, past
    // the 2,000 bound) and one citing 2,100 on its own.
    const cited: Record<string, number> = { "project-a": 900, "project-b": 900, "project-c": 900, "project-big": 2100 };
    for (const [project, count] of Object.entries(cited)) {
      await db.pool.query(
        `INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$1,'active',now(),now())`,
        [project, SPACE, OWNER],
      );
      const refs = Array.from({ length: count }, (_, i) => ({ source_type: "source_connection", source_id: `${project}-conn-${i}` }));
      await db.pool.query(
        `INSERT INTO project_public_summary_publications (id,space_id,project_id,summary_text,topics_json,highlights_json,source_refs_json,redaction_version,source_draft_version,published_by_user_id,published_at)
         VALUES ($1,$2,$3,'Summary','[]'::jsonb,'[]'::jsonb,$4::jsonb,'project_public_summary.v1',1,$5,now())`,
        [randomUUID(), SPACE, project, JSON.stringify(refs), OWNER],
      );
    }
    const lineage = await objectSourceLineage(db.pool, SPACE, Object.keys(cited).map(id => ({ resource_type: "project_public_summary", id })));
    for (const project of ["project-a", "project-b", "project-c"]) {
      expect(lineage.get(`project_public_summary:${project}`)?.connections).toHaveLength(900);
    }
    expect(lineage.get("project_public_summary:project-big")).toBeNull();
  });

  it("G4: a body-searched list reads its candidates, lineage, total and page in one snapshot", async () => {
    if (!db.available) return;
    await seedRestrictedAndOpen();
    // The restricted item's body does not match yet; an edit commits right after the body candidates are read.
    await db.pool.query("UPDATE knowledge_items SET content='Restricted text.', plain_text='Restricted text.' WHERE object_id='restricted-doc'");
    const race = racingPool(
      () => db.pool.query("UPDATE knowledge_items SET content='zebra body', plain_text='zebra body' WHERE object_id='restricted-doc'").then(() => undefined),
      sql => sql.includes("IS NOT TRUE AND") && sql.includes("ki.object_id AS id"),
    );
    const listed = await new PgKnowledgeRepository(race.pool as never).listItems({ spaceId: SPACE, userId: READER }, {
      knowledgeKind: null, status: null, visibility: null, projectId: null, projectFolderId: null, q: "zebra", limit: 10, offset: 0,
    });
    expect(race.fired()).toBe(true);
    // The snapshot the candidates came from: no match, so neither the page nor the count moves.
    expect(listed).toMatchObject({ total: 0, items: [] });
    // Read again, the restricted body is a candidate, denied by its lineage.
    await expect(new PgKnowledgeRepository(db.pool).listItems({ spaceId: SPACE, userId: READER }, {
      knowledgeKind: null, status: null, visibility: null, projectId: null, projectFolderId: null, q: "zebra", limit: 10, offset: 0,
    })).resolves.toMatchObject({ total: 0 });
    await expect(new PgKnowledgeRepository(db.pool).listItems({ spaceId: SPACE, userId: OWNER }, {
      knowledgeKind: null, status: null, visibility: null, projectId: null, projectFolderId: null, q: "zebra", limit: 10, offset: 0,
    })).resolves.toMatchObject({ total: 1 });
  });

  it("G4: a body search with more candidates than one lineage batch keeps every readable match, total and pages intact", async () => {
    if (!db.available) return;
    await seedRestrictedAndOpen();
    // 2,100 shared items match by body alone, none with a Source; the restricted item matches too.
    await db.pool.query(
      `WITH objects AS (
         INSERT INTO space_objects (id,space_id,object_type,title,summary,visibility,created_at,updated_at)
         SELECT 'bulk-' || lpad(n::text, 5, '0'), $1, 'knowledge_item', 'Bulk ' || n, NULL, 'space_shared',
                now() - n * interval '1 second', now() - n * interval '1 second'
           FROM generate_series(1, 2100) n RETURNING id
       )
       INSERT INTO knowledge_items (object_id,space_id,status,root_item_id,knowledge_kind,aliases_json,content,content_format,content_schema_version,plain_text,verification_status,reflection_status,tags_json,version)
       SELECT id, $1, 'active', id, 'concept', '[]'::jsonb, 'quokka body', 'markdown', 1, 'quokka body', 'unverified', 'unreviewed', '[]'::jsonb, 1 FROM objects`,
      [SPACE],
    );
    await db.pool.query("UPDATE knowledge_items SET content='quokka secret', plain_text='quokka secret' WHERE object_id='restricted-doc'");
    const list = (userId: string, offset: number) => new PgKnowledgeRepository(db.pool).listItems({ spaceId: SPACE, userId }, {
      knowledgeKind: null, status: null, visibility: null, projectId: null, projectFolderId: null, q: "quokka", limit: 50, offset,
    }) as Promise<{ total: number; items: Array<{ id: string }> }>;
    const first = await list(READER, 0);
    expect(first.total).toBe(2100);
    expect(first.items.map(item => item.id).slice(0, 2)).toEqual(["bulk-00001", "bulk-00002"]);
    const last = await list(READER, 2050);
    expect(last.items.map(item => item.id).at(-1)).toBe("bulk-02100");
    expect(last.items).toHaveLength(50);
    expect((await list(OWNER, 0)).total).toBe(2101);
  });

  it("G4: a Note derived from a Note is read only while its whole chain's Sources are, not only its direct provenance", async () => {
    if (!db.available) return;
    await seedRestrictedAndOpen();
    for (const id of ["note-a", "note-b"]) {
      await db.pool.query(
        `INSERT INTO space_objects (id,space_id,object_type,title,visibility,owner_user_id,created_by_user_id,created_at,updated_at)
         VALUES ($1,$2,'note',$1,'space_shared',$3,$3,now(),now())`, [id, SPACE, OWNER]);
      await db.pool.query(
        `INSERT INTO notes (object_id,space_id,content_json,content_format,content_schema_version,plain_text,version,content_hash,status)
         VALUES ($1,$2,'{}'::jsonb,'markdown',1,'Derived text',1,'seed','active')`, [id, SPACE]);
    }
    // Note A captured the restricted item; Note B was derived from Note A, with no Source of its own.
    await db.pool.query(
      `INSERT INTO provenance_links (id,space_id,target_type,target_id,source_type,source_id,source_trust,created_at)
       VALUES ('prov-a',$1,'note','note-a','source_item',$2,'trusted_external',now()),
              ('prov-b',$1,'note','note-b','note','note-a','user_confirmed',now())`, [SPACE, SOURCE]);
    const readable = (viewerUserId: string) => sourceLineageReadableTargets(db.pool, SPACE, "note", ["note-a", "note-b"], { viewerUserId });
    expect([...await readable(READER)]).toEqual([]);
    expect([...await readable(OWNER)].sort()).toEqual(["note-a", "note-b"]);
    const repository = new PgKnowledgeRepository(db.pool);
    await expect(repository.getNote({ spaceId: SPACE, userId: READER }, "note-b", { logRead: false })).resolves.toBeNull();
    await expect(repository.getNote({ spaceId: SPACE, userId: OWNER }, "note-b", { logRead: false })).resolves.toMatchObject({ id: "note-b" });
    // The direct capture gate alone sees no Source on Note B.
    expect([...await noteCaptureReadableTargets(db.pool, SPACE, "note", ["note-b"], { viewerUserId: READER })]).toEqual(["note-b"]);

    // Note B's body matches a search, and one of its blocks links to Note C: neither lets the reader learn of it.
    await db.pool.query(
      `INSERT INTO space_objects (id,space_id,object_type,title,visibility,owner_user_id,created_by_user_id,created_at,updated_at)
       VALUES ('note-c',$1,'note','note-c','space_shared',$2,$2,now(),now())`, [SPACE, OWNER]);
    await db.pool.query(
      `INSERT INTO notes (object_id,space_id,content_json,content_format,content_schema_version,plain_text,version,content_hash,status)
       VALUES ('note-c',$1,'{}'::jsonb,'markdown',1,'Target',1,'seed','active')`, [SPACE]);
    const linking = { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "block-1" }, content: [{
      type: "text", text: "okapi derived detail", marks: [{ type: "link", attrs: { href: `/spaces/${SPACE}/knowledge/notes/note-c` } }],
    }] }] };
    await db.pool.query("UPDATE notes SET content_json=$2::jsonb, plain_text='okapi derived detail' WHERE object_id=$1", ["note-b", JSON.stringify(linking)]);
    const notes = async (userId: string) => (await repository.listNotes({ spaceId: SPACE, userId }, {
      collectionId: null, collectionIds: null, projectId: null, status: "active", q: "okapi", limit: 10, offset: 0,
    } as never)) as { total: number };
    expect((await notes(READER)).total).toBe(0);
    expect((await notes(OWNER)).total).toBe(1);
    const backlinks = async (userId: string) => JSON.stringify(await repository.noteBlockBacklinks({ spaceId: SPACE, userId }, "note-c"));
    expect(await backlinks(READER)).not.toContain("note-b");
    expect(await backlinks(OWNER)).toContain("note-b");
  });

  it("G2: object_profile filters do not reveal source-restricted kind distributions", async () => {
    if (!db.available) return;
    await seedRestrictedAndOpen();
    const service = new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry);

    const ownerConcept = await service.search({
      spaceId: SPACE,
      viewerUserId: OWNER,
      query: "alpha",
      objectTypes: ["knowledge_item"],
      objectProfiles: ["concept"],
      includeTrace: true,
    });
    expect(ownerConcept.items).toHaveLength(1);
    expect(ownerConcept.items[0]).toMatchObject({
      object_id: "restricted-doc",
      object_profile: "concept",
      object_profile_label: "Concept",
    });

    const readerConcept = await service.search({
      spaceId: SPACE,
      viewerUserId: READER,
      query: "alpha",
      objectTypes: ["knowledge_item"],
      objectProfiles: ["concept"],
      includeTrace: true,
    });
    expect(readerConcept.items).toHaveLength(0);
    const serializedTrace = JSON.stringify(readerConcept.trace);
    expect(serializedTrace).not.toContain("concept");
    expect(serializedTrace).not.toContain("restricted-doc");
    expect(serializedTrace).not.toContain("Alpha Restricted");
    expect(serializedTrace).not.toContain("source_policy_denied");
  });

  it("G1: maintenance scan hides the source-restricted object from a non-allowed operator", async () => {
    if (!db.available) return;
    await seedRestrictedAndOpen();
    const service = new RetrievalMaintenanceService(db.pool, knowledgeRetrievalRegistry);

    const ownerReport = await service.scan(SPACE, OWNER);
    const ownerIds = ownerReport.findings.flatMap((f) => f.objects.map((o) => o.object_id));
    expect(ownerIds).toContain("restricted-doc"); // owner is an allowed reader

    const readerReport = await service.scan(SPACE, READER);
    const readerIds = readerReport.findings.flatMap((f) => f.objects.map((o) => o.object_id));
    expect(readerIds).toContain("open-doc");
    expect(readerIds).not.toContain("restricted-doc"); // source-restricted ⇒ never surfaced
  });

  it("G5: Context Ops drill-down hides the source-restricted object from a non-allowed operator", async () => {
    if (!db.available) return;
    await seedRestrictedAndOpen();
    const service = new ContextOpsService(db.pool);

    const ownerDrilldown = await service.getDrilldown({
      spaceId: SPACE,
      userId: OWNER,
      section: "embedding_backlog",
      limit: 10,
      registry: knowledgeRetrievalRegistry,
      includeAllSources: false,
      now: new Date("2026-06-25T12:00:00.000Z"),
    });
    const ownerIds = ownerDrilldown.objects.map((object) => object.object_id);
    expect(ownerIds).toContain("restricted-doc");

    const readerDrilldown = await service.getDrilldown({
      spaceId: SPACE,
      userId: READER,
      section: "embedding_backlog",
      limit: 10,
      registry: knowledgeRetrievalRegistry,
      includeAllSources: false,
      now: new Date("2026-06-25T12:00:00.000Z"),
    });
    const readerIds = readerDrilldown.objects.map((object) => object.object_id);
    expect(readerIds).toContain("open-doc");
    expect(readerIds).not.toContain("restricted-doc");
  });
});
