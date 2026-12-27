import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { contentReadSql, researchArtifactReadableSql, researchOutputsReadableRuleSql } from "../src/modules/access/contentAccessSql.js";
import { assertResearchArtifactReadable } from "../src/modules/projectResearch/reportAccess.js";
import { researchMetadataReadableSql } from "../src/modules/projectResearch/researchOperationMetadata.js";
import { seedAgentWithVersion, seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { seedArxivSourceChain } from "./support/researchSeeds.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * The Artifact gate looks only at operations that record a research call, so it
 * leaves out the rule for operations without one. It must still judge every row
 * as the statement that carried that rule.
 */
const db = useTestDatabase(import.meta.filename);
const space = randomUUID(), project = randomUUID(), owner = randomUUID(), connection = randomUUID();
const viewers: Record<string, string> = { owner, member: randomUUID(), granted: randomUUID(), overseer: randomUUID(), outsider: randomUUID() };
const artifacts: Record<string, string> = {};
const now = "2026-12-01T08:00:00.000Z", stamps = { created_at: now, updated_at: now };
const insert = async (table: string, row: Record<string, unknown>) => {
  const columns = Object.keys(row);
  await db.pool.query(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(",")})`, Object.values(row));
};
const thread = async (row: Record<string, unknown> = {}) => {
  const id = randomUUID();
  await insert("space_objects", { id, space_id: space, object_type: "inquiry_thread", title: "Question", owner_user_id: owner, created_by_user_id: owner, primary_project_id: project, visibility: "space_shared", ...stamps, ...row });
  await insert("inquiry_threads", { object_id: id, space_id: space, project_id: project, kind: "question", statement: "Question" });
  return id;
};
const artifact = async (name: string) => {
  artifacts[name] = randomUUID();
  await insert("artifacts", { id: artifacts[name], space_id: space, project_id: project, artifact_type: "report", title: name, export_formats_json: "[]", owner_user_id: owner, visibility: "space_shared", ...stamps });
};
/** An operation that produced the named Artifact, with a research call for `threadId` or, without one, none. */
async function produced(name: string, threadId: string | null, call: Record<string, unknown> = {}, progress: Record<string, unknown> = {}) {
  if (!artifacts[name]) await artifact(name);
  const id = randomUUID(), step = randomUUID();
  if (threadId) await insert("inquiry_thread_steps", { id: step, space_id: space, project_id: project, thread_id: threadId, kind: "invoke_research", status: "done", slot: "background", method_version: "problem_solving.v1",
    method_stage: "act", work_kind: "invoke_research", round_number: 1, origin: "system", created_at: now, started_at: now, completed_at: now, target_ref_kind: "research_operation", target_ref_id: id });
  await insert("project_operations", { id, space_id: space, project_id: project, kind: "research", title: "Research", status: "completed", created_by_user_id: owner,
    progress_json: JSON.stringify({ artifact_ids: [artifacts[name]], ...progress }), ...stamps,
    ...threadId && { research_step_id: step, research_call_key: id, research_call_json: JSON.stringify({ schema_version: "research_call.v1", operation_id: id, workflow_id: randomUUID(), thread_id: threadId, thread_version: 1,
      problem_revision: 0, round_number: 1, round_start_id: null, step_id: step, source_step_id: null, position_hash: "position", stage: "act", gap: "gap", input_refs: [], output_expectation: "report",
      scope: {}, requested_by_user_id: owner, requested_by_run_id: null, ...call }) } });
}

beforeAll(async () => {
  if (!db.available) return;
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "household" });
  await db.pool.query("UPDATE spaces SET oversight_mode='full' WHERE id=$1", [space]);
  for (const name of ["member", "granted", "overseer"]) {
    await seedSpaceMember(db.pool, { space, user: viewers[name]! });
    await insert("project_members", { id: randomUUID(), space_id: space, project_id: project, user_id: viewers[name], role: "member", status: "active", ...stamps });
  }
  await db.pool.query("UPDATE space_memberships SET role='admin' WHERE user_id=$1", [viewers.overseer]);
  const [open, closed, selected, summary] = [await thread(), await thread({ visibility: "private" }), await thread({ visibility: "selected_users" }), await thread({ access_level: "summary" })];
  await insert("content_access_grants", { id: randomUUID(), space_id: space, resource_type: "space_object", resource_id: selected, grantee_user_id: viewers.granted, access_level: "full", granted_by_user_id: owner, ...stamps });
  const agent = randomUUID(), version = randomUUID(), run = randomUUID(), privateRun = randomUUID();
  await seedAgentWithVersion(db.pool, { agent, version, space, owner });
  for (const id of [run, privateRun]) await seedRun(db.pool, { id, space, owner, agent, version, existingAgent: true });
  await db.pool.query("UPDATE runs SET visibility='private' WHERE id=$1", [privateRun]);
  await db.pool.query("UPDATE runs SET visibility='space_shared' WHERE id=$1", [run]);
  const channel = randomUUID(), items = { own: randomUUID(), monitored: randomUUID() };
  await seedArxivSourceChain(db.pool, { connector: randomUUID(), connection, channel, space, owner, now });
  await db.pool.query("UPDATE source_connections SET visibility='space_shared' WHERE id=$1", [connection]);
  for (const key of ["own", "monitored"] as const) {
    await insert("source_items", { id: items[key], space_id: space, connection_id: key === "own" ? null : connection, owner_user_id: owner, item_type: "external_url", title: key, visibility: "space_shared",
      content_state: "excerpt_saved", retention_policy: "summary_only", first_seen_at: now, last_seen_at: now, ...stamps });
  }

  await artifact("not research");
  await produced("open thread", open); await produced("private thread", closed); await produced("granted thread", selected); await produced("summary thread", summary);
  await produced("shared run", open, { requested_by_run_id: run }); await produced("private run", open, { requested_by_run_id: privateRun }); await produced("missing run", open, { requested_by_run_id: randomUUID() });
  await produced("own source", open, {}, { source_item_ids: [items.own] }); await produced("monitored source", open, {}, { source_item_ids: [items.own, items.monitored] });
  await produced("monitored channel", open, { scope: { source_channel_ids: [channel] } });
  await produced("missing channel", open, { scope: { source_channel_ids: [randomUUID()] } });
  await produced("no call", null); await produced("no call, synthesis only", null, {}, { run_kind: "synthesis_only", workflow_id: randomUUID() });
  // Two operations stand behind one: the one with a call decides.
  await produced("both, open", null); await produced("both, open", open); await produced("both, private", null); await produced("both, private", closed);
});

/** The gate as it was: with the rule for operations without a call inside. */
function gateWithBothRules(oversight?: boolean): string {
  const now = researchMetadataReadableSql("artifact_origin", "$1", oversight, { hasCall: true }), rule = researchOutputsReadableRuleSql("$1", oversight !== false);
  expect(rule.split(now)).toHaveLength(2);
  return `NOT EXISTS (SELECT 1 FROM access_research_origins(a.id, a.space_id, a.run_id) produced JOIN project_operations artifact_origin ON artifact_origin.id = produced.operation_id
    WHERE NOT COALESCE(${rule.replace(now, () => researchMetadataReadableSql("artifact_origin", "$1", oversight))}, false))`;
}

describe("what a research call produced (real Postgres)", () => {
  /** The Artifacts each viewer is let to, after comparing both statements row by row. */
  async function judged(oversight?: boolean): Promise<Record<string, string[]>> {
    const read: Record<string, string[]> = {};
    for (const [viewer, id] of Object.entries(viewers)) {
      const rows = await db.pool.query<{ title: string; now: boolean; before: boolean }>(
        `SELECT a.title, ${researchArtifactReadableSql("a", "$1", String(oversight !== false))} AS now, ${gateWithBothRules(oversight)} AS before FROM artifacts a`, [id],
      );
      expect(rows.rows).toHaveLength(Object.keys(artifacts).length);
      for (const row of rows.rows) expect(row.now, `${viewer}: ${row.title}`).toBe(row.before);
      read[viewer] = rows.rows.filter(row => row.now).map(row => row.title).sort();
    }
    return read;
  }

  const always = ["no call", "no call, synthesis only", "not research"], open = [...always, "both, open", "open thread", "own source", "shared run"];
  const mine = [...open, "both, private", "granted thread", "private run", "private thread", "summary thread"];

  it.each([undefined, true, false])("is judged as by the statement that also carried the rule for no call (includeOversight: %s)", async (oversight) => {
    const read = await judged(oversight);
    expect(read.outsider).toEqual(always);
    expect(read.owner).toEqual([...mine, "monitored channel", "monitored source"].sort());
    expect(read.member).toEqual(expect.arrayContaining(open));
    expect(read.granted).toEqual([...read.member!, "granted thread"].sort());
    // Oversight opens more to an admin, unless the person is judged alone.
    if (oversight === false) expect(read.overseer).toEqual(read.member);
    else expect(read.overseer!.length).toBeGreaterThan(read.member!.length);
  });

  it.each([undefined, true, false])("is let through or refused alike by the check that first asks whether a call is behind it (includeOversight: %s)", async (oversight) => {
    const read = await judged(oversight);
    for (const [viewer, userId] of Object.entries(viewers)) {
      const passed: string[] = [];
      for (const [name, id] of Object.entries(artifacts)) {
        await assertResearchArtifactReadable(db.pool, { spaceId: space, userId }, id, { includeOversight: oversight }).then(() => passed.push(name), (error: unknown) => {
          expect(error, `${viewer}: ${name}`).toMatchObject({ statusCode: 404 });
        });
      }
      expect(passed.sort(), viewer).toEqual(read[viewer]);
    }
  });

  it.each([undefined, true, false])("and so after its Source was withdrawn (includeOversight: %s)", async (oversight) => {
    const identity = { spaceId: space, userId: viewers.member! };
    const channelOutput = artifacts["monitored channel"]!;
    await expect(assertResearchArtifactReadable(db.pool, identity, channelOutput, { includeOversight: oversight })).resolves.toHaveLength(1);
    await db.pool.query("UPDATE source_connections SET status='archived', visibility='private' WHERE id=$1", [connection]);
    try {
      const read = await judged(oversight);
      // A connection stays its owner's to see; what it delivered is nobody's any more.
      expect(read.owner).toEqual([...mine, "monitored channel"].sort());
      expect(read.member).toEqual([...open].sort());
      await expect(assertResearchArtifactReadable(db.pool, identity, channelOutput, { includeOversight: oversight })).rejects.toMatchObject({ statusCode: 404 });
    } finally {
      await db.pool.query("UPDATE source_connections SET status='active', visibility='space_shared' WHERE id=$1", [connection]);
    }
    await expect(assertResearchArtifactReadable(db.pool, identity, channelOutput, { includeOversight: oversight })).resolves.toHaveLength(1);
  });

  it("leaves the rule for operations without a call out of the gate, and in for everybody else", () => {
    expect(contentReadSql("artifact", "a", "$1")).toContain(researchArtifactReadableSql("a", "$1", "true"));
    expect(researchOutputsReadableRuleSql("$1", true)).not.toContain("research_call_json IS NULL");
    expect(researchMetadataReadableSql("op", "$1")).toContain("op.research_call_json IS NULL AND");
  });
});
