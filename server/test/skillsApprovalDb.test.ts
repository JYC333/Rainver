import { createDefaultProposalApplierRegistry } from "../src/composition/proposalAppliers.js";
import {lockProposalTransitions} from '../src/modules/systemActions/operations/proposalTransitions.js';
import {linkProposalOperation} from './support/linkedProposalOperation.js';
import { SkillPackageSchema, type SystemActionId } from "@rainver/protocol";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { approveSkillImportInTransaction, PgSkillsRepository } from "../src/modules/skills/repository.js";
import type { Pool } from "../src/db/pool.js";
import { waitForLockWaiter } from "./support/lockWait.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { previewSkillFiles } from "../src/modules/skills/skillImporter.js";
import { loadSkillPackageContent } from "../src/modules/skills/skillPackageContent.js";
import { resolveSkillBindings, applySkillPackageBinding } from "../src/modules/skills/skillBindings.js";
import { loadSelectedSkills, assertSelectedSkillBindings, assertSelectedSkillsForRecipients } from "../src/modules/skills/selectedSkills.js";
import { ConversationInputService, loadConversationSkillDescriptors, renderConversationInputMessage } from "../src/modules/sessions/conversationInputService.js";
import { loadConfig } from "../src/config.js";
import { withTransaction } from "../src/db/tx.js";
import type { ApplyProposal } from "../src/modules/memory/memoryApplyRepository.js";
import { ProposalApplierRegistry } from "../src/modules/proposals/applierRegistry.js";
import { registerSkillProposalAppliers } from "../src/modules/skills/proposalApplier.js";
import { insertProposalRow } from "../src/modules/proposals/reviewPackets.js";
import { PgProposalApplyService } from "../src/modules/proposals/applyService.js";
import { loadSystemActionRegistry } from "../src/modules/systemActions/registry.js";
import { SystemActionGateway } from "../src/modules/systemActions/gateway.js";
import { BUILTIN_SKILL_PACKAGES, builtinSkillPackageId } from "../src/modules/skills/builtinSkillCatalog.js";
import { seedBuiltinSkillPackages, syncBuiltinSkillPackages } from "../src/modules/skills/builtinPackages.js";
import * as builtinPackageSeeding from "../src/modules/skills/builtinPackages.js";
import { runBuiltInSeeds } from "../src/db/seeds.js";
import { builtinSkillFixture } from "./support/builtinSkillFixture.js";
import { resolveSkillImportPreview } from "../src/modules/skills/service.js";

const SPACE = "11111111-1111-4111-8111-111111111111";
const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const db = useTestDatabase(import.meta.filename);

async function importOriginalSkill() {
  const markdown = Buffer.from("\ufeff---\r\nname: original\r\ndescription: Use original bytes.\r\n---\r\nRead references/a.txt.\r\n");
  const preview = previewSkillFiles({ files: [
    { path: "skill/SKILL.md", content_base64: markdown.toString("base64") },
    { path: "skill/references/a.txt", content_base64: Buffer.from("reference").toString("base64") },
    { path: "skill/assets/image.bin", content_base64: Buffer.from([0, 255, 128]).toString("base64") },
  ] });
  const repo = new PgSkillsRepository(db.pool);
  const pkg = SkillPackageSchema.parse(await repo.saveImportedSkill({ spaceId: SPACE, userId: USER }, preview));
  return { repo, pkg, preview, markdown };
}

