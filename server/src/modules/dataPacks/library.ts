import { PgAgentRepository } from "../agents/repository.js";
import { listPublishedDataPackReleases, isPublishedDataPack } from "./releases.js";
import type { ServerConfig } from "../../config.js";
import { contentReadSql } from "../access/contentAccessSql.js";
import { operationPluginEnabled } from "../plugins/operationEnablement.js";
import { pluginOfAgentRole } from "../plugins/agentRoleAdmission.js";
import { isPluginProjectBound, projectBoundManifest } from "../plugins/projectBindings.js";
import { roomAgentUseSql } from "../access/roomExecutionAccess.js";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { declaredRoleSystemResources } from "../runtimeContext/roleSystemResources.js";
import { BUILTIN_SKILL_PACKAGES, builtinSkillPackageId, roleSystemSkillPackage } from "../skills/builtinSkillCatalog.js";
import { dataPackApplies, dataPackDefect, SYSTEM_DATA_PACKS, systemDataPack } from "./catalog.js";

export async function listResourceAgents(db: Queryable, config: ServerConfig, identity: SpaceUserIdentity) {
  const { spaceId, userId } = identity;
  const agents = (await db.query<{
    id: string; name: string; agent_kind: string; source_role_id: string | null;
    context_policy_json: unknown; usable_projects: string[];
  }>(`SELECT a.id, a.name, a.agent_kind, a.source_role_id, v.context_policy_json,
              ARRAY(SELECT DISTINCT room.project_id FROM rooms room
                JOIN projects p ON p.id=room.project_id AND p.space_id=room.space_id AND p.deleted_at IS NULL AND p.status='active'
                WHERE room.space_id=a.space_id
                  AND ${roomAgentUseSql("a", "$2", "room.id")}) AS usable_projects
         FROM agents a JOIN agent_versions v ON v.id=a.current_version_id AND v.agent_id=a.id AND v.space_id=a.space_id
        WHERE a.space_id=$1 AND a.status='active' AND ${contentReadSql("agent", "a", "$2", { includeOversight: false })}
        ORDER BY a.name, a.id`, [spaceId, userId])).rows;

  const eligible: Array<typeof agents[number] & { declared: ReturnType<typeof declaredRoleSystemResources> }> = [];
  const repository = new PgAgentRepository(db);
  const pluginEnabled = new Map<string, boolean>();
  const boundProjects = new Map<string, Promise<boolean>>();
  for (const agent of agents) {
    if (agent.agent_kind === "system_assistant" && !await repository.getVisibleSystemAssistant(spaceId, userId, agent.id)) continue;
    const plugin = pluginOfAgentRole(agent.source_role_id);
    if (plugin) {
      if (!agent.usable_projects.length) continue;
      if (!pluginEnabled.has(plugin)) pluginEnabled.set(plugin, await operationPluginEnabled(db, plugin, spaceId, userId, config));
      if (!pluginEnabled.get(plugin)) continue;
      if (projectBoundManifest(config, plugin)) {
        const bindings = await Promise.all(agent.usable_projects.map(project => {
          const key = `${plugin}:${project}`;
          let bound = boundProjects.get(key);
          if (!bound) {
            bound = isPluginProjectBound(db, plugin, spaceId, project);
            boundProjects.set(key, bound);
          }
          return bound;
        }));
        if (!bindings.some(Boolean)) continue;
      }
    }
    eligible.push({ ...agent, declared: declaredRoleSystemResources(agent.context_policy_json) });
  }
  return eligible;
}

