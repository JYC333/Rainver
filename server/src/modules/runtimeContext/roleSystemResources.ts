import { isPublishedDataPack } from "../dataPacks/releases.js";
import type { SkillPackageContent } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import { HttpError } from "../routeUtils/common.js";
import { builtinSkillPackageId, roleSystemSkillPackage } from "../skills/builtinSkillCatalog.js";
import { loadSkillPackageContent } from "../skills/skillPackageContent.js";
import { lockSkillPackage } from "../skills/skillBindings.js";
import { dataPackApplies, SYSTEM_DATA_PACKS, systemDataPack, type SystemDataPack } from "../dataPacks/catalog.js";
import { lockPluginRoleAgentAdmission, pluginOfAgentRole, pluginRoleAgentRefusal } from "../plugins/agentRoleAdmission.js";

/**
 * Role system resources: the server-shipped Skills and Data Packs a catalog
 * Role declares in `context_policy.system_resources`. Agent creation copies
 * that declaration into the AgentVersion with the rest of the Role; nothing at
 * run time reads the Role spec. A declaration is honoured only when both sides
 * agree (controlled reference): the resource is general-purpose or the
 * Agent's `source_role_id` is on its allowlist. The Skill must be the current
 * shipped release, seeded and reviewed in this Space with intact original
 * bytes. The Data Pack must match its immutable publication row.
 *
 * A plugin's Role (`<plugin id>.<role key>`) adds the plugin's own companion
 * Agent admission (`plugins/agentRoleAdmission.ts`, the rule Run claim, tool
 * calls and operations already use): the Run's Project is active and read by
 * the instructing person, the plugin is enabled for them and bound to that
 * Project, and the Run's Room admits the Agent. A refused Run gets nothing,
 * so a disable, unbind or Room removal also stops a later turn's resources.
 *
 * Nothing else is reachable: imported packages, other Spaces' rows and unknown
 * ids are ignored. No binding, proposal or explicit selection is involved, and
 * a delivered resource grants no tool, network or credential. Acquisition
 * (execution and preview) and the Gateway's preview-release and Delivery gates
 * call this one resolver; the Gateway calls it with `lock`, after
 * `lockRoleSystemResourceAdmission`, holding the AgentVersion and each package
 * as binding writers do.
 */
export interface RoleSystemResources {
  skills: Array<{ key: string; content: SkillPackageContent }>;
  data_packs: SystemDataPack[];
  /** Declared ids that could not be delivered, for the caller's log; never prompt text. */
  unavailable: string[];
  /** Declared Data Pack ids that are not deliverable now; the Agent is told, never given an older copy. */
  unavailable_data_packs: string[];
  /** The plugin companion admission refusal code, when that withheld everything. */
  refused: string | null;
}

const EMPTY: RoleSystemResources = { skills: [], data_packs: [], unavailable: [], unavailable_data_packs: [], refused: null };
const MAX_DECLARED = 8;
/** Role system Skills ride beside up to four explicit selections in `Delivery.skill_packages` (at most eight). */
export const MAX_ROLE_SYSTEM_SKILLS = 4;

/** The declaration copied into an AgentVersion; malformed shapes declare nothing. */
export function declaredRoleSystemResources(contextPolicy: unknown): { skills: string[]; data_packs: string[] } {
  const declared = contextPolicy && typeof contextPolicy === "object"
    ? (contextPolicy as Record<string, unknown>).system_resources : null;
  const list = (value: unknown, max: number) => Array.isArray(value)
    ? [...new Set(value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0))].slice(0, max)
    : [];
  if (!declared || typeof declared !== "object") return { skills: [], data_packs: [] };
  const record = declared as Record<string, unknown>;
  return { skills: list(record.skills, MAX_ROLE_SYSTEM_SKILLS), data_packs: list(record.data_packs, MAX_DECLARED) };
}

/**
 * The plugin admission locks (`lockPluginRoleAgentAdmission`) for a companion
 * Agent's Run, or nothing for any other Agent. The Gateway takes them after
 * its Project and Room locks and before the Run, the companion admission order
 * of Run claim; `loadRoleSystemResources` then decides in a later statement.
 */
export async function lockRoleSystemResourceAdmission(db: Queryable, config: ServerConfig | undefined, input: {
  spaceId: string; runId: string;
}): Promise<void> {
  const row = (await db.query<{ source_role_id: string | null; instructed_by_user_id: string | null; project_id: string | null }>(
    `SELECT agent.source_role_id, run.instructed_by_user_id, run.project_id
       FROM runs run JOIN agents agent ON agent.id=run.agent_id AND agent.space_id=run.space_id
      WHERE run.id=$1 AND run.space_id=$2`,
    [input.runId, input.spaceId],
  )).rows[0];
  const pluginId = pluginOfAgentRole(row?.source_role_id);
  if (row && pluginId) await lockPluginRoleAgentAdmission(db, config, pluginId, { space_id: input.spaceId, ...row });
}