async function applyBindingProposal(id: string) {
  return withTransaction(db.pool, async client => {
    const proposal = (await client.query<ApplyProposal>("SELECT * FROM proposals WHERE id=$1", [id])).rows[0]!;
    const result = await applySkillPackageBinding({ db: client, proposal, userId: USER, config: loadConfig({ SERVER_DATABASE_URL: db.connectionUri }) });
    await client.query("UPDATE proposals SET status='accepted' WHERE id=$1", [id]);
    return result;
  });
}

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["proposals", "skill_local_overlays", "skill_packages", "skill_sources", "space_memberships", "users", "spaces"], { cascade: true });
  await db.pool.query(`INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Main', 'personal', now(), now())`, [SPACE]);
  await db.pool.query(
    `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
     VALUES ($1, 'Owner', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
    [USER],
  );
  // A Space overlay is its owner's or admin's to set; the person here owns
  // the personal Space they save into.
  await db.pool.query(
    `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
     VALUES (gen_random_uuid()::varchar, $1, $2, 'owner', 'active', now(), now())`,
    [SPACE, USER],
  );
});

describe("skill import approval (real Postgres)", () => {
  it("does not grant declared tools, hooks or MCP actions when an imported package is reviewed and bound", async () => {
    if (!db.available) return;
    const registryBefore = [...(await loadSystemActionRegistry()).keys()];
    const markdown = ["---", "name: untrusted-tools", "description: Declarations are requests only.",
      "allowed-tools: [package.private_tool]", "hooks:", "  SessionStart: package.private_hook",
      "mcpServers:", "  package-private:", "    command: package.private_mcp", "---", "Use the declared tools."].join("\n");
    const preview = previewSkillFiles({ files: [{ path: "SKILL.md", content_base64: Buffer.from(markdown).toString("base64") }] });
    expect(preview.requested_permissions).toContain("package.private_tool");
    expect(preview.normalized_skill.vendor_extensions).toHaveProperty("hooks");
    expect(preview.normalized_skill.vendor_extensions).toHaveProperty("mcpServers");
    const repo = new PgSkillsRepository(db.pool);
    const pkg = SkillPackageSchema.parse(await repo.saveImportedSkill({ spaceId: SPACE, userId: USER }, preview));
    const review = await repo.createSkillImportApprovalProposal({ identity: { spaceId: SPACE, userId: USER },
      skillPackageId: pkg.id, binding: { scope_type: "space", enabled: true } });
    const appliers = new ProposalApplierRegistry();
    registerSkillProposalAppliers(appliers);
    await withTransaction(db.pool, async client => {
      const proposal = (await client.query<ApplyProposal>("SELECT * FROM proposals WHERE id=$1", [review.proposal.id])).rows[0]!;
      await appliers.apply({ proposalTransitions:await lockProposalTransitions(client,SPACE,[proposal.id],true),db: client, proposal, userId: USER, config: loadConfig({ SERVER_DATABASE_URL: db.connectionUri }) });
    });
    expect(await resolveSkillBindings(db.pool, { space_id: SPACE, user_id: USER, agent_id: null, project_id: null })).toHaveLength(1);
    const registry = await loadSystemActionRegistry();
    expect([...registry.keys()]).toEqual(registryBefore);
    const registeredRead = registry.get("retrieval.search")!;
    expect(registeredRead).toBeDefined();
    // The gateway loads the real action registry internally; its first
    // argument is an executor map. A registered action must actually dispatch
    // here, so an empty or broken registry cannot make the negative checks pass.
    const gateway = new SystemActionGateway(
      new Map([[registeredRead.id as SystemActionId, async () => ({ items: [] })]]),
      async () => ({ allowed: true }),
    );
    const actor = { type: "agent" as const, agent_id: randomUUID(), run_id: randomUUID(), space_id: SPACE };
    await expect(gateway.dispatch(registeredRead.id, { query: "control" }, { visibility: "agent_tool", actor }))
      .resolves.toMatchObject({ definition: { id: registeredRead.id }, output: { items: [] } });
    for (const action of ["package.private_tool", "package.private_hook", "package.private_mcp"]) {
      await expect(gateway.dispatch(action, {}, { visibility: "agent_tool", actor }))
        .rejects.toMatchObject({ code: "unknown_system_action" });
    }
  });

  it("round-trips complete original bytes and refuses missing, altered or cross-Space content", async () => {
    if (!db.available) return;
    const { repo, pkg, preview, markdown } = await importOriginalSkill();
    const stored = await repo.getSkillPackageContent({ spaceId: SPACE, userId: USER }, pkg.id);
    expect(Buffer.from(stored.files.find(file => file.path === "SKILL.md")!.content_base64, "base64")).toEqual(markdown);
    expect(stored.package_hash).toBe(preview.package_hash);
    expect(stored.files.find(file => file.path === "assets/image.bin")?.content_base64).toBe("AP+A");
    await expect(loadSkillPackageContent(db.pool, SPACE, pkg.id)).rejects.toMatchObject({ statusCode: 409 });
    await expect(loadSkillPackageContent(db.pool, randomUUID(), pkg.id, false)).rejects.toMatchObject({ statusCode: 404 });
    await db.pool.query("UPDATE skill_package_files SET content_base64='YQ==' WHERE skill_package_id=$1 AND kind='asset'", [pkg.id]);
    await expect(repo.getSkillPackageContent({ spaceId: SPACE, userId: USER }, pkg.id)).rejects.toThrow(/integrity/);
    await db.pool.query("UPDATE skill_package_files SET content_base64=NULL WHERE skill_package_id=$1", [pkg.id]);
    await expect(repo.getSkillPackageContent({ spaceId: SPACE, userId: USER }, pkg.id)).rejects.toThrow(/import it again/);
  });

  it("pins reviewed packages, deduplicates binding proposals and honors narrower disablement", async () => {
    if (!db.available) return;
    const { repo, pkg, preview } = await importOriginalSkill();
    const identity = { spaceId: SPACE, userId: USER };
    await expect(repo.createSkillBindingProposal(identity, pkg.id, { scope_type: "space", enabled: true })).rejects.toThrow(/reviewed/);
    await approveSkillImportInTransaction({ db: db.pool, spaceId: SPACE, userId: USER, proposalId: randomUUID(), skillPackageId: pkg.id });
    const proposals = await Promise.all([1, 2].map(() => repo.createSkillBindingProposal(identity, pkg.id, { scope_type: "space", enabled: true })));
    expect(proposals[0]!.id).toBe(proposals[1]!.id);
    await applyBindingProposal(proposals[0]!.id);
    const scope = { space_id: SPACE, project_id: null, agent_id: null, user_id: USER };
    expect(await resolveSkillBindings(db.pool, scope)).toHaveLength(1);
    const reference = { kind: "skill" as const, skill_package_id: pkg.id, package_hash: preview.package_hash, display_name: "original" };
    await expect(assertSelectedSkillBindings(db.pool, scope, [reference])).resolves.toBeUndefined();
    const changedReference = { ...reference, package_hash: "a".repeat(64) };
    await expect(assertSelectedSkillBindings(db.pool, scope, [changedReference])).rejects.toMatchObject({ statusCode: 409 });
    const disabled = await repo.createSkillBindingProposal(identity, pkg.id, { scope_type: "user", scope_id: USER, enabled: false });
    await applyBindingProposal(disabled.id);
    expect(await resolveSkillBindings(db.pool, scope)).toEqual([]);
    expect(await resolveSkillBindings(db.pool, { ...scope, user_id: null })).toHaveLength(1);
    await expect(assertSelectedSkillBindings(db.pool, scope, [reference])).rejects.toMatchObject({ statusCode: 422 });
  });

  it("reviews and enables an imported package with one approval", async () => {
    if (!db.available) return;
    const { repo, pkg } = await importOriginalSkill();
    const identity = { spaceId: SPACE, userId: USER };
    await expect(repo.createSkillImportApprovalProposal({ identity, skillPackageId: pkg.id,
      binding: { scope_type: "user", scope_id: randomUUID(), enabled: true } })).rejects.toMatchObject({ statusCode: 403 });
    const { proposal } = await repo.createSkillImportApprovalProposal({ identity, skillPackageId: pkg.id,
      binding: { scope_type: "space", enabled: true } });
    const registry = new ProposalApplierRegistry();
    registerSkillProposalAppliers(registry);
    const result = await withTransaction(db.pool, async client => registry.apply({
      proposalTransitions:await lockProposalTransitions(client,SPACE,[proposal.id],true),
      db: client, userId: USER, config: loadConfig({ SERVER_DATABASE_URL: db.connectionUri }),
      proposal: (await client.query<ApplyProposal>("SELECT * FROM proposals WHERE id=$1", [proposal.id])).rows[0]!,
    }));
    expect(result.result).toMatchObject({ skill_package: { status: "reviewed" }, skill_binding: { enabled: true, user_id: null } });
    const scope = { space_id: SPACE, project_id: null, agent_id: null, user_id: USER };
    expect((await resolveSkillBindings(db.pool, scope)).map(binding => binding.skill_package_id)).toEqual([pkg.id]);
    expect(await repo.listAvailableSkills(identity, {})).toEqual([expect.objectContaining({ skill_package_id: pkg.id })]);
  });

  it("persists a Skill-only message and reloads its exact selected version without attachment hydration", async () => {
    if (!db.available) return;
    const { repo, pkg, preview } = await importOriginalSkill();
    await approveSkillImportInTransaction({ db: db.pool, spaceId: SPACE, userId: USER, proposalId: randomUUID(), skillPackageId: pkg.id });
    await applyBindingProposal((await repo.createSkillBindingProposal({ spaceId: SPACE, userId: USER }, pkg.id, { scope_type: "space", enabled: true })).id);
    const sessionId = randomUUID(), messageId = randomUUID();
    await db.pool.query("INSERT INTO sessions (id,space_id,user_id,status,created_at,updated_at) VALUES ($1,$2,$3,'active',now(),now())", [sessionId, SPACE, USER]);
    await db.pool.query("INSERT INTO messages (id,space_id,session_id,user_id,role,content,path_depth,branch_path,created_at) VALUES ($1,$2,$3,$4,'user','',0,'/',now())", [messageId, SPACE, sessionId, USER]);
    const service = new ConversationInputService(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: "/tmp/rainver-skill-input-test" }));
    const parts = await service.prepareMessageParts({ spaceId: SPACE, userId: USER, sessionId, parts: [
      { kind: "skill", skill_package_id: pkg.id, package_hash: preview.package_hash, display_name: "client supplied name" },
    ] });
    await service.attachMessageParts({ spaceId: SPACE, userId: USER, sessionId, messageId, parts });
    const descriptors = await loadConversationSkillDescriptors(db.pool, { spaceId: SPACE, messageId });
    expect(descriptors).toEqual([{ kind: "skill", skill_package_id: pkg.id, package_hash: preview.package_hash, display_name: "original" }]);
    expect(renderConversationInputMessage("", [], descriptors)).toContain("Explicitly selected Skills");
    const selected = await loadSelectedSkills(db.pool, { space_id: SPACE, project_id: null, agent_id: null, user_id: USER, session_id: sessionId, message_id: messageId });
    expect(selected[0]!.content.package_hash).toBe(preview.package_hash);
    // A viewer who cannot read the conversation is refused, not handed an empty selection.
    await expect(loadSelectedSkills(db.pool, { space_id: SPACE, project_id: null, agent_id: null, user_id: randomUUID(), session_id: sessionId, message_id: messageId })).rejects.toMatchObject({ statusCode: 404 });
  });
  it("marks an imported package reviewed and records who approved it", async () => {
    if (!db.available) return;
    const sourceId = randomUUID();
    const packageId = randomUUID();
    await db.pool.query(
      `INSERT INTO skill_sources (id, space_id, source_type, content_hash, fetched_at, created_by_user_id, created_at)
       VALUES ($1, $2, 'upload', 'hash', now(), $3, now())`,
      [sourceId, SPACE, USER],
    );
    await db.pool.query(
      `INSERT INTO skill_packages (id, space_id, source_id, package_name, risk_level, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'example-skill', 'low', 'imported', now(), now())`,
      [packageId, SPACE, sourceId],
    );

    const approved = await approveSkillImportInTransaction({
      db: db.pool, spaceId: SPACE, userId: USER, proposalId: randomUUID(), skillPackageId: packageId,
    });

    expect(approved).toMatchObject({ id: packageId, status: "reviewed" });
    const row = await db.pool.query<{ manifest_json: { review?: { reviewed_by_user_id?: string } } }>(
      `SELECT manifest_json FROM skill_packages WHERE id = $1`, [packageId]);
    expect(row.rows[0]?.manifest_json.review?.reviewed_by_user_id).toBe(USER);
  });
});

const MEMBER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("builtin Skill packages (real Postgres)", () => {
  it("logs a failed startup sync and still seeds Evolution, Sources and Prompts", async () => {
    if (!db.available) return;
    await resetTables(db.pool, ["evolution_strategy_assets", "source_connectors", "evolvable_assets"], { cascade: true });
    const failure = new Error("Builtin catalog unavailable");
    const sync = vi.spyOn(builtinPackageSeeding, "syncBuiltinSkillPackages").mockRejectedValueOnce(failure);
    const errors: Array<{ error: unknown; message: string }> = [];
    try {
      await runBuiltInSeeds(db.pool, { info: () => {}, error: (error, message) => errors.push({ error, message }) },
        join(process.cwd(), "..", "catalog"));
    } finally {
      sync.mockRestore();
    }
    expect(errors).toEqual([{ error: failure, message: expect.stringContaining("continuing other seeds") }]);
    for (const table of ["evolution_strategy_assets", "source_connectors"]) {
      expect((await db.pool.query(`SELECT id FROM ${table}`)).rowCount).toBeGreaterThan(0);
    }
    expect((await db.pool.query("SELECT id FROM evolvable_assets WHERE asset_type='prompt_template'")).rowCount).toBeGreaterThan(0);
  });

  it("isolates invalid releases and corrupt stored packages across packages and Spaces", async () => {
    if (!db.available) return;
    const fixture = builtinSkillFixture();
    await syncBuiltinSkillPackages(db.pool, [fixture]);
    await db.pool.query(`UPDATE skill_package_files SET content_base64='YQ=='
      WHERE path='references/note.bin' AND skill_package_id IN (SELECT id FROM skill_packages WHERE space_id=$1)`, [SPACE]);
    const otherSpace = "22222222-2222-4222-8222-222222222222";
    await db.pool.query("INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Other','team',now(),now())", [otherSpace]);
    const errors: Array<{ error: unknown; message: string }> = [];
    await syncBuiltinSkillPackages(db.pool, [{ ...fixture, version: "9.0.0" }, fixture, builtinSkillFixture("2.0.0")],
      { error: (error, message) => errors.push({ error, message }) });
    expect(errors).toHaveLength(3);
    expect(errors).toContainEqual({ error: expect.any(Error), message: expect.stringContaining(`space=${SPACE} package=test-fixture version=1.0.0`) });
    expect(errors).toContainEqual({ error: expect.any(Error), message: expect.stringContaining(`space=${otherSpace} package=test-fixture version=9.0.0`) });
    expect((await db.pool.query("SELECT space_id,version FROM skill_packages ORDER BY space_id,version")).rows).toEqual([
      { space_id: SPACE, version: "1.0.0" }, { space_id: SPACE, version: "2.0.0" },
      { space_id: otherSpace, version: "1.0.0" }, { space_id: otherSpace, version: "2.0.0" },
    ]);
    expect((await db.pool.query("SELECT id FROM skill_sources")).rows).toHaveLength(4);
    expect((await db.pool.query("SELECT id FROM skill_bindings")).rows).toEqual([]);
    expect((await db.pool.query("SELECT id FROM proposals")).rows).toEqual([]);
  });

  it("seeds the shipped Role system Skill as reviewed Built-in content with no implicit bindings or reviews", async () => {
    if (!db.available) return;
    await syncBuiltinSkillPackages(db.pool);
    const spaces = (await db.pool.query("SELECT count(*)::int AS n FROM spaces")).rows[0]!.n;
    const seeded = (await db.pool.query(`SELECT sp.status, sp.version, ss.source_type FROM skill_packages sp
      JOIN skill_sources ss ON ss.id=sp.source_id ORDER BY sp.space_id`)).rows;
    expect(seeded).toHaveLength(spaces * BUILTIN_SKILL_PACKAGES.length);
    expect(seeded.every(row => row.status === "reviewed" && row.source_type === "builtin")).toBe(true);
    expect((await db.pool.query("SELECT id FROM skill_bindings")).rows).toEqual([]);
    expect((await db.pool.query("SELECT id FROM proposals")).rows).toEqual([]);
  });

  it("seeds once per Space and release even on concurrent startup, preserving immutable prior versions", async () => {
    if (!db.available) return;
    const otherSpace = randomUUID();
    await db.pool.query("INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Other','team',now(),now())", [otherSpace]);
    const fixture = builtinSkillFixture();
    await Promise.all([1, 2].map(() => syncBuiltinSkillPackages(db.pool, [fixture])));
    const originals = (await db.pool.query("SELECT * FROM skill_packages ORDER BY id")).rows;
    const sources = (await db.pool.query("SELECT * FROM skill_sources ORDER BY id")).rows;
    const files = (await db.pool.query("SELECT * FROM skill_package_files ORDER BY id")).rows;
    expect(originals).toHaveLength(2);
    expect(sources).toHaveLength(2);
    expect(new Set(originals.map(row => row.space_id))).toEqual(new Set([SPACE, otherSpace]));
    for (const pkg of originals) {
      expect(pkg).toMatchObject({ status: "reviewed", version: "1.0.0", manifest_json: { source: { source_type: "builtin" } } });
      expect(pkg.normalized_json.trust_analysis).toHaveProperty("risk_level");
      const content = await loadSkillPackageContent(db.pool, pkg.space_id, pkg.id);
      expect(content.files).toHaveLength(fixture.files.length);
      expect(content.files).toEqual(expect.arrayContaining(fixture.files.map(file => expect.objectContaining(file))));
      await expect(loadSkillPackageContent(db.pool, pkg.space_id === SPACE ? otherSpace : SPACE, pkg.id))
        .rejects.toMatchObject({ statusCode: 404 });
    }
    await syncBuiltinSkillPackages(db.pool, [fixture, builtinSkillFixture("2.0.0")]);
    expect((await db.pool.query("SELECT * FROM skill_packages WHERE version='1.0.0' ORDER BY id")).rows).toEqual(originals);
    expect((await db.pool.query("SELECT * FROM skill_sources WHERE id=ANY($1::varchar[]) ORDER BY id", [sources.map(row => row.id)])).rows).toEqual(sources);
    expect((await db.pool.query("SELECT * FROM skill_package_files WHERE id=ANY($1::varchar[]) ORDER BY id", [files.map(row => row.id)])).rows).toEqual(files);
    expect((await db.pool.query("SELECT id FROM skill_packages")).rows).toHaveLength(4);
    expect((await db.pool.query("SELECT id FROM skill_bindings")).rows).toEqual([]);
    expect((await db.pool.query("SELECT id FROM proposals")).rows).toEqual([]);
  });

  it("refuses replacement bytes for a shipped version and rejects the import/review path", async () => {
    if (!db.available) return;
    const fixture = builtinSkillFixture();
    await syncBuiltinSkillPackages(db.pool, [fixture]);
    const before = (await db.pool.query("SELECT * FROM skill_packages")).rows;
    await expect(withTransaction(db.pool, client => seedBuiltinSkillPackages(client, SPACE, [{ ...fixture, files: [
      fixture.files[0]!, { ...fixture.files[1]!, content_base64: "YQ==" },
    ] }]))).rejects.toThrow(/version is immutable/);
    expect((await db.pool.query("SELECT * FROM skill_packages")).rows).toEqual(before);
    const identity = { spaceId: SPACE, userId: USER };
    const repo = new PgSkillsRepository(db.pool);
    await expect(repo.createSkillImportApprovalProposal({ identity, skillPackageId: before[0]!.id }))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(resolveSkillImportPreview({ source_type: "builtin", files: fixture.files }))
      .rejects.toMatchObject({ statusCode: 422 });
    expect((await repo.listSkillPackages(identity, { limit: 20, offset: 0 })).items).toHaveLength(1);
    expect(await repo.getSkillPackage(identity, before[0]!.id)).toMatchObject({ source: { source_type: "builtin" }, pending_proposal: null });
    expect((await db.pool.query("SELECT id FROM proposals")).rows).toEqual([]);
  });

  it("keeps every retained release of a Role-internal Skill out of binding, selection and selected delivery; ordinary builtin and user Skills stay selectable", async () => {
    if (!db.available) return;
    const roleSkill = BUILTIN_SKILL_PACKAGES.find(pkg => pkg.agent_roles?.length)!;
    // An earlier release of the same Role key that a later release kept in place.
    const retained = { ...builtinSkillFixture("0.9.0"), key: roleSkill.key };
    const ordinary = builtinSkillFixture();
    await syncBuiltinSkillPackages(db.pool, [roleSkill, retained, ordinary]);
    const id = (pkg: typeof ordinary) => builtinSkillPackageId(SPACE, pkg);
    const { pkg: user, reference: userReference } = await reviewedSkill();
    const identity = { spaceId: SPACE, userId: USER };
    const repo = new PgSkillsRepository(db.pool);
    const reference = async (pkg: typeof ordinary) => ({ kind: "skill" as const, skill_package_id: id(pkg),
      package_hash: (await loadSkillPackageContent(db.pool, SPACE, id(pkg))).package_hash, display_name: pkg.key });

    // Binding approval: refused to file, and refused at apply for a proposal filed beforehand.
    for (const pkg of [roleSkill, retained]) {
      await expect(repo.createSkillBindingProposal(identity, id(pkg), { scope_type: "space", enabled: true }))
        .rejects.toMatchObject({ statusCode: 422, responseBody: { code: "role_internal_skill" } });
    }
    await expect(repo.createSkillBindingProposal(identity, id(roleSkill), { scope_type: "space", enabled: false })).resolves.toBeTruthy();
    const early = await insertProposalRow(db.pool, { spaceId: SPACE, proposalType: "runtime_skill_binding_update", title: "Early", rationale: "filed earlier",
      createdByUserId: USER, visibility: "space_shared", payload: { operation: "skill_package_binding_update", skill_package_id: id(retained),
        package_hash: (await reference(retained)).package_hash, scope_type: "space", scope_id: null, enabled: true } });
    await expect(applyBindingProposal(early.id)).rejects.toMatchObject({ statusCode: 422 });
    await applyBindingProposal((await repo.createSkillBindingProposal(identity, id(ordinary), { scope_type: "space", enabled: true })).id);

    // Bindings that already exist (made before the package became Role-internal) are never effective.
    await insertBinding(id(roleSkill), { user_id: USER });
    await insertBinding(id(retained), { user_id: USER });
    await insertBinding(user.id, { user_id: USER });
    const scope = { space_id: SPACE, project_id: null, agent_id: null, user_id: USER };
    expect((await resolveSkillBindings(db.pool, scope)).map(binding => binding.skill_package_id).sort()).toEqual([id(ordinary), user.id].sort());
    expect((await repo.listAvailableSkills(identity, {})).map(item => item.skill_package_id).sort()).toEqual([id(ordinary), user.id].sort());

    // An explicit message selection is refused at admission and when a stored one is read for delivery.
    for (const pkg of [roleSkill, retained]) {
      await expect(assertSelectedSkillBindings(db.pool, scope, [await reference(pkg)]))
        .rejects.toMatchObject({ statusCode: 422, responseBody: { code: "role_internal_skill" } });
    }
    await expect(assertSelectedSkillBindings(db.pool, scope, [await reference(ordinary), userReference])).resolves.toBeUndefined();
    const sessionId = randomUUID(), messageId = randomUUID();
    await db.pool.query("INSERT INTO sessions (id,space_id,user_id,status,created_at,updated_at) VALUES ($1,$2,$3,'active',now(),now())", [sessionId, SPACE, USER]);
    await db.pool.query("INSERT INTO messages (id,space_id,session_id,user_id,role,content,path_depth,branch_path,created_at) VALUES ($1,$2,$3,$4,'user','',0,'/',now())", [messageId, SPACE, sessionId, USER]);
    const part = async (position: number, pkg: { skill_package_id: string; package_hash: string }) => db.pool.query(`INSERT INTO message_input_parts
      (id,space_id,session_id,message_id,position,kind,skill_package_id,display_name,media_type,byte_size,sha256)
      VALUES ($1,$2,$3,$4,$5,'skill',$6,'stored','application/vnd.rainver.skill',0,$7)`, [randomUUID(), SPACE, sessionId, messageId, position, pkg.skill_package_id, pkg.package_hash]);
    const load = () => loadSelectedSkills(db.pool, { space_id: SPACE, project_id: null, agent_id: null, user_id: USER, session_id: sessionId, message_id: messageId });
    await part(0, await reference(ordinary));
    expect((await load()).map(skill => skill.content.skill_package_id)).toEqual([id(ordinary)]);
    await part(1, await reference(retained));
    await expect(load()).rejects.toMatchObject({ statusCode: 422 });

    // The library marks it, so no enable control is offered.
    for (const pkg of [roleSkill, retained]) expect(await repo.getSkillPackage(identity, id(pkg))).toMatchObject({ role_internal: true });
    expect(await repo.getSkillPackage(identity, id(ordinary))).toMatchObject({ role_internal: false });
    expect(await repo.getSkillPackage(identity, user.id)).toMatchObject({ role_internal: false });
  });
});

async function addMember(userId: string, role: string) {
  await db.pool.query(
    `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
     VALUES ($1, 'Member', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [userId]);
  await db.pool.query(
    `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
     VALUES (gen_random_uuid()::varchar, $1, $2, $3, 'active', now(), now())`, [SPACE, userId, role]);
}

