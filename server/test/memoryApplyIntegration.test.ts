import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { PgProposalApplyService } from "../src/modules/proposals/applyService.js";
import { seedRun, seedMainlineRoomsForAllProjects } from "./support/domainSeeds.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import {
  MemoryApplyError,
  MemoryApplyUnsupportedError,
  PgMemoryApplyRepository,
  type ApplyProposal,
} from "../src/modules/memory/memoryApplyRepository.js";

// Real-PostgreSQL integration tests for the memory appliers. These run the
// actual INSERT/UPDATE memory_entries + provenance / relation writes, so the
// column set, versioning, supersede, and access invariants are exercised on
// the real schema. The suite skips when that database is unreachable. CI sets
// REQUIRE_TEST_POSTGRES, which fails the run instead of skipping.

let repo: PgMemoryApplyRepository | undefined;

const SPACE = "space-1";
const USER = "user-1";

const db = useTestDatabase(import.meta.filename, { max: 10 });

beforeAll(async () => {
  if (!db.available) return;
  repo = new PgMemoryApplyRepository(db.pool);
});

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["agents", "agent_versions", "runs", "retrieval_edges", "retrieval_chunks", "retrieval_aliases", "retrieval_objects", "extracted_evidence", "source_snapshots", "source_items", "memory_entries", "provenance_links", "memory_relations", "spaces", "projects", "proposals", "space_memberships", "users"],
  );
  await db.pool.query("INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Main', 'personal', now(), now())", [SPACE]);
  await db.pool.query(`INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ('creator-9', 'creator-9', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system'), ('user-1', 'user-1', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system') ON CONFLICT (id) DO NOTHING`);
});

/** Run a callback against a repo bound to a single transaction; commit on
 * success, roll back (and rethrow) on error — mirrors the accept route. */