export async function listSystemResources(db: Queryable, config: ServerConfig, identity: SpaceUserIdentity, options: { skillsOnly?: boolean; omitContent?: boolean } = {}) {
  const { spaceId } = identity;
  const eligible = await listResourceAgents(db, config, identity);
  const references = (filter: (agent: typeof eligible[number]) => boolean) => eligible.filter(filter)
    .map(({ id, name }) => ({ id, name }));
  const skillReleases = (await db.query<{
    id: string; package_name: string; key: string; version: string; status: string;
  }>(`SELECT pkg.id, pkg.package_name, pkg.status, src.metadata_json->>'builtin_key' AS key,
             src.metadata_json->>'release_version' AS version
        FROM skill_packages pkg JOIN skill_sources src ON src.id=pkg.source_id AND src.space_id=pkg.space_id
       WHERE pkg.space_id=$1 AND src.source_type='builtin' AND src.metadata_json->>'builtin_key'=ANY($2::varchar[])
       ORDER BY pkg.created_at DESC, pkg.id`, [spaceId, BUILTIN_SKILL_PACKAGES.map(pkg => pkg.key)])).rows;
  const published = options.skillsOnly || options.omitContent ? [] : await listPublishedDataPackReleases(db);
  const current = options.skillsOnly ? [] : await Promise.all(SYSTEM_DATA_PACKS.map(async pack =>
    !dataPackDefect(pack) && await isPublishedDataPack(db, pack) ? pack : null));
  return {
    data_packs: current.flatMap(pack => {
      if (!pack) return [];
      const applicable = eligible.filter(agent => systemDataPack(pack.id, agent.source_role_id));
      if (pack.consumers.length && !applicable.length) return [];
      return [{
        id: pack.id,
        title: pack.title,
        maintainer: "Rainver",
        current_version: pack.content_version,
        general: pack.consumers.length === 0,
        applicable_agent_ids: applicable.map(agent => agent.id),
        references: references(agent => applicable.includes(agent) && agent.declared.data_packs.includes(pack.id)),
        releases: published.filter(release => release.id === pack.id && !dataPackDefect(release)
          && (!release.consumers.length || applicable.some(agent => dataPackApplies(release, agent.source_role_id))))
          .map(({ content_version, content_sha256, content }) => ({ content_version, content_sha256, content })),
      }];
    }),
    skills: BUILTIN_SKILL_PACKAGES.flatMap(pkg => {
      const applicable = eligible.filter(agent => roleSystemSkillPackage(pkg.key, agent.source_role_id));
      const general = pkg.autonomous === true && !pkg.agent_roles?.length;
      if (!general && !applicable.length) return [];
      const current = skillReleases.find(release => release.id === builtinSkillPackageId(spaceId, pkg));
      if (!current || current.status !== "reviewed") return [];
      return [{
        id: pkg.key,
        title: current.package_name,
        maintainer: "Rainver",
        package_id: current.id,
        releases: skillReleases.filter(release => release.key === pkg.key).map(({ id, version }) => ({ id, version })),
        current_version: pkg.version,
        general,
        applicable_agent_ids: applicable.map(agent => agent.id),
        references: references(agent => applicable.includes(agent) && agent.declared.skills.includes(pkg.key)),
      }];
    }),
  };
}

/** Creation needs names and keys only, after the caller admits the Role. */
export async function listSystemResourceOptions(db: Queryable, spaceId: string, roleId: string | null) {
  const skills = BUILTIN_SKILL_PACKAGES.filter(pkg => roleSystemSkillPackage(pkg.key, roleId));
  const packages = (await db.query<{ id: string; package_name: string }>(
    "SELECT id,package_name FROM skill_packages WHERE space_id=$1 AND id=ANY($2::varchar[]) AND status='reviewed'",
    [spaceId, skills.map(pkg => builtinSkillPackageId(spaceId, pkg))],
  )).rows;
  return {
    skills: skills.flatMap(pkg => {
      const row = packages.find(entry => entry.id === builtinSkillPackageId(spaceId, pkg));
      return row ? [{ id: pkg.key, title: row.package_name }] : [];
    }),
    data_packs: (await Promise.all(SYSTEM_DATA_PACKS.map(async pack =>
      dataPackApplies(pack, roleId) && !dataPackDefect(pack) && await isPublishedDataPack(db, pack)
        ? { id: pack.id, title: pack.title } : null))).filter(entry => entry !== null),
  };
}