async function insertBinding(packageId: string, scope: { agent_id?: string; user_id?: string }, enabled = true) {
  const proposal = await insertProposalRow(db.pool, { spaceId: SPACE, proposalType: "runtime_skill_binding_update", title: "Binding fixture",
    rationale: "fixture", createdByUserId: USER, visibility: "space_shared", payload: {} });
  await db.pool.query(`INSERT INTO skill_bindings (id,space_id,skill_package_id,project_id,agent_id,user_id,enabled,proposal_id,created_at,updated_at)
    VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,now(),now())`, [randomUUID(), SPACE, packageId, scope.agent_id ?? null, scope.user_id ?? null, enabled, proposal.id]);
}

/** A Room with a manager and a member Agent, both people seated, and one conversation. */
async function seedRoom() {
  const project = randomUUID(), room = randomUUID(), session = randomUUID(), manager = randomUUID(), member = randomUUID();
  await db.pool.query(`INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
    VALUES ($1,$2,$3,'Skills','active',now(),now())`, [project, SPACE, USER]);
  await db.pool.query(`INSERT INTO rooms (id, space_id, project_id, title, is_mainline, status, created_by_user_id, created_at, updated_at)
    VALUES ($1,$2,$3,'Room',false,'active',$4,now(),now())`, [room, SPACE, project, USER]);
  for (const userId of [USER, MEMBER]) {
    await db.pool.query(`INSERT INTO room_user_members (id, space_id, room_id, user_id, role, status, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,'active',now(),now())`, [randomUUID(), SPACE, room, userId, userId === USER ? "owner" : "member"]);
  }
  for (const [agent, role] of [[manager, "manager"], [member, "member"]] as const) {
    await db.pool.query(`INSERT INTO agents (id, space_id, owner_user_id, name, status, current_version_id, created_at, updated_at, visibility)
      VALUES ($1,$2,$3,$4,'active',NULL,now(),now(),'space_shared')`, [agent, SPACE, USER, role]);
    await db.pool.query(`INSERT INTO room_agent_members (id, space_id, room_id, agent_id, role, status, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,'active',now(),now())`, [randomUUID(), SPACE, room, agent, role]);
  }
  await db.pool.query(`INSERT INTO sessions (id,space_id,room_id,project_id,title,status,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'Thread','active',now(),now())`, [session, SPACE, room, project]);
  return { project, room, session, manager, member };
}

