import { readingGeneratedVersionReadable } from "../src/modules/prompts/reading/generationAuthority.js";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { EvolvableAssetRepository } from "../src/modules/evolution/assetRepository.js";
import { PromptRepository } from "../src/modules/prompts/repository.js";
import type { SpaceUserIdentity } from "../src/modules/routeUtils/common.js";

// Real-Postgres coverage for the prompts facade (server/src/modules/prompts):
// it must only surface 'prompt_template' evolvable assets that carry a
// metadata_json.prompt_type marker (generic evolution-asset callers can
// create 'prompt_template' rows with unrelated content shapes), and it must
// project asset/version fields into the prompt-specific shape. The
// underlying scope/pin resolution matrix is already covered by
// evolvableAssetDb.test.ts and is not re-tested here.

const SPACE = "31111111-1111-4111-8111-111111111111";
const OWNER = "3aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OUTSIDER = "3bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER_SPACE = "32222222-2222-4222-8222-222222222222";


const db = useTestDatabase(import.meta.filename);

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["prompt_deployment_refs", "evolvable_asset_pins", "evolvable_asset_versions", "evolvable_assets", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1,'Main','personal',$3,$3), ($2,'Other','personal',$3,$3)`,
    [SPACE, OTHER_SPACE, now],
  );
  await db.pool.query(
    `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
     VALUES ($1,$1,'active',$3,$3, lower(gen_random_uuid()::text || '@test.invalid'), 'system'), ($2,$2,'active',$3,$3, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
    [OWNER, OUTSIDER, now],
  );
  await db.pool.query(
    `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
     VALUES ($1,$2,$3,'owner','active',$5,$5), ($4,$2,$6,'member','active',$5,$5)`,
    [randomUUID(), SPACE, OWNER, randomUUID(), now, OUTSIDER],
  );
});

function repo(): PromptRepository {
  return new PromptRepository(db.pool, readingGeneratedVersionReadable);
}

function evolvableRepo(): EvolvableAssetRepository {
  return new EvolvableAssetRepository(db.pool, readingGeneratedVersionReadable);
}

const identity: SpaceUserIdentity = { spaceId: SPACE, userId: OWNER };

async function createPromptAsset(
  assetKey: string,
  promptType: string,
  overrides: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  return evolvableRepo().createAsset(identity, {
    asset_type: "prompt_template",
    asset_key: assetKey,
    display_name: assetKey,
    metadata_json: { prompt_type: promptType },
    ...overrides,
  });
}

async function approvedVersion(assetId: string, content: Record<string, unknown>): Promise<string> {
  const version = await evolvableRepo().createVersion(identity, assetId, { scope_type: "space", content_json: content });
  await evolvableRepo().transitionVersionStatus(identity, assetId, version.id as string, { status: "candidate" });
  await evolvableRepo().transitionVersionStatus(identity, assetId, version.id as string, { status: "testing" });
  const now = new Date().toISOString();
  await db.pool.query(`UPDATE evolvable_asset_versions SET status = 'approved', updated_at = $3 WHERE asset_id = $1 AND id = $2`, [
    assetId,
    version.id,
    now,
  ]);
  return version.id as string;
}