async function inTx<T>(fn: (repo: PgMemoryApplyRepository) => Promise<T>): Promise<T> {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(new PgMemoryApplyRepository(client));
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** The real schema needs the proposal row before a memory can reference it. */
async function applyCreate(p: ApplyProposal, user: string) {
  await seedProposal(p);
  return repo!.applyCreate(p, user);
}

async function applyUpdate(p: ApplyProposal, user: string) {
  await seedProposal(p);
  return repo!.applyUpdate(p, user);
}

async function seedProposal(p: ApplyProposal): Promise<void> {
  await db.pool.query(
    `INSERT INTO proposals (id, space_id, proposal_type, status, payload_json, created_by_user_id, created_by_run_id, project_folder_id, project_id, title, risk_level, urgency, created_at, updated_at)
     VALUES ($1, $2, $3, 'pending', $4::jsonb, $5, $6, $7, $8, $9, 'low', 'normal', now(), now())
     ON CONFLICT (id) DO NOTHING`,
    [
      p.id,
      p.space_id,
      p.proposal_type,
      JSON.stringify(p.payload_json),
      p.created_by_user_id,
      p.created_by_run_id ?? null,
      p.project_folder_id,
      p.project_id,
      p.title,
    ],
  );
}

function proposal(over: Partial<ApplyProposal> & { payload_json: Record<string, unknown> }): ApplyProposal {
  return {
    id: over.id ?? "prop-1",
    space_id: over.space_id ?? SPACE,
    proposal_type: over.proposal_type ?? "memory_create",
    title: over.title ?? "Remember",
    project_folder_id: over.project_folder_id ?? null,
    project_id: over.project_id ?? null,
    created_by_user_id: over.created_by_user_id ?? USER,
    visibility: "space_shared",
    owner_user_id: null,
    created_by_run_id: over.created_by_run_id ?? null,
    payload_json: over.payload_json,
  };
}

async function insertActiveMemory(over: Record<string, unknown>): Promise<void> {
  const cols: Record<string, unknown> = {
    id: over.id,
    space_id: SPACE,
    scope_type: "user",
    memory_type: "semantic",
    content: "old content",
    status: "active",
    visibility: "private",
    owner_user_id: USER,
    access_level: "full",
    sensitivity_level: "normal",
    namespace: "user.default",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    version: 1,
    access_count: 0,
    confidence: 1,
    importance: 0.5,
    ...over,
  };
  const names = Object.keys(cols);
  const ph = names.map((_, i) => `$${i + 1}`);
  await db.pool.query(
    `INSERT INTO memory_entries (${names.join(", ")}) VALUES (${ph.join(", ")})`,
    names.map((n) => cols[n]),
  );
}

async function provFor(memoryId: string) {
  const r = await db.pool.query(
    "SELECT source_type, source_id, source_trust FROM provenance_links WHERE target_id = $1 ORDER BY source_type, source_id",
    [memoryId],
  );
  return r.rows;
}

const userConf = { source_type: "user_confirmation", source_id: "u1", source_trust: "user_confirmed" };

describe("PgMemoryApplyRepository against real Postgres", () => {
  it("applies memory_create: active row + provenance + dominant trust", async () => {
    if (!db.available || !repo || !db.pool) return;
    const out = await applyCreate(
      proposal({
        payload_json: {
          target_visibility: "private",
          proposed_content: "hello world",
          memory_type: "semantic",
          target_scope: "user",
          target_namespace: "ns.x",
          provenance_entries: [userConf, { source_type: "activity", source_id: "act-9", source_trust: "agent_inferred" }],
        },
      }),
      USER,
    );

    expect(out.memory).toMatchObject({
      space_id: SPACE,
      scope_type: "user",
      memory_type: "semantic",
      content: "hello world",
      status: "active",
      visibility: "private",
      owner_user_id: USER,
      namespace: "ns.x",
      version: 1,
      source_trust: "user_confirmed", // dominant over agent_inferred
    });

    const row = (await db.pool.query("SELECT * FROM memory_entries WHERE id = $1", [out.memory.id])).rows[0];
    expect(row.created_from_proposal_id).toBe("prop-1");
    expect(row.approved_by).toBe(USER);
    expect(row.access_count).toBe(0);

    // Provenance: the two payload entries + the proposal entry.
    const prov = await provFor(out.memory.id);
    expect(prov).toHaveLength(3);
    expect(prov).toContainEqual({ source_type: "activity", source_id: "act-9", source_trust: "agent_inferred" });
    expect(prov).toContainEqual({ source_type: "proposal", source_id: "prop-1", source_trust: "internal_system" });
  });

  it("applies memory_create with a validated project association", async () => {
    if (!db.available || !repo || !db.pool) return;
    await db.pool.query("INSERT INTO projects (id, space_id, name, status, created_at, updated_at) VALUES ('project-1', $1, 'project-1', 'active', now(), now())", [SPACE]);

    const out = await applyCreate(
      proposal({
        project_id: "project-1",
        payload_json: {
          target_scope: "project",
          target_visibility: "space_shared",
          proposed_content: "project memory",
          provenance_entries: [userConf],
        },
      }),
      USER,
    );
    await seedMainlineRoomsForAllProjects(db.pool);

    expect(out.memory.project_id).toBe("project-1");
    const row = (await db.pool.query("SELECT project_id FROM memory_entries WHERE id = $1", [out.memory.id])).rows[0];
    expect(row.project_id).toBe("project-1");
  });

  it("rejects memory_create when the proposal project is outside the current space", async () => {
    if (!db.available || !repo || !db.pool) return;

    // The proposals row itself cannot point at a project in another Space:
    // the composite (project_id, space_id) FK refuses it before any apply.
    await db.pool.query("INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ('space-other', 'Other', 'personal', now(), now())");
    await db.pool.query(
      "INSERT INTO projects (id, space_id, name, status, created_at, updated_at) VALUES ('project-other', 'space-other', 'project-other', 'active', now(), now())",
    );
    await seedMainlineRoomsForAllProjects(db.pool);
    await expect(
      applyCreate(
        proposal({
          project_id: "project-other",
          payload_json: {
            target_visibility: "space_shared",
            proposed_content: "project memory",
            provenance_entries: [userConf],
          },
        }),
        USER,
      ),
    ).rejects.toMatchObject({ code: "23503" });
    expect((await db.pool.query("SELECT count(*)::int AS c FROM memory_entries")).rows[0].c).toBe(0);
  });

  it("allows private visibility in a multi-member space", async () => {
    if (!db.available || !repo || !db.pool) return;
    await db.pool.query("UPDATE spaces SET type = 'team' WHERE id = $1", [SPACE]);
    const out = await applyCreate(
      proposal({ payload_json: { target_visibility: "private", proposed_content: "x", owner_user_id: USER, provenance_entries: [userConf] } }),
      USER,
    );
    expect(out.memory).toMatchObject({ visibility: "private", owner_user_id: USER });
  });

  it("allows private visibility in a personal space with owner fallback", async () => {
    if (!db.available || !repo) return;
    const out = await applyCreate(
      proposal({ payload_json: { target_visibility: "private", proposed_content: "p", provenance_entries: [userConf] } }),
      USER,
    );
    expect(out.memory.visibility).toBe("private");
    expect(out.memory.owner_user_id).toBe(USER); // fell back to acting user
  });

  it("defaults a no-visibility create to owner-only private in a multi-member space", async () => {
    if (!db.available || !repo || !db.pool) return;
    await db.pool.query("UPDATE spaces SET type = 'team' WHERE id = $1", [SPACE]);
    const creator = "creator-9";

    const out = await applyCreate(
      proposal({
        created_by_user_id: creator,
        payload_json: { proposed_content: "assistant-derived", provenance_entries: [userConf] },
      }),
      USER, // accepting user differs from the creator the memory belongs to
    );

    expect(out.memory.visibility).toBe("private");
    expect(out.memory.owner_user_id).toBe(creator);
    expect(out.memory.access_level).toBe("full");
  });

  it("does not apply a proposal that is no longer pending", async () => {
    if (!db.available || !db.pool) return;
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES ('member-1', $1, $2, 'owner', 'active', now(), now())`,
      [SPACE, USER],
    );
    const apply = PgProposalApplyService.fromConfig(loadConfig({
      SERVER_DATABASE_URL: db.connectionUri,
    }));
    const pending = proposal({
      id: "prop-pending-gate",
      payload_json: { proposed_content: "from an open proposal", provenance_entries: [userConf] },
    });
    await seedProposal(pending);
    const accepted = await apply.accept(pending.id, { spaceId: SPACE, userId: USER });
    expect(accepted).not.toBeNull();

    const closed = proposal({
      id: "prop-rejected-gate",
      payload_json: { proposed_content: "from a closed proposal", provenance_entries: [userConf] },
    });
    await seedProposal(closed);
    await db.pool.query("UPDATE proposals SET status = 'rejected' WHERE id = $1", [closed.id]);
    expect(await apply.accept(closed.id, { spaceId: SPACE, userId: USER })).toBeNull();
    expect((await db.pool.query("SELECT count(*)::int AS c FROM memory_entries")).rows[0]?.c).toBe(1);
    expect((await db.pool.query("SELECT status FROM proposals WHERE id = $1", [closed.id])).rows[0]?.status).toBe("rejected");
  });

  it("keeps the no-visibility default private in a personal space", async () => {
    if (!db.available || !repo) return; // space is 'personal' by default
    const out = await applyCreate(
      proposal({ payload_json: { proposed_content: "personal default", provenance_entries: [userConf] } }),
      USER,
    );
    expect(out.memory.visibility).toBe("private");
  });

  it("promotes an owner-only private memory into Project memory", async () => {
    if (!db.available || !repo || !db.pool) return;
    await db.pool.query("UPDATE spaces SET type = 'team' WHERE id = $1", [SPACE]);
    await insertActiveMemory({
      id: "mem-personal",
      visibility: "private",
      owner_user_id: USER,
      content: "personal note",
    });
    await db.pool.query(
      "INSERT INTO projects (id, space_id, name, status, created_at, updated_at) VALUES ('project-promotion', $1, 'project-promotion', 'active', now(), now())",
      [SPACE],
    );
    await seedMainlineRoomsForAllProjects(db.pool);

    const out = await applyUpdate(
      proposal({
        proposal_type: "memory_update",
        project_id: "project-promotion",
        payload_json: {
          target_memory_id: "mem-personal",
          target_scope: "project",
          target_visibility: "space_shared",
          provenance_entries: [userConf],
        },
      }),
      USER,
    );

    expect(out.memory.visibility).toBe("space_shared");
    expect(out.memory.scope_type).toBe("project");
    expect(out.memory.project_id).toBe("project-promotion");
    expect(out.memory.owner_user_id).toBe(USER); // promoter stays steward
    const old = (await db.pool.query("SELECT status FROM memory_entries WHERE id = 'mem-personal'")).rows[0];
    expect(old.status).toBe("superseded");
  });

  it("applies memory_update: new version supersedes old, copies + adds provenance", async () => {
    if (!db.available || !repo || !db.pool) return;
    await insertActiveMemory({ id: "mem-old", content: "old", source_trust: "trusted_external" });
    // Seed an existing provenance link on the old memory (must be copied forward).
    await db.pool.query(
      `INSERT INTO provenance_links (id, space_id, target_type, target_id, source_type, source_id, source_trust, created_at)
       VALUES ('pl-old', $1, 'memory', 'mem-old', 'activity', 'act-old', 'trusted_external', now())`,
      [SPACE],
    );

    const out = await applyUpdate(
      proposal({
        proposal_type: "memory_update",
        payload_json: {
          target_memory_id: "mem-old",
          proposed_content: "updated",
          provenance_entries: [userConf],
        },
      }),
      USER,
    );

    expect(out.memory.content).toBe("updated");
    expect(out.memory.supersedes_memory_id).toBe("mem-old");
    expect(out.memory.root_memory_id).toBe("mem-old");
    expect(out.supersededMemoryId).toBe("mem-old");

    // Old row is superseded.
    const old = (await db.pool.query("SELECT status FROM memory_entries WHERE id = 'mem-old'")).rows[0];
    expect(old.status).toBe("superseded");

    // supersedes relation recorded.
    const rel = (
      await db.pool.query("SELECT source_id, target_id, relation_type FROM memory_relations")
    ).rows;
    expect(rel).toEqual([
      { source_id: out.memory.id, target_id: "mem-old", relation_type: "supersedes" },
    ]);

    // New memory carries copied (activity) + payload (user_confirmation) + proposal provenance.
    const prov = await provFor(out.memory.id);
    const kinds = prov.map((p) => `${p.source_type}:${p.source_id}`);
    expect(kinds).toContain("activity:act-old");
    expect(kinds).toContain("user_confirmation:u1");
    expect(kinds).toContain("proposal:prop-1");
  });

  it("applies memory_update across the user-to-project attribution boundary", async () => {
    if (!db.available || !repo || !db.pool) return;
    await insertActiveMemory({
      id: "mem-personal-to-project",
      content: "personal content",
    });
    await db.pool.query(
      "INSERT INTO projects (id, space_id, name, status, created_at, updated_at) VALUES ('project-target', $1, 'project-target', 'active', now(), now())",
      [SPACE],
    );
    await seedMainlineRoomsForAllProjects(db.pool);

    const out = await applyUpdate(
      proposal({
        proposal_type: "memory_update",
        project_id: "project-target",
        payload_json: {
          target_memory_id: "mem-personal-to-project",
          target_scope: "project",
          target_visibility: "space_shared",
          proposed_content: "project content",
          provenance_entries: [userConf],
        },
      }),
      USER,
    );

    expect(out.memory.scope_type).toBe("project");
    expect(out.memory.project_id).toBe("project-target");
  });

  it("applies memory_archive: marks target archived and writes provenance", async () => {
    if (!db.available || !repo || !db.pool) return;
    await insertActiveMemory({ id: "mem-arch", content: "keep" });

    const out = await repo.applyArchive(
      proposal({
        proposal_type: "memory_archive",
        title: "Archive",
        payload_json: { target_memory_id: "mem-arch", provenance_entries: [userConf] },
      }),
      USER,
    );

    expect(out.memory.status).toBe("archived");
    const row = (await db.pool.query("SELECT status FROM memory_entries WHERE id = 'mem-arch'")).rows[0];
    expect(row.status).toBe("archived");

    const prov = await provFor("mem-arch");
    const kinds = prov.map((p) => `${p.source_type}:${p.source_id}`);
    expect(kinds).toContain("user_confirmation:u1");
    expect(kinds).toContain("proposal:prop-1");
  });

  it("fails memory_update when the target is missing/inactive", async () => {
    if (!db.available || !repo) return;
    await expect(
      applyUpdate(
        proposal({ proposal_type: "memory_update", payload_json: { target_memory_id: "nope", proposed_content: "x" } }),
        USER,
      ),
    ).rejects.toBeInstanceOf(MemoryApplyError);
  });

  it("refuses a stale update or archive of a version that was already superseded", async () => {
    if (!db.available || !repo || !db.pool) return;
    await insertActiveMemory({ id: "mem-stale", content: "v1" });
    await applyUpdate(
      proposal({ proposal_type: "memory_update", payload_json: { target_memory_id: "mem-stale", proposed_content: "v2", provenance_entries: [userConf] } }),
      USER,
    );

    await expect(applyUpdate(
      proposal({ id: "prop-2", proposal_type: "memory_update", payload_json: { target_memory_id: "mem-stale", proposed_content: "stale edit", provenance_entries: [userConf] } }),
      USER,
    )).rejects.toBeInstanceOf(MemoryApplyError);
    const archive = proposal({ id: "prop-3", proposal_type: "memory_archive", payload_json: { target_memory_id: "mem-stale", provenance_entries: [userConf] } });
    await seedProposal(archive);
    await expect(repo.applyArchive(archive, USER)).rejects.toBeInstanceOf(MemoryApplyError);
    const chain = await db.pool.query<{ status: string }>(
      `SELECT status FROM memory_entries WHERE id = 'mem-stale' OR root_memory_id = 'mem-stale' ORDER BY created_at`,
    );
    expect(chain.rows.map((row) => row.status)).toEqual(["superseded", "active"]);
  });

  // ── applyOnly repository contract ────────────────────────────────────────

  it("applyOnly: applies create and returns the proposal payload patch", async () => {
    if (!db.available) return;
    const p = proposal({
      payload_json: {
        target_visibility: "private",
        proposed_content: "orchestrated",
        provenance_entries: [userConf],
      },
    });
    await seedProposal(p);

    const out = await inTx((r) => r.applyOnly(p, USER));

    const mem = (await db.pool.query("SELECT * FROM memory_entries WHERE id = $1", [out.memoryId])).rows[0];
    expect(mem.content).toBe("orchestrated");
    expect(mem.status).toBe("active");
    const prop = (await db.pool.query("SELECT status, reviewed_by, payload_json FROM proposals WHERE id = $1", [p.id])).rows[0];
    expect(prop.status).toBe("pending");
    expect(prop.reviewed_by).toBeNull();
    expect(prop.payload_json.resulting_memory_id).toBeUndefined();
    expect(out.payloadJson.resulting_memory_id).toBe(out.memoryId);
  });

  it("applyOnly: rejects an agent_inferred-only semantic proposal (source monitoring) with no writes", async () => {
    if (!db.available) return;
    const p = proposal({
      payload_json: {
        proposed_content: "weak",
        memory_type: "semantic",
        provenance_entries: [{ source_type: "activity", source_id: "a", source_trust: "agent_inferred" }],
      },
    });
    await seedProposal(p);

    await expect(inTx((r) => r.applyOnly(p, USER))).rejects.toBeInstanceOf(MemoryApplyError);
    // Rolled back: no memory, proposal still pending.
    expect((await db.pool.query("SELECT count(*)::int AS c FROM memory_entries")).rows[0].c).toBe(0);
    expect((await db.pool.query("SELECT status FROM proposals WHERE id = $1", [p.id])).rows[0].status).toBe("pending");
  });

  it("applyOnly: returns source_monitoring_result for untrusted_external require_review", async () => {
    if (!db.available) return;
    const p = proposal({
      payload_json: {
        proposed_content: "needs review",
        memory_type: "semantic",
        provenance_entries: [{ source_type: "external_source", source_id: "x", source_trust: "untrusted_external" }],
      },
    });
    await seedProposal(p);

    const out = await inTx((r) => r.applyOnly(p, USER));
    expect((out.payloadJson.source_monitoring_result as Record<string, unknown>).reason_code).toBe(
      "untrusted_external_only",
    );
    const mem = (await db.pool.query("SELECT status FROM memory_entries WHERE id = $1", [out.memoryId])).rows[0];
    expect(mem.status).toBe("active");
  });

  it("applyOnly: fails closed for a grant-derived proposal even when a same-space run created it", async () => {
    if (!db.available) return;
    await seedRun(db.pool, { id: "run-9", space: SPACE, owner: USER, agent: "agent-1", version: "agent-v1" });
    const runCtx = proposal({
      id: "p-run",
      payload_json: {
        proposed_content: "x",
        provenance_entries: [userConf],
        derived_from_personal_memory_grant: true,
        grant_id: "grant-1",
      },
      created_by_run_id: "run-9",
    });
    await seedProposal(runCtx);
    await expect(inTx((r) => r.applyOnly(runCtx, USER))).rejects.toBeInstanceOf(MemoryApplyUnsupportedError);
    expect((await db.pool.query("SELECT count(*)::int AS c FROM memory_entries")).rows[0].c).toBe(0);
  });

  it("applyOnly: applies a same-space run proposal that carries no grant-derived markers", async () => {
    if (!db.available) return;
    await seedRun(db.pool, { id: "run-9", space: SPACE, owner: USER, agent: "agent-1", version: "agent-v1" });
    const runCtx = proposal({
      id: "p-run-ok",
      payload_json: { proposed_content: "from a run", provenance_entries: [userConf] },
      created_by_run_id: "run-9",
    });
    await seedProposal(runCtx);
    const out = await inTx((r) => r.applyOnly(runCtx, USER));
    const row = (await db.pool.query("SELECT content, status, created_from_proposal_id FROM memory_entries WHERE id = $1", [out.memoryId])).rows[0];
    expect(row).toMatchObject({ content: "from a run", status: "active", created_from_proposal_id: "p-run-ok" });
  });

  it("applyOnly: returns the Project scope", async () => {
    if (!db.available) return;
    await db.pool.query(
      "INSERT INTO projects (id, space_id, name, status, created_at, updated_at) VALUES ('project-scope', $1, 'project-scope', 'active', now(), now())",
      [SPACE],
    );
    await seedMainlineRoomsForAllProjects(db.pool);
    const projectScope = proposal({
      id: "p-project",
      payload_json: {
        target_scope: "project",
        target_visibility: "space_shared",
        proposed_content: "x",
        provenance_entries: [userConf],
      },
      project_id: "project-scope",
    });
    await seedProposal(projectScope);
    const result = await inTx((r) => r.applyOnly(projectScope, USER));
    expect(result.scopeType).toBe("project");
    const count = (await db.pool.query("SELECT count(*)::int AS c FROM memory_entries")).rows[0].c;
    expect(count).toBe(1);
  });
});

describe("publication import (real Postgres)", () => {
  async function importWithTrust(sourceTrust: string | null) {
    const { id } = await repo!.applyPublicationImport({
      spaceId: SPACE,
      ownerUserId: USER,
      memoryType: "semantic",
      content: "Imported text",
      namespace: null,
      title: "A note",
      confidence: 0.8,
      importance: 0.4,
      tags: null,
      memoryLayer: "semantic",
      eventTime: null,
      eventType: null,
      sourceTrust,
    });
    const memory = await db.pool.query<{ source_trust: string | null }>(
      "SELECT source_trust FROM memory_entries WHERE id = $1",
      [id],
    );
    const links = await db.pool.query<{ source_type: string; source_trust: string | null }>(
      "SELECT source_type, source_trust FROM provenance_links WHERE target_id = $1",
      [id],
    );
    return { column: memory.rows[0]?.source_trust ?? null, links: links.rows };
  }

  it("keeps the publisher's trust on the row and on its provenance", async () => {
    const imported = await importWithTrust("agent_inferred");
    expect(imported.column).toBe("agent_inferred");
    expect(imported.links).toEqual([{ source_type: "user_confirmation", source_trust: "agent_inferred" }]);
  });

  it("does not default an absent or unknown trust upward", async () => {
    expect((await importWithTrust(null)).column).toBeNull();
    expect((await importWithTrust("made_up")).column).toBeNull();
  });
});
