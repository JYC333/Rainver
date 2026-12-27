import { objectStatusRuleSql } from "../db/objectStatusSql.js";
import { columnSqlTypes } from "../db/schema/_types.js";
import { tokenUsageEvents } from "../db/schema/usage.js";
import { contentResourceDefinition, contentResourceDefinitions } from "../modules/access/contentAccessRegistry.js";
import { contentRuleSql, researchOutputsReadableRuleSql, roomRunReadAccessSql, sourceConnectionConsentRuleSql, sourceItemConnectionRuleSql } from "../modules/access/contentAccessSql.js";
import { connectionReaderBasisRuleSql, grantGenerationRuleSql, type ConnectionBasisMode } from "../modules/access/contentGenerationSql.js";
import { ownerOnlyRunRuleSql } from "../modules/ontology/entities.js";
import { workspaceContributorsReadableRuleSql } from "../modules/projectFolders/workspaceContributors.js";
import { goalMembershipRuleSql } from "../modules/sources/goals/membership.js";
import { rawOfTextLevelRuleSql } from "../modules/sources/pdfOriginals.js";
import { VIEWED_USAGE_COLUMNS, viewedUsageRuleSql } from "../modules/usage/repository.js";
import { sourceContextReadableRuleSql, sourceItemDocumentRuleSql, sourceItemReadRuleSql, sourceOriginLevelRuleSql, sourceSnapshotReadRuleSql } from "../modules/sources/sourceItemAccess.js";

/**
 * The access rules that the database holds as functions but that the source writes: each is composed from the same
 * builders as the statements that name it, and from lists the source owns. A migration carries their text; a rule changed
 * here needs a new migration with what `pnpm run schema:access-rules` prints (`test/accessRuleFunctionsDb.test.ts`).
 *
 * `inlined` ones are parameterized views, which PostgreSQL plans as part of the statement: for a rule that every row of a
 * list asks. `called` ones keep their own plan for the life of a connection: for a rule that few rows need and that nests
 * others, asked behind the cheap condition that picks those rows. Their high `COST` has PostgreSQL ask them last.
 *
 * The first two are no access rules but relations that many statements name, held the same way for the same reason.
 */
interface AccessRuleFunction { name: string; comment: string; parameters: string; returns: string; kind: "inlined" | "called"; body: string }

const inlined = (name: string, comment: string, parameters: string, body: string): AccessRuleFunction =>
  ({ name, comment, parameters, returns: "TABLE (admitted boolean)", kind: "inlined", body: `\n${body}\n` });

/** A rule with a variant for each `oversight`, so that neither has to plan the other. */
const called = (name: string, comment: string, parameters: string, returns: string, rule: (oversight: boolean) => string, byOversight = true): AccessRuleFunction => ({
  name, comment, parameters: byOversight ? `${parameters}, oversight boolean` : parameters, returns, kind: "called",
  body: byOversight
    ? `\nBEGIN\n  IF oversight THEN RETURN (${rule(true)});\n  END IF;\n  RETURN (${rule(false)});\nEND\n`
    : `\nBEGIN\n  RETURN (${rule(false)});\nEND\n`,
});

/** Each column with its type, without a length: a function result has none. */
function usageColumnTypes(): string {
  const types = columnSqlTypes(tokenUsageEvents);
  return VIEWED_USAGE_COLUMNS().map((name) => `${name} ${types.get(name)?.replace(/\(.*?\)/, "")}`).join(", ");
}