describe("Prompt registry facade (real Postgres)", () => {
  it("keeps the current staging ref when a deployment names a proposal that does not exist", async () => {
    if (!db.available) return;
    const asset = await createPromptAsset("test.staging_proposal", "text");
    const v1 = await approvedVersion(asset.id as string, { schema_version: "prompt_asset.v1", prompt_type: "text", template: "v1" });
    const v2 = await approvedVersion(asset.id as string, { schema_version: "prompt_asset.v1", prompt_type: "text", template: "v2" });
    await repo().setDeployment(identity, "test.staging_proposal", "staging", { scope_type: "space", version_id: v1 });

    await expect(repo().setDeployment(identity, "test.staging_proposal", "staging", {
      scope_type: "space", version_id: v2, promoted_from_proposal_id: randomUUID(),
    })).rejects.toMatchObject({ statusCode: 422 });

    const active = await repo().listDeployments(identity, "test.staging_proposal");
    expect(active.map((ref) => [ref.label, ref.version_id])).toEqual([["staging", v1]]);
  });

  it("rolls back once by default, then asks which version instead of swapping back", async () => {
    if (!db.available) return;
    const key = "test.rollback_once";
    const asset = await createPromptAsset(key, "text");
    const v1 = await approvedVersion(asset.id as string, { schema_version: "prompt_asset.v1", prompt_type: "text", template: "v1" });
    const v2 = await approvedVersion(asset.id as string, { schema_version: "prompt_asset.v1", prompt_type: "text", template: "v2" });
    const v3 = await approvedVersion(asset.id as string, { schema_version: "prompt_asset.v1", prompt_type: "text", template: "v3" });
    for (const version of [v1, v2, v3]) {
      await repo().setDeployment(identity, key, "staging", { scope_type: "space", version_id: version });
    }

    const back = await repo().rollbackDeployment(identity, key, { label: "staging", scope_type: "space" });
    expect(back).toMatchObject({ version_id: v2, rolled_back_from_ref_id: expect.any(String) });
    // A second default rollback would return to v3, the version just left.
    await expect(repo().rollbackDeployment(identity, key, { label: "staging", scope_type: "space" }))
      .rejects.toMatchObject({ statusCode: 409 });
    const named = await repo().rollbackDeployment(identity, key, { label: "staging", scope_type: "space", version_id: v1 });
    expect(named).toMatchObject({ version_id: v1 });
  });

  it("stages the built-in version for the Space, never as the global baseline", async () => {
    if (!db.available) return;
    const key = "test.builtin_stage";
    const assetId = randomUUID();
    const versionId = randomUUID();
    await db.pool.query(
      `INSERT INTO evolvable_assets (id, space_id, asset_type, asset_key, display_name, owner_scope_type, status, metadata_json, created_at, updated_at)
       VALUES ($1, NULL, 'prompt_template', $2, $2, 'system', 'active', '{"prompt_type":"text"}'::jsonb, now(), now())`,
      [assetId, key],
    );
    await db.pool.query(
      `INSERT INTO evolvable_asset_versions (id, asset_id, space_id, scope_type, scope_id, version, status, source, content_hash, content_json, created_at, updated_at)
       VALUES ($1, $2, NULL, 'system', NULL, 1, 'approved', 'built_in', 'h', '{"schema_version":"prompt_asset.v1","prompt_type":"text","template":"builtin"}'::jsonb, now(), now())`,
      [versionId, assetId],
    );
    await expect(repo().setDeployment(identity, key, "staging", { scope_type: "system", version_id: versionId }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(repo().setDeployment(identity, key, "staging", { scope_type: "space", version_id: versionId }))
      .resolves.toMatchObject({ scope_type: "space", scope_id: SPACE, version_id: versionId });
  });

  it("hides generic evolvable_assets rows that have no prompt_type marker", async () => {
    if (!db.available) return;
    await evolvableRepo().createAsset(identity, {
      asset_type: "prompt_template",
      asset_key: "academic.paper_screening_assistant",
      display_name: "Paper Screening Assistant",
    });

    const list = await repo().listAssets(identity, {});
    expect(list).toHaveLength(0);
    await expect(repo().getAsset(identity, "academic.paper_screening_assistant")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("lists prompt-registry assets and filters by prompt_type", async () => {
    if (!db.available) return;
    await createPromptAsset("custom.text", "text");
    await createPromptAsset("retrieval.query_rewrite", "retrieval_query");

    const all = await repo().listAssets(identity, {});
    expect(all.map((a) => a.asset_key)).toEqual(
      expect.arrayContaining(["custom.text", "retrieval.query_rewrite"]),
    );

    const filtered = await repo().listAssets(identity, { promptType: "retrieval_query" });
    expect(filtered.map((a) => a.asset_key)).toEqual(["retrieval.query_rewrite"]);
  });

  it("rejects an invalid prompt_type filter", async () => {
    if (!db.available) return;
    await expect(repo().listAssets(identity, { promptType: "not_a_type" })).rejects.toMatchObject({ statusCode: 422 });
  });

  it("returns asset detail with metadata_json and projects version content", async () => {
    if (!db.available) return;
    const asset = await createPromptAsset("custom.general", "text");
    await approvedVersion(asset.id as string, {
      schema_version: "prompt_asset.v1",
      prompt_type: "text",
      template: "Hello {{name}}",
    });

    const detail = await repo().getAsset(identity, "custom.general");
    expect(detail).toMatchObject({ asset_key: "custom.general", prompt_type: "text" });
    expect(detail.metadata_json).toEqual({ prompt_type: "text" });

    const versions = await repo().listVersions(identity, "custom.general");
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ status: "approved", source: "user_authored" });
    expect((versions[0].content as Record<string, unknown>).prompt_type).toBe("text");
  });

  it("rejects unknown asset keys and cross-space asset keys with 404", async () => {
    if (!db.available) return;
    await expect(repo().getAsset(identity, "does.not.exist")).rejects.toMatchObject({ statusCode: 404 });

    await createPromptAsset("custom.private", "text");
    const otherIdentity: SpaceUserIdentity = { spaceId: OTHER_SPACE, userId: OWNER };
    await expect(repo().getAsset(otherIdentity, "custom.private")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("previews a shared prompt with the latest version the caller may see, not another Space's", async () => {
    if (!db.available) return;
    const assetId = randomUUID();
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO evolvable_assets (
         id, space_id, asset_type, asset_key, display_name, description, owner_scope_type, owner_scope_id,
         status, metadata_json, created_at, updated_at
       ) VALUES ($1, NULL, 'prompt_template', 'shared.preview', 'shared.preview', NULL, 'system', NULL, 'active', '{"prompt_type":"text"}'::jsonb, $2, $2)`,
      [assetId, now],
    );
    const insertVersion = (spaceId: string | null, scopeType: string, version: number, template: string) =>
      db.pool.query(
        `INSERT INTO evolvable_asset_versions (
           id, asset_id, space_id, scope_type, scope_id, version, status, source, content_json, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $3, $5, 'approved', 'built_in', $6::jsonb, $7, $7)`,
        [randomUUID(), assetId, spaceId, scopeType, version,
          JSON.stringify({ schema_version: "prompt_asset.v1", prompt_type: "text", template }), now],
      );
    await insertVersion(null, "system", 1, "Built-in text");
    await insertVersion(OTHER_SPACE, "space", 2, "Other Space's customisation");

    const preview = await repo().renderPreview(identity, "shared.preview", {});
    expect(preview.rendered_text).toBe("Built-in text");
  });

  it("does not expose user-owned prompt assets to other users in the same space", async () => {
    if (!db.available) return;
    await createPromptAsset("private.owner_prompt", "text", { owner_scope_type: "user" });

    const outsiderIdentity: SpaceUserIdentity = { spaceId: SPACE, userId: OUTSIDER };
    await expect(repo().getAsset(outsiderIdentity, "private.owner_prompt")).rejects.toMatchObject({ statusCode: 404 });
    const outsiderList = await repo().listAssets(outsiderIdentity, {});
    expect(outsiderList.map((asset) => asset.asset_key)).not.toContain("private.owner_prompt");
  });
});