export async function loadRoleSystemResources(db: Queryable, input: {
  spaceId: string; runId: string; agentId: string | null; config: ServerConfig | undefined; lock?: boolean;
}): Promise<RoleSystemResources> {
  if (!input.agentId) return EMPTY;
  const row = (await db.query<{
    source_role_id: string | null; context_policy_json: unknown; instructed_by_user_id: string | null;
    project_id: string | null; run_group_id: string | null; session_id: string | null;
  }>(
    `SELECT agent.source_role_id, version.context_policy_json,
            run.instructed_by_user_id, run.project_id, run.run_group_id, run.session_id
       FROM runs run
       JOIN agents agent ON agent.id=run.agent_id AND agent.space_id=run.space_id
       JOIN agent_versions version
         ON version.id=run.agent_version_id AND version.space_id=run.space_id AND version.agent_id=run.agent_id
      WHERE run.id=$1 AND run.space_id=$2 AND run.agent_id=$3
      ${input.lock ? "FOR SHARE OF version" : ""}`,
    [input.runId, input.spaceId, input.agentId],
  )).rows[0];
  if (!row) return EMPTY;
  const declared = declaredRoleSystemResources(row.context_policy_json);
  if (!declared.skills.length && !declared.data_packs.length) return EMPTY;
  const refused = await pluginRoleAgentRefusal(db, input.config, {
    id: input.runId, space_id: input.spaceId, agent_id: input.agentId, instructed_by_user_id: row.instructed_by_user_id,
    project_id: row.project_id, run_group_id: row.run_group_id, session_id: row.session_id,
  }, row.source_role_id);
  if (refused) return { ...EMPTY, refused: refused.error_code };
  const result: RoleSystemResources = { skills: [], data_packs: [], unavailable: [], unavailable_data_packs: [], refused: null };
  // Package locks in id order, as explicit selections take them (`selectedSkills.ts`).
  const packages = declared.skills
    .map(key => ({ key, pkg: roleSystemSkillPackage(key, row.source_role_id) }))
    .map(entry => ({ ...entry, packageId: entry.pkg ? builtinSkillPackageId(input.spaceId, entry.pkg) : null }));
  if (input.lock) {
    for (const packageId of packages.flatMap(entry => entry.packageId ? [entry.packageId] : []).sort()) {
      await lockSkillPackage(db, input.spaceId, packageId);
    }
  }
  for (const { key, packageId } of packages) {
    if (!packageId) { result.unavailable.push(`skill:${key}`); continue; }
    try {
      result.skills.push({ key, content: await loadSkillPackageContent(db, input.spaceId, packageId) });
    } catch (error) {
      // Not seeded in this Space yet, or its stored bytes failed integrity:
      // degrade to no Skill rather than fail the turn.
      if (!(error instanceof HttpError)) throw error;
      result.unavailable.push(`skill:${key}`);
    }
  }
  for (const id of declared.data_packs) {
    const pack = systemDataPack(id, row.source_role_id);
    if (pack && await isPublishedDataPack(db, pack)) result.data_packs.push(pack);
    // A newer release can withdraw a Role that an immutable release admitted.
    else if (SYSTEM_DATA_PACKS.some(entry => entry.id === id && dataPackApplies(entry, row.source_role_id))
      || (await db.query(
      `SELECT 1 FROM system_data_pack_releases WHERE pack_id=$1
        AND (consumers='[]'::jsonb OR consumers ? $2::text) LIMIT 1`,
      [id, row.source_role_id],
    )).rows.length) {
      result.unavailable.push(`data_pack:${id}`);
      result.unavailable_data_packs.push(id);
    }
  }
  return result;
}

export function roleSystemSkillInstruction(content: SkillPackageContent): string {
  return `Your Agent configuration includes the Rainver system Skill ${JSON.stringify(content.package_name)} (package ${content.skill_package_id}, SHA-256 ${content.package_hash}).\n`
    + `When the person's request is the kind of work it describes, read the attached Skill resource link named ${JSON.stringify(content.package_name)} and follow its original SKILL.md instructions. The person does not need to name it. Resolve supporting files relative to that file's directory.\n`
    + "This Skill grants no additional tools, network, credentials, dependency installation, hooks or script execution permissions.";
}