async function reviewedSkill() {
  const imported = await importOriginalSkill();
  await approveSkillImportInTransaction({ db: db.pool, spaceId: SPACE, userId: USER, proposalId: randomUUID(), skillPackageId: imported.pkg.id });
  const reference = { kind: "skill" as const, skill_package_id: imported.pkg.id, package_hash: imported.preview.package_hash, display_name: "original" };
  return { ...imported, reference };
}

describe("selected Skills across Room recipients and retries (real Postgres)", () => {
  it("offers only Skills enabled for every addressed recipient, defaulting to the manager", async () => {
    if (!db.available) return;
    await addMember(MEMBER, "member");
    const { pkg } = await reviewedSkill();
    const room = await seedRoom();
    const identity = { spaceId: SPACE, userId: USER };
    await insertBinding(pkg.id, { agent_id: room.manager });
    const ids = async (recipient_agent_ids?: string[]) => (await new PgSkillsRepository(db.pool)
      .listAvailableSkills(identity, { session_id: room.session, recipient_agent_ids })).map(item => item.skill_package_id);
    expect(await ids()).toEqual([pkg.id]);
    expect(await ids([room.manager])).toEqual([pkg.id]);
    expect(await ids([room.member])).toEqual([]);
    expect(await ids([room.manager, room.member])).toEqual([]);
    await expect(ids([randomUUID()])).rejects.toMatchObject({ statusCode: 422 });
    await insertBinding(pkg.id, { agent_id: room.member });
    expect(await ids([room.manager, room.member])).toEqual([pkg.id]);
  });

  it("checks the message author's selection for every recipient when another member retries", async () => {
    if (!db.available) return;
    await addMember(MEMBER, "member");
    const { pkg, reference } = await reviewedSkill();
    const room = await seedRoom();
    await insertBinding(pkg.id, { user_id: USER });
    const scope = { space_id: SPACE, project_id: room.project, session_id: room.session };
    const verified = await assertSelectedSkillsForRecipients(db.pool, { ...scope, user_id: USER, setup_user_id: MEMBER },
      [room.manager, room.member], [reference]);
    expect([...verified.keys()]).toEqual([pkg.id]);
    // The retrier's own bindings do not stand in for the author's.
    await expect(assertSelectedSkillsForRecipients(db.pool, { ...scope, user_id: MEMBER }, [room.manager], [reference]))
      .rejects.toMatchObject({ statusCode: 422, responseBody: { code: "selected_skill_not_enabled", agent_ids: [room.manager] } });

    const messageId = randomUUID();
    await db.pool.query("INSERT INTO messages (id,space_id,session_id,user_id,role,content,path_depth,branch_path,created_at) VALUES ($1,$2,$3,$4,'user','',0,'/',now())", [messageId, SPACE, room.session, USER]);
    await db.pool.query(`INSERT INTO message_input_parts (id,space_id,session_id,message_id,position,kind,skill_package_id,display_name,media_type,byte_size,sha256)
      VALUES ($1,$2,$3,$4,0,'skill',$5,'original','application/vnd.rainver.skill',0,$6)`, [randomUUID(), SPACE, room.session, messageId, pkg.id, reference.package_hash]);
    const load = (viewer: string) => loadSelectedSkills(db.pool, { space_id: SPACE, project_id: room.project, agent_id: room.member,
      user_id: viewer, session_id: room.session, message_id: messageId });
    // Member B retrying A's turn gets exactly what the rendered message names.
    const selected = await load(MEMBER);
    const descriptors = await loadConversationSkillDescriptors(db.pool, { spaceId: SPACE, messageId });
    expect(selected.map(skill => skill.content.skill_package_id)).toEqual(descriptors.map(skill => skill.skill_package_id));
    await expect(load(randomUUID())).rejects.toMatchObject({ statusCode: 404 });
    await db.pool.query("UPDATE skill_bindings SET enabled=false WHERE skill_package_id=$1", [pkg.id]);
    await expect(load(MEMBER)).rejects.toMatchObject({ statusCode: 422 });
  });
});

