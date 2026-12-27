import { WorkDocGroupSchema, type WorkDocAgentRuntimeDto, type WorkDocExecutor, type WorkDocExecutorProblem, type WorkDocGroup, type WorkDocProviderProblem, type WorkDocSettingsDto } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { readProviderTaskChain } from "../providers/commands/store.js";
import { recoveryDto } from "./recovery.js";
import { METHOD_RELEASE, STRUCTURE_VERSION, STRUCTURE_VERSIONS, UPSTREAM } from "./method/betterNotesMethod.js";

/** The provider task policy a Space can configure for work-document organisation. */
export const WORK_DOCS_PROVIDER_TASK = "project_work_docs";

export interface WorkDocSettingsRow {
  space_id: string;
  project_id: string;
  enabled: boolean;
  structure_version: string;
  method_release: string;
  history_boundary_at: string;
  folder_id: string | null;
  consolidation_provider_id: string | null;
  consolidation_model: string | null;
  executor: "api" | "agent";
  executor_agent_id: string | null;
  executor_profile_id: string | null;
  executor_model: string | null;
  executor_model_binding: string | null;
  groups_json: unknown;
  /** The plan of `recovery.ts`. */
  recovery_json: unknown;
  automation_since: string | null;
  initialized_at: string | null;
  revision: number;
  updated_at: string;
}

const COLUMNS = `space_id, project_id, enabled, structure_version, method_release,
  to_char(history_boundary_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS history_boundary_at,
  folder_id, consolidation_provider_id, consolidation_model, executor, executor_agent_id, executor_profile_id, executor_model, executor_model_binding, groups_json, recovery_json,
  to_char(automation_since AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS automation_since,
  to_char(initialized_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS initialized_at, revision,
  to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at`;

/**
 * The Project's setting, created on first use for a Project newer than the
 * feature: on, with the history boundary at the Project's creation, so a new
 * Project's whole life is in scope. Projects older than the feature got their
 * row from the migration, with the boundary at the migration.
 *
 * Writers only. `lock` holds the row (`update` for a writer, `share` for a
 * check that must stay true until commit). Every path of this module takes it
 * after the Project's own row and before a job row, never the other way round.
 */
export async function loadWorkDocSettings(db: Queryable, spaceId: string, projectId: string, options: { lock?: boolean | "update" | "share" } = {}): Promise<WorkDocSettingsRow | null> {
  const mode = options.lock === true || options.lock === "update" ? " FOR UPDATE" : options.lock === "share" ? " FOR SHARE" : "";
  const read = () => db.query<WorkDocSettingsRow>(
    `SELECT ${COLUMNS} FROM project_work_doc_settings WHERE space_id=$1 AND project_id=$2${mode}`,
    [spaceId, projectId],
  );
  let row = (await read()).rows[0];
  if (row) return row;
  await db.query(
    `INSERT INTO project_work_doc_settings (space_id, project_id, enabled, structure_version, method_release, history_boundary_at, groups_json, revision, created_at, updated_at)
     SELECT p.space_id, p.id, true, $3, $4, p.created_at, '[]'::jsonb, 1, now(), now()
       FROM projects p WHERE p.space_id=$1 AND p.id=$2
     ON CONFLICT DO NOTHING`,
    [spaceId, projectId, STRUCTURE_VERSION, METHOD_RELEASE],
  );
  row = (await read()).rows[0];
  return row ?? null;
}

/**
 * The setting as a reader sees it, without writing: a Project whose row was
 * never created reads as the default that row would have.
 */
export async function readWorkDocSettings(db: Queryable, spaceId: string, projectId: string): Promise<WorkDocSettingsRow | null> {
  const row = (await db.query<WorkDocSettingsRow>(`SELECT ${COLUMNS} FROM project_work_doc_settings WHERE space_id=$1 AND project_id=$2`, [spaceId, projectId])).rows[0];
  if (row) return row;
  const project = (await db.query<{ created_at: string }>(
    `SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at FROM projects WHERE space_id=$1 AND id=$2 AND deleted_at IS NULL`,
    [spaceId, projectId],
  )).rows[0];
  if (!project) return null;
  return {
    space_id: spaceId, project_id: projectId, enabled: true, structure_version: STRUCTURE_VERSION, method_release: METHOD_RELEASE,
    history_boundary_at: project.created_at, folder_id: null, consolidation_provider_id: null, consolidation_model: null,
    executor: "api", executor_agent_id: null, executor_profile_id: null, executor_model: null, executor_model_binding: null, groups_json: [], recovery_json: null, automation_since: null, initialized_at: null, revision: 1, updated_at: project.created_at,
  };
}

export function settingsGroups(row: Pick<WorkDocSettingsRow, "groups_json">): WorkDocGroup[] {
  const parsed = WorkDocGroupSchema.array().safeParse(row.groups_json);
  return parsed.success ? parsed.data : [];
}

