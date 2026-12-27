import { beforeEach, describe, expect, it } from "vitest";
import { ACCESS_RULE_FUNCTIONS } from "../src/composition/accessRuleFunctions.js";
import { normalizedArtifactBodyReadable, PgArtifactRepository } from "../src/modules/artifacts/repository.js";
import { assertArtifactReadable } from "../src/modules/reader/documentAccess.js";
import { HttpError } from "../src/modules/routeUtils/common.js";
import { sourceDerivedArtifactContextReadableClause } from "../src/modules/sources/sourceItemAccess.js";
import { resetTables } from "./support/resetTables.js";
import { savedOriginals } from "./support/savedOriginals.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
interface Held { name: string; body: string; parameters: string; language: string; volatility: string; definer: boolean; settings: string[] | null; types: string[] }
const held = async (): Promise<Held[]> => (await db.pool.query<Held>(
  `SELECT p.proname AS name, p.prosrc AS body, pg_get_function_arguments(p.oid) AS parameters, l.lanname AS language, p.provolatile AS volatility,
          p.prosecdef AS definer, p.proconfig AS settings, p.proargtypes::regtype[]::text[] AS types
     FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.pronamespace = 'public'::regnamespace AND (starts_with(p.proname, 'access_') OR p.proname = ANY($1)) ORDER BY p.proname`,
  [ACCESS_RULE_FUNCTIONS.map(({ name }) => name)])).rows;

it("holds in the database the access rules that the source writes now", async () => {
  const functions = new Map((await held()).map((row) => [row.name, row]));
  for (const { name, body, parameters, kind } of ACCESS_RULE_FUNCTIONS) {
    // When this fails, a rule changed: put what `pnpm run schema:access-rules` prints for it into a new migration.
    expect(functions.get(name), name).toMatchObject({ body, parameters, language: kind === "inlined" ? "sql" : "plpgsql" });
  }
});

it("asks every access rule with the caller's own rights, and plans the inlined ones as part of the statement", async () => {
  const functions = await held();
  expect(functions.length).toBeGreaterThan(ACCESS_RULE_FUNCTIONS.length);
  for (const { name, language, volatility, definer, settings, types } of functions) {
    expect({ name, volatility, definer, settings }).toEqual({ name, volatility: "s", definer: false, settings: null });
    if (language !== "sql") continue;
    // A rule that is called instead would run once for every row of a list.
    const args = types.map((type) => type === "text" ? "s.id" : type === "boolean" ? "true" : type === "jsonb" ? "'{}'::jsonb" : "s.created_at");
    const { rows } = await db.pool.query<Record<string, string>>(`EXPLAIN SELECT 1 FROM spaces s WHERE EXISTS (SELECT 1 FROM ${name}(${args.join(", ")}))`);
    expect(rows.map((row) => row["QUERY PLAN"]).join("\n"), name).not.toContain(`Function Scan on ${name}`);
  }
});

describe("the Source context of an Artifact", () => {
  beforeEach(() => resetTables(db.pool, ["spaces", "users"], { cascade: true }));

  /** What is written where an Artifact's metadata belongs, and whether the rule lets it pass. */
  const NOTHING_OF_THE_RULE = [
    null, "{}", '"words"', "5", "0", "true", "false", "null", "[]", '["deep_read"]', '[{"deep_read":{"project_id":"another"}}]', '[{"reading_role":"analysis"}]',
    '{"reading_role":"original"}', '{"reading_role":5}', '{"reading_role":null}', '{"reading_history_refs":{}}', '{"reading_history_refs":null}',
    '{"reading_history_refs":5}', '{"reading_history_refs":"words"}', '{"nested":{"deep_read":{}}}',
  ];
  const FOR_THE_WHOLE_RULE: [string, boolean][] = [
    ['{"deep_read":{"project_id":"another"}}', false], ['{"deep_read":null}', false], ['{"deep_read":5}', false], ['{"deep_read":[]}', false],
    ['{"reading_history_refs":[{"item_id":"gone"}]}', false], ['{"reading_history_refs":[5]}', false], ['{"reading_history_refs":[null]}', false],
    ['{"reading_role":"analysis"}', true], ['{"reading_history_refs":[]}', true],
  ];

  it("asks the whole rule for Source context of every Artifact that it is about, and gives the others the answer it would give", async () => {
    const world = await savedOriginals(db);
    try {
      await world.seedPeople();
      const id = await world.artifact(`documents/${world.space}/a.pdf`, { type: "project_document", project: world.project });
      const judged = async (metadata: string | null) => {
        await world.db.query("UPDATE artifacts SET metadata_json = $2::jsonb WHERE id = $1", [id, metadata]);
        const { rows } = await world.db.query(
          `SELECT ${sourceDerivedArtifactContextReadableClause("a", "$2")} AS asked, access_source_context($2, a.id) AS whole FROM artifacts a WHERE a.id = $1`, [id, world.member]);
        return rows[0];
      };
      for (const metadata of NOTHING_OF_THE_RULE) expect(await judged(metadata), String(metadata)).toEqual({ asked: true, whole: true });
      // These only the whole rule can decide: here it refuses them, except where it finds nothing to refuse.
      for (const [metadata, whole] of FOR_THE_WHOLE_RULE) expect(await judged(metadata), metadata).toEqual({ asked: whole, whole });
    } finally {
      await world.close();
    }
  });

  it("lets the readers of one Artifact in alike at every surface, with the Space's oversight and without", async () => {
    const world = await savedOriginals(db);
    try {
      await world.seedPeople();
      await world.db.query("UPDATE spaces SET oversight_mode = 'content' WHERE id = $1", [world.space]);
      const id = await world.artifact(null, { type: "report" });
      const artifacts = new PgArtifactRepository(world.db, world.config);
      /** Who gets in: at the page of the Artifact, at its text for a reference to it, and at the Reader. */
      const admitted = async (userId: string, includeOversight?: boolean) => {
        const person = { spaceId: world.space, userId };
        return {
          ...includeOversight === undefined && { page: await artifacts.getVisible(world.space, userId, id).then(Boolean) },
          text: await normalizedArtifactBodyReadable(world.db, person, id, { includeOversight }),
          reader: await assertArtifactReadable(world.db, person, id, "Not found", null, { includeOversight }).then(() => true, (error: unknown) => {
            if (error instanceof HttpError && error.statusCode === 404) return false;
            throw error;
          }),
        };
      };
      // The member's own, which the Space's owner reads by oversight alone.
      await world.db.query("UPDATE artifacts SET owner_user_id = $2, content = 'text' WHERE id = $1", [id, world.member]);
      // One of each kind.
      for (const [metadata, passes] of [
        ["5", true], ["true", true], ['[{"deep_read":{"project_id":"another"}}]', true], ['{"reading_role":"analysis"}', true], ['{"deep_read":null}', false],
      ] as const) {
        await world.db.query("UPDATE artifacts SET metadata_json = $2::jsonb WHERE id = $1", [id, metadata]);
        const all = { text: passes, reader: passes }, none = { text: false, reader: false };
        expect(await Promise.all([admitted(world.member), admitted(world.member, false), admitted(world.owner), admitted(world.owner, true), admitted(world.owner, false)]), metadata)
          .toEqual([{ page: passes, ...all }, all, { page: passes, ...all }, all, none]);
      }
    } finally {
      await world.close();
    }
  });
});
