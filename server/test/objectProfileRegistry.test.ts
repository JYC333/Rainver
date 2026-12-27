import { fakeDbPool } from "./support/fakePool.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeAuthRepository } from "./support/routeFakes.js";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "../src/config.js";
import { getDbPool } from "../src/db/pool.js";
import { __setAuthRepositoryForTests } from "../src/modules/auth/identity.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { knowledgeModule } from "../src/modules/knowledge/index.js";
import { registerKnowledgeProposalAppliers } from "../src/modules/knowledge/proposalApplier.js";
import { ProposalApplierRegistry } from "../src/modules/proposals/applierRegistry.js";
import { PgProposalApplyService } from "../src/modules/proposals/applyService.js";
import type { ApplyProposal } from "../src/modules/memory/memoryApplyRepository.js";
import { useReviewPacketDatabase } from "./support/reviewPacketDatabase.js";
import { insertProposalRow } from "../src/modules/proposals/reviewPackets.js";
import { __setContentCreationContextResolverForTests } from "../src/modules/access/creationContext.js";

vi.mock("../src/db/pool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/pool.js")>();
  // The real-database tests below use the pool of their own database.
  return { ...actual, getDbPool: vi.fn(actual.getDbPool) };
});

let app: FastifyInstance | undefined;

beforeEach(() => {
  __setContentCreationContextResolverForTests(async (_db, input) => ({
    spaceId: input.requestSpaceId,
    projectId: input.projectId ?? null,
    visibility: input.wholeSpace || input.projectId ? "space_shared" : "private",
  }));
});

afterEach(async () => {
  __setAuthRepositoryForTests(null);
  __setContentCreationContextResolverForTests(null);
  vi.mocked(getDbPool).mockReset();
  await app?.close();
  app = undefined;
});

class ObjectProfileApplyFakeDb {
  readonly objectProfiles = new Map<string, Record<string, unknown>>();
  readonly relationHints = new Map<string, Record<string, unknown>>();
  readonly writes: string[] = [];

