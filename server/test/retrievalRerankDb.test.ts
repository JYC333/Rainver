import { join } from "node:path";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { RetrievalProjectionService } from "../src/modules/retrieval/projectionService.js";
import { RetrievalSearchService } from "../src/modules/retrieval/searchService.js";
import { RetrievalRegistry } from "../src/modules/retrieval/registry.js";
import { DEFAULT_RERANK_CONFIG, type RerankCandidate, type RerankScore, type Reranker } from "../src/modules/retrieval/reranker.js";
import { knowledgeRetrievalRegistry } from "../src/modules/knowledge/retrievalAdapter.js";
import type { RetrievalObjectType } from "@rainver/protocol";
import { runRecallCases, type RecallCase } from "./support/retrievalEval.js";
import { insertKnowledgeItem } from "./support/knowledgeFixtures.js";

// The reranker is a post-fusion, post-revalidate LLM stage. These tests use a
// deterministic in-process fake reranker (no provider) to prove three things on
// real Postgres:
//   1. it reorders the visible results,
//   2. it ONLY ever sees already-revalidated candidates (a private object that
//      matched the projection is never sent to the reranker), and
//   3. it degrades to the fused order when it returns null,
// plus that a sensible reranker does not regress the golden recall@k eval.

const SPACE = "11111111-1111-4111-8111-111111111111";
const VIEWER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const K = 5;

interface KnowledgeDoc {
  id: string;
  title: string;
  content: string;
  slug: string;
  aliases: string[];
}

const knowledgeFixture = JSON.parse(
  readFileSync(join(process.cwd(), "test/fixtures/retrieval_eval/knowledge.json"), "utf8"),
) as { docs: KnowledgeDoc[]; cases: RecallCase[] };

/** Reranker that scores by a fixed objectId preference (drives a known order). */
function preferenceReranker(preference: Record<string, number>): Reranker {
  return {
    async rerank(_spaceId, _viewerUserId, _query, candidates) {
      return candidates.map((c) => ({
        objectType: c.objectType,
        objectId: c.objectId,
        score: preference[c.objectId] ?? 0,
      }));
    },
  };
}

/** Reranker that records every candidate it is asked to score, then no-ops. */
function capturingReranker(sink: RerankCandidate[]): Reranker {
  return {
    async rerank(_spaceId, _viewerUserId, _query, candidates) {
      sink.push(...candidates);
      return null; // keep the fused order; we only care about what was sent.
    },
  };
}

/** A "good" reranker: scores by query-token overlap, like a real relevance judge. */
function lexicalOverlapReranker(): Reranker {
  return {
    async rerank(_spaceId, _viewerUserId, query, candidates): Promise<RerankScore[]> {
      const queryTokens = tokenize(query);
      return candidates.map((c) => {
        const haystack = tokenize(`${c.title} ${c.text ?? ""}`);
        const hits = queryTokens.filter((t) => haystack.includes(t)).length;
        return {
          objectType: c.objectType,
          objectId: c.objectId,
          score: queryTokens.length ? hits / queryTokens.length : 0,
        };
      });
    },
  };
}

function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}