/** The Project's choice of what organises: the API provider path, or one Agent on one runtime Profile and the model chosen there. */
export function settingsExecutor(row: Pick<WorkDocSettingsRow, "executor" | "executor_agent_id" | "executor_profile_id" | "executor_model">): WorkDocExecutor {
  return row.executor === "agent" ? { kind: "agent", agent_id: row.executor_agent_id!, runtime_profile_id: row.executor_profile_id!, model: row.executor_model } : { kind: "api" };
}

/** The model chosen for organising with what it was chosen on; null follows the Agent's default. */
export function settingsAgentModel(row: Pick<WorkDocSettingsRow, "executor_model" | "executor_model_binding">): { value: string; binding: string } | null {
  return row.executor_model && row.executor_model_binding ? { value: row.executor_model, binding: row.executor_model_binding } : null;
}

export interface WorkDocsProvider { providerId: string; model: string; source: "project" | "policy" }
export type WorkDocsProviderResolution = { ok: true; provider: WorkDocsProvider } | { ok: false; problem: WorkDocProviderProblem };

/** A model name as given, or null when there is none (an empty or blank name is none, never "the default"). */
export function explicitModel(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The one provider and model a background job of this Project is frozen to:
 * the Project's own choice when it names one, otherwise the first entry of the
 * Space's `project_work_docs` provider task policy. Resolved here, explicitly,
 * because a structured task skips the policy chain at send time and would
 * otherwise quietly use the caller's default provider. The model is explicit
 * too — the one chosen, else the provider's declared default — so nothing
 * downstream infers one: a provider without a usable model is `model_required`.
 * An unavailable choice is reported, never replaced by another provider.
 */
export async function resolveWorkDocsProvider(db: Queryable, row: Pick<WorkDocSettingsRow, "space_id" | "consolidation_provider_id" | "consolidation_model">): Promise<WorkDocsProviderResolution> {
  const resolved = async (providerId: string, chosen: string | null | undefined, source: WorkDocsProvider["source"]): Promise<WorkDocsProviderResolution> => {
    const provider = await grantedProvider(db, row.space_id, providerId);
    if (!provider) return { ok: false, problem: "provider_unavailable" };
    const model = explicitModel(chosen) ?? explicitModel(provider.default_model);
    return model ? { ok: true, provider: { providerId: provider.id, model, source } } : { ok: false, problem: "model_required" };
  };
  if (row.consolidation_provider_id) return resolved(row.consolidation_provider_id, row.consolidation_model, "project");
  const chain = await readProviderTaskChain(db, row.space_id, WORK_DOCS_PROVIDER_TASK);
  const first = chain?.[0];
  if (!first) return { ok: false, problem: "provider_required" };
  return resolved(first.provider_id, first.model, "policy");
}

async function grantedProvider(db: Queryable, spaceId: string, providerId: string): Promise<{ id: string; default_model: string | null } | null> {
  return (await db.query<{ id: string; default_model: string | null }>(
    `SELECT p.id, p.default_model FROM model_provider_space_grants g JOIN model_providers p ON p.id=g.provider_id
      WHERE g.space_id=$1 AND g.provider_id=$2 AND g.enabled=true AND p.enabled=true`,
    [spaceId, providerId],
  )).rows[0] ?? null;
}

export async function providerGrantedToSpace(db: Queryable, spaceId: string, providerId: string): Promise<boolean> {
  const granted = await db.query(
    `SELECT 1 FROM model_provider_space_grants g JOIN model_providers p ON p.id=g.provider_id
      WHERE g.space_id=$1 AND g.provider_id=$2 AND g.enabled=true AND p.enabled=true`,
    [spaceId, providerId],
  );
  return granted.rows.length > 0;
}

/** `agent`: the chosen Agent as the viewer sees it, and why it cannot organise for them; only for the `agent` choice. */
export function settingsDto(row: WorkDocSettingsRow, provider: WorkDocsProviderResolution, agent: { view: WorkDocAgentRuntimeDto | null; problem: WorkDocExecutorProblem | null } | null): WorkDocSettingsDto {
  const executor = settingsExecutor(row);
  return {
    project_id: row.project_id,
    enabled: row.enabled,
    structure_version: row.structure_version,
    method_release: row.method_release,
    current_method_release: METHOD_RELEASE,
    upstream: { ...UPSTREAM },
    history_boundary_at: row.history_boundary_at,
    folder_id: row.folder_id,
    consolidation_provider_id: row.consolidation_provider_id,
    consolidation_model: row.consolidation_model,
    provider_configured: provider.ok,
    provider_source: provider.ok ? provider.provider.source : null,
    provider_problem: provider.ok ? null : provider.problem,
    // What an Agent the viewer cannot see was set to run on is not theirs to know either.
    executor: executor.kind === "agent" && !agent?.view ? { ...executor, model: null } : executor,
    executor_agent: agent?.view ?? null,
    executor_problem: agent ? agent.problem : provider.ok ? null : provider.problem,
    recovery: recoveryDto(row),
    groups: settingsGroups(row),
    revision: row.revision,
    initialized: row.initialized_at !== null,
    structure_upgrade_available: STRUCTURE_VERSIONS.indexOf(row.structure_version) < STRUCTURE_VERSIONS.length - 1,
  };
}