  async query(sql: string, params: readonly unknown[] = []) {
    const norm = sql.replace(/\s+/g, " ").trim();
    if (norm.startsWith("SELECT id FROM space_object_profiles")) {
      const exists = [...this.objectProfiles.values()].find((row) =>
        row.space_id === params[0] &&
        row.base_object_type === params[1] &&
        row.key === params[2]
      );
      return { rows: exists ? [{ id: exists.id }] : [], rowCount: exists ? 1 : 0 };
    }
    if (norm.startsWith("INSERT INTO space_object_profiles")) {
      this.writes.push("object_profile_create");
      const row = {
        id: params[0],
        space_id: params[1],
        key: params[2],
        label: params[3],
        description: params[4],
        base_object_type: params[5],
        status: params[6],
        version: 1,
        field_schema_json: JSON.parse(String(params[7])),
        extraction_policy_json: JSON.parse(String(params[8])),
        retrieval_policy_json: JSON.parse(String(params[9])),
        ui_config_json: JSON.parse(String(params[10])),
        created_by_user_id: params[11],
        created_from_proposal_id: params[12],
        updated_from_proposal_id: params[12],
        created_at: params[13],
        updated_at: params[13],
      };
      this.objectProfiles.set(String(row.id), row);
      return { rows: [], rowCount: 1 };
    }
    if (norm.startsWith("INSERT INTO space_object_profile_relation_hints")) {
      this.writes.push("relation_hint_create");
      const row = {
        id: params[0],
        space_id: params[1],
        object_profile_id: params[2],
        endpoint_object_type: params[3],
        endpoint_object_profile_id: params[4],
        link_type: params[5],
        direction: params[6],
        confidence_default: params[7],
        required: params[8],
        created_at: params[9],
      };
      this.relationHints.set(String(row.id), row);
      return { rows: [], rowCount: 1 };
    }
    if (norm.startsWith("DELETE FROM space_object_profile_relation_hints")) {
      this.writes.push("relation_hint_delete");
      for (const [id, row] of this.relationHints.entries()) {
        if (row.space_id === params[0] && row.object_profile_id === params[1]) this.relationHints.delete(id);
      }
      return { rows: [], rowCount: 1 };
    }
    if (norm.startsWith("SELECT id, space_id, key, label")) {
      const row = this.objectProfiles.get(String(params[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (norm.startsWith("UPDATE space_object_profiles SET label")) {
      this.writes.push("object_profile_update");
      const row = this.objectProfiles.get(String(params[0]));
      if (row) {
        row.label = params[2];
        row.description = params[3];
        row.status = params[4];
        row.field_schema_json = JSON.parse(String(params[5]));
        row.extraction_policy_json = JSON.parse(String(params[6]));
        row.retrieval_policy_json = JSON.parse(String(params[7]));
        row.ui_config_json = JSON.parse(String(params[8]));
        row.version = Number(row.version) + 1;
        row.updated_from_proposal_id = params[9];
        row.updated_at = params[10];
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (norm.startsWith("UPDATE space_object_profiles SET status")) {
      this.writes.push(`object_profile_${String(params[2])}`);
      const row = this.objectProfiles.get(String(params[0]));
      if (row) {
        row.status = params[2];
        row.version = Number(row.version) + 1;
        row.updated_from_proposal_id = params[3];
        row.updated_at = params[4];
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  }
}

describe("object kind proposal applier", () => {
  it("rejects object kind registry keys outside the canonical subtype set", async () => {
    const db = new ObjectProfileApplyFakeDb();

    await expect(apply(db, proposal("object_profile_create", {
      operation: "object_profile_create",
      key: "vendor_profile",
      label: "Vendor profile",
      base_object_type: "knowledge_item",
    }))).rejects.toThrow(/canonical knowledge_item subtype/);

    expect(db.writes).toEqual([]);
  });

  it("rejects schema config with executable fields", async () => {
    const db = new ObjectProfileApplyFakeDb();

    await expect(apply(db, proposal("object_profile_create", {
      operation: "object_profile_create",
      key: "concept",
      label: "Bad kind",
      base_object_type: "knowledge_item",
      field_schema: { sql_query: "SELECT * FROM hidden" },
    }))).rejects.toThrow(/not allowed in object schema config/);

    expect(db.writes).toEqual([]);
  });

  it("updates and deprecates object kinds through explicit proposals", async () => {
    const db = new ObjectProfileApplyFakeDb();
    const created = await apply(db, proposal("object_profile_create", {
      operation: "object_profile_create",
      key: "metric",
      label: "Metric",
      base_object_type: "claim",
    }));
    const profileId = String((created.result.object_profile as Record<string, unknown>).id);

    const updated = await apply(db, proposal("object_profile_update", {
      operation: "object_profile_update",
      target_profile_id: profileId,
      label: "Reviewed metric claim",
    }));
    expect(updated.result.object_profile).toMatchObject({ label: "Reviewed metric claim", version: 2 });

    const deprecated = await apply(db, proposal("object_profile_deprecate", {
      operation: "object_profile_deprecate",
      target_profile_id: profileId,
    }));
    expect(deprecated.result.object_profile).toMatchObject({ status: "deprecated", version: 3 });
  });

  it("applies relation hints as object kind registry config", async () => {
    const db = new ObjectProfileApplyFakeDb();
    const endpoint = await apply(db, proposal("object_profile_create", {
      operation: "object_profile_create",
      key: "summary",
      label: "Summary",
      base_object_type: "knowledge_item",
    }));
    const endpointKindId = String((endpoint.result.object_profile as Record<string, unknown>).id);

    const created = await apply(db, proposal("object_profile_create", {
      operation: "object_profile_create",
      key: "decision",
      label: "Decision",
      base_object_type: "knowledge_item",
      relation_hints: [{
        endpoint_object_type: "knowledge_item",
        endpoint_object_profile_id: endpointKindId,
        link_type: "supports",
        direction: "from",
        confidence_default: 0.7,
        required: true,
      }],
    }));
    const sourceKindId = String((created.result.object_profile as Record<string, unknown>).id);

    expect([...db.relationHints.values()]).toEqual([
      expect.objectContaining({
        object_profile_id: sourceKindId,
        endpoint_object_profile_id: endpointKindId,
        link_type: "supports",
        required: true,
      }),
    ]);

    await apply(db, proposal("object_profile_update", {
      operation: "object_profile_update",
      target_profile_id: sourceKindId,
      relation_hints: [{
        endpoint_object_type: "source",
        link_type: "references",
        direction: "either",
      }],
    }));

    expect([...db.relationHints.values()]).toEqual([
      expect.objectContaining({
        object_profile_id: sourceKindId,
        endpoint_object_type: "source",
        endpoint_object_profile_id: null,
        link_type: "references",
        direction: "either",
        required: false,
      }),
    ]);
    expect(db.writes).toEqual([
      "object_profile_create",
      "object_profile_create",
      "relation_hint_create",
      "object_profile_update",
      "relation_hint_delete",
      "relation_hint_create",
    ]);
  });

  it("applies a relation hint toward every retrievable base type the proposal accepted", async () => {
    // Proposal creation validates endpoints against the ontology registry, so
    // an Inquiry Thread endpoint is accepted there; the applier has to agree.
    const db = new ObjectProfileApplyFakeDb();
    await apply(db, proposal("object_profile_create", {
      operation: "object_profile_create",
      key: "summary",
      label: "Summary",
      base_object_type: "knowledge_item",
      relation_hints: [{ endpoint_object_type: "inquiry_thread", link_type: "references", direction: "to" }],
    }));

    expect([...db.relationHints.values()]).toEqual([
      expect.objectContaining({ endpoint_object_type: "inquiry_thread", link_type: "references" }),
    ]);
  });

  it("activates draft object kinds through update proposals only", async () => {
    const db = new ObjectProfileApplyFakeDb();
    const created = await apply(db, proposal("object_profile_create", {
      operation: "object_profile_create",
      key: "fact",
      label: "Draft fact",
      base_object_type: "claim",
      status: "draft",
    }));
    const profileId = String((created.result.object_profile as Record<string, unknown>).id);

    const activated = await apply(db, proposal("object_profile_update", {
      operation: "object_profile_update",
      target_profile_id: profileId,
      status: "active",
    }));

    expect(activated.result.object_profile).toMatchObject({ status: "active", version: 2 });
    await expect(apply(db, proposal("object_profile_update", {
      operation: "object_profile_update",
      target_profile_id: profileId,
      status: "active",
    }))).rejects.toThrow(/only draft object kinds can be activated/);
  });
});

describe("object kind proposal routes", () => {
  // Knowledge and object-kind proposal submission now run through formal
  // operation adapters; see knowledgeProposalOperationsDb and objectSchemaOperationsDb.

  it.each([
    { versions: [2, 7, 4], schemaVersion: 7 },
    { versions: [], schemaVersion: 0 },
  ])("exports object schema version $schemaVersion without private content or proposal history", async ({ versions, schemaVersion }) => {
    __setAuthRepositoryForTests(fakeAuthRepository("admin"));
    mockPool((sql) => {
      if (/FROM space_object_profiles/.test(sql) && /status <> 'archived'/.test(sql)) {
        return {
          rows: versions.map((version, index) => objectProfileRow({
            id: index === 0 ? "kind-decision" : `kind-${index}`,
            key: index === 0 ? "decision" : `decision_${index}`,
            version,
            label: "Decision",
            base_object_type: "knowledge_item",
            field_schema_json: { fields: [{ key: "risk", type: "string" }] },
          })),
          rowCount: versions.length,
        };
      }
      if (/FROM space_object_profile_relation_hints h/.test(sql)) {
        return {
          rows: [{
            id: "hint-1",
            object_profile_id: "kind-decision",
            endpoint_object_type: "source",
            endpoint_object_profile_id: null,
            endpoint_object_profile_key: null,
            link_type: "references",
            direction: "from",
            confidence_default: 0.55,
            required: false,
          }],
          rowCount: 1,
        };
      }
      return undefined;
    });
    app = buildModuleServer(config(), [knowledgeModule]);

    const res = await app.inject({ method: "GET", url: "/api/v1/knowledge/object-schema/export" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.format).toBe("rainver.object_schema.v1");
    expect(body.object_schema_version).toBe(schemaVersion);
    expect(body.object_profiles).toHaveLength(versions.length);
    if (versions.length) expect(body.object_profiles[0]).toEqual(
      expect.objectContaining({
        key: "decision",
        field_schema: { fields: [{ key: "risk", type: "string" }] },
        relation_hints: [expect.objectContaining({ endpoint_object_type: "source", link_type: "references" })],
      }),
    );
    expect(JSON.stringify(body)).not.toContain("created_by_user_id");
    expect(JSON.stringify(body)).not.toContain("created_from_proposal_id");
  });

  it("returns relation hints on object kind list responses", async () => {
    __setAuthRepositoryForTests(fakeAuthRepository("member"));
    mockPool((sql) => {
      if (/FROM space_object_profile_relation_hints h/.test(sql)) {
        return {
          rows: [{
            id: "hint-1",
            object_profile_id: "kind-1",
            endpoint_object_type: "source",
            endpoint_object_profile_id: null,
            endpoint_object_profile_key: null,
            link_type: "references",
            direction: "from",
            confidence_default: 0.55,
            required: false,
          }],
          rowCount: 1,
        };
      }
      if (/count\(\*\)::text AS total FROM space_object_profiles/.test(sql)) {
        return { rows: [{ total: "1" }], rowCount: 1 };
      }
      if (/FROM space_object_profiles/.test(sql)) {
        return { rows: [objectProfileRow({ id: "kind-1" })], rowCount: 1 };
      }
      return undefined;
    });
    app = buildModuleServer(config(), [knowledgeModule]);

    const res = await app.inject({ method: "GET", url: "/api/v1/knowledge/object-schema/profiles" });

    expect(res.statusCode).toBe(200);
    expect(res.json().items[0].relation_hints).toEqual([
      expect.objectContaining({ id: "hint-1", endpoint_object_type: "source", link_type: "references" }),
    ]);
  });

});

describe("persisted object kind proposals", () => {
  const packetDatabase = useReviewPacketDatabase(import.meta.url);

  it("marks generic object kind proposals accepted and prevents replay", async () => {
    const pool = packetDatabase.database.pool;
    const pending = await insertProposalRow(pool, {
      spaceId: "space-1",
      proposalType: "object_profile_create",
      title: "Create object kind",
      riskLevel: "high",
      payload: {
        operation: "object_profile_create",
        key: "decision",
        label: "Decision",
        base_object_type: "knowledge_item",
        field_schema: { fields: [{ key: "risk", type: "string" }] },
      },
      rationale: "Object kind creation requested.",
      createdByUserId: "user-1",
      visibility: "space_shared",
    });
    vi.mocked(getDbPool).mockReturnValue(pool);
    const registry = new ProposalApplierRegistry();
    registerKnowledgeProposalAppliers(registry);
    const service = new PgProposalApplyService(config(), registry);
    const spaceObjects = async () => (await pool.query("SELECT id FROM space_objects WHERE space_id = 'space-1'")).rows;
    const objectsBefore = await spaceObjects();

    const first = await service.accept(pending.id, { spaceId: "space-1", userId: "user-1" });

    expect(first?.proposal).toMatchObject({ id: pending.id, status: "accepted" });
    expect(first?.result_type).toBe("object_profile");
    // A kind is registry config only: no canonical Space Object is written.
    expect(first?.result).toMatchObject({
      registry_write_performed: true,
      canonical_domain_write_performed: false,
      object_profile: { key: "decision", base_object_type: "knowledge_item", version: 1 },
    });
    expect(await spaceObjects()).toEqual(objectsBefore);
    expect((await pool.query(
      "SELECT base_object_type, version, field_schema_json FROM space_object_profiles WHERE space_id = 'space-1'",
    )).rows).toEqual([{ base_object_type: "knowledge_item", version: 1, field_schema_json: { fields: [{ key: "risk", type: "string" }] } }]);
    expect((await pool.query("SELECT status, reviewed_by FROM proposals WHERE id = $1", [pending.id])).rows)
      .toEqual([{ status: "accepted", reviewed_by: "user-1" }]);
    const profiles = async () => (await pool.query("SELECT key, created_from_proposal_id FROM space_object_profiles WHERE space_id = 'space-1'")).rows;
    expect(await profiles()).toEqual([{ key: "decision", created_from_proposal_id: pending.id }]);

    const replay = await service.accept(pending.id, { spaceId: "space-1", userId: "user-1" });

    expect(replay).toBeNull();
    expect(await profiles()).toHaveLength(1);
  });
});

async function apply(db: ObjectProfileApplyFakeDb, p: ApplyProposal) {
  const registry = new ProposalApplierRegistry();
  registerKnowledgeProposalAppliers(registry);
  return registry.apply({
    config: loadConfig({
      SERVER_DATABASE_URL: "postgresql://server@db:5432/rainver",
      SERVER_INTERNAL_TOKEN: "internal-token",
    }),
    db: db as never,
    proposal: p,
    userId: "user-1",
  });
}

function proposal(proposalType: string, payload: Record<string, unknown>): ApplyProposal {
  return {
    id: "proposal-1",
    space_id: "space-1",
    proposal_type: proposalType,
    title: proposalType,
    project_folder_id: null,
    project_id: null,
    created_by_user_id: "user-1",
    visibility: "space_shared",
    owner_user_id: null,
    created_by_run_id: null,
    payload_json: payload,
  };
}

function config() {
  return loadConfig({ SERVER_DATABASE_URL: "postgresql://server@db:5432/rainver" });
}

interface Handler {
  (sql: string, params: readonly unknown[]): { rows: unknown[]; rowCount: number } | undefined;
}

function mockPool(handler: Handler): void {
  const query = async (sql: string, params: readonly unknown[] = []) =>
    handler(sql, params) ?? { rows: [], rowCount: 0 };
  vi.mocked(getDbPool).mockReturnValue(fakeDbPool({
    query,
    connect: async () => ({
      query,
      release: () => undefined,
    }),
  } as never));
}


function objectProfileRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "kind-1",
    space_id: "space-1",
    key: "decision",
    label: "Decision",
    description: null,
    base_object_type: "knowledge_item",
    status: "active",
    version: 1,
    field_schema_json: {},
    extraction_policy_json: {},
    retrieval_policy_json: {},
    ui_config_json: {},
    created_by_user_id: "user-1",
    created_from_proposal_id: "proposal-create",
    updated_from_proposal_id: "proposal-create",
    created_at: "2026-06-27T00:00:00.000Z",
    updated_at: "2026-06-27T00:00:00.000Z",
    ...overrides,
  };
}
