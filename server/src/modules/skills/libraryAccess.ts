import type { ServerConfig } from "../../config.js";
import { listResourceAgents } from "../dataPacks/library.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { roleInternalSkillKeys, roleInternalSkillPackageSql, roleSystemSkillPackage } from "./builtinSkillCatalog.js";

export async function hiddenBuiltinKeys(db: Queryable, config: ServerConfig, identity: SpaceUserIdentity): Promise<string[]> {
  const keys = roleInternalSkillKeys();
  if (!keys.length) return [];
  const agents = await listResourceAgents(db, config, identity);
  return keys.filter(key => !agents.some(agent => roleSystemSkillPackage(key, agent.source_role_id)));
}

export async function assertLibraryPackageVisible(db: Queryable, config: ServerConfig, identity: SpaceUserIdentity, id: string) {
  const scope = await db.query<{ restricted: boolean }>(
    `SELECT ${roleInternalSkillPackageSql("$1", "$2", "$3::varchar[]")} AS restricted`,
    [identity.spaceId, id, roleInternalSkillKeys()]);
  if (!scope.rows[0]?.restricted) return;
  const hidden = await hiddenBuiltinKeys(db, config, identity);
  const blocked = await db.query<{ restricted: boolean }>(
    `SELECT ${roleInternalSkillPackageSql("$1", "$2", "$3::varchar[]")} AS restricted`,
    [identity.spaceId, id, hidden]);
  if (blocked.rows[0]?.restricted) throw new HttpError(404, "Skill package not found");
}