export const ACCESS_RULE_FUNCTIONS: readonly AccessRuleFunction[] = [
  { name: "space_object_status", comment: "The status of a Space object, which its extension table has.", parameters: "object_space text, object text",
    returns: "TABLE (status character varying)", kind: "inlined", body: `\n${objectStatusRuleSql("object_space", "object")}\n` },
  { name: "source_goal_memberships", comment: "The Source items of every topic, with the columns of source_goal_items: a planned topic's rows, a Channel topic's collected items.",
    parameters: "", kind: "inlined", body: `\n${goalMembershipRuleSql()}\n`,
    returns: `TABLE (id varchar, space_id varchar, goal_id varchar, source_item_id varchar, source_connection_id varchar, binding_id varchar, version_id varchar,
  first_goal_run_id varchar, last_goal_run_id varchar, agent_run_id varchar, selection_status varchar, selection_reason text, selection_source varchar,
  judged_by varchar, judged_at timestamptz, change_evidence_url text, delivery_kind varchar, associated_at timestamptz, updated_at timestamptz)` },
  inlined("access_owner_only_run", "One row when only its owner may read a Run: it holds an owner-only draft, or plugin data that is theirs alone.",
    "run text, run_space text, run_visibility text, run_session text, run_permissions jsonb, run_taint jsonb",
    `SELECT true FROM (SELECT run AS id, run_space AS space_id, run_visibility AS visibility, run_session AS session_id, run_permissions AS permission_snapshot_json, run_taint AS context_taint_json) owned WHERE ${ownerOnlyRunRuleSql("owned")}`),
  inlined("access_item_connection", "One row when a person is entitled to what a Source connection delivered at a time.",
    "viewer text, connection_space text, connection text, delivered_at timestamp with time zone, library_only boolean",
    `SELECT true FROM source_connections entitling WHERE entitling.space_id = connection_space AND entitling.id = connection AND ${sourceItemConnectionRuleSql("entitling", "viewer", "delivered_at", "library_only")}`),
  inlined("access_consented_connection", "One row when a Source connection's consent admits a person to what it delivered at a time.",
    "viewer text, connection_space text, connection text, delivered_at timestamp with time zone, oversight boolean",
    `SELECT true FROM source_connections consenting WHERE consenting.space_id = connection_space AND consenting.id = connection AND ${sourceConnectionConsentRuleSql("consenting", "viewer", "delivered_at", "oversight")}`),
  inlined("access_source_item", "One row when a person reads a Source item, in full if asked: its own access and its connection's.",
    "viewer text, item_space text, item text, in_full boolean, oversight boolean",
    `SELECT true FROM source_items reading WHERE reading.space_id = item_space AND reading.id = item AND reading.deleted_at IS NULL AND ${sourceItemReadRuleSql("reading", "viewer", "in_full", "oversight")}`),
  inlined("access_source_document", "One row when a person may open a Source item's own document, in full if asked: the item's access and its connection's consent.",
    "viewer text, item_space text, item text, in_full boolean, oversight boolean",
    `SELECT true FROM source_items reading WHERE reading.space_id = item_space AND reading.id = item AND reading.deleted_at IS NULL AND ${sourceItemDocumentRuleSql("reading", "viewer", "in_full", "oversight")}`),
  inlined("access_space_object", "One row when a person reads a Space object, in full if asked, by its own access.",
    "viewer text, object_space text, object text, in_full boolean, oversight boolean",
    `SELECT true FROM space_objects reading WHERE reading.space_id = object_space AND reading.id = object AND reading.deleted_at IS NULL AND ${contentRuleSql({ definition: contentResourceDefinition("space_object")!, alias: "reading", userExpr: "viewer", inFull: "in_full", oversight: "oversight" })}`),
  called("access_pdf_text_level", "What a person has of the saved PDF that a text snapshot was taken from: 0 nothing, 1 summary, 2 full.",
    "viewer text, of_snapshot text", "integer",
    (includeOversight) => `SELECT ${rawOfTextLevelRuleSql("pdf_text", "viewer", { includeOversight })} FROM source_snapshots pdf_text WHERE pdf_text.id = of_snapshot`),
  inlined("access_source_snapshot", "One row when a person reads a Source snapshot, in full if asked: its own access, its connection's, and the saved PDF its text was taken from.",
    "viewer text, snapshot_space text, snapshot text, in_full boolean, oversight boolean",
    `SELECT true FROM source_snapshots reading
  LEFT JOIN source_connections reading_connection ON reading_connection.space_id = reading.space_id AND reading_connection.id = reading.connection_id
  LEFT JOIN source_items reading_item ON reading_item.space_id = reading.space_id AND reading_item.id = reading.source_item_id
 WHERE reading.space_id = snapshot_space AND reading.id = snapshot AND ${sourceSnapshotReadRuleSql("reading", "reading_connection", "reading_item", "viewer", "in_full", "oversight")}`),
  called("access_research_outputs", "Whether a person reads the outputs of a research operation: its Thread, its Run, and every Source it was made from.",
    "viewer text, of_operation text", "boolean",
    (includeOversight) => `SELECT COALESCE(${researchOutputsReadableRuleSql("viewer", includeOversight)}, false) FROM project_operations artifact_origin WHERE artifact_origin.id = of_operation`),
  called("access_source_origin_level", "What a person has of the Source items and snapshots an Artifact carries the text of: 0 nothing, 1 summary, 2 full.",
    "viewer text, of_artifact text", "integer",
    (includeOversight) => `SELECT ${sourceOriginLevelRuleSql("carrying", "viewer", { includeOversight })} FROM artifacts carrying WHERE carrying.id = of_artifact`),
  { name: "access_reads", comment: "Whether a person reads a row of a content resource type, in full if asked, by its own access.",
    parameters: "viewer text, resource text, row_space text, row_id text, in_full boolean, oversight boolean", returns: "boolean", kind: "called",
    body: `\nBEGIN\n${contentResourceDefinitions().map((definition) =>
      `  IF resource = '${definition.resourceType}' THEN RETURN EXISTS (SELECT 1 FROM ${definition.tableName} reading WHERE reading.space_id = row_space AND reading.id = row_id AND ${contentRuleSql({ definition, alias: "reading", userExpr: "viewer", inFull: "in_full", oversight: "oversight" })});\n  END IF;\n`).join("")}  RAISE EXCEPTION 'unknown content resource type %', resource;\nEND\n` },
  called("access_run_room", "Whether the Room of a Run, if it has one, admits a person.",
    "viewer text, run_space text, run text", "boolean", () => roomRunReadAccessSql("run", "run_space", "viewer"), false),
  inlined("access_change_contributors", "One row when a person reads every Run whose work a workspace change set carries, its own and those of the change sets it adopted.",
    "viewer text, change_space text, change text", `SELECT true WHERE ${workspaceContributorsReadableRuleSql("change", "change_space", "viewer")}`),
  { name: "access_usage", comment: "The usage rows as a person may see them: nothing in the row of a Run that they may not know of names it.", parameters: "viewer text",
    returns: `TABLE (${usageColumnTypes()})`, kind: "inlined", body: `\n${viewedUsageRuleSql("viewer")}\n` },
  called("access_grant_generation", "A person's active grant on a row, with its revision, or '-'.",
    "viewer text, resource_space text, resource_type text, resource text", "text",
    () => grantGenerationRuleSql("viewer", "resource_space", "access_grant_generation.resource_type", "resource"), false),
  { name: "access_connection_basis", comment: "What admits a person to what a Source connection delivered at a time, with the revisions it rests on, by the gate that reads it.",
    parameters: "viewer text, connection text, delivered_at timestamp with time zone, mode text", returns: "text", kind: "called",
    body: `\nBEGIN\n${(["library", "consent", "item"] satisfies ConnectionBasisMode[]).map((mode) =>
      `  IF mode = '${mode}' THEN RETURN (SELECT ${connectionReaderBasisRuleSql("basis", "viewer", "delivered_at", mode)} FROM source_connections basis WHERE basis.id = connection);\n  END IF;\n`).join("")}  RETURN NULL;\nEND\n` },
  called("access_source_context", "Whether a person still reads everything that a deep read, an analysis or a reading history was made from.",
    "viewer text, of_artifact text", "boolean",
    () => `SELECT ${sourceContextReadableRuleSql("made", "viewer")} FROM artifacts made WHERE made.id = of_artifact`, false),
];

export const accessRuleFunctionSql = ({ name, comment, parameters, returns, kind, body }: AccessRuleFunction): string =>
  `-- ${comment}\nCREATE OR REPLACE FUNCTION public.${name}(${parameters}) RETURNS ${returns}\nLANGUAGE ${kind === "inlined" ? "sql STABLE" : "plpgsql STABLE COST 10000"} PARALLEL SAFE AS $$${body}$$;`;