describe("skill Review/Convert proposals (real Postgres)", () => {
  it("answers 409 for a different pending review, stops reporting it once reviewed and supersedes others' reviews", async () => {
    if (!db.available) return;
    await addMember(MEMBER, "member");
    const { repo, pkg } = await importOriginalSkill();
    const identity = { spaceId: SPACE, userId: USER };
    const reviewOnly = await repo.createSkillImportApprovalProposal({ identity, skillPackageId: pkg.id });
    await expect(repo.createSkillImportApprovalProposal({ identity, skillPackageId: pkg.id, binding: { scope_type: "space", enabled: true } }))
      .rejects.toMatchObject({ statusCode: 409, responseBody: { code: "skill_review_pending", proposal_id: reviewOnly.proposal.id } });
    await expect(repo.createSkillImportApprovalProposal({ identity, skillPackageId: pkg.id }))
      .resolves.toMatchObject({ created: false, proposal: { id: reviewOnly.proposal.id } });
    const others = await repo.createSkillImportApprovalProposal({ identity: { spaceId: SPACE, userId: MEMBER }, skillPackageId: pkg.id,
      binding: { scope_type: "user", scope_id: MEMBER, enabled: true } });
    const approvers = await db.pool.query<{ required_approver_role: string }>(
      "SELECT required_approver_role FROM proposals WHERE id = ANY($1::varchar[])", [[reviewOnly.proposal.id, others.proposal.id]]);
    expect(approvers.rows.map(row => row.required_approver_role)).toEqual(["admin", "admin"]);

    const registry = new ProposalApplierRegistry();
    registerSkillProposalAppliers(registry);
    await withTransaction(db.pool, async client => registry.apply({
      proposalTransitions:await lockProposalTransitions(client,SPACE,[reviewOnly.proposal.id],true),
      db: client, userId: USER, config: loadConfig({ SERVER_DATABASE_URL: db.connectionUri }),
      proposal: (await client.query<ApplyProposal>("SELECT * FROM proposals WHERE id=$1", [reviewOnly.proposal.id])).rows[0]!,
    }));
    await db.pool.query("UPDATE proposals SET status='accepted' WHERE id=$1", [reviewOnly.proposal.id]);
    const statuses = await db.pool.query<{ status: string }>("SELECT status FROM proposals WHERE id=$1", [others.proposal.id]);
    expect(statuses.rows[0]!.status).toBe("superseded");
    // A review the package no longer awaits is not reported as pending.
    await db.pool.query("UPDATE proposals SET status='pending' WHERE id=$1", [others.proposal.id]);
    await expect(repo.getSkillPackage({ spaceId: SPACE, userId: MEMBER }, pkg.id)).resolves.toMatchObject({ pending_proposal: null });
  });

  it("settles the whole package review set: a concurrent decision conflicts without waiting, no sibling remains pending", async () => {
    if (!db.available) return;
    await addMember(MEMBER, "member");
    const { repo, pkg } = await importOriginalSkill();
    const own = await repo.createSkillImportApprovalProposal({ identity: { spaceId: SPACE, userId: USER }, skillPackageId: pkg.id });
    const others = await repo.createSkillImportApprovalProposal({ identity: { spaceId: SPACE, userId: MEMBER }, skillPackageId: pkg.id,
      binding: { scope_type: "user", scope_id: MEMBER, enabled: true } });
    const service = new PgProposalApplyService(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), createDefaultProposalApplierRegistry());
    // The first decision admits the complete set then waits on the package.
    // The second must conflict before it acquires Proposal/domain locks.
    const holder = await db.pool.connect();
    let outcomes: PromiseSettledResult<unknown>[];
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM skill_packages WHERE id = $1 FOR UPDATE", [pkg.id]);
      let settled = 0;
      const accepts = [own, others].map(review => service.accept(review.proposal.id, { spaceId: SPACE, userId: USER })
        .finally(() => { settled += 1; }));
      const settledAccepts=Promise.allSettled(accepts);
      await waitForLockWaiter(db.pool, { waiters: 1, settled: () => settled > 0 });
      await holder.query("COMMIT");
      outcomes = await settledAccepts;
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
    expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter(outcome => outcome.status === "rejected")).toEqual([expect.objectContaining({reason:expect.objectContaining({code:"idempotency_in_progress",httpStatus:409})})]);
    const ids = [own.proposal.id, others.proposal.id];
    const rows = (await db.pool.query<{ id: string; status: string; superseded_by: string | null }>(
      `SELECT id, status, payload_json->>'superseded_by_proposal_id' AS superseded_by
         FROM proposals WHERE id = ANY($1::varchar[])`, [ids])).rows;
    const accepted = rows.filter(row => row.status === "accepted");
    expect(accepted).toHaveLength(1);
    const winner = accepted[0]!.id;
    expect(rows.find(row => row.id !== winner)).toMatchObject({ status: "superseded" });
    const reviewed = await db.pool.query<{ status: string; reviewed_from: string }>(
      `SELECT status, manifest_json->'review'->>'reviewed_from_proposal_id' AS reviewed_from FROM skill_packages WHERE id = $1`, [pkg.id]);
    expect(reviewed.rows[0]).toEqual({ status: "reviewed", reviewed_from: winner });
    // Only the applied review's binding is written.
    const bindings = await db.pool.query("SELECT 1 FROM skill_bindings WHERE skill_package_id = $1", [pkg.id]);
    expect(bindings.rowCount).toBe(winner === others.proposal.id ? 1 : 0);
  });

  it("files binding proposals for an admin approver and re-checks the Agent at apply", async () => {
    if (!db.available) return;
    await addMember(MEMBER, "member");
    const { repo, pkg } = await reviewedSkill();
    const room = await seedRoom();
    const identity = { spaceId: SPACE, userId: USER };
    const proposal = await repo.createSkillBindingProposal(identity, pkg.id, { scope_type: "agent", scope_id: room.member, enabled: true });
    const role = await db.pool.query<{ required_approver_role: string }>("SELECT required_approver_role FROM proposals WHERE id=$1", [proposal.id]);
    expect(role.rows[0]!.required_approver_role).toBe("admin");
    await db.pool.query("UPDATE agents SET status='archived' WHERE id=$1", [room.member]);
    await expect(applyBindingProposal(proposal.id)).rejects.toMatchObject({ statusCode: 409 });
    await db.pool.query("UPDATE agents SET status='active', owner_user_id=$2 WHERE id=$1", [room.member, MEMBER]);
    await expect(applyBindingProposal(proposal.id)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("files one pending proposal per person, snapshot and operation, and a new one once it is decided", async () => {
    if (!db.available) return;
    const sourceId = randomUUID();
    const packageId = randomUUID();
    await db.pool.query(
      `INSERT INTO skill_sources (id, space_id, source_type, content_hash, fetched_at, created_by_user_id, created_at)
       VALUES ($1, $2, 'upload', 'hash-a', now(), $3, now())`,
      [sourceId, SPACE, USER],
    );
    await db.pool.query(
      `INSERT INTO skill_packages (id, space_id, source_id, package_name, risk_level, status, manifest_json, created_at, updated_at)
       VALUES ($1, $2, $3, 'example-skill', 'low', 'imported', '{"package_hash":"hash-a"}'::jsonb, now(), now())`,
      [packageId, SPACE, sourceId],
    );
    const identity = { spaceId: SPACE, userId: USER };
    const repo = new PgSkillsRepository(db.pool);

    // Two concurrent requests and a repeat file one proposal between them.
    const [first, second] = await Promise.all([
      repo.createSkillImportApprovalProposal({ identity, skillPackageId: packageId }),
      repo.createSkillImportApprovalProposal({ identity, skillPackageId: packageId }),
    ]);
    const again = await repo.createSkillImportApprovalProposal({ identity, skillPackageId: packageId });
    expect(first.proposal.id).toBe(second.proposal.id);
    expect(again).toMatchObject({ created: false, proposal: { id: first.proposal.id } });
    expect([first.created, second.created].sort()).toEqual([false, true]);
    const pending = await db.pool.query(`SELECT 1 FROM proposals WHERE space_id = $1 AND status = 'pending'`, [SPACE]);
    expect(pending.rowCount).toBe(1);
    await expect(repo.getSkillPackage(identity, packageId)).resolves.toMatchObject({
      pending_proposal: { id: first.proposal.id, operation: "skill_import_approve" },
    });

    // Once decided, asking again is a new legitimate request.
    await db.pool.query(`UPDATE proposals SET status = 'rejected' WHERE id = $1`, [first.proposal.id]);
    const afterReject = await repo.createSkillImportApprovalProposal({ identity, skillPackageId: packageId });
    expect(afterReject.created).toBe(true);
    expect(afterReject.proposal.id).not.toBe(first.proposal.id);
    const listed = await repo.listSkillPackages(identity, { limit: 10, offset: 0 }) as { items: Array<{ pending_proposal: unknown }> };
    expect(listed.items[0]?.pending_proposal).toEqual({ id: afterReject.proposal.id, operation: "skill_import_approve" });
  });
});

describe("skill local overlay writes (real Postgres)", () => {
  it("keeps one active overlay per scope when two first saves race", async () => {
    if (!db.available) return;
    const sourceId = randomUUID();
    const packageId = randomUUID();
    await db.pool.query(
      `INSERT INTO skill_sources (id, space_id, source_type, content_hash, fetched_at, created_by_user_id, created_at)
       VALUES ($1, $2, 'upload', 'hash', now(), $3, now())`,
      [sourceId, SPACE, USER],
    );
    await db.pool.query(
      `INSERT INTO skill_packages (id, space_id, source_id, package_name, risk_level, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'example-skill', 'low', 'imported', now(), now())`,
      [packageId, SPACE, sourceId],
    );
    const identity = { spaceId: SPACE, userId: USER };
    const first = await db.pool.connect();
    try {
      await first.query("BEGIN");
      await new PgSkillsRepository(first as unknown as Pool).upsertSkillLocalOverlay(identity, packageId, {
        scope_type: "space",
        status: "active",
        overlay_json: { alias: "first", endpoint_defaults: {}, user_preferences: {} },
      });
      let settled = false;
      const second = new PgSkillsRepository(db.pool).upsertSkillLocalOverlay(identity, packageId, {
        scope_type: "space",
        status: "active",
        overlay_json: { alias: "second", endpoint_defaults: {}, user_preferences: {} },
      }).finally(() => { settled = true; });
      await waitForLockWaiter(db.pool, { settled: () => settled });
      await first.query("COMMIT");
      await expect(second).resolves.toMatchObject({ overlay_json: { alias: "second" } });
    } finally {
      await first.query("ROLLBACK").catch(() => undefined);
      first.release();
    }
    const active = await db.pool.query<{ alias: string }>(
      `SELECT overlay_json->>'alias' AS alias FROM skill_local_overlays WHERE skill_package_id = $1 AND status = 'active'`,
      [packageId],
    );
    expect(active.rows).toEqual([{ alias: "second" }]);
  });
});


describe('linked Skill review closure',()=>{
 it.each(['success','requestFailure','auditFailure'] as const)('supersedes every linked sibling atomically (%s)',async mode=>{
  if(!db.available)return;
  const MEMBER=randomUUID();await addMember(MEMBER,'member');
  const {repo,pkg}=await importOriginalSkill();
  const root=await repo.createSkillImportApprovalProposal({identity:{spaceId:SPACE,userId:USER},skillPackageId:pkg.id});
  const sibling=await repo.createSkillImportApprovalProposal({identity:{spaceId:SPACE,userId:MEMBER},skillPackageId:pkg.id});
  const request=await linkProposalOperation(db.pool,{spaceId:SPACE,userId:MEMBER},sibling.proposal.id);
  if(mode!=='success'){
   const table=mode==='auditFailure'?'policy_decision_records':'operation_idempotency';
   const event=mode==='auditFailure'?'INSERT':'UPDATE';
   await db.pool.query("CREATE FUNCTION refuse_skill_review() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'skill review refused'; END $$");
   await db.pool.query(`CREATE TRIGGER refuse_skill_review BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_skill_review()`);
  }
  try{
   const accept=new PgProposalApplyService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}), createDefaultProposalApplierRegistry()).accept(root.proposal.id,{spaceId:SPACE,userId:USER});
   if(mode==='success')await accept;else await expect(accept).rejects.toThrow();
   expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE id=$1',[request])).rows[0]!.state).toBe(mode==='success'?'superseded':'pending_approval');
   const rows=(await db.pool.query('SELECT id,status FROM proposals WHERE id=ANY($1::varchar[]) ORDER BY id',[[root.proposal.id,sibling.proposal.id]])).rows;
   expect(rows.find(p=>p.id===root.proposal.id)!.status).toBe(mode==='success'?'accepted':'pending');
   expect(rows.find(p=>p.id===sibling.proposal.id)!.status).toBe(mode==='success'?'superseded':'pending');
   expect((await db.pool.query('SELECT status FROM skill_packages WHERE id=$1',[pkg.id])).rows[0]!.status).toBe(mode==='success'?'reviewed':'imported');
   const audits=(await db.pool.query("SELECT metadata_json FROM policy_decision_records WHERE proposal_id=$1 AND action='proposal.apply'",[root.proposal.id])).rows;
   expect(audits).toHaveLength(mode==='auditFailure'?0:1);
   if(mode==='requestFailure')expect(audits[0]!.metadata_json.operation_outcome).toBe('failed');
  }finally{
   if(mode!=='success'){await db.pool.query(`DROP TRIGGER refuse_skill_review ON ${mode==='auditFailure'?'policy_decision_records':'operation_idempotency'}`);await db.pool.query('DROP FUNCTION refuse_skill_review()');}
  }
 });
});