const db = useTestDatabase(import.meta.filename);

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["retrieval_objects", "retrieval_aliases", "retrieval_chunks", "retrieval_edges", "space_objects", "users", "spaces"],
    { cascade: true },
  );
  await db.pool.query(
    `INSERT INTO spaces (id, name, type, created_at, updated_at)
     VALUES ($1, 'Rerank', 'team', now(), now())`,
    [SPACE],
  );
  for (const id of [VIEWER, OTHER]) {
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
       VALUES ($1, 'U', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
      [id],
    );
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'member', 'active', now(), now())`,
      [id, SPACE, id],
    );
  }
});

async function seedKnowledge(doc: {
  id: string;
  title: string;
  content: string;
  slug?: string;
  aliases?: string[];
  visibility?: string;
  owner?: string | null;
}): Promise<void> {
  await insertKnowledgeItem(db.pool, {
    id: doc.id,
    spaceId: SPACE,
    title: doc.title,
    content: doc.content,
    slug: doc.slug ?? doc.id,
    aliases: doc.aliases ?? [],
    visibility: doc.visibility ?? "space_shared",
    ownerUserId: doc.owner ?? null,
    createdByUserId: doc.owner ?? null,
  });
}

describe("Retrieval reranker (real Postgres)", () => {
  it("reorders the visible results by the reranker's scores", async () => {
    if (!db.available) return;
    await seedKnowledge({ id: "alpha", title: "Alpha report", content: "quarterly report data" });
    await seedKnowledge({ id: "beta", title: "Beta report", content: "quarterly report data" });
    await seedKnowledge({ id: "gamma", title: "Gamma report", content: "quarterly report data" });
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);

    const search = new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, {
      reranker: preferenceReranker({ gamma: 1, beta: 0.5, alpha: 0.1 }),
    });
    const result = await search.search({
      spaceId: SPACE,
      viewerUserId: VIEWER,
      objectTypes: ["knowledge_item"],
      query: "report",
      maxResults: 10,
      mode: "hybrid_rerank",
    });

    expect(result.items.map((i) => i.object_id)).toEqual(["gamma", "beta", "alpha"]);
  });

  it("never sends a non-readable candidate to the reranker (revalidate-before-rerank)", async () => {
    if (!db.available) return;
    // 'secret' matches the query lexically but is private to OTHER, so revalidate
    // must drop it BEFORE the reranker stage sees any of its content.
    await seedKnowledge({ id: "public", title: "Public report", content: "shared report data" });
    await seedKnowledge({
      id: "secret",
      title: "Secret report",
      content: "secret report data",
      visibility: "private",
      owner: OTHER,
    });
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);

    const sent: RerankCandidate[] = [];
    const search = new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, {
      reranker: capturingReranker(sent),
    });
    const result = await search.search({
      spaceId: SPACE,
      viewerUserId: VIEWER, // not the owner of 'secret'
      objectTypes: ["knowledge_item"],
      query: "report",
      maxResults: 10,
      mode: "hybrid_rerank",
    });

    const sentIds = sent.map((c) => c.objectId);
    expect(sentIds).toContain("public");
    expect(sentIds).not.toContain("secret");
    expect(sent.some((c) => (c.text ?? "").includes("secret"))).toBe(false);
    expect(result.items.map((i) => i.object_id)).not.toContain("secret");
  });

  it("drops a candidate revoked before the rerank or synthesis send from the send, the items and the Brief", async () => {
    if (!db.available) return;
    await seedKnowledge({ id: "alpha", title: "Alpha report", content: "quarterly report data" });
    await seedKnowledge({ id: "beta", title: "Beta report", content: "quarterly report data" });
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);
    const sent: RerankCandidate[] = [];
    const synthesized: string[] = [];
    const search = new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, {
      reranker: capturingReranker(sent),
      synthesizer: {
        async synthesize(_space, _viewer, _query, candidates) {
          synthesized.push(...candidates.map((candidate) => `${candidate.objectId}:${candidate.text ?? ""}`));
          return null;
        },
      },
    });
    // 'beta' is revalidated readable, then made private to OTHER just before the live recheck.
    const service = search as unknown as { dropStaleCandidates: (...args: unknown[]) => Promise<Set<string>> };
    const recheck = service.dropStaleCandidates.bind(search);
    const revokeThenRecheck = async (...args: unknown[]) => {
      await db.pool.query("UPDATE space_objects SET visibility='private', owner_user_id=$2, created_by_user_id=$2 WHERE id=$1", ["beta", OTHER]);
      return recheck(...args);
    };
    service.dropStaleCandidates = revokeThenRecheck;
    const query = { spaceId: SPACE, viewerUserId: VIEWER, objectTypes: ["knowledge_item" as const], query: "report", maxResults: 10, mode: "hybrid_rerank" as const };

    const result = await search.search(query);
    expect(sent.map((c) => c.objectId)).toEqual(["alpha"]);
    expect(result.items.map((i) => i.object_id)).toEqual(["alpha"]);

    // A Brief: revoked between ranking and the synthesis send (the rerank recheck already ran).
    await db.pool.query("UPDATE space_objects SET visibility='space_shared', owner_user_id=NULL, created_by_user_id=NULL WHERE id='beta'");
    let rechecks = 0;
    service.dropStaleCandidates = async (...args: unknown[]) => (++rechecks === 2 ? revokeThenRecheck(...args) : recheck(...args));
    const brief = await search.buildBrief(query);
    expect(synthesized.map((entry) => entry.split(":")[0])).toEqual(["alpha"]);
    expect(brief.items.map((i) => i.object_id)).toEqual(["alpha"]);
  });

  it("never backfills the rerank window with a candidate past the rechecked window", async () => {
    if (!db.available) return;
    for (const id of ["alpha", "beta", "gamma"]) await seedKnowledge({ id, title: `${id} report`, content: "quarterly report data" });
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);
    const query = { spaceId: SPACE, viewerUserId: VIEWER, objectTypes: ["knowledge_item" as const], query: "report", maxResults: 10, mode: "hybrid_rerank" as const };
    const rerankConfig = { ...DEFAULT_RERANK_CONFIG, window: 2, maxWindow: 2 };
    const fused = (await new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, { rerankConfig }).search(query)).items.map((i) => i.object_id);
    expect(fused).toHaveLength(3);
    const [first, second, backfill] = fused as [string, string, string];

    const sent: RerankCandidate[] = [];
    const search = new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, { reranker: capturingReranker(sent), rerankConfig });
    // Revalidated readable, then the window's first candidate and the one
    // just past the window are made private to OTHER before the live recheck.
    const service = search as unknown as { dropStaleCandidates: (...args: unknown[]) => Promise<Set<string>> };
    const recheck = service.dropStaleCandidates.bind(search);
    const rechecked: string[][] = [];
    service.dropStaleCandidates = async (...args: unknown[]) => {
      rechecked.push((args[0] as { objectId: string }[]).map((candidate) => candidate.objectId));
      await db.pool.query("UPDATE space_objects SET visibility='private', owner_user_id=$2, created_by_user_id=$2 WHERE id=ANY($1::varchar[])",
        [[first, backfill], OTHER]);
      return recheck(...args);
    };
    const result = await search.search(query);
    // Only the window [first, second] was rechecked before the send; its survivor alone is sent, with its live text.
    expect(rechecked[0]).toEqual([first, second]);
    expect(sent.map((c) => ({ id: c.objectId, text: c.text }))).toEqual([{ id: second, text: "quarterly report data" }]);
    // The response is rechecked on its own once the order is settled: the candidate past the window, revoked
    // too, returns no title or snippet from the stale cache.
    expect(rechecked.slice(1)).toEqual([[second, backfill]]);
    expect(result.items.map((i) => i.object_id)).toEqual([second]);
  });

  it("rechecks the response after the reranker's call: a candidate revoked during it returns nothing", async () => {
    if (!db.available) return;
    for (const id of ["alpha", "beta", "gamma"]) await seedKnowledge({ id, title: `${id} report`, content: "quarterly report data" });
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);
    const query = { spaceId: SPACE, viewerUserId: VIEWER, objectTypes: ["knowledge_item" as const], query: "report", maxResults: 10, mode: "hybrid_rerank" as const };
    const rerankConfig = { ...DEFAULT_RERANK_CONFIG, window: 2, maxWindow: 2 };
    const fused = (await new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, { rerankConfig }).search(query)).items.map((i) => i.object_id);
    const [first, second, outside] = fused as [string, string, string];
    const sent: RerankCandidate[] = [];
    // The reranker's call is the gap: the window's first candidate and the one past the window are revoked
    // while it runs, after the window was rechecked and sent whole.
    const reranker: Reranker = {
      async rerank(_space, _viewer, _query, candidates) {
        sent.push(...candidates);
        await db.pool.query("UPDATE space_objects SET visibility='private', owner_user_id=$2, created_by_user_id=$2 WHERE id=ANY($1::varchar[])",
          [[first, outside], OTHER]);
        return candidates.map((candidate, index) => ({ objectType: candidate.objectType, objectId: candidate.objectId, score: index }));
      },
    };
    const result = await new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, { reranker, rerankConfig }).search(query);
    expect(sent.map((c) => c.objectId)).toEqual([first, second]);
    expect(result.items.map((i) => i.object_id)).toEqual([second]);
    expect(JSON.stringify(result)).not.toContain(`${first} report`);
    expect(JSON.stringify(result)).not.toContain(`${outside} report`);
  });

  it("rechecks surviving primary hits when a later candidate fills the page", async () => {
    for (const id of ["alpha", "beta", "gamma", "delta"]) {
      await seedKnowledge({ id, title: `${id} report`, content: "quarterly report data", owner: OTHER });
    }
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);
    const input = {
      spaceId: SPACE, viewerUserId: VIEWER, objectTypes: ["knowledge_item" as const],
      query: "report", maxResults: 2, mode: "hybrid_rerank" as const,
    };
    const ranked = await new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry)
      .search({ ...input, maxResults: 10, skipAudit: true });
    const [first, survivor, third, fourth] = ranked.items.map(item => item.object_id);
    const revoke = (id: string) => db.pool.query("UPDATE space_objects SET visibility='private' WHERE id=$1", [id]);
    const search = new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, {
      rerankConfig: { ...DEFAULT_RERANK_CONFIG, window: 2, maxWindow: 2 },
      reranker: { async rerank() { await revoke(first!); return null; } },
    });
    const service = search as unknown as {
      dropStaleCandidates: (window: { objectId: string }[], ...args: unknown[]) => Promise<Set<string>>;
    };
    const check = service.dropStaleCandidates.bind(search);
    let revokedDuringBackfill = false;
    service.dropStaleCandidates = async (window, ...args) => {
      if (!revokedDuringBackfill && window.some(candidate => candidate.objectId === third)) {
        revokedDuringBackfill = true;
        await revoke(survivor!);
      }
      return check(window, ...args);
    };

    const result = await search.search(input);
    expect(revokedDuringBackfill).toBe(true);
    expect(result.items.map(item => item.object_id)).toEqual([third, fourth]);
    expect(result.total).toBe(2);
    expect(result.rewrite_items).toBeUndefined();
    expect((await db.pool.query(
      "SELECT resource_id FROM content_access_logs WHERE viewer_user_id=$1 AND access_type='search_hit' ORDER BY resource_id",
      [VIEWER],
    )).rows.map(row => row.resource_id)).toEqual([third, fourth].sort());
  });

  it("releases the final primary and rewrite pages together, deduplicated and audited after backfill", async () => {
    await seedKnowledge({ id: "main", title: "Quartz", content: "Quartz original memo", owner: OTHER });
    await seedKnowledge({ id: "both", title: "Quartz appendix", content: "Quartz and topaz appendix", owner: OTHER });
    await seedKnowledge({ id: "withdrawn", title: "Topaz", content: "Topaz withdrawn discovery", owner: OTHER });
    await seedKnowledge({ id: "discovery", title: "Topaz index", content: "Topaz readable discovery", owner: OTHER });
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);
    const input = {
      spaceId: SPACE, viewerUserId: VIEWER, objectTypes: ["knowledge_item" as const],
      query: "quartz", maxResults: 1, mode: "lexical" as const, rewrite: true,
    };
    const search = new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, {
      queryRewriter: { async rewrite() { return ["topaz"]; } },
    });
    const baseline = await search.search({ ...input, maxResults: 4, skipAudit: true });
    expect(baseline.items.map(item => item.object_id)).toEqual(["main", "both"]);
    expect(baseline.rewrite_items?.map(item => item.object_id)).toEqual(["withdrawn", "discovery"]);
    const service = search as unknown as { dropStaleCandidates: (...args: unknown[]) => Promise<Set<string>> };
    const check = service.dropStaleCandidates.bind(search);
    let revokedBeforeRelease = false;
    service.dropStaleCandidates = async (...args) => {
      if (!revokedBeforeRelease) {
        revokedBeforeRelease = true;
        await db.pool.query("UPDATE space_objects SET visibility='private' WHERE id IN ('main', 'withdrawn')");
      }
      return check(...args);
    };

    const result = await search.search(input);
    expect(revokedBeforeRelease).toBe(true);
    expect(result.items.map(item => item.object_id)).toEqual(["both"]);
    expect(result.rewrite_items?.map(item => item.object_id)).toEqual(["discovery"]);
    expect(result).toMatchObject({ total: 1, rewrite_total: 1 });
    expect(JSON.stringify(result)).not.toContain("withdrawn");
    expect((await db.pool.query(
      "SELECT resource_id FROM content_access_logs WHERE viewer_user_id=$1 AND access_type='search_hit' ORDER BY resource_id",
      [VIEWER],
    )).rows).toEqual([{ resource_id: "both" }, { resource_id: "discovery" }]);
  });

  it("rechecks the deterministic Brief after a concurrent withdrawal, and audits only the replacement", async () => {
    await seedKnowledge({ id: "withdrawn", title: "Quartz", content: "Quartz private memo", owner: OTHER });
    await seedKnowledge({ id: "readable", title: "Quartz appendix", content: "Quartz shared appendix", owner: OTHER });
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);
    const input = {
      spaceId: SPACE, viewerUserId: VIEWER, objectTypes: ["knowledge_item" as const],
      query: "quartz", maxResults: 1, mode: "lexical" as const,
    };
    const baseline = await new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry).search({ ...input, skipAudit: true });
    expect(baseline.items.map(item => item.object_id)).toEqual(["withdrawn"]);

    const adapter = knowledgeRetrievalRegistry.adapterFor("knowledge_item")!;
    const registry = new RetrievalRegistry();
    let revoked = false;
    registry.register({
      ...adapter,
      async revalidateMany(...args) {
        const held = await adapter.revalidateMany!(...args);
        if (!revoked && held.has("withdrawn")) {
          revoked = true;
          // The initial read already saw the grant. A separate transaction
          // withdraws it before the service builds the deterministic Brief.
          await db.pool.query("UPDATE space_objects SET visibility='private' WHERE id='withdrawn'");
        }
        return held;
      },
    });
    const result = await new RetrievalSearchService(db.pool, registry).buildBrief(input);
    expect(revoked).toBe(true);
    expect(result).toMatchObject({
      total: 1, items: [{ object_id: "readable", title: "Quartz appendix" }],
      brief: { answer: null, synthesized: false, citations: [], gap_analysis: { thin: [{ object_id: "readable" }] } },
    });
    expect(JSON.stringify(result)).not.toMatch(/withdrawn|private memo/);
    expect((await db.pool.query(
      "SELECT resource_id FROM content_access_logs WHERE viewer_user_id=$1 AND access_type='search_hit' AND reason='retrieval brief'",
      [VIEWER],
    )).rows).toEqual([{ resource_id: "readable" }]);
  });

  it("drops a Brief answer and results derived from a candidate revoked during synthesis", async () => {
    if (!db.available) return;
    await seedKnowledge({ id: "alpha", title: "Alpha report", content: "quarterly report data" });
    await seedKnowledge({ id: "beta", title: "Beta report", content: "quarterly report data" });
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);
    const search = new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, {
      synthesizer: {
        async synthesize(_space, _viewer, _query, candidates) {
          expect(candidates.map(candidate => candidate.objectId).sort()).toEqual(["alpha", "beta"]);
          await db.pool.query("UPDATE space_objects SET visibility='private', owner_user_id=$2, created_by_user_id=$2 WHERE id=$1",
            ["alpha", OTHER]);
          return { answer: "Synthesis using both sources", citations: [0, 1], uncitedClaims: [], contradictions: [], missingTopics: [] };
        },
      },
    });
    const result = await search.buildBrief({
      spaceId: SPACE, viewerUserId: VIEWER, objectTypes: ["knowledge_item"], query: "report", mode: "lexical",
    });
    expect(result.items.map(item => item.object_id)).toEqual(["beta"]);
    expect(result.brief).toMatchObject({
      answer: null, synthesized: false, citations: [], gap_analysis: { thin: [{ object_id: "beta" }] },
    });
    expect(JSON.stringify(result)).not.toContain("Alpha report");
  });

  it("degrades to the fused order when the reranker returns null", async () => {
    if (!db.available) return;
    await seedKnowledge({ id: "alpha", title: "Alpha report", content: "quarterly report data" });
    await seedKnowledge({ id: "beta", title: "Beta report", content: "quarterly report data" });
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);

    const params = {
      spaceId: SPACE,
      viewerUserId: VIEWER,
      objectTypes: ["knowledge_item"] as RetrievalObjectType[],
      query: "report",
      maxResults: 10,
      mode: "hybrid_rerank" as const,
    };
    const baseline = await new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry).search({ ...params });
    const withNullReranker = await new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, {
      reranker: capturingReranker([]), // returns null
    }).search({ ...params });

    expect(withNullReranker.items.map((i) => i.object_id)).toEqual(
      baseline.items.map((i) => i.object_id),
    );
  });

  it(`keeps golden recall@${K} under a sensible reranker (eval gate)`, async () => {
    if (!db.available) return;
    for (const doc of knowledgeFixture.docs) await seedKnowledge(doc);
    await new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry).reindexAll(SPACE);

    const report = await runRecallCases(
      new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, {
        reranker: lexicalOverlapReranker(),
      }),
      { spaceId: SPACE, viewerUserId: VIEWER, objectTypes: ["knowledge_item"], mode: "hybrid_rerank" },
      knowledgeFixture.cases,
      K,
    );

    expect(report.perCase.filter((c) => c.recall < 1)).toEqual([]);
    expect(report.recall).toBe(1);
  });
});
